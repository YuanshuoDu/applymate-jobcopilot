import { Buffer } from "node:buffer"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, type TenantScope } from "@jobcopilot/agent-protocol"
import type pg from "pg"
import {
  assertRootTaskHistoryChronologyTransaction, parseRootTaskHistoryChronologyXid8,
  readRootTaskHistoryChronologyWitness, type RootTaskHistoryChronologyLock,
} from "../runtime/context/root-task-history-chronology-witness.js"
import { EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS, rootTaskHistoryExplicitObjectiveTurnPredicate } from "../runtime/context/root-task-history-origin.js"
import { isEligibleHistoryIdentifier } from "../runtime/context/root-task-history-eligible-run-insert.js"
import { TurnEngineError } from "../runtime/turns/turn-engine-output.js"

const START_INTENT = JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT)
const ANCHOR_BRAND: unique symbol = Symbol("rootTaskHistoryOwnerBuildStartAnchor")
type Client = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
const trustedAnchors = new WeakMap<object, Readonly<{ client: Client; userId: string; xid8: string; explicitObjectiveV3: boolean }>>()

export type RootTaskHistoryOwnerBuildStartAnchorIdentity = Readonly<{
  sessionId: string
  turnId: string
  rootTaskId: string
  nativeStartEventId: string
  nativeStartEventIdempotencyKey: string
  nativeStartOutboxId: string
  nativeStartOutboxTopic: "agent.events"
  nativeStartOutboxIdempotencyKey: string
  startWitnessEventId: string
  startWitnessXid8: string
}>
export type RootTaskHistoryOwnerBuildStartAnchor = RootTaskHistoryOwnerBuildStartAnchorIdentity & Readonly<{
  userId: string
  readonly [ANCHOR_BRAND]: true
}>
export const ROOT_TASK_HISTORY_OWNER_BUILD_START_ANCHOR_JOB_FIELDS = ["sourceSessionId", "sourceTurnId",
  "sourceRootTaskId", "nativeStartEventId", "nativeStartEventIdempotencyKey", "nativeStartOutboxId",
  "nativeStartOutboxTopic", "nativeStartOutboxIdempotencyKey", "startWitnessEventId", "startWitnessXid8"] as const
export type RootTaskHistoryOwnerBuildStartAnchorJobFields = Readonly<{
  sourceSessionId: string
  sourceTurnId: string
  sourceRootTaskId: string
  nativeStartEventId: string
  nativeStartEventIdempotencyKey: string
  nativeStartOutboxId: string
  nativeStartOutboxTopic: "agent.events"
  nativeStartOutboxIdempotencyKey: string
  startWitnessEventId: string
  startWitnessXid8: string
}>
type Source = Readonly<{ sessionId: string; turnId: string; rootTaskId: string; nativeStartEventId: string }>

function exactRecord(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return (prototype === Object.prototype || prototype === null) && Reflect.ownKeys(value).length === fields.length
    && fields.every(field => {
      const descriptor = Object.getOwnPropertyDescriptor(value, field)
      return descriptor?.enumerable === true && Object.hasOwn(descriptor, "value")
    })
}
function canonicalId(value: unknown): value is string {
  return isEligibleHistoryIdentifier(value) && Buffer.from(value, "utf8").toString("utf8") === value
}
function exactObjectiveIntent(value: unknown): boolean {
  const keys = Object.keys(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT)
  return exactRecord(value, keys) && keys.every(key => Object.is(
    Object.getOwnPropertyDescriptor(value, key)?.value,
    OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT[key as keyof typeof OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT],
  ))
}
function sourceOf(value: unknown): Source | undefined {
  const fields = ["sessionId", "turnId", "rootTaskId", "nativeStartEventId"]
  if (!exactRecord(value, fields) || !fields.every(field => canonicalId(value[field]))) return
  return Object.freeze({ sessionId: value.sessionId as string, turnId: value.turnId as string,
    rootTaskId: value.rootTaskId as string, nativeStartEventId: value.nativeStartEventId as string })
}
function ownerId(scope: TenantScope): string | undefined {
  return exactRecord(scope, ["userId"]) && canonicalId(scope.userId) ? scope.userId : undefined
}
function conflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history start anchor could not be verified.")
}

/** Parse only the closed, bounded source reference carried by a v2 queue envelope. */
export function parseRootTaskHistoryOwnerBuildStartAnchorIdentity(
  value: unknown,
): RootTaskHistoryOwnerBuildStartAnchorIdentity | undefined {
  const fields = ["sessionId", "turnId", "rootTaskId", "nativeStartEventId", "nativeStartEventIdempotencyKey",
    "nativeStartOutboxId", "nativeStartOutboxTopic", "nativeStartOutboxIdempotencyKey", "startWitnessEventId", "startWitnessXid8"]
  if (!exactRecord(value, fields)) return
  const source = sourceOf({ sessionId: value.sessionId, turnId: value.turnId, rootTaskId: value.rootTaskId,
    nativeStartEventId: value.nativeStartEventId })
  if (!source || value.nativeStartEventIdempotencyKey !== `turn:${source.turnId}:event:turn-started`
    || value.nativeStartOutboxId !== `agent-outbox-${source.nativeStartEventId}`
    || value.nativeStartOutboxTopic !== "agent.events"
    || value.nativeStartOutboxIdempotencyKey !== `agent-event:${source.nativeStartEventId}`
    || !canonicalId(value.startWitnessEventId) || parseRootTaskHistoryChronologyXid8(value.startWitnessXid8) === undefined) return
  return Object.freeze({ ...source, nativeStartEventIdempotencyKey: value.nativeStartEventIdempotencyKey as string,
    nativeStartOutboxId: value.nativeStartOutboxId as string, nativeStartOutboxTopic: "agent.events",
    nativeStartOutboxIdempotencyKey: value.nativeStartOutboxIdempotencyKey as string,
    startWitnessEventId: value.startWitnessEventId as string, startWitnessXid8: value.startWitnessXid8 as string })
}

/** Convert an exact flat queue envelope into the shared native-start identity. */
export function rootTaskHistoryOwnerBuildStartAnchorIdentityFromJob(value: unknown): RootTaskHistoryOwnerBuildStartAnchorIdentity | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return
  const fields: Record<string, unknown> = {}
  for (const field of ROOT_TASK_HISTORY_OWNER_BUILD_START_ANCHOR_JOB_FIELDS) {
    const descriptor = Object.getOwnPropertyDescriptor(value, field)
    if (descriptor?.enumerable !== true || !Object.hasOwn(descriptor, "value")) return
    fields[field] = descriptor.value
  }
  return parseRootTaskHistoryOwnerBuildStartAnchorIdentity({
    sessionId: fields.sourceSessionId, turnId: fields.sourceTurnId, rootTaskId: fields.sourceRootTaskId,
    nativeStartEventId: fields.nativeStartEventId,
    nativeStartEventIdempotencyKey: fields.nativeStartEventIdempotencyKey,
    nativeStartOutboxId: fields.nativeStartOutboxId, nativeStartOutboxTopic: fields.nativeStartOutboxTopic,
    nativeStartOutboxIdempotencyKey: fields.nativeStartOutboxIdempotencyKey,
    startWitnessEventId: fields.startWitnessEventId, startWitnessXid8: fields.startWitnessXid8,
  })
}

/** Flatten only the normalized anchor fields into the queue's closed v2 envelope. */
export function rootTaskHistoryOwnerBuildStartAnchorJobFields(
  value: RootTaskHistoryOwnerBuildStartAnchor,
): RootTaskHistoryOwnerBuildStartAnchorJobFields | undefined {
  const identity = parseRootTaskHistoryOwnerBuildStartAnchorIdentity({
    sessionId: value.sessionId, turnId: value.turnId, rootTaskId: value.rootTaskId,
    nativeStartEventId: value.nativeStartEventId,
    nativeStartEventIdempotencyKey: value.nativeStartEventIdempotencyKey,
    nativeStartOutboxId: value.nativeStartOutboxId, nativeStartOutboxTopic: value.nativeStartOutboxTopic,
    nativeStartOutboxIdempotencyKey: value.nativeStartOutboxIdempotencyKey,
    startWitnessEventId: value.startWitnessEventId, startWitnessXid8: value.startWitnessXid8,
  })
  if (!identity) return
  return Object.freeze({ sourceSessionId: identity.sessionId, sourceTurnId: identity.turnId,
    sourceRootTaskId: identity.rootTaskId, nativeStartEventId: identity.nativeStartEventId,
    nativeStartEventIdempotencyKey: identity.nativeStartEventIdempotencyKey,
    nativeStartOutboxId: identity.nativeStartOutboxId, nativeStartOutboxTopic: identity.nativeStartOutboxTopic,
    nativeStartOutboxIdempotencyKey: identity.nativeStartOutboxIdempotencyKey,
    startWitnessEventId: identity.startWitnessEventId, startWitnessXid8: identity.startWitnessXid8 })
}

export function isTrustedRootTaskHistoryOwnerBuildStartAnchor(
  value: unknown,
): value is RootTaskHistoryOwnerBuildStartAnchor {
  return !!value && typeof value === "object" && !Array.isArray(value) && trustedAnchors.has(value)
}
export function isTrustedRootTaskHistoryOwnerBuildStartAnchorFor(
  client: Client, userId: string, value: unknown, lock: RootTaskHistoryChronologyLock,
): value is RootTaskHistoryOwnerBuildStartAnchor {
  if (!lock || !isTrustedRootTaskHistoryOwnerBuildStartAnchor(value)) return false
  const proof = trustedAnchors.get(value)
  return proof?.client === client && proof.userId === userId && proof.xid8 === lock.xid8 && lock.userId === userId
}

export function isTrustedExplicitObjectiveV3RootTaskHistoryOwnerBuildStartAnchorFor(
  client: Client, userId: string, value: unknown, lock: RootTaskHistoryChronologyLock,
): value is RootTaskHistoryOwnerBuildStartAnchor {
  return isTrustedRootTaskHistoryOwnerBuildStartAnchorFor(client, userId, value, lock)
    && trustedAnchors.get(value)?.explicitObjectiveV3 === true
}

/** Lock and prove one exact user-sourced canonical Objective start and its durable broker receipt. */
export async function readRootTaskHistoryOwnerBuildStartAnchor(
  client: Client, scope: TenantScope, sourceValue: unknown, lock: RootTaskHistoryChronologyLock,
  eligibility?: "explicit-objective-v3",
): Promise<RootTaskHistoryOwnerBuildStartAnchor | undefined> {
  const userId = ownerId(scope), source = sourceOf(sourceValue)
  if (!userId || !source || eligibility !== undefined && eligibility !== "explicit-objective-v3") return
  await assertRootTaskHistoryChronologyTransaction(client, userId, lock)
  const explicitObjectiveV3 = eligibility === "explicit-objective-v3"
  const startIntentPredicate = explicitObjectiveV3
    ? rootTaskHistoryExplicitObjectiveTurnPredicate("$5", "$6") : `turn."input"->'intent'=$5::jsonb`
  const startIntentValue = explicitObjectiveV3
    ? `CASE WHEN turn."input" ? 'intent' THEN turn."input"->'intent' ELSE turn."input"->'input'->'intent' END`
    : `turn."input"->'intent'`
  const result = await client.query<Row>(`SELECT session."id" AS "sessionId",session."userId",session."status" AS "sessionStatus",
      turn."id" AS "turnId",turn."userId" AS "turnUserId",turn."source" AS "turnSource",
      turn."executionMode",${startIntentValue} AS "intent",turn."rootTaskId",
      root."id" AS "rootTaskId",root."sessionId" AS "rootSessionId",root."turnId" AS "rootTurnId",
      root."rootTaskId" AS "rootRootTaskId",root."parentTaskId",root."role",root."taskType"
    FROM "agent_sessions" AS session
    JOIN "agent_turns" AS turn ON turn."sessionId"=session."id" AND turn."userId"=session."userId"
    JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId" AND root."sessionId"=session."id"
      AND root."turnId"=turn."id" AND root."rootTaskId"=root."id" AND root."parentTaskId" IS NULL
    WHERE session."id"=$1 AND session."userId"=$2 AND session."userId"=NULLIF(current_setting('app.user_id',true),'')
      AND current_setting('transaction_isolation')='read committed' AND session."status" NOT IN ('aborted','archived')
      AND turn."id"=$3 AND turn."rootTaskId"=$4 AND turn."source"='user'
      AND turn."executionMode"='canonical_task_graph' AND ${startIntentPredicate}
      AND root."id"=$4 AND root."role"='orchestrator' AND root."taskType"='root'
    FOR SHARE OF session,turn,root`, explicitObjectiveV3
    ? [source.sessionId, userId, source.turnId, source.rootTaskId, START_INTENT, EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS]
    : [source.sessionId, userId, source.turnId, source.rootTaskId, START_INTENT])
  if (result.command !== "SELECT" || result.rowCount !== result.rows.length || result.rows.length > 1) throw conflict()
  const row = result.rows[0]
  if (!row || row.sessionId !== source.sessionId || row.userId !== userId || row.sessionStatus === "aborted"
    || row.sessionStatus === "archived" || row.turnId !== source.turnId || row.turnUserId !== userId
    || row.turnSource !== "user" || row.executionMode !== "canonical_task_graph"
    || !exactObjectiveIntent(row.intent) || row.rootTaskId !== source.rootTaskId
    || row.rootSessionId !== source.sessionId || row.rootTurnId !== source.turnId || row.rootRootTaskId !== source.rootTaskId
    || row.parentTaskId !== null || row.role !== "orchestrator" || row.taskType !== "root") return
  const witness = await readRootTaskHistoryChronologyWitness(client, { userId, sessionId: source.sessionId,
    turnId: source.turnId, rootTaskId: source.rootTaskId, boundary: "turn_start", boundaryEventId: source.nativeStartEventId })
  await assertRootTaskHistoryChronologyTransaction(client, userId, lock)
  if (!witness || !canonicalId(witness.eventId) || parseRootTaskHistoryChronologyXid8(witness.xid8) === undefined) return
  const identity = parseRootTaskHistoryOwnerBuildStartAnchorIdentity({ ...source,
    nativeStartEventIdempotencyKey: `turn:${source.turnId}:event:turn-started`,
    nativeStartOutboxId: `agent-outbox-${source.nativeStartEventId}`, nativeStartOutboxTopic: "agent.events",
    nativeStartOutboxIdempotencyKey: `agent-event:${source.nativeStartEventId}`,
    startWitnessEventId: witness.eventId, startWitnessXid8: witness.xid8 })
  if (!identity) throw conflict()
  const anchor = Object.freeze({ userId, ...identity, [ANCHOR_BRAND]: true as const })
  trustedAnchors.set(anchor, { client, userId, xid8: lock.xid8, explicitObjectiveV3 })
  return anchor
}
