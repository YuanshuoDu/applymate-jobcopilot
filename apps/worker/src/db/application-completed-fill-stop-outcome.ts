import type { Pool, PoolClient } from "pg"
import { withExactAttemptFence } from "../queue/application-submit-fence.js"
import { createPgApprovalStore } from "../runtime/approval/pg-store.js"
import type { ApplicationSubmissionStartScope } from "./application-task-state.js"
import { acquireSourceMaterialFence } from "./source-material-fence.js"
import { readCompletedFillSubmitReservationScope, readReviewedApplicationSubmitMaterial, readReviewedApplicationSubmitSelection,
  type CompletedFillSubmitReservationBinding } from "./reviewed-application-submit-material.js"
import { hasNormallyCompletedApplicationSubmissionTurnWithClient, hasExpectedApplicationSubmissionStartMarkerWithClient } from "./reviewed-application-submit-turn-state.js"
import { hasExactApplicationSubmissionStopBeforeGrantWithClient } from "./application-submission-stop-state.js"
import { restoreStoppedSubmissionJob } from "./reviewed-application-submit-stop.js"
import { markCompletedFillExecutionStoppedWithClient, type CompletedFillLedgerIdentity } from "./application-completed-fill-execution-ledger.js"

export type CompletedFillStopOutcome = "stopped" | "unavailable" | "commit_unknown"
const STOP_MESSAGE = "Application submission was stopped before the request was released."
const COMMON_IDENTITY_INVALID = ["userId", "sessionId", "fillTurnId", "applicationTaskId", "jobId", "constraintHash"]
  .map(key => `(jsonb_typeof("data"->'${key}') IS DISTINCT FROM 'string' OR "data"->>'${key}' = '' OR "data"->>'${key}' ~ '^[[:space:]]|[[:space:]]$')`).join(" OR ")
type TaskRow = { status: string; checkpoint: string | null; workerTaskId: string | null; error: string | null;
  completedAt: Date | null; jobStatus: string; workflowState: string; jobAppliedAt: Date | null }
type AttemptRow = { id: string; userId: string; jobId: string; receiptId: string; constraintHash: string;
  artifactHash: string; state: string; responseRef: string | null; errorCode: string | null }

/** Close only the original completed Fill's exact committed Stop-first attempt. */
export async function settleCompletedFillStop(
  pool: Pool, scope: Readonly<ApplicationSubmissionStartScope>, binding: CompletedFillSubmitReservationBinding,
  ledger?: CompletedFillLedgerIdentity,
): Promise<CompletedFillStopOutcome> {
  const requested = scope
  let bound: Readonly<ApplicationSubmissionStartScope> | null
  try {
    bound = readCompletedFillSubmitReservationScope(binding, scope)
    if (!bound || bound.turnId !== scope.turnId || scope.turnId !== scope.fillTurnId
      || bound.workerTaskId !== scope.workerTaskId || bound.executionId !== scope.executionId) return "unavailable"
  } catch { return "unavailable" }
  scope = bound
  if (ledger) {
    try {
      const keys: readonly (keyof ApplicationSubmissionStartScope)[] = ["userId", "sessionId", "turnId", "fillTurnId", "applicationTaskId",
        "jobId", "approvalId", "constraintHash", "workerTaskId", "executionId"]
      if (!ledger.scope || keys.some(key => ledger!.scope[key] !== scope[key])) return "unavailable"
      ledger = Object.freeze({ ...ledger, scope })
    } catch { return "unavailable" }
  }
  const current = () => {
    try { return readCompletedFillSubmitReservationScope(binding, requested) === bound && requested.turnId === bound!.turnId
      && requested.workerTaskId === bound!.workerTaskId && requested.executionId === bound!.executionId } catch { return false }
  }
  const requireCurrent = () => { if (!current()) throw new Error("completed_fill_stop_unavailable") }
  let client: PoolClient | undefined, open = false, begun = false, commitSent = false, discard = false
  try {
    client = await pool.connect(); requireCurrent(); begun = true
    if ((await client.query("BEGIN")).command !== "BEGIN") throw new Error("completed_fill_stop_unavailable")
    open = true
    requireCurrent()
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", scope.userId])
    requireCurrent()
    await acquireSourceMaterialFence(client, [scope.userId])
    requireCurrent()
    const tx = client
    const fenced = await withExactAttemptFence(tx, scope, () => settleLocked(pool, tx, scope, requireCurrent, ledger))
    requireCurrent()
    if (fenced.kind !== "current" || !fenced.value) {
      const rolledBack = await tx.query("ROLLBACK").catch(() => undefined); open = false
      if (!rolledBack || rolledBack.command !== "ROLLBACK") discard = true
      return "unavailable"
    }
    commitSent = true
    if ((await tx.query("COMMIT")).command !== "COMMIT") { discard = true; return "commit_unknown" }
    open = false
    return current() ? "stopped" : "unavailable"
  } catch {
    if (open && !commitSent) {
      const rolledBack = await client?.query("ROLLBACK").catch(() => undefined)
      discard = !rolledBack || rolledBack.command !== "ROLLBACK"
    } else if (commitSent || (begun && !open)) discard = true
    return commitSent ? "commit_unknown" : "unavailable"
  } finally { try { client?.release(discard || undefined) } catch { /* Do not invent a transaction outcome. */ } }
}

async function settleLocked(pool: Pool, client: PoolClient, scope: Readonly<ApplicationSubmissionStartScope>, requireCurrent: () => void,
  ledger?: CompletedFillLedgerIdentity): Promise<boolean> {
  const task = await client.query<TaskRow>(`SELECT app."status", app."checkpoint", app."workerTaskId", app."error", app."completedAt",
    job."status" AS "jobStatus", job."workflowState", job."appliedAt" AS "jobAppliedAt" FROM "application_tasks" app
    JOIN "Job" job ON job."id"=app."jobId" AND job."userId"=app."userId"
    WHERE app."id"=$1 AND app."userId"=$2 AND app."jobId"=$3 AND app."sessionId"=$4
      AND app."fillTurnId"=$5 AND app."fillTurnSessionId"=$4 AND app."fillTurnUserId"=$2 LIMIT 2`,
  [scope.applicationTaskId, scope.userId, scope.jobId, scope.sessionId, scope.fillTurnId])
  requireCurrent()
  const row = task.rows[0]
  const fresh = row?.status === "filling" && row.checkpoint === "submission_request_started" && row.workflowState === "submitting"
  const replay = row?.status === "failed" && row.checkpoint === "turn_stopped_before_submit" && row.workflowState === "ready_to_apply"
    && row.error === STOP_MESSAGE && row.completedAt instanceof Date && Number.isFinite(row.completedAt.getTime())
  if (task.rows.length !== 1 || !row || row.workerTaskId !== scope.workerTaskId || row.jobStatus !== "saved"
    || row.jobAppliedAt !== null || (!fresh && !replay)) return false
  if (!await hasNormallyCompletedApplicationSubmissionTurnWithClient(client, scope)
    || !await hasExpectedApplicationSubmissionStartMarkerWithClient(client, scope, "boundary")) return false
  requireCurrent()
  const selection = await readReviewedApplicationSubmitSelection(client, scope)
  requireCurrent()
  if (selection.kind !== "selected") return false
  const attempts = await client.query<AttemptRow>(`SELECT "id", "userId", "jobId", "receiptId", "constraintHash", "artifactHash", "state", "responseRef", "errorCode"
    FROM "submission_attempt" WHERE "receiptId"=$1 LIMIT 2 FOR UPDATE`, [scope.approvalId])
  const attempt = attempts.rows[0]
  requireCurrent()
  if (attempts.rows.length !== 1 || !attempt?.id?.trim() || attempt.userId !== scope.userId || attempt.jobId !== scope.jobId
    || attempt.receiptId !== scope.approvalId || attempt.constraintHash !== scope.constraintHash || attempt.responseRef !== null
    || !(fresh && attempt.state === "reserved" && attempt.errorCode === null
      || replay && attempt.state === "failed" && attempt.errorCode === "user_stopped_before_release")) return false
  const approval = await createPgApprovalStore(pool, { userId: scope.userId }).inspectSubmissionInTransaction(client, scope.approvalId, scope)
  requireCurrent()
  if (!approval || approval.id !== scope.approvalId || approval.scopeHash !== scope.constraintHash
    || approval.status !== "consumed" || approval.type !== "submit_application"
    || approval.scope.action !== "submit_application" || approval.scope.userId !== scope.userId || approval.scope.sessionId !== scope.sessionId
    || approval.scope.turnId !== scope.fillTurnId || approval.scope.jobId !== scope.jobId
    || approval.scope.toolCallId !== `application-submit:${scope.applicationTaskId}` || !approval.consumedAt || !approval.decidedAt) return false
  const expires = Date.parse(approval.scope.expiresAt), consumed = Date.parse(approval.consumedAt), decided = Date.parse(approval.decidedAt)
  if (![expires, consumed, decided].every(Number.isFinite) || decided > consumed || consumed >= expires || (!replay && expires <= Date.now())) return false
  if (attempt.artifactHash !== approval.scope.resourceHash) return false
  const material = await readReviewedApplicationSubmitMaterial({ client, identity: scope, sourceTurnId: selection.sourceTurnId,
    currentSource: true, approval: { ...approval.scope, payload: approval.payload } })
  requireCurrent()
  if (!material?.reviewedCoverLetter || material.artifactHash !== attempt.artifactHash
    || !await hasExactApplicationSubmissionStopBeforeGrantWithClient(client, scope)) return false
  requireCurrent()
  const conflicts = await client.query<{ found: boolean }>(`SELECT EXISTS (SELECT 1 FROM "application_task_events" WHERE "taskId"=$1
    AND "type" IN ('submission_execution_settled','submission_evidence_recorded','reviewed_submission_stop_settled')
    AND (jsonb_typeof("data") IS DISTINCT FROM 'object'
      OR ${COMMON_IDENTITY_INVALID} OR "data"->>'constraintHash' !~ '^[a-f0-9]{64}$'
      OR "data"->>'applicationTaskId' IS DISTINCT FROM $1 OR "data"->>'userId' IS DISTINCT FROM $5 OR "data"->>'jobId' IS DISTINCT FROM $6
      OR jsonb_typeof("data"->'approvalId') IS DISTINCT FROM 'string' OR "data"->>'approvalId' = '' OR "data"->>'approvalId' ~ '^[[:space:]]|[[:space:]]$'
      OR jsonb_typeof("data"->'workerTaskId') IS DISTINCT FROM 'string' OR "data"->>'workerTaskId' = '' OR "data"->>'workerTaskId' ~ '^[[:space:]]|[[:space:]]$'
      OR jsonb_typeof("data"->'executionId') IS DISTINCT FROM 'string' OR "data"->>'executionId' = '' OR "data"->>'executionId' ~ '^[[:space:]]|[[:space:]]$'
      OR "data"->>'approvalId'=$2 OR "data"->>'workerTaskId'=$3 OR "data"->>'executionId'=$4)) AS "found"`,
  [scope.applicationTaskId, scope.approvalId, scope.workerTaskId, scope.executionId, scope.userId, scope.jobId])
  requireCurrent()
  if (conflicts.rows.length !== 1 || conflicts.rows[0]?.found !== false) return false
  if (replay) return !ledger || await markCompletedFillExecutionStoppedWithClient(client, ledger, attempt.id, "replay")
  const closed = await client.query(`UPDATE "submission_attempt" SET "state"='failed', "errorCode"='user_stopped_before_release', "updatedAt"=NOW()
    WHERE "id"=$1 AND "userId"=$2 AND "jobId"=$3 AND "receiptId"=$4 AND "constraintHash"=$5 AND "artifactHash"=$6
      AND "state"='reserved' AND "responseRef" IS NULL AND "errorCode" IS NULL RETURNING "id"`,
  [attempt.id, scope.userId, scope.jobId, scope.approvalId, scope.constraintHash, attempt.artifactHash])
  requireCurrent()
  if (closed.rowCount !== 1) throw new Error("completed_fill_stop_attempt_changed")
  if (ledger && !await markCompletedFillExecutionStoppedWithClient(client, ledger, attempt.id, "fresh")) throw new Error("completed_fill_stop_ledger_changed")
  requireCurrent()
  const updated = await client.query(`UPDATE "application_tasks" SET "status"='failed', "checkpoint"='turn_stopped_before_submit',
    "error"=$7, "completedAt"=NOW(), "updatedAt"=NOW() WHERE "id"=$1 AND "userId"=$2 AND "jobId"=$3 AND "sessionId"=$4
      AND "fillTurnId"=$5 AND "fillTurnSessionId"=$4 AND "fillTurnUserId"=$2 AND "workerTaskId"=$6
      AND "status"='filling' AND "checkpoint"='submission_request_started' RETURNING "id"`,
  [scope.applicationTaskId, scope.userId, scope.jobId, scope.sessionId, scope.fillTurnId, scope.workerTaskId, STOP_MESSAGE])
  requireCurrent()
  if (updated.rowCount !== 1) throw new Error("completed_fill_stop_task_changed")
  if (!await restoreStoppedSubmissionJob(client, scope)) throw new Error("completed_fill_stop_job_changed")
  requireCurrent()
  return true
}
