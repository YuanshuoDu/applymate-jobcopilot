import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApplyJobRunContext } from "./apply-job-runner.js";
import { createApplicationSubmissionRouteHandler, loadApprovedTurnScope } from "./application-submission-route-gate.js";

const mocks = vi.hoisted(() => ({
  inspectSubmission: vi.fn(), acquireStartFence: vi.fn(), finishTask: vi.fn(),
}));
vi.mock("../db/apply-results.js", () => ({ getPool: vi.fn(() => ({})) }));
vi.mock("../runtime/approval/pg-store.js", () => ({
  createPgApprovalStore: vi.fn(() => ({ inspectSubmission: mocks.inspectSubmission })),
}));
vi.mock("../db/application-task-state.js", () => ({
  finishApplicationTask: mocks.finishTask,
}));
vi.mock("../db/submission-guard.js", () => ({
  UNCONFIRMED_SUBMISSION_MESSAGE: "The submit outcome is unconfirmed.",
}));
vi.mock("../runtime/interrupt/application-submission-probe.js", () => ({
  acquireApplicationSubmissionStartFence: mocks.acquireStartFence,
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
  beforeEach(() => {
    mocks.inspectSubmission.mockReset().mockResolvedValue({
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
    });
    mocks.acquireStartFence.mockReset().mockResolvedValue({ state: "uncertain" });
    mocks.finishTask.mockReset().mockResolvedValue("current");
  });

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

  it.each(["current", "already_current", "unconfirmed", "superseded"] as const)(
    "finalizes an ambiguous request only after a confirmed %s task result",
    async outcome => {
      mocks.finishTask.mockResolvedValueOnce(outcome);
      const page = {};
      const frame = { page: () => page };
      const state = {
        queueCatchStarted: false,
        armedSubmissionIntent: { url: "https://example.test/submit", method: "POST" },
        submissionCandidateSeen: false,
        submissionRequestStarted: false,
        submissionFenceUnavailable: false,
        turnStopped: false,
        stopController: new AbortController(),
        submissionFenceTimer: null,
        approvedTurnScope: { ...identity, executionId: "execution", workerTaskId: "bull-1", turnId: "turn" },
        pendingSubmissionFence: null,
        submissionRouteState: { work: null },
        applicationTaskFinalized: false,
        submissionSuperseded: false,
      };
      const context = {
        payload: { applicationTaskId: identity.applicationTaskId },
        state,
        submissionIdentity: identity,
        lifecycle: {
          releaseSubmissionFence: vi.fn(async () => { state.pendingSubmissionFence = null; }),
          closeActivePage: vi.fn().mockResolvedValue(undefined),
        },
      } as unknown as ApplyJobRunContext;
      const request = {
        frame: () => frame,
        method: () => "POST",
        isNavigationRequest: () => false,
        url: () => "https://example.test/submit",
      };
      const route = {
        request: () => request,
        abort: vi.fn().mockResolvedValue(undefined),
        fallback: vi.fn().mockResolvedValue(undefined),
        continue: vi.fn().mockResolvedValue(undefined),
      };

      await createApplicationSubmissionRouteHandler(
        context, page as never, { url: "https://example.test/submit", method: "POST" }, frame as never, new Set(),
      )(route as never);

      expect(route.abort).toHaveBeenCalledWith("failed");
      expect(mocks.finishTask).toHaveBeenCalledOnce();
      expect(state.applicationTaskFinalized).toBe(outcome === "current" || outcome === "already_current");
      expect(state.submissionSuperseded).toBe(outcome === "superseded");
    },
  );
});
