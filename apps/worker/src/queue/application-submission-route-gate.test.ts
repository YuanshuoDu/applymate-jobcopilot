import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createApplicationSubmissionRouteHandler,
  loadApprovedTurnScope,
  type ApplicationSubmissionRequestProtection,
} from "./application-submission-route-gate.js";

const mocks = vi.hoisted(() => ({ inspectSubmission: vi.fn(), acquireStartFence: vi.fn(), heldRun: vi.fn() }));
vi.mock("../db/apply-results.js", () => ({ getPool: vi.fn(() => ({})) }));
vi.mock("../runtime/interrupt/application-submission-probe.js", () => ({
  acquireApplicationSubmissionStartFence: mocks.acquireStartFence,
}));
vi.mock("../runtime/approval/pg-store.js", () => ({
  createPgApprovalStore: vi.fn(() => ({ inspectSubmission: mocks.inspectSubmission })),
}));
vi.mock("./application-submission-held-route.js", async importOriginal => ({
  ...await importOriginal<typeof import("./application-submission-held-route.js")>(), runHeldSubmissionRoute: mocks.heldRun,
}));
vi.mock("./application-completed-fill-admission.js", () => ({ renewCompletedFillJobLease: vi.fn().mockResolvedValue(false) }));
import { createHeldSubmissionRouteProtection } from "./application-submission-held-route.js";

const identity = {
  applicationTaskId: "task",
  userId: "user",
  jobId: "job",
  sessionId: "session",
  fillTurnId: "turn",
  approvalId: "approval",
  constraintHash: "a".repeat(64),
};

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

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

  it("reports only a plausible reviewed POST rejected before a source frame is available", async () => {
    vi.stubEnv("CI", "true");
    vi.stubEnv("APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED", "true");
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const attempt = routeAttempt();
    attempt.request.frame = () => { throw new Error("frame unavailable"); };
    const formIntent = { destination: attempt.destination, fieldName: "cover_letter", fieldValue: "Approved letter" };
    await createApplicationSubmissionRouteHandler(
      attempt.context as never, attempt.page as never, attempt.destination,
      attempt.frame as never, new Set(), { kind: "reviewed-required", formIntent, approvedLetter: "Approved letter" },
    )(attempt.route as never);
    expect(attempt.route.abort).toHaveBeenCalledWith("aborted");
    expect(write).toHaveBeenCalledExactlyOnceWith("REVIEWED_SUBMIT_PRE_CANDIDATE_STAGE post_frame_unavailable\n");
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

  it("joins one matching staged request and aborts a duplicate without ordinary continuation", async () => {
    const attempt = routeAttempt();
    const scope = { ...identity, turnId: identity.fillTurnId, workerTaskId: "worker", executionId: "execution" };
    const protection = createHeldSubmissionRouteProtection({ scope, attemptToken: "fixture-token", formIntent: null,
      approvedLetter: null, prepareHeld: () => null });
    attempt.request.isNavigationRequest = () => true;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    mocks.heldRun.mockReset().mockImplementation(async (_context, _request, _navigation, _protection, abort) => { await gate; await abort(); });
    mocks.acquireStartFence.mockReset();
    const handler = createApplicationSubmissionRouteHandler(attempt.context as never, attempt.page as never,
      attempt.destination, attempt.frame as never, new Set(), protection);
    const first = handler(attempt.route as never);
    const duplicate = { ...attempt.route, abort: vi.fn(async () => undefined) };
    await handler(duplicate as never);
    expect(duplicate.abort).toHaveBeenCalledWith("aborted");
    expect(mocks.heldRun).toHaveBeenCalledOnce();
    expect(mocks.heldRun).toHaveBeenCalledWith(attempt.context, attempt.request, true, protection, expect.any(Function), attempt.route);
    expect(attempt.context.state.submissionRouteState.work).not.toBeNull();
    release(); await first;
    expect(attempt.route.abort).toHaveBeenCalledWith("aborted");
    expect(attempt.route.continue).not.toHaveBeenCalled();
    expect(mocks.acquireStartFence).not.toHaveBeenCalled();
    expect(attempt.context.state.submissionRouteState.work).toBeNull();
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
  const context = { state, payload: { applicationTaskId: "task" }, lifecycle };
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
