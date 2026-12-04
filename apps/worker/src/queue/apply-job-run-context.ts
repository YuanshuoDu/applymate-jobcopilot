import { randomUUID } from "node:crypto";
import { matchesApplyTaskSubmitPayload, type ApplyTaskPayload } from "@jobcopilot/shared";
import type { Job } from "bullmq";
import type { ApplicationSubmitIdentity } from "./application-submit-fence.js";
import type { ApplyJobLifecycle, ApplyJobRunContext, ApplyJobRunState } from "./apply-job-runner.js";
import { createApplyJobFinalization } from "./apply-job-finalization.js";

/** Build canonical state from the real Job; staged callers supply only their validated execution ID. */
export function createApplyJobRunContext(job: Job<ApplyTaskPayload>, isQueuePaused: () => Promise<boolean>, executionId: string = randomUUID()): ApplyJobRunContext & { lifecycle: ApplyJobLifecycle } {
    const payload = job.data;
    const workerTaskId = typeof job.id === "string" ? job.id : "";
    const { applicationTaskId, operation, userId, jobId, applyUrl, constraintHash } = payload;
    const submissionIdentity: ApplicationSubmitIdentity | null = operation === "submit"
      ? {
          applicationTaskId, userId, jobId, sessionId: payload.sessionId, fillTurnId: payload.fillTurnId,
          approvalId: payload.receiptId, constraintHash,
        }
      : null;
    const validSubmitPayload = operation !== "submit" ||
      (workerTaskId.length > 0 && matchesApplyTaskSubmitPayload(payload, payload) && /^[a-f0-9]{64}$/.test(constraintHash));
    let domain: string | null = null;
    try { domain = new URL(applyUrl).hostname.replace(/^www[.]/, ""); } catch { /* invalid URL — skip domain check */ }
    const state: ApplyJobRunState = {
      resultWritten: false,
      resultWriteStarted: false,
      browserAttemptStarted: false,
      submissionClaimed: false,
      approvedTurnScope: null,
      turnStopped: false,
      submissionRequestStarted: false,
      submissionAcknowledgementUncertain: false,
      submissionExecutionStartAttempted: false,
      submissionContextCloseConfirmed: false,
      submissionPageCloseConfirmed: false,
      submissionFenceUnavailable: false,
      submissionTaskInactive: false,
      pendingSubmissionFence: null,
      submissionFenceTimer: null,
      activePageCloseRef: { current: null },
      submissionFenceRelease: null,
      submissionRouteState: { work: null, cleanup: null },
      submissionCandidateSeen: false,
      armedSubmissionIntent: null,
      activeBrowserExecution: null,
      activeSubmissionContextClose: null,
      activeSubmissionContextClosePromise: null,
      applicationTaskFinalized: false,
      submissionUncertainWrite: null,
      queueCatchStarted: false,
      stopController: new AbortController(),
      stopProbe: null,
      submissionSuperseded: false,
      challengeBoundary: null,
      flow: null,
      usedFlow: null,
      harnessResult: null,
    };
    const context: ApplyJobRunContext = {
      job, payload, workerTaskId, executionId, submissionIdentity, validSubmitPayload, domain,
      startedAt: Date.now(), taskContext: null, lifecycle: null,
      isQueuePaused, state,
    };
    const lifecycle = createApplyJobFinalization(context);
    return Object.assign(context, { lifecycle });
}
