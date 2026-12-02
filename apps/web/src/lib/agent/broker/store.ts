import { Prisma, PrismaClient } from "@prisma/client"

import { appendAgentEventWithOutboxInTransaction } from "../session/fact-store"
import { projectQuestionWaitInTransaction } from "./item-projector"
import { waitItemId } from "./item-ids"
import { approvalDecisionFenceError, resolvePendingApprovalInTransaction, type PendingApprovalDecisionInput } from "../approval/decision"
import { hasExactReviewedFillReplayBinding, lockReviewedApprovalPrefix } from "../approval/reviewed-fill-source-binding"
import { bindWorkbenchSubmitEnqueueHandoff, stageWorkbenchSubmitEnqueueHandoff, type WorkbenchSubmitEnqueueAdmission } from "../approval/workbench-submit-enqueue-handoff"
import { ApprovalStoreError } from "../approval/types"
import { AgentWaitError, invalidAnswer, invalidWaitCommand, waitExpired, waitNotFound, waitNotPending, waitRevisionMismatch, waitScopeMismatch } from "./errors"
import type { ApprovalDecisionInput, QuestionAnswerInput, QuestionWaitInput, WaitCommandResult } from "./types"

type Tx = Prisma.TransactionClient
type JsonRecord = Record<string, unknown>
type ApprovalDecisionOptions = { receiptFence?: NonNullable<PendingApprovalDecisionInput["receiptFence"]>; rejectSubmitApproval?: true; enqueueHandoff?: WorkbenchSubmitEnqueueAdmission }
type ExpectedDuplicate = { sessionId: string; userId: string; waitKind: "approval" | "question"; waitId: string; itemId: string;
  turnId: string; status: "approved" | "rejected" | "answered"; nextTurnRevision: number; requestedSourceTurnId?: unknown; approvalOptions?: ApprovalDecisionOptions }

const WAITING_STATUSES = new Set(["waiting_for_approval", "waiting_for_user"])
function json(value: unknown): Prisma.InputJsonValue { return value as Prisma.InputJsonValue }
function record(value: unknown): JsonRecord { return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {} }
function commandKey(clientMessageId: string): string { return `agent-wait-command:${clientMessageId}` }

async function lockSession(tx: Tx, sessionId: string, userId: string): Promise<void> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT "id" FROM "agent_sessions"
    WHERE "id" = ${sessionId} AND "userId" = ${userId}
    FOR UPDATE
  `)
  if (!rows[0]) throw waitNotFound()
}

async function duplicateResult(tx: Tx, key: string, expected: ExpectedDuplicate): Promise<WaitCommandResult | null> {
  const event = await tx.agentEvent.findFirst({
    where: { sessionId: expected.sessionId, idempotencyKey: key },
    select: { sessionId: true, turnId: true, itemId: true, taskId: true, type: true, actor: true, correlationId: true, causationId: true, idempotencyKey: true, sequence: true, payload: true },
  })
  if (!event) return null
  const payload = record(event.payload)
  const kind = payload.waitKind === "approval" || payload.waitKind === "question" ? payload.waitKind : null
  const toolCallId = typeof payload.toolCallId === "string" ? payload.toolCallId : payload.toolCallId === null ? null : undefined
  if (!kind || kind !== expected.waitKind || payload.waitId !== expected.waitId || payload.itemId !== expected.itemId
    || payload.turnId !== expected.turnId || payload.status !== expected.status || payload.nextTurnRevision !== expected.nextTurnRevision
    || payload.answerAvailable !== (expected.status === "answered") || toolCallId === undefined
    || event.sessionId !== expected.sessionId || event.turnId !== expected.turnId || event.itemId !== expected.itemId
    || event.type !== (expected.waitKind === "approval" ? "approval.resolved" : "question.answered")
    || event.actor !== "user" || event.correlationId !== expected.waitId || event.causationId !== expected.itemId
    || event.idempotencyKey !== key) throw new AgentWaitError("wait_not_pending", "The previous wait command does not match this request", 409)
  if (expected.waitKind === "approval") {
    const approval = await tx.agentApproval.findFirst({ where: { id: expected.waitId, userId: expected.userId, sessionId: expected.sessionId },
      select: { id: true, userId: true, sessionId: true, turnId: true, taskId: true, jobId: true, toolCallId: true, type: true, status: true, scopeHash: true, nonceHash: true } })
    const markedReview = expected.waitId.startsWith("reviewed-application-review:") || approval?.toolCallId?.startsWith("review_application:")
    const statusMatches = approval?.status === expected.status
      || (!markedReview && expected.status === "approved" && approval?.status === "consumed")
    if (!approval || approval.id !== expected.waitId || approval.userId !== expected.userId || approval.sessionId !== expected.sessionId
      || approval.turnId !== expected.turnId || !statusMatches || toolCallId !== approval.toolCallId || event.taskId !== approval.taskId
      || (markedReview && approval.type !== "review_application")) throw new AgentWaitError("wait_not_pending", "The previous approval decision is unavailable", 409)
    if (approvalDecisionFenceError(approval, expected.status, expected.approvalOptions)) throw waitScopeMismatch()
    if (expected.status === "answered" || !await hasExactReviewedFillReplayBinding(tx, {
      approvalId: approval.id, reviewTurnId: approval.turnId, applicationTaskId: approval.taskId, userId: approval.userId,
      sessionId: approval.sessionId, jobId: approval.jobId, toolCallId: approval.toolCallId, type: approval.type,
      decision: expected.status, requestedSourceTurnId: expected.requestedSourceTurnId,
    })) throw new AgentWaitError("wait_not_pending", "The previous reviewed decision binding is unavailable", 409)
  } else if (event.taskId !== null) throw new AgentWaitError("wait_not_pending", "The previous question answer is unavailable", 409)
  return {
    waitKind: kind,
    waitId: expected.waitId,
    itemId: expected.itemId,
    turnId: expected.turnId,
    toolCallId,
    disposition: "duplicate",
    status: expected.status,
    nextTurnRevision: expected.nextTurnRevision,
    sequence: event.sequence.toString(),
  }
}

async function activeWait(tx: Tx, input: { sessionId: string; userId: string; itemId: string; expectedTurnId: string; expectedRevision: number }, kind: "approval" | "question") {
  const turn = await tx.agentTurn.findFirst({
    where: { id: input.expectedTurnId, sessionId: input.sessionId, userId: input.userId },
    select: { id: true, status: true, revision: true },
  })
  if (!turn || !WAITING_STATUSES.has(turn.status)) throw waitNotFound()
  if (turn.revision !== input.expectedRevision) throw waitRevisionMismatch(input.expectedRevision, turn.revision)
  const expectedStatus = kind === "approval" ? "waiting_for_approval" : "waiting_for_user"
  if (turn.status !== expectedStatus) throw waitScopeMismatch()
  const item = await tx.agentItem.findFirst({
    where: { id: input.itemId, sessionId: input.sessionId, turnId: turn.id, type: kind === "approval" ? "approval_request" : "question" },
    select: { id: true, status: true, revision: true, content: true },
  })
  if (!item) throw waitNotFound()
  if (item.status !== "started") throw waitNotPending()
  return { turn, item }
}

async function finishWait(
  tx: Tx,
  input: {
    sessionId: string
    userId: string
    waitKind: "approval" | "question"
    waitId: string
    itemId: string
    turnId: string
    taskId: string | null
    itemRevision: number
    turnRevision: number
    toolCallId: string | null
    status: "approved" | "rejected" | "answered"
    itemContent: JsonRecord
    clientMessageId: string; enqueueHandoff?: WorkbenchSubmitEnqueueAdmission
  },
): Promise<WaitCommandResult> {
  const nextTurnRevision = input.turnRevision + 1
  const item = await tx.agentItem.updateMany({
    where: { id: input.itemId, sessionId: input.sessionId, turnId: input.turnId, status: "started", revision: input.itemRevision },
    data: { status: "completed", revision: { increment: 1 }, content: json(input.itemContent), completedAt: new Date() },
  })
  if (item.count !== 1) throw waitNotPending()
  const turn = await tx.agentTurn.updateMany({
    where: { id: input.turnId, sessionId: input.sessionId, userId: input.userId, status: input.waitKind === "approval" ? "waiting_for_approval" : "waiting_for_user", revision: input.turnRevision },
    data: { revision: { increment: 1 } },
  })
  if (turn.count !== 1) throw waitRevisionMismatch(input.turnRevision, input.turnRevision + 1)

  const payload = {
    waitKind: input.waitKind,
    waitId: input.waitId,
    itemId: input.itemId,
    turnId: input.turnId,
    toolCallId: input.toolCallId,
    status: input.status,
    nextTurnRevision,
    answerAvailable: input.status === "answered",
  }
  const accepted = await appendAgentEventWithOutboxInTransaction(tx, {
    sessionId: input.sessionId,
    turnId: input.turnId,
    itemId: input.itemId,
    taskId: input.waitKind === "approval" ? input.taskId : null,
    type: input.waitKind === "approval" ? "approval.resolved" : "question.answered",
    actor: "user",
    correlationId: input.waitId,
    causationId: input.itemId,
    idempotencyKey: commandKey(input.clientMessageId),
    payload: json(payload),
    outboxTopic: "agent.session.event",
  })
  const wake = await appendAgentEventWithOutboxInTransaction(tx, {
    sessionId: input.sessionId,
    turnId: input.turnId,
    itemId: input.itemId,
    taskId: null,
    type: "turn.wakeup",
    actor: "user",
    correlationId: input.turnId,
    causationId: accepted.event.id,
    idempotencyKey: `${commandKey(input.clientMessageId)}:wakeup`,
    payload: json(payload),
    outboxTopic: "agent.turn.wakeup",
  })
  if (input.enqueueHandoff) await stageWorkbenchSubmitEnqueueHandoff(tx, input.enqueueHandoff, accepted, wake)
  return {
    waitKind: input.waitKind,
    waitId: input.waitId,
    itemId: input.itemId,
    turnId: input.turnId,
    toolCallId: input.toolCallId,
    disposition: "resolved",
    status: input.status,
    nextTurnRevision,
    sequence: accepted.event.sequence.toString(),
  }
}

export async function createQuestionWait(db: PrismaClient, input: QuestionWaitInput) {
  if (!input.questionId.trim() || !input.stage.trim() || !input.question.trim()) throw invalidWaitCommand("Question wait fields are required")
  return db.$transaction(async (tx) => {
    await lockSession(tx, input.sessionId, input.userId)
    return projectQuestionWaitInTransaction(tx, input)
  })
}

export async function decideApproval(db: PrismaClient, input: ApprovalDecisionInput, options?: ApprovalDecisionOptions): Promise<WaitCommandResult> {
  return db.$transaction(async (tx) => {
    const enqueueHandoff = options?.enqueueHandoff === undefined ? undefined : await bindWorkbenchSubmitEnqueueHandoff(tx, db, input, options)
    const sourceMaterialFenceAcquired = await lockReviewedApprovalPrefix(tx,
      { approvalId: input.waitId, userId: input.userId, sessionId: input.sessionId }, () => lockSession(tx, input.sessionId, input.userId))
    const itemId = waitItemId("approval", input.waitId)
    const duplicate = await duplicateResult(tx, commandKey(input.clientMessageId), { sessionId: input.sessionId, userId: input.userId, waitKind: "approval", waitId: input.waitId, itemId, turnId: input.expectedTurnId, status: input.decision, nextTurnRevision: input.expectedRevision + 1, requestedSourceTurnId: input.requestedSourceTurnId, approvalOptions: options })
    if (duplicate) return duplicate
    const { turn, item } = await activeWait(tx, { ...input, itemId }, "approval")
    if (item.id !== itemId) throw waitScopeMismatch()
    const now = input.now ?? new Date()
    let approval
    try {
      approval = await resolvePendingApprovalInTransaction(tx, {
        id: input.waitId, userId: input.userId, sessionId: input.sessionId, decision: input.decision, now,
        sourceMaterialFenceAcquired, receiptNonce: input.receiptNonce, requestedSourceTurnId: input.requestedSourceTurnId,
        receiptFence: options?.receiptFence, rejectSubmitApproval: options?.rejectSubmitApproval,
      })
    } catch (error) {
      if (error instanceof ApprovalStoreError) {
        if (error.code === "approval_expired") throw waitExpired()
        if (error.code === "approval_not_found") throw waitNotFound()
        if (error.code === "approval_not_approved" || error.code === "approval_already_consumed") throw waitNotPending()
        throw waitScopeMismatch()
      }
      throw error
    }
    if (approval.turnId !== turn.id) throw waitScopeMismatch()
    const content = record(item.content)
    if (content.approvalId !== approval.id || content.toolCallId !== (approval.toolCallId ?? null) || content.scopeHash !== approval.scopeHash) throw waitScopeMismatch()
    return finishWait(tx, {
      sessionId: input.sessionId, userId: input.userId, waitKind: "approval", waitId: input.waitId, itemId, turnId: turn.id,
      taskId: approval.taskId,
      itemRevision: item.revision, turnRevision: turn.revision, toolCallId: approval.toolCallId,
      status: input.decision, itemContent: { ...content, decision: input.decision, responseAvailable: true, respondedAt: now.toISOString() },
      clientMessageId: input.clientMessageId, enqueueHandoff,
    })
  })
}

export async function answerQuestion(db: PrismaClient, input: QuestionAnswerInput): Promise<WaitCommandResult> {
  const answer = input.answer.trim()
  if (!answer || answer.length > 20_000) throw invalidAnswer("Answer must contain between 1 and 20,000 characters")
  return db.$transaction(async (tx) => {
    await lockSession(tx, input.sessionId, input.userId)
    const itemId = waitItemId("question", input.waitId)
    const duplicate = await duplicateResult(tx, commandKey(input.clientMessageId), { sessionId: input.sessionId, userId: input.userId, waitKind: "question", waitId: input.waitId, itemId, turnId: input.expectedTurnId, status: "answered", nextTurnRevision: input.expectedRevision + 1 })
    if (duplicate) return duplicate
    const { turn, item } = await activeWait(tx, { ...input, itemId }, "question")
    const content = record(item.content)
    if (content.questionId !== input.waitId) throw waitScopeMismatch()
    const options = Array.isArray(content.options) ? content.options : []
    const values = options.flatMap((option) => {
      const row = record(option)
      return typeof row.value === "string" ? [row.value] : []
    })
    if (values.length > 0 && !values.includes(answer)) throw invalidAnswer("Answer is not one of the offered options")
    const toolCallId = typeof content.toolCallId === "string" ? content.toolCallId : null
    return finishWait(tx, {
      sessionId: input.sessionId, userId: input.userId, waitKind: "question", waitId: input.waitId, itemId, turnId: turn.id,
      taskId: null,
      itemRevision: item.revision, turnRevision: turn.revision, toolCallId, status: "answered",
      itemContent: { ...content, answer, answerAvailable: true, answeredAt: (input.now ?? new Date()).toISOString() },
      clientMessageId: input.clientMessageId,
    })
  })
}
