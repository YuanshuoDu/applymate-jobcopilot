import { createHash } from "node:crypto"
import type { Prisma, PrismaClient } from "@prisma/client"
import { hashApprovalNonce, isApprovalHash } from "@jobcopilot/agent-protocol"
import { hashAgentReceiptValue, parseReviewedApplicationFillSource } from "@jobcopilot/shared"

import { waitItemId } from "../broker/item-ids"
import type { ApprovalDecisionInput } from "../broker/types"
import type { appendAgentEventWithOutboxInTransaction } from "../session/fact-store"
import { acquireSourceMaterialFence } from "../source-material-fence"
import type { PendingApprovalDecisionInput } from "./decision"
import type { ScopedApprovalRecord } from "./legacy-receipt"
import { validatePendingApprovalReceipt } from "./store"

const TOPIC = "application.submit.enqueue-handoff.v1"
const SCHEMA = "agent-harness.v2.workbench-submit-enqueue-handoff.v1"
const CAPABILITY: unique symbol = Symbol()
const ADMISSION: unique symbol = Symbol()
const capabilities = new WeakSet<object>()
type Tx = Prisma.TransactionClient
type Fact = Awaited<ReturnType<typeof appendAgentEventWithOutboxInTransaction>>
type ReceiptFence = PendingApprovalDecisionInput["receiptFence"]
export type WorkbenchSubmitEnqueueCapability = Readonly<{ [CAPABILITY]: true }>
export type WorkbenchSubmitEnqueueAdmission = Readonly<{ [ADMISSION]: true }>
type WorkbenchSubmitApproval = ScopedApprovalRecord & {
  scopeHash: string | null; nonceHash: string | null; resourceHash: string | null; materialHash: string | null; answersHash: string | null
}
export type WorkbenchSubmitApprovalInput = {
  approval: WorkbenchSubmitApproval; userId: string; sessionId: string; expectedTurnId: string
  expectedRevision: number; decision: "approved" | "rejected"; nonce: string | null
}

type Handoff = Readonly<{
  schemaVersion: typeof SCHEMA; userId: string; sessionId: string; fillTurnId: string; applicationTaskId: string
  jobId: string; approvalId: string; decisionEventId: string; scopeHash: string; approvedTurnRevision: number
}>
type Verified = Omit<Handoff, "schemaVersion" | "decisionEventId"> & {
  toolCallId: string; receiptRevision: number; expiresAt: Date; resourceHash: string; materialHash: string; answersHash: string
}
const offers = new WeakMap<WorkbenchSubmitEnqueueAdmission, { db: PrismaClient; scope: Verified }>()
const transactions = new WeakMap<WorkbenchSubmitEnqueueAdmission, { tx: Tx; scope: Verified }>()
const ID_FIELDS = ["userId", "sessionId", "fillTurnId", "applicationTaskId", "jobId", "approvalId", "decisionEventId"] as const
const HANDOFF_FIELDS = ["schemaVersion", ...ID_FIELDS, "scopeHash", "approvedTurnRevision"] as const
const COMMAND_FIELDS = ["sessionId", "userId", "waitId", "clientMessageId", "expectedTurnId", "expectedRevision", "decision"] as const
const WAIT_FIELDS = ["waitKind", "waitId", "itemId", "turnId", "toolCallId", "status", "nextTurnRevision", "answerAvailable"] as const
const WAIT_CONTENT = ["waitKind", "approvalId", "toolCallId", "action", "title", "body", "impact", "scopeHash",
  "receiptRevision", "expiresAt", "decision", "responseAvailable", "respondedAt"] as const

function unavailable(): Error { return new Error("Workbench submission enqueue handoff could not be verified") }
function id(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value && !value.includes("\0")
}
function record(value: unknown, keys?: readonly string[]): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value), own = Reflect.ownKeys(value)
    if ((prototype !== Object.prototype && prototype !== null) || (keys && own.length !== keys.length)) return null
    const entries: [string, unknown][] = []
    for (const key of own) {
      const field = Object.getOwnPropertyDescriptor(value, key)
      if (typeof key !== "string" || (keys && !keys.includes(key)) || !field?.enumerable || !Object.hasOwn(field, "value")) return null
      entries.push([key, field.value])
    }
    return Object.fromEntries(entries)
  } catch { return null }
}

export function parseWorkbenchSubmitEnqueueHandoff(value: unknown): Handoff | null {
  const row = record(value, HANDOFF_FIELDS)
  if (!row || row.schemaVersion !== SCHEMA || !ID_FIELDS.every(key => id(row[key])) || !isApprovalHash(row.scopeHash) || row.scopeHash.length !== 64
    || !Number.isSafeInteger(row.approvedTurnRevision) || Number(row.approvedTurnRevision) < 2
    || row.approvalId !== `application-fill:${row.applicationTaskId}:${row.fillTurnId}`) return null
  return Object.freeze(row as Handoff)
}

/** The assembly is process-private and opt-in. The default HTTP adapter supplies no capability. */
export function createWorkbenchSubmitEnqueueCapability(): WorkbenchSubmitEnqueueCapability {
  const capability = Object.freeze({ [CAPABILITY]: true as const })
  capabilities.add(capability)
  return capability
}

/** Preserve the explicit nonce check. The optional offer retains only the verified scope. */
export async function verifyWorkbenchSubmitApproval(
  db: PrismaClient, input: WorkbenchSubmitApprovalInput, capability?: WorkbenchSubmitEnqueueCapability,
): Promise<WorkbenchSubmitEnqueueAdmission | undefined> {
  if (capability !== undefined && !capabilities.has(capability)) throw unavailable()
  const { approval, nonce, userId, sessionId, expectedTurnId } = input
  if (approval.type !== "submit_application" || approval.turnId !== expectedTurnId || !approval.scopeHash || !approval.nonceHash) {
    throw new Error("Submission receipt is missing its exact scope")
  }
  if (input.decision !== "approved") return undefined
  const { id: approvalId, toolCallId, jobId, resourceHash, materialHash, answersHash, revision, expiresAt, scopeHash } = approval
  if (!nonce || !toolCallId || !jobId || !resourceHash || !materialHash || !answersHash || !expiresAt) {
    throw new Error("Submission receipt is missing its nonce scope")
  }
  const verified = await validatePendingApprovalReceipt(db, approvalId, { userId, sessionId, turnId: expectedTurnId, toolCallId, jobId,
    action: "submit_application", resourceHash, materialHash, answersHash, revision, expiresAt, nonce })
  if (approval.nonceHash !== await hashApprovalNonce(nonce)) throw new Error("Submission receipt changed before its decision")
  if (!capability) return undefined
  const payload = record(verified.payload), applicationTaskId = payload?.applicationTaskId
  if (!id(applicationTaskId) || payload?.jobId !== jobId || verified.id !== approvalId || verified.type !== "submit_application"
    || verified.status !== "pending" || verified.scopeHash !== scopeHash || verified.consumedAt !== null
    || !Number.isSafeInteger(input.expectedRevision + 1) || input.expectedRevision !== revision + 1
    || approvalId !== `application-fill:${applicationTaskId}:${expectedTurnId}` || toolCallId !== `application-submit:${applicationTaskId}`) throw unavailable()
  const admission = Object.freeze({ [ADMISSION]: true as const })
  offers.set(admission, { db, scope: { userId, sessionId, fillTurnId: expectedTurnId, applicationTaskId, jobId, approvalId, scopeHash,
    toolCallId, resourceHash, materialHash, answersHash, receiptRevision: revision, expiresAt: new Date(expiresAt), approvedTurnRevision: input.expectedRevision + 1 } })
  return admission
}

function commandId(approvalId: string): string { return `legacy-approval:${approvalId}:approved` }

/** Check and bind the one-use offer before the broker takes any Session or row locks. */
export async function bindWorkbenchSubmitEnqueueHandoff(tx: Tx, db: PrismaClient, input: ApprovalDecisionInput,
  options: { enqueueHandoff?: WorkbenchSubmitEnqueueAdmission; receiptFence?: ReceiptFence; rejectSubmitApproval?: true } | undefined,
): Promise<WorkbenchSubmitEnqueueAdmission | undefined> {
  const admission = options?.enqueueHandoff
  if (admission === undefined) return undefined
  const offer = offers.get(admission)
  if (!offer || offer.db !== db || !record(options, ["enqueueHandoff", "receiptFence"]) || !record(input, COMMAND_FIELDS)
    || input.decision !== "approved" || !options?.receiptFence || !record(options.receiptFence, ["type", "scopeHash", "nonceHash"])) throw unavailable()
  const { scope } = offer
  if (input.userId !== scope.userId || input.sessionId !== scope.sessionId || input.waitId !== scope.approvalId
    || input.expectedTurnId !== scope.fillTurnId || input.expectedRevision + 1 !== scope.approvedTurnRevision
    || input.clientMessageId !== commandId(scope.approvalId) || options.receiptFence.type !== "submit_application"
    || options.receiptFence.scopeHash !== scope.scopeHash || !isApprovalHash(options.receiptFence.nonceHash)) throw unavailable()
  offers.delete(admission)
  await acquireSourceMaterialFence(tx, [scope.userId])
  transactions.set(admission, { tx, scope })
  return admission
}

function matchesWaitPayload(value: unknown, scope: Verified, itemId: string, answerAvailable: false | "[REDACTED]"): boolean {
  const row = record(value, WAIT_FIELDS)
  return !!row && row.waitKind === "approval" && row.waitId === scope.approvalId && row.itemId === itemId
    && row.turnId === scope.fillTurnId && row.toolCallId === scope.toolCallId && row.status === "approved"
    && row.nextTurnRevision === scope.approvedTurnRevision && row.answerAvailable === answerAvailable
}

function exactFacts(accepted: Fact, wake: Fact, scope: Verified, itemId: string): boolean {
  const decision = accepted.event, wakeup = wake.event, key = `agent-wait-command:${commandId(scope.approvalId)}`
  return !accepted.duplicate && !wake.duplicate && id(decision.id) && id(wakeup.id) && decision.id !== wakeup.id
    && typeof decision.sequence === "bigint" && typeof wakeup.sequence === "bigint" && decision.sequence > BigInt(0) && wakeup.sequence > decision.sequence
    && [decision, wakeup].every(event => event.sessionId === scope.sessionId && event.turnId === scope.fillTurnId
      && event.itemId === itemId && event.actor === "user")
    // The durable submit wake intentionally redacts this field, while the decision preserves false.
    && matchesWaitPayload(decision.payload, scope, itemId, false) && matchesWaitPayload(wakeup.payload, scope, itemId, "[REDACTED]")
    && decision.type === "approval.resolved" && decision.taskId === scope.applicationTaskId && decision.correlationId === scope.approvalId
    && decision.causationId === itemId && decision.idempotencyKey === key && wakeup.type === "turn.wakeup" && wakeup.taskId === null
    && wakeup.correlationId === scope.fillTurnId && wakeup.causationId === decision.id && wakeup.idempotencyKey === key + ":wakeup"
}

async function currentScope(tx: Tx, scope: Verified, itemId: string, decisionSequence: bigint): Promise<boolean> {
  const { userId, sessionId, fillTurnId, applicationTaskId, jobId, approvalId, toolCallId, scopeHash } = scope
  const [session, fill, task, job, approval, wait, signal, request] = await Promise.all([
    tx.agentSession.findFirst({ where: { id: sessionId, userId, status: { in: ["running", "waiting_for_user"] } }, select: { id: true } }),
    tx.agentTurn.findFirst({ where: { id: fillTurnId, userId, sessionId, status: "waiting_for_approval",
      source: "user", executionMode: "canonical_task_graph", revision: scope.approvedTurnRevision },
    select: { id: true, input: true, rootTaskId: true } }),
    tx.applicationTask.findFirst({ where: { id: applicationTaskId, userId, sessionId, jobId, fillTurnId, fillTurnSessionId: sessionId,
      fillTurnUserId: userId, status: "waiting_for_authorization", checkpoint: "form_filled", workerTaskId: null },
    select: { id: true, resumeId: true, coverLetterId: true, confirmedAnswers: true, question: true } }),
    tx.job.findFirst({ where: { id: jobId, userId, status: "saved", workflowState: "ready_to_apply", appliedAt: null, url: { not: null } }, select: { id: true } }),
    tx.agentApproval.findFirst({ where: { id: approvalId, userId, sessionId, turnId: fillTurnId, taskId: applicationTaskId, jobId, toolCallId,
      type: "submit_application", status: "approved", consumedAt: null, scopeHash, revision: scope.receiptRevision,
      resourceHash: scope.resourceHash, materialHash: scope.materialHash, answersHash: scope.answersHash, expiresAt: scope.expiresAt },
    select: { id: true, decidedAt: true, payload: true, title: true, body: true, impact: true } }),
    tx.agentItem.findFirst({ where: { id: itemId, sessionId, turnId: fillTurnId, type: "approval_request", status: "completed", revision: 1,
      phase: "commentary", stepId: null, taskId: null, completedAt: { not: null } },
      select: { content: true } }),
    tx.agentEvent.findFirst({ where: { sessionId, turnId: fillTurnId, type: { in: ["session.pause_requested", "session.resume_requested"] } },
      orderBy: { sequence: "desc" }, select: { type: true } }),
    tx.agentEvent.findFirst({ where: { sessionId, turnId: fillTurnId, taskId: applicationTaskId, itemId: null, type: "approval.requested",
      actor: "orchestrator", correlationId: approvalId, idempotencyKey: `approval:${approvalId}:requested`, sequence: { lt: decisionSequence } },
      select: { payload: true } }),
  ])
  const selection = parseReviewedApplicationFillSource(fill?.input)
  const content = record(wait?.content, WAIT_CONTENT), material = record(approval?.payload, ["applicationTaskId", "jobId", "resumeId", "coverLetterId"])
  const impact = record(approval?.impact, ["externalSubmission", "jobId"]), waitImpact = record(content?.impact, ["externalSubmission", "jobId"])
  const issued = record(request?.payload, ["approvalId", "action", "scopeHash", "revision"])
  const now = new Date()
  if (session?.id !== sessionId || fill?.id !== fillTurnId || !id(fill.rootTaskId) || task?.id !== applicationTaskId || job?.id !== jobId
    || task.question !== null || !id(task.resumeId) || material?.applicationTaskId !== applicationTaskId
    || material.jobId !== jobId || material.resumeId !== task.resumeId || material.coverLetterId !== task.coverLetterId
    || selection.kind !== "selected" || selection.sourceTurnId === fillTurnId || approval?.id !== approvalId
    || !approval.decidedAt || approval.decidedAt > now || scope.expiresAt <= now || signal?.type === "session.pause_requested"
    || issued?.approvalId !== approvalId || issued.action !== "submit_application" || issued.revision !== scope.receiptRevision || !isApprovalHash(issued.scopeHash)
    || impact?.externalSubmission !== true || impact.jobId !== jobId || waitImpact?.externalSubmission !== true || waitImpact.jobId !== jobId
    || content?.waitKind !== "approval" || content.approvalId !== approvalId || content.toolCallId !== toolCallId
    || content.action !== "submit_application" || content.scopeHash !== scopeHash || content.receiptRevision !== scope.receiptRevision
    || content.title !== approval.title || content.body !== approval.body || content.respondedAt !== approval.decidedAt.toISOString()
    || content.expiresAt !== scope.expiresAt.toISOString() || content.decision !== "approved" || content.responseAvailable !== true) return false
  if (await hashAgentReceiptValue("answers", task.confirmedAnswers ?? null) !== scope.answersHash) return false
  const root = await tx.subAgentTask.findFirst({ where: { id: fill.rootTaskId, sessionId, turnId: fillTurnId, rootTaskId: fill.rootTaskId,
    parentTaskId: null, role: "orchestrator", taskType: "root", interruptRequestedAt: null }, select: { id: true } })
  return root?.id === fill.rootTaskId
}

export async function stageWorkbenchSubmitEnqueueHandoff(tx: Tx, admission: WorkbenchSubmitEnqueueAdmission, accepted: Fact, wake: Fact): Promise<void> {
  const binding = transactions.get(admission)
  if (!binding || binding.tx !== tx) throw unavailable()
  transactions.delete(admission)
  const { scope } = binding
  const { userId, sessionId, fillTurnId, applicationTaskId, jobId, approvalId, scopeHash, approvedTurnRevision } = scope
  const itemId = waitItemId("approval", approvalId)
  try {
    if (!exactFacts(accepted, wake, scope, itemId) || !await currentScope(tx, scope, itemId, accepted.event.sequence)) throw unavailable()
    const payload = parseWorkbenchSubmitEnqueueHandoff({ schemaVersion: SCHEMA, userId, sessionId, fillTurnId, applicationTaskId,
      jobId, approvalId, decisionEventId: accepted.event.id, scopeHash, approvedTurnRevision })
    if (!payload) throw unavailable()
    const digest = createHash("sha256").update(JSON.stringify([userId, sessionId, fillTurnId, applicationTaskId, jobId, approvalId])).digest("hex")
    const id = "application-submit-enqueue-handoff-" + digest, idempotencyKey = TOPIC + ":" + digest
    const write = await tx.agentOutbox.createMany({ data: { id, idempotencyKey, topic: TOPIC, aggregateId: sessionId, payload }, skipDuplicates: true })
    if (write.count !== 0 && write.count !== 1) throw unavailable()
    const row = await tx.agentOutbox.findUnique({ where: { idempotencyKey } })
    const persisted = parseWorkbenchSubmitEnqueueHandoff(row?.payload)
    if (!row || row.id !== id || row.idempotencyKey !== idempotencyKey || row.topic !== TOPIC || row.aggregateId !== sessionId
      || row.attemptCount !== 0 || row.publishedAt !== null || row.lastError !== null
      || !persisted || HANDOFF_FIELDS.some(key => persisted[key] !== payload[key])) throw unavailable()
  } catch { throw unavailable() }
}
