import { Prisma, type PrismaClient } from "@prisma/client"
import { hashApprovalNonce } from "@jobcopilot/agent-protocol"

import { ACTIVE_TURN_STATUSES } from "../control-plane/commands/transaction"
import { readReviewedApplicationReviewDecision } from "./reviewed-application-review-decision"
import { appendReviewedFillSourceBindingInTransaction } from "./reviewed-fill-source-binding"
import { ApprovalStoreError, type ApprovalDecision } from "./types"
import { waitItemId } from "../broker/item-ids"

type Tx = Prisma.TransactionClient

export interface PendingApprovalDecisionInput {
  id: string
  userId: string
  sessionId: string
  decision: ApprovalDecision
  now: Date
  sourceMaterialFenceAcquired?: boolean
  receiptNonce?: unknown
  requestedSourceTurnId?: unknown
  receiptFence?: { type: "submit_application"; scopeHash: string; nonceHash: string }
  rejectSubmitApproval?: boolean
}

export function approvalDecisionFenceError(
  row: { type: string; scopeHash: string | null; nonceHash: string | null },
  decision: ApprovalDecision | "answered",
  options: Pick<PendingApprovalDecisionInput, "receiptFence" | "rejectSubmitApproval"> | undefined,
): string | null {
  if (options?.rejectSubmitApproval && decision === "approved" && row.type === "submit_application") {
    return "Submission approval must use the application action route"
  }
  const fence = options?.receiptFence
  return fence && (row.type !== fence.type || row.scopeHash !== fence.scopeHash || row.nonceHash !== fence.nonceHash)
    ? "Approval receipt changed before its decision" : null
}

export interface ResolvedApprovalRow {
  id: string
  sessionId: string
  taskId: string | null
  userId: string
  turnId: string
  toolCallId: string | null
  type: string
  status: string
  scopeHash: string | null
  revision: number
  expiresAt: Date | null
}

interface ApprovalFreshnessRow {
  id: string
  sessionId: string
  turnId: string
  userId: string
}

export async function assertApprovalTurnActiveInTransaction(
  tx: Tx,
  scope: { userId: string; sessionId: string; turnId: string },
  inactiveMessage = "Approval turn is no longer active",
): Promise<void> {
  const turn = await tx.agentTurn.findFirst({
    where: { id: scope.turnId, sessionId: scope.sessionId, userId: scope.userId },
    select: { id: true, status: true },
  })
  if (!turn || !ACTIVE_TURN_STATUSES.some((status) => status === turn.status)) {
    throw new ApprovalStoreError("approval_scope_mismatch", inactiveMessage)
  }
}

/**
 * Serializes the decision with session-scoped event writes, then checks the
 * durable request lineage and goal-revision events before the approval mutates.
 * Event sequence is session-global, so a later goal revision is stale
 * even when it belongs to a different Turn in the same session.
 */
export async function assertApprovalFreshnessInTransaction(tx: Tx, row: ApprovalFreshnessRow): Promise<void> {
  const session = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT "id" FROM "agent_sessions"
    WHERE "id" = ${row.sessionId}
      AND "status" NOT IN ('aborted', 'archived')
    FOR UPDATE
  `)
  if (!session[0]) throw new ApprovalStoreError("approval_not_found", "Approval session is no longer available")
  await assertApprovalTurnActiveInTransaction(tx, row)

  const state = await tx.$queryRaw<Array<{ hasRequest: boolean; hasGoalRevision: boolean }>>(Prisma.sql`
    WITH request AS (
      SELECT "sequence" FROM "agent_events"
      WHERE "sessionId" = ${row.sessionId}
        AND "turnId" = ${row.turnId}
        AND "type" = 'approval.requested'
        AND "correlationId" = ${row.id}
        AND "idempotencyKey" = ${`approval:${row.id}:requested`}
      ORDER BY "sequence" ASC
      LIMIT 1
    )
    SELECT
      EXISTS (SELECT 1 FROM request) AS "hasRequest",
      EXISTS (
        SELECT 1 FROM "agent_events" AS revision
        JOIN request ON true
        WHERE revision."sessionId" = ${row.sessionId}
          AND revision."type" = 'goal.revision'
          AND revision."sequence" > request."sequence"
      ) AS "hasGoalRevision"
  `)
  const current = state[0]
  if (!current?.hasRequest) throw new ApprovalStoreError("approval_integrity_error", "Approval receipt request event is unavailable")
  if (current.hasGoalRevision) throw new ApprovalStoreError("approval_revision_mismatch", "Approval receipt is stale after a goal revision")
}

/** Shared AH2-019 state transition used by both legacy and broker callers. */
export async function resolvePendingApprovalInTransaction(
  tx: Tx,
  input: PendingApprovalDecisionInput,
): Promise<ResolvedApprovalRow> {
  const row = await tx.agentApproval.findFirst({
    where: { id: input.id, userId: input.userId, sessionId: input.sessionId },
    select: { id: true, sessionId: true, taskId: true, userId: true, turnId: true, toolCallId: true, type: true, status: true, scopeHash: true, nonceHash: true, revision: true, expiresAt: true },
  })
  if (!row) throw new ApprovalStoreError("approval_not_found", "Approval receipt was not found")
  const fenceError = approvalDecisionFenceError(row, input.decision, input)
  if (fenceError) throw new ApprovalStoreError("approval_scope_mismatch", fenceError)
  const turnId = row.turnId
  if (typeof turnId !== "string" || turnId.length === 0) throw new ApprovalStoreError("approval_integrity_error", "Legacy approval records cannot become scoped receipts")
  const resolvedRow = { ...row, turnId }
  if (row.status !== "pending") throw new ApprovalStoreError(row.status === "consumed" ? "approval_already_consumed" : "approval_not_approved", "Approval receipt is no longer pending")
  if (row.expiresAt && row.expiresAt <= input.now) throw new ApprovalStoreError("approval_expired", "Approval receipt has expired")
  const reviewed = await readReviewedApplicationReviewDecision(tx, {
    approvalId: input.id,
    userId: input.userId,
    sessionId: input.sessionId,
    decision: input.decision,
    now: input.now,
    sourceMaterialFenceAcquired: input.sourceMaterialFenceAcquired === true,
    receiptNonce: input.receiptNonce,
    requestedSourceTurnId: input.requestedSourceTurnId,
  })
  if (reviewed.status === "unavailable") {
    throw new ApprovalStoreError("approval_scope_mismatch", "Reviewed application approval is unavailable")
  }
  await assertApprovalFreshnessInTransaction(tx, { id: row.id, sessionId: row.sessionId, turnId, userId: input.userId })
  const updated = await tx.agentApproval.updateMany({
    where: { id: input.id, userId: input.userId, sessionId: input.sessionId, status: "pending", turnId, revision: row.revision,
      ...(input.receiptFence ?? (input.rejectSubmitApproval ? { type: row.type } : {})) },
    data: { status: input.decision, decidedAt: input.now },
  })
  if (updated.count !== 1) throw new ApprovalStoreError("approval_not_approved", "Approval receipt resolution raced with another decision")
  if (reviewed.status === "reviewed_approved") await appendReviewedFillSourceBindingInTransaction(tx, resolvedRow, reviewed)
  return resolvedRow
}

/** Rebind a legacy command to its original revision when retrying a committed decision. */
export async function readLegacyApprovalCommand(db: PrismaClient, input: {
  approvalId: string; sessionId: string; decision: ApprovalDecision; currentRevision: number
}): Promise<{ clientMessageId: string; expectedRevision: number }> {
  const clientMessageId = "legacy-approval:" + input.approvalId + ":" + input.decision
  const replay = await db.agentEvent.findFirst({
    where: { sessionId: input.sessionId, idempotencyKey: "agent-wait-command:" + clientMessageId }, select: { payload: true },
  })
  const next = jsonRecord(replay?.payload).nextTurnRevision
  return { clientMessageId, expectedRevision: typeof next === "number" && Number.isSafeInteger(next) && next > 0 ? next - 1 : input.currentRevision }
}

export async function verifyWorkbenchSubmitReplay(db: PrismaClient, input: { approvalId: string; userId: string; sessionId: string; turnId: string; expectedRevision: number; nonce: string }): Promise<boolean> {
  const row = await db.agentApproval.findFirst({
    where: { id: input.approvalId, userId: input.userId, sessionId: input.sessionId, turnId: input.turnId, type: "submit_application", status: { in: ["approved", "consumed"] } },
    select: { id: true, userId: true, sessionId: true, taskId: true, turnId: true, toolCallId: true, jobId: true, type: true, status: true, title: true, body: true, payload: true, scopeHash: true, nonceHash: true, revision: true, expiresAt: true },
  })
  const source = jsonRecord(row?.payload)
  const taskId = source.applicationTaskId
  const jobId = source.jobId
  if (!row || row.userId !== input.userId || row.sessionId !== input.sessionId || row.turnId !== input.turnId
    || !["approved", "consumed"].includes(row.status) || row.type !== "submit_application"
    || row.nonceHash !== await hashApprovalNonce(input.nonce) || !row.scopeHash || !row.toolCallId || !row.jobId
    || !row.taskId || row.taskId !== taskId || row.jobId !== jobId || !row.expiresAt) return false
  const itemId = waitItemId("approval", input.approvalId)
  const [item, event] = await Promise.all([
    db.agentItem.findFirst({ where: { id: itemId, sessionId: input.sessionId, turnId: input.turnId, type: "approval_request", status: "completed", revision: 1 }, select: { content: true } }),
    db.agentEvent.findFirst({ where: { sessionId: input.sessionId, turnId: input.turnId, itemId, taskId: row.taskId, type: "approval.resolved", actor: "user", correlationId: input.approvalId, causationId: itemId, idempotencyKey: `agent-wait-command:legacy-approval:${input.approvalId}:approved` }, select: { payload: true } }),
  ])
  const content = jsonRecord(item?.content)
  const receipt = jsonRecord(event?.payload)
  return content.waitKind === "approval" && content.approvalId === row.id && content.toolCallId === row.toolCallId
    && content.action === row.type && content.title === row.title && content.body === row.body && content.decision === "approved" && content.responseAvailable === true
    && content.scopeHash === row.scopeHash && content.receiptRevision === row.revision && content.expiresAt === row.expiresAt.toISOString()
    && receipt.waitKind === "approval" && receipt.waitId === row.id && receipt.itemId === itemId && receipt.turnId === input.turnId
    && receipt.toolCallId === row.toolCallId && receipt.status === "approved" && receipt.answerAvailable === false
    && receipt.nextTurnRevision === input.expectedRevision + 1
}

function jsonRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

type WorkbenchApprovalFence = { expectedTurnId: string; expectedRevision: number }

export function readWorkbenchApprovalFence(value: unknown): WorkbenchApprovalFence | null | false {
  const row = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
  if (!row || (!Object.prototype.hasOwnProperty.call(row, "expectedTurnId") && !Object.prototype.hasOwnProperty.call(row, "expectedRevision"))) return null
  if (typeof row.expectedTurnId !== "string" || !row.expectedTurnId || row.expectedTurnId.trim() !== row.expectedTurnId
    || typeof row.expectedRevision !== "number" || !Number.isSafeInteger(row.expectedRevision) || row.expectedRevision < 0 || row.expectedRevision === Number.MAX_SAFE_INTEGER) return false
  return { expectedTurnId: row.expectedTurnId, expectedRevision: row.expectedRevision }
}
