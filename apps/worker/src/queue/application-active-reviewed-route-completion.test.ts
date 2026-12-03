import { EventEmitter } from "node:events";
import type { Page, Request } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import { runGreenhouseFlow } from "../flows/greenhouse-flow.js";
import type { ApplyTask } from "../harness/agent-harness.js";
import { createActiveReviewedBrowserSubmission, createActiveReviewedRouteCleanup } from "./application-active-reviewed-route-completion.js";
import type { ReviewedSubmissionRelease, SubmissionRequestProtection } from "./application-submission-route-gate.js";
import type { ApplyJobRunState } from "./apply-job-runner.js";

vi.mock("../flows/greenhouse-flow.js", () => ({ runGreenhouseFlow: vi.fn() }));

describe("active reviewed route completion", () => {
  it("closes admission on provider abort and joins previously admitted work without releasing the request", async () => {
    const intent = { url: "https://boards.greenhouse.io/acme/apply", method: "POST" };
    const manual = { status: "manual", durationMs: 1 } as const;
    const form = { intent, submit: vi.fn() };
    const task = { applyUrl: intent.url } as ApplyTask;
    const state = {
      stopController: new AbortController(), armedSubmissionIntent: null, submissionFenceTimer: null,
      submissionRouteState: { work: null, cleanup: null },
    } as unknown as ApplyJobRunState;
    const invoke = new AbortController();
    const release = vi.fn<ReviewedSubmissionRelease>();
    const observeReceipt = vi.fn();
    let protection: SubmissionRequestProtection | undefined;
    const submission = createActiveReviewedBrowserSubmission({ form, attemptToken: "attempt", release, observeReceipt }, {
      page: {} as Page, task, state,
      canSubmit: vi.fn().mockResolvedValue(true),
      installRoute: async (_intent, candidate) => { protection = candidate; return true; },
      arm: armedIntent => { state.armedSubmissionIntent = armedIntent; return true; },
    });
    let clickReturned!: () => void;
    const nativeDone = new Promise<void>(resolve => { clickReturned = resolve; });
    vi.mocked(runGreenhouseFlow).mockImplementationOnce(async (_page, _task, reviewed) => {
      if (!reviewed || !("form" in reviewed)) throw new Error("Missing reviewed form");
      expect(await reviewed.beforeWrite(intent)).toBe(true);
      expect(await reviewed.beforeSubmit(intent, { fieldName: "letter", encoding: "application/x-www-form-urlencoded" })).toBe(true);
      expect(reviewed.beforeNativeClick?.(intent)).toBe(true);
      clickReturned();
      return manual;
    });
    const onComplete = vi.fn();
    const result = submission.run({
      reviewedCoverLetter: "Synthetic approved letter", approvedApplyUrl: task.applyUrl, signal: invoke.signal,
      beforeSubmit: vi.fn().mockResolvedValue(true),
    }, release).then(outcome => { onComplete(); return outcome; });
    await nativeDone;
    if (protection?.kind !== "reviewed-required" || !protection.afterCandidateRegistered) {
      throw new Error("Missing exact route registration callback");
    }
    let finishRoute!: () => void;
    state.submissionRouteState.work = new Promise<void>(resolve => { finishRoute = resolve; });
    protection.afterCandidateRegistered();
    invoke.abort();
    expect(state.armedSubmissionIntent).toBeNull();
    await expect(protection.release({} as Request, state.stopController.signal)).resolves.toEqual({
      status: "not_started", attemptToken: "attempt",
    });
    expect(release).not.toHaveBeenCalled();
    expect(observeReceipt).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
    finishRoute();
    await expect(result).resolves.toEqual({ result: manual, receipt: { status: "uncertain", attemptToken: "attempt" } });
  });
});

describe("active reviewed route cleanup", () => {
  function cleanupFixture() {
    const events = new EventEmitter();
    const unroute = vi.fn(async () => undefined);
    const contextClosed = vi.fn(() => false);
    const page = {
      on: events.on.bind(events), off: events.off.bind(events), isClosed: () => false,
    } as unknown as Page;
    const route = createActiveReviewedRouteCleanup(page, contextClosed, unroute);
    return { events, unroute, contextClosed, route };
  }

  it("waits for registration to settle even when the original page has already closed", async () => {
    const { events, unroute, route } = cleanupFixture();
    await route.cleanup();
    events.emit("close");
    expect(unroute).not.toHaveBeenCalled();
    route.installationSettled();
    await route.cleanup();
    expect(unroute).toHaveBeenCalledOnce();
    expect(events.listenerCount("close")).toBe(0);
  });

  it("allows joined cleanup once the original context confirms closure", async () => {
    const { unroute, contextClosed, route } = cleanupFixture();
    route.installationSettled();
    await route.cleanup();
    expect(unroute).not.toHaveBeenCalled();
    contextClosed.mockReturnValue(true);
    await Promise.all([route.cleanup(), route.cleanup()]);
    expect(unroute).toHaveBeenCalledOnce();
  });
});
