import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Prisma } from "@prisma/client"

const reviewDecision = vi.hoisted(() => ({ read: vi.fn(async (): Promise<
  | { status: "legacy" } | { status: "unavailable" } | { status: "reviewed_rejected" }
  | { status: "reviewed_approved"; jobId: string; sourceTurnId: string }
> => ({ status: "legacy" })) }))
vi.mock("./reviewed-application-review-decision", () => ({ readReviewedApplicationReviewDecision: reviewDecision.read }))

import { resolvePendingApprovalInTransaction } from "./decision"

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
  return { row, tx: tx as unknown as Prisma.TransactionClient, raw: tx, rawQuery: tx.$queryRaw, turnFindFirst: tx.agentTurn.findFirst }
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
    }), select: { id: true } })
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
