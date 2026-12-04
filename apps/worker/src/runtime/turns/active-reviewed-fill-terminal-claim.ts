import { isDeepStrictEqual } from "node:util"
import { applicationFillTerminalOnlyReceiptKey } from "@jobcopilot/shared"
import { reviewedFillAccountingTerminalEventDigest } from "@jobcopilot/shared/reviewed-fill-accounting-signature"
import type { Pool, PoolClient } from "pg"
import { acquireRootTaskHistoryChronologyLock, type RootTaskHistoryChronologyLock } from "../context/root-task-history-chronology-witness.js"
import { applicationFillTerminalOnlyRecoveryKey } from "../wakeup/application-fill-terminal-only-recovery-schema.js"
import { createPgApprovalStore } from "../approval/pg-store.js"
import { assertSessionWorkAdmission, isSessionPauseRequestedError } from "../session-gate.js"
import { readApprovedFillSettledTerminalProof, type ApprovedFillSettledTerminalProof } from "./approved-fill-settled-terminal-proof.js"
import { rebindActiveReviewedFillReclaimedRoot } from "./active-reviewed-fill-reclaimed-root.js"
import { readActiveReviewedFillReclaimReceipt, type ActiveReviewedFillReclaimRecord } from "./active-reviewed-fill-reclaim-receipt.js"
import { activeReviewedFillRecoveryOwner, readActiveReviewedFillDispatchLinkForClaim,
  type ActiveReviewedFillDispatchLink } from "./active-reviewed-fill-dispatch-link.js"
import { LeaseUnavailable } from "./lease-transaction.js"
import { parseTurnJobPayload, TURN_MAX_LEASE_MS, type LeasePool, type TurnJobPayload, type TurnLease } from "./lease.js"
import { TURN_DISPATCH_TOPIC, turnDispatchKey, turnJobId } from "./recovery-scanner-common.js"
import { withTurnTerminalTransaction } from "./turn-engine-terminal-transaction.js"
import type { AtomicTurnCompletionResult } from "./turn-engine-types.js"
type Row = Record<string, unknown>
type SettledInput = Parameters<typeof readApprovedFillSettledTerminalProof>[1]
const proofBrand: unique symbol = Symbol("ActiveReviewedFillTerminalTransactionProof")
export type ActiveReviewedFillTerminalTransactionProof = Readonly<{ [proofBrand]: true }>
type ScopedProof = Readonly<{ lease: TurnLease; proof: ApprovedFillSettledTerminalProof; firstTerminalEventDigest: string; reclaim: ActiveReviewedFillReclaimRecord;
  link: ActiveReviewedFillDispatchLink; approvals: SettledInput["approvals"] }>
type ProofCapability = { client: PoolClient; chronologyLock: RootTaskHistoryChronologyLock; scoped: ScopedProof; inspected: boolean }
const proofCapabilities = new WeakMap<object, ProofCapability>()
const MAX_INT = 2_147_483_647
/** Reveals this claim only inside the same canonical terminal client and chronology XID. */
export function inspectActiveReviewedFillTerminalTransactionProof(
  capability: unknown, client: PoolClient, chronologyLock: RootTaskHistoryChronologyLock,
): ScopedProof | undefined {
  if (!capability || typeof capability !== "object") return undefined
  const held = proofCapabilities.get(capability)
  if (!held || held.client !== client || held.chronologyLock !== chronologyLock || chronologyLock.userId !== held.scoped.lease.userId) return undefined
  held.inspected = true
  return held.scoped
}

/** Claims and completes only the linked active reviewed Fill inside one canonical terminal transaction. */
export async function withActiveReviewedFillTerminalClaim(input: Readonly<{
  pool: Pool; payload: TurnJobPayload; jobId: string | undefined; now: Date; leaseMs: number
}>, complete: (client: PoolClient, chronologyLock: RootTaskHistoryChronologyLock,
  capability: ActiveReviewedFillTerminalTransactionProof) => Promise<AtomicTurnCompletionResult>): Promise<AtomicTurnCompletionResult | null> {
  const payload = parseTurnJobPayload(input.payload)
  if (!payload) return null
  const generation = dispatchGeneration(payload.turnId, input.jobId)
  if (generation === undefined || !validDate(input.now) || !validLeaseWindow(input.leaseMs)) return null
  const ownerHint = await readOwnerHint(input.pool, payload)
  if (!ownerHint) return null
  try {
    return await withTurnTerminalTransaction(input.pool, ownerHint.userId,
      { guarded: true, reviewedFillSourceFence: true, requireCommitAcknowledgement: true }, async client => {
      const chronologyLock = await acquireRootTaskHistoryChronologyLock(client, ownerHint.userId)
      const session = await client.query<Row>(`SELECT "id","userId","status" FROM "agent_sessions"
        WHERE "id"=$1 AND "userId"=$2 AND "status"='running' FOR UPDATE`, [payload.sessionId, ownerHint.userId])
      if (session.rows.length !== 1 || session.rows[0]?.id !== payload.sessionId || session.rows[0]?.userId !== ownerHint.userId) throw new LeaseUnavailable()
      await assertSessionWorkAdmission(client, { userId: ownerHint.userId, sessionId: payload.sessionId, turnId: payload.turnId })
      const turns = await client.query<Row>(`SELECT "id","sessionId","userId","rootTaskId","source","executionMode","status",
          "leaseOwnerId","leaseVersion","leaseStartedAt","leaseExpiresAt","revision","completedAt","error"
        FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3 FOR UPDATE`, [payload.turnId, payload.sessionId, ownerHint.userId])
      const turn = turns.rows[0]
      if (turns.rows.length !== 1 || !turn || !queuedTurnMatches(turn, payload, ownerHint, input.now)) throw new LeaseUnavailable()
      const approvals = Object.freeze(createPgApprovalStore(input.pool, { userId: ownerHint.userId }))
      const reclaim = await readActiveReviewedFillReclaimReceipt(client, { userId: ownerHint.userId, sessionId: payload.sessionId, turnId: payload.turnId })
      if (!reclaim || !validReclaim(reclaim, ownerHint, input.now)) throw new LeaseUnavailable()
      const link = await readActiveReviewedFillDispatchLinkForClaim(client, reclaim)
      if (!link || !matchesQueue(link, reclaim, payload, input.jobId!, generation)) throw new LeaseUnavailable()
      if (!queuedCoordinatesMatch(turn, link)) throw new LeaseUnavailable()
      const lease = await claimTurn(client, payload, ownerHint.userId, link, input.now, input.leaseMs)
      if (!lease || !await rebindActiveReviewedFillReclaimedRoot(client, reclaim, lease, input.now)) throw new LeaseUnavailable()
      let firstTerminalEventDigest: string | undefined
      const proof = await readApprovedFillSettledTerminalProof(client, { lease, rootTaskId: reclaim.receipt.rootTaskId,
        applicationTaskId: reclaim.receipt.applicationTaskId, approvalId: reclaim.receipt.approvalId, approvals,
        onTerminalObservation: value => { if (firstTerminalEventDigest !== undefined) throw new LeaseUnavailable(); firstTerminalEventDigest = reviewedFillAccountingTerminalEventDigest(value) ?? "" } })
      if (!proof || !firstTerminalEventDigest || !/^[a-f0-9]{64}$/.test(firstTerminalEventDigest) || !matchesSettledProof(proof, reclaim, lease)) throw new LeaseUnavailable()
      const scoped = Object.freeze({ lease, proof: Object.freeze({ ...proof }), firstTerminalEventDigest, reclaim, link, approvals })
      const token = Object.freeze({ [proofBrand]: true as const })
      proofCapabilities.set(token, { client, chronologyLock, scoped, inspected: false })
      let result: AtomicTurnCompletionResult
      let inspected = false
      try {
        result = await complete(client, chronologyLock, token)
        inspected = proofCapabilities.get(token)?.inspected === true
      }
      finally { proofCapabilities.delete(token) }
      if (!inspected || !isCompletionResult(result) || !await terminalCompletionMatches(client, lease, reclaim, result)) throw new LeaseUnavailable()
      if (!await acknowledgeDispatch(client, link, payload, generation)) throw new LeaseUnavailable()
      return result
    })
  } catch (error: unknown) {
    if (error instanceof LeaseUnavailable || isSessionPauseRequestedError(error)) return null
    throw error
  }
}

async function readOwnerHint(pool: LeasePool, payload: TurnJobPayload): Promise<{ userId: string; rootTaskId: string } | null> {
  const client = await pool.connect()
  try {
    const result = await client.query<Row>(`SELECT session."id" AS "sessionId",turn."id" AS "turnId",session."userId",turn."rootTaskId" FROM "agent_sessions" AS session
    JOIN "agent_turns" AS turn ON turn."sessionId"=session."id" AND turn."userId"=session."userId"
    WHERE session."id"=$1 AND turn."id"=$2 LIMIT 2`, [payload.sessionId, payload.turnId])
    const row = result.rows[0]
    return result.rows.length === 1 && row?.sessionId === payload.sessionId && row?.turnId === payload.turnId
      && validId(row?.userId) && validId(row?.rootTaskId) ? { userId: row.userId, rootTaskId: row.rootTaskId } : null
  } finally { client.release() }
}

async function claimTurn(client: PoolClient, payload: TurnJobPayload, userId: string, link: ActiveReviewedFillDispatchLink,
  now: Date, leaseMs: number): Promise<TurnLease | null> {
  const updated = await client.query<Row>(`UPDATE "agent_turns" AS turn
    SET "status"='in_progress',"leaseOwnerId"=$4,"leaseStartedAt"=$5,
      "leaseExpiresAt"=$5::timestamp(3)+($6*INTERVAL '1 millisecond'),"leaseVersion"=turn."leaseVersion"+1,
      "revision"=turn."revision"+1,"startedAt"=COALESCE(turn."startedAt",$5),"updatedAt"=$5
    FROM "agent_sessions" AS session
    WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND turn."rootTaskId"=$9
      AND turn."status"='queued' AND turn."source"='user' AND turn."executionMode"='canonical_task_graph'
      AND turn."leaseOwnerId" IS NULL AND turn."leaseStartedAt" IS NULL AND turn."leaseExpiresAt" IS NULL
      AND turn."leaseVersion"=$7 AND turn."revision"=$8 AND turn."completedAt" IS NULL AND turn."error" IS NULL
      AND turn."leaseVersion"<$13 AND turn."revision"<$13 AND current_setting('app.user_id',true)=$3
      AND session."id"=turn."sessionId" AND session."userId"=$3 AND session."status"='running'
      AND NOT EXISTS (SELECT 1 FROM "agent_events" AS stopped WHERE stopped."sessionId"=$2 AND stopped."turnId"=$1 AND stopped."type"='turn.interrupted')
      AND NOT EXISTS (SELECT 1 FROM "agent_outbox" AS stopped WHERE stopped."idempotencyKey"=$10)
      AND NOT EXISTS (SELECT 1 FROM "agent_outbox" AS terminal_only WHERE terminal_only."idempotencyKey" IN ($11,$12))
      AND NOT EXISTS (SELECT 1 FROM "agent_events" AS pause WHERE pause."sessionId"=$2 AND pause."turnId"=$1 AND pause."type"='session.pause_requested'
        AND NOT EXISTS (SELECT 1 FROM "agent_events" AS resumed WHERE resumed."sessionId"=$2 AND resumed."turnId"=$1
          AND resumed."type"='session.resume_requested' AND resumed."sequence">pause."sequence"))
    RETURNING turn."id",turn."sessionId",turn."userId",turn."rootTaskId",turn."leaseOwnerId",turn."leaseVersion",
      turn."leaseStartedAt",turn."leaseExpiresAt",turn."revision"`,
  [payload.turnId, payload.sessionId, userId, payload.ownerId, now, leaseMs, link.queuedLeaseVersion, link.queuedRevision,
    link.rootTaskId, `agent-task-graph-stop:${payload.sessionId}:${payload.turnId}`, applicationFillTerminalOnlyReceiptKey(payload.turnId),
    applicationFillTerminalOnlyRecoveryKey(payload.turnId), MAX_INT])
  const row = updated.rows[0]
  if (updated.rowCount !== 1 || updated.rows.length !== 1 || !row || row.id !== payload.turnId || row.sessionId !== payload.sessionId
    || row.userId !== userId || row.rootTaskId !== link.rootTaskId || row.leaseOwnerId !== payload.ownerId
    || row.leaseVersion !== link.queuedLeaseVersion + 1 || row.revision !== link.queuedRevision + 1) return null
  const started = date(row.leaseStartedAt), expires = date(row.leaseExpiresAt)
  if (!started || !expires || started.getTime() !== now.getTime() || expires.getTime() !== now.getTime() + leaseMs) return null
  return Object.freeze({ ...payload, userId, leaseVersion: row.leaseVersion, leaseStartedAt: started, leaseExpiresAt: expires })
}

async function acknowledgeDispatch(client: PoolClient, link: ActiveReviewedFillDispatchLink, payload: TurnJobPayload,
  generation: number): Promise<boolean> {
  const rows = await client.query<Row>(`SELECT "id","topic","aggregateId","idempotencyKey","payload","publishedAt","attemptCount","lastError"
    FROM "agent_outbox" WHERE "id"=$1 AND "topic"=$2 AND "aggregateId"=$3 AND "idempotencyKey"=$4 LIMIT 2 FOR UPDATE`,
  [link.dispatchId, TURN_DISPATCH_TOPIC, link.sessionId, link.dispatchKey])
  const row = rows.rows[0]
  if (rows.rows.length !== 1 || !row || row.id !== link.dispatchId || row.topic !== TURN_DISPATCH_TOPIC
    || row.aggregateId !== link.sessionId || row.idempotencyKey !== turnDispatchKey(link.turnId) || row.idempotencyKey !== link.dispatchKey
    || !isDeepStrictEqual(row.payload, payload) || row.lastError !== null) return false
  if (row.attemptCount === generation + 1) return date(row.publishedAt) !== null
  if (row.attemptCount !== generation || row.publishedAt !== null || generation >= MAX_INT) return false
  const marked = await client.query<Row>(`UPDATE "agent_outbox" SET "publishedAt"=clock_timestamp(),
      "attemptCount"="attemptCount"+1,"lastError"=NULL
    WHERE "id"=$1 AND "topic"=$2 AND "aggregateId"=$3 AND "idempotencyKey"=$4 AND "payload"=$5::jsonb
      AND "attemptCount"=$6 AND "publishedAt" IS NULL AND "lastError" IS NULL RETURNING "id","attemptCount","publishedAt"`,
  [row.id, TURN_DISPATCH_TOPIC, link.sessionId, link.dispatchKey, JSON.stringify(payload), generation])
  return marked.rowCount === 1 && marked.rows.length === 1 && marked.rows[0]?.id === row.id
    && marked.rows[0]?.attemptCount === generation + 1 && date(marked.rows[0]?.publishedAt) !== null
}

function queuedTurnMatches(row: Row, payload: TurnJobPayload, owner: { userId: string; rootTaskId: string }, now: Date): boolean {
  return row.id === payload.turnId && row.sessionId === payload.sessionId && row.userId === owner.userId && row.rootTaskId === owner.rootTaskId
    && row.source === "user" && row.executionMode === "canonical_task_graph" && row.status === "queued" && row.completedAt == null
    && row.error == null && row.leaseOwnerId === null && row.leaseStartedAt == null && row.leaseExpiresAt == null
    && typeof row.leaseVersion === "number" && Number.isSafeInteger(row.leaseVersion) && row.leaseVersion >= 1 && row.leaseVersion < MAX_INT
    && typeof row.revision === "number" && Number.isSafeInteger(row.revision) && row.revision >= 0 && row.revision < MAX_INT && validDate(now)
}

function queuedCoordinatesMatch(row: Row, link: ActiveReviewedFillDispatchLink): boolean {
  return row.rootTaskId === link.rootTaskId && row.status === link.queuedStatus && row.leaseOwnerId === link.queuedLeaseOwnerId
    && row.leaseStartedAt === link.queuedLeaseStartedAt && row.leaseExpiresAt === link.queuedLeaseExpiresAt
    && row.leaseVersion === link.queuedLeaseVersion && row.revision === link.queuedRevision
}

function validReclaim(record: ActiveReviewedFillReclaimRecord, owner: { userId: string; rootTaskId: string }, now: Date): boolean {
  const r = record.receipt, reclaimedAt = date(r.reclaimedAt)
  return r.userId === owner.userId && r.sessionId.length > 0 && r.rootTaskId === owner.rootTaskId && reclaimedAt !== null
    && reclaimedAt <= now && r.queuedStatus === "queued" && r.queuedLeaseOwnerId === null
    && r.queuedLeaseStartedAt === null && r.queuedLeaseExpiresAt === null
}

function matchesQueue(link: ActiveReviewedFillDispatchLink, reclaim: ActiveReviewedFillReclaimRecord, payload: TurnJobPayload,
  jobId: string, generation: number): boolean {
  return link.reclaimOutboxId === reclaim.outboxId && link.reclaimIdempotencyKey === reclaim.idempotencyKey
    && link.userId === reclaim.receipt.userId && link.sessionId === payload.sessionId && link.turnId === payload.turnId
    && link.dispatchOwnerId === activeReviewedFillRecoveryOwner(reclaim.outboxId) && payload.ownerId === link.dispatchOwnerId
    && link.dispatchGeneration === generation && jobId === turnJobId(payload.turnId, generation)
}

function matchesSettledProof(proof: ApprovedFillSettledTerminalProof, reclaim: ActiveReviewedFillReclaimRecord, lease: TurnLease): boolean {
  const r = reclaim.receipt
  return proof.schemaVersion === "agent-harness.v2.approved-fill-settled-terminal-proof.v1" && proof.terminalState === "completed"
    && proof.submittedResponsePresent === true && proof.userId === r.userId && proof.sessionId === r.sessionId
    && proof.fillTurnId === r.fillTurnId && proof.rootTaskId === r.rootTaskId && proof.applicationTaskId === r.applicationTaskId
    && proof.jobId === r.jobId && proof.workerTaskId === r.workerTaskId && proof.fillerTaskId === r.fillerTaskId
    && proof.fillerAttemptCount === r.fillerAttemptCount && proof.sourceTurnId === r.sourceTurnId
    && proof.turnOwnerId === lease.ownerId && proof.turnLeaseVersion === lease.leaseVersion
    && proof.turnLeaseStartedAt === lease.leaseStartedAt.toISOString() && proof.turnLeaseExpiresAt === lease.leaseExpiresAt.toISOString()
    && proof.rootAttemptCount === r.rootAttemptCount && proof.approvalId === r.approvalId
    && proof.approvalScopeHash === r.constraintHash && proof.approvalConsumedAt === r.consumedAt
    && proof.submissionAttemptId === r.reservationId && proof.artifactHash === r.artifactHash
    && proof.executionId === r.executionId && proof.startedEventId === r.startEventId
}

function isCompletionResult(value: unknown): value is AtomicTurnCompletionResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return row.status === "completed" && validId(row.finalItemId) && Array.isArray(row.events)
}
async function terminalCompletionMatches(client: PoolClient, lease: TurnLease, reclaim: ActiveReviewedFillReclaimRecord,
  result: AtomicTurnCompletionResult): Promise<boolean> {
  const events = result.events.filter(event => event?.type === "turn.completed"), event = events[0]
  if (events.length !== 1 || !event || !validId(event.id) || !validId(event.correlationId) || !validId(event.causationId) || event.itemId !== result.finalItemId) return false
  const receipt = reclaim.receipt
  const saved = await client.query<Row>(`SELECT 1 AS "verified" FROM "agent_turns" AS turn
    JOIN "sub_agent_tasks" AS root ON root."id"=$7 AND root."sessionId"=turn."sessionId" AND root."turnId"=turn."id"
      AND root."rootTaskId"=turn."rootTaskId" AND root."attemptCount"=$9 AND root."status"='completed' AND root."leaseOwner" IS NULL
      AND root."leaseExpiresAt" IS NULL AND root."completedAt" IS NOT NULL AND root."interruptRequestedAt" IS NULL
      AND root."closedAt" IS NULL AND root."nextAttemptAt" IS NULL AND root."failureReason" IS NULL AND root."result"->>'status'='completed' AND root."result"->>'finalItemId'=$6
    JOIN "agent_items" AS item ON item."id"=$6 AND item."sessionId"=turn."sessionId" AND item."turnId"=turn."id"
      AND item."taskId"=root."id" AND item."stepId"=$8 AND item."type"='agent_message' AND item."status"='completed' AND item."phase"='final_answer' AND item."revision"=1
    JOIN "agent_events" AS item_event ON item_event."sessionId"=turn."sessionId" AND item_event."turnId"=turn."id"
      AND item_event."taskId"=root."id" AND item_event."itemId"=item."id" AND item_event."type"='item.completed' AND item_event."actor"='orchestrator'
      AND item_event."idempotencyKey"='turn:' || turn."id" || ':event:final-completed:' || item."id" || ':1' AND item_event."payload"->>'itemId'=item."id" AND item_event."payload"->>'status'='completed'
    JOIN "agent_events" AS terminal ON terminal."id"=$4 AND terminal."sessionId"=turn."sessionId" AND terminal."turnId"=turn."id"
      AND terminal."taskId"=root."id" AND terminal."itemId"=item."id" AND terminal."type"='turn.completed' AND terminal."actor"='orchestrator'
      AND terminal."correlationId"=$8 AND terminal."causationId"=item_event."id" AND terminal."causationId"=$11 AND terminal."idempotencyKey"=$5
      AND terminal."payload"->>'turnId'=$1 AND terminal."payload"->>'taskId'=$7 AND terminal."payload"->>'finalItemId'=$6
    WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND turn."rootTaskId"=$7
      AND turn."status"='completed' AND turn."leaseOwnerId" IS NULL AND turn."leaseStartedAt" IS NULL AND turn."leaseExpiresAt" IS NULL
      AND turn."leaseVersion"=$10 AND turn."completedAt" IS NOT NULL AND turn."error" IS NULL LIMIT 2`,
  [lease.turnId, lease.sessionId, lease.userId, event.id, `turn:${lease.turnId}:event:turn-completed`, result.finalItemId,
    receipt.rootTaskId, event.correlationId, receipt.rootAttemptCount, lease.leaseVersion, event.causationId])
  return saved.rows.length === 1 && saved.rows[0]?.verified === 1
}

function dispatchGeneration(turnId: string, jobId: string | undefined): number | undefined {
  if (typeof jobId !== "string" || jobId.length > 2048) return undefined
  const generation = Number(jobId.slice(jobId.lastIndexOf("-") + 1))
  return Number.isSafeInteger(generation) && generation >= 0 && turnJobId(turnId, generation) === jobId ? generation : undefined
}
function validLeaseWindow(value: number): boolean { return Number.isInteger(value) && value >= 1 && value <= TURN_MAX_LEASE_MS }
function validId(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value)
}
function validDate(value: unknown): value is Date { return value instanceof Date && Number.isFinite(value.getTime()) }
function date(value: unknown): Date | null {
  const parsed = typeof value === "string" ? new Date(value) : value
  return validDate(parsed) ? parsed : null
}
