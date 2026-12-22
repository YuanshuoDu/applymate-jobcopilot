import type { Pool, PoolClient } from "pg"
import type { ReviewedApplicationFillSourceSelection } from "@jobcopilot/shared"
import { withExactAttemptFence } from "../queue/application-submit-fence.js"
import { createPgApprovalStore } from "../runtime/approval/pg-store.js"
import type { ApplicationSubmissionStartScope } from "./application-task-state.js"
import {
  hasReviewedSubmissionEvidence,
  readReviewedApplicationSubmitMaterial,
  readReviewedApplicationSubmitSelection,
} from "./reviewed-application-submit-material.js"
import { acquireSourceMaterialFence } from "./source-material-fence.js"
import { persistReviewedSubmissionStopBeforeRelease } from "./reviewed-application-submit-stop.js"

type ReviewedRequestProof = Readonly<{
  kind: "reviewed"
  sourceTurnId: string
  reservationId: string
  artifactHash: string
  consumedAt: string
}>
export type SubmissionRequestProof = Readonly<{ kind: "legacy" }> | ReviewedRequestProof
type RequestPhase = Readonly<{ kind: "marker" }> | Readonly<{ kind: "boundary"; marker: SubmissionRequestProof }>
type RequestProofResult = Readonly<{ kind: "current"; proof: SubmissionRequestProof }>
  | Readonly<{ kind: "stopped_before_release" }>
  | Readonly<{ kind: "reviewed_stop_unproven" }>
  | Readonly<{ kind: "stopped" | "inactive" | "superseded" }>
export const REVIEWED_SUBMIT_FENCE_DENIALS = [
  "current", "scope_invalid", "selection_invalid", "selection_changed", "reviewed_evidence_without_selection",
  "source_mismatch", "task_inactive", "attempt_rows_missing", "attempt_rows_multiple", "attempt_id_missing",
  "attempt_identity_mismatch", "attempt_constraint_mismatch", "attempt_state_not_reserved", "approval_invalid", "approval_window_invalid",
  "start_marker_mismatch", "material_invalid", "stopped", "stopped_unproven", "superseded", "marker_write_inactive",
] as const
export type ReviewedSubmitFenceDenial = typeof REVIEWED_SUBMIT_FENCE_DENIALS[number]
export type ReviewedSubmitFenceDiagnostic = Readonly<{ phase: "marker" | "boundary"; denial: ReviewedSubmitFenceDenial }>
export type ReviewedSubmitFenceDiagnosticObserver = (diagnostic: ReviewedSubmitFenceDiagnostic) => void
type CurrentReviewedRequestResult = Readonly<{ proof: ReviewedRequestProof | null; denial: ReviewedSubmitFenceDenial }>

export function reportReviewedSubmitFenceDiagnostic(
  observer: ReviewedSubmitFenceDiagnosticObserver | undefined, diagnostic: ReviewedSubmitFenceDiagnostic,
): void {
  if (!observer || !REVIEWED_SUBMIT_FENCE_DENIALS.includes(diagnostic.denial)) return
  try { observer(diagnostic) } catch { /* Diagnostics cannot change the request fence. */ }
}
type AttemptRow = {
  id: string; userId: string; jobId: string; receiptId: string; constraintHash: string; artifactHash: string; state: string
}

/** Checks one phase on the open tenant transaction and leaves its fences held for the caller. */
export async function inspectApplicationSubmitRequestFence(
  pool: Pool, client: PoolClient, scope: ApplicationSubmissionStartScope, phase: RequestPhase,
  observer?: ReviewedSubmitFenceDiagnosticObserver,
): Promise<RequestProofResult> {
  const report = (denial: ReviewedSubmitFenceDenial): void => reportReviewedSubmitFenceDiagnostic(observer, { phase: phase.kind, denial })
  const hint = await readReviewedApplicationSubmitSelection(client, scope)
  const expected = phase.kind === "boundary" ? phase.marker : undefined
  const needsSourceFence = hint.kind === "selected" || expected?.kind === "reviewed"
  if (needsSourceFence) await acquireSourceMaterialFence(client, [scope.userId])

  const result = await withExactAttemptFence(client, scope, async (): Promise<RequestProofResult> => {
    const stopped = await readApplicationSubmissionStoppedWithClient(client, scope)
    const exactReviewedBoundary = phase.kind === "boundary" && expected?.kind === "reviewed"
    const stoppedResult = (): RequestProofResult => exactReviewedBoundary ? { kind: "reviewed_stop_unproven" } : { kind: "stopped" }
    if (stopped && !exactReviewedBoundary) { report("stopped"); return { kind: "stopped" } }
    const selection = await readReviewedApplicationSubmitSelection(client, scope)
    if (!sameSelection(hint, selection) || selection.kind === "invalid") {
      report(selection.kind === "invalid" ? "selection_invalid" : "selection_changed")
      return stopped ? stoppedResult() : { kind: "inactive" }
    }
    if (selection.kind === "absent") {
      if (expected?.kind === "reviewed" || await hasReviewedSubmissionEvidence(client, scope)) {
        report("reviewed_evidence_without_selection")
        return stopped ? stoppedResult() : { kind: "inactive" }
      }
      report("current")
      return { kind: "current", proof: { kind: "legacy" } }
    }
    if (expected && (expected.kind !== "reviewed" || expected.sourceTurnId !== selection.sourceTurnId)) {
      report("source_mismatch")
      return stopped ? stoppedResult() : { kind: "inactive" }
    }
    const current = await readCurrentReviewedRequest(pool, client, scope, phase.kind, selection.sourceTurnId)
    if (!current.proof) { report(current.denial); return stopped ? stoppedResult() : { kind: "inactive" } }
    const proof = current.proof
    if (expected?.kind === "reviewed" && !sameReservation(expected, proof)) {
      report("source_mismatch")
      return stopped ? stoppedResult() : { kind: "inactive" }
    }
    if (stopped && proof.kind === "reviewed" && await persistReviewedSubmissionStopBeforeRelease(client, scope, proof)) {
      report("stopped")
      return { kind: "stopped_before_release" }
    }
    if (stopped) { report("stopped_unproven"); return stoppedResult() }
    report("current")
    return { kind: "current", proof }
  })
  if (result.kind === "superseded") {
    report("superseded")
    return { kind: phase.kind === "boundary" && (hint.kind !== "absent" || expected?.kind === "reviewed") ? "inactive" : "superseded" }
  }
  return result.value
}

function sameSelection(a: ReviewedApplicationFillSourceSelection, b: ReviewedApplicationFillSourceSelection): boolean {
  return a.kind === b.kind && (a.kind !== "selected" || (b.kind === "selected" && a.sourceTurnId === b.sourceTurnId))
}

function sameReservation(a: ReviewedRequestProof, b: ReviewedRequestProof): boolean {
  return a.sourceTurnId === b.sourceTurnId && a.reservationId === b.reservationId
    && a.artifactHash === b.artifactHash && a.consumedAt === b.consumedAt
}

async function readCurrentReviewedRequest(
  pool: Pool, client: PoolClient, scope: ApplicationSubmissionStartScope, phase: RequestPhase["kind"], sourceTurnId: string,
): Promise<CurrentReviewedRequestResult> {
  if (scope.turnId !== scope.fillTurnId || !scope.workerTaskId.trim() || !scope.executionId.trim()) return { proof: null, denial: "scope_invalid" }
  const expectedCheckpoint = phase === "marker" ? "browser_active" : "submission_request_started"
  const tasks = await client.query<{ status: string; checkpoint: string; workerTaskId: string | null }>(
    `SELECT "status", "checkpoint", "workerTaskId" FROM "application_tasks"
       WHERE "id" = $1 AND "userId" = $2 AND "jobId" = $3 AND "sessionId" = $4
         AND "fillTurnId" = $5 AND "fillTurnSessionId" = $4 AND "fillTurnUserId" = $2 LIMIT 2`,
    [scope.applicationTaskId, scope.userId, scope.jobId, scope.sessionId, scope.fillTurnId],
  )
  const task = tasks.rows[0]
  if (tasks.rows.length !== 1 || task?.status !== "filling" || task.checkpoint !== expectedCheckpoint
    || task.workerTaskId !== scope.workerTaskId) return { proof: null, denial: "task_inactive" }

  const attempts = await client.query<AttemptRow>(
    `SELECT "id", "userId", "jobId", "receiptId", "constraintHash", "artifactHash", "state"
       FROM "submission_attempt" WHERE "receiptId" = $1 AND "userId" = $2 AND "jobId" = $3 LIMIT 2 FOR UPDATE`,
    [scope.approvalId, scope.userId, scope.jobId],
  )
  if (attempts.rows.length === 0) return { proof: null, denial: "attempt_rows_missing" }
  if (attempts.rows.length > 1) return { proof: null, denial: "attempt_rows_multiple" }
  const attempt = attempts.rows[0]
  if (!attempt?.id) return { proof: null, denial: "attempt_id_missing" }
  if (attempt.userId !== scope.userId || attempt.jobId !== scope.jobId || attempt.receiptId !== scope.approvalId) {
    return { proof: null, denial: "attempt_identity_mismatch" }
  }
  if (attempt.constraintHash !== scope.constraintHash) return { proof: null, denial: "attempt_constraint_mismatch" }
  if (attempt.state !== "reserved") return { proof: null, denial: "attempt_state_not_reserved" }

  const approvals = createPgApprovalStore(pool, { userId: scope.userId })
  const approval = await approvals.inspectSubmissionInTransaction(client, scope.approvalId, scope)
  if (!approval || approval.status !== "consumed" || approval.scope.toolCallId !== `application-submit:${scope.applicationTaskId}`
    || attempt.artifactHash !== approval.scope.resourceHash || !approval.consumedAt) return { proof: null, denial: "approval_invalid" }
  const decidedAt = Date.parse(approval.decidedAt ?? "")
  const consumedAt = Date.parse(approval.consumedAt)
  const expiresAt = Date.parse(approval.scope.expiresAt)
  if (!(decidedAt <= consumedAt && consumedAt < expiresAt)) return { proof: null, denial: "approval_window_invalid" }

  if (!await hasExpectedStartMarker(client, scope, phase)) return { proof: null, denial: "start_marker_mismatch" }
  const material = await readReviewedApplicationSubmitMaterial({
    client, identity: scope, sourceTurnId, currentSource: true, approval: { ...approval.scope, payload: approval.payload },
  })
  if (!material?.reviewedCoverLetter || material.artifactHash !== approval.scope.resourceHash) return { proof: null, denial: "material_invalid" }
  return { proof: { kind: "reviewed", sourceTurnId, reservationId: attempt.id, artifactHash: material.artifactHash, consumedAt: approval.consumedAt },
    denial: "current" }
}

async function hasExpectedStartMarker(client: PoolClient, scope: ApplicationSubmissionStartScope, phase: RequestPhase["kind"]): Promise<boolean> {
  const id = `evt_${scope.executionId}`
  const payload = {
    executionId: scope.executionId, workerTaskId: scope.workerTaskId, applicationTaskId: scope.applicationTaskId,
    userId: scope.userId, jobId: scope.jobId, sessionId: scope.sessionId, fillTurnId: scope.fillTurnId,
    approvalId: scope.approvalId, constraintHash: scope.constraintHash,
  }
  const starts = await client.query<{ id: string; actor: string; exact: boolean }>(
    `SELECT "id", "actor", ("data" = $4::jsonb) AS "exact" FROM "application_task_events"
       WHERE "taskId" = $1 AND "type" = 'submission_execution_started'
         AND ("data"->>'approvalId' = $2 OR "id" = $3 OR "data"->>'workerTaskId' = $5) LIMIT 2 FOR UPDATE`,
    [scope.applicationTaskId, scope.approvalId, id, JSON.stringify(payload), scope.workerTaskId],
  )
  if (phase === "marker") return starts.rows.length === 0
  const marker = starts.rows[0]
  return starts.rows.length === 1 && marker?.id === id && marker.actor === "worker" && marker.exact === true
}

export async function readApplicationSubmissionStoppedWithClient(client: PoolClient, scope: ApplicationSubmissionStartScope): Promise<boolean> {
  const session = await client.query<{ status: string }>(
    `SELECT "status" FROM "agent_sessions" WHERE "id" = $1 AND "userId" = $2`, [scope.sessionId, scope.userId],
  )
  const turn = await client.query<{ status: string }>(
    `SELECT "status" FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3`,
    [scope.turnId, scope.sessionId, scope.userId],
  )
  const interrupted = await client.query<{ stopped: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "type" = 'turn.interrupted') AS "stopped"`,
    [scope.sessionId, scope.turnId],
  )
  const sessionStatus = session.rows[0]?.status
  const turnStatus = turn.rows[0]?.status
  return !sessionStatus || ["aborted", "archived", "closed", "completed", "failed", "cancelled"].includes(sessionStatus)
    || !turnStatus || ["interrupted", "cancelled", "completed", "failed"].includes(turnStatus) || interrupted.rows[0]?.stopped === true
}
