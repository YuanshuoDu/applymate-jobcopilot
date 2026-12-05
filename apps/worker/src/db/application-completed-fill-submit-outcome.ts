import type { Pool, PoolClient } from "pg"
import { applicationSubmissionStopEventId, matchesExactApplicationSubmissionStopAttempt, parseApplicationSubmissionStopRecord } from "@jobcopilot/shared/application-submission-stop-protocol"
import { consumeCompletedFillBrowserResult } from "../queue/application-completed-fill-browser.js"
import { consumeCompletedFillPreparationFailure } from "../queue/application-completed-fill-runner.js"
import { recordApplicationSubmissionEvidence } from "../queue/application-submission-evidence.js"
import { recordSubmissionExecutionSettledWithClient, withExactAttemptFence } from "../queue/application-submit-fence.js"
import { createPgApprovalStore } from "../runtime/approval/pg-store.js"
import { finishApplicationTaskWithClient, type ApplicationSubmissionStartScope } from "./application-task-state.js"
import { hasNormallyCompletedApplicationSubmissionTurnWithClient, hasNormallyCompletedApplicationSubmissionTurnForReplayWithClient,
  hasExpectedApplicationSubmissionStartMarkerWithClient } from "./reviewed-application-submit-turn-state.js"
import { readCompletedFillSubmitReservationScope, readReviewedApplicationSubmitMaterial, readReviewedApplicationSubmitSelection, type CompletedFillSubmitReservationBinding } from "./reviewed-application-submit-material.js"
import { acquireSourceMaterialFence } from "./source-material-fence.js"
import { UNCONFIRMED_SUBMISSION_MESSAGE, updateJobForSubmissionWithClient } from "./submission-guard.js"
import { markCompletedFillExecutionUnknownWithClient, matchesCompletedFillLedgerScope,
  readCompletedFillExecutionForRecoveryWithClient, type CompletedFillLedgerIdentity } from "./application-completed-fill-execution-ledger.js"

export type CompletedFillSubmitOutcome = "submitted" | "uncertain" | "unavailable" | "commit_unknown"
type Input = Readonly<{ kind: "browser" | "preparation"; result: unknown }> | Readonly<{ kind: "replay" }>
type Result = "submitted" | "uncertain"
type Task = { status: string; checkpoint: string | null; workerTaskId: string | null; error: string | null; completedAt: Date | null;
  jobStatus: string; workflowState: string; jobAppliedAt: Date | null }
type Attempt = { id: string; userId: string; jobId: string; receiptId: string; constraintHash: string; artifactHash: string;
  state: string; responseRef: string | null; errorCode: string | null }
const committed = new WeakMap<CompletedFillSubmitReservationBinding, Readonly<{ scope: Readonly<ApplicationSubmissionStartScope>; outcome: Result; marker: boolean }>>()
const IDENTITY_KEYS = ["userId", "sessionId", "fillTurnId", "applicationTaskId", "jobId", "constraintHash", "approvalId", "workerTaskId", "executionId"]
const INVALID_IDENTITY = IDENTITY_KEYS.map(key => `(jsonb_typeof("data"->'${key}') IS DISTINCT FROM 'string' OR "data"->>'${key}' = '' OR "data"->>'${key}' ~ '^[[:space:]]|[[:space:]]$')`).join(" OR ")

/** Close only the original, privately confirmed completed-Fill attempt. */
export async function settleCompletedFillSubmission(
  pool: Pool, scope: Readonly<ApplicationSubmissionStartScope>, binding: CompletedFillSubmitReservationBinding, input: Input,
  ledger?: CompletedFillLedgerIdentity,
): Promise<CompletedFillSubmitOutcome> {
  const requested = scope
  let bound: Readonly<ApplicationSubmissionStartScope> | null
  try {
    bound = readCompletedFillSubmitReservationScope(binding, scope)
    if (!bound || bound.turnId !== scope.turnId || scope.turnId !== scope.fillTurnId
      || bound.workerTaskId !== scope.workerTaskId || bound.executionId !== scope.executionId) return "unavailable"
  } catch { return "unavailable" }
  scope = bound
  if (ledger && !matchesCompletedFillLedgerScope(ledger, scope, ledger.sourceTurnId, ledger.artifactHash)) return "unavailable"
  const current = () => {
    try { return readCompletedFillSubmitReservationScope(binding, requested) === bound && requested.turnId === bound!.turnId
      && requested.workerTaskId === bound!.workerTaskId && requested.executionId === bound!.executionId } catch { return false }
  }
  let desired: Result | "replay"
  const prior = committed.get(binding)
  if (input.kind === "replay") {
    if (!prior || prior.scope !== bound) return "unavailable"
    desired = "replay"
  }
  else if (input.kind === "preparation") {
    if (!consumeCompletedFillPreparationFailure(input.result, binding, scope)) return "unavailable"
    desired = "uncertain"
  } else if (input.kind === "browser") {
    const result = consumeCompletedFillBrowserResult(input.result, binding, scope)
    if (!result || result.state === "stopped") return "unavailable"
    desired = result.state === "acknowledged_and_received" ? "submitted" : "uncertain"
  } else return "unavailable"
  const requireCurrent = () => { if (!current()) throw new Error("completed_fill_outcome_unavailable") }
  let client: PoolClient | undefined, open = false, begun = false, commitSent = false, discard = false
  let result: Readonly<{ outcome: Result; marker: boolean }> | null = null, project = false
  try {
    client = await pool.connect(); requireCurrent(); begun = true
    if ((await client.query("BEGIN")).command !== "BEGIN") throw new Error("completed_fill_outcome_unavailable")
    open = true; requireCurrent()
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", scope.userId]); requireCurrent()
    await acquireSourceMaterialFence(client, [scope.userId]); requireCurrent()
    const tx = client
    const fenced = await withExactAttemptFence(tx, scope, () => settleLocked(pool, tx, scope, desired, prior, requireCurrent, ledger))
    requireCurrent()
    if (fenced.kind !== "current" || !fenced.value) {
      const rolledBack = await tx.query("ROLLBACK").catch(() => undefined); open = false
      if (!rolledBack || rolledBack.command !== "ROLLBACK") discard = true
      return "unavailable"
    }
    result = fenced.value; commitSent = true
    if ((await tx.query("COMMIT")).command !== "COMMIT") { discard = true; return "commit_unknown" }
    open = false
    if (!current()) return "unavailable"
    if (desired !== "replay") committed.set(binding, Object.freeze({ scope, ...result }))
    project = result.outcome === "submitted" && desired !== "replay"
  } catch {
    if (open && !commitSent) {
      const rolledBack = await client?.query("ROLLBACK").catch(() => undefined)
      discard = !rolledBack || rolledBack.command !== "ROLLBACK"
    } else if (commitSent || (begun && !open)) discard = true
    return commitSent ? "commit_unknown" : "unavailable"
  } finally { try { client?.release(discard || undefined) } catch { /* Do not invent a transaction outcome. */ } }
  if (project) { try { await recordApplicationSubmissionEvidence(pool, scope) } catch { /* Optional read model. */ } }
  return current() ? result?.outcome ?? "unavailable" : "unavailable"
}

async function settleLocked(pool: Pool, client: PoolClient, scope: Readonly<ApplicationSubmissionStartScope>, desired: Result | "replay", prior: Readonly<{ outcome: Result; marker: boolean }> | undefined, check: () => void,
  ledger?: CompletedFillLedgerIdentity): Promise<Readonly<{ outcome: Result; marker: boolean }> | null> {
  const tasks = await client.query<Task>(`SELECT app."status", app."checkpoint", app."workerTaskId", app."error", app."completedAt",
    job."status" AS "jobStatus", job."workflowState", job."appliedAt" AS "jobAppliedAt" FROM "application_tasks" app
    JOIN "Job" job ON job."id"=app."jobId" AND job."userId"=app."userId"
    WHERE app."id"=$1 AND app."userId"=$2 AND app."jobId"=$3 AND app."sessionId"=$4
      AND app."fillTurnId"=$5 AND app."fillTurnSessionId"=$4 AND app."fillTurnUserId"=$2 LIMIT 2`,
  [scope.applicationTaskId, scope.userId, scope.jobId, scope.sessionId, scope.fillTurnId])
  check()
  const task = tasks.rows[0]
  if (tasks.rows.length !== 1 || !task || task.workerTaskId !== scope.workerTaskId) return null
  const fresh = task.status === "filling" && ["browser_active", "submission_request_started"].includes(task.checkpoint ?? "")
    && task.jobStatus === "saved" && task.workflowState === "submitting" && task.jobAppliedAt === null
  const submitted = task.status === "submitted" && task.checkpoint === "submission_verified" && task.error === null
    && task.completedAt instanceof Date && Number.isFinite(task.completedAt.getTime()) && task.jobStatus === "applied"
    && task.workflowState === "submitted" && task.jobAppliedAt instanceof Date && Number.isFinite(task.jobAppliedAt.getTime())
  const uncertain = task.status === "waiting_for_user" && task.checkpoint === "submission_uncertain"
    && task.error === UNCONFIRMED_SUBMISSION_MESSAGE && task.completedAt === null && task.jobStatus === "saved"
    && task.workflowState === "submitting" && task.jobAppliedAt === null
  if (desired === "replay" ? !submitted && !uncertain : !fresh) return null
  const outcome: Result = desired === "replay" ? (submitted ? "submitted" : "uncertain") : desired
  const marker = desired === "replay" ? prior!.marker : task.checkpoint !== "browser_active"
  if (desired === "replay" && prior?.outcome !== outcome) return null
  if (outcome === "submitted" && !marker) return null
  const completed = desired === "replay" ? hasNormallyCompletedApplicationSubmissionTurnForReplayWithClient : hasNormallyCompletedApplicationSubmissionTurnWithClient
  if (!await completed(client, scope)
    || !await hasExpectedApplicationSubmissionStartMarkerWithClient(client, scope, marker ? "boundary" : "marker")) return null
  check()
  const selection = await readReviewedApplicationSubmitSelection(client, scope); check()
  if (selection.kind !== "selected") return null
  const attempts = await client.query<Attempt>(`SELECT "id", "userId", "jobId", "receiptId", "constraintHash", "artifactHash", "state", "responseRef", "errorCode"
    FROM "submission_attempt" WHERE "receiptId"=$1 LIMIT 2 FOR UPDATE`, [scope.approvalId]); check()
  const attempt = attempts.rows[0]
  if (attempts.rows.length > 1 || (marker && !attempt) || (!marker && attempt)) return null
  if (attempt && (!attempt.id?.trim() || attempt.userId !== scope.userId || attempt.jobId !== scope.jobId
    || attempt.receiptId !== scope.approvalId || attempt.constraintHash !== scope.constraintHash)) return null
  if (outcome === "submitted" && (!attempt || attempt.state !== "submitted" || attempt.responseRef !== `application:${scope.applicationTaskId}` || attempt.errorCode !== null)) return null
  if (outcome === "uncertain" && attempt && (attempt.responseRef !== null || !(attempt.state === "reserved" && attempt.errorCode === null
    || attempt.state === "failed" && typeof attempt.errorCode === "string" && !!attempt.errorCode.trim()))) return null
  const approval = await createPgApprovalStore(pool, { userId: scope.userId }).inspectSubmissionInTransaction(client, scope.approvalId, scope); check()
  if (!approval || approval.id !== scope.approvalId || approval.scopeHash !== scope.constraintHash || approval.type !== "submit_application"
    || approval.scope.action !== "submit_application" || approval.scope.userId !== scope.userId || approval.scope.sessionId !== scope.sessionId
    || approval.scope.turnId !== scope.fillTurnId || approval.scope.jobId !== scope.jobId
    || approval.scope.toolCallId !== `application-submit:${scope.applicationTaskId}` || !approval.decidedAt
    || (marker ? approval.status !== "consumed" || !approval.consumedAt : approval.status !== "approved" || !!approval.consumedAt)) return null
  const expires = Date.parse(approval.scope.expiresAt), decided = Date.parse(approval.decidedAt)
  const consumed = approval.consumedAt ? Date.parse(approval.consumedAt) : decided
  if (![expires, consumed, decided].every(Number.isFinite) || decided > consumed || consumed >= expires
    || (desired !== "replay" && expires <= Date.now()) || (attempt && attempt.artifactHash !== approval.scope.resourceHash)) return null
  const material = await readReviewedApplicationSubmitMaterial({ client, identity: scope, sourceTurnId: selection.sourceTurnId,
    currentSource: true, approval: { ...approval.scope, payload: approval.payload } }); check()
  if (!material?.reviewedCoverLetter || material.artifactHash !== approval.scope.resourceHash
    || (ledger && (ledger.sourceTurnId !== selection.sourceTurnId || ledger.artifactHash !== material.artifactHash))) return null
  if (!await protocolIsSafe(client, scope, outcome, marker)) return null
  check()
  const eventData = { executionId: scope.executionId, workerTaskId: scope.workerTaskId, applicationTaskId: scope.applicationTaskId,
    userId: scope.userId, jobId: scope.jobId, sessionId: scope.sessionId, fillTurnId: scope.fillTurnId,
    approvalId: scope.approvalId, constraintHash: scope.constraintHash }
  const starts = await client.query<{ id: string }>(`SELECT "id" FROM "application_task_events" WHERE "taskId"=$1
    AND "type"='submission_execution_started' AND "id" <> $2 AND (jsonb_typeof("data") IS DISTINCT FROM 'object'
      OR ${INVALID_IDENTITY} OR "data"->>'constraintHash' !~ '^[a-f0-9]{64}$'
      OR "actor" IS DISTINCT FROM 'worker' OR "body" IS DISTINCT FROM 'Submit execution started'
      OR CASE WHEN jsonb_typeof("data")='object' THEN "data" - ARRAY['executionId','workerTaskId','applicationTaskId','userId','jobId','sessionId','fillTurnId','approvalId','constraintHash'] <> '{}'::jsonb ELSE true END
      OR "data"->>'applicationTaskId' IS DISTINCT FROM $1 OR "data"->>'userId' IS DISTINCT FROM $6 OR "data"->>'jobId' IS DISTINCT FROM $7
      OR "data"->>'approvalId'=$3 OR "data"->>'workerTaskId'=$4 OR "data"->>'executionId'=$5) LIMIT 1 FOR UPDATE`,
  [scope.applicationTaskId, `evt_${scope.executionId}`, scope.approvalId, scope.workerTaskId, scope.executionId, scope.userId, scope.jobId])
  if (starts.rows.length !== 0) return null
  const related = `(jsonb_typeof("data") IS DISTINCT FROM 'object' OR ${INVALID_IDENTITY}
    OR "data"->>'constraintHash' !~ '^[a-f0-9]{64}$' OR "data"->>'applicationTaskId' IS DISTINCT FROM $1
    OR "data"->>'userId' IS DISTINCT FROM $6 OR "data"->>'jobId' IS DISTINCT FROM $7
    OR "data"->>'approvalId'=$3 OR "data"->>'workerTaskId'=$4 OR "data"->>'executionId'=$5)`
  const settled = await client.query<{ actor: string; body: string; exact: boolean }>(`SELECT "actor", "body", "data"=$2::jsonb AS "exact" FROM "application_task_events"
    WHERE "taskId"=$1 AND "type"='submission_execution_settled' AND ${related} LIMIT 2 FOR UPDATE`,
  [scope.applicationTaskId, JSON.stringify(eventData), scope.approvalId, scope.workerTaskId, scope.executionId, scope.userId, scope.jobId])
  const stop = await client.query<{ id: string }>(`SELECT "id" FROM "application_task_events" WHERE "taskId"=$1
    AND "type" IN ('reviewed_submission_stopped_before_release','reviewed_submission_stop_settled') AND ("data"=$2::jsonb OR ${related}) LIMIT 1 FOR UPDATE`,
  [scope.applicationTaskId, JSON.stringify(eventData), scope.approvalId, scope.workerTaskId, scope.executionId, scope.userId, scope.jobId])
  check()
  if (stop.rows.length || (desired === "replay" && marker
    ? settled.rows.length !== 1 || settled.rows[0]?.actor !== "worker" || settled.rows[0]?.body !== "Submit execution settled" || settled.rows[0]?.exact !== true
    : settled.rows.length !== 0)) return null
  if (desired === "replay") return { outcome, marker }
  if (ledger && outcome === "submitted" && !await hasExactGrantedExecution(client, ledger, attempt?.id ?? "")) return null
  if (ledger && outcome === "uncertain" && !await markCompletedFillExecutionUnknownWithClient(client, ledger)) return null
  check()
  if (outcome === "submitted") {
    if (!await updateJobForSubmissionWithClient(client, scope, { status: "applied", workflowState: "submitted", applied: true, expectedWorkflowStates: ["submitting"] })) throw new Error("completed_fill_job_changed")
    check()
  }
  if (!await finishApplicationTaskWithClient(client, scope.applicationTaskId, outcome === "submitted" ? "submitted" : "waiting_for_user",
    outcome === "submitted" ? "submission_verified" : "submission_uncertain", outcome === "submitted" ? null : UNCONFIRMED_SUBMISSION_MESSAGE, "submit", scope)) throw new Error("completed_fill_task_changed")
  check()
  if (marker && !await recordSubmissionExecutionSettledWithClient(client, scope)) throw new Error("completed_fill_settlement_changed")
  check()
  return { outcome, marker }
}

/** Observes the same committed grant and attempt while the exact Task is still filling. */
async function hasExactGrantedExecution(client: PoolClient, ledger: CompletedFillLedgerIdentity, attemptId: string): Promise<boolean> {
  const { executionId: _executionId, ...scope } = ledger.scope
  const read = await readCompletedFillExecutionForRecoveryWithClient(client, { ledgerId: ledger.ledgerId, generation: ledger.generation,
    sourceTurnId: ledger.sourceTurnId, artifactHash: ledger.artifactHash, dispatchKey: ledger.dispatchKey, scope })
  return read?.state === "granted" && read.attemptId === attemptId && read.identity.scope.executionId === ledger.scope.executionId
    && read.identity.queueLeaseHash === ledger.queueLeaseHash
}

/** Reject ambiguous Stop records and any Stop, including duplicates or foreign identities. */
async function protocolIsSafe(client: PoolClient, scope: Readonly<ApplicationSubmissionStartScope>, outcome: Result, marker: boolean): Promise<boolean> {
  const rows = await client.query<{ id: string; actor: string; body: string; data: unknown }>(`SELECT "id", "actor", "body", "data" FROM "application_task_events"
    WHERE "taskId"=$1 AND "type"='submission_stop_protocol' AND (jsonb_typeof("data") IS DISTINCT FROM 'object'
      OR ${INVALID_IDENTITY} OR jsonb_typeof("data"->'receiptId') IS DISTINCT FROM 'string'
      OR "data"->>'schemaVersion' IS DISTINCT FROM 'agent-harness.v2.application-submission-stop.v1'
      OR COALESCE("data"->>'stage','') NOT IN ('armed','dispatch_granted','stop_requested')
      OR "actor" IS DISTINCT FROM CASE WHEN "data"->>'stage'='stop_requested' THEN 'user' ELSE 'worker' END
      OR "body" IS DISTINCT FROM 'Application submission Stop protocol state recorded.'
      OR CASE WHEN jsonb_typeof("data")='object' THEN "data" - ARRAY['schemaVersion','stage','sessionId','fillTurnId','applicationTaskId','userId','jobId','approvalId','receiptId','constraintHash','workerTaskId','executionId'] <> '{}'::jsonb ELSE true END
      OR "data"->>'receiptId' IS DISTINCT FROM "data"->>'approvalId' OR "data"->>'constraintHash' !~ '^[a-f0-9]{64}$'
      OR "data"->>'applicationTaskId' IS DISTINCT FROM $1 OR "data"->>'userId' IS DISTINCT FROM $5 OR "data"->>'jobId' IS DISTINCT FROM $6
      OR "data"->>'approvalId'=$2 OR "data"->>'workerTaskId'=$3 OR "data"->>'executionId'=$4) LIMIT 4 FOR UPDATE`,
  [scope.applicationTaskId, scope.approvalId, scope.workerTaskId, scope.executionId, scope.userId, scope.jobId])
  if (rows.rows.length > 2 || (!marker && rows.rows.length)) return false
  const attempt = { ...scope, receiptId: scope.approvalId }
  const stages = new Set<string>()
  for (const row of rows.rows) {
    const record = parseApplicationSubmissionStopRecord(row.data)
    if (!record || record.stage === "stop_requested" || !matchesExactApplicationSubmissionStopAttempt(record, attempt)
      || row.actor !== "worker" || row.body !== "Application submission Stop protocol state recorded."
      || row.id !== applicationSubmissionStopEventId(attempt, record.stage) || stages.has(record.stage)) return false
    stages.add(record.stage)
  }
  if (stages.has("dispatch_granted") && !stages.has("armed")) return false
  return outcome !== "submitted" || (stages.size === 2 && stages.has("armed") && stages.has("dispatch_granted"))
}
