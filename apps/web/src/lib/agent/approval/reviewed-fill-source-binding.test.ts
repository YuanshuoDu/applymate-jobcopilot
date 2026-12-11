import type { Prisma } from "@prisma/client"
import { beforeEach, describe, expect, it, vi } from "vitest"

const fence = vi.hoisted(() => ({ acquire: vi.fn(async (_tx: unknown, _users: readonly string[]) => undefined) }))
const tenant = vi.hoisted(() => ({ rls: false, authenticated: false }))

vi.mock("../source-material-fence", () => ({ acquireSourceMaterialFence: fence.acquire }))
vi.mock("@/lib/db/tenant-store", () => ({
  tenantRlsEnabled: () => tenant.rls,
  isTenantContextAuthenticated: (userId: string) => tenant.authenticated && userId === "user_1",
}))

import { buildReviewedFillHandoffOutboxData } from "@jobcopilot/shared"
import { acquireSourceMaterialFence } from "../source-material-fence"
import {
  appendReviewedFillSourceBindingInTransaction,
  hasExactReviewedFillReplayBinding,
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
    applicationTaskEvent: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data),
      findMany: vi.fn(async () => [] as Record<string, unknown>[]),
    },
    agentOutbox: { create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: "outbox_1", ...data })) },
    $queryRaw: vi.fn(async (_query?: unknown, _value?: unknown) => [{ registered: true }]),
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
  beforeEach(() => {
    fence.acquire.mockClear()
    tenant.rls = false
    tenant.authenticated = false
  })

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
    expect(fake.raw.agentOutbox.create).toHaveBeenCalledWith({
      data: expect.objectContaining(expected!), select: { id: true },
    })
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
    const binding = {
      schemaVersion: REVIEWED_MATERIAL_SOURCE_BINDING_SCHEMA, approvalId: "approval_1", reviewTurnId: "review_turn_1",
      applicationTaskId: "application_task_1", userId: "user_1", sessionId: "session_1", jobId: "job_1", sourceTurnId: "source_turn_1",
    }
    fake.raw.applicationTaskEvent.findMany.mockResolvedValue([{
      taskId: "application_task_1", type: REVIEWED_MATERIAL_SOURCE_BOUND,
      actor: "user", body: "Reviewed material source bound.", data: binding,
    }])
    const retry = {
      approvalId: "approval_1", reviewTurnId: "review_turn_1", applicationTaskId: "application_task_1",
      userId: "user_1", sessionId: "session_1", jobId: "job_1", toolCallId: "review_application:review_turn_1",
      type: "review_application", decision: "approved" as const,
    }

    await expect(hasExactReviewedFillReplayBinding(fake.tx, { ...retry, requestedSourceTurnId: "source_turn_1" })).resolves.toBe(true)
    await expect(hasExactReviewedFillReplayBinding(fake.tx, { ...retry, requestedSourceTurnId: "other_source" })).resolves.toBe(false)
    fake.raw.applicationTaskEvent.findMany.mockResolvedValue([])
    await expect(hasExactReviewedFillReplayBinding(fake.tx, { ...retry, decision: "rejected" })).resolves.toBe(true)
    fake.raw.applicationTaskEvent.findMany.mockResolvedValue([{ id: "unexpected_binding" }])
    await expect(hasExactReviewedFillReplayBinding(fake.tx, { ...retry, decision: "rejected" })).resolves.toBe(false)
  })

  it("fails closed before writing either record when the verified binding is incomplete", async () => {
    const fake = transaction()
    await expect(appendReviewedFillSourceBindingInTransaction(fake.tx, approval, {
      status: "reviewed_approved", jobId: " ", sourceTurnId: "source_turn_1",
    })).rejects.toMatchObject({ code: "approval_integrity_error" })
    expect(fake.raw.applicationTaskEvent.create).not.toHaveBeenCalled()
    expect(fake.raw.agentOutbox.create).not.toHaveBeenCalled()
  })

  it("registers the persisted outbox owner only inside an authenticated RLS transaction", async () => {
    const fake = transaction()
    tenant.rls = true
    tenant.authenticated = true
    await appendReviewedFillSourceBindingInTransaction(fake.tx, approval, source)

    expect(fake.raw.$queryRaw).toHaveBeenCalledOnce()
    expect(String(fake.raw.$queryRaw.mock.calls[0]?.[0])).toContain("register_reviewed_fill_handoff_owner")
    expect(fake.raw.$queryRaw.mock.calls[0]?.[1]).toBe("outbox_1")
  })

  it("rolls back rather than registering without authenticated tenant proof or a positive owner receipt", async () => {
    const unauthenticated = transaction()
    tenant.rls = true
    await expect(appendReviewedFillSourceBindingInTransaction(unauthenticated.tx, approval, source))
      .rejects.toMatchObject({ code: "approval_integrity_error" })
    expect(unauthenticated.raw.$queryRaw).not.toHaveBeenCalled()

    const unavailable = transaction()
    tenant.authenticated = true
    unavailable.raw.$queryRaw.mockResolvedValueOnce([{ registered: false }])
    await expect(appendReviewedFillSourceBindingInTransaction(unavailable.tx, approval, source))
      .rejects.toMatchObject({ code: "approval_integrity_error" })
  })
})
