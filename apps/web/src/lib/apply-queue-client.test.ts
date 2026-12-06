import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EnqueueApplyInput, ApplyQueueSubmissionIdentity } from "./apply-queue-client";

const mocks = vi.hoisted(() => ({
  redis: { exists: vi.fn(), del: vi.fn(), eval: vi.fn() },
  getJob: vi.fn(),
  add: vi.fn(),
  close: vi.fn(),
  toKey: vi.fn((jobId: string) => `bull:apply-tasks:${jobId}`),
}));

vi.mock("ioredis", () => ({
  Redis: class MockRedis {
    exists = mocks.redis.exists;
    del = mocks.redis.del;
    eval = mocks.redis.eval;
  },
}));
vi.mock("bullmq", () => ({
  Queue: class MockQueue {
    getJob = mocks.getJob;
    add = mocks.add;
    close = mocks.close;
    toKey = mocks.toKey;
  },
}));

import {
  closeApplyQueueClient,
  createSubmitIntent,
  enqueueApplyTask,
  isReplayableSubmitState,
  resolveExistingSubmitIntent,
  verifyAndCancelSubmissionJob,
} from "./apply-queue-client";
import { COMPLETED_FILL_DISPATCH_TOPIC } from "./completed-fill-dispatch-intent";

const submitPayload = {
  applicationTaskId: "task-1",
  jobId: "job-1",
  userId: "user-1",
  applyUrl: "https://jobs.example/apply",
  personaId: "server-side",
  resumePath: "",
  operation: "submit" as const,
  sessionId: "session-1",
  fillTurnId: "turn-1",
  receiptId: "approval-1",
  constraintHash: "hash-1",
};

const workerTaskId = "submit-queue-job-1";
const expected: ApplyQueueSubmissionIdentity = {
  applicationTaskId: "task-1",
  userId: "user-1",
  jobId: "job-1",
  sessionId: "session-1",
  fillTurnId: "turn-1",
  receiptId: "approval-1",
  constraintHash: "hash-1",
};
const identityMismatches: Array<[string, { id?: string; data?: Record<string, unknown> }]> = [
  ["job id", { id: "another-job" }],
  ["operation", { data: { operation: "fill" } }],
  ["task", { data: { applicationTaskId: "another-task" } }],
  ["user", { data: { userId: "another-user" } }],
  ["employer job", { data: { jobId: "another-employer-job" } }],
  ["session", { data: { sessionId: "another-session" } }],
  ["turn", { data: { fillTurnId: "old-turn" } }],
  ["approval", { data: { receiptId: "another-approval" } }],
  ["constraint hash", { data: { constraintHash: "stale-hash" } }],
];

function createJob(
  state: string,
  overrides: { id?: string; name?: string; data?: Record<string, unknown>; removeError?: Error; attemptsMade?: number; attempts?: number } = {},
) {
  return {
    id: overrides.id ?? workerTaskId,
    name: overrides.name ?? "apply",
    data: { ...expected, operation: "submit", ...overrides.data } as EnqueueApplyInput,
    attemptsMade: overrides.attemptsMade ?? 3,
    opts: { attempts: overrides.attempts ?? 3 },
    getState: vi.fn().mockResolvedValue(state),
    remove: overrides.removeError
      ? vi.fn().mockRejectedValue(overrides.removeError)
      : vi.fn().mockResolvedValue(undefined),
  };
}

describe("apply queue submission recovery check", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.redis.exists.mockReset().mockResolvedValue(0);
    mocks.redis.eval.mockReset().mockResolvedValue(0);
    mocks.getJob.mockResolvedValue(undefined);
    mocks.add.mockResolvedValue({ id: workerTaskId });
    mocks.close.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await closeApplyQueueClient();
  });

  it.each(["completed", "failed"])("accepts matching %s jobs only when their exact lock is absent", async status => {
    const job = createJob(status);
    mocks.getJob.mockResolvedValue(job);

    await expect(verifyAndCancelSubmissionJob({ workerTaskId, expected })).resolves.toBe(true);
    expect(job.remove).not.toHaveBeenCalled();
    expect(mocks.redis.exists).toHaveBeenCalledWith(`bull:apply-tasks:${workerTaskId}:lock`);
    expect(mocks.redis.del).not.toHaveBeenCalled();
  });

  it.each(["completed", "failed"])("rejects terminal %s jobs with a mismatched queue job name", async state => {
    mocks.getJob.mockResolvedValue(createJob(state, { name: "different-queue-job" }));

    await expect(verifyAndCancelSubmissionJob({ workerTaskId, expected })).resolves.toBe(false);
    expect(mocks.redis.del).not.toHaveBeenCalled();
    expect(mocks.redis.eval).not.toHaveBeenCalled();
  });

  it("fails closed for missing IDs, missing jobs, and missing expected identity", async () => {
    await expect(verifyAndCancelSubmissionJob({ workerTaskId: "", expected })).resolves.toBe(false);
    await expect(verifyAndCancelSubmissionJob({ workerTaskId: " ", expected })).resolves.toBe(false);
    await expect(verifyAndCancelSubmissionJob({ workerTaskId, expected: undefined })).resolves.toBe(false);
    await expect(verifyAndCancelSubmissionJob({ workerTaskId, expected })).resolves.toBe(false);
    expect(mocks.getJob).toHaveBeenCalledTimes(1);
  });

  it.each(identityMismatches)("rejects a mismatched %s", async (_label, overrides) => {
    mocks.getJob.mockResolvedValue(createJob("completed", overrides));
    await expect(verifyAndCancelSubmissionJob({ workerTaskId, expected, allowMissingTerminalProof: true })).resolves.toBe(false);
    expect(mocks.redis.exists).not.toHaveBeenCalled();
  });

  it("accepts a pruned exact job only when terminal proof is supplied and its exact lock is absent", async () => {
    await expect(verifyAndCancelSubmissionJob({ workerTaskId, expected })).resolves.toBe(false);
    await expect(verifyAndCancelSubmissionJob({ workerTaskId, expected, allowMissingTerminalProof: true })).resolves.toBe(true);
    expect(mocks.redis.exists).toHaveBeenLastCalledWith(`bull:apply-tasks:${workerTaskId}:lock`);
    mocks.redis.exists.mockResolvedValue(1);
    await expect(verifyAndCancelSubmissionJob({ workerTaskId, expected, allowMissingTerminalProof: true })).resolves.toBe(false);
  });

  it("rejects a retryable failed job even when no exact lock is present", async () => {
    mocks.getJob.mockResolvedValue(createJob("failed", { attemptsMade: 1, attempts: 3 }));
    await expect(verifyAndCancelSubmissionJob({ workerTaskId, expected, allowMissingTerminalProof: true })).resolves.toBe(false);
  });

  it.each(["completed", "failed", "waiting", "delayed"])("rejects %s while the exact lock exists", async status => {
    const job = createJob(status);
    mocks.getJob.mockResolvedValue(job);
    mocks.redis.exists.mockResolvedValue(1);
    const withFence = vi.fn(async (remove: () => Promise<boolean>) => remove());

    await expect(verifyAndCancelSubmissionJob({ workerTaskId, expected, withExactAttemptFence: withFence })).resolves.toBe(false);
    expect(withFence).not.toHaveBeenCalled();
    expect(job.remove).not.toHaveBeenCalled();
    expect(mocks.redis.del).not.toHaveBeenCalled();
  });

  it.each(["active", "waiting-children", "prioritized"])("rejects nonterminal %s jobs", async status => {
    mocks.getJob.mockResolvedValue(createJob(status));
    const withFence = vi.fn(async (remove: () => Promise<boolean>) => remove());

    await expect(verifyAndCancelSubmissionJob({ workerTaskId, expected, withExactAttemptFence: withFence })).resolves.toBe(false);
    expect(withFence).not.toHaveBeenCalled();
  });

  it("replays an exact removal receipt for an unknown-state orphan inside the attempt fence", async () => {
    const job = createJob("unknown");
    mocks.getJob.mockResolvedValue(job);
    mocks.redis.eval.mockResolvedValueOnce(2);
    const withFence = vi.fn(async (checkReceipt: () => Promise<boolean>) => checkReceipt());

    await expect(verifyAndCancelSubmissionJob({ workerTaskId, expected, withExactAttemptFence: withFence })).resolves.toBe(true);
    expect(withFence).toHaveBeenCalledOnce();
    expect(mocks.redis.eval).toHaveBeenCalledOnce();
    expect(mocks.redis.eval.mock.calls[0]?.at(-1)).toBe("receipt-only");
    expect(mocks.redis.exists).not.toHaveBeenCalled();
    expect(job.remove).not.toHaveBeenCalled();
  });

  it("does not fresh-remove an unknown-state orphan without an exact receipt", async () => {
    mocks.getJob.mockResolvedValue(createJob("unknown"));
    mocks.redis.eval.mockResolvedValueOnce(0);

    await expect(verifyAndCancelSubmissionJob({
      workerTaskId, expected, withExactAttemptFence: async checkReceipt => checkReceipt(),
    })).resolves.toBe(false);
    expect(mocks.redis.eval.mock.calls[0]?.at(-1)).toBe("receipt-only");
  });

  it.each(["waiting", "delayed"])("removes a matching %s job inside the exact fence with one receipt script", async status => {
    const job = createJob(status);
    mocks.getJob.mockResolvedValueOnce(job);
    let fenceHeld = false;
    const withFence = vi.fn(async (remove: () => Promise<boolean>) => {
      fenceHeld = true;
      try {
        return await remove();
      } finally {
        fenceHeld = false;
      }
    });
    mocks.redis.eval.mockImplementation(async () => {
      expect(fenceHeld).toBe(true);
      return 1;
    });

    await expect(verifyAndCancelSubmissionJob({ workerTaskId, expected, withExactAttemptFence: withFence })).resolves.toBe(true);
    expect(withFence).toHaveBeenCalledTimes(1);
    expect(job.remove).not.toHaveBeenCalled();
    expect(mocks.getJob).toHaveBeenCalledTimes(1);
    expect(mocks.redis.exists).toHaveBeenCalledTimes(1);
    expect(mocks.redis.eval).toHaveBeenCalledTimes(1);
    expect(mocks.redis.del).not.toHaveBeenCalled();
  });

  it("rejects pending jobs without the exact-fence callback or when the callback skips removal", async () => {
    mocks.getJob.mockResolvedValue(createJob("waiting"));
    await expect(verifyAndCancelSubmissionJob({ workerTaskId, expected })).resolves.toBe(false);
    await expect(verifyAndCancelSubmissionJob({
      workerTaskId,
      expected,
      withExactAttemptFence: async () => true,
    })).resolves.toBe(false);
  });

  it("fails closed when the pending job disappears before the atomic removal", async () => {
    const job = createJob("waiting");
    mocks.getJob.mockResolvedValueOnce(job);
    const withFence = vi.fn(async (remove: () => Promise<boolean>) => remove());
    mocks.redis.eval.mockResolvedValueOnce(0);

    await expect(verifyAndCancelSubmissionJob({ workerTaskId, expected, withExactAttemptFence: withFence })).resolves.toBe(false);
    expect(job.remove).not.toHaveBeenCalled();
    expect(mocks.redis.eval).toHaveBeenCalledTimes(1);
  });

  it("uses the atomic Redis script to recheck state and lock inside the exact attempt fence", async () => {
    const job = createJob("waiting");
    job.getState.mockResolvedValueOnce("waiting");
    mocks.getJob.mockResolvedValue(job);
    const withFence = vi.fn(async (remove: () => Promise<boolean>) => remove());
    mocks.redis.eval.mockResolvedValueOnce(0);

    await expect(verifyAndCancelSubmissionJob({ workerTaskId, expected, withExactAttemptFence: withFence })).resolves.toBe(false);
    expect(job.getState).toHaveBeenCalledTimes(1);
    expect(job.remove).not.toHaveBeenCalled();
    expect(mocks.redis.eval).toHaveBeenCalledTimes(1);
  });

  it("fails closed when removal errors or the follow-up finds the job or a lock", async () => {
    const removalErrorJob = createJob("waiting");
    mocks.getJob.mockResolvedValue(removalErrorJob);
    mocks.redis.eval.mockRejectedValueOnce(new Error("locked"));
    await expect(verifyAndCancelSubmissionJob({
      workerTaskId,
      expected,
      withExactAttemptFence: async (remove: () => Promise<boolean>) => remove(),
    })).resolves.toBe(false);

    const removedJob = createJob("delayed");
    mocks.getJob.mockReset();
    mocks.getJob.mockResolvedValueOnce(removedJob);
    mocks.redis.eval.mockResolvedValueOnce(0);
    await expect(verifyAndCancelSubmissionJob({
      workerTaskId,
      expected,
      withExactAttemptFence: async (remove: () => Promise<boolean>) => remove(),
    })).resolves.toBe(false);

    const lockJob = createJob("waiting");
    mocks.getJob.mockReset();
    mocks.getJob.mockResolvedValueOnce(lockJob);
    mocks.redis.exists.mockReset();
    mocks.redis.exists.mockResolvedValueOnce(0).mockResolvedValueOnce(0);
    mocks.redis.eval.mockResolvedValueOnce(0);
    await expect(verifyAndCancelSubmissionJob({
      workerTaskId,
      expected,
      withExactAttemptFence: async (remove: () => Promise<boolean>) => remove(),
    })).resolves.toBe(false);
  });

  it("accepts a missing job only in receipt-only mode when a matching receipt exists", async () => {
    mocks.getJob.mockResolvedValue(undefined);

    await expect(verifyAndCancelSubmissionJob({ workerTaskId, expected })).resolves.toBe(false);
    await expect(verifyAndCancelSubmissionJob({
      workerTaskId,
      expected,
      withExactAttemptFence: async () => true,
    })).resolves.toBe(false);
    expect(mocks.redis.eval).not.toHaveBeenCalled();

    mocks.redis.eval.mockResolvedValueOnce(2);

    await expect(verifyAndCancelSubmissionJob({
      workerTaskId,
      expected,
      withExactAttemptFence: async checkReceipt => checkReceipt(),
    })).resolves.toBe(true);
    expect(mocks.redis.eval).toHaveBeenCalledTimes(1);
    expect(mocks.redis.eval.mock.calls[0]?.at(-1)).toBe("receipt-only");
    expect(mocks.redis.exists).not.toHaveBeenCalled();
  });

  it("does not turn an initially missing job into a fresh removal if it appears before EVAL", async () => {
    mocks.getJob.mockResolvedValueOnce(undefined);
    const withFence = vi.fn(async (checkReceipt: () => Promise<boolean>) => checkReceipt());
    mocks.redis.eval.mockImplementationOnce(async (...args: unknown[]) => {
      expect(args.at(-1)).toBe("receipt-only");
      return 0;
    });

    await expect(verifyAndCancelSubmissionJob({ workerTaskId, expected, withExactAttemptFence: withFence })).resolves.toBe(false);
    expect(withFence).toHaveBeenCalledTimes(1);
    expect(mocks.redis.eval).toHaveBeenCalledTimes(1);
  });

  it("returns false on Redis and BullMQ query errors", async () => {
    mocks.getJob.mockRejectedValueOnce(new Error("redis unavailable"));
    await expect(verifyAndCancelSubmissionJob({ workerTaskId, expected })).resolves.toBe(false);

    mocks.getJob.mockResolvedValueOnce(createJob("completed"));
    mocks.redis.exists.mockRejectedValueOnce(new Error("redis unavailable"));
    await expect(verifyAndCancelSubmissionJob({ workerTaskId, expected })).resolves.toBe(false);

    const stateError = createJob("completed");
    stateError.getState.mockRejectedValueOnce(new Error("state query failed"));
    mocks.getJob.mockResolvedValueOnce(stateError);
    await expect(verifyAndCancelSubmissionJob({ workerTaskId, expected })).resolves.toBe(false);

    mocks.getJob.mockResolvedValueOnce(undefined);
    mocks.redis.eval.mockRejectedValueOnce(new Error("redis script failed"));
    await expect(verifyAndCancelSubmissionJob({ workerTaskId, expected })).resolves.toBe(false);
  });

  it("preserves turn and session identity when enqueuing", async () => {
    await enqueueApplyTask({
      ...expected,
      operation: "submit",
      applyUrl: "https://employer.example/apply",
    });
    expect(mocks.add).toHaveBeenCalledWith(
      "apply",
      expect.objectContaining({ sessionId: expected.sessionId, fillTurnId: expected.fillTurnId }),
      expect.any(Object),
    );
  });

  it("creates a stable submit intent from the exact application attempt identity", () => {
    const intent = createSubmitIntent(submitPayload);
    const repeated = createSubmitIntent({ ...submitPayload });

    expect(intent).toEqual(repeated);
    expect(intent.payload).toMatchObject({
      applicationTaskId: submitPayload.applicationTaskId,
      userId: submitPayload.userId,
      jobId: submitPayload.jobId,
      sessionId: submitPayload.sessionId,
      fillTurnId: submitPayload.fillTurnId,
      receiptId: submitPayload.receiptId,
      constraintHash: submitPayload.constraintHash,
      submitPayload,
    });
    expect(intent.payload.workerTaskId).toMatch(/^apply-submit-[a-f0-9]{64}$/);
  });

  it("resolves a persisted submit intent only when both outbox and event identities match", async () => {
    const intent = createSubmitIntent(submitPayload);
    const identity = intent.payload;
    const queuedEvent = {
      applicationTaskId: identity.applicationTaskId,
      userId: identity.userId,
      jobId: identity.jobId,
      sessionId: identity.sessionId,
      fillTurnId: identity.fillTurnId,
      approvalId: identity.receiptId,
      receiptId: identity.receiptId,
      constraintHash: identity.constraintHash,
      workerTaskId: identity.workerTaskId,
    };
    const outboxRows = vi.fn().mockResolvedValue([intent]);
    const events = vi.fn().mockResolvedValue([{ data: queuedEvent }]);
    const tx = {
      agentOutbox: { findMany: outboxRows },
      applicationTaskEvent: { findMany: events },
    } as unknown as Parameters<typeof resolveExistingSubmitIntent>[0];

    await expect(resolveExistingSubmitIntent(tx, intent)).resolves.toBe(identity.workerTaskId);
    expect(outboxRows).toHaveBeenCalledWith({ where: { OR: [
      { idempotencyKey: intent.idempotencyKey }, { id: intent.id },
    ] } });
    expect(events).toHaveBeenCalledWith({
      where: { taskId: submitPayload.applicationTaskId, type: "submission_queued" }, select: { data: true },
    });
    expect(outboxRows).toHaveBeenCalledTimes(1);
    expect(events).toHaveBeenCalledTimes(1);
  });

  it("replays one exact private-topic intent without depending on current configuration", async () => {
    const intent = createSubmitIntent(submitPayload);
    const identity = intent.payload;
    const privateIntent = { ...intent, topic: COMPLETED_FILL_DISPATCH_TOPIC };
    const event = { data: { applicationTaskId: identity.applicationTaskId, userId: identity.userId, jobId: identity.jobId,
      sessionId: identity.sessionId, fillTurnId: identity.fillTurnId, approvalId: identity.receiptId, receiptId: identity.receiptId,
      constraintHash: identity.constraintHash, workerTaskId: identity.workerTaskId } };
    const outboxRows = vi.fn().mockResolvedValue([privateIntent]);
    const events = vi.fn().mockResolvedValue([event]);
    const tx = { agentOutbox: { findMany: outboxRows }, applicationTaskEvent: { findMany: events } }
      as unknown as Parameters<typeof resolveExistingSubmitIntent>[0];

    await expect(resolveExistingSubmitIntent(tx, intent)).resolves.toBe(identity.workerTaskId);
  });

  it("rejects conflicting ordinary/private rows or duplicate events for one worker attempt", async () => {
    const intent = createSubmitIntent(submitPayload);
    const identity = intent.payload;
    const privateIntent = { ...intent, topic: COMPLETED_FILL_DISPATCH_TOPIC };
    const eventData = { applicationTaskId: identity.applicationTaskId, userId: identity.userId, jobId: identity.jobId,
      sessionId: identity.sessionId, fillTurnId: identity.fillTurnId, approvalId: identity.receiptId, receiptId: identity.receiptId,
      constraintHash: identity.constraintHash, workerTaskId: identity.workerTaskId };
    const outboxRows = vi.fn();
    const events = vi.fn();
    const tx = { agentOutbox: { findMany: outboxRows }, applicationTaskEvent: { findMany: events } }
      as unknown as Parameters<typeof resolveExistingSubmitIntent>[0];

    outboxRows.mockResolvedValueOnce([intent, privateIntent]);
    events.mockResolvedValueOnce([{ data: eventData }]);
    await expect(resolveExistingSubmitIntent(tx, intent)).rejects.toThrow("conflicts with the current approved attempt");

    outboxRows.mockResolvedValueOnce([privateIntent]);
    events.mockResolvedValueOnce([{ data: eventData }, { data: { ...eventData, receiptId: "another-approval" } }]);
    await expect(resolveExistingSubmitIntent(tx, intent)).rejects.toThrow("conflicts with the current approved attempt");
  });

  it("rejects a changed outbox identity or submission event", async () => {
    const intent = createSubmitIntent(submitPayload);
    const identity = intent.payload;
    const queuedEvent = {
      applicationTaskId: identity.applicationTaskId,
      userId: identity.userId,
      jobId: identity.jobId,
      sessionId: identity.sessionId,
      fillTurnId: identity.fillTurnId,
      approvalId: identity.receiptId,
      receiptId: identity.receiptId,
      constraintHash: identity.constraintHash,
      workerTaskId: identity.workerTaskId,
    };
    const outboxRows = vi.fn();
    const events = vi.fn();
    const tx = {
      agentOutbox: { findMany: outboxRows },
      applicationTaskEvent: { findMany: events },
    } as unknown as Parameters<typeof resolveExistingSubmitIntent>[0];

    outboxRows.mockResolvedValueOnce([{
      ...intent,
      payload: { ...intent.payload, fillTurnId: "another-turn" },
    }]);
    events.mockResolvedValueOnce([{ data: queuedEvent }]);
    await expect(resolveExistingSubmitIntent(tx, intent)).rejects.toThrow("conflicts with the current approved attempt");

    outboxRows.mockResolvedValueOnce([intent]);
    events.mockResolvedValueOnce([{ data: { ...queuedEvent, receiptId: "another-approval" } }]);
    await expect(resolveExistingSubmitIntent(tx, intent)).rejects.toThrow("conflicts with the current approved attempt");
  });

  it.each([
    ["filling", "submission_authorized"],
    ["filling", "browser_active"],
    ["filling", "submission_request_started"],
    ["submitted", "submission_verified"],
    ["failed", "execution_failed"],
    ["failed", "submission_blocked"],
    ["failed", "worker_failed"],
  ])("allows replay for %s at %s", (status, checkpoint) => {
    expect(isReplayableSubmitState(status, checkpoint)).toBe(true);
  });

  it.each([
    ["waiting_for_user", "submission_uncertain"],
    ["filling", "form_filled"],
    ["submitted", "submission_request_started"],
    ["failed", "unknown_failure"],
    ["filling", null],
  ])("rejects replay for %s at %s", (status, checkpoint) => {
    expect(isReplayableSubmitState(status, checkpoint)).toBe(false);
  });
});
