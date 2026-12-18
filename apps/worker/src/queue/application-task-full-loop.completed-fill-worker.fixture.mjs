import { createHash } from "node:crypto"
import process from "node:process"
import { COMPLETED_FILL_DISPATCH_TOPIC } from "../db/completed-fill-dispatch-intent.js"
import { REVIEWED_COMPLETED_FILL_URL } from "./application-task-full-loop.reviewed-submit-transport.mjs"

const ADMIN_DATABASE_URL = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"
const REDIS_URL = "redis://127.0.0.1:6379/15"
const ORDINARY_QUEUE_NAME = "apply-tasks"
const PRIVATE_QUEUE_NAME = "apply-completed-fill-v1"
const ORDINARY_LOGIN = "applymate_full_loop_worker"
const PRIVATE_LOGIN = "applymate_full_loop_completed_worker"
const ERROR_PREFIX = "application_task_full_loop_completed_fill_worker_"
const IDENTITY_KEYS = ["applicationTaskId", "userId", "jobId", "sessionId", "fillTurnId", "receiptId", "constraintHash"]
const TARGET_KEYS = [...IDENTITY_KEYS, "workerTaskId", "submitPayload"]
const PAYLOAD_KEYS = [...IDENTITY_KEYS, "operation", "applyUrl", "personaId", "resumePath"]
const OTHER_LIVE_STATES = ["active", "delayed", "prioritized", "waiting-children"]

function localDatabaseUrl(value, login) {
  try {
    const url = new URL(value)
    return url.protocol === "postgresql:" && url.hostname === "127.0.0.1" && url.port === "5432"
      && url.pathname === "/applymate_agent_brain_ci" && decodeURIComponent(url.username) === login && !!url.password
      && !url.search && !url.hash
  } catch { return false }
}

function fixtureUser() {
  // The protected full-loop owns these disposable service addresses and its browser containment.
  const env = process.env
  const userId = env.APPLICATION_TASK_FULL_LOOP_USER_ID
  if (process.platform !== "linux" || env.CI !== "true"
    || env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true" || env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true"
    || env.AGENT_RUNTIME_PG_TEST_URL !== ADMIN_DATABASE_URL
    || env.RLS_RUNTIME_MODE !== "on" || env.RLS_CANDIDATE_ROLE !== "applymate_candidate"
    || env.ENABLE_COMPLETED_FILL_PRIVATE_WORKER !== "1"
    || env.DATABASE_URL !== env.COMPLETED_FILL_ORDINARY_WORKER_DATABASE_URL
    || !localDatabaseUrl(env.DATABASE_URL, ORDINARY_LOGIN)
    || !localDatabaseUrl(env.COMPLETED_FILL_PRIVATE_WORKER_DATABASE_URL, PRIVATE_LOGIN)
    || env.AGENT_TURN_REDIS_TEST_DISPOSABLE !== "true" || env.RUN_AGENT_TURN_REDIS_INTEGRATION !== "1"
    || env.AGENT_TURN_REDIS_TEST_URL !== REDIS_URL || env.REDIS_URL !== REDIS_URL
    || env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED !== "true"
    || env.CLOAK_PROXY_URL !== "http://127.0.0.1:9443" || env.CLOAKBROWSER_AUTO_UPDATE !== "false"
    || !env.AGENT_TEST_TLS_CERT_PATH || !env.AGENT_TEST_TLS_KEY_PATH || !env.AGENT_TEST_TLS_CA_PATH
    || typeof userId !== "string" || userId.length > 128 || !/^full-loop-user-[a-zA-Z0-9_-]+$/.test(userId)) {
    throw new Error()
  }
  return userId
}

function exactKeys(value, keys) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Reflect.ownKeys(value).length !== keys.length) return false
  return keys.every(key => {
    const property = Object.getOwnPropertyDescriptor(value, key)
    return property?.enumerable === true && Object.hasOwn(property, "value")
  })
}

function fixtureBinding(value, userId) {
  if (!exactKeys(value, ["target", "onReady"]) || typeof value.onReady !== "function") throw new Error()
  const { target, onReady } = value
  const privateDispatch = target?.dispatchTopic === COMPLETED_FILL_DISPATCH_TOPIC
  const targetKeys = privateDispatch ? [...TARGET_KEYS, "dispatchTopic"] : TARGET_KEYS
  if (!exactKeys(target, targetKeys) || (Object.hasOwn(target, "dispatchTopic") && !privateDispatch) || target.userId !== userId
    || !IDENTITY_KEYS.every(key => typeof target[key] === "string" && target[key].length <= 256
      && target[key].length > 0 && target[key].trim() === target[key] && !/[\u0000-\u001f\u007f]/.test(target[key]))
    || !/^[a-f0-9]{64}$/.test(target.constraintHash)
    || target.receiptId !== `application-fill:${target.applicationTaskId}:${target.fillTurnId}`) throw new Error()
  const digest = createHash("sha256").update(JSON.stringify([target.applicationTaskId, target.fillTurnId, target.receiptId])).digest("hex")
  const { submitPayload } = target
  if (target.workerTaskId !== `apply-submit-${digest}` || !exactKeys(submitPayload, PAYLOAD_KEYS)
    || !IDENTITY_KEYS.every(key => submitPayload[key] === target[key]) || submitPayload.operation !== "submit"
    || submitPayload.applyUrl !== REVIEWED_COMPLETED_FILL_URL || submitPayload.personaId !== "server-side" || submitPayload.resumePath !== "") throw new Error()
  return { target: Object.freeze({ ...target, submitPayload: Object.freeze({ ...submitPayload }) }), onReady }
}

function sameProtectedQueue(queue) {
  const { QUEUE_NAME: name, applyQueue, applyWorker, completedFillQueue, connection } = queue ?? {}
  const options = connection?.options
  return name === ORDINARY_QUEUE_NAME && applyQueue?.name === name && applyWorker?.name === name
    && completedFillQueue?.name === PRIVATE_QUEUE_NAME && completedFillQueue.opts?.connection === connection
    && applyQueue.opts?.connection === connection && applyWorker.opts?.connection === connection
    && applyQueue.opts.prefix === "bull" && applyWorker.opts.prefix === applyQueue.opts.prefix
    && completedFillQueue.opts.prefix === applyQueue.opts.prefix
    && options?.host === "127.0.0.1" && String(options.port) === "6379" && String(options.db) === "15"
    && !options.username && !options.password && !options.path && !options.tls && !options.keyPrefix
}

async function requirePausedQueue({ applyQueue, applyWorker }) {
  const workerIsIdle = () => applyWorker.isRunning() === false && (!applyWorker.closing || applyWorker.closed === true)
  if (!workerIsIdle() || await applyQueue.isPaused() !== true || !workerIsIdle()) throw new Error()
}

async function requireExactDelivery(queue, target, matchesSubmitJobPayload) {
  const { completedFillQueue } = queue
  if (await completedFillQueue.isPaused()) throw new Error()
  const job = await completedFillQueue.getJob(target.workerTaskId)
  if (job?.id !== target.workerTaskId || job.name !== "apply" || !matchesSubmitJobPayload(job.data, target)
    || await job.getState() !== "waiting") throw new Error()
  const client = await completedFillQueue.client
  if (await client.get(completedFillQueue.toKey(`${target.workerTaskId}:lock`)) !== null) throw new Error()
  const counts = await completedFillQueue.getJobCounts("waiting", "paused", ...OTHER_LIVE_STATES)
  if (counts.waiting !== 1 || counts.paused !== 0
    || OTHER_LIVE_STATES.some(state => counts[state] !== 0)) throw new Error()
  await requirePausedQueue(queue)
}

/** The in-process fixture binder owns durable approval and completion verification for this one target. */
export async function createGuardedCompletedFillFixtureWorker(options) {
  let phase = "service_guard_failed"
  try {
    const userId = fixtureUser()
    phase = "attempt_binding_failed"
    const { queue: suppliedQueue, pool, bindVerifiedAttempt } = options ?? {}
    if (typeof bindVerifiedAttempt !== "function" || !pool || typeof pool.connect !== "function") throw new Error()

    phase = "queue_guard_failed"
    const queue = { ...suppliedQueue }
    if (!sameProtectedQueue(queue)) throw new Error()
    await requirePausedQueue(queue)

    phase = "attempt_binding_failed"
    const { target, onReady } = fixtureBinding(await bindVerifiedAttempt(), userId)

    phase = "service_guard_failed"
    if (fixtureUser() !== userId) throw new Error()
    phase = "worker_setup_failed"
    const [{ Worker }, { createApplyJobProcessor }, { createCompletedFillAdmission }, { matchesSubmitJobPayload }] = await Promise.all([
      import("bullmq"), import("./apply-job-runner.js"), import("./application-completed-fill-admission.js"),
      import("./application-submit-outbox-terminal-recovery.js"),
    ])
    phase = "queue_guard_failed"
    if (!sameProtectedQueue(queue)) throw new Error()
    await requireExactDelivery(queue, target, matchesSubmitJobPayload)
    if (!sameProtectedQueue(queue)) throw new Error()

    phase = "service_guard_failed"
    if (fixtureUser() !== userId) throw new Error()
    phase = "worker_setup_failed"
    const { applyWorker, completedFillQueue, connection } = queue
    const completedFillAdmission = createCompletedFillAdmission({ target, pool, onReady })
    const processor = createApplyJobProcessor({ completedFillAdmission, isQueuePaused: () => completedFillQueue.isPaused() })
    return new Worker(PRIVATE_QUEUE_NAME, processor, { ...applyWorker.opts, connection, autorun: false, concurrency: 1 })
  } catch {
    throw new Error(ERROR_PREFIX + phase)
  }
}
