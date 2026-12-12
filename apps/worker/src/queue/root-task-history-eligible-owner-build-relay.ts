import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import type { TenantScope } from "@jobcopilot/agent-protocol"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "@jobcopilot/shared"
import type { Job, Queue } from "bullmq"
import type pg from "pg"
import { isEligibleHistoryIdentifier } from "../runtime/context/root-task-history-eligible-run-insert.js"
import { EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION } from "../runtime/context/root-task-history-origin.js"
import {
  authorizeRootTaskHistoryEligibleOwnerBuildPublication,
  readRootTaskHistoryEligibleOwnerBuildIntent,
  verifyLockedRootTaskHistoryEligibleOwnerBuildIntent,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_INTENT_TOPIC,
} from "./root-task-history-eligible-owner-build-intent.js"
import {
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA, ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME, ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE,
  type RootTaskHistoryEligibleOwnerBuildJobBinding, type RootTaskHistoryEligibleOwnerBuildJobData,
} from "./root-task-history-eligible-owner-build-job.js"
import {
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3, sameRootTaskHistoryEligibleOwnerBuildJobPayload as samePayload,
} from "./root-task-history-eligible-owner-build-job-wire.js"
import {
  ownerBuildDispatchQueueName, type NativeExplicitOwnerBuildMode,
} from "./root-task-history-explicit-owner-build-dispatch-mode.js"

const TOPIC = ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_INTENT_TOPIC
const ROW_PREFIX = "agent-outbox-"
const ADD_OPTIONS = {
  attempts: 3,
  backoff: { type: "exponential" as const, delay: 60_000 },
  removeOnComplete: false,
  removeOnFail: false,
}
type Binding = RootTaskHistoryEligibleOwnerBuildJobBinding
type Row = Record<string, unknown>
type OwnerQueue = Pick<Queue<RootTaskHistoryEligibleOwnerBuildJobData>, "add" | "getJob"> & Partial<Pick<Queue, "name">>
type Ready = Readonly<{ status: "pending"; sessionId: string; binding: Binding }>
type Preparation = Ready | Readonly<{ status: "already_published"; jobId: string }> | Readonly<{ status: "unavailable" }>
type Publication = Readonly<{ status: "published" | "already_published"; jobId: string }> | Readonly<{ status: "unavailable" }>
const UNAVAILABLE = Object.freeze({ status: "unavailable" as const })

function userIdOf(scope: TenantScope): string | undefined {
  if (!scope || typeof scope !== "object" || Reflect.ownKeys(scope).length !== 1) return undefined
  const prototype = Object.getPrototypeOf(scope), descriptor = Object.getOwnPropertyDescriptor(scope, "userId")
  const value: unknown = descriptor?.value
  return (prototype === Object.prototype || prototype === null) && descriptor?.enumerable === true
    && isEligibleHistoryIdentifier(value) && Buffer.from(value, "utf8").toString("utf8") === value ? value : undefined
}

async function transaction<T>(pool: Pick<pg.Pool, "connect">, userId: string,
  work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  let commitSent = false, closed = false, discard = false
  try {
    if ((await client.query("BEGIN ISOLATION LEVEL READ COMMITTED")).command !== "BEGIN") throw new Error("owner_build_relay_begin_unconfirmed")
    const tenant = await client.query<{ owner: string }>("SELECT set_config($1, $2, true) AS owner", ["app.user_id", userId])
    if (tenant.rowCount !== 1 || tenant.rows.length !== 1 || tenant.rows[0]?.owner !== userId) throw new Error("owner_build_relay_tenant_unconfirmed")
    const value = await work(client)
    commitSent = true
    if ((await client.query("COMMIT")).command !== "COMMIT") throw new Error("owner_build_relay_commit_unconfirmed")
    closed = true
    return value
  } catch (error: unknown) {
    try { if ((await client.query("ROLLBACK")).command !== "ROLLBACK") discard = true } catch { discard = true }
    if (commitSent && !closed) discard = true
    throw error
  } finally { client.release(discard) }
}

function matchesLane(binding: Binding, queueName: string): boolean {
  const { schemaVersion, semanticsVersion } = binding.data
  if (binding.queueName !== queueName) return false
  return queueName === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME
    ? semanticsVersion === OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION
      && (schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA || schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2)
    : schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3
      && semanticsVersion === EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
}

function queueMatches(queue: OwnerQueue, queueName: string): boolean {
  // Retain the original add/getJob port for legacy callers. V3 requires a named Queue.
  return queue.name === queueName || (queue.name === undefined && queueName === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME)
}

function outboxId(jobId: string): string { return ROW_PREFIX + jobId }
function key(jobId: string, sessionId: string): string {
  return TOPIC + ":" + createHash("sha256").update(JSON.stringify([jobId, sessionId])).digest("hex")
}
function rowMatches(row: Row | undefined, sessionId: string, binding: Binding): row is Row {
  return row?.id === outboxId(binding.id) && row.topic === TOPIC && row.aggregateId === sessionId
    && row.idempotencyKey === key(binding.id, sessionId) && samePayload(row.payload, binding.data)
}

async function prepare(client: pg.PoolClient, scope: TenantScope, jobId: string, queueName: string,
  enqueued?: Ready): Promise<Preparation> {
  const observed = await readRootTaskHistoryEligibleOwnerBuildIntent(client, scope, jobId)
  if (observed.status !== "exact") return UNAVAILABLE
  const { sessionId, binding } = observed
  if (!matchesLane(binding, queueName)) return UNAVAILABLE
  if (enqueued && (sessionId !== enqueued.sessionId || binding.id !== enqueued.binding.id
    || binding.name !== enqueued.binding.name || !samePayload(binding.data, enqueued.binding.data))) return UNAVAILABLE
  if (observed.publication === "published" && queueName === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME) {
    return { status: "already_published", jobId: binding.id }
  }
  const expected = { sessionId, binding }
  if (!await authorizeRootTaskHistoryEligibleOwnerBuildPublication(client, scope, expected)
    || !await verifyLockedRootTaskHistoryEligibleOwnerBuildIntent(client, scope, expected)) return UNAVAILABLE
  const result = await client.query<Row>(`SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload",
    ("publishedAt" IS NOT NULL) AS "published" FROM "agent_outbox"
    WHERE "id"=$1 AND "topic"=$2 AND "aggregateId"=$3 AND "idempotencyKey"=$4 FOR UPDATE`,
  [outboxId(binding.id), TOPIC, sessionId, key(binding.id, sessionId)])
  if (result.rowCount !== result.rows.length || result.rows.length > 1) throw new Error("owner_build_relay_outbox_read_invalid")
  const row = result.rows[0]
  if (!rowMatches(row, sessionId, binding) || typeof row.published !== "boolean") return UNAVAILABLE
  return row.published ? { status: "already_published", jobId: binding.id } : { status: "pending", sessionId, binding }
}

function exactJob(job: Job<RootTaskHistoryEligibleOwnerBuildJobData> | undefined | null, binding: Binding): boolean {
  return job !== undefined && job !== null && job.id === binding.id && job.name === binding.name
    && job.queueName === binding.queueName && job.repeatJobKey === undefined && samePayload(job.data, binding.data)
}

async function ensureQueueAcceptance(queue: OwnerQueue, binding: Binding): Promise<void> {
  if (!queueMatches(queue, binding.queueName)) throw new Error("owner_build_relay_queue_identity_mismatch")
  const existing = await queue.getJob(binding.id)
  if (!queueMatches(queue, binding.queueName)) throw new Error("owner_build_relay_queue_identity_mismatch")
  if (existing !== undefined) {
    if (!exactJob(existing, binding)) throw new Error("owner_build_relay_queue_identity_mismatch")
    return
  }
  const added = await queue.add(binding.name, binding.data, { jobId: binding.id, ...ADD_OPTIONS })
  if (!added || added.id !== binding.id) throw new Error("owner_build_relay_queue_add_unconfirmed")
  const readback = await queue.getJob(binding.id)
  if (!exactJob(readback, binding)) throw new Error("owner_build_relay_queue_readback_mismatch")
}

async function acknowledge(client: pg.PoolClient, ready: Ready): Promise<Publication["status"]> {
  const { binding, sessionId } = ready, id = outboxId(binding.id), idempotencyKey = key(binding.id, sessionId)
  const values = [id, TOPIC, sessionId, idempotencyKey, JSON.stringify(binding.data)]
  const updated = await client.query<Row>(`UPDATE "agent_outbox" SET "publishedAt"=CURRENT_TIMESTAMP,
    "attemptCount"="attemptCount"+1, "lastError"=NULL
    WHERE "id"=$1 AND "topic"=$2 AND "aggregateId"=$3 AND "idempotencyKey"=$4 AND "payload"=$5::jsonb
      AND "publishedAt" IS NULL RETURNING "id"`, values)
  if (updated.rowCount !== updated.rows.length || updated.rows.length > 1) throw new Error("owner_build_relay_ack_invalid")
  if (updated.rowCount === 1 && updated.rows[0]?.id === id) return "published"
  if (updated.rowCount !== 0) throw new Error("owner_build_relay_ack_invalid")
  const reread = await client.query<Row>(`SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload",
    ("publishedAt" IS NOT NULL) AS "published" FROM "agent_outbox"
    WHERE "id"=$1 AND "topic"=$2 AND "aggregateId"=$3 AND "idempotencyKey"=$4`, values.slice(0, 4))
  if (reread.rowCount !== reread.rows.length || reread.rows.length > 1) throw new Error("owner_build_relay_replay_invalid")
  const current = reread.rows[0]
  return rowMatches(current, sessionId, binding) && current.published === true ? "already_published" : "unavailable"
}

/** Publish only the nominated tenant's exact committed intent; recovery discovery is a separate concern. */
export async function publishRootTaskHistoryEligibleOwnerBuildIntent(
  pool: Pick<pg.Pool, "connect">, queue: OwnerQueue, scope: TenantScope, jobId: string, mode?: NativeExplicitOwnerBuildMode,
): Promise<Publication> {
  const userId = userIdOf(scope), queueName = ownerBuildDispatchQueueName(mode)
  if (!userId || !queueName || !queueMatches(queue, queueName)) return UNAVAILABLE
  const prepared = await transaction(pool, userId, client => prepare(client, scope, jobId, queueName))
  if (prepared.status !== "pending") return prepared
  await ensureQueueAcceptance(queue, prepared.binding)
  const status = await transaction(pool, userId, async client => {
    const current = mode === ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE
      ? await prepare(client, scope, jobId, queueName, prepared) : prepared
    if (!queueMatches(queue, queueName)) return "unavailable"
    return current.status === "pending" ? acknowledge(client, current) : current.status
  })
  return status === "unavailable" ? UNAVAILABLE : { status, jobId: prepared.binding.id }
}
