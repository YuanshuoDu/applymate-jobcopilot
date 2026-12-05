import { createHash } from "node:crypto"
import { Worker } from "bullmq"
import { COMPLETED_FILL_DISPATCH_TOPIC, matchesCompletedFillPrivateOutbox } from "../db/completed-fill-dispatch-intent.js"
import { COMPLETED_FILL_DISPATCH_QUEUE_NAME } from "./application-completed-fill-outbox.js"
import { createCompletedFillAdmission } from "./application-completed-fill-admission.js"
import { createApplyJobProcessor } from "./apply-job-runner.js"
import { matchesSubmitJobPayload } from "./application-submit-outbox-terminal-recovery.js"
import { isCompletedFillDispatchQueue } from "./apply-queue.js"
import { workerPollingOptions } from "./worker-polling-options.js"

const STATES = ["waiting", "active", "delayed", "paused", "waiting-children", "prioritized"]
const PRIVATE_TARGET_KEYS = "applicationTaskId,constraintHash,dispatchTopic,fillTurnId,jobId,receiptId,sessionId,submitPayload,userId,workerTaskId"
const SYNTHETIC_URL = "https://boards.greenhouse.io/example-reviewed-submit/jobs/1"

function guardEnvironment(target) {
  const userId = process.env.APPLICATION_TASK_FULL_LOOP_USER_ID
  return process.env.CI === "true" && typeof userId === "string" && userId.startsWith("full-loop-user-") && target.userId === userId
    && process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE === "true"
    && process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true"
    && process.env.AGENT_TURN_REDIS_TEST_DISPOSABLE === "true"
    && process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED === "true"
    && process.env.CLOAK_PROXY_URL === "http://127.0.0.1:9443"
    && typeof process.env.AGENT_RUNTIME_PG_TEST_URL === "string"
    && process.env.DATABASE_URL === process.env.AGENT_RUNTIME_PG_TEST_URL
    && typeof process.env.AGENT_TURN_REDIS_TEST_URL === "string"
    && process.env.REDIS_URL === process.env.AGENT_TURN_REDIS_TEST_URL
}

function exactPrivateTarget(target) {
  if (!target || typeof target !== "object" || Array.isArray(target) || !Object.isFrozen(target)
    || Object.keys(target).sort().join(",") !== PRIVATE_TARGET_KEYS
    || target.dispatchTopic !== COMPLETED_FILL_DISPATCH_TOPIC || !target.submitPayload
    || !Object.isFrozen(target.submitPayload) || target.submitPayload.applyUrl !== SYNTHETIC_URL) return false
  // This checks the fixture's closed envelope shape only. The real admission re-reads
  // and authenticates the persisted outbox, Job URL, approval and typed ledger.
  const digest = createHash("sha256").update(JSON.stringify([target.applicationTaskId, target.fillTurnId, target.receiptId])).digest("hex")
  const identity = {
    applicationTaskId: target.applicationTaskId, userId: target.userId, jobId: target.jobId,
    sessionId: target.sessionId, fillTurnId: target.fillTurnId, receiptId: target.receiptId,
    constraintHash: target.constraintHash, workerTaskId: target.workerTaskId,
  }
  return matchesCompletedFillPrivateOutbox({
    id: `application-submit-outbox-${digest}`, topic: COMPLETED_FILL_DISPATCH_TOPIC,
    aggregateId: target.sessionId, idempotencyKey: `application-submit:${digest}`,
    payload: { ...identity, submitPayload: target.submitPayload },
  }, identity, SYNTHETIC_URL)
}

function queueIsGuarded(queue, ordinaryWorker) {
  return isCompletedFillDispatchQueue(queue) && queue?.name === COMPLETED_FILL_DISPATCH_QUEUE_NAME && queue.opts?.connection
    && ordinaryWorker?.name === "apply-tasks" && typeof ordinaryWorker.isRunning === "function"
}

async function onlyOwnedQueuedJob(queue, target, ordinaryWorker) {
  if (ordinaryWorker.isRunning() !== false || await queue.isPaused() !== true) return false
  const counts = await queue.getJobCounts(...STATES)
  if (!counts || !STATES.every(state => Number.isSafeInteger(counts[state]) && counts[state] >= 0)) return false
  if (counts.waiting + counts.paused !== 1 || counts.active !== 0 || counts.delayed !== 0
    || counts["waiting-children"] !== 0 || counts.prioritized !== 0) return false
  const listed = await queue.getJobs(["waiting", "paused"], 0, 1, false)
  const persisted = await queue.getJob(target.workerTaskId)
  if (!Array.isArray(listed) || listed.length !== 1 || !persisted
    || listed[0]?.id !== target.workerTaskId || persisted.id !== target.workerTaskId
    || !matchesSubmitJobPayload(listed[0]?.data, target)
    || !matchesSubmitJobPayload(persisted.data, target)) return false
  const [listedState, persistedState] = await Promise.all([listed[0].getState(), persisted.getState()])
  return ["waiting", "paused"].includes(listedState) && ["waiting", "paused"].includes(persistedState)
    && await queue.isPaused() === true && ordinaryWorker.isRunning() === false
}

/** Construct a stopped private Worker only for the already-published synthetic fixture target. */
export async function createGuardedCompletedFillWorker({ queue, ordinaryWorker, target, pool, onReady }) {
  if (!guardEnvironment(target) || !exactPrivateTarget(target) || !queueIsGuarded(queue, ordinaryWorker)
    || !pool || typeof pool.connect !== "function" || typeof onReady !== "function"
    || !(await onlyOwnedQueuedJob(queue, target, ordinaryWorker))) {
    throw new Error("application_task_full_loop_private_worker_guard_failed")
  }

  const admission = createCompletedFillAdmission({ target, pool, onReady })
  const processor = createApplyJobProcessor({ completedFillAdmission: admission, isQueuePaused: () => queue.isPaused() })
  if (await queue.isPaused() !== true || ordinaryWorker.isRunning() !== false) {
    throw new Error("application_task_full_loop_private_worker_guard_failed")
  }
  const worker = new Worker(COMPLETED_FILL_DISPATCH_QUEUE_NAME, processor, {
    connection: queue.opts.connection, autorun: false, skipVersionCheck: true,
    ...workerPollingOptions(), concurrency: 1,
  })
  if (!(await onlyOwnedQueuedJob(queue, target, ordinaryWorker))) {
    try { await worker.close() } catch {
      throw new Error("application_task_full_loop_private_worker_guard_failed_close_unconfirmed")
    }
    throw new Error("application_task_full_loop_private_worker_guard_failed")
  }
  return Object.freeze({ worker, admission })
}
