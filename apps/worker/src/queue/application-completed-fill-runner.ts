import { unlink } from "node:fs/promises"
import type { Pool, PoolClient } from "pg"
import { loadTaskContext } from "../db/load-task-context.js"
import { inspectApprovedReviewedSubmissionStart } from "../db/reviewed-application-submit-pre-arm.js"
import { readCompletedFillSubmitReservationScope, type CompletedFillSubmitReservationBinding } from "../db/reviewed-application-submit-material.js"
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import { createApplyJobRunContext } from "./apply-job-run-context.js"
import type { ApplyJobRunContext } from "./apply-job-runner.js"
import { consumeCompletedFillClaimHandoff, type CompletedFillClaimHandoff } from "./application-completed-fill-admission.js"
import { matchesSubmitJobPayload } from "./application-submit-outbox-terminal-recovery.js"
import { evaluateUnattendedApplyControl } from "./unattended-apply-control.js"
import { isAllowedAtsDestination } from "./apply-browser-session.js"

type Authority = Readonly<{ scope: Readonly<ApplicationSubmissionStartScope>; binding: CompletedFillSubmitReservationBinding }>
type Dispose = () => Promise<boolean>
export type CompletedFillPreparation = Readonly<{ state: "pre_claim_unavailable" }>
  | (Readonly<{ state: "post_claim_unavailable"; dispose: Dispose; pool: Pool }> & Authority)
  | (Readonly<{ state: "ready"; context: ApplyJobRunContext; dispose: Dispose; pool: Pool }> & Authority)
const PRE_CLAIM_UNAVAILABLE = Object.freeze({ state: "pre_claim_unavailable" } as const)
type PreparationFailureProof = Readonly<{ binding: CompletedFillSubmitReservationBinding; scope: Readonly<ApplicationSubmissionStartScope> }>
const preparationFailures = new WeakMap<object, PreparationFailureProof>()

/** Consume only the frozen, process-private result of a real post-claim preparation failure. */
export function consumeCompletedFillPreparationFailure(
  value: unknown, binding: CompletedFillSubmitReservationBinding, scope: Readonly<ApplicationSubmissionStartScope>,
): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  let frozen = false
  try { frozen = Object.isFrozen(value) } catch { return false }
  if (!frozen) return false
  try {
    const proof = preparationFailures.get(value)
    if (!proof || proof.binding !== binding || !samePreparationScope(proof.scope, scope)) return false
    const issued = value as { state?: unknown; binding?: unknown; scope?: unknown }
    if (issued.state !== "post_claim_unavailable" || issued.binding !== binding || !samePreparationScope(proof.scope, issued.scope)) return false
    const bound = readCompletedFillSubmitReservationScope(binding, scope)
    if (bound !== proof.scope || !Object.isFrozen(bound)) return false
    preparationFailures.delete(value)
    return true
  } catch { return false }
}

function samePreparationScope(expected: Readonly<ApplicationSubmissionStartScope>, value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const actual = value as Partial<ApplicationSubmissionStartScope>
  return actual.userId === expected.userId && actual.sessionId === expected.sessionId && actual.turnId === expected.turnId
    && actual.fillTurnId === expected.fillTurnId && actual.jobId === expected.jobId && actual.applicationTaskId === expected.applicationTaskId
    && actual.approvalId === expected.approvalId && actual.constraintHash === expected.constraintHash
    && actual.workerTaskId === expected.workerTaskId && actual.executionId === expected.executionId
}

/** Prepare only the committed, currently owned admission; no browser, sender or generic outcome is run here. */
export async function prepareCompletedFillRun(handoff: CompletedFillClaimHandoff): Promise<CompletedFillPreparation> {
  const claim = consumeCompletedFillClaimHandoff(handoff)
  if (!claim) return PRE_CLAIM_UNAVAILABLE
  const { job, isQueuePaused, target, scope, binding, pool } = claim
  const authority = Object.freeze({ scope, binding })
  let context: ApplyJobRunContext | undefined
  let ownedResumePath: string | undefined
  let disposed: Promise<boolean> | undefined
  const dispose = () => disposed ??= (async () => {
    const path = ownedResumePath
    if (!path) return true
    try { await unlink(path); return true } catch (error: unknown) {
      return !!error && typeof error === "object" && "code" in error && error.code === "ENOENT"
    }
  })()
  const unavailable = () => {
    const result = Object.freeze({ state: "post_claim_unavailable", dispose, pool, ...authority } as const)
    const bound = readCompletedFillSubmitReservationScope(binding, scope)
    if (bound && Object.isFrozen(bound) && samePreparationScope(bound, scope)) preparationFailures.set(result, Object.freeze({ binding, scope: bound }))
    return result
  }
  const current = () => {
    try {
      const bound = readCompletedFillSubmitReservationScope(binding, scope)
      return claim.current() && !!bound && bound.turnId === scope.turnId && bound.workerTaskId === scope.workerTaskId
        && bound.executionId === scope.executionId && job.id === scope.workerTaskId
        && scope.turnId === scope.fillTurnId && matchesSubmitJobPayload(job.data, target)
        && (!context || (!context.state.stopController.signal.aborted && context.job === job && context.executionId === scope.executionId && context.workerTaskId === scope.workerTaskId
          && context.submissionIdentity !== null && readCompletedFillSubmitReservationScope(binding, context.submissionIdentity) === bound
          && matchesSubmitJobPayload(context.payload, target) && (!context.taskContext
            || (context.taskContext.applyUrl === target.submitPayload.applyUrl && typeof ownedResumePath === "string"
              && !!ownedResumePath.trim() && context.taskContext.resumeTempPath === ownedResumePath))))
    } catch { return false }
  }
  try {
    if (!current()) return unavailable()
    context = createApplyJobRunContext(job, isQueuePaused, scope.executionId)
    context.completedFillPool = pool
    if (!claim.attachStop(() => context!.state.stopController.abort()) || !context.validSubmitPayload || !current()
      || await isQueuePaused() || !current()) return unavailable()
    context.taskContext = await loadTaskContext(pool, scope.userId, scope.jobId, target.submitPayload.applyUrl, scope.applicationTaskId, scope)
    ownedResumePath = context.taskContext.resumeTempPath
    if (!current() || context.taskContext.applyUrl !== target.submitPayload.applyUrl
      || typeof context.taskContext.resumeTempPath !== "string" || !context.taskContext.resumeTempPath.trim()) { await dispose(); return unavailable() }
    const control = await evaluateUnattendedApplyControl(pool, context.taskContext.applyUrl, scope.userId)
    if (!current() || !control.allowed || control.flow !== "greenhouse"
      || !isAllowedAtsDestination(context.taskContext.applyUrl, "greenhouse", target.submitPayload.applyUrl)) { await dispose(); return unavailable() }
    if (await isQueuePaused() || !current() || !await observeClaim(pool, scope, binding, current) || !current()
      || await isQueuePaused() || !current()) { await dispose(); return unavailable() }
    context.state.submissionClaimed = true
    context.state.approvedTurnScope = scope
    context.state.flow = "greenhouse"
    return Object.freeze({ state: "ready", context, dispose, pool, ...authority })
  } catch {
    await dispose()
    return unavailable()
  }
}

async function observeClaim(pool: Pool, scope: Readonly<ApplicationSubmissionStartScope>, binding: CompletedFillSubmitReservationBinding, current: () => boolean): Promise<boolean> {
  const client: PoolClient = await pool.connect()
  let open = false, begun = false, commitSent = false, discard = false
  try {
    begun = true
    if ((await client.query("BEGIN")).command !== "BEGIN") throw new Error("completed_fill_observation_unavailable")
    open = true
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", scope.userId])
    if (!current() || (await inspectApprovedReviewedSubmissionStart(pool, client, scope, binding))?.kind !== "approved_reviewed_unreserved" || !current()) {
      throw new Error("completed_fill_observation_unavailable")
    }
    commitSent = true
    if ((await client.query("COMMIT")).command !== "COMMIT") throw new Error("completed_fill_observation_unavailable")
    open = false
    return current()
  } catch {
    if (open && !commitSent) {
      const rollback = await client.query("ROLLBACK").catch(() => undefined)
      discard = !rollback || rollback.command !== "ROLLBACK"
    } else if ((commitSent && open) || (!open && !commitSent && begun)) discard = true
    return false
  } finally { client.release(discard || undefined) }
}
