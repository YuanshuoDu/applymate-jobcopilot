import { createHash } from "node:crypto"
import type { Prisma } from "@prisma/client"
import {
  hashApprovalNonce, hashApprovalScope, isApprovalHash, OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
  REVIEWED_APPLICATION_REVIEW_INTENT, TurnIntentSchema, validate,
} from "@jobcopilot/agent-protocol"
import {
  canonicalJson, hashReviewedApplicationMaterialProof, readAgentSelectedJobMaterial,
  type AgentSelectedJobMaterialQueryClient, type AgentSelectedJobQueryParameter, type ReviewedApplicationMaterialProof,
} from "@jobcopilot/shared"

import { hashArtifactContent } from "../artifacts/hash"
import { waitItemId } from "../broker/item-ids"
import { readOwnedCoverLetterHead, readOwnedReviewedCoverLetterVersion } from "./owned-agent-artifact-read"
import { protocolScope } from "./types"

const ISSUED_EVENT = "reviewed_application_review_issued"
const BINDING_SCHEMA = "agent-harness.v2.reviewed-application-review-binding.v1"
const APPROVAL_PREFIX = "reviewed-application-review:"
const TOOL_CALL_PREFIX = "review_application:"
const REVIEW_TITLE = "Review selected application"
const REVIEW_BODY = "Approve these reviewed materials for a later form fill. This approval does not authorize submission."
const UNAVAILABLE = Object.freeze({ status: "unavailable" } as const)
type WaitFailure = "wait_item" | "wait_content" | "wait_events" | "wait_event_scope" | "wait_request"
  | "wait_start_missing" | "wait_start_task" | "wait_start_item" | "wait_start_idempotency" | "wait_start_payload"
type DiagnosticCategory = "input" | "approval" | "source_fence" | "turn" | "issuance" | "nonce" | WaitFailure
  | "task" | "artifact" | "material" | "exception" | "accepted"
type Tx = Prisma.TransactionClient
type Row = Record<string, unknown>
type Approval = Prisma.AgentApprovalGetPayload<{}>
type Input = Readonly<{
  userId: string; sessionId: string; approvalId: string; decision: "approved" | "rejected"; now: Date
  sourceMaterialFenceAcquired: boolean; receiptNonce?: unknown; requestedSourceTurnId?: unknown
}>
type Result = typeof UNAVAILABLE | { status: "legacy" } | { status: "reviewed_rejected" }
  | { status: "reviewed_approved"; jobId: string; sourceTurnId: string }

function diagnose(category: DiagnosticCategory): void {
  if (process.env.NODE_ENV === "test" && process.env.AGENT_REVIEWED_APPROVAL_DIAGNOSTICS === "1") {
    console.info(`reviewed_approval_check=${category}`)
  }
}

function unavailable(category: DiagnosticCategory): typeof UNAVAILABLE {
  diagnose(category)
  return UNAVAILABLE
}

/** Run under the owner source-material fence and approval locks, in the same transaction as the caller's CAS. */
export async function readReviewedApplicationReviewDecision(tx: Tx, input: Input): Promise<Result> {
  try {
    if (![input.userId, input.sessionId, input.approvalId].every(id) || !validDate(input.now)
      || (input.decision !== "approved" && input.decision !== "rejected")) return unavailable("input")
    const approval = await tx.agentApproval.findFirst({
      where: { id: input.approvalId, userId: input.userId, sessionId: input.sessionId },
      include: { session: { select: { userId: true, status: true } } },
    })
    if (!approval || approval.id !== input.approvalId || approval.userId !== input.userId
      || approval.sessionId !== input.sessionId || approval.session.userId !== input.userId) return unavailable("approval")
    const { turnId, taskId } = approval
    const [turn, events] = await Promise.all([
      turnId ? tx.agentTurn.findFirst({ where: { id: turnId, userId: input.userId, sessionId: input.sessionId },
        select: { id: true, userId: true, sessionId: true, source: true, executionMode: true, rootTaskId: true,
          status: true, revision: true, input: true } }) : null,
      taskId ? tx.applicationTaskEvent.findMany({
        where: { taskId, type: ISSUED_EVENT, OR: [
          { data: { path: ["approvalId"], equals: approval.id } },
          ...(turnId ? [{ data: { path: ["reviewTurnId"], equals: turnId } }] : []),
        ] },
        take: 2, select: { taskId: true, type: true, actor: true, body: true, data: true },
      }) : [],
    ])
    const envelope = record(turn?.input), intent = record(envelope?.intent)
    const marked = intent?.kind === REVIEWED_APPLICATION_REVIEW_INTENT.kind || events.length > 0
      || approval.id.startsWith(APPROVAL_PREFIX) || approval.toolCallId?.startsWith(TOOL_CALL_PREFIX)
    if (!marked) return input.requestedSourceTurnId === undefined ? { status: "legacy" } : UNAVAILABLE
    if (!input.sourceMaterialFenceAcquired) return unavailable("source_fence")
    if (!turn || !envelope || !intent || !id(turnId) || !id(taskId) || events.length !== 1
      || ["aborted", "archived"].includes(approval.session.status)
      || turn.id !== turnId || turn.userId !== input.userId || turn.sessionId !== input.sessionId
      || turn.source !== "user" || turn.executionMode !== "canonical_task_graph" || !id(turn.rootTaskId)
      || turn.status !== "waiting_for_approval" || turn.revision !== approval.revision + 1
      || ["selectedJobPreparation", "verifiedShortlistSelection", "verificationRequirements"].some(key => Object.hasOwn(envelope, key))
      || intent.kind !== REVIEWED_APPLICATION_REVIEW_INTENT.kind || !validate(TurnIntentSchema, intent)
      || !id(intent.jobId) || !id(intent.sourceTurnId) || intent.sourceTurnId === turnId
      || (input.requestedSourceTurnId !== undefined && input.requestedSourceTurnId !== intent.sourceTurnId)) return unavailable("turn")

    const proof = await verifiedIssuance(approval, events[0]!, { taskId, turnId, jobId: intent.jobId, sourceTurnId: intent.sourceTurnId }, input.now)
    if (!proof) return unavailable("issuance")
    if (input.decision === "approved" && (!id(input.receiptNonce)
      || await hashApprovalNonce(input.receiptNonce) !== approval.nonceHash)) return unavailable("nonce")
    const waitFailure = await currentWait(tx, approval, turnId, taskId, proof.jobId)
    if (waitFailure) return unavailable(waitFailure)
    const task = await tx.applicationTask.findFirst({
      where: { id: taskId, userId: approval.userId, sessionId: approval.sessionId, jobId: proof.jobId,
        status: "waiting_for_user", checkpoint: "materials_ready", workerTaskId: null, startedAt: null, completedAt: null,
        fillTurnId: null, fillTurnSessionId: null, fillTurnUserId: null },
      select: { id: true, resumeId: true },
    })
    if (!task || task.id !== taskId) return unavailable("task")
    if (input.decision === "rejected") return { status: "reviewed_rejected" }

    if (!id(task.resumeId) || !await currentReviewedArtifact(tx, approval, proof)) return unavailable("artifact")
    const source = await readAgentSelectedJobMaterial(prismaMaterialClient(tx), { userId: approval.userId, jobId: proof.jobId })
    if (source.preparation.jobId !== proof.jobId || source.preparation.sourceDigest !== proof.sourceDigest
      || source.baseResume.id !== task.resumeId) return unavailable("material")
    diagnose("accepted")
    return { status: "reviewed_approved", jobId: proof.jobId, sourceTurnId: proof.sourceTurnId }
  } catch {
    return unavailable("exception")
  }
}

async function verifiedIssuance(
  approval: Approval,
  event: { taskId: string; type: string; actor: string; body: string | null; data: unknown },
  identity: { taskId: string; turnId: string; jobId: string; sourceTurnId: string },
  now: Date,
): Promise<ReviewedApplicationMaterialProof | null> {
  const { taskId, turnId, jobId, sourceTurnId } = identity
  const { userId, sessionId, toolCallId, revision, expiresAt, nonceHash } = approval
  const binding = record(event.data), candidate = binding?.proof
  if (event.taskId !== taskId || event.type !== ISSUED_EVENT || event.actor !== "worker"
    || event.body !== "Reviewed application approval binding recorded."
    || approval.id !== APPROVAL_PREFIX + turnId || toolCallId !== TOOL_CALL_PREFIX + turnId
    || approval.jobId !== jobId || approval.type !== "review_application" || approval.status !== "pending"
    || approval.title !== REVIEW_TITLE || approval.body !== REVIEW_BODY
    || approval.decidedAt !== null || approval.consumedAt !== null || !validDate(expiresAt) || expiresAt <= now
    || !Number.isSafeInteger(revision) || revision < 0 || !isApprovalHash(nonceHash) || nonceHash.length !== 64
    || !sameJson(approval.payload, { applicationTaskId: taskId, jobId })
    || !sameJson(approval.impact, { externalSubmission: false, jobId })) return null

  const action = "review_application" as const, materialHash = await hashReviewedApplicationMaterialProof(candidate)
  const resourceHash = hashArtifactContent({ kind: action, userId, sessionId, jobId, applicationTaskId: taskId }).slice(7)
  const answersHash = hashArtifactContent({ kind: action, formAnswers: null }).slice(7)
  if (!materialHash || approval.materialHash !== materialHash || approval.resourceHash !== resourceHash
    || approval.answersHash !== answersHash) return null
  // The shared hash validates the complete proof shape before hashing.
  const proof = candidate as ReviewedApplicationMaterialProof
  if (proof.jobId !== jobId || proof.sourceTurnId !== sourceTurnId) return null
  const receiptScope = { action, toolCallId, resourceHash, materialHash, answersHash, revision, expiresAt: expiresAt.toISOString() }
  if (!sameJson(binding, { schemaVersion: BINDING_SCHEMA, approvalId: approval.id, reviewTurnId: turnId,
    applicationTaskId: taskId, userId, sessionId, jobId, proof, receiptScope })) return null

  const scope = protocolScope({ ...receiptScope, userId, sessionId, turnId, jobId, expiresAt }, nonceHash)
  return approval.scopeHash === await hashApprovalScope(scope) ? proof : null
}

async function currentWait(tx: Tx, approval: Approval, turnId: string, taskId: string, jobId: string): Promise<WaitFailure | null> {
  const { sessionId, id: approvalId, toolCallId, title, body, scopeHash, revision, expiresAt } = approval
  const itemId = waitItemId("approval", approvalId)
  const [item, events] = await Promise.all([
    tx.agentItem.findFirst({
      where: { id: itemId, sessionId, turnId, stepId: null, taskId: null, type: "approval_request",
        status: "started", phase: "commentary", revision: 0, completedAt: null },
      select: { id: true, startedAt: true, content: true },
    }),
    tx.agentEvent.findMany({
      where: { sessionId, turnId, OR: [
        { type: "approval.requested", correlationId: approvalId }, { type: "item.started", correlationId: itemId },
      ] },
      take: 3, select: { sessionId: true, turnId: true, itemId: true, taskId: true, type: true, actor: true,
        correlationId: true, idempotencyKey: true, payload: true },
    }),
  ])
  const impact = { externalSubmission: false, jobId }
  if (!validDate(expiresAt) || !item || item.id !== itemId) return "wait_item"
  if (!validDate(item.startedAt) || !sameJson(item.content, {
    waitKind: "approval", approvalId, toolCallId, action: "review_application", title, body, impact,
    scopeHash, receiptRevision: revision, expiresAt: expiresAt.toISOString(), decision: null,
  })) return "wait_content"
  if (events.length !== 2) return "wait_events"
  if (events.some(event => event.sessionId !== sessionId || event.turnId !== turnId || event.actor !== "orchestrator")) return "wait_event_scope"
  const request = events.find(event => event.type === "approval.requested")
  const start = events.find(event => event.type === "item.started")
  const issuedScopeHash = record(request?.payload)?.scopeHash
  // The request event retains its original hash when the current receipt and Wait are rotated.
  if (!request || request.taskId !== taskId || request.itemId !== null || request.correlationId !== approvalId
    || request.idempotencyKey !== "approval:" + approvalId + ":requested" || !isApprovalHash(issuedScopeHash)
    || issuedScopeHash.length !== 64 || !sameJson(request.payload, { approvalId, action: "review_application", scopeHash: issuedScopeHash, revision })) {
    return "wait_request"
  }
  // Keep the rejection closed while identifying which exact persisted start predicate failed.
  if (!start) return "wait_start_missing"
  if (start.taskId !== null) return "wait_start_task"
  if (start.itemId !== itemId || start.correlationId !== itemId) return "wait_start_item"
  if (start.idempotencyKey !== "agent-wait:" + itemId + ":started") return "wait_start_idempotency"
  if (!sameJson(start.payload, { itemId, waitKind: "approval", approvalId, toolCallId })) return "wait_start_payload"
  return null
}

async function currentReviewedArtifact(tx: Tx, approval: Approval, proof: ReviewedApplicationMaterialProof): Promise<boolean> {
  const { userId, sessionId } = approval
  const { sourceTurnId, rootTaskId, jobId, artifactId, version, contentHash, sourceDigest } = proof
  const source = await tx.agentTurn.findFirst({
    where: { id: sourceTurnId, rootTaskId, userId, sessionId, source: "user", executionMode: "canonical_task_graph", status: "completed" },
    select: { id: true, input: true },
  })
  if (!source || source.id !== sourceTurnId || !selectedSource(source.input, jobId)) return false
  const graphId = "task-graph-" + createHash("sha256").update(rootTaskId).digest("hex")
  const [root, graph, head, material] = await Promise.all([
    tx.subAgentTask.findFirst({ where: { id: rootTaskId, sessionId, turnId: sourceTurnId,
      rootTaskId, parentTaskId: null, role: "orchestrator", taskType: "root", depth: 0, status: "completed" }, select: { id: true } }),
    tx.agentItem.findFirst({ where: { id: graphId, sessionId, turnId: sourceTurnId, taskId: rootTaskId,
      type: "task_graph", revision: proof.graphRevision }, select: { id: true } }),
    readOwnedCoverLetterHead(tx, { userId, artifactId, jobId, version, contentHash }),
    readOwnedReviewedCoverLetterVersion(tx, { userId, sessionId, jobId, artifactId, version, contentHash, sourceDigest,
      writerTaskId: proof.writerTaskId, reviewerTaskId: proof.reviewerTaskId,
      reviewerToolCallId: proof.reviewerToolCallId, reviewHash: proof.reviewHash }),
  ])
  if (root?.id !== rootTaskId || graph?.id !== graphId || head?.id !== artifactId
    || !sameJson(head.content, { kind: "agent_artifact_version", artifactId, version, contentHash })
    || typeof material?.content !== "string" || hashArtifactContent(material.content) !== contentHash) return false
  return true
}

function selectedSource(value: unknown, jobId: string): boolean {
  const input = record(value)
  if (!input || !id(input.clientMessageId) || typeof input.goal !== "string" || !Array.isArray(input.content)
    || !sameJson(input.selectedJobPreparation, { jobId })) return false
  const keys = ["clientMessageId", "content", "goal", "selectedJobPreparation"]
  const hasIntent = Object.hasOwn(input, "intent")
  if (hasIntent) keys.push("intent")
  return Object.keys(input).length === keys.length && keys.every(key => Object.hasOwn(input, key))
    && (!hasIntent || sameJson(input.intent, OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT))
}

function prismaMaterialClient(tx: Tx): AgentSelectedJobMaterialQueryClient {
  return {
    // All statements are defined by the shared material reader. Scope values are bind parameters.
    query: async <T>(sql: string, values: readonly AgentSelectedJobQueryParameter[]) => ({
      rows: await tx.$queryRawUnsafe<T[]>(sql, ...values),
    }),
  }
}
function record(value: unknown): Row | null {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype ? value as Row : null
}
function sameJson(value: unknown, expected: unknown): boolean {
  return Boolean(record(value)) && canonicalJson(value) === canonicalJson(expected)
}
function id(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value
}
function validDate(value: unknown): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime())
}
