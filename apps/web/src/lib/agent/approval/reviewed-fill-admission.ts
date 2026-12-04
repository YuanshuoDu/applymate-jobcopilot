import { createHash } from "node:crypto"
import { Prisma, type PrismaClient } from "@prisma/client"
import { hashApprovalScope, OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { buildAgentSelectedJobMaterial, canonicalJson, hashReviewedApplicationMaterialProof,
  readAgentSelectedJobBaseResume, readAgentSelectedJobJob, readAgentSelectedJobPersonaFacts,
  type AgentSelectedJobMaterialQueryClient, type AgentSelectedJobQueryParameter, type ReviewedApplicationMaterialProof } from "@jobcopilot/shared"
import { hashArtifactContent } from "../artifacts/hash"
import { protocolScope } from "./types"

import { LegacyPolicyError, requireLegacyPolicy } from "@/lib/agent/policy/legacy"
import { acquireSourceMaterialFence } from "@/lib/agent/source-material-fence"
import {
  applicationFillTaskGraphEnabled, assertActiveAccount, assertJobPreflight,
  AutoApplyError, validateAutoApplyUrl,
} from "@/lib/auto-apply-guards"
import { assessApplicationPreflight } from "@/lib/agent/application-preflight"
import { isFeatureAllowed, resolveAiAccess } from "@/lib/entitlements"
import { isRuntimeFeatureEnabled } from "@/lib/runtime-feature-flags"
import { lockApplicationFillTask } from "../control-plane/commands/application-fill-preflight"
import { AgentCommandError, isUniqueViolation } from "../control-plane/commands/errors"
import { lockOpenSession, type CommandTransaction } from "../control-plane/commands/transaction"
import type { CommandIdentity, CommandResult } from "../control-plane/commands/types"
import { inspectReviewedFillHandoff, type ReviewedFillInspection } from "./reviewed-fill-handoff"
import { readReviewedFillDelivery, ReviewedFillHandoffNotFoundError, type ReviewedFillDelivery, type ReviewedFillHandoffStatus } from "./reviewed-fill-handoff-receiver"

type JobCheck = { company: string; description: string | null; source: string | null; url: string | null }
type FillTask = NonNullable<Awaited<ReturnType<typeof lockApplicationFillTask>>["task"]>
type Launch = {
  identity: CommandIdentity; task: FillTask; sourceTurnId: string; expiresAt: Date
}
type CreateFill = (tx: CommandTransaction, input: Launch) => Promise<CommandResult>
type Identity = Pick<CommandIdentity, "userId" | "sessionId">

/** Runs the existing user and Job admission checks before opening the launch transaction. */
async function assertReviewedFillLaunchAllowed(
  db: PrismaClient, input: Identity & { applicationTaskId: string; jobId: string },
): Promise<JobCheck> {
  if (!applicationFillTaskGraphEnabled()) throw new AutoApplyError("Reviewed material fill requires enabled TaskGraph fill.")
  await assertActiveAccount(input.userId)
  // The existing guard wraps unexpected errors as denial; keep transient delivery failures retryable.
  if (!await isFeatureAllowed(input.userId, "auto_apply")) throw new AutoApplyError("This feature is not included in your current plan.")
  const aiAccess = await resolveAiAccess(input.userId)
  if (aiAccess === "disabled") throw new AutoApplyError("This feature is not included in your current plan.")
  if (aiAccess === "exhausted") throw new AutoApplyError("Monthly AI credits exhausted.")
  if (!await isRuntimeFeatureEnabled("unattended_apply", input.userId)) throw new AutoApplyError("Unattended applications are temporarily unavailable.")
  await assertJobPreflight(input)
  const job = await db.job.findFirst({ where: { id: input.jobId, userId: input.userId },
    select: { company: true, description: true, source: true, url: true } })
  if (!job) throw new AutoApplyError("The application job is unavailable.")
  if (!assessApplicationPreflight(job).canAutomate) throw new AutoApplyError("The application job no longer passes preflight.")
  validateAutoApplyUrl(job.url)
  try {
    requireLegacyPolicy({
      userId: input.userId, sessionId: `application:${input.applicationTaskId}`, turnId: `fill:${input.applicationTaskId}`,
      stepId: "application.fill", toolCallId: `fill:${input.applicationTaskId}`, toolName: "application.fill",
      domain: "application", risk: "internal_write", capabilities: ["read", "write", "browser"],
      input: { requiresReceipt: false, unknownSensitiveFacts: false, resumeAfterUserInput: false },
    })
  } catch (error: unknown) {
    if (!(error instanceof LegacyPolicyError)) throw error
    throw new AutoApplyError("Application fill was denied by policy.")
  }
  return job
}

async function assertLockedJobMatches(tx: CommandTransaction, identity: Identity, jobId: string, admitted: JobCheck): Promise<void> {
  const rows = await tx.$queryRaw<JobCheck[]>(Prisma.sql`
    SELECT job."company", job."description", job."source", job."url"
    FROM "Job" AS job WHERE job."id" = ${jobId} AND job."userId" = ${identity.userId} FOR SHARE
  `)
  const job = rows[0]
  if (rows.length !== 1 || !job || job.url !== admitted.url || job.description !== admitted.description
    || job.source !== admitted.source || job.company !== admitted.company || !applicationFillTaskGraphEnabled()) {
    throw new AutoApplyError("The application job or fill availability changed before launch.")
  }
}

function sameDelivery(input: ReviewedFillDelivery, current: ReviewedFillDelivery): boolean {
  const { row } = input, saved = current.row
  const intent = row.payload, found = saved.payload
  return row.id === saved.id && row.idempotencyKey === saved.idempotencyKey
    && intent.approvalId === found.approvalId && intent.predecessorTurnId === found.predecessorTurnId
    && intent.applicationTaskId === found.applicationTaskId && intent.sessionId === found.sessionId && intent.userId === found.userId
}

async function inspectCurrent(tx: CommandTransaction, delivery: ReviewedFillDelivery): Promise<ReviewedFillInspection> {
  const fresh = await readReviewedFillDelivery(tx, delivery.row.id)
  return fresh && sameDelivery(delivery, fresh) ? inspectReviewedFillHandoff(tx, fresh) : { kind: "terminal" }
}

function permanent(error: unknown): boolean {
  return error instanceof AutoApplyError || error instanceof ReviewedFillHandoffNotFoundError
    || (error instanceof AgentCommandError && ["invalid_command", "agent_session_not_found", "retry_target_invalid"].includes(error.code))
}

/** Checks read-only duplication first, then repeats the durable proof under the launch locks. */
export async function dispatchReviewedFillHandoff(db: PrismaClient, delivery: ReviewedFillDelivery, createFill: CreateFill): Promise<ReviewedFillHandoffStatus> {
  const { userId, sessionId, applicationTaskId } = delivery.row.payload
  const identity: CommandIdentity = { userId, sessionId, clientMessageId: delivery.row.idempotencyKey, source: "user" }
  const probe = () => db.$transaction(async tx => {
    await lockOpenSession(tx, sessionId, userId)
    return inspectCurrent(tx, delivery)
  })
  try {
    const preview = await probe()
    if (preview.kind !== "ready") return preview.kind
    const admitted = await assertReviewedFillLaunchAllowed(db, { ...identity, applicationTaskId, jobId: preview.jobId })
    return await db.$transaction(async tx => {
      await acquireSourceMaterialFence(tx, [userId])
      await lockOpenSession(tx, sessionId, userId)
      const { task } = await lockApplicationFillTask(tx, applicationTaskId, identity, false)
      if (!task) return "terminal"
      const proof = await inspectCurrent(tx, delivery)
      if (proof.kind !== "ready") return proof.kind
      if (proof.jobId !== preview.jobId || proof.sourceTurnId !== preview.sourceTurnId || proof.expiresAt.getTime() !== preview.expiresAt.getTime()
        || task.id !== applicationTaskId || task.fillTurnId !== null || task.status !== "waiting_for_user" || task.checkpoint !== "materials_ready") return "terminal"
      await assertLockedJobMatches(tx, identity, proof.jobId, admitted)
      if (!await verifyCurrentReviewedFillMaterial(tx, delivery, proof.jobId, proof.sourceTurnId)) return "terminal"
      const started = await createFill(tx, { identity, task, sourceTurnId: proof.sourceTurnId, expiresAt: proof.expiresAt })
      if (started.disposition !== "started") throw new Error("reviewed_fill_unexpected_launch_result")
      return "queued"
    })
  } catch (error: unknown) {
    if (error instanceof AgentCommandError && error.code === "retry_active_conflict") return "deferred"
    if (isUniqueViolation(error) || error instanceof AutoApplyError) {
      // A concurrent exact launch can finish while this delivery checks admission.
      const duplicate = await probe().catch((retryError: unknown) => {
        if (permanent(retryError)) return { kind: "terminal" } as const
        throw retryError
      })
      return duplicate.kind === "duplicate" ? "duplicate" : "terminal"
    }
    if (permanent(error)) return "terminal"
    throw error
  }
}

/** Preserve the original launch semantics, including propagating storage errors. */
async function verifyCurrentReviewedFillMaterial(tx: CommandTransaction, delivery: ReviewedFillDelivery, jobId: string, sourceTurnId: string): Promise<boolean> {
  return await classifyReviewedFillMaterial(tx, delivery, jobId, sourceTurnId) === "valid"
}

/** Separate invalid authority from changed material; error hooks are used only by the read-only projection. */
export async function classifyReviewedFillMaterial(tx: CommandTransaction, delivery: ReviewedFillDelivery, jobId: string, sourceTurnId: string,
  hooks?: { onAuthenticated(): Promise<void>; onMaterialError(): Promise<void> }): Promise<"invalid" | "unavailable" | "valid"> {
  const { userId, sessionId, approvalId, applicationTaskId, predecessorTurnId } = delivery.row.payload
  const approval = await tx.agentApproval.findFirst({ where: { id: approvalId, userId, sessionId, taskId: applicationTaskId,
    turnId: predecessorTurnId, jobId, type: "review_application", status: "approved", consumedAt: null } })
  if (!approval || approval.id !== approvalId || approval.userId !== userId || approval.sessionId !== sessionId
    || approval.taskId !== applicationTaskId || approval.turnId !== predecessorTurnId || approval.jobId !== jobId
    || approval.type !== "review_application" || approval.status !== "approved" || approval.consumedAt !== null
    || approval.toolCallId !== `review_application:${predecessorTurnId}` || !approval.expiresAt || !approval.decidedAt
    || approval.expiresAt <= new Date() || approval.decidedAt >= approval.expiresAt
    || !approval.resourceHash || !approval.materialHash || !approval.answersHash || !approval.nonceHash) return "invalid"
  const events = await tx.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId, type: "reviewed_application_review_issued", OR: [
    { data: { path: ["approvalId"], equals: approvalId } }, { data: { path: ["reviewTurnId"], equals: predecessorTurnId } },
  ] }, take: 2, select: { taskId: true, type: true, actor: true, body: true, data: true } })
  const event = events.length === 1 ? events[0] : null
  const data = event?.data && typeof event.data === "object" && !Array.isArray(event.data) ? event.data as Record<string, unknown> : null
  if (!event || event.taskId !== applicationTaskId || event.type !== "reviewed_application_review_issued"
    || event.actor !== "worker" || event.body !== "Reviewed application approval binding recorded." || !data
    || await hashReviewedApplicationMaterialProof(data.proof) !== approval.materialHash) return "invalid"
  const proof = data.proof as ReviewedApplicationMaterialProof
  const receiptScope = { action: "review_application" as const, toolCallId: approval.toolCallId, resourceHash: approval.resourceHash,
    materialHash: approval.materialHash, answersHash: approval.answersHash, revision: approval.revision, expiresAt: approval.expiresAt.toISOString() }
  if (proof.jobId !== jobId || proof.sourceTurnId !== sourceTurnId || !sameJson(data, {
    schemaVersion: "agent-harness.v2.reviewed-application-review-binding.v1", approvalId, reviewTurnId: predecessorTurnId,
    applicationTaskId, userId, sessionId, jobId, proof, receiptScope,
  })) return "invalid"
  const scope = protocolScope({ ...receiptScope, userId, sessionId, turnId: predecessorTurnId, jobId, expiresAt: approval.expiresAt }, approval.nonceHash)
  if (await hashApprovalScope(scope) !== approval.scopeHash) return "invalid"
  const source = await tx.agentTurn.findFirst({ where: { id: sourceTurnId, rootTaskId: proof.rootTaskId, userId, sessionId,
    source: "user", executionMode: "canonical_task_graph", status: "completed" }, select: { id: true, input: true } })
  if (!source || source.id !== sourceTurnId || !exactSelectedSource(source.input, jobId)) return "invalid"
  const graphId = "task-graph-" + createHash("sha256").update(proof.rootTaskId).digest("hex")
  const readRoot = () => tx.subAgentTask.findFirst({ where: { id: proof.rootTaskId, rootTaskId: proof.rootTaskId, sessionId, turnId: sourceTurnId,
    parentTaskId: null, role: "orchestrator", taskType: "root", depth: 0, status: "completed" }, select: { id: true } })
  const readGraph = () => tx.agentItem.findFirst({ where: { id: graphId, sessionId, turnId: sourceTurnId, taskId: proof.rootTaskId,
    type: "task_graph", revision: proof.graphRevision }, select: { id: true } })
  if (hooks) {
    const [root, graph] = await Promise.all([readRoot(), readGraph()])
    if (root?.id !== proof.rootTaskId || graph?.id !== graphId) return "invalid"
    await hooks.onAuthenticated()
  }
  try {
    const [root, graph, head, version, task] = await Promise.all([readRoot(), readGraph(),
      tx.agentArtifact.findFirst({ where: { id: proof.artifactId, userId, jobId, artifactType: "cover_letter", lifecycle: "draft",
        version: proof.version, hash: proof.contentHash }, select: { id: true, content: true } }),
      tx.agentArtifactVersion.findFirst({ where: { artifactId: proof.artifactId, version: proof.version, userId, sessionId, jobId,
        artifactType: "cover_letter", contentHash: proof.contentHash, sourceDigest: proof.sourceDigest, taskId: proof.writerTaskId }, select: { id: true, content: true } }),
      tx.applicationTask.findFirst({ where: { id: applicationTaskId, userId, sessionId, jobId }, select: { resumeId: true } }),
    ])
    if (root?.id !== proof.rootTaskId || graph?.id !== graphId) return "invalid"
    if (head?.id !== proof.artifactId || !version || !task?.resumeId
      || !sameJson(head.content, { kind: "agent_artifact_version", artifactId: proof.artifactId,
        version: proof.version, contentHash: proof.contentHash }) || typeof version.content !== "string"
      || hashArtifactContent(version.content) !== proof.contentHash) return "unavailable"
    const reviews = await tx.agentArtifactReview.findMany({ where: { artifactVersionId: version.id, userId, sessionId, jobId,
      artifactId: proof.artifactId, version: proof.version, contentHash: proof.contentHash, sourceDigest: proof.sourceDigest,
      currentSourceDigest: proof.sourceDigest, status: "passed", taskId: proof.reviewerTaskId,
      toolCallId: proof.reviewerToolCallId, reviewHash: proof.reviewHash }, take: 2, select: { id: true } })
    if (reviews.length !== 1) return "unavailable"
    const client: AgentSelectedJobMaterialQueryClient = { query: async <T>(sql: string, values: readonly AgentSelectedJobQueryParameter[]) => ({
      rows: await tx.$queryRawUnsafe<T[]>(sql, ...values),
    }) }
    const job = await readAgentSelectedJobJob(client, userId, jobId)
    if (!job) return "unavailable"
    const [baseResume, personaFacts] = await Promise.all([
      readAgentSelectedJobBaseResume(client, userId), readAgentSelectedJobPersonaFacts(client, userId, { useCase: "cover_letter" }),
    ])
    if (!baseResume) return "unavailable"
    try {
      const material = buildAgentSelectedJobMaterial({ job, baseResume, personaFacts })
      return material.preparation.jobId === jobId && material.preparation.sourceDigest === proof.sourceDigest && baseResume.id === task.resumeId ? "valid" : "unavailable"
    } catch { return "unavailable" }
  } catch (error) {
    if (!hooks) throw error
    await hooks.onMaterialError()
    try {
      const [root, graph] = await Promise.all([readRoot(), readGraph()])
      return root?.id === proof.rootTaskId && graph?.id === graphId ? "unavailable" : "invalid"
    } catch { return "invalid" }
  }
}

function exactSelectedSource(value: unknown, jobId: string): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const input = value as Record<string, unknown>, id = input.clientMessageId
  const selection = input.selectedJobPreparation
  if (typeof id !== "string" || !id || id.length > 256 || id.trim() !== id
    || typeof input.goal !== "string" || !Array.isArray(input.content)
    || !selection || typeof selection !== "object" || Array.isArray(selection)
    || !sameJson(selection, { jobId })) return false
  const keys = ["clientMessageId", "content", "goal", "selectedJobPreparation"]
  if (Object.hasOwn(input, "intent")) keys.push("intent")
  return Object.keys(input).length === keys.length && keys.every(key => Object.hasOwn(input, key))
    && (!Object.hasOwn(input, "intent") || sameJson(input.intent, OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT))
}

function sameJson(value: unknown, expected: unknown): boolean {
  try { return canonicalJson(value) === canonicalJson(expected) } catch { return false }
}
