import type { Page } from "playwright-core";
import { runGreenhouseFlow, type ReviewedGreenhouseSubmitField, type ReviewedGreenhouseSubmitForm } from "../flows/greenhouse-flow.js";
import { matchesSubmissionRequest, type SubmissionRequestIntent } from "../flows/submission-intent.js";
import type { ApplyTask, HarnessResult } from "../harness/agent-harness.js";
import { isReviewedSubmissionReceipt, prepareReviewedRequestVerification, type ReviewedSubmissionReceipt } from "./application-completed-fill-browser.js";
import { createCompletedFillRouteObservation } from "./application-completed-fill-route-observation.js";
import type { ActiveReviewedRoutePhaseObserver } from "./application-submission-route-candidate.js";
import { waitForSubmissionAcknowledgement, type ReviewedSubmissionRelease, type SubmissionRequestProtection } from "./application-submission-route-gate.js";
import type { ReviewedBrowserSubmission } from "./apply-browser-strategy.js";
import type { ApplyJobRunState } from "./apply-job-runner.js";

type ReviewedTransport = Readonly<{
  form: ReviewedGreenhouseSubmitForm;
  attemptToken: string;
  release: ReviewedSubmissionRelease;
  observeReceipt(signal: AbortSignal): Promise<ReviewedSubmissionReceipt>;
  observePhase?: ActiveReviewedRoutePhaseObserver;
}>;

type ActiveReviewedBrowser = Readonly<{
  page: Page;
  task: ApplyTask;
  state: ApplyJobRunState;
  canSubmit(): Promise<boolean>;
  installRoute(intent: SubmissionRequestIntent, protection: SubmissionRequestProtection): Promise<boolean>;
  arm(intent: SubmissionRequestIntent): boolean;
}>;

export function createActiveReviewedBrowserSubmission(
  prepared: ReviewedTransport, browser: ActiveReviewedBrowser,
): ReviewedBrowserSubmission {
  const { form, attemptToken } = prepared;
  const { page, task, state, canSubmit, installRoute, arm } = browser;
  return {
    attemptToken,
    release: prepared.release,
    async run(input, release) {
      const unavailable: HarnessResult = { status: "manual", durationMs: 0, error: "Reviewed submission is unavailable.", log: [] };
      const uncertain = { status: "uncertain", attemptToken } as const;
      const signal = AbortSignal.any([input.signal, state.stopController.signal]);
      if (input.approvedApplyUrl.trim() !== task.applyUrl || signal.aborted || !await canSubmit() || signal.aborted) {
        return { result: unavailable, receipt: uncertain };
      }

      let receiptPromise: Promise<ReviewedSubmissionReceipt> | undefined;
      const startReceiptObservation = () => {
        if (receiptPromise) return;
        receiptPromise = waitForSubmissionAcknowledgement(observerSignal => prepared.observeReceipt(observerSignal), signal)
          .then(value => isReviewedSubmissionReceipt(value, attemptToken) ? value : uncertain).catch(() => uncertain);
      };
      const releaseIfCurrent: ReviewedSubmissionRelease = (request, requestSignal) => signal.aborted
        ? Promise.resolve({ status: "not_started", attemptToken })
        : release(request, requestSignal);
      const guards = prepareReviewedRequestProtection(
        input.reviewedCoverLetter, releaseIfCurrent, attemptToken, startReceiptObservation, prepared.observePhase,
      );
      const stillOriginal = (intent: SubmissionRequestIntent) => matchesSubmissionRequest(form.intent, {
        url: () => intent.url, method: () => intent.method,
      });
      const observation = createCompletedFillRouteObservation(state);
      let armedForClick = false;
      const closeAdmission = () => {
        observation.close();
        if (!armedForClick) return;
        armedForClick = false;
        state.armedSubmissionIntent = null;
        if (state.submissionFenceTimer) clearTimeout(state.submissionFenceTimer);
        state.submissionFenceTimer = null;
      };
      signal.addEventListener("abort", closeAdmission, { once: true });
      let result: HarnessResult;
      try {
        result = await runGreenhouseFlow(page, task, {
          form, content: input.reviewedCoverLetter, signal,
          beforeWrite: async intent => stillOriginal(intent) && await canSubmit()
            && !signal.aborted && await installRoute(intent, guards.protection),
          beforeSubmit: async (intent, field) => stillOriginal(intent) && await input.beforeSubmit(intent) && await canSubmit()
            && !signal.aborted && guards.bind(field),
          beforeNativeClick: intent => {
            if (signal.aborted || !stillOriginal(intent) || !arm(intent)) return false;
            armedForClick = true;
            observation.activate();
            return true;
          },
        });
      } finally {
        try {
          // The existing arm timer aborts this wait if the exact route never arrives.
          if (armedForClick) await observation.waitForCandidate(signal, true);
        } finally {
          closeAdmission();
          signal.removeEventListener("abort", closeAdmission);
        }
        await state.submissionRouteState.work;
      }
      return { result, receipt: receiptPromise ? await receiptPromise : uncertain };
    },
  };
}

export function createActiveReviewedRouteCleanup(page: Page, contextClosed: () => boolean, unroute: () => Promise<void>) {
  let installationSettled = false;
  let cleanupRequested = false;
  let pageClosed = false;
  let removal: Promise<void> | null = null;
  const mayUnroute = () => {
    try { return pageClosed || page.isClosed() || contextClosed(); } catch { return pageClosed; }
  };
  const removeIfClosed = () => {
    if (!cleanupRequested || !installationSettled || removal || !mayUnroute()) return removal;
    page.off("close", onPageClose);
    removal = Promise.resolve().then(unroute);
    return removal;
  };
  const onPageClose = () => { pageClosed = true; void removeIfClosed()?.catch(() => undefined); };
  page.on("close", onPageClose);
  return {
    cleanup: async () => { cleanupRequested = true; const pending = removeIfClosed(); if (pending) await pending; },
    installationSettled: () => { installationSettled = true; void removeIfClosed()?.catch(() => undefined); },
  };
}

export function prepareReviewedRequestProtection(text: string, release: ReviewedSubmissionRelease, attemptToken: string, afterFenceCommitted: () => void, observePhase?: ActiveReviewedRoutePhaseObserver): {
  protection: SubmissionRequestProtection; bind(field: ReviewedGreenhouseSubmitField): boolean;
} {
  const { bind, verify } = prepareReviewedRequestVerification(text);
  return { bind, protection: { kind: "reviewed-required", release, attemptToken, afterFenceCommitted, verify, observePhase } };
}
