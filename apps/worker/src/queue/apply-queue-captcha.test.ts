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

  const tenantQuery = vi.fn(async (sql: string, values?: readonly unknown[]) => {
    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 1 };
    if (sql === "SELECT set_config($1, $2, true)") {
      expect(values).toEqual(["app.user_id", "user-1"]);
      return { rows: [{ set_config: "user-1" }], rowCount: 1 };
    }
    if (sql.includes('FROM "application_tasks"') && sql.includes('"workerTaskId" = $6')) {
      expect(sql).toContain('"id" = $1 AND "userId" = $2 AND "jobId" = $3 AND "sessionId" = $4 AND "fillTurnId" = $5');
      expect(sql).toContain('"fillTurnSessionId" = $4 AND "fillTurnUserId" = $2 AND "workerTaskId" = $6 LIMIT 2');
      expect(values).toEqual([
        "application-task-1", "user-1", "job-1", "agent-session-1", "agent-turn-1", "captcha-worker-task-1",
      ]);
      return { rows: [{
        sessionId: "agent-session-1", fillTurnId: "agent-turn-1",
        fillTurnSessionId: "agent-session-1", fillTurnUserId: "user-1",
      }], rowCount: 1 };
    }
    if (sql === 'SELECT "input" FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3') {
      expect(values).toEqual(["agent-turn-1", "agent-session-1", "user-1"]);
      return { rows: [{ input: {} }], rowCount: 1 };
    }
    if (sql.startsWith('SELECT "actor", "data", "createdAt" FROM "application_task_events"')) {
      expect(sql).toContain('WHERE "taskId" = $1');
      expect(sql).toContain('"type" = \'reviewed_application_fill_browser_started\'');
      expect(sql).toContain('"data"->>\'fillTurnId\' = $2');
      expect(sql).toContain('OR jsonb_typeof("data"->\'fillTurnId\') IS DISTINCT FROM \'string\'');
      expect(sql).toContain("LIMIT 2");
      expect(values).toEqual(["application-task-1", "agent-turn-1"]);
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith('SELECT "content" FROM "agent_artifact"')) {
      expect(sql).toContain('WHERE "id" = $1 AND "userId" = $2 AND "jobId" = $3');
      expect(values).toEqual(["application:application-task-1", "user-1", "job-1"]);
      return { rows: [], rowCount: 0 };
    }
    throw new Error("Unexpected tenant-scoped submit selector query.");
  });
  const tenantClient = { query: tenantQuery, release: vi.fn() };
  const connectTenantClient = vi.fn().mockResolvedValue(tenantClient);

  return {
    workerHandler: undefined as undefined | ((job: { id: string; data: Record<string, unknown> }) => Promise<void>),
    fakePage,
    fakeContext,
    tenantQuery,
    tenantClient,
    connectTenantClient,
    checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
    withCloakContext: vi.fn(),
    insertApplyResult: vi.fn().mockResolvedValue(1),
    query: vi.fn().mockResolvedValue({ rowCount: 1 }),
    loadTaskContext: vi.fn(),
    detectCaptcha: vi.fn(),
    detectFlow: vi.fn(),
    runGreenhouseFlow: vi.fn(),
    runSmartRecruitersFlow: vi.fn(),
    claimApplicationTask: vi.fn().mockResolvedValue(true),
    isUserActive: vi.fn().mockResolvedValue(true),
    completeFillForReview: vi.fn().mockResolvedValue(true),
    finishApplicationTask: vi.fn().mockResolvedValue(undefined),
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
  getPool: vi.fn(() => ({ query: mocks.query, connect: mocks.connectTenantClient })),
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
vi.mock("../db/submission-guard.js", () => ({
  claimUnattendedSubmission: mocks.claimUnattendedSubmission,
  releaseUncertainSubmission: mocks.releaseUncertainSubmission,
  updateJobForSubmission: mocks.updateJobForSubmission,
  UNCONFIRMED_SUBMISSION_MESSAGE: "The previous background attempt was interrupted after it started. ApplyMate did not retry it to avoid sending a duplicate application.",
}));
vi.mock("./application-submit-fence.js", () => ({
  recordSubmissionExecutionSettled: mocks.recordSubmissionExecutionSettled,
}));
vi.mock("../runtime/approval/pg-store.js", () => ({
  createPgApprovalStore: vi.fn(() => ({ inspectSubmission: approvalMocks.inspectSubmission })),
}));
vi.mock("../runtime/interrupt/application-submission-probe.js", () => ({
  acquireApplicationSubmissionStartFence: vi.fn(),
  isApplicationSubmissionStopped: vi.fn().mockResolvedValue(false),
  startApplicationSubmissionStopProbe: vi.fn(() => ({ stop: vi.fn() })),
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

describe("apply-queue CAPTCHA handling", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.workerHandler = undefined;
    mocks.fakePage.goto.mockResolvedValue(undefined);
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

    expect(mocks.insertApplyResult).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        jobId: "job-1",
        status: "manual",
        error: "CAPTCHA detected. User takeover is required; no bypass was attempted.",
      })
    );
    expect(mocks.createNotification).toHaveBeenCalledWith("user-1", {
      type: "apply_manual",
      title: "Example ⚠️",
      body: "Engineer",
      jobId: "job-1",
    });
    expect(mocks.runGreenhouseFlow).not.toHaveBeenCalled();
    expect(mocks.connectTenantClient).toHaveBeenCalledOnce();
    expect(mocks.tenantQuery).toHaveBeenCalledWith(
      'SELECT "input" FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3',
      ["agent-turn-1", "agent-session-1", "user-1"],
    );
    expect(mocks.tenantClient.release).toHaveBeenCalledOnce();
    expect(mocks.finishApplicationTask).toHaveBeenCalledWith(
      expect.anything(), "application-task-1", "waiting_for_user", "user_takeover",
      "CAPTCHA detected. User takeover is required; no bypass was attempted.", "submit", submissionIdentity,
    );
  });

  it("uses the Greenhouse flow when no human-handoff condition is found", async () => {
    mocks.detectFlow.mockReturnValueOnce("greenhouse");
    mocks.fakePage.url.mockReturnValue("https://boards.greenhouse.io/example/jobs/123/apply");

    await expect(mocks.workerHandler?.({ id: "captcha-worker-task-1", data: payload })).resolves.toBeUndefined();

    expect(mocks.fakePage.goto).toHaveBeenCalledTimes(1);
    expect(mocks.runGreenhouseFlow).toHaveBeenCalled();
    expect(mocks.insertApplyResult).toHaveBeenCalledWith(
      expect.objectContaining({ status: "submitted" })
    );
    expect(mocks.createNotification).toHaveBeenCalledWith("user-1", {
      type: "apply_submitted",
      title: "Example ✅",
      body: "Engineer",
      jobId: "job-1",
    });
    expect(mocks.updateJobForSubmission).toHaveBeenCalledWith(
      expect.anything(),
      submissionIdentity,
      { status: "applied", workflowState: "submitted", applied: true },
      "finish_apply_job_state",
    );
  });

  it("fails closed when challenge detection is unavailable", async () => {
    mocks.detectCaptcha.mockRejectedValueOnce(new Error("page evaluation failed"));

    await expect(mocks.workerHandler?.({ id: "captcha-worker-task-1", data: payload })).resolves.toBeUndefined();

    expect(mocks.runGreenhouseFlow).not.toHaveBeenCalled();
    expect(mocks.insertApplyResult).toHaveBeenCalledWith(expect.objectContaining({
      status: "manual",
      error: "Challenge detection failed. User takeover is required; no bypass was attempted.",
    }));
    expect(mocks.finishApplicationTask).toHaveBeenCalledWith(
      expect.anything(), "application-task-1", "waiting_for_user", "user_takeover",
      "Challenge detection failed. User takeover is required; no bypass was attempted.", "submit", submissionIdentity,
    );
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

    expect(mocks.insertApplyResult).toHaveBeenCalledWith(expect.objectContaining({
      status: "manual",
      error: "CAPTCHA detected. User takeover is required; no bypass was attempted.",
    }));
    expect(mocks.finishApplicationTask).toHaveBeenCalledWith(
      expect.anything(), "application-task-1", "waiting_for_user", "user_takeover",
      "CAPTCHA detected. User takeover is required; no bypass was attempted.", "submit", submissionIdentity,
    );
  });

  it("uses the SmartRecruiters flow instead of the generic fallback", async () => {
    mocks.detectFlow.mockReturnValueOnce("smartrecruiters");
    mocks.fakePage.url.mockReturnValue("https://jobs.smartrecruiters.com/Example/123");

    await expect(mocks.workerHandler?.({ id: "captcha-worker-task-1", data: payload })).resolves.toBeUndefined();

    expect(mocks.runSmartRecruitersFlow).toHaveBeenCalledWith(
      mocks.fakePage,
      expect.objectContaining({ jobId: "job-1" })
    );
    expect(mocks.insertApplyResult).toHaveBeenCalledWith(
      expect.objectContaining({ atsType: "smartrecruiters", flowUsed: "application.submit" })
    );
  });
});
