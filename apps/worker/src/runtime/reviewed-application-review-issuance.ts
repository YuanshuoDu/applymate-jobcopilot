import type { Pool, PoolClient } from "pg"
import {
  isApprovalHash, REVIEWED_APPLICATION_REVIEW_INTENT, TurnIntentSchema, validate, type TurnIntent,
} from "@jobcopilot/agent-protocol"
import { hashReviewedApplicationMaterialProof, type ReviewedApplicationMaterialProof } from "@jobcopilot/shared"
import { acquireSourceMaterialFence } from "../db/source-material-fence.js"
import { hashArtifactContent } from "./subagents/artifact-adapters.js"
import { readSelectedJobReviewedArtifactWithClient, type SelectedJobReviewedArtifact } from "./selected-job-reviewed-artifact-read.js"
import { createPgApprovalStore } from "./approval/pg-store.js"
import type { ApprovalScopeInput } from "./approval/types.js"
import { loadSelectedJobArtifactContext } from "./subagents/selected-job-artifact-context.js"
import { assertSessionWorkAdmission, isSessionPauseRequestedError } from "./session-gate.js"
import {
  hasReviewedApplicationReviewBinding, loadReviewedApplicationReviewApproval, lockOrCreateReviewedApplicationTask, REVIEW_BINDING_SCHEMA,
  lockRejectedReviewTask, readRejectedReviewedApplicationReview, readReviewedApplicationReviewReplay, writeReviewedApplicationReviewBinding,
  type ReviewApprovalHashes, type ReviewedApplicationReviewBinding,
} from "./reviewed-application-review-task.js"
import type { TurnLease } from "./turns/lease.js"

export const REVIEW_APPLICATION_TITLE = "Review selected application"
export const REVIEW_APPLICATION_BODY = "Approve these reviewed materials for a later form fill. This approval does not authorize submission."
const TTL_MS = 15 * 60_000
type Row = Record<string, unknown>
type ReviewIssuanceStage = "preflight" | "begin" | "tenant_context" | "source_fence" | "session_lock" | "session_admission" | "turn_lock"
  | "root_lock" | "prior_approval" | "rejected_task" | "rejected_replay" | "artifact_context" | "application_task"
  | "selected_artifact" | "approval_hashes" | "stored_approval" | "approval_replay" | "binding_conflict" | "approval_issue"
  | "approval_receipt" | "binding_write" | "commit"
export type ReviewedApplicationReviewIntent = Extract<TurnIntent, { kind: typeof REVIEWED_APPLICATION_REVIEW_INTENT.kind }>
type Queryable = Pick<PoolClient, "query">
export type ReviewedApplicationReviewResult = Readonly<{ status: "issued" | "waiting" | "approved" | "rejected"; approvalId: string; waitItemId: string }>
  | Readonly<{ status: "denied" }>

/** Issue or replay one canonical review_application Wait for an exact, current selected-job proof. */
export async function issueOrReplayReviewedApplicationReview(input: {
  pool: Pool; lease: TurnLease; rootTaskId: string; intent: unknown; now?: Date
}): Promise<ReviewedApplicationReviewResult> {
  const { lease } = input
  const now = input.now ?? new Date(), request = parseReviewedApplicationReviewIntent(input.intent)
  if (!request || request.sourceTurnId === lease.turnId || !hasLeaseIdentity(lease, input.rootTaskId) || !date(now)) {
    diagnoseReviewIssuance("denied", "preflight")
    return { status: "denied" }
  }
  const approvalId = reviewedApplicationApprovalId(lease.turnId), toolCallId = `review_application:${lease.turnId}`
  const client = await input.pool.connect()
  let open = false, stage: ReviewIssuanceStage = "begin"
  try {
    await client.query("BEGIN"); open = true
    stage = "tenant_context"
    await client.query("SELECT set_config($1,$2,true)", ["app.user_id", lease.userId])
    stage = "source_fence"
    await acquireSourceMaterialFence(client, [lease.userId])
    stage = "session_lock"
    if (!await lockSession(client, lease)) return await denyReviewIssuance(client, stage)
    stage = "session_admission"
    await assertSessionWorkAdmission(client, { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId })
    stage = "turn_lock"
    const lockedTurn = await lockReviewTurn(client, lease, input.rootTaskId, request)
    if (!lockedTurn) return await denyReviewIssuance(client, stage)
    stage = "root_lock"
    if (!await lockLiveRoot(client, lease, input.rootTaskId, lockedTurn.leaseExpiresAt)) return await denyReviewIssuance(client, stage)
    const { revision } = lockedTurn
    stage = "prior_approval"
    const priorRows = (await client.query(`SELECT "taskId", "status" FROM "agent_approvals"
      WHERE "id"=$1 AND "userId"=$2 AND "sessionId"=$3 AND "turnId"=$4 LIMIT 2`,
    [approvalId, lease.userId, lease.sessionId, lease.turnId])).rows
    if (priorRows.length > 1) return await denyReviewIssuance(client, stage)
    const prior = record(priorRows[0])
    if (prior?.status === "rejected") {
      stage = "rejected_task"
      if (!text(prior.taskId, 256) || !await lockRejectedReviewTask(client, {
        userId: lease.userId, sessionId: lease.sessionId, jobId: request.jobId, taskId: prior.taskId,
      })) return await denyReviewIssuance(client, stage)
      const stored = await loadReviewedApplicationReviewApproval(client, approvalId, lease)
      if (stored.length !== 1) return await denyReviewIssuance(client, "rejected_replay")
      const replay = await readRejectedReviewedApplicationReview(client, {
        value: stored[0], lease, intent: request, applicationTaskId: prior.taskId, approvalId, toolCallId,
        title: REVIEW_APPLICATION_TITLE, body: REVIEW_APPLICATION_BODY,
      })
      if (!replay) return await denyReviewIssuance(client, "rejected_replay")
      return await finish(client, "COMMIT", replay)
    }
    stage = "artifact_context"
    const context = await loadSelectedJobArtifactContext(client, lease.userId, request.jobId)
    if (context.preparation.jobId !== request.jobId || !text(context.baseResumeId, 256)) return await denyReviewIssuance(client, stage)
    stage = "application_task"
    const applicationTaskId = await lockOrCreateReviewedApplicationTask(client, {
      userId: lease.userId, sessionId: lease.sessionId, jobId: request.jobId, resumeId: context.baseResumeId, now,
    })
    if (!applicationTaskId) return await denyReviewIssuance(client, stage)
    stage = "selected_artifact"
    const proof = await readSelectedJobReviewedArtifactWithClient(client, {
      userId: lease.userId, sessionId: lease.sessionId, jobId: request.jobId, sourceTurnId: request.sourceTurnId,
    })
    if (!proof || proof.jobId !== request.jobId || proof.sourceTurnId !== request.sourceTurnId
      || proof.sourceDigest !== context.preparation.sourceDigest) return await denyReviewIssuance(client, stage)
    stage = "approval_hashes"
    const hashes = await approvalHashes(lease, applicationTaskId, proof)
    if (!hashes) return await denyReviewIssuance(client, stage)
    const scope = scopeInput(lease, request, toolCallId, hashes, revision, new Date(now.getTime() + TTL_MS))
    stage = "stored_approval"
    const stored = await loadReviewedApplicationReviewApproval(client, approvalId, lease)
    if (stored.length > 1) return await denyReviewIssuance(client, stage)
    if (stored.length === 1) {
      const replay = await readReviewedApplicationReviewReplay(client, { value: stored[0], lease, intent: request,
        proof: proofProjection(proof), applicationTaskId, approvalId, toolCallId, hashes, title: REVIEW_APPLICATION_TITLE, body: REVIEW_APPLICATION_BODY, now })
      if (!replay) return await denyReviewIssuance(client, "approval_replay")
      return await finish(client, "COMMIT", replay)
    }
    stage = "binding_conflict"
    if (await hasReviewedApplicationReviewBinding(client, applicationTaskId, lease.turnId, approvalId)) return await denyReviewIssuance(client, stage)
    const store = createPgApprovalStore(input.pool, { userId: lease.userId })
    stage = "approval_issue"
    const issued = await store.issueInTransaction(client, {
      approvalId, taskId: applicationTaskId, scope, title: REVIEW_APPLICATION_TITLE, body: REVIEW_APPLICATION_BODY, payload: { applicationTaskId, jobId: request.jobId },
      impact: { externalSubmission: false, jobId: request.jobId },
    })
    const receipt = issued.approval
    stage = "approval_receipt"
    if (!issuedReceiptMatches(receipt, scope, applicationTaskId, approvalId)) throw new Error("review_receipt_invalid")
    const binding = bindingFor(lease, request, proof, applicationTaskId, approvalId, toolCallId, hashes, revision, scope.expiresAt)
    stage = "binding_write"
    await writeReviewedApplicationReviewBinding(client, binding, now)
    stage = "commit"
    await client.query("COMMIT"); open = false
    return { status: "issued", approvalId, waitItemId: `agent-wait:approval:${approvalId}` }
  } catch (error) {
    if (open) await client.query("ROLLBACK").catch(() => undefined)
    if (isSessionPauseRequestedError(error)) throw error
    diagnoseReviewIssuance("exception", stage)
    return { status: "denied" }
  } finally { client.release() }
}

async function lockSession(client: Queryable, lease: TurnLease): Promise<boolean> {
  const result = await client.query(`SELECT "id" FROM "agent_sessions" WHERE "id"=$1 AND "userId"=$2
    AND "status" NOT IN ('aborted','archived') FOR UPDATE`, [lease.sessionId, lease.userId])
  return result.rows.length === 1
}
async function lockReviewTurn(client: Queryable, lease: TurnLease, rootTaskId: string,
  intent: ReviewedApplicationReviewIntent): Promise<{ revision: number; leaseExpiresAt: Date } | null> {
  const result = await client.query(`SELECT "rootTaskId", "input", "revision", "leaseExpiresAt" FROM "agent_turns"
    WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3
      AND "source"='user' AND "executionMode"='canonical_task_graph' AND "status"='in_progress'
      AND "rootTaskId"=$4 AND "leaseOwnerId"=$5 AND "leaseVersion"=$6
      AND "leaseExpiresAt">clock_timestamp() FOR UPDATE`,
  [lease.turnId, lease.sessionId, lease.userId, rootTaskId, lease.ownerId, lease.leaseVersion])
  if (result.rows.length !== 1) return null
  const row = record(result.rows[0]), envelope = record(row?.input)
  const persisted = parseReviewedApplicationReviewIntent(envelope?.intent), leaseExpiresAt = date(row?.leaseExpiresAt)
  if (!row || !leaseExpiresAt || row.rootTaskId !== rootTaskId || !Number.isSafeInteger(row.revision) || Number(row.revision) < 0
    || !envelope || ["selectedJobPreparation", "verifiedShortlistSelection", "verificationRequirements"].some(key => Object.hasOwn(envelope, key))
    || !persisted || persisted.sourceTurnId !== intent.sourceTurnId || persisted.jobId !== intent.jobId) return null
  return { revision: Number(row.revision), leaseExpiresAt }
}
async function lockLiveRoot(client: Queryable, lease: TurnLease, rootTaskId: string, turnExpiry: Date): Promise<boolean> {
  const result = await client.query(`SELECT root."id", root."status", root."role", root."taskType", root."depth", root."attemptCount", root."leaseOwner",
      root."leaseExpiresAt", root."interruptRequestedAt", root."failureReason", root."completedAt", root."closedAt", root."nextAttemptAt"
    FROM "sub_agent_tasks" AS root
    JOIN "agent_sessions" AS session ON session."id"=root."sessionId" AND session."userId"=$2
    JOIN "agent_turns" AS turn ON turn."id"=root."turnId" AND turn."sessionId"=session."id" AND turn."userId"=session."userId"
    WHERE root."id"=$1 AND root."sessionId"=$3 AND root."turnId"=$4 AND turn."rootTaskId"=$1
      AND root."rootTaskId"=$1 AND root."parentTaskId" IS NULL AND root."role"='orchestrator' AND root."taskType"='root' AND root."depth"=0
      AND root."status"='running' AND root."leaseOwner"=$5 AND root."attemptCount"=1
      AND date_trunc('milliseconds',root."leaseExpiresAt")=date_trunc('milliseconds',$6::timestamptz)
      AND root."leaseExpiresAt">clock_timestamp() AND root."interruptRequestedAt" IS NULL AND root."failureReason" IS NULL
      AND root."completedAt" IS NULL AND root."closedAt" IS NULL AND root."nextAttemptAt" IS NULL FOR UPDATE OF root`,
  [rootTaskId, lease.userId, lease.sessionId, lease.turnId, lease.ownerId, turnExpiry])
  const row = record(result.rows[0])
  return result.rows.length === 1 && row?.id === rootTaskId && row.status === "running" && row.role === "orchestrator"
    && row.taskType === "root" && row.depth === 0 && row.attemptCount === 1 && row.leaseOwner === lease.ownerId
    && sameMillis(row.leaseExpiresAt, turnExpiry) && row.interruptRequestedAt === null && row.failureReason === null
    && row.completedAt === null && row.closedAt === null && row.nextAttemptAt === null
}

async function approvalHashes(lease: TurnLease, applicationTaskId: string, proof: SelectedJobReviewedArtifact): Promise<ReviewApprovalHashes | null> {
  const projected = proofProjection(proof), materialHash = await hashReviewedApplicationMaterialProof(projected)
  const resourceHash = bareHash(hashArtifactContent({ kind: "review_application", userId: lease.userId,
    sessionId: lease.sessionId, jobId: proof.jobId, applicationTaskId }))
  const answersHash = bareHash(hashArtifactContent({ kind: "review_application", formAnswers: null }))
  return materialHash && isApprovalHash(materialHash) && isApprovalHash(resourceHash) && isApprovalHash(answersHash)
    ? { resourceHash, materialHash, answersHash } : null
}
function scopeInput(lease: TurnLease, intent: ReviewedApplicationReviewIntent, toolCallId: string, hashes: ReviewApprovalHashes, revision: number, expiresAt: Date): ApprovalScopeInput {
  return { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, jobId: intent.jobId, toolCallId,
    action: "review_application", ...hashes, revision, expiresAt }
}
function bindingFor(lease: TurnLease, intent: ReviewedApplicationReviewIntent, proof: SelectedJobReviewedArtifact, applicationTaskId: string,
  approvalId: string, toolCallId: string, hashes: ReviewApprovalHashes, revision: number, expiresAt: Date): ReviewedApplicationReviewBinding {
  return {
    schemaVersion: REVIEW_BINDING_SCHEMA, approvalId, reviewTurnId: lease.turnId,
    applicationTaskId, userId: lease.userId, sessionId: lease.sessionId, jobId: intent.jobId, proof: proofProjection(proof),
    receiptScope: { action: "review_application", toolCallId, ...hashes, revision, expiresAt: expiresAt.toISOString() },
  }
}
function proofProjection(value: SelectedJobReviewedArtifact): ReviewedApplicationMaterialProof {
  return { jobId: value.jobId, sourceTurnId: value.sourceTurnId, rootTaskId: value.rootTaskId, graphRevision: value.graphRevision,
    writerTaskId: value.writerTaskId, reviewerTaskId: value.reviewerTaskId, reviewerToolCallId: value.reviewerToolCallId,
    reviewHash: value.reviewHash, artifactId: value.artifactId, version: value.version, contentHash: value.contentHash, sourceDigest: value.sourceDigest }
}
function issuedReceiptMatches(receipt: { id: string; type: string; status: string; payload: unknown; scopeHash: string; scope: Record<string, unknown> },
  scope: ApprovalScopeInput, taskId: string, id: string): boolean {
  const payload = record(receipt.payload), saved = receipt.scope
  return receipt.id === id && receipt.type === "review_application" && receipt.status === "pending" && isApprovalHash(receipt.scopeHash)
    && payload !== null && exactKeys(payload, "applicationTaskId,jobId") && payload.applicationTaskId === taskId && payload.jobId === scope.jobId
    && saved.userId === scope.userId && saved.sessionId === scope.sessionId && saved.turnId === scope.turnId && saved.jobId === scope.jobId
    && saved.toolCallId === scope.toolCallId && saved.action === scope.action && saved.resourceHash === scope.resourceHash
    && saved.materialHash === scope.materialHash && saved.answersHash === scope.answersHash && saved.revision === scope.revision
    && saved.expiresAt === scope.expiresAt.toISOString()
}

export function parseReviewedApplicationReviewIntent(value: unknown): ReviewedApplicationReviewIntent | null {
  const row = record(value)
  if (!row || row.kind !== REVIEWED_APPLICATION_REVIEW_INTENT.kind || !validate(TurnIntentSchema, row)
    || !text(row.jobId, 256) || !text(row.sourceTurnId, 256)) return null
  return { ...REVIEWED_APPLICATION_REVIEW_INTENT, jobId: row.jobId, sourceTurnId: row.sourceTurnId }
}
function hasLeaseIdentity(lease: TurnLease, rootTaskId: string): boolean {
  return [lease.userId, lease.sessionId, lease.turnId, lease.ownerId, rootTaskId].every(value => text(value, 256))
    && Number.isSafeInteger(lease.leaseVersion) && lease.leaseVersion > 0
}
export function reviewedApplicationApprovalId(turnId: string): string { return `reviewed-application-review:${turnId}` }
function bareHash(value: string): string { return value.startsWith("sha256:") ? value.slice(7) : value }
function sameMillis(value: unknown, expected: Date): boolean {
  const parsed = date(value)
  return parsed !== null && parsed.getTime() === expected.getTime()
}
function date(value: unknown): Date | null {
  const parsed = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null
  return parsed && Number.isFinite(parsed.getTime()) ? parsed : null
}
function record(value: unknown): Row | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return null } })() : value
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  try { const prototype = Object.getPrototypeOf(parsed); return (prototype === Object.prototype || prototype === null)
    && Object.getOwnPropertySymbols(parsed).length === 0 ? parsed as Row : null } catch { return null }
}
function exactKeys(value: Row, keys: string): boolean { return Object.keys(value).sort().join(",") === keys }
function text(value: unknown, limit: number): value is string { return typeof value === "string" && value.trim().length > 0 && value.length <= limit }
async function finish<T>(client: PoolClient, command: "COMMIT" | "ROLLBACK", result: T): Promise<T> {
  await client.query(command)
  return result
}
function diagnoseReviewIssuance(outcome: "denied" | "exception", stage: ReviewIssuanceStage): void {
  if (process.env.NODE_ENV === "test" && process.env.AGENT_REVIEWED_APPLICATION_REVIEW_ISSUANCE_DIAGNOSTICS === "1") console.info(`reviewed_application_review_issuance_${outcome}=${stage}`)
}
async function denyReviewIssuance(client: PoolClient, stage: ReviewIssuanceStage): Promise<{ status: "denied" }> {
  diagnoseReviewIssuance("denied", stage)
  return await finish(client, "ROLLBACK", { status: "denied" })
}
