import type { PoolClient } from "pg"
import { hashApprovalScope } from "@jobcopilot/agent-protocol"
import {
  bindReviewedApplicationSubmissionMaterial,
  buildApplicationSubmissionManifest,
  hashAgentReceiptValue,
  hashApplicationSubmissionMaterial,
  matchesReviewedApplicationMaterialProof,
  parseReviewedApplicationFillBrowserStartEvent,
  type LegacyApplicationSubmissionMaterial,
  type ReviewedApplicationSubmissionMaterial,
} from "@jobcopilot/shared"
import { protocolScope, type ApprovalScopeInput } from "../runtime/approval/types.js"
import {
  readCurrentReviewedFillMaterial,
  reviewedApplicationFillSelector,
  type ReviewedApplicationFillSelector,
} from "../runtime/reviewed-application-fill-binding.js"
import { hashArtifactContent } from "../runtime/subagents/artifact-adapters.js"
import {
  matchesReviewedApplicationFillReadback,
  type ReviewedApplicationFillReadback,
} from "../runtime/subagents/application-fill-reviewed-readback.js"
import type { SubagentLease } from "../runtime/subagents/types.js"
import { AgentArtifactRepositoryError, insertAgentArtifactBaseWithClient, type AgentArtifactBaseInsert, type AgentArtifactRow } from "./agent-artifact-repo.js"

type Client = Pick<PoolClient, "query">
type ApprovalRow = {
  userId: string; sessionId: string; turnId: string | null; jobId: string | null; type: string; taskId: string | null; status: string
  toolCallId: string | null; payload: unknown; resourceHash: string | null; materialHash: string | null; answersHash: string | null
  scopeHash: string | null; nonceHash: string | null; revision: number; expiresAt: Date | string | null
}
type Selection = { kind: "legacy" } | { kind: "invalid" }
  | { kind: "reviewed"; material: ReviewedApplicationSubmissionMaterial }

export async function readApplicationFillCompletionHint(client: Client, lease: SubagentLease): Promise<ReviewedApplicationFillSelector> {
  const result = await client.query<{ input: unknown }>(
    'SELECT "input" FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3',
    [lease.turnId, lease.sessionId, lease.userId],
  )
  return result.rows.length === 1 ? reviewedApplicationFillSelector(result.rows[0]?.input) : { kind: "invalid" }
}

/** Resolves material after the source fence and exact fill-scope locks. */
export async function readApplicationFillCompletionMaterial(client: Client, input: {
  lease: SubagentLease
  hint: ReviewedApplicationFillSelector
  lockedInput: unknown
  payload: LegacyApplicationSubmissionMaterial
  readback?: ReviewedApplicationFillReadback
  replay: boolean
}): Promise<Selection> {
  const { lease, hint, payload, readback, replay } = input
  const selector = reviewedApplicationFillSelector(input.lockedInput)
  if (selector.kind === "invalid" || selector.kind !== hint.kind
    || (selector.kind === "selected" && (hint.kind !== "selected" || hint.sourceTurnId !== selector.sourceTurnId))) {
    return { kind: "invalid" }
  }

  const events = await client.query<{ actor: string; data: unknown }>(
    `SELECT "actor", "data" FROM "application_task_events" WHERE "taskId" = $1
       AND "type" = 'reviewed_application_fill_browser_started'
       AND ("data"->>'fillTurnId' = $2 OR "data"->>'fillTurnId' IS NULL) LIMIT 2`,
    [payload.applicationTaskId, lease.turnId],
  )
  if (selector.kind === "absent") return { kind: events.rows.length === 0 && !readback ? "legacy" : "invalid" }

  const event = events.rows[0]
  const binding = events.rows.length === 1 && event?.actor === "worker" ? parseReviewedApplicationFillBrowserStartEvent(event.data) : null
  if (!binding || binding.userId !== lease.userId || binding.sessionId !== lease.sessionId || binding.fillTurnId !== lease.turnId
    || binding.jobId !== payload.jobId || binding.applicationTaskId !== payload.applicationTaskId || binding.fillerTaskId !== lease.id
    || binding.proof.sourceTurnId !== selector.sourceTurnId || binding.attemptCount > lease.attemptCount) return { kind: "invalid" }

  // The expiry in the event is the claimed snapshot; a heartbeat can extend the locked row's live expiry.
  if (!replay || binding.attemptCount === lease.attemptCount) {
    if (binding.attemptCount !== lease.attemptCount || binding.leaseOwner !== lease.ownerId
      || !(lease.leaseExpiresAt instanceof Date) || !Number.isFinite(lease.leaseExpiresAt.getTime())
      || binding.leaseExpiresAt !== lease.leaseExpiresAt.toISOString()) return { kind: "invalid" }
  }
  if (!replay && !readback) return { kind: "invalid" }

  const current = await readCurrentReviewedFillMaterial(client, {
    userId: lease.userId, sessionId: lease.sessionId, jobId: payload.jobId, sourceTurnId: selector.sourceTurnId,
  })
  if (!current) return { kind: "invalid" }
  const { content, ...proof } = current
  const material = await bindReviewedApplicationSubmissionMaterial(payload, proof)
  if (!material || !await matchesReviewedApplicationMaterialProof(material, binding.proof)
    || ((!replay || readback) && !matchesReviewedApplicationFillReadback(readback, binding, material.reviewedCoverLetterHash, content))) {
    return { kind: "invalid" }
  }
  return { kind: "reviewed", material }
}

export async function reviewedFillLeaseStillLive(client: Client, lease: SubagentLease): Promise<boolean> {
  if (lease.signal.aborted || lease.interruptRequestedAt) return false
  const result = await client.query(
    `SELECT "id" FROM "sub_agent_tasks" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3
       AND "role" = 'application_filler' AND "taskType" = 'application_fill_for_review' AND "status" = 'running'
       AND "leaseOwner" = $4 AND "attemptCount" = $5 AND "leaseExpiresAt" > clock_timestamp() AND "interruptRequestedAt" IS NULL`,
    [lease.id, lease.sessionId, lease.turnId, lease.ownerId, lease.attemptCount],
  )
  return result.rowCount === 1 && !lease.signal.aborted
}

export function approvalResourceHash(value: string): string | undefined {
  const match = /^sha256:([a-f0-9]{64})$/.exec(value)
  return match?.[0] === value ? match[1] : undefined
}

export async function writeReviewedApplicationFillManifest(
  client: Client, userId: string, material: ReviewedApplicationSubmissionMaterial, answersHash: string,
): Promise<string | null> {
  const content = buildApplicationSubmissionManifest(material, answersHash)
  if (!content || !("reviewedCoverLetterHash" in content)) throw new Error("Reviewed application submission manifest is invalid")
  const expected = artifactIdentity(userId, material, content)
  let artifact: AgentArtifactRow
  try {
    artifact = await insertAgentArtifactBaseWithClient(client, expected)
  } catch (error: unknown) {
    if (error instanceof AgentArtifactRepositoryError && error.code === "receipt_conflict") return null
    throw error
  }
  if (!sameArtifact(artifact, expected)) throw new Error("Reviewed application submission manifest conflicts with immutable evidence")
  return artifact.hash
}

export async function hasExistingApplicationFillCompletion(client: Client, input: {
  lease: SubagentLease
  payload: LegacyApplicationSubmissionMaterial
  confirmedAnswers: unknown
  turnRevision: number
  approvedOnly: boolean
  reviewed?: ReviewedApplicationSubmissionMaterial
}): Promise<boolean> {
  const { lease, payload, confirmedAnswers, turnRevision, approvedOnly, reviewed } = input
  const turnId = lease.turnId
  if (!turnId) return false
  const answersHash = await hashAgentReceiptValue("answers", confirmedAnswers ?? null)
  const materialHash = reviewed ? await hashApplicationSubmissionMaterial(reviewed) : await hashAgentReceiptValue("material", payload)
  const content = reviewed ? buildApplicationSubmissionManifest(reviewed, answersHash)
    : { schemaVersion: "agent-harness.application-submission.v1", ...payload, answersHash }
  if (!content || !materialHash) return false
  let expected: AgentArtifactBaseInsert
  try { expected = artifactIdentity(lease.userId, payload, content) } catch { return false }
  const artifacts = await client.query<AgentArtifactRow>(
    `SELECT "id", "userId", "jobId", "artifactType", "lifecycle", "baseId", "baseHash", "content", "hash", "constraintHash", "provenanceRefs", "evidenceRefs", "previousHash", "version"
       FROM "agent_artifact" WHERE "id" = $1 AND "userId" = $2`,
    [expected.id, lease.userId],
  )
  const artifact = artifacts.rows[0]
  if (!artifact || !sameArtifact(artifact, expected)) return false
  const resourceHash = approvalResourceHash(expected.hash)
  if (!resourceHash) return false

  const found = await client.query<ApprovalRow>(
    `SELECT "id", "userId", "sessionId", "turnId", "jobId", "type", "taskId", "status", "toolCallId", "payload", "resourceHash", "materialHash", "answersHash", "scopeHash", "nonceHash", "revision", "expiresAt"
       FROM "agent_approvals" WHERE "id" = $1 AND "userId" = $2 AND "status" IN ('pending', 'approved')`,
    [`application-fill:${payload.applicationTaskId}:${turnId}`, lease.userId],
  )
  const approval = found.rows[0]
  const expiration = approval?.expiresAt
  const expiresAt = expiration instanceof Date ? expiration : expiration ? new Date(expiration) : null
  const toolCallId = `application-submit:${payload.applicationTaskId}`
  if (found.rows.length !== 1 || !approval || !expiresAt || !Number.isFinite(expiresAt.getTime()) || !approval.nonceHash || !approval.scopeHash
    || !["pending", "approved"].includes(approval.status) || (approvedOnly && approval.status !== "approved")
    || approval.userId !== lease.userId || approval.sessionId !== lease.sessionId || approval.turnId !== turnId
    || approval.jobId !== payload.jobId || approval.taskId !== payload.applicationTaskId || approval.type !== "submit_application"
    || approval.toolCallId !== toolCallId || approval.resourceHash !== resourceHash
    || approval.materialHash !== materialHash || approval.answersHash !== answersHash || !exactSubmissionPayload(approval.payload, payload)
    || !Number.isSafeInteger(approval.revision) || approval.revision + 1 !== turnRevision) return false
  const scope: ApprovalScopeInput = {
    userId: approval.userId, sessionId: approval.sessionId, turnId, jobId: payload.jobId, toolCallId,
    action: "submit_application", resourceHash, materialHash, answersHash, revision: approval.revision, expiresAt,
  }
  return await hashApprovalScope(protocolScope(scope, approval.nonceHash)) === approval.scopeHash
}

function artifactIdentity(
  userId: string, payload: LegacyApplicationSubmissionMaterial, content: unknown,
): AgentArtifactBaseInsert {
  const taskRef = `application-task:${payload.applicationTaskId}`
  return {
    id: `application:${payload.applicationTaskId}`, userId, jobId: payload.jobId, artifactType: "application", content,
    hash: hashArtifactContent(content),
    constraintHash: hashArtifactContent({ applicationTaskId: payload.applicationTaskId, jobId: payload.jobId }),
    provenanceRefs: [taskRef], evidenceRefs: [taskRef],
  }
}

function sameArtifact(artifact: AgentArtifactRow, expected: AgentArtifactBaseInsert): boolean {
  let contentHash: string
  try { contentHash = hashArtifactContent(artifact.content) } catch { return false }
  return artifact.id === expected.id && artifact.userId === expected.userId && artifact.jobId === expected.jobId
    && artifact.artifactType === "application" && artifact.lifecycle === "base" && artifact.baseId === expected.id
    && artifact.baseHash === expected.hash && artifact.hash === expected.hash && artifact.constraintHash === expected.constraintHash
    && exactRef(artifact.provenanceRefs, expected.provenanceRefs[0]) && exactRef(artifact.evidenceRefs, expected.evidenceRefs[0])
    && artifact.previousHash === null && artifact.version === 1 && contentHash === expected.hash
}

function exactRef(value: unknown, ref: string): boolean {
  return Array.isArray(value) && value.length === 1 && value[0] === ref
}

function exactSubmissionPayload(value: unknown, expected: LegacyApplicationSubmissionMaterial): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const payload = value as Record<string, unknown>
  return Object.getPrototypeOf(value) === Object.prototype && Object.keys(payload).sort().join(",") === "applicationTaskId,coverLetterId,jobId,resumeId"
    && payload.applicationTaskId === expected.applicationTaskId && payload.jobId === expected.jobId && payload.resumeId === expected.resumeId && payload.coverLetterId === expected.coverLetterId
}
