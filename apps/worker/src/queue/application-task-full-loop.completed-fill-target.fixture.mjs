import { createHash } from "node:crypto"
import { COMPLETED_FILL_DISPATCH_TOPIC, lockCompletedFillPrivateSource, matchesCompletedFillPrivateOutbox } from "../db/completed-fill-dispatch-intent.js"
import { inspectQueuedReviewedSubmissionReadiness } from "../db/reviewed-application-submit-pre-arm.js"

const SYNTHETIC_URL = "https://boards.greenhouse.io/example-reviewed-submit/jobs/1"
const IDENTITY_KEYS = "applicationTaskId,constraintHash,fillTurnId,jobId,receiptId,sessionId,userId,workerTaskId"
const OUTBOX_ROW_KEYS = "aggregateId,attemptCount,id,idempotencyKey,payload,publishedAt,topic"

function allowedEnvironment(identity) {
  return process.env.CI === "true" && identity.userId === process.env.APPLICATION_TASK_FULL_LOOP_USER_ID
    && identity.userId.startsWith("full-loop-user-")
    && process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE === "true" && process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true"
    && process.env.DATABASE_URL === process.env.AGENT_RUNTIME_PG_TEST_URL
    && process.env.AGENT_TURN_REDIS_TEST_DISPOSABLE === "true"
    && process.env.REDIS_URL === process.env.AGENT_TURN_REDIS_TEST_URL
    && process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED === "true"
    && process.env.CLOAK_PROXY_URL === "http://127.0.0.1:9443"
}

function exactIdentity(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  try {
    const prototype = Object.getPrototypeOf(value)
    const keys = Reflect.ownKeys(value)
    if ((prototype !== Object.prototype && prototype !== null) || keys.length !== 8
      || keys.some(key => typeof key !== "string") || keys.sort().join(",") !== IDENTITY_KEYS) return false
    const read = key => Object.getOwnPropertyDescriptor(value, key)
    const fields = keys.map(key => read(key))
    return fields.every(field => field?.enumerable === true && "value" in field && typeof field.value === "string"
        && field.value.length > 0 && field.value.length <= 256 && field.value === field.value.trim()
        && !/[\u0000-\u001f\u007f]/.test(field.value))
      && /^[a-f0-9]{64}$/.test(read("constraintHash")?.value)
  } catch { return false }
}

function unavailable() { return new Error("completed_fill_target_unavailable") }

/** Read-only test binder. It returns a target only after all persisted proofs and COMMIT are confirmed. */
export async function bindGuardedCompletedFillTarget(pool, identity) {
  if (!exactIdentity(identity) || !allowedEnvironment(identity) || typeof pool?.connect !== "function") return null
  const digest = createHash("sha256").update(JSON.stringify([identity.applicationTaskId, identity.fillTurnId, identity.receiptId])).digest("hex")
  if (identity.workerTaskId !== `apply-submit-${digest}`) return null

  let client, open = false, beginSent = false, commitSent = false, discard = false
  try {
    client = await pool.connect()
    beginSent = true
    if ((await client.query("BEGIN")).command !== "BEGIN") throw unavailable()
    open = true
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", identity.userId])
    const scope = Object.freeze({ ...identity, turnId: identity.fillTurnId, executionId: "full-loop-target-selection" })
    const readiness = await inspectQueuedReviewedSubmissionReadiness(pool, client, scope, { privateDispatch: true })
    if (readiness?.kind !== "ready" || !await lockCompletedFillPrivateSource(client, scope)) throw unavailable()

    const sourceId = `application-submit-outbox-${digest}`
    const found = await client.query(`SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload", "publishedAt", "attemptCount"
      FROM "agent_outbox" WHERE "id"=$1 AND "topic"=$2 AND "aggregateId"=$3 FOR SHARE`,
    [sourceId, COMPLETED_FILL_DISPATCH_TOPIC, identity.sessionId])
    const row = found.rows[0]
    if (found.rowCount !== 1 || found.rows.length !== 1 || !row
      || Object.keys(row).sort().join(",") !== OUTBOX_ROW_KEYS || row.id !== sourceId
      || row.topic !== COMPLETED_FILL_DISPATCH_TOPIC || row.aggregateId !== identity.sessionId
      || row.idempotencyKey !== `application-submit:${digest}` || row.attemptCount !== 1
      || !(row.publishedAt instanceof Date) || !Number.isFinite(row.publishedAt.getTime())) throw unavailable()

    const currentJob = await client.query(`SELECT "url" FROM "Job" WHERE "id"=$1 AND "userId"=$2 FOR SHARE`, [identity.jobId, identity.userId])
    if (currentJob.rowCount !== 1 || currentJob.rows.length !== 1 || currentJob.rows[0]?.url !== SYNTHETIC_URL) throw unavailable()
    const outboxProof = { id: row.id, topic: row.topic, aggregateId: row.aggregateId, idempotencyKey: row.idempotencyKey, payload: row.payload }
    if (!matchesCompletedFillPrivateOutbox(outboxProof, identity, currentJob.rows[0].url)) throw unavailable()
    const payload = row.payload
    const target = Object.freeze({ ...payload, dispatchTopic: COMPLETED_FILL_DISPATCH_TOPIC,
      submitPayload: Object.freeze({ ...payload.submitPayload }) })

    commitSent = true
    if ((await client.query("COMMIT")).command !== "COMMIT") throw unavailable()
    open = false
    return target
  } catch {
    if (open && !commitSent) {
      const rolledBack = await client.query("ROLLBACK").catch(() => undefined)
      discard = !rolledBack || rolledBack.command !== "ROLLBACK"
    } else if (commitSent || (beginSent && !open)) discard = true
    return null
  } finally { client?.release(discard || undefined) }
}
