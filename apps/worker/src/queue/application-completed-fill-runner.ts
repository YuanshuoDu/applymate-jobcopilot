import { unlinkSync } from "node:fs"
import { matchesApplyTaskSubmitPayload } from "@jobcopilot/shared"
import type { PoolClient } from "pg"
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import { loadTaskContext, type TaskContext } from "../db/load-task-context.js"
import { readCompletedFillSubmitReservationScope } from "../db/reviewed-application-submit-material.js"
import { inspectApprovedReviewedSubmissionStart } from "../db/reviewed-application-submit-pre-arm.js"
import { turnEngineTenantTransaction } from "../runtime/turns/turn-engine-owner-sql.js"
import {
  claimCompletedFillBrowser, takeConfirmedCompletedFillBrowserClaim, takeConfirmedCompletedFillClaimForSettlement,
  type CompletedFillClaimHandoff, type CompletedFillClaimSettlement,
} from "./application-completed-fill-admission.js"
import { createApplyJobFinalization } from "./apply-job-finalization.js"
import { createApplyJobRunContext } from "./apply-job-run-context.js"
import type { ApplyJobRunContext } from "./apply-job-runner.js"
import { evaluateUnattendedApplyControl } from "./unattended-apply-control.js"

export type CompletedFillWorkerMilestone = "claim_confirmed" | "binding_and_queue_checked" | "materials_loaded" | "policy_allowed"
  | "context_ready" | "browser_entered" | "transport_ready" | "reservation_confirmed" | "arm_committed"
type CompletedFillRequestObservation = "no_matching_request" | "request_seen_without_arm" | "arm_attempted"
type CompletedFillWorkerObservation = CompletedFillWorkerMilestone | CompletedFillRequestObservation
export type CompletedFillMilestoneObserver = (milestone: CompletedFillWorkerObservation) => void | PromiseLike<unknown>

export function observeCompletedFillMilestone(
  observer: CompletedFillMilestoneObserver | undefined, milestone: CompletedFillWorkerObservation,
): void {
  if (typeof observer !== "function") return
  queueMicrotask(() => {
    try { void Promise.resolve(observer(milestone)).catch(() => undefined) }
    catch { /* An observer cannot participate in the staged execution. */ }
  })
}

export type CompletedFillWorkerPreparation =
  | Readonly<{ kind: "pre_claim_unavailable" }>
  | Readonly<{ kind: "post_claim_unavailable"; claim: CompletedFillClaimSettlement }>
  | Readonly<{ kind: "ready"; claim: CompletedFillClaimHandoff; context: ApplyJobRunContext; dispose(): void }>

/** No transferable claim means there is no authority to open a browser or finalize an attempt. */
export async function prepareCompletedFillWorkerContext(
  readyScope: Readonly<ApplicationSubmissionStartScope>, signal?: AbortSignal, observeMilestone?: CompletedFillMilestoneObserver,
): Promise<CompletedFillWorkerPreparation> {
  let claim: CompletedFillClaimHandoff | null
  try {
    const confirmed = await claimCompletedFillBrowser(readyScope, signal)
    if (!confirmed) return { kind: "pre_claim_unavailable" }
    observeCompletedFillMilestone(observeMilestone, "claim_confirmed")
    claim = takeConfirmedCompletedFillBrowserClaim(confirmed)
    if (!claim) {
      const settlement = takeConfirmedCompletedFillClaimForSettlement(confirmed, readyScope)
      return settlement ? { kind: "post_claim_unavailable", claim: settlement } : { kind: "pre_claim_unavailable" }
    }
  } catch {
    return { kind: "pre_claim_unavailable" }
  }
  const unavailable = { kind: "post_claim_unavailable",
    claim: Object.freeze({ scope: claim.scope, completedFillBinding: claim.completedFillBinding,
      completedFillLedger: claim.completedFillLedger, pool: claim.pool }) } as const
  const { scope, job, pool, completedFillLedger, submitPayload, completedFillBinding, isQueuePaused, workerSignal, isCurrent } = claim
  let task: TaskContext | null = null
  let handedOff = false
  try {
    const bound = readCompletedFillSubmitReservationScope(completedFillBinding, scope)
    if (scope !== readyScope || !bound || bound.turnId !== scope.turnId || bound.workerTaskId !== scope.workerTaskId
      || bound.executionId !== scope.executionId
      || !matchesApplyTaskSubmitPayload(submitPayload, { ...scope, receiptId: scope.approvalId })
      || !isCurrent() || await isQueuePaused() || !isCurrent()) return unavailable
    observeCompletedFillMilestone(observeMilestone, "binding_and_queue_checked")

    task = await loadTaskContext(pool, scope.userId, scope.jobId, submitPayload.applyUrl, scope.applicationTaskId, scope)
    if (!isCurrent() || task.applyUrl !== submitPayload.applyUrl || !task.resumeTempPath?.trim()) return unavailable
    observeCompletedFillMilestone(observeMilestone, "materials_loaded")
    const control = await evaluateUnattendedApplyControl(pool, task.applyUrl, scope.userId)
    if (!isCurrent() || !control.allowed || control.flow !== "greenhouse") return unavailable
    observeCompletedFillMilestone(observeMilestone, "policy_allowed")

    const postClaim = await turnEngineTenantTransaction(pool, scope.userId, client =>
      isCurrent() ? inspectApprovedReviewedSubmissionStart(pool, client as PoolClient, scope, completedFillBinding,
        completedFillLedger ? { privateDispatch: true } : undefined) : Promise.resolve(null))
    if (!isCurrent() || postClaim?.kind !== "approved_reviewed_unreserved") return unavailable

    const context = createApplyJobRunContext({
      job, payload: submitPayload, workerTaskId: scope.workerTaskId, executionId: scope.executionId, isQueuePaused,
    })
    context.completedFillPool = pool
    if (completedFillLedger) context.completedFillLedger = completedFillLedger
    context.taskContext = task
    context.state.submissionClaimed = true
    context.state.approvedTurnScope = scope
    context.state.flow = control.flow
    context.lifecycle = createApplyJobFinalization(context)

    const cancellation = AbortSignal.any([workerSignal, signal].filter((value): value is AbortSignal => value !== undefined))
    if (cancellation.aborted || !isCurrent()) return unavailable
    const cancelContext = () => context.state.stopController.abort(cancellation.reason)
    cancellation.addEventListener("abort", cancelContext, { once: true })
    const resumeTempPath = task.resumeTempPath
    handedOff = true
    observeCompletedFillMilestone(observeMilestone, "context_ready")
    let disposed = false
    return {
      kind: "ready", claim, context,
      dispose() {
        if (disposed) return
        disposed = true
        cancellation.removeEventListener("abort", cancelContext)
        removeTemporaryResume(resumeTempPath)
      },
    }
  } catch {
    return unavailable
  } finally {
    if (!handedOff) removeTemporaryResume(task?.resumeTempPath)
  }
}

function removeTemporaryResume(path: string | undefined): void {
  if (!path?.trim()) return
  try { unlinkSync(path) } catch { /* The temporary resume may already have been removed. */ }
}
