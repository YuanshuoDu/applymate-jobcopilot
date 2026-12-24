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
import { createBrowserApplicationSubmitProvider, createReviewedBrowserSubmitProvider, type ReviewedBrowserSubmitRunner } from "../runtime/tools/browser-submit-provider.js";
import { linkAbortSignals } from "../runtime/interrupt/bridge.js";
import { shouldUsePattern } from "../patterns/confidence.js";
import { replayPattern } from "../patterns/replay.js";
import type { Page } from "playwright-core";
import type { ApplyJobRunContext } from "./apply-job-runner.js";
import { APPLY_TIMEOUT_MS } from "./apply-job-finalization.js";
import { observeReviewedSubmissionRunner, type ReviewedSubmissionRelease } from "./application-submission-route-protocol.js";
export type ReviewedSubmissionReceipt = Readonly<{ status: "received" | "unavailable" | "uncertain"; attemptToken: string }>;
export type ReviewedBrowserSubmission = Readonly<{
  attemptToken: string; release: ReviewedSubmissionRelease;
  run(input: Parameters<ReviewedBrowserSubmitRunner>[0], release: ReviewedSubmissionRelease): Promise<Readonly<{ result: HarnessResult; receipt: ReviewedSubmissionReceipt }>>; }>;
export async function runApplySubmitStrategy(
  context: ApplyJobRunContext,
  page: Page,
  runBrowserFlow: (typedSubmitGuard?: (intent?: SubmissionRequestIntent) => Promise<boolean>) => Promise<HarnessResult>,
  reviewedBrowser?: ReviewedBrowserSubmission,
  reviewedRequired = false,
): Promise<HarnessResult> {
  const { payload, submissionIdentity } = context;
  const { userId, jobId, receiptId, constraintHash, applicationTaskId } = payload;
  const approvedTurnScope = context.state.approvedTurnScope;
  if (payload.operation !== "submit") return runBrowserFlow();
  if (!submissionIdentity) return reviewedRequired
    ? { status: "manual", turns: 0, durationMs: 0, error: UNCONFIRMED_SUBMISSION_MESSAGE, log: [] }
    : runBrowserFlow();
  if (!approvedTurnScope) throw new Error("Approved application submission is missing its durable Turn scope.");
  const { state } = context;
  const finishRouteWork = async (result: HarnessResult, reviewed: boolean): Promise<HarnessResult> => {
    if (state.submissionRouteState.work) await state.submissionRouteState.work;
    if (state.submissionAcknowledgementUncertain
      || (reviewed && result.status === "submitted" && (!state.submissionRequestStarted || state.submissionFenceUnavailable))) {
      return { ...result, status: "manual", error: UNCONFIRMED_SUBMISSION_MESSAGE };
    }
    return result;
  };
  const confirmationId = "application:" + applicationTaskId;
  const submit = createBrowserApplicationSubmitProvider({
    run: async beforeSubmit => reviewedRequired
      ? { status: "manual", turns: 0, durationMs: 0, error: UNCONFIRMED_SUBMISSION_MESSAGE, log: [] }
      : finishRouteWork(await runBrowserFlow(beforeSubmit), false),
    confirmationId,
    postSubmitUrl: () => page.url(),
  });
  const release = reviewedBrowser?.release;
  const canSubmitReviewed = state.flow === "greenhouse" && !payload.dryRun
    && typeof release === "function" && typeof reviewedBrowser?.run === "function"
    && reviewedBrowser.attemptToken.length > 0 && reviewedBrowser.attemptToken.length <= 64;
  const submitReviewed = canSubmitReviewed ? createReviewedBrowserSubmitProvider({
    run: async input => {
      if (!reviewedBrowser) return { status: "manual", turns: 0, durationMs: 0, error: UNCONFIRMED_SUBMISSION_MESSAGE, log: [] };
      const { result, receipt } = await observeReviewedSubmissionRunner(() => reviewedBrowser.run(input, release!), () => state.submissionRouteState.work !== null, release!.observeRoutePhase);
      if (state.submissionRouteState.work) await state.submissionRouteState.work;
      const confirmed = isReviewedSubmissionReceipt(receipt, reviewedBrowser.attemptToken) && receipt.status === "received"
        && state.submissionRequestStarted && !state.submissionAcknowledgementUncertain && !state.submissionFenceUnavailable;
      return finishRouteWork(confirmed ? { ...result, status: "submitted", error: null } : {
        ...result, status: "manual", error: UNCONFIRMED_SUBMISSION_MESSAGE,
      }, true);
    }, confirmationId,
  }) : undefined;
  const tool = createPgApplicationSubmitTool({ pool: getPool(), submit, identity: submissionIdentity, ...(submitReviewed ? { submitReviewed } : {}) });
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

export function isReviewedSubmissionReceipt(value: unknown, attemptToken: string): value is ReviewedSubmissionReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).length === 2 && Object.hasOwn(record, "status") && Object.hasOwn(record, "attemptToken")
    && typeof record.status === "string" && ["received", "unavailable", "uncertain"].includes(record.status)
    && attemptToken.length > 0 && attemptToken.length <= 64 && typeof record.attemptToken === "string" && record.attemptToken.length <= 64 && record.attemptToken === attemptToken;
}
export async function runApplyBrowserStrategy(
  context: ApplyJobRunContext,
  page: Page,
  applyTask: ApplyTask,
  challengeAllowsAction: () => Promise<boolean>,
  typedSubmitGuard?: (intent?: SubmissionRequestIntent) => Promise<boolean>,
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
    result = await runGreenhouseFlow(page, browserTask);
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
