import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import type { TenantScope } from "@jobcopilot/agent-protocol"
import type { Job, Queue } from "bullmq"
import type pg from "pg"
import { isEligibleHistoryIdentifier } from "../runtime/context/root-task-history-eligible-run-insert.js"
import {
  authorizeRootTaskHistoryEligibleOwnerBuildPublication,
  readRootTaskHistoryEligibleOwnerBuildIntent,
  verifyLockedRootTaskHistoryEligibleOwnerBuildIntent,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_INTENT_TOPIC,
} from "./root-task-history-eligible-owner-build-intent.js"
import type { RootTaskHistoryEligibleOwnerBuildJobBinding, RootTaskHistoryEligibleOwnerBuildJobData } from "./root-task-history-eligible-owner-build-job.js"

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
type OwnerQueue = Pick<Queue<RootTaskHistoryEligibleOwnerBuildJobData>, "add" | "getJob">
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

function samePayload(actual: unknown, expected: Binding["data"]): boolean {
  if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false
  const prototype = Object.getPrototypeOf(actual), fields = Object.entries(expected)
  return (prototype === Object.prototype || prototype === null) && Reflect.ownKeys(actual).length === fields.length
    && fields.every(([key, value]) => {
      const field = Object.getOwnPropertyDescriptor(actual, key)
      return field?.enumerable === true && Object.hasOwn(field, "value") && Object.is(field.value, value)
    })
}

function outboxId(jobId: string): string { return ROW_PREFIX + jobId }
function key(jobId: string, sessionId: string): string {
  return TOPIC + ":" + createHash("sha256").update(JSON.stringify([jobId, sessionId])).digest("hex")
}
function rowMatches(row: Row | undefined, sessionId: string, binding: Binding): row is Row {
  return row?.id === outboxId(binding.id) && row.topic === TOPIC && row.aggregateId === sessionId
    && row.idempotencyKey === key(binding.id, sessionId) && samePayload(row.payload, binding.data)
}

async function prepare(client: pg.PoolClient, scope: TenantScope, jobId: string): Promise<Preparation> {
  const observed = await readRootTaskHistoryEligibleOwnerBuildIntent(client, scope, jobId)
  if (observed.status !== "exact") return UNAVAILABLE
  const { sessionId, binding } = observed
  if (observed.publication === "published") return { status: "already_published", jobId: binding.id }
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
  const existing = await queue.getJob(binding.id)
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
  pool: Pick<pg.Pool, "connect">, queue: OwnerQueue, scope: TenantScope, jobId: string,
): Promise<Publication> {
  const userId = userIdOf(scope)
  if (!userId) return UNAVAILABLE
  const prepared = await transaction(pool, userId, client => prepare(client, scope, jobId))
  if (prepared.status !== "pending") return prepared
  await ensureQueueAcceptance(queue, prepared.binding)
  const status = await transaction(pool, userId, client => acknowledge(client, prepared))
  return status === "unavailable" ? UNAVAILABLE : { status, jobId: prepared.binding.id }
}
