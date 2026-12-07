import type { Prisma } from "@prisma/client"
import { buildReviewedFillHandoffOutboxData } from "@jobcopilot/shared"

import { isTenantContextAuthenticated, tenantRlsEnabled } from "@/lib/db/tenant-store"
import { acquireSourceMaterialFence } from "../source-material-fence"
import type { ResolvedApprovalRow } from "./decision"
import type { readReviewedApplicationReviewDecision } from "./reviewed-application-review-decision"
import { ApprovalStoreError } from "./types"

export const REVIEWED_MATERIAL_SOURCE_BOUND = "reviewed_material_source_bound" as const
export const REVIEWED_MATERIAL_SOURCE_BINDING_SCHEMA = "agent-harness.v2.reviewed-material-source-binding.v1" as const
const BINDING_BODY = "Reviewed material source bound."

type SourceBindingDiagnostic = "binding_event_written" | "handoff_outbox_written" | "tenant_context_missing"
  | "owner_registration_started" | "owner_registration_accepted"
  | "owner_registration_rejected_tenant_context" | "owner_registration_rejected_active_user"
  | "owner_registration_rejected_outbox_payload_read" | "owner_registration_rejected_outbox_payload_shape"
  | "owner_registration_rejected_identity_shape" | "owner_registration_rejected_approval_id"
  | "owner_registration_rejected_outbox_rebind" | "owner_registration_rejected_approval"
  | "owner_registration_rejected_task" | "owner_registration_rejected_binding_event"
  | "owner_registration_rejected_owner_row" | "owner_registration_rejected_sql_permission"
  | "owner_registration_rejected_sql_missing_column" | "owner_registration_rejected_sql_missing_table"
  | "owner_registration_rejected_sql_missing_function" | "owner_registration_rejected_sql_constraint"
  | "owner_registration_rejected_sql_name_or_syntax" | "owner_registration_rejected_sql_other"
  | "owner_registration_rejected_sql_plpgsql_exception" | "owner_registration_rejected_sql_invalid_parameter"
  | "owner_registration_rejected_sql_data_exception"
  | "owner_registration_rejected_sql_transaction_state" | "owner_registration_rejected_sql_authorization"
  | "owner_registration_rejected_sql_transaction_rollback" | "owner_registration_rejected_sql_resource_error"
  | "owner_registration_rejected_sql_object_state" | "owner_registration_rejected_sql_operator_intervention"
  | "owner_registration_rejected_sql_system_error" | "owner_registration_rejected_sql_feature_not_supported"
  | "owner_registration_rejected_sql_internal_error"

function diagnoseSourceBinding(category: SourceBindingDiagnostic): void {
  if (process.env.NODE_ENV === "test" && process.env.AGENT_REVIEWED_APPROVAL_DIAGNOSTICS === "1") {
    console.info(`reviewed_approval_binding=${category}`)
  }
}
function diagnoseSourceBindingSqlState(code: string): void {
  if (process.env.NODE_ENV === "test" && process.env.AGENT_REVIEWED_APPROVAL_DIAGNOSTICS === "1" && /^[0-9A-Z]{5}$/.test(code)) {
    console.info(`reviewed_approval_binding=owner_registration_sqlstate_${code}`)
  }
}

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
export async function hasExactReviewedFillReplayBinding(
  tx: Tx,
  input: {
    approvalId: string; reviewTurnId: string; applicationTaskId: string | null; userId: string; sessionId: string
    jobId: string | null; toolCallId: string | null; type: string; decision: "approved" | "rejected"; requestedSourceTurnId?: unknown
  },
): Promise<boolean> {
  const marked = input.approvalId.startsWith("reviewed-application-review:") || input.toolCallId?.startsWith("review_application:")
  if (!marked) return input.requestedSourceTurnId === undefined
  if (input.type !== "review_application" || !safeId(input.reviewTurnId) || !safeId(input.approvalId)) return false
  if (input.decision === "rejected") {
    if (input.requestedSourceTurnId !== undefined || !safeId(input.applicationTaskId)) return false
    const events = await tx.applicationTaskEvent.findMany({
      where: { taskId: input.applicationTaskId, type: REVIEWED_MATERIAL_SOURCE_BOUND,
        data: { path: ["approvalId"], equals: input.approvalId } },
      take: 2, select: { id: true },
    })
    return events.length === 0
  }
  if (!safeId(input.applicationTaskId) || !safeId(input.jobId)
    || (input.requestedSourceTurnId !== undefined && !safeId(input.requestedSourceTurnId))) return false
  const requestedSourceTurnId = input.requestedSourceTurnId
  return Boolean(await readReviewedMaterialSourceBindingInTransaction(tx, {
    approvalId: input.approvalId, reviewTurnId: input.reviewTurnId, applicationTaskId: input.applicationTaskId,
    userId: input.userId, sessionId: input.sessionId, jobId: input.jobId,
    ...(typeof requestedSourceTurnId === "string" ? { sourceTurnId: requestedSourceTurnId } : {}),
  }))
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
  diagnoseSourceBinding("binding_event_written")
  const handoff = buildReviewedFillHandoffOutboxData({
    userId: approval.userId,
    sessionId: approval.sessionId,
    applicationTaskId: approval.taskId,
    approvalId: approval.id,
    predecessorTurnId: approval.turnId,
  })
  if (!handoff) throw new ApprovalStoreError("approval_integrity_error", "Reviewed application handoff is incomplete")
  const outbox = await tx.agentOutbox.create({
    data: { ...handoff, payload: handoff.payload as Prisma.InputJsonValue }, select: { id: true },
  })
  diagnoseSourceBinding("handoff_outbox_written")
  if (tenantRlsEnabled()) {
    if (!isTenantContextAuthenticated(approval.userId)) {
      diagnoseSourceBinding("tenant_context_missing")
      throw new ApprovalStoreError("approval_integrity_error", "Reviewed application handoff owner is unavailable")
    }
    diagnoseSourceBinding("owner_registration_started")
    const diagnostics = process.env.NODE_ENV === "test" && process.env.AGENT_REVIEWED_APPROVAL_DIAGNOSTICS === "1"
    if (diagnostics) await tx.$executeRaw`SELECT set_config('app.reviewed_approval_diagnostics', '1', true)`
    const registered = await tx.$queryRaw<Array<{ registered: boolean; stage: string | null }>>`
      SELECT app_private.register_reviewed_fill_handoff_owner(${outbox.id}) AS registered,
        current_setting('app.reviewed_fill_handoff_registration_stage', true) AS stage
    `
    if (registered.length !== 1 || registered[0]?.registered !== true) {
      if (diagnostics) {
        const categories = new Set(["tenant_context", "active_user", "outbox_payload_read", "outbox_payload_shape",
          "identity_shape", "approval_id", "outbox_rebind", "approval", "task", "binding_event", "owner_row",
          "sql_permission", "sql_missing_column", "sql_missing_table", "sql_missing_function", "sql_constraint",
          "sql_name_or_syntax", "sql_other", "sql_plpgsql_exception", "sql_invalid_parameter", "sql_data_exception", "sql_transaction_state",
          "sql_authorization", "sql_transaction_rollback", "sql_resource_error", "sql_object_state",
          "sql_operator_intervention", "sql_system_error", "sql_feature_not_supported", "sql_internal_error"])
        const category = registered[0]?.stage
        if (typeof category === "string" && categories.has(category)) {
          diagnoseSourceBinding(`owner_registration_rejected_${category}` as SourceBindingDiagnostic)
        } else if (typeof category === "string" && /^sqlstate_[0-9A-Z]{5}$/.test(category)) {
          diagnoseSourceBindingSqlState(category.slice("sqlstate_".length))
        }
      }
      throw new ApprovalStoreError("approval_integrity_error", "Reviewed application handoff owner is unavailable")
    }
    diagnoseSourceBinding("owner_registration_accepted")
  }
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
