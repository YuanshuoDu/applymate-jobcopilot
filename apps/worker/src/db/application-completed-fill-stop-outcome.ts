import type { Pool, PoolClient } from "pg"
import { withExactAttemptFence } from "../queue/application-submit-fence.js"
import { createPgApprovalStore } from "../runtime/approval/pg-store.js"
import type { SubmissionAttempt } from "./application-submit-repo.js"
import { hasExactApplicationSubmissionStopBeforeGrantWithClient } from "./application-submission-stop-state.js"
import type { ApplicationSubmissionStartScope } from "./application-task-state.js"
import {
  readCompletedFillSubmitReservationScope, readReviewedApplicationSubmitMaterial, readReviewedApplicationSubmitSelection,
  type CompletedFillSubmitReservationBinding,
} from "./reviewed-application-submit-material.js"
import {
  STOPPED_BEFORE_SUBMISSION_MESSAGE, writeStoppedSubmissionTaskAndJobWithClient,
} from "./reviewed-application-submit-stop.js"
import { hasNormallyCompletedApplicationSubmissionTurnWithClient } from "./reviewed-application-submit-turn-state.js"
import { acquireSourceMaterialFence } from "./source-material-fence.js"

export type CompletedFillSubmissionStopOutcome = "settled" | "duplicate" | "unavailable"

type AttemptRow = Pick<SubmissionAttempt,
  "id" | "userId" | "jobId" | "receiptId" | "constraintHash" | "artifactHash" | "state" | "responseRef" | "errorCode">
type TaskJobRow = Readonly<{
  status: string
  checkpoint: string | null
  workerTaskId: string | null
  completedAt: Date | null
  error: string | null
  jobStatus: string
  workflowState: string
  appliedAt: Date | null
}>

async function readStopTargetState(client: PoolClient, scope: ApplicationSubmissionStartScope): Promise<"started" | "stopped" | null> {
  const rows = await client.query<TaskJobRow>(
    `SELECT task."status", task."checkpoint", task."workerTaskId", task."completedAt", task."error",
       job."status" AS "jobStatus", job."workflowState", job."appliedAt"
     FROM "application_tasks" task JOIN "Job" job ON job."id" = task."jobId" AND job."userId" = task."userId"
     WHERE task."id" = $1 AND task."userId" = $2 AND task."jobId" = $3 AND task."sessionId" = $4
       AND task."fillTurnId" = $5 AND task."fillTurnSessionId" = $4 AND task."fillTurnUserId" = $2 LIMIT 2`,
    [scope.applicationTaskId, scope.userId, scope.jobId, scope.sessionId, scope.fillTurnId],
  )
  const row = rows.rows[0]
  if (rows.rows.length !== 1 || !row || row.workerTaskId !== scope.workerTaskId || row.jobStatus !== "saved" || row.appliedAt !== null) return null
  if (row.status === "filling" && row.checkpoint === "submission_request_started" && row.workflowState === "submitting") return "started"
  if (row.status === "failed" && row.checkpoint === "turn_stopped_before_submit" && row.workflowState === "ready_to_apply"
    && row.error === STOPPED_BEFORE_SUBMISSION_MESSAGE && row.completedAt instanceof Date && Number.isFinite(row.completedAt.getTime())) return "stopped"
  return null
}

async function readStopReservation(
  pool: Pool, client: PoolClient, scope: ApplicationSubmissionStartScope, sourceTurnId: string,
): Promise<AttemptRow | null> {
  const rows = await client.query<AttemptRow>(
    `SELECT "id", "userId", "jobId", "receiptId", "constraintHash", "artifactHash", "state", "responseRef", "errorCode"
     FROM "submission_attempt" WHERE "receiptId" = $1 AND "userId" = $2 AND "jobId" = $3 LIMIT 2 FOR UPDATE`,
    [scope.approvalId, scope.userId, scope.jobId],
  )
  const attempt = rows.rows[0]
  if (rows.rows.length !== 1 || typeof attempt?.id !== "string" || !attempt.id.trim()
    || attempt.userId !== scope.userId || attempt.jobId !== scope.jobId || attempt.receiptId !== scope.approvalId
    || attempt.constraintHash !== scope.constraintHash || attempt.responseRef !== null
    || typeof attempt.artifactHash !== "string" || !/^[a-f0-9]{64}$/.test(attempt.artifactHash)) return null
  const reserved = attempt.state === "reserved" && attempt.errorCode === null
  const failed = attempt.state === "failed" && typeof attempt.errorCode === "string" && !!attempt.errorCode.trim()
  if (!reserved && !failed) return null

  const approval = await createPgApprovalStore(pool, { userId: scope.userId }).inspectSubmissionInTransaction(client, scope.approvalId, scope)
  if (!approval || approval.status !== "consumed" || approval.scope.toolCallId !== "application-submit:" + scope.applicationTaskId
    || approval.scope.resourceHash !== attempt.artifactHash || !approval.consumedAt) return null
  const consumedAt = Date.parse(approval.consumedAt)
  if (!(Date.parse(approval.decidedAt ?? "") <= consumedAt && consumedAt < Date.parse(approval.scope.expiresAt))) return null
  const material = await readReviewedApplicationSubmitMaterial({
    client, identity: scope, sourceTurnId, currentSource: false, approval: { ...approval.scope, payload: approval.payload },
  })
  return material?.artifactHash === attempt.artifactHash ? attempt : null
}

async function hasConflictingSuccess(client: PoolClient, scope: ApplicationSubmissionStartScope, attempt: AttemptRow): Promise<boolean> {
  const result = await client.query(
    `SELECT "id" FROM "application_task_events" WHERE "taskId" = $1
       AND ("type" = 'submitted' OR ("type" = 'submission_evidence_recorded' AND (
         "data"->>'approvalId' = $2 OR "data"->>'workerTaskId' = $3 OR "data"->>'executionId' = $4 OR "data"->>'attemptId' = $5)))
     LIMIT 1`,
    [scope.applicationTaskId, scope.approvalId, scope.workerTaskId, scope.executionId, attempt.id],
  )
  return result.rows.length !== 0
}

async function settleUnderOwnerLock(
  pool: Pool, client: PoolClient, scope: ApplicationSubmissionStartScope,
): Promise<CompletedFillSubmissionStopOutcome> {
  if (!await hasNormallyCompletedApplicationSubmissionTurnWithClient(client, scope)) return "unavailable"
  const selection = await readReviewedApplicationSubmitSelection(client, scope)
  if (selection.kind !== "selected") return "unavailable"
  const target = await readStopTargetState(client, scope)
  if (!target) return "unavailable"
  const attempt = await readStopReservation(pool, client, scope, selection.sourceTurnId)
  if (!attempt || !await hasExactApplicationSubmissionStopBeforeGrantWithClient(client, scope)
    || await hasConflictingSuccess(client, scope, attempt)) return "unavailable"
  if (target === "stopped") return "duplicate"

  await writeStoppedSubmissionTaskAndJobWithClient(client, scope)
  return "settled"
}

/** Private settlement entry after the stopped route and typed submission have joined. */
export async function settleCompletedFillSubmissionStop(
  pool: Pool, scope: ApplicationSubmissionStartScope, binding: CompletedFillSubmitReservationBinding,
): Promise<CompletedFillSubmissionStopOutcome> {
  try {
    const bound = readCompletedFillSubmitReservationScope(binding, scope)
    if (!bound || scope.turnId !== bound.turnId || scope.workerTaskId !== bound.workerTaskId
      || scope.executionId !== bound.executionId) return "unavailable"

    const client = await pool.connect()
    let committing = false
    let discard = true
    try {
      await client.query("BEGIN")
      await client.query("SELECT set_config($1, $2, true)", ["app.user_id", bound.userId])
      await acquireSourceMaterialFence(client, [bound.userId])
      const result = await withExactAttemptFence(client, bound, () => settleUnderOwnerLock(pool, client, bound))
      committing = true
      if ((await client.query("COMMIT")).command !== "COMMIT") throw new Error("reviewed_submission_stop_commit_unconfirmed")
      discard = false
      return result.kind === "current" ? result.value : "unavailable"
    } catch {
      const rollback = await client.query("ROLLBACK").catch(() => undefined)
      discard = committing || rollback?.command !== "ROLLBACK"
      return "unavailable"
    } finally {
      client.release(discard || undefined)
    }
  } catch {
    return "unavailable"
  }
}
