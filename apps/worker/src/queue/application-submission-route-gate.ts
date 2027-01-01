import type { Frame, Page, Request, Route } from "playwright-core";
import { getPool } from "../db/apply-results.js";
import { createPgApprovalStore } from "../runtime/approval/pg-store.js";
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js";
import type { ApplicationSubmitIdentity } from "./application-submit-fence.js";
import { UNCONFIRMED_SUBMISSION_MESSAGE } from "../db/submission-guard.js";
import { acquireApplicationSubmissionStartFence } from "../runtime/interrupt/application-submission-probe.js";
import { matchesSubmissionRequest, type SubmissionRequestIntent } from "../flows/submission-intent.js";
import type { ApplyJobRunContext } from "./apply-job-runner.js";
import {
  isReviewedSubmissionStartAck, reportReviewedSubmissionRoutePhase, reviewedSubmissionFenceRoutePhase, waitForSubmissionAcknowledgement,
  type ReviewedSubmissionRelease, type ReviewedSubmissionRoutePhase, type ReviewedSubmissionRoutePhaseObserver,
  type ReviewedSubmissionStartAck,
} from "./application-submission-route-protocol.js";
/** Acknowledge only dispatch of this exact paused request through the protected single hop. */
export type { ReviewedSubmissionRelease, ReviewedSubmissionRoutePhase, ReviewedSubmissionRoutePhaseObserver, ReviewedSubmissionStartAck };
export { waitForSubmissionAcknowledgement };
export type SubmissionRequestProtection =
  | Readonly<{ kind: "ordinary" }>
  | Readonly<{ kind: "reviewed-required"; release: ReviewedSubmissionRelease; verify: ((request: Request) => boolean | Promise<boolean>) | null; attemptToken: string; afterFenceCommitted?: () => void }>;
export async function loadApprovedTurnScope(
  identity: ApplicationSubmitIdentity,
  executionId: string,
  workerTaskId: string,
): Promise<ApplicationSubmissionStartScope> {
  const approval = await createPgApprovalStore(getPool(), { userId: identity.userId }).inspectSubmission(identity.approvalId, identity);
  const payload = approval.payload;
  if (
    approval.id !== identity.approvalId || approval.type !== "submit_application" ||
    approval.scope.action !== "submit_application" || approval.scope.userId !== identity.userId ||
    approval.scope.sessionId !== identity.sessionId || approval.scope.turnId !== identity.fillTurnId ||
    approval.scope.jobId !== identity.jobId || approval.scope.toolCallId !== "application-submit:" + identity.applicationTaskId ||
    !payload || typeof payload !== "object" || Array.isArray(payload) ||
    (payload as Record<string, unknown>).applicationTaskId !== identity.applicationTaskId ||
    (payload as Record<string, unknown>).jobId !== identity.jobId
  ) throw new Error("Approval receipt does not match the queued application task lineage.");
  return {
    ...identity, executionId, workerTaskId, userId: approval.scope.userId,
    sessionId: approval.scope.sessionId, turnId: identity.fillTurnId,
  };
}
export function createApplicationSubmissionRouteHandler(
  context: ApplyJobRunContext,
  page: Page,
  requestIntent: SubmissionRequestIntent,
  submissionFrame: Frame,
  pagesPresentWhenArmed: Set<Page>,
  protection: SubmissionRequestProtection,
): (route: Route) => Promise<void> {
  return async (route: Route): Promise<void> => {
    const { state, payload, lifecycle } = context;
    const { applicationTaskId } = payload;
    const abort = (code = "aborted") => route.abort(code).catch(() => undefined);
    const request = route.request();
    const routeObserver = protection.kind === "reviewed-required" && typeof protection.release === "function"
      ? protection.release.observeRoutePhase : undefined;
    let protectedCandidate = false;
    let requestMethod: string;
    try {
      requestMethod = request.method().toUpperCase();
      protectedCandidate = protection.kind === "reviewed-required" && requestMethod === requestIntent.method && request.url() === requestIntent.url;
    } catch { return abort(); }
    const reportPhase = (phase: ReviewedSubmissionRoutePhase): void => {
      if (protectedCandidate) reportReviewedSubmissionRoutePhase(routeObserver, phase);
    };
    if (state.queueCatchStarted) { reportPhase("queue_catch_started"); return abort(); }
    const armedIntent = state.armedSubmissionIntent;
    let requestFrame: Frame;
    let requestPage: Page;
    let isNavigationRequest: boolean;
    try {
      requestFrame = request.frame();
      requestPage = requestFrame.page();
      isNavigationRequest = request.isNavigationRequest();
    } catch { return abort(); }
    const isSafeRead = requestMethod === "GET" || requestMethod === "HEAD" || requestMethod === "OPTIONS";
    let requestTargetsArmedAction: boolean;
    try {
      requestTargetsArmedAction = matchesSubmissionRequest(requestIntent, {
        url: () => request.url(),
        method: () => requestIntent.method,
      });
    } catch { return abort(); }
    // A pre-existing tab is unrelated. Only the source page can start the approved write.
    if (requestPage !== page) {
      reportPhase("foreign_page");
      if (pagesPresentWhenArmed.has(requestPage)) {
        if (requestTargetsArmedAction) await route.abort("aborted").catch(() => undefined);
        else await route.fallback().catch(() => undefined);
      } else if (state.submissionRequestStarted && requestTargetsArmedAction) {
        await route.abort("aborted").catch(() => undefined);
      } else if (state.submissionRequestStarted && isSafeRead) {
        await route.fallback().catch(() => undefined);
      } else {
        await route.abort("aborted").catch(() => undefined);
      }
      return;
    }
    // An iframe may not change the armed action or navigate while submit is armed.
    if (requestFrame !== submissionFrame) {
      reportPhase("foreign_frame");
      if (requestTargetsArmedAction || !isSafeRead || isNavigationRequest) {
        await route.abort("aborted").catch(() => undefined);
      } else {
        await route.fallback().catch(() => undefined);
      }
      return;
    }
    if (state.submissionRequestStarted) {
      reportPhase("already_started");
      if (requestTargetsArmedAction || !isSafeRead) await route.abort("aborted").catch(() => undefined);
      else await route.fallback().catch(() => undefined);
      return;
    }
    if (requestTargetsArmedAction) reportPhase("candidate_request");
    if (!requestTargetsArmedAction) {
      reportPhase("unmatched_request");
      if (isNavigationRequest || !isSafeRead) await route.abort("aborted").catch(() => undefined);
      else await route.fallback().catch(() => undefined);
      return;
    }
    if (!armedIntent || !matchesSubmissionRequest(armedIntent, request)) {
      reportPhase("armed_intent_mismatch");
      await route.abort("aborted").catch(() => undefined);
      return;
    }
    if (state.submissionCandidateSeen || state.submissionRequestStarted) {
      reportPhase("duplicate_candidate");
      await route.abort("aborted").catch(() => undefined);
      return;
    }
    // Hold the exact Session -> Turn -> ApplicationTask fence while the named request is paused.
    const reviewed = protection.kind === "reviewed-required" ? { ...protection } : null;
    state.submissionCandidateSeen = true;
    reportPhase("candidate_selected");
    if (state.submissionFenceTimer) clearTimeout(state.submissionFenceTimer);
    state.submissionFenceTimer = null;
    const work = (async () => {
      let continuationAttempted = false;
      try {
        if (reviewed) {
          const verified = typeof reviewed.release === "function" && isNavigationRequest && await Promise.resolve()
            .then(() => request.redirectedFrom() === null && reviewed.verify?.(request))
            .catch(() => false);
          reportPhase(verified === true ? "verification_accepted" : "verification_rejected");
          if (verified !== true) {
            state.submissionFenceUnavailable = true;
            await abort("failed");
            await lifecycle!.closeActivePage().catch(() => undefined);
            return;
          }
        }
        if (state.queueCatchStarted || state.stopController.signal.aborted || state.turnStopped || state.submissionFenceUnavailable) {
          reportPhase("interrupted_before_fence");
          await abort();
          return;
        }
        state.submissionExecutionStartAttempted = true;
        reportPhase("fence_requested");
        const fence = await acquireApplicationSubmissionStartFence(getPool(), state.approvedTurnScope!,
          routeObserver ? diagnostic => reportPhase(reviewedSubmissionFenceRoutePhase(diagnostic)) : undefined);
        if (fence.state === "uncertain") {
          reportPhase("fence_uncertain");
          state.pendingSubmissionFence = fence;
          if (reviewed) state.submissionAcknowledgementUncertain = true;
          else state.submissionRequestStarted = true;
          state.submissionFenceUnavailable = true;
          await abort("failed");
          await lifecycle!.releaseSubmissionFence(false).catch((releaseError: unknown) => {
            console.warn("[apply-worker] Could not release ambiguous submission start fence:", releaseError instanceof Error ? releaseError.message : String(releaseError));
          });
          if (await lifecycle!.markSubmissionUncertain(UNCONFIRMED_SUBMISSION_MESSAGE) === "superseded") {
            state.submissionSuperseded = true;
          }
          return;
        }
        if (fence.state !== "ready") {
          reportPhase(fence.state === "stopped" ? "fence_stopped" : "fence_inactive");
          if (fence.state === "stopped") await lifecycle!.interruptStoppedTurn();
          else state.submissionTaskInactive = true;
          await abort();
          return;
        }
        reportPhase("fence_ready");
        state.pendingSubmissionFence = fence;
        if (state.stopController.signal.aborted || state.turnStopped || state.queueCatchStarted) {
          reportPhase("interrupted_after_fence");
          await abort();
          await lifecycle!.releaseSubmissionFence(false);
          return;
        }
        continuationAttempted = true;
        const stop = state.stopController.signal;
        if (reviewed) {
          reportPhase("release_invoked");
          const outcome = await waitForSubmissionAcknowledgement(signal => reviewed.release(request, signal), stop);
          if (!isReviewedSubmissionStartAck(outcome, reviewed.attemptToken) || outcome.status !== "started") throw new Error("Reviewed request start was not acknowledged.");
          state.submissionRequestStarted = true;
        } else {
          state.submissionRequestStarted = true;
          await waitForSubmissionAcknowledgement(() => route.continue(), stop);
        }
        await lifecycle!.releaseSubmissionFence(true);
        reviewed?.afterFenceCommitted?.();
        // The browser route still must not send a second copy after the protected start.
        if (reviewed) await abort();
      } catch (error: unknown) {
        reportPhase(continuationAttempted ? "release_error" : "fence_error");
        state.submissionFenceUnavailable = true;
        if (continuationAttempted) {
          state.submissionAcknowledgementUncertain = true;
          void lifecycle!.closeActiveSubmissionContext();
        }
        console.warn(
          continuationAttempted
            ? "[apply-worker] Submission continuation outcome is uncertain:"
            : "[apply-worker] Could not establish submission request fence:",
          reviewed ? "Reviewed request release could not be verified." : error instanceof Error ? error.message : String(error),
        );
        if (!continuationAttempted) await abort("failed");
        if (state.pendingSubmissionFence) {
          await lifecycle!.releaseSubmissionFence(state.submissionRequestStarted).catch((releaseError: unknown) => {
            state.submissionFenceUnavailable = true;
            console.warn("[apply-worker] Could not release submission request fence:", releaseError instanceof Error ? releaseError.message : String(releaseError));
          });
        }
        if (reviewed && continuationAttempted) await abort("failed");
        if (continuationAttempted && applicationTaskId && !state.applicationTaskFinalized) {
          if (await lifecycle!.markSubmissionUncertain(UNCONFIRMED_SUBMISSION_MESSAGE) === "superseded") {
            state.submissionSuperseded = true;
          }
        }
        if (!continuationAttempted) void lifecycle!.closeActivePage().catch(() => undefined);
      } finally {
        if (state.pendingSubmissionFence) {
          await lifecycle!.releaseSubmissionFence(state.submissionRequestStarted).catch((error: unknown) => {
            state.submissionFenceUnavailable = true;
            console.warn("[apply-worker] Could not finalize submission request fence:", error instanceof Error ? error.message : String(error));
          });
        }
      }
    })();
    state.submissionRouteState.work = work;
    try {
      await work;
    } finally {
      if (state.submissionRouteState.work === work) state.submissionRouteState.work = null;
    }
  };
}
