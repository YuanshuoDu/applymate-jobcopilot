import { Prisma } from "@prisma/client"
import { hashApprovalNonce, hashApprovalScope, isApprovalHash } from "@jobcopilot/agent-protocol"
import {
  bindReviewedApplicationSubmissionMaterial, buildApplicationSubmissionManifest, canonicalJson, hashAgentReceiptValue,
  hashApplicationSubmissionMaterial, isApplicationSubmissionManifest, parseReviewedApplicationFillBrowserStartEvent,
  parseReviewedApplicationFillSource,
  type ApplicationSubmissionMaterial, type LegacyApplicationSubmissionMaterial, type ReviewedApplicationFillSourceSelection,
} from "@jobcopilot/shared"

import { hashArtifactContent } from "../artifacts/hash"
import { AgentCommandError } from "../control-plane/commands/errors"
import { lockOpenSession } from "../control-plane/commands/transaction"
import { acquireSourceMaterialFence } from "../source-material-fence"
import { currentReviewedSource, reviewedSubmitBaseArtifactSelect, type ReviewedSubmitBaseArtifact } from "./reviewed-submit-material-source"
import { protocolScope } from "./types"
import { currentReviewedReceipt, getLockedWorkbenchSubmitEnqueueWitness, type LockedWorkbenchSubmitEnqueueWitness } from "./workbench-submit-enqueue-recovery"

const STARTED = "reviewed_application_fill_browser_started"
type Tx = Prisma.TransactionClient
type Receipt = Prisma.AgentApprovalGetPayload<{}>
type ReplayScope = Pick<Receipt, "status" | "sessionId" | "turnId" | "jobId" | "toolCallId" | "resourceHash" | "materialHash"
  | "answersHash" | "revision" | "nonceHash" | "scopeHash" | "expiresAt">
type SubmitScope = Readonly<{
  userId: string; sessionId: string; applicationTaskId: string; jobId: string; fillTurnId: string
  approvalId: string
}>
export type ReviewedSubmitMaterialInput = SubmitScope & Readonly<{ receiptNonce: string; now?: Date }>
export type ReviewedSubmitMaterialResult = Readonly<{ mode: "unavailable" }> | Readonly<{
  mode: "legacy" | "reviewed"; resourceHash: string; materialHash: string; answersHash: string; scopeHash: string
}>
const UNAVAILABLE = { mode: "unavailable" } as const
type Result = ReviewedSubmitMaterialResult
const writeProofs = new WeakMap<Result, { tx: Tx; scope: SubmitScope; expiresAt: number }>()

export function consumeNewSubmitMaterialProof(tx: Tx, result: Result, intent: Omit<SubmitScope, "approvalId"> & { receiptId: string; constraintHash: string }) {
  const proof = writeProofs.get(result)
  if (!proof || proof.tx !== tx || result.mode === "unavailable" || result.scopeHash !== intent.constraintHash
    || proof.scope.approvalId !== intent.receiptId || !sameScope(proof.scope, { ...intent, approvalId: intent.receiptId })) return null
  writeProofs.delete(result)
  return proof.expiresAt
}

function sameScope(left: SubmitScope, right: SubmitScope): boolean {
  return left.userId === right.userId && left.sessionId === right.sessionId && left.applicationTaskId === right.applicationTaskId
    && left.jobId === right.jobId && left.fillTurnId === right.fillTurnId && left.approvalId === right.approvalId
}

/** For new intent only. Call before any row locks and hold through the CAS and outbox write in this transaction. */
export async function lockAndReadReviewedSubmitMaterial(tx: Tx, input: ReviewedSubmitMaterialInput): Promise<Result> {
  if (!validInput(input)) return UNAVAILABLE
  const hint = await lockSubmitScope(tx, input, false)
  return hint ? readSubmitMaterial(tx, input, hint, { explicit: input, mayWrite: true }) : UNAVAILABLE
}

/** Recovery needs the same locks even to acknowledge an existing intent. */
export async function lockReviewedSubmitHandoffScope(tx: Tx, scope: SubmitScope) {
  const hint = await lockSubmitScope(tx, scope, true)
  if (hint?.kind !== "selected") return null
  return {
    async read(witness: LockedWorkbenchSubmitEnqueueWitness): Promise<Result> {
      const current = getLockedWorkbenchSubmitEnqueueWitness(tx, witness)
      if (!current || !sameScope(scope, current.handoff)) return UNAVAILABLE
      return readSubmitMaterial(tx, scope, hint, { recovered: current, mayWrite: current.phase === "initial" })
    },
  }
}

async function lockSubmitScope(tx: Tx, input: SubmitScope, recovery: boolean): Promise<ReviewedApplicationFillSourceSelection | null> {
  const { userId, sessionId, fillTurnId, applicationTaskId, jobId, approvalId } = input
  const fill = await tx.agentTurn.findFirst({ where: { id: fillTurnId, sessionId, userId }, select: { input: true } })
  if (!fill) return null
  const hint = parseReviewedApplicationFillSource(fill.input)
  if (hint.kind === "invalid" || (recovery && hint.kind !== "selected")) return null
  if (hint.kind === "selected") await acquireSourceMaterialFence(tx, [userId])
  try {
    await lockOpenSession(tx, sessionId, userId)
  } catch (error) {
    if (error instanceof AgentCommandError && error.code === "agent_session_not_found") return null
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
      ${recovery ? Prisma.empty : Prisma.sql`AND "status"='approved' AND "consumedAt" IS NULL AND "expiresAt" > clock_timestamp()`} FOR UPDATE`, approvalId],
  ] as const
  for (const [sql, id] of locks) {
    const rows = await tx.$queryRaw<{ id: string }[]>(sql)
    if (rows.length !== 1 || rows[0]?.id !== id) return null
  }
  return hint
}

/** A read-only snapshot. New intent must use the fenced transaction entry point. */
export async function resolveReviewedSubmitMaterial(
  tx: Tx, input: ReviewedSubmitMaterialInput, hint?: ReviewedApplicationFillSourceSelection,
): Promise<Result> {
  if (!validInput(input)) return UNAVAILABLE
  return readSubmitMaterial(tx, input, hint, { explicit: input, mayWrite: false })
}

type Authorization = { explicit: ReviewedSubmitMaterialInput; mayWrite: boolean }
  | { recovered: NonNullable<ReturnType<typeof getLockedWorkbenchSubmitEnqueueWitness>>; mayWrite: boolean }
async function readSubmitMaterial(tx: Tx, input: SubmitScope, hint: ReviewedApplicationFillSourceSelection | undefined, auth: Authorization): Promise<Result> {
  const { userId, sessionId, fillTurnId, applicationTaskId, jobId, approvalId } = input
  const owned = { userId, sessionId }
  const recovered = "recovered" in auth ? auth.recovered : undefined
  const readback = recovered?.phase === "queued"
  if (recovered?.phase === "submitted") {
    // Successful submission changes Job.status, which is itself part of the selected-source digest.
    const approval = await tx.agentApproval.findFirst({ where: { id: approvalId, ...owned, taskId: applicationTaskId, turnId: fillTurnId,
      jobId, type: "submit_application", status: "consumed", scopeHash: recovered.handoff.scopeHash } })
    if (!approval?.expiresAt || approval.expiresAt <= new Date() || !await storedReceiptScopeMatches(approval, userId)) return UNAVAILABLE
    const { resourceHash, materialHash, answersHash, scopeHash } = approval
    return resourceHash && materialHash && answersHash && scopeHash ? { mode: "reviewed", resourceHash, materialHash, answersHash, scopeHash } : UNAVAILABLE
  }
  const [session, fill, task, job, approval] = await Promise.all([
    tx.agentSession.findFirst({ where: { id: sessionId, userId, status: { notIn: ["aborted", "archived"] } }, select: { id: true } }),
    tx.agentTurn.findFirst({ where: { id: fillTurnId, ...owned }, select: { id: true, source: true, rootTaskId: true, input: true, status: true } }),
    tx.applicationTask.findFirst({ where: { id: applicationTaskId, ...owned, jobId, fillTurnId, fillTurnSessionId: sessionId,
      fillTurnUserId: userId, status: readback ? "filling" : "waiting_for_authorization",
      checkpoint: recovered ? (readback ? "submission_authorized" : "form_filled") : { in: ["form_filled", "queue_retry"] } },
      select: { id: true, resumeId: true, coverLetterId: true, confirmedAnswers: true, question: true } }),
    tx.job.findFirst({ where: { id: jobId, userId, status: "saved", workflowState: readback ? "queued" : "ready_to_apply", appliedAt: null, url: { not: null } }, select: { id: true } }),
    tx.agentApproval.findFirst({ where: { id: approvalId, ...owned, taskId: applicationTaskId, turnId: fillTurnId,
      jobId, type: "submit_application", status: "approved", consumedAt: null } }),
  ])
  if (session?.id !== sessionId || fill?.id !== fillTurnId || task?.id !== applicationTaskId || !id(task.resumeId)
    || task.question !== null || job?.id !== jobId || !approval) return UNAVAILABLE

  const selection = parseReviewedApplicationFillSource(fill.input)
  if (selection.kind === "invalid" || (hint && !sameJson(selection, hint))) return UNAVAILABLE
  const [starts, base] = await Promise.all([
    tx.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId, type: STARTED,
      data: { path: ["fillTurnId"], equals: fillTurnId } }, take: 2, select: { taskId: true, type: true, actor: true, data: true } }),
    tx.agentArtifact.findFirst({ where: { id: "application:" + applicationTaskId, userId }, select: reviewedSubmitBaseArtifactSelect }),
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
      || binding.proof.sourceTurnId !== selection.sourceTurnId || binding.proof.rootTaskId === fill.rootTaskId) return UNAVAILABLE

    const fillers = await tx.subAgentTask.findMany({ where: { sessionId, turnId: fillTurnId, session: { is: { userId } },
      role: "application_filler", taskType: "application_fill_for_review", status: "completed", completedAt: { not: null },
      leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null },
      take: 2, select: { id: true, rootTaskId: true, attemptCount: true } })
    if (fillers.length !== 1 || fillers[0]?.id !== binding.fillerTaskId || fillers[0].rootTaskId !== fill.rootTaskId
      || fillers[0].attemptCount !== binding.attemptCount) return UNAVAILABLE
    const reviewed = await bindReviewedApplicationSubmissionMaterial(legacy, binding.proof)
    if (!reviewed) return UNAVAILABLE
    material = reviewed
    if (!await currentReviewedSource(tx, userId, sessionId, binding.proof)) return UNAVAILABLE
  } else if (starts.length !== 0) return UNAVAILABLE

  const answersHash = await hashAgentReceiptValue("answers", task.confirmedAnswers ?? null)
  const manifest = buildApplicationSubmissionManifest(material, answersHash)
  const materialHash = await hashApplicationSubmissionMaterial(material)
  if (!manifest || !materialHash) return UNAVAILABLE
  const artifactHash = hashArtifactContent(manifest)
  if (base && !validBase(base, userId, legacy, artifactHash)) return UNAVAILABLE
  const mode = selection.kind === "selected" ? "reviewed" : "legacy"
  const now = ("explicit" in auth ? auth.explicit.now : undefined) ?? new Date()
  const { resourceHash, scopeHash, expiresAt } = approval
  if (!validDate(expiresAt) || expiresAt <= now || !resourceHash || !scopeHash || approval.id !== approvalId
    || approval.userId !== userId || approval.sessionId !== sessionId || approval.turnId !== fillTurnId
    || approval.taskId !== applicationTaskId || approval.jobId !== jobId || approval.type !== "submit_application"
    || approval.status !== "approved" || approval.consumedAt !== null || approval.materialHash !== materialHash || approval.answersHash !== answersHash
    || !(mode === "reviewed" ? sameJson(approval.payload, legacy) : legacyPayloadMatches(approval.payload, legacy, task.confirmedAnswers))) return UNAVAILABLE
  if (mode === "reviewed" && (approval.id !== `application-fill:${applicationTaskId}:${fillTurnId}`
    || approval.toolCallId !== "application-submit:" + applicationTaskId || !validDate(approval.decidedAt)
    || approval.decidedAt > now || approval.decidedAt >= expiresAt)) return UNAVAILABLE
  if (base && !(resourceHash === artifactHash.slice(7) || (mode === "legacy" && resourceHash === artifactHash))) return UNAVAILABLE
  if ("explicit" in auth ? !await replayReceiptScopeMatches(approval, auth.explicit)
    : mode !== "reviewed" || scopeHash !== auth.recovered.handoff.scopeHash || !await storedReceiptScopeMatches(approval, userId)) return UNAVAILABLE
  if (mode === "reviewed" && !await currentReviewedReceipt(tx, input, approval.revision)) return UNAVAILABLE
  const result = Object.freeze({ mode, resourceHash, materialHash, answersHash, scopeHash })
  if (auth.mayWrite && approval.toolCallId) writeProofs.set(result, { tx, scope: { userId, sessionId, fillTurnId, applicationTaskId, jobId, approvalId },
    expiresAt: expiresAt.getTime() })
  return result
}

/** Signature check for an already committed intent to be acknowledged by its owning caller. */
export async function replayReceiptScopeMatches(approval: ReplayScope, input: Pick<ReviewedSubmitMaterialInput, "userId" | "receiptNonce">): Promise<boolean> {
  return id(input.receiptNonce) && approval.nonceHash === await hashApprovalNonce(input.receiptNonce) && await storedReceiptScopeMatches(approval, input.userId)
}

async function storedReceiptScopeMatches(approval: ReplayScope, userId: string): Promise<boolean> {
  const { sessionId, turnId, jobId, toolCallId, resourceHash, materialHash, answersHash, expiresAt, revision } = approval
  const { nonceHash } = approval
  if ((approval.status !== "approved" && approval.status !== "consumed") || !id(userId) || !id(sessionId) || !id(turnId) || !id(jobId) || !id(toolCallId)
    || !isApprovalHash(nonceHash) || !isApprovalHash(resourceHash) || !isApprovalHash(materialHash) || !isApprovalHash(answersHash)
    || !validDate(expiresAt) || !Number.isSafeInteger(revision) || revision < 0) return false
  return approval.scopeHash === await hashApprovalScope(protocolScope({
    userId, sessionId, turnId, jobId, toolCallId, action: "submit_application",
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

function validBase(row: ReviewedSubmitBaseArtifact, userId: string, material: LegacyApplicationSubmissionMaterial, expectedHash: string): boolean {
  const { applicationTaskId, jobId } = material, ref = "application-task:" + applicationTaskId
  return row.id === "application:" + applicationTaskId && row.userId === userId && row.jobId === jobId && row.artifactType === "application" && row.lifecycle === "base"
    && row.baseId === row.id && row.baseHash === expectedHash && row.hash === expectedHash && row.version === 1 && row.previousHash === null
    && row.constraintHash === hashArtifactContent({ applicationTaskId, jobId }) && row.provenanceRefs.length === 1 && row.provenanceRefs[0] === ref
    && row.evidenceRefs.length === 1 && row.evidenceRefs[0] === ref
    && isApplicationSubmissionManifest(row.content) && hashArtifactContent(row.content) === expectedHash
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
