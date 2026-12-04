import type { TurnEngineEventInput } from "./turn-engine-types.js"
import { isGuardedTurnEngineTransaction, type TurnEnginePool, type TurnEngineQueryClient } from "./turn-engine-owner-sql.js"
import { orphanModelStartWitnessLocator, ORPHAN_MODEL_START_SCHEMA_VERSION,
  verifyOrphanModelStartWitness, type OrphanModelStartFacts } from "./turn-orphan-model-start-binding.js"
import { consumeNewModelStartReceipt } from "./turn-engine-event-batch.js"

const brand: unique symbol = Symbol("OrphanModelStartAuthority")
export type OrphanModelStartAuthority = Readonly<{ [brand]: true }>
type Register = (client: TurnEngineQueryClient, facts: OrphanModelStartFacts) => Promise<boolean>
type Close = (client: TurnEngineQueryClient, facts: OrphanModelStartFacts) => Promise<boolean>
type CommittedStart = Readonly<{ pool: TurnEnginePool; facts: OrphanModelStartFacts; close: Close }>
const ports = new WeakMap<object, Readonly<{ pool: TurnEnginePool; register: Register; close?: Close }>>()
const pendingStarts = new WeakMap<object, CommittedStart & { client: TurnEngineQueryClient; receipt: object }>()
const committedStarts = new WeakMap<object, CommittedStart>()
const transactions = new WeakMap<object, { pool: TurnEnginePool; authority: OrphanModelStartAuthority;
  client: TurnEngineQueryClient; event: TurnEngineEventInput; xid: string }>()

/** A trusted process may bind its private registrar to exactly one Worker pool. */
export function prepareOrphanModelStartAuthority(pool: TurnEnginePool, register: Register, close?: Close): OrphanModelStartAuthority {
  if (!pool || typeof pool.connect !== "function" || typeof register !== "function" || (close !== undefined && typeof close !== "function")) throw denied()
  const authority = Object.freeze({ [brand]: true as const })
  ports.set(authority, Object.freeze({ pool, register, close }))
  return authority
}

export function assertOrphanModelStartAuthority(pool: TurnEnginePool, authority: unknown): asserts authority is OrphanModelStartAuthority {
  if (!authority || typeof authority !== "object" || ports.get(authority)?.pool !== pool || !ports.get(authority)?.close) throw denied()
}

/** Issue a one-use binding to the same owner and transaction before appending the event. */
export async function beginOrphanModelStartAuthority(pool: TurnEnginePool, authority: OrphanModelStartAuthority,
  client: TurnEngineQueryClient, event: TurnEngineEventInput): Promise<object> {
  assertOrphanModelStartAuthority(pool, authority)
  if (!isGuardedTurnEngineTransaction(pool, client)) throw denied()
  const transaction = await client.query<{ xid: string; userId: string }>(
    `SELECT pg_current_xact_id()::text AS "xid", current_setting('app.user_id',true) AS "userId"`)
  const xid = transaction.rows[0]?.xid
  if (transaction.rows.length !== 1 || !xid || transaction.rows[0]?.userId !== event.owner.userId) throw denied()
  const scope = Object.freeze({})
  transactions.set(scope, { pool, authority, client, event, xid })
  return scope
}

export function revokeOrphanModelStartAuthority(scope: object): void { transactions.delete(scope) }

/** Recheck the real event and signed origin under the already-held owner locks before registration. */
export async function registerOrphanModelStartAuthority(scope: object, client: TurnEngineQueryClient,
  event: TurnEngineEventInput, receipt: unknown): Promise<object> {
  const transaction = transactions.get(scope)
  transactions.delete(scope)
  const owner = event.owner
  if (!transaction || transaction.client !== client || transaction.event !== event
    || !isGuardedTurnEngineTransaction(transaction.pool, client)
    || owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || event.type !== "model.started" || event.itemId !== null
    || event.actor !== undefined || event.idempotencyKey !== `turn:${owner.turnId}:event:model-started:${event.correlationId}`
    || !consumeNewModelStartReceipt(receipt, client, event, transaction.xid)) throw denied()
  assertOrphanModelStartAuthority(transaction.pool, transaction.authority)
  const readLive = () => client.query<{ leaseStartedAt: Date }>(`SELECT turn."leaseStartedAt" FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id"=turn."sessionId" AND session."userId"=turn."userId"
    JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId" AND root."sessionId"=turn."sessionId" AND root."turnId"=turn."id"
    JOIN "agent_steps" AS step ON step."sessionId"=turn."sessionId" AND step."turnId"=turn."id" AND step."taskId"=root."id"
    JOIN "agent_events" AS event ON event."sessionId"=turn."sessionId" AND event."turnId"=turn."id" AND event."taskId"=root."id"
    WHERE turn."sessionId"=$1 AND turn."id"=$2 AND turn."userId"=$3 AND turn."rootTaskId"=$4
      AND session."status" NOT IN ('aborted','archived') AND turn."status"='in_progress' AND turn."source"='user'
      AND turn."executionMode"='canonical_task_graph' AND turn."leaseOwnerId"=$5 AND turn."leaseVersion"=$6
      AND turn."leaseExpiresAt"=$7 AND turn."leaseExpiresAt">clock_timestamp()
      AND root."id"=root."rootTaskId" AND root."parentTaskId" IS NULL AND root."status"='running' AND root."attemptCount"=1
      AND root."leaseOwner"=$5 AND root."leaseExpiresAt">clock_timestamp() AND root."interruptRequestedAt" IS NULL
      AND step."id"=$8 AND step."attempt"=1 AND step."status"='streaming'
      AND event."id"=$9 AND event."type"='model.started' AND event."actor"='orchestrator'
      AND event."itemId" IS NULL AND event."correlationId"=$8 AND event."idempotencyKey"=$10 LIMIT 2`,
  [owner.sessionId, owner.turnId, owner.userId, owner.rootTaskId, owner.ownerId, owner.leaseVersion, owner.leaseExpiresAt,
    event.correlationId, event.id, event.idempotencyKey])
  const saved = await readLive()
  const leaseStartedAt = saved.rows[0]?.leaseStartedAt
  if (saved.rows.length !== 1 || !(leaseStartedAt instanceof Date) || !Number.isFinite(leaseStartedAt.getTime())) throw denied()
  const facts: OrphanModelStartFacts = Object.freeze({ schemaVersion: ORPHAN_MODEL_START_SCHEMA_VERSION, userId: owner.userId,
    sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId, rootAttempt: 1, stepId: event.correlationId,
    modelStartedEventId: event.id, leaseOwnerId: owner.ownerId, leaseVersion: owner.leaseVersion, leaseStartedAt: leaseStartedAt.toISOString() })
  const secret = process.env.AGENT_WORKER_SECRET, locator = orphanModelStartWitnessLocator(facts, secret)
  if (!locator) throw denied()
  const witness = await client.query(`SELECT "id","topic","aggregateId","idempotencyKey","payload" FROM "agent_outbox"
    WHERE "id"=$1 OR "idempotencyKey"=$2 LIMIT 2 FOR SHARE`, [locator.id, locator.idempotencyKey])
  if (witness.rows.length !== 1 || !verifyOrphanModelStartWitness(witness.rows[0], facts, secret)) throw denied()
  const before = await client.query<{ xid: string; userId: string }>(
    `SELECT pg_current_xact_id_if_assigned()::text AS "xid", current_setting('app.user_id',true) AS "userId"`)
  if (before.rows.length !== 1 || before.rows[0]?.xid !== transaction.xid || before.rows[0]?.userId !== owner.userId) throw denied()
  if (await ports.get(transaction.authority)!.register(client, facts) !== true) throw denied()
  const stillLive = await readLive()
  if (stillLive.rows.length !== 1 || !(stillLive.rows[0]?.leaseStartedAt instanceof Date)
    || stillLive.rows[0].leaseStartedAt.getTime() !== leaseStartedAt.getTime()) throw denied()
  const after = await client.query<{ xid: string; userId: string }>(
    `SELECT pg_current_xact_id_if_assigned()::text AS "xid", current_setting('app.user_id',true) AS "userId"`)
  if (after.rows.length !== 1 || after.rows[0]?.xid !== transaction.xid || after.rows[0]?.userId !== owner.userId) throw denied()
  const pending = Object.freeze({}), close = ports.get(transaction.authority)?.close
  if (!close) throw denied()
  if (!receipt || typeof receipt !== "object") throw denied()
  pendingStarts.set(pending, { pool: transaction.pool, client, facts, close, receipt })
  return pending
}

/** Called only after the strict transaction has returned its confirmed COMMIT. */
export function confirmOrphanModelStartCommitted(pending: object, receipt: unknown): void {
  const saved = pendingStarts.get(pending)
  pendingStarts.delete(pending)
  if (!saved || isGuardedTurnEngineTransaction(saved.pool, saved.client) || receipt !== saved.receipt || !receipt || typeof receipt !== "object"
    || !Object.isFrozen(receipt) || Object.keys(receipt).length !== 1 || !("id" in receipt)
    || receipt.id !== saved.facts.modelStartedEventId || committedStarts.has(receipt)) throw denied()
  committedStarts.set(receipt, Object.freeze({ pool: saved.pool, facts: saved.facts, close: saved.close }))
}

export function consumeCommittedOrphanModelStart(receipt: unknown): CommittedStart | undefined {
  if (!receipt || typeof receipt !== "object") return undefined
  const saved = committedStarts.get(receipt)
  committedStarts.delete(receipt)
  return saved
}
function denied(): Error { return new Error("orphan_model_start_authority_unavailable") }
