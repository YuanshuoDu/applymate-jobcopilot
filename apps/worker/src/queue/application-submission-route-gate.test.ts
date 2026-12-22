import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Frame, Page, Route } from "playwright-core";
import { UNCONFIRMED_SUBMISSION_MESSAGE } from "../db/submission-guard.js";
import type { ApplyJobRunContext } from "./apply-job-runner.js";
import {
  createApplicationSubmissionRouteHandler, loadApprovedTurnScope, type ReviewedSubmissionRelease, type SubmissionRequestProtection,
} from "./application-submission-route-gate.js";

const mocks = vi.hoisted(() => ({ inspectSubmission: vi.fn(), acquire: vi.fn() }));
vi.mock("../db/apply-results.js", () => ({ getPool: vi.fn(() => ({})) }));
vi.mock("../runtime/approval/pg-store.js", () => ({
  createPgApprovalStore: vi.fn(() => ({ inspectSubmission: mocks.inspectSubmission })),
}));
vi.mock("../runtime/interrupt/application-submission-probe.js", () => ({
  acquireApplicationSubmissionStartFence: mocks.acquire,
}));

const identity = {
  applicationTaskId: "task",
  userId: "user",
  jobId: "job",
  sessionId: "session",
  fillTurnId: "turn",
  approvalId: "approval",
  constraintHash: "a".repeat(64),
};
const START_TOKEN = "123e4567-e89b-12d3-a456-426614174000";

describe("approved application route scope", () => {
  beforeEach(() => mocks.inspectSubmission.mockReset().mockResolvedValue({
    id: "approval",
    type: "submit_application",
    scope: {
      action: "submit_application",
      userId: "user",
      sessionId: "session",
      turnId: "turn",
      jobId: "job",
      toolCallId: "application-submit:task",
    },
    payload: { applicationTaskId: "task", jobId: "job" },
  }));

  it("binds the approved scope to the exact queue execution", async () => {
    await expect(loadApprovedTurnScope(identity, "execution", "worker-task")).resolves.toEqual({
      ...identity, executionId: "execution", workerTaskId: "worker-task", turnId: "turn",
    });
  });

  it("rejects an approval for another job", async () => {
    mocks.inspectSubmission.mockResolvedValueOnce({
      id: "approval",
      type: "submit_application",
      scope: {
        action: "submit_application",
        userId: "user",
        sessionId: "session",
        turnId: "turn",
        jobId: "other-job",
        toolCallId: "application-submit:task",
      },
      payload: { applicationTaskId: "task", jobId: "other-job" },
    });
    await expect(loadApprovedTurnScope(identity, "execution", "worker-task")).rejects.toThrow(
      "Approval receipt does not match the queued application task lineage.",
    );
  });
});

describe("paused reviewed request before the database start fence", () => {
  const intent = { url: "https://boards.greenhouse.io/example/apply", method: "POST" };
  const scope = { ...identity, turnId: identity.fillTurnId, workerTaskId: "worker-job", executionId: "execution" };
  type TestProtection = { kind: "ordinary" } | (Omit<Extract<SubmissionRequestProtection, { kind: "reviewed-required" }>, "attemptToken"> & { attemptToken?: string });
  const fakeRelease = () => vi.fn<ReviewedSubmissionRelease>().mockResolvedValue({ status: "started", attemptToken: START_TOKEN });

  function paused(protection: TestProtection, options: { isNavigation?: boolean; redirected?: boolean } = {}) {
    const page = {} as Page;
    const frame = { page: () => page } as Frame;
    const request = {
      frame: () => frame, method: () => "POST", url: () => intent.url,
      isNavigationRequest: () => options.isNavigation ?? true,
      redirectedFrom: () => options.redirected ? {} : null,
    };
    const controls = {
      abort: vi.fn().mockResolvedValue(undefined), continue: vi.fn().mockResolvedValue(undefined),
      fallback: vi.fn().mockResolvedValue(undefined), request: () => request,
    };
    const state = {
      queueCatchStarted: false,
      approvedTurnScope: scope, armedSubmissionIntent: intent as typeof intent | null, stopController: new AbortController(),
      submissionCandidateSeen: false, submissionRequestStarted: false, submissionExecutionStartAttempted: false,
      submissionFenceUnavailable: false, submissionAcknowledgementUncertain: false,
      pendingSubmissionFence: null as object | null, submissionRouteState: { work: null as Promise<void> | null },
    };
    const lifecycle = {
      closeActivePage: vi.fn().mockResolvedValue(undefined), closeActiveSubmissionContext: vi.fn().mockResolvedValue(undefined),
      releaseSubmissionFence: vi.fn(async (_commit: boolean) => { state.pendingSubmissionFence = null; }),
      markSubmissionUncertain: vi.fn().mockResolvedValue("written"),
    };
    const context = { payload: { applicationTaskId: identity.applicationTaskId }, state, lifecycle } as unknown as ApplyJobRunContext;
    const boundProtection = protection.kind === "reviewed-required" ? { ...protection, attemptToken: protection.attemptToken ?? START_TOKEN } : protection;
    const handler = createApplicationSubmissionRouteHandler(context, page, intent, frame, new Set([page]), boundProtection as SubmissionRequestProtection);
    return { handle: (candidate = controls) => handler(candidate as unknown as Route), request, controls, state, lifecycle };
  }

  beforeEach(() => mocks.acquire.mockReset().mockResolvedValue({ state: "ready", release: vi.fn() }));

  it("aborts a write triggered during field filling while the reviewed request is still unarmed", async () => {
    const verify = vi.fn().mockReturnValue(true);
    const release = fakeRelease();
    const fixture = paused({ kind: "reviewed-required", verify, release });
    fixture.state.armedSubmissionIntent = null;
    await fixture.handle();
    expect(fixture.controls.abort).toHaveBeenCalledExactlyOnceWith("aborted");
    expect(fixture.state.submissionCandidateSeen).toBe(false);
    expect(verify).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(mocks.acquire).not.toHaveBeenCalled();
    expect(fixture.controls.continue).not.toHaveBeenCalled();
  });

  it("passes the exact still-paused request to the sole release while holding the fence, and requires its acknowledgement", async () => {
    const verify = vi.fn().mockResolvedValue(true);
    const afterFenceCommitted = vi.fn();
    const observeRoutePhase = vi.fn();
    let acknowledge!: () => void;
    const release = Object.assign(vi.fn<ReviewedSubmissionRelease>(() => new Promise(resolve => { acknowledge = () => resolve({ status: "started", attemptToken: START_TOKEN }); })),
      { observeRoutePhase });
    const fixture = paused({ kind: "reviewed-required", verify, release, afterFenceCommitted });
    const work = fixture.handle();
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    expect(verify).toHaveBeenCalledExactlyOnceWith(fixture.request);
    expect(release).toHaveBeenCalledExactlyOnceWith(fixture.request, expect.any(AbortSignal));
    expect(mocks.acquire).toHaveBeenCalledExactlyOnceWith(expect.anything(), scope, expect.any(Function));
    expect(verify.mock.invocationCallOrder[0]).toBeLessThan(mocks.acquire.mock.invocationCallOrder[0]!);
    expect(mocks.acquire.mock.invocationCallOrder[0]).toBeLessThan(release.mock.invocationCallOrder[0]!);
    expect(observeRoutePhase.mock.calls.map(([phase]) => phase)).toEqual([
      "candidate_request", "candidate_selected", "verification_accepted", "fence_requested", "fence_ready", "release_invoked",
    ]);
    expect(fixture.state.pendingSubmissionFence).toMatchObject({ state: "ready" });
    expect(fixture.state.submissionRequestStarted).toBe(false);
    expect(fixture.lifecycle.releaseSubmissionFence).not.toHaveBeenCalled();
    expect(afterFenceCommitted).not.toHaveBeenCalled();
    expect(fixture.controls.abort).not.toHaveBeenCalled();
    const duplicate = { ...fixture.controls, abort: vi.fn().mockResolvedValue(undefined) };
    await fixture.handle(duplicate);
    expect(duplicate.abort).toHaveBeenCalledExactlyOnceWith("aborted");
    expect(observeRoutePhase.mock.calls.map(([phase]) => phase).slice(-2)).toEqual(["candidate_request", "duplicate_candidate"]);
    acknowledge();
    await work;
    expect(fixture.state.submissionRequestStarted).toBe(true);
    expect(fixture.lifecycle.releaseSubmissionFence).toHaveBeenCalledExactlyOnceWith(true);
    expect(afterFenceCommitted).toHaveBeenCalledOnce();
    expect(fixture.lifecycle.releaseSubmissionFence.mock.invocationCallOrder[0]).toBeLessThan(afterFenceCommitted.mock.invocationCallOrder[0]!);
    expect(fixture.controls.abort).toHaveBeenCalledExactlyOnceWith("aborted");
    await fixture.handle();
    expect(verify).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(fixture.controls.continue).not.toHaveBeenCalled();
    expect(fixture.controls.fallback).not.toHaveBeenCalled();
  });

  it.each(["unbound", "no release", "false", "thrown", "redirected", "non-navigation"] as const)(
    "aborts and closes the reviewed page before any marker for %s", async kind => {
      const verify = vi.fn().mockImplementation(() => {
        if (kind === "thrown") throw new Error("private browser data");
        return kind !== "false";
      });
      const release = fakeRelease();
      const fixture = paused(
        kind === "no release" ? { kind: "reviewed-required", verify } as unknown as SubmissionRequestProtection
          : { kind: "reviewed-required", verify: kind === "unbound" ? null : verify, release },
        { isNavigation: kind !== "non-navigation", redirected: kind === "redirected" },
      );
      await fixture.handle();
      expect(fixture.controls.abort).toHaveBeenCalledExactlyOnceWith("failed");
      expect(fixture.lifecycle.closeActivePage).toHaveBeenCalledOnce();
      expect(fixture.state.submissionRequestStarted).toBe(false);
      expect(fixture.state.submissionExecutionStartAttempted).toBe(false);
      expect(mocks.acquire).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      expect(fixture.controls.continue).not.toHaveBeenCalled();
      expect(fixture.controls.fallback).not.toHaveBeenCalled();
    },
  );

  it("reports a closed verification denial before acquiring the submit fence", async () => {
    const observeRoutePhase = vi.fn();
    const release = Object.assign(fakeRelease(), { observeRoutePhase });
    const fixture = paused({ kind: "reviewed-required", verify: vi.fn().mockResolvedValue(false), release });
    await fixture.handle();
    expect(observeRoutePhase.mock.calls.map(([phase]) => phase)).toEqual([
      "candidate_request", "candidate_selected", "verification_rejected",
    ]);
    expect(mocks.acquire).not.toHaveBeenCalled();
  });

  it("reports the queue catch gate before aborting the exact reviewed request", async () => {
    const observeRoutePhase = vi.fn();
    const release = Object.assign(fakeRelease(), { observeRoutePhase });
    const fixture = paused({ kind: "reviewed-required", verify: vi.fn().mockReturnValue(true), release });
    fixture.state.queueCatchStarted = true;
    await fixture.handle();
    expect(observeRoutePhase.mock.calls.map(([phase]) => phase)).toEqual(["queue_catch_started"]);
    expect(fixture.controls.abort).toHaveBeenCalledExactlyOnceWith("aborted");
    expect(mocks.acquire).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it("honors Stop while the matching reviewed request is being checked", async () => {
    const verify = vi.fn(async () => { fixture.state.stopController.abort(); return true; });
    const release = fakeRelease();
    const fixture = paused({ kind: "reviewed-required", verify, release });
    await fixture.handle();
    expect(fixture.controls.abort).toHaveBeenCalledExactlyOnceWith("aborted");
    expect(mocks.acquire).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(fixture.controls.continue).not.toHaveBeenCalled();
  });

  it.each(["not_started", "uncertain", "throws", "invalid response", "foreign token", "extra fields"] as const)(
    "keeps the existing uncertainty outcome after a durable marker when release returns %s", async outcome => {
      const release = vi.fn<ReviewedSubmissionRelease>().mockImplementation(async () => {
        if (outcome === "throws") throw new Error("private browser data");
        if (outcome === "invalid response") return true as unknown as Awaited<ReturnType<ReviewedSubmissionRelease>>;
        if (outcome === "foreign token") return { status: "started", attemptToken: "different-request" };
        if (outcome === "extra fields") return { status: "started", attemptToken: START_TOKEN, provider: "unexpected" } as unknown as Awaited<ReturnType<ReviewedSubmissionRelease>>;
        return { status: outcome, attemptToken: START_TOKEN };
      });
      const afterFenceCommitted = vi.fn();
      const fixture = paused({ kind: "reviewed-required", verify: vi.fn().mockReturnValue(true), release, afterFenceCommitted });
      await fixture.handle();
      expect(release).toHaveBeenCalledOnce();
      expect(fixture.state.submissionRequestStarted).toBe(false);
      expect(afterFenceCommitted).not.toHaveBeenCalled();
      expect(fixture.state.submissionAcknowledgementUncertain).toBe(true);
      expect(fixture.lifecycle.closeActiveSubmissionContext).toHaveBeenCalledOnce();
      expect(fixture.lifecycle.releaseSubmissionFence).toHaveBeenCalledExactlyOnceWith(false);
      expect(fixture.lifecycle.markSubmissionUncertain).toHaveBeenCalledExactlyOnceWith(UNCONFIRMED_SUBMISSION_MESSAGE);
      expect(fixture.controls.abort).toHaveBeenCalledExactlyOnceWith("failed");
      expect(fixture.controls.continue).not.toHaveBeenCalled();
      await fixture.handle();
      expect(release).toHaveBeenCalledOnce();
    },
  );

  it("does not start receipt observation when the exact start fence commit is rejected", async () => {
    const release = fakeRelease();
    const afterFenceCommitted = vi.fn();
    const fixture = paused({ kind: "reviewed-required", verify: vi.fn().mockReturnValue(true), release, afterFenceCommitted });
    fixture.lifecycle.releaseSubmissionFence.mockImplementation(async commit => {
      if (commit) throw new Error("commit unavailable");
      fixture.state.pendingSubmissionFence = null;
    });
    await fixture.handle();
    expect(release).toHaveBeenCalledOnce();
    expect(fixture.lifecycle.releaseSubmissionFence).toHaveBeenCalledWith(true);
    expect(afterFenceCommitted).not.toHaveBeenCalled();
    expect(fixture.state.submissionRequestStarted).toBe(true);
    expect(fixture.state.submissionAcknowledgementUncertain).toBe(true);
    expect(fixture.lifecycle.markSubmissionUncertain).toHaveBeenCalledExactlyOnceWith(UNCONFIRMED_SUBMISSION_MESSAGE);
    expect(fixture.controls.continue).not.toHaveBeenCalled();
  });

  it("cancels the protected release on an acknowledgement timeout, without accepting a late acknowledgement", async () => {
    vi.useFakeTimers();
    try {
      let observeStart!: (signal: AbortSignal) => void;
      let acknowledge!: () => void;
      const start = new Promise<AbortSignal>(resolve => { observeStart = resolve; });
      const release = vi.fn<ReviewedSubmissionRelease>((_request, signal) => {
        observeStart(signal);
        return new Promise(resolve => { acknowledge = () => resolve({ status: "started", attemptToken: START_TOKEN }); });
      });
      const fixture = paused({ kind: "reviewed-required", verify: vi.fn().mockReturnValue(true), release });
      const work = fixture.handle();
      const signal = await start;
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(8_000);
      await work;
      expect(signal.aborted).toBe(true);
      acknowledge();
      await Promise.resolve();
      expect(fixture.state.submissionRequestStarted).toBe(false);
      expect(fixture.state.submissionAcknowledgementUncertain).toBe(true);
      expect(fixture.lifecycle.markSubmissionUncertain).toHaveBeenCalledExactlyOnceWith(UNCONFIRMED_SUBMISSION_MESSAGE);
      expect(fixture.lifecycle.releaseSubmissionFence).toHaveBeenCalledExactlyOnceWith(false);
      expect(fixture.controls.continue).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it.each(["ordinary", "reviewed-required"] as const)("preserves uncertainty from the %s fence without releasing", async kind => {
    const release = fakeRelease();
    const fixture = paused(kind === "ordinary" ? { kind } : { kind, verify: vi.fn().mockReturnValue(true), release });
    mocks.acquire.mockResolvedValueOnce({ state: "uncertain", release: vi.fn() });
    await fixture.handle();
    expect(release).not.toHaveBeenCalled();
    expect(fixture.state.submissionRequestStarted).toBe(kind === "ordinary");
    expect(fixture.state.submissionAcknowledgementUncertain).toBe(kind === "reviewed-required");
    expect(fixture.lifecycle.markSubmissionUncertain).toHaveBeenCalledExactlyOnceWith(UNCONFIRMED_SUBMISSION_MESSAGE);
    expect(fixture.controls.continue).not.toHaveBeenCalled();
  });

  it("keeps the existing ordinary route on the exact native fence", async () => {
    const fixture = paused({ kind: "ordinary" }, { isNavigation: false });
    await fixture.handle();
    expect(mocks.acquire).toHaveBeenCalledOnce();
    expect(fixture.controls.continue).toHaveBeenCalledOnce();
  });
});
