import { matchesApplyTaskSubmitPayload } from "@jobcopilot/shared"
import type { Pool, PoolClient } from "pg"
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import { createCompletedFillSubmitReservationBinding, type CompletedFillSubmitReservationBinding } from "../db/reviewed-application-submit-material.js"
import { inspectApprovedReviewedSubmissionStart, inspectQueuedReviewedSubmissionReadiness } from "../db/reviewed-application-submit-pre-arm.js"
import { claimUnattendedSubmissionWithClient, withExactSubmissionClientWrite } from "../db/submission-guard.js"
import type { SubmitOutboxIntent } from "./application-submit-outbox-terminal-recovery.js"

/** Caller uses this read only after acquiring the queued readiness locks. */
export async function matchesCompletedFillDelivery(client: PoolClient, scope: Readonly<ApplicationSubmissionStartScope>, target: SubmitOutboxIntent): Promise<boolean> {
  if (scope.userId !== target.userId || scope.sessionId !== target.sessionId || scope.fillTurnId !== target.fillTurnId
    || scope.turnId !== target.fillTurnId || scope.applicationTaskId !== target.applicationTaskId || scope.jobId !== target.jobId
    || scope.approvalId !== target.receiptId || scope.constraintHash !== target.constraintHash || scope.workerTaskId !== target.workerTaskId
    || !matchesApplyTaskSubmitPayload(target.submitPayload, target)) return false
  const delivery = await client.query<{ exact: boolean }>(`SELECT job."url" = $3 AND EXISTS (
    SELECT 1 FROM "agent_outbox" AS outbox WHERE outbox."topic" = 'application.submit.dispatch'
      AND outbox."aggregateId" = $4 AND outbox."payload"->>'workerTaskId' = $5
      AND outbox."payload"->'submitPayload' = $6::jsonb) AS "exact"
    FROM "Job" AS job WHERE job."id" = $1 AND job."userId" = $2 LIMIT 2`,
  [scope.jobId, scope.userId, target.submitPayload.applyUrl, scope.sessionId, scope.workerTaskId, JSON.stringify(target.submitPayload)])
  return delivery.rows.length === 1 && delivery.rows[0]?.exact === true
}

/** The binding is returned only after the canonical claim and its proof commit together. */
export async function claimCompletedFillSubmission(
  pool: Pool, scope: Readonly<ApplicationSubmissionStartScope>, target: SubmitOutboxIntent, isCurrent: () => boolean,
): Promise<CompletedFillSubmitReservationBinding> {
  const client = await pool.connect()
  let open = false, commitSent = false, discard = false
  const requireCurrent = () => { if (!isCurrent()) throw new Error("completed_fill_claim_unavailable") }
  try {
    await client.query("BEGIN"); open = true
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", scope.userId])
    requireCurrent()
    if ((await inspectQueuedReviewedSubmissionReadiness(pool, client, scope)).kind !== "ready"
      || !await matchesCompletedFillDelivery(client, scope, target)) throw new Error("completed_fill_claim_unavailable")
    requireCurrent()
    const binding = createCompletedFillSubmitReservationBinding(scope)
    const claim = await withExactSubmissionClientWrite(client, scope, "claim_unattended_submission", () =>
      claimUnattendedSubmissionWithClient(client, scope, scope.workerTaskId))
    if (claim.kind !== "current" || claim.value !== "claimed") throw new Error("completed_fill_claim_unavailable")
    requireCurrent()
    if ((await inspectApprovedReviewedSubmissionStart(pool, client, scope, binding))?.kind !== "approved_reviewed_unreserved") {
      throw new Error("completed_fill_claim_unavailable")
    }
    requireCurrent()
    commitSent = true
    if ((await client.query("COMMIT")).command !== "COMMIT") throw new Error("completed_fill_claim_unavailable")
    open = false
    requireCurrent()
    return binding
  } catch (error: unknown) {
    if (open && !commitSent) {
      const rolledBack = await client.query("ROLLBACK").catch(() => undefined)
      discard = !rolledBack || rolledBack.command !== "ROLLBACK"
    } else if (commitSent && open) discard = true
    throw error
  } finally { client.release(discard || undefined) }
}
