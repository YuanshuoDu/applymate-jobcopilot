import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Frame, Page, Request, Route } from "playwright-core";
import type { ApplicationSubmitFenceDiagnosticObserver } from "../db/reviewed-application-submit-request-fence.js";
import { UNCONFIRMED_SUBMISSION_MESSAGE } from "../db/submission-guard.js";
import type { ApplyJobRunContext } from "./apply-job-runner.js";
import { createHeldSubmissionRouteProtection, readHeldSubmissionRouteOutcome } from "./application-submission-held-route.js";
import {
  createApplicationSubmissionRouteHandler, loadApprovedTurnScope, type ReviewedSubmissionRelease, type SubmissionRequestProtection,
} from "./application-submission-route-gate.js";

const mocks = vi.hoisted(() => ({
  inspectSubmission: vi.fn(), acquire: vi.fn(), createStaged: vi.fn(), arm: vi.fn(), grant: vi.fn(), acknowledgeHeld: vi.fn(),
}));
vi.mock("../db/apply-results.js", () => ({ getPool: vi.fn(() => ({})) }));
vi.mock("../runtime/approval/pg-store.js", () => ({
  createPgApprovalStore: vi.fn(() => ({ inspectSubmission: mocks.inspectSubmission })),
}));
vi.mock("../runtime/interrupt/application-submission-probe.js", () => ({
  acquireApplicationSubmissionStartFence: mocks.acquire,
}));
vi.mock("../runtime/interrupt/application-submission-start-gate.js", () => ({ createApplicationSubmissionStartGate: mocks.createStaged }));
vi.mock("../runtime/interrupt/application-submission-held-acknowledgement.js", () => ({ acknowledgeHeldApplicationSubmission: mocks.acknowledgeHeld }));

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
  type TestProtection = Exclude<SubmissionRequestProtection, { kind: "reviewed-required" }>
    | (Omit<Extract<SubmissionRequestProtection, { kind: "reviewed-required" }>, "attemptToken"> & { attemptToken?: string });
  const fakeRelease = () => vi.fn<ReviewedSubmissionRelease>().mockResolvedValue({ status: "started", attemptToken: START_TOKEN });

  function paused(protection: TestProtection, options: {
    isNavigation?: boolean; redirected?: boolean; method?: string; url?: string; otherPage?: boolean; childFrame?: boolean;
  } = {}) {
    const page = {} as Page;
    const frame = { page: () => page } as Frame;
    const otherFrame = { page: () => options.otherPage ? {} as Page : page } as Frame;
    const request = {
      frame: () => options.childFrame || options.otherPage ? otherFrame : frame,
      method: () => options.method ?? "POST", url: () => options.url ?? intent.url,
      isNavigationRequest: () => options.isNavigation ?? true,
      redirectedFrom: () => options.redirected ? {} : null,
    };
    const controls = {
      abort: vi.fn().mockResolvedValue(undefined), continue: vi.fn().mockResolvedValue(undefined),
      fallback: vi.fn().mockResolvedValue(undefined), request: () => request,
    };
    const state = {
      approvedTurnScope: scope, armedSubmissionIntent: intent as typeof intent | null, stopController: new AbortController(),
      queueCatchStarted: false,
      submissionCandidateSeen: false, submissionRequestStarted: false, submissionExecutionStartAttempted: false,
      submissionFenceUnavailable: false, submissionAcknowledgementUncertain: false,
      pendingSubmissionFence: null as object | null, submissionRouteState: { work: null as Promise<void> | null },
    };
    const lifecycle = {
      closeActivePage: vi.fn().mockResolvedValue(undefined), closeActiveSubmissionContext: vi.fn().mockResolvedValue(undefined),
      interruptStoppedTurn: vi.fn().mockResolvedValue(undefined),
      releaseSubmissionFence: vi.fn(async (_commit: boolean) => { state.pendingSubmissionFence = null; }),
      markSubmissionUncertain: vi.fn().mockResolvedValue("written"),
    };
    const context = {
      payload: { applicationTaskId: identity.applicationTaskId, operation: "submit" }, state, lifecycle,
      submissionIdentity: identity, validSubmitPayload: true, workerTaskId: scope.workerTaskId, executionId: scope.executionId,
    } as unknown as ApplyJobRunContext;
    const boundProtection = protection.kind === "reviewed-required" ? { ...protection, attemptToken: protection.attemptToken ?? START_TOKEN } : protection;
    const handler = createApplicationSubmissionRouteHandler(context, page, intent, frame, new Set([page]), boundProtection as SubmissionRequestProtection);
    return { handle: (candidate = controls) => handler(candidate as unknown as Route), request, controls, state, lifecycle };
  }

  beforeEach(() => mocks.acquire.mockReset().mockResolvedValue({ state: "ready", release: vi.fn() }));

  it("reports only the exact native route entry and its first unarmed candidate result", async () => {
    const observeBoundary = vi.fn()
    const protection = createHeldSubmissionRouteProtection({ scope, attemptToken: START_TOKEN, verify: () => true,
      prepareHeld: () => null, observeBoundary })
    const fixture = paused(protection)
    fixture.state.armedSubmissionIntent = null
    await fixture.handle()
    await vi.waitFor(() => expect(observeBoundary.mock.calls.map(([value]) => value)).toEqual([
      "route_entry_same_page_main_frame", "candidate_rejected_not_armed",
    ]))
    expect(fixture.controls.abort).toHaveBeenCalledExactlyOnceWith("aborted")
    expect(mocks.acquire).not.toHaveBeenCalled()
  })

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

  it("traces the exact candidate and contains a rejected verifier and observer failure", async () => {
    const phases: string[] = []
    const observePhase = vi.fn((phase: string) => { phases.push(phase); return Promise.reject(new Error("private observer failure")) })
    const verify = vi.fn().mockReturnValue(false)
    const release = fakeRelease()
    const fixture = paused({ kind: "reviewed-required", verify, release, observePhase })
    await fixture.handle()
    await Promise.resolve()
    expect(phases).toEqual(["route_entry", "candidate_admitted", "verification_rejected"])
    expect(verify).toHaveBeenCalledExactlyOnceWith(fixture.request)
    expect(release).not.toHaveBeenCalled()
    expect(mocks.acquire).not.toHaveBeenCalled()
    expect(fixture.controls.abort).toHaveBeenCalledExactlyOnceWith("failed")
  })

  it.each(["stopped", "inactive", "uncertain", "ready"] as const)(
    "traces the exact %s start-fence result without changing release behavior", async fenceState => {
      const phases: string[] = []
      const observePhase = vi.fn((phase: string) => { phases.push(phase) })
      const release = fakeRelease()
      const fixture = paused({ kind: "reviewed-required", verify: vi.fn().mockReturnValue(true), release, observePhase })
      mocks.acquire.mockResolvedValueOnce({ state: fenceState, release: vi.fn() })
      await fixture.handle()
      expect(phases).toEqual(["route_entry", "candidate_admitted", "verification_accepted", `fence_${fenceState}`,
        ...(fenceState === "ready" ? ["release_invoked"] : [])])
      expect(release).toHaveBeenCalledTimes(fenceState === "ready" ? 1 : 0)
      expect(fixture.controls.continue).not.toHaveBeenCalled()
    },
  )

  it("forwards a locked fence rejection only through the active fixture observer", async () => {
    const phases: string[] = []
    const release = fakeRelease()
    const fixture = paused({ kind: "reviewed-required", verify: vi.fn().mockReturnValue(true), release,
      observePhase: phase => { phases.push(phase) } })
    mocks.acquire.mockResolvedValueOnce({ state: "inactive", release: vi.fn() })
    await fixture.handle()

    const observer = mocks.acquire.mock.calls[0]?.[2] as ApplicationSubmitFenceDiagnosticObserver | undefined
    expect(observer).toBeTypeOf("function")
    observer?.({ phase: "marker", rejection: "approval_mismatch" })
    expect(phases).toEqual(["route_entry", "candidate_admitted", "verification_accepted", "fence_inactive",
      "fence_marker_approval_mismatch"])
    expect(release).not.toHaveBeenCalled()
    expect(fixture.controls.continue).not.toHaveBeenCalled()
  })

  it("keeps the release method receiver and suppresses duplicate or foreign route phases", async () => {
    const phases: string[] = []
    const release = vi.fn<ReviewedSubmissionRelease>(function (this: { attemptToken: string }) {
      expect(this.attemptToken).toBe(START_TOKEN)
      return Promise.resolve({ status: "started", attemptToken: START_TOKEN })
    })
    const protection = { kind: "reviewed-required" as const, verify: () => true, release, observePhase: (phase: string) => { phases.push(phase) } }
    const fixture = paused(protection)
    await fixture.handle()
    await fixture.handle({ ...fixture.controls, request: () => ({ ...fixture.request, frame: () => ({ page: () => ({} as Page) } as unknown as Frame) }) })
    expect(phases).toEqual(["route_entry", "candidate_admitted", "verification_accepted", "fence_ready", "release_invoked"])
    expect(release).toHaveBeenCalledOnce()
  })

  it("does not report an unrelated method as the active reviewed route", async () => {
    const observePhase = vi.fn()
    const fixture = paused({ kind: "reviewed-required", verify: () => true, release: fakeRelease(), observePhase }, { method: "PUT" })
    await fixture.handle()
    expect(observePhase).not.toHaveBeenCalled()
  })

  it("passes the exact still-paused request to the sole release while holding the fence, and requires its acknowledgement", async () => {
    const verify = vi.fn().mockResolvedValue(true);
    const afterFenceCommitted = vi.fn();
    let acknowledge!: () => void;
    const release = vi.fn<ReviewedSubmissionRelease>(() => new Promise(resolve => { acknowledge = () => resolve({ status: "started", attemptToken: START_TOKEN }); }));
    const fixture = paused({ kind: "reviewed-required", verify, release, afterFenceCommitted });
    const work = fixture.handle();
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    expect(verify).toHaveBeenCalledExactlyOnceWith(fixture.request);
    expect(release).toHaveBeenCalledExactlyOnceWith(fixture.request, expect.any(AbortSignal));
    expect(mocks.acquire).toHaveBeenCalledExactlyOnceWith(expect.anything(), scope, undefined);
    expect(verify.mock.invocationCallOrder[0]).toBeLessThan(mocks.acquire.mock.invocationCallOrder[0]!);
    expect(mocks.acquire.mock.invocationCallOrder[0]).toBeLessThan(release.mock.invocationCallOrder[0]!);
    expect(fixture.state.pendingSubmissionFence).toMatchObject({ state: "ready" });
    expect(fixture.state.submissionRequestStarted).toBe(false);
    expect(fixture.lifecycle.releaseSubmissionFence).not.toHaveBeenCalled();
    expect(afterFenceCommitted).not.toHaveBeenCalled();
    expect(fixture.controls.abort).not.toHaveBeenCalled();
    const duplicate = { ...fixture.controls, abort: vi.fn().mockResolvedValue(undefined) };
    await fixture.handle(duplicate);
    expect(duplicate.abort).toHaveBeenCalledExactlyOnceWith("aborted");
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

  it("keeps ordinary lifecycle abort ahead of request inspection", async () => {
    const fixture = paused({ kind: "ordinary" })
    fixture.state.queueCatchStarted = true
    const frame = vi.spyOn(fixture.request, "frame")
    await fixture.handle()
    expect(frame).not.toHaveBeenCalled()
    expect(fixture.controls.abort).toHaveBeenCalledExactlyOnceWith("aborted")
  })

  it("keeps the reviewed-held lifecycle fast abort when boundary observation is absent", async () => {
    const protection = createHeldSubmissionRouteProtection({ scope, attemptToken: START_TOKEN, verify: () => true,
      prepareHeld: () => null })
    const fixture = paused(protection)
    fixture.state.queueCatchStarted = true
    const inspect = vi.spyOn(fixture.controls, "request")
    await fixture.handle()
    expect(inspect).not.toHaveBeenCalled()
    expect(fixture.controls.abort).toHaveBeenCalledExactlyOnceWith("aborted")
  })

  it("observes the first lifecycle rejection only for an opted-in exact native route", async () => {
    const observeBoundary = vi.fn()
    const protection = createHeldSubmissionRouteProtection({ scope, attemptToken: START_TOKEN, verify: () => true,
      prepareHeld: () => null, observeBoundary })
    const fixture = paused(protection)
    fixture.state.queueCatchStarted = true
    await fixture.handle()
    await vi.waitFor(() => expect(observeBoundary.mock.calls.map(([value]) => value)).toEqual([
      "route_entry_same_page_main_frame", "candidate_rejected_lifecycle",
    ]))
    expect(fixture.controls.abort).toHaveBeenCalledExactlyOnceWith("aborted")
  })

  describe("the fixture-held branch of the real paused route", () => {
    const boundGate = { arm: mocks.arm, grant: mocks.grant, holdGranted: vi.fn() };

    beforeEach(() => {
      mocks.createStaged.mockReset().mockReturnValue(boundGate);
      mocks.arm.mockReset().mockResolvedValue("armed");
      mocks.grant.mockReset().mockResolvedValue("granted");
      mocks.acknowledgeHeld.mockReset().mockResolvedValue({ state: "dispatch_acknowledged" });
    });

    function selected(pauseOptions?: Parameters<typeof paused>[1]) {
      const verify = vi.fn<(request: Request) => boolean | Promise<boolean>>().mockReturnValue(true);
      const observeBoundary = vi.fn();
      const resume = vi.fn().mockResolvedValue({ status: "started", attemptToken: START_TOKEN });
      const close = vi.fn(async (): Promise<"closed"> => "closed");
      const prepareHeld = vi.fn((request: Request, attemptToken: string) => Object.freeze({
        request, attemptToken, continue: resume, close,
      }));
      const protection = createHeldSubmissionRouteProtection({ scope, attemptToken: START_TOKEN, verify, prepareHeld, observeBoundary });
      return { ...paused(protection, pauseOptions), protection, verify, prepareHeld, observeBoundary };
    }

    it.each([
      ["another page", { otherPage: true }], ["an iframe", { childFrame: true }], ["a different method", { method: "PUT" }],
      ["another destination", { url: "https://boards.greenhouse.io/different/apply" }], ["a non-navigation", { isNavigation: false }],
      ["a redirect", { redirected: true }],
    ] as const)("aborts %s before the staged adapter or the ordinary sender can run", async (_label, options) => {
      const fixture = selected(options);
      await fixture.handle();
      expect(fixture.controls.abort).toHaveBeenCalledExactlyOnceWith("aborted");
      if (_label === "another page" || _label === "an iframe") await vi.waitFor(() => expect(fixture.observeBoundary.mock.calls).toEqual([
        [_label === "another page" ? "route_entry_other_page" : "route_entry_other_frame"],
      ]));
      expect(fixture.controls.continue).not.toHaveBeenCalled();
      expect(fixture.controls.fallback).not.toHaveBeenCalled();
      expect(fixture.verify).not.toHaveBeenCalled();
      expect(fixture.prepareHeld).not.toHaveBeenCalled();
      expect(mocks.createStaged).not.toHaveBeenCalled();
      expect(mocks.acquire).not.toHaveBeenCalled();
    });

    it("blocks a candidate that arrives before the authorized intent is armed", async () => {
      const fixture = selected();
      fixture.state.armedSubmissionIntent = null;
      await fixture.handle();
      expect(fixture.controls.abort).toHaveBeenCalledExactlyOnceWith("aborted");
      expect(fixture.state.submissionCandidateSeen).toBe(false);
      expect(fixture.prepareHeld).not.toHaveBeenCalled();
      expect(mocks.createStaged).not.toHaveBeenCalled();
      expect(mocks.acquire).not.toHaveBeenCalled();
    });

    it("aborts a copied protection without consulting either route sender", async () => {
      const owned = selected();
      const fixture = paused({ ...owned.protection });
      await fixture.handle();
      expect(fixture.controls.abort).toHaveBeenCalledExactlyOnceWith("aborted");
      expect(fixture.controls.continue).not.toHaveBeenCalled();
      expect(fixture.controls.fallback).not.toHaveBeenCalled();
      expect(fixture.state.submissionFenceUnavailable).toBe(true);
      expect(owned.verify).not.toHaveBeenCalled();
      expect(mocks.createStaged).not.toHaveBeenCalled();
      expect(mocks.acquire).not.toHaveBeenCalled();
    });

    it("tracks the first exact Request until settlement and aborts a duplicate", async () => {
      const fixture = selected();
      let verify!: (result: boolean) => void;
      const verified = new Promise<boolean>(resolve => { verify = resolve; });
      fixture.verify.mockReturnValueOnce(verified);
      const primary = fixture.handle();
      await Promise.resolve();
      expect(fixture.state.submissionRouteState.work).toBeInstanceOf(Promise);
      expect(fixture.verify).toHaveBeenCalledExactlyOnceWith(fixture.request);
      expect(fixture.prepareHeld).not.toHaveBeenCalled();
      const duplicate = { ...fixture.controls, abort: vi.fn().mockResolvedValue(undefined) };
      await fixture.handle(duplicate);
      expect(duplicate.abort).toHaveBeenCalledExactlyOnceWith("aborted");
      verify(true);
      await primary;
      expect(fixture.prepareHeld).toHaveBeenCalledExactlyOnceWith(fixture.request, START_TOKEN);
      expect(mocks.acknowledgeHeld).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        gate: boundGate, attemptToken: START_TOKEN, transport: expect.objectContaining({ gate: boundGate, attemptToken: START_TOKEN }),
      }));
      expect(mocks.acquire).not.toHaveBeenCalled();
      expect(fixture.lifecycle.releaseSubmissionFence).not.toHaveBeenCalled();
      expect(fixture.controls.abort).toHaveBeenCalledExactlyOnceWith("aborted");
      expect(fixture.controls.continue).not.toHaveBeenCalled();
      expect(fixture.controls.fallback).not.toHaveBeenCalled();
      expect(fixture.state.submissionRouteState.work).toBeNull();
      expect(readHeldSubmissionRouteOutcome(fixture.protection)).toBe("dispatch_acknowledged");
      await vi.waitFor(() => expect(fixture.observeBoundary.mock.calls.map(([value]) => value)).toEqual([
        "route_entry_same_page_main_frame", "candidate_admitted",
      ]));
    });
  });
});
