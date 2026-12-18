import { randomUUID } from "node:crypto";
import { withCloakContext } from "../cloak/pool.js";
import { getPool } from "../db/apply-results.js";
import { detectCaptcha } from "../cloak/captcha.js";
import { applicationTaskStillActive } from "../db/application-task-state.js";
import { evaluateUnattendedApplyControl } from "./unattended-apply-control.js";
import { isApplicationSubmissionStopped } from "../runtime/interrupt/application-submission-probe.js";
import { isValidSubmissionIntent, type SubmissionRequestIntent } from "../flows/submission-intent.js";
import type { FlowType } from "../flows/index.js";
import type { ApplyTask } from "../harness/agent-harness.js";
import type { Page } from "playwright-core";
import type { ApplyJobRunContext } from "./apply-job-runner.js";
import { SUBMISSION_START_OBSERVATION_TIMEOUT_MS } from "./apply-job-finalization.js";
import { createApplicationSubmissionRouteHandler, type ReviewedSubmissionRelease, type SubmissionRequestProtection } from "./application-submission-route-gate.js";
import { runApplyBrowserStrategy, runApplySubmitStrategy, runCompletedFillSubmitStrategy, type ReviewedBrowserSubmission, type ReviewedSubmissionReceipt } from "./apply-browser-strategy.js";
import { persistApplyJobOutcome } from "./apply-job-outcomes.js";
import {
  prepareCompletedFillReviewedBrowser, readProtectedReviewedForm, readReviewedSubmissionRequirement,
  UNVERIFIED_COMPLETED_FILL_BROWSER, validateCompletedFillBrowserOptions, type CompletedFillBrowserOptions, type CompletedFillBrowserResult,
} from "./application-completed-fill-browser.js";
import type { ActiveReviewedRoutePhaseObserver } from "./application-submission-route-candidate.js";
import { createActiveReviewedBrowserSubmission, createActiveReviewedRouteCleanup } from "./application-active-reviewed-route-completion.js";
export { prepareReviewedRequestProtection } from "./application-active-reviewed-route-completion.js";
export type ProtectReviewedSubmitTransport = (page: Page, intent: SubmissionRequestIntent, attemptToken: string) =>
  Promise<Readonly<{ release: ReviewedSubmissionRelease; observeReceipt(signal: AbortSignal): Promise<ReviewedSubmissionReceipt>; observePhase?: ActiveReviewedRoutePhaseObserver }> | null>;

export async function runApplyBrowserSession(context: ApplyJobRunContext, protectReviewedTransport?: ProtectReviewedSubmitTransport): Promise<void> {
  await runBrowserSession(context, protectReviewedTransport);
}
export async function runCompletedFillBrowserSession(context: ApplyJobRunContext, options: CompletedFillBrowserOptions): Promise<CompletedFillBrowserResult> {
  try {
    const staged = validateCompletedFillBrowserOptions(context, options);
    if (!staged || !context.completedFillLedger || !context.completedFillPool || !isAllowedAtsDestination(context.payload.applyUrl, "greenhouse", context.payload.applyUrl)
      || await context.isQueuePaused() || await readReviewedSubmissionRequirement(context, true) !== "selected"
      || !(await evaluateUnattendedApplyControl(context.completedFillPool, context.taskContext!.applyUrl, staged.scope.userId)).allowed) {
      return UNVERIFIED_COMPLETED_FILL_BROWSER;
    }
    return await runBrowserSession(context, undefined, staged) ?? UNVERIFIED_COMPLETED_FILL_BROWSER;
  } catch { return UNVERIFIED_COMPLETED_FILL_BROWSER; }
}
async function runBrowserSession(
  context: ApplyJobRunContext, protectReviewedTransport?: ProtectReviewedSubmitTransport, staged?: CompletedFillBrowserOptions,
): Promise<CompletedFillBrowserResult | void> {
  const { payload, state } = context, pool = staged ? context.completedFillPool! : getPool();
  const { applicationTaskId, operation, userId, jobId, resumePath, coverLetterPath, dryRun } = payload;
  const taskContext = context.taskContext!;
  return withCloakContext(userId, async (page) => {
    state.activePageCloseRef.current = async () => { await page.close(); };
    const submissionBrowserContext = page.context();
    state.activeSubmissionContextClose = async () => { await submissionBrowserContext.close(); };
    if (state.stopController.signal.aborted || state.turnStopped) {
      if (staged) return UNVERIFIED_COMPLETED_FILL_BROWSER;
      await context.lifecycle!.closeActivePage();
      if (state.submissionClaimed) throw new Error("Agent turn was stopped before the application submission request started.");
      return;
    }
    if (!await applicationTaskStillActive(
      pool,
      applicationTaskId, userId, jobId, operation === "submit" ? "submit" : "fill", context.submissionIdentity ?? undefined,
    )) {
      if (staged) return UNVERIFIED_COMPLETED_FILL_BROWSER;
      if (state.approvedTurnScope && await isApplicationSubmissionStopped(
        pool, state.approvedTurnScope,
      )) {
        await context.lifecycle!.interruptStoppedTurn();
        if (state.submissionClaimed) throw new Error("Agent turn was stopped before the application submission request started.");
      }
      return;
    }

    if (staged && (state.stopController.signal.aborted || !taskContext.resumeTempPath)) return UNVERIFIED_COMPLETED_FILL_BROWSER;
    state.browserAttemptStarted = true;
    if (!staged) console.log("[apply-worker] Navigating to " + taskContext.applyUrl + " (user=" + userId + ", job=" + jobId + ", dryRun=" + (dryRun ?? false) + ")");
    await page.goto(taskContext.applyUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    if (staged && page.url() !== taskContext.applyUrl) return UNVERIFIED_COMPLETED_FILL_BROWSER;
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
        if (!staged) console.warn("[apply-worker] Challenge detection failed; requesting user takeover.", error);
        return false;
      }
    };
    const submissionInterrupted = () =>
      state.queueCatchStarted || state.stopController.signal.aborted || state.turnStopped || state.submissionFenceUnavailable;
    const canSubmit = async (): Promise<boolean> => {
      if (submissionInterrupted() || !await challengeAllowsAction() || await context.isQueuePaused()) return false;
      if (!await applicationTaskStillActive(pool, applicationTaskId, userId, jobId, "submit", context.submissionIdentity ?? undefined)) {
        if (staged) state.submissionTaskInactive = true;
        else if (state.approvedTurnScope) {
          try {
            if (await isApplicationSubmissionStopped(pool, state.approvedTurnScope)) await context.lifecycle!.interruptStoppedTurn();
            else state.submissionTaskInactive = true;
          } catch { state.submissionFenceUnavailable = true; }
        }
        return false;
      }
      if ((staged && page.url() !== taskContext.applyUrl) || !isAllowedAtsDestination(page.url(), state.flow, taskContext.applyUrl)) return false;
      return (await evaluateUnattendedApplyControl(pool, taskContext.applyUrl, userId)).allowed && !submissionInterrupted();
    };
    const canArm = () => !state.armedSubmissionIntent && !state.submissionCandidateSeen && !state.submissionRequestStarted;
    const installRoute = async (intent: SubmissionRequestIntent, protection: SubmissionRequestProtection): Promise<boolean> => {
      if (!canArm() || state.submissionRouteState.cleanup || submissionInterrupted()) return false;
      let routeCleanup: ReturnType<typeof createActiveReviewedRouteCleanup> | null = null;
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
        const unroute = async () => { await submissionContext.unroute(routeMatcher, routeHandler); };
        routeCleanup = protection.kind === "reviewed-required"
          ? createActiveReviewedRouteCleanup(page, () => state.submissionContextCloseConfirmed === true, unroute) : null;
        if (routeCleanup) state.submissionRouteState.cleanup = routeCleanup.cleanup;
        await submissionContext.route(routeMatcher, routeHandler);
        if (routeCleanup) routeCleanup.installationSettled();
        else state.submissionRouteState.cleanup = unroute;
        return !submissionInterrupted();
      } catch {
        routeCleanup?.installationSettled();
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
        if (staged) void page.close().catch(() => undefined);
        else void context.lifecycle!.closeActivePage();
      }, SUBMISSION_START_OBSERVATION_TIMEOUT_MS);
      state.submissionFenceTimer.unref?.();
      return true;
    };
    const applyTask: ApplyTask = {
      jobId,
      applyUrl: taskContext.applyUrl,
      persona: { ...taskContext.persona, coverLetter: staged ? "" : (taskContext.coverLetterText ?? "") },
      jobTitle: taskContext.jobTitle,
      jobCompany: taskContext.jobCompany,
      jobKeywords: taskContext.jobKeywords,
      resumePath: staged ? taskContext.resumeTempPath! : taskContext.resumeTempPath ?? resumePath,
      coverLetterPath: staged ? undefined : coverLetterPath,
      dryRun: dryRun ?? false,
      allowSubmit: operation === "submit",
      confirmedAnswers: taskContext.confirmedAnswers,
      ...(operation === "submit" && !staged ? {
        beforeSubmit: async (intent?: SubmissionRequestIntent): Promise<boolean> => {
          if (!isValidSubmissionIntent(intent) || !await canSubmit()) return false;
          if (!state.approvedTurnScope) return true;
          const armed = await installRoute(intent, { kind: "ordinary" }) && arm(intent);
          if (!armed && (state.stopController.signal.aborted || state.turnStopped)) await context.lifecycle!.closeActivePage();
          return armed;
        },
      } : {}),
    };
    if (staged) {
      const prepared = await prepareCompletedFillReviewedBrowser(context, page, applyTask, staged, { canSubmit, installRoute, arm });
      return prepared ? runCompletedFillSubmitStrategy(context, staged, prepared) : UNVERIFIED_COMPLETED_FILL_BROWSER;
    }
    const runBrowserFlow = (typedSubmitGuard?: (intent?: SubmissionRequestIntent) => Promise<boolean>) =>
      runApplyBrowserStrategy(context, page, applyTask, challengeAllowsAction, typedSubmitGuard);
    const reviewedSelection = operation === "submit" ? await readReviewedSubmissionRequirement(context) : "absent";
    let reviewedBrowser: ReviewedBrowserSubmission | undefined;
    if (reviewedSelection === "selected" && protectReviewedTransport && state.approvedTurnScope && state.flow === "greenhouse" && !dryRun) {
      const prepared = await prepareProtectedReviewedForm(page, protectReviewedTransport, randomUUID());
      if (prepared && await canSubmit()) {
        reviewedBrowser = createActiveReviewedBrowserSubmission(prepared, {
          page, task: applyTask, state, canSubmit, installRoute, arm,
        });
      }
    }
    const harnessResult = await runApplySubmitStrategy(context, page, runBrowserFlow, reviewedBrowser, reviewedSelection !== "absent");
    if (state.queueCatchStarted || state.submissionSuperseded) return;
    await persistApplyJobOutcome(context, page, harnessResult);
  });
}

async function prepareProtectedReviewedForm(page: Page, protect: ProtectReviewedSubmitTransport, attemptToken: string) {
  try {
    const form = await readProtectedReviewedForm(page);
    if (!form) return null;
    const transport = await protect(page, form.intent, attemptToken);
    if (typeof transport?.release !== "function" || typeof transport.observeReceipt !== "function") return null;
    let released = false;
    const release: ReviewedSubmissionRelease = async (request, signal) => {
      if (released) return { status: "uncertain", attemptToken };
      released = true;
      return transport.release(request, signal);
    };
    return { form, attemptToken, release, observeReceipt: transport.observeReceipt.bind(transport), observePhase: transport.observePhase };
  } catch { return null; }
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
