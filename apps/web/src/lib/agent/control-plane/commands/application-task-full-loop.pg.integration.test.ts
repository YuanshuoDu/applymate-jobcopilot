import { createHash, createPublicKey, generateKeyPairSync, randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { createRequire } from "node:module"
import { spawn, type ChildProcess } from "node:child_process"
import { createServer, type Server } from "node:http"
import { connect as connectSocket } from "node:net"
import { access, unlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { isDeepStrictEqual } from "node:util"
import { pathToFileURL } from "node:url"

import { Prisma, PrismaClient } from "@prisma/client"
import { hashApprovalNonce, hashApprovalScope, isApprovalHash } from "@jobcopilot/agent-protocol"
import { APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_TOPIC, applicationFillTerminalOnlyReceiptIdentity,
  bindReviewedApplicationSubmissionMaterial, canonicalJson, hashApplicationSubmissionMaterial, hashReviewedApplicationMaterialProof, isApplicationSubmissionManifest,
  matchesApplyTaskSubmitPayload, parseApplicationFillTerminalOnlyReceiptRow, parseReviewedApplicationFillBrowserStartEvent,
  REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA, type ApplyTaskSubmitIdentity } from "@jobcopilot/shared"
import { REVIEWED_FILL_ACCOUNTING_SIGNATURE_TOPIC, verifyReviewedFillAccountingSignature } from "@jobcopilot/shared/reviewed-fill-accounting-signature"
import { SignJWT } from "jose"
import { NextRequest } from "next/server"
import { afterAll, beforeAll, describe, expect, it, onTestFailed, vi } from "vitest"

import { EXTENSION_TOKEN_AUDIENCE, EXTENSION_TOKEN_ISSUER, getAuthJwtSecret } from "@/lib/auth-secret"
import { protocolScope, type ApprovalScopeInput } from "@/lib/agent/approval/types"
import type { ApplicationPackage, PipelineCtx } from "@/lib/agent/types"

import { createWorkbenchSubmitEnqueueRestartWitness, openWorkbenchSubmitEnqueueRestartSocket, postWorkbenchApprovalExpectingCut,
  WORKBENCH_SUBMIT_RECOVERY_READY, WORKBENCH_SUBMIT_RECOVERY_SCAN, WORKBENCH_SUBMIT_RECOVERY_SCAN_EMPTY } from "./workbench-submit-enqueue-restart.fixture"
import { provisionWorkbenchRestartRoles } from "./workbench-submit-enqueue-restart-role.fixture"
import { sanitizeParkedSettledFillTimeoutEvidence as sanitizeParkedSettledFillBase, type ParkedSettledFillTimeoutEvidence }
  from "./application-task-full-loop.parked-settled-fill.fixture"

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
const reviewedBridgeSecret = `full-loop-reviewed-bridge-${runId}`
const reviewedBridgeSocket = join(tmpdir(), `am-${runId.slice(0, 16)}-rf.sock`)
const workbenchRecoverySocket = join(tmpdir(), `am-${runId.slice(0, 16)}-sr.sock`)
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
const preIntentRestartCandidates = {
  "pre-intent-restart": { userId: `${ids.user}-pre-intent-restart`, resumeId: `${ids.resume}-pre-intent-restart`, email: `z${candidateEmail}` },
  "pre-intent-claim-crash": { userId: `${ids.user}-pre-intent-claim-crash`, resumeId: `${ids.resume}-pre-intent-claim-crash`, email: `c${candidateEmail}` },
} as const
type PreIntentRestartWitness = keyof typeof preIntentRestartCandidates

function reviewedRestartCandidate(witness: string) {
  return witness === "pre-intent-restart" || witness === "pre-intent-claim-crash" ? preIntentRestartCandidates[witness] : undefined
}
const postIntentCandidate = { userId: `${ids.user}-post-intent`, resumeId: `${ids.resume}-post-intent`, email: `q${candidateEmail}` }
const submitRecoveryCandidate = { userId: `${ids.user}-submit-recovery`, resumeId: `${ids.resume}-submit-recovery`, email: `w${candidateEmail}` }
const parkedSettledCandidate = { userId: `${ids.user}-parked-settled`, resumeId: `${ids.resume}-parked-settled`, email: `s${candidateEmail}` }
const activeRecoveryCandidate = { userId: `${ids.user}-active-recovery`, resumeId: `${ids.resume}-active-recovery`, email: `r${candidateEmail}` }
const SAFE_DIAGNOSTIC_ERROR_CODES = new Set([
  "turn_execution_failed",
  "no_progress",
  "reviewed_application_review_denied",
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

const SAFE_WAKE_DIAGNOSTIC_ERROR_CODES = new Set([
  "processing_error", "schema_invalid_payload", "outbox_scope_mismatch", "event_lineage_mismatch",
  "item_lineage_mismatch", "tool_lineage_mismatch", "turn_revision_conflict", "wait_scope_mismatch",
])

function diagnosticWakeErrorCode(value: unknown): string {
  if (value === null || value === undefined) return "none"
  return typeof value === "string" && SAFE_WAKE_DIAGNOSTIC_ERROR_CODES.has(value) ? value : "present"
}

describe("multipart wake error projection", () => {
  it("exposes only the bounded durable wake failure codes", () => {
    expect(diagnosticWakeErrorCode("processing_error")).toBe("processing_error")
    expect(diagnosticWakeErrorCode("wait_scope_mismatch")).toBe("wait_scope_mismatch")
    expect(diagnosticWakeErrorCode(null)).toBe("none")
    expect(diagnosticWakeErrorCode("private transport prose")).toBe("present")
  })
})

type PostIntentHeldWakeState = "pending" | "dispatch_pending" | "published"
type PostIntentTurnEventCounts = Readonly<{ resumed: number; completed: number; failed: number }>
type PostIntentTurnEventBaseline = Readonly<{
  waitSuspended: boolean
  dependencyResumeEvents: number
  turnEvents: PostIntentTurnEventCounts
}>

type PostIntentEventBaselineDiagnostic = Readonly<{
  parkRecognition: "recognized" | "not_recognized" | "missing" | "ambiguous" | "unavailable"
  completedFillerBinding: "exact_completed" | "wrong_state" | "missing" | "ambiguous" | "mismatch" | "unavailable"
  applicationBinding: "exact_form_filled" | "other_state" | "missing" | "mismatch" | "unavailable"
  formBinding: "exact" | "missing" | "multiple" | "mismatch" | "unavailable"
  approvalBinding: "exact_pending" | "other_state" | "missing" | "ambiguous" | "mismatch" | "unavailable"
  waitBinding: "exact" | "missing" | "ambiguous" | "mismatch" | "unavailable"
  waitState: "waiting_unconsumed" | "ready_consumed" | "other" | "missing" | "ambiguous" | "unavailable"
  settlementReceipt: "row_shape_matches" | "missing" | "multiple" | "mismatch" | "unavailable"
  ownerMatches: "yes" | "no" | "unknown"
  attemptMatches: "yes" | "no" | "unknown"
}>
const POST_INTENT_EVENT_BASELINE_DIAGNOSTIC_PREFIX = "REVIEWED_POST_INTENT_EVENT_BASELINE_DIAGNOSTIC "

const POST_INTENT_EVENT_BASELINE_DIAGNOSTIC_VALUES = {
  parkRecognition: new Set(["recognized", "not_recognized", "missing", "ambiguous", "unavailable"]),
  completedFillerBinding: new Set(["exact_completed", "wrong_state", "missing", "ambiguous", "mismatch", "unavailable"]),
  applicationBinding: new Set(["exact_form_filled", "other_state", "missing", "mismatch", "unavailable"]),
  formBinding: new Set(["exact", "missing", "multiple", "mismatch", "unavailable"]),
  approvalBinding: new Set(["exact_pending", "other_state", "missing", "ambiguous", "mismatch", "unavailable"]),
  waitBinding: new Set(["exact", "missing", "ambiguous", "mismatch", "unavailable"]),
  waitState: new Set(["waiting_unconsumed", "ready_consumed", "other", "missing", "ambiguous", "unavailable"]),
  settlementReceipt: new Set(["row_shape_matches", "missing", "multiple", "mismatch", "unavailable"]),
} as const

function projectPostIntentEventBaselineDiagnostic(value: unknown): PostIntentEventBaselineDiagnostic {
  const record = jsonRecord(value)
  const category = <K extends keyof typeof POST_INTENT_EVENT_BASELINE_DIAGNOSTIC_VALUES>(key: K) => {
    const candidate = record?.[key]
    return typeof candidate === "string" && POST_INTENT_EVENT_BASELINE_DIAGNOSTIC_VALUES[key].has(candidate)
      ? candidate as PostIntentEventBaselineDiagnostic[K] : "unavailable" as PostIntentEventBaselineDiagnostic[K]
  }
  const ownerMatches = record?.ownerMatches
  const attemptMatches = record?.attemptMatches
  return {
    parkRecognition: category("parkRecognition"),
    completedFillerBinding: category("completedFillerBinding"),
    applicationBinding: category("applicationBinding"),
    formBinding: category("formBinding"),
    approvalBinding: category("approvalBinding"),
    waitBinding: category("waitBinding"),
    waitState: category("waitState"),
    settlementReceipt: category("settlementReceipt"),
    ownerMatches: ownerMatches === true ? "yes" : ownerMatches === false ? "no" : "unknown",
    attemptMatches: attemptMatches === true ? "yes" : attemptMatches === false ? "no" : "unknown",
  }
}

function matchesPostIntentTurnEventBaseline(
  baseline: PostIntentTurnEventBaseline,
): boolean {
  const { dependencyResumeEvents, turnEvents } = baseline
  // A durable Wait suspension marker does not itself prove a turn.resumed event was emitted.
  return typeof baseline.waitSuspended === "boolean"
    && Number.isInteger(dependencyResumeEvents) && dependencyResumeEvents >= 0 && dependencyResumeEvents <= 1
    && turnEvents.resumed === dependencyResumeEvents && turnEvents.completed === 0 && turnEvents.failed === 0
}

function recognizePostIntentPark(input: Readonly<{
  turnStatus: unknown
  turnRootMatches: boolean
  turnLeaseClear: boolean
  rootShapeMatches: boolean
  rootWaiting: boolean
  rootLeaseClear: boolean
  rootResultExact: boolean
}>): "recognized" | "not_recognized" {
  const acceptedTurnStatus = input.turnStatus === "waiting_for_approval" || input.turnStatus === "queued"
  return acceptedTurnStatus && input.turnRootMatches && input.turnLeaseClear && input.rootShapeMatches
    && input.rootWaiting && input.rootLeaseClear && input.rootResultExact ? "recognized" : "not_recognized"
}

function matchesPostIntentTurnEventCounts(
  state: PostIntentHeldWakeState,
  baseline: PostIntentTurnEventBaseline,
  current: PostIntentTurnEventCounts,
): boolean {
  if (!matchesPostIntentTurnEventBaseline(baseline)) return false
  const expectedResumed = baseline.turnEvents.resumed + (state === "pending" ? 0 : 1)
  return current.resumed === expectedResumed
    && current.completed === baseline.turnEvents.completed && current.failed === baseline.turnEvents.failed
}

describe("post-intent held Turn event counts", () => {
  const empty = { resumed: 0, completed: 0, failed: 0 }
  const baseline = (waitSuspended: boolean, dependencyResumeEvents: number, turnEvents: PostIntentTurnEventCounts) => ({
    waitSuspended, dependencyResumeEvents, turnEvents,
  })

  it("keeps Wait suspension separate from exact dependency and approval resume events", () => {
    const dependencyResumed = { ...empty, resumed: 1 }
    const suspendedWithoutResume = baseline(true, 0, empty)
    const suspendedAfterResume = baseline(true, 1, dependencyResumed)
    expect(matchesPostIntentTurnEventBaseline(suspendedWithoutResume)).toBe(true)
    expect(matchesPostIntentTurnEventBaseline(suspendedAfterResume)).toBe(true)
    expect(matchesPostIntentTurnEventBaseline(baseline(false, 0, dependencyResumed))).toBe(false)
    expect(matchesPostIntentTurnEventBaseline(baseline(true, 1, empty))).toBe(false)
    expect(matchesPostIntentTurnEventBaseline(baseline(true, 2, { ...empty, resumed: 2 }))).toBe(false)
    expect(matchesPostIntentTurnEventBaseline(baseline(false, 0, { ...empty, completed: 1 }))).toBe(false)
    expect(matchesPostIntentTurnEventBaseline(baseline(false, 0, { ...empty, failed: 1 }))).toBe(false)
    expect(matchesPostIntentTurnEventBaseline(baseline(true, 1, { ...empty, resumed: 2 }))).toBe(false)
    expect(matchesPostIntentTurnEventCounts("pending", baseline(false, 0, empty), empty)).toBe(true)
    expect(matchesPostIntentTurnEventCounts("pending", suspendedAfterResume, dependencyResumed)).toBe(true)
    expect(matchesPostIntentTurnEventCounts("pending", suspendedAfterResume,
      { ...dependencyResumed, resumed: 2 })).toBe(false)
    expect(matchesPostIntentTurnEventCounts("dispatch_pending", suspendedAfterResume,
      { ...dependencyResumed, resumed: 2 })).toBe(true)
    expect(matchesPostIntentTurnEventCounts("published", suspendedAfterResume,
      { ...dependencyResumed, resumed: 2 })).toBe(true)
    expect(matchesPostIntentTurnEventCounts("published", baseline(false, 0, empty), { ...empty, resumed: 1 })).toBe(true)
    expect(matchesPostIntentTurnEventCounts("published", baseline(false, 0, empty), { ...empty, resumed: 2 })).toBe(false)
    expect(matchesPostIntentTurnEventCounts("published", baseline(false, 0, empty),
      { ...empty, resumed: 1, completed: 1 })).toBe(false)
    expect(matchesPostIntentTurnEventCounts("published", baseline(false, 0, empty),
      { ...empty, resumed: 1, failed: 1 })).toBe(false)
    expect(matchesPostIntentTurnEventCounts("published", suspendedAfterResume,
      { ...dependencyResumed, resumed: 1 })).toBe(false)
  })
})

describe("post-intent parked-state recognition", () => {
  const exact = {
    turnStatus: "waiting_for_approval", turnRootMatches: true, turnLeaseClear: true,
    rootShapeMatches: true, rootWaiting: true, rootLeaseClear: true, rootResultExact: true,
  }

  it("recognizes both snapshot-accepted Turn states while retaining the other fences", () => {
    expect(recognizePostIntentPark(exact)).toBe("recognized")
    expect(recognizePostIntentPark({ ...exact, turnStatus: "queued" })).toBe("recognized")
    expect(recognizePostIntentPark({ ...exact, turnStatus: "running" })).toBe("not_recognized")
    expect(recognizePostIntentPark({ ...exact, rootShapeMatches: false })).toBe("not_recognized")
    expect(recognizePostIntentPark({ ...exact, rootResultExact: false })).toBe("not_recognized")
  })
})

describe("post-intent baseline diagnostic projection", () => {
  it("keeps only fixed categories and booleans", () => {
    const projected = projectPostIntentEventBaselineDiagnostic({
      parkRecognition: "recognized", completedFillerBinding: "exact_completed", applicationBinding: "exact_form_filled",
      formBinding: "exact", approvalBinding: "exact_pending", waitBinding: "exact", waitState: "waiting_unconsumed",
      settlementReceipt: "row_shape_matches", ownerMatches: true, attemptMatches: false,
      userId: "private-user", waitId: "private-wait", payload: { prose: "private material" },
    })
    expect(projected).toEqual({
      parkRecognition: "recognized", completedFillerBinding: "exact_completed", applicationBinding: "exact_form_filled",
      formBinding: "exact", approvalBinding: "exact_pending", waitBinding: "exact", waitState: "waiting_unconsumed",
      settlementReceipt: "row_shape_matches", ownerMatches: "yes", attemptMatches: "no",
    })
    expect(JSON.stringify(projected)).not.toContain("private-")
    expect(JSON.stringify(projectPostIntentEventBaselineDiagnostic({ parkRecognition: "private detail", ownerMatches: "yes" })))
      .not.toContain("private detail")
  })
})

const SAFE_SUBMISSION_ERROR_CODES = new Set([
  "browser_412", "browser_failed", "browser_manual", "idempotency_conflict", "idempotency_replay", "invalid_input",
  "invalid_state", "not_found", "provider_error", "provider_invalid_response", "reviewed_submission_adapter_unavailable",
  "reviewed_submission_invalid", "stale_artifact", "submission_attempt_fenced", "submission_failed", "submission_guard_denied",
  "submission_in_flight", "submission_scope_mismatch", "target_not_found",
])

function diagnosticSubmissionErrorCode(value: unknown): string {
  if (value === null || value === undefined) return "none"
  if (typeof value !== "string") return "present"
  if (SAFE_SUBMISSION_ERROR_CODES.has(value)) return value
  if (/^approval_[a-z0-9_]+$/.test(value)) return "approval_error"
  if (/^[a-z0-9_-]+_(?:\d{3}|error)$/.test(value)) return "provider_response_error"
  return "present"
}

function diagnosticSubmissionUncertaintyCause(value: unknown): string {
  if (value === null || value === undefined) return "none"
  if (typeof value !== "string") return "present"
  const marker = " Original error: "
  const separator = value.indexOf(marker)
  return separator < 0 ? "generic_uncertainty" : diagnosticSubmissionErrorCode(value.slice(separator + marker.length))
}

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

type Child = ChildProcess & {
  readonly lines: string[]
  readonly errors: string[]
  readonly runtimeObservationLines: string[]
}

function captureMultipartRuntimeObservationLine(target: string[], line: string): void {
  if (target.length < MULTIPART_RUNTIME_OBSERVATION_LIMIT
    && line.startsWith(MULTIPART_RUNTIME_OBSERVATION_PREFIX)) target.push(line)
}
type FixtureStats = {
  submitCount: number
  reviewedGetCount: number
  reviewedMaterialExactCount: number
  reviewedSubmitCount: number
  reviewedSuccessGetCount: number
  reviewedSuccessSubmitCount: number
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
const socketPath = join(tmpdir(), `applymate-${runId}.sock`)
const tlsPaths = ["AGENT_TEST_TLS_CERT_PATH", "AGENT_TEST_TLS_KEY_PATH", "AGENT_TEST_TLS_CA_PATH"] as const
const testDb = new PrismaClient({ datasources: { db: { url: databaseUrl ?? DATABASE_URL } } })
const workerRequire = createRequire(new URL("../../../../../../worker/package.json", import.meta.url))
const { Queue } = workerRequire("bullmq") as { Queue: new (name: string, options: { connection: { host: string; port: number; db: number } }) => {
  getJobs(states: readonly string[], start: number, end: number): Promise<Array<{ id?: string; data: unknown; attemptsMade: number; attemptsStarted: number; stalledCounter: number; getState(): Promise<string>; remove(): Promise<void> }>>
  getJobCounts(...states: string[]): Promise<Record<string, number>>
  getJob(id: string): Promise<{ id?: string; name: string; data: unknown; failedReason?: unknown; attemptsMade: number; attemptsStarted: number; stalledCounter: number; getState(): Promise<string>; remove(): Promise<void> } | undefined>
  add(name: string, data: unknown, options: { jobId: string }): Promise<{ id?: string; getState(): Promise<string> }>
  pause(): Promise<void>
  resume(): Promise<void>
  isPaused(): Promise<boolean>
  getWorkersCount(): Promise<number>
  close(): Promise<void>
  disconnect(): Promise<void>
} }
let site: Child | undefined
let siteReady = false
let worker: Child | undefined
let activeRecoveryWorker: Child | undefined
let applyQueue: InstanceType<typeof Queue> | undefined
let turnQueue: InstanceType<typeof Queue> | undefined
let subagentQueue: InstanceType<typeof Queue> | undefined
let createdUsers: string[] = []
let dbConnected = false
let priorApplicationFillTaskGraph: string | undefined
let priorWorkerSecret: string | undefined
let reviewedBridge: Server | undefined
let reviewedRouteDb: PrismaClient | undefined
const reviewedScopes: Array<{ userId: string; sessionId: string; jobId: string }> = []
const reviewedBridgeAttempts: Array<{ outboxId: string; status: string | null; lost: boolean; unavailable?: boolean }> = []
let reviewedBridgeUnavailable = false
let reviewedTargetOutboxId: string | null = null
let reviewedTargetScope: { userId: string; sessionId: string; predecessorTurnId: string; applicationTaskId: string; approvalId: string } | null = null
let reviewedQueuePaused = false
let holdReviewedRetry = false

const GATE_PENDING_QUEUE_STATES = ["waiting", "active", "delayed", "paused", "waiting-children", "prioritized"] as const
type GatePendingQueueState = typeof GATE_PENDING_QUEUE_STATES[number]
type GateQueueStatePresence = Record<GatePendingQueueState, boolean>
type GateQueueReadback = {
  initiallyNonempty: boolean
  readback: "skipped" | "same_count" | "changed" | "unavailable"
  states: GateQueueStatePresence | null
}
type GateTurnJobIdentityReadback = {
  identity: "match" | "mismatch" | "missing" | "unavailable"
  state: GatePendingQueueState | "completed" | "failed" | "unknown"
  lock: "unknown"
}
type GatePredecessorQueueDiagnostic = {
  phase: "runnable_queue_contents"
  apply: GateQueueReadback
  turn: GateQueueReadback
  subagent: GateQueueReadback
  multipartTurnJob: GateTurnJobIdentityReadback
}

async function gateQueueReadback(queue: InstanceType<typeof Queue>, initialPendingCount: number): Promise<GateQueueReadback> {
  if (initialPendingCount === 0) return { initiallyNonempty: false, readback: "skipped", states: null }
  try {
    const counts = await queue.getJobCounts(...GATE_PENDING_QUEUE_STATES)
    const values = GATE_PENDING_QUEUE_STATES.map(state => counts[state])
    if (values.some(value => !Number.isSafeInteger(value) || value < 0)) {
      return { initiallyNonempty: true, readback: "unavailable", states: null }
    }
    const states: GateQueueStatePresence = {
      waiting: counts.waiting > 0,
      active: counts.active > 0,
      delayed: counts.delayed > 0,
      paused: counts.paused > 0,
      "waiting-children": counts["waiting-children"] > 0,
      prioritized: counts.prioritized > 0,
    }
    const currentPendingCount = values.reduce((total, count) => total + count, 0)
    if (!Number.isSafeInteger(currentPendingCount)) return { initiallyNonempty: true, readback: "unavailable", states: null }
    return { initiallyNonempty: true, readback: currentPendingCount === initialPendingCount ? "same_count" : "changed", states }
  } catch {
    return { initiallyNonempty: true, readback: "unavailable", states: null }
  }
}

function gateTurnJobId(turnId: string, generation: number): string {
  if (!Number.isSafeInteger(generation) || generation < 0) throw new RangeError("Turn dispatch generation must be a non-negative integer")
  const safeJobPart = Buffer.from(turnId, "utf8").toString("base64url")
  return `agent-turn-${safeJobPart}-${generation}`
}

async function gateTurnJobIdentityReadback(
  queue: InstanceType<typeof Queue>, identity: Readonly<{ sessionId: string; turnId: string; ownerId: string; generation: number }> | null,
): Promise<GateTurnJobIdentityReadback> {
  const unavailable: GateTurnJobIdentityReadback = { identity: "unavailable", state: "unknown", lock: "unknown" }
  if (!identity || !Number.isSafeInteger(identity.generation) || identity.generation < 0) return unavailable
  try {
    return await beforeDeadline<GateTurnJobIdentityReadback>(async () => {
      const expectedJobId = gateTurnJobId(identity.turnId, identity.generation)
      const job = await queue.getJob(expectedJobId)
      if (!job) return { identity: "missing", state: "unknown", lock: "unknown" }
      const observedState = await job.getState()
      const states = new Set<string>([...GATE_PENDING_QUEUE_STATES, "completed", "failed"])
      const state = states.has(observedState) ? observedState as GatePendingQueueState | "completed" | "failed" : "unknown"
      return {
        identity: job.id === expectedJobId && isDeepStrictEqual(job.data, {
          sessionId: identity.sessionId, turnId: identity.turnId, ownerId: identity.ownerId,
        }) ? "match" : "mismatch",
        state,
        // Queue.getJob/getState do not expose a supported read-only lock projection. Keep lock evidence unknown.
        lock: "unknown",
      }
    }, Date.now() + 1_000)
  } catch {
    return unavailable
  }
}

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

const PARKED_SETTLED_WORKER_MARKERS = new Set([
  "PARKED_SETTLED_FILL_READY", "PARKED_SETTLED_APPLY_ARMED", "REVIEWED_MULTIPART_CAPTURE bound",
  "REVIEWED_MULTIPART_START_ACKNOWLEDGED", "REVIEWED_MULTIPART_RECEIPT_OBSERVING", "REVIEWED_MULTIPART_RECEIPT_VERIFIED",
])
const PARKED_SETTLED_RESUME_STAGE_PREFIX = "PARKED_SETTLED_RESUME_STAGE "
const PARKED_SETTLED_RESUME_STAGES = new Set(["nomination", "receipt_read", "scope", "receipt_state", "approval_wait",
  "accounting", "dependency", "claim", "terminal_proof", "terminal_write", "ack", "commit"])
const PARKED_SETTLED_RESUME_DISPOSITIONS = new Set(["entered", "advanced", "unavailable", "replay", "exception"])
const PARKED_SETTLED_RESUME_STAGE_LIMIT = PARKED_SETTLED_RESUME_STAGES.size * PARKED_SETTLED_RESUME_DISPOSITIONS.size
function parseParkedSettledResumeStage(line: unknown): { stage: string; disposition: string } | null {
  if (typeof line !== "string" || !line.startsWith(PARKED_SETTLED_RESUME_STAGE_PREFIX)) return null
  const parts = line.slice(PARKED_SETTLED_RESUME_STAGE_PREFIX.length).split(" ")
  if (parts.length !== 2 || !PARKED_SETTLED_RESUME_STAGES.has(parts[0]!) || !PARKED_SETTLED_RESUME_DISPOSITIONS.has(parts[1]!)) return null
  return { stage: parts[0]!, disposition: parts[1]! }
}
function projectParkedSettledResumeStages(lines: readonly string[] | undefined) {
  const markers = (lines ?? []).filter(line => line.startsWith(PARKED_SETTLED_RESUME_STAGE_PREFIX))
  if (!markers.length) return { state: "not_observed", stages: [] }
  if (markers.length > PARKED_SETTLED_RESUME_STAGE_LIMIT || new Set(markers).size !== markers.length) return { state: "ambiguous", stages: [] }
  const stages = markers.map(parseParkedSettledResumeStage)
  return stages.some(stage => stage === null) ? { state: "invalid", stages: [] } : { state: "exact", stages }
}
const PARKED_SETTLED_TRANSPORT_SELECTION_PREFIX = "REVIEWED_MULTIPART_TRANSPORT_SELECTION "
const PARKED_SETTLED_TRANSPORT_SELECTIONS = new Set(["selected", "gate_not_holding", "scope_mismatch", "destination_mismatch"])
const PARKED_SETTLED_TRANSPORT_READY = "REVIEWED_MULTIPART_TRANSPORT_READY"
const PARKED_SETTLED_CAPTURE_PREFIX = "REVIEWED_MULTIPART_CAPTURE "
const PARKED_SETTLED_CAPTURE_STATES = new Set(["bound", "attachment_unavailable", "headers_unavailable", "attachment_mismatch",
  "first_name_mismatch", "length_mismatch"])
const PARKED_SETTLED_CAPTURE_DETAIL_PREFIX = "REVIEWED_MULTIPART_CAPTURE_DETAIL "
const PARKED_SETTLED_CAPTURE_DETAIL_STATES = new Set(["wire_body_missing", "wire_body_empty", "wire_body_oversized",
  "multipart_structure_rejected", "attachment_part_missing", "attachment_part_ambiguous", "attachment_part_invalid",
  "attachment_binding_mismatch", "first_name_mismatch", "request_headers_rejected", "declared_length_mismatch",
  "capture_exception", "bound"])
const PARKED_SETTLED_RELEASE_PREFIX = "REVIEWED_MULTIPART_RELEASE "
const PARKED_SETTLED_RELEASE_STATES = new Set(["already_used", "signal_aborted", "request_not_observed", "request_mismatch",
  "capture_rejected", "signal_aborted_after_capture", "start_uncertain", "start_acknowledged"])
const PARKED_SETTLED_APPLY_PHASE_PREFIX = "PARKED_SETTLED_APPLY_PHASE "
const PARKED_SETTLED_APPLY_WEB_PHASES = new Set(["queue_preflight", "receiver_arm_command", "receiver_arm_wait",
  "worker_start_command", "worker_armed_wait", "post_arm_queue_preflight", "worker_count_check", "complete"])
const PARKED_SETTLED_APPLY_WORKER_PHASES = new Set(["worker_start_command", "worker_exact_intent", "worker_queue_preflight",
  "worker_guarded_setup", "worker_registration", "worker_last_readiness", "worker_armed_marker", "worker_role_validation",
  "worker_runtime_modules", "worker_queue_setup", "worker_apply_worker_close", "worker_apply_results_pool",
  "worker_queue_idle_check", "worker_queue_pause_check", "worker_queue_worker_count_check", "worker_queue_runnable_check",
  "worker_queue_target_fresh_check", "worker_private_runtime_prepare", "worker_wake_observer",
  "worker_resume_observer", "worker_private_runtime_start", "worker_ready_marker"])
const PARKED_SETTLED_SHUTDOWN_STAGE_PREFIX = "PARKED_SETTLED_SHUTDOWN_STAGE "
const PARKED_SETTLED_SHUTDOWN_STAGES = new Set(["shutdown_command", "apply_worker_close", "apply_run", "private_runtime_close",
  "cleanup_apply_worker_close", "cleanup_apply_run", "queue_worker_close", "queue_close", "browser_slots_close",
  "apply_results_pool_close", "worker_pool_close", "nomination_pool_close", "redis_close"])
const PARKED_SETTLED_SHUTDOWN_DISPOSITIONS = new Set(["started", "completed", "failed"])
const PARKED_SETTLED_SHUTDOWN_STAGE_INVALID = `${PARKED_SETTLED_SHUTDOWN_STAGE_PREFIX}invalid`
const PARKED_SETTLED_SHUTDOWN_STAGE_LIMIT = PARKED_SETTLED_SHUTDOWN_STAGES.size * PARKED_SETTLED_SHUTDOWN_DISPOSITIONS.size
const PARKED_SETTLED_SHUTDOWN_RESOURCES_PREFIX = "PARKED_SETTLED_SHUTDOWN_RESOURCES "
const PARKED_SETTLED_SHUTDOWN_RESOURCES_INVALID = `${PARKED_SETTLED_SHUTDOWN_RESOURCES_PREFIX}invalid`
const PARKED_SETTLED_STREAM_STATES = new Set(["ended", "destroyed", "open", "unavailable"])
const PARKED_SETTLED_RESOURCES_PREFIX = "PARKED_SETTLED_RESOURCES "
const PARKED_SETTLED_RESOURCES_INVALID = `${PARKED_SETTLED_RESOURCES_PREFIX}invalid`
type ParkedSettledResources = Readonly<{ pipe: number; tcp: number; timer: number; immediate: number; process: number; other: number;
  stdin: "ended" | "destroyed" | "open" | "unavailable" }>
type ParkedSettledStreamState = ParkedSettledResources["stdin"]
function parseParkedSettledResources(line: unknown): ParkedSettledResources | null {
  if (typeof line !== "string" || !line.startsWith(PARKED_SETTLED_RESOURCES_PREFIX) || line.length > 256) return null
  const raw = line.slice(PARKED_SETTLED_RESOURCES_PREFIX.length)
  let value: unknown
  try { value = JSON.parse(raw) } catch { return null }
  const row = jsonRecord(value), keys = ["pipe", "tcp", "timer", "immediate", "process", "other", "stdin"]
  const named = [...raw.matchAll(/"([^"\\]*)"\s*:/g)].map(match => match[1])
  if (!row || Object.keys(row).sort().join(",") !== [...keys].sort().join(",") || named.length !== keys.length
    || new Set(named).size !== keys.length || named.some(name => !keys.includes(name!))
    || !keys.slice(0, -1).every(key => row[key] === 0 || row[key] === 1 || row[key] === 2)
    || typeof row.stdin !== "string" || !["ended", "destroyed", "open", "unavailable"].includes(row.stdin)) return null
  return { pipe: row.pipe as number, tcp: row.tcp as number, timer: row.timer as number, immediate: row.immediate as number,
    process: row.process as number, other: row.other as number, stdin: row.stdin as ParkedSettledResources["stdin"] }
}
function projectParkedSettledResources(lines: readonly string[] | undefined): { state: "absent" | "invalid" | "ambiguous" | "exact"; resources?: ParkedSettledResources } {
  const markers = (lines ?? []).filter(line => line.startsWith(PARKED_SETTLED_RESOURCES_PREFIX))
  if (!markers.length) return { state: "absent" }
  if (markers.length !== 1) return { state: "ambiguous" }
  const resources = parseParkedSettledResources(markers[0])
  return resources ? { state: "exact", resources } : { state: "invalid" }
}
const PARKED_SETTLED_SAMPLE_PREFIX = "PARKED_SETTLED_RESOURCE_SAMPLE "
const PARKED_SETTLED_SAMPLE_INVALID = `${PARKED_SETTLED_SAMPLE_PREFIX}invalid`
type ParkedSettledSample = Readonly<{ stage: "early" | "near_deadline" | "last_chance"; resources: ParkedSettledResources }>
function parseParkedSettledSample(line: unknown): ParkedSettledSample | null {
  if (typeof line !== "string" || !line.startsWith(PARKED_SETTLED_SAMPLE_PREFIX) || line.length > 300) return null
  const raw = line.slice(PARKED_SETTLED_SAMPLE_PREFIX.length), split = raw.indexOf(" ")
  const stage = raw.slice(0, split)
  if (stage !== "early" && stage !== "near_deadline" && stage !== "last_chance") return null
  const resources = parseParkedSettledResources(PARKED_SETTLED_RESOURCES_PREFIX + raw.slice(split + 1))
  return resources ? { stage, resources } : null
}
function projectParkedSettledSamples(lines: readonly string[] | undefined): { state: "absent" | "invalid" | "ambiguous" | "exact"; samples?: ParkedSettledSample[] } {
  const markers = (lines ?? []).filter(line => line.startsWith(PARKED_SETTLED_SAMPLE_PREFIX))
  if (!markers.length) return { state: "absent" }
  if (markers.length > 3) return { state: "ambiguous" }
  const parsed = markers.map(parseParkedSettledSample)
  if (parsed.some(sample => sample === null)) return { state: "invalid" }
  const samples = parsed as ParkedSettledSample[]
  return new Set(samples.map(sample => sample.stage)).size === samples.length
    ? { state: "exact", samples } : { state: "ambiguous" }
}
type ParkedSettledShutdownStage = Readonly<{ stage: string; disposition: string }>
type ParkedSettledShutdownTraceProjection = Readonly<{
  state: "not_observed" | "exact" | "invalid" | "ambiguous"
  stages: readonly ParkedSettledShutdownStage[]
}>
type ParkedSettledShutdownProjection = Readonly<{
  state: "not_observed" | "exact" | "invalid" | "ambiguous"
  stage: string
  disposition: string
}>
function parseParkedSettledShutdownStage(line: unknown): ParkedSettledShutdownStage | null {
  if (typeof line !== "string" || !line.startsWith(PARKED_SETTLED_SHUTDOWN_STAGE_PREFIX)) return null
  const parts = line.slice(PARKED_SETTLED_SHUTDOWN_STAGE_PREFIX.length).split(" ")
  if (parts.length !== 2 || !PARKED_SETTLED_SHUTDOWN_STAGES.has(parts[0]!)
    || !PARKED_SETTLED_SHUTDOWN_DISPOSITIONS.has(parts[1]!)) return null
  return { stage: parts[0]!, disposition: parts[1]! }
}
function projectParkedSettledShutdownStage(lines: readonly string[] | undefined): ParkedSettledShutdownProjection {
  const markers = (lines ?? []).filter(line => line.startsWith(PARKED_SETTLED_SHUTDOWN_STAGE_PREFIX))
  if (!markers.length) return { state: "not_observed", stage: "unclassified", disposition: "unclassified" }
  if (markers.length > PARKED_SETTLED_SHUTDOWN_STAGE_LIMIT) return { state: "ambiguous", stage: "unclassified", disposition: "unclassified" }
  const parsed = markers.map(parseParkedSettledShutdownStage)
  if (parsed.some(stage => stage === null)) return { state: "invalid", stage: "unclassified", disposition: "unclassified" }
  const last = parsed[parsed.length - 1]!
  return { state: "exact", stage: last!.stage, disposition: last!.disposition }
}
function projectParkedSettledShutdownTrace(lines: readonly string[] | undefined): ParkedSettledShutdownTraceProjection {
  const markers = (lines ?? []).filter(line => line.startsWith(PARKED_SETTLED_SHUTDOWN_STAGE_PREFIX))
  if (!markers.length) return { state: "not_observed", stages: [] }
  if (markers.length > PARKED_SETTLED_SHUTDOWN_STAGE_LIMIT || new Set(markers).size !== markers.length) {
    return { state: "ambiguous", stages: [] }
  }
  const stages = markers.map(parseParkedSettledShutdownStage)
  if (stages.some(stage => stage === null)) return { state: "invalid", stages: [] }
  return { state: "exact", stages: stages.filter((stage): stage is ParkedSettledShutdownStage => stage !== null) }
}
type ParkedSettledShutdownResourceSample = Readonly<{
  stage: string
  resources: Readonly<ParkedSettledResources & { stdout: ParkedSettledStreamState; stderr: ParkedSettledStreamState }>
}>
type ParkedSettledShutdownResourcesProjection = Readonly<{
  state: "not_observed" | "exact" | "invalid" | "ambiguous"
  samples: readonly ParkedSettledShutdownResourceSample[]
}>
function parseParkedSettledShutdownResources(line: unknown): ParkedSettledShutdownResourceSample | null {
  if (typeof line !== "string" || !line.startsWith(PARKED_SETTLED_SHUTDOWN_RESOURCES_PREFIX) || line.length > 384) return null
  const raw = line.slice(PARKED_SETTLED_SHUTDOWN_RESOURCES_PREFIX.length), split = raw.indexOf(" ")
  const stage = raw.slice(0, split), encoded = raw.slice(split + 1)
  if (split < 1 || !PARKED_SETTLED_SHUTDOWN_STAGES.has(stage) || !encoded) return null
  let value: unknown
  try { value = JSON.parse(encoded) } catch { return null }
  const row = jsonRecord(value)
  const keys = ["pipe", "tcp", "timer", "immediate", "process", "other", "stdin", "stdout", "stderr"]
  const named = [...encoded.matchAll(/"([^"\\]*)"\s*:/g)].map(match => match[1])
  if (!row || Object.keys(row).sort().join(",") !== [...keys].sort().join(",") || named.length !== keys.length
    || new Set(named).size !== keys.length || named.some(name => !keys.includes(name!))
    || typeof row.stdout !== "string" || !PARKED_SETTLED_STREAM_STATES.has(row.stdout)
    || typeof row.stderr !== "string" || !PARKED_SETTLED_STREAM_STATES.has(row.stderr)) return null
  const resources = parseParkedSettledResources(PARKED_SETTLED_RESOURCES_PREFIX + JSON.stringify({
    pipe: row.pipe, tcp: row.tcp, timer: row.timer, immediate: row.immediate, process: row.process, other: row.other, stdin: row.stdin,
  }))
  return resources ? { stage, resources: { ...resources, stdout: row.stdout as ParkedSettledStreamState,
    stderr: row.stderr as ParkedSettledStreamState } } : null
}
function projectParkedSettledShutdownResources(lines: readonly string[] | undefined): ParkedSettledShutdownResourcesProjection {
  const markers = (lines ?? []).filter(line => line.startsWith(PARKED_SETTLED_SHUTDOWN_RESOURCES_PREFIX))
  if (!markers.length) return { state: "not_observed", samples: [] }
  if (markers.length > PARKED_SETTLED_SHUTDOWN_STAGES.size) return { state: "ambiguous", samples: [] }
  const samples = markers.map(parseParkedSettledShutdownResources)
  if (samples.some(sample => sample === null)) return { state: "invalid", samples: [] }
  const exact = samples.filter((sample): sample is ParkedSettledShutdownResourceSample => sample !== null)
  return new Set(exact.map(sample => sample.stage)).size === exact.length
    ? { state: "exact", samples: exact } : { state: "ambiguous", samples: [] }
}
const PARKED_SETTLED_TIMEOUT_ORIGINS_PREFIX = "PARKED_SETTLED_TIMEOUT_ORIGINS "
const PARKED_SETTLED_TIMEOUT_ORIGIN_LABELS = ["settled_publisher", "submit_publisher", "wake_consumer", "bullmq", "ioredis",
  "postgres", "reviewed_transport", "parked_fixture", "worker_runtime", "node_runtime", "other"] as const
const PARKED_SETTLED_TIMEOUT_ORIGIN_SET = new Set<string>(PARKED_SETTLED_TIMEOUT_ORIGIN_LABELS)
const PARKED_SETTLED_TIMEOUT_SAMPLE_STAGES = new Set(["early", "near_deadline", "last_chance"])
const PARKED_SETTLED_TIMEOUT_ORIGIN_STAGE_SET = new Set([...PARKED_SETTLED_SHUTDOWN_STAGES, ...PARKED_SETTLED_TIMEOUT_SAMPLE_STAGES])
const PARKED_SETTLED_TIMEOUT_ORIGIN_LIMIT = PARKED_SETTLED_TIMEOUT_ORIGIN_STAGE_SET.size
const PARKED_SETTLED_TIMEOUT_ORIGINS_INVALID = `${PARKED_SETTLED_TIMEOUT_ORIGINS_PREFIX}invalid`
function isSaturatedResourceCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 2
}
type ParkedSettledTimeoutOriginSample = Readonly<{ stage: string; snapshot: Readonly<{
  state: "exact" | "ambiguous"; referenced: number; observed: number
  continuity: "incomplete" | "ambiguous" | "same_timer" | "no_same_timer"
  origins: Readonly<Record<typeof PARKED_SETTLED_TIMEOUT_ORIGIN_LABELS[number], number>>
}> }>
function parseParkedSettledTimeoutOrigins(line: unknown): ParkedSettledTimeoutOriginSample | null {
  if (typeof line !== "string" || !line.startsWith(PARKED_SETTLED_TIMEOUT_ORIGINS_PREFIX) || line.length > 512) return null
  const raw = line.slice(PARKED_SETTLED_TIMEOUT_ORIGINS_PREFIX.length), split = raw.indexOf(" ")
  const stage = raw.slice(0, split), encoded = raw.slice(split + 1)
  if (split < 1 || !PARKED_SETTLED_TIMEOUT_ORIGIN_STAGE_SET.has(stage) || !encoded) return null
  let value: unknown
  try { value = JSON.parse(encoded) } catch { return null }
  const row = jsonRecord(value), labels = [...PARKED_SETTLED_TIMEOUT_ORIGIN_LABELS]
  const origins = jsonRecord(row?.origins)
  const keys = ["state", "referenced", "observed", "origins", "continuity"]
  const named = [...encoded.matchAll(/"([^"\\]*)"\s*:/g)].map(match => match[1])
  if (!row || Object.keys(row).sort().join(",") !== keys.sort().join(",") || named.length !== keys.length + labels.length
    || new Set(named).size !== named.length || named.some(name => !keys.includes(name!) && !labels.includes(name as typeof labels[number]))
    || !origins || Object.keys(origins).sort().join(",") !== [...labels].sort().join(",")
    || row.state !== "exact" && row.state !== "ambiguous"
    || !["incomplete", "ambiguous", "same_timer", "no_same_timer"].includes(String(row.continuity))
    || !isSaturatedResourceCount(row.referenced)
    || !isSaturatedResourceCount(row.observed)) return null
  const counts = {} as Record<typeof PARKED_SETTLED_TIMEOUT_ORIGIN_LABELS[number], number>
  for (const label of labels) {
    const count = origins[label]
    if (!isSaturatedResourceCount(count)) return null
    counts[label] = count
  }
  const sum = labels.reduce((total, label) => total + counts[label], 0)
  const referenced = row.referenced
  const observed = row.observed
  if (row.state === "ambiguous" && sum !== 0
    || row.state === "exact" && (observed !== referenced || sum < referenced || referenced < 2 && sum !== referenced)) return null
  return { stage, snapshot: { state: row.state, referenced, observed, origins: counts,
    continuity: row.continuity as ParkedSettledTimeoutOriginSample["snapshot"]["continuity"] } }
}
function projectParkedSettledTimeoutOrigins(lines: readonly string[] | undefined) {
  const markers = (lines ?? []).filter(line => line.startsWith(PARKED_SETTLED_TIMEOUT_ORIGINS_PREFIX))
  if (!markers.length) return { state: "not_observed", samples: [] }
  if (markers.length > PARKED_SETTLED_TIMEOUT_ORIGIN_LIMIT) return { state: "ambiguous", samples: [] }
  const samples = markers.map(parseParkedSettledTimeoutOrigins)
  if (samples.some(sample => sample === null)) return { state: "invalid", samples: [] }
  const exact = samples.filter((sample): sample is ParkedSettledTimeoutOriginSample => sample !== null)
  return new Set(exact.map(sample => sample.stage)).size === exact.length
    ? { state: "exact", samples: exact } : { state: "ambiguous", samples: [] }
}
function parseParkedSettledApplyWorkerPhase(line: unknown): string | null {
  if (typeof line !== "string" || !line.startsWith(PARKED_SETTLED_APPLY_PHASE_PREFIX)) return null
  const phase = line.slice(PARKED_SETTLED_APPLY_PHASE_PREFIX.length)
  return PARKED_SETTLED_APPLY_WORKER_PHASES.has(phase) ? phase : null
}
function parkedSettledWorkerPhase(lines: readonly string[] | undefined): string {
  const markers = (lines ?? []).filter(line => line.startsWith(PARKED_SETTLED_APPLY_PHASE_PREFIX))
  return markers.length === 0 ? "not_observed" : markers.length > 1 ? "ambiguous"
    : parseParkedSettledApplyWorkerPhase(markers[0]) ?? "invalid"
}
function sanitizeParkedSettledApplyWorkerLine(line: string): string {
  if (line.startsWith(PARKED_SETTLED_SHUTDOWN_RESOURCES_PREFIX)) {
    const sample = parseParkedSettledShutdownResources(line)
    return sample ? `${PARKED_SETTLED_SHUTDOWN_RESOURCES_PREFIX}${sample.stage} ${JSON.stringify(sample.resources)}`
      : PARKED_SETTLED_SHUTDOWN_RESOURCES_INVALID
  }
  if (line.startsWith(PARKED_SETTLED_TIMEOUT_ORIGINS_PREFIX)) {
    const sample = parseParkedSettledTimeoutOrigins(line)
    return sample ? `${PARKED_SETTLED_TIMEOUT_ORIGINS_PREFIX}${sample.stage} ${JSON.stringify(sample.snapshot)}`
      : PARKED_SETTLED_TIMEOUT_ORIGINS_INVALID
  }
  if (line.startsWith(PARKED_SETTLED_SAMPLE_PREFIX)) {
    const sample = parseParkedSettledSample(line)
    return sample ? `${PARKED_SETTLED_SAMPLE_PREFIX}${sample.stage} ${JSON.stringify(sample.resources)}` : PARKED_SETTLED_SAMPLE_INVALID
  }
  if (line.startsWith(PARKED_SETTLED_RESOURCES_PREFIX)) {
    const resources = parseParkedSettledResources(line)
    return resources ? PARKED_SETTLED_RESOURCES_PREFIX + JSON.stringify(resources) : PARKED_SETTLED_RESOURCES_INVALID
  }
  if (line.startsWith(PARKED_SETTLED_RESUME_STAGE_PREFIX) && !parseParkedSettledResumeStage(line)) {
    return `${PARKED_SETTLED_RESUME_STAGE_PREFIX}invalid`
  }
  if (line.startsWith(PARKED_SETTLED_TRANSPORT_SELECTION_PREFIX)
    && !PARKED_SETTLED_TRANSPORT_SELECTIONS.has(line.slice(PARKED_SETTLED_TRANSPORT_SELECTION_PREFIX.length))) {
    return `${PARKED_SETTLED_TRANSPORT_SELECTION_PREFIX}invalid`
  }
  if (line.startsWith(PARKED_SETTLED_TRANSPORT_READY) && line !== PARKED_SETTLED_TRANSPORT_READY) {
    return `${PARKED_SETTLED_TRANSPORT_READY} invalid`
  }
  if (line.startsWith(PARKED_SETTLED_APPLY_PHASE_PREFIX) && parseParkedSettledApplyWorkerPhase(line) === null) {
    return `${PARKED_SETTLED_APPLY_PHASE_PREFIX}invalid`
  }
  if (line.startsWith(PARKED_SETTLED_SHUTDOWN_STAGE_PREFIX) && parseParkedSettledShutdownStage(line) === null) {
    return PARKED_SETTLED_SHUTDOWN_STAGE_INVALID
  }
  if (line.startsWith(PARKED_SETTLED_CAPTURE_PREFIX)
    && !PARKED_SETTLED_CAPTURE_STATES.has(line.slice(PARKED_SETTLED_CAPTURE_PREFIX.length))) {
    return `${PARKED_SETTLED_CAPTURE_PREFIX}invalid`
  }
  if (line.startsWith(PARKED_SETTLED_CAPTURE_DETAIL_PREFIX)
    && !PARKED_SETTLED_CAPTURE_DETAIL_STATES.has(line.slice(PARKED_SETTLED_CAPTURE_DETAIL_PREFIX.length))) {
    return `${PARKED_SETTLED_CAPTURE_DETAIL_PREFIX}invalid`
  }
  if (line.startsWith(PARKED_SETTLED_RELEASE_PREFIX)
    && !PARKED_SETTLED_RELEASE_STATES.has(line.slice(PARKED_SETTLED_RELEASE_PREFIX.length))) {
    return `${PARKED_SETTLED_RELEASE_PREFIX}invalid`
  }
  return line
}
function isParkedSettledWorkerMarker(line: string): boolean {
  return PARKED_SETTLED_WORKER_MARKERS.has(line)
    || parseParkedSettledResumeStage(line) !== null || line === `${PARKED_SETTLED_RESUME_STAGE_PREFIX}invalid`
    || parseParkedSettledShutdownStage(line) !== null || line === PARKED_SETTLED_SHUTDOWN_STAGE_INVALID
    || parseParkedSettledShutdownResources(line) !== null || line === PARKED_SETTLED_SHUTDOWN_RESOURCES_INVALID
    || parseParkedSettledTimeoutOrigins(line) !== null || line === PARKED_SETTLED_TIMEOUT_ORIGINS_INVALID
    || parseParkedSettledResources(line) !== null || line === PARKED_SETTLED_RESOURCES_INVALID
    || parseParkedSettledSample(line) !== null || line === PARKED_SETTLED_SAMPLE_INVALID
    || line.startsWith(PARKED_SETTLED_TRANSPORT_SELECTION_PREFIX)
      && (PARKED_SETTLED_TRANSPORT_SELECTIONS.has(line.slice(PARKED_SETTLED_TRANSPORT_SELECTION_PREFIX.length))
        || line === `${PARKED_SETTLED_TRANSPORT_SELECTION_PREFIX}invalid`)
    || line === PARKED_SETTLED_TRANSPORT_READY || line === `${PARKED_SETTLED_TRANSPORT_READY} invalid`
    || line.startsWith(PARKED_SETTLED_CAPTURE_PREFIX)
    && (PARKED_SETTLED_CAPTURE_STATES.has(line.slice(PARKED_SETTLED_CAPTURE_PREFIX.length)) || line === `${PARKED_SETTLED_CAPTURE_PREFIX}invalid`)
    || line.startsWith(PARKED_SETTLED_CAPTURE_DETAIL_PREFIX)
    && (PARKED_SETTLED_CAPTURE_DETAIL_STATES.has(line.slice(PARKED_SETTLED_CAPTURE_DETAIL_PREFIX.length))
      || line === `${PARKED_SETTLED_CAPTURE_DETAIL_PREFIX}invalid`)
    || line.startsWith(PARKED_SETTLED_RELEASE_PREFIX)
    && (PARKED_SETTLED_RELEASE_STATES.has(line.slice(PARKED_SETTLED_RELEASE_PREFIX.length)) || line === `${PARKED_SETTLED_RELEASE_PREFIX}invalid`)
}
function parkedSettledApplyArmingDiagnostic(webPhase: unknown, lines: readonly string[] | undefined) {
  return {
    webPhase: typeof webPhase === "string" && PARKED_SETTLED_APPLY_WEB_PHASES.has(webPhase) ? webPhase : "unclassified",
    workerPhase: parkedSettledWorkerPhase(lines),
  }
}
function parkedSettledPrivateRuntimeDiagnostic(child: Child | undefined) {
  return {
    workerPhase: parkedSettledWorkerPhase(child?.lines),
    child: !child ? "missing" : child.signalCode !== null ? "signaled"
      : child.exitCode === null ? "running" : child.exitCode === 0 ? "clean" : "nonzero",
    stdoutMarkers: smallCount(child?.lines.length ?? 0),
    stderrMarkers: smallCount(child?.errors.length ?? 0),
    resume: projectParkedSettledResumeStages(child?.lines),
    wake: parkedSettledWakeProcessingDiagnostic(child?.lines),
  }
}
const PARKED_SETTLED_WAKE_DIAGNOSTIC_PREFIX = "PARKED_SETTLED_WAKE_DIAGNOSTIC "
const PARKED_SETTLED_WAKE_DIAGNOSTIC_CATEGORIES = new Set(["permission_denied", "transaction_aborted", "deadlock", "serialization", "lock_unavailable",
  "constraint", "connection", "postgres_other", "non_postgres_query_error", "non_query"])
const PARKED_SETTLED_WAKE_DIAGNOSTIC_FAMILIES = new Set(["source_fence", "tenant_context", "session", "turn", "task_graph",
  "application_task", "job", "wait_item", "approval", "event_lineage", "submission_attempt", "application_event", "artifact",
  "outbox", "wait_condition", "other", "none"])
const PARKED_SETTLED_WAKE_DIAGNOSTIC_HANDLINGS = new Set(["processing_error_committed"])
const PARKED_SETTLED_WAKE_DIAGNOSTIC_PHASES = new Set(["source_fence", "current_scope", "task_graph", "approval_lineage",
  "reservation_waits", "competing_waits", "source_selector", "reviewed_material", "submit_queue", "wake_ack",
  "generic_fallback", "unclassified"])
const PARKED_SETTLED_WAKE_PROOF_ENUMS = Object.freeze({
  capture: new Set(["complete", "incomplete"]), headers: new Set(["match", "mismatch", "incomplete", "ambiguous"]),
  approval: new Set(["approved", "consumed", "missing", "other", "ambiguous", "incomplete"]),
  item: new Set(["exact", "mismatch", "missing", "ambiguous", "incomplete"]),
  events: new Set(["none", "turn_resumed", "other", "ambiguous", "incomplete"]),
  attempt: new Set(["none", "exact", "mismatched", "ambiguous", "incomplete"]),
  wait: new Set(["match", "mismatch", "incomplete"]), scope: new Set(["match", "mismatch", "incomplete"]),
})
const PARKED_SETTLED_WAKE_HEADER_FAMILIES = new Set(["session", "turn", "root", "filler", "application", "job", "none"])
const PARKED_SETTLED_WAKE_HEADER_REASONS = new Set(["not_observed", "binding_mismatch", "size_limit", "ambiguous", "none"])
type ParkedSettledWakeHeaderGap = Readonly<{ family: string; reason: string }>
type ParkedSettledWakeProof = Readonly<{ capture: string; headers: string; approval: string; item: string; events: string;
  eventCount: number; attempt: string; wait: string; scope: string; headerGap: ParkedSettledWakeHeaderGap }>
type ParkedSettledWakeDiagnostic = Readonly<{ category: string; family: string; handling: string; phase: string; proof?: ParkedSettledWakeProof }>

function parseParkedSettledWakeHeaderGap(value: unknown): ParkedSettledWakeHeaderGap | null {
  const row = jsonRecord(value)
  if (!row || Object.keys(row).sort().join(",") !== "family,reason"
    || typeof row.family !== "string" || !PARKED_SETTLED_WAKE_HEADER_FAMILIES.has(row.family)
    || typeof row.reason !== "string" || !PARKED_SETTLED_WAKE_HEADER_REASONS.has(row.reason)) return null
  return { family: row.family, reason: row.reason }
}

function parseParkedSettledWakeProof(value: unknown): ParkedSettledWakeProof | null {
  const row = jsonRecord(value)
  const headerGap = parseParkedSettledWakeHeaderGap(row?.headerGap)
  if (!row || Object.keys(row).sort().join(",") !== "approval,attempt,capture,eventCount,events,headerGap,headers,item,scope,wait"
    || !Object.entries(PARKED_SETTLED_WAKE_PROOF_ENUMS).every(([key, allowed]) => typeof row[key] === "string" && allowed.has(row[key] as string))
    || !Number.isInteger(row.eventCount) || (row.eventCount as number) < 0 || (row.eventCount as number) > 5 || !headerGap) return null
  return { capture: row.capture as string, headers: row.headers as string, approval: row.approval as string,
    item: row.item as string, events: row.events as string, eventCount: row.eventCount as number,
    attempt: row.attempt as string, wait: row.wait as string, scope: row.scope as string, headerGap }
}

function parseParkedSettledWakeDiagnostic(line: unknown): ParkedSettledWakeDiagnostic | null {
  if (typeof line !== "string" || !line.startsWith(PARKED_SETTLED_WAKE_DIAGNOSTIC_PREFIX)) return null
  let value: unknown
  try { value = JSON.parse(line.slice(PARKED_SETTLED_WAKE_DIAGNOSTIC_PREFIX.length)) } catch { return null }
  const row = jsonRecord(value)
  if (!row || typeof row.category !== "string" || !PARKED_SETTLED_WAKE_DIAGNOSTIC_CATEGORIES.has(row.category)
    || typeof row.family !== "string" || !PARKED_SETTLED_WAKE_DIAGNOSTIC_FAMILIES.has(row.family)
    || typeof row.handling !== "string" || !PARKED_SETTLED_WAKE_DIAGNOSTIC_HANDLINGS.has(row.handling)
    || typeof row.phase !== "string" || !PARKED_SETTLED_WAKE_DIAGNOSTIC_PHASES.has(row.phase)) return null
  const keys = Object.keys(row).sort().join(",")
  const proof = keys === "category,family,handling,phase,proof" ? parseParkedSettledWakeProof(row.proof) : null
  if (keys !== "category,family,handling,phase" && !proof) return null
  return { category: row.category, family: row.family, handling: row.handling, phase: row.phase,
    ...(proof ? { proof } : {}) }
}

function parkedSettledWakeProcessingDiagnostic(lines: readonly string[] | undefined): ParkedSettledWakeDiagnostic {
  const markers = (lines ?? []).filter(line => line.startsWith(PARKED_SETTLED_WAKE_DIAGNOSTIC_PREFIX))
  if (!markers.length) return { category: "not_observed", family: "none", handling: "not_observed", phase: "unclassified" }
  if (markers.length !== 1) return { category: "ambiguous", family: "none", handling: "ambiguous", phase: "unclassified" }
  return parseParkedSettledWakeDiagnostic(markers[0])
    ?? { category: "invalid", family: "none", handling: "invalid", phase: "unclassified" }
}

type FixtureAccountingRole = Readonly<{ identity: "fixture_postgres" | "other"; superuser: boolean; bypassRls: boolean;
  eventSelect: boolean; outboxSelect: boolean; outboxInsert: boolean; outboxLock: boolean; eventRls: boolean; outboxRls: boolean }>
type FixtureAccountingPublicKey = Readonly<{ type: "reviewed-active-accounting-public-key"; keyId: string; publicKey: string; role: FixtureAccountingRole }>
const accountingPublicKeys = new WeakMap<Child, { count: number; key: FixtureAccountingPublicKey | null }>()
function parseFixtureAccountingPublicKey(value: unknown): FixtureAccountingPublicKey | null {
  const row = jsonRecord(value)
  if (!row || Object.keys(row).sort().join(",") !== "keyId,publicKey,role,type" || row.type !== "reviewed-active-accounting-public-key"
    || typeof row.keyId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(row.keyId)
    || typeof row.publicKey !== "string" || row.publicKey.length > 2048 || !/^-----BEGIN PUBLIC KEY-----\r?\n/.test(row.publicKey)) return null
  const role = jsonRecord(row.role), fields = ["superuser", "bypassRls", "eventSelect", "outboxSelect", "outboxInsert", "outboxLock", "eventRls", "outboxRls"] as const
  if (!role || Object.keys(role).sort().join(",") !== [...fields, "identity"].sort().join(",")
    || (role.identity !== "fixture_postgres" && role.identity !== "other") || !fields.every(field => typeof role[field] === "boolean")) return null
  try {
    const key = createPublicKey(row.publicKey)
    return key.type === "public" && key.asymmetricKeyType === "ed25519"
      ? { type: "reviewed-active-accounting-public-key", keyId: row.keyId, publicKey: row.publicKey, role: role as FixtureAccountingRole } : null
  } catch { return null }
}
async function fixtureAccountingPublicKey(child: Child): Promise<FixtureAccountingPublicKey> {
  const until = Date.now() + 30_000
  while (Date.now() < until) {
    const state = accountingPublicKeys.get(child)
    if (!state || state.count > 1 || (state.count === 1 && !state.key)) throw new Error("reviewed_accounting_public_key_invalid")
    if (state.key) return state.key
    if (exited(child)) throw new Error("reviewed_accounting_public_key_unavailable")
    await delay(20)
  }
  throw new Error("reviewed_accounting_public_key_timeout")
}

function spawnFixture(mode: "site" | "worker" | "reviewed-held-worker" | "reviewed-browser-probe" | "reviewed-submit-worker" | "reviewed-submit-step-origin-worker" | "reviewed-submit-held-step-origin-worker" | "reviewed-pre-intent-worker"
  | "workbench-submit-recovery-publisher" | "parked-settled-fill-worker" | "reviewed-multipart-original-worker"
  | "reviewed-active-recovery-worker"
  | "reviewed-terminal-only-pre-intent-worker" | "reviewed-terminal-only-claim-worker" | "reviewed-terminal-only-claim-crash-worker",
  reviewedWitness: "pre-intent" | PreIntentRestartWitness | "post-intent" | "submit-recovery" | "parked-settled" = "pre-intent",
  recoveryPublisher?: { ownerId: string; pgUrl: string },
  parkedRoles?: { workerPgUrl: string; nominationPgUrl: string },
  workerUserId?: string,
): Child {
  if ((mode === "workbench-submit-recovery-publisher") !== Boolean(recoveryPublisher)) {
    throw new Error("workbench_submit_recovery_publisher_scope_missing")
  }
  if (reviewedWitness === "submit-recovery" && mode !== "reviewed-pre-intent-worker") {
    throw new Error("workbench_submit_recovery_fill_worker_mode_invalid")
  }
  if (reviewedWitness === "parked-settled" && mode !== "reviewed-pre-intent-worker") {
    throw new Error("parked_settled_original_worker_mode_invalid")
  }
  if ((mode === "parked-settled-fill-worker") !== Boolean(parkedRoles)) {
    throw new Error("parked_settled_worker_role_scope_missing")
  }
  if (mode === "reviewed-terminal-only-claim-crash-worker" && reviewedWitness !== "pre-intent-claim-crash") {
    throw new Error("reviewed_terminal_only_claim_crash_fixture_scope_invalid")
  }
  const restartCandidate = reviewedRestartCandidate(reviewedWitness)
  const terminalOnlyWorker = mode === "reviewed-terminal-only-pre-intent-worker" || mode === "reviewed-terminal-only-claim-worker"
    || mode === "reviewed-terminal-only-claim-crash-worker"
  const child = spawn(process.execPath, ["--import", "tsx", fixturePath, mode], {
    cwd: workerCwd,
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl!, AGENT_RUNTIME_PG_TEST_URL: databaseUrl!,
      REDIS_URL: redisUrl!, AGENT_TURN_REDIS_TEST_URL: redisUrl!,
      AGENT_RUNTIME_PG_TEST_DISPOSABLE: "true", AGENT_RUNTIME_PG_TEST_REQUIRED: "true",
      AGENT_TURN_REDIS_TEST_DISPOSABLE: "true", RUN_AGENT_TURN_REDIS_INTEGRATION: "1",
      CLOAK_PROXY_URL: "http://127.0.0.1:9443", APPLICATION_TASK_FULL_LOOP_SOCKET_PATH: socketPath,
      APPLICATION_TASK_FULL_LOOP_REVIEWED_FILL_SOCKET_PATH: reviewedBridgeSocket,
      WORKBENCH_SUBMIT_RECOVERY_SOCKET: workbenchRecoverySocket,
      ...(recoveryPublisher ? { WORKBENCH_SUBMIT_RECOVERY_OWNER_ID: recoveryPublisher.ownerId,
        WORKBENCH_SUBMIT_RECOVERY_PUBLISHER_PG_URL: recoveryPublisher.pgUrl } : {}),
      ...(parkedRoles ? { APPLICATION_TASK_FULL_LOOP_SETTLED_WORKER_PG_URL: parkedRoles.workerPgUrl,
        APPLICATION_TASK_FULL_LOOP_SETTLED_NOMINATION_PG_URL: parkedRoles.nominationPgUrl } : {}),
      APPLICATION_TASK_FULL_LOOP_STAGE_OBSERVER_TEST: mode === "worker" ? "true" : "false",
      BULLMQ_STALLED_INTERVAL_MS: "30000",
      ...(mode !== "site" ? {
        APPLICATION_TASK_FULL_LOOP_USER_ID: workerUserId ?? (reviewedWitness === "parked-settled" || mode === "parked-settled-fill-worker" ? parkedSettledCandidate.userId
          : reviewedWitness === "submit-recovery" ? submitRecoveryCandidate.userId
          : mode === "reviewed-submit-worker" || mode === "reviewed-submit-step-origin-worker" || mode === "reviewed-submit-held-step-origin-worker"
            || mode === "reviewed-multipart-original-worker" || mode === "reviewed-active-recovery-worker" ? multipartCandidate.userId
          : terminalOnlyWorker ? (restartCandidate ?? preIntentCandidate).userId
          : mode === "reviewed-pre-intent-worker"
            ? (reviewedWitness === "post-intent" ? postIntentCandidate : restartCandidate ?? preIntentCandidate).userId : ids.user),
      } : {}),
    },
    stdio: mode === "reviewed-active-recovery-worker" ? ["pipe", "pipe", "pipe", "ipc"] : ["pipe", "pipe", "pipe"],
  }) as Child
  if (mode === "reviewed-active-recovery-worker") {
    const state = { count: 0, key: null as FixtureAccountingPublicKey | null }
    accountingPublicKeys.set(child, state)
    child.on("message", value => { state.count++; state.key = state.count === 1 ? parseFixtureAccountingPublicKey(value) : null })
  }
  Object.defineProperties(child, { lines: { value: [] }, errors: { value: [] }, runtimeObservationLines: { value: [] } })
  for (const [stream, target] of [[child.stdout, child.lines], [child.stderr, child.errors]] as const) {
    let pending = ""
    stream?.setEncoding("utf8")
    stream?.on("data", chunk => {
      pending += String(chunk)
      const parts = pending.split("\n")
      pending = parts.pop() ?? ""
      const lines = parts.map(line => mode === "parked-settled-fill-worker" && line.includes(PARKED_SETTLED_RESUME_STAGE_PREFIX) ? line : line.trim())
        .map(line => mode === "parked-settled-fill-worker" ? sanitizeParkedSettledApplyWorkerLine(line) : line)
        .filter(line => mode === "workbench-submit-recovery-publisher"
        ? line === WORKBENCH_SUBMIT_RECOVERY_READY || line === WORKBENCH_SUBMIT_RECOVERY_SCAN || line === WORKBENCH_SUBMIT_RECOVERY_SCAN_EMPTY
        : mode === "parked-settled-fill-worker" ? isParkedSettledWorkerMarker(line)
          || line.startsWith(PARKED_SETTLED_APPLY_PHASE_PREFIX)
          || parseParkedSettledWakeDiagnostic(line) !== null : Boolean(line))
      for (const line of lines) {
        if (mode === "parked-settled-fill-worker" && line.startsWith(PARKED_SETTLED_SAMPLE_PREFIX)
          && target.filter(item => item.startsWith(PARKED_SETTLED_SAMPLE_PREFIX)).length >= 3) continue
        if (mode === "parked-settled-fill-worker" && line.startsWith(PARKED_SETTLED_RESUME_STAGE_PREFIX)
          && target.filter(item => item.startsWith(PARKED_SETTLED_RESUME_STAGE_PREFIX)).length > PARKED_SETTLED_RESUME_STAGE_LIMIT) continue
        target.push(line)
      }
      if (target === child.lines) {
        for (const line of lines) captureMultipartRuntimeObservationLine(child.runtimeObservationLines, line)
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
    deniedBrowserWrites: smallCount(stats.deniedBrowserWriteCount),
    browserWrites: stats.reviewedBrowserWritesSealed ? "sealed" : "unsealed",
    blockedCount: stats.blocked.length,
    requestCount: stats.requests.length,
    browserTrace: stats.browserTrace,
    browserProgress: stats.browserProgress,
  }
}

type GateReceiverScenarioState = Readonly<{
  parkedStarted: boolean
  parkedCompleted: boolean
  multipartStarted: boolean
  multipartCompleted: boolean
  contained: boolean
  priorClosedEvidence: boolean
}>
type GateReceiverPlan = "replace_sealed" | "standalone_fresh" | "unsafe"
type SealedMultipartReceiverEvidence = Readonly<{
  state: "sealed_exact"
  submitCount: "zero"
  deniedWrites: "one"
  requestCount: "one"
  acceptedCount: "one"
  receiptCount: "one"
  blockedCount: "zero"
}>
type ClosedMultipartReceiverEvidence = SealedMultipartReceiverEvidence & Readonly<{ processExit: "graceful" }>

function isFreshGateReceiver(stats: FixtureStats): boolean {
  return stats.reviewedBrowserWritesSealed === false
    && smallCount(stats.submitCount) === "zero"
    && smallCount(stats.reviewedGetCount) === "zero"
    && smallCount(stats.reviewedMaterialExactCount) === "zero"
    && smallCount(stats.reviewedSubmitCount) === "zero"
    && smallCount(stats.reviewedSuccessGetCount) === "zero"
    && smallCount(stats.reviewedSuccessSubmitCount) === "zero"
    && smallCount(stats.deniedBrowserWriteCount) === "zero"
    && smallCount(stats.reviewedReceiverRequestCount) === "zero"
    && smallCount(stats.reviewedReceiverAcceptedCount) === "zero"
    && smallCount(stats.reviewedReceiverReceiptCount) === "zero"
    && Array.isArray(stats.blocked) && stats.blocked.length === 0
    && Array.isArray(stats.requests) && stats.requests.length === 0
    && Array.isArray(stats.browserTrace) && stats.browserTrace.length === 0
    && Array.isArray(stats.browserProgress) && stats.browserProgress.length === 0
}

function projectSealedMultipartReceiverEvidence(stats: FixtureStats): SealedMultipartReceiverEvidence | null {
  if (stats.reviewedBrowserWritesSealed !== true
    || smallCount(stats.submitCount) !== "zero"
    || smallCount(stats.deniedBrowserWriteCount) !== "one"
    || smallCount(stats.reviewedReceiverRequestCount) !== "one"
    || smallCount(stats.reviewedReceiverAcceptedCount) !== "one"
    || smallCount(stats.reviewedReceiverReceiptCount) !== "one"
    || smallCount(stats.reviewedSubmitCount) !== "zero"
    || smallCount(stats.reviewedSuccessSubmitCount) !== "zero"
    || !Array.isArray(stats.blocked) || stats.blocked.length !== 0) return null
  return { state: "sealed_exact", submitCount: "zero", deniedWrites: "one", requestCount: "one",
    acceptedCount: "one", receiptCount: "one", blockedCount: "zero" }
}

function classifyGateReceiverPlan(state: GateReceiverScenarioState, stats: FixtureStats): GateReceiverPlan {
  const fullSequence = state.parkedStarted && state.parkedCompleted && state.multipartStarted && state.multipartCompleted
  if (fullSequence && state.contained && !state.priorClosedEvidence
    && projectSealedMultipartReceiverEvidence(stats) !== null) return "replace_sealed"
  const standalone = !state.parkedStarted && !state.parkedCompleted && !state.multipartStarted && !state.multipartCompleted
    && !state.contained && !state.priorClosedEvidence
  return standalone && isFreshGateReceiver(stats) ? "standalone_fresh" : "unsafe"
}

function isGateSubmissionReceiverSealed(stats: FixtureStats): boolean {
  return stats.reviewedBrowserWritesSealed === true
    && smallCount(stats.submitCount) === "one"
    && smallCount(stats.deniedBrowserWriteCount) === "one"
    && smallCount(stats.reviewedSubmitCount) === "zero"
    && smallCount(stats.reviewedSuccessSubmitCount) === "zero"
    && smallCount(stats.reviewedReceiverRequestCount) === "zero"
    && smallCount(stats.reviewedReceiverAcceptedCount) === "zero"
    && smallCount(stats.reviewedReceiverReceiptCount) === "zero"
    && Array.isArray(stats.blocked) && stats.blocked.length === 0
}

describe("Gate receiver isolation planning", () => {
  const freshStats = (): FixtureStats => ({
    submitCount: 0, reviewedGetCount: 0, reviewedMaterialExactCount: 0, reviewedSubmitCount: 0,
    reviewedSuccessGetCount: 0, reviewedSuccessSubmitCount: 0, reviewedBrowserWritesSealed: false,
    deniedBrowserWriteCount: 0, reviewedReceiverRequestCount: 0, reviewedReceiverAcceptedCount: 0,
    reviewedReceiverReceiptCount: 0, blocked: [], requests: [], browserTrace: [], browserProgress: [],
  })
  const fullSequence: GateReceiverScenarioState = { parkedStarted: true, parkedCompleted: true,
    multipartStarted: true, multipartCompleted: true, contained: true, priorClosedEvidence: false }

  it("replaces only the completed, sealed multipart receiver after exact readback", () => {
    const stats = { ...freshStats(), reviewedBrowserWritesSealed: true, deniedBrowserWriteCount: 1,
      reviewedReceiverRequestCount: 1, reviewedReceiverAcceptedCount: 1, reviewedReceiverReceiptCount: 1 }
    expect(classifyGateReceiverPlan(fullSequence, stats)).toBe("replace_sealed")
    expect(projectSealedMultipartReceiverEvidence(stats)).toEqual({ state: "sealed_exact", submitCount: "zero",
      deniedWrites: "one", requestCount: "one", acceptedCount: "one", receiptCount: "one", blockedCount: "zero" })
  })

  it("allows Gate alone only on a truly fresh unsealed receiver", () => {
    expect(classifyGateReceiverPlan({ parkedStarted: false, parkedCompleted: false, multipartStarted: false,
      multipartCompleted: false, contained: false, priorClosedEvidence: false }, freshStats())).toBe("standalone_fresh")
  })

  it("rejects partial, previously closed, or drifted protected sequences", () => {
    const sealed = { ...freshStats(), reviewedBrowserWritesSealed: true, deniedBrowserWriteCount: 1,
      reviewedReceiverRequestCount: 1, reviewedReceiverAcceptedCount: 1, reviewedReceiverReceiptCount: 1 }
    expect(classifyGateReceiverPlan({ ...fullSequence, multipartCompleted: false }, sealed)).toBe("unsafe")
    expect(classifyGateReceiverPlan({ ...fullSequence, priorClosedEvidence: true }, sealed)).toBe("unsafe")
    expect(classifyGateReceiverPlan(fullSequence, { ...sealed, reviewedReceiverReceiptCount: 0 })).toBe("unsafe")
    expect(classifyGateReceiverPlan({ ...fullSequence, contained: false }, sealed)).toBe("unsafe")
  })

  it("requires Gate's own single submit and denied-write containment witness", () => {
    const stats = { ...freshStats(), submitCount: 1, reviewedBrowserWritesSealed: true, deniedBrowserWriteCount: 1 }
    expect(isGateSubmissionReceiverSealed(stats)).toBe(true)
    expect(isGateSubmissionReceiverSealed({ ...stats, deniedBrowserWriteCount: 0 })).toBe(false)
    expect(isGateSubmissionReceiverSealed({ ...stats, reviewedReceiverRequestCount: 1 })).toBe(false)
  })
})

const SUBMISSION_ROUTE_STAGE_PREFIX = "APPLICATION_SUBMISSION_ROUTE_STAGE ";
const SUBMISSION_ROUTE_STAGES = new Set([
  "start_fence_ready", "start_fence_stopped", "start_fence_inactive", "start_fence_uncertain", "start_fence_threw",
  "continuation_started", "continuation_acknowledged", "continuation_uncertain", "fence_released",
  "request_failed_aborted", "request_failed_connection_refused", "request_failed_connection_reset",
  "request_failed_name_resolution", "request_failed_proxy", "request_failed_tls", "request_failed_blocked",
  "request_failed_generic", "request_failed_connection_closed", "request_failed_connection_aborted",
  "request_failed_connection_failed", "request_failed_connection_timed_out", "request_failed_timed_out",
  "request_failed_network_changed", "request_failed_internet_disconnected", "request_failed_address_unreachable",
  "request_failed_socket", "request_failed_empty_response", "request_failed_network", "request_failed_unknown",
  "request_failed_other",
]);
function submissionRouteStageDiagnostics(child: Pick<Child, "lines"> | undefined): string[] {
  const stages = (child?.lines ?? []).filter(line => line.startsWith(SUBMISSION_ROUTE_STAGE_PREFIX))
    .map(line => line.slice(SUBMISSION_ROUTE_STAGE_PREFIX.length));
  if (stages.length > 8 || stages.some(stage => !SUBMISSION_ROUTE_STAGES.has(stage))) return ["invalid_or_ambiguous"];
  return stages;
}

describe("submission route stage diagnostics", () => {
  it("keeps new transport-failure categories while rejecting unknown or oversized observations", () => {
    expect(submissionRouteStageDiagnostics({ lines: [
      `${SUBMISSION_ROUTE_STAGE_PREFIX}start_fence_ready`,
      `${SUBMISSION_ROUTE_STAGE_PREFIX}request_failed_generic`,
      `${SUBMISSION_ROUTE_STAGE_PREFIX}request_failed_connection_refused`,
    ] })).toEqual(["start_fence_ready", "request_failed_generic", "request_failed_connection_refused"]);
    expect(submissionRouteStageDiagnostics({ lines: [`${SUBMISSION_ROUTE_STAGE_PREFIX}unrecognized`] }))
      .toEqual(["invalid_or_ambiguous"]);
    expect(submissionRouteStageDiagnostics({ lines: Array.from({ length: 9 }, () => `${SUBMISSION_ROUTE_STAGE_PREFIX}continuation_started`) }))
      .toEqual(["invalid_or_ambiguous"]);
  });
});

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

type ParkedTimeoutEvidence = ParkedSettledFillTimeoutEvidence & Readonly<{
  rootResult: "exact" | "mismatch" | "missing" | "unavailable"
  waitStatus: "waiting" | "ready" | "timed_out" | "other" | "missing" | "ambiguous" | "unavailable"
  waitDeadlineAtFill: "completed_before" | "completed_at_or_after" | "unavailable"
  waitDeadlineNow: "live" | "expired" | "unavailable"
  waitTargets: "exact" | "mismatch" | "missing" | "ambiguous" | "unavailable"
  waitStep: "exact" | "missing" | "ambiguous" | "mismatch" | "unavailable"
  waitTool: "exact" | "missing" | "ambiguous" | "mismatch" | "unavailable"
  waitProof: "step_and_tool_events" | "incomplete" | "ambiguous" | "unavailable"
  applicationCheckpoint: "form_filled_waiting_authorization" | "submission_authorized" | "other" | "missing" | "ambiguous" | "unavailable"
  approval: "pending_live" | "pending_expired" | "approved_live" | "approved_expired" | "consumed" | "other" | "missing" | "ambiguous" | "unavailable"
  browserStart: "exact" | "missing" | "ambiguous" | "mismatch" | "unavailable"
  formFilled: "exact" | "missing" | "ambiguous" | "mismatch" | "unavailable"
  graphTaskCompleted: "none" | "one" | "multiple" | "unavailable"
  settlementReceipt: "none" | "exact_atomic" | "present_unverified" | "multiple" | "unavailable"
}>

const PARKED_TIMEOUT_CATEGORIES = {
  rootResult: ["exact", "mismatch", "missing", "unavailable"],
  waitStatus: ["waiting", "ready", "timed_out", "other", "missing", "ambiguous", "unavailable"],
  waitDeadlineAtFill: ["completed_before", "completed_at_or_after", "unavailable"],
  waitDeadlineNow: ["live", "expired", "unavailable"],
  waitTargets: ["exact", "mismatch", "missing", "ambiguous", "unavailable"],
  waitStep: ["exact", "missing", "ambiguous", "mismatch", "unavailable"],
  waitTool: ["exact", "missing", "ambiguous", "mismatch", "unavailable"],
  waitProof: ["step_and_tool_events", "incomplete", "ambiguous", "unavailable"],
  applicationCheckpoint: ["form_filled_waiting_authorization", "submission_authorized", "other", "missing", "ambiguous", "unavailable"],
  approval: ["pending_live", "pending_expired", "approved_live", "approved_expired", "consumed", "other", "missing", "ambiguous", "unavailable"],
  browserStart: ["exact", "missing", "ambiguous", "mismatch", "unavailable"],
  formFilled: ["exact", "missing", "ambiguous", "mismatch", "unavailable"],
  graphTaskCompleted: ["none", "one", "multiple", "unavailable"],
  settlementReceipt: ["none", "exact_atomic", "present_unverified", "multiple", "unavailable"],
} as const

function sanitizeParkedSettledFillTimeoutEvidence(value: unknown): ParkedTimeoutEvidence {
  const row = jsonRecord(value) ?? {}
  const safe = <T extends readonly string[]>(key: keyof typeof PARKED_TIMEOUT_CATEGORIES, values: T): T[number] | "unavailable" =>
    typeof row[key] === "string" && values.includes(row[key] as T[number]) ? row[key] as T[number] : "unavailable"
  return { ...sanitizeParkedSettledFillBase(row),
    rootResult: safe("rootResult", PARKED_TIMEOUT_CATEGORIES.rootResult),
    waitStatus: safe("waitStatus", PARKED_TIMEOUT_CATEGORIES.waitStatus),
    waitDeadlineAtFill: safe("waitDeadlineAtFill", PARKED_TIMEOUT_CATEGORIES.waitDeadlineAtFill),
    waitDeadlineNow: safe("waitDeadlineNow", PARKED_TIMEOUT_CATEGORIES.waitDeadlineNow),
    waitTargets: safe("waitTargets", PARKED_TIMEOUT_CATEGORIES.waitTargets),
    waitStep: safe("waitStep", PARKED_TIMEOUT_CATEGORIES.waitStep),
    waitTool: safe("waitTool", PARKED_TIMEOUT_CATEGORIES.waitTool),
    waitProof: safe("waitProof", PARKED_TIMEOUT_CATEGORIES.waitProof),
    applicationCheckpoint: safe("applicationCheckpoint", PARKED_TIMEOUT_CATEGORIES.applicationCheckpoint),
    approval: safe("approval", PARKED_TIMEOUT_CATEGORIES.approval),
    browserStart: safe("browserStart", PARKED_TIMEOUT_CATEGORIES.browserStart),
    formFilled: safe("formFilled", PARKED_TIMEOUT_CATEGORIES.formFilled),
    graphTaskCompleted: safe("graphTaskCompleted", PARKED_TIMEOUT_CATEGORIES.graphTaskCompleted),
    settlementReceipt: safe("settlementReceipt", PARKED_TIMEOUT_CATEGORIES.settlementReceipt),
  }
}

describe("parked settled Fill timeout evidence projection", () => {
  it("retains only the exact closed diagnostic categories", () => {
    const secret = "private-id-hash-timestamp-and-error"
    const result = sanitizeParkedSettledFillTimeoutEvidence({ turn: "parked", root: "waiting", filler: "completed",
      rootResult: "exact", waitStatus: "waiting", waitDeadlineAtFill: "completed_at_or_after", waitDeadlineNow: "expired",
      waitTargets: "exact", waitStep: "exact", waitTool: "exact", waitProof: "step_and_tool_events",
      applicationCheckpoint: "form_filled_waiting_authorization", approval: "pending_expired", browserStart: "exact",
      formFilled: "exact", graphTaskCompleted: "one", settlementReceipt: "none",
      id: secret, hash: secret, timestamp: secret, error: secret, nested: { content: secret } })
    expect(result).toEqual({ turn: "parked", root: "waiting", filler: "completed", rootResult: "exact", waitStatus: "waiting",
      waitDeadlineAtFill: "completed_at_or_after", waitDeadlineNow: "expired", waitTargets: "exact", waitStep: "exact",
      waitTool: "exact", waitProof: "step_and_tool_events", applicationCheckpoint: "form_filled_waiting_authorization", approval: "pending_expired",
      browserStart: "exact", formFilled: "exact", graphTaskCompleted: "one", settlementReceipt: "none" })
    expect(JSON.stringify(result)).not.toContain(secret)
    expect(Object.keys(result).sort()).toEqual(["approval", "applicationCheckpoint", "browserStart", "formFilled", "filler",
      "graphTaskCompleted", "root", "rootResult", "settlementReceipt", "turn", "waitDeadlineAtFill", "waitDeadlineNow",
      "waitProof", "waitStatus", "waitStep", "waitTargets", "waitTool"].sort())
  })

  it("maps unknown enums and malformed values to unavailable", () => {
    expect(sanitizeParkedSettledFillTimeoutEvidence({ turn: "raw-user-value", root: 4, filler: null,
      waitStatus: "raw-status", waitDeadlineAtFill: "2030-01-01T00:00:00Z", approval: { message: "private" } }))
      .toMatchObject({ turn: "unavailable", root: "unavailable", filler: "unavailable", waitStatus: "unavailable",
        waitDeadlineAtFill: "unavailable", approval: "unavailable", settlementReceipt: "unavailable" })
  })
})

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

describe("Parked settled shutdown stage projection", () => {
  it("retains only three distinct fixed delayed samples", () => {
    const resources = { pipe: 2, tcp: 1, timer: 0, immediate: 0, process: 0, other: 2, stdin: "ended" }
    const early = `${PARKED_SETTLED_SAMPLE_PREFIX}early ${JSON.stringify(resources)}`
    const late = `${PARKED_SETTLED_SAMPLE_PREFIX}near_deadline ${JSON.stringify(resources)}`
    const last = `${PARKED_SETTLED_SAMPLE_PREFIX}last_chance ${JSON.stringify(resources)}`
    expect(isParkedSettledWorkerMarker(sanitizeParkedSettledApplyWorkerLine(early))).toBe(true)
    expect(projectParkedSettledSamples([early, late, last])).toEqual({ state: "exact", samples: [
      { stage: "early", resources }, { stage: "near_deadline", resources }, { stage: "last_chance", resources },
    ] })
    expect(projectParkedSettledSamples([])).toEqual({ state: "absent" })
    expect(projectParkedSettledSamples([early, early])).toEqual({ state: "ambiguous" })
    expect(projectParkedSettledSamples([early, late, last, early])).toEqual({ state: "ambiguous" })
    for (const line of [`${PARKED_SETTLED_SAMPLE_PREFIX}private ${JSON.stringify(resources)}`,
      `${PARKED_SETTLED_SAMPLE_PREFIX}early ${JSON.stringify({ ...resources, private: "secret" })}`,
      `${PARKED_SETTLED_SAMPLE_PREFIX}early unavailable`]) {
      const sanitized = sanitizeParkedSettledApplyWorkerLine(line)
      expect(sanitized).toBe(PARKED_SETTLED_SAMPLE_INVALID)
      expect(isParkedSettledWorkerMarker(sanitized)).toBe(true)
      expect(projectParkedSettledSamples([sanitized])).toEqual({ state: "invalid" })
    }
  })
  it("retains one closed resource marker and projects absent or ambiguous observations", () => {
    const resources = { pipe: 2, tcp: 1, timer: 0, immediate: 0, process: 0, other: 2, stdin: "ended" }
    const line = PARKED_SETTLED_RESOURCES_PREFIX + JSON.stringify(resources)
    const sanitized = sanitizeParkedSettledApplyWorkerLine(line)
    expect(isParkedSettledWorkerMarker(sanitized)).toBe(true)
    expect(projectParkedSettledResources([sanitized])).toEqual({ state: "exact", resources })
    for (const stdin of ["ended", "destroyed", "open", "unavailable"]) {
      expect(projectParkedSettledResources([PARKED_SETTLED_RESOURCES_PREFIX + JSON.stringify({ ...resources, stdin })]).state).toBe("exact")
    }
    expect(projectParkedSettledResources([])).toEqual({ state: "absent" })
    expect(projectParkedSettledResources([line, line])).toEqual({ state: "ambiguous" })
  })

  it("replaces malformed resource markers with a fixed invalid category", () => {
    const valid = { pipe: 0, tcp: 0, timer: 0, immediate: 0, process: 0, other: 0, stdin: "open" }
    const malformed = ["unavailable", "private detail", JSON.stringify({ ...valid, pipe: 3 }),
      JSON.stringify({ ...valid, stdin: { toString: "private detail" } }), JSON.stringify({ ...valid, secret: "private detail" }),
      JSON.stringify(valid).replace('"pipe":0', '"pipe":0,"pipe":1'), "x".repeat(300)]
    for (const payload of malformed) {
      const sanitized = sanitizeParkedSettledApplyWorkerLine(PARKED_SETTLED_RESOURCES_PREFIX + payload)
      expect(sanitized).toBe(PARKED_SETTLED_RESOURCES_INVALID)
      expect(isParkedSettledWorkerMarker(sanitized)).toBe(true)
      expect(projectParkedSettledResources([sanitized])).toEqual({ state: "invalid" })
      expect(sanitized).not.toContain("private detail")
    }
  })

  it("projects the final fixed stage and disposition", () => {
    expect(projectParkedSettledShutdownStage([
      "PARKED_SETTLED_SHUTDOWN_STAGE shutdown_command started",
      "PARKED_SETTLED_SHUTDOWN_STAGE shutdown_command completed",
      "PARKED_SETTLED_SHUTDOWN_STAGE private_runtime_close started",
    ])).toEqual({ state: "exact", stage: "private_runtime_close", disposition: "started" })
  })

  it("projects only the bounded ordered shutdown stage markers", () => {
    const markers = ["PARKED_SETTLED_SHUTDOWN_STAGE apply_worker_close started",
      "PARKED_SETTLED_SHUTDOWN_STAGE apply_worker_close completed", "PARKED_SETTLED_SHUTDOWN_STAGE redis_close started",
      "PARKED_SETTLED_SHUTDOWN_STAGE redis_close completed"]
    expect(projectParkedSettledShutdownTrace(markers)).toEqual({ state: "exact", stages: [
      { stage: "apply_worker_close", disposition: "started" }, { stage: "apply_worker_close", disposition: "completed" },
      { stage: "redis_close", disposition: "started" }, { stage: "redis_close", disposition: "completed" },
    ] })
    expect(projectParkedSettledShutdownTrace([])).toEqual({ state: "not_observed", stages: [] })
    expect(projectParkedSettledShutdownTrace(["PARKED_SETTLED_SHUTDOWN_STAGE redis_close started private detail"]))
      .toEqual({ state: "invalid", stages: [] })
    expect(projectParkedSettledShutdownTrace([markers[0]!, markers[0]!])).toEqual({ state: "ambiguous", stages: [] })
    expect(projectParkedSettledShutdownTrace(Array.from({ length: PARKED_SETTLED_SHUTDOWN_STAGE_LIMIT + 1 },
      () => markers[0]!))).toEqual({ state: "ambiguous", stages: [] })
    expect(JSON.stringify(projectParkedSettledShutdownTrace(markers))).not.toContain("private")
  })

  it("projects bounded per-stage shutdown resources through a closed shape", () => {
    const resources = { pipe: 2, tcp: 0, timer: 1, immediate: 0, process: 0, other: 0,
      stdin: "ended", stdout: "open", stderr: "open" }
    const redis = `${PARKED_SETTLED_SHUTDOWN_RESOURCES_PREFIX}redis_close ${JSON.stringify(resources)}`
    const queue = `${PARKED_SETTLED_SHUTDOWN_RESOURCES_PREFIX}queue_close ${JSON.stringify(resources)}`
    const sanitized = sanitizeParkedSettledApplyWorkerLine(redis)
    expect(sanitized).toBe(redis)
    expect(isParkedSettledWorkerMarker(sanitized)).toBe(true)
    expect(projectParkedSettledShutdownResources([queue, sanitized])).toEqual({ state: "exact", samples: [
      { stage: "queue_close", resources }, { stage: "redis_close", resources },
    ] })
    expect(projectParkedSettledShutdownResources([])).toEqual({ state: "not_observed", samples: [] })
    expect(projectParkedSettledShutdownResources([redis, redis])).toEqual({ state: "ambiguous", samples: [] })
    expect(projectParkedSettledShutdownResources(Array.from({ length: PARKED_SETTLED_SHUTDOWN_STAGES.size + 1 }, () => redis)))
      .toEqual({ state: "ambiguous", samples: [] })

    const malformed = [
      `${PARKED_SETTLED_SHUTDOWN_RESOURCES_PREFIX}private_stage ${JSON.stringify(resources)}`,
      `${PARKED_SETTLED_SHUTDOWN_RESOURCES_PREFIX}redis_close ${JSON.stringify({ ...resources, privateId: "secret" })}`,
      `${PARKED_SETTLED_SHUTDOWN_RESOURCES_PREFIX}redis_close ${JSON.stringify({ ...resources, other: 3 })}`,
      `${PARKED_SETTLED_SHUTDOWN_RESOURCES_PREFIX}redis_close ${JSON.stringify({ ...resources, stdout: "open private" })}`,
      `${PARKED_SETTLED_SHUTDOWN_RESOURCES_PREFIX}redis_close {"pipe":0,"pipe":1}`,
      `${PARKED_SETTLED_SHUTDOWN_RESOURCES_PREFIX}redis_close ${"x".repeat(400)}`,
    ]
    for (const line of malformed) {
      const invalid = sanitizeParkedSettledApplyWorkerLine(line)
      expect(invalid).toBe(PARKED_SETTLED_SHUTDOWN_RESOURCES_INVALID)
      expect(isParkedSettledWorkerMarker(invalid)).toBe(true)
      expect(projectParkedSettledShutdownResources([invalid])).toEqual({ state: "invalid", samples: [] })
      expect(invalid).not.toContain("secret")
    }
  })

  it("projects only fixed labels for referenced timeout origins", () => {
    const origins = Object.fromEntries(PARKED_SETTLED_TIMEOUT_ORIGIN_LABELS.map(label => [label, 0]))
    origins.parked_fixture = 1
    const snapshot = { state: "exact", referenced: 1, observed: 1, origins, continuity: "same_timer" }
    const line = `${PARKED_SETTLED_TIMEOUT_ORIGINS_PREFIX}last_chance ${JSON.stringify(snapshot)}`
    const sanitized = sanitizeParkedSettledApplyWorkerLine(line)
    expect(sanitized).toBe(line)
    expect(isParkedSettledWorkerMarker(sanitized)).toBe(true)
    expect(projectParkedSettledTimeoutOrigins([sanitized])).toEqual({ state: "exact", samples: [
      { stage: "last_chance", snapshot },
    ] })
    expect(projectParkedSettledTimeoutOrigins([sanitized, sanitized])).toEqual({ state: "ambiguous", samples: [] })
    expect(projectParkedSettledTimeoutOrigins([])).toEqual({ state: "not_observed", samples: [] })
    const countMismatch = { state: "ambiguous", referenced: 1, observed: 0, continuity: "ambiguous",
      origins: Object.fromEntries(PARKED_SETTLED_TIMEOUT_ORIGIN_LABELS.map(label => [label, 0])) }
    const mismatchLine = `${PARKED_SETTLED_TIMEOUT_ORIGINS_PREFIX}nomination_pool_close ${JSON.stringify(countMismatch)}`
    expect(projectParkedSettledTimeoutOrigins([sanitizeParkedSettledApplyWorkerLine(mismatchLine)])).toEqual({ state: "exact", samples: [
      { stage: "nomination_pool_close", snapshot: countMismatch },
    ] })

    const malformed = [
      `${PARKED_SETTLED_TIMEOUT_ORIGINS_PREFIX}private_stage ${JSON.stringify(snapshot)}`,
      `${PARKED_SETTLED_TIMEOUT_ORIGINS_PREFIX}last_chance ${JSON.stringify({ ...snapshot, processId: "secret" })}`,
      `${PARKED_SETTLED_TIMEOUT_ORIGINS_PREFIX}last_chance ${JSON.stringify({ ...snapshot, continuity: "unknown" })}`,
      `${PARKED_SETTLED_TIMEOUT_ORIGINS_PREFIX}last_chance ${JSON.stringify({ ...snapshot, referenced: 3 })}`,
      `${PARKED_SETTLED_TIMEOUT_ORIGINS_PREFIX}last_chance ${JSON.stringify({ ...snapshot, observed: 3 })}`,
      `${PARKED_SETTLED_TIMEOUT_ORIGINS_PREFIX}last_chance {"state":"exact","referenced":1,"origins":{"other":1,"other":0}}`,
      `${PARKED_SETTLED_TIMEOUT_ORIGINS_PREFIX}last_chance ${"x".repeat(520)}`,
    ]
    for (const raw of malformed) {
      const invalid = sanitizeParkedSettledApplyWorkerLine(raw)
      expect(invalid).toBe(PARKED_SETTLED_TIMEOUT_ORIGINS_INVALID)
      expect(isParkedSettledWorkerMarker(invalid)).toBe(true)
      expect(projectParkedSettledTimeoutOrigins([invalid])).toEqual({ state: "invalid", samples: [] })
      expect(invalid).not.toContain("secret")
    }
  })

  it("sanitizes unlisted stages without retaining their value", () => {
    const sanitized = sanitizeParkedSettledApplyWorkerLine("PARKED_SETTLED_SHUTDOWN_STAGE private_detail started")
    expect(sanitized).toBe(PARKED_SETTLED_SHUTDOWN_STAGE_INVALID)
    expect(projectParkedSettledShutdownStage([sanitized])).toEqual({
      state: "invalid", stage: "unclassified", disposition: "unclassified",
    })
  })

  it("rejects an overlong marker trace as ambiguous", () => {
    const markers = Array.from({ length: PARKED_SETTLED_SHUTDOWN_STAGE_LIMIT + 1 }, () =>
      "PARKED_SETTLED_SHUTDOWN_STAGE apply_run started")
    expect(projectParkedSettledShutdownStage(markers)).toEqual({
      state: "ambiguous", stage: "unclassified", disposition: "unclassified",
    })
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

async function waitLineAfter(child: Child, expected: string, startLineCount: number, timeoutMs = 30_000): Promise<string> {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const line = child.lines.slice(startLineCount).find(value => value === expected || value.startsWith(`${expected} `))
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

const FIXTURE_JOIN_OUTCOMES = ["no_child", "graceful", "nonzero", "signaled", "forced_timeout", "forced_timeout_unconfirmed"] as const
type FixtureJoinOutcome = typeof FIXTURE_JOIN_OUTCOMES[number]

function fixtureJoinOutcome(child: Child): Exclude<FixtureJoinOutcome, "no_child" | "forced_timeout" | "forced_timeout_unconfirmed"> {
  if (child.signalCode !== null) return "signaled"
  return child.exitCode === 0 ? "graceful" : "nonzero"
}

type FixtureStopOptions = Readonly<{
  closeInput?: boolean
  timeoutMs?: number
  requireGraceful?: boolean
  onOutcome?: (outcome: FixtureJoinOutcome) => void
}>

function reportFixtureJoinOutcome(options: FixtureStopOptions, outcome: FixtureJoinOutcome): void {
  try { options.onOutcome?.(outcome) } catch { /* Diagnostics cannot affect cleanup. */ }
}

async function stopFixture(child: Child | undefined, options: FixtureStopOptions = {}): Promise<void> {
  if (!child) {
    reportFixtureJoinOutcome(options, "no_child")
    return
  }
  if (exited(child)) {
    const outcome = fixtureJoinOutcome(child)
    reportFixtureJoinOutcome(options, outcome)
    if (options.requireGraceful && outcome !== "graceful") throw new Error(`Fixture exited without a clean status: ${outcome}`)
    return
  }
  if (options.closeInput && child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end("shutdown\n")
  else child.stdin?.write("shutdown\n")
  if (!await waitExit(child, options.timeoutMs ?? 10_000)) {
    child.kill("SIGKILL")
    if (!await waitExit(child, 1_000)) {
      reportFixtureJoinOutcome(options, "forced_timeout_unconfirmed")
      throw new Error("Fixture did not shut down cleanly")
    }
    reportFixtureJoinOutcome(options, "forced_timeout")
    if (options.requireGraceful) throw new Error("Fixture required a forced shutdown")
    return
  }
  const outcome = fixtureJoinOutcome(child)
  reportFixtureJoinOutcome(options, outcome)
  if (outcome === "signaled") {
    if (options.requireGraceful) throw new Error(`Fixture exited without a clean status: ${outcome}`)
    throw new Error(`Fixture exited with nonzero status; child=${JSON.stringify(childSummary(child))}`)
  }
  if (outcome === "nonzero") {
    if (options.requireGraceful) throw new Error(`Fixture exited without a clean status: ${outcome}`)
    throw new Error(`Fixture exited with nonzero status; child=${JSON.stringify(childSummary(child))}`)
  }
}

function spawnParkedSettledCommandParser(): Child {
  const parserUrl = pathToFileURL(resolve(workerCwd, "src/queue/application-task-full-loop.parked-settled-apply-observation.fixture.mjs")).href
  const childCode = `const { readParkedSettledCommand } = await import(${JSON.stringify(parserUrl)}); process.stdout.write(await readParkedSettledCommand(process.stdin))`
  const child = spawn(process.execPath, ["--input-type=module", "-e", childCode], {
    cwd: workerCwd,
    stdio: ["pipe", "pipe", "pipe"],
  }) as Child
  Object.defineProperties(child, { lines: { value: [] }, errors: { value: [] }, runtimeObservationLines: { value: [] } })
  return child
}

function spawnPausedStdinShutdownProbe(): Child {
  const code = "process.stdout.write('PROBE_READY\\n'); process.stdin.setEncoding('utf8'); "
    + "process.stdin.on('data', () => { process.stdin.pause(); process.stdout.write('PROBE_SHUTDOWN_PAUSED\\n') })"
  return spawn(process.execPath, ["-e", code], { stdio: ["pipe", "pipe", "pipe"] }) as Child
}

function waitChildOutput(child: Child, expected: string, timeoutMs: number): Promise<string> {
  return new Promise((resolveOutput, rejectOutput) => {
    let output = ""
    const finish = (callback: () => void) => {
      clearTimeout(timer)
      child.stdout?.off("data", onData)
      child.off("exit", onExit)
      child.off("error", onError)
      callback()
    }
    const onData = (chunk: unknown) => {
      output += String(chunk)
      if (output.includes(expected)) finish(() => resolveOutput(output))
    }
    const onExit = () => finish(() => rejectOutput(new Error("parser_child_exited_before_output")))
    const onError = () => finish(() => rejectOutput(new Error("parser_child_output_failed")))
    const timer = setTimeout(() => finish(() => rejectOutput(new Error("parser_child_output_timeout"))), timeoutMs)
    child.stdout?.setEncoding("utf8")
    child.stdout?.on("data", onData)
    child.once("exit", onExit)
    child.once("error", onError)
  })
}

describe("fixture process join semantics", () => {
  it("uses the production parked parser and joins after ending its command input", async () => {
    const child = spawnParkedSettledCommandParser(), outcomes: FixtureJoinOutcome[] = []
    try {
      const output = waitChildOutput(child, "shutdown", 5_000)
      child.stdin?.write("shutdown\n")
      await expect(output).resolves.toBe("shutdown")
      expect(exited(child)).toBe(false)
      await expect(stopFixture(child, { closeInput: true, requireGraceful: true, timeoutMs: 5_000,
        onOutcome: outcome => outcomes.push(outcome) })).resolves.toBeUndefined()
      expect(outcomes).toEqual(["graceful"])
      expect(child.exitCode).toBe(0)
      expect(child.signalCode).toBeNull()
    } finally {
      if (!exited(child)) { child.kill("SIGKILL"); await waitExit(child, 1_000) }
    }
  })

  it("joins after a shutdown handler pauses stdin when the parent ends the input", async () => {
    const child = spawnPausedStdinShutdownProbe(), output: string[] = [], outcomes: FixtureJoinOutcome[] = []
    child.stdout?.setEncoding("utf8")
    child.stdout?.on("data", chunk => output.push(String(chunk)))
    try {
      await expect(waitChildOutput(child, "PROBE_READY", 5_000)).resolves.toContain("PROBE_READY")
      const paused = waitChildOutput(child, "PROBE_SHUTDOWN_PAUSED", 5_000)
      await expect(stopFixture(child, { closeInput: true, requireGraceful: true, timeoutMs: 5_000,
        onOutcome: outcome => outcomes.push(outcome) })).resolves.toBeUndefined()
      await expect(paused).resolves.toContain("PROBE_SHUTDOWN_PAUSED")
      expect(output.join("")).toContain("PROBE_SHUTDOWN_PAUSED")
      expect(outcomes).toEqual(["graceful"])
      expect(child.exitCode).toBe(0)
      expect(child.signalCode).toBeNull()
    } finally {
      if (!exited(child)) { child.kill("SIGKILL"); await waitExit(child, 1_000) }
    }
  })

  it("does not report a forced child exit as a graceful join", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000)"], {
      stdio: ["pipe", "ignore", "ignore"],
    }) as Child
    const outcomes: FixtureJoinOutcome[] = []
    await expect(stopFixture(child, { closeInput: true, requireGraceful: true, timeoutMs: 2_000,
      onOutcome: outcome => outcomes.push(outcome) }))
      .rejects.toThrow("Fixture required a forced shutdown")
    expect(outcomes).toEqual(["forced_timeout"])
    expect(child.exitCode).toBeNull()
    expect(child.signalCode).toBe("SIGKILL")
  })

  it("distinguishes nonzero and signaled exits with fixed outcomes", async () => {
    const nonzero = spawn(process.execPath, ["-e", "process.exit(3)"], { stdio: ["pipe", "ignore", "ignore"] }) as Child
    await expect(waitExit(nonzero, 2_000)).resolves.toBe(true)
    const nonzeroOutcomes: FixtureJoinOutcome[] = []
    await expect(stopFixture(nonzero, { requireGraceful: true, onOutcome: outcome => nonzeroOutcomes.push(outcome) }))
      .rejects.toThrow("Fixture exited without a clean status: nonzero")
    expect(nonzeroOutcomes).toEqual(["nonzero"])

    const signaled = { exitCode: null, signalCode: "SIGTERM", stdin: undefined } as unknown as Child
    const signaledOutcomes: FixtureJoinOutcome[] = []
    await expect(stopFixture(signaled, { requireGraceful: true, onOutcome: outcome => signaledOutcomes.push(outcome) }))
      .rejects.toThrow("Fixture exited without a clean status: signaled")
    expect(signaledOutcomes).toEqual(["signaled"])

    const genericSignaledEmitter = new EventEmitter()
    const genericSignaledState = { exitCode: null as number | null, signalCode: null as string | null }
    const genericSignaled = Object.assign(genericSignaledEmitter, {
      lines: [],
      errors: [],
      runtimeObservationLines: [],
      stdin: { destroyed: false, writableEnded: false, write: () => {
        setTimeout(() => {
          genericSignaledState.signalCode = "SIGTERM"
          genericSignaledEmitter.emit("exit", null, "SIGTERM")
        }, 0)
        return true
      } },
    }) as unknown as Child
    Object.defineProperties(genericSignaled, {
      exitCode: { configurable: true, get: () => genericSignaledState.exitCode },
      signalCode: { configurable: true, get: () => genericSignaledState.signalCode },
    })
    const genericOutcomes: FixtureJoinOutcome[] = []
    await expect(stopFixture(genericSignaled, { onOutcome: outcome => genericOutcomes.push(outcome) }))
      .rejects.toThrow("Fixture exited with nonzero status; child=")
    expect(genericOutcomes).toEqual(["signaled"])
  })
})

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
  const { POST } = await import("@/app/api/internal/agent-runtime/reviewed-fill/route")
  const route = "/api/internal/agent-runtime/reviewed-fill"
  const droppedOutboxes = new Set<string>()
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
      const target = outboxId && outboxId === reviewedTargetOutboxId ? reviewedTargetScope : null
      const targetOutbox = target && outboxId ? await testDb.agentOutbox.findUnique({ where: { id: outboxId }, select: { aggregateId: true, payload: true } }) : null
      const targetPayload = jsonRecord(targetOutbox?.payload)
      const exactTarget = Boolean(target && targetOutbox?.aggregateId === target.sessionId && targetPayload
        && targetPayload.schemaVersion === "agent-harness.v2.reviewed-fill-handoff.v1" && targetPayload.userId === target.userId
        && targetPayload.sessionId === target.sessionId && targetPayload.predecessorTurnId === target.predecessorTurnId
        && targetPayload.applicationTaskId === target.applicationTaskId && typeof targetPayload.approvalId === "string"
        && targetPayload.approvalId === target.approvalId)
      if (exactTarget && outboxId && (reviewedBridgeUnavailable || (holdReviewedRetry && droppedOutboxes.has(outboxId)))) {
        if (reviewedBridgeAttempts.length < 256) reviewedBridgeAttempts.push({ outboxId, status: null, lost: false, unavailable: true })
        outgoing.writeHead(503).end()
        return
      }
      if (exactTarget && target && turnQueue && !(await turnQueue.isPaused())) {
        const predecessor = await testDb.agentTurn.findFirst({ where: { id: target.predecessorTurnId, userId: target.userId,
          sessionId: target.sessionId }, select: { status: true } })
        if (predecessor?.status === "completed") {
          await turnQueue.pause()
          reviewedQueuePaused = true
        }
      }
      const secret = incoming.headers["x-agent-worker-secret"]
      const response = await POST(new NextRequest(`http://localhost${route}`, {
        method: "POST", body: rawBody, headers: { "content-type": "application/json", "x-agent-worker-secret": typeof secret === "string" ? secret : "" },
      }))
      const body = await response.text()
      const status = response.status === 200 ? jsonString(JSON.parse(body), "status") ?? null : null
      const owner = status === "queued" && outboxId
        ? await testDb.agentOutbox.findUnique({ where: { id: outboxId }, select: { aggregateId: true } }) : null
      const dropAcknowledgement = Boolean(status === "queued" && outboxId && !droppedOutboxes.has(outboxId)
        && (exactTarget || owner?.aggregateId === `full-loop-reviewed-session-${runId}-positive`))
      if (dropAcknowledgement && outboxId) droppedOutboxes.add(outboxId)
      const lost = dropAcknowledgement
      if (outboxId && reviewedBridgeAttempts.length < 256) reviewedBridgeAttempts.push({ outboxId, status, lost })
      if (lost) { outgoing.destroy(); return }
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

const SUBMISSION_TERMINAL_DIAGNOSTIC_EVENTS = [
  "submission_queued", "submission_execution_started", "submission_execution_settled", "submission_terminal_observed",
] as const
type SubmissionTerminalDiagnosticScope = Readonly<{
  applicationTaskId: string; userId: string; jobId: string; sessionId: string; fillTurnId: string
  workerTaskId: string; approvalId: string; constraintHash: unknown
}>
type SubmissionTerminalDiagnosticInput = Readonly<{
  scope: SubmissionTerminalDiagnosticScope
  task: { status: unknown; checkpoint: unknown; workerTaskId: unknown; error: unknown } | null
  rootExecution?: SubmissionRootExecutionDiagnosticInput
  expectedWorkerTaskId: string
  attempts: readonly { state: unknown; responseRef: unknown; errorCode: unknown }[]
  events: readonly { type: unknown; actor: unknown; data: unknown }[]
  eventsTruncated: boolean
  queue: SubmissionTerminalQueueObservation
  expectedSubmitOutboxId?: string
  submitOutboxRows: readonly SubmissionTerminalOutboxRow[] | null
}>
type SubmissionRootExecutionDiagnosticInput = Readonly<{
  turns: readonly { id: unknown; userId: unknown; sessionId: unknown; rootTaskId: unknown; status: unknown; error: unknown }[]
  roots: readonly { id: unknown; rootTaskId: unknown; sessionId: unknown; turnId: unknown; parentTaskId: unknown;
    role: unknown; taskType: unknown; status: unknown; failureReason: unknown; attemptCount: unknown }[]
  steps: readonly { taskId: unknown; sessionId: unknown; turnId: unknown; status: unknown; errorCode: unknown }[]
  events: readonly { taskId: unknown; sessionId: unknown; turnId: unknown; correlationId: unknown; type: unknown; actor: unknown;
    payloadTurnId: unknown; payloadTaskId: unknown; errorCode: unknown }[]
  eventsTruncated: boolean
}>
type SubmissionTerminalOutboxRow = Readonly<{
  id: unknown; topic: unknown; aggregateId: unknown; idempotencyKey: unknown; payload: unknown
  publishedAt: unknown; attemptCount: unknown; lastError: unknown; ownerUserId: unknown
}>
type SubmissionTerminalDispatchProjection = Readonly<{
  row: "not_attempted" | "unavailable" | "missing" | "ambiguous" | "mismatch" | "exact"
  publication: "unavailable" | "unpublished" | "published" | "invalid"
  attemptCount: string
  errorCategory: "unavailable" | "none" | "other" | SafeSubmitOutboxErrorCategory
}>
type SubmissionTerminalQueueObservation =
  | { kind: "not_attempted"; reason: "worker_task_mismatch" | "queue_unavailable" }
  | { kind: "missing" | "job_id_mismatch" | "job_lookup_failed" | "job_lookup_timeout" | "state_lookup_failed" | "state_lookup_timeout" }
  | { kind: "exact_job"; state: unknown; attemptsMade: unknown; attemptsStarted: unknown }
type SubmissionTerminalQueueJob = Readonly<{
  id?: string; attemptsMade: unknown; attemptsStarted: unknown; getState(): Promise<unknown>
}>
type SubmissionTerminalQueueReader = Readonly<{ getJob(id: string): Promise<SubmissionTerminalQueueJob | undefined> }>
async function observeSubmissionTerminalQueue(queue: SubmissionTerminalQueueReader | undefined, workerTaskMatches: boolean,
  expectedWorkerTaskId: string, timeoutMs = 1_000): Promise<SubmissionTerminalQueueObservation> {
  if (!workerTaskMatches) return { kind: "not_attempted", reason: "worker_task_mismatch" }
  if (!queue) return { kind: "not_attempted", reason: "queue_unavailable" }
  let stage: "job_lookup" | "state_lookup" = "job_lookup"
  let timer: ReturnType<typeof setTimeout> | undefined
  const lookup = (async (): Promise<SubmissionTerminalQueueObservation> => {
    try {
      const job = await queue.getJob(expectedWorkerTaskId)
      if (!job) return { kind: "missing" }
      if (job.id !== expectedWorkerTaskId) return { kind: "job_id_mismatch" }
      stage = "state_lookup"
      return { kind: "exact_job", state: await job.getState(), attemptsMade: job.attemptsMade,
        attemptsStarted: job.attemptsStarted }
    } catch {
      return { kind: stage === "job_lookup" ? "job_lookup_failed" : "state_lookup_failed" }
    }
  })()
  try {
    return await Promise.race([lookup, new Promise<SubmissionTerminalQueueObservation>(resolveQueueDeadline => {
      timer = setTimeout(() => resolveQueueDeadline({ kind: stage === "job_lookup" ? "job_lookup_timeout" : "state_lookup_timeout" }), timeoutMs)
      timer.unref?.()
    })])
  } finally { if (timer) clearTimeout(timer) }
}
function exactSubmissionDiagnosticEvent(event: SubmissionTerminalDiagnosticInput["events"][number],
  scope: SubmissionTerminalDiagnosticScope, type: typeof SUBMISSION_TERMINAL_DIAGNOSTIC_EVENTS[number]): boolean {
  const data = jsonRecord(event.data)
  if (!data || event.type !== type) return false
  const identity = { applicationTaskId: scope.applicationTaskId, userId: scope.userId, jobId: scope.jobId,
    sessionId: scope.sessionId, fillTurnId: scope.fillTurnId, workerTaskId: scope.workerTaskId,
    approvalId: scope.approvalId, constraintHash: scope.constraintHash }
  if (!Object.entries(identity).every(([key, value]) => data[key] === value)) return false
  if (type === "submission_queued") return event.actor === "user"
    && isDeepStrictEqual(data, { ...identity, receiptId: scope.approvalId })
  if (event.actor !== "worker") return false
  if (type === "submission_execution_started" || type === "submission_execution_settled") {
    return typeof data.executionId === "string" && data.executionId.length > 0
      && Object.keys(data).sort().join(",") === ["applicationTaskId", "approvalId", "constraintHash", "executionId",
        "fillTurnId", "jobId", "sessionId", "userId", "workerTaskId"].sort().join(",")
  }
  const terminalKeys = [...Object.keys(identity), "receiptId", "terminalState", "attemptsMade", "attempts"].sort()
  return type === "submission_terminal_observed" && Object.keys(data).sort().join(",") === terminalKeys.join(",")
    && data.receiptId === scope.approvalId && (data.terminalState === "completed" || data.terminalState === "failed")
    && Number.isSafeInteger(data.attemptsMade) && Number.isSafeInteger(data.attempts) && Number(data.attemptsMade) >= 0
    && Number(data.attempts) >= 1 && (data.terminalState !== "failed" || Number(data.attemptsMade) >= Number(data.attempts))
}
function expectedSubmissionDispatchIds(scope: SubmissionTerminalDiagnosticScope) {
  const digest = createHash("sha256").update(JSON.stringify([scope.applicationTaskId, scope.fillTurnId, scope.approvalId]) ?? "").digest("hex")
  return { workerTaskId: `apply-submit-${digest}`, idempotencyKey: `application-submit:${digest}`,
    outboxId: `application-submit-outbox-${digest}` }
}
function exactSubmissionDispatchPayload(payload: unknown, scope: SubmissionTerminalDiagnosticScope,
  workerTaskId: string): boolean {
  if (typeof scope.constraintHash !== "string" || !/^[a-f0-9]{64}$/.test(scope.constraintHash)) return false
  const intent = jsonRecord(payload)
  const intentKeys = ["applicationTaskId", "userId", "jobId", "sessionId", "fillTurnId", "receiptId", "constraintHash",
    "workerTaskId", "submitPayload"].sort()
  if (!intent || Object.keys(intent).sort().join(",") !== intentKeys.join(",")) return false
  const identity: ApplyTaskSubmitIdentity = { applicationTaskId: scope.applicationTaskId, userId: scope.userId, jobId: scope.jobId,
    sessionId: scope.sessionId, fillTurnId: scope.fillTurnId, receiptId: scope.approvalId, constraintHash: scope.constraintHash }
  const submitted = jsonRecord(intent.submitPayload)
  if (!submitted || !matchesApplyTaskSubmitPayload(submitted, identity)) return false
  const submittedKeys = ["applicationTaskId", "jobId", "userId", "applyUrl", "personaId", "resumePath", "operation", "sessionId",
    "fillTurnId", "receiptId", "constraintHash"]
  if (submitted.coverLetterPath !== undefined) submittedKeys.push("coverLetterPath")
  if (submitted.dryRun !== undefined) submittedKeys.push("dryRun")
  return Object.keys(submitted).sort().join(",") === submittedKeys.sort().join(",")
    && intent.applicationTaskId === scope.applicationTaskId && intent.userId === scope.userId
    && intent.jobId === scope.jobId && intent.sessionId === scope.sessionId && intent.fillTurnId === scope.fillTurnId
    && intent.receiptId === scope.approvalId && intent.constraintHash === scope.constraintHash
    && intent.workerTaskId === workerTaskId
}
function projectSubmissionTerminalDispatch(input: Pick<SubmissionTerminalDiagnosticInput,
  "scope" | "expectedWorkerTaskId" | "expectedSubmitOutboxId" | "submitOutboxRows">): SubmissionTerminalDispatchProjection {
  const hidden = (row: SubmissionTerminalDispatchProjection["row"]): SubmissionTerminalDispatchProjection => ({
    row, publication: "unavailable", attemptCount: "unavailable", errorCategory: "unavailable",
  })
  if (input.expectedSubmitOutboxId === undefined) return hidden("not_attempted")
  const ids = expectedSubmissionDispatchIds(input.scope)
  if (input.expectedSubmitOutboxId !== ids.outboxId || input.expectedWorkerTaskId !== ids.workerTaskId) return hidden("mismatch")
  if (input.submitOutboxRows === null) return hidden("unavailable")
  if (input.submitOutboxRows.length === 0) return hidden("missing")
  if (input.submitOutboxRows.length !== 1) return hidden("ambiguous")
  const row = input.submitOutboxRows[0]!
  if (row.id !== ids.outboxId || row.topic !== "application.submit.dispatch" || row.aggregateId !== input.scope.sessionId
    || row.ownerUserId !== input.scope.userId || row.idempotencyKey !== ids.idempotencyKey
    || !exactSubmissionDispatchPayload(row.payload, input.scope, input.expectedWorkerTaskId)) return hidden("mismatch")
  const publication = row.publishedAt === null ? "unpublished"
    : row.publishedAt instanceof Date && Number.isFinite(row.publishedAt.getTime()) ? "published" : "invalid"
  return { row: "exact", publication, attemptCount: smallCount(row.attemptCount),
    errorCategory: diagnosticSubmitOutboxErrorCategory(row.lastError) }
}
function projectSubmissionTerminalTimeout(input: SubmissionTerminalDiagnosticInput) {
  const taskStates = new Set(["discovered", "queued", "waiting_for_authorization", "filling", "submission_uncertain",
    "submitted", "failed", "cancelled"])
  const checkpoints = new Set(["form_filled", "browser_active", "submission_request_started", "submission_uncertain",
    "submission_verified", "turn_stopped_before_submit", "execution_failed", "worker_failed"])
  const attemptStates = new Set(["reserved", "submitted", "failed"])
  const queueStates = new Set(["waiting", "active", "delayed", "completed", "failed", "paused", "waiting-children", "prioritized"])
  const attempt = input.attempts.length === 1 ? input.attempts[0] : undefined
  const queue = input.queue
  const executionIds = (type: "submission_execution_started" | "submission_execution_settled") => input.events
    .filter(event => exactSubmissionDiagnosticEvent(event, input.scope, type))
    .map(event => jsonRecord(event.data)?.executionId).filter((value): value is string => typeof value === "string")
  const startedIds = executionIds("submission_execution_started"), settledIds = executionIds("submission_execution_settled")
  const executionPair = input.eventsTruncated ? "ambiguous"
    : startedIds.length === 0 && settledIds.length === 0 ? "none"
      : startedIds.length === 1 && settledIds.length === 1 ? startedIds[0] === settledIds[0] ? "exact" : "mismatch"
        : startedIds.length === 1 && settledIds.length === 0 ? "started_only"
          : startedIds.length === 0 && settledIds.length === 1 ? "settled_only" : "ambiguous"
  return {
    task: { row: input.task ? "exact" : "missing", status: diagnosticState(input.task?.status, taskStates, "missing"),
      checkpoint: diagnosticState(input.task?.checkpoint, checkpoints, "missing"),
      errorCode: diagnosticSubmissionErrorCode(input.task?.error),
      workerTaskMatches: input.task?.workerTaskId === input.expectedWorkerTaskId },
    rootExecution: projectSubmissionRootExecution(input.scope, input.rootExecution),
    attempt: { rows: diagnosticCount(input.attempts.length),
      state: input.attempts.length === 1 ? diagnosticState(attempt?.state, attemptStates, "missing") : "unavailable",
      responseRefPresent: Boolean(attempt?.responseRef), errorCode: diagnosticMachineErrorCode(attempt?.errorCode) ?? "none" },
    events: Object.fromEntries(SUBMISSION_TERMINAL_DIAGNOSTIC_EVENTS.map(type => [type, input.eventsTruncated ? "ambiguous"
      : diagnosticCount(input.events.filter(event => exactSubmissionDiagnosticEvent(event, input.scope, type)).length)])),
    executionPair,
    submitDispatch: projectSubmissionTerminalDispatch(input),
    queue: queue.kind === "exact_job" ? { lookup: "exact_job", state: diagnosticState(queue.state, queueStates, "missing"),
      attemptsMade: smallCount(queue.attemptsMade), attemptsStarted: smallCount(queue.attemptsStarted), exactJob: true }
      : { lookup: queue.kind, state: "unavailable", ...(queue.kind === "not_attempted" ? { reason: queue.reason } : {}), exactJob: false },
  }
}

function projectSubmissionRootExecution(scope: SubmissionTerminalDiagnosticScope, input?: SubmissionRootExecutionDiagnosticInput) {
  const unavailable = { turn: "unavailable", turnErrorCode: "none", root: "unavailable", rootFailureReasonCode: "none",
    rootAttempts: "unavailable", rootSteps: "unavailable", recentSteps: [], terminalEvents: "unavailable" }
  if (!input) return unavailable
  if (input.turns.length !== 1) return { ...unavailable, turn: input.turns.length === 0 ? "missing" : "ambiguous" }
  const turn = input.turns[0]!
  if (turn.id !== scope.fillTurnId || turn.userId !== scope.userId || turn.sessionId !== scope.sessionId) {
    return { ...unavailable, turn: "mismatch" }
  }
  const turnState = diagnosticState(turn.status, new Set(["queued", "in_progress", "waiting_for_user", "waiting_for_approval",
    "waiting_for_dependency", "completed", "failed", "interrupted", "cancelled"]), "missing")
  const rootId = typeof turn.rootTaskId === "string" && turn.rootTaskId.length > 0 ? turn.rootTaskId : null
  if (!rootId) return { ...unavailable, turn: turnState, turnErrorCode: diagnosticMachineErrorCode(turn.error) ?? "none", root: "missing" }
  if (input.roots.length !== 1) return { ...unavailable, turn: turnState, turnErrorCode: diagnosticMachineErrorCode(turn.error) ?? "none",
    root: input.roots.length === 0 ? "missing" : "ambiguous" }
  const root = input.roots[0]!
  if (root.id !== rootId || root.rootTaskId !== rootId || root.sessionId !== scope.sessionId || root.turnId !== scope.fillTurnId
    || root.parentTaskId !== null || root.role !== "orchestrator" || root.taskType !== "root") {
    return { ...unavailable, turn: turnState, turnErrorCode: diagnosticMachineErrorCode(turn.error) ?? "none", root: "mismatch" }
  }
  const exactSteps = input.steps.filter(step => step.taskId === rootId && step.sessionId === scope.sessionId && step.turnId === scope.fillTurnId)
  const eventCandidates = input.events.filter(event => event.taskId === rootId && event.sessionId === scope.sessionId && event.turnId === scope.fillTurnId
    && (event.type === "turn.failed" || event.type === "turn.completed") && event.actor === "orchestrator")
  const exactEvents = eventCandidates.filter(event => event.correlationId === scope.fillTurnId
    && event.payloadTurnId === scope.fillTurnId && event.payloadTaskId === rootId)
  const terminalEvent = input.eventsTruncated ? "ambiguous" : exactEvents.length === 0 ? "none"
    : exactEvents.length > 1 ? "ambiguous" : eventCandidates.length !== exactEvents.length ? "mismatch" : "one"
  const terminalErrorCode = terminalEvent === "one" ? diagnosticMachineErrorCode(exactEvents[0]?.errorCode) ?? "none" : "none"
  const rootStates = new Set(["queued", "running", "waiting", "completed", "failed", "interrupted", "cancelled"])
  const stepStates = new Set(["streaming", "waiting_for_tool", "waiting_for_approval", "waiting_for_user", "completed", "failed", "interrupted"])
  return {
    turn: turnState,
    turnErrorCode: diagnosticMachineErrorCode(turn.error) ?? "none",
    root: diagnosticState(root.status, rootStates, "missing"),
    rootFailureReasonCode: diagnosticMachineErrorCode(root.failureReason) ?? "none",
    rootAttempts: smallCount(root.attemptCount),
    rootSteps: exactSteps.length >= 3 ? "multiple" : diagnosticCount(exactSteps.length),
    recentSteps: exactSteps.slice(0, 3).map(step => ({ status: diagnosticState(step.status, stepStates, "missing"),
      errorCode: diagnosticMachineErrorCode(step.errorCode) ?? "none" })),
    terminalEvents: terminalEvent === "one" ? `${exactEvents[0]!.type === "turn.failed" ? "failed" : "completed"}:${terminalErrorCode}` : terminalEvent,
  }
}

async function submissionTerminalTimeoutCheckpoint(expected: {
  taskId: string; userId: string; jobId: string; sessionId: string; fillTurnId: string; workerTaskId: string; approvalId: string
  constraintHash: unknown; submitOutboxId?: string
}) {
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined
  try {
    const snapshot = await Promise.race([
      (async () => {
        const rows = await testDb.$transaction(async tx => {
          await tx.$executeRaw`SET LOCAL statement_timeout = '1500ms'`
          const [task, attempts, events, submitOutboxRows] = await Promise.all([
            tx.applicationTask.findFirst({ where: { id: expected.taskId, userId: expected.userId, jobId: expected.jobId,
              sessionId: expected.sessionId, fillTurnId: expected.fillTurnId },
              select: { status: true, checkpoint: true, workerTaskId: true, error: true } }),
            tx.submissionAttempt.findMany({ where: { receiptId: expected.approvalId, userId: expected.userId, jobId: expected.jobId },
              select: { state: true, responseRef: true, errorCode: true }, take: 2 }),
            tx.applicationTaskEvent.findMany({ where: { taskId: expected.taskId, type: { in: [...SUBMISSION_TERMINAL_DIAGNOSTIC_EVENTS] } },
              select: { type: true, actor: true, data: true }, orderBy: { createdAt: "desc" }, take: 101 }),
            expected.submitOutboxId === undefined ? Promise.resolve(null) : tx.$queryRaw<SubmissionTerminalOutboxRow[]>`
              SELECT outbox."id", outbox."topic", outbox."aggregateId", outbox."idempotencyKey", outbox."payload",
                outbox."publishedAt", outbox."attemptCount", outbox."lastError", session."userId" AS "ownerUserId"
              FROM "agent_outbox" AS outbox
              LEFT JOIN "agent_sessions" AS session ON session."id" = outbox."aggregateId"
              WHERE outbox."id" = ${expected.submitOutboxId}
              LIMIT 2`,
          ])
          const turns = await tx.agentTurn.findMany({ where: { id: expected.fillTurnId, userId: expected.userId, sessionId: expected.sessionId },
            select: { id: true, userId: true, sessionId: true, rootTaskId: true, status: true, error: true }, take: 2 })
          const rootId = turns.length === 1 && typeof turns[0]?.rootTaskId === "string" ? turns[0].rootTaskId : null
          const [roots, steps, terminalEvents] = rootId ? await Promise.all([
            tx.subAgentTask.findMany({ where: { id: rootId, rootTaskId: rootId, sessionId: expected.sessionId, turnId: expected.fillTurnId,
              parentTaskId: null, role: "orchestrator", taskType: "root" }, select: { id: true, rootTaskId: true, sessionId: true, turnId: true,
              parentTaskId: true, role: true, taskType: true, status: true, failureReason: true, attemptCount: true }, take: 2 }),
            tx.agentStep.findMany({ where: { taskId: rootId, sessionId: expected.sessionId, turnId: expected.fillTurnId },
              orderBy: { ordinal: "desc" }, select: { taskId: true, sessionId: true, turnId: true, status: true, errorCode: true }, take: 3 }),
            tx.$queryRaw<{ taskId: string; sessionId: string; turnId: string; correlationId: string; type: string; actor: string;
              payloadTurnId: string | null; payloadTaskId: string | null; errorCode: string | null }[]>`
              SELECT "taskId", "sessionId", "turnId", "correlationId", "type", "actor",
                "payload"->>'turnId' AS "payloadTurnId", "payload"->>'taskId' AS "payloadTaskId",
                "payload"->>'errorCode' AS "errorCode"
              FROM "agent_events" WHERE "sessionId" = ${expected.sessionId} AND "turnId" = ${expected.fillTurnId}
                AND "taskId" = ${rootId} AND "type" IN ('turn.failed', 'turn.completed')
              ORDER BY "sequence" DESC LIMIT 4`,
          ]) : [[], [], []]
          return { task, attempts, events, submitOutboxRows, rootExecution: { turns, roots, steps, events: terminalEvents,
            eventsTruncated: terminalEvents.length > 3 } }
        }, { maxWait: 500, timeout: 2_500 })
        const workerTaskMatches = rows.task?.workerTaskId === expected.workerTaskId
        const queueRead = await observeSubmissionTerminalQueue(applyQueue, workerTaskMatches, expected.workerTaskId)
        return projectSubmissionTerminalTimeout({ scope: { applicationTaskId: expected.taskId, userId: expected.userId,
          jobId: expected.jobId, sessionId: expected.sessionId, fillTurnId: expected.fillTurnId,
          workerTaskId: expected.workerTaskId, approvalId: expected.approvalId, constraintHash: expected.constraintHash },
          task: rows.task, rootExecution: rows.rootExecution, expectedWorkerTaskId: expected.workerTaskId, attempts: rows.attempts,
          events: rows.events.slice(0, 100), eventsTruncated: rows.events.length > 100,
          queue: queueRead, expectedSubmitOutboxId: expected.submitOutboxId, submitOutboxRows: rows.submitOutboxRows })
      })(),
      new Promise<null>(resolveDeadline => {
        deadlineTimer = setTimeout(() => resolveDeadline(null), 4_000)
        deadlineTimer.unref?.()
      }),
    ])
    return snapshot ?? { state: "unavailable" as const }
  } catch {
    return { state: "unavailable" as const }
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer)
  }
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
  submitOutboxId?: string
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
  const checkpoint = await submissionTerminalTimeoutCheckpoint(expected)
  throw new Error(`Timed out waiting for one exact Worker submission terminal proof; count=${latestCount}; checkpoint=${JSON.stringify(checkpoint)}`)
}

describe("submission terminal timeout checkpoint", () => {
  it("classifies bounded exact queue observations without exposing lookup errors", async () => {
    const workerTaskId = "private-worker"
    const getJob = vi.fn(async () => ({ id: workerTaskId, attemptsMade: 2, attemptsStarted: 2,
      getState: async () => "active" }))
    expect(await observeSubmissionTerminalQueue({ getJob }, true, workerTaskId)).toEqual({ kind: "exact_job", state: "active",
      attemptsMade: 2, attemptsStarted: 2 })
    expect(await observeSubmissionTerminalQueue({ getJob: async () => undefined }, true, workerTaskId)).toEqual({ kind: "missing" })
    expect(await observeSubmissionTerminalQueue({ getJob: async () => ({ id: "other-worker", attemptsMade: 1, attemptsStarted: 1,
      getState: async () => "active" }) }, true, workerTaskId)).toEqual({ kind: "job_id_mismatch" })
    const lookupError = await observeSubmissionTerminalQueue({ getJob: async () => { throw new Error("private lookup error") } }, true,
      workerTaskId)
    expect(lookupError).toEqual({ kind: "job_lookup_failed" })
    expect(JSON.stringify(lookupError)).not.toContain("private")
    const stateError = await observeSubmissionTerminalQueue({ getJob: async () => ({ id: workerTaskId, attemptsMade: 1, attemptsStarted: 1,
      getState: async () => { throw new Error("private state error") } }) }, true, workerTaskId)
    expect(stateError).toEqual({ kind: "state_lookup_failed" })
    expect(JSON.stringify(stateError)).not.toContain("private")
    expect(await observeSubmissionTerminalQueue({ getJob: () => new Promise<SubmissionTerminalQueueJob | undefined>(() => {}) }, true, workerTaskId, 1))
      .toEqual({ kind: "job_lookup_timeout" })
    expect(await observeSubmissionTerminalQueue({ getJob: async () => ({ id: workerTaskId, attemptsMade: 1, attemptsStarted: 1,
      getState: () => new Promise(() => {}) }) }, true, workerTaskId, 1)).toEqual({ kind: "state_lookup_timeout" })
    const skipped = vi.fn(async () => undefined)
    expect(await observeSubmissionTerminalQueue({ getJob: skipped }, false, workerTaskId)).toEqual({ kind: "not_attempted",
      reason: "worker_task_mismatch" })
    expect(skipped).not.toHaveBeenCalled()
    expect(await observeSubmissionTerminalQueue(undefined, true, workerTaskId)).toEqual({ kind: "not_attempted",
      reason: "queue_unavailable" })
  })

  it("keeps exact progress while dropping IDs and raw error data", () => {
    const scope = { applicationTaskId: "private-task", userId: "private-user", jobId: "private-job", sessionId: "private-session",
      fillTurnId: "private-turn", workerTaskId: "private-worker", approvalId: "private-approval", constraintHash: "private-hash" }
    const queuedEvent = { type: "submission_queued", actor: "user", data: { ...scope, receiptId: scope.approvalId } }
    const startedEvent = { type: "submission_execution_started", actor: "worker", data: { ...scope, executionId: "private-execution" } }
    const settledEvent = { ...startedEvent, type: "submission_execution_settled" }
    const terminalEvent = { type: "submission_terminal_observed", actor: "worker", data: { ...scope, receiptId: scope.approvalId,
      terminalState: "completed", attemptsMade: 1, attempts: 1 } }
    const baseInput = {
      scope,
      task: { status: "filling", checkpoint: "submission_request_started", workerTaskId: "private-worker", error: "private failure" },
      expectedWorkerTaskId: "private-worker", attempts: [{ state: "reserved", responseRef: null, errorCode: "private error" }],
      events: [queuedEvent, startedEvent, settledEvent, terminalEvent], eventsTruncated: false,
      submitOutboxRows: null,
      queue: { kind: "exact_job", state: "active", attemptsMade: 1, attemptsStarted: 1 },
    } satisfies SubmissionTerminalDiagnosticInput
    const projection = projectSubmissionTerminalTimeout(baseInput)
    expect(projection).toMatchObject({ task: { status: "filling", checkpoint: "submission_request_started", errorCode: "present",
      workerTaskMatches: true }, attempt: { rows: "one", state: "reserved", responseRefPresent: false, errorCode: "present" },
      events: { submission_queued: "one", submission_execution_started: "one", submission_execution_settled: "one",
        submission_terminal_observed: "one" }, executionPair: "exact",
      submitDispatch: { row: "not_attempted", publication: "unavailable", attemptCount: "unavailable",
        errorCategory: "unavailable" },
      queue: { lookup: "exact_job", state: "active", attemptsMade: "one", attemptsStarted: "one", exactJob: true } })
    expect(JSON.stringify(projection)).not.toContain("private")
    const knownSubmitError = projectSubmissionTerminalTimeout({ ...baseInput,
      task: { ...baseInput.task!, error: "reviewed_submission_adapter_unavailable" } })
    expect(knownSubmitError.task.errorCode).toBe("reviewed_submission_adapter_unavailable")
    const providerError = projectSubmissionTerminalTimeout({ ...baseInput,
      task: { ...baseInput.task!, error: "synthetic-provider_503" } })
    expect(providerError.task.errorCode).toBe("provider_response_error")
    expect(JSON.stringify(providerError)).not.toContain("synthetic-provider")
    const privateError = projectSubmissionTerminalTimeout({ ...baseInput,
      task: { ...baseInput.task!, error: "private error with task data" } })
    expect(privateError.task.errorCode).toBe("present")
    expect(JSON.stringify(privateError)).not.toContain("private error with task data")
    for (const checkpoint of ["execution_failed", "worker_failed"] as const) {
      expect(projectSubmissionTerminalTimeout({ ...baseInput,
        task: { ...baseInput.task!, status: "failed", checkpoint, workerTaskId: "private-worker", error: "private failure" } })
      .task.checkpoint).toBe(checkpoint)
    }
    expect(projectSubmissionTerminalTimeout({ ...baseInput,
      task: { ...baseInput.task!, status: "failed", checkpoint: "private checkpoint", workerTaskId: "private-worker", error: "private failure" } })
    .task.checkpoint).toBe("other")
    const mismatched = projectSubmissionTerminalTimeout({
      scope: { applicationTaskId: "private-task", userId: "private-user", jobId: "private-job", sessionId: "private-session",
        fillTurnId: "private-turn", workerTaskId: "private-worker", approvalId: "private-approval", constraintHash: "private-hash" },
      task: { status: "filling", checkpoint: "submission_request_started", workerTaskId: "private-worker", error: null },
      expectedWorkerTaskId: "different-worker", attempts: [], events: [], eventsTruncated: false,
      submitOutboxRows: null,
      queue: { kind: "not_attempted", reason: "worker_task_mismatch" },
    })
    expect(mismatched.task.workerTaskMatches).toBe(false)
    expect(mismatched.queue).toEqual({ lookup: "not_attempted", state: "unavailable", reason: "worker_task_mismatch", exactJob: false })
    expect(JSON.stringify(mismatched)).not.toContain("different-worker")
    const unavailableQueue = projectSubmissionTerminalTimeout({ ...baseInput,
      queue: { kind: "not_attempted", reason: "queue_unavailable" } })
    expect(unavailableQueue.queue).toEqual({ lookup: "not_attempted", state: "unavailable", reason: "queue_unavailable", exactJob: false })
    const oldApprovalEvent = { ...startedEvent, data: { ...startedEvent.data, approvalId: "old-approval", executionId: "old-execution" } }
    const scopedMismatch = projectSubmissionTerminalTimeout({ ...baseInput, events: [oldApprovalEvent] })
    expect(scopedMismatch.events.submission_execution_started).toBe("none")
    const mismatchedExecution = projectSubmissionTerminalTimeout({ ...baseInput,
      events: [startedEvent, { ...settledEvent, data: { ...settledEvent.data, executionId: "another-execution" } }] })
    expect(mismatchedExecution.executionPair).toBe("mismatch")
    expect(mismatchedExecution.events.submission_execution_started).toBe("one")
    expect(mismatchedExecution.events.submission_execution_settled).toBe("one")
    expect(JSON.stringify(mismatchedExecution)).not.toContain("private-execution")
    expect(JSON.stringify(mismatchedExecution)).not.toContain("another-execution")
    for (const kind of ["missing", "job_id_mismatch", "job_lookup_failed", "job_lookup_timeout", "state_lookup_failed", "state_lookup_timeout"] as const) {
      const observed = projectSubmissionTerminalTimeout({ ...baseInput, queue: { kind } })
      expect(observed.queue).toMatchObject({ lookup: kind, state: "unavailable", exactJob: false })
      expect(JSON.stringify(observed)).not.toContain("private")
    }
  })

  it("projects the exact Fill Root failure branch without exposing row identities or prose", () => {
    const scope = { applicationTaskId: "private-task", userId: "private-user", jobId: "private-job", sessionId: "private-session",
      fillTurnId: "private-turn", workerTaskId: "private-worker", approvalId: "private-approval", constraintHash: "private-hash" }
    const rootExecution: SubmissionRootExecutionDiagnosticInput = {
      turns: [{ id: scope.fillTurnId, userId: scope.userId, sessionId: scope.sessionId, rootTaskId: "private-root", status: "failed",
        error: "model_execution_failed" }],
      roots: [{ id: "private-root", rootTaskId: "private-root", sessionId: scope.sessionId, turnId: scope.fillTurnId, parentTaskId: null,
        role: "orchestrator", taskType: "root", status: "failed", failureReason: "model_execution_failed", attemptCount: 1 }],
      steps: [{ taskId: "private-root", sessionId: scope.sessionId, turnId: scope.fillTurnId, status: "failed", errorCode: "model_execution_failed" }],
      events: [{ taskId: "private-root", sessionId: scope.sessionId, turnId: scope.fillTurnId, correlationId: scope.fillTurnId,
        type: "turn.failed", actor: "orchestrator", payloadTurnId: scope.fillTurnId, payloadTaskId: "private-root",
        errorCode: "model_execution_failed" }],
      eventsTruncated: false,
    }
    const base: SubmissionTerminalDiagnosticInput = {
      scope, task: { status: "failed", checkpoint: "execution_failed", workerTaskId: scope.workerTaskId, error: "private harness prose" },
      rootExecution, expectedWorkerTaskId: scope.workerTaskId, attempts: [], events: [], eventsTruncated: false,
      queue: { kind: "missing" }, submitOutboxRows: null,
    }
    const projected = projectSubmissionTerminalTimeout(base)
    expect(projected.rootExecution).toEqual({ turn: "failed", turnErrorCode: "model_execution_failed", root: "failed",
      rootFailureReasonCode: "model_execution_failed", rootAttempts: "one", rootSteps: "one",
      recentSteps: [{ status: "failed", errorCode: "model_execution_failed" }], terminalEvents: "failed:model_execution_failed" })
    const serialized = JSON.stringify(projected)
    for (const hidden of ["private", "model prose", "final"]) expect(serialized).not.toContain(hidden)
    expect(projectSubmissionTerminalTimeout({ ...base,
      rootExecution: { ...rootExecution, turns: [{ ...rootExecution.turns[0]!, userId: "foreign-owner" }] } }).rootExecution.turn)
      .toBe("mismatch")
    expect(projectSubmissionTerminalTimeout({ ...base,
      rootExecution: { ...rootExecution, steps: [...rootExecution.steps,
        { taskId: "foreign-root", sessionId: scope.sessionId, turnId: scope.fillTurnId, status: "completed", errorCode: null }] } })
      .rootExecution.recentSteps).toEqual([{ status: "failed", errorCode: "model_execution_failed" }])
    expect(projectSubmissionTerminalTimeout({ ...base,
      rootExecution: { ...rootExecution, events: [...rootExecution.events,
        { ...rootExecution.events[0]!, payloadTaskId: "foreign-root" }] } }).rootExecution.terminalEvents).toBe("mismatch")
    expect(projectSubmissionTerminalTimeout({ ...base,
      rootExecution: { ...rootExecution, roots: [rootExecution.roots[0]!, rootExecution.roots[0]!] } }).rootExecution.root)
      .toBe("ambiguous")
    expect(projectSubmissionTerminalTimeout({ ...base,
      rootExecution: { ...rootExecution, eventsTruncated: true } }).rootExecution.terminalEvents).toBe("ambiguous")
  })

  it("classifies only the exact submit outbox row with bounded publication state", async () => {
    const { createSubmitIntent } = await import("@/lib/apply-queue-client")
    const constraintHash = "a".repeat(64)
    const baseScope = { applicationTaskId: "private-task", userId: "private-user", jobId: "private-job",
      sessionId: "private-session", fillTurnId: "private-turn", approvalId: "private-approval", constraintHash }
    const identity = { userId: baseScope.userId, sessionId: baseScope.sessionId, jobId: baseScope.jobId,
      applicationTaskId: baseScope.applicationTaskId, fillTurnId: baseScope.fillTurnId, receiptId: baseScope.approvalId, constraintHash }
    const submit = createSubmitIntent({ ...identity, operation: "submit", applyUrl: "https://example.test/private",
      personaId: "private-persona", resumePath: "private-resume" })
    const scope: SubmissionTerminalDiagnosticScope = { ...baseScope, workerTaskId: submit.payload.workerTaskId }
    const row: SubmissionTerminalOutboxRow = { id: submit.id, topic: "application.submit.dispatch", aggregateId: scope.sessionId,
      idempotencyKey: submit.idempotencyKey, payload: submit.payload, publishedAt: null, attemptCount: 0, lastError: null,
      ownerUserId: scope.userId }
    const input = { scope, expectedWorkerTaskId: submit.payload.workerTaskId, expectedSubmitOutboxId: submit.id,
      submitOutboxRows: [row] }
    expect(projectSubmissionTerminalDispatch(input)).toEqual({ row: "exact", publication: "unpublished", attemptCount: "zero",
      errorCategory: "none" })
    expect(projectSubmissionTerminalDispatch({ ...input, submitOutboxRows: [{ ...row, publishedAt: new Date(), attemptCount: 1 }] }))
      .toEqual({ row: "exact", publication: "published", attemptCount: "one", errorCategory: "none" })
    expect(projectSubmissionTerminalDispatch({ ...input, submitOutboxRows: [] }).row).toBe("missing")
    expect(projectSubmissionTerminalDispatch({ ...input, submitOutboxRows: [row, row] }).row).toBe("ambiguous")
    expect(projectSubmissionTerminalDispatch({ ...input,
      submitOutboxRows: [{ ...row, payload: { ...jsonRecord(row.payload), sessionId: "foreign-session" } }] }).row).toBe("mismatch")
    expect(projectSubmissionTerminalDispatch({ ...input, submitOutboxRows: [{ ...row, ownerUserId: "foreign-owner" }] }).row)
      .toBe("mismatch")
    const privateError = projectSubmissionTerminalDispatch({ ...input,
      submitOutboxRows: [{ ...row, lastError: "private transport prose" }] })
    expect(privateError.errorCategory).toBe("other")
    expect(JSON.stringify(privateError)).not.toContain("private")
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
    submissionRouteStages: submissionRouteStageDiagnostics(worker),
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

const RUNNABLE_SYNTHETIC_APPLY_STATES = ["waiting", "active", "delayed", "paused", "waiting-children", "prioritized"] as const
const PARKED_SETTLED_QUEUE_SCAN_STATES = ALL_QUEUE_STATES
const PARKED_SETTLED_QUEUE_SCAN_STATE_SET = new Set<string>(PARKED_SETTLED_QUEUE_SCAN_STATES)
const PARKED_SETTLED_QUEUE_SCAN_LIMIT = 512

function mayIgnoreParkedSettledQueueEntry(classification: string, state: string): boolean {
  return classification === "foreign_exact" && PARKED_SETTLED_QUEUE_SCAN_STATE_SET.has(state)
}

type ParkedSettledQueueScope = Readonly<{
  userId: string; sessionId: string; jobId: string; applicationTaskId: string; fillTurnId: string; approvalId: string
  constraintHash?: string
}>

function projectParkedSettledQueueJob(job: { id?: string; name?: string; data: unknown }, scope: ParkedSettledQueueScope, workerTaskId: string) {
  const data = jsonRecord(job.data)
  const applicationMatches = data?.applicationTaskId === scope.applicationTaskId
  const fillTurnMatches = data?.fillTurnId === scope.fillTurnId
  const approvalMatches = data?.receiptId === scope.approvalId
  const jobMatches = data?.jobId === scope.jobId
  const ownerJobMatches = data?.userId === scope.userId && data?.jobId === scope.jobId
  const sessionJobMatches = data?.sessionId === scope.sessionId && data?.jobId === scope.jobId
  const candidate = job.id === workerTaskId || applicationMatches || fillTurnMatches || approvalMatches
    || jobMatches || ownerJobMatches || sessionJobMatches
  const identityComplete = typeof job.id === "string" && job.id.length > 0
    && [data?.userId, data?.sessionId, data?.jobId, data?.applicationTaskId, data?.fillTurnId, data?.receiptId, data?.constraintHash]
      .every(value => typeof value === "string" && value.length > 0 && value.trim() === value)
  const expectedJobId = identityComplete ? expectedSubmissionDispatchIds({ userId: String(data?.userId),
    sessionId: String(data?.sessionId), jobId: String(data?.jobId), applicationTaskId: String(data?.applicationTaskId),
    fillTurnId: String(data?.fillTurnId), workerTaskId: "", approvalId: String(data?.receiptId),
    constraintHash: data?.constraintHash }).workerTaskId : null
  const payloadKeys = data ? Object.keys(data).sort().join(",") : ""
  const allowedPayloadKeys = ["applicationTaskId", "applyUrl", "constraintHash", "fillTurnId", "jobId", "operation",
    "personaId", "receiptId", "resumePath", "sessionId", "userId"]
  if (data?.coverLetterPath !== undefined) allowedPayloadKeys.push("coverLetterPath")
  if (data?.dryRun !== undefined) allowedPayloadKeys.push("dryRun")
  const validSubmitPayload = Boolean(job.name === "apply" && data && identityComplete && expectedJobId
    && payloadKeys === allowedPayloadKeys.sort().join(",")
    && /^[a-f0-9]{64}$/.test(String(data.constraintHash))
    && matchesApplyTaskSubmitPayload(data, { applicationTaskId: String(data.applicationTaskId), jobId: String(data.jobId),
      userId: String(data.userId), sessionId: String(data.sessionId), fillTurnId: String(data.fillTurnId),
      receiptId: String(data.receiptId), constraintHash: String(data.constraintHash) }))
  const exactScope = data?.userId === scope.userId && data?.sessionId === scope.sessionId && data?.jobId === scope.jobId
    && applicationMatches && data?.fillTurnId === scope.fillTurnId && approvalMatches
    && (scope.constraintHash === undefined || data?.constraintHash === scope.constraintHash)
  const unrelated = validSubmitPayload && job.id === expectedJobId && !candidate
    && data?.applicationTaskId !== scope.applicationTaskId && data?.fillTurnId !== scope.fillTurnId
    && data?.receiptId !== scope.approvalId
  return {
    candidate,
    exactIdentity: job.id === workerTaskId && job.id === expectedJobId && validSubmitPayload && exactScope,
    classification: candidate ? "target_or_mismatch" : unrelated ? "foreign_exact" : "unidentifiable",
  }
}

describe("parked settled queue scope", () => {
  const scope = { userId: "private-user", sessionId: "private-session", jobId: "private-job",
    applicationTaskId: "private-application", fillTurnId: "private-turn", approvalId: "private-approval", constraintHash: "a".repeat(64) }
  it("ignores only exact foreign jobs and keeps target, malformed, or unreadable deliveries blocking", () => {
    expect(PARKED_SETTLED_QUEUE_SCAN_STATES).toEqual(expect.arrayContaining(["completed", "failed"]))
    const workerTaskId = expectedSubmissionDispatchIds({ ...scope, workerTaskId: "" }).workerTaskId
    const payload = (identity: typeof scope) => ({ applicationTaskId: identity.applicationTaskId, userId: identity.userId,
      jobId: identity.jobId, sessionId: identity.sessionId, fillTurnId: identity.fillTurnId, receiptId: identity.approvalId,
      constraintHash: identity.constraintHash, operation: "submit", applyUrl: "https://example.test/role", personaId: "fixture", resumePath: "" })
    const foreignScope = { userId: "other", sessionId: "other-session", jobId: "other-job", applicationTaskId: "foreign-application",
      fillTurnId: "foreign-turn", approvalId: "foreign-approval", constraintHash: "b".repeat(64) }
    const foreignWorkerTaskId = expectedSubmissionDispatchIds({ ...foreignScope, workerTaskId: "" }).workerTaskId
    expect(projectParkedSettledQueueJob({ id: foreignWorkerTaskId, name: "apply", data: payload(foreignScope) }, scope, workerTaskId))
      .toMatchObject({ candidate: false, classification: "foreign_exact" })
    const sameJobForeignScope = { ...foreignScope, jobId: scope.jobId }
    const sameJobForeignTaskId = expectedSubmissionDispatchIds({ ...sameJobForeignScope, workerTaskId: "" }).workerTaskId
    expect(projectParkedSettledQueueJob({ id: sameJobForeignTaskId, name: "apply", data: payload(sameJobForeignScope) }, scope, workerTaskId))
      .toMatchObject({ candidate: true, exactIdentity: false, classification: "target_or_mismatch" })
    const sameOwnerJob = { ...foreignScope, userId: scope.userId, jobId: scope.jobId }
    const sameOwnerJobTaskId = expectedSubmissionDispatchIds({ ...sameOwnerJob, workerTaskId: "" }).workerTaskId
    expect(projectParkedSettledQueueJob({ id: sameOwnerJobTaskId, name: "apply", data: payload(sameOwnerJob) }, scope, workerTaskId))
      .toMatchObject({ candidate: true, exactIdentity: false, classification: "target_or_mismatch" })
    const sameSessionJob = { ...foreignScope, sessionId: scope.sessionId, jobId: scope.jobId }
    const sameSessionJobTaskId = expectedSubmissionDispatchIds({ ...sameSessionJob, workerTaskId: "" }).workerTaskId
    expect(projectParkedSettledQueueJob({ id: sameSessionJobTaskId, name: "apply", data: payload(sameSessionJob) }, scope, workerTaskId))
      .toMatchObject({ candidate: true, exactIdentity: false, classification: "target_or_mismatch" })
    const sameFillTurn = { ...foreignScope, fillTurnId: scope.fillTurnId }
    const sameFillTurnTaskId = expectedSubmissionDispatchIds({ ...sameFillTurn, workerTaskId: "" }).workerTaskId
    expect(projectParkedSettledQueueJob({ id: sameFillTurnTaskId, name: "apply", data: payload(sameFillTurn) }, scope, workerTaskId))
      .toMatchObject({ candidate: true, exactIdentity: false, classification: "target_or_mismatch" })
    expect(projectParkedSettledQueueJob({ id: workerTaskId, name: "apply", data: payload(scope) }, scope, workerTaskId))
      .toMatchObject({ candidate: true, exactIdentity: true })
    expect(projectParkedSettledQueueJob({ id: "duplicate", name: "apply", data: payload(scope) }, scope, workerTaskId))
      .toMatchObject({ candidate: true, exactIdentity: false })
    expect(projectParkedSettledQueueJob({ id: "malformed", name: "apply", data: { ...payload(scope), userId: "foreign" } }, scope, workerTaskId))
      .toMatchObject({ candidate: true, exactIdentity: false, classification: "target_or_mismatch" })
    expect(projectParkedSettledQueueJob({ id: "late-same-approval", name: "apply",
      data: { ...payload(foreignScope), receiptId: scope.approvalId } }, scope, workerTaskId))
      .toMatchObject({ candidate: true, exactIdentity: false, classification: "target_or_mismatch" })
    expect(projectParkedSettledQueueJob({ id: "not-the-payload-id", name: "apply", data: payload(foreignScope) }, scope, workerTaskId))
      .toMatchObject({ candidate: false, classification: "unidentifiable" })
    expect(projectParkedSettledQueueJob({ id: "ordinary-fill-job", name: "apply", data: { applicationTaskId: "foreign-application",
      userId: "other", jobId: "other-job", operation: "fill" } }, scope, workerTaskId))
      .toMatchObject({ candidate: false, classification: "unidentifiable" })
    expect(projectParkedSettledQueueJob({ id: "unscoped", data: { unknown: true } }, scope, workerTaskId))
      .toMatchObject({ candidate: false, classification: "unidentifiable" })
    expect(mayIgnoreParkedSettledQueueEntry("foreign_exact", "completed")).toBe(true)
    expect(mayIgnoreParkedSettledQueueEntry("foreign_exact", "failed")).toBe(true)
    expect(mayIgnoreParkedSettledQueueEntry("target_or_mismatch", "completed")).toBe(false)
    expect(mayIgnoreParkedSettledQueueEntry("target_or_mismatch", "failed")).toBe(false)
    expect(mayIgnoreParkedSettledQueueEntry("unidentifiable", "completed")).toBe(false)
    expect(mayIgnoreParkedSettledQueueEntry("foreign_exact", "unknown")).toBe(false)
    expect(mayIgnoreParkedSettledQueueEntry("unidentifiable", "waiting")).toBe(false)
  })
})

type SyntheticApplyQueueState = "idle" | "paused" | "not_paused" | "workers_present" | "runnable_work" | "unavailable"

async function syntheticApplyQueueState(
  queue: InstanceType<typeof Queue>, expectedPaused: boolean, deadlineAt: number,
): Promise<SyntheticApplyQueueState> {
  try {
    return await queueOperationBeforeDeadline(queue, async () => {
      if (await queue.isPaused() !== expectedPaused) return expectedPaused ? "not_paused" : "paused"
      if (await queue.getWorkersCount() !== 0) return "workers_present"
      const jobs = await queue.getJobs([...RUNNABLE_SYNTHETIC_APPLY_STATES], 0, 0)
      return jobs.length ? "runnable_work" : "idle"
    }, deadlineAt)
  } catch {
    return "unavailable"
  }
}

type ParkedApplyQueueHandoff = "not_run" | "cleanup_unconfirmed" | "initially_paused" | "restored"
type ParkedApplyCleanupProof = Readonly<{
  wasPaused: boolean; pauseCompleted: boolean; workerEnded: boolean; rolesClosed: boolean
  scopeCleared: boolean; receiverReady: boolean
}>

async function restoreParkedSyntheticApplyQueue(
  queue: InstanceType<typeof Queue>, proof: ParkedApplyCleanupProof, deadlineAt: number,
): Promise<Exclude<ParkedApplyQueueHandoff, "not_run">> {
  if (!proof.pauseCompleted || !proof.workerEnded || !proof.rolesClosed || !proof.scopeCleared || !proof.receiverReady) {
    return "cleanup_unconfirmed"
  }
  if (proof.wasPaused) return "initially_paused"
  const state = await syntheticApplyQueueState(queue, true, deadlineAt)
  if (state !== "idle") throw new Error(`parked_settled_apply_queue_restore_${state}`)
  await queueOperationBeforeDeadline(queue, () => queue.resume(), deadlineAt)
  return "restored"
}

describe("parked Fill synthetic apply queue handoff", () => {
  const clean: ParkedApplyCleanupProof = {
    wasPaused: false, pauseCompleted: true, workerEnded: true, rolesClosed: true, scopeCleared: true, receiverReady: true,
  }
  function queueFixture({ paused = true, workers = 0, runnable = false } = {}) {
    const queue = {
      isPaused: vi.fn(async () => paused),
      getWorkersCount: vi.fn(async () => workers),
      getJobs: vi.fn(async () => runnable ? [{}] : []),
      resume: vi.fn(async () => { paused = false }),
    }
    return { queue, port: queue as unknown as InstanceType<typeof Queue> }
  }

  it("restores an originally open queue after the shutdown and cleanup proofs", async () => {
    const { queue, port } = queueFixture()
    expect(await restoreParkedSyntheticApplyQueue(port, clean, Date.now() + 1_000)).toBe("restored")
    expect(queue.getJobs).toHaveBeenCalledWith([...RUNNABLE_SYNTHETIC_APPLY_STATES], 0, 0)
    expect(queue.resume).toHaveBeenCalledTimes(1)
    expect(await syntheticApplyQueueState(port, false, Date.now() + 1_000)).toBe("idle")
  })

  it("keeps the active case blocked when cleanup or idle queue evidence is unconfirmed", async () => {
    const { queue, port } = queueFixture()
    for (const gap of [{ pauseCompleted: false }, { workerEnded: false }, { rolesClosed: false },
      { scopeCleared: false }, { receiverReady: false }]) {
      expect(await restoreParkedSyntheticApplyQueue(port, { ...clean, ...gap }, Date.now() + 1_000)).toBe("cleanup_unconfirmed")
    }
    expect(queue.resume).not.toHaveBeenCalled()
    expect(queue.isPaused).not.toHaveBeenCalled()
    expect(await syntheticApplyQueueState(port, false, Date.now() + 1_000)).toBe("paused")

    for (const [options, state] of [[{ paused: false }, "not_paused"], [{ workers: 1 }, "workers_present"],
      [{ runnable: true }, "runnable_work"]] as const) {
      const fixture = queueFixture(options)
      await expect(restoreParkedSyntheticApplyQueue(fixture.port, clean, Date.now() + 1_000))
        .rejects.toThrow(`parked_settled_apply_queue_restore_${state}`)
      expect(fixture.queue.resume).not.toHaveBeenCalled()
    }
    const unreadable = queueFixture()
    unreadable.queue.isPaused.mockRejectedValueOnce(new Error("synthetic read failure"))
    await expect(restoreParkedSyntheticApplyQueue(unreadable.port, clean, Date.now() + 1_000))
      .rejects.toThrow("parked_settled_apply_queue_restore_unavailable")
    expect(unreadable.queue.resume).not.toHaveBeenCalled()
  })

  it("leaves an initially paused queue paused after clean teardown", async () => {
    const { queue, port } = queueFixture()
    expect(await restoreParkedSyntheticApplyQueue(port, { ...clean, wasPaused: true }, Date.now() + 1_000)).toBe("initially_paused")
    expect(queue.resume).not.toHaveBeenCalled()
    expect(await syntheticApplyQueueState(port, false, Date.now() + 1_000)).toBe("paused")
  })
})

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
  const [submitOutbox, tasks, sessionTurns, sessionSubagents] = await Promise.all([
    testDb.agentOutbox.findMany({ where: { aggregateId: sessionScope, topic: "application.submit.dispatch" }, select: { payload: true } }),
    testDb.applicationTask.findMany({ where: { OR: ownedSessions }, select: { id: true, workerTaskId: true } }),
    testDb.agentTurn.findMany({ where: { OR: ownedSessions }, select: { id: true } }),
    testDb.subAgentTask.findMany({ where: { sessionId: sessionScope }, select: { id: true } }),
  ])
  const ownedSubmitJobIds = new Set(submitOutbox.map(row => jsonString(row.payload, "workerTaskId")).filter((id): id is string => Boolean(id)))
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
  await testDb.agentOutbox.deleteMany({ where: { aggregateId: sessionScope } })
  if (reviewedScopes.length) {
    await testDb.agentArtifact.deleteMany({ where: { OR: reviewedScopes.map(({ userId, jobId }) => ({ userId, jobId })) } })
  }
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
  row: ReviewedPreIntentSubmitOutbox, identity: ApplyTaskSubmitIdentity, workerTaskId: string,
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
  return row.id === expected.id && row.topic === expected.topic && row.aggregateId === expected.aggregateId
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

function parkedSettledWakeTimeoutDiagnostic(value: unknown): Readonly<{ state: string; attempts: number | null; attemptsCapped: boolean }> {
  const row = jsonRecord(value)
  if (row?.readFailure === true) return { state: "unavailable", attempts: null, attemptsCapped: false }
  if (!row) return { state: "missing", attempts: null, attemptsCapped: false }
  const published = row.publishedAt !== null && row.publishedAt !== undefined
  const state = published
    ? row.lastError === "settled_fill_approval_held" ? "held"
      : row.lastError === "settled_fill_approval_blocked" ? "blocked" : "published_other"
    : row.lastError === "processing_error" ? "processing_error" : "unpublished"
  const attempts = boundedWakeAttemptCount(row.attemptCount)
  return { state, ...attempts }
}

function boundedWakeAttemptCount(value: unknown): Readonly<{ attempts: number | null; attemptsCapped: boolean }> {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    return { attempts: null, attemptsCapped: false }
  return { attempts: Math.min(value, 16), attemptsCapped: value > 16 }
}

const ACTIVE_WAKE_OBSERVATION_PREFIX = "ACTIVE_REVIEWED_WAKE_OBSERVATION "
const ACTIVE_WAKE_OBSERVATION_STAGES = new Set(["scan_not_observed", "bounds_started", "bounds_empty", "bounds_ready", "scan_empty", "target_shape_rejected", "target_returned",
  "claim_started", "claim_skipped", "claim_acquired", "session_lock_started", "session_locked", "session_missing",
  "turn_lock_started", "turn_locked", "turn_missing", "wait_proof_started", "lease_check_started", "resume_started",
  "dispatch_started", "ack_started", "acknowledged", "committed_without_ack", "rolled_back", "query_failed"])

function isActiveWakeObservationStage(value: unknown): value is string {
  return typeof value === "string" && ACTIVE_WAKE_OBSERVATION_STAGES.has(value)
}

function parseActiveReviewedWakeObservation(lines: readonly string[] | undefined): Readonly<{
  stage: string; preCommitStage: string; scans: number | null; scansCapped: boolean
}> {
  const markers = (lines ?? []).filter(line => line.startsWith(ACTIVE_WAKE_OBSERVATION_PREFIX))
  if (markers.length !== 1) return { stage: markers.length ? "ambiguous" : "not_observed", preCommitStage: "unavailable", scans: null, scansCapped: false }
  let value: unknown
  try { value = JSON.parse(markers[0]!.slice(ACTIVE_WAKE_OBSERVATION_PREFIX.length)) } catch {
    return { stage: "invalid", preCommitStage: "unavailable", scans: null, scansCapped: false }
  }
  const row = jsonRecord(value)
  if (!row || Object.keys(row).sort().join(",") !== "preCommitStage,scans,scansCapped,stage"
    || !isActiveWakeObservationStage(row.stage)
    || !(row.preCommitStage === "none" || isActiveWakeObservationStage(row.preCommitStage))
    || typeof row.scans !== "number" || !Number.isSafeInteger(row.scans) || row.scans < 0 || row.scans > 16
    || typeof row.scansCapped !== "boolean" || row.scansCapped && row.scans !== 16)
    return { stage: "invalid", preCommitStage: "unavailable", scans: null, scansCapped: false }
  return { stage: row.stage, preCommitStage: row.preCommitStage, scans: row.scans, scansCapped: row.scansCapped }
}

describe("Active reviewed wake stage diagnostic", () => {
  it("accepts one exact closed stage and rejects missing, duplicate, malformed, or identity-bearing output", () => {
    const marker = `${ACTIVE_WAKE_OBSERVATION_PREFIX}{"stage":"turn_locked","preCommitStage":"none","scans":1,"scansCapped":false}`
    expect(parseActiveReviewedWakeObservation([marker])).toEqual({ stage: "turn_locked", preCommitStage: "none", scans: 1, scansCapped: false })
    expect(parseActiveReviewedWakeObservation([])).toEqual({ stage: "not_observed", preCommitStage: "unavailable", scans: null, scansCapped: false })
    expect(parseActiveReviewedWakeObservation([marker, marker]).stage).toBe("ambiguous")
    expect(parseActiveReviewedWakeObservation([`${ACTIVE_WAKE_OBSERVATION_PREFIX}{"stage":"turn_locked","preCommitStage":"none","scans":1,"scansCapped":false,"id":"private"}`]).stage)
      .toBe("invalid")
    expect(parseActiveReviewedWakeObservation([`${ACTIVE_WAKE_OBSERVATION_PREFIX}{"stage":"secret","preCommitStage":"none","scans":1,"scansCapped":false}`]).stage)
      .toBe("invalid")
    expect(parseActiveReviewedWakeObservation([`${ACTIVE_WAKE_OBSERVATION_PREFIX}{"stage":"scan_empty","preCommitStage":"none","scans":1,"scansCapped":true}`]).stage)
      .toBe("invalid")
    expect(parseActiveReviewedWakeObservation([`${ACTIVE_WAKE_OBSERVATION_PREFIX}{"stage":"scan_empty","preCommitStage":"none","scans":17,"scansCapped":true}`]).stage)
      .toBe("invalid")
    expect(parseActiveReviewedWakeObservation([`${ACTIVE_WAKE_OBSERVATION_PREFIX}{"stage":"committed_without_ack","preCommitStage":"lease_check_started","scans":16,"scansCapped":true}`]))
      .toEqual({ stage: "committed_without_ack", preCommitStage: "lease_check_started", scans: 16, scansCapped: true })
  })
})

describe("Parked settled wake timeout diagnostic", () => {
  it("projects only fixed outcomes and a bounded attempt count", () => {
    expect(parkedSettledWakeTimeoutDiagnostic(null)).toEqual({ state: "missing", attempts: null, attemptsCapped: false })
    expect(parkedSettledWakeTimeoutDiagnostic({ readFailure: true })).toEqual({ state: "unavailable", attempts: null, attemptsCapped: false })
    expect(parkedSettledWakeTimeoutDiagnostic({ publishedAt: null, lastError: "processing_error", attemptCount: 19 }))
      .toEqual({ state: "processing_error", attempts: 16, attemptsCapped: true })
    expect(parkedSettledWakeTimeoutDiagnostic({ publishedAt: new Date(), lastError: "settled_fill_approval_held", attemptCount: 1 }))
      .toEqual({ state: "held", attempts: 1, attemptsCapped: false })
    expect(parkedSettledWakeTimeoutDiagnostic({ publishedAt: null, lastError: "sensitive detail", attemptCount: 1_000_000 }))
      .toEqual({ state: "unpublished", attempts: 16, attemptsCapped: true })
    expect(parkedSettledWakeTimeoutDiagnostic({ publishedAt: null, lastError: "processing_error", attemptCount: -1 }))
      .toEqual({ state: "processing_error", attempts: null, attemptsCapped: false })
  })

  it("accepts one exact closed Worker failure marker and rejects malformed or duplicate output", () => {
    const marker = `${PARKED_SETTLED_WAKE_DIAGNOSTIC_PREFIX}{"category":"permission_denied","family":"artifact","handling":"processing_error_committed","phase":"reviewed_material"}`
    const expected = { category: "permission_denied", family: "artifact", handling: "processing_error_committed", phase: "reviewed_material" }
    expect(parseParkedSettledWakeDiagnostic(marker)).toEqual(expected)
    expect(parkedSettledWakeProcessingDiagnostic([marker])).toEqual(expected)
    expect(parkedSettledWakeProcessingDiagnostic([])).toEqual({ category: "not_observed", family: "none", handling: "not_observed", phase: "unclassified" })
    expect(parkedSettledWakeProcessingDiagnostic([marker, marker])).toEqual({ category: "ambiguous", family: "none", handling: "ambiguous", phase: "unclassified" })
    expect(parkedSettledWakeProcessingDiagnostic([`${PARKED_SETTLED_WAKE_DIAGNOSTIC_PREFIX}{"category":"permission_denied","family":"artifact","handling":"processing_error_committed","phase":"reviewed_material","id":"private"}`]))
      .toEqual({ category: "invalid", family: "none", handling: "invalid", phase: "unclassified" })
    expect(parseParkedSettledWakeDiagnostic(`${PARKED_SETTLED_WAKE_DIAGNOSTIC_PREFIX}{"category":"secret","family":"artifact","handling":"processing_error_committed","phase":"reviewed_material"}`)).toBeNull()
    expect(parseParkedSettledWakeDiagnostic(`${PARKED_SETTLED_WAKE_DIAGNOSTIC_PREFIX}{"category":"lock_unavailable","family":"session","handling":"processing_error_committed","phase":"current_scope"}`))
      .toEqual({ category: "lock_unavailable", family: "session", handling: "processing_error_committed", phase: "current_scope" })
    expect(parseParkedSettledWakeDiagnostic(`${PARKED_SETTLED_WAKE_DIAGNOSTIC_PREFIX}{"category":"non_query","family":"none","handling":"processing_error_committed","phase":"secret"}`)).toBeNull()
    expect(parseParkedSettledWakeDiagnostic("private error text")).toBeNull()
  })

  it("accepts only the bounded exact approval proof projection", () => {
    const base = { category: "non_query", family: "none", handling: "processing_error_committed", phase: "reservation_waits" }
    const proof = { capture: "complete", headers: "match", approval: "approved", item: "exact", events: "turn_resumed",
      eventCount: 1, attempt: "none", wait: "mismatch", scope: "match", headerGap: { family: "none", reason: "none" } }
    const marker = `${PARKED_SETTLED_WAKE_DIAGNOSTIC_PREFIX}${JSON.stringify({ ...base, proof })}`
    expect(parseParkedSettledWakeDiagnostic(marker)).toEqual({ ...base, proof })
    expect(parkedSettledWakeProcessingDiagnostic([marker])).toEqual({ ...base, proof })
    expect(parseParkedSettledWakeDiagnostic(`${PARKED_SETTLED_WAKE_DIAGNOSTIC_PREFIX}${JSON.stringify({ ...base,
      proof: { ...proof, eventCount: 6 } })}`)).toBeNull()
    expect(parseParkedSettledWakeDiagnostic(`${PARKED_SETTLED_WAKE_DIAGNOSTIC_PREFIX}${JSON.stringify({ ...base,
      proof: { ...proof, eventId: "private" } })}`)).toBeNull()
    expect(parseParkedSettledWakeDiagnostic(`${PARKED_SETTLED_WAKE_DIAGNOSTIC_PREFIX}${JSON.stringify({ ...base,
      proof: { ...proof, scope: "private" } })}`)).toBeNull()
    expect(parseParkedSettledWakeDiagnostic(`${PARKED_SETTLED_WAKE_DIAGNOSTIC_PREFIX}${JSON.stringify({ ...base,
      proof: { ...proof, headerGap: { family: "turn.input", reason: "size_limit" } } })}`)).toBeNull()
    expect(parseParkedSettledWakeDiagnostic(`${PARKED_SETTLED_WAKE_DIAGNOSTIC_PREFIX}${JSON.stringify({ ...base,
      proof: { ...proof, headerGap: { family: "turn", reason: "raw_error" } } })}`)).toBeNull()
  })
})

describe("Parked settled Apply arming diagnostic", () => {
  it("projects only the fixed Web and Worker phase enums", () => {
    expect(parkedSettledApplyArmingDiagnostic("receiver_arm_wait", [
      `${PARKED_SETTLED_APPLY_PHASE_PREFIX}worker_exact_intent`,
    ])).toEqual({ webPhase: "receiver_arm_wait", workerPhase: "worker_exact_intent" })
    for (const phase of ["worker_apply_worker_close", "worker_apply_results_pool", "worker_queue_idle_check",
      "worker_queue_pause_check", "worker_queue_worker_count_check", "worker_queue_runnable_check", "worker_queue_target_fresh_check"]) {
      expect(parkedSettledApplyArmingDiagnostic("worker_start_command", [
        `${PARKED_SETTLED_APPLY_PHASE_PREFIX}${phase}`,
      ])).toEqual({ webPhase: "worker_start_command", workerPhase: phase })
    }
    expect(parkedSettledApplyArmingDiagnostic("private detail", [])).toEqual({
      webPhase: "unclassified", workerPhase: "not_observed",
    })
    expect(parkedSettledApplyArmingDiagnostic("worker_start_command", [
      `${PARKED_SETTLED_APPLY_PHASE_PREFIX}worker_registration private detail`,
    ])).toEqual({ webPhase: "worker_start_command", workerPhase: "invalid" })
    expect(parkedSettledApplyArmingDiagnostic("worker_start_command", [
      `${PARKED_SETTLED_APPLY_PHASE_PREFIX}worker_registration`,
      `${PARKED_SETTLED_APPLY_PHASE_PREFIX}worker_last_readiness`,
    ])).toEqual({ webPhase: "worker_start_command", workerPhase: "ambiguous" })
    expect(parkedSettledApplyArmingDiagnostic("worker_start_command", [
      `${PARKED_SETTLED_APPLY_PHASE_PREFIX}worker_private_runtime_start`,
    ])).toEqual({ webPhase: "worker_start_command", workerPhase: "worker_private_runtime_start" })
  })

  it("projects a failed private-runtime startup without output details", () => {
    expect(parkedSettledPrivateRuntimeDiagnostic({ lines: [`${PARKED_SETTLED_APPLY_PHASE_PREFIX}worker_start_command`],
      errors: [], exitCode: 1, signalCode: null } as unknown as Child)).toEqual({
      workerPhase: "worker_start_command", child: "nonzero", stdoutMarkers: "one", stderrMarkers: "zero",
      resume: { state: "not_observed", stages: [] },
      wake: { category: "not_observed", family: "none", handling: "not_observed", phase: "unclassified" },
    })
    expect(parkedSettledPrivateRuntimeDiagnostic({ lines: [`${PARKED_SETTLED_APPLY_PHASE_PREFIX}private detail`],
      errors: ["private error"], exitCode: null, signalCode: null } as unknown as Child)).toEqual({
      workerPhase: "invalid", child: "running", stdoutMarkers: "one", stderrMarkers: "one",
      resume: { state: "not_observed", stages: [] },
      wake: { category: "not_observed", family: "none", handling: "not_observed", phase: "unclassified" },
    })
    expect(parkedSettledPrivateRuntimeDiagnostic(undefined)).toEqual({
      workerPhase: "not_observed", child: "missing", stdoutMarkers: "zero", stderrMarkers: "zero",
      resume: { state: "not_observed", stages: [] },
      wake: { category: "not_observed", family: "none", handling: "not_observed", phase: "unclassified" },
    })
    expect(parkedSettledPrivateRuntimeDiagnostic({ lines: [
      `${PARKED_SETTLED_RESUME_STAGE_PREFIX}claim unavailable`,
      `${PARKED_SETTLED_WAKE_DIAGNOSTIC_PREFIX}{"category":"permission_denied","family":"outbox","handling":"processing_error_committed","phase":"wake_ack"}`,
    ], errors: [], exitCode: 1, signalCode: null } as unknown as Child)).toMatchObject({
      resume: { state: "exact", stages: [{ stage: "claim", disposition: "unavailable" }] },
      wake: { category: "permission_denied", family: "outbox", handling: "processing_error_committed", phase: "wake_ack" },
    })
  })

  it("collects only known capture and release outcomes and replaces arbitrary marker text", () => {
    expect(sanitizeParkedSettledApplyWorkerLine(`${PARKED_SETTLED_TRANSPORT_SELECTION_PREFIX}private detail`))
      .toBe(`${PARKED_SETTLED_TRANSPORT_SELECTION_PREFIX}invalid`)
    expect(sanitizeParkedSettledApplyWorkerLine(`${PARKED_SETTLED_TRANSPORT_READY} private detail`))
      .toBe(`${PARKED_SETTLED_TRANSPORT_READY} invalid`)
    expect(isParkedSettledWorkerMarker(PARKED_SETTLED_TRANSPORT_READY)).toBe(true)
    expect(isParkedSettledWorkerMarker(`${PARKED_SETTLED_TRANSPORT_READY} invalid`)).toBe(true)
    expect(sanitizeParkedSettledApplyWorkerLine(`${PARKED_SETTLED_CAPTURE_PREFIX}headers_unavailable`))
      .toBe(`${PARKED_SETTLED_CAPTURE_PREFIX}headers_unavailable`)
    expect(sanitizeParkedSettledApplyWorkerLine(`${PARKED_SETTLED_CAPTURE_PREFIX}private detail`))
      .toBe(`${PARKED_SETTLED_CAPTURE_PREFIX}invalid`)
    expect(sanitizeParkedSettledApplyWorkerLine(`${PARKED_SETTLED_RELEASE_PREFIX}request_not_observed`))
      .toBe(`${PARKED_SETTLED_RELEASE_PREFIX}request_not_observed`)
    expect(sanitizeParkedSettledApplyWorkerLine(`${PARKED_SETTLED_RELEASE_PREFIX}private detail`))
      .toBe(`${PARKED_SETTLED_RELEASE_PREFIX}invalid`)
    expect(isParkedSettledWorkerMarker(`${PARKED_SETTLED_CAPTURE_PREFIX}invalid`)).toBe(true)
    expect(isParkedSettledWorkerMarker("private detail")).toBe(false)
  })
})

const PARKED_SETTLED_SYNTHETIC_DIAGNOSTIC_PREFIX = "PARKED_SETTLED_SYNTHETIC_REQUEST_DIAGNOSTIC "
const PARKED_SETTLED_SYNTHETIC_READBACK_MS = 2_000
const PARKED_SETTLED_SYNTHETIC_EVENT_LIMIT = 12
const PARKED_SETTLED_QUEUE_STATES = new Map([
  ["wait", "waiting"], ["waiting", "waiting"], ["active", "active"], ["delayed", "delayed"],
  ["paused", "paused"], ["waiting-children", "waiting_children"], ["completed", "completed"], ["failed", "failed"],
])
const PARKED_SETTLED_TASK_STATUSES = new Set(["discovered", "analyzing", "generating_materials", "queued", "filling", "waiting_for_user",
  "waiting_for_authorization", "submitted", "skipped", "failed", "cancelled"])
const PARKED_SETTLED_TASK_CHECKPOINTS = new Set(["form_filled", "submission_authorized", "browser_active", "submission_request_started",
  "submission_uncertain", "submission_verified", "submission_blocked", "user_takeover", "turn_stopped_before_submit",
  "execution_failed", "worker_failed"])
const PARKED_SETTLED_SUBMIT_ERROR_CODES = new Set(["invalid_input", "submission_scope_mismatch", "target_not_found",
  "submission_attempt_fenced", "submission_in_flight", "idempotency_conflict", "idempotency_replay", "invalid_state", "not_found",
  "approval_integrity_error", "approval_not_found", "approval_revision_mismatch", "approval_already_consumed",
  "approval_not_approved", "approval_expired", "approval_nonce_mismatch", "approval_scope_mismatch", "approval_reservation_conflict",
  "stale_artifact", "submission_guard_denied", "reviewed_submission_invalid", "reviewed_submission_adapter_unavailable",
  "provider_invalid_response", "browser_failed", "submission_failed", "provider_error"])
const PARKED_SETTLED_JOB_STATUSES = new Set(["saved", "applied", "interview", "offer", "rejected"])
const PARKED_SETTLED_JOB_STATES = new Set(["draft", "ready_to_apply", "queued", "submitting", "submitted"])
const PARKED_SETTLED_APPROVAL_STATES = new Set(["pending", "approved", "consumed", "rejected", "expired"])
const PARKED_SETTLED_ATTEMPT_STATES = new Set(["reserved", "submitted", "failed"])
const PARKED_SETTLED_TURN_DIAGNOSTIC_STATUSES = new Set(["queued", "in_progress", "waiting_for_dependency",
  "waiting_for_approval", "waiting_for_user", "waiting_for_tool", "completed", "failed", "interrupted", "cancelled"])
const PARKED_SETTLED_ROOT_DIAGNOSTIC_STATUSES = new Set(["queued", "running", "waiting", "waiting_for_user",
  "waiting_for_dependency", "retrying", "completed", "failed", "interrupted", "cancelled", "closed"])
const PARKED_SETTLED_STEP_DIAGNOSTIC_STATUSES = new Set(["streaming", "waiting_for_tool", "waiting_for_approval",
  "waiting_for_user", "completed", "failed", "interrupted"])
const PARKED_SETTLED_EVENT_TYPES = ["submission_queued", "submission_execution_started", "submission_execution_settled",
  "submission_terminal_observed"] as const
type ParkedSettledSyntheticScope = Readonly<{ userId: string; sessionId: string; jobId: string; applicationTaskId: string
  fillTurnId: string; workerTaskId: string; approvalId: string; constraintHash: string; artifactHash: string; rootTaskId: string; dispatchId: string }>
type ParkedSettledSyntheticReadResult<T> = Readonly<{ available: true; value: T }> | Readonly<{ available: false }>
type ParkedSettledSyntheticDatabase = Readonly<{
  dispatch: ParkedSettledSyntheticReadResult<unknown>
  applicationTask: ParkedSettledSyntheticReadResult<unknown>
  job: ParkedSettledSyntheticReadResult<unknown>
  approval: ParkedSettledSyntheticReadResult<unknown>
  attempts: ParkedSettledSyntheticReadResult<unknown>
  events: ParkedSettledSyntheticReadResult<unknown>
  settledResume: ParkedSettledSyntheticReadResult<unknown>
}>
type ParkedSettledSyntheticReadback = Readonly<{
  database: ParkedSettledSyntheticReadResult<ParkedSettledSyntheticDatabase>
  queue: ParkedSettledSyntheticReadResult<unknown>
}>
type ParkedSettledResumeDetail = "unavailable" | "invalid" | "none" | "ambiguous" | "row_identity_mismatch"
  | "payload_invalid" | "payload_context_mismatch" | "payload_evidence_mismatch" | "ack_pending" | "acknowledged" | "ack_storage_mismatch"
type ParkedSettledAckReadback = Readonly<{
  database: ParkedSettledSyntheticReadResult<ParkedSettledSyntheticDatabase>
  turn: ParkedSettledSyntheticReadResult<unknown>
  root: ParkedSettledSyntheticReadResult<unknown>
  steps: ParkedSettledSyntheticReadResult<unknown>
  turnDispatch?: ParkedSettledSyntheticReadResult<unknown>
  submitDispatch?: ParkedSettledSyntheticReadResult<unknown>
}>
type ParkedSettledSyntheticDiagnostic = Readonly<{
  queueResumeReturned: boolean
  markers: Readonly<{ receiverArmed: boolean; workerArmed: boolean; receiverAccepted: boolean; captureBound: boolean;
    transportSelection: string; transportReady: string; captureStatus: string; captureDetail: string; releaseOutcome: string;
    startAcknowledged: boolean; receiptObserving: boolean }>
  dispatch: Readonly<{ publication: string; attempts: string; error: string }>
  queueJob: string
  lifecycle: Readonly<{
    applicationTask: Readonly<{ status: string; checkpoint: string; workerTaskIdMatches: boolean | null; errorCode: string; uncertaintyCause: string }>
    job: Readonly<{ status: string; workflowState: string }>
    approval: Readonly<{ status: string; consumed: boolean | null; identityMatches: boolean | null }>
    attempt: Readonly<{ count: string; state: string; identityMatches: boolean | null }>
    events: Readonly<{ queued: string; started: string; settled: string; observed: string; executionPair: string }>
    settledResume: string
    settledResumeDetail: ParkedSettledResumeDetail
  }>
}>

function safeDiagnosticRead<T>(read: () => Promise<T>): Promise<ParkedSettledSyntheticReadResult<T>> {
  return read().then(value => ({ available: true as const, value }), () => ({ available: false as const }))
}

function diagnosticRow(value: unknown): { row?: Record<string, unknown>; state: "one" | "missing" | "ambiguous" | "invalid" | "unavailable" } {
  if (!Array.isArray(value)) return { state: "invalid" }
  if (value.length === 0) return { state: "missing" }
  if (value.length !== 1) return { state: "ambiguous" }
  const row = jsonRecord(value[0])
  return row ? { row, state: "one" } : { state: "invalid" }
}

function diagnosticState(value: unknown, allowed: ReadonlySet<string>, missing: string): string {
  if (value === null || value === undefined) return missing
  return typeof value === "string" && allowed.has(value) ? value : "other"
}

function diagnosticIdentityMatches(row: Record<string, unknown> | undefined, expected: Record<string, unknown>): boolean | null {
  return row ? Object.entries(expected).every(([key, value]) => row[key] === value) : null
}

function diagnosticCount(count: number): "none" | "one" | "multiple" {
  return count === 0 ? "none" : count === 1 ? "one" : "multiple"
}

function exactSyntheticEvent(event: Record<string, unknown>, scope: ParkedSettledSyntheticScope, type: string): boolean {
  const data = jsonRecord(event.data)
  if (!data || event.type !== type) return false
  const identity = { applicationTaskId: scope.applicationTaskId, userId: scope.userId, jobId: scope.jobId,
    sessionId: scope.sessionId, fillTurnId: scope.fillTurnId, workerTaskId: scope.workerTaskId,
    approvalId: scope.approvalId, constraintHash: scope.constraintHash }
  if (!Object.entries(identity).every(([key, value]) => data[key] === value)) return false
  if (type === "submission_queued") return event.actor === "user"
    && isDeepStrictEqual(data, { ...identity, receiptId: scope.approvalId })
  if (event.actor !== "worker") return false
  if (type === "submission_execution_started" || type === "submission_execution_settled") {
    return typeof data.executionId === "string" && data.executionId.length > 0
      && Object.keys(data).sort().join(",") === ["applicationTaskId", "approvalId", "constraintHash", "executionId", "fillTurnId",
        "jobId", "sessionId", "userId", "workerTaskId"].sort().join(",")
  }
  const terminalKeys = ["applicationTaskId", "userId", "jobId", "sessionId", "fillTurnId", "workerTaskId", "approvalId",
    "receiptId", "constraintHash", "terminalState", "attemptsMade", "attempts"].sort()
  return type === "submission_terminal_observed" && Object.keys(data).sort().join(",") === terminalKeys.join(",")
    && data.receiptId === scope.approvalId && (data.terminalState === "completed" || data.terminalState === "failed")
    && Number.isSafeInteger(data.attemptsMade) && Number.isSafeInteger(data.attempts) && Number(data.attemptsMade) >= 0
    && Number(data.attempts) >= 1 && (data.terminalState !== "failed" || Number(data.attemptsMade) >= Number(data.attempts))
}

function diagnosticEventCategory(
  events: readonly Record<string, unknown>[] | null, type: typeof PARKED_SETTLED_EVENT_TYPES[number],
  scope: ParkedSettledSyntheticScope,
): { category: string; exact: Record<string, unknown>[] } {
  if (!events) return { category: "unavailable", exact: [] }
  if (events.length >= PARKED_SETTLED_SYNTHETIC_EVENT_LIMIT) return { category: "ambiguous", exact: [] }
  const typed = events.filter(event => event.type === type)
  const exact = typed.filter(event => exactSyntheticEvent(event, scope, type))
  if (typed.length !== exact.length) return { category: "mismatch", exact: [] }
  return { category: diagnosticCount(exact.length), exact }
}

function projectParkedSettledLifecycle(
  database: ParkedSettledSyntheticDatabase | null, scope: ParkedSettledSyntheticScope,
) {
  const unavailable = { available: false } as const
  const taskRead = database?.applicationTask ?? unavailable, jobRead = database?.job ?? unavailable
  const approvalRead = database?.approval ?? unavailable, attemptRead = database?.attempts ?? unavailable
  const eventsRead = database?.events ?? unavailable, resumeRead = database?.settledResume ?? unavailable
  const taskRows = taskRead.available ? diagnosticRow(taskRead.value) : { state: "unavailable" as const }
  const taskIdentity = taskRows.state === "one" ? diagnosticIdentityMatches(taskRows.row, {
    id: scope.applicationTaskId, userId: scope.userId, jobId: scope.jobId, sessionId: scope.sessionId,
    fillTurnId: scope.fillTurnId, fillTurnSessionId: scope.sessionId, fillTurnUserId: scope.userId,
  }) : null
  const exactWorker = taskIdentity === true && taskRows.row?.workerTaskId === scope.workerTaskId
  const errorCode = taskIdentity === false || (taskIdentity === true && !exactWorker) ? "mismatch"
    : taskIdentity !== true ? taskRows.state
      : taskRows.row?.status !== "failed" || taskRows.row?.checkpoint !== "execution_failed" ? "not_applicable"
        : diagnosticState(taskRows.row?.error, PARKED_SETTLED_SUBMIT_ERROR_CODES, "none")
  const task = { errorCode, status: taskIdentity === true ? diagnosticState(taskRows.row?.status, PARKED_SETTLED_TASK_STATUSES, "missing")
      : taskIdentity === false ? "mismatch" : taskRows.state,
    checkpoint: taskIdentity === true ? diagnosticState(taskRows.row?.checkpoint, PARKED_SETTLED_TASK_CHECKPOINTS, "none")
      : taskIdentity === false ? "mismatch" : taskRows.state,
    uncertaintyCause: taskIdentity === true && taskRows.row?.status === "waiting_for_user"
      && taskRows.row?.checkpoint === "submission_uncertain" ? diagnosticSubmissionUncertaintyCause(taskRows.row.error)
      : taskIdentity === false ? "mismatch" : taskRows.state === "one" ? "not_applicable" : taskRows.state,
    workerTaskIdMatches: taskIdentity === true
      ? typeof taskRows.row?.workerTaskId === "string" ? taskRows.row.workerTaskId === scope.workerTaskId
        : taskRows.row?.workerTaskId === null ? false : null
      : null }

  const jobRows = jobRead.available ? diagnosticRow(jobRead.value) : { state: "unavailable" as const }
  const jobIdentity = jobRows.state === "one" ? diagnosticIdentityMatches(jobRows.row, { id: scope.jobId, userId: scope.userId }) : null
  const job = { status: jobIdentity === true ? diagnosticState(jobRows.row?.status, PARKED_SETTLED_JOB_STATUSES, "missing")
      : jobIdentity === false ? "mismatch" : jobRows.state,
    workflowState: jobIdentity === true ? diagnosticState(jobRows.row?.workflowState, PARKED_SETTLED_JOB_STATES, "missing")
      : jobIdentity === false ? "mismatch" : jobRows.state }

  const approvalRows = approvalRead.available ? diagnosticRow(approvalRead.value) : { state: "unavailable" as const }
  const approvalIdentity = approvalRows.state === "one" ? diagnosticIdentityMatches(approvalRows.row, {
    id: scope.approvalId, userId: scope.userId, sessionId: scope.sessionId, turnId: scope.fillTurnId,
    taskId: scope.applicationTaskId, jobId: scope.jobId, toolCallId: `application-submit:${scope.applicationTaskId}`,
    type: "submit_application", scopeHash: scope.constraintHash, resourceHash: scope.artifactHash,
  }) : null
  const approval = { status: approvalIdentity === true
    ? diagnosticState(approvalRows.row?.status, PARKED_SETTLED_APPROVAL_STATES, "missing")
    : approvalIdentity === false ? "mismatch" : approvalRows.state,
    consumed: approvalIdentity === true ? approvalRows.row?.consumedAt instanceof Date ? true
      : approvalRows.row?.consumedAt === null ? false : null
      : approvalIdentity === false ? null : approvalIdentity,
    identityMatches: approvalIdentity }

  const attemptRows = attemptRead.available ? diagnosticRow(attemptRead.value) : { state: "unavailable" as const }
  const attemptIdentity = attemptRows.state === "one" ? typeof attemptRows.row?.id === "string" && attemptRows.row.id.length > 0
    && diagnosticIdentityMatches(attemptRows.row, {
    userId: scope.userId, jobId: scope.jobId, receiptId: scope.approvalId,
    constraintHash: scope.constraintHash, artifactHash: scope.artifactHash,
  }) : null
  const attempt = { count: attemptRows.state === "one" ? "one" : attemptRows.state === "missing" ? "none"
    : attemptRows.state === "ambiguous" ? "multiple" : attemptRows.state,
    state: attemptIdentity === true ? diagnosticState(attemptRows.row?.state, PARKED_SETTLED_ATTEMPT_STATES, "missing")
      : attemptIdentity === false ? "mismatch" : attemptRows.state,
    identityMatches: attemptIdentity }

  const rawEvents = eventsRead.available ? eventsRead.value : null
  const parsedEvents = Array.isArray(rawEvents) ? rawEvents.map(jsonRecord).filter((row): row is Record<string, unknown> => row !== null) : null
  const events = Array.isArray(rawEvents) && parsedEvents?.length === rawEvents.length ? parsedEvents : null
  const eventCategories = PARKED_SETTLED_EVENT_TYPES.map(type => diagnosticEventCategory(events, type, scope))
  const [queued, started, settled, observed] = eventCategories
  const executionPair = !events ? "unavailable" : events.length >= PARKED_SETTLED_SYNTHETIC_EVENT_LIMIT ? "ambiguous"
    : started!.category === "mismatch" || settled!.category === "mismatch" ? "mismatch"
      : started!.exact.length > 1 || settled!.exact.length > 1 ? "multiple"
        : started!.exact.length === 0 && settled!.exact.length === 0 ? "none"
          : started!.exact.length === 1 && settled!.exact.length === 1
            ? jsonRecord(started!.exact[0]?.data)?.executionId === jsonRecord(settled!.exact[0]?.data)?.executionId
              ? "exact_pair" : "mismatch"
            : started!.exact.length === 1 ? "started_only" : "settled_only"

  let settledResume = "unavailable"
  let settledResumeDetail: ParkedSettledResumeDetail = "unavailable"
  if (resumeRead.available) {
    const rawResumes = resumeRead.value
    const parsedResumes = Array.isArray(rawResumes) ? rawResumes.map(jsonRecord).filter((row): row is Record<string, unknown> => row !== null) : null
    const resumes = Array.isArray(rawResumes) && parsedResumes?.length === rawResumes.length ? parsedResumes : null
    if (!resumes) { settledResume = "invalid"; settledResumeDetail = "invalid" }
    else if (resumes.length === 0) { settledResume = "none"; settledResumeDetail = "none" }
    else if (resumes.length !== 1) { settledResume = "ambiguous"; settledResumeDetail = "ambiguous" }
    else {
      const row = resumes[0]!, payload = jsonRecord(row.payload)
      const expectedKeys = ["schemaVersion", "constraintHash", "applicationTaskId", "userId", "jobId", "sessionId", "fillTurnId",
        "workerTaskId", "rootTaskId", "approvalId", "submissionAttemptId", "executionId", "startedEventId", "settledEventId", "terminalEventId"].sort()
      const expectedDigest = createHash("sha256").update(JSON.stringify([scope.applicationTaskId, scope.fillTurnId]), "utf8").digest("hex")
      const attemptRow = attemptIdentity === true ? attemptRows.row : undefined
      const startEventId = started!.exact[0]?.id, settledEventId = settled!.exact[0]?.id, observedEventId = observed!.exact[0]?.id
      const executionId = jsonRecord(started!.exact[0]?.data)?.executionId
      const eventsExact = executionPair === "exact_pair" && observed!.exact.length === 1
        && typeof executionId === "string" && startEventId === `evt_${executionId}`
        && new Set([startEventId, settledEventId, observedEventId]).size === 3
      const payloadShapeMatches = payload && Object.keys(payload).sort().join(",") === expectedKeys.join(",")
        && payload.schemaVersion === "agent-harness.v2.settled-approved-fill-resume.v1"
      const payloadContextMatches = payloadShapeMatches && payload!.constraintHash === scope.constraintHash
        && payload!.applicationTaskId === scope.applicationTaskId
        && payload!.userId === scope.userId && payload!.jobId === scope.jobId && payload!.sessionId === scope.sessionId
        && payload!.fillTurnId === scope.fillTurnId && payload!.workerTaskId === scope.workerTaskId
        && payload!.rootTaskId === scope.rootTaskId && payload!.approvalId === scope.approvalId
      const payloadEvidenceMatches = payloadContextMatches && attemptRow && payload!.submissionAttemptId === attemptRow.id
        && eventsExact && payload!.executionId === executionId && payload!.startedEventId === startEventId
        && payload!.settledEventId === settledEventId && payload!.terminalEventId === observedEventId
      const rowMatches = row.topic === "agent.reviewed-fill.settled-resume" && row.aggregateId === scope.sessionId
        && row.id === `settled-fill-resume-outbox-${expectedDigest}` && row.idempotencyKey === `settled-fill-resume:${expectedDigest}`
      if (!rowMatches) { settledResume = "mismatch"; settledResumeDetail = "row_identity_mismatch" }
      else if (!payloadShapeMatches) { settledResume = "present_unverified"; settledResumeDetail = "payload_invalid" }
      else if (!payloadContextMatches) { settledResume = "present_unverified"; settledResumeDetail = "payload_context_mismatch" }
      else if (!payloadEvidenceMatches) { settledResume = "present_unverified"; settledResumeDetail = "payload_evidence_mismatch" }
      else {
        settledResume = "exact"
        settledResumeDetail = row.publishedAt === null && row.attemptCount === 0 && row.lastError === null ? "ack_pending"
          : row.publishedAt instanceof Date && Number.isFinite(row.publishedAt.getTime()) && row.attemptCount === 1 && row.lastError === null
            ? "acknowledged" : "ack_storage_mismatch"
      }
    }
  }
  return { applicationTask: task, job, approval, attempt,
    events: { queued: queued!.category, started: started!.category, settled: settled!.category,
      observed: observed!.category, executionPair }, settledResume, settledResumeDetail }
}

type ParkedSettledAckState = "absent" | "ambiguous" | "mismatched" | "exact_pending" | "exact_acknowledged" | "unavailable"

function projectParkedSettledAckState(
  receiptIdentity: string, receiptRead: ParkedSettledSyntheticReadResult<unknown>,
): ParkedSettledAckState {
  if (!receiptRead.available) return "unavailable"
  if (receiptIdentity === "none") return "absent"
  if (receiptIdentity === "ambiguous") return "ambiguous"
  if (receiptIdentity !== "exact") return "mismatched"
  const rows = diagnosticRow(receiptRead.value)
  if (rows.state === "ambiguous") return "ambiguous"
  if (rows.state !== "one") return rows.state === "unavailable" ? "unavailable" : "mismatched"
  const row = rows.row!
  if (row.publishedAt === null && row.attemptCount === 0 && row.lastError === null) return "exact_pending"
  if (row.publishedAt instanceof Date && Number.isFinite(row.publishedAt.getTime())
    && row.attemptCount === 1 && row.lastError === null) return "exact_acknowledged"
  return "mismatched"
}

type ParkedSettledDispatchState = "missing" | "pending" | "published" | "ambiguous" | "unavailable"

function projectParkedSettledDispatchState(read: ParkedSettledSyntheticReadResult<unknown> | undefined,
  scope: ParkedSettledSyntheticScope, kind: "turn" | "submit"): ParkedSettledDispatchState {
  if (!read?.available) return "unavailable"
  const rows = diagnosticRow(read.value)
  if (rows.state === "missing" || rows.state === "ambiguous") return rows.state
  if (rows.state !== "one" || !rows.row) return "unavailable"
  const row = rows.row, payload = jsonRecord(row.payload)
  if (row.ownerUserId !== scope.userId || row.aggregateId !== scope.sessionId || typeof row.id !== "string" || !row.id
    || !payload || !Number.isSafeInteger(row.attemptCount) || Number(row.attemptCount) < 0
    || (row.lastError !== null && typeof row.lastError !== "string")) return "unavailable"
  if (kind === "turn") {
    if (row.topic !== "agent.turn.dispatch" || row.idempotencyKey !== `turn-dispatch:${scope.fillTurnId}`
      || typeof payload.ownerId !== "string" || !payload.ownerId.trim()
      || !isDeepStrictEqual(payload, { sessionId: scope.sessionId, turnId: scope.fillTurnId, ownerId: payload.ownerId })) return "unavailable"
  } else {
    const identity: ApplyTaskSubmitIdentity = { userId: scope.userId, sessionId: scope.sessionId, jobId: scope.jobId,
      applicationTaskId: scope.applicationTaskId, fillTurnId: scope.fillTurnId, receiptId: scope.approvalId, constraintHash: scope.constraintHash }
    const digest = createHash("sha256").update(JSON.stringify([scope.applicationTaskId, scope.fillTurnId, scope.approvalId])).digest("hex")
    const submit = payload.submitPayload
    if (!isApprovalHash(scope.constraintHash) || !matchesApplyTaskSubmitPayload(submit, identity)) return "unavailable"
    const { applyUrl, personaId, resumePath, coverLetterPath, dryRun } = submit
    const expectedSubmit = { ...identity, operation: "submit", applyUrl, personaId, resumePath,
      ...(coverLetterPath === undefined ? {} : { coverLetterPath }), ...(dryRun === undefined ? {} : { dryRun }) }
    if (row.topic !== "application.submit.dispatch" || row.id !== scope.dispatchId || row.id !== `application-submit-outbox-${digest}`
      || row.idempotencyKey !== `application-submit:${digest}` || scope.workerTaskId !== `apply-submit-${digest}`
      || !isDeepStrictEqual(payload, { ...identity, workerTaskId: scope.workerTaskId, submitPayload: expectedSubmit })) return "unavailable"
  }
  if (row.publishedAt === null) return "pending"
  return row.publishedAt instanceof Date && Number.isFinite(row.publishedAt.getTime()) && Number(row.attemptCount) > 0
    ? "published" : "unavailable"
}

function presenceCategory(row: Record<string, unknown> | undefined, field: string): "present" | "absent" | "unavailable" {
  if (!row || !Object.hasOwn(row, field) || row[field] === undefined) return "unavailable"
  return row[field] === null ? "absent" : "present"
}

function projectParkedSettledTurn(read: ParkedSettledSyntheticReadResult<unknown>, scope: ParkedSettledSyntheticScope) {
  const rows = read.available ? diagnosticRow(read.value) : { state: "unavailable" as const }
  const identity = rows.state === "one" ? diagnosticIdentityMatches(rows.row, {
    id: scope.fillTurnId, userId: scope.userId, sessionId: scope.sessionId, rootTaskId: scope.rootTaskId,
  }) : null
  const exact = identity === true ? rows.row : undefined
  return {
    state: identity === true ? "exact" : identity === false ? "mismatch" : rows.state,
    status: exact ? diagnosticState(exact.status, PARKED_SETTLED_TURN_DIAGNOSTIC_STATUSES, "other")
      : identity === false ? "mismatch" : rows.state,
    lease: {
      owner: presenceCategory(exact, "leaseOwnerId"),
      started: presenceCategory(exact, "leaseStartedAt"),
      expires: presenceCategory(exact, "leaseExpiresAt"),
    },
  }
}

function projectParkedSettledRoot(read: ParkedSettledSyntheticReadResult<unknown>, scope: ParkedSettledSyntheticScope) {
  const rows = read.available ? diagnosticRow(read.value) : { state: "unavailable" as const }
  const identity = rows.state === "one" ? diagnosticIdentityMatches(rows.row, {
    id: scope.rootTaskId, rootTaskId: scope.rootTaskId, sessionId: scope.sessionId, turnId: scope.fillTurnId,
    parentTaskId: null, role: "orchestrator", taskType: "root", depth: 0, ownerUserId: scope.userId,
  }) : null
  const exact = identity === true ? rows.row : undefined
  return {
    state: identity === true ? "exact" : identity === false ? "mismatch" : rows.state,
    status: exact ? diagnosticState(exact.status, PARKED_SETTLED_ROOT_DIAGNOSTIC_STATUSES, "other")
      : identity === false ? "mismatch" : rows.state,
    lease: { owner: presenceCategory(exact, "leaseOwner"), expires: presenceCategory(exact, "leaseExpiresAt") },
  }
}

function projectParkedSettledLatestStep(read: ParkedSettledSyntheticReadResult<unknown>, scope: ParkedSettledSyntheticScope) {
  if (!read.available) return { state: "unavailable", status: "unavailable" }
  if (!Array.isArray(read.value)) return { state: "invalid", status: "invalid" }
  if (read.value.length === 0) return { state: "missing", status: "missing" }
  if (read.value.length > 2) return { state: "invalid", status: "invalid" }
  const row = jsonRecord(read.value[0])
  if (!row) return { state: "invalid", status: "invalid" }
  if (!Number.isSafeInteger(row.ordinal) || Number(row.ordinal) < 1
    || !Number.isSafeInteger(row.attempt) || Number(row.attempt) < 1) return { state: "invalid", status: "invalid" }
  if (read.value.length === 2) {
    const next = jsonRecord(read.value[1])
    if (!next || !Number.isSafeInteger(next.ordinal) || !Number.isSafeInteger(next.attempt)) return { state: "invalid", status: "invalid" }
    if (row.ordinal === next.ordinal && row.attempt === next.attempt) return { state: "ambiguous", status: "ambiguous" }
    if (Number(next.ordinal) > Number(row.ordinal)
      || next.ordinal === row.ordinal && Number(next.attempt) > Number(row.attempt)) return { state: "invalid", status: "invalid" }
  }
  if (row.sessionId !== scope.sessionId || row.turnId !== scope.fillTurnId
    || row.taskId !== null && row.taskId !== scope.rootTaskId) return { state: "mismatch", status: "mismatch" }
  return { state: "exact", status: diagnosticState(row.status, PARKED_SETTLED_STEP_DIAGNOSTIC_STATUSES, "other") }
}

function projectParkedSettledAckTimeoutDiagnostic(
  scope: ParkedSettledSyntheticScope, readback: ParkedSettledAckReadback,
) {
  const database = readback.database.available ? readback.database.value : null
  const lifecycle = projectParkedSettledLifecycle(database, scope)
  const turn = projectParkedSettledTurn(readback.turn, scope)
  const root = projectParkedSettledRoot(readback.root, scope)
  const latestStep = turn.state === "exact" && root.state === "exact"
    ? projectParkedSettledLatestStep(readback.steps, scope)
    : { state: turn.state !== "exact" ? turn.state : root.state, status: "unavailable" }
  return {
    settledResume: projectParkedSettledAckState(lifecycle.settledResume, database?.settledResume ?? { available: false }),
    settledResumeDetail: lifecycle.settledResumeDetail,
    turnDispatch: turn.state === "exact" ? projectParkedSettledDispatchState(readback.turnDispatch, scope, "turn") : "unavailable",
    submitDispatch: turn.state === "exact" ? projectParkedSettledDispatchState(readback.submitDispatch, scope, "submit") : "unavailable",
    turn, root, latestStep,
  }
}

function projectParkedSettledSyntheticDiagnostic(input: Readonly<{
  queueResumeReturned: boolean
  receiverLines: readonly string[] | undefined
  workerLines: readonly string[] | undefined
  scope: ParkedSettledSyntheticScope
  readback: ParkedSettledSyntheticReadback | null
}>): ParkedSettledSyntheticDiagnostic {
  const has = (lines: readonly string[] | undefined, marker: string) => lines?.includes(marker) === true
  const markerState = (lines: readonly string[] | undefined, prefix: string, allowed: ReadonlySet<string>) => {
    const matches = (lines ?? []).filter(line => line.startsWith(prefix))
    if (matches.length === 0) return "not_observed"
    if (matches.length !== 1) return "ambiguous"
    const state = matches[0]!.slice(prefix.length)
    return allowed.has(state) ? state : "invalid"
  }
  const transportReady = markerState(input.workerLines, PARKED_SETTLED_TRANSPORT_READY, new Set([""]))
  let publication = "unavailable", attempts = "unavailable", error = "unavailable", queueJob = "unavailable"
  const readback = input.readback
  if (readback) {
    if (readback.database.available && readback.database.value.dispatch.available) {
      const rows = readback.database.value.dispatch.value
      if (!Array.isArray(rows)) publication = "invalid"
      else if (rows.length === 0) publication = "missing"
      else if (rows.length !== 1) publication = "ambiguous"
      else {
        const row = jsonRecord(rows[0])
        if (!row || row.id !== input.scope.dispatchId || row.aggregateId !== input.scope.sessionId || row.topic !== "application.submit.dispatch") {
          publication = "mismatch"
        } else {
          publication = row.publishedAt === null ? "unpublished"
            : row.publishedAt instanceof Date && Number.isFinite(row.publishedAt.getTime()) ? "published" : "invalid"
          attempts = typeof row.attemptCount === "number" && Number.isSafeInteger(row.attemptCount) && row.attemptCount >= 0
            ? row.attemptCount === 0 ? "zero" : "positive" : "invalid"
          error = diagnosticSubmitOutboxErrorCategory(row.lastError)
        }
      }
    }
    if (readback.queue.available) {
      queueJob = readback.queue.value === null ? "absent"
        : typeof readback.queue.value === "string"
          ? PARKED_SETTLED_QUEUE_STATES.get(readback.queue.value) ?? "other" : "invalid"
    }
  }
  return {
    queueResumeReturned: input.queueResumeReturned === true,
    markers: {
      receiverArmed: has(input.receiverLines, "REVIEWED_MULTIPART_RECEIVER_ARMED"),
      workerArmed: has(input.workerLines, "PARKED_SETTLED_APPLY_ARMED"),
      receiverAccepted: has(input.receiverLines, "REVIEWED_MULTIPART_RECEIVER_ACCEPTED"),
      captureBound: has(input.workerLines, "REVIEWED_MULTIPART_CAPTURE bound"),
      transportSelection: markerState(input.workerLines, PARKED_SETTLED_TRANSPORT_SELECTION_PREFIX, PARKED_SETTLED_TRANSPORT_SELECTIONS),
      transportReady: transportReady === "" ? "observed" : transportReady,
      captureStatus: markerState(input.workerLines, PARKED_SETTLED_CAPTURE_PREFIX, PARKED_SETTLED_CAPTURE_STATES),
      captureDetail: markerState(input.workerLines, PARKED_SETTLED_CAPTURE_DETAIL_PREFIX, PARKED_SETTLED_CAPTURE_DETAIL_STATES),
      releaseOutcome: markerState(input.workerLines, PARKED_SETTLED_RELEASE_PREFIX, PARKED_SETTLED_RELEASE_STATES),
      startAcknowledged: has(input.workerLines, "REVIEWED_MULTIPART_START_ACKNOWLEDGED"),
      receiptObserving: has(input.workerLines, "REVIEWED_MULTIPART_RECEIPT_OBSERVING"),
    },
    dispatch: { publication, attempts, error }, queueJob,
    lifecycle: projectParkedSettledLifecycle(readback?.database.available ? readback.database.value : null, input.scope),
  }
}

async function settleParkedSettledSyntheticReadbacks<T, U>(
  dispatchRead: Promise<T>, queueRead: Promise<U>,
): Promise<readonly [ParkedSettledSyntheticReadResult<T>, ParkedSettledSyntheticReadResult<U>]> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<"deadline">(resolve => {
    timer = setTimeout(() => resolve("deadline"), PARKED_SETTLED_SYNTHETIC_READBACK_MS)
  })
  const withinDeadline = <V>(read: Promise<V>): Promise<ParkedSettledSyntheticReadResult<V>> => Promise.race([
    read.then(value => ({ available: true as const, value }), () => ({ available: false as const })),
    deadline.then(() => ({ available: false as const })),
  ])
  try {
    return await Promise.all([withinDeadline(dispatchRead), withinDeadline(queueRead)])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function readParkedSettledSyntheticDiagnostic(input: Readonly<{
  queue: InstanceType<typeof Queue>
  scope: ParkedSettledSyntheticScope
  queueResumeReturned: boolean
  receiverLines: readonly string[] | undefined
  workerLines: readonly string[] | undefined
}>): Promise<ParkedSettledSyntheticDiagnostic> {
  try {
    const databasePromise = Promise.resolve().then(async (): Promise<ParkedSettledSyntheticDatabase> => {
      const resumeDigest = createHash("sha256")
        .update(JSON.stringify([input.scope.applicationTaskId, input.scope.fillTurnId]), "utf8").digest("hex")
      const [dispatch, applicationTask, job, approval, attempts, events, settledResume] = await Promise.all([
        safeDiagnosticRead(() => testDb.$queryRaw<Array<{ id: string; aggregateId: string; topic: string; publishedAt: Date | null;
          attemptCount: number; lastError: string | null }>>`
          SELECT outbox."id", outbox."aggregateId", outbox."topic", outbox."publishedAt", outbox."attemptCount", outbox."lastError"
          FROM "agent_outbox" AS outbox
          JOIN "agent_sessions" AS session ON session."id" = outbox."aggregateId" AND session."userId" = ${input.scope.userId}
          WHERE outbox."id" = ${input.scope.dispatchId} AND outbox."aggregateId" = ${input.scope.sessionId}
            AND outbox."topic" = 'application.submit.dispatch' AND session."id" = ${input.scope.sessionId}
          LIMIT 2`),
        safeDiagnosticRead(() => testDb.applicationTask.findMany({ where: { id: input.scope.applicationTaskId,
          userId: input.scope.userId, sessionId: input.scope.sessionId, jobId: input.scope.jobId, fillTurnId: input.scope.fillTurnId }, take: 2,
          select: { id: true, userId: true, jobId: true, sessionId: true, fillTurnId: true, fillTurnSessionId: true,
            fillTurnUserId: true, workerTaskId: true, status: true, checkpoint: true, error: true } })),
        safeDiagnosticRead(() => testDb.job.findMany({ where: { id: input.scope.jobId, userId: input.scope.userId }, take: 2,
          select: { id: true, userId: true, status: true, workflowState: true } })),
        safeDiagnosticRead(() => testDb.agentApproval.findMany({ where: { id: input.scope.approvalId, userId: input.scope.userId,
          sessionId: input.scope.sessionId }, take: 2, select: { id: true, userId: true, sessionId: true, turnId: true, taskId: true,
            toolCallId: true, jobId: true, type: true, status: true, consumedAt: true, scopeHash: true, resourceHash: true } })),
        safeDiagnosticRead(() => testDb.submissionAttempt.findMany({ where: { receiptId: input.scope.approvalId,
          userId: input.scope.userId, jobId: input.scope.jobId }, take: 2, select: { id: true, userId: true, jobId: true,
            receiptId: true, constraintHash: true, artifactHash: true, state: true } })),
        safeDiagnosticRead(() => testDb.applicationTaskEvent.findMany({ where: { taskId: input.scope.applicationTaskId,
          type: { in: [...PARKED_SETTLED_EVENT_TYPES] } }, take: PARKED_SETTLED_SYNTHETIC_EVENT_LIMIT,
          select: { id: true, type: true, actor: true, data: true } })),
        safeDiagnosticRead(() => testDb.$queryRaw<Array<{ id: string; topic: string; aggregateId: string; idempotencyKey: string;
          payload: unknown; publishedAt: Date | null; attemptCount: number; lastError: string | null }>>`
          SELECT outbox."id", outbox."topic", outbox."aggregateId", outbox."idempotencyKey", outbox."payload",
            outbox."publishedAt", outbox."attemptCount", outbox."lastError"
          FROM "agent_outbox" AS outbox
          JOIN "agent_sessions" AS session ON session."id" = outbox."aggregateId" AND session."userId" = ${input.scope.userId}
          WHERE outbox."aggregateId" = ${input.scope.sessionId}
            AND outbox."topic" = 'agent.reviewed-fill.settled-resume'
            AND (outbox."payload"->>'fillTurnId' = ${input.scope.fillTurnId}
              OR outbox."id" = ${`settled-fill-resume-outbox-${resumeDigest}`}
              OR outbox."idempotencyKey" = ${`settled-fill-resume:${resumeDigest}`})
          LIMIT 2`),
      ])
      return { dispatch, applicationTask, job, approval, attempts, events, settledResume }
    })
    const [databaseResult, queueRead] = await settleParkedSettledSyntheticReadbacks(
      databasePromise,
      Promise.resolve().then(async () => {
        const job = await input.queue.getJob(input.scope.workerTaskId)
        return job ? await job.getState() : null
      }),
    )
    const readback: ParkedSettledSyntheticReadback = {
      database: databaseResult.available ? databaseResult : { available: false },
      queue: queueRead.available ? queueRead : { available: false },
    }
    return projectParkedSettledSyntheticDiagnostic({ ...input, readback })
  } catch {
    return projectParkedSettledSyntheticDiagnostic({ ...input, readback: null })
  }
}

async function readParkedSettledFinalAckTimeoutDiagnostic(
  scope: ParkedSettledSyntheticScope,
): Promise<ReturnType<typeof projectParkedSettledAckTimeoutDiagnostic>> {
  const unavailable: ParkedSettledSyntheticReadResult<unknown> = { available: false }
  try {
    const resumeDigest = createHash("sha256")
      .update(JSON.stringify([scope.applicationTaskId, scope.fillTurnId]), "utf8").digest("hex")
    const submitDigest = createHash("sha256")
      .update(JSON.stringify([scope.applicationTaskId, scope.fillTurnId, scope.approvalId]), "utf8").digest("hex")
    const databasePromise = Promise.resolve().then(async (): Promise<ParkedSettledSyntheticDatabase> => {
      const [attempts, events, settledResume] = await Promise.all([
        safeDiagnosticRead(() => testDb.submissionAttempt.findMany({ where: { receiptId: scope.approvalId,
          userId: scope.userId, jobId: scope.jobId }, take: 2, select: { id: true, userId: true, jobId: true,
            receiptId: true, constraintHash: true, artifactHash: true, state: true } })),
        safeDiagnosticRead(() => testDb.applicationTaskEvent.findMany({ where: { taskId: scope.applicationTaskId,
          type: { in: [...PARKED_SETTLED_EVENT_TYPES] } }, take: PARKED_SETTLED_SYNTHETIC_EVENT_LIMIT,
          select: { id: true, type: true, actor: true, data: true } })),
        safeDiagnosticRead(() => testDb.$queryRaw<Array<{ id: string; topic: string; aggregateId: string; idempotencyKey: string;
          payload: unknown; publishedAt: Date | null; attemptCount: number; lastError: string | null }>>`
          SELECT outbox."id", outbox."topic", outbox."aggregateId", outbox."idempotencyKey", outbox."payload",
            outbox."publishedAt", outbox."attemptCount", outbox."lastError"
          FROM "agent_outbox" AS outbox
          JOIN "agent_sessions" AS session ON session."id" = outbox."aggregateId" AND session."userId" = ${scope.userId}
          WHERE outbox."aggregateId" = ${scope.sessionId}
            AND outbox."topic" = 'agent.reviewed-fill.settled-resume'
            AND (outbox."payload"->>'fillTurnId' = ${scope.fillTurnId}
              OR outbox."id" = ${`settled-fill-resume-outbox-${resumeDigest}`}
              OR outbox."idempotencyKey" = ${`settled-fill-resume:${resumeDigest}`})
          LIMIT 2`),
      ])
      return { dispatch: unavailable, applicationTask: unavailable, job: unavailable, approval: unavailable,
        attempts, events, settledResume }
    })
    const statePromise = Promise.resolve().then(async () => {
      const [turn, root, steps, turnDispatch, submitDispatch] = await Promise.all([
        safeDiagnosticRead(() => testDb.agentTurn.findMany({ where: { id: scope.fillTurnId, userId: scope.userId,
          sessionId: scope.sessionId, rootTaskId: scope.rootTaskId }, take: 2,
          select: { id: true, userId: true, sessionId: true, rootTaskId: true, status: true,
            leaseOwnerId: true, leaseStartedAt: true, leaseExpiresAt: true } })),
        safeDiagnosticRead(() => testDb.$queryRaw<Array<Record<string, unknown>>>
          `SELECT root."id", root."rootTaskId", root."sessionId", root."turnId", root."parentTaskId", root."role",
            root."taskType", root."depth", root."status", root."leaseOwner", root."leaseExpiresAt",
            session."userId" AS "ownerUserId"
          FROM "sub_agent_tasks" AS root
          JOIN "agent_sessions" AS session ON session."id" = root."sessionId" AND session."userId" = ${scope.userId}
          WHERE root."id" = ${scope.rootTaskId} AND root."rootTaskId" = ${scope.rootTaskId}
            AND root."sessionId" = ${scope.sessionId} AND root."turnId" = ${scope.fillTurnId}
            AND root."parentTaskId" IS NULL AND root."role" = 'orchestrator'
            AND root."taskType" = 'root' AND root."depth" = 0
          LIMIT 2`),
        safeDiagnosticRead(() => testDb.agentStep.findMany({ where: { sessionId: scope.sessionId, turnId: scope.fillTurnId,
          OR: [{ taskId: scope.rootTaskId }, { taskId: null }] }, orderBy: [{ ordinal: "desc" }, { attempt: "desc" }], take: 2,
          select: { sessionId: true, turnId: true, taskId: true, ordinal: true, attempt: true, status: true } })),
        safeDiagnosticRead(() => testDb.$queryRaw<Array<Record<string, unknown>>>`
          SELECT outbox."id", outbox."topic", outbox."aggregateId", outbox."idempotencyKey", outbox."payload",
            outbox."publishedAt", outbox."attemptCount", outbox."lastError", session."userId" AS "ownerUserId"
          FROM "agent_outbox" AS outbox
          JOIN "agent_sessions" AS session ON session."id" = outbox."aggregateId" AND session."userId" = ${scope.userId}
          JOIN "agent_turns" AS turn ON turn."id" = ${scope.fillTurnId} AND turn."sessionId" = session."id"
            AND turn."userId" = session."userId" AND turn."rootTaskId" = ${scope.rootTaskId}
          WHERE outbox."aggregateId" = ${scope.sessionId} AND outbox."topic" = 'agent.turn.dispatch'
            AND (outbox."idempotencyKey" = ${`turn-dispatch:${scope.fillTurnId}`} OR outbox."payload"->>'turnId' = ${scope.fillTurnId})
          LIMIT 2`),
        safeDiagnosticRead(() => testDb.$queryRaw<Array<Record<string, unknown>>>`
          SELECT outbox."id", outbox."topic", outbox."aggregateId", outbox."idempotencyKey", outbox."payload",
            outbox."publishedAt", outbox."attemptCount", outbox."lastError", session."userId" AS "ownerUserId"
          FROM "agent_outbox" AS outbox
          JOIN "agent_sessions" AS session ON session."id" = outbox."aggregateId" AND session."userId" = ${scope.userId}
          JOIN "agent_turns" AS turn ON turn."id" = ${scope.fillTurnId} AND turn."sessionId" = session."id"
            AND turn."userId" = session."userId" AND turn."rootTaskId" = ${scope.rootTaskId}
          WHERE outbox."aggregateId" = ${scope.sessionId} AND outbox."topic" = 'application.submit.dispatch'
            AND (outbox."id" = ${scope.dispatchId} OR outbox."id" = ${`application-submit-outbox-${submitDigest}`}
              OR outbox."idempotencyKey" = ${`application-submit:${submitDigest}`}
              OR outbox."payload"->>'fillTurnId' = ${scope.fillTurnId})
          LIMIT 2`),
      ])
      return { turn, root, steps, turnDispatch, submitDispatch }
    })
    const [database, states] = await settleParkedSettledSyntheticReadbacks(databasePromise, statePromise)
    return projectParkedSettledAckTimeoutDiagnostic(scope, {
      database: database.available ? database : { available: false },
      turn: states.available ? states.value.turn : { available: false },
      root: states.available ? states.value.root : { available: false },
      steps: states.available ? states.value.steps : { available: false },
      turnDispatch: states.available ? states.value.turnDispatch : { available: false },
      submitDispatch: states.available ? states.value.submitDispatch : { available: false },
    })
  } catch {
    return projectParkedSettledAckTimeoutDiagnostic(scope, {
      database: { available: false }, turn: { available: false }, root: { available: false }, steps: { available: false },
    })
  }
}

describe("Parked settled final acknowledgement timeout diagnostic", () => {
  const scope: ParkedSettledSyntheticScope = { userId: "private-user", sessionId: "private-session", jobId: "private-job",
    applicationTaskId: "private-application-task", fillTurnId: "private-fill-turn", workerTaskId: "private-worker-task",
    approvalId: "private-approval", constraintHash: "private-constraint-hash", artifactHash: "private-artifact-hash",
    rootTaskId: "private-root", dispatchId: "private-dispatch" }
  const available = <T>(value: T): ParkedSettledSyntheticReadResult<T> => ({ available: true, value })

  it("reports only closed bounded resume stages and rejects injected or duplicate markers", () => {
    const marker = `${PARKED_SETTLED_RESUME_STAGE_PREFIX}approval_wait unavailable`
    expect(parseParkedSettledResumeStage(marker)).toEqual({ stage: "approval_wait", disposition: "unavailable" })
    expect(parseParkedSettledResumeStage(`${PARKED_SETTLED_RESUME_STAGE_PREFIX}claim exception`))
      .toEqual({ stage: "claim", disposition: "exception" })
    expect(isParkedSettledWorkerMarker(marker)).toBe(true)
    expect(projectParkedSettledResumeStages([marker])).toEqual({ state: "exact",
      stages: [{ stage: "approval_wait", disposition: "unavailable" }] })
    expect(projectParkedSettledResumeStages([])).toEqual({ state: "not_observed", stages: [] })
    expect(projectParkedSettledResumeStages([marker, marker])).toEqual({ state: "ambiguous", stages: [] })
    const injected = `${marker} private-user`
    expect(parseParkedSettledResumeStage(injected)).toBeNull()
    const sanitized = sanitizeParkedSettledApplyWorkerLine(injected)
    expect(sanitized).toBe(`${PARKED_SETTLED_RESUME_STAGE_PREFIX}invalid`)
    expect(isParkedSettledWorkerMarker(sanitized)).toBe(true)
    expect(projectParkedSettledResumeStages([sanitized])).toEqual({ state: "invalid", stages: [] })
    expect(JSON.stringify(projectParkedSettledResumeStages([sanitized]))).not.toContain("private-user")
  })

  it("classifies the exact Turn and submit dispatch independently without exposing payloads", async () => {
    const { createSubmitIntent } = await import("@/lib/apply-queue-client")
    const identity = { userId: scope.userId, sessionId: scope.sessionId, jobId: scope.jobId,
      applicationTaskId: scope.applicationTaskId, fillTurnId: scope.fillTurnId, receiptId: scope.approvalId,
      constraintHash: "a".repeat(64) }
    const submit = createSubmitIntent({ ...identity, operation: "submit", applyUrl: "https://example.test/private",
      personaId: "private-persona", resumePath: "private-resume" })
    const exactScope = { ...scope, constraintHash: identity.constraintHash, dispatchId: submit.id,
      workerTaskId: submit.payload.workerTaskId }
    const turnRow = { id: "private-turn-dispatch", topic: "agent.turn.dispatch", aggregateId: scope.sessionId,
      idempotencyKey: `turn-dispatch:${scope.fillTurnId}`,
      payload: { sessionId: scope.sessionId, turnId: scope.fillTurnId, ownerId: "private-owner" },
      ownerUserId: scope.userId, publishedAt: null, attemptCount: 0, lastError: null }
    const submitRow = { ...submit, ownerUserId: scope.userId, publishedAt: null, attemptCount: 0, lastError: null }
    for (const [kind, row] of [["turn", turnRow], ["submit", submitRow]] as const) {
      const state = (rows: unknown[]) => projectParkedSettledDispatchState(available(rows), exactScope, kind)
      expect(state([])).toBe("missing")
      expect(state([row])).toBe("pending")
      expect(state([{ ...row, publishedAt: new Date(), attemptCount: 1, lastError: "private-error" }])).toBe("published")
      expect(state([row, row])).toBe("ambiguous")
      expect(state([{ ...row, ownerUserId: "foreign-owner" }])).toBe("unavailable")
      expect(state([{ ...row, aggregateId: "foreign-session" }])).toBe("unavailable")
      expect(state([{ ...row, idempotencyKey: "wrong-key" }])).toBe("unavailable")
      expect(state([{ ...row, publishedAt: new Date("invalid"), attemptCount: 1 }])).toBe("unavailable")
      expect(state([{ ...row, publishedAt: new Date(), attemptCount: 0 }])).toBe("unavailable")
      expect(projectParkedSettledDispatchState({ available: false }, exactScope, kind)).toBe("unavailable")
    }
    expect(projectParkedSettledDispatchState(available([{ ...turnRow,
      payload: { ...turnRow.payload, turnId: "foreign-turn" } }]), exactScope, "turn")).toBe("unavailable")
    expect(projectParkedSettledDispatchState(available([{ ...submitRow,
      payload: { ...submitRow.payload, receiptId: "foreign-approval" } }]), exactScope, "submit")).toBe("unavailable")
    expect(projectParkedSettledDispatchState(available([{ ...submitRow,
      payload: { ...submitRow.payload, submitPayload: { ...submitRow.payload.submitPayload, extra: "private" } } }]),
    exactScope, "submit")).toBe("unavailable")

    const turn = { id: scope.fillTurnId, userId: scope.userId, sessionId: scope.sessionId, rootTaskId: scope.rootTaskId,
      status: "waiting_for_approval", leaseOwnerId: null, leaseStartedAt: null, leaseExpiresAt: null }
    const diagnostic = projectParkedSettledAckTimeoutDiagnostic(exactScope, {
      database: { available: false }, turn: available([turn]), root: { available: false }, steps: { available: false },
      turnDispatch: available([turnRow]), submitDispatch: available([{ ...submitRow, publishedAt: new Date(), attemptCount: 1 }]),
    })
    expect(diagnostic).toMatchObject({ settledResume: "unavailable", turnDispatch: "pending", submitDispatch: "published" })
    expect(JSON.stringify(diagnostic)).not.toContain("private")
    expect(projectParkedSettledAckTimeoutDiagnostic(exactScope, {
      database: { available: false }, turn: available([{ ...turn, userId: "foreign-owner" }]), root: { available: false },
      steps: { available: false }, turnDispatch: available([turnRow]), submitDispatch: available([submitRow]),
    })).toMatchObject({ turnDispatch: "unavailable", submitDispatch: "unavailable" })
  })

  it("reports only absent, ambiguous, mismatched, exact pending or exact acknowledged receipt states", () => {
    const pending = { id: "private-receipt", publishedAt: null, attemptCount: 0, lastError: null, payload: "private-payload" }
    const acknowledged = { ...pending, publishedAt: new Date(), attemptCount: 1 }
    expect(projectParkedSettledAckState("none", available([]))).toBe("absent")
    expect(projectParkedSettledAckState("ambiguous", available([pending, pending]))).toBe("ambiguous")
    expect(projectParkedSettledAckState("present_unverified", available([pending]))).toBe("mismatched")
    expect(projectParkedSettledAckState("exact", available([pending]))).toBe("exact_pending")
    expect(projectParkedSettledAckState("exact", available([acknowledged]))).toBe("exact_acknowledged")
    expect(projectParkedSettledAckState("exact", available([{ ...pending, attemptCount: 7 }]))).toBe("mismatched")
    expect(projectParkedSettledAckState("exact", { available: false })).toBe("unavailable")
    expect(JSON.stringify(["absent", "ambiguous", "mismatched", "exact_pending", "exact_acknowledged", "unavailable"]))
      .not.toContain("private")
  })

  it("keeps exact Turn, Root and latest Step statuses closed and hides identities", () => {
    const turn = { id: scope.fillTurnId, userId: scope.userId, sessionId: scope.sessionId, rootTaskId: scope.rootTaskId,
      status: "waiting_for_approval", leaseOwnerId: null, leaseStartedAt: null, leaseExpiresAt: null }
    const root = { id: scope.rootTaskId, rootTaskId: scope.rootTaskId, sessionId: scope.sessionId, turnId: scope.fillTurnId,
      parentTaskId: null, role: "orchestrator", taskType: "root", depth: 0, ownerUserId: scope.userId,
      status: "waiting_for_user", leaseOwner: null, leaseExpiresAt: null }
    const diagnostic = projectParkedSettledAckTimeoutDiagnostic(scope, {
      database: { available: false }, turn: available([turn]), root: available([root]),
      steps: available([
        { sessionId: scope.sessionId, turnId: scope.fillTurnId, taskId: scope.rootTaskId, ordinal: 4, attempt: 1, status: "waiting_for_tool" },
        { sessionId: scope.sessionId, turnId: scope.fillTurnId, taskId: null, ordinal: 3, attempt: 1, status: "completed" },
      ]),
    })
    expect(diagnostic).toMatchObject({ settledResume: "unavailable",
      turn: { state: "exact", status: "waiting_for_approval", lease: { owner: "absent", started: "absent", expires: "absent" } },
      root: { state: "exact", status: "waiting_for_user", lease: { owner: "absent", expires: "absent" } },
      latestStep: { state: "exact", status: "waiting_for_tool" } })
    expect(JSON.stringify(diagnostic)).not.toContain("private-")

    const privateStatus = projectParkedSettledAckTimeoutDiagnostic(scope, {
      database: { available: false }, turn: available([{ ...turn, status: "private status", leaseOwnerId: "private-owner" }]),
      root: available([{ ...root, ownerUserId: "foreign-owner", status: "private status" }]),
      steps: available([{ sessionId: scope.sessionId, turnId: scope.fillTurnId, taskId: scope.rootTaskId,
        ordinal: 1, attempt: 1, status: "private status" }]),
    })
    expect(privateStatus).toMatchObject({
      turn: { state: "exact", status: "other", lease: { owner: "present" } },
      root: { state: "mismatch", status: "mismatch", lease: { owner: "unavailable", expires: "unavailable" } },
      latestStep: { state: "mismatch", status: "unavailable" },
    })
    expect(JSON.stringify(privateStatus)).not.toContain("private status")
    expect(JSON.stringify(privateStatus)).not.toContain("private-owner")
    expect(JSON.stringify(privateStatus)).not.toContain("foreign-owner")
  })
})

describe("Parked settled synthetic request diagnostic", () => {
  const scope: ParkedSettledSyntheticScope = { userId: "private-user", sessionId: "private-session", jobId: "private-job",
    applicationTaskId: "private-application-task", fillTurnId: "private-fill-turn", workerTaskId: "private-worker-task",
    approvalId: "private-approval", constraintHash: "private-constraint-hash", artifactHash: "private-artifact-hash",
    rootTaskId: "private-root", dispatchId: "private-dispatch" }
  const available = <T>(value: T): ParkedSettledSyntheticReadResult<T> => ({ available: true, value })
  const emptyDatabase = (overrides: Partial<ParkedSettledSyntheticDatabase> = {}): ParkedSettledSyntheticDatabase => ({
    dispatch: available([]), applicationTask: available([]), job: available([]), approval: available([]), attempts: available([]),
    events: available([]), settledResume: available([]), ...overrides,
  })
  const readback = (database: ParkedSettledSyntheticDatabase, queue: unknown): ParkedSettledSyntheticReadback => ({
    database: available(database), queue: available(queue),
  })

  it("projects exact owner and attempt outcome with no raw identity or evidence", () => {
    const executionId = "private-execution", attemptId = "private-attempt"
    const common = { applicationTaskId: scope.applicationTaskId, userId: scope.userId, jobId: scope.jobId,
      sessionId: scope.sessionId, fillTurnId: scope.fillTurnId, workerTaskId: scope.workerTaskId,
      approvalId: scope.approvalId, constraintHash: scope.constraintHash }
    const started = { id: `evt_${executionId}`, type: "submission_execution_started", actor: "worker",
      data: { ...common, executionId } }
    const settled = { id: "private-settled-event", type: "submission_execution_settled", actor: "worker",
      data: { ...common, executionId } }
    const observed = { id: "private-observed-event", type: "submission_terminal_observed", actor: "worker",
      data: { ...common, receiptId: scope.approvalId, terminalState: "completed", attemptsMade: 1, attempts: 1 } }
    const queued = { id: "private-queued-event", type: "submission_queued", actor: "user",
      data: { ...common, receiptId: scope.approvalId } }
    const digest = createHash("sha256").update(JSON.stringify([scope.applicationTaskId, scope.fillTurnId]), "utf8").digest("hex")
    const receipt = { schemaVersion: "agent-harness.v2.settled-approved-fill-resume.v1", constraintHash: scope.constraintHash,
      applicationTaskId: scope.applicationTaskId, userId: scope.userId, jobId: scope.jobId, sessionId: scope.sessionId,
      fillTurnId: scope.fillTurnId, workerTaskId: scope.workerTaskId, rootTaskId: scope.rootTaskId,
      approvalId: scope.approvalId, submissionAttemptId: attemptId, executionId,
      startedEventId: started.id, settledEventId: settled.id, terminalEventId: observed.id }
    const resumeRow = { id: `settled-fill-resume-outbox-${digest}`, topic: "agent.reviewed-fill.settled-resume",
      aggregateId: scope.sessionId, idempotencyKey: `settled-fill-resume:${digest}`, payload: receipt,
      publishedAt: null, attemptCount: 0, lastError: null }
    const database = emptyDatabase({
      dispatch: available([{ id: scope.dispatchId, aggregateId: scope.sessionId, topic: "application.submit.dispatch",
        publishedAt: new Date(), attemptCount: 2, lastError: "terminal:attempt_already_claimed_or_terminal", payload: "private" }]),
      applicationTask: available([{ id: scope.applicationTaskId, userId: scope.userId, jobId: scope.jobId, sessionId: scope.sessionId,
        fillTurnId: scope.fillTurnId, fillTurnSessionId: scope.sessionId, fillTurnUserId: scope.userId,
        workerTaskId: scope.workerTaskId, status: "submitted", checkpoint: "submission_verified" }]),
      job: available([{ id: scope.jobId, userId: scope.userId, status: "applied", workflowState: "submitted" }]),
      approval: available([{ id: scope.approvalId, userId: scope.userId, sessionId: scope.sessionId, turnId: scope.fillTurnId,
        taskId: scope.applicationTaskId, toolCallId: `application-submit:${scope.applicationTaskId}`, jobId: scope.jobId,
        type: "submit_application", status: "consumed", consumedAt: new Date(), scopeHash: scope.constraintHash,
        resourceHash: scope.artifactHash, payload: "private" }]),
      attempts: available([{ id: attemptId, userId: scope.userId, jobId: scope.jobId, receiptId: scope.approvalId,
        constraintHash: scope.constraintHash, artifactHash: scope.artifactHash, state: "submitted", errorCode: "private" }]),
      events: available([queued, started, settled, observed]),
      settledResume: available([resumeRow]),
    })
    const projected = projectParkedSettledSyntheticDiagnostic({ scope, queueResumeReturned: true,
      receiverLines: ["REVIEWED_MULTIPART_RECEIVER_ARMED", "REVIEWED_MULTIPART_RECEIVER_ACCEPTED"],
      workerLines: ["PARKED_SETTLED_APPLY_ARMED", "REVIEWED_MULTIPART_CAPTURE bound",
        "REVIEWED_MULTIPART_CAPTURE_DETAIL bound",
        "REVIEWED_MULTIPART_START_ACKNOWLEDGED", "REVIEWED_MULTIPART_RELEASE start_acknowledged",
        "REVIEWED_MULTIPART_RECEIPT_OBSERVING"],
      readback: readback(database, "active") })
    expect(projected).toEqual({ queueResumeReturned: true, markers: { receiverArmed: true, workerArmed: true,
      receiverAccepted: true, captureBound: true, captureStatus: "bound", releaseOutcome: "start_acknowledged",
      transportSelection: "not_observed", transportReady: "not_observed",
      captureDetail: "bound", startAcknowledged: true, receiptObserving: true },
      dispatch: { publication: "published", attempts: "positive", error: "terminal:attempt_already_claimed_or_terminal" },
      queueJob: "active", lifecycle: {
        applicationTask: { status: "submitted", checkpoint: "submission_verified", workerTaskIdMatches: true,
          errorCode: "not_applicable", uncertaintyCause: "not_applicable" },
        job: { status: "applied", workflowState: "submitted" },
        approval: { status: "consumed", consumed: true, identityMatches: true },
        attempt: { count: "one", state: "submitted", identityMatches: true },
        events: { queued: "one", started: "one", settled: "one", observed: "one", executionPair: "exact_pair" },
        settledResume: "exact", settledResumeDetail: "ack_pending",
      } })
    const projectResume = (row: unknown) => projectParkedSettledSyntheticDiagnostic({ scope, queueResumeReturned: true,
      receiverLines: [], workerLines: [], readback: readback({ ...database, settledResume: available([row]) }, "active") })
    const rowMismatch = projectResume({ ...resumeRow, aggregateId: "private-other-session" })
    const payloadInvalid = projectResume({ ...resumeRow, payload: { ...receipt, unsupported: true } })
    const contextMismatch = projectResume({ ...resumeRow, payload: { ...receipt, fillTurnId: "private-other-turn" } })
    const badAckStorage = projectResume({ ...resumeRow, attemptCount: 2 })
    expect(rowMismatch.lifecycle.settledResumeDetail).toBe("row_identity_mismatch")
    expect(payloadInvalid.lifecycle.settledResumeDetail).toBe("payload_invalid")
    expect(contextMismatch.lifecycle.settledResumeDetail).toBe("payload_context_mismatch")
    expect(badAckStorage.lifecycle).toMatchObject({ settledResume: "exact", settledResumeDetail: "ack_storage_mismatch" })
    for (const diagnostic of [rowMismatch, payloadInvalid, contextMismatch, badAckStorage]) {
      for (const secret of ["private-user", "private-session", "private-job", "private-application-task", "private-fill-turn",
        "private-worker-task", "private-approval", "private-constraint-hash", "private-artifact-hash", "private-attempt",
        "private-execution", "private-settled-event", "private-observed-event", "private-queued-event", "private-root", digest]) {
        expect(JSON.stringify(diagnostic)).not.toContain(secret)
      }
      expect(JSON.stringify(diagnostic)).not.toContain("private")
    }
    for (const secret of ["private-user", "private-session", "private-job", "private-application-task", "private-fill-turn",
      "private-worker-task", "private-approval", "private-constraint-hash", "private-artifact-hash", "private-attempt",
      "private-execution", "private-settled-event", "private-observed-event", "private-queued-event", "private-root", digest]) {
      expect(JSON.stringify(projected)).not.toContain(secret)
    }
    expect(JSON.stringify(projected)).not.toContain("private")
  })

  it("reports exact mismatches and fails closed on duplicate or untrusted rows", () => {
    const expectedTask = { id: scope.applicationTaskId, userId: scope.userId, jobId: scope.jobId, sessionId: scope.sessionId,
      fillTurnId: scope.fillTurnId, fillTurnSessionId: scope.sessionId, fillTurnUserId: scope.userId,
      workerTaskId: "other-worker", status: "filling", checkpoint: "submission_authorized" }
    const wrongApproval = { id: scope.approvalId, userId: scope.userId, sessionId: scope.sessionId, turnId: scope.fillTurnId,
      taskId: scope.applicationTaskId, toolCallId: `application-submit:${scope.applicationTaskId}`, jobId: scope.jobId,
      type: "submit_application", status: "consumed", consumedAt: new Date(), scopeHash: "other-hash", resourceHash: scope.artifactHash }
    const wrongAttempt = { id: "private-attempt", userId: scope.userId, jobId: scope.jobId, receiptId: scope.approvalId,
      constraintHash: scope.constraintHash, artifactHash: "other-hash", state: "failed" }
    const badQueued = { type: "submission_queued", actor: "user", data: { applicationTaskId: scope.applicationTaskId,
      userId: scope.userId, jobId: scope.jobId, sessionId: scope.sessionId, fillTurnId: scope.fillTurnId,
      workerTaskId: "other-worker", approvalId: scope.approvalId, receiptId: scope.approvalId, constraintHash: scope.constraintHash } }
    const database = emptyDatabase({ applicationTask: available([expectedTask]), approval: available([wrongApproval]),
      attempts: available([wrongAttempt]), events: available([badQueued]), settledResume: available([]) })
    const digest = createHash("sha256").update(JSON.stringify([scope.applicationTaskId, scope.fillTurnId]), "utf8").digest("hex")
    const mismatched = projectParkedSettledSyntheticDiagnostic({ scope, queueResumeReturned: false, receiverLines: [], workerLines: [],
      readback: readback(database, "unexpected-state") })
    expect(mismatched).toMatchObject({ queueJob: "other", lifecycle: {
      applicationTask: { status: "filling", checkpoint: "submission_authorized", workerTaskIdMatches: false },
      approval: { status: "mismatch", consumed: null, identityMatches: false },
      attempt: { count: "one", state: "mismatch", identityMatches: false },
      events: { queued: "mismatch" }, settledResume: "none",
    } })
    expect(JSON.stringify(mismatched)).not.toContain("other-hash")
    expect(JSON.stringify(mismatched)).not.toContain("private-attempt")

    const unverifiedResume = projectParkedSettledSyntheticDiagnostic({ scope, queueResumeReturned: false, receiverLines: [], workerLines: [],
      readback: readback(emptyDatabase({ settledResume: available([{ id: `settled-fill-resume-outbox-${digest}`,
        topic: "agent.reviewed-fill.settled-resume", aggregateId: scope.sessionId,
        idempotencyKey: `settled-fill-resume:${digest}`, payload: { fillTurnId: "private-other-turn" } }]) }), null) })
    expect(unverifiedResume.lifecycle.settledResume).toBe("present_unverified")
    expect(JSON.stringify(unverifiedResume)).not.toContain("private-other-turn")

    const ambiguous = projectParkedSettledSyntheticDiagnostic({ scope, queueResumeReturned: false, receiverLines: [], workerLines: [],
      readback: readback(emptyDatabase({ applicationTask: available([expectedTask, expectedTask]),
        attempts: available([wrongAttempt, wrongAttempt]), events: available(Array.from({ length: PARKED_SETTLED_SYNTHETIC_EVENT_LIMIT }, () => badQueued)) }), null) })
    expect(ambiguous.lifecycle.applicationTask).toMatchObject({ status: "ambiguous", checkpoint: "ambiguous", workerTaskIdMatches: null })
    expect(ambiguous.lifecycle.attempt).toMatchObject({ count: "multiple", state: "ambiguous", identityMatches: null })
    expect(ambiguous.lifecycle.events).toMatchObject({ queued: "ambiguous", executionPair: "ambiguous" })
  })

  it("maps unavailable reads and arbitrary marker output to fixed categories", () => {
    const projected = projectParkedSettledSyntheticDiagnostic({ scope, queueResumeReturned: false,
      receiverLines: ["REVIEWED_MULTIPART_RECEIVER_ACCEPTED private detail"], workerLines: ["private error text",
        `${PARKED_SETTLED_CAPTURE_PREFIX}private detail`, `${PARKED_SETTLED_CAPTURE_DETAIL_PREFIX}private detail`,
        `${PARKED_SETTLED_RELEASE_PREFIX}private detail`], readback: null })
    expect(projected).toMatchObject({ queueResumeReturned: false, markers: { receiverAccepted: false, captureBound: false,
      captureStatus: "invalid", captureDetail: "invalid", releaseOutcome: "invalid" },
      dispatch: { publication: "unavailable", attempts: "unavailable", error: "unavailable" }, queueJob: "unavailable",
      lifecycle: { applicationTask: { status: "unavailable", checkpoint: "unavailable", workerTaskIdMatches: null },
        job: { status: "unavailable", workflowState: "unavailable" }, approval: { status: "unavailable", consumed: null, identityMatches: null },
        attempt: { count: "unavailable", state: "unavailable", identityMatches: null },
        events: { queued: "unavailable", started: "unavailable", settled: "unavailable", observed: "unavailable", executionPair: "unavailable" },
        settledResume: "unavailable" } })
    expect(JSON.stringify(projected)).not.toContain("private")
  })

  it("keeps only repository-owned failure checkpoints and hides dynamic values", () => {
    const projectCheckpoint = (checkpoint: string) => projectParkedSettledSyntheticDiagnostic({ scope,
      queueResumeReturned: true, receiverLines: [], workerLines: [], readback: readback(emptyDatabase({
        applicationTask: available([{ id: scope.applicationTaskId, userId: scope.userId, jobId: scope.jobId,
          sessionId: scope.sessionId, fillTurnId: scope.fillTurnId, fillTurnSessionId: scope.sessionId,
          fillTurnUserId: scope.userId, workerTaskId: scope.workerTaskId, status: "failed", checkpoint }]),
      }), "absent") })
    expect(projectCheckpoint("execution_failed").lifecycle.applicationTask.checkpoint).toBe("execution_failed")
    expect(projectCheckpoint("worker_failed").lifecycle.applicationTask.checkpoint).toBe("worker_failed")
    const unknown = projectCheckpoint("private provider detail")
    expect(unknown.lifecycle.applicationTask.checkpoint).toBe("other")
    expect(JSON.stringify(unknown)).not.toContain("private provider detail")
  })

  it("classifies only a uniquely owned failed submit for the exact Worker", () => {
    const task = { id: scope.applicationTaskId, userId: scope.userId, jobId: scope.jobId, sessionId: scope.sessionId,
      fillTurnId: scope.fillTurnId, fillTurnSessionId: scope.sessionId, fillTurnUserId: scope.userId,
      workerTaskId: scope.workerTaskId, status: "failed", checkpoint: "execution_failed", error: "submission_attempt_fenced" }
    const project = (rows: unknown) => projectParkedSettledSyntheticDiagnostic({ scope, queueResumeReturned: true,
      receiverLines: [], workerLines: [], readback: readback(emptyDatabase({ applicationTask: available(rows) }), null),
    }).lifecycle.applicationTask.errorCode
    for (const code of PARKED_SETTLED_SUBMIT_ERROR_CODES) expect(project([{ ...task, error: code }])).toBe(code)
    expect(project([{ ...task, error: null }])).toBe("none")
    expect(project([{ ...task, error: "private error text" }])).toBe("other")
    const hidden = projectParkedSettledSyntheticDiagnostic({ scope, queueResumeReturned: true, receiverLines: [], workerLines: [],
      readback: readback(emptyDatabase({ applicationTask: available([{ ...task, error: "private error text" }]) }), null) })
    expect(JSON.stringify(hidden)).not.toContain("private error text")
    expect(projectParkedSettledSyntheticDiagnostic({ scope, queueResumeReturned: true, receiverLines: [], workerLines: [],
      readback: readback(emptyDatabase({ applicationTask: { available: false } }), null) }).lifecycle.applicationTask.errorCode).toBe("unavailable")
    for (const field of ["id", "userId", "jobId", "sessionId", "fillTurnId", "fillTurnSessionId", "fillTurnUserId", "workerTaskId"] as const) {
      expect(project([{ ...task, [field]: "different" }])).toBe("mismatch")
    }
    expect(project([task, task])).toBe("ambiguous")
    expect(project([])).toBe("missing")
    expect(project([{ ...task, checkpoint: "worker_failed" }])).toBe("not_applicable")
    expect(project([{ ...task, status: "filling" }])).toBe("not_applicable")
  })

  it("projects only a safe uncertainty cause for the exact claimed submit", () => {
    const task = { id: scope.applicationTaskId, userId: scope.userId, jobId: scope.jobId, sessionId: scope.sessionId,
      fillTurnId: scope.fillTurnId, fillTurnSessionId: scope.sessionId, fillTurnUserId: scope.userId,
      workerTaskId: scope.workerTaskId, status: "waiting_for_user", checkpoint: "submission_uncertain" }
    const project = (error: unknown) => projectParkedSettledSyntheticDiagnostic({ scope, queueResumeReturned: true,
      receiverLines: [], workerLines: [], readback: readback(emptyDatabase({
        applicationTask: available([{ ...task, error }]),
      }), null) }).lifecycle.applicationTask.uncertaintyCause
    expect(project(null)).toBe("none")
    expect(project("The existing uncertainty message")).toBe("generic_uncertainty")
    expect(project("The existing uncertainty message Original error: submission_scope_mismatch"))
      .toBe("submission_scope_mismatch")
    const privateDiagnostic = projectParkedSettledSyntheticDiagnostic({ scope, queueResumeReturned: true, receiverLines: [], workerLines: [],
      readback: readback(emptyDatabase({ applicationTask: available([{ ...task,
        error: "The existing uncertainty message Original error: private provider detail" }]) }), null) })
    expect(privateDiagnostic.lifecycle.applicationTask.uncertaintyCause).toBe("present")
    expect(JSON.stringify(privateDiagnostic)).not.toContain("private provider detail")
    expect(projectParkedSettledSyntheticDiagnostic({ scope, queueResumeReturned: true, receiverLines: [], workerLines: [],
      readback: readback(emptyDatabase({ applicationTask: available([{ ...task, status: "filling", error: "private error" }]) }), null),
    }).lifecycle.applicationTask.uncertaintyCause).toBe("not_applicable")
  })

  it("reports only bounded transport markers without inferring their scope", () => {
    const project = (workerLines: string[], database = emptyDatabase()) => projectParkedSettledSyntheticDiagnostic({ scope,
      queueResumeReturned: true, receiverLines: [], workerLines: workerLines.map(sanitizeParkedSettledApplyWorkerLine)
        .filter(isParkedSettledWorkerMarker), readback: readback(database, null) })
    expect(project([]).markers).toMatchObject({ transportSelection: "not_observed", transportReady: "not_observed" })
    expect(project([`${PARKED_SETTLED_TRANSPORT_SELECTION_PREFIX}selected`, PARKED_SETTLED_TRANSPORT_READY]).markers)
      .toMatchObject({ transportSelection: "selected", transportReady: "observed" })
    expect(project([`${PARKED_SETTLED_TRANSPORT_SELECTION_PREFIX}selected`, `${PARKED_SETTLED_TRANSPORT_SELECTION_PREFIX}selected`,
      PARKED_SETTLED_TRANSPORT_READY, PARKED_SETTLED_TRANSPORT_READY]).markers)
      .toMatchObject({ transportSelection: "ambiguous", transportReady: "ambiguous" })
    const unknown = project([`${PARKED_SETTLED_TRANSPORT_SELECTION_PREFIX}private detail`, `${PARKED_SETTLED_TRANSPORT_READY} private detail`])
    expect(unknown.markers).toMatchObject({ transportSelection: "invalid", transportReady: "invalid" })
    expect(JSON.stringify(unknown)).not.toContain("private detail")
    const wrongScope = project([`${PARKED_SETTLED_TRANSPORT_SELECTION_PREFIX}scope_mismatch`], emptyDatabase({
      applicationTask: available([{ id: scope.applicationTaskId, userId: "private-other-owner" }]),
    }))
    expect(wrongScope.markers.transportSelection).toBe("scope_mismatch")
    expect(wrongScope.lifecycle.applicationTask).toMatchObject({ status: "mismatch", checkpoint: "mismatch", workerTaskIdMatches: null })
    expect(JSON.stringify(wrongScope)).not.toContain("private-other-owner")
  })

  it("retains only fixed capture and release outcomes and marks duplicate observations ambiguous", () => {
    const project = (workerLines: string[]) => projectParkedSettledSyntheticDiagnostic({ scope, queueResumeReturned: false,
      receiverLines: [], workerLines, readback: null }).markers
    expect(project([`${PARKED_SETTLED_CAPTURE_PREFIX}attachment_unavailable`,
      `${PARKED_SETTLED_CAPTURE_DETAIL_PREFIX}attachment_part_missing`, `${PARKED_SETTLED_RELEASE_PREFIX}capture_rejected`]))
      .toMatchObject({ captureStatus: "attachment_unavailable", captureDetail: "attachment_part_missing", releaseOutcome: "capture_rejected" })
    expect(project([`${PARKED_SETTLED_CAPTURE_DETAIL_PREFIX}wire_body_empty`, `${PARKED_SETTLED_CAPTURE_DETAIL_PREFIX}wire_body_oversized`]))
      .toMatchObject({ captureDetail: "ambiguous" })
    expect(project([`${PARKED_SETTLED_RELEASE_PREFIX}request_not_observed`]))
      .toMatchObject({ captureStatus: "not_observed", captureDetail: "not_observed", releaseOutcome: "request_not_observed" })
    expect(project([`${PARKED_SETTLED_RELEASE_PREFIX}start_uncertain`, `${PARKED_SETTLED_RELEASE_PREFIX}start_acknowledged`]))
      .toMatchObject({ releaseOutcome: "ambiguous" })
  })

  it("retains independently completed DB or queue evidence under the existing read deadline", async () => {
    const dispatchRows = [{ id: scope.dispatchId, aggregateId: scope.sessionId, topic: "application.submit.dispatch",
      publishedAt: new Date(), attemptCount: 1, lastError: "terminal:submission_scope_mismatch" }]
    const database = emptyDatabase({ dispatch: available(dispatchRows) })
    const [databaseOnly, queueUnavailable] = await settleParkedSettledSyntheticReadbacks(
      Promise.resolve(database), Promise.reject(new Error("private Redis error")),
    )
    const postgresOnly = projectParkedSettledSyntheticDiagnostic({ scope, queueResumeReturned: true,
      receiverLines: [], workerLines: [], readback: { database: databaseOnly, queue: queueUnavailable } })
    expect(postgresOnly).toMatchObject({ dispatch: { publication: "published", error: "terminal:submission_scope_mismatch" },
      queueJob: "unavailable", lifecycle: { applicationTask: { status: "missing" } } })
    expect(JSON.stringify(postgresOnly)).not.toContain("private Redis error")

    const [databaseUnavailable, queueOnly] = await settleParkedSettledSyntheticReadbacks(
      Promise.reject(new Error("private database error")), Promise.resolve("active"),
    )
    const redisOnly = projectParkedSettledSyntheticDiagnostic({ scope, queueResumeReturned: true,
      receiverLines: [], workerLines: [], readback: { database: databaseUnavailable, queue: queueOnly } })
    expect(redisOnly).toMatchObject({ dispatch: { publication: "unavailable", attempts: "unavailable", error: "unavailable" },
      queueJob: "active", lifecycle: { applicationTask: { status: "unavailable" } } })
    expect(JSON.stringify(redisOnly)).not.toContain("private database error")

    vi.useFakeTimers()
    try {
      const readbackPromise = settleParkedSettledSyntheticReadbacks(
        Promise.resolve(database), new Promise<string>(() => {}),
      )
      await vi.advanceTimersByTimeAsync(PARKED_SETTLED_SYNTHETIC_READBACK_MS)
      const [databaseBeforeTimeout, queueTimedOut] = await readbackPromise
      const timedOutSnapshot = projectParkedSettledSyntheticDiagnostic({ scope, queueResumeReturned: true,
        receiverLines: [], workerLines: [], readback: { database: databaseBeforeTimeout, queue: queueTimedOut } })
      expect(timedOutSnapshot).toMatchObject({ dispatch: { publication: "published" }, queueJob: "unavailable" })
    } finally { vi.useRealTimers() }
  })
})

async function reviewedWakeupCheckpoint(userId: string, sessionId: string, turnId: string, waitItemId: string) {
  const outboxSelect = { payload: true, attemptCount: true, publishedAt: true, lastError: true } as const
  const [turn, wait, wakeEvents, dispatch] = await Promise.all([
    testDb.agentTurn.findFirst({ where: { userId, sessionId, id: turnId },
      select: { status: true, revision: true, leaseVersion: true, leaseOwnerId: true, leaseExpiresAt: true } }),
    testDb.agentItem.findFirst({ where: { sessionId, turnId, id: waitItemId, type: "approval_request" },
      select: { status: true, revision: true, content: true } }),
    testDb.agentEvent.findMany({ where: { sessionId, turnId, itemId: waitItemId, type: "turn.wakeup", actor: "user" },
      take: 2, select: { id: true, payload: true } }),
    testDb.agentOutbox.findFirst({ where: { aggregateId: sessionId, topic: "agent.turn.dispatch",
      idempotencyKey: `turn-dispatch:${turnId}` }, select: outboxSelect }),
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
  const wakeupOwnedDispatch = typeof wakeEvent?.id === "string" && payload?.turnId === turnId
    && payload.sessionId === sessionId && payload.ownerId === `wakeup:${wakeEvent.id}`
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
    dispatch: dispatchSummary ? { ...dispatchSummary, wakeupOwned: wakeupOwnedDispatch } : null,
    queue: { paused: queuePaused ?? null, generation, exactJob,
      state: queueState, failureCategory: exactJob && queueState === "failed" ? reviewedWakeupJobFailure(job.failedReason) : null,
      attemptsStarted: exactJob ? count(job.attemptsStarted) : null, attemptsMade: exactJob ? count(job.attemptsMade) : null },
  }
}

type PostIntentParkedScope = Readonly<{ userId: string; sessionId: string; fillTurnId: string; rootTaskId: string
  applicationTaskId: string; jobId: string; approvalId: string; priorLeaseVersion: number }>
type PostIntentWakePayload = Readonly<{ eventId: string; sessionId: string; turnId: string; itemId: string; waitKind: string
  waitId: string; toolCallId: string | null; status: string; nextTurnRevision: number }>
type PostIntentPgClient = Readonly<{ query: (sql: string, values?: readonly unknown[]) => Promise<{ rows: Record<string, unknown>[] }>; release: () => void }>
type ActiveStepOriginScope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string; stepId: string }>
type ActiveStepOriginRecord = Readonly<{ outboxId: string; idempotencyKey: string; origin: Readonly<{
  userId: string; sessionId: string; turnId: string; rootTaskId: string; stepId: string
  turnOwnerId: string; turnLeaseVersion: number; turnLeaseStartedAt: string; turnLeaseExpiresAt: string; turnRevision: number
  rootAttemptCount: number; rootLeaseOwnerId: string; rootLeaseExpiresAt: string
  stepOrdinal: number; stepAttempt: number; inputThroughSequence: string; recordedAt: string
}> }>
type ActiveStepOriginExpected = ActiveStepOriginScope & Readonly<{
  ownerId: string; leaseVersion: number; leaseStartedAt: Date; turnRevision: number; turnLeaseExpiresAt: Date
  rootAttemptCount: number; rootLeaseExpiresAt: Date; stepOrdinal: number; stepAttempt: number; inputThroughSequence: bigint
}>
const ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING = "active_reviewed_fill_accounting_pending"
const ACTIVE_PENDING_ACCOUNTING_TOPIC = "agent.reviewed-fill.interrupted-accounting-pending.v1"
const ACTIVE_PENDING_ACCOUNTING_SCHEMA = "agent-harness.v2.active-reviewed-fill-interrupted-accounting-pending.v1"
const ACTIVE_PENDING_ACCOUNTING_KEYS = ["schemaVersion", "userId", "sessionId", "turnId", "rootTaskId", "sourceTurnId",
  "applicationTaskId", "jobId", "workerTaskId", "approvalId", "constraintHash", "reservationId", "artifactHash", "executionId",
  "submitOutboxId", "startEventId", "settledEventId", "terminalEventId", "settledProofHash", "reclaimOutboxId", "reclaimIdempotencyKey",
  "dispatchId", "dispatchKey", "dispatchGeneration", "claimOwnerId", "claimLeaseVersion", "claimLeaseStartedAt", "claimLeaseExpiresAt",
  "stepOriginOutboxId", "stepOriginIdempotencyKey", "stepId", "stepOrdinal", "stepAttempt", "inputThroughSequence",
  "originTurnLeaseVersion", "originTurnLeaseStartedAt", "originTurnLeaseExpiresAt", "originTurnRevision", "originRootAttemptCount",
  "originRootLeaseOwnerId", "originRootLeaseExpiresAt", "originRecordedAt", "accountingStatus", "errorCode", "recordedAt"].sort()

function matchesActivePendingAccountingCoordinates(value: unknown, expected: Readonly<{
  sessionId: string; turnId: string; generation: number; payload: Record<string, unknown>; reclaimedAt: number; observedAt: number
}>): boolean {
  const row = jsonRecord(value), payload = jsonRecord(row?.payload)
  if (!row || !payload || Object.keys(payload).sort().join("\0") !== ACTIVE_PENDING_ACCOUNTING_KEYS.join("\0")
    || !Object.entries(expected.payload).every(([key, item]) => Object.hasOwn(payload, key) && isDeepStrictEqual(payload[key], item))
    || payload.schemaVersion !== ACTIVE_PENDING_ACCOUNTING_SCHEMA
    || payload.sessionId !== expected.sessionId || payload.turnId !== expected.turnId || payload.dispatchGeneration !== expected.generation
    || payload.accountingStatus !== "pending" || payload.errorCode !== ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING
    || typeof payload.settledProofHash !== "string" || !/^[a-f0-9]{64}$/.test(payload.settledProofHash)) return false
  const key = `active-reviewed-fill-interrupted-accounting-pending:v1:${expected.turnId}:${expected.generation}`
  if (row.id !== `agent-active-reviewed-fill-interrupted-accounting-pending-${createHash("sha256").update(key).digest("hex")}`
    || row.topic !== ACTIVE_PENDING_ACCOUNTING_TOPIC || row.aggregateId !== expected.sessionId || row.idempotencyKey !== key
    || row.publishedAt !== null || row.attemptCount !== 0 || row.lastError !== null) return false
  const times = [payload.claimLeaseStartedAt, payload.claimLeaseExpiresAt, payload.recordedAt]
  if (!times.every(value => typeof value === "string" && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value)) return false
  const [started, expires, recorded] = times.map(value => Date.parse(value as string))
  return Number.isFinite(expected.reclaimedAt) && Number.isFinite(expected.observedAt)
    && started! >= expected.reclaimedAt && started! <= recorded! && recorded! < expires!
    && recorded! <= expected.observedAt
}

function matchesActiveInterruptedEvent(value: unknown, turnId: string, rootTaskId: string, sequence: bigint | null,
  stepEventId: string): boolean {
  const event = jsonRecord(value)
  return !!event && event.type === "turn.interrupted" && event.actor === "orchestrator"
    && event.turnId === turnId && event.taskId === rootTaskId && event.itemId === null
    && event.correlationId === turnId && event.causationId === stepEventId && event.idempotencyKey === `turn:${turnId}:event:turn-interrupted`
    && typeof event.sequence === "bigint" && event.sequence === sequence
    && isDeepStrictEqual(event.payload, { turnId, taskId: rootTaskId, errorCode: ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING })
}

function matchesActiveInterruptedStepEvent(value: unknown, input: Readonly<{
  sessionId: string; turnId: string; rootTaskId: string; stepId: string; modelStartId: string; modelStartSequence: bigint; terminalSequence: bigint
}>): boolean {
  const event = jsonRecord(value)
  return !!event && typeof event.id === "string" && event.id.length > 0 && event.type === "step.completed"
    && event.actor === "orchestrator" && event.sessionId === input.sessionId && event.turnId === input.turnId
    && event.taskId === input.rootTaskId && event.itemId === null && event.correlationId === input.stepId
    && event.causationId === input.modelStartId && event.idempotencyKey === `turn:${input.turnId}:event:step-interrupted:${input.stepId}`
    && typeof event.sequence === "bigint" && event.sequence > input.modelStartSequence && event.sequence < input.terminalSequence
    && isDeepStrictEqual(event.payload, { stepId: input.stepId, status: "interrupted",
      errorCode: ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING, taskId: input.rootTaskId })
}

function matchesActiveStepOrigin(record: ActiveStepOriginRecord | null, expected: ActiveStepOriginExpected): boolean {
  if (!record) return false
  const origin = record.origin, recordedAt = Date.parse(origin.recordedAt), originExpiry = Date.parse(origin.turnLeaseExpiresAt)
  return origin.userId === expected.userId && origin.sessionId === expected.sessionId && origin.turnId === expected.turnId
    && origin.rootTaskId === expected.rootTaskId && origin.stepId === expected.stepId
    && origin.turnOwnerId === expected.ownerId && origin.rootLeaseOwnerId === expected.ownerId
    && origin.turnLeaseVersion === expected.leaseVersion && origin.turnRevision === expected.turnRevision
    && origin.turnLeaseStartedAt === expected.leaseStartedAt.toISOString()
    && origin.rootAttemptCount === expected.rootAttemptCount && origin.rootLeaseExpiresAt === origin.turnLeaseExpiresAt
    && Number.isFinite(recordedAt) && Number.isFinite(originExpiry)
    && recordedAt >= expected.leaseStartedAt.getTime() && recordedAt < originExpiry
    && originExpiry <= expected.turnLeaseExpiresAt.getTime() && originExpiry <= expected.rootLeaseExpiresAt.getTime()
    && origin.stepOrdinal === expected.stepOrdinal && origin.stepAttempt === expected.stepAttempt
    && origin.inputThroughSequence === expected.inputThroughSequence.toString()
}

async function readActiveStepOrigin(scope: ActiveStepOriginScope): Promise<ActiveStepOriginRecord | null> {
  if (!databaseUrl) throw new Error("reviewed_multipart_active_origin_read_unavailable")
  const Pool = (workerRequire("pg") as { Pool: new (options: { connectionString: string; max: number; connectionTimeoutMillis: number }) => {
    connect(): Promise<PostIntentPgClient>; end(): Promise<void>
  } }).Pool
  const pool = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 2_000 })
  let client: PostIntentPgClient | undefined
  try {
    const reader = await vi.importActual<{ readActiveReviewedFillStepOriginWithClient:
      (client: PostIntentPgClient, scope: ActiveStepOriginScope) => Promise<ActiveStepOriginRecord | null> }>(
      resolve(workerCwd, "src/runtime/turns/active-reviewed-fill-step-origin.ts"))
    client = await pool.connect()
    await client.query("BEGIN READ ONLY")
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", scope.userId])
    const record = await reader.readActiveReviewedFillStepOriginWithClient(client, scope)
    await client.query("COMMIT")
    return record
  } catch {
    await client?.query("ROLLBACK").catch(() => undefined)
    throw new Error("reviewed_multipart_active_origin_read_unavailable")
  } finally { client?.release(); await pool.end().catch(() => undefined) }
}

describe("active reviewed Fill Step origin readback", () => {
  it("accepts only one closed Ed25519 public-key message from the fixture", () => {
    const publicKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()
    const role = { identity: "fixture_postgres", superuser: true, bypassRls: true, eventSelect: true, outboxSelect: true,
      outboxInsert: true, outboxLock: true, eventRls: true, outboxRls: true }
    const message = { type: "reviewed-active-accounting-public-key", keyId: "fixture-key", publicKey, role }
    expect(isDeepStrictEqual(parseFixtureAccountingPublicKey(message), message)).toBe(true)
    expect(parseFixtureAccountingPublicKey({ ...message, extra: true })).toBeNull()
    expect(parseFixtureAccountingPublicKey({ ...message, keyId: "bad key" })).toBeNull()
    expect(parseFixtureAccountingPublicKey({ ...message, publicKey: "invalid" })).toBeNull()
    expect(parseFixtureAccountingPublicKey({ ...message, role: { ...role, identity: "private-name" } })).toBeNull()
    expect(parseFixtureAccountingPublicKey({ ...message, role: { ...role, outboxLock: "true" } })).toBeNull()
    expect(parseFixtureAccountingPublicKey({ ...message, role: { ...role, extra: true } })).toBeNull()
    expect(parseFixtureAccountingPublicKey({ ...message, role: null })).toBeNull()
    const wrongType = generateKeyPairSync("x25519").publicKey.export({ type: "spki", format: "pem" }).toString()
    expect(parseFixtureAccountingPublicKey({ ...message, publicKey: wrongType })).toBeNull()
  })
  it("checks pending receipt coordinates and the claim window against the terminal observation", () => {
    const turnId = "turn", sessionId = "session", generation = 3
    const key = `active-reviewed-fill-interrupted-accounting-pending:v1:${turnId}:${generation}`
    const payload: Record<string, unknown> = Object.fromEntries(ACTIVE_PENDING_ACCOUNTING_KEYS.map(field => [field, "fixture"]))
    Object.assign(payload, { schemaVersion: ACTIVE_PENDING_ACCOUNTING_SCHEMA, sessionId, turnId, dispatchGeneration: generation,
      settledProofHash: "a".repeat(64), accountingStatus: "pending", errorCode: ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING,
      claimLeaseStartedAt: "2026-01-01T10:00:00.000Z", claimLeaseExpiresAt: "2026-01-01T10:01:00.000Z",
      recordedAt: "2026-01-01T10:00:02.000Z" })
    const row = { id: `agent-active-reviewed-fill-interrupted-accounting-pending-${createHash("sha256").update(key).digest("hex")}`,
      topic: ACTIVE_PENDING_ACCOUNTING_TOPIC, aggregateId: sessionId, idempotencyKey: key, payload,
      publishedAt: null, attemptCount: 0, lastError: null }
    const coordinates = { sessionId, turnId, generation, payload: { sessionId, turnId, dispatchGeneration: generation },
      reclaimedAt: Date.parse("2026-01-01T09:59:59.000Z"), observedAt: Date.parse("2026-01-01T10:00:03.000Z") }
    expect(matchesActivePendingAccountingCoordinates(row, coordinates)).toBe(true)
    expect(matchesActivePendingAccountingCoordinates({ ...row, payload: { ...payload, dispatchGeneration: 4 } }, coordinates)).toBe(false)
    expect(matchesActivePendingAccountingCoordinates({ ...row, payload: { ...payload, settledProofHash: "invalid" } }, coordinates)).toBe(false)
    expect(matchesActivePendingAccountingCoordinates({ ...row, aggregateId: "foreign" }, coordinates)).toBe(false)
    expect(matchesActivePendingAccountingCoordinates({ ...row, payload: { ...payload, extra: true } }, coordinates)).toBe(false)
    expect(matchesActivePendingAccountingCoordinates({ ...row, publishedAt: new Date() }, coordinates)).toBe(false)
    expect(matchesActivePendingAccountingCoordinates(row, { ...coordinates, reclaimedAt: Date.parse("2026-01-01T10:00:01.000Z") })).toBe(false)
    expect(matchesActivePendingAccountingCoordinates(row, { ...coordinates, observedAt: Date.parse("2026-01-01T10:00:01.000Z") })).toBe(false)
    expect(matchesActivePendingAccountingCoordinates(row, { ...coordinates, observedAt: Date.parse("2026-01-01T10:02:00.000Z") })).toBe(true)
  })
  it("accepts only the standard accounting-pending interruption on the original Root", () => {
    const event = { type: "turn.interrupted", actor: "orchestrator", turnId: "turn", taskId: "root", itemId: null, causationId: "step-event",
      correlationId: "turn", idempotencyKey: "turn:turn:event:turn-interrupted", sequence: BigInt(12),
      payload: { turnId: "turn", taskId: "root", errorCode: ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING } }
    expect(matchesActiveInterruptedEvent(event, "turn", "root", BigInt(12), "step-event")).toBe(true)
    expect(matchesActiveInterruptedEvent({ ...event, actor: "user" }, "turn", "root", BigInt(12), "step-event")).toBe(false)
    expect(matchesActiveInterruptedEvent({ ...event, taskId: "other" }, "turn", "root", BigInt(12), "step-event")).toBe(false)
    expect(matchesActiveInterruptedEvent({ ...event, payload: { ...event.payload, extra: true } }, "turn", "root", BigInt(12), "step-event")).toBe(false)
    expect(matchesActiveInterruptedEvent(event, "turn", "root", BigInt(13), "step-event")).toBe(false)
    expect(matchesActiveInterruptedEvent(event, "turn", "root", BigInt(12), "other-event")).toBe(false)
  })
  it("binds the interrupted Step closure to its own model start and terminal event", () => {
    const scope = { sessionId: "session", turnId: "turn", rootTaskId: "root", stepId: "step", modelStartId: "start",
      modelStartSequence: BigInt(2), terminalSequence: BigInt(4) }
    const event = { id: "closed", type: "step.completed", actor: "orchestrator", sessionId: scope.sessionId, turnId: scope.turnId,
      taskId: scope.rootTaskId, itemId: null, correlationId: scope.stepId, causationId: scope.modelStartId,
      idempotencyKey: `turn:${scope.turnId}:event:step-interrupted:${scope.stepId}`, sequence: BigInt(3),
      payload: { stepId: scope.stepId, status: "interrupted", errorCode: ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING, taskId: scope.rootTaskId } }
    expect(matchesActiveInterruptedStepEvent(event, scope)).toBe(true)
    expect(matchesActiveInterruptedStepEvent({ ...event, causationId: "other" }, scope)).toBe(false)
    expect(matchesActiveInterruptedStepEvent({ ...event, idempotencyKey: "other" }, scope)).toBe(false)
    expect(matchesActiveInterruptedStepEvent({ ...event, sequence: BigInt(4) }, scope)).toBe(false)
    expect(matchesActiveInterruptedStepEvent({ ...event, payload: { ...event.payload, extra: true } }, scope)).toBe(false)
  })
  it("uses the closed Worker reader and compares the live Step, lease generation and time window", async () => {
    const scope = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root", stepId: "step" }
    const identity = `active-reviewed-fill-step-origin:v1:${createHash("sha256").update(`${scope.turnId}\0${scope.stepId}`).digest("hex")}`
    const outboxId = `agent-reviewed-fill-step-origin-${createHash("sha256").update(identity).digest("hex")}`
    const start = new Date("2026-01-01T10:00:00.000Z"), expiry = new Date("2026-01-01T10:01:00.000Z")
    const origin = { schemaVersion: "agent-harness.v2.active-reviewed-fill-step-origin.v1", ...scope,
      turnOwnerId: "worker", rootLeaseOwnerId: "worker", turnLeaseVersion: 4, turnRevision: 7,
      turnLeaseStartedAt: start.toISOString(), turnLeaseExpiresAt: expiry.toISOString(), rootLeaseExpiresAt: expiry.toISOString(),
      rootAttemptCount: 1, stepOrdinal: 5, stepAttempt: 1, inputThroughSequence: "9007199254740993", recordedAt: "2026-01-01T10:00:01.000Z" }
    const row = { id: outboxId, topic: "agent.reviewed-fill.active-step-origin.v1", aggregateId: scope.sessionId,
      idempotencyKey: identity, payload: origin, publishedAt: null, attemptCount: 0, lastError: null }
    const expected: ActiveStepOriginExpected = { ...scope, ownerId: "worker", leaseVersion: 4, leaseStartedAt: start,
      turnRevision: 7, turnLeaseExpiresAt: new Date(expiry.getTime() + 10_000), rootAttemptCount: 1,
      rootLeaseExpiresAt: new Date(expiry.getTime() + 10_000), stepOrdinal: 5, stepAttempt: 1, inputThroughSequence: BigInt("9007199254740993") }
    const reader = await vi.importActual<{ readActiveReviewedFillStepOriginWithClient:
      (client: PostIntentPgClient, requested: ActiveStepOriginScope) => Promise<ActiveStepOriginRecord | null> }>(
      resolve(workerCwd, "src/runtime/turns/active-reviewed-fill-step-origin.ts"))
    const query = vi.fn(async (): Promise<{ rows: Record<string, unknown>[] }> => ({ rows: [row] }))
    const client: PostIntentPgClient = { query, release: () => undefined }
    const stored = await reader.readActiveReviewedFillStepOriginWithClient(client, scope)
    expect(matchesActiveStepOrigin(stored, expected)).toBe(true)
    expect(matchesActiveStepOrigin(stored, { ...expected, stepOrdinal: 6 })).toBe(false)
    expect(matchesActiveStepOrigin(stored, { ...expected, leaseVersion: 5 })).toBe(false)
    expect(matchesActiveStepOrigin(stored, { ...expected, turnRevision: 8 })).toBe(false)
    expect(matchesActiveStepOrigin(stored, { ...expected, inputThroughSequence: BigInt(2) })).toBe(false)
    expect(matchesActiveStepOrigin(stored, { ...expected, turnLeaseExpiresAt: new Date(start.getTime() + 2_000) })).toBe(false)
    expect(await reader.readActiveReviewedFillStepOriginWithClient(client, { ...scope, userId: "foreign-owner" })).toBeNull()
    query.mockResolvedValueOnce({ rows: [row, row] })
    expect(await reader.readActiveReviewedFillStepOriginWithClient(client, scope)).toBeNull()
    query.mockResolvedValueOnce({ rows: [{ ...row, payload: { ...origin, extra: "private" } }] })
    expect(await reader.readActiveReviewedFillStepOriginWithClient(client, scope)).toBeNull()
  })
})
type PostIntentWakeModules = Readonly<{
  parseWakeup: (value: unknown) => PostIntentWakePayload | null
  isExactWakeEnvelope: (value: unknown, payload: PostIntentWakePayload) => boolean
  validWakeId: (value: unknown) => value is string
  assertWakeupEvent: (client: PostIntentPgClient, payload: PostIntentWakePayload) => Promise<void>
  readReviewedFillWakeDisposition: (client: PostIntentPgClient, identity: Record<string, string>, payload: PostIntentWakePayload) => Promise<string>
  canResumeApprovedDependencyWake: (client: PostIntentPgClient, identity: Pick<PostIntentParkedScope, "userId" | "sessionId" | "fillTurnId">) => Promise<boolean>
  deferProtectedReviewedSubmitWake: (client: PostIntentPgClient, payload: PostIntentWakePayload, userId: string, rootTaskId: string) => Promise<{ status: string } | null>
}>
type ParkedWakeReadStage = "root_scope" | "application_task" | "dependency_receipt" | "dependency_wait" | "dependency_filler" | "handoff" | "unclassified"
function parkedWakeReadStage(sql: string): ParkedWakeReadStage {
  if (sql.includes('FROM "sub_agent_tasks" AS root')) return "root_scope"
  if (sql.includes('FROM "application_task_events"')) return "dependency_receipt"
  if (sql.includes('FROM "agent_wait_conditions"')) return "dependency_wait"
  if (sql.includes('FROM "sub_agent_tasks" AS filler')) return "dependency_filler"
  if (sql.includes('FROM "application_tasks"')) return "application_task"
  if (sql.includes('FROM "agent_outbox"')) return "handoff"
  return "unclassified"
}

function readPostIntentDate(value: unknown): Date | null {
  return value instanceof Date && Number.isFinite(value.getTime()) ? value : null
}

async function provePostIntentParkedWake(client: PostIntentPgClient, scope: PostIntentParkedScope,
  modules: PostIntentWakeModules, observeReadStage = false): Promise<"parked" | "approved_resume" | "resumed_queued" | "ordinary" | "blocked" | "handoff_pending" | "unknown" | `blocked_after_${ParkedWakeReadStage}`> {
  try {
    await client.query("BEGIN")
    await client.query("SET LOCAL statement_timeout = '2000ms'")
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", scope.userId])
    const sessions = await client.query(`SELECT "id" FROM "agent_sessions" WHERE "id"=$1 AND "userId"=$2 AND "status"='running' FOR UPDATE`,
      [scope.sessionId, scope.userId])
    const turns = await client.query(`SELECT "status","revision","rootTaskId","leaseVersion","leaseOwnerId","leaseStartedAt","leaseExpiresAt","source","executionMode"
      FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3 FOR UPDATE`,
    [scope.fillTurnId, scope.sessionId, scope.userId])
    const turn = turns.rows[0], itemId = "agent-wait:approval:" + scope.approvalId, toolCallId = "application-submit:" + scope.applicationTaskId
    if (sessions.rows.length !== 1 || turns.rows.length !== 1
      || (turn?.status !== "waiting_for_approval" && turn?.status !== "queued")
      || turn.rootTaskId !== scope.rootTaskId || turn.leaseVersion !== scope.priorLeaseVersion
      || turn.leaseOwnerId !== null || turn.leaseStartedAt !== null || turn.leaseExpiresAt !== null
      || turn.source !== "user" || turn.executionMode !== "canonical_task_graph") return "blocked"
    const wakes = await client.query(`SELECT event."id" AS "eventId", wake."payload", wake."publishedAt", wake."attemptCount", wake."lastError"
      FROM "agent_events" AS event JOIN "agent_outbox" AS wake ON wake."aggregateId"=event."sessionId"
        AND wake."topic"='agent.turn.wakeup' AND wake."idempotencyKey"='agent-event:' || event."id"
        AND wake."payload"->>'eventId'=event."id" AND wake."payload"->>'causationId'=event."causationId"
        AND wake."payload"->>'idempotencyKey'=event."idempotencyKey"
      JOIN "agent_events" AS decision ON decision."id"=event."causationId" AND decision."sessionId"=event."sessionId"
        AND decision."turnId"=event."turnId" AND decision."itemId"=event."itemId" AND decision."taskId"=$5
        AND decision."type"='approval.resolved' AND decision."actor"='user' AND decision."correlationId"=$4
        AND decision."causationId"=event."itemId" AND decision."payload"->>'waitKind'='approval'
        AND decision."payload"->>'waitId'=$4 AND decision."payload"->>'itemId'=$3 AND decision."payload"->>'turnId'=$2
        AND decision."payload"->>'toolCallId'=$6 AND decision."payload"->>'status'='approved'
        AND decision."payload"->>'nextTurnRevision'=event."payload"->>'nextTurnRevision'
      WHERE event."sessionId"=$1 AND event."turnId"=$2 AND event."itemId"=$3
        AND event."type"='turn.wakeup' AND event."actor"='user' LIMIT 2`,
    [scope.sessionId, scope.fillTurnId, itemId, scope.approvalId, scope.applicationTaskId, toolCallId])
    const approvals = await client.query(`SELECT item."status" AS "itemStatus", item."revision" AS "itemRevision",
        (item."content"->>'approvalId'=$4 AND item."content"->>'toolCallId'=$6 AND item."content"->>'waitKind'='approval'
          AND item."content"->>'action'='submit_application' AND item."content"->>'decision'='approved') AS "itemMatches",
        approval."status" AS "approvalStatus", approval."consumedAt"
      FROM "agent_items" AS item JOIN "agent_approvals" AS approval ON approval."id"=$4 AND approval."userId"=$1
        AND approval."sessionId"=$2 AND approval."turnId"=$3 AND approval."taskId"=$5 AND approval."jobId"=$7
        AND approval."type"='submit_application'
      WHERE item."id"=$8 AND item."sessionId"=$2 AND item."turnId"=$3 AND item."type"='approval_request' LIMIT 2`,
    [scope.userId, scope.sessionId, scope.fillTurnId, scope.approvalId, scope.applicationTaskId, toolCallId, scope.jobId, itemId])
    const wake = wakes.rows[0], approval = approvals.rows[0], payload = modules.parseWakeup(wake?.payload)
    const phase = turn.status === "waiting_for_approval" && turn.revision === payload?.nextTurnRevision ? "pending"
      : turn.status === "queued" && turn.revision === (payload?.nextTurnRevision ?? -2) + 1 ? "resumed" : null
    const exactRevision = !!payload && Number.isSafeInteger(payload.nextTurnRevision) && Number.isSafeInteger(turn.revision)
      && (phase === "pending" ? payload.nextTurnRevision === turn.revision
        : phase === "resumed" && payload.nextTurnRevision + 1 === turn.revision)
    const exactWakePublication = phase === "pending" ? wake?.publishedAt === null && wake.attemptCount === 0
      : phase === "resumed" && readPostIntentDate(wake?.publishedAt) !== null && wake.attemptCount === 1
    if (wakes.rows.length !== 1 || !wake || !phase || !exactWakePublication || wake.lastError !== null
      || approvals.rows.length !== 1 || approval?.itemStatus !== "completed" || approval.itemRevision !== 1
      || approval.itemMatches !== true || approval.approvalStatus !== "approved" || approval.consumedAt !== null || !payload
      || payload.eventId !== wake.eventId || payload.sessionId !== scope.sessionId || payload.turnId !== scope.fillTurnId
      || payload.itemId !== itemId || payload.waitKind !== "approval" || payload.waitId !== scope.approvalId
      || payload.toolCallId !== toolCallId || payload.status !== "approved" || !exactRevision
      || !modules.isExactWakeEnvelope(wake.payload, payload)) return "blocked"
    await modules.assertWakeupEvent(client, payload)
    const identity = { userId: scope.userId, sessionId: scope.sessionId, fillTurnId: scope.fillTurnId,
      rootTaskId: scope.rootTaskId, applicationTaskId: scope.applicationTaskId, approvalId: scope.approvalId, itemId, toolCallId }
    let lastReadStage: ParkedWakeReadStage = "unclassified"
    const observedClient: PostIntentPgClient = observeReadStage ? { ...client, query: async (sql, values) => {
      const result = await client.query(sql, values), stage = parkedWakeReadStage(sql)
      if (stage !== "unclassified") lastReadStage = stage
      return result
    } } : client
    const disposition = await modules.readReviewedFillWakeDisposition(observedClient, identity, payload)
    if (observeReadStage && disposition === "blocked") return `blocked_after_${lastReadStage}`
    if (phase === "resumed") {
      if (disposition !== "parked" || !await modules.canResumeApprovedDependencyWake(client, identity)) return "blocked"
      const resumedEvents = await client.query(`SELECT "id","sessionId","turnId","itemId","taskId","type","actor","correlationId",
          "causationId","idempotencyKey","payload","sequence"::text AS "sequence" FROM "agent_events"
        WHERE "sessionId"=$1 AND "turnId"=$2 AND "itemId"=$3 AND "type"='turn.resumed' AND "causationId"=$4 LIMIT 2`,
      [scope.sessionId, scope.fillTurnId, itemId, payload.eventId])
      const resumed = resumedEvents.rows[0], resumePayload = jsonRecord(resumed?.payload)
      if (resumedEvents.rows.length !== 1 || !resumed || !modules.validWakeId(resumed.id) || !resumePayload
        || resumed.sessionId !== scope.sessionId || resumed.turnId !== scope.fillTurnId || resumed.itemId !== itemId
        || resumed.taskId !== null || resumed.type !== "turn.resumed" || resumed.actor !== "system"
        || resumed.correlationId !== scope.fillTurnId || resumed.causationId !== payload.eventId
        || resumed.idempotencyKey !== `agent-wakeup:${payload.eventId}:resumed`
        || typeof resumed.sequence !== "string" || !/^[1-9][0-9]*$/.test(resumed.sequence)
        || Object.keys(resumePayload).sort().join(",") !== "itemId,resumedFromEventId,status,toolCallId,turnId,waitId,waitKind"
        || resumePayload.waitKind !== "approval" || resumePayload.waitId !== scope.approvalId || resumePayload.itemId !== itemId
        || resumePayload.turnId !== scope.fillTurnId || resumePayload.toolCallId !== toolCallId
        || resumePayload.status !== "approved" || resumePayload.resumedFromEventId !== payload.eventId) return "blocked"
      const dispatches = await client.query(`SELECT dispatch."id",dispatch."aggregateId",dispatch."topic",dispatch."idempotencyKey",
          dispatch."payload",dispatch."publishedAt",dispatch."attemptCount",dispatch."lastError"
        FROM "agent_outbox" AS dispatch WHERE dispatch."aggregateId"=$1 AND dispatch."topic"='agent.turn.dispatch'
          AND dispatch."idempotencyKey"=$2 LIMIT 2`, [scope.sessionId, `turn-dispatch:${scope.fillTurnId}`])
      const row = dispatches.rows[0], dispatch = jsonRecord(row?.payload), publishedAt = readPostIntentDate(row?.publishedAt)
      const exactPayload = !!dispatch && Object.keys(dispatch).sort().join(",") === "ownerId,sessionId,turnId"
        && dispatch.turnId === scope.fillTurnId && dispatch.sessionId === scope.sessionId
        && dispatch.ownerId === `wakeup:${payload.eventId}`
      const unpublishedGeneration = !!row && row.publishedAt === null && row.attemptCount === 2
      const publishedGeneration = !!row && publishedAt !== null && row.attemptCount === 3
      return dispatches.rows.length === 1 && !!row && modules.validWakeId(row.id)
        && row.aggregateId === scope.sessionId && row.topic === "agent.turn.dispatch"
        && row.idempotencyKey === `turn-dispatch:${scope.fillTurnId}` && row.lastError === null && exactPayload
        && (unpublishedGeneration || publishedGeneration) ? "resumed_queued" : "blocked"
    }
    if (disposition === "approved_resume") return disposition
    if (disposition !== "parked") return disposition === "ordinary" || disposition === "blocked" || disposition === "handoff_pending"
      ? disposition : "unknown"
    const deferred = await modules.deferProtectedReviewedSubmitWake(client, payload, scope.userId, scope.rootTaskId)
    return deferred?.status === "deferred" ? "parked" : "blocked"
  } catch { return "unknown" }
  finally { await client.query("ROLLBACK").catch(() => undefined) }
}

async function readPostIntentParkedWake(scope: PostIntentParkedScope): Promise<Awaited<ReturnType<typeof provePostIntentParkedWake>>> {
  if (!databaseUrl) return "unknown"
  const Pool = (workerRequire("pg") as { Pool: new (options: { connectionString: string; max: number; connectionTimeoutMillis: number }) => {
    connect(): Promise<PostIntentPgClient>; end(): Promise<void>
  } }).Pool
  const pool = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 2_000 })
  let client: PostIntentPgClient | undefined
  try {
    const wake = await vi.importActual<Pick<PostIntentWakeModules, "parseWakeup" | "isExactWakeEnvelope" | "validWakeId">>(
      resolve(workerCwd, "src/runtime/wakeup/types.ts"))
    const settlement = await vi.importActual<Pick<PostIntentWakeModules, "assertWakeupEvent">>(
      resolve(workerCwd, "src/runtime/wait-settlement.ts"))
    const resumeFence = await vi.importActual<Pick<PostIntentWakeModules, "canResumeApprovedDependencyWake">>(
      resolve(workerCwd, "src/runtime/wakeup/resumed-reviewed-fill-approval.ts"))
    const disposition = await vi.importActual<Pick<PostIntentWakeModules, "readReviewedFillWakeDisposition" | "deferProtectedReviewedSubmitWake">>(
      resolve(workerCwd, "src/runtime/wakeup/reviewed-fill-wake-disposition.ts"))
    client = await pool.connect()
    return await provePostIntentParkedWake(client, scope, { ...wake, ...settlement, ...resumeFence, ...disposition }, true)
  } catch { return "unknown" }
  finally { client?.release(); await pool.end().catch(() => undefined) }
}

describe("post-intent parked wake proof", () => {
  const scope: PostIntentParkedScope = { userId: "user", sessionId: "session", fillTurnId: "turn", rootTaskId: "root",
    applicationTaskId: "task", jobId: "job", approvalId: "application-fill:task:turn", priorLeaseVersion: 1 }
  const payload: PostIntentWakePayload = { eventId: "event", sessionId: scope.sessionId, turnId: scope.fillTurnId,
    itemId: "agent-wait:approval:" + scope.approvalId, waitKind: "approval", waitId: scope.approvalId,
    toolCallId: "application-submit:task", status: "approved", nextTurnRevision: 4 }
  function fixture(disposition = "parked", wakeOverride: Record<string, unknown> = {}, duplicateWake = false,
    resumed = false, dispatchRows?: Record<string, unknown>[], resumeEventOverride: Record<string, unknown> = {},
    turnRevisionOverride?: number) {
    const query = vi.fn(async (sql: string, _values?: readonly unknown[]) => {
      if (sql.includes('FROM "agent_sessions"')) return { rows: [{ id: scope.sessionId }] }
      if (sql.includes('FROM "agent_turns"')) return { rows: [{ status: resumed ? "queued" : "waiting_for_approval",
        revision: turnRevisionOverride ?? (resumed ? 5 : 4),
        rootTaskId: scope.rootTaskId, leaseVersion: 1, leaseOwnerId: null, leaseStartedAt: null, leaseExpiresAt: null,
        source: "user", executionMode: "canonical_task_graph" }] }
      if (sql.includes('FROM "agent_events"') && sql.includes("'turn.resumed'")) return { rows: resumed ? [{ id: "resume_event_1",
        sessionId: scope.sessionId, turnId: scope.fillTurnId, itemId: payload.itemId, taskId: null,
        type: "turn.resumed", actor: "system", correlationId: scope.fillTurnId, causationId: payload.eventId,
        idempotencyKey: `agent-wakeup:${payload.eventId}:resumed`, sequence: "5", payload: { waitKind: "approval",
          waitId: scope.approvalId, itemId: payload.itemId, turnId: scope.fillTurnId, toolCallId: payload.toolCallId,
          status: "approved", resumedFromEventId: payload.eventId }, ...resumeEventOverride }] : [] }
      if (sql.includes('FROM "agent_events"')) return { rows: Array.from({ length: duplicateWake ? 2 : 1 }, () => ({
        eventId: payload.eventId, payload: {}, publishedAt: resumed ? new Date() : null,
        attemptCount: resumed ? 1 : 0, lastError: null, ...wakeOverride })) }
      if (sql.includes('FROM "agent_items"')) return { rows: [{ itemStatus: "completed", itemRevision: 1,
        itemMatches: true, approvalStatus: "approved", consumedAt: null }] }
      if (sql.includes('FROM "agent_outbox" AS dispatch')) return { rows: dispatchRows ?? [{ id: "dispatch_1",
        aggregateId: scope.sessionId, topic: "agent.turn.dispatch", idempotencyKey: `turn-dispatch:${scope.fillTurnId}`,
        payload: { turnId: scope.fillTurnId, sessionId: scope.sessionId, ownerId: `wakeup:${payload.eventId}` },
        publishedAt: null, attemptCount: 2, lastError: null }] }
      return { rows: [] }
    })
    const client: PostIntentPgClient = { query, release: () => undefined }
    const modules: PostIntentWakeModules = { parseWakeup: vi.fn(() => payload), isExactWakeEnvelope: vi.fn(() => true),
      validWakeId: (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256
        && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value),
      assertWakeupEvent: vi.fn(async () => undefined), readReviewedFillWakeDisposition: vi.fn(async () => disposition),
      canResumeApprovedDependencyWake: vi.fn(async () => true),
      deferProtectedReviewedSubmitWake: vi.fn(async () => ({ status: "deferred" })) }
    return { client, modules, query }
  }
  it("loads the real Worker wake parser and disposition without opening a service", async () => {
    const wake = await vi.importActual<Pick<PostIntentWakeModules, "parseWakeup" | "isExactWakeEnvelope" | "validWakeId">>(
      resolve(workerCwd, "src/runtime/wakeup/types.ts"))
    const settlement = await vi.importActual<Pick<PostIntentWakeModules, "assertWakeupEvent">>(
      resolve(workerCwd, "src/runtime/wait-settlement.ts"))
    const resumeFence = await vi.importActual<Pick<PostIntentWakeModules, "canResumeApprovedDependencyWake">>(
      resolve(workerCwd, "src/runtime/wakeup/resumed-reviewed-fill-approval.ts"))
    const disposition = await vi.importActual<Pick<PostIntentWakeModules, "readReviewedFillWakeDisposition" | "deferProtectedReviewedSubmitWake">>(
      resolve(workerCwd, "src/runtime/wakeup/reviewed-fill-wake-disposition.ts"))
    expect([wake.parseWakeup, wake.isExactWakeEnvelope, wake.validWakeId, settlement.assertWakeupEvent,
      resumeFence.canResumeApprovedDependencyWake, disposition.readReviewedFillWakeDisposition,
      disposition.deferProtectedReviewedSubmitWake].every(value => typeof value === "function")).toBe(true)
  })
  it("requires exact parked proof and the real deferral branch before rollback", async () => {
    const { client, modules, query } = fixture()
    expect(await provePostIntentParkedWake(client, scope, modules)).toBe("parked")
    expect(modules.deferProtectedReviewedSubmitWake).toHaveBeenCalledOnce()
    expect(query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK")
    const statements = query.mock.calls.map(([sql]) => sql)
    expect(statements.findIndex(sql => sql.includes('FROM "agent_sessions"')))
      .toBeLessThan(statements.findIndex(sql => sql.includes('FROM "agent_turns"')))
    const wakeRead = query.mock.calls.find(([sql]) => sql.includes('FROM "agent_events"'))
    expect(wakeRead?.[0]).toContain('decision."id"=event."causationId"')
    expect(wakeRead?.[1]).toEqual([scope.sessionId, scope.fillTurnId, payload.itemId, scope.approvalId,
      scope.applicationTaskId, payload.toolCallId])
  })
  it.each(["ordinary", "blocked", "handoff_pending", "unexpected"])("does not treat %s as parked", async status => {
    const { client, modules } = fixture(status)
    expect(await provePostIntentParkedWake(client, scope, modules)).toBe(status === "unexpected" ? "unknown" : status)
    expect(modules.deferProtectedReviewedSubmitWake).not.toHaveBeenCalled()
  })
  it("keeps the exact approved dependency wake as a resumable disposition", async () => {
    const { client, modules } = fixture("approved_resume")
    expect(await provePostIntentParkedWake(client, scope, modules)).toBe("approved_resume")
    expect(modules.readReviewedFillWakeDisposition).toHaveBeenCalledTimes(1)
    expect(modules.deferProtectedReviewedSubmitWake).not.toHaveBeenCalled()
  })
  it.each([
    ["before the independent dispatch publisher", null, 2],
    ["after the independent dispatch publisher", new Date("2026-01-01T00:00:00.000Z"), 3],
  ])("recognizes the exact resumed Turn while the paused queue is held %s", async (_label, publishedAt, attemptCount) => {
    const dispatch = { id: "dispatch_1", aggregateId: scope.sessionId, topic: "agent.turn.dispatch",
      idempotencyKey: `turn-dispatch:${scope.fillTurnId}`,
      payload: { turnId: scope.fillTurnId, sessionId: scope.sessionId, ownerId: `wakeup:${payload.eventId}` },
      publishedAt, attemptCount, lastError: null }
    const { client, modules, query } = fixture("parked", {}, false, true, [dispatch])
    expect(await provePostIntentParkedWake(client, scope, modules)).toBe("resumed_queued")
    expect(modules.readReviewedFillWakeDisposition).toHaveBeenCalledOnce()
    expect(modules.deferProtectedReviewedSubmitWake).not.toHaveBeenCalled()
    expect(query.mock.calls.find(([sql]) => sql.includes('FROM "agent_outbox" AS dispatch'))?.[1])
      .toEqual([scope.sessionId, `turn-dispatch:${scope.fillTurnId}`])
  })
  it.each([
    ["wrong dispatch owner", { payload: { turnId: scope.fillTurnId, sessionId: scope.sessionId, ownerId: "other" } }],
    ["queue-add failure", { lastError: "queue_add_failed" }],
    ["extra delivery attempt", { publishedAt: new Date(), attemptCount: 4 }],
    ["foreign dispatch scope", { aggregateId: "other-session" }],
  ])("rejects a resumed Turn with %s", async (_label, override) => {
    const dispatch = { id: "dispatch_1", aggregateId: scope.sessionId, topic: "agent.turn.dispatch",
      idempotencyKey: `turn-dispatch:${scope.fillTurnId}`,
      payload: { turnId: scope.fillTurnId, sessionId: scope.sessionId, ownerId: `wakeup:${payload.eventId}` },
      publishedAt: null, attemptCount: 2, lastError: null, ...override }
    const { client, modules } = fixture("parked", {}, false, true, [dispatch])
    expect(await provePostIntentParkedWake(client, scope, modules)).toBe("blocked")
    expect(modules.deferProtectedReviewedSubmitWake).not.toHaveBeenCalled()
  })
  it("rejects a resumed Turn with a missing dispatch row", async () => {
    const { client, modules } = fixture("parked", {}, false, true, [])
    expect(await provePostIntentParkedWake(client, scope, modules)).toBe("blocked")
  })
  it("rejects a resumed Turn whose revision advanced by more than one", async () => {
    const { client, modules } = fixture("parked", {}, false, true, undefined, {}, 6)
    expect(await provePostIntentParkedWake(client, scope, modules)).toBe("blocked")
  })
  it("rejects a resumed Turn with duplicate dispatch rows", async () => {
    const dispatch = { id: "dispatch_1", aggregateId: scope.sessionId, topic: "agent.turn.dispatch",
      idempotencyKey: `turn-dispatch:${scope.fillTurnId}`,
      payload: { turnId: scope.fillTurnId, sessionId: scope.sessionId, ownerId: `wakeup:${payload.eventId}` },
      publishedAt: null, attemptCount: 2, lastError: null }
    const { client, modules } = fixture("parked", {}, false, true, [dispatch, { ...dispatch, id: "dispatch_2" }])
    expect(await provePostIntentParkedWake(client, scope, modules)).toBe("blocked")
  })
  it("rejects a resumed approval when the current Stop/Pause or resume-event proof fails", async () => {
    const stopped = fixture("parked", {}, false, true)
    vi.mocked(stopped.modules.canResumeApprovedDependencyWake).mockResolvedValue(false)
    expect(await provePostIntentParkedWake(stopped.client, scope, stopped.modules)).toBe("blocked")
    const foreignResume = fixture("parked", {}, false, true, undefined, { causationId: "another-wait" })
    expect(await provePostIntentParkedWake(foreignResume.client, scope, foreignResume.modules)).toBe("blocked")
  })
  it("ignores matching fixture markers from before the command", async () => {
    const child = { lines: ["REVIEWED_MULTIPART_RECEIVER_ACCEPTED old"], errors: [], runtimeObservationLines: [],
      exitCode: null, signalCode: null } as unknown as Child
    const observed = waitLineAfter(child, "REVIEWED_MULTIPART_RECEIVER_ACCEPTED", 1, 1_000)
    child.lines.push("REVIEWED_MULTIPART_RECEIVER_ACCEPTED current")
    await expect(observed).resolves.toBe("REVIEWED_MULTIPART_RECEIVER_ACCEPTED current")
  })
  it("reports only a closed last-read stage for a blocked Worker disposition", async () => {
    const { client, modules } = fixture("blocked")
    vi.mocked(modules.readReviewedFillWakeDisposition).mockImplementation(async observed => {
      await observed.query('SELECT "id" FROM "agent_wait_conditions"')
      return "blocked"
    })
    await expect(provePostIntentParkedWake(client, scope, modules, true)).resolves.toBe("blocked_after_dependency_wait")
  })
  it("rejects an already acknowledged wake and an unavailable deferral", async () => {
    const acknowledged = fixture("parked", { publishedAt: new Date() })
    expect(await provePostIntentParkedWake(acknowledged.client, scope, acknowledged.modules)).toBe("blocked")
    expect(acknowledged.modules.readReviewedFillWakeDisposition).not.toHaveBeenCalled()
    const other = fixture()
    vi.mocked(other.modules.deferProtectedReviewedSubmitWake).mockResolvedValue(null)
    expect(await provePostIntentParkedWake(other.client, scope, other.modules)).toBe("blocked")
  })
  it("fails closed on a foreign wake, an invalid envelope, or an event proof error", async () => {
    const foreign = fixture()
    vi.mocked(foreign.modules.parseWakeup).mockReturnValue({ ...payload, turnId: "other-turn" })
    expect(await provePostIntentParkedWake(foreign.client, scope, foreign.modules)).toBe("blocked")
    expect(foreign.modules.readReviewedFillWakeDisposition).not.toHaveBeenCalled()
    const malformed = fixture()
    vi.mocked(malformed.modules.isExactWakeEnvelope).mockReturnValue(false)
    expect(await provePostIntentParkedWake(malformed.client, scope, malformed.modules)).toBe("blocked")
    const unavailable = fixture()
    vi.mocked(unavailable.modules.assertWakeupEvent).mockRejectedValue(new Error("private proof error"))
    expect(await provePostIntentParkedWake(unavailable.client, scope, unavailable.modules)).toBe("unknown")
    expect(unavailable.query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK")
    const duplicate = fixture("parked", {}, true)
    expect(await provePostIntentParkedWake(duplicate.client, scope, duplicate.modules)).toBe("blocked")
    expect(duplicate.modules.readReviewedFillWakeDisposition).not.toHaveBeenCalled()
  })
})

type MultipartWakeScope = Readonly<{
  userId: string; sessionId: string; jobId: string; applicationTaskId: string
  fillTurnId: string; rootTaskId: string; approvalId: string; priorLeaseVersion: number
}>

const MULTIPART_WAKE_UNAVAILABLE = "unavailable" as const
const MULTIPART_WAKE_DIAGNOSTIC_MS = 2_000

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

function multipartApprovalProjection(ack: Record<string, unknown>) {
  if (ack.projectionPending === true) return "pending"
  return ack.projectionPending === undefined && jsonRecord(ack.event) ? "completed" : "unknown"
}

function multipartRuntimeObservationProjection(lines: readonly string[] | undefined) {
  if (!lines) return { state: "unavailable" as const }
  const records = lines.filter(line => line.startsWith(MULTIPART_RUNTIME_OBSERVATION_PREFIX))
  if (records.length === 0) return { state: "missing" as const }
  if (records.length > 4) return { state: "ambiguous" as const }
  const phases = ["state_loader", "fill_preparation_loader", "canonical_execute"], outcomes = ["threw", "returned_failure"]
  const categories = ["unknown", "application_fill_binding_invalid", "application_fill_state_invalid",
    "application_fill_material_unavailable", "turn_not_owned", "turn_goal_missing", "turn_intent_invalid",
    "selected_job_preparation_invalid", "scheduled_automation_context_invalid", "cognitive_agenda_receipt_invalid",
    "cognitive_agenda_resume_fence_invalid", "turn_execution_failed", "lease_not_available", "lease_lost", "persistence_conflict",
    "database_foreign_key_conflict", "database_unique_conflict", "database_serialization_failure", "database_deadlock",
    "database_lock_unavailable", "database_query_cancelled"]
  const stepStartCategories = [...categories, "active_reviewed_fill_step_origin_unconfirmed",
    "active_reviewed_fill_origin_input_scope_invalid", "active_reviewed_fill_origin_turn_scope_invalid",
    "active_reviewed_fill_origin_root_scope_invalid", "active_reviewed_fill_origin_root_lease_invalid",
    "active_reviewed_fill_origin_application_scope_invalid",
    "active_reviewed_fill_origin_prior_wait_shape_invalid", "active_reviewed_fill_origin_prior_wait_status_invalid",
    "active_reviewed_fill_origin_prior_wait_final_item_invalid", "active_reviewed_fill_origin_prior_wait_counts_invalid",
    "active_reviewed_fill_origin_prior_wait_application_invalid", "active_reviewed_fill_origin_prior_wait_id_missing_invalid",
    "active_reviewed_fill_origin_prior_wait_id_mismatch_invalid", "active_reviewed_fill_origin_prior_wait_dependency_invalid",
    "active_reviewed_fill_origin_lease_window_invalid",
    "active_reviewed_fill_origin_existing_record_invalid", "active_reviewed_fill_origin_insert_invalid",
    "active_reviewed_fill_origin_readback_invalid"]
  const fillPreparations = ["not_observed", "resume_only", "available", "unavailable", "other"]
  const startSteps = ["not_called", "entered", "returned", "threw", "unavailable"]
  const observations: Array<{ phase: string; outcome: string; category: string; fillPreparation?: string; startStep?: string; startStepCategory?: string }> = []
  for (const line of records) {
    try {
      const row = jsonRecord(JSON.parse(line.slice(MULTIPART_RUNTIME_OBSERVATION_PREFIX.length)))
      const keys = row ? Object.keys(row).sort().join(",") : ""
      const baseShape = keys === ["category", "outcome", "phase"].join(",")
      const stagedShape = keys === ["category", "fillPreparation", "outcome", "phase", "startStep", "startStepCategory"].join(",")
      if (!row || (!baseShape && !stagedShape) || stagedShape && row.phase !== "canonical_execute"
        || typeof row.phase !== "string" || !phases.includes(row.phase)
        || typeof row.outcome !== "string" || !outcomes.includes(row.outcome)
        || typeof row.category !== "string" || !categories.includes(row.category)
        || stagedShape && (typeof row.fillPreparation !== "string" || !fillPreparations.includes(row.fillPreparation)
          || typeof row.startStep !== "string" || !startSteps.includes(row.startStep)
          || typeof row.startStepCategory !== "string" || !(row.startStepCategory === "none"
            || row.startStep === "threw" && stepStartCategories.includes(row.startStepCategory)))) return { state: "invalid" as const }
      observations.push({ phase: row.phase, outcome: row.outcome, category: row.category,
        ...(stagedShape ? { fillPreparation: row.fillPreparation as string, startStep: row.startStep as string,
          startStepCategory: row.startStepCategory as string } : {}) })
    } catch { return { state: "invalid" as const } }
  }
  return { state: "observed" as const, observations }
}

describe("multipart runtime observation projection", () => {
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

  it("accepts only the closed active pre-Step stage observation", () => {
    const staged = multipartRuntimeObservationProjection([`REVIEWED_MULTIPART_RUNTIME_OBSERVATION ${JSON.stringify({
      phase: "canonical_execute", outcome: "returned_failure", category: "turn_execution_failed",
      fillPreparation: "resume_only", startStep: "not_called", startStepCategory: "none",
    })}`])
    expect(staged).toEqual({ state: "observed", observations: [{ phase: "canonical_execute", outcome: "returned_failure",
      category: "turn_execution_failed", fillPreparation: "resume_only", startStep: "not_called", startStepCategory: "none" }] })
    const emitted: string[] = []
    const originFailure = MULTIPART_RUNTIME_OBSERVATION_PREFIX + JSON.stringify({
      phase: "canonical_execute", outcome: "returned_failure", category: "turn_execution_failed",
      fillPreparation: "resume_only", startStep: "threw", startStepCategory: "active_reviewed_fill_step_origin_unconfirmed",
    })
    captureMultipartRuntimeObservationLine(emitted, originFailure)
    expect(multipartRuntimeObservationProjection(emitted)).toEqual({ state: "observed", observations: [{
      phase: "canonical_execute", outcome: "returned_failure", category: "turn_execution_failed",
      fillPreparation: "resume_only", startStep: "threw", startStepCategory: "active_reviewed_fill_step_origin_unconfirmed",
    }] })
    const detailedOrigin = multipartRuntimeObservationProjection([MULTIPART_RUNTIME_OBSERVATION_PREFIX + JSON.stringify({
      phase: "canonical_execute", outcome: "returned_failure", category: "turn_execution_failed",
      fillPreparation: "resume_only", startStep: "threw", startStepCategory: "active_reviewed_fill_origin_prior_wait_dependency_invalid",
    })])
    expect(detailedOrigin).toMatchObject({ state: "observed", observations: [{
      startStep: "threw", startStepCategory: "active_reviewed_fill_origin_prior_wait_dependency_invalid",
    }] })
    const unknownStepCategory = multipartRuntimeObservationProjection([MULTIPART_RUNTIME_OBSERVATION_PREFIX + JSON.stringify({
      phase: "canonical_execute", outcome: "returned_failure", category: "turn_execution_failed",
      fillPreparation: "resume_only", startStep: "threw", startStepCategory: "private failure details",
    })])
    expect(unknownStepCategory).toEqual({ state: "invalid" })
    const misplacedCategory = multipartRuntimeObservationProjection([MULTIPART_RUNTIME_OBSERVATION_PREFIX + JSON.stringify({
      phase: "canonical_execute", outcome: "returned_failure", category: "active_reviewed_fill_step_origin_unconfirmed",
      fillPreparation: "resume_only", startStep: "threw", startStepCategory: "none",
    })])
    expect(misplacedCategory).toEqual({ state: "invalid" })
    const invalid = multipartRuntimeObservationProjection([`REVIEWED_MULTIPART_RUNTIME_OBSERVATION ${JSON.stringify({
      phase: "canonical_execute", outcome: "returned_failure", category: "turn_execution_failed",
      fillPreparation: "resume_only", startStep: "not_called", startStepCategory: "none", rootTaskId: "private-id",
    })}`])
    expect(invalid).toEqual({ state: "invalid" })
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
  skipped: ["lease_not_available", "lease_lost", "active_reviewed_fill_unavailable"],
  requeued: ["session_pause_requested", "lease_lost", "question_steering_refresh_committed"],
  dead_lettered: MULTIPART_DLQ_REASONS,
} as const
const ACTIVE_REVIEWED_FILL_TERMINAL_STAGES = ["input", "owner_lookup", "transaction", "chronology", "session", "admission", "turn",
  "reclaim_receipt", "dispatch_link", "queue_coordinates", "turn_claim", "root_rebind", "settled_proof", "terminal_callback",
  "terminal_verification", "dispatch_ack", "interrupted_step_proof", "interrupted_terminal_write", "settled_accounting",
  "settled_accounting_after_interrupted_proof_identity", "settled_accounting_after_interrupted_proof_owner_scope",
  "settled_accounting_after_interrupted_proof_step_rows", "settled_accounting_after_interrupted_proof_step_origin",
  "settled_accounting_after_interrupted_proof_late_input", "settled_accounting_after_interrupted_proof_step_effects",
  "settled_accounting_after_interrupted_proof_model_step_started", "settled_accounting_after_interrupted_proof_model_event_window",
  "settled_accounting_after_interrupted_proof_model_turn_started", "settled_accounting_after_interrupted_proof_model_agenda",
  "settled_accounting_after_interrupted_proof_model_started", "settled_accounting_after_interrupted_proof_event_outbox",
  "settled_terminal_admission", "settled_terminal_write", "worker_capability"] as const

function multipartAttemptMatches(payload: Record<string, unknown> | null, attempt: MultipartWakeAttempt) {
  return payload?.turnId === attempt.turnId && payload.sessionId === attempt.sessionId && payload.ownerId === attempt.ownerId
}

function multipartAttemptCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 100_000 ? value : null
}

function multipartTurnDlqProjection(rows: readonly unknown[], attempt: MultipartWakeAttempt) {
  if (rows.length === 0) return { state: "missing" as const }
  if (rows.length > 1) return { state: "ambiguous" as const }
  const row = jsonRecord(rows[0]), payload = jsonRecord(row?.payload)
  if (!row || row.topic !== "agent.turn.dlq" || row.aggregateId !== attempt.turnId || !payload
    || Object.keys(payload).sort().join(",") !== "attemptsMade,error_code,ownerId,reason_code,sessionId,turnId"
    || !multipartAttemptMatches(payload, attempt) || typeof row.idempotencyKey !== "string") return { state: "invalid" as const }
  const { reason_code: reasonCode, error_code: errorCode } = payload
  const attemptsMade = multipartAttemptCount(payload.attemptsMade)
  if (!attemptsMade || typeof reasonCode !== "string" || !MULTIPART_DLQ_REASONS.includes(reasonCode)
    || typeof errorCode !== "string" || !MULTIPART_DLQ_ERRORS.includes(errorCode)
    || row.idempotencyKey !== `turn-dlq:${attempt.turnId}:${attemptsMade}:${reasonCode}`) return { state: "invalid" as const }
  return { state: "exact" as const, reasonCode, errorCode, attemptsMade }
}

function multipartTurnReturnvalueProjection(value: unknown) {
  if (value == null) return { state: "missing" as const }
  const result = jsonRecord(value), status = result?.status, reasonCode = result?.reasonCode, terminalStage = result?.terminalStage
  const hasTerminalStage = result !== null && Object.hasOwn(result, "terminalStage")
  if (hasTerminalStage && (status !== "skipped" || reasonCode !== "active_reviewed_fill_unavailable"
    || !ACTIVE_REVIEWED_FILL_TERMINAL_STAGES.includes(terminalStage as typeof ACTIVE_REVIEWED_FILL_TERMINAL_STAGES[number]))) {
    return { state: "invalid" as const }
  }
  if (typeof status !== "string") return { state: "invalid" as const }
  if (MULTIPART_LEASE_RESULTS.includes(status) && reasonCode === undefined) {
    return { state: "exact" as const, status, reasonCode: null }
  }
  if (typeof reasonCode === "string" && Object.hasOwn(MULTIPART_QUEUE_RESULT_REASONS, status)
    && (MULTIPART_QUEUE_RESULT_REASONS[status as keyof typeof MULTIPART_QUEUE_RESULT_REASONS] as readonly string[]).includes(reasonCode)) {
    return { state: "exact" as const, status, reasonCode, ...(hasTerminalStage ? { terminalStage } : {}) }
  }
  return { state: "invalid" as const }
}

function multipartTurnJobProjection(value: unknown, expectedJobId: string | null, attempt: MultipartWakeAttempt) {
  if (value == null) return { state: "missing" as const }
  const job = jsonRecord(value), payload = jsonRecord(job?.data)
  if (!expectedJobId || !job || job.id !== expectedJobId || job.name !== "turn" || !payload
    || Object.keys(payload).sort().join(",") !== "ownerId,sessionId,turnId" || !multipartAttemptMatches(payload, attempt)) {
    return { state: "invalid" as const }
  }
  return { state: "exact" as const, attemptsMade: multipartAttemptCount(job.attemptsMade),
    attemptsStarted: multipartAttemptCount(job.attemptsStarted), attemptLimit: multipartAttemptCount(jsonRecord(job.opts)?.attempts),
    result: multipartTurnReturnvalueProjection(job.returnvalue) }
}

const ACTIVE_RECOVERY_STATUSES = ["queued", "in_progress", "waiting_for_dependency", "waiting_for_approval", "waiting_for_user",
  "completed", "failed", "interrupted", "cancelled"] as const

function activeRecoveryRowsState(rows: readonly unknown[], exact: boolean): "missing" | "ambiguous" | "invalid" | "exact" {
  return rows.length === 0 ? "missing" : rows.length > 1 ? "ambiguous" : exact ? "exact" : "invalid"
}

function activeRecoveryMarkerCount(lines: readonly string[], marker: string): "zero" | "one" | "multiple" {
  const count = lines.filter(line => line === marker).length
  return count === 0 ? "zero" : count === 1 ? "one" : "multiple"
}

type ActiveReclaimProofStage = "turn_fence" | "turn_fence_scope" | "turn_fence_session_status" | "turn_fence_turn_state"
  | "turn_fence_lease_owner" | "turn_fence_lease_version" | "turn_fence_revision"
  | "turn_fence_lease_started_at" | "turn_fence_lease_expiry" | "turn_fence_not_expired"
  | "candidate" | "generation" | "root" | "filler" | "dependency_wait"
  | "stop" | "pause" | "prior_reclaim" | "prior_dispatch" | "write_reached" | "unavailable"

function activeReclaimProofStageForQuery(sql: string, previous: ActiveReclaimProofStage): ActiveReclaimProofStage {
  if (sql.includes("current_setting('app.user_id'") || sql.includes('FROM "agent_wait_conditions"')) return "dependency_wait"
  if (sql.startsWith('SELECT app."id" AS "applicationTaskId"')) return "candidate"
  if (sql.startsWith('SELECT "id","actor","body","data" FROM "application_task_events"'))
    return previous === "dependency_wait" ? previous : "generation"
  if (sql.includes('FROM "sub_agent_tasks"') && sql.includes("application_filler"))
    return previous === "dependency_wait" ? previous : "filler"
  if (sql.includes('FROM "sub_agent_tasks"')) return previous === "dependency_wait" ? previous : "root"
  if (sql.includes("turn.interrupted")) return "stop"
  if (sql.includes("session.pause_requested")) return "pause"
  if (sql.startsWith('SELECT 1 FROM "agent_outbox"')) return "prior_reclaim"
  if (sql.includes('"publishedAt","lastError"') && sql.includes('FROM "agent_outbox"')) return "prior_dispatch"
  return previous
}

function activeReclaimBlockedWriteStage(sql: string): "write_reached" | "unavailable" {
  return /^INSERT\s+INTO\s+"agent_outbox"/i.test(sql.trimStart()) ? "write_reached" : "unavailable"
}

type ActiveReclaimProbeClient = Readonly<{
  query: (sql: string, values?: readonly unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>
}>

async function readActiveReclaimProofStage(scope: {
  userId: string; sessionId: string; turnId: string; rootTaskId: string; priorLeaseVersion: number
}): Promise<ActiveReclaimProofStage> {
  if (!databaseUrl) return "unavailable"
  const Pool = (workerRequire("pg") as { Pool: new (options: { connectionString: string; max: number; connectionTimeoutMillis: number }) => {
    connect(): Promise<ActiveReclaimProbeClient & { release(error?: Error): void }>; end(): Promise<void>
  } }).Pool
  const pool = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 500 })
  let client: (ActiveReclaimProbeClient & { release(error?: Error): void }) | undefined
  let stage: ActiveReclaimProofStage = "turn_fence"
  const blockedWrite = "active_reclaim_diagnostic_write_blocked"
  try {
    client = await pool.connect()
    await client.query("BEGIN")
    await client.query("SET LOCAL statement_timeout='500ms'")
    await client.query("SELECT set_config('app.user_id',$1,true)", [scope.userId])
    const locked = await client.query(`SELECT turn."id",turn."userId",turn."sessionId",turn."rootTaskId",turn."source",turn."executionMode",
        turn."status",turn."leaseOwnerId",turn."leaseVersion",turn."leaseStartedAt",turn."leaseExpiresAt",turn."revision",
        session."userId" AS "sessionUserId",session."status" AS "sessionStatus"
      FROM "agent_turns" turn JOIN "agent_sessions" session ON session."id"=turn."sessionId"
      WHERE turn."id"=$1 AND turn."userId"=$2 AND turn."sessionId"=$3 AND turn."rootTaskId"=$4
        AND session."userId"=$2 FOR UPDATE OF session,turn NOWAIT`, [scope.turnId, scope.userId, scope.sessionId, scope.rootTaskId])
    const turn = locked.rows.length === 1 ? locked.rows[0] : null
    const version = turn?.leaseVersion, revision = turn?.revision
    const started = turn?.leaseStartedAt, expires = turn?.leaseExpiresAt
    if (!turn || turn.id !== scope.turnId || turn.userId !== scope.userId || turn.sessionId !== scope.sessionId
      || turn.sessionUserId !== scope.userId || turn.rootTaskId !== scope.rootTaskId) return "turn_fence_scope"
    const turnFenceStage: ActiveReclaimProofStage | null = turn.sessionStatus !== "running" ? "turn_fence_session_status"
      : turn.source !== "user" || turn.executionMode !== "canonical_task_graph" || turn.status !== "in_progress" ? "turn_fence_turn_state"
        : typeof turn.leaseOwnerId !== "string" || !turn.leaseOwnerId ? "turn_fence_lease_owner"
          : !Number.isSafeInteger(version) || version !== scope.priorLeaseVersion ? "turn_fence_lease_version"
            : !Number.isSafeInteger(revision) ? "turn_fence_revision"
              : !(started instanceof Date) || !Number.isFinite(started.getTime()) ? "turn_fence_lease_started_at"
                : !(expires instanceof Date) || !Number.isFinite(expires.getTime()) ? "turn_fence_lease_expiry"
                  : expires > new Date() ? "turn_fence_not_expired" : null
    if (turnFenceStage) return turnFenceStage
    const reclaimReceiptModule = await vi.importActual<{ recordActiveReviewedFillReclaimReceipt: (
      client: ActiveReclaimProbeClient, row: Record<string, unknown>, now: Date) => Promise<boolean>
    }>(resolve(workerCwd, "src/runtime/turns/active-reviewed-fill-reclaim-receipt.ts"))
    const probe: ActiveReclaimProbeClient = { query: async (sql, values) => {
      if (!/^SELECT\b/i.test(sql.trimStart())) {
        stage = activeReclaimBlockedWriteStage(sql)
        throw new Error(blockedWrite)
      }
      stage = activeReclaimProofStageForQuery(sql, stage)
      return client!.query(sql, values ? [...values] : undefined)
    } }
    stage = "generation"
    const row = { id: turn.id, userId: turn.userId, sessionId: turn.sessionId, sessionUserId: turn.sessionUserId,
      sessionStatus: turn.sessionStatus, rootTaskId: turn.rootTaskId, source: turn.source, executionMode: turn.executionMode,
      leaseOwnerId: turn.leaseOwnerId, leaseVersion: version, leaseStartedAt: started,
      leaseExpiresAt: expires, revision, queuedLeaseVersion: Number(version) + 1, queuedRevision: Number(revision) + 1 }
    let timer: ReturnType<typeof setTimeout> | undefined
    const replay = reclaimReceiptModule.recordActiveReviewedFillReclaimReceipt(probe, row, new Date()).catch(error => {
      stage = error instanceof Error && error.message === blockedWrite ? "write_reached" : "unavailable"
    })
    const completed = await Promise.race([replay.then(() => true), new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(false), 900)
      timer.unref?.()
    })])
    if (timer) clearTimeout(timer)
    if (!completed) {
      stage = "unavailable"
      client.release(new Error("active_reclaim_diagnostic_window_elapsed"))
      client = undefined
      return stage
    }
    return stage
  } catch { return "unavailable" }
  finally {
    await client?.query("ROLLBACK").catch(() => undefined)
    client?.release()
    await pool.end().catch(() => undefined)
  }
}

function activeRecoveryScanErrors(lines: readonly string[]) {
  const count = (prefix: string): "zero" | "one" | "multiple" => {
    const matches = lines.filter(line => line.startsWith(prefix)).length
    return matches === 0 ? "zero" : matches === 1 ? "one" : "multiple"
  }
  const reclaimFailurePrefix = "[turn-recovery] scan failed:"
  const failures = lines.flatMap((line, index) => {
    if (!line.startsWith(reclaimFailurePrefix)) return []
    let end = index + 1
    while (end < lines.length && end < index + 8 && !lines[end]!.startsWith(reclaimFailurePrefix)) end += 1
    return [lines.slice(index, end).join(" ").toLowerCase()]
  })
  const cause = (failure: string): string => failure.includes("active_reviewed_fill_reclaim_proof_unavailable")
    ? "reclaim_proof_rejected"
    : failure.includes("active_reviewed_fill_reclaim_receipt_unconfirmed") ? "reclaim_receipt_unconfirmed"
      : /\b42501\b|permission denied/.test(failure) ? "permission_denied"
        : /\b(?:42p01|42703)\b|does not exist/.test(failure) ? "schema_unavailable"
          : /\b(?:40p01|40001|55p03|57014)\b|deadlock|serialization failure|lock timeout|statement timeout/.test(failure)
            ? "database_contention" : "unknown"
  const causes = [...new Set(failures.map(cause))]
  return { reclaimScan: count("[turn-recovery] scan failed:"), activeStage: count("[turn-recovery] active reviewed Fill staging scan failed"),
    activeRedrive: count("[turn-recovery] active reviewed Fill redrive scan failed"),
    reclaimScanCause: causes.length === 0 ? "none" : causes.length === 1 ? causes[0] : "mixed" }
}

function projectActiveRecoveryTimeout(input: {
  scope: Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string; stepId: string; priorLeaseVersion: number
    applicationTaskId: string; jobId: string; workerTaskId: string; approvalId: string; executionId: string }>
  expectedReclaimKey: string
  scanTurnRows: readonly unknown[]; sessionRows: readonly unknown[]; terminalOnlyRows: readonly unknown[]; generationRows: readonly unknown[]
  turnRows: readonly unknown[]; rootRows: readonly unknown[]; reclaimRows: readonly unknown[]; linkRows: readonly unknown[]
  dispatchRows: readonly unknown[]; pendingRows: readonly unknown[]; signatureRows: readonly unknown[]
  stepRows: readonly unknown[]; terminalRows: readonly unknown[]; dlqRows: readonly unknown[]
  queueJob: unknown; queueJobState: unknown; queuePaused: unknown
  reclaimProofStage: ActiveReclaimProofStage
  recoveryWorkerLines: readonly string[]; recoveryWorkerErrors: readonly string[]; recoveryWorkerExited: boolean
}) {
  const { scope } = input
  const scanTurn = input.scanTurnRows.length === 1 ? jsonRecord(input.scanTurnRows[0]) : null
  const exactScanTurn = scanTurn?.id === scope.turnId && scanTurn.userId === scope.userId && scanTurn.sessionId === scope.sessionId
  const exactScanRoot = exactScanTurn && scanTurn?.rootTaskId === scope.rootTaskId
  const session = input.sessionRows.length === 1 ? jsonRecord(input.sessionRows[0]) : null
  const exactSession = session?.id === scope.sessionId && session.userId === scope.userId
  const sourceMode = scanTurn?.source === "user" ? "user" : scanTurn?.source === "automation" ? "automation" : "other"
  const scanLeaseExpired = exactScanTurn && (scanTurn?.leaseExpiresAt === null
    || scanTurn?.leaseExpiresAt instanceof Date && scanTurn.leaseExpiresAt <= new Date())
  const scanGate = !exactScanTurn ? "turn_scope_unavailable"
    : !exactSession ? "session_scope_unavailable"
      : session?.status === "aborted" || session?.status === "archived" ? "session_not_runnable"
        : scanTurn?.status !== "in_progress" ? "turn_not_in_progress"
          : sourceMode === "automation" && scanTurn?.executionMode !== "canonical_task_graph" ? "source_mode_rejected"
            : !scanLeaseExpired ? "lease_not_expired_or_unavailable"
              : input.terminalOnlyRows.length > 0 ? "terminal_only_receipt_present" : "eligible"
  const turn = input.turnRows.length === 1 ? jsonRecord(input.turnRows[0]) : null
  const exactTurn = turn?.id === scope.turnId && turn.userId === scope.userId && turn.sessionId === scope.sessionId
    && turn.executionMode === "canonical_task_graph" && turn.rootTaskId === scope.rootTaskId
  const root = input.rootRows.length === 1 ? jsonRecord(input.rootRows[0]) : null
  const exactRoot = root?.id === scope.rootTaskId && root.rootTaskId === scope.rootTaskId && root.parentTaskId === null
    && root.sessionId === scope.sessionId && root.turnId === scope.turnId && root.role === "orchestrator" && root.taskType === "root"
  const reclaimRow = input.reclaimRows.length === 1 ? jsonRecord(input.reclaimRows[0]) : null
  const reclaim = jsonRecord(reclaimRow?.payload)
  const exactReclaim = reclaimRow?.idempotencyKey === input.expectedReclaimKey
    && reclaimRow.id === `agent-active-reviewed-fill-reclaim-${createHash("sha256").update(input.expectedReclaimKey).digest("hex")}`
    && reclaimRow.topic === "agent.reviewed-fill.active-reclaim.v1" && reclaimRow.aggregateId === scope.sessionId
    && reclaimRow.publishedAt === null && reclaimRow.attemptCount === 0 && reclaimRow.lastError === null
    && reclaim?.schemaVersion === "agent-harness.v2.active-reviewed-fill-reclaim.v1"
    && reclaim.userId === scope.userId && reclaim.sessionId === scope.sessionId && reclaim.turnId === scope.turnId
    && reclaim.fillTurnId === scope.turnId && reclaim.rootTaskId === scope.rootTaskId
    && reclaim.applicationTaskId === scope.applicationTaskId && reclaim.jobId === scope.jobId
    && reclaim.workerTaskId === scope.workerTaskId && reclaim.approvalId === scope.approvalId
    && reclaim.executionId === scope.executionId
  const reclaimState = activeRecoveryRowsState(input.reclaimRows, Boolean(exactReclaim))
  const recoveryOwner = exactReclaim && reclaimRow ? `active-reviewed-fill-recovery:${reclaimRow.id}` : null
  const linkRow = input.linkRows.length === 1 ? jsonRecord(input.linkRows[0]) : null
  const link = jsonRecord(linkRow?.payload)
  const linkKey = reclaimRow ? `active-reviewed-fill-dispatch-link:v1:${reclaimRow.id}` : null
  const generation = link?.dispatchGeneration
  const exactLink = Boolean(exactReclaim && recoveryOwner && linkKey && linkRow && link
    && linkRow.id === `agent-${linkKey}` && linkRow.idempotencyKey === linkKey
    && linkRow.topic === "agent.reviewed-fill.active-dispatch-link.v1" && linkRow.aggregateId === scope.sessionId
    && linkRow.publishedAt === null && linkRow.attemptCount === 0 && linkRow.lastError === null
    && link.schemaVersion === "agent-harness.v2.active-reviewed-fill-dispatch-link.v1" && link.state === "armed"
    && link.reclaimOutboxId === reclaimRow?.id && link.reclaimIdempotencyKey === input.expectedReclaimKey
    && link.userId === scope.userId && link.sessionId === scope.sessionId && link.turnId === scope.turnId
    && link.rootTaskId === scope.rootTaskId && link.dispatchId === reclaim?.priorDispatchId
    && link.dispatchKey === `turn-dispatch:${scope.turnId}` && link.dispatchOwnerId === recoveryOwner
    && Number.isSafeInteger(generation) && Number(generation) > 0)
  const linkState = activeRecoveryRowsState(input.linkRows, exactLink)
  const dispatchRow = input.dispatchRows.length === 1 ? jsonRecord(input.dispatchRows[0]) : null
  const dispatch = jsonRecord(dispatchRow?.payload)
  const exactDispatch = Boolean(exactLink && recoveryOwner && link && dispatchRow && dispatch
    && dispatchRow.topic === "agent.turn.dispatch" && dispatchRow.aggregateId === scope.sessionId
    && dispatchRow.id === link.dispatchId && dispatchRow.idempotencyKey === link.dispatchKey
    && isDeepStrictEqual(dispatch, { turnId: scope.turnId, sessionId: scope.sessionId, ownerId: recoveryOwner })
    && ((dispatchRow.attemptCount === generation && dispatchRow.publishedAt === null)
      || (dispatchRow.attemptCount === Number(generation) + 1 && dispatchRow.publishedAt instanceof Date))
    && dispatchRow.lastError === null)
  const dispatchState = activeRecoveryRowsState(input.dispatchRows, exactDispatch)
  const dispatchPublished = exactDispatch && dispatchRow?.publishedAt instanceof Date
  const expectedJobId = exactLink && exactDispatch
    ? `agent-turn-${Buffer.from(scope.turnId, "utf8").toString("base64url")}-${String(generation)}` : null
  const attempt = recoveryOwner ? { turnId: scope.turnId, sessionId: scope.sessionId, ownerId: recoveryOwner } : null
  const job = attempt ? multipartTurnJobProjection(input.queueJob, expectedJobId, attempt) : { state: "not_armed" as const }
  const jobResult = "result" in job ? job.result : { state: job.state }
  const dlq = attempt ? multipartTurnDlqProjection(input.dlqRows, attempt)
    : { state: "not_armed" as const }
  const step = input.stepRows.length === 1 ? jsonRecord(input.stepRows[0]) : null
  const exactStep = step?.id === scope.stepId && step.turnId === scope.turnId
    && step.sessionId === scope.sessionId && step.taskId === scope.rootTaskId
  const terminal = (type: string) => input.terminalRows.filter(value => jsonRecord(value)?.type === type).length
  const terminalCount = (value: number): "zero" | "one" | "multiple" => value === 0 ? "zero" : value === 1 ? "one" : "multiple"
  return {
    snapshotAvailable: true,
    staleScan: { gate: scanGate, rootBinding: !exactScanTurn ? "unavailable" : exactScanRoot ? "exact" : "mismatch",
      sourceMode, generationCandidate: input.generationRows.length === 0 ? "missing"
      : input.generationRows.length === 1 ? "one" : "ambiguous",
      terminalOnlyReceipt: input.terminalOnlyRows.length === 0 ? "missing"
        : input.terminalOnlyRows.length === 1 ? "one" : "ambiguous" },
    turn: { state: activeRecoveryRowsState(input.turnRows, Boolean(exactTurn)),
      status: exactTurn ? multipartDiagnosticState(turn?.status, ACTIVE_RECOVERY_STATUSES) : "missing",
      errorCode: exactTurn ? diagnosticMachineErrorCode(turn?.error) ?? "none" : "none",
      leaseOwnerPresent: exactTurn && typeof turn?.leaseOwnerId === "string" && turn.leaseOwnerId.length > 0,
      leaseLive: exactTurn && typeof turn?.leaseOwnerId === "string" && turn.leaseOwnerId.length > 0
        && turn.leaseExpiresAt instanceof Date && turn.leaseExpiresAt > new Date(),
      leaseAdvanced: exactTurn && Number.isSafeInteger(turn?.leaseVersion) && Number(turn?.leaseVersion) > scope.priorLeaseVersion },
    root: { state: activeRecoveryRowsState(input.rootRows, Boolean(exactRoot)),
      status: exactRoot ? multipartDiagnosticState(root?.status, ["queued", "running", "retrying", "waiting", "completed", "failed", "interrupted", "cancelled"]) : "missing",
      failureReason: exactRoot ? diagnosticMachineErrorCode(root?.failureReason) ?? "none" : "none",
      leaseOwnerPresent: exactRoot && typeof root?.leaseOwner === "string" && root.leaseOwner.length > 0,
      leaseLive: exactRoot && root?.leaseExpiresAt instanceof Date && root.leaseExpiresAt > new Date() },
    receipts: { reclaim: reclaimState, reclaimProofStage: input.reclaimProofStage, link: linkState,
      dispatch: dispatchState, dispatchPublished: Boolean(dispatchPublished),
      pendingAccounting: input.pendingRows.length === 0 ? "missing" : input.pendingRows.length === 1 ? "one" : "ambiguous",
      signature: input.signatureRows.length === 0 ? "missing" : input.signatureRows.length === 1 ? "one" : "ambiguous" },
    queue: { paused: typeof input.queuePaused === "boolean" ? input.queuePaused : "unavailable",
      state: input.queueJob == null
        ? input.queueJobState === "missing" || input.queueJobState === "not_linked" ? input.queueJobState : "unavailable"
        : job.state === "exact" ? multipartDiagnosticState(input.queueJobState, ALL_QUEUE_STATES) : "identity_mismatch",
      attemptsMade: job.state === "exact" ? job.attemptsMade : null,
      attemptsStarted: job.state === "exact" ? job.attemptsStarted : null,
      result: jobResult, dlq },
    terminal: { originalStep: activeRecoveryRowsState(input.stepRows, Boolean(exactStep)),
      stepStatus: exactStep ? multipartDiagnosticState(step?.status, ["streaming", "interrupted", "completed", "failed", "cancelled"]) : "missing",
      stepError: exactStep ? diagnosticMachineErrorCode(step?.errorCode) ?? "none" : "none",
      interrupted: terminalCount(terminal("turn.interrupted")), failed: terminalCount(terminal("turn.failed")),
      completed: terminalCount(terminal("turn.completed")) },
    worker: { exited: input.recoveryWorkerExited,
      ready: activeRecoveryMarkerCount(input.recoveryWorkerLines, "REVIEWED_ACTIVE_RECOVERY_READY"),
      error: activeRecoveryMarkerCount(input.recoveryWorkerLines, "REVIEWED_ACTIVE_RECOVERY_WORKER_ERROR"),
      scannerErrors: activeRecoveryScanErrors(input.recoveryWorkerErrors),
      modelCalled: activeRecoveryMarkerCount(input.recoveryWorkerLines, "ACTIVE_REVIEWED_FILL_RECOVERY_MODEL_CALLED") },
    session: { state: activeRecoveryRowsState(input.sessionRows, Boolean(exactSession)),
      status: exactSession ? multipartDiagnosticState(session?.status,
        ["running", "waiting_for_user", "paused", "completed", "failed", "aborted", "archived"]) : "missing" },
  }
}

describe("active reviewed Fill recovery timeout diagnostic", () => {
  const scope = { userId: "private-user", sessionId: "private-session", turnId: "private-turn", rootTaskId: "private-root",
    stepId: "private-step", priorLeaseVersion: 4, applicationTaskId: "private-application", jobId: "private-job",
    workerTaskId: "private-worker-task", approvalId: "private-approval", executionId: "private-execution" }
  const expectedReclaimKey = `active-reviewed-fill-reclaim:v1:${scope.turnId}:4:private-execution`
  const reclaimId = `agent-active-reviewed-fill-reclaim-${createHash("sha256").update(expectedReclaimKey).digest("hex")}`
  const recoveryOwner = `active-reviewed-fill-recovery:${reclaimId}`
  const dispatchId = "private-dispatch"
  const dispatchKey = `turn-dispatch:${scope.turnId}`
  const generation = 7
  const reclaimRows = [{ id: reclaimId, topic: "agent.reviewed-fill.active-reclaim.v1", aggregateId: scope.sessionId,
    idempotencyKey: expectedReclaimKey, publishedAt: null, attemptCount: 0, lastError: null,
    payload: { schemaVersion: "agent-harness.v2.active-reviewed-fill-reclaim.v1", userId: scope.userId,
      sessionId: scope.sessionId, turnId: scope.turnId, fillTurnId: scope.turnId, rootTaskId: scope.rootTaskId,
      applicationTaskId: scope.applicationTaskId, jobId: scope.jobId, workerTaskId: scope.workerTaskId,
      approvalId: scope.approvalId, executionId: scope.executionId, priorDispatchId: "private-dispatch" } }]
  const linkKey = `active-reviewed-fill-dispatch-link:v1:${reclaimId}`
  const linkRows = [{ id: `agent-${linkKey}`, topic: "agent.reviewed-fill.active-dispatch-link.v1", aggregateId: scope.sessionId,
    idempotencyKey: linkKey, publishedAt: null, attemptCount: 0, lastError: null,
    payload: { schemaVersion: "agent-harness.v2.active-reviewed-fill-dispatch-link.v1", state: "armed",
      reclaimOutboxId: reclaimId, reclaimIdempotencyKey: expectedReclaimKey, userId: scope.userId, sessionId: scope.sessionId,
      turnId: scope.turnId, rootTaskId: scope.rootTaskId, dispatchId, dispatchKey, dispatchOwnerId: recoveryOwner, dispatchGeneration: generation } }]
  const dispatchRows = [{ id: dispatchId, topic: "agent.turn.dispatch", aggregateId: scope.sessionId, idempotencyKey: dispatchKey,
    payload: { turnId: scope.turnId, sessionId: scope.sessionId, ownerId: recoveryOwner }, attemptCount: generation + 1,
    publishedAt: new Date(), lastError: null }]
  const jobId = `agent-turn-${Buffer.from(scope.turnId, "utf8").toString("base64url")}-${generation}`
  const queueJob = { id: jobId, name: "turn", data: { turnId: scope.turnId, sessionId: scope.sessionId, ownerId: recoveryOwner },
    attemptsMade: 2, attemptsStarted: 2, opts: { attempts: 5 },
    returnvalue: { status: "skipped", reasonCode: "active_reviewed_fill_unavailable", terminalStage: "settled_proof",
      summary: "private backend prose" } }
  const reclaimProofStage: ActiveReclaimProofStage = "unavailable"
  const base = { scope, expectedReclaimKey,
    scanTurnRows: [{ id: scope.turnId, userId: scope.userId, sessionId: scope.sessionId, rootTaskId: scope.rootTaskId,
      source: "user", executionMode: "canonical_task_graph", status: "in_progress", leaseExpiresAt: new Date("2026-01-01T00:00:00.000Z") }],
    sessionRows: [{ id: scope.sessionId, userId: scope.userId, status: "running" }], terminalOnlyRows: [], generationRows: [{ id: "private-generation" }],
    turnRows: [{ id: scope.turnId, userId: scope.userId, sessionId: scope.sessionId, executionMode: "canonical_task_graph",
      rootTaskId: scope.rootTaskId, status: "queued", error: "private backend prose", leaseOwnerId: null, leaseExpiresAt: null, leaseVersion: 6 }],
    rootRows: [{ id: scope.rootTaskId, rootTaskId: scope.rootTaskId, parentTaskId: null, sessionId: scope.sessionId, turnId: scope.turnId,
      role: "orchestrator", taskType: "root", status: "running", failureReason: "private backend prose", leaseOwner: "private-owner" }],
    reclaimRows, linkRows, dispatchRows, pendingRows: [], signatureRows: [],
    stepRows: [{ id: scope.stepId, sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId,
      status: "streaming", errorCode: null }], terminalRows: [], dlqRows: [], queueJob, queueJobState: "completed", queuePaused: false,
    reclaimProofStage, recoveryWorkerLines: ["REVIEWED_ACTIVE_RECOVERY_READY", "REVIEWED_ACTIVE_RECOVERY_WORKER_ERROR"],
    recoveryWorkerErrors: [], recoveryWorkerExited: false }

  it("reports a closed active-consumer outcome without identifiers or error prose", () => {
    const projection = projectActiveRecoveryTimeout(base)
    expect(projection).toMatchObject({
      turn: { state: "exact", status: "queued", leaseAdvanced: true },
      root: { state: "exact", status: "running", leaseOwnerPresent: true, leaseLive: false },
      receipts: { reclaim: "exact", link: "exact", dispatch: "exact", dispatchPublished: true,
        reclaimProofStage: "unavailable", pendingAccounting: "missing", signature: "missing" },
      queue: { state: "completed", attemptsMade: 2, attemptsStarted: 2,
        result: { state: "exact", status: "skipped", reasonCode: "active_reviewed_fill_unavailable", terminalStage: "settled_proof" },
        dlq: { state: "missing" } },
      terminal: { originalStep: "exact", stepStatus: "streaming", interrupted: "zero", failed: "zero", completed: "zero" },
      worker: { exited: false, ready: "one", error: "one", scannerErrors: { reclaimScan: "zero", activeStage: "zero", activeRedrive: "zero" }, modelCalled: "zero" },
      staleScan: { gate: "eligible", rootBinding: "exact", sourceMode: "user", generationCandidate: "one", terminalOnlyReceipt: "missing" },
      session: { state: "exact", status: "running" },
    })
    const serialized = JSON.stringify(projection)
    for (const privateValue of ["private-user", "private-session", "private-turn", "private-root", "private-step",
      "private-application", "private-job", "private-worker-task", "private-approval", "private-owner", "private-execution",
      "private backend prose"]) expect(serialized).not.toContain(privateValue)
  })

  it("classifies only closed predicate gates from the real Worker query sequence", () => {
    expect(activeReclaimProofStageForQuery('SELECT app."id" AS "applicationTaskId" FROM "application_tasks"', "generation"))
      .toBe("candidate")
    expect(activeReclaimProofStageForQuery('SELECT "id","actor","body","data" FROM "application_task_events"', "candidate"))
      .toBe("generation")
    expect(activeReclaimProofStageForQuery('SELECT "id","status" FROM "sub_agent_tasks"', "generation")).toBe("root")
    expect(activeReclaimProofStageForQuery('SELECT "id","status" FROM "sub_agent_tasks" WHERE "role"=\'application_filler\'', "root"))
      .toBe("filler")
    expect(activeReclaimProofStageForQuery("SELECT current_setting('app.user_id', true)", "filler")).toBe("dependency_wait")
    expect(activeReclaimProofStageForQuery('SELECT "id" FROM "application_task_events"', "dependency_wait")).toBe("dependency_wait")
    expect(activeReclaimProofStageForQuery('SELECT 1 FROM "agent_outbox"', "pause")).toBe("prior_reclaim")
    expect(activeReclaimProofStageForQuery('SELECT "publishedAt","lastError" FROM "agent_outbox"', "prior_reclaim"))
      .toBe("prior_dispatch")
    expect(activeReclaimProofStageForQuery("SELECT 1 FROM \"agent_events\" WHERE \"type\"='turn.interrupted'", "filler"))
      .toBe("stop")
    expect(activeReclaimProofStageForQuery("SELECT 1 FROM \"agent_events\" WHERE \"type\"='session.pause_requested'", "stop"))
      .toBe("pause")
    expect(activeReclaimBlockedWriteStage('INSERT INTO "agent_outbox" VALUES ($1)')).toBe("write_reached")
    expect(activeReclaimBlockedWriteStage('UPDATE "agent_turns" SET "status"=$1')).toBe("unavailable")
  })

  it("projects only an allowlisted active terminal stage and rejects private stage text", () => {
    expect(multipartTurnReturnvalueProjection({ status: "skipped", reasonCode: "active_reviewed_fill_unavailable",
      terminalStage: "interrupted_step_proof", privateText: "private backend prose" })).toEqual({ state: "exact", status: "skipped",
      reasonCode: "active_reviewed_fill_unavailable", terminalStage: "interrupted_step_proof" })
    expect(multipartTurnReturnvalueProjection({ status: "skipped", reasonCode: "active_reviewed_fill_unavailable",
      terminalStage: "settled_accounting_after_interrupted_proof_step_origin", privateText: "private backend prose" }))
      .toEqual({ state: "exact", status: "skipped", reasonCode: "active_reviewed_fill_unavailable",
        terminalStage: "settled_accounting_after_interrupted_proof_step_origin" })
    for (const stage of ["settled_accounting_after_interrupted_proof_model_step_started", "settled_accounting_after_interrupted_proof_model_event_window",
      "settled_accounting_after_interrupted_proof_model_turn_started", "settled_accounting_after_interrupted_proof_model_agenda",
      "settled_accounting_after_interrupted_proof_model_started", "settled_accounting_after_interrupted_proof_event_outbox"]) {
      expect(multipartTurnReturnvalueProjection({ status: "skipped", reasonCode: "active_reviewed_fill_unavailable", terminalStage: stage }))
        .toMatchObject({ state: "exact", status: "skipped", terminalStage: stage })
    }
    for (const stage of ["database detail", "", 42, "settled_proof "]) {
      expect(multipartTurnReturnvalueProjection({ status: "skipped", reasonCode: "active_reviewed_fill_unavailable", terminalStage: stage }))
        .toEqual({ state: "invalid" })
    }
    expect(multipartTurnReturnvalueProjection({ status: "failed", terminalStage: "settled_proof" })).toEqual({ state: "invalid" })
  })

  it("rejects foreign linked rows and keeps the queue lookup unarmed", () => {
    const foreignLink = { ...linkRows[0]!, payload: { ...linkRows[0]!.payload, userId: "private-foreign-owner" } }
    const projection = projectActiveRecoveryTimeout({ ...base, linkRows: [foreignLink], queueJob: undefined, queueJobState: "not_linked" })
    expect(projection).toMatchObject({ receipts: { link: "invalid", dispatch: "invalid" }, queue: { state: "not_linked" } })
    expect(JSON.stringify(projection)).not.toContain("private-foreign-owner")
  })

  it.each([["running", "running"], ["waiting_for_user", "waiting_for_user"], ["paused", "paused"],
    ["unlisted-private-status", "other"]] as const)(
    "projects only the exact Session status enum (%s)", (status, expected) => {
      const projection = projectActiveRecoveryTimeout({ ...base,
        sessionRows: [{ ...base.sessionRows[0]!, status }] })
      expect(projection.session).toEqual({ state: "exact", status: expected })
      expect(JSON.stringify(projection)).not.toContain("private-session")
      expect(JSON.stringify(projection)).not.toContain("unlisted-private-status")
    })

  it("does not project Session state when its owner binding is foreign", () => {
    const projection = projectActiveRecoveryTimeout({ ...base,
      sessionRows: [{ ...base.sessionRows[0]!, userId: "private-foreign-owner" }] })
    expect(projection.session).toEqual({ state: "invalid", status: "missing" })
    expect(JSON.stringify(projection)).not.toContain("private-foreign-owner")
  })

  it("does not project Session state when the scoped read is ambiguous", () => {
    const projection = projectActiveRecoveryTimeout({ ...base,
      sessionRows: [base.sessionRows[0]!, base.sessionRows[0]!] })
    expect(projection.session).toEqual({ state: "ambiguous", status: "missing" })
  })

  it.each(["turn_fence", "turn_fence_scope", "turn_fence_session_status", "turn_fence_turn_state",
    "turn_fence_lease_owner", "turn_fence_lease_version", "turn_fence_revision", "turn_fence_lease_started_at",
    "turn_fence_lease_expiry", "turn_fence_not_expired", "candidate", "generation", "root", "filler", "dependency_wait", "stop", "pause",
    "prior_reclaim", "prior_dispatch", "write_reached", "unavailable"] as const)(
    "projects only the fixed reclaim proof stage %s", stage => {
      const projection = projectActiveRecoveryTimeout({ ...base, reclaimProofStage: stage })
      expect(projection.receipts.reclaimProofStage).toBe(stage)
      expect(JSON.stringify(projection)).not.toContain("private-")
      expect(JSON.stringify(projection)).not.toContain("private backend prose")
    })

  it.each([
    [{ sessionRows: [{ id: "private-session", userId: "private-user", status: "archived" }] }, "session_not_runnable"],
    [{ scanTurnRows: [{ ...base.scanTurnRows[0]!, leaseExpiresAt: new Date("2999-01-01T00:00:00.000Z") }] }, "lease_not_expired_or_unavailable"],
    [{ scanTurnRows: [{ ...base.scanTurnRows[0]!, source: "automation", executionMode: "legacy" }] }, "source_mode_rejected"],
    [{ terminalOnlyRows: [{ idempotencyKey: `reviewed-fill-terminal-only:${scope.turnId}` }] }, "terminal_only_receipt_present"],
  ] as const)("classifies only closed stale-scan gates for case %#", (overrides, gate) => {
    const projection = projectActiveRecoveryTimeout({ ...base, ...overrides })
    expect(projection.staleScan.gate).toBe(gate)
    expect(JSON.stringify(projection)).not.toContain("private-")
  })

  it("separates the ordinary scan from a mismatched active Root and redacts scanner errors", () => {
    const projection = projectActiveRecoveryTimeout({ ...base,
      scanTurnRows: [{ ...base.scanTurnRows[0]!, rootTaskId: "private-other-root" }],
      recoveryWorkerErrors: ["[turn-recovery] scan failed: private-error-prose"] })
    expect(projection.staleScan).toMatchObject({ gate: "eligible", rootBinding: "mismatch" })
    expect(projection.worker.scannerErrors).toMatchObject({ reclaimScan: "one", reclaimScanCause: "unknown" })
    expect(JSON.stringify(projection)).not.toContain("private-error-prose")
  })

  it.each([
    ["Error: active_reviewed_fill_reclaim_proof_unavailable", "reclaim_proof_rejected"],
    ["error: permission denied for table private_table code: 42501", "permission_denied"],
    ["error: relation private_table does not exist code: 42P01", "schema_unavailable"],
    ["error: deadlock detected code: 40P01", "database_contention"],
    ["Error: active_reviewed_fill_reclaim_receipt_unconfirmed", "reclaim_receipt_unconfirmed"],
  ] as const)("projects only a fixed recovery scan cause for case %#", (error, cause) => {
    const projection = projectActiveRecoveryTimeout({ ...base,
      recoveryWorkerErrors: [`[turn-recovery] scan failed: ${error}`] })
    expect(projection.worker.scannerErrors).toMatchObject({ reclaimScan: "one", reclaimScanCause: cause })
    expect(JSON.stringify(projection)).not.toContain("private_table")
    expect(JSON.stringify(projection)).not.toContain(error)
  })
})

async function captureActiveRecoveryTimeout(input: {
  scope: Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string; stepId: string; priorLeaseVersion: number
    applicationTaskId: string; jobId: string; workerTaskId: string; approvalId: string; executionId: string }>
  expectedReclaimKey: string; worker: Child
}) {
  try {
    return await beforeDeadline(async () => {
      const { userId, sessionId, turnId, rootTaskId, stepId, priorLeaseVersion } = input.scope
      const outboxSelect = { id: true, topic: true, aggregateId: true, idempotencyKey: true, payload: true,
        publishedAt: true, attemptCount: true, lastError: true } as const
      const reclaimProofStagePromise = readActiveReclaimProofStage(input.scope)
      const [scanTurnRows, sessionRows, terminalOnlyRows, generationRows, turnRows, rootRows, reclaimRows, linkRows,
        dispatchRows, pendingRows, signatureRows, stepRows, terminalRows, dlqRows, queuePaused] =
        await Promise.all([
          testDb.agentTurn.findMany({ where: { id: turnId, userId, sessionId }, take: 2,
            select: { id: true, userId: true, sessionId: true, executionMode: true, source: true, rootTaskId: true, status: true,
              error: true, leaseOwnerId: true, leaseStartedAt: true, leaseExpiresAt: true, leaseVersion: true, revision: true } }),
          testDb.agentSession.findMany({ where: { id: sessionId, userId }, take: 2, select: { id: true, userId: true, status: true } }),
          testDb.agentOutbox.findMany({ where: { idempotencyKey: { in: [`reviewed-fill-terminal-only:${turnId}`,
            `reviewed-fill-terminal-only-recovery:${turnId}`] } }, take: 3, select: { idempotencyKey: true } }),
          testDb.applicationTaskEvent.findMany({ where: { taskId: input.scope.applicationTaskId,
            type: "reviewed_fill_submit_generation_captured", task: { is: { userId, sessionId, fillTurnId: turnId } } },
            take: 2, select: { id: true } }),
          testDb.agentTurn.findMany({ where: { id: turnId, userId, sessionId, executionMode: "canonical_task_graph" }, take: 2,
            select: { id: true, userId: true, sessionId: true, executionMode: true, rootTaskId: true, status: true, error: true,
              leaseOwnerId: true, leaseStartedAt: true, leaseExpiresAt: true, leaseVersion: true, revision: true } }),
          testDb.subAgentTask.findMany({ where: { id: rootTaskId, rootTaskId, parentTaskId: null, sessionId, turnId,
            role: "orchestrator", taskType: "root", turn: { is: { id: turnId, userId, sessionId } } }, take: 2,
            select: { id: true, rootTaskId: true, parentTaskId: true, sessionId: true, turnId: true, role: true, taskType: true,
              status: true, failureReason: true, leaseOwner: true, leaseExpiresAt: true } }),
          testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: "agent.reviewed-fill.active-reclaim.v1" }, take: 2, select: outboxSelect }),
          testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: "agent.reviewed-fill.active-dispatch-link.v1" }, take: 2,
            select: outboxSelect }),
          testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: "agent.turn.dispatch",
            idempotencyKey: `turn-dispatch:${turnId}` }, take: 2, select: outboxSelect }),
          testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: ACTIVE_PENDING_ACCOUNTING_TOPIC }, take: 2, select: outboxSelect }),
          testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: REVIEWED_FILL_ACCOUNTING_SIGNATURE_TOPIC }, take: 2,
            select: outboxSelect }),
          testDb.agentStep.findMany({ where: { id: stepId, sessionId, turnId, taskId: rootTaskId }, take: 2,
            select: { id: true, sessionId: true, turnId: true, taskId: true, status: true, errorCode: true } }),
          testDb.agentEvent.findMany({ where: { sessionId, turnId, type: { in: ["turn.interrupted", "turn.failed", "turn.completed"] } }, take: 4,
            select: { type: true } }),
          testDb.agentOutbox.findMany({ where: { aggregateId: turnId, topic: "agent.turn.dlq" }, take: 2,
            select: { topic: true, aggregateId: true, idempotencyKey: true, payload: true } }),
          turnQueue?.isPaused().catch(() => undefined),
        ])
      const reclaimRow = reclaimRows.length === 1 ? jsonRecord(reclaimRows[0]) : null
      const reclaim = jsonRecord(reclaimRow?.payload)
      const reclaimExact = reclaimRows.length === 1 && reclaimRow?.idempotencyKey === input.expectedReclaimKey
        && reclaimRow.id === `agent-active-reviewed-fill-reclaim-${createHash("sha256").update(input.expectedReclaimKey).digest("hex")}`
        && reclaimRow.topic === "agent.reviewed-fill.active-reclaim.v1" && reclaimRow.aggregateId === sessionId
        && reclaimRow.publishedAt === null && reclaimRow.attemptCount === 0 && reclaimRow.lastError === null
        && reclaim?.schemaVersion === "agent-harness.v2.active-reviewed-fill-reclaim.v1"
        && reclaim.userId === userId && reclaim.sessionId === sessionId && reclaim.turnId === turnId && reclaim.rootTaskId === rootTaskId
        && reclaim.applicationTaskId === input.scope.applicationTaskId && reclaim.jobId === input.scope.jobId
        && reclaim.workerTaskId === input.scope.workerTaskId && reclaim.approvalId === input.scope.approvalId
        && reclaim.executionId === input.scope.executionId
      const recoveryOwner = reclaimExact && reclaimRow ? `active-reviewed-fill-recovery:${reclaimRow.id}` : null
      const linkRow = linkRows.length === 1 ? jsonRecord(linkRows[0]) : null
      const link = jsonRecord(linkRow?.payload)
      const linkKey = reclaimRow ? `active-reviewed-fill-dispatch-link:v1:${reclaimRow.id}` : null
      const generation = link?.dispatchGeneration
      const linkExact = Boolean(reclaimExact && recoveryOwner && linkKey && linkRow && link
        && linkRow.id === `agent-${linkKey}` && linkRow.idempotencyKey === linkKey
        && linkRow.topic === "agent.reviewed-fill.active-dispatch-link.v1" && linkRow.aggregateId === sessionId
        && linkRow.publishedAt === null && linkRow.attemptCount === 0 && linkRow.lastError === null
        && link.schemaVersion === "agent-harness.v2.active-reviewed-fill-dispatch-link.v1" && link.state === "armed"
        && link.reclaimOutboxId === reclaimRow?.id && link.reclaimIdempotencyKey === input.expectedReclaimKey
        && link.userId === userId && link.sessionId === sessionId && link.turnId === turnId && link.rootTaskId === rootTaskId
        && link.dispatchId === reclaim?.priorDispatchId && link.dispatchKey === `turn-dispatch:${turnId}`
        && link.dispatchOwnerId === recoveryOwner && Number.isSafeInteger(generation) && Number(generation) > 0)
      const dispatchRow = dispatchRows.length === 1 ? jsonRecord(dispatchRows[0]) : null
      const dispatchPayload = jsonRecord(dispatchRow?.payload)
      const dispatchExact = Boolean(linkExact && recoveryOwner && link && dispatchRow && dispatchPayload
        && dispatchRow.topic === "agent.turn.dispatch" && dispatchRow.aggregateId === sessionId
        && dispatchRow.id === link.dispatchId && dispatchRow.idempotencyKey === link.dispatchKey
        && isDeepStrictEqual(dispatchPayload, { turnId, sessionId, ownerId: recoveryOwner })
        && ((dispatchRow.attemptCount === generation && dispatchRow.publishedAt === null)
          || (dispatchRow.attemptCount === Number(generation) + 1 && dispatchRow.publishedAt instanceof Date))
        && dispatchRow.lastError === null)
      const jobId = dispatchExact ? `agent-turn-${Buffer.from(turnId, "utf8").toString("base64url")}-${String(generation)}` : null
      const queueJob = jobId === null ? undefined : await turnQueue?.getJob(jobId)
      const queueJobState = jobId === null ? "not_linked" : !turnQueue ? "unavailable"
        : !queueJob ? "missing" : await queueJob.getState().catch(() => "unavailable")
      const reclaimProofStage = await reclaimProofStagePromise
      return projectActiveRecoveryTimeout({ scope: input.scope, expectedReclaimKey: input.expectedReclaimKey,
        scanTurnRows, sessionRows, terminalOnlyRows, generationRows, turnRows, rootRows, reclaimRows, linkRows,
        dispatchRows, pendingRows, signatureRows, stepRows, terminalRows, dlqRows, reclaimProofStage,
        queueJob, queueJobState, queuePaused, recoveryWorkerLines: input.worker.lines, recoveryWorkerErrors: input.worker.errors,
        recoveryWorkerExited: exited(input.worker) })
    }, Date.now() + MULTIPART_WAKE_DIAGNOSTIC_MS)
  } catch {
    return { snapshotAvailable: false }
  }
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
    for (const mismatch of [{ ...job, id: "wrong-job" }, { ...job, name: "wrong-name" },
      ...[{ ownerId: "wrong-owner" }, { sessionId: "wrong-session" }, { turnId: "wrong-turn" }]
        .map(overrides => ({ ...job, data: { ...attempt, ...overrides } }))]) {
      expect(multipartTurnJobProjection(mismatch, job.id, attempt)).toEqual({ state: "invalid" })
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

function multipartApprovalRootResult(value: unknown, approvalId: string) {
  if (value === null) return "empty"
  const result = jsonRecord(value)
  if (!result || Object.keys(result).sort().join(",") !== "finalItemId,status,stepCount,toolCallCount,waitId"
    || result.finalItemId !== null || !Number.isSafeInteger(result.stepCount) || Number(result.stepCount) < 0
    || !Number.isSafeInteger(result.toolCallCount) || Number(result.toolCallCount) < 0) return "other"
  if (result.status === "waiting_for_approval" && result.waitId === approvalId) return "waiting_for_approval"
  if (result.status === "waiting_for_dependency" && typeof result.waitId === "string"
    && /^wait-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(result.waitId)) return "waiting_for_dependency"
  return "other"
}

describe("multipart original approval wake lane", () => {
  const identity = "private-approval", waitId = "wait-dc89ff18-13a3-4ba7-8970-8935b7f9d24a"
  const ordinary = { status: "waiting_for_approval", waitId: identity, stepCount: 2, toolCallCount: 2, finalItemId: null }
  const dependency = { ...ordinary, status: "waiting_for_dependency", waitId }

  it.each([
    [ordinary, "waiting_for_approval"],
    [dependency, "waiting_for_dependency"],
    [null, "empty"],
    [{ ...ordinary, waitId: "private-other-approval" }, "other"],
    [{ ...dependency, waitId: "private-wait-id" }, "other"],
    [{ ...dependency, detail: "private-result-content" }, "other"],
    [{ ...dependency, status: "private-result-status" }, "other"],
  ])("returns only a closed Root result category for case %#", (value, expected) => {
    expect(multipartApprovalRootResult(value, identity)).toBe(expected)
  })
})

describe("active reviewed multipart capture observation", () => {
  it("projects only fixed phase markers, counts and closed outcome categories", () => {
    expect(activeMultipartMarkerProjection([
      "APPLY_JOB_ACTIVE private-job-id attemptsMade=0",
      "REVIEWED_MULTIPART_TRANSPORT_SELECTION selected",
      "REVIEWED_MULTIPART_TRANSPORT_CALLBACK_ENTERED",
      "REVIEWED_MULTIPART_PREFLIGHT_FAILURE token",
      "REVIEWED_MULTIPART_TRANSPORT_READY",
      "REVIEWED_MULTIPART_NATIVE_REQUEST_OBSERVED",
      "REVIEWED_MULTIPART_RELEASE_ENTERED",
      "REVIEWED_MULTIPART_CAPTURE attachment_unavailable",
      "REVIEWED_MULTIPART_CAPTURE_DETAIL attachment_part_missing",
    ], ["REVIEWED_MULTIPART_RECEIVER_ARMED"])).toEqual({
      applyJobActive: "one", transportSelection: "selected", transportReady: "one",
      transportCallbackEntered: "one", preflightFailure: "token",
      nativeRequestObserved: "one", releaseEntered: "one", capture: "attachment_unavailable",
      captureDetail: "attachment_part_missing", receiverArmed: "one", receiverAccepted: "zero",
    })
    expect(activeMultipartMarkerProjection([
      "REVIEWED_MULTIPART_TRANSPORT_SELECTION private-scope-data",
      "REVIEWED_MULTIPART_TRANSPORT_SELECTION selected",
      "REVIEWED_MULTIPART_TRANSPORT_CALLBACK_ENTERED private-marker",
      "REVIEWED_MULTIPART_TRANSPORT_CALLBACK_ENTERED",
      "REVIEWED_MULTIPART_PREFLIGHT_FAILURE private-scope-data",
    ], [])).toEqual({
      applyJobActive: "zero", transportSelection: "ambiguous", transportReady: "zero",
      transportCallbackEntered: "multiple", preflightFailure: "invalid",
      nativeRequestObserved: "zero", releaseEntered: "zero", capture: "missing",
      captureDetail: "missing", receiverArmed: "zero", receiverAccepted: "zero",
    })
    expect(JSON.stringify(activeMultipartMarkerProjection([
      "REVIEWED_MULTIPART_PREFLIGHT_FAILURE private-scope-data",
    ], []))).not.toContain("private-scope-data")
  })
})

function captureMultipartOriginalWakeLane(scope: MultipartWakeScope) {
  const { userId, sessionId, jobId, applicationTaskId, fillTurnId, rootTaskId, approvalId, priorLeaseVersion } = scope
  return beforeDeadline(() => testDb.$transaction(async tx => {
    const root = await tx.subAgentTask.findFirst({ where: {
      id: rootTaskId, rootTaskId, sessionId, turnId: fillTurnId, parentTaskId: null, depth: 0, attemptCount: 1,
      role: "orchestrator", taskType: "root", session: { userId, source: "application_full_loop" },
      turn: { is: { id: fillTurnId, sessionId, userId, rootTaskId, source: "user", executionMode: "canonical_task_graph",
        status: "waiting_for_approval", leaseVersion: priorLeaseVersion } },
    }, select: { status: true, result: true } })
    if (!root) return MULTIPART_WAKE_UNAVAILABLE
    const rootResult = multipartApprovalRootResult(root.result, approvalId)
    const resultWaitId = rootResult === "waiting_for_dependency" ? jsonString(root.result, "waitId") : undefined
    const waits = await tx.agentWaitCondition.findMany({
      where: { userId, sessionId, turnId: fillTurnId, parentTaskId: rootTaskId, ...(resultWaitId ? { id: resultWaitId } : {}) },
      take: 2, select: { id: true, status: true, consumedAt: true },
    })
    const wait = waits.length === 1 ? waits[0] : undefined
    const waitId = resultWaitId ?? wait?.id
    const expectedReceiptId = waitId ? "reviewed-fill-wait-consumed-" + createHash("sha256")
      .update(JSON.stringify([userId, sessionId, fillTurnId, rootTaskId, applicationTaskId, jobId, approvalId, waitId])).digest("hex") : null
    const receipt = expectedReceiptId && waitId ? await tx.applicationTaskEvent.findFirst({ where: {
      id: expectedReceiptId, taskId: applicationTaskId, type: "reviewed_fill_dependency_wait_consumed", actor: "worker",
      task: { userId, sessionId, jobId, fillTurnId, fillTurnSessionId: sessionId, fillTurnUserId: userId },
      AND: [{ data: { path: ["schemaVersion"], equals: "agent-harness.v2.reviewed-fill-dependency-wait-consumed.v1" } },
        { data: { path: ["waitId"], equals: waitId } }, { data: { path: ["rootTaskId"], equals: rootTaskId } }],
    }, select: { id: true } }) : undefined
    return {
      rootStatus: multipartDiagnosticState(root.status, ["running", "waiting", "waiting_for_user"]),
      rootResult,
      dependencyWait: waits.length > 1 ? "ambiguous" : !wait ? "missing" : resultWaitId ? "matching" : "owner_bound",
      waitStatus: multipartDiagnosticState(wait?.status, ["waiting", "ready", "timed_out"]),
      waitConsumed: wait ? wait.consumedAt !== null : null,
      settlementReceipt: receipt === undefined ? "unavailable" : receipt ? "present" : "missing",
    }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }), Date.now() + MULTIPART_WAKE_DIAGNOSTIC_MS)
    .catch(() => MULTIPART_WAKE_UNAVAILABLE)
}

async function readOriginalMultipartLease(scope: MultipartWakeScope) {
  const { userId, sessionId, jobId, applicationTaskId, fillTurnId, rootTaskId, priorLeaseVersion } = scope
  const rows = await beforeDeadline(() => testDb.$queryRaw<Array<{ ownerId: string; expired: boolean }>>`
    SELECT root."leaseOwner" AS "ownerId",
      GREATEST(root."leaseExpiresAt", turn."leaseExpiresAt") <= clock_timestamp() AS "expired"
    FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = turn."userId"
    JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."rootTaskId" = root."id"
      AND root."sessionId" = turn."sessionId" AND root."turnId" = turn."id"
    JOIN "application_tasks" AS app ON app."fillTurnId" = turn."id"
      AND app."sessionId" = session."id" AND app."userId" = session."userId"
      AND app."fillTurnSessionId" = session."id" AND app."fillTurnUserId" = session."userId"
    WHERE session."id" = ${sessionId} AND session."userId" = ${userId} AND session."source" = 'application_full_loop'
      AND app."id" = ${applicationTaskId} AND app."jobId" = ${jobId}
      AND app."status" = 'waiting_for_authorization' AND app."checkpoint" = 'form_filled'
      AND turn."id" = ${fillTurnId} AND turn."status" = 'waiting_for_approval' AND turn."source" = 'user'
      AND turn."executionMode" = 'canonical_task_graph' AND turn."leaseVersion" = ${priorLeaseVersion}
      AND turn."leaseOwnerId" = root."leaseOwner" AND turn."leaseExpiresAt" IS NOT NULL
      AND root."id" = ${rootTaskId} AND root."parentTaskId" IS NULL AND root."depth" = 0 AND root."attemptCount" = 1
      AND root."role" = 'orchestrator' AND root."taskType" = 'root' AND root."status" = 'running' AND root."result" IS NULL
      AND root."leaseOwner" IS NOT NULL AND root."leaseExpiresAt" IS NOT NULL AND root."interruptRequestedAt" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "agent_wait_conditions" AS wait
        WHERE wait."userId" = session."userId" AND wait."sessionId" = session."id" AND wait."turnId" = turn."id"
          AND wait."parentTaskId" = root."id")
      AND NOT EXISTS (SELECT 1 FROM "application_task_events" AS receipt
        WHERE receipt."taskId" = app."id" AND receipt."type" = 'reviewed_fill_dependency_wait_consumed')
    `, Date.now() + MULTIPART_WAKE_DIAGNOSTIC_MS)
  return rows.length === 1 ? rows[0]! : null
}

async function readMultipartWakeDiagnostic(scope: MultipartWakeScope, runtimeWorker?: Child) {
  const { userId, sessionId, jobId, applicationTaskId, fillTurnId, rootTaskId, approvalId, priorLeaseVersion } = scope
  const turnScope = { sessionId, turnId: fillTurnId }
  const waitItemId = "agent-wait:approval:" + approvalId
  const [session, approval, turn] = await Promise.all([
    testDb.agentSession.findFirst({ where: { id: sessionId, userId, source: "application_full_loop" }, select: { status: true } }),
    testDb.agentApproval.findFirst({ where: {
      id: approvalId, userId, sessionId, jobId, taskId: applicationTaskId, turnId: fillTurnId, type: "submit_application",
      turn: { id: fillTurnId, userId, sessionId, rootTaskId },
    }, select: { status: true, toolCallId: true } }),
    testDb.agentTurn.findFirst({ where: { id: fillTurnId, userId, sessionId, rootTaskId }, select: { status: true, error: true } }),
  ])
  if (!session || !approval || !turn) return MULTIPART_WAKE_UNAVAILABLE

  const [wakeEvents, pauseEvent, lastStep] = await Promise.all([
    testDb.agentEvent.findMany({ where: { ...turnScope, itemId: waitItemId, type: "turn.wakeup", actor: "user" },
      take: 2, select: { id: true, sequence: true, payload: true } }),
    testDb.agentEvent.findFirst({ where: { ...turnScope, type: { in: ["session.pause_requested", "session.resume_requested"] } },
      orderBy: { sequence: "desc" }, select: { type: true } }),
    testDb.agentStep.findFirst({ where: { ...turnScope, taskId: rootTaskId }, orderBy: { ordinal: "desc" },
      select: { status: true, errorCode: true } }),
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
  const [checkpoint, modelStart] = await Promise.all([
    reviewedWakeupCheckpoint(userId, sessionId, fillTurnId, waitItemId),
    resumed ? testDb.agentEvent.findFirst({ where: { ...turnScope, taskId: rootTaskId, type: "model.started",
      actor: "orchestrator", sequence: { gt: resumed.sequence } }, select: { type: true } }) : null,
  ])
  if (!checkpoint.turn || checkpoint.wakeup.eventCount !== wakeEvents.length) return MULTIPART_WAKE_UNAVAILABLE
  // The actual wake consumer binds its resumed delivery to this durable event's lease owner.
  const attempt = wake && resumed ? { ...turnScope, ownerId: `wakeup:${wake.id}` } : null
  const generation = checkpoint.dispatch?.published ? checkpoint.queue.generation : null
  const resumedJobId = attempt && generation !== null ? `agent-turn-${Buffer.from(fillTurnId, "utf8").toString("base64url")}-${generation}` : null
  const [rootRows, failedEvents, dlqRows, resumedJob] = await Promise.all([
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
  ])
  const rootFailure = multipartRootFailureProjection({ rootRows, failedEvents, userId, sessionId, turnId: fillTurnId,
    rootTaskId, turnStatus: turn.status, turnError: turn.error })

  const wakeOutbox = checkpoint.wakeup.outbox
  return {
    approval: multipartDiagnosticState(approval.status, ["pending", "approved", "rejected", "expired", "consumed"]),
    wait: checkpoint.wait?.status ?? "missing",
    wake: {
      recorded: Boolean(wake),
      outbox: !wakeOutbox ? "missing" : wakeOutbox.published ? "published" : wakeOutbox.lastError ? "errored" : "pending",
      attempts: wakeOutbox?.attemptCount ?? null,
      errorCode: diagnosticWakeErrorCode(wakeOutbox?.lastError),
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
  }, Date.now() + MULTIPART_WAKE_DIAGNOSTIC_MS).catch(() => MULTIPART_WAKE_UNAVAILABLE)
}

type MultipartWakeDiagnostic = Awaited<ReturnType<typeof captureMultipartWakeDiagnostic>>

const ACTIVE_MULTIPART_SELECTIONS = new Set(["selected", "gate_not_holding", "scope_mismatch", "destination_mismatch"])
const ACTIVE_MULTIPART_CAPTURE_STATES = new Set(["bound", "attachment_unavailable", "attachment_mismatch",
  "headers_unavailable", "length_mismatch", "first_name_mismatch"])
const ACTIVE_MULTIPART_CAPTURE_DETAILS = new Set(["wire_body_missing", "wire_body_empty", "wire_body_oversized",
  "multipart_structure_rejected", "attachment_part_missing", "attachment_part_ambiguous", "attachment_part_invalid",
  "attachment_binding_mismatch", "first_name_mismatch", "request_headers_rejected", "declared_length_mismatch",
  "capture_exception", "bound"])
const ACTIVE_MULTIPART_PREFLIGHT_FAILURES = new Set(["method", "origin", "page", "token", "file_metadata", "file_read"])

function exactMarkerState(lines: readonly string[], prefix: string, allowed: ReadonlySet<string>): string {
  const found = lines.filter(line => line.startsWith(prefix)).map(line => line.slice(prefix.length))
  if (!found.length) return "missing"
  if (found.length !== 1) return "ambiguous"
  return allowed.has(found[0]!) ? found[0]! : "invalid"
}

function activeMultipartMarkerProjection(workerLines: readonly string[], receiverLines: readonly string[]) {
  const count = (lines: readonly string[], prefix: string) => {
    const matches = lines.filter(line => line.startsWith(prefix)).length
    return matches === 0 ? "zero" : matches === 1 ? "one" : "multiple"
  }
  return {
    applyJobActive: count(workerLines, "APPLY_JOB_ACTIVE "),
    transportSelection: exactMarkerState(workerLines, "REVIEWED_MULTIPART_TRANSPORT_SELECTION ", ACTIVE_MULTIPART_SELECTIONS),
    transportCallbackEntered: count(workerLines, "REVIEWED_MULTIPART_TRANSPORT_CALLBACK_ENTERED"),
    preflightFailure: exactMarkerState(workerLines, "REVIEWED_MULTIPART_PREFLIGHT_FAILURE ", ACTIVE_MULTIPART_PREFLIGHT_FAILURES),
    transportReady: count(workerLines, "REVIEWED_MULTIPART_TRANSPORT_READY"),
    nativeRequestObserved: count(workerLines, "REVIEWED_MULTIPART_NATIVE_REQUEST_OBSERVED"),
    releaseEntered: count(workerLines, "REVIEWED_MULTIPART_RELEASE_ENTERED"),
    capture: exactMarkerState(workerLines, "REVIEWED_MULTIPART_CAPTURE ", ACTIVE_MULTIPART_CAPTURE_STATES),
    captureDetail: exactMarkerState(workerLines, "REVIEWED_MULTIPART_CAPTURE_DETAIL ", ACTIVE_MULTIPART_CAPTURE_DETAILS),
    receiverArmed: count(receiverLines, "REVIEWED_MULTIPART_RECEIVER_ARMED"),
    receiverAccepted: count(receiverLines, "REVIEWED_MULTIPART_RECEIVER_ACCEPTED"),
  }
}

function activeMultipartReceiptState(rows: readonly unknown[], validate: (row: Record<string, unknown>) => boolean): string {
  if (rows.length === 0) return "missing"
  if (rows.length > 1) return "ambiguous"
  const row = jsonRecord(rows[0])
  return row && validate(row) ? "exact" : "invalid"
}

function activeMultipartSequenceIsPositive(value: unknown): boolean {
  return typeof value === "bigint" ? value > BigInt(0)
    : typeof value === "number" ? Number.isSafeInteger(value) && value > 0
      : typeof value === "string" && /^[1-9][0-9]*$/.test(value)
}

function activeMultipartTerminalProjection(input: {
  userId: string; sessionId: string; turnId: string; rootTaskId: string; jobId: string; applicationTaskId: string; approvalId: string
  turnRows: readonly unknown[]; rootRows: readonly unknown[]; stepRows: readonly unknown[]
  stopRows: readonly unknown[]; interruptedRows: readonly unknown[]; completedRows: readonly unknown[]; failedRows: readonly unknown[]
  approvalRows: readonly unknown[]; approvalWaitRows: readonly unknown[]; applicationTaskRows: readonly unknown[]
  submitOutboxRows: readonly unknown[]; turnDispatchRows: readonly unknown[]
  nativeBound: boolean; workerLines: readonly string[]; receiverLines: readonly string[]; now: Date
}) {
  const turn = input.turnRows.length === 1 ? jsonRecord(input.turnRows[0]) : null
  const exactTurn = turn?.id === input.turnId && turn.userId === input.userId && turn.sessionId === input.sessionId
    && turn.executionMode === "canonical_task_graph" && turn.rootTaskId === input.rootTaskId
  const root = input.rootRows.length === 1 ? jsonRecord(input.rootRows[0]) : null
  const exactRoot = exactTurn && root?.id === input.rootTaskId && root.rootTaskId === input.rootTaskId
    && root.parentTaskId === null && root.sessionId === input.sessionId && root.turnId === input.turnId
    && root.role === "orchestrator" && root.taskType === "root"
  const firstStep = jsonRecord(input.stepRows[0])
  const secondStep = jsonRecord(input.stepRows[1])
  const tiedLatestStep = Boolean(firstStep && secondStep && firstStep.ordinal === secondStep.ordinal && firstStep.attempt === secondStep.attempt)
  const latestStepRows = tiedLatestStep ? input.stepRows.slice(0, 2) : input.stepRows.slice(0, 1)
  const step = latestStepRows.length === 1 ? firstStep : null
  const exactStep = exactTurn && exactRoot && step?.sessionId === input.sessionId && step.turnId === input.turnId
    && step.taskId === input.rootTaskId && typeof step.id === "string" && typeof step.ordinal === "number"
    && Number.isSafeInteger(step.ordinal) && typeof step.attempt === "number" && Number.isSafeInteger(step.attempt)
  const rowState = (count: number, exact: boolean) => count > 1 ? "ambiguous" : exact ? "exact" : count === 0 ? "missing" : "invalid"
  const approval = input.approvalRows.length === 1 ? jsonRecord(input.approvalRows[0]) : null
  const exactApproval = exactTurn && approval?.id === input.approvalId && approval.userId === input.userId
    && approval.sessionId === input.sessionId && approval.turnId === input.turnId && approval.taskId === input.applicationTaskId
    && approval.jobId === input.jobId && approval.type === "submit_application"
  const approvalState = rowState(input.approvalRows.length, Boolean(exactApproval))
  const wait = input.approvalWaitRows.length === 1 ? jsonRecord(input.approvalWaitRows[0]) : null
  const waitContent = jsonRecord(wait?.content)
  const waitImpact = jsonRecord(waitContent?.impact)
  const exactWaitContent = Boolean(waitContent && Object.keys(waitContent).sort().join(",") === [
    "action", "approvalId", "body", "decision", "expiresAt", "impact", "receiptRevision", "respondedAt", "responseAvailable",
    "scopeHash", "title", "toolCallId", "waitKind",
  ].sort().join(","))
  const exactApprovalWait = exactTurn && wait?.id === `agent-wait:approval:${input.approvalId}`
    && wait.sessionId === input.sessionId && wait.turnId === input.turnId && wait.stepId === null && wait.taskId === null
    && wait.type === "approval_request"
  const waitBound = Boolean(exactApproval && exactApprovalWait && wait?.status === "completed" && wait.completedAt instanceof Date
    && wait.revision === 1 && exactWaitContent && approval?.decidedAt instanceof Date && approval.expiresAt instanceof Date
    && approval.status === "approved"
    && waitContent?.waitKind === "approval" && waitContent.approvalId === input.approvalId
    && waitContent.action === "submit_application" && waitContent.decision === "approved"
    && waitContent.toolCallId === `application-submit:${input.applicationTaskId}`
    && waitContent.title === approval.title && waitContent.body === approval.body
    && waitContent.scopeHash === approval.scopeHash && waitContent.receiptRevision === approval.revision
    && waitContent.expiresAt === approval.expiresAt.toISOString() && waitImpact?.externalSubmission === true
    && waitImpact.jobId === input.jobId && Object.keys(waitImpact ?? {}).sort().join(",") === "externalSubmission,jobId"
    && approval.decidedAt < approval.expiresAt && waitContent.responseAvailable === true
    && waitContent.respondedAt === approval.decidedAt.toISOString())
  const application = input.applicationTaskRows.length === 1 ? jsonRecord(input.applicationTaskRows[0]) : null
  const exactApplication = application?.id === input.applicationTaskId && application.userId === input.userId
    && application.sessionId === input.sessionId && application.fillTurnId === input.turnId && application.jobId === input.jobId
  const applicationState = rowState(input.applicationTaskRows.length, Boolean(exactApplication))
  const submitScope = { userId: input.userId, sessionId: input.sessionId, jobId: input.jobId,
    applicationTaskId: input.applicationTaskId, fillTurnId: input.turnId, workerTaskId: "", approvalId: input.approvalId,
    constraintHash: typeof approval?.scopeHash === "string" ? approval.scopeHash : "" }
  const expectedSubmit = expectedSubmissionDispatchIds(submitScope)
  const exactSubmitScope = { ...submitScope, workerTaskId: expectedSubmit.workerTaskId }
  const submitState = activeMultipartReceiptState(input.submitOutboxRows, row => {
    return exactApproval && typeof approval?.scopeHash === "string" && row.id === expectedSubmit.outboxId
      && row.topic === "application.submit.dispatch" && row.aggregateId === input.sessionId
      && row.idempotencyKey === expectedSubmit.idempotencyKey
      && exactSubmissionDispatchPayload(row.payload, exactSubmitScope, expectedSubmit.workerTaskId)
  })
  const submitOutbox = input.submitOutboxRows.length === 1 ? jsonRecord(input.submitOutboxRows[0]) : null
  const submitPublication = submitState !== "exact" ? "unavailable"
    : submitOutbox?.publishedAt === null ? "unpublished"
      : submitOutbox?.publishedAt instanceof Date && Number.isFinite(submitOutbox.publishedAt.getTime()) ? "published" : "invalid"
  const turnDispatchState = activeMultipartReceiptState(input.turnDispatchRows, row => {
    const payload = jsonRecord(row.payload)
    return exactTurn && row.topic === "agent.turn.dispatch" && row.aggregateId === input.sessionId
      && row.idempotencyKey === `turn-dispatch:${input.turnId}` && payload !== null
      && Object.keys(payload).sort().join(",") === "ownerId,sessionId,turnId"
      && payload.sessionId === input.sessionId && payload.turnId === input.turnId
      && payload.ownerId === `web:${input.turnId}`
  })
  const turnDispatch = input.turnDispatchRows.length === 1 ? jsonRecord(input.turnDispatchRows[0]) : null
  const turnDispatchPublication = turnDispatchState !== "exact" ? "unavailable"
    : turnDispatch?.publishedAt === null ? "unpublished"
      : turnDispatch?.publishedAt instanceof Date && Number.isFinite(turnDispatch.publishedAt.getTime()) ? "published" : "invalid"
  const stopPrefix = `agent-interrupt:${input.sessionId}:${input.turnId}:`
  const stopState = activeMultipartReceiptState(input.stopRows, row => {
    const payload = jsonRecord(row.payload)
    const requestId = typeof row.id === "string" && row.id.startsWith(`interrupt:${input.turnId}:`)
      ? row.id.slice(`interrupt:${input.turnId}:`.length) : ""
    return exactTurn && Boolean(requestId) && row.id === `interrupt:${input.turnId}:${requestId}`
      && row.sessionId === input.sessionId && row.turnId === input.turnId && row.itemId === null && row.taskId === null
      && row.type === "turn.interrupt.requested" && row.actor === "system" && row.correlationId === input.turnId
      && row.causationId === null && row.idempotencyKey === `${stopPrefix}${requestId}`
      && payload?.turnId === input.turnId && payload.requestId === requestId && activeMultipartSequenceIsPositive(row.sequence)
  })
  const interruptedState = activeMultipartReceiptState(input.interruptedRows, row => {
    const payload = jsonRecord(row.payload)
    const systemEvent = row.id === `terminal:${input.turnId}`
      && row.idempotencyKey === `agent-turn:${input.sessionId}:${input.turnId}:terminal`
      && row.actor === "system" && row.taskId === null && row.itemId === null
      && typeof payload?.requestId === "string" && row.causationId === payload.requestId
    const workerEvent = row.id === `turn:${input.turnId}:event:turn-interrupted`
      && row.idempotencyKey === row.id && row.actor === "orchestrator" && row.taskId === input.rootTaskId
    return exactTurn && row.sessionId === input.sessionId && row.turnId === input.turnId
      && row.type === "turn.interrupted" && row.correlationId === input.turnId
      && (systemEvent || workerEvent) && payload?.turnId === input.turnId && activeMultipartSequenceIsPositive(row.sequence)
  })
  const completedState = activeMultipartReceiptState(input.completedRows, row => {
    const payload = jsonRecord(row.payload)
    return exactTurn && exactRoot && exactStep && row.id === `turn:${input.turnId}:event:turn-completed`
      && row.idempotencyKey === row.id && row.sessionId === input.sessionId && row.turnId === input.turnId
      && row.taskId === input.rootTaskId && row.type === "turn.completed" && row.actor === "orchestrator"
      && row.itemId !== null && row.correlationId === step!.id && payload?.turnId === input.turnId
      && payload.taskId === input.rootTaskId && payload.finalItemId === row.itemId
      && activeMultipartSequenceIsPositive(row.sequence)
  })
  const failure = multipartRootFailureProjection({ rootRows: input.rootRows, failedEvents: input.failedRows,
    userId: input.userId, sessionId: input.sessionId, turnId: input.turnId, rootTaskId: input.rootTaskId,
    turnStatus: turn?.status, turnError: turn?.error })
  const status = (value: unknown, allowed: readonly string[]) => multipartDiagnosticState(value, allowed)
  const lease = (owner: unknown, expires: unknown) => ({
    ownerPresent: typeof owner === "string" && owner.length > 0,
    expiryPresent: expires instanceof Date && Number.isFinite(expires.getTime()),
    unexpired: expires instanceof Date && expires > input.now,
  })
  const markers = activeMultipartMarkerProjection(input.workerLines, input.receiverLines)
  const count = (lines: readonly string[], marker: string) => lines.filter(line => line === marker).length === 1
  return {
    turn: { state: rowState(input.turnRows.length, Boolean(exactTurn)), status: exactTurn
      ? status(turn?.status, ["queued", "in_progress", "waiting_for_dependency", "waiting_for_approval", "waiting_for_user",
        "completed", "failed", "interrupted", "cancelled"])
      : "missing", errorCode: exactTurn ? diagnosticMachineErrorCode(turn?.error) ?? "none" : "none",
      lease: exactTurn ? lease(turn?.leaseOwnerId, turn?.leaseExpiresAt) : { ownerPresent: false, expiryPresent: false, unexpired: false } },
    root: { state: rowState(input.rootRows.length, Boolean(exactRoot)), status: exactRoot
      ? status(root?.status, ["queued", "running", "retrying", "waiting", "waiting_for_user", "waiting_for_authorization",
        "completed", "failed", "interrupted", "cancelled", "closed"])
      : "missing", failureReasonCode: exactRoot ? diagnosticMachineErrorCode(root?.failureReason) ?? "none" : "none",
      lease: exactRoot ? lease(root?.leaseOwner, root?.leaseExpiresAt) : { ownerPresent: false, expiryPresent: false, unexpired: false } },
    latestStep: { state: rowState(latestStepRows.length, Boolean(exactStep)), status: exactStep
      ? status(step?.status, ["queued", "streaming", "running", "waiting_for_tool", "waiting_for_approval", "waiting_for_user",
        "completed", "failed", "interrupted", "cancelled"])
      : "missing", errorCode: exactStep ? diagnosticMachineErrorCode(step?.errorCode) ?? "none" : "none" },
    approvalLane: {
      approval: approvalState === "exact" ? status(approval?.status, ["pending", "approved", "rejected", "expired", "consumed"]) : approvalState,
      approvalDecided: approvalState === "exact" && approval?.decidedAt instanceof Date,
      approvalConsumed: approvalState === "exact" && approval?.consumedAt instanceof Date,
      wait: rowState(input.approvalWaitRows.length, Boolean(exactApprovalWait)),
      waitStatus: exactApprovalWait ? status(wait?.status, ["started", "completed", "failed", "cancelled"]) : "missing",
      waitBoundToApprovedReceipt: waitBound,
      applicationTask: applicationState === "exact" ? status(application?.status,
        ["discovered", "queued", "waiting_for_authorization", "filling", "waiting_for_user", "submission_uncertain", "submitted", "failed", "cancelled"])
        : applicationState,
      applicationCheckpoint: applicationState === "exact" ? status(application?.checkpoint,
        ["form_filled", "submission_authorized", "browser_active", "submission_request_started", "submission_uncertain", "submission_verified",
          "turn_stopped_before_submit", "execution_failed", "worker_failed"])
        : applicationState,
      applicationWorkerTaskMatches: applicationState === "exact" && application?.workerTaskId === expectedSubmit.workerTaskId,
      submitOutbox: submitState,
      submitOutboxPublication: submitPublication,
      submitOutboxAttempts: submitState === "exact" ? smallCount(submitOutbox?.attemptCount) : "unavailable",
      submitOutboxErrorCode: submitState === "exact" ? diagnosticMachineErrorCode(submitOutbox?.lastError) ?? "none" : "none",
      turnDispatch: turnDispatchState,
      turnDispatchPublication,
      turnDispatchAttempts: turnDispatchState === "exact" ? smallCount(turnDispatch?.attemptCount) : "unavailable",
      turnDispatchErrorCode: turnDispatchState === "exact" ? diagnosticMachineErrorCode(turnDispatch?.lastError) ?? "none" : "none",
    },
    receipts: { stopRequested: stopState, interrupted: interruptedState, completed: completedState,
      failed: failure.terminalEventState },
    nativeBound: input.nativeBound,
    fixture: {
      transportReady: markers.transportReady === "one", nativeRequestObserved: markers.nativeRequestObserved === "one",
      releaseEntered: markers.releaseEntered === "one", capture: markers.capture, captureDetail: markers.captureDetail,
      startAcknowledged: count(input.workerLines, "REVIEWED_MULTIPART_START_ACKNOWLEDGED"),
      receiptObserving: count(input.workerLines, "REVIEWED_MULTIPART_RECEIPT_OBSERVING"),
      receiptVerified: count(input.workerLines, "REVIEWED_MULTIPART_RECEIPT_VERIFIED"),
      receiverAccepted: markers.receiverAccepted === "one",
    },
  }
}

async function captureActiveMultipartTerminalDiagnostic(input: {
  userId: string; sessionId: string; turnId: string; rootTaskId: string | null; jobId: string
  applicationTaskId: string; approvalId: string
  nativeBound: boolean; workerLines: readonly string[]; receiverLines: readonly string[]
}) {
  try {
    return await beforeDeadline(async () => {
      const turnRows = await testDb.agentTurn.findMany({ where: { id: input.turnId, userId: input.userId,
        sessionId: input.sessionId, executionMode: "canonical_task_graph" }, take: 2,
        select: { id: true, userId: true, sessionId: true, executionMode: true, rootTaskId: true, status: true,
          error: true, leaseOwnerId: true, leaseExpiresAt: true } })
      const turn = turnRows.length === 1 ? turnRows[0] : null
      const rootTaskId = input.rootTaskId && input.rootTaskId === turn?.rootTaskId ? input.rootTaskId : null
      const expectedSubmit = expectedSubmissionDispatchIds({ userId: input.userId, sessionId: input.sessionId, jobId: input.jobId,
        applicationTaskId: input.applicationTaskId, fillTurnId: input.turnId, workerTaskId: "", approvalId: input.approvalId,
        constraintHash: "" })
      const [rootRows, stepRows, stopRows, interruptedRows, completedRows, failedRows,
        approvalRows, approvalWaitRows, applicationTaskRows, submitOutboxRows, turnDispatchRows] = rootTaskId ? await Promise.all([
        testDb.subAgentTask.findMany({ where: { id: rootTaskId, rootTaskId, parentTaskId: null, sessionId: input.sessionId,
          turnId: input.turnId, role: "orchestrator", taskType: "root", turn: { is: { id: input.turnId,
            sessionId: input.sessionId, userId: input.userId } } }, take: 2,
          select: { id: true, rootTaskId: true, parentTaskId: true, sessionId: true, turnId: true, role: true, taskType: true,
            status: true, failureReason: true, leaseOwner: true, leaseExpiresAt: true } }),
        testDb.agentStep.findMany({ where: { sessionId: input.sessionId, turnId: input.turnId, taskId: rootTaskId },
          orderBy: [{ ordinal: "desc" }, { attempt: "desc" }], take: 2,
          select: { id: true, sessionId: true, turnId: true, taskId: true, ordinal: true, attempt: true, status: true, errorCode: true } }),
        testDb.agentEvent.findMany({ where: { sessionId: input.sessionId, turnId: input.turnId, type: "turn.interrupt.requested" },
          take: 2, select: { id: true, sessionId: true, turnId: true, itemId: true, taskId: true, sequence: true,
            type: true, actor: true, correlationId: true, causationId: true, idempotencyKey: true, payload: true } }),
        testDb.agentEvent.findMany({ where: { sessionId: input.sessionId, turnId: input.turnId, type: "turn.interrupted" },
          take: 2, select: { id: true, sessionId: true, turnId: true, itemId: true, taskId: true, sequence: true,
            type: true, actor: true, correlationId: true, causationId: true, idempotencyKey: true, payload: true } }),
        testDb.agentEvent.findMany({ where: { sessionId: input.sessionId, turnId: input.turnId, type: "turn.completed" },
          take: 2, select: { id: true, sessionId: true, turnId: true, itemId: true, taskId: true, sequence: true,
            type: true, actor: true, correlationId: true, idempotencyKey: true, payload: true } }),
        testDb.agentEvent.findMany({ where: { sessionId: input.sessionId, turnId: input.turnId, taskId: rootTaskId,
          type: "turn.failed", actor: "orchestrator", correlationId: input.turnId,
          idempotencyKey: { startsWith: `turn:${input.turnId}:event:turn-failed:` } }, orderBy: { sequence: "desc" }, take: 2,
          select: { id: true, sessionId: true, turnId: true, taskId: true, type: true, actor: true, correlationId: true,
            itemId: true, sequence: true, idempotencyKey: true, payload: true } }),
        testDb.agentApproval.findMany({ where: { id: input.approvalId, userId: input.userId, sessionId: input.sessionId,
          jobId: input.jobId, taskId: input.applicationTaskId, turnId: input.turnId, type: "submit_application" }, take: 2,
          select: { id: true, userId: true, sessionId: true, jobId: true, taskId: true, turnId: true, type: true,
            status: true, title: true, body: true, revision: true, scopeHash: true, expiresAt: true, decidedAt: true, consumedAt: true } }),
        testDb.agentItem.findMany({ where: { id: `agent-wait:approval:${input.approvalId}`, sessionId: input.sessionId,
          turnId: input.turnId, type: "approval_request" }, take: 2,
          select: { id: true, sessionId: true, turnId: true, stepId: true, taskId: true, type: true, status: true, revision: true,
            completedAt: true, content: true } }),
        testDb.applicationTask.findMany({ where: { id: input.applicationTaskId, userId: input.userId, sessionId: input.sessionId,
          jobId: input.jobId, fillTurnId: input.turnId }, take: 2,
          select: { id: true, userId: true, sessionId: true, jobId: true, fillTurnId: true, status: true, checkpoint: true, workerTaskId: true } }),
        testDb.agentOutbox.findMany({ where: { OR: [
          { id: expectedSubmit.outboxId }, { idempotencyKey: expectedSubmit.idempotencyKey },
          { aggregateId: input.sessionId, topic: "application.submit.dispatch",
            payload: { path: ["applicationTaskId"], equals: input.applicationTaskId } },
        ] }, take: 2,
          select: { id: true, topic: true, aggregateId: true, idempotencyKey: true, payload: true, publishedAt: true,
            attemptCount: true, lastError: true } }),
        testDb.agentOutbox.findMany({ where: { aggregateId: input.sessionId, topic: "agent.turn.dispatch",
          idempotencyKey: `turn-dispatch:${input.turnId}` }, take: 2,
          select: { id: true, topic: true, aggregateId: true, idempotencyKey: true, payload: true, publishedAt: true,
            attemptCount: true, lastError: true } }),
      ]) : [[], [], [], [], [], [], [], [], [], [], []]
      return activeMultipartTerminalProjection({ ...input, rootTaskId: rootTaskId ?? "", turnRows, rootRows, stepRows,
        stopRows, interruptedRows, completedRows, failedRows, approvalRows, approvalWaitRows, applicationTaskRows,
        submitOutboxRows, turnDispatchRows, now: new Date() })
    }, Date.now() + 2_500)
  } catch {
    return { snapshot: "unavailable", nativeBound: input.nativeBound,
      approvalLane: { approval: "unavailable", approvalDecided: false, approvalConsumed: false, wait: "unavailable",
        waitStatus: "unavailable", waitBoundToApprovedReceipt: false, applicationTask: "unavailable",
        applicationCheckpoint: "unavailable", applicationWorkerTaskMatches: false, submitOutbox: "unavailable",
        submitOutboxPublication: "unavailable", submitOutboxAttempts: "unavailable", submitOutboxErrorCode: "none",
        turnDispatch: "unavailable", turnDispatchPublication: "unavailable", turnDispatchAttempts: "unavailable",
        turnDispatchErrorCode: "none" },
      fixture: { transportReady: input.workerLines.includes("REVIEWED_MULTIPART_TRANSPORT_READY"),
        nativeRequestObserved: input.workerLines.includes("REVIEWED_MULTIPART_NATIVE_REQUEST_OBSERVED"),
        releaseEntered: input.workerLines.includes("REVIEWED_MULTIPART_RELEASE_ENTERED"),
        capture: exactMarkerState(input.workerLines, "REVIEWED_MULTIPART_CAPTURE ", ACTIVE_MULTIPART_CAPTURE_STATES),
        startAcknowledged: input.workerLines.includes("REVIEWED_MULTIPART_START_ACKNOWLEDGED"),
        receiptObserving: input.workerLines.includes("REVIEWED_MULTIPART_RECEIPT_OBSERVING"),
        receiptVerified: input.workerLines.includes("REVIEWED_MULTIPART_RECEIPT_VERIFIED"),
        receiverAccepted: input.receiverLines.includes("REVIEWED_MULTIPART_RECEIVER_ACCEPTED") } }
  }
}

describe("active multipart terminal diagnostic projection", () => {
  const identity = { userId: "private-user", sessionId: "private-session", turnId: "private-turn", rootTaskId: "private-root",
    jobId: "private-job", applicationTaskId: "private-application", approvalId: "private-approval" }
  const now = new Date("2026-01-01T00:00:00.000Z")
  const turn = { ...identity, id: identity.turnId, executionMode: "canonical_task_graph", status: "completed", error: null,
    leaseOwnerId: null, leaseExpiresAt: null }
  const root = { id: identity.rootTaskId, rootTaskId: identity.rootTaskId, parentTaskId: null, sessionId: identity.sessionId,
    turnId: identity.turnId, role: "orchestrator", taskType: "root", status: "completed", failureReason: null,
    leaseOwner: null, leaseExpiresAt: null }
  const step = { id: "private-step", sessionId: identity.sessionId, turnId: identity.turnId, taskId: identity.rootTaskId,
    ordinal: 1, attempt: 1, status: "completed", errorCode: null }
  const completion = { id: `turn:${identity.turnId}:event:turn-completed`, idempotencyKey: `turn:${identity.turnId}:event:turn-completed`,
    sessionId: identity.sessionId, turnId: identity.turnId, taskId: identity.rootTaskId, itemId: "private-item", sequence: BigInt(4),
    type: "turn.completed", actor: "orchestrator", correlationId: "private-step",
    payload: { turnId: identity.turnId, taskId: identity.rootTaskId, finalItemId: "private-item", final: "private final text" } }

  it("keeps exact Turn, Root, latest Step, receipts and fixture markers while dropping identities", () => {
    const projected = activeMultipartTerminalProjection({ ...identity, turnRows: [turn], rootRows: [root], stepRows: [step],
      stopRows: [], interruptedRows: [], completedRows: [completion], failedRows: [], approvalRows: [], approvalWaitRows: [],
      applicationTaskRows: [], submitOutboxRows: [], turnDispatchRows: [], nativeBound: true,
      workerLines: ["REVIEWED_MULTIPART_TRANSPORT_READY", "REVIEWED_MULTIPART_NATIVE_REQUEST_OBSERVED",
        "REVIEWED_MULTIPART_RELEASE_ENTERED", "REVIEWED_MULTIPART_CAPTURE bound", "REVIEWED_MULTIPART_START_ACKNOWLEDGED",
        "REVIEWED_MULTIPART_RECEIPT_OBSERVING", "REVIEWED_MULTIPART_RECEIPT_VERIFIED"],
      receiverLines: ["REVIEWED_MULTIPART_RECEIVER_ACCEPTED"], now })
    expect(projected).toMatchObject({
      turn: { state: "exact", status: "completed", errorCode: "none", lease: { ownerPresent: false, expiryPresent: false, unexpired: false } },
      root: { state: "exact", status: "completed", failureReasonCode: "none" },
      latestStep: { state: "exact", status: "completed", errorCode: "none" },
      receipts: { stopRequested: "missing", interrupted: "missing", completed: "exact", failed: "missing" },
      nativeBound: true,
      fixture: { transportReady: true, nativeRequestObserved: true, releaseEntered: true, capture: "bound",
        startAcknowledged: true, receiptObserving: true, receiptVerified: true, receiverAccepted: true },
    })
    const serialized = JSON.stringify(projected)
    for (const privateValue of Object.values(identity).concat(["private-step", "private-item", "private final text"])) {
      expect(serialized.includes(privateValue)).toBe(false)
    }
  })

  it("fails closed on duplicate or mismatched terminal rows", () => {
    const projected = activeMultipartTerminalProjection({ ...identity, turnRows: [turn], rootRows: [{ ...root, turnId: "foreign-turn" }],
      stepRows: [step], stopRows: [], interruptedRows: [], completedRows: [completion, completion], failedRows: [], approvalRows: [],
      approvalWaitRows: [], applicationTaskRows: [], submitOutboxRows: [], turnDispatchRows: [],
      nativeBound: false, workerLines: [], receiverLines: [], now })
    expect(projected.root.state).toBe("invalid")
    expect(projected.receipts.completed).toBe("ambiguous")
    expect(projected.latestStep.state).toBe("invalid")
  })

  it("projects the exact approval, Wait and outbox lane without exposing identities", async () => {
    const { createSubmitIntent } = await import("@/lib/apply-queue-client")
    const scope = { userId: identity.userId, sessionId: identity.sessionId, jobId: identity.jobId,
      applicationTaskId: identity.applicationTaskId, fillTurnId: identity.turnId, approvalId: identity.approvalId,
      constraintHash: "a".repeat(64) }
    const submit = createSubmitIntent({ userId: scope.userId, sessionId: scope.sessionId, jobId: scope.jobId,
      applicationTaskId: scope.applicationTaskId, fillTurnId: scope.fillTurnId, receiptId: scope.approvalId,
      constraintHash: scope.constraintHash, operation: "submit", applyUrl: "https://example.test/role", personaId: "fixture", resumePath: "" })
    const decidedAt = new Date("2026-01-01T00:01:00.000Z")
    const expiresAt = new Date("2026-01-01T01:00:00.000Z")
    const approval = { id: identity.approvalId, userId: identity.userId, sessionId: identity.sessionId, jobId: identity.jobId,
      taskId: identity.applicationTaskId, turnId: identity.turnId, type: "submit_application", status: "approved", title: "Review application",
      body: "Approve the reviewed application", revision: 1, scopeHash: scope.constraintHash, expiresAt, decidedAt, consumedAt: null }
    const wait = { id: `agent-wait:approval:${identity.approvalId}`, sessionId: identity.sessionId, turnId: identity.turnId,
      stepId: null, taskId: null, type: "approval_request", status: "completed", revision: 1, completedAt: decidedAt, content: {
        waitKind: "approval", approvalId: identity.approvalId, action: "submit_application", decision: "approved",
        toolCallId: `application-submit:${identity.applicationTaskId}`, title: approval.title, body: approval.body,
        impact: { externalSubmission: true, jobId: identity.jobId }, scopeHash: scope.constraintHash, receiptRevision: 1,
        expiresAt: expiresAt.toISOString(), responseAvailable: true, respondedAt: decidedAt.toISOString(),
      } }
    const application = { id: identity.applicationTaskId, userId: identity.userId, sessionId: identity.sessionId, jobId: identity.jobId,
      fillTurnId: identity.turnId, status: "filling", checkpoint: "submission_authorized", workerTaskId: submit.payload.workerTaskId }
    const dispatch = { id: "private-turn-dispatch", topic: "agent.turn.dispatch", aggregateId: identity.sessionId,
      idempotencyKey: `turn-dispatch:${identity.turnId}`, payload: { sessionId: identity.sessionId, turnId: identity.turnId,
        ownerId: `web:${identity.turnId}` },
      publishedAt: null, attemptCount: 0, lastError: null }
    const projected = activeMultipartTerminalProjection({ ...identity,
      turnRows: [{ ...turn, status: "waiting_for_approval" }], rootRows: [{ ...root, status: "waiting" }],
      stepRows: [{ ...step, status: "streaming" }], stopRows: [], interruptedRows: [], completedRows: [], failedRows: [],
      approvalRows: [approval], approvalWaitRows: [wait], applicationTaskRows: [application],
      submitOutboxRows: [{ ...submit, publishedAt: null, attemptCount: 0, lastError: null }],
      turnDispatchRows: [dispatch], nativeBound: false, workerLines: [], receiverLines: [], now })
    expect(projected).toMatchObject({
      turn: { status: "waiting_for_approval" }, root: { status: "waiting" }, latestStep: { status: "streaming" },
      approvalLane: { approval: "approved", approvalDecided: true, approvalConsumed: false, wait: "exact", waitStatus: "completed",
        waitBoundToApprovedReceipt: true, applicationTask: "filling", applicationCheckpoint: "submission_authorized",
        applicationWorkerTaskMatches: true, submitOutbox: "exact", submitOutboxPublication: "unpublished", submitOutboxAttempts: "zero",
        turnDispatch: "exact", turnDispatchPublication: "unpublished", turnDispatchAttempts: "zero" },
    })
    const serialized = JSON.stringify(projected)
    for (const privateValue of Object.values(identity).concat([scope.constraintHash, submit.id, submit.payload.workerTaskId])) {
      expect(serialized.includes(privateValue)).toBe(false)
    }
  })
})

function smallCount(value: unknown): string {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return "invalid"
  return value === 0 ? "zero" : value === 1 ? "one" : "multiple"
}

async function captureActiveMultipartApplyDiagnostic(input: {
  queue: InstanceType<typeof Queue>; worker: Child; receiver: Child; scope: MultipartWakeScope
  workerTaskId: string; approvalId: string
}) {
  try {
    return await beforeDeadline(async () => {
      const [wake, task, attempt, job, receiverStats] = await Promise.all([
        captureMultipartWakeDiagnostic(input.scope, undefined, input.worker),
        testDb.applicationTask.findFirst({ where: { id: input.scope.applicationTaskId, userId: input.scope.userId,
          jobId: input.scope.jobId, sessionId: input.scope.sessionId, fillTurnId: input.scope.fillTurnId },
          select: { status: true, checkpoint: true, workerTaskId: true } }),
        testDb.submissionAttempt.findUnique({ where: { receiptId: input.approvalId }, select: { state: true, responseRef: true } }),
        input.queue.getJob(input.workerTaskId),
        requestFixtureStats().catch(() => null),
      ])
      const jobState = job ? await job.getState().catch(() => "unavailable") : "missing"
      const taskStatus = multipartDiagnosticState(task?.status,
        ["waiting_for_authorization", "filling", "submission_uncertain", "submitted", "failed", "cancelled"])
      const taskCheckpoint = multipartDiagnosticState(task?.checkpoint,
        ["form_filled", "browser_active", "submission_request_started", "submission_uncertain", "submission_verified", "turn_stopped_before_submit"])
      return {
        child: { alive: !exited(input.worker), markers: activeMultipartMarkerProjection(input.worker.lines, input.receiver.lines) },
        wake: wake === MULTIPART_WAKE_UNAVAILABLE ? "unavailable" : {
          outbox: wake.wake.outbox, dispatch: wake.dispatch, turn: wake.turn.status, root: wake.root.status,
          modelStartedAfterWake: wake.root.modelStartedAfterWake,
        },
        queue: { state: multipartDiagnosticState(jobState,
          ["waiting", "active", "delayed", "completed", "failed", "paused", "waiting-children", "prioritized"]),
          attemptsMade: smallCount(job?.attemptsMade), attemptsStarted: smallCount(job?.attemptsStarted) },
        task: { status: taskStatus, checkpoint: taskCheckpoint, workerTaskMatches: task?.workerTaskId === input.workerTaskId },
        attempt: { state: multipartDiagnosticState(attempt?.state, ["reserved", "submitted", "failed"]),
          responseRefPresent: Boolean(attempt?.responseRef) },
        receiver: receiverStats ? {
          requestCount: smallCount(receiverStats.reviewedReceiverRequestCount),
          acceptedCount: smallCount(receiverStats.reviewedReceiverAcceptedCount),
          receiptCount: smallCount(receiverStats.reviewedReceiverReceiptCount),
        } : "unavailable",
      }
    }, Date.now() + 8_000)
  } catch {
    return { state: "unavailable" as const }
  }
}

type ReviewedFillLabel = "positive" | "multipart" | "pre-intent" | PreIntentRestartWitness | "post-intent" | "submit-recovery" | "parked-settled" | "active-recovery"

async function startReviewedSource(label: ReviewedFillLabel | "denied"): Promise<ReviewedScenario> {
  const restartCandidate = reviewedRestartCandidate(label)
  const candidate = restartCandidate ?? (label === "multipart" ? multipartCandidate
    : label === "pre-intent" ? preIntentCandidate : label === "post-intent" ? postIntentCandidate
      : label === "submit-recovery" ? submitRecoveryCandidate : label === "parked-settled" ? parkedSettledCandidate
        : label === "active-recovery" ? activeRecoveryCandidate : undefined)
  const { userId, id: resumeId } = await seedCandidate(candidate)
  if (!worker || exited(worker)) {
    if (label === "multipart") throw new Error("reviewed_multipart_original_worker_missing")
    if (label === "pre-intent") throw new Error("reviewed_pre_intent_worker_inactive")
    if (restartCandidate) throw new Error("reviewed_pre_intent_restart_worker_inactive")
    if (label === "post-intent") throw new Error("reviewed_post_intent_worker_inactive")
    if (label === "submit-recovery") throw new Error("workbench_submit_recovery_fill_worker_missing")
    if (label === "parked-settled") throw new Error("parked_settled_original_worker_missing")
    if (label === "active-recovery") throw new Error("active_reviewed_fill_worker_missing")
    worker = spawnFixture("worker")
    await waitLine(worker, "WORKER_READY", 90_000)
  }
  const scope = { userId, jobId: `full-loop-reviewed-job-${runId}-${label}`, sessionId: `full-loop-reviewed-session-${runId}-${label}` }
  reviewedScopes.push(scope)
  await testDb.job.create({ data: {
    id: scope.jobId, userId, company: "ApplyMate Synthetic Fixture Employer", role: "Software Engineer", location: "Dublin",
    url: label === "multipart" || label === "parked-settled" || label === "active-recovery"
      ? reviewedMultipartDestination : reviewedDestination,
    description: "Synthetic selected-job description for isolated reviewed form-fill testing.",
    keywords: "TypeScript", score: 92, workflowState: "ready_to_apply", status: "saved",
  } })
  await testDb.agentSession.create({ data: { id: scope.sessionId, userId, goal: "Review a synthetic job application", status: "running", source: "application_full_loop" } })
  const token = await signedBearer(userId)
  const { POST: message } = await import("@/app/api/agent/sessions/[id]/messages/route")
  const response = await message(apiRequest(`/api/agent/sessions/${scope.sessionId}/messages`, token, "POST", {
    clientMessageId: `reviewed-source-${runId}-${label}`, delivery: "follow_up",
    content: [{ type: "text", text: reviewedGoal }], selectedJobPreparation: { jobId: scope.jobId },
  }), { params: Promise.resolve({ id: scope.sessionId }) })
  expect(response.status).toBe(202)
  const sourceTurnId = jsonString(await jsonResponse(response), "turnId")
  if (!sourceTurnId) throw new Error("reviewed_source_turn_missing")
  const turn = await reviewedTurnTerminal(userId, scope.sessionId, sourceTurnId)
  if (turn.status !== "completed") throw new Error(`reviewed_source_turn_failed: ${diagnosticMachineErrorCode(turn.error) ?? "unknown"}`)
  expect(turn).toMatchObject({ source: "user", executionMode: "canonical_task_graph", input: { selectedJobPreparation: { jobId: scope.jobId } } })
  if (!turn.rootTaskId) throw new Error("reviewed_source_root_missing")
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
    if (turn?.status === "failed") throw new Error(`reviewed_application_review_failed: ${diagnosticMachineErrorCode(turn.error) ?? "unknown"}`)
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
  expect(siteState.reviewedSuccessSubmitCount).toBe(0)
  expect(siteState.blocked).toEqual([])
}

describeWithServices("ApplicationTask production full-loop PostgreSQL integration", () => {
  let parkedApplyQueueHandoff: ParkedApplyQueueHandoff = "not_run"
  let parkedScenarioStarted = false
  let parkedScenarioCompleted = false
  let multipartScenarioStarted = false
  let multipartScenarioCompleted = false
  let closedMultipartReceiverEvidence: ClosedMultipartReceiverEvidence | null = null
  let reviewedBrowserContained = false
  let gatePredecessorQueueDiagnostic: GatePredecessorQueueDiagnostic | null = null
  let multipartTurnQueueIdentityForDiagnostic: Readonly<{
    sessionId: string; turnId: string; ownerId: string; generation: number
  }> | null = null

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
    turnQueue = new Queue("agent-turns", { connection: { host: "127.0.0.1", port: 6379, db: 15 } })
    subagentQueue = new Queue("agent-subagents", { connection: { host: "127.0.0.1", port: 6379, db: 15 } })
    await testDb.$connect()
    dbConnected = true
    const foreignUser = await testDb.user.create({ data: {
      id: ids.foreignUser, email: `${ids.foreignUser}@example.test`, name: "Other Candidate", plan: "pro",
    } })
    createdUsers.push(foreignUser.id)
    await startReviewedBridge()
    site = spawnFixture("site")
    await waitLine(site, "FIXTURE_READY")
    siteReady = true
    worker = spawnFixture("worker")
    await waitLine(worker, "WORKER_READY", 90_000)
  }, 120_000)

  afterAll(async () => {
    let cleanupError: unknown
    try { await stopFixture(worker) } catch (error) { cleanupError = error }
    try {
      await stopFixture(site)
      if (site && site.exitCode !== 0) throw new Error("Fixture site did not exit cleanly")
    } catch (error) { cleanupError ??= error }
    try { await stopReviewedBridge() } catch (error) { cleanupError ??= error }
    try { await cleanRunArtifacts() } catch (error) { cleanupError ??= error }
    const queueCloseDeadline = Date.now() + 4_000
    try { await closeQueueWithinDeadline(applyQueue, queueCloseDeadline) } catch (error) { cleanupError ??= error }
    try { await closeQueueWithinDeadline(turnQueue, queueCloseDeadline) } catch (error) { cleanupError ??= error }
    try { await closeQueueWithinDeadline(subagentQueue, queueCloseDeadline) } catch (error) { cleanupError ??= error }
    try { await testDb.$disconnect(); dbConnected = false } catch (error) { cleanupError ??= error }
    if (priorApplicationFillTaskGraph === undefined) delete process.env.ENABLE_APPLICATION_FILL_TASKGRAPH
    else process.env.ENABLE_APPLICATION_FILL_TASKGRAPH = priorApplicationFillTaskGraph
    if (priorWorkerSecret === undefined) delete process.env.AGENT_WORKER_SECRET
    else process.env.AGENT_WORKER_SECRET = priorWorkerSecret
    if (cleanupError) throw cleanupError
  }, 60_000)

  async function prepareIsolatedGateReceiver() {
    const children = [...new Set([worker, activeRecoveryWorker].filter((child): child is Child => child !== undefined))]
    for (const child of children) {
      await stopFixture(child, { requireGraceful: true })
      if (child.exitCode !== 0 || child.signalCode !== null) throw new Error("gate_predecessor_worker_join_unconfirmed")
    }
    worker = undefined
    activeRecoveryWorker = undefined

    const queues = [applyQueue, turnQueue, subagentQueue]
    if (queues.some(queue => !queue)) throw new Error("gate_predecessor_queues_unavailable")
    const pendingCounts = await Promise.all(queues.map(queue => queue!.getJobs(GATE_PENDING_QUEUE_STATES, 0, -1).then(jobs => jobs.length)))
    if (pendingCounts.some(count => count !== 0)) {
      const readbacks = await Promise.all(queues.map((queue, index) => gateQueueReadback(queue!, pendingCounts[index]!)))
      gatePredecessorQueueDiagnostic = {
        phase: "runnable_queue_contents", apply: readbacks[0]!, turn: readbacks[1]!, subagent: readbacks[2]!,
        multipartTurnJob: await gateTurnJobIdentityReadback(turnQueue!, multipartTurnQueueIdentityForDiagnostic),
      }
      // The first queue read remains authoritative for this guard, even if its bounded readback changed or failed.
      throw new Error("gate_predecessor_queue_not_idle")
    }

    const stats = await requestFixtureStats()
    const plan = classifyGateReceiverPlan({ parkedStarted: parkedScenarioStarted, parkedCompleted: parkedScenarioCompleted,
      multipartStarted: multipartScenarioStarted, multipartCompleted: multipartScenarioCompleted,
      contained: reviewedBrowserContained, priorClosedEvidence: closedMultipartReceiverEvidence !== null }, stats)
    if (plan === "unsafe") throw new Error("gate_receiver_transition_unproven")
    if (plan === "standalone_fresh") return

    const evidence = projectSealedMultipartReceiverEvidence(stats)
    const previousSite = site
    if (!evidence || !previousSite || !siteReady || exited(previousSite)) throw new Error("gate_sealed_receiver_readback_unconfirmed")
    siteReady = false
    await stopFixture(previousSite, { requireGraceful: true })
    if (previousSite.exitCode !== 0 || previousSite.signalCode !== null) throw new Error("gate_sealed_receiver_join_unconfirmed")
    closedMultipartReceiverEvidence = { ...evidence, processExit: "graceful" }
    site = undefined

    const replacement = spawnFixture("site")
    site = replacement
    await waitLine(replacement, "FIXTURE_READY", 30_000)
    if (exited(replacement)) throw new Error("gate_receiver_replacement_exited")
    siteReady = true
    reviewedBrowserContained = false
    if (!isFreshGateReceiver(await requestFixtureStats())) throw new Error("gate_receiver_replacement_not_empty")
  }

  // The real Apply queue is shared by this disposable fixture; prove its parked lane before prior scenarios enqueue work.
  it("holds, submits and atomically settles one original parked Workbench Fill", runParkedSettledOriginalScenario, 300_000)
  // This queue-sensitive control runs before the other scenarios can enqueue unrelated apply work.
  it("requires the actual native multipart attachment before one protected submission and receipt",
    runNativeMultipartAttachmentScenario, 300_000)

  it("runs Gate → authenticated form answer → scoped submit approval → durable BullMQ/Worker with uncertain-submit no-replay", async () => {
    onTestFailed(async () => {
      let snapshot: unknown
      try {
        if (gatePredecessorQueueDiagnostic) {
          snapshot = { gatePredecessorQueueDiagnostic }
        } else if (dbConnected) {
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
            submissionRouteStages: submissionRouteStageDiagnostics(worker),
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
    await prepareIsolatedGateReceiver()
    worker = spawnFixture("worker")
    await waitLine(worker, "WORKER_READY", 90_000)
    const [{ db }, { runGate }, { AgentCommandService }, { formAnswerKeyForSelector }] = await Promise.all([
      import("@/lib/db"), import("@/lib/agent/stages/gate"),
      import("@/lib/agent/control-plane/commands/agent-command-service"),
      import("../../../../../../worker/src/form-answer-key"),
    ])
    expect(db).toBeDefined()
    const resume = await seedCandidate()
    const job = await testDb.job.create({ data: {
      id: ids.job, userId: ids.user, company: "ApplyMate Synthetic Fixture Employer", role: "Software Engineer", location: "Dublin",
      url: "https://boards.greenhouse.io/example/jobs/1", description: "Synthetic role description for isolated form-fill testing.", keywords: "TypeScript", score: 92,
      workflowState: "ready_to_apply", status: "saved",
    } })
    await testDb.agentSession.create({ data: { id: ids.session, userId: ids.user, goal: "Create and safely complete a synthetic job application", status: "running", source: "application_full_loop" } })
    await testDb.agentTurn.create({ data: {
      id: ids.gateTurn, userId: ids.user, sessionId: ids.session, source: "user", status: "waiting_for_approval",
      input: { goal: "Review synthetic application materials" }, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {},
    } })
    await testDb.agentExecution.create({ data: {
      id: ids.execution, userId: ids.user, sessionId: ids.session, status: "running", checkpoint: "gate", attemptCount: 1,
    } })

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
    const gateResult = await runGate([gatePackage], gateContext)
    expect(gateResult).toBeTruthy()
    const gateTask = await testDb.applicationTask.findUnique({ where: { userId_jobId: { userId: ids.user, jobId: ids.job } } })
    expect(gateTask).toMatchObject({ userId: ids.user, jobId: ids.job, sessionId: ids.session, status: "waiting_for_user", checkpoint: "materials_ready" })
    gateTaskId = gateTask!.id
    expect(await testDb.applicationTaskEvent.count({ where: { taskId: gateTaskId, type: "materials_ready" } })).toBe(1)
    expect(await testDb.agentApproval.count({ where: { userId: ids.user, sessionId: ids.session, type: "review_application", status: "pending" } })).toBe(1)

    // runGate owns ApplicationTask creation. The synthetic Gate Turn is then explicitly closed before the
    // production command starts the TaskGraph fill; this does not exercise the initial Gate approval route.
    await testDb.agentTurn.update({ where: { id: ids.gateTurn }, data: { status: "completed", completedAt: new Date() } })
    await testDb.agentExecution.update({ where: { id: ids.execution }, data: { status: "completed", completedAt: new Date() } })
    const fillCommand = await new AgentCommandService(db).startApplicationFillForReview({
      sessionId: ids.session, userId: ids.user, applicationTaskId: gateTaskId,
      clientMessageId: `full-loop-fill-${runId}`,
    })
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
    const beforeContainment = await requestFixtureStats()
    expect(beforeContainment.submitCount).toBe(1)
    expect(beforeContainment).toMatchObject({ reviewedBrowserWritesSealed: false, deniedBrowserWriteCount: 0,
      reviewedSubmitCount: 0, reviewedSuccessSubmitCount: 0, reviewedReceiverRequestCount: 0,
      reviewedReceiverAcceptedCount: 0, reviewedReceiverReceiptCount: 0, blocked: [] })
    await witnessBrowserContainment()
    expect(isGateSubmissionReceiverSealed(await requestFixtureStats())).toBe(true)
  }, 300_000)

  async function witnessReviewedFill(label: ReviewedFillLabel,
    cleanup?: (callback: () => Promise<void>) => void,
  ) {
    const bridgeOffset = reviewedBridgeAttempts.length
    const scenario = await startReviewedSource(label)
    const proof = await readReviewedSourceProof(scenario)
    const { userId, resumeId, sessionId, jobId, sourceTurnId } = scenario
    const { approvalId, waitItemId, reviewTurnId, applicationTaskId, approve } = await issueReviewedWait(scenario, label)
    const before = await requestFixtureStats()
    if (!turnQueue) throw new Error("reviewed_turn_queue_unavailable")
    const reviewedWorker = worker, reviewedStdin = reviewedWorker?.stdin
    if (!reviewedWorker || !reviewedStdin) throw new Error("reviewed_worker_command_unavailable")
    if (label === "multipart") {
      const originalScope = JSON.stringify({ userId, sessionId, approvalId, sourceTurnId })
      reviewedStdin.write(`arm-reviewed-multipart-original-plan ${originalScope}\n`)
      await waitLine(reviewedWorker, "REVIEWED_MULTIPART_ORIGINAL_PLAN_ARMED")
    }
    cleanup?.(async () => {
      if (exited(reviewedWorker)) return
      reviewedStdin.write("stop-reviewed-wakeups\n")
      await waitLine(reviewedWorker, "REVIEWED_WAKEUP_CONSUMER_CLOSED")
    })
    reviewedStdin.write("start-reviewed-wakeups\n")
    await waitLine(reviewedWorker, "REVIEWED_WAKEUP_CONSUMER_READY")
    // Let the real publisher run while only the successor Turn dequeue is paused.
    // The accepted decision and its wakeup/outbox are still written by the broker.
    await turnQueue.pause()
    const handoff = await (async () => {
      try {
        const decision = await approve(label)
        expect(decision.status).toBe(202)
        expect(await jsonResponse(decision)).toMatchObject({ waitId: approvalId, turnId: reviewTurnId, status: "approved", disposition: "resolved" })
        const outboxes = await testDb.agentOutbox.findMany({ where: { topic: "agent.reviewed-fill.dispatch", aggregateId: sessionId } })
        expect(outboxes).toHaveLength(1)
        const outbox = outboxes[0]!
        expect(outbox).toMatchObject({ idempotencyKey: `agent-reviewed-fill:${approvalId}`, publishedAt: null, attemptCount: 0 })
        expect(outbox.payload).toEqual({ schemaVersion: "agent-harness.v2.reviewed-fill-handoff.v1", approvalId, userId,
          sessionId, applicationTaskId, predecessorTurnId: reviewTurnId })
        await pollReviewed("reviewed_fill_deferred_delivery_missing", async () => reviewedBridgeAttempts.some(
          attempt => attempt.outboxId === outbox.id && attempt.status === "deferred" && !attempt.lost) ? true : null, 30_000)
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

    const review = await reviewedTurnTerminal(userId, sessionId, reviewTurnId).catch(async (error: unknown) => {
      if (!(error instanceof Error) || error.message !== "reviewed_turn_terminal_timeout") throw error
      const checkpoint = await reviewedWakeupCheckpoint(userId, sessionId, reviewTurnId, waitItemId)
        .catch(() => ({ snapshotAvailable: false }))
      throw new Error(`reviewed_turn_terminal_timeout; safe checkpoint=${JSON.stringify(checkpoint)}`)
    })
    expect(review).toMatchObject({ status: "completed", executionMode: "canonical_task_graph", leaseOwnerId: null, leaseExpiresAt: null })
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

    const published = await pollReviewed("reviewed_fill_lost_ack_recovery_timeout", async () => {
      const current = await testDb.agentOutbox.findUniqueOrThrow({ where: { id: handoff.id }, select: { publishedAt: true, attemptCount: true } })
      return current.publishedAt ? current : null
    }, 30_000)
    expect(published.attemptCount).toBe(1)
    const attempts = reviewedBridgeAttempts.slice(bridgeOffset)
    expect(attempts.every(attempt => attempt.outboxId === handoff.id)).toBe(true)
    expect(attempts.filter(attempt => attempt.status !== "deferred").map(({ status, lost }) => ({ status, lost })))
      .toEqual(label === "positive" ? [{ status: "queued", lost: true }, { status: "duplicate", lost: false }] : [{ status: "queued", lost: false }])

    const fill = await pollReviewed("reviewed_fill_form_filled_timeout", async () => {
      const task = await testDb.applicationTask.findUniqueOrThrow({ where: { id: applicationTaskId } })
      if (task.status === "failed") throw new Error(`reviewed_fill_failed: ${diagnosticMachineErrorCode(task.error) ?? "unknown"}`)
      return task.status === "waiting_for_authorization" && task.checkpoint === "form_filled" ? task : null
    }, 150_000)
    const fillTurnId = fill.fillTurnId
    if (!fillTurnId) throw new Error("reviewed_fill_turn_missing")
    expect(fill).toMatchObject({ userId, resumeId, fillTurnUserId: userId, sessionId, fillTurnSessionId: sessionId, jobId })
    const turns = await testDb.agentTurn.findMany({ where: { userId, sessionId }, select: { id: true, input: true, executionMode: true } })
    expect(turns.map(turn => turn.id).sort()).toEqual([fillTurnId, reviewTurnId, sourceTurnId].sort())
    expect(turns.find(turn => turn.id === fillTurnId)).toMatchObject({ executionMode: "canonical_task_graph", input: {
      clientMessageId: handoff.idempotencyKey, reviewedApplicationMaterialSource: { schemaVersion: REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA, sourceTurnId },
    } })
    expect(await testDb.agentOutbox.count({ where: { aggregateId: sessionId, topic: "agent.turn.dispatch", idempotencyKey: `turn-dispatch:${fillTurnId}` } })).toBe(1)
    expect(await testDb.agentInput.count({ where: { userId, sessionId, clientMessageId: handoff.idempotencyKey, targetTurnId: fillTurnId } })).toBe(1)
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
    const manifest = await testDb.agentArtifact.findUniqueOrThrow({ where: { id: `application:${applicationTaskId}` } })
    expect(manifest).toMatchObject({ userId, jobId, artifactType: "application", lifecycle: "base" })
    expect(isApplicationSubmissionManifest(manifest.content)).toBe(true)
    const approvals = await testDb.agentApproval.findMany({ where: { userId, sessionId, type: "submit_application" } })
    expect(approvals).toHaveLength(1)
    const submit = approvals[0]!
    const receiptPayload = { applicationTaskId, jobId, resumeId: fill.resumeId, coverLetterId: fill.coverLetterId }
    expect(submit).toMatchObject({ status: "pending", consumedAt: null, decidedAt: null, jobId, taskId: applicationTaskId, turnId: fillTurnId })
    expect(canonicalJson(submit.payload) === canonicalJson(receiptPayload)).toBe(true)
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
    const after = await pollReviewed("reviewed_letter_exact_browser_readback_missing", async () => {
      const stats = await requestFixtureStats()
      return stats.reviewedMaterialExactCount > before.reviewedMaterialExactCount ? stats : null
    }, 20_000)
    expect(after.reviewedGetCount).toBeGreaterThan(before.reviewedGetCount)
    await assertNoReviewedSubmit(sessionId, applicationTaskId)
    return { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId: submit.id, artifactHash: manifest.hash,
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
      testDb.agentOutbox.count({ where: { aggregateId: sessionId, topic: { in: ["application.submit.dispatch", "application.submit.enqueue-handoff.v1"] } } }),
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
    expect(session.status).toBe("waiting_for_user")
    expect(task.status === "waiting_for_authorization" && task.checkpoint === "form_filled" && task.workerTaskId === null
      && task.question === null, "owned application remains paused at form_filled").toBe(true)
    expect({ outboxCount, queuedEventCount, attemptCount, scopedJobs: jobs.filter(job => jsonString(job.data, "applicationTaskId") === applicationTaskId).length })
      .toEqual({ outboxCount: 0, queuedEventCount: 0, attemptCount: 0, scopedJobs: 0 })
    expect({
      submitCount: stats.submitCount, reviewedSubmitCount: stats.reviewedSubmitCount,
      reviewedSuccessSubmitCount: stats.reviewedSuccessSubmitCount,
      receiverRequests: stats.reviewedReceiverRequestCount,
      receiverAccepted: stats.reviewedReceiverAcceptedCount, receiverReceipts: stats.reviewedReceiverReceiptCount,
      deniedBrowserWrites: stats.deniedBrowserWriteCount,
      reviewedGets: stats.reviewedGetCount, reviewedMaterialReads: stats.reviewedMaterialExactCount, blockedRequests: stats.blocked.length,
    }).toEqual({
      submitCount: browserBefore.submitCount, reviewedSubmitCount: browserBefore.reviewedSubmitCount,
      reviewedSuccessSubmitCount: browserBefore.reviewedSuccessSubmitCount,
      receiverRequests: browserBefore.reviewedReceiverRequestCount,
      receiverAccepted: browserBefore.reviewedReceiverAcceptedCount, receiverReceipts: browserBefore.reviewedReceiverReceiptCount,
      deniedBrowserWrites: browserBefore.deniedBrowserWriteCount,
      reviewedGets: browserBefore.reviewedGetCount, reviewedMaterialReads: browserBefore.reviewedMaterialExactCount, blockedRequests: browserBefore.blocked.length,
    })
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

  type ReviewedRecoveredFillClaim = Readonly<{
    dispatchId: string; ownerId: string; generation: number; leaseVersion: number; terminalRevision: number
  }>

  async function assertReviewedApprovedFillTerminal(fill: ReviewedFillWitness, rootTaskId: string, pendingLeaseVersion: number,
    before: Awaited<ReturnType<typeof readReviewedFillHistory>>, order: "pre_intent" | "post_intent" = "pre_intent",
    recovered?: ReviewedRecoveredFillClaim,
  ) {
    const { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId, artifactHash } = fill
    const scope = { sessionId, turnId: fillTurnId }, waitItemId = "agent-wait:approval:" + approvalId
    const turn = await reviewedTurnTerminal(userId, sessionId, fillTurnId).catch(async (error: unknown) => {
      if (!(error instanceof Error) || error.message !== "reviewed_turn_terminal_timeout") throw error
      const checkpoint = await reviewedWakeupCheckpoint(userId, sessionId, fillTurnId, waitItemId)
        .catch(() => ({ snapshotAvailable: false }))
      throw new Error("reviewed_" + order + "_terminal_timeout; safe checkpoint=" + JSON.stringify(checkpoint))
    })
    expect(turn.status === "completed", "original Fill terminal status").toBe(true)
    expect(turn.rootTaskId === rootTaskId, "original Fill Root").toBe(true)
    if (order === "pre_intent") expect(turn.leaseVersion).toBe(recovered?.leaseVersion ?? pendingLeaseVersion + 1)
    else expect(turn.leaseVersion).toBeGreaterThan(pendingLeaseVersion)
    if (recovered) expect(turn.revision).toBe(recovered.terminalRevision)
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
    catch { throw new Error("reviewed_" + order + "_final_receipt_invalid") }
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
    if (order === "pre_intent") {
      const dispatch = await testDb.agentOutbox.findFirstOrThrow({ where: { aggregateId: sessionId, topic: "agent.turn.dispatch",
        idempotencyKey: "turn-dispatch:" + fillTurnId }, select: { id: true, payload: true, publishedAt: true, lastError: true, attemptCount: true } })
      expect(dispatch.publishedAt).toBeInstanceOf(Date)
      expect(dispatch.lastError).toBeNull()
      expect(isDeepStrictEqual(dispatch.payload, { sessionId, turnId: fillTurnId, ownerId: recovered?.ownerId ?? "wakeup:" + wake!.id }),
        "terminal Turn uses its exact published dispatch").toBe(true)
      if (recovered) {
        expect(dispatch.id === recovered.dispatchId && dispatch.attemptCount === recovered.generation + 1,
          "recovered claim uses the originally published dispatch row").toBe(true)
      }
    }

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
  }

  async function readReviewedTerminalOnlyReceipt(fill: ReviewedFillWitness) {
    const identity = applicationFillTerminalOnlyReceiptIdentity({ sessionId: fill.sessionId, fillTurnId: fill.fillTurnId })
    const rows = await testDb.agentOutbox.findMany({ where: { ...identity }, take: 2, select: {
      id: true, topic: true, aggregateId: true, idempotencyKey: true, payload: true,
      attemptCount: true, publishedAt: true, lastError: true,
    } })
    if (rows.length > 1) throw new Error("reviewed_terminal_only_receipt_ambiguous")
    const row = rows[0]
    if (!row) return null
    const receipt = parseApplicationFillTerminalOnlyReceiptRow({ id: row.id, topic: row.topic, aggregateId: row.aggregateId,
      idempotencyKey: row.idempotencyKey, payload: row.payload })
    if (!receipt) throw new Error("reviewed_terminal_only_receipt_invalid")
    return { row, receipt }
  }


  async function clearReviewedPreIntentWork(
    queue: InstanceType<typeof Queue>, scope: (typeof reviewedScopes)[number], fill: ReviewedFillWitness | undefined,
  ): Promise<void> {
    const turns = turnQueue, subagents = subagentQueue
    if (!turns || !subagents) throw new Error("reviewed_pre_intent_queue_unavailable")
    const { userId, jobId, sessionId } = scope
    const [session, task, turnRows, childRows, outboxes, attempts] = await Promise.all([
      testDb.agentSession.findUnique({ where: { id: sessionId }, select: { userId: true, source: true } }),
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
    let preIntentWorker: Child | undefined
    let submissionBaseline: FixtureStats | undefined
    let release = () => {}
    let restoreSpy = () => {}
    let witnessFailed = false
    const submitGate = new Promise<void>(resolve => { release = resolve })
    try {
      submissionBaseline = await requestFixtureStats()
      const reviewedWorker = spawnFixture("reviewed-terminal-only-pre-intent-worker")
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
      const wakeScope = { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId, rootTaskId, fillerTaskId,
        fillerAttemptCount, priorLeaseVersion: pending.leaseVersion }
      const commands = reviewedWorker.stdin
      if (!commands) throw new Error("reviewed_pre_intent_worker_command_unavailable")
      commands.write(`arm-reviewed-pre-intent-wake ${JSON.stringify({ ...wakeScope, userId: postIntentCandidate.userId })}\n`)
      await waitLine(reviewedWorker, "REVIEWED_PRE_INTENT_WAKE_REJECTED")
      commands.write(`arm-reviewed-pre-intent-wake ${JSON.stringify(wakeScope)}\n`)
      await waitLine(reviewedWorker, "REVIEWED_PRE_INTENT_WAKE_ARMED")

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
      }), { params: Promise.resolve({ id: sessionId }) }).then(response => response.status, () => "route_error" as const).then(status => {
        approvalStatus = status
        return status
      })

      await pollReviewed("reviewed_pre_intent_submit_entry_timeout", async () => {
        if (approvalStatus !== undefined) throw new Error("reviewed_pre_intent_submit_entry_not_reached: " + approvalStatus)
        return parkedCalls > 0 ? true : null
      }, 30_000)
      await assertReviewedPreIntent(fill, browserBefore)
      await assertReviewedApprovedFillTerminal(fill, rootTaskId, pending.leaseVersion, before)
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
        if (scope) await clearReviewedPreIntentWork(queue, scope, fill)
        cleanupStage = "submission_requests"
        const stats = await requestFixtureStats()
        if (!submissionBaseline || stats.submitCount !== submissionBaseline.submitCount || stats.reviewedSubmitCount !== submissionBaseline.reviewedSubmitCount
          || stats.reviewedSuccessSubmitCount !== submissionBaseline.reviewedSuccessSubmitCount
          || stats.reviewedReceiverRequestCount !== submissionBaseline.reviewedReceiverRequestCount
          || stats.reviewedReceiverAcceptedCount !== submissionBaseline.reviewedReceiverAcceptedCount
          || stats.reviewedReceiverReceiptCount !== submissionBaseline.reviewedReceiverReceiptCount
          || stats.deniedBrowserWriteCount !== submissionBaseline.deniedBrowserWriteCount
          || stats.blocked.length !== submissionBaseline.blocked.length) throw new Error("reviewed_pre_intent_submit_request_unverified")
        if (status !== undefined && status !== 200) {
          cleanupStage = "approval_release"
          throw new Error("reviewed_pre_intent_submit_release_unconfirmed")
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

  it.each([
    { name: "reconstructs the exact completion-only Fill after a real Worker restart", witness: "pre-intent-restart", crashAfterClaim: false },
    { name: "completes the original Fill after a committed claim and abrupt Worker loss", witness: "pre-intent-claim-crash", crashAfterClaim: true },
  ] as const)("$name", async ({ witness, crashAfterClaim }) => {
    const queue = applyQueue, turns = turnQueue
    if (!queue || !turns) throw new Error("reviewed_terminal_only_restart_queue_unavailable")
    await stopFixture(worker)
    const wasApplyPaused = await queue.isPaused()
    const wasTurnPaused = await turns.isPaused()

    const firstScope = reviewedScopes.length
    let fill: ReviewedFillWitness | undefined
    let approvalRequest: Promise<number | "route_error"> | undefined
    let firstWorker: Child | undefined
    let restartedWorker: Child | undefined
    let submissionBaseline: FixtureStats | undefined
    let fillBaseline: FixtureStats | undefined
    let release = () => {}
    let restoreSpy = () => {}
    let witnessFailed = false
    let allowAuthorizedHandoff = false
    let syntheticAbortReached = false
    let submitGateReleased = false
    let parkedCalls = 0
    const submitGate = new Promise<void>(resolve => { release = resolve })
    try {
      await queue.pause()
      if (wasTurnPaused) throw new Error("reviewed_terminal_only_restart_turn_queue_initially_paused")
      submissionBaseline = await requestFixtureStats()
      const originalWorker = spawnFixture("reviewed-terminal-only-pre-intent-worker", witness)
      const originalProcessId = originalWorker.pid
      firstWorker = worker = originalWorker
      await waitLine(originalWorker, "WORKER_READY", 90_000)
      fill = await witnessReviewedFill(witness)
      const { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId, fillerTaskId, fillerAttemptCount } = fill
      const waitItemId = "agent-wait:approval:" + approvalId
      const pending = await pollReviewed("reviewed_terminal_only_restart_wait_missing", () => testDb.agentTurn.findFirst({
        where: { id: fillTurnId, userId, sessionId, status: "waiting_for_approval", leaseOwnerId: null, leaseExpiresAt: null,
          finalResponse: null }, select: { rootTaskId: true, leaseVersion: true },
      }), 30_000)
      const { rootTaskId } = pending
      if (!rootTaskId) throw new Error("reviewed_terminal_only_restart_root_missing")
      const before = await pollReviewed("reviewed_terminal_only_restart_filler_missing", async () => {
        const history = await readReviewedFillHistory({ sessionId, turnId: fillTurnId })
        const filler = history.fillers[0]
        if (history.fillers.length !== 1 || !filler || filler.id !== fillerTaskId || filler.rootTaskId !== rootTaskId
          || filler.parentTaskId !== rootTaskId || filler.taskType !== "application_fill_for_review") {
          throw new Error("reviewed_terminal_only_restart_filler_unbound")
        }
        return filler.status === "completed" && filler.completedAt && filler.leaseOwner === null && filler.leaseExpiresAt === null
          && filler.interruptRequestedAt === null && filler.attemptCount === fillerAttemptCount
          && jsonRecord(filler.result)?.status === "filled_for_user_review" && history.steps.length > 0 ? history : null
      }, 30_000)
      const browserBefore = fillBaseline = await requestFixtureStats()
      const terminalIdentity = applicationFillTerminalOnlyReceiptIdentity({ sessionId, fillTurnId })
      expect(await testDb.agentOutbox.count({ where: terminalIdentity })).toBe(0)
      await turns.pause()
      if (!await turns.isPaused() || !await queue.isPaused()) throw new Error("reviewed_terminal_only_restart_queues_not_held")

      const wakeScope = { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId, rootTaskId, fillerTaskId,
        fillerAttemptCount, priorLeaseVersion: pending.leaseVersion }
      const commands = firstWorker.stdin
      if (!commands) throw new Error("reviewed_terminal_only_restart_worker_command_unavailable")
      commands.write(`arm-reviewed-pre-intent-wake ${JSON.stringify(wakeScope)}\n`)
      await waitLine(firstWorker, "REVIEWED_PRE_INTENT_WAKE_ARMED")
      commands.write("start-reviewed-wakeups\n")
      await waitLine(firstWorker, "REVIEWED_WAKEUP_CONSUMER_READY")

      const [autoApply, { GET }, { POST }] = await Promise.all([
        import("@/lib/auto-apply"),
        import("@/app/api/agent/sessions/[id]/approvals/[approvalId]/route"),
        import("@/app/api/agent/sessions/[id]/actions/route"),
      ])
      const token = await signedBearer(userId), prefix = "/api/agent/sessions/" + sessionId
      const nonceResponse = await GET(apiRequest(prefix + "/approvals/" + approvalId, token, "GET"), {
        params: Promise.resolve({ id: sessionId, approvalId }),
      })
      if (nonceResponse.status !== 200) throw new Error("reviewed_terminal_only_restart_nonce_unavailable")
      const nonce = jsonString(await jsonResponse(nonceResponse), "receiptNonce")
      if (!nonce) throw new Error("reviewed_terminal_only_restart_nonce_invalid")

      const queueApplication = autoApply.queueAutonomousApplication
      const spy = vi.spyOn(autoApply, "queueAutonomousApplication").mockImplementation(async input => {
        if (input.applicationTaskId === applicationTaskId && input.userId === userId && input.sessionId === sessionId
          && input.jobId === jobId && input.approvalId === approvalId && !input.replayOnly) {
          parkedCalls += 1
          await submitGate
          if (!allowAuthorizedHandoff) {
            syntheticAbortReached = true
            throw new Error("reviewed_terminal_only_restart_fixture_abort")
          }
          if (!exited(originalWorker)) throw new Error("reviewed_terminal_only_restart_first_worker_active")
        }
        return queueApplication(input)
      })
      restoreSpy = () => { spy.mockRestore() }
      let approvalStatus: number | "route_error" | undefined
      approvalRequest = POST(apiRequest(prefix + "/actions", token, "POST", {
        type: "approval_response", approvalId, decision: "approved", receiptNonce: nonce,
      }), { params: Promise.resolve({ id: sessionId }) }).then(response => response.status, () => "route_error" as const)
        .then(status => { approvalStatus = status; return status })

      await pollReviewed("reviewed_terminal_only_restart_real_handoff_not_held", async () => {
        if (approvalStatus !== undefined) throw new Error("reviewed_terminal_only_restart_handoff_returned_early")
        return parkedCalls === 1 ? true : null
      }, 30_000)
      const markerBefore = await pollReviewed("reviewed_terminal_only_restart_receipt_missing", async () => {
        const current = await readReviewedTerminalOnlyReceipt(fill!)
        if (!current) return null
        if (current.row.publishedAt !== null || current.row.attemptCount !== 0 || current.row.lastError !== null) {
          throw new Error("reviewed_terminal_only_restart_receipt_not_pending")
        }
        return current
      }, 30_000)
      const checkpointBefore = await pollReviewed("reviewed_terminal_only_restart_dispatch_not_parked", async () => {
        const current = await reviewedWakeupCheckpoint(userId, sessionId, fillTurnId, waitItemId)
        return current.turn?.status === "queued" && current.turn.leaseVersion === pending.leaseVersion && !current.turn.leased
          && current.wakeup?.eventCount === 1 && current.wakeup.outbox?.published && current.wakeup.outbox.lastError === null
          && current.dispatch?.published && current.dispatch.lastError === null && current.queue.paused
          && current.queue.exactJob && (current.queue.state === "waiting" || current.queue.state === "paused")
          && current.queue.attemptsStarted === 0 && current.queue.attemptsMade === 0 ? current : null
      }, 30_000)
      const [approval, decisions, wakeEvents, dispatches] = await Promise.all([
        testDb.agentApproval.findFirstOrThrow({ where: { id: approvalId, userId, sessionId, jobId, taskId: applicationTaskId,
          turnId: fillTurnId, type: "submit_application" }, select: { status: true, consumedAt: true, scopeHash: true, toolCallId: true } }),
        testDb.agentEvent.findMany({ where: { sessionId, turnId: fillTurnId, itemId: waitItemId, taskId: applicationTaskId,
          type: "approval.resolved", actor: "user" }, take: 2, select: { id: true, sequence: true, causationId: true, payload: true } }),
        testDb.agentEvent.findMany({ where: { sessionId, turnId: fillTurnId, itemId: waitItemId,
          type: "turn.wakeup", actor: "user" }, take: 2, select: { id: true, sequence: true, causationId: true, payload: true } }),
        testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: "agent.turn.dispatch",
          idempotencyKey: `turn-dispatch:${fillTurnId}` }, take: 2,
          select: { id: true, idempotencyKey: true, payload: true, attemptCount: true, publishedAt: true, lastError: true } }),
      ])
      const decision = decisions[0], wake = wakeEvents[0], dispatch = dispatches[0]
      const wakeOutboxes = wake ? await testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: "agent.turn.wakeup",
        idempotencyKey: `agent-event:${wake.id}` }, take: 2,
        select: { id: true, idempotencyKey: true, publishedAt: true, lastError: true } }) : []
      const wakeOutbox = wakeOutboxes[0]
      const wakePayload = jsonRecord(wake?.payload), dispatchPayload = jsonRecord(dispatch?.payload)
      const resumedEvents = wake ? await testDb.agentEvent.findMany({ where: { sessionId, turnId: fillTurnId, itemId: waitItemId,
        type: "turn.resumed", actor: "system", causationId: wake.id, idempotencyKey: `agent-wakeup:${wake.id}:resumed` },
        take: 2, select: { payload: true, sequence: true } }) : []
      const exactDecisionAndWake = decisions.length === 1 && Boolean(decision) && decision!.causationId === waitItemId
        && jsonRecord(decision!.payload)?.status === "approved" && wakeEvents.length === 1 && Boolean(wake)
        && wake!.causationId === decision!.id && decision!.sequence < wake!.sequence
        && wakePayload?.waitKind === "approval" && wakePayload.waitId === approvalId && wakePayload.itemId === waitItemId
        && wakePayload.toolCallId === approval.toolCallId && wakePayload.status === "approved"
        && resumedEvents.length === 1 && jsonRecord(resumedEvents[0]!.payload)?.resumedFromEventId === wake!.id
      const exactAcknowledgedOutboxes = wakeOutboxes.length === 1 && Boolean(wakeOutbox)
        && wakeOutbox!.idempotencyKey === `agent-event:${wake!.id}` && wakeOutbox!.publishedAt instanceof Date && wakeOutbox!.lastError === null
        && dispatches.length === 1 && Boolean(dispatch) && dispatch!.publishedAt instanceof Date && dispatch!.lastError === null
        && dispatchPayload?.sessionId === sessionId && dispatchPayload.turnId === fillTurnId
        && dispatchPayload.ownerId === `wakeup:${wake!.id}`
      expect(approval.status === "approved" && approval.consumedAt === null && Boolean(approval.scopeHash)
        && exactDecisionAndWake && exactAcknowledgedOutboxes, "real approval, wake ACK, and original dispatch").toBe(true)
      expect(markerBefore.receipt.userId === userId && markerBefore.receipt.sessionId === sessionId
        && markerBefore.receipt.fillTurnId === fillTurnId && markerBefore.receipt.rootTaskId === rootTaskId
        && markerBefore.receipt.applicationTaskId === applicationTaskId && markerBefore.receipt.jobId === jobId
        && markerBefore.receipt.approvalId === approvalId && markerBefore.receipt.fillerTaskId === fillerTaskId
        && markerBefore.receipt.fillerAttemptCount === fillerAttemptCount && markerBefore.receipt.priorLeaseVersion === pending.leaseVersion
        && markerBefore.receipt.constraintHash === approval.scopeHash && markerBefore.receipt.decisionEventId === decision?.id
        && markerBefore.receipt.wakeEventId === wake?.id && markerBefore.receipt.wakeOutboxId === wakeOutbox?.id
        && markerBefore.receipt.dispatchId === dispatch?.id && markerBefore.receipt.approvedTurnRevision === wakePayload?.nextTurnRevision
        && markerBefore.receipt.dispatchGeneration === checkpointBefore.queue.generation,
      "pending private receipt binds the original approval, Fill, wake and dispatch").toBe(true)
      await assertReviewedPreIntent(fill, browserBefore)

      const actionReservationsBefore = await testDb.agentActionReservation.count({ where: { approvalId, userId, sessionId, turnId: fillTurnId } })
      const shutdownFailure = await stopReviewedPreIntentFixture(firstWorker)
      if (shutdownFailure || !exited(firstWorker) || await turns.getWorkersCount() !== 0) {
        throw new Error("reviewed_terminal_only_restart_first_worker_not_joined")
      }
      firstWorker = undefined
      const stoppedCheckpoint = await reviewedWakeupCheckpoint(userId, sessionId, fillTurnId, waitItemId)
      const stoppedMarker = await readReviewedTerminalOnlyReceipt(fill)
      expect(stoppedCheckpoint.turn?.leaseVersion === pending.leaseVersion && !stoppedCheckpoint.turn.leased
        && stoppedCheckpoint.queue !== undefined && stoppedCheckpoint.queue.paused && stoppedCheckpoint.queue.exactJob
        && stoppedCheckpoint.queue.attemptsStarted === 0
        && stoppedMarker?.row.publishedAt === null && stoppedMarker.row.attemptCount === 0,
      "A exited with the original dispatch parked and no lease").toBe(true)

      const assertOrdinaryWorkerReady = async (child: Child) => {
        await waitLine(child, "WORKER_READY", 90_000)
        await waitLine(child, "REVIEWED_TERMINAL_ONLY_CLAIM_WORKER_READY")
        const stats = await requestFixtureStats()
        expect(stats.requests).toEqual(browserBefore.requests)
        expect(await queue.isPaused() && await queue.getWorkersCount() === 0).toBe(true)
        expect(child.lines.some(line => line.startsWith("REVIEWED_PRE_INTENT_WAKE_ARMED")
          || line.startsWith("REVIEWED_WAKEUP_CONSUMER_READY")), "ordinary Worker has no wake capability or ARM").toBe(false)
      }
      restartedWorker = worker = spawnFixture(
        crashAfterClaim ? "reviewed-terminal-only-claim-crash-worker" : "reviewed-terminal-only-claim-worker", witness)
      expect(typeof originalProcessId === "number" && typeof restartedWorker.pid === "number"
        && originalProcessId !== restartedWorker.pid, "B is a new process after A exited").toBe(true)
      await assertOrdinaryWorkerReady(restartedWorker)
      const restartCheckpoint = await reviewedWakeupCheckpoint(userId, sessionId, fillTurnId, waitItemId)
      expect(restartCheckpoint.turn?.leaseVersion === pending.leaseVersion && !restartCheckpoint.turn.leased
        && restartCheckpoint.queue !== undefined && restartCheckpoint.queue.paused && restartCheckpoint.queue.attemptsStarted === 0,
      "ordinary B is ready while the exact dispatch remains parked").toBe(true)

      let recovered: ReviewedRecoveredFillClaim | undefined
      if (crashAfterClaim) {
        const b = restartedWorker
        const turnScope = { userId, sessionId, id: fillTurnId, rootTaskId }
        const readIdleRoot = () => testDb.subAgentTask.findFirst({ where: { id: rootTaskId, rootTaskId, sessionId,
          turnId: fillTurnId, parentTaskId: null, role: "orchestrator", taskType: "root", session: { userId } }, select: {
          status: true, result: true, attemptCount: true, leaseOwner: true, leaseExpiresAt: true, interruptRequestedAt: true, completedAt: true,
        } })
        const readClaimedTurn = () => testDb.agentTurn.findFirst({ where: { ...turnScope, status: "in_progress",
          finalResponse: null, completedAt: null, terminalEventSequence: null }, select: {
          revision: true, leaseVersion: true, leaseOwnerId: true, leaseStartedAt: true, leaseExpiresAt: true,
        } })
        const beforeRoot = await readIdleRoot()
        if (!beforeRoot || !["waiting", "waiting_for_user"].includes(beforeRoot.status) || beforeRoot.attemptCount !== 1
          || beforeRoot.leaseOwner !== null || beforeRoot.leaseExpiresAt !== null
          || beforeRoot.interruptRequestedAt !== null || beforeRoot.completedAt !== null) {
          throw new Error("reviewed_terminal_only_claim_crash_original_root_not_idle")
        }

        await turns.resume()
        await waitLine(b, "REVIEWED_TERMINAL_ONLY_CLAIM_HELD")
        await queueOperationBeforeDeadline(turns, () => turns.pause(), Date.now() + 10_000)
        const [held, heldRoot, heldMarker, heldCheckpoint] = await Promise.all([
          readClaimedTurn(), readIdleRoot(), readReviewedTerminalOnlyReceipt(fill),
          reviewedWakeupCheckpoint(userId, sessionId, fillTurnId, waitItemId),
        ])
        if (!held || !held.leaseStartedAt || !held.leaseExpiresAt) throw new Error("reviewed_terminal_only_claim_crash_lease_missing")
        expect(held.leaseOwnerId === `wakeup:${wake!.id}` && held.leaseVersion === pending.leaseVersion + 1
          && held.revision === markerBefore.receipt.approvedTurnRevision + 2 && heldCheckpoint.turn?.leaseLive
          && heldCheckpoint.turn.leaseVersion === held.leaseVersion && heldCheckpoint.queue?.paused && heldCheckpoint.queue.exactJob
          && heldCheckpoint.queue.generation === markerBefore.receipt.dispatchGeneration && heldCheckpoint.queue.state === "active"
          && heldCheckpoint.queue.attemptsStarted === 1 && heldCheckpoint.queue.attemptsMade === 0
          && isDeepStrictEqual(heldRoot, beforeRoot) && isDeepStrictEqual(heldMarker, markerBefore),
        "B committed the original claim with the Root and private receipt still pending").toBe(true)

        if (exited(b) || !b.kill("SIGKILL") || !await waitExit(b, 10_000) || b.signalCode !== "SIGKILL") {
          throw new Error("reviewed_terminal_only_claim_crash_exit_unconfirmed")
        }
        restartedWorker = worker = undefined
        expect(isDeepStrictEqual(await readClaimedTurn(), held), "B's committed lease survives its process exit").toBe(true)
        expect(isDeepStrictEqual(await readReviewedFillHistory({ sessionId, turnId: fillTurnId }), before),
          "B staged no Step, model call, tool call or filler retry").toBe(true)
        await assertReviewedPreIntent(fill, browserBefore)
        expect(await testDb.agentActionReservation.count({ where: { approvalId, userId, sessionId, turnId: fillTurnId } }))
          .toBe(actionReservationsBefore)
        await pollReviewed("reviewed_terminal_only_claim_crash_worker_still_registered",
          async () => await turns.getWorkersCount() === 0 ? true : null, 10_000)

        const c = restartedWorker = worker = spawnFixture("reviewed-terminal-only-claim-worker", witness)
        expect(typeof c.pid === "number" && c.pid !== b.pid && c.pid !== originalProcessId, "C is a fresh ordinary Worker").toBe(true)
        await assertOrdinaryWorkerReady(c)
        const generation = markerBefore.receipt.dispatchGeneration + 2
        await pollReviewed("reviewed_terminal_only_claim_crash_dispatch_not_recovered", async () => {
          const current = await reviewedWakeupCheckpoint(userId, sessionId, fillTurnId, waitItemId)
          return current.turn?.status === "queued" && current.turn.revision === held.revision + 1
            && current.turn.leaseVersion === held.leaseVersion + 1 && !current.turn.leased
            && current.dispatch?.published && current.dispatch.lastError === null && current.queue.paused && current.queue.exactJob
            && current.queue.generation === generation && (current.queue.state === "waiting" || current.queue.state === "paused")
            && current.queue.attemptsStarted === 0 && current.queue.attemptsMade === 0 ? current : null
        })
        const redispatch = await testDb.agentOutbox.findUnique({ where: { idempotencyKey: "turn-dispatch:" + fillTurnId },
          select: { id: true, topic: true, aggregateId: true, publishedAt: true, attemptCount: true, payload: true } })
        const redispatchPayload = jsonRecord(redispatch?.payload)
        const recoveredOwner = jsonString(redispatchPayload, "ownerId")
        if (!redispatch || !recoveredOwner || recoveredOwner === held.leaseOwnerId || redispatch.id !== markerBefore.receipt.dispatchId
          || redispatch.topic !== "agent.turn.dispatch" || redispatch.aggregateId !== sessionId || redispatch.attemptCount !== generation + 1
          || !redispatch.publishedAt || redispatch.publishedAt < held.leaseExpiresAt
          || !isDeepStrictEqual(redispatchPayload, { turnId: fillTurnId, sessionId, ownerId: recoveredOwner })
          || !isDeepStrictEqual(await readReviewedTerminalOnlyReceipt(fill), markerBefore)) {
          throw new Error("reviewed_terminal_only_claim_crash_dispatch_lineage_invalid")
        }
        recovered = { dispatchId: redispatch.id, ownerId: recoveredOwner, generation,
          leaseVersion: held.leaseVersion + 2, terminalRevision: held.revision + 3 }
      }

      await turns.resume()
      if (!recovered) await assertReviewedApprovedFillTerminal(fill, rootTaskId, pending.leaseVersion, before)
      const expectedGeneration = recovered?.generation ?? markerBefore.receipt.dispatchGeneration
      const completedCheckpoint = await pollReviewed("reviewed_terminal_only_restart_queue_completion_missing", async () => {
        const current = await reviewedWakeupCheckpoint(userId, sessionId, fillTurnId, waitItemId)
        if (!current.queue?.exactJob || current.queue.generation !== expectedGeneration
          || current.queue.state !== "completed" || current.queue.attemptsStarted !== 1) return null
        if (recovered) {
          const jobId = `agent-turn-${Buffer.from(fillTurnId, "utf8").toString("base64url")}-${expectedGeneration}`
          const readback = multipartTurnJobProjection(await turns.getJob(jobId), jobId, {
            turnId: fillTurnId, sessionId, ownerId: recovered.ownerId,
          })
          const result = readback.state === "exact" ? readback.result : undefined
          if (result?.state === "exact" && result.status === "skipped" && result.reasonCode === "lease_not_available") {
            throw new Error("reviewed_terminal_only_recovered_claim_lease_not_available")
          }
          if (result?.state !== "exact" || result.status !== "completed") {
            throw new Error("reviewed_terminal_only_recovered_claim_not_completed")
          }
        }
        return current
      }, 30_000)
      if (recovered) await assertReviewedApprovedFillTerminal(fill, rootTaskId, pending.leaseVersion, before, "pre_intent", recovered)
      const [markerAfter, actionReservationsAfter, completionStats, applicationCount] = await Promise.all([
        readReviewedTerminalOnlyReceipt(fill),
        testDb.agentActionReservation.count({ where: { approvalId, userId, sessionId, turnId: fillTurnId } }),
        requestFixtureStats(),
        testDb.applicationTask.count({ where: { userId, sessionId, jobId } }),
      ])
      expect(completedCheckpoint.turn?.status === "completed"
        && completedCheckpoint.turn.leaseVersion === (recovered?.leaseVersion ?? pending.leaseVersion + 1)
        && !completedCheckpoint.turn.leased && completedCheckpoint.queue !== undefined && completedCheckpoint.queue.exactJob
        && completedCheckpoint.queue.state === "completed"
        && completedCheckpoint.queue.attemptsStarted === 1, "one ordinary post-restart claim completes the original Turn").toBe(true)
      expect(Boolean(markerAfter) && markerAfter!.row.id === markerBefore.row.id && markerAfter!.row.publishedAt instanceof Date
        && markerAfter!.row.attemptCount === 1 && markerAfter!.row.lastError === null
        && canonicalJson(markerAfter!.row.payload) === canonicalJson(markerBefore.row.payload)
        && isDeepStrictEqual(markerAfter!.receipt, markerBefore.receipt),
      "completion acknowledges the original private receipt without changing its payload").toBe(true)
      expect(applicationCount).toBe(1)
      expect(actionReservationsAfter === actionReservationsBefore, "completion creates no new approval reservation").toBe(true)
      await assertReviewedPreIntent(fill, browserBefore)
      expect(completionStats.requests).toEqual(browserBefore.requests)
      expect({ submitCount: completionStats.submitCount, reviewedSubmitCount: completionStats.reviewedSubmitCount,
        receiverRequests: completionStats.reviewedReceiverRequestCount, blockedRequests: completionStats.blocked.length })
        .toEqual({ submitCount: browserBefore.submitCount, reviewedSubmitCount: browserBefore.reviewedSubmitCount,
          receiverRequests: browserBefore.reviewedReceiverRequestCount, blockedRequests: browserBefore.blocked.length })
      expect(await queue.isPaused() && await queue.getWorkersCount() === 0, "Apply stays paused and dormant").toBe(true)
      expect(parkedCalls).toBe(1)
      expect(approvalStatus).toBeUndefined()
      const restartShutdownFailure = await stopReviewedPreIntentFixture(restartedWorker)
      if (restartShutdownFailure || !exited(restartedWorker) || await turns.getWorkersCount() !== 0) {
        throw new Error("reviewed_terminal_only_restart_second_worker_not_joined")
      }
      restartedWorker = undefined
      allowAuthorizedHandoff = !crashAfterClaim
    } catch (error) {
      witnessFailed = true
      throw error
    } finally {
      let cleanupStage = "queue_pause"
      let cleanupFailure: string | undefined
      let status: number | "route_error" | undefined
      try {
        if (!await queue.isPaused()) await queueOperationBeforeDeadline(queue, () => queue.pause(), Date.now() + 10_000)
        if (!await turns.isPaused()) await queueOperationBeforeDeadline(turns, () => turns.pause(), Date.now() + 10_000)
        cleanupStage = "worker_exit"
        if (restartedWorker) {
          const shutdownFailure = await stopReviewedPreIntentFixture(restartedWorker)
          if (shutdownFailure) throw new Error("reviewed_terminal_only_restart_second_worker_quiescence_unconfirmed")
        }
        if (firstWorker) {
          const shutdownFailure = await stopReviewedPreIntentFixture(firstWorker)
          if (shutdownFailure) throw new Error("reviewed_terminal_only_restart_first_worker_quiescence_unconfirmed")
        }
        submitGateReleased = true
        release()
        try { if (approvalRequest) status = await beforeDeadline(() => approvalRequest!, Date.now() + 20_000) }
        catch { cleanupStage = "approval_release"; throw new Error("reviewed_terminal_only_restart_approval_release_failed") }
        finally { restoreSpy() }
        cleanupStage = "scoped_work"
        const scopes = reviewedScopes.slice(firstScope), scope = scopes[0]
        if (scopes.length > 1 || (scope && scope.userId !== preIntentRestartCandidates[witness].userId)
          || (fill && (!scope || scope.userId !== fill.userId || scope.sessionId !== fill.sessionId || scope.jobId !== fill.jobId))) {
          throw new Error("reviewed_terminal_only_restart_cleanup_scope_invalid")
        }
        if (crashAfterClaim && !witnessFailed) {
          if (!fill || !fillBaseline || status !== 409 || !syntheticAbortReached) {
            throw new Error("reviewed_terminal_only_claim_crash_approval_not_safely_aborted")
          }
          await assertReviewedPreIntent(fill, fillBaseline)
        }
        if (scope) await clearReviewedPreIntentWork(queue, scope, fill)
        const stats = await requestFixtureStats()
        if (!submissionBaseline || stats.submitCount !== submissionBaseline.submitCount || stats.reviewedSubmitCount !== submissionBaseline.reviewedSubmitCount
          || stats.reviewedSuccessSubmitCount !== submissionBaseline.reviewedSuccessSubmitCount
          || stats.reviewedReceiverRequestCount !== submissionBaseline.reviewedReceiverRequestCount
          || stats.reviewedReceiverAcceptedCount !== submissionBaseline.reviewedReceiverAcceptedCount
          || stats.reviewedReceiverReceiptCount !== submissionBaseline.reviewedReceiverReceiptCount
          || stats.blocked.length !== submissionBaseline.blocked.length) {
          throw new Error("reviewed_terminal_only_restart_submit_request_unverified")
        }
        if (allowAuthorizedHandoff && status !== 200) throw new Error("reviewed_terminal_only_restart_approval_release_unconfirmed")
        if (!allowAuthorizedHandoff && parkedCalls > 0 && (!syntheticAbortReached || status === 200)) {
          throw new Error("reviewed_terminal_only_restart_fixture_abort_unconfirmed")
        }
        if (!wasTurnPaused && await turns.isPaused()) {
          cleanupStage = "turn_queue_restore"
          await queueOperationBeforeDeadline(turns, () => turns.resume(), Date.now() + 20_000)
        }
        if (!wasApplyPaused) await queueOperationBeforeDeadline(queue, () => queue.resume(), Date.now() + 20_000)
      } catch {
        cleanupFailure = "reviewed_terminal_only_restart_cleanup_" + cleanupStage + "_failed"
      } finally {
        if (!submitGateReleased) {
          allowAuthorizedHandoff = false
          release()
          try { if (approvalRequest) await beforeDeadline(() => approvalRequest!, Date.now() + 20_000) }
          catch {}
          finally { restoreSpy() }
        }
      }
      if (cleanupFailure) {
        if (!witnessFailed) throw new Error(cleanupFailure)
        console.error(cleanupFailure)
      }
    }
  }, 300_000)

  async function readReviewedPostIntentAuthorization(fill: ReviewedFillWitness) {
    const { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId, artifactHash } = fill
    const [approvals, wait, task, outboxes, queued, attempts] = await Promise.all([
      testDb.agentApproval.findMany({ where: { userId, sessionId, type: "submit_application" }, take: 2 }),
      testDb.agentItem.findFirst({ where: { id: "agent-wait:approval:" + approvalId, sessionId, turnId: fillTurnId,
        type: "approval_request" }, select: { status: true, revision: true, content: true } }),
      testDb.applicationTask.findFirst({ where: { id: applicationTaskId, userId, sessionId, jobId, fillTurnId,
        fillTurnSessionId: sessionId, fillTurnUserId: userId }, select: { status: true, checkpoint: true, workerTaskId: true, question: true } }),
      testDb.agentOutbox.findMany({ where: { topic: "application.submit.dispatch", aggregateId: sessionId }, take: 2 }),
      testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId, type: "submission_queued" }, take: 2,
        select: { id: true, actor: true, data: true } }),
      testDb.submissionAttempt.count({ where: { OR: [{ receiptId: approvalId }, { userId, jobId }] } }),
    ])
    const approval = approvals[0], outbox = outboxes[0], queuedEvent = queued[0], content = jsonRecord(wait?.content)
    if (approvals.length !== 1 || !approval || approval.id !== approvalId || approval.jobId !== jobId
      || approval.taskId !== applicationTaskId || approval.turnId !== fillTurnId || approval.status !== "approved"
      || !approval.decidedAt || approval.consumedAt !== null || !isApprovalHash(approval.scopeHash)
      || artifactHash !== "sha256:" + approval.resourceHash || attempts !== 0
      || wait?.status !== "completed" || wait.revision !== 1 || content?.waitKind !== "approval"
      || content.approvalId !== approvalId || content.action !== "submit_application" || content.decision !== "approved"
      || content.toolCallId !== "application-submit:" + applicationTaskId || content.receiptRevision !== approval.revision
      || content.responseAvailable !== true || content.respondedAt !== approval.decidedAt.toISOString()) {
      throw new Error("reviewed_post_intent_authorization_invalid")
    }
    const workerTaskId = task?.workerTaskId
    const identity = { userId, sessionId, jobId, applicationTaskId, fillTurnId, receiptId: approvalId, constraintHash: approval.scopeHash }
    const submitPayload = jsonRecord(outbox?.payload)?.submitPayload
    if (task?.status !== "filling" || task.checkpoint !== "submission_authorized" || task.question !== null || !workerTaskId
      || outboxes.length !== 1 || !outbox || outbox.lastError !== null
      || queued.length !== 1 || queuedEvent?.actor !== "user" || !isDeepStrictEqual(queuedEvent.data, { ...identity, approvalId, workerTaskId })
      || !matchesApplyTaskSubmitPayload(submitPayload, identity) || submitPayload.applyUrl !== reviewedDestination
      || !await matchesReviewedPreIntentSubmitOutbox(outbox, identity, workerTaskId)) {
      throw new Error("reviewed_post_intent_submit_scope_invalid")
    }
    return { approval, wait, task, outbox, queuedEvent, delivery: { workerTaskId, submitPayload } }
  }

  async function readReviewedPostIntentDelivery(
    queue: InstanceType<typeof Queue>, expected?: { workerTaskId: string; submitPayload: unknown },
  ) {
    return queueOperationBeforeDeadline(queue, async () => {
      const [workers, live] = await Promise.all([
        queue.getWorkersCount(),
        queue.getJobs(["waiting", "paused", "active", "delayed", "waiting-children", "prioritized"], 0, 1),
      ])
      // BullMQ can list the guarded mode's dormant ordinary Worker connection.
      if (workers > 1 || live.length > 1) throw new Error("reviewed_post_intent_apply_queue_not_exclusive")
      if (!live.length) return null
      if (!expected || live[0]?.id !== expected.workerTaskId) throw new Error("reviewed_post_intent_apply_job_unexpected")
      const job = await queue.getJob(expected.workerTaskId)
      const state = await job?.getState()
      if (job?.id !== expected.workerTaskId || job.name !== "apply" || !isDeepStrictEqual(job.data, expected.submitPayload)
        || (state !== "waiting" && state !== "paused") || job.attemptsStarted !== 0 || job.attemptsMade !== 0
        || job.stalledCounter !== 0) throw new Error("reviewed_post_intent_apply_job_not_parked")
      return state
    }, Date.now() + 10_000)
  }

  async function assertReviewedPostIntentNoSubmission(baseline: FixtureStats) {
    const stats = await requestFixtureStats()
    if (stats.submitCount !== baseline.submitCount || stats.reviewedSubmitCount !== baseline.reviewedSubmitCount
      || stats.reviewedSuccessSubmitCount !== baseline.reviewedSuccessSubmitCount
      || stats.reviewedReceiverRequestCount !== baseline.reviewedReceiverRequestCount
      || stats.reviewedReceiverAcceptedCount !== baseline.reviewedReceiverAcceptedCount
      || stats.reviewedReceiverReceiptCount !== baseline.reviewedReceiverReceiptCount
      || stats.deniedBrowserWriteCount !== baseline.deniedBrowserWriteCount || stats.blocked.length !== baseline.blocked.length) {
      throw new Error("reviewed_post_intent_submission_unverified")
    }
  }

  async function readPostIntentParkedSnapshot(fill: ReviewedFillWitness, rootTaskId: string) {
    const { userId, sessionId, fillTurnId, fillerTaskId, fillerAttemptCount, applicationTaskId } = fill
    const [turn, roots, fillers, receipts, dispatches, history] = await Promise.all([
      testDb.agentTurn.findFirst({ where: { id: fillTurnId, sessionId, userId }, select: { status: true, rootTaskId: true,
        revision: true, leaseVersion: true, leaseOwnerId: true, leaseStartedAt: true, leaseExpiresAt: true, completedAt: true } }),
      testDb.subAgentTask.findMany({ where: { id: rootTaskId, rootTaskId, sessionId, turnId: fillTurnId, parentTaskId: null,
        session: { userId }, role: "orchestrator", taskType: "root" }, take: 2, select: { id: true, status: true,
        attemptCount: true, leaseOwner: true, leaseExpiresAt: true, result: true, completedAt: true } }),
      testDb.subAgentTask.findMany({ where: { sessionId, turnId: fillTurnId, rootTaskId, parentTaskId: rootTaskId,
        role: "application_filler" }, take: 2, select: { id: true, status: true, attemptCount: true, result: true,
        leaseOwner: true, leaseExpiresAt: true, completedAt: true } }),
      testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId, type: "reviewed_fill_dependency_wait_consumed" }, take: 2 }),
      testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: "agent.turn.dispatch",
        idempotencyKey: `turn-dispatch:${fillTurnId}` }, take: 2 }),
      readReviewedFillHistory({ sessionId, turnId: fillTurnId }),
    ])
    const root = roots[0], filler = fillers[0], rootResult = jsonRecord(root?.result), waitId = rootResult?.waitId
    if (!turn || (turn.status !== "waiting_for_approval" && turn.status !== "queued")
      || turn.rootTaskId !== rootTaskId || turn.leaseOwnerId !== null
      || turn.leaseStartedAt !== null || turn.leaseExpiresAt !== null || turn.completedAt !== null
      || roots.length !== 1 || root?.status !== "waiting" || root.attemptCount !== 1 || root.leaseOwner !== null
      || root.leaseExpiresAt !== null || root.completedAt !== null || rootResult?.status !== "waiting_for_dependency"
      || typeof waitId !== "string" || fillers.length !== 1 || filler?.id !== fillerTaskId
      || filler.status !== "completed" || filler.attemptCount !== fillerAttemptCount || filler.leaseOwner !== null
      || filler.leaseExpiresAt !== null || receipts.length !== 1 || dispatches.length !== 1) {
      throw new Error("reviewed_post_intent_parked_snapshot_invalid")
    }
    const wait = await testDb.agentWaitCondition.findFirst({ where: { id: waitId, userId, sessionId, turnId: fillTurnId,
      parentTaskId: rootTaskId }, select: { id: true, status: true, targetTaskIds: true, matchedTaskIds: true, suspendedAt: true,
      consumedAt: true, result: true } })
    if (!wait || wait.status !== "ready" || !wait.consumedAt || !isDeepStrictEqual(wait.targetTaskIds, [fillerTaskId])
      || !isDeepStrictEqual(wait.matchedTaskIds, [fillerTaskId])) throw new Error("reviewed_post_intent_dependency_invalid")
    const [eventCounts] = await testDb.$queryRaw<{
      resumed: number; completed: number; failed: number; dependencyResumeEvents: number; waitSuspended: boolean
    }[]>`
      SELECT COUNT(*) FILTER (WHERE event."type" = 'turn.resumed')::int AS "resumed",
        COUNT(*) FILTER (WHERE event."type" = 'turn.completed')::int AS "completed",
        COUNT(*) FILTER (WHERE event."type" = 'turn.failed')::int AS "failed",
        COUNT(*) FILTER (WHERE event."type" = 'turn.resumed' AND event."actor" = 'system' AND event."itemId" IS NULL AND event."taskId" IS NULL
          AND event."correlationId" = ${fillTurnId} AND event."causationId" = ${waitId}
          AND event."idempotencyKey" = ${`agent-wait:${waitId}:resumed`}
          AND event."payload"->>'waitId' = ${waitId} AND event."payload"->>'turnId' = ${fillTurnId}
          AND event."payload"->>'status' = 'ready'
          AND event."payload"->'matchedTaskIds' = jsonb_build_array(${fillerTaskId}::text))::int AS "dependencyResumeEvents",
        EXISTS (SELECT 1 FROM "agent_wait_conditions" AS waitSnapshot
          WHERE waitSnapshot."id" = ${waitId} AND waitSnapshot."userId" = ${userId}
            AND waitSnapshot."sessionId" = ${sessionId} AND waitSnapshot."turnId" = ${fillTurnId}
            AND waitSnapshot."parentTaskId" = ${rootTaskId} AND waitSnapshot."suspendedAt" IS NOT NULL) AS "waitSuspended"
      FROM "agent_events" AS event WHERE event."sessionId" = ${sessionId} AND event."turnId" = ${fillTurnId}`
    if (!eventCounts || ![eventCounts.resumed, eventCounts.completed, eventCounts.failed, eventCounts.dependencyResumeEvents].every(Number.isSafeInteger)
      || typeof eventCounts.waitSuspended !== "boolean" || eventCounts.waitSuspended !== (wait.suspendedAt instanceof Date)) {
      throw new Error("reviewed_post_intent_event_snapshot_unavailable")
    }
    return { turn, root, filler, wait, receipt: receipts[0], dispatch: dispatches[0], history,
      turnEvents: eventCounts, dependencyResumeEvents: eventCounts.dependencyResumeEvents, waitSuspended: eventCounts.waitSuspended }
  }

  async function readPostIntentEventBaselineDiagnostic(fill: ReviewedFillWitness, expectedRootTaskId: string) {
    const unavailable = () => projectPostIntentEventBaselineDiagnostic({})
    const { userId, sessionId, jobId, applicationTaskId, fillTurnId, fillerTaskId, fillerAttemptCount, approvalId } = fill
    try {
      const [turn, root, filler, scopedFillers, application, formEvents, approval, approvalCount] = await Promise.all([
        testDb.agentTurn.findUnique({ where: { id: fillTurnId }, select: { id: true, userId: true, sessionId: true,
          status: true, rootTaskId: true, leaseOwnerId: true, leaseStartedAt: true, leaseExpiresAt: true, completedAt: true } }),
        testDb.subAgentTask.findUnique({ where: { id: expectedRootTaskId }, select: { id: true, rootTaskId: true,
          sessionId: true, turnId: true, parentTaskId: true, role: true, taskType: true, depth: true, attemptCount: true,
          status: true, leaseOwner: true, leaseExpiresAt: true, completedAt: true, result: true, session: { select: { userId: true } } } }),
        testDb.subAgentTask.findUnique({ where: { id: fillerTaskId }, select: { id: true, sessionId: true, turnId: true,
          rootTaskId: true, parentTaskId: true, role: true, taskType: true, attemptCount: true, status: true,
          completedAt: true, leaseOwner: true, leaseExpiresAt: true, interruptRequestedAt: true, closedAt: true,
          nextAttemptAt: true, failureReason: true } }),
        testDb.subAgentTask.findMany({ where: { sessionId, turnId: fillTurnId, rootTaskId: expectedRootTaskId,
          parentTaskId: expectedRootTaskId, role: "application_filler" }, take: 2, select: { id: true } }),
        testDb.applicationTask.findUnique({ where: { id: applicationTaskId }, select: { id: true, userId: true,
          sessionId: true, jobId: true, fillTurnId: true, fillTurnSessionId: true, fillTurnUserId: true,
          status: true, checkpoint: true, workerTaskId: true, question: true } }),
        testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId, type: "form_filled", actor: "worker" },
          take: 2, select: { actor: true, data: true } }),
        testDb.agentApproval.findUnique({ where: { id: approvalId },
          select: { id: true, userId: true, sessionId: true, jobId: true, taskId: true, turnId: true,
            type: true, status: true, decidedAt: true, consumedAt: true } }),
        testDb.agentApproval.count({ where: { userId, sessionId, type: "submit_application" } }),
      ])
      const rootResult = jsonRecord(root?.result), waitId = jsonString(rootResult, "waitId")
      const [waits, receipts] = await Promise.all([
        waitId ? testDb.agentWaitCondition.findMany({ where: { id: waitId }, take: 2, select: { id: true, userId: true,
          sessionId: true, turnId: true, parentTaskId: true, status: true, targetTaskIds: true, matchedTaskIds: true,
          resolvedAt: true, consumedAt: true, deadlineAt: true, stepId: true } }) : Promise.resolve([]),
        testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId,
          type: "reviewed_fill_dependency_wait_consumed" }, take: 2, select: { id: true, actor: true, data: true, createdAt: true } }),
      ])
      const wait = waits[0], receipt = receipts[0], formEvent = formEvents[0]
      const stepCount = rootResult?.stepCount, toolCallCount = rootResult?.toolCallCount
      const rootResultExact = typeof waitId === "string" && waitId.length > 0 && typeof stepCount === "number"
        && Number.isSafeInteger(stepCount) && stepCount > 0 && typeof toolCallCount === "number"
        && Number.isSafeInteger(toolCallCount) && toolCallCount > 0
        && isDeepStrictEqual(rootResult, { status: "waiting_for_dependency", waitId, stepCount, toolCallCount, finalItemId: null })
      const turnOwnerExact = turn?.userId === userId && turn.sessionId === sessionId
      const rootOwnerExact = root?.sessionId === sessionId && root.turnId === fillTurnId && root.rootTaskId === expectedRootTaskId
        && root.parentTaskId === null && root.session?.userId === userId
      const fillerOwnerExact = filler?.sessionId === sessionId && filler.turnId === fillTurnId
        && filler.rootTaskId === expectedRootTaskId && filler.parentTaskId === expectedRootTaskId
      const applicationOwnerExact = application?.userId === userId && application.sessionId === sessionId
        && application.jobId === jobId && application.fillTurnId === fillTurnId
        && application.fillTurnSessionId === sessionId && application.fillTurnUserId === userId
      const approvalOwnerExact = approval?.id === approvalId && approval.userId === userId && approval.sessionId === sessionId
        && approval.jobId === jobId && approval.taskId === applicationTaskId && approval.turnId === fillTurnId
        && approval.type === "submit_application"
      const waitOwnerExact = wait?.id === waitId && wait.userId === userId && wait.sessionId === sessionId
        && wait.turnId === fillTurnId && wait.parentTaskId === expectedRootTaskId
      const ownerMatches = turn && root && filler && application && approval && wait
        ? turnOwnerExact && rootOwnerExact && fillerOwnerExact && applicationOwnerExact && approvalOwnerExact && waitOwnerExact
        : null
      const attemptMatches = root && filler
        ? root.attemptCount === 1 && filler.id === fillerTaskId && filler.attemptCount === fillerAttemptCount
        : null
      const waitTargetExact = wait && isDeepStrictEqual(wait.targetTaskIds, [fillerTaskId])
      const expectedReceiptId = waitId ? "reviewed-fill-wait-consumed-" + createHash("sha256")
        .update(JSON.stringify([userId, sessionId, fillTurnId, expectedRootTaskId, applicationTaskId, jobId, approvalId, waitId])).digest("hex") : null
      const receiptData = jsonRecord(receipt?.data), waitToolCallId = jsonString(receiptData, "waitToolCallId")
      const exactReceipt = receipt !== undefined && expectedReceiptId !== null && receipt.id === expectedReceiptId
        && receipt.actor === "worker" && wait && wait.consumedAt instanceof Date && receipt.createdAt.getTime() === wait.consumedAt.getTime()
        && typeof waitToolCallId === "string" && waitToolCallId.length > 0
        && isDeepStrictEqual(receiptData, { schemaVersion: "agent-harness.v2.reviewed-fill-dependency-wait-consumed.v1",
          userId, sessionId, fillTurnId, rootTaskId: expectedRootTaskId, applicationTaskId, jobId, approvalId, waitId,
          stepCount, toolCallCount, waitStepId: wait.stepId, waitToolCallId, fillerTaskId, fillerAttemptCount,
          status: "ready", reason: "submit_application_approval", targetTaskIds: [fillerTaskId], matchedTaskIds: [fillerTaskId],
          consumedAt: wait.consumedAt.toISOString() })
      const parkRecognition = !turn || !root ? "missing" : recognizePostIntentPark({
        turnStatus: turn.status, turnRootMatches: turn.rootTaskId === expectedRootTaskId && turnOwnerExact,
        turnLeaseClear: turn.leaseOwnerId === null && turn.leaseStartedAt === null
          && turn.leaseExpiresAt === null && turn.completedAt === null,
        rootShapeMatches: root.id === expectedRootTaskId && rootOwnerExact && root.role === "orchestrator"
          && root.taskType === "root" && root.depth === 0 && root.attemptCount === 1,
        rootWaiting: root.status === "waiting",
        rootLeaseClear: root.leaseOwner === null && root.leaseExpiresAt === null && root.completedAt === null,
        rootResultExact,
      })
      const completedFillerBinding = scopedFillers.length > 1 ? "ambiguous" : !filler ? "missing"
        : scopedFillers.length !== 1 || scopedFillers[0]?.id !== fillerTaskId || !fillerOwnerExact
          || filler.role !== "application_filler" || filler.taskType !== "application_fill_for_review" || !attemptMatches ? "mismatch"
        : filler.status === "completed" && filler.completedAt instanceof Date && filler.leaseOwner === null
          && filler.leaseExpiresAt === null && filler.interruptRequestedAt === null && filler.closedAt === null
          && filler.nextAttemptAt === null && filler.failureReason === null ? "exact_completed" : "wrong_state"
      const applicationBinding = !application ? "missing" : !applicationOwnerExact ? "mismatch"
        : application.status === "waiting_for_authorization" && application.checkpoint === "form_filled"
          && application.workerTaskId === null && application.question === null ? "exact_form_filled" : "other_state"
      const formBinding = formEvents.length === 0 ? "missing" : formEvents.length > 1 ? "multiple"
        : formEvent?.actor === "worker" && isDeepStrictEqual(formEvent.data, { turnId: fillTurnId }) ? "exact" : "mismatch"
      const approvalBinding = !approval ? "missing" : approvalCount !== 1 ? "ambiguous" : !approvalOwnerExact ? "mismatch"
        : approval.status === "pending" && approval.decidedAt === null && approval.consumedAt === null ? "exact_pending" : "other_state"
      const waitBinding = !waitId || waits.length === 0 ? "missing" : waits.length > 1 ? "ambiguous"
        : !wait || !waitOwnerExact || !waitTargetExact ? "mismatch" : "exact"
      const waitState = !waitId || waits.length === 0 ? "missing" : waits.length > 1 ? "ambiguous" : !wait ? "missing"
        : wait.status === "waiting" && wait.resolvedAt === null && wait.consumedAt === null ? "waiting_unconsumed"
          : wait.status === "ready" && wait.resolvedAt instanceof Date && wait.consumedAt instanceof Date
            && wait.resolvedAt.getTime() === wait.consumedAt.getTime() ? "ready_consumed" : "other"
      const settlementReceipt = receipts.length === 0 ? "missing" : receipts.length > 1 ? "multiple"
        : exactReceipt ? "row_shape_matches" : "mismatch"
      return projectPostIntentEventBaselineDiagnostic({ parkRecognition, completedFillerBinding, applicationBinding,
        formBinding, approvalBinding, waitBinding, waitState, settlementReceipt, ownerMatches, attemptMatches })
    } catch {
      return unavailable()
    }
  }

  async function logPostIntentEventBaselineDiagnostic(fill: ReviewedFillWitness, rootTaskId: string) {
    const diagnostic = await beforeDeadline(() => readPostIntentEventBaselineDiagnostic(fill, rootTaskId), Date.now() + 1_500)
      .catch(() => projectPostIntentEventBaselineDiagnostic({}))
    try { console.error(POST_INTENT_EVENT_BASELINE_DIAGNOSTIC_PREFIX + JSON.stringify(diagnostic)) } catch {}
  }

  it("keeps the original reviewed Fill parked while its approved submit intent is held", async () => {
    const queue = applyQueue, turns = turnQueue
    if (!queue || !turns) throw new Error("reviewed_post_intent_queues_unavailable")
    const setupDeadline = Date.now() + 10_000
    const [applyWasPaused, turnWasPaused] = await Promise.all([
      queueOperationBeforeDeadline(queue, () => queue.isPaused(), setupDeadline),
      queueOperationBeforeDeadline(turns, () => turns.isPaused(), setupDeadline),
    ])
    if (turnWasPaused) throw new Error("reviewed_post_intent_turn_queue_already_paused")
    const firstScope = reviewedScopes.length
    let fill: ReviewedFillWitness | undefined
    let originalWakeScope: MultipartWakeScope | undefined
    let postIntentWorker: Child | undefined
    let baseline: FixtureStats | undefined
    let failure: string | undefined
    let parkedDisposition: Awaited<ReturnType<typeof readPostIntentParkedWake>> | "not_checked" = "not_checked"
    let parkedSubstage = "not_entered"
    let parkedSnapshotFacts: { turnStatus: string; waitSuspended: boolean; dependencyResumeEvents: number;
      turnEvents: PostIntentTurnEventCounts; historyMatches: boolean } | null = null
    let stage = "worker_start"
    try {
      await queueOperationBeforeDeadline(queue, () => queue.pause(), Date.now() + 10_000)
      await stopFixture(worker)
      const priorWorkers = await queueOperationBeforeDeadline(queue, () => queue.getWorkersCount(), Date.now() + 10_000)
      if ((worker && !exited(worker)) || priorWorkers !== 0) throw new Error("reviewed_post_intent_worker_not_closed")
      await readReviewedPostIntentDelivery(queue)
      baseline = await requestFixtureStats()
      worker = postIntentWorker = spawnFixture("reviewed-pre-intent-worker", "post-intent")
      await waitLine(postIntentWorker, "WORKER_READY", 90_000)

      stage = "original_fill"
      fill = await witnessReviewedFill("post-intent")
      const { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId, fillerTaskId, fillerAttemptCount } = fill
      const waitItemId = "agent-wait:approval:" + approvalId
      const pending = await pollReviewed("reviewed_post_intent_waiting_fill_missing", () => testDb.agentTurn.findFirst({
        where: { id: fillTurnId, userId, sessionId, executionMode: "canonical_task_graph", status: "waiting_for_approval",
          leaseOwnerId: null, leaseExpiresAt: null, finalResponse: null },
        select: { rootTaskId: true, leaseVersion: true },
      }), 30_000)
      const { rootTaskId } = pending
      if (!rootTaskId) throw new Error("reviewed_post_intent_original_root_missing")
      originalWakeScope = { userId, sessionId, jobId, applicationTaskId, fillTurnId, rootTaskId, approvalId,
        priorLeaseVersion: pending.leaseVersion }
      const before = await pollReviewed("reviewed_post_intent_original_filler_missing", async () => {
        const history = await readReviewedFillHistory({ sessionId, turnId: fillTurnId })
        const filler = history.fillers[0]
        if (history.fillers.length !== 1 || !filler || filler.id !== fillerTaskId || filler.rootTaskId !== rootTaskId
          || filler.parentTaskId !== rootTaskId || filler.taskType !== "application_fill_for_review") {
          throw new Error("reviewed_post_intent_original_filler_unbound")
        }
        return filler.status === "completed" && filler.completedAt && filler.leaseOwner === null && filler.leaseExpiresAt === null
          && filler.interruptRequestedAt === null && filler.attemptCount === fillerAttemptCount && history.steps.length > 0
          && jsonRecord(filler.result)?.status === "filled_for_user_review" ? history : null
      }, 30_000)
      parkedSubstage = "event_baseline"
      stage = "parked"
      let eventBaselineSnapshot: Awaited<ReturnType<typeof readPostIntentParkedSnapshot>>
      try {
        eventBaselineSnapshot = await readPostIntentParkedSnapshot(fill, rootTaskId)
      } catch (error: unknown) {
        await logPostIntentEventBaselineDiagnostic(fill, rootTaskId)
        throw error
      }
      const waitSuspended = eventBaselineSnapshot.waitSuspended
      const dependencyResumeEvents = eventBaselineSnapshot.dependencyResumeEvents
      const eventBaseline = eventBaselineSnapshot.turnEvents
      const eventBaselineProof = { waitSuspended, dependencyResumeEvents, turnEvents: eventBaseline }
      parkedSnapshotFacts = { turnStatus: eventBaselineSnapshot.turn.status, waitSuspended, dependencyResumeEvents,
        turnEvents: eventBaseline, historyMatches: isDeepStrictEqual(eventBaselineSnapshot.history, before) }
      if (eventBaselineSnapshot.turn.status !== "waiting_for_approval" || !isDeepStrictEqual(eventBaselineSnapshot.history, before)
        || !matchesPostIntentTurnEventBaseline(eventBaselineProof)) {
        await logPostIntentEventBaselineDiagnostic(fill, rootTaskId)
        throw new Error("reviewed_post_intent_event_baseline_invalid")
      }

      stage = "approval"
      const holdDeadline = Date.now() + 10_000
      await queueOperationBeforeDeadline(turns, () => turns.pause(), holdDeadline)
      if (!await queueOperationBeforeDeadline(turns, () => turns.isPaused(), holdDeadline)
        || !await queueOperationBeforeDeadline(queue, () => queue.isPaused(), holdDeadline)) {
        throw new Error("reviewed_post_intent_queues_not_held")
      }
      const [{ GET }, { POST }] = await Promise.all([
        import("@/app/api/agent/sessions/[id]/approvals/[approvalId]/route"), import("@/app/api/agent/sessions/[id]/actions/route"),
      ])
      const token = await signedBearer(userId), prefix = "/api/agent/sessions/" + sessionId
      const receipt = await GET(apiRequest(prefix + "/approvals/" + approvalId, token, "GET"), {
        params: Promise.resolve({ id: sessionId, approvalId }),
      })
      const nonce = receipt.status === 200 ? jsonString(await jsonResponse(receipt), "receiptNonce") : null
      if (!nonce) throw new Error("reviewed_post_intent_receipt_unavailable")
      const approved = await POST(apiRequest(prefix + "/actions", token, "POST", {
        type: "approval_response", approvalId, decision: "approved", receiptNonce: nonce,
      }), { params: Promise.resolve({ id: sessionId }) })
      if (approved.status !== 200 || multipartApprovalProjection(await jsonResponse(approved)) !== "completed") {
        throw new Error("reviewed_post_intent_approval_unconfirmed")
      }
      const authorized = await readReviewedPostIntentAuthorization(fill)
      if (authorized.outbox.publishedAt !== null || authorized.outbox.attemptCount !== 0) {
        throw new Error("reviewed_post_intent_unexpected_publish")
      }

      stage = "publish"
      await readReviewedPostIntentDelivery(queue)
      // The publisher defers on pause. Let it publish while the only fixture mode cannot run Apply.
      try {
        if (exited(postIntentWorker) || !await queueOperationBeforeDeadline(queue, () => queue.isPaused(), Date.now() + 10_000)) {
          throw new Error("reviewed_post_intent_publish_unavailable")
        }
        await queueOperationBeforeDeadline(queue, () => queue.resume(), Date.now() + 10_000)
        await pollReviewed("reviewed_post_intent_publish_timeout", async () => {
          const [current, delivery] = await Promise.all([
            testDb.agentOutbox.findUnique({ where: { id: authorized.outbox.id },
              select: { publishedAt: true, attemptCount: true, lastError: true, payload: true } }),
            readReviewedPostIntentDelivery(queue, authorized.delivery),
          ])
          if (!current || current.lastError !== null || !isDeepStrictEqual(current.payload, authorized.outbox.payload)) {
            throw new Error("reviewed_post_intent_publish_conflict")
          }
          return current.publishedAt && current.attemptCount === 1 && delivery ? true : null
        }, 30_000)
      } finally { await queueOperationBeforeDeadline(queue, () => queue.pause(), Date.now() + 10_000) }

      stage = "parked"
      parkedSubstage = "consumer_ready"
      if (exited(postIntentWorker) || !postIntentWorker.lines.includes("REVIEWED_WAKEUP_CONSUMER_READY")) {
        throw new Error("reviewed_post_intent_consumer_unavailable")
      }
      parkedSubstage = "checkpoint_read"
      let checkpointBefore = await reviewedWakeupCheckpoint(userId, sessionId, fillTurnId, waitItemId)
      const readHeldWakeState = (checkpoint: typeof checkpointBefore): PostIntentHeldWakeState | null => {
        if (!checkpoint.snapshotAvailable) return null
        const { turn, wait, wakeup, dispatch, queue: turnJob } = checkpoint
        if (!turn || !wakeup || !dispatch || !turnJob || turn.leaseVersion !== pending.leaseVersion || turn.leased
          || wakeup.eventCount !== 1 || wait?.status !== "completed" || wait.decision !== "approved"
          || wakeup.outbox?.lastError !== null || dispatch.lastError !== null
          || turnJob.paused !== true || turnJob.failureCategory !== null) return null
        if (turn.status === "waiting_for_approval" && wakeup.nextRevision === turn.revision
          && wakeup.outbox.published === false && wakeup.outbox.attemptCount === 0
          && dispatch.published === true && turnJob.exactJob === true && turnJob.state === "completed"
          && turnJob.attemptsStarted === 1 && turnJob.attemptsMade === 1) return "pending"
        const resumedTurn = turn.status === "queued" && wakeup.nextRevision !== null && wakeup.nextRevision + 1 === turn.revision
          && wakeup.outbox.published === true && wakeup.outbox.attemptCount === 1 && dispatch.wakeupOwned === true
        if (resumedTurn && dispatch.published === false && dispatch.attemptCount === 2
          && turnJob.generation === dispatch.attemptCount && turnJob.exactJob === false && turnJob.state === "missing"
          && turnJob.attemptsStarted === null && turnJob.attemptsMade === null) return "dispatch_pending"
        if (resumedTurn && dispatch.published === true && dispatch.attemptCount === 3 && turnJob.generation === 2
          && (turnJob.state === "waiting" || turnJob.state === "paused")
          && turnJob.exactJob === true && turnJob.attemptsStarted === 0 && turnJob.attemptsMade === 0) return "published"
        return null
      }
      const dispositionMatchesState = (state: PostIntentHeldWakeState, disposition: typeof parkedDisposition): boolean =>
        state === "pending" ? disposition === "approved_resume" : disposition === "resumed_queued"
      const canAdvanceHeldState = (from: PostIntentHeldWakeState, to: PostIntentHeldWakeState | null): to is PostIntentHeldWakeState =>
        from === "pending" ? to === "dispatch_pending" || to === "published"
          : from === "dispatch_pending" && to === "published"
      const initialHeldWakeState = readHeldWakeState(checkpointBefore)
      if (!initialHeldWakeState) throw new Error("reviewed_post_intent_wake_not_held")
      let heldWakeState: PostIntentHeldWakeState = initialHeldWakeState
      const currentHeldWakeState = (): PostIntentHeldWakeState => heldWakeState
      parkedSubstage = "initial_snapshot"
      const readHeldSnapshot = async () => {
        for (let attempt = 0; attempt < 3; attempt++) {
          const snapshot = await readPostIntentParkedSnapshot(fill!, rootTaskId)
          const currentWaitSuspended = snapshot.waitSuspended
          parkedSnapshotFacts = { turnStatus: snapshot.turn.status, waitSuspended: currentWaitSuspended,
            dependencyResumeEvents: snapshot.dependencyResumeEvents, turnEvents: snapshot.turnEvents,
            historyMatches: isDeepStrictEqual(snapshot.history, before) }
          const expectedStatus = heldWakeState === "pending" ? "waiting_for_approval" : "queued"
          if (snapshot.turn.status === expectedStatus && isDeepStrictEqual(snapshot.history, before)
            && currentWaitSuspended === waitSuspended && snapshot.dependencyResumeEvents === dependencyResumeEvents
            && matchesPostIntentTurnEventCounts(heldWakeState, eventBaselineProof, snapshot.turnEvents)) return snapshot
          const checkpoint = await reviewedWakeupCheckpoint(userId, sessionId, fillTurnId, waitItemId)
          const nextState = readHeldWakeState(checkpoint)
          if (!canAdvanceHeldState(heldWakeState, nextState)) {
            throw new Error("reviewed_post_intent_history_changed")
          }
          checkpointBefore = checkpoint
          heldWakeState = nextState
        }
        throw new Error("reviewed_post_intent_history_changed")
      }
      const stableParkedSnapshot = (snapshot: Awaited<ReturnType<typeof readPostIntentParkedSnapshot>>) => {
        const turn = Object.fromEntries(Object.entries(snapshot.turn).filter(([key]) => key !== "status" && key !== "revision"))
        return { turn, root: snapshot.root, filler: snapshot.filler, wait: snapshot.wait,
          receipt: snapshot.receipt, history: snapshot.history, turnEvents: snapshot.turnEvents,
          dependencyResumeEvents: snapshot.dependencyResumeEvents }
      }
      let heldSnapshot = await readHeldSnapshot()
      const alignWakeProof = async () => {
        parkedSubstage = "wake_proof"
        for (let attempt = 0; attempt < 3; attempt++) {
          parkedDisposition = await readPostIntentParkedWake(originalWakeScope!)
          if (dispositionMatchesState(heldWakeState!, parkedDisposition)) return
          const checkpoint = await reviewedWakeupCheckpoint(userId, sessionId, fillTurnId, waitItemId)
          const nextState = readHeldWakeState(checkpoint)
          if (!canAdvanceHeldState(heldWakeState!, nextState)) {
            throw new Error("reviewed_post_intent_disposition_not_aligned")
          }
          checkpointBefore = checkpoint
          heldWakeState = nextState
          heldSnapshot = await readHeldSnapshot()
        }
        throw new Error("reviewed_post_intent_disposition_not_aligned")
      }
      await alignWakeProof()
      parkedSubstage = "observe_held_state"
      const observationEndsAt = Date.now() + 30_000
      while (Date.now() < observationEndsAt) {
        await delay(Math.min(1_000, observationEndsAt - Date.now()))
        if (exited(postIntentWorker)) throw new Error("reviewed_post_intent_consumer_exited")
        const checkpoint = await reviewedWakeupCheckpoint(userId, sessionId, fillTurnId, waitItemId)
        if (!isDeepStrictEqual(checkpoint, checkpointBefore)) {
          const nextState = readHeldWakeState(checkpoint)
          if (!canAdvanceHeldState(heldWakeState, nextState)) {
            throw new Error("reviewed_post_intent_wake_changed")
          }
          checkpointBefore = checkpoint
          heldWakeState = nextState
          heldSnapshot = await readHeldSnapshot()
          continue
        }
      }
      if (heldWakeState === "dispatch_pending") {
        parkedSubstage = "await_dispatch_publication"
        const checkpoint = await reviewedWakeupCheckpoint(userId, sessionId, fillTurnId, waitItemId)
        const nextState = readHeldWakeState(checkpoint)
        if (nextState !== "published") throw new Error("reviewed_post_intent_dispatch_not_published")
        checkpointBefore = checkpoint
        heldWakeState = nextState
        heldSnapshot = await readHeldSnapshot()
      }
      parkedSubstage = "final_wake_proof"
      await alignWakeProof()
      parkedSubstage = "final_snapshot"
      const stateBeforeFinalSnapshot = heldWakeState
      const finalHeldSnapshot = await readHeldSnapshot()
      if (!isDeepStrictEqual(stableParkedSnapshot(finalHeldSnapshot), stableParkedSnapshot(heldSnapshot))) {
        throw new Error("reviewed_post_intent_parked_snapshot_changed")
      }
      if (heldWakeState !== stateBeforeFinalSnapshot) {
        heldSnapshot = finalHeldSnapshot
        await alignWakeProof()
        if (!isDeepStrictEqual(stableParkedSnapshot(await readHeldSnapshot()), stableParkedSnapshot(heldSnapshot))) {
          throw new Error("reviewed_post_intent_parked_snapshot_changed")
        }
      }
      if (currentHeldWakeState() === "dispatch_pending") throw new Error("reviewed_post_intent_dispatch_not_published")
      parkedSubstage = "final_parked_checks"
      const parkDeadline = Date.now() + 10_000
      const [parked, session, delivery, applyParked, turnParked] = await Promise.all([
        readReviewedPostIntentAuthorization(fill),
        testDb.agentSession.findFirst({ where: { id: sessionId, userId, source: "application_full_loop" },
          select: { status: true, completedAt: true } }),
        readReviewedPostIntentDelivery(queue, authorized.delivery),
        queueOperationBeforeDeadline(queue, () => queue.isPaused(), parkDeadline),
        queueOperationBeforeDeadline(turns, () => turns.isPaused(), parkDeadline),
      ])
      if (session?.status !== "running" || session.completedAt !== null || !parked.outbox.publishedAt
        || parked.outbox.attemptCount !== 1 || parked.outbox.id !== authorized.outbox.id
        || !isDeepStrictEqual(parked.approval, authorized.approval) || !isDeepStrictEqual(parked.delivery, authorized.delivery)
        || !delivery || !applyParked || !turnParked || exited(postIntentWorker)) {
        throw new Error("reviewed_post_intent_running_scope_unverified")
      }
      await assertReviewedPostIntentNoSubmission(baseline)

      stage = "parked_unchanged"
      const after = await readReviewedPostIntentAuthorization(fill)
      if (!isDeepStrictEqual(after, parked)
        || !await queueOperationBeforeDeadline(queue, () => queue.isPaused(), Date.now() + 10_000)
        || !await readReviewedPostIntentDelivery(queue, parked.delivery)) {
        throw new Error("reviewed_post_intent_parked_submission_changed")
      }
      await assertReviewedPostIntentNoSubmission(baseline)
    } catch {
      failure = "reviewed_post_intent_" + stage + "_failed"
      if (stage === "parked") failure += "; substage=" + parkedSubstage + "; disposition=" + parkedDisposition
      if (stage === "parked" && parkedSnapshotFacts) failure += "; snapshot=" + JSON.stringify(parkedSnapshotFacts)
      if (originalWakeScope && (stage === "parked" || stage === "terminal")) {
        const { userId, sessionId, fillTurnId, approvalId } = originalWakeScope
        const [safeCheckpoint, originalWakeLane] = await Promise.all([
          beforeDeadline(
            () => reviewedWakeupCheckpoint(userId, sessionId, fillTurnId, "agent-wait:approval:" + approvalId), Date.now() + 2_000,
          ).catch(() => ({ snapshotAvailable: false })),
          captureMultipartOriginalWakeLane(originalWakeScope),
        ])
        failure += "; safe checkpoint=" + JSON.stringify(safeCheckpoint)
        failure += "; original wake lane=" + JSON.stringify(originalWakeLane)
      }
    } finally {
      let cleanupStage = "queue_pause"
      try {
        const pauseDeadline = Date.now() + 10_000
        const pauses = await Promise.allSettled([
          queueOperationBeforeDeadline(queue, () => queue.pause(), pauseDeadline),
          queueOperationBeforeDeadline(turns, () => turns.pause(), pauseDeadline),
        ])
        cleanupStage = "worker_exit"
        const shutdownFailure = postIntentWorker ? await stopReviewedPreIntentFixture(postIntentWorker) : null
        if (shutdownFailure) {
          cleanupStage = shutdownFailure
          throw new Error("reviewed_post_intent_worker_quiescence_unconfirmed")
        }
        if ((worker && !exited(worker))
          || await queueOperationBeforeDeadline(queue, () => queue.getWorkersCount(), Date.now() + 10_000) !== 0) {
          throw new Error("reviewed_post_intent_cleanup_worker_unconfirmed")
        }
        cleanupStage = "queue_pause"
        if (pauses.some(result => result.status === "rejected")) throw new Error("reviewed_post_intent_cleanup_pause_unconfirmed")
        cleanupStage = "scoped_work"
        const scopes = reviewedScopes.slice(firstScope), scope = scopes[0]
        if (scopes.length > 1 || (scope && scope.userId !== postIntentCandidate.userId)
          || (fill && (!scope || scope.userId !== fill.userId || scope.sessionId !== fill.sessionId || scope.jobId !== fill.jobId))) {
          throw new Error("reviewed_post_intent_cleanup_scope_invalid")
        }
        if (scope) await clearReviewedPreIntentWork(queue, scope, fill)
        await readReviewedPostIntentDelivery(queue)
        cleanupStage = "submission_requests"
        if (!baseline) throw new Error("reviewed_post_intent_submission_baseline_missing")
        await assertReviewedPostIntentNoSubmission(baseline)
        cleanupStage = "dequeue"
        const restoreDeadline = Date.now() + 10_000
        await queueOperationBeforeDeadline(turns, () => turns.resume(), restoreDeadline)
        if (!applyWasPaused) await queueOperationBeforeDeadline(queue, () => queue.resume(), restoreDeadline)
      } catch {
        const cleanupFailure = "reviewed_post_intent_cleanup_" + cleanupStage + "_failed"
        if (!failure) failure = cleanupFailure
        else console.error(cleanupFailure)
      }
    }
    if (failure) throw new Error(failure)
  }, 300_000)


  it("recovers one Workbench enqueue across an original approval cut and a restarted publisher with a lost ACK", async () => {
    if (!applyQueue) throw new Error("workbench_submit_recovery_apply_queue_unavailable")
    const queue = applyQueue
    checkTlsAndIsolation()
    const firstScope = reviewedScopes.length, applyWasPaused = await queue.isPaused()
    let approvedFill: ReviewedFillWitness | undefined
    let publisher: Child | undefined
    let transport: Awaited<ReturnType<typeof openWorkbenchSubmitEnqueueRestartSocket>> | undefined
    let roles: Awaited<ReturnType<typeof provisionWorkbenchRestartRoles>> | undefined
    let recoveryDb: PrismaClient | undefined
    let restoreRecovery: (() => void) | undefined
    let stage = "apply_queue_setup"
    let failure: Error | undefined
    try {
      await queueOperationBeforeDeadline(queue, () => queue.pause(), Date.now() + 10_000)
      stage = "reviewed_fill_worker"
      await stopFixture(worker)
      const originalWorker = spawnFixture("reviewed-pre-intent-worker", "submit-recovery")
      worker = originalWorker
      await waitLine(originalWorker, "WORKER_READY", 90_000)

      stage = "reviewed_fill"
      const fill = approvedFill = await witnessReviewedFill("submit-recovery")
      const { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId } = fill
      const turnWhere = { id: fillTurnId, userId, sessionId }
      const waitId = "agent-wait:approval:" + approvalId
      const toolCallId = "application-submit:" + applicationTaskId
      const actionsPath = "/api/agent/sessions/" + sessionId + "/actions"
      stage = "reviewed_fill_quiescence"
      if (worker !== originalWorker || exited(originalWorker)) throw new Error("workbench_submit_recovery_fill_worker_missing")
      const isolationError = "workbench_submit_recovery_apply_isolation_unconfirmed"
      const shutdownFailure = await stopReviewedPreIntentFixture(originalWorker)
      if (shutdownFailure) {
        stage = "reviewed_fill_quiescence_" + shutdownFailure
        throw new Error(isolationError)
      }
      stage = "apply_worker_exit"
      if (originalWorker.exitCode !== 0) throw new Error(isolationError)
      worker = undefined

      const isolationDeadline = Date.now() + 10_000
      stage = "apply_queue_pause"
      if (!await queueOperationBeforeDeadline(queue, () => queue.isPaused(), isolationDeadline)) throw new Error(isolationError)
      stage = "apply_worker_count"
      if (await queueOperationBeforeDeadline(queue, () => queue.getWorkersCount(), isolationDeadline) !== 0) throw new Error(isolationError)

      stage = "receipt"
      const [legacy, autoApply, handoffs, { GET }, { POST }] = await Promise.all([
        import("@/lib/agent/approval/legacy-receipt"), import("@/lib/auto-apply"),
        import("@/lib/agent/approval/workbench-submit-enqueue-handoff"),
        import("@/app/api/agent/sessions/[id]/approvals/[approvalId]/route"),
        import("@/app/api/agent/sessions/[id]/actions/route"),
      ])
      const pending = await testDb.agentTurn.findUniqueOrThrow({ where: turnWhere,
        select: { revision: true, rootTaskId: true, status: true, leaseOwnerId: true, input: true } })
      if (pending.status !== "waiting_for_approval" || !pending.rootTaskId || pending.leaseOwnerId !== null) {
        throw new Error("workbench_submit_recovery_wait_unavailable")
      }
      const token = await signedBearer(userId)
      const issued = await GET(apiRequest("/api/agent/sessions/" + sessionId + "/approvals/" + approvalId, token, "GET"), {
        params: Promise.resolve({ id: sessionId, approvalId }),
      })
      const nonce = issued.status === 200 ? jsonString(await jsonResponse(issued), "receiptNonce") : undefined
      if (!nonce) throw new Error("workbench_submit_recovery_receipt_unavailable")

      const browserBefore = await requestFixtureStats()
      const browserFingerprint = (stats: FixtureStats) => [
        stats.submitCount, stats.reviewedSubmitCount, stats.deniedBrowserWriteCount, stats.reviewedReceiverRequestCount,
        stats.reviewedReceiverAcceptedCount, stats.reviewedReceiverReceiptCount, stats.reviewedGetCount,
        stats.reviewedMaterialExactCount, stats.blocked.length,
        stats.requests.filter(request => request.startsWith("POST /example")).length,
      ]
      let approvedFingerprint: string | undefined, enqueuedFingerprint: string | undefined
      let roleChecks = 0, foregroundCalls = 0
      let receive: ((request: Request) => Promise<Response>) | undefined

      async function readCommit(phase: "approval" | "recovery") {
        const [turn, approval, wait, decisions, receipts, task, job, events, outboxes, typedAttempts, reservations, lockedQueue, scopedJobs, stats] =
          await Promise.all([
            testDb.agentTurn.findUniqueOrThrow({ where: turnWhere, select: { status: true, rootTaskId: true, revision: true, input: true } }),
            testDb.agentApproval.findFirstOrThrow({ where: { id: approvalId, userId, sessionId, jobId, turnId: fillTurnId,
              taskId: applicationTaskId, type: "submit_application" }, select: { status: true, consumedAt: true, scopeHash: true,
              decidedAt: true, revision: true, toolCallId: true } }),
            testDb.agentItem.findFirstOrThrow({ where: { id: waitId, sessionId, turnId: fillTurnId, type: "approval_request" },
              select: { status: true, revision: true, completedAt: true, content: true } }),
            testDb.agentEvent.findMany({ where: { sessionId, turnId: fillTurnId, type: "approval.resolved" }, take: 2 }),
            testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: handoffs.WORKBENCH_SUBMIT_ENQUEUE_HANDOFF_TOPIC }, take: 2 }),
            testDb.applicationTask.findFirstOrThrow({ where: { id: applicationTaskId, userId, sessionId, jobId, fillTurnId,
              fillTurnSessionId: sessionId, fillTurnUserId: userId }, select: { status: true, checkpoint: true, workerTaskId: true, question: true } }),
            testDb.job.findFirstOrThrow({ where: { id: jobId, userId }, select: { status: true, workflowState: true, appliedAt: true } }),
            testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId, type: { in: [
              "submission_queued", "submission_execution_started", "submission_execution_settled", "submission_evidence_recorded",
            ] } }, take: 2, select: { id: true, type: true, actor: true, data: true } }),
            testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: "application.submit.dispatch" }, take: 2 }),
            testDb.submissionAttempt.count({ where: { OR: [{ receiptId: approvalId }, { userId, jobId }] } }),
            testDb.agentActionReservation.count({ where: { OR: [{ approvalId }, { userId, sessionId, turnId: fillTurnId }] } }),
            queue.isPaused(), submitQueueJobs(), requestFixtureStats(),
          ])
        const receipt = receipts[0], decision = decisions[0], approvedTurnRevision = pending.revision + 1
        const handoff = handoffs.parseWorkbenchSubmitEnqueueHandoff(receipt?.payload)
        const waitContent = jsonRecord(wait.content)
        if (!handoff || receipts.length !== 1 || !decision || decisions.length !== 1 || !approval.scopeHash
          || !approval.decidedAt || approval.status !== "approved" || approval.consumedAt !== null || approval.toolCallId !== toolCallId
          || approval.revision + 2 !== approvedTurnRevision || turn.status !== "waiting_for_approval" || turn.revision !== approvedTurnRevision
          || turn.rootTaskId !== pending.rootTaskId || !isDeepStrictEqual(turn.input, pending.input)
          || handoff.userId !== userId || handoff.sessionId !== sessionId || handoff.fillTurnId !== fillTurnId
          || handoff.applicationTaskId !== applicationTaskId || handoff.jobId !== jobId || handoff.approvalId !== approvalId
          || handoff.decisionEventId !== decision.id || handoff.scopeHash !== approval.scopeHash || handoff.approvedTurnRevision !== approvedTurnRevision
          || wait.status !== "completed" || wait.revision !== 1 || !wait.completedAt || waitContent?.approvalId !== approvalId
          || waitContent.decision !== "approved" || waitContent.toolCallId !== toolCallId || waitContent.responseAvailable !== true
          || waitContent.action !== "submit_application" || waitContent.receiptRevision !== approval.revision
          || waitContent.scopeHash !== approval.scopeHash || waitContent.respondedAt !== approval.decidedAt.toISOString()
          || !handoffs.matchesWorkbenchSubmitEnqueueDecision(decision, { ...handoff, toolCallId })) {
          throw new Error("workbench_submit_recovery_decision_unconfirmed")
        }
        const identity = handoffs.workbenchSubmitEnqueueHandoffIdentity(handoff)
        if (!receipt || receipt.id !== identity.id || receipt.idempotencyKey !== identity.idempotencyKey
          || receipt.topic !== identity.topic || receipt.aggregateId !== identity.aggregateId || receipt.attemptCount !== 0 || receipt.lastError !== null
          || !lockedQueue || await queue.getWorkersCount() !== 0 || typedAttempts !== 0 || reservations !== 0 || foregroundCalls !== 0
          || scopedJobs.some(entry => jsonString(entry.data, "applicationTaskId") === applicationTaskId)
          || !isDeepStrictEqual(browserFingerprint(stats), browserFingerprint(browserBefore))) {
          throw new Error("workbench_submit_recovery_external_execution_or_identity_unconfirmed")
        }
        const approvalProof = createHash("sha256").update(JSON.stringify([approval, wait, receipt.id, receipt.createdAt, handoff, decision.id, decision.sequence.toString()])).digest("hex")
        if (phase === "approval") {
          if (receipt.publishedAt !== null || task.status !== "waiting_for_authorization" || task.checkpoint !== "form_filled"
            || task.workerTaskId !== null || task.question !== null || job.status !== "saved" || job.workflowState !== "ready_to_apply"
            || job.appliedAt !== null || events.length !== 0 || outboxes.length !== 0) {
            throw new Error("workbench_submit_recovery_pre_enqueue_unconfirmed")
          }
          const committed = await testDb.$queryRaw<Array<{ same: boolean }>>(Prisma.sql`
            SELECT (approval.xmin = wait.xmin AND wait.xmin = decision.xmin AND decision.xmin = handoff.xmin) AS same
            FROM "agent_approvals" AS approval
            JOIN "agent_items" AS wait ON wait."id" = ${waitId}
            JOIN "agent_events" AS decision ON decision."id" = ${decision.id}
            JOIN "agent_outbox" AS handoff ON handoff."id" = ${receipt.id}
            WHERE approval."id" = ${approvalId}
          `)
          if (committed.length !== 1 || committed[0]?.same !== true) throw new Error("workbench_submit_recovery_approval_atomicity_unconfirmed")
          approvedFingerprint = approvalProof
          return
        }
        const event = events[0], dispatch = outboxes[0], workerTaskId = task.workerTaskId
        if (!receipt.publishedAt || approvedFingerprint !== approvalProof || !workerTaskId || !dispatch || outboxes.length !== 1
          || dispatch.publishedAt !== null || dispatch.attemptCount !== 0 || dispatch.lastError !== null
          || task.status !== "filling" || task.checkpoint !== "submission_authorized" || task.question !== null
          || job.status !== "saved" || job.workflowState !== "queued" || job.appliedAt !== null
          || !event || events.length !== 1 || event.type !== "submission_queued" || event.actor !== "user"
          || !isDeepStrictEqual(event.data, { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId,
            receiptId: approvalId, constraintHash: approval.scopeHash, workerTaskId })
          || !await matchesReviewedPreIntentSubmitOutbox(dispatch, { userId, sessionId, jobId, applicationTaskId, fillTurnId,
            receiptId: approvalId, constraintHash: approval.scopeHash }, workerTaskId)
          || await queue.getJob(workerTaskId) !== undefined || roleChecks !== 2) {
          throw new Error("workbench_submit_recovery_enqueue_commit_unconfirmed")
        }
        const committed = await testDb.$queryRaw<Array<{ same: boolean }>>(Prisma.sql`
          SELECT (task.xmin = job.xmin AND job.xmin = event.xmin AND event.xmin = dispatch.xmin
            AND dispatch.xmin = handoff.xmin) AS same
          FROM "application_tasks" AS task
          JOIN "Job" AS job ON job."id" = ${jobId}
          JOIN "application_task_events" AS event ON event."id" = ${event.id}
          JOIN "agent_outbox" AS dispatch ON dispatch."id" = ${dispatch.id}
          JOIN "agent_outbox" AS handoff ON handoff."id" = ${receipt.id}
          WHERE task."id" = ${applicationTaskId}
        `)
        if (committed.length !== 1 || committed[0]?.same !== true) throw new Error("workbench_submit_recovery_enqueue_atomicity_unconfirmed")
        const fingerprint = createHash("sha256").update(JSON.stringify([receipt.publishedAt, task, job, event.id, dispatch.id, dispatch.createdAt])).digest("hex")
        if (enqueuedFingerprint && enqueuedFingerprint !== fingerprint) throw new Error("workbench_submit_recovery_enqueue_identity_changed")
        enqueuedFingerprint = fingerprint
      }
      const witness = createWorkbenchSubmitEnqueueRestartWitness({
        actionPath: actionsPath,
        approve: request => POST(new NextRequest(request), { params: Promise.resolve({ id: sessionId }) }),
        receive: request => {
          if (!receive) throw new Error("workbench_submit_recovery_receiver_unavailable")
          return receive(request)
        },
        observeCommit: readCommit,
      })
      stage = "approval_commit_cut"
      transport = await openWorkbenchSubmitEnqueueRestartSocket(workbenchRecoverySocket, witness)
      const capability = handoffs.createWorkbenchSubmitEnqueueCapability()
      const resolveApproval = legacy.resolveWorkbenchApprovalAtRevision
      const approved = vi.spyOn(legacy, "resolveWorkbenchApprovalAtRevision").mockImplementation(async (db, input, signal) => {
        if (!witness.activeApproval()) return resolveApproval(db, input, signal)
        if (input.userId !== userId || input.sessionId !== sessionId || input.approval.id !== approvalId || input.approval.jobId !== jobId
          || input.expectedTurnId !== fillTurnId || input.expectedRevision !== pending.revision || input.decision !== "approved" || signal !== undefined) {
          throw new Error("workbench_submit_recovery_approval_scope_conflict")
        }
        const resolved = await resolveApproval(db, input, capability)
        if (resolved.disposition !== "canonical_wait" || resolved.result.disposition !== "resolved") {
          throw new Error("workbench_submit_recovery_approval_commit_unavailable")
        }
        return witness.approvalCommitted()
      })
      const ordinaryQueue = autoApply.queueAutonomousApplication
      const foreground = vi.spyOn(autoApply, "queueAutonomousApplication").mockImplementation(async input => {
        if (input.applicationTaskId !== applicationTaskId || input.userId !== userId || input.sessionId !== sessionId) return ordinaryQueue(input)
        foregroundCalls += 1
        throw new Error("workbench_submit_recovery_foreground_enqueue_reached")
      })
      try {
        await postWorkbenchApprovalExpectingCut({ socketPath: workbenchRecoverySocket, path: actionsPath, bearer: token, body: {
          type: "approval_response", approvalId, decision: "approved", receiptNonce: nonce,
          expectedTurnId: fillTurnId, expectedRevision: pending.revision,
        } })
        await transport.join()
        expect(witness.snapshot()).toEqual({ approvals: 1, deliveries: 0, browserAckDropped: true, publisherAckDropped: false })
        console.log("WORKBENCH_SUBMIT_RECOVERY_APPROVAL_COMMITTED_AND_CUT")
      } finally {
        approved.mockRestore()
        foreground.mockRestore()
      }

      stage = "restricted_receiver"
      roles = await provisionWorkbenchRestartRoles(testDb, databaseUrl, fill)
      recoveryDb = new PrismaClient({ datasources: { db: { url: roles.webPgUrl } } })
      const prisma = globalThis as typeof globalThis & { prisma?: PrismaClient }
      const priorPrisma = prisma.prisma
      const runtimeMode = process.env.RLS_RUNTIME_MODE, candidateRole = process.env.RLS_CANDIDATE_ROLE
      const restoreVariable = (name: string, value: string | undefined) => {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      const restricted = roles
      let restoreProbe: (() => void) | undefined
      restoreRecovery = () => {
        restoreProbe?.()
        if (priorPrisma === undefined) delete prisma.prisma
        else prisma.prisma = priorPrisma
        restoreVariable("RLS_RUNTIME_MODE", runtimeMode)
        restoreVariable("RLS_CANDIDATE_ROLE", candidateRole)
        vi.resetModules()
      }
      // Evaluate the real Web receiver and its runtime client under a separate limited LOGIN.
      vi.resetModules()
      prisma.prisma = recoveryDb
      process.env.RLS_RUNTIME_MODE = "on"
      process.env.RLS_CANDIDATE_ROLE = restricted.webRole
      const tenant = await import("@/lib/db/tenant-context")
      const withTenant = tenant.withTenantContext
      const transactionProbe = vi.spyOn(tenant, "withTenantContext").mockImplementation((owner, callback) => withTenant(owner, async tx => {
        if (owner !== userId) throw new Error("workbench_submit_recovery_web_owner_conflict")
        await restricted.assertWebTransaction(tx)
        roleChecks += 1
        return callback(tx)
      }))
      restoreProbe = () => transactionProbe.mockRestore()
      const secret = process.env.AGENT_WORKER_SECRET
      if (!secret) throw new Error("workbench_submit_recovery_secret_unavailable")
      const { createWorkbenchSubmitEnqueueReceiver } = await import("@/lib/agent/approval/workbench-submit-enqueue-receiver")
      receive = createWorkbenchSubmitEnqueueReceiver({ secret })

      stage = "publisher_ready"
      const publisherScope = { ownerId: userId, pgUrl: restricted.publisherPgUrl }
      publisher = spawnFixture("workbench-submit-recovery-publisher", "pre-intent", publisherScope)
      await waitLine(publisher, WORKBENCH_SUBMIT_RECOVERY_READY)
      stage = "publisher_scan"
      await waitLine(publisher, WORKBENCH_SUBMIT_RECOVERY_SCAN)
      stage = "publisher_commit_cut"
      await pollReviewed("workbench_submit_recovery_publisher_cut_missing", async () => {
        transport!.check()
        if (!publisher || exited(publisher)) throw new Error("workbench_submit_recovery_publisher_inactive")
        return witness.snapshot().publisherAckDropped ? true : null
      }, 30_000)
      await transport.join()
      await stopFixture(publisher)
      if (publisher.exitCode !== 0) throw new Error("workbench_submit_recovery_publisher_stop_unconfirmed")
      console.log("WORKBENCH_SUBMIT_RECOVERY_RESTRICTED_ENQUEUE_COMMITTED_AND_CUT")

      stage = "restart_ready"
      publisher = spawnFixture("workbench-submit-recovery-publisher", "pre-intent", publisherScope)
      await waitLine(publisher, WORKBENCH_SUBMIT_RECOVERY_READY)
      stage = "restart_owner_scan_empty"
      await waitLine(publisher, WORKBENCH_SUBMIT_RECOVERY_SCAN_EMPTY)
      await stopFixture(publisher)
      if (publisher.exitCode !== 0) throw new Error("workbench_submit_recovery_publisher_restart_stop_unconfirmed")
      await transport.join()
      expect(witness.snapshot()).toEqual({ approvals: 1, deliveries: 1, browserAckDropped: true, publisherAckDropped: true })
      await readCommit("recovery")
      console.log("WORKBENCH_SUBMIT_RECOVERY_RESTART_VERIFIED")
    } catch (error) {
      const detail = error instanceof Error && /^workbench_submit_recovery_[a-z_]+$/.test(error.message) ? " " + error.message : ""
      failure = new Error("workbench_submit_recovery_fixture_failed " + stage + detail)
    } finally {
      let cleanupFailure: string | undefined
      const cleanup = async (label: string, action: () => void | Promise<void>) => {
        try { await action() }
        catch { cleanupFailure ??= label }
      }
      await cleanup("publisher", () => stopFixture(publisher))
      await cleanup("socket", () => transport?.close())
      await cleanup("receiver", async () => {
        restoreRecovery?.()
        await recoveryDb?.$disconnect()
      })
      await cleanup("roles", () => roles?.close())
      await cleanup("scope", async () => {
        await queue.pause()
        await stopFixture(worker)
        worker = undefined
        const scopes = reviewedScopes.slice(firstScope), scope = scopes[0]
        if (scopes.length > 1 || (scope && scope.userId !== submitRecoveryCandidate.userId)) {
          throw new Error("workbench_submit_recovery_cleanup_scope_unconfirmed")
        }
        if (scope) await clearReviewedPreIntentWork(queue, scope, approvedFill)
        if (!applyWasPaused) await queue.resume()
      })
      if (cleanupFailure) {
        const message = "workbench_submit_recovery_cleanup_failed " + cleanupFailure
        if (!failure) failure = new Error(message)
        else console.error(message)
      }
    }
    if (failure) throw failure
  }, 300_000)

  async function witnessBrowserContainment() {
    if (!site?.stdin) throw new Error("reviewed_browser_containment_site_unavailable")
    const before = await requestFixtureStats()
    if (reviewedBrowserContained) {
      expect(before).toMatchObject({ reviewedBrowserWritesSealed: true, blocked: [] })
      return
    }
    expect(before).toMatchObject({ reviewedBrowserWritesSealed: false, deniedBrowserWriteCount: 0,
      reviewedReceiverRequestCount: 0, blocked: [] })
    // Keep write denial latched through teardown, after the existing submission witnesses.
    site.stdin.write("seal-reviewed-browser-writes\n")
    await waitLine(site, "REVIEWED_BROWSER_WRITES_SEALED")
    const probe = spawnFixture("reviewed-browser-probe")
    try {
      await waitLine(probe, "REVIEWED_BROWSER_NATIVE_POST_DENIED", 60_000)
      expect(await waitExit(probe, 10_000)).toBe(true)
      expect(probe.exitCode).toBe(0)
      const after = await requestFixtureStats()
      expect(after.reviewedBrowserWritesSealed).toBe(true)
      expect({ denied: after.deniedBrowserWriteCount - before.deniedBrowserWriteCount,
        receiverRequests: after.reviewedReceiverRequestCount - before.reviewedReceiverRequestCount,
        receiverAccepted: after.reviewedReceiverAcceptedCount - before.reviewedReceiverAcceptedCount,
        receiverReceipts: after.reviewedReceiverReceiptCount - before.reviewedReceiverReceiptCount })
        .toEqual({ denied: 1, receiverRequests: 0, receiverAccepted: 0, receiverReceipts: 0 })
      expect({ submitCount: after.submitCount, reviewedSubmitCount: after.reviewedSubmitCount,
        reviewedSuccessSubmitCount: after.reviewedSuccessSubmitCount, blocked: after.blocked })
        .toEqual({ submitCount: before.submitCount, reviewedSubmitCount: before.reviewedSubmitCount,
          reviewedSuccessSubmitCount: before.reviewedSuccessSubmitCount, blocked: before.blocked })
      reviewedBrowserContained = true
    } finally { await stopFixture(probe) }
  }

  it("recovers a signed terminal for the same submitted Fill after a held active Step", async () => {
    if (worker) {
      const previousWorker = worker
      await stopFixture(previousWorker)
      expect(previousWorker.exitCode).toBe(0)
    }
    const previousSite = site, previousSiteStats = await requestFixtureStats()
    const multipartEvidence = closedMultipartReceiverEvidence
    if (!previousSite || !siteReady || exited(previousSite) || !multipartEvidence
      || multipartEvidence.processExit !== "graceful" || multipartEvidence.state !== "sealed_exact"
      || multipartEvidence.requestCount !== "one" || multipartEvidence.acceptedCount !== "one"
      || multipartEvidence.receiptCount !== "one" || multipartEvidence.deniedWrites !== "one"
      || multipartEvidence.submitCount !== "zero" || multipartEvidence.blockedCount !== "zero") {
      throw new Error("reviewed_multipart_spent_receiver_unconfirmed")
    }
    if (!reviewedBrowserContained || !isGateSubmissionReceiverSealed(previousSiteStats)) {
      throw new Error("gate_sealed_receiver_not_confirmed")
    }
    siteReady = false
    await stopFixture(previousSite, { requireGraceful: true })
    if (previousSite.exitCode !== 0 || previousSite.signalCode !== null) throw new Error("reviewed_multipart_receiver_join_unconfirmed")
    site = spawnFixture("site")
    await waitLine(site, "FIXTURE_READY")
    if (exited(site)) throw new Error("reviewed_multipart_receiver_replacement_exited")
    siteReady = true
    reviewedBrowserContained = false
    if (!reviewedBrowserContained) await witnessBrowserContainment()
    worker = spawnFixture("worker", "pre-intent", undefined, undefined, activeRecoveryCandidate.userId)
    await waitLine(worker, "WORKER_READY", 90_000)
    worker.stdin?.write("start-reviewed-wakeups\n")
    await waitLine(worker, "REVIEWED_WAKEUP_CONSUMER_READY")
    const bridgeOffset = reviewedBridgeAttempts.length
    const scenario = await startReviewedSource("active-recovery"), proof = await readReviewedSourceProof(scenario)
    const { userId, sessionId, jobId, sourceTurnId, resumeId } = scenario
    const { approvalId, waitItemId, reviewTurnId, applicationTaskId, approve } = await issueReviewedWait(scenario, "active-recovery")
    const before = await requestFixtureStats()
    if (!turnQueue || !worker) throw new Error("reviewed_worker_or_turn_queue_unavailable")
    const original = worker
    await turnQueue.pause()
    try {
      reviewedBridgeUnavailable = true
      const decision = await approve("recovery")
      expect(decision.status).toBe(202)
      expect(await jsonResponse(decision)).toMatchObject({ waitId: approvalId, turnId: reviewTurnId, status: "approved", disposition: "resolved" })
      const outboxes = await testDb.agentOutbox.findMany({ where: { topic: "agent.reviewed-fill.dispatch", aggregateId: sessionId } })
      expect(outboxes).toHaveLength(1)
      const handoff = outboxes[0]!
      reviewedTargetOutboxId = handoff.id
      reviewedTargetScope = { userId, sessionId, predecessorTurnId: reviewTurnId, applicationTaskId, approvalId }
      expect(handoff).toMatchObject({ idempotencyKey: `agent-reviewed-fill:${approvalId}`, publishedAt: null, attemptCount: 0 })
      expect(handoff.payload).toEqual({ schemaVersion: "agent-harness.v2.reviewed-fill-handoff.v1", approvalId, userId,
        sessionId, applicationTaskId, predecessorTurnId: reviewTurnId })
      await pollReviewed("reviewed_fill_unavailable_bridge_attempt_missing", async () => reviewedBridgeAttempts.some(
        attempt => attempt.outboxId === handoff.id && attempt.unavailable && attempt.status === null && !attempt.lost) ? true : null, 5_000)
      expect(await testDb.agentOutbox.findUniqueOrThrow({ where: { id: handoff.id }, select: { publishedAt: true, attemptCount: true } }))
        .toEqual({ publishedAt: null, attemptCount: 0 })
      expect(await testDb.applicationTask.findUniqueOrThrow({ where: { id: applicationTaskId }, select: { fillTurnId: true } }))
        .toEqual({ fillTurnId: null })
      expect(await testDb.agentInput.count({ where: { userId, sessionId, clientMessageId: handoff.idempotencyKey } })).toBe(0)
      expect(await testDb.agentApproval.findUniqueOrThrow({ where: { id: approvalId }, select: { status: true, consumedAt: true } }))
        .toEqual({ status: "approved", consumedAt: null })
      expect((await requestFixtureStats()).reviewedGetCount).toBe(before.reviewedGetCount)
      expect(await testDb.applicationTaskEvent.count({ where: { taskId: applicationTaskId,
        type: { in: ["reviewed_application_fill_browser_started", "form_filled"] } } })).toBe(0)
      await assertNoReviewedSubmit(sessionId, applicationTaskId)

      reviewedBridgeUnavailable = false
      await pollReviewed("reviewed_fill_deferred_delivery_missing", async () => reviewedBridgeAttempts.some(
        attempt => attempt.outboxId === handoff.id && attempt.status === "deferred" && !attempt.lost) ? true : null, 30_000)
      expect(await testDb.agentOutbox.findUniqueOrThrow({ where: { id: handoff.id }, select: { publishedAt: true, attemptCount: true } }))
        .toEqual({ publishedAt: null, attemptCount: 0 })
      expect(await testDb.applicationTask.findUniqueOrThrow({ where: { id: applicationTaskId }, select: { fillTurnId: true } }))
        .toEqual({ fillTurnId: null })
      expect((await requestFixtureStats()).reviewedGetCount).toBe(before.reviewedGetCount)
      await turnQueue.resume()

      holdReviewedRetry = true
      await pollReviewed("reviewed_fill_lost_ack_missing", async () => reviewedBridgeAttempts.some(
        attempt => attempt.outboxId === handoff.id && attempt.status === "queued" && attempt.lost) ? true : null, 60_000)
      expect(reviewedQueuePaused).toBe(true)
      const review = await reviewedTurnTerminal(userId, sessionId, reviewTurnId)
      expect(review).toMatchObject({ status: "completed", executionMode: "canonical_task_graph", leaseOwnerId: null, leaseExpiresAt: null })
      const root = await testDb.subAgentTask.findFirstOrThrow({ where: { id: review.rootTaskId ?? "", rootTaskId: review.rootTaskId ?? "",
        sessionId, turnId: reviewTurnId, parentTaskId: null, role: "orchestrator", taskType: "root" } })
      expect(root).toMatchObject({ status: "completed", attemptCount: 1, failureReason: null, leaseOwner: null,
        result: { status: "completed", stepCount: 1, toolCallCount: 0, waitId: null,
          finalItemId: `turn:${reviewTurnId}:item:final:reviewed-application-review:terminal:${reviewTurnId}` } })
      expect(await testDb.agentApproval.findUniqueOrThrow({ where: { id: approvalId } })).toMatchObject({ status: "approved", consumedAt: null })
      expect(await testDb.agentItem.findUniqueOrThrow({ where: { id: waitItemId } })).toMatchObject({ status: "completed", revision: 1,
        content: { decision: "approved", responseAvailable: true } })
      expect(await testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId, type: "reviewed_material_source_bound" },
        select: { actor: true, data: true } })).toEqual([{ actor: "user", data: {
        schemaVersion: "agent-harness.v2.reviewed-material-source-binding.v1", approvalId, reviewTurnId, userId,
        sessionId, applicationTaskId, jobId, sourceTurnId } }])
      expect(await testDb.agentOutbox.findUniqueOrThrow({ where: { id: handoff.id }, select: { publishedAt: true, attemptCount: true } }))
        .toEqual({ publishedAt: null, attemptCount: 0 })
      const queuedTask = await testDb.applicationTask.findUniqueOrThrow({ where: { id: applicationTaskId } })
      const fillTurnId = queuedTask.fillTurnId
      if (!fillTurnId) throw new Error("reviewed_fill_turn_missing")
      expect(queuedTask.userId === userId && queuedTask.sessionId === sessionId && queuedTask.jobId === jobId
        && queuedTask.fillTurnUserId === userId && queuedTask.fillTurnSessionId === sessionId).toBe(true)
      expect(await testDb.agentTurn.count({ where: { id: fillTurnId, userId, sessionId } })).toBe(1)
      expect((await requestFixtureStats()).reviewedGetCount).toBe(before.reviewedGetCount)
      expect(await testDb.applicationTaskEvent.count({ where: { taskId: applicationTaskId, type: "reviewed_application_fill_browser_started" } })).toBe(0)
      await assertNoReviewedSubmit(sessionId, applicationTaskId)

      if (exited(original) || !original.kill("SIGKILL") || !await waitExit(original, 5_000)
        || original.signalCode !== "SIGKILL") throw new Error("reviewed_signed_active_original_cut_unconfirmed")
      worker = spawnFixture("reviewed-held-worker", "pre-intent", undefined, undefined, userId)
      await waitLine(worker, "WORKER_READY", 90_000)
      worker.stdin?.write("start-reviewed-wakeups\n")
      await waitLine(worker, "REVIEWED_WAKEUP_CONSUMER_READY")
      holdReviewedRetry = false
      const published = await pollReviewed("reviewed_fill_lost_ack_recovery_timeout", async () => {
        const current = await testDb.agentOutbox.findUniqueOrThrow({ where: { id: handoff.id }, select: { publishedAt: true, attemptCount: true } })
        return current.publishedAt ? current : null
      }, 30_000)
      expect(published.attemptCount).toBe(1)
      const attempts = reviewedBridgeAttempts.slice(bridgeOffset).filter(attempt => attempt.outboxId === handoff.id
        && !attempt.unavailable && attempt.status !== "deferred")
      expect(attempts.map(({ status, lost }) => ({ status, lost }))).toEqual([{ status: "queued", lost: true }, { status: "duplicate", lost: false }])
      expect(await turnQueue.isPaused()).toBe(true)
      await turnQueue.resume(); reviewedQueuePaused = false
      const fill = await pollReviewed("reviewed_fill_form_filled_timeout", async () => {
        const task = await testDb.applicationTask.findUniqueOrThrow({ where: { id: applicationTaskId } })
        if (task.status === "failed") throw new Error(`reviewed_fill_failed: ${diagnosticMachineErrorCode(task.error) ?? "unknown"}`)
        return task.status === "waiting_for_authorization" && task.checkpoint === "form_filled" ? task : null
      }, 150_000)
      expect(fill).toMatchObject({ userId, resumeId, fillTurnId, fillTurnUserId: userId, sessionId, fillTurnSessionId: sessionId, jobId })
      const turns = await testDb.agentTurn.findMany({ where: { userId, sessionId }, select: { id: true, input: true, executionMode: true } })
      expect(turns.map(turn => turn.id).sort()).toEqual([fillTurnId, reviewTurnId, sourceTurnId].sort())
      expect(turns.find(turn => turn.id === fillTurnId)).toMatchObject({ executionMode: "canonical_task_graph", input: {
        clientMessageId: handoff.idempotencyKey, reviewedApplicationMaterialSource: { schemaVersion: REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA, sourceTurnId } } })
      expect(await testDb.agentOutbox.count({ where: { aggregateId: sessionId, topic: "agent.turn.dispatch", idempotencyKey: `turn-dispatch:${fillTurnId}` } })).toBe(1)
      expect(await testDb.agentInput.count({ where: { userId, sessionId, clientMessageId: handoff.idempotencyKey, targetTurnId: fillTurnId } })).toBe(1)
      const browserProofs = await testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId,
        type: "reviewed_application_fill_browser_started", actor: "worker" }, select: { data: true } })
      expect(browserProofs).toHaveLength(1)
      const browserBinding = parseReviewedApplicationFillBrowserStartEvent(browserProofs[0]?.data)
      if (!browserBinding) throw new Error("reviewed_fill_browser_binding_invalid")
      expect(browserBinding).toMatchObject({ jobId, applicationTaskId, fillTurnId, userId, sessionId, proof })
      expect(await testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId, type: "form_filled", actor: "worker" },
        select: { data: true } })).toEqual([{ data: { turnId: fillTurnId } }])
      const reviewedCoverLetterHash = await hashReviewedApplicationMaterialProof(proof)
      if (!reviewedCoverLetterHash) throw new Error("reviewed_source_proof_hash_invalid")
      const manifest = await testDb.agentArtifact.findUniqueOrThrow({ where: { id: `application:${applicationTaskId}` } })
      expect(manifest).toMatchObject({ userId, jobId, artifactType: "application", lifecycle: "base" })
      expect(isApplicationSubmissionManifest(manifest.content)).toBe(true)
      const approvals = await testDb.agentApproval.findMany({ where: { userId, sessionId, type: "submit_application" } })
      expect(approvals).toHaveLength(1)
      const submit = approvals[0]!
      const receiptPayload = { applicationTaskId, jobId, resumeId: fill.resumeId, coverLetterId: fill.coverLetterId }
      expect(submit).toMatchObject({ status: "pending", consumedAt: null, decidedAt: null, jobId, taskId: applicationTaskId, turnId: fillTurnId })
      expect(canonicalJson(submit.payload) === canonicalJson(receiptPayload)).toBe(true)
      const approvedMaterial = await bindReviewedApplicationSubmissionMaterial(submit.payload, browserBinding.proof)
      if (!approvedMaterial) throw new Error("reviewed_submit_material_binding_invalid")
      expect(approvedMaterial.reviewedCoverLetterHash === reviewedCoverLetterHash).toBe(true)
      expect(submit.materialHash === await hashApplicationSubmissionMaterial(approvedMaterial)).toBe(true)
      expect(canonicalJson(manifest.content) === canonicalJson({ schemaVersion: "agent-harness.application-submission.v2", ...approvedMaterial, answersHash: submit.answersHash })).toBe(true)
      expect(manifest.hash === `sha256:${submit.resourceHash}`).toBe(true)
      expect(await testDb.agentItem.findUniqueOrThrow({ where: { id: `agent-wait:approval:${submit.id}` } })).toMatchObject({
        sessionId, turnId: fillTurnId, type: "approval_request", status: "started", content: { approvalId: submit.id, action: "submit_application" } })
      const parkedFillTurn = await testDb.agentTurn.findFirstOrThrow({ where: { id: fillTurnId, userId, sessionId } })
      expect(parkedFillTurn).toMatchObject({ status: "waiting_for_approval", leaseOwnerId: null, leaseStartedAt: null, leaseExpiresAt: null })
      const parkedFillRootId = parkedFillTurn.rootTaskId
      if (!parkedFillRootId) throw new Error("reviewed_fill_root_missing_at_native_approval_wait")
      const parkedFillRoot = await testDb.subAgentTask.findFirstOrThrow({ where: { id: parkedFillRootId, rootTaskId: parkedFillRootId,
        sessionId, turnId: fillTurnId, parentTaskId: null, role: "orchestrator", taskType: "root", session: { userId } } })
      expect(parkedFillRoot).toMatchObject({ status: "waiting", leaseOwner: null, leaseExpiresAt: null })
      const wakeScope: MultipartWakeScope = { userId, sessionId, jobId, applicationTaskId, fillTurnId, rootTaskId: parkedFillRootId,
        approvalId: submit.id, priorLeaseVersion: parkedFillTurn.leaseVersion }
      const after = await pollReviewed("reviewed_letter_exact_browser_readback_missing", async () => {
        const stats = await requestFixtureStats()
        return stats.reviewedMaterialExactCount > before.reviewedMaterialExactCount ? stats : null
      }, 20_000)
      expect(after.submitCount).toBe(before.submitCount)
      expect(after.reviewedGetCount).toBeGreaterThan(before.reviewedGetCount)
      await assertNoReviewedSubmit(sessionId, applicationTaskId)

      const { GET: getApproval } = await import("@/app/api/agent/sessions/[id]/approvals/[approvalId]/route")
      const nonceResponse = await getApproval(apiRequest(`/api/agent/sessions/${sessionId}/approvals/${submit.id}`, scenario.token, "GET"), {
        params: Promise.resolve({ id: sessionId, approvalId: submit.id }),
      })
      expect(nonceResponse.status).toBe(200)
      const receiptNonce = jsonString(await jsonResponse(nonceResponse), "receiptNonce")
      if (!receiptNonce) throw new Error("reviewed_submit_receipt_nonce_missing")
      expect(receiptNonce.length).toBeGreaterThan(20)
      const fillWorker = worker
      if (!fillWorker) throw new Error("reviewed_fill_worker_unavailable_before_submit")
      await stopFixture(fillWorker, { closeInput: true, requireGraceful: true })
      expect(fillWorker.exitCode).toBe(0)
      expect(await testDb.agentTurn.findFirstOrThrow({ where: { id: fillTurnId, userId, sessionId },
        select: { status: true, leaseOwnerId: true, leaseStartedAt: true, leaseExpiresAt: true } }))
        .toEqual({ status: "waiting_for_approval", leaseOwnerId: null, leaseStartedAt: null, leaseExpiresAt: null })
      worker = spawnFixture("reviewed-submit-held-step-origin-worker", "pre-intent", undefined, undefined, userId)
      await waitLine(worker, "WORKER_READY", 90_000)
      const submitWorkerCommands = worker.stdin
      if (!submitWorkerCommands) throw new Error("reviewed_submit_worker_command_unavailable")
      const observationScope = JSON.stringify({ userId, sessionId, fillTurnId, applicationTaskId,
        rootTaskId: parkedFillRootId, approvalId: submit.id })
      submitWorkerCommands.write(`arm-reviewed-multipart-runtime-observation ${observationScope}\narm-reviewed-multipart-final ${fillTurnId}\n`)
      await waitLine(worker, "REVIEWED_MULTIPART_RUNTIME_OBSERVATION_ARMED")
      await waitLine(worker, "REVIEWED_MULTIPART_FINAL_ARMED")
      const { POST: approvalAction } = await import("@/app/api/agent/sessions/[id]/actions/route")
      const submitDecision = await approvalAction(apiRequest(`/api/agent/sessions/${sessionId}/actions`, scenario.token, "POST", {
        type: "approval_response", approvalId: submit.id, decision: "approved", receiptNonce,
      }), { params: Promise.resolve({ id: sessionId }) })
      expect(submitDecision.status).toBe(200)
      const submitOutbox = await pollReviewed("reviewed_submit_outbox_missing", async () => {
        const row = await testDb.agentOutbox.findFirst({ where: { aggregateId: sessionId, topic: "application.submit.dispatch" },
          orderBy: { createdAt: "desc" } })
        return row && jsonString(row.payload, "applicationTaskId") === applicationTaskId ? row : null
      }, 30_000)
      const workerTaskId = jsonString(submitOutbox.payload, "workerTaskId")
      if (!workerTaskId) throw new Error("reviewed_submit_worker_task_missing")
      const constraintHash = jsonString(submitOutbox.payload, "constraintHash")
      if (!constraintHash) throw new Error("reviewed_submit_constraint_hash_missing")
      submitWorkerCommands.write(`start-reviewed-wakeups ${fillTurnId}\n`)
      await waitLine(worker, "REVIEWED_WAKEUP_CONSUMER_READY")
      try {
        await waitLine(worker, "REVIEWED_MULTIPART_FINAL_HELD", 120_000)
      } catch (error) {
        try {
          if (worker?.stdin && !exited(worker)) {
            worker.stdin.write("report-reviewed-wake-observation\n")
            await waitLine(worker, ACTIVE_WAKE_OBSERVATION_PREFIX, 1_000).catch(() => undefined)
          }
          const wakeObservation = parseActiveReviewedWakeObservation(worker?.lines)
          const [diagnostic, wake] = await Promise.all([
            captureActiveMultipartTerminalDiagnostic({ userId, sessionId, turnId: fillTurnId, rootTaskId: parkedFillRootId,
              jobId, applicationTaskId, approvalId: submit.id, nativeBound: false,
              workerLines: worker?.lines ?? [], receiverLines: site?.lines ?? [] }),
            captureMultipartWakeDiagnostic(wakeScope, undefined, worker),
          ])
          console.error("REVIEWED_MULTIPART_FINAL_HOLD_DIAGNOSTIC " + JSON.stringify(diagnostic))
          console.error("REVIEWED_MULTIPART_FINAL_WAKE_DIAGNOSTIC " + JSON.stringify(wake))
          console.error(ACTIVE_WAKE_OBSERVATION_PREFIX + JSON.stringify(wakeObservation))
          console.error("ACTIVE_REVIEWED_WAKE_FAILURE_DIAGNOSTIC "
            + JSON.stringify(parkedSettledWakeProcessingDiagnostic(worker?.lines)))
        } catch { /* The stage observation cannot change the protected outcome. */ }
        throw error
      }
      const receiverCommands = site?.stdin
      if (!site || !receiverCommands || exited(site)) throw new Error("reviewed_multipart_receiver_unavailable")
      const receiverArmLineCount = site.lines.length
      receiverCommands.write("arm-reviewed-multipart-receiver\n")
      await waitLineAfter(site, "REVIEWED_MULTIPART_RECEIVER_ARMED", receiverArmLineCount)
      const receiverAcceptedLineCount = site.lines.length
      submitWorkerCommands.write("start-reviewed-multipart-apply\n")
      const capture = await waitLine(worker, "REVIEWED_MULTIPART_CAPTURE", 60_000)
      expect(capture).toBe("REVIEWED_MULTIPART_CAPTURE bound")
      expect(worker.lines).toContain("REVIEWED_MULTIPART_TRANSPORT_SELECTION selected")
      await Promise.all([waitLineAfter(site, "REVIEWED_MULTIPART_RECEIVER_ACCEPTED", receiverAcceptedLineCount),
        waitLine(worker, "REVIEWED_MULTIPART_START_ACKNOWLEDGED"), waitLine(worker, "REVIEWED_MULTIPART_RECEIPT_OBSERVING")])
      expect(await requestFixtureStats()).toMatchObject({ reviewedReceiverRequestCount: before.reviewedReceiverRequestCount + 1,
        reviewedReceiverAcceptedCount: before.reviewedReceiverAcceptedCount + 1, reviewedReceiverReceiptCount: before.reviewedReceiverReceiptCount })
      receiverCommands.write("release-reviewed-multipart-receipt\n")
      await waitLine(worker, "REVIEWED_MULTIPART_RECEIPT_VERIFIED")
      const terminalProofs = await waitForSubmissionTerminalProof({ taskId: applicationTaskId, userId, jobId, sessionId,
        fillTurnId, workerTaskId, approvalId: submit.id, constraintHash, submitOutboxId: submitOutbox.id }, 120_000)
      const terminalData = jsonRecord(terminalProofs[0]?.data)
      expect(terminalData?.terminalState).toBe("completed")
      const submittedTask = await pollReviewed("reviewed_submit_task_not_verified", async () => {
        const task = await testDb.applicationTask.findFirst({ where: { id: applicationTaskId, userId, sessionId, jobId } })
        return task?.status === "submitted" && task.checkpoint === "submission_verified" ? task : null
      }, 30_000)
      expect(submittedTask.workerTaskId).toBe(workerTaskId)
      const decidedSubmit = await testDb.agentApproval.findFirstOrThrow({ where: { id: submit.id, userId, sessionId, turnId: fillTurnId,
        taskId: applicationTaskId, jobId, type: "submit_application" } })
      expect(decidedSubmit).toMatchObject({ status: "consumed" })
      expect(decidedSubmit.decidedAt).toBeInstanceOf(Date)
      expect(decidedSubmit.consumedAt).toBeInstanceOf(Date)
      const submitWaitItemId = `agent-wait:approval:${submit.id}`
      const resolvedSubmitWait = await testDb.agentItem.findFirstOrThrow({ where: { id: submitWaitItemId, sessionId, turnId: fillTurnId,
        type: "approval_request", status: "completed", revision: 1 } })
      expect(resolvedSubmitWait.content).toMatchObject({ waitKind: "approval", approvalId: submit.id, action: "submit_application",
        decision: "approved", responseAvailable: true })
      const submitResolutionEvents = await testDb.agentEvent.findMany({ where: { sessionId, turnId: fillTurnId,
        itemId: submitWaitItemId, taskId: applicationTaskId, type: "approval.resolved", actor: "user",
        correlationId: submit.id, causationId: submitWaitItemId, idempotencyKey: `agent-wait-command:legacy-approval:${submit.id}:approved` },
        select: { payload: true } })
      expect(submitResolutionEvents).toHaveLength(1)
      expect(submitResolutionEvents[0]?.payload).toMatchObject({ waitKind: "approval", waitId: submit.id, itemId: submitWaitItemId,
        turnId: fillTurnId, toolCallId: submit.toolCallId, status: "approved" })
      const submittedStats = await requestFixtureStats()
      expect(submittedStats.reviewedReceiverRequestCount - before.reviewedReceiverRequestCount).toBe(1)
      expect(submittedStats.reviewedReceiverAcceptedCount - before.reviewedReceiverAcceptedCount).toBe(1)
      expect(submittedStats.reviewedReceiverReceiptCount - before.reviewedReceiverReceiptCount).toBe(1)
      expect(submittedStats.reviewedSubmitCount).toBe(0)
      expect(submittedStats.blocked).toEqual([])

      submitWorkerCommands.write("release-reviewed-multipart-final\n")
      await waitLine(worker!, "ACTIVE_REVIEWED_FILL_FINAL_HELD", 120_000)
      const liveTurn = await testDb.agentTurn.findFirstOrThrow({ where: { id: fillTurnId, userId, sessionId } })
      const rootTaskId = liveTurn.rootTaskId
      if (!rootTaskId) throw new Error("reviewed_fill_root_missing_before_recovery")
      expect(rootTaskId).toBe(parkedFillRootId)
      expect(liveTurn.status).toBe("in_progress")
      expect(liveTurn.leaseOwnerId).toBeTruthy()
      const liveRoot = await testDb.subAgentTask.findFirstOrThrow({ where: { id: rootTaskId, rootTaskId, sessionId, turnId: fillTurnId,
        parentTaskId: null, role: "orchestrator", taskType: "root", session: { userId } } })
      expect(liveRoot).toMatchObject({ status: "running", role: "orchestrator", taskType: "root" })
      expect(liveRoot.leaseOwner).toBeTruthy()
      const liveSteps = await testDb.agentStep.findMany({ where: { sessionId, turnId: fillTurnId, taskId: rootTaskId },
        orderBy: { createdAt: "desc" }, take: 2 })
      const heldStep = liveSteps[0]
      if (!heldStep) throw new Error("reviewed_fill_held_step_missing")
      expect(heldStep.status).toBe("streaming")
      const waitRows = await testDb.agentWaitCondition.findMany({ where: { userId, sessionId, turnId: fillTurnId, parentTaskId: rootTaskId },
        select: { consumedAt: true, result: true } })
      expect(waitRows.some(row => row.consumedAt instanceof Date && row.result !== null)).toBe(true)
      const heldStepEvents = await testDb.agentEvent.findMany({ where: { sessionId, turnId: fillTurnId, taskId: rootTaskId,
        correlationId: heldStep.id, type: { in: ["step.started", "model.started", "step.completed"] } }, select: { type: true } })
      expect(heldStepEvents.map(event => event.type).sort()).toEqual(["model.started", "step.started"])
      expect(liveTurn.finalResponse).toBeNull()
      expect(await testDb.agentEvent.count({ where: { sessionId, turnId: fillTurnId, type: "turn.completed" } })).toBe(0)

      worker!.kill("SIGKILL")
      expect(await waitExit(worker!, 5_000)).toBe(true)
      worker = spawnFixture("reviewed-active-recovery-worker", "pre-intent", undefined, undefined, userId)
      await waitLine(worker, "WORKER_READY", 90_000)
      const fixturePublicKey = await fixtureAccountingPublicKey(worker)
      const publicKeyId = fixturePublicKey.keyId, publicKeyPem = fixturePublicKey.publicKey
      const recovered = await pollReviewed("reviewed_fill_signed_terminal_recovery_timeout", async () => {
        const turn = await testDb.agentTurn.findFirst({ where: { id: fillTurnId, userId, sessionId } })
        return turn?.status === "interrupted" ? turn : null
      }, 90_000)
      expect(recovered).toMatchObject({ rootTaskId, status: "interrupted", leaseOwnerId: null, leaseStartedAt: null, leaseExpiresAt: null })
      const recoveredRoot = await testDb.subAgentTask.findFirstOrThrow({ where: { id: rootTaskId, rootTaskId, sessionId, turnId: fillTurnId,
        parentTaskId: null, role: "orchestrator", taskType: "root", session: { userId } } })
      expect(recoveredRoot).toMatchObject({ status: "interrupted", leaseOwner: null, result: { status: "interrupted", accountingStatus: "pending" } })
      const retainedSubmitWait = await testDb.agentItem.findFirstOrThrow({ where: { id: submitWaitItemId, sessionId, turnId: fillTurnId,
        type: "approval_request", status: "completed", revision: 1 } })
      expect(retainedSubmitWait.content).toMatchObject({ waitKind: "approval", approvalId: submit.id, action: "submit_application",
        decision: "approved", responseAvailable: true })
      expect(await testDb.agentEvent.count({ where: { sessionId, turnId: fillTurnId, itemId: submitWaitItemId,
        taskId: applicationTaskId, type: "approval.resolved", actor: "user", correlationId: submit.id,
        causationId: submitWaitItemId, idempotencyKey: `agent-wait-command:legacy-approval:${submit.id}:approved` } })).toBe(1)
      const closedStep = await testDb.agentStep.findFirstOrThrow({ where: { id: heldStep.id, sessionId, turnId: fillTurnId, taskId: rootTaskId } })
      expect(closedStep).toMatchObject({ status: "interrupted", errorCode: "active_reviewed_fill_accounting_pending" })
      expect(await testDb.agentEvent.count({ where: { sessionId, turnId: fillTurnId, correlationId: heldStep.id, type: "step.completed" } })).toBe(1)
      expect(await testDb.agentEvent.count({ where: { sessionId, turnId: fillTurnId, type: "turn.interrupted", correlationId: fillTurnId } })).toBe(1)
      expect(await testDb.agentEvent.count({ where: { sessionId, turnId: fillTurnId, type: "turn.completed" } })).toBe(0)
      const pendingReceipts = await testDb.agentOutbox.findMany({ where: { aggregateId: sessionId,
        topic: "agent.reviewed-fill.interrupted-accounting-pending.v1" } })
      expect(pendingReceipts).toHaveLength(1)
      expect(pendingReceipts[0]).toMatchObject({ publishedAt: null, attemptCount: 0, lastError: null,
        payload: { schemaVersion: "agent-harness.v2.active-reviewed-fill-interrupted-accounting-pending.v1", userId, sessionId,
          turnId: fillTurnId, rootTaskId, applicationTaskId, jobId, workerTaskId, approvalId: submit.id,
          accountingStatus: "pending", errorCode: "active_reviewed_fill_accounting_pending" } })
      const reclaimReceipts = await testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: "agent.reviewed-fill.active-reclaim.v1" } })
      expect(reclaimReceipts).toHaveLength(1)
      const reclaimReceipt = reclaimReceipts[0]!
      expect(reclaimReceipt).toMatchObject({ publishedAt: null, attemptCount: 0, lastError: null,
        payload: { schemaVersion: "agent-harness.v2.active-reviewed-fill-reclaim.v1", userId, sessionId,
          turnId: fillTurnId, rootTaskId, applicationTaskId, jobId, workerTaskId, approvalId: submit.id } })
      const dispatchLinks = await testDb.agentOutbox.findMany({ where: { aggregateId: sessionId,
        topic: "agent.reviewed-fill.active-dispatch-link.v1" } })
      expect(dispatchLinks).toHaveLength(1)
      const dispatchLink = dispatchLinks[0]!, reclaimPayload = jsonRecord(reclaimReceipt.payload), linkPayload = jsonRecord(dispatchLink.payload)
      if (!reclaimPayload || !linkPayload) throw new Error("reviewed_fill_recovery_link_payload_missing")
      expect(dispatchLink).toMatchObject({ publishedAt: null, attemptCount: 0, lastError: null,
        payload: { schemaVersion: "agent-harness.v2.active-reviewed-fill-dispatch-link.v1", state: "armed",
          userId, sessionId, turnId: fillTurnId, rootTaskId, reclaimOutboxId: reclaimReceipt.id,
          reclaimIdempotencyKey: reclaimReceipt.idempotencyKey } })
      const pendingPayload = jsonRecord(pendingReceipts[0]!.payload)
      if (!pendingPayload || typeof linkPayload.dispatchGeneration !== "number" || !Number.isSafeInteger(linkPayload.dispatchGeneration)) {
        throw new Error("reviewed_fill_recovery_accounting_payload_invalid")
      }
      expect(pendingPayload).toMatchObject({ reclaimOutboxId: reclaimReceipt.id, reclaimIdempotencyKey: reclaimReceipt.idempotencyKey,
        dispatchId: linkPayload.dispatchId, dispatchKey: linkPayload.dispatchKey, dispatchGeneration: linkPayload.dispatchGeneration,
        claimOwnerId: linkPayload.dispatchOwnerId, sourceTurnId: reclaimPayload.sourceTurnId,
        reservationId: reclaimPayload.reservationId, artifactHash: reclaimPayload.artifactHash, executionId: reclaimPayload.executionId })
      const signatures = await testDb.agentOutbox.findMany({ where: { aggregateId: sessionId,
        topic: "agent.reviewed-fill.interrupted-accounting-signature.v1" } })
      expect(signatures).toHaveLength(1)
      expect(signatures[0]).toMatchObject({ publishedAt: null, attemptCount: 0, lastError: null,
        payload: { schemaVersion: "agent-harness.v2.active-reviewed-fill-interrupted-accounting-signature.v1", keyId: publicKeyId,
          algorithm: "Ed25519" } })
      const privateDispatches = await testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: "agent.turn.dispatch" } })
      const matchingPrivateDispatches = privateDispatches.filter(row => jsonString(row.payload, "ownerId")?.startsWith("active-reviewed-fill-recovery:")
        && row.publishedAt !== null && row.lastError === null)
      expect(matchingPrivateDispatches).toHaveLength(1)
      expect(matchingPrivateDispatches[0]).toMatchObject({ id: linkPayload.dispatchId, idempotencyKey: linkPayload.dispatchKey,
        attemptCount: expect.any(Number), payload: { ownerId: linkPayload.dispatchOwnerId, turnId: fillTurnId, sessionId } })
      expect(matchingPrivateDispatches[0]!.attemptCount).toBe(linkPayload.dispatchGeneration + 1)
      const queueJobs = await turnQueue!.getJobs(ALL_QUEUE_STATES, 0, -1)
      const reservedJobs = queueJobs.filter(job => jsonString(job.data, "turnId") === fillTurnId
        && jsonString(job.data, "ownerId")?.startsWith("active-reviewed-fill-recovery:"))
      expect(reservedJobs).toHaveLength(1)
      expect(await reservedJobs[0]!.getState()).toBe("completed")
      expect(worker!.lines).not.toContain("ACTIVE_REVIEWED_FILL_RECOVERY_MODEL_CALLED")
      expect(await testDb.agentApproval.count({ where: { userId, sessionId, type: "submit_application" } })).toBe(1)
      expect(await testDb.applicationTaskEvent.count({ where: { taskId: applicationTaskId, type: "submission_terminal_observed", actor: "worker" } })).toBe(1)
      expect(await testDb.submissionAttempt.count({ where: { userId, jobId } })).toBe(1)
      const finalStats = await requestFixtureStats()
      expect(finalStats.reviewedReceiverRequestCount - before.reviewedReceiverRequestCount).toBe(1)
      expect(finalStats.reviewedReceiverAcceptedCount - before.reviewedReceiverAcceptedCount).toBe(1)
      expect(finalStats.reviewedReceiverReceiptCount - before.reviewedReceiverReceiptCount).toBe(1)

      const previousKeyId = process.env.REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY_ID
      const previousPublicKey = process.env.REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY
      try {
        process.env.REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY_ID = publicKeyId
        process.env.REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY = publicKeyPem
        const { GET: getSession } = await import("@/app/api/agent/sessions/[id]/route")
        const sessionContext = { params: Promise.resolve({ id: sessionId }) }
        const ownedSession = await getSession(apiRequest(`/api/agent/sessions/${sessionId}`, scenario.token, "GET"), sessionContext)
        expect(ownedSession.status).toBe(200)
        const ownedBody = await jsonResponse(ownedSession)
        const ownedSessionData = jsonRecord(ownedBody.session), ownedTasks = ownedSessionData?.applicationTasks
        const ownedTask = Array.isArray(ownedTasks) && ownedTasks.length === 1 ? jsonRecord(ownedTasks[0]) : null
        expect(ownedTask).toMatchObject({ id: applicationTaskId, status: "submitted",
          checkpoint: "submission_verified", accountingStatus: "pending",
          submissionEvidence: { availability: "available", workerReport: "submitted", localRecord: "recorded", employerReceipt: "unverified" } })
        process.env.REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY_ID = `${publicKeyId}-wrong`
        const wrongKey = await getSession(apiRequest(`/api/agent/sessions/${sessionId}`, scenario.token, "GET"), sessionContext)
        expect(wrongKey.status).toBe(200)
        const wrongBody = await jsonResponse(wrongKey)
        const wrongSessionData = jsonRecord(wrongBody.session), wrongTasks = wrongSessionData?.applicationTasks
        const wrongTask = Array.isArray(wrongTasks) && wrongTasks.length === 1 ? jsonRecord(wrongTasks[0]) : null
        expect(wrongTask).not.toHaveProperty("accountingStatus")
        const foreignToken = await signedBearer(ids.foreignUser)
        const foreign = await getSession(apiRequest(`/api/agent/sessions/${sessionId}`, foreignToken, "GET"), sessionContext)
        expect(foreign.status).toBe(404)
      } finally {
        if (previousKeyId === undefined) delete process.env.REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY_ID
        else process.env.REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY_ID = previousKeyId
        if (previousPublicKey === undefined) delete process.env.REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY
        else process.env.REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY = previousPublicKey
      }

      const replayedReviewDecision = await approve("recovery")
      expect(replayedReviewDecision.status).toBe(202)
      expect(await jsonResponse(replayedReviewDecision)).toMatchObject({ waitId: approvalId, turnId: reviewTurnId,
        status: "approved", disposition: "duplicate" })
      expect(await testDb.agentOutbox.count({ where: { aggregateId: sessionId,
        topic: "agent.reviewed-fill.interrupted-accounting-pending.v1" } })).toBe(1)
      expect(await testDb.agentOutbox.count({ where: { aggregateId: sessionId,
        topic: "agent.reviewed-fill.interrupted-accounting-signature.v1" } })).toBe(1)
    } finally {
      reviewedBridgeUnavailable = false
      holdReviewedRetry = false
      reviewedTargetOutboxId = null
      reviewedTargetScope = null
      if (await turnQueue.isPaused()) await turnQueue.resume()
      reviewedQueuePaused = false
    }
  }, 300_000)

  it("denies an unrouted native reviewed POST at the browser front door", witnessBrowserContainment, 90_000)

  type OriginalFillDependency = Readonly<{ waitId: string; stepCount: number; toolCallCount: number }>
  async function readOriginalFillDependency(fill: ReviewedFillWitness, rootTaskId: string, dependency: OriginalFillDependency) {
    const { userId, sessionId, fillTurnId, fillerTaskId, fillerAttemptCount, applicationTaskId, jobId, approvalId } = fill
    const { waitId, stepCount, toolCallCount } = dependency
    const eventType = "reviewed_fill_dependency_wait_consumed"
    const eventId = "reviewed-fill-wait-consumed-" + createHash("sha256")
      .update(JSON.stringify([userId, sessionId, fillTurnId, rootTaskId, applicationTaskId, jobId, approvalId, waitId])).digest("hex")
    const [waits, receipts] = await Promise.all([
      testDb.agentWaitCondition.findMany({ where: { userId, sessionId, OR: [{ id: waitId }, { consumedAt: null }] }, take: 2 }),
      testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId, type: eventType }, take: 2 }),
    ])
    const wait = waits[0], receipt = receipts[0], data = jsonRecord(receipt?.data)
    if (waits.length !== 1 || wait?.id !== waitId || wait.turnId !== fillTurnId || wait.parentTaskId !== rootTaskId
      || wait.status !== "ready" || !wait.suspendedAt || !wait.resolvedAt || !wait.consumedAt
      || wait.suspendedAt > wait.resolvedAt || wait.consumedAt >= wait.deadlineAt
      || wait.resolvedAt.getTime() !== wait.consumedAt.getTime()
      || !isDeepStrictEqual(wait.targetTaskIds, [fillerTaskId]) || !isDeepStrictEqual(wait.matchedTaskIds, [fillerTaskId])
      || receipts.length !== 1 || receipt?.id !== eventId || receipt.actor !== "worker"
      || receipt.createdAt.getTime() !== wait.consumedAt.getTime()
      || typeof data?.waitToolCallId !== "string" || !data.waitToolCallId
      || !isDeepStrictEqual(data, { schemaVersion: "agent-harness.v2.reviewed-fill-dependency-wait-consumed.v1",
        userId, sessionId, fillTurnId, rootTaskId, applicationTaskId, jobId, approvalId, waitId, stepCount, toolCallCount,
        waitStepId: wait.stepId, waitToolCallId: data.waitToolCallId, fillerTaskId, fillerAttemptCount,
        status: "ready", reason: "submit_application_approval", targetTaskIds: [fillerTaskId], matchedTaskIds: [fillerTaskId],
        consumedAt: wait.consumedAt.toISOString() })) return null
    const outcome = jsonRecord(jsonRecord(wait.result)?.outcome), targets = outcome?.tasks
    if (outcome?.waitId !== waitId || outcome.status !== "ready" || !isDeepStrictEqual(outcome.targetTaskIds, [fillerTaskId])
      || !isDeepStrictEqual(outcome.matchedTaskIds, [fillerTaskId]) || !Array.isArray(targets) || targets.length !== 1) return null
    const result = jsonRecord(targets[0])
    if (result?.taskId !== fillerTaskId || result.status !== "completed" || result.role !== "application_filler" || result.failureReason !== null) return null
    const rows = await testDb.$queryRaw<Array<{ same: boolean }>>`
      SELECT (filler.xmin = dependency.xmin AND dependency.xmin = receipt.xmin) AS same
      FROM "agent_wait_conditions" AS dependency
      JOIN "sub_agent_tasks" AS filler ON filler."id" = ${fillerTaskId} AND filler."attemptCount" = ${fillerAttemptCount}::integer
        AND filler."sessionId" = dependency."sessionId" AND filler."turnId" = dependency."turnId" AND filler."parentTaskId" = dependency."parentTaskId"
        AND filler."completedAt" <= dependency."consumedAt"
      JOIN "application_task_events" AS receipt ON receipt."id" = ${eventId} AND receipt."taskId" = ${applicationTaskId}
      WHERE dependency."id" = ${waitId} AND dependency."userId" = ${userId} AND dependency."sessionId" = ${sessionId}
        AND dependency."turnId" = ${fillTurnId} AND dependency."parentTaskId" = ${rootTaskId}
    `
    if (rows.length !== 1 || rows[0]?.same !== true) return null
    return { ...dependency, waitStepId: wait.stepId, receiptId: eventId, consumedAt: wait.consumedAt }
  }

  async function readParkedSettledFill(fill: ReviewedFillWitness) {
    const { userId, sessionId, fillTurnId, fillerTaskId, fillerAttemptCount } = fill
    const turn = await testDb.agentTurn.findFirst({ where: {
      id: fillTurnId, userId, sessionId, source: "user", executionMode: "canonical_task_graph", status: "waiting_for_approval",
      leaseOwnerId: null, leaseStartedAt: null, leaseExpiresAt: null, completedAt: null, finalResponse: null, error: null,
    }, select: { rootTaskId: true, revision: true, leaseVersion: true } })
    if (!turn?.rootTaskId) return null
    const rootTaskId = turn.rootTaskId
    const [root, fillers] = await Promise.all([
      testDb.subAgentTask.findFirst({ where: {
        id: rootTaskId, rootTaskId, sessionId, turnId: fillTurnId, session: { userId }, parentTaskId: null,
        role: "orchestrator", taskType: "root", depth: 0, attemptCount: 1, status: "waiting",
        leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null, completedAt: null,
        closedAt: null, nextAttemptAt: null, failureReason: null,
      }, select: { id: true, result: true } }),
      testDb.subAgentTask.findMany({ where: {
        sessionId, turnId: fillTurnId, rootTaskId, parentTaskId: rootTaskId, role: "application_filler",
      }, take: 2, select: { id: true, attemptCount: true, taskType: true, status: true, completedAt: true,
        leaseOwner: true, leaseExpiresAt: true, interruptRequestedAt: true, closedAt: true, nextAttemptAt: true, failureReason: true } }),
    ])
    const filler = fillers[0], result = jsonRecord(root?.result)
    if (!root || fillers.length !== 1 || filler?.id !== fillerTaskId || filler.attemptCount !== fillerAttemptCount
      || filler.taskType !== "application_fill_for_review" || filler.status !== "completed" || !(filler.completedAt instanceof Date)
      || filler.leaseOwner !== null || filler.leaseExpiresAt !== null || filler.interruptRequestedAt !== null
      || filler.closedAt !== null || filler.nextAttemptAt !== null || filler.failureReason !== null || !result) return null
    const { waitId, stepCount, toolCallCount } = result
    if (typeof waitId !== "string" || !waitId || typeof stepCount !== "number" || !Number.isSafeInteger(stepCount) || stepCount < 1
      || typeof toolCallCount !== "number" || !Number.isSafeInteger(toolCallCount) || toolCallCount < 1
      || !isDeepStrictEqual(result, { status: "waiting_for_dependency", waitId, stepCount, toolCallCount, finalItemId: null })) return null
    const dependency = await readOriginalFillDependency(fill, rootTaskId, { waitId, stepCount, toolCallCount })
    return dependency ? { ...turn, rootTaskId, dependency } : null
  }

  type ParkedEvidenceState = ParkedSettledFillTimeoutEvidence["turn"]
  type ParkedTurnTimeoutRow = Readonly<{ rootTaskId: string | null; status: string; leaseOwnerId: string | null
    leaseStartedAt: Date | null; leaseExpiresAt: Date | null; completedAt: Date | null; finalResponse: unknown; error: unknown }>
  type ParkedTaskTimeoutRow = Readonly<{ id: string; rootTaskId: string | null; sessionId: string; turnId: string | null; parentTaskId: string | null
    role: string; taskType: string; depth: number; attemptCount: number; status: string; leaseOwner: string | null
    leaseExpiresAt: Date | null; interruptRequestedAt: Date | null; completedAt: Date | null; closedAt: Date | null
    nextAttemptAt: Date | null; failureReason: string | null; result?: unknown }>
  type ParkedFillerTimeoutRow = Pick<ParkedTaskTimeoutRow, "id" | "attemptCount" | "taskType" | "status" | "completedAt"
    | "leaseOwner" | "leaseExpiresAt" | "interruptRequestedAt" | "closedAt" | "nextAttemptAt" | "failureReason">
  const parkedEvidenceStatus = (status: string): ParkedEvidenceState => {
    switch (status) {
      case "queued": case "running": case "in_progress": case "filling": case "filled_for_user_review": case "waiting":
      case "waiting_for_user": case "waiting_for_dependency": case "waiting_for_approval": case "waiting_for_tool":
      case "completed": case "failed": case "interrupted": case "cancelled": return status
      default: return "other_status"
    }
  }
  function classifyParkedTurnEvidence(turn: ParkedTurnTimeoutRow | null, expectedRootTaskId: string | null): ParkedEvidenceState {
    if (!turn) return "missing"
    if (turn.status === "failed" || turn.error !== null) return "failed"
    if (turn.status === "cancelled") return "cancelled"
    if (turn.status === "interrupted") return "interrupted"
    if (turn.status === "completed") return "completed"
    if (turn.leaseOwnerId !== null || turn.leaseStartedAt !== null || turn.leaseExpiresAt !== null) return "leased"
    if (turn.completedAt !== null || turn.finalResponse !== null) return "terminal_projection"
    if (turn.status !== "waiting_for_approval") return parkedEvidenceStatus(turn.status)
    if (!turn.rootTaskId) return "missing_root"
    return turn.rootTaskId === expectedRootTaskId ? "parked" : "wrong_shape"
  }
  function classifyParkedRootEvidence(root: ParkedTaskTimeoutRow | null, fill: ReviewedFillWitness,
    expectedRootTaskId: string | null): ParkedEvidenceState {
    if (expectedRootTaskId === null) return "not_checked"
    if (!root) return "missing"
    if (root.id !== expectedRootTaskId || root.rootTaskId !== expectedRootTaskId || root.sessionId !== fill.sessionId
      || root.turnId !== fill.fillTurnId || root.parentTaskId !== null || root.role !== "orchestrator"
      || root.taskType !== "root" || root.depth !== 0 || root.attemptCount !== 1) return "wrong_shape"
    if (root.status === "failed" || root.failureReason !== null) return "failed"
    if (root.status === "cancelled") return "cancelled"
    if (root.status === "interrupted" || root.interruptRequestedAt !== null) return "interrupted"
    if (root.status === "completed") return "completed"
    if (root.leaseOwner !== null || root.leaseExpiresAt !== null) return "leased"
    if (root.closedAt !== null) return "closed"
    if (root.completedAt !== null) return "terminal_projection"
    if (root.nextAttemptAt !== null) return "retry_scheduled"
    return root.status === "waiting_for_user" ? "parked" : parkedEvidenceStatus(root.status)
  }
  function classifyParkedFillerEvidence(fillers: readonly ParkedFillerTimeoutRow[] | null, fill: ReviewedFillWitness): ParkedEvidenceState {
    if (!fillers) return "not_checked"
    if (fillers.length === 0) return "missing"
    if (fillers.length !== 1) return "ambiguous"
    const filler = fillers[0]!
    if (filler.id !== fill.fillerTaskId) return "different_child"
    if (filler.attemptCount !== fill.fillerAttemptCount) return "wrong_attempt"
    if (filler.taskType !== "application_fill_for_review") return "wrong_type"
    if (filler.status === "failed" || filler.failureReason !== null) return "failed"
    if (filler.status === "cancelled") return "cancelled"
    if (filler.status === "interrupted" || filler.interruptRequestedAt !== null) return "interrupted"
    if (filler.leaseOwner !== null || filler.leaseExpiresAt !== null) return "leased"
    if (filler.closedAt !== null) return "closed"
    if (filler.nextAttemptAt !== null) return "retry_scheduled"
    if (filler.status === "completed") return filler.completedAt instanceof Date ? "completed" : "incomplete"
    if (filler.completedAt !== null) return "terminal_projection"
    return parkedEvidenceStatus(filler.status)
  }
  function classifyParkedSettledFillTimeoutEvidence(turn: ParkedTurnTimeoutRow | null, root: ParkedTaskTimeoutRow | null,
    fillers: readonly ParkedFillerTimeoutRow[] | null, fill: ReviewedFillWitness, expectedRootTaskId: string | null): ParkedSettledFillTimeoutEvidence {
    return { turn: classifyParkedTurnEvidence(turn, expectedRootTaskId), root: classifyParkedRootEvidence(root, fill, expectedRootTaskId),
      filler: classifyParkedFillerEvidence(fillers, fill) }
  }

  function countCategory(count: number | null): "none" | "one" | "multiple" | "unavailable" {
    return count === null || !Number.isSafeInteger(count) || count < 0 ? "unavailable" : count === 0 ? "none" : count === 1 ? "one" : "multiple"
  }
  function dateRelation(earlier: Date | null, later: Date | null): "completed_before" | "completed_at_or_after" | "unavailable" {
    if (!(earlier instanceof Date) || !Number.isFinite(earlier.getTime()) || !(later instanceof Date) || !Number.isFinite(later.getTime())) return "unavailable"
    return earlier < later ? "completed_before" : "completed_at_or_after"
  }
  async function inspectWaitCall(fill: ReviewedFillWitness, rootTaskId: string, wait: Record<string, unknown> | null) {
    const stepId = typeof wait?.stepId === "string" ? wait.stepId : null
    if (!wait || typeof wait.id !== "string" || !stepId) {
      return { step: "missing" as const, tool: "missing" as const, proof: "incomplete" as const }
    }
    const { sessionId, fillTurnId, fillerTaskId } = fill
    const steps = await testDb.agentStep.findMany({ where: { id: stepId, sessionId, turnId: fillTurnId }, take: 2,
      select: { id: true, sessionId: true, turnId: true, taskId: true, attempt: true, status: true, completedAt: true } })
    const step = steps[0]
    const stepExact = steps.length === 1 && step?.id === stepId && step.sessionId === sessionId && step.turnId === fillTurnId
      && (step.taskId === rootTaskId || step.taskId === null) && step.attempt === 1 && step.status === "waiting_for_tool"
      && step.completedAt instanceof Date
    if (!stepExact) return { step: steps.length > 1 ? "ambiguous" as const : steps.length === 0 ? "missing" as const : "mismatch" as const,
      tool: "missing" as const, proof: "incomplete" as const }
    const calls = await testDb.agentItem.findMany({ where: { sessionId, turnId: fillTurnId, stepId, type: "tool_call", status: "completed",
      OR: [{ taskId: rootTaskId }, { taskId: null }] }, take: 8,
      select: { id: true, taskId: true, content: true } })
    const candidates = calls.filter(item => {
      const call = jsonRecord(item.content), input = jsonRecord(call?.input)
      return (call?.toolName === "agent.wait" || call?.toolName === "wait_subagents")
        && input?.idempotencyKey === wait.idempotencyKey && typeof call.toolCallId === "string" && call.toolCallId.length > 0
        && call.errorCode === null
    })
    if (candidates.length > 1) return { step: "exact" as const, tool: "ambiguous" as const, proof: "ambiguous" as const }
    if (candidates.length === 0) return { step: "exact" as const, tool: calls.length > 0 ? "mismatch" as const : "missing" as const,
      proof: "incomplete" as const }
    const call = candidates[0]!, content = jsonRecord(call.content)!, callId = content.toolCallId as string
    const results = await testDb.agentItem.findMany({ where: { sessionId, turnId: fillTurnId, stepId, type: "tool_result", status: "completed",
        OR: [{ taskId: rootTaskId }, { taskId: null }] }, take: 8,
        select: { id: true, stepId: true, taskId: true, type: true, status: true, content: true } })
    const matchingResults = results.filter(result => jsonRecord(result.content)?.toolCallId === callId)
    if (matchingResults.length > 1) return { step: "exact" as const, tool: "ambiguous" as const, proof: "ambiguous" as const }
    if (matchingResults.length === 0) return { step: "exact" as const, tool: "missing" as const, proof: "incomplete" as const }
    const observed = jsonRecord(matchingResults[0]?.content), output = jsonRecord(observed?.output)
    if (output && Object.hasOwn(output, "$ref")) return { step: "exact" as const, tool: "unavailable" as const, proof: "unavailable" as const }
    const waitOutputExact = observed?.errorCode === null && output?.waitId === wait.id && output.status === "waiting"
      && isDeepStrictEqual(output.taskIds, [fillerTaskId]) && isDeepStrictEqual(output.matchedTaskIds, [])
      && wait.deadlineAt instanceof Date && output.deadlineAt === wait.deadlineAt.toISOString()
    const events = await testDb.agentEvent.findMany({ where: { sessionId, turnId: fillTurnId, taskId: rootTaskId,
      type: { in: ["tool_call.completed", "step.completed"] }, correlationId: { in: [callId, step.id] } }, take: 8,
      select: { id: true, itemId: true, taskId: true, sequence: true, type: true, actor: true, correlationId: true,
        causationId: true, idempotencyKey: true, payload: true } })
    const closed = events.filter(event => event.type === "step.completed" && event.correlationId === step.id)
    const tool = events.filter(event => event.type === "tool_call.completed" && event.correlationId === callId && event.itemId === call.id)
    if (closed.length > 1 || tool.length > 1) return { step: "exact" as const, tool: "ambiguous" as const, proof: "ambiguous" as const }
    const close = closed[0], completed = tool[0]
    const sequenceOrder = typeof close?.sequence === "bigint" && typeof completed?.sequence === "bigint" && completed.sequence < close.sequence
    const proofPresent = waitOutputExact && !!close && !!completed && sequenceOrder
      && close.actor === "orchestrator" && close.idempotencyKey === `turn:${fillTurnId}:event:step-completed:${step.id}`
      && isDeepStrictEqual(close.payload, { stepId: step.id, status: "waiting_for_dependency", toolCallCount: 1, taskId: rootTaskId })
      && completed.actor === "orchestrator"
      && completed.idempotencyKey === `turn:${fillTurnId}:event:tool-finished:${callId}`
    return { step: "exact" as const, tool: waitOutputExact ? "exact" as const : "mismatch" as const,
      proof: proofPresent ? "step_and_tool_events" as const : "incomplete" as const }
  }

  async function readParkedSettledFillTimeoutEvidence(fill: ReviewedFillWitness): Promise<ParkedTimeoutEvidence> {
    const { userId, sessionId, fillTurnId } = fill
    const turn = await testDb.agentTurn.findFirst({ where: {
      id: fillTurnId, userId, sessionId, source: "user", executionMode: "canonical_task_graph",
    }, select: { rootTaskId: true, status: true, input: true, leaseOwnerId: true, leaseStartedAt: true, leaseExpiresAt: true,
      completedAt: true, finalResponse: true, error: true } })
    if (!turn) return sanitizeParkedSettledFillTimeoutEvidence({ ...classifyParkedSettledFillTimeoutEvidence(null, null, null, fill, null) })
    if (!turn.rootTaskId) return sanitizeParkedSettledFillTimeoutEvidence({ ...classifyParkedSettledFillTimeoutEvidence(turn, null, null, fill, null) })
    const rootTaskId = turn.rootTaskId
    const [root, fillers] = await Promise.all([
      testDb.subAgentTask.findFirst({ where: {
        id: rootTaskId, rootTaskId, sessionId, turnId: fillTurnId, session: { userId }, parentTaskId: null,
      }, select: { id: true, rootTaskId: true, sessionId: true, turnId: true, parentTaskId: true, role: true, taskType: true,
        depth: true, attemptCount: true, status: true, leaseOwner: true, leaseExpiresAt: true, interruptRequestedAt: true,
        completedAt: true, closedAt: true, nextAttemptAt: true, failureReason: true, result: true } }),
      testDb.subAgentTask.findMany({ where: {
        sessionId, turnId: fillTurnId, rootTaskId, parentTaskId: rootTaskId, role: "application_filler",
      }, take: 2, select: { id: true, attemptCount: true, taskType: true, status: true, completedAt: true,
        leaseOwner: true, leaseExpiresAt: true, interruptRequestedAt: true, closedAt: true, nextAttemptAt: true, failureReason: true } }),
    ])
    const base = classifyParkedSettledFillTimeoutEvidence(turn, root, fillers, fill, rootTaskId)
    if (!root || fillers.length !== 1) return sanitizeParkedSettledFillTimeoutEvidence({ ...base,
      rootResult: root ? "mismatch" : "missing", waitStatus: fillers.length > 1 ? "ambiguous" : "missing",
      waitTargets: "unavailable", waitStep: "unavailable", waitTool: "unavailable", waitProof: "unavailable",
      applicationCheckpoint: "unavailable", approval: "unavailable", browserStart: "unavailable", formFilled: "unavailable",
      graphTaskCompleted: "unavailable", settlementReceipt: "unavailable" })

    const rootResult = jsonRecord(root.result), waitId = rootResult?.waitId
    const rootResultExact = !!rootResult && Object.keys(rootResult).sort().join(",") === "finalItemId,status,stepCount,toolCallCount,waitId"
      && rootResult.status === "waiting_for_dependency" && rootResult.finalItemId === null
      && typeof waitId === "string" && waitId.length > 0 && Number.isSafeInteger(rootResult.stepCount) && Number(rootResult.stepCount) > 0
      && Number.isSafeInteger(rootResult.toolCallCount) && Number(rootResult.toolCallCount) > 0
    const [waits, apps, approvals, browserRows, filledRows, graphRows, receipts] = await Promise.all([
      testDb.agentWaitCondition.findMany({ where: { userId, sessionId, turnId: fillTurnId, parentTaskId: rootTaskId }, take: 2,
        select: { id: true, stepId: true, status: true, idempotencyKey: true, targetTaskIds: true, matchedTaskIds: true, result: true,
          createdAt: true, deadlineAt: true, suspendedAt: true, resolvedAt: true, consumedAt: true } }),
      testDb.applicationTask.findMany({ where: { id: fill.applicationTaskId, userId, sessionId, fillTurnId, jobId: fill.jobId }, take: 2,
        select: { status: true, checkpoint: true } }),
      testDb.agentApproval.findMany({ where: { id: fill.approvalId, userId, sessionId, turnId: fillTurnId,
        taskId: fill.applicationTaskId, jobId: fill.jobId, type: "submit_application" }, take: 2,
        select: { status: true, expiresAt: true, consumedAt: true } }),
      testDb.applicationTaskEvent.findMany({ where: { taskId: fill.applicationTaskId, type: "reviewed_application_fill_browser_started" }, take: 2,
        select: { actor: true, data: true } }),
      testDb.applicationTaskEvent.findMany({ where: { taskId: fill.applicationTaskId, type: "form_filled" }, take: 2,
        select: { actor: true, data: true } }),
      testDb.agentEvent.findMany({ where: { sessionId, turnId: fillTurnId, taskId: fill.fillerTaskId, type: "item.delta",
        AND: [{ payload: { path: ["kind"], equals: "lifecycle" } },
          { payload: { path: ["event", "type"], equals: "task.completed" } }] }, take: 2,
        select: { id: true } }),
      testDb.applicationTaskEvent.findMany({ where: { taskId: fill.applicationTaskId, type: "reviewed_fill_dependency_wait_consumed" }, take: 2,
        select: { id: true } }),
    ])
    const wait = waits.length === 1 && waits[0]?.id === waitId ? waits[0] : null
    const filler = fillers[0]!
    const waitStatus = waits.length > 1 ? "ambiguous" : !wait ? waits.length === 0 ? "missing" : "other"
      : wait.status === "waiting" ? "waiting" : wait.status === "ready" ? "ready" : wait.status === "timed_out" ? "timed_out" : "other"
    const waitTargets = waits.length > 1 ? "ambiguous" : !wait ? waits.length === 0 ? "missing" : "unavailable"
      : isDeepStrictEqual(wait.targetTaskIds, [fill.fillerTaskId])
        && (wait.status === "waiting" ? isDeepStrictEqual(wait.matchedTaskIds, [])
          : wait.status === "ready" && isDeepStrictEqual(wait.matchedTaskIds, [fill.fillerTaskId])) ? "exact" : "mismatch"
    const waitDeadlineAtFill = dateRelation(filler.completedAt, wait?.deadlineAt ?? null)
    const waitDeadlineNow = wait?.deadlineAt instanceof Date ? wait.deadlineAt.getTime() > Date.now() ? "live" : "expired" : "unavailable"
    const invocation = await inspectWaitCall(fill, rootTaskId, wait)
    const app = apps[0], approval = approvals[0]
    const appCheckpoint = apps.length > 1 ? "ambiguous" : !app ? "missing"
      : app.status === "waiting_for_authorization" && app.checkpoint === "form_filled" ? "form_filled_waiting_authorization"
        : app.status === "filling" && app.checkpoint === "submission_authorized" ? "submission_authorized" : "other"
    const approvalExpired = approval?.expiresAt instanceof Date && approval.expiresAt.getTime() <= Date.now()
    const approvalState = approvals.length > 1 ? "ambiguous" : !approval ? "missing" : approval.consumedAt !== null ? "consumed"
      : approval.status === "pending" ? approvalExpired ? "pending_expired" : "pending_live"
        : approval.status === "approved" ? approvalExpired ? "approved_expired" : "approved_live" : "other"
    const turnInput = jsonRecord(turn.input), sourceMarker = jsonRecord(turnInput?.reviewedApplicationMaterialSource)
    const sourceTurnId = sourceMarker?.schemaVersion === REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA
      && typeof sourceMarker.sourceTurnId === "string" && sourceMarker.sourceTurnId.trim() === sourceMarker.sourceTurnId
      ? sourceMarker.sourceTurnId : null
    const browser = browserRows[0], parsedBrowser = browserRows.length === 1 ? parseReviewedApplicationFillBrowserStartEvent(browser?.data) : null
    const browserStart = browserRows.length > 1 ? "ambiguous" : !browser ? "missing" : browser.actor === "worker" && parsedBrowser
      && parsedBrowser.userId === userId && parsedBrowser.sessionId === sessionId && parsedBrowser.fillTurnId === fillTurnId
      && parsedBrowser.applicationTaskId === fill.applicationTaskId && parsedBrowser.jobId === fill.jobId
      && parsedBrowser.fillerTaskId === fill.fillerTaskId && parsedBrowser.attemptCount === fill.fillerAttemptCount
      && sourceTurnId !== null && parsedBrowser.proof.sourceTurnId === sourceTurnId ? "exact" : "mismatch"
    const filled = filledRows[0]
    const formFilled = filledRows.length > 1 ? "ambiguous" : !filled ? "missing" : filled.actor === "worker"
      && isDeepStrictEqual(filled.data, { turnId: fillTurnId }) ? "exact" : "mismatch"
    const settlementProof = rootResultExact && wait ? await readOriginalFillDependency(fill, rootTaskId, {
      waitId: wait.id, stepCount: Number(rootResult.stepCount), toolCallCount: Number(rootResult.toolCallCount) }) : null
    const settlementReceipt = receipts.length > 1 ? "multiple" : !receipts.length ? "none"
      : settlementProof ? "exact_atomic" : "present_unverified"
    return sanitizeParkedSettledFillTimeoutEvidence({ ...base,
      rootResult: rootResultExact ? "exact" : "mismatch", waitStatus, waitDeadlineAtFill, waitDeadlineNow, waitTargets,
      waitStep: invocation.step, waitTool: invocation.tool, waitProof: invocation.proof,
      applicationCheckpoint: appCheckpoint, approval: approvalState, browserStart, formFilled,
      graphTaskCompleted: countCategory(graphRows.length), settlementReceipt })
  }

  async function approveParkedSettledFill(fill: ReviewedFillWitness, revision: number) {
    const { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId, artifactHash } = fill
    const waitItemId = `agent-wait:approval:${approvalId}`, toolCallId = `application-submit:${applicationTaskId}`
    const approvalWhere = { id: approvalId, userId, sessionId, turnId: fillTurnId, taskId: applicationTaskId,
      jobId, toolCallId, type: "submit_application", status: "pending", decidedAt: null, consumedAt: null }
    const approvalSelect = { scopeHash: true, revision: true, resourceHash: true, materialHash: true,
      answersHash: true, expiresAt: true, nonceHash: true, payload: true } as const
    const eventScope = { sessionId, turnId: fillTurnId }
    const [original, issues, { GET }, { POST }] = await Promise.all([
      testDb.agentApproval.findFirstOrThrow({ where: approvalWhere, select: approvalSelect }),
      testDb.agentEvent.findMany({ where: { ...eventScope, type: "approval.requested", correlationId: approvalId }, take: 2 }),
      import("@/app/api/agent/sessions/[id]/approvals/[approvalId]/route"),
      import("@/app/api/agent/sessions/[id]/actions/route"),
    ])
    const issue = issues[0]
    if (issues.length !== 1 || !issue || !isApprovalHash(original.scopeHash) || !isApprovalHash(original.resourceHash)
      || artifactHash !== `sha256:${original.resourceHash}` || !original.expiresAt || original.revision + 1 !== revision
      || issue.actor !== "orchestrator" || issue.taskId !== applicationTaskId || issue.itemId !== null || issue.causationId !== null
      || issue.idempotencyKey !== `approval:${approvalId}:requested`
      || !isDeepStrictEqual(issue.payload, { approvalId, action: "submit_application", scopeHash: original.scopeHash, revision: original.revision })) {
      throw new Error("parked_settled_original_approval_unconfirmed")
    }

    const bearer = await signedBearer(userId)
    const refreshed = await GET(apiRequest(`/api/agent/sessions/${sessionId}/approvals/${approvalId}`, bearer, "GET"), {
      params: Promise.resolve({ id: sessionId, approvalId }),
    })
    const readback = refreshed.status === 200 ? await jsonResponse(refreshed) : null
    const nonce = jsonString(readback, "receiptNonce"), constraintHash = jsonString(readback, "scopeHash")
    if (!nonce || !isApprovalHash(constraintHash) || constraintHash === original.scopeHash) {
      throw new Error("parked_settled_receipt_refresh_unconfirmed")
    }
    const [rotated, rotations, waiting] = await Promise.all([
      testDb.agentApproval.findFirstOrThrow({ where: approvalWhere, select: approvalSelect }),
      testDb.agentEvent.findMany({ where: { ...eventScope, type: "approval.receipt_rotated", correlationId: approvalId }, take: 2 }),
      testDb.agentItem.findFirstOrThrow({ where: { ...eventScope, id: waitItemId }, select: { type: true, status: true, content: true } }),
    ])
    const rotation = rotations[0], waitingContent = jsonRecord(waiting.content)
    const nonceHash = await hashApprovalNonce(nonce)
    if (rotations.length !== 1 || !rotation || rotation.sequence <= issue.sequence || rotation.actor !== "system"
      || rotation.taskId !== applicationTaskId || rotation.itemId !== waitItemId || rotation.causationId !== null
      || rotation.idempotencyKey !== `approval:${approvalId}:receipt-rotated:${constraintHash}`
      || !isDeepStrictEqual(rotation.payload, { approvalId: "[REDACTED]", revision: original.revision, scopeHash: constraintHash })
      || nonceHash === original.nonceHash || !isDeepStrictEqual(rotated, { ...original, scopeHash: constraintHash, nonceHash })
      || waiting.type !== "approval_request" || waiting.status !== "started" || waitingContent?.approvalId !== approvalId
      || waitingContent.scopeHash !== constraintHash || waitingContent.receiptRevision !== original.revision) {
      throw new Error("parked_settled_receipt_rotation_unconfirmed")
    }
    console.log("PARKED_SETTLED_ROTATION_VERIFIED")

    const response = await POST(apiRequest(`/api/agent/sessions/${sessionId}/actions`, bearer, "POST", {
      type: "approval_response", approvalId, decision: "approved", receiptNonce: nonce,
      expectedTurnId: fillTurnId, expectedRevision: revision,
    }), { params: Promise.resolve({ id: sessionId }) })
    const approved = response.status === 200 ? jsonRecord(await jsonResponse(response)) : null
    const workerTaskId = jsonString(approved, "taskId")
    if (approved?.queued !== true || approved.duplicate !== false || !workerTaskId) {
      throw new Error("parked_settled_approval_queue_unconfirmed")
    }
    const decisions = await testDb.agentEvent.findMany({ where: { ...eventScope, type: { in: ["approval.resolved", "turn.wakeup"] },
      sequence: { gt: issue.sequence } }, orderBy: { sequence: "asc" }, take: 3 })
    const [decision, wake] = decisions
    const waitOutcome = { waitKind: "approval", waitId: approvalId, itemId: waitItemId, turnId: fillTurnId, toolCallId,
      status: "approved", nextTurnRevision: revision + 1 }
    const wakePayload = jsonRecord(wake?.payload)
    if (decisions.length !== 2 || !decision || !wake || decision.type !== "approval.resolved" || wake.type !== "turn.wakeup"
      || decision.sequence <= rotation.sequence || wake.sequence <= decision.sequence
      || decision.actor !== "user" || decision.taskId !== applicationTaskId || decision.itemId !== waitItemId
      || decision.correlationId !== approvalId || decision.causationId !== waitItemId || !decision.idempotencyKey?.startsWith("agent-wait-command:")
      || !isDeepStrictEqual(decision.payload, { ...waitOutcome, answerAvailable: false })
      || wake.actor !== "user" || wake.taskId !== null || wake.itemId !== waitItemId || wake.correlationId !== fillTurnId
      || wake.causationId !== decision.id || wake.idempotencyKey !== decision.idempotencyKey + ":wakeup"
      || !isDeepStrictEqual(wakePayload, { ...waitOutcome, answerAvailable: wakePayload?.answerAvailable })
      || (wakePayload?.answerAvailable !== false && wakePayload?.answerAvailable !== "[REDACTED]")) {
      throw new Error("parked_settled_approval_wake_unconfirmed")
    }
    return { workerTaskId, constraintHash, approvalRevision: original.revision, artifactHash: original.resourceHash,
      waitItemId, wake, decision, approvedTurnRevision: revision + 1 }
  }

  type ParkedSettledApproval = Awaited<ReturnType<typeof approveParkedSettledFill>>
  type ParkedSettledFill = NonNullable<Awaited<ReturnType<typeof readParkedSettledFill>>>

  async function assertParkedSettledRoleIsolation(
    fill: ReviewedFillWitness, roles: { workerPgUrl: string; workerRole: string; nominationPgUrl: string; nominationRole: string },
  ): Promise<void> {
    const { userId, sessionId, fillTurnId } = fill
    const foreignUserId = `${ids.foreignUser}-parked-settled`
    await testDb.user.create({ data: { id: foreignUserId, email: `${foreignUserId}@example.test`, name: "Other Fixture Candidate" } })
    createdUsers.push(foreignUserId)
    const anchor = await testDb.agentOutbox.findFirstOrThrow({ where: { aggregateId: sessionId, topic: "agent.turn.dispatch",
      idempotencyKey: `turn-dispatch:${fillTurnId}` }, select: { id: true } })
    for (const [pgUrl, role, readsPayload] of [
      [roles.workerPgUrl, roles.workerRole, true], [roles.nominationPgUrl, roles.nominationRole, false],
    ] as const) {
      const client = new PrismaClient({ datasources: { db: { url: pgUrl } } })
      try {
        await client.$transaction(async tx => {
          const read = (owner: string) => tx.$queryRaw<Array<{ scoped: boolean; seesSession: boolean; seesAnchor: boolean }>>`
            SELECT (CURRENT_USER::text = ${role} AND current_setting('app.user_id', true) = ${owner}
              AND NOT pg.rolsuper AND NOT pg.rolbypassrls AND row_security_active('agent_sessions'::regclass)
              AND row_security_active('agent_outbox'::regclass)
              AND has_column_privilege('agent_outbox', 'payload', 'SELECT') = ${readsPayload}) AS scoped,
              EXISTS (SELECT 1 FROM "agent_sessions" WHERE "id" = ${sessionId} AND "userId" = ${userId}) AS "seesSession",
              EXISTS (SELECT 1 FROM "agent_outbox" WHERE "id" = ${anchor.id} AND "aggregateId" = ${sessionId}) AS "seesAnchor"
            FROM pg_catalog.pg_roles AS pg WHERE pg.rolname = CURRENT_USER`
          const owned = await read(userId)
          await tx.$queryRaw`SELECT set_config('app.user_id', ${foreignUserId}, true)`
          const foreign = await read(foreignUserId)
          if (!isDeepStrictEqual(owned, [{ scoped: true, seesSession: true, seesAnchor: true }])
            || !isDeepStrictEqual(foreign, [{ scoped: true, seesSession: false, seesAnchor: false }])) {
            throw new Error("parked_settled_role_visibility_unconfirmed")
          }
        })
      } finally { await client.$disconnect() }
    }
  }

  async function assertParkedSettledWakeHeld(
    queue: InstanceType<typeof Queue>, fill: ReviewedFillWitness, parked: ParkedSettledFill,
    approved: ParkedSettledApproval, before: FixtureStats,
  ) {
    const { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId } = fill
    const { workerTaskId, constraintHash, wake, waitItemId, approvedTurnRevision, decision } = approved
    const wakeWhere = { aggregateId: sessionId, topic: "agent.turn.wakeup", idempotencyKey: "agent-event:" + wake.id }
    const held = await pollReviewed("parked_settled_wake_hold_timeout", async () => {
      const current = await testDb.agentOutbox.findFirst({ where: wakeWhere })
      if (!current?.publishedAt) return null
      if (current.lastError !== "settled_fill_approval_held") throw new Error("parked_settled_wake_not_held")
      return current
    }).catch(async (error: unknown) => {
      if (error instanceof Error && error.message === "parked_settled_wake_hold_timeout") {
        let diagnostic: unknown = { readFailure: true }
        try {
          diagnostic = await testDb.agentOutbox.findFirst({ where: wakeWhere,
            select: { publishedAt: true, lastError: true, attemptCount: true } })
        } catch { /* Keep the fixed unavailable category. */ }
        console.error("PARKED_SETTLED_WAKE_TIMEOUT " + JSON.stringify({ ...parkedSettledWakeTimeoutDiagnostic(diagnostic),
          processing: parkedSettledWakeProcessingDiagnostic(worker?.lines) }))
      }
      throw error
    })
    const [turn, approval, wait, task, job, dispatches, events, typedAttempts, settlementReceipts, ordinaryResumes, stats] = await Promise.all([
      readParkedSettledFill(fill),
      testDb.agentApproval.findFirstOrThrow({ where: { id: approvalId, userId, sessionId, turnId: fillTurnId, taskId: applicationTaskId, jobId } }),
      testDb.agentItem.findFirstOrThrow({ where: { id: waitItemId, sessionId, turnId: fillTurnId } }),
      testDb.applicationTask.findFirstOrThrow({ where: { id: applicationTaskId, userId, sessionId, jobId, fillTurnId } }),
      testDb.job.findFirstOrThrow({ where: { id: jobId, userId } }),
      testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: "application.submit.dispatch" }, take: 2 }),
      testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId,
        type: { in: ["submission_queued", "submission_execution_started", "submission_execution_settled"] } }, take: 2 }),
      testDb.submissionAttempt.count({ where: { OR: [{ receiptId: approvalId }, { userId, jobId }] } }),
      testDb.agentOutbox.count({ where: { aggregateId: sessionId, topic: "agent.reviewed-fill.settled-resume" } }),
      testDb.agentEvent.count({ where: { sessionId, turnId: fillTurnId, type: "turn.resumed", sequence: { gt: decision.sequence } } }),
      requestFixtureStats(),
    ])
    const dispatch = dispatches[0], event = events[0], waitContent = jsonRecord(wait.content)
    if (held.attemptCount !== 1 || jsonString(held.payload, "eventId") !== wake.id || jsonString(held.payload, "turnId") !== fillTurnId
      || !isDeepStrictEqual(turn, { ...parked, revision: approvedTurnRevision }) || ordinaryResumes !== 0
      || approval.status !== "approved" || approval.consumedAt !== null || !(approval.decidedAt instanceof Date)
      || approval.revision !== approved.approvalRevision || approval.scopeHash !== constraintHash || approval.resourceHash !== approved.artifactHash
      || wait.type !== "approval_request" || wait.status !== "completed" || wait.revision !== 1 || !wait.completedAt
      || waitContent?.approvalId !== approvalId || waitContent.scopeHash !== constraintHash || waitContent.decision !== "approved"
      || waitContent.receiptRevision !== approved.approvalRevision || waitContent.respondedAt !== approval.decidedAt.toISOString()
      || task.status !== "filling" || task.checkpoint !== "submission_authorized" || task.workerTaskId !== workerTaskId || task.question !== null
      || job.status !== "saved" || job.workflowState !== "queued" || job.url !== reviewedMultipartDestination || job.appliedAt !== null
      || events.length !== 1 || event?.type !== "submission_queued" || event.actor !== "user"
      || !isDeepStrictEqual(event.data, { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId, receiptId: approvalId, constraintHash, workerTaskId })
      || dispatches.length !== 1 || !dispatch || dispatch.publishedAt !== null || dispatch.attemptCount !== 0 || dispatch.lastError !== null
      || jsonString(jsonRecord(dispatch.payload)?.submitPayload, "applyUrl") !== reviewedMultipartDestination
      || !await matchesReviewedPreIntentSubmitOutbox(dispatch, { userId, sessionId, jobId, applicationTaskId, fillTurnId,
        receiptId: approvalId, constraintHash }, workerTaskId)
      || typedAttempts !== 0 || settlementReceipts !== 0 || !await queue.isPaused() || await queue.getJob(workerTaskId) !== undefined
      || stats.reviewedReceiverRequestCount !== 0 || stats.reviewedReceiverAcceptedCount !== 0 || stats.reviewedReceiverReceiptCount !== 0
      || stats.submitCount !== before.submitCount || stats.reviewedSubmitCount !== before.reviewedSubmitCount
      || stats.deniedBrowserWriteCount !== before.deniedBrowserWriteCount || stats.blocked.length !== 0) {
      throw new Error("parked_settled_paused_boundary_unconfirmed")
    }
    console.log("PARKED_SETTLED_WAKE_HELD")
    return dispatch.id
  }

  async function assertParkedSettledFinal(
    fill: ReviewedFillWitness, parked: ParkedSettledFill, approved: ParkedSettledApproval,
    dispatchId: string, before: Awaited<ReturnType<typeof readReviewedFillHistory>>,
  ): Promise<void> {
    const { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId } = fill
    const { rootTaskId } = parked
    const { workerTaskId, constraintHash, approvedTurnRevision, decision } = approved
    const scope = { sessionId, turnId: fillTurnId }
    const readAcknowledgedReceipt = async () => {
      const rows = await testDb.agentOutbox.findMany({ where: { topic: "agent.reviewed-fill.settled-resume", aggregateId: sessionId }, take: 2 })
      if (rows.length > 1) throw new Error("parked_settled_duplicate_handoff")
      return rows[0]?.publishedAt ? rows[0] : null
    }
    const diagnosticScope: ParkedSettledSyntheticScope = { userId, sessionId, jobId, applicationTaskId, fillTurnId,
      workerTaskId, approvalId, constraintHash, artifactHash: approved.artifactHash, rootTaskId, dispatchId }
    let receiptRow: NonNullable<Awaited<ReturnType<typeof readAcknowledgedReceipt>>>
    try {
      receiptRow = await pollReviewed("parked_settled_final_ack_timeout", readAcknowledgedReceipt)
    } catch (error: unknown) {
      if (error instanceof Error && error.message === "parked_settled_final_ack_timeout") {
        try {
          const diagnostic = await readParkedSettledFinalAckTimeoutDiagnostic(diagnosticScope)
          console.error("PARKED_SETTLED_FINAL_ACK_DIAGNOSTIC " + JSON.stringify({ ...diagnostic,
            resumeStages: projectParkedSettledResumeStages(worker?.lines) }))
        } catch {
          const diagnostic = projectParkedSettledAckTimeoutDiagnostic(diagnosticScope, {
            database: { available: false }, turn: { available: false }, root: { available: false }, steps: { available: false },
          })
          console.error("PARKED_SETTLED_FINAL_ACK_DIAGNOSTIC " + JSON.stringify({ ...diagnostic,
            resumeStages: projectParkedSettledResumeStages(worker?.lines) }))
        }
      }
      throw error
    }
    const { id, topic, aggregateId, idempotencyKey, payload } = receiptRow
    const receipt = jsonRecord(payload)
    const receiptKey = createHash("sha256").update(JSON.stringify([applicationTaskId, fillTurnId]), "utf8").digest("hex")
    // The real Worker consumer parsed this handoff and derived its private terminal Step ID before completing the Turn.
    // This Web readback pins the persisted row identity and the sole Step-to-Final links without importing Worker source.
    if (!receipt || topic !== "agent.reviewed-fill.settled-resume" || aggregateId !== sessionId
      || id !== `settled-fill-resume-outbox-${receiptKey}` || idempotencyKey !== `settled-fill-resume:${receiptKey}`
      || receipt.schemaVersion !== "agent-harness.v2.settled-approved-fill-resume.v1"
      || receiptRow.attemptCount !== 1 || receiptRow.lastError !== null
      || receipt.userId !== userId || receipt.sessionId !== sessionId || receipt.fillTurnId !== fillTurnId
      || receipt.applicationTaskId !== applicationTaskId || receipt.rootTaskId !== rootTaskId
      || receipt.jobId !== jobId || receipt.approvalId !== approvalId || receipt.workerTaskId !== workerTaskId
      || receipt.constraintHash !== constraintHash) throw new Error("parked_settled_settlement_receipt_invalid")

    const [turn, root, history, completion, attemptRows, approval, task, job, dispatches, events, ordinaryResumes, originalDispatches] = await Promise.all([
      testDb.agentTurn.findFirstOrThrow({ where: { id: fillTurnId, sessionId, userId, rootTaskId } }),
      testDb.subAgentTask.findFirstOrThrow({ where: { ...scope, id: rootTaskId, rootTaskId, parentTaskId: null, session: { userId } } }),
      readReviewedFillHistory(scope),
      testDb.agentEvent.findFirstOrThrow({ where: { ...scope, type: "turn.completed", id: `turn:${fillTurnId}:event:turn-completed` } }),
      testDb.submissionAttempt.findMany({ where: { OR: [{ receiptId: approvalId }, { userId, jobId }] }, take: 2 }),
      testDb.agentApproval.findFirstOrThrow({ where: { id: approvalId, userId, ...scope, taskId: applicationTaskId, jobId } }),
      testDb.applicationTask.findFirstOrThrow({ where: { id: applicationTaskId, userId, sessionId, jobId, fillTurnId } }),
      testDb.job.findFirstOrThrow({ where: { id: jobId, userId } }),
      testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: "application.submit.dispatch" }, take: 2 }),
      testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId, type: { in: [
        "submission_queued", "submission_execution_started", "submission_execution_settled", "submission_terminal_observed",
      ] } }, take: 5 }),
      testDb.agentEvent.count({ where: { ...scope, type: "turn.resumed", sequence: { gt: decision.sequence } } }),
      testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: "agent.turn.dispatch",
        payload: { path: ["turnId"], equals: fillTurnId } }, take: 2, select: { idempotencyKey: true, publishedAt: true } }),
    ])
    const attempt = attemptRows[0], dispatch = dispatches[0]
    const starts = events.filter(event => event.type === "submission_execution_started" && event.actor === "worker")
    const settles = events.filter(event => event.type === "submission_execution_settled" && event.actor === "worker")
    const observations = events.filter(event => event.type === "submission_terminal_observed" && event.actor === "worker")
    if (attemptRows.length !== 1 || !attempt || attempt.id !== receipt.submissionAttemptId
      || attempt.receiptId !== approvalId || attempt.userId !== userId || attempt.jobId !== jobId || attempt.constraintHash !== constraintHash
      || attempt.artifactHash !== approved.artifactHash || attempt.state !== "submitted" || attempt.errorCode !== null
      || attempt.responseRef !== `application:${applicationTaskId}`
      || approval.status !== "consumed" || approval.revision !== approved.approvalRevision || approval.scopeHash !== constraintHash
      || approval.resourceHash !== approved.artifactHash || !(approval.consumedAt instanceof Date) || !approval.decidedAt
      || approval.decidedAt > approval.consumedAt || !approval.expiresAt || approval.consumedAt >= approval.expiresAt
      || task.status !== "submitted" || task.checkpoint !== "submission_verified" || task.workerTaskId !== workerTaskId || task.error !== null
      || job.status !== "applied" || job.workflowState !== "submitted" || !job.appliedAt
      || dispatches.length !== 1 || dispatch?.id !== dispatchId || !dispatch.publishedAt
      || !await matchesReviewedPreIntentSubmitOutbox(dispatch, { userId, sessionId, jobId, applicationTaskId, fillTurnId,
        receiptId: approvalId, constraintHash }, workerTaskId)
      || events.length !== 4 || events.filter(event => event.type === "submission_queued" && event.actor === "user").length !== 1
      || starts.length !== 1 || starts[0]?.id !== receipt.startedEventId
      || settles.length !== 1 || settles[0]?.id !== receipt.settledEventId
      || observations.length !== 1 || observations[0]?.id !== receipt.terminalEventId
      || jsonString(observations[0]?.data, "terminalState") !== "completed") {
      throw new Error("parked_settled_submit_terminal_unconfirmed")
    }

    const newSteps = history.steps.filter(step => !before.steps.some(prior => step.id === prior.id))
    const step = newSteps[0], rootResult = jsonRecord(root.result)
    if (turn.status !== "completed" || !turn.completedAt || turn.leaseVersion !== parked.leaseVersion + 1
      || turn.revision !== approvedTurnRevision + 2 || turn.leaseOwnerId !== null || turn.leaseStartedAt !== null || turn.leaseExpiresAt !== null
      || root.status !== "completed" || root.attemptCount !== 1 || root.leaseOwner !== null || root.leaseExpiresAt !== null
      || root.interruptRequestedAt !== null || root.failureReason !== null || !root.completedAt
      || ordinaryResumes !== 0 || originalDispatches.length !== 1 || originalDispatches[0]?.idempotencyKey !== `turn-dispatch:${fillTurnId}`
      || !originalDispatches[0].publishedAt || history.executionStarts !== before.executionStarts
      || !isDeepStrictEqual(history.fillers, before.fillers)
      || !before.steps.every(prior => isDeepStrictEqual(history.steps.find(candidate => candidate.id === prior.id), prior))
      || newSteps.length !== 1 || !step || step.taskId !== rootTaskId || step.attempt !== 1 || step.status !== "completed"
      || step.finishReason !== "stop" || step.errorCode !== null || step.inputTokens !== 0 || step.outputTokens !== 0
      || Number(step.estimatedCostUsd) !== 0 || step.providerResponseId !== null || step.providerConversationId !== null
      || !isDeepStrictEqual(step.consumedInputIds, [])) throw new Error("parked_settled_original_terminal_unconfirmed")
    const finalItemId = `turn:${fillTurnId}:item:final:${step.id}`
    const item = await testDb.agentItem.findFirstOrThrow({ where: { id: finalItemId, ...scope, taskId: rootTaskId, stepId: step.id,
      type: "agent_message", phase: "final_answer", status: "completed", revision: 1 } })
    const final = jsonRecord(JSON.parse(turn.finalResponse ?? "")), content = jsonRecord(item.content), completed = jsonRecord(completion.payload)
    if (completion.actor !== "orchestrator" || completion.taskId !== rootTaskId || completion.itemId !== item.id
      || completion.correlationId !== step.id || completion.sequence <= decision.sequence || completion.sequence !== turn.terminalEventSequence
      || completed?.taskId !== rootTaskId || completed.turnId !== fillTurnId || completed.finalItemId !== item.id
      || final?.schemaVersion !== "agent-harness.v2.final" || final.completed !== true || final.terminalReason !== "goal_satisfied"
      || !isDeepStrictEqual(final.evidenceRefs, ["approved-fill-settled-worker-outcome"])
      || final.stepCount !== parked.dependency.stepCount + 1 || final.toolCallCount !== parked.dependency.toolCallCount
      || !isDeepStrictEqual(content?.final, final) || content?.text !== final.response
      || !isDeepStrictEqual(rootResult, { status: "completed", finalItemId: item.id, waitId: null,
        stepCount: final.stepCount, toolCallCount: final.toolCallCount })) throw new Error("parked_settled_final_item_unconfirmed")
    const { waitId, stepCount, toolCallCount } = parked.dependency
    if (!isDeepStrictEqual(await readOriginalFillDependency(fill, rootTaskId, { waitId, stepCount, toolCallCount }), parked.dependency))
      throw new Error("parked_settled_original_dependency_changed")

    const transaction = await testDb.$queryRaw<Array<{ same: boolean }>>`
      SELECT (turn.xmin = root.xmin AND root.xmin = step.xmin AND step.xmin = item.xmin
        AND item.xmin = completion.xmin AND completion.xmin = handoff.xmin) AS same
      FROM "agent_turns" AS turn
      JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."sessionId" = turn."sessionId" AND root."turnId" = turn."id"
      JOIN "agent_steps" AS step ON step."id" = ${step.id} AND step."turnId" = turn."id" AND step."taskId" = root."id"
      JOIN "agent_items" AS item ON item."id" = ${item.id} AND item."stepId" = step."id" AND item."turnId" = turn."id"
      JOIN "agent_events" AS completion ON completion."id" = ${completion.id} AND completion."turnId" = turn."id" AND completion."itemId" = item."id"
      JOIN "agent_outbox" AS handoff ON handoff."id" = ${id} AND handoff."aggregateId" = turn."sessionId"
      WHERE turn."id" = ${fillTurnId} AND turn."sessionId" = ${sessionId} AND turn."userId" = ${userId} AND root."id" = ${rootTaskId}
    `
    if (transaction.length !== 1 || transaction[0]?.same !== true) throw new Error("parked_settled_final_ack_atomicity_unconfirmed")
  }

  async function clearParkedSettledWork(
    queue: InstanceType<typeof Queue>, scope: (typeof reviewedScopes)[number], fill: ReviewedFillWitness | undefined,
  ): Promise<void> {
    const turns = turnQueue, subagents = subagentQueue
    const deadline = Date.now() + 20_000
    if (!turns || !subagents || !await queueOperationBeforeDeadline(queue, () => queue.isPaused(), deadline)
      || await queueOperationBeforeDeadline(queue, () => queue.getWorkersCount(), deadline) !== 0) {
      throw new Error("parked_settled_cleanup_queue_unconfirmed")
    }
    const { userId, sessionId, jobId } = scope
    const [session, task, turnRows, childRows] = await Promise.all([
      testDb.agentSession.findUnique({ where: { id: sessionId }, select: { userId: true, source: true } }),
      testDb.applicationTask.findFirst({ where: scope, select: { id: true, fillTurnId: true } }),
      testDb.agentTurn.findMany({ where: { userId, sessionId }, select: { id: true } }),
      testDb.subAgentTask.findMany({ where: { sessionId, session: { userId } }, select: { id: true } }),
    ])
    if (userId !== parkedSettledCandidate.userId || (session && (session.userId !== userId || session.source !== "application_full_loop"))
      || (!session && (task || turnRows.length || childRows.length))
      || (fill && (task?.id !== fill.applicationTaskId || task.fillTurnId !== fill.fillTurnId))) {
      throw new Error("parked_settled_cleanup_scope_unconfirmed")
    }
    if (!session) return
    const ownedTurns = new Set(turnRows.map(row => row.id)), ownedChildren = new Set(childRows.map(row => row.id))
    await Promise.all([
      removeScopedQueueJobs(queue, job => Boolean(task) && jsonString(job.data, "userId") === userId
        && jsonString(job.data, "sessionId") === sessionId && jsonString(job.data, "jobId") === jobId
        && jsonString(job.data, "applicationTaskId") === task?.id, deadline),
      removeScopedQueueJobs(turns, job => ownedTurns.has(jsonString(job.data, "turnId") ?? ""), deadline),
      removeScopedQueueJobs(subagents, job => ownedChildren.has(jsonString(job.data, "taskId") ?? ""), deadline),
    ])
    await testDb.$transaction(async tx => {
      if (fill) await tx.submissionAttempt.deleteMany({ where: { userId, jobId, receiptId: fill.approvalId } })
      if (task) await tx.applicationTask.deleteMany({ where: { ...scope, id: task.id } })
      await tx.agentOutbox.deleteMany({ where: { aggregateId: sessionId } })
      const deleted = await tx.agentSession.deleteMany({ where: { id: sessionId, userId, source: "application_full_loop" } })
      if (deleted.count !== 1) throw new Error("parked_settled_cleanup_session_changed")
    })
  }

  async function runParkedSettledOriginalScenario() {
    parkedScenarioStarted = true
    parkedApplyQueueHandoff = "cleanup_unconfirmed"
    const queue = applyQueue
    if (!queue) throw new Error("parked_settled_apply_queue_unavailable")
    checkTlsAndIsolation()
    if (!reviewedBrowserContained) await witnessBrowserContainment()
    const receiver = site, receiverCommands = receiver?.stdin
    if (!receiver || !receiverCommands || exited(receiver)) throw new Error("parked_settled_receiver_unavailable")
    const firstScope = reviewedScopes.length, applyWasPaused = await queue.isPaused()
    const { provisionParkedSettledFillRoles } = await import("./application-task-full-loop.parked-settled-fill.fixture")
    let roles: Awaited<ReturnType<typeof provisionParkedSettledFillRoles>> | undefined
    let roleProvisionStarted = false
    let fill: ReviewedFillWitness | undefined
    let syntheticDispatchScope: ParkedSettledSyntheticScope | undefined
    let queueResumeReturned = false
    let receiverArming = false
    let stage = "apply_pause", failure: Error | undefined
    let applyArmingPhase = "queue_preflight"
    try {
      await queueOperationBeforeDeadline(queue, () => queue.pause(), Date.now() + 10_000)
      await stopFixture(worker)
      stage = "original_fill"
      const original = spawnFixture("reviewed-pre-intent-worker", "parked-settled")
      worker = original
      await waitLine(original, "WORKER_READY", 90_000)
      fill = await witnessReviewedFill("parked-settled")
      const { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId } = fill
      const currentFill = fill
      let parked: ParkedSettledFill
      try {
        parked = await pollReviewed("parked_settled_original_park_timeout", () => readParkedSettledFill(currentFill), 30_000)
      } catch (error: unknown) {
        if (error instanceof Error && error.message === "parked_settled_original_park_timeout") {
          let evidence: ParkedSettledFillTimeoutEvidence
          try {
            const observed = await Promise.race([
              readParkedSettledFillTimeoutEvidence(currentFill), delay(2_000).then(() => null),
            ])
            evidence = sanitizeParkedSettledFillTimeoutEvidence(observed)
          }
          catch { evidence = sanitizeParkedSettledFillTimeoutEvidence(null) }
          try { console.error("PARKED_SETTLED_ORIGINAL_TIMEOUT_EVIDENCE " + JSON.stringify(evidence)) } catch {}
        }
        throw error
      }
      const before = await readReviewedFillHistory({ sessionId, turnId: fillTurnId })

      stage = "original_quiescence"
      const shutdown = await stopReviewedPreIntentFixture(original)
      if (shutdown) throw new Error("parked_settled_original_" + shutdown)
      worker = undefined
      const isolationDeadline = Date.now() + 10_000
      if (original.exitCode !== 0 || !isDeepStrictEqual(parked, await readParkedSettledFill(fill))
        || !await queueOperationBeforeDeadline(queue, () => queue.isPaused(), isolationDeadline)
        || await queueOperationBeforeDeadline(queue, () => queue.getWorkersCount(), isolationDeadline) !== 0) {
        throw new Error("parked_settled_original_quiescence_unconfirmed")
      }
      const verifyTargetQueueClear = async (approved?: { workerTaskId: string; constraintHash: string }) => {
        const expectedSubmit = expectedSubmissionDispatchIds({ userId, sessionId, jobId, applicationTaskId,
          fillTurnId, workerTaskId: "", approvalId, constraintHash: "" })
        const jobs: Awaited<ReturnType<typeof queue.getJobs>> = []
        let scanIncomplete = false
        const queueScanDeadline = Date.now() + 10_000
        for (const state of PARKED_SETTLED_QUEUE_SCAN_STATES) {
          const remaining = PARKED_SETTLED_QUEUE_SCAN_LIMIT - jobs.length
          const page = await queueOperationBeforeDeadline(queue,
            () => queue.getJobs([state], 0, remaining), queueScanDeadline)
          if (page.length > remaining) { scanIncomplete = true; break }
          jobs.push(...page)
        }
        const [task, submitOutboxRows, reservedAttempts, queuedEvents] = await Promise.all([
          testDb.applicationTask.findFirst({ where: { id: applicationTaskId, userId, sessionId, jobId, fillTurnId },
            select: { workerTaskId: true } }),
          testDb.agentOutbox.findMany({ where: { OR: [
            { id: expectedSubmit.outboxId }, { idempotencyKey: expectedSubmit.idempotencyKey },
            { aggregateId: sessionId, topic: "application.submit.dispatch",
              payload: { path: ["applicationTaskId"], equals: applicationTaskId } },
          ] }, take: 2,
            select: { id: true, topic: true, aggregateId: true, idempotencyKey: true, payload: true,
              publishedAt: true, attemptCount: true, lastError: true } }),
          testDb.submissionAttempt.count({ where: { OR: [{ receiptId: approvalId }, { userId, jobId }] } }),
          testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId, type: "submission_queued" }, take: 2,
            select: { type: true, actor: true, data: true } }),
        ])
        const expectedWorkerTaskId = expectedSubmit.workerTaskId
        const outbox = submitOutboxRows[0]
        const outboxMatches = approved
          ? submitOutboxRows.length === 1 && outbox !== undefined && outbox.publishedAt === null
            && outbox.attemptCount === 0 && outbox.lastError === null
            && await matchesReviewedPreIntentSubmitOutbox(outbox, { userId, sessionId, jobId, applicationTaskId,
              fillTurnId, receiptId: approvalId, constraintHash: approved.constraintHash }, expectedWorkerTaskId)
          : submitOutboxRows.length === 0
        const eventScope: SubmissionTerminalDiagnosticScope = { userId, sessionId, jobId, applicationTaskId, fillTurnId,
          workerTaskId: expectedWorkerTaskId, approvalId, constraintHash: approved?.constraintHash ?? "" }
        const queuedEventsMatch = approved
          ? queuedEvents.length === 1 && exactSubmissionDiagnosticEvent(queuedEvents[0]!, eventScope, "submission_queued")
          : queuedEvents.length === 0
        if (!task || task.workerTaskId !== (approved?.workerTaskId ?? null)
          || (approved !== undefined && approved.workerTaskId !== expectedWorkerTaskId)
          || !outboxMatches || reservedAttempts !== 0 || !queuedEventsMatch) {
          throw new Error("parked_settled_queue_task_scope_unconfirmed")
        }
        const entries = await Promise.all(jobs.map(async job => {
          const entry = projectParkedSettledQueueJob(job, { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId,
            ...(approved ? { constraintHash: approved.constraintHash } : {}) }, expectedWorkerTaskId)
          const observedState = await job.getState().catch(() => "unknown")
          const state = PARKED_SETTLED_QUEUE_SCAN_STATE_SET.has(observedState) ? observedState : "unknown"
          if (mayIgnoreParkedSettledQueueEntry(entry.classification, state)) return null
          return {
            state,
            ...entry,
          }
        }))
        const conflicts = entries.filter((entry): entry is NonNullable<typeof entry> => entry !== null)
        const incompleteIdentity = conflicts.some(entry => entry.classification === "unidentifiable")
        const stateUnavailable = conflicts.some(entry => entry.state === "unknown")
        const targetJobs = conflicts.some(entry => entry.candidate)
        if (scanIncomplete || incompleteIdentity || stateUnavailable || targetJobs) {
          try { console.error("PARKED_SETTLED_QUEUE_CONFLICT_DIAGNOSTIC " + JSON.stringify({
            state: scanIncomplete ? "scan_incomplete" : incompleteIdentity ? "identity_unavailable"
              : stateUnavailable ? "state_unavailable" : "target_job_present", entries: conflicts,
          })) } catch { /* The scoped queue proof remains mandatory. */ }
          throw new Error(scanIncomplete ? "parked_settled_queue_scope_unbounded"
            : incompleteIdentity ? "parked_settled_queue_identity_unavailable"
              : stateUnavailable ? "parked_settled_queue_state_unavailable" : "parked_settled_queue_conflict")
        }
        if (entries.some(entry => entry === null)) console.info("PARKED_SETTLED_QUEUE_SCOPE_DIAGNOSTIC " + JSON.stringify({
          state: "target_clear", foreignJobs: smallCount(entries.length), scan: "complete",
        }))
      }
      await verifyTargetQueueClear()
      console.log("PARKED_SETTLED_ORIGINAL_DEPENDENCY_CLOSED")
      console.log("PARKED_SETTLED_ORIGINAL_QUIESCED")

      stage = "role_provision"
      roleProvisionStarted = true
      roles = await provisionParkedSettledFillRoles(testDb, databaseUrl, { userId })
      stage = "role_isolation"
      await assertParkedSettledRoleIsolation(fill, roles)
      stage = "private_runtime"
      const settledWorker = spawnFixture("parked-settled-fill-worker", "pre-intent", undefined, roles)
      worker = settledWorker
      await waitLine(settledWorker, "PARKED_SETTLED_FILL_READY")

      stage = "workbench"
      const browserBefore = await requestFixtureStats()
      if (!browserBefore.reviewedBrowserWritesSealed || browserBefore.reviewedSubmitCount !== 0 || browserBefore.blocked.length !== 0
        || browserBefore.reviewedReceiverRequestCount !== 0 || browserBefore.reviewedReceiverAcceptedCount !== 0
        || browserBefore.reviewedReceiverReceiptCount !== 0) throw new Error("parked_settled_receiver_not_pristine")
      const approved = await approveParkedSettledFill(fill, parked.revision)
      stage = "wake_hold"
      const dispatchId = await assertParkedSettledWakeHeld(queue, fill, parked, approved, browserBefore)
      syntheticDispatchScope = { userId, sessionId, jobId, applicationTaskId, fillTurnId, dispatchId,
        workerTaskId: approved.workerTaskId, approvalId, constraintHash: approved.constraintHash,
        artifactHash: approved.artifactHash, rootTaskId: parked.rootTaskId }

      stage = "protected_apply_arming"
      await verifyTargetQueueClear(approved)
      if (!settledWorker.stdin || exited(settledWorker)) throw new Error("parked_settled_worker_command_unavailable")
      applyArmingPhase = "receiver_arm_command"
      receiverArming = true
      receiverCommands.write("arm-reviewed-multipart-receiver\n")
      applyArmingPhase = "receiver_arm_wait"
      await waitLine(receiver, "REVIEWED_MULTIPART_RECEIVER_ARMED")
      applyArmingPhase = "worker_start_command"
      settledWorker.stdin.write(`run-parked-settled-apply ${approved.workerTaskId}\n`)
      applyArmingPhase = "worker_armed_wait"
      await waitLine(settledWorker, "PARKED_SETTLED_APPLY_ARMED")
      applyArmingPhase = "post_arm_queue_preflight"
      await verifyTargetQueueClear(approved)
      applyArmingPhase = "worker_count_check"
      await pollReviewed("parked_settled_apply_isolation_unconfirmed", async () => {
        const [paused, workers] = await Promise.all([queue.isPaused(), queue.getWorkersCount()])
        if (!paused || workers > 1) throw new Error("parked_settled_apply_isolation_unconfirmed")
        return workers === 1 ? true : null
      }, 10_000)
      applyArmingPhase = "complete"

      stage = "synthetic_request"
      await queueOperationBeforeDeadline(queue, () => queue.resume(), Date.now() + 10_000)
      queueResumeReturned = true
      await Promise.all([
        waitLine(receiver, "REVIEWED_MULTIPART_RECEIVER_ACCEPTED", 60_000),
        waitLine(settledWorker, "REVIEWED_MULTIPART_CAPTURE bound", 60_000),
        waitLine(settledWorker, "REVIEWED_MULTIPART_START_ACKNOWLEDGED", 60_000),
        waitLine(settledWorker, "REVIEWED_MULTIPART_RELEASE start_acknowledged", 60_000),
        waitLine(settledWorker, "REVIEWED_MULTIPART_RECEIPT_OBSERVING", 60_000),
      ])
      const [pendingReceipt, started, attempts] = await Promise.all([
        requestFixtureStats(),
        testDb.applicationTask.count({ where: { id: applicationTaskId, userId, sessionId, fillTurnId, jobId,
          workerTaskId: approved.workerTaskId, status: "filling", checkpoint: "submission_request_started" } }),
        testDb.submissionAttempt.findMany({ where: { OR: [{ receiptId: approvalId }, { userId, jobId }] }, take: 2 }),
      ])
      if (pendingReceipt.reviewedReceiverRequestCount !== 1 || pendingReceipt.reviewedReceiverAcceptedCount !== 1
        || pendingReceipt.reviewedReceiverReceiptCount !== 0 || started !== 1 || attempts.length !== 1
        || attempts[0]?.receiptId !== approvalId || attempts[0].userId !== userId || attempts[0].jobId !== jobId
        || attempts[0].constraintHash !== approved.constraintHash || attempts[0].artifactHash !== approved.artifactHash
        || attempts[0].state !== "reserved") throw new Error("parked_settled_receiver_request_unconfirmed")
      receiverCommands.write("release-reviewed-multipart-receipt\n")
      await waitLine(settledWorker, "REVIEWED_MULTIPART_RECEIPT_VERIFIED")

      stage = "settled_ack"
      await assertParkedSettledFinal(fill, parked, approved, dispatchId, before)
      const browserAfter = await requestFixtureStats()
      if (browserAfter.reviewedReceiverRequestCount !== 1 || browserAfter.reviewedReceiverAcceptedCount !== 1
        || browserAfter.reviewedReceiverReceiptCount !== 1 || browserAfter.reviewedSubmitCount !== browserBefore.reviewedSubmitCount
        || browserAfter.submitCount !== browserBefore.submitCount || browserAfter.deniedBrowserWriteCount !== browserBefore.deniedBrowserWriteCount
        || browserAfter.blocked.length !== 0 || !browserAfter.reviewedBrowserWritesSealed) {
        throw new Error("parked_settled_synthetic_receipt_unconfirmed")
      }
      console.log("PARKED_SETTLED_FINAL_ACK_VERIFIED")
    } catch (error: unknown) {
      if (stage === "private_runtime") {
        try { console.error("PARKED_SETTLED_PRIVATE_RUNTIME_DIAGNOSTIC "
          + JSON.stringify(parkedSettledPrivateRuntimeDiagnostic(worker))) } catch {}
      }
      if (stage === "protected_apply_arming") {
        try {
          console.error("PARKED_SETTLED_APPLY_ARMING_DIAGNOSTIC "
            + JSON.stringify(parkedSettledApplyArmingDiagnostic(applyArmingPhase, worker?.lines)))
        } catch {}
      }
      if (stage === "synthetic_request" && syntheticDispatchScope) {
        const scope = syntheticDispatchScope
        try {
          const diagnostic = await readParkedSettledSyntheticDiagnostic({
            queue, scope, queueResumeReturned, receiverLines: receiver.lines, workerLines: worker?.lines,
          })
          console.error(PARKED_SETTLED_SYNTHETIC_DIAGNOSTIC_PREFIX + JSON.stringify(diagnostic))
        } catch {
          try {
            const diagnostic = projectParkedSettledSyntheticDiagnostic({
              scope, queueResumeReturned, receiverLines: receiver.lines, workerLines: worker?.lines, readback: null,
            })
            console.error(PARKED_SETTLED_SYNTHETIC_DIAGNOSTIC_PREFIX + JSON.stringify(diagnostic))
          } catch {}
        }
      }
      const detail = error instanceof Error && /^parked_settled_[a-z_]+$/.test(error.message) ? " " + error.message : ""
      failure = new Error("parked_settled_fixture_failed " + stage + detail)
    } finally {
      let cleanupFailure: string | undefined
      const cleanup = async (label: string, action: () => void | Promise<void>) => {
        try {
          await action()
          return true
        } catch {
          cleanupFailure ??= label
          return false
        }
      }
      const pauseCompleted = await cleanup("apply_pause",
        () => queueOperationBeforeDeadline(queue, () => queue.pause(), Date.now() + 10_000))
      const previousWorker = worker
      await cleanup("worker_join", async () => {
        const reportJoinOutcome = (outcome: FixtureJoinOutcome) => {
          console.error(`PARKED_SETTLED_WORKER_JOIN ${outcome}`)
          if (outcome === "nonzero" || outcome === "signaled" || outcome === "forced_timeout" || outcome === "forced_timeout_unconfirmed") {
            console.error("PARKED_SETTLED_WORKER_RESOURCES " + JSON.stringify(projectParkedSettledResources(previousWorker?.lines)))
            console.error("PARKED_SETTLED_WORKER_RESOURCE_SAMPLES " + JSON.stringify(projectParkedSettledSamples(previousWorker?.lines)))
          }
          if (outcome === "forced_timeout" || outcome === "forced_timeout_unconfirmed") {
            const projection = projectParkedSettledShutdownStage(previousWorker?.lines)
            console.error(`PARKED_SETTLED_WORKER_JOIN_LAST_STAGE ${projection.state} ${projection.stage} ${projection.disposition}`)
            console.error("PARKED_SETTLED_WORKER_SHUTDOWN_STAGES "
              + JSON.stringify(projectParkedSettledShutdownTrace(previousWorker?.lines)))
            console.error("PARKED_SETTLED_WORKER_SHUTDOWN_RESOURCES "
              + JSON.stringify(projectParkedSettledShutdownResources(previousWorker?.lines)))
            console.error("PARKED_SETTLED_WORKER_TIMEOUT_ORIGINS "
              + JSON.stringify(projectParkedSettledTimeoutOrigins(previousWorker?.lines)))
          }
        }
        await stopFixture(previousWorker, { closeInput: true, requireGraceful: true, timeoutMs: 10_000,
          onOutcome: reportJoinOutcome })
        if (previousWorker && (!exited(previousWorker) || previousWorker.exitCode !== 0 || previousWorker.signalCode !== null)) {
          throw new Error("parked_settled_worker_join_unconfirmed")
        }
      })
      // A reported exit failure remains evidence even when the process has terminated.
      const workerEnded = !previousWorker || exited(previousWorker)
      if (workerEnded) worker = undefined
      const rolesClosed = await cleanup("roles", async () => {
        if (!workerEnded) throw new Error("parked_settled_worker_still_running")
        if (roleProvisionStarted && !roles) throw new Error("parked_settled_roles_cleanup_unconfirmed")
        await roles?.close()
      })
      const scopeCleared = await cleanup("scope", async () => {
        const scopes = reviewedScopes.slice(firstScope)
        if (scopes.length > 1 || (!scopes[0] && fill) || !workerEnded) throw new Error("parked_settled_cleanup_scope_unconfirmed")
        if (scopes[0]) await clearParkedSettledWork(queue, scopes[0], fill)
      })
      const receiverCleanup = await cleanup("receiver", async () => {
        if (!receiverArming) return
        reviewedBrowserContained = false
        siteReady = false
        let joinFailed = false
        try { await stopFixture(receiver) } catch { joinFailed = true }
        const stopped = exited(receiver)
        if (joinFailed || !stopped || receiver.exitCode !== 0) {
          cleanupFailure ??= "receiver"
          const outcome = !stopped ? "unconfirmed" : receiver.signalCode ? "signaled" : "failed"
          console.error("PARKED_SETTLED_RECEIVER_SHUTDOWN " + outcome)
        }
        if (!stopped) return
        try {
          site = spawnFixture("site")
          await waitLine(site, "FIXTURE_READY")
          if (exited(site)) throw new Error("parked_settled_receiver_replacement_exited")
          siteReady = true
        } catch (error) {
          console.error("PARKED_SETTLED_RECEIVER_REPLACEMENT_FAILED")
          throw error
        }
      })
      await cleanup("resume", async () => {
        parkedApplyQueueHandoff = await restoreParkedSyntheticApplyQueue(queue, {
          wasPaused: applyWasPaused, pauseCompleted, workerEnded, rolesClosed, scopeCleared,
          receiverReady: receiverCleanup && (!receiverArming || siteReady),
        }, Date.now() + 10_000)
      })
      if (cleanupFailure) {
        const message = "parked_settled_cleanup_failed " + cleanupFailure
        if (!failure) failure = new Error(message)
        else console.error(message)
      }
    }
    if (failure) throw failure
    parkedScenarioCompleted = true
  }

  async function runNativeMultipartAttachmentScenario() {
    multipartScenarioStarted = true
    if (parkedApplyQueueHandoff === "cleanup_unconfirmed" || parkedApplyQueueHandoff === "initially_paused") {
      throw new Error(`reviewed_multipart_apply_queue_${parkedApplyQueueHandoff}`)
    }
    const queue = applyQueue
    if (!queue) throw new Error("reviewed_multipart_apply_queue_unavailable")
    if (!reviewedBrowserContained) await witnessBrowserContainment()
    const receiver = site, receiverCommands = receiver?.stdin
    if (!receiver || !receiverCommands || !siteReady || exited(receiver)) throw new Error("reviewed_multipart_receiver_unavailable")
    await stopFixture(worker)
    const queueState = await syntheticApplyQueueState(queue, false, Date.now() + 10_000)
    if (queueState !== "idle") throw new Error(`reviewed_multipart_apply_queue_${queueState}`)
    const originalWorker = spawnFixture("reviewed-multipart-original-worker")
    worker = originalWorker
    await waitLine(originalWorker, "WORKER_READY", 90_000)
    const { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId, artifactHash, fillerTaskId, fillerAttemptCount } =
      await witnessReviewedFill("multipart")
    await waitLine(originalWorker, "REVIEWED_MULTIPART_ORIGINAL_PLAN_HELD")
    const fillScope = { id: fillTurnId, userId, sessionId }
    let submitWorker: Child | undefined
    let nativeBound = false
    let activeRecoveryCut = false
    let expectedRootTaskId: string | null = null
    let verifyNoRecoveryEffects: (() => Promise<void>) | undefined
    let holdTimeoutDiagnostics: Promise<[MultipartWakeDiagnostic, MultipartWakeDiagnostic]> | undefined
    try {
      const pendingFill = await testDb.agentTurn.findFirstOrThrow({ where: fillScope,
        select: { status: true, executionMode: true, rootTaskId: true, leaseVersion: true } })
      expect(pendingFill).toMatchObject({ status: "waiting_for_approval", executionMode: "canonical_task_graph" })
      const { rootTaskId } = pendingFill
      if (!rootTaskId) throw new Error("reviewed_multipart_fill_root_missing")
      expectedRootTaskId = rootTaskId
      await pollReviewed("reviewed_multipart_filler_completion_missing", () => testDb.subAgentTask.findFirst({
        where: { id: fillerTaskId, sessionId, turnId: fillTurnId, rootTaskId, attemptCount: fillerAttemptCount,
          role: "application_filler", taskType: "application_fill_for_review", status: "completed", completedAt: { not: null },
          leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null },
        select: { id: true },
      }), 30_000)
      await assertNoReviewedSubmit(sessionId, applicationTaskId)
      expect(await testDb.submissionAttempt.count({ where: { receiptId: approvalId, userId, jobId } })).toBe(0)
      expect(await requestFixtureStats()).toMatchObject({ reviewedReceiverRequestCount: 0, reviewedReceiverAcceptedCount: 0, reviewedReceiverReceiptCount: 0 })

      const wakeScope = { userId, sessionId, jobId, applicationTaskId, fillTurnId, rootTaskId, approvalId, priorLeaseVersion: pendingFill.leaseVersion }
      const beforeApproval = await captureMultipartOriginalWakeLane(wakeScope)
      console.info("REVIEWED_MULTIPART_APPROVAL_LANE " + JSON.stringify(beforeApproval))
      expect(beforeApproval).toMatchObject({ rootStatus: "running", rootResult: "empty", dependencyWait: "missing" })
      const originalLease = await readOriginalMultipartLease(wakeScope)
      if (!originalLease) throw new Error("reviewed_multipart_original_active_scope_unproven")
      const shutdown = await stopReviewedPreIntentFixture(originalWorker)
      if (shutdown || !originalWorker.lines.includes("REVIEWED_MULTIPART_ORIGINAL_PLAN_STOPPED")) {
        throw new Error("reviewed_multipart_original_shutdown_" + (shutdown ?? "plan_stop_unconfirmed"))
      }
      console.info("REVIEWED_MULTIPART_ORIGINAL_WORKER_JOINED")
      const replacementQueue = await syntheticApplyQueueState(queue, false, Date.now() + 10_000)
      if (replacementQueue !== "idle") throw new Error("reviewed_multipart_replacement_apply_queue_" + replacementQueue)

      const resumedWorker = submitWorker = spawnFixture("reviewed-submit-step-origin-worker")
      worker = resumedWorker
      const submitWorkerCommands = resumedWorker.stdin
      if (!submitWorkerCommands) throw new Error("reviewed_multipart_worker_command_unavailable")
      await Promise.all([
        waitLine(resumedWorker, "WORKER_READY", 90_000),
        pollReviewed("reviewed_multipart_original_lease_expiry_unconfirmed", async () => {
          const lease = await readOriginalMultipartLease(wakeScope)
          if (lease?.ownerId !== originalLease.ownerId) throw new Error("reviewed_multipart_original_lease_changed")
          return lease.expired ? true : null
        }),
      ])
      console.info("REVIEWED_MULTIPART_ORIGINAL_LEASE_EXPIRED")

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
      await waitLine(resumedWorker, "REVIEWED_MULTIPART_FINAL_ARMED")
      expect(resumedWorker.lines.includes("REVIEWED_MULTIPART_RUNTIME_OBSERVATION_ARMED")).toBe(true)
      const approvalResponse = await approve()
      expect(approvalResponse.status).toBe(200)
      const atApprovalAck = captureMultipartWakeDiagnostic(wakeScope, approvalResponse, resumedWorker)
      const dispatches = await testDb.agentOutbox.findMany({ where: { topic: "application.submit.dispatch", aggregateId: sessionId } })
      expect(dispatches).toHaveLength(1)
      const dispatch = dispatches[0]!, workerTaskId = jsonString(dispatch.payload, "workerTaskId"), constraintHash = jsonString(dispatch.payload, "constraintHash")
      if (!workerTaskId || !constraintHash) throw new Error("reviewed_multipart_submit_dispatch_scope_invalid")
      expect(dispatch.payload).toMatchObject({ userId, sessionId, jobId, applicationTaskId, fillTurnId, receiptId: approvalId })

      // Let the real wake consumer run only after both Web approval transactions commit.
      submitWorkerCommands.write("start-reviewed-wakeups\n")
      await waitLine(resumedWorker, "REVIEWED_WAKEUP_CONSUMER_READY")
      await waitLine(resumedWorker, "REVIEWED_MULTIPART_FINAL_HELD").catch((error: unknown) => {
        if (error instanceof Error && error.message.startsWith("Fixture line REVIEWED_MULTIPART_FINAL_HELD missing;")) {
          holdTimeoutDiagnostics = Promise.all([atApprovalAck, captureMultipartWakeDiagnostic(wakeScope, undefined, resumedWorker)])
        }
        throw error
      })
      const activeFill = await testDb.agentTurn.findFirstOrThrow({ where: fillScope,
        select: { status: true, executionMode: true, rootTaskId: true, leaseVersion: true, leaseOwnerId: true,
          leaseStartedAt: true, leaseExpiresAt: true, revision: true, input: true } })
      expect(activeFill).toMatchObject({ status: "in_progress", executionMode: "canonical_task_graph", rootTaskId, leaseOwnerId: expect.any(String) })
      expect(activeFill.leaseVersion).toBeGreaterThan(pendingFill.leaseVersion)
      expect(Boolean(activeFill.leaseExpiresAt && activeFill.leaseExpiresAt > new Date())).toBe(true)
      expect(activeFill.leaseOwnerId !== originalLease.ownerId).toBe(true)
      const heldRoots = await testDb.subAgentTask.findMany({ where: { id: rootTaskId, rootTaskId, sessionId, turnId: fillTurnId,
        parentTaskId: null, role: "orchestrator", taskType: "root", attemptCount: 1, status: "running",
        leaseOwner: activeFill.leaseOwnerId, leaseExpiresAt: { gt: new Date() } },
        take: 2, select: { attemptCount: true, leaseOwner: true, leaseExpiresAt: true } })
      const heldRoot = heldRoots[0]
      expect(heldRoots.length === 1 && heldRoot !== undefined && heldRoot.attemptCount === 1 && heldRoot.leaseOwner === activeFill.leaseOwnerId
        && heldRoot.leaseExpiresAt instanceof Date).toBe(true)
      expect(await captureMultipartWakeDiagnostic(wakeScope, undefined, resumedWorker)).toMatchObject({
        wake: { recorded: true, outbox: "published", errorCode: "none" },
        requeuedByApproval: true, dispatch: "published",
        root: { modelStartedAfterWake: true },
      })
      receiverCommands.write("arm-reviewed-multipart-receiver\n")
      await waitLine(receiver, "REVIEWED_MULTIPART_RECEIVER_ARMED")
      submitWorkerCommands.write("start-reviewed-multipart-apply\n")

      const capture = await waitLine(resumedWorker, "REVIEWED_MULTIPART_CAPTURE", 60_000).catch(async error => {
        const diagnostic = await captureActiveMultipartApplyDiagnostic({ queue, worker: resumedWorker, receiver,
          scope: wakeScope, workerTaskId, approvalId })
        try { console.error("reviewed_multipart_active_capture_diagnostic " + JSON.stringify(diagnostic)) } catch {}
        throw error
      })
      nativeBound = capture === "REVIEWED_MULTIPART_CAPTURE bound"
      if (nativeBound) {
        await Promise.all([waitLine(receiver, "REVIEWED_MULTIPART_RECEIVER_ACCEPTED"),
          waitLine(resumedWorker, "REVIEWED_MULTIPART_START_ACKNOWLEDGED"), waitLine(resumedWorker, "REVIEWED_MULTIPART_RECEIPT_OBSERVING")])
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
        await waitLine(resumedWorker, "REVIEWED_MULTIPART_RECEIPT_VERIFIED")
      } else {
        expect(["attachment_unavailable", "attachment_mismatch", "headers_unavailable", "length_mismatch", "first_name_mismatch"]
          .map(status => `REVIEWED_MULTIPART_CAPTURE ${status}`)).toContain(capture)
      }

      const submittedTerminalProof = await waitForSubmissionTerminalProof({ taskId: applicationTaskId, userId, jobId, sessionId, fillTurnId, workerTaskId, approvalId, constraintHash })
      const [attempt, terminalTask, approvedReceipt, generationRows, startRows, settlementRows] = await Promise.all([
        testDb.submissionAttempt.findUniqueOrThrow({ where: { receiptId: approvalId } }),
        testDb.applicationTask.findUniqueOrThrow({ where: { id: applicationTaskId } }),
        testDb.agentApproval.findUniqueOrThrow({ where: { id: approvalId }, select: { status: true, consumedAt: true, resourceHash: true } }),
        testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId,
          type: "reviewed_fill_submit_generation_captured", actor: "worker" }, take: 2,
          select: { id: true, actor: true, body: true, data: true } }),
        testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId,
          type: "submission_execution_started", actor: "worker" }, take: 2,
          select: { id: true, actor: true, body: true, data: true } }),
        testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId,
          type: "submission_execution_settled", actor: "worker" }, take: 2,
          select: { id: true, actor: true, body: true, data: true } }),
      ])
      const { resourceHash, ...decision } = approvedReceipt
      if (resourceHash?.length !== 64 || !/^[a-f0-9]{64}$/.test(resourceHash) || artifactHash !== `sha256:${resourceHash}`) {
        throw new Error("reviewed_multipart_submit_artifact_binding_invalid")
      }
      const generationEvent = generationRows.length === 1 ? generationRows[0] : undefined
      const startEvent = startRows.length === 1 ? startRows[0] : undefined
      const generation = jsonRecord(generationEvent?.data), start = jsonRecord(startEvent?.data)
      const currentMaterialSource = jsonRecord(jsonRecord(activeFill.input)?.reviewedApplicationMaterialSource)
      const generationKeys = ["schemaVersion", "sourceTurnId", "rootTaskId", "turnOwnerId", "turnLeaseVersion", "turnLeaseStartedAt",
        "turnLeaseExpiresAt", "turnRevision", "rootAttemptCount", "rootLeaseOwnerId", "rootLeaseExpiresAt", "fillerTaskId",
        "fillerAttemptCount", "userId", "sessionId", "turnId", "fillTurnId", "applicationTaskId", "jobId", "workerTaskId",
        "approvalId", "constraintHash", "reservationId", "artifactHash", "consumedAt", "executionId", "startEventId"]
        .sort().join("\0")
      const startKeys = ["executionId", "workerTaskId", "applicationTaskId", "userId", "jobId", "sessionId", "fillTurnId",
        "approvalId", "constraintHash"].sort().join("\0")
      const generationExpiry = typeof generation?.turnLeaseExpiresAt === "string" ? Date.parse(generation.turnLeaseExpiresAt) : NaN
      const heldTurnExpiry = activeFill.leaseExpiresAt?.getTime() ?? NaN
      const heldRootExpiry = heldRoot?.leaseExpiresAt?.getTime() ?? NaN
      const approvalConsumedAt = approvedReceipt.consumedAt instanceof Date ? approvedReceipt.consumedAt.toISOString() : null
      const activeSubmitGenerationExact = generation !== null && start !== null && generationEvent !== undefined && startEvent !== undefined
        && generationEvent.actor === "worker"
        && generationEvent.body === "Active reviewed Fill submit generation captured"
        && Object.keys(generation).sort().join("\0") === generationKeys
        && generation.schemaVersion === "agent-harness.v2.active-reviewed-fill-submit-generation.v1"
        && generation.userId === userId && generation.sessionId === sessionId && generation.turnId === fillTurnId
        && generation.fillTurnId === fillTurnId && generation.applicationTaskId === applicationTaskId && generation.jobId === jobId
        && generation.workerTaskId === workerTaskId && generation.approvalId === approvalId && generation.constraintHash === constraintHash
        && generation.sourceTurnId === currentMaterialSource?.sourceTurnId && typeof currentMaterialSource?.sourceTurnId === "string"
        && generation.rootTaskId === rootTaskId && generation.rootAttemptCount === heldRoot?.attemptCount
        && generation.rootLeaseOwnerId === activeFill.leaseOwnerId && generation.turnOwnerId === activeFill.leaseOwnerId
        && generation.turnLeaseVersion === activeFill.leaseVersion
        && generation.turnLeaseStartedAt === activeFill.leaseStartedAt?.toISOString()
        && typeof generation.turnRevision === "number" && Number.isSafeInteger(generation.turnRevision)
        && generation.turnRevision >= activeFill.revision
        && generationExpiry >= heldTurnExpiry && generationExpiry >= heldRootExpiry
        && generation.rootLeaseExpiresAt === generation.turnLeaseExpiresAt
        && generation.fillerTaskId === fillerTaskId && generation.fillerAttemptCount === fillerAttemptCount
        && generation.reservationId === attempt.id && generation.artifactHash === resourceHash && generation.consumedAt === approvalConsumedAt
        && startEvent?.actor === "worker" && startEvent.body === "Submit execution started"
        && Object.keys(start).sort().join("\0") === startKeys
        && start.executionId === generation.executionId && start.workerTaskId === workerTaskId
        && start.applicationTaskId === applicationTaskId && start.userId === userId && start.jobId === jobId
        && start.sessionId === sessionId && start.fillTurnId === fillTurnId && start.approvalId === approvalId
        && start.constraintHash === constraintHash && generation.startEventId === startEvent.id
        && startEvent.id === `evt_${String(generation.executionId)}`
        && generationEvent.id === `evt_reviewed_submit_generation_${String(generation.executionId)}`
      if (nativeBound) {
        expect(activeSubmitGenerationExact).toBe(true)
        expect(generation !== null && generation.turnOwnerId !== originalLease.ownerId
          && Number(generation.turnLeaseVersion) > pendingFill.leaseVersion).toBe(true)
      }
      expect(attempt).toMatchObject({ userId, jobId, receiptId: approvalId, constraintHash, artifactHash: resourceHash })
      expect(decision).toEqual({ status: "consumed", consumedAt: expect.any(Date) })
      if (nativeBound) {
        expect(attempt).toMatchObject({ state: "submitted", responseRef: `application:${applicationTaskId}`, errorCode: null })
        expect(terminalTask).toMatchObject({ status: "submitted", checkpoint: "submission_verified", workerTaskId, fillTurnId })
        if (submittedTerminalProof.length !== 1 || jsonRecord(submittedTerminalProof[0]?.data)?.terminalState !== "completed") {
          throw new Error("reviewed_multipart_submit_terminal_not_completed")
        }
        const settled = settlementRows[0]
        if (settlementRows.length !== 1 || !settled || settled.actor !== "worker" || settled.body !== "Submit execution settled"
          || !isDeepStrictEqual(settled.data, startEvent?.data)) throw new Error("reviewed_multipart_submit_settlement_unproven")
        const starts = await testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId,
          type: "submission_execution_started", actor: "worker" }, select: { data: true } })
        expect(starts).toEqual([{ data: expect.objectContaining({ applicationTaskId, userId, jobId, sessionId,
          fillTurnId, workerTaskId, approvalId, constraintHash }) }])

        // The submitted receipt is durable while the original Root is still held by this exact live lease.
        const [cutTurn, cutRoot, priorDispatches, historyBefore, finalCountBefore, terminalCountBefore, sessionAtCut] = await Promise.all([
          testDb.agentTurn.findFirstOrThrow({ where: fillScope, select: { status: true, rootTaskId: true, leaseOwnerId: true,
            leaseVersion: true, leaseStartedAt: true, leaseExpiresAt: true, revision: true } }),
          testDb.subAgentTask.findFirstOrThrow({ where: { id: rootTaskId, rootTaskId, sessionId, turnId: fillTurnId,
            parentTaskId: null }, select: { status: true, attemptCount: true, leaseOwner: true, leaseExpiresAt: true } }),
          testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: "agent.turn.dispatch",
            idempotencyKey: `turn-dispatch:${fillTurnId}` }, take: 2 }),
          readReviewedFillHistory({ sessionId, turnId: fillTurnId }),
          testDb.agentItem.count({ where: { sessionId, turnId: fillTurnId, type: "agent_message", phase: "final_answer" } }),
          testDb.agentEvent.count({ where: { sessionId, turnId: fillTurnId, type: "turn.completed" } }),
          testDb.agentSession.findFirstOrThrow({ where: { id: sessionId, userId }, select: { status: true } }),
        ])
        const priorDispatch = priorDispatches[0]
        if (cutTurn.status !== "in_progress" || cutTurn.rootTaskId !== rootTaskId || sessionAtCut.status !== "running" || !cutTurn.leaseOwnerId
          || cutTurn.leaseOwnerId !== activeFill.leaseOwnerId || cutTurn.leaseVersion !== activeFill.leaseVersion
          || !cutTurn.leaseStartedAt || !cutTurn.leaseExpiresAt || cutTurn.leaseExpiresAt <= new Date()
          || cutRoot.status !== "running" || cutRoot.attemptCount !== heldRoot?.attemptCount
          || cutRoot.leaseOwner !== cutTurn.leaseOwnerId || !cutRoot.leaseExpiresAt || cutRoot.leaseExpiresAt <= new Date()
          || finalCountBefore !== 0 || terminalCountBefore !== 0
          || priorDispatches.length !== 1 || !priorDispatch || !priorDispatch.publishedAt || priorDispatch.lastError !== null
          || !isDeepStrictEqual(priorDispatch.payload, { sessionId, turnId: fillTurnId, ownerId: cutTurn.leaseOwnerId })) {
          throw new Error("reviewed_multipart_active_cut_scope_unproven")
        }
        const effectCounts = async () => {
          const [models, tools, toolItems, tasks, applications, approvals, attempts] = await Promise.all([
            testDb.agentEvent.count({ where: { sessionId, turnId: fillTurnId, type: "model.started" } }),
            testDb.agentEvent.count({ where: { sessionId, turnId: fillTurnId, type: "tool_call.started" } }),
            testDb.agentItem.count({ where: { sessionId, turnId: fillTurnId, type: { in: ["tool_call", "tool_result"] } } }),
            testDb.subAgentTask.count({ where: { sessionId, turnId: fillTurnId } }),
            testDb.applicationTask.count({ where: { userId, sessionId } }),
            testDb.agentApproval.count({ where: { userId, sessionId, turnId: fillTurnId, type: "submit_application" } }),
            testDb.submissionAttempt.count({ where: { OR: [{ receiptId: approvalId }, { userId, jobId }] } }),
          ])
          return { models, tools, toolItems, tasks, applications, approvals, attempts }
        }
        const beforeEffects = await effectCounts()
        if (beforeEffects.approvals !== 1 || beforeEffects.attempts !== 1) throw new Error("reviewed_multipart_cut_counts_invalid")
        const [liveTurn, liveRoot, streamingSteps, liveFinals, liveTerminals] = await Promise.all([
          testDb.agentTurn.findFirst({ where: { ...fillScope, rootTaskId, status: "in_progress", leaseOwnerId: cutTurn.leaseOwnerId,
            leaseVersion: cutTurn.leaseVersion, revision: cutTurn.revision, leaseExpiresAt: { gt: new Date() } }, select: { id: true } }),
          testDb.subAgentTask.findFirst({ where: { id: rootTaskId, rootTaskId, sessionId, turnId: fillTurnId, parentTaskId: null,
            status: "running", attemptCount: cutRoot.attemptCount, leaseOwner: cutTurn.leaseOwnerId,
            leaseExpiresAt: { gt: new Date() } }, select: { id: true } }),
          testDb.agentStep.findMany({ where: { sessionId, turnId: fillTurnId, taskId: rootTaskId, status: "streaming" },
            take: 2, select: { id: true, completedAt: true, ordinal: true, attempt: true, inputThroughSequence: true,
              inputTokens: true, outputTokens: true, estimatedCostUsd: true } }),
          testDb.agentItem.count({ where: { sessionId, turnId: fillTurnId, type: "agent_message", phase: "final_answer" } }),
          testDb.agentEvent.count({ where: { sessionId, turnId: fillTurnId, type: "turn.completed" } }),
        ])
        if (!liveTurn || !liveRoot || exited(resumedWorker)) throw new Error("reviewed_multipart_active_owner_no_longer_live")
        const streamingStep = streamingSteps[0]
        if (streamingSteps.length !== 1 || !streamingStep || streamingStep.completedAt !== null || liveFinals !== 0 || liveTerminals !== 0) {
          throw new Error("reviewed_multipart_active_streaming_step_unproven")
        }
        const modelStartKey = `turn:${fillTurnId}:event:model-started:${streamingStep.id}`
        const modelStarts = await testDb.agentEvent.findMany({ where: { sessionId, turnId: fillTurnId,
          type: "model.started", OR: [{ correlationId: streamingStep.id }, { idempotencyKey: modelStartKey }] }, take: 2,
          select: { id: true, sequence: true, actor: true, taskId: true, itemId: true, correlationId: true, idempotencyKey: true, payload: true } })
        const modelStart = modelStarts[0]
        if (modelStarts.length !== 1 || !modelStart || modelStart.actor !== "orchestrator" || modelStart.taskId !== rootTaskId || modelStart.itemId !== null
          || modelStart.correlationId !== streamingStep.id || modelStart.idempotencyKey !== modelStartKey
          || jsonRecord(modelStart.payload)?.taskId !== rootTaskId) throw new Error("reviewed_multipart_active_model_start_unproven")
        const stepStartKey = `turn:${fillTurnId}:event:step-started:${streamingStep.id}`
        const stepStarts = await testDb.agentEvent.findMany({ where: { sessionId, turnId: fillTurnId, idempotencyKey: stepStartKey }, take: 2,
          select: { id: true, sequence: true } })
        const stepStart = stepStarts[0]
        const modelWindow = stepStarts.length === 1 && stepStart ? await testDb.agentEvent.findMany({ where: { sessionId, turnId: fillTurnId,
          sequence: { gte: stepStart.sequence } }, orderBy: { sequence: "asc" }, take: 5,
          select: { id: true, type: true, correlationId: true, taskId: true } }) : []
        const modelWindowKinds = modelWindow.map(event => event.id === stepStart?.id ? "step_started"
          : event.id === modelStart.id ? "model_started"
            : event.type === "cognitive.agenda" && event.correlationId === streamingStep.id ? "agenda"
              : event.type.startsWith("item.") ? "item_event"
                : event.type.startsWith("tool_call.") ? "tool_event"
                  : event.type === "approval.resolved" ? "approval_resolved"
                    : event.type === "approval.consumed" ? "approval_consumed"
                      : event.type === "external_action.reserved" ? "external_action_reserved"
                        : event.type.startsWith("model.") ? "other_model_event" : "other_event")
        const modelWindowTaskScopes = modelWindow.map(event => event.taskId === rootTaskId ? "root"
          : event.taskId === applicationTaskId ? "application" : event.taskId == null ? "none" : "other")
        console.info("REVIEWED_MULTIPART_MODEL_EVENT_WINDOW " + JSON.stringify({
          stepStartCount: stepStarts.length === 1 ? "one" : stepStarts.length === 0 ? "zero" : "multiple",
          firstIsStepStarted: modelWindow[0]?.id === stepStart?.id,
          count: modelWindow.length < 4 ? String(modelWindow.length) : "four_or_more",
          orderedKinds: modelWindowKinds,
          taskScopes: modelWindowTaskScopes,
        }))
        const originScope = { userId, sessionId, turnId: fillTurnId, rootTaskId, stepId: streamingStep.id }
        const expectedOrigin: ActiveStepOriginExpected = { ...originScope, ownerId: cutTurn.leaseOwnerId,
          leaseVersion: cutTurn.leaseVersion, leaseStartedAt: cutTurn.leaseStartedAt, turnRevision: cutTurn.revision,
          turnLeaseExpiresAt: cutTurn.leaseExpiresAt, rootAttemptCount: cutRoot.attemptCount, rootLeaseExpiresAt: cutRoot.leaseExpiresAt,
          stepOrdinal: streamingStep.ordinal, stepAttempt: streamingStep.attempt, inputThroughSequence: streamingStep.inputThroughSequence }
        const originalStepOrigin = await readActiveStepOrigin(originScope)
        if (!originalStepOrigin || !matchesActiveStepOrigin(originalStepOrigin, expectedOrigin)) throw new Error("reviewed_multipart_active_step_origin_unproven")
        activeRecoveryCut = true
        if (exited(resumedWorker) || !resumedWorker.kill("SIGKILL") || !await waitExit(resumedWorker, 10_000)
          || resumedWorker.signalCode !== "SIGKILL") throw new Error("reviewed_multipart_active_cut_unconfirmed")
        // Recheck after join so a natural gate release between the read and SIGKILL cannot satisfy this witness.
        const [cutStep, closedEvents, cutFinals, cutTerminals, retainedStepOrigin] = await Promise.all([
          testDb.agentStep.findFirst({ where: { id: streamingStep.id, sessionId, turnId: fillTurnId, taskId: rootTaskId,
            status: "streaming", completedAt: null }, select: { id: true, completedAt: true, ordinal: true, attempt: true, inputThroughSequence: true,
              inputTokens: true, outputTokens: true, estimatedCostUsd: true } }),
          testDb.agentEvent.count({ where: { sessionId, turnId: fillTurnId, type: { in: ["model.completed", "model.failed", "model.usage", "step.completed"] },
            OR: [{ correlationId: streamingStep.id }, { idempotencyKey: { in: [
              `turn:${fillTurnId}:event:model-completed:${streamingStep.id}`, `turn:${fillTurnId}:event:model-failed:${streamingStep.id}`,
              `turn:${fillTurnId}:event:model-usage:${streamingStep.id}`,
              `turn:${fillTurnId}:event:step-completed:${streamingStep.id}`,
            ] } }] } }),
          testDb.agentItem.count({ where: { sessionId, turnId: fillTurnId, type: "agent_message", phase: "final_answer" } }),
          testDb.agentEvent.count({ where: { sessionId, turnId: fillTurnId, type: "turn.completed" } }),
          readActiveStepOrigin(originScope),
        ])
        if (!cutStep || cutStep.id !== streamingStep.id || cutStep.ordinal !== streamingStep.ordinal
          || cutStep.attempt !== streamingStep.attempt || cutStep.inputThroughSequence !== streamingStep.inputThroughSequence
          || cutStep.inputTokens !== streamingStep.inputTokens || cutStep.outputTokens !== streamingStep.outputTokens
          || cutStep.estimatedCostUsd.toString() !== streamingStep.estimatedCostUsd.toString()
          || !matchesActiveStepOrigin(retainedStepOrigin, expectedOrigin)
          || !isDeepStrictEqual(retainedStepOrigin, originalStepOrigin) || closedEvents !== 0 || cutFinals !== 0 || cutTerminals !== 0) {
          throw new Error("reviewed_multipart_active_cut_step_changed")
        }
        process.stdout.write("REVIEWED_MULTIPART_STREAMING_CUT_CONFIRMED\n")
        worker = undefined
        const recoveryWorker = worker = spawnFixture("reviewed-active-recovery-worker")
        activeRecoveryWorker = recoveryWorker
        await waitLine(recoveryWorker, "FIXTURE_READY", 90_000)
        const fixtureKey = await fixtureAccountingPublicKey(recoveryWorker)
        // The Worker observed a pool connection; it is not the later transaction client.
        console.info("REVIEWED_ACTIVE_ACCOUNTING_FIXTURE_ROLE " + JSON.stringify(fixtureKey.role))
        // The real lease may have nearly a full 60 seconds remaining at the cut.
        let recoveredTurn
        try {
          recoveredTurn = await pollReviewed("reviewed_multipart_active_recovery_timeout", async () => {
            const turn = await testDb.agentTurn.findFirst({ where: fillScope })
            return turn && ["completed", "failed", "interrupted", "cancelled"].includes(turn.status) ? turn : null
          }, 90_000)
        } catch (error) {
          const diagnostic = await captureActiveRecoveryTimeout({
            scope: { userId, sessionId, turnId: fillTurnId, rootTaskId, stepId: streamingStep.id, priorLeaseVersion: cutTurn.leaseVersion,
              applicationTaskId, jobId, workerTaskId, approvalId, executionId: String(generation?.executionId) },
            expectedReclaimKey: `active-reviewed-fill-reclaim:v1:${fillTurnId}:${cutTurn.leaseVersion}:${String(generation?.executionId)}`,
            worker: recoveryWorker,
          })
          try { console.error("reviewed_multipart_active_recovery_diagnostic " + JSON.stringify(diagnostic)) } catch {}
          throw error
        }
        if (recoveredTurn.status !== "interrupted" || recoveredTurn.rootTaskId !== rootTaskId
          || recoveredTurn.leaseOwnerId !== null || recoveredTurn.leaseStartedAt !== null || recoveredTurn.leaseExpiresAt !== null
          || recoveredTurn.error !== ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING || recoveredTurn.finalResponse !== null
          || !recoveredTurn.completedAt) throw new Error("reviewed_multipart_recovered_turn_invalid")
        const [reclaims, links, dispatchAfter, roots, finals, terminalEvents, interruptedSteps, stepEvents, lateModelEvents, userInterrupts, pendingRows] = await Promise.all([
          testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: "agent.reviewed-fill.active-reclaim.v1" }, take: 2 }),
          testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: "agent.reviewed-fill.active-dispatch-link.v1" }, take: 2 }),
          testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: "agent.turn.dispatch",
            idempotencyKey: `turn-dispatch:${fillTurnId}` }, take: 2 }),
          testDb.subAgentTask.findMany({ where: { sessionId, turnId: fillTurnId, parentTaskId: null, role: "orchestrator", taskType: "root" }, take: 2 }),
          testDb.agentItem.findMany({ where: { sessionId, turnId: fillTurnId, type: "agent_message", phase: "final_answer" }, take: 2 }),
          testDb.agentEvent.findMany({ where: { sessionId, turnId: fillTurnId,
            type: { in: ["turn.completed", "turn.failed", "turn.interrupted"] } }, take: 2 }),
          testDb.agentStep.findMany({ where: { id: streamingStep.id, sessionId, turnId: fillTurnId, taskId: rootTaskId }, take: 2,
            select: { id: true, ordinal: true, attempt: true, inputThroughSequence: true, status: true, errorCode: true,
              inputTokens: true, outputTokens: true, estimatedCostUsd: true, completedAt: true } }),
          testDb.agentEvent.findMany({ where: { sessionId, turnId: fillTurnId, type: "step.completed", OR: [
            { correlationId: streamingStep.id }, { idempotencyKey: `turn:${fillTurnId}:event:step-interrupted:${streamingStep.id}` },
          ] }, take: 2 }),
          testDb.agentEvent.count({ where: { sessionId, turnId: fillTurnId, type: { in: ["model.completed", "model.failed", "model.usage"] },
            OR: [{ correlationId: streamingStep.id }, { idempotencyKey: { in: [
              `turn:${fillTurnId}:event:model-completed:${streamingStep.id}`, `turn:${fillTurnId}:event:model-failed:${streamingStep.id}`,
              `turn:${fillTurnId}:event:model-usage:${streamingStep.id}`,
            ] } }] } }),
          testDb.agentEvent.count({ where: { sessionId, turnId: fillTurnId, type: "turn.interrupt.requested" } }),
          testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: ACTIVE_PENDING_ACCOUNTING_TOPIC }, take: 2 }),
        ])
        const observedClock = await testDb.$queryRaw<Array<{ observedAt: Date }>>`SELECT clock_timestamp() AS "observedAt"`
        const reclaimRow = reclaims[0], linkRow = links[0], dispatchAfterRow = dispatchAfter[0]
        const reclaim = jsonRecord(reclaimRow?.payload), link = jsonRecord(linkRow?.payload)
        const reclaimedAt = typeof reclaim?.reclaimedAt === "string" ? Date.parse(reclaim.reclaimedAt) : NaN
        const effectiveExpiry = typeof reclaim?.effectiveLeaseExpiresAt === "string" ? Date.parse(reclaim.effectiveLeaseExpiresAt) : NaN
        const effectiveRootExpiry = typeof reclaim?.effectiveRootLeaseExpiresAt === "string" ? Date.parse(reclaim.effectiveRootLeaseExpiresAt) : NaN
        const dispatchGeneration = link?.dispatchGeneration
        const recoveredOwner = reclaimRow && `active-reviewed-fill-recovery:${reclaimRow.id}`
        const reclaimKey = `active-reviewed-fill-reclaim:v1:${fillTurnId}:${cutTurn.leaseVersion}:${String(generation?.executionId)}`
        const reclaimId = `agent-active-reviewed-fill-reclaim-${createHash("sha256").update(reclaimKey).digest("hex")}`
        const linkKey = `active-reviewed-fill-dispatch-link:v1:${reclaimId}`
        const linkExact = reclaims.length === 1 && links.length === 1 && dispatchAfter.length === 1 && reclaimRow && linkRow && dispatchAfterRow
          && reclaim && link && reclaim.schemaVersion === "agent-harness.v2.active-reviewed-fill-reclaim.v1"
          && reclaimRow.id === reclaimId && reclaimRow.idempotencyKey === reclaimKey && linkRow.id === `agent-${linkKey}`
          && reclaimRow.publishedAt === null && reclaimRow.attemptCount === 0 && reclaimRow.lastError === null
          && linkRow.idempotencyKey === linkKey && linkRow.publishedAt === null && linkRow.attemptCount === 0 && linkRow.lastError === null
          && reclaim.userId === userId && reclaim.sessionId === sessionId && reclaim.turnId === fillTurnId && reclaim.fillTurnId === fillTurnId
          && reclaim.rootTaskId === rootTaskId && reclaim.applicationTaskId === applicationTaskId && reclaim.jobId === jobId
          && reclaim.workerTaskId === workerTaskId && reclaim.approvalId === approvalId && reclaim.constraintHash === constraintHash
          && reclaim.generationEventId === generationEvent?.id && reclaim.executionId === generation?.executionId
          && reclaim.startEventId === startEvent?.id && reclaim.turnOwnerId === cutTurn.leaseOwnerId
          && reclaim.sourceTurnId === generation?.sourceTurnId && reclaim.reservationId === generation?.reservationId
          && reclaim.artifactHash === resourceHash && reclaim.consumedAt === approvalConsumedAt
          && reclaim.fillerTaskId === fillerTaskId && reclaim.fillerAttemptCount === fillerAttemptCount
          && reclaim.rootAttemptCount === cutRoot.attemptCount && reclaim.rootLeaseOwnerId === cutTurn.leaseOwnerId
          && reclaim.turnLeaseVersion === cutTurn.leaseVersion && reclaim.turnLeaseStartedAt === cutTurn.leaseStartedAt.toISOString()
          && reclaim.turnRevision === cutTurn.revision && reclaim.turnRevision === generation?.turnRevision
          && reclaim.queuedStatus === "queued" && reclaim.queuedLeaseOwnerId === null && reclaim.queuedLeaseStartedAt === null
          && reclaim.queuedLeaseExpiresAt === null && reclaim.queuedLeaseVersion === cutTurn.leaseVersion + 1
          && reclaim.queuedRevision === cutTurn.revision + 1 && effectiveExpiry >= cutTurn.leaseExpiresAt.getTime()
          && effectiveRootExpiry >= cutRoot.leaseExpiresAt.getTime() && effectiveRootExpiry === effectiveExpiry
          && reclaim.rootLeaseExpiresAt === reclaim.effectiveRootLeaseExpiresAt && reclaimedAt >= effectiveExpiry
          && reclaim.priorDispatchId === priorDispatch.id
          && reclaim.priorDispatchKey === priorDispatch.idempotencyKey && reclaim.priorDispatchOwnerId === cutTurn.leaseOwnerId
          && reclaim.priorDispatchAttemptCount === priorDispatch.attemptCount && reclaim.priorDispatchPublishedAt === priorDispatch.publishedAt.toISOString()
          && link.schemaVersion === "agent-harness.v2.active-reviewed-fill-dispatch-link.v1" && link.state === "armed"
          && link.reclaimOutboxId === reclaimRow.id && link.reclaimIdempotencyKey === reclaimRow.idempotencyKey
          && link.userId === userId && link.sessionId === sessionId && link.turnId === fillTurnId && link.rootTaskId === rootTaskId
          && link.turnOwnerId === cutTurn.leaseOwnerId && link.queuedStatus === "queued" && link.queuedLeaseOwnerId === null
          && link.queuedLeaseStartedAt === null && link.queuedLeaseExpiresAt === null && link.queuedRevision === reclaim.queuedRevision
          && link.priorDispatchId === reclaim.priorDispatchId && link.priorDispatchKey === reclaim.priorDispatchKey
          && link.priorDispatchOwnerId === reclaim.priorDispatchOwnerId && link.priorDispatchAttemptCount === reclaim.priorDispatchAttemptCount
          && link.priorDispatchPublishedAt === reclaim.priorDispatchPublishedAt
          && link.queuedLeaseVersion === reclaim.queuedLeaseVersion && link.dispatchId === priorDispatch.id
          && link.dispatchKey === priorDispatch.idempotencyKey && link.dispatchOwnerId === recoveredOwner
          && typeof dispatchGeneration === "number" && dispatchGeneration === priorDispatch.attemptCount + 1
          && dispatchAfterRow.id === priorDispatch.id && dispatchAfterRow.attemptCount === dispatchGeneration + 1
          && dispatchAfterRow.publishedAt instanceof Date && dispatchAfterRow.lastError === null
          && isDeepStrictEqual(dispatchAfterRow.payload, { sessionId, turnId: fillTurnId, ownerId: recoveredOwner })
          && recoveredTurn.leaseVersion === Number(reclaim.queuedLeaseVersion) + 1
        expect(Boolean(linkExact), "one exact reclaim, linked dispatch generation and terminal ACK").toBe(true)
        const priorDispatchGeneration = priorDispatch && Number.isSafeInteger(priorDispatch.attemptCount) && priorDispatch.attemptCount > 0
          ? priorDispatch.attemptCount - 1 : null
        if (linkExact && priorDispatchGeneration !== null && cutTurn.leaseOwnerId) {
          multipartTurnQueueIdentityForDiagnostic = {
            sessionId, turnId: fillTurnId, ownerId: cutTurn.leaseOwnerId, generation: priorDispatchGeneration,
          }
        }
        const root = roots[0], terminal = terminalEvents[0], interruptedStep = interruptedSteps[0], stepEvent = stepEvents[0]
        expect(roots.length === 1 && root?.id === rootTaskId && root.rootTaskId === rootTaskId && root.status === "interrupted"
          && root.attemptCount === cutRoot.attemptCount && root.leaseOwner === null && root.leaseExpiresAt === null
          && root.completedAt instanceof Date && root.interruptRequestedAt === null && root.failureReason === ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING
          && isDeepStrictEqual(root.result, { status: "interrupted", accountingStatus: "pending" }) && finals.length === 0
          && terminalEvents.length === 1 && stepEvents.length === 1 && typeof stepEvent?.id === "string"
          && recoveredTurn.terminalEventSequence !== null
          && matchesActiveInterruptedStepEvent(stepEvent, { sessionId, turnId: fillTurnId, rootTaskId, stepId: streamingStep.id,
            modelStartId: modelStart.id, modelStartSequence: modelStart.sequence, terminalSequence: recoveredTurn.terminalEventSequence })
          && matchesActiveInterruptedEvent(terminal, fillTurnId, rootTaskId, recoveredTurn.terminalEventSequence, stepEvent.id)
          && interruptedSteps.length === 1 && interruptedStep?.status === "interrupted"
          && interruptedStep.errorCode === ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING && interruptedStep.completedAt instanceof Date
          && interruptedStep.id === streamingStep.id && interruptedStep.ordinal === streamingStep.ordinal
          && interruptedStep.attempt === streamingStep.attempt && interruptedStep.inputThroughSequence === streamingStep.inputThroughSequence
          && interruptedStep.inputTokens === streamingStep.inputTokens && interruptedStep.outputTokens === streamingStep.outputTokens
          && interruptedStep.estimatedCostUsd.toString() === streamingStep.estimatedCostUsd.toString()
          && lateModelEvents === 0 && userInterrupts === 0,
        "original Root and Step interrupted with model accounting pending").toBe(true)
        if (typeof dispatchGeneration !== "number" || !Number.isSafeInteger(dispatchGeneration) || !reclaimRow || !dispatchAfterRow
          || observedClock.length !== 1 || !(observedClock[0]?.observedAt instanceof Date) || pendingRows.length !== 1) {
          throw new Error("reviewed_multipart_active_accounting_coordinates_unproven")
        }
        const origin = originalStepOrigin.origin
        const pendingCoordinates = { schemaVersion: ACTIVE_PENDING_ACCOUNTING_SCHEMA, userId, sessionId, turnId: fillTurnId, rootTaskId,
          sourceTurnId: generation?.sourceTurnId, applicationTaskId, jobId, workerTaskId, approvalId, constraintHash,
          reservationId: attempt.id, artifactHash: resourceHash, executionId: start?.executionId,
          submitOutboxId: dispatch.id, startEventId: startEvent?.id, settledEventId: settlementRows[0]?.id,
          terminalEventId: submittedTerminalProof[0]?.id, reclaimOutboxId: reclaimRow.id, reclaimIdempotencyKey: reclaimRow.idempotencyKey,
          dispatchId: dispatchAfterRow.id, dispatchKey: dispatchAfterRow.idempotencyKey, dispatchGeneration,
          claimOwnerId: recoveredOwner, claimLeaseVersion: recoveredTurn.leaseVersion,
          stepOriginOutboxId: originalStepOrigin.outboxId, stepOriginIdempotencyKey: originalStepOrigin.idempotencyKey,
          stepId: streamingStep.id, stepOrdinal: streamingStep.ordinal, stepAttempt: streamingStep.attempt,
          inputThroughSequence: streamingStep.inputThroughSequence.toString(), originTurnLeaseVersion: origin.turnLeaseVersion,
          originTurnLeaseStartedAt: origin.turnLeaseStartedAt, originTurnLeaseExpiresAt: origin.turnLeaseExpiresAt,
          originTurnRevision: origin.turnRevision, originRootAttemptCount: origin.rootAttemptCount,
          originRootLeaseOwnerId: origin.rootLeaseOwnerId, originRootLeaseExpiresAt: origin.rootLeaseExpiresAt,
          originRecordedAt: origin.recordedAt, accountingStatus: "pending", errorCode: ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING }
        if (!matchesActivePendingAccountingCoordinates(pendingRows[0], { sessionId, turnId: fillTurnId, generation: dispatchGeneration,
          payload: pendingCoordinates, reclaimedAt, observedAt: observedClock[0].observedAt.getTime() })) {
          throw new Error("reviewed_multipart_active_accounting_coordinates_unproven")
        }
        const signatureSelect = { id: true, topic: true, aggregateId: true, idempotencyKey: true, payload: true,
          publishedAt: true, attemptCount: true, lastError: true } as const
        const signatureRows = await testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: REVIEWED_FILL_ACCOUNTING_SIGNATURE_TOPIC },
          select: signatureSelect, take: 2 })
        const pending = pendingRows[0]!
        const pendingForVerification = { id: pending.id, topic: pending.topic, aggregateId: pending.aggregateId,
          idempotencyKey: pending.idempotencyKey, payload: pending.payload, publishedAt: pending.publishedAt,
          attemptCount: pending.attemptCount, lastError: pending.lastError }
        const signed = signatureRows.length === 1 ? verifyReviewedFillAccountingSignature(pendingForVerification, signatureRows[0],
          { [fixtureKey.keyId]: createPublicKey(fixtureKey.publicKey) }) : undefined
        if (!signed || signed.submissionAttemptId !== attempt.id) throw new Error("reviewed_multipart_active_signature_unproven")
        const savedKeyId = process.env.REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY_ID, savedKey = process.env.REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY
        try {
          if (process.env.DATABASE_URL !== databaseUrl) throw new Error("reviewed_accounting_session_database_scope_invalid")
          process.env.REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY_ID = fixtureKey.keyId
          process.env.REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY = fixtureKey.publicKey
          const { GET: readSession } = await import("@/app/api/agent/sessions/[id]/route")
          const path = `/api/agent/sessions/${sessionId}`
          const read = async (bearer: string) => readSession(apiRequest(path, bearer, "GET"), { params: Promise.resolve({ id: sessionId }) })
          const response = await read(token), body = await jsonResponse(response)
          const session = jsonRecord(body.session), tasks = session?.applicationTasks
          const matching = Array.isArray(tasks) ? tasks.map(jsonRecord).filter(row => row?.id === applicationTaskId) : []
          const publicTask = matching[0], evidence = jsonRecord(publicTask?.submissionEvidence)
          const serialized = JSON.stringify(body)
          if (response.status !== 200 || matching.length !== 1 || publicTask?.accountingStatus !== "pending"
            || evidence?.availability !== "available" || evidence.workerReport !== "submitted"
            || /"(?:settledProofHash|terminalEventDigest|recoveryChainDigest|signature|reservationId|claimOwnerId|idempotencyKey)"\s*:/.test(serialized)
            || serialized.includes(fixtureKey.publicKey)) throw new Error("reviewed_multipart_active_workbench_evidence_unproven")
          process.env.REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()
          const wrong = await read(token), wrongBody = await jsonResponse(wrong)
          const wrongTasks = jsonRecord(wrongBody.session)?.applicationTasks
          const wrongTask = Array.isArray(wrongTasks) ? wrongTasks.map(jsonRecord).find(row => row?.id === applicationTaskId) : null
          if (wrong.status !== 200 || !wrongTask || wrongTask.accountingStatus !== undefined) throw new Error("reviewed_multipart_active_wrong_key_accepted")
          const foreign = await read(await signedBearer(ids.foreignUser))
          if (foreign.status !== 404) throw new Error("reviewed_multipart_active_foreign_session_visible")
        } finally {
          if (savedKeyId === undefined) delete process.env.REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY_ID
          else process.env.REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY_ID = savedKeyId
          if (savedKey === undefined) delete process.env.REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY
          else process.env.REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY = savedKey
        }
        verifyNoRecoveryEffects = async () => {
          expect(await effectCounts()).toEqual(beforeEffects)
          const after = await readReviewedFillHistory({ sessionId, turnId: fillTurnId })
          expect(isDeepStrictEqual(after.fillers, historyBefore.fillers), "original filler is unchanged").toBe(true)
          const [currentApproval, currentAttempt, currentTask, currentJob, currentTerminalProof, currentPendingRows, currentSignatures, receiverAfter] = await Promise.all([
            testDb.agentApproval.findUniqueOrThrow({ where: { id: approvalId }, select: { status: true, consumedAt: true, resourceHash: true } }),
            testDb.submissionAttempt.findUniqueOrThrow({ where: { receiptId: approvalId } }),
            testDb.applicationTask.findUniqueOrThrow({ where: { id: applicationTaskId } }),
            testDb.job.findFirstOrThrow({ where: { id: jobId, userId }, select: { status: true, workflowState: true, appliedAt: true } }),
            testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId, type: "submission_terminal_observed", actor: "worker" },
              select: { id: true, taskId: true, type: true, actor: true, data: true } }),
            testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: ACTIVE_PENDING_ACCOUNTING_TOPIC }, take: 2 }),
            testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: REVIEWED_FILL_ACCOUNTING_SIGNATURE_TOPIC }, select: signatureSelect, take: 2 }),
            requestFixtureStats(),
          ])
          expect(isDeepStrictEqual(currentApproval, approvedReceipt) && isDeepStrictEqual(currentAttempt, attempt)
            && currentTask.status === "submitted" && currentTask.checkpoint === "submission_verified"
            && currentTask.userId === userId && currentTask.sessionId === sessionId && currentTask.jobId === jobId
            && currentTask.workerTaskId === workerTaskId && currentTask.fillTurnId === fillTurnId
            && currentJob.status === "applied" && currentJob.workflowState === "submitted" && currentJob.appliedAt instanceof Date
            && isDeepStrictEqual(currentTerminalProof, submittedTerminalProof)
            && currentPendingRows.length === 1 && isDeepStrictEqual(currentPendingRows, pendingRows)
            && currentSignatures.length === 1 && isDeepStrictEqual(currentSignatures, signatureRows)
            && accountingPublicKeys.get(recoveryWorker)?.count === 1
            && receiverAfter.reviewedReceiverRequestCount === 1 && receiverAfter.reviewedReceiverAcceptedCount === 1
            && receiverAfter.reviewedReceiverReceiptCount === 1 && receiverAfter.blocked.length === 0,
          "approval, submitted attempt, job, Worker receipts and receiver remain unchanged").toBe(true)
        }
        await verifyNoRecoveryEffects()
      } else {
        expect(attempt.state).not.toBe("submitted")
        expect(attempt.responseRef).toBeNull()
        expect(resumedWorker.lines).not.toContain("REVIEWED_MULTIPART_START_ACKNOWLEDGED")
        expect(resumedWorker.lines).not.toContain("REVIEWED_MULTIPART_RECEIPT_VERIFIED")
      }
      const { isReplayableSubmitState } = await import("@/lib/apply-queue-client")
      const replay = await approve()
      expect(replay.status).toBe(isReplayableSubmitState(terminalTask.status, terminalTask.checkpoint) ? 200 : 409)
      if (replay.status === 200) expect(await jsonResponse(replay)).toMatchObject({ queued: true, taskId: workerTaskId, duplicate: true })
      if (nativeBound) {
        expect(replay.status).toBe(200)
        if (!verifyNoRecoveryEffects) throw new Error("reviewed_multipart_recovery_effect_check_missing")
        await verifyNoRecoveryEffects()
      }
      expect(await testDb.agentOutbox.count({ where: { topic: "application.submit.dispatch", aggregateId: sessionId } })).toBe(1)
      const delivered = nativeBound ? 1 : 0
      expect(await requestFixtureStats()).toMatchObject({ reviewedSubmitCount: 0, blocked: [], reviewedReceiverRequestCount: delivered,
        reviewedReceiverAcceptedCount: delivered, reviewedReceiverReceiptCount: delivered })
    } finally {
      if (!activeRecoveryCut && submitWorker && !exited(submitWorker)) submitWorker.stdin?.write("release-reviewed-multipart-final\n")
      if (holdTimeoutDiagnostics) {
        try {
          const [approvalAck, holdTimeout] = await holdTimeoutDiagnostics
          console.error("reviewed_multipart_wake_diagnostic " + JSON.stringify({ approvalAck, holdTimeout }))
        } catch { /* The original fixture timeout owns the test outcome. */ }
      }
    }
    const reportTerminalDiagnostic = async () => {
      const diagnostic = await captureActiveMultipartTerminalDiagnostic({ userId, sessionId, turnId: fillTurnId,
        rootTaskId: expectedRootTaskId, jobId, applicationTaskId, approvalId,
        nativeBound, workerLines: submitWorker?.lines ?? [], receiverLines: receiver.lines })
      console.error("reviewed_multipart_terminal_diagnostic " + JSON.stringify(diagnostic))
    }
    let terminalTurn: Awaited<ReturnType<typeof reviewedTurnTerminal>>
    try { terminalTurn = await reviewedTurnTerminal(userId, sessionId, fillTurnId) }
    catch (error: unknown) {
      if (error instanceof Error && error.message === "reviewed_turn_terminal_timeout") await reportTerminalDiagnostic()
      throw error
    }
    if (terminalTurn.status !== (nativeBound ? "interrupted" : "completed")) await reportTerminalDiagnostic()
    expect(terminalTurn.status).toBe(nativeBound ? "interrupted" : "completed")
    process.stdout.write(nativeBound
      ? "REVIEWED_MULTIPART_HOST_DELIVERED_EXACT_ATTACHMENT_AND_RECEIPT\n"
      : "REVIEWED_MULTIPART_HOST_FAIL_CLOSED_ZERO_PRIVATE_REQUESTS\n")
    if (!nativeBound) throw new Error("reviewed_multipart_native_attachment_and_receipt_unproven")
    multipartScenarioCompleted = true
  }
})

async function requestFixtureStats(): Promise<FixtureStats> {
  const receiver = site
  if (!receiver?.stdin || !siteReady || exited(receiver)) throw new Error("Fixture site is unavailable")
  const previous = receiver.lines.filter(line => line.startsWith("FIXTURE_STATE ")).length
  receiver.stdin.write("stats\n")
  const until = Date.now() + 5_000
  while (Date.now() < until) {
    const lines = receiver.lines.filter(line => line.startsWith("FIXTURE_STATE "))
    if (lines.length > previous) return JSON.parse(lines[lines.length - 1]!.slice("FIXTURE_STATE ".length)) as FixtureStats
    await delay(20)
  }
  throw new Error("Fixture site did not return its request count")
}
