import { createHash, randomUUID } from "node:crypto"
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
import { bindReviewedApplicationSubmissionMaterial, canonicalJson, hashApplicationSubmissionMaterial, hashReviewedApplicationMaterialProof, isApplicationSubmissionManifest,
  matchesApplyTaskSubmitPayload, parseReviewedApplicationFillBrowserStartEvent, parseReviewedApplicationFillSource,
  REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA, type ApplyTaskSubmitIdentity } from "@jobcopilot/shared"
import { SignJWT } from "jose"
import { NextRequest } from "next/server"
import { afterAll, beforeAll, describe, expect, it, onTestFailed, vi } from "vitest"

import { EXTENSION_TOKEN_AUDIENCE, EXTENSION_TOKEN_ISSUER, getAuthJwtSecret } from "@/lib/auth-secret"
import { protocolScope, type ApprovalScopeInput } from "@/lib/agent/approval/types"
import type { ApplicationPackage, PipelineCtx } from "@/lib/agent/types"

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
const postIntentCandidate = { userId: `${ids.user}-post-intent`, resumeId: `${ids.resume}-post-intent`, email: `q${candidateEmail}` }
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
  readonly routePhaseObservers: Set<(phase: string) => void>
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
  getJob(id: string): Promise<{ id?: string; name: string; data: unknown; returnvalue?: unknown; failedReason?: unknown; attemptsMade: number; attemptsStarted: number; stalledCounter: number; getState(): Promise<string>; remove(): Promise<void> } | undefined>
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
let turnQueue: InstanceType<typeof Queue> | undefined
let subagentQueue: InstanceType<typeof Queue> | undefined
let createdUsers: string[] = []
let dbConnected = false
let priorApplicationFillTaskGraph: string | undefined
let priorWorkerSecret: string | undefined
let reviewedBridge: Server | undefined
let reviewedRouteDb: PrismaClient | undefined
const reviewedScopes: Array<{ userId: string; sessionId: string; jobId: string }> = []
const reviewedBridgeAttempts: Array<{ outboxId: string; status: string | null; lost: boolean }> = []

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

function spawnFixture(mode: "site" | "worker" | "reviewed-browser-probe" | "reviewed-submit-worker" | "reviewed-settled-multipart-worker" | "reviewed-pre-intent-worker",
  terminalWitness: "pre-intent" | "post-intent" = "pre-intent",
  fixtureUserId?: string,
): Child {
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
      APPLICATION_TASK_FULL_LOOP_STAGE_OBSERVER_TEST: mode === "worker" ? "true" : "false",
      BULLMQ_STALLED_INTERVAL_MS: "30000",
      ...(mode !== "site" ? {
        APPLICATION_TASK_FULL_LOOP_USER_ID: fixtureUserId ?? (mode === "reviewed-submit-worker" || mode === "reviewed-settled-multipart-worker" ? multipartCandidate.userId
          : mode === "reviewed-pre-intent-worker"
            ? (terminalWitness === "post-intent" ? postIntentCandidate : preIntentCandidate).userId : ids.user),
      } : {}),
    },
    stdio: ["pipe", "pipe", "pipe"],
  }) as Child
  Object.defineProperties(child, { lines: { value: [] }, errors: { value: [] }, runtimeObservationLines: { value: [] },
    routePhaseObservers: { value: new Set<(phase: string) => void>() } })
  for (const [stream, target] of [[child.stdout, child.lines], [child.stderr, child.errors]] as const) {
    let pending = ""
    stream?.setEncoding("utf8")
    stream?.on("data", chunk => {
      pending += String(chunk)
      const parts = pending.split("\n")
      pending = parts.pop() ?? ""
      const lines = parts.map(line => line.trim()).filter(Boolean)
      target.push(...lines)
      if (target === child.lines) {
        for (const line of lines) {
          captureMultipartRuntimeObservationLine(child.runtimeObservationLines, line)
          if (line.startsWith(MULTIPART_ROUTE_GATE_PHASE_PREFIX)) {
            const phase = line.slice(MULTIPART_ROUTE_GATE_PHASE_PREFIX.length)
            if (MULTIPART_ROUTE_GATE_PHASES.includes(phase)) for (const observer of child.routePhaseObservers) observer(phase)
          }
        }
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

const SETTLED_TERMINAL_DIAGNOSTIC_MARKERS = [
  "REVIEWED_MULTIPART_TERMINAL_RUNTIME_EXECUTE_ENTERED", "REVIEWED_MULTIPART_TERMINAL_RUNTIME_SCOPE_MISMATCH",
  "REVIEWED_MULTIPART_TERMINAL_RUNTIME_RETURNED_COMPLETED", "REVIEWED_MULTIPART_TERMINAL_RUNTIME_RETURNED_OTHER",
  "REVIEWED_MULTIPART_TERMINAL_RUNTIME_THROWN", "REVIEWED_MULTIPART_TERMINAL_COMMITTED_ACK_HELD",
] as const
const SETTLED_RUNTIME_THROW_PREFIX = "REVIEWED_MULTIPART_TERMINAL_RUNTIME_THROW_DIAGNOSTIC "
const SETTLED_GUARD_PREFIX = "REVIEWED_MULTIPART_TERMINAL_GUARD_DIAGNOSTIC "
const SETTLED_GUARD_COMPLETION_CHECKS = ["none", "rejected", "missing_binding", "threw", "filler_projection_mismatch", "filler_projection_match"] as const
const SETTLED_RUNTIME_THROW_STAGES = ["approved-fill-settled-terminal-claim", "approved-fill-settled-terminal-proof",
  "approved-fill-resume-terminal-step", "canonical-approved-application-submit-settled-resume", "canonical-turn-runtime",
  "session-gate", "turn-engine", "turn-engine-terminal-commit", "turn-engine-terminal-transaction", "turn-execution-loop", "turn-queue", "turn-queue-admission", "other", "missing"] as const
const SETTLED_RUNTIME_THROW_CAUSES = ["persistence_conflict", "turn_execution_failed", "lease_lost", "session_pause_requested",
  "database_serialization", "database_deadlock", "database_connection", "database_unique_conflict", "database_permission",
  "turn_lease", "task_graph_verification", "other"] as const
const SETTLED_RUNTIME_THROW_CONFLICTS = ["selected_job_finalization", "root_task_fence", "root_completion_cas", "turn_completion_cas",
  "terminal_history", "event_outbox_identity", "unclassified"] as const
const SETTLED_TERMINAL_ADMISSION_PHASES = ["special_owner", "special_hint", "special_source_fence", "special_session_lock", "special_turn_update",
  "special_root_bind", "special_proof_read", "special_wake_item", "special_wake_events", "special_dispatch_read", "special_dispatch_write",
  "special_commit", "special_rollback", "special_other", "candidate_owner", "candidate_task_link", "candidate_commit", "candidate_rollback",
  "candidate_other", "ordinary_session_lock", "ordinary_turn_update", "ordinary_commit", "ordinary_rollback", "ordinary_other"] as const
const SETTLED_TERMINAL_ADMISSION_OUTCOMES = ["none", "ok", "zero", "one", "multiple", "other", "query_error"] as const

function settledTerminalDiagnostic(child: Child) {
  return Object.fromEntries(SETTLED_TERMINAL_DIAGNOSTIC_MARKERS.map(marker => [marker, child.lines.filter(line => line === marker).length]))
}

function settledTerminalAdmissionDiagnostic(child: Child) {
  const prefix = "REVIEWED_MULTIPART_ADMISSION_TRACE "
  const line = child.lines.find(value => value.startsWith(prefix))
  const phases = Object.fromEntries(SETTLED_TERMINAL_ADMISSION_PHASES.map(phase => [phase, { outcome: "none", count: 0 }]))
  if (!line) return { state: "unavailable", phases }
  for (const token of line.slice(prefix.length).split(" ").slice(0, SETTLED_TERMINAL_ADMISSION_PHASES.length)) {
    const match = /^([a-z_]+)=([a-z_]+),(\d{1,2})$/.exec(token)
    if (!match) continue
    const phase = match[1], outcome = match[2], countText = match[3]
    if (!phase || !outcome || !countText) continue
    const count = Number(countText)
    if (SETTLED_TERMINAL_ADMISSION_PHASES.includes(phase as typeof SETTLED_TERMINAL_ADMISSION_PHASES[number])
      && SETTLED_TERMINAL_ADMISSION_OUTCOMES.includes(outcome as typeof SETTLED_TERMINAL_ADMISSION_OUTCOMES[number])
      && Number.isSafeInteger(count) && count >= 0 && count <= 99) {
      phases[phase as keyof typeof phases] = { outcome, count }
    }
  }
  return { state: "observed", phases }
}

function settledTerminalRuntimeThrowProjection(child: Child) {
  const records = child.lines.filter(line => line.startsWith(SETTLED_RUNTIME_THROW_PREFIX))
  if (records.length === 0) return { state: "missing" as const }
  if (records.length !== 1) return { state: "ambiguous" as const }
  const value = records[0]!.slice(SETTLED_RUNTIME_THROW_PREFIX.length)
  const match = /^stage=([a-z0-9-]+) cause=([a-z0-9_]+)$/.exec(value)
  if (match) {
    if (!SETTLED_RUNTIME_THROW_STAGES.includes(match[1] as typeof SETTLED_RUNTIME_THROW_STAGES[number])
      || !SETTLED_RUNTIME_THROW_CAUSES.includes(match[2] as typeof SETTLED_RUNTIME_THROW_CAUSES[number])
      || (match[1] === "turn-engine-terminal-transaction" && match[2] === "persistence_conflict")) return { state: "invalid" as const }
    return { state: "observed" as const, stage: match[1], cause: match[2] }
  }
  const conflictMatch = /^stage=([a-z0-9-]+) cause=([a-z0-9_]+) conflict=([a-z0-9_]+)$/.exec(value)
  if (!conflictMatch || conflictMatch[1] !== "turn-engine-terminal-transaction" || conflictMatch[2] !== "persistence_conflict"
    || !SETTLED_RUNTIME_THROW_CONFLICTS.includes(conflictMatch[3] as typeof SETTLED_RUNTIME_THROW_CONFLICTS[number])) {
    return { state: "invalid" as const }
  }
  return { state: "observed" as const, stage: conflictMatch[1], cause: conflictMatch[2], conflict: conflictMatch[3] }
}

function settledTerminalGuardProjection(child: Child) {
  const records = child.lines.filter(line => line.startsWith(SETTLED_GUARD_PREFIX))
  if (records.length === 0) return { state: "missing" as const }
  if (records.length !== 1) return { state: "ambiguous" as const }
  const match = /^completionCheck=([a-z_]+) proofHints=([012]) signalAborted=(true|false) initialBindingPresent=(true|false) latestBindingPresent=(true|false) bindingComparisonAvailable=(true|false) bindingsSame=(true|false)$/.exec(records[0]!.slice(SETTLED_GUARD_PREFIX.length))
  if (!match || !SETTLED_GUARD_COMPLETION_CHECKS.includes(match[1] as typeof SETTLED_GUARD_COMPLETION_CHECKS[number])) return { state: "invalid" as const }
  const [, completionCheck, proofHints, signal, initialBinding, latestBinding, comparisonAvailable, bindingsEqual] = match
  const signalAborted = signal === "true", hintCount = Number(proofHints), initialBindingPresent = initialBinding === "true"
  const latestBindingPresent = latestBinding === "true", bindingComparisonAvailable = comparisonAvailable === "true", bindingsSame = bindingsEqual === "true"
  const valid = hintCount > 0 && (!bindingsSame || bindingComparisonAvailable && initialBindingPresent && latestBindingPresent)
    && (!bindingComparisonAvailable || initialBindingPresent && latestBindingPresent) && (bindingComparisonAvailable || !bindingsSame)
    && (!["rejected", "missing_binding", "threw", "none"].includes(completionCheck) || !latestBindingPresent)
    && (completionCheck !== "filler_projection_match" && completionCheck !== "filler_projection_mismatch" || latestBindingPresent)
    && (completionCheck !== "none" || !latestBindingPresent && !bindingComparisonAvailable && !bindingsSame)
  return valid ? { state: "observed" as const, completionCheck, proofHints: hintCount, signalAborted,
    initialBindingPresent, latestBindingPresent, bindingComparisonAvailable, bindingsSame } : { state: "invalid" as const }
}

const SETTLED_TERMINAL_DIAGNOSTIC_ENUMS = {
  queue: ["waiting", "active", "completed", "failed", "delayed", "paused", "waiting-children", "absent", "unavailable"],
  reasonCode: ["lease_not_available", "lease_lost", "approved_fill_completion_fenced", "session_pause_requested"],
  session: ["queued", "running", "waiting_for_user", "paused", "completed", "failed", "cancelled"],
  turn: ["queued", "in_progress", "waiting_for_user", "waiting_for_approval", "completed", "failed", "cancelled", "interrupted"],
  root: ["pending", "running", "waiting", "waiting_for_dependency", "waiting_for_user", "completed", "failed", "cancelled"],
  step: ["pending", "streaming", "completed", "failed", "interrupted", "cancelled"],
  task: ["pending", "filling", "waiting_for_authorization", "submitted", "failed", "cancelled", "submission_uncertain"],
  checkpoint: ["form_filled", "submission_authorized", "submission_request_started", "submission_verified", "submission_uncertain"],
  attempt: ["reserved", "started", "submitted", "failed", "cancelled", "uncertain"],
  approval: ["pending", "approved", "consumed", "revoked", "expired"],
  result: ["completed", "waiting_for_dependency", "waiting_for_user", "waiting_for_approval", "failed", "interrupted", "skipped", "requeued", "dead_lettered"],
} as const

function settledTerminalRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function settledTerminalEnum(value: unknown, allowed: readonly string[], fallback = "other"): string {
  return typeof value === "string" && allowed.includes(value) ? value : fallback
}

function settledTerminalFieldEnum(record: Record<string, unknown> | undefined, field: string, allowed: readonly string[]): string {
  return record && field in record ? settledTerminalEnum(record[field], allowed) : "unavailable"
}

function settledTerminalCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? Math.min(value, 999) : null
}

function settledTerminalRows(value: unknown): unknown[] {
  return Array.isArray(value) ? value.slice(0, 999) : []
}

function settledTerminalFailureProjection(input: Readonly<{ markers: unknown; queue: unknown; snapshot: unknown }>) {
  const queue = settledTerminalRecord(input.queue), snapshot = settledTerminalRecord(input.snapshot)
  const turn = settledTerminalRecord(snapshot?.turn), root = settledTerminalRecord(snapshot?.root)
  const history = settledTerminalRecord(snapshot?.history), task = settledTerminalRecord(snapshot?.task)
  const attempt = settledTerminalRecord(snapshot?.attemptRow), approval = settledTerminalRecord(snapshot?.approvalRow)
  const rootResult = settledTerminalRecord(root?.result), returned = settledTerminalRecord(queue?.returnValue)
  const markerCounts = settledTerminalRecord(input.markers)
  const steps = settledTerminalRows(history?.steps), receipts = settledTerminalRows(snapshot?.receipts)
  const statuses = steps.map(step => settledTerminalEnum(settledTerminalRecord(step)?.status, SETTLED_TERMINAL_DIAGNOSTIC_ENUMS.step))
  const receiptCount = (kind: string) => receipts.filter(receipt => settledTerminalRecord(receipt)?.type === kind).length
  return {
    markers: Object.fromEntries(SETTLED_TERMINAL_DIAGNOSTIC_MARKERS.map(marker => [marker, settledTerminalCount(markerCounts?.[marker]) ?? 0])),
    queue: {
      state: settledTerminalFieldEnum(queue, "state", SETTLED_TERMINAL_DIAGNOSTIC_ENUMS.queue),
      attemptsMade: settledTerminalCount(queue?.attemptsMade),
      attemptsStarted: settledTerminalCount(queue?.attemptsStarted),
      stalledCount: settledTerminalCount(queue?.stalledCounter),
      returnStatus: settledTerminalFieldEnum(returned, "status", SETTLED_TERMINAL_DIAGNOSTIC_ENUMS.result),
      reasonCode: settledTerminalFieldEnum(returned, "reasonCode", SETTLED_TERMINAL_DIAGNOSTIC_ENUMS.reasonCode),
    },
    snapshot: snapshot ? {
      sessionStatus: settledTerminalFieldEnum(settledTerminalRecord(snapshot.session), "status", SETTLED_TERMINAL_DIAGNOSTIC_ENUMS.session),
      turnStatus: settledTerminalFieldEnum(turn, "status", SETTLED_TERMINAL_DIAGNOSTIC_ENUMS.turn),
      turnLeased: Boolean(turn && (("leaseOwnerId" in turn && turn.leaseOwnerId !== null)
        || ("leaseExpiresAt" in turn && turn.leaseExpiresAt !== null))),
      turnRevision: settledTerminalCount(turn?.revision),
      rootStatus: settledTerminalFieldEnum(root, "status", SETTLED_TERMINAL_DIAGNOSTIC_ENUMS.root),
      rootResultStatus: settledTerminalFieldEnum(rootResult, "status", SETTLED_TERMINAL_DIAGNOSTIC_ENUMS.result),
      stepCount: settledTerminalCount(steps.length),
      streamingStepCount: statuses.filter(status => status === "streaming").length,
      completedStepCount: statuses.filter(status => status === "completed").length,
      failedStepCount: statuses.filter(status => status === "failed").length,
      modelOrToolStartCount: settledTerminalCount(history?.executionStarts),
      finalItemCount: settledTerminalCount(settledTerminalRows(snapshot.items).length),
      submissionStartCount: receiptCount("submission_execution_started"),
      submissionTerminalCount: receiptCount("submission_terminal_observed"),
      taskStatus: settledTerminalFieldEnum(task, "status", SETTLED_TERMINAL_DIAGNOSTIC_ENUMS.task),
      taskCheckpoint: settledTerminalFieldEnum(task, "checkpoint", SETTLED_TERMINAL_DIAGNOSTIC_ENUMS.checkpoint),
      attemptState: settledTerminalFieldEnum(attempt, "state", SETTLED_TERMINAL_DIAGNOSTIC_ENUMS.attempt),
      approvalStatus: settledTerminalFieldEnum(approval, "status", SETTLED_TERMINAL_DIAGNOSTIC_ENUMS.approval),
    } : { state: "unavailable" },
  }
}

describe("settled terminal acknowledgement diagnostics", () => {
  it("counts only fixed marker lines", () => {
    const child = { lines: [SETTLED_TERMINAL_DIAGNOSTIC_MARKERS[0], SETTLED_TERMINAL_DIAGNOSTIC_MARKERS[0], "raw fixture detail"] } as unknown as Child
    expect(settledTerminalDiagnostic(child)).toEqual({
      REVIEWED_MULTIPART_TERMINAL_RUNTIME_EXECUTE_ENTERED: 2,
      REVIEWED_MULTIPART_TERMINAL_RUNTIME_SCOPE_MISMATCH: 0,
      REVIEWED_MULTIPART_TERMINAL_RUNTIME_RETURNED_COMPLETED: 0,
      REVIEWED_MULTIPART_TERMINAL_RUNTIME_RETURNED_OTHER: 0,
      REVIEWED_MULTIPART_TERMINAL_RUNTIME_THROWN: 0,
      REVIEWED_MULTIPART_TERMINAL_COMMITTED_ACK_HELD: 0,
    })
  })

  it("parses only fixed settled-claim phases and outcomes", () => {
    const child = { lines: ["REVIEWED_MULTIPART_ADMISSION_TRACE special_owner=zero,1 candidate_owner=one,1 privateSession=private-value"] } as unknown as Child
    const projection = settledTerminalAdmissionDiagnostic(child)
    expect(projection.state).toBe("observed")
    expect(projection.phases.special_owner).toEqual({ outcome: "zero", count: 1 })
    expect(projection.phases.candidate_owner).toEqual({ outcome: "one", count: 1 })
    expect(projection.phases.ordinary_session_lock).toEqual({ outcome: "none", count: 0 })
    expect(JSON.stringify(projection)).not.toContain("private")
    const malformed = settledTerminalAdmissionDiagnostic({ lines: ["REVIEWED_MULTIPART_ADMISSION_TRACE special_owner=other,100 secret=raw"] } as unknown as Child)
    expect(malformed.phases.special_owner).toEqual({ outcome: "none", count: 0 })
    expect(JSON.stringify(malformed)).not.toContain("secret")
  })

  it("projects only one allowlisted runtime throw stage and cause", () => {
    const prefix = SETTLED_RUNTIME_THROW_PREFIX
    expect(settledTerminalRuntimeThrowProjection({ lines: [prefix + "stage=approved-fill-settled-terminal-claim cause=database_deadlock"] } as unknown as Child))
      .toEqual({ state: "observed", stage: "approved-fill-settled-terminal-claim", cause: "database_deadlock" })
    expect(settledTerminalRuntimeThrowProjection({ lines: [prefix + "stage=turn-engine-terminal-transaction cause=persistence_conflict conflict=terminal_history"] } as unknown as Child))
      .toEqual({ state: "observed", stage: "turn-engine-terminal-transaction", cause: "persistence_conflict", conflict: "terminal_history" })
    expect(settledTerminalRuntimeThrowProjection({ lines: [prefix + "stage=turn-engine-terminal-transaction cause=persistence_conflict"] } as unknown as Child))
      .toEqual({ state: "invalid" })
    expect(settledTerminalRuntimeThrowProjection({ lines: [prefix + "stage=approved-fill-settled-terminal-claim cause=persistence_conflict conflict=terminal_history"] } as unknown as Child))
      .toEqual({ state: "invalid" })
    expect(settledTerminalRuntimeThrowProjection({ lines: [prefix + "stage=turn-engine-terminal-transaction cause=database_deadlock conflict=terminal_history"] } as unknown as Child))
      .toEqual({ state: "invalid" })
    expect(settledTerminalRuntimeThrowProjection({ lines: [prefix + "stage=turn-engine-terminal-transaction cause=persistence_conflict conflict=private_exception"] } as unknown as Child))
      .toEqual({ state: "invalid" })
    expect(settledTerminalRuntimeThrowProjection({ lines: [prefix + "stage=turn-engine-terminal-transaction cause=persistence_conflict conflict=terminal_history extra=private"] } as unknown as Child))
      .toEqual({ state: "invalid" })
    expect(settledTerminalRuntimeThrowProjection({ lines: [prefix + "stage=other cause=private_exception"] } as unknown as Child)).toEqual({ state: "invalid" })
    expect(settledTerminalRuntimeThrowProjection({ lines: [prefix + "stage=other cause=other", prefix + "stage=other cause=other"] } as unknown as Child))
      .toEqual({ state: "ambiguous" })
    expect(settledTerminalRuntimeThrowProjection({ lines: [] } as unknown as Child)).toEqual({ state: "missing" })
  })

  it("projects exact completion-check facts and full-binding comparison without inferring the rejecting copy", () => {
    const line = (value: string) => SETTLED_GUARD_PREFIX + value
    expect(settledTerminalGuardProjection({ lines: [line("completionCheck=filler_projection_match proofHints=2 signalAborted=false initialBindingPresent=true latestBindingPresent=true bindingComparisonAvailable=true bindingsSame=true")] } as unknown as Child))
      .toEqual({ state: "observed", completionCheck: "filler_projection_match", proofHints: 2, signalAborted: false,
        initialBindingPresent: true, latestBindingPresent: true, bindingComparisonAvailable: true, bindingsSame: true })
    expect(settledTerminalGuardProjection({ lines: [line("completionCheck=filler_projection_match proofHints=2 signalAborted=false initialBindingPresent=true latestBindingPresent=true bindingComparisonAvailable=true bindingsSame=false")] } as unknown as Child))
      .toEqual({ state: "observed", completionCheck: "filler_projection_match", proofHints: 2, signalAborted: false,
        initialBindingPresent: true, latestBindingPresent: true, bindingComparisonAvailable: true, bindingsSame: false })
    expect(settledTerminalGuardProjection({ lines: [line("completionCheck=rejected proofHints=2 signalAborted=false initialBindingPresent=true latestBindingPresent=false bindingComparisonAvailable=false bindingsSame=false")] } as unknown as Child))
      .toEqual({ state: "observed", completionCheck: "rejected", proofHints: 2, signalAborted: false,
        initialBindingPresent: true, latestBindingPresent: false, bindingComparisonAvailable: false, bindingsSame: false })
    expect(settledTerminalGuardProjection({ lines: [line("completionCheck=threw proofHints=2 signalAborted=false initialBindingPresent=true latestBindingPresent=false bindingComparisonAvailable=false bindingsSame=false")] } as unknown as Child))
      .toEqual({ state: "observed", completionCheck: "threw", proofHints: 2, signalAborted: false,
        initialBindingPresent: true, latestBindingPresent: false, bindingComparisonAvailable: false, bindingsSame: false })
    expect(settledTerminalGuardProjection({ lines: [line("completionCheck=none proofHints=2 signalAborted=false initialBindingPresent=false latestBindingPresent=false bindingComparisonAvailable=false bindingsSame=false")] } as unknown as Child))
      .toEqual({ state: "observed", completionCheck: "none", proofHints: 2, signalAborted: false,
        initialBindingPresent: false, latestBindingPresent: false, bindingComparisonAvailable: false, bindingsSame: false })
    expect(settledTerminalGuardProjection({ lines: [line("completionCheck=none proofHints=2 signalAborted=false initialBindingPresent=true latestBindingPresent=false bindingComparisonAvailable=false bindingsSame=false")] } as unknown as Child))
      .toEqual({ state: "observed", completionCheck: "none", proofHints: 2, signalAborted: false,
        initialBindingPresent: true, latestBindingPresent: false, bindingComparisonAvailable: false, bindingsSame: false })
    expect(settledTerminalGuardProjection({ lines: [line("completionCheck=filler_projection_match proofHints=2 signalAborted=false initialBindingPresent=true latestBindingPresent=true bindingComparisonAvailable=true bindingsSame=true extra=private")] } as unknown as Child))
      .toEqual({ state: "invalid" })
    expect(settledTerminalGuardProjection({ lines: [line("completionCheck=private proofHints=2 signalAborted=false initialBindingPresent=true latestBindingPresent=true bindingComparisonAvailable=true bindingsSame=true")] } as unknown as Child))
      .toEqual({ state: "invalid" })
    expect(settledTerminalGuardProjection({ lines: [line("completionCheck=filler_projection_match proofHints=2 signalAborted=false initialBindingPresent=false latestBindingPresent=false bindingComparisonAvailable=true bindingsSame=true")] } as unknown as Child))
      .toEqual({ state: "invalid" })
    expect(settledTerminalGuardProjection({ lines: [line("completionCheck=filler_projection_match proofHints=2 signalAborted=false initialBindingPresent=true latestBindingPresent=true bindingComparisonAvailable=false bindingsSame=true")] } as unknown as Child))
      .toEqual({ state: "invalid" })
    expect(settledTerminalGuardProjection({ lines: [line("completionCheck=filler_projection_match proofHints=0 signalAborted=false initialBindingPresent=true latestBindingPresent=true bindingComparisonAvailable=true bindingsSame=true")] } as unknown as Child))
      .toEqual({ state: "invalid" })
    expect(settledTerminalGuardProjection({ lines: [line("completionCheck=filler_projection_match proofHints=2 signalAborted=false initialBindingPresent=true latestBindingPresent=true bindingsSame=true"),
      line("completionCheck=filler_projection_match proofHints=2 signalAborted=false initialBindingPresent=true latestBindingPresent=true bindingComparisonAvailable=true bindingsSame=true")] } as unknown as Child))
      .toEqual({ state: "ambiguous" })
  })

  it("projects only allowlisted queue and durable states, bounded counts, and booleans", () => {
    const projection = settledTerminalFailureProjection({
      markers: { REVIEWED_MULTIPART_TERMINAL_RUNTIME_EXECUTE_ENTERED: 1, privateMarker: "private" },
      queue: { state: "active", attemptsMade: 2, attemptsStarted: 3, stalledCounter: 1,
        returnValue: { status: "failed", reasonCode: "lease_not_available", summary: "private result" },
        id: "private-queue-id", failedReason: "private queue error" },
      snapshot: {
        session: { status: "completed", userId: "private-session-owner" },
        turn: { status: "failed", revision: 6, leaseOwnerId: "private-owner", leaseExpiresAt: new Date(), error: "private turn error" },
        root: { status: "failed", result: { status: "failed", summary: "private root result" }, leaseOwner: "private-root-owner" },
        history: { steps: [{ status: "streaming", id: "private-step-id" }, { status: "completed", consumedInputIds: ["private-id"] }], executionStarts: 4 },
        items: [{ id: "private-item-id", content: "private final" }],
        receipts: [{ type: "submission_execution_started", data: "private receipt" }, { type: "submission_terminal_observed", data: "private receipt" }],
        task: { status: "submitted", checkpoint: "submission_verified", workerTaskId: "private-worker-id" },
        attemptRow: { state: "submitted", responseRef: "private-response" }, approvalRow: { status: "consumed", resourceHash: "private-hash" },
      },
    })
    expect(projection).toEqual({
      markers: {
        REVIEWED_MULTIPART_TERMINAL_RUNTIME_EXECUTE_ENTERED: 1,
        REVIEWED_MULTIPART_TERMINAL_RUNTIME_SCOPE_MISMATCH: 0,
        REVIEWED_MULTIPART_TERMINAL_RUNTIME_RETURNED_COMPLETED: 0,
        REVIEWED_MULTIPART_TERMINAL_RUNTIME_RETURNED_OTHER: 0,
        REVIEWED_MULTIPART_TERMINAL_RUNTIME_THROWN: 0,
        REVIEWED_MULTIPART_TERMINAL_COMMITTED_ACK_HELD: 0,
      },
      queue: { state: "active", attemptsMade: 2, attemptsStarted: 3, stalledCount: 1, returnStatus: "failed", reasonCode: "lease_not_available" },
      snapshot: {
        sessionStatus: "completed",
        turnStatus: "failed", turnLeased: true, turnRevision: 6, rootStatus: "failed", rootResultStatus: "failed", stepCount: 2,
        streamingStepCount: 1, completedStepCount: 1, failedStepCount: 0, modelOrToolStartCount: 4, finalItemCount: 1,
        submissionStartCount: 1, submissionTerminalCount: 1, taskStatus: "submitted", taskCheckpoint: "submission_verified",
        attemptState: "submitted", approvalStatus: "consumed",
      },
    })
    const serialized = JSON.stringify(projection)
    for (const privateValue of ["private", "private-queue-id", "private-owner", "private-step-id", "private-item-id", "private-worker-id", "private-hash"]) {
      expect(serialized).not.toContain(privateValue)
    }
    const capped = settledTerminalFailureProjection({ markers: { REVIEWED_MULTIPART_TERMINAL_RUNTIME_EXECUTE_ENTERED: 2_000 },
      queue: { state: "unknown", attemptsMade: 2_000, returnValue: { status: "skipped", reasonCode: "private_reason" } },
      snapshot: { session: { status: "private_session_status" }, history: { steps: Array.from({ length: 1_200 }, () => ({ status: "failed" })) } } })
    expect(capped.markers.REVIEWED_MULTIPART_TERMINAL_RUNTIME_EXECUTE_ENTERED).toBe(999)
    expect(capped.queue).toMatchObject({ state: "other", attemptsMade: 999, returnStatus: "skipped", reasonCode: "other" })
    expect(capped.snapshot).toMatchObject({ sessionStatus: "other" })
    expect(capped.snapshot).toMatchObject({ stepCount: 999, failedStepCount: 999 })
    expect(settledTerminalFailureProjection({ markers: {}, queue: undefined, snapshot: undefined }).queue.state).toBe("unavailable")
    expect(settledTerminalFailureProjection({ markers: {}, queue: { state: "unknown" }, snapshot: { turn: { status: "unknown" } } }))
      .toMatchObject({ queue: { state: "other" }, snapshot: { turnStatus: "other" } })
  })
})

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

function multipartSubmissionTerminalWaitProjection(input: {
  expected: { taskId: string; userId: string; jobId: string; sessionId: string; fillTurnId: string; workerTaskId: string; approvalId: string; constraintHash: string }
  taskRows: readonly unknown[]
  attemptRows: readonly unknown[]
  proofRows: readonly unknown[]
  queueRows: readonly unknown[]
  timeline: unknown
  worker: { exited: boolean; lineCount: number; errorCount: number; startAcknowledged: boolean; receiptVerified: boolean }
}) {
  const task = input.taskRows.length === 1 ? jsonRecord(input.taskRows[0]) : null
  const attempt = input.attemptRows.length === 1 ? jsonRecord(input.attemptRows[0]) : null
  const proof = input.proofRows.length === 1 ? jsonRecord(input.proofRows[0]) : null
  const proofData = jsonRecord(proof?.data)
  const job = input.queueRows.length === 1 ? jsonRecord(input.queueRows[0]) : null
  const jobData = jsonRecord(job?.data)
  const { expected } = input
  const category = (value: unknown, allowed: readonly string[]) =>
    value == null ? "missing" : typeof value === "string" && allowed.includes(value) ? value : "other"
  const countCategory = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value === 0 ? "none" : value === 1 ? "one" : "multiple" : "unavailable"
  const proofAttemptsMade = proofData?.attemptsMade, proofAttempts = proofData?.attempts
  const proofTerminalState = category(proofData?.terminalState, ["completed", "failed"])
  const proofIdentityMatches = !!proofData && proof?.taskId === expected.taskId
    && proof?.type === "submission_terminal_observed" && proof?.actor === "worker"
    && proofData.applicationTaskId === expected.taskId && proofData.userId === expected.userId
    && proofData.jobId === expected.jobId && proofData.sessionId === expected.sessionId && proofData.fillTurnId === expected.fillTurnId
    && proofData.workerTaskId === expected.workerTaskId && proofData.approvalId === expected.approvalId
    && proofData.receiptId === expected.approvalId && proofData.constraintHash === expected.constraintHash
  const proofAttemptsValid = typeof proofAttemptsMade === "number" && Number.isSafeInteger(proofAttemptsMade) && proofAttemptsMade >= 0
    && typeof proofAttempts === "number" && Number.isSafeInteger(proofAttempts) && proofAttempts >= 1
    && (proofTerminalState === "completed" || proofTerminalState === "failed")
    && (proofTerminalState !== "failed" || proofAttemptsMade >= proofAttempts)
  return {
    task: { rows: boundedCount(input.taskRows.length), status: category(task?.status,
      ["pending", "filling", "waiting_for_authorization", "waiting_for_user", "submitted", "failed", "cancelled"]),
      checkpoint: category(task?.checkpoint, ["browser_active", "form_filled", "submission_authorized", "submission_request_started",
        "submission_uncertain", "submission_verified", "execution_failed"]), workerTaskMatches: task?.workerTaskId === expected.workerTaskId },
    attempt: { rows: boundedCount(input.attemptRows.length), state: category(attempt?.state,
      ["reserved", "submitted", "uncertain", "failed", "cancelled"]), errorCode: diagnosticSubmissionAttemptErrorCode(attempt?.errorCode) },
    proof: { rows: boundedCount(input.proofRows.length), identityMatches: proofIdentityMatches, terminalState: proofTerminalState,
      attemptsMade: countCategory(proofAttemptsMade), attempts: countCategory(proofAttempts), valid: proofIdentityMatches && proofAttemptsValid },
    queue: { rows: boundedCount(input.queueRows.length), state: category(job?.state,
      ["waiting", "active", "delayed", "completed", "failed", "paused", "waiting-children", "prioritized"]),
      identityMatches: job?.id === expected.workerTaskId && job?.name === "apply" && matchesApplyTaskSubmitPayload(jobData, {
        applicationTaskId: expected.taskId, userId: expected.userId, jobId: expected.jobId, sessionId: expected.sessionId,
        fillTurnId: expected.fillTurnId, receiptId: expected.approvalId, constraintHash: expected.constraintHash,
      }), attemptsMade: countCategory(job?.attemptsMade), attemptsStarted: countCategory(job?.attemptsStarted) },
    timeline: multipartAttemptTimelineProjection(input.timeline),
    worker: { exited: input.worker.exited, lineCount: countCategory(input.worker.lineCount), errorCount: countCategory(input.worker.errorCount),
      startAcknowledged: input.worker.startAcknowledged, receiptVerified: input.worker.receiptVerified },
  }
}

describe("multipart submission terminal wait projection", () => {
  const expected = { taskId: "private-task", userId: "private-user", jobId: "private-job", sessionId: "private-session",
    fillTurnId: "private-turn", workerTaskId: "private-worker-task", approvalId: "private-approval", constraintHash: "a".repeat(64) }
  const submitPayload = { operation: "submit", applicationTaskId: expected.taskId, userId: expected.userId, jobId: expected.jobId,
    sessionId: expected.sessionId, fillTurnId: expected.fillTurnId, receiptId: expected.approvalId, constraintHash: expected.constraintHash,
    applyUrl: "https://synthetic.invalid/apply", personaId: "private-persona", resumePath: "private-resume" }

  it("projects the exact terminal state and queue outcome without identities or private payload", () => {
    const projected = multipartSubmissionTerminalWaitProjection({ expected,
      taskRows: [{ status: "submitted", checkpoint: "submission_verified", workerTaskId: expected.workerTaskId }],
      attemptRows: [{ state: "submitted", errorCode: null }],
      proofRows: [{ taskId: expected.taskId, type: "submission_terminal_observed", actor: "worker", data: {
        applicationTaskId: expected.taskId, userId: expected.userId, jobId: expected.jobId, sessionId: expected.sessionId,
        fillTurnId: expected.fillTurnId, workerTaskId: expected.workerTaskId, approvalId: expected.approvalId,
        receiptId: expected.approvalId, constraintHash: expected.constraintHash, terminalState: "completed", attemptsMade: 1, attempts: 1,
      } }],
      queueRows: [{ id: expected.workerTaskId, name: "apply", state: "completed", attemptsMade: 1, attemptsStarted: 1, data: submitPayload }],
      timeline: [], worker: { exited: false, lineCount: 8, errorCount: 0, startAcknowledged: true, receiptVerified: true } })
    expect(projected).toEqual({
      task: { rows: "one", status: "submitted", checkpoint: "submission_verified", workerTaskMatches: true },
      attempt: { rows: "one", state: "submitted", errorCode: null },
      proof: { rows: "one", identityMatches: true, terminalState: "completed", attemptsMade: "one", attempts: "one", valid: true },
      queue: { rows: "one", state: "completed", identityMatches: true, attemptsMade: "one", attemptsStarted: "one" },
      timeline: { state: "observed", samples: [] },
      worker: { exited: false, lineCount: "multiple", errorCount: "none", startAcknowledged: true, receiptVerified: true },
    })
    const serialized = JSON.stringify(projected)
    for (const privateValue of Object.values(expected).concat(["private-persona", "private-resume", "synthetic.invalid"])) {
      expect(serialized.includes(privateValue)).toBe(false)
    }
  })

  it("marks ambiguous, malformed, and unrecognized evidence without emitting source values", () => {
    const projected = multipartSubmissionTerminalWaitProjection({ expected, taskRows: [{ status: "new_private_value" }, {}],
      attemptRows: [{ state: "new_private_value", errorCode: "private_error" }], proofRows: [],
      queueRows: [{ id: "foreign-job", name: "unexpected", state: "new_private_state", attemptsMade: -1, data: { applyUrl: "private" } }, {}],
      timeline: [{ stage: "private_stage", state: "private_state", errorCode: "private_error", applyAttemptsMade: "1", applyAttemptsStarted: "1" }],
      worker: { exited: true, lineCount: 1, errorCount: 1, startAcknowledged: false, receiptVerified: false } })
    expect(projected).toMatchObject({ task: { rows: "multiple", status: "missing", workerTaskMatches: false },
      attempt: { rows: "one", state: "other", errorCode: "other" },
      proof: { rows: "none", identityMatches: false, terminalState: "missing", valid: false },
      queue: { rows: "multiple", state: "missing", identityMatches: false, attemptsMade: "unavailable" }, timeline: { state: "invalid" } })
    expect(JSON.stringify(projected)).not.toContain("private_error")
    expect(JSON.stringify(projected)).not.toContain("foreign-job")
  })

  it("rejects a matching receipt with a nonterminal proof state", () => {
    const projected = multipartSubmissionTerminalWaitProjection({ expected, taskRows: [], attemptRows: [],
      proofRows: [{ taskId: expected.taskId, type: "submission_terminal_observed", actor: "worker", data: {
        applicationTaskId: expected.taskId, userId: expected.userId, jobId: expected.jobId, sessionId: expected.sessionId,
        fillTurnId: expected.fillTurnId, workerTaskId: expected.workerTaskId, approvalId: expected.approvalId,
        receiptId: expected.approvalId, constraintHash: expected.constraintHash, terminalState: "pending", attemptsMade: 1, attempts: 1,
      } }], queueRows: [], timeline: [],
      worker: { exited: false, lineCount: 0, errorCount: 0, startAcknowledged: true, receiptVerified: true } })
    expect(projected.proof).toMatchObject({ identityMatches: true, terminalState: "other", valid: false })
  })
})

async function readMultipartSubmissionTerminalWaitProjection(expected: {
  taskId: string; userId: string; jobId: string; sessionId: string; fillTurnId: string; workerTaskId: string; approvalId: string; constraintHash: string
}, child: Child, timelineObserver: ReturnType<typeof watchMultipartAttemptTimeline> | undefined) {
  const worker = { exited: exited(child), lineCount: child.lines.length, errorCount: child.errors.length,
    startAcknowledged: child.lines.includes("REVIEWED_MULTIPART_START_ACKNOWLEDGED"),
    receiptVerified: child.lines.includes("REVIEWED_MULTIPART_RECEIPT_VERIFIED") }
  try {
    const [taskRows, attemptRows, proofRows] = await testDb.$transaction(tx => Promise.all([
      tx.applicationTask.findMany({ where: { id: expected.taskId, userId: expected.userId, jobId: expected.jobId,
        sessionId: expected.sessionId, fillTurnId: expected.fillTurnId }, take: 2,
        select: { status: true, checkpoint: true, workerTaskId: true } }),
      tx.submissionAttempt.findMany({ where: { receiptId: expected.approvalId, userId: expected.userId, jobId: expected.jobId }, take: 2,
        select: { state: true, errorCode: true } }),
      tx.applicationTaskEvent.findMany({ where: { taskId: expected.taskId, type: "submission_terminal_observed", actor: "worker" }, take: 2,
        select: { taskId: true, type: true, actor: true, data: true } }),
    ]), { maxWait: 2_000, timeout: 2_000 })
    const deadline = Date.now() + 2_000
    const job = applyQueue ? await beforeDeadline(() => applyQueue!.getJob(expected.workerTaskId), deadline) : null
    const state = job ? await beforeDeadline(() => job.getState(), deadline) : null
    const queueRows = job ? [{ id: job.id ?? null, name: job.name, state, attemptsMade: job.attemptsMade,
      attemptsStarted: job.attemptsStarted, data: job.data }] : []
    const timeline = await timelineObserver?.stop() ?? { state: "unavailable" as const }
    return multipartSubmissionTerminalWaitProjection({ expected, taskRows, attemptRows, proofRows, queueRows, timeline, worker })
  } catch {
    return { state: "unavailable" as const, worker: { exited: worker.exited, lineCount: worker.lineCount > 0,
      errorCount: worker.errorCount > 0, startAcknowledged: worker.startAcknowledged, receiptVerified: worker.receiptVerified } }
  }
}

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
    queue: { paused: queuePaused ?? null, generation, exactJob,
      state: queueState, failureCategory: exactJob && queueState === "failed" ? reviewedWakeupJobFailure(job.failedReason) : null,
      attemptsStarted: exactJob ? count(job.attemptsStarted) : null, attemptsMade: exactJob ? count(job.attemptsMade) : null },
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

type MultipartApplicationTaskStateDiagnostic = { read: "read" | "missing" | "unavailable" | "timeout"; status: string; checkpoint: string }
async function multipartApplicationTaskStateDiagnostic(input: {
  id: string; userId: string; sessionId: string; jobId: string; fillTurnId: string
}): Promise<MultipartApplicationTaskStateDiagnostic> {
  const query = testDb.applicationTask.findFirst({ where: input, select: { status: true, checkpoint: true } })
    .then(row => ({ kind: "read" as const, row })).catch(() => ({ kind: "unavailable" as const }))
  const timeout = new Promise<{ kind: "timeout" }>(resolve => setTimeout(() => resolve({ kind: "timeout" }), 1_000))
  const result = await Promise.race([query, timeout])
  if (result.kind === "timeout") return { read: "timeout", status: "missing", checkpoint: "missing" }
  if (result.kind === "unavailable") return { read: "unavailable", status: "missing", checkpoint: "missing" }
  if (!result.row) return { read: "missing", status: "missing", checkpoint: "missing" }
  return {
    read: "read",
    status: multipartDiagnosticState(result.row.status, ["discovered", "queued", "running", "waiting_for_user", "filling",
      "waiting_for_authorization", "submitted", "failed", "cancelled"]),
    checkpoint: multipartDiagnosticState(result.row.checkpoint, ["prepare", "materials_ready", "form_answer_required",
      "taskgraph_fill_queued", "form_filled", "submission_authorized", "submission_request_started", "submission_verified",
      "submission_uncertain"]),
  }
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
    "cognitive_agenda_resume_fence_invalid", "lease_not_available", "lease_lost", "persistence_conflict",
    "database_foreign_key_conflict", "database_unique_conflict", "database_serialization_failure", "database_deadlock",
    "database_lock_unavailable", "database_query_cancelled"]
  const observations: Array<{ phase: string; outcome: string; category: string }> = []
  for (const line of records) {
    try {
      const row = jsonRecord(JSON.parse(line.slice(MULTIPART_RUNTIME_OBSERVATION_PREFIX.length)))
      if (!row || Object.keys(row).sort().join(",") !== ["category", "outcome", "phase"].join(",")
        || typeof row.phase !== "string" || !phases.includes(row.phase)
        || typeof row.outcome !== "string" || !outcomes.includes(row.outcome)
        || typeof row.category !== "string" || !categories.includes(row.category)) return { state: "invalid" as const }
      observations.push({ phase: row.phase, outcome: row.outcome, category: row.category })
    } catch { return { state: "invalid" as const } }
  }
  return { state: "observed" as const, observations }
}

const MULTIPART_CAPTURE_DIAGNOSTIC_PREFIX = "REVIEWED_MULTIPART_CAPTURE_DIAGNOSTIC "
const MULTIPART_ROUTE_GATE_PHASE_PREFIX = "REVIEWED_MULTIPART_GATE_PHASE "
const MULTIPART_APPLY_JOB_STATE_PREFIX = "REVIEWED_MULTIPART_APPLY_JOB_STATE "
const MULTIPART_APPLY_JOB_MATCH_PREFIX = "REVIEWED_MULTIPART_APPLY_JOB_MATCH "
const MULTIPART_ATTEMPT_FAILURE_PREFIX = "REVIEWED_MULTIPART_ATTEMPT_FAILURE_COMMITTED "
const MULTIPART_ATTEMPT_FAILURE_STARTED_PREFIX = "REVIEWED_MULTIPART_ATTEMPT_FAILURE_STARTED "
const MULTIPART_ATTEMPT_FAILURE_CODES = ["browser_412", "browser_manual", "browser_failed", "stale_artifact",
  "submission_guard_denied", "reviewed_submission_invalid", "reviewed_submission_adapter_unavailable", "provider_invalid_response", "other"] as const
const MULTIPART_ATTEMPT_FAILURE_OUTCOMES = ["row_updated", "no_row_updated", "multiple_rows_updated", "row_count_unavailable"] as const
const MULTIPART_ATTEMPT_TIMELINE_LIMIT = 12
const MULTIPART_ATTEMPT_TIMELINE_MAX_POLLS = 24
const MULTIPART_ATTEMPT_TIMELINE_MAX_READS = 30
const MULTIPART_ATTEMPT_TIMELINE_READ_TIMEOUT_MS = 500
const MULTIPART_ATTEMPT_TIMELINE_STAGES = ["before_apply", "apply_active", "candidate_request", "fence_requested", "fence_inactive", "capture_bound"] as const
const MULTIPART_ATTEMPT_STATES = ["missing", "multiple", "reserved", "submitted", "failed", "other", "unavailable"] as const
const MULTIPART_ATTEMPT_COUNT_CATEGORIES = ["unobserved", "none", "one", "multiple"] as const
const MULTIPART_APPLY_JOB_STATES = ["active", "completed_before_fence", "failed_before_fence", "multiple_active", "unobserved"] as const
const MULTIPART_APPLY_JOB_MATCHES = ["exact_worker_task", "same_scope_other_task_id", "no_matching_scope_event"] as const
const MULTIPART_ROUTE_GATE_PHASES = ["candidate_request", "foreign_page", "foreign_frame", "already_started", "unmatched_request",
  "armed_intent_mismatch", "duplicate_candidate", "candidate_selected", "verification_accepted", "verification_rejected",
  "interrupted_before_fence", "fence_requested", "fence_uncertain", "fence_stopped", "fence_inactive", "fence_ready",
  "interrupted_after_fence", "release_invoked", "fence_error", "release_error", "queue_catch_started",
  ...(["marker", "boundary"] as const).flatMap(phase => ["current", "scope_invalid", "selection_invalid", "selection_changed",
    "reviewed_evidence_without_selection", "source_mismatch", "task_inactive", "attempt_rows_missing", "attempt_rows_multiple",
    "attempt_id_missing", "attempt_identity_mismatch", "attempt_constraint_mismatch", "attempt_state_not_reserved", "approval_invalid",
    "approval_window_invalid", "start_marker_mismatch", "material_invalid", "stopped", "stopped_unproven", "superseded",
    "marker_write_inactive"].map(denial => "fence_" + phase + "_" + denial))]
const MULTIPART_RUNNER_PHASE_PREFIX = "REVIEWED_MULTIPART_RUNNER_PHASE "
const MULTIPART_RUNNER_PHASES = ["reviewed_runner_started", "reviewed_runner_returned_route_work_present",
  "reviewed_runner_returned_route_work_absent", "reviewed_runner_threw_route_work_present", "reviewed_runner_threw_route_work_absent"] as const
const MULTIPART_RUNNER_OUTCOMES = MULTIPART_RUNNER_PHASES.slice(1)
const MULTIPART_CAPTURE_STAGES = ["request_body", "request_headers", "multipart_form", "attachment_binding", "bound"]
const MULTIPART_CAPTURE_FAILURE_STAGES = ["none", "original_form_parse", "form_inspection", "request_file_read", "browser_file_evidence",
  "multipart_rebuild", "final_form_parse", "final_form_inspection", "final_file_read", "outer_capture"]
const MULTIPART_CAPTURE_ROUTE_PROJECTIONS = ["unavailable", "accepted", "length_mismatch", "rejected"]
const MULTIPART_CAPTURE_BOOLEAN_KEYS = ["captureThrew", "requestBodyBuffer", "requestBodyNonempty", "requestBodyWithinLimit",
  "multipartContentTypeValid", "identityContentEncoding", "formParsed", "formFieldsValid", "filePartPresent", "fileMimeValid",
  "fileSizeNonempty", "fileSizeWithinLimit", "fileMetadataValid", "filePdfMagicValid", "attachmentNameMatches", "attachmentBytesMatch", "firstNameMatches",
  "browserFilePresent", "browserFileMimeValid", "browserFileSizeNonempty", "browserFileSizeWithinLimit", "browserFileNameMatches",
  "browserFileBytesMatch", "multipartBodyReencoded", "finalBodyValid"]

function multipartCaptureDiagnosticProjection(lines: readonly string[] | undefined) {
  if (!lines) return { state: "unavailable" as const }
  const records = lines.filter(line => line.startsWith(MULTIPART_CAPTURE_DIAGNOSTIC_PREFIX))
  if (records.length === 0) return { state: "missing" as const }
  if (records.length > 1) return { state: "ambiguous" as const }
  try {
    const row = jsonRecord(JSON.parse(records[0]!.slice(MULTIPART_CAPTURE_DIAGNOSTIC_PREFIX.length)))
    if (!row || Object.keys(row).sort().join(",") !== [...MULTIPART_CAPTURE_BOOLEAN_KEYS, "captureStage", "captureFailureStage", "routeProjection"].sort().join(",")
      || MULTIPART_CAPTURE_BOOLEAN_KEYS.some(key => typeof row[key] !== "boolean")
      || typeof row.captureStage !== "string" || !MULTIPART_CAPTURE_STAGES.includes(row.captureStage)
      || typeof row.captureFailureStage !== "string" || !MULTIPART_CAPTURE_FAILURE_STAGES.includes(row.captureFailureStage)
      || typeof row.routeProjection !== "string" || !MULTIPART_CAPTURE_ROUTE_PROJECTIONS.includes(row.routeProjection)) return { state: "invalid" as const }
    return { state: "observed" as const, captureStage: row.captureStage, captureFailureStage: row.captureFailureStage, routeProjection: row.routeProjection,
      checks: Object.fromEntries(MULTIPART_CAPTURE_BOOLEAN_KEYS.map(key => [key, row[key] === true])) }
  } catch { return { state: "invalid" as const } }
}

function multipartRouteGatePhaseProjection(lines: readonly string[] | undefined) {
  const records = (lines ?? []).filter(line => line.startsWith(MULTIPART_ROUTE_GATE_PHASE_PREFIX))
  if (!records.length) return { state: "unobserved" as const }
  if (records.length > 64) return { state: "invalid" as const }
  const phases = records.map(record => record.slice(MULTIPART_ROUTE_GATE_PHASE_PREFIX.length))
  if (phases.some(phase => !MULTIPART_ROUTE_GATE_PHASES.includes(phase))) return { state: "invalid" as const }
  const seen = new Set(phases)
  return { state: "observed" as const, candidateCount: boundedCount(phases.filter(phase => phase === "candidate_request").length),
    phases: MULTIPART_ROUTE_GATE_PHASES.filter(phase => seen.has(phase)) }
}

function multipartReviewedRunnerProjection(lines: readonly string[] | undefined) {
  const records = (lines ?? []).filter(line => line.startsWith(MULTIPART_RUNNER_PHASE_PREFIX))
  if (records.length > 8) return { state: "invalid" as const }
  const phases = records.map(record => record.slice(MULTIPART_RUNNER_PHASE_PREFIX.length))
  if (phases.some(phase => !MULTIPART_RUNNER_PHASES.includes(phase as typeof MULTIPART_RUNNER_PHASES[number]))) return { state: "invalid" as const }
  const outcomes = phases.filter(phase => phase !== "reviewed_runner_started")
  if (outcomes.length > 1 || phases.filter(phase => phase === "reviewed_runner_started").length > 1) return { state: "invalid" as const }
  return { state: records.length ? "observed" as const : "unobserved" as const,
    outcome: outcomes[0] as typeof MULTIPART_RUNNER_OUTCOMES[number] | undefined ?? "unobserved" as const,
    runnerStarted: phases.includes("reviewed_runner_started") }
}

function multipartApplyJobStateProjection(lines: readonly string[] | undefined) {
  const records = (lines ?? []).filter(line => line.startsWith(MULTIPART_APPLY_JOB_STATE_PREFIX))
  if (!records.length) return { state: "unobserved" as const }
  if (records.length > 1) return { state: "ambiguous" as const }
  const value = records[0]!.slice(MULTIPART_APPLY_JOB_STATE_PREFIX.length)
  return MULTIPART_APPLY_JOB_STATES.includes(value as typeof MULTIPART_APPLY_JOB_STATES[number])
    ? { state: "observed" as const, applyJobState: value as typeof MULTIPART_APPLY_JOB_STATES[number] }
    : { state: "invalid" as const }
}

function multipartApplyJobMatchProjection(lines: readonly string[] | undefined) {
  const records = (lines ?? []).filter(line => line.startsWith(MULTIPART_APPLY_JOB_MATCH_PREFIX))
  if (!records.length) return { state: "unobserved" as const }
  if (records.length > 1) return { state: "ambiguous" as const }
  const value = records[0]!.slice(MULTIPART_APPLY_JOB_MATCH_PREFIX.length)
  return MULTIPART_APPLY_JOB_MATCHES.includes(value as typeof MULTIPART_APPLY_JOB_MATCHES[number])
    ? { state: "observed" as const, applyJobMatch: value as typeof MULTIPART_APPLY_JOB_MATCHES[number] }
    : { state: "invalid" as const }
}

function multipartAttemptFailureWritesProjection(lines: readonly string[] | undefined) {
  const records = (lines ?? []).filter(line => line.startsWith(MULTIPART_ATTEMPT_FAILURE_PREFIX))
  if (!records.length) return { state: "unobserved" as const }
  if (records.length > 8) return { state: "invalid" as const }
  const writes: Array<{ code: typeof MULTIPART_ATTEMPT_FAILURE_CODES[number]; outcome: typeof MULTIPART_ATTEMPT_FAILURE_OUTCOMES[number] }> = []
  for (const line of records) {
    const match = /^(browser_412|browser_manual|browser_failed|stale_artifact|submission_guard_denied|reviewed_submission_invalid|reviewed_submission_adapter_unavailable|provider_invalid_response|other) (row_updated|no_row_updated|multiple_rows_updated|row_count_unavailable)$/.exec(
      line.slice(MULTIPART_ATTEMPT_FAILURE_PREFIX.length))
    if (!match) return { state: "invalid" as const }
    writes.push({ code: match[1] as typeof MULTIPART_ATTEMPT_FAILURE_CODES[number],
      outcome: match[2] as typeof MULTIPART_ATTEMPT_FAILURE_OUTCOMES[number] })
  }
  return { state: "observed" as const, writes }
}

function multipartAttemptFailureOrderProjection(lines: readonly string[] | undefined) {
  if (!lines) return { state: "unavailable" as const }
  const starts = lines.filter(line => line.startsWith(MULTIPART_ATTEMPT_FAILURE_STARTED_PREFIX))
  if (starts.length > 8 || starts.some(line => !MULTIPART_ATTEMPT_FAILURE_CODES.includes(
    line.slice(MULTIPART_ATTEMPT_FAILURE_STARTED_PREFIX.length) as typeof MULTIPART_ATTEMPT_FAILURE_CODES[number]))) return { state: "invalid" as const }
  const commits = lines.filter(line => line.startsWith(MULTIPART_ATTEMPT_FAILURE_PREFIX))
  const committedProjection = multipartAttemptFailureWritesProjection(lines)
  const runnerProjection = multipartReviewedRunnerProjection(lines)
  if (committedProjection.state === "invalid" || runnerProjection.state === "invalid") return { state: "invalid" as const }
  const fenceRequestedIndex = lines.findIndex(line => line === MULTIPART_ROUTE_GATE_PHASE_PREFIX + "fence_requested")
  const markerDenialIndex = lines.findIndex(line => line === MULTIPART_ROUTE_GATE_PHASE_PREFIX + "fence_marker_attempt_state_not_reserved")
  const fenceInactiveIndex = lines.findIndex(line => line === MULTIPART_ROUTE_GATE_PHASE_PREFIX + "fence_inactive")
  if (fenceRequestedIndex < 0 || markerDenialIndex < 0 || fenceInactiveIndex < 0) {
    return { state: starts.length || commits.length ? "fence_unobserved" as const : "unobserved" as const }
  }
  const firstStartIndex = lines.findIndex(line => line.startsWith(MULTIPART_ATTEMPT_FAILURE_STARTED_PREFIX))
  const firstCommitIndex = lines.findIndex(line => line.startsWith(MULTIPART_ATTEMPT_FAILURE_PREFIX))
  const runnerOutcomeIndex = lines.findIndex(line => line.startsWith(MULTIPART_RUNNER_PHASE_PREFIX)
    && MULTIPART_RUNNER_OUTCOMES.includes(line.slice(MULTIPART_RUNNER_PHASE_PREFIX.length) as typeof MULTIPART_RUNNER_OUTCOMES[number]))
  return { state: "observed" as const, failureStartCount: boundedCount(starts.length), failureCommitCount: boundedCount(commits.length),
    committedRowUpdatedCount: committedProjection.state === "observed"
      ? boundedCount(committedProjection.writes.filter(write => write.outcome === "row_updated").length) : "unobserved" as const,
    runnerOutcome: runnerProjection.state === "observed" ? runnerProjection.outcome : "unobserved" as const,
    failureStartedBeforeRunnerOutcome: runnerOutcomeIndex >= 0 && firstStartIndex >= 0 && firstStartIndex < runnerOutcomeIndex,
    failureCommittedBeforeRunnerOutcome: runnerOutcomeIndex >= 0 && firstCommitIndex >= 0 && firstCommitIndex < runnerOutcomeIndex,
    failureStartedBeforeFenceRequest: firstStartIndex >= 0 && firstStartIndex < fenceRequestedIndex,
    failureCommittedBeforeFenceRequest: firstCommitIndex >= 0 && firstCommitIndex < fenceRequestedIndex,
    failureStartedBeforeMarkerDenial: firstStartIndex >= 0 && firstStartIndex < markerDenialIndex,
    failureCommittedBeforeMarkerDenial: firstCommitIndex >= 0 && firstCommitIndex < markerDenialIndex,
    failureStartedBeforeFenceInactive: firstStartIndex >= 0 && firstStartIndex < fenceInactiveIndex,
    failureCommittedBeforeFenceInactive: firstCommitIndex >= 0 && firstCommitIndex < fenceInactiveIndex,
  }
}

type MultipartAttemptTimelineSample = Readonly<{
  stage: typeof MULTIPART_ATTEMPT_TIMELINE_STAGES[number]
  state: typeof MULTIPART_ATTEMPT_STATES[number]
  errorCode: ReturnType<typeof diagnosticSubmissionAttemptErrorCode>
  applyAttemptsMade: typeof MULTIPART_ATTEMPT_COUNT_CATEGORIES[number]
  applyAttemptsStarted: typeof MULTIPART_ATTEMPT_COUNT_CATEGORIES[number]
}>

function multipartAttemptTimelineProjection(value: unknown) {
  if (!Array.isArray(value) || value.length > MULTIPART_ATTEMPT_TIMELINE_LIMIT) return { state: "invalid" as const }
  const samples: MultipartAttemptTimelineSample[] = []
  for (const candidate of value) {
    const row = jsonRecord(candidate)
    if (!row || Object.keys(row).sort().join(",") !== "applyAttemptsMade,applyAttemptsStarted,errorCode,stage,state"
      || typeof row.stage !== "string" || !MULTIPART_ATTEMPT_TIMELINE_STAGES.includes(row.stage as MultipartAttemptTimelineSample["stage"])
      || typeof row.state !== "string" || !MULTIPART_ATTEMPT_STATES.includes(row.state as MultipartAttemptTimelineSample["state"])
      || typeof row.applyAttemptsMade !== "string" || !MULTIPART_ATTEMPT_COUNT_CATEGORIES.includes(row.applyAttemptsMade as MultipartAttemptTimelineSample["applyAttemptsMade"])
      || typeof row.applyAttemptsStarted !== "string" || !MULTIPART_ATTEMPT_COUNT_CATEGORIES.includes(row.applyAttemptsStarted as MultipartAttemptTimelineSample["applyAttemptsStarted"])) {
      return { state: "invalid" as const }
    }
    const errorCode = row.errorCode === null ? null : diagnosticSubmissionAttemptErrorCode(row.errorCode)
    if (row.errorCode !== errorCode) return { state: "invalid" as const }
    samples.push({ stage: row.stage as MultipartAttemptTimelineSample["stage"], state: row.state as MultipartAttemptTimelineSample["state"], errorCode,
      applyAttemptsMade: row.applyAttemptsMade as MultipartAttemptTimelineSample["applyAttemptsMade"],
      applyAttemptsStarted: row.applyAttemptsStarted as MultipartAttemptTimelineSample["applyAttemptsStarted"] })
  }
  return { state: "observed" as const, samples }
}

function watchMultipartAttemptTimeline(child: Child, scope: {
  userId: string; jobId: string; approvalId: string; workerTaskId: string
}) {
  let stopped = false, stage: MultipartAttemptTimelineSample["stage"] = "before_apply"
  let sampler: Promise<void> | null = null, pollPromise: Promise<void> | undefined, readCount = 0
  const pendingStages = new Set<MultipartAttemptTimelineSample["stage"]>()
  const observedPhases = new Set<MultipartAttemptTimelineSample["stage"]>()
  const samples: MultipartAttemptTimelineSample[] = []
  let previous = ""

  const readStage = async (capturedStage: MultipartAttemptTimelineSample["stage"]): Promise<void> => {
      readCount += 1
      let sample: MultipartAttemptTimelineSample
      try {
        const rows = await testDb.$transaction(tx => tx.submissionAttempt.findMany({
          where: { receiptId: scope.approvalId, userId: scope.userId, jobId: scope.jobId },
          take: 2, select: { state: true, errorCode: true },
        }), { maxWait: MULTIPART_ATTEMPT_TIMELINE_READ_TIMEOUT_MS, timeout: MULTIPART_ATTEMPT_TIMELINE_READ_TIMEOUT_MS })
        const row = rows.length === 1 ? rows[0] : undefined
        const state = rows.length === 0 ? "missing" : rows.length > 1 ? "multiple"
          : typeof row?.state === "string" && MULTIPART_ATTEMPT_STATES.includes(row.state as MultipartAttemptTimelineSample["state"])
            ? row.state as MultipartAttemptTimelineSample["state"] : "other"
        const jobEvent = child.lines.map(parseApplyJobActiveEvent).filter(event => event?.jobId === scope.workerTaskId).at(-1)
        const countCategory = (count: number | undefined) => count === undefined ? "unobserved" : count === 0 ? "none" : count === 1 ? "one" : "multiple"
        sample = { stage: capturedStage, state, errorCode: row ? diagnosticSubmissionAttemptErrorCode(row.errorCode) : null,
          applyAttemptsMade: countCategory(jobEvent?.attemptsMade), applyAttemptsStarted: countCategory(jobEvent?.attemptsStarted) }
      } catch {
        sample = { stage: capturedStage, state: "unavailable", errorCode: null,
          applyAttemptsMade: "unobserved", applyAttemptsStarted: "unobserved" }
      }
      const fingerprint = `${sample.stage}|${sample.state}|${sample.errorCode ?? "none"}|${sample.applyAttemptsMade}|${sample.applyAttemptsStarted}`
      if (fingerprint !== previous) { samples.push(sample); previous = fingerprint }
  }

  const ensureSampler = (): Promise<void> => {
    if (sampler) return sampler
    sampler = (async () => {
      while (pendingStages.size > 0 && readCount < MULTIPART_ATTEMPT_TIMELINE_MAX_READS
        && samples.length < MULTIPART_ATTEMPT_TIMELINE_LIMIT) {
        const next = pendingStages.values().next().value as MultipartAttemptTimelineSample["stage"] | undefined
        if (!next) break
        pendingStages.delete(next)
        await readStage(next)
      }
    })().catch(() => undefined).finally(() => {
      sampler = null
      if (pendingStages.size > 0 && readCount < MULTIPART_ATTEMPT_TIMELINE_MAX_READS
        && samples.length < MULTIPART_ATTEMPT_TIMELINE_LIMIT) void ensureSampler()
    })
    return sampler
  }

  const capture = async (capturedStage: MultipartAttemptTimelineSample["stage"]): Promise<void> => {
    if (readCount >= MULTIPART_ATTEMPT_TIMELINE_MAX_READS || samples.length >= MULTIPART_ATTEMPT_TIMELINE_LIMIT) return
    pendingStages.add(capturedStage)
    do { await ensureSampler() }
    while (pendingStages.size > 0 && readCount < MULTIPART_ATTEMPT_TIMELINE_MAX_READS
      && samples.length < MULTIPART_ATTEMPT_TIMELINE_LIMIT)
  }
  const observer = (phase: string) => {
    const next = phase === "candidate_request" ? "candidate_request"
      : phase === "fence_requested" ? "fence_requested" : phase === "fence_inactive" ? "fence_inactive" : null
    if (next && !observedPhases.has(next)) { observedPhases.add(next); stage = next; void capture(next) }
  }
  child.routePhaseObservers.add(observer)
  return {
    async observe(next: MultipartAttemptTimelineSample["stage"]) {
      stage = next
      await capture(next)
    },
    start() {
      if (pollPromise) return
      pollPromise = (async () => {
        for (let polls = 0; !stopped && polls < MULTIPART_ATTEMPT_TIMELINE_MAX_POLLS
          && readCount < MULTIPART_ATTEMPT_TIMELINE_MAX_READS && samples.length < MULTIPART_ATTEMPT_TIMELINE_LIMIT; polls += 1) {
          await delay(15)
          if (stopped) return
          await capture(stage)
        }
      })()
    },
    async stop() {
      stopped = true
      child.routePhaseObservers.delete(observer)
      await pollPromise
      while (sampler) await sampler
      if (pendingStages.size > 0 && readCount < MULTIPART_ATTEMPT_TIMELINE_MAX_READS
        && samples.length < MULTIPART_ATTEMPT_TIMELINE_LIMIT) await ensureSampler()
      await pollPromise
      return multipartAttemptTimelineProjection(samples)
    },
  }
}

function watchMultipartFenceSnapshot(
  child: Child, currentScope: () => Parameters<typeof multipartSubmitFenceSnapshot>[0] | undefined,
) {
  let stopped = false, started = false
  let resolveResult!: (snapshot: Awaited<ReturnType<typeof multipartSubmitFenceSnapshot>> | { state: "unavailable" | "not_observed" }) => void
  const result = new Promise<Awaited<ReturnType<typeof multipartSubmitFenceSnapshot>> | { state: "unavailable" | "not_observed" }>(resolve => {
    resolveResult = resolve
  })
  const capture = async () => {
    if (started) return
    started = true
    while (!stopped && !currentScope()) await delay(1)
    const scope = currentScope()
    if (stopped || !scope) { resolveResult({ state: "not_observed" }); return }
    resolveResult(await multipartSubmitFenceSnapshot(scope).catch(() => ({ state: "unavailable" as const })))
  }
  const observer = (phase: string) => { if (phase === "fence_inactive") void capture() }
  child.routePhaseObservers.add(observer)
  const projection = multipartRouteGatePhaseProjection(child.lines)
  if (projection.state === "observed" && projection.phases.includes("fence_inactive")) void capture()
  return {
    result,
    stop: () => {
      stopped = true
      child.routePhaseObservers.delete(observer)
      if (!started) resolveResult({ state: "not_observed" })
    },
  }
}

function boundedCount(count: number): "none" | "one" | "multiple" { return count === 0 ? "none" : count === 1 ? "one" : "multiple" }

async function multipartSubmitFenceSnapshot(scope: {
  userId: string; sessionId: string; jobId: string; applicationTaskId: string; fillTurnId: string; workerTaskId: string; approvalId: string; constraintHash: string
}) {
  const [tasks, sessions, turns, fillers, approvals, attempts, bindings, browserStarts, startMarkers, artifacts, interrupted] = await testDb.$transaction(
    tx => Promise.all([
      tx.applicationTask.findMany({ where: { id: scope.applicationTaskId, userId: scope.userId, sessionId: scope.sessionId,
        jobId: scope.jobId, fillTurnId: scope.fillTurnId }, take: 2, select: { status: true, checkpoint: true, workerTaskId: true,
          fillTurnSessionId: true, fillTurnUserId: true } }),
      tx.agentSession.findMany({ where: { id: scope.sessionId, userId: scope.userId }, take: 2, select: { status: true } }),
      tx.agentTurn.findMany({ where: { id: scope.fillTurnId, sessionId: scope.sessionId, userId: scope.userId }, take: 2,
        select: { status: true, input: true } }),
      tx.subAgentTask.findMany({ where: { sessionId: scope.sessionId, turnId: scope.fillTurnId, role: "application_filler",
        taskType: "application_fill_for_review" }, take: 2, select: { id: true, attemptCount: true, status: true, leaseOwner: true,
          leaseExpiresAt: true, interruptRequestedAt: true } }),
      tx.agentApproval.findMany({ where: { id: scope.approvalId, userId: scope.userId, sessionId: scope.sessionId,
        turnId: scope.fillTurnId, taskId: scope.applicationTaskId, jobId: scope.jobId, type: "submit_application" }, take: 2,
        select: { status: true, consumedAt: true, decidedAt: true, expiresAt: true, resourceHash: true, scopeHash: true,
          toolCallId: true, payload: true } }),
      tx.submissionAttempt.findMany({ where: { receiptId: scope.approvalId, userId: scope.userId, jobId: scope.jobId }, take: 2,
        select: { state: true, constraintHash: true, artifactHash: true, errorCode: true } }),
      tx.applicationTaskEvent.findMany({ where: { taskId: scope.applicationTaskId, type: "reviewed_material_source_bound" }, take: 2,
        select: { actor: true, data: true } }),
      tx.applicationTaskEvent.findMany({ where: { taskId: scope.applicationTaskId, type: "reviewed_application_fill_browser_started" }, take: 2,
        select: { actor: true, data: true, createdAt: true } }),
      tx.applicationTaskEvent.findMany({ where: { taskId: scope.applicationTaskId, type: "submission_execution_started" }, take: 2,
        select: { actor: true } }),
      tx.agentArtifact.findMany({ where: { id: "application:" + scope.applicationTaskId, userId: scope.userId, jobId: scope.jobId,
        artifactType: "application", lifecycle: "base" }, take: 2, select: { hash: true } }),
      tx.agentEvent.findMany({ where: { sessionId: scope.sessionId, turnId: scope.fillTurnId, type: "turn.interrupted" }, take: 2,
        select: { id: true } }),
    ]),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  )
  const task = tasks[0], session = sessions[0], turn = turns[0], approval = approvals[0], attempt = attempts[0]
  const selection = turn ? parseReviewedApplicationFillSource(turn.input) : { kind: "invalid" as const }
  const sourceBinding = bindings[0] ? jsonRecord(bindings[0].data) : null
  const browserEvent = browserStarts[0]
  const browserBinding = browserStarts.length === 1 && browserEvent?.actor === "worker"
    ? parseReviewedApplicationFillBrowserStartEvent(browserEvent.data) : null
  const approvalPayload = approval ? jsonRecord(approval.payload) : null
  const decidedAt = approval?.decidedAt?.getTime() ?? Number.NaN
  const consumedAt = approval?.consumedAt?.getTime() ?? Number.NaN
  const expiresAt = approval?.expiresAt?.getTime() ?? Number.NaN
  const category = (value: unknown, allowed: readonly string[]) =>
    value == null ? null : typeof value === "string" && allowed.includes(value) ? value : "other"
  const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 100_000 ? value : null
  return {
    consistency: "repeatable_read_best_effort",
    taskRows: boundedCount(tasks.length), taskStatus: category(task?.status, ["filling", "submitted", "failed", "cancelled", "pending"]),
    taskCheckpoint: category(task?.checkpoint, ["browser_active", "form_filled", "submission_authorized", "submission_request_started",
      "submission_uncertain", "submission_verified"]),
    workerTaskMatches: task?.workerTaskId === scope.workerTaskId,
    taskTurnOwnerMatches: task?.fillTurnSessionId === scope.sessionId && task.fillTurnUserId === scope.userId,
    sessionOpen: sessions.length === 1 && !["aborted", "archived", "closed", "completed", "failed", "cancelled"].includes(session?.status ?? "missing"),
    turnOpen: turns.length === 1 && !["interrupted", "cancelled", "completed", "failed"].includes(turn?.status ?? "missing"),
    interruptedEventPresent: interrupted.length > 0,
    selectedSource: selection.kind,
    fillerRows: boundedCount(fillers.length),
    fillerReady: fillers.length === 1 && fillers[0]?.status === "completed" && fillers[0].leaseOwner === null
      && fillers[0].leaseExpiresAt === null && fillers[0].interruptRequestedAt === null,
    browserFillerMatches: fillers.length === 1 && !!browserBinding && fillers[0]?.id === browserBinding.fillerTaskId
      && browserBinding.attemptCount <= (fillers[0]?.attemptCount ?? 0),
    approvalRows: boundedCount(approvals.length),
    approvalStatus: category(approval?.status, ["pending", "approved", "consumed", "rejected", "expired"]),
    approvalConsumed: approvals.length === 1 && approval?.status === "consumed" && approval.consumedAt !== null
      && approval.scopeHash === scope.constraintHash,
    approvalIdentityExact: approvals.length === 1 && approval?.toolCallId === "application-submit:" + scope.applicationTaskId
      && approvalPayload?.applicationTaskId === scope.applicationTaskId && approvalPayload.jobId === scope.jobId,
    approvalWindowValid: approvals.length === 1 && Number.isFinite(decidedAt) && Number.isFinite(consumedAt)
      && Number.isFinite(expiresAt) && decidedAt <= consumedAt && consumedAt < expiresAt,
    attemptRows: boundedCount(attempts.length),
    attemptState: category(attempt?.state, ["reserved", "submitted", "uncertain", "failed", "cancelled"]),
    attemptErrorCode: diagnosticSubmissionAttemptErrorCode(attempt?.errorCode),
    attemptConstraintMatches: attempts.length === 1 && attempt?.constraintHash === scope.constraintHash,
    attemptArtifactMatches: attempts.length === 1 && attempt?.artifactHash === approval?.resourceHash,
    sourceBindingRows: boundedCount(bindings.length),
    sourceBindingExact: bindings.length === 1 && bindings[0]?.actor === "user" && selection.kind === "selected"
      && sourceBinding?.schemaVersion === "agent-harness.v2.reviewed-material-source-binding.v1"
      && typeof sourceBinding.approvalId === "string" && sourceBinding.approvalId.trim() !== ""
      && typeof sourceBinding.reviewTurnId === "string" && sourceBinding.reviewTurnId.trim() !== ""
      && sourceBinding.userId === scope.userId
      && sourceBinding.sessionId === scope.sessionId && sourceBinding.applicationTaskId === scope.applicationTaskId
      && sourceBinding.jobId === scope.jobId && sourceBinding.sourceTurnId === selection.sourceTurnId,
    browserStartRows: boundedCount(browserStarts.length),
    browserStartExact: !!browserBinding && selection.kind === "selected" && browserBinding.userId === scope.userId
      && browserBinding.sessionId === scope.sessionId && browserBinding.fillTurnId === scope.fillTurnId
      && browserBinding.applicationTaskId === scope.applicationTaskId && browserBinding.jobId === scope.jobId
      && browserBinding.proof.sourceTurnId === selection.sourceTurnId,
    browserStartUnderLease: !!browserBinding && !!browserEvent && browserBinding.leaseOwner.length > 0
      && browserEvent.createdAt.getTime() <= Date.parse(browserBinding.leaseExpiresAt),
    startMarkerRows: boundedCount(startMarkers.length), noStartMarker: startMarkers.length === 0,
    applicationArtifactRows: boundedCount(artifacts.length), applicationArtifactHashMatchesApproval: artifacts.length === 1
      && artifacts[0]?.hash === (approval?.resourceHash ? `sha256:${approval.resourceHash}` : null),
  }
}

describe("multipart capture diagnostic projection", () => {
  const diagnostic = { captureThrew: false, captureStage: "multipart_form", captureFailureStage: "none", routeProjection: "length_mismatch", requestBodyBuffer: true, requestBodyNonempty: true,
    requestBodyWithinLimit: true, multipartContentTypeValid: true, identityContentEncoding: true, formParsed: false, formFieldsValid: false,
    filePartPresent: false, fileMimeValid: false, fileSizeNonempty: false, fileSizeWithinLimit: false, fileMetadataValid: false, filePdfMagicValid: false, attachmentNameMatches: false,
    attachmentBytesMatch: false, firstNameMatches: false, browserFilePresent: false, browserFileMimeValid: false, browserFileSizeNonempty: false,
    browserFileSizeWithinLimit: false, browserFileNameMatches: false, browserFileBytesMatch: false, multipartBodyReencoded: false, finalBodyValid: false }

  it("keeps only the fixed capture stage and boolean checks", () => {
    const projected = multipartCaptureDiagnosticProjection([MULTIPART_CAPTURE_DIAGNOSTIC_PREFIX + JSON.stringify(diagnostic)])
    expect(projected).toEqual({ state: "observed", captureStage: "multipart_form", captureFailureStage: "none", routeProjection: "length_mismatch", checks: {
      captureThrew: false, requestBodyBuffer: true, requestBodyNonempty: true, requestBodyWithinLimit: true,
      multipartContentTypeValid: true, identityContentEncoding: true, formParsed: false, formFieldsValid: false,
      filePartPresent: false, fileMimeValid: false, fileSizeNonempty: false, fileSizeWithinLimit: false, fileMetadataValid: false, filePdfMagicValid: false, attachmentNameMatches: false,
      attachmentBytesMatch: false, firstNameMatches: false, browserFilePresent: false, browserFileMimeValid: false, browserFileSizeNonempty: false,
      browserFileSizeWithinLimit: false, browserFileNameMatches: false, browserFileBytesMatch: false, multipartBodyReencoded: false, finalBodyValid: false,
    } })
  })

  it("rejects extra fields, invalid stages, duplicates, and missing records", () => {
    expect(multipartCaptureDiagnosticProjection([])).toEqual({ state: "missing" })
    expect(multipartCaptureDiagnosticProjection(["unrelated child output"])).toEqual({ state: "missing" })
    expect(multipartCaptureDiagnosticProjection([MULTIPART_CAPTURE_DIAGNOSTIC_PREFIX + JSON.stringify({ ...diagnostic, message: "private" })]))
      .toEqual({ state: "invalid" })
    expect(multipartCaptureDiagnosticProjection([MULTIPART_CAPTURE_DIAGNOSTIC_PREFIX + JSON.stringify({ ...diagnostic, captureStage: "private" })]))
      .toEqual({ state: "invalid" })
    expect(multipartCaptureDiagnosticProjection([MULTIPART_CAPTURE_DIAGNOSTIC_PREFIX + JSON.stringify({ ...diagnostic, captureFailureStage: "private" })]))
      .toEqual({ state: "invalid" })
    const line = MULTIPART_CAPTURE_DIAGNOSTIC_PREFIX + JSON.stringify(diagnostic)
    expect(multipartCaptureDiagnosticProjection([line, line])).toEqual({ state: "ambiguous" })
  })
})

describe("multipart route gate phase projection", () => {
  it("keeps the fixed union across a bounded number of observed requests", () => {
    expect(multipartRouteGatePhaseProjection([
      `${MULTIPART_ROUTE_GATE_PHASE_PREFIX}candidate_request`,
      `${MULTIPART_ROUTE_GATE_PHASE_PREFIX}fence_inactive`,
      `${MULTIPART_ROUTE_GATE_PHASE_PREFIX}candidate_request`,
      `${MULTIPART_ROUTE_GATE_PHASE_PREFIX}verification_accepted`,
      `${MULTIPART_ROUTE_GATE_PHASE_PREFIX}release_invoked`,
    ])).toEqual({ state: "observed", candidateCount: "multiple",
      phases: ["candidate_request", "verification_accepted", "fence_inactive", "release_invoked"] })
    expect(multipartRouteGatePhaseProjection([])).toEqual({ state: "unobserved" })
    expect(multipartRouteGatePhaseProjection([`${MULTIPART_ROUTE_GATE_PHASE_PREFIX}private_input`])).toEqual({ state: "invalid" })
    expect(multipartRouteGatePhaseProjection(Array.from({ length: 65 }, () => `${MULTIPART_ROUTE_GATE_PHASE_PREFIX}fence_inactive`)))
      .toEqual({ state: "invalid" })
  })
})

describe("multipart reviewed runner projection", () => {
  it("keeps only the fixed runner outcome phases and route-work presence", () => {
    expect(multipartReviewedRunnerProjection([
      `${MULTIPART_RUNNER_PHASE_PREFIX}reviewed_runner_started`,
      `${MULTIPART_RUNNER_PHASE_PREFIX}reviewed_runner_returned_route_work_present`,
    ])).toEqual({ state: "observed", outcome: "reviewed_runner_returned_route_work_present", runnerStarted: true })
    expect(multipartReviewedRunnerProjection([])).toEqual({ state: "unobserved", outcome: "unobserved", runnerStarted: false })
    expect(multipartReviewedRunnerProjection([`${MULTIPART_RUNNER_PHASE_PREFIX}private_input`])).toEqual({ state: "invalid" })
    expect(multipartReviewedRunnerProjection([
      `${MULTIPART_RUNNER_PHASE_PREFIX}reviewed_runner_started`, `${MULTIPART_RUNNER_PHASE_PREFIX}reviewed_runner_started`,
    ])).toEqual({ state: "invalid" })
  })
})

describe("multipart Apply job state projection", () => {
  it("keeps one fixed synthetic-job state and rejects missing, duplicate, or arbitrary output", () => {
    const line = `${MULTIPART_APPLY_JOB_STATE_PREFIX}failed_before_fence`
    expect(multipartApplyJobStateProjection([line])).toEqual({ state: "observed", applyJobState: "failed_before_fence" })
    expect(multipartApplyJobStateProjection([])).toEqual({ state: "unobserved" })
    expect(multipartApplyJobStateProjection([line, line])).toEqual({ state: "ambiguous" })
    expect(multipartApplyJobStateProjection([`${MULTIPART_APPLY_JOB_STATE_PREFIX}active private`])).toEqual({ state: "invalid" })
    expect(multipartApplyJobStateProjection(["unrelated child output"])).toEqual({ state: "unobserved" })
  })

  it("keeps only the fixed scoped-task match enum and rejects unknown output", () => {
    for (const applyJobMatch of MULTIPART_APPLY_JOB_MATCHES) {
      expect(multipartApplyJobMatchProjection([`${MULTIPART_APPLY_JOB_MATCH_PREFIX}${applyJobMatch}`]))
        .toEqual({ state: "observed", applyJobMatch })
    }
    expect(multipartApplyJobMatchProjection([])).toEqual({ state: "unobserved" })
    expect(multipartApplyJobMatchProjection([`${MULTIPART_APPLY_JOB_MATCH_PREFIX}exact_worker_task private`]))
      .toEqual({ state: "invalid" })
  })
})

describe("multipart committed failure-write projection", () => {
  it("distinguishes an actual row transition from a committed zero-row update", () => {
    expect(multipartAttemptFailureWritesProjection([
      `${MULTIPART_ATTEMPT_FAILURE_PREFIX}browser_manual row_updated`,
      `${MULTIPART_ATTEMPT_FAILURE_PREFIX}browser_failed no_row_updated`,
      `${MULTIPART_ATTEMPT_FAILURE_PREFIX}other multiple_rows_updated`,
      `${MULTIPART_ATTEMPT_FAILURE_PREFIX}provider_invalid_response row_count_unavailable`,
    ])).toEqual({ state: "observed", writes: [
      { code: "browser_manual", outcome: "row_updated" },
      { code: "browser_failed", outcome: "no_row_updated" },
      { code: "other", outcome: "multiple_rows_updated" },
      { code: "provider_invalid_response", outcome: "row_count_unavailable" },
    ] })
    expect(multipartAttemptFailureWritesProjection([])).toEqual({ state: "unobserved" })
    expect(multipartAttemptFailureWritesProjection([`${MULTIPART_ATTEMPT_FAILURE_PREFIX}browser_manual private`]))
      .toEqual({ state: "invalid" })
    expect(multipartAttemptFailureWritesProjection(Array.from({ length: 9 }, () =>
      `${MULTIPART_ATTEMPT_FAILURE_PREFIX}browser_manual row_updated`))).toEqual({ state: "invalid" })
  })
})

describe("multipart failure-write ordering projection", () => {
  it("keeps only bounded write counts and order around the exact fence denial", () => {
    const start = `${MULTIPART_ATTEMPT_FAILURE_STARTED_PREFIX}browser_manual`
    const commit = `${MULTIPART_ATTEMPT_FAILURE_PREFIX}browser_manual row_updated`
    const runnerStarted = `${MULTIPART_RUNNER_PHASE_PREFIX}reviewed_runner_started`
    const runnerReturned = `${MULTIPART_RUNNER_PHASE_PREFIX}reviewed_runner_returned_route_work_absent`
    const runnerThrew = `${MULTIPART_RUNNER_PHASE_PREFIX}reviewed_runner_threw_route_work_present`
    const requested = `${MULTIPART_ROUTE_GATE_PHASE_PREFIX}fence_requested`
    const denied = `${MULTIPART_ROUTE_GATE_PHASE_PREFIX}fence_marker_attempt_state_not_reserved`
    const inactive = `${MULTIPART_ROUTE_GATE_PHASE_PREFIX}fence_inactive`
    expect(multipartAttemptFailureOrderProjection([runnerStarted, requested, start, commit, runnerReturned, denied, inactive])).toEqual({
      state: "observed", failureStartCount: "one", failureCommitCount: "one", committedRowUpdatedCount: "one",
      runnerOutcome: "reviewed_runner_returned_route_work_absent", failureStartedBeforeRunnerOutcome: true,
      failureCommittedBeforeRunnerOutcome: true,
      failureStartedBeforeFenceRequest: false, failureCommittedBeforeFenceRequest: false,
      failureStartedBeforeMarkerDenial: true, failureCommittedBeforeMarkerDenial: true,
      failureStartedBeforeFenceInactive: true, failureCommittedBeforeFenceInactive: true,
    })
    expect(multipartAttemptFailureOrderProjection([requested, runnerStarted, runnerReturned, start, denied, commit, inactive])).toEqual({
      state: "observed", failureStartCount: "one", failureCommitCount: "one", committedRowUpdatedCount: "one",
      runnerOutcome: "reviewed_runner_returned_route_work_absent", failureStartedBeforeRunnerOutcome: false,
      failureCommittedBeforeRunnerOutcome: false,
      failureStartedBeforeFenceRequest: false, failureCommittedBeforeFenceRequest: false,
      failureStartedBeforeMarkerDenial: true, failureCommittedBeforeMarkerDenial: false,
      failureStartedBeforeFenceInactive: true, failureCommittedBeforeFenceInactive: true,
    })
    expect(multipartAttemptFailureOrderProjection([requested, denied, runnerStarted, start, inactive, runnerThrew, commit])).toEqual({
      state: "observed", failureStartCount: "one", failureCommitCount: "one", committedRowUpdatedCount: "one",
      runnerOutcome: "reviewed_runner_threw_route_work_present", failureStartedBeforeRunnerOutcome: true,
      failureCommittedBeforeRunnerOutcome: false,
      failureStartedBeforeFenceRequest: false, failureCommittedBeforeFenceRequest: false,
      failureStartedBeforeMarkerDenial: false, failureCommittedBeforeMarkerDenial: false,
      failureStartedBeforeFenceInactive: true, failureCommittedBeforeFenceInactive: false,
    })
    expect(multipartAttemptFailureOrderProjection([start])).toEqual({ state: "fence_unobserved" })
    expect(multipartAttemptFailureOrderProjection([])).toEqual({ state: "unobserved" })
    expect(multipartAttemptFailureOrderProjection([`${MULTIPART_ATTEMPT_FAILURE_STARTED_PREFIX}private`])).toEqual({ state: "invalid" })
    expect(multipartAttemptFailureOrderProjection(Array.from({ length: 9 }, () => start))).toEqual({ state: "invalid" })
  })
})

describe("multipart submission-attempt timeline projection", () => {
  it("keeps only bounded stage, state, and error-code enums", () => {
    expect(multipartAttemptTimelineProjection([
      { stage: "before_apply", state: "missing", errorCode: null, applyAttemptsMade: "unobserved", applyAttemptsStarted: "unobserved" },
      { stage: "apply_active", state: "reserved", errorCode: null, applyAttemptsMade: "none", applyAttemptsStarted: "one" },
      { stage: "fence_inactive", state: "failed", errorCode: "browser_manual", applyAttemptsMade: "one", applyAttemptsStarted: "multiple" },
    ])).toEqual({ state: "observed", samples: [
      { stage: "before_apply", state: "missing", errorCode: null, applyAttemptsMade: "unobserved", applyAttemptsStarted: "unobserved" },
      { stage: "apply_active", state: "reserved", errorCode: null, applyAttemptsMade: "none", applyAttemptsStarted: "one" },
      { stage: "fence_inactive", state: "failed", errorCode: "browser_manual", applyAttemptsMade: "one", applyAttemptsStarted: "multiple" },
    ] })
  })

  it("rejects private fields, arbitrary values, and oversized timelines", () => {
    const sample = { stage: "fence_requested", state: "failed", errorCode: "browser_manual",
      applyAttemptsMade: "none", applyAttemptsStarted: "one" }
    expect(multipartAttemptTimelineProjection([{ ...sample, message: "private" }]))
      .toEqual({ state: "invalid" })
    expect(multipartAttemptTimelineProjection([{ ...sample, stage: "private" }]))
      .toEqual({ state: "invalid" })
    expect(multipartAttemptTimelineProjection([{ ...sample, errorCode: "private" }]))
      .toEqual({ state: "invalid" })
    expect(multipartAttemptTimelineProjection([{ ...sample, applyAttemptsMade: "exact id" }])).toEqual({ state: "invalid" })
    expect(multipartAttemptTimelineProjection(Array.from({ length: MULTIPART_ATTEMPT_TIMELINE_LIMIT + 1 }, () =>
      ({ ...sample, state: "reserved", errorCode: null }))))
      .toEqual({ state: "invalid" })
  })
})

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
  if (typeof status !== "string") return { state: "invalid" as const }
  if (MULTIPART_LEASE_RESULTS.includes(status) && reasonCode === undefined) {
    return { state: "exact" as const, status, reasonCode: null }
  }
  if (typeof reasonCode === "string" && Object.hasOwn(MULTIPART_QUEUE_RESULT_REASONS, status)
    && (MULTIPART_QUEUE_RESULT_REASONS[status as keyof typeof MULTIPART_QUEUE_RESULT_REASONS] as readonly string[]).includes(reasonCode)) {
    return { state: "exact" as const, status, reasonCode }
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
  }, Date.now() + 2_000).catch(() => MULTIPART_WAKE_UNAVAILABLE)
}

type MultipartWakeDiagnostic = Awaited<ReturnType<typeof captureMultipartWakeDiagnostic>>

async function startReviewedSource(label: "positive" | "denied" | "multipart" | "pre-intent" | "post-intent"): Promise<ReviewedScenario> {
  const candidate = label === "multipart" ? multipartCandidate
    : label === "pre-intent" ? preIntentCandidate : label === "post-intent" ? postIntentCandidate : undefined
  const { userId, id: resumeId } = await seedCandidate(candidate)
  if (!worker || exited(worker)) {
    if (label === "pre-intent") throw new Error("reviewed_pre_intent_worker_inactive")
    if (label === "post-intent") throw new Error("reviewed_post_intent_worker_inactive")
    worker = spawnFixture("worker")
    await waitLine(worker, "WORKER_READY", 90_000)
  }
  const scope = { userId, jobId: `full-loop-reviewed-job-${runId}-${label}`, sessionId: `full-loop-reviewed-session-${runId}-${label}` }
  reviewedScopes.push(scope)
  await testDb.job.create({ data: {
    id: scope.jobId, userId, company: "ApplyMate Synthetic Fixture Employer", role: "Software Engineer", location: "Dublin",
    url: label === "multipart" ? reviewedMultipartDestination : reviewedDestination,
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
    turnQueue = new Queue("agent-turns", { connection: { host: "127.0.0.1", port: 6379, db: 15 } })
    subagentQueue = new Queue("agent-subagents", { connection: { host: "127.0.0.1", port: 6379, db: 15 } })
    await testDb.$connect()
    dbConnected = true
    await startReviewedBridge()
    site = spawnFixture("site")
    await waitLine(site, "FIXTURE_READY")
    worker = spawnFixture("worker")
    await waitLine(worker, "WORKER_READY", 90_000)
  }, 120_000)

  afterAll(async () => {
    let cleanupError: unknown
    try { await stopFixture(worker) } catch (error) { cleanupError = error }
    try { await stopFixture(site) } catch (error) { cleanupError ??= error }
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
    expect((await requestFixtureStats()).submitCount).toBe(1)
  }, 300_000)

  async function witnessReviewedFill(label: "positive" | "multipart" | "pre-intent" | "post-intent",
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
    expect(session.status).toBe("waiting_for_user")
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

  async function assertReviewedApprovedFillTerminal(fill: ReviewedFillWitness, rootTaskId: string, pendingLeaseVersion: number,
    before: Awaited<ReturnType<typeof readReviewedFillHistory>>, order: "pre_intent" | "post_intent" | "settled" = "pre_intent",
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
    catch { throw new Error("reviewed_" + order + "_final_receipt_invalid") }
    const itemContent = jsonRecord(item.content), response = jsonString(final, "response")
    const expectedEvidence = order === "settled" ? "approved-application-submit-settled" : "approved-application-fill-completed"
    expect(final?.schemaVersion === "agent-harness.v2.final" && final.completed === true && final.terminalReason === "goal_satisfied"
      && final.stepCount === stepCount && final.toolCallCount === rootResult?.toolCallCount
      && isDeepStrictEqual(final.evidenceRefs, [expectedEvidence])
      && response?.startsWith("Task-reported results:") === true
      && (order === "settled" ? response.endsWith("ApplyMate's durable records verify that this application was submitted. Employer receipt is not confirmed.")
        && !response.includes("Prepared materials do not confirm that an application was submitted")
        : !response.includes("ApplyMate's durable records verify that this application was submitted"))
      && itemContent?.text === response
      && isDeepStrictEqual(itemContent?.final, final), "grounded Fill receipt matches the persisted final Item").toBe(true)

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
        if (!submissionBaseline || stats.submitCount !== submissionBaseline.submitCount || stats.reviewedSubmitCount !== 0
          || stats.reviewedReceiverRequestCount !== 0 || stats.deniedBrowserWriteCount !== submissionBaseline.deniedBrowserWriteCount
          || stats.blocked.length !== 0) throw new Error("reviewed_pre_intent_submit_request_unverified")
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
    if (stats.submitCount !== baseline.submitCount || stats.reviewedSubmitCount !== 0 || stats.reviewedReceiverRequestCount !== 0
      || stats.reviewedReceiverAcceptedCount !== 0 || stats.reviewedReceiverReceiptCount !== 0
      || stats.deniedBrowserWriteCount !== baseline.deniedBrowserWriteCount || stats.blocked.length !== 0) {
      throw new Error("reviewed_post_intent_submission_unverified")
    }
  }

  it("completes the original reviewed Fill after its approved submit intent is parked in a running Session", async () => {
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
    let postIntentWorker: Child | undefined
    let baseline: FixtureStats | undefined
    let failure: string | undefined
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
      const { userId, sessionId, fillTurnId, approvalId, fillerTaskId, fillerAttemptCount } = fill
      const waitItemId = "agent-wait:approval:" + approvalId
      const pending = await pollReviewed("reviewed_post_intent_waiting_fill_missing", () => testDb.agentTurn.findFirst({
        where: { id: fillTurnId, userId, sessionId, executionMode: "canonical_task_graph", status: "waiting_for_approval",
          leaseOwnerId: null, leaseExpiresAt: null, finalResponse: null },
        select: { rootTaskId: true, leaseVersion: true },
      }), 30_000)
      const { rootTaskId } = pending
      if (!rootTaskId) throw new Error("reviewed_post_intent_original_root_missing")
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
      await pollReviewed("reviewed_post_intent_wake_not_parked", async () => {
        const { turn, wakeup, dispatch, queue: turnJob } = await reviewedWakeupCheckpoint(userId, sessionId, fillTurnId, waitItemId)
        const nextRevision = wakeup?.nextRevision
        return turn?.status === "queued" && turn.leaseVersion === pending.leaseVersion && !turn.leased
          && wakeup?.eventCount === 1 && typeof nextRevision === "number" && turn.revision === nextRevision + 1
          && wakeup.outbox?.published && wakeup.outbox.lastError === null && dispatch?.published && dispatch.lastError === null
          && turnJob?.paused && turnJob.exactJob && (turnJob.state === "waiting" || turnJob.state === "paused")
          && turnJob.attemptsStarted === 0 && turnJob.attemptsMade === 0 ? true : null
      }, 30_000)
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

      stage = "terminal"
      await queueOperationBeforeDeadline(turns, () => turns.resume(), Date.now() + 10_000)
      await assertReviewedApprovedFillTerminal(fill, rootTaskId, pending.leaseVersion, before, "post_intent")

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
      if (fill && (stage === "parked" || stage === "terminal")) {
        const { userId, sessionId, fillTurnId, approvalId } = fill
        const safeCheckpoint = await beforeDeadline(
          () => reviewedWakeupCheckpoint(userId, sessionId, fillTurnId, "agent-wait:approval:" + approvalId), Date.now() + 2_000,
        ).catch(() => ({ snapshotAvailable: false }))
        failure += "; safe checkpoint=" + JSON.stringify(safeCheckpoint)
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

  let reviewedBrowserContained = false
  async function witnessBrowserContainment() {
    if (!site?.stdin) throw new Error("reviewed_browser_containment_site_unavailable")
    const before = await requestFixtureStats()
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
      expect(await requestFixtureStats()).toMatchObject({ reviewedBrowserWritesSealed: true, deniedBrowserWriteCount: 1,
        reviewedReceiverRequestCount: 0, submitCount: before.submitCount, reviewedSubmitCount: before.reviewedSubmitCount, blocked: [] })
      reviewedBrowserContained = true
    } finally { await stopFixture(probe) }
  }

  it("denies an unrouted native reviewed POST at the browser front door", witnessBrowserContainment, 90_000)

  it("requires the actual native multipart attachment before one protected submission and receipt", async ({ onTestFinished }) => {
    if (!reviewedBrowserContained) await witnessBrowserContainment()
    const receiver = site, receiverCommands = receiver?.stdin
    if (!receiver || !receiverCommands || !turnQueue) throw new Error("reviewed_multipart_receiver_unavailable")
    await stopFixture(worker)
    const fillWorker = spawnFixture("worker", "pre-intent", multipartCandidate.userId)
    worker = fillWorker
    await waitLine(fillWorker, "WORKER_READY", 90_000)
    const { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId, artifactHash, fillerTaskId, fillerAttemptCount } =
      await witnessReviewedFill("multipart", onTestFinished)
    await stopFixture(fillWorker)
    const submitWorker = spawnFixture("reviewed-settled-multipart-worker")
    worker = submitWorker
    const submitWorkerCommands = submitWorker.stdin
    if (!submitWorkerCommands) throw new Error("reviewed_multipart_worker_command_unavailable")
    await waitLine(submitWorker, "WORKER_READY", 90_000)
    submitWorkerCommands.write("start-reviewed-wakeups\n")
    await waitLine(submitWorker, "REVIEWED_WAKEUP_CONSUMER_READY")
    const fillScope = { id: fillTurnId, userId, sessionId }
    const turns = turnQueue, initialTurnQueuePaused = await turns.isPaused()
    if (initialTurnQueuePaused) throw new Error("reviewed_multipart_turn_queue_already_paused")
    let turnQueuePaused = false, restartWorker: Child | undefined
    let fenceSnapshotObserver: ReturnType<typeof watchMultipartFenceSnapshot> | undefined
    let attemptTimelineObserver: ReturnType<typeof watchMultipartAttemptTimeline> | undefined
    let fenceSnapshotScope: Parameters<typeof multipartSubmitFenceSnapshot>[0] | undefined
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
      const before = await readReviewedFillHistory({ sessionId, turnId: fillTurnId })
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
      const pendingApproval = await testDb.agentApproval.findUniqueOrThrow({ where: { id: approvalId }, select: { scopeHash: true } })
      if (!isApprovalHash(pendingApproval.scopeHash)) throw new Error("reviewed_multipart_submit_scope_hash_unavailable")
      const approve = () => POST(apiRequest(actionPath, token, "POST", {
        type: "approval_response", approvalId, decision: "approved", receiptNonce: nonce,
      }), { params: Promise.resolve({ id: sessionId }) })
      const observationScope = JSON.stringify({ userId, sessionId, fillTurnId, applicationTaskId, rootTaskId, approvalId })
      submitWorkerCommands.write(`arm-reviewed-multipart-runtime-observation ${observationScope}\n`)
      await waitLine(submitWorker, "REVIEWED_MULTIPART_RUNTIME_OBSERVATION_ARMED")
      expect(submitWorker.lines.includes("REVIEWED_MULTIPART_RUNTIME_OBSERVATION_ARMED")).toBe(true)
      expect(submitWorker.lines.includes("APPLY_WORKER_AVAILABLE")).toBe(false)
      turnQueuePaused = true
      await turns.pause()
      expect(await turns.isPaused()).toBe(true)
      const approvalResponse = await approve()
      expect(approvalResponse.status).toBe(200)
      const dispatches = await testDb.agentOutbox.findMany({ where: { topic: "application.submit.dispatch", aggregateId: sessionId } })
      expect(dispatches).toHaveLength(1)
      const dispatch = dispatches[0]!, workerTaskId = jsonString(dispatch.payload, "workerTaskId"), constraintHash = jsonString(dispatch.payload, "constraintHash")
      if (!workerTaskId || !constraintHash || constraintHash !== pendingApproval.scopeHash) throw new Error("reviewed_multipart_submit_dispatch_scope_invalid")
      expect(dispatch.payload).toMatchObject({ userId, sessionId, jobId, applicationTaskId, fillTurnId, receiptId: approvalId, workerTaskId, constraintHash })
      const settledSubmitScope = JSON.stringify({ userId, sessionId, jobId, fillTurnId, applicationTaskId, approvalId,
        constraintHash, rootTaskId, workerTaskId })
      submitWorkerCommands.write(`arm-reviewed-settled-multipart ${settledSubmitScope}\n`)
      await waitLine(submitWorker, "REVIEWED_MULTIPART_SETTLED_TRANSPORT_ARMED")
      fenceSnapshotScope = {
        userId, sessionId, jobId, applicationTaskId, fillTurnId, workerTaskId, approvalId, constraintHash,
      }
      fenceSnapshotObserver = watchMultipartFenceSnapshot(submitWorker, () => fenceSnapshotScope)
      attemptTimelineObserver = watchMultipartAttemptTimeline(submitWorker, { userId, jobId, approvalId, workerTaskId })
      await attemptTimelineObserver.observe("before_apply")
      attemptTimelineObserver.start()
      submitWorkerCommands.write("start-reviewed-multipart-apply\n")
      await waitLine(submitWorker, "APPLY_WORKER_AVAILABLE")
      await attemptTimelineObserver.observe("apply_active")

      receiverCommands.write("arm-reviewed-multipart-receiver\n")
      await waitLine(receiver, "REVIEWED_MULTIPART_RECEIVER_ARMED")

      const capture = await waitLine(submitWorker, "REVIEWED_MULTIPART_CAPTURE", 60_000)
      if (capture !== "REVIEWED_MULTIPART_CAPTURE bound") {
        await waitLine(submitWorker, "REVIEWED_MULTIPART_CAPTURE_DIAGNOSTIC", 2_000).catch(() => undefined)
        const stats = await requestFixtureStats(), resumeInput = [...stats.browserTrace].reverse().find(value => value.startsWith("resume_input_")) ?? "resume_input_unobserved"
        throw new Error(`Reviewed multipart capture was not bound: ${JSON.stringify(multipartCaptureDiagnosticProjection(submitWorker.lines))}; ${resumeInput}`)
      }
      await attemptTimelineObserver.observe("capture_bound")
      const receiverAccepted = await waitLine(receiver, "REVIEWED_MULTIPART_RECEIVER_ACCEPTED", 30_000).catch(() => undefined)
      if (!receiverAccepted) {
        const prefix = "REVIEWED_MULTIPART_RECEIVER_DENIED "
        const categories = receiver.lines.filter(line => line.startsWith(prefix)).map(line => line.slice(prefix.length))
          .filter(category => ["route", "headers", "body", "attachment"].includes(category))
        const releasePrefix = "REVIEWED_MULTIPART_RELEASE_OUTCOME "
        const releases = submitWorker.lines.filter(line => line.startsWith(releasePrefix)).map(line => line.slice(releasePrefix.length))
          .filter(outcome => ["started", "uncertain", "not_started"].includes(outcome))
        const releasePhasePrefix = "REVIEWED_MULTIPART_RELEASE_PHASE "
        const releasePhases = submitWorker.lines.filter(line => line.startsWith(releasePhasePrefix)).map(line => line.slice(releasePhasePrefix.length))
          .filter(phase => ["entered", "request_created", "socket_assigned", "tls_authorized", "tls_denied", "body_flushed", "request_error"].includes(phase))
        const receiverPhasePrefix = "REVIEWED_MULTIPART_RECEIVER_PHASE "
        const receiverPhases = receiver.lines.filter(line => line.startsWith(receiverPhasePrefix)).map(line => line.slice(receiverPhasePrefix.length))
          .filter(phase => ["seen", "error"].includes(phase))
        const captureProjection = multipartCaptureDiagnosticProjection(submitWorker.lines)
        const routeGateProjection = multipartRouteGatePhaseProjection(submitWorker.lines)
        const fenceSnapshot = routeGateProjection.state === "observed" && routeGateProjection.phases.includes("fence_inactive")
          ? await fenceSnapshotObserver?.result ?? { state: "unavailable" as const }
          : { state: "not_applicable" as const }
        const applyJobState = routeGateProjection.state === "observed" && routeGateProjection.phases.includes("fence_inactive")
          ? multipartApplyJobStateProjection(submitWorker.lines)
          : { state: "not_applicable" as const }
        const applyJobMatch = routeGateProjection.state === "observed" && routeGateProjection.phases.includes("fence_inactive")
          ? multipartApplyJobMatchProjection(submitWorker.lines)
          : { state: "not_applicable" as const }
        const attemptTimeline = await attemptTimelineObserver?.stop() ?? { state: "unavailable" as const }
        const failureWrites = multipartAttemptFailureWritesProjection(submitWorker.lines)
        const failureOrder = multipartAttemptFailureOrderProjection(submitWorker.lines)
        throw new Error(`Reviewed multipart receiver did not accept: ${categories.at(-1) ?? "no_receiver_outcome"}; `
          + `release=${releases.at(-1) ?? "unobserved"}; releasePhases=${JSON.stringify(releasePhases)}; `
          + `receiverPhases=${JSON.stringify(receiverPhases)}; capture=${JSON.stringify(captureProjection)}; `
          + `routeGate=${JSON.stringify(routeGateProjection)}; applyJob=${JSON.stringify(applyJobState)}; applyJobMatch=${JSON.stringify(applyJobMatch)}; `
          + `fenceSnapshot=${JSON.stringify(fenceSnapshot)}; attemptTimeline=${JSON.stringify(attemptTimeline)}; failureOrder=${JSON.stringify(failureOrder)}; `
          + `attemptFailureWrites=${JSON.stringify(failureWrites)}`)
      }
      const routeGateProjection = multipartRouteGatePhaseProjection(submitWorker.lines)
      expect(routeGateProjection.state).toBe("observed")
      if (routeGateProjection.state !== "observed") throw new Error("reviewed_multipart_route_gate_unobserved")
      expect(routeGateProjection.phases).toContain("release_invoked")
      await Promise.all([waitLine(submitWorker, "REVIEWED_MULTIPART_START_ACKNOWLEDGED"), waitLine(submitWorker, "REVIEWED_MULTIPART_RECEIPT_OBSERVING")])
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

      const terminalIdentity = { taskId: applicationTaskId, userId, jobId, sessionId, fillTurnId, workerTaskId, approvalId, constraintHash }
      try {
        await waitForSubmissionTerminalProof(terminalIdentity)
      } catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith("Timed out waiting for one exact Worker submission terminal proof")) throw error
        const terminalWait = await readMultipartSubmissionTerminalWaitProjection(terminalIdentity, submitWorker, attemptTimelineObserver)
        throw new Error(`reviewed_multipart_terminal_proof_timeout; projection=${JSON.stringify(terminalWait)}`)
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
      expect(attempt).toMatchObject({ state: "submitted", responseRef: `application:${applicationTaskId}`, errorCode: null })
      expect(terminalTask).toMatchObject({ status: "submitted", checkpoint: "submission_verified", workerTaskId, fillTurnId })
      const starts = await testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId,
        type: "submission_execution_started", actor: "worker" }, select: { data: true } })
      expect(starts).toEqual([{ data: expect.objectContaining({ applicationTaskId, userId, jobId, sessionId,
        fillTurnId, workerTaskId, approvalId, constraintHash }) }])
      const { isReplayableSubmitState } = await import("@/lib/apply-queue-client")
      const replay = await approve()
      expect(replay.status).toBe(isReplayableSubmitState(terminalTask.status, terminalTask.checkpoint) ? 200 : 409)
      if (replay.status === 200) expect(await jsonResponse(replay)).toMatchObject({ queued: true, taskId: workerTaskId, duplicate: true })
      expect(await testDb.agentOutbox.count({ where: { topic: "application.submit.dispatch", aggregateId: sessionId } })).toBe(1)
      expect(await requestFixtureStats()).toMatchObject({ reviewedSubmitCount: 0, blocked: [], reviewedReceiverRequestCount: 1,
        reviewedReceiverAcceptedCount: 1, reviewedReceiverReceiptCount: 1 })

      const held = await pollReviewed("reviewed_settled_wakeup_not_parked", async () => {
        const checkpoint = await reviewedWakeupCheckpoint(userId, sessionId, fillTurnId, "agent-wait:approval:" + approvalId)
        return checkpoint.turn?.status === "queued" && checkpoint.turn.leaseVersion === pendingFill.leaseVersion
          && !checkpoint.turn.leased && checkpoint.wakeup?.eventCount === 1 && checkpoint.wakeup?.outbox?.published
          && checkpoint.dispatch?.published && checkpoint.queue.paused && checkpoint.queue.exactJob
          && (checkpoint.queue.state === "waiting" || checkpoint.queue.state === "paused")
          && checkpoint.queue.attemptsStarted === 0 && checkpoint.queue.attemptsMade === 0 ? checkpoint : null
      }, 30_000)
      const dispatchAfterWake = await testDb.agentOutbox.findUniqueOrThrow({ where: { idempotencyKey: `turn-dispatch:${fillTurnId}` },
        select: { attemptCount: true, publishedAt: true } })
      const generation = held.queue.generation
      const resumedJobId = generation === null ? null : `agent-turn-${Buffer.from(fillTurnId, "utf8").toString("base64url")}-${generation}`
      if (!resumedJobId || generation !== dispatchAfterWake.attemptCount - 1 || !dispatchAfterWake.publishedAt) {
        throw new Error("reviewed_settled_dispatch_generation_invalid")
      }
      const parkedJob = await turns.getJob(resumedJobId)
      expect(parkedJob?.id).toBe(resumedJobId)
      expect(await parkedJob?.getState()).toMatch(/^(waiting|paused)$/)
      expect(parkedJob?.attemptsStarted).toBe(0)
      expect(await requestFixtureStats()).toMatchObject({ reviewedReceiverRequestCount: 1, reviewedReceiverAcceptedCount: 1,
        reviewedReceiverReceiptCount: 1, reviewedSubmitCount: 0, blocked: [] })

      const readSettledSnapshot = async () => {
        const [session, turn, root, history, items, receipts, task, attemptRow, approvalRow] = await Promise.all([
          testDb.agentSession.findUniqueOrThrow({ where: { id: sessionId }, select: { status: true } }),
          testDb.agentTurn.findUniqueOrThrow({ where: { id: fillTurnId }, select: { status: true, revision: true, leaseVersion: true,
            leaseOwnerId: true, leaseExpiresAt: true, rootTaskId: true, finalResponse: true, completedAt: true } }),
          testDb.subAgentTask.findUniqueOrThrow({ where: { id: rootTaskId }, select: { status: true, result: true, completedAt: true,
            leaseOwner: true, leaseExpiresAt: true } }),
          readReviewedFillHistory({ sessionId, turnId: fillTurnId }),
          testDb.agentItem.findMany({ where: { sessionId, turnId: fillTurnId, status: "completed", type: "agent_message", phase: "final_answer" },
            orderBy: { revision: "asc" }, select: { id: true, taskId: true, stepId: true, revision: true, content: true, completedAt: true } }),
          testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId, type: { in: ["submission_execution_started", "submission_terminal_observed"] } },
            orderBy: { createdAt: "asc" }, select: { type: true, actor: true, data: true } }),
          testDb.applicationTask.findUniqueOrThrow({ where: { id: applicationTaskId }, select: { status: true, checkpoint: true, workerTaskId: true,
            fillTurnId: true, updatedAt: true } }),
          testDb.submissionAttempt.findUniqueOrThrow({ where: { receiptId: approvalId } }),
          testDb.agentApproval.findUniqueOrThrow({ where: { id: approvalId }, select: { status: true, consumedAt: true, resourceHash: true } }),
        ])
        return { session, turn, root, history, items, receipts, task, attemptRow, approvalRow }
      }
      const readSettledTerminalAckFailureProjection = async () => {
        let queue: unknown = { state: "unavailable" }, snapshot: unknown
        try {
          const job = await turns.getJob(resumedJobId)
          queue = job ? { state: await job.getState(), attemptsMade: job.attemptsMade, attemptsStarted: job.attemptsStarted,
            stalledCounter: job.stalledCounter, returnValue: job.returnvalue } : { state: "absent" }
        } catch { queue = { state: "unavailable" } }
        try { snapshot = await readSettledSnapshot() } catch { snapshot = undefined }
        const applicationTask = await multipartApplicationTaskStateDiagnostic({
          id: applicationTaskId, userId, sessionId, jobId, fillTurnId,
        })
        const wake = await captureMultipartWakeDiagnostic({
          userId, sessionId, jobId, applicationTaskId, fillTurnId, rootTaskId, approvalId,
          priorLeaseVersion: pendingFill.leaseVersion,
        }, undefined, submitWorker)
        try {
          submitWorkerCommands.write("report-reviewed-settled-admission\n")
          await waitLine(submitWorker, "REVIEWED_MULTIPART_ADMISSION_TRACE", 5_000)
        } catch { /* Optional failure-only fixture diagnostics must not hide the first timeout. */ }
        return { ...settledTerminalFailureProjection({ markers: settledTerminalDiagnostic(submitWorker), queue, snapshot }),
          admission: settledTerminalAdmissionDiagnostic(submitWorker),
          runtimeThrow: settledTerminalRuntimeThrowProjection(submitWorker),
          guard: settledTerminalGuardProjection(submitWorker),
          applicationTask,
          wake,
          runtimeObservation: multipartRuntimeObservationProjection(submitWorker.runtimeObservationLines) }
      }
      submitWorkerCommands.write(`arm-reviewed-settled-terminal ${fillTurnId}\n`)
      await waitLine(submitWorker, "REVIEWED_MULTIPART_TERMINAL_BARRIER_ARMED")
      await turns.resume()
      turnQueuePaused = false
      await waitLine(submitWorker, `TURN_JOB_ACTIVE ${resumedJobId} turnId=${fillTurnId}`, 30_000)
      try { await waitLine(submitWorker, "REVIEWED_MULTIPART_TERMINAL_COMMITTED_ACK_HELD", 60_000) }
      catch {
        const projection = await readSettledTerminalAckFailureProjection()
        throw new Error(`reviewed_settled_terminal_ack_timeout; projection=${JSON.stringify(projection)}; child=${JSON.stringify(childSummary(submitWorker))}`)
      }
      await assertReviewedApprovedFillTerminal({ userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId, artifactHash,
        fillerTaskId, fillerAttemptCount }, rootTaskId, pendingFill.leaseVersion, before, "settled")
      const settledSnapshot = await readSettledSnapshot()
      expect(settledSnapshot.receipts.filter(event => event.type === "submission_execution_started")).toHaveLength(1)
      expect(settledSnapshot.receipts.filter(event => event.type === "submission_terminal_observed")).toHaveLength(1)

      submitWorker.kill("SIGKILL")
      if (!await waitExit(submitWorker, 5_000)) throw new Error("reviewed_settled_original_worker_kill_unconfirmed")
      worker = restartWorker = spawnFixture("reviewed-settled-multipart-worker")
      await waitLine(restartWorker, "WORKER_READY", 90_000)
      expect(await waitLine(restartWorker, `TURN_JOB_ACTIVE ${resumedJobId} turnId=${fillTurnId}`, 120_000))
        .toBe(`TURN_JOB_ACTIVE ${resumedJobId} turnId=${fillTurnId}`)
      const completed = await waitLine(restartWorker, `TURN_JOB_COMPLETED ${resumedJobId} turnId=${fillTurnId}`, 30_000)
      expect(completed).toContain("status=skipped")
      const completedJob = await turns.getJob(resumedJobId)
      expect(await completedJob?.getState()).toBe("completed")
      expect(completedJob?.attemptsStarted).toBeGreaterThanOrEqual(2)
      expect(completedJob?.stalledCounter).toBeGreaterThanOrEqual(1)
      expect(isDeepStrictEqual(await readSettledSnapshot(), settledSnapshot),
        "same terminal Step, final receipt, and one submission after same-job ACK recovery").toBe(true)
      expect(await requestFixtureStats()).toMatchObject({ reviewedReceiverRequestCount: 1, reviewedReceiverAcceptedCount: 1,
        reviewedReceiverReceiptCount: 1, reviewedSubmitCount: 0, blocked: [] })
    } finally {
      await attemptTimelineObserver?.stop()
      fenceSnapshotObserver?.stop()
      if (!exited(submitWorker)) submitWorkerCommands.write("release-reviewed-settled-terminal\n")
      await stopFixture(submitWorker).catch(() => undefined)
      await stopFixture(restartWorker).catch(() => undefined)
      if (turnQueuePaused) await turns.resume()
    }
    process.stdout.write("REVIEWED_MULTIPART_HOST_DELIVERED_EXACT_ATTACHMENT_SETTLED_AND_ACK_RECOVERED\n")
  }, 300_000)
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
