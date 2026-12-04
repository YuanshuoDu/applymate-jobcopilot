import { isDeepStrictEqual } from "node:util"
import type { PoolClient } from "pg"
import { activeReviewedFillReclaimKeyPrefix, type TurnJobPayload } from "./lease.js"
import { readActiveReviewedFillReclaimReceipt } from "./active-reviewed-fill-reclaim-receipt.js"
import { activeReviewedFillRecoveryOwner, isActiveReviewedFillRecoveryOwner, readActiveReviewedFillDispatchLinkForClaim } from "./active-reviewed-fill-dispatch-link.js"
import { turnDispatchKey } from "./recovery-scanner-common.js"

export type ActiveDeliveryRow = Readonly<{ id: string; aggregateId: string; idempotencyKey: string; payload: unknown;
  attemptCount: number; lastError: string | null; publishedAt: Date | null }>
export type ActiveDeliveryTurn = Readonly<{ id: string; sessionId: string; userId: string; rootTaskId: string | null;
  status: string; source: string; executionMode: string | null; leaseOwnerId: string | null; leaseStartedAt: Date | null;
  leaseExpiresAt: Date | null; leaseVersion: number; revision: number; completedAt: Date | null; error: unknown }>

/** Fail closed on an unknown Session; caller already holds its Session lock. */
export async function hasActiveReviewedFillOrigin(client: PoolClient, sessionId: string, turnId: string,
  dispatch?: Readonly<{ id: string; idempotencyKey: string }>): Promise<boolean> {
  const session = await client.query<{ userId: string }>(`SELECT "userId" FROM "agent_sessions" WHERE "id"=$1 LIMIT 2`, [sessionId])
  const userId = session.rows[0]?.userId
  if (session.rows.length !== 1 || typeof userId !== "string" || userId.length === 0) throw new Error("active_reviewed_fill_origin_unavailable")
  await client.query("SELECT set_config('app.user_id',$1,true)", [userId])
  const result = await client.query<{ active: boolean }>(`SELECT (
    EXISTS (SELECT 1 FROM "agent_outbox" WHERE left("idempotencyKey",length($3))=$3 AND ($2<>'' OR "aggregateId"=$1))
    OR EXISTS (SELECT 1 FROM "application_tasks" AS app JOIN "application_task_events" AS event
      ON event."taskId"=app."id" AND event."type"='reviewed_fill_submit_generation_captured'
      WHERE ($2='' OR app."fillTurnId"=$2) AND app."sessionId"=$1 AND app."userId"=$4)
    OR EXISTS (SELECT 1 FROM "agent_outbox" AS link WHERE (link."topic"='agent.reviewed-fill.active-dispatch-link.v1'
      OR left(link."idempotencyKey",length('active-reviewed-fill-dispatch-link:v1:'))='active-reviewed-fill-dispatch-link:v1:') AND link."aggregateId"=$1
      AND (link."payload"->>'dispatchId'=$5 OR link."payload"->>'dispatchKey'=$6))
    ) AS active`, [sessionId, turnId, turnId ? activeReviewedFillReclaimKeyPrefix(turnId) : "active-reviewed-fill-reclaim:v1:", userId, dispatch?.id ?? null, dispatch?.idempotencyKey ?? null])
  if (result.rows.length !== 1 || typeof result.rows[0]?.active !== "boolean") throw new Error("active_reviewed_fill_origin_unavailable")
  return result.rows[0].active
}

/** Caller holds the owner Session, exact pending dispatch and its Turn locks, in that order. */
export async function classifyActiveReviewedFillDispatch(client: PoolClient, input: {
  row: ActiveDeliveryRow; payload: TurnJobPayload; turn: ActiveDeliveryTurn; enabled: boolean
}): Promise<"ordinary" | "private" | "blocked"> {
  const { row, payload, turn, enabled } = input
  if (turn.id !== payload.turnId || turn.sessionId !== payload.sessionId || row.aggregateId !== turn.sessionId) return "blocked"
  await client.query("SELECT set_config('app.user_id',$1,true)", [turn.userId])
  const markers = await client.query<{ reclaim: boolean; captured: boolean; linked: boolean }>(`SELECT
    EXISTS (SELECT 1 FROM "agent_outbox" WHERE left("idempotencyKey",length($1))=$1) AS reclaim,
    EXISTS (SELECT 1 FROM "application_tasks" AS app JOIN "application_task_events" AS event ON event."taskId"=app."id"
      AND event."type"='reviewed_fill_submit_generation_captured'
      WHERE app."fillTurnId"=$2 AND app."sessionId"=$3 AND app."userId"=$4) AS captured,
    EXISTS (SELECT 1 FROM "agent_outbox" AS link WHERE (link."topic"='agent.reviewed-fill.active-dispatch-link.v1'
      OR left(link."idempotencyKey",length('active-reviewed-fill-dispatch-link:v1:'))='active-reviewed-fill-dispatch-link:v1:') AND link."aggregateId"=$3
      AND (link."payload"->>'dispatchId'=$5 OR link."payload"->>'dispatchKey'=$6)) AS linked`,
  [activeReviewedFillReclaimKeyPrefix(turn.id), turn.id, turn.sessionId, turn.userId, row.id, row.idempotencyKey])
  const marker = markers.rows[0]
  if (markers.rows.length !== 1 || !marker || typeof marker.reclaim !== "boolean"
    || typeof marker.captured !== "boolean" || typeof marker.linked !== "boolean") return "blocked"
  const reserved = isActiveReviewedFillRecoveryOwner(payload.ownerId)
  if (!marker.reclaim && !marker.captured && !marker.linked && !reserved) return "ordinary"
  if (!enabled || !marker.reclaim || !marker.captured || !marker.linked || !reserved) return "blocked"
  const basis = await readActiveReviewedFillReclaimReceipt(client, { userId: turn.userId, sessionId: turn.sessionId, turnId: turn.id })
  if (!basis || basis.receipt.userId !== turn.userId || basis.receipt.sessionId !== turn.sessionId || basis.receipt.turnId !== turn.id) return "blocked"
  const receiptRows = await client.query<Record<string, unknown>>(`SELECT "id","topic","aggregateId","idempotencyKey","payload","publishedAt","attemptCount","lastError"
    FROM "agent_outbox" WHERE "id"=$1 AND "idempotencyKey"=$2 LIMIT 2 FOR SHARE`, [basis.outboxId, basis.idempotencyKey])
  const receiptRow = receiptRows.rows[0]
  if (receiptRows.rows.length !== 1 || receiptRow?.id !== basis.outboxId || receiptRow.topic !== "agent.reviewed-fill.active-reclaim.v1"
    || receiptRow.aggregateId !== turn.sessionId || receiptRow.idempotencyKey !== basis.idempotencyKey
    || !isDeepStrictEqual(receiptRow.payload, basis.receipt) || receiptRow.publishedAt !== null
    || receiptRow.attemptCount !== 0 || receiptRow.lastError !== null) return "blocked"
  const link = await readActiveReviewedFillDispatchLinkForClaim(client, basis)
  if (!link || turn.rootTaskId !== link.rootTaskId || turn.status !== "queued" || turn.source !== "user"
    || turn.executionMode !== "canonical_task_graph" || turn.leaseOwnerId !== null || turn.leaseStartedAt !== null
    || turn.leaseExpiresAt !== null || turn.completedAt !== null || turn.error !== null || turn.leaseVersion !== link.queuedLeaseVersion
    || turn.revision !== link.queuedRevision || row.id !== link.dispatchId || row.idempotencyKey !== turnDispatchKey(turn.id)
    || row.idempotencyKey !== link.dispatchKey || row.attemptCount !== link.dispatchGeneration
    || link.dispatchGeneration !== basis.receipt.priorDispatchAttemptCount + 1 || row.publishedAt !== null
    || row.lastError !== null || payload.ownerId !== activeReviewedFillRecoveryOwner(basis.outboxId)
    || !isDeepStrictEqual(row.payload, { turnId: turn.id, sessionId: turn.sessionId, ownerId: link.dispatchOwnerId })) return "blocked"
  return "private"
}
