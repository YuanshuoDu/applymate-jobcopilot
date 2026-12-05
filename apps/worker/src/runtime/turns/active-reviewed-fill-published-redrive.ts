import { isDeepStrictEqual } from "node:util"
import { applicationFillTerminalOnlyReceiptKey } from "@jobcopilot/shared"
import type { PoolClient } from "pg"
import { readActiveReviewedFillSubmitGenerationReceipt } from "../../db/active-reviewed-fill-submit-generation.js"
import { acquireSourceMaterialFence } from "../../db/source-material-fence.js"
import { OPEN_SESSION } from "../session-gate.js"
import { applicationFillTerminalOnlyRecoveryKey } from "../wakeup/application-fill-terminal-only-recovery-schema.js"
import { activeReviewedFillRecoveryOwner, readActiveReviewedFillDispatchLinkForClaim } from "./active-reviewed-fill-dispatch-link.js"
import { readActiveReviewedFillReclaimReceipt, type ActiveReviewedFillReclaimReceipt } from "./active-reviewed-fill-reclaim-receipt.js"
import { parseTurnJobPayload, type LeasePool } from "./lease.js"
import { inspectTurnDispatchJob, TURN_DISPATCH_MAX_BATCH, TURN_DISPATCH_TOPIC, turnJobId, withTransaction, type TurnDispatchQueue } from "./recovery-scanner-common.js"

type Row = Record<string, unknown>
type Candidate = Readonly<{ userId: string; sessionId: string; turnId: string; dispatchId: string }>
let afterId: string | null = null

/** Re-add only a previously acknowledged private job after Bull proves exact absence. */
export async function redriveActiveReviewedFillPublishedDispatches(
  pool: LeasePool, queue: TurnDispatchQueue, limit = TURN_DISPATCH_MAX_BATCH,
): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1 || limit > TURN_DISPATCH_MAX_BATCH) throw new RangeError("Active Fill redrive limit must be bounded")
  const rows = await nominate(pool, limit)
  if (!rows.length) return 0
  let restored = 0
  for (const candidate of rows) {
    try { if (await redriveCandidate(pool, queue, candidate)) restored += 1 } catch { /* one candidate cannot block the rest */ }
  }
  return restored
}

async function nominate(pool: LeasePool, limit: number): Promise<Candidate[]> {
  const query = async (cursor: string | null) => withTransaction(pool, async client => {
    const result = await client.query<Candidate>(`SELECT turn."userId",turn."sessionId",turn."id" AS "turnId",dispatch."id" AS "dispatchId"
      FROM "agent_outbox" dispatch
      JOIN "agent_turns" turn ON turn."id"=dispatch."payload"->>'turnId' AND turn."sessionId"=dispatch."payload"->>'sessionId'
      JOIN "agent_sessions" session ON session."id"=turn."sessionId" AND session."userId"=turn."userId"
      WHERE dispatch."topic"=$1 AND dispatch."publishedAt" IS NOT NULL
        AND COALESCE(dispatch."payload"->>'ownerId','') LIKE $2
        AND turn."source"='user' AND turn."executionMode"='canonical_task_graph' AND turn."status"='queued'
        AND turn."leaseOwnerId" IS NULL AND turn."leaseStartedAt" IS NULL AND turn."leaseExpiresAt" IS NULL
        AND ` + OPEN_SESSION + ` AND ($3::text IS NULL OR dispatch."id">$3)
        AND EXISTS (SELECT 1 FROM "agent_outbox" link WHERE link."topic"=$4 AND link."aggregateId"=dispatch."aggregateId"
          AND link."payload"->>'dispatchId'=dispatch."id" AND link."payload"->>'dispatchKey'=dispatch."idempotencyKey'
          AND link."payload"->>'dispatchOwnerId'=dispatch."payload"->>'ownerId')
      ORDER BY dispatch."id" ASC LIMIT $5`, [TURN_DISPATCH_TOPIC, "active-reviewed-fill-recovery:%", cursor,
      "agent.reviewed-fill.active-dispatch-link.v1", limit])
    return result.rows
  })
  try {
    let rows = await query(afterId)
    if (!rows.length && afterId !== null) { afterId = null; rows = await query(null) }
    const lastRawId = rows[rows.length - 1]?.dispatchId
    if (typeof lastRawId === "string") afterId = lastRawId
    return rows.filter(row => [row.userId,row.sessionId,row.turnId,row.dispatchId].every(validId))
  } catch { return [] }
}

async function redriveCandidate(pool: LeasePool, queue: TurnDispatchQueue, candidate: Candidate): Promise<boolean> {
  return withTransaction(pool, async client => {
    await acquireSourceMaterialFence(client, [candidate.userId])
    await client.query("SELECT set_config('app.user_id',$1,true)", [candidate.userId])
    const session = await client.query<Row>(`SELECT "id","userId","status" FROM "agent_sessions" WHERE "id"=$1 AND "userId"=$2 AND `
      + OPEN_SESSION + " FOR UPDATE", [candidate.sessionId,candidate.userId])
    if (session.rows.length !== 1 || session.rows[0]?.id !== candidate.sessionId || session.rows[0]?.userId !== candidate.userId) return false
    const turns = await client.query<Row>(`SELECT "id","sessionId","userId","rootTaskId","source","executionMode","status","error","completedAt",
      "leaseOwnerId","leaseStartedAt","leaseExpiresAt","leaseVersion","revision" FROM "agent_turns"
      WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3 FOR UPDATE`, [candidate.turnId,candidate.sessionId,candidate.userId])
    const turn = turns.rows[0]
    if (turns.rows.length !== 1 || turn?.id !== candidate.turnId || turn.sessionId !== candidate.sessionId || turn.userId !== candidate.userId
      || turn.source !== "user" || turn.executionMode !== "canonical_task_graph" || turn.status !== "queued" || turn.rootTaskId == null
      || turn.error != null || turn.completedAt != null || turn.leaseOwnerId != null || turn.leaseStartedAt != null || turn.leaseExpiresAt != null) return false
    if (await hasStopOrPause(client, candidate) || await hasTerminalFence(client, candidate.turnId)) return false
    const reclaim = await readActiveReviewedFillReclaimReceipt(client, candidate)
    if (!reclaim || reclaim.receipt.rootTaskId !== turn.rootTaskId || !await hasGeneration(client, reclaim.receipt)) return false
    const link = await readActiveReviewedFillDispatchLinkForClaim(client, reclaim)
    if (!link || link.userId !== candidate.userId || link.turnId !== candidate.turnId || link.rootTaskId !== turn.rootTaskId
      || link.queuedLeaseVersion !== turn.leaseVersion || link.queuedRevision !== turn.revision || link.dispatchId !== candidate.dispatchId) return false
    const dispatches = await client.query<Row>(`SELECT "id","topic","aggregateId","idempotencyKey","payload","publishedAt","attemptCount","lastError"
      FROM "agent_outbox" WHERE "id"=$1 AND "topic"=$2 AND "aggregateId"=$3 AND "idempotencyKey"=$4 LIMIT 2 FOR UPDATE`,
      [link.dispatchId,TURN_DISPATCH_TOPIC,candidate.sessionId,link.dispatchKey])
    const dispatch = dispatches.rows[0], payload = parseTurnJobPayload(dispatch?.payload)
    if (dispatches.rows.length !== 1 || !dispatch || dispatch.id !== link.dispatchId || dispatch.idempotencyKey !== link.dispatchKey
      || dispatch.attemptCount !== link.dispatchGeneration + 1 || !(dispatch.publishedAt instanceof Date)
      || dispatch.lastError !== null || !payload || payload.ownerId !== activeReviewedFillRecoveryOwner(reclaim.outboxId)
      || !isDeepStrictEqual(payload,{turnId:candidate.turnId,sessionId:candidate.sessionId,ownerId:link.dispatchOwnerId})) return false
    const jobId = turnJobId(candidate.turnId, link.dispatchGeneration)
    if (await inspectTurnDispatchJob(queue,jobId,payload) !== "missing") return false
    await queue.add("turn", payload, { jobId, attempts: 5 })
    return true
  })
}

async function hasGeneration(client: PoolClient, r: ActiveReviewedFillReclaimReceipt): Promise<boolean> {
  const scope: Parameters<typeof readActiveReviewedFillSubmitGenerationReceipt>[1] = {
    userId:r.userId,sessionId:r.sessionId,turnId:r.turnId,fillTurnId:r.fillTurnId,applicationTaskId:r.applicationTaskId,
    jobId:r.jobId,workerTaskId:r.workerTaskId,approvalId:r.approvalId,constraintHash:r.constraintHash,executionId:r.executionId,
  }
  const proof: Parameters<typeof readActiveReviewedFillSubmitGenerationReceipt>[2] = {
    sourceTurnId:r.sourceTurnId,reservationId:r.reservationId,artifactHash:r.artifactHash,consumedAt:r.consumedAt,
  }
  const g = await readActiveReviewedFillSubmitGenerationReceipt(client, scope, proof)
  return !!g && g.userId === r.userId && g.sessionId === r.sessionId && g.turnId === r.turnId && g.rootTaskId === r.rootTaskId
    && g.rootAttemptCount === r.rootAttemptCount && g.turnOwnerId === r.turnOwnerId && g.turnLeaseVersion === r.turnLeaseVersion
    && g.turnLeaseStartedAt === r.turnLeaseStartedAt && g.turnLeaseExpiresAt === r.generationLeaseExpiresAt && g.turnRevision === r.turnRevision
    && g.rootLeaseOwnerId === r.rootLeaseOwnerId && g.rootLeaseExpiresAt === r.rootLeaseExpiresAt
    && g.fillerTaskId === r.fillerTaskId && g.fillerAttemptCount === r.fillerAttemptCount && g.startEventId === r.startEventId
}

async function hasStopOrPause(client: PoolClient, c: Candidate): Promise<boolean> {
  const stopped = await client.query(`SELECT 1 FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"='turn.interrupted' LIMIT 1`,[c.sessionId,c.turnId])
  if (stopped.rows.length) return true
  const paused = await client.query(`SELECT 1 FROM "agent_events" pause WHERE pause."sessionId"=$1 AND pause."turnId"=$2
    AND pause."type"='session.pause_requested' AND NOT EXISTS (SELECT 1 FROM "agent_events" resume
      WHERE resume."sessionId"=pause."sessionId" AND resume."turnId"=pause."turnId" AND resume."type"='session.resume_requested'
        AND resume."sequence">pause."sequence") LIMIT 1`,[c.sessionId,c.turnId])
  return paused.rows.length > 0
}

async function hasTerminalFence(client: PoolClient, turnId: string): Promise<boolean> {
  const rows = await client.query(`SELECT 1 FROM "agent_outbox" WHERE "idempotencyKey" IN ($1,$2) LIMIT 1`,
    [applicationFillTerminalOnlyReceiptKey(turnId),applicationFillTerminalOnlyRecoveryKey(turnId)])
  return rows.rows.length > 0
}

function validId(value: unknown): value is string { return typeof value === "string" && !!value && value.length <= 512 && value.trim() === value }
