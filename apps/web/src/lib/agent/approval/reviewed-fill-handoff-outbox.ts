import type { Prisma } from "@prisma/client"
import { hashApprovalNonce } from "@jobcopilot/agent-protocol"
import { parseReviewedFillHandoffOutboxRow, reviewedFillHandoffIdempotencyKey } from "@jobcopilot/shared"
import { waitItemId } from "../broker/item-ids"
import type { ApprovalDecisionInput, WaitCommandResult } from "../broker/types"
import { classifyReviewedFillReplayBinding } from "./reviewed-fill-source-binding"

/** A duplicate may acknowledge only the already committed exact reviewed handoff. */
export async function exactReviewedApprovalReplay(
  tx: Prisma.TransactionClient, input: ApprovalDecisionInput, duplicate: WaitCommandResult, sourceFence: boolean,
): Promise<boolean> {
  const approval = await tx.agentApproval.findFirst({
    where: { id: input.waitId, userId: input.userId, sessionId: input.sessionId },
    select: { id: true, userId: true, sessionId: true, turnId: true, taskId: true, jobId: true,
      toolCallId: true, type: true, status: true, nonceHash: true },
  })
  if (!approval || !approval.turnId) return false
  const classification = await classifyReviewedFillReplayBinding(tx, {
    approvalId: approval.id, reviewTurnId: approval.turnId, applicationTaskId: approval.taskId,
    userId: approval.userId, sessionId: approval.sessionId, jobId: approval.jobId,
    toolCallId: approval.toolCallId, type: approval.type, decision: input.decision,
    requestedSourceTurnId: input.requestedSourceTurnId,
  })
  if (classification === "legacy") return true
  if (classification !== "reviewed" || !sourceFence || approval.id !== input.waitId || approval.userId !== input.userId
    || approval.sessionId !== input.sessionId || approval.turnId !== input.expectedTurnId || approval.status !== input.decision
    || !approval.taskId || !approval.toolCallId || duplicate.waitKind !== "approval" || duplicate.waitId !== input.waitId
    || duplicate.itemId !== waitItemId("approval", input.waitId) || duplicate.turnId !== input.expectedTurnId
    || duplicate.toolCallId !== approval.toolCallId || duplicate.status !== input.decision
    || duplicate.nextTurnRevision !== input.expectedRevision + 1) return false
  if (input.decision === "approved" && (typeof input.receiptNonce !== "string" || !approval.nonceHash
    || await hashApprovalNonce(input.receiptNonce) !== approval.nonceHash)) return false
  const key = `agent-wait-command:${input.clientMessageId}`, itemId = duplicate.itemId
  const events = await tx.agentEvent.findMany({ where: { sessionId: input.sessionId, idempotencyKey: key }, take: 2,
    select: { sessionId: true, turnId: true, itemId: true, taskId: true, type: true, actor: true,
      correlationId: true, causationId: true, idempotencyKey: true, sequence: true, payload: true } })
  if (events.length !== 1) return false
  const event = events[0]!, payload = record(event.payload)
  if (event.sessionId !== input.sessionId || event.turnId !== input.expectedTurnId || event.itemId !== itemId
    || event.taskId !== approval.taskId || event.type !== "approval.resolved" || event.actor !== "user"
    || event.correlationId !== input.waitId || event.causationId !== itemId || event.idempotencyKey !== key
    || event.sequence.toString() !== duplicate.sequence || !payload || Object.keys(payload).sort().join(",") !==
      "answerAvailable,itemId,nextTurnRevision,status,toolCallId,turnId,waitId,waitKind"
    || payload.waitKind !== "approval" || payload.waitId !== input.waitId || payload.itemId !== itemId
    || payload.turnId !== input.expectedTurnId || payload.toolCallId !== approval.toolCallId
    || payload.status !== input.decision || payload.nextTurnRevision !== input.expectedRevision + 1 || payload.answerAvailable !== false) return false
  const outboxKey = reviewedFillHandoffIdempotencyKey(input.waitId)
  if (!outboxKey) return false
  const rows = await tx.agentOutbox.findMany({ where: { idempotencyKey: outboxKey }, take: 2,
    select: { id: true, topic: true, aggregateId: true, idempotencyKey: true, payload: true } })
  if (input.decision === "rejected") return rows.length === 0
  const outbox = rows.length === 1 ? parseReviewedFillHandoffOutboxRow(rows[0]) : null
  return !!outbox && outbox.payload.userId === input.userId && outbox.payload.sessionId === input.sessionId
    && outbox.payload.applicationTaskId === approval.taskId && outbox.payload.approvalId === input.waitId
    && outbox.payload.predecessorTurnId === input.expectedTurnId
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}
