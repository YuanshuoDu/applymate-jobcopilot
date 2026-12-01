import { describe, expect, it, vi } from "vitest";
import { getPool, insertApplyResult } from "../db/apply-results.js";
import { finishApplicationTask } from "../db/application-task-state.js";
import { hasCommittedReviewedSubmissionStopBeforeRelease } from "../db/reviewed-application-submit-stop.js";
import { updateJobForSubmission } from "../db/submission-guard.js";
import { createNotification } from "../notifications/create-notification.js";
import { createApplyResultNotification, persistApplyJobOutcome } from "./apply-job-outcomes.js";
import type { ApplyJobRunContext } from "./apply-job-runner.js";

vi.mock("../notifications/create-notification.js", () => ({ createNotification: vi.fn().mockResolvedValue(undefined) }));
const pool = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("../db/apply-results.js", () => ({ getPool: vi.fn(() => pool), insertApplyResult: vi.fn().mockResolvedValue(1) }));
vi.mock("../db/application-task-state.js", () => ({
  finishApplicationTask: vi.fn().mockResolvedValue("written"), CAPTCHA_USER_TAKEOVER_MESSAGE: "take over",
  CHALLENGE_DETECTION_FAILED_MESSAGE: "challenge unavailable", needsUserTakeover: vi.fn(() => false),
  USER_TAKEOVER_CHECKPOINT: "user_takeover",
}));
vi.mock("../db/reviewed-application-submit-stop.js", () => ({
  hasCommittedReviewedSubmissionStopBeforeRelease: vi.fn().mockResolvedValue(false),
  STOPPED_BEFORE_SUBMISSION_MESSAGE: "Agent turn was stopped before the application submission request started.",
}));
vi.mock("../db/submission-guard.js", () => ({
  updateJobForSubmission: vi.fn().mockResolvedValue({ kind: "current", value: true }),
  UNCONFIRMED_SUBMISSION_MESSAGE: "Previous submission result is unknown.",
}));
vi.mock("./legacy-apply-outcomes.js", () => ({}));
vi.mock("../notifications/notify-apply-result.js", () => ({ notifyApplyResult: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../notifications/purge-cover-letters.js", () => ({ purgeTemporaryGeneratedCoverLetters: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../harness/form-review.js", () => ({ inspectFormReviewNeeds: vi.fn() }));
vi.mock("./unattended-apply-control.js", () => ({ UNATTENDED_APPLY_UNAVAILABLE_MESSAGE: "unavailable" }));

const submissionScope = {
  userId: "user", sessionId: "session", turnId: "turn", fillTurnId: "turn", applicationTaskId: "task",
  jobId: "job", approvalId: "approval", constraintHash: "a".repeat(64), workerTaskId: "worker", executionId: "execution",
};

function outcomeContext(): ApplyJobRunContext {
  return {
    payload: { operation: "submit", userId: "user", jobId: "job", applicationTaskId: "task" },
    submissionIdentity: { userId: "user", sessionId: "session", fillTurnId: "turn", applicationTaskId: "task",
      jobId: "job", approvalId: "approval", constraintHash: "a".repeat(64) },
    taskContext: { jobTitle: "Engineer", jobCompany: "Acme", applyUrl: "https://example.test/apply" },
    startedAt: Date.now(), lifecycle: null,
    state: {
      approvedTurnScope: submissionScope, usedFlow: "application.submit", flow: null, submissionAcknowledgementUncertain: false,
      turnStopped: true, submissionRequestStarted: true, submissionFenceUnavailable: false, submissionTaskInactive: false,
      challengeBoundary: null, applicationTaskFinalized: false, queueCatchStarted: false, submissionSuperseded: false,
      resultWritten: false, resultWriteStarted: false, resultWriteStartedAt: null, harnessResult: null,
    },
  } as unknown as ApplyJobRunContext;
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

  it("projects a precise Stop only from the committed reviewed receipt and preserves its atomic terminal rows", async () => {
    vi.mocked(hasCommittedReviewedSubmissionStopBeforeRelease).mockResolvedValueOnce(true);
    const context = outcomeContext();
    await persistApplyJobOutcome(context, {} as never, { status: "failed", error: "raw provider status" } as never);

    expect(insertApplyResult).toHaveBeenCalledWith(expect.objectContaining({
      status: "failed", error: "Agent turn was stopped before the application submission request started.",
      flowUsed: "application.submit",
    }));
    expect(updateJobForSubmission).not.toHaveBeenCalled();
    expect(finishApplicationTask).not.toHaveBeenCalled();
    expect(context.state.applicationTaskFinalized).toBe(true);
  });

  it("keeps an unavailable or mismatched stop readback on the existing uncertain path", async () => {
    const context = outcomeContext();
    await persistApplyJobOutcome(context, {} as never, { status: "failed", error: "raw provider status" } as never);

    expect(insertApplyResult).toHaveBeenCalledWith(expect.objectContaining({ status: "manual", error: "Previous submission result is unknown." }));
    expect(updateJobForSubmission).toHaveBeenCalledOnce();
    expect(finishApplicationTask).toHaveBeenCalledWith(expect.anything(), "task", "waiting_for_user", "submission_uncertain",
      "Previous submission result is unknown.", "submit", expect.anything());
  });
});
