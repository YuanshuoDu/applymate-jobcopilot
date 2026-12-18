import type { Pool, PoolClient } from "pg"
import type { CompletedFillBrowserResult } from "../queue/application-completed-fill-browser.js"
import { recordApplicationSubmissionEvidence } from "../queue/application-submission-evidence.js"
import { recordSubmissionExecutionSettledWithClient, withExactAttemptFence } from "../queue/application-submit-fence.js"
import { createPgApprovalStore } from "../runtime/approval/pg-store.js"
import { markCompletedFillExecutionUnknownWithClient, matchesCompletedFillLedgerScope, type CompletedFillLedgerIdentity } from "./application-completed-fill-execution-ledger.js"
import { readExactApplicationSubmissionStopDispositionWithClient } from "./application-submission-stop-state.js"
import { finishClaimedApplicationTaskWithClient, type ApplicationSubmissionStartScope } from "./application-task-state.js"
import { readCompletedFillSubmitReservationScope, readReviewedApplicationSubmitSelection, type CompletedFillSubmitReservationBinding } from "./reviewed-application-submit-material.js"
import { STOPPED_BEFORE_SUBMISSION_MESSAGE } from "./reviewed-application-submit-stop.js"
import { hasExpectedApplicationSubmissionStartMarkerWithClient, hasNormallyCompletedApplicationSubmissionTurnWithClient } from "./reviewed-application-submit-turn-state.js"
import { acquireSourceMaterialFence } from "./source-material-fence.js"
import { UNCONFIRMED_SUBMISSION_MESSAGE, updateJobForSubmissionWithClient } from "./submission-guard.js"

export type CompletedFillSubmitSettlement =
  | Readonly<{ state: "submitted" | "submission_uncertain"; written: boolean }>
  | Readonly<{ state: "stopped"; written: false }>
  | Readonly<{ state: "unchanged"; reason: "stop_recorded" | "submitted_attempt" | "submission_evidence" }>
  | Readonly<{ state: "unavailable" | "commit_uncertain" }>

type BrowserOutcome = CompletedFillBrowserResult & { state: "acknowledged_and_received" | "uncertain" }
type Owners = {
  status: string; checkpoint: string | null; workerTaskId: string | null; error: string | null; completed: boolean
  jobStatus: string; workflowState: string; applied: boolean
}
type Attempt = {
  id: string; userId: string; jobId: string; receiptId: string; constraintHash: string
  artifactHash: string; state: string; responseRef: string | null; errorCode: string | null
}
const unavailable = { state: "unavailable" } as const
const commitUncertain = { state: "commit_uncertain" } as const
const activeSettlements = new WeakMap<CompletedFillSubmitReservationBinding, "in_progress" | "commit_uncertain">()

/** Private staged settlement. Stop terminalization belongs to the dedicated exact Stop writer. */
export async function settleCompletedFillSubmissionOutcome(
  pool: Pool, scope: ApplicationSubmissionStartScope, completedFillBinding: CompletedFillSubmitReservationBinding,
  outcome: CompletedFillBrowserResult, ledger?: CompletedFillLedgerIdentity,
): Promise<CompletedFillSubmitSettlement> {
  const bound = readCompletedFillSubmitReservationScope(completedFillBinding, scope)
  if (!bound || bound.turnId !== scope.turnId || bound.executionId !== scope.executionId || bound.workerTaskId !== scope.workerTaskId
    || (outcome?.state !== "acknowledged_and_received" && outcome?.state !== "uncertain")) return unavailable
  if (outcome.state === "uncertain" && (typeof outcome.dispatchAcknowledged !== "boolean" || typeof outcome.receiptVerified !== "boolean")) return unavailable
  const disposition: BrowserOutcome = outcome.state === "uncertain" ? { ...outcome } : { state: outcome.state }
  const active = activeSettlements.get(completedFillBinding)
  if (active) return active === "commit_uncertain" ? commitUncertain : unavailable
  activeSettlements.set(completedFillBinding, "in_progress")

  let client: PoolClient | undefined
  let phase: "begin" | "open" | "commit" | "rollback" = "begin"
  let discard = false
  let resolution: CompletedFillSubmitSettlement
  try {
    client = await pool.connect()
    await client.query("BEGIN")
    phase = "open"
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", bound.userId])
    await acquireSourceMaterialFence(client, [bound.userId])
    const tenantClient = client
    const exact = await withExactAttemptFence(tenantClient, bound, () => settleWithClient(pool, tenantClient, bound, disposition, ledger))
    resolution = exact.kind === "current" ? exact.value : unavailable
    if ("written" in resolution && resolution.written) {
      phase = "commit"
      if ((await client.query("COMMIT")).command !== "COMMIT") throw new Error("Unconfirmed staged settlement commit")
    } else {
      phase = "rollback"
      await client.query("ROLLBACK")
    }
  } catch {
    // A lost COMMIT response supplies no authority for another write or projection.
    if (phase === "open" && client) {
      try { await client.query("ROLLBACK") } catch { discard = true }
    } else discard = true
    if (phase === "commit") {
      activeSettlements.set(completedFillBinding, "commit_uncertain")
      return commitUncertain
    }
    return unavailable
  } finally {
    if (activeSettlements.get(completedFillBinding) === "in_progress") activeSettlements.delete(completedFillBinding)
    try { client?.release(discard) } catch { /* Releasing a client cannot change the confirmed result. */ }
  }

  if (resolution.state === "submitted" && resolution.written) {
    try { await recordApplicationSubmissionEvidence(pool, bound) } catch { /* The local read model is best effort. */ }
  }
  return resolution
}

async function settleWithClient(
  pool: Pool, client: PoolClient, scope: Readonly<ApplicationSubmissionStartScope>, outcome: BrowserOutcome,
  ledger?: CompletedFillLedgerIdentity,
): Promise<CompletedFillSubmitSettlement> {
  const owners = await readOwners(client, scope)
  if (!owners || !await hasNormallyCompletedApplicationSubmissionTurnWithClient(client, scope)) return unavailable
  const selection = await readReviewedApplicationSubmitSelection(client, scope)
  if (selection.kind !== "selected" || (ledger && !matchesCompletedFillLedgerScope(ledger, scope, selection.sourceTurnId, ledger.artifactHash))) return unavailable
  const attempt = await readAuthorizedAttempt(pool, client, scope, ledger?.artifactHash)
  if (attempt === undefined) return unavailable
  if (ledger && attempt && attempt.artifactHash !== ledger.artifactHash) return unavailable

  const marker = await hasExpectedApplicationSubmissionStartMarkerWithClient(client, scope, "boundary")
  if (!marker && !await hasNoStartMarker(client, scope)) return unavailable
  const stop = await readExactApplicationSubmissionStopDispositionWithClient(client, scope)
  const stageRequiresMarker = stop !== "missing"
  if (stop === "conflict" || marker !== stageRequiresMarker) return unavailable
  const settlement = await readSettlement(client, scope)
  if (settlement === "conflict") return unavailable

  const submittedAttempt = attempt?.state === "submitted" && attempt.responseRef === `application:${scope.applicationTaskId}`
    && attempt.errorCode === null
  const noSubmission = !attempt || (["reserved", "failed"].includes(attempt.state) && attempt.responseRef === null)
  const eligibleJob = owners.jobStatus === "saved" && owners.workflowState === "submitting" && !owners.applied
  if (settlement === "exact") {
    return marker && stop === "granted" && submittedAttempt && owners.status === "submitted"
      && owners.checkpoint === "submission_verified" && owners.completed && owners.error === null
      && owners.jobStatus === "applied" && owners.workflowState === "submitted" && owners.applied
      ? { state: "submitted", written: false } : unavailable
  }
  if (await hasProtectedSubmissionEvidence(client, scope, attempt)) return { state: "unchanged", reason: "submission_evidence" }
  if (stop === "recorded") {
    if (!marker || !attempt || !noSubmission) return unavailable
    if (owners.status === "failed" && owners.checkpoint === "turn_stopped_before_submit" && owners.completed
      && owners.error === STOPPED_BEFORE_SUBMISSION_MESSAGE && owners.jobStatus === "saved"
      && owners.workflowState === "ready_to_apply" && !owners.applied) return { state: "stopped", written: false }
    return eligibleJob && owners.status === "filling" && owners.checkpoint === "submission_request_started" && !owners.completed
      ? { state: "unchanged", reason: "stop_recorded" } : unavailable
  }
  if (!eligibleJob || owners.completed) return unavailable

  const inFlight = owners.status === "filling" && owners.checkpoint === (marker ? "submission_request_started" : "browser_active")
  const acknowledged = outcome.state === "acknowledged_and_received" || outcome.dispatchAcknowledged
  if (acknowledged && (!marker || stop !== "granted")) return unavailable
  if (outcome.state === "uncertain" && outcome.receiptVerified && !acknowledged) return unavailable
  if (outcome.state === "acknowledged_and_received" && submittedAttempt) {
    if (!inFlight) return unavailable
    if (!await updateJobForSubmissionWithClient(client, scope, {
      status: "applied", workflowState: "submitted", applied: true, expectedWorkflowStates: ["submitting"],
    }) || !await finishClaimedApplicationTaskWithClient(client, scope, "submitted")
      || !await recordSubmissionExecutionSettledWithClient(client, scope)) throw new Error("Incomplete staged submission settlement")
    return { state: "submitted", written: true }
  }

  if (submittedAttempt && marker && stop === "granted") return { state: "unchanged", reason: "submitted_attempt" }
  if (!noSubmission || (marker && !attempt)) return unavailable
  if (owners.status === "waiting_for_user" && owners.checkpoint === "submission_uncertain" && owners.error === UNCONFIRMED_SUBMISSION_MESSAGE) {
    return { state: "submission_uncertain", written: false }
  }
  if (!inFlight) return unavailable
  if (!await finishClaimedApplicationTaskWithClient(client, scope, "uncertain")) throw new Error("Incomplete staged uncertainty settlement")
  if (ledger && !await markCompletedFillExecutionUnknownWithClient(client, ledger)) throw new Error("Incomplete private uncertainty settlement")
  return { state: "submission_uncertain", written: true }
}

async function readOwners(client: PoolClient, scope: ApplicationSubmissionStartScope): Promise<Owners | null> {
  const { rows } = await client.query<Owners>(`SELECT task."status", task."checkpoint", task."workerTaskId",
    task."error", task."completedAt" IS NOT NULL AS "completed", job."status" AS "jobStatus",
    job."workflowState", job."appliedAt" IS NOT NULL AS "applied"
    FROM "application_tasks" task JOIN "Job" job ON job."id" = task."jobId" AND job."userId" = task."userId"
    WHERE task."id" = $1 AND task."userId" = $2 AND task."jobId" = $3 AND task."sessionId" = $4
      AND task."fillTurnId" = $5 AND task."fillTurnSessionId" = $4 AND task."fillTurnUserId" = $2 LIMIT 2`,
  [scope.applicationTaskId, scope.userId, scope.jobId, scope.sessionId, scope.fillTurnId])
  return rows.length === 1 && rows[0]?.workerTaskId === scope.workerTaskId ? rows[0] : null
}

/** Receipt identity and artifact hash come from the already-reserved attempt, under the canonical lock order. */
async function readAuthorizedAttempt(
  pool: Pool, client: PoolClient, scope: ApplicationSubmissionStartScope, expectedArtifactHash?: string,
): Promise<Attempt | null | undefined> {
  const { rows } = await client.query<Attempt>(`SELECT "id", "userId", "jobId", "receiptId", "constraintHash", "artifactHash", "state", "responseRef", "errorCode"
    FROM "submission_attempt" WHERE "receiptId" = $1 LIMIT 2 FOR UPDATE`, [scope.approvalId])
  const attempt = rows[0]
  if (rows.length > 1 || (attempt && (!attempt.id?.trim() || attempt.userId !== scope.userId || attempt.jobId !== scope.jobId
    || attempt.receiptId !== scope.approvalId || attempt.constraintHash !== scope.constraintHash))) return undefined
  const approval = await createPgApprovalStore(pool, { userId: scope.userId }).inspectSubmissionInTransaction(client, scope.approvalId, scope)
  const payload = approval?.payload as { applicationTaskId?: unknown; jobId?: unknown } | null | undefined
  if (!approval || approval.scope.toolCallId !== `application-submit:${scope.applicationTaskId}` || approval.type !== "submit_application"
    || payload?.applicationTaskId !== scope.applicationTaskId || payload.jobId !== scope.jobId) return undefined
  if (expectedArtifactHash && approval.scope.resourceHash !== expectedArtifactHash) return undefined
  if (!attempt) return approval.status === "approved" && approval.consumedAt === null ? null : undefined
  const consumed = Date.parse(approval.consumedAt ?? "")
  return approval.status === "consumed" && Date.parse(approval.decidedAt ?? "") <= consumed && consumed < Date.parse(approval.scope.expiresAt)
    && /^[a-f0-9]{64}$/.test(approval.scope.resourceHash) && attempt.artifactHash === approval.scope.resourceHash ? attempt : undefined
}

async function hasNoStartMarker(client: PoolClient, scope: ApplicationSubmissionStartScope): Promise<boolean> {
  if (!await hasExpectedApplicationSubmissionStartMarkerWithClient(client, scope, "marker")) return false
  const { rows } = await client.query('SELECT "id" FROM "application_task_events" WHERE "id" = $1', [`evt_${scope.executionId}`])
  return rows.length === 0
}

/** A durable success on this Task or a related projection blocks any new settlement write. */
async function hasProtectedSubmissionEvidence(
  client: PoolClient, scope: ApplicationSubmissionStartScope, attempt: Attempt | null,
): Promise<boolean> {
  const { rows } = await client.query(`SELECT "id" FROM "application_task_events" WHERE "taskId" = $1
    AND ("type" = 'submitted' OR ("type" = 'submission_evidence_recorded' AND (
      "data"->>'approvalId' = $2 OR "data"->>'workerTaskId' = $3 OR "data"->>'executionId' = $4 OR "data"->>'attemptId' = $5)))
    LIMIT 1`, [scope.applicationTaskId, scope.approvalId, scope.workerTaskId, scope.executionId, attempt?.id ?? null])
  return rows.length !== 0
}

async function readSettlement(client: PoolClient, scope: ApplicationSubmissionStartScope): Promise<"absent" | "exact" | "conflict"> {
  const { turnId: _, ...execution } = scope
  const { rows } = await client.query<{ exact: boolean }>(`SELECT ("actor" = 'worker' AND "body" = 'Submit execution settled'
    AND "data" = $5::jsonb) AS "exact" FROM "application_task_events"
    WHERE "taskId" = $1 AND "type" = 'submission_execution_settled'
      AND ("data"->>'workerTaskId' = $2 OR "data"->>'executionId' = $3 OR "data"->>'approvalId' = $4)
    LIMIT 2 FOR UPDATE`,
  [scope.applicationTaskId, scope.workerTaskId, scope.executionId, scope.approvalId, JSON.stringify(execution)])
  return rows.length === 0 ? "absent" : rows.length === 1 && rows[0]?.exact === true ? "exact" : "conflict"
}
