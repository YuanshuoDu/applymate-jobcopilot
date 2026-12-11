import { randomUUID } from "node:crypto";
import type { ApplyTaskPayload } from "@jobcopilot/shared";
import type { Job } from "bullmq";
import type { Pool } from "pg";
import { getPool } from "../db/apply-results.js";
import type { CompletedFillLedgerIdentity } from "../db/application-completed-fill-execution-ledger.js";
import { loadTaskContext, type TaskContext } from "../db/load-task-context.js";
import { hasReviewedSubmissionEvidence, readReviewedApplicationSubmitSelection } from "../db/reviewed-application-submit-material.js";
import { claimApplicationTask, finishApplicationTask, isUserActive, type ApplicationSubmissionStartScope } from "../db/application-task-state.js";
import { checkRateLimit } from "../rate-limit.js";
import { evaluateUnattendedApplyControl } from "./unattended-apply-control.js";
import { claimUnattendedSubmission } from "../db/submission-guard.js";
import {
  isApplicationSubmissionStopped,
  startApplicationSubmissionStopProbe,
  type ApplicationSubmissionStartFence,
  type ApplicationSubmissionStopProbe,
} from "../runtime/interrupt/application-submission-probe.js";
import type { ApplicationSubmitIdentity } from "./application-submit-fence.js";
import type { FlowType } from "../flows/index.js";
import type { SubmissionRequestIntent } from "../flows/submission-intent.js";
import type { HarnessResult } from "../harness/agent-harness.js";
import { APPLY_TIMEOUT_MS, createApplyJobFinalization, finalizeApplyJob, handleApplyJobFailure, persistStoppedSubmission } from "./apply-job-finalization.js";
import { runApplyBrowserSession, type ProtectReviewedSubmitTransport } from "./apply-browser-session.js";
import { loadApprovedTurnScope } from "./application-submission-route-gate.js";
import { createCompletedFillJobProcessor, type CompletedFillAdmission } from "./application-completed-fill-admission.js";
import { handOffUnavailableUnattendedTask } from "./apply-job-outcomes.js";
import { turnEngineTenantTransaction } from "../runtime/turns/turn-engine-owner-sql.js";
import { createApplyJobRunContext } from "./apply-job-run-context.js";

export type ApplyJobRunState = {
  resultWritten: boolean;
  resultWriteStarted: boolean;
  browserAttemptStarted: boolean;
  submissionClaimed: boolean;
  approvedTurnScope: ApplicationSubmissionStartScope | null;
  turnStopped: boolean;
  submissionRequestStarted: boolean;
  submissionAcknowledgementUncertain: boolean;
  submissionExecutionStartAttempted: boolean;
  submissionContextCloseConfirmed: boolean;
  submissionPageCloseConfirmed: boolean;
  submissionFenceUnavailable: boolean;
  submissionTaskInactive: boolean;
  pendingSubmissionFence: ApplicationSubmissionStartFence | null;
  submissionFenceTimer: ReturnType<typeof setTimeout> | null;
  activePageCloseRef: { current: (() => Promise<void>) | null };
  submissionFenceRelease: Promise<void> | null;
  submissionRouteState: { work: Promise<void> | null; cleanup: (() => Promise<void>) | null };
  submissionCandidateSeen: boolean;
  armedSubmissionIntent: SubmissionRequestIntent | null;
  activeBrowserExecution: Promise<void> | null;
  activeSubmissionContextClose: (() => Promise<void>) | null;
  activeSubmissionContextClosePromise: Promise<void> | null;
  applicationTaskFinalized: boolean;
  submissionUncertainWrite: Promise<SubmissionUncertainTaskWrite> | null;
  queueCatchStarted: boolean;
  stopController: AbortController;
  stopProbe: ApplicationSubmissionStopProbe | null;
  submissionSuperseded: boolean;
  challengeBoundary: "captcha" | "detection_error" | null;
  flow: FlowType | null;
  usedFlow: string | null;
  harnessResult: HarnessResult | null;
};

export type ApplyJobLifecycle = {
  closeActivePage(): Promise<void>;
  closeActiveSubmissionContext(): Promise<void>;
  interruptStoppedTurn(): Promise<void>;
  releaseSubmissionFence(commit: boolean): Promise<void>;
  markSubmissionUncertain(message: string): Promise<SubmissionUncertainTaskWrite>;
};
export type SubmissionUncertainTaskWrite = "written" | "superseded" | "failed";
export type ApplyJobRunContext = {
  job: Job<ApplyTaskPayload>;
  payload: ApplyTaskPayload;
  workerTaskId: string;
  executionId: string;
  submissionIdentity: ApplicationSubmitIdentity | null;
  validSubmitPayload: boolean;
  domain: string | null;
  startedAt: number;
  taskContext: TaskContext | null;
  lifecycle: ApplyJobLifecycle | null;
  completedFillPool?: Pool;
  completedFillLedger?: CompletedFillLedgerIdentity;
  isQueuePaused(): Promise<boolean>;
  state: ApplyJobRunState;
};
export function createApplyJobProcessor(
  dependencies: { isQueuePaused(): Promise<boolean>; completedFillAdmission?: CompletedFillAdmission },
  reviewedTransport?: (scope: ApplicationSubmitIdentity, task: TaskContext) => ProtectReviewedSubmitTransport | undefined,
) {
  if (dependencies.completedFillAdmission !== undefined) {
    return createCompletedFillJobProcessor(dependencies.completedFillAdmission, dependencies.isQueuePaused);
  }
  return async (job: Job<ApplyTaskPayload>): Promise<void> => {
    const payload = job.data;
    const context = createApplyJobRunContext({
      job, payload, workerTaskId: typeof job.id === "string" ? job.id : "", executionId: randomUUID(),
      isQueuePaused: dependencies.isQueuePaused,
    });
    const { workerTaskId, executionId, submissionIdentity, validSubmitPayload, domain, state } = context;
    const { applicationTaskId, operation, userId, jobId, applyUrl } = payload;
    context.lifecycle = createApplyJobFinalization(context);

    try {
      if (!validSubmitPayload) throw new Error("Canonical application submission identity is missing or malformed.");
      if (!applicationTaskId || !operation) {
        console.warn("[apply-worker] Skipping stale or revoked application task for job=" + jobId);
        return;
      }
      if (!(await isUserActive(getPool(), userId))) {
        if (operation === "fill") {
          const legacyFillOutcomes = await import("./legacy-apply-outcomes.js");
          await legacyFillOutcomes.persistSuspendedLegacyFillOutcome(getPool(), { applicationTaskId, userId, jobId });
        } else if (submissionIdentity) {
          await finishApplicationTask(getPool(), applicationTaskId, "failed", "account_suspended", "Account suspended by an administrator.", "submit", submissionIdentity);
        }
        console.warn("[apply-worker] Skipping suspended account for job=" + jobId);
        return;
      }
      if (operation === "fill" && !await claimApplicationTask(getPool(), applicationTaskId, userId, jobId)) {
        console.warn("[apply-worker] Skipping stale or revoked application task for job=" + jobId);
        return;
      }
      const initialControl = await evaluateUnattendedApplyControl(getPool(), applyUrl, userId);
      if (!initialControl.allowed) {
        state.resultWritten = await handOffUnavailableUnattendedTask({
          applicationTaskId, operation, userId, jobId, submissionIdentity: submissionIdentity ?? undefined,
          flow: initialControl.flow, startedAt: context.startedAt, jobTitle: null, jobCompany: "Application",
        });
        state.submissionSuperseded = !state.resultWritten;
        return;
      }
      const limit = await checkRateLimit(userId, domain);
      if (!limit.allowed) throw new Error("RATE_LIMITED:" + (limit.retryAfterMs ?? 60_000));
      const pool = getPool();
      const approved = submissionIdentity && await loadApprovedTurnScope(submissionIdentity, executionId, workerTaskId);
      state.approvedTurnScope = approved;
      const reviewed = approved ? await turnEngineTenantTransaction(pool, approved.userId, async client => {
        const task = await client.query(`SELECT "sessionId", "fillTurnId", "fillTurnSessionId", "fillTurnUserId" FROM "application_tasks"
          WHERE "id" = $1 AND "userId" = $2 AND "jobId" = $3 AND "sessionId" = $4 AND "fillTurnId" = $5
            AND "fillTurnSessionId" = $4 AND "fillTurnUserId" = $2 AND "workerTaskId" = $6 LIMIT 2`,
        [approved.applicationTaskId, approved.userId, approved.jobId, approved.sessionId, approved.fillTurnId, workerTaskId]);
        const selection = task.rows.length === 1 ? await readReviewedApplicationSubmitSelection(client, approved) : { kind: "invalid" as const };
        if (selection.kind === "invalid" || (selection.kind === "absent" && await hasReviewedSubmissionEvidence(client, approved))) {
          throw new Error("Reviewed application context selector is unavailable.");
        }
        return selection.kind === "selected" ? approved : undefined;
      }) : undefined;
      context.taskContext = await loadTaskContext(pool, userId, jobId, applyUrl, applicationTaskId, reviewed);
      const actualUrlControl = context.taskContext.applyUrl === applyUrl
        ? initialControl
        : await evaluateUnattendedApplyControl(getPool(), context.taskContext.applyUrl, userId);
      if (!actualUrlControl.allowed) {
        state.resultWritten = await handOffUnavailableUnattendedTask({
          applicationTaskId, operation, userId, jobId, submissionIdentity: submissionIdentity ?? undefined,
          flow: actualUrlControl.flow, startedAt: context.startedAt,
          jobTitle: context.taskContext.jobTitle, jobCompany: context.taskContext.jobCompany,
        });
        state.submissionSuperseded = !state.resultWritten;
        return;
      }
      state.flow = actualUrlControl.flow;

      if (submissionIdentity && approved) {
        if (await isApplicationSubmissionStopped(pool, approved)) {
          if (!await persistStoppedSubmission({
            identity: submissionIdentity, jobTitle: context.taskContext.jobTitle,
            jobCompany: context.taskContext.jobCompany, startedAt: context.startedAt,
          })) { state.submissionSuperseded = true; return; }
          state.resultWritten = true;
          return;
        }
        state.stopProbe = startApplicationSubmissionStopProbe({
          pool, scope: approved, closePage: context.lifecycle.closeActivePage,
          controller: state.stopController, hasSubmissionStarted: () => state.submissionRequestStarted,
          onStopped: () => { state.turnStopped = true; },
          onUnavailable: (error) => {
            state.submissionFenceUnavailable = true;
            console.warn("[apply-worker] Agent turn state probe failed:", error instanceof Error ? error.message : String(error));
          },
        });
        const claim = await claimUnattendedSubmission(pool, submissionIdentity, workerTaskId);
        if (claim === "superseded") { state.submissionSuperseded = true; return; }
        if (claim !== "claimed") {
          console.warn("[apply-worker] Skipping stale or duplicate submit task for job=" + jobId);
          return;
        }
        state.submissionClaimed = true;
      }

      const browserExecution = runApplyBrowserSession(context, reviewed ? reviewedTransport?.(reviewed, context.taskContext) : undefined);
      state.activeBrowserExecution = browserExecution;
      await Promise.race([
        browserExecution,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Apply timeout: exceeded 5 minutes")), APPLY_TIMEOUT_MS)),
      ]);
    } catch (error: unknown) {
      if (await handleApplyJobFailure(context, error)) throw error;
    } finally {
      await finalizeApplyJob(context);
    }
  };
}
