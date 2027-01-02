import { beforeEach, describe, expect, it, vi } from "vitest";
import { runGreenhouseFlow } from "../flows/greenhouse-flow.js";
import { getPool } from "../db/apply-results.js";
import { createPgApplicationSubmitTool } from "../runtime/tools/application-submit-tool.js";
import type { ApplyJobRunContext } from "./apply-job-runner.js";
import type { ReviewedSubmissionRelease } from "./application-submission-route-gate.js";
import { runApplyBrowserStrategy, runApplySubmitStrategy, type ReviewedBrowserSubmission } from "./apply-browser-strategy.js";

vi.mock("../flows/greenhouse-flow.js", () => ({ runGreenhouseFlow: vi.fn() }));
vi.mock("../db/apply-results.js", () => ({ getPool: vi.fn().mockReturnValue({}) }));
vi.mock("../runtime/tools/application-submit-tool.js", () => ({ createPgApplicationSubmitTool: vi.fn() }));

describe("apply browser strategy", () => {
  beforeEach(() => vi.mocked(runGreenhouseFlow).mockReset());

  it("keeps the known Greenhouse flow ahead of the AI fallback", async () => {
    const result = { status: "manual" as const, turns: 0, durationMs: 4, error: "review", log: [] };
    vi.mocked(runGreenhouseFlow).mockResolvedValue(result);
    const context = {
      payload: { operation: "fill", userId: "user", dryRun: false },
      taskContext: { applyUrl: "https://boards.greenhouse.io/acme" },
      state: { flow: "greenhouse", usedFlow: null, challengeBoundary: null },
    } as never;
    const task = {
      jobId: "job",
      applyUrl: "https://boards.greenhouse.io/acme",
      persona: {},
      jobTitle: "Engineer",
      jobCompany: "Acme",
      resumePath: "/resume.pdf",
    };

    await expect(runApplyBrowserStrategy(context, {} as never, task, async () => true)).resolves.toBe(result);
    expect(runGreenhouseFlow).toHaveBeenCalledOnce();
    expect(vi.mocked(runGreenhouseFlow).mock.calls[0]?.[1]).toBe(task);
  });
});

describe("private reviewed strategy admission", () => {
  const approval = {
    applicationTaskId: "task", userId: "owner", jobId: "job", sessionId: "session", fillTurnId: "fill",
    approvalId: "receipt", constraintHash: "a".repeat(64), turnId: "fill",
  };
  const applyUrl = "https://boards.greenhouse.io/acme/jobs/123";
  const text = "Private approved material.";
  const page = { url: () => applyUrl } as never;
  const createTool = vi.mocked(createPgApplicationSubmitTool);
  const manual = { status: "failed", errorCode: "browser_manual" };
  const attemptToken = "123e4567-e89b-12d3-a456-426614174000";
  const protectedRelease = () => vi.fn<ReviewedSubmissionRelease>().mockResolvedValue({ status: "started", attemptToken });

  function context(flow: string, dryRun = false) {
    return {
      payload: { ...approval, receiptId: approval.approvalId, operation: "submit", dryRun },
      submissionIdentity: approval,
      startedAt: Date.now(),
      state: {
        flow, approvedTurnScope: approval, stopController: new AbortController(),
        submissionRouteState: { work: null }, submissionRequestStarted: false,
        submissionAcknowledgementUncertain: false, submissionFenceUnavailable: false,
      },
    } as unknown as ApplyJobRunContext;
  }

  beforeEach(() => {
    createTool.mockReset().mockReturnValue({ execute: vi.fn().mockResolvedValue(manual) } as never);
  });

  it.each([["lever", false], ["greenhouse", true]] as const)(
    "keeps reviewed provider unavailable on %s with dry-run=%s even with a runner", async (flow, dryRun) => {
      await runApplySubmitStrategy(context(flow, dryRun), page, vi.fn(), { attemptToken, run: vi.fn(), release: protectedRelease() });
      expect(createTool.mock.calls[0]?.[0]).not.toHaveProperty("submitReviewed");
    },
  );

  it("uses the current ordinary port when no safe Greenhouse runner was provided", async () => {
    await runApplySubmitStrategy(context("greenhouse"), page, vi.fn());
    expect(createTool).toHaveBeenCalledExactlyOnceWith({ pool: getPool(), identity: approval, submit: expect.any(Function) });
  });

  it("does not grant reviewed reservation capability to a browser runner without its transport release", async () => {
    const run = vi.fn();
    await runApplySubmitStrategy(context("greenhouse"), page, vi.fn(), { attemptToken, run } as unknown as ReviewedBrowserSubmission);
    expect(createTool.mock.calls[0]?.[0]).not.toHaveProperty("submitReviewed");
    expect(run).not.toHaveBeenCalled();
  });

  it("waits for the paused request result and never accepts a reviewed success without a released request", async () => {
    const attempt = context("greenhouse");
    const ordinary = vi.fn();
    const reviewed = vi.fn().mockResolvedValue({ result: { status: "manual", durationMs: 1 }, receipt: { status: "received", attemptToken } });
    const observeRoutePhase = vi.fn();
    const release = Object.assign(protectedRelease(), { observeRoutePhase });
    await runApplySubmitStrategy(attempt, page, ordinary, { attemptToken, run: reviewed, release });
    const provider = createTool.mock.calls[0]?.[0].submitReviewed;
    expect(provider).toBeTypeOf("function");
    const request = {
      reviewedCoverLetter: text, target: { applyUrl }, artifact: {},
      context: { signal: attempt.state.stopController.signal }, beforeSubmit: vi.fn(),
    } as unknown as Parameters<NonNullable<typeof provider>>[0];
    await expect(provider!(request)).rejects.toMatchObject({ code: "browser_manual" });
    let acknowledge!: () => void;
    attempt.state.submissionRouteState.work = new Promise<void>(resolve => { acknowledge = resolve; });
    const result = provider!(request);
    const finished = vi.fn();
    void result.then(finished, finished);
    await Promise.resolve();
    await Promise.resolve();
    expect(finished).not.toHaveBeenCalled();
    attempt.state.submissionRequestStarted = true;
    acknowledge();
    await expect(result).resolves.toEqual({ confirmationId: "application:task" });
    expect(observeRoutePhase.mock.calls).toEqual([
      ["reviewed_runner_started"], ["reviewed_runner_returned_route_work_absent"],
      ["reviewed_runner_started"], ["reviewed_runner_returned_route_work_present"],
    ]);
    expect(reviewed).toHaveBeenCalledWith({
      reviewedCoverLetter: text, approvedApplyUrl: applyUrl, signal: request.context.signal, beforeSubmit: request.beforeSubmit,
    }, release);
    expect(ordinary).not.toHaveBeenCalled();
  });

  it("reports a thrown reviewed runner with pending route work without changing the provider error", async () => {
    const attempt = context("greenhouse");
    let finishRouteWork!: () => void;
    attempt.state.submissionRouteState.work = new Promise<void>(resolve => { finishRouteWork = resolve; });
    const observeRoutePhase = vi.fn();
    const release = Object.assign(protectedRelease(), { observeRoutePhase });
    const reviewed = vi.fn().mockRejectedValue(new Error("private runner error"));
    await runApplySubmitStrategy(attempt, page, vi.fn(), { attemptToken, run: reviewed, release });
    const provider = createTool.mock.calls[0]?.[0].submitReviewed;
    const request = { reviewedCoverLetter: text, target: { applyUrl }, artifact: {},
      context: { signal: attempt.state.stopController.signal }, beforeSubmit: vi.fn() } as never;
    await expect(provider!(request)).rejects.toMatchObject({ code: "browser_manual" });
    expect(observeRoutePhase.mock.calls).toEqual([
      ["reviewed_runner_started"], ["reviewed_runner_threw_route_work_present"],
    ]);
    finishRouteWork();
  });

  it.each(["foreign token", "unavailable", "fence uncertain"] as const)("does not confirm reviewed submit for %s", async failure => {
    const attempt = context("greenhouse");
    const reviewed = vi.fn().mockResolvedValue({
      result: { status: "submitted", durationMs: 1 },
      receipt: { status: failure === "unavailable" ? "unavailable" : "received", attemptToken: failure === "foreign token" ? "other-attempt" : attemptToken },
    });
    attempt.state.submissionRequestStarted = true;
    if (failure === "fence uncertain") attempt.state.submissionFenceUnavailable = true;
    await runApplySubmitStrategy(attempt, page, vi.fn(), { attemptToken, run: reviewed, release: protectedRelease() });
    const provider = createTool.mock.calls[0]?.[0].submitReviewed;
    await expect(provider!(
      { reviewedCoverLetter: text, target: { applyUrl }, artifact: {}, context: { signal: attempt.state.stopController.signal }, beforeSubmit: vi.fn() } as never,
    )).rejects.toMatchObject({ code: "browser_manual" });
  });

  it("does not advertise reviewed readiness when selected source has no safe transport", async () => {
    const attempt = context("greenhouse");
    await runApplySubmitStrategy(attempt, page, vi.fn(), undefined, true);
    const options = createTool.mock.calls[0]?.[0];
    expect(options).not.toHaveProperty("submitReviewed");
    await expect(options!.submit({ beforeSubmit: vi.fn() } as never)).rejects.toMatchObject({ code: "browser_manual" });
  });

  it("fails closed before any provider when reviewed selection has no submission identity", async () => {
    const attempt = context("greenhouse") as unknown as { submissionIdentity?: unknown };
    delete attempt.submissionIdentity;
    const ordinary = vi.fn();
    await expect(runApplySubmitStrategy(attempt as never, page, ordinary, undefined, true)).resolves.toMatchObject({ status: "manual" });
    expect(ordinary).not.toHaveBeenCalled();
    expect(createTool).not.toHaveBeenCalled();
  });
});
