import type { TenantScope } from "@jobcopilot/agent-protocol"
import { UnrecoverableError, Worker } from "bullmq"
import type pg from "pg"

import { redisConnection } from "../redis.js"
import {
  readRootTaskHistoryEligibleOwnerBuildIntent,
  verifyLockedRootTaskHistoryEligibleOwnerBuildIntent,
} from "./root-task-history-eligible-owner-build-intent.js"
import {
  createRootTaskHistoryEligibleOwnerBuildJobProcessor,
  inspectRootTaskHistoryEligibleOwnerBuildDelivery,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_LOCK_MS,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME,
  ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE,
} from "./root-task-history-eligible-owner-build-job.js"
import { processRootTaskHistoryExplicitOwnerBuildJob } from "./root-task-history-explicit-owner-build-processor.js"
import { workerPollingOptions } from "./worker-polling-options.js"

type LeasePool = Pick<pg.Pool, "connect">

function lookupUnconfirmed(): Error {
  return new Error("root_task_history_owner_build_intent_read_unconfirmed")
}

async function readCommittedIntent(pool: LeasePool, scope: TenantScope, jobId: string) {
  const client = await pool.connect()
  let commitSent = false
  let committed = false
  let discard = false
  try {
    if ((await client.query("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY")).command !== "BEGIN") throw lookupUnconfirmed()
    const tenant = await client.query<{ owner: string }>("SELECT set_config($1, $2, true) AS owner", ["app.user_id", scope.userId])
    if (tenant.rowCount !== 1 || tenant.rows.length !== 1 || tenant.rows[0]?.owner !== scope.userId) throw lookupUnconfirmed()
    const intent = await readRootTaskHistoryEligibleOwnerBuildIntent(client, scope, jobId)
    commitSent = true
    if ((await client.query("COMMIT")).command !== "COMMIT") throw lookupUnconfirmed()
    committed = true
    return intent
  } catch (error: unknown) {
    try { discard = (await client.query("ROLLBACK")).command !== "ROLLBACK" } catch { discard = true }
    throw error
  } finally { client.release(discard || (commitSent && !committed)) }
}

/** Start the opted-in, bootstrap-owned consumer. The pool and base Redis connection remain shared. */
export async function startRootTaskHistoryEligibleOwnerBuildWorker(pool: LeasePool,
  privateMode?: typeof ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE): Promise<{ close(): Promise<void> }> {
  if (privateMode !== undefined && privateMode !== ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE) {
    throw new TypeError("root_task_history_owner_build_mode_invalid")
  }
  const queueName = privateMode === ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE
    ? ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME : ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME
  const worker = new Worker<unknown, unknown>(queueName, async (job, token) => {
    const { userId, jobId } = inspectRootTaskHistoryEligibleOwnerBuildDelivery(job, token, privateMode)
    const intent = await readCommittedIntent(pool, { userId }, jobId)
    if (intent.status !== "exact") throw new UnrecoverableError("root_task_history_owner_build_intent_unavailable")
    const { sessionId, binding } = intent
    if (privateMode === ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE) {
      return processRootTaskHistoryExplicitOwnerBuildJob(pool, job, token, { sessionId, binding })
    }
    const process = createRootTaskHistoryEligibleOwnerBuildJobProcessor(pool, binding,
      (client, scope) => verifyLockedRootTaskHistoryEligibleOwnerBuildIntent(client, scope, { sessionId, binding }))
    return process(job, token)
  }, {
    connection: redisConnection, skipVersionCheck: true, autorun: false,
    ...workerPollingOptions(), concurrency: 1, lockDuration: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_LOCK_MS,
  })

  let closing: Promise<void> | undefined
  const close = () => closing ??= worker.close()
  worker.on("error", () => { console.error("[root-task-history-owner-build] worker error") })
  try {
    await worker.waitUntilReady()
    void worker.run().catch(async () => {
      console.error("[root-task-history-owner-build] worker loop failed")
      await close().catch(() => undefined)
    })
    return { close }
  } catch (error: unknown) {
    await close().catch(() => undefined)
    throw error
  }
}
