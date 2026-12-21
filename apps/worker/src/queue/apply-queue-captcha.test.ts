import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const fakePage = {
    goto: vi.fn().mockResolvedValue(undefined),
    url: vi.fn().mockReturnValue("https://jobs.example/apply"),
    context: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn().mockResolvedValue(false),
    mainFrame: vi.fn(),
  };
  const fakeContext = {
    close: vi.fn().mockResolvedValue(undefined),
    pages: vi.fn(() => [fakePage]),
    route: vi.fn().mockResolvedValue(undefined),
    unroute: vi.fn().mockResolvedValue(undefined),
  };
  fakePage.context.mockReturnValue(fakeContext);
  fakePage.mainFrame.mockReturnValue({ page: () => fakePage });
  const outcomeTransaction = { nextId: 1000, currentId: null as string | null };
  const outcomeQuery = vi.fn(async (sql: string, _values?: readonly unknown[]) => {
    if (sql === "BEGIN") {
      outcomeTransaction.currentId = String(outcomeTransaction.nextId++);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("pg_current_xact_id()::text AS transaction_id")) {
      return { rows: outcomeTransaction.currentId ? [{ transaction_id: outcomeTransaction.currentId }] : [], rowCount: 1 };
    }
    if (sql === "COMMIT" || sql === "ROLLBACK") {
      outcomeTransaction.currentId = null;
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM "agent_sessions"')) return _values?.[0] === "agent-session-1" && _values[1] === "user-1"
      ? { rows: [{ id: "agent-session-1" }], rowCount: 1 } : { rows: [], rowCount: 0 };
    if (sql.includes('FROM "agent_turns"')) return _values?.[0] === "agent-turn-1" && _values[1] === "agent-session-1" && _values[2] === "user-1"
      ? { rows: [{ id: "agent-turn-1" }], rowCount: 1 } : { rows: [], rowCount: 0 };
    if (sql.includes('FROM "sub_agent_tasks"')) return _values?.[0] === "agent-session-1" && _values[1] === "agent-turn-1" && _values[2] === "user-1"
      ? { rows: [{ id: "filler-1" }], rowCount: 1 } : { rows: [], rowCount: 0 };
    if (sql.includes('SELECT "sessionId", "fillTurnId", "fillTurnSessionId", "fillTurnUserId"')) {
      return _values?.[0] === "application-task-1" && _values[1] === "user-1" && _values[2] === "job-1"
        ? { rows: [{ sessionId: "agent-session-1", fillTurnId: "agent-turn-1", fillTurnSessionId: "agent-session-1", fillTurnUserId: "user-1" }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM "Job"')) return _values?.[0] === "job-1" && _values[1] === "user-1"
      ? { rows: [{ id: "job-1" }], rowCount: 1 } : { rows: [], rowCount: 0 };
    if (sql.startsWith("UPDATE application_tasks SET status =")) return { rows: [{ sessionId: "agent-session-1" }], rowCount: 1 };
    if (sql.startsWith('UPDATE "Job" SET status =')) return { rows: [{ id: "job-1" }], rowCount: 1 };
    if (sql.includes("INSERT INTO apply_results")) return { rows: [{ id: 1 }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });
  const outcomeClient = { query: outcomeQuery, release: vi.fn() };

  return {
    workerHandler: undefined as undefined | ((job: { id: string; data: Record<string, unknown> }) => Promise<void>),
    fakePage,
    fakeContext,
    checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
    withCloakContext: vi.fn(),
    insertApplyResult: vi.fn().mockResolvedValue(1),
    query: vi.fn().mockResolvedValue({ rowCount: 1 }),
    outcomeTransaction,
    outcomeQuery,
    outcomeClient,
    stopProbePollNow: vi.fn().mockResolvedValue(undefined),
    loadTaskContext: vi.fn(),
    detectCaptcha: vi.fn(),
    detectFlow: vi.fn(),
    runGreenhouseFlow: vi.fn(),
    runSmartRecruitersFlow: vi.fn(),
    claimApplicationTask: vi.fn().mockResolvedValue(true),
    isUserActive: vi.fn().mockResolvedValue(true),
    completeFillForReview: vi.fn().mockResolvedValue(true),
    finishApplicationTask: vi.fn().mockResolvedValue("current"),
    pauseForFormInput: vi.fn().mockResolvedValue(undefined),
    applicationTaskStillActive: vi.fn().mockResolvedValue(true),
    createNotification: vi.fn().mockResolvedValue(undefined),
    notifyApplyResult: vi.fn().mockResolvedValue(undefined),
    agentRun: vi.fn(),
    runtimeFeatureEnabled: vi.fn().mockResolvedValue(true),
    loadAtsPolicy: vi.fn(),
    canUseAtsSource: vi.fn().mockReturnValue(true),
    claimUnattendedSubmission: vi.fn().mockResolvedValue("claimed"),
    releaseUncertainSubmission: vi.fn().mockResolvedValue({ kind: "current", value: true }),
    updateJobForSubmission: vi.fn().mockResolvedValue({ kind: "current", value: true }),
    recordSubmissionExecutionSettled: vi.fn().mockResolvedValue(true),
  };
});
const approvalMocks = vi.hoisted(() => ({
  inspectSubmission: vi.fn().mockResolvedValue({
    id: "approval-1",
    type: "submit_application",
    status: "approved",
    scope: {
      userId: "user-1",
      sessionId: "agent-session-1",
      turnId: "agent-turn-1",
      jobId: "job-1",
      toolCallId: "application-submit:application-task-1",
      action: "submit_application",
    },
    payload: { applicationTaskId: "application-task-1", jobId: "job-1" },
  }),
}));
const submitToolMocks = vi.hoisted(() => ({ create: vi.fn() }));

vi.mock("bullmq", () => ({
  Queue: vi.fn().mockImplementation(() => ({ add: vi.fn() })),
  Worker: vi.fn().mockImplementation((_name, handler) => {
    mocks.workerHandler = handler;
    return { on: vi.fn(), close: vi.fn(), isRunning: vi.fn() };
  }),
}));

vi.mock("ioredis", () => ({
  Redis: vi.fn().mockImplementation(() => ({ disconnect: vi.fn() })),
}));

vi.mock("../rate-limit.js", () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock("../cloak/pool.js", () => ({
  withCloakContext: mocks.withCloakContext,
}));
vi.mock("../cloak/captcha.js", () => ({
  detectCaptcha: mocks.detectCaptcha,
}));
vi.mock("../db/apply-results.js", () => ({
  insertApplyResult: mocks.insertApplyResult,
  getPool: vi.fn(() => ({ query: mocks.query, connect: vi.fn().mockResolvedValue(mocks.outcomeClient) })),
}));
vi.mock("../db/budget.js", () => ({
  checkBudget: vi.fn().mockResolvedValue({ allowed: true, used: 0, limit: 10 }),
  incrementBudget: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../db/form-patterns.js", () => ({
  findFormPattern: vi.fn().mockResolvedValue(null),
  recordPatternFailure: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../db/load-task-context.js", () => ({
  loadTaskContext: mocks.loadTaskContext,
}));
vi.mock("../harness/agent-harness.js", () => ({
  AgentHarness: vi.fn().mockImplementation(() => ({
    run: mocks.agentRun,
  })),
}));
vi.mock("../flows/index.js", () => ({ detectFlow: mocks.detectFlow }));
vi.mock("../flows/greenhouse-flow.js", () => ({
  runGreenhouseFlow: mocks.runGreenhouseFlow,
}));
vi.mock("../flows/workday-flow.js", () => ({ runWorkdayFlow: vi.fn() }));
vi.mock("../flows/lever-flow.js", () => ({ runLeverFlow: vi.fn() }));
vi.mock("../flows/personio-flow.js", () => ({ runPersonioFlow: vi.fn() }));
vi.mock("../flows/smartrecruiters-flow.js", () => ({
  runSmartRecruitersFlow: mocks.runSmartRecruitersFlow,
}));
vi.mock("../notifications/notify-apply-result.js", () => ({
  notifyApplyResult: mocks.notifyApplyResult,
}));
vi.mock("../notifications/create-notification.js", () => ({
  createNotification: mocks.createNotification,
}));
vi.mock("../patterns/confidence.js", () => ({ shouldUsePattern: vi.fn(() => false) }));
vi.mock("../patterns/replay.js", () => ({ replayPattern: vi.fn() }));
vi.mock("../admin/runtime-feature-flags.js", () => ({
  isWorkerFeatureEnabled: mocks.runtimeFeatureEnabled,
}));
vi.mock("../admin/ats-policy.js", () => ({
  loadEffectiveAtsPolicy: mocks.loadAtsPolicy,
  canUseAtsSource: mocks.canUseAtsSource,
}));
vi.mock("../db/application-task-state.js", () => ({
  CAPTCHA_USER_TAKEOVER_MESSAGE: "CAPTCHA detected. User takeover is required; no bypass was attempted.",
  CHALLENGE_DETECTION_FAILED_MESSAGE: "Challenge detection failed. User takeover is required; no bypass was attempted.",
  USER_TAKEOVER_CHECKPOINT: "user_takeover",
  claimApplicationTask: mocks.claimApplicationTask,
  completeFillForReview: mocks.completeFillForReview,
  finishApplicationTask: mocks.finishApplicationTask,
  isUserActive: mocks.isUserActive,
  pauseForFormInput: mocks.pauseForFormInput,
  applicationTaskStillActive: mocks.applicationTaskStillActive,
  needsUserTakeover: vi.fn(() => false),
}));
vi.mock("../db/submission-guard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db/submission-guard.js")>();
  return {
    ...actual,
    claimUnattendedSubmission: mocks.claimUnattendedSubmission,
    releaseUncertainSubmission: mocks.releaseUncertainSubmission,
    updateJobForSubmission: mocks.updateJobForSubmission,
  };
});
vi.mock("./application-submit-fence.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./application-submit-fence.js")>();
  return { ...actual, recordSubmissionExecutionSettled: mocks.recordSubmissionExecutionSettled };
});
vi.mock("../runtime/approval/pg-store.js", () => ({
  createPgApprovalStore: vi.fn(() => ({ inspectSubmission: approvalMocks.inspectSubmission })),
}));
vi.mock("../runtime/interrupt/application-submission-probe.js", () => ({
  acquireApplicationSubmissionStartFence: vi.fn(),
  isApplicationSubmissionStopped: vi.fn().mockResolvedValue(false),
  startApplicationSubmissionStopProbe: vi.fn(() => ({ pollNow: mocks.stopProbePollNow, stop: vi.fn() })),
}));
vi.mock("../runtime/tools/application-submit-tool.js", () => ({
  createPgApplicationSubmitTool: submitToolMocks.create.mockImplementation((
    { submit }: { submit: (input: { beforeSubmit: (intent?: unknown) => Promise<boolean> }) => Promise<unknown> },
  ) => ({
    execute: async () => {
      try {
        await submit({ beforeSubmit: async () => true });
        return { status: "submitted", confirmationId: "application:application-task-1", postSubmitUrl: null, errorCode: null, output: null };
      } catch (error) {
        const errorCode = error && typeof error === "object" && "code" in error && typeof error.code === "string"
          ? error.code
          : "browser_failed";
        return { status: "failed", confirmationId: null, postSubmitUrl: null, errorCode, output: null };
      }
    },
  })),
}));
vi.mock("node:fs", () => ({ unlinkSync: vi.fn() }));

const payload = {
  applicationTaskId: "application-task-1",
  operation: "submit",
  userId: "user-1",
  jobId: "job-1",
  sessionId: "agent-session-1",
  fillTurnId: "agent-turn-1",
  applyUrl: "https://jobs.example/apply",
  personaId: "persona-1",
  resumePath: "/resume.pdf",
  dryRun: true,
  receiptId: "approval-1",
  constraintHash: "c".repeat(64),
};

const submissionIdentity = {
  sessionId: "agent-session-1",
  fillTurnId: "agent-turn-1",
  applicationTaskId: "application-task-1",
  userId: "user-1",
  jobId: "job-1",
  approvalId: "approval-1",
  constraintHash: "c".repeat(64),
};

function outcomeValues(fragment: string): readonly unknown[] | undefined {
  return mocks.outcomeQuery.mock.calls.find(([sql]) => sql.includes(fragment))?.[1];
}

function expectTaskOutcome(status: string, checkpoint: string, error: string | null): void {
  expect(outcomeValues("UPDATE application_tasks SET status = $2")).toEqual([
    payload.applicationTaskId, status, checkpoint, error, payload.userId, payload.jobId, payload.sessionId, payload.fillTurnId,
  ]);
}

function expectJobOutcome(status: string, workflowState: string, applied: boolean): void {
  expect(outcomeValues('UPDATE "Job" SET status = $1::"JobStatus"')).toEqual([
    status, workflowState, applied, payload.jobId, payload.userId, ["submitting"], ["saved"],
  ]);
}

function expectApplyResult(status: string, error: string | null, atsType: string | null, flowUsed: string | null): void {
  expect(outcomeValues("INSERT INTO apply_results")).toEqual([
    payload.userId, payload.jobId, "unattended", atsType, flowUsed, status, error, expect.any(Number),
  ]);
}

function expectExactSubmitClaim(): void {
  expect(mocks.claimUnattendedSubmission).toHaveBeenCalledWith(expect.anything(), submissionIdentity, "captcha-worker-task-1");
  const claimOrder = mocks.claimUnattendedSubmission.mock.invocationCallOrder[0];
  const contextOrder = mocks.loadTaskContext.mock.invocationCallOrder[0];
  expect(claimOrder).toBeDefined();
  expect(contextOrder).toBeDefined();
  expect(claimOrder).toBeLessThan(contextOrder!);
}

describe("apply-queue CAPTCHA handling", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.workerHandler = undefined;
    mocks.fakePage.goto.mockResolvedValue(undefined);
    mocks.outcomeTransaction.nextId = 1000;
    mocks.outcomeTransaction.currentId = null;
    mocks.outcomeQuery.mockClear();
    mocks.outcomeClient.release.mockClear();
    mocks.stopProbePollNow.mockReset().mockResolvedValue(undefined);
    mocks.fakePage.url.mockReturnValue(payload.applyUrl);
    mocks.withCloakContext.mockImplementation(async (_userId: string, fn: (page: typeof mocks.fakePage) => Promise<void>) => {
      await fn(mocks.fakePage);
    });
    mocks.loadTaskContext.mockResolvedValue({
      applyUrl: payload.applyUrl,
      persona: { firstName: "Ada" },
      coverLetterText: "",
      jobTitle: "Engineer",
      jobCompany: "Example",
      jobKeywords: "typescript",
      resumeTempPath: null,
    });
    mocks.detectCaptcha.mockResolvedValue(false);
    mocks.detectFlow.mockReturnValue(null);
    mocks.runtimeFeatureEnabled.mockResolvedValue(true);
    mocks.loadAtsPolicy.mockResolvedValue({ configured: true, version: 1, allowAutoApply: true });
    mocks.canUseAtsSource.mockReturnValue(true);
    mocks.runGreenhouseFlow.mockResolvedValue({ status: "submitted", durationMs: 1 });
    mocks.runSmartRecruitersFlow.mockResolvedValue({ status: "submitted", durationMs: 1 });
    mocks.agentRun.mockResolvedValue({ status: "submitted", durationMs: 1 });
    approvalMocks.inspectSubmission.mockResolvedValue({
      id: "approval-1",
      type: "submit_application",
      status: "approved",
      scope: {
        userId: "user-1",
        sessionId: "agent-session-1",
        turnId: "agent-turn-1",
        jobId: "job-1",
        toolCallId: "application-submit:application-task-1",
        action: "submit_application",
      },
      payload: { applicationTaskId: "application-task-1", jobId: "job-1" },
    });
    submitToolMocks.create.mockClear();
    await import("./apply-queue.js");
  });

  it("stops for human takeover without trying to bypass a CAPTCHA", async () => {
    mocks.detectCaptcha.mockResolvedValueOnce(true);

    await expect(mocks.workerHandler?.({ id: "captcha-worker-task-1", data: payload })).resolves.toBeUndefined();

    expectExactSubmitClaim();
    expectTaskOutcome("waiting_for_user", "user_takeover", "CAPTCHA detected. User takeover is required; no bypass was attempted.");
    expectJobOutcome("saved", "submitting", false);
    expectApplyResult("manual", "CAPTCHA detected. User takeover is required; no bypass was attempted.", "unknown", null);
    expect(mocks.createNotification).toHaveBeenCalledWith("user-1", {
      type: "apply_manual",
      title: "Example ⚠️",
      body: "Engineer",
      jobId: "job-1",
    });
    expect(mocks.runGreenhouseFlow).not.toHaveBeenCalled();
    expect(mocks.finishApplicationTask).not.toHaveBeenCalled();
  });

  it("uses the Greenhouse flow when no human-handoff condition is found", async () => {
    mocks.detectFlow.mockReturnValueOnce("greenhouse");
    mocks.fakePage.url.mockReturnValue("https://boards.greenhouse.io/example/jobs/123/apply");

    await expect(mocks.workerHandler?.({ id: "captcha-worker-task-1", data: payload })).resolves.toBeUndefined();

    expectExactSubmitClaim();
    expect(mocks.fakePage.goto).toHaveBeenCalledTimes(1);
    expect(mocks.runGreenhouseFlow).toHaveBeenCalled();
    expectTaskOutcome("submitted", "submission_verified", null);
    expectJobOutcome("applied", "submitted", true);
    expectApplyResult("submitted", null, "greenhouse", "application.submit");
    expect(mocks.createNotification).toHaveBeenCalledWith("user-1", {
      type: "apply_submitted",
      title: "Example ✅",
      body: "Engineer",
      jobId: "job-1",
    });
    expect(mocks.updateJobForSubmission).not.toHaveBeenCalled();
  });

  it("fails closed when challenge detection is unavailable", async () => {
    mocks.detectCaptcha.mockRejectedValueOnce(new Error("page evaluation failed"));

    await expect(mocks.workerHandler?.({ id: "captcha-worker-task-1", data: payload })).resolves.toBeUndefined();

    expectExactSubmitClaim();
    expect(mocks.runGreenhouseFlow).not.toHaveBeenCalled();
    expectTaskOutcome("waiting_for_user", "user_takeover", "Challenge detection failed. User takeover is required; no bypass was attempted.");
    expectJobOutcome("saved", "submitting", false);
    expectApplyResult("manual", "Challenge detection failed. User takeover is required; no bypass was attempted.", "unknown", null);
    expect(mocks.finishApplicationTask).not.toHaveBeenCalled();
  });

  it("stops before submit when a challenge appears during the browser pass", async () => {
    mocks.detectCaptcha.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    mocks.agentRun.mockImplementationOnce(async (_page: unknown, task: { beforeSubmit?: (intent?: { url: string; method: string }) => Promise<boolean> }) => {
      const allowed = await task.beforeSubmit?.({ url: "https://jobs.example/apply", method: "POST" });
      return allowed
        ? { status: "submitted", durationMs: 1 }
        : { status: "submission_blocked", durationMs: 1, error: "Submission blocked: runtime authorization guard denied the submit." };
    });

    await expect(mocks.workerHandler?.({ id: "captcha-worker-task-1", data: payload })).resolves.toBeUndefined();

    expectExactSubmitClaim();
    expectTaskOutcome("waiting_for_user", "user_takeover", "CAPTCHA detected. User takeover is required; no bypass was attempted.");
    expectJobOutcome("saved", "submitting", false);
    expectApplyResult("manual", "CAPTCHA detected. User takeover is required; no bypass was attempted.", "unknown", null);
    expect(mocks.finishApplicationTask).not.toHaveBeenCalled();
  });

  it("uses the SmartRecruiters flow instead of the generic fallback", async () => {
    mocks.detectFlow.mockReturnValueOnce("smartrecruiters");
    mocks.fakePage.url.mockReturnValue("https://jobs.smartrecruiters.com/Example/123");

    await expect(mocks.workerHandler?.({ id: "captcha-worker-task-1", data: payload })).resolves.toBeUndefined();

    expectExactSubmitClaim();
    expect(mocks.runSmartRecruitersFlow).toHaveBeenCalledWith(
      mocks.fakePage,
      expect.objectContaining({ jobId: "job-1" })
    );
    expectTaskOutcome("submitted", "submission_verified", null);
    expectJobOutcome("applied", "submitted", true);
    expectApplyResult("submitted", null, "smartrecruiters", "application.submit");
  });
});
