import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApplyJobProcessor } from "./apply-job-runner.js";

vi.mock("@jobcopilot/shared", () => ({
  matchesApplyTaskSubmitPayload(value: unknown, expected: unknown): boolean {
    const record = (input: unknown): input is Record<string, unknown> =>
      typeof input === "object" && input !== null && !Array.isArray(input);
    if (!record(value) || !record(expected) || value.operation !== "submit" ||
      typeof value.applyUrl !== "string" || typeof value.personaId !== "string" || typeof value.resumePath !== "string" ||
      (value.coverLetterPath !== undefined && typeof value.coverLetterPath !== "string") ||
      (value.dryRun !== undefined && typeof value.dryRun !== "boolean")) return false;
    return ["applicationTaskId", "jobId", "userId", "sessionId", "fillTurnId", "receiptId", "constraintHash"]
      .every(key => typeof value[key] === "string" && value[key].trim().length > 0 && value[key] === expected[key]);
  },
}));

const mocks = vi.hoisted(() => ({
  calls: [] as string[], urlDecisions: [] as boolean[], stopOnPoll: false,
  getPool: vi.fn(), insertApplyResult: vi.fn(),
  persistSuspendedLegacyFillOutcome: vi.fn(), persistLegacyFillErrorOutcome: vi.fn(),
  persistLegacyFillHarnessOutcome: vi.fn(), persistUnavailableLegacyFillOutcome: vi.fn(),
  persistApplicationSubmitOutcome: vi.fn(),
  claimApplicationTask: vi.fn(), finishApplicationTask: vi.fn(), isUserActive: vi.fn(),
  loadTaskContext: vi.fn(), checkRateLimit: vi.fn(), evaluateUnattendedApplyControl: vi.fn(),
  claimUnattendedSubmission: vi.fn(), updateJobForSubmission: vi.fn(),
  loadApprovedTurnScope: vi.fn(), isApplicationSubmissionStopped: vi.fn(), startApplicationSubmissionStopProbe: vi.fn(),
  handOffUnavailableUnattendedTask: vi.fn(), runApplyBrowserSession: vi.fn(),
  createApplyResultNotification: vi.fn(), recordSubmissionExecutionSettled: vi.fn(),
}));

vi.mock("../db/apply-results.js", () => ({ getPool: mocks.getPool, insertApplyResult: mocks.insertApplyResult }));
vi.mock("../db/load-task-context.js", () => ({ loadTaskContext: mocks.loadTaskContext }));
vi.mock("../db/application-task-state.js", () => ({
  claimApplicationTask: mocks.claimApplicationTask, finishApplicationTask: mocks.finishApplicationTask,
  isUserActive: mocks.isUserActive, USER_TAKEOVER_CHECKPOINT: "user_takeover",
}));
vi.mock("../db/submission-guard.js", () => ({
  claimUnattendedSubmission: mocks.claimUnattendedSubmission, updateJobForSubmission: mocks.updateJobForSubmission,
  UNCONFIRMED_SUBMISSION_MESSAGE: "Previous submit outcome is uncertain.",
}));
vi.mock("../db/application-submit-outcome.js", () => ({ persistApplicationSubmitOutcome: mocks.persistApplicationSubmitOutcome }));
vi.mock("../rate-limit.js", () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock("./unattended-apply-control.js", () => ({
  evaluateUnattendedApplyControl: mocks.evaluateUnattendedApplyControl,
  UNATTENDED_APPLY_UNAVAILABLE_MESSAGE: "Unattended apply unavailable.",
}));
vi.mock("./application-submission-route-gate.js", () => ({ loadApprovedTurnScope: mocks.loadApprovedTurnScope }));
vi.mock("../runtime/interrupt/application-submission-probe.js", () => ({
  isApplicationSubmissionStopped: mocks.isApplicationSubmissionStopped,
  startApplicationSubmissionStopProbe: mocks.startApplicationSubmissionStopProbe,
}));
vi.mock("./submission-artifact.js", () => ({}));
vi.mock("./legacy-apply-outcomes.js", () => ({
  persistSuspendedLegacyFillOutcome: mocks.persistSuspendedLegacyFillOutcome,
  persistLegacyFillErrorOutcome: mocks.persistLegacyFillErrorOutcome,
  persistLegacyFillHarnessOutcome: mocks.persistLegacyFillHarnessOutcome,
  persistUnavailableLegacyFillOutcome: mocks.persistUnavailableLegacyFillOutcome,
}));
vi.mock("./apply-job-outcomes.js", () => ({
  handOffUnavailableUnattendedTask: mocks.handOffUnavailableUnattendedTask,
  createApplyResultNotification: mocks.createApplyResultNotification,
}));
vi.mock("./apply-browser-session.js", () => ({ runApplyBrowserSession: mocks.runApplyBrowserSession }));
vi.mock("./application-submit-fence.js", () => ({ recordSubmissionExecutionSettled: mocks.recordSubmissionExecutionSettled }));

const pool = { query: vi.fn() };
const identity = {
  applicationTaskId: "application-1", userId: "user-1", jobId: "job-1", sessionId: "session-1",
  fillTurnId: "turn-1", approvalId: "approval-1", constraintHash: "a".repeat(64),
};
const submitPayload = {
  ...identity, receiptId: identity.approvalId, operation: "submit" as const,
  applyUrl: "https://jobs.example/apply", personaId: "persona-1", resumePath: "/resume.pdf",
};
const fillPayload = {
  applicationTaskId: identity.applicationTaskId, userId: identity.userId, jobId: identity.jobId,
  operation: "fill" as const, applyUrl: submitPayload.applyUrl, personaId: "persona-1", resumePath: "/resume.pdf",
};
const taskContext = {
  persona: {}, jobTitle: "Engineer", jobCompany: "Example", jobKeywords: "TypeScript",
  applyUrl: "https://jobs.example/canonical-apply", coverLetterText: null, confirmedAnswers: {},
};
const approvedScope = { ...identity, turnId: identity.fillTurnId, workerTaskId: "bull-submit", executionId: "execution-1" };

function runJob(data: unknown = submitPayload, id = "bull-submit") {
  const isQueuePaused = vi.fn().mockResolvedValue(false);
  const process = createApplyJobProcessor({ isQueuePaused });
  return { promise: process({ id, data } as never), isQueuePaused };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  mocks.calls.length = 0;
  mocks.urlDecisions.length = 0;
  mocks.stopOnPoll = false;
  mocks.getPool.mockReturnValue(pool);
  mocks.insertApplyResult.mockResolvedValue("apply-result-1");
  mocks.persistApplicationSubmitOutcome.mockResolvedValue("current");
  mocks.isUserActive.mockImplementation(async () => { mocks.calls.push("user-active"); return true; });
  mocks.claimApplicationTask.mockImplementation(async () => { mocks.calls.push("claim-fill"); return true; });
  mocks.finishApplicationTask.mockResolvedValue("current");
  mocks.checkRateLimit.mockImplementation(async () => { mocks.calls.push("rate-limit"); return { allowed: true, retryAfterMs: null }; });
  mocks.evaluateUnattendedApplyControl.mockImplementation(async () => {
    mocks.calls.push("url-control");
    return { allowed: mocks.urlDecisions.shift() ?? true, flow: "greenhouse", message: null };
  });
  mocks.loadApprovedTurnScope.mockImplementation(async () => { mocks.calls.push("approved-scope"); return approvedScope; });
  mocks.isApplicationSubmissionStopped.mockImplementation(async () => { mocks.calls.push("stop-check"); return false; });
  mocks.startApplicationSubmissionStopProbe.mockImplementation((options: { onStopped(): void }) => {
    mocks.calls.push("stop-probe");
    return {
      pollNow: async () => { mocks.calls.push("poll-stop"); if (mocks.stopOnPoll) options.onStopped(); },
      stop: vi.fn(),
    };
  });
  mocks.claimUnattendedSubmission.mockImplementation(async () => { mocks.calls.push("claim-submit"); return "claimed"; });
  mocks.loadTaskContext.mockImplementation(async () => { mocks.calls.push("load-context"); return taskContext; });
  mocks.runApplyBrowserSession.mockImplementation(async () => { mocks.calls.push("browser"); });
  mocks.handOffUnavailableUnattendedTask.mockResolvedValue("written");
  mocks.updateJobForSubmission.mockResolvedValue({ kind: "current", value: true });
  mocks.createApplyResultNotification.mockResolvedValue(undefined);
});

afterEach(() => vi.useRealTimers());

describe("apply job runner", () => {
  it("keeps a stale fill payload as a no-op before queue or browser work", async () => {
    const { promise, isQueuePaused } = runJob({ ...fillPayload, applicationTaskId: "" });
    await expect(promise).resolves.toBeUndefined();
    expect(isQueuePaused).not.toHaveBeenCalled();
    expect(mocks.loadTaskContext).not.toHaveBeenCalled();
    expect(mocks.runApplyBrowserSession).not.toHaveBeenCalled();
  });

  it("claims the exact approved submit attempt before loading provider-capable task context", async () => {
    mocks.urlDecisions.push(true, true);
    await expect(runJob().promise).resolves.toBeUndefined();

    expect(mocks.calls).toEqual([
      "user-active", "url-control", "rate-limit", "approved-scope", "stop-check", "stop-probe",
      "claim-submit", "poll-stop", "load-context", "url-control", "browser",
    ]);
    expect(mocks.claimUnattendedSubmission).toHaveBeenCalledWith(pool, identity, "bull-submit");
    expect(mocks.loadTaskContext).toHaveBeenCalledWith(pool, identity.userId, identity.jobId, submitPayload.applyUrl, identity.applicationTaskId);
    expect(mocks.evaluateUnattendedApplyControl).toHaveBeenNthCalledWith(1, pool, submitPayload.applyUrl, identity.userId);
    expect(mocks.evaluateUnattendedApplyControl).toHaveBeenNthCalledWith(2, pool, taskContext.applyUrl, identity.userId);
    expect(mocks.runApplyBrowserSession).toHaveBeenCalledTimes(1);
  });

  it.each([
    { delivery: "stale or recovered", claim: "superseded" as const },
    { delivery: "duplicate after lost acknowledgement", claim: "unavailable" as const },
    { delivery: "attempt with unknown outcome", claim: "unavailable" as const },
  ])("does not load context for a $delivery submit delivery", async ({ claim }) => {
    mocks.claimUnattendedSubmission.mockResolvedValueOnce(claim);
    await expect(runJob().promise).resolves.toBeUndefined();
    expect(mocks.calls).not.toContain("load-context");
    expect(mocks.runApplyBrowserSession).not.toHaveBeenCalled();
    expect(mocks.insertApplyResult).not.toHaveBeenCalled();
    expect(mocks.persistApplicationSubmitOutcome).not.toHaveBeenCalled();
  });

  it("keeps a failed exact claim on the existing no-state-write recovery path", async () => {
    mocks.claimUnattendedSubmission.mockRejectedValueOnce(new Error("claim unavailable"));
    await expect(runJob().promise).rejects.toThrow("claim unavailable");
    expect(mocks.calls).not.toContain("load-context");
    expect(mocks.runApplyBrowserSession).not.toHaveBeenCalled();
    expect(mocks.finishApplicationTask).not.toHaveBeenCalled();
    expect(mocks.insertApplyResult).not.toHaveBeenCalled();
  });

  it("keeps the initial URL control before submit claim and context loading", async () => {
    mocks.urlDecisions.push(false);
    await expect(runJob().promise).resolves.toBeUndefined();
    expect(mocks.claimUnattendedSubmission).not.toHaveBeenCalled();
    expect(mocks.loadTaskContext).not.toHaveBeenCalled();
    expect(mocks.handOffUnavailableUnattendedTask).toHaveBeenCalledTimes(1);
    expect(mocks.handOffUnavailableUnattendedTask).toHaveBeenCalledWith(expect.objectContaining({ jobWorkflowState: "queued" }));
    expect(mocks.runApplyBrowserSession).not.toHaveBeenCalled();
  });

  it("rechecks the canonical URL only after claim and context load", async () => {
    mocks.urlDecisions.push(true, false);
    await expect(runJob().promise).resolves.toBeUndefined();
    expect(mocks.calls.indexOf("claim-submit")).toBeLessThan(mocks.calls.indexOf("load-context"));
    expect(mocks.calls.lastIndexOf("url-control")).toBeGreaterThan(mocks.calls.indexOf("load-context"));
    expect(mocks.handOffUnavailableUnattendedTask).toHaveBeenCalledTimes(1);
    expect(mocks.handOffUnavailableUnattendedTask).toHaveBeenCalledWith(expect.objectContaining({ jobWorkflowState: "submitting" }));
    expect(mocks.runApplyBrowserSession).not.toHaveBeenCalled();
  });

  it("persists a stopped submit without loading provider-capable context or claiming an attempt", async () => {
    mocks.isApplicationSubmissionStopped.mockResolvedValueOnce(true);
    await expect(runJob().promise).resolves.toBeUndefined();
    expect(mocks.claimUnattendedSubmission).not.toHaveBeenCalled();
    expect(mocks.loadTaskContext).not.toHaveBeenCalled();
    expect(mocks.insertApplyResult).not.toHaveBeenCalled();
    expect(mocks.persistApplicationSubmitOutcome).toHaveBeenCalledWith(pool, expect.objectContaining({
      identity, status: "failed", checkpoint: "turn_stopped_before_submit", phase: "persist_stopped_submission",
      job: expect.objectContaining({ expectedWorkflowStates: ["queued"] }),
      applyResult: expect.objectContaining({ flowUsed: "application.submit", status: "failed" }),
    }));
    expect(mocks.createApplyResultNotification).toHaveBeenCalledOnce();
    expect(mocks.runApplyBrowserSession).not.toHaveBeenCalled();
  });

  it("keeps an unconfirmed pre-claim Stop outcome retryable without provider work", async () => {
    mocks.isApplicationSubmissionStopped.mockResolvedValueOnce(true);
    mocks.persistApplicationSubmitOutcome.mockResolvedValueOnce("unconfirmed");
    await expect(runJob().promise).rejects.toThrow("Stopped submit outcome was not confirmed.");
    expect(mocks.claimUnattendedSubmission).not.toHaveBeenCalled();
    expect(mocks.loadTaskContext).not.toHaveBeenCalled();
    expect(mocks.runApplyBrowserSession).not.toHaveBeenCalled();
    expect(mocks.insertApplyResult).not.toHaveBeenCalled();
  });

  it("honors a Stop observed after the exact claim without loading provider-capable context", async () => {
    mocks.stopOnPoll = true;
    await expect(runJob().promise).resolves.toBeUndefined();
    expect(mocks.calls.indexOf("claim-submit")).toBeLessThan(mocks.calls.indexOf("poll-stop"));
    expect(mocks.calls).not.toContain("load-context");
    expect(mocks.persistApplicationSubmitOutcome).toHaveBeenCalledWith(pool, expect.objectContaining({
      identity, status: "failed", checkpoint: "turn_stopped_before_submit", phase: "persist_stopped_submission",
      job: expect.objectContaining({ expectedWorkflowStates: ["submitting"] }),
    }));
    expect(mocks.createApplyResultNotification).toHaveBeenCalledOnce();
    expect(mocks.runApplyBrowserSession).not.toHaveBeenCalled();
  });

  it.each([
    ["current", false], ["already_current", false], ["superseded", false], ["unconfirmed", true],
  ] as const)("handles suspended submit finish result %s without provider work", async (outcome, retries) => {
    mocks.isUserActive.mockResolvedValueOnce(false);
    mocks.finishApplicationTask.mockResolvedValueOnce(outcome);
    const job = runJob();
    if (retries) await expect(job.promise).rejects.toThrow("Suspended submit outcome was not confirmed.");
    else await expect(job.promise).resolves.toBeUndefined();
    expect(mocks.finishApplicationTask).toHaveBeenCalledTimes(1);
    expect(mocks.claimUnattendedSubmission).not.toHaveBeenCalled();
    expect(mocks.loadTaskContext).not.toHaveBeenCalled();
    expect(mocks.runApplyBrowserSession).not.toHaveBeenCalled();
    expect(mocks.insertApplyResult).not.toHaveBeenCalled();
  });

  it("confirms a current prebrowser context failure once without a browser submission or replay", async () => {
    mocks.urlDecisions.push(true);
    mocks.loadTaskContext.mockImplementationOnce(async () => {
      mocks.calls.push("load-context");
      throw new Error("local resume preparation failed");
    });

    await expect(runJob().promise).resolves.toBeUndefined();

    expect(mocks.loadTaskContext).toHaveBeenCalledOnce();
    expect(mocks.calls.filter(call => call === "load-context")).toHaveLength(1);
    expect(mocks.runApplyBrowserSession).not.toHaveBeenCalled();
    expect(mocks.insertApplyResult).not.toHaveBeenCalled();
    expect(mocks.persistApplicationSubmitOutcome).toHaveBeenCalledOnce();
    expect(mocks.persistApplicationSubmitOutcome).toHaveBeenCalledWith(pool, expect.objectContaining({
      identity, status: "failed", checkpoint: "worker_failed", phase: "release_failed_submit_job",
      job: expect.objectContaining({ expectedStatuses: ["saved"], expectedWorkflowStates: ["submitting"] }),
      applyResult: expect.objectContaining({ status: "failed", error: "local resume preparation failed" }),
    }));
    expect(mocks.createApplyResultNotification).toHaveBeenCalledOnce();
  });

  it("keeps the legacy fill claim and context path", async () => {
    mocks.loadTaskContext.mockImplementationOnce(async () => {
      mocks.calls.push("load-context"); return { ...taskContext, applyUrl: fillPayload.applyUrl };
    });
    await expect(runJob(fillPayload, "bull-fill").promise).resolves.toBeUndefined();
    expect(mocks.calls).toEqual(["user-active", "claim-fill", "url-control", "rate-limit", "load-context", "browser"]);
    expect(mocks.claimUnattendedSubmission).not.toHaveBeenCalled();
    expect(mocks.runApplyBrowserSession).toHaveBeenCalledTimes(1);
  });
});
