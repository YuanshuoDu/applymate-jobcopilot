import { isDeepStrictEqual } from "node:util"
import type pg from "pg"
import { acquireSourceMaterialFence } from "../../db/source-material-fence.js"
import { RUNNABLE_SESSION } from "../session-gate.js"
import { hasNoApplicationFillSubmissionWork, readApplicationFillTerminalOnlyReceipt } from "../wakeup/application-fill-terminal-only-receipt.js"
import {
  compareAndSwapApplicationFillTerminalOnlyRecovery,
  isApplicationFillTerminalOnlyRecoveryForReceipt,
  markApplicationFillTerminalOnlyRecoveryPending,
  readApplicationFillTerminalOnlyRecovery,
  rearmApplicationFillTerminalOnlyRecovery,
  rearmPublishedApplicationFillTerminalOnlyRecovery,
  type ApplicationFillTerminalOnlyRecovery,
} from "../wakeup/application-fill-terminal-only-recovery.js"
import type { ApplicationFillTerminalOnlyReceipt } from "@jobcopilot/shared"
import type { LeasePool, TurnJobPayload } from "./lease.js"
import { payloadJson, TURN_DISPATCH_TOPIC, turnDispatchKey, withTransaction, type ReclaimedTurn } from "./recovery-scanner-common.js"

type Client = Pick<pg.PoolClient, "query">
type Candidate = { turnId: string; sessionId: string; userId: string }
type TurnRow = { id: string; sessionId: string; userId: string; rootTaskId: string; status: string; source: string; executionMode: string | null
  leaseOwnerId: string | null; leaseVersion: number; revision: number; leaseStartedAt: Date | null; leaseExpiresAt: Date | null }
type DispatchRow = { id: string; topic: string; aggregateId: string; idempotencyKey: string; payload: unknown; publishedAt: Date | null; attemptCount: number; lastError: string | null }

/** A terminal-only row never falls through to the generic expired-lease scanner. */
export async function reclaimExpiredReviewedFillTurns(pool: LeasePool, now: Date, limit: number): Promise<ReclaimedTurn[]> {
  if (limit < 1) return []
  const rows = await withTransaction(pool, async client => (await client.query<Candidate>(`SELECT turn."id" AS "turnId",turn."sessionId",session."userId"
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
    ORDER BY turn."updatedAt" ASC,turn."id" ASC LIMIT $2`, [now, limit])).rows)
  const reclaimed: ReclaimedTurn[] = []
  for (const candidate of rows) {
    try {
      const result = await withTransaction(pool, client => reclaimReviewedFillCandidate(client, candidate, now))
      if (result) reclaimed.push(result)
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "reviewed_fill_recovery_companion_reclaim_conflict") throw error
    }
  }
  return reclaimed
}

export async function reclaimReviewedFillCandidate(client: Client, candidate: Candidate, now: Date): Promise<ReclaimedTurn | null> {
  const receipt = await readApplicationFillTerminalOnlyReceipt(client, candidate.turnId)
  if (!receipt || receipt.sessionId !== candidate.sessionId || receipt.userId !== candidate.userId) return null
  await client.query("SELECT set_config('app.user_id',$1,true)", [receipt.userId])
  await acquireSourceMaterialFence(client as pg.PoolClient, [receipt.userId])
  const session = await client.query(`SELECT "id" FROM "agent_sessions" AS session WHERE session."id"=$1 AND session."userId"=$2
      AND ${RUNNABLE_SESSION} FOR UPDATE SKIP LOCKED`, [receipt.sessionId, receipt.userId])
  if (session.rows.length !== 1) return null
  const turnResult = await client.query<TurnRow>(`SELECT turn."id",turn."sessionId",turn."userId",turn."rootTaskId",turn."status",turn."source",
      turn."executionMode",turn."leaseOwnerId",turn."leaseVersion",turn."revision",turn."leaseStartedAt",turn."leaseExpiresAt"
      FROM "agent_turns" AS turn WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 FOR UPDATE SKIP LOCKED`,
    [receipt.fillTurnId, receipt.sessionId, receipt.userId])
  const turn = turnResult.rows[0]
  const recovery = await readApplicationFillTerminalOnlyRecovery(client, receipt.fillTurnId)
  if (turnResult.rows.length !== 1 || !turn || !recovery || !isApplicationFillTerminalOnlyRecoveryForReceipt(recovery, receipt)
      || !claimedLeaseMatches(turn, recovery, now) || !await rootIsIdle(client, receipt, now)
      || !await fillIsStillFormFilled(client, receipt) || !await hasNoApplicationFillSubmissionWork(client, receipt)
    || await turnWasStopped(client, receipt.sessionId, receipt.fillTurnId)) return null
  const dispatchResult = await client.query<DispatchRow>(`SELECT "id","topic","aggregateId","idempotencyKey","payload","publishedAt","attemptCount","lastError"
      FROM "agent_outbox" WHERE "id"=$1 AND "topic"=$2 AND "aggregateId"=$3 AND "idempotencyKey"=$4 LIMIT 2 FOR UPDATE`,
    [receipt.dispatchId, TURN_DISPATCH_TOPIC, receipt.sessionId, turnDispatchKey(receipt.fillTurnId)])
  const dispatch = dispatchResult.rows[0]
  if (dispatchResult.rows.length !== 1 || !dispatch || dispatch.id !== receipt.dispatchId
    || !dispatchMatchesClaim(dispatch, recovery) || !dispatch.publishedAt || dispatch.lastError !== null) return null
  const pending = markApplicationFillTerminalOnlyRecoveryPending(recovery)
  if (!pending) return null
  const updated = await client.query<TurnRow>(`UPDATE "agent_turns" AS turn SET "status"='queued',"leaseOwnerId"=NULL,
      "leaseExpiresAt"=NULL,"leaseStartedAt"=NULL,"leaseVersion"="leaseVersion"+1,"revision"="revision"+1,
      "completedAt"=NULL,"updatedAt"=$8 WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3
      AND turn."rootTaskId"=$4 AND turn."status"='in_progress' AND turn."source"='user'
      AND (turn."executionMode"='canonical_task_graph' OR turn."executionMode" IS NULL)
      AND turn."leaseOwnerId"=$5 AND turn."leaseVersion"=$6 AND turn."revision"=$7 AND turn."leaseExpiresAt"<=$8
      AND NOT EXISTS (SELECT 1 FROM "agent_events" AS stopped WHERE stopped."sessionId"=$2 AND stopped."turnId"=$1 AND stopped."type"='turn.interrupted')
      AND NOT EXISTS (SELECT 1 FROM "agent_outbox" AS stop WHERE stop."idempotencyKey"='agent-task-graph-stop:' || $2 || ':' || $1)
      RETURNING turn."id","sessionId","leaseVersion"`,
  [turn.id, turn.sessionId, turn.userId, turn.rootTaskId, turn.leaseOwnerId, turn.leaseVersion, turn.revision, now])
  if (updated.rowCount !== 1 || updated.rows.length !== 1 || updated.rows[0]?.id !== turn.id) return null
  if (!await compareAndSwapApplicationFillTerminalOnlyRecovery(client, recovery, pending)) throw new Error("reviewed_fill_recovery_companion_reclaim_conflict")
  return { turnId: turn.id, sessionId: turn.sessionId, previousLeaseVersion: turn.leaseVersion }
}

/** Establish the existing source fence before the ordinary dispatcher locks Session then Turn. */
export async function beginReviewedFillRecoveryFence(client: Client, payload: TurnJobPayload): Promise<ApplicationFillTerminalOnlyReceipt | null | undefined> {
  const receipt = await readApplicationFillTerminalOnlyReceipt(client, payload.turnId)
  if (receipt === undefined) return await readApplicationFillTerminalOnlyRecovery(client, payload.turnId) === undefined ? undefined : null
  if (!receipt || receipt.sessionId !== payload.sessionId) return null
  if (await readApplicationFillTerminalOnlyRecovery(client, payload.turnId) === null) return null
  await client.query("SELECT set_config('app.user_id',$1,true)", [receipt.userId])
  await acquireSourceMaterialFence(client as pg.PoolClient, [receipt.userId])
  return receipt
}

/** Re-arm the same dispatch row and exact queued Turn after the scanner's independent expiry commit. */
export async function rearmReviewedFillRecoveryDispatch(client: Client, receipt: ApplicationFillTerminalOnlyReceipt,
  payload: TurnJobPayload, expected?: { attemptCount: number; publishedAt: Date }): Promise<boolean> {
  const turnResult = await client.query<{ status: string; leaseOwnerId: string | null; leaseVersion: number; revision: number; userId: string; rootTaskId: string }>(
    `SELECT "status","leaseOwnerId","leaseVersion","revision","userId","rootTaskId" FROM "agent_turns"
     WHERE "id"=$1 AND "sessionId"=$2 FOR UPDATE`, [receipt.fillTurnId, receipt.sessionId])
  const turn = turnResult.rows[0], recovery = await readApplicationFillTerminalOnlyRecovery(client, receipt.fillTurnId)
  if (turnResult.rows.length !== 1 || !turn || !recovery || !isApplicationFillTerminalOnlyRecoveryForReceipt(recovery, receipt)
    || turn.userId !== receipt.userId || turn.rootTaskId !== receipt.rootTaskId || turn.status !== "queued" || turn.leaseOwnerId !== null
    || !["recovery_pending", "armed"].includes(recovery.state)
    || (recovery.state === "recovery_pending" && (turn.leaseVersion !== recovery.recoveredLeaseVersion || turn.revision !== recovery.recoveredTurnRevision))
    || (recovery.state === "armed" && (turn.leaseVersion !== recovery.turnLeaseVersion || turn.revision !== recovery.turnRevision || !expected))
    || payload.turnId !== receipt.fillTurnId || payload.sessionId !== receipt.sessionId) return false
  const oldPayload = { turnId: receipt.fillTurnId, sessionId: receipt.sessionId, ownerId: recovery.dispatchOwnerId }
  const oldCount = recovery.dispatchGeneration + 1
  if ((expected && (expected.attemptCount !== oldCount || !(expected.publishedAt instanceof Date)))
    || !await hasExactPriorDispatch(client, receipt, recovery, oldPayload, oldCount, expected?.publishedAt)) return false
  const next = recovery.state === "recovery_pending"
    ? rearmApplicationFillTerminalOnlyRecovery(recovery, payload, turn.leaseVersion, turn.revision)
    : rearmPublishedApplicationFillTerminalOnlyRecovery(recovery, payload, turn.leaseVersion, turn.revision)
  if (!next) return false
  const dispatch = await client.query<{ id: string }>(`UPDATE "agent_outbox" SET "payload"=$1::jsonb,"publishedAt"=NULL,
      "lastError"=NULL,"attemptCount"="attemptCount"+1 WHERE "id"=$2 AND "topic"=$3 AND "aggregateId"=$4
      AND "idempotencyKey"=$5 AND "payload"=$6::jsonb AND "attemptCount"=$7 AND "publishedAt" IS NOT NULL AND "lastError" IS NULL
      RETURNING "id"`, [payloadJson(payload), receipt.dispatchId, TURN_DISPATCH_TOPIC, receipt.sessionId,
    turnDispatchKey(receipt.fillTurnId), payloadJson(oldPayload), oldCount])
  if (dispatch.rowCount !== 1 || dispatch.rows.length !== 1 || dispatch.rows[0]?.id !== receipt.dispatchId
    || !await compareAndSwapApplicationFillTerminalOnlyRecovery(client, recovery, next)) throw new Error("reviewed_fill_recovery_rearm_conflict")
  return true
}

async function hasExactPriorDispatch(client: Client, receipt: ApplicationFillTerminalOnlyReceipt, recovery: ApplicationFillTerminalOnlyRecovery,
  payload: TurnJobPayload, attemptCount: number, publishedAt?: Date): Promise<boolean> {
  const { rows } = await client.query<DispatchRow>(`SELECT "id","topic","aggregateId","idempotencyKey","payload","publishedAt","attemptCount","lastError"
    FROM "agent_outbox" WHERE "id"=$1 AND "topic"=$2 AND "aggregateId"=$3 AND "idempotencyKey"=$4 LIMIT 2 FOR UPDATE`,
  [receipt.dispatchId, TURN_DISPATCH_TOPIC, receipt.sessionId, turnDispatchKey(receipt.fillTurnId)])
  const row = rows[0]
  return rows.length === 1 && row?.id === receipt.dispatchId && row.topic === TURN_DISPATCH_TOPIC && row.aggregateId === receipt.sessionId
    && row.idempotencyKey === turnDispatchKey(receipt.fillTurnId) && isDeepStrictEqual(row.payload, payload)
    && row.attemptCount === attemptCount && row.publishedAt instanceof Date && row.lastError === null
    && (!publishedAt || row.publishedAt.getTime() === publishedAt.getTime())
    && recovery.dispatchId === row.id
}

async function rootIsIdle(client: Client, receipt: ApplicationFillTerminalOnlyReceipt, now: Date): Promise<boolean> {
  const { rows } = await client.query<{ id: string; status: string; attemptCount: number; leaseOwner: string | null; leaseExpiresAt: Date | null;
    interruptRequestedAt: Date | null; closedAt: Date | null; nextAttemptAt: Date | null; failureReason: string | null }>(
    `SELECT "id","status","attemptCount","leaseOwner","leaseExpiresAt","interruptRequestedAt","closedAt","nextAttemptAt","failureReason"
      FROM "sub_agent_tasks" WHERE "id"=$1 AND "rootTaskId"=$1 AND "sessionId"=$2 AND "turnId"=$3
        AND "parentTaskId" IS NULL AND "role"='orchestrator' AND "taskType"='root' AND "depth"=0 FOR UPDATE`,
    [receipt.rootTaskId, receipt.sessionId, receipt.fillTurnId])
  const row = rows[0]
  return rows.length === 1 && row?.id === receipt.rootTaskId && row.attemptCount === 1 && row.interruptRequestedAt === null
    && row.closedAt === null && row.nextAttemptAt === null && row.failureReason === null
    && ((["waiting", "waiting_for_user"].includes(row.status) && row.leaseOwner === null && row.leaseExpiresAt === null)
      || (row.status === "running" && row.leaseOwner !== null && row.leaseExpiresAt instanceof Date && row.leaseExpiresAt <= now))
}

async function fillIsStillFormFilled(client: Client, receipt: ApplicationFillTerminalOnlyReceipt): Promise<boolean> {
  const { rows } = await client.query(`SELECT "id" FROM "application_tasks" WHERE "id"=$1 AND "userId"=$2 AND "sessionId"=$3
    AND "jobId"=$4 AND "fillTurnId"=$5 AND "status"='waiting_for_authorization' AND "checkpoint"='form_filled'
    AND "workerTaskId" IS NULL LIMIT 2 FOR SHARE`,
  [receipt.applicationTaskId, receipt.userId, receipt.sessionId, receipt.jobId, receipt.fillTurnId])
  return rows.length === 1 && (rows[0] as { id?: unknown }).id === receipt.applicationTaskId
}

async function turnWasStopped(client: Client, sessionId: string, turnId: string): Promise<boolean> {
  const { rows } = await client.query(`SELECT 1 FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"='turn.interrupted' LIMIT 1`, [sessionId, turnId])
  if (rows.length) return true
  const stop = await client.query(`SELECT 1 FROM "agent_outbox" WHERE "idempotencyKey"=$1 LIMIT 1`, [`agent-task-graph-stop:${sessionId}:${turnId}`])
  return stop.rows.length > 0
}

function claimedLeaseMatches(turn: TurnRow, recovery: ApplicationFillTerminalOnlyRecovery, now: Date): boolean {
  return recovery.state === "claimed" && turn.id === recovery.fillTurnId && turn.sessionId === recovery.sessionId
    && turn.userId === recovery.userId && turn.rootTaskId === recovery.rootTaskId && turn.status === "in_progress"
    && turn.source === "user" && (turn.executionMode === "canonical_task_graph" || turn.executionMode === null)
    && turn.leaseOwnerId === recovery.leaseOwnerId && turn.leaseOwnerId === recovery.dispatchOwnerId
    && turn.leaseVersion === recovery.turnLeaseVersion && turn.revision === recovery.turnRevision
    && turn.leaseStartedAt instanceof Date && turn.leaseExpiresAt instanceof Date && turn.leaseExpiresAt <= now
}

function dispatchMatchesClaim(row: DispatchRow, recovery: ApplicationFillTerminalOnlyRecovery): boolean {
  return row.id === recovery.dispatchId && row.topic === TURN_DISPATCH_TOPIC && row.aggregateId === recovery.sessionId
    && row.idempotencyKey === turnDispatchKey(recovery.fillTurnId)
    && isDeepStrictEqual(row.payload, { turnId: recovery.fillTurnId, sessionId: recovery.sessionId, ownerId: recovery.dispatchOwnerId })
    && row.attemptCount === recovery.dispatchGeneration + 1
}
