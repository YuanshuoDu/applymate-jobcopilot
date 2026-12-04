import { isDeepStrictEqual } from "node:util"
import type { PoolClient } from "pg"
import { acquireSourceMaterialFence } from "../../db/source-material-fence.js"
import { OPEN_SESSION } from "../session-gate.js"
import type { TurnJobPayload } from "./lease.js"
import { TURN_DISPATCH_TOPIC, turnDispatchKey } from "./recovery-scanner-common.js"

export const ACTIVE_REVIEWED_FILL_DISPATCH_LINK_TOPIC = "agent.reviewed-fill.active-dispatch-link.v1"
export const ACTIVE_REVIEWED_FILL_DISPATCH_LINK_SCHEMA = "agent-harness.v2.active-reviewed-fill-dispatch-link.v1"
const RECLAIM_TOPIC = "agent.reviewed-fill.active-reclaim.v1"
const RECLAIM_SCHEMA = "agent-harness.v2.active-reviewed-fill-reclaim.v1"
const RECOVERY_OWNER_PREFIX = "active-reviewed-fill-recovery:"
const MAX_INT = 2_147_483_647
type Client = Pick<PoolClient, "query">
type Row = Record<string, unknown>

/** Structural seam for V5's validated, immutable first-link reader result. */
export type ActiveReviewedFillReclaimBasis = Readonly<{
  outboxId: string; idempotencyKey: string
  receipt: Readonly<Record<string, unknown> & {
    schemaVersion: typeof RECLAIM_SCHEMA
    userId: string; sessionId: string; turnId: string; rootTaskId: string; turnOwnerId: string
    queuedStatus: "queued"; queuedLeaseOwnerId: null; queuedLeaseStartedAt: null; queuedLeaseExpiresAt: null
    queuedLeaseVersion: number; queuedRevision: number
    priorDispatchId: string; priorDispatchKey: string; priorDispatchOwnerId: string
    priorDispatchAttemptCount: number; priorDispatchPublishedAt: string
  }>
}>

export type ActiveReviewedFillDispatchLink = Readonly<{
  schemaVersion: typeof ACTIVE_REVIEWED_FILL_DISPATCH_LINK_SCHEMA; state: "armed"
  reclaimOutboxId: string; reclaimIdempotencyKey: string
  userId: string; sessionId: string; turnId: string; rootTaskId: string; turnOwnerId: string
  queuedStatus: "queued"; queuedLeaseOwnerId: null; queuedLeaseStartedAt: null; queuedLeaseExpiresAt: null
  queuedLeaseVersion: number; queuedRevision: number
  priorDispatchId: string; priorDispatchKey: string; priorDispatchOwnerId: string
  priorDispatchAttemptCount: number; priorDispatchPublishedAt: string
  dispatchId: string; dispatchKey: string; dispatchOwnerId: string; dispatchGeneration: number
}>

/** Stages one deterministic dispatch generation; caller owns the transaction. */
export async function armActiveReviewedFillDispatchLink(client: Client, basis: ActiveReviewedFillReclaimBasis)
  : Promise<ActiveReviewedFillDispatchLink | null> {
  const receipt = basis?.receipt
  if (!validBasis(basis)) return null
  await client.query("SELECT set_config('app.user_id',$1,true)", [receipt.userId])
  await acquireSourceMaterialFence(client as PoolClient, [receipt.userId])
  if (!await hasCurrentQueuedTurn(client, receipt) || !await hasExactReclaimReceipt(client, basis)) return null

  const key = activeReviewedFillDispatchLinkKey(basis.outboxId)
  const existing = await readLink(client, key, basis.outboxId, receipt.sessionId)
  if (existing.kind === "invalid") return null
  if (existing.kind === "valid") {
    const expected = linkFromBasis(basis, activeReviewedFillRecoveryOwner(basis.outboxId), existing.link.dispatchGeneration)
    if (!isDeepStrictEqual(existing.link, expected)) return null
    return dispatchMatchesLink(await readDispatch(client, existing.link.dispatchKey), existing.link) ? existing.link : null
  }

  const previous = await readDispatch(client, receipt.priorDispatchKey)
  if (!dispatchMatchesBasis(previous, receipt)) return null
  const ownerId = activeReviewedFillRecoveryOwner(basis.outboxId)
  const payload: TurnJobPayload = { turnId: receipt.turnId, sessionId: receipt.sessionId, ownerId }
  const updated = await client.query<Row>([
    'UPDATE "agent_outbox"',
    'SET "payload"=$1::jsonb,"publishedAt"=NULL,"lastError"=NULL,"attemptCount"="attemptCount"+1',
    'WHERE "id"=$2 AND "topic"=$3 AND "aggregateId"=$4 AND "idempotencyKey"=$5',
    'AND "payload"=$6::jsonb AND "attemptCount"=$7 AND "publishedAt"=$8 AND "lastError" IS NULL',
    'RETURNING "id","attemptCount"',
  ].join("\n"), [JSON.stringify(payload), receipt.priorDispatchId, TURN_DISPATCH_TOPIC, receipt.sessionId, receipt.priorDispatchKey,
    JSON.stringify(previous.rows[0]!.payload), receipt.priorDispatchAttemptCount, new Date(receipt.priorDispatchPublishedAt)])
  if (updated.rowCount === 0 && updated.rows.length === 0) return null
  const generation = updated.rows[0]?.attemptCount
  if (updated.rowCount !== 1 || updated.rows.length !== 1 || updated.rows[0]?.id !== receipt.priorDispatchId
    || !counter(generation, 1) || generation !== receipt.priorDispatchAttemptCount + 1) {
    throw new Error("active_reviewed_fill_dispatch_link_write_ambiguous")
  }

  const link = linkFromBasis(basis, ownerId, generation)
  const identity = activeReviewedFillDispatchLinkIdentity(basis.outboxId, receipt.sessionId)
  await client.query([
    'INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload")',
    'VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT ("idempotencyKey") DO NOTHING',
  ].join("\n"), [identity.id, identity.topic, identity.aggregateId, identity.idempotencyKey, JSON.stringify(link)])
  const stored = await readLink(client, identity.idempotencyKey, basis.outboxId, receipt.sessionId)
  if (stored.kind !== "valid" || !isDeepStrictEqual(stored.link, link)) {
    throw new Error("active_reviewed_fill_dispatch_link_write_ambiguous")
  }
  return stored.link
}

export function activeReviewedFillDispatchLinkKey(reclaimOutboxId: string): string {
  return "active-reviewed-fill-dispatch-link:v1:" + reclaimOutboxId
}

/** Stable only for this immutable reclaim; it carries no claim authority by itself. */
export function activeReviewedFillRecoveryOwner(reclaimOutboxId: string): string {
  return RECOVERY_OWNER_PREFIX + reclaimOutboxId
}

/** A routing hint only; the transaction must still prove the exact reclaim and dispatch. */
export function isActiveReviewedFillRecoveryOwner(ownerId: string): boolean {
  return ownerId.startsWith(RECOVERY_OWNER_PREFIX)
}

/** Reads the closed companion after the caller has acquired source, Session, and Turn locks. */
export async function readActiveReviewedFillDispatchLinkForClaim(
  client: Client, basis: ActiveReviewedFillReclaimBasis,
): Promise<ActiveReviewedFillDispatchLink | null> {
  if (!validBasis(basis)) return null
  const found = await readLink(client, activeReviewedFillDispatchLinkKey(basis.outboxId), basis.outboxId, basis.receipt.sessionId)
  if (found.kind !== "valid") return null
  const expected = linkFromBasis(basis, activeReviewedFillRecoveryOwner(basis.outboxId), found.link.dispatchGeneration)
  return isDeepStrictEqual(found.link, expected) ? found.link : null
}

function validBasis(basis: ActiveReviewedFillReclaimBasis): boolean {
  const r = basis?.receipt
  return !!r && validId(basis.outboxId) && validId(basis.idempotencyKey) && r.schemaVersion === RECLAIM_SCHEMA
    && [r.userId, r.sessionId, r.turnId, r.rootTaskId, r.turnOwnerId, r.priorDispatchId, r.priorDispatchKey, r.priorDispatchOwnerId].every(validId)
    && r.queuedStatus === "queued" && r.queuedLeaseOwnerId === null && r.queuedLeaseStartedAt === null && r.queuedLeaseExpiresAt === null
    && counter(r.queuedLeaseVersion, 1) && counter(r.queuedRevision, 1) && counter(r.priorDispatchAttemptCount, 1) && r.priorDispatchAttemptCount < MAX_INT
    && r.priorDispatchOwnerId === r.turnOwnerId && basis.idempotencyKey.startsWith("active-reviewed-fill-reclaim:v1:" + r.turnId + ":")
    && r.priorDispatchKey === turnDispatchKey(r.turnId)
    && canonicalDate(r.priorDispatchPublishedAt) && validId(activeReviewedFillRecoveryOwner(basis.outboxId))
}

async function hasCurrentQueuedTurn(client: Client, r: ActiveReviewedFillReclaimBasis["receipt"]): Promise<boolean> {
  const session = await client.query<Row>([
    'SELECT session."id",session."userId" FROM "agent_sessions" AS session',
    'WHERE session."id"=$1 AND session."userId"=$2 AND ' + OPEN_SESSION + ' FOR UPDATE',
  ].join("\n"), [r.sessionId, r.userId])
  if (session.rows.length !== 1 || session.rows[0]?.id !== r.sessionId || session.rows[0]?.userId !== r.userId) return false
  const turn = await client.query<Row>([
    'SELECT "id","sessionId","userId","rootTaskId","status","source","executionMode",',
    '"leaseOwnerId","leaseStartedAt","leaseExpiresAt","leaseVersion","revision","completedAt"',
    'FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3 FOR UPDATE',
  ].join("\n"), [r.turnId, r.sessionId, r.userId])
  const row = turn.rows[0]
  return turn.rows.length === 1 && row?.id === r.turnId && row.sessionId === r.sessionId && row.userId === r.userId
    && row.rootTaskId === r.rootTaskId && row.status === r.queuedStatus && row.source === "user"
    && row.executionMode === "canonical_task_graph"
    && row.leaseOwnerId === null && row.leaseStartedAt === null && row.leaseExpiresAt === null
    && row.leaseVersion === r.queuedLeaseVersion && row.revision === r.queuedRevision && row.completedAt === null
}

async function hasExactReclaimReceipt(client: Client, basis: ActiveReviewedFillReclaimBasis): Promise<boolean> {
  const { rows } = await client.query<Row>([
    'SELECT "id","topic","aggregateId","idempotencyKey","payload","publishedAt","attemptCount","lastError"',
    'FROM "agent_outbox" WHERE "idempotencyKey"=$1 LIMIT 2',
  ].join("\n"), [basis.idempotencyKey])
  const row = rows[0], r = basis.receipt
  return rows.length === 1 && row?.id === basis.outboxId && row.topic === RECLAIM_TOPIC && row.aggregateId === r.sessionId
    && row.idempotencyKey === basis.idempotencyKey && isDeepStrictEqual(row.payload, r)
    && row.publishedAt === null && row.attemptCount === 0 && row.lastError === null
}

async function readDispatch(client: Client, key: string): Promise<{ rows: Row[] }> {
  return client.query<Row>([
    'SELECT "id","topic","aggregateId","idempotencyKey","payload","publishedAt","attemptCount","lastError"',
    'FROM "agent_outbox" WHERE "idempotencyKey"=$1 LIMIT 2 FOR UPDATE',
  ].join("\n"), [key])
}

function dispatchMatchesBasis(result: { rows: Row[] }, r: ActiveReviewedFillReclaimBasis["receipt"]): boolean {
  const row = result.rows[0]
  return result.rows.length === 1 && row?.id === r.priorDispatchId && row.topic === TURN_DISPATCH_TOPIC
    && row.aggregateId === r.sessionId && row.idempotencyKey === r.priorDispatchKey
    && isDeepStrictEqual(row.payload, { turnId: r.turnId, sessionId: r.sessionId, ownerId: r.priorDispatchOwnerId })
    && row.attemptCount === r.priorDispatchAttemptCount && row.publishedAt instanceof Date
    && row.publishedAt.toISOString() === r.priorDispatchPublishedAt && row.lastError === null
}

function dispatchMatchesLink(result: { rows: Row[] }, link: ActiveReviewedFillDispatchLink): boolean {
  const row = result.rows[0], payload = { turnId: link.turnId, sessionId: link.sessionId, ownerId: link.dispatchOwnerId }
  if (result.rows.length !== 1 || row?.id !== link.dispatchId || row.topic !== TURN_DISPATCH_TOPIC || row.aggregateId !== link.sessionId
    || row.idempotencyKey !== link.dispatchKey || !isDeepStrictEqual(row.payload, payload) || row.lastError !== null) return false
  if (row.attemptCount === link.dispatchGeneration) return row.publishedAt === null
  return row.attemptCount === link.dispatchGeneration + 1 && row.publishedAt instanceof Date
    && Number.isFinite(row.publishedAt.getTime())
}

async function readLink(client: Client, key: string, reclaimOutboxId: string, sessionId: string)
  : Promise<{ kind: "missing" } | { kind: "invalid" } | { kind: "valid"; link: ActiveReviewedFillDispatchLink }> {
  const { rows } = await client.query<Row>([
    'SELECT "id","topic","aggregateId","idempotencyKey","payload","publishedAt","attemptCount","lastError"',
    'FROM "agent_outbox" WHERE "idempotencyKey"=$1 LIMIT 2 FOR UPDATE',
  ].join("\n"), [key])
  if (rows.length === 0) return { kind: "missing" }
  const row = rows[0], link = row?.payload
  return rows.length === 1 && row?.id === "agent-" + key && row.topic === ACTIVE_REVIEWED_FILL_DISPATCH_LINK_TOPIC
    && row.aggregateId === sessionId && row.idempotencyKey === key && row.publishedAt === null && row.attemptCount === 0
    && row.lastError === null && isDispatchLink(link) && link.reclaimOutboxId === reclaimOutboxId
    ? { kind: "valid", link } : { kind: "invalid" }
}

function linkFromBasis(b: ActiveReviewedFillReclaimBasis, ownerId: string, generation: number): ActiveReviewedFillDispatchLink {
  const r = b.receipt
  return Object.freeze({ schemaVersion: ACTIVE_REVIEWED_FILL_DISPATCH_LINK_SCHEMA, state: "armed", reclaimOutboxId: b.outboxId,
    reclaimIdempotencyKey: b.idempotencyKey, userId: r.userId, sessionId: r.sessionId, turnId: r.turnId, rootTaskId: r.rootTaskId,
    turnOwnerId: r.turnOwnerId, queuedStatus: r.queuedStatus, queuedLeaseOwnerId: null, queuedLeaseStartedAt: null, queuedLeaseExpiresAt: null,
    queuedLeaseVersion: r.queuedLeaseVersion, queuedRevision: r.queuedRevision, priorDispatchId: r.priorDispatchId,
    priorDispatchKey: r.priorDispatchKey, priorDispatchOwnerId: r.priorDispatchOwnerId,
    priorDispatchAttemptCount: r.priorDispatchAttemptCount, priorDispatchPublishedAt: r.priorDispatchPublishedAt,
    dispatchId: r.priorDispatchId, dispatchKey: r.priorDispatchKey, dispatchOwnerId: ownerId, dispatchGeneration: generation })
}

function activeReviewedFillDispatchLinkIdentity(reclaimOutboxId: string, sessionId: string) {
  const idempotencyKey = activeReviewedFillDispatchLinkKey(reclaimOutboxId)
  return { id: "agent-" + idempotencyKey, topic: ACTIVE_REVIEWED_FILL_DISPATCH_LINK_TOPIC, aggregateId: sessionId, idempotencyKey }
}

function isDispatchLink(value: unknown): value is ActiveReviewedFillDispatchLink {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const link = value as Record<string, unknown>
  const fields = ["schemaVersion","state","reclaimOutboxId","reclaimIdempotencyKey","userId","sessionId","turnId","rootTaskId","turnOwnerId",
    "queuedStatus","queuedLeaseOwnerId","queuedLeaseStartedAt","queuedLeaseExpiresAt","queuedLeaseVersion","queuedRevision","priorDispatchId",
    "priorDispatchKey","priorDispatchOwnerId","priorDispatchAttemptCount","priorDispatchPublishedAt","dispatchId","dispatchKey","dispatchOwnerId","dispatchGeneration"]
  return Object.keys(link).length === fields.length && fields.every(field => Object.hasOwn(link, field))
    && link.schemaVersion === ACTIVE_REVIEWED_FILL_DISPATCH_LINK_SCHEMA && link.state === "armed"
    && [link.reclaimOutboxId,link.reclaimIdempotencyKey,link.userId,link.sessionId,link.turnId,link.rootTaskId,link.turnOwnerId,
      link.priorDispatchId,link.priorDispatchKey,link.priorDispatchOwnerId,link.dispatchId,link.dispatchKey,link.dispatchOwnerId].every(validId)
    && link.queuedStatus === "queued" && link.queuedLeaseOwnerId === null && link.queuedLeaseStartedAt === null && link.queuedLeaseExpiresAt === null
    && counter(link.queuedLeaseVersion) && counter(link.queuedRevision) && counter(link.priorDispatchAttemptCount, 1)
    && canonicalDate(link.priorDispatchPublishedAt) && counter(link.dispatchGeneration, 1)
    && link.dispatchId === link.priorDispatchId && link.dispatchKey === link.priorDispatchKey
    && link.dispatchOwnerId === activeReviewedFillRecoveryOwner(String(link.reclaimOutboxId))
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value
    && !/[\u0000-\u001f\u007f]/.test(value)
}
function counter(value: unknown, minimum = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= MAX_INT
}
function canonicalDate(value: unknown): value is string {
  if (typeof value !== "string") return false
  const date = new Date(value)
  return Number.isFinite(date.getTime()) && date.toISOString() === value
}
