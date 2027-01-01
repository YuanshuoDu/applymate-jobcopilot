import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Prisma, PrismaClient } from "@prisma/client"

const reviewDecision = vi.hoisted(() => ({ read: vi.fn(async (): Promise<
  | { status: "legacy" } | { status: "unavailable" } | { status: "reviewed_rejected" }
  | { status: "reviewed_approved"; jobId: string; sourceTurnId: string }
> => ({ status: "legacy" })) }))
vi.mock("./reviewed-application-review-decision", () => ({ readReviewedApplicationReviewDecision: reviewDecision.read }))

import { resolvePendingApprovalInTransaction } from "./decision"
import { hashApprovalNonce } from "@jobcopilot/agent-protocol"

import { verifyWorkbenchSubmitReplay } from "./decision"

const NOW = new Date("2026-09-01T00:00:00.000Z")

type FreshnessState = { hasRequest: boolean; hasGoalRevision: boolean }

function makeTransaction(
  status: "pending" | "consumed" = "pending",
  freshness: FreshnessState = { hasRequest: true, hasGoalRevision: false },
  sessionPresent = true,
  turnStatus = "in_progress",
) {
  const row = {
    id: "approval_1",
    sessionId: "session_1",
    taskId: "task_1",
    userId: "user_1",
    turnId: "turn_1",
    toolCallId: "call_1",
    type: "submit_application",
    status,
    scopeHash: "scope_hash",
    nonceHash: "nonce_hash",
    revision: 3,
    expiresAt: new Date("2026-09-01T01:00:00.000Z"),
  }
  let queryCount = 0
  const tx = {
    $queryRaw: vi.fn(async () => {
      queryCount += 1
      if (queryCount === 1) return sessionPresent ? [{ id: row.sessionId }] : []
      return [freshness]
    }),
    agentApproval: {
      findFirst: vi.fn(async () => row),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    applicationTaskEvent: {
      findMany: vi.fn(async () => []),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data),
    },
    agentOutbox: { create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data) },
    agentTurn: { findFirst: vi.fn(async () => ({ id: row.turnId, status: turnStatus })) },
  }
  return { row, tx: tx as unknown as Prisma.TransactionClient, raw: tx, rawQuery: tx.$queryRaw, turnFindFirst: tx.agentTurn.findFirst, approvalUpdateMany: tx.agentApproval.updateMany }
}

const input = {
  id: "approval_1",
  userId: "user_1",
  sessionId: "session_1",
  decision: "approved" as const,
  now: NOW,
}

describe("Web pending approval freshness", () => {
  beforeEach(() => reviewDecision.read.mockReset().mockResolvedValue({ status: "legacy" }))

  it("rejects a pending approval after a goal revision event", async () => {
    const fake = makeTransaction("pending", { hasRequest: true, hasGoalRevision: true })

    await expect(resolvePendingApprovalInTransaction(fake.tx, input)).rejects.toMatchObject({ code: "approval_revision_mismatch" })
    expect(fake.tx.agentApproval.updateMany).not.toHaveBeenCalled()
    expect(fake.tx.$queryRaw).toHaveBeenCalledTimes(2)
    const rawCalls = fake.rawQuery.mock.calls as unknown as Array<[unknown]>
    const revisionQuery = rawCalls[1]?.[0] as { strings?: readonly string[] } | undefined
    expect(revisionQuery?.strings?.join(" ")).toContain("'goal.revision'")
    expect(revisionQuery?.strings?.join(" ")).not.toContain('revision."type" IN')
  })

  it("rejects a generic submit approval discovered by the transaction with no writes", async () => {
    const fake = makeTransaction()
    fake.row.type = "submit_application"

    await expect(resolvePendingApprovalInTransaction(fake.tx, { ...input, rejectSubmitApproval: true }))
      .rejects.toMatchObject({ code: "approval_scope_mismatch" })
    expect(fake.approvalUpdateMany).not.toHaveBeenCalled()
  })

  it("fails closed when the durable approval request event is missing", async () => {
    const fake = makeTransaction("pending", { hasRequest: false, hasGoalRevision: false })

    await expect(resolvePendingApprovalInTransaction(fake.tx, input)).rejects.toMatchObject({ code: "approval_integrity_error" })
    expect(fake.tx.agentApproval.updateMany).not.toHaveBeenCalled()
  })

  it("does not let an unavailable reviewed proof reach the legacy decision CAS", async () => {
    const fake = makeTransaction()
    reviewDecision.read.mockResolvedValueOnce({ status: "unavailable" })

    await expect(resolvePendingApprovalInTransaction(fake.tx, input)).rejects.toMatchObject({
      code: "approval_scope_mismatch",
    })
    expect(fake.tx.agentApproval.updateMany).not.toHaveBeenCalled()
    expect(fake.tx.$queryRaw).not.toHaveBeenCalled()
  })

  it("commits the private source binding and Fill outbox only for a verified reviewed approval", async () => {
    const fake = makeTransaction()
    fake.row.type = "review_application"
    reviewDecision.read.mockResolvedValueOnce({ status: "reviewed_approved", jobId: "job_1", sourceTurnId: "source_turn_1" })

    await expect(resolvePendingApprovalInTransaction(fake.tx, { ...input, sourceMaterialFenceAcquired: true })).resolves.toMatchObject({ status: "pending" })

    expect(fake.raw.agentApproval.updateMany).toHaveBeenCalledOnce()
    expect(fake.raw.applicationTaskEvent.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      taskId: "task_1", type: "reviewed_material_source_bound", actor: "user",
      data: expect.objectContaining({ approvalId: "approval_1", reviewTurnId: "turn_1", applicationTaskId: "task_1",
        userId: "user_1", sessionId: "session_1", jobId: "job_1", sourceTurnId: "source_turn_1" }),
    }) })
    expect(fake.raw.agentOutbox.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      topic: "agent.reviewed-fill.dispatch", aggregateId: "session_1", idempotencyKey: "agent-reviewed-fill:approval_1",
      payload: expect.objectContaining({ schemaVersion: "agent-harness.v2.reviewed-fill-handoff.v1", predecessorTurnId: "turn_1" }),
    }) })
    expect(fake.raw.agentApproval.updateMany.mock.invocationCallOrder[0]).toBeLessThan(fake.raw.applicationTaskEvent.create.mock.invocationCallOrder[0])
    expect(fake.raw.applicationTaskEvent.create.mock.invocationCallOrder[0]).toBeLessThan(fake.raw.agentOutbox.create.mock.invocationCallOrder[0])
  })

  it("resolves a reviewed rejection without writing a Fill binding or handoff", async () => {
    const fake = makeTransaction()
    fake.row.type = "review_application"
    reviewDecision.read.mockResolvedValueOnce({ status: "reviewed_rejected" })

    await expect(resolvePendingApprovalInTransaction(fake.tx, { ...input, decision: "rejected", sourceMaterialFenceAcquired: true }))
      .resolves.toMatchObject({ status: "pending" })
    expect(fake.raw.agentApproval.updateMany).toHaveBeenCalledOnce()
    expect(fake.raw.applicationTaskEvent.create).not.toHaveBeenCalled()
    expect(fake.raw.agentOutbox.create).not.toHaveBeenCalled()
  })

  it("rejects a terminal Turn after locking its session", async () => {
    const fake = makeTransaction("pending", undefined, true, "interrupted")

    await expect(resolvePendingApprovalInTransaction(fake.tx, input)).rejects.toMatchObject({
      code: "approval_scope_mismatch",
      message: "Approval turn is no longer active",
    })
    expect(fake.rawQuery.mock.invocationCallOrder[0]).toBeLessThan(fake.turnFindFirst.mock.invocationCallOrder[0])
    expect(fake.tx.$queryRaw).toHaveBeenCalledOnce()
    expect(fake.tx.agentApproval.updateMany).not.toHaveBeenCalled()
  })

  it("resolves a fresh pending approval after locking its session", async () => {
    const fake = makeTransaction()

    await expect(resolvePendingApprovalInTransaction(fake.tx, input)).resolves.toMatchObject({ id: input.id, status: "pending" })
    expect(fake.tx.agentApproval.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: input.id, status: "pending", revision: 3 }),
      data: { status: "approved", decidedAt: NOW },
    })
    expect(fake.tx.$queryRaw).toHaveBeenCalledTimes(2)
  })

  it("binds the approval decision CAS to the nonce-bearing scope", async () => {
    const fake = makeTransaction()
    const receiptFence = { type: "submit_application" as const, scopeHash: "scope_hash", nonceHash: "nonce_hash" }

    await resolvePendingApprovalInTransaction(fake.tx, { ...input, receiptFence })

    expect(fake.tx.agentApproval.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ status: "pending", type: "submit_application", scopeHash: "scope_hash", nonceHash: "nonce_hash" }),
      data: { status: "approved", decidedAt: NOW },
    })
  })

  it("does not resolve the Turn or write events when receipt rotation wins the decision CAS", async () => {
    const fake = makeTransaction()
    fake.approvalUpdateMany.mockResolvedValueOnce({ count: 0 })

    await expect(resolvePendingApprovalInTransaction(fake.tx, {
      ...input, receiptFence: { type: "submit_application", scopeHash: "scope_hash", nonceHash: "nonce_hash" },
    })).rejects.toMatchObject({ code: "approval_not_approved" })
    expect(fake.approvalUpdateMany).toHaveBeenCalledOnce()
  })

  it("preserves consumed receipt replay semantics without a freshness read", async () => {
    const fake = makeTransaction("consumed", { hasRequest: true, hasGoalRevision: true })

    await expect(resolvePendingApprovalInTransaction(fake.tx, input)).rejects.toMatchObject({ code: "approval_already_consumed" })
    expect(fake.tx.$queryRaw).not.toHaveBeenCalled()
    expect(fake.tx.agentApproval.updateMany).not.toHaveBeenCalled()
  })

  it("fails closed when the approval session cannot be locked", async () => {
    const fake = makeTransaction("pending", { hasRequest: true, hasGoalRevision: false }, false)

    await expect(resolvePendingApprovalInTransaction(fake.tx, input)).rejects.toMatchObject({ code: "approval_not_found" })
    expect(fake.tx.agentApproval.updateMany).not.toHaveBeenCalled()
  })
})

describe("Workbench submit queue replay proof", () => {
  async function replayFixture(overrides: { eventRevision?: number; itemBody?: string; itemAction?: string; nonceHash?: string; status?: string } = {}) {
    const expiresAt = new Date("2026-09-01T01:00:00.000Z")
    const approval = {
      id: "approval_workbench", userId: "user_1", sessionId: "session_1", taskId: "task_1", turnId: "turn_1", toolCallId: "call_1",
      jobId: "job_1", type: "submit_application", status: overrides.status ?? "approved", title: "Submit application", body: "Ready to submit?",
      payload: { applicationTaskId: "task_1", jobId: "job_1" }, scopeHash: "scope_hash", nonceHash: overrides.nonceHash ?? await hashApprovalNonce("nonce_workbench"), revision: 6, expiresAt,
    }
    const db = {
      agentApproval: { findFirst: vi.fn(async () => approval) },
      agentItem: { findFirst: vi.fn(async () => ({ content: {
        waitKind: "approval", approvalId: approval.id, toolCallId: approval.toolCallId, action: overrides.itemAction ?? approval.type,
        title: approval.title, body: overrides.itemBody ?? approval.body, scopeHash: approval.scopeHash, receiptRevision: approval.revision,
        expiresAt: expiresAt.toISOString(), decision: "approved", responseAvailable: true,
      } })) },
      agentEvent: { findFirst: vi.fn(async () => ({ payload: {
        waitKind: "approval", waitId: approval.id, itemId: "agent-wait:approval:approval_workbench", turnId: approval.turnId,
        toolCallId: approval.toolCallId, status: "approved", answerAvailable: false, nextTurnRevision: overrides.eventRevision ?? 8,
      } })) },
    }
    return { db, approval, ...db, expiresAt }
  }

  const replayInput = { approvalId: "approval_workbench", userId: "user_1", sessionId: "session_1", turnId: "turn_1", expectedRevision: 7, nonce: "nonce_workbench" }

  it("requires the exact owner-scoped resolved item, command, nonce and Turn revision", async () => {
    const fake = await replayFixture()
    await expect(verifyWorkbenchSubmitReplay(fake.db as unknown as PrismaClient, replayInput)).resolves.toBe(true)
    expect(fake.agentApproval.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: {
      id: replayInput.approvalId, userId: replayInput.userId, sessionId: replayInput.sessionId, turnId: replayInput.turnId,
      type: "submit_application", status: { in: ["approved", "consumed"] },
    } }))
    expect(fake.agentItem.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: {
      id: "agent-wait:approval:approval_workbench", sessionId: "session_1", turnId: "turn_1", type: "approval_request", status: "completed", revision: 1,
    } }))
    expect(fake.agentEvent.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      type: "approval.resolved", actor: "user", correlationId: replayInput.approvalId, causationId: "agent-wait:approval:approval_workbench",
      idempotencyKey: "agent-wait-command:legacy-approval:approval_workbench:approved",
    }) }))
  })

  it.each([
    { eventRevision: 7 },
    { itemBody: "changed body" },
    { itemAction: "review_application" },
    { nonceHash: "wrong_nonce_hash" },
    { status: "pending" },
  ])("rejects replay when its durable receipt proof changes", async override => {
    const fake = await replayFixture(override)
    await expect(verifyWorkbenchSubmitReplay(fake.db as unknown as PrismaClient, replayInput)).resolves.toBe(false)
  })
})
