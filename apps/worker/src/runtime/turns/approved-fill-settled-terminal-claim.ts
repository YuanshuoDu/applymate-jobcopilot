import { isDeepStrictEqual } from "node:util"
import type pg from "pg"
import { createPgApprovalStore } from "../approval/pg-store.js"
import { acquireSourceMaterialFence } from "../../db/source-material-fence.js"
import { readApprovedFillSettledTerminalProof, type ApprovedFillSettledTerminalProof } from "./approved-fill-settled-terminal-proof.js"
import { LeaseUnavailable, transaction } from "./lease-transaction.js"
import { parseTurnJobPayload, TURN_MAX_LEASE_MS, type LeasePool, type TurnJobPayload, type TurnLease } from "./lease.js"
import { payloadJson, TURN_DISPATCH_TOPIC, turnDispatchKey } from "./recovery-scanner-common.js"

type Client = pg.PoolClient
type Row = Record<string, unknown>
const claims = new WeakMap<TurnLease, ApprovedFillSettledTerminalProof>()
const EVENT_TYPES = ["approval.resolved", "turn.wakeup", "turn.resumed"]
const SETTLED_SESSION_STATUSES = ["running", "waiting_for_user", "completed"] as const

/** Process-local opt-in for the post-submit, completion-only path. */
export const protectedApprovedFillSettledTerminalAdmission = Symbol("protectedApprovedFillSettledTerminalAdmission")

export function getApprovedFillSettledTerminalClaim(lease: TurnLease): ApprovedFillSettledTerminalProof | undefined {
  return claims.get(lease)
}

/** Declines only a queued, durably submitted Fill whose complete proof is readable in this transaction. */
export async function claimApprovedFillSettledTerminalLease(input: Readonly<{
  pool: LeasePool; payload: TurnJobPayload; now: Date; leaseMs: number; dispatchGeneration: number
}>): Promise<TurnLease | null> {
  const { pool, now, leaseMs, dispatchGeneration } = input
  const payload = parseTurnJobPayload(input.payload)
  if (!payload || !Object.values(payload).every(validId) || !validDate(now)
    || !Number.isInteger(leaseMs) || leaseMs < 1 || leaseMs > TURN_MAX_LEASE_MS
    || !Number.isSafeInteger(dispatchGeneration) || dispatchGeneration < 0) return null
  let claimed: { lease: TurnLease; proof: ApprovedFillSettledTerminalProof }
  try {
    claimed = await transaction(pool, null, async client => {
      await client.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
      const owner = await client.query<Row>(`SELECT session."userId", turn."rootTaskId" FROM "agent_sessions" AS session
        JOIN "agent_turns" AS turn ON turn."sessionId"=session."id" AND turn."userId"=session."userId"
        WHERE session."id"=$1 AND turn."id"=$2 AND session."status" IN ('running','waiting_for_user','completed')
          AND turn."status"='queued' AND turn."source"='user' AND turn."rootTaskId" IS NOT NULL
          AND (turn."executionMode"='canonical_task_graph' OR turn."executionMode" IS NULL) LIMIT 2`, [payload.sessionId, payload.turnId])
      const { userId, rootTaskId } = owner.rows[0] ?? {}
      if (owner.rows.length !== 1 || !validId(userId) || !validId(rootTaskId)) throw new LeaseUnavailable()
      const app = await submittedFillHint(client, payload, userId)
      if (!app) throw new LeaseUnavailable()
      await client.query("SELECT set_config($1, $2, true)", ["app.user_id", userId])
      await acquireSourceMaterialFence(client, [userId])
      const session = await client.query<Row>(`SELECT "id", "userId", "status" FROM "agent_sessions"
        WHERE "id"=$1 AND "userId"=$2 AND "status" IN ('running','waiting_for_user','completed') FOR UPDATE`, [payload.sessionId, userId])
      const locked = session.rows[0]
      if (session.rows.length !== 1 || locked?.id !== payload.sessionId || locked.userId !== userId
        || !settledSessionStatus(locked.status)) throw new LeaseUnavailable()
      const applicationTaskId = app.id
      if (!validId(applicationTaskId)) throw new LeaseUnavailable()
      const updated = await client.query<Row>(`UPDATE "agent_turns" AS turn
        SET "status"='in_progress', "leaseOwnerId"=$4, "leaseStartedAt"=$5,
          "leaseExpiresAt"=$5::timestamp(3) + ($6 * INTERVAL '1 millisecond'),
          "leaseVersion"=turn."leaseVersion"+1, "revision"=turn."revision"+1,
          "startedAt"=COALESCE(turn."startedAt",$5), "updatedAt"=$5
        WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND turn."rootTaskId"=$7
          AND turn."status"='queued' AND turn."source"='user'
          AND (turn."executionMode"='canonical_task_graph' OR turn."executionMode" IS NULL)
          AND ((turn."leaseOwnerId" IS NULL AND turn."leaseExpiresAt" IS NULL AND turn."leaseStartedAt" IS NULL)
            OR (turn."leaseOwnerId" IS NOT NULL AND turn."leaseExpiresAt"<=clock_timestamp()))
          AND NOT EXISTS (SELECT 1 FROM "agent_events" AS pause WHERE pause."sessionId"=$2 AND pause."turnId"=$1 AND pause."type"='session.pause_requested'
            AND NOT EXISTS (SELECT 1 FROM "agent_events" AS resumed WHERE resumed."sessionId"=$2 AND resumed."turnId"=$1
              AND resumed."type"='session.resume_requested' AND resumed."sequence">pause."sequence"))
          AND NOT EXISTS (SELECT 1 FROM "agent_events" AS stopped WHERE stopped."sessionId"=$2 AND stopped."turnId"=$1 AND stopped."type"='turn.interrupted')
          AND NOT EXISTS (SELECT 1 FROM "agent_outbox" WHERE "idempotencyKey"=$8)
        RETURNING "id","sessionId","userId","rootTaskId","leaseOwnerId","leaseVersion","leaseStartedAt","leaseExpiresAt","revision"`,
      [payload.turnId, payload.sessionId, userId, payload.ownerId, now, leaseMs, rootTaskId,
        `agent-task-graph-stop:${payload.sessionId}:${payload.turnId}`])
      const turn = updated.rows[0]
      if (updated.rows.length !== 1 || !turn) throw new LeaseUnavailable()
      const lease = readLease(turn, payload, userId)
      if (!lease || turn.rootTaskId !== rootTaskId || !await bindRoot(client, lease, rootTaskId)) throw new LeaseUnavailable()
      const approvalId = `application-fill:${applicationTaskId}:${payload.turnId}`
      const approvals = createPgApprovalStore(pool as pg.Pool, { userId })
      const proof = await readApprovedFillSettledTerminalProof(client, { lease, rootTaskId, applicationTaskId, approvalId, approvals })
      if (!proof || proof.userId !== userId || proof.sessionId !== payload.sessionId || proof.fillTurnId !== payload.turnId
        || proof.rootTaskId !== rootTaskId || proof.applicationTaskId !== applicationTaskId || proof.turnOwnerId !== payload.ownerId
        || proof.turnLeaseVersion !== lease.leaseVersion || !await hasExactApprovedWake(client, lease, proof, Number(turn.revision))
        || !await acknowledgeDispatch(client, lease, payload, dispatchGeneration, proof)) throw new LeaseUnavailable()
      return { lease, proof }
    })
  } catch (error: unknown) {
    if (error instanceof LeaseUnavailable) return null
    throw error
  }
  claims.set(claimed.lease, Object.freeze({ ...claimed.proof }))
  return claimed.lease
}

/** Any ApplicationTask bound to this Turn blocks ordinary model/filler fallback; only the full proof admits completion. */
export async function hasSettledApprovedFillCandidate(pool: LeasePool, payload: TurnJobPayload): Promise<boolean> {
  return transaction(pool, null, async client => {
    const owner = await client.query<Row>(`SELECT session."userId" FROM "agent_sessions" AS session
      JOIN "agent_turns" AS turn ON turn."sessionId"=session."id" AND turn."userId"=session."userId"
      WHERE session."id"=$1 AND turn."id"=$2 LIMIT 2`, [payload.sessionId, payload.turnId])
    const userId = owner.rows[0]?.userId
    if (owner.rows.length !== 1 || !validId(userId)) return false
    await client.query("SELECT set_config($1,$2,true)", ["app.user_id", userId])
    const linked = await client.query<Row>(`SELECT "id" FROM "application_tasks" WHERE "fillTurnId"=$1 LIMIT 2`, [payload.turnId])
    return linked.rows.length > 0
  })
}

async function submittedFillHint(client: Pick<Client, "query">, payload: TurnJobPayload, userId?: string, includePending = false): Promise<Row | null> {
  const result = await client.query<Row>(`SELECT "id","status","checkpoint","workerTaskId" FROM "application_tasks"
    WHERE "fillTurnId"=$1 AND "fillTurnSessionId"=$2 AND ($3::text IS NULL OR "fillTurnUserId"=$3 AND "userId"=$3 AND "sessionId"=$2) LIMIT 2`,
  [payload.turnId, payload.sessionId, userId ?? null])
  const row = result.rows[0]
  if (result.rows.length !== 1 || !row || !validId(row.id)) return null
  if (row.status === "submitted" && row.checkpoint === "submission_verified" && validId(row.workerTaskId)) return row
  return includePending && ["waiting_for_authorization", "filling", "waiting_for_user"].includes(String(row.status)) ? row : null
}

async function bindRoot(client: Client, lease: TurnLease, rootTaskId: string): Promise<boolean> {
  const result = await client.query<Row>(`UPDATE "sub_agent_tasks" AS root SET "status"='running',
      "leaseOwner"=turn."leaseOwnerId","leaseExpiresAt"=turn."leaseExpiresAt","updatedAt"=clock_timestamp()
    FROM "agent_turns" AS turn WHERE root."id"=$1 AND root."rootTaskId"=$1 AND root."sessionId"=$2 AND root."turnId"=$3
      AND root."parentTaskId" IS NULL AND root."role"='orchestrator' AND root."taskType"='root' AND root."depth"=0
      AND root."attemptCount"=1 AND root."interruptRequestedAt" IS NULL AND root."completedAt" IS NULL
      AND root."closedAt" IS NULL AND root."nextAttemptAt" IS NULL AND root."failureReason" IS NULL
      AND ((root."status" IN ('waiting','waiting_for_user') AND root."leaseOwner" IS NULL AND root."leaseExpiresAt" IS NULL)
        OR (root."status"='running' AND root."leaseOwner" IS NOT NULL AND root."leaseExpiresAt"<=clock_timestamp()))
      AND turn."id"=$3 AND turn."sessionId"=$2 AND turn."userId"=$4 AND turn."status"='in_progress'
      AND turn."leaseOwnerId"=$5 AND turn."leaseVersion"=$6 AND turn."leaseExpiresAt">clock_timestamp()
    RETURNING root."id"`, [rootTaskId, lease.sessionId, lease.turnId, lease.userId, lease.ownerId, lease.leaseVersion])
  return result.rowCount === 1 && result.rows.length === 1 && result.rows[0]?.id === rootTaskId
}

async function hasExactApprovedWake(client: Client, lease: TurnLease, proof: ApprovedFillSettledTerminalProof, revision: number): Promise<boolean> {
  const itemId = `agent-wait:approval:${proof.approvalId}`
  const item = await client.query<Row>(`SELECT "id","type","status","revision","content" FROM "agent_items"
    WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3 LIMIT 2 FOR SHARE`, [itemId, lease.sessionId, lease.turnId])
  const content = object(item.rows[0]?.content)
  if (item.rows.length !== 1 || item.rows[0]?.type !== "approval_request" || item.rows[0]?.status !== "completed"
    || Number(item.rows[0]?.revision) !== 1 || content?.approvalId !== proof.approvalId || content.decision !== "approved"
    || content.scopeHash !== proof.approvalScopeHash || content.toolCallId !== `application-submit:${proof.applicationTaskId}`) return false
  const events = await client.query<Row>(`SELECT "id","sessionId","turnId","itemId","taskId","sequence"::text AS "sequence",
      "type","actor","correlationId","causationId","idempotencyKey","payload" FROM "agent_events"
    WHERE "sessionId"=$1 AND "turnId"=$2 AND "itemId"=$3 AND "type"=ANY($4::text[]) LIMIT 4 FOR SHARE`,
  [lease.sessionId, lease.turnId, itemId, EVENT_TYPES])
  if (events.rows.length !== 3 || !events.rows.every(event => event.sessionId === lease.sessionId && event.turnId === lease.turnId && event.itemId === itemId)) return false
  const resolved = events.rows.find(row => row.type === "approval.resolved"), wake = events.rows.find(row => row.type === "turn.wakeup"), resumed = events.rows.find(row => row.type === "turn.resumed")
  if (!resolved || !wake || !resumed || !validId(resolved.id) || !validId(resolved.idempotencyKey)
    || !resolved.idempotencyKey.startsWith("agent-wait-command:") || resolved.idempotencyKey === "agent-wait-command:") return false
  const wait = { waitKind: "approval", waitId: proof.approvalId, itemId, turnId: lease.turnId,
    toolCallId: `application-submit:${proof.applicationTaskId}`, status: "approved" }
  const approved = { ...wait, nextTurnRevision: proof.approvalRevision + 2, answerAvailable: false }
  return revision >= proof.approvalRevision + 4 && resolved.actor === "user" && resolved.taskId === proof.applicationTaskId
    && resolved.correlationId === proof.approvalId && resolved.causationId === itemId && isDeepStrictEqual(resolved.payload, approved)
    && wake.actor === "user" && wake.taskId === null && wake.correlationId === lease.turnId && wake.causationId === resolved.id
    && wake.idempotencyKey === `${resolved.idempotencyKey}:wakeup`
    && (isDeepStrictEqual(wake.payload, approved) || isDeepStrictEqual(wake.payload, { ...approved, answerAvailable: "[REDACTED]" }))
    && resumed.actor === "system" && resumed.taskId === null && resumed.correlationId === lease.turnId && resumed.causationId === wake.id
    && resumed.idempotencyKey === `agent-wakeup:${wake.id}:resumed`
    && isDeepStrictEqual(resumed.payload, { ...wait, resumedFromEventId: wake.id })
    && before(resolved.sequence, wake.sequence) && before(wake.sequence, resumed.sequence)
}

async function acknowledgeDispatch(client: Client, lease: TurnLease, payload: TurnJobPayload, generation: number, proof: ApprovedFillSettledTerminalProof): Promise<boolean> {
  const key = turnDispatchKey(lease.turnId)
  const result = await client.query<Row>(`SELECT dispatch."id","topic","aggregateId","idempotencyKey","payload","publishedAt","attemptCount"
    FROM "agent_outbox" AS dispatch JOIN "agent_turns" AS turn ON turn."id"=$1 AND turn."sessionId"=dispatch."aggregateId"
    WHERE dispatch."topic"=$2 AND dispatch."aggregateId"=$3 AND dispatch."idempotencyKey"=$4
      AND turn."userId"=$5 AND turn."status"='in_progress' AND turn."leaseOwnerId"=$6 AND turn."leaseVersion"=$7
      AND turn."leaseExpiresAt">clock_timestamp() AND EXISTS (SELECT 1 FROM "agent_approvals" AS approval
        WHERE approval."id"=$8 AND approval."taskId"=$9 AND approval."userId"=turn."userId" AND approval."sessionId"=turn."sessionId"
          AND approval."turnId"=turn."id" AND approval."type"='submit_application' AND approval."status"='consumed'
          AND approval."consumedAt"=$10 AND approval."revision"=$11 AND approval."scopeHash"=$12)
    LIMIT 2 FOR UPDATE OF dispatch`, [lease.turnId, TURN_DISPATCH_TOPIC, lease.sessionId, key, lease.userId, lease.ownerId,
    lease.leaseVersion, proof.approvalId, proof.applicationTaskId, new Date(proof.approvalConsumedAt), proof.approvalRevision, proof.approvalScopeHash])
  const row = result.rows[0]
  if (result.rows.length !== 1 || !row || !validId(row.id) || row.topic !== TURN_DISPATCH_TOPIC || row.aggregateId !== lease.sessionId
    || row.idempotencyKey !== key || !isDeepStrictEqual(row.payload, payload)) return false
  if (row.publishedAt !== null) return date(row.publishedAt) !== null && Number(row.attemptCount) === generation + 1
  if (Number(row.attemptCount) !== generation) return false
  const marked = await client.query<{ id: string }>(`UPDATE "agent_outbox" SET "publishedAt"=clock_timestamp(),"attemptCount"="attemptCount"+1,"lastError"=NULL
    WHERE "id"=$1 AND "topic"=$2 AND "aggregateId"=$3 AND "idempotencyKey"=$4 AND "payload"=$5::jsonb
      AND "attemptCount"=$6 AND "publishedAt" IS NULL RETURNING "id"`,
  [row.id, TURN_DISPATCH_TOPIC, lease.sessionId, key, payloadJson(payload), generation])
  return marked.rowCount === 1 && marked.rows.length === 1 && marked.rows[0]?.id === row.id
}

function readLease(row: Row, payload: TurnJobPayload, userId: string): TurnLease | null {
  const leaseStartedAt = date(row.leaseStartedAt), leaseExpiresAt = date(row.leaseExpiresAt)
  if (row.id !== payload.turnId || row.sessionId !== payload.sessionId || row.leaseOwnerId !== payload.ownerId
    || row.userId !== userId || typeof row.leaseVersion !== "number" || !Number.isSafeInteger(row.leaseVersion) || row.leaseVersion < 1
    || !leaseStartedAt || !leaseExpiresAt || leaseExpiresAt <= leaseStartedAt) return null
  return Object.freeze({ ...payload, userId, leaseVersion: row.leaseVersion, leaseStartedAt, leaseExpiresAt })
}
function before(left: unknown, right: unknown): boolean { return typeof left === "string" && typeof right === "string" && /^\d+$/.test(left) && /^\d+$/.test(right) && BigInt(left) < BigInt(right) }
function object(value: unknown): Row | null { return value && typeof value === "object" && !Array.isArray(value) ? value as Row : null }
function validDate(value: unknown): value is Date { return value instanceof Date && Number.isFinite(value.getTime()) }
function settledSessionStatus(value: unknown): value is typeof SETTLED_SESSION_STATUSES[number] {
  return typeof value === "string" && (SETTLED_SESSION_STATUSES as readonly string[]).includes(value)
}
function date(value: unknown): Date | null { const parsed = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null; return parsed && validDate(parsed) ? parsed : null }
function validId(value: unknown): value is string { return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value) }
