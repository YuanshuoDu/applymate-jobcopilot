import type { Prisma } from "@prisma/client"
import { beforeEach, describe, expect, it, vi } from "vitest"

const fence = vi.hoisted(() => ({ acquire: vi.fn(async (_tx: unknown, _users: readonly string[]) => undefined) }))

vi.mock("../source-material-fence", () => ({ acquireSourceMaterialFence: fence.acquire }))

import { buildReviewedFillHandoffOutboxData, hashReviewedApplicationMaterialProof } from "@jobcopilot/shared"
import { acquireSourceMaterialFence } from "../source-material-fence"
import {
  appendReviewedFillSourceBindingInTransaction,
  classifyReviewedFillReplayBinding,
  lockReviewedApprovalPrefix,
  parseReviewedMaterialSourceBindingEvent,
  readReviewedMaterialSourceBindingInTransaction,
  REVIEWED_MATERIAL_SOURCE_BOUND,
  REVIEWED_MATERIAL_SOURCE_BINDING_SCHEMA,
} from "./reviewed-fill-source-binding"
import type { ResolvedApprovalRow } from "./decision"
import type { readReviewedApplicationReviewDecision } from "./reviewed-application-review-decision"

type Tx = Prisma.TransactionClient
type VerifiedSource = Extract<Awaited<ReturnType<typeof readReviewedApplicationReviewDecision>>, { status: "reviewed_approved" }>

function transaction(type = "review_application") {
  const order: string[] = []
  const tx = {
    agentApproval: { findFirst: vi.fn(async () => { order.push("approval-read"); return { id: "approval_1", type } }) },
    agentTurn: { findFirst: vi.fn(async () => ({ input: {} as Record<string, unknown> })) },
    applicationTaskEvent: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data),
      findMany: vi.fn(async (_args: unknown) => [] as Record<string, unknown>[]),
    },
    agentOutbox: { create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data) },
  }
  return { tx: tx as unknown as Tx, raw: tx, order }
}

const approval: ResolvedApprovalRow = {
  id: "approval_1", sessionId: "session_1", taskId: "application_task_1", userId: "user_1", turnId: "review_turn_1",
  toolCallId: "review_application:review_turn_1", type: "review_application", status: "pending", scopeHash: "scope", revision: 1,
  expiresAt: new Date("2026-09-01T01:00:00.000Z"),
}
const source: VerifiedSource = { status: "reviewed_approved", jobId: "job_1", sourceTurnId: "source_turn_1" }

describe("reviewed fill source binding", () => {
  beforeEach(() => fence.acquire.mockClear())

  it("takes the owner source fence before the caller locks the Session for review receipts", async () => {
    const fake = transaction()
    const sessionLock = vi.fn(async () => { fake.order.push("session-lock") })
    const fenced = await lockReviewedApprovalPrefix(fake.tx, {
      approvalId: "approval_1", userId: "user_1", sessionId: "session_1",
    }, sessionLock)

    expect(fenced).toBe(true)
    expect(fake.order).toEqual(["approval-read", "session-lock"])
    expect(acquireSourceMaterialFence).toHaveBeenCalledWith(fake.tx, ["user_1"])
    expect(fence.acquire.mock.invocationCallOrder[0]).toBeLessThan(sessionLock.mock.invocationCallOrder[0])
  })

  it("preserves ordinary approvals without taking the source fence", async () => {
    const fake = transaction("submit_application")
    const fenced = await lockReviewedApprovalPrefix(fake.tx, {
      approvalId: "approval_1", userId: "user_1", sessionId: "session_1",
    }, async () => { fake.order.push("session-lock") })

    expect(fenced).toBe(false)
    expect(acquireSourceMaterialFence).not.toHaveBeenCalled()
    expect(fake.order.at(-1)).toBe("session-lock")
  })

  it("stores only the verified selector and approval-keyed handoff in the same transaction", async () => {
    const fake = transaction()
    await appendReviewedFillSourceBindingInTransaction(fake.tx, approval, source)

    expect(fake.raw.applicationTaskEvent.create).toHaveBeenCalledWith({ data: {
      taskId: "application_task_1", type: REVIEWED_MATERIAL_SOURCE_BOUND, actor: "user", body: "Reviewed material source bound.",
      data: {
        schemaVersion: REVIEWED_MATERIAL_SOURCE_BINDING_SCHEMA,
        approvalId: "approval_1", reviewTurnId: "review_turn_1", applicationTaskId: "application_task_1",
        userId: "user_1", sessionId: "session_1", jobId: "job_1", sourceTurnId: "source_turn_1",
      },
    } })
    const expected = buildReviewedFillHandoffOutboxData({
      userId: "user_1", sessionId: "session_1", applicationTaskId: "application_task_1",
      approvalId: "approval_1", predecessorTurnId: "review_turn_1",
    })
    expect(fake.raw.agentOutbox.create).toHaveBeenCalledWith({ data: expect.objectContaining(expected!) })
    const stored = JSON.stringify({ event: fake.raw.applicationTaskEvent.create.mock.calls[0]?.[0], outbox: fake.raw.agentOutbox.create.mock.calls[0]?.[0] })
    expect(stored).not.toContain("cover letter")
    expect(stored).not.toContain("nonce")
    expect(stored).not.toContain("materialHash")
  })

  it("parses one exact private selector and exposes no proof or material bytes", () => {
    const binding = {
      schemaVersion: REVIEWED_MATERIAL_SOURCE_BINDING_SCHEMA,
      approvalId: "approval_1", reviewTurnId: "review_turn_1", applicationTaskId: "application_task_1",
      userId: "user_1", sessionId: "session_1", jobId: "job_1", sourceTurnId: "source_turn_1",
    }
    const expected = { approvalId: "approval_1", reviewTurnId: "review_turn_1", applicationTaskId: "application_task_1",
      userId: "user_1", sessionId: "session_1", jobId: "job_1", sourceTurnId: "source_turn_1" }
    const parsed = parseReviewedMaterialSourceBindingEvent({
      id: "event_1", taskId: "application_task_1", type: REVIEWED_MATERIAL_SOURCE_BOUND,
      actor: "user", body: "Reviewed material source bound.", data: binding, createdAt: new Date(),
    }, expected)

    expect(parsed).toEqual(binding)
    expect(Object.keys(parsed ?? {}).sort()).toEqual(Object.keys(binding).sort())
    expect(parsed).not.toHaveProperty("proof")
    expect(parsed).not.toHaveProperty("content")
    expect(parsed).not.toHaveProperty("nonce")
  })

  it.each<[string, Record<string, unknown>, string]>([
    ["foreign event owner", { actor: "worker" }, "source_turn_1"],
    ["foreign task", { taskId: "other_task" }, "source_turn_1"],
    ["extra event data", { data: { schemaVersion: REVIEWED_MATERIAL_SOURCE_BINDING_SCHEMA, approvalId: "approval_1",
      reviewTurnId: "review_turn_1", applicationTaskId: "application_task_1", userId: "user_1", sessionId: "session_1",
      jobId: "job_1", sourceTurnId: "source_turn_1", proof: { content: "secret" } } }, "source_turn_1"],
    ["conflicting replay selector", {}, "different_source"],
  ])("rejects %s", (_label, change, expectedSource) => {
    const data = {
      schemaVersion: REVIEWED_MATERIAL_SOURCE_BINDING_SCHEMA, approvalId: "approval_1", reviewTurnId: "review_turn_1",
      applicationTaskId: "application_task_1", userId: "user_1", sessionId: "session_1", jobId: "job_1", sourceTurnId: "source_turn_1",
    }
    const event = { taskId: "application_task_1", type: REVIEWED_MATERIAL_SOURCE_BOUND,
      actor: "user", body: "Reviewed material source bound.", data, ...change }
    expect(parseReviewedMaterialSourceBindingEvent(event, {
      approvalId: "approval_1", reviewTurnId: "review_turn_1", applicationTaskId: "application_task_1",
      userId: "user_1", sessionId: "session_1", jobId: "job_1", sourceTurnId: expectedSource,
    })).toBeNull()
  })

  it("restores only a unique exact event from the requested task and approval", async () => {
    const fake = transaction()
    const data = {
      schemaVersion: REVIEWED_MATERIAL_SOURCE_BINDING_SCHEMA, approvalId: "approval_1", reviewTurnId: "review_turn_1",
      applicationTaskId: "application_task_1", userId: "user_1", sessionId: "session_1", jobId: "job_1", sourceTurnId: "source_turn_1",
    }
    const event = { taskId: "application_task_1", type: REVIEWED_MATERIAL_SOURCE_BOUND,
      actor: "user", body: "Reviewed material source bound.", data }
    fake.raw.applicationTaskEvent.findMany.mockResolvedValue([event])
    const expected = { approvalId: "approval_1", reviewTurnId: "review_turn_1", applicationTaskId: "application_task_1",
      userId: "user_1", sessionId: "session_1", jobId: "job_1", sourceTurnId: "source_turn_1" }

    await expect(readReviewedMaterialSourceBindingInTransaction(fake.tx, expected)).resolves.toEqual(data)
    expect(fake.raw.applicationTaskEvent.findMany).toHaveBeenCalledWith({
      where: { taskId: "application_task_1", type: REVIEWED_MATERIAL_SOURCE_BOUND,
        data: { path: ["approvalId"], equals: "approval_1" } },
      take: 2, select: { taskId: true, type: true, actor: true, body: true, data: true },
    })
    fake.raw.applicationTaskEvent.findMany.mockResolvedValue([event, event])
    await expect(readReviewedMaterialSourceBindingInTransaction(fake.tx, expected)).resolves.toBeNull()
  })

  it("requires an approved retry to match the private selector and exact review identity", async () => {
    const fake = transaction()
    const approvalId = "reviewed-application-review:review_turn_1"
    const proof = { jobId: "job_1", sourceTurnId: "source_turn_1", rootTaskId: "root_1", graphRevision: 1,
      writerTaskId: "writer_1", reviewerTaskId: "reviewer_1", reviewerToolCallId: "tool_1", reviewHash: `sha256:${"a".repeat(64)}`,
      artifactId: "artifact_1", version: 1, contentHash: `sha256:${"b".repeat(64)}`, sourceDigest: `sha256:${"c".repeat(64)}` }
    fake.raw.agentTurn.findFirst.mockResolvedValue({ input: { intent: { kind: "reviewed_application_review", version: 1, jobId: "job_1", sourceTurnId: "source_turn_1" } } })
    const binding = {
      schemaVersion: REVIEWED_MATERIAL_SOURCE_BINDING_SCHEMA, approvalId, reviewTurnId: "review_turn_1",
      applicationTaskId: "application_task_1", userId: "user_1", sessionId: "session_1", jobId: "job_1", sourceTurnId: "source_turn_1",
    }
    const sourceEvent = {
      taskId: "application_task_1", type: REVIEWED_MATERIAL_SOURCE_BOUND,
      actor: "user", body: "Reviewed material source bound.", data: binding,
    }
    const issued = { taskId: "application_task_1", type: "reviewed_application_review_issued", actor: "worker",
      body: "Reviewed application approval binding recorded.", data: { schemaVersion: "agent-harness.v2.reviewed-application-review-binding.v1",
        approvalId, reviewTurnId: "review_turn_1", applicationTaskId: "application_task_1", userId: "user_1", sessionId: "session_1", jobId: "job_1", proof,
        receiptScope: { action: "review_application", toolCallId: "review_application:review_turn_1", resourceHash: "resource", answersHash: "answers",
          materialHash: await hashReviewedApplicationMaterialProof(proof), revision: 1, expiresAt: "2026-09-01T01:00:00.000Z" } } }
    let sources: Record<string, unknown>[] = [sourceEvent]
    let issuances: Record<string, unknown>[] = [issued]
    fake.raw.applicationTaskEvent.findMany.mockImplementation(async (args: unknown) =>
      (args as { where: { type: string } }).where.type === "reviewed_application_review_issued" ? issuances : sources)
    const retry = {
      approvalId, reviewTurnId: "review_turn_1", applicationTaskId: "application_task_1",
      userId: "user_1", sessionId: "session_1", jobId: "job_1", toolCallId: "review_application:review_turn_1",
      type: "review_application", decision: "approved" as const,
    }

    await expect(classifyReviewedFillReplayBinding(fake.tx, { ...retry, requestedSourceTurnId: "source_turn_1" })).resolves.toBe("reviewed")
    await expect(classifyReviewedFillReplayBinding(fake.tx, { ...retry, requestedSourceTurnId: "other_source" })).resolves.toBe("unavailable")
    await expect(classifyReviewedFillReplayBinding(fake.tx, { ...retry, approvalId: "unmarked", toolCallId: "unmarked" })).resolves.toBe("unavailable")
    const oldSource = binding.sourceTurnId
    binding.sourceTurnId = "other_source"
    await expect(classifyReviewedFillReplayBinding(fake.tx, retry)).resolves.toBe("unavailable")
    binding.sourceTurnId = oldSource
    issuances = []
    await expect(classifyReviewedFillReplayBinding(fake.tx, retry)).resolves.toBe("unavailable")
    issuances = [issued, issued]
    await expect(classifyReviewedFillReplayBinding(fake.tx, retry)).resolves.toBe("unavailable")
    issuances = [{ ...issued, actor: "user" }]
    await expect(classifyReviewedFillReplayBinding(fake.tx, retry)).resolves.toBe("unavailable")
    issuances = [issued]
    sources = []
    await expect(classifyReviewedFillReplayBinding(fake.tx, { ...retry, decision: "rejected" })).resolves.toBe("reviewed")
    sources = [{ id: "unexpected_binding" }]
    await expect(classifyReviewedFillReplayBinding(fake.tx, { ...retry, decision: "rejected" })).resolves.toBe("unavailable")
  })

  it("keeps ordinary unmarked replay classified separately and rejects an unsolicited selector", async () => {
    const fake = transaction()
    const retry = { approvalId: "ordinary", reviewTurnId: "turn", applicationTaskId: null,
      userId: "user_1", sessionId: "session_1", jobId: null, toolCallId: null, type: "other", decision: "approved" as const }
    await expect(classifyReviewedFillReplayBinding(fake.tx, retry)).resolves.toBe("legacy")
    await expect(classifyReviewedFillReplayBinding(fake.tx, { ...retry, requestedSourceTurnId: "source" })).resolves.toBe("unavailable")
  })

  it("fails closed before writing either record when the verified binding is incomplete", async () => {
    const fake = transaction()
    await expect(appendReviewedFillSourceBindingInTransaction(fake.tx, approval, {
      status: "reviewed_approved", jobId: " ", sourceTurnId: "source_turn_1",
    })).rejects.toMatchObject({ code: "approval_integrity_error" })
    expect(fake.raw.applicationTaskEvent.create).not.toHaveBeenCalled()
    expect(fake.raw.agentOutbox.create).not.toHaveBeenCalled()
  })
})
