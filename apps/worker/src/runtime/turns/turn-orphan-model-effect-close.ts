import type { ExecutionOwnerFence, TurnExecutionOwnerFence } from "../execution-owner.js"
import { turnEngineTenantTransaction, type TurnEnginePool, type TurnEngineQueryClient } from "./turn-engine-owner-sql.js"
import { orphanModelStartWitnessLocator, verifyOrphanModelStartWitness, type OrphanModelStartFacts } from "./turn-orphan-model-start-binding.js"
import type { TurnLease } from "./lease.js"

type Committed = NonNullable<ReturnType<typeof import("./turn-orphan-model-start-authority.js").consumeCommittedOrphanModelStart>>
type Pending = { invalidated: boolean; pool: TurnEnginePool; identity: TurnExecutionOwnerFence; stepId: string; committed?: Committed }
type Writer = { pool: TurnEnginePool; identity: TurnExecutionOwnerFence; signal?: AbortSignal; pending?: Pending }
const stores = new WeakMap<object, TurnEnginePool>(), writers = new WeakMap<object, Writer>()
const pendingByPool = new WeakMap<object, Map<string, Pending>>()
const fences = new WeakSet<Error>()
const key = (v: Pick<TurnLease, "userId" | "sessionId" | "turnId" | "ownerId" | "leaseVersion">) => JSON.stringify([v.userId, v.sessionId, v.turnId, v.ownerId, v.leaseVersion])

export function createOrphanModelEffectFence(cause?: unknown): Error {
  const error = new Error("orphan_model_effect_unavailable", { cause }); fences.add(error); return error
}
export function isOrphanModelEffectFence(error: unknown): boolean { return error instanceof Error && fences.has(error) }
export function bindOrphanModelEffectStore<T extends object>(store: T, pool: TurnEnginePool, enabled: boolean): T {
  if (enabled) { const append = Reflect.get(store, "appendEvent"); if (typeof append !== "function") throw createOrphanModelEffectFence(); stores.set(append, pool) }
  return store
}
export function inheritOrphanModelEffectStore<T extends object>(bound: T, source: object): T {
  const sourceAppend = Reflect.get(source, "appendEvent"), pool = typeof sourceAppend === "function" ? stores.get(sourceAppend) : undefined
  if (pool) { const append = Reflect.get(bound, "appendEvent"); if (typeof append !== "function") throw createOrphanModelEffectFence(); stores.set(append, pool) }
  return bound
}
export function prepareOrphanModelEffectWriter(writer: object, store: object, identity: ExecutionOwnerFence, signal?: AbortSignal): void {
  const append = Reflect.get(store, "appendEvent"), pool = typeof append === "function" ? stores.get(append) : undefined
  if (!pool) return
  if (identity.kind !== "turn" || identity.taskId !== identity.rootTaskId) throw createOrphanModelEffectFence()
  writers.set(writer, { pool, identity, signal })
}
export function isOrphanModelEffectPending(pool: TurnEnginePool, lease: TurnLease): boolean {
  return pendingByPool.get(pool)?.has(key(lease)) === true
}
export function invalidateOrphanModelEffectPending(pool: TurnEnginePool, lease: TurnLease): void {
  const map = pendingByPool.get(pool), id = key(lease), current = map?.get(id)
  if (current) { current.invalidated = true; map!.delete(id) }
}
function release(entry: Pending): void {
  const map = pendingByPool.get(entry.pool), id = key(entry.identity)
  if (map?.get(id) === entry) map.delete(id)
}
function matches(f: OrphanModelStartFacts, identity: TurnExecutionOwnerFence, stepId: string): boolean {
  return f.userId === identity.userId && f.sessionId === identity.sessionId && f.turnId === identity.turnId
    && f.rootTaskId === identity.rootTaskId && f.rootAttempt === 1 && f.stepId === stepId
    && f.leaseOwnerId === identity.ownerId && f.leaseVersion === identity.leaseVersion
}
export async function appendWithOrphanModelEffect<T>(writer: object, type: string, stepId: string, operation: () => Promise<T>): Promise<T> {
  const bound = writers.get(writer)
  if (!bound || type !== "model.started") return operation()
  if (bound.signal?.aborted || bound.pending || !stepId) throw createOrphanModelEffectFence()
  let map = pendingByPool.get(bound.pool)
  if (!map) { map = new Map(); pendingByPool.set(bound.pool, map) }
  const id = key(bound.identity)
  if (map.has(id)) throw createOrphanModelEffectFence()
  const entry: Pending = { invalidated: false, pool: bound.pool, identity: bound.identity, stepId }
  bound.pending = entry; map.set(id, entry)
  let receipt: T
  try { receipt = await operation() }
  catch (error: unknown) {
    let retired = false
    try {
      const { readCommittedAgendaRetirement } = await import("./turn-committed-agenda-supersession.js")
      const { isTurnStateRefreshRetryError } = await import("./turn-execution-question.js")
      retired = !!readCommittedAgendaRetirement(error) || isTurnStateRefreshRetryError(error)
    } catch { throw createOrphanModelEffectFence(error) }
    if (retired) { release(entry); bound.pending = undefined; throw error }
    throw createOrphanModelEffectFence(error)
  }
  let committed: Committed | undefined
  try { const { consumeCommittedOrphanModelStart } = await import("./turn-orphan-model-start-authority.js"); committed = consumeCommittedOrphanModelStart(receipt) }
  catch (error: unknown) { throw createOrphanModelEffectFence(error) }
  if (!committed || committed.pool !== bound.pool || !matches(committed.facts, bound.identity, stepId)
    || entry.invalidated || bound.signal?.aborted) throw createOrphanModelEffectFence()
  entry.committed = committed
  return receipt
}

async function verify(client: TurnEngineQueryClient, identity: TurnExecutionOwnerFence, facts: OrphanModelStartFacts): Promise<string> {
  const { lockTaskGraphScope } = await import("../subagents/task-graph-pg-state.js")
  await lockTaskGraphScope(client, { userId: identity.userId, sessionId: identity.sessionId, turnId: identity.turnId,
    rootTaskId: identity.rootTaskId, parentTaskId: identity.rootTaskId, parentAttemptCount: 1, stepId: facts.stepId,
    turnLeaseOwner: identity.ownerId, turnLeaseVersion: identity.leaseVersion, parentLeaseOwner: identity.ownerId }, true)
  const tx = await client.query<{ xid: string; userId: string }>(`SELECT pg_current_xact_id()::text AS "xid", current_setting('app.user_id',true) AS "userId"`)
  if (tx.rows.length !== 1 || !tx.rows[0]?.xid || tx.rows[0]?.userId !== identity.userId) throw createOrphanModelEffectFence()
  const row = await client.query<{ leaseStartedAt: Date }>(`SELECT turn."leaseStartedAt" FROM "agent_turns" AS turn
    JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId" AND root."sessionId"=turn."sessionId" AND root."turnId"=turn."id"
    JOIN "agent_events" AS event ON event."sessionId"=turn."sessionId" AND event."turnId"=turn."id" AND event."taskId"=turn."rootTaskId"
    JOIN "agent_steps" AS step ON step."sessionId"=turn."sessionId" AND step."turnId"=turn."id" AND step."taskId"=turn."rootTaskId"
    WHERE turn."sessionId"=$1 AND turn."id"=$2 AND turn."userId"=$3 AND turn."rootTaskId"=$4
      AND turn."source"='user' AND turn."executionMode"='canonical_task_graph'
      AND root."id"=root."rootTaskId" AND root."parentTaskId" IS NULL
      AND turn."leaseOwnerId"=$5 AND turn."leaseVersion"=$6 AND turn."status"='in_progress' AND turn."leaseExpiresAt">clock_timestamp()
      AND event."id"=$7 AND event."type"='model.started' AND event."actor"='orchestrator' AND event."itemId" IS NULL
      AND event."correlationId"=$8 AND event."idempotencyKey"=$9 AND step."id"=$8 AND step."attempt"=1 AND step."status"='streaming' LIMIT 2`,
  [identity.sessionId, identity.turnId, identity.userId, identity.rootTaskId, identity.ownerId, identity.leaseVersion,
    facts.modelStartedEventId, facts.stepId, `turn:${identity.turnId}:event:model-started:${facts.stepId}`])
  if (row.rows.length !== 1 || !(row.rows[0]?.leaseStartedAt instanceof Date) || row.rows[0].leaseStartedAt.toISOString() !== facts.leaseStartedAt) throw createOrphanModelEffectFence()
  const secret = process.env.AGENT_WORKER_SECRET, locator = orphanModelStartWitnessLocator(facts, secret)
  if (!locator) throw createOrphanModelEffectFence()
  const witness = await client.query(`SELECT "id","topic","aggregateId","idempotencyKey","payload" FROM "agent_outbox"
    WHERE "id"=$1 OR "idempotencyKey"=$2 LIMIT 2 FOR SHARE`, [locator.id, locator.idempotencyKey])
  if (witness.rows.length !== 1 || !verifyOrphanModelStartWitness(witness.rows[0], facts, secret)) throw createOrphanModelEffectFence()
  return tx.rows[0]!.xid
}
export async function closeOrphanModelEffectForStep(writer: object, stepId: string): Promise<void> {
  const bound = writers.get(writer)
  if (!bound) return
  const entry = bound.pending, committed = entry?.committed
  if (entry) entry.committed = undefined
  if (!entry || !committed || entry.stepId !== stepId || entry.invalidated || bound.signal?.aborted) throw createOrphanModelEffectFence()
  try {
    await turnEngineTenantTransaction(entry.pool, entry.identity.userId, async client => {
      const xid = await verify(client, entry.identity, committed.facts)
      if (entry.invalidated || bound.signal?.aborted || !await committed.close(client, committed.facts)) throw createOrphanModelEffectFence()
      if (await verify(client, entry.identity, committed.facts) !== xid) throw createOrphanModelEffectFence()
      if (entry.invalidated || bound.signal?.aborted) throw createOrphanModelEffectFence()
    }, { requireCommitAcknowledgement: true })
    if (entry.invalidated || bound.signal?.aborted) throw createOrphanModelEffectFence()
    release(entry); bound.pending = undefined
  } catch (error: unknown) { throw isOrphanModelEffectFence(error) ? error : createOrphanModelEffectFence(error) }
}
