import { isDeepStrictEqual } from "node:util"
import type pg from "pg"
import { getApprovedFillSettledTerminalClaim } from "./approved-fill-settled-terminal-claim.js"
import type { ApprovedFillSettledTerminalProof } from "./approved-fill-settled-terminal-proof.js"
import { acquireSourceMaterialFence } from "../../db/source-material-fence.js"
import {
  readCanonicalApprovedApplicationSubmitResumeProof,
  type CanonicalApprovedApplicationSubmitResumeProof,
} from "../canonical-approved-application-submit-resume-proof.js"
import { LeaseUnavailable, transaction } from "./lease-transaction.js"
import { parseTurnJobPayload, TURN_MAX_LEASE_MS, type LeasePool, type TurnJobPayload, type TurnLease } from "./lease.js"
import { payloadJson, TURN_DISPATCH_TOPIC, turnDispatchKey } from "./recovery-scanner-common.js"

type Client = pg.PoolClient
type Row = Record<string, unknown>
type Claimed = Readonly<{ lease: TurnLease; proof: CanonicalApprovedApplicationSubmitResumeProof }>
export type ApprovedFillTerminalProof = CanonicalApprovedApplicationSubmitResumeProof | ApprovedFillSettledTerminalProof
const claims = new WeakMap<TurnLease, CanonicalApprovedApplicationSubmitResumeProof>()

/** The exact lease object is the process-local receipt for completion-only execution. */
export function getApprovedFillTerminalClaim(lease: TurnLease): ApprovedFillTerminalProof | undefined {
  return claims.get(lease) ?? getApprovedFillSettledTerminalClaim(lease)
}

/** Detects an exact Fill state that must not fall through to ordinary execution without a dispatch generation. */
export async function hasApprovedFillTerminalCandidateState(pool: LeasePool, input: TurnJobPayload): Promise<boolean> {
  const payload = parseTurnJobPayload(input)
  if (!payload || !Object.values(payload).every(validId)) return false
  return transaction(pool, null, async client => {
    const owner = await client.query<Row>(`SELECT session."userId", turn."rootTaskId" FROM "agent_sessions" AS session
      JOIN "agent_turns" AS turn ON turn."sessionId"=session."id" AND turn."userId"=session."userId"
      WHERE session."id"=$1 AND turn."id"=$2 AND session."status" IN ('running','waiting_for_user')
        AND turn."status"='queued' AND turn."source"='user' AND turn."rootTaskId" IS NOT NULL
        AND (turn."executionMode"='canonical_task_graph' OR turn."executionMode" IS NULL) LIMIT 2`, [payload.sessionId, payload.turnId])
    const { userId, rootTaskId } = owner.rows[0] ?? {}
    if (owner.rows.length !== 1 || !validId(userId) || !validId(rootTaskId)) return false
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", userId])
    const candidate = await client.query<Row>(`SELECT app."id" FROM "agent_turns" AS turn
      JOIN "application_tasks" AS app ON app."fillTurnId"=turn."id"
      WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3
        AND app."userId"=$3 AND app."sessionId"=$2 AND app."fillTurnUserId"=$3 AND app."fillTurnSessionId"=$2
        AND ((app."status"='waiting_for_authorization' AND app."checkpoint"='form_filled')
          OR (app."status"='filling' AND app."checkpoint"='submission_authorized')) LIMIT 2`,
    [payload.turnId, payload.sessionId, userId])
    return candidate.rows.length > 0
  })
}

/** Claims a queued Fill in a running or derived waiting Session only after proving its approved wake. */
export async function claimApprovedFillTerminalLease(input: Readonly<{
  pool: LeasePool; payload: TurnJobPayload; now: Date; leaseMs: number; dispatchGeneration?: number
}>): Promise<TurnLease | null> {
  const { pool, now, leaseMs, dispatchGeneration } = input
  const payload = parseTurnJobPayload(input.payload)
  if (!payload || !Object.values(payload).every(validId) || !validDate(now)
    || !Number.isInteger(leaseMs) || leaseMs < 1 || leaseMs > TURN_MAX_LEASE_MS
    || dispatchGeneration === undefined || !Number.isSafeInteger(dispatchGeneration) || dispatchGeneration < 0) return null

  let claimed: Claimed
  try {
    claimed = await transaction(pool, null, async client => {
      await client.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
      // Resolve the tenant before inspecting the Fill and its Wait, without taking row locks.
      const owner = await client.query<Row>(`SELECT session."userId", turn."rootTaskId" FROM "agent_sessions" AS session
        JOIN "agent_turns" AS turn ON turn."sessionId"=session."id" AND turn."userId"=session."userId"
        WHERE session."id"=$1 AND turn."id"=$2 AND session."status" IN ('running','waiting_for_user')
          AND turn."status"='queued' AND turn."source"='user' AND turn."rootTaskId" IS NOT NULL
          AND (turn."executionMode"='canonical_task_graph' OR turn."executionMode" IS NULL) LIMIT 2`, [payload.sessionId, payload.turnId])
      const { userId, rootTaskId } = owner.rows[0] ?? {}
      if (owner.rows.length !== 1 || !validId(userId) || !validId(rootTaskId)) throw new LeaseUnavailable()
      await client.query("SELECT set_config($1, $2, true)", ["app.user_id", userId])
      if (!await hasApprovedFillWaitShape(client, payload, userId)) throw new LeaseUnavailable()

      await acquireSourceMaterialFence(client, [userId])

      const session = await client.query<Row>(`SELECT "id", "userId", "status" FROM "agent_sessions"
        WHERE "id"=$1 AND "userId"=$2 AND "status" IN ('running','waiting_for_user') FOR UPDATE`, [payload.sessionId, userId])
      const locked = session.rows[0]
      if (session.rows.length !== 1 || locked?.id !== payload.sessionId || locked.userId !== userId
        || (locked.status !== "running" && locked.status !== "waiting_for_user")) throw new LeaseUnavailable()

      const updated = await client.query<Row>(`UPDATE "agent_turns" AS turn
        SET "status"='in_progress', "leaseOwnerId"=$4, "leaseStartedAt"=$5,
          "leaseExpiresAt"=$5::timestamp(3) + ($6 * INTERVAL '1 millisecond'),
          "leaseVersion"=turn."leaseVersion" + 1, "revision"=turn."revision" + 1,
          "startedAt"=COALESCE(turn."startedAt", $5), "updatedAt"=$5
        WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND turn."rootTaskId"=$7
          AND turn."status"='queued' AND turn."source"='user'
          AND (turn."executionMode"='canonical_task_graph' OR turn."executionMode" IS NULL)
          AND ((turn."leaseOwnerId" IS NULL AND turn."leaseExpiresAt" IS NULL AND turn."leaseStartedAt" IS NULL)
            OR (turn."leaseOwnerId" IS NOT NULL AND turn."leaseExpiresAt" <= clock_timestamp()))
          AND NOT EXISTS (SELECT 1 FROM "agent_events" AS pause_request
            WHERE pause_request."sessionId"=$2 AND pause_request."turnId"=$1 AND pause_request."type"='session.pause_requested'
              AND NOT EXISTS (SELECT 1 FROM "agent_events" AS resumed
                WHERE resumed."sessionId"=$2 AND resumed."turnId"=$1 AND resumed."type"='session.resume_requested'
                  AND resumed."sequence" > pause_request."sequence"))
          AND NOT EXISTS (SELECT 1 FROM "agent_events" AS stopped
            WHERE stopped."sessionId"=$2 AND stopped."turnId"=$1 AND stopped."type"='turn.interrupted')
          AND NOT EXISTS (SELECT 1 FROM "agent_outbox" WHERE "idempotencyKey"=$8)
        RETURNING "id", "sessionId", "userId", "rootTaskId", "leaseOwnerId", "leaseVersion", "leaseStartedAt", "leaseExpiresAt", "revision"`,
      [payload.turnId, payload.sessionId, userId, payload.ownerId, now, leaseMs, rootTaskId,
        `agent-task-graph-stop:${payload.sessionId}:${payload.turnId}`])
      const row = updated.rows[0]
      if (updated.rows.length !== 1 || !row || row.userId !== userId || row.rootTaskId !== rootTaskId) throw new LeaseUnavailable()
      const lease = readClaimedLease(row, payload, userId)
      if (!lease || !await lockIdleRoot(client, lease, rootTaskId)) throw new LeaseUnavailable()

      const proof = await readCanonicalApprovedApplicationSubmitResumeProof(client, { lease, rootTaskId, now })
      if (!proof || !hasPhaseIntentProof(proof)
        || proof.userId !== userId || proof.sessionId !== lease.sessionId || proof.turnId !== lease.turnId || proof.rootTaskId !== rootTaskId
        || proof.turnOwnerId !== lease.ownerId || proof.turnLeaseVersion !== lease.leaseVersion || proof.turnRevision !== row.revision
        || !await hasExactApprovedWake(client, lease, proof)
        || !await acknowledgeCurrentDispatch(client, lease, proof, payload, dispatchGeneration)) throw new LeaseUnavailable()
      return { lease, proof }
    })
  } catch (error: unknown) {
    if (error instanceof LeaseUnavailable) return null
    throw error
  }
  claims.set(claimed.lease, Object.freeze({ ...claimed.proof }))
  return claimed.lease
}

// This only avoids locking ordinary Turns. The locked proof still authorizes the claim.
async function hasApprovedFillWaitShape(client: Client, payload: TurnJobPayload, userId: string): Promise<boolean> {
  const result = await client.query(`SELECT 1 FROM "application_tasks" AS app
    JOIN "agent_approvals" AS approval ON approval."id"='application-fill:' || app."id" || ':' || app."fillTurnId"
      AND approval."taskId"=app."id" AND approval."jobId"=app."jobId"
      AND approval."userId"=app."userId" AND approval."sessionId"=app."sessionId" AND approval."turnId"=app."fillTurnId"
    JOIN "agent_items" AS item ON item."id"='agent-wait:approval:' || approval."id"
      AND item."sessionId"=approval."sessionId" AND item."turnId"=approval."turnId"
    WHERE app."fillTurnId"=$1 AND app."fillTurnSessionId"=$2 AND app."fillTurnUserId"=$3
      AND app."sessionId"=$2 AND app."userId"=$3
      AND ((app."status"='waiting_for_authorization' AND app."checkpoint"='form_filled' AND app."workerTaskId" IS NULL)
        OR (app."status"='filling' AND app."checkpoint"='submission_authorized' AND app."workerTaskId" IS NOT NULL))
      AND approval."type"='submit_application' AND approval."status"='approved'
      AND approval."toolCallId"='application-submit:' || app."id"
      AND approval."consumedAt" IS NULL AND approval."decidedAt" IS NOT NULL AND approval."expiresAt" > clock_timestamp()
      AND item."type"='approval_request' AND item."status"='completed' AND item."revision"=1
      AND item."content"->>'approvalId'=approval."id" AND item."content"->>'decision'='approved'
      AND item."content"->>'scopeHash'=approval."scopeHash" LIMIT 2`, [payload.turnId, payload.sessionId, userId])
  return result.rows.length === 1
}

function hasPhaseIntentProof(proof: CanonicalApprovedApplicationSubmitResumeProof): boolean {
  if (proof.state === "form_filled") return proof.workerTaskId === null && proof.outboxId === null
  return proof.state === "submission_authorized" && validId(proof.workerTaskId) && validId(proof.outboxId)
}

function readClaimedLease(row: Row, payload: TurnJobPayload, userId: string): TurnLease | null {
  const leaseStartedAt = date(row.leaseStartedAt), leaseExpiresAt = date(row.leaseExpiresAt)
  const leaseVersion = row.leaseVersion
  if (row.id !== payload.turnId || row.sessionId !== payload.sessionId || row.leaseOwnerId !== payload.ownerId
    || typeof leaseVersion !== "number" || !Number.isSafeInteger(leaseVersion) || leaseVersion < 1
    || !leaseStartedAt || !leaseExpiresAt || leaseExpiresAt <= leaseStartedAt) return null
  return Object.freeze({ ...payload, userId, leaseVersion, leaseStartedAt, leaseExpiresAt })
}

async function lockIdleRoot(client: Client, lease: TurnLease, rootTaskId: string): Promise<boolean> {
  const result = await client.query<{ id: string }>(`SELECT "id" FROM "sub_agent_tasks"
    WHERE "id"=$1 AND "rootTaskId"=$1 AND "sessionId"=$2 AND "turnId"=$3 AND "parentTaskId" IS NULL
      AND "role"='orchestrator' AND "taskType"='root' AND "depth"=0 AND "attemptCount"=1
      AND "interruptRequestedAt" IS NULL AND "completedAt" IS NULL AND "closedAt" IS NULL
      AND "nextAttemptAt" IS NULL AND "failureReason" IS NULL
      AND (("status" IN ('waiting','waiting_for_user') AND "leaseOwner" IS NULL AND "leaseExpiresAt" IS NULL)
        OR ("status"='running' AND "leaseOwner" IS NOT NULL AND "leaseExpiresAt" <= clock_timestamp()))
    FOR UPDATE`, [rootTaskId, lease.sessionId, lease.turnId])
  return result.rows.length === 1 && result.rows[0]?.id === rootTaskId
}

async function hasExactApprovedWake(client: Client, lease: TurnLease, proof: CanonicalApprovedApplicationSubmitResumeProof): Promise<boolean> {
  const { applicationTaskId, approvalId, waitItemId } = proof
  const events = await client.query<Row>(`SELECT "id", "sessionId", "turnId", "itemId", "taskId", "sequence"::text AS "sequence",
      "type", "actor", "correlationId", "causationId", "idempotencyKey", "payload"
    FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "itemId"=$3
      AND "type" IN ('approval.resolved','turn.wakeup','turn.resumed') LIMIT 4 FOR SHARE`,
  [lease.sessionId, lease.turnId, waitItemId])
  if (events.rows.length !== 3 || !events.rows.every(event => validId(event.id) && event.sessionId === lease.sessionId
    && event.turnId === lease.turnId && event.itemId === waitItemId)) return false
  const resolved = events.rows.find(row => row.type === "approval.resolved")
  const wake = events.rows.find(row => row.type === "turn.wakeup")
  const resumed = events.rows.find(row => row.type === "turn.resumed")
  if (!resolved || !wake || !resumed || !validId(resolved.idempotencyKey)
    || !resolved.idempotencyKey.startsWith("agent-wait-command:") || resolved.idempotencyKey === "agent-wait-command:") return false

  const wait = { waitKind: "approval", waitId: approvalId, itemId: waitItemId, turnId: lease.turnId,
    toolCallId: `application-submit:${applicationTaskId}`, status: "approved" }
  const nextTurnRevision = proof.approvalRevision + 2
  const approved = { ...wait, nextTurnRevision, answerAvailable: false }
  return proof.turnRevision >= nextTurnRevision + 2
    && resolved.actor === "user" && resolved.taskId === applicationTaskId
    && resolved.correlationId === approvalId && resolved.causationId === waitItemId
    && isDeepStrictEqual(resolved.payload, approved)
    && wake.actor === "user" && wake.taskId === null && wake.correlationId === lease.turnId
    && wake.causationId === resolved.id && wake.idempotencyKey === `${resolved.idempotencyKey}:wakeup`
    && (isDeepStrictEqual(wake.payload, approved) || isDeepStrictEqual(wake.payload, { ...approved, answerAvailable: "[REDACTED]" }))
    && resumed.actor === "system" && resumed.taskId === null && resumed.correlationId === lease.turnId
    && resumed.causationId === wake.id && resumed.idempotencyKey === `agent-wakeup:${wake.id}:resumed`
    && isDeepStrictEqual(resumed.payload, { ...wait, resumedFromEventId: wake.id })
    && before(resolved.sequence, wake.sequence) && before(wake.sequence, resumed.sequence)
}

async function acknowledgeCurrentDispatch(
  client: Client, lease: TurnLease, proof: CanonicalApprovedApplicationSubmitResumeProof, payload: TurnJobPayload, generation: number,
): Promise<boolean> {
  const key = turnDispatchKey(lease.turnId)
  const result = await client.query<Row>(`SELECT dispatch."id", dispatch."topic", dispatch."aggregateId", dispatch."idempotencyKey",
      dispatch."payload", dispatch."publishedAt", dispatch."attemptCount"
    FROM "agent_outbox" AS dispatch JOIN "agent_turns" AS turn ON turn."id"=$1 AND turn."sessionId"=dispatch."aggregateId"
    WHERE dispatch."topic"=$2 AND dispatch."aggregateId"=$3 AND dispatch."idempotencyKey"=$4
      AND turn."userId"=$5 AND turn."status"='in_progress' AND turn."leaseOwnerId"=$6 AND turn."leaseVersion"=$7
      AND turn."leaseExpiresAt" > clock_timestamp()
      AND EXISTS (SELECT 1 FROM "agent_approvals" AS approval WHERE approval."id"=$8 AND approval."taskId"=$9
        AND approval."userId"=turn."userId" AND approval."sessionId"=turn."sessionId" AND approval."turnId"=turn."id"
        AND approval."type"='submit_application' AND approval."status"='approved' AND approval."consumedAt" IS NULL
        AND approval."revision"=$10 AND approval."scopeHash"=$11 AND approval."expiresAt" > clock_timestamp())
     LIMIT 2 FOR UPDATE OF dispatch`,
  [lease.turnId, TURN_DISPATCH_TOPIC, lease.sessionId, key, lease.userId, lease.ownerId, lease.leaseVersion,
    proof.approvalId, proof.applicationTaskId, proof.approvalRevision, proof.approvalScopeHash])
  const row = result.rows[0]
  if (result.rows.length !== 1 || !row || !validId(row.id) || row.topic !== TURN_DISPATCH_TOPIC || row.aggregateId !== lease.sessionId
    || row.idempotencyKey !== key || !isDeepStrictEqual(row.payload, payload)) return false
  if (row.publishedAt !== null) return date(row.publishedAt) !== null && row.attemptCount === generation + 1
  if (row.attemptCount !== generation) return false

  // Acknowledge only this delivery while the exact Turn and dispatch row are locked by the claim.
  const marked = await client.query<{ id: string }>(`UPDATE "agent_outbox"
    SET "publishedAt"=clock_timestamp(), "attemptCount"="attemptCount"+1, "lastError"=NULL
    WHERE "id"=$1 AND "topic"=$2 AND "aggregateId"=$3 AND "idempotencyKey"=$4
      AND "payload"=$5::jsonb AND "attemptCount"=$6 AND "publishedAt" IS NULL
    RETURNING "id"`, [row.id, TURN_DISPATCH_TOPIC, lease.sessionId, key, payloadJson(payload), generation])
  return marked.rowCount === 1 && marked.rows.length === 1 && marked.rows[0]?.id === row.id
}

function before(left: unknown, right: unknown): boolean {
  return typeof left === "string" && typeof right === "string" && /^[0-9]+$/.test(left) && /^[0-9]+$/.test(right)
    && BigInt(left) < BigInt(right)
}

function validDate(value: unknown): value is Date { return value instanceof Date && Number.isFinite(value.getTime()) }

function date(value: unknown): Date | null {
  const parsed = typeof value === "string" ? new Date(value) : value
  return validDate(parsed) ? parsed : null
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value
    && !/[\u0000-\u001f\u007f]/.test(value)
}
