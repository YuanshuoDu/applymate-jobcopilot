import type { Page, Request } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import { runGreenhouseFlow } from "../flows/greenhouse-flow.js";
import type { ApplyTask } from "../harness/agent-harness.js";
import { createActiveReviewedBrowserSubmission } from "./application-active-reviewed-route-completion.js";
import { notifyCompletedFillRouteCandidate } from "./application-completed-fill-route-observation.js";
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
    let finishRoute!: () => void;
    state.submissionRouteState.work = new Promise<void>(resolve => { finishRoute = resolve; });
    expect(notifyCompletedFillRouteCandidate(state)).toBe(true);
    invoke.abort();
    expect(state.armedSubmissionIntent).toBeNull();
    expect(notifyCompletedFillRouteCandidate(state)).toBe(false);
    if (protection?.kind !== "reviewed-required") throw new Error("Missing exact route protection");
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
