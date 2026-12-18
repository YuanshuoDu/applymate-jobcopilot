import type { ApplyTaskPayload } from "@jobcopilot/shared";
import type { Job } from "bullmq";
import { describe, expect, it, vi } from "vitest";
import { createApplyJobRunContext } from "./apply-job-run-context.js";

const payload: ApplyTaskPayload = {
  operation: "submit", userId: "owner", jobId: "record", applicationTaskId: "application",
  sessionId: "session", fillTurnId: "fill", receiptId: "approval", constraintHash: "a".repeat(64),
  applyUrl: "https://www.example.invalid/application", personaId: "stored-persona", resumePath: "",
};

function build(value: ApplyTaskPayload = payload, workerTaskId = "queue-item") {
  const job = { id: workerTaskId, data: value } as unknown as Job<ApplyTaskPayload>;
  const isQueuePaused = vi.fn(async () => false);
  return { job, isQueuePaused, context: createApplyJobRunContext({ job, payload: value, workerTaskId, executionId: "original-execution", isQueuePaused }) };
}

describe("shared apply Runner context", () => {
  it("uses the supplied invocation and builds the normal exact submit identity", () => {
    const test = build();
    expect(test.context).toMatchObject({
      payload, workerTaskId: "queue-item", executionId: "original-execution", validSubmitPayload: true, domain: "example.invalid",
      submissionIdentity: { userId: "owner", jobId: "record", applicationTaskId: "application", sessionId: "session",
        fillTurnId: "fill", approvalId: "approval", constraintHash: payload.constraintHash },
      lifecycle: null, taskContext: null,
    });
    expect(test.context.job).toBe(test.job);
    expect(test.context.isQueuePaused).toBe(test.isQueuePaused);
    expect(build(payload, "").context.validSubmitPayload).toBe(false);
  });

  it("preserves fill defaults and gives each invocation its own mutable state and cancellation controller", () => {
    const fill: ApplyTaskPayload = { operation: "fill", applicationTaskId: "app", userId: "owner", jobId: "record",
      applyUrl: "unparseable", personaId: "stored-persona", resumePath: "" };
    const first = build(fill).context;
    const second = build(fill).context;
    expect(first).toMatchObject({ validSubmitPayload: true, submissionIdentity: null, domain: null });
    expect(first.state).toMatchObject({
      browserAttemptStarted: false, submissionClaimed: false, approvedTurnScope: null, stopProbe: null,
      flow: null, usedFlow: null,
    });
    first.state.stopController.abort();
    first.state.submissionRouteState.cleanup = async () => undefined;
    expect(second.state.stopController.signal.aborted).toBe(false);
    expect(second.state.submissionRouteState).toEqual({ work: null, cleanup: null });
    expect(second.state.activePageCloseRef).toEqual({ current: null });
  });
});
