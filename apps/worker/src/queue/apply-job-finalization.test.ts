import { describe, expect, it, vi } from "vitest";
import type { ApplyJobRunContext } from "./apply-job-runner.js";
import { createApplyJobFinalization, persistStoppedSubmission } from "./apply-job-finalization.js";

const mocks = vi.hoisted(() => ({
  finishTask: vi.fn(), insertResult: vi.fn(), persistOutcome: vi.fn(), notify: vi.fn(),
}));
vi.mock("../db/apply-results.js", () => ({ getPool: vi.fn(() => ({})), insertApplyResult: mocks.insertResult }));
vi.mock("../db/application-task-state.js", () => ({
  finishApplicationTask: mocks.finishTask, USER_TAKEOVER_CHECKPOINT: "user_takeover",
}));
vi.mock("../db/submission-guard.js", () => ({
  updateJobForSubmission: vi.fn(), UNCONFIRMED_SUBMISSION_MESSAGE: "Submit result is unconfirmed.",
}));
vi.mock("../db/application-submit-outcome.js", () => ({ persistApplicationSubmitOutcome: mocks.persistOutcome }));
vi.mock("../notifications/create-notification.js", () => ({ createNotification: vi.fn() }));
vi.mock("./apply-job-outcomes.js", () => ({ createApplyResultNotification: mocks.notify }));
vi.mock("./legacy-apply-outcomes.js", () => ({}));

describe("apply job finalization", () => {
  it("releases a held submission fence exactly once", async () => {
    const release = vi.fn().mockResolvedValue(undefined);
    const context = {
      state: {
        activePageCloseRef: { current: null },
        activeSubmissionContextClose: null,
        activeSubmissionContextClosePromise: null,
        pendingSubmissionFence: { release },
        submissionFenceRelease: null,
        submissionFenceTimer: null,
        turnStopped: false,
        stopController: new AbortController(),
      },
    } as unknown as ApplyJobRunContext;
    const lifecycle = createApplyJobFinalization(context);

    await lifecycle.releaseSubmissionFence(true);
    await lifecycle.releaseSubmissionFence(false);

    expect(release).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledWith(true);
    expect(context.state.pendingSubmissionFence).toBeNull();
  });

  it.each([
    ["current", "written", true, false],
    ["already_current", "written", true, false],
    ["unconfirmed", "failed", false, false],
    ["superseded", "superseded", false, true],
  ] as const)("sets the application-finalized flag only for confirmed %s uncertainty", async (
    outcome, expected, finalized, superseded,
  ) => {
    mocks.finishTask.mockReset().mockResolvedValueOnce(outcome);
    const state = { applicationTaskFinalized: false, submissionSuperseded: false, submissionUncertainWrite: null };
    const context = {
      state,
      payload: { applicationTaskId: "task" },
      submissionIdentity: {
        applicationTaskId: "task", userId: "user", jobId: "job", sessionId: "session", fillTurnId: "turn",
        approvalId: "approval", constraintHash: "a".repeat(64),
      },
    } as unknown as ApplyJobRunContext;

    await expect(createApplyJobFinalization(context).markSubmissionUncertain("safe uncertainty"))
      .resolves.toBe(expected);

    expect(state.applicationTaskFinalized).toBe(finalized);
    expect(state.submissionSuperseded).toBe(superseded);
  });

  it("keeps an uncertain result in recovery when its durable write throws", async () => {
    mocks.finishTask.mockReset().mockRejectedValueOnce(new Error("database unavailable"));
    const state = { applicationTaskFinalized: false, submissionSuperseded: false, submissionUncertainWrite: null };
    const context = {
      state,
      payload: { applicationTaskId: "task" },
      submissionIdentity: {
        applicationTaskId: "task", userId: "user", jobId: "job", sessionId: "session", fillTurnId: "turn",
        approvalId: "approval", constraintHash: "a".repeat(64),
      },
    } as unknown as ApplyJobRunContext;

    await expect(createApplyJobFinalization(context).markSubmissionUncertain("safe uncertainty")).resolves.toBe("failed");
    expect(state.applicationTaskFinalized).toBe(false);
  });

  it.each(["queued", "submitting"] as const)("persists a Stop result only with the exact %s Job stage", async (jobWorkflowState) => {
    mocks.insertResult.mockReset();
    mocks.persistOutcome.mockReset().mockResolvedValueOnce("current");
    mocks.notify.mockReset();

    await expect(persistStoppedSubmission({
      identity: {
        applicationTaskId: "task", userId: "user", jobId: "job", sessionId: "session", fillTurnId: "turn",
        approvalId: "approval", constraintHash: "a".repeat(64),
      },
      startedAt: Date.now(), jobWorkflowState,
    })).resolves.toBe("written");

    expect(mocks.persistOutcome).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      status: "failed", checkpoint: "turn_stopped_before_submit",
      job: expect.objectContaining({ expectedWorkflowStates: [jobWorkflowState] }),
      applyResult: expect.objectContaining({ flowUsed: "application.submit", status: "failed" }),
    }));
    expect(mocks.insertResult).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("does not repeat a Stop result or notification for an already-current Task and Job", async () => {
    mocks.insertResult.mockReset();
    mocks.persistOutcome.mockReset().mockResolvedValueOnce("already_current");
    mocks.notify.mockReset();

    await expect(persistStoppedSubmission({
      identity: {
        applicationTaskId: "task", userId: "user", jobId: "job", sessionId: "session", fillTurnId: "turn",
        approvalId: "approval", constraintHash: "a".repeat(64),
      },
      startedAt: Date.now(), jobWorkflowState: "queued",
    })).resolves.toBe("already_current");

    expect(mocks.insertResult).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });
});
