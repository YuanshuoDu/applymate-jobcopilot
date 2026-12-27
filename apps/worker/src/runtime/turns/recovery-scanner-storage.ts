import { createHmac, randomUUID } from "node:crypto"
import type pg from "pg"
import type { LeasePool, TurnJobPayload } from "./lease.js"
import { OPEN_SESSION, RUNNABLE_SESSION } from "../session-gate.js"
import { reclaimExpiredScheduledGateTurns } from "./recovery-scanner-scheduled-gate.js"
import { beginReviewedFillRecoveryFence, reclaimExpiredReviewedFillTurns, rearmReviewedFillRecoveryDispatch } from "./recovery-scanner-reviewed-fill.js"
import { reclaimReviewedCandidateWithReceipt, type StaleTurnReclaimRow } from "./recovery-scanner-reclaim-candidate.js"
import { reclaimExpiredTurnsWithDurableCursor } from "./recovery-scanner-cursor-store.js"
import {
  payloadJson,
  TURN_DISPATCH_LINEAGE_ERROR,
  TURN_DISPATCH_MAX_BATCH,
  TURN_DISPATCH_TOPIC,
  ACTIVE_REVIEWED_FILL_RESERVED_ORIGIN,
  turnDispatchKey,
  withTransaction,
  type ReclaimedTurn,
} from "./recovery-scanner-common.js"

type ReclaimScanCursor = Readonly<{ updatedAt: string; turnId: string }>
const reclaimScanCursors = new WeakMap<LeasePool, ReclaimScanCursor>()
/** Reclaims stale in-progress rows and exact scheduled Gate waits. */
export async function reclaimExpiredTurns(pool: LeasePool, now: Date, limit: number): Promise<ReclaimedTurn[]> {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("Recovery limit must be positive")
  const durable = await reclaimExpiredTurnsWithDurableCursor(pool, now, limit)
  if (durable !== null) return durable
  const reviewed = await reclaimExpiredReviewedFillTurns(pool, now, limit)
  const remaining = limit - reviewed.length
  if (remaining < 1) return reviewed
  const cursor = reclaimScanCursors.get(pool)
  const ordinary = await withTransaction(pool, async (client) => {
    const scanSql = `WITH stale AS MATERIALIZED (
         SELECT turn."id", turn."sessionId", turn."userId", turn."rootTaskId", turn."source", turn."executionMode",
           turn."leaseOwnerId", turn."leaseStartedAt", turn."leaseExpiresAt", turn."leaseVersion", turn."revision",
           turn."updatedAt", to_char(turn."updatedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS "scanUpdatedAt",
           session."userId" AS "sessionUserId", session."status" AS "sessionStatus",
           EXISTS (SELECT 1 FROM "application_tasks" AS app
             JOIN "application_task_events" AS generation ON generation."taskId"=app."id"
               AND generation."type"='reviewed_fill_submit_generation_captured'
             WHERE app."fillTurnId"=turn."id" AND app."sessionId"=turn."sessionId" AND app."userId"=turn."userId")
             AS "hasReviewedGenerationCandidate"
         FROM "agent_turns" AS turn
         JOIN "agent_sessions" AS session
           ON session."id" = turn."sessionId"
          AND ${RUNNABLE_SESSION}
         WHERE turn."status" = 'in_progress'
           AND NOT EXISTS (SELECT 1 FROM "agent_outbox" AS private_receipt
             WHERE private_receipt."idempotencyKey" IN ('reviewed-fill-terminal-only:' || turn."id",
               'reviewed-fill-terminal-only-recovery:' || turn."id"))
           AND (turn."leaseExpiresAt" IS NULL OR turn."leaseExpiresAt" <= $1)
           AND (turn."source" <> 'automation' OR turn."executionMode" = 'canonical_task_graph')
           AND ($3::timestamp(3) IS NULL OR
             ($5::boolean = FALSE AND (turn."updatedAt",turn."id") > ($3::timestamp(3),$4::text)) OR
             ($5::boolean = TRUE AND (turn."updatedAt",turn."id") <= ($3::timestamp(3),$4::text)))
         ORDER BY turn."updatedAt" ASC, turn."id" ASC
         LIMIT $2 FOR UPDATE OF turn, session SKIP LOCKED
       ),
       ordinary_reclaimed AS (
         UPDATE "agent_turns" AS turn
         SET "status" = 'queued', "leaseOwnerId" = NULL, "leaseExpiresAt" = NULL,
             "leaseStartedAt" = NULL, "leaseVersion" = turn."leaseVersion" + 1,
             "revision" = turn."revision" + 1, "completedAt" = NULL, "updatedAt" = $1
         FROM stale
         WHERE turn."id" = stale."id"
           AND stale."hasReviewedGenerationCandidate" = FALSE
           AND turn."userId" = stale."userId"
           AND turn."rootTaskId" IS NOT DISTINCT FROM stale."rootTaskId"
           AND turn."leaseOwnerId" IS NOT DISTINCT FROM stale."leaseOwnerId"
           AND turn."leaseStartedAt" IS NOT DISTINCT FROM stale."leaseStartedAt"
           AND turn."leaseExpiresAt" IS NOT DISTINCT FROM stale."leaseExpiresAt"
           AND turn."leaseVersion" = stale."leaseVersion" AND turn."revision" = stale."revision"
           AND (turn."source" <> 'automation' OR turn."executionMode" = 'canonical_task_graph')
           AND EXISTS (
             SELECT 1 FROM "agent_sessions" AS session
             WHERE session."id" = turn."sessionId"
               AND ${RUNNABLE_SESSION}
           )
         RETURNING turn."id", turn."sessionId", turn."leaseVersion" AS "queuedLeaseVersion",
           turn."revision" AS "queuedRevision"
       )
       SELECT stale.*, ordinary_reclaimed."id" AS "ordinaryTurnId",
         ordinary_reclaimed."sessionId" AS "ordinarySessionId", ordinary_reclaimed."queuedLeaseVersion",
         ordinary_reclaimed."queuedRevision"
       FROM stale LEFT JOIN ordinary_reclaimed ON ordinary_reclaimed."id" = stale."id"
       ORDER BY stale."updatedAt" ASC, stale."id" ASC`
    const params = (scanLimit: number, wrap: boolean) => [now, scanLimit, cursor?.updatedAt ?? null, cursor?.turnId ?? null, wrap]
    const first = await client.query<StaleTurnReclaimRow & { scanUpdatedAt: string }>(scanSql, params(remaining, false))
    const rows = [...first.rows]
    if (cursor && rows.length < remaining) {
      const wrapped = await client.query<StaleTurnReclaimRow & { scanUpdatedAt: string }>(scanSql, params(remaining - rows.length, true))
      rows.push(...wrapped.rows)
    }
    const reclaimed: ReclaimedTurn[] = []
    for (const row of rows) {
      if (typeof row.hasReviewedGenerationCandidate !== "boolean") throw new Error("recovery_scan_candidate_invalid")
      if (row.hasReviewedGenerationCandidate) {
        const candidate = await reclaimReviewedCandidateWithReceipt(client, row, now)
        if (candidate) reclaimed.push(candidate)
      } else {
        if (row.ordinaryTurnId !== row.id || row.ordinarySessionId !== row.sessionId
          || row.queuedLeaseVersion !== row.leaseVersion + 1 || row.queuedRevision !== row.revision + 1) {
          throw new Error("recovery_scan_ordinary_cas_unavailable")
        }
        reclaimed.push({ turnId: row.id, sessionId: row.sessionId, previousLeaseVersion: row.leaseVersion })
      }
    }
    const scheduled = await reclaimExpiredScheduledGateTurns(client, now, remaining - reclaimed.length)
    const last = rows.at(-1)
    if (last && typeof last.scanUpdatedAt !== "string") throw new Error("recovery_scan_cursor_invalid")
    return { reclaimed: [...reclaimed, ...scheduled], cursor: last ? { updatedAt: last.scanUpdatedAt, turnId: last.id } : null }
  })
  // Publish only after COMMIT; concurrent snapshots cannot rewind a newer cursor.
  if (reclaimScanCursors.get(pool) === cursor) {
    if (ordinary.cursor) reclaimScanCursors.set(pool, ordinary.cursor)
    else reclaimScanCursors.delete(pool)
  }
  return [...reviewed, ...ordinary.reclaimed]
}

export async function persistTurnDispatch(pool: LeasePool, payload: TurnJobPayload, resetPublished = false): Promise<void> {
  await withTransaction(pool, (client) => persistTurnDispatchInTransaction(client, payload, resetPublished))
}
/** Writes one canonical dispatch intent inside an already-open transaction. */
export async function persistTurnDispatchInTransaction(
  client: Pick<pg.PoolClient, "query">,
  payload: TurnJobPayload,
  resetPublished = false,
  requireRunnableSession = resetPublished,
): Promise<void> {
  const reviewedFill = resetPublished ? await beginReviewedFillRecoveryFence(client, payload) : undefined
  if (reviewedFill === null) throw new Error("reviewed_fill_recovery_proof_unavailable")
  // Dispatch and claim serialize in agent_sessions -> agent_turns order.
  if (requireRunnableSession) {
    const session = await client.query<{ id: string }>(
      `SELECT session."id" FROM "agent_sessions" AS session
       WHERE session."id" = $1
         AND ${RUNNABLE_SESSION}
       FOR UPDATE`,
      [payload.sessionId],
    )
    if (!session.rows[0]) return
  } else {
    await client.query(
      `SELECT session."id" FROM "agent_sessions" AS session
       WHERE session."id" = $1
       FOR UPDATE`,
      [payload.sessionId],
    )
  }
  const lineage = await client.query<{ id: string }>(
    `SELECT turn."id"
     FROM "agent_turns" AS turn
     JOIN "agent_sessions" AS session
       ON session."id" = turn."sessionId"
      AND session."userId" = turn."userId"
     WHERE turn."id" = $1 AND turn."sessionId" = $2
     FOR UPDATE OF turn, session`,
    [payload.turnId, payload.sessionId],
  )
  if (!lineage.rows[0]) throw new Error(TURN_DISPATCH_LINEAGE_ERROR)
  if (resetPublished) {
    const reserved = await client.query<{ id: string }>(`SELECT turn."id" FROM "agent_turns" AS turn
      WHERE turn."id"=$1 AND turn."sessionId"=$2 AND (${ACTIVE_REVIEWED_FILL_RESERVED_ORIGIN}) LIMIT 1`,
    [payload.turnId, payload.sessionId])
    if (reserved.rows.length !== 0) return
  }
  if (reviewedFill) {
    if (!await rearmReviewedFillRecoveryDispatch(client, reviewedFill, payload)) throw new Error("reviewed_fill_recovery_rearm_unavailable")
    return
  }
  const idempotencyKey = turnDispatchKey(payload.turnId)
  const conflictClause = resetPublished
    ? `ON CONFLICT ("idempotencyKey") DO UPDATE SET "payload" = EXCLUDED."payload", "publishedAt" = NULL, "lastError" = NULL, "attemptCount" = "agent_outbox"."attemptCount" + 1
       WHERE "agent_outbox"."topic" = EXCLUDED."topic"
         AND "agent_outbox"."aggregateId" = EXCLUDED."aggregateId"`
    : `ON CONFLICT ("idempotencyKey") DO NOTHING`
  const written = await client.query(
    `INSERT INTO "agent_outbox" ("id", "topic", "aggregateId", "idempotencyKey", "payload")
     VALUES ($1, $2, $3, $4, $5::jsonb)
     ${conflictClause}`,
    [randomUUID(), TURN_DISPATCH_TOPIC, payload.sessionId, idempotencyKey, payloadJson(payload)],
  )
  if (resetPublished && written.rowCount !== 1) {
    const conflict = await client.query<{ aggregateId: string; topic: string }>(
      `SELECT "aggregateId", "topic" FROM "agent_outbox"
       WHERE "idempotencyKey" = $1 FOR UPDATE`,
      [idempotencyKey],
    )
    if (conflict.rows[0]?.topic !== TURN_DISPATCH_TOPIC || conflict.rows[0]?.aggregateId !== payload.sessionId) throw new Error(TURN_DISPATCH_LINEAGE_ERROR)
  }
}
/** Adds a wakeup-owned dispatch generation without opening a second transaction. */
export async function persistWakeupTurnDispatchInTransaction(
  client: Pick<pg.PoolClient, "query">,
  turnId: string,
  sessionId: string,
  eventId: string,
): Promise<boolean> {
  try {
    await persistTurnDispatchInTransaction(client, { turnId, sessionId, ownerId: `wakeup:${eventId}` }, true, false)
    return true
  } catch (error) {
    if (error instanceof Error && error.message === TURN_DISPATCH_LINEAGE_ERROR) return false
    throw error
  }
}
/** Rewrites pre-P4-39 dispatch rows to their canonical session aggregate. */
export async function repairLegacyTurnDispatchAggregates(pool: LeasePool, limit = TURN_DISPATCH_MAX_BATCH): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("Turn dispatch repair limit must be positive")
  return withTransaction(pool, async (client) => {
    const result = await client.query(
      `WITH candidates AS (
         SELECT dispatch."id" AS "dispatchId", turn."id" AS "turnId", session."id" AS "sessionId"
         FROM "agent_sessions" AS session
         JOIN "agent_turns" AS turn
           ON turn."sessionId" = session."id"
          AND turn."userId" = session."userId"
         JOIN "agent_outbox" AS dispatch
           ON dispatch."aggregateId" = turn."id"
          AND dispatch."aggregateId" <> session."id"
          AND dispatch."topic" = $1
          AND dispatch."idempotencyKey" = 'turn-dispatch:' || turn."id"
          AND dispatch."payload"->>'turnId' = turn."id"
          AND dispatch."payload"->>'sessionId' = session."id"
         WHERE ${OPEN_SESSION}
         ORDER BY dispatch."createdAt" ASC, dispatch."id" ASC
         LIMIT $2 FOR UPDATE OF session, turn, dispatch SKIP LOCKED
       )
       UPDATE "agent_outbox" AS dispatch
       SET "aggregateId" = candidates."sessionId"
       FROM candidates
       WHERE dispatch."id" = candidates."dispatchId"
         AND dispatch."topic" = $1
         AND dispatch."aggregateId" = candidates."turnId"
         AND dispatch."aggregateId" <> candidates."sessionId"
         AND dispatch."idempotencyKey" = 'turn-dispatch:' || candidates."turnId"
         AND dispatch."payload"->>'turnId' = candidates."turnId"
         AND dispatch."payload"->>'sessionId' = candidates."sessionId"
       RETURNING dispatch."id"`,
      [TURN_DISPATCH_TOPIC, limit],
    )
    return result.rowCount ?? result.rows.length
  })
}
