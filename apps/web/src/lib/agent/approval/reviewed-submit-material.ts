import { createHash } from "node:crypto"
import { Prisma } from "@prisma/client"
import { hashApprovalNonce, hashApprovalScope, isApprovalHash, OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import {
  bindReviewedApplicationSubmissionMaterial, buildApplicationSubmissionManifest, canonicalJson, hashAgentReceiptValue,
  hashApplicationSubmissionMaterial, isApplicationSubmissionManifest, parseReviewedApplicationFillBrowserStartEvent,
  parseReviewedApplicationFillSource, readAgentSelectedJobMaterial,
  type ApplicationSubmissionMaterial, type LegacyApplicationSubmissionMaterial, type ReviewedApplicationFillSourceSelection,
  type AgentSelectedJobQueryParameter, type ReviewedApplicationMaterialProof,
} from "@jobcopilot/shared"
import { hashArtifactContent } from "../artifacts/hash"
import { AgentCommandError } from "../control-plane/commands/errors"
import { lockOpenSession } from "../control-plane/commands/transaction"
import { acquireSourceMaterialFence } from "../source-material-fence"
import { protocolScope } from "./types"
const STARTED = "reviewed_application_fill_browser_started"
type Tx = Prisma.TransactionClient
type Receipt = Prisma.AgentApprovalGetPayload<{}>
type ReplayScope = Pick<Receipt, "status" | "sessionId" | "turnId" | "jobId" | "toolCallId" | "resourceHash" | "materialHash"
  | "answersHash" | "revision" | "nonceHash" | "scopeHash" | "expiresAt">
export type ReviewedSubmitMaterialInput = Readonly<{
  userId: string; sessionId: string; applicationTaskId: string; jobId: string; fillTurnId: string
  approvalId: string; receiptNonce: string; now?: Date
}>
type Result = Readonly<{ mode: "unavailable" }> | Readonly<{
  mode: "legacy" | "reviewed"; resourceHash: string; materialHash: string; answersHash: string; scopeHash: string
}>
const UNAVAILABLE = { mode: "unavailable" } as const
/** For new intent only. Call before any row locks and hold through the CAS and outbox write in this transaction. */
export async function lockAndReadReviewedSubmitMaterial(tx: Tx, input: ReviewedSubmitMaterialInput): Promise<Result> {
  if (!validInput(input)) return UNAVAILABLE
  const { userId, sessionId, fillTurnId, applicationTaskId, jobId, approvalId } = input
  const fill = await tx.agentTurn.findFirst({ where: { id: fillTurnId, sessionId, userId }, select: { input: true } })
  if (!fill) return UNAVAILABLE
  const hint = parseReviewedApplicationFillSource(fill.input)
  if (hint.kind === "invalid") return UNAVAILABLE
  if (hint.kind === "selected") await acquireSourceMaterialFence(tx, [userId])
  try {
    await lockOpenSession(tx, sessionId, userId)
  } catch (error) {
    if (error instanceof AgentCommandError && error.code === "agent_session_not_found") return UNAVAILABLE
    throw error
  }
  const locks = [
    [Prisma.sql`SELECT "id" FROM "agent_turns" WHERE "id"=${fillTurnId} AND "sessionId"=${sessionId} AND "userId"=${userId} FOR UPDATE`, fillTurnId],
    [Prisma.sql`SELECT "id" FROM "application_tasks" WHERE "id"=${applicationTaskId} AND "sessionId"=${sessionId}
      AND "userId"=${userId} AND "jobId"=${jobId} AND "fillTurnId"=${fillTurnId}
      AND "fillTurnSessionId"=${sessionId} AND "fillTurnUserId"=${userId} FOR UPDATE`, applicationTaskId],
    [Prisma.sql`SELECT "id" FROM "Job" WHERE "id"=${jobId} AND "userId"=${userId} FOR UPDATE`, jobId],
    [Prisma.sql`SELECT "id" FROM "agent_approvals" WHERE "id"=${approvalId} AND "sessionId"=${sessionId} AND "userId"=${userId}
      AND "taskId"=${applicationTaskId} AND "turnId"=${fillTurnId} AND "jobId"=${jobId} AND "type"='submit_application'
      AND "status"='approved' AND "consumedAt" IS NULL AND "expiresAt" > clock_timestamp() FOR UPDATE`, approvalId],
  ] as const
  for (const [sql, id] of locks) {
    const rows = await tx.$queryRaw<{ id: string }[]>(sql)
    if (rows.length !== 1 || rows[0]?.id !== id) return UNAVAILABLE
  }
  return resolveReviewedSubmitMaterial(tx, input, hint)
}
/** Classifies historical evidence; the caller must independently locate the committed intent. */
export async function readCommittedSubmitReplayMode(tx: Tx, input: ReviewedSubmitMaterialInput): Promise<Result["mode"]> {
  if (!validInput(input)) return "unavailable"
  const { userId, sessionId, fillTurnId, applicationTaskId, jobId } = input
  const [fill, task] = await Promise.all([tx.agentTurn.findFirst({ where: { id: fillTurnId, sessionId, userId }, select: { input: true } }),
    tx.applicationTask.findFirst({ where: { id: applicationTaskId, userId, sessionId, jobId, fillTurnId },
      select: { id: true, fillTurnSessionId: true, fillTurnUserId: true } })])
  if (!fill || task?.id !== applicationTaskId) return "unavailable"
  const selection = parseReviewedApplicationFillSource(fill.input)
  if (selection.kind !== "absent") return selection.kind === "selected" && task.fillTurnSessionId === sessionId && task.fillTurnUserId === userId ? "reviewed" : "unavailable"
  const [starts, base] = await Promise.all([readBrowserStarts(tx, applicationTaskId, fillTurnId),
    tx.agentArtifact.findFirst({ where: { id: "application:" + applicationTaskId, userId }, select: { content: true } })])
  if (starts.length || (base && (!isApplicationSubmissionManifest(base.content)
    || base.content.schemaVersion !== "agent-harness.application-submission.v1"
    || base.content.applicationTaskId !== applicationTaskId || base.content.jobId !== jobId))) return "unavailable"
  return "legacy"
}
/** A read-only snapshot. New intent must use the fenced transaction entry point. */
export async function resolveReviewedSubmitMaterial(tx: Tx, input: ReviewedSubmitMaterialInput, hint?: ReviewedApplicationFillSourceSelection): Promise<Result> {
  if (!validInput(input)) return UNAVAILABLE
  const { userId, sessionId, fillTurnId, applicationTaskId, jobId, approvalId } = input
  const owned = { userId, sessionId }
  const [session, fill, task, job, approval] = await Promise.all([
    tx.agentSession.findFirst({ where: { id: sessionId, userId, status: { notIn: ["aborted", "archived"] } }, select: { id: true } }),
    tx.agentTurn.findFirst({ where: { id: fillTurnId, ...owned }, select: { id: true, source: true, rootTaskId: true, input: true, status: true } }),
    tx.applicationTask.findFirst({ where: { id: applicationTaskId, ...owned, jobId, fillTurnId, fillTurnSessionId: sessionId,
      fillTurnUserId: userId, status: "waiting_for_authorization", checkpoint: { in: ["form_filled", "queue_retry"] } },
      select: { id: true, resumeId: true, coverLetterId: true, confirmedAnswers: true, question: true } }),
    tx.job.findFirst({ where: { id: jobId, userId, status: "saved", workflowState: "ready_to_apply", appliedAt: null, url: { not: null } }, select: { id: true } }),
    tx.agentApproval.findFirst({ where: { id: approvalId, ...owned, taskId: applicationTaskId, turnId: fillTurnId,
      jobId, type: "submit_application", status: "approved", consumedAt: null } }),
  ])
  if (session?.id !== sessionId || fill?.id !== fillTurnId || task?.id !== applicationTaskId || !id(task.resumeId)
    || task.question !== null || job?.id !== jobId || !approval) return UNAVAILABLE
  const selection = parseReviewedApplicationFillSource(fill.input)
  if (selection.kind === "invalid" || (hint && !sameJson(selection, hint))) return UNAVAILABLE
  const [starts, base] = await Promise.all([
    readBrowserStarts(tx, applicationTaskId, fillTurnId),
    tx.agentArtifact.findFirst({ where: { id: "application:" + applicationTaskId, userId }, select: { id: true, userId: true,
      jobId: true, artifactType: true, lifecycle: true, baseId: true, baseHash: true, hash: true, content: true,
      constraintHash: true, provenanceRefs: true, evidenceRefs: true, previousHash: true, version: true } }),
  ])
  const legacy = { applicationTaskId, jobId, resumeId: task.resumeId, coverLetterId: task.coverLetterId }
  if (!await ownedFormMaterials(tx, userId, legacy)) return UNAVAILABLE
  let material: ApplicationSubmissionMaterial = legacy
  if (selection.kind === "selected") {
    const start = starts.length === 1 ? starts[0] : null
    const binding = start?.actor === "worker" && start.type === STARTED && start.taskId === applicationTaskId
      ? parseReviewedApplicationFillBrowserStartEvent(start.data) : null
    if (!binding || !base || !id(fill.rootTaskId) || fill.source !== "user"
      || !["waiting_for_approval", "queued", "in_progress", "completed"].includes(fill.status)
      || binding.userId !== userId || binding.sessionId !== sessionId || binding.fillTurnId !== fillTurnId
      || binding.applicationTaskId !== applicationTaskId || binding.jobId !== jobId
      || (selection.kind === "selected" && binding.proof.sourceTurnId !== selection.sourceTurnId) || binding.proof.rootTaskId === fill.rootTaskId) return UNAVAILABLE
    const fillers = await tx.subAgentTask.findMany({ where: { sessionId, turnId: fillTurnId, session: { is: { userId } },
      role: "application_filler", taskType: "application_fill_for_review", status: "completed", completedAt: { not: null },
      leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null },
      take: 2, select: { id: true, rootTaskId: true, attemptCount: true } })
    if (fillers.length !== 1 || fillers[0]?.id !== binding.fillerTaskId || fillers[0].rootTaskId !== fill.rootTaskId
      || fillers[0].attemptCount !== binding.attemptCount) return UNAVAILABLE
    const reviewed = await bindReviewedApplicationSubmissionMaterial(legacy, binding.proof)
    if (!reviewed) return UNAVAILABLE
    material = reviewed
    if (!await currentReviewedSource(tx, userId, sessionId, binding.proof, task.resumeId)) return UNAVAILABLE
  } else if (starts.length !== 0) return UNAVAILABLE
  const answersHash = await hashAgentReceiptValue("answers", task.confirmedAnswers ?? null)
  const manifest = buildApplicationSubmissionManifest(material, answersHash)
  const materialHash = await hashApplicationSubmissionMaterial(material)
  if (!manifest || !materialHash) return UNAVAILABLE
  const artifactHash = hashArtifactContent(manifest)
  if (base && !validBase(base, userId, legacy, artifactHash)) return UNAVAILABLE
  const mode = selection.kind === "selected" ? "reviewed" : "legacy"
  const now = input.now ?? new Date()
  const { resourceHash, scopeHash, expiresAt } = approval
  if (!validDate(expiresAt) || expiresAt <= now || !resourceHash || !scopeHash || approval.id !== approvalId
    || approval.userId !== userId || approval.sessionId !== sessionId || approval.turnId !== fillTurnId
    || approval.taskId !== applicationTaskId || approval.jobId !== jobId || approval.type !== "submit_application"
    || (approval.status !== "approved" || approval.consumedAt !== null) || approval.materialHash !== materialHash || approval.answersHash !== answersHash
    || !(mode === "reviewed" ? sameJson(approval.payload, legacy) : legacyPayloadMatches(approval.payload, legacy, task.confirmedAnswers))) return UNAVAILABLE
  if (mode === "reviewed" && (approval.id !== `application-fill:${applicationTaskId}:${fillTurnId}`
    || approval.toolCallId !== "application-submit:" + applicationTaskId || !validDate(approval.decidedAt)
    || approval.decidedAt > now || approval.decidedAt >= expiresAt)) return UNAVAILABLE
  if (base && !(resourceHash === artifactHash.slice(7) || (mode === "legacy" && resourceHash === artifactHash))) return UNAVAILABLE
  if (!await replayReceiptScopeMatches(approval, input)) return UNAVAILABLE
  if (mode === "reviewed" && !await currentReviewedReceipt(tx, input, approval.revision)) return UNAVAILABLE
  return { mode, resourceHash, materialHash, answersHash, scopeHash }
}
function readBrowserStarts(tx: Tx, taskId: string, turnId: string) {
  return tx.$queryRaw<{ taskId: string; type: string; actor: string; data: unknown }[]>(Prisma.sql`SELECT "taskId", "type", "actor", "data" FROM "application_task_events" WHERE "taskId"=${taskId} AND "type"=${STARTED} AND ("data"->>'fillTurnId'=${turnId} OR "data"->>'fillTurnId' IS NULL) LIMIT 2`)
}
/** Signature check for an already committed intent to be acknowledged by its owning caller. */
export async function replayReceiptScopeMatches(approval: ReplayScope, input: Pick<ReviewedSubmitMaterialInput, "userId" | "receiptNonce">): Promise<boolean> {
  const { sessionId, turnId, jobId, toolCallId, resourceHash, materialHash, answersHash, expiresAt, revision } = approval
  if ((approval.status !== "approved" && approval.status !== "consumed") || !id(input.userId) || !id(input.receiptNonce) || !id(sessionId) || !id(turnId) || !id(jobId) || !id(toolCallId)
    || !resourceHash || !materialHash || !answersHash || !validDate(expiresAt) || !Number.isSafeInteger(revision) || revision < 0) return false
  const nonceHash = await hashApprovalNonce(input.receiptNonce)
  return approval.nonceHash === nonceHash && approval.scopeHash === await hashApprovalScope(protocolScope({
    userId: input.userId, sessionId, turnId, jobId, toolCallId, action: "submit_application",
    resourceHash, materialHash, answersHash, expiresAt, revision,
  }, nonceHash))
}
async function ownedFormMaterials(tx: Tx, userId: string, material: LegacyApplicationSubmissionMaterial): Promise<boolean> {
  const { jobId, resumeId, coverLetterId } = material
  if (!resumeId) return false
  const resume = await tx.resume.findFirst({ where: { id: resumeId, userId,
    OR: [{ targetJobId: jobId }, { isDefault: true }] }, select: { id: true } })
  if (resume?.id !== resumeId) return false
  const cover = coverLetterId ? await tx.coverLetter.findFirst({
    where: { id: coverLetterId, userId, jobId, resumeId }, select: { id: true },
  }) : null
  return coverLetterId === null || cover?.id === coverLetterId
}
async function currentReviewedReceipt(tx: Tx, input: ReviewedSubmitMaterialInput, revision: number): Promise<boolean> {
  const { sessionId, fillTurnId, applicationTaskId, approvalId } = input
  const request = await tx.agentEvent.findFirst({ where: { sessionId, turnId: fillTurnId, taskId: applicationTaskId,
    type: "approval.requested", actor: "orchestrator", correlationId: approvalId, idempotencyKey: "approval:" + approvalId + ":requested" },
    select: { sequence: true, payload: true } })
  const payload = record(request?.payload)
  if (!request || !payload || payload.approvalId !== approvalId || payload.action !== "submit_application"
    || payload.revision !== revision || !isApprovalHash(payload.scopeHash)) return false
  return !await tx.agentEvent.findFirst({
    where: { sessionId, type: "goal.revision", sequence: { gt: request.sequence } }, select: { id: true },
  })
}
function validBase(row: Pick<Prisma.AgentArtifactGetPayload<{}>, "id" | "userId" | "jobId" | "artifactType" | "lifecycle" | "baseId" | "baseHash" | "hash" | "content" | "constraintHash" | "provenanceRefs" | "evidenceRefs" | "previousHash" | "version">, userId: string, material: LegacyApplicationSubmissionMaterial, expectedHash: string): boolean {
  const { applicationTaskId, jobId } = material, ref = "application-task:" + applicationTaskId
  return row.id === "application:" + applicationTaskId && row.userId === userId && row.jobId === jobId && row.artifactType === "application" && row.lifecycle === "base"
    && row.baseId === row.id && row.baseHash === expectedHash && row.hash === expectedHash && row.version === 1 && row.previousHash === null
    && row.constraintHash === hashArtifactContent({ applicationTaskId, jobId }) && row.provenanceRefs.length === 1 && row.provenanceRefs[0] === ref
    && row.evidenceRefs.length === 1 && row.evidenceRefs[0] === ref
    && isApplicationSubmissionManifest(row.content) && hashArtifactContent(row.content) === expectedHash
}
async function currentReviewedSource(tx: Tx, userId: string, sessionId: string, proof: ReviewedApplicationMaterialProof, resumeId: string): Promise<boolean> {
  const { sourceTurnId, rootTaskId, jobId, version, artifactId, contentHash, sourceDigest } = proof
  const source = await tx.agentTurn.findFirst({
    where: { id: sourceTurnId, rootTaskId, userId, sessionId, source: "user", executionMode: "canonical_task_graph", status: "completed" },
    select: { id: true, input: true },
  })
  const envelope = record(source?.input)
  if (source?.id !== sourceTurnId || !envelope || !id(envelope.clientMessageId) || typeof envelope.goal !== "string"
    || !Array.isArray(envelope.content) || !sameJson(envelope.selectedJobPreparation, { jobId })) return false
  const expected = { clientMessageId: envelope.clientMessageId, goal: envelope.goal, content: envelope.content, selectedJobPreparation: { jobId } }
  if (!sameJson(envelope, expected) && !sameJson(envelope, { ...expected, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT })) return false
  const graphId = "task-graph-" + createHash("sha256").update(rootTaskId).digest("hex")
  const [root, graph, head, material] = await Promise.all([
    tx.subAgentTask.findFirst({ where: { id: rootTaskId, sessionId, turnId: sourceTurnId,
      rootTaskId, parentTaskId: null, role: "orchestrator", taskType: "root", depth: 0, status: "completed" }, select: { id: true } }),
    tx.agentItem.findFirst({ where: { id: graphId, sessionId, turnId: sourceTurnId, taskId: rootTaskId,
      type: "task_graph", revision: proof.graphRevision }, select: { id: true } }),
    tx.agentArtifact.findFirst({ where: { id: artifactId, userId, jobId, artifactType: "cover_letter", lifecycle: "draft",
      version, hash: contentHash }, select: { id: true, content: true } }),
    tx.agentArtifactVersion.findFirst({ where: { artifactId, version, userId, sessionId, jobId, artifactType: "cover_letter",
      contentHash, sourceDigest, taskId: proof.writerTaskId }, select: { content: true, reviews: {
        where: { userId, sessionId, jobId, artifactId, version, contentHash, sourceDigest, currentSourceDigest: sourceDigest, status: "passed",
          taskId: proof.reviewerTaskId, toolCallId: proof.reviewerToolCallId, reviewHash: proof.reviewHash },
        take: 2, select: { id: true },
      } } }),
  ])
  if (root?.id !== rootTaskId || graph?.id !== graphId || head?.id !== artifactId
    || !sameJson(head.content, { kind: "agent_artifact_version", artifactId, version, contentHash })
    || typeof material?.content !== "string" || material.content.length > 20_000 || !material.content.trim()
    || hashArtifactContent(material.content) !== contentHash || material.reviews.length !== 1) return false
  try {
    const current = await readAgentSelectedJobMaterial({ query: async <T>(sql: string, params: readonly AgentSelectedJobQueryParameter[]) => ({
      rows: await tx.$queryRawUnsafe<T[]>(sql, ...params),
    }) }, { userId, jobId })
    return current.baseResume.id === resumeId && current.preparation.jobId === jobId && current.preparation.sourceDigest === sourceDigest
  } catch (error) {
    if (error instanceof Error && ["selected_job_not_found", "selected_job_base_resume_missing", "selected_job_material_invalid"].includes(error.message)) return false
    throw error
  }
}

function legacyPayloadMatches(value: unknown, material: LegacyApplicationSubmissionMaterial, answers: unknown): boolean {
  return sameJson(value, material) || sameJson(value, { ...material, confirmedAnswers: answers ?? null })
}

function validInput(input: ReviewedSubmitMaterialInput): boolean {
  return [input.userId, input.sessionId, input.applicationTaskId, input.jobId, input.fillTurnId, input.approvalId, input.receiptNonce].every(id)
    && (input.now === undefined || validDate(input.now))
}
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype ? value as Record<string, unknown> : null
}
function sameJson(value: unknown, expected: unknown): boolean {
  return Boolean(record(value)) && canonicalJson(value) === canonicalJson(expected)
}
function id(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value)
}
function validDate(value: unknown): value is Date { return value instanceof Date && Number.isFinite(value.getTime()) }
