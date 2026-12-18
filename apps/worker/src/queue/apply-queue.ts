import { Queue, Worker } from "bullmq";
import { type ApplyTaskPayload } from "@jobcopilot/shared";
import { getPool } from "../db/apply-results.js";
import { redisConnection } from "../redis.js";
import { reconcileTerminalSubmitJob } from "./application-submit-outbox-terminal-recovery.js";
import { workerPollingOptions } from "./worker-polling-options.js";
import { createApplyJobProcessor } from "./apply-job-runner.js";
import { COMPLETED_FILL_DISPATCH_QUEUE_NAME } from "./application-completed-fill-outbox.js";

export const connection = redisConnection;
export const QUEUE_NAME = "apply-tasks";
export { COMPLETED_FILL_DISPATCH_QUEUE_NAME };
export const applyQueue = new Queue<ApplyTaskPayload>(QUEUE_NAME, {
  connection,
  skipVersionCheck: true,
});

/** A separately named queue handle; this module deliberately creates no private Worker. */
export function createCompletedFillDispatchQueue(): Queue<ApplyTaskPayload> {
  return new Queue<ApplyTaskPayload>(COMPLETED_FILL_DISPATCH_QUEUE_NAME, {
    connection,
    skipVersionCheck: true,
  });
}

export const applyWorker = new Worker<ApplyTaskPayload>(
  QUEUE_NAME,
  createApplyJobProcessor({ isQueuePaused: () => applyQueue.isPaused() }),
  {
    connection,
    autorun: false,
    skipVersionCheck: true,
    ...workerPollingOptions(),
    concurrency: Number(process.env.CLOAK_MAX_WORKERS ?? "1"),
  },
);

applyWorker.on("completed", async (job) => {
  try { await reconcileTerminalSubmitJob(getPool(), applyQueue, job, "completed"); }
  catch (error: unknown) {
    console.warn("[apply-worker] Terminal submit recovery failed:", error instanceof Error ? error.message : String(error));
  }
});
applyWorker.on("failed", async (job) => {
  if (!job || job.attemptsMade < (job.opts.attempts ?? 1)) return;
  try { await reconcileTerminalSubmitJob(getPool(), applyQueue, job, "failed"); }
  catch (error: unknown) {
    console.warn("[apply-worker] Terminal submit recovery failed:", error instanceof Error ? error.message : String(error));
  }
});
