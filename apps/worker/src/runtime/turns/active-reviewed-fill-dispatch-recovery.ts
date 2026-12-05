import { createPgApprovalStore } from "../approval/pg-store.js"
import { acquireSourceMaterialFence } from "../../db/source-material-fence.js"
import { readActiveReviewedFillSubmitGenerationReceipt, ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_SCHEMA,
  type ActiveReviewedFillSubmitGeneration } from "../../db/active-reviewed-fill-submit-generation.js"
import type { ApplicationSubmissionStartScope } from "../../db/application-task-state.js"
import { readExpiredActiveReviewedFillSubmittedProof } from "./approved-fill-settled-terminal-proof.js"
import { armActiveReviewedFillDispatchLink } from "./active-reviewed-fill-dispatch-link.js"
import { recordActiveReviewedFillReclaimReceipt, readActiveReviewedFillReclaimReceipt,
  type ActiveReviewedFillReclaimCas } from "./active-reviewed-fill-reclaim-receipt.js"
import { RUNNABLE_SESSION } from "../session-gate.js"
import { GENERIC_TURN_DISPATCH_ALLOWED, withTransaction, type ReclaimedTurn } from "./recovery-scanner-common.js"
import type pg from "pg"
import type { LeasePool } from "./lease.js"
import type { PoolClient } from "pg"
import { ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_EVENT } from "../../db/active-reviewed-fill-submit-generation.js"

export type ActiveReviewedFillCapturedTurn = Readonly<{ userId: string; sessionId: string; turnId: string }>
type ExpiredCandidate = ActiveReviewedFillCapturedTurn
type LockedTurn = ActiveReviewedFillReclaimCas & Readonly<{
  id: string; checkedAt: Date; leaseStartedAt: Date | null; leaseExpiresAt: Date | null
}>

/** Existence-only routing evidence; this is not a submit or recovery authorization. */
export async function hasActiveReviewedFillSubmitGenerationCapture(
  client: Pick<PoolClient, "query">,
  owner: ActiveReviewedFillCapturedTurn,
): Promise<boolean> {
  if (![owner.userId, owner.sessionId, owner.turnId].every(validId)) return false
  const prior = await client.query<{ value: string | null }>("SELECT current_setting('app.user_id', true) AS value")
  const priorUserId = prior.rows[0]?.value ?? ""
  await client.query("SELECT set_config('app.user_id',$1,true)", [owner.userId])
  try {
    const result = await client.query<{ found: boolean }>([
      'SELECT EXISTS (SELECT 1 FROM "application_tasks" AS app',
      'JOIN "application_task_events" AS event ON event."taskId"=app."id"',
      'WHERE app."fillTurnId"=$1 AND app."sessionId"=$2 AND app."userId"=$3',
      'AND app."fillTurnSessionId"=$2 AND app."fillTurnUserId"=$3 AND event."type"=$4) AS "found"',
    ].join("\n"), [owner.turnId, owner.sessionId, owner.userId, ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_EVENT])
    return result.rows.length === 1 && result.rows[0]?.found === true
  } finally {
    await client.query("SELECT set_config('app.user_id',$1,true)", [priorUserId])
  }
}

/** The opt-in scanner must prove submission before it changes the expired Turn. */
export async function reclaimExpiredActiveReviewedFillTurn(
  pool: LeasePool, candidate: ExpiredCandidate, now: Date,
): Promise<ReclaimedTurn | null> {
  if (!validDate(now) || ![candidate.userId, candidate.sessionId, candidate.turnId].every(validId)) return null
  return withTransaction(pool, async client => {
    await acquireSourceMaterialFence(client, [candidate.userId])
    await client.query("SELECT set_config('app.user_id',$1,true)", [candidate.userId])
    const sessions = await client.query<Row>(`SELECT "id","userId","status" FROM "agent_sessions"
      WHERE "id"=$1 AND "userId"=$2 AND ${RUNNABLE_SESSION} FOR UPDATE`, [candidate.sessionId, candidate.userId])
    const session = sessions.rows[0]
    if (sessions.rows.length !== 1 || session?.id !== candidate.sessionId || session.userId !== candidate.userId) return null
    const turns = await client.query<LockedTurn>(`WITH wall_clock AS MATERIALIZED (SELECT clock_timestamp() AS "checkedAt")
      SELECT turn."id",turn."userId",turn."sessionId",turn."rootTaskId",turn."source",turn."executionMode",turn."leaseOwnerId",
        turn."leaseVersion",turn."leaseStartedAt",turn."leaseExpiresAt",turn."revision",session."userId" AS "sessionUserId",
        session."status" AS "sessionStatus",turn."leaseVersion" + 1 AS "queuedLeaseVersion",
        turn."revision" + 1 AS "queuedRevision",wall_clock."checkedAt"
      FROM wall_clock JOIN "agent_turns" turn ON turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3
      JOIN "agent_sessions" session ON session."id"=turn."sessionId" AND session."userId"=turn."userId"
      WHERE turn."status"='in_progress' AND (turn."leaseExpiresAt" IS NULL OR turn."leaseExpiresAt"<=$4)
        AND (turn."source"<>'automation' OR turn."executionMode"='canonical_task_graph')
        AND ${GENERIC_TURN_DISPATCH_ALLOWED} FOR UPDATE OF turn`,
    [candidate.turnId, candidate.sessionId, candidate.userId, now])
    const turn = turns.rows[0]
    if (turns.rows.length !== 1 || !turn || turn.id !== candidate.turnId || turn.sessionId !== candidate.sessionId
      || turn.userId !== candidate.userId || !validDate(turn.checkedAt)) return null
    const captured = await hasActiveReviewedFillSubmitGenerationCapture(client, candidate)
    if (!captured) return reclaimOrdinary(client, turn, now)
    const generation = await readGenerationCandidate(client, turn)
    if (!generation || !matchesExpiredTurn(generation, turn)) return null
    const approvals = createPgApprovalStore(pool as pg.Pool, { userId: candidate.userId })
    const proof = await readExpiredActiveReviewedFillSubmittedProof(client, {
      lease: { userId: candidate.userId, sessionId: candidate.sessionId, turnId: candidate.turnId,
        ownerId: turn.leaseOwnerId!, leaseVersion: turn.leaseVersion, leaseStartedAt: turn.leaseStartedAt!, leaseExpiresAt: turn.leaseExpiresAt! },
      rootTaskId: turn.rootTaskId!, applicationTaskId: generation.applicationTaskId,
      approvalId: generation.approvalId, approvals, expectedTurnRevision: turn.revision,
    })
    if (!proof || !matchesSubmittedGeneration(proof, generation)) return null
    if (!await recordActiveReviewedFillReclaimReceipt(client, turn, turn.checkedAt)) return null
    const updated = await client.query<Row>(`UPDATE "agent_turns" AS turn
      SET "status"='queued',"leaseOwnerId"=NULL,"leaseExpiresAt"=NULL,"leaseStartedAt"=NULL,
        "leaseVersion"="leaseVersion"+1,"revision"="revision"+1,"completedAt"=NULL,"updatedAt"=$9
      WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND turn."rootTaskId"=$4
        AND turn."source"='user' AND turn."executionMode"='canonical_task_graph' AND turn."status"='in_progress'
        AND turn."leaseOwnerId"=$5 AND turn."leaseVersion"=$6 AND turn."leaseStartedAt"=$7
        AND turn."leaseExpiresAt"=$8 AND turn."revision"=$10 AND turn."leaseExpiresAt"<=$9
        AND ${GENERIC_TURN_DISPATCH_ALLOWED}
        AND EXISTS (SELECT 1 FROM "agent_sessions" session WHERE session."id"=$2 AND session."userId"=$3 AND ${RUNNABLE_SESSION})
      RETURNING turn."id",turn."sessionId",turn."userId",turn."leaseVersion",turn."revision"`,
    [turn.id, turn.sessionId, turn.userId, turn.rootTaskId, turn.leaseOwnerId, turn.leaseVersion, turn.leaseStartedAt,
      turn.leaseExpiresAt, turn.checkedAt, turn.revision])
    const row = updated.rows[0]
    if (updated.rowCount !== 1 || updated.rows.length !== 1 || row?.id !== turn.id
      || row.leaseVersion !== turn.queuedLeaseVersion || row.revision !== turn.queuedRevision) {
      throw new Error("active_reviewed_fill_reclaim_turn_write_unconfirmed")
    }
    const reclaim = await readActiveReviewedFillReclaimReceipt(client, candidate)
    if (!reclaim || reclaim.receipt.queuedLeaseVersion !== row.leaseVersion || reclaim.receipt.queuedRevision !== row.revision) {
      throw new Error("active_reviewed_fill_reclaim_receipt_unconfirmed")
    }
    const link = await armActiveReviewedFillDispatchLink(client, reclaim)
    if (!link || link.queuedLeaseVersion !== row.leaseVersion || link.queuedRevision !== row.revision) {
      throw new Error("active_reviewed_fill_dispatch_link_unconfirmed")
    }
    return { turnId: row.id as string, sessionId: row.sessionId as string,
      previousLeaseVersion: turn.leaseVersion, activeReviewedFillCaptured: true }
  })
}

type Row = Record<string, unknown>
async function reclaimOrdinary(client: PoolClient, turn: LockedTurn, now: Date): Promise<ReclaimedTurn | null> {
  const updated = await client.query<Row>(`UPDATE "agent_turns" AS turn
    SET "status"='queued',"leaseOwnerId"=NULL,"leaseExpiresAt"=NULL,"leaseStartedAt"=NULL,
      "leaseVersion"="leaseVersion"+1,"revision"="revision"+1,"completedAt"=NULL,"updatedAt"=$7
    WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND turn."leaseVersion"=$4 AND turn."revision"=$5
      AND turn."status"='in_progress' AND turn."leaseOwnerId" IS NOT DISTINCT FROM $6
      AND (turn."leaseExpiresAt" IS NULL OR turn."leaseExpiresAt"<=$7)
      AND (turn."source"<>'automation' OR turn."executionMode"='canonical_task_graph')
      AND ${GENERIC_TURN_DISPATCH_ALLOWED}
      AND EXISTS (SELECT 1 FROM "agent_sessions" session WHERE session."id"=$2 AND session."userId"=$3 AND ${RUNNABLE_SESSION})
    RETURNING turn."id",turn."sessionId",turn."leaseVersion"`,
  [turn.id, turn.sessionId, turn.userId, turn.leaseVersion, turn.revision, turn.leaseOwnerId, now])
  const row = updated.rows[0]
  return updated.rowCount === 1 && updated.rows.length === 1 && row?.id === turn.id
    && row.sessionId === turn.sessionId && row.leaseVersion === turn.leaseVersion + 1
    ? { turnId: turn.id, sessionId: turn.sessionId, previousLeaseVersion: turn.leaseVersion } : null
}

async function readGenerationCandidate(client: PoolClient, turn: LockedTurn): Promise<ActiveReviewedFillSubmitGeneration | null> {
  const rows = await client.query<Row>(`SELECT app."id" AS "applicationTaskId",app."userId",app."jobId",app."sessionId",
      app."fillTurnId",app."fillTurnSessionId",app."fillTurnUserId",app."workerTaskId",event."data"
    FROM "application_tasks" app JOIN "application_task_events" event ON event."taskId"=app."id"
      AND event."type"=$4 WHERE app."fillTurnId"=$1 AND app."sessionId"=$2 AND app."userId"=$3
      AND app."fillTurnSessionId"=$2 AND app."fillTurnUserId"=$3 LIMIT 2`,
  [turn.id, turn.sessionId, turn.userId, ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_EVENT])
  const row = rows.rows[0], data = record(row?.data)
  if (rows.rows.length !== 1 || !data || data.schemaVersion !== ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_SCHEMA
    || !record(row) || row.userId !== turn.userId || row.sessionId !== turn.sessionId || row.fillTurnId !== turn.id
    || row.fillTurnSessionId !== turn.sessionId || row.fillTurnUserId !== turn.userId) return null
  const text = (key: string) => validId(data[key]) ? data[key] : null
  const scope: ApplicationSubmissionStartScope = {
    userId: text("userId") ?? "", sessionId: text("sessionId") ?? "", turnId: text("turnId") ?? "",
    fillTurnId: text("fillTurnId") ?? "", applicationTaskId: text("applicationTaskId") ?? "", jobId: text("jobId") ?? "",
    workerTaskId: text("workerTaskId") ?? "", approvalId: text("approvalId") ?? "", constraintHash: text("constraintHash") ?? "",
    executionId: text("executionId") ?? "",
  }
  if (row.id !== scope.applicationTaskId || row.jobId !== scope.jobId || row.workerTaskId !== scope.workerTaskId
    || scope.userId !== turn.userId || scope.sessionId !== turn.sessionId || scope.turnId !== turn.id || scope.fillTurnId !== turn.id) return null
  const proof = { sourceTurnId: text("sourceTurnId") ?? "", reservationId: text("reservationId") ?? "",
    artifactHash: text("artifactHash") ?? "", consumedAt: text("consumedAt") ?? "" }
  return readActiveReviewedFillSubmitGenerationReceipt(client, scope, proof)
}

function matchesExpiredTurn(g: ActiveReviewedFillSubmitGeneration, turn: LockedTurn): boolean {
  return g.userId === turn.userId && g.sessionId === turn.sessionId && g.turnId === turn.id && g.fillTurnId === turn.id
    && g.rootTaskId === turn.rootTaskId && g.turnOwnerId === turn.leaseOwnerId && g.turnLeaseVersion === turn.leaseVersion
    && g.turnLeaseStartedAt === iso(turn.leaseStartedAt) && g.turnLeaseExpiresAt === iso(turn.leaseExpiresAt)
    && g.turnRevision === turn.revision && g.turnLeaseExpiresAt <= turn.checkedAt.toISOString()
}

function matchesSubmittedGeneration(proof: Awaited<ReturnType<typeof readExpiredActiveReviewedFillSubmittedProof>> extends infer T ? Exclude<T, null> : never,
  g: ActiveReviewedFillSubmitGeneration): boolean {
  return proof.userId === g.userId && proof.sessionId === g.sessionId && proof.fillTurnId === g.fillTurnId
    && proof.rootTaskId === g.rootTaskId && proof.applicationTaskId === g.applicationTaskId && proof.jobId === g.jobId
    && proof.workerTaskId === g.workerTaskId && proof.turnOwnerId === g.turnOwnerId && proof.turnLeaseVersion === g.turnLeaseVersion
    && proof.turnLeaseStartedAt === g.turnLeaseStartedAt && proof.turnLeaseExpiresAt === g.turnLeaseExpiresAt
    && proof.rootAttemptCount === g.rootAttemptCount && proof.fillerTaskId === g.fillerTaskId
    && proof.fillerAttemptCount === g.fillerAttemptCount && proof.sourceTurnId === g.sourceTurnId
    && proof.approvalId === g.approvalId && proof.approvalScopeHash === g.constraintHash
    && proof.approvalConsumedAt === g.consumedAt && proof.submissionAttemptId === g.reservationId
    && proof.artifactHash === g.artifactHash && proof.executionId === g.executionId && proof.startedEventId === g.startEventId
}

function record(value: unknown): Row | null {
  try { return value && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype ? value as Row : null }
  catch { return null }
}
function iso(value: Date | string | null): string | null {
  if (!(value instanceof Date || typeof value === "string")) return null
  const parsed = value instanceof Date ? value : new Date(value)
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null
}
function validDate(value: unknown): value is Date { return value instanceof Date && Number.isFinite(value.getTime()) }

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512
    && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)
}
