import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Frame, Page, Route } from "playwright-core";
import type { ApplyJobRunContext } from "./apply-job-runner.js";
import { createApplicationSubmissionRouteHandler, loadApprovedTurnScope, type SubmissionRequestProtection } from "./application-submission-route-gate.js";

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

  function paused(protection: SubmissionRequestProtection, options: { isNavigation?: boolean; redirected?: boolean } = {}) {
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
      approvedTurnScope: scope, armedSubmissionIntent: intent as typeof intent | null, stopController: new AbortController(),
      submissionCandidateSeen: false, submissionRequestStarted: false, submissionExecutionStartAttempted: false,
      submissionFenceUnavailable: false, submissionRouteState: { work: null as Promise<void> | null },
    };
    const lifecycle = {
      closeActivePage: vi.fn().mockResolvedValue(undefined), releaseSubmissionFence: vi.fn().mockResolvedValue(undefined),
    };
    const context = { payload: { applicationTaskId: identity.applicationTaskId }, state, lifecycle } as unknown as ApplyJobRunContext;
    const handler = createApplicationSubmissionRouteHandler(context, page, intent, frame, new Set([page]), protection);
    return { handle: () => handler(controls as unknown as Route), request, controls, state, lifecycle };
  }

  beforeEach(() => mocks.acquire.mockReset().mockResolvedValue({ state: "ready", release: vi.fn() }));

  it("aborts a write triggered during field filling while the reviewed request is still unarmed", async () => {
    const verify = vi.fn().mockReturnValue(true);
    const fixture = paused({ kind: "reviewed-required", verify });
    fixture.state.armedSubmissionIntent = null;
    await fixture.handle();
    expect(fixture.controls.abort).toHaveBeenCalledExactlyOnceWith("aborted");
    expect(fixture.state.submissionCandidateSeen).toBe(false);
    expect(verify).not.toHaveBeenCalled();
    expect(mocks.acquire).not.toHaveBeenCalled();
    expect(fixture.controls.continue).not.toHaveBeenCalled();
  });

  it("verifies the matching paused request before acquiring the fence and releases it once", async () => {
    const verify = vi.fn().mockResolvedValue(true);
    const fixture = paused({ kind: "reviewed-required", verify });
    await fixture.handle();
    expect(verify).toHaveBeenCalledExactlyOnceWith(fixture.request);
    expect(mocks.acquire).toHaveBeenCalledExactlyOnceWith(expect.anything(), scope);
    expect(verify.mock.invocationCallOrder[0]).toBeLessThan(mocks.acquire.mock.invocationCallOrder[0]!);
    expect(mocks.acquire.mock.invocationCallOrder[0]).toBeLessThan(fixture.controls.continue.mock.invocationCallOrder[0]!);
    expect(fixture.lifecycle.releaseSubmissionFence).toHaveBeenCalledWith(true);
    await fixture.handle();
    expect(verify).toHaveBeenCalledOnce();
    expect(fixture.controls.continue).toHaveBeenCalledOnce();
    expect(fixture.controls.abort).toHaveBeenLastCalledWith("aborted");
  });

  it.each(["unbound", "false", "thrown", "redirected", "non-navigation"] as const)(
    "aborts and closes the reviewed page before any marker for %s", async kind => {
      const verify = vi.fn().mockImplementation(() => {
        if (kind === "thrown") throw new Error("private browser data");
        return kind !== "false";
      });
      const fixture = paused(
        { kind: "reviewed-required", verify: kind === "unbound" ? null : verify },
        { isNavigation: kind !== "non-navigation", redirected: kind === "redirected" },
      );
      await fixture.handle();
      expect(fixture.controls.abort).toHaveBeenCalledExactlyOnceWith("failed");
      expect(fixture.lifecycle.closeActivePage).toHaveBeenCalledOnce();
      expect(fixture.state.submissionRequestStarted).toBe(false);
      expect(fixture.state.submissionExecutionStartAttempted).toBe(false);
      expect(mocks.acquire).not.toHaveBeenCalled();
      expect(fixture.controls.continue).not.toHaveBeenCalled();
      expect(fixture.controls.fallback).not.toHaveBeenCalled();
    },
  );

  it("honors Stop while the matching reviewed request is being checked", async () => {
    const verify = vi.fn(async () => { fixture.state.stopController.abort(); return true; });
    const fixture = paused({ kind: "reviewed-required", verify });
    await fixture.handle();
    expect(fixture.controls.abort).toHaveBeenCalledExactlyOnceWith("aborted");
    expect(mocks.acquire).not.toHaveBeenCalled();
    expect(fixture.controls.continue).not.toHaveBeenCalled();
  });

  it("keeps the existing ordinary route on the exact native fence", async () => {
    const fixture = paused({ kind: "ordinary" }, { isNavigation: false });
    await fixture.handle();
    expect(mocks.acquire).toHaveBeenCalledOnce();
    expect(fixture.controls.continue).toHaveBeenCalledOnce();
  });
});
