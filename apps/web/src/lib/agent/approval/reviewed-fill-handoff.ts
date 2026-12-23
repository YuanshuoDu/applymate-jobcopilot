import { Prisma } from "@prisma/client"
import { isApprovalHash, REVIEWED_APPLICATION_REVIEW_INTENT, TurnIntentSchema, validate } from "@jobcopilot/agent-protocol"
import { parseReviewedApplicationFillSource, REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA } from "@jobcopilot/shared"

import { waitItemId } from "../broker/item-ids"
import { AgentCommandError } from "../control-plane/commands/errors"
import { ACTIVE_TURN_STATUSES, findActiveTurn, type CommandTransaction } from "../control-plane/commands/transaction"
import type { CommandIdentity, CommandResult } from "../control-plane/commands/types"
import type { ReviewedFillDelivery } from "./reviewed-fill-handoff-receiver"
import { parseReviewedMaterialSourceBindingEvent, REVIEWED_MATERIAL_SOURCE_BOUND } from "./reviewed-fill-source-binding"

const ACTIVE = new Set<string>(ACTIVE_TURN_STATUSES)
const ACCEPTED_EVENT_FIELDS = { taskId: true, type: true, actor: true, body: true, data: true } as const
type FillScope = { userId: string; sessionId: string; applicationTaskId: string }
type Approval = Pick<Prisma.AgentApprovalGetPayload<{}>, "id" | "userId" | "sessionId" | "taskId" | "turnId" | "jobId"
  | "type" | "status" | "toolCallId" | "scopeHash" | "resourceHash" | "materialHash" | "answersHash"
  | "revision" | "title" | "body" | "payload" | "expiresAt" | "decidedAt" | "consumedAt">
export type ReviewedFillInspection = { kind: "terminal" | "deferred" }
  | { kind: "duplicate"; result: CommandResult }
  | { kind: "ready"; jobId: string; sourceTurnId: string; expiresAt: Date }

const TERMINAL = { kind: "terminal" } as const
const DEFERRED = { kind: "deferred" } as const

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}
function identity(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value
}
function date(value: unknown): value is Date { return value instanceof Date && Number.isFinite(value.getTime()) }

function approvedReceipt(row: Approval | null, delivery: ReviewedFillDelivery): row is Approval & {
  jobId: string; turnId: string; expiresAt: Date; decidedAt: Date
} {
  const { approvalId, userId, sessionId, applicationTaskId, predecessorTurnId } = delivery.row.payload
  const payload = record(row?.payload)
  return !!row && row.id === approvalId && row.id === `reviewed-application-review:${predecessorTurnId}`
    && row.userId === userId && row.sessionId === sessionId && row.taskId === applicationTaskId && row.turnId === predecessorTurnId
    && identity(row.jobId) && row.type === "review_application" && row.status === "approved" && row.consumedAt === null
    && row.toolCallId === `review_application:${predecessorTurnId}`
    && [row.scopeHash, row.resourceHash, row.materialHash, row.answersHash].every(isApprovalHash)
    && Number.isSafeInteger(row.revision) && row.revision >= 0
    && date(row.expiresAt) && date(row.decidedAt) && row.decidedAt < row.expiresAt
    && !!payload && Object.keys(payload).length === 2 && payload.applicationTaskId === applicationTaskId && payload.jobId === row.jobId
}

async function decidedWaitMatches(tx: CommandTransaction, approval: Approval & { turnId: string; expiresAt: Date; decidedAt: Date }, turnRevision: number): Promise<boolean> {
  const { id, sessionId, turnId, taskId, toolCallId } = approval
  const itemId = waitItemId("approval", id)
  const item = await tx.agentItem.findFirst({
    where: { id: itemId, sessionId, turnId, taskId: null, stepId: null, type: "approval_request",
      status: "completed", phase: "commentary", revision: 1 }, select: { id: true, content: true, completedAt: true },
  })
  const wait = record(item?.content), impact = record(wait?.impact)
  if (item?.id !== itemId || !date(item.completedAt) || !wait || Object.keys(wait).length !== 13 || wait.waitKind !== "approval" || wait.approvalId !== id
    || wait.toolCallId !== toolCallId || wait.action !== "review_application" || wait.title !== approval.title || wait.body !== approval.body
    || wait.decision !== "approved" || wait.responseAvailable !== true || wait.scopeHash !== approval.scopeHash || wait.receiptRevision !== approval.revision
    || wait.expiresAt !== approval.expiresAt.toISOString() || wait.respondedAt !== approval.decidedAt.toISOString()
    || impact?.externalSubmission !== false || impact.jobId !== approval.jobId || Object.keys(impact).length !== 2) return false
  const events = await tx.agentEvent.findMany({
    where: { sessionId, turnId, itemId, taskId, actor: "user", type: "approval.resolved", correlationId: id },
    take: 2, select: { payload: true },
  })
  const event = events.length === 1 ? record(events[0]?.payload) : null
  return !!event && Object.keys(event).length === 8 && event.waitKind === "approval" && event.waitId === id && event.itemId === itemId
    && event.turnId === turnId && event.toolCallId === toolCallId && event.status === "approved" && event.answerAvailable === false
    && Number.isSafeInteger(event.nextTurnRevision) && Number(event.nextTurnRevision) > approval.revision
    && Number(event.nextTurnRevision) <= turnRevision
}

async function completedReviewRoot(tx: CommandTransaction, rootTaskId: string, sessionId: string, turnId: string): Promise<boolean> {
  const root = await tx.subAgentTask.findFirst({
    where: { id: rootTaskId, rootTaskId, sessionId, turnId, parentTaskId: null, depth: 0, role: "orchestrator", taskType: "root",
      status: "completed", attemptCount: 1, leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null, failureReason: null, completedAt: { not: null } },
    select: { id: true, result: true },
  })
  const result = record(root?.result)
  return root?.id === rootTaskId && !!result && result.status === "completed" && result.waitId === null
    && result.stepCount === 1 && result.toolCallCount === 0
    && result.finalItemId === `turn:${turnId}:item:final:reviewed-application-review:terminal:${turnId}`
}

/** Read the original reviewed launch using its owned command and ApplicationTask binding. */
async function exactDuplicate(
  tx: CommandTransaction, task: { fillTurnId: string | null; fillTurnSessionId: string | null; fillTurnUserId: string | null },
  delivery: ReviewedFillDelivery, sourceTurnId: string,
): Promise<CommandResult | null | undefined> {
  const { userId, sessionId } = delivery.row.payload, clientMessageId = delivery.row.idempotencyKey
  const input = await tx.agentInput.findFirst({
    where: { userId, sessionId, clientMessageId }, select: { id: true, targetTurnId: true, acceptedSequence: true, delivery: true },
  })
  if (!input && !task.fillTurnId) return undefined
  if (!input || input.targetTurnId !== task.fillTurnId || !task.fillTurnId || input.delivery !== "follow_up"
    || task.fillTurnSessionId !== sessionId || task.fillTurnUserId !== userId) return null
  const fill = await tx.agentTurn.findFirst({
    where: { id: task.fillTurnId, userId, sessionId, source: "user", executionMode: "canonical_task_graph" },
    select: { id: true, input: true },
  })
  const marker = parseReviewedApplicationFillSource(fill?.input)
  return fill?.id === task.fillTurnId && record(fill.input)?.clientMessageId === clientMessageId
    && marker.kind === "selected" && marker.sourceTurnId === sourceTurnId
    ? { inputId: input.id, turnId: fill.id, disposition: "duplicate", originalDisposition: "started", sequence: input.acceptedSequence.toString() } : null
}

/** Caller owns the current Session lock. Creation repeats this read under the owner material fence. */
export async function inspectReviewedFillHandoff(tx: CommandTransaction, delivery: ReviewedFillDelivery, now = new Date()): Promise<ReviewedFillInspection> {
  const { userId, sessionId, approvalId, applicationTaskId, predecessorTurnId } = delivery.row.payload
  const approval = await tx.agentApproval.findFirst({
    where: { id: approvalId, userId, sessionId, taskId: applicationTaskId, turnId: predecessorTurnId },
    select: { id: true, userId: true, sessionId: true, taskId: true, turnId: true, jobId: true, type: true,
      status: true, toolCallId: true, scopeHash: true, resourceHash: true, materialHash: true, answersHash: true,
      revision: true, title: true, body: true, payload: true, expiresAt: true, decidedAt: true, consumedAt: true },
  })
  if (!approvedReceipt(approval, delivery)) return TERMINAL
  const jobId = approval.jobId
  const task = await tx.applicationTask.findFirst({
    where: { id: applicationTaskId, userId, sessionId, jobId },
    select: { id: true, status: true, checkpoint: true, fillTurnId: true, fillTurnSessionId: true, fillTurnUserId: true,
      workerTaskId: true, startedAt: true, completedAt: true },
  })
  if (task?.id !== applicationTaskId) return TERMINAL
  const untouched = task.status === "waiting_for_user" && task.checkpoint === "materials_ready" && task.fillTurnId === null
    && task.fillTurnSessionId === null && task.fillTurnUserId === null && task.workerTaskId === null && task.startedAt === null && task.completedAt === null
  const events = await tx.applicationTaskEvent.findMany({
    where: { taskId: applicationTaskId, type: REVIEWED_MATERIAL_SOURCE_BOUND, OR: [
      { data: { path: ["approvalId"], equals: approvalId } }, { data: { path: ["reviewTurnId"], equals: predecessorTurnId } },
    ] }, take: 2, select: ACCEPTED_EVENT_FIELDS,
  })
  const accepted = events.length === 1 ? parseReviewedMaterialSourceBindingEvent(events[0], {
    userId, sessionId, approvalId, applicationTaskId, jobId, reviewTurnId: predecessorTurnId,
  }) : null
  if (!accepted || accepted.sourceTurnId === predecessorTurnId) return TERMINAL
  const { sourceTurnId } = accepted
  const review = await tx.agentTurn.findFirst({
    where: { id: predecessorTurnId, sessionId, userId, source: "user", executionMode: "canonical_task_graph" },
    select: { id: true, input: true, status: true, revision: true, rootTaskId: true, completedAt: true, leaseOwnerId: true, leaseExpiresAt: true },
  })
  const envelope = record(review?.input), intent = record(envelope?.intent)
  if (review?.id !== predecessorTurnId || !identity(review.rootTaskId) || !envelope || !intent
    || ["selectedJobPreparation", "verifiedShortlistSelection", "verificationRequirements", "reviewedApplicationMaterialSource", "automationRunMode"].some(key => Object.hasOwn(envelope, key))
    || !validate(TurnIntentSchema, intent) || intent.kind !== REVIEWED_APPLICATION_REVIEW_INTENT.kind
    || intent.jobId !== jobId || intent.sourceTurnId !== sourceTurnId || !await decidedWaitMatches(tx, approval, review.revision)) return TERMINAL
  if (review.status !== "completed") return untouched && !delivery.published && approval.expiresAt > now && ACTIVE.has(review.status) ? DEFERRED : TERMINAL
  if (!date(review.completedAt) || review.leaseOwnerId !== null || review.leaseExpiresAt !== null
    || !await completedReviewRoot(tx, review.rootTaskId, sessionId, predecessorTurnId)) return TERMINAL
  const duplicate = await exactDuplicate(tx, task, delivery, sourceTurnId)
  if (duplicate) return { kind: "duplicate", result: duplicate }
  if (duplicate === null || delivery.published || approval.expiresAt <= now || !untouched) return TERMINAL
  return (await findActiveTurn(tx, sessionId, userId)) ? DEFERRED : { kind: "ready", jobId, sourceTurnId, expiresAt: approval.expiresAt }
}

export async function readFillPredecessor(tx: CommandTransaction, identity: Pick<CommandIdentity, "userId" | "sessionId">, turnId: string) {
  const turn = await tx.agentTurn.findFirst({
    where: { id: turnId, sessionId: identity.sessionId, userId: identity.userId },
    select: { input: true, budgetSnapshot: true, source: true },
  })
  if (!turn) throw new AgentCommandError("retry_target_invalid", "The bound application fill Turn is unavailable", 409)
  const source = parseReviewedApplicationFillSource(turn.input)
  const clientMessageId = record(turn.input)?.clientMessageId
  if (source.kind === "invalid"
    || (source.kind === "absent" && typeof clientMessageId === "string" && clientMessageId.startsWith("agent-reviewed-fill:"))
    || (source.kind === "selected" && (source.sourceTurnId === turnId || turn.source !== "user"))) {
    throw new AgentCommandError("retry_target_invalid", "The reviewed material source is unavailable", 409)
  }
  return { budgetSnapshot: turn.budgetSnapshot, sourceTurnId: source.kind === "selected" ? source.sourceTurnId : undefined }
}

export async function persistReviewedFillSource(tx: CommandTransaction, identity: CommandIdentity, turnId: string, sourceTurnId: string): Promise<void> {
  const marker = JSON.stringify({ schemaVersion: REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA, sourceTurnId })
  const updated = await tx.$executeRaw(Prisma.sql`
    UPDATE "agent_turns" SET "input" = "input" || jsonb_build_object('reviewedApplicationMaterialSource', ${marker}::jsonb),
      "executionMode" = 'canonical_task_graph'
    WHERE "id" = ${turnId} AND "sessionId" = ${identity.sessionId} AND "userId" = ${identity.userId}
      AND "source" = 'user' AND "status" = 'queued' AND "input"->>'clientMessageId' = ${identity.clientMessageId}
      AND NOT ("input" ? 'reviewedApplicationMaterialSource')
  `)
  if (updated !== 1) throw new AgentCommandError("retry_target_invalid", "The reviewed fill could not be bound", 409)
}

/** An exact acceptance reserves this task for reviewed work and authorizes only the same source on retry. */
export async function assertFillSourceReservation(tx: CommandTransaction, scope: FillScope, sourceTurnId?: string): Promise<void> {
  const rows = await tx.$queryRaw<Array<{ approvalId: string; reviewTurnId: string; jobId: string }>>(Prisma.sql`
    SELECT event."taskId", event."type", event."actor", event."body", event."data",
      approval."id" AS "approvalId", approval."turnId" AS "reviewTurnId", app."jobId"
    FROM "application_tasks" AS app
      JOIN "agent_approvals" AS approval ON approval."taskId" = app."id" AND approval."userId" = app."userId"
        AND approval."sessionId" = app."sessionId" AND approval."jobId" = app."jobId"
      JOIN "application_task_events" AS event ON event."taskId" = app."id" AND event."type" = ${REVIEWED_MATERIAL_SOURCE_BOUND}
        AND (event."data"->>'approvalId' = approval."id" OR event."data"->>'reviewTurnId' = approval."turnId")
    WHERE app."id" = ${scope.applicationTaskId} AND app."sessionId" = ${scope.sessionId} AND app."userId" = ${scope.userId}
      AND approval."type" = 'review_application' AND approval."status" = 'approved'
      AND approval."id" = 'reviewed-application-review:' || approval."turnId"
      ${sourceTurnId ? Prisma.sql`AND event."data"->>'sourceTurnId' = ${sourceTurnId}` : Prisma.empty}
    LIMIT 2
  `)
  if (!sourceTurnId && rows.length === 0) return
  const row = rows.length === 1 ? rows[0] : null
  if (sourceTurnId && row && sourceTurnId !== row.reviewTurnId && parseReviewedMaterialSourceBindingEvent(row, {
    ...scope, approvalId: row.approvalId, reviewTurnId: row.reviewTurnId, jobId: row.jobId, sourceTurnId,
  })) return
  throw new AgentCommandError("retry_target_invalid", "This application requires its accepted reviewed fill request", 409)
}

export async function existingFillResult(tx: CommandTransaction, turnId: string, identity: CommandIdentity): Promise<CommandResult> {
  const turn = await tx.agentTurn.findFirst({
    where: { id: turnId, sessionId: identity.sessionId, userId: identity.userId }, select: { id: true },
  })
  if (!turn) throw new AgentCommandError("retry_target_invalid", "The bound application fill Turn is unavailable", 409)
  const input = await tx.agentInput.findFirst({
    where: { sessionId: identity.sessionId, userId: identity.userId, targetTurnId: turnId },
    orderBy: { createdAt: "asc" }, select: { id: true, acceptedSequence: true },
  })
  if (!input) throw new AgentCommandError("retry_target_invalid", "The bound application fill command is unavailable", 409)
  return { inputId: input.id, turnId, disposition: "duplicate", originalDisposition: "started", sequence: input.acceptedSequence.toString() }
}
