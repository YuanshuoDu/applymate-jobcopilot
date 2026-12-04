import { beforeEach, describe, expect, it, vi } from "vitest";
import { createNotification } from "../notifications/create-notification.js";
import { createApplyResultNotification, persistApplyJobOutcome } from "./apply-job-outcomes.js";

const mocks = vi.hoisted(() => ({
  settle: vi.fn(), finish: vi.fn(), insert: vi.fn(), update: vi.fn(), pool: { query: vi.fn() },
}));
vi.mock("../notifications/create-notification.js", () => ({ createNotification: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../notifications/notify-apply-result.js", () => ({ notifyApplyResult: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../db/apply-results.js", () => ({ getPool: () => mocks.pool, insertApplyResult: mocks.insert }));
vi.mock("../db/reviewed-application-submit-stop.js", () => ({ settleReviewedApplicationSubmitStop: mocks.settle }));
vi.mock("../db/application-task-state.js", async importOriginal => ({
  ...await importOriginal<typeof import("../db/application-task-state.js")>(), finishApplicationTask: mocks.finish,
}));
vi.mock("../db/submission-guard.js", async importOriginal => ({
  ...await importOriginal<typeof import("../db/submission-guard.js")>(), updateJobForSubmission: mocks.update,
}));

describe("application outcome notifications", () => {
  it("keeps status-specific notification type and title", async () => {
    await createApplyResultNotification({ userId: "user", jobId: "job", jobTitle: "Engineer", jobCompany: "Acme", status: "failed" });
    expect(createNotification).toHaveBeenCalledWith("user", {
      type: "apply_failed", title: "Acme ❌", body: "Engineer", jobId: "job",
    });
  });
});

const identity = { applicationTaskId: "task", userId: "owner", jobId: "job", sessionId: "session", fillTurnId: "fill",
  approvalId: "approval", constraintHash: "a".repeat(64) };
const scope = { ...identity, turnId: "fill", workerTaskId: "worker", executionId: "execution" };
function context() {
  return {
    payload: { ...identity, operation: "submit" }, submissionIdentity: identity, workerTaskId: "worker", executionId: "execution",
    taskContext: { jobTitle: "Engineer", jobCompany: "Synthetic", applyUrl: "https://example.invalid" }, startedAt: Date.now(),
    lifecycle: { closeActiveSubmissionContext: vi.fn().mockResolvedValue(undefined), closeActivePage: vi.fn().mockResolvedValue(undefined) },
    state: { turnStopped: true, submissionExecutionStartAttempted: true, submissionRequestStarted: false,
      approvedTurnScope: scope, submissionAcknowledgementUncertain: false, submissionTaskInactive: false,
      submissionFenceUnavailable: false, submissionSuperseded: false, applicationTaskFinalized: false,
      queueCatchStarted: false, resultWritten: false, resultWriteStarted: false, challengeBoundary: null,
      usedFlow: null, flow: null },
  };
}
const result = { status: "failed", error: "stopped" } as never;

describe("reviewed Stop result handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.finish.mockResolvedValue("current");
    mocks.insert.mockResolvedValue("result");
    mocks.update.mockResolvedValue({ kind: "current" });
    mocks.pool.query.mockResolvedValue({ rows: [] });
  });
  it("uses the exact committed stop settlement before any existing outcome writes", async () => {
    mocks.settle.mockResolvedValue("stopped");
    const ctx = context();
    await persistApplyJobOutcome(ctx as never, {} as never, result);
    expect(mocks.settle).toHaveBeenCalledExactlyOnceWith(mocks.pool, identity, "worker", { executionId: "execution" });
    expect(ctx.state.applicationTaskFinalized).toBe(true);
    expect(ctx.state.resultWritten).toBe(false);
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(mocks.finish).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it("does not write another result for a superseded attempt", async () => {
    mocks.settle.mockResolvedValue("superseded");
    const ctx = context();
    await persistApplyJobOutcome(ctx as never, {} as never, result);
    expect(ctx.state.submissionSuperseded).toBe(true);
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(mocks.finish).not.toHaveBeenCalled();
  });
  it("closes the page and leaves an ambiguous commit to exact recovery without further writes", async () => {
    mocks.settle.mockResolvedValue("commit_unknown");
    const ctx = context();
    await persistApplyJobOutcome(ctx as never, {} as never, result);
    expect(ctx.lifecycle.closeActivePage).toHaveBeenCalledOnce();
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(mocks.finish).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it("preserves legacy stop behavior when no reviewed marker exists", async () => {
    mocks.settle.mockResolvedValue("legacy");
    const ctx = context();
    await persistApplyJobOutcome(ctx as never, {} as never, result);
    expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" }));
    expect(mocks.finish).toHaveBeenCalledWith(mocks.pool, "task", "failed", "turn_stopped_before_submit", expect.any(String), "submit", identity);
  });
  it.each(["uncertain", "error", "missing scope", "foreign execution", "foreign session", "ambiguous acknowledgement", "fence unavailable"] as const)("keeps %s as unconfirmed, never as Stop", async mode => {
    mocks.settle.mockResolvedValue("uncertain");
    const ctx = context();
    if (mode === "error") mocks.settle.mockRejectedValue(new Error("unavailable"));
    if (mode === "missing scope") ctx.state.approvedTurnScope = null as never;
    if (mode === "foreign execution") ctx.state.approvedTurnScope = { ...scope, executionId: "foreign" };
    if (mode === "foreign session") ctx.state.approvedTurnScope = { ...scope, sessionId: "foreign" };
    if (mode === "ambiguous acknowledgement") ctx.state.submissionAcknowledgementUncertain = true;
    if (mode === "fence unavailable") ctx.state.submissionFenceUnavailable = true;
    await persistApplyJobOutcome(ctx as never, {} as never, result);
    expect(mocks.finish).toHaveBeenCalledWith(mocks.pool, "task", "waiting_for_user", "submission_uncertain", expect.any(String), "submit", identity);
    expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({ status: "manual" }));
    expect(ctx.state.submissionRequestStarted).toBe(false);
    expect(ctx.state.submissionAcknowledgementUncertain).toBe(true);
    if (["missing scope", "foreign execution", "foreign session", "ambiguous acknowledgement", "fence unavailable"].includes(mode)) expect(mocks.settle).not.toHaveBeenCalled();
  });
  it("does not attempt a settlement after catch processing has started", async () => {
    const ctx = context(); ctx.state.queueCatchStarted = true;
    await persistApplyJobOutcome(ctx as never, {} as never, result);
    expect(mocks.settle).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
  });
});
