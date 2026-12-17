import { createHash, randomBytes, randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import { spawn, type ChildProcess } from "node:child_process"
import { createServer, type Server } from "node:http"
import { connect as connectSocket } from "node:net"
import { access, unlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { isDeepStrictEqual } from "node:util"

import { Prisma, PrismaClient } from "@prisma/client"
import { hashApprovalNonce, hashApprovalScope, isApprovalHash } from "@jobcopilot/agent-protocol"
import { platformEnvironment } from "@jobcopilot/shared/feature-flags"
import { bindReviewedApplicationSubmissionMaterial, canonicalJson, hashApplicationSubmissionMaterial, hashReviewedApplicationMaterialProof, isApplicationSubmissionManifest,
  matchesApplyTaskSubmitPayload, parseReviewedApplicationFillBrowserStartEvent, REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA, type ApplyTaskSubmitIdentity } from "@jobcopilot/shared"
import { APPLICATION_SUBMISSION_STOP_PROTOCOL_SCHEMA, applicationSubmissionStopEventId, matchesExactApplicationSubmissionStopAttempt,
  parseApplicationSubmissionStopRecord } from "@jobcopilot/shared/application-submission-stop-protocol"
import { SignJWT } from "jose"
import { NextRequest } from "next/server"
import { afterAll, beforeAll, describe, expect, it, onTestFailed, vi } from "vitest"

import { EXTENSION_TOKEN_AUDIENCE, EXTENSION_TOKEN_ISSUER, getAuthJwtSecret } from "@/lib/auth-secret"
import { protocolScope, type ApprovalScopeInput } from "@/lib/agent/approval/types"
import { runWithTenantContext } from "@/lib/db/tenant-store"
import { createReviewedFillOwnerLookupProof, createTenantContextProof, type TenantDatabaseIdentity } from "@/lib/db/tenant-context-proof"
import { acquireSourceMaterialFence } from "@/lib/agent/source-material-fence"
import type { ApplicationPackage, PipelineCtx } from "@/lib/agent/types"
import { COMPLETED_FILL_DISPATCH_TOPIC } from "@/lib/completed-fill-dispatch-intent"
import { prepareCompletedFillStopWitness } from "./application-task-full-loop.completed-fill-stop-witness"
import { requireCompletedFillStopSettlement } from "./application-task-full-loop.completed-fill-stop-settlement"

vi.mock("@/lib/safe-auth", () => ({ safeAuth: async () => null }))

const DATABASE_URL = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"
const REDIS_URL = "redis://127.0.0.1:6379/15"
const runId = randomUUID().replaceAll("-", "")
const candidateName = "A B"
const candidateEmail = `${runId.slice(0, 1)}@${runId.slice(1, 3)}.co`
const reviewedGoal = "FULL_LOOP_REVIEWED_SOURCE: produce and review a selected-job cover letter"
const reviewedLetter = "SYNTHETIC REVIEWED COVER LETTER — isolated fill only."
const reviewedDestination = "https://boards.greenhouse.io/example-reviewed/jobs/1"
const reviewedMultipartDestination = "https://boards.greenhouse.io/example-reviewed-native/jobs/1"
const reviewedCompletedFillDestination = "https://boards.greenhouse.io/example-reviewed-submit/jobs/1"
const reviewedBridgeSecret = `full-loop-reviewed-bridge-${runId}`
const reviewedBridgeSocket = join(tmpdir(), `am-${runId.slice(0, 16)}-rf.sock`)
const ids = {
  user: `full-loop-user-${runId}`,
  foreignUser: `full-loop-foreign-${runId}`,
  session: `full-loop-session-${runId}`,
  gateTurn: `full-loop-gate-turn-${runId}`,
  execution: `full-loop-execution-${runId}`,
  job: `full-loop-job-${runId}`,
  resume: `full-loop-resume-${runId}`,
}
// Earlier full-loop cases can exhaust the primary applicant's Greenhouse rate limit.
const multipartCandidate = { userId: `${ids.user}-multipart`, resumeId: `${ids.resume}-multipart`, email: `m${candidateEmail}` }
const preIntentCandidate = { userId: `${ids.user}-pre-intent`, resumeId: `${ids.resume}-pre-intent`, email: `p${candidateEmail}` }
const completedFillOrders = ["stop-first", "grant-first"] as const
type CompletedFillOrder = typeof completedFillOrders[number]
type ReviewedSourceStartBoundary = "seed" | "worker" | "job" | "session" | "message_route" | "message_post" | "source_turn" | "source_root"
type ReviewedFillWitnessBoundary = "source" | "source_proof" | "wait_issuance" | "fixture_stats" | "worker"
  | `source_${ReviewedSourceStartBoundary}`
  | "consumer" | "decision" | "deferred_ack" | "review_terminal" | "review_graph" | "fill_publish"
  | "fill_task" | "fill_turn" | "browser_binding" | "manifest" | "submit_approval" | "submit_material" | "browser_readback"
type CompletedFillOriginalBoundary = `witness_${ReviewedFillWitnessBoundary}` | "turn_wait" | "root" | "filler" | "browser_baseline"
  | "routes" | "approval_receipt" | "approval_park" | "pre_intent_before" | "terminal" | "pre_intent_after" | "entry_state"
type ReviewedSourceLabel = "positive" | "denied" | "multipart" | "pre-intent" | CompletedFillOrder
const completedFillCandidates = {
  "stop-first": { userId: `${ids.user}-stop-first`, resumeId: `${ids.resume}-stop-first`, email: `s${candidateEmail}` },
  "grant-first": { userId: `${ids.user}-grant-first`, resumeId: `${ids.resume}-grant-first`, email: `g${candidateEmail}` },
}
const webApplicationName = `full-loop-web.${runId}`
const observerApplicationName = `full-loop-observer.${runId}`
const workerApplicationName = (order: CompletedFillOrder) => `full-loop-worker.${runId}.${order}`
const webDatabaseUrl = process.env.COMPLETED_FILL_WEB_DATABASE_URL
const taggedWebUrl = `${webDatabaseUrl ?? DATABASE_URL}?application_name=${webApplicationName}`
const tenantProofKeyId = `full-loop-${runId}`
const tenantProofKeyHex = randomBytes(32).toString("hex")
const TURN_ENGINE_ERROR_CODES = [
  "final_unverified", "step_limit", "model_incomplete", "persistence_conflict", "invalid_output", "budget_exhausted",
  "no_progress", "evidence_missing", "evidence_conflict", "business_precondition_failed", "discovery_memory_overflow",
] as const
const SAFE_DIAGNOSTIC_ERROR_CODES = new Set([
  ...TURN_ENGINE_ERROR_CODES,
  "turn_execution_failed",
  "provider_unavailable",
  "reviewed_application_review_denied",
  "reviewed_source_tool_receipt_invalid",
  "model_execution_failed",
  "application_fill_state_invalid",
  "application_fill_binding_invalid",
  "application_fill_material_unavailable",
  "application_fill_fixture_model_validation_failed",
  "application_fill_tool_transcript_invalid",
  "application_fill_tool_use_id_invalid",
  "application_fill_plan_receipt_missing_ready_task",
  "application_fill_plan_receipt_invalid",
  "application_fill_wait_limit_exceeded",
  "application_fill_wait_output_missing",
  "application_fill_wait_output_invalid",
  "application_fill_wait_scope_or_status_invalid",
  "application_fill_wait_terminal_interrupted",
  "application_fill_wait_terminal_closed",
  "application_fill_child_terminal_status_invalid",
  "fill_role_invalid",
  "fill_lease_invalid",
  "lease_lost",
  "fill_scope_mismatch",
  "account_inactive",
  "application_task_inactive",
  "fill_checkpoint_invalid",
  "fill_turn_inactive",
  "fill_material_unavailable",
  "fill_rate_limited",
  "fill_preflight_unavailable",
  "fill_prestart_unavailable",
  "fill_start_conflict",
  "unattended_apply_unavailable",
  "unknown_sensitive_field",
  "required_field",
  "fill_cancelled",
  "fill_outcome_uncertain",
  "fill_wait_conflict",
  "fill_wait_persistence_unavailable",
  "fill_cancellation_conflict",
  "fill_cancellation_unavailable",
  "fill_prestart_failure_conflict",
  "fill_prestart_failure_unavailable",
  "fill_completion_conflict",
])

function diagnosticMachineErrorCode(value: unknown): string | null {
  if (value === null || value === undefined) return null
  return typeof value === "string" && SAFE_DIAGNOSTIC_ERROR_CODES.has(value) ? value : "present"
}

function safeCompletedFillFailureCategory(error: unknown): string {
  if (!(error instanceof Error)) return "unavailable"
  if (/^completed_fill_[a-z_]{1,90}$/.test(error.message)) return error.message
  if (error.message.startsWith("reviewed_pre_intent_terminal_timeout; safe checkpoint=")) {
    return "reviewed_pre_intent_terminal_timeout"
  }
  const reviewedFailure = /^reviewed_fill_failed:([a-z0-9_]{1,90})$/.exec(error.message)
  if (reviewedFailure && SAFE_DIAGNOSTIC_ERROR_CODES.has(reviewedFailure[1]!)) return reviewedFailure[1]!
  const sourceFailure = /^reviewed_source_turn_failed:\s*([a-z0-9_]{1,90})$/.exec(error.message)
  return sourceFailure && SAFE_DIAGNOSTIC_ERROR_CODES.has(sourceFailure[1]!) ? sourceFailure[1]! : "unavailable"
}

function reviewedTurnWaitFailure(error: unknown): "timeout" | "worker_exited" | "other" {
  if (!(error instanceof Error)) return "other"
  if (error.message === "reviewed_turn_terminal_timeout") return "timeout"
  if (error.message === "reviewed_turn_terminal_timeout: worker_exited") return "worker_exited"
  return "other"
}

function safeReviewedWakeupCheckpoint(value: unknown): Record<string, unknown> {
  const checkpoint = jsonRecord(value)
  const category = (value: unknown, allowed: readonly string[]) =>
    value == null ? null : typeof value === "string" && allowed.includes(value) ? value : "other"
  if (checkpoint?.snapshotAvailable !== true) return { snapshotAvailable: false,
    terminalWait: category(checkpoint?.terminalWait, ["timeout", "worker_exited", "other"]) }
  const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 100_000 ? value : null
  const turn = jsonRecord(checkpoint.turn), wait = jsonRecord(checkpoint.wait)
  const wakeup = jsonRecord(checkpoint.wakeup), dispatch = jsonRecord(checkpoint.dispatch), queue = jsonRecord(checkpoint.queue)
  const outbox = jsonRecord(wakeup?.outbox), turnDlq = jsonRecord(checkpoint.turnDlq)
  const processorOutcome = jsonRecord(queue?.processorOutcome)
  return {
    snapshotAvailable: true,
    terminalWait: category(checkpoint.terminalWait, ["timeout", "worker_exited", "other"]),
    turn: turn ? { status: category(turn.status, ["queued", "in_progress", "waiting_for_dependency", "waiting_for_approval",
      "waiting_for_user", "interrupted", "cancelled", "failed", "completed"]), revision: count(turn.revision),
      leaseVersion: count(turn.leaseVersion), leased: typeof turn.leased === "boolean" ? turn.leased : null,
      leaseLive: typeof turn.leaseLive === "boolean" ? turn.leaseLive : null } : null,
    wait: wait ? { status: category(wait.status, ["started", "completed", "failed", "cancelled", "interrupted"]),
      decision: category(wait.decision, ["approved", "rejected"]) } : null,
    wakeup: wakeup ? { eventCount: count(wakeup.eventCount), nextRevision: count(wakeup.nextRevision),
      eventAvailability: category(wakeup.eventAvailability, ["false", "redacted", "missing", "other"]),
      outboxAvailability: category(wakeup.outboxAvailability, ["false", "redacted", "missing", "other"]),
      outbox: outbox ? { attemptCount: count(outbox.attemptCount), published: typeof outbox.published === "boolean" ? outbox.published : null,
        lastError: category(outbox.lastError, ["schema_invalid_payload", "outbox_scope_mismatch", "event_lineage_mismatch",
          "item_lineage_mismatch", "tool_lineage_mismatch", "turn_revision_conflict", "wait_scope_mismatch",
          "processing_error", "turn_dispatch_lineage_mismatch", "queue_add_failed"]) } : null } : null,
    dispatch: dispatch ? { attemptCount: count(dispatch.attemptCount), published: typeof dispatch.published === "boolean" ? dispatch.published : null,
      lastError: category(dispatch.lastError, ["schema_invalid_payload", "outbox_scope_mismatch", "event_lineage_mismatch",
        "item_lineage_mismatch", "tool_lineage_mismatch", "turn_revision_conflict", "wait_scope_mismatch",
        "processing_error", "turn_dispatch_lineage_mismatch", "queue_add_failed"]) } : null,
    turnDlq: turnDlq ? { state: category(turnDlq.state, ["missing", "ambiguous", "invalid", "exact"]),
      reasonCode: category(turnDlq.reasonCode, ["schema_invalid_payload", "max_retries_exhausted"]),
      errorCode: category(turnDlq.errorCode, ["invalid_payload", "turn_execution_error", "cognitive_agenda_resume_fence_invalid",
        "lease_not_available", "lease_lost"]), attemptsMade: count(turnDlq.attemptsMade) } : null,
    queue: queue ? { paused: typeof queue.paused === "boolean" ? queue.paused : null, generation: count(queue.generation),
      exactJob: typeof queue.exactJob === "boolean" ? queue.exactJob : null,
      state: category(queue.state, [...ALL_QUEUE_STATES, "identity_mismatch", "missing"]),
      failureCategory: category(queue.failureCategory, ["approved_fill_terminal_completion_missing", "lease_not_available",
        "postgres_lease_timestamp_type", "postgres_parameter_type", "other"]),
      attemptsStarted: count(queue.attemptsStarted), attemptsMade: count(queue.attemptsMade),
      processorOutcome: processorOutcome ? {
        state: category(processorOutcome.state, ["missing", "invalid", "exact"]),
        status: category(processorOutcome.status, ["queued", "waiting_for_dependency", "waiting_for_approval", "waiting_for_user",
          "interrupted", "failed", "completed", "skipped", "requeued", "dead_lettered"]),
        reasonCode: category(processorOutcome.reasonCode, ["lease_not_available", "lease_lost", "session_pause_requested",
          "question_steering_refresh_committed", "schema_invalid_payload", "max_retries_exhausted"]),
        reason: category(processorOutcome.reason, ["status_missing", "reason_unrecognized", "status_unrecognized", "job_identity_unproved"]),
      } : null } : null,
  }
}

type ReviewedSourceModelOutcome = "missing" | "started_only" | "completed" | "failed" | "ambiguous"
type ReviewedSourceToolReceipt = "missing" | "invalid" | "plan" | "wait" | "other"
type ReviewedSourceToolResult = "missing" | "duplicate" | "malformed" | "ambiguous" | "error" | "plan_receipt" | "other"
type ReviewedSourceToolCallStatus = "missing" | "invalid" | "completed" | "failed"
const REVIEWED_SOURCE_WAIT_FAILURE_CODES = ["wait_invalid", "wait_scope_error", "wait_conflict", "wait_not_found",
  "coordination_wait_unavailable", "durable_wait_receipt_invalid", "schema_error", "tool_execution_failed"] as const
type ReviewedSourceWaitFailureCategory = typeof REVIEWED_SOURCE_WAIT_FAILURE_CODES[number] | "none" | "missing" | "other"

function safeReviewedSourceWaitFailureCategory(toolReceipt: unknown, toolResult: unknown, errorCode: unknown): ReviewedSourceWaitFailureCategory {
  if (toolReceipt !== "wait" || toolResult !== "error") return "none"
  if (errorCode === "missing" || errorCode === "other") return errorCode
  if (errorCode === null || errorCode === undefined) return "missing"
  return typeof errorCode === "string" && (REVIEWED_SOURCE_WAIT_FAILURE_CODES as readonly string[]).includes(errorCode)
    ? errorCode as ReviewedSourceWaitFailureCategory : "other"
}

function reviewedSourceTurnFailureProjection(input: {
  waitError: unknown
  terminalTurn?: boolean
  checkpoint: Record<string, unknown>
  turn: { status?: unknown; error?: unknown; rootTaskId?: unknown } | null
  root: { status?: unknown; failureReason?: unknown } | null
  step: { id?: unknown; status?: unknown; errorCode?: unknown } | null
  modelStarted: boolean
  modelOutcome?: ReviewedSourceModelOutcome
  modelFailureErrorCode?: string | null
  lastToolReceipt?: ReviewedSourceToolReceipt
  lastToolCallStatus?: ReviewedSourceToolCallStatus
  lastToolResult?: ReviewedSourceToolResult
  lastToolResultErrorCode?: string | null
  lastWaitFailureCategory?: unknown
}) {
  const statuses = ["queued", "in_progress", "waiting_for_dependency", "waiting_for_approval", "waiting_for_user",
    "interrupted", "cancelled", "failed", "completed"]
  const stepStatuses = ["queued", "streaming", "running", "waiting_for_tool", "waiting_for_approval", "waiting_for_user",
    "completed", "failed", "interrupted", "cancelled"]
  const rootStatuses = ["queued", "running", "retrying", "waiting", "waiting_for_user", "completed", "failed",
    "interrupted", "cancelled", "closed"]
  return {
    waitFailure: reviewedTurnWaitFailure(input.waitError),
    terminalTurn: input.terminalTurn === true,
    checkpoint: safeReviewedWakeupCheckpoint({ ...input.checkpoint, terminalWait: reviewedTurnWaitFailure(input.waitError) }),
    turnStatus: input.turn ? multipartDiagnosticState(input.turn.status, statuses) : "missing",
    turnErrorCode: diagnosticMachineErrorCode(input.turn?.error) ?? "none",
    rootStatus: input.root ? multipartDiagnosticState(input.root.status, rootStatuses) : "missing",
    rootFailureReasonCode: diagnosticMachineErrorCode(input.root?.failureReason) ?? "none",
    lastStep: input.step ? multipartDiagnosticState(input.step.status, stepStatuses) : "missing",
    stepErrorCode: diagnosticMachineErrorCode(input.step?.errorCode) ?? "none",
    modelStarted: input.modelStarted,
    modelOutcome: input.modelOutcome ?? (input.modelStarted ? "started_only" : "missing"),
    modelFailureErrorCode: input.modelFailureErrorCode ?? "none",
    lastToolReceipt: input.lastToolReceipt ?? "missing",
    lastToolCallStatus: input.lastToolCallStatus ?? "missing",
    lastToolResult: input.lastToolResult ?? "missing",
    lastToolResultErrorCode: input.lastToolResultErrorCode === "none" ? "none"
      : diagnosticMachineErrorCode(input.lastToolResultErrorCode) ?? "none",
    lastWaitFailureCategory: safeReviewedSourceWaitFailureCategory(input.lastToolReceipt, input.lastToolResult, input.lastWaitFailureCategory),
  }
}

async function readReviewedSourceModelOutcome(input: { sessionId: string; turnId: string; rootTaskId: string; stepId: string }): Promise<{
  state: ReviewedSourceModelOutcome; started: boolean; failureErrorCode: string | null; failureSequence: bigint | null
}> {
  const events = await testDb.agentEvent.findMany({ where: { sessionId: input.sessionId, turnId: input.turnId, taskId: input.rootTaskId,
    correlationId: input.stepId, itemId: null, type: { in: ["model.started", "model.completed", "model.failed"] }, actor: "orchestrator" },
    select: { type: true, payload: true, sequence: true }, take: 4 })
  const started = events.filter(event => event.type === "model.started").length
  const completed = events.filter(event => event.type === "model.completed").length
  const failed = events.filter(event => event.type === "model.failed")
  const duplicateType = new Set(events.map(event => event.type)).size !== events.length
  const state: ReviewedSourceModelOutcome = events.length === 0 ? "missing"
    : events.length > 3 || duplicateType || started !== 1 || completed + failed.length > 1 ? "ambiguous"
      : completed === 1 ? "completed" : failed.length === 1 ? "failed" : "started_only"
  const failedPayload = failed[0]?.payload
  const rawFailureCode = failedPayload && typeof failedPayload === "object" && !Array.isArray(failedPayload) && "errorCode" in failedPayload
    ? failedPayload.errorCode : null
  return { state, started: started > 0, failureErrorCode: failed.length === 1 ? diagnosticMachineErrorCode(rawFailureCode) : null,
    failureSequence: failed.length === 1 ? failed[0]!.sequence : null }
}

async function readLastReviewedSourceToolReceipt(input: { sessionId: string; turnId: string; rootTaskId: string; beforeSequence: bigint | null }): Promise<{
  receipt: ReviewedSourceToolReceipt; callStatus: ReviewedSourceToolCallStatus; result: ReviewedSourceToolResult; resultErrorCode: string | null
  waitFailureCategory?: ReviewedSourceWaitFailureCategory
}> {
  if (input.beforeSequence === null) return { receipt: "invalid", callStatus: "invalid", result: "missing", resultErrorCode: null }
  const events = await testDb.agentEvent.findMany({ where: { sessionId: input.sessionId, turnId: input.turnId, taskId: input.rootTaskId,
    type: { in: ["tool_call.completed", "tool_call.failed"] }, actor: "orchestrator", sequence: { lt: input.beforeSequence } },
    orderBy: { sequence: "desc" }, select: { type: true, sequence: true, correlationId: true, itemId: true, idempotencyKey: true, payload: true }, take: 2 })
  const event = events[0]
  if (!event) return { receipt: "missing", callStatus: "missing", result: "missing", resultErrorCode: null }
  if (events[1]?.sequence === event.sequence) return { receipt: "invalid", callStatus: "invalid", result: "ambiguous", resultErrorCode: null }
  const callStatus: ReviewedSourceToolCallStatus = event.type === "tool_call.completed" ? "completed"
    : event.type === "tool_call.failed" ? "failed" : "invalid"
  const payload = jsonRecord(event.payload)
  if (callStatus === "invalid" || typeof event.correlationId !== "string" || !event.itemId
    || event.idempotencyKey !== `turn:${input.turnId}:event:tool-finished:${event.correlationId}`
    || payload?.toolCallId !== event.correlationId || payload.taskId !== input.rootTaskId || payload.status !== callStatus) {
    return { receipt: "invalid", callStatus: "invalid", result: "missing", resultErrorCode: null }
  }
  const toolName: ReviewedSourceToolReceipt = payload.toolName === "agent.plan" ? "plan" : payload.toolName === "agent.wait" ? "wait" : "other"
  const callItem = await testDb.agentItem.findFirst({ where: { id: event.itemId, sessionId: input.sessionId, turnId: input.turnId,
    taskId: input.rootTaskId, type: "tool_call" }, select: { stepId: true, status: true, content: true } })
  const callContent = jsonRecord(callItem?.content)
  if (!callItem || !callItem.stepId || callItem.status !== "completed" || callContent?.toolCallId !== event.correlationId
    || callContent.toolName !== payload.toolName || callContent.status !== callStatus || callContent.errorCode !== payload.errorCode) {
    return { receipt: toolName, callStatus, result: "malformed", resultErrorCode: null }
  }
  const resultRows = await testDb.agentItem.findMany({ where: { sessionId: input.sessionId, turnId: input.turnId, taskId: input.rootTaskId,
    stepId: callItem.stepId, type: "tool_result" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { status: true, content: true }, take: 17 })
  if (resultRows.length === 17) return { receipt: toolName, callStatus, result: "ambiguous", resultErrorCode: null }
  const matchingResults = resultRows.filter(row => jsonRecord(row.content)?.toolCallId === event.correlationId)
  if (matchingResults.length > 1) return { receipt: toolName, callStatus, result: "duplicate", resultErrorCode: null }
  const resultItem = matchingResults[0]
  const result = jsonRecord(resultItem?.content)
  if (!resultItem || !result) return { receipt: toolName, callStatus, result: "missing", resultErrorCode: null }
  if (resultItem.status !== "completed" || Object.keys(result).length !== 3 || !["toolCallId", "output", "errorCode"].every(key => Object.hasOwn(result, key))) {
    return { receipt: toolName, callStatus, result: "malformed", resultErrorCode: "none" }
  }
  const resultErrorCode = diagnosticMachineErrorCode(result.errorCode) ?? "none"
  if (result.errorCode !== null) return { receipt: toolName, callStatus, result: "error", resultErrorCode,
    ...(toolName === "wait" ? { waitFailureCategory: safeReviewedSourceWaitFailureCategory(toolName, "error", result.errorCode) } : {}) }
  if (toolName === "plan") {
    const output = jsonRecord(result.output)
    const validPlan = output && Object.keys(output).length === 4 && ["status", "revision", "nodes", "readyTaskIds"].every(key => Object.hasOwn(output, key))
      && (output.status === "accepted" || output.status === "duplicate") && typeof output.revision === "number" && output.revision >= 1
      && Array.isArray(output.nodes) && Array.isArray(output.readyTaskIds)
    return { receipt: toolName, callStatus, result: validPlan ? "plan_receipt" : "other", resultErrorCode }
  }
  return { receipt: toolName, callStatus, result: "other", resultErrorCode }
}

async function emitReviewedSourceTurnFailure(userId: string, sessionId: string, turnId: string, waitError: unknown,
  terminalTurn = false): Promise<void> {
  try {
    const checkpoint = await reviewedWakeupCheckpoint(userId, sessionId, turnId, `source-turn-diagnostic:${turnId}`)
    const turn = await testDb.agentTurn.findFirst({ where: { userId, sessionId, id: turnId },
      select: { rootTaskId: true, status: true, error: true } })
    const rootTaskId = turn?.rootTaskId
    const [roots, steps] = await Promise.all([
      rootTaskId ? testDb.subAgentTask.findMany({ where: { id: rootTaskId, rootTaskId, parentTaskId: null, sessionId, turnId,
        role: "orchestrator", taskType: "root", turn: { is: { id: turnId, sessionId, userId } } }, take: 2,
        select: { status: true, failureReason: true } }) : Promise.resolve([]),
      rootTaskId ? testDb.agentStep.findMany({ where: { sessionId, turnId, taskId: rootTaskId }, orderBy: { ordinal: "desc" }, take: 1,
        select: { id: true, status: true, errorCode: true } }) : Promise.resolve([]),
    ])
    const root = roots.length === 1 ? roots[0]! : null
    const step = steps[0] ?? null
    const model = root && step ? await readReviewedSourceModelOutcome({ sessionId, turnId, rootTaskId: rootTaskId!, stepId: step.id })
      : { state: "missing" as const, started: false, failureErrorCode: null, failureSequence: null }
    const tool = root ? await readLastReviewedSourceToolReceipt({ sessionId, turnId, rootTaskId: rootTaskId!,
      beforeSequence: model.failureSequence }) : { receipt: "missing" as const, callStatus: "missing" as const, result: "missing" as const, resultErrorCode: null }
    const projection = reviewedSourceTurnFailureProjection({ waitError, terminalTurn, checkpoint, turn, root, step,
      modelStarted: model.started, modelOutcome: model.state, modelFailureErrorCode: model.failureErrorCode,
      lastToolReceipt: tool.receipt, lastToolCallStatus: tool.callStatus, lastToolResult: tool.result,
      lastToolResultErrorCode: tool.resultErrorCode, lastWaitFailureCategory: tool.waitFailureCategory })
    process.stderr.write(`REVIEWED_SOURCE_TURN_BOUNDARY ${JSON.stringify(projection)}\n`)
  } catch { process.stderr.write("REVIEWED_SOURCE_TURN_BOUNDARY unavailable\n") }
}

function reviewedPreIntentCheckpointEvidence(error: unknown): string | null {
  const prefix = "reviewed_pre_intent_terminal_timeout; safe checkpoint="
  if (!(error instanceof Error) || !error.message.startsWith(prefix)) return null
  try { return JSON.stringify(safeReviewedWakeupCheckpoint(JSON.parse(error.message.slice(prefix.length)))) }
  catch { return JSON.stringify({ snapshotAvailable: false }) }
}

describe("completed Fill integration failure categories", () => {
  it("keeps the fixed reviewed-source tool receipt failure category", () => {
    expect(diagnosticMachineErrorCode("reviewed_source_tool_receipt_invalid")).toBe("reviewed_source_tool_receipt_invalid")
  })

  it("retains only allowlisted machine failures", () => {
    expect(safeCompletedFillFailureCategory(new Error("reviewed_fill_failed:application_fill_state_invalid")))
      .toBe("application_fill_state_invalid")
    expect(safeCompletedFillFailureCategory(new Error("reviewed_source_turn_failed: persistence_conflict")))
      .toBe("persistence_conflict")
    expect(safeCompletedFillFailureCategory(new Error("reviewed_pre_intent_terminal_timeout; safe checkpoint={}")))
      .toBe("reviewed_pre_intent_terminal_timeout")
    expect(safeCompletedFillFailureCategory(new Error("reviewed_fill_failed:private database details"))).toBe("unavailable")
    expect(safeCompletedFillFailureCategory(new Error("reviewed_source_turn_failed: private database details"))).toBe("unavailable")
    expect(safeCompletedFillFailureCategory(new Error("reviewed_fill_failed:unknown"))).toBe("unavailable")
  })

  it("classifies only the two exact reviewed Turn terminal wait failures", () => {
    expect(reviewedTurnWaitFailure(new Error("reviewed_turn_terminal_timeout"))).toBe("timeout")
    expect(reviewedTurnWaitFailure(new Error("reviewed_turn_terminal_timeout: worker_exited"))).toBe("worker_exited")
    expect(reviewedTurnWaitFailure(new Error("reviewed_turn_terminal_timeout; private detail"))).toBe("other")
  })

  it("marks an already-terminal source Turn separately from wait failures", () => {
    const projection = reviewedSourceTurnFailureProjection({
      waitError: new Error("unrelated private error"), terminalTurn: true, checkpoint: { snapshotAvailable: false },
      turn: { status: "failed", error: "private error", rootTaskId: "private-root" },
      root: { status: "failed", failureReason: "private reason" },
      step: { status: "failed", errorCode: "persistence_conflict", id: "private-step" }, modelStarted: false,
      modelOutcome: "missing", lastToolReceipt: "missing",
    })
    expect(projection).toMatchObject({ terminalTurn: true, turnStatus: "failed", turnErrorCode: "present",
      rootStatus: "failed", rootFailureReasonCode: "present", lastStep: "failed", stepErrorCode: "persistence_conflict",
      modelStarted: false, modelOutcome: "missing", modelFailureErrorCode: "none", lastToolReceipt: "missing",
      checkpoint: { snapshotAvailable: false } })
    expect(JSON.stringify(projection)).not.toMatch(/private error|private-root|private reason|private-step/)
  })

  it("projects only the closed source tool-result category and error code", () => {
    const projection = reviewedSourceTurnFailureProjection({
      waitError: new Error("private wait detail"), checkpoint: { snapshotAvailable: false }, turn: null, root: null, step: null,
      modelStarted: true, modelOutcome: "failed", lastToolReceipt: "plan", lastToolResult: "error",
      lastToolResultErrorCode: "private result detail",
    })
    expect(projection).toMatchObject({ lastToolReceipt: "plan", lastToolCallStatus: "missing", lastToolResult: "error", lastToolResultErrorCode: "present" })
    expect(JSON.stringify(projection)).not.toContain("private result detail")
  })

  it("projects a closed Wait failure category without exposing its raw error code", () => {
    for (const code of REVIEWED_SOURCE_WAIT_FAILURE_CODES) {
      expect(safeReviewedSourceWaitFailureCategory("wait", "error", code)).toBe(code)
    }
    expect(safeReviewedSourceWaitFailureCategory("wait", "error", null)).toBe("missing")
    expect(safeReviewedSourceWaitFailureCategory("wait", "error", "private_wait_failure_detail")).toBe("other")
    expect(safeReviewedSourceWaitFailureCategory("plan", "error", "wait_conflict")).toBe("none")
    expect(safeReviewedSourceWaitFailureCategory("wait", "plan_receipt", "wait_conflict")).toBe("none")

    const projection = reviewedSourceTurnFailureProjection({
      waitError: new Error("private wait detail"), checkpoint: { snapshotAvailable: false }, turn: null, root: null, step: null,
      modelStarted: true, modelOutcome: "failed", lastToolReceipt: "wait", lastToolCallStatus: "completed",
      lastToolResult: "error", lastToolResultErrorCode: "wait_conflict", lastWaitFailureCategory: "wait_conflict",
    })
    expect(projection).toMatchObject({ lastToolResult: "error", lastToolResultErrorCode: "present", lastWaitFailureCategory: "wait_conflict" })
    expect(JSON.stringify(projection)).not.toContain("private wait detail")
    const unknownProjection = reviewedSourceTurnFailureProjection({
      waitError: new Error("private wait detail"), checkpoint: { snapshotAvailable: false }, turn: null, root: null, step: null,
      modelStarted: true, modelOutcome: "failed", lastToolReceipt: "wait", lastToolResult: "error",
      lastWaitFailureCategory: "private_wait_failure_detail",
    })
    expect(unknownProjection.lastWaitFailureCategory).toBe("other")
    expect(JSON.stringify(unknownProjection)).not.toContain("private_wait_failure_detail")
  })

  it("preserves a closed no-error result category", () => {
    const projection = reviewedSourceTurnFailureProjection({
      waitError: new Error("private wait detail"), checkpoint: { snapshotAvailable: false }, turn: null, root: null, step: null,
      modelStarted: true, modelOutcome: "failed", lastToolReceipt: "plan", lastToolCallStatus: "completed",
      lastToolResult: "plan_receipt", lastToolResultErrorCode: "none",
    })
    expect(projection).toMatchObject({ lastToolCallStatus: "completed", lastToolResult: "plan_receipt", lastToolResultErrorCode: "none" })
  })

  it("keeps exact source-turn recovery evidence closed and redacts identities and raw errors", () => {
    const projection = reviewedSourceTurnFailureProjection({
      waitError: new Error("reviewed_turn_terminal_timeout: worker_exited"),
      checkpoint: { snapshotAvailable: true, turn: { status: "queued", revision: 3, leaseVersion: 4, leased: false, leaseLive: false },
        wait: null, wakeup: { eventCount: 0, eventAvailability: "missing", outboxAvailability: "missing", outbox: null },
        dispatch: { attemptCount: 1, published: true, lastError: null },
        queue: { paused: false, generation: 1, exactJob: true, state: "active", failureCategory: null, attemptsStarted: 1, attemptsMade: 0 } },
      turn: { status: "queued", error: "private turn error", rootTaskId: "private-turn" },
      root: { status: "running", failureReason: "private root reason" },
      step: { status: "interrupted", errorCode: "provider_unavailable", id: "private-step" },
      modelStarted: true, modelOutcome: "failed", modelFailureErrorCode: "provider_unavailable", lastToolReceipt: "wait",
    })
    expect(projection).toMatchObject({ waitFailure: "worker_exited", turnStatus: "queued", turnErrorCode: "present",
      rootStatus: "running", rootFailureReasonCode: "present", lastStep: "interrupted", stepErrorCode: "provider_unavailable",
      modelStarted: true, modelOutcome: "failed", modelFailureErrorCode: "provider_unavailable", lastToolReceipt: "wait",
      checkpoint: { queue: { exactJob: true, state: "active", attemptsStarted: 1 } } })
    const serialized = JSON.stringify(projection)
    for (const privateValue of ["private-turn", "private-step", "private turn error", "private root reason"]) {
      expect(serialized).not.toContain(privateValue)
    }
  })

  it("retains only one exact multipart capture status", () => {
    expect(safeMultipartCaptureStatus(["REVIEWED_MULTIPART_CAPTURE bound"])).toBe("bound")
    expect(safeMultipartCaptureStatus(["REVIEWED_MULTIPART_CAPTURE attachment_mismatch"])).toBe("attachment_mismatch")
    expect(safeMultipartCaptureStatus(["REVIEWED_MULTIPART_CAPTURE attachment_mismatch extra"])).toBe("other")
    expect(safeMultipartCaptureStatus(["REVIEWED_MULTIPART_CAPTURE bound", "REVIEWED_MULTIPART_CAPTURE bound"])).toBe("ambiguous")
  })

  it("keeps only closed checkpoint categories and bounded counters", () => {
    const projection = safeReviewedWakeupCheckpoint({ snapshotAvailable: true,
      turn: { status: "completed", revision: 5, leaseVersion: 3, leased: false, leaseLive: false, leaseOwnerId: "discarded-detail" },
      wait: { status: "completed", decision: "approved", content: "discarded-detail" },
      wakeup: { eventCount: 1, nextRevision: 6, eventAvailability: "redacted", outboxAvailability: "missing",
        outbox: { attemptCount: 2, published: false, lastError: "processing_error", payload: "discarded-detail" } },
      dispatch: { attemptCount: 0, published: false, lastError: "queue_add_failed", payload: "discarded-detail" },
      turnDlq: { state: "exact", reasonCode: "max_retries_exhausted", errorCode: "turn_execution_error", attemptsMade: 5,
        payload: "discarded-detail" },
      queue: { paused: false, generation: 0, exactJob: true, state: "failed", failureCategory: "lease_not_available",
        attemptsStarted: 1, attemptsMade: 1, jobId: "discarded-detail",
        processorOutcome: { state: "exact", status: "dead_lettered", reasonCode: "max_retries_exhausted", private: "discarded-detail" } } })
    expect(projection).toMatchObject({ snapshotAvailable: true, turn: { status: "completed", revision: 5, leaseVersion: 3,
      leased: false, leaseLive: false }, wait: { status: "completed", decision: "approved" },
      wakeup: { eventCount: 1, nextRevision: 6, eventAvailability: "redacted", outboxAvailability: "missing",
        outbox: { attemptCount: 2, published: false, lastError: "processing_error" } },
      dispatch: { attemptCount: 0, published: false, lastError: "queue_add_failed" },
      turnDlq: { state: "exact", reasonCode: "max_retries_exhausted", errorCode: "turn_execution_error", attemptsMade: 5 },
      queue: { paused: false, generation: 0, exactJob: true, state: "failed", failureCategory: "lease_not_available",
        attemptsStarted: 1, attemptsMade: 1,
        processorOutcome: { state: "exact", status: "dead_lettered", reasonCode: "max_retries_exhausted", reason: null } } })
    expect(JSON.stringify(projection)).not.toContain("discarded-detail")
    expect(safeReviewedWakeupCheckpoint({ snapshotAvailable: true, terminalWait: "worker_exited", turn: { status: "private", revision: -1 } }))
      .toMatchObject({ snapshotAvailable: true, terminalWait: "worker_exited", turn: { status: "other", revision: null } })
  })
})

function isPgPermissionDenied(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const value = error as { code?: unknown; meta?: unknown }
  const meta = value.meta && typeof value.meta === "object" ? value.meta as { code?: unknown } : null
  return value.code === "42501" || (value.code === "P2010" && meta?.code === "42501")
}

const SAFE_MODEL_FAILURE_CODES = new Set([
  "application_fill_fixture_model_validation_failed", "application_fill_tool_transcript_invalid", "application_fill_tool_use_id_invalid",
  "application_fill_plan_receipt_missing_ready_task", "application_fill_plan_receipt_invalid", "application_fill_wait_limit_exceeded",
  "application_fill_wait_output_missing", "application_fill_wait_output_invalid", "application_fill_wait_scope_or_status_invalid",
  "application_fill_wait_terminal_interrupted", "application_fill_wait_terminal_closed", "application_fill_child_terminal_status_invalid",
  "model_execution_failed", "final_unverified", "step_limit", "model_incomplete", "persistence_conflict", "invalid_output",
  "budget_exhausted", "no_progress", "evidence_missing", "evidence_conflict", "business_precondition_failed", "discovery_memory_overflow",
])
const SAFE_SUBMIT_OUTBOX_ERROR_CATEGORIES = [
  "queue_delivery_or_ack_failed",
  "terminal:invalid_intent_payload",
  "terminal:outbox_identity_mismatch",
  "terminal:outbox_identity_changed",
  "terminal:queue_job_identity_mismatch",
  "terminal:application_task_scope_mismatch",
  "terminal:worker_task_id_mismatch",
  "terminal:application_job_state_mismatch",
  "terminal:attempt_already_claimed_or_terminal",
  "terminal:application_account_inactive",
  "terminal:approval_scope_mismatch",
  "terminal:submission_queued_event_mismatch",
  "terminal:submission_scope_mismatch",
  "terminal:submission_attempt_fenced",
  "terminal:attempt_superseded",
  "terminal:terminal_submit_reconciled",
] as const
const SAFE_SUBMIT_OUTBOX_ERROR_CATEGORY_SET: ReadonlySet<string> = new Set(SAFE_SUBMIT_OUTBOX_ERROR_CATEGORIES)
type SafeSubmitOutboxErrorCategory = typeof SAFE_SUBMIT_OUTBOX_ERROR_CATEGORIES[number]

function diagnosticSubmitOutboxErrorCategory(value: unknown): "none" | "other" | SafeSubmitOutboxErrorCategory {
  if (value === null || value === undefined) return "none"
  return typeof value === "string" && SAFE_SUBMIT_OUTBOX_ERROR_CATEGORY_SET.has(value)
    ? value as SafeSubmitOutboxErrorCategory
    : "other"
}

const SAFE_SUBMISSION_ATTEMPT_ERROR_CODES = [
  "approval_not_found",
  "approval_scope_mismatch",
  "approval_integrity_error",
  "approval_expired",
  "approval_not_approved",
  "approval_already_consumed",
  "approval_nonce_mismatch",
  "approval_revision_mismatch",
  "approval_reservation_conflict",
  "browser_412",
  "browser_manual",
  "browser_failed",
  "idempotency_conflict",
  "idempotency_replay",
  "invalid_state",
  "not_found",
  "submission_attempt_fenced",
  "submission_scope_mismatch",
  "invalid_input",
  "target_not_found",
  "submission_in_flight",
  "stale_artifact",
  "submission_guard_denied",
  "provider_invalid_response",
  "provider_error",
] as const
const SAFE_SUBMISSION_ATTEMPT_ERROR_CODE_SET: ReadonlySet<string> = new Set(SAFE_SUBMISSION_ATTEMPT_ERROR_CODES)
type SafeSubmissionAttemptErrorCode = typeof SAFE_SUBMISSION_ATTEMPT_ERROR_CODES[number]

function diagnosticSubmissionAttemptErrorCode(value: unknown): null | "other" | SafeSubmissionAttemptErrorCode {
  if (value === null || value === undefined) return null
  return typeof value === "string" && SAFE_SUBMISSION_ATTEMPT_ERROR_CODE_SET.has(value)
    ? value as SafeSubmissionAttemptErrorCode
    : "other"
}

function serviceUrl(value: string | undefined, kind: "postgres" | "redis"): string | null {
  const required = process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true"
  if (!value) {
    if (required) throw new Error(`ApplicationTask full-loop integration requires its disposable ${kind} URL`)
    return null
  }
  const url = new URL(value)
  const valid = kind === "postgres"
    ? process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE === "true" && value === DATABASE_URL
      && url.protocol === "postgresql:" && url.hostname === "127.0.0.1" && url.port === "5432"
      && url.username === "postgres" && url.password === "postgres" && url.pathname === "/applymate_agent_brain_ci"
      && !url.search && !url.hash
    : process.env.RUN_AGENT_TURN_REDIS_INTEGRATION === "1" && process.env.AGENT_TURN_REDIS_TEST_DISPOSABLE === "true"
      && value === REDIS_URL && process.env.REDIS_URL === value && url.protocol === "redis:"
      && url.hostname === "127.0.0.1" && url.port === "6379" && url.pathname === "/15"
      && !url.username && !url.password && !url.search && !url.hash
  if (!valid) throw new Error(`ApplicationTask full-loop integration rejects non-dedicated ${kind}`)
  return value
}

const databaseUrl = serviceUrl(process.env.AGENT_RUNTIME_PG_TEST_URL, "postgres")
const redisUrl = serviceUrl(process.env.AGENT_TURN_REDIS_TEST_URL, "redis")
const enabled = databaseUrl !== null && redisUrl !== null
const describeWithServices = enabled ? describe : describe.skip

const MULTIPART_RUNTIME_OBSERVATION_PREFIX = "REVIEWED_MULTIPART_RUNTIME_OBSERVATION "
const MULTIPART_RUNTIME_OBSERVATION_LIMIT = 5
const REVIEW_ISSUANCE_DIAGNOSTIC_PREFIX = "reviewed_application_review_issuance_"
const REVIEW_ISSUANCE_DIAGNOSTIC_STAGES = new Set([
  "preflight", "begin", "tenant_context", "source_fence", "session_lock", "session_admission", "turn_lock", "root_lock",
  "prior_approval", "rejected_task", "rejected_replay", "artifact_context", "application_task", "selected_artifact",
  "approval_hashes", "stored_approval", "approval_replay", "binding_conflict", "approval_issue", "approval_receipt",
  "binding_write", "commit",
])
const REVIEW_REPLAY_DIAGNOSTIC_PREFIX = "reviewed_application_review_replay_denied="
const REVIEW_REPLAY_DIAGNOSTIC_STAGES = new Set(["receipt", "status", "dates", "binding", "scope", "events", "wait"])

type Child = ChildProcess & {
  readonly lines: string[]
  readonly errors: string[]
  readonly runtimeObservationLines: string[]
  readonly completedFillMarkers: CompletedFillMarkers
}

function captureMultipartRuntimeObservationLine(target: string[], line: string): void {
  if (target.length < MULTIPART_RUNTIME_OBSERVATION_LIMIT
    && line.startsWith(MULTIPART_RUNTIME_OBSERVATION_PREFIX)) target.push(line)
}
function reviewIssuanceFailureStage(lines: readonly string[], markerOffset: number): string {
  const marker = lines.filter(line => line.startsWith(REVIEW_ISSUANCE_DIAGNOSTIC_PREFIX)).slice(markerOffset).at(-1)
  const stage = marker?.match(/^reviewed_application_review_issuance_(?:denied|exception)=([a-z_]+)$/)?.[1]
  return stage && REVIEW_ISSUANCE_DIAGNOSTIC_STAGES.has(stage) ? stage : "unavailable"
}
function reviewReplayFailureStage(lines: readonly string[], markerOffset: number): string {
  const marker = lines.filter(line => line.startsWith(REVIEW_REPLAY_DIAGNOSTIC_PREFIX)).slice(markerOffset).at(-1)
  const stage = marker?.slice(REVIEW_REPLAY_DIAGNOSTIC_PREFIX.length)
  return stage && REVIEW_REPLAY_DIAGNOSTIC_STAGES.has(stage) ? stage : "unavailable"
}
type FixtureStats = {
  submitCount: number
  reviewedGetCount: number
  reviewedMaterialExactCount: number
  reviewedSubmitCount: number
  reviewedBrowserWritesSealed: boolean
  deniedBrowserWriteCount: number
  reviewedReceiverRequestCount: number
  reviewedReceiverAcceptedCount: number
  reviewedReceiverReceiptCount: number
  blocked: string[]
  requests: string[]
  browserTrace: string[]
  browserProgress: Array<{ event: string; elapsedMs: number; length?: number }>
}
type ApplicationFillExecutorTrace = {
  attemptCount: number | null
  executorInvocationOrdinal: number
  elapsedMs: number
  returned: boolean
  threw: boolean
  statusCompleted: boolean
  statusWaiting: boolean
  statusWaitingForUser: boolean
  statusFailed: boolean
  failureReasonLeaseLost: boolean
  leaseSignalAbortedAtStart: boolean
  leaseSignalAbortedAtEnd: boolean
}
type ApplicationFillCompletionStaleGate = "lease_input_invalid" | "session_scope" | "turn_row_unavailable" | "turn_status_queued" | "turn_status_interrupted" | "turn_status_terminal" | "turn_status_other" | "child_lease_fence" | "application_task_scope"
type ApplicationFillStageTrace = { entryValidation: boolean; waitPersistence: boolean; completion: boolean; accepted: boolean; rejected: boolean; waiting: boolean; completed: boolean; stale: boolean; conflict: boolean; failed: boolean; cancelled: boolean; unavailable: boolean; leaseLost: boolean; signalAborted: boolean; staleGate?: ApplicationFillCompletionStaleGate }
type ApplicationTaskRow = {
  id: string; userId: string; jobId: string; sessionId: string | null; fillTurnId: string | null
  status: string; checkpoint: string | null; question: unknown; confirmedAnswers: unknown
  workerTaskId?: string | null; error?: string | null
}
const workerCwd = resolve(process.cwd(), "../worker")
const fixturePath = resolve(workerCwd, "src/queue/application-task-full-loop.fixture.mjs")
type CompletedFillDispatchScope = Readonly<{
  userId: string; sessionId: string; fillTurnId: string; applicationTaskId: string; jobId: string
  approvalId: string; constraintHash: string; workerTaskId: string; sourceTurnId: string; artifactHash: string
}>
type CompletedFillDispatchKeys = Readonly<{
  ledgerId: string; outboxId: string; dispatchKey: string; sourceIdempotencyKey: string
}>
async function completedFillDispatchKeys(scope: CompletedFillDispatchScope, generation: number): Promise<CompletedFillDispatchKeys | null> {
  const outboxPath = resolve(workerCwd, "src/queue/application-completed-fill-outbox.ts")
  const outbox = await import(outboxPath) as {
    completedFillDispatchKeys(scope: CompletedFillDispatchScope, generation: number): CompletedFillDispatchKeys | null
  }
  return outbox.completedFillDispatchKeys(scope, generation)
}
const socketPath = join(tmpdir(), `applymate-${runId}.sock`)
const tlsPaths = ["AGENT_TEST_TLS_CERT_PATH", "AGENT_TEST_TLS_KEY_PATH", "AGENT_TEST_TLS_CA_PATH"] as const
const testDb = new PrismaClient({ datasources: { db: { url: databaseUrl ?? DATABASE_URL } } })
const workerRequire = createRequire(new URL("../../../../../../worker/package.json", import.meta.url))
const { Queue } = workerRequire("bullmq") as { Queue: new (name: string, options: { connection: { host: string; port: number; db: number } }) => {
  getJobs(states: readonly string[], start: number, end: number): Promise<Array<{ id?: string; data: unknown; attemptsMade: number; attemptsStarted: number; stalledCounter: number; getState(): Promise<string>; remove(): Promise<void> }>>
  getJob(id: string): Promise<{ id?: string; name: string; data: unknown; failedReason?: unknown; attemptsMade: number; attemptsStarted: number; stalledCounter: number; opts?: { attempts?: number }; getState(): Promise<string>; remove(): Promise<void> } | undefined>
  add(name: string, data: unknown, options: { jobId: string }): Promise<{ id?: string; getState(): Promise<string> }>
  pause(): Promise<void>
  resume(): Promise<void>
  isPaused(): Promise<boolean>
  getWorkersCount(): Promise<number>
  close(): Promise<void>
  disconnect(): Promise<void>
} }
let site: Child | undefined
let worker: Child | undefined
let applyQueue: InstanceType<typeof Queue> | undefined
let completedFillQueue: InstanceType<typeof Queue> | undefined
let turnQueue: InstanceType<typeof Queue> | undefined
let subagentQueue: InstanceType<typeof Queue> | undefined
let createdUsers: string[] = []
let createdFeatureFlagId: string | null = null
let dbConnected = false
let priorApplicationFillTaskGraph: string | undefined
let priorWorkerSecret: string | undefined
let reviewedBridge: Server | undefined
let reviewedRouteDb: PrismaClient | undefined
let completedFillObserver: PrismaClient | undefined
let priorWebDatabaseUrl: string | undefined
let priorTenantProofKeyId: string | undefined
let priorTenantProofSigningKey: string | undefined
let tenantProofKeyInstalled = false
let tenantProofCapabilitiesGranted = false
const reviewedScopes: Array<{ userId: string; sessionId: string; jobId: string }> = []
const reviewedBridgeAttempts: Array<{ outboxId: string; status: string | null; lost: boolean }> = []
let reviewedOwnerLookupControls: Record<string, boolean> | null = null

function checkTlsAndIsolation(): void {
  if (!enabled) return
  if (process.env.CI !== "true" || process.env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true"
    || process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED !== "true"
    || process.env.CLOAK_PROXY_URL !== "http://127.0.0.1:9443") {
    throw new Error("ApplicationTask full-loop CI isolation contract is missing")
  }
  if (process.platform !== "linux") throw new Error("ApplicationTask full-loop browser fixture requires the isolated Linux CI runner")
  for (const name of tlsPaths) if (!process.env[name]) throw new Error(`${name} is required for browser certificate verification`)
}

// The non-service intent identity test also imports the module that creates the Web DB singleton.
beforeAll(() => {
  if (!enabled) return
  checkTlsAndIsolation()
  let webUrl: URL | undefined
  try { webUrl = new URL(webDatabaseUrl ?? "") } catch { webUrl = undefined }
  if (databaseUrl !== DATABASE_URL || !webUrl || webUrl.protocol !== "postgresql:" || webUrl.hostname !== "127.0.0.1"
    || webUrl.port !== "5432" || webUrl.pathname !== "/applymate_agent_brain_ci" || webUrl.username !== "applymate_full_loop_web"
    || !webUrl.password || webUrl.search || webUrl.hash || process.env.DATABASE_URL !== webDatabaseUrl
    || process.env.RLS_RUNTIME_MODE !== "on" || process.env.RLS_CANDIDATE_ROLE !== "applymate_candidate") {
    throw new Error("reviewed_web_datasource_unavailable")
  }
  priorWebDatabaseUrl = process.env.DATABASE_URL
  process.env.DATABASE_URL = taggedWebUrl
  priorTenantProofKeyId = process.env.RLS_TENANT_CONTEXT_KEY_ID
  priorTenantProofSigningKey = process.env.RLS_TENANT_CONTEXT_SIGNING_KEY
  process.env.RLS_TENANT_CONTEXT_KEY_ID = tenantProofKeyId
  process.env.RLS_TENANT_CONTEXT_SIGNING_KEY = tenantProofKeyHex
})

afterAll(() => {
  if (priorWebDatabaseUrl !== undefined) process.env.DATABASE_URL = priorWebDatabaseUrl
  if (priorTenantProofKeyId === undefined) delete process.env.RLS_TENANT_CONTEXT_KEY_ID
  else process.env.RLS_TENANT_CONTEXT_KEY_ID = priorTenantProofKeyId
  if (priorTenantProofSigningKey === undefined) delete process.env.RLS_TENANT_CONTEXT_SIGNING_KEY
  else process.env.RLS_TENANT_CONTEXT_SIGNING_KEY = priorTenantProofSigningKey
})

async function requireTaggedConnection(client: Pick<Prisma.TransactionClient, "$queryRaw">, applicationName: string): Promise<void> {
  const rows = await client.$queryRaw<Array<{ guarded: boolean }>>`
    SELECT current_database() = 'applymate_agent_brain_ci' AND inet_server_port() = 5432
      AND current_setting('application_name') = ${applicationName} AS guarded
  `
  if (rows.length !== 1 || rows[0]?.guarded !== true) throw new Error("reviewed_tagged_pg_connection_unavailable")
}

async function assertRestrictedTurnDispatchLogin(): Promise<void> {
  const connectionString = process.env.COMPLETED_FILL_ORDINARY_WORKER_DATABASE_URL
  if (!connectionString) throw new Error("turn_dispatch_worker_login_unavailable")
  type ProbeClient = {
    connect(): Promise<void>
    query(sql: string, values?: readonly unknown[]): Promise<{ rows: Array<Record<string, unknown>>; fields: Array<{ name: string }> }>
    end(): Promise<void>
  }
  const { Client } = workerRequire("pg") as { Client: new (options: { connectionString: string }) => ProbeClient }
  const client = new Client({ connectionString })
  let connected = false
  try {
    await client.connect()
    connected = true
    const identity = await client.query(`SELECT current_user, session_user, current_database(),
      pg_catalog.has_function_privilege(current_user, 'public.agent_turn_dispatch_private_source_page_v1(integer)', 'EXECUTE') AS can_dispatch,
      pg_catalog.has_function_privilege(current_user, 'public.agent_turn_dispatch_set_claim_context_v1(text,text,text)', 'EXECUTE') AS can_set_claim_context`)
    const row = identity.rows[0]
    if (!row || identity.rows.length !== 1 || row.current_user !== "applymate_full_loop_worker"
      || row.session_user !== "applymate_full_loop_worker" || row.current_database !== "applymate_agent_brain_ci"
      || row.can_dispatch !== true || row.can_set_claim_context !== true) throw new Error("turn_dispatch_worker_login_identity_invalid")
    const page = await client.query("SELECT * FROM public.agent_turn_dispatch_private_source_page_v1(50)")
    if (page.fields.map(field => field.name).join(",") !== "id,aggregateId,userId" || page.rows.length > 50) {
      throw new Error("turn_dispatch_worker_login_projection_invalid")
    }
    await client.query("BEGIN")
    const missing = randomUUID()
    const unproved = await client.query(`SELECT public.agent_turn_dispatch_set_claim_context_v1($1, $2, $3) AS authorized,
      current_setting('app.user_id', true) AS user_id`, [missing, missing, missing])
    await client.query("ROLLBACK")
    if (unproved.rows.length !== 1 || unproved.rows[0]?.authorized !== false || unproved.rows[0]?.user_id != null) {
      throw new Error("turn_dispatch_worker_unproved_context_not_denied")
    }
  } finally {
    if (connected) await client.end()
  }
}
function assertCompletedFillIntegrationGuard(): void {
  checkTlsAndIsolation()
  if (!enabled || databaseUrl !== DATABASE_URL || redisUrl !== REDIS_URL || process.env.DATABASE_URL !== taggedWebUrl
    || process.env.RLS_RUNTIME_MODE !== "on" || process.env.RLS_CANDIDATE_ROLE !== "applymate_candidate"
    || process.env.CLOAKBROWSER_AUTO_UPDATE !== "false") throw new Error("completed_fill_fixture_guard_unavailable")
}

const liveApplyStates = ["waiting", "paused", "active", "delayed", "prioritized", "waiting-children"] as const
const stopFirstArmed = "COMPLETED_FILL_STOP_FIRST_ARMED"
const grantFirstArmed = "COMPLETED_FILL_GRANT_FIRST_ARMED"
const grantFirstAckHeld = "COMPLETED_FILL_GRANT_FIRST_ACK_HELD"
const completedFillPhases = [stopFirstArmed, grantFirstArmed, grantFirstAckHeld] as const
type CompletedFillPhase = typeof completedFillPhases[number]
const completedFillStageMarkers = [
  "FIXTURE_READY", "WORKER_READY", "COMPLETED_FILL_CONTROLLER_READY", "REVIEWED_BROWSER_WRITES_SEALED",
  "REVIEWED_MULTIPART_RECEIVER_ARMED", "REVIEWED_MULTIPART_RECEIVER_ACCEPTED", "REVIEWED_MULTIPART_RECEIPT_RELEASED",
  "REVIEWED_MULTIPART_RECEIPT_OBSERVING", ...completedFillPhases,
] as const
type CompletedFillStageMarker = typeof completedFillStageMarkers[number]

const completedFillWorkerMilestonePrefix = "COMPLETED_FILL_WORKER_MILESTONE"
const completedFillWorkerMilestones = ["claim_confirmed", "binding_and_queue_checked", "materials_loaded", "policy_allowed",
  "context_ready", "browser_entered", "transport_ready", "reservation_confirmed", "arm_committed"] as const
const completedFillRequestObservationPrefix = "COMPLETED_FILL_REQUEST_OBSERVATION"
const completedFillRequestObservations = ["no_matching_request", "request_seen_without_arm", "arm_attempted"] as const
const completedFillAttachmentCapturePrefix = "REVIEWED_MULTIPART_CAPTURE"
const completedFillAttachmentCaptures = ["bound", "attachment_unavailable", "headers_unavailable",
  "attachment_mismatch", "first_name_mismatch", "length_mismatch"] as const
const completedFillAttachmentDiagnosticPrefix = "REVIEWED_MULTIPART_CAPTURE_DIAGNOSTIC"
const completedFillAttachmentDiagnostics = ["request_body_unavailable", "multipart_attachment_rejected", "capture_observation_failed",
  "multipart_parse_rejected", "multipart_structure_rejected", "cover_letter_rejected", "first_name_rejected",
  "resume_part_rejected", "resume_mime_rejected", "resume_size_rejected", "resume_read_rejected", "resume_signature_rejected"] as const
const reviewedMultipartReleaseEntryMarker = "REVIEWED_MULTIPART_RELEASE_ENTERED"
const reviewedMultipartContentLengthPrefix = "REVIEWED_MULTIPART_CONTENT_LENGTH_RELATION"
const reviewedMultipartContentLengthRelations = ["absent", "matches", "mismatch", "invalid", "unavailable"] as const
const reviewedMultipartGatePhasePrefix = "REVIEWED_MULTIPART_GATE_PHASE"
const reviewedMultipartGatePhases = ["route_entry", "candidate_admitted", "candidate_rejected", "verification_rejected", "verification_accepted",
  "fence_stopped", "fence_inactive", "fence_uncertain", "fence_ready", "release_invoked",
  "fence_marker_lineage_superseded", "fence_marker_scope_mismatch", "fence_marker_selection_mismatch",
  "fence_marker_task_state_mismatch", "fence_marker_attempt_mismatch", "fence_marker_approval_mismatch",
  "fence_marker_attempt_missing", "fence_marker_attempt_ambiguous", "fence_marker_attempt_identity_mismatch",
  "fence_marker_attempt_constraint_mismatch", "fence_marker_attempt_state_mismatch", "fence_marker_attempt_artifact_mismatch",
  "fence_marker_start_marker_mismatch", "fence_marker_material_proof_mismatch", "fence_marker_cas_miss",
  "fence_boundary_lineage_superseded", "fence_boundary_scope_mismatch", "fence_boundary_selection_mismatch",
  "fence_boundary_task_state_mismatch", "fence_boundary_attempt_mismatch", "fence_boundary_approval_mismatch",
  "fence_boundary_attempt_missing", "fence_boundary_attempt_ambiguous", "fence_boundary_attempt_identity_mismatch",
  "fence_boundary_attempt_constraint_mismatch", "fence_boundary_attempt_state_mismatch", "fence_boundary_attempt_artifact_mismatch",
  "fence_boundary_start_marker_mismatch", "fence_boundary_material_proof_mismatch"] as const
const completedFillRouteBoundaryPrefix = "COMPLETED_FILL_ROUTE_BOUNDARY"
const completedFillRouteBoundaries = ["route_install_registered", "route_install_unconfirmed", "route_arm_accepted", "route_arm_rejected",
  "route_entry_same_page_main_frame", "route_entry_other_page", "route_entry_other_frame", "route_entry_relation_unknown",
  "candidate_rejected_lifecycle", "candidate_rejected_started", "candidate_rejected_not_armed",
  "candidate_rejected_armed_intent", "candidate_rejected_duplicate", "candidate_admitted"] as const
const completedFillSettlementPrefix = "COMPLETED_FILL_STOP_SETTLED"
const completedFillStopped = "COMPLETED_FILL_STOP_SETTLED stopped"
const completedFillSubmitted = "COMPLETED_FILL_STOP_SETTLED submitted"
const completedFillSettlements = ["stopped", "submitted", "submission_uncertain", "pre_claim_unavailable",
  "stale_scope", "commit_uncertain", "unchanged", "unavailable"] as const
type CompletedFillSettlement = typeof completedFillSettlements[number] | "invalid"
type ExpectedCompletedFillMarker = CompletedFillStageMarker | typeof completedFillStopped | typeof completedFillSubmitted
type CompletedFillMarkers = {
  stages: Partial<Record<CompletedFillStageMarker, 1 | 2>>
  settlement: { state: CompletedFillSettlement; count: 1 | 2 } | null
  controllerAborted: boolean
  runtimeError: boolean
  ackBeforeArm: boolean
  workerMilestoneCount: number
  workerMilestoneInvalid: boolean
  requestObservation: typeof completedFillRequestObservations[number] | "unknown" | null
  attachmentCapture: typeof completedFillAttachmentCaptures[number] | "unknown" | null
  routeBoundaries: Array<typeof completedFillRouteBoundaries[number]>
  routeBoundaryInvalid: boolean
}

function createCompletedFillMarkers(): CompletedFillMarkers {
  return { stages: {}, settlement: null, controllerAborted: false, runtimeError: false, ackBeforeArm: false,
    workerMilestoneCount: 0, workerMilestoneInvalid: false, requestObservation: null, attachmentCapture: null,
    routeBoundaries: [], routeBoundaryInvalid: false }
}

function captureCompletedFillMarker(markers: CompletedFillMarkers, line: string, stdout: boolean): void {
  if (line === "COMPLETED_FILL_CONTROLLER_ABORTED") { markers.controllerAborted = true; return }
  if (line === "COMPLETED_FILL_RUNTIME_ERROR") { markers.runtimeError = true; return }
  if (!stdout) return

  if (line === completedFillWorkerMilestonePrefix || line.startsWith(completedFillWorkerMilestonePrefix + " ")) {
    if (markers.workerMilestoneInvalid) return
    const next = completedFillWorkerMilestones[markers.workerMilestoneCount]
    if (markers.settlement || !next || line !== completedFillWorkerMilestonePrefix + " " + next) markers.workerMilestoneInvalid = true
    else markers.workerMilestoneCount += 1
    return
  }

  if (line === completedFillRequestObservationPrefix || line.startsWith(completedFillRequestObservationPrefix + " ")) {
    markers.requestObservation = markers.requestObservation === null && !markers.settlement
      && lastCompletedFillWorkerMilestone(markers) === "reservation_confirmed"
      ? completedFillRequestObservations.find(value => line === completedFillRequestObservationPrefix + " " + value) ?? "unknown"
      : "unknown"
    return
  }
  if (line === completedFillAttachmentCapturePrefix || line.startsWith(completedFillAttachmentCapturePrefix + " ")) {
    markers.attachmentCapture = markers.attachmentCapture === null && !markers.settlement
      && lastCompletedFillWorkerMilestone(markers) === "reservation_confirmed"
      ? completedFillAttachmentCaptures.find(value => line === completedFillAttachmentCapturePrefix + " " + value) ?? "unknown"
      : "unknown"
    return
  }
  if (line === completedFillRouteBoundaryPrefix || line.startsWith(completedFillRouteBoundaryPrefix + " ")) {
    const value = completedFillRouteBoundaries.find(label => line === completedFillRouteBoundaryPrefix + " " + label)
    if (!value || markers.settlement || lastCompletedFillWorkerMilestone(markers) !== "reservation_confirmed"
      || markers.routeBoundaries.length >= completedFillRouteBoundaries.length || markers.routeBoundaries.includes(value)) {
      markers.routeBoundaryInvalid = true
    } else markers.routeBoundaries.push(value)
    return
  }

  const stage = completedFillStageMarkers.find(marker => marker === line)
  if (stage) {
    if (stage === grantFirstAckHeld && !markers.stages[grantFirstArmed]) markers.ackBeforeArm = true
    markers.stages[stage] = markers.stages[stage] ? 2 : 1
    return
  }
  if (line !== completedFillSettlementPrefix && !line.startsWith(completedFillSettlementPrefix + " ")) return
  if (markers.settlement) {
    markers.settlement.count = 2
    return
  }
  const state = completedFillSettlements.find(value => line === completedFillSettlementPrefix + " " + value) ?? "invalid"
  markers.settlement = { state, count: 1 }
}

function lastCompletedFillWorkerMilestone(markers: CompletedFillMarkers) {
  return markers.workerMilestoneInvalid ? "unknown" : completedFillWorkerMilestones[markers.workerMilestoneCount - 1] ?? "unknown"
}

function requireBoundCompletedFillAttachment(lines: readonly string[]): void {
  const captures = lines.filter(line => line === completedFillAttachmentCapturePrefix || line.startsWith(completedFillAttachmentCapturePrefix + " "))
  if (captures.length !== 1 || captures[0] !== completedFillAttachmentCapturePrefix + " bound") {
    throw new Error("completed_fill_fixture_attachment_binding_unconfirmed")
  }
}

function completedFillPreArmRequestDiagnostic(markers: CompletedFillMarkers, persisted: CompletedFillPreArmBoundary): string {
  if (!persisted.startsWith("reserved_without_arm_attempt_") || lastCompletedFillWorkerMilestone(markers) !== "reservation_confirmed"
    || markers.settlement?.state !== "submission_uncertain" || markers.settlement.count !== 1) {
    return "_request_boundary_unknown_attachment_capture_unknown"
  }
  const observation = markers.requestObservation
  // Only the exact DB read can distinguish an attempted arm from one that committed.
  const request = observation === "arm_attempted" ? "arm_attempted_without_commit" : observation ?? "unknown"
  return "_request_boundary_" + request + "_attachment_capture_" + (markers.attachmentCapture ?? "unknown")
}

function completedFillRouteDiagnostic(markers: CompletedFillMarkers, persisted: CompletedFillPreArmBoundary): string {
  const { routeBoundaries } = markers
  if (markers.routeBoundaryInvalid) return "unknown"
  const candidate = routeBoundaries.filter(value => value.startsWith("candidate_"))
  const entry = routeBoundaries.filter(value => value.startsWith("route_entry_"))
  const installs = routeBoundaries.filter(value => value.startsWith("route_install_"))
  const arms = routeBoundaries.filter(value => value.startsWith("route_arm_"))
  if (candidate.length > 1 || entry.length > 1 || installs.length > 1 || arms.length > 1
    || (candidate.length === 1 && (entry.length !== 1 || routeBoundaries.indexOf(entry[0]!) > routeBoundaries.indexOf(candidate[0]!)))) return "unknown"
  if (candidate.length === 1) return candidate[0]!
  if (entry.length === 1) return entry[0]!
  if (routeBoundaries.includes("route_install_unconfirmed") && arms.length === 0) return "route_install_unconfirmed"
  if (routeBoundaries.includes("route_arm_rejected") && installs.includes("route_install_registered")) return "route_arm_rejected"
  const exactNoRequest = persisted === "reserved_without_arm_attempt_failed_browser_manual"
    && lastCompletedFillWorkerMilestone(markers) === "reservation_confirmed"
    && markers.settlement?.state === "submission_uncertain" && markers.settlement.count === 1
    && markers.requestObservation === "no_matching_request" && markers.attachmentCapture === "bound"
  return exactNoRequest && installs[0] === "route_install_registered" && arms[0] === "route_arm_accepted"
    && routeBoundaries.indexOf(installs[0]) < routeBoundaries.indexOf(arms[0])
    ? "no_matching_route_entry" : "unknown"
}

function allowedCompletedFillPhases(expected: ExpectedCompletedFillMarker): readonly CompletedFillPhase[] {
  switch (expected) {
    case stopFirstArmed:
    case completedFillStopped:
      return [stopFirstArmed]
    case grantFirstArmed:
      return [grantFirstArmed]
    case grantFirstAckHeld:
    case "REVIEWED_MULTIPART_RECEIPT_OBSERVING":
    case completedFillSubmitted:
      return [grantFirstArmed, grantFirstAckHeld]
    default:
      return []
  }
}

type CompletedFillMarkerStatus = "pending" | "ready" | "marker_duplicate" | "controller_aborted" | "runtime_error"
  | "wrong_phase" | "process_exited" | `early_settlement_${CompletedFillSettlement}` | `unexpected_settlement_${CompletedFillSettlement}`

function completedFillMarkerStatus(
  markers: CompletedFillMarkers, expected: ExpectedCompletedFillMarker, hasExited: boolean,
): CompletedFillMarkerStatus {
  const expectedSettlement = expected === completedFillStopped ? "stopped" : expected === completedFillSubmitted ? "submitted" : null
  const { settlement, stages } = markers
  if (settlement?.count === 2 || completedFillStageMarkers.some(marker => stages[marker] === 2)) return "marker_duplicate"
  if (markers.controllerAborted) return "controller_aborted"
  if (markers.runtimeError) return "runtime_error"
  if (settlement && settlement.state !== expectedSettlement) {
    return expectedSettlement ? `unexpected_settlement_${settlement.state}` : `early_settlement_${settlement.state}`
  }
  const allowed = allowedCompletedFillPhases(expected)
  if (markers.ackBeforeArm || completedFillPhases.some(phase => stages[phase] && !allowed.includes(phase))) return "wrong_phase"
  if (settlement || (expected !== completedFillStopped && expected !== completedFillSubmitted && stages[expected] === 1)) return "ready"
  return hasExited ? "process_exited" : "pending"
}

type PersistedCompletedFillIntent = Parameters<typeof requireCompletedFillStopSettlement>[0]["intent"]

const completedFillEarlyUncertain = "completed_fill_fixture_early_settlement_submission_uncertain"
type CompletedFillPreArmAttemptErrorCode = SafeSubmissionAttemptErrorCode | "reviewed_submission_invalid" | "reviewed_submission_adapter_unavailable"
type CompletedFillPreArmAttemptOutcome = "reserved" | "unknown" | `failed_${CompletedFillPreArmAttemptErrorCode}`
type CompletedFillPreArmBoundary = "claim_without_reservation" | "armed_without_marker" | "unknown"
  | `reserved_without_arm_attempt_${CompletedFillPreArmAttemptOutcome}`
type CompletedFillOriginalReceipt = Parameters<typeof requireCompletedFillStopSettlement>[0]["originalFill"]
type CompletedFillPreArmWitness = Readonly<{
  intent: PersistedCompletedFillIntent
  originalFill: CompletedFillOriginalReceipt
  workerMarkers: CompletedFillMarkers
  receiverMarkers: CompletedFillMarkers
}>
const preArmEventTypes = ["submission_queued", "submission_execution_started", "submission_stop_protocol",
  "submission_execution_settled", "submission_evidence_recorded", "submitted"] as const

function hasCompletedFillPreArmWitness(order: CompletedFillOrder, witness: CompletedFillPreArmWitness): boolean {
  const { intent, workerMarkers, receiverMarkers } = witness
  const phase = order === "stop-first" ? stopFirstArmed : grantFirstArmed
  return intent.userId === completedFillCandidates[order].userId && isApprovalHash(intent.constraintHash)
    && intent.submitPayload.applyUrl === reviewedCompletedFillDestination && matchesApplyTaskSubmitPayload(intent.submitPayload, intent)
    && intent.receiptId === `application-fill:${intent.applicationTaskId}:${intent.fillTurnId}`
    && workerMarkers.stages.WORKER_READY === 1 && workerMarkers.stages.COMPLETED_FILL_CONTROLLER_READY === 1
    && Object.keys(workerMarkers.stages).length === 2
    && completedFillMarkerStatus(workerMarkers, phase, false) === "early_settlement_submission_uncertain"
    && receiverMarkers.stages.FIXTURE_READY === 1 && receiverMarkers.stages.REVIEWED_BROWSER_WRITES_SEALED === 1
    && Object.keys(receiverMarkers.stages).length === 3
    && completedFillMarkerStatus(receiverMarkers, "REVIEWED_MULTIPART_RECEIVER_ARMED", false) === "ready"
}

async function readCompletedFillPreArmFacts(
  tx: Prisma.TransactionClient, { intent, originalFill }: CompletedFillPreArmWitness,
) {
  const { applicationTaskId, userId, sessionId, fillTurnId, jobId, workerTaskId, receiptId, submitPayload } = intent
  const owner = await tx.applicationTask.findUnique({ where: {
    id: applicationTaskId, userId, sessionId, fillTurnId, fillTurnSessionId: sessionId, fillTurnUserId: userId, jobId, workerTaskId,
    status: "waiting_for_user", checkpoint: "submission_uncertain", completedAt: null,
    job: { is: { userId, status: "saved", workflowState: "submitting", appliedAt: null, url: submitPayload.applyUrl } },
    fillTurn: { is: { status: "completed", error: null, rootTaskId: originalFill.rootTaskId, revision: originalFill.revision,
      leaseVersion: originalFill.leaseVersion, completedAt: new Date(originalFill.completedAt), terminalEventSequence: originalFill.terminalEventSequence,
      leaseOwnerId: null, leaseStartedAt: null, leaseExpiresAt: null } },
  }, select: { id: true } })
  if (owner?.id !== applicationTaskId) return null

  // Read before comparing exact identity so scoped conflicts cannot look absent.
  const [approvals, consumptions, attempts, events, otherReservations] = await Promise.all([
    tx.agentApproval.findMany({
      where: { OR: [{ id: receiptId }, { userId, sessionId, turnId: fillTurnId, taskId: applicationTaskId, type: "submit_application" }] },
      take: 2, select: { id: true, userId: true, sessionId: true, turnId: true, taskId: true, jobId: true, toolCallId: true,
        type: true, scopeHash: true, status: true, decidedAt: true, consumedAt: true, expiresAt: true, resourceHash: true,
        materialHash: true, answersHash: true, nonceHash: true, revision: true, payload: true },
    }),
    tx.agentEvent.findMany({
      where: { sessionId, type: "approval.consumed", OR: [
        { correlationId: receiptId }, { idempotencyKey: `approval:${receiptId}:consumed` }, { turnId: fillTurnId, taskId: applicationTaskId },
      ] }, take: 2,
      select: { turnId: true, taskId: true, itemId: true, causationId: true, correlationId: true,
        idempotencyKey: true, actor: true, sequence: true, payload: true },
    }),
    tx.submissionAttempt.findMany({
      where: { OR: [{ receiptId }, { userId, jobId }] }, take: 2,
      select: { id: true, userId: true, jobId: true, receiptId: true, constraintHash: true, artifactHash: true,
        state: true, responseRef: true, errorCode: true, createdAt: true },
    }),
    tx.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId, type: { in: [...preArmEventTypes] } },
      take: 4, select: { id: true, type: true, actor: true, body: true, data: true, createdAt: true } }),
    tx.agentActionReservation.findMany({ where: { OR: [{ approvalId: receiptId },
      { userId, sessionId, turnId: fillTurnId, jobId, toolCallId: `application-submit:${applicationTaskId}`, action: "submit_application" },
    ] }, take: 1, select: { id: true } }),
  ])
  return otherReservations.length === 0 ? { approvals, consumptions, attempts, events } : null
}

type CompletedFillPreArmFacts = Awaited<ReturnType<typeof readCompletedFillPreArmFacts>>

async function classifyCompletedFillPreArm(
  { intent, originalFill }: CompletedFillPreArmWitness, facts: CompletedFillPreArmFacts,
): Promise<CompletedFillPreArmBoundary> {
  if (!facts) return "unknown"
  const { approvals, consumptions, attempts, events } = facts
  const { submitPayload: _, receiptId, ...binding } = intent
  const { userId, sessionId, fillTurnId, applicationTaskId, jobId, constraintHash } = binding
  const toolCallId = `application-submit:${applicationTaskId}`
  const approval = approvals[0]
  if (approvals.length !== 1 || !approval || approval.id !== receiptId || approval.userId !== userId
    || approval.sessionId !== sessionId || approval.turnId !== fillTurnId || approval.taskId !== applicationTaskId
    || approval.jobId !== jobId || approval.toolCallId !== toolCallId || approval.type !== "submit_application"
    || approval.scopeHash !== constraintHash || !approval.decidedAt || !approval.expiresAt || approval.decidedAt >= approval.expiresAt
    || jsonString(jsonRecord(approval.payload), "applicationTaskId") !== applicationTaskId
    || jsonString(jsonRecord(approval.payload), "jobId") !== jobId) return "unknown"

  const { materialHash, answersHash, nonceHash, revision, expiresAt, resourceHash } = approval
  if (!isApprovalHash(resourceHash) || !isApprovalHash(materialHash) || !isApprovalHash(answersHash) || !isApprovalHash(nonceHash)
    || !Number.isSafeInteger(revision) || revision < 0
    || await hashApprovalScope(protocolScope({ userId, sessionId, turnId: fillTurnId, jobId, toolCallId,
      action: "submit_application", resourceHash, materialHash, answersHash, revision, expiresAt }, nonceHash)) !== constraintHash) return "unknown"

  const queued = events.filter(event => event.type === "submission_queued")
  const starts = events.filter(event => event.type === "submission_execution_started")
  const stages = events.filter(event => event.type === "submission_stop_protocol")
  const execution = { ...binding, approvalId: receiptId }
  if (queued.length !== 1 || queued[0]?.actor !== "user" || queued[0].body !== "User approved this job for background submission."
    || !isDeepStrictEqual(queued[0].data, { ...execution, receiptId }) || events.length !== 1 + starts.length + stages.length) return "unknown"
  const missingArm = starts.length === 0 && stages.length === 0
  if (attempts.length === 0) {
    return missingArm && consumptions.length === 0 && approval.status === "approved" && approval.consumedAt === null
      ? "claim_without_reservation" : "unknown"
  }
  const attempt = attempts[0], consumption = consumptions[0]
  if (attempts.length !== 1 || !attempt?.id || attempt.userId !== userId || attempt.jobId !== jobId || attempt.receiptId !== receiptId
    || attempt.constraintHash !== constraintHash || attempt.artifactHash !== resourceHash || attempt.responseRef !== null
    || !(queued[0].createdAt <= attempt.createdAt)
    || !(attempt.state === "reserved" && attempt.errorCode === null
      || attempt.state === "failed" && typeof attempt.errorCode === "string" && attempt.errorCode.trim())
    || approval.status !== "consumed" || !approval.consumedAt || approval.consumedAt < approval.decidedAt || approval.consumedAt >= expiresAt
    || consumptions.length !== 1 || !consumption || consumption.turnId !== fillTurnId || consumption.taskId !== applicationTaskId
    || consumption.itemId !== null || consumption.causationId !== null || consumption.actor !== "system"
    || consumption.correlationId !== receiptId || consumption.idempotencyKey !== `approval:${receiptId}:consumed`
    || consumption.sequence <= originalFill.terminalEventSequence || !isDeepStrictEqual(consumption.payload, {
      approvalId: receiptId, action: "submit_application", scopeHash: constraintHash, revision,
    })) return "unknown"
  if (missingArm) {
    if (attempt.state === "reserved") return "reserved_without_arm_attempt_reserved"
    const code = attempt.errorCode === "reviewed_submission_invalid" || attempt.errorCode === "reviewed_submission_adapter_unavailable"
      ? attempt.errorCode : diagnosticSubmissionAttemptErrorCode(attempt.errorCode)
    return code && code !== "other" ? `reserved_without_arm_attempt_failed_${code}` : "reserved_without_arm_attempt_unknown"
  }

  const arm = stages[0], start = starts[0], record = parseApplicationSubmissionStopRecord(arm?.data)
  if (starts.length !== 1 || stages.length !== 1 || !start || !arm || record?.stage !== "armed") return "unknown"
  const expectedStart = { ...execution, executionId: record.executionId }
  const expectedArm = { ...expectedStart, receiptId }
  // The staged gate writes both receipts with NOW() in the same arm transaction.
  return start.createdAt.getTime() === arm.createdAt.getTime() && attempt.createdAt <= start.createdAt
    && start.id === `evt_${record.executionId}` && start.actor === "worker" && start.body === "Submit execution started"
    && isDeepStrictEqual(start.data, expectedStart)
    && arm.id === applicationSubmissionStopEventId(expectedArm, "armed") && arm.actor === "worker"
    && arm.body === "Application submission Stop protocol state recorded."
    && matchesExactApplicationSubmissionStopAttempt(arm.data, expectedArm) ? "armed_without_marker" : "unknown"
}

async function readCompletedFillPreArmBoundary(
  observer: Pick<PrismaClient, "$transaction">, order: CompletedFillOrder, witness: CompletedFillPreArmWitness,
): Promise<CompletedFillPreArmBoundary> {
  try {
    assertCompletedFillIntegrationGuard()
    if (!hasCompletedFillPreArmWitness(order, witness)) return "unknown"
    const { lockOpenSession } = await import("./transaction")
    const { userId, sessionId } = witness.intent
    return await observer.$transaction(async tx => {
      await requireTaggedConnection(tx, observerApplicationName)
      await tx.$queryRaw`SELECT set_config('app.user_id', ${userId}, true),
        set_config('lock_timeout', '300ms', true), set_config('statement_timeout', '600ms', true)`
      await acquireSourceMaterialFence(tx, [userId])
      await lockOpenSession(tx, sessionId, userId)
      return classifyCompletedFillPreArm(witness, await readCompletedFillPreArmFacts(tx, witness))
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 250, timeout: 1_000 })
  } catch {
    return "unknown"
  }
}

async function writeCompletedFillCommand(child: Child, command: string): Promise<void> {
  const input = child.stdin
  if (!input || input.destroyed || input.writableEnded || exited(child)) throw new Error("completed_fill_fixture_command_unavailable")
  await new Promise<void>((ready, reject) => {
    const failed = () => reject(new Error("completed_fill_fixture_command_failed"))
    input.once("error", failed)
    input.write(command + "\n", error => {
      if (error) { failed(); return }
      input.off("error", failed)
      ready()
    })
  })
}

async function waitCompletedFillMarker(child: Child, expected: ExpectedCompletedFillMarker, timeoutMs = 30_000): Promise<void> {
  const deadlineAt = Date.now() + timeoutMs
  while (Date.now() < deadlineAt) {
    const status = completedFillMarkerStatus(child.completedFillMarkers, expected, exited(child))
    if (status === "ready") return
    if (status !== "pending") throw new Error("completed_fill_fixture_" + status)
    await delay(20)
  }
  throw new Error("completed_fill_fixture_marker_timeout")
}

describe("completed Fill fixture marker diagnostics", () => {
  function observe(stdout: readonly string[], stderr: readonly string[] = []) {
    const markers = createCompletedFillMarkers()
    for (const line of stdout) captureCompletedFillMarker(markers, line, true)
    for (const line of stderr) captureCompletedFillMarker(markers, line, false)
    return markers
  }

  it("keeps the last proven Worker milestone independently of readiness and arm markers", () => {
    const lines = completedFillWorkerMilestones.slice(0, 6).map(stage => completedFillWorkerMilestonePrefix + " " + stage)
    const markers = observe([...lines, completedFillSettlementPrefix + " submission_uncertain"])
    expect(lastCompletedFillWorkerMilestone(markers)).toBe("browser_entered")
    expect(Object.keys(markers.stages)).toEqual([])
    expect(completedFillMarkerStatus(markers, stopFirstArmed, false)).toBe("early_settlement_submission_uncertain")
  })

  it("retains a confirmed reservation before arm and refuses an arm that skipped its reservation", () => {
    const prefix = completedFillWorkerMilestones.slice(0, -2).map(stage => completedFillWorkerMilestonePrefix + " " + stage)
    const reservation = completedFillWorkerMilestonePrefix + " reservation_confirmed"
    const arm = completedFillWorkerMilestonePrefix + " arm_committed"
    const uncertain = completedFillSettlementPrefix + " submission_uncertain"
    expect(lastCompletedFillWorkerMilestone(observe([...prefix, reservation, uncertain]))).toBe("reservation_confirmed")
    expect(lastCompletedFillWorkerMilestone(observe([...prefix, reservation, arm]))).toBe("arm_committed")
    expect(lastCompletedFillWorkerMilestone(observe([...prefix, arm]))).toBe("unknown")
  })

  it("fails closed on missing, duplicate, invalid, skipped, or late Worker milestones", () => {
    const claim = completedFillWorkerMilestonePrefix + " claim_confirmed"
    const loaded = completedFillWorkerMilestonePrefix + " materials_loaded"
    const settled = completedFillSettlementPrefix + " submission_uncertain"
    for (const lines of [[], [claim, claim], [claim, loaded], [claim, completedFillWorkerMilestonePrefix + " raw"],
      [settled, claim], [completedFillWorkerMilestonePrefix]]) {
      expect(lastCompletedFillWorkerMilestone(observe(lines))).toBe("unknown")
    }
    expect(lastCompletedFillWorkerMilestone(observe([], [claim]))).toBe("unknown")
  })

  it.each([
    ["no_matching_request", "no_matching_request"],
    ["request_seen_without_arm", "request_seen_without_arm"],
    ["arm_attempted", "arm_attempted_without_commit"],
  ] as const)("combines the settled %s observation with exact missing-arm proof", (observation, expected) => {
    const prefix = completedFillWorkerMilestones.slice(0, -1).map(stage => completedFillWorkerMilestonePrefix + " " + stage)
    const settled = completedFillSettlementPrefix + " submission_uncertain"
    const markers = observe([...prefix, completedFillAttachmentCapturePrefix + " attachment_unavailable",
      completedFillRequestObservationPrefix + " " + observation, settled])
    expect(lastCompletedFillWorkerMilestone(markers)).toBe("reservation_confirmed")
    expect(completedFillPreArmRequestDiagnostic(markers, "reserved_without_arm_attempt_failed_browser_manual"))
      .toBe("_request_boundary_" + expected + "_attachment_capture_attachment_unavailable")
    for (const persisted of ["armed_without_marker", "claim_without_reservation", "unknown"] as const) {
      expect(completedFillPreArmRequestDiagnostic(markers, persisted)).toBe("_request_boundary_unknown_attachment_capture_unknown")
    }
  })

  it("fails closed on premature, duplicate, malformed and late request or attachment observations", () => {
    const prefix = completedFillWorkerMilestones.slice(0, -1).map(stage => completedFillWorkerMilestonePrefix + " " + stage)
    const settled = completedFillSettlementPrefix + " submission_uncertain"
    const request = completedFillRequestObservationPrefix + " arm_attempted"
    const capture = completedFillAttachmentCapturePrefix + " bound"
    const unknown = "_request_boundary_unknown_attachment_capture_unknown"
    const persisted = "reserved_without_arm_attempt_failed_browser_manual"
    for (const lines of [
      [request, capture, ...prefix, settled],
      [...prefix, request, request, capture, capture, settled],
      [...prefix, completedFillRequestObservationPrefix + " private", completedFillAttachmentCapturePrefix + " private", settled],
      [...prefix, request, capture, settled, request, capture],
      [...prefix, settled, request, capture],
      [...prefix, request, capture, settled, settled],
    ]) {
      expect(completedFillPreArmRequestDiagnostic(observe(lines), persisted)).toBe(unknown)
    }
    expect(completedFillPreArmRequestDiagnostic(observe([...prefix, settled], [request, capture]), persisted)).toBe(unknown)
  })

  it("reports no matching route entry only from exact install, arm, request, and attachment evidence", () => {
    const prefix = completedFillWorkerMilestones.slice(0, -1).map(stage => completedFillWorkerMilestonePrefix + " " + stage)
    const route = (value: string) => completedFillRouteBoundaryPrefix + " " + value
    const markers = observe([...prefix, completedFillRequestObservationPrefix + " no_matching_request",
      completedFillAttachmentCapturePrefix + " bound", route("route_install_registered"), route("route_arm_accepted"),
      completedFillSettlementPrefix + " submission_uncertain"])
    expect(completedFillRouteDiagnostic(markers, "reserved_without_arm_attempt_failed_browser_manual")).toBe("no_matching_route_entry")
    expect(completedFillRouteDiagnostic(markers, "unknown")).toBe("unknown")
    const reversed = observe([...prefix, completedFillRequestObservationPrefix + " no_matching_request",
      completedFillAttachmentCapturePrefix + " bound", route("route_arm_accepted"), route("route_install_registered"),
      completedFillSettlementPrefix + " submission_uncertain"])
    expect(completedFillRouteDiagnostic(reversed, "reserved_without_arm_attempt_failed_browser_manual")).toBe("unknown")
  })

  it("reports only the first closed route-entry or candidate result and rejects ambiguous traces", () => {
    const prefix = completedFillWorkerMilestones.slice(0, -1).map(stage => completedFillWorkerMilestonePrefix + " " + stage)
    const route = (value: string) => completedFillRouteBoundaryPrefix + " " + value
    const persisted = "reserved_without_arm_attempt_failed_browser_manual"
    const rejected = observe([...prefix, route("route_install_registered"), route("route_entry_same_page_main_frame"),
      route("candidate_rejected_not_armed"), completedFillSettlementPrefix + " submission_uncertain"])
    expect(completedFillRouteDiagnostic(rejected, persisted)).toBe("candidate_rejected_not_armed")
    const otherPage = observe([...prefix, route("route_entry_other_page"), completedFillSettlementPrefix + " submission_uncertain"])
    expect(completedFillRouteDiagnostic(otherPage, persisted)).toBe("route_entry_other_page")
    for (const lines of [
      [...prefix, route("untrusted request data"), completedFillSettlementPrefix + " submission_uncertain"],
      [...prefix, route("route_entry_same_page_main_frame"), route("route_entry_same_page_main_frame"), completedFillSettlementPrefix + " submission_uncertain"],
      [...prefix, completedFillSettlementPrefix + " submission_uncertain", route("route_entry_same_page_main_frame")],
    ]) expect(completedFillRouteDiagnostic(observe(lines), persisted)).toBe("unknown")
  })

  it("requires exactly one bound attachment capture for the protected result", () => {
    const bound = completedFillAttachmentCapturePrefix + " bound"
    const unavailable = completedFillAttachmentCapturePrefix + " attachment_unavailable"
    expect(() => requireBoundCompletedFillAttachment(["WORKER_READY", bound])).not.toThrow()
    for (const lines of [[], [unavailable], [bound, bound], [bound, unavailable], [bound, completedFillAttachmentCapturePrefix]]) {
      expect(() => requireBoundCompletedFillAttachment(lines)).toThrow("completed_fill_fixture_attachment_binding_unconfirmed")
    }
  })

  it.each(completedFillSettlements)("classifies the closed early %s disposition", state => {
    const markers = observe([completedFillSettlementPrefix + " " + state])
    expect(completedFillMarkerStatus(markers, stopFirstArmed, false)).toBe("early_settlement_" + state)
  })

  it("keeps an early settlement fatal even when the expected phase is already visible", () => {
    const markers = observe([stopFirstArmed, completedFillStopped])
    expect(completedFillMarkerStatus(markers, stopFirstArmed, false)).toBe("early_settlement_stopped")
    expect(completedFillMarkerStatus(markers, completedFillStopped, false)).toBe("ready")
    expect(completedFillMarkerStatus(observe([completedFillStopped]), completedFillSubmitted, false))
      .toBe("unexpected_settlement_stopped")
  })

  it("retains only fixed fields for an unrecognized disposition and unrelated output", () => {
    const privateText = "private-user-id and raw error material"
    const markers = observe([privateText, completedFillSettlementPrefix + " stopped " + privateText], [privateText])
    expect(completedFillMarkerStatus(markers, stopFirstArmed, false)).toBe("early_settlement_invalid")
    expect(JSON.stringify(markers)).not.toContain(privateText)
  })

  it("distinguishes controller abort, runtime error, clean absence and process exit", () => {
    expect(completedFillMarkerStatus(observe(["COMPLETED_FILL_CONTROLLER_ABORTED"]), stopFirstArmed, false)).toBe("controller_aborted")
    expect(completedFillMarkerStatus(observe([], ["COMPLETED_FILL_CONTROLLER_ABORTED"]), stopFirstArmed, true)).toBe("controller_aborted")
    expect(completedFillMarkerStatus(observe(["COMPLETED_FILL_RUNTIME_ERROR"]), grantFirstArmed, false)).toBe("runtime_error")
    const markers = observe([], [stopFirstArmed, completedFillStopped])
    expect(completedFillMarkerStatus(markers, stopFirstArmed, false)).toBe("pending")
    expect(completedFillMarkerStatus(markers, stopFirstArmed, true)).toBe("process_exited")
  })

  it("saturates duplicate observations and rejects a second disposition", () => {
    const repeated = observe(Array(100).fill(stopFirstArmed))
    expect(repeated.stages[stopFirstArmed]).toBe(2)
    expect(completedFillMarkerStatus(repeated, stopFirstArmed, false)).toBe("marker_duplicate")
    expect(completedFillMarkerStatus(observe([completedFillStopped, completedFillSubmitted]), completedFillStopped, false))
      .toBe("marker_duplicate")
  })

  it("rejects foreign, premature and out-of-order phases while allowing the retained grant-first predecessor", () => {
    expect(completedFillMarkerStatus(observe([grantFirstArmed]), stopFirstArmed, false)).toBe("wrong_phase")
    const ordered = observe([grantFirstArmed, grantFirstAckHeld])
    expect(completedFillMarkerStatus(ordered, grantFirstArmed, false)).toBe("wrong_phase")
    expect(completedFillMarkerStatus(ordered, grantFirstAckHeld, false)).toBe("ready")
    expect(completedFillMarkerStatus(observe([grantFirstAckHeld, grantFirstArmed]), grantFirstAckHeld, false)).toBe("wrong_phase")
    expect(completedFillMarkerStatus(observe([grantFirstArmed]), grantFirstAckHeld, false)).toBe("pending")
  })

  it("throws the closed diagnostic instead of succeeding on an armed marker followed by early settlement", async () => {
    const child = { completedFillMarkers: observe([stopFirstArmed, "COMPLETED_FILL_STOP_SETTLED commit_uncertain"]),
      exitCode: null, signalCode: null } as Child
    await expect(waitCompletedFillMarker(child, stopFirstArmed)).rejects.toThrow("completed_fill_fixture_early_settlement_commit_uncertain")
  })

  it("accepts the receiver's exact receipt-release marker", () => {
    const marker = "REVIEWED_MULTIPART_RECEIPT_RELEASED"
    expect(completedFillMarkerStatus(observe([marker]), marker, false)).toBe("ready")
  })

  it("keeps the ordinary timeout classification when no marker arrives", async () => {
    const child = { completedFillMarkers: observe([]), exitCode: null, signalCode: null } as Child
    await expect(waitCompletedFillMarker(child, stopFirstArmed, 0)).rejects.toThrow("completed_fill_fixture_marker_timeout")
  })
})

async function joinCompletedFillProcess(child: Child | undefined): Promise<boolean> {
  if (!child) return true
  if (!exited(child)) {
    const commandSent = await beforeDeadline(() => writeCompletedFillCommand(child, "shutdown"), Date.now() + 1_000)
      .then(() => true, () => false)
    if (commandSent && await waitExit(child, 10_000)) return child.exitCode === 0
    if (!exited(child)) {
      child.kill("SIGKILL")
      await waitExit(child, 1_000)
    }
    return false
  }
  return child.exitCode === 0
}

describe("completed Fill pre-arm boundary readback", () => {
  async function fixture(order: CompletedFillOrder = "stop-first") {
    const { createSubmitIntent } = await import("@/lib/apply-queue-client")
    const userId = completedFillCandidates[order].userId
    const sessionId = "session", jobId = "job", fillTurnId = "fill-turn", applicationTaskId = "task"
    const receiptId = `application-fill:${applicationTaskId}:${fillTurnId}`, toolCallId = `application-submit:${applicationTaskId}`
    const resourceHash = "a".repeat(64), materialHash = "b".repeat(64), answersHash = "c".repeat(64), nonceHash = "d".repeat(64)
    const expiresAt = new Date("2026-01-01T02:00:00Z"), decidedAt = new Date("2026-01-01T00:00:00Z")
    const consumedAt = new Date("2026-01-01T01:00:00Z"), revision = 1
    const constraintHash = await hashApprovalScope(protocolScope({ userId, sessionId, turnId: fillTurnId, jobId, toolCallId,
      action: "submit_application", resourceHash, materialHash, answersHash, revision, expiresAt }, nonceHash))
    const { payload: intent } = createSubmitIntent({ userId, sessionId, fillTurnId, jobId, applicationTaskId,
      receiptId, constraintHash, operation: "submit", applyUrl: reviewedCompletedFillDestination, personaId: "server-side", resumePath: "" })
    const { submitPayload: _, receiptId: approvalId, ...binding } = intent
    const workerMarkers = createCompletedFillMarkers(), receiverMarkers = createCompletedFillMarkers()
    for (const marker of ["WORKER_READY", "COMPLETED_FILL_CONTROLLER_READY", "COMPLETED_FILL_STOP_SETTLED submission_uncertain"]) {
      captureCompletedFillMarker(workerMarkers, marker, true)
    }
    for (const marker of ["FIXTURE_READY", "REVIEWED_BROWSER_WRITES_SEALED", "REVIEWED_MULTIPART_RECEIVER_ARMED"]) {
      captureCompletedFillMarker(receiverMarkers, marker, true)
    }
    const originalFill: CompletedFillOriginalReceipt = { rootTaskId: "root", revision: 1, leaseVersion: 1,
      completedAt: decidedAt.toISOString(), terminalEventSequence: BigInt(4), stepOrdinal: 1, finalResponseSha256: "e".repeat(64) }
    const witness = { intent, originalFill, workerMarkers, receiverMarkers }
    const approval = { id: receiptId, userId, sessionId, turnId: fillTurnId, taskId: applicationTaskId, jobId, toolCallId,
      type: "submit_application", scopeHash: constraintHash, status: "approved", decidedAt, consumedAt: null, expiresAt, resourceHash,
      materialHash, answersHash, nonceHash, revision, payload: { applicationTaskId, jobId } }
    const queued = { id: "queued", type: "submission_queued", actor: "user", body: "User approved this job for background submission.",
      data: { ...binding, approvalId, receiptId }, createdAt: decidedAt }
    const claimed = { approvals: [approval], consumptions: [], attempts: [], events: [queued] } satisfies NonNullable<CompletedFillPreArmFacts>
    const consumption = { turnId: fillTurnId, taskId: applicationTaskId, itemId: null, causationId: null,
      correlationId: receiptId, idempotencyKey: `approval:${receiptId}:consumed`, actor: "system", sequence: BigInt(5),
      payload: { approvalId, action: "submit_application", scopeHash: constraintHash, revision } }
    const attempt = { id: "attempt", userId, jobId, receiptId, constraintHash, artifactHash: resourceHash,
      state: "reserved", responseRef: null, errorCode: null, createdAt: consumedAt } as const
    const reserved = { approvals: [{ ...approval, status: "consumed", consumedAt }], consumptions: [consumption], attempts: [attempt],
      events: [queued] } satisfies NonNullable<CompletedFillPreArmFacts>
    const executionId = "execution", createdAt = new Date("2026-01-01T01:00:01Z")
    const start = { id: `evt_${executionId}`, type: "submission_execution_started", actor: "worker", body: "Submit execution started",
      data: { ...binding, approvalId, executionId }, createdAt }
    const arm = { id: applicationSubmissionStopEventId({ ...binding, approvalId, receiptId }, "armed"),
      type: "submission_stop_protocol", actor: "worker", body: "Application submission Stop protocol state recorded.", createdAt,
      data: { ...start.data, receiptId, schemaVersion: APPLICATION_SUBMISSION_STOP_PROTOCOL_SCHEMA, stage: "armed" } }
    return { witness, claimed, reserved, armed: { ...reserved, events: [queued, start, arm] }, approval, attempt, consumption, queued, start, arm }
  }

  it.each(completedFillOrders)("binds the early failure to the exact %s witness", async order => {
    const { witness } = await fixture(order)
    expect(hasCompletedFillPreArmWitness(order, witness)).toBe(true)
    expect(hasCompletedFillPreArmWitness(order === "stop-first" ? "grant-first" : "stop-first", witness)).toBe(false)
    captureCompletedFillMarker(witness.workerMarkers, order === "stop-first" ? stopFirstArmed : grantFirstArmed, true)
    expect(hasCompletedFillPreArmWitness(order, witness)).toBe(false)
  })

  it("excludes duplicate, missing, or premature markers", async () => {
    const { witness } = await fixture()
    const workerMarkers = { ...witness.workerMarkers, settlement: { state: "submission_uncertain", count: 2 } } as const
    expect(hasCompletedFillPreArmWitness("stop-first", { ...witness, workerMarkers })).toBe(false)
    const receiverMarkers = createCompletedFillMarkers()
    expect(hasCompletedFillPreArmWitness("stop-first", { ...witness, receiverMarkers })).toBe(false)
    captureCompletedFillMarker(witness.receiverMarkers, "REVIEWED_MULTIPART_RECEIVER_ACCEPTED", true)
    expect(hasCompletedFillPreArmWitness("stop-first", witness)).toBe(false)
  })

  it("distinguishes the three exact persisted boundaries", async () => {
    const { witness, claimed, reserved, armed, attempt } = await fixture()
    await expect(classifyCompletedFillPreArm(witness, claimed)).resolves.toBe("claim_without_reservation")
    await expect(classifyCompletedFillPreArm(witness, reserved)).resolves.toBe("reserved_without_arm_attempt_reserved")
    await expect(classifyCompletedFillPreArm(witness, { ...reserved, attempts: [{ ...attempt, state: "failed", errorCode: "denied" }] }))
      .resolves.toBe("reserved_without_arm_attempt_unknown")
    await expect(classifyCompletedFillPreArm(witness, armed)).resolves.toBe("armed_without_marker")
  })

  it("reports only exact allowlisted error codes from the owned pre-arm attempt", async () => {
    const { witness, reserved, attempt } = await fixture()
    const recognized = ["stale_artifact", "submission_guard_denied", "reviewed_submission_invalid",
      "reviewed_submission_adapter_unavailable", "browser_manual", "browser_412"] as const
    for (const code of recognized) {
      await expect(classifyCompletedFillPreArm(witness, { ...reserved, attempts: [{ ...attempt, state: "failed", errorCode: code }] }))
        .resolves.toBe(`reserved_without_arm_attempt_failed_${code}`)
    }
    for (const code of ["provider_409", "approval_private", "browser_manual ", "browser_manual\nprivate-provider-detail"]) {
      await expect(classifyCompletedFillPreArm(witness, { ...reserved, attempts: [{ ...attempt, state: "failed", errorCode: code }] }))
        .resolves.toBe("reserved_without_arm_attempt_unknown")
    }
  })

  it("fails closed on missing, conflicting, duplicate or out-of-order evidence", async () => {
    const { witness, claimed, reserved, armed, approval, attempt, consumption, queued, start, arm } = await fixture()
    const { receiptId: _, ...withoutReceipt } = queued.data
    const invalid: CompletedFillPreArmFacts[] = [
      { ...claimed, events: [{ ...queued, data: withoutReceipt }] },
      { ...claimed, events: [{ ...queued, data: { ...queued.data, receiptId: "other-receipt" } }] },
      null,
      { ...claimed, approvals: [] },
      { ...claimed, approvals: [approval, approval] },
      { ...claimed, approvals: [{ ...approval, userId: "foreign-owner" }] },
      { ...claimed, approvals: [{ ...approval, answersHash: "f".repeat(64) }] },
      { ...claimed, events: [queued, queued] },
      { ...claimed, consumptions: [consumption] },
      { ...claimed, events: armed.events },
      { ...reserved, attempts: [attempt, { ...attempt, receiptId: "other-receipt" }] },
      { ...reserved, attempts: [{ ...attempt, userId: "foreign-owner" }] },
      { ...reserved, attempts: [{ ...attempt, state: "submitted" }] },
      { ...reserved, attempts: [{ ...attempt, state: "failed", errorCode: " " }] },
      { ...reserved, attempts: [{ ...attempt, errorCode: "stale_artifact" }] },
      { ...reserved, attempts: [{ ...attempt, createdAt: new Date(0) }] },
      { ...reserved, attempts: [] },
      { ...reserved, consumptions: [consumption, consumption] },
      { ...reserved, consumptions: [{ ...consumption, sequence: witness.originalFill.terminalEventSequence }] },
      { ...reserved, events: [queued, start] },
      { ...reserved, events: [queued, arm] },
      { ...armed, events: [queued, start, arm, arm] },
      { ...armed, events: [queued, start, { ...arm, data: { ...arm.data, stage: "dispatch_granted" } }] },
      { ...armed, events: [queued, start, { ...arm, data: { ...arm.data, executionId: "different-execution" } }] },
      { ...armed, events: [queued, start, { ...arm, id: "wrong-arm-id" }] },
      { ...armed, events: [queued, start, { ...arm, createdAt: attempt.createdAt }] },
      { ...armed, events: [...armed.events, { ...start, type: "submission_execution_settled" }] },
    ]
    for (const facts of invalid) {
      await expect(classifyCompletedFillPreArm(witness, facts)).resolves.toBe("unknown")
    }
  })
})

async function liveCompletedFillJob(queue: InstanceType<typeof Queue>, intent?: PersistedCompletedFillIntent) {
  const jobs = await queue.getJobs(liveApplyStates, 0, 1)
  const job = jobs[0]
  if (jobs.length > 1 || (job && (!intent || job.id !== intent.workerTaskId
    || !isDeepStrictEqual(job.data, intent.submitPayload)))) throw new Error("completed_fill_fixture_queue_conflict")
  return job
}

async function assertEgressBlocked(): Promise<void> {
  if (!enabled) return
  for (const host of ["1.1.1.1", "2606:4700:4700::1111"]) {
    await new Promise<void>((resolveProbe, rejectProbe) => {
      const socket = connectSocket({ host, port: 443, ...(host.includes(":") ? { family: 6 } : { family: 4 }) })
      const finish = (error?: Error) => { socket.destroy(); error ? rejectProbe(error) : resolveProbe() }
      socket.once("connect", () => finish(new Error(`external egress unexpectedly succeeded for ${host}`)))
      socket.once("error", () => finish())
      socket.setTimeout(2_000, () => finish())
    })
  }
}

function spawnFixture(mode: "site" | "worker" | "reviewed-browser-probe" | "reviewed-submit-worker" | "reviewed-pre-intent-worker"
  | "reviewed-completed-fill-worker", order?: CompletedFillOrder): Child {
  if ((mode === "reviewed-completed-fill-worker") !== (order !== undefined)) throw new Error("completed_fill_fixture_mode_unavailable")
  if (order) assertCompletedFillIntegrationGuard()
  const fixtureEnvironment: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: process.env.NODE_ENV ?? "test",
    DATABASE_URL: order ? process.env.COMPLETED_FILL_ORDINARY_WORKER_DATABASE_URL! : databaseUrl!,
    AGENT_RUNTIME_PG_TEST_URL: databaseUrl!,
    REDIS_URL: redisUrl!, AGENT_TURN_REDIS_TEST_URL: redisUrl!,
    AGENT_RUNTIME_PG_TEST_DISPOSABLE: "true", AGENT_RUNTIME_PG_TEST_REQUIRED: "true",
    AGENT_TURN_REDIS_TEST_DISPOSABLE: "true", RUN_AGENT_TURN_REDIS_INTEGRATION: "1",
    AGENT_REVIEWED_APPLICATION_REVIEW_ISSUANCE_DIAGNOSTICS: mode === "worker" ? "1" : "0",
    CLOAK_PROXY_URL: "http://127.0.0.1:9443", APPLICATION_TASK_FULL_LOOP_SOCKET_PATH: socketPath,
    APPLICATION_TASK_FULL_LOOP_REVIEWED_FILL_SOCKET_PATH: reviewedBridgeSocket,
    APPLICATION_TASK_FULL_LOOP_STAGE_OBSERVER_TEST: mode === "worker" ? "true" : "false",
    BULLMQ_STALLED_INTERVAL_MS: "30000",
    ...(mode !== "site" ? {
      APPLICATION_TASK_FULL_LOOP_USER_ID: order ? completedFillCandidates[order].userId
        : mode === "reviewed-submit-worker" ? multipartCandidate.userId
          : mode === "reviewed-pre-intent-worker" ? preIntentCandidate.userId : ids.user,
    } : {}),
    ...(order ? { PGAPPNAME: workerApplicationName(order) } : {}),
    ...(order ? {
      ENABLE_COMPLETED_FILL_PRIVATE_WORKER: "1",
      COMPLETED_FILL_ORDINARY_WORKER_DATABASE_URL: process.env.COMPLETED_FILL_ORDINARY_WORKER_DATABASE_URL!,
      COMPLETED_FILL_PRIVATE_WORKER_DATABASE_URL: process.env.COMPLETED_FILL_PRIVATE_WORKER_DATABASE_URL!,
    } : {}),
  }
  delete fixtureEnvironment.RLS_TENANT_CONTEXT_KEY_ID
  delete fixtureEnvironment.RLS_TENANT_CONTEXT_SIGNING_KEY
  if (fixtureEnvironment.RLS_TENANT_CONTEXT_KEY_ID !== undefined
    || fixtureEnvironment.RLS_TENANT_CONTEXT_SIGNING_KEY !== undefined) {
    throw new Error("tenant_context_signing_key_fixture_isolation_failed")
  }
  const child = spawn(process.execPath, ["--import", "tsx", fixturePath, mode], {
    cwd: workerCwd,
    env: fixtureEnvironment,
    stdio: ["pipe", "pipe", "pipe"],
  }) as Child
  Object.defineProperties(child, {
    lines: { value: [] }, errors: { value: [] }, runtimeObservationLines: { value: [] },
    completedFillMarkers: { value: createCompletedFillMarkers() },
  })
  for (const [stream, target] of [[child.stdout, child.lines], [child.stderr, child.errors]] as const) {
    let pending = ""
    stream?.setEncoding("utf8")
    stream?.on("data", chunk => {
      pending += String(chunk)
      const parts = pending.split("\n")
      pending = parts.pop() ?? ""
      const lines = parts.map(line => line.trim()).filter(Boolean)
      target.push(...lines)
      for (const line of lines) {
        const stdout = target === child.lines
        captureCompletedFillMarker(child.completedFillMarkers, line, stdout)
        if (stdout) captureMultipartRuntimeObservationLine(child.runtimeObservationLines, line)
      }
    })
  }
  return child
}

function exited(child: Child): boolean { return child.exitCode !== null || child.signalCode !== null }

function childSummary(child: Child) {
  return {
    exitCode: child.exitCode,
    signalCode: child.signalCode,
    stdoutLineCount: child.lines.length,
    stderrLineCount: child.errors.length,
  }
}

function fixtureStatsSummary(stats: FixtureStats) {
  return {
    submitCount: stats.submitCount,
    blockedCount: stats.blocked.length,
    requestCount: stats.requests.length,
    browserTrace: stats.browserTrace,
    browserProgress: stats.browserProgress,
  }
}

function applicationFillExecutorTraces(child: Child | undefined): Array<ApplicationFillExecutorTrace | { traceInvalid: true }> {
  const prefix = "APPLICATION_FILL_EXEC_TRACE "
  const traces: Array<ApplicationFillExecutorTrace | { traceInvalid: true }> = []
  for (const line of child?.lines ?? []) {
    if (!line.startsWith(prefix)) continue
    try {
      const row = jsonRecord(JSON.parse(line.slice(prefix.length)))
      if (!row) {
        traces.push({ traceInvalid: true })
        continue
      }
      const attemptCount = row.attemptCount
      const executorInvocationOrdinal = row.executorInvocationOrdinal
      const elapsedMs = row.elapsedMs
      const booleans = [row.returned, row.threw, row.statusCompleted, row.statusWaiting, row.statusWaitingForUser,
        row.statusFailed, row.failureReasonLeaseLost, row.leaseSignalAbortedAtStart, row.leaseSignalAbortedAtEnd]
      if (!(attemptCount === null || typeof attemptCount === "number" && Number.isSafeInteger(attemptCount) && attemptCount >= 1)
        || typeof executorInvocationOrdinal !== "number" || !Number.isSafeInteger(executorInvocationOrdinal) || executorInvocationOrdinal < 1
        || typeof elapsedMs !== "number" || !Number.isSafeInteger(elapsedMs) || elapsedMs < 0
        || booleans.some(value => typeof value !== "boolean")) {
        traces.push({ traceInvalid: true })
        continue
      }
      traces.push({
        attemptCount, executorInvocationOrdinal, elapsedMs,
        returned: row.returned === true,
        threw: row.threw === true,
        statusCompleted: row.statusCompleted === true,
        statusWaiting: row.statusWaiting === true,
        statusWaitingForUser: row.statusWaitingForUser === true,
        statusFailed: row.statusFailed === true,
        failureReasonLeaseLost: row.failureReasonLeaseLost === true,
        leaseSignalAbortedAtStart: row.leaseSignalAbortedAtStart === true,
        leaseSignalAbortedAtEnd: row.leaseSignalAbortedAtEnd === true,
      })
    } catch {
      traces.push({ traceInvalid: true })
    }
  }
  return traces.slice(-12)
}

function applicationFillStageTraces(child: Child | undefined): Array<ApplicationFillStageTrace | { traceInvalid: true }> {
  const prefix = "APPLICATION_FILL_STAGE_TRACE ", keys = ["entryValidation", "waitPersistence", "completion", "accepted", "rejected", "waiting", "completed", "stale", "conflict", "failed", "cancelled", "unavailable", "leaseLost", "signalAborted"]
  const staleGates = ["lease_input_invalid", "session_scope", "turn_row_unavailable", "turn_status_queued", "turn_status_interrupted", "turn_status_terminal", "turn_status_other", "child_lease_fence", "application_task_scope"]
  const traces: Array<ApplicationFillStageTrace | { traceInvalid: true }> = []
  for (const line of child?.lines ?? []) {
    if (!line.startsWith(prefix)) continue
    try {
      const row = jsonRecord(JSON.parse(line.slice(prefix.length)))
      if (!row) {
        traces.push({ traceInvalid: true })
        continue
      }
      const hasStaleGate = Object.prototype.hasOwnProperty.call(row, "staleGate"), expectedKeys = [...keys, ...(hasStaleGate ? ["staleGate"] : [])]
      if (Object.keys(row).sort().join(",") !== expectedKeys.sort().join(",") || keys.some(key => typeof row[key] !== "boolean")
        || (hasStaleGate && (typeof row.staleGate !== "string" || !staleGates.includes(row.staleGate) || row.completion !== true || row.stale !== true))
        || (row.completion === true && row.stale === true && !hasStaleGate)) {
        traces.push({ traceInvalid: true })
        continue
      }
      traces.push({ ...Object.fromEntries(keys.map(key => [key, row[key] === true])), ...(hasStaleGate ? { staleGate: row.staleGate as ApplicationFillCompletionStaleGate } : {}) } as ApplicationFillStageTrace)
    } catch { traces.push({ traceInvalid: true }) }
  }
  return traces.slice(-24)
}

const APPLICATION_FILL_STALE_GATES: readonly ApplicationFillCompletionStaleGate[] = [
  "lease_input_invalid", "session_scope", "turn_row_unavailable", "turn_status_queued", "turn_status_interrupted",
  "turn_status_terminal", "turn_status_other", "child_lease_fence", "application_task_scope",
]

describe("ApplicationTask full-loop stage trace parser", () => {
  it.each(APPLICATION_FILL_STALE_GATES)("accepts the sanitized %s category", staleGate => {
    const trace: ApplicationFillStageTrace = {
      entryValidation: false, waitPersistence: false, completion: true,
      accepted: false, rejected: false, waiting: false, completed: false, stale: true,
      conflict: false, failed: false, cancelled: false, unavailable: false,
      leaseLost: true, signalAborted: false, staleGate,
    }
    const child = { lines: [`APPLICATION_FILL_STAGE_TRACE ${JSON.stringify(trace)}`] } as unknown as Child
    expect(applicationFillStageTraces(child)).toEqual([trace])
  })

  it("rejects an unlisted stale category", () => {
    const trace = {
      entryValidation: false, waitPersistence: false, completion: true,
      accepted: false, rejected: false, waiting: false, completed: false, stale: true,
      conflict: false, failed: false, cancelled: false, unavailable: false,
      leaseLost: true, signalAborted: false, staleGate: "unlisted_category",
    }
    const child = { lines: [`APPLICATION_FILL_STAGE_TRACE ${JSON.stringify(trace)}`] } as unknown as Child
    expect(applicationFillStageTraces(child)).toEqual([{ traceInvalid: true }])
  })
})

describe("ApplicationTask submit outbox diagnostic classifier", () => {
  it("preserves only fixed allowlisted outbox categories", () => {
    for (const category of SAFE_SUBMIT_OUTBOX_ERROR_CATEGORIES) {
      expect(diagnosticSubmitOutboxErrorCategory(category)).toBe(category)
    }
  })

  it("uses none for absent errors and other for unlisted values", () => {
    expect(diagnosticSubmitOutboxErrorCategory(null)).toBe("none")
    expect(diagnosticSubmitOutboxErrorCategory(undefined)).toBe("none")
    expect(diagnosticSubmitOutboxErrorCategory("unlisted_outbox_detail")).toBe("other")
    expect(diagnosticSubmitOutboxErrorCategory("terminal:unlisted_detail")).toBe("other")
    expect(diagnosticSubmitOutboxErrorCategory({ message: "raw error detail" })).toBe("other")
  })
})

describe("ApplicationTask submission attempt diagnostic classifier", () => {
  it("preserves only fixed allowlisted attempt error codes", () => {
    for (const errorCode of SAFE_SUBMISSION_ATTEMPT_ERROR_CODES) {
      expect(diagnosticSubmissionAttemptErrorCode(errorCode)).toBe(errorCode)
    }
  })

  it("uses null for absent errors and other for unlisted values", () => {
    expect(diagnosticSubmissionAttemptErrorCode(null)).toBeNull()
    expect(diagnosticSubmissionAttemptErrorCode(undefined)).toBeNull()
    expect(diagnosticSubmissionAttemptErrorCode("unlisted_attempt_detail")).toBe("other")
    expect(diagnosticSubmissionAttemptErrorCode({ message: "raw error detail" })).toBe("other")
  })
})

async function waitLine(child: Child, expected: string, timeoutMs = 30_000): Promise<string> {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const line = child.lines.find(value => value === expected || value.startsWith(`${expected} `))
    if (line) return line
    if (exited(child)) throw new Error(`Fixture exited before ${expected}; child=${JSON.stringify(childSummary(child))}`)
    await delay(25)
  }
  throw new Error(`Fixture line ${expected} missing; child=${JSON.stringify(childSummary(child))}`)
}

async function waitExit(child: Child, timeoutMs: number): Promise<boolean> {
  if (exited(child)) return true
  return new Promise(resolveExit => {
    const timer = setTimeout(() => resolveExit(false), timeoutMs)
    child.once("exit", () => { clearTimeout(timer); resolveExit(true) })
  })
}

async function stopFixture(child: Child | undefined): Promise<void> {
  if (!child || exited(child)) return
  child.stdin?.write("shutdown\n")
  if (!await waitExit(child, 10_000)) {
    child.kill("SIGKILL")
    if (!await waitExit(child, 1_000)) throw new Error("Fixture did not shut down cleanly")
    return
  }
  if (child.exitCode !== 0) throw new Error(`Fixture exited with nonzero status; child=${JSON.stringify(childSummary(child))}`)
}

const REVIEWED_PRE_INTENT_SHUTDOWN = [
  ["wakeups_close", "REVIEWED_PRE_INTENT_WAKEUPS_CLOSED"],
  ["submit_publisher_close", "REVIEWED_PRE_INTENT_SUBMIT_PUBLISHER_CLOSED"],
  ["runtime_close", "REVIEWED_PRE_INTENT_PRODUCERS_STOPPED"],
  ["resources_close", "REVIEWED_PRE_INTENT_WORKER_DRAINED"],
] as const
type ReviewedPreIntentShutdownFailure = (typeof REVIEWED_PRE_INTENT_SHUTDOWN)[number][0] | "worker_exit"

async function stopReviewedPreIntentFixture(child: Child): Promise<ReviewedPreIntentShutdownFailure | null> {
  const input = child.stdin
  const deadlineAt = Date.now() + 30_000
  let stage: ReviewedPreIntentShutdownFailure = "worker_exit"
  let inputFailed = false
  try {
    if (!input || input.destroyed || input.writableEnded || exited(child)) return stage
    input.on("error", () => { inputFailed = true })
    input.write("quiesce-reviewed-pre-intent\n")
    for (const [nextStage, marker] of REVIEWED_PRE_INTENT_SHUTDOWN) {
      stage = nextStage
      await waitLine(child, marker, deadlineAt - Date.now())
    }
    stage = "worker_exit"
    if (inputFailed || input.destroyed || input.writableEnded || exited(child)) return stage
    input.end()
    if (!await waitExit(child, Math.max(0, deadlineAt - Date.now()))) return stage
    return child.exitCode === 0 && !inputFailed ? null : stage
  } catch {
    return stage
  } finally {
    if (!exited(child)) {
      child.kill("SIGKILL")
      await waitExit(child, 1_000)
    }
  }
}

async function signedBearer(userId: string): Promise<string> {
  return new SignJWT({ authVersion: 1 }).setProtectedHeader({ alg: "HS256" })
    .setIssuer(EXTENSION_TOKEN_ISSUER).setAudience(EXTENSION_TOKEN_AUDIENCE)
    .setSubject(userId).setIssuedAt().setExpirationTime("5m").sign(getAuthJwtSecret())
}

function apiRequest(path: string, token: string, method: "GET" | "PATCH" | "POST", body?: unknown): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
}

async function jsonResponse(response: Response): Promise<Record<string, unknown>> {
  const value: unknown = await response.json()
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON API response")
  return value as Record<string, unknown>
}

/** Forward the real publisher request over the existing protected runner's Unix socket. */
async function startReviewedBridge(): Promise<void> {
  const { db } = await import("@/lib/db")
  reviewedRouteDb = db
  await requireTaggedConnection(db, webApplicationName)
  const { POST } = await import("@/app/api/internal/agent-runtime/reviewed-fill/route")
  const route = "/api/internal/agent-runtime/reviewed-fill"
  let dropped = false
  const server = createServer((incoming, outgoing) => {
    void (async () => {
      if (incoming.method !== "POST" || incoming.url !== route) { outgoing.writeHead(404).end(); return }
      const chunks: Buffer[] = []
      let total = 0
      for await (const chunk of incoming) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        total += bytes.byteLength
        if (total > 1_024) { outgoing.writeHead(413).end(); return }
        chunks.push(bytes)
      }
      const rawBody = Buffer.concat(chunks).toString("utf8")
      const outboxId = jsonString(JSON.parse(rawBody), "outboxId")
      if (outboxId && !reviewedOwnerLookupControls) {
        reviewedOwnerLookupControls = await verifyReviewedOwnerLookupBoundaries(outboxId)
      }
      const secret = incoming.headers["x-agent-worker-secret"]
      const response = await POST(new NextRequest(`http://localhost${route}`, {
        method: "POST", body: rawBody, headers: { "content-type": "application/json", "x-agent-worker-secret": typeof secret === "string" ? secret : "" },
      }))
      const body = await response.text()
      const status = response.status === 200 ? jsonString(JSON.parse(body), "status") ?? null : null
      const owner = status === "queued" && !dropped && outboxId
        ? await testDb.agentOutbox.findUnique({ where: { id: outboxId }, select: { aggregateId: true } }) : null
      const lost = owner?.aggregateId === `full-loop-reviewed-session-${runId}-positive`
      if (outboxId && reviewedBridgeAttempts.length < 256) reviewedBridgeAttempts.push({ outboxId, status, lost })
      if (lost) { dropped = true; outgoing.destroy(); return }
      outgoing.writeHead(response.status, { "content-type": "application/json" }).end(body)
    })().catch(() => { if (!outgoing.destroyed) outgoing.writeHead(500).end() })
  })
  reviewedBridge = server
  await new Promise<void>((ready, reject) => {
    server.once("error", reject)
    server.listen(reviewedBridgeSocket, () => { server.off("error", reject); ready() })
  })
}

async function stopReviewedBridge(): Promise<void> {
  if (reviewedBridge?.listening) {
    reviewedBridge.closeAllConnections()
    await new Promise<void>((done, reject) => reviewedBridge!.close(error => error ? reject(error) : done()))
  }
  await unlink(reviewedBridgeSocket).catch(() => undefined)
  await reviewedRouteDb?.$disconnect()
}

async function verifyReviewedOwnerLookupBoundaries(outboxId: string): Promise<Record<string, boolean>> {
  if (!reviewedRouteDb) throw new Error("reviewed_owner_lookup_connection_unavailable")
  type IdentityRow = { backend_pid: number; transaction_id: string; database_name: string; session_user: string; active_role: string }
  type OwnerRow = { user_id: string; auth_version: number }
  const withCandidate = <T>(work: (tx: Prisma.TransactionClient, identity: TenantDatabaseIdentity) => Promise<T>) =>
    reviewedRouteDb!.$transaction(async tx => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE "applymate_candidate"')
      const rows = await tx.$queryRaw<IdentityRow[]>`SELECT pg_backend_pid() AS backend_pid,
        txid_current()::text AS transaction_id, current_database()::text AS database_name,
        session_user::text AS session_user, current_setting('role', true) AS active_role`
      if (rows.length !== 1 || !rows[0]) throw new Error("reviewed_owner_lookup_identity_unavailable")
      const row = rows[0]
      return work(tx, { backendPid: row.backend_pid, transactionId: row.transaction_id,
        databaseName: row.database_name, sessionUser: row.session_user, activeRole: row.active_role })
    })
  const resolve = (tx: Prisma.TransactionClient, id: string) => tx.$queryRaw<OwnerRow[]>`
    SELECT user_id, auth_version FROM app_private.resolve_reviewed_fill_handoff_owner(${id})`
  const bindProof = async (tx: Prisma.TransactionClient, proof: { payload: string; signature: string } | null) => {
    await tx.$executeRaw`SELECT set_config('app.reviewed_fill_owner_lookup_proof', ${proof?.payload ?? ""}, true)`
    await tx.$executeRaw`SELECT set_config('app.reviewed_fill_owner_lookup_signature', ${proof?.signature ?? ""}, true)`
  }
  const owner = await testDb.user.findUniqueOrThrow({ where: { id: ids.user }, select: { authVersion: true } })
  const fakeGuc = await withCandidate(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.user_id', ${ids.foreignUser}, true)`
    return (await resolve(tx, outboxId)).length === 0
  })
  const forgedRegistration = await withCandidate(async (tx, identity) => {
    await bindProof(tx, await createTenantContextProof(ids.user, owner.authVersion, identity))
    await tx.$executeRaw`SELECT set_config('app.user_id', ${ids.foreignUser}, true)`
    const rows = await tx.$queryRaw<Array<{ registered: boolean }>>`
      SELECT app_private.register_reviewed_fill_handoff_owner(${outboxId}) AS registered`
    return rows.length === 1 && rows[0]?.registered === false
  })
  const wrongPurpose = await withCandidate(async (tx, identity) => {
    await bindProof(tx, await createTenantContextProof(ids.user, owner.authVersion, identity))
    return (await resolve(tx, outboxId)).length === 0
  })
  const authenticatedGucProof = await withCandidate(async (tx, identity) => {
    await bindProof(tx, await createReviewedFillOwnerLookupProof(outboxId, identity))
    await tx.$executeRaw`SELECT set_config('app.user_id', ${ids.foreignUser}, true)`
    return (await resolve(tx, outboxId)).length === 0
  })
  const wrongOutbox = await withCandidate(async (tx, identity) => {
    await bindProof(tx, await createReviewedFillOwnerLookupProof(outboxId, identity))
    return (await resolve(tx, `${outboxId}-other`)).length === 0
  })
  const badSignature = await withCandidate(async (tx, identity) => {
    const proof = await createReviewedFillOwnerLookupProof(outboxId, identity)
    await bindProof(tx, proof && { ...proof, signature: `${proof.signature[0] === "0" ? "1" : "0"}${proof.signature.slice(1)}` })
    return (await resolve(tx, outboxId)).length === 0
  })
  const expired = await withCandidate(async (tx, identity) => {
    await bindProof(tx, await createReviewedFillOwnerLookupProof(outboxId, identity, Date.now() - 60_000))
    return (await resolve(tx, outboxId)).length === 0
  })
  const oldTransactionProof = await withCandidate(async (_tx, identity) =>
    createReviewedFillOwnerLookupProof(outboxId, identity))
  const staleTransaction = await withCandidate(async tx => {
    await bindProof(tx, await oldTransactionProof)
    return (await resolve(tx, outboxId)).length === 0
  })
  const deferred = <T,>() => {
    let resolve!: (value: T) => void
    const promise = new Promise<T>(done => { resolve = done })
    return { promise, resolve }
  }
  const proofReady = deferred<Awaited<ReturnType<typeof createReviewedFillOwnerLookupProof>>>()
  const concurrentStart = deferred<void>()
  const concurrentReplayReady = deferred<void>()
  const singleUse = withCandidate(async (tx, identity) => {
    const proof = await createReviewedFillOwnerLookupProof(outboxId, identity)
    proofReady.resolve(proof)
    if (!proof) return false
    await bindProof(tx, proof)
    await concurrentStart.promise
    const results = await Promise.all([resolve(tx, outboxId), resolve(tx, outboxId)])
    const accepted = results.filter(rows => rows.length === 1 && rows[0]?.user_id === ids.user
      && rows[0]?.auth_version === owner.authVersion)
    return accepted.length === 1 && results.filter(rows => rows.length === 0).length === 1
  }).catch(() => {
    proofReady.resolve(null)
    concurrentReplayReady.resolve(undefined)
    return false
  })
  const crossTransactionReplay = withCandidate(async tx => {
    await bindProof(tx, await proofReady.promise)
    concurrentReplayReady.resolve(undefined)
    await concurrentStart.promise
    return (await resolve(tx, outboxId)).length === 0
  }).catch(() => {
    concurrentReplayReady.resolve(undefined)
    return false
  })
  await concurrentReplayReady.promise
  concurrentStart.resolve(undefined)
  const [singleUseAccepted, crossTransactionReplayRejected] = await Promise.all([singleUse, crossTransactionReplay])
  const concurrentReplay = singleUseAccepted && crossTransactionReplayRejected
  const acl = await testDb.$queryRaw<Array<{ owner_table_denied: boolean; nonce_table_denied: boolean }>>`
    SELECT NOT has_table_privilege('applymate_full_loop_web', 'app_private.reviewed_fill_handoff_owners', 'SELECT') AS owner_table_denied,
      NOT has_table_privilege('applymate_full_loop_web', 'app_private.reviewed_fill_handoff_lookup_nonces', 'SELECT') AS nonce_table_denied`
  return { fakeGuc, forgedRegistration, wrongPurpose, authenticatedGucProof, wrongOutbox, badSignature, expired, staleTransaction, concurrentReplay,
    ownerTableDenied: acl[0]?.owner_table_denied === true, nonceTableDenied: acl[0]?.nonce_table_denied === true }
}

async function seedCandidate({ userId, resumeId, email } = { userId: ids.user, resumeId: ids.resume, email: candidateEmail }) {
  if (!createdUsers.includes(userId)) {
    await testDb.user.create({ data: {
      id: userId, email, name: candidateName, plan: "pro", phone: "+353000000000", location: "Dublin",
      personaFields: [{ key: "firstName", value: "A" }, { key: "lastName", value: "B" }],
    } })
    createdUsers.push(userId)
    return testDb.resume.create({ data: {
      id: resumeId, userId, name: "Synthetic Resume", isDefault: true,
      content: { basics: { name: candidateName, email }, experience: [], education: [], skills: [] },
    } })
  }
  return testDb.resume.findUniqueOrThrow({ where: { id: resumeId, userId } })
}

async function answerResumeFailureCategory(response: Response): Promise<string> {
  try {
    const error = (await jsonResponse(response.clone())).error
    if (typeof error !== "string") return "unclassified"
    switch (error) {
      case "A complete job description is required before materials can be generated.": return "job_description_required"
      case "Application fill materials are unavailable for this task": return "command_preflight_materials_unavailable"
      case "Agent session is no longer waiting for user input": return "session_status_compare_and_set"
      case "Application fill attempt was claimed by another request": return "application_task_claim_compare_and_set"
      case "Application task is not ready to resume after persisted user answers": return "resume_task_not_ready"
      case "Application task is not waiting for persisted form answers": return "resume_answers_not_ready"
      case "The bound fill Turn has no durable form-answer wait": return "resume_wait_missing"
      case "Persist form answers for this wait before resuming": return "resume_answer_event_missing"
      case "The bound fill Turn is not durably waiting for user input": return "resume_turn_not_waiting"
      case "The prior fill Turn still owns an active execution lease": return "resume_turn_lease_active"
      case "The application filler must be durably waiting with no live browser lease": return "resume_filler_not_waiting"
      default: return "unclassified"
    }
  } catch {
    return "invalid_error_response"
  }
}

async function waitForTask(predicate: (task: ApplicationTaskRow) => boolean, timeoutMs = 120_000): Promise<ApplicationTaskRow> {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const task = await testDb.applicationTask.findUnique({ where: { id: gateTaskId! } }) as ApplicationTaskRow | null
    if (task && predicate(task)) return task
    if (worker && exited(worker)) throw new Error(`Worker exited while waiting for task state; child=${JSON.stringify(childSummary(worker))}`)
    await delay(100)
  }
  const current = await testDb.applicationTask.findUnique({ where: { id: gateTaskId! } })
  let diagnostics: string
  try { diagnostics = JSON.stringify(await taskRuntimeDiagnostics(current as ApplicationTaskRow | null)) }
  catch { diagnostics = "diagnostics_unavailable" }
  throw new Error(`ApplicationTask state timeout: ${diagnostics}`)
}

async function waitForSubmissionTerminalProof(expected: {
  taskId: string
  userId: string
  jobId: string
  sessionId: string
  fillTurnId: string
  workerTaskId: string
  approvalId: string
  constraintHash: unknown
}, timeoutMs = 120_000) {
  const until = Date.now() + timeoutMs
  let latestCount = 0
  while (Date.now() < until) {
    const proofs = await testDb.applicationTaskEvent.findMany({ where: {
      taskId: expected.taskId, type: "submission_terminal_observed", actor: "worker",
    }, select: { id: true, taskId: true, type: true, actor: true, data: true } })
    latestCount = proofs.length
    const proof = proofs[0]
    const data = jsonRecord(proof?.data)
    const attemptsMade = data?.attemptsMade
    const attempts = data?.attempts
    const exactProof = proofs.length === 1 && proof?.taskId === expected.taskId
      && proof.type === "submission_terminal_observed" && proof.actor === "worker"
      && data?.applicationTaskId === expected.taskId && data.userId === expected.userId
      && data.jobId === expected.jobId && data.sessionId === expected.sessionId
      && data.fillTurnId === expected.fillTurnId && data.workerTaskId === expected.workerTaskId
      && data.approvalId === expected.approvalId && data.receiptId === expected.approvalId
      && data.constraintHash === expected.constraintHash
      && (data.terminalState === "completed" || data.terminalState === "failed")
      && typeof attemptsMade === "number" && Number.isSafeInteger(attemptsMade) && attemptsMade >= 0
      && typeof attempts === "number" && Number.isSafeInteger(attempts) && attempts >= 1
      && (data.terminalState !== "failed" || attemptsMade >= attempts)
    if (exactProof) return proofs
    await delay(100)
  }
  throw new Error(`Timed out waiting for one exact Worker submission terminal proof; count=${latestCount}`)
}

async function readMultipartSubmissionTerminalDiagnostic(expected: {
  taskId: string; userId: string; jobId: string; sessionId: string; fillTurnId: string; workerTaskId: string; approvalId: string
  captureStatus: string
}) {
  try {
    const [task, attempts, terminalProofs, job] = await Promise.all([
      testDb.applicationTask.findFirst({ where: { id: expected.taskId, userId: expected.userId, jobId: expected.jobId,
        sessionId: expected.sessionId, fillTurnId: expected.fillTurnId, workerTaskId: expected.workerTaskId },
        select: { status: true, checkpoint: true } }),
      testDb.submissionAttempt.findMany({ where: { receiptId: expected.approvalId, userId: expected.userId, jobId: expected.jobId },
        take: 2, select: { state: true, errorCode: true, responseRef: true } }),
      testDb.applicationTaskEvent.findMany({ where: { taskId: expected.taskId, type: "submission_terminal_observed", actor: "worker" },
        take: 2, select: { id: true } }),
      applyQueue?.getJob(expected.workerTaskId),
    ])
    const attempt = attempts.length === 1 ? attempts[0] : null
    const queueState = job ? await job.getState() : null
    const queuePayload = jsonRecord(job?.data)
    const counter = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null
    return {
      task: task ? { status: multipartDiagnosticState(task.status, ["queued", "filling", "waiting_for_authorization", "waiting_for_user", "submitted", "failed"]),
        checkpoint: multipartDiagnosticState(task.checkpoint, ["queued", "form_filled", "submission_authorized", "submission_request_started", "submission_uncertain", "submission_verified", "user_takeover", "failed"]) }
        : "missing",
      captureStatus: multipartDiagnosticState(expected.captureStatus,
        ["bound", "attachment_unavailable", "attachment_mismatch", "headers_unavailable", "length_mismatch", "first_name_mismatch", "missing", "ambiguous", "other"]),
      attemptCount: attempts.length,
      attempt: attempt ? { state: multipartDiagnosticState(attempt.state, ["reserved", "submitted", "failed"]),
        errorCode: diagnosticSubmissionAttemptErrorCode(attempt.errorCode) ?? "none", responseRefPresent: attempt.responseRef !== null } : null,
      terminalProofCount: terminalProofs.length,
      queue: job ? { exactBinding: job.id === expected.workerTaskId && queuePayload?.applicationTaskId === expected.taskId
          && queuePayload.userId === expected.userId && queuePayload.jobId === expected.jobId
          && queuePayload.sessionId === expected.sessionId && queuePayload.fillTurnId === expected.fillTurnId
          && queuePayload.receiptId === expected.approvalId && queuePayload.operation === "submit",
        state: multipartDiagnosticState(queueState, ALL_QUEUE_STATES), attemptsMade: counter(job.attemptsMade), attemptsStarted: counter(job.attemptsStarted) }
        : "missing",
    }
  } catch { return { state: "unavailable" as const } }
}

const SAFE_MULTIPART_CAPTURE_STATUSES = ["REVIEWED_MULTIPART_CAPTURE bound", "REVIEWED_MULTIPART_CAPTURE attachment_unavailable",
  "REVIEWED_MULTIPART_CAPTURE attachment_mismatch", "REVIEWED_MULTIPART_CAPTURE headers_unavailable",
  "REVIEWED_MULTIPART_CAPTURE length_mismatch", "REVIEWED_MULTIPART_CAPTURE first_name_mismatch"] as const

function safeMultipartCaptureStatus(lines: readonly string[]): string {
  const captures = lines.filter(line => line.startsWith("REVIEWED_MULTIPART_CAPTURE "))
  if (captures.length === 0) return "missing"
  if (captures.length !== 1) return "ambiguous"
  const status = captures[0]!
  return SAFE_MULTIPART_CAPTURE_STATUSES.includes(status as typeof SAFE_MULTIPART_CAPTURE_STATUSES[number])
    ? status.slice("REVIEWED_MULTIPART_CAPTURE ".length) : "other"
}

async function waitForMultipartSubmissionOutcome(expected: {
  taskId: string; userId: string; jobId: string; sessionId: string; fillTurnId: string; workerTaskId: string
  approvalId: string; constraintHash: string
}, outcome: "submitted" | "manual", timeoutMs = 120_000): Promise<void> {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const [task, attempts] = await Promise.all([
      testDb.applicationTask.findFirst({ where: { id: expected.taskId, userId: expected.userId, jobId: expected.jobId,
        sessionId: expected.sessionId, fillTurnId: expected.fillTurnId, workerTaskId: expected.workerTaskId },
        select: { status: true, checkpoint: true, workerTaskId: true, fillTurnId: true } }),
      testDb.submissionAttempt.findMany({ where: { receiptId: expected.approvalId, userId: expected.userId, jobId: expected.jobId },
        take: 2, select: { state: true, errorCode: true, responseRef: true, constraintHash: true } }),
    ])
    const attempt = attempts.length === 1 ? attempts[0] : null
    if (!task || !attempt) { await delay(100); continue }
    const exactScope = task.workerTaskId === expected.workerTaskId && task.fillTurnId === expected.fillTurnId
      && attempt.constraintHash === expected.constraintHash
    if (exactScope && outcome === "submitted" && task.status === "submitted" && task.checkpoint === "submission_verified"
      && attempt.state === "submitted" && attempt.errorCode === null && attempt.responseRef === `application:${expected.taskId}`) return
    if (exactScope && outcome === "manual" && task.status === "waiting_for_user" && task.checkpoint === "user_takeover"
      && attempt.state === "failed" && attempt.errorCode === "browser_manual" && attempt.responseRef === null) return
    await delay(100)
  }
  throw new Error("reviewed_multipart_submit_outcome_timeout")
}

const MULTIPART_TERMINAL_TASK_STATUSES = ["queued", "filling", "waiting_for_authorization", "waiting_for_user", "submitted", "failed", "cancelled"] as const
const MULTIPART_TERMINAL_CHECKPOINTS = ["form_filled", "submission_authorized", "browser_active", "submission_request_started",
  "submission_verified", "submission_uncertain", "submission_blocked", "user_takeover", "turn_stopped_before_submit"] as const
const MULTIPART_QUEUE_STATES = ["waiting", "wait", "active", "delayed", "completed", "failed", "paused", "waiting-children", "prioritized"] as const
const MULTIPART_ATTEMPT_STATES = ["reserved", "submitted", "failed"] as const
const MULTIPART_ATTACHMENT_DIAGNOSTIC_STATES = [...completedFillAttachmentDiagnostics, "not_observed", "unknown"] as const

function safeDiagnosticEnum(value: unknown, allowed: readonly string[], fallback = "other"): string {
  return typeof value === "string" && allowed.includes(value) ? value : fallback
}

function safeDiagnosticCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000 ? value : null
}

function completedFillAttachmentDiagnostic(lines: readonly string[]) {
  const candidates = lines.filter(line => line === completedFillAttachmentDiagnosticPrefix || line.startsWith(completedFillAttachmentDiagnosticPrefix))
  if (candidates.length === 0) return "not_observed"
  if (candidates.length !== 1) return "unknown"
  const line = candidates[0]!
  return completedFillAttachmentDiagnostics.find(value => line === completedFillAttachmentDiagnosticPrefix + " " + value) ?? "unknown"
}

function reviewedMultipartReleaseEntry(lines: readonly string[]) {
  const candidates = lines.filter(line => line === reviewedMultipartReleaseEntryMarker || line.startsWith(reviewedMultipartReleaseEntryMarker + " "))
  if (candidates.length === 0) return "not_observed"
  return candidates.length === 1 && candidates[0] === reviewedMultipartReleaseEntryMarker ? "entered" : "unknown"
}

function reviewedMultipartContentLengthRelation(lines: readonly string[]) {
  const candidates = lines.filter(line => line === reviewedMultipartContentLengthPrefix || line.startsWith(reviewedMultipartContentLengthPrefix + " "))
  if (candidates.length === 0) return "not_observed"
  if (candidates.length !== 1) return "unknown"
  const prefix = reviewedMultipartContentLengthPrefix + " "
  return reviewedMultipartContentLengthRelations.find(value => candidates[0] === prefix + value) ?? "unknown"
}

function reviewedMultipartGatePhaseTrace(lines: readonly string[]) {
  const values = lines.filter(line => line === reviewedMultipartGatePhasePrefix || line.startsWith(reviewedMultipartGatePhasePrefix + " "))
  if (values.length > reviewedMultipartGatePhases.length) return ["unknown"]
  return values.map(line => safeDiagnosticEnum(line.slice(reviewedMultipartGatePhasePrefix.length).trim(), reviewedMultipartGatePhases, "unknown"))
}

function multipartTerminalProofDiagnosticProjection(input: {
  attachmentCapture: unknown; attachmentDetail: unknown; releaseEntry: unknown; contentLengthRelation: unknown
  routePhases: unknown; receiver: unknown; task: unknown; attempt: unknown; queue: unknown; proof: unknown; reconciliationFailed: unknown
}) {
  const receiver = jsonRecord(input.receiver), task = jsonRecord(input.task), attempt = jsonRecord(input.attempt)
  const queue = jsonRecord(input.queue), proof = jsonRecord(input.proof)
  const captureLabels = [...completedFillAttachmentCaptures, "not_observed", "unknown"]
  return {
    attachmentCapture: safeDiagnosticEnum(input.attachmentCapture, captureLabels),
    attachmentDetail: safeDiagnosticEnum(input.attachmentDetail, MULTIPART_ATTACHMENT_DIAGNOSTIC_STATES),
    releaseEntry: safeDiagnosticEnum(input.releaseEntry, ["entered", "not_observed", "unknown"], "unknown"),
    contentLengthRelation: safeDiagnosticEnum(input.contentLengthRelation, [...reviewedMultipartContentLengthRelations, "not_observed", "unknown"], "unknown"),
    routePhases: Array.isArray(input.routePhases) ? input.routePhases.slice(0, reviewedMultipartGatePhases.length)
      .map(value => safeDiagnosticEnum(value, reviewedMultipartGatePhases, "unknown")) : ["unknown"],
    receiver: { requests: safeDiagnosticCount(receiver?.requests), accepted: safeDiagnosticCount(receiver?.accepted), receipts: safeDiagnosticCount(receiver?.receipts) },
    task: {
      identity: safeDiagnosticEnum(task?.identity, ["exact", "missing", "ambiguous", "unavailable"]),
      status: safeDiagnosticEnum(task?.status, MULTIPART_TERMINAL_TASK_STATUSES),
      checkpoint: safeDiagnosticEnum(task?.checkpoint, MULTIPART_TERMINAL_CHECKPOINTS),
    },
    attempt: {
      identity: safeDiagnosticEnum(attempt?.identity, ["exact", "missing", "ambiguous", "mismatch", "unavailable"]),
      state: safeDiagnosticEnum(attempt?.state, MULTIPART_ATTEMPT_STATES),
      responsePresent: attempt?.responsePresent === true,
      constraintMatches: attempt?.constraintMatches === true,
    },
    queue: {
      identity: safeDiagnosticEnum(queue?.identity, ["exact", "missing", "mismatch", "unavailable"]),
      state: safeDiagnosticEnum(queue?.state, MULTIPART_QUEUE_STATES, "not_checked"),
      attemptsMade: safeDiagnosticCount(queue?.attemptsMade), attemptsStarted: safeDiagnosticCount(queue?.attemptsStarted),
      stalledCounter: safeDiagnosticCount(queue?.stalledCounter), attempts: safeDiagnosticCount(queue?.attempts),
    },
    proof: {
      rows: safeDiagnosticEnum(proof?.rows, ["none", "one", "multiple", "unavailable"]),
      identity: safeDiagnosticEnum(proof?.identity, ["exact", "invalid", "missing", "ambiguous", "unavailable"]),
      terminalState: safeDiagnosticEnum(proof?.terminalState, ["completed", "failed"]),
      attemptsMade: safeDiagnosticCount(proof?.attemptsMade), attempts: safeDiagnosticCount(proof?.attempts),
    },
    reconciliationFailed: input.reconciliationFailed === true,
  }
}

async function multipartTerminalProofDiagnostic(input: {
  userId: string; jobId: string; sessionId: string; applicationTaskId: string; fillTurnId: string; workerTaskId: string
  approvalId: string; constraintHash: string; attachmentCapture: unknown; worker: Child
}) {
  const [stats, taskRows, attemptRows, proofRows] = await Promise.all([
    requestFixtureStats().catch(() => null),
    testDb.applicationTask.findMany({ where: { id: input.applicationTaskId, userId: input.userId, jobId: input.jobId,
      sessionId: input.sessionId, fillTurnId: input.fillTurnId, workerTaskId: input.workerTaskId },
    select: { status: true, checkpoint: true }, take: 2 }).catch(() => null),
    testDb.submissionAttempt.findMany({ where: { receiptId: input.approvalId, userId: input.userId, jobId: input.jobId },
      select: { state: true, responseRef: true, constraintHash: true }, take: 2 }).catch(() => null),
    testDb.applicationTaskEvent.findMany({ where: { taskId: input.applicationTaskId, type: "submission_terminal_observed", actor: "worker" },
      select: { taskId: true, type: true, actor: true, data: true }, take: 2 }).catch(() => null),
  ])
  const task = taskRows === null ? { identity: "unavailable" }
    : taskRows.length !== 1 ? { identity: taskRows.length === 0 ? "missing" : "ambiguous" }
    : { identity: "exact", status: taskRows[0]?.status, checkpoint: taskRows[0]?.checkpoint }
  const attempt = attemptRows === null ? { identity: "unavailable" }
    : attemptRows.length !== 1 ? { identity: attemptRows.length === 0 ? "missing" : "ambiguous" }
    : { identity: attemptRows[0]?.constraintHash === input.constraintHash ? "exact" : "mismatch",
      state: attemptRows[0]?.state, responsePresent: Boolean(attemptRows[0]?.responseRef),
      constraintMatches: attemptRows[0]?.constraintHash === input.constraintHash }
  let queue: Record<string, unknown> = { identity: "unavailable" }
  try {
    const job = await applyQueue?.getJob(input.workerTaskId)
    if (!job) queue = { identity: applyQueue ? "missing" : "unavailable" }
    else {
      const payload = jsonRecord(job.data)
      const exact = job.id === input.workerTaskId && payload?.operation === "submit" && payload.userId === input.userId
        && payload.jobId === input.jobId && payload.sessionId === input.sessionId && payload.fillTurnId === input.fillTurnId
        && payload.applicationTaskId === input.applicationTaskId && payload.receiptId === input.approvalId
        && payload.constraintHash === input.constraintHash
      queue = exact ? { identity: "exact", state: await job.getState(), attemptsMade: job.attemptsMade,
        attemptsStarted: job.attemptsStarted, stalledCounter: job.stalledCounter, attempts: job.opts?.attempts }
        : { identity: "mismatch" }
    }
  } catch { queue = { identity: "unavailable" } }
  const proofRowsState = proofRows === null ? "unavailable" : proofRows.length === 0 ? "none" : proofRows.length === 1 ? "one" : "multiple"
  const proofRow = proofRows?.length === 1 ? proofRows[0] : undefined, proofData = jsonRecord(proofRow?.data)
  const proofMade = proofData?.attemptsMade, proofAttempts = proofData?.attempts
  const proofExact = proofRows?.length === 1 && proofRow?.taskId === input.applicationTaskId
    && proofRow.type === "submission_terminal_observed" && proofRow.actor === "worker"
    && proofData?.applicationTaskId === input.applicationTaskId && proofData.userId === input.userId
    && proofData.jobId === input.jobId && proofData.sessionId === input.sessionId && proofData.fillTurnId === input.fillTurnId
    && proofData.workerTaskId === input.workerTaskId && proofData.approvalId === input.approvalId
    && proofData.receiptId === input.approvalId && proofData.constraintHash === input.constraintHash
    && (proofData.terminalState === "completed" || proofData.terminalState === "failed")
    && typeof proofMade === "number" && Number.isSafeInteger(proofMade) && proofMade >= 0
    && typeof proofAttempts === "number" && Number.isSafeInteger(proofAttempts) && proofAttempts >= 1
    && (proofData.terminalState !== "failed" || proofMade >= proofAttempts)
  const proof = { rows: proofRowsState, identity: proofRows === null ? "unavailable"
    : proofRows.length === 0 ? "missing" : proofRows.length > 1 ? "ambiguous" : proofExact ? "exact" : "invalid",
    terminalState: proofData?.terminalState, attemptsMade: proofMade, attempts: proofAttempts }
  return multipartTerminalProofDiagnosticProjection({
    attachmentCapture: input.attachmentCapture,
    attachmentDetail: completedFillAttachmentDiagnostic(input.worker.lines),
    releaseEntry: reviewedMultipartReleaseEntry(input.worker.lines),
    contentLengthRelation: reviewedMultipartContentLengthRelation(input.worker.lines),
    routePhases: reviewedMultipartGatePhaseTrace(input.worker.lines),
    receiver: stats && { requests: stats.reviewedReceiverRequestCount, accepted: stats.reviewedReceiverAcceptedCount, receipts: stats.reviewedReceiverReceiptCount },
    task, attempt, queue, proof, reconciliationFailed: input.worker.lines.includes("REVIEWED_MULTIPART_QUEUE_RECONCILE_FAILED"),
  })
}

describe("multipart terminal proof diagnostic projection", () => {
  it.each(completedFillAttachmentDiagnostics)("preserves the finite parser detail %s", detail => {
    const projected = multipartTerminalProofDiagnosticProjection({
      attachmentCapture: "attachment_unavailable", attachmentDetail: detail,
      releaseEntry: "not_observed", contentLengthRelation: "not_observed",
      routePhases: [],
      receiver: null, task: null, attempt: null, queue: null, proof: null, reconciliationFailed: false,
    })
    expect(projected.attachmentDetail).toBe(detail)
  })

  it("keeps one exact release entry and finite captured length relation", () => {
    expect(reviewedMultipartReleaseEntry([reviewedMultipartReleaseEntryMarker])).toBe("entered")
    expect(reviewedMultipartReleaseEntry([])).toBe("not_observed")
    expect(reviewedMultipartReleaseEntry([reviewedMultipartReleaseEntryMarker, reviewedMultipartReleaseEntryMarker])).toBe("unknown")
    expect(reviewedMultipartContentLengthRelation([reviewedMultipartContentLengthPrefix + " mismatch"])).toBe("mismatch")
    expect(reviewedMultipartContentLengthRelation([reviewedMultipartContentLengthPrefix + " private-value"])).toBe("unknown")
    expect(reviewedMultipartContentLengthRelation([])).toBe("not_observed")
  })

  it("projects only the finite active-route phase trace", () => {
    const attemptPhases = ["missing", "ambiguous", "identity_mismatch", "constraint_mismatch", "state_mismatch", "artifact_mismatch"]
      .flatMap(reason => [`fence_marker_attempt_${reason}`, `fence_boundary_attempt_${reason}`])
    expect(reviewedMultipartGatePhaseTrace([
      reviewedMultipartGatePhasePrefix + " route_entry",
      reviewedMultipartGatePhasePrefix + " candidate_admitted",
      reviewedMultipartGatePhasePrefix + " verification_rejected",
      reviewedMultipartGatePhasePrefix + " fence_marker_approval_mismatch",
      reviewedMultipartGatePhasePrefix + " fence_boundary_lineage_superseded",
      ...attemptPhases.map(phase => reviewedMultipartGatePhasePrefix + " " + phase),
      reviewedMultipartGatePhasePrefix + " private_request_value",
    ])).toEqual(["route_entry", "candidate_admitted", "verification_rejected", "fence_marker_approval_mismatch",
      "fence_boundary_lineage_superseded", ...attemptPhases, "unknown"])
    expect(reviewedMultipartGatePhaseTrace([])).toEqual([])
  })

  it("keeps exact bounded state while dropping identities and payloads", () => {
    const attachmentDetail = completedFillAttachmentDiagnostic([
      completedFillAttachmentDiagnosticPrefix + " request_body_unavailable",
    ])
    const projected = multipartTerminalProofDiagnosticProjection({
      attachmentCapture: "bound", attachmentDetail, releaseEntry: "entered", contentLengthRelation: "mismatch",
      routePhases: ["route_entry", "candidate_admitted", "verification_accepted", "fence_ready", "release_invoked"],
      receiver: { requests: 1, accepted: 1, receipts: 1, body: "private_body" },
      task: { identity: "exact", status: "submitted", checkpoint: "submission_verified", id: "private_task" },
      attempt: { identity: "exact", state: "submitted", responsePresent: true, constraintMatches: true, responseRef: "private_response" },
      queue: { identity: "exact", state: "completed", attemptsMade: 1, attemptsStarted: 1, stalledCounter: 0, attempts: 3,
        id: "private_job", payload: "private_payload" },
      proof: { rows: "one", identity: "exact", terminalState: "completed", attemptsMade: 1, attempts: 3, data: "private_proof" },
      reconciliationFailed: true,
    })
    expect(projected).toEqual({ attachmentCapture: "bound", attachmentDetail: "request_body_unavailable",
      releaseEntry: "entered", contentLengthRelation: "mismatch",
      routePhases: ["route_entry", "candidate_admitted", "verification_accepted", "fence_ready", "release_invoked"],
      receiver: { requests: 1, accepted: 1, receipts: 1 },
      task: { identity: "exact", status: "submitted", checkpoint: "submission_verified" },
      attempt: { identity: "exact", state: "submitted", responsePresent: true, constraintMatches: true },
      queue: { identity: "exact", state: "completed", attemptsMade: 1, attemptsStarted: 1, stalledCounter: 0, attempts: 3 },
      proof: { rows: "one", identity: "exact", terminalState: "completed", attemptsMade: 1, attempts: 3 }, reconciliationFailed: true })
    const serialized = JSON.stringify(projected)
    for (const privateValue of ["private_body", "private_task", "private_response", "private_job", "private_payload", "private_proof"]) {
      expect(serialized.includes(privateValue)).toBe(false)
    }
  })

  it("maps unknown labels and unbounded counters to closed fallback values", () => {
    const privateText = "private_multipart_error_material"
    expect(completedFillAttachmentDiagnostic([])).toBe("not_observed")
    expect(completedFillAttachmentDiagnostic([
      completedFillAttachmentDiagnosticPrefix + " request_body_unavailable",
      completedFillAttachmentDiagnosticPrefix + " multipart_attachment_rejected",
    ])).toBe("unknown")
    expect(completedFillAttachmentDiagnostic([completedFillAttachmentDiagnosticPrefix + " " + privateText])).toBe("unknown")
    const projected = multipartTerminalProofDiagnosticProjection({
      attachmentCapture: "private_error", attachmentDetail: privateText,
      releaseEntry: privateText, contentLengthRelation: privateText,
      routePhases: [privateText],
      receiver: { requests: -1, accepted: Number.MAX_SAFE_INTEGER, receipts: "private_count" },
      task: { identity: "private_id", status: "private_status", checkpoint: "private_checkpoint" },
      attempt: { identity: "private_id", state: "private_state", responsePresent: "private_ref", constraintMatches: 1 },
      queue: { identity: "private_id", state: "private_queue", attemptsMade: -1, attemptsStarted: "private_count", stalledCounter: 0, attempts: 4 },
      proof: { rows: "private_rows", identity: "private_identity", terminalState: "private_state", attemptsMade: -1, attempts: 1 },
      reconciliationFailed: "private_error",
    })
    expect(projected).toEqual({ attachmentCapture: "other", attachmentDetail: "other",
      releaseEntry: "unknown", contentLengthRelation: "unknown",
      routePhases: ["unknown"],
      receiver: { requests: null, accepted: null, receipts: null },
      task: { identity: "other", status: "other", checkpoint: "other" },
      attempt: { identity: "other", state: "other", responsePresent: false, constraintMatches: false },
      queue: { identity: "other", state: "not_checked", attemptsMade: null, attemptsStarted: null, stalledCounter: 0, attempts: 4 },
      proof: { rows: "other", identity: "other", terminalState: "other", attemptsMade: null, attempts: 1 }, reconciliationFailed: false })
    expect(JSON.stringify(projected)).not.toContain(privateText)
  })
})
async function matchingQueueJobs(queue: InstanceType<typeof Queue> | undefined, field: "turnId" | "taskId", id: string) {
  if (!queue) return []
  const jobs = await queue.getJobs(["waiting", "active", "delayed", "completed", "failed", "paused", "waiting-children", "prioritized"], 0, -1)
  return Promise.all(jobs.filter(job => jsonString(job.data, field) === id).map(async job => ({
    id: job.id ?? null, state: await job.getState(), attemptsMade: job.attemptsMade,
    attemptsStarted: job.attemptsStarted, stalledCounter: job.stalledCounter,
  })))
}

async function waitForStableTurnQueueJobs(turnId: string, stableMs = 750, timeoutMs = 30_000) {
  const until = Date.now() + timeoutMs
  let signature = ""
  let stableSince = Date.now()
  let latest: Awaited<ReturnType<typeof matchingQueueJobs>> = []
  while (Date.now() < until) {
    const [dispatch, jobs] = await Promise.all([
      testDb.agentOutbox.findUnique({
        where: { idempotencyKey: `turn-dispatch:${turnId}` },
        select: { publishedAt: true },
      }),
      matchingQueueJobs(turnQueue, "turnId", turnId),
    ])
    latest = jobs
    const nextSignature = JSON.stringify([...jobs].sort((left, right) => String(left.id).localeCompare(String(right.id))))
    if (nextSignature !== signature) {
      signature = nextSignature
      stableSince = Date.now()
    } else if (dispatch?.publishedAt && jobs.length > 0 && Date.now() - stableSince >= stableMs) {
      return jobs
    }
    await delay(100)
  }
  throw new Error(`Successor Turn queue publication did not stabilize; turnId=${turnId}; jobs=${JSON.stringify(latest)}`)
}

async function taskRuntimeDiagnostics(task: ApplicationTaskRow | null) {
  const turnId = task?.fillTurnId ?? null
  const taskId = task?.id ?? gateTaskId ?? null
  const [turn, turnDispatch, taskGraph, turnSteps, recentEvents, childDispatches, applicationTaskEvents, submitOutbox, applyJobs, sessionTurns, sessionSubagents, syntheticJob, submissionAttempts] = await Promise.all([
    turnId ? testDb.agentTurn.findUnique({ where: { id: turnId }, select: {
      id: true, source: true, status: true, rootTaskId: true, revision: true, error: true,
      leaseOwnerId: true, leaseExpiresAt: true, startedAt: true, completedAt: true,
    } }) : null,
    turnId ? testDb.agentOutbox.findUnique({ where: { idempotencyKey: `turn-dispatch:${turnId}` }, select: {
      id: true, publishedAt: true, attemptCount: true, lastError: true,
    } }) : null,
    turnId ? testDb.subAgentTask.findMany({ where: { sessionId: ids.session, turnId }, orderBy: { createdAt: "asc" }, select: {
      id: true, rootTaskId: true, parentTaskId: true, role: true, taskType: true, status: true,
      failureReason: true, attemptCount: true, leaseOwner: true, leaseExpiresAt: true, createdAt: true, updatedAt: true,
    } }) : [],
    turnId ? testDb.agentStep.findMany({ where: { sessionId: ids.session, turnId }, orderBy: { ordinal: "asc" }, select: {
      id: true, ordinal: true, status: true, errorCode: true, createdAt: true, completedAt: true,
    } }) : [],
    turnId ? testDb.agentEvent.findMany({ where: { sessionId: ids.session, turnId }, orderBy: { sequence: "desc" }, take: 12, select: {
      sequence: true, type: true, actor: true, taskId: true, itemId: true, correlationId: true, createdAt: true,
    } }) : [],
    testDb.agentOutbox.findMany({ where: { aggregateId: ids.session, topic: "agent.subagent.dispatch" }, orderBy: { createdAt: "asc" }, select: {
      idempotencyKey: true, publishedAt: true, attemptCount: true, lastError: true,
    } }),
    taskId ? testDb.applicationTaskEvent.findMany({ where: { taskId }, orderBy: { createdAt: "asc" }, select: {
      id: true, type: true, actor: true, createdAt: true, data: true,
    } }) : [],
    testDb.agentOutbox.findMany({ where: { aggregateId: ids.session, topic: "application.submit.dispatch" }, orderBy: { createdAt: "asc" }, select: {
      idempotencyKey: true, aggregateId: true, payload: true, publishedAt: true, attemptCount: true, lastError: true,
    } }),
    applyQueue ? applyQueue.getJobs(["waiting", "active", "delayed", "completed", "failed", "paused", "waiting-children", "prioritized"], 0, -1) : [],
    testDb.agentTurn.findMany({ where: { sessionId: ids.session }, select: { id: true } }),
    testDb.subAgentTask.findMany({ where: { sessionId: ids.session }, select: { id: true } }),
    testDb.job.findUnique({ where: { id: ids.job }, select: { status: true, workflowState: true } }),
    testDb.submissionAttempt.findMany({ where: { userId: ids.user, jobId: ids.job }, orderBy: { createdAt: "asc" }, select: {
      state: true, errorCode: true,
    } }),
  ])
  const [sessionTurnJobs, sessionSubagentJobs] = await Promise.all([
    Promise.all(sessionTurns.map(turnRow => matchingQueueJobs(turnQueue, "turnId", turnRow.id))),
    Promise.all(sessionSubagents.map(taskRow => matchingQueueJobs(subagentQueue, "taskId", taskRow.id))),
  ])
  const ownedApplyJobIds = new Set(submitOutbox.map(row => jsonString(row.payload, "workerTaskId")).filter((id): id is string => Boolean(id)))
  if (task?.workerTaskId) ownedApplyJobIds.add(task.workerTaskId)
  const applyQueueJobs = await Promise.all(applyJobs.filter(job => {
    const applicationTaskId = jsonString(job.data, "applicationTaskId")
    return (Boolean(job.id) && ownedApplyJobIds.has(job.id!)) || (taskId !== null && applicationTaskId === taskId)
  }).map(async job => ({
    id: job.id ?? null, state: await job.getState(), attemptsMade: job.attemptsMade,
    attemptsStarted: job.attemptsStarted, stalledCounter: job.stalledCounter,
  })))
  const fixtureStats = await requestFixtureStats().then(fixtureStatsSummary).catch(() => ({ errorPresent: true }))
  return {
    task: task ? {
      id: task.id, userId: task.userId, jobId: task.jobId, sessionId: task.sessionId, fillTurnId: turnId,
      status: task.status, checkpoint: task.checkpoint, waitId: jsonRecord(task.question)?.waitId ?? null,
      workerTaskId: task.workerTaskId ?? null, errorPresent: Boolean(task.error),
    } : null,
    syntheticJob: syntheticJob ? { status: syntheticJob.status, workflowState: syntheticJob.workflowState } : null,
    turn: turn ? {
      id: turn.id, source: turn.source, status: turn.status, rootTaskId: turn.rootTaskId, revision: turn.revision,
      errorPresent: Boolean(turn.error), leaseOwnerId: turn.leaseOwnerId, leaseExpiresAt: turn.leaseExpiresAt,
      startedAt: turn.startedAt, completedAt: turn.completedAt,
    } : null,
    turnDispatch: turnDispatch ? {
      id: turnDispatch.id, publishedAt: turnDispatch.publishedAt, attemptCount: turnDispatch.attemptCount,
      lastErrorPresent: Boolean(turnDispatch.lastError),
    } : null,
    turnQueueJobs: sessionTurns.flatMap((turnRow, index) => sessionTurnJobs[index]!.map(job => ({ turnId: turnRow.id, ...job }))),
    taskGraph: taskGraph.map(node => ({
      id: node.id, rootTaskId: node.rootTaskId, parentTaskId: node.parentTaskId, role: node.role, taskType: node.taskType,
      status: node.status, failureReasonCode: diagnosticMachineErrorCode(node.failureReason), attemptCount: node.attemptCount,
      leaseOwner: node.leaseOwner, leaseExpiresAt: node.leaseExpiresAt, createdAt: node.createdAt, updatedAt: node.updatedAt,
    })),
    subagentDispatches: childDispatches.map(({ idempotencyKey, publishedAt, attemptCount, lastError }) => ({
      idempotencyKey, publishedAt, attemptCount, lastErrorPresent: Boolean(lastError),
    })),
    subagentQueueJobs: sessionSubagents.flatMap((taskRow, index) => sessionSubagentJobs[index]!.map(job => ({ taskId: taskRow.id, ...job }))),
    turnSteps: turnSteps.map(step => ({
      id: step.id, ordinal: step.ordinal, status: step.status, errorCode: diagnosticMachineErrorCode(step.errorCode),
      createdAt: step.createdAt, completedAt: step.completedAt,
    })),
    applicationTaskEvents: applicationTaskEvents.map(({ data, ...event }) => {
      const safeData = jsonRecord(data)
      return { ...event, dataKeys: Object.keys(safeData ?? {}).sort(), waitIdPresent: typeof safeData?.waitId === "string" }
    }),
    submitOutbox: submitOutbox.map(({ idempotencyKey, aggregateId, payload, publishedAt, attemptCount, lastError }) => ({
      idempotencyKey, aggregateId, publishedAt, attemptCount,
      workerTaskId: jsonString(payload, "workerTaskId") ?? null,
      payloadKeys: Object.keys(jsonRecord(payload) ?? {}).sort(), lastErrorPresent: Boolean(lastError),
      lastErrorCategory: diagnosticSubmitOutboxErrorCategory(lastError),
    })),
    submissionAttempts: submissionAttempts.map(({ state, errorCode }) => ({
      state, errorCode: diagnosticSubmissionAttemptErrorCode(errorCode),
    })),
    applyQueueJobs,
    sessionTurnIds: sessionTurns.map(turnRow => turnRow.id), sessionSubagentTaskIds: sessionSubagents.map(taskRow => taskRow.id),
    recentEvents: recentEvents.map(event => ({ ...event, sequence: event.sequence.toString() })),
    fixtureStats,
    applicationFillExecutorTraces: applicationFillExecutorTraces(worker),
    applicationFillStageTraces: applicationFillStageTraces(worker),
    workerExited: worker ? exited(worker) : null,
    workerLineCount: worker?.lines.length ?? 0, workerErrorCount: worker?.errors.length ?? 0,
  }
}

let gateTaskId: string | undefined

async function submitQueueJobs() {
  return applyQueue!.getJobs(["waiting", "active", "delayed", "completed", "failed", "paused", "waiting-children", "prioritized"], 0, -1)
}

type ApplyJobActiveEvent = { jobId: string; attemptsMade: number; attemptsStarted: number; stalledCounter: number }

function parseApplyJobActiveEvent(line: string): ApplyJobActiveEvent | null {
  const match = /^APPLY_JOB_ACTIVE ([^ ]+) attemptsMade=(\d+) attemptsStarted=(\d+) stalledCounter=(\d+)$/.exec(line)
  if (!match) return null
  return { jobId: match[1]!, attemptsMade: Number(match[2]), attemptsStarted: Number(match[3]), stalledCounter: Number(match[4]) }
}

async function waitForWorkerRedelivery(child: Child, jobId: string, timeoutMs = 120_000): Promise<ApplyJobActiveEvent> {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const redelivery = child.lines.map(parseApplyJobActiveEvent).find(event => event !== null && event.jobId === jobId
      && event.attemptsStarted >= 2 && event.stalledCounter >= 1)
    if (redelivery) return redelivery
    if (exited(child)) throw new Error(`Worker exited before BullMQ redelivered ${jobId}; child=${JSON.stringify(childSummary(child))}`)
    await delay(50)
  }
  const matchingEvents = child.lines.map(parseApplyJobActiveEvent).filter((event): event is ApplyJobActiveEvent => event?.jobId === jobId)
  const maxAttemptsStarted = matchingEvents.length ? Math.max(...matchingEvents.map(event => event.attemptsStarted)) : null
  const maxStalledCounter = matchingEvents.length ? Math.max(...matchingEvents.map(event => event.stalledCounter)) : null
  throw new Error(`BullMQ did not redeliver ${jobId}; matchingEventCount=${matchingEvents.length}; maxAttemptsStarted=${maxAttemptsStarted}; maxStalledCounter=${maxStalledCounter}`)
}

function jsonString(value: unknown, key: string): string | undefined {
  const field = jsonRecord(value)?.[key]
  return typeof field === "string" ? field : undefined
}

function jsonRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

const ALL_QUEUE_STATES = ["waiting", "active", "delayed", "completed", "failed", "paused", "waiting-children", "prioritized"] as const
const CLEANUP_DEADLINE_EXCEEDED = "Scoped BullMQ cleanup deadline exceeded"
const queueDisconnects = new WeakMap<object, Promise<void>>()

function beforeDeadline<T>(operation: () => Promise<T>, deadlineAt: number): Promise<T> {
  const remainingMs = deadlineAt - Date.now()
  if (remainingMs <= 0) return Promise.reject(new Error(CLEANUP_DEADLINE_EXCEEDED))
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(CLEANUP_DEADLINE_EXCEEDED)), remainingMs)
  })
  let pending: Promise<T>
  try {
    pending = operation()
  } catch (error) {
    if (timer) clearTimeout(timer)
    return Promise.reject(error)
  }
  return Promise.race([pending, deadline]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

function disconnectQueue(queue: InstanceType<typeof Queue>): Promise<void> {
  const existing = queueDisconnects.get(queue)
  if (existing) return existing
  const disconnecting = Promise.resolve().then(() => queue.disconnect()).catch(() => undefined)
  queueDisconnects.set(queue, disconnecting)
  return disconnecting
}

async function queueOperationBeforeDeadline<T>(
  queue: InstanceType<typeof Queue>,
  operation: () => Promise<T>,
  deadlineAt: number,
): Promise<T> {
  try {
    return await beforeDeadline(operation, deadlineAt)
  } catch (error) {
    if (error instanceof Error && error.message === CLEANUP_DEADLINE_EXCEEDED) void disconnectQueue(queue)
    throw error
  }
}

async function closeQueueWithinDeadline(
  queue: InstanceType<typeof Queue> | undefined,
  deadlineAt: number,
): Promise<void> {
  if (!queue) return
  try {
    await queueOperationBeforeDeadline(queue, () => queue.close(), deadlineAt)
  } catch (error) {
    await Promise.race([disconnectQueue(queue), delay(1_000)])
    throw error
  }
}

async function ownedQueueStateSnapshot(): Promise<Array<{ queue: string; id: string; state: string }>> {
  const [turns, subagentTasks, applyJobs, turnJobs, subagentJobs] = await Promise.all([
    testDb.agentTurn.findMany({ where: { sessionId: ids.session }, select: { id: true } }),
    testDb.subAgentTask.findMany({ where: { sessionId: ids.session }, select: { id: true } }),
    applyQueue?.getJobs(ALL_QUEUE_STATES, 0, -1) ?? Promise.resolve([]),
    turnQueue?.getJobs(ALL_QUEUE_STATES, 0, -1) ?? Promise.resolve([]),
    subagentQueue?.getJobs(ALL_QUEUE_STATES, 0, -1) ?? Promise.resolve([]),
  ])
  const turnIds = new Set(turns.map(row => row.id))
  const subagentTaskIds = new Set(subagentTasks.map(row => row.id))
  const owned = [
    { queue: "apply", jobs: applyJobs.filter(job => jsonString(job.data, "applicationTaskId") === gateTaskId) },
    { queue: "turn", jobs: turnJobs.filter(job => {
      const turnId = jsonString(job.data, "turnId")
      return turnId !== undefined && turnIds.has(turnId)
    }) },
    { queue: "subagent", jobs: subagentJobs.filter(job => {
      const taskId = jsonString(job.data, "taskId")
      return taskId !== undefined && subagentTaskIds.has(taskId)
    }) },
  ]
  const snapshots = await Promise.all(owned.flatMap(({ queue, jobs }) => jobs
    .filter((job): job is typeof job & { id: string } => Boolean(job.id))
    .map(async job => ({ queue, id: job.id, state: await job.getState() }))))
  return snapshots.sort((left, right) => left.queue.localeCompare(right.queue) || left.id.localeCompare(right.id))
}

async function waitForStableOwnedQueueState(stableMs = 750, timeoutMs = 15_000) {
  const until = Date.now() + timeoutMs
  let signature: string | undefined
  let stableSince = Date.now()
  let latest: Awaited<ReturnType<typeof ownedQueueStateSnapshot>> = []
  while (Date.now() < until) {
    latest = await ownedQueueStateSnapshot()
    const nextSignature = JSON.stringify(latest)
    if (nextSignature !== signature) {
      signature = nextSignature
      stableSince = Date.now()
    } else if (Date.now() - stableSince >= stableMs) {
      return latest
    }
    await delay(100)
  }
  throw new Error(`Owned BullMQ state did not stabilize; jobCount=${latest.length}`)
}

async function removeScopedQueueJobs(
  queue: InstanceType<typeof Queue> | undefined,
  isOwned: (job: { id?: string; data: unknown }) => boolean,
  deadlineAt: number,
): Promise<void> {
  if (!queue) return
  let pendingJobs = (await queueOperationBeforeDeadline(queue, () => queue.getJobs(ALL_QUEUE_STATES, 0, -1), deadlineAt))
    .filter(job => Boolean(job.id) && isOwned(job))
  while (pendingJobs.length > 0) {
    const results = await Promise.allSettled(pendingJobs.map(job => queueOperationBeforeDeadline(queue, () => job.remove(), deadlineAt)))
    pendingJobs = pendingJobs.filter((_, index) => results[index]?.status === "rejected")
    if (pendingJobs.length === 0) return
    const remainingMs = deadlineAt - Date.now()
    if (remainingMs <= 0) break
    await delay(Math.min(500, remainingMs))
  }
  if (pendingJobs.length > 0) throw new Error(CLEANUP_DEADLINE_EXCEEDED)
}

async function cleanRunArtifacts(): Promise<void> {
  if (!dbConnected) {
    await unlink(socketPath).catch(() => undefined)
    return
  }
  const sessionScope = { in: [ids.session, ...reviewedScopes.map(scope => scope.sessionId)] }
  const ownedSessions = [{ userId: ids.user, sessionId: ids.session }, ...reviewedScopes.map(({ userId, sessionId }) => ({ userId, sessionId }))]
  const [submitOutbox, completedFillOutbox, executions, tasks, sessionTurns, sessionSubagents] = await Promise.all([
    testDb.agentOutbox.findMany({ where: { aggregateId: sessionScope, topic: "application.submit.dispatch" }, select: { payload: true } }),
    testDb.submissionExecutionOutbox.findMany({ where: { execution: { userId: { in: createdUsers } } }, select: { queueJobId: true } }),
    testDb.submissionExecution.findMany({ where: { userId: { in: createdUsers } }, select: { id: true } }),
    testDb.applicationTask.findMany({ where: { OR: ownedSessions }, select: { id: true, workerTaskId: true } }),
    testDb.agentTurn.findMany({ where: { OR: ownedSessions }, select: { id: true } }),
    testDb.subAgentTask.findMany({ where: { sessionId: sessionScope }, select: { id: true } }),
  ])
  const ownedSubmitJobIds = new Set(submitOutbox.map(row => jsonString(row.payload, "workerTaskId")).filter((id): id is string => Boolean(id)))
  const ownedCompletedFillJobIds = new Set(completedFillOutbox.map(row => row.queueJobId).filter(Boolean))
  for (const task of tasks) if (task.workerTaskId) ownedSubmitJobIds.add(task.workerTaskId)
  const ownedApplicationTaskIds = new Set(tasks.map(task => task.id))
  if (gateTaskId) ownedApplicationTaskIds.add(gateTaskId)
  const ownedTurnIds = new Set(sessionTurns.map(turnRow => turnRow.id))
  const ownedSubagentTaskIds = new Set(sessionSubagents.map(taskRow => taskRow.id))
  const queueCleanupDeadline = Date.now() + 20_000
  const queueCleanup = await Promise.allSettled([
    removeScopedQueueJobs(applyQueue, job => {
      const applicationTaskId = jsonString(job.data, "applicationTaskId")
      return Boolean(job.id && ownedSubmitJobIds.has(job.id)) || (applicationTaskId !== undefined && ownedApplicationTaskIds.has(applicationTaskId))
    }, queueCleanupDeadline),
    removeScopedQueueJobs(completedFillQueue, job => Boolean(job.id && ownedCompletedFillJobIds.has(job.id)), queueCleanupDeadline),
    removeScopedQueueJobs(turnQueue, job => {
      const turnId = jsonString(job.data, "turnId")
      return turnId !== undefined && ownedTurnIds.has(turnId)
    }, queueCleanupDeadline),
    removeScopedQueueJobs(subagentQueue, job => {
      const taskId = jsonString(job.data, "taskId")
      return taskId !== undefined && ownedSubagentTaskIds.has(taskId)
    }, queueCleanupDeadline),
  ])
  const failedQueueCleanup = queueCleanup.some(result => result.status === "rejected")
  const executionIds = executions.map(row => row.id)
  if (executionIds.length) await testDb.$transaction(async tx => {
    await tx.submissionExecutionOutbox.deleteMany({ where: { executionId: { in: executionIds } } })
    await tx.submissionExecution.deleteMany({ where: { id: { in: executionIds } } })
  })
  await testDb.agentOutbox.deleteMany({ where: { aggregateId: sessionScope } })
  if (reviewedScopes.length) {
    await testDb.agentArtifact.deleteMany({ where: { OR: reviewedScopes.map(({ userId, jobId }) => ({ userId, jobId })) } })
  }
  if (createdFeatureFlagId) await testDb.platformFeatureFlag.deleteMany({ where: { id: createdFeatureFlagId } })
  if (createdUsers.length) await testDb.user.deleteMany({ where: { id: { in: createdUsers } } })
  await unlink(socketPath).catch(() => undefined)
  if (failedQueueCleanup) throw new Error("Scoped BullMQ cleanup left owned jobs behind")
}

async function assertNoSubmitBeforeApproval(): Promise<void> {
  expect(await submitQueueJobs()).toHaveLength(0)
  const outbox = await testDb.agentOutbox.count({ where: { topic: "application.submit.dispatch", aggregateId: ids.session } })
  expect(outbox).toBe(0)
  expect(await requestFixtureStats()).toMatchObject({ submitCount: 0, blocked: [] })
}

type ReviewedScenario = { userId: string; resumeId: string; sessionId: string; jobId: string; token: string; sourceTurnId: string; sourceRootId: string }

async function pollReviewed<T>(errorCode: string, read: () => Promise<T | null>, timeoutMs = 60_000): Promise<T> {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const value = await read()
    if (value !== null) return value
    if (worker && exited(worker)) throw new Error(`${errorCode}: worker_exited`)
    await delay(100)
  }
  throw new Error(errorCode)
}

async function reviewedTurnTerminal(userId: string, sessionId: string, turnId: string) {
  return pollReviewed("reviewed_turn_terminal_timeout", async () => {
    const turn = await testDb.agentTurn.findFirst({ where: { userId, sessionId, id: turnId } })
    return turn && ["completed", "failed", "interrupted", "cancelled"].includes(turn.status) ? turn : null
  })
}

function reviewedWakeupJobFailure(reason: unknown): string | null {
  if (reason == null || reason === "") return null
  if (reason === "approved_fill_terminal_completion_missing") return "approved_fill_terminal_completion_missing"
  if (reason === "Turn is no longer available for execution") return "lease_not_available"
  if (reason === 'column "leaseExpiresAt" is of type timestamp without time zone but expression is of type interval') {
    return "postgres_lease_timestamp_type"
  }
  if (typeof reason === "string" && /^(?:could not determine data type of|inconsistent types deduced for) parameter \$[1-9]\d*$/.test(reason)) {
    return "postgres_parameter_type"
  }
  return "other"
}

type ReviewedPreIntentSubmitOutbox = {
  id: string; topic: string; aggregateId: string; idempotencyKey: string; payload: unknown
}

async function matchesReviewedPreIntentSubmitOutbox(
  row: ReviewedPreIntentSubmitOutbox, identity: ApplyTaskSubmitIdentity, workerTaskId: string, privateDispatch = false,
): Promise<boolean> {
  const intent = jsonRecord(row.payload)
  if (!intent || !isApprovalHash(identity.constraintHash) || !matchesApplyTaskSubmitPayload(intent.submitPayload, identity)) return false
  const { applyUrl, personaId, resumePath, coverLetterPath, dryRun } = intent.submitPayload
  const { createSubmitIntent } = await import("@/lib/apply-queue-client")
  const expected = createSubmitIntent({
    ...identity, operation: "submit", applyUrl, personaId, resumePath,
    ...(coverLetterPath === undefined ? {} : { coverLetterPath }),
    ...(dryRun === undefined ? {} : { dryRun }),
  })
  return row.id === expected.id && row.topic === (privateDispatch ? COMPLETED_FILL_DISPATCH_TOPIC : expected.topic)
    && row.aggregateId === expected.aggregateId
    && row.idempotencyKey === expected.idempotencyKey && workerTaskId === expected.payload.workerTaskId
    && isDeepStrictEqual(intent, expected.payload)
}

describe("ApplicationTask pre-intent cleanup submission identity", () => {
  it("accepts the production submit outbox and rejects mismatched scope, operation or identity", async () => {
    const { createSubmitIntent } = await import("@/lib/apply-queue-client")
    const identity: ApplyTaskSubmitIdentity = {
      userId: "owner", sessionId: "session", jobId: "job", applicationTaskId: "task",
      fillTurnId: "originating-turn", receiptId: "approved-receipt", constraintHash: "a".repeat(64),
    }
    const row = createSubmitIntent({
      ...identity, operation: "submit", applyUrl: "https://example.test/jobs/1", personaId: "fixture", resumePath: "",
    })
    const { payload } = row
    const accepts = (candidate: ReviewedPreIntentSubmitOutbox, workerTaskId = payload.workerTaskId) =>
      matchesReviewedPreIntentSubmitOutbox(candidate, identity, workerTaskId)

    expect(await accepts(row)).toBe(true)
    for (const key of ["userId", "sessionId", "jobId", "applicationTaskId", "fillTurnId", "receiptId", "constraintHash"] as const) {
      const wrong = key === "constraintHash" ? "b".repeat(64) : "other"
      expect(await accepts({ ...row, payload: { ...payload, [key]: wrong } }), key).toBe(false)
      expect(await accepts({ ...row, payload: { ...payload, submitPayload: { ...payload.submitPayload, [key]: wrong } } }), key).toBe(false)
    }
    const wrongIdentity = { ...identity, constraintHash: "b".repeat(64) }
    const wrongApprovedScope = createSubmitIntent({ ...payload.submitPayload, ...wrongIdentity })
    expect(await accepts(wrongApprovedScope)).toBe(false)

    const wrongRows = [
      { ...row, id: "other-outbox" },
      { ...row, aggregateId: "other-session" },
      { ...row, topic: "other-topic" },
      { ...row, idempotencyKey: "other-dispatch" },
      { ...row, payload: { ...payload, workerTaskId: "other-worker-task" } },
      { ...row, payload: { ...payload, submitPayload: { ...payload.submitPayload, operation: "fill" } } },
      { ...row, payload: { ...payload, operation: "submit" } },
      { ...row, payload: { ...payload, submitPayload: { ...payload.submitPayload, workerTaskId: "other-worker-task" } } },
    ]
    for (const incorrect of wrongRows) expect(await accepts(incorrect)).toBe(false)
    expect(await accepts(row, "other-worker-task")).toBe(false)
  })
})

describe("ApplicationTask exact wakeup job diagnostic", () => {
  it("uses fixed categories without exposing job failure text", () => {
    expect(reviewedWakeupJobFailure(undefined)).toBeNull()
    expect(reviewedWakeupJobFailure("Turn is no longer available for execution")).toBe("lease_not_available")
    expect(reviewedWakeupJobFailure("approved_fill_terminal_completion_missing")).toBe("approved_fill_terminal_completion_missing")
    expect(reviewedWakeupJobFailure("inconsistent types deduced for parameter $5")).toBe("postgres_parameter_type")
    expect(reviewedWakeupJobFailure('column "leaseExpiresAt" is of type timestamp without time zone but expression is of type interval'))
      .toBe("postgres_lease_timestamp_type")
    expect(reviewedWakeupJobFailure("inconsistent types deduced for parameter $5: sensitive details")).toBe("other")
    expect(reviewedWakeupJobFailure({ code: "42P08", detail: "sensitive details" })).toBe("other")
  })
})

async function reviewedWakeupCheckpoint(userId: string, sessionId: string, turnId: string, waitItemId: string) {
  const outboxSelect = { payload: true, attemptCount: true, publishedAt: true, lastError: true } as const
  const [turn, wait, wakeEvents, dispatch, turnDlqRows] = await Promise.all([
    testDb.agentTurn.findFirst({ where: { userId, sessionId, id: turnId },
      select: { status: true, revision: true, leaseVersion: true, leaseOwnerId: true, leaseExpiresAt: true } }),
    testDb.agentItem.findFirst({ where: { sessionId, turnId, id: waitItemId, type: "approval_request" },
      select: { status: true, revision: true, content: true } }),
    testDb.agentEvent.findMany({ where: { sessionId, turnId, itemId: waitItemId, type: "turn.wakeup", actor: "user" },
      take: 2, select: { id: true, payload: true } }),
    testDb.agentOutbox.findFirst({ where: { aggregateId: sessionId, topic: "agent.turn.dispatch",
      idempotencyKey: `turn-dispatch:${turnId}` }, select: outboxSelect }),
    testDb.agentOutbox.findMany({ where: { aggregateId: turnId, topic: "agent.turn.dlq" }, take: 2,
      select: { aggregateId: true, topic: true, idempotencyKey: true, payload: true } }),
  ])
  if (!turn) return { snapshotAvailable: false }
  const wakeEvent = wakeEvents.length === 1 ? wakeEvents[0] : undefined
  const wake = wakeEvent ? await testDb.agentOutbox.findFirst({ where: { aggregateId: sessionId,
    topic: "agent.turn.wakeup", idempotencyKey: `agent-event:${wakeEvent.id}` }, select: outboxSelect }) : null

  const category = (value: unknown, allowed: readonly string[]) =>
    value == null ? null : typeof value === "string" && allowed.includes(value) ? value : "other"
  const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 100_000 ? value : null
  const availability = (payload: unknown) => {
    const value = jsonRecord(payload)?.answerAvailable
    return value === false ? "false" : value === "[REDACTED]" ? "redacted" : value === undefined ? "missing" : "other"
  }
  const summarize = (row: typeof dispatch) => row ? {
    attemptCount: count(row.attemptCount), published: row.publishedAt !== null,
    lastError: category(row.lastError, ["schema_invalid_payload", "outbox_scope_mismatch", "event_lineage_mismatch",
      "item_lineage_mismatch", "tool_lineage_mismatch", "turn_revision_conflict", "wait_scope_mismatch",
      "processing_error", "turn_dispatch_lineage_mismatch", "queue_add_failed"]),
  } : null

  const dispatchSummary = summarize(dispatch)
  // A published dispatch advances the counter after enqueueing its exact Redis generation.
  const candidateGeneration = dispatchSummary?.attemptCount == null ? null
    : dispatchSummary.attemptCount - (dispatchSummary.published ? 1 : 0)
  const generation = candidateGeneration !== null && candidateGeneration >= 0 ? candidateGeneration : null
  const jobId = generation === null ? null : `agent-turn-${Buffer.from(turnId, "utf8").toString("base64url")}-${generation}`
  const [job, queuePaused] = await Promise.all([
    jobId === null ? undefined : turnQueue?.getJob(jobId),
    turnQueue?.isPaused(),
  ])
  const payload = jsonRecord(dispatch?.payload), jobPayload = jsonRecord(job?.data)
  const turnDlq = multipartTurnDlqProjection(turnDlqRows, { turnId, sessionId,
    ownerId: typeof payload?.ownerId === "string" ? payload.ownerId : "" })
  const exactJob = job !== undefined && job.id === jobId && job.name === "turn"
    && payload?.turnId === turnId && payload.sessionId === sessionId && typeof payload.ownerId === "string" && payload.ownerId.trim() !== ""
    && jobPayload?.turnId === turnId && jobPayload.sessionId === sessionId && jobPayload.ownerId === payload.ownerId
  const queueState = exactJob ? category(await job.getState(), ALL_QUEUE_STATES) : job ? "identity_mismatch" : "missing"
  return {
    snapshotAvailable: true,
    turn: { status: category(turn.status, ["queued", "in_progress", "waiting_for_dependency", "waiting_for_approval",
      "waiting_for_user", "interrupted", "cancelled", "failed", "completed"]), revision: count(turn.revision),
      leaseVersion: count(turn.leaseVersion), leased: turn.leaseOwnerId !== null,
      leaseLive: turn.leaseOwnerId !== null && (turn.leaseExpiresAt?.getTime() ?? 0) > Date.now() },
    wait: wait ? { status: category(wait.status, ["started", "completed", "failed", "cancelled", "interrupted"]),
      revision: count(wait.revision), decision: category(jsonRecord(wait.content)?.decision, ["approved", "rejected"]) } : null,
    wakeup: { eventCount: wakeEvents.length, nextRevision: count(jsonRecord(wakeEvent?.payload)?.nextTurnRevision),
      eventAvailability: availability(wakeEvent?.payload),
      outboxAvailability: availability(jsonRecord(wake?.payload)?.payload), outbox: summarize(wake) },
    dispatch: dispatchSummary,
    turnDlq,
    queue: { paused: queuePaused ?? null, generation, exactJob,
      state: queueState, failureCategory: exactJob && queueState === "failed" ? reviewedWakeupJobFailure(job.failedReason) : null,
      attemptsStarted: exactJob ? count(job.attemptsStarted) : null, attemptsMade: exactJob ? count(job.attemptsMade) : null,
      processorOutcome: exactJob ? multipartTurnReturnvalueProjection(jsonRecord(job)?.returnvalue)
        : { state: job == null ? "missing" : "invalid", reason: "job_identity_unproved" } },
  }
}

type MultipartWakeScope = Readonly<{
  userId: string; sessionId: string; jobId: string; applicationTaskId: string
  fillTurnId: string; rootTaskId: string; approvalId: string; priorLeaseVersion: number
}>

const MULTIPART_WAKE_UNAVAILABLE = "unavailable" as const

function multipartDiagnosticState(value: unknown, allowed: readonly string[]): string {
  if (value == null) return "missing"
  return typeof value === "string" && allowed.includes(value) ? value : "other"
}

function multipartRootFailureProjection(input: {
  rootRows: readonly unknown[]; failedEvents: readonly unknown[]; userId: string; sessionId: string
  turnId: string; rootTaskId: string; turnStatus: unknown; turnError: unknown
}) {
  const root = input.rootRows.length === 1 ? jsonRecord(input.rootRows[0]) : null
  const exactRoot = root?.id === input.rootTaskId && root.rootTaskId === input.rootTaskId && root.parentTaskId === null
    && root.sessionId === input.sessionId && root.turnId === input.turnId && root.role === "orchestrator" && root.taskType === "root"
  const rootStatus = exactRoot ? multipartDiagnosticState(root.status,
    ["queued", "running", "retrying", "waiting", "waiting_for_user", "completed", "failed", "interrupted", "cancelled", "closed"])
    : input.rootRows.length > 1 ? "ambiguous" : "missing"
  const prefix = `turn:${input.turnId}:event:turn-failed:`
  let eventState = input.failedEvents.length === 0 ? "missing" : input.failedEvents.length > 1 ? "ambiguous" : "invalid"
  let eventErrorCode = "none"
  if (input.failedEvents.length === 1) {
    const event = jsonRecord(input.failedEvents[0]), payload = jsonRecord(event?.payload)
    const code = payload?.errorCode
    const finalItemId = payload?.finalItemId
    const suffix = typeof event?.idempotencyKey === "string" && event.idempotencyKey.startsWith(prefix)
      ? event.idempotencyKey.slice(prefix.length) : null
    const sequence = event?.sequence
    const validSequence = typeof sequence === "bigint" ? sequence > BigInt(0)
      : typeof sequence === "number" ? Number.isSafeInteger(sequence) && sequence > 0
        : typeof sequence === "string" && /^[1-9][0-9]*$/.test(sequence)
    const valid = exactRoot && input.turnStatus === "failed" && root.status === "failed"
      && typeof event?.id === "string" && event.id.length > 0 && event.sessionId === input.sessionId
      && event.turnId === input.turnId && event.taskId === input.rootTaskId && event.type === "turn.failed"
      && event.actor === "orchestrator" && event.correlationId === input.turnId
      && (finalItemId === null || typeof finalItemId === "string") && event.itemId === finalItemId
      && payload?.turnId === input.turnId && payload.taskId === input.rootTaskId
      && typeof code === "string" && code.length > 0 && suffix === code && validSequence
    if (valid) {
      eventState = "valid"
      eventErrorCode = diagnosticMachineErrorCode(code) ?? "none"
    }
  }
  return {
    rootStatus, rootFailureReasonCode: exactRoot ? diagnosticMachineErrorCode(root.failureReason) ?? "none" : "none",
    turnErrorCode: diagnosticMachineErrorCode(input.turnError) ?? "none", terminalEventState: eventState, terminalEventErrorCode: eventErrorCode,
  }
}

describe("multipart root terminal diagnostic projection", () => {
  const identity = { userId: "owner-private", sessionId: "session-private", turnId: "turn-private", rootTaskId: "root-private" }
  const root = { id: identity.rootTaskId, rootTaskId: identity.rootTaskId, parentTaskId: null, sessionId: identity.sessionId,
    turnId: identity.turnId, role: "orchestrator", taskType: "root", status: "failed", failureReason: "model_execution_failed" }
  const event = { id: "event-private", sessionId: identity.sessionId, turnId: identity.turnId, taskId: identity.rootTaskId,
    type: "turn.failed", actor: "orchestrator", correlationId: identity.turnId, itemId: "final-private", sequence: BigInt(4),
    idempotencyKey: `turn:${identity.turnId}:event:turn-failed:model_execution_failed`,
    payload: { turnId: identity.turnId, taskId: identity.rootTaskId, errorCode: "model_execution_failed", finalItemId: "final-private",
      final: { response: "private prose and materials" } } }

  it("keeps exact terminal machine codes while dropping all identities and prose", () => {
    const projected = multipartRootFailureProjection({ ...identity, rootRows: [root], failedEvents: [event],
      turnStatus: "failed", turnError: "private raw error details" })
    expect(projected).toEqual({ rootStatus: "failed", rootFailureReasonCode: "model_execution_failed",
      turnErrorCode: "present", terminalEventState: "valid", terminalEventErrorCode: "model_execution_failed" })
    const serialized = JSON.stringify(projected)
    for (const privateValue of Object.values(identity).concat(["event-private", "final-private", "private prose and materials", "private raw error details"])) {
      expect(serialized.includes(privateValue)).toBe(false)
    }
  })

  it("fails closed for mismatched, duplicate, or absent terminal evidence", () => {
    const mismatch = multipartRootFailureProjection({ ...identity, rootRows: [root], failedEvents: [{ ...event, taskId: "foreign-root" }],
      turnStatus: "failed", turnError: null })
    expect(mismatch.terminalEventState).toBe("invalid")
    const duplicate = multipartRootFailureProjection({ ...identity, rootRows: [root], failedEvents: [event, event],
      turnStatus: "failed", turnError: null })
    expect(duplicate.terminalEventState).toBe("ambiguous")
    const absent = multipartRootFailureProjection({ ...identity, rootRows: [], failedEvents: [], turnStatus: "failed", turnError: null })
    expect(absent).toMatchObject({ rootStatus: "missing", rootFailureReasonCode: "none", terminalEventState: "missing", terminalEventErrorCode: "none" })
  })
})

function exactMultipartModelEvent(value: unknown, input: { sessionId: string; turnId: string; rootTaskId: string; stepId: string },
  type: "model.started" | "model.failed", afterSequence: bigint) {
  const event = jsonRecord(value), payload = jsonRecord(event?.payload)
  const payloadKeys = type === "model.started" ? "model,provider,taskId" : "errorCode,model,provider,taskId"
  const codeValid = type === "model.started" || typeof payload?.errorCode === "string" && payload.errorCode.length > 0
  return Boolean(event && payload && Object.keys(payload).sort().join(",") === payloadKeys && codeValid
    && typeof event.id === "string" && event.id.length > 0 && event.sessionId === input.sessionId && event.turnId === input.turnId
    && event.taskId === input.rootTaskId && event.itemId === null && event.type === type && event.actor === "orchestrator"
    && event.correlationId === input.stepId && event.idempotencyKey === `turn:${input.turnId}:event:${type === "model.started" ? "model-started" : "model-failed"}:${input.stepId}`
    && typeof event.sequence === "bigint" && event.sequence > afterSequence && payload.taskId === input.rootTaskId
    && typeof payload.provider === "string" && payload.provider.length > 0 && typeof payload.model === "string" && payload.model.length > 0)
}

function multipartModelFailureProjection(input: {
  sessionId: string; turnId: string; rootTaskId: string; stepId: string; resumedSequence: bigint
  modelStartedEvents: readonly unknown[]; modelFailedEvents: readonly unknown[]; stepErrorCode?: unknown
}) {
  if (input.modelStartedEvents.length === 0) return { state: "missing" as const, errorCode: "none" }
  if (input.modelStartedEvents.length > 1) return { state: "ambiguous" as const, errorCode: "none" }
  const started = jsonRecord(input.modelStartedEvents[0])
  const startedSequence = started?.sequence
  if (typeof startedSequence !== "bigint" || !exactMultipartModelEvent(started, input, "model.started", input.resumedSequence)) {
    return { state: "invalid" as const, errorCode: "none" }
  }
  if (input.modelFailedEvents.length === 0) {
    const stepErrorCode = input.stepErrorCode
    const errorCode = stepErrorCode == null ? "none"
      : typeof stepErrorCode === "string" && SAFE_MODEL_FAILURE_CODES.has(stepErrorCode) ? stepErrorCode : "present"
    return { state: "missing" as const, errorCode }
  }
  if (input.modelFailedEvents.length > 1) return { state: "ambiguous" as const, errorCode: "none" }
  const failed = jsonRecord(input.modelFailedEvents[0]), payload = jsonRecord(failed?.payload)
  if (!exactMultipartModelEvent(failed, input, "model.failed", startedSequence)) return { state: "invalid" as const, errorCode: "none" }
  const code = payload?.errorCode
  return { state: "exact" as const, errorCode: typeof code === "string" && SAFE_MODEL_FAILURE_CODES.has(code) ? code : "unknown" }
}

describe("multipart durable model failure projection", () => {
  const identity = { sessionId: "private-session", turnId: "private-turn", rootTaskId: "private-root", stepId: "private-step" }
  const started = { id: "private-start-event", ...identity, taskId: identity.rootTaskId, itemId: null, type: "model.started",
    actor: "orchestrator", correlationId: identity.stepId, idempotencyKey: `turn:${identity.turnId}:event:model-started:${identity.stepId}`,
    sequence: BigInt(11), payload: { taskId: identity.rootTaskId, provider: "fixture", model: "fixture-model" } }
  const failed = { ...started, id: "private-failed-event", type: "model.failed", idempotencyKey: `turn:${identity.turnId}:event:model-failed:${identity.stepId}`,
    sequence: BigInt(12), payload: { taskId: identity.rootTaskId, provider: "fixture", model: "fixture-model",
      errorCode: "application_fill_tool_transcript_invalid" } }

  it("projects the exact post-resume Step failure as a closed code only", () => {
    const projected = multipartModelFailureProjection({ ...identity, resumedSequence: BigInt(10),
      modelStartedEvents: [started], modelFailedEvents: [failed] })
    expect(projected).toEqual({ state: "exact", errorCode: "application_fill_tool_transcript_invalid" })
    expect(JSON.stringify(projected)).not.toContain("private")
  })

  it("rejects duplicate or mismatched Step evidence and redacts unknown codes", () => {
    const base = { ...identity, resumedSequence: BigInt(10), modelStartedEvents: [started], modelFailedEvents: [failed] }
    expect(multipartModelFailureProjection({ ...base, modelStartedEvents: [started, started] }).state).toBe("ambiguous")
    expect(multipartModelFailureProjection({ ...base, modelFailedEvents: [failed, failed] }).state).toBe("ambiguous")
    expect(multipartModelFailureProjection({ ...base, modelFailedEvents: [{ ...failed, idempotencyKey: "wrong-key" }] }).state).toBe("invalid")
    expect(multipartModelFailureProjection({ ...base, modelFailedEvents: [{ ...failed, sequence: BigInt(11) }] }).state).toBe("invalid")
    expect(multipartModelFailureProjection({ ...base, modelStartedEvents: [{ ...started, sequence: BigInt(10) }], modelFailedEvents: [] }).state).toBe("invalid")
    const unknown = multipartModelFailureProjection({ ...base, modelFailedEvents: [{ ...failed,
      payload: { taskId: identity.rootTaskId, provider: "fixture", model: "fixture-model", errorCode: "private-unlisted-code" } }] })
    expect(unknown).toEqual({ state: "exact", errorCode: "unknown" })
    expect(JSON.stringify(unknown)).not.toContain("private-unlisted-code")
  })

  it("uses only a post-resume latest-Step engine error as the missing-event fallback", () => {
    const startedOnly = { ...identity, resumedSequence: BigInt(10), modelStartedEvents: [started], modelFailedEvents: [] }
    expect(multipartModelFailureProjection({ ...startedOnly, stepErrorCode: "invalid_output" }))
      .toEqual({ state: "missing", errorCode: "invalid_output" })
    expect(multipartModelFailureProjection({ ...startedOnly, stepErrorCode: "private-error" }))
      .toEqual({ state: "missing", errorCode: "present" })
    expect(multipartModelFailureProjection({ ...startedOnly, stepErrorCode: null }))
      .toEqual({ state: "missing", errorCode: "none" })
    expect(multipartModelFailureProjection({ ...startedOnly, modelStartedEvents: [], stepErrorCode: "invalid_output" }))
      .toEqual({ state: "missing", errorCode: "none" })
  })
})

function multipartApprovalProjection(ack: Record<string, unknown>) {
  if (ack.projectionPending === true) return "pending"
  return ack.projectionPending === undefined && jsonRecord(ack.event) ? "completed" : "unknown"
}

function multipartRuntimeObservationProjection(lines: readonly string[] | undefined) {
  if (!lines) return { state: "unavailable" as const }
  const records = lines.filter(line => line.startsWith(MULTIPART_RUNTIME_OBSERVATION_PREFIX))
  if (records.length === 0) return { state: "missing" as const }
  if (records.length > 4) return { state: "ambiguous" as const }
  const phases = ["state_loader", "fill_preparation_loader", "canonical_execute", "model_step"], outcomes = ["threw", "returned_failure", "tool_call"]
  const categories = ["unknown", "application_fill_binding_invalid", "application_fill_state_invalid",
    "model_execution_failed", "provider_unavailable", "runtime_abort_error", "runtime_timeout_error", "runtime_type_error",
    "runtime_range_error", "runtime_reference_error", "runtime_syntax_error", "runtime_connection_error",
    "runtime_redis_retry_error", "runtime_redis_reply_error", "runtime_error",
    ...TURN_ENGINE_ERROR_CODES,
    "application_fill_material_unavailable", "turn_not_owned", "turn_goal_missing", "turn_intent_invalid",
    "selected_job_preparation_invalid", "scheduled_automation_context_invalid", "cognitive_agenda_receipt_invalid",
    "cognitive_agenda_resume_fence_invalid", "lease_not_available", "lease_lost", "session_pause_requested",
    "database_foreign_key_conflict", "database_unique_conflict", "database_serialization_failure", "database_deadlock",
    "database_lock_unavailable", "database_query_cancelled", "plan_advertised", "plan_unadvertised",
    "wait_advertised", "wait_unadvertised"]
  const observations: Array<{ phase: string; outcome: string; category: string }> = []
  for (const line of records) {
    try {
      const row = jsonRecord(JSON.parse(line.slice(MULTIPART_RUNTIME_OBSERVATION_PREFIX.length)))
      const modelToolCategory = typeof row?.category === "string" && ["plan_advertised", "plan_unadvertised",
        "wait_advertised", "wait_unadvertised"].includes(row.category)
      if (!row || Object.keys(row).sort().join(",") !== ["category", "outcome", "phase"].join(",")
        || typeof row.phase !== "string" || !phases.includes(row.phase)
        || typeof row.outcome !== "string" || !outcomes.includes(row.outcome)
        || typeof row.category !== "string" || !categories.includes(row.category)
        || (row.phase === "model_step") !== (row.outcome === "tool_call")
        || (row.phase === "model_step") !== modelToolCategory) return { state: "invalid" as const }
      observations.push({ phase: row.phase, outcome: row.outcome, category: row.category })
    } catch { return { state: "invalid" as const } }
  }
  return { state: "observed" as const, observations }
}

describe("multipart runtime observation projection", () => {
  it.each(["model_execution_failed", "provider_unavailable", "runtime_abort_error", "runtime_timeout_error", "runtime_type_error",
    "runtime_range_error", "runtime_reference_error", "runtime_syntax_error", "runtime_connection_error",
    "runtime_redis_retry_error", "runtime_redis_reply_error", "runtime_error"])(
    "accepts only closed runtime category %s",
    category => {
      const line = MULTIPART_RUNTIME_OBSERVATION_PREFIX + JSON.stringify({ phase: "canonical_execute", outcome: "threw", category })
      expect(multipartRuntimeObservationProjection([line])).toEqual({
        state: "observed", observations: [{ phase: "canonical_execute", outcome: "threw", category }],
      })
    },
  )

  it.each(TURN_ENGINE_ERROR_CODES)("accepts only closed TurnEngineError code %s", code => {
    const line = MULTIPART_RUNTIME_OBSERVATION_PREFIX + JSON.stringify({
      phase: "canonical_execute", outcome: "threw", category: code,
    })
    expect(diagnosticMachineErrorCode(code)).toBe(code)
    expect(diagnosticMachineErrorCode(`private message ${code}`)).toBe("present")
    expect(multipartRuntimeObservationProjection([line])).toEqual({
      state: "observed", observations: [{ phase: "canonical_execute", outcome: "threw", category: code }],
    })
  })

  it("keeps only the fixed phase and machine category", () => {
    const privateText = "private error text, material, body, and identity"
    const line = `REVIEWED_MULTIPART_RUNTIME_OBSERVATION ${JSON.stringify({ phase: "canonical_execute",
      outcome: "threw", category: "application_fill_state_invalid", message: privateText })}`
    expect(multipartRuntimeObservationProjection([line])).toEqual({ state: "invalid" })
    const safe = multipartRuntimeObservationProjection([`REVIEWED_MULTIPART_RUNTIME_OBSERVATION ${JSON.stringify({
      phase: "fill_preparation_loader", outcome: "threw", category: "application_fill_state_invalid",
    })}`])
    expect(safe).toEqual({ state: "observed", observations: [
      { phase: "fill_preparation_loader", outcome: "threw", category: "application_fill_state_invalid" },
    ] })
    expect(JSON.stringify(safe)).not.toContain(privateText)
    const branch = multipartRuntimeObservationProjection([`REVIEWED_MULTIPART_RUNTIME_OBSERVATION ${JSON.stringify({
      phase: "model_step", outcome: "tool_call", category: "wait_unadvertised",
    })}`])
    expect(branch).toEqual({ state: "observed", observations: [
      { phase: "model_step", outcome: "tool_call", category: "wait_unadvertised" },
    ] })
    expect(multipartRuntimeObservationProjection([`REVIEWED_MULTIPART_RUNTIME_OBSERVATION ${JSON.stringify({
      phase: "model_step", outcome: "tool_call", category: "agent.wait",
    })}`])).toEqual({ state: "invalid" })
  })

  it("retains a matching diagnostic across later unrelated child output", () => {
    const observations: string[] = []
    const line = MULTIPART_RUNTIME_OBSERVATION_PREFIX + JSON.stringify({
      phase: "canonical_execute", outcome: "threw", category: "unknown",
    })
    captureMultipartRuntimeObservationLine(observations, line)
    for (let index = 0; index < 80; index++) {
      captureMultipartRuntimeObservationLine(observations, "unrelated worker line " + index)
    }
    expect(observations).toEqual([line])
    expect(multipartRuntimeObservationProjection(observations)).toEqual({
      state: "observed", observations: [{ phase: "canonical_execute", outcome: "threw", category: "unknown" }],
    })
  })

  it("bounds captured diagnostics and keeps excess records ambiguous", () => {
    const observations: string[] = []
    for (let index = 0; index < MULTIPART_RUNTIME_OBSERVATION_LIMIT + 2; index++) {
      const line = MULTIPART_RUNTIME_OBSERVATION_PREFIX + JSON.stringify({
        phase: "canonical_execute", outcome: "threw", category: "unknown",
      })
      captureMultipartRuntimeObservationLine(observations, line)
    }
    expect(observations).toHaveLength(MULTIPART_RUNTIME_OBSERVATION_LIMIT)
    expect(multipartRuntimeObservationProjection(observations)).toEqual({ state: "ambiguous" })
  })
})

type MultipartWakeAttempt = Readonly<{ turnId: string; sessionId: string; ownerId: string }>

const MULTIPART_DLQ_REASONS = ["schema_invalid_payload", "max_retries_exhausted"]
const MULTIPART_DLQ_ERRORS = ["invalid_payload", "turn_execution_error", "cognitive_agenda_resume_fence_invalid", "lease_not_available", "lease_lost"]
const MULTIPART_LEASE_RESULTS = ["queued", "waiting_for_dependency", "waiting_for_approval", "waiting_for_user", "interrupted", "failed", "completed"]
const MULTIPART_QUEUE_RESULT_REASONS = {
  skipped: ["lease_not_available", "lease_lost"],
  requeued: ["session_pause_requested", "lease_lost", "question_steering_refresh_committed"],
  dead_lettered: MULTIPART_DLQ_REASONS,
} as const

function multipartAttemptMatches(payload: Record<string, unknown> | null, attempt: MultipartWakeAttempt) {
  return payload?.turnId === attempt.turnId && payload.sessionId === attempt.sessionId && payload.ownerId === attempt.ownerId
}

function multipartAttemptCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 100_000 ? value : null
}

function multipartTurnDlqProjection(rows: readonly { aggregateId: string; topic: string; idempotencyKey: string; payload: unknown }[],
  attempt: MultipartWakeAttempt) {
  if (rows.length === 0) return { state: "missing" as const }
  if (rows.length > 1) return { state: "ambiguous" as const }
  const row = rows[0], payload = jsonRecord(row?.payload)
  if (!row || row.topic !== "agent.turn.dlq" || row.aggregateId !== attempt.turnId || !payload
    || Object.keys(payload).sort().join(",") !== "attemptsMade,error_code,ownerId,reason_code,sessionId,turnId"
    || !multipartAttemptMatches(payload, attempt)) return { state: "invalid" as const }
  const { reason_code: reasonCode, error_code: errorCode } = payload
  const attemptsMade = multipartAttemptCount(payload.attemptsMade)
  if (!attemptsMade || typeof reasonCode !== "string" || !MULTIPART_DLQ_REASONS.includes(reasonCode)
    || typeof errorCode !== "string" || !MULTIPART_DLQ_ERRORS.includes(errorCode)
    || row.idempotencyKey !== `turn-dlq:${attempt.turnId}:${attemptsMade}:${reasonCode}`) return { state: "invalid" as const }
  return { state: "exact" as const, reasonCode, errorCode, attemptsMade }
}

function multipartTurnReturnvalueProjection(value: unknown) {
  if (value == null) return { state: "missing" as const }
  const result = jsonRecord(value), status = result?.status, reasonCode = result?.reasonCode
  if (typeof status !== "string") return { state: "invalid" as const, reason: "status_missing" as const }
  if (MULTIPART_LEASE_RESULTS.includes(status) && reasonCode === undefined) {
    return { state: "exact" as const, status, reasonCode: null }
  }
  if (typeof reasonCode === "string" && Object.hasOwn(MULTIPART_QUEUE_RESULT_REASONS, status)
    && (MULTIPART_QUEUE_RESULT_REASONS[status as keyof typeof MULTIPART_QUEUE_RESULT_REASONS] as readonly string[]).includes(reasonCode)) {
    return { state: "exact" as const, status, reasonCode }
  }
  return { state: "invalid" as const,
    reason: Object.hasOwn(MULTIPART_QUEUE_RESULT_REASONS, status) ? "reason_unrecognized" as const : "status_unrecognized" as const }
}

function multipartTurnJobProjection(value: unknown, expectedJobId: string | null, attempt: MultipartWakeAttempt) {
  if (value == null) return { state: "missing" as const }
  const job = jsonRecord(value), payload = jsonRecord(job?.data)
  if (!expectedJobId) return { state: "invalid" as const, reason: "expected_job_id_missing" as const }
  if (!job) return { state: "invalid" as const, reason: "job_record_invalid" as const }
  if (job.id !== expectedJobId) return { state: "invalid" as const, reason: "job_id_mismatch" as const }
  if (job.name !== "turn") return { state: "invalid" as const, reason: "job_name_mismatch" as const }
  if (!payload) return { state: "invalid" as const, reason: "payload_invalid" as const }
  if (Object.keys(payload).sort().join(",") !== "ownerId,sessionId,turnId") return { state: "invalid" as const, reason: "payload_shape_mismatch" as const }
  if (payload.turnId !== attempt.turnId) return { state: "invalid" as const, reason: "turn_mismatch" as const }
  if (payload.sessionId !== attempt.sessionId) return { state: "invalid" as const, reason: "session_mismatch" as const }
  if (payload.ownerId !== attempt.ownerId) return { state: "invalid" as const, reason: "owner_mismatch" as const }
  return { state: "exact" as const, attemptsMade: multipartAttemptCount(job.attemptsMade),
    attemptsStarted: multipartAttemptCount(job.attemptsStarted), attemptLimit: multipartAttemptCount(jsonRecord(job.opts)?.attempts),
    result: multipartTurnReturnvalueProjection(job.returnvalue) }
}

describe("multipart resumed Turn queue diagnostic", () => {
  const attempt = { turnId: "private-fill-turn", sessionId: "private-session", ownerId: "wakeup:private-event" }
  const reasonCode = "max_retries_exhausted", errorCode = "turn_execution_error", attemptsMade = 5
  const dlq = { topic: "agent.turn.dlq", aggregateId: attempt.turnId, idempotencyKey: `turn-dlq:${attempt.turnId}:${attemptsMade}:${reasonCode}`,
    payload: { ...attempt, attemptsMade, reason_code: reasonCode, error_code: errorCode } }
  const job = { id: "private-resumed-queue-job", name: "turn", data: attempt, attemptsMade: 5, attemptsStarted: 5, opts: { attempts: 5 },
    returnvalue: { status: "dead_lettered", reasonCode, summary: "private exception prose", waitId: "private-wait" } }

  it("reports closed durable DLQ and queue outcomes for the exact approval-wakeup owner", () => {
    const stored = multipartTurnDlqProjection([dlq], attempt)
    const delivered = multipartTurnJobProjection(job, job.id, attempt)
    expect(stored).toEqual({ state: "exact", reasonCode, errorCode, attemptsMade })
    expect(delivered).toEqual({ state: "exact", attemptsMade: 5, attemptsStarted: 5, attemptLimit: 5,
      result: { state: "exact", status: "dead_lettered", reasonCode } })
    expect(JSON.stringify({ stored, delivered })).not.toContain("private")
  })

  it("distinguishes no DLQ, ambiguity, and invalid or foreign durable evidence", () => {
    expect(multipartTurnDlqProjection([], attempt)).toEqual({ state: "missing" })
    expect(multipartTurnDlqProjection([dlq, dlq], attempt)).toEqual({ state: "ambiguous" })
    const badRows = [{ ...dlq, idempotencyKey: "foreign-key" }, { ...dlq, aggregateId: "foreign-aggregate" },
      ...[{ turnId: "foreign-turn" }, { sessionId: "foreign-session" }, { ownerId: "foreign-owner" }, { attemptsMade: 0 },
        { reason_code: "private reason" }, { error_code: "private backend error" }, { rawError: "private prose" }]
        .map(overrides => ({ ...dlq, payload: { ...dlq.payload, ...overrides } }))]
    for (const row of badRows) expect(multipartTurnDlqProjection([row], attempt)).toEqual({ state: "invalid" })
  })

  it("fails closed on queue identity drift and unallowlisted result values or reason pairs", () => {
    expect(multipartTurnJobProjection(undefined, job.id, attempt)).toEqual({ state: "missing" })
    const mismatches: Array<[unknown, string]> = [
      [{ ...job, id: "wrong-job" }, "job_id_mismatch"], [{ ...job, name: "wrong-name" }, "job_name_mismatch"],
      ...[{ ownerId: "wrong-owner", reason: "owner_mismatch" }, { sessionId: "wrong-session", reason: "session_mismatch" },
        { turnId: "wrong-turn", reason: "turn_mismatch" }]
        .map(({ reason, ...overrides }) => [{ ...job, data: { ...attempt, ...overrides } }, reason] as [unknown, string]),
      [{ ...job, data: { ...attempt, extra: true } }, "payload_shape_mismatch"],
    ]
    for (const [mismatch, reason] of mismatches) {
      expect(multipartTurnJobProjection(mismatch, job.id, attempt)).toEqual({ state: "invalid", reason })
    }
    for (const value of ["private text", { status: "private status", reasonCode },
      { status: "requeued", reasonCode }, { status: "dead_lettered", reasonCode: "private reason" }]) {
      expect(multipartTurnJobProjection({ ...job, returnvalue: value }, job.id, attempt)).toMatchObject({ result: { state: "invalid" } })
    }
    expect(multipartTurnJobProjection({ ...job, returnvalue: null, attemptsStarted: Infinity, attemptsMade: -1 }, job.id, attempt))
      .toMatchObject({ attemptsMade: null, attemptsStarted: null, result: { state: "missing" } })
    expect(multipartTurnJobProjection({ ...job, returnvalue: { status: "failed", summary: "private text" } }, job.id, attempt))
      .toMatchObject({ result: { state: "exact", status: "failed", reasonCode: null } })
  })
})

async function readMultipartWakeDiagnostic(scope: MultipartWakeScope, runtimeWorker?: Child) {
  const { userId, sessionId, jobId, applicationTaskId, fillTurnId, rootTaskId, approvalId, priorLeaseVersion } = scope
  const turnScope = { sessionId, turnId: fillTurnId }
  const waitItemId = "agent-wait:approval:" + approvalId
  const [session, approval, turn, applicationTask] = await Promise.all([
    testDb.agentSession.findFirst({ where: { id: sessionId, userId, source: "application_full_loop" }, select: { status: true } }),
    testDb.agentApproval.findFirst({ where: {
      id: approvalId, userId, sessionId, jobId, taskId: applicationTaskId, turnId: fillTurnId, type: "submit_application",
      turn: { id: fillTurnId, userId, sessionId, rootTaskId },
    }, select: { status: true, toolCallId: true } }),
    testDb.agentTurn.findFirst({ where: { id: fillTurnId, userId, sessionId, rootTaskId }, select: { status: true, error: true } }),
    testDb.applicationTask.findFirst({ where: { id: applicationTaskId, userId, sessionId, jobId, fillTurnId,
      fillTurnSessionId: sessionId, fillTurnUserId: userId }, select: { status: true, checkpoint: true, workerTaskId: true } }),
  ])
  if (!session || !approval || !turn) return MULTIPART_WAKE_UNAVAILABLE

  const [wakeEvents, pauseEvent, lastStep] = await Promise.all([
    testDb.agentEvent.findMany({ where: { ...turnScope, itemId: waitItemId, type: "turn.wakeup", actor: "user" },
      take: 2, select: { id: true, sequence: true, payload: true } }),
    testDb.agentEvent.findFirst({ where: { ...turnScope, type: { in: ["session.pause_requested", "session.resume_requested"] } },
      orderBy: { sequence: "desc" }, select: { type: true } }),
    testDb.agentStep.findFirst({ where: { ...turnScope, taskId: rootTaskId }, orderBy: { ordinal: "desc" },
      select: { id: true, status: true, errorCode: true } }),
  ])
  const wake = wakeEvents[0]
  const payload = jsonRecord(wake?.payload)
  if (wakeEvents.length > 1 || (wake && (payload?.waitKind !== "approval" || payload.waitId !== approvalId
    || payload.itemId !== waitItemId || payload.turnId !== fillTurnId || payload.toolCallId !== approval.toolCallId
    || payload.status !== "approved"))) return MULTIPART_WAKE_UNAVAILABLE

  // Only the resume event caused by this approval proves a requeue. The initial Fill already had a dispatch.
  const resumed = wake ? await testDb.agentEvent.findFirst({
    where: { ...turnScope, itemId: waitItemId, type: "turn.resumed", actor: "system", causationId: wake.id,
      idempotencyKey: "agent-wakeup:" + wake.id + ":resumed", sequence: { gt: wake.sequence } },
    select: { sequence: true, createdAt: true },
  }) : null
  const [checkpoint, modelStartedEvents] = await Promise.all([
    reviewedWakeupCheckpoint(userId, sessionId, fillTurnId, waitItemId),
    resumed && lastStep ? testDb.agentEvent.findMany({ where: { ...turnScope, taskId: rootTaskId, type: "model.started",
      actor: "orchestrator", correlationId: lastStep.id, idempotencyKey: `turn:${fillTurnId}:event:model-started:${lastStep.id}`,
      sequence: { gt: resumed.sequence } }, orderBy: { sequence: "asc" }, take: 2,
    select: { id: true, sessionId: true, turnId: true, taskId: true, itemId: true, type: true, actor: true,
      correlationId: true, idempotencyKey: true, sequence: true, payload: true } }) : [],
  ])
  const modelStepId = typeof lastStep?.id === "string" ? lastStep.id : ""
  const modelEventScope = { sessionId, turnId: fillTurnId, rootTaskId, stepId: modelStepId }
  const modelStart = resumed && modelStartedEvents.length === 1
    && exactMultipartModelEvent(modelStartedEvents[0], modelEventScope, "model.started", resumed.sequence)
    ? modelStartedEvents[0] : null
  if (!checkpoint.turn || checkpoint.wakeup.eventCount !== wakeEvents.length) return MULTIPART_WAKE_UNAVAILABLE
  // The actual wake consumer binds its resumed delivery to this durable event's lease owner.
  const attempt = wake && resumed ? { ...turnScope, ownerId: `wakeup:${wake.id}` } : null
  const generation = checkpoint.dispatch?.published ? checkpoint.queue.generation : null
  const resumedJobId = attempt && generation !== null ? `agent-turn-${Buffer.from(fillTurnId, "utf8").toString("base64url")}-${generation}` : null
  const [rootRows, failedEvents, dlqRows, resumedJob, modelFailedEvents] = await Promise.all([
    testDb.subAgentTask.findMany({ where: { id: rootTaskId, rootTaskId, parentTaskId: null, sessionId, turnId: fillTurnId,
      role: "orchestrator", taskType: "root", turn: { is: { id: fillTurnId, sessionId, userId } } }, take: 2,
    select: { id: true, rootTaskId: true, parentTaskId: true, sessionId: true, turnId: true, role: true, taskType: true, status: true, failureReason: true } }),
    testDb.agentEvent.findMany({ where: { sessionId, turnId: fillTurnId, taskId: rootTaskId, type: "turn.failed",
      actor: "orchestrator", correlationId: fillTurnId,
      idempotencyKey: { startsWith: `turn:${fillTurnId}:event:turn-failed:` } }, orderBy: { sequence: "desc" }, take: 2,
    select: { id: true, sessionId: true, turnId: true, taskId: true, type: true, actor: true, correlationId: true,
      itemId: true, sequence: true, idempotencyKey: true, payload: true } }),
    resumed ? testDb.agentOutbox.findMany({ where: { topic: "agent.turn.dlq", aggregateId: fillTurnId,
      createdAt: { gte: resumed.createdAt } }, take: 2, select: { topic: true, aggregateId: true, idempotencyKey: true, payload: true } }) : [],
    resumedJobId === null ? undefined : turnQueue?.getJob(resumedJobId),
    modelStart ? testDb.agentEvent.findMany({ where: { ...turnScope, taskId: rootTaskId, type: "model.failed", actor: "orchestrator",
      correlationId: modelStepId, idempotencyKey: `turn:${fillTurnId}:event:model-failed:${modelStepId}`,
      sequence: { gt: modelStart.sequence } }, orderBy: { sequence: "asc" }, take: 2,
    select: { id: true, sessionId: true, turnId: true, taskId: true, itemId: true, type: true, actor: true,
      correlationId: true, idempotencyKey: true, sequence: true, payload: true } }) : [],
  ])
  const modelFailure = multipartModelFailureProjection({ ...modelEventScope, resumedSequence: resumed?.sequence ?? BigInt(0),
    modelStartedEvents, modelFailedEvents, stepErrorCode: lastStep?.errorCode })
  const rootFailure = multipartRootFailureProjection({ rootRows, failedEvents, userId, sessionId, turnId: fillTurnId,
    rootTaskId, turnStatus: turn.status, turnError: turn.error })

  const wakeOutbox = checkpoint.wakeup.outbox
  return {
    approval: multipartDiagnosticState(approval.status, ["pending", "approved", "rejected", "expired", "consumed"]),
    wait: checkpoint.wait?.status ?? "missing",
    wake: {
      recorded: Boolean(wake),
      outbox: !wakeOutbox ? "missing" : wakeOutbox.published ? "published" : wakeOutbox.lastError ? "errored" : "pending",
      errorCode: diagnosticMachineErrorCode(wakeOutbox?.lastError) ?? "none",
    },
    requeuedByApproval: Boolean(resumed),
    dispatch: !resumed ? "not_requeued" : !checkpoint.dispatch ? "missing" : checkpoint.dispatch.published ? "published" : "pending",
    turnQueuePaused: typeof checkpoint.queue.paused === "boolean" ? checkpoint.queue.paused : "unknown",
    turnJob: resumed ? checkpoint.queue.state ?? "unknown" : "not_requeued",
    turnJobStarted: Boolean(resumed && checkpoint.queue.exactJob && (checkpoint.queue.attemptsStarted ?? 0) > 0),
    turnDlq: attempt ? multipartTurnDlqProjection(dlqRows, attempt) : { state: "not_requeued" as const },
    turnJobResult: attempt ? multipartTurnJobProjection(resumedJob, resumedJobId, attempt) : { state: "not_requeued" as const },
    session: {
      status: multipartDiagnosticState(session.status, ["running", "waiting_for_user", "paused", "completed", "failed", "aborted", "archived"]),
      pauseRequested: pauseEvent?.type === "session.pause_requested",
    },
    applicationTask: {
      state: applicationTask ? "exact" : "missing",
      status: multipartDiagnosticState(applicationTask?.status,
        ["waiting_for_authorization", "waiting_for_user", "filling", "submitted", "failed", "cancelled"]),
      checkpoint: multipartDiagnosticState(applicationTask?.checkpoint,
        ["form_filled", "review_requested", "submission_authorized", "browser_active", "submission_request_started",
          "submission_uncertain", "submission_verified", "submission_cancelled", "user_takeover"]),
      workerTaskBound: Boolean(applicationTask?.workerTaskId?.trim()),
    },
    turn: {
      status: checkpoint.turn.status ?? "missing",
      errorCode: rootFailure.turnErrorCode,
      leaseAdvanced: checkpoint.turn.leaseVersion !== null && checkpoint.turn.leaseVersion > priorLeaseVersion,
      leaseLive: checkpoint.turn.leaseLive,
    },
    root: {
      status: rootFailure.rootStatus,
      failureReasonCode: rootFailure.rootFailureReasonCode,
      terminalEvent: { state: rootFailure.terminalEventState, errorCode: rootFailure.terminalEventErrorCode },
      lastStep: multipartDiagnosticState(lastStep?.status, ["queued", "running", "streaming", "waiting_for_tool", "completed", "failed", "interrupted", "cancelled"]),
      errorCode: diagnosticMachineErrorCode(lastStep?.errorCode) ?? "none",
      modelStartedAfterWake: Boolean(modelStart),
      modelFailure,
    },
    runtimeObservation: multipartRuntimeObservationProjection(runtimeWorker?.runtimeObservationLines),
  }
}

function captureMultipartWakeDiagnostic(scope: MultipartWakeScope, ack?: Response, runtimeWorker?: Child) {
  return beforeDeadline(async () => {
    const [sample, projection] = await Promise.all([
      readMultipartWakeDiagnostic(scope, runtimeWorker),
      ack ? jsonResponse(ack).then(multipartApprovalProjection) : undefined,
    ])
    if (sample === MULTIPART_WAKE_UNAVAILABLE) return sample
    return { ...sample, ...(projection === undefined ? {} : { approvalProjection: projection }) }
  }, Date.now() + 2_000).catch(() => MULTIPART_WAKE_UNAVAILABLE)
}

type MultipartWakeDiagnostic = Awaited<ReturnType<typeof captureMultipartWakeDiagnostic>>

async function startReviewedSource(label: ReviewedSourceLabel, reportBoundary?: (boundary: ReviewedSourceStartBoundary) => void): Promise<ReviewedScenario> {
  const order = label === "stop-first" || label === "grant-first" ? label : undefined
  const candidate = order ? completedFillCandidates[order]
    : label === "multipart" ? multipartCandidate : label === "pre-intent" ? preIntentCandidate : undefined
  reportBoundary?.("seed")
  const { userId, id: resumeId } = await seedCandidate(candidate)
  reportBoundary?.("worker")
  if (!worker || exited(worker)) {
    if (order || label === "pre-intent") throw new Error("reviewed_pre_intent_worker_inactive")
    worker = spawnFixture("worker")
    await waitLine(worker, "WORKER_READY", 90_000)
  }
  const scope = { userId, jobId: `full-loop-reviewed-job-${runId}-${label}`, sessionId: `full-loop-reviewed-session-${runId}-${label}` }
  reviewedScopes.push(scope)
  reportBoundary?.("job")
  await testDb.job.create({ data: {
    id: scope.jobId, userId, company: "ApplyMate Synthetic Fixture Employer", role: "Software Engineer", location: "Dublin",
    url: order ? reviewedCompletedFillDestination : label === "multipart" ? reviewedMultipartDestination : reviewedDestination,
    description: "Synthetic selected-job description for isolated reviewed form-fill testing.",
    keywords: "TypeScript", score: 92, workflowState: "ready_to_apply", status: "saved",
  } })
  reportBoundary?.("session")
  await testDb.agentSession.create({ data: { id: scope.sessionId, userId, goal: "Review a synthetic job application", status: "running", source: "application_full_loop" } })
  const token = await signedBearer(userId)
  reportBoundary?.("message_route")
  const { POST: message } = await import("@/app/api/agent/sessions/[id]/messages/route")
  const response = await message(apiRequest(`/api/agent/sessions/${scope.sessionId}/messages`, token, "POST", {
    clientMessageId: `reviewed-source-${runId}-${label}`, delivery: "follow_up",
    content: [{ type: "text", text: reviewedGoal }], selectedJobPreparation: { jobId: scope.jobId },
  }), { params: Promise.resolve({ id: scope.sessionId }) })
  reportBoundary?.("message_post")
  expect(response.status).toBe(202)
  const sourceTurnId = jsonString(await jsonResponse(response), "turnId")
  if (!sourceTurnId) throw new Error("reviewed_source_turn_missing")
  reportBoundary?.("source_turn")
  let turn: Awaited<ReturnType<typeof reviewedTurnTerminal>>
  try { turn = await reviewedTurnTerminal(userId, scope.sessionId, sourceTurnId) }
  catch (error) {
    try { await emitReviewedSourceTurnFailure(userId, scope.sessionId, sourceTurnId, error) } catch { /* Preserve the source wait failure. */ }
    throw error
  }
  if (turn.status !== "completed") {
    try { await emitReviewedSourceTurnFailure(userId, scope.sessionId, sourceTurnId,
      new Error("reviewed_source_turn_already_terminal"), true) } catch { /* Preserve the source terminal result. */ }
    throw new Error(`reviewed_source_turn_failed: ${diagnosticMachineErrorCode(turn.error) ?? "unknown"}`)
  }
  expect(turn).toMatchObject({ source: "user", executionMode: "canonical_task_graph", input: { selectedJobPreparation: { jobId: scope.jobId } } })
  reportBoundary?.("source_root")
  if (!turn.rootTaskId) throw new Error("reviewed_source_root_missing")
  const completedStep = await testDb.agentStep.findFirst({ where: { sessionId: scope.sessionId, turnId: sourceTurnId,
    taskId: turn.rootTaskId, status: "completed", errorCode: null }, orderBy: { ordinal: "desc" }, select: { id: true } })
  const model = completedStep ? await readReviewedSourceModelOutcome({ sessionId: scope.sessionId, turnId: sourceTurnId,
    rootTaskId: turn.rootTaskId, stepId: completedStep.id }) : null
  if (!model || model.state !== "completed" || !model.started) throw new Error("reviewed_source_model_start_readback_missing")
  return { ...scope, resumeId, token, sourceTurnId, sourceRootId: turn.rootTaskId }
}

async function readReviewedSourceProof(scenario: ReviewedScenario) {
  const { validateRoleResult } = await import("../../../../../../worker/src/runtime/subagents/role-results")
  const { userId, sessionId, jobId, sourceTurnId, sourceRootId } = scenario
  const children = await testDb.subAgentTask.findMany({ where: { sessionId, turnId: sourceTurnId, rootTaskId: sourceRootId,
    role: { in: ["writer", "reviewer"] }, status: "completed" }, select: { id: true, role: true, result: true } })
  expect(children.map(child => child.role).sort()).toEqual(["reviewer", "writer"])
  const writer = children.find(child => child.role === "writer")!, reviewer = children.find(child => child.role === "reviewer")!
  const draft = validateRoleResult(jsonRecord(writer.result)?.structuredResult, "writer")
  const checked = validateRoleResult(jsonRecord(reviewer.result)?.structuredResult, "reviewer")
  expect(checked.reviewStatus).toBe("passed")
  const artifact = draft.artifactRef
  expect(checked.artifactRef).toEqual(artifact)
  const where = { userId, sessionId, jobId, artifactId: artifact.artifactId, version: artifact.version }
  const [versions, reviews, graph] = await Promise.all([
    testDb.agentArtifactVersion.findMany({ where, select: { taskId: true, content: true, contentHash: true, sourceDigest: true } }),
    testDb.agentArtifactReview.findMany({ where, select: { taskId: true, toolCallId: true, status: true, reviewHash: true } }),
    testDb.agentItem.findFirstOrThrow({ where: { sessionId, turnId: sourceTurnId, taskId: sourceRootId, type: "task_graph" }, select: { revision: true } }),
  ])
  expect(versions).toHaveLength(1)
  // Keep the synthetic bytes out of failure output.
  expect(versions[0]?.content === reviewedLetter).toBe(true)
  expect(versions[0]).toMatchObject({ taskId: writer.id, contentHash: artifact.contentHash, sourceDigest: artifact.sourceDigest })
  expect(reviews).toHaveLength(1)
  expect(reviews[0]).toMatchObject({ taskId: reviewer.id, status: "passed", reviewHash: checked.reviewHash })
  return { jobId, sourceTurnId, rootTaskId: sourceRootId, graphRevision: graph.revision, writerTaskId: writer.id,
    reviewerTaskId: reviewer.id, reviewerToolCallId: reviews[0]!.toolCallId, reviewHash: checked.reviewHash,
    artifactId: artifact.artifactId, version: artifact.version, contentHash: artifact.contentHash, sourceDigest: artifact.sourceDigest }
}

async function issueReviewedWait(scenario: ReviewedScenario, label: string) {
  const diagnosticWorker = worker
  const priorIssuanceMarkerCount = diagnosticWorker?.lines.filter(line => line.startsWith(REVIEW_ISSUANCE_DIAGNOSTIC_PREFIX)).length ?? 0
  const priorReplayMarkerCount = diagnosticWorker?.lines.filter(line => line.startsWith(REVIEW_REPLAY_DIAGNOSTIC_PREFIX)).length ?? 0
  const { POST: review } = await import("@/app/api/agent/sessions/[id]/reviewed-application-review/route")
  const { userId, sessionId, jobId, sourceTurnId, token } = scenario
  const response = await review(apiRequest(`/api/agent/sessions/${sessionId}/reviewed-application-review`, token, "POST", {
    sourceTurnId, idempotencyKey: `reviewed-review-${runId}-${label}`,
  }), { params: Promise.resolve({ id: sessionId }) })
  expect(response.status).toBe(202)
  const reviewTurnId = jsonString(await jsonResponse(response), "turnId")
  if (!reviewTurnId) throw new Error("reviewed_application_review_turn_missing")
  const approvalId = `reviewed-application-review:${reviewTurnId}`, waitItemId = `agent-wait:approval:${approvalId}`
  const approval = await pollReviewed("reviewed_application_wait_timeout", async () => {
    const turn = await testDb.agentTurn.findFirst({ where: { id: reviewTurnId, sessionId, userId }, select: { status: true, error: true, leaseOwnerId: true } })
    if (turn?.status === "failed") {
      const stage = reviewIssuanceFailureStage(diagnosticWorker?.lines ?? [], priorIssuanceMarkerCount)
      const replayStage = reviewReplayFailureStage(diagnosticWorker?.lines ?? [], priorReplayMarkerCount)
      console.info(`reviewed_application_review_issuer_failure_stage=${stage}`)
      console.info(`reviewed_application_review_replay_failure_stage=${replayStage}`)
      throw new Error(`reviewed_application_review_failed: ${diagnosticMachineErrorCode(turn.error) ?? "unknown"}`)
    }
    return turn?.status === "waiting_for_approval" && turn.leaseOwnerId === null ? testDb.agentApproval.findUnique({ where: { id: approvalId } }) : null
  })
  expect(approval).toMatchObject({ userId, sessionId, jobId, turnId: reviewTurnId, type: "review_application", status: "pending" })
  if (!approval.taskId || !approval.expiresAt) throw new Error("reviewed_approval_scope_missing")
  const applicationTaskId = approval.taskId
  expect(await testDb.applicationTask.findUniqueOrThrow({ where: { id: applicationTaskId } })).toMatchObject({
    userId, sessionId, jobId, status: "waiting_for_user", checkpoint: "materials_ready", fillTurnId: null,
  })
  expect(await testDb.agentItem.findUniqueOrThrow({ where: { id: waitItemId } })).toMatchObject({
    sessionId, turnId: reviewTurnId, type: "approval_request", status: "started", revision: 0,
    content: { waitKind: "approval", approvalId, action: "review_application", impact: { externalSubmission: false, jobId } },
  })
  const path = `/api/agent/sessions/${sessionId}/approvals/${approvalId}`
  const context = { params: Promise.resolve({ id: sessionId, approvalId }) }
  const receipt = await import("@/app/api/agent/sessions/[id]/approvals/[approvalId]/route")
  const nonceResponse = await receipt.GET(apiRequest(path, token, "GET"), context)
  expect(nonceResponse.status).toBe(200)
  const receiptNonce = jsonString(await jsonResponse(nonceResponse), "receiptNonce")
  expect(Boolean(receiptNonce && /^[a-f0-9]{64}$/.test(receiptNonce))).toBe(true)
  const revision = await testDb.agentTurn.findUniqueOrThrow({ where: { id: reviewTurnId }, select: { revision: true } })
  return { approvalId, waitItemId, reviewTurnId, applicationTaskId, expiresAt: approval.expiresAt,
    approve: (label: string, ownerToken = token) => receipt.POST(apiRequest(path, ownerToken, "POST", {
      clientMessageId: `reviewed-decision-${runId}-${label}`, expectedTurnId: reviewTurnId, expectedRevision: revision.revision,
      decision: "approved", receiptNonce,
    }), context), refresh: (ownerToken: string) => receipt.GET(apiRequest(path, ownerToken, "GET"), context) }
}

async function assertNoReviewedSubmit(sessionId: string, applicationTaskId: string) {
  expect(await testDb.agentOutbox.count({ where: { aggregateId: sessionId, topic: "application.submit.dispatch" } })).toBe(0)
  expect((await submitQueueJobs()).filter(job => jsonString(job.data, "applicationTaskId") === applicationTaskId)).toHaveLength(0)
  const siteState = await requestFixtureStats()
  expect(siteState.reviewedSubmitCount).toBe(0)
  expect(siteState.blocked).toEqual([])
}

describeWithServices("ApplicationTask production full-loop PostgreSQL integration", () => {
  beforeAll(async () => {
    // This fixture creates a TaskGraph-bound fill; exercise the matching production PATCH route.
    priorApplicationFillTaskGraph = process.env.ENABLE_APPLICATION_FILL_TASKGRAPH
    process.env.ENABLE_APPLICATION_FILL_TASKGRAPH = "1"
    priorWorkerSecret = process.env.AGENT_WORKER_SECRET
    process.env.AGENT_WORKER_SECRET = reviewedBridgeSecret
    checkTlsAndIsolation()
    if (!enabled) return
    await Promise.all(tlsPaths.map(name => access(process.env[name]!)))
    await assertEgressBlocked()
    applyQueue = new Queue("apply-tasks", { connection: { host: "127.0.0.1", port: 6379, db: 15 } })
    completedFillQueue = new Queue("apply-completed-fill-v1", { connection: { host: "127.0.0.1", port: 6379, db: 15 } })
    turnQueue = new Queue("agent-turns", { connection: { host: "127.0.0.1", port: 6379, db: 15 } })
    subagentQueue = new Queue("agent-subagents", { connection: { host: "127.0.0.1", port: 6379, db: 15 } })
    if (await completedFillQueue.isPaused() || (await completedFillQueue.getJobs(liveApplyStates, 0, -1)).length !== 0) {
      throw new Error("completed_fill_fixture_private_queue_not_fresh")
    }
    await assertRestrictedTurnDispatchLogin()
    await testDb.$connect()
    dbConnected = true
    tenantProofKeyInstalled = true
    await testDb.$executeRaw`
      INSERT INTO app_private.tenant_context_signing_keys (key_id, signing_key, valid_from, valid_until)
      VALUES (${tenantProofKeyId}, decode(${tenantProofKeyHex}, 'hex'), clock_timestamp() - interval '1 minute', clock_timestamp() + interval '4 hours')
    `
    const observerUrl = `${DATABASE_URL}?application_name=${observerApplicationName}`
      + "&connection_limit=1&connect_timeout=2&pool_timeout=2&socket_timeout=2"
    completedFillObserver = new PrismaClient({ datasources: { db: { url: observerUrl } } })
    await requireTaggedConnection(completedFillObserver, observerApplicationName)
    await startReviewedBridge()
    site = spawnFixture("site")
    await waitLine(site, "FIXTURE_READY")
    worker = spawnFixture("worker")
    await waitLine(worker, "WORKER_READY", 90_000)
  }, 120_000)

  afterAll(async () => {
    let cleanupError: unknown
    if (tenantProofCapabilitiesGranted) {
      const revokes = [
        `REVOKE USAGE ON SCHEMA app_private FROM applymate_candidate`,
        `REVOKE EXECUTE ON FUNCTION app_private.app_read_runtime_feature_flag_decision(text, text, text) FROM applymate_candidate`,
        `REVOKE EXECUTE ON FUNCTION app_private.app_read_owned_application_artifact_status(text, text, text, text, text, jsonb) FROM applymate_candidate`,
        `REVOKE EXECUTE ON FUNCTION app_private.app_read_owned_cover_letter_head(text, text, text, integer, text) FROM applymate_candidate`,
        `REVOKE EXECUTE ON FUNCTION app_private.app_read_owned_reviewed_cover_letter_version(text, text, text, text, integer, text, text, text, text, text, text) FROM applymate_candidate`,
        `REVOKE EXECUTE ON FUNCTION app_private.register_reviewed_fill_handoff_owner(text) FROM applymate_candidate`,
        `REVOKE EXECUTE ON FUNCTION app_private.resolve_reviewed_fill_handoff_owner(text) FROM applymate_candidate`,
      ]
      for (const statement of revokes) {
        try { await testDb.$executeRawUnsafe(statement) }
        catch { cleanupError ??= new Error("full_loop_tenant_proof_capability_cleanup_unconfirmed") }
      }
      try {
        const access = await testDb.$queryRaw<Array<{
          candidate_schema_denied: boolean; candidate_functions_denied: boolean
          web_schema_denied: boolean; web_functions_denied: boolean
        }>>`
          SELECT NOT has_schema_privilege('applymate_candidate', 'app_private', 'USAGE') AS candidate_schema_denied,
            bool_and(NOT has_function_privilege('applymate_candidate', p.oid, 'EXECUTE')) AS candidate_functions_denied,
            NOT has_schema_privilege('applymate_full_loop_web', 'app_private', 'USAGE') AS web_schema_denied,
            bool_and(NOT has_function_privilege('applymate_full_loop_web', p.oid, 'EXECUTE')) AS web_functions_denied
          FROM pg_proc AS p
          WHERE p.pronamespace = 'app_private'::regnamespace
            AND p.proname IN ('verified_tenant_context_user_id', 'app_read_runtime_feature_flag_decision',
              'app_read_owned_application_artifact_status', 'app_read_owned_cover_letter_head',
              'app_read_owned_reviewed_cover_letter_version','register_reviewed_fill_handoff_owner',
              'resolve_reviewed_fill_handoff_owner')
        `
        if (access.length !== 1 || Object.values(access[0] ?? {}).some(value => value !== true)) {
          cleanupError ??= new Error("full_loop_tenant_proof_capability_cleanup_unconfirmed")
        }
      } catch { cleanupError ??= new Error("full_loop_tenant_proof_capability_acl_readback_unconfirmed") }
    }
    if (tenantProofKeyInstalled) {
      try { await testDb.$executeRaw`DELETE FROM app_private.tenant_context_signing_keys WHERE key_id = ${tenantProofKeyId}` }
      catch { cleanupError ??= new Error("full_loop_tenant_proof_key_cleanup_unconfirmed") }
    }
    try { await stopFixture(worker) } catch (error) { cleanupError ??= error }
    try { await stopFixture(site) } catch (error) { cleanupError ??= error }
    try { await stopReviewedBridge() } catch (error) { cleanupError ??= error }
    try { await completedFillObserver?.$disconnect() } catch (error) { cleanupError ??= error }
    try { await cleanRunArtifacts() } catch (error) { cleanupError ??= error }
    const queueCloseDeadline = Date.now() + 4_000
    try { await closeQueueWithinDeadline(applyQueue, queueCloseDeadline) } catch (error) { cleanupError ??= error }
    try { await closeQueueWithinDeadline(completedFillQueue, queueCloseDeadline) } catch (error) { cleanupError ??= error }
    try { await closeQueueWithinDeadline(turnQueue, queueCloseDeadline) } catch (error) { cleanupError ??= error }
    try { await closeQueueWithinDeadline(subagentQueue, queueCloseDeadline) } catch (error) { cleanupError ??= error }
    try { await testDb.$disconnect(); dbConnected = false } catch (error) { cleanupError ??= error }
    if (priorApplicationFillTaskGraph === undefined) delete process.env.ENABLE_APPLICATION_FILL_TASKGRAPH
    else process.env.ENABLE_APPLICATION_FILL_TASKGRAPH = priorApplicationFillTaskGraph
    if (priorWorkerSecret === undefined) delete process.env.AGENT_WORKER_SECRET
    else process.env.AGENT_WORKER_SECRET = priorWorkerSecret
    if (cleanupError) throw cleanupError
  }, 60_000)

  it("runs Gate → authenticated form answer → scoped submit approval → durable BullMQ/Worker with uncertain-submit no-replay", async () => {
    onTestFailed(async () => {
      let snapshot: unknown
      try {
        if (dbConnected) {
          const current = gateTaskId
            ? await testDb.applicationTask.findUnique({ where: { id: gateTaskId } }) as ApplicationTaskRow | null
            : null
          snapshot = await taskRuntimeDiagnostics(current)
        } else {
          snapshot = {
            dbConnected,
            fixtureStats: await requestFixtureStats().then(fixtureStatsSummary).catch(() => ({ errorPresent: true })),
            applicationFillExecutorTraces: applicationFillExecutorTraces(worker),
            applicationFillStageTraces: applicationFillStageTraces(worker),
            workerExited: worker ? exited(worker) : null,
            worker: worker ? childSummary(worker) : null,
            site: site ? childSummary(site) : null,
          }
        }
      } catch {
        snapshot = { diagnosticErrorPresent: true }
      }
      process.stderr.write(`APPLICATION_TASK_FULL_LOOP_FAILURE ${JSON.stringify(snapshot)}\n`)
    })
    checkTlsAndIsolation()
    const [{ db }, { runGate }, { AgentCommandService }, { formAnswerKeyForSelector }] = await Promise.all([
      import("@/lib/db"), import("@/lib/agent/stages/gate"),
      import("@/lib/agent/control-plane/commands/agent-command-service"),
      import("../../../../../../worker/src/form-answer-key"),
    ])
    expect(db).toBeDefined()
    const resume = await seedCandidate()
    const foreignUser = await testDb.user.create({ data: { id: ids.foreignUser, email: `${ids.foreignUser}@example.test`, name: "Other Candidate", plan: "pro" } })
    createdUsers.push(foreignUser.id)
    const job = await testDb.job.create({ data: {
      id: ids.job, userId: ids.user, company: "ApplyMate Synthetic Fixture Employer", role: "Software Engineer", location: "Dublin",
      url: "https://boards.greenhouse.io/example/jobs/1", description: "Synthetic role description for isolated form-fill testing.", keywords: "TypeScript", score: 92,
      workflowState: "ready_to_apply", status: "saved",
    } })
    await testDb.agentSession.create({ data: { id: ids.session, userId: ids.user, goal: "Create and safely complete a synthetic job application", status: "running", source: "application_full_loop" } })
    const featureEnvironment = platformEnvironment(process.env)
    const existingFeatureFlag = await testDb.platformFeatureFlag.findUnique({
      where: { key_environment: { key: "AGENT_EVENT_SSE_V2", environment: featureEnvironment } }, select: { id: true },
    })
    if (existingFeatureFlag) throw new Error("full_loop_feature_flag_fixture_not_isolated")
    const featureFlag = await testDb.platformFeatureFlag.create({ data: {
      id: `full-loop-feature-flag-${runId}`, key: "AGENT_EVENT_SSE_V2", environment: featureEnvironment,
      enabled: true, rolloutPercent: 0, targetPlans: [], targetUserIds: [ids.user], status: "active", version: 1,
      createdById: ids.user, updatedById: ids.user,
    }, select: { id: true } })
    createdFeatureFlagId = featureFlag.id
    await testDb.agentTurn.create({ data: {
      id: ids.gateTurn, userId: ids.user, sessionId: ids.session, source: "user", status: "waiting_for_approval",
      input: { goal: "Review synthetic application materials" }, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {},
    } })
    await testDb.agentExecution.create({ data: {
      id: ids.execution, userId: ids.user, sessionId: ids.session, status: "running", checkpoint: "gate", attemptCount: 1,
    } })

    const sseOwnerToken = await signedBearer(ids.user)
    const { db: restrictedWebDb } = await import("@/lib/db")
    const roleEvidence = await runWithTenantContext(ids.user, () => restrictedWebDb.$transaction(tx => tx.$queryRaw<Array<{
      web_login: boolean; candidate_role: boolean
    }>>`SELECT session_user = 'applymate_full_loop_web' AS web_login,
      current_user = 'applymate_candidate' AS candidate_role`))
    expect(roleEvidence).toEqual([{ web_login: true, candidate_role: true }])
    tenantProofCapabilitiesGranted = true

    const deniedDirectReads = await runWithTenantContext(ids.user, async () => {
      const readDenied = async (read: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
        try { await restrictedWebDb.$transaction(read); return false } catch (error) { return isPgPermissionDenied(error) }
      }
      return {
        featureFlag: await readDenied(tx => tx.$queryRaw`SELECT "id" FROM public."PlatformFeatureFlag" LIMIT 1`),
        artifact: await readDenied(tx => tx.$queryRaw`SELECT "id" FROM public.agent_artifact LIMIT 1`),
        artifactVersion: await readDenied(tx => tx.$queryRaw`SELECT "content" FROM public.agent_artifact_version LIMIT 1`),
        artifactReview: await readDenied(tx => tx.$queryRaw`SELECT "status" FROM public.agent_artifact_review LIMIT 1`),
      }
    })
    expect(deniedDirectReads).toEqual({ featureFlag: true, artifact: true, artifactVersion: true, artifactReview: true })

    const proofOwnerAudit = await testDb.$queryRaw<Array<{
      function_count: number; all_security_definer: boolean; dedicated_owner: boolean; owner_restricted: boolean
      owner_not_target_table_owner: boolean; owner_can_read_required_flag_columns: boolean
      owner_cannot_read_flag_audit_columns: boolean; owner_can_read_artifact_scope_columns: boolean
      owner_cannot_read_unneeded_artifact_columns: boolean; owner_has_no_table_level_select: boolean
      owner_can_read_reviewed_version_scope_columns: boolean; owner_cannot_read_unneeded_version_columns: boolean
      owner_can_read_reviewed_receipt_scope_columns: boolean; owner_cannot_read_unneeded_review_columns: boolean
      owner_can_read_handoff_scope_columns: boolean; owner_cannot_read_unneeded_handoff_columns: boolean
      candidate_cannot_execute_other_private_functions: boolean; candidate_can_execute_reviewed_version: boolean
      candidate_can_register_handoff_owner: boolean; candidate_can_resolve_handoff_owner: boolean
      candidate_cannot_access_handoff_tables: boolean
      candidate_can_use_private_schema: boolean; candidate_cannot_access_key: boolean
      candidate_not_owner_member: boolean; web_not_owner_member: boolean
      owner_has_no_members: boolean; owner_has_no_memberships: boolean
      web_can_use_private_schema: boolean
      web_cannot_execute_other_private_functions: boolean; web_can_execute_reviewed_version: boolean
      web_can_register_handoff_owner: boolean; web_can_resolve_handoff_owner: boolean
      web_cannot_access_handoff_tables: boolean; web_cannot_access_key: boolean
      old_artifact_capability_absent: boolean
      owner_cannot_read_user_email: boolean; owner_can_read_auth_version: boolean
    }>>`
      SELECT count(*)::int AS function_count,
        bool_and(p.prosecdef) AS all_security_definer,
        bool_and(owner.rolname = 'applymate_tenant_proof_owner') AS dedicated_owner,
        bool_and(NOT owner.rolcanlogin AND NOT owner.rolsuper AND NOT owner.rolbypassrls
          AND NOT owner.rolcreatedb AND NOT owner.rolcreaterole) AS owner_restricted,
        bool_and(NOT EXISTS (
          SELECT 1 FROM pg_class AS target JOIN pg_namespace AS schema ON schema.oid = target.relnamespace
          WHERE schema.nspname = 'public' AND target.relname IN ('User', 'PlatformFeatureFlag', 'agent_artifact',
            'agent_artifact_version', 'agent_artifact_review', 'agent_sessions', 'application_tasks',
            'agent_approvals', 'application_task_events', 'agent_outbox')
          AND target.relowner = 'applymate_tenant_proof_owner'::regrole
        )) AS owner_not_target_table_owner,
      (SELECT bool_and(has_column_privilege('applymate_tenant_proof_owner', 'public."PlatformFeatureFlag"', column_name, 'SELECT'))
        FROM unnest(ARRAY['key','environment','enabled','rolloutPercent','targetPlans','targetUserIds','status','rollbackAt']) AS flag_column(column_name))
        AS owner_can_read_required_flag_columns,
      NOT EXISTS (SELECT 1 FROM unnest(ARRAY['id','version','createdById','approvedById','updatedById','createdAt','updatedAt']) AS flag_column(column_name)
        WHERE has_column_privilege('applymate_tenant_proof_owner', 'public."PlatformFeatureFlag"', flag_column.column_name, 'SELECT'))
        AS owner_cannot_read_flag_audit_columns,
      (SELECT bool_and(has_column_privilege('applymate_tenant_proof_owner', 'public.agent_artifact', column_name, 'SELECT'))
        FROM unnest(ARRAY['id','content','userId','jobId','artifactType','lifecycle','version','hash','baseId','baseHash',
          'previousHash','constraintHash','provenanceRefs','evidenceRefs']) AS artifact_column(column_name))
        AS owner_can_read_artifact_scope_columns,
      NOT EXISTS (SELECT 1 FROM unnest(ARRAY['createdAt','updatedAt']) AS artifact_column(column_name)
        WHERE has_column_privilege('applymate_tenant_proof_owner', 'public.agent_artifact', artifact_column.column_name, 'SELECT'))
        AS owner_cannot_read_unneeded_artifact_columns,
      (SELECT bool_and(has_column_privilege('applymate_tenant_proof_owner', 'public.agent_artifact_version', column_name, 'SELECT'))
        FROM unnest(ARRAY['content','userId','sessionId','jobId','artifactId','version','artifactType','contentHash','sourceDigest','taskId']) AS version_column(column_name))
        AS owner_can_read_reviewed_version_scope_columns,
      NOT EXISTS (SELECT 1 FROM unnest(ARRAY['id','constraintHash','provenanceRefs','evidenceRefs','baseId','baseHash','previousHash','toolCallId','requestHash','createdAt']) AS version_column(column_name)
        WHERE has_column_privilege('applymate_tenant_proof_owner', 'public.agent_artifact_version', version_column.column_name, 'SELECT'))
        AS owner_cannot_read_unneeded_version_columns,
      (SELECT bool_and(has_column_privilege('applymate_tenant_proof_owner', 'public.agent_artifact_review', column_name, 'SELECT'))
        FROM unnest(ARRAY['userId','sessionId','jobId','artifactId','version','contentHash','sourceDigest','currentSourceDigest','status','taskId','toolCallId','reviewHash']) AS review_column(column_name))
        AS owner_can_read_reviewed_receipt_scope_columns,
      NOT EXISTS (SELECT 1 FROM unnest(ARRAY['id','findings','evidenceRefs','createdAt']) AS review_column(column_name)
        WHERE has_column_privilege('applymate_tenant_proof_owner', 'public.agent_artifact_review', review_column.column_name, 'SELECT'))
        AS owner_cannot_read_unneeded_review_columns,
      (SELECT bool_and(has_column_privilege('applymate_tenant_proof_owner', 'public."User"', column_name, 'SELECT'))
        FROM unnest(ARRAY['id','authVersion','accountStatus']) AS handoff_column(column_name))
        AND (SELECT bool_and(has_column_privilege('applymate_tenant_proof_owner', 'public.agent_sessions', column_name, 'SELECT'))
        FROM unnest(ARRAY['id','userId']) AS handoff_column(column_name))
        AND (SELECT bool_and(has_column_privilege('applymate_tenant_proof_owner', 'public.application_tasks', column_name, 'SELECT'))
        FROM unnest(ARRAY['id','userId','sessionId','jobId','status','checkpoint','fillTurnId','fillTurnSessionId',
          'fillTurnUserId','workerTaskId','startedAt','completedAt']) AS handoff_column(column_name))
        AND (SELECT bool_and(has_column_privilege('applymate_tenant_proof_owner', 'public.agent_approvals', column_name, 'SELECT'))
        FROM unnest(ARRAY['id','userId','sessionId','taskId','turnId','toolCallId','jobId','type','status','consumedAt']) AS handoff_column(column_name))
        AND (SELECT bool_and(has_column_privilege('applymate_tenant_proof_owner', 'public.application_task_events', column_name, 'SELECT'))
        FROM unnest(ARRAY['taskId','type','actor','body','data']) AS handoff_column(column_name))
        AND (SELECT bool_and(has_column_privilege('applymate_tenant_proof_owner', 'public.agent_outbox', column_name, 'SELECT'))
        FROM unnest(ARRAY['id','topic','aggregateId','idempotencyKey','payload']) AS handoff_column(column_name))
        AS owner_can_read_handoff_scope_columns,
      NOT has_column_privilege('applymate_tenant_proof_owner', 'public."User"', 'email', 'SELECT')
        AND NOT has_column_privilege('applymate_tenant_proof_owner', 'public.application_tasks', 'question', 'SELECT')
        AND NOT has_column_privilege('applymate_tenant_proof_owner', 'public.application_task_events', 'id', 'SELECT')
        AND NOT has_column_privilege('applymate_tenant_proof_owner', 'public.agent_outbox', 'lastError', 'SELECT')
        AND NOT has_column_privilege('applymate_tenant_proof_owner', 'public.agent_outbox', 'publishedAt', 'SELECT')
        AND NOT has_column_privilege('applymate_tenant_proof_owner', 'public.agent_outbox', 'attemptCount', 'SELECT')
        AS owner_cannot_read_unneeded_handoff_columns,
      NOT has_table_privilege('applymate_tenant_proof_owner', 'public."User"', 'SELECT')
        AND NOT has_table_privilege('applymate_tenant_proof_owner', 'public."PlatformFeatureFlag"', 'SELECT')
        AND NOT has_table_privilege('applymate_tenant_proof_owner', 'public.agent_artifact', 'SELECT')
        AND NOT has_table_privilege('applymate_tenant_proof_owner', 'public.agent_artifact_version', 'SELECT')
        AND NOT has_table_privilege('applymate_tenant_proof_owner', 'public.agent_artifact_review', 'SELECT')
        AND NOT has_table_privilege('applymate_tenant_proof_owner', 'public.agent_sessions', 'SELECT')
        AND NOT has_table_privilege('applymate_tenant_proof_owner', 'public.application_tasks', 'SELECT')
        AND NOT has_table_privilege('applymate_tenant_proof_owner', 'public.agent_approvals', 'SELECT')
        AND NOT has_table_privilege('applymate_tenant_proof_owner', 'public.application_task_events', 'SELECT')
        AND NOT has_table_privilege('applymate_tenant_proof_owner', 'public.agent_outbox', 'SELECT')
        AS owner_has_no_table_level_select,
        bool_and(NOT has_function_privilege('applymate_candidate', p.oid, 'EXECUTE'))
          FILTER (WHERE p.proname NOT IN ('app_read_owned_reviewed_cover_letter_version',
            'register_reviewed_fill_handoff_owner','resolve_reviewed_fill_handoff_owner')) AS candidate_cannot_execute_other_private_functions,
        has_function_privilege('applymate_candidate', 'app_private.app_read_owned_reviewed_cover_letter_version(text,text,text,text,integer,text,text,text,text,text,text)', 'EXECUTE')
          AS candidate_can_execute_reviewed_version,
        has_function_privilege('applymate_candidate', 'app_private.register_reviewed_fill_handoff_owner(text)', 'EXECUTE')
          AS candidate_can_register_handoff_owner,
        has_function_privilege('applymate_candidate', 'app_private.resolve_reviewed_fill_handoff_owner(text)', 'EXECUTE')
          AS candidate_can_resolve_handoff_owner,
        NOT has_table_privilege('applymate_candidate', 'app_private.reviewed_fill_handoff_owners', 'SELECT')
          AND NOT has_table_privilege('applymate_candidate', 'app_private.reviewed_fill_handoff_owners', 'INSERT')
          AND NOT has_table_privilege('applymate_candidate', 'app_private.reviewed_fill_handoff_owners', 'UPDATE')
          AND NOT has_table_privilege('applymate_candidate', 'app_private.reviewed_fill_handoff_owners', 'DELETE')
          AND NOT has_any_column_privilege('applymate_candidate', 'app_private.reviewed_fill_handoff_owners', 'SELECT')
          AND NOT has_any_column_privilege('applymate_candidate', 'app_private.reviewed_fill_handoff_owners', 'INSERT')
          AND NOT has_any_column_privilege('applymate_candidate', 'app_private.reviewed_fill_handoff_owners', 'UPDATE')
          AND NOT has_any_column_privilege('applymate_candidate', 'app_private.reviewed_fill_handoff_owners', 'REFERENCES')
          AND NOT has_table_privilege('applymate_candidate', 'app_private.reviewed_fill_handoff_lookup_nonces', 'SELECT')
          AND NOT has_table_privilege('applymate_candidate', 'app_private.reviewed_fill_handoff_lookup_nonces', 'INSERT')
          AND NOT has_table_privilege('applymate_candidate', 'app_private.reviewed_fill_handoff_lookup_nonces', 'UPDATE')
          AND NOT has_table_privilege('applymate_candidate', 'app_private.reviewed_fill_handoff_lookup_nonces', 'DELETE')
          AND NOT has_any_column_privilege('applymate_candidate', 'app_private.reviewed_fill_handoff_lookup_nonces', 'SELECT')
          AND NOT has_any_column_privilege('applymate_candidate', 'app_private.reviewed_fill_handoff_lookup_nonces', 'INSERT')
          AND NOT has_any_column_privilege('applymate_candidate', 'app_private.reviewed_fill_handoff_lookup_nonces', 'UPDATE')
          AND NOT has_any_column_privilege('applymate_candidate', 'app_private.reviewed_fill_handoff_lookup_nonces', 'REFERENCES')
          AS candidate_cannot_access_handoff_tables,
        has_schema_privilege('applymate_candidate', 'app_private', 'USAGE') AS candidate_can_use_private_schema,
        NOT has_table_privilege('applymate_candidate', 'app_private.tenant_context_signing_keys', 'SELECT')
          AND NOT has_table_privilege('applymate_candidate', 'app_private.tenant_context_signing_keys', 'INSERT')
          AND NOT has_table_privilege('applymate_candidate', 'app_private.tenant_context_signing_keys', 'UPDATE')
          AND NOT has_table_privilege('applymate_candidate', 'app_private.tenant_context_signing_keys', 'DELETE')
          AND NOT has_any_column_privilege('applymate_candidate', 'app_private.tenant_context_signing_keys', 'SELECT')
          AND NOT has_any_column_privilege('applymate_candidate', 'app_private.tenant_context_signing_keys', 'INSERT')
          AND NOT has_any_column_privilege('applymate_candidate', 'app_private.tenant_context_signing_keys', 'UPDATE')
          AND NOT has_any_column_privilege('applymate_candidate', 'app_private.tenant_context_signing_keys', 'REFERENCES') AS candidate_cannot_access_key,
        NOT pg_has_role('applymate_candidate', 'applymate_tenant_proof_owner', 'MEMBER') AS candidate_not_owner_member,
        NOT pg_has_role('applymate_full_loop_web', 'applymate_tenant_proof_owner', 'MEMBER') AS web_not_owner_member,
        NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE roleid = 'applymate_tenant_proof_owner'::regrole) AS owner_has_no_members,
        NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member = 'applymate_tenant_proof_owner'::regrole) AS owner_has_no_memberships,
        has_schema_privilege('applymate_full_loop_web', 'app_private', 'USAGE') AS web_can_use_private_schema,
        bool_and(NOT has_function_privilege('applymate_full_loop_web', p.oid, 'EXECUTE'))
          FILTER (WHERE p.proname NOT IN ('app_read_owned_reviewed_cover_letter_version',
            'register_reviewed_fill_handoff_owner','resolve_reviewed_fill_handoff_owner')) AS web_cannot_execute_other_private_functions,
        has_function_privilege('applymate_full_loop_web', 'app_private.app_read_owned_reviewed_cover_letter_version(text,text,text,text,integer,text,text,text,text,text,text)', 'EXECUTE')
          AS web_can_execute_reviewed_version,
        has_function_privilege('applymate_full_loop_web', 'app_private.register_reviewed_fill_handoff_owner(text)', 'EXECUTE')
          AS web_can_register_handoff_owner,
        has_function_privilege('applymate_full_loop_web', 'app_private.resolve_reviewed_fill_handoff_owner(text)', 'EXECUTE')
          AS web_can_resolve_handoff_owner,
        NOT has_table_privilege('applymate_full_loop_web', 'app_private.reviewed_fill_handoff_owners', 'SELECT')
          AND NOT has_table_privilege('applymate_full_loop_web', 'app_private.reviewed_fill_handoff_owners', 'INSERT')
          AND NOT has_table_privilege('applymate_full_loop_web', 'app_private.reviewed_fill_handoff_owners', 'UPDATE')
          AND NOT has_table_privilege('applymate_full_loop_web', 'app_private.reviewed_fill_handoff_owners', 'DELETE')
          AND NOT has_any_column_privilege('applymate_full_loop_web', 'app_private.reviewed_fill_handoff_owners', 'SELECT')
          AND NOT has_any_column_privilege('applymate_full_loop_web', 'app_private.reviewed_fill_handoff_owners', 'INSERT')
          AND NOT has_any_column_privilege('applymate_full_loop_web', 'app_private.reviewed_fill_handoff_owners', 'UPDATE')
          AND NOT has_any_column_privilege('applymate_full_loop_web', 'app_private.reviewed_fill_handoff_owners', 'REFERENCES')
          AND NOT has_table_privilege('applymate_full_loop_web', 'app_private.reviewed_fill_handoff_lookup_nonces', 'SELECT')
          AND NOT has_table_privilege('applymate_full_loop_web', 'app_private.reviewed_fill_handoff_lookup_nonces', 'INSERT')
          AND NOT has_table_privilege('applymate_full_loop_web', 'app_private.reviewed_fill_handoff_lookup_nonces', 'UPDATE')
          AND NOT has_table_privilege('applymate_full_loop_web', 'app_private.reviewed_fill_handoff_lookup_nonces', 'DELETE')
          AND NOT has_any_column_privilege('applymate_full_loop_web', 'app_private.reviewed_fill_handoff_lookup_nonces', 'SELECT')
          AND NOT has_any_column_privilege('applymate_full_loop_web', 'app_private.reviewed_fill_handoff_lookup_nonces', 'INSERT')
          AND NOT has_any_column_privilege('applymate_full_loop_web', 'app_private.reviewed_fill_handoff_lookup_nonces', 'UPDATE')
          AND NOT has_any_column_privilege('applymate_full_loop_web', 'app_private.reviewed_fill_handoff_lookup_nonces', 'REFERENCES')
          AS web_cannot_access_handoff_tables,
        NOT has_table_privilege('applymate_full_loop_web', 'app_private.tenant_context_signing_keys', 'SELECT')
          AND NOT has_table_privilege('applymate_full_loop_web', 'app_private.tenant_context_signing_keys', 'INSERT')
          AND NOT has_table_privilege('applymate_full_loop_web', 'app_private.tenant_context_signing_keys', 'UPDATE')
          AND NOT has_table_privilege('applymate_full_loop_web', 'app_private.tenant_context_signing_keys', 'DELETE')
          AND NOT has_any_column_privilege('applymate_full_loop_web', 'app_private.tenant_context_signing_keys', 'SELECT')
          AND NOT has_any_column_privilege('applymate_full_loop_web', 'app_private.tenant_context_signing_keys', 'INSERT')
          AND NOT has_any_column_privilege('applymate_full_loop_web', 'app_private.tenant_context_signing_keys', 'UPDATE')
          AND NOT has_any_column_privilege('applymate_full_loop_web', 'app_private.tenant_context_signing_keys', 'REFERENCES') AS web_cannot_access_key,
        to_regprocedure('app_private.app_has_owned_application_artifact(text,text,text)') IS NULL AS old_artifact_capability_absent,
        NOT has_column_privilege('applymate_tenant_proof_owner', 'public."User"', 'email', 'SELECT') AS owner_cannot_read_user_email,
        has_column_privilege('applymate_tenant_proof_owner', 'public."User"', 'authVersion', 'SELECT') AS owner_can_read_auth_version
      FROM pg_proc AS p JOIN pg_roles AS owner ON owner.oid = p.proowner
      WHERE p.pronamespace = 'app_private'::regnamespace
        AND p.proname IN ('verified_tenant_context_user_id', 'app_read_runtime_feature_flag_decision',
          'app_read_owned_application_artifact_status', 'app_read_owned_cover_letter_head',
          'app_read_owned_reviewed_cover_letter_version','register_reviewed_fill_handoff_owner',
          'resolve_reviewed_fill_handoff_owner')
    `
    expect(proofOwnerAudit).toEqual([{
      function_count: 7, all_security_definer: true, dedicated_owner: true, owner_restricted: true,
      owner_not_target_table_owner: true, owner_can_read_required_flag_columns: true,
      owner_cannot_read_flag_audit_columns: true, owner_can_read_artifact_scope_columns: true,
      owner_cannot_read_unneeded_artifact_columns: true, owner_has_no_table_level_select: true,
      owner_can_read_reviewed_version_scope_columns: true, owner_cannot_read_unneeded_version_columns: true,
      owner_can_read_reviewed_receipt_scope_columns: true, owner_cannot_read_unneeded_review_columns: true,
      owner_can_read_handoff_scope_columns: true, owner_cannot_read_unneeded_handoff_columns: true,
      candidate_cannot_execute_other_private_functions: true, candidate_can_execute_reviewed_version: true,
      candidate_can_register_handoff_owner: true, candidate_can_resolve_handoff_owner: true,
      candidate_cannot_access_handoff_tables: true,
      candidate_can_use_private_schema: true, candidate_cannot_access_key: true,
      candidate_not_owner_member: true, web_not_owner_member: true,
      owner_has_no_members: true, owner_has_no_memberships: true,
      web_can_use_private_schema: true,
      web_cannot_execute_other_private_functions: true, web_can_execute_reviewed_version: true,
      web_can_register_handoff_owner: true, web_can_resolve_handoff_owner: true,
      web_cannot_access_handoff_tables: true, web_cannot_access_key: true,
      old_artifact_capability_absent: true,
      owner_cannot_read_user_email: true, owner_can_read_auth_version: true,
    }])

    const artifactProbe = {
      taskId: `proof-missing-task-${runId}`,
      jobId: `proof-missing-job-${runId}`,
      expectedHash: `sha256:${"0".repeat(64)}`,
      constraintHash: `sha256:${"1".repeat(64)}`,
    }
    const artifactManifest = JSON.stringify({ applicationTaskId: artifactProbe.taskId, jobId: artifactProbe.jobId })
    const reviewedVersionProbe = {
      sessionId: ids.session, jobId: ids.job, artifactId: `proof-version-${runId}`, version: 1,
      contentHash: `sha256:${"2".repeat(64)}`, sourceDigest: `sha256:${"3".repeat(64)}`,
      writerTaskId: `proof-writer-${runId}`, reviewerTaskId: `proof-reviewer-${runId}`,
      reviewerToolCallId: `proof-review-call-${runId}`, reviewHash: `sha256:${"4".repeat(64)}`,
    }
    const readArtifactStatus = async (tx: Prisma.TransactionClient, userId: string) => {
      const rows = await tx.$queryRaw<Array<{ status: string }>>`
        SELECT app_private.app_read_owned_application_artifact_status(
          ${userId}, ${artifactProbe.taskId}, ${artifactProbe.jobId}, ${artifactProbe.expectedHash},
          ${artifactProbe.constraintHash}, ${artifactManifest}::jsonb) AS status
      `
      return rows.length === 1 ? rows[0]?.status ?? null : null
    }
    const readReviewedVersion = async (tx: Prisma.TransactionClient, userId: string) => tx.$queryRaw<Array<{ content: string }>>`
      SELECT content FROM app_private.app_read_owned_reviewed_cover_letter_version(
        ${userId}, ${reviewedVersionProbe.sessionId}, ${reviewedVersionProbe.jobId}, ${reviewedVersionProbe.artifactId},
        ${reviewedVersionProbe.version}::integer, ${reviewedVersionProbe.contentHash}, ${reviewedVersionProbe.sourceDigest},
        ${reviewedVersionProbe.writerTaskId}, ${reviewedVersionProbe.reviewerTaskId},
        ${reviewedVersionProbe.reviewerToolCallId}, ${reviewedVersionProbe.reviewHash})
    `
    const rejectedSql = async (tx: Prisma.TransactionClient, query: () => Promise<unknown>) => {
      await tx.$executeRawUnsafe('SAVEPOINT tenant_context_capability_probe')
      try {
        await query()
        await tx.$executeRawUnsafe('RELEASE SAVEPOINT tenant_context_capability_probe')
        return false
      } catch {
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT tenant_context_capability_probe')
        await tx.$executeRawUnsafe('RELEASE SAVEPOINT tenant_context_capability_probe')
        return true
      }
    }
    const deniedPrivateCapability = await restrictedWebDb.$transaction(async tx => {
      try {
        await readArtifactStatus(tx, ids.user)
        return false
      } catch (error) { return isPgPermissionDenied(error) }
    })
    const unauthenticatedReviewedVersionRejected = await restrictedWebDb.$transaction(tx =>
      rejectedSql(tx, () => readReviewedVersion(tx, ids.user)))
    expect({ deniedPrivateCapability, unauthenticatedReviewedVersionRejected }).toEqual({
      deniedPrivateCapability: true, unauthenticatedReviewedVersionRejected: true,
    })
    await testDb.$executeRawUnsafe(`GRANT USAGE ON SCHEMA app_private TO applymate_candidate`)
    await testDb.$executeRawUnsafe(`GRANT EXECUTE ON FUNCTION app_private.app_read_runtime_feature_flag_decision(text, text, text) TO applymate_candidate`)
    await testDb.$executeRawUnsafe(`GRANT EXECUTE ON FUNCTION app_private.app_read_owned_application_artifact_status(text, text, text, text, text, jsonb) TO applymate_candidate`)
    await testDb.$executeRawUnsafe(`GRANT EXECUTE ON FUNCTION app_private.app_read_owned_cover_letter_head(text, text, text, integer, text) TO applymate_candidate`)

    const rejectedDecision = async (tx: Prisma.TransactionClient) => rejectedSql(tx, async () => {
      await tx.$queryRaw`SELECT enabled FROM app_private.app_read_runtime_feature_flag_decision(
        'AGENT_EVENT_SSE_V2', ${featureEnvironment}, 'pro')`
    })
    const rejectedArtifactStatus = async (tx: Prisma.TransactionClient, userId: string) => rejectedSql(tx, async () => {
      await readArtifactStatus(tx, userId)
    })
    const rejectedReviewedVersion = async (tx: Prisma.TransactionClient, userId: string) => rejectedSql(tx, async () => {
      await readReviewedVersion(tx, userId)
    })
    const rejectedTenantProof = async (tx: Prisma.TransactionClient, userId = ids.user) => ({
      featureFlag: await rejectedDecision(tx),
      artifactStatus: await rejectedArtifactStatus(tx, userId),
      reviewedVersion: await rejectedReviewedVersion(tx, userId),
    })

    const directGucOnlyRejected = await restrictedWebDb.$transaction(async tx => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE "applymate_candidate"')
      const directIdentity = await tx.$queryRaw<Array<{ web_login: boolean; candidate_role: boolean }>>`
        SELECT session_user = 'applymate_full_loop_web' AS web_login,
          current_user = 'applymate_candidate' AS candidate_role
      `
      if (directIdentity.length !== 1 || directIdentity[0]?.web_login !== true || directIdentity[0]?.candidate_role !== true) {
        throw new Error('tenant_context_direct_login_identity_mismatch')
      }
      await tx.$executeRaw`SELECT set_config('app.user_id', ${ids.foreignUser}, true)`
      await tx.$executeRaw`SELECT set_config('app.tenant_context_proof', '', true)`
      await tx.$executeRaw`SELECT set_config('app.tenant_context_signature', '', true)`
      return rejectedTenantProof(tx, ids.foreignUser)
    })
    expect(directGucOnlyRejected).toEqual({ featureFlag: true, artifactStatus: true, reviewedVersion: true })

    const { requireAuthWithTenantContext } = await import('@/lib/api-helpers')
    const { createTenantContextProof } = await import('@/lib/db/tenant-context-proof')
    let capturedTenantProof: { payload: string; signature: string } | null = null
    const authenticatedProjection = await requireAuthWithTenantContext(apiRequest('/api/tenant-proof-check', await signedBearer(ids.user), 'GET'), async () => {
      const projection = await db.$transaction(async tx => {
        const decisions = await tx.$queryRaw<Array<{
          enabled: boolean; targets_current_user: boolean; rollback_at_type: string
          rollback_type_matches_source: boolean
        }>>`
          SELECT enabled, targets_current_user, pg_typeof(rollback_at)::text AS rollback_at_type,
            pg_typeof(rollback_at)::oid = (
              SELECT source.atttypid FROM pg_attribute AS source
              WHERE source.attrelid = 'public."PlatformFeatureFlag"'::regclass
                AND source.attname = 'rollbackAt' AND NOT source.attisdropped
            ) AS rollback_type_matches_source
          FROM app_private.app_read_runtime_feature_flag_decision(
            'AGENT_EVENT_SSE_V2', ${featureEnvironment}, 'pro')
        `
        const proofRows = await tx.$queryRaw<Array<{ payload: string; signature: string }>>`
          SELECT current_setting('app.tenant_context_proof', true) AS payload,
            current_setting('app.tenant_context_signature', true) AS signature
        `
        const artifactStatus = await readArtifactStatus(tx, ids.user)
        const mismatchedOwnerRejected = await rejectedArtifactStatus(tx, ids.foreignUser)
        const mismatchedReviewedVersionRejected = await rejectedReviewedVersion(tx, ids.foreignUser)
        const changedGuc = await tx.$executeRaw`SELECT set_config('app.user_id', ${ids.foreignUser}, true)`
        const changedGucRejected = await rejectedTenantProof(tx, ids.foreignUser)
        return { decisions, proofRows, artifactStatus, mismatchedOwnerRejected, mismatchedReviewedVersionRejected, changedGuc, changedGucRejected }
      })
      capturedTenantProof = projection.proofRows.length === 1 && projection.proofRows[0]
        ? { payload: projection.proofRows[0].payload, signature: projection.proofRows[0].signature }
        : null
      return Response.json({ enabled: projection.decisions[0]?.enabled === true,
        targeted: projection.decisions[0]?.targets_current_user === true,
        rollbackAtType: projection.decisions[0]?.rollback_at_type ?? null,
        rollbackTypeMatchesSource: projection.decisions[0]?.rollback_type_matches_source === true,
        artifactStatus: projection.artifactStatus, mismatchedOwnerRejected: projection.mismatchedOwnerRejected,
        changedGuc: Boolean(projection.changedGuc),
        mismatchedReviewedVersionRejected: projection.mismatchedReviewedVersionRejected,
        changedGucRejected: projection.changedGucRejected })
    })
    expect(authenticatedProjection.status).toBe(200)
    expect(await authenticatedProjection.json()).toEqual({
      enabled: true, targeted: true, rollbackAtType: 'timestamp without time zone',
      rollbackTypeMatchesSource: true,
      artifactStatus: 'missing', mismatchedOwnerRejected: true,
      changedGuc: true, mismatchedReviewedVersionRejected: true,
      changedGucRejected: { featureFlag: true, artifactStatus: true, reviewedVersion: true },
    })
    expect(capturedTenantProof).not.toBeNull()
    const { GET: readAgentEvents } = await import("@/app/api/agent/sessions/[id]/events/route")
    const eventResponse = await readAgentEvents(apiRequest(`/api/agent/sessions/${ids.session}/events`, sseOwnerToken, "GET"), {
      params: Promise.resolve({ id: ids.session }),
    })
    expect(eventResponse.status).toBe(200)
    expect(eventResponse.headers.get("content-type")).toContain("text/event-stream")
    await eventResponse.body?.cancel()

    const replayRejected = await runWithTenantContext(ids.user, () => restrictedWebDb.$transaction(async tx => {
      await tx.$executeRaw`SELECT set_config('app.user_id', ${ids.user}, true)`
      await tx.$executeRaw`SELECT set_config('app.tenant_context_proof', ${capturedTenantProof!.payload}, true)`
      await tx.$executeRaw`SELECT set_config('app.tenant_context_signature', ${capturedTenantProof!.signature}, true)`
      return rejectedTenantProof(tx)
    }))
    expect(replayRejected).toEqual({ featureFlag: true, artifactStatus: true, reviewedVersion: true })

    const { authVersion } = await testDb.user.findUniqueOrThrow({ where: { id: ids.user }, select: { authVersion: true } })
    const forgedRejected = await runWithTenantContext(ids.foreignUser, () => restrictedWebDb.$transaction(async tx => {
      const identities = await tx.$queryRaw<Array<{
        backend_pid: number; transaction_id: string; database_name: string; session_user: string; active_role: string
      }>>`SELECT pg_backend_pid() AS backend_pid, txid_current()::text AS transaction_id,
          current_database()::text AS database_name, session_user::text AS session_user,
          current_setting('role', true) AS active_role`
      const identity = identities[0]
      if (!identity) throw new Error('tenant_context_forgery_identity_missing')
      const signedShape = await createTenantContextProof(ids.user, authVersion, {
        backendPid: identity.backend_pid, transactionId: identity.transaction_id, databaseName: identity.database_name,
        sessionUser: identity.session_user, activeRole: identity.active_role,
      })
      if (!signedShape) throw new Error('tenant_context_forgery_shape_unavailable')
      const forgedPayload = signedShape.payload.replace(`|${ids.user}|`, `|${ids.foreignUser}|`)
      if (forgedPayload === signedShape.payload) throw new Error('tenant_context_forgery_payload_unavailable')
      await tx.$executeRaw`SELECT set_config('app.user_id', ${ids.foreignUser}, true)`
      await tx.$executeRaw`SELECT set_config('app.tenant_context_proof', ${forgedPayload}, true)`
      await tx.$executeRaw`SELECT set_config('app.tenant_context_signature', ${signedShape.signature}, true)`
      return rejectedTenantProof(tx, ids.foreignUser)
    }))
    expect(forgedRejected).toEqual({ featureFlag: true, artifactStatus: true, reviewedVersion: true })

    const missingSignatureRejected = await runWithTenantContext(ids.user, () => restrictedWebDb.$transaction(async tx => {
      const identities = await tx.$queryRaw<Array<{
        backend_pid: number; transaction_id: string; database_name: string; session_user: string; active_role: string
      }>>`SELECT pg_backend_pid() AS backend_pid, txid_current()::text AS transaction_id,
          current_database()::text AS database_name, session_user::text AS session_user,
          current_setting('role', true) AS active_role`
      const identity = identities[0]
      if (!identity) throw new Error('tenant_context_missing_signature_identity_missing')
      const signedShape = await createTenantContextProof(ids.user, authVersion, {
        backendPid: identity.backend_pid, transactionId: identity.transaction_id, databaseName: identity.database_name,
        sessionUser: identity.session_user, activeRole: identity.active_role,
      })
      if (!signedShape) throw new Error('tenant_context_missing_signature_shape_unavailable')
      await tx.$executeRaw`SELECT set_config('app.user_id', ${ids.user}, true)`
      await tx.$executeRaw`SELECT set_config('app.tenant_context_proof', ${signedShape.payload}, true)`
      await tx.$executeRaw`SELECT set_config('app.tenant_context_signature', '', true)`
      return rejectedTenantProof(tx)
    }))
    expect(missingSignatureRejected).toEqual({ featureFlag: true, artifactStatus: true, reviewedVersion: true })

    const expiredRejected = await runWithTenantContext(ids.user, () => restrictedWebDb.$transaction(async tx => {
      const identities = await tx.$queryRaw<Array<{
        backend_pid: number; transaction_id: string; database_name: string; session_user: string; active_role: string
      }>>`SELECT pg_backend_pid() AS backend_pid, txid_current()::text AS transaction_id,
          current_database()::text AS database_name, session_user::text AS session_user,
          current_setting('role', true) AS active_role`
      const identity = identities[0]
      if (!identity) throw new Error('tenant_context_expiry_identity_missing')
      const expired = await createTenantContextProof(ids.user, authVersion, {
        backendPid: identity.backend_pid, transactionId: identity.transaction_id, databaseName: identity.database_name,
        sessionUser: identity.session_user, activeRole: identity.active_role,
      }, Date.now() - 40_000)
      if (!expired) throw new Error('tenant_context_expiry_proof_unavailable')
      await tx.$executeRaw`SELECT set_config('app.user_id', ${ids.user}, true)`
      await tx.$executeRaw`SELECT set_config('app.tenant_context_proof', ${expired.payload}, true)`
      await tx.$executeRaw`SELECT set_config('app.tenant_context_signature', ${expired.signature}, true)`
      return rejectedTenantProof(tx)
    }))
    expect(expiredRejected).toEqual({ featureFlag: true, artifactStatus: true, reviewedVersion: true })

    const gateContext: PipelineCtx = {
      userId: ids.user, sessionId: ids.session, turnId: ids.gateTurn, executionAttempt: { id: ids.execution, attemptCount: 1 },
      agentCfg: {
        id: `full-loop-config-${runId}`, userId: ids.user, isRunning: true, dailyLimit: 3, minMatchScore: 70,
        autoApply: false, requireApproval: true, targetLocations: ["Dublin"], targetRoles: ["Software Engineer"],
        excludeCompanies: [], priorityCompanies: [], autoCoverLetter: false, coverTone: "professional",
        useTailoredCV: false, model: "fixture",
      },
      roleConfigs: {} as PipelineCtx["roleConfigs"], resumeText: "Synthetic candidate resume",
      resumeContent: resume.content as unknown as PipelineCtx["resumeContent"], defaultResume: { id: resume.id, name: resume.name, templateId: null,
        templateOptions: null, directionId: null, basicsDetached: false }, aiConfig: { provider: "minimax", model: "fixture" }, autonomous: true,
      signal: new AbortController().signal, emit: () => undefined,
    }
    const gatePackage: ApplicationPackage = {
      job, score: 92, matchedKeywords: ["TypeScript"], missingKeywords: [],
      recommendation: "Strong synthetic match; continue to a user-reviewed fill.",
    }
    const gateResult = await runWithTenantContext(ids.user, () => runGate([gatePackage], gateContext))
    expect(gateResult).toBeTruthy()
    const gateTask = await testDb.applicationTask.findUnique({ where: { userId_jobId: { userId: ids.user, jobId: ids.job } } })
    expect(gateTask).toMatchObject({ userId: ids.user, jobId: ids.job, sessionId: ids.session, status: "waiting_for_user", checkpoint: "materials_ready" })
    const exactGateTaskId = gateTask!.id
    gateTaskId = exactGateTaskId
    expect(await testDb.applicationTaskEvent.count({ where: { taskId: gateTaskId, type: "materials_ready" } })).toBe(1)
    expect(await testDb.agentApproval.count({ where: { userId: ids.user, sessionId: ids.session, type: "review_application", status: "pending" } })).toBe(1)

    // runGate owns ApplicationTask creation. The synthetic Gate Turn is then explicitly closed before the
    // production command starts the TaskGraph fill; this does not exercise the initial Gate approval route.
    await testDb.agentTurn.update({ where: { id: ids.gateTurn }, data: { status: "completed", completedAt: new Date() } })
    await testDb.agentExecution.update({ where: { id: ids.execution }, data: { status: "completed", completedAt: new Date() } })
    const fillCommand = await runWithTenantContext(ids.user, () => new AgentCommandService(db).startApplicationFillForReview({
      sessionId: ids.session, userId: ids.user, applicationTaskId: exactGateTaskId,
      clientMessageId: `full-loop-fill-${runId}`,
    }))
    expect(fillCommand.disposition).toBe("started")
    const firstFillTurnId = fillCommand.turnId
    expect(firstFillTurnId).toBeTruthy()

    const waitingTask = await waitForTask(task => task.status === "waiting_for_user" && task.checkpoint === "form_answer_required")
    expect(waitingTask.id).toBe(gateTaskId)
    expect(waitingTask.fillTurnId).toBe(firstFillTurnId)
    expect((await requestFixtureStats()).requests.filter(request => request === "GET /example/jobs/1").length).toBeGreaterThanOrEqual(2)
    const question = waitingTask.question as { waitId?: unknown; missing?: Array<{ key: string | null; label: string }>; sensitive?: Array<{ key: string | null; label: string }> }
    expect(typeof question.waitId).toBe("string")
    expect(question.waitId).not.toBe("")
    const field = [...(question.missing ?? []), ...(question.sensitive ?? [])].find(value => value.label.includes("authorized to work"))
    expect(field?.key).toBe(formAnswerKeyForSelector("work_authorization", "work_authorization"))
    const formAnswerEvents = await testDb.applicationTaskEvent.findMany({
      where: { taskId: gateTaskId, type: "form_answer_required" },
      select: { id: true, taskId: true, type: true, actor: true, data: true },
    })
    expect(formAnswerEvents).toHaveLength(1)
    expect(formAnswerEvents[0]).toMatchObject({ taskId: gateTaskId, type: "form_answer_required", actor: "worker" })
    const formAnswerEventData = jsonRecord(formAnswerEvents[0]!.data)
    if (formAnswerEventData && Object.prototype.hasOwnProperty.call(formAnswerEventData, "waitId")) {
      expect(formAnswerEventData.waitId).toBe(question.waitId)
    }
    expect(await testDb.agentTurn.findUnique({ where: { id: firstFillTurnId }, select: { status: true } })).toMatchObject({ status: "waiting_for_user" })
    await assertNoSubmitBeforeApproval()

    const ownerToken = await signedBearer(ids.user)
    const foreignToken = await signedBearer(ids.foreignUser)
    const { PATCH: answerApplicationTask } = await import("@/app/api/agent/application-tasks/route")
    const answerPath = "/api/agent/application-tasks"
    const baselineEvents = await testDb.applicationTaskEvent.count({ where: { taskId: gateTaskId } })
    const baselineTurns = await testDb.agentTurn.count({ where: { sessionId: ids.session } })
    const queuesBeforeRejectedAnswers = await waitForStableOwnedQueueState()
    const turnDispatchWhere = { aggregateId: ids.session, topic: "agent.turn.dispatch" }
    const turnDispatchSnapshot = () => testDb.agentOutbox.findMany({
      where: turnDispatchWhere,
      orderBy: { createdAt: "asc" },
      select: {
        id: true, aggregateId: true, topic: true, idempotencyKey: true, payload: true,
        publishedAt: true, attemptCount: true, lastError: true, createdAt: true,
      },
    })
    const baselineTurnDispatches = await turnDispatchSnapshot()
    expect(baselineTurnDispatches).toHaveLength(1)
    expect(baselineTurnDispatches[0]).toMatchObject({
      aggregateId: ids.session,
      topic: "agent.turn.dispatch",
      idempotencyKey: `turn-dispatch:${firstFillTurnId}`,
      payload: { turnId: firstFillTurnId, sessionId: ids.session },
      publishedAt: expect.any(Date),
      attemptCount: expect.any(Number),
      lastError: null,
    })
    const taskBeforeRejectedAnswers = await testDb.applicationTask.findUnique({ where: { id: gateTaskId } })
    expect(taskBeforeRejectedAnswers).not.toBeNull()
    const stale = await answerApplicationTask(apiRequest(answerPath, ownerToken, "PATCH", {
      id: gateTaskId, action: "answer_and_resume", waitId: `${String(question.waitId)}-stale`, answers: { [field!.key!]: "Yes" },
    }))
    expect(stale.status).toBe(409)
    expect(await testDb.applicationTask.findUnique({ where: { id: gateTaskId } })).toEqual(taskBeforeRejectedAnswers)
    expect(await ownedQueueStateSnapshot()).toEqual(queuesBeforeRejectedAnswers)
    expect(await turnDispatchSnapshot()).toEqual(baselineTurnDispatches)
    const foreign = await answerApplicationTask(apiRequest(answerPath, foreignToken, "PATCH", {
      id: gateTaskId, action: "answer_and_resume", waitId: question.waitId, answers: { [field!.key!]: "Yes" },
    }))
    expect([404, 409]).toContain(foreign.status)
    expect(await testDb.applicationTask.findUnique({ where: { id: gateTaskId } })).toEqual(taskBeforeRejectedAnswers)
    expect(await ownedQueueStateSnapshot()).toEqual(queuesBeforeRejectedAnswers)
    expect(await turnDispatchSnapshot()).toEqual(baselineTurnDispatches)
    expect(await testDb.applicationTaskEvent.count({ where: { taskId: gateTaskId } })).toBe(baselineEvents)
    expect(await testDb.agentTurn.count({ where: { sessionId: ids.session } })).toBe(baselineTurns)
    expect(await submitQueueJobs()).toHaveLength(0)

    const answerBody = { id: gateTaskId, action: "answer_and_resume", waitId: question.waitId, answers: { [field!.key!]: "Yes" } }
    const answered = await answerApplicationTask(apiRequest(answerPath, ownerToken, "PATCH", answerBody))
    const answerFailureCategory = answered.status === 200 ? "none" : await answerResumeFailureCategory(answered)
    expect(answered.status, `answer_resume_error_category=${answerFailureCategory}`).toBe(200)
    const answeredJson = await jsonResponse(answered)
    expect(answeredJson).toMatchObject({ resumed: true })
    const confirmedTask = await waitForTask(task => task.status === "filling" && task.checkpoint === "taskgraph_fill_queued" && task.fillTurnId !== firstFillTurnId)
    const successorTurnId = confirmedTask.fillTurnId!
    expect(confirmedTask.confirmedAnswers).toMatchObject({ [field!.key!]: "Yes" })
    expect(JSON.stringify(await testDb.applicationTaskEvent.findMany({ where: { taskId: gateTaskId, type: "user_answers_confirmed" }, select: { data: true } }))).not.toContain("Yes")
    const duplicate = await answerApplicationTask(apiRequest(answerPath, ownerToken, "PATCH", answerBody))
    expect(duplicate.status).toBe(200)
    expect(await testDb.agentTurn.count({ where: { sessionId: ids.session, id: successorTurnId } })).toBe(1)
    expect(await testDb.agentOutbox.count({ where: { aggregateId: ids.session, topic: "agent.turn.dispatch", idempotencyKey: `turn-dispatch:${successorTurnId}` } })).toBe(1)
    expect(await testDb.agentTurn.count({ where: { sessionId: ids.session } })).toBe(baselineTurns + 1)
    const successorTurnJobs = await waitForStableTurnQueueJobs(successorTurnId)
    expect(successorTurnJobs).toHaveLength(1)
    expect(successorTurnJobs[0]?.id).toBeTruthy()
    expect(await testDb.applicationTaskEvent.count({ where: { taskId: gateTaskId, type: "user_answers_confirmed" } })).toBe(1)

    const completedTask = await waitForTask(task => task.status === "waiting_for_authorization" && task.checkpoint === "form_filled", 180_000)
    expect(completedTask.id).toBe(gateTaskId)
    expect(completedTask.fillTurnId).toBe(successorTurnId)
    expect((await requestFixtureStats()).browserTrace).toContain("input:first_name")
    expect((await requestFixtureStats()).browserTrace).toContain("input:work_authorization")
    expect(await testDb.agentApproval.count({ where: { userId: ids.user, sessionId: ids.session, turnId: successorTurnId,
      taskId: gateTaskId, type: "submit_application", status: "pending" } })).toBe(1)
    await assertNoSubmitBeforeApproval()

    const originalTurnJobId = successorTurnJobs[0]?.id
    if (!originalTurnJobId) throw new Error("Successor Turn dispatch is missing its BullMQ job ID")
    const originalTurnCompletion = await waitLine(
      worker!, `TURN_JOB_COMPLETED ${originalTurnJobId} turnId=${successorTurnId}`, 30_000,
    )
    expect(originalTurnCompletion).toContain("status=")
    const originalTurnJob = await turnQueue!.getJob(originalTurnJobId)
    expect(originalTurnJob).toBeDefined()
    expect(await originalTurnJob!.getState()).toBe("completed")

    const turnDispatch = await testDb.agentOutbox.findUniqueOrThrow({
      where: { idempotencyKey: `turn-dispatch:${successorTurnId}` }, select: { payload: true },
    })
    const turnDispatchPayload = jsonRecord(turnDispatch.payload)
    expect(Object.keys(turnDispatchPayload ?? {}).sort()).toEqual(["ownerId", "sessionId", "turnId"])
    if (jsonString(turnDispatchPayload, "turnId") !== successorTurnId
      || jsonString(turnDispatchPayload, "sessionId") !== ids.session
      || !jsonString(turnDispatchPayload, "ownerId")) {
      throw new Error("Successor Turn dispatch payload is incomplete or mismatched")
    }
    const turnBeforeDuplicate = await testDb.agentTurn.findUniqueOrThrow({
      where: { id: successorTurnId },
      select: { status: true, revision: true, leaseOwnerId: true, leaseExpiresAt: true, completedAt: true },
    })
    const taskBeforeDuplicate = await testDb.applicationTask.findUniqueOrThrow({
      where: { id: gateTaskId }, select: { status: true, checkpoint: true, fillTurnId: true },
    })
    const duplicateTurnJobId = `test-duplicate-${successorTurnId}`
    await turnQueue!.add("turn", turnDispatch.payload, { jobId: duplicateTurnJobId })
    const duplicateTurnCompletion = await waitLine(
      worker!, `TURN_JOB_COMPLETED ${duplicateTurnJobId} turnId=${successorTurnId}`, 30_000,
    )
    expect(duplicateTurnCompletion).toContain("status=skipped")
    const duplicateTurnJob = await turnQueue!.getJob(duplicateTurnJobId)
    expect(duplicateTurnJob).toBeDefined()
    expect(await duplicateTurnJob!.getState()).toBe("completed")
    expect(await testDb.agentTurn.findUniqueOrThrow({
      where: { id: successorTurnId },
      select: { status: true, revision: true, leaseOwnerId: true, leaseExpiresAt: true, completedAt: true },
    })).toEqual(turnBeforeDuplicate)
    expect(await testDb.applicationTask.findUniqueOrThrow({
      where: { id: gateTaskId }, select: { status: true, checkpoint: true, fillTurnId: true },
    })).toEqual(taskBeforeDuplicate)
    expect(await testDb.agentApproval.count({ where: { userId: ids.user, sessionId: ids.session, turnId: successorTurnId,
      taskId: gateTaskId, type: "submit_application", status: "pending" } })).toBe(1)
    await assertNoSubmitBeforeApproval()

    const submitApproval = await testDb.agentApproval.findFirstOrThrow({ where: {
      userId: ids.user, sessionId: ids.session, turnId: successorTurnId,
      taskId: gateTaskId, type: "submit_application", status: "pending",
    } })
    expect(submitApproval).toMatchObject({ userId: ids.user, sessionId: ids.session, turnId: successorTurnId,
      jobId: ids.job, type: "submit_application", status: "pending" })
    expect(submitApproval.taskId).toBe(gateTaskId)
    expect(submitApproval.payload).toMatchObject({ applicationTaskId: gateTaskId, jobId: ids.job, resumeId: ids.resume })
    const { GET: getApproval } = await import("@/app/api/agent/sessions/[id]/approvals/[approvalId]/route")
    const nonceResponse = await getApproval(apiRequest(`/api/agent/sessions/${ids.session}/approvals/${submitApproval.id}`, ownerToken, "GET"), {
      params: Promise.resolve({ id: ids.session, approvalId: submitApproval.id }),
    })
    expect(nonceResponse.status).toBe(200)
    const nonceBody = await jsonResponse(nonceResponse)
    const receiptNonce = typeof nonceBody.receiptNonce === "string" ? nonceBody.receiptNonce
      : typeof nonceBody.nonce === "string" ? nonceBody.nonce : ""
    expect(receiptNonce.length).toBeGreaterThan(20)
    const { POST: approvalAction } = await import("@/app/api/agent/sessions/[id]/actions/route")
    const actionPath = `/api/agent/sessions/${ids.session}/actions`
    const missingReceipt = await approvalAction(apiRequest(actionPath, ownerToken, "POST", {
      type: "approval_response", approvalId: submitApproval.id, decision: "approved",
    }), { params: Promise.resolve({ id: ids.session }) })
    expect(missingReceipt.status).toBe(428)
    await assertNoSubmitBeforeApproval()
    const invalidReceipt = await approvalAction(apiRequest(actionPath, ownerToken, "POST", {
      type: "approval_response", approvalId: submitApproval.id, decision: "approved", receiptNonce: "invalid-fixture-receipt",
    }), { params: Promise.resolve({ id: ids.session }) })
    expect(invalidReceipt.status).toBe(409)
    await assertNoSubmitBeforeApproval()
    const reviewApproval = await testDb.agentApproval.findFirstOrThrow({ where: {
      userId: ids.user, sessionId: ids.session, type: "review_application", status: "pending",
    } })
    const reviewNonceResponse = await getApproval(apiRequest(`/api/agent/sessions/${ids.session}/approvals/${reviewApproval.id}`, ownerToken, "GET"), {
      params: Promise.resolve({ id: ids.session, approvalId: reviewApproval.id }),
    })
    expect(reviewNonceResponse.status).toBe(200)
    const reviewNonceBody = await jsonResponse(reviewNonceResponse)
    const mismatchedReceiptNonce = typeof reviewNonceBody.receiptNonce === "string" ? reviewNonceBody.receiptNonce : ""
    expect(mismatchedReceiptNonce.length).toBeGreaterThan(20)
    const mismatchedReceipt = await approvalAction(apiRequest(actionPath, ownerToken, "POST", {
      type: "approval_response", approvalId: submitApproval.id, decision: "approved", receiptNonce: mismatchedReceiptNonce,
    }), { params: Promise.resolve({ id: ids.session }) })
    expect(mismatchedReceipt.status).toBe(409)
    await assertNoSubmitBeforeApproval()
    const expiredApprovalId = `expired-submit-${runId}`
    const expiredAt = new Date(Date.now() - 60_000), expiredReceiptNonce = `expired-submit-receipt-${runId}`
    const expiredNonceHash = await hashApprovalNonce(expiredReceiptNonce)
    const expiredScope: ApprovalScopeInput = { userId: ids.user, sessionId: ids.session, turnId: successorTurnId, jobId: ids.job,
      toolCallId: submitApproval.toolCallId!, action: "submit_application", resourceHash: submitApproval.resourceHash!,
      materialHash: submitApproval.materialHash!, answersHash: submitApproval.answersHash!, revision: submitApproval.revision, expiresAt: expiredAt }
    const expiredScopeHash = await hashApprovalScope(protocolScope(expiredScope, expiredNonceHash))
    await testDb.agentApproval.create({ data: {
      id: expiredApprovalId, sessionId: submitApproval.sessionId, taskId: submitApproval.taskId,
      userId: submitApproval.userId, turnId: submitApproval.turnId, toolCallId: submitApproval.toolCallId,
      jobId: submitApproval.jobId, type: submitApproval.type, status: "pending", title: submitApproval.title,
      body: submitApproval.body, payload: submitApproval.payload as Prisma.InputJsonValue,
      resourceHash: expiredScope.resourceHash, materialHash: expiredScope.materialHash,
      answersHash: expiredScope.answersHash, scopeHash: expiredScopeHash,
      nonceHash: expiredNonceHash, revision: expiredScope.revision, expiresAt: expiredAt,
    } })
    const expiredReceipt = await approvalAction(apiRequest(actionPath, ownerToken, "POST", {
      type: "approval_response", approvalId: expiredApprovalId, decision: "approved", receiptNonce: expiredReceiptNonce,
    }), { params: Promise.resolve({ id: ids.session }) })
    expect(expiredReceipt.status).toBe(409)
    await expect(jsonResponse(expiredReceipt)).resolves.toMatchObject({ error: expect.stringContaining("expiry") })
    expect(await testDb.agentApproval.count({ where: { id: submitApproval.id, status: "pending" } })).toBe(1)
    expect(await testDb.agentApproval.count({ where: { id: expiredApprovalId, status: "pending" } })).toBe(1)
    await assertNoSubmitBeforeApproval()
    expect(await testDb.agentOutbox.count({ where: { topic: "application.submit.dispatch", aggregateId: ids.session } })).toBe(0)

    const approved = await approvalAction(apiRequest(actionPath, ownerToken, "POST", {
      type: "approval_response", approvalId: submitApproval.id, decision: "approved", receiptNonce,
    }), { params: Promise.resolve({ id: ids.session }) })
    expect(approved.status).toBe(200)
    await waitLine(site!, "SUBMIT_REQUEST 1", 120_000)
    const outbox = await testDb.agentOutbox.findMany({ where: { topic: "application.submit.dispatch", aggregateId: ids.session } })
    expect(outbox).toHaveLength(1)
    const intent = outbox[0]!.payload as Record<string, unknown>
    expect(intent).toMatchObject({ applicationTaskId: gateTaskId, userId: ids.user, jobId: ids.job,
      sessionId: ids.session, fillTurnId: successorTurnId, receiptId: submitApproval.id })
    const queueJobs = await submitQueueJobs()
    expect(queueJobs).toHaveLength(1)
    const submitJob = queueJobs[0]!
    expect(submitJob.id).toBe(intent.workerTaskId)
    expect(submitJob.data).toMatchObject({ applicationTaskId: gateTaskId, userId: ids.user,
      jobId: ids.job, sessionId: ids.session, fillTurnId: successorTurnId, receiptId: submitApproval.id, operation: "submit" })

    await waitLine(worker!, `APPLY_JOB_ACTIVE ${String(intent.workerTaskId)}`)
    const submitStarted = await waitForTask(task => task.checkpoint === "submission_request_started" || task.checkpoint === "submission_uncertain")
    expect(submitStarted.status).toBe(submitStarted.checkpoint === "submission_request_started" ? "filling" : "waiting_for_user")
    worker!.kill("SIGKILL")
    expect(await waitExit(worker!, 5_000)).toBe(true)
    worker = spawnFixture("worker")
    await waitLine(worker, "WORKER_READY", 90_000)
    const workerTaskId = String(intent.workerTaskId)
    const redeliveryEvent = await waitForWorkerRedelivery(worker, workerTaskId)
    expect(redeliveryEvent).toMatchObject({ jobId: workerTaskId })
    expect(redeliveryEvent.attemptsStarted).toBeGreaterThanOrEqual(2)
    expect(redeliveryEvent.stalledCounter).toBeGreaterThanOrEqual(1)
    const fixtureStats = await requestFixtureStats()
    expect(fixtureStats.submitCount).toBe(1)
    expect(fixtureStats.blocked).toEqual([])
    await waitForTask(task => task.status === "waiting_for_user" && task.checkpoint === "submission_uncertain")
    const restartedTask = await testDb.applicationTask.findUniqueOrThrow({ where: { id: gateTaskId }, select: {
      id: true, userId: true, jobId: true, sessionId: true, fillTurnId: true, workerTaskId: true, status: true, checkpoint: true,
    } })
    expect(restartedTask).toMatchObject({ id: gateTaskId, userId: ids.user, jobId: ids.job,
      sessionId: ids.session, fillTurnId: successorTurnId, workerTaskId })
    expect(["submission_request_started", "submission_uncertain"]).toContain(restartedTask.checkpoint)
    const durableOutbox = await testDb.agentOutbox.findMany({ where: { topic: "application.submit.dispatch", aggregateId: ids.session },
      select: { idempotencyKey: true, aggregateId: true, topic: true, payload: true, publishedAt: true } })
    expect(durableOutbox).toHaveLength(1)
    expect(durableOutbox[0]).toMatchObject({
      idempotencyKey: outbox[0]!.idempotencyKey, aggregateId: ids.session, topic: "application.submit.dispatch",
      payload: intent, publishedAt: expect.any(Date),
    })
    const terminalProofs = await waitForSubmissionTerminalProof({
      taskId: gateTaskId!, userId: ids.user, jobId: ids.job, sessionId: ids.session,
      fillTurnId: successorTurnId, workerTaskId, approvalId: submitApproval.id,
      constraintHash: intent.constraintHash,
    })
    expect(terminalProofs).toHaveLength(1)
    const terminalProof = terminalProofs[0]!
    expect(terminalProof).toMatchObject({ taskId: gateTaskId, type: "submission_terminal_observed", actor: "worker" })
    expect(terminalProof.data).toMatchObject({
      applicationTaskId: gateTaskId, userId: ids.user, jobId: ids.job, sessionId: ids.session,
      fillTurnId: successorTurnId, workerTaskId, approvalId: submitApproval.id, receiptId: submitApproval.id,
      constraintHash: intent.constraintHash,
      terminalState: expect.stringMatching(/^(completed|failed)$/),
      attemptsMade: expect.any(Number), attempts: expect.any(Number),
    })
    const terminalData = jsonRecord(terminalProof.data)
    const terminalAttempts = terminalData?.attempts as number
    const terminalAttemptsMade = terminalData?.attemptsMade as number
    expect(terminalAttempts).toBeGreaterThanOrEqual(1)
    expect(terminalAttemptsMade).toBeGreaterThanOrEqual(0)
    if (terminalData?.terminalState === "failed") {
      expect(terminalAttemptsMade).toBeGreaterThanOrEqual(terminalAttempts)
    }
    expect(redeliveryEvent.jobId).toBe(workerTaskId)
    expect((await requestFixtureStats()).submitCount).toBe(1)
  }, 300_000)

  async function witnessReviewedFill(label: Exclude<ReviewedSourceLabel, "denied">, cleanup?: (callback: () => Promise<void>) => void,
    reportBoundary?: (boundary: ReviewedFillWitnessBoundary) => void) {
    const bridgeOffset = reviewedBridgeAttempts.length
    reportBoundary?.("source")
    const scenario = await startReviewedSource(label, boundary => reportBoundary?.(`source_${boundary}`))
    reportBoundary?.("source_proof")
    const proof = await readReviewedSourceProof(scenario)
    const { userId, resumeId, sessionId, jobId, sourceTurnId } = scenario
    reportBoundary?.("wait_issuance")
    const { approvalId, waitItemId, reviewTurnId, applicationTaskId, approve } = await issueReviewedWait(scenario, label)
    reportBoundary?.("fixture_stats")
    const before = await requestFixtureStats()
    reportBoundary?.("worker")
    if (!turnQueue) throw new Error("reviewed_turn_queue_unavailable")
    const reviewedWorker = worker, reviewedStdin = reviewedWorker?.stdin
    if (!reviewedWorker || !reviewedStdin) throw new Error("reviewed_worker_command_unavailable")
    const issuanceMarkerOffset = reviewedWorker.lines.filter(line => line.startsWith(REVIEW_ISSUANCE_DIAGNOSTIC_PREFIX)).length
    const replayMarkerOffset = reviewedWorker.lines.filter(line => line.startsWith(REVIEW_REPLAY_DIAGNOSTIC_PREFIX)).length
    cleanup?.(async () => {
      if (exited(reviewedWorker)) return
      reviewedStdin.write("stop-reviewed-wakeups\n")
      await waitLine(reviewedWorker, "REVIEWED_WAKEUP_CONSUMER_CLOSED")
    })
    reportBoundary?.("consumer")
    reviewedStdin.write("start-reviewed-wakeups\n")
    await waitLine(reviewedWorker, "REVIEWED_WAKEUP_CONSUMER_READY")
    // Let the real publisher run while only the successor Turn dequeue is paused.
    // The accepted decision and its wakeup/outbox are still written by the broker.
    await turnQueue.pause()
    reportBoundary?.("decision")
    const handoff = await (async () => {
      try {
        const decision = await (async () => {
          const previous = process.env.AGENT_REVIEWED_APPROVAL_DIAGNOSTICS
          process.env.AGENT_REVIEWED_APPROVAL_DIAGNOSTICS = "1"
          try {
            const response = await approve(label)
            if (response.status !== 202) {
              const body = await jsonResponse(response.clone()).catch((): Record<string, unknown> => ({}))
              const allowed = new Set(["wait_not_found", "wait_not_pending", "wait_scope_mismatch", "wait_revision_mismatch", "wait_expired", "wait_invalid_answer", "wait_invalid_command"])
              const error = body.error && typeof body.error === "object" && !Array.isArray(body.error)
                ? body.error as Record<string, unknown> : {}
              const code = typeof error.code === "string" && allowed.has(error.code) ? error.code : "unavailable"
              console.info(`reviewed_approval_http=${code}`)
            }
            return response
          }
          finally {
            if (previous === undefined) delete process.env.AGENT_REVIEWED_APPROVAL_DIAGNOSTICS
            else process.env.AGENT_REVIEWED_APPROVAL_DIAGNOSTICS = previous
          }
        })()
        expect(decision.status).toBe(202)
        expect(await jsonResponse(decision)).toMatchObject({ waitId: approvalId, turnId: reviewTurnId, status: "approved", disposition: "resolved" })
        const outboxes = await testDb.agentOutbox.findMany({ where: { topic: "agent.reviewed-fill.dispatch", aggregateId: sessionId } })
        expect(outboxes).toHaveLength(1)
        const outbox = outboxes[0]!
        expect(outbox).toMatchObject({ idempotencyKey: `agent-reviewed-fill:${approvalId}`, publishedAt: null, attemptCount: 0 })
        expect(outbox.payload).toEqual({ schemaVersion: "agent-harness.v2.reviewed-fill-handoff.v1", approvalId, userId,
          sessionId, applicationTaskId, predecessorTurnId: reviewTurnId })
        reportBoundary?.("deferred_ack")
        await pollReviewed("reviewed_fill_deferred_delivery_missing", async () => reviewedBridgeAttempts.some(
          attempt => attempt.outboxId === outbox.id && attempt.status === "deferred" && !attempt.lost) ? true : null, 30_000)
        expect(reviewedOwnerLookupControls).toEqual({ fakeGuc: true, forgedRegistration: true, wrongPurpose: true,
          authenticatedGucProof: true,
          wrongOutbox: true, badSignature: true, expired: true, staleTransaction: true, concurrentReplay: true,
          ownerTableDenied: true, nonceTableDenied: true })
        expect(await testDb.agentOutbox.findUniqueOrThrow({ where: { id: outbox.id }, select: { publishedAt: true, attemptCount: true } }))
          .toEqual({ publishedAt: null, attemptCount: 0 })
        expect(await testDb.applicationTask.findUniqueOrThrow({ where: { id: applicationTaskId }, select: { fillTurnId: true } }))
          .toEqual({ fillTurnId: null })
        expect((await requestFixtureStats()).reviewedGetCount).toBe(before.reviewedGetCount)
        return outbox
      } finally {
        await turnQueue!.resume()
      }
    })()

    reportBoundary?.("review_terminal")
    const review = await reviewedTurnTerminal(userId, sessionId, reviewTurnId).catch(async (error: unknown) => {
      if (!(error instanceof Error) || error.message !== "reviewed_turn_terminal_timeout") throw error
      const checkpoint = await reviewedWakeupCheckpoint(userId, sessionId, reviewTurnId, waitItemId)
        .catch(() => ({ snapshotAvailable: false }))
      throw new Error(`reviewed_turn_terminal_timeout; safe checkpoint=${JSON.stringify(checkpoint)}`)
    })
    if (review.status !== "completed") {
      const rootTaskId = review.rootTaskId
      const [roots, steps, failedEventCount] = await Promise.all([
        rootTaskId ? testDb.subAgentTask.findMany({ where: { id: rootTaskId, rootTaskId, sessionId, turnId: reviewTurnId,
          parentTaskId: null, role: "orchestrator", taskType: "root" }, take: 2,
          select: { status: true, failureReason: true, attemptCount: true, leaseOwner: true, leaseExpiresAt: true } }) : Promise.resolve([]),
        rootTaskId ? testDb.agentStep.findMany({ where: { sessionId, turnId: reviewTurnId, taskId: rootTaskId },
          orderBy: [{ ordinal: "desc" }, { attempt: "desc" }], take: 3,
          select: { ordinal: true, attempt: true, status: true, finishReason: true, errorCode: true } }) : Promise.resolve([]),
        rootTaskId ? testDb.agentEvent.count({ where: { sessionId, turnId: reviewTurnId, taskId: rootTaskId,
          type: "turn.failed", actor: "orchestrator" } }) : Promise.resolve(0),
      ])
      const root = roots.length === 1 ? roots[0] : null
      process.stdout.write("reviewed_review_turn_failure " + JSON.stringify({
        turnStatus: multipartDiagnosticState(review.status, ["completed", "failed", "interrupted", "cancelled"]),
        turnErrorCode: diagnosticMachineErrorCode(review.error) ?? "none", rootRows: roots.length,
        rootStatus: root ? multipartDiagnosticState(root.status, ["queued", "running", "retrying", "waiting", "waiting_for_user", "completed", "failed", "interrupted", "cancelled", "closed"]) : "unavailable",
        rootFailureReasonCode: root ? diagnosticMachineErrorCode(root.failureReason) ?? "none" : "none",
        reviewIssuanceFailureStage: reviewIssuanceFailureStage(reviewedWorker.lines, issuanceMarkerOffset),
        reviewReplayFailureStage: reviewReplayFailureStage(reviewedWorker.lines, replayMarkerOffset),
        rootAttemptCount: root?.attemptCount ?? 0, rootLeaseActive: Boolean(root?.leaseOwner || root?.leaseExpiresAt), failedEventCount,
        steps: steps.map(step => ({ ordinal: step.ordinal, attempt: step.attempt,
          status: multipartDiagnosticState(step.status, ["queued", "running", "streaming", "waiting_for_tool", "completed", "failed", "interrupted", "cancelled"]),
          finishReason: diagnosticMachineErrorCode(step.finishReason) ?? "none", errorCode: diagnosticMachineErrorCode(step.errorCode) ?? "none" })),
      }) + "\n")
    }
    expect(review).toMatchObject({ status: "completed", executionMode: "canonical_task_graph", leaseOwnerId: null, leaseExpiresAt: null })
    reportBoundary?.("review_graph")
    const reviewRoot = await testDb.subAgentTask.findFirstOrThrow({ where: { id: review.rootTaskId ?? "", rootTaskId: review.rootTaskId ?? "", sessionId,
      turnId: reviewTurnId, parentTaskId: null, role: "orchestrator", taskType: "root" } })
    expect(reviewRoot).toMatchObject({ status: "completed", attemptCount: 1, failureReason: null, leaseOwner: null,
      result: { status: "completed", stepCount: 1, toolCallCount: 0, waitId: null,
        finalItemId: `turn:${reviewTurnId}:item:final:reviewed-application-review:terminal:${reviewTurnId}` } })
    expect(await testDb.agentApproval.findUniqueOrThrow({ where: { id: approvalId } })).toMatchObject({ status: "approved", consumedAt: null })
    expect(await testDb.agentItem.findUniqueOrThrow({ where: { id: waitItemId } })).toMatchObject({ status: "completed", revision: 1,
      content: { decision: "approved", responseAvailable: true } })
    expect(await testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId, type: "reviewed_material_source_bound" },
      select: { actor: true, data: true } })).toEqual([{ actor: "user", data: {
      schemaVersion: "agent-harness.v2.reviewed-material-source-binding.v1", approvalId, reviewTurnId, userId,
      sessionId, applicationTaskId, jobId, sourceTurnId,
    } }])

    reportBoundary?.("fill_publish")
    const published = await pollReviewed("reviewed_fill_lost_ack_recovery_timeout", async () => {
      const current = await testDb.agentOutbox.findUniqueOrThrow({ where: { id: handoff.id }, select: { publishedAt: true, attemptCount: true } })
      return current.publishedAt ? current : null
    }, 30_000)
    expect(published.attemptCount).toBe(1)
    const attempts = reviewedBridgeAttempts.slice(bridgeOffset)
    expect(attempts.every(attempt => attempt.outboxId === handoff.id)).toBe(true)
    expect(attempts.filter(attempt => attempt.status !== "deferred").map(({ status, lost }) => ({ status, lost })))
      .toEqual(label === "positive" ? [{ status: "queued", lost: true }, { status: "duplicate", lost: false }] : [{ status: "queued", lost: false }])

    reportBoundary?.("fill_task")
    const fill = await pollReviewed("reviewed_fill_form_filled_timeout", async () => {
      const task = await testDb.applicationTask.findUniqueOrThrow({ where: { id: applicationTaskId } })
      if (task.status === "failed") throw new Error(`reviewed_fill_failed: ${diagnosticMachineErrorCode(task.error) ?? "unknown"}`)
      return task.status === "waiting_for_authorization" && task.checkpoint === "form_filled" ? task : null
    }, 150_000)
    const fillTurnId = fill.fillTurnId
    if (!fillTurnId) throw new Error("reviewed_fill_turn_missing")
    reportBoundary?.("fill_turn")
    expect(fill).toMatchObject({ userId, resumeId, fillTurnUserId: userId, sessionId, fillTurnSessionId: sessionId, jobId })
    const turns = await testDb.agentTurn.findMany({ where: { userId, sessionId }, select: { id: true, input: true, executionMode: true } })
    expect(turns.map(turn => turn.id).sort()).toEqual([fillTurnId, reviewTurnId, sourceTurnId].sort())
    expect(turns.find(turn => turn.id === fillTurnId)).toMatchObject({ executionMode: "canonical_task_graph", input: {
      clientMessageId: handoff.idempotencyKey, reviewedApplicationMaterialSource: { schemaVersion: REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA, sourceTurnId },
    } })
    expect(await testDb.agentOutbox.count({ where: { aggregateId: sessionId, topic: "agent.turn.dispatch", idempotencyKey: `turn-dispatch:${fillTurnId}` } })).toBe(1)
    expect(await testDb.agentInput.count({ where: { userId, sessionId, clientMessageId: handoff.idempotencyKey, targetTurnId: fillTurnId } })).toBe(1)
    reportBoundary?.("browser_binding")
    const browserProofs = await testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId,
      type: "reviewed_application_fill_browser_started", actor: "worker" }, select: { data: true } })
    expect(browserProofs).toHaveLength(1)
    const browserBinding = parseReviewedApplicationFillBrowserStartEvent(browserProofs[0]?.data)
    if (!browserBinding) throw new Error("reviewed_fill_browser_binding_invalid")
    expect(browserBinding).toMatchObject({
      jobId, applicationTaskId, fillTurnId, userId, sessionId, proof,
    })
    expect(await testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId, type: "form_filled", actor: "worker" },
      select: { data: true } })).toEqual([{ data: { turnId: fillTurnId } }])

    const reviewedCoverLetterHash = await hashReviewedApplicationMaterialProof(proof)
    if (!reviewedCoverLetterHash) throw new Error("reviewed_source_proof_hash_invalid")
    reportBoundary?.("manifest")
    const manifest = await testDb.agentArtifact.findUniqueOrThrow({ where: { id: `application:${applicationTaskId}` } })
    expect(manifest).toMatchObject({ userId, jobId, artifactType: "application", lifecycle: "base" })
    expect(isApplicationSubmissionManifest(manifest.content)).toBe(true)
    reportBoundary?.("submit_approval")
    const approvals = await testDb.agentApproval.findMany({ where: { userId, sessionId, type: "submit_application" } })
    expect(approvals).toHaveLength(1)
    const submit = approvals[0]!
    const receiptPayload = { applicationTaskId, jobId, resumeId: fill.resumeId, coverLetterId: fill.coverLetterId }
    expect(submit).toMatchObject({ status: "pending", consumedAt: null, decidedAt: null, jobId, taskId: applicationTaskId, turnId: fillTurnId })
    expect(canonicalJson(submit.payload) === canonicalJson(receiptPayload)).toBe(true)
    reportBoundary?.("submit_material")
    const approvedMaterial = await bindReviewedApplicationSubmissionMaterial(submit.payload, browserBinding.proof)
    if (!approvedMaterial) throw new Error("reviewed_submit_material_binding_invalid")
    expect(approvedMaterial.reviewedCoverLetterHash === reviewedCoverLetterHash).toBe(true)
    expect(submit.materialHash === await hashApplicationSubmissionMaterial(approvedMaterial)).toBe(true)
    const expectedManifest = { schemaVersion: "agent-harness.application-submission.v2", ...approvedMaterial, answersHash: submit.answersHash }
    expect(canonicalJson(manifest.content) === canonicalJson(expectedManifest)).toBe(true)
    expect(manifest.hash === `sha256:${submit.resourceHash}`).toBe(true)
    expect(await testDb.agentItem.findUniqueOrThrow({ where: { id: `agent-wait:approval:${submit.id}` } })).toMatchObject({
      sessionId, turnId: fillTurnId, type: "approval_request", status: "started", content: { approvalId: submit.id, action: "submit_application" },
    })
    reportBoundary?.("browser_readback")
    const after = await pollReviewed("reviewed_letter_exact_browser_readback_missing", async () => {
      const stats = await requestFixtureStats()
      return stats.reviewedMaterialExactCount > before.reviewedMaterialExactCount ? stats : null
    }, 20_000)
    expect(after.reviewedGetCount).toBeGreaterThan(before.reviewedGetCount)
    await assertNoReviewedSubmit(sessionId, applicationTaskId)
    return { userId, sessionId, jobId, applicationTaskId, fillTurnId, sourceTurnId, approvalId: submit.id, artifactHash: manifest.hash,
      fillerTaskId: browserBinding.fillerTaskId, fillerAttemptCount: browserBinding.attemptCount }
  }

  it("carries an authenticated reviewed source through the durable publisher to one submit-disabled Fill", async ({ onTestFinished }) => {
    await witnessReviewedFill("positive", onTestFinished)
  }, 300_000)

  it("denies the actual issued reviewed receipt after expiry and denies changed source material before browser fill", async () => {
    const scenario = await startReviewedSource("denied")
    await readReviewedSourceProof(scenario)
    const { approvalId, waitItemId, applicationTaskId, approve, refresh, expiresAt } = await issueReviewedWait(scenario, "denied")
    const before = await requestFixtureStats()
    vi.setSystemTime(new Date(expiresAt.getTime() + 1_000))
    try {
      const expiredToken = await signedBearer(ids.user)
      expect((await refresh(expiredToken)).status).toBe(410)
      const expired = await approve("expired", expiredToken)
      expect(expired.status).toBe(409)
      expect(await jsonResponse(expired)).toMatchObject({ error: { code: "wait_expired" } })
    } finally { vi.useRealTimers() }

    await testDb.job.update({ where: { id: scenario.jobId, userId: ids.user }, data: { description: "Synthetic description changed after the verified review." } })
    const stale = await approve("stale", await signedBearer(ids.user))
    expect(stale.status).toBe(409)
    expect(await jsonResponse(stale)).toMatchObject({ error: { code: "wait_scope_mismatch" } })
    expect(await testDb.agentApproval.findUniqueOrThrow({ where: { id: approvalId } })).toMatchObject({ status: "pending", decidedAt: null, consumedAt: null })
    expect(await testDb.agentItem.findUniqueOrThrow({ where: { id: waitItemId } })).toMatchObject({ status: "started", revision: 0 })
    expect(await testDb.applicationTask.findUniqueOrThrow({ where: { id: applicationTaskId } })).toMatchObject({
      fillTurnId: null, workerTaskId: null, status: "waiting_for_user", checkpoint: "materials_ready",
    })
    expect(await testDb.applicationTaskEvent.count({ where: { taskId: applicationTaskId,
      type: { in: ["reviewed_material_source_bound", "reviewed_application_fill_browser_started", "form_filled"] } } })).toBe(0)
    expect(await testDb.agentOutbox.count({ where: { aggregateId: scenario.sessionId, topic: "agent.reviewed-fill.dispatch" } })).toBe(0)
    expect(await testDb.agentApproval.count({ where: { userId: ids.user, sessionId: scenario.sessionId, type: "submit_application" } })).toBe(0)
    const after = await requestFixtureStats()
    expect(after.reviewedGetCount).toBe(before.reviewedGetCount)
    expect(after.reviewedMaterialExactCount).toBe(before.reviewedMaterialExactCount)
    await assertNoReviewedSubmit(scenario.sessionId, applicationTaskId)
  }, 300_000)


  type ReviewedFillWitness = Awaited<ReturnType<typeof witnessReviewedFill>>
  type FillEventScope = { sessionId: string; turnId: string }

  async function assertReviewedPreIntent(fill: ReviewedFillWitness, browserBefore: FixtureStats) {
    const { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId } = fill
    const [approval, wait, session, task, outboxCount, queuedEventCount, attemptCount, jobs, stats] = await Promise.all([
      testDb.agentApproval.findFirstOrThrow({ where: { id: approvalId, userId, sessionId, jobId, turnId: fillTurnId,
        taskId: applicationTaskId, type: "submit_application" }, select: { status: true, decidedAt: true, consumedAt: true, revision: true } }),
      testDb.agentItem.findFirstOrThrow({ where: { id: "agent-wait:approval:" + approvalId, sessionId, turnId: fillTurnId,
        type: "approval_request" }, select: { status: true, revision: true, content: true } }),
      testDb.agentSession.findFirstOrThrow({ where: { id: sessionId, userId }, select: { status: true } }),
      testDb.applicationTask.findFirstOrThrow({ where: { id: applicationTaskId, userId, sessionId, jobId,
        fillTurnId, fillTurnSessionId: sessionId, fillTurnUserId: userId }, select: { status: true, checkpoint: true, workerTaskId: true, question: true } }),
      testDb.agentOutbox.count({ where: { aggregateId: sessionId, topic: "application.submit.dispatch" } }),
      testDb.applicationTaskEvent.count({ where: { taskId: applicationTaskId, type: "submission_queued" } }),
      testDb.submissionAttempt.count({ where: { OR: [{ receiptId: approvalId }, { userId, jobId }] } }),
      submitQueueJobs(),
      requestFixtureStats(),
    ])
    expect(approval).toMatchObject({ status: "approved", decidedAt: expect.any(Date), consumedAt: null })
    const content = jsonRecord(wait.content)
    expect(wait.status === "completed" && wait.revision === 1 && content?.waitKind === "approval"
      && content.approvalId === approvalId && content.action === "submit_application" && content.decision === "approved"
      && content.toolCallId === "application-submit:" + applicationTaskId && content.receiptRevision === approval.revision
      && content.responseAvailable === true && content.respondedAt === approval.decidedAt?.toISOString(), "exact resolved Wait").toBe(true)
    expect(["waiting_for_user", "running"]).toContain(session.status)
    expect(task.status === "waiting_for_authorization" && task.checkpoint === "form_filled" && task.workerTaskId === null
      && task.question === null, "owned application remains paused at form_filled").toBe(true)
    expect({ outboxCount, queuedEventCount, attemptCount, scopedJobs: jobs.filter(job => jsonString(job.data, "applicationTaskId") === applicationTaskId).length })
      .toEqual({ outboxCount: 0, queuedEventCount: 0, attemptCount: 0, scopedJobs: 0 })
    expect({
      submitCount: stats.submitCount, reviewedSubmitCount: stats.reviewedSubmitCount,
      receiverRequests: stats.reviewedReceiverRequestCount, deniedBrowserWrites: stats.deniedBrowserWriteCount,
      reviewedGets: stats.reviewedGetCount, reviewedMaterialReads: stats.reviewedMaterialExactCount, blockedRequests: stats.blocked.length,
    }).toEqual({
      submitCount: browserBefore.submitCount, reviewedSubmitCount: 0, receiverRequests: 0, deniedBrowserWrites: browserBefore.deniedBrowserWriteCount,
      reviewedGets: browserBefore.reviewedGetCount, reviewedMaterialReads: browserBefore.reviewedMaterialExactCount, blockedRequests: 0,
    })
  }

  async function assertReviewedSessionRunning(fill: ReviewedFillWitness): Promise<void> {
    expect(await readReviewedSessionStatus(fill)).toBe("running")
  }

  async function readReviewedSessionStatus(fill: ReviewedFillWitness): Promise<string> {
    const session = await testDb.agentSession.findFirst({ where: { id: fill.sessionId, userId: fill.userId },
      select: { status: true } })
    return session?.status ?? "missing"
  }

  async function readReviewedFillHistory(scope: FillEventScope) {
    const [steps, fillers, executionStarts] = await Promise.all([
      testDb.agentStep.findMany({ where: scope, orderBy: [{ ordinal: "asc" }, { attempt: "asc" }], select: {
        id: true, taskId: true, ordinal: true, attempt: true, status: true, finishReason: true, errorCode: true,
        inputTokens: true, outputTokens: true, estimatedCostUsd: true, providerResponseId: true, providerConversationId: true,
        consumedInputIds: true, startedAt: true, completedAt: true,
      } }),
      testDb.subAgentTask.findMany({ where: { ...scope, role: "application_filler" }, select: {
        id: true, parentTaskId: true, rootTaskId: true, taskType: true, status: true, attemptCount: true,
        leaseOwner: true, leaseExpiresAt: true, interruptRequestedAt: true, completedAt: true, result: true,
      } }),
      testDb.agentEvent.count({ where: { ...scope, type: { in: ["model.started", "tool_call.started"] } } }),
    ])
    return { steps, fillers, executionStarts }
  }

  async function emitPreIntentTerminalDiagnostic(fill: ReviewedFillWitness, turn: { status: string; error: unknown; rootTaskId: string | null },
    runtimeObservationLines: readonly string[] | undefined) {
    try {
      const { userId, sessionId, fillTurnId } = fill, rootTaskId = turn.rootTaskId
      const [roots, steps, failedEvents, checkpoint] = await Promise.all([
        rootTaskId ? testDb.subAgentTask.findMany({ where: { id: rootTaskId, rootTaskId, parentTaskId: null, sessionId, turnId: fillTurnId,
          role: "orchestrator", taskType: "root", turn: { is: { id: fillTurnId, sessionId, userId } } }, take: 2,
          select: { id: true, rootTaskId: true, parentTaskId: true, sessionId: true, turnId: true, role: true, taskType: true,
            status: true, failureReason: true } }) : Promise.resolve([]),
        rootTaskId ? testDb.agentStep.findMany({ where: { sessionId, turnId: fillTurnId, taskId: rootTaskId },
          orderBy: [{ ordinal: "desc" }, { attempt: "desc" }], take: 1, select: { id: true, status: true, errorCode: true } }) : Promise.resolve([]),
        rootTaskId ? testDb.agentEvent.findMany({ where: { sessionId, turnId: fillTurnId, taskId: rootTaskId,
          type: "turn.failed", actor: "orchestrator" }, take: 2, select: { id: true, sessionId: true, turnId: true,
          taskId: true, type: true, actor: true, correlationId: true, itemId: true, sequence: true, idempotencyKey: true, payload: true } })
          : Promise.resolve([]),
        reviewedWakeupCheckpoint(userId, sessionId, fillTurnId, `agent-wait:approval:${fill.approvalId}`)
          .catch(() => ({ snapshotAvailable: false })),
      ])
      const root = roots.length === 1 ? roots[0]! : null, step = steps[0] ?? null
      const terminal = multipartRootFailureProjection({ rootRows: roots, failedEvents, userId, sessionId, turnId: fillTurnId,
        rootTaskId: rootTaskId ?? "", turnStatus: turn.status, turnError: turn.error })
      const modelStarted = Boolean(root && step && await testDb.agentEvent.count({ where: { sessionId, turnId: fillTurnId,
        taskId: rootTaskId!, itemId: step.id, type: "model.started", actor: "orchestrator" } }))
      process.stderr.write(`REVIEWED_PRE_INTENT_TERMINAL_FAILURE ${JSON.stringify({
        turnStatus: multipartDiagnosticState(turn.status, ["queued", "in_progress", "waiting_for_dependency", "waiting_for_approval",
          "waiting_for_user", "interrupted", "cancelled", "failed", "completed"]),
        turnErrorCode: diagnosticMachineErrorCode(turn.error) ?? "none",
        rootStatus: root ? multipartDiagnosticState(root.status, ["queued", "running", "retrying", "waiting", "waiting_for_user",
          "completed", "failed", "interrupted", "cancelled", "closed"]) : roots.length > 1 ? "ambiguous" : "missing",
        rootFailureReasonCode: root ? diagnosticMachineErrorCode(root.failureReason) ?? "none" : "none",
        lastStep: step ? multipartDiagnosticState(step.status, ["queued", "streaming", "running", "waiting_for_tool", "waiting_for_approval",
          "waiting_for_user", "completed", "failed", "interrupted", "cancelled"]) : "missing",
        stepErrorCode: diagnosticMachineErrorCode(step?.errorCode) ?? "none", modelStarted,
        terminalEvent: { state: terminal.terminalEventState, errorCode: terminal.terminalEventErrorCode },
        runtimeObservation: multipartRuntimeObservationProjection(runtimeObservationLines),
        checkpoint: safeReviewedWakeupCheckpoint(checkpoint),
      })}\n`)
    } catch { process.stderr.write('REVIEWED_PRE_INTENT_TERMINAL_FAILURE {"diagnostic":"unavailable"}\n') }
  }

  async function assertReviewedPreIntentTerminal(fill: ReviewedFillWitness, rootTaskId: string, pendingLeaseVersion: number,
    before: Awaited<ReturnType<typeof readReviewedFillHistory>>, runtimeObservationLines: readonly string[] | undefined) {
    const { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId, artifactHash } = fill
    const scope = { sessionId, turnId: fillTurnId }, waitItemId = "agent-wait:approval:" + approvalId
    const turn = await reviewedTurnTerminal(userId, sessionId, fillTurnId).catch(async (error: unknown) => {
      const terminalWait = reviewedTurnWaitFailure(error)
      if (terminalWait === "other") throw error
      const checkpoint = await reviewedWakeupCheckpoint(userId, sessionId, fillTurnId, waitItemId)
        .catch(() => ({ snapshotAvailable: false }))
      throw new Error("reviewed_pre_intent_terminal_timeout; safe checkpoint=" + JSON.stringify({ ...checkpoint, terminalWait }))
    })
    if (turn.status !== "completed") await emitPreIntentTerminalDiagnostic(fill, turn, runtimeObservationLines)
    expect(turn.status === "completed", "original Fill terminal status").toBe(true)
    expect(turn.rootTaskId === rootTaskId, "original Fill Root").toBe(true)
    expect(turn.leaseVersion).toBeGreaterThan(pendingLeaseVersion)
    expect({ leased: turn.leaseOwnerId !== null || turn.leaseExpiresAt !== null, error: diagnosticMachineErrorCode(turn.error) })
      .toEqual({ leased: false, error: null })

    const [after, roots, items, wakeEvents, artifactCount, turnCount] = await Promise.all([
      readReviewedFillHistory(scope),
      testDb.subAgentTask.findMany({ where: { ...scope, parentTaskId: null, role: "orchestrator", taskType: "root" },
        select: { id: true, rootTaskId: true, status: true, attemptCount: true, leaseOwner: true, leaseExpiresAt: true, completedAt: true, result: true } }),
      testDb.agentItem.findMany({ where: { ...scope, type: "agent_message", phase: "final_answer", status: "completed" },
        select: { id: true, taskId: true, stepId: true, revision: true, completedAt: true, content: true } }),
      testDb.agentEvent.findMany({ where: { ...scope, itemId: waitItemId, type: { in: ["approval.resolved", "turn.wakeup", "turn.resumed"] } },
        orderBy: { sequence: "asc" }, take: 4, select: { id: true, type: true, actor: true, taskId: true, causationId: true, sequence: true, payload: true } }),
      testDb.agentArtifact.count({ where: { id: "application:" + applicationTaskId, userId, jobId, hash: artifactHash } }),
      testDb.agentTurn.count({ where: { userId, sessionId } }),
    ])
    expect({ artifactCount, turnCount, executionStarts: after.executionStarts }).toEqual({ artifactCount: 1, turnCount: 3, executionStarts: before.executionStarts })
    expect(isDeepStrictEqual(after.fillers, before.fillers), "original filler retained its completed attempt").toBe(true)
    expect(after.steps).toHaveLength(before.steps.length + 1)
    expect(after.steps.slice(0, -1).every((step, index) => step.id === before.steps[index]?.id), "original Fill Steps retained").toBe(true)
    const step = after.steps.at(-1)!
    const turnDigest = createHash("sha256").update(fillTurnId).digest("hex")
    const terminalStepId = "approved-fill-resume:" + turnDigest + ":" + turn.leaseVersion + ":" + step.ordinal
    expect(step.id === terminalStepId && step.taskId === rootTaskId && step.ordinal === before.steps.at(-1)!.ordinal + 1,
      "new deterministic Step on the original Root").toBe(true)
    expect(step.status === "completed" && step.finishReason === "stop" && step.errorCode === null && step.attempt === 1
      && step.inputTokens === 0 && step.outputTokens === 0 && Number(step.estimatedCostUsd) === 0
      && step.providerResponseId === null && step.providerConversationId === null && isDeepStrictEqual(step.consumedInputIds, []),
    "terminal Step records zero model usage and no consumed inputs").toBe(true)
    expect(roots).toHaveLength(1)
    expect(items).toHaveLength(1)
    const root = roots[0]!, item = items[0]!
    const finalItemId = "turn:" + fillTurnId + ":item:final:" + step.id
    expect(root.id === rootTaskId && root.rootTaskId === rootTaskId && item.id === finalItemId
      && item.taskId === rootTaskId && item.stepId === step.id && item.revision === 1, "same Root, final Item and terminal Step").toBe(true)
    const stepCount = before.steps.filter(previous => previous.taskId === null || previous.taskId === rootTaskId).length + 1
    const rootResult = jsonRecord(root.result)
    expect(root.status === "completed" && root.attemptCount === 1 && root.leaseOwner === null && root.leaseExpiresAt === null
      && rootResult?.status === "completed" && rootResult.finalItemId === finalItemId
      && rootResult.waitId === null && rootResult.stepCount === stepCount, "original Root completed with the same final Item").toBe(true)
    expect([root.completedAt, step.startedAt, step.completedAt, item.completedAt]).toEqual(Array(4).fill(turn.completedAt))
    expect(turn.completedAt).toBeInstanceOf(Date)

    let final: Record<string, unknown> | null
    try { final = jsonRecord(JSON.parse(turn.finalResponse ?? "")) }
    catch { throw new Error("reviewed_pre_intent_final_receipt_invalid") }
    const itemContent = jsonRecord(item.content), response = jsonString(final, "response")
    expect(final?.schemaVersion === "agent-harness.v2.final" && final.completed === true && final.terminalReason === "goal_satisfied"
      && final.stepCount === stepCount && final.toolCallCount === rootResult?.toolCallCount
      && isDeepStrictEqual(final.evidenceRefs, ["approved-application-fill-completed"])
      && response?.startsWith("Task-reported results:") === true && itemContent?.text === response
      && isDeepStrictEqual(itemContent.final, final), "grounded Fill receipt matches the persisted final Item").toBe(true)

    expect(wakeEvents.map(event => event.type)).toEqual(["approval.resolved", "turn.wakeup", "turn.resumed"])
    const [resolved, wake, resumed] = wakeEvents
    expect(resolved?.actor === "user" && resolved.taskId === applicationTaskId && resolved.causationId === waitItemId
      && jsonRecord(resolved.payload)?.status === "approved" && wake?.actor === "user" && wake.causationId === resolved.id
      && resumed?.actor === "system" && resumed.causationId === wake.id && jsonRecord(resumed.payload)?.resumedFromEventId === wake.id,
    "user decision through the real Worker wakeup").toBe(true)
    const wakeOutbox = await testDb.agentOutbox.findFirstOrThrow({ where: { aggregateId: sessionId, topic: "agent.turn.wakeup",
      idempotencyKey: "agent-event:" + wake!.id }, select: { publishedAt: true, lastError: true } })
    expect(wakeOutbox).toEqual({ publishedAt: expect.any(Date), lastError: null })

    const events = await testDb.agentEvent.findMany({ where: { ...scope, OR: [
      { correlationId: step.id, type: { in: ["step.started", "step.completed"] } },
      { itemId: item.id, type: { in: ["item.started", "item.completed"] } },
      { type: "turn.completed" },
    ] }, orderBy: { sequence: "asc" }, select: {
      id: true, type: true, taskId: true, itemId: true, actor: true, sequence: true, correlationId: true, causationId: true, payload: true,
    } })
    expect(events.map(event => event.type)).toEqual(["step.started", "step.completed", "item.started", "item.completed", "turn.completed"])
    expect(events.every((event, index) => event.actor === "orchestrator" && event.taskId === rootTaskId
      && (index === 0 || event.causationId === events[index - 1]?.id)), "continuous terminal event chain on the original Root").toBe(true)
    const [stepStarted, stepCompleted, , , completion] = events
    const completionPayload = jsonRecord(completion?.payload)
    expect(stepStarted!.sequence > resumed!.sequence && jsonRecord(stepStarted?.payload)?.stepId === step.id
      && jsonRecord(stepCompleted?.payload)?.stepId === step.id && completion?.itemId === item.id && completion.correlationId === step.id
      && completion.sequence === turn.terminalEventSequence && completionPayload?.finalItemId === item.id
      && completionPayload.turnId === fillTurnId && completionPayload.taskId === rootTaskId,
    "Turn completion receipt binds the resumed Fill to its terminal Step and final Item").toBe(true)
    if (!turn.completedAt || turn.terminalEventSequence === null || typeof turn.finalResponse !== "string") {
      throw new Error("reviewed_pre_intent_terminal_fingerprint_unavailable")
    }
    return Object.freeze({ rootTaskId, revision: turn.revision, leaseVersion: turn.leaseVersion,
      completedAt: turn.completedAt.toISOString(), terminalEventSequence: turn.terminalEventSequence, stepOrdinal: step.ordinal,
      finalResponseSha256: createHash("sha256").update(turn.finalResponse).digest("hex") })
  }


  async function clearReviewedPreIntentWork(
    queue: InstanceType<typeof Queue>, scope: (typeof reviewedScopes)[number], fill: ReviewedFillWitness | undefined,
  ): Promise<string> {
    const turns = turnQueue, subagents = subagentQueue
    if (!turns || !subagents) throw new Error("reviewed_pre_intent_queue_unavailable")
    const { userId, jobId, sessionId } = scope
    const [session, task, turnRows, childRows, outboxes, attempts] = await Promise.all([
      testDb.agentSession.findUnique({ where: { id: sessionId }, select: { userId: true, source: true, status: true } }),
      testDb.applicationTask.findFirst({ where: scope, select: { id: true, workerTaskId: true, fillTurnId: true } }),
      testDb.agentTurn.findMany({ where: { userId, sessionId }, select: { id: true } }),
      testDb.subAgentTask.findMany({ where: { sessionId, session: { userId } }, select: { id: true } }),
      testDb.agentOutbox.findMany({ where: { aggregateId: sessionId }, select: { id: true, topic: true, aggregateId: true, idempotencyKey: true, payload: true } }),
      testDb.submissionAttempt.count({ where: { OR: [{ userId, jobId }, ...(fill ? [{ receiptId: fill.approvalId }] : [])] } }),
    ])
    if (session ? session.userId !== userId || session.source !== "application_full_loop"
      : task || turnRows.length || childRows.length || outboxes.length) throw new Error("reviewed_pre_intent_cleanup_scope_invalid")
    if (fill && (task?.id !== fill.applicationTaskId || task.fillTurnId !== fill.fillTurnId)) {
      throw new Error("reviewed_pre_intent_cleanup_task_unbound")
    }
    if (attempts !== 0) throw new Error("reviewed_pre_intent_cleanup_submission_present")
    const submitOutboxes = outboxes.filter(row => row.topic === "application.submit.dispatch")
    if (submitOutboxes.length) {
      if (submitOutboxes.length !== 1 || !fill || !task?.workerTaskId) throw new Error("reviewed_pre_intent_cleanup_intent_unbound")
      const approval = await testDb.agentApproval.findFirst({
        where: { id: fill.approvalId, userId, sessionId, jobId, taskId: task.id, turnId: fill.fillTurnId,
          type: "submit_application", status: "approved", decidedAt: { not: null }, consumedAt: null },
        select: { scopeHash: true },
      })
      if (!approval?.scopeHash || !await matchesReviewedPreIntentSubmitOutbox(submitOutboxes[0]!, {
        userId, sessionId, jobId, applicationTaskId: task.id, fillTurnId: fill.fillTurnId,
        receiptId: fill.approvalId, constraintHash: approval.scopeHash,
      }, task.workerTaskId)) throw new Error("reviewed_pre_intent_cleanup_intent_unbound")
    }

    const deadline = Date.now() + 20_000
    if (!await queueOperationBeforeDeadline(queue, () => queue.isPaused(), deadline)) {
      throw new Error("reviewed_pre_intent_cleanup_dequeue_active")
    }
    type QueueJob = { id?: string; data: unknown }
    const turnIds = new Set(turnRows.map(row => row.id)), childIds = new Set(childRows.map(row => row.id))
    const sameSession = (job: QueueJob) => jsonString(job.data, "sessionId") === sessionId
    const targets = [
      { target: queue, match: (job: QueueJob) => sameSession(job) || Boolean(task && (job.id === task.workerTaskId
        || jsonString(job.data, "applicationTaskId") === task.id)) },
      { target: turns, match: (job: QueueJob) => sameSession(job) || turnIds.has(jsonString(job.data, "turnId") ?? "") },
      { target: subagents, match: (job: QueueJob) => sameSession(job) || childIds.has(jsonString(job.data, "taskId") ?? "") },
    ]
    const removed = await Promise.allSettled(targets.map(async ({ target, match }) => {
      await removeScopedQueueJobs(target, match, deadline)
      const remaining = await queueOperationBeforeDeadline(target, () => target.getJobs(ALL_QUEUE_STATES, 0, -1), deadline)
      if (remaining.some(match)) throw new Error("reviewed_pre_intent_cleanup_queue_not_empty")
    }))
    if (removed.some(result => result.status === "rejected")) throw new Error("reviewed_pre_intent_cleanup_queue_unverified")

    // Removing the owned Session prevents the next fixture's scanner from re-creating its Turn dispatches.
    await testDb.$transaction(async tx => {
      const taskDelete = await tx.applicationTask.deleteMany({ where: scope })
      if (taskDelete.count !== Number(task !== null)) throw new Error("reviewed_pre_intent_cleanup_task_changed")
      const sessionDelete = await tx.agentSession.deleteMany({ where: { id: sessionId, userId, source: "application_full_loop" } })
      if (sessionDelete.count !== Number(session !== null)) throw new Error("reviewed_pre_intent_cleanup_session_changed")
      const outboxDelete = await tx.agentOutbox.deleteMany({ where: { aggregateId: sessionId, id: { in: outboxes.map(row => row.id) } } })
      if (outboxDelete.count !== outboxes.length || await tx.agentOutbox.count({ where: { aggregateId: sessionId } }) !== 0) {
        throw new Error("reviewed_pre_intent_cleanup_outbox_changed")
      }
    })
    return session?.status ?? "missing"
  }

  it("completes the original reviewed Fill before creating its approved submit intent", async () => {
    const queue = applyQueue
    if (!queue) throw new Error("reviewed_pre_intent_queue_unavailable")
    await stopFixture(worker)
    const wasPaused = await queue.isPaused()
    await queue.pause()
    const firstScope = reviewedScopes.length
    let fill: ReviewedFillWitness | undefined
    let approvalRequest: Promise<number | "route_error"> | undefined
    let approvalProjectionPending: "true" | "false" | "unavailable" = "unavailable"
    let preIntentWorker: Child | undefined
    let submissionBaseline: FixtureStats | undefined
    let release = () => {}
    let restoreSpy = () => {}
    let witnessFailed = false
    const submitGate = new Promise<void>(resolve => { release = resolve })
    try {
      submissionBaseline = await requestFixtureStats()
      const reviewedWorker = spawnFixture("reviewed-pre-intent-worker")
      preIntentWorker = reviewedWorker
      worker = reviewedWorker
      await waitLine(reviewedWorker, "WORKER_READY", 90_000)
      fill = await witnessReviewedFill("pre-intent")
      const { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId, fillerTaskId, fillerAttemptCount } = fill
      const pending = await pollReviewed("reviewed_pre_intent_waiting_fill_missing", () => testDb.agentTurn.findFirst({
        where: { id: fillTurnId, userId, sessionId, status: "waiting_for_approval", leaseOwnerId: null, leaseExpiresAt: null },
        select: { rootTaskId: true, finalResponse: true, leaseVersion: true },
      }), 30_000)
      const { rootTaskId } = pending
      if (!rootTaskId || pending.finalResponse !== null) throw new Error("reviewed_pre_intent_original_fill_missing")
      const observationScope = JSON.stringify({ userId, sessionId, fillTurnId, applicationTaskId, rootTaskId, approvalId })
      if (!reviewedWorker.stdin) throw new Error("reviewed_pre_intent_worker_command_unavailable")
      reviewedWorker.stdin.write(`arm-reviewed-multipart-runtime-observation ${observationScope}\n`)
      await waitLine(reviewedWorker, "REVIEWED_MULTIPART_RUNTIME_OBSERVATION_ARMED")
      const before = await pollReviewed("reviewed_pre_intent_filler_completion_missing", async () => {
        const snapshot = await readReviewedFillHistory({ sessionId, turnId: fillTurnId })
        return snapshot.fillers[0]?.status === "completed" ? snapshot : null
      }, 30_000)
      expect(before.fillers).toHaveLength(1)
      const filler = before.fillers[0]!
      expect(filler.id === fillerTaskId && filler.parentTaskId === rootTaskId && filler.rootTaskId === rootTaskId, "original filler binding").toBe(true)
      expect(filler.taskType === "application_fill_for_review" && filler.status === "completed" && filler.completedAt instanceof Date
        && filler.attemptCount === fillerAttemptCount && filler.leaseOwner === null && filler.leaseExpiresAt === null
        && filler.interruptRequestedAt === null && jsonRecord(filler.result)?.status === "filled_for_user_review",
      "original filler completed and released its lease").toBe(true)
      expect(before.steps.length).toBeGreaterThan(0)
      const browserBefore = await requestFixtureStats()

      const [autoApply, { GET }, { POST }] = await Promise.all([
        import("@/lib/auto-apply"),
        import("@/app/api/agent/sessions/[id]/approvals/[approvalId]/route"),
        import("@/app/api/agent/sessions/[id]/actions/route"),
      ])
      const token = await signedBearer(userId), prefix = "/api/agent/sessions/" + sessionId
      const receipt = await GET(apiRequest(prefix + "/approvals/" + approvalId, token, "GET"), {
        params: Promise.resolve({ id: sessionId, approvalId }),
      })
      expect(receipt.status).toBe(200)
      const nonce = jsonString(await jsonResponse(receipt), "receiptNonce")
      if (!nonce) throw new Error("reviewed_pre_intent_submit_nonce_unavailable")
      if (exited(reviewedWorker)) throw new Error("reviewed_pre_intent_worker_inactive")

      const queueApplication = autoApply.queueAutonomousApplication
      let parkedCalls = 0
      const spy = vi.spyOn(autoApply, "queueAutonomousApplication").mockImplementation(async input => {
        if (input.applicationTaskId === applicationTaskId && input.userId === userId && input.sessionId === sessionId
          && input.jobId === jobId && input.approvalId === approvalId && !input.replayOnly) {
          parkedCalls += 1
          await submitGate
          if (!exited(reviewedWorker)) throw new Error("reviewed_pre_intent_worker_still_active")
        }
        return queueApplication(input)
      })
      restoreSpy = () => { spy.mockRestore() }
      let approvalStatus: number | "route_error" | undefined
      approvalRequest = POST(apiRequest(prefix + "/actions", token, "POST", {
        type: "approval_response", approvalId, decision: "approved", receiptNonce: nonce,
      }), { params: Promise.resolve({ id: sessionId }) }).then(async response => {
        const body = jsonRecord(await response.clone().json().catch(() => null))
        approvalProjectionPending = body?.projectionPending === true ? "true"
          : body?.projectionPending === false ? "false" : "unavailable"
        return response.status
      }, () => "route_error" as const).then(status => {
        approvalStatus = status
        return status
      })

      await pollReviewed("reviewed_pre_intent_submit_entry_timeout", async () => {
        if (approvalStatus !== undefined) throw new Error("reviewed_pre_intent_submit_entry_not_reached: " + approvalStatus)
        return parkedCalls > 0 ? true : null
      }, 30_000)
      await assertReviewedPreIntent(fill, browserBefore)
      await assertReviewedPreIntentTerminal(fill, rootTaskId, pending.leaseVersion, before, preIntentWorker?.runtimeObservationLines)
      await assertReviewedPreIntent(fill, browserBefore)
      expect(parkedCalls).toBe(1)
      expect(approvalStatus).toBeUndefined()
    } catch (error) {
      witnessFailed = true
      throw error
    } finally {
      let cleanupStage = "worker_exit"
      let shutdownFailure: ReviewedPreIntentShutdownFailure | null = null
      let cleanupFailure: string | undefined
      let status: number | "route_error" | undefined
      try {
        try {
          if (preIntentWorker) {
            shutdownFailure = await stopReviewedPreIntentFixture(preIntentWorker)
            if (!exited(preIntentWorker)) throw new Error("reviewed_pre_intent_worker_still_active")
          }
        } finally {
          release()
          try {
            if (approvalRequest) status = await beforeDeadline(() => approvalRequest!, Date.now() + 20_000)
          } catch (error) {
            cleanupStage = "approval_release"
            throw error
          } finally {
            restoreSpy()
          }
        }
        cleanupStage = "scoped_work"
        const scopes = reviewedScopes.slice(firstScope)
        const scope = scopes[0]
        if (scopes.length > 1 || (scope && scope.userId !== preIntentCandidate.userId)
          || (fill && (!scope || scope.userId !== fill.userId || scope.sessionId !== fill.sessionId || scope.jobId !== fill.jobId))) {
          throw new Error("reviewed_pre_intent_cleanup_scope_invalid")
        }
        const cleanedSessionStatus = scope ? await clearReviewedPreIntentWork(queue, scope, fill) : undefined
        cleanupStage = "submission_requests"
        const stats = await requestFixtureStats()
        const requestFailure = !submissionBaseline ? "baseline_missing"
          : stats.submitCount !== submissionBaseline.submitCount ? "submit_count_changed"
          : stats.reviewedSubmitCount !== 0 ? "reviewed_submit_count_nonzero"
          : stats.reviewedReceiverRequestCount !== 0 ? "receiver_request_count_nonzero"
          : stats.deniedBrowserWriteCount !== submissionBaseline.deniedBrowserWriteCount ? "denied_write_count_changed"
          : stats.blocked.length !== 0 ? "blocked_request_present" : null
        if (requestFailure) {
          cleanupStage = "submission_requests_" + requestFailure
          throw new Error("reviewed_pre_intent_submit_request_unverified")
        }
        if (status !== undefined && status !== 200) {
          cleanupStage = "approval_release"
          throw new Error("reviewed_pre_intent_submit_release_unconfirmed")
        }
        if (status === 200 && fill) {
          cleanupStage = "post_queue_session_read"
          const currentStatus = cleanedSessionStatus ?? await readReviewedSessionStatus(fill)
          if (currentStatus !== "running") {
            const statusClass = ["waiting_for_user", "completed", "failed", "cancelled", "aborted", "archived", "paused", "pausing", "resuming", "missing"].includes(currentStatus)
              ? currentStatus : "other"
            cleanupStage = "post_queue_session_" + statusClass + "_projection_pending_" + approvalProjectionPending
            throw new Error("reviewed_session_after_queue_unverified")
          }
          cleanupStage = "submission_requests_verified"
        }
        if (shutdownFailure) throw new Error("reviewed_pre_intent_quiescence_unconfirmed")
        cleanupStage = "dequeue"
        if (!wasPaused) await queueOperationBeforeDeadline(queue, () => queue.resume(), Date.now() + 20_000)
      } catch {
        cleanupFailure = "reviewed_pre_intent_cleanup_" + (shutdownFailure ?? cleanupStage) + "_failed"
      }
      if (cleanupFailure) {
        if (!witnessFailed) throw new Error(cleanupFailure)
        console.error(cleanupFailure)
      }
    }
  }, 300_000)

  let reviewedBrowserContained = false
  let needsFreshMultipartSite = false
  async function witnessBrowserContainment() {
    if (needsFreshMultipartSite) {
      assertCompletedFillIntegrationGuard()
      const queue = applyQueue, priorSite = site
      if (!queue || priorSite?.exitCode !== 0 || (worker && !exited(worker))
        || await queue.isPaused() || await queue.getWorkersCount() !== 0) {
        throw new Error("reviewed_multipart_fixture_not_restored")
      }
      await liveCompletedFillJob(queue)
      site = spawnFixture("site")
      await waitCompletedFillMarker(site, "FIXTURE_READY")
      needsFreshMultipartSite = false
    }
    if (!site?.stdin) throw new Error("reviewed_browser_containment_site_unavailable")
    const before = await requestFixtureStats()
    expect(before).toMatchObject({ reviewedBrowserWritesSealed: false, deniedBrowserWriteCount: 0,
      reviewedReceiverRequestCount: 0, blocked: [] })
    // Keep write denial latched for the lifetime of this site.
    site.stdin.write("seal-reviewed-browser-writes\n")
    await waitLine(site, "REVIEWED_BROWSER_WRITES_SEALED")
    const probe = spawnFixture("reviewed-browser-probe")
    try {
      await waitLine(probe, "REVIEWED_BROWSER_NATIVE_POST_DENIED", 60_000)
      expect(await waitExit(probe, 10_000)).toBe(true)
      expect(probe.exitCode).toBe(0)
      expect(await requestFixtureStats()).toMatchObject({ reviewedBrowserWritesSealed: true, deniedBrowserWriteCount: 1,
        reviewedReceiverRequestCount: 0, submitCount: before.submitCount, reviewedSubmitCount: before.reviewedSubmitCount, blocked: [] })
      reviewedBrowserContained = true
    } finally { await stopFixture(probe) }
  }

  it("denies an unrouted native reviewed POST at the browser front door", witnessBrowserContainment, 90_000)
  // The legacy multipart test can leave its published job pending if the final hold fails.
  it.each(completedFillOrders)("settles the real completed-Fill submission with %s", witnessCompletedFillStop, 300_000)

  it("requires the actual native multipart attachment before one protected submission and receipt", async ({ onTestFinished }) => {
    if (!reviewedBrowserContained) await witnessBrowserContainment()
    const receiver = site, receiverCommands = receiver?.stdin
    if (!receiver || !receiverCommands) throw new Error("reviewed_multipart_receiver_unavailable")
    await stopFixture(worker)
    const submitWorker = spawnFixture("reviewed-submit-worker")
    worker = submitWorker
    const submitWorkerCommands = submitWorker.stdin
    if (!submitWorkerCommands) throw new Error("reviewed_multipart_worker_command_unavailable")
    await waitLine(submitWorker, "WORKER_READY", 90_000)
    const { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId, artifactHash, fillerTaskId, fillerAttemptCount } =
      await witnessReviewedFill("multipart", onTestFinished)
    const fillScope = { id: fillTurnId, userId, sessionId }
    let nativeBound = false, captureStatus = "missing", wakeScope: MultipartWakeScope | undefined,
      attachmentCapture: typeof completedFillAttachmentCaptures[number] | "not_observed" | "unknown" = "not_observed"
    let holdTimeoutDiagnostics: Promise<[MultipartWakeDiagnostic, MultipartWakeDiagnostic]> | undefined
    try {
      const pendingFill = await testDb.agentTurn.findFirstOrThrow({ where: fillScope,
        select: { status: true, executionMode: true, rootTaskId: true, leaseVersion: true } })
      expect(pendingFill).toMatchObject({ status: "waiting_for_approval", executionMode: "canonical_task_graph" })
      const { rootTaskId } = pendingFill
      if (!rootTaskId) throw new Error("reviewed_multipart_fill_root_missing")
      await pollReviewed("reviewed_multipart_filler_completion_missing", () => testDb.subAgentTask.findFirst({
        where: { id: fillerTaskId, sessionId, turnId: fillTurnId, rootTaskId, attemptCount: fillerAttemptCount,
          role: "application_filler", taskType: "application_fill_for_review", status: "completed", completedAt: { not: null },
          leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null },
        select: { id: true },
      }), 30_000)
      await assertNoReviewedSubmit(sessionId, applicationTaskId)
      expect(await testDb.submissionAttempt.count({ where: { receiptId: approvalId, userId, jobId } })).toBe(0)
      expect(await requestFixtureStats()).toMatchObject({ reviewedReceiverRequestCount: 0, reviewedReceiverAcceptedCount: 0, reviewedReceiverReceiptCount: 0 })

      const [{ GET }, { POST }] = await Promise.all([
        import("@/app/api/agent/sessions/[id]/approvals/[approvalId]/route"), import("@/app/api/agent/sessions/[id]/actions/route"),
      ])
      const token = await signedBearer(userId), actionPath = `/api/agent/sessions/${sessionId}/actions`
      const read = await GET(apiRequest(`/api/agent/sessions/${sessionId}/approvals/${approvalId}`, token, "GET"), {
        params: Promise.resolve({ id: sessionId, approvalId }),
      })
      expect(read.status).toBe(200)
      const nonce = jsonString(await jsonResponse(read), "receiptNonce")
      if (!nonce) throw new Error("reviewed_multipart_submit_nonce_unavailable")
      const approve = () => POST(apiRequest(actionPath, token, "POST", {
        type: "approval_response", approvalId, decision: "approved", receiptNonce: nonce,
      }), { params: Promise.resolve({ id: sessionId }) })
      const observationScope = JSON.stringify({ userId, sessionId, fillTurnId, applicationTaskId, rootTaskId, approvalId })
      submitWorkerCommands.write(`arm-reviewed-multipart-runtime-observation ${observationScope}\narm-reviewed-multipart-final ${fillTurnId}\n`)
      await waitLine(submitWorker, "REVIEWED_MULTIPART_FINAL_ARMED")
      expect(submitWorker.lines.includes("REVIEWED_MULTIPART_RUNTIME_OBSERVATION_ARMED")).toBe(true)
      const approvalResponse = await approve()
      expect(approvalResponse.status).toBe(200)
      const approvedTask = await testDb.applicationTask.findFirst({
        where: { id: applicationTaskId, userId, jobId, sessionId, fillTurnId,
          fillTurnSessionId: sessionId, fillTurnUserId: userId },
        select: { status: true, checkpoint: true },
      })
      expect(approvedTask).toEqual({ status: "filling", checkpoint: "submission_authorized" })
      const currentWakeScope: MultipartWakeScope = { userId, sessionId, jobId, applicationTaskId, fillTurnId, rootTaskId, approvalId,
        priorLeaseVersion: pendingFill.leaseVersion }
      wakeScope = currentWakeScope
      const atApprovalAck = captureMultipartWakeDiagnostic(currentWakeScope, approvalResponse, submitWorker)
      const dispatches = await testDb.agentOutbox.findMany({ where: { topic: "application.submit.dispatch", aggregateId: sessionId } })
      expect(dispatches).toHaveLength(1)
      const dispatch = dispatches[0]!, workerTaskId = jsonString(dispatch.payload, "workerTaskId"), constraintHash = jsonString(dispatch.payload, "constraintHash")
      if (!workerTaskId || !constraintHash) throw new Error("reviewed_multipart_submit_dispatch_scope_invalid")
      expect(dispatch.payload).toMatchObject({ userId, sessionId, jobId, applicationTaskId, fillTurnId, receiptId: approvalId })

      // The persisted approval pauses the Fill Turn. The real decision wakes its Root.
      await waitLine(submitWorker, "REVIEWED_MULTIPART_FINAL_HELD").catch((error: unknown) => {
        if (error instanceof Error && error.message.startsWith("Fixture line REVIEWED_MULTIPART_FINAL_HELD missing;")) {
          holdTimeoutDiagnostics = Promise.all([atApprovalAck, captureMultipartWakeDiagnostic(currentWakeScope, undefined, submitWorker)])
        }
        throw error
      })
      const activeFill = await testDb.agentTurn.findFirstOrThrow({ where: fillScope,
        select: { status: true, executionMode: true, rootTaskId: true, leaseVersion: true, leaseOwnerId: true, leaseExpiresAt: true } })
      expect(activeFill).toMatchObject({ status: "in_progress", executionMode: "canonical_task_graph", rootTaskId, leaseOwnerId: expect.any(String) })
      expect(activeFill.leaseVersion).toBeGreaterThan(pendingFill.leaseVersion)
      expect(Boolean(activeFill.leaseExpiresAt && activeFill.leaseExpiresAt > new Date())).toBe(true)
      receiverCommands.write("arm-reviewed-multipart-receiver\n")
      await waitLine(receiver, "REVIEWED_MULTIPART_RECEIVER_ARMED")
      submitWorkerCommands.write("start-reviewed-multipart-apply\n")

      let capture: string
      try { capture = await waitLine(submitWorker, "REVIEWED_MULTIPART_CAPTURE", 60_000) }
      catch {
        process.stderr.write(`REVIEWED_MULTIPART_CAPTURE_DIAGNOSTIC ${safeMultipartCaptureStatus(submitWorker.lines)}\n`)
        throw new Error("reviewed_multipart_capture_timeout")
      }
      captureStatus = safeMultipartCaptureStatus(submitWorker.lines)
      attachmentCapture = completedFillAttachmentCaptures.find(status => capture === `REVIEWED_MULTIPART_CAPTURE ${status}`) ?? "unknown"
      nativeBound = capture === "REVIEWED_MULTIPART_CAPTURE bound" && captureStatus === "bound"
      if (nativeBound) {
        await Promise.all([waitLine(receiver, "REVIEWED_MULTIPART_RECEIVER_ACCEPTED"),
          waitLine(submitWorker, "REVIEWED_MULTIPART_START_ACKNOWLEDGED"), waitLine(submitWorker, "REVIEWED_MULTIPART_RECEIPT_OBSERVING")])
        expect(await requestFixtureStats()).toMatchObject({ reviewedReceiverRequestCount: 1, reviewedReceiverAcceptedCount: 1, reviewedReceiverReceiptCount: 0 })
        const locked = await testDb.$queryRaw<Array<{ checkpoint: string }>>`
          SELECT task."checkpoint" FROM "application_tasks" AS task
          JOIN "agent_sessions" AS session ON session."id" = task."sessionId" AND session."userId" = task."userId"
          JOIN "agent_turns" AS turn ON turn."id" = task."fillTurnId" AND turn."sessionId" = session."id" AND turn."userId" = session."userId"
          WHERE task."id" = ${applicationTaskId} AND task."userId" = ${userId} AND task."jobId" = ${jobId}
            AND task."sessionId" = ${sessionId} AND task."fillTurnId" = ${fillTurnId} AND task."workerTaskId" = ${workerTaskId}
          FOR UPDATE OF session, turn, task NOWAIT`
        expect(locked).toEqual([{ checkpoint: "submission_request_started" }])
        receiverCommands.write("release-reviewed-multipart-receipt\n")
        await waitLine(submitWorker, "REVIEWED_MULTIPART_RECEIPT_VERIFIED")
      } else {
        expect(["attachment_unavailable", "attachment_mismatch", "headers_unavailable", "length_mismatch", "first_name_mismatch"])
          .toContain(captureStatus)
      }

      try {
        await waitForSubmissionTerminalProof({ taskId: applicationTaskId, userId, jobId, sessionId, fillTurnId, workerTaskId, approvalId, constraintHash })
        await waitForMultipartSubmissionOutcome({ taskId: applicationTaskId, userId, jobId, sessionId, fillTurnId,
          workerTaskId, approvalId, constraintHash }, nativeBound ? "submitted" : "manual")
      } catch (error: unknown) {
        try {
          const diagnostic = await beforeDeadline(() => readMultipartSubmissionTerminalDiagnostic({ taskId: applicationTaskId,
            userId, jobId, sessionId, fillTurnId, workerTaskId, approvalId, captureStatus }), Date.now() + 2_500)
          process.stderr.write(`REVIEWED_MULTIPART_TERMINAL_DIAGNOSTIC ${JSON.stringify(diagnostic)}\n`)
        } catch { process.stderr.write("REVIEWED_MULTIPART_TERMINAL_DIAGNOSTIC unavailable\n") }
        try {
          const diagnostic = await multipartTerminalProofDiagnostic({ userId, jobId, sessionId, applicationTaskId, fillTurnId,
            workerTaskId, approvalId, constraintHash, attachmentCapture, worker: submitWorker })
          console.error("reviewed_multipart_terminal_proof_diagnostic " + JSON.stringify(diagnostic))
        } catch { console.error("reviewed_multipart_terminal_proof_diagnostic_unavailable") }
        throw error
      }
      const [attempt, terminalTask, approvedReceipt] = await Promise.all([
        testDb.submissionAttempt.findUniqueOrThrow({ where: { receiptId: approvalId } }),
        testDb.applicationTask.findUniqueOrThrow({ where: { id: applicationTaskId } }),
        testDb.agentApproval.findUniqueOrThrow({ where: { id: approvalId }, select: { status: true, consumedAt: true, resourceHash: true } }),
      ])
      const { resourceHash, ...decision } = approvedReceipt
      if (resourceHash?.length !== 64 || !/^[a-f0-9]{64}$/.test(resourceHash) || artifactHash !== `sha256:${resourceHash}`) {
        throw new Error("reviewed_multipart_submit_artifact_binding_invalid")
      }
      expect(attempt).toMatchObject({ userId, jobId, receiptId: approvalId, constraintHash, artifactHash: resourceHash })
      expect(decision).toEqual({ status: "consumed", consumedAt: expect.any(Date) })
      if (nativeBound) {
        expect(attempt).toMatchObject({ state: "submitted", responseRef: `application:${applicationTaskId}`, errorCode: null })
        expect(terminalTask).toMatchObject({ status: "submitted", checkpoint: "submission_verified", workerTaskId, fillTurnId })
        const starts = await testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId,
          type: "submission_execution_started", actor: "worker" }, select: { data: true } })
        expect(starts).toEqual([{ data: expect.objectContaining({ applicationTaskId, userId, jobId, sessionId,
          fillTurnId, workerTaskId, approvalId, constraintHash }) }])
      } else {
        expect(attempt).toMatchObject({ state: "failed", errorCode: "browser_manual", responseRef: null })
        expect(terminalTask).toMatchObject({ status: "waiting_for_user", checkpoint: "user_takeover", workerTaskId, fillTurnId })
        expect(submitWorker.lines).not.toContain("REVIEWED_MULTIPART_START_ACKNOWLEDGED")
        expect(submitWorker.lines).not.toContain("REVIEWED_MULTIPART_RECEIPT_VERIFIED")
      }
      const { isReplayableSubmitState } = await import("@/lib/apply-queue-client")
      const replay = await approve()
      expect(replay.status).toBe(isReplayableSubmitState(terminalTask.status, terminalTask.checkpoint) ? 200 : 409)
      if (replay.status === 200) expect(await jsonResponse(replay)).toMatchObject({ queued: true, taskId: workerTaskId, duplicate: true })
      expect(await testDb.agentOutbox.count({ where: { topic: "application.submit.dispatch", aggregateId: sessionId } })).toBe(1)
      const delivered = nativeBound ? 1 : 0
      expect(await requestFixtureStats()).toMatchObject({ reviewedSubmitCount: 0, blocked: [], reviewedReceiverRequestCount: delivered,
        reviewedReceiverAcceptedCount: delivered, reviewedReceiverReceiptCount: delivered })
    } finally {
      if (!exited(submitWorker)) submitWorkerCommands.write("release-reviewed-multipart-final\n")
      if (holdTimeoutDiagnostics) {
        try {
          const [approvalAck, holdTimeout] = await holdTimeoutDiagnostics
          console.error("reviewed_multipart_wake_diagnostic " + JSON.stringify({ approvalAck, holdTimeout }))
        } catch { /* The original fixture timeout owns the test outcome. */ }
      }
    }
    try { expect((await reviewedTurnTerminal(userId, sessionId, fillTurnId)).status).toBe("completed") }
    catch (error) {
      const terminalWait = reviewedTurnWaitFailure(error)
      const checkpoint = await reviewedWakeupCheckpoint(userId, sessionId, fillTurnId, "agent-wait:approval:" + approvalId)
        .catch(() => ({ snapshotAvailable: false }))
      const wakeDiagnostic = wakeScope
        ? await captureMultipartWakeDiagnostic(wakeScope, undefined, submitWorker).catch(() => MULTIPART_WAKE_UNAVAILABLE)
        : MULTIPART_WAKE_UNAVAILABLE
      process.stderr.write(`REVIEWED_MULTIPART_TURN_TIMEOUT ${JSON.stringify({ captureStatus, outcome: nativeBound ? "submitted" : "manual",
        checkpoint: safeReviewedWakeupCheckpoint({ ...checkpoint, terminalWait }), wakeDiagnostic })}\n`)
      throw new Error(terminalWait === "timeout" ? "reviewed_multipart_turn_timeout"
        : terminalWait === "worker_exited" ? "reviewed_multipart_turn_worker_exited" : "reviewed_multipart_turn_unavailable")
    }
    process.stdout.write(nativeBound
      ? "REVIEWED_MULTIPART_HOST_DELIVERED_EXACT_ATTACHMENT_AND_RECEIPT\n"
      : "REVIEWED_MULTIPART_HOST_FAIL_CLOSED_ZERO_PRIVATE_REQUESTS\n")
  }, 300_000)

  async function completeReviewedOriginalFill(order: CompletedFillOrder, queue: InstanceType<typeof Queue>, runtimeWorker: Child,
    reportBoundary: (boundary: CompletedFillOriginalBoundary) => void) {
    let diagnosticScope: MultipartWakeScope | undefined
    const rethrowWithDiagnostic = async (error: unknown): Promise<never> => {
      if (diagnosticScope) {
        const diagnostic = await captureMultipartWakeDiagnostic(diagnosticScope, undefined, runtimeWorker)
        try { process.stderr.write(`COMPLETED_FILL_ORIGINAL_DIAGNOSTIC ${JSON.stringify(diagnostic)}\n`) } catch { /* Preserve the original failure. */ }
      }
      throw error
    }
    const fill = await witnessReviewedFill(order, undefined, boundary => reportBoundary(`witness_${boundary}`))
    const { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId, fillerTaskId, fillerAttemptCount } = fill
    reportBoundary("turn_wait")
    const pending = await pollReviewed("completed_fill_fixture_original_wait_missing", () => testDb.agentTurn.findFirst({
      where: { id: fillTurnId, userId, sessionId, status: "waiting_for_approval", leaseOwnerId: null, leaseExpiresAt: null },
      select: { rootTaskId: true, finalResponse: true, leaseVersion: true },
    }), 30_000)
    const rootTaskId = pending.rootTaskId
    if (!rootTaskId || pending.finalResponse !== null) throw new Error("completed_fill_fixture_original_root_missing")
    diagnosticScope = { userId, sessionId, jobId, applicationTaskId, fillTurnId, rootTaskId, approvalId,
      priorLeaseVersion: pending.leaseVersion }
    reportBoundary("filler")
    const before = await pollReviewed("completed_fill_fixture_original_filler_missing", async () => {
      const snapshot = await readReviewedFillHistory({ sessionId, turnId: fillTurnId })
      if (snapshot.fillers[0]?.status !== "completed") return null
      const filler = snapshot.fillers[0]
      if (snapshot.fillers.length !== 1 || !snapshot.steps.length || filler.id !== fillerTaskId || filler.rootTaskId !== rootTaskId
        || filler.parentTaskId !== rootTaskId || filler.taskType !== "application_fill_for_review" || !filler.completedAt
        || filler.attemptCount !== fillerAttemptCount || filler.leaseOwner !== null || filler.leaseExpiresAt !== null
        || filler.interruptRequestedAt !== null || jsonRecord(filler.result)?.status !== "filled_for_user_review") {
        throw new Error("completed_fill_fixture_original_filler_invalid")
      }
      return snapshot
    }, 30_000)
    reportBoundary("browser_baseline")
    const browserBefore = await requestFixtureStats()
    reportBoundary("routes")
    const [autoApply, { GET }, { POST }] = await Promise.all([
      import("@/lib/auto-apply"),
      import("@/app/api/agent/sessions/[id]/approvals/[approvalId]/route"),
      import("@/app/api/agent/sessions/[id]/actions/route"),
    ])
    const token = await signedBearer(userId), prefix = "/api/agent/sessions/" + sessionId
    reportBoundary("approval_receipt")
    const receipt = await GET(apiRequest(prefix + "/approvals/" + approvalId, token, "GET"), {
      params: Promise.resolve({ id: sessionId, approvalId }),
    })
    const nonce = receipt.status === 200 ? jsonString(await jsonResponse(receipt), "receiptNonce") : undefined
    if (!nonce) throw new Error("completed_fill_fixture_approval_receipt_unavailable")

    let release!: (allowed: boolean) => void
    const gate = new Promise<boolean>(resolve => { release = resolve })
    let parkedCalls = 0, status: number | "route_error" | undefined, verified = false
    const originalQueue = autoApply.queueAutonomousApplication
    const spy = vi.spyOn(autoApply, "queueAutonomousApplication").mockImplementation(async input => {
      if (input.applicationTaskId === applicationTaskId && input.userId === userId && input.sessionId === sessionId
        && input.jobId === jobId && input.approvalId === approvalId && !input.replayOnly) {
        parkedCalls += 1
        if (!await gate) throw new Error("completed_fill_fixture_submit_entry_closed")
      }
      return originalQueue(input)
    })
    let approvalRequest: Promise<number | "route_error"> | undefined
    const priorPrivateDispatch = process.env.APPLYMATE_COMPLETED_FILL_PRIVATE_DISPATCH
    process.env.APPLYMATE_COMPLETED_FILL_PRIVATE_DISPATCH = "true"
    try {
      reportBoundary("approval_park")
      approvalRequest = POST(apiRequest(prefix + "/actions", token, "POST", {
        type: "approval_response", approvalId, decision: "approved", receiptNonce: nonce,
      }), { params: Promise.resolve({ id: sessionId }) }).then(
        response => { status = response.status; return status },
        () => { status = "route_error"; return status },
      )
      await pollReviewed("completed_fill_fixture_submit_entry_timeout", async () => {
        if (status !== undefined) throw new Error("completed_fill_fixture_submit_entry_missing")
        return parkedCalls > 0 ? true : null
      }, 30_000)
      reportBoundary("pre_intent_before")
      await assertReviewedPreIntent(fill, browserBefore).catch(rethrowWithDiagnostic)
      reportBoundary("terminal")
      const originalFill = await assertReviewedPreIntentTerminal(fill, rootTaskId, pending.leaseVersion, before, worker?.runtimeObservationLines)
        .catch(rethrowWithDiagnostic)
      reportBoundary("pre_intent_after")
      await assertReviewedPreIntent(fill, browserBefore).catch(rethrowWithDiagnostic)
      reportBoundary("entry_state")
      if (parkedCalls !== 1 || status !== undefined || !await queue.isPaused()) {
        throw new Error("completed_fill_fixture_submit_entry_unverified")
      }
      verified = true
      return { fill, originalFill, token }
    } finally {
      release(verified)
      try {
        const response = approvalRequest && await beforeDeadline(() => approvalRequest!, Date.now() + 20_000)
        if (verified && response !== 200) throw new Error("completed_fill_fixture_submit_approval_unconfirmed")
        if (verified) await assertReviewedSessionRunning(fill)
      } finally {
        if (priorPrivateDispatch === undefined) delete process.env.APPLYMATE_COMPLETED_FILL_PRIVATE_DISPATCH
        else process.env.APPLYMATE_COMPLETED_FILL_PRIVATE_DISPATCH = priorPrivateDispatch
        spy.mockRestore()
      }
    }
  }

  async function publishCompletedFillIntent(
    ordinaryQueue: InstanceType<typeof Queue>, privateQueue: InstanceType<typeof Queue>, fill: ReviewedFillWitness,
  ): Promise<PersistedCompletedFillIntent> {
    const { userId, jobId, sessionId, applicationTaskId, fillTurnId, approvalId } = fill
    const [approval, rows, legacyCount] = await Promise.all([
      testDb.agentApproval.findFirst({ where: { id: approvalId, userId, jobId, sessionId, taskId: applicationTaskId, turnId: fillTurnId,
        type: "submit_application", status: "approved", decidedAt: { not: null }, consumedAt: null }, select: { scopeHash: true, resourceHash: true } }),
      testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: COMPLETED_FILL_DISPATCH_TOPIC }, take: 2 }),
      testDb.agentOutbox.count({ where: { aggregateId: sessionId, topic: "application.submit.dispatch" } }),
    ])
    const row = rows[0], payload = jsonRecord(row?.payload), workerTaskId = jsonString(payload, "workerTaskId")
    const constraintHash = approval?.scopeHash, artifactHash = approval?.resourceHash
    if (rows.length !== 1 || !row || row.topic !== COMPLETED_FILL_DISPATCH_TOPIC || row.lastError !== null
      || (row.publishedAt === null ? row.attemptCount !== 0 : row.attemptCount !== 1)
      || legacyCount !== 0 || !workerTaskId || !constraintHash || !artifactHash) {
      throw new Error("completed_fill_fixture_original_intent_missing")
    }
    const identity = { userId, jobId, sessionId, applicationTaskId, fillTurnId, receiptId: approvalId, constraintHash }
    const submitPayload = payload?.submitPayload
    if (!matchesApplyTaskSubmitPayload(submitPayload, identity) || submitPayload.applyUrl !== reviewedCompletedFillDestination
      || submitPayload.personaId !== "server-side" || submitPayload.resumePath !== ""
      || !await matchesReviewedPreIntentSubmitOutbox(row, identity, workerTaskId, true)) {
      throw new Error("completed_fill_fixture_original_intent_invalid")
    }
    const intent = { ...identity, workerTaskId, submitPayload }
    const keys = await completedFillDispatchKeys({ userId, sessionId, fillTurnId, applicationTaskId,
      jobId, approvalId, constraintHash, workerTaskId, sourceTurnId: fill.sourceTurnId, artifactHash }, 1)
    if (!keys || !await ordinaryQueue.isPaused() || await privateQueue.isPaused() || await privateQueue.getWorkersCount() > 1) {
      throw new Error("completed_fill_fixture_publisher_guard_unavailable")
    }
    await liveCompletedFillJob(privateQueue)
    await pollReviewed("completed_fill_fixture_publish_timeout", async () => {
      const [current, executions, ordinaryJobs, privateJob] = await Promise.all([
        testDb.agentOutbox.findUnique({ where: { id: row.id }, select: {
          topic: true, aggregateId: true, idempotencyKey: true, publishedAt: true, lastError: true, attemptCount: true, payload: true,
        } }),
        testDb.submissionExecution.findMany({ where: { userId, sessionId, fillTurnId, sourceTurnId: fill.sourceTurnId,
          applicationTaskId, jobId, approvalId, workerTaskId, constraintHash, artifactHash, generation: 1 }, take: 2 }),
        ordinaryQueue.getJobs(liveApplyStates, 0, -1),
        liveCompletedFillJob(privateQueue, intent),
      ])
      if (!current || current.topic !== COMPLETED_FILL_DISPATCH_TOPIC || current.aggregateId !== sessionId
        || current.idempotencyKey !== keys.sourceIdempotencyKey || current.lastError !== null
        || !isDeepStrictEqual(current.payload, row.payload)
        || ordinaryJobs.some(job => job.id === workerTaskId || jsonString(job.data, "applicationTaskId") === applicationTaskId)) {
        throw new Error("completed_fill_fixture_delivery_invalid")
      }
      if (!current.publishedAt || current.attemptCount !== 1 || !privateJob) return null
      const execution = executions[0]
      if (executions.length !== 1 || !execution || execution.id !== keys.ledgerId || execution.version !== 1
        || execution.generation !== 1 || execution.state !== "queued" || execution.executionId !== null
        || execution.attemptId !== null || execution.queueLeaseHash !== null) throw new Error("completed_fill_fixture_ledger_invalid")
      const dispatches = await testDb.submissionExecutionOutbox.findMany({ where: { executionId: execution.id, generation: 1 }, take: 2 })
      const dispatch = dispatches[0]
      if (dispatches.length !== 1 || !dispatch || dispatch.id !== keys.outboxId || dispatch.dispatchKey !== keys.dispatchKey
        || dispatch.queueJobId !== workerTaskId || dispatch.state !== "published"
        || privateJob.id !== workerTaskId || !isDeepStrictEqual(privateJob.data, submitPayload)
        || !["waiting", "wait"].includes(await privateJob.getState()) || privateJob.attemptsStarted !== 0
        || privateJob.attemptsMade !== 0 || privateJob.stalledCounter !== 0) throw new Error("completed_fill_fixture_delivery_invalid")
      return true
    }, 30_000)
    return intent
  }

  async function assertCompletedFillExecutionSettlement(
    intent: PersistedCompletedFillIntent, fill: ReviewedFillWitness, state: "stopped" | "granted", ordinaryQueue: InstanceType<typeof Queue>,
  ) {
    const keys = await completedFillDispatchKeys({ userId: intent.userId, sessionId: intent.sessionId, fillTurnId: intent.fillTurnId,
      applicationTaskId: intent.applicationTaskId, jobId: intent.jobId, approvalId: intent.receiptId, constraintHash: intent.constraintHash,
      workerTaskId: intent.workerTaskId, sourceTurnId: fill.sourceTurnId, artifactHash: fill.artifactHash }, 1)
    if (!keys) throw new Error("completed_fill_fixture_terminal_keys_unavailable")
    const [executions, dispatches, attempts, ordinaryJob] = await Promise.all([
      testDb.submissionExecution.findMany({ where: { id: keys.ledgerId, generation: 1, userId: intent.userId, sessionId: intent.sessionId,
        fillTurnId: intent.fillTurnId, sourceTurnId: fill.sourceTurnId, applicationTaskId: intent.applicationTaskId, jobId: intent.jobId,
        approvalId: intent.receiptId, workerTaskId: intent.workerTaskId, constraintHash: intent.constraintHash, artifactHash: fill.artifactHash }, take: 2 }),
      testDb.submissionExecutionOutbox.findMany({ where: { id: keys.outboxId, executionId: keys.ledgerId, generation: 1,
        dispatchKey: keys.dispatchKey, queueJobId: intent.workerTaskId }, take: 2 }),
      testDb.submissionAttempt.findMany({ where: { receiptId: intent.receiptId, userId: intent.userId, jobId: intent.jobId }, take: 2 }),
      ordinaryQueue.getJob(intent.workerTaskId),
    ])
    const execution = executions[0], dispatch = dispatches[0], attempt = attempts[0]
    const leaseWindow = execution?.claimedAt instanceof Date && execution.deadlineAt instanceof Date
      ? execution.deadlineAt.getTime() - execution.claimedAt.getTime() : 0
    if (executions.length !== 1 || !execution || execution.version !== 1 || execution.generation !== 1 || execution.state !== state
      || typeof execution.executionId !== "string" || !execution.executionId.trim() || !/^[a-f0-9]{64}$/.test(execution.queueLeaseHash ?? "")
      || attempts.length !== 1 || !attempt || execution.attemptId !== attempt.id
      || !Number.isSafeInteger(leaseWindow) || leaseWindow <= 0 || leaseWindow > 3_600_000
      || dispatches.length !== 1 || !dispatch || dispatch.state !== "published" || dispatch.id !== keys.outboxId
      || dispatch.executionId !== keys.ledgerId || dispatch.generation !== 1 || dispatch.dispatchKey !== keys.dispatchKey
      || dispatch.queueJobId !== intent.workerTaskId || ordinaryJob) throw new Error("completed_fill_fixture_terminal_ledger_invalid")
  }

  async function witnessCompletedFillStop(order: CompletedFillOrder) {
    reviewedBrowserContained = false
    needsFreshMultipartSite = true
    const ordinaryQueue = applyQueue, queue = completedFillQueue, observer = completedFillObserver
    if (!ordinaryQueue || !queue || !observer || !turnQueue || !subagentQueue) throw new Error("completed_fill_fixture_resources_unavailable")
    const lifetime = new AbortController()
    let selected: Child | undefined, receiver: Child | undefined, joined: Promise<boolean> | undefined
    let privateWasPaused: boolean | undefined, ordinaryWasPaused: boolean | undefined, failure: Error | undefined
    let earlyPreArmWitness: CompletedFillPreArmWitness | undefined
    let stage = "setup"
    const retire = () => joined ??= joinCompletedFillProcess(selected)
    const abort = () => { lifetime.abort(); void retire() }
    try {
      assertCompletedFillIntegrationGuard()
      privateWasPaused = await queue.isPaused()
      ordinaryWasPaused = await ordinaryQueue.isPaused()
      if (privateWasPaused) throw new Error("completed_fill_fixture_private_queue_paused")
      if (ordinaryWasPaused) throw new Error("completed_fill_fixture_ordinary_queue_paused")
      await ordinaryQueue.pause()
      await stopFixture(worker)
      if ((worker && !exited(worker)) || await ordinaryQueue.getWorkersCount() !== 0 || await queue.getWorkersCount() > 1
        || await turnQueue.isPaused() || await subagentQueue.isPaused()) throw new Error("completed_fill_fixture_previous_worker_not_closed")
      await liveCompletedFillJob(queue)
      if (!await joinCompletedFillProcess(site)) throw new Error("completed_fill_fixture_previous_receiver_not_closed")
      site = receiver = spawnFixture("site")
      await waitCompletedFillMarker(receiver, "FIXTURE_READY")
      await writeCompletedFillCommand(receiver, "seal-reviewed-browser-writes")
      await waitCompletedFillMarker(receiver, "REVIEWED_BROWSER_WRITES_SEALED")
      const receiverBaseline = await requestFixtureStats()
      if (!receiverBaseline.reviewedBrowserWritesSealed || receiverBaseline.blocked.length !== 0
        || [receiverBaseline.reviewedReceiverRequestCount, receiverBaseline.reviewedReceiverAcceptedCount,
          receiverBaseline.reviewedReceiverReceiptCount].some(count => count !== 0)) throw new Error("completed_fill_fixture_receiver_baseline_invalid")

      stage = "original_fill"
      worker = selected = spawnFixture("reviewed-completed-fill-worker", order)
      const stagedWorker = selected
      await waitCompletedFillMarker(stagedWorker, "WORKER_READY", 90_000)
      const { fill, originalFill, token } = await completeReviewedOriginalFill(order, ordinaryQueue, stagedWorker,
        boundary => { stage = "original_fill_" + boundary })
      const { userId, jobId, sessionId, applicationTaskId, fillTurnId, approvalId, sourceTurnId } = fill

      stage = "published_delivery"
      const intent = await publishCompletedFillIntent(ordinaryQueue, queue, fill)
      const coordinates = { userId, jobId, sessionId, applicationTaskId, fillTurnId, approvalId, rootTaskId: originalFill.rootTaskId, sourceTurnId }
      await writeCompletedFillCommand(stagedWorker, "arm-completed-fill-stop " + JSON.stringify({ order, coordinates }))
      await waitCompletedFillMarker(stagedWorker, "COMPLETED_FILL_CONTROLLER_READY")
      await writeCompletedFillCommand(receiver, "arm-reviewed-multipart-receiver")
      await waitCompletedFillMarker(receiver, "REVIEWED_MULTIPART_RECEIVER_ARMED")

      stage = "armed"
      if (await queue.isPaused()) throw new Error("completed_fill_fixture_private_queue_paused")
      try {
        await waitCompletedFillMarker(stagedWorker, order === "stop-first" ? stopFirstArmed : grantFirstArmed, 60_000)
      } catch (error) {
        if (error instanceof Error && error.message === completedFillEarlyUncertain) {
          earlyPreArmWitness = { intent, originalFill, workerMarkers: stagedWorker.completedFillMarkers,
            receiverMarkers: receiver.completedFillMarkers }
        }
        throw error
      }
      // The exact job is already active. Pause the publisher's terminal recovery while proving BullMQ completion.
      await queue.pause()
      const active = await liveCompletedFillJob(queue, intent)
      if (!active || await active.getState() !== "active" || active.attemptsStarted !== 1 || active.attemptsMade !== 0) {
        throw new Error("completed_fill_fixture_armed_delivery_unconfirmed")
      }
      const witness = await prepareCompletedFillStopWitness({ assertGuarded: assertCompletedFillIntegrationGuard, observer,
        scope: { userId, sessionId, fillTurnId, jobId, applicationTaskId, workerTaskId: intent.workerTaskId }, ownerToken: token, signal: lifetime.signal })
      const release = (phase: CompletedFillPhase) => async () => {
        await writeCompletedFillCommand(stagedWorker, "release-completed-fill-stop " + phase)
        return true
      }

      stage = "stop_order"
      const web = await (async () => {
        if (order === "stop-first") return witness.run({ order, release: release(stopFirstArmed), abort })
        await release(grantFirstArmed)()
        await waitCompletedFillMarker(stagedWorker, grantFirstAckHeld, 8_000)
        const outcome = await witness.run({ order, release: release(grantFirstAckHeld), abort,
          webApplicationName, workerApplicationName: workerApplicationName(order) })
        await waitCompletedFillMarker(stagedWorker, "REVIEWED_MULTIPART_RECEIPT_OBSERVING")
        await waitCompletedFillMarker(receiver!, "REVIEWED_MULTIPART_RECEIVER_ACCEPTED")
        await writeCompletedFillCommand(receiver!, "release-reviewed-multipart-receipt")
        await waitCompletedFillMarker(receiver!, "REVIEWED_MULTIPART_RECEIPT_RELEASED")
        return outcome
      })()

      stage = "settlement"
      const expectedState = order === "stop-first" ? "stopped" : "submitted"
      await waitCompletedFillMarker(stagedWorker, order === "stop-first" ? completedFillStopped : completedFillSubmitted)
      const settlement = await requireCompletedFillStopSettlement({
        assertGuarded: assertCompletedFillIntegrationGuard, db: testDb, queue, intent, originalFill, order, web,
        privateDispatch: true,
        receiverBaseline, signal: lifetime.signal,
        async readReceiver() {
          const stats = await requestFixtureStats()
          if (!stats.reviewedBrowserWritesSealed || stats.blocked.length !== 0 || stats.submitCount !== receiverBaseline.submitCount
            || stats.reviewedSubmitCount !== receiverBaseline.reviewedSubmitCount
            || stats.deniedBrowserWriteCount !== receiverBaseline.deniedBrowserWriteCount) throw new Error("completed_fill_fixture_receiver_containment_failed")
          return stats
        },
        async readWorker() {
          requireBoundCompletedFillAttachment(stagedWorker.lines)
          return {
            localStartAcknowledgements: stagedWorker.lines.filter(line => line === "REVIEWED_MULTIPART_START_ACKNOWLEDGED").length,
            tokenMatchedReceipts: stagedWorker.lines.filter(line => line === "REVIEWED_MULTIPART_RECEIPT_VERIFIED").length,
          }
        },
      })
      await assertCompletedFillExecutionSettlement(intent, fill, order === "stop-first" ? "stopped" : "granted", ordinaryQueue)
      expect(settlement.state).toBe(expectedState)
    } catch (error) {
      const safe = safeCompletedFillFailureCategory(error)
      failure = new Error("completed_fill_integration_" + stage + "_" + safe)
      const checkpoint = reviewedPreIntentCheckpointEvidence(error)
      if (checkpoint) failure.message += "_checkpoint_" + checkpoint
      if (earlyPreArmWitness) failure.message += "_worker_milestone_" + lastCompletedFillWorkerMilestone(earlyPreArmWitness.workerMarkers)
    } finally {
      lifetime.abort()
      let cleanupFailed = false
      if (privateWasPaused !== undefined) {
        try { await queueOperationBeforeDeadline(queue, () => queue.pause(), Date.now() + 4_000) } catch { cleanupFailed = true }
      }
      const workerClosed = await retire()
      const siteClosed = await joinCompletedFillProcess(receiver)
      cleanupFailed ||= !workerClosed || !siteClosed
      if (!failure && !cleanupFailed && privateWasPaused !== undefined) {
        try {
          await liveCompletedFillJob(queue)
          if (await queue.getWorkersCount() !== 0) throw new Error("completed_fill_fixture_worker_not_closed")
          if (!privateWasPaused) await queueOperationBeforeDeadline(queue, () => queue.resume(), Date.now() + 4_000)
        } catch { cleanupFailed = true }
      }
      if (workerClosed && ordinaryWasPaused === false) {
        try { await queueOperationBeforeDeadline(ordinaryQueue, () => ordinaryQueue.resume(), Date.now() + 4_000) }
        catch { cleanupFailed = true }
      }
      // A failed case leaves dequeue paused for the suite's existing exact owned-artifact cleanup.
      if (cleanupFailed) throw new Error(failure ? failure.message + "_cleanup_unconfirmed" : "completed_fill_integration_cleanup_unconfirmed")
    }
    if (failure && earlyPreArmWitness) {
      const persisted = await readCompletedFillPreArmBoundary(observer, order, earlyPreArmWitness)
      failure.message += "_" + persisted + completedFillPreArmRequestDiagnostic(earlyPreArmWitness.workerMarkers, persisted)
      failure.message += "_route_boundary_" + completedFillRouteDiagnostic(earlyPreArmWitness.workerMarkers, persisted)
    }
    if (failure) throw failure
  }
})

async function requestFixtureStats(): Promise<FixtureStats> {
  if (!site?.stdin) throw new Error("Fixture site is unavailable")
  const previous = site.lines.filter(line => line.startsWith("FIXTURE_STATE ")).length
  site.stdin.write("stats\n")
  const until = Date.now() + 5_000
  while (Date.now() < until) {
    const lines = site.lines.filter(line => line.startsWith("FIXTURE_STATE "))
    if (lines.length > previous) return JSON.parse(lines[lines.length - 1]!.slice("FIXTURE_STATE ".length)) as FixtureStats
    await delay(20)
  }
  throw new Error("Fixture site did not return its request count")
}
