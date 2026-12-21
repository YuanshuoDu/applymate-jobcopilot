import { describe, expect, it, vi } from "vitest";
import { createNotification } from "../notifications/create-notification.js";
import { createApplyResultNotification, handOffUnavailableUnattendedTask, persistApplyJobOutcome } from "./apply-job-outcomes.js";

const mocks = vi.hoisted(() => ({
  insertResult: vi.fn(), persistOutcome: vi.fn(), notifyEmail: vi.fn(), purge: vi.fn(), updateJob: vi.fn(),
}));
vi.mock("../db/apply-results.js", () => ({ getPool: vi.fn(() => ({})), insertApplyResult: mocks.insertResult }));
vi.mock("../db/application-submit-outcome.js", () => ({ persistApplicationSubmitOutcome: mocks.persistOutcome }));
vi.mock("../db/application-task-state.js", () => ({
  finishApplicationTask: vi.fn(), needsUserTakeover: vi.fn(() => false), USER_TAKEOVER_CHECKPOINT: "user_takeover",
  CAPTCHA_USER_TAKEOVER_MESSAGE: "CAPTCHA detected.", CHALLENGE_DETECTION_FAILED_MESSAGE: "Challenge detection failed.",
}));
vi.mock("../db/submission-guard.js", () => ({
  updateJobForSubmission: mocks.updateJob, UNCONFIRMED_SUBMISSION_MESSAGE: "Submit result is unconfirmed.",
}));
vi.mock("../notifications/create-notification.js", () => ({ createNotification: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../notifications/notify-apply-result.js", () => ({ notifyApplyResult: mocks.notifyEmail }));
vi.mock("../notifications/purge-cover-letters.js", () => ({ purgeTemporaryGeneratedCoverLetters: mocks.purge }));
vi.mock("./legacy-apply-outcomes.js", () => ({}));
vi.mock("./unattended-apply-control.js", () => ({ UNATTENDED_APPLY_UNAVAILABLE_MESSAGE: "Unattended apply unavailable." }));

const identity = {
  applicationTaskId: "task", userId: "user", jobId: "job", sessionId: "session", fillTurnId: "turn",
  approvalId: "approval", constraintHash: "a".repeat(64),
};

function submittedContext() {
  return {
    payload: { applicationTaskId: "task", operation: "submit", userId: "user", jobId: "job" },
    submissionIdentity: identity,
    taskContext: { jobTitle: "Engineer", jobCompany: "Acme", applyUrl: "https://example.test/apply" },
    startedAt: Date.now(),
    state: {
      challengeBoundary: null, turnStopped: false, submissionAcknowledgementUncertain: false,
      submissionRequestStarted: false, submissionTaskInactive: false, submissionFenceUnavailable: false,
      applicationTaskFinalized: false, resultWriteStarted: false, resultWritten: false,
      queueCatchStarted: false, submissionSuperseded: false, usedFlow: "greenhouse", flow: "greenhouse",
    },
  };
}

describe("application outcome notifications", () => {
  it("keeps status-specific notification type and title", async () => {
    await createApplyResultNotification({
      userId: "user",
      jobId: "job",
      jobTitle: "Engineer",
      jobCompany: "Acme",
      status: "failed",
    });

    expect(createNotification).toHaveBeenCalledWith("user", {
      type: "apply_failed",
      title: "Acme ❌",
      body: "Engineer",
      jobId: "job",
    });
  });

  it("leaves a submitted Task and Job in recovery when their paired outcome is unconfirmed", async () => {
    vi.mocked(createNotification).mockClear();
    mocks.insertResult.mockReset();
    mocks.persistOutcome.mockReset().mockResolvedValueOnce("unconfirmed");
    mocks.notifyEmail.mockReset().mockResolvedValue(undefined);
    mocks.purge.mockReset().mockResolvedValue(undefined);
    const context = submittedContext();

    await expect(persistApplyJobOutcome(context as never, {} as never, { status: "submitted" } as never))
      .rejects.toThrow("Application Task and Job outcome requires exact attempt recovery.");

    expect(context.state.applicationTaskFinalized).toBe(false);
    expect(mocks.persistOutcome).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      identity, status: "submitted", checkpoint: "submission_verified",
      job: expect.objectContaining({ expectedStatuses: ["saved"], expectedWorkflowStates: ["submitting"] }),
      applyResult: expect.objectContaining({ status: "submitted", flowUsed: "greenhouse" }),
    }));
    expect(mocks.insertResult).not.toHaveBeenCalled();
    expect(mocks.updateJob).not.toHaveBeenCalled();
    expect(createNotification).not.toHaveBeenCalled();
    expect(mocks.notifyEmail).not.toHaveBeenCalled();
    expect(mocks.purge).not.toHaveBeenCalled();
  });

  it("emits the submitted result and notifications only after the paired durable write is current", async () => {
    mocks.insertResult.mockReset();
    mocks.persistOutcome.mockReset().mockResolvedValueOnce("current");
    mocks.notifyEmail.mockReset().mockResolvedValue(undefined);
    mocks.purge.mockReset().mockResolvedValue(undefined);
    const context = submittedContext();

    await persistApplyJobOutcome(context as never, {} as never, { status: "submitted" } as never);

    expect(context.state.applicationTaskFinalized).toBe(true);
    expect(context.state.resultWritten).toBe(true);
    expect(mocks.persistOutcome).toHaveBeenCalledOnce();
    expect(mocks.insertResult).not.toHaveBeenCalled();
    expect(createNotification).toHaveBeenCalledOnce();
    expect(mocks.notifyEmail).toHaveBeenCalledOnce();
    expect(mocks.updateJob).not.toHaveBeenCalled();
    expect(mocks.purge).toHaveBeenCalledOnce();
  });

  it("does not create another result, notification, or email for an exact current replay", async () => {
    vi.mocked(createNotification).mockClear();
    mocks.insertResult.mockReset();
    mocks.persistOutcome.mockReset().mockResolvedValueOnce("already_current");
    mocks.notifyEmail.mockReset();
    mocks.purge.mockReset();
    const context = submittedContext();

    await persistApplyJobOutcome(context as never, {} as never, { status: "submitted" } as never);

    expect(context.state.applicationTaskFinalized).toBe(true);
    expect(context.state.resultWritten).toBe(false);
    expect(mocks.insertResult).not.toHaveBeenCalled();
    expect(createNotification).not.toHaveBeenCalled();
    expect(mocks.notifyEmail).not.toHaveBeenCalled();
    expect(mocks.purge).not.toHaveBeenCalled();
  });

  it("keeps an uncertain request out of the public result and notification path", async () => {
    vi.mocked(createNotification).mockClear();
    mocks.insertResult.mockReset();
    mocks.persistOutcome.mockReset().mockResolvedValueOnce("current");
    mocks.notifyEmail.mockReset();
    mocks.purge.mockReset();
    const context = submittedContext();
    context.state.submissionRequestStarted = true;

    await persistApplyJobOutcome(context as never, {} as never, { status: "failed", error: "uncertain" } as never);

    expect(mocks.persistOutcome).toHaveBeenCalledOnce();
    expect(mocks.persistOutcome.mock.calls[0]?.[1]).toEqual(expect.not.objectContaining({ applyResult: expect.anything() }));
    expect(context.state.resultWritten).toBe(false);
    expect(mocks.insertResult).not.toHaveBeenCalled();
    expect(createNotification).not.toHaveBeenCalled();
    expect(mocks.notifyEmail).not.toHaveBeenCalled();
    expect(mocks.purge).not.toHaveBeenCalled();
  });

  it.each(["queued", "submitting"] as const)("binds unavailable handoff to the exact %s Job stage", async (jobWorkflowState) => {
    vi.mocked(createNotification).mockClear();
    mocks.persistOutcome.mockReset().mockResolvedValueOnce("current");
    mocks.insertResult.mockReset();

    await expect(handOffUnavailableUnattendedTask({
      applicationTaskId: identity.applicationTaskId, operation: "submit", userId: identity.userId, jobId: identity.jobId,
      submissionIdentity: identity, jobWorkflowState, flow: "greenhouse", startedAt: Date.now(),
      jobTitle: "Engineer", jobCompany: "Acme",
    })).resolves.toBe("written");

    expect(mocks.persistOutcome).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      identity, status: "waiting_for_authorization", checkpoint: "form_filled",
      job: expect.objectContaining({ expectedWorkflowStates: [jobWorkflowState] }),
      applyResult: expect.objectContaining({ status: "manual", atsType: "greenhouse" }),
    }));
    expect(mocks.insertResult).not.toHaveBeenCalled();
    expect(createNotification).toHaveBeenCalledOnce();
  });

  it("does not repeat handoff result or notification for an exact already-current state", async () => {
    vi.mocked(createNotification).mockClear();
    mocks.persistOutcome.mockReset().mockResolvedValueOnce("already_current");
    mocks.insertResult.mockReset();

    await expect(handOffUnavailableUnattendedTask({
      applicationTaskId: identity.applicationTaskId, operation: "submit", userId: identity.userId, jobId: identity.jobId,
      submissionIdentity: identity, jobWorkflowState: "queued", flow: "greenhouse", startedAt: Date.now(),
      jobTitle: "Engineer", jobCompany: "Acme",
    })).resolves.toBe("already_current");

    expect(mocks.insertResult).not.toHaveBeenCalled();
    expect(createNotification).not.toHaveBeenCalled();
  });
});
