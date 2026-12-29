import { getPool } from "../db/apply-results.js";
import * as legacyFillOutcomes from "./legacy-apply-outcomes.js";
import {
  CAPTCHA_USER_TAKEOVER_MESSAGE,
  CHALLENGE_DETECTION_FAILED_MESSAGE,
  needsUserTakeover,
  USER_TAKEOVER_CHECKPOINT,
} from "../db/application-task-state.js";
import { persistApplicationSubmitOutcome, type ApplicationSubmitResultDraft } from "../db/application-submit-outcome.js";
import { updateJobForSubmission, UNCONFIRMED_SUBMISSION_MESSAGE } from "../db/submission-guard.js";
import { createNotification } from "../notifications/create-notification.js";
import { notifyApplyResult } from "../notifications/notify-apply-result.js";
import { purgeTemporaryGeneratedCoverLetters } from "../notifications/purge-cover-letters.js";
import { inspectFormReviewNeeds } from "../harness/form-review.js";
import { UNATTENDED_APPLY_UNAVAILABLE_MESSAGE } from "./unattended-apply-control.js";
import type { ApplyJobRunContext } from "./apply-job-runner.js";
import type { ApplicationSubmitIdentity } from "./application-submit-fence.js";
import type { ApplyTaskPayload } from "@jobcopilot/shared";
import type { FlowType } from "../flows/index.js";
import type { HarnessResult } from "../harness/agent-harness.js";
import type { Page } from "playwright-core";

export async function persistApplyJobOutcome(
  context: ApplyJobRunContext,
  page: Page,
  initialResult: HarnessResult,
): Promise<void> {
  const { payload, submissionIdentity, taskContext } = context;
  const { applicationTaskId, operation, userId, jobId } = payload;
  const { state } = context;
  let harnessResult = initialResult;
  let usedFlow = state.usedFlow;
  const flow = state.flow;

  if (state.submissionAcknowledgementUncertain) {
    harnessResult = { ...harnessResult, status: "manual", error: UNCONFIRMED_SUBMISSION_MESSAGE };
    usedFlow = submissionIdentity ? "application.submit" : usedFlow;
  } else if (state.turnStopped && !state.submissionRequestStarted && harnessResult.status !== "submitted") {
    harnessResult = { ...harnessResult, status: "failed", error: "Agent turn was stopped before the application submission request started." };
    usedFlow = submissionIdentity ? "application.submit" : usedFlow;
  } else if (state.submissionRequestStarted && harnessResult.status !== "submitted") {
    harnessResult = { ...harnessResult, status: "manual", error: UNCONFIRMED_SUBMISSION_MESSAGE };
    usedFlow = submissionIdentity ? "application.submit" : usedFlow;
  } else if (state.submissionTaskInactive && harnessResult.status === "submission_blocked") {
    harnessResult = { ...harnessResult, status: "failed", error: "The application task was cancelled before the submission request started." };
  } else if (state.submissionFenceUnavailable && !state.submissionRequestStarted && harnessResult.status === "submission_blocked") {
    harnessResult = { ...harnessResult, status: "failed", error: "Agent turn state could not be verified, so the application was not submitted." };
  }
  if (state.challengeBoundary && !state.turnStopped && !state.submissionAcknowledgementUncertain) {
    harnessResult = {
      ...harnessResult,
      status: "manual",
      error: state.challengeBoundary === "detection_error"
        ? CHALLENGE_DETECTION_FAILED_MESSAGE
        : CAPTCHA_USER_TAKEOVER_MESSAGE,
    };
    usedFlow = null;
  }
  state.harnessResult = harnessResult;
  state.usedFlow = usedFlow;

  const submissionUncertain = state.submissionRequestStarted && harnessResult.status !== "submitted";
  if (submissionUncertain) {
    const outcome = await persistApplicationSubmitOutcome(getPool(), {
      identity: submissionIdentity!, status: "waiting_for_user", checkpoint: "submission_uncertain",
      error: harnessResult.error ?? UNCONFIRMED_SUBMISSION_MESSAGE,
      job: { status: "saved", workflowState: "submitting", expectedStatuses: ["saved"], expectedWorkflowStates: ["submitting"] },
      phase: "finish_uncertain_submit_outcome",
    });
    if (outcome === "superseded") { state.submissionSuperseded = true; return; }
    if (outcome === "unconfirmed") throw new Error("Application uncertainty outcome requires exact attempt recovery.");
    state.applicationTaskFinalized = true;
    await context.lifecycle?.closeActiveSubmissionContext();
  }
  if (state.queueCatchStarted || state.submissionSuperseded) return;

  if (operation === "fill") {
    const outcome = await legacyFillOutcomes.persistLegacyFillHarnessOutcome({
      pool: getPool(), scope: { applicationTaskId, userId, jobId }, harnessResult, flow, usedFlow,
      startedAt: context.startedAt, task: taskContext!,
      inspectNeeds: () => inspectFormReviewNeeds(page), turnStopped: state.turnStopped,
      submissionRequestStarted: state.submissionRequestStarted,
      applicationTaskFinalized: state.applicationTaskFinalized,
      needsUserTakeover, notifyInApp: createApplyResultNotification,
      notifyEmail: notifyApplyResult, purgeCoverLetters: purgeTemporaryGeneratedCoverLetters,
    });
    if (!outcome.persisted) return;
    state.resultWritten = true;
    state.applicationTaskFinalized = outcome.taskFinalized;
    return;
  }

  const isSubmitted = harnessResult.status === "submitted";
  const isSubmissionBlocked = harnessResult.status === "submission_blocked";
  const newJobStatus = isSubmitted ? "applied" : "saved";
  const newWorkflowState = isSubmitted ? "submitted" : "submitting";
  const requiresUserTakeover = harnessResult.status === "manual" || needsUserTakeover(harnessResult.error);
  const stoppedTask = state.turnStopped && !state.submissionRequestStarted
    ? await getPool().query<{ status: string }>('SELECT "status" FROM application_tasks WHERE "id" = $1 AND "userId" = $2', [applicationTaskId, userId])
    : null;
  if (!submissionUncertain) {
    const taskNeedsOutcome = (!state.applicationTaskFinalized || isSubmitted && state.submissionRequestStarted)
      && stoppedTask?.rows[0]?.status !== "cancelled";
    if (taskNeedsOutcome) {
      const applyResult: ApplicationSubmitResultDraft | undefined = submissionUncertain ? undefined : {
        status: harnessResult.status,
        mode: "unattended", atsType: flow ?? "unknown", flowUsed: usedFlow,
        error: harnessResult.error ?? null, durationMs: Date.now() - context.startedAt,
      };
      const outcome = await persistApplicationSubmitOutcome(getPool(), {
        identity: submissionIdentity!,
        status: isSubmitted ? "submitted" : requiresUserTakeover ? "waiting_for_user" : isSubmissionBlocked ? "waiting_for_authorization" : "failed",
        checkpoint: isSubmitted ? "submission_verified" : state.turnStopped && !state.submissionRequestStarted ? "turn_stopped_before_submit" : isSubmissionBlocked ? "submission_blocked" : requiresUserTakeover ? USER_TAKEOVER_CHECKPOINT : "execution_failed",
        error: harnessResult.error ?? null,
        job: {
          status: newJobStatus, workflowState: newWorkflowState, applied: isSubmitted,
          expectedStatuses: ["saved"], expectedWorkflowStates: ["submitting"],
        },
        applyResult,
        phase: "finish_apply_job_state",
      });
      if (outcome === "superseded") { state.submissionSuperseded = true; return; }
      if (outcome === "unconfirmed") throw new Error("Application Task and Job outcome requires exact attempt recovery.");
      state.resultWritten = state.resultWritten || (outcome === "current" && applyResult !== undefined);
      state.applicationTaskFinalized = true;
    } else {
      const jobWrite = await updateJobForSubmission(getPool(), submissionIdentity!, {
        status: newJobStatus, workflowState: newWorkflowState, applied: isSubmitted,
        expectedStatuses: ["saved"], expectedWorkflowStates: ["submitting"],
      }, "finish_apply_job_state");
      if (jobWrite.kind === "superseded") { state.submissionSuperseded = true; return; }
      if (!jobWrite.value) throw new Error("Application Job outcome requires exact attempt recovery.");
    }
  }
  if (state.queueCatchStarted) return;
  if (state.resultWritten && ["submitted", "manual", "failed", "submission_blocked"].includes(harnessResult.status)) {
    createApplyResultNotification({
      userId, jobId, jobTitle: taskContext!.jobTitle, jobCompany: taskContext!.jobCompany,
      status: harnessResult.status as "submitted" | "manual" | "failed" | "submission_blocked",
    }).catch((error: Error) => console.warn("[notify] in-app notification failed:", error.message));
  }
  if (state.resultWritten && harnessResult.status !== "dry-run") {
    notifyApplyResult({
      userId, jobTitle: taskContext!.jobTitle, jobCompany: taskContext!.jobCompany,
      status: harnessResult.status, error: harnessResult.error ?? null,
      flowUsed: usedFlow, jobUrl: taskContext!.applyUrl,
    }).catch((error: Error) => console.warn("[apply-worker] email failed:", error.message));
  }
  if (isSubmitted && state.resultWritten) await purgeTemporaryGeneratedCoverLetters(userId, jobId).catch((error: Error) =>
    console.warn("[apply-worker] Could not apply cover-letter retention policy:", error.message)
  );
}

export async function handOffUnavailableUnattendedTask(params: {
  applicationTaskId: string;
  operation: ApplyTaskPayload["operation"];
  userId: string;
  jobId: string;
  submissionIdentity?: ApplicationSubmitIdentity;
  jobWorkflowState: "queued" | "submitting";
  flow: FlowType;
  startedAt: number;
  jobTitle: string | null;
  jobCompany: string;
}): Promise<"written" | "already_current" | "superseded"> {
  if (params.operation === "fill") {
    await legacyFillOutcomes.persistUnavailableLegacyFillOutcome({
      pool: getPool(), scope: { applicationTaskId: params.applicationTaskId, userId: params.userId, jobId: params.jobId },
      task: { jobTitle: params.jobTitle, jobCompany: params.jobCompany }, flow: params.flow,
      startedAt: params.startedAt, message: UNATTENDED_APPLY_UNAVAILABLE_MESSAGE,
      notifyInApp: createApplyResultNotification,
    });
    return "written";
  }
  const identity = params.submissionIdentity;
  if (!identity) throw new Error("Unavailable submit handoff requires an exact application attempt identity.");
  const outcome = await persistApplicationSubmitOutcome(getPool(), {
    identity,
    status: "waiting_for_authorization",
    checkpoint: "form_filled",
    error: UNATTENDED_APPLY_UNAVAILABLE_MESSAGE,
    job: { status: "saved", workflowState: "ready_to_apply", expectedStatuses: ["saved"], expectedWorkflowStates: [params.jobWorkflowState] },
    applyResult: {
      status: "manual", mode: "unattended", atsType: params.flow, flowUsed: null,
      error: UNATTENDED_APPLY_UNAVAILABLE_MESSAGE, durationMs: Date.now() - params.startedAt,
    },
    phase: "handoff_unavailable_submit",
  });
  if (outcome === "superseded") return "superseded";
  if (outcome === "unconfirmed") throw new Error("Unavailable submit handoff requires exact attempt recovery.");
  if (outcome === "already_current") return "already_current";
  createApplyResultNotification({
    userId: params.userId, jobId: params.jobId, jobTitle: params.jobTitle,
    jobCompany: params.jobCompany, status: "manual",
  }).catch((error: Error) => console.warn("[notify] in-app notification failed:", error.message));
  return "written";
}

export async function createApplyResultNotification(params: {
  userId: string;
  jobId: string;
  jobTitle: string | null;
  jobCompany: string;
  status: "submitted" | "manual" | "failed" | "submission_blocked";
}): Promise<void> {
  await createNotification(params.userId, {
    type: notificationTypeForStatus(params.status),
    title: notificationTitle(params.jobCompany, params.status),
    body: params.jobTitle,
    jobId: params.jobId,
  });
}

function notificationTypeForStatus(
  status: "submitted" | "manual" | "failed" | "submission_blocked"
): "apply_submitted" | "apply_manual" | "apply_failed" | "apply_blocked" {
  return status === "submitted" ? "apply_submitted"
    : status === "submission_blocked" ? "apply_blocked"
    : status === "manual" ? "apply_manual" : "apply_failed";
}

function notificationTitle(company: string, status: "submitted" | "manual" | "failed" | "submission_blocked"): string {
  return status === "submitted" ? company + " ✅"
    : status === "submission_blocked" ? company + " submission blocked"
    : status === "manual" ? company + " ⚠️" : company + " ❌";
}
