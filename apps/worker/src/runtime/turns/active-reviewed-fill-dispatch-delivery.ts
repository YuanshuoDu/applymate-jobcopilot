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
export type ActiveReviewedFillDispatchNomination = Readonly<{ userId: string; sessionId: string; turnId: string; dispatchId: string }>
type DeliveryInput = Readonly<{
  pool: LeasePool; queue: TurnDispatchQueue
  candidate: ActiveReviewedFillDispatchCandidate | ActiveReviewedFillDispatchNomination
  payload?: TurnJobPayload; reserved: boolean; markGenericAddFailure: () => Promise<void>
}>
export type ActiveReviewedFillDispatchResult = "skipped" | "published" | "poisoned" | "use-generic"

/** Publishes under the opt-in source→Session→Turn→outbox fence; the job payload still grants no authority. */
export async function dispatchWithActiveReviewedFillFence(input: DeliveryInput): Promise<ActiveReviewedFillDispatchResult> {
  const nomination = isNomination(input.candidate) ? input.candidate : null
  const ordinary = nomination ? null : input.candidate as ActiveReviewedFillDispatchCandidate
  if (nomination ? !input.reserved : hasReservedTurnDispatchOwner(ordinary!.payload) !== input.reserved) return "skipped"
  let payload = nomination ? null : parseTurnJobPayload(input.payload)
  let candidate = ordinary
  if (!nomination && (!payload || !isDeepStrictEqual(payload, input.payload)
    || !isDeepStrictEqual(candidate!.payload, payload))) {
    return input.reserved ? "skipped" : "use-generic"
  }
  let queueAddStarted = false, queueAddFailed = false, queueAddFailure: unknown
  try {
    return await withTransaction(input.pool, async client => {
      const owner = nomination ? { userId: nomination.userId } : await readOwnerHint(client, payload!)
      if (!owner) return input.reserved ? "skipped" : "use-generic"
      await acquireSourceMaterialFence(client, [owner.userId])
      await client.query("SELECT set_config('app.user_id',$1,true)", [owner.userId])
      const session = await client.query<Row>(`SELECT session."id",session."userId" FROM "agent_sessions" AS session
        WHERE session."id"=$1 AND session."userId"=$2 AND ${RUNNABLE_SESSION} FOR UPDATE`,
      [nomination?.sessionId ?? payload!.sessionId, owner.userId])
      if (session.rows.length !== 1 || session.rows[0]?.id !== (nomination?.sessionId ?? payload!.sessionId)
        || session.rows[0]?.userId !== owner.userId) return "skipped"
      const sessionId = nomination?.sessionId ?? payload!.sessionId
      const turnId = nomination?.turnId ?? payload!.turnId
      const turns = await client.query<Row>(`SELECT "id","sessionId","userId","rootTaskId","source","executionMode","status",
        "leaseOwnerId","leaseStartedAt","leaseExpiresAt","leaseVersion","revision","completedAt"
        FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3 FOR UPDATE`, [turnId, sessionId, owner.userId])
      const turn = turns.rows[0]
      const dispatches = await client.query<Row>(`SELECT "id","topic","aggregateId","idempotencyKey","payload","attemptCount","publishedAt","lastError"
        FROM "agent_outbox" WHERE "id"=$1${nomination ? ' AND "aggregateId"=$2 AND "topic"=$3 AND "publishedAt" IS NULL LIMIT 2' : ""} FOR UPDATE`,
      nomination ? [nomination.dispatchId, sessionId, TURN_DISPATCH_TOPIC] : [candidate!.id])
      const dispatch = dispatches.rows[0]
      if (nomination) {
        payload = parseTurnJobPayload(dispatch?.payload)
        if (dispatches.rows.length !== 1 || !dispatch || dispatch.id !== nomination.dispatchId
          || !payload || payload.turnId !== nomination.turnId || payload.sessionId !== nomination.sessionId
          || !hasReservedTurnDispatchOwner(payload)) return "skipped"
        candidate = {
          id: dispatch.id as string, aggregateId: dispatch.aggregateId as string, topic: dispatch.topic as string,
          idempotencyKey: dispatch.idempotencyKey as string, payload: dispatch.payload, attemptCount: dispatch.attemptCount as number,
          publishedAt: null, lastError: dispatch.lastError as string | null,
        }
      } else if (!storedRowMatches(dispatches.rows, dispatch, candidate!, payload!)) return "skipped"
      if (turns.rows.length !== 1 || !turn || turn.id !== turnId
        || turn.sessionId !== sessionId || turn.userId !== owner.userId) {
        if (input.reserved) return "skipped"
        await quarantine(client, candidate!.id)
        return "poisoned"
      }

      if (input.reserved) {
        const reclaim = await readActiveReviewedFillReclaimReceipt(client, {
          userId: owner.userId, sessionId, turnId,
        })
        if (!reclaim || payload!.ownerId !== activeReviewedFillRecoveryOwner(reclaim.outboxId)) return "skipped"
        const link = await readActiveReviewedFillDispatchLinkForClaim(client, reclaim)
        if (!link || !matchesPrivateDispatch(dispatch!, candidate!, payload!, link)
          || !matchesQueuedTurn(turn, link)) return "skipped"
      } else {
        if (await hasActiveReviewedFillSubmitGenerationCapture(client, {
          userId: owner.userId, sessionId, turnId,
        })) return "skipped"
        if (turn.source === "automation" && turn.executionMode !== "canonical_task_graph") return "skipped"
      }

      queueAddStarted = true
      try {
        await input.queue.add("turn", payload!, { jobId: turnJobId(payload!.turnId, candidate!.attemptCount), attempts: 5 })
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
      [candidate!.id, TURN_DISPATCH_TOPIC, payload!.sessionId, turnDispatchKey(payload!.turnId),
        JSON.stringify(payload), candidate!.attemptCount, input.reserved ? null : candidate!.lastError])
      if (ack.rowCount !== 1 || ack.rows.length !== 1 || ack.rows[0]?.id !== candidate!.id
        || ack.rows[0]?.attemptCount !== candidate!.attemptCount + 1 || ack.rows[0]?.publishedAt == null) {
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

function isNomination(value: ActiveReviewedFillDispatchCandidate | ActiveReviewedFillDispatchNomination): value is ActiveReviewedFillDispatchNomination {
  return "dispatchId" in value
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
