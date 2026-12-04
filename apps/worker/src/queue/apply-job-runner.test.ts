import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApplyJobProcessor, type ApplyJobRunContext } from "./apply-job-runner.js";

const mocks = vi.hoisted(() => {
  const query = vi.fn(), release = vi.fn();
  return {
    query, release, pool: { connect: vi.fn(async () => ({ query, release })) },
    isUserActive: vi.fn(), claimFill: vi.fn(), loadApprovedTurnScope: vi.fn(), loadTaskContext: vi.fn(), runBrowser: vi.fn(), claim: vi.fn(),
    selection: vi.fn(), evidence: vi.fn(), stopCheck: vi.fn(), stopProbe: vi.fn(), persistStopped: vi.fn(), finalize: vi.fn(), failure: vi.fn(),
  };
});
vi.mock("../db/apply-results.js", () => ({ getPool: () => mocks.pool }));
vi.mock("../rate-limit.js", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
vi.mock("./unattended-apply-control.js", () => ({ evaluateUnattendedApplyControl: vi.fn(async () => ({ allowed: true, flow: "greenhouse" })) }));
vi.mock("./application-submission-route-gate.js", () => ({ loadApprovedTurnScope: mocks.loadApprovedTurnScope }));
vi.mock("../db/load-task-context.js", () => ({ loadTaskContext: mocks.loadTaskContext }));
vi.mock("../db/reviewed-application-submit-material.js", () => ({
  readReviewedApplicationSubmitSelection: mocks.selection, hasReviewedSubmissionEvidence: mocks.evidence,
}));
vi.mock("../db/application-task-state.js", () => ({ isUserActive: mocks.isUserActive, claimApplicationTask: mocks.claimFill }));
vi.mock("../db/submission-guard.js", () => ({ claimUnattendedSubmission: mocks.claim }));
vi.mock("../runtime/interrupt/application-submission-probe.js", () => ({
  isApplicationSubmissionStopped: mocks.stopCheck, startApplicationSubmissionStopProbe: mocks.stopProbe,
}));
vi.mock("./apply-job-finalization.js", () => ({
  APPLY_TIMEOUT_MS: 300_000, createApplyJobFinalization: () => ({ closeActivePage: vi.fn() }),
  finalizeApplyJob: mocks.finalize, handleApplyJobFailure: mocks.failure, persistStoppedSubmission: mocks.persistStopped,
}));
vi.mock("./apply-browser-session.js", () => ({ runApplyBrowserSession: mocks.runBrowser }));

describe("apply job runner", () => {
  it("keeps a stale fill payload as a no-op before queue or browser work", async () => {
    const isQueuePaused = vi.fn().mockResolvedValue(false);
    const processJob = createApplyJobProcessor({ isQueuePaused });
    const job = { id: "worker-stale", data: {
      applicationTaskId: "", operation: "fill", userId: "user", jobId: "job",
      applyUrl: "https://jobs.example/apply", personaId: "persona", resumePath: "/resume.pdf",
    } } as never;
    await expect(processJob(job)).resolves.toBeUndefined();
    expect(isQueuePaused).not.toHaveBeenCalled();
  });
});

const identity = { applicationTaskId: "task", userId: "owner", jobId: "job", sessionId: "session", fillTurnId: "fill",
  approvalId: "approval", constraintHash: "a".repeat(64) };
const applyUrl = "https://example.invalid/application";
const workerTaskId = "queued-submission";
const job = { id: workerTaskId, data: {
  ...identity, receiptId: identity.approvalId, operation: "submit", applyUrl, personaId: "server-side", resumePath: "",
} } as never;

describe("submit context admission before legacy materials", () => {
  const process = createApplyJobProcessor({ isQueuePaused: vi.fn(async () => false) });
  let taskBound: boolean;
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    taskBound = true;
    mocks.isUserActive.mockResolvedValue(true);
    mocks.claimFill.mockResolvedValue(true);
    mocks.loadApprovedTurnScope.mockImplementation(async (scope, executionId, workerId) => ({
      ...scope, executionId, workerTaskId: workerId, turnId: scope.fillTurnId,
    }));
    mocks.selection.mockResolvedValue({ kind: "selected", sourceTurnId: "source" });
    mocks.evidence.mockResolvedValue(false);
    mocks.loadTaskContext.mockResolvedValue({ applyUrl, jobTitle: "Engineer", jobCompany: "Synthetic company", coverLetterText: null });
    mocks.runBrowser.mockResolvedValue(undefined);
    mocks.claim.mockResolvedValue("claimed");
    mocks.stopCheck.mockResolvedValue(false);
    mocks.persistStopped.mockResolvedValue(true);
    mocks.failure.mockResolvedValue(true);
    mocks.query.mockImplementation(async (sql: string, values?: unknown[]) => {
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.includes("set_config")) return { rows: [] };
      if (sql.includes('FROM "application_tasks"')) {
        expect(values).toEqual(["task", "owner", "job", "session", "fill", workerTaskId]);
        expect(sql).toContain('"fillTurnSessionId" = $4 AND "fillTurnUserId" = $2 AND "workerTaskId" = $6');
        return { rows: taskBound ? [{ sessionId: "session" }] : [] };
      }
      throw new Error("Unexpected read");
    });
  });
  afterEach(() => vi.useRealTimers());

  it("uses the reviewed context only after owned task and selector admission", async () => {
    await expect(process(job)).resolves.toBeUndefined();
    expect(mocks.loadApprovedTurnScope).toHaveBeenCalledExactlyOnceWith(identity, expect.any(String), workerTaskId);
    expect(mocks.selection).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ query: mocks.query }), expect.objectContaining(identity));
    expect(mocks.loadTaskContext).toHaveBeenCalledExactlyOnceWith(mocks.pool, "owner", "job", applyUrl, "task", expect.objectContaining(identity));
    expect(mocks.selection.mock.invocationCallOrder[0]).toBeLessThan(mocks.loadTaskContext.mock.invocationCallOrder[0]);
    expect(mocks.loadTaskContext.mock.invocationCallOrder[0]).toBeLessThan(mocks.claim.mock.invocationCallOrder[0]);
    expect(mocks.runBrowser).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("passes only an explicit private capture target to the running job context", async () => {
    const target = { ...identity, turnId: identity.fillTurnId, workerTaskId };
    const privateProcess = createApplyJobProcessor({ isQueuePaused: vi.fn(async () => false), reviewedFillCaptureTarget: target });
    await expect(privateProcess(job)).resolves.toBeUndefined();
    const context = mocks.runBrowser.mock.calls[0]?.[0] as ApplyJobRunContext;
    expect(context.captureReviewedFillGeneration?.({ ...target, executionId: "execution" })).toBe(true);
    expect(context.captureReviewedFillGeneration?.({ ...target, userId: "foreign", executionId: "execution" })).toBe(false);
  });

  it("does not accept capture configuration from a queue payload", async () => {
    const payload = { ...(job as { data: object }).data, reviewedFillCaptureTarget: { ...identity } };
    await expect(process({ id: workerTaskId, data: payload } as never)).resolves.toBeUndefined();
    const context = mocks.runBrowser.mock.calls[0]?.[0] as ApplyJobRunContext;
    expect(context.captureReviewedFillGeneration).toBeUndefined();
  });

  it("rejects malformed explicitly configured targets before processing jobs", () => {
    expect(() => createApplyJobProcessor({ isQueuePaused: vi.fn(), reviewedFillCaptureTarget: { ...identity } as never }))
      .toThrow("active_reviewed_fill_capture_target_invalid");
  });

  it("keeps legacy context when the selector is absent and no reviewed evidence exists", async () => {
    mocks.selection.mockResolvedValue({ kind: "absent" });
    await expect(process(job)).resolves.toBeUndefined();
    expect(mocks.evidence).toHaveBeenCalledOnce();
    expect(mocks.loadTaskContext).toHaveBeenCalledExactlyOnceWith(mocks.pool, "owner", "job", applyUrl, "task", undefined);
    expect(mocks.runBrowser).toHaveBeenCalledOnce();
  });

  it("keeps the existing Fill path outside submit selector admission", async () => {
    const fillJob = { id: workerTaskId, data: { ...identity, operation: "fill", applyUrl } } as never;
    await expect(process(fillJob)).resolves.toBeUndefined();
    expect(mocks.claimFill).toHaveBeenCalledOnce();
    expect(mocks.selection).not.toHaveBeenCalled();
    expect(mocks.loadApprovedTurnScope).not.toHaveBeenCalled();
    expect(mocks.loadTaskContext).toHaveBeenCalledExactlyOnceWith(mocks.pool, "owner", "job", applyUrl, "task", undefined);
  });

  it("preserves a stopped submission without claiming or opening a browser", async () => {
    mocks.stopCheck.mockResolvedValueOnce(true);
    await expect(process(job)).resolves.toBeUndefined();
    expect(mocks.persistStopped).toHaveBeenCalledOnce();
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.runBrowser).not.toHaveBeenCalled();
  });

  it("keeps an absent exact task or worker binding as a no-op before loading materials", async () => {
    taskBound = false;
    await expect(process(job)).resolves.toBeUndefined();
    expect(mocks.selection).not.toHaveBeenCalled();
    expect(mocks.loadTaskContext).not.toHaveBeenCalled();
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.runBrowser).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    ["invalid or ambiguous selector", () => mocks.selection.mockResolvedValueOnce({ kind: "invalid" })],
    ["unrecognized selector state", () => mocks.selection.mockResolvedValueOnce({ kind: "unknown" })],
    ["removed marker with retained reviewed evidence", () => { mocks.selection.mockResolvedValueOnce({ kind: "absent" }); mocks.evidence.mockResolvedValueOnce(true); }],
    ["selector lookup failure", () => mocks.selection.mockRejectedValueOnce(new Error("unavailable"))],
    ["evidence lookup failure", () => { mocks.selection.mockResolvedValueOnce({ kind: "absent" }); mocks.evidence.mockRejectedValueOnce(new Error("unavailable")); }],
    ["unavailable approval scope", () => mocks.loadApprovedTurnScope.mockRejectedValueOnce(new Error("unavailable"))],
  ])("fails closed for %s before context, claim, or browser", async (_name, arrange) => {
    arrange();
    await expect(process(job)).rejects.toThrow();
    expect(mocks.loadTaskContext).not.toHaveBeenCalled();
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.runBrowser).not.toHaveBeenCalled();
    expect(mocks.finalize).toHaveBeenCalledOnce();
  });
});
