import { describe, expect, it, vi } from "vitest"
import type { Prisma, PrismaClient } from "@prisma/client"
import { REVIEWED_APPLICATION_REVIEW_INTENT } from "@jobcopilot/agent-protocol"
import { buildReviewedFillHandoffOutboxData } from "@jobcopilot/shared"
import { waitItemId } from "../broker/item-ids"
import { REVIEWED_MATERIAL_SOURCE_BINDING_SCHEMA, REVIEWED_MATERIAL_SOURCE_BOUND } from "./reviewed-fill-source-binding"
const mocks = vi.hoisted(() => ({ fence: vi.fn(), classify: vi.fn() }))
vi.mock("../source-material-fence", () => ({ acquireSourceMaterialFence: mocks.fence }))
vi.mock("./reviewed-fill-admission", () => ({ classifyReviewedFillMaterial: mocks.classify }))
import { readReviewedFillDeliveryStatuses } from "./reviewed-fill-delivery-status"

const userId = "owner", sessionId = "session", applicationTaskId = "task", jobId = "job", predecessorTurnId = "review", sourceTurnId = "source", rootTaskId = "root"
const approvalId = `reviewed-application-review:${predecessorTurnId}`, toolCallId = `review_application:${predecessorTurnId}`
const itemId = waitItemId("approval", approvalId), hash = "a".repeat(64), title = "Review", body = "Review before fill"
const decidedAt = new Date(Date.now() - 10_000), expiresAt = new Date(Date.now() + 60_000)
const identity = { userId, sessionId, applicationTaskId, approvalId, predecessorTurnId }

function harness() {
  mocks.fence.mockReset().mockResolvedValue(undefined)
  mocks.classify.mockReset().mockImplementation(async (_tx, _delivery, _job, _source, hooks) => { await hooks.onAuthenticated(); return "valid" })
  const task = { id: applicationTaskId, userId, sessionId, jobId, status: "waiting_for_user", checkpoint: "materials_ready",
    fillTurnId: null, fillTurnSessionId: null, fillTurnUserId: null, workerTaskId: null, startedAt: null, completedAt: null }
  const approval = { id: approvalId, userId, sessionId, taskId: applicationTaskId, jobId, turnId: predecessorTurnId,
    type: "review_application", status: "approved", toolCallId, scopeHash: hash, resourceHash: hash, materialHash: hash,
    answersHash: hash, revision: 1, title, body, payload: { jobId, applicationTaskId }, expiresAt, decidedAt, consumedAt: null }
  const outbox = { id: "outbox", ...buildReviewedFillHandoffOutboxData(identity)!, publishedAt: null }
  const event = { taskId: applicationTaskId, type: REVIEWED_MATERIAL_SOURCE_BOUND, actor: "user", body: "Reviewed material source bound.",
    data: { schemaVersion: REVIEWED_MATERIAL_SOURCE_BINDING_SCHEMA, userId, sessionId, applicationTaskId, approvalId,
      reviewTurnId: predecessorTurnId, jobId, sourceTurnId } }
  const review = { id: predecessorTurnId, input: { intent: { ...REVIEWED_APPLICATION_REVIEW_INTENT, jobId, sourceTurnId } },
    status: "completed", revision: 5, rootTaskId, completedAt: decidedAt, leaseOwnerId: null, leaseExpiresAt: null }
  const wait = { id: itemId, completedAt: decidedAt, content: { waitKind: "approval", approvalId, toolCallId, action: "review_application",
    title, body, decision: "approved", responseAvailable: true, scopeHash: hash, receiptRevision: 1, expiresAt: expiresAt.toISOString(),
    respondedAt: decidedAt.toISOString(), impact: { externalSubmission: false, jobId } } }
  const resolved = { payload: { waitKind: "approval", waitId: approvalId, itemId, turnId: predecessorTurnId, toolCallId,
    status: "approved", nextTurnRevision: 3, answerAvailable: false } }
  const root = { id: rootTaskId, result: { status: "completed", waitId: null, stepCount: 1, toolCallCount: 0,
    finalItemId: `turn:${predecessorTurnId}:item:final:reviewed-application-review:terminal:${predecessorTurnId}` } }
  const tx = {
    $executeRaw: vi.fn().mockResolvedValue(0),
    $queryRaw: vi.fn((_query: Prisma.Sql) => Promise.resolve([{ id: applicationTaskId }])).mockResolvedValueOnce([{ id: sessionId }]),
    applicationTask: { findMany: vi.fn().mockResolvedValue([task]), findFirst: vi.fn().mockResolvedValue(task) },
    agentApproval: { findMany: vi.fn().mockResolvedValue([approval]), findFirst: vi.fn().mockResolvedValue(approval) },
    agentOutbox: { findMany: vi.fn().mockResolvedValue([outbox]) },
    applicationTaskEvent: { findMany: vi.fn().mockResolvedValue([event]) },
    agentItem: { findFirst: vi.fn().mockResolvedValue(wait) }, agentEvent: { findMany: vi.fn().mockResolvedValue([resolved]) },
    subAgentTask: { findFirst: vi.fn().mockResolvedValue(root) }, agentInput: { findFirst: vi.fn().mockResolvedValue(null) },
    agentTurn: { findFirst: vi.fn(({ where }: { where: { id?: string } }) => Promise.resolve(where.id === predecessorTurnId ? review : null)) },
  }
  const db = { $transaction: vi.fn((work: (client: typeof tx) => unknown) => work(tx)) }
  return { tx, db: db as unknown as PrismaClient, task, approval, outbox, event, wait, review }
}

const read = (h: ReturnType<typeof harness>) => readReviewedFillDeliveryStatuses(h.db, userId, sessionId)

describe("reviewed fill delivery display", () => {
  it("uses the canonical proof under the owned Session lock and reveals only pending task id", async () => {
    const h = harness()
    await expect(read(h)).resolves.toEqual({ tasks: [{ id: applicationTaskId, reviewedFillDelivery: "pending" }] })
    expect(h.tx.$queryRaw).toHaveBeenCalledTimes(3)
    expect(mocks.fence.mock.invocationCallOrder[0]).toBeLessThan(h.tx.$queryRaw.mock.invocationCallOrder[0]!)
    const finalRead = h.tx.$queryRaw.mock.calls[1]![0]
    expect(finalRead.sql).toContain('outbox."publishedAt" IS NULL')
    expect(finalRead.sql).toContain('task."fillTurnId" IS NULL')
    expect(finalRead.sql).toContain('approval."expiresAt" > clock_timestamp()')
    expect(h.tx.applicationTask.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ userId, sessionId, job: { userId } }), take: 101 }))
    expect(h.tx.agentOutbox.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ aggregateId: sessionId, idempotencyKey: h.outbox.idempotencyKey }), take: 2 }))
    expect(h.tx.agentItem.findFirst).toHaveBeenCalledOnce()
    expect(h.tx.applicationTaskEvent.findMany).toHaveBeenCalledTimes(2)
    expect(mocks.classify).toHaveBeenCalledWith(h.tx, expect.objectContaining({ published: false }), jobId, sourceTurnId, expect.any(Object))
  })
  it("includes a verified deferred predecessor", async () => {
    const h = harness()
    h.tx.agentTurn.findFirst.mockResolvedValueOnce({ ...h.review, status: "in_progress" })
    await expect(read(h)).resolves.toEqual({ tasks: [{ id: applicationTaskId, reviewedFillDelivery: "pending" }] })
  })
  it("returns unavailable only after exact authentication when material changes", async () => {
    const h = harness()
    mocks.classify.mockImplementationOnce(async (_tx, _delivery, _job, _source, hooks) => { await hooks.onAuthenticated(); return "unavailable" })
    await expect(read(h)).resolves.toEqual({ tasks: [{ id: applicationTaskId, reviewedFillDelivery: "unavailable" }] })
    expect(h.tx.$executeRaw).toHaveBeenCalledTimes(2)
  })
  it("suppresses unauthenticated material and rolls back a post-authentication read error", async () => {
    const invalid = harness(); mocks.classify.mockResolvedValueOnce("invalid")
    await expect(read(invalid)).resolves.toEqual({ tasks: [] })
    const failed = harness()
    mocks.classify.mockImplementationOnce(async (_tx, _delivery, _job, _source, hooks) => {
      await hooks.onAuthenticated(); await hooks.onMaterialError(); return "unavailable"
    })
    await expect(read(failed)).resolves.toEqual({ tasks: [{ id: applicationTaskId, reviewedFillDelivery: "unavailable" }] })
    expect(failed.tx.$executeRaw).toHaveBeenCalledTimes(3)
  })
  it.each(["foreign-task", "bound-fill", "duplicate-approval", "foreign-approval", "expired", "consumed", "duplicate-outbox", "published", "foreign-outbox", "malformed-outbox", "bad-event", "duplicate-event", "bad-wait", "failed-predecessor", "lock-error", "outbox-error", "final-changed"])("does not expose pending for %s", async kind => {
    const h = harness()
    switch (kind) {
      case "foreign-task": h.tx.applicationTask.findMany.mockResolvedValue([{ ...h.task, userId: "foreign" }]); break
      case "bound-fill": h.tx.applicationTask.findMany.mockResolvedValue([{ ...h.task, fillTurnId: "fill" }]); break
      case "duplicate-approval": h.tx.agentApproval.findMany.mockResolvedValue([h.approval, h.approval]); break
      case "foreign-approval": h.tx.agentApproval.findMany.mockResolvedValue([{ ...h.approval, sessionId: "foreign" }]); break
      case "expired": h.tx.agentApproval.findMany.mockResolvedValue([{ ...h.approval, expiresAt: new Date(0) }]); break
      case "consumed": h.tx.agentApproval.findMany.mockResolvedValue([{ ...h.approval, consumedAt: new Date() }]); break
      case "duplicate-outbox": h.tx.agentOutbox.findMany.mockResolvedValue([h.outbox, h.outbox]); break
      case "published": h.tx.agentOutbox.findMany.mockResolvedValue([{ ...h.outbox, publishedAt: new Date() }]); break
      case "foreign-outbox": h.tx.agentOutbox.findMany.mockResolvedValue([{ ...h.outbox, payload: { ...h.outbox.payload, userId: "foreign" } }]); break
      case "malformed-outbox": h.tx.agentOutbox.findMany.mockResolvedValue([{ ...h.outbox, payload: { ...h.outbox.payload, extra: true } }]); break
      case "bad-event": h.tx.applicationTaskEvent.findMany.mockResolvedValue([{ ...h.event, actor: "worker" }]); break
      case "duplicate-event": h.tx.applicationTaskEvent.findMany.mockResolvedValue([h.event, h.event]); break
      case "failed-predecessor": h.tx.agentTurn.findFirst.mockResolvedValueOnce({ ...h.review, status: "failed" }); break
      case "bad-wait": h.tx.agentItem.findFirst.mockResolvedValue({ ...h.wait, content: { ...h.wait.content, responseAvailable: false } }); break
      case "lock-error": h.tx.$queryRaw.mockRejectedValue(new Error("private")); break
      case "outbox-error": h.tx.agentOutbox.findMany.mockRejectedValue(new Error("private")); break
      case "final-changed": h.tx.$queryRaw.mockReset().mockResolvedValueOnce([{ id: sessionId }]).mockResolvedValue([]); break
    }
    await expect(read(h)).resolves.toEqual({ tasks: [] })
  })
  it("suppresses a delivery acknowledged or changed after material verification", async () => {
    const h = harness()
    h.tx.$queryRaw.mockReset().mockResolvedValueOnce([{ id: sessionId }]).mockResolvedValueOnce([{ id: applicationTaskId }]).mockResolvedValueOnce([])
    await expect(read(h)).resolves.toEqual({ tasks: [] })
    expect(mocks.classify).toHaveBeenCalledOnce()
    expect(h.tx.$queryRaw).toHaveBeenCalledTimes(3)
  })
  it("rejects an oversized candidate set and invalid caller scope", async () => {
    const h = harness(); h.tx.applicationTask.findMany.mockResolvedValue(Array.from({ length: 101 }, () => h.task))
    await expect(read(h)).resolves.toEqual({ tasks: [] })
    await expect(readReviewedFillDeliveryStatuses(h.db, "", sessionId)).resolves.toEqual({ tasks: [] })
    expect(h.tx.agentApproval.findMany).not.toHaveBeenCalled()
  })
})
