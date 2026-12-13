import { describe, expect, it, vi } from "vitest"
import type { PrismaClient } from "@prisma/client"
import { markSubmitQueueRetry, readSubmitQueueRetrySnapshot } from "./submit-queue-retry"

const identity = { userId: "user", sessionId: "session", applicationTaskId: "task", jobId: "job", fillTurnId: "fill", approvalId: "approval" }
function fixture() {
  const task = { ...identity, workerTaskId: "worker", checkpoint: "form_filled", updatedAt: new Date("2026-01-01T00:00:00Z"), status: "waiting_for_authorization", approvalStatus: "approved", consumedAt: null as Date | null }
  const findFirst = vi.fn(async () => ({ workerTaskId: task.workerTaskId, checkpoint: task.checkpoint, updatedAt: task.updatedAt }))
  const updateMany = vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
    const relation = where.fillTurn as { is: { approvals: { some: Record<string, unknown> } } }
    const receipt = relation.is.approvals.some
    const matches = where.id === task.applicationTaskId && where.userId === task.userId && where.sessionId === task.sessionId
      && where.jobId === task.jobId && where.fillTurnId === task.fillTurnId && where.fillTurnUserId === task.userId
      && where.fillTurnSessionId === task.sessionId && where.status === task.status && where.workerTaskId === task.workerTaskId
      && where.checkpoint === task.checkpoint && where.updatedAt === task.updatedAt && receipt.id === task.approvalId && receipt.status === task.approvalStatus
      && receipt.turnId === task.fillTurnId && receipt.taskId === task.applicationTaskId && receipt.consumedAt === task.consumedAt
      && receipt.userId === task.userId && receipt.sessionId === task.sessionId && receipt.jobId === task.jobId && receipt.type === "submit_application"
    return { count: matches ? 1 : 0 }
  })
  const db = { applicationTask: { findFirst, updateMany } } as unknown as PrismaClient
  return { db, task, findFirst, updateMany }
}

describe("submit queue retry fence", () => {
  it("captures the exact original unconsumed receipt and updates only its unchanged attempt", async () => {
    const f = fixture(), snapshot = await readSubmitQueueRetrySnapshot(f.db, identity)
    expect(f.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      fillTurnId: "fill", fillTurnUserId: "user", fillTurnSessionId: "session", checkpoint: { in: ["form_filled", "queue_retry"] },
    }) }))
    await markSubmitQueueRetry(f.db, snapshot, "queue failed")
    expect(await f.updateMany.mock.results[0]!.value).toEqual({ count: 1 })
    expect(f.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { status: "waiting_for_authorization", checkpoint: "queue_retry", error: "queue failed" } }))
  })
  it.each(["fillTurnId", "approvalId", "workerTaskId", "checkpoint", "status", "approvalStatus", "consumedAt", "updatedAt", "jobId", "sessionId", "userId"] as const)("does not alter a later or changed %s", async field => {
    const f = fixture(), snapshot = await readSubmitQueueRetrySnapshot(f.db, identity)
    Object.assign(f.task, { [field]: field === "consumedAt" || field === "updatedAt" ? new Date() : "changed" })
    await markSubmitQueueRetry(f.db, snapshot, "late failure")
    expect(await f.updateMany.mock.results[0]!.value).toEqual({ count: 0 })
  })
  it("does not write without a snapshot or for an unsafe checkpoint", async () => {
    const f = fixture()
    f.findFirst.mockResolvedValueOnce({ workerTaskId: "worker", checkpoint: "submission_authorized", updatedAt: new Date() })
    expect(await readSubmitQueueRetrySnapshot(f.db, identity)).toBeNull()
    await markSubmitQueueRetry(f.db, null, "failure")
    expect(f.updateMany).not.toHaveBeenCalled()
  })
})
