import { describe, expect, it, vi } from "vitest"
import { REVIEWED_APPLICATION_REVIEW_INTENT } from "@jobcopilot/agent-protocol"
import { buildReviewedFillHandoffOutboxData, REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA } from "@jobcopilot/shared"

import { waitItemId } from "../broker/item-ids"
import type { CommandTransaction } from "../control-plane/commands/transaction"
import { assertFillSourceReservation, inspectReviewedFillHandoff } from "./reviewed-fill-handoff"
import { REVIEWED_MATERIAL_SOURCE_BINDING_SCHEMA, REVIEWED_MATERIAL_SOURCE_BOUND } from "./reviewed-fill-source-binding"
import type { ReviewedFillDelivery } from "./reviewed-fill-handoff-receiver"

const userId = "user_1", sessionId = "session_1", applicationTaskId = "application_1", jobId = "job_1"
const predecessorTurnId = "turn_review", sourceTurnId = "turn_source", rootTaskId = "root_review"
const approvalId = `reviewed-application-review:${predecessorTurnId}`, toolCallId = `review_application:${predecessorTurnId}`
const itemId = waitItemId("approval", approvalId), scopeHash = "a".repeat(64)
const decidedAt = new Date("2026-12-01T10:00:00.000Z"), expiresAt = new Date("2026-12-01T10:10:00.000Z")
const now = new Date("2026-12-01T10:05:00.000Z"), expired = new Date("2026-12-01T11:00:00.000Z")
const title = "Review application materials", body = "Approve these materials for filling only."
const scope = { userId, sessionId, applicationTaskId }
const delivery: ReviewedFillDelivery = { row: { id: "outbox_1", ...buildReviewedFillHandoffOutboxData({
  ...scope, approvalId, predecessorTurnId,
})! }, published: false }
const acceptedEvent = () => ({ taskId: applicationTaskId, type: REVIEWED_MATERIAL_SOURCE_BOUND, actor: "user", body: "Reviewed material source bound.",
  data: { schemaVersion: REVIEWED_MATERIAL_SOURCE_BINDING_SCHEMA, ...scope, approvalId, jobId, reviewTurnId: predecessorTurnId, sourceTurnId },
})

function harness() {
  const approval = { id: approvalId, userId, sessionId, taskId: applicationTaskId, jobId, turnId: predecessorTurnId,
    type: "review_application", status: "approved", toolCallId, scopeHash, resourceHash: "b".repeat(64),
    materialHash: "c".repeat(64), answersHash: "d".repeat(64), revision: 1, title, body,
    payload: { jobId, applicationTaskId }, expiresAt, decidedAt, consumedAt: null }
  const task = { id: applicationTaskId, status: "waiting_for_user", checkpoint: "materials_ready", fillTurnId: null,
    fillTurnUserId: null, fillTurnSessionId: null, workerTaskId: null, startedAt: null, completedAt: null }
  const review = { id: predecessorTurnId, input: { intent: { ...REVIEWED_APPLICATION_REVIEW_INTENT, jobId, sourceTurnId } },
    status: "completed", revision: 5, rootTaskId, completedAt: now, leaseOwnerId: null, leaseExpiresAt: null }
  const wait = { id: itemId, completedAt: decidedAt, content: { waitKind: "approval", approvalId, toolCallId, action: "review_application",
    title, body, decision: "approved", responseAvailable: true, scopeHash, receiptRevision: 1, expiresAt: expiresAt.toISOString(),
    respondedAt: decidedAt.toISOString(), impact: { externalSubmission: false, jobId } } }
  const resolved = { payload: { waitKind: "approval", waitId: approvalId, itemId, turnId: predecessorTurnId, toolCallId,
    status: "approved", nextTurnRevision: 3, answerAvailable: false } }
  const root = { id: rootTaskId, result: { status: "completed", waitId: null, stepCount: 1, toolCallCount: 0,
    finalItemId: `turn:${predecessorTurnId}:item:final:reviewed-application-review:terminal:${predecessorTurnId}` } }
  const readReview = vi.fn().mockResolvedValue(review), readActive = vi.fn().mockResolvedValue(null), readFill = vi.fn().mockResolvedValue(null)
  const tx = {
    agentApproval: { findFirst: vi.fn().mockResolvedValue(approval) }, applicationTask: { findFirst: vi.fn().mockResolvedValue(task) },
    applicationTaskEvent: { findMany: vi.fn().mockResolvedValue([acceptedEvent()]) },
    agentItem: { findFirst: vi.fn().mockResolvedValue(wait) }, agentEvent: { findMany: vi.fn().mockResolvedValue([resolved]) },
    subAgentTask: { findFirst: vi.fn().mockResolvedValue(root) }, agentInput: { findFirst: vi.fn().mockResolvedValue(null) },
    agentTurn: { findFirst: vi.fn(({ where }: { where: { id?: string } }) => where.id === predecessorTurnId ? readReview()
      : where.id ? readFill() : readActive()) },
    $queryRaw: vi.fn().mockResolvedValue([]),
  }
  return { tx, approval, task, review, root, wait, resolved, readReview, readActive, readFill,
    inspect: (at = now, request = delivery) => inspectReviewedFillHandoff(tx as unknown as CommandTransaction, request, at) }
}

describe("reviewed fill handoff proof", () => {
  it("reads one exact accepted binding, the resolved Wait and an ordinarily completed Review Root", async () => {
    const fake = harness()
    await expect(fake.inspect()).resolves.toEqual({ kind: "ready", jobId, sourceTurnId, expiresAt })
    expect(fake.tx.agentApproval.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: {
      id: approvalId, userId, sessionId, taskId: applicationTaskId, turnId: predecessorTurnId,
    } }))
    expect(fake.tx.applicationTaskEvent.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 2, where: {
      taskId: applicationTaskId, type: REVIEWED_MATERIAL_SOURCE_BOUND, OR: [
        { data: { path: ["approvalId"], equals: approvalId } }, { data: { path: ["reviewTurnId"], equals: predecessorTurnId } },
      ],
    } }))
    expect(fake.tx.subAgentTask.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      id: rootTaskId, rootTaskId, sessionId, turnId: predecessorTurnId, status: "completed", attemptCount: 1,
      parentTaskId: null, leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null,
    }) }))
  })

  it.each(["waiting_for_approval", "queued", "in_progress"])("defers a live exact %s predecessor and expires an unlaunched handoff", async status => {
    const fake = harness()
    fake.readReview.mockResolvedValue({ ...fake.review, status, completedAt: null })
    await expect(fake.inspect()).resolves.toEqual({ kind: "deferred" })
    await expect(fake.inspect(expired)).resolves.toEqual({ kind: "terminal" })
    expect(fake.tx.subAgentTask.findFirst).not.toHaveBeenCalled()
  })

  it("defers a completed Review when another Turn is active", async () => {
    const fake = harness()
    fake.readActive.mockResolvedValue({ id: "different_turn" })
    await expect(fake.inspect()).resolves.toEqual({ kind: "deferred" })
  })

  it("ends a pending delivery if its ApplicationTask has already changed before Review completion", async () => {
    const fake = harness()
    fake.readReview.mockResolvedValue({ ...fake.review, status: "in_progress", completedAt: null })
    fake.tx.applicationTask.findFirst.mockResolvedValueOnce({ ...fake.task, status: "filling", workerTaskId: "unrelated_worker_task" })
    await expect(fake.inspect()).resolves.toEqual({ kind: "terminal" })
  })

  it.each([
    [], [acceptedEvent(), acceptedEvent()], [{ ...acceptedEvent(), actor: "worker" }],
    [{ ...acceptedEvent(), data: { ...acceptedEvent().data, jobId: "another_job" } }],
    [{ ...acceptedEvent(), data: { ...acceptedEvent().data, userId: "another_user" } }],
    [{ ...acceptedEvent(), data: { ...acceptedEvent().data, reviewTurnId: "another_review" } }],
    [{ ...acceptedEvent(), data: { ...acceptedEvent().data, sourceTurnId: "another_source" } }],
  ].map(events => [events]))("rejects missing, duplicate, foreign or mismatched acceptance", async events => {
    const fake = harness()
    fake.tx.applicationTaskEvent.findMany.mockResolvedValue(events)
    await expect(fake.inspect()).resolves.toEqual({ kind: "terminal" })
    expect(fake.tx.agentInput.findFirst).not.toHaveBeenCalled()
  })

  it("requires completed Wait and resolved event evidence before trusting a reviewed predecessor", async () => {
    const fake = harness()
    fake.tx.agentItem.findFirst.mockResolvedValueOnce({ ...fake.wait, content: { ...fake.wait.content, responseAvailable: false } })
    fake.tx.agentEvent.findMany.mockResolvedValueOnce([fake.resolved, fake.resolved])
      .mockResolvedValueOnce([{ payload: { ...fake.resolved.payload, nextTurnRevision: 99 } }])
    for (let attempt = 0; attempt < 3; attempt++) await expect(fake.inspect()).resolves.toEqual({ kind: "terminal" })
    expect(fake.tx.subAgentTask.findFirst).not.toHaveBeenCalled()
  })

  it("terminates a failed predecessor or a completed Turn with a nonordinary Root outcome", async () => {
    const fake = harness()
    fake.readReview.mockResolvedValueOnce({ ...fake.review, status: "failed" })
    fake.tx.subAgentTask.findFirst.mockResolvedValueOnce({ ...fake.root, result: { ...fake.root.result, stepCount: 2 } })
    await expect(fake.inspect()).resolves.toEqual({ kind: "terminal" })
    await expect(fake.inspect()).resolves.toEqual({ kind: "terminal" })
  })

  it.each(["interrupted", "cancelled"])("never launches a stopped %s predecessor", async status => {
    const fake = harness()
    fake.readReview.mockResolvedValue({ ...fake.review, status })
    await expect(fake.inspect()).resolves.toEqual({ kind: "terminal" })
    expect(fake.tx.agentInput.findFirst).not.toHaveBeenCalled()
  })

  it("acknowledges an exact existing fill after expiry, and rejects a different pointer, source or command", async () => {
    const fake = harness(), fillTurnId = "turn_fill", clientMessageId = delivery.row.idempotencyKey
    const input = { id: "input_fill", targetTurnId: fillTurnId, acceptedSequence: BigInt(7), delivery: "follow_up" }
    const fillInput = { clientMessageId, reviewedApplicationMaterialSource: { schemaVersion: REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA, sourceTurnId } }
    fake.tx.applicationTask.findFirst.mockResolvedValue({ ...fake.task, fillTurnId, fillTurnSessionId: sessionId, fillTurnUserId: userId })
    fake.tx.agentInput.findFirst.mockResolvedValue(input)
    fake.readFill.mockResolvedValue({ id: fillTurnId, input: fillInput })
    await expect(fake.inspect(expired, { ...delivery, published: true })).resolves.toMatchObject({
      kind: "duplicate", result: { disposition: "duplicate", turnId: fillTurnId, inputId: "input_fill", sequence: "7" },
    })
    expect(fake.tx.agentInput.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { userId, sessionId, clientMessageId } }))
    fake.tx.agentInput.findFirst.mockResolvedValueOnce({ ...input, targetTurnId: "other_fill" })
    await expect(fake.inspect()).resolves.toEqual({ kind: "terminal" })
    fake.readFill.mockResolvedValueOnce({ id: fillTurnId, input: { ...fillInput, clientMessageId: "different_key" } })
      .mockResolvedValueOnce({ id: fillTurnId, input: { ...fillInput, reviewedApplicationMaterialSource: {
        schemaVersion: REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA, sourceTurnId: "different_source",
      } } })
    await expect(fake.inspect()).resolves.toEqual({ kind: "terminal" })
    await expect(fake.inspect()).resolves.toEqual({ kind: "terminal" })
  })

  it.each([[expired, false], [now, true]] as const)("never launches an unbound expired or published delivery", async (at, published) => {
    const fake = harness()
    await expect(fake.inspect(at, { ...delivery, published })).resolves.toEqual({ kind: "terminal" })
  })
})

describe("reviewed fill reservation", () => {
  it("scopes the reservation to the exact approved per-Job ApplicationTask, owner and Session", async () => {
    const { tx } = harness()
    const transaction = tx as unknown as CommandTransaction
    await expect(assertFillSourceReservation(transaction, scope)).resolves.toBeUndefined()
    expect(tx.$queryRaw).toHaveBeenCalledWith(expect.objectContaining({
      sql: expect.stringMatching(/approval\."jobId" = app\."jobId"[\s\S]*app\."id" = \?[\s\S]*approval\."status" = 'approved'[\s\S]*LIMIT 2/),
      values: [REVIEWED_MATERIAL_SOURCE_BOUND, applicationTaskId, sessionId, userId],
    }))
    tx.$queryRaw.mockResolvedValueOnce([{ ...acceptedEvent(), approvalId, reviewTurnId: predecessorTurnId, jobId }])
    await expect(assertFillSourceReservation(transaction, scope)).rejects.toMatchObject({ code: "retry_target_invalid" })
  })

  it("preserves only the same unambiguous acceptance on a marked retry", async () => {
    const { tx } = harness(), transaction = tx as unknown as CommandTransaction
    const row = { ...acceptedEvent(), approvalId, reviewTurnId: predecessorTurnId, jobId }
    tx.$queryRaw.mockResolvedValueOnce([row]).mockResolvedValueOnce([row]).mockResolvedValueOnce([row, row])
    await expect(assertFillSourceReservation(transaction, scope, sourceTurnId)).resolves.toBeUndefined()
    await expect(assertFillSourceReservation(transaction, scope, "unrelated_source")).rejects.toMatchObject({ code: "retry_target_invalid" })
    await expect(assertFillSourceReservation(transaction, scope, sourceTurnId)).rejects.toMatchObject({ code: "retry_target_invalid" })
    await expect(assertFillSourceReservation(transaction, scope, sourceTurnId)).rejects.toMatchObject({ code: "retry_target_invalid" })
  })
})
