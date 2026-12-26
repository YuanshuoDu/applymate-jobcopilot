import type pg from "pg"
import type { LeasePool } from "./lease.js"
import { RUNNABLE_SESSION } from "../session-gate.js"
import { reclaimReviewedCandidateWithReceipt, type StaleTurnReclaimRow } from "./recovery-scanner-reclaim-candidate.js"
import { reclaimReviewedFillCandidate } from "./recovery-scanner-reviewed-fill.js"
import { scanNextExpiredScheduledGateTurn } from "./recovery-scanner-scheduled-gate.js"
import { withTransaction, type ReclaimedTurn } from "./recovery-scanner-common.js"

export const RECOVERY_SCAN_LANES = ["reviewed_fill_terminal", "stale_in_progress", "scheduled_gate"] as const
export type RecoveryScanLane = typeof RECOVERY_SCAN_LANES[number]
export type RecoveryScanTuple = Readonly<{ updatedAt: string; turnId: string }>
type LaneState = { lane: RecoveryScanLane; cursor: RecoveryScanTuple | null; through: RecoveryScanTuple | null; exhausted: boolean }
type StoredLane = { acquired: boolean; lane: string | null; cursorUpdatedAt: string | null; cursorTurnId: string | null
  throughUpdatedAt: string | null; throughTurnId: string | null; nextLane: number }
type Attempt = { tuple: RecoveryScanTuple; reclaimed: ReclaimedTurn[] }
type ScanResult = { durable: boolean; reclaimed: ReclaimedTurn[] }

const CURSOR_OPT_IN = "APPLYMATE_DURABLE_RECOVERY_SCANNER_ENABLED"

/** Durable fairness is opt-in and only available to a login explicitly granted the scanner role. */
export async function reclaimExpiredTurnsWithDurableCursor(pool: LeasePool, now: Date, limit: number): Promise<ReclaimedTurn[] | null> {
  if (process.env[CURSOR_OPT_IN] !== "true") return null
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("Recovery limit must be positive")
  const result = await withTransaction(pool, async client => {
    const identity = await client.query<{ enabled: boolean; currentUser: string }>(`SELECT current_user::TEXT AS "currentUser",
      current_user <> 'applymate_candidate'
      AND NOT COALESCE((SELECT role.rolsuper FROM pg_catalog.pg_roles AS role WHERE role.rolname=current_user), TRUE)
      AND pg_catalog.pg_has_role(current_user,'applymate_recovery_scanner','MEMBER') AS enabled`)
    if (identity.rows[0]?.enabled !== true) return { durable: false, reclaimed: [] }
    const principal = identity.rows[0].currentUser
    await assertRecoveryScannerSession(client, principal)
    const locked = await withScannerRole(client, principal, () => client.query<StoredLane>("SELECT * FROM public.applymate_recovery_scan_lock_v1()"))
    if (locked.rows.length === 1 && locked.rows[0]?.acquired === false) return { durable: true, reclaimed: [] }
    if (locked.rows.length !== RECOVERY_SCAN_LANES.length || locked.rows.some(row => row.acquired !== true)) {
      throw new Error("recovery_scan_cursor_state_unavailable")
    }
    const lanes = readLaneState(locked.rows)
    let nextLane = locked.rows[0]!.nextLane
    const highWater = await readGlobalHighWater(client)
    const reclaimed: ReclaimedTurn[] = []
    let attempts = 0
    while (attempts < limit) {
      let advanced = false
      for (let offset = 0; offset < lanes.length; offset++) {
        const index = (nextLane + offset) % lanes.length
        const lane = lanes[index]!
        if (lane.exhausted) continue
        lane.through ??= highWater
        if (!lane.through) { lane.exhausted = true; continue }
        const attempt = await attemptLane(client, lane, now)
        if (!attempt) {
          lane.cursor = null
          lane.through = null
          lane.exhausted = true
          continue
        }
        lane.cursor = attempt.tuple
        reclaimed.push(...attempt.reclaimed)
        attempts++
        nextLane = (index + 1) % lanes.length
        advanced = true
        break
      }
      if (!advanced) break
    }
    for (const lane of lanes) {
      await withScannerRole(client, principal, () => client.query(
        "SELECT public.applymate_recovery_scan_write_v1($1,$2,$3,$4,$5,$6)",
        [lane.lane, lane.cursor?.updatedAt ?? null, lane.cursor?.turnId ?? null,
          lane.through?.updatedAt ?? null, lane.through?.turnId ?? null, nextLane],
      ))
    }
    return { durable: true, reclaimed }
  })
  return result.durable ? result.reclaimed : null
}

async function assertRecoveryScannerSession(client: pg.PoolClient, principal: string): Promise<void> {
  let authorized = false
  try {
    authorized = await withScannerRole(client, principal, async () => {
      const result = await client.query<{ authorized: boolean }>(
        "SELECT public.applymate_recovery_scan_authorized_v1() AS authorized",
      )
      return result.rows.length === 1 && result.rows[0]?.authorized === true
    })
  } catch {
    throw new Error("recovery_scan_authorization_unavailable")
  }
  if (!authorized) throw new Error("recovery_scan_authorization_denied")
}

async function attemptLane(client: pg.PoolClient, lane: LaneState, now: Date): Promise<Attempt | null> {
  const window = { after: lane.cursor, through: lane.through! }
  if (lane.lane === "reviewed_fill_terminal") return attemptTerminalFill(client, now, window)
  if (lane.lane === "scheduled_gate") {
    const result = await scanNextExpiredScheduledGateTurn(client, now, window)
    return result.attempted ? { tuple: result.attempted, reclaimed: result.reclaimed } : null
  }
  return attemptStaleTurn(client, now, window)
}

async function attemptTerminalFill(client: pg.PoolClient, now: Date, window: { after: RecoveryScanTuple | null; through: RecoveryScanTuple }): Promise<Attempt | null> {
  const found = await client.query<{ turnId: string; sessionId: string; userId: string; scanUpdatedAt: string }>(
    `SELECT turn."id" AS "turnId",turn."sessionId",session."userId",
       to_char(turn."updatedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS "scanUpdatedAt"
     FROM "agent_outbox" AS receipt JOIN "agent_turns" AS turn ON turn."id"=receipt."payload"->>'fillTurnId'
       AND turn."sessionId"=receipt."aggregateId" JOIN "agent_sessions" AS session
       ON session."id"=turn."sessionId" AND session."userId"=turn."userId"
     JOIN "agent_outbox" AS recovery ON recovery."idempotencyKey"='reviewed-fill-terminal-only-recovery:' || turn."id"
       AND recovery."topic"='agent.reviewed-fill.terminal-only-recovery.v1'
     WHERE receipt."topic"='agent.reviewed-fill.terminal-only-resume.v1'
       AND receipt."idempotencyKey"='reviewed-fill-terminal-only:' || turn."id"
       AND receipt."publishedAt" IS NULL AND receipt."attemptCount"=0 AND receipt."lastError" IS NULL
       AND recovery."publishedAt" IS NULL AND recovery."attemptCount"=0 AND recovery."lastError" IS NULL
       AND recovery."payload"->>'state'='claimed' AND turn."status"='in_progress' AND turn."leaseExpiresAt"<=$1
       AND ${RUNNABLE_SESSION}
       AND ($2::timestamp(3) IS NULL OR (turn."updatedAt",turn."id")>($2::timestamp(3),$3::text))
       AND (turn."updatedAt",turn."id")<=($4::timestamp(3),$5::text)
     ORDER BY turn."updatedAt",turn."id" LIMIT 1`,
    [now, window.after?.updatedAt ?? null, window.after?.turnId ?? null, window.through.updatedAt, window.through.turnId],
  )
  const candidate = found.rows[0]
  if (!candidate) return null
  const tuple = { updatedAt: candidate.scanUpdatedAt, turnId: candidate.turnId }
  await client.query("SAVEPOINT recovery_scanner_candidate")
  try {
    const reclaimed = await reclaimReviewedFillCandidate(client, candidate, now)
    await client.query("RELEASE SAVEPOINT recovery_scanner_candidate")
    return { tuple, reclaimed: reclaimed ? [reclaimed] : [] }
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT recovery_scanner_candidate")
    await client.query("RELEASE SAVEPOINT recovery_scanner_candidate")
    if (error instanceof Error && error.message === "reviewed_fill_recovery_companion_reclaim_conflict") return { tuple, reclaimed: [] }
    throw error
  }
}

async function attemptStaleTurn(client: pg.PoolClient, now: Date,
  window: { after: RecoveryScanTuple | null; through: RecoveryScanTuple }): Promise<Attempt | null> {
  const result = await client.query<StaleTurnReclaimRow & { scanUpdatedAt: string }>(
    `WITH stale AS MATERIALIZED (
       SELECT turn."id",turn."sessionId",turn."userId",session."userId" AS "sessionUserId",
         session."status" AS "sessionStatus",turn."rootTaskId",turn."source",turn."executionMode",
         turn."leaseOwnerId",turn."leaseStartedAt",turn."leaseExpiresAt",turn."leaseVersion",turn."revision",
         to_char(turn."updatedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS "scanUpdatedAt",
         turn."updatedAt", EXISTS (SELECT 1 FROM "application_tasks" AS app
           JOIN "application_task_events" AS generation ON generation."taskId"=app."id"
             AND generation."type"='reviewed_fill_submit_generation_captured'
           WHERE app."fillTurnId"=turn."id" AND app."sessionId"=turn."sessionId" AND app."userId"=turn."userId")
           AS "hasReviewedGenerationCandidate"
       FROM "agent_turns" AS turn JOIN "agent_sessions" AS session ON session."id"=turn."sessionId"
         AND ${RUNNABLE_SESSION}
       WHERE turn."status"='in_progress' AND NOT EXISTS (SELECT 1 FROM "agent_outbox" AS private_receipt
         WHERE private_receipt."idempotencyKey" IN ('reviewed-fill-terminal-only:' || turn."id",
           'reviewed-fill-terminal-only-recovery:' || turn."id"))
         AND (turn."leaseExpiresAt" IS NULL OR turn."leaseExpiresAt"<=$1)
         AND (turn."source"<>'automation' OR turn."executionMode"='canonical_task_graph')
         AND ($2::timestamp(3) IS NULL OR (turn."updatedAt",turn."id")>($2::timestamp(3),$3::text))
         AND (turn."updatedAt",turn."id")<=($4::timestamp(3),$5::text)
       ORDER BY turn."updatedAt",turn."id" LIMIT 1 FOR UPDATE OF turn,session SKIP LOCKED
     ), ordinary AS (
       UPDATE "agent_turns" AS turn SET "status"='queued',"leaseOwnerId"=NULL,"leaseExpiresAt"=NULL,
         "leaseStartedAt"=NULL,"leaseVersion"=turn."leaseVersion"+1,"revision"=turn."revision"+1,
         "completedAt"=NULL,"updatedAt"=$1 FROM stale
       WHERE turn."id"=stale."id" AND stale."hasReviewedGenerationCandidate"=FALSE
         AND turn."userId"=stale."userId" AND turn."rootTaskId" IS NOT DISTINCT FROM stale."rootTaskId"
         AND turn."leaseOwnerId" IS NOT DISTINCT FROM stale."leaseOwnerId"
         AND turn."leaseStartedAt" IS NOT DISTINCT FROM stale."leaseStartedAt"
         AND turn."leaseExpiresAt" IS NOT DISTINCT FROM stale."leaseExpiresAt"
         AND turn."leaseVersion"=stale."leaseVersion" AND turn."revision"=stale."revision"
         AND (turn."source"<>'automation' OR turn."executionMode"='canonical_task_graph')
         AND EXISTS (SELECT 1 FROM "agent_sessions" AS session WHERE session."id"=turn."sessionId" AND ${RUNNABLE_SESSION})
       RETURNING turn."id",turn."sessionId",turn."leaseVersion" AS "queuedLeaseVersion",turn."revision" AS "queuedRevision"
     )
     SELECT stale.*,ordinary."id" AS "ordinaryTurnId",ordinary."sessionId" AS "ordinarySessionId",
       ordinary."queuedLeaseVersion",ordinary."queuedRevision" FROM stale LEFT JOIN ordinary ON ordinary."id"=stale."id"`,
    [now, window.after?.updatedAt ?? null, window.after?.turnId ?? null, window.through.updatedAt, window.through.turnId],
  )
  const row = result.rows[0]
  if (!row) return null
  const tuple = { updatedAt: row.scanUpdatedAt, turnId: row.id }
  if (typeof row.hasReviewedGenerationCandidate !== "boolean") throw new Error("recovery_scan_candidate_invalid")
  if (row.hasReviewedGenerationCandidate) {
    const reclaimed = await reclaimReviewedCandidateWithReceipt(client, row, now)
    return { tuple, reclaimed: reclaimed ? [reclaimed] : [] }
  }
  if (row.ordinaryTurnId !== row.id || row.ordinarySessionId !== row.sessionId
    || row.queuedLeaseVersion !== row.leaseVersion + 1 || row.queuedRevision !== row.revision + 1) {
    throw new Error("recovery_scan_ordinary_cas_unavailable")
  }
  return { tuple, reclaimed: [{ turnId: row.id, sessionId: row.sessionId, previousLeaseVersion: row.leaseVersion }] }
}

async function readGlobalHighWater(client: pg.PoolClient): Promise<RecoveryScanTuple | null> {
  const result = await client.query<{ updatedAt: string; turnId: string }>(`SELECT to_char(turn."updatedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS "updatedAt",turn."id" AS "turnId"
    FROM "agent_turns" AS turn ORDER BY turn."updatedAt" DESC,turn."id" DESC LIMIT 1`)
  const row = result.rows[0]
  return row ? { updatedAt: row.updatedAt, turnId: row.turnId } : null
}

function readLaneState(rows: readonly StoredLane[]): LaneState[] {
  const next = rows[0]?.nextLane
  if (!Number.isInteger(next) || next! < 0 || next! >= RECOVERY_SCAN_LANES.length
    || rows.some(row => row.nextLane !== next)) throw new Error("recovery_scan_scheduler_state_invalid")
  const byName = new Map(rows.map(row => [row.lane, row]))
  if (byName.size !== RECOVERY_SCAN_LANES.length) throw new Error("recovery_scan_lane_state_invalid")
  return RECOVERY_SCAN_LANES.map(lane => {
    const row = byName.get(lane)
    if (!row) throw new Error("recovery_scan_lane_state_missing")
    const cursor = tupleFrom(row.cursorUpdatedAt, row.cursorTurnId), through = tupleFrom(row.throughUpdatedAt, row.throughTurnId)
    if (cursor && (!through || compareTuple(cursor, through) > 0)) throw new Error("recovery_scan_cursor_invalid")
    return { lane, cursor, through, exhausted: false }
  })
}

function tupleFrom(updatedAt: string | null, turnId: string | null): RecoveryScanTuple | null {
  if (updatedAt === null && turnId === null) return null
  if (!updatedAt || !turnId || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}$/.test(updatedAt)) throw new Error("recovery_scan_tuple_invalid")
  return { updatedAt, turnId }
}
function compareTuple(a: RecoveryScanTuple, b: RecoveryScanTuple): number {
  return a.updatedAt.localeCompare(b.updatedAt) || a.turnId.localeCompare(b.turnId)
}
async function withScannerRole<T>(client: pg.PoolClient, principal: string, action: () => Promise<T>): Promise<T> {
  await client.query("SET LOCAL ROLE applymate_recovery_scanner")
  const identifier = `"${principal.replaceAll('"', '""')}"`
  try { return await action() } finally { await client.query(`SET LOCAL ROLE ${identifier}`) }
}
