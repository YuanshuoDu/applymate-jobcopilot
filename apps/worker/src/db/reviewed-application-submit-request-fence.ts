import type { Pool, PoolClient } from "pg"
import { parseReviewedApplicationFillSource, type ReviewedApplicationFillSourceSelection } from "@jobcopilot/shared"
import { APPLICATION_SUBMISSION_STOP_STAGES, applicationSubmissionStopEventId } from "@jobcopilot/shared/application-submission-stop-protocol"
import { withExactAttemptFence } from "../queue/application-submit-fence.js"
import { createPgApprovalStore } from "../runtime/approval/pg-store.js"
import type { ApplicationSubmissionStartScope } from "./application-task-state.js"
import { hasReviewedSubmissionEvidence, readReviewedApplicationSubmitMaterial } from "./reviewed-application-submit-material.js"
import { acquireSourceMaterialFence } from "./source-material-fence.js"
import { recordReviewedApplicationSubmitStop } from "./reviewed-application-submit-stop.js"
import {
  hasExpectedApplicationSubmissionStartMarkerWithClient,
  hasNormallyCompletedApplicationSubmissionTurnWithClient,
  readApplicationSubmissionTurnStopStateWithClient,
} from "./reviewed-application-submit-turn-state.js"
export { inspectApprovedReviewedSubmissionStart } from "./reviewed-application-submit-pre-arm.js"
export type { ApprovedReviewedSubmissionObservation } from "./reviewed-application-submit-pre-arm.js"

type Phase = "marker" | "boundary"
type ProofResult<T> = Readonly<{ kind: "current"; value: T; sourceTurnId: string | null }>
  | Readonly<{ kind: "superseded" }> | Readonly<{ kind: "invalid" }>
type ReviewedRequestProof = Readonly<{ kind: "reviewed"; sourceTurnId: string; reservationId: string; artifactHash: string; consumedAt: string }>
export type SubmissionRequestProof = Readonly<{ kind: "legacy" }> | ReviewedRequestProof
type RequestPhase = Readonly<{ kind: "marker" }> | Readonly<{ kind: "boundary"; marker: SubmissionRequestProof }>
  | Readonly<{ kind: "normal_completed_marker" }> | Readonly<{ kind: "normal_completed_grant"; marker: SubmissionRequestProof }>
type RequestResult = Readonly<{ kind: "current"; proof: SubmissionRequestProof }>
  | Readonly<{ kind: "stopped_before_release" | "reviewed_stop_unproven" | "stopped" | "inactive" | "superseded" }>
type ApprovalRow = {
  userId: string; sessionId: string; turnId: string | null; taskId: string | null; jobId: string | null; toolCallId: string | null
  type: string; status: string; payload: unknown; resourceHash: string | null; materialHash: string | null; answersHash: string | null
  scopeHash: string | null; expiresAt: Date | string | null; decidedAt: Date | string | null; consumedAt: Date | string | null
}
type AttemptRow = { id: string; userId: string; jobId: string; receiptId: string; constraintHash: string; artifactHash: string; state: string }

/** Revalidates source, consumed approval and exact reservation under the shared request fence. */
export async function withReviewedApplicationSubmitRequestFence<T>(
  client: PoolClient, scope: ApplicationSubmissionStartScope, phase: Phase,
  expectedSourceTurnId: string | null | undefined, work: (sourceTurnId?: string) => Promise<T>,
): Promise<ProofResult<T>> {
  const hinted = await readSource(client, scope)
  await acquireSourceMaterialFence(client, [scope.userId])
  const fenced = await withExactAttemptFence(client, scope, async () => {
    const current = await readSource(client, scope)
    if (!sameSource(hinted, current) || !matchesExpectedSource(current, expectedSourceTurnId) || current.kind === "invalid") return { valid: false as const }
    if (current.kind === "absent" && await hasReviewedSubmissionEvidence(client, scope)) return { valid: false as const }
    if (current.kind === "selected" && !await reviewedRequestIsCurrent(undefined, client, scope, phase, current.sourceTurnId)) return { valid: false as const }
    return { valid: true as const, value: await work(current.kind === "selected" ? current.sourceTurnId : undefined) }
  })
  if (fenced.kind === "superseded") return phase === "boundary" && (hinted.kind !== "absent" || expectedSourceTurnId != null)
    ? { kind: "invalid" } : fenced
  return fenced.value.valid ? { kind: "current", value: fenced.value.value, sourceTurnId: hinted.kind === "selected" ? hinted.sourceTurnId : null }
    : { kind: "invalid" }
}

/** Checks a staged completed-Turn request while its caller holds the same transaction and fences. */
export async function inspectApplicationSubmitRequestFence(
  pool: Pool, client: PoolClient, scope: ApplicationSubmissionStartScope, phase: RequestPhase,
): Promise<RequestResult> {
  const normalMarker = phase.kind === "normal_completed_marker", normalGrant = phase.kind === "normal_completed_grant"
  const normalPhase = normalMarker || normalGrant
  if (normalPhase && (scope.turnId !== scope.fillTurnId || !scope.turnId.trim() || normalGrant && phase.marker.kind !== "reviewed")) return { kind: "inactive" }
  const hint = await readSource(client, scope)
  if (normalPhase && hint.kind !== "selected") return { kind: "inactive" }
  await acquireSourceMaterialFence(client, [scope.userId])
  const expected = phase.kind === "boundary" || phase.kind === "normal_completed_grant" ? phase.marker : undefined
  const result = await withExactAttemptFence(client, scope, async (): Promise<RequestResult> => {
    const completed = normalPhase && await hasNormallyCompletedApplicationSubmissionTurnWithClient(client, scope)
    if (normalPhase && !completed) return { kind: "inactive" }
    const stopped = completed ? false : await readApplicationSubmissionStoppedWithClient(client, scope)
    const exactBoundary = (phase.kind === "boundary" || normalGrant) && expected?.kind === "reviewed"
    const stoppedResult = (): RequestResult => exactBoundary ? { kind: "reviewed_stop_unproven" } : { kind: "stopped" }
    const invalid = (): RequestResult => stopped && !completed ? stoppedResult() : { kind: "inactive" }
    if (stopped && !completed && !exactBoundary) return { kind: "stopped" }
    const current = await readSource(client, scope)
    if (!sameSource(hint, current) || current.kind === "invalid") return invalid()
    if (current.kind === "absent") {
      if (normalPhase) return { kind: "inactive" }
      if (expected?.kind === "reviewed" || await hasReviewedSubmissionEvidence(client, scope)) return stopped ? stoppedResult() : { kind: "inactive" }
      return { kind: "current", proof: { kind: "legacy" } }
    }
    if (expected && (expected.kind !== "reviewed" || expected.sourceTurnId !== current.sourceTurnId)) return invalid()
    if (normalMarker) {
      const key = { sessionId: scope.sessionId, fillTurnId: scope.fillTurnId, applicationTaskId: scope.applicationTaskId,
        userId: scope.userId, jobId: scope.jobId, approvalId: scope.approvalId, receiptId: scope.approvalId,
        constraintHash: scope.constraintHash, workerTaskId: scope.workerTaskId }
      const prior = await client.query<{ id: string }>(`SELECT "id" FROM "application_task_events" WHERE "id" = ANY($1::text[]) LIMIT 4`,
        [APPLICATION_SUBMISSION_STOP_STAGES.map(stage => applicationSubmissionStopEventId(key, stage))])
      if (prior.rows.length) return { kind: "inactive" }
    }
    const requestPhase: Phase = phase.kind === "marker" || normalMarker ? "marker" : "boundary"
    const proof = await reviewedRequestIsCurrent(pool, client, scope, requestPhase, current.sourceTurnId, normalPhase)
    if (!proof || expected?.kind === "reviewed" && !sameReservation(expected, proof)) return invalid()
    if (stopped && !completed && await recordReviewedApplicationSubmitStop(client, scope, proof.sourceTurnId)) return { kind: "stopped_before_release" }
    return stopped && !completed ? stoppedResult() : { kind: "current", proof }
  })
  if (result.kind === "superseded") {
    const boundary = phase.kind === "boundary" || normalGrant
    return { kind: boundary && (hint.kind !== "absent" || expected?.kind === "reviewed") ? "inactive" as const : "superseded" as const }
  }
  return result.value
}

export async function readSubmissionTurnState(client: PoolClient, scope: ApplicationSubmissionStartScope): Promise<{
  readonly sessionStatus: string | undefined; readonly turnStatus: string | undefined; readonly interrupted: boolean | undefined
}> {
  const session = await client.query<{ status: string }>(`SELECT "status" FROM "agent_sessions" WHERE "id" = $1 AND "userId" = $2`, [scope.sessionId, scope.userId])
  const turn = await client.query<{ status: string }>(`SELECT "status" FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3`,
    [scope.turnId, scope.sessionId, scope.userId])
  const stopped = await client.query<{ stopped: boolean }>(`SELECT EXISTS (SELECT 1 FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "type" = 'turn.interrupted') AS "stopped"`,
    [scope.sessionId, scope.turnId])
  return { sessionStatus: session.rows[0]?.status, turnStatus: turn.rows[0]?.status, interrupted: stopped.rows[0]?.stopped }
}

async function readSource(client: PoolClient, scope: ApplicationSubmissionStartScope): Promise<ReviewedApplicationFillSourceSelection> {
  const result = await client.query<{ input: unknown }>(`SELECT "input" FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3 LIMIT 2`,
    [scope.fillTurnId, scope.sessionId, scope.userId])
  return result.rows.length === 1 ? parseReviewedApplicationFillSource(result.rows[0]?.input) : { kind: "invalid" }
}
function sameSource(a: ReviewedApplicationFillSourceSelection, b: ReviewedApplicationFillSourceSelection): boolean {
  return a.kind === b.kind && (a.kind !== "selected" || b.kind === "selected" && a.sourceTurnId === b.sourceTurnId)
}
function matchesExpectedSource(current: ReviewedApplicationFillSourceSelection, expected: string | null | undefined): boolean {
  return expected === undefined || expected === null && current.kind === "absent"
    || typeof expected === "string" && current.kind === "selected" && current.sourceTurnId === expected
}

async function reviewedRequestIsCurrent(
  pool: Pool | undefined, client: PoolClient, scope: ApplicationSubmissionStartScope, phase: Phase, sourceTurnId: string, strict = false,
): Promise<ReviewedRequestProof | null> {
  if (scope.turnId !== scope.fillTurnId || !scope.workerTaskId.trim() || !scope.executionId.trim()) return null
  const checkpoint = phase === "marker" ? "browser_active" : "submission_request_started"
  const tasks = await client.query<{ status: string; checkpoint: string; workerTaskId: string | null }>(`SELECT "status","checkpoint","workerTaskId"
    FROM "application_tasks" WHERE "id"=$1 AND "userId"=$2 AND "jobId"=$3 AND "sessionId"=$4 AND "fillTurnId"=$5
      AND "fillTurnSessionId"=$4 AND "fillTurnUserId"=$2 LIMIT 2`,
  [scope.applicationTaskId, scope.userId, scope.jobId, scope.sessionId, scope.fillTurnId])
  const attempts = await client.query<AttemptRow>(`SELECT "id","userId","jobId","receiptId","constraintHash","artifactHash","state"
    FROM "submission_attempt" WHERE "receiptId"=$1 AND "userId"=$2 AND "jobId"=$3 LIMIT 2 FOR UPDATE`,
  [scope.approvalId, scope.userId, scope.jobId])
  const task = tasks.rows[0], attempt = attempts.rows[0]
  if (tasks.rows.length !== 1 || task?.status !== "filling" || task.checkpoint !== checkpoint || task.workerTaskId !== scope.workerTaskId) return null
  if (attempts.rows.length !== 1 || !attempt?.id?.trim() || attempt.userId !== scope.userId || attempt.jobId !== scope.jobId
    || attempt.receiptId !== scope.approvalId || attempt.constraintHash !== scope.constraintHash || attempt.state !== "reserved") return null
  let approval: ApprovalRow | undefined
  if (strict) {
    if (!pool) return null
    const signed = await createPgApprovalStore(pool, { userId: scope.userId }).inspectSubmissionInTransaction(client, scope.approvalId, scope)
    if (!signed || signed.status !== "consumed" || signed.scope.toolCallId !== `application-submit:${scope.applicationTaskId}`) return null
    approval = { userId: signed.scope.userId, sessionId: signed.scope.sessionId, turnId: signed.scope.turnId,
      taskId: scope.applicationTaskId, jobId: signed.scope.jobId, toolCallId: signed.scope.toolCallId, type: signed.type,
      status: signed.status, payload: signed.payload, resourceHash: signed.scope.resourceHash, materialHash: signed.scope.materialHash,
      answersHash: signed.scope.answersHash, scopeHash: signed.scopeHash, expiresAt: signed.scope.expiresAt,
      decidedAt: signed.decidedAt, consumedAt: signed.consumedAt }
  } else {
    const approvals = await client.query<ApprovalRow>(`SELECT "userId","sessionId","turnId","taskId","jobId","toolCallId","type","status","payload",
      "resourceHash","materialHash","answersHash","scopeHash","expiresAt","decidedAt","consumedAt"
      FROM "agent_approvals" WHERE "id"=$1 AND "userId"=$2 AND "sessionId"=$3 LIMIT 2 FOR UPDATE`, [scope.approvalId, scope.userId, scope.sessionId])
    if (approvals.rows.length !== 1) return null
    approval = approvals.rows[0]
  }
  if (!approval || !validConsumedApproval(approval, scope) || attempt.artifactHash !== approval.resourceHash) return null
  if (!await hasExpectedApplicationSubmissionStartMarkerWithClient(client, scope, phase)) return null
  const material = await readReviewedApplicationSubmitMaterial({ client, identity: scope, sourceTurnId,
    currentSource: true, approval: { resourceHash: approval.resourceHash!, materialHash: approval.materialHash!, answersHash: approval.answersHash!, payload: approval.payload } })
  const consumed = date(approval.consumedAt)
  if (!material || strict && !material.reviewedCoverLetter || material.artifactHash !== approval.resourceHash || !consumed) return null
  return { kind: "reviewed", sourceTurnId, reservationId: attempt.id, artifactHash: material.artifactHash, consumedAt: consumed.toISOString() }
}

function validConsumedApproval(row: ApprovalRow, scope: ApplicationSubmissionStartScope): boolean {
  const payload = record(row.payload), keys = payload ? Object.keys(payload).sort().join(",") : ""
  const expiry = date(row.expiresAt), decided = date(row.decidedAt), consumed = date(row.consumedAt)
  return row.userId === scope.userId && row.sessionId === scope.sessionId && row.turnId === scope.fillTurnId && row.taskId === scope.applicationTaskId
    && row.jobId === scope.jobId && row.toolCallId === `application-submit:${scope.applicationTaskId}` && row.type === "submit_application"
    && row.status === "consumed" && row.scopeHash === scope.constraintHash && digest(row.resourceHash) && digest(row.materialHash) && digest(row.answersHash)
    && payload?.applicationTaskId === scope.applicationTaskId && payload.jobId === scope.jobId
    && keys === "applicationTaskId,coverLetterId,jobId,resumeId" && !!expiry && !!decided && !!consumed
    && decided <= consumed && consumed < expiry
}
function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : null
}
function digest(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/.test(value) }
function date(value: Date | string | null): Date | null {
  if (value === null) return null
  const parsed = value instanceof Date ? value : new Date(value)
  return Number.isFinite(parsed.getTime()) ? parsed : null
}
function sameReservation(a: ReviewedRequestProof, b: ReviewedRequestProof): boolean {
  return a.sourceTurnId === b.sourceTurnId && a.reservationId === b.reservationId && a.artifactHash === b.artifactHash && a.consumedAt === b.consumedAt
}
export async function readApplicationSubmissionStoppedWithClient(client: PoolClient, scope: ApplicationSubmissionStartScope): Promise<boolean> {
  const state = await readApplicationSubmissionTurnStopStateWithClient(client, scope)
  return !state.sessionStatus || ["aborted", "archived", "closed", "completed", "failed", "cancelled"].includes(state.sessionStatus)
    || !state.turnStatus || ["interrupted", "cancelled", "completed", "failed"].includes(state.turnStatus) || state.interrupted
}
