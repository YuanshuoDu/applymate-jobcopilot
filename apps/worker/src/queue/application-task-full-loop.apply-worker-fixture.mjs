import { Worker } from "bullmq"
import { getPool } from "../db/apply-results.ts"
import { createApplyJobProcessor } from "./apply-job-runner.ts"
import { reconcileTerminalSubmitJob } from "./application-submit-outbox-terminal-recovery.ts"
import { workerPollingOptions } from "./worker-polling-options.ts"

export const REVIEWED_FILL_CAPTURE_TARGET_COMMAND = "REVIEWED_FILL_CAPTURE_TARGET "
export const REVIEWED_FILL_CAPTURE_WORKER_READY = "REVIEWED_FILL_CAPTURE_WORKER_READY"
const MAX_CAPTURE_TARGET_BYTES = 4096

const REJECTION_CODES = new Set([
  "mode_not_allowed", "message_invalid", "target_invalid", "owner_mismatch", "queue_not_paused",
  "queue_state_unavailable", "worker_not_idle", "already_configured", "worker_join_failed", "worker_start_failed",
])

export function createApplicationTaskFullLoopApplyWorkerControl({
  queueModule, ownerId, reviewedSource, say, WorkerClass = Worker, processorFactory = createApplyJobProcessor,
}) {
  let currentWorker = queueModule.applyWorker
  let captureAttempted = false

  function observeOriginal(worker) {
    worker.on("active", job => say(`APPLY_JOB_ACTIVE ${job?.id ?? "unknown"} attemptsMade=${job?.attemptsMade ?? -1} attemptsStarted=${job?.attemptsStarted ?? -1} stalledCounter=${job?.stalledCounter ?? -1}`))
    worker.on("stalled", (jobId, previousState) => say(`APPLY_JOB_STALLED ${jobId} previousState=${previousState}`))
    worker.on("failed", (job, error) => say(`APPLY_JOB_FAILED ${job?.id ?? "unknown"} ${error.message}`))
  }

  function observeReplacement(worker) {
    worker.on("active", () => say("REVIEWED_FILL_CAPTURE_APPLY_JOB_ACTIVE"))
    worker.on("stalled", () => say("REVIEWED_FILL_CAPTURE_APPLY_JOB_STALLED"))
    worker.on("failed", () => say("REVIEWED_FILL_CAPTURE_APPLY_JOB_FAILED"))
  }

  function reject(code) {
    say(`REVIEWED_FILL_CAPTURE_REJECTED ${REJECTION_CODES.has(code) ? code : "target_invalid"}`)
  }

  function observeTerminalRecovery(worker) {
    worker.on("completed", async job => {
      try { await reconcileTerminalSubmitJob(getPool(), queueModule.applyQueue, job, "completed") }
      catch { say("REVIEWED_FILL_CAPTURE_TERMINAL_RECONCILIATION_FAILED") }
    })
    worker.on("failed", async job => {
      if (!job || job.attemptsMade < (job.opts.attempts ?? 1)) return
      try { await reconcileTerminalSubmitJob(getPool(), queueModule.applyQueue, job, "failed") }
      catch { say("REVIEWED_FILL_CAPTURE_TERMINAL_RECONCILIATION_FAILED") }
    })
  }

  async function installCaptureTarget(line) {
    if (captureAttempted) { reject("already_configured"); return }
    captureAttempted = true
    if (!reviewedSource || !ownerId.startsWith("full-loop-user-")) { reject("mode_not_allowed"); return }
    if (Buffer.byteLength(line, "utf8") > MAX_CAPTURE_TARGET_BYTES || !line.startsWith(REVIEWED_FILL_CAPTURE_TARGET_COMMAND)) {
      reject("message_invalid"); return
    }
    let target
    try { target = JSON.parse(line.slice(REVIEWED_FILL_CAPTURE_TARGET_COMMAND.length)) }
    catch { reject("message_invalid"); return }
    if (!target || typeof target !== "object" || Array.isArray(target)) { reject("target_invalid"); return }
    if (target.userId !== ownerId) { reject("owner_mismatch"); return }

    let processor
    try { processor = processorFactory({ isQueuePaused: () => queueModule.applyQueue.isPaused(), reviewedFillCaptureTarget: target }) }
    catch { reject("target_invalid"); return }
    try {
      if (!(await queueModule.applyQueue.isPaused())) { reject("queue_not_paused"); return }
      const activeCount = await queueModule.applyQueue.getActiveCount()
      if (activeCount !== 0) { reject("worker_not_idle"); return }
    } catch { reject("queue_state_unavailable"); return }

    try { await currentWorker.close() }
    catch { reject("worker_join_failed"); return }

    let replacement
    try {
      replacement = new WorkerClass(queueModule.QUEUE_NAME, processor, {
        connection: queueModule.connection, autorun: false, skipVersionCheck: true,
        ...workerPollingOptions(), concurrency: Number(process.env.CLOAK_MAX_WORKERS ?? "1"),
      })
      observeTerminalRecovery(replacement)
      observeReplacement(replacement)
      await replacement.waitUntilReady()
      const runPromise = replacement.run()
      if (replacement.isRunning() !== true) {
        void runPromise.catch(() => undefined)
        throw new Error("reviewed_fill_capture_worker_not_running")
      }
      void runPromise.catch(() => say("REVIEWED_FILL_CAPTURE_WORKER_RUN_FAILED"))
    } catch {
      await replacement?.close().catch(() => undefined)
      reject("worker_start_failed")
      return
    }
    currentWorker = replacement
    say(REVIEWED_FILL_CAPTURE_WORKER_READY)
  }

  observeOriginal(currentWorker)
  return {
    start() { void currentWorker.run().catch(() => say("APPLY_WORKER_RUN_FAILED")) },
    handleLine(line) {
      if (line.startsWith(REVIEWED_FILL_CAPTURE_TARGET_COMMAND)) return installCaptureTarget(line)
      if (line.trimStart().startsWith("REVIEWED_FILL_CAPTURE_TARGET")) {
        captureAttempted = true
        reject("message_invalid")
        return Promise.resolve()
      }
      return Promise.resolve()
    },
    close() { return currentWorker.close() },
    async waitForShutdown(input) {
      input.setEncoding("utf8")
      let buffer = ""
      let lineWork = Promise.resolve()
      let finished = false
      let discardingOversizeLine = false
      await new Promise(resolve => input.on("data", chunk => {
        if (finished) return
        buffer += String(chunk)
        const lines = buffer.split("\n")
        buffer = lines.pop() ?? ""
        if (Buffer.byteLength(buffer, "utf8") > MAX_CAPTURE_TARGET_BYTES) {
          buffer = ""
          if (!discardingOversizeLine) {
            captureAttempted = true
            reject("message_invalid")
          }
          discardingOversizeLine = true
        }
        for (const rawLine of lines) {
          if (discardingOversizeLine) { discardingOversizeLine = false; continue }
          const line = rawLine.trim() === "shutdown" ? "shutdown" : rawLine
          lineWork = lineWork.then(async () => {
            if (finished) return
            if (line === "shutdown") {
              finished = true
              say("WORKER_SHUTDOWN_ENTER stdinSignal")
              input.destroy()
              say("WORKER_SHUTDOWN_COMPLETE stdinSignal")
              resolve()
              return
            }
            await this.handleLine(line)
          })
          /* Serializes capture installation before a later shutdown line. */
          lineWork = lineWork.catch(() => reject("worker_start_failed"))
        }
      }))
    },
  }
}
