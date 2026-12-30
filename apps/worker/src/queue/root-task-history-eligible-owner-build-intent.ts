import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, type TenantScope } from "@jobcopilot/agent-protocol"
import type pg from "pg"
import {
  acquireRootTaskHistoryChronologyLock, assertRootTaskHistoryChronologyTransaction,
} from "../runtime/context/root-task-history-chronology-witness.js"
import type { RootTaskHistoryEligibleOwnerBuildIntent } from "../runtime/context/root-task-history-eligible-owner-build-step.js"
import { isEligibleHistoryIdentifier } from "../runtime/context/root-task-history-eligible-run-insert.js"
import { OPEN_SESSION } from "../runtime/session-gate.js"
import { TurnEngineError } from "../runtime/turns/turn-engine-output.js"
import { EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS, rootTaskHistoryExplicitObjectiveTurnPredicate } from "../runtime/context/root-task-history-origin.js"
import {
  bindRootTaskHistoryEligibleOwnerBuildJob, ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME,
  restoreRootTaskHistoryEligibleOwnerBuildIntentBinding,
  bindExplicitObjectiveRootTaskHistoryEligibleOwnerBuildJob,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2, type RootTaskHistoryEligibleOwnerBuildJobBinding,
} from "./root-task-history-eligible-owner-build-job.js"
import {
  rootTaskHistoryEligibleOwnerBuildJobStartAnchor, sameRootTaskHistoryEligibleOwnerBuildJobPayload,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3,
} from "./root-task-history-eligible-owner-build-job-wire.js"
import {
  isTrustedExplicitObjectiveV3RootTaskHistoryOwnerBuildStartAnchorFor, isTrustedRootTaskHistoryOwnerBuildStartAnchorFor,
  parseRootTaskHistoryOwnerBuildStartAnchorIdentity,
  readRootTaskHistoryOwnerBuildStartAnchor, type RootTaskHistoryOwnerBuildStartAnchor,
  type RootTaskHistoryOwnerBuildStartAnchorIdentity,
} from "./root-task-history-owner-build-start-anchor.js"

export const ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_INTENT_TOPIC = "agent.root-task-history.owner-build.intent.v1"
const TOPIC = ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_INTENT_TOPIC
const JOB_ID_PREFIX = ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME + "-"
const PLANNING_INTENT = JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT)
const TENANT = `NULLIF(current_setting('app.user_id', true), '')`
function planningSession(intentPredicate: string): string {
  return `${OPEN_SESSION} AND EXISTS (SELECT 1 FROM "agent_turns" AS turn
    WHERE turn."sessionId"=session."id" AND turn."userId"=session."userId" AND ${intentPredicate})`
}
const SAVEPOINT = "root_task_history_owner_build_intent"
const activeWrites = new WeakSet<Queryable>()
const UNAVAILABLE = Object.freeze({ status: "unavailable" as const })
const CONFLICT = Object.freeze({ status: "conflict" as const })

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type Publication = "pending" | "published"
type StoredIntent = Readonly<{ sessionId: string; publication: Publication; payload: unknown }>
type BuildBinding = RootTaskHistoryEligibleOwnerBuildJobBinding
type IntentReceipt = typeof UNAVAILABLE | typeof CONFLICT | Readonly<{
  status: "exact"; sessionId: string; publication: Publication; jobId: string; replayed: boolean
}>
type ReadIntent = typeof UNAVAILABLE | Readonly<{
  status: "exact"; sessionId: string; publication: Publication; binding: BuildBinding
}>

function conflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history owner build intent could not be verified.")
}
function canonicalId(value: unknown): value is string {
  return isEligibleHistoryIdentifier(value) && Buffer.from(value, "utf8").toString("utf8") === value
}
function rowId(jobId: string): string { return "agent-outbox-" + jobId }
function idempotencyKey(jobId: string, sessionId: string): string {
  // The row ID deduplicates all Sessions; the key also seals the original anchor.
  return TOPIC + ":" + createHash("sha256").update(JSON.stringify([jobId, sessionId])).digest("hex")
}

function bind(scope: TenantScope, intent: RootTaskHistoryEligibleOwnerBuildIntent,
  anchor?: RootTaskHistoryOwnerBuildStartAnchor, explicit = false): BuildBinding | undefined {
  try {
    return explicit && anchor ? bindExplicitObjectiveRootTaskHistoryEligibleOwnerBuildJob(scope, intent, anchor)
      : anchor === undefined ? bindRootTaskHistoryEligibleOwnerBuildJob(scope, intent)
        : bindRootTaskHistoryEligibleOwnerBuildJob(scope, intent, anchor)
  } catch (error) {
    if (error instanceof TypeError && error.message === "root_task_history_owner_build_binding_invalid") return undefined
    throw error
  }
}

async function currentTenant(client: Queryable, userId: string): Promise<boolean> {
  const result = await client.query<Row>(`SELECT ${TENANT} AS "userId", current_setting('transaction_isolation') AS isolation`)
  const row = result.rows[0]
  return result.rowCount === 1 && result.rows.length === 1 && row?.userId === userId && row.isolation === "read committed"
}

async function approvedSession(client: Queryable, binding: BuildBinding, sessionId: string,
  anchor?: RootTaskHistoryOwnerBuildStartAnchor, explicitObjectiveV3 = binding.data.schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3): Promise<boolean> {
  const { userId, expectedConsentVersion } = binding.data
  const lock = await acquireRootTaskHistoryChronologyLock(client, userId)
  await assertRootTaskHistoryChronologyTransaction(client, userId, lock)
  if (anchor && (anchor.sessionId !== sessionId || !isTrustedRootTaskHistoryOwnerBuildStartAnchorFor(client, userId, anchor, lock)
    || explicitObjectiveV3 && !isTrustedExplicitObjectiveV3RootTaskHistoryOwnerBuildStartAnchorFor(client, userId, anchor, lock))) return false
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('applymate:agent-task-history-memory:' || $1::text, 0))", [userId])
  const consent = await client.query<Row>(`SELECT "id","agentTaskHistoryMemoryEnabled","agentTaskHistoryMemoryConsentVersion"
    FROM "User" WHERE "id"=$1 AND "id"=${TENANT}`, [userId])
  const owner = consent.rows[0]
  if (consent.rowCount !== consent.rows.length || consent.rows.length > 1) throw conflict()
  if (owner?.id !== userId || owner.agentTaskHistoryMemoryEnabled !== true
    || owner.agentTaskHistoryMemoryConsentVersion !== expectedConsentVersion) return false

  const intentPredicate = explicitObjectiveV3 ? rootTaskHistoryExplicitObjectiveTurnPredicate("$3", "$4")
    : `turn."source"='user' AND turn."executionMode"='canonical_task_graph' AND turn."input"->'intent'=$3::jsonb`
  const result = await client.query<Row>(`SELECT session."id",session."userId" FROM "agent_sessions" AS session
    WHERE session."id"=$1 AND session."userId"=$2 AND session."userId"=${TENANT} AND ${planningSession(intentPredicate)}
    FOR SHARE OF session`, [sessionId, userId, PLANNING_INTENT, ...(explicitObjectiveV3 ? [EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS] : [])])
  if (result.rowCount !== result.rows.length || result.rows.length > 1) throw conflict()
  return result.rows[0]?.id === sessionId && result.rows[0]?.userId === userId
}

async function readStoredIntent(client: Queryable, userId: string, jobId: string,
  lockedSessionId?: string): Promise<StoredIntent | undefined> {
  const values = [rowId(jobId), userId, PLANNING_INTENT, TOPIC, lockedSessionId ?? null,
    ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3, EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS]
  const sessionFence = lockedSessionId === undefined ? "AND $5::text IS NULL" : 'AND session."id"=$5 FOR SHARE OF session'
  const v3Intent = rootTaskHistoryExplicitObjectiveTurnPredicate("$3", "$7")
  const intentPredicate = `(intent."payload"->>'schemaVersion'=$6 AND ${v3Intent}
    OR intent."payload"->>'schemaVersion' IS DISTINCT FROM $6 AND turn."source"='user'
      AND turn."executionMode"='canonical_task_graph' AND turn."input"->'intent'=$3::jsonb)`
  const result = await client.query<Row>(`SELECT intent."id",intent."topic",intent."aggregateId",intent."idempotencyKey",
    intent."payload",intent."publishedAt" IS NOT NULL AS "published",session."userId"
    FROM "agent_outbox" AS intent JOIN "agent_sessions" AS session ON session."id"=intent."aggregateId"
    WHERE intent."id"=$1 AND session."userId"=$2 AND session."userId"=${TENANT}
      AND current_setting('transaction_isolation')='read committed'
      AND ${planningSession(intentPredicate)} AND intent."topic"=$4 ${sessionFence}`, values)
  if (result.rowCount !== result.rows.length || result.rows.length > 1) throw conflict()
  const row = result.rows[0]
  if (!row || row.id !== rowId(jobId) || row.topic !== TOPIC || row.userId !== userId || !canonicalId(row.aggregateId)
    || (lockedSessionId !== undefined && row.aggregateId !== lockedSessionId)
    || row.idempotencyKey !== idempotencyKey(jobId, row.aggregateId) || typeof row.published !== "boolean") return undefined
  return { sessionId: row.aggregateId, publication: row.published ? "published" : "pending", payload: row.payload }
}

async function writeIntent(client: Queryable, binding: BuildBinding, sessionId: string): Promise<IntentReceipt> {
  const { id: jobId, data } = binding
  const id = rowId(jobId)
  if ((await client.query(`SAVEPOINT ${SAVEPOINT}`)).command !== "SAVEPOINT") throw conflict()
  try {
    const inserted = await client.query<Row>(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload")
      VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT DO NOTHING RETURNING "id"`,
    [id, TOPIC, sessionId, idempotencyKey(jobId, sessionId), JSON.stringify(data)])
    if (inserted.command !== "INSERT" || inserted.rowCount !== inserted.rows.length || inserted.rows.length > 1
      || (inserted.rowCount === 1 && inserted.rows[0]?.id !== id)) throw conflict()
    const replayed = inserted.rowCount === 0
    const stored = await readStoredIntent(client, data.userId, jobId)
    const exact = stored && stored.sessionId === sessionId && sameRootTaskHistoryEligibleOwnerBuildJobPayload(stored.payload, data)
    if (!replayed && (!exact || stored.publication !== "pending")) throw conflict()
    if ((await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)).command !== "RELEASE") throw conflict()
    return exact ? { status: "exact", sessionId, publication: stored.publication, jobId, replayed } : CONFLICT
  } catch (error) {
    try {
      if ((await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`)).command !== "ROLLBACK"
        || (await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)).command !== "RELEASE") throw conflict()
    } catch { throw conflict() }
    throw error
  }
}

async function persistBinding(client: Queryable, binding: BuildBinding | undefined, sessionId: string,
  anchor?: RootTaskHistoryOwnerBuildStartAnchor, explicitObjectiveV3 = false): Promise<IntentReceipt> {
  if (!binding) return UNAVAILABLE
  if (activeWrites.has(client)) throw conflict()
  activeWrites.add(client)
  try {
    if (!await currentTenant(client, binding.data.userId)
      || !await approvedSession(client, binding, sessionId, anchor, explicitObjectiveV3)) return UNAVAILABLE
    return await writeIntent(client, binding, sessionId)
  } finally { activeWrites.delete(client) }
}

/** Stage a v1/v2 intent in the caller's tenant transaction before its Session lock. */
export async function persistRootTaskHistoryEligibleOwnerBuildIntent(client: Queryable, scope: TenantScope,
  sessionId: string, intent: RootTaskHistoryEligibleOwnerBuildIntent,
  anchor?: RootTaskHistoryOwnerBuildStartAnchor): Promise<IntentReceipt> {
  if (!canonicalId(sessionId) || (anchor !== undefined && anchor.sessionId !== sessionId)) return UNAVAILABLE
  return persistBinding(client, bind(scope, intent, anchor), sessionId, anchor)
}

/** Stage explicit-objective v3 only from the same-client trusted native-start anchor. */
export async function persistExplicitObjectiveRootTaskHistoryEligibleOwnerBuildIntent(client: Queryable, scope: TenantScope,
  sessionId: string, intent: RootTaskHistoryEligibleOwnerBuildIntent,
  anchor: RootTaskHistoryOwnerBuildStartAnchor): Promise<IntentReceipt> {
  if (!canonicalId(sessionId) || !anchor || anchor.sessionId !== sessionId) return UNAVAILABLE
  return persistBinding(client, bind(scope, intent, anchor, true), sessionId, anchor, true)
}

async function readIntent(client: Queryable, scope: TenantScope, jobId: string, lockedSessionId?: string): Promise<ReadIntent> {
  if (!scope || typeof scope !== "object" || Reflect.ownKeys(scope).length !== 1) return UNAVAILABLE
  const prototype = Object.getPrototypeOf(scope), owner = Object.getOwnPropertyDescriptor(scope, "userId")
  const userId: unknown = owner?.value
  if ((prototype !== Object.prototype && prototype !== null) || owner?.enumerable !== true
    || !canonicalId(userId) || typeof jobId !== "string"
    || !jobId.startsWith(JOB_ID_PREFIX) || !/^[0-9a-f]{64}$/.test(jobId.slice(JOB_ID_PREFIX.length))) return UNAVAILABLE
  const stored = await readStoredIntent(client, userId, jobId, lockedSessionId)
  if (!stored) return UNAVAILABLE
  const binding = restoreRootTaskHistoryEligibleOwnerBuildIntentBinding(userId, jobId, stored.payload)
  if (!binding) return UNAVAILABLE
  if (binding.data.schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3
    && binding.data.sourceSessionId !== stored.sessionId) return UNAVAILABLE
  return { status: "exact", sessionId: stored.sessionId, publication: stored.publication, binding }
}

/** Read one committed request on a guarded read-committed tenant client. The build step rechecks consent and generation. */
export async function readRootTaskHistoryEligibleOwnerBuildIntent(client: Queryable, scope: TenantScope,
  jobId: string): Promise<ReadIntent> {
  return readIntent(client, scope, jobId)
}

/** Recheck the original intent only in the build-step transaction, after its chronology and consent locks. */
export async function verifyLockedRootTaskHistoryEligibleOwnerBuildIntent(client: Queryable, scope: TenantScope,
  expected: Readonly<{ sessionId: string; binding: BuildBinding }>): Promise<boolean> {
  if (!expected || !canonicalId(expected.sessionId) || !expected.binding) return false
  const { sessionId, binding } = expected
  const current = await readIntent(client, scope, binding.id, sessionId)
  if (current.status !== "exact" || current.binding.name !== binding.name || current.binding.queueName !== binding.queueName
    || !sameRootTaskHistoryEligibleOwnerBuildJobPayload(binding.data, current.binding.data)) return false
  if (binding.data.schemaVersion !== ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2
    && binding.data.schemaVersion !== ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3) return true
  const userId = binding.data.userId, expectedAnchor = rootTaskHistoryEligibleOwnerBuildJobStartAnchor(binding.data)
  if (!expectedAnchor || expectedAnchor.sessionId !== sessionId) return false
  const lock = await acquireRootTaskHistoryChronologyLock(client, userId)
  const anchor = await readRootTaskHistoryOwnerBuildStartAnchor(client, scope, {
    sessionId, turnId: expectedAnchor.turnId, rootTaskId: expectedAnchor.rootTaskId,
    nativeStartEventId: expectedAnchor.nativeStartEventId,
  }, lock, binding.data.schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3
    ? "explicit-objective-v3" : undefined)
  const actual = anchor && parseRootTaskHistoryOwnerBuildStartAnchorIdentity({
    sessionId: anchor.sessionId, turnId: anchor.turnId, rootTaskId: anchor.rootTaskId,
    nativeStartEventId: anchor.nativeStartEventId, nativeStartEventIdempotencyKey: anchor.nativeStartEventIdempotencyKey,
    nativeStartOutboxId: anchor.nativeStartOutboxId, nativeStartOutboxTopic: anchor.nativeStartOutboxTopic,
    nativeStartOutboxIdempotencyKey: anchor.nativeStartOutboxIdempotencyKey,
    startWitnessEventId: anchor.startWitnessEventId, startWitnessXid8: anchor.startWitnessXid8,
  })
  return !!actual && anchor?.userId === userId && sameAnchorIdentity(actual, expectedAnchor)
}

function sameAnchorIdentity(actual: RootTaskHistoryOwnerBuildStartAnchorIdentity,
  expected: RootTaskHistoryOwnerBuildStartAnchorIdentity): boolean {
  return Object.entries(expected).every(([key, value]) => actual[key as keyof RootTaskHistoryOwnerBuildStartAnchorIdentity] === value)
}

/** Hold the shared owner fences before a relay locks and rechecks its exact outbox row. */
export async function authorizeRootTaskHistoryEligibleOwnerBuildPublication(client: Queryable, scope: TenantScope,
  expected: Readonly<{ sessionId: string; binding: BuildBinding }>): Promise<boolean> {
  if (!expected || !canonicalId(expected.sessionId) || !expected.binding) return false
  if (!scope || typeof scope !== "object" || Reflect.ownKeys(scope).length !== 1) return false
  const prototype = Object.getPrototypeOf(scope), owner = Object.getOwnPropertyDescriptor(scope, "userId")
  if ((prototype !== Object.prototype && prototype !== null) || owner?.enumerable !== true
    || !canonicalId(owner.value) || owner.value !== expected.binding.data.userId) return false
  return await currentTenant(client, owner.value) && await approvedSession(client, expected.binding, expected.sessionId)
}
