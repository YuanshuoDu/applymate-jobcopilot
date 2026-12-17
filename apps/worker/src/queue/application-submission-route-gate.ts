import type { Frame, Page, Request, Route } from "playwright-core";
import { getPool } from "../db/apply-results.js";
import { createPgApprovalStore } from "../runtime/approval/pg-store.js";
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js";
import type { ApplicationSubmitIdentity } from "./application-submit-fence.js";
import { UNCONFIRMED_SUBMISSION_MESSAGE } from "../db/submission-guard.js";
import { acquireApplicationSubmissionStartFence } from "../runtime/interrupt/application-submission-probe.js";
import { matchesSubmissionRequest, type SubmissionRequestIntent } from "../flows/submission-intent.js";
import type { ApplyJobRunContext } from "./apply-job-runner.js";
import { hasHeldSubmissionRouteBoundaryObserver, observeHeldSubmissionRouteBoundary, runHeldSubmissionRoute, type HeldSubmissionRouteProtection } from "./application-submission-held-route.js";
import { abortActiveReviewedRouteBeforeInspection, abortObservedCompletedFillRoute, createActiveReviewedFenceObserver, createSubmissionRouteCandidateObserver, finishUnmatchedSubmissionRoute, handleStartedCompletedFillRoute, invokeActiveReviewedRelease, isCompletedFillNativeNavigation, observeActiveReviewedFence, observeActiveReviewedRouteEntry, observeActiveReviewedRoutePhase, type ActiveReviewedRoutePhaseObserver } from "./application-submission-route-candidate.js";
import { notifyCompletedFillRouteCandidate } from "./application-completed-fill-route-observation.js";
const ROUTE_CONTINUATION_ACK_TIMEOUT_MS = 8_000;
/** Acknowledge only dispatch of this exact paused request through the protected single hop. */
export type ReviewedSubmissionStartAck = Readonly<{ status: "started" | "not_started" | "uncertain"; attemptToken: string }>;
export type ReviewedSubmissionRelease = (request: Request, signal: AbortSignal) => Promise<ReviewedSubmissionStartAck>;
export type SubmissionRequestProtection = HeldSubmissionRouteProtection
  | Readonly<{ kind: "ordinary" }>
  | Readonly<{ kind: "reviewed-required"; release: ReviewedSubmissionRelease; verify: ((request: Request) => boolean | Promise<boolean>) | null; attemptToken: string; afterFenceCommitted?: () => void; observePhase?: ActiveReviewedRoutePhaseObserver }>;
export async function loadApprovedTurnScope(identity: ApplicationSubmitIdentity, executionId: string, workerTaskId: string): Promise<ApplicationSubmissionStartScope> {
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
  let routeObservationConsumed = false;
  return async (route: Route): Promise<void> => {
    const { state, payload, lifecycle } = context;
    const { applicationTaskId } = payload;
    const abort = (code = "aborted") => route.abort(code).catch(() => undefined);
    if (state.queueCatchStarted && (protection.kind !== "reviewed-held" || !hasHeldSubmissionRouteBoundaryObserver(protection))) return abortActiveReviewedRouteBeforeInspection(protection, route, requestIntent, page, submissionFrame, abort);
    const request = route.request();
    const armedIntent = state.armedSubmissionIntent;
    const observedNativeNavigation = protection.kind === "reviewed-held" && hasHeldSubmissionRouteBoundaryObserver(protection) && !routeObservationConsumed && isCompletedFillNativeNavigation(request, requestIntent);
    const observeHeld = observedNativeNavigation ? observeHeldSubmissionRouteBoundary.bind(null, protection as HeldSubmissionRouteProtection) : undefined;
    const observeCandidate = createSubmissionRouteCandidateObserver(protection, request, observeHeld);
    let requestFrame: Frame, requestPage: Page, requestMethod: string, isNavigationRequest: boolean;
    try {
      requestFrame = request.frame();
      requestPage = requestFrame.page();
      requestMethod = request.method().toUpperCase();
      isNavigationRequest = request.isNavigationRequest();
    } catch {
      if (observedNativeNavigation) routeObservationConsumed = true;
      return observedNativeNavigation
        ? abortObservedCompletedFillRoute(route, observeCandidate, "route_entry_relation_unknown") : abort();
    }
    if (observedNativeNavigation) {
      routeObservationConsumed = true;
      observeCandidate(requestPage !== page ? "route_entry_other_page" : requestFrame !== submissionFrame ? "route_entry_other_frame" : "route_entry_same_page_main_frame");
    } else observeActiveReviewedRouteEntry(protection, request, requestIntent, page, submissionFrame);
    if (state.queueCatchStarted) return abortObservedCompletedFillRoute(route, observeCandidate, "candidate_rejected_lifecycle");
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
      const observedBeforeArm = pagesPresentWhenArmed.has(requestPage);
      const allowFallback = observedBeforeArm ? !requestTargetsArmedAction
        : state.submissionRequestStarted && isSafeRead && !requestTargetsArmedAction;
      await finishUnmatchedSubmissionRoute(route, !allowFallback);
      return;
    }
    // An iframe may not change the armed action or navigate while submit is armed.
    if (requestFrame !== submissionFrame) {
      await finishUnmatchedSubmissionRoute(route, requestTargetsArmedAction || !isSafeRead || isNavigationRequest);
      return;
    }
    if (state.submissionRequestStarted) {
      return handleStartedCompletedFillRoute(route, observeCandidate, requestTargetsArmedAction, isSafeRead);
    }
    if (!requestTargetsArmedAction) {
      await finishUnmatchedSubmissionRoute(route, isNavigationRequest || !isSafeRead);
      return;
    }
    if (!armedIntent || !matchesSubmissionRequest(armedIntent, request)) {
      return abortObservedCompletedFillRoute(route, observeCandidate,
        armedIntent ? "candidate_rejected_armed_intent" : "candidate_rejected_not_armed");
    }
    if (state.submissionCandidateSeen || state.submissionRequestStarted) {
      return abortObservedCompletedFillRoute(route, observeCandidate, "candidate_rejected_duplicate");
    }
    // Hold the exact Session -> Turn -> ApplicationTask fence while the named request is paused.
    const reviewed = protection.kind === "reviewed-required" ? { ...protection } : null;
    state.submissionCandidateSeen = true; observeCandidate("candidate_admitted");
    if (state.submissionFenceTimer) clearTimeout(state.submissionFenceTimer);
    state.submissionFenceTimer = null;
    const work = protection.kind === "reviewed-held"
      ? Promise.resolve().then(() => runHeldSubmissionRoute(context, request, isNavigationRequest, protection, () => route.abort("aborted")))
      : runExistingFence();
    state.submissionRouteState.work = work;
    notifyCompletedFillRouteCandidate(state);
    try {
      await work;
    } finally {
      if (state.submissionRouteState.work === work) state.submissionRouteState.work = null;
    }
    async function runExistingFence(): Promise<void> {
      let continuationAttempted = false;
      try {
        if (reviewed) {
          const verified = typeof reviewed.release === "function" && isNavigationRequest && await Promise.resolve()
            .then(() => request.redirectedFrom() === null && reviewed.verify?.(request))
            .catch(() => false);
          observeActiveReviewedRoutePhase(reviewed.observePhase, verified === true ? "verification_accepted" : "verification_rejected");
          if (verified !== true) {
            state.submissionFenceUnavailable = true;
            await abort("failed");
            await lifecycle!.closeActivePage().catch(() => undefined);
            return;
          }
        }
        if (state.queueCatchStarted || state.stopController.signal.aborted || state.turnStopped || state.submissionFenceUnavailable) {
          await abort();
          return;
        }
        state.submissionExecutionStartAttempted = true;
        const fence = await acquireApplicationSubmissionStartFence(getPool(), state.approvedTurnScope!, createActiveReviewedFenceObserver(reviewed?.observePhase));
        observeActiveReviewedFence(reviewed?.observePhase, fence.state);
        if (fence.state === "uncertain") {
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
          if (fence.state === "stopped") await lifecycle!.interruptStoppedTurn();
          else state.submissionTaskInactive = true;
          await abort();
          return;
        }
        state.pendingSubmissionFence = fence;
        if (state.stopController.signal.aborted || state.turnStopped || state.queueCatchStarted) {
          await abort();
          await lifecycle!.releaseSubmissionFence(false);
          return;
        }
        continuationAttempted = true;
        const stop = state.stopController.signal;
        if (reviewed) {
          const outcome = await waitForSubmissionAcknowledgement(signal => invokeActiveReviewedRelease(reviewed, request, signal), stop);
          if (!isStartAck(outcome, reviewed.attemptToken) || outcome.status !== "started") throw new Error("Reviewed request start was not acknowledged.");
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
    }
  };
}
export async function waitForSubmissionAcknowledgement<T>(start: (signal: AbortSignal) => Promise<T>, stop: AbortSignal): Promise<T> {
  const deadline = new AbortController();
  const signal = AbortSignal.any([stop, deadline.signal]);
  const timeout = setTimeout(() => deadline.abort(new Error("Submission route acknowledgement timed out.")), ROUTE_CONTINUATION_ACK_TIMEOUT_MS);
  timeout.unref?.();
  let onAbort: (() => void) | null = null;
  try {
    signal.throwIfAborted();
    const interrupted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("Submission continuation was interrupted."));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const acknowledged = await Promise.race([interrupted, Promise.resolve().then(() => {
      signal.throwIfAborted();
      return start(signal);
    })]);
    signal.throwIfAborted();
    return acknowledged;
  } finally {
    clearTimeout(timeout);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
function isStartAck(value: unknown, attemptToken: string): value is ReviewedSubmissionStartAck {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).length === 2 && Object.hasOwn(record, "status") && Object.hasOwn(record, "attemptToken")
    && typeof record.status === "string" && ["started", "not_started", "uncertain"].includes(record.status)
    && attemptToken.length > 0 && attemptToken.length <= 64 && typeof record.attemptToken === "string" && record.attemptToken.length <= 64 && record.attemptToken === attemptToken;
}
