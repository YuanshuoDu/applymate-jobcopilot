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
import { createApplicationSubmissionRouteHandler, type ApplicationSubmissionRequestProtection } from "./application-submission-route-gate.js";
import { runApplyBrowserStrategy, runApplySubmitStrategy } from "./apply-browser-strategy.js";
import { persistApplyJobOutcome } from "./apply-job-outcomes.js";
import { isCurrentCompletedFillBrowser, runCompletedFillBrowserStrategy, UNVERIFIED_COMPLETED_FILL_BROWSER, validateCompletedFillBrowserOptions,
  type CompletedFillBrowserOptions, type CompletedFillBrowserResult } from "./application-completed-fill-browser.js";

export async function runApplyBrowserSession(context: ApplyJobRunContext): Promise<void> {
  await runBrowserSession(context);
}
export async function runCompletedFillBrowserSession(context: ApplyJobRunContext, options: CompletedFillBrowserOptions): Promise<CompletedFillBrowserResult> {
  const staged = validateCompletedFillBrowserOptions(context, options);
  if (!staged || !isAllowedAtsDestination(context.payload.applyUrl, "greenhouse", context.payload.applyUrl)) return UNVERIFIED_COMPLETED_FILL_BROWSER;
  try {
    if (await context.isQueuePaused() || !(await evaluateUnattendedApplyControl(context.completedFillPool ?? getPool(), context.taskContext!.applyUrl, staged.scope.userId)).allowed
      || !isCurrentCompletedFillBrowser(context, staged)) return UNVERIFIED_COMPLETED_FILL_BROWSER;
    return await runBrowserSession(context, staged) ?? UNVERIFIED_COMPLETED_FILL_BROWSER;
  } catch { return UNVERIFIED_COMPLETED_FILL_BROWSER; }
}
async function runBrowserSession(context: ApplyJobRunContext, staged?: CompletedFillBrowserOptions): Promise<void | CompletedFillBrowserResult> {
  const { payload, state } = context;
  const { applicationTaskId, operation, userId, jobId, applyUrl, resumePath, coverLetterPath, dryRun } = payload;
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
      context.completedFillPool ?? getPool(),
      applicationTaskId, userId, jobId, operation === "submit" ? "submit" : "fill", context.submissionIdentity ?? undefined,
    )) {
      if (staged) return UNVERIFIED_COMPLETED_FILL_BROWSER;
      if (state.approvedTurnScope && await isApplicationSubmissionStopped(
        context.completedFillPool ?? getPool(), state.approvedTurnScope,
      )) {
        await context.lifecycle!.interruptStoppedTurn();
        if (state.submissionClaimed) throw new Error("Agent turn was stopped before the application submission request started.");
      }
      return;
    }

    if (staged && !isCurrentCompletedFillBrowser(context, staged)) return UNVERIFIED_COMPLETED_FILL_BROWSER;
    state.browserAttemptStarted = true;
    if (!staged) console.log("[apply-worker] Navigating to " + taskContext.applyUrl + " (user=" + userId + ", job=" + jobId + ", dryRun=" + (dryRun ?? false) + ")");
    await page.goto(taskContext.applyUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    if ((staged && page.url() !== taskContext.applyUrl) || !isAllowedAtsDestination(page.url(), state.flow, taskContext.applyUrl)) {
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
    const authorizeAndArmSubmission = async (
      intent?: SubmissionRequestIntent,
      protection: ApplicationSubmissionRequestProtection = { kind: "ordinary" },
      current: () => boolean = () => true,
    ): Promise<boolean> => {
      if (state.queueCatchStarted || state.stopController.signal.aborted || state.turnStopped || state.submissionFenceUnavailable
        || !isValidSubmissionIntent(intent)) return false;
      const requestIntent = intent;
      if (!await challengeAllowsAction()) return false;
      if (await context.isQueuePaused()) return false;
      if (!await applicationTaskStillActive(
        context.completedFillPool ?? getPool(), applicationTaskId, userId, jobId, "submit", context.submissionIdentity ?? undefined,
      )) {
        if (staged) { state.submissionTaskInactive = true; return false; }
        if (state.approvedTurnScope) {
          try {
            if (await isApplicationSubmissionStopped(context.completedFillPool ?? getPool(), state.approvedTurnScope)) await context.lifecycle!.interruptStoppedTurn();
            else state.submissionTaskInactive = true;
          } catch { state.submissionFenceUnavailable = true; }
        }
        return false;
      }
      if (!isAllowedAtsDestination(page.url(), state.flow, taskContext.applyUrl)
        || !(await evaluateUnattendedApplyControl(context.completedFillPool ?? getPool(), taskContext.applyUrl, userId)).allowed) return false;
      if (state.queueCatchStarted || state.stopController.signal.aborted || state.turnStopped || state.submissionFenceUnavailable || !current()) return false;
      if (!state.approvedTurnScope) return !staged;
      if (state.armedSubmissionIntent || state.submissionCandidateSeen || state.submissionRequestStarted) return false;
      try {
        if (await page.evaluate(() => Boolean(navigator.serviceWorker?.controller))) {
          state.submissionFenceUnavailable = true;
          return false;
        }
        const submissionContext = page.context();
        const submissionFrame = page.mainFrame();
        const pagesPresentWhenArmed = new Set(submissionContext.pages());
        const routeMatcher = (): boolean => true;
        const routeHandler = createApplicationSubmissionRouteHandler(
          context, page, requestIntent, submissionFrame, pagesPresentWhenArmed, protection,
        );
        await submissionContext.route(routeMatcher, routeHandler);
        state.submissionRouteState.cleanup = async () => { await submissionContext.unroute(routeMatcher, routeHandler); };
        if (!current()) return false;
        state.armedSubmissionIntent = requestIntent;
        state.submissionFenceTimer = setTimeout(() => {
          if (!state.armedSubmissionIntent || state.submissionCandidateSeen || state.submissionRequestStarted) return;
          state.submissionFenceUnavailable = true;
          if (!state.stopController.signal.aborted) state.stopController.abort(new Error("The approved submission request did not start after the final approval gate."));
          void context.lifecycle!.closeActivePage();
        }, SUBMISSION_START_OBSERVATION_TIMEOUT_MS);
        state.submissionFenceTimer.unref?.();
        if (state.stopController.signal.aborted || state.turnStopped) {
          state.armedSubmissionIntent = null;
          await context.lifecycle!.closeActivePage();
          return false;
        }
        return true;
      } catch (error: unknown) {
        state.submissionFenceUnavailable = true;
        if (!staged) console.warn("[apply-worker] Could not arm exact submission request gate:", error instanceof Error ? error.message : String(error));
        return false;
      }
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
        beforeSubmit: intent => authorizeAndArmSubmission(intent),
      } : {}),
    };
    const runBrowserFlow = (typedSubmitGuard?: (intent?: SubmissionRequestIntent) => Promise<boolean>) =>
      runApplyBrowserStrategy(context, page, applyTask, challengeAllowsAction, typedSubmitGuard);
    const runReviewedBrowserFlow = (letter: string, beforeSubmit: (intent?: SubmissionRequestIntent) => Promise<boolean>,
      arm?: (form: import("./reviewed-greenhouse-submit-request.js").ReviewedGreenhouseSubmitFormIntent, letter: string) => Promise<boolean>) =>
      staged && !isCurrentCompletedFillBrowser(context, staged)
        ? Promise.resolve({ status: "manual" as const, turns: 0, durationMs: 0, log: [] })
        : runApplyBrowserStrategy(context, page, applyTask, challengeAllowsAction, beforeSubmit, {
        content: letter,
        onBeforeSubmit: formIntent => arm ? arm(formIntent, letter) : authorizeAndArmSubmission(formIntent.destination, {
          kind: "reviewed-required", formIntent, approvedLetter: letter,
        }),
      });
    if (staged) return runCompletedFillBrowserStrategy(context, page, staged, runReviewedBrowserFlow,
      (intent, protection, current) => authorizeAndArmSubmission(intent, protection, current));
    const harnessResult = await runApplySubmitStrategy(context, page, runBrowserFlow, runReviewedBrowserFlow);
    if (state.queueCatchStarted || state.submissionSuperseded) return;
    await persistApplyJobOutcome(context, page, harnessResult);
  });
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
