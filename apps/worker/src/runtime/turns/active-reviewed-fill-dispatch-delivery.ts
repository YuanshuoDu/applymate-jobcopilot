import { isDeepStrictEqual } from "node:util"
import type { PoolClient } from "pg"
import { acquireSourceMaterialFence } from "../../db/source-material-fence.js"
import { RUNNABLE_SESSION } from "../session-gate.js"
import { hasActiveReviewedFillSubmitGenerationCapture } from "./active-reviewed-fill-dispatch-recovery.js"
import { activeReviewedFillRecoveryOwner, readActiveReviewedFillDispatchLinkForClaim } from "./active-reviewed-fill-dispatch-link.js"
import { readActiveReviewedFillReclaimReceipt } from "./active-reviewed-fill-reclaim-receipt.js"
import { parseTurnJobPayload, type LeasePool, type TurnJobPayload } from "./lease.js"
import { hasReservedTurnDispatchOwner, TURN_DISPATCH_TOPIC, turnDispatchKey, turnJobId, withTransaction, type TurnDispatchQueue } from "./recovery-scanner-common.js"

type Row = Record<string, unknown>
export type ActiveReviewedFillDispatchCandidate = Readonly<{
  id: string; aggregateId: string; topic: string; idempotencyKey: string; payload: unknown
  attemptCount: number; publishedAt: null; lastError: string | null
}>
export type ActiveReviewedFillDispatchResult = "skipped" | "published" | "poisoned" | "use-generic"

/** Publishes under the opt-in source→Session→Turn→outbox fence; the job payload still grants no authority. */
export async function dispatchWithActiveReviewedFillFence(input: Readonly<{
  pool: LeasePool; queue: TurnDispatchQueue; candidate: ActiveReviewedFillDispatchCandidate
  payload: TurnJobPayload; reserved: boolean; markGenericAddFailure: () => Promise<void>
}>): Promise<ActiveReviewedFillDispatchResult> {
  if (hasReservedTurnDispatchOwner(input.candidate.payload) !== input.reserved) return "skipped"
  const payload = parseTurnJobPayload(input.payload)
  if (!payload || !isDeepStrictEqual(payload, input.payload) || !isDeepStrictEqual(input.candidate.payload, payload)) {
    return input.reserved ? "skipped" : "use-generic"
  }
  let queueAddStarted = false, queueAddFailed = false, queueAddFailure: unknown
  try {
    return await withTransaction(input.pool, async client => {
      const owner = await readOwnerHint(client, payload)
      if (!owner) return input.reserved ? "skipped" : "use-generic"
      await acquireSourceMaterialFence(client, [owner.userId])
      await client.query("SELECT set_config('app.user_id',$1,true)", [owner.userId])
      const session = await client.query<Row>(`SELECT session."id",session."userId" FROM "agent_sessions" AS session
        WHERE session."id"=$1 AND session."userId"=$2 AND ${RUNNABLE_SESSION} FOR UPDATE`, [payload.sessionId, owner.userId])
      if (session.rows.length !== 1 || session.rows[0]?.id !== payload.sessionId || session.rows[0]?.userId !== owner.userId) return "skipped"
      const turns = await client.query<Row>(`SELECT "id","sessionId","userId","rootTaskId","source","executionMode","status",
        "leaseOwnerId","leaseStartedAt","leaseExpiresAt","leaseVersion","revision","completedAt"
        FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3 FOR UPDATE`,
      [payload.turnId, payload.sessionId, owner.userId])
      const turn = turns.rows[0]
      const dispatches = await client.query<Row>(`SELECT "id","topic","aggregateId","idempotencyKey","payload","attemptCount","publishedAt","lastError"
        FROM "agent_outbox" WHERE "id"=$1 FOR UPDATE`, [input.candidate.id])
      const dispatch = dispatches.rows[0]
      if (!storedRowMatches(dispatches.rows, dispatch, input.candidate, payload)) return "skipped"
      if (turns.rows.length !== 1 || !turn || turn.id !== payload.turnId
        || turn.sessionId !== payload.sessionId || turn.userId !== owner.userId) {
        if (input.reserved) return "skipped"
        await quarantine(client, input.candidate.id)
        return "poisoned"
      }

      if (input.reserved) {
        const reclaim = await readActiveReviewedFillReclaimReceipt(client, {
          userId: owner.userId, sessionId: payload.sessionId, turnId: payload.turnId,
        })
        if (!reclaim || payload.ownerId !== activeReviewedFillRecoveryOwner(reclaim.outboxId)) return "skipped"
        const link = await readActiveReviewedFillDispatchLinkForClaim(client, reclaim)
        if (!link || !matchesPrivateDispatch(dispatch!, input.candidate, payload, link)
          || !matchesQueuedTurn(turn, link)) return "skipped"
      } else {
        if (await hasActiveReviewedFillSubmitGenerationCapture(client, {
          userId: owner.userId, sessionId: payload.sessionId, turnId: payload.turnId,
        })) return "skipped"
        if (turn.source === "automation" && turn.executionMode !== "canonical_task_graph") return "skipped"
      }

      queueAddStarted = true
      try {
        await input.queue.add("turn", payload, { jobId: turnJobId(payload.turnId, input.candidate.attemptCount), attempts: 5 })
      } catch (error: unknown) {
        queueAddFailed = true
        queueAddFailure = error
        throw error
      }
      const ack = await client.query<Row>(`UPDATE "agent_outbox"
        SET "publishedAt"=CURRENT_TIMESTAMP,"attemptCount"="attemptCount"+1,"lastError"=NULL
        WHERE "id"=$1 AND "topic"=$2 AND "aggregateId"=$3 AND "idempotencyKey"=$4
          AND "payload"=$5::jsonb AND "attemptCount"=$6 AND "publishedAt" IS NULL
          AND "lastError" IS NOT DISTINCT FROM $7
        RETURNING "id","attemptCount","publishedAt"`,
      [input.candidate.id, TURN_DISPATCH_TOPIC, payload.sessionId, turnDispatchKey(payload.turnId),
        JSON.stringify(payload), input.candidate.attemptCount, input.reserved ? null : input.candidate.lastError])
      if (ack.rowCount !== 1 || ack.rows.length !== 1 || ack.rows[0]?.id !== input.candidate.id
        || ack.rows[0]?.attemptCount !== input.candidate.attemptCount + 1 || ack.rows[0]?.publishedAt == null) {
        throw new Error("turn_dispatch_ack_unconfirmed")
      }
      return "published"
    })
  } catch (error: unknown) {
    if (queueAddFailed) {
      if (input.reserved) throw new Error("active_reviewed_fill_dispatch_uncertain")
      await input.markGenericAddFailure()
      throw queueAddFailure ?? error
    }
    if (queueAddStarted) throw input.reserved
      ? new Error("active_reviewed_fill_dispatch_uncertain")
      : new Error("turn_dispatch_delivery_uncertain", { cause: error })
    throw error
  }
}

async function readOwnerHint(client: Pick<PoolClient, "query">, payload: TurnJobPayload): Promise<{ userId: string } | null> {
  const { rows } = await client.query<Row>(`SELECT turn."userId" FROM "agent_turns" turn
    JOIN "agent_sessions" session ON session."id"=turn."sessionId" AND session."userId"=turn."userId"
    WHERE turn."id"=$1 AND turn."sessionId"=$2 LIMIT 2`, [payload.turnId, payload.sessionId])
  return rows.length === 1 && validId(rows[0]?.userId) ? { userId: rows[0]!.userId as string } : null
}

function storedRowMatches(rows: Row[], row: Row | undefined, candidate: ActiveReviewedFillDispatchCandidate, payload: TurnJobPayload): boolean {
  return rows.length === 1 && !!row && row.id === candidate.id && row.topic === TURN_DISPATCH_TOPIC
    && row.topic === candidate.topic && row.aggregateId === payload.sessionId && row.aggregateId === candidate.aggregateId
    && row.idempotencyKey === turnDispatchKey(payload.turnId) && row.idempotencyKey === candidate.idempotencyKey
    && row.attemptCount === candidate.attemptCount && row.publishedAt == null
    && row.lastError === candidate.lastError && isDeepStrictEqual(row.payload, candidate.payload)
}

function matchesPrivateDispatch(row: Row, candidate: ActiveReviewedFillDispatchCandidate, payload: TurnJobPayload,
  link: Awaited<ReturnType<typeof readActiveReviewedFillDispatchLinkForClaim>>): boolean {
  return !!link && row.id === link.dispatchId && row.id === candidate.id && row.idempotencyKey === link.dispatchKey
    && row.aggregateId === link.sessionId && row.attemptCount === link.dispatchGeneration && row.lastError === null
    && isDeepStrictEqual(row.payload, payload) && payload.ownerId === link.dispatchOwnerId
    && link.dispatchKey === turnDispatchKey(payload.turnId)
}

function matchesQueuedTurn(turn: Row, link: NonNullable<Awaited<ReturnType<typeof readActiveReviewedFillDispatchLinkForClaim>>>): boolean {
  return turn.id === link.turnId && turn.sessionId === link.sessionId && turn.userId === link.userId
    && turn.rootTaskId === link.rootTaskId && turn.source === "user" && turn.executionMode === "canonical_task_graph"
    && turn.status === "queued" && turn.leaseOwnerId == null && turn.leaseStartedAt == null && turn.leaseExpiresAt == null
    && turn.leaseVersion === link.queuedLeaseVersion && turn.revision === link.queuedRevision && turn.completedAt == null
}

async function quarantine(client: Pick<PoolClient, "query">, id: string): Promise<void> {
  await client.query(`UPDATE "agent_outbox" SET "attemptCount"="attemptCount"+1,"lastError"='turn_dispatch_lineage_mismatch',
    "publishedAt"=CURRENT_TIMESTAMP WHERE "id"=$1 AND "publishedAt" IS NULL`, [id])
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value && value.length <= 512
    && !/[\u0000-\u001f\u007f]/.test(value)
}
