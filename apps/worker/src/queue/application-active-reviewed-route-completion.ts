import type { Page } from "playwright-core";
import { runGreenhouseFlow, type ReviewedGreenhouseSubmitField, type ReviewedGreenhouseSubmitForm } from "../flows/greenhouse-flow.js";
import { matchesSubmissionRequest, type SubmissionRequestIntent } from "../flows/submission-intent.js";
import type { ApplyTask, HarnessResult } from "../harness/agent-harness.js";
import type { ReviewedGreenhouseResumeBinding, ReviewedGreenhouseResumeFile } from "../flows/reviewed-greenhouse-resume.js";
import { waitForSubmissionAcknowledgement, type ReviewedSubmissionRelease, type SubmissionRequestProtection } from "./application-submission-route-gate.js";
import { isReviewedSubmissionReceipt, type ReviewedBrowserSubmission, type ReviewedSubmissionReceipt } from "./apply-browser-strategy.js";
import type { ApplyJobRunState } from "./apply-job-runner.js";
import { matchesReviewedGreenhouseSubmitRequest, type ReviewedGreenhouseSubmitAttachment } from "./reviewed-greenhouse-submit-request.js";

type ReviewedTransport = Readonly<{
  form: ReviewedGreenhouseSubmitForm;
  resume: ReviewedGreenhouseResumeFile;
  attemptToken: string;
  release: ReviewedSubmissionRelease;
  observeReceipt(signal: AbortSignal): Promise<ReviewedSubmissionReceipt>;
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
      let finishCandidateWait!: () => void;
      const candidateRegistered = new Promise<void>(resolve => { finishCandidateWait = resolve; });
      const guards = prepareReviewedRequestProtection(
        input.reviewedCoverLetter, releaseIfCurrent, attemptToken, startReceiptObservation, finishCandidateWait,
      );
      const stillOriginal = (intent: SubmissionRequestIntent) => matchesSubmissionRequest(form.intent, {
        url: () => intent.url, method: () => intent.method,
      });
      let armedForClick = false;
      const closeAdmission = () => {
        if (!armedForClick) return;
        armedForClick = false;
        state.armedSubmissionIntent = null;
        if (state.submissionFenceTimer) clearTimeout(state.submissionFenceTimer);
        state.submissionFenceTimer = null;
        finishCandidateWait();
      };
      signal.addEventListener("abort", closeAdmission, { once: true });
      let resumeBinding: ReviewedGreenhouseResumeBinding | null = null;
      let result: HarnessResult;
      try {
        result = await runGreenhouseFlow(page, { ...task, resumePath: "db:reviewed" }, {
          form, content: input.reviewedCoverLetter, signal,
          beforeWrite: async intent => {
            if (!stillOriginal(intent) || !await canSubmit() || signal.aborted
              || !await installRoute(intent, guards.protection) || signal.aborted || !await canSubmit()) return false;
            resumeBinding = await form.stageResume(prepared.resume);
            return !!resumeBinding && !signal.aborted && await canSubmit() && await form.resumeIsCurrent(resumeBinding);
          },
          beforeSubmit: async (intent, field) => {
            if (!stillOriginal(intent) || field.encoding !== "multipart/form-data" || !resumeBinding
              || !await form.resumeIsCurrent(resumeBinding) || !await input.beforeSubmit(intent) || !await canSubmit()
              || signal.aborted || !await form.resumeIsCurrent(resumeBinding)) return false;
            const attachment: ReviewedGreenhouseSubmitAttachment = {
              fieldName: resumeBinding.fieldName, filename: prepared.resume.filename,
              mimeType: prepared.resume.mimeType, bytes: prepared.resume.buffer,
            };
            return guards.bind(field, attachment);
          },
          beforeNativeClick: intent => {
            if (signal.aborted || !stillOriginal(intent) || !arm(intent)) return false;
            armedForClick = true;
            return true;
          },
        });
      } finally {
        // The existing arm timer aborts this wait if the exact route never arrives.
        if (armedForClick) await candidateRegistered;
        closeAdmission();
        signal.removeEventListener("abort", closeAdmission);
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

type BoundReviewedSubmit = ReviewedGreenhouseSubmitField & Readonly<{
  attachment?: ReviewedGreenhouseSubmitAttachment;
}>;

export function prepareReviewedRequestProtection(text: string, release: ReviewedSubmissionRelease, attemptToken: string, afterFenceCommitted: () => void, afterCandidateRegistered?: () => void): {
  protection: SubmissionRequestProtection; bind(field: ReviewedGreenhouseSubmitField, attachment?: ReviewedGreenhouseSubmitAttachment): boolean;
} {
  let bound: BoundReviewedSubmit | null = null;
  return {
    bind(field, attachment) { if (bound) return false; bound = { ...field, ...(attachment ? { attachment } : {}) }; return true; },
    protection: { kind: "reviewed-required", release, attemptToken, afterFenceCommitted, afterCandidateRegistered, verify: async request => {
      if (!bound) return false;
      const headers = new Map<string, string>();
      for (const { name, value } of await request.headersArray()) {
        const key = name.toLowerCase();
        if (key !== "content-type" && key !== "content-encoding" && key !== "content-length") continue;
        if (headers.has(key)) return false;
        headers.set(key, value);
      }
      const contentType = headers.get("content-type");
      if (contentType?.split(";", 1)[0]?.trim().toLowerCase() !== bound.encoding) return false;
      return matchesReviewedGreenhouseSubmitRequest({ method: request.method(), contentType, contentEncoding: headers.get("content-encoding"), contentLength: headers.get("content-length"), body: request.postDataBuffer() }, { fieldName: bound.fieldName, text, ...(bound.attachment ? { attachment: bound.attachment } : {}) });
    } },
  };
}
