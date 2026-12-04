import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createApplicationSubmissionRouteHandler,
  loadApprovedTurnScope,
  type ApplicationSubmissionRequestProtection,
} from "./application-submission-route-gate.js";

const mocks = vi.hoisted(() => ({ inspectSubmission: vi.fn(), acquireStartFence: vi.fn() }));
vi.mock("../db/apply-results.js", () => ({ getPool: vi.fn(() => ({})) }));
vi.mock("../runtime/interrupt/application-submission-probe.js", () => ({
  acquireApplicationSubmissionStartFence: mocks.acquireStartFence,
}));
vi.mock("../runtime/approval/pg-store.js", () => ({
  createPgApprovalStore: vi.fn(() => ({ inspectSubmission: mocks.inspectSubmission })),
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

  it("rejects missing reviewed proof before attempting the durable start fence", async () => {
    mocks.acquireStartFence.mockReset();
    const attempt = routeAttempt();
    const missing = { kind: "reviewed-required" } as unknown as ApplicationSubmissionRequestProtection;
    await createApplicationSubmissionRouteHandler(
      attempt.context as never, attempt.page as never, attempt.destination,
      attempt.frame as never, new Set(), missing,
    )(attempt.route as never);
    expect(mocks.acquireStartFence).not.toHaveBeenCalled();
    expect(attempt.route.abort).toHaveBeenCalledWith("failed");
    expect(attempt.route.continue).not.toHaveBeenCalled();
    expect(attempt.lifecycle.closeActivePage).toHaveBeenCalledOnce();
  });

  it("enables private capture only when the process selector matches the approved scope", async () => {
    mocks.acquireStartFence.mockReset().mockResolvedValue({ state: "inactive" });
    const attempt = routeAttempt();
    attempt.context.captureReviewedFillGeneration = vi.fn(() => true);
    await createApplicationSubmissionRouteHandler(attempt.context as never, attempt.page as never, attempt.destination,
      attempt.frame as never, new Set())(attempt.route as never);
    expect(attempt.context.captureReviewedFillGeneration).toHaveBeenCalledWith(attempt.context.state.approvedTurnScope);
    expect(mocks.acquireStartFence).toHaveBeenCalledWith(expect.anything(), attempt.context.state.approvedTurnScope,
      { captureActiveReviewedFillSubmitGeneration: true });
    expect(attempt.route.abort).toHaveBeenCalledWith("aborted");
    expect(attempt.route.continue).not.toHaveBeenCalled();
  });

  it("keeps private capture disabled for a different scope", async () => {
    mocks.acquireStartFence.mockReset().mockResolvedValue({ state: "inactive" });
    const attempt = routeAttempt();
    attempt.context.captureReviewedFillGeneration = vi.fn(() => false);
    await createApplicationSubmissionRouteHandler(attempt.context as never, attempt.page as never, attempt.destination,
      attempt.frame as never, new Set())(attempt.route as never);
    expect(mocks.acquireStartFence).toHaveBeenCalledWith(expect.anything(), attempt.context.state.approvedTurnScope, undefined);
    expect(attempt.route.continue).not.toHaveBeenCalled();
  });

  it("rejects a changed native form value before attempting the durable start fence", async () => {
    mocks.acquireStartFence.mockReset();
    const attempt = routeAttempt();
    attempt.request.postDataBuffer.mockReturnValue(Buffer.from("cover_letter=Changed+letter"));
    const formIntent = { destination: attempt.destination, fieldName: "cover_letter", fieldValue: "Approved letter" };
    await createApplicationSubmissionRouteHandler(
      attempt.context as never, attempt.page as never, attempt.destination,
      attempt.frame as never, new Set(), { kind: "reviewed-required", formIntent, approvedLetter: "Approved letter" },
    )(attempt.route as never);
    expect(mocks.acquireStartFence).not.toHaveBeenCalled();
    expect(attempt.route.abort).toHaveBeenCalledWith("failed");
    expect(attempt.route.continue).not.toHaveBeenCalled();
  });

  it("rechecks Stop after reading the paused request and before the durable start fence", async () => {
    mocks.acquireStartFence.mockReset();
    const attempt = routeAttempt();
    let releaseHeaders!: (headers: { name: string; value: string }[]) => void;
    attempt.request.headersArray.mockImplementation(() => new Promise(resolve => { releaseHeaders = resolve; }));
    const formIntent = { destination: attempt.destination, fieldName: "cover_letter", fieldValue: "Approved letter" };
    const work = createApplicationSubmissionRouteHandler(
      attempt.context as never, attempt.page as never, attempt.destination,
      attempt.frame as never, new Set(), { kind: "reviewed-required", formIntent, approvedLetter: "Approved letter" },
    )(attempt.route as never);
    expect(attempt.request.headersArray).toHaveBeenCalledOnce();
    attempt.context.state.stopController.abort();
    releaseHeaders([{ name: "Content-Type", value: "application/x-www-form-urlencoded" }]);
    await work;
    expect(mocks.acquireStartFence).not.toHaveBeenCalled();
    expect(attempt.route.abort).toHaveBeenCalledWith("aborted");
  });

  it("checks a valid reviewed request before the fence while keeping an ordinary route unchanged", async () => {
    mocks.acquireStartFence.mockReset().mockResolvedValue({ state: "stopped" });
    const reviewed = routeAttempt();
    const formIntent = {
      destination: reviewed.destination,
      fieldName: "cover_letter",
      fieldValue: "Approved letter\n",
    };
    reviewed.request.postDataBuffer.mockReturnValue(Buffer.from(new URLSearchParams({ cover_letter: "Approved letter\r\n" }).toString()));
    await createApplicationSubmissionRouteHandler(
      reviewed.context as never, reviewed.page as never, reviewed.destination,
      reviewed.frame as never, new Set(), { kind: "reviewed-required", formIntent, approvedLetter: "Approved letter\n" },
    )(reviewed.route as never);
    expect(mocks.acquireStartFence).toHaveBeenCalledOnce();
    expect(reviewed.route.continue).not.toHaveBeenCalled();
    expect(reviewed.route.abort).toHaveBeenCalledWith("aborted");

    mocks.acquireStartFence.mockReset().mockResolvedValue({ state: "stopped" });
    const ordinary = routeAttempt();
    await createApplicationSubmissionRouteHandler(
      ordinary.context as never, ordinary.page as never, ordinary.destination,
      ordinary.frame as never, new Set(),
    )(ordinary.route as never);
    expect(mocks.acquireStartFence).toHaveBeenCalledOnce();
    expect(ordinary.request.headersArray).not.toHaveBeenCalled();
    expect(ordinary.request.postDataBuffer).not.toHaveBeenCalled();
  });
});

function routeAttempt() {
  const destination = { url: "https://apply.example.invalid/submit", method: "POST" };
  const page = {};
  const frame = { page: () => page };
  const lifecycle = {
    closeActivePage: vi.fn(async () => undefined),
    interruptStoppedTurn: vi.fn(async () => undefined),
    releaseSubmissionFence: vi.fn(async () => undefined),
  };
  const state = {
    queueCatchStarted: false, armedSubmissionIntent: destination, submissionRequestStarted: false,
    submissionCandidateSeen: false, submissionFenceUnavailable: false, submissionFenceTimer: null,
    stopController: new AbortController(), turnStopped: false, approvedTurnScope: {}, pendingSubmissionFence: null,
    submissionRouteState: { work: null }, submissionExecutionStartAttempted: false,
  };
  const context = { state, payload: { applicationTaskId: "task" }, lifecycle,
    captureReviewedFillGeneration: undefined as ((scope: unknown) => boolean) | undefined };
  const request = {
    frame: () => frame, method: () => "POST", isNavigationRequest: () => false,
    url: () => destination.url, headersArray: vi.fn(async () => [{ name: "Content-Type", value: "application/x-www-form-urlencoded" }]),
    postDataBuffer: vi.fn(() => Buffer.from("cover_letter=Approved+letter")),
  };
  const route = {
    request: () => request, abort: vi.fn(async () => undefined), fallback: vi.fn(async () => undefined),
    continue: vi.fn(async () => undefined),
  };
  return { destination, page, frame, lifecycle, context, request, route };
}
