import { checkBudget, incrementBudget } from "../db/budget.js";
import { CAPTCHA_USER_TAKEOVER_MESSAGE, CHALLENGE_DETECTION_FAILED_MESSAGE } from "../db/application-task-state.js";
import { getPool } from "../db/apply-results.js";
import { UNCONFIRMED_SUBMISSION_MESSAGE } from "../db/submission-guard.js";
import { findFormPattern, recordPatternFailure, upsertFormPattern } from "../db/form-patterns.js";
import { AgentHarness, type ApplyTask, type HarnessResult } from "../harness/agent-harness.js";
import { runGreenhouseFlow } from "../flows/greenhouse-flow.js";
import { runWorkdayFlow } from "../flows/workday-flow.js";
import { runLeverFlow } from "../flows/lever-flow.js";
import { runPersonioFlow } from "../flows/personio-flow.js";
import { runSmartRecruitersFlow } from "../flows/smartrecruiters-flow.js";
import type { SubmissionRequestIntent } from "../flows/submission-intent.js";
import { createPgApplicationSubmitTool, type ApplicationSubmitOutput } from "../runtime/tools/application-submit-tool.js";
import { createBrowserApplicationSubmitProvider, createReviewedBrowserApplicationSubmitProvider } from "../runtime/tools/browser-submit-provider.js";
import { linkAbortSignals } from "../runtime/interrupt/bridge.js";
import { shouldUsePattern } from "../patterns/confidence.js";
import { replayPattern } from "../patterns/replay.js";
import type { Page } from "playwright-core";
import type { ApplyJobRunContext } from "./apply-job-runner.js";
import { APPLY_TIMEOUT_MS } from "./apply-job-finalization.js";
import type { ReviewedGreenhouseSubmitFormIntent } from "./reviewed-greenhouse-submit-request.js";

type ReviewedBrowserFlow = (
  reviewedCoverLetter: string,
  beforeSubmit: (intent?: SubmissionRequestIntent) => Promise<boolean>,
) => Promise<HarnessResult>;
type ReviewedGreenhouseFlow = Readonly<{
  content: string;
  onBeforeSubmit: (intent: ReviewedGreenhouseSubmitFormIntent) => Promise<boolean>;
}>;

export async function runApplySubmitStrategy(
  context: ApplyJobRunContext,
  page: Page,
  runBrowserFlow: (typedSubmitGuard?: (intent?: SubmissionRequestIntent) => Promise<boolean>) => Promise<HarnessResult>,
  runReviewedBrowserFlow?: ReviewedBrowserFlow,
): Promise<HarnessResult> {
  const { payload, submissionIdentity } = context;
  const { userId, jobId, receiptId, constraintHash, applicationTaskId } = payload;
  const approvedTurnScope = context.state.approvedTurnScope;
  if (payload.operation !== "submit" || !submissionIdentity) return runBrowserFlow();
  if (!approvedTurnScope) throw new Error("Approved application submission is missing its durable Turn scope.");
  const observeRoute = async (result: HarnessResult, reviewed = false): Promise<HarnessResult> => {
    const activeRouteWork = context.state.submissionRouteState.work;
    try { if (activeRouteWork) await activeRouteWork; }
    finally {
      if (reviewed && process.env.CI === "true" && process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED === "true") {
        const { state } = context;
        const stage = state.submissionRequestStarted ? "request_started"
          : state.submissionFenceUnavailable ? "fence_unavailable"
            : state.submissionCandidateSeen ? "candidate_without_marker"
              : state.armedSubmissionIntent ? "armed_no_candidate" : "not_armed";
        try { process.stdout.write(`REVIEWED_SUBMIT_ROUTE_STAGE ${stage}\n`); } catch { /* Diagnostics cannot change submit behavior. */ }
      }
    }
    return context.state.submissionAcknowledgementUncertain
      ? { ...result, status: "manual", error: UNCONFIRMED_SUBMISSION_MESSAGE }
      : result;
  };
  const submit = createBrowserApplicationSubmitProvider({
    run: async beforeSubmit => observeRoute(await runBrowserFlow(beforeSubmit)),
    confirmationId: "application:" + applicationTaskId,
    postSubmitUrl: () => page.url(),
  });
  const submitReviewed = context.state.flow === "greenhouse" && context.payload.dryRun !== true && runReviewedBrowserFlow
    ? createReviewedBrowserApplicationSubmitProvider({
        run: async (letter, beforeSubmit) => observeRoute(await runReviewedBrowserFlow(letter, beforeSubmit), true),
        confirmationId: "application:" + applicationTaskId,
        postSubmitUrl: () => page.url(),
      })
    : undefined;
  const tool = createPgApplicationSubmitTool({ pool: getPool(), submit, ...(submitReviewed ? { submitReviewed } : {}), identity: submissionIdentity });
  const linkedSignal = linkAbortSignals([AbortSignal.timeout(APPLY_TIMEOUT_MS), context.state.stopController.signal]);
  let toolResult: ApplicationSubmitOutput;
  try {
    toolResult = await tool.execute(
      {
        scope: { userId },
        sessionId: approvedTurnScope.sessionId,
        turnId: approvedTurnScope.turnId,
        stepId: "application.submit",
        toolCallId: "application-submit:" + applicationTaskId,
        taskId: applicationTaskId,
        signal: linkedSignal.signal,
        capabilities: ["submission", "write", "external_write", "coordination"],
        reportProgress: async () => undefined,
      },
      { applicationTargetId: jobId, receiptId: receiptId!, constraintHash: constraintHash! },
    ) as ApplicationSubmitOutput;
  } finally {
    linkedSignal.dispose();
  }
  if (context.state.queueCatchStarted) return {
    status: "failed", turns: 0, durationMs: Date.now() - context.startedAt,
    error: "Apply execution was interrupted.", log: [],
  };
  context.state.usedFlow = "application.submit";
  return toolResult.status === "submitted" || toolResult.status === "replayed"
    ? { status: "submitted", turns: toolResult.status === "replayed" ? 0 : 1, durationMs: Date.now() - context.startedAt, error: null, log: [] }
    : {
        status: toolResult.errorCode === "browser_412"
          ? "submission_blocked"
          : toolResult.errorCode === "browser_manual"
            ? "manual"
            : "failed",
        turns: 0,
        durationMs: Date.now() - context.startedAt,
        error: toolResult.errorCode ?? "submission_failed",
        log: [],
      };
}
export async function runApplyBrowserStrategy(
  context: ApplyJobRunContext,
  page: Page,
  applyTask: ApplyTask,
  challengeAllowsAction: () => Promise<boolean>,
  typedSubmitGuard?: (intent?: SubmissionRequestIntent) => Promise<boolean>,
  reviewed?: ReviewedGreenhouseFlow,
): Promise<HarnessResult> {
  const { userId, dryRun } = context.payload;
  const taskContext = context.taskContext!;
  const { flow } = context.state;
  const browserTask: ApplyTask = typedSubmitGuard
    ? {
        ...applyTask,
        beforeSubmit: async (intent?: SubmissionRequestIntent) => {
          if (!await typedSubmitGuard(intent)) return false;
          return applyTask.beforeSubmit ? applyTask.beforeSubmit(intent) : true;
        },
      }
    : applyTask;
  let result: HarnessResult | null = null;
  context.state.usedFlow = flow ? "programmatic" : null;

  if (!await challengeAllowsAction()) {
    console.log("[apply-worker] Challenge boundary reached; requesting user takeover.");
    result = {
      status: "manual",
      turns: 0,
      error: context.state.challengeBoundary === "detection_error"
        ? CHALLENGE_DETECTION_FAILED_MESSAGE
        : CAPTCHA_USER_TAKEOVER_MESSAGE,
      durationMs: 0,
      log: [],
    };
    context.state.usedFlow = null;
  }

  if (result) {
    // The challenge branch already decided the outcome.
  } else if (flow === "greenhouse") {
    console.log("[apply-worker] Using Greenhouse pre-programmed flow");
    result = await runGreenhouseFlow(page, browserTask, reviewed ? {
      content: reviewed.content,
      signal: context.state.stopController.signal,
      onFilled: () => undefined,
      onBeforeSubmit: async intent => {
        if (!isGreenhouseRequestTarget(intent.destination) || !typedSubmitGuard || !await typedSubmitGuard(intent.destination)) return false;
        return reviewed.onBeforeSubmit(intent);
      },
    } : undefined);
  } else if (flow === "lever") {
    console.log("[apply-worker] Using Lever pre-programmed flow");
    result = await runLeverFlow(page, browserTask);
  } else if (flow === "workday") {
    console.log("[apply-worker] Using Workday pre-programmed flow");
    result = await runWorkdayFlow(page, browserTask);
  } else if (flow === "personio") {
    console.log("[apply-worker] Using Personio pre-programmed flow");
    result = await runPersonioFlow(page, browserTask);
  } else if (flow === "smartrecruiters") {
    console.log("[apply-worker] Using SmartRecruiters pre-programmed flow");
    result = await runSmartRecruitersFlow(page, browserTask);
  } else {
    const budget = await checkBudget(userId);
    if (!budget.allowed) {
      console.log("[apply-worker] AI budget exceeded: " + budget.used + "/" + budget.limit);
      result = {
        status: "manual",
        turns: 0,
        error: "AI fallback budget exceeded (" + budget.used + "/" + budget.limit + " this month)",
        durationMs: 0,
        log: [],
      };
    } else {
      let host = "unknown";
      try { host = new URL(taskContext.applyUrl).hostname; } catch { /* invalid URL: cache miss */ }
      const pathParts = taskContext.applyUrl.replace(/^https?:\/\/[^/]+\//, "").split("/");
      const urlPattern = pathParts.slice(0, 2).join("/") + "/";
      const pattern = await findFormPattern(userId, host, urlPattern).catch((error: Error) => {
        console.warn("[apply-worker] Pattern lookup failed:", error.message);
        return null;
      });

      if (context.payload.operation === "submit" && pattern && shouldUsePattern(pattern)) {
        const attempts = pattern.successCount + pattern.failureCount;
        console.log("[apply-worker] Pattern cache hit: " + host + "/" + urlPattern + " (confidence=" + pattern.successCount + "/" + attempts + ")");
        result = await replayPattern(page, pattern, browserTask.persona, browserTask.beforeSubmit);
        if (result.status === "submission_blocked") {
          context.state.usedFlow = "pattern-cache";
        } else if (result.status !== "submitted") {
          await recordPatternFailure(pattern.id).catch((error: Error) =>
            console.warn("[apply-worker] Pattern failure record failed:", error.message)
          );
          console.log("[apply-worker] Pattern replay failed, falling back to AgentHarness");
          context.state.usedFlow = "llm";
          const harness = new AgentHarness({ userId, maxTurns: 30, dryRun: dryRun ?? false, mode: "dom" });
          result = await harness.run(page, browserTask);
          if (result.status === "submitted") {
            await incrementBudget(userId).catch((error: Error) =>
              console.warn("[apply-worker] Budget increment failed:", error.message)
            );
            writeFormPattern(userId, taskContext.applyUrl, result);
          }
        } else {
          context.state.usedFlow = "pattern-cache";
        }
      } else {
        console.log("[apply-worker] AI fallback: budget " + budget.used + "/" + budget.limit);
        context.state.usedFlow = "llm";
        const harness = new AgentHarness({ userId, maxTurns: 30, dryRun: dryRun ?? false, mode: "dom" });
        result = await harness.run(page, browserTask);
        if (result.status === "submitted") {
          await incrementBudget(userId).catch((error: Error) =>
            console.warn("[apply-worker] Budget increment failed:", error.message)
          );
          writeFormPattern(userId, taskContext.applyUrl, result);
        }
      }
    }
  }

  if (!result) throw new Error("Apply completed without a harness result");
  return result;
}

function writeFormPattern(userId: string, applyUrl: string, result: HarnessResult): void {
  if (!result.fieldMappings || Object.keys(result.fieldMappings).length === 0) return;
  let host = "unknown";
  try { host = new URL(applyUrl).hostname; } catch { /* invalid URL: write unknown host */ }
  const pathParts = applyUrl.replace(/^https?:\/\/[^/]+\//, "").split("/");
  const urlPattern = pathParts.slice(0, 2).join("/") + "/";
  upsertFormPattern({
    userId,
    atsHost: host,
    urlPattern,
    fieldMapping: result.fieldMappings,
  }).catch((error: Error) => console.warn("[apply-worker] Pattern write failed:", error.message));
}

function isGreenhouseRequestTarget(intent: SubmissionRequestIntent): boolean {
  try { const target = new URL(intent.url); return target.protocol === "https:" && /(^|\.)greenhouse\.io$/i.test(target.hostname); }
  catch { return false; }
}
