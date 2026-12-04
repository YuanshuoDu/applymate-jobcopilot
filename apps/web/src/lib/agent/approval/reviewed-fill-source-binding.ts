import type { Prisma } from "@prisma/client"
import { buildReviewedFillHandoffOutboxData, hashReviewedApplicationMaterialProof } from "@jobcopilot/shared"
import { TurnIntentSchema, validate } from "@jobcopilot/agent-protocol"

import { acquireSourceMaterialFence } from "../source-material-fence"
import type { ResolvedApprovalRow } from "./decision"
import type { readReviewedApplicationReviewDecision } from "./reviewed-application-review-decision"
import { ApprovalStoreError } from "./types"

export const REVIEWED_MATERIAL_SOURCE_BOUND = "reviewed_material_source_bound" as const
export const REVIEWED_MATERIAL_SOURCE_BINDING_SCHEMA = "agent-harness.v2.reviewed-material-source-binding.v1" as const
const BINDING_BODY = "Reviewed material source bound."

type Tx = Prisma.TransactionClient
type VerifiedSource = Extract<Awaited<ReturnType<typeof readReviewedApplicationReviewDecision>>, { status: "reviewed_approved" }>
type LockPrefixInput = Readonly<{ approvalId: string; userId: string; sessionId: string }>
const BINDING_KEYS = ["schemaVersion", "approvalId", "reviewTurnId", "applicationTaskId", "userId", "sessionId", "jobId", "sourceTurnId"] as const

export type ReviewedMaterialSourceBinding = Readonly<{
  schemaVersion: typeof REVIEWED_MATERIAL_SOURCE_BINDING_SCHEMA
  approvalId: string
  reviewTurnId: string
  applicationTaskId: string
  userId: string
  sessionId: string
  jobId: string
  sourceTurnId: string
}>
export type ReviewedMaterialSourceBindingExpectation = Pick<ReviewedMaterialSourceBinding,
  "approvalId" | "applicationTaskId" | "userId" | "sessionId"> & Partial<Pick<ReviewedMaterialSourceBinding,
  "reviewTurnId" | "jobId" | "sourceTurnId">>

/** Parses the private event without exposing proof material to callers. */
export function parseReviewedMaterialSourceBindingEvent(
  value: unknown,
  expected: ReviewedMaterialSourceBindingExpectation,
): ReviewedMaterialSourceBinding | null {
  try {
    if (![expected.approvalId, expected.applicationTaskId, expected.userId, expected.sessionId].every(safeId)
      || [expected.reviewTurnId, expected.jobId, expected.sourceTurnId].some(value => value !== undefined && !safeId(value))) return null
    const event = plainRecord(value), binding = exactRecord(event?.data, BINDING_KEYS)
    if (!event || !binding || event.taskId !== expected.applicationTaskId || event.type !== REVIEWED_MATERIAL_SOURCE_BOUND
      || event.actor !== "user" || event.body !== BINDING_BODY
      || binding.schemaVersion !== REVIEWED_MATERIAL_SOURCE_BINDING_SCHEMA
      || !BINDING_KEYS.slice(1).every(key => safeId(binding[key]))) return null
    const parsed = binding as unknown as ReviewedMaterialSourceBinding
    if (parsed.approvalId !== expected.approvalId || parsed.applicationTaskId !== expected.applicationTaskId
      || parsed.userId !== expected.userId || parsed.sessionId !== expected.sessionId
      || (expected.reviewTurnId !== undefined && parsed.reviewTurnId !== expected.reviewTurnId)
      || (expected.jobId !== undefined && parsed.jobId !== expected.jobId)
      || (expected.sourceTurnId !== undefined && parsed.sourceTurnId !== expected.sourceTurnId)) return null
    return parsed
  } catch {
    return null
  }
}

/** Reads at most two scoped records so missing or ambiguous bindings cannot restore a fill selector. */
export async function readReviewedMaterialSourceBindingInTransaction(
  tx: Tx,
  expected: ReviewedMaterialSourceBindingExpectation,
): Promise<ReviewedMaterialSourceBinding | null> {
  const events = await tx.applicationTaskEvent.findMany({
    where: { taskId: expected.applicationTaskId, type: REVIEWED_MATERIAL_SOURCE_BOUND,
      data: { path: ["approvalId"], equals: expected.approvalId } },
    take: 2,
    select: { taskId: true, type: true, actor: true, body: true, data: true },
  })
  if (events.length !== 1) return null
  return parseReviewedMaterialSourceBindingEvent(events[0], expected)
}

/** Confirms that an approval retry still addresses its single accepted reviewed source. */
export async function classifyReviewedFillReplayBinding(
  tx: Tx,
  input: {
    approvalId: string; reviewTurnId: string; applicationTaskId: string | null; userId: string; sessionId: string
    jobId: string | null; toolCallId: string | null; type: string; decision: "approved" | "rejected"; requestedSourceTurnId?: unknown
  },
): Promise<"legacy" | "reviewed" | "unavailable"> {
  const turn = await tx.agentTurn.findFirst({ where: { id: input.reviewTurnId, userId: input.userId, sessionId: input.sessionId }, select: { input: true } })
  if (!turn) return "unavailable"
  const intent = plainRecord(plainRecord(turn.input)?.intent)
  const issued = safeId(input.applicationTaskId) ? await tx.applicationTaskEvent.findMany({
    where: { taskId: input.applicationTaskId, type: "reviewed_application_review_issued", OR: [
      { data: { path: ["approvalId"], equals: input.approvalId } },
      { data: { path: ["reviewTurnId"], equals: input.reviewTurnId } },
    ] }, take: 2, select: { taskId: true, type: true, actor: true, body: true, data: true },
  }) : []
  const marked = intent?.kind === "reviewed_application_review" || issued.length > 0
    || input.approvalId.startsWith("reviewed-application-review:") || input.toolCallId?.startsWith("review_application:")
  if (!marked) return input.requestedSourceTurnId === undefined ? "legacy" : "unavailable"
  if (input.type !== "review_application" || !safeId(input.reviewTurnId) || !safeId(input.approvalId)
    || input.approvalId !== `reviewed-application-review:${input.reviewTurnId}`
    || input.toolCallId !== `review_application:${input.reviewTurnId}` || issued.length !== 1
    || !await replayIssuanceMatches(issued[0], intent, input)) return "unavailable"
  if (input.decision === "rejected") {
    if (input.requestedSourceTurnId !== undefined || !safeId(input.applicationTaskId)) return "unavailable"
    const events = await tx.applicationTaskEvent.findMany({
      where: { taskId: input.applicationTaskId, type: REVIEWED_MATERIAL_SOURCE_BOUND,
        data: { path: ["approvalId"], equals: input.approvalId } },
      take: 2, select: { id: true },
    })
    return events.length === 0 ? "reviewed" : "unavailable"
  }
  if (!safeId(input.applicationTaskId) || !safeId(input.jobId)
    || !safeId(intent?.sourceTurnId)
    || (input.requestedSourceTurnId !== undefined && input.requestedSourceTurnId !== intent.sourceTurnId)) return "unavailable"
  return await readReviewedMaterialSourceBindingInTransaction(tx, {
    approvalId: input.approvalId, reviewTurnId: input.reviewTurnId, applicationTaskId: input.applicationTaskId,
    userId: input.userId, sessionId: input.sessionId, jobId: input.jobId,
    sourceTurnId: intent.sourceTurnId,
  }) ? "reviewed" : "unavailable"
}

async function replayIssuanceMatches(value: unknown, intent: Record<string, unknown> | null, input: {
  approvalId: string; reviewTurnId: string; applicationTaskId: string | null; userId: string; sessionId: string; jobId: string | null
}): Promise<boolean> {
  const event = plainRecord(value), binding = exactRecord(event?.data, ["schemaVersion", "approvalId", "reviewTurnId", "applicationTaskId", "userId", "sessionId", "jobId", "proof", "receiptScope"])
  const proof = plainRecord(binding?.proof), receipt = exactRecord(binding?.receiptScope, ["action", "toolCallId", "resourceHash", "materialHash", "answersHash", "revision", "expiresAt"])
  const proofHash = proof ? await hashReviewedApplicationMaterialProof(proof) : null
  return !!event && !!binding && !!proof && !!intent && intent.kind === "reviewed_application_review" && intent.version === 1
    && validate(TurnIntentSchema, intent) && !!receipt && !!proofHash && receipt.materialHash === proofHash
    && receipt.action === "review_application" && receipt.toolCallId === `review_application:${input.reviewTurnId}`
    && event.taskId === input.applicationTaskId && event.type === "reviewed_application_review_issued"
    && event.actor === "worker" && event.body === "Reviewed application approval binding recorded."
    && binding.schemaVersion === "agent-harness.v2.reviewed-application-review-binding.v1"
    && binding.approvalId === input.approvalId && binding.reviewTurnId === input.reviewTurnId
    && binding.applicationTaskId === input.applicationTaskId && binding.userId === input.userId
    && binding.sessionId === input.sessionId && binding.jobId === input.jobId
    && intent.jobId === input.jobId && safeId(intent.sourceTurnId) && proof.sourceTurnId === intent.sourceTurnId
    && proof.jobId === input.jobId
}

/** Acquire the source fence before the caller locks the owning Session. */
export async function lockReviewedApprovalPrefix(
  tx: Tx,
  input: LockPrefixInput,
  lockOwnerSession: () => Promise<void>,
): Promise<boolean> {
  const approval = await tx.agentApproval.findFirst({
    where: { id: input.approvalId, userId: input.userId, sessionId: input.sessionId },
    select: { id: true, type: true },
  })
  const reviewedType = approval?.id === input.approvalId && approval.type === "review_application"
  if (reviewedType) await acquireSourceMaterialFence(tx, [input.userId])
  await lockOwnerSession()
  return reviewedType
}


/** Called only after the pending approval CAS succeeds in this transaction. */
export async function appendReviewedFillSourceBindingInTransaction(
  tx: Tx,
  approval: ResolvedApprovalRow,
  source: VerifiedSource,
): Promise<void> {
  if (approval.type !== "review_application" || approval.status !== "pending"
    || !safeId(approval.id) || !safeId(approval.turnId) || !safeId(approval.taskId)
    || !safeId(approval.userId) || !safeId(approval.sessionId)
    || source.status !== "reviewed_approved" || !safeId(source.jobId) || !safeId(source.sourceTurnId)) {
    throw new ApprovalStoreError("approval_integrity_error", "Reviewed application source binding is incomplete")
  }
  const binding = {
    schemaVersion: REVIEWED_MATERIAL_SOURCE_BINDING_SCHEMA,
    approvalId: approval.id,
    reviewTurnId: approval.turnId,
    applicationTaskId: approval.taskId,
    userId: approval.userId,
    sessionId: approval.sessionId,
    jobId: source.jobId,
    sourceTurnId: source.sourceTurnId,
  }
  await tx.applicationTaskEvent.create({
    data: {
      taskId: approval.taskId,
      type: REVIEWED_MATERIAL_SOURCE_BOUND,
      actor: "user",
      body: BINDING_BODY,
      data: binding as Prisma.InputJsonValue,
    },
  })
  const handoff = buildReviewedFillHandoffOutboxData({
    userId: approval.userId,
    sessionId: approval.sessionId,
    applicationTaskId: approval.taskId,
    approvalId: approval.id,
    predecessorTurnId: approval.turnId,
  })
  if (!handoff) throw new ApprovalStoreError("approval_integrity_error", "Reviewed application handoff is incomplete")
  await tx.agentOutbox.create({ data: { ...handoff, payload: handoff.payload as Prisma.InputJsonValue } })
}

function safeId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value
}

function plainRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : null
}

function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  const record = plainRecord(value)
  if (!record) return null
  const ownKeys = Reflect.ownKeys(record)
  if (ownKeys.length !== keys.length || ownKeys.some(key => typeof key !== "string" || !keys.includes(key))) return null
  const parsed: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(record, key)
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) return null
    parsed[key] = descriptor.value
  }
  return parsed
}
