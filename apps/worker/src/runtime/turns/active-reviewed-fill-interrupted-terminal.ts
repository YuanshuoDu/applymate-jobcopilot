import { createHash } from "node:crypto"
import { canonicalJson } from "@jobcopilot/shared"
import type { PoolClient } from "pg"
import { updateRootObjectiveHistoryProjection } from "../context/objective-history-projection.js"
import { appendRootTaskHistoryChronologyWitness, type RootTaskHistoryChronologyLock } from "../context/root-task-history-chronology-witness.js"
import type { ActiveReviewedFillTerminalTransactionProof } from "./active-reviewed-fill-terminal-claim.js"
import { readActiveReviewedFillInterruptedStepProof, type ActiveReviewedFillInterruptedStepProof } from "./active-reviewed-fill-interrupted-step-proof.js"
import type { ApprovedFillSettledTerminalProof } from "./approved-fill-settled-terminal-proof.js"
import type { ActiveReviewedFillDispatchLink } from "./active-reviewed-fill-dispatch-link.js"
import type { ActiveReviewedFillReclaimRecord } from "./active-reviewed-fill-reclaim-receipt.js"
import type { TurnLease } from "./lease.js"
import { appendTerminalEvent, conflict } from "./turn-engine-terminal-transaction.js"
import type { AtomicTurnCompletionResult, TurnEngineEvent } from "./turn-engine-types.js"
import { signActiveReviewedFillAccountingWithClient } from "./active-reviewed-fill-accounting-signature.js"

type Row = Record<string, unknown>
type Client = Pick<PoolClient, "query">
export const ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_REASON = "active_reviewed_fill_accounting_pending" as const
export const ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_SCHEMA = "agent-harness.v2.active-reviewed-fill-interrupted-accounting-pending.v1" as const
export const ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_TOPIC = "agent.reviewed-fill.interrupted-accounting-pending.v1" as const
const ACCOUNTING_PENDING_FIELDS = ["accountingStatus", "approvalId", "artifactHash", "applicationTaskId",
  "claimLeaseExpiresAt", "claimLeaseStartedAt", "claimLeaseVersion", "claimOwnerId", "constraintHash", "dispatchGeneration", "dispatchId",
  "dispatchKey", "errorCode", "executionId", "inputThroughSequence", "jobId", "originRecordedAt", "originRootAttemptCount",
  "originRootLeaseExpiresAt", "originRootLeaseOwnerId", "originTurnLeaseExpiresAt", "originTurnLeaseStartedAt", "originTurnLeaseVersion",
  "originTurnRevision", "reclaimIdempotencyKey", "reclaimOutboxId", "recordedAt", "reservationId", "rootTaskId", "schemaVersion",
  "sessionId", "sourceTurnId", "settledEventId", "settledProofHash", "startEventId", "stepAttempt", "stepId", "stepOrdinal",
  "stepOriginIdempotencyKey", "stepOriginOutboxId", "submitOutboxId", "terminalEventId", "turnId", "userId", "workerTaskId"].sort()

export type ActiveReviewedFillInterruptedTerminalResult = Readonly<{
  status: "interrupted"; stepId: string; receiptId: string; stepEventId: string; turnInterruptedEventId: string; recordedAt: string
  events: readonly TurnEngineEvent[]
}>
type TerminalResult = AtomicTurnCompletionResult | ActiveReviewedFillInterruptedTerminalResult
type Receipt = Readonly<Record<string, unknown>>

/** Closes only the exact old model Step; all numeric model accounting remains untouched. */
export async function commitActiveReviewedFillInterruptedTerminalInTransaction(input: Readonly<{
  client: PoolClient; chronologyLock: RootTaskHistoryChronologyLock; capability: ActiveReviewedFillTerminalTransactionProof
}>): Promise<ActiveReviewedFillInterruptedTerminalResult> {
  const { inspectActiveReviewedFillTerminalTransactionProof } = await import("./active-reviewed-fill-terminal-claim.js")
  const active = inspectActiveReviewedFillTerminalTransactionProof(input.capability, input.client, input.chronologyLock)
  if (!active) throw conflict("active reviewed Fill terminal capability")
  const step = await readActiveReviewedFillInterruptedStepProof(input.client, { lease: active.lease, reclaim: active.reclaim, settled: active.proof })
  if (!step) throw conflict("active reviewed Fill interrupted Step proof")
  const recordedAt = await readClock(input.client)
  const proofHash = hashSettledProof(active.proof)
  const rootTaskId = active.reclaim.receipt.rootTaskId
  const stepEventInput = interruptionStepEvent(active.lease, rootTaskId, step)
  const stepEvent = await appendTerminalEvent(input.client, stepEventInput)
  const terminalEventInput = interruptionTurnEvent(active.lease, rootTaskId, stepEvent.id)
  const terminalEvent = await appendTerminalEvent(input.client, terminalEventInput)
  if (!await closeStep(input.client, active.lease, rootTaskId, step, recordedAt)) throw conflict("active reviewed Fill Step close")
  if (!await closeTurn(input.client, active.lease, rootTaskId, recordedAt)) throw conflict("active reviewed Fill Turn close")
  if (!await closeRoot(input.client, active.lease, active.reclaim, recordedAt)) throw conflict("active reviewed Fill Root close")
  if (!await updateRootObjectiveHistoryProjection(input.client, { userId: active.lease.userId, sessionId: active.lease.sessionId,
    turnId: active.lease.turnId, rootTaskId }, { terminalEventId: terminalEvent.id })) throw conflict("active reviewed Fill objective history")
  const payload = receiptPayload(active, step, proofHash, recordedAt)
  const pending = await persistReceipt(input.client, active.lease.sessionId, payload)
  if (active.accountingSigner !== undefined && (!active.firstTerminalEventDigest || !await signActiveReviewedFillAccountingWithClient(input.client,
    { pending, proof: active.proof, lease: active.lease, firstTerminalEventDigest: active.firstTerminalEventDigest, signer: active.accountingSigner }))) {
    throw conflict("active reviewed Fill accounting signature")
  }
  await appendRootTaskHistoryChronologyWitness(input.client, { userId: active.lease.userId, sessionId: active.lease.sessionId,
    turnId: active.lease.turnId, rootTaskId: active.reclaim.receipt.rootTaskId, boundary: "root_terminal", boundaryEventId: terminalEvent.id }, input.chronologyLock)
  const result: ActiveReviewedFillInterruptedTerminalResult = Object.freeze({ status: "interrupted", stepId: step.stepId,
    receiptId: String(pending.id), stepEventId: stepEvent.id, turnInterruptedEventId: terminalEvent.id, recordedAt, events: Object.freeze([stepEvent, terminalEvent]) })
  if (!await verifyActiveReviewedFillTerminalResult(input.client, active.lease, active.reclaim, result)) throw conflict("active reviewed Fill interrupted readback")
  return result
}

/** Shared post-writer readback for the active claim; completed behavior stays unchanged. */
export async function verifyActiveReviewedFillTerminalResult(client: PoolClient, lease: TurnLease,
  reclaim: ActiveReviewedFillReclaimRecord, result: TerminalResult): Promise<boolean> {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false
  if (result.status === "completed") return isCompletionResult(result) && await verifyCompleted(client, lease, reclaim, result)
  if (result.status === "interrupted") return isInterruptedResult(result) && await verifyInterrupted(client, lease, reclaim, result)
  return false
}

function hashSettledProof(proof: unknown): string {
  return createHash("sha256").update(canonicalJson(proof), "utf8").digest("hex")
}
function interruptionStepEvent(lease: TurnLease, rootTaskId: string, proof: ActiveReviewedFillInterruptedStepProof) {
  return { owner: turnOwner(lease, rootTaskId), id: `turn:${lease.turnId}:event:step-interrupted:${proof.stepId}`, itemId: null,
    type: "step.completed", correlationId: proof.stepId, causationId: proof.modelStartedEventId,
    idempotencyKey: `turn:${lease.turnId}:event:step-interrupted:${proof.stepId}`,
    payload: { stepId: proof.stepId, status: "interrupted", errorCode: ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_REASON, taskId: rootTaskId } } as const
}
function interruptionTurnEvent(lease: TurnLease, rootTaskId: string, causationId: string) {
  return { owner: turnOwner(lease, rootTaskId), id: `turn:${lease.turnId}:event:turn-interrupted`, itemId: null,
    type: "turn.interrupted", correlationId: lease.turnId, causationId, idempotencyKey: `turn:${lease.turnId}:event:turn-interrupted`,
    payload: { turnId: lease.turnId, taskId: rootTaskId, errorCode: ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_REASON } } as const
}
function turnOwner(lease: TurnLease, rootTaskId: string) { return { kind: "turn" as const, taskId: rootTaskId, rootTaskId, userId: lease.userId,
  sessionId: lease.sessionId, turnId: lease.turnId, ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, leaseExpiresAt: lease.leaseExpiresAt } }
async function readClock(client: Client): Promise<string> {
  const rows = await client.query<Row>(`SELECT clock_timestamp() AS "recordedAt"`)
  const value = rows.rows[0]?.recordedAt
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw conflict("active reviewed Fill clock")
  return value.toISOString()
}
async function closeStep(client: Client, lease: TurnLease, rootTaskId: string, proof: ActiveReviewedFillInterruptedStepProof, recordedAt: string): Promise<boolean> {
  const result = await client.query(`UPDATE "agent_steps" SET "status"='interrupted',"finishReason"=NULL,
    "errorCode"=$1,"completedAt"=$2 WHERE "id"=$3 AND "sessionId"=$4 AND "turnId"=$5 AND "taskId"=$6
    AND "ordinal"=$7 AND "attempt"=$8 AND "inputThroughSequence"=$9 AND "status"='streaming' AND "completedAt" IS NULL`,
  [ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_REASON, recordedAt, proof.stepId, lease.sessionId, lease.turnId, rootTaskId,
    proof.stepOrdinal, proof.stepAttempt, proof.inputThroughSequence])
  return result.rowCount === 1
}
async function closeTurn(client: Client, lease: TurnLease, rootTaskId: string, recordedAt: string): Promise<boolean> {
  const result = await client.query(`UPDATE "agent_turns" SET "status"='interrupted',"error"=$1,"leaseOwnerId"=NULL,
    "leaseExpiresAt"=NULL,"leaseStartedAt"=NULL,"completedAt"=$2,"revision"="revision"+1,"updatedAt"=$2
    WHERE "id"=$3 AND "sessionId"=$4 AND "userId"=$5 AND "rootTaskId"=$6 AND "status"='in_progress'
      AND "leaseOwnerId"=$7 AND "leaseVersion"=$8 AND "leaseStartedAt"=$9 AND "leaseExpiresAt"=$10
      AND "completedAt" IS NULL AND "error" IS NULL AND "leaseExpiresAt">$2::timestamptz`,
  [ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_REASON, recordedAt, lease.turnId, lease.sessionId, lease.userId, rootTaskId,
    lease.ownerId, lease.leaseVersion, lease.leaseStartedAt, lease.leaseExpiresAt])
  return result.rowCount === 1
}
async function closeRoot(client: Client, lease: TurnLease, reclaim: ActiveReviewedFillReclaimRecord, recordedAt: string): Promise<boolean> {
  const result = await client.query(`UPDATE "sub_agent_tasks" SET "status"='interrupted',"failureReason"=$1,"leaseOwner"=NULL,
    "leaseExpiresAt"=NULL,"completedAt"=$2,"updatedAt"=$2,"result"=$9::jsonb WHERE "id"=$3 AND "sessionId"=$4 AND "turnId"=$5
    AND "rootTaskId"=$3 AND "role"='orchestrator' AND "taskType"='root' AND "attemptCount"=$6 AND "status"='running'
    AND "leaseOwner"=$7 AND "leaseExpiresAt"=$8 AND "interruptRequestedAt" IS NULL AND "failureReason" IS NULL
    AND "completedAt" IS NULL AND "closedAt" IS NULL AND "nextAttemptAt" IS NULL AND "leaseExpiresAt">$2::timestamptz`,
  [ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_REASON, recordedAt, reclaim.receipt.rootTaskId, lease.sessionId, lease.turnId,
    reclaim.receipt.rootAttemptCount, lease.ownerId, lease.leaseExpiresAt, JSON.stringify({ status: "interrupted", accountingStatus: "pending" })])
  return result.rowCount === 1
}
function receiptPayload(active: { lease: TurnLease; proof: ApprovedFillSettledTerminalProof; reclaim: ActiveReviewedFillReclaimRecord; link: ActiveReviewedFillDispatchLink },
  step: ActiveReviewedFillInterruptedStepProof, settledProofHash: string, recordedAt: string): Receipt {
  const { lease, proof, reclaim, link } = active, origin = step.origin.origin, r = reclaim.receipt
  return { schemaVersion: ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_SCHEMA, userId: lease.userId, sessionId: lease.sessionId,
    turnId: lease.turnId, rootTaskId: r.rootTaskId, sourceTurnId: proof.sourceTurnId, applicationTaskId: proof.applicationTaskId,
    jobId: proof.jobId, workerTaskId: proof.workerTaskId, approvalId: proof.approvalId, constraintHash: proof.approvalScopeHash,
    reservationId: proof.submissionAttemptId, artifactHash: proof.artifactHash, executionId: proof.executionId,
    submitOutboxId: proof.outboxId, startEventId: proof.startedEventId, settledEventId: proof.settledEventId,
    terminalEventId: proof.terminalEventId, settledProofHash, reclaimOutboxId: reclaim.outboxId,
    reclaimIdempotencyKey: reclaim.idempotencyKey, dispatchId: link.dispatchId, dispatchKey: link.dispatchKey,
    dispatchGeneration: link.dispatchGeneration, claimOwnerId: lease.ownerId, claimLeaseVersion: lease.leaseVersion,
    claimLeaseStartedAt: lease.leaseStartedAt.toISOString(), claimLeaseExpiresAt: lease.leaseExpiresAt.toISOString(),
    stepOriginOutboxId: step.origin.outboxId, stepOriginIdempotencyKey: step.origin.idempotencyKey, stepId: step.stepId,
    stepOrdinal: step.stepOrdinal, stepAttempt: step.stepAttempt, inputThroughSequence: step.inputThroughSequence,
    originTurnLeaseVersion: origin.turnLeaseVersion, originTurnLeaseStartedAt: origin.turnLeaseStartedAt,
    originTurnLeaseExpiresAt: origin.turnLeaseExpiresAt, originTurnRevision: origin.turnRevision,
    originRootAttemptCount: origin.rootAttemptCount, originRootLeaseOwnerId: origin.rootLeaseOwnerId,
    originRootLeaseExpiresAt: origin.rootLeaseExpiresAt, originRecordedAt: origin.recordedAt,
    accountingStatus: "pending", errorCode: ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_REASON, recordedAt }
}
async function persistReceipt(client: Client, sessionId: string, payload: Receipt): Promise<Row> {
  const key = `active-reviewed-fill-interrupted-accounting-pending:v1:${payload.turnId}:${payload.dispatchGeneration}`
  const id = `agent-active-reviewed-fill-interrupted-accounting-pending-${createHash("sha256").update(key, "utf8").digest("hex")}`
  await client.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload") VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT ("idempotencyKey") DO NOTHING`,
    [id, ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_TOPIC, sessionId, key, canonicalJson(payload)])
  const rows = await client.query<Row>(`SELECT "id","topic","aggregateId","idempotencyKey","payload","publishedAt","attemptCount","lastError"
    FROM "agent_outbox" WHERE "idempotencyKey"=$1 LIMIT 2 FOR UPDATE`, [key])
  const row = rows.rows[0]
  if (rows.rows.length !== 1 || !row || row.id !== id || row.topic !== ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_TOPIC || row.aggregateId !== sessionId
    || row.idempotencyKey !== key || row.publishedAt !== null || row.attemptCount !== 0 || row.lastError !== null || canonicalJson(row.payload) !== canonicalJson(payload)) throw conflict("active reviewed Fill receipt")
  return row
}
async function verifyCompleted(client: Client, lease: TurnLease, reclaim: ActiveReviewedFillReclaimRecord, result: AtomicTurnCompletionResult): Promise<boolean> {
  const events = result.events.filter(event => event?.type === "turn.completed"), event = events[0]
  if (events.length !== 1 || !event || !validId(event.id) || !validId(event.correlationId) || !validId(event.causationId) || event.itemId !== result.finalItemId) return false
  const receipt = reclaim.receipt
  const saved = await client.query<Row>(`SELECT 1 AS "verified" FROM "agent_turns" AS turn
    JOIN "sub_agent_tasks" AS root ON root."id"=$7 AND root."sessionId"=turn."sessionId" AND root."turnId"=turn."id"
      AND root."rootTaskId"=turn."rootTaskId" AND root."attemptCount"=$9 AND root."status"='completed' AND root."leaseOwner" IS NULL
      AND root."leaseExpiresAt" IS NULL AND root."completedAt" IS NOT NULL AND root."interruptRequestedAt" IS NULL
      AND root."closedAt" IS NULL AND root."nextAttemptAt" IS NULL AND root."failureReason" IS NULL AND root."result"->>'status'='completed' AND root."result"->>'finalItemId'=$6
    JOIN "agent_items" AS item ON item."id"=$6 AND item."sessionId"=turn."sessionId" AND item."turnId"=turn."id"
      AND item."taskId"=root."id" AND item."stepId"=$8 AND item."type"='agent_message' AND item."status"='completed' AND item."phase"='final_answer' AND item."revision"=1
    JOIN "agent_events" AS item_event ON item_event."sessionId"=turn."sessionId" AND item_event."turnId"=turn."id"
      AND item_event."taskId"=root."id" AND item_event."itemId"=item."id" AND item_event."type"='item.completed' AND item_event."actor"='orchestrator'
      AND item_event."idempotencyKey"='turn:' || turn."id" || ':event:final-completed:' || item."id" || ':1' AND item_event."payload"->>'itemId'=item."id" AND item_event."payload"->>'status'='completed'
    JOIN "agent_events" AS terminal ON terminal."id"=$4 AND terminal."sessionId"=turn."sessionId" AND terminal."turnId"=turn."id"
      AND terminal."taskId"=root."id" AND terminal."itemId"=item."id" AND terminal."type"='turn.completed' AND terminal."actor"='orchestrator'
      AND terminal."correlationId"=$8 AND terminal."causationId"=item_event."id" AND terminal."causationId"=$11 AND terminal."idempotencyKey"=$5
      AND terminal."payload"->>'turnId'=$1 AND terminal."payload"->>'taskId'=$7 AND terminal."payload"->>'finalItemId'=$6
    WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND turn."rootTaskId"=$7
      AND turn."status"='completed' AND turn."leaseOwnerId" IS NULL AND turn."leaseStartedAt" IS NULL AND turn."leaseExpiresAt" IS NULL
      AND turn."leaseVersion"=$10 AND turn."completedAt" IS NOT NULL AND turn."error" IS NULL LIMIT 2`,
  [lease.turnId, lease.sessionId, lease.userId, event.id, `turn:${lease.turnId}:event:turn-completed`, result.finalItemId,
    receipt.rootTaskId, event.correlationId, receipt.rootAttemptCount, lease.leaseVersion, event.causationId])
  return saved.rows.length === 1 && saved.rows[0]?.verified === 1
}
async function verifyInterrupted(client: Client, lease: TurnLease, reclaim: ActiveReviewedFillReclaimRecord,
  result: ActiveReviewedFillInterruptedTerminalResult): Promise<boolean> {
  const events = result.events, stepEvent = events.find(event => event.type === "step.completed"), terminalEvent = events.find(event => event.type === "turn.interrupted")
  if (events.length !== 2 || !stepEvent || !terminalEvent || stepEvent.itemId !== null || terminalEvent.itemId !== null
    || stepEvent.id !== result.stepEventId || terminalEvent.id !== result.turnInterruptedEventId || terminalEvent.causationId !== stepEvent.id
    || stepEvent.correlationId !== result.stepId || terminalEvent.correlationId !== lease.turnId
    || !exactJson(stepEvent.payload, { stepId: result.stepId, status: "interrupted", errorCode: ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_REASON,
      taskId: reclaim.receipt.rootTaskId })
    || !exactJson(terminalEvent.payload, { turnId: lease.turnId, taskId: reclaim.receipt.rootTaskId,
      errorCode: ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_REASON })) return false
  const rows = await client.query<Row>(`SELECT turn."status" AS "turnStatus",turn."leaseOwnerId",turn."leaseStartedAt",turn."leaseExpiresAt",turn."completedAt",turn."error",
      root."status" AS "rootStatus",root."leaseOwner",root."leaseExpiresAt" AS "rootLeaseExpiresAt",root."completedAt" AS "rootCompletedAt",root."failureReason",
      step."status" AS "stepStatus",step."completedAt" AS "stepCompletedAt",receipt."id" AS "receiptId",receipt."topic",receipt."aggregateId",
      receipt."idempotencyKey",receipt."payload",receipt."publishedAt",receipt."attemptCount",receipt."lastError"
    FROM "agent_turns" turn JOIN "sub_agent_tasks" root ON root."id"=$4 AND root."sessionId"=turn."sessionId" AND root."turnId"=turn."id"
      JOIN "agent_steps" step ON step."id"=$5 AND step."sessionId"=turn."sessionId" AND step."turnId"=turn."id" AND step."taskId"=root."id"
      JOIN "agent_outbox" receipt ON receipt."id"=$6 AND receipt."topic"=$7 AND receipt."aggregateId"=turn."sessionId"
    WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND turn."rootTaskId"=$4
      AND turn."status"='interrupted' AND turn."leaseOwnerId" IS NULL AND turn."leaseStartedAt" IS NULL AND turn."leaseExpiresAt" IS NULL
      AND turn."completedAt" IS NOT NULL AND turn."error"=$8 AND root."status"='interrupted' AND root."leaseOwner" IS NULL
      AND root."leaseExpiresAt" IS NULL AND root."completedAt" IS NOT NULL AND root."failureReason"=$8
      AND root."result"->>'status'='interrupted' AND root."result"->>'accountingStatus'='pending'
      AND step."status"='interrupted' AND step."completedAt" IS NOT NULL LIMIT 2`,
  [lease.turnId, lease.sessionId, lease.userId, reclaim.receipt.rootTaskId, result.stepId, result.receiptId,
    ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_TOPIC, ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_REASON])
  const row = rows.rows[0]
  if (rows.rows.length !== 1 || !row || row.receiptId !== result.receiptId || row.topic !== ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_TOPIC
    || row.aggregateId !== lease.sessionId || row.publishedAt !== null || row.attemptCount !== 0 || row.lastError !== null
    || !isRecord(row.payload) || Object.keys(row.payload).sort().join("\0") !== ACCOUNTING_PENDING_FIELDS.join("\0")
    || row.payload.schemaVersion !== ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_SCHEMA
    || row.payload.accountingStatus !== "pending" || row.payload.errorCode !== ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_REASON
    || row.payload.turnId !== lease.turnId || row.payload.sessionId !== lease.sessionId || row.payload.rootTaskId !== reclaim.receipt.rootTaskId
    || !Number.isSafeInteger(row.payload.dispatchGeneration) || Number(row.payload.dispatchGeneration) < 1
    || row.idempotencyKey !== `active-reviewed-fill-interrupted-accounting-pending:v1:${lease.turnId}:${row.payload.dispatchGeneration}`
    || row.payload.stepId !== result.stepId || row.payload.turnInterruptedEventId !== undefined) return false
  return true
}
function validId(value: unknown): value is string { return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 512 }
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}
function isCompletionResult(value: TerminalResult): value is AtomicTurnCompletionResult {
  return value.status === "completed" && validId(value.finalItemId) && Array.isArray(value.events)
}
function isInterruptedResult(value: TerminalResult): value is ActiveReviewedFillInterruptedTerminalResult {
  return value.status === "interrupted" && validId(value.stepId) && validId(value.receiptId)
    && validId(value.stepEventId) && validId(value.turnInterruptedEventId) && validIso(value.recordedAt) && Array.isArray(value.events)
}
function validIso(value: unknown): value is string {
  if (typeof value !== "string") return false
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value
}
function exactJson(value: unknown, expected: unknown): boolean {
  try { return canonicalJson(value) === canonicalJson(expected) } catch { return false }
}
