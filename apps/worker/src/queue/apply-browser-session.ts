import { randomUUID } from "node:crypto";
import { withCloakContext } from "../cloak/pool.js";
import { getPool } from "../db/apply-results.js";
import { detectCaptcha } from "../cloak/captcha.js";
import { applicationTaskStillActive } from "../db/application-task-state.js";
import { evaluateUnattendedApplyControl } from "./unattended-apply-control.js";
import { isApplicationSubmissionStopped } from "../runtime/interrupt/application-submission-probe.js";
import { isValidSubmissionIntent, matchesSubmissionRequest, type SubmissionRequestIntent } from "../flows/submission-intent.js";
import { prepareReviewedGreenhouseSubmitForm, runGreenhouseFlow } from "../flows/greenhouse-flow.js";
import { readReviewedApplicationSubmitSelection } from "../db/reviewed-application-submit-material.js";
import type { ApplyTask, HarnessResult } from "../harness/agent-harness.js";
import type { Page, Route } from "playwright-core";
import type { ApplyJobRunContext } from "./apply-job-runner.js";
import { SUBMISSION_START_OBSERVATION_TIMEOUT_MS } from "./apply-job-finalization.js";
import { createApplicationSubmissionRouteHandler, waitForSubmissionAcknowledgement, type ReviewedSubmissionRelease, type ReviewedSubmissionRoutePhaseObserver, type SubmissionRequestProtection } from "./application-submission-route-gate.js";
import { isReviewedSubmissionReceipt, runApplyBrowserStrategy, runApplySubmitStrategy, type ReviewedBrowserSubmission, type ReviewedSubmissionReceipt } from "./apply-browser-strategy.js";
import { persistApplyJobOutcome } from "./apply-job-outcomes.js";
import { isAllowedAtsDestination, prepareReviewedRequestProtection } from "./application-submission-route-protocol.js";
import { createApplicationSubmissionRouteHandoff, type ApplicationSubmissionRouteHandoff } from "./application-submission-route-handoff.js";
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
    let activeReviewedRouteHandoff: ApplicationSubmissionRouteHandoff | null = null;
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
        const trackedRouteHandler = async (route: Route): Promise<void> => {
          const previousWork = state.submissionRouteState.work;
          const handling = routeHandler(route);
          const currentWork = state.submissionRouteState.work;
          if (protection.kind === "reviewed-required" && activeReviewedRouteHandoff && currentWork && currentWork !== previousWork) {
            activeReviewedRouteHandoff.observe(currentWork);
          }
          await handling;
        };
        await submissionContext.route(routeMatcher, trackedRouteHandler);
        state.submissionRouteState.cleanup = async () => { await submissionContext.unroute(routeMatcher, trackedRouteHandler); };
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
            const unavailable: HarnessResult = { status: "manual", durationMs: 0, error: "Reviewed submission is unavailable.", log: [] }; const uncertain: ReviewedSubmissionReceipt = { status: "uncertain", attemptToken: prepared.attemptToken };
            if (approvedApplyUrl.trim() !== taskContext.applyUrl || signal.aborted || !await canSubmit()) return { result: unavailable, receipt: uncertain };
            const routeHandoff = createApplicationSubmissionRouteHandoff();
            activeReviewedRouteHandoff = routeHandoff;
            let reviewedAttemptArmed = false;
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
            let result: HarnessResult | null = null;
            let flowFailed = false;
            let flowError: unknown;
            try {
              result = await runGreenhouseFlow(page, applyTask, {
                form, content: reviewedCoverLetter, signal,
                beforeWrite: async intent => stillOriginal(intent) && await canSubmit()
                  && await installRoute(intent, guards.protection),
                beforeSubmit: async (intent, field) => {
                  if (!stillOriginal(intent) || !await beforeSubmit(intent) || !await canSubmit() || !guards.bind(field)) return false;
                  const armed = arm(intent);
                  if (armed) reviewedAttemptArmed = true;
                  return armed;
                },
              });
            } catch (error: unknown) {
              flowFailed = true;
              flowError = error;
            }
            let routeOutcome: Awaited<ReturnType<ApplicationSubmissionRouteHandoff["wait"]>> = "aborted_before_route_work";
            try { if (reviewedAttemptArmed) routeOutcome = await routeHandoff.wait(signal); }
            finally { if (activeReviewedRouteHandoff === routeHandoff) activeReviewedRouteHandoff = null; }
            const receipt: ReviewedSubmissionReceipt = routeOutcome === "route_work_settled" && receiptPromise ? await receiptPromise : uncertain;
            if (flowFailed && receipt.status !== "received") throw flowError;
            return { result: flowFailed ? unavailable : result ?? unavailable, receipt };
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
