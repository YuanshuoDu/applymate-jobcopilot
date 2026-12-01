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
  const protectedRelease = () => vi.fn<ReviewedSubmissionRelease>().mockResolvedValue("started");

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
      await runApplySubmitStrategy(context(flow, dryRun), page, vi.fn(), { run: vi.fn(), release: protectedRelease() });
      expect(createTool.mock.calls[0]?.[0]).not.toHaveProperty("submitReviewed");
    },
  );

  it("uses the current ordinary port when no safe Greenhouse runner was provided", async () => {
    await runApplySubmitStrategy(context("greenhouse"), page, vi.fn());
    expect(createTool).toHaveBeenCalledExactlyOnceWith({ pool: getPool(), identity: approval, submit: expect.any(Function) });
  });

  it("does not grant reviewed reservation capability to a browser runner without its transport release", async () => {
    const run = vi.fn();
    await runApplySubmitStrategy(context("greenhouse"), page, vi.fn(), { run } as unknown as ReviewedBrowserSubmission);
    expect(createTool.mock.calls[0]?.[0]).not.toHaveProperty("submitReviewed");
    expect(run).not.toHaveBeenCalled();
  });

  it("waits for the paused request result and never accepts a reviewed success without a released request", async () => {
    const attempt = context("greenhouse");
    const ordinary = vi.fn();
    const reviewed = vi.fn().mockResolvedValue({ status: "submitted", durationMs: 1 });
    const release = protectedRelease();
    await runApplySubmitStrategy(attempt, page, ordinary, { run: reviewed, release });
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
    expect(reviewed).toHaveBeenCalledWith({
      reviewedCoverLetter: text, approvedApplyUrl: applyUrl, signal: request.context.signal, beforeSubmit: request.beforeSubmit,
    }, release);
    expect(ordinary).not.toHaveBeenCalled();
  });
});
