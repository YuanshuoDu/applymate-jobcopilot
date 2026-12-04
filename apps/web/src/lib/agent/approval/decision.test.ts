import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Prisma, PrismaClient } from "@prisma/client"
import { hashApprovalNonce } from "@jobcopilot/agent-protocol"

const reviewed = vi.hoisted(() => ({ read: vi.fn(), append: vi.fn() }))
vi.mock("./reviewed-application-review-decision", () => ({ readReviewedApplicationReviewDecision: reviewed.read }))
vi.mock("./reviewed-fill-source-binding", () => ({ appendReviewedFillSourceBindingInTransaction: reviewed.append }))

import { resolvePendingApprovalInTransaction, verifyWorkbenchSubmitReplay } from "./decision"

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
      if (queryCount === 2) return [freshness]
      return [{ id: queryCount === 3 ? row.turnId : row.id }]
    }),
    agentApproval: {
      findFirst: vi.fn(async () => row),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    agentTurn: { findFirst: vi.fn(async () => ({ id: row.turnId, status: turnStatus })) },
  }
  return { row, tx: tx as unknown as Prisma.TransactionClient, rawQuery: tx.$queryRaw, turnFindFirst: tx.agentTurn.findFirst, approvalUpdateMany: tx.agentApproval.updateMany }
}

const input = {
  id: "approval_1",
  userId: "user_1",
  sessionId: "session_1",
  decision: "approved" as const,
  now: NOW,
}

beforeEach(() => {
  reviewed.read.mockReset().mockResolvedValue({ status: "legacy" })
  reviewed.append.mockReset().mockResolvedValue(undefined)
})

describe("Web pending approval freshness", () => {
  it("locks the reviewed Turn and receipt, then appends the bound source only after the CAS", async () => {
    const fake = makeTransaction()
    fake.row.type = "review_application"
    reviewed.read.mockResolvedValue({ status: "reviewed_approved", jobId: "job_1", sourceTurnId: "source_1" })
    await resolvePendingApprovalInTransaction(fake.tx, { ...input, sourceMaterialFenceAcquired: true, receiptNonce: "nonce" })
    expect(fake.rawQuery).toHaveBeenCalledTimes(5)
    expect(fake.rawQuery.mock.invocationCallOrder[3]).toBeLessThan(reviewed.read.mock.invocationCallOrder[0]!)
    expect(reviewed.read.mock.invocationCallOrder[0]).toBeLessThan(fake.rawQuery.mock.invocationCallOrder[4]!)
    expect(fake.rawQuery.mock.invocationCallOrder[4]).toBeLessThan(fake.approvalUpdateMany.mock.invocationCallOrder[0]!)
    expect(fake.approvalUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(reviewed.append.mock.invocationCallOrder[0]!)
    expect(fake.approvalUpdateMany).toHaveBeenCalledWith({ where: expect.objectContaining({ type: "review_application",
      scopeHash: "scope_hash", nonceHash: "nonce_hash", revision: 3 }), data: { status: "approved", decidedAt: NOW } })
  })

  it("never appends a handoff for a rejected or unavailable reviewed decision", async () => {
    const rejected = makeTransaction(); rejected.row.type = "review_application"
    reviewed.read.mockResolvedValueOnce({ status: "reviewed_rejected" })
    await resolvePendingApprovalInTransaction(rejected.tx, { ...input, decision: "rejected", sourceMaterialFenceAcquired: true })
    expect(reviewed.append).not.toHaveBeenCalled()
    const unavailable = makeTransaction(); unavailable.row.type = "review_application"
    reviewed.read.mockResolvedValueOnce({ status: "unavailable" })
    await expect(resolvePendingApprovalInTransaction(unavailable.tx, input)).rejects.toMatchObject({ code: "approval_scope_mismatch" })
    expect(unavailable.approvalUpdateMany).not.toHaveBeenCalled()
  })

  it("does not append a reviewed handoff when the receipt CAS loses a rotation", async () => {
    const fake = makeTransaction(); fake.row.type = "review_application"
    reviewed.read.mockResolvedValue({ status: "reviewed_approved", jobId: "job_1", sourceTurnId: "source_1" })
    fake.approvalUpdateMany.mockResolvedValueOnce({ count: 0 })
    await expect(resolvePendingApprovalInTransaction(fake.tx, { ...input, sourceMaterialFenceAcquired: true }))
      .rejects.toMatchObject({ code: "approval_not_approved" })
    expect(reviewed.append).not.toHaveBeenCalled()
  })

  it("rejects a reviewed receipt that expires while waiting for the row locks", async () => {
    const fake = makeTransaction(); fake.row.type = "review_application"
    reviewed.read.mockResolvedValue({ status: "reviewed_approved", jobId: "job_1", sourceTurnId: "source_1" })
    fake.rawQuery.mockResolvedValueOnce([{ id: "session_1" }]).mockResolvedValueOnce([{ hasRequest: true, hasGoalRevision: false }])
      .mockResolvedValueOnce([{ id: "turn_1" }]).mockResolvedValueOnce([{ id: "approval_1" }]).mockResolvedValueOnce([])
    await expect(resolvePendingApprovalInTransaction(fake.tx, { ...input, sourceMaterialFenceAcquired: true }))
      .rejects.toMatchObject({ code: "approval_expired" })
    expect(reviewed.read).toHaveBeenCalledOnce()
    expect(fake.approvalUpdateMany).not.toHaveBeenCalled()
  })

  it("keeps an ordinary review without an expiry on its existing legacy path", async () => {
    const fake = makeTransaction(); fake.row.type = "review_application"
    Object.assign(fake.row, { expiresAt: null })
    await resolvePendingApprovalInTransaction(fake.tx, { ...input, sourceMaterialFenceAcquired: true })
    expect(fake.rawQuery).toHaveBeenCalledTimes(4)
    expect(fake.approvalUpdateMany).toHaveBeenCalledOnce()
    expect(reviewed.append).not.toHaveBeenCalled()
  })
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
