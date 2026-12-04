import { describe, expect, it, vi } from "vitest";
import type { Job } from "bullmq";
import type { ApplyTaskPayload } from "@jobcopilot/shared";
import { createApplyJobRunContext } from "./apply-job-run-context.js";

vi.mock("./apply-job-finalization.js", () => ({ createApplyJobFinalization: vi.fn(() => ({ closeActivePage: vi.fn() })) }));

const payload = { operation: "submit", userId: "owner", jobId: "job", applicationTaskId: "application", sessionId: "session",
  fillTurnId: "fill", receiptId: "approval", constraintHash: "a".repeat(64), applyUrl: "https://www.example.test/apply",
  personaId: "persona", resumePath: "" } as ApplyTaskPayload;

describe("canonical apply Job context", () => {
  it("retains the actual Job and queue callback while deriving identity and execution state", () => {
    const job = { id: "worker", data: payload } as Job<ApplyTaskPayload>;
    const pause = vi.fn(async () => false);
    const context = createApplyJobRunContext(job, pause, "execution");
    expect(context).toMatchObject({ job, payload, workerTaskId: "worker", executionId: "execution", validSubmitPayload: true,
      domain: "example.test", taskContext: null, isQueuePaused: pause,
      submissionIdentity: { userId: "owner", sessionId: "session", fillTurnId: "fill", approvalId: "approval" },
      state: { submissionClaimed: false, approvedTurnScope: null, submissionRequestStarted: false,
        submissionCandidateSeen: false, queueCatchStarted: false, submissionRouteState: { work: null, cleanup: null } } });
    expect(context.state.stopController.signal.aborted).toBe(false);
    expect(context.lifecycle).not.toBeNull();
  });
  it("keeps missing Job identity invalid and creates fresh ordinary execution state", () => {
    const job = { data: payload } as Job<ApplyTaskPayload>;
    const first = createApplyJobRunContext(job, async () => false);
    const second = createApplyJobRunContext(job, async () => false);
    expect(first.validSubmitPayload).toBe(false);
    expect(first.executionId).not.toEqual(second.executionId);
    expect(first.state).not.toBe(second.state);
    expect(first.state.stopController).not.toBe(second.state.stopController);
  });
});
