import type { PoolClient } from "pg"
import { parseReviewedApplicationFillSource, type ReviewedApplicationFillSourceSelection } from "@jobcopilot/shared"
import { withExactAttemptFence } from "../queue/application-submit-fence.js"
import type { ApplicationSubmissionStartScope } from "./application-task-state.js"
import { hasReviewedSubmissionEvidence, readReviewedApplicationSubmitMaterial } from "./reviewed-application-submit-material.js"
import { acquireSourceMaterialFence } from "./source-material-fence.js"

type Phase = "marker" | "boundary"
type ProofResult<T> =
  | Readonly<{ kind: "current"; value: T; sourceTurnId: string | null }>
  | Readonly<{ kind: "superseded" }>
  | Readonly<{ kind: "invalid" }>
type ApprovalRow = {
  userId: string; sessionId: string; turnId: string | null; taskId: string | null; jobId: string | null; toolCallId: string | null
  type: string; status: string; payload: unknown; resourceHash: string | null; materialHash: string | null; answersHash: string | null
  scopeHash: string | null; expiresAt: Date | string | null; decidedAt: Date | string | null; consumedAt: Date | string | null
}
type AttemptRow = { id?: string; userId: string; jobId: string; receiptId: string; constraintHash: string; artifactHash: string; state: string }
type EventRow = { data: unknown }
declare const reviewedRequestProofBrand: unique symbol
export type ReviewedSubmissionRequestProof = Readonly<{ [reviewedRequestProofBrand]: true }>
type ReviewedRequestFacts = Readonly<{ sourceTurnId: string; reservationId: string; artifactHash: string; consumedAt: string }>
const REVIEWED_REQUEST_PROOF_VERSION = 1 as const
type IssuedProof = Readonly<{ version: typeof REVIEWED_REQUEST_PROOF_VERSION; client: PoolClient; scope: ApplicationSubmissionStartScope; facts: ReviewedRequestFacts }>
const issuedProofs = new WeakMap<object, IssuedProof>()

export function inspectReviewedSubmissionRequestProof(
  proof: unknown, client: PoolClient, scope: ApplicationSubmissionStartScope,
): Readonly<{ sourceTurnId: string; reservationId: string; artifactHash: string; consumedAt: string }> | undefined {
  if (!proof || typeof proof !== "object") return undefined
  const issued = issuedProofs.get(proof)
  return issued?.version === REVIEWED_REQUEST_PROOF_VERSION && issued.client === client && sameScopeValues(issued.scope, scope)
    ? issued.facts : undefined
}

/** Revalidates source, consumed approval and exact reservation under the shared request fence. */
export async function withReviewedApplicationSubmitRequestFence<T>(
  client: PoolClient,
  scope: ApplicationSubmissionStartScope,
  phase: Phase,
  expectedSourceTurnId: string | null | undefined,
  work: (sourceTurnId?: string, proof?: ReviewedSubmissionRequestProof) => Promise<T>,
  options: Readonly<{ issueReviewedProof?: boolean }> = {},
): Promise<ProofResult<T>> {
  const issueProof = options.issueReviewedProof === true
  if (issueProof && phase !== "marker") return { kind: "invalid" }
  const hinted = await readSource(client, scope)
  await acquireSourceMaterialFence(client, [scope.userId])
  const fenced = await withExactAttemptFence(client, scope, async () => {
    const current = await readSource(client, scope)
    if (!sameSource(hinted, current) || !matchesExpectedSource(current, expectedSourceTurnId) || current.kind === "invalid") {
      return { valid: false as const }
    }
    if (current.kind === "absent" && await hasReviewedSubmissionEvidence(client, scope)) return { valid: false as const }
    const reviewed = current.kind === "selected"
      ? await reviewedRequestIsCurrent(client, scope, phase, current.sourceTurnId, issueProof) : null
    if (current.kind === "selected" && !reviewed) return { valid: false as const }
    const facts = issueProof && current.kind === "selected" && reviewed !== true ? reviewed : null
    if (issueProof && !facts) return { valid: false as const }
    const sourceTurnId = current.kind === "selected" ? current.sourceTurnId : undefined
    if (!facts) return { valid: true as const, value: await work(sourceTurnId) }
    const proof = issueReviewedProof(client, scope, facts)
    try { return { valid: true as const, value: await work(sourceTurnId, proof) } }
    finally { issuedProofs.delete(proof) }
  })
  if (fenced.kind === "superseded") {
    return phase === "boundary" && (hinted.kind !== "absent" || expectedSourceTurnId != null)
      ? { kind: "invalid" } : fenced
  }
  return fenced.value.valid
    ? { kind: "current", value: fenced.value.value, sourceTurnId: hinted.kind === "selected" ? hinted.sourceTurnId : null }
    : { kind: "invalid" }
}

export async function readSubmissionTurnState(client: PoolClient, scope: ApplicationSubmissionStartScope): Promise<{
  readonly sessionStatus: string | undefined
  readonly turnStatus: string | undefined
  readonly interrupted: boolean | undefined
}> {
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
  return { sessionStatus: session.rows[0]?.status, turnStatus: turn.rows[0]?.status, interrupted: interrupted.rows[0]?.stopped }
}

async function readSource(client: PoolClient, scope: ApplicationSubmissionStartScope): Promise<ReviewedApplicationFillSourceSelection> {
  const result = await client.query<{ input: unknown }>(
    `SELECT "input" FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3 LIMIT 2`,
    [scope.fillTurnId, scope.sessionId, scope.userId],
  )
  return result.rows.length === 1 ? parseReviewedApplicationFillSource(result.rows[0]?.input) : { kind: "invalid" }
}

function sameSource(left: ReviewedApplicationFillSourceSelection, right: ReviewedApplicationFillSourceSelection): boolean {
  return left.kind === right.kind && (left.kind !== "selected" || right.kind === "selected" && left.sourceTurnId === right.sourceTurnId)
}

function matchesExpectedSource(current: ReviewedApplicationFillSourceSelection, expected: string | null | undefined): boolean {
  return expected === undefined || expected === null && current.kind === "absent"
    || typeof expected === "string" && current.kind === "selected" && current.sourceTurnId === expected
}

async function reviewedRequestIsCurrent(
  client: PoolClient, scope: ApplicationSubmissionStartScope, phase: Phase, sourceTurnId: string, issueProof: boolean,
): Promise<true | ReviewedRequestFacts | null> {
  if (scope.turnId !== scope.fillTurnId) return null
  const expectedCheckpoint = phase === "marker" ? "browser_active" : "submission_request_started"
  const tasks = await client.query<{ status: string; checkpoint: string; workerTaskId: string | null }>(
    `SELECT "status","checkpoint","workerTaskId" FROM "application_tasks"
      WHERE "id"=$1 AND "userId"=$2 AND "jobId"=$3 AND "sessionId"=$4 AND "fillTurnId"=$5 LIMIT 2`,
    [scope.applicationTaskId, scope.userId, scope.jobId, scope.sessionId, scope.fillTurnId],
  )
  const attempts = await client.query<AttemptRow>(
    `SELECT ${issueProof ? '"id",' : ""}"userId","jobId","receiptId","constraintHash","artifactHash","state"
      FROM "submission_attempt" WHERE "receiptId"=$1 LIMIT 2 FOR UPDATE`, [scope.approvalId],
  )
  const approvals = await client.query<ApprovalRow>(
    `SELECT "userId","sessionId","turnId","taskId","jobId","toolCallId","type","status","payload",
      "resourceHash","materialHash","answersHash","scopeHash","expiresAt","decidedAt","consumedAt"
      FROM "agent_approvals" WHERE "id"=$1 AND "userId"=$2 AND "sessionId"=$3 LIMIT 2 FOR UPDATE`,
    [scope.approvalId, scope.userId, scope.sessionId],
  )
  const starts = await client.query<EventRow>(
    `SELECT "data" FROM "application_task_events" WHERE "taskId"=$1 AND "type"='submission_execution_started'
      AND "actor"='worker' AND "data"->>'approvalId'=$2 LIMIT 2`, [scope.applicationTaskId, scope.approvalId],
  )
  const task = tasks.rows[0], attempt = attempts.rows[0], approval = approvals.rows[0]
  if (tasks.rows.length !== 1 || !task || task.status !== "filling" || task.checkpoint !== expectedCheckpoint
    || task.workerTaskId !== scope.workerTaskId) return null
  if (attempts.rows.length !== 1 || !attempt || attempt.userId !== scope.userId || attempt.jobId !== scope.jobId
    || attempt.receiptId !== scope.approvalId || attempt.constraintHash !== scope.constraintHash || attempt.state !== "reserved") return null
  if (approvals.rows.length !== 1 || !approval || !validConsumedApproval(approval, scope)
    || attempt.artifactHash !== approval.resourceHash) return null
  if (phase === "marker" ? starts.rows.length !== 0 : starts.rows.length !== 1 || !matchesStartEvent(starts.rows[0]?.data, scope)) return null
  if (issueProof && (typeof attempt.id !== "string" || attempt.id.length === 0)) return null
  const proof = await readReviewedApplicationSubmitMaterial({
    client, identity: scope, sourceTurnId,
    approval: {
      resourceHash: approval.resourceHash!, materialHash: approval.materialHash!, answersHash: approval.answersHash!,
      payload: approval.payload,
    },
    currentSource: true,
  })
  if (proof?.artifactHash !== approval.resourceHash) return null
  if (!issueProof) return true
  const consumedAt = date(approval.consumedAt)
  return consumedAt ? {
    sourceTurnId, reservationId: attempt.id!, artifactHash: proof.artifactHash, consumedAt: consumedAt.toISOString(),
  } : null
}

function issueReviewedProof(
  client: PoolClient, scope: ApplicationSubmissionStartScope, facts: ReviewedRequestFacts,
): ReviewedSubmissionRequestProof {
  const token = Object.freeze({}) as ReviewedSubmissionRequestProof
  issuedProofs.set(token, { version: REVIEWED_REQUEST_PROOF_VERSION, client, scope: Object.freeze({ ...scope }), facts: Object.freeze({ ...facts }) })
  return token
}

function sameScopeValues(left: ApplicationSubmissionStartScope, right: ApplicationSubmissionStartScope): boolean {
  try {
    const leftKeys = Object.keys(left).sort(), rightKeys = Object.keys(right).sort()
    return leftKeys.length === rightKeys.length && leftKeys.every((key, index) => key === rightKeys[index]
      && (left as unknown as Record<string, unknown>)[key] === (right as unknown as Record<string, unknown>)[key])
  } catch { return false }
}

function validConsumedApproval(row: ApprovalRow, scope: ApplicationSubmissionStartScope): boolean {
  const payload = record(row.payload), keys = payload ? Object.keys(payload).sort().join(",") : ""
  const expiry = date(row.expiresAt), decided = date(row.decidedAt), consumed = date(row.consumedAt)
  return row.userId === scope.userId && row.sessionId === scope.sessionId && row.turnId === scope.fillTurnId
    && row.taskId === scope.applicationTaskId && row.jobId === scope.jobId && row.toolCallId === `application-submit:${scope.applicationTaskId}`
    && row.type === "submit_application" && row.status === "consumed" && row.scopeHash === scope.constraintHash
    && digest(row.resourceHash) && digest(row.materialHash) && digest(row.answersHash)
    && payload?.applicationTaskId === scope.applicationTaskId && payload.jobId === scope.jobId
    && keys === "applicationTaskId,coverLetterId,jobId,resumeId"
    && expiry !== null && decided !== null && consumed !== null && decided <= consumed && consumed <= expiry
}

function matchesStartEvent(value: unknown, scope: ApplicationSubmissionStartScope): boolean {
  const event = record(value)
  return Boolean(event && Object.keys(event).sort().join(",") === "applicationTaskId,approvalId,constraintHash,executionId,fillTurnId,jobId,sessionId,userId,workerTaskId"
    && event.approvalId === scope.approvalId && event.applicationTaskId === scope.applicationTaskId && event.constraintHash === scope.constraintHash
    && event.executionId === scope.executionId && event.fillTurnId === scope.fillTurnId && event.jobId === scope.jobId
    && event.sessionId === scope.sessionId && event.userId === scope.userId && event.workerTaskId === scope.workerTaskId)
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
