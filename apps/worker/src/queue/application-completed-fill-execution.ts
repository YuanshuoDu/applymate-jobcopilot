import { UnrecoverableError } from "bullmq"
import { settleCompletedFillSubmissionStop } from "../db/application-completed-fill-stop-outcome.js"
import { settleCompletedFillSubmissionOutcome, type CompletedFillSubmitSettlement } from "../db/application-completed-fill-submit-outcome.js"
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import { readCompletedFillSubmitReservationScope } from "../db/reviewed-application-submit-material.js"
import { getPersonaValue } from "../flows/helpers.js"
import type { CompletedFillClaimSettlement } from "./application-completed-fill-admission.js"
import { UNVERIFIED_COMPLETED_FILL_BROWSER, type CompletedFillBrowserOptions, type CompletedFillBrowserResult } from "./application-completed-fill-browser.js"
import { observeCompletedFillMilestone, prepareCompletedFillWorkerContext, type CompletedFillMilestoneObserver } from "./application-completed-fill-runner.js"
import { matchesSubmitJobPayload, type SubmitOutboxIntent } from "./application-submit-outbox-terminal-recovery.js"
import { runCompletedFillBrowserSession } from "./apply-browser-session.js"
import type { ApplyJobRunContext } from "./apply-job-runner.js"

type BrowserPrepareTransport = CompletedFillBrowserOptions["prepareTransport"]
type ExecutionOptions = Readonly<{
  target: SubmitOutboxIntent
  signal?: AbortSignal
  observeMilestone?: CompletedFillMilestoneObserver
  observeRouteBoundary?: CompletedFillBrowserOptions["observeRouteBoundary"]
  prepareTransport(
    ...input: [...Parameters<BrowserPrepareTransport>, facts: Readonly<{ resumeTempPath: string; firstName: string }>]
  ): ReturnType<BrowserPrepareTransport>
}> & Pick<CompletedFillBrowserOptions, "afterArmed">

type ExecutionDisposition = CompletedFillSubmitSettlement
  | Readonly<{ state: "stopped"; written: true }>
  | Readonly<{ state: "pre_claim_unavailable" | "stale_scope" }>
const unavailable = { state: "unavailable" } as const
const staleScope = { state: "stale_scope" } as const
const preClaimUnavailable = { state: "pre_claim_unavailable" } as const

/** Bind a single private admission callback to the fixture's persisted submit intent. */
export function createCompletedFillExecution(options: ExecutionOptions) {
  const { target, signal, prepareTransport, afterArmed, observeMilestone, observeRouteBoundary } = options
  const boundTarget = Object.freeze({ ...target, submitPayload: Object.freeze({ ...target.submitPayload }) })
  const configured = matchesSubmitJobPayload(boundTarget.submitPayload, boundTarget) && boundTarget.submitPayload.dryRun !== true
    && typeof prepareTransport === "function" && (afterArmed === undefined || typeof afterArmed === "function")
  let used = false
  let disposition: ExecutionDisposition | null = null

  return Object.freeze({
    async onReady(scope: Readonly<ApplicationSubmissionStartScope>): Promise<void> {
      if (used) throw new UnrecoverableError("completed_fill_execution_already_observed")
      used = true
      try {
        disposition = Object.freeze(await execute(scope))
      } catch {
        disposition = unavailable
      }
      switch (disposition.state) {
        case "stopped":
        case "submitted":
        case "submission_uncertain":
          return
        default:
          throw new UnrecoverableError(`completed_fill_execution_${disposition.state}`)
      }
    },
    readDisposition: (): ExecutionDisposition | null => disposition,
  })

  async function execute(scope: Readonly<ApplicationSubmissionStartScope>): Promise<ExecutionDisposition> {
    if (!configured || signal?.aborted) return preClaimUnavailable
    if (!matchesTargetScope(scope, boundTarget)) return staleScope
    const preparation = await prepareCompletedFillWorkerContext(scope, signal, observeMilestone)
    if (preparation.kind === "pre_claim_unavailable") return preClaimUnavailable
    if (preparation.kind === "post_claim_unavailable") {
      return exactClaim(preparation.claim, scope) ? settle(preparation.claim, UNVERIFIED_COMPLETED_FILL_BROWSER) : staleScope
    }

    const { claim, context } = preparation
    try {
      if (!exactClaim(claim, scope) || !currentReadyContext()) return staleScope
      const task = context.taskContext
      const resumeTempPath = task?.resumeTempPath
      const firstName = task ? getPersonaValue(task.persona, "firstName") : ""
      const facts = resumeTempPath?.trim() && firstName.trim() ? Object.freeze({ resumeTempPath, firstName }) : null
      const prepareExactTransport: BrowserPrepareTransport = async (...input) => {
        if (!facts || cancelled() || context.state.stopController.signal.aborted || !currentReadyContext()
          || !task || context.taskContext !== task || task.applyUrl !== boundTarget.submitPayload.applyUrl
          || task.resumeTempPath !== resumeTempPath || getPersonaValue(task.persona, "firstName") !== firstName) return null
        return prepareTransport(...input, facts)
      }
      let result: CompletedFillBrowserResult = UNVERIFIED_COMPLETED_FILL_BROWSER
      if (!cancelled() && !context.state.stopController.signal.aborted) {
        observeCompletedFillMilestone(observeMilestone, "browser_entered")
        result = await joinBrowserSession(context, { scope, completedFillBinding: claim.completedFillBinding,
          prepareTransport: prepareExactTransport, afterArmed, ...(observeMilestone ? { observeMilestone } : {}),
          ...(observeRouteBoundary ? { observeRouteBoundary } : {}) })
      }
      if (!currentReadyContext()) return staleScope
      const disposition = await settle(claim, result)
      const { state } = context
      if (disposition.state === "submission_uncertain" && result.state === "uncertain" && !cancelled()
        && !result.dispatchAcknowledged && !result.receiptVerified
        && (state.submissionPageCloseConfirmed || state.submissionContextCloseConfirmed)) {
        if (state.submissionCandidateSeen) {
          observeCompletedFillMilestone(observeMilestone, state.submissionExecutionStartAttempted ? "arm_attempted" : "request_seen_without_arm")
        } else if (!state.submissionExecutionStartAttempted) {
          observeCompletedFillMilestone(observeMilestone, "no_matching_request")
        }
      }
      return disposition
    } finally {
      preparation.dispose()
    }

    function cancelled(): boolean {
      return signal?.aborted === true || claim.workerSignal?.aborted === true
    }

    function currentReadyContext(): boolean {
      return context.job === claim.job && context.payload === claim.submitPayload
        && context.state.approvedTurnScope === scope && context.state.submissionClaimed
        && context.executionId === scope.executionId && context.workerTaskId === scope.workerTaskId
        && claim.job.id === scope.workerTaskId && matchesSubmitJobPayload(claim.submitPayload, boundTarget)
        && matchesSubmitJobPayload(claim.job.data, boundTarget) && (claim.isCurrent() || cancelled())
    }
  }
}

function matchesTargetScope(scope: Readonly<ApplicationSubmissionStartScope>, target: SubmitOutboxIntent): boolean {
  return scope.applicationTaskId === target.applicationTaskId && scope.userId === target.userId && scope.jobId === target.jobId
    && scope.sessionId === target.sessionId && scope.fillTurnId === target.fillTurnId && scope.turnId === scope.fillTurnId
    && scope.workerTaskId === target.workerTaskId && scope.approvalId === target.receiptId
    && scope.constraintHash === target.constraintHash && !!scope.executionId.trim()
}

function exactClaim(claim: CompletedFillClaimSettlement, scope: Readonly<ApplicationSubmissionStartScope>): boolean {
  if (claim.scope !== scope) return false
  const bound = readCompletedFillSubmitReservationScope(claim.completedFillBinding, scope)
  return !!bound && bound.turnId === scope.turnId && bound.executionId === scope.executionId && bound.workerTaskId === scope.workerTaskId
}

async function joinBrowserSession(context: ApplyJobRunContext, options: CompletedFillBrowserOptions): Promise<CompletedFillBrowserResult> {
  const { state } = context
  let result: CompletedFillBrowserResult = UNVERIFIED_COMPLETED_FILL_BROWSER
  try {
    result = await runCompletedFillBrowserSession(context, options)
  } catch {
    state.stopController.abort()
  }
  state.armedSubmissionIntent = null
  if (state.submissionFenceTimer) clearTimeout(state.submissionFenceTimer)
  state.submissionFenceTimer = null
  try {
    await state.submissionRouteState.work
    return result
  } catch {
    state.stopController.abort()
    if (result.state === "uncertain") return result
    return result.state === "acknowledged_and_received"
      ? { state: "uncertain", dispatchAcknowledged: true, receiptVerified: true } : UNVERIFIED_COMPLETED_FILL_BROWSER
  }
}

async function settle(claim: CompletedFillClaimSettlement, outcome: CompletedFillBrowserResult): Promise<ExecutionDisposition> {
  const { scope, completedFillBinding } = claim
  const { pool, completedFillLedger } = claim
  if (outcome.state !== "stopped") return completedFillLedger
    ? settleCompletedFillSubmissionOutcome(pool, scope, completedFillBinding, outcome, completedFillLedger)
    : settleCompletedFillSubmissionOutcome(pool, scope, completedFillBinding, outcome)
  const stopped = completedFillLedger
    ? await settleCompletedFillSubmissionStop(pool, scope, completedFillBinding, completedFillLedger)
    : await settleCompletedFillSubmissionStop(pool, scope, completedFillBinding)
  return stopped === "unavailable" ? unavailable : { state: "stopped", written: stopped === "settled" }
}
