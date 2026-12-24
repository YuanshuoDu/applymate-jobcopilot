import { randomUUID } from "node:crypto";
import { withCloakContext } from "../cloak/pool.js";
import { getPool } from "../db/apply-results.js";
import { detectCaptcha } from "../cloak/captcha.js";
import { applicationTaskStillActive } from "../db/application-task-state.js";
import { evaluateUnattendedApplyControl } from "./unattended-apply-control.js";
import { isApplicationSubmissionStopped } from "../runtime/interrupt/application-submission-probe.js";
import { isValidSubmissionIntent, matchesSubmissionRequest, type SubmissionRequestIntent } from "../flows/submission-intent.js";
import { prepareReviewedGreenhouseSubmitForm, runGreenhouseFlow, type ReviewedGreenhouseSubmitField } from "../flows/greenhouse-flow.js";
import { readReviewedApplicationSubmitSelection } from "../db/reviewed-application-submit-material.js";
import type { FlowType } from "../flows/index.js";
import type { ApplyTask, HarnessResult } from "../harness/agent-harness.js";
import type { Page } from "playwright-core";
import type { ApplyJobRunContext } from "./apply-job-runner.js";
import { SUBMISSION_START_OBSERVATION_TIMEOUT_MS } from "./apply-job-finalization.js";
import { createApplicationSubmissionRouteHandler, waitForSubmissionAcknowledgement, type ReviewedSubmissionRelease, type ReviewedSubmissionRoutePhaseObserver, type SubmissionRequestProtection } from "./application-submission-route-gate.js";
import { isReviewedSubmissionReceipt, runApplyBrowserStrategy, runApplySubmitStrategy, type ReviewedBrowserSubmission, type ReviewedSubmissionReceipt } from "./apply-browser-strategy.js";
import { persistApplyJobOutcome } from "./apply-job-outcomes.js";
import { matchesReviewedGreenhouseSubmitRequest } from "./reviewed-greenhouse-submit-request.js";
export type ProtectReviewedSubmitTransport = (page: Page, intent: SubmissionRequestIntent, attemptToken: string) =>
  Promise<Readonly<{ release: ReviewedSubmissionRelease; observeReceipt(signal: AbortSignal): Promise<ReviewedSubmissionReceipt>; observeRoutePhase?: ReviewedSubmissionRoutePhaseObserver }> | null>;

export async function runApplyBrowserSession(
  context: ApplyJobRunContext, protectReviewedTransport?: ProtectReviewedSubmitTransport,
): Promise<void> {
  const { payload, state } = context;
  const { applicationTaskId, operation, userId, jobId, resumePath, coverLetterPath, dryRun } = payload;
  const taskContext = context.taskContext!;
  await withCloakContext(userId, async (page) => {
    state.activePageCloseRef.current = async () => { await page.close(); };
    const submissionBrowserContext = page.context();
    state.activeSubmissionContextClose = async () => { await submissionBrowserContext.close(); };
    if (state.stopController.signal.aborted || state.turnStopped) {
      await context.lifecycle!.closeActivePage();
      if (state.submissionClaimed) throw new Error("Agent turn was stopped before the application submission request started.");
      return;
    }
    if (!await applicationTaskStillActive(
      getPool(),
      applicationTaskId, userId, jobId, operation === "submit" ? "submit" : "fill", context.submissionIdentity ?? undefined,
    )) {
      if (state.approvedTurnScope && await isApplicationSubmissionStopped(
        getPool(), state.approvedTurnScope,
      )) {
        await context.lifecycle!.interruptStoppedTurn();
        if (state.submissionClaimed) throw new Error("Agent turn was stopped before the application submission request started.");
      }
      return;
    }

    state.browserAttemptStarted = true;
    console.log("[apply-worker] Navigating to " + taskContext.applyUrl + " (user=" + userId + ", job=" + jobId + ", dryRun=" + (dryRun ?? false) + ")");
    await page.goto(taskContext.applyUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    if (!isAllowedAtsDestination(page.url(), state.flow, taskContext.applyUrl)) {
      throw new Error("Application page redirected outside the approved ATS origin.");
    }

    const challengeAllowsAction = async (): Promise<boolean> => {
      try {
        if (await detectCaptcha(page)) {
          state.challengeBoundary = "captcha";
          return false;
        }
        return true;
      } catch (error: unknown) {
        state.challengeBoundary = "detection_error";
        console.warn("[apply-worker] Challenge detection failed; requesting user takeover.", error);
        return false;
      }
    };
    const submissionInterrupted = () =>
      state.queueCatchStarted || state.stopController.signal.aborted || state.turnStopped || state.submissionFenceUnavailable;
    const canSubmit = async (): Promise<boolean> => {
      if (submissionInterrupted() || !await challengeAllowsAction() || await context.isQueuePaused()) return false;
      if (!await applicationTaskStillActive(getPool(), applicationTaskId, userId, jobId, "submit", context.submissionIdentity ?? undefined)) {
        if (state.approvedTurnScope) {
          try {
            if (await isApplicationSubmissionStopped(getPool(), state.approvedTurnScope)) await context.lifecycle!.interruptStoppedTurn();
            else state.submissionTaskInactive = true;
          } catch { state.submissionFenceUnavailable = true; }
        }
        return false;
      }
      if (!isAllowedAtsDestination(page.url(), state.flow, taskContext.applyUrl)) return false;
      return (await evaluateUnattendedApplyControl(getPool(), taskContext.applyUrl, userId)).allowed && !submissionInterrupted();
    };
    const canArm = () => !state.armedSubmissionIntent && !state.submissionCandidateSeen && !state.submissionRequestStarted;
    const installRoute = async (intent: SubmissionRequestIntent, protection: SubmissionRequestProtection): Promise<boolean> => {
      if (!canArm() || state.submissionRouteState.cleanup || submissionInterrupted()) return false;
      try {
        if (await page.evaluate(() => Boolean(navigator.serviceWorker?.controller))) {
          state.submissionFenceUnavailable = true;
          return false;
        }
        const submissionContext = page.context();
        const routeMatcher = (): boolean => true;
        const routeHandler = createApplicationSubmissionRouteHandler(
          context, page, intent, page.mainFrame(), new Set(submissionContext.pages()), protection,
        );
        await submissionContext.route(routeMatcher, routeHandler);
        state.submissionRouteState.cleanup = async () => { await submissionContext.unroute(routeMatcher, routeHandler); };
        return !submissionInterrupted();
      } catch {
        state.submissionFenceUnavailable = true;
        console.warn("[apply-worker] Could not install exact submission request gate.");
        return false;
      }
    };
    const arm = (intent: SubmissionRequestIntent): boolean => {
      if (!canArm() || !state.submissionRouteState.cleanup || submissionInterrupted()) return false;
      state.armedSubmissionIntent = intent;
      state.submissionFenceTimer = setTimeout(() => {
        if (!state.armedSubmissionIntent || state.submissionCandidateSeen || state.submissionRequestStarted) return;
        state.submissionFenceUnavailable = true;
        if (!state.stopController.signal.aborted) {
          state.stopController.abort(new Error("The approved submission request did not start after the final approval gate."));
        }
        void context.lifecycle!.closeActivePage();
      }, SUBMISSION_START_OBSERVATION_TIMEOUT_MS);
      state.submissionFenceTimer.unref?.();
      return true;
    };
    const applyTask: ApplyTask = {
      jobId,
      applyUrl: taskContext.applyUrl,
      persona: { ...taskContext.persona, coverLetter: taskContext.coverLetterText ?? "" },
      jobTitle: taskContext.jobTitle,
      jobCompany: taskContext.jobCompany,
      jobKeywords: taskContext.jobKeywords,
      resumePath: taskContext.resumeTempPath ?? resumePath,
      coverLetterPath,
      dryRun: dryRun ?? false,
      allowSubmit: operation === "submit",
      confirmedAnswers: taskContext.confirmedAnswers,
      ...(operation === "submit" ? {
        beforeSubmit: async (intent?: SubmissionRequestIntent): Promise<boolean> => {
          if (!isValidSubmissionIntent(intent) || !await canSubmit()) return false;
          if (!state.approvedTurnScope) return true;
          const armed = await installRoute(intent, { kind: "ordinary" }) && arm(intent);
          if (!armed && (state.stopController.signal.aborted || state.turnStopped)) await context.lifecycle!.closeActivePage();
          return armed;
        },
      } : {}),
    };
    const runBrowserFlow = (typedSubmitGuard?: (intent?: SubmissionRequestIntent) => Promise<boolean>) =>
      runApplyBrowserStrategy(context, page, applyTask, challengeAllowsAction, typedSubmitGuard);
    const reviewedSelection = operation === "submit" ? await readReviewedSubmissionRequirement(context) : "absent";
    let reviewedBrowser: ReviewedBrowserSubmission | undefined;
    if (reviewedSelection === "selected" && protectReviewedTransport && state.approvedTurnScope && state.flow === "greenhouse" && !dryRun) {
      const prepared = await prepareProtectedReviewedForm(page, protectReviewedTransport, randomUUID());
      if (prepared && await canSubmit()) {
        const { form } = prepared;
        reviewedBrowser = { attemptToken: prepared.attemptToken, release: prepared.release,
          async run({ reviewedCoverLetter, approvedApplyUrl, signal, beforeSubmit }, release) {
            const unavailable: HarnessResult = { status: "manual", durationMs: 0, error: "Reviewed submission is unavailable.", log: [] }; const uncertain = { status: "uncertain", attemptToken: prepared.attemptToken } as const;
            if (approvedApplyUrl.trim() !== taskContext.applyUrl || signal.aborted || !await canSubmit()) return { result: unavailable, receipt: uncertain };
            let receiptPromise: Promise<ReviewedSubmissionReceipt> | null = null;
            const startReceiptObservation = () => {
              if (receiptPromise) return;
              receiptPromise = waitForSubmissionAcknowledgement(observerSignal => prepared.observeReceipt(observerSignal), signal)
                .then(value => isReviewedSubmissionReceipt(value, prepared.attemptToken) ? value : uncertain).catch(() => uncertain);
            };
            const guards = prepareReviewedRequestProtection(reviewedCoverLetter, release, prepared.attemptToken, startReceiptObservation);
            const stillOriginal = (intent: SubmissionRequestIntent) => matchesSubmissionRequest(form.intent, {
              url: () => intent.url, method: () => intent.method,
            });
            const result = await runGreenhouseFlow(page, applyTask, {
              form, content: reviewedCoverLetter, signal,
              beforeWrite: async intent => stillOriginal(intent) && await canSubmit()
                && await installRoute(intent, guards.protection),
              beforeSubmit: async (intent, field) => stillOriginal(intent) && await beforeSubmit(intent) && await canSubmit()
                && guards.bind(field) && arm(intent),
            });
            return { result, receipt: receiptPromise ? await receiptPromise : uncertain };
          },
        };
      }
    }
    const harnessResult = await runApplySubmitStrategy(context, page, runBrowserFlow, reviewedBrowser, reviewedSelection !== "absent");
    if (state.queueCatchStarted || state.submissionSuperseded) return;
    await persistApplyJobOutcome(context, page, harnessResult);
  });
}

async function readReviewedSubmissionRequirement(context: ApplyJobRunContext): Promise<"absent" | "selected" | "required"> {
  const identity = context.submissionIdentity; if (!identity) return "required";
  try {
    const client = await getPool().connect();
    try {
      await client.query("BEGIN READ ONLY"); await client.query("SELECT set_config($1, $2, true)", ["app.user_id", identity.userId]);
      const selection = await readReviewedApplicationSubmitSelection(client, identity);
      return selection.kind === "absent" ? "absent" : selection.kind === "selected" ? "selected" : "required";
    } finally { try { await client.query("ROLLBACK"); } catch {} client.release(); }
  } catch { return "required"; }
}

async function prepareProtectedReviewedForm(page: Page, protect: ProtectReviewedSubmitTransport, attemptToken: string) {
  try {
    const form = await prepareReviewedGreenhouseSubmitForm(page);
    if (!form || new URL(form.intent.url).origin !== new URL(page.url()).origin || await page.evaluate(() => Boolean(navigator.serviceWorker?.controller))) return null;
    const transport = await protect(page, form.intent, attemptToken);
    if (typeof transport?.release !== "function" || typeof transport.observeReceipt !== "function") return null;
    let released = false;
    const release: ReviewedSubmissionRelease = Object.assign(async (request: Parameters<ReviewedSubmissionRelease>[0], signal: Parameters<ReviewedSubmissionRelease>[1]): ReturnType<ReviewedSubmissionRelease> => {
      if (released) return { status: "uncertain", attemptToken };
      released = true;
      return transport.release(request, signal);
    }, { observeRoutePhase: transport.observeRoutePhase });
    return { form, attemptToken, release, observeReceipt: transport.observeReceipt.bind(transport) };
  } catch { return null; }
}

export function prepareReviewedRequestProtection(text: string, release: ReviewedSubmissionRelease, attemptToken: string, afterFenceCommitted: () => void): {
  protection: SubmissionRequestProtection; bind(field: ReviewedGreenhouseSubmitField): boolean;
} {
  let bound: ReviewedGreenhouseSubmitField | null = null;
  return {
    bind(field) { if (bound) return false; bound = { ...field }; return true; },
    protection: { kind: "reviewed-required", release, attemptToken, afterFenceCommitted, verify: async request => {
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
      return matchesReviewedGreenhouseSubmitRequest({ method: request.method(), contentType, contentEncoding: headers.get("content-encoding"), contentLength: headers.get("content-length"), body: request.postDataBuffer() }, { fieldName: bound.fieldName, text });
    } },
  };
}

export function isAllowedAtsDestination(rawUrl: string, flow: FlowType | null, approvedUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    if (flow === "greenhouse") return host === "boards.greenhouse.io" || host.endsWith(".greenhouse.io");
    if (flow === "lever") return host === "jobs.lever.co" || host === "jobs.eu.lever.co" || host === "app.lever.co";
    if (flow === "workday") return host.endsWith(".myworkdayjobs.com");
    if (flow === "smartrecruiters") return host === "jobs.smartrecruiters.com" || host === "careers.smartrecruiters.com";
    if (flow === "personio") return host.endsWith(".jobs.personio.com");
    if (flow !== null) return false;
    return url.origin === new URL(approvedUrl).origin;
  } catch {
    return false;
  }
}
