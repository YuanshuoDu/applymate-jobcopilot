import { randomUUID } from "node:crypto"
import { acquireSourceMaterialFence } from "../../db/source-material-fence.js"

import type { LeasePool, TurnJobPayload } from "./lease.js"
import { RUNNABLE_SESSION } from "../session-gate.js"
import { beginReviewedFillRecoveryFence, rearmReviewedFillRecoveryDispatch } from "./recovery-scanner-reviewed-fill.js"
import { readActiveReviewedFillReclaimReceipt } from "./active-reviewed-fill-reclaim-receipt.js"
import { hasVerifiedActiveReviewedFillSubmission, listActiveReviewedFillDispatchNominations } from "./active-reviewed-fill-dispatch-recovery.js"
import {
  armActiveReviewedFillDispatchLink,
  type ActiveReviewedFillDispatchLink,
} from "./active-reviewed-fill-dispatch-link.js"
import {
  TURN_DISPATCH_TOPIC,
  ACTIVE_REVIEWED_FILL_RESERVED_ORIGIN,
  turnDispatchKey,
  turnJobId,
  withTransaction,
  type TurnDispatchQueue,
} from "./recovery-scanner-common.js"

type QueuedTurnRow = {
  id: string
  sessionId: string
  dispatchId: string | null
  dispatchAttemptCount: number | null
  dispatchPublishedAt: string | null
  turnLeaseVersion: number
  turnRevision: number
}

export type PreparedActiveReviewedFillDispatch = Readonly<{
  link: ActiveReviewedFillDispatchLink
  payload: TurnJobPayload
  jobId: string
}>

/** Prepare one exact private generation for a future guarded delivery caller; this is intentionally unwired. */
export async function prepareActiveReviewedFillDispatch(
  pool: LeasePool,
  scope: Readonly<{ sessionId: string; turnId: string }>,
): Promise<PreparedActiveReviewedFillDispatch | null> {
  if (!validScopeId(scope.sessionId) || !validScopeId(scope.turnId)) return null
  return withTransaction(pool, async client => {
    const owner = await client.query<{ id: string; sessionId: string; userId: string }>(
      `SELECT turn."id",turn."sessionId",turn."userId" FROM "agent_turns" AS turn
       JOIN "agent_sessions" AS session ON session."id"=turn."sessionId" AND session."userId"=turn."userId"
       WHERE turn."id"=$1 AND turn."sessionId"=$2 LIMIT 2`, [scope.turnId, scope.sessionId],
    )
    if (owner.rows.length !== 1 || owner.rows[0]?.id !== scope.turnId || owner.rows[0]?.sessionId !== scope.sessionId
      || !validScopeId(owner.rows[0]?.userId)) return null

    const userId = owner.rows[0].userId
    await client.query("SELECT set_config('app.user_id',$1,true)", [userId])
    await acquireSourceMaterialFence(client, [userId])
    const reclaim = await readActiveReviewedFillReclaimReceipt(client, {
      userId, sessionId: scope.sessionId, turnId: scope.turnId,
    })
    if (!reclaim || !await hasVerifiedActiveReviewedFillSubmission(client, reclaim.receipt)) return null

    const link = await armActiveReviewedFillDispatchLink(client, reclaim)
    if (!link) return null
    if (link.userId !== userId || link.sessionId !== scope.sessionId || link.turnId !== scope.turnId) {
      throw new Error("active_reviewed_fill_dispatch_link_scope_mismatch")
    }
    const payload: TurnJobPayload = { turnId: link.turnId, sessionId: link.sessionId, ownerId: link.dispatchOwnerId }
    return Object.freeze({ link, payload: Object.freeze(payload), jobId: turnJobId(link.turnId, link.dispatchGeneration) })
  })
}

/** Resume exact queued active candidates after process restart; no generic dispatch path is used. */
export async function stageActiveReviewedFillDispatches(pool: LeasePool, limit: number): Promise<number> {
  const nominations = await listActiveReviewedFillDispatchNominations(pool, limit)
  let staged = 0
  for (const nomination of nominations) {
    try {
      if (await prepareActiveReviewedFillDispatch(pool, nomination)) staged += 1
    } catch {
      // One unavailable private candidate must not stop unrelated queue recovery.
    }
  }
  return staged
}

function validScopeId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value === value.trim() && value.length <= 512
    && !/[\u0000-\u001f\u007f]/.test(value)
}

// BullMQ reports jobs stored in a globally paused queue's `paused` list as `waiting`.
const LIVE_JOB_STATES = new Set(["active", "delayed", "prioritized", "waiting", "waiting-children"])

function publishedGeneration(attemptCount: number): number {
  return Math.max(0, attemptCount - 1)
}

/** Rebuild missing intents and re-arm published intents only after queue loss is verified. */
export async function ensureQueuedTurnDispatches(
  pool: LeasePool,
  queue: TurnDispatchQueue,
  ownerId: string,
  limit: number,
): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("Recovery limit must be positive")
  const rows = await withTransaction(pool, async client => (await client.query<QueuedTurnRow>(
    `SELECT turn."id", turn."sessionId", turn."leaseVersion" AS "turnLeaseVersion", turn."revision" AS "turnRevision",
            dispatch."id" AS "dispatchId",
            dispatch."attemptCount" AS "dispatchAttemptCount",
            dispatch."publishedAt"::text AS "dispatchPublishedAt"
     FROM "agent_turns" AS turn
     JOIN "agent_sessions" AS session
       ON session."id" = turn."sessionId"
      AND ${RUNNABLE_SESSION}
     LEFT JOIN "agent_outbox" AS dispatch
       ON dispatch."topic" = $1
      AND dispatch."aggregateId" = turn."sessionId"
      AND dispatch."idempotencyKey" = 'turn-dispatch:' || turn."id"
     WHERE turn."status" = 'queued' AND turn."leaseOwnerId" IS NULL
       AND (turn."source" <> 'automation' OR turn."executionMode" = 'canonical_task_graph')
       AND NOT (${ACTIVE_REVIEWED_FILL_RESERVED_ORIGIN})
       AND (dispatch."id" IS NULL OR dispatch."publishedAt" IS NOT NULL)
     ORDER BY turn."createdAt" ASC, turn."id" ASC
     LIMIT $2 FOR UPDATE OF turn, session SKIP LOCKED`,
    [TURN_DISPATCH_TOPIC, limit],
  )).rows)

  let repaired = 0
  for (const row of rows) {
    const payload: TurnJobPayload = { turnId: row.id, sessionId: row.sessionId, ownerId }
    if (!row.dispatchId) {
      repaired += await insertMissingDispatch(pool, row, payload)
      continue
    }
    if (!queue.getJobState || row.dispatchPublishedAt === null) continue

    const attemptCount = Number(row.dispatchAttemptCount ?? 0)
    const generation = publishedGeneration(attemptCount)
    const state = await queue.getJobState(turnJobId(row.id, generation))
    if (LIVE_JOB_STATES.has(state)) continue
    repaired += await rearmMissingPublishedDispatch(pool, row, payload, attemptCount)
  }
  return repaired
}

async function insertMissingDispatch(pool: LeasePool, row: QueuedTurnRow, payload: TurnJobPayload): Promise<number> {
  return withTransaction(pool, async client => {
    const result = await client.query(
      `INSERT INTO "agent_outbox" ("id", "topic", "aggregateId", "idempotencyKey", "payload")
       SELECT $1, $2, $3, $4, $5::jsonb
       WHERE EXISTS (
         SELECT turn."id" FROM "agent_turns" AS turn
         JOIN "agent_sessions" AS session ON session."id" = turn."sessionId"
         WHERE turn."id" = $6 AND turn."sessionId" = $3
           AND turn."leaseVersion" = $7 AND turn."revision" = $8
           AND turn."status" = 'queued' AND turn."leaseOwnerId" IS NULL
           AND (turn."source" <> 'automation' OR turn."executionMode" = 'canonical_task_graph')
           AND NOT (${ACTIVE_REVIEWED_FILL_RESERVED_ORIGIN})
           AND ${RUNNABLE_SESSION}
       )
       AND NOT EXISTS (SELECT 1 FROM "agent_outbox" AS private_receipt WHERE
         private_receipt."idempotencyKey" IN ('reviewed-fill-terminal-only:' || $6,
           'reviewed-fill-terminal-only-recovery:' || $6))
       ON CONFLICT ("idempotencyKey") DO NOTHING`,
      [randomUUID(), TURN_DISPATCH_TOPIC, payload.sessionId, turnDispatchKey(row.id), JSON.stringify(payload), row.id,
        row.turnLeaseVersion, row.turnRevision],
    )
    return result.rowCount ?? 0
  })
}

async function rearmMissingPublishedDispatch(
  pool: LeasePool,
  row: QueuedTurnRow,
  payload: TurnJobPayload,
  attemptCount: number,
): Promise<number> {
  if (!row.dispatchId || !row.dispatchPublishedAt) return 0
  return withTransaction(pool, async client => {
    const privateReceipt = await beginReviewedFillRecoveryFence(client, payload)
    if (privateReceipt === null) return 0
    const eligibleTurn = await client.query<{ id: string }>(
      `SELECT turn."id" FROM "agent_turns" AS turn
       JOIN "agent_sessions" AS session ON session."id" = turn."sessionId"
       WHERE turn."id" = $1 AND turn."sessionId" = $2
         AND turn."status" = 'queued' AND turn."leaseOwnerId" IS NULL
         AND turn."leaseVersion" = $3 AND turn."revision" = $4
         AND (turn."source" <> 'automation' OR turn."executionMode" = 'canonical_task_graph')
         AND ${RUNNABLE_SESSION}
         AND NOT (${ACTIVE_REVIEWED_FILL_RESERVED_ORIGIN})
       FOR UPDATE OF session, turn`,
      [payload.turnId, payload.sessionId, row.turnLeaseVersion, row.turnRevision],
    )
    if (!eligibleTurn.rows[0]) return 0

    if (privateReceipt) {
      const publishedAt = new Date(row.dispatchPublishedAt!)
      if (!Number.isFinite(publishedAt.getTime())) return 0
      return await rearmReviewedFillRecoveryDispatch(client, privateReceipt, payload, { attemptCount, publishedAt }) ? 1 : 0
    }

    const result = await client.query(
      `UPDATE "agent_outbox" AS dispatch
       SET "payload" = $1::jsonb, "publishedAt" = NULL, "lastError" = NULL,
           "attemptCount" = dispatch."attemptCount" + 1
       WHERE dispatch."id" = $2 AND dispatch."topic" = $3
         AND dispatch."aggregateId" = $4 AND dispatch."idempotencyKey" = $5
         AND dispatch."attemptCount" = $6 AND dispatch."publishedAt" = $7::timestamptz
         AND EXISTS (
           SELECT turn."id" FROM "agent_turns" AS turn
           JOIN "agent_sessions" AS session ON session."id" = turn."sessionId"
           WHERE turn."id" = $8 AND turn."sessionId" = $4
             AND turn."status" = 'queued' AND turn."leaseOwnerId" IS NULL
             AND turn."leaseVersion" = $9 AND turn."revision" = $10
             AND (turn."source" <> 'automation' OR turn."executionMode" = 'canonical_task_graph')
             AND ${RUNNABLE_SESSION}
             AND NOT (${ACTIVE_REVIEWED_FILL_RESERVED_ORIGIN})
         )`,
      [JSON.stringify(payload), row.dispatchId, TURN_DISPATCH_TOPIC, payload.sessionId,
        turnDispatchKey(payload.turnId), attemptCount, row.dispatchPublishedAt, payload.turnId,
        row.turnLeaseVersion, row.turnRevision],
    )
    return result.rowCount ?? 0
  })
}
