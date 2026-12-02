import type { Pool, PoolClient } from "pg"
import type { ReviewedApplicationFillSourceSelection } from "@jobcopilot/shared"
import { APPLICATION_SUBMISSION_STOP_STAGES, applicationSubmissionStopEventId } from "@jobcopilot/shared/application-submission-stop-protocol"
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
import {
  hasExpectedApplicationSubmissionStartMarkerWithClient,
  hasNormallyCompletedApplicationSubmissionTurnWithClient,
  readApplicationSubmissionTurnStopStateWithClient,
} from "./reviewed-application-submit-turn-state.js"
export { inspectApprovedReviewedSubmissionStart } from "./reviewed-application-submit-pre-arm.js"
export type { ApprovedReviewedSubmissionObservation } from "./reviewed-application-submit-pre-arm.js"

type ReviewedRequestProof = Readonly<{
  kind: "reviewed"
  sourceTurnId: string
  reservationId: string
  artifactHash: string
  consumedAt: string
}>
export type SubmissionRequestProof = Readonly<{ kind: "legacy" }> | ReviewedRequestProof
type RequestPhase = Readonly<{ kind: "marker" }> | Readonly<{ kind: "boundary"; marker: SubmissionRequestProof }>
  | Readonly<{ kind: "normal_completed_marker" }> | Readonly<{ kind: "normal_completed_grant"; marker: SubmissionRequestProof }>
type RequestProofResult = Readonly<{ kind: "current"; proof: SubmissionRequestProof }>
  | Readonly<{ kind: "stopped_before_release" }>
  | Readonly<{ kind: "reviewed_stop_unproven" }>
  | Readonly<{ kind: "stopped" | "inactive" | "superseded" }>
export type ApplicationSubmitFenceRejection = "lineage_superseded" | "scope_mismatch" | "selection_mismatch"
  | "task_state_mismatch" | "attempt_mismatch" | "attempt_missing" | "attempt_ambiguous" | "attempt_identity_mismatch"
  | "attempt_constraint_mismatch" | "attempt_state_mismatch" | "attempt_artifact_mismatch"
  | "approval_mismatch" | "start_marker_mismatch" | "material_proof_mismatch"
  | "marker_cas_miss"
type ApplicationSubmitFenceProofRejection = Exclude<ApplicationSubmitFenceRejection, "marker_cas_miss">
export type ApplicationSubmitFenceDiagnostic =
  | Readonly<{ phase: "marker"; rejection: ApplicationSubmitFenceProofRejection | "marker_cas_miss" }>
  | Readonly<{ phase: "boundary"; rejection: ApplicationSubmitFenceProofRejection }>
export type ApplicationSubmitFenceDiagnosticObserver = (diagnostic: ApplicationSubmitFenceDiagnostic) => void | PromiseLike<unknown>
export type ApplicationSubmitFenceDiagnosticCapture = { value?: ApplicationSubmitFenceDiagnostic }
type AttemptRow = {
  id: string; userId: string; jobId: string; receiptId: string; constraintHash: string; artifactHash: string; state: string
}

/** Checks one phase on the open tenant transaction and leaves its fences held for the caller. */
export async function inspectApplicationSubmitRequestFence(
  pool: Pool, client: PoolClient, scope: ApplicationSubmissionStartScope, phase: RequestPhase,
  diagnosticCapture?: ApplicationSubmitFenceDiagnosticCapture,
): Promise<RequestProofResult> {
  const normalCompletedMarker = phase.kind === "normal_completed_marker"
  const normalCompletedGrant = phase.kind === "normal_completed_grant"
  const normalCompletionPhase = normalCompletedMarker || normalCompletedGrant
  if (normalCompletionPhase && (scope.turnId !== scope.fillTurnId || !scope.turnId.trim()
    || (normalCompletedGrant && phase.marker.kind !== "reviewed"))) return { kind: "inactive" }
  const hint = await readReviewedApplicationSubmitSelection(client, scope)
  if (normalCompletionPhase && hint.kind !== "selected") return { kind: "inactive" }
  const expected = phase.kind === "boundary" || normalCompletedGrant ? phase.marker : undefined
  const needsSourceFence = hint.kind === "selected" || expected?.kind === "reviewed"
  if (needsSourceFence) await acquireSourceMaterialFence(client, [scope.userId])

  let inactiveRejection: ApplicationSubmitFenceRejection | undefined
  const reject = (reason: ApplicationSubmitFenceRejection): RequestProofResult => {
    inactiveRejection = reason
    return { kind: "inactive" }
  }
  const report = (reason: ApplicationSubmitFenceRejection): void => {
    if (phase.kind === "marker") {
      if (diagnosticCapture) diagnosticCapture.value = { phase: "marker", rejection: reason }
    } else if (phase.kind === "boundary" && reason !== "marker_cas_miss") {
      if (diagnosticCapture) diagnosticCapture.value = { phase: "boundary", rejection: reason }
    }
  }
  const result = await withExactAttemptFence(client, scope, async (): Promise<RequestProofResult> => {
    const normalCompletion = normalCompletionPhase && await hasNormallyCompletedApplicationSubmissionTurnWithClient(client, scope)
    if (normalCompletionPhase && !normalCompletion) return reject("scope_mismatch")
    const stopped = normalCompletion ? false : await readApplicationSubmissionStoppedWithClient(client, scope)
    const exactReviewedBoundary = (phase.kind === "boundary" || normalCompletedGrant) && expected?.kind === "reviewed"
    const stoppedResult = (): RequestProofResult => exactReviewedBoundary ? { kind: "reviewed_stop_unproven" } : { kind: "stopped" }
    const invalidProof = (reason: ApplicationSubmitFenceRejection): RequestProofResult => stopped && !normalCompletion
      ? stoppedResult() : reject(reason)
    if (stopped && !normalCompletion && !exactReviewedBoundary) return { kind: "stopped" }
    const selection = await readReviewedApplicationSubmitSelection(client, scope)
    if (!sameSelection(hint, selection) || selection.kind === "invalid") return invalidProof("selection_mismatch")
    if (selection.kind === "absent") {
      if (normalCompletionPhase) return reject("selection_mismatch")
      if (expected?.kind === "reviewed" || await hasReviewedSubmissionEvidence(client, scope)) return invalidProof("selection_mismatch")
      return { kind: "current", proof: { kind: "legacy" } }
    }
    if (expected && (expected.kind !== "reviewed" || expected.sourceTurnId !== selection.sourceTurnId)) {
      return invalidProof("selection_mismatch")
    }
    if (normalCompletedMarker) {
      const key = {
        sessionId: scope.sessionId, fillTurnId: scope.fillTurnId, applicationTaskId: scope.applicationTaskId,
        userId: scope.userId, jobId: scope.jobId, approvalId: scope.approvalId, receiptId: scope.approvalId,
        constraintHash: scope.constraintHash, workerTaskId: scope.workerTaskId,
      }
      const priorStages = await client.query<{ id: string }>(
        'SELECT "id" FROM "application_task_events" WHERE "id" = ANY($1::text[]) LIMIT 4',
        [APPLICATION_SUBMISSION_STOP_STAGES.map(stage => applicationSubmissionStopEventId(key, stage))],
      )
      if (priorStages.rows.length !== 0) return reject("start_marker_mismatch")
    }
    const requestPhase = phase.kind === "marker" || normalCompletedMarker ? "marker" : "boundary"
    const proofRead = await readCurrentReviewedRequest(pool, client, scope, requestPhase, selection.sourceTurnId)
    if (proofRead.kind !== "current") return invalidProof(proofRead.rejection)
    const proof = proofRead.proof
    if (expected?.kind === "reviewed" && !sameReservation(expected, proof)) return invalidProof("attempt_mismatch")
    if (stopped && !normalCompletion && proof.kind === "reviewed" && await persistReviewedSubmissionStopBeforeRelease(client, scope, proof)) {
      return { kind: "stopped_before_release" }
    }
    if (stopped && !normalCompletion) return stoppedResult()
    return { kind: "current", proof }
  })
  if (result.kind === "superseded") {
    report("lineage_superseded")
    return { kind: (phase.kind === "boundary" || normalCompletedGrant) && (hint.kind !== "absent" || expected?.kind === "reviewed") ? "inactive" : "superseded" }
  }
  if (result.kind === "current" && result.value.kind === "inactive" && inactiveRejection) report(inactiveRejection)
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
  pool: Pool, client: PoolClient, scope: ApplicationSubmissionStartScope, phase: "marker" | "boundary", sourceTurnId: string,
): Promise<Readonly<{ kind: "current"; proof: ReviewedRequestProof } | { kind: "inactive"; rejection: ApplicationSubmitFenceRejection }>> {
  if (scope.turnId !== scope.fillTurnId || !scope.workerTaskId.trim() || !scope.executionId.trim()) {
    return { kind: "inactive", rejection: "scope_mismatch" }
  }
  const expectedCheckpoint = phase === "marker" ? "browser_active" : "submission_request_started"
  const tasks = await client.query<{ status: string; checkpoint: string; workerTaskId: string | null }>(
    `SELECT "status", "checkpoint", "workerTaskId" FROM "application_tasks"
       WHERE "id" = $1 AND "userId" = $2 AND "jobId" = $3 AND "sessionId" = $4
         AND "fillTurnId" = $5 AND "fillTurnSessionId" = $4 AND "fillTurnUserId" = $2 LIMIT 2`,
    [scope.applicationTaskId, scope.userId, scope.jobId, scope.sessionId, scope.fillTurnId],
  )
  const task = tasks.rows[0]
  if (tasks.rows.length !== 1 || task?.status !== "filling" || task.checkpoint !== expectedCheckpoint
    || task.workerTaskId !== scope.workerTaskId) return { kind: "inactive", rejection: "task_state_mismatch" }

  const attempts = await client.query<AttemptRow>(
    `SELECT "id", "userId", "jobId", "receiptId", "constraintHash", "artifactHash", "state"
       FROM "submission_attempt" WHERE "receiptId" = $1 AND "userId" = $2 AND "jobId" = $3 LIMIT 2 FOR UPDATE`,
    [scope.approvalId, scope.userId, scope.jobId],
  )
  const attempt = attempts.rows[0]
  if (attempts.rows.length === 0) return { kind: "inactive", rejection: "attempt_missing" }
  if (attempts.rows.length !== 1) return { kind: "inactive", rejection: "attempt_ambiguous" }
  if (!attempt?.id || attempt.userId !== scope.userId || attempt.jobId !== scope.jobId || attempt.receiptId !== scope.approvalId) {
    return { kind: "inactive", rejection: "attempt_identity_mismatch" }
  }
  if (attempt.constraintHash !== scope.constraintHash) return { kind: "inactive", rejection: "attempt_constraint_mismatch" }
  if (attempt.state !== "reserved") return { kind: "inactive", rejection: "attempt_state_mismatch" }

  const approvals = createPgApprovalStore(pool, { userId: scope.userId })
  const approval = await approvals.inspectSubmissionInTransaction(client, scope.approvalId, scope)
  if (!approval || approval.status !== "consumed" || approval.scope.toolCallId !== `application-submit:${scope.applicationTaskId}`
    || !approval.consumedAt) {
    return { kind: "inactive", rejection: "approval_mismatch" }
  }
  if (attempt.artifactHash !== approval.scope.resourceHash) return { kind: "inactive", rejection: "attempt_artifact_mismatch" }
  const decidedAt = Date.parse(approval.decidedAt ?? "")
  const consumedAt = Date.parse(approval.consumedAt)
  const expiresAt = Date.parse(approval.scope.expiresAt)
  if (!(decidedAt <= consumedAt && consumedAt < expiresAt)) return { kind: "inactive", rejection: "approval_mismatch" }

  if (!await hasExpectedApplicationSubmissionStartMarkerWithClient(client, scope, phase)) {
    return { kind: "inactive", rejection: "start_marker_mismatch" }
  }
  const material = await readReviewedApplicationSubmitMaterial({
    client, identity: scope, sourceTurnId, currentSource: true, approval: { ...approval.scope, payload: approval.payload },
  })
  if (!material?.reviewedCoverLetter || material.artifactHash !== approval.scope.resourceHash) {
    return { kind: "inactive", rejection: "material_proof_mismatch" }
  }
  return { kind: "current", proof: {
    kind: "reviewed", sourceTurnId, reservationId: attempt.id, artifactHash: material.artifactHash, consumedAt: approval.consumedAt,
  } }
}

export async function readApplicationSubmissionStoppedWithClient(client: PoolClient, scope: ApplicationSubmissionStartScope): Promise<boolean> {
  const state = await readApplicationSubmissionTurnStopStateWithClient(client, scope)
  return !state.sessionStatus || ["aborted", "archived", "closed", "completed", "failed", "cancelled"].includes(state.sessionStatus)
    || !state.turnStatus || ["interrupted", "cancelled", "completed", "failed"].includes(state.turnStatus) || state.interrupted
}
