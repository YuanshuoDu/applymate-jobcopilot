import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol";
import { REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA, type ApplyTaskPayload } from "@jobcopilot/shared";
import { DelayedError, type Job } from "bullmq";
import { createCompletedFillAdmission } from "./application-completed-fill-admission.js";
import { createApplyJobProcessor } from "./apply-job-runner.js";

const mocks = vi.hoisted(() => {
  const query = vi.fn(), release = vi.fn();
  return {
    query, release, pool: { connect: vi.fn(async () => ({ query, release })) },
    isUserActive: vi.fn(), loadApprovedTurnScope: vi.fn(), loadTaskContext: vi.fn(), runBrowser: vi.fn(), claim: vi.fn(),
    stopCheck: vi.fn(), stopProbe: vi.fn(), finalize: vi.fn(), failure: vi.fn(), closePage: vi.fn(),
    inspectQueuedReadiness: vi.fn(), persistStopped: vi.fn(), finishTask: vi.fn(), createFinalization: vi.fn(),
  };
});

vi.mock("../db/apply-results.js", () => ({ getPool: () => mocks.pool }));
vi.mock("../rate-limit.js", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
vi.mock("./unattended-apply-control.js", () => ({ evaluateUnattendedApplyControl: vi.fn(async () => ({ allowed: true, flow: "greenhouse" })) }));
vi.mock("./application-submission-route-gate.js", () => ({ loadApprovedTurnScope: mocks.loadApprovedTurnScope }));
vi.mock("../db/load-task-context.js", () => ({ loadTaskContext: mocks.loadTaskContext }));
vi.mock("../db/application-task-state.js", () => ({ isUserActive: mocks.isUserActive, finishApplicationTask: mocks.finishTask }));
vi.mock("../db/reviewed-application-submit-pre-arm.js", () => ({ inspectQueuedReviewedSubmissionReadiness: mocks.inspectQueuedReadiness }));
vi.mock("../db/submission-guard.js", () => ({ claimUnattendedSubmission: mocks.claim }));
vi.mock("../runtime/interrupt/application-submission-probe.js", () => ({
  isApplicationSubmissionStopped: mocks.stopCheck, startApplicationSubmissionStopProbe: mocks.stopProbe,
}));
vi.mock("./apply-job-finalization.js", () => ({
  APPLY_TIMEOUT_MS: 300_000,
  createApplyJobFinalization: mocks.createFinalization.mockReturnValue({ closeActivePage: mocks.closePage }),
  finalizeApplyJob: mocks.finalize, handleApplyJobFailure: mocks.failure, persistStoppedSubmission: mocks.persistStopped,
}));
vi.mock("./apply-browser-session.js", () => ({ runApplyBrowserSession: mocks.runBrowser }));

describe("apply job runner", () => {
  it("keeps a stale fill payload as a no-op before queue or browser work", async () => {
    const isQueuePaused = vi.fn().mockResolvedValue(false);
    const processJob = createApplyJobProcessor({ isQueuePaused });
    const job = {
      id: "worker-stale",
      data: {
        applicationTaskId: "",
        operation: "fill",
        userId: "user",
        jobId: "job",
        applyUrl: "https://jobs.example/apply",
        personaId: "persona",
        resumePath: "/resume.pdf",
      },
    } as never;

    await expect(processJob(job)).resolves.toBeUndefined();
    expect(isQueuePaused).not.toHaveBeenCalled();
  });
});

const identity = { applicationTaskId: "task", userId: "owner", jobId: "job", sessionId: "session", fillTurnId: "fill",
  approvalId: "approval", constraintHash: "a".repeat(64) };
const applyUrl = "https://example.invalid/application";
const workerTaskId = `apply-submit-${createHash("sha256").update(JSON.stringify([identity.applicationTaskId, identity.fillTurnId, identity.approvalId])).digest("hex")}`;
const job = { id: workerTaskId, data: {
  ...identity, receiptId: identity.approvalId, operation: "submit", applyUrl, personaId: "server-side", resumePath: "",
} } as never;
const reviewedMarker = { reviewedApplicationMaterialSource: {
  schemaVersion: REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA, sourceTurnId: "approved-source",
} };

describe("submit context admission before the browser and legacy materials", () => {
  const process = createApplyJobProcessor({ isQueuePaused: vi.fn(async () => false) });
  let ledger: { taskBound: boolean; turns: { input: unknown }[]; starts: object[]; artifacts: object[]; selectionAvailable: boolean };
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    ledger = { taskBound: true, turns: [{ input: reviewedMarker }], starts: [], artifacts: [], selectionAvailable: true };
    mocks.isUserActive.mockResolvedValue(true);
    mocks.loadApprovedTurnScope.mockImplementation(async (scope, executionId, workerId) => ({
      ...scope, executionId, workerTaskId: workerId, turnId: scope.fillTurnId,
    }));
    mocks.loadTaskContext.mockResolvedValue({ applyUrl, jobTitle: "Engineer", jobCompany: "Synthetic company", coverLetterText: null });
    mocks.runBrowser.mockResolvedValue(undefined);
    mocks.claim.mockResolvedValue("claimed");
    mocks.stopCheck.mockResolvedValue(false);
    mocks.failure.mockResolvedValue(true);
    mocks.query.mockImplementation(async (sql: string, values?: unknown[]) => {
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.includes("set_config")) return { rows: [] };
      if (sql.includes('FROM "application_tasks"')) {
        expect(values).toEqual(["task", "owner", "job", "session", "fill", workerTaskId]);
        expect(sql).toContain('"fillTurnSessionId" = $4 AND "fillTurnUserId" = $2 AND "workerTaskId" = $6');
        return { rows: ledger.taskBound ? [{ sessionId: "session", fillTurnId: "fill", fillTurnSessionId: "session", fillTurnUserId: "owner" }] : [] };
      }
      if (sql.includes('FROM "agent_turns"')) {
        expect(values).toEqual(["fill", "session", "owner"]);
        if (!ledger.selectionAvailable) throw new Error("Synthetic selector lookup unavailable");
        return { rows: ledger.turns };
      }
      if (sql.includes('FROM "application_task_events"')) {
        expect(values).toEqual(["task", "fill"]);
        return { rows: ledger.starts };
      }
      if (sql.includes('FROM "agent_artifact"')) {
        expect(values).toEqual(["application:task", "owner", "job"]);
        return { rows: ledger.artifacts };
      }
      throw new Error("Unexpected read");
    });
  });
  afterEach(() => vi.useRealTimers());

  it("uses the reviewed context only after the actual owned Fill selector is read", async () => {
    await expect(process(job)).resolves.toBeUndefined();
    expect(mocks.loadApprovedTurnScope).toHaveBeenCalledWith(identity, expect.any(String), workerTaskId);
    expect(mocks.query).toHaveBeenCalledWith("SELECT set_config($1, $2, true)", ["app.user_id", "owner"]);
    expect(mocks.loadTaskContext).toHaveBeenCalledExactlyOnceWith(
      mocks.pool, "owner", "job", applyUrl, "task", expect.objectContaining(identity),
    );
    const selectionCall = mocks.query.mock.calls.findIndex(([sql]) => sql.includes('FROM "agent_turns"'));
    const selectionOrder = mocks.query.mock.invocationCallOrder[selectionCall];
    expect(mocks.loadApprovedTurnScope.mock.invocationCallOrder[0]).toBeLessThan(selectionOrder);
    expect(selectionOrder).toBeLessThan(mocks.loadTaskContext.mock.invocationCallOrder[0]);
    expect(mocks.loadTaskContext.mock.invocationCallOrder[0]).toBeLessThan(mocks.claim.mock.invocationCallOrder[0]);
    expect(mocks.runBrowser).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ submissionIdentity: identity }), undefined);
  });

  it("keeps the ordinary Stop and claim path when only the payload names a staged admission", async () => {
    const { approvalId, ...owner } = identity;
    const submitPayload = { ...owner, receiptId: approvalId, operation: "submit" as const, applyUrl, personaId: "server-side", resumePath: "" };
    const forged = { id: workerTaskId, data: { ...submitPayload, completedFillAdmission: true } } as never;

    await expect(process(forged)).resolves.toBeUndefined();
    expect(mocks.stopCheck).toHaveBeenCalledOnce();
    expect(mocks.claim).toHaveBeenCalledOnce();
    expect(mocks.inspectQueuedReadiness).not.toHaveBeenCalled();
  });

  it("injects a reviewed transport only after the claimed, server-owned attempt is loaded", async () => {
    const protect = vi.fn(async () => null);
    const createTransport = vi.fn(() => protect);
    const injected = createApplyJobProcessor({ isQueuePaused: vi.fn(async () => false) }, createTransport);

    await expect(injected(job)).resolves.toBeUndefined();
    expect(createTransport).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(identity), expect.objectContaining({ applyUrl }));
    expect(mocks.claim.mock.invocationCallOrder[0]).toBeLessThan(createTransport.mock.invocationCallOrder[0]);
    expect(mocks.runBrowser).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ submissionIdentity: identity }), protect);
    expect(protect).not.toHaveBeenCalled();

    vi.clearAllMocks();
    ledger.turns = [{ input: null }];
    await expect(injected(job)).resolves.toBeUndefined();
    expect(createTransport).not.toHaveBeenCalled();
    expect(mocks.runBrowser).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ submissionIdentity: identity }), undefined);
  });

  it.each([["ordinary", null], ["Objective", { intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }]] as const)(
    "keeps the existing %s context when the exact Turn is unmarked and has no reviewed evidence",
    async (_kind, input) => {
      ledger.turns = [{ input }];
      ledger.artifacts = [{ content: { schemaVersion: "agent-harness.application-submission.v1" } }];
      await expect(process(job)).resolves.toBeUndefined();
      expect(mocks.loadTaskContext).toHaveBeenCalledExactlyOnceWith(mocks.pool, "owner", "job", applyUrl, "task", undefined);
      expect(mocks.claim).toHaveBeenCalledOnce();
      expect(mocks.runBrowser).toHaveBeenCalledOnce();
    },
  );

  it.each<[string, () => void]>([
    ["missing exact task/worker binding", () => { ledger.taskBound = false; }],
    ["missing own Fill Turn", () => { ledger.turns = []; }],
    ["ambiguous Fill Turn", () => { ledger.turns.push({ input: null }); }],
    ["invalid source marker", () => { ledger.turns = [{ input: { reviewedApplicationMaterialSource: null } }]; }],
    ["stripped marker with browser-start evidence", () => {
      ledger.turns = [{ input: {} }];
      ledger.starts = [{ actor: "worker" }];
    }],
    ["stripped marker with only the v2 manifest", () => {
      ledger.turns = [{ input: {} }];
      ledger.artifacts = [{ content: { schemaVersion: "agent-harness.application-submission.v2" } }];
    }],
    ["selector store exception", () => { ledger.selectionAvailable = false; }],
    ["unavailable approval scope", () => { mocks.loadApprovedTurnScope.mockRejectedValueOnce(new Error("Missing authoritative approval")); }],
  ])("fails closed for %s before either context load or browser claim", async (_name, arrange) => {
    arrange();
    await expect(process(job)).rejects.toThrow();
    expect(mocks.loadTaskContext).not.toHaveBeenCalled();
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.runBrowser).not.toHaveBeenCalled();
    expect(mocks.finalize).toHaveBeenCalledOnce();
  });
});

describe("explicit completed Fill handoff", () => {
  const bullToken = "fixture-worker-token";
  const { approvalId, ...owner } = identity;
  const target = { ...owner, receiptId: approvalId, workerTaskId, submitPayload: {
    ...owner, receiptId: approvalId, operation: "submit" as const, applyUrl, personaId: "server-side", resumePath: "",
  } };
  const makeJob = (overrides = {}) => ({
    id: workerTaskId, data: target.submitPayload, token: bullToken, attemptsMade: 0, attemptsStarted: 1,
    opts: { attempts: 3, backoff: 500 }, moveToDelayed: vi.fn().mockResolvedValue(undefined), ...overrides,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isUserActive.mockResolvedValue(true);
    mocks.inspectQueuedReadiness.mockResolvedValue({ kind: "ready" });
    mocks.query.mockImplementation(async (sql: string) => ({
      rows: sql.includes('outbox."payload"') ? [{ exact: true }] : [],
    }));
    mocks.stopCheck.mockResolvedValue(true);
  });

  function expectNoOrdinaryLifecycle() {
    for (const call of [mocks.stopCheck, mocks.stopProbe, mocks.persistStopped, mocks.failure, mocks.finalize,
      mocks.createFinalization, mocks.finishTask, mocks.claim, mocks.runBrowser, mocks.loadTaskContext, mocks.loadApprovedTurnScope]) {
      expect(call).not.toHaveBeenCalled();
    }
  }

  it("uses the bound readiness handoff even where the ordinary Stop check would report stopped", async () => {
    const onReady = vi.fn().mockResolvedValue(undefined);
    const ordinaryTransport = vi.fn();
    const processJob = createApplyJobProcessor({
      isQueuePaused: async () => false,
      completedFillAdmission: createCompletedFillAdmission({ target, onReady }),
    }, ordinaryTransport);

    await expect(processJob(makeJob() as unknown as Job<ApplyTaskPayload>, bullToken)).resolves.toBeUndefined();
    expect(onReady).toHaveBeenCalledExactlyOnceWith({
      ...identity, turnId: identity.fillTurnId, workerTaskId, executionId: expect.any(String),
    });
    expect(mocks.inspectQueuedReadiness.mock.calls[0]?.[2]).toBe(onReady.mock.calls[0]?.[0]);
    expect(ordinaryTransport).not.toHaveBeenCalled();
    expectNoOrdinaryLifecycle();
  });

  it.each(["wrong worker job", "readiness unavailable", "handoff absent", "handoff exception"] as const)(
    "fails closed outside the ordinary lifecycle for %s", async fault => {
      const onReady = vi.fn().mockResolvedValue(undefined);
      const selected = fault === "handoff absent" ? undefined as never : onReady;
      const admission = createCompletedFillAdmission({ target, onReady: selected });
      const processJob = createApplyJobProcessor({ isQueuePaused: async () => false, completedFillAdmission: admission });
      if (fault === "readiness unavailable") mocks.inspectQueuedReadiness.mockResolvedValueOnce({ kind: "unavailable" });
      if (fault === "handoff exception") onReady.mockRejectedValueOnce(new Error("synthetic staged failure"));
      const delivery = makeJob(fault === "wrong worker job" ? { id: "another-job" } : {});

      await expect(processJob(delivery as unknown as Job<ApplyTaskPayload>, bullToken)).rejects.toMatchObject({
        name: "UnrecoverableError",
        message: fault === "handoff exception" ? "completed_fill_handoff_failed" : "completed_fill_admission_unavailable",
      });
      expect(delivery.moveToDelayed).not.toHaveBeenCalled();
      expect(onReady).toHaveBeenCalledTimes(fault === "handoff exception" ? 1 : 0);
      expectNoOrdinaryLifecycle();
    },
  );

  it("lets a lock-checked delay reach BullMQ without the ordinary catch or finally", async () => {
    const onReady = vi.fn();
    const processJob = createApplyJobProcessor({ isQueuePaused: async () => false,
      completedFillAdmission: createCompletedFillAdmission({ target, onReady }),
    });
    const delivery = makeJob();
    mocks.inspectQueuedReadiness.mockResolvedValueOnce({ kind: "not_ready" });
    await expect(processJob(delivery as unknown as Job<ApplyTaskPayload>, bullToken)).rejects.toBeInstanceOf(DelayedError);

    expect(delivery.moveToDelayed).toHaveBeenCalledExactlyOnceWith(expect.any(Number), bullToken);
    expect(onReady).not.toHaveBeenCalled();
    expectNoOrdinaryLifecycle();
  });
});
