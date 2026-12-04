import { isDeepStrictEqual } from "node:util"
import type pg from "pg"
import { acquireSourceMaterialFence } from "../../db/source-material-fence.js"
import { readActiveReviewedFillSubmitGenerationReceipt } from "../../db/active-reviewed-fill-submit-generation.js"
import { lockApplicationSubmitFence } from "../../queue/application-submit-fence.js"
import { createPgApprovalStore } from "../approval/pg-store.js"
import { readActiveReviewedFillReclaimReceipt, type ActiveReviewedFillReclaimReceipt } from "./active-reviewed-fill-reclaim-receipt.js"
import { activeReviewedFillRecoveryOwner, readActiveReviewedFillDispatchLinkForClaim } from "./active-reviewed-fill-dispatch-link.js"
import { hasVerifiedActiveReviewedFillSubmission } from "./active-reviewed-fill-dispatch-recovery.js"
import type { LeasePool, TurnJobPayload } from "./lease.js"
import { probeTurnDispatchJobPresence, TURN_DISPATCH_MAX_BATCH, TURN_DISPATCH_TOPIC, turnDispatchKey, turnJobId, withTransaction, type TurnDispatchQueue } from "./recovery-scanner-common.js"

type Scope = Readonly<{ sessionId: string; turnId: string }>
type Nomination = Scope & Readonly<{ linkId: string }>
type Row = Record<string, unknown>
const scanCursors = new WeakMap<LeasePool, string>()

/** Redelivers an already acknowledged private generation only after a conclusive missing lookup. */
export async function redrivePublishedActiveReviewedFillDispatches(pool: LeasePool, queue: TurnDispatchQueue, limit: number): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1 || limit > TURN_DISPATCH_MAX_BATCH) throw new RangeError("Active reviewed Fill redrive limit is invalid")
  if (typeof queue.getJobPresence !== "function") return 0
  const nominations = await withTransaction(pool, async client => (await client.query<Nomination>(`SELECT turn."sessionId",turn."id" AS "turnId",link."id" AS "linkId"
    FROM "agent_outbox" AS link JOIN "agent_outbox" AS dispatch ON dispatch."id"=link."payload"->>'dispatchId'
    JOIN "agent_turns" AS turn ON turn."id"=link."payload"->>'turnId' AND turn."sessionId"=link."aggregateId"
    JOIN "agent_sessions" AS session ON session."id"=turn."sessionId" AND session."userId"=turn."userId"
    WHERE link."topic"='agent.reviewed-fill.active-dispatch-link.v1' AND dispatch."topic"=$1
      AND dispatch."aggregateId"=turn."sessionId" AND dispatch."publishedAt" IS NOT NULL
      AND char_length(link."id") BETWEEN 1 AND 512 AND ($3::text IS NULL OR link."id">$3)
      AND turn."status"='queued' AND turn."leaseOwnerId" IS NULL AND turn."leaseStartedAt" IS NULL
      AND turn."leaseExpiresAt" IS NULL AND turn."completedAt" IS NULL
    ORDER BY link."id" LIMIT $2`, [TURN_DISPATCH_TOPIC, limit, scanCursors.get(pool) ?? null])).rows)
  if (nominations.length === 0) scanCursors.delete(pool)
  else if (typeof nominations[nominations.length - 1]?.linkId === "string") scanCursors.set(pool, nominations[nominations.length - 1]!.linkId)
  let restored = 0
  for (const scope of nominations) {
    try { if (await redriveOne(pool, queue, scope)) restored += 1 }
    catch { /* An uncertain private lookup or add must not block other recovery. */ }
  }
  return restored
}

async function redriveOne(pool: LeasePool, queue: TurnDispatchQueue, scope: Scope): Promise<boolean> {
  if (!validId(scope?.sessionId) || !validId(scope?.turnId)) return false
  const client = await pool.connect()
  let begun = false, commitStarted = false, destroy = false
  try {
    await client.query("BEGIN"); begun = true
    const result = await verifyAndRedrive(client, pool, queue, scope)
    commitStarted = true
    if ((await client.query("COMMIT")).command !== "COMMIT") throw new Error("active_fill_redrive_commit_unconfirmed")
    begun = false
    return result
  } catch (error: unknown) {
    if (commitStarted || !begun) destroy = true
    if (begun) try { if ((await client.query("ROLLBACK")).command !== "ROLLBACK") destroy = true } catch { destroy = true }
    throw error
  } finally { client.release(destroy) }
}

async function verifyAndRedrive(client: pg.PoolClient, pool: LeasePool, queue: TurnDispatchQueue, scope: Scope): Promise<boolean> {
  const owners = await client.query<Row>(`SELECT turn."id",turn."sessionId",turn."userId" FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id"=turn."sessionId" AND session."userId"=turn."userId"
    WHERE turn."id"=$1 AND turn."sessionId"=$2 LIMIT 2`, [scope.turnId, scope.sessionId])
  const owner = owners.rows[0]
  if (owners.rows.length !== 1 || owner?.id !== scope.turnId || owner.sessionId !== scope.sessionId || !validId(owner.userId)) return false
  const userId = owner.userId
  await client.query("SELECT set_config('app.user_id',$1,true)", [userId])
  await acquireSourceMaterialFence(client, [userId])
  const sessions = await client.query<Row>(`SELECT "id","userId","status" FROM "agent_sessions"
    WHERE "id"=$1 AND "userId"=$2 AND "status"='running' FOR UPDATE`, [scope.sessionId, userId])
  if (sessions.rows.length !== 1 || sessions.rows[0]?.id !== scope.sessionId || sessions.rows[0]?.userId !== userId
    || sessions.rows[0]?.status !== "running") return false
  const reclaim = await readActiveReviewedFillReclaimReceipt(client, { userId, ...scope })
  if (!reclaim) return false
  const r = reclaim.receipt
  const identity = { applicationTaskId: r.applicationTaskId, userId, jobId: r.jobId, sessionId: r.sessionId,
    fillTurnId: r.fillTurnId, approvalId: r.approvalId, constraintHash: r.constraintHash }
  if (await lockApplicationSubmitFence(client, identity) !== "current" || !await hasVerifiedActiveReviewedFillSubmission(client, r)
    || !await hasExactExecution(client, r)) return false
  const reread = await readActiveReviewedFillReclaimReceipt(client, { userId, ...scope })
  if (!reread || !isDeepStrictEqual(reread, reclaim)) return false
  const receiptRows = await client.query<Row>(`SELECT "id","topic","aggregateId","idempotencyKey","payload","publishedAt","attemptCount","lastError"
    FROM "agent_outbox" WHERE "id"=$1 AND "idempotencyKey"=$2 LIMIT 2 FOR SHARE`, [reclaim.outboxId, reclaim.idempotencyKey])
  const receipt = receiptRows.rows[0]
  if (receiptRows.rows.length !== 1 || receipt?.id !== reclaim.outboxId || receipt.topic !== "agent.reviewed-fill.active-reclaim.v1"
    || receipt.aggregateId !== scope.sessionId || receipt.idempotencyKey !== reclaim.idempotencyKey || !isDeepStrictEqual(receipt.payload, r)
    || receipt.publishedAt !== null || receipt.attemptCount !== 0 || receipt.lastError !== null) return false
  const approval = await createPgApprovalStore(pool as pg.Pool, { userId }).inspectSubmissionInTransaction(client, r.approvalId, identity)
  if (!approval || approval.status !== "consumed" || approval.consumedAt !== r.consumedAt || !approval.decidedAt
    || approval.scopeHash !== r.constraintHash || approval.scope.resourceHash !== r.artifactHash
    || approval.scope.toolCallId !== `application-submit:${r.applicationTaskId}`) return false
  const turn = await client.query<Row>(`SELECT "id","error" FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3 FOR UPDATE`,
    [scope.turnId, scope.sessionId, userId])
  if (turn.rows.length !== 1 || turn.rows[0]?.id !== scope.turnId || turn.rows[0]?.error !== null) return false
  const link = await readActiveReviewedFillDispatchLinkForClaim(client, reclaim)
  if (!link || link.userId !== userId || link.turnId !== scope.turnId || link.sessionId !== scope.sessionId
    || link.dispatchGeneration !== r.priorDispatchAttemptCount + 1 || link.dispatchKey !== turnDispatchKey(scope.turnId)
    || link.dispatchOwnerId !== activeReviewedFillRecoveryOwner(reclaim.outboxId)) return false
  const pending = await client.query<Row>(`SELECT "id","topic","aggregateId","idempotencyKey","payload","publishedAt","attemptCount","lastError"
    FROM "agent_outbox" WHERE "id"=$1 AND "idempotencyKey"=$2 LIMIT 2 FOR UPDATE`, [link.dispatchId, link.dispatchKey])
  const dispatch = pending.rows[0]
  const payload: TurnJobPayload = { turnId: scope.turnId, sessionId: scope.sessionId, ownerId: link.dispatchOwnerId }
  if (pending.rows.length !== 1 || dispatch?.id !== link.dispatchId || dispatch.topic !== TURN_DISPATCH_TOPIC
    || dispatch.aggregateId !== scope.sessionId || dispatch.idempotencyKey !== link.dispatchKey || !isDeepStrictEqual(dispatch.payload, payload)
    || dispatch.attemptCount !== link.dispatchGeneration + 1 || dispatch.lastError !== null || !validDate(dispatch.publishedAt)) return false
  const jobId = turnJobId(scope.turnId, link.dispatchGeneration)
  if (await probeTurnDispatchJobPresence(queue, jobId) !== "missing") return false
  const added = await queue.add("turn", payload, { jobId, attempts: 5 })
  return !!added && typeof added === "object" && "id" in added && added.id === jobId
}

async function hasExactExecution(client: pg.PoolClient, r: ActiveReviewedFillReclaimReceipt): Promise<boolean> {
  const scope = { userId: r.userId, sessionId: r.sessionId, turnId: r.turnId, fillTurnId: r.fillTurnId,
    applicationTaskId: r.applicationTaskId, jobId: r.jobId, workerTaskId: r.workerTaskId, approvalId: r.approvalId,
    constraintHash: r.constraintHash, executionId: r.executionId }
  const generationRows = await client.query<Row>(`SELECT "id" FROM "application_task_events" WHERE "id"=$1 AND "taskId"=$2
    AND "type"='reviewed_fill_submit_generation_captured' LIMIT 2 FOR SHARE`, [r.generationEventId, r.applicationTaskId])
  if (generationRows.rows.length !== 1 || generationRows.rows[0]?.id !== r.generationEventId) return false
  const generation = await readActiveReviewedFillSubmitGenerationReceipt(client, scope, { kind: "reviewed", sourceTurnId: r.sourceTurnId,
    reservationId: r.reservationId, artifactHash: r.artifactHash, consumedAt: r.consumedAt })
  if (!generation || generation.rootTaskId !== r.rootTaskId || generation.turnOwnerId !== r.turnOwnerId
    || generation.turnLeaseVersion !== r.turnLeaseVersion || generation.turnLeaseStartedAt !== r.turnLeaseStartedAt
    || generation.turnLeaseExpiresAt !== r.generationLeaseExpiresAt || generation.turnRevision !== r.turnRevision
    || generation.rootAttemptCount !== r.rootAttemptCount || generation.fillerTaskId !== r.fillerTaskId
    || generation.fillerAttemptCount !== r.fillerAttemptCount || generation.startEventId !== r.startEventId) return false
  const attempts = await client.query<Row>(`SELECT "id" FROM "submission_attempt" WHERE "receiptId"=$1 AND "userId"=$2
    AND "jobId"=$3 AND "constraintHash"=$4 LIMIT 2 FOR SHARE`, [r.approvalId, r.userId, r.jobId, r.constraintHash])
  if (attempts.rows.length !== 1 || attempts.rows[0]?.id !== r.reservationId) return false
  const events = await client.query<Row>(`SELECT "id","type","actor","body","data","createdAt" FROM "application_task_events"
    WHERE "taskId"=$1 AND "type" IN ('submission_execution_started','submission_execution_settled') LIMIT 3 FOR SHARE`, [r.applicationTaskId])
  const terminalRows = await client.query<Row>(`SELECT "id","createdAt",clock_timestamp() AS "checkedAt" FROM "application_task_events"
    WHERE "taskId"=$1 AND "type"='submission_terminal_observed' LIMIT 2 FOR SHARE`, [r.applicationTaskId])
  const started = events.rows.filter(event => event.type === "submission_execution_started")
  const settled = events.rows.filter(event => event.type === "submission_execution_settled")
  const terminal = terminalRows.rows[0]
  const expected = { executionId: r.executionId, workerTaskId: r.workerTaskId, applicationTaskId: r.applicationTaskId,
    userId: r.userId, jobId: r.jobId, sessionId: r.sessionId, fillTurnId: r.fillTurnId, approvalId: r.approvalId, constraintHash: r.constraintHash }
  return events.rows.length === 2 && started.length === 1 && settled.length === 1 && started[0]?.id === r.startEventId
    && validId(settled[0]?.id) && started[0]?.actor === "worker" && settled[0]?.actor === "worker"
    && started[0]?.body === "Submit execution started" && settled[0]?.body === "Submit execution settled"
    && validDate(started[0]?.createdAt) && validDate(settled[0]?.createdAt) && terminalRows.rows.length === 1
    && validId(terminal?.id) && validDate(terminal?.createdAt) && validDate(terminal?.checkedAt)
    && (started[0]!.createdAt as Date) <= (settled[0]!.createdAt as Date)
    && (settled[0]!.createdAt as Date) <= (terminal!.createdAt as Date) && (terminal!.createdAt as Date) <= (terminal!.checkedAt as Date)
    && isDeepStrictEqual(started[0]?.data, expected) && isDeepStrictEqual(settled[0]?.data, expected)
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)
}
function validDate(value: unknown): boolean {
  return value instanceof Date && Number.isFinite(value.getTime())
}
