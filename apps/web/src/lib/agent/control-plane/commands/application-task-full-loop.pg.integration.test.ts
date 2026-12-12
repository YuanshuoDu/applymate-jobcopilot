import { createHash, randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import { spawn, type ChildProcess } from "node:child_process"
import { connect as connectSocket } from "node:net"
import { createServer, type Server } from "node:http"
import { EventEmitter } from "node:events"
import { access, chmod, readFile, unlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { pathToFileURL } from "node:url"

import { Prisma, PrismaClient } from "@prisma/client"
import { hashApprovalNonce, hashApprovalScope } from "@jobcopilot/agent-protocol"
import { bindReviewedApplicationSubmissionMaterial, canonicalJson, hashApplicationSubmissionMaterial,
  hashReviewedApplicationMaterialProof, isApplicationSubmissionManifest, parseReviewedApplicationFillBrowserStartEvent,
  matchesApplyTaskSubmitPayload, REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA, type ApplyTaskSubmitPayload } from "@jobcopilot/shared"
import { SignJWT } from "jose"
import { NextRequest } from "next/server"
import { afterAll, beforeAll, describe, expect, it, onTestFailed, vi } from "vitest"

import { EXTENSION_TOKEN_AUDIENCE, EXTENSION_TOKEN_ISSUER, getAuthJwtSecret } from "@/lib/auth-secret"
import { protocolScope, type ApprovalScopeInput } from "@/lib/agent/approval/types"
import { createSubmitIntent, matchesCompletedFillPrivateIntent } from "@/lib/completed-fill-dispatch-intent"
import type { ApplicationPackage, PipelineCtx } from "@/lib/agent/types"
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
const SAFE_DIAGNOSTIC_ERROR_CODES = new Set([
  "turn_execution_failed",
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
  "reviewed_submission_adapter_unavailable",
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

function diagnosticReviewedSubmitAttempt(rows: readonly { state: string; errorCode: string | null }[]) {
  if (rows.length === 0) return { state: "missing", errorCode: null }
  if (rows.length !== 1) return { state: "ambiguous", errorCode: null }
  const row = rows[0]!
  const state = ["reserved", "failed", "submitted"].includes(row.state) ? row.state : "other"
  return { state, errorCode: state === "failed" ? diagnosticSubmissionAttemptErrorCode(row.errorCode) : null }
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

function applicationNamedDatabaseUrl(base: string, applicationName: string): string {
  const url = new URL(base)
  url.searchParams.set("application_name", applicationName)
  return url.toString()
}

describe("reviewed submit Stop fixture barrier", () => {
  type Result = { rowCount?: number; command?: string }
  const scope = { applicationTaskId: "task", approvalId: "approval", constraintHash: "a".repeat(64),
    fillTurnId: "turn", jobId: "job", sessionId: "session", userId: "owner", workerTaskId: "worker" }
  const values = [scope.applicationTaskId, scope.userId, scope.jobId, scope.sessionId, scope.fillTurnId,
    "execution", scope.workerTaskId, scope.approvalId, scope.constraintHash]
  function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (error: Error) => void
    const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
    return { promise, resolve, reject }
  }
  async function setup(query: (sql: string, values?: unknown[]) => Promise<Result>) {
    const source = await readFile(resolve(process.cwd(), "../worker/src/db/application-task-state.ts"), "utf8")
    const sql = source.match(/export async function markSubmissionRequestStarted[\s\S]*?client\.query\(\s*`([\s\S]*?)`,\s*\[scope\.applicationTaskId/)
    if (!sql) throw new Error("fixture_marker_sql_missing")
    const moduleUrl = pathToFileURL(resolve(process.cwd(), "../worker/src/queue/application-task-full-loop.reviewed-handoff.fixture.mjs")).href
    const { installReviewedSubmitStopBarrier } = await import(/* @vite-ignore */ moduleUrl) as {
      installReviewedSubmitStopBarrier: (pool: unknown, options: { userId: string; say: (line: string) => void; input: EventEmitter }) => { close(): void }
    }
    const input = new EventEmitter(), say = vi.fn()
    const client = { query: vi.fn(query), release: vi.fn() }
    const pool = { connect: vi.fn((callback?: (error: null, value: typeof client) => void) => {
      if (callback) { callback(null, client); return undefined }
      return Promise.resolve(client)
    }) }
    const barrier = installReviewedSubmitStopBarrier(pool, { userId: scope.userId, say, input })
    const arm = (value: unknown = scope) => input.emit("data", `arm-reviewed-submit-stop ${JSON.stringify(value)}\n`)
    return { input, say, client, pool, barrier, arm, sql: sql[1]! }
  }
  const normal = async (sql: string): Promise<Result> => sql === "COMMIT" ? { command: "COMMIT" } : { rowCount: 1 }

  it("holds only after the actual matching marker and confirmed COMMIT, then releases once", async () => {
    const pending = deferred<Result>()
    const h = await setup(sql => sql === "COMMIT" ? pending.promise : normal(sql))
    try {
      h.arm()
      const client = (await h.pool.connect())!
      await client.query("BEGIN")
      await client.query(h.sql, values)
      const commit = client.query("COMMIT")
      let completed = false
      void commit.then(() => { completed = true })
      expect(h.say).not.toHaveBeenCalledWith("REVIEWED_SUBMIT_STOP_MARKER_COMMITTED")
      pending.resolve({ command: "COMMIT" })
      await vi.waitFor(() => expect(h.say).toHaveBeenCalledWith("REVIEWED_SUBMIT_STOP_MARKER_COMMITTED"))
      expect(completed).toBe(false)
      h.input.emit("data", "release-reviewed-submit-stop\n")
      await expect(commit).resolves.toEqual({ command: "COMMIT" })
      expect(h.say).toHaveBeenCalledWith("REVIEWED_SUBMIT_STOP_RELEASED")
      h.input.emit("data", "release-reviewed-submit-stop\n")
      expect(h.say).toHaveBeenCalledWith("REVIEWED_SUBMIT_STOP_INVALID")
    } finally { h.barrier.close() }
  })

  it.each([0, 1, 2, 3, 4, 6, 7, 8])("does not hold a marker with different scope field %i", async index => {
    const h = await setup(normal)
    try {
      h.arm()
      const client = (await h.pool.connect())!
      await client.query("BEGIN")
      const changed = [...values]; changed[index] = "different"
      await client.query(h.sql, changed)
      await expect(client.query("COMMIT")).resolves.toEqual({ command: "COMMIT" })
      expect(h.say).not.toHaveBeenCalledWith("REVIEWED_SUBMIT_STOP_MARKER_COMMITTED")
    } finally { h.barrier.close() }
  })

  it.each(["ordinary", "zero-row", "rollback"])("does not hold %s transactions", async kind => {
    const h = await setup(sql => sql.includes("WITH started AS") && kind === "zero-row" ? Promise.resolve({ rowCount: 0 }) : normal(sql))
    try {
      h.arm()
      const client = (await h.pool.connect())!
      await client.query("BEGIN")
      await client.query(kind === "ordinary" ? "SELECT 1" : h.sql, values)
      if (kind === "rollback") await client.query("ROLLBACK")
      await expect(client.query("COMMIT")).resolves.toEqual({ command: "COMMIT" })
      expect(h.say).not.toHaveBeenCalledWith("REVIEWED_SUBMIT_STOP_MARKER_COMMITTED")
    } finally { h.barrier.close() }
  })

  it.each(["rollback-tag", "commit-error"])("does not release on %s", async kind => {
    const h = await setup(sql => sql === "COMMIT"
      ? kind === "rollback-tag" ? Promise.resolve({ command: "ROLLBACK" }) : Promise.reject(new Error("commit_failed"))
      : normal(sql))
    try {
      h.arm(); const client = (await h.pool.connect())!
      await client.query("BEGIN"); await client.query(h.sql, values)
      await expect(client.query("COMMIT")).rejects.toThrow()
      expect(h.say).not.toHaveBeenCalledWith("REVIEWED_SUBMIT_STOP_MARKER_COMMITTED")
    } finally { h.barrier.close() }
  })

  it("rejects duplicate arms and forwards callback-style connects without wrapping", async () => {
    const h = await setup(normal)
    try {
      h.arm(); h.arm()
      expect(h.say).toHaveBeenCalledWith("REVIEWED_SUBMIT_STOP_INVALID")
      const callback = vi.fn()
      expect(h.pool.connect(callback)).toBeUndefined()
      expect(callback).toHaveBeenCalledWith(null, h.client)
    } finally { h.barrier.close() }
  })

  it.each(["marker", "commit"])("fails closed when closed during a pending %s", async stage => {
    const pending = deferred<Result>()
    const h = await setup(sql => stage === "marker" && sql !== "BEGIN" || stage === "commit" && sql === "COMMIT"
      ? pending.promise : normal(sql))
    h.arm(); const client = (await h.pool.connect())!
    await client.query("BEGIN")
    const marker = client.query(h.sql, values)
    if (stage === "marker") {
      const rejection = expect(marker).rejects.toThrow()
      h.barrier.close(); pending.resolve({ rowCount: 1 }); await rejection
    } else {
      await marker
      const rejection = expect(client.query("COMMIT")).rejects.toThrow()
      h.barrier.close(); pending.resolve({ command: "COMMIT" }); await rejection
    }
    expect(h.say).not.toHaveBeenCalledWith("REVIEWED_SUBMIT_STOP_MARKER_COMMITTED")
  })

  it("rejects an exact marker on a new connection after close", async () => {
    const h = await setup(normal)
    h.arm(); h.barrier.close()
    const client = (await h.pool.connect())!
    await client.query("BEGIN")
    await expect(client.query(h.sql, values)).rejects.toThrow("reviewed_submit_stop_barrier_closed")
    expect(h.client.query).not.toHaveBeenCalledWith(h.sql, values)
  })

  it.each(["close", "end"])("rejects a held commit on %s and cannot release it later", async signal => {
    const h = await setup(normal)
    h.arm(); const client = (await h.pool.connect())!
    await client.query("BEGIN"); await client.query(h.sql, values)
    const commit = client.query("COMMIT")
    const rejection = expect(commit).rejects.toThrow("reviewed_submit_stop_barrier_closed")
    await vi.waitFor(() => expect(h.say).toHaveBeenCalledWith("REVIEWED_SUBMIT_STOP_MARKER_COMMITTED"))
    if (signal === "end") h.input.emit("end")
    else h.barrier.close()
    await rejection
    h.input.emit("data", "release-reviewed-submit-stop\n")
    expect(h.say).not.toHaveBeenCalledWith("REVIEWED_SUBMIT_STOP_RELEASED")
  })

  it("fails closed when the held marker times out", async () => {
    vi.useFakeTimers()
    const h = await setup(normal)
    try {
      h.arm(); const client = (await h.pool.connect())!
      await client.query("BEGIN"); await client.query(h.sql, values)
      const commit = client.query("COMMIT")
      const rejection = expect(commit).rejects.toThrow("reviewed_submit_stop_barrier_timeout")
      await Promise.resolve()
      expect(h.say).toHaveBeenCalledWith("REVIEWED_SUBMIT_STOP_MARKER_COMMITTED")
      await vi.advanceTimersByTimeAsync(20_000)
      await rejection
      expect(h.say).toHaveBeenCalledWith("REVIEWED_SUBMIT_STOP_TIMEOUT")
      h.input.emit("data", "release-reviewed-submit-stop\n")
      expect(h.say).not.toHaveBeenCalledWith("REVIEWED_SUBMIT_STOP_RELEASED")
    } finally { h.barrier.close(); vi.useRealTimers() }
  })
})

type Child = ChildProcess & { readonly lines: string[]; readonly errors: string[] }
type FixtureStats = {
  submitCount: number
  reviewedGetCount: number
  reviewedMaterialExactCount: number
  reviewedSubmitCount: number
  reviewedNativeSubmitCount: number
  reviewedNativeExactCount: number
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
  getJobs(states: readonly string[], start: number, end: number, ascending?: boolean): Promise<Array<{ id?: string; name?: string; data: unknown; attemptsMade: number; attemptsStarted: number; stalledCounter: number; getState(): Promise<string>; remove(): Promise<void> }>>
  getJob(id: string): Promise<{ id?: string; name?: string; data: unknown; attemptsMade: number; attemptsStarted: number; stalledCounter: number; getState(): Promise<string>; remove(): Promise<void> } | undefined>
  getJobCounts(...types: string[]): Promise<Record<string, number>>
  add(name: string, data: unknown, options: { jobId: string }): Promise<{ id?: string; getState(): Promise<string> }>
  close(): Promise<void>
  disconnect(): Promise<void>
  pause(): Promise<void>
  resume(): Promise<void>
  isPaused(): Promise<boolean>
} }
let site: Child | undefined
let worker: Child | undefined
let applyQueue: InstanceType<typeof Queue> | undefined
let completedFillQueue: InstanceType<typeof Queue> | undefined
let turnQueue: InstanceType<typeof Queue> | undefined
let subagentQueue: InstanceType<typeof Queue> | undefined
let createdUsers: string[] = []
let dbConnected = false
let priorApplicationFillTaskGraph: string | undefined
let priorWorkerSecret: string | undefined
let priorDatabaseUrl: string | undefined
let priorCompletedFillDispatchMode: string | undefined
let originalCompletedFillQueuePaused: boolean | undefined
let reviewedBridge: Server | undefined
let reviewedRouteDb: PrismaClient | undefined
const reviewedScopes: Array<{ userId: string; sessionId: string; jobId: string }> = []
const reviewedBridgeAttempts: Array<{ outboxId: string; status: string | null; lost: boolean; unavailable: boolean }> = []
let reviewedTargetOutboxId: string | null = null, reviewedBridgeUnavailable = false
let holdReviewedRetry = false, reviewedQueuePaused = false
let reviewedTargetScope: { userId: string; sessionId: string; predecessorTurnId: string } | null = null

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

function spawnFixture(mode: "site" | "worker" | "reviewed-worker" | "reviewed-stop-worker" | "reviewed-completed-fill-worker",
  reviewedUserId?: string, workerApplicationName?: string): Child {
  const workerDatabaseUrl = databaseUrl && workerApplicationName ? applicationNamedDatabaseUrl(databaseUrl, workerApplicationName) : databaseUrl
  const child = spawn(process.execPath, ["--import", "tsx", fixturePath, mode], {
    cwd: workerCwd,
    env: {
      ...process.env,
      DATABASE_URL: workerDatabaseUrl!, AGENT_RUNTIME_PG_TEST_URL: workerDatabaseUrl!,
      REDIS_URL: redisUrl!, AGENT_TURN_REDIS_TEST_URL: redisUrl!,
      AGENT_RUNTIME_PG_TEST_DISPOSABLE: "true", AGENT_RUNTIME_PG_TEST_REQUIRED: "true",
      AGENT_TURN_REDIS_TEST_DISPOSABLE: "true", RUN_AGENT_TURN_REDIS_INTEGRATION: "1",
      CLOAK_PROXY_URL: "http://127.0.0.1:9443", APPLICATION_TASK_FULL_LOOP_SOCKET_PATH: socketPath,
      APPLICATION_TASK_FULL_LOOP_REVIEWED_FILL_SOCKET_PATH: reviewedBridgeSocket,
      AGENT_WEB_URL: "", WEB_APP_URL: "", APPLYMATE_WEB_URL: "",
      AGENT_WORKER_SECRET: mode === "reviewed-worker" || mode === "reviewed-stop-worker" || mode === "reviewed-completed-fill-worker" ? reviewedBridgeSecret : "",
      APPLICATION_TASK_FULL_LOOP_STAGE_OBSERVER_TEST: mode === "worker" ? "true" : "false",
      BULLMQ_STALLED_INTERVAL_MS: "30000",
      ...(mode === "worker" ? { APPLICATION_TASK_FULL_LOOP_USER_ID: ids.user } : {}),
      ...(mode === "reviewed-worker" || mode === "reviewed-stop-worker" || mode === "reviewed-completed-fill-worker" ? { APPLICATION_TASK_FULL_LOOP_USER_ID: reviewedUserId } : {}),
      ...(workerApplicationName ? { PGAPPNAME: workerApplicationName } : {}),
    },
    stdio: ["pipe", "pipe", "pipe"],
  }) as Child
  Object.defineProperties(child, { lines: { value: [] }, errors: { value: [] } })
  for (const [stream, target] of [[child.stdout, child.lines], [child.stderr, child.errors]] as const) {
    let pending = ""
    stream?.setEncoding("utf8")
    stream?.on("data", chunk => {
      pending += String(chunk)
      const parts = pending.split("\n")
      pending = parts.pop() ?? ""
      target.push(...parts.map(line => line.trim()).filter(Boolean))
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

const WORKER_SHUTDOWN_STAGES = new Set([
  "stdinSignal", "reviewedWakeupsClose", "publisherClose", "bootstrapClose", "applyWorkerClose", "applyQueueClose",
  "cloakSlotsClose", "resultsPoolClose", "workerPoolClose", "redisConnectionsClose",
])
function workerShutdownProjection(child: Child) {
  let stage: string | null = null, stageState: "none" | "entered" | "completed" = "none"
  for (const line of child.lines) {
    const entered = line.startsWith("WORKER_SHUTDOWN_ENTER "), completed = line.startsWith("WORKER_SHUTDOWN_COMPLETE ")
    const candidate = line.slice((entered ? "WORKER_SHUTDOWN_ENTER " : "WORKER_SHUTDOWN_COMPLETE ").length)
    if ((entered || completed) && WORKER_SHUTDOWN_STAGES.has(candidate)) {
      stage = candidate; stageState = entered ? "entered" : "completed"
    }
  }
  return {
    stage,
    stageState,
    termination: child.signalCode !== null ? "signal" : child.exitCode === null ? "running"
      : child.exitCode === 0 ? "exit_zero" : "exit_nonzero",
  } as const
}

describe("Worker shutdown diagnostic projection", () => {
  it("keeps the active known stage and only a closed termination category", () => {
    const child = { lines: ["WORKER_SHUTDOWN_ENTER bootstrapClose", "WORKER_SHUTDOWN_COMPLETE bootstrapClose",
      "WORKER_SHUTDOWN_ENTER applyQueueClose", "WORKER_SHUTDOWN_ENTER arbitrary-private-value"],
      exitCode: null, signalCode: "SIGKILL" } as unknown as Child
    expect(workerShutdownProjection(child)).toEqual({ stage: "applyQueueClose", stageState: "entered", termination: "signal" })
  })

  it("ignores arbitrary lines and reports a clean completed fixture", () => {
    const child = { lines: ["WORKER_SHUTDOWN_COMPLETE redisConnectionsClose", "exception private details"],
      exitCode: 0, signalCode: null } as unknown as Child
    expect(workerShutdownProjection(child)).toEqual({ stage: "redisConnectionsClose", stageState: "completed", termination: "exit_zero" })
  })
})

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

  it("reports only a unique attempt and its allowlisted failure code", () => {
    expect(diagnosticReviewedSubmitAttempt([])).toEqual({ state: "missing", errorCode: null })
    expect(diagnosticReviewedSubmitAttempt([{ state: "failed", errorCode: "stale_artifact" }]))
      .toEqual({ state: "failed", errorCode: "stale_artifact" })
    expect(diagnosticReviewedSubmitAttempt([{ state: "failed", errorCode: "private error text" }]))
      .toEqual({ state: "failed", errorCode: "other" })
    expect(diagnosticReviewedSubmitAttempt([{ state: "reserved", errorCode: "private error text" }]))
      .toEqual({ state: "reserved", errorCode: null })
    expect(diagnosticReviewedSubmitAttempt([{ state: "unknown", errorCode: "private error text" }]))
      .toEqual({ state: "other", errorCode: null })
    expect(diagnosticReviewedSubmitAttempt([{ state: "failed", errorCode: "stale_artifact" }, { state: "failed", errorCode: null }]))
      .toEqual({ state: "ambiguous", errorCode: null })
  })

  it("classifies a marker only against the exact scoped identity", () => {
    const scope = { userId: "user", sessionId: "session", fillTurnId: "turn", applicationTaskId: "task",
      jobId: "job", approvalId: "approval", workerTaskId: "worker", constraintHash: "hash" }
    const data = { ...scope, executionId: "execution" }
    expect(diagnosticReviewedSubmitMarker([], scope)).toBe("missing")
    expect(diagnosticReviewedSubmitMarker([{ data }], scope)).toBe("exact")
    expect(diagnosticReviewedSubmitMarker([{ data: { ...data, approvalId: "other" } }], scope)).toBe("mismatch")
    expect(diagnosticReviewedSubmitMarker([{ data: { ...data, workerTaskId: "other" } }], scope)).toBe("mismatch")
    expect(diagnosticReviewedSubmitMarker([{ data: { ...data, extra: true } }], scope)).toBe("mismatch")
    expect(diagnosticReviewedSubmitMarker([{ data: { ...data, executionId: "" } }], scope)).toBe("mismatch")
    expect(diagnosticReviewedSubmitMarker([{ data }], { ...scope, workerTaskId: undefined })).toBe("unverified")
    expect(diagnosticReviewedSubmitMarker([{ data: null }], scope)).toBe("mismatch")
    expect(diagnosticReviewedSubmitMarker([{ data }, { data }], scope)).toBe("ambiguous")
  })

  it("keeps reviewed browser stage output fixed, unique and private", () => {
    expect(diagnosticReviewedBrowserManualStage(null)).toBe("unavailable")
    expect(diagnosticReviewedBrowserManualStage([])).toBe("missing")
    expect(diagnosticReviewedBrowserManualStage(["unrelated worker line", `${REVIEWED_BROWSER_MANUAL_STAGE_PREFIX}reviewed_pdf_binding`]))
      .toBe("reviewed_pdf_binding")
    expect(diagnosticReviewedBrowserManualStage([
      `${REVIEWED_BROWSER_MANUAL_STAGE_PREFIX}reviewed_pdf_binding`,
      `${REVIEWED_BROWSER_MANUAL_STAGE_PREFIX}submit_control_missing`,
    ])).toBe("ambiguous")
    const privateOutput = `${REVIEWED_BROWSER_MANUAL_STAGE_PREFIX}private path and document text`
    const projection = diagnosticReviewedBrowserManualStage([privateOutput])
    expect(projection).toBe("invalid")
    expect(JSON.stringify(projection)).not.toContain("private")
  })

  it("projects only fixed field and route stages from the scoped approval window", () => {
    for (const stage of REVIEWED_COVER_FIELD_STAGES) {
      expect(diagnosticReviewedWorkerStages([`${REVIEWED_COVER_FIELD_STAGE_PREFIX}${stage}`], 0).fieldStage).toBe(stage)
    }
    for (const stage of REVIEWED_SUBMIT_ROUTE_STAGES) {
      expect(diagnosticReviewedWorkerStages([`${REVIEWED_SUBMIT_ROUTE_STAGE_PREFIX}${stage}`], 0).routeStage).toBe(stage)
    }
    for (const stage of REVIEWED_SUBMIT_STOP_PROBE_STAGES) {
      expect(diagnosticReviewedWorkerStages([`${REVIEWED_SUBMIT_STOP_PROBE_PREFIX}${stage}`], 0).stopProbeStage).toBe(stage)
    }
    for (const stage of REVIEWED_GREENHOUSE_FORM_VALIDITY_STAGES) {
      expect(diagnosticReviewedWorkerStages([`${REVIEWED_GREENHOUSE_FORM_VALIDITY_PREFIX}${stage}`], 0).formValidityStage).toBe(stage)
    }
    for (const stage of REVIEWED_SUBMIT_PRE_CANDIDATE_STAGES) {
      expect(diagnosticReviewedWorkerStages([`${REVIEWED_SUBMIT_PRE_CANDIDATE_PREFIX}${stage}`], 0).preCandidateStage).toBe(stage)
    }
    const unavailable = { browserStage: "unavailable", fieldStage: "unavailable", routeStage: "unavailable",
      stopProbeStage: "unavailable", formValidityStage: "unavailable", preCandidateStage: "unavailable" }
    expect(diagnosticReviewedWorkerStages(null, 0)).toEqual(unavailable)
    expect(diagnosticReviewedWorkerStages([], 1)).toEqual(unavailable)
    expect(diagnosticReviewedWorkerStages([`${REVIEWED_COVER_FIELD_STAGE_PREFIX}field_missing`], 1))
      .toEqual({ browserStage: "missing", fieldStage: "missing", routeStage: "missing", stopProbeStage: "missing",
        formValidityStage: "missing", preCandidateStage: "missing" })
    expect(diagnosticReviewedWorkerStages([
      `${REVIEWED_COVER_FIELD_STAGE_PREFIX}invalid_input`, `${REVIEWED_COVER_FIELD_STAGE_PREFIX}fill_error`,
      `${REVIEWED_SUBMIT_ROUTE_STAGE_PREFIX}armed_no_candidate`,
      `${REVIEWED_SUBMIT_STOP_PROBE_PREFIX}turn_completed`, `${REVIEWED_GREENHOUSE_FORM_VALIDITY_PREFIX}invalid`,
      `${REVIEWED_SUBMIT_PRE_CANDIDATE_PREFIX}wrong_source_frame`,
    ], 1)).toEqual({ browserStage: "missing", fieldStage: "fill_error", routeStage: "armed_no_candidate",
      stopProbeStage: "turn_completed", formValidityStage: "invalid", preCandidateStage: "wrong_source_frame" })
    expect(diagnosticReviewedWorkerStages([
      `${REVIEWED_COVER_FIELD_STAGE_PREFIX}field_missing`, `${REVIEWED_COVER_FIELD_STAGE_PREFIX}field_missing`,
      `${REVIEWED_SUBMIT_ROUTE_STAGE_PREFIX}request_started`, `${REVIEWED_SUBMIT_ROUTE_STAGE_PREFIX}not_armed`,
      `${REVIEWED_SUBMIT_STOP_PROBE_PREFIX}durable_stop`, `${REVIEWED_SUBMIT_STOP_PROBE_PREFIX}probe_unavailable`,
      `${REVIEWED_GREENHOUSE_FORM_VALIDITY_PREFIX}valid`, `${REVIEWED_GREENHOUSE_FORM_VALIDITY_PREFIX}unavailable`,
      `${REVIEWED_SUBMIT_PRE_CANDIDATE_PREFIX}wrong_source_page`, `${REVIEWED_SUBMIT_PRE_CANDIDATE_PREFIX}action_mismatch`,
    ], 0)).toEqual({ browserStage: "missing", fieldStage: "ambiguous", routeStage: "ambiguous", stopProbeStage: "ambiguous",
      formValidityStage: "ambiguous", preCandidateStage: "ambiguous" })
    const privateOutput = "private document text and identifier"
    const result = diagnosticReviewedWorkerStages([`${REVIEWED_COVER_FIELD_STAGE_PREFIX}${privateOutput}`,
      `${REVIEWED_SUBMIT_ROUTE_STAGE_PREFIX}${privateOutput}`, `${REVIEWED_SUBMIT_STOP_PROBE_PREFIX}${privateOutput}`,
      `${REVIEWED_GREENHOUSE_FORM_VALIDITY_PREFIX}${privateOutput}`, `${REVIEWED_SUBMIT_PRE_CANDIDATE_PREFIX}${privateOutput}`], 0)
    expect(result).toEqual({ browserStage: "missing", fieldStage: "invalid", routeStage: "invalid", stopProbeStage: "invalid",
      formValidityStage: "invalid", preCandidateStage: "invalid" })
    expect(JSON.stringify(result)).not.toContain(privateOutput)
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
    if (!await waitExit(child, 1_000)) throw new Error(`Fixture did not shut down cleanly ${JSON.stringify(workerShutdownProjection(child))}`)
    return
  }
  if (child.exitCode !== 0) throw new Error(`Fixture exited with nonzero status ${JSON.stringify(workerShutdownProjection(child))}`)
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

/** Fixed local bridge calls the actual authenticated internal receiver. */
async function startReviewedBridge(webApplicationName?: string): Promise<void> {
  const { db } = await import("@/lib/db")
  reviewedRouteDb = db
  if (webApplicationName) {
    const connections = await db.$queryRaw<Array<{ applicationName: string; databaseName: string }>>(Prisma.sql`
      SELECT current_setting('application_name') AS "applicationName", current_database() AS "databaseName"`)
    if (connections.length !== 1 || connections[0]?.applicationName !== webApplicationName
      || connections[0]?.databaseName !== "applymate_agent_brain_ci") throw new Error("reviewed_web_connection_tag_unverified")
  }
  const { POST } = await import("@/app/api/internal/agent-runtime/reviewed-fill/route")
  const path = "/api/internal/agent-runtime/reviewed-fill"
  const server = createServer((incoming, outgoing) => {
    void (async () => {
      if (incoming.method !== "POST" || incoming.url !== path) { outgoing.writeHead(404).end(); return }
      const chunks: Buffer[] = []; let size = 0
      for await (const chunk of incoming) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        size += bytes.byteLength
        if (size > 1_024) { outgoing.writeHead(413).end(); return }
        chunks.push(bytes)
      }
      const rawBody = Buffer.concat(chunks).toString("utf8")
      const outboxId = jsonString(JSON.parse(rawBody), "outboxId")
      if (reviewedBridgeUnavailable) {
        if (outboxId && reviewedBridgeAttempts.length < 256) reviewedBridgeAttempts.push({ outboxId, status: null, lost: false, unavailable: true })
        outgoing.writeHead(503).end(); return
      }
      if (outboxId && outboxId === reviewedTargetOutboxId && holdReviewedRetry) {
        outgoing.writeHead(503).end(); return
      }
      if (outboxId && outboxId === reviewedTargetOutboxId && reviewedTargetScope && !reviewedQueuePaused) {
        const scope = reviewedTargetScope
        const outbox = await testDb.agentOutbox.findFirst({ where: { id: outboxId, aggregateId: scope.sessionId,
          topic: "agent.reviewed-fill.dispatch" }, select: { payload: true } })
        const exact = jsonString(outbox?.payload, "userId") === scope.userId
          && jsonString(outbox?.payload, "sessionId") === scope.sessionId
          && jsonString(outbox?.payload, "predecessorTurnId") === scope.predecessorTurnId
        const predecessor = exact ? await testDb.agentTurn.findFirst({ where: { id: scope.predecessorTurnId,
          userId: scope.userId, sessionId: scope.sessionId }, select: { status: true } }) : null
        if (predecessor?.status === "completed") {
          if (!turnQueue) throw new Error("reviewed_turn_queue_unavailable")
          await turnQueue.pause(); reviewedQueuePaused = true
        }
      }
      const secret = incoming.headers["x-agent-worker-secret"]
      const response = await POST(new NextRequest(`http://localhost${path}`, { method: "POST", body: rawBody,
        headers: { "content-type": "application/json", "x-agent-worker-secret": typeof secret === "string" ? secret : "" } }))
      const body = await response.text()
      const status = response.status === 200 ? jsonString(JSON.parse(body), "status") ?? null : null
      const lost = Boolean(outboxId && outboxId === reviewedTargetOutboxId && reviewedQueuePaused && status === "queued" && !holdReviewedRetry)
      if (outboxId && reviewedBridgeAttempts.length < 256) reviewedBridgeAttempts.push({ outboxId, status, lost, unavailable: false })
      if (lost) { holdReviewedRetry = true; outgoing.destroy(); return }
      outgoing.writeHead(response.status, { "content-type": "application/json" }).end(body)
    })().catch(() => { if (!outgoing.destroyed) outgoing.writeHead(500).end() })
  })
  reviewedBridge = server
  await new Promise<void>((ready, reject) => {
    server.once("error", reject); server.listen(reviewedBridgeSocket, () => { server.off("error", reject); ready() })
  })
  await chmod(reviewedBridgeSocket, 0o600)
}

async function stopReviewedBridge(): Promise<void> {
  if (reviewedBridge?.listening) {
    reviewedBridge.closeAllConnections()
    await new Promise<void>((done, reject) => reviewedBridge!.close(error => error ? reject(error) : done()))
  }
  reviewedBridge = undefined
  await unlink(reviewedBridgeSocket).catch(() => undefined)
  await reviewedRouteDb?.$disconnect()
  reviewedRouteDb = undefined
}

async function seedReviewedCandidate(scopeSuffix?: string) {
  const suffix = scopeSuffix ? `-${scopeSuffix}` : ""
  const userId = `${ids.user}-review${suffix}`, resumeId = `${ids.resume}-review${suffix}`
  if (!createdUsers.includes(userId)) {
    await testDb.user.create({ data: { id: userId, email: `${scopeSuffix ? `${scopeSuffix}-` : ""}r${candidateEmail}`, name: candidateName, plan: "pro", phone: "+353000000000",
      location: "Dublin", personaFields: [{ key: "firstName", value: "A" }, { key: "lastName", value: "B" }] } })
    createdUsers.push(userId)
    await testDb.resume.create({ data: { id: resumeId, userId, name: "Synthetic Resume", isDefault: true,
      content: { basics: { name: candidateName, email: `r${candidateEmail}` }, experience: [], education: [], skills: [] } } })
  }
  return { userId, resumeId }
}

async function startReviewedSource(label: "positive" | "denied" | "submit" | "stop" | "stop-first" | "grant-first",
  options: { scopeSuffix?: string; restartWorker?: boolean; workerApplicationName?: string } = {}): Promise<ReviewedScenario> {
  const { userId, resumeId } = await seedReviewedCandidate(options.scopeSuffix)
  if (!reviewedBridge || options.restartWorker) {
    await stopFixture(worker)
    if (worker && worker.exitCode !== 0) {
      throw new Error(`reviewed_previous_worker_join_unconfirmed ${JSON.stringify(workerShutdownProjection(worker))}`)
    }
    worker = undefined
    process.env.AGENT_WORKER_SECRET = reviewedBridgeSecret
    if (!reviewedBridge) await startReviewedBridge()
    worker = spawnFixture("reviewed-worker", userId, options.workerApplicationName)
    await waitLine(worker, "WORKER_READY", 90_000)
  }
  const scope = { userId, jobId: `full-loop-reviewed-job-${runId}-${label}`, sessionId: `full-loop-reviewed-session-${runId}-${label}` }
  reviewedScopes.push(scope)
  await testDb.job.create({ data: { id: scope.jobId, userId, company: "ApplyMate Synthetic Fixture Employer", role: "Software Engineer",
    location: "Dublin", url: ["submit", "stop", "stop-first", "grant-first"].includes(label)
      ? "https://boards.greenhouse.io/example-reviewed-submit/jobs/1" : reviewedDestination,
    description: "Synthetic selected-job description for isolated reviewed form-fill testing.",
    keywords: "TypeScript", score: 92, workflowState: "ready_to_apply", status: "saved" } })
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
  const { userId, sessionId, jobId, sourceTurnId, sourceRootId } = scenario
  const children = await testDb.subAgentTask.findMany({ where: { sessionId, turnId: sourceTurnId, rootTaskId: sourceRootId,
    role: { in: ["writer", "reviewer"] }, status: "completed" }, select: { id: true, role: true, result: true } })
  expect(children.map(child => child.role).sort()).toEqual(["reviewer", "writer"])
  const writer = children.find(child => child.role === "writer")!, reviewer = children.find(child => child.role === "reviewer")!
  const draft = jsonRecord(jsonRecord(writer.result)?.structuredResult), checked = jsonRecord(jsonRecord(reviewer.result)?.structuredResult)
  const artifact = jsonRecord(draft?.artifactRef), checkedArtifact = jsonRecord(checked?.artifactRef)
  const artifactId = jsonString(artifact, "artifactId"), contentHash = jsonString(artifact, "contentHash"), sourceDigest = jsonString(artifact, "sourceDigest")
  const reviewHash = jsonString(checked, "reviewHash"), version = artifact?.version
  if (!artifactId || !contentHash || !sourceDigest || !reviewHash || typeof version !== "number" || !Number.isSafeInteger(version)
    || draft?.role !== "writer" || draft.status !== "completed" || checked?.role !== "reviewer" || checked.status !== "completed"
    || checked.reviewStatus !== "passed" || canonicalJson(checkedArtifact) !== canonicalJson(artifact)) throw new Error("reviewed_source_result_invalid")
  const where = { userId, sessionId, jobId, artifactId, version }
  const [versions, reviews, graph] = await Promise.all([
    testDb.agentArtifactVersion.findMany({ where, select: { taskId: true, content: true, contentHash: true, sourceDigest: true } }),
    testDb.agentArtifactReview.findMany({ where, select: { taskId: true, toolCallId: true, status: true, reviewHash: true } }),
    testDb.agentItem.findFirstOrThrow({ where: { sessionId, turnId: sourceTurnId, taskId: sourceRootId, type: "task_graph" }, select: { revision: true } }),
  ])
  expect(versions).toHaveLength(1)
  expect(versions[0]?.content === reviewedLetter).toBe(true)
  expect(versions[0]).toMatchObject({ taskId: writer.id, contentHash, sourceDigest })
  expect(reviews).toHaveLength(1)
  expect(reviews[0]).toMatchObject({ taskId: reviewer.id, status: "passed", reviewHash })
  return { jobId, sourceTurnId, rootTaskId: sourceRootId, graphRevision: graph.revision, writerTaskId: writer.id,
    reviewerTaskId: reviewer.id, reviewerToolCallId: reviews[0]!.toolCallId, reviewHash, artifactId, version, contentHash, sourceDigest }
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
  expect(await testDb.agentItem.findUniqueOrThrow({ where: { id: waitItemId } })).toMatchObject({ sessionId, turnId: reviewTurnId,
    type: "approval_request", status: "started", revision: 0,
    content: { waitKind: "approval", approvalId, action: "review_application", impact: { externalSubmission: false, jobId } } })
  const path = `/api/agent/sessions/${sessionId}/approvals/${approvalId}`, context = { params: Promise.resolve({ id: sessionId, approvalId }) }
  const receipt = await import("@/app/api/agent/sessions/[id]/approvals/[approvalId]/route")
  const nonceResponse = await receipt.GET(apiRequest(path, token, "GET"), context)
  expect(nonceResponse.status).toBe(200)
  const receiptNonce = jsonString(await jsonResponse(nonceResponse), "receiptNonce")
  expect(Boolean(receiptNonce && /^[a-f0-9]{64}$/.test(receiptNonce))).toBe(true)
  const revision = await testDb.agentTurn.findUniqueOrThrow({ where: { id: reviewTurnId }, select: { revision: true } })
  return { approvalId, waitItemId, reviewTurnId, applicationTaskId, expiresAt: approval.expiresAt,
    approve: (decisionLabel: string, ownerToken = token) => receipt.POST(apiRequest(path, ownerToken, "POST", {
      clientMessageId: `reviewed-decision-${runId}-${decisionLabel}`, expectedTurnId: reviewTurnId, expectedRevision: revision.revision,
      decision: "approved", receiptNonce,
    }), context) }
}

const COMPLETED_FILL_PRIVATE_TOPIC = "application.completed-fill.dispatch.v1"

async function readOriginalCompletedFill(scenario: ReviewedScenario, fillTurnId: string) {
  const turn = await testDb.agentTurn.findFirst({ where: { id: fillTurnId, userId: scenario.userId, sessionId: scenario.sessionId },
    select: { status: true, error: true, rootTaskId: true, revision: true, leaseVersion: true,
      completedAt: true, terminalEventSequence: true, finalResponse: true, leaseOwnerId: true, leaseStartedAt: true, leaseExpiresAt: true } })
  if (!turn || turn.status !== "completed" || turn.error !== null || !turn.rootTaskId || !turn.completedAt
    || turn.terminalEventSequence === null || typeof turn.finalResponse !== "string"
    || turn.leaseOwnerId !== null || turn.leaseStartedAt !== null || turn.leaseExpiresAt !== null) {
    throw new Error("completed_fill_original_terminal_unavailable")
  }
  const items = await testDb.agentItem.findMany({ where: { sessionId: scenario.sessionId, turnId: fillTurnId,
    taskId: turn.rootTaskId, type: "agent_message", phase: "final_answer", status: "completed" },
    select: { stepId: true }, take: 2 })
  const stepId = items[0]?.stepId
  if (items.length !== 1 || !stepId) throw new Error("completed_fill_original_final_item_unavailable")
  const steps = await testDb.agentStep.findMany({ where: { id: stepId, sessionId: scenario.sessionId,
    turnId: fillTurnId, taskId: turn.rootTaskId, status: "completed" },
    select: { ordinal: true }, take: 2 })
  if (steps.length !== 1 || !Number.isSafeInteger(steps[0]?.ordinal) || steps[0]!.ordinal < 1) {
    throw new Error("completed_fill_original_step_unavailable")
  }
  return { rootTaskId: turn.rootTaskId, revision: turn.revision, leaseVersion: turn.leaseVersion,
    completedAt: turn.completedAt.toISOString(), terminalEventSequence: turn.terminalEventSequence,
    stepOrdinal: steps[0]!.ordinal, finalResponseSha256: createHash("sha256").update(turn.finalResponse, "utf8").digest("hex") }
}

/** Uses the real publisher and one real private Worker, while ordinary Apply consumers are stopped. */
async function runReviewedCompletedFillStopOrder(order: "stop-first" | "grant-first") {
  if (!enabled || !databaseUrl || !completedFillQueue || !applyQueue || !turnQueue || !subagentQueue) {
    throw new Error("completed_fill_private_fixture_unavailable")
  }
  const webApplicationName = `c5f3-web-${order}-${runId.slice(0, 8)}`
  const workerApplicationName = `c5f3-worker-${order}-${runId.slice(0, 8)}`
  const sourceWorkerApplicationName = `${workerApplicationName}-source`
  const priorDatabaseUrlForOrder = process.env.DATABASE_URL
  const priorMode = process.env.COMPLETED_FILL_DISPATCH_MODE
  const priorSecret = process.env.AGENT_WORKER_SECRET
  const applyInitiallyPaused = await applyQueue.isPaused()
  const turnInitiallyPaused = await turnQueue.isPaused()
  const subagentInitiallyPaused = await subagentQueue.isPaused()
  let failed = false
  try {
    if (await completedFillQueue.isPaused() !== true) throw new Error("completed_fill_private_queue_not_paused")
    if (applyInitiallyPaused) await applyQueue.resume()
    if (turnInitiallyPaused) await turnQueue.resume()
    if (subagentInitiallyPaused) await subagentQueue.resume()
    await stopReviewedBridge()
    vi.resetModules()
    process.env.DATABASE_URL = applicationNamedDatabaseUrl(databaseUrl, webApplicationName)
    process.env.COMPLETED_FILL_DISPATCH_MODE = "private-v1"
    process.env.AGENT_WORKER_SECRET = reviewedBridgeSecret
    await startReviewedBridge(webApplicationName)

    const scenario = await startReviewedSource(order, { scopeSuffix: order, restartWorker: true, workerApplicationName: sourceWorkerApplicationName })
    const sourceProof = await readReviewedSourceProof(scenario)
    const review = await issueReviewedWait(scenario, order)
    const receiverBaseline = await requestFixtureStats()
    const reviewDecision = await review.approve(`completed-fill-${order}`)
    if (reviewDecision.status !== 202) throw new Error("completed_fill_review_decision_unavailable")
    const fill = await pollReviewed("completed_fill_form_filled_timeout", async () => {
      const task = await testDb.applicationTask.findUniqueOrThrow({ where: { id: review.applicationTaskId } })
      if (task.status === "failed") throw new Error("completed_fill_form_filled_failed")
      return task.status === "waiting_for_authorization" && task.checkpoint === "form_filled" ? task : null
    }, 150_000)
    const fillTurnId = fill.fillTurnId
    if (!fillTurnId || !worker || fill.userId !== scenario.userId || fill.sessionId !== scenario.sessionId
      || fill.jobId !== scenario.jobId || fill.fillTurnUserId !== scenario.userId || fill.fillTurnSessionId !== scenario.sessionId) {
      throw new Error("completed_fill_scope_unavailable")
    }
    const browserProofs = await testDb.applicationTaskEvent.findMany({ where: { taskId: review.applicationTaskId,
      type: "reviewed_application_fill_browser_started", actor: "worker" }, select: { data: true } })
    const browserBinding = parseReviewedApplicationFillBrowserStartEvent(browserProofs[0]?.data)
    if (browserProofs.length !== 1 || !browserBinding || browserBinding.userId !== scenario.userId
      || browserBinding.sessionId !== scenario.sessionId || browserBinding.jobId !== scenario.jobId
      || browserBinding.applicationTaskId !== review.applicationTaskId || browserBinding.fillTurnId !== fillTurnId
      || canonicalJson(browserBinding.proof) !== canonicalJson(sourceProof)) throw new Error("completed_fill_browser_binding_unavailable")
    const originalFill = await readOriginalCompletedFill(scenario, fillTurnId)
    const submitApprovals = await testDb.agentApproval.findMany({ where: { userId: scenario.userId, sessionId: scenario.sessionId,
      taskId: review.applicationTaskId, turnId: fillTurnId, jobId: scenario.jobId, type: "submit_application" }, take: 2 })
    if (submitApprovals.length !== 1 || submitApprovals[0]?.status !== "pending" || submitApprovals[0]?.consumedAt !== null) {
      throw new Error("completed_fill_submit_approval_unavailable")
    }
    const submit = submitApprovals[0]!
    if (await testDb.submissionAttempt.count({ where: { userId: scenario.userId, jobId: scenario.jobId } }) !== 0
      || await testDb.agentOutbox.count({ where: { aggregateId: scenario.sessionId,
        topic: COMPLETED_FILL_PRIVATE_TOPIC } }) !== 0
      || await testDb.agentOutbox.count({ where: { aggregateId: scenario.sessionId, topic: "application.submit.dispatch" } }) !== 0) {
      throw new Error("completed_fill_preapproval_side_effect")
    }

    const sourceWorkerConnections = await pollReviewed("completed_fill_source_worker_connection_tag_missing", async () => {
      const rows = await testDb.$queryRaw<Array<{ connections: number }>>(Prisma.sql`
        SELECT COUNT(*)::int AS connections FROM pg_catalog.pg_stat_activity
        WHERE datname = current_database() AND application_name = ${sourceWorkerApplicationName}
          AND backend_type = 'client backend'`)
      return rows.length === 1 && rows[0]!.connections > 0 ? rows[0]!.connections : null
    }, 10_000)
    if (sourceWorkerConnections < 1) throw new Error("completed_fill_source_worker_connection_tag_missing")

    await applyQueue.pause()
    await turnQueue.pause()
    await subagentQueue.pause()
    const ordinaryWorker = worker
    await stopFixture(ordinaryWorker)
    if (ordinaryWorker.exitCode !== 0) throw new Error("completed_fill_ordinary_worker_join_unconfirmed")
    worker = undefined
    await pollReviewed("completed_fill_source_worker_connection_close_unconfirmed", async () => {
      const rows = await testDb.$queryRaw<Array<{ connections: number }>>(Prisma.sql`
        SELECT COUNT(*)::int AS connections FROM pg_catalog.pg_stat_activity
        WHERE datname = current_database() AND application_name = ${sourceWorkerApplicationName}
          AND backend_type = 'client backend'`)
      return rows.length === 1 && rows[0]!.connections === 0 ? true : null
    }, 10_000)
    const privateWorker = spawnFixture("reviewed-completed-fill-worker", scenario.userId, workerApplicationName)
    worker = privateWorker
    await waitLine(privateWorker, "WORKER_READY", 90_000)
    await waitLine(privateWorker, "COMPLETED_FILL_PRIVATE_CONTROL_READY", 15_000)
    const taggedWorkerConnections = await pollReviewed("completed_fill_worker_connection_tag_missing", async () => {
      const rows = await testDb.$queryRaw<Array<{ connections: number }>>(Prisma.sql`
        SELECT COUNT(*)::int AS connections FROM pg_catalog.pg_stat_activity
        WHERE datname = current_database() AND application_name = ${workerApplicationName}
          AND backend_type = 'client backend'`)
      return rows.length === 1 && rows[0]!.connections > 0 ? rows[0]!.connections : null
    }, 10_000)
    if (taggedWorkerConnections < 1) throw new Error("completed_fill_worker_connection_tag_missing")

    const ownerToken = await signedBearer(scenario.userId)
    const approvalPath = `/api/agent/sessions/${scenario.sessionId}/approvals/${submit.id}`
    const approvalContext = { params: Promise.resolve({ id: scenario.sessionId, approvalId: submit.id }) }
    const { GET: getApproval } = await import("@/app/api/agent/sessions/[id]/approvals/[approvalId]/route")
    const receiptResponse = await getApproval(apiRequest(approvalPath, ownerToken, "GET"), approvalContext)
    if (receiptResponse.status !== 200) throw new Error("completed_fill_submit_receipt_unavailable")
    const receiptNonce = jsonString(await jsonResponse(receiptResponse), "receiptNonce")
    if (!receiptNonce) throw new Error("completed_fill_submit_receipt_nonce_unavailable")
    const { POST: approveSubmit } = await import("@/app/api/agent/sessions/[id]/actions/route")
    const actionResponse = await approveSubmit(apiRequest(`/api/agent/sessions/${scenario.sessionId}/actions`, ownerToken, "POST", {
      type: "approval_response", approvalId: submit.id, decision: "approved", receiptNonce,
    }), { params: Promise.resolve({ id: scenario.sessionId }) })
    if (actionResponse.status !== 200) throw new Error("completed_fill_submit_decision_unavailable")

    const pendingRows = await testDb.agentOutbox.findMany({ where: { aggregateId: scenario.sessionId,
      topic: COMPLETED_FILL_PRIVATE_TOPIC }, take: 2 })
    if (pendingRows.length !== 1) throw new Error("completed_fill_private_outbox_ambiguous")
    const privateOutbox = pendingRows[0]!
    const privatePayload = jsonRecord(privateOutbox.payload)
    const submitPayloadRecord = jsonRecord(privatePayload?.submitPayload)
    if (!privatePayload || !submitPayloadRecord) throw new Error("completed_fill_private_payload_unavailable")
    const submitPayload = submitPayloadRecord as unknown as ApplyTaskSubmitPayload
    const genericIntent = createSubmitIntent(submitPayload)
    if (!matchesCompletedFillPrivateIntent(privateOutbox, genericIntent)) throw new Error("completed_fill_private_intent_unmatched")
    const intentApplicationTaskId = jsonString(privatePayload, "applicationTaskId")
    const intentUserId = jsonString(privatePayload, "userId")
    const intentJobId = jsonString(privatePayload, "jobId")
    const intentSessionId = jsonString(privatePayload, "sessionId")
    const intentFillTurnId = jsonString(privatePayload, "fillTurnId")
    const intentReceiptId = jsonString(privatePayload, "receiptId")
    const intentConstraintHash = jsonString(privatePayload, "constraintHash")
    const intentWorkerTaskId = jsonString(privatePayload, "workerTaskId")
    if (!intentApplicationTaskId || !intentUserId || !intentJobId || !intentSessionId || !intentFillTurnId
      || !intentReceiptId || !intentConstraintHash || !intentWorkerTaskId
      || intentApplicationTaskId !== review.applicationTaskId || intentUserId !== scenario.userId
      || intentJobId !== scenario.jobId || intentSessionId !== scenario.sessionId || intentFillTurnId !== fillTurnId
      || intentReceiptId !== submit.id || privateOutbox.publishedAt !== null || privateOutbox.attemptCount !== 0
      || privateOutbox.lastError !== null) throw new Error("completed_fill_private_outbox_scope_unavailable")
    const intent = { applicationTaskId: intentApplicationTaskId, userId: intentUserId, jobId: intentJobId,
      sessionId: intentSessionId, fillTurnId: intentFillTurnId, receiptId: intentReceiptId,
      constraintHash: intentConstraintHash, workerTaskId: intentWorkerTaskId, submitPayload }
    const identity = Object.freeze({ applicationTaskId: intentApplicationTaskId, userId: intentUserId, jobId: intentJobId,
      sessionId: intentSessionId, fillTurnId: intentFillTurnId, receiptId: intentReceiptId,
      constraintHash: intentConstraintHash, workerTaskId: intentWorkerTaskId })
    if (await completedFillQueue.isPaused() !== true) throw new Error("completed_fill_private_queue_not_held")
    const queuedBeforePublish = await completedFillQueue.getJobs(["waiting", "active", "delayed", "paused", "waiting-children", "prioritized"], 0, -1)
    if (queuedBeforePublish.length !== 0) throw new Error("completed_fill_private_queue_not_empty_for_scope")

    await completedFillQueue.resume()
    await waitLine(privateWorker, "COMPLETED_FILL_PRIVATE_DISPATCH_PUBLISHED", 30_000)
    await completedFillQueue.pause()
    if (await completedFillQueue.isPaused() !== true) throw new Error("completed_fill_private_queue_repause_unconfirmed")
    const published = await pollReviewed("completed_fill_private_outbox_publish_timeout", async () => {
      const row = await testDb.agentOutbox.findUnique({ where: { id: privateOutbox.id },
        select: { topic: true, aggregateId: true, idempotencyKey: true, payload: true, publishedAt: true, attemptCount: true, lastError: true } })
      return row?.publishedAt ? row : null
    }, 10_000)
    if (published.topic !== COMPLETED_FILL_PRIVATE_TOPIC || published.aggregateId !== scenario.sessionId
      || published.idempotencyKey !== privateOutbox.idempotencyKey || published.attemptCount !== 1 || published.lastError !== null
      || !matchesCompletedFillPrivateIntent(published, genericIntent)) throw new Error("completed_fill_private_outbox_publish_invalid")
    const privateJobs = await completedFillQueue.getJobs(["waiting", "active", "delayed", "paused", "waiting-children", "prioritized"], 0, -1)
    const privateJob = await completedFillQueue.getJob(identity.workerTaskId)
    if (privateJobs.length !== 1 || privateJobs[0]?.id !== identity.workerTaskId || !privateJob
      || privateJob.id !== identity.workerTaskId || canonicalJson(privateJob.data) !== canonicalJson(submitPayload)
      || !["waiting", "paused"].includes(await privateJob.getState())) throw new Error("completed_fill_private_queue_target_unmatched")

    if (!privateWorker.stdin) throw new Error("completed_fill_private_control_unavailable")
    const phase = order === "stop-first" ? "armed_before_grant" : "ack_before_release"
    privateWorker.stdin.write(`arm-completed-fill-stop ${JSON.stringify({ identity, order })}\n`)
    await waitLine(privateWorker, "COMPLETED_FILL_CONTROL_STARTED", 15_000)
    await completedFillQueue.resume()
    await waitLine(privateWorker, `COMPLETED_FILL_CONTROL_ARMED ${phase}`, 120_000)
    const abort = new AbortController()
    const witness = await prepareCompletedFillStopWitness({
      assertGuarded() {
        if (process.env.CI !== "true" || process.env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true"
          || process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED !== "true"
          || process.env.CLOAK_PROXY_URL !== "http://127.0.0.1:9443"
          || process.env.DATABASE_URL !== applicationNamedDatabaseUrl(databaseUrl, webApplicationName)
          || process.env.COMPLETED_FILL_DISPATCH_MODE !== "private-v1") throw new Error("completed_fill_witness_guard_failed")
      },
      observer: testDb,
      scope: { userId: scenario.userId, sessionId: scenario.sessionId, fillTurnId, applicationTaskId: review.applicationTaskId,
        jobId: scenario.jobId, workerTaskId: identity.workerTaskId },
      ownerToken: await signedBearer(scenario.userId), signal: abort.signal,
    })
    const release = async () => {
      if (!privateWorker.stdin || exited(privateWorker)) return false
      privateWorker.stdin.write(`release-completed-fill-stop ${phase}\n`)
      try { await waitLine(privateWorker, `COMPLETED_FILL_CONTROL_RELEASED ${phase}`, 10_000); return true }
      catch { return false }
    }
    const witnessOrder = order === "stop-first"
      ? { order, release, abort: () => { abort.abort(); privateWorker.stdin?.write("shutdown\n") } }
      : { order, release, abort: () => { abort.abort(); privateWorker.stdin?.write("shutdown\n") }, workerApplicationName, webApplicationName }
    const web = await witness.run(witnessOrder)
    await waitLine(privateWorker, "COMPLETED_FILL_CONTROL_TERMINAL completed", 120_000)
    await completedFillQueue.pause()

    const receiver = () => requestFixtureStats().then(stats => ({
      reviewedReceiverRequestCount: stats.reviewedNativeSubmitCount,
      reviewedReceiverAcceptedCount: stats.reviewedNativeExactCount,
      reviewedReceiverReceiptCount: stats.reviewedNativeExactCount,
    }))
    const readWorker = async () => {
      const events = await testDb.applicationTaskEvent.findMany({ where: { taskId: review.applicationTaskId,
        actor: "worker", type: { in: ["submission_stop_protocol", "submission_evidence_recorded"] } }, select: { type: true, data: true } })
      const grants = events.filter(event => event.type === "submission_stop_protocol"
        && jsonString(event.data, "stage") === "dispatch_granted").length
      const receipts = events.filter(event => event.type === "submission_evidence_recorded").length
      return { localStartAcknowledgements: grants, tokenMatchedReceipts: receipts }
    }
    const settlement = await requireCompletedFillStopSettlement({
      assertGuarded() {
        if (process.env.CI !== "true" || process.env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true"
          || process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED !== "true"
          || process.env.CLOAK_PROXY_URL !== "http://127.0.0.1:9443") throw new Error("completed_fill_settlement_guard_failed")
      },
      db: testDb, queue: completedFillQueue, intent, dispatchTopic: COMPLETED_FILL_PRIVATE_TOPIC, originalFill, order, web,
      receiverBaseline: { reviewedReceiverRequestCount: receiverBaseline.reviewedNativeSubmitCount,
        reviewedReceiverAcceptedCount: receiverBaseline.reviewedNativeExactCount,
        reviewedReceiverReceiptCount: receiverBaseline.reviewedNativeExactCount },
      readReceiver: receiver, readWorker, signal: AbortSignal.timeout(20_000),
    })
    if (settlement.state !== (order === "stop-first" ? "stopped" : "submitted")) {
      throw new Error("completed_fill_stop_settlement_mismatch")
    }
    if (await testDb.agentOutbox.count({ where: { aggregateId: scenario.sessionId, topic: "application.submit.dispatch" } }) !== 0) {
      throw new Error("completed_fill_legacy_outbox_written")
    }
  } catch (error) {
    failed = true
    throw error
  } finally {
    let cleanupFailed = false
    try { if (completedFillQueue && await completedFillQueue.isPaused() !== true) await completedFillQueue.pause() }
    catch { cleanupFailed = true }
    const cleanupWorker = worker
    try { if (cleanupWorker && !exited(cleanupWorker)) await stopFixture(cleanupWorker) }
    catch { cleanupFailed = true }
    const workerStopped = !cleanupWorker || exited(cleanupWorker)
    if (!workerStopped || cleanupWorker && cleanupWorker.exitCode !== 0) cleanupFailed = true
    if (workerStopped) {
      if (worker === cleanupWorker) worker = undefined
      try { if (applyInitiallyPaused && await applyQueue.isPaused() !== true) await applyQueue.pause(); else if (!applyInitiallyPaused && await applyQueue.isPaused()) await applyQueue.resume() }
      catch { cleanupFailed = true }
      try { if (turnInitiallyPaused && await turnQueue.isPaused() !== true) await turnQueue.pause(); else if (!turnInitiallyPaused && await turnQueue.isPaused()) await turnQueue.resume() }
      catch { cleanupFailed = true }
      try { if (subagentInitiallyPaused && await subagentQueue.isPaused() !== true) await subagentQueue.pause(); else if (!subagentInitiallyPaused && await subagentQueue.isPaused()) await subagentQueue.resume() }
      catch { cleanupFailed = true }
    }
    try { await stopReviewedBridge() } catch { cleanupFailed = true }
    vi.resetModules()
    if (priorDatabaseUrlForOrder === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = priorDatabaseUrlForOrder
    if (priorMode === undefined) delete process.env.COMPLETED_FILL_DISPATCH_MODE
    else process.env.COMPLETED_FILL_DISPATCH_MODE = priorMode
    if (priorSecret === undefined) delete process.env.AGENT_WORKER_SECRET
    else process.env.AGENT_WORKER_SECRET = priorSecret
    if (cleanupFailed) {
      if (failed) process.stderr.write("COMPLETED_FILL_ORDER_CLEANUP_UNCONFIRMED\n")
      else throw new Error("completed_fill_order_cleanup_unconfirmed")
    }
  }
}

async function assertNoReviewedSubmit(sessionId: string, applicationTaskId: string, userId: string, jobId: string) {
  expect(await testDb.submissionAttempt.count({ where: { userId, jobId } })).toBe(0)
  expect(await testDb.agentOutbox.count({ where: { aggregateId: sessionId, topic: "application.submit.dispatch" } })).toBe(0)
  expect((await submitQueueJobs()).filter(job => jsonString(job.data, "applicationTaskId") === applicationTaskId)).toHaveLength(0)
  const stats = await requestFixtureStats()
  expect(stats.reviewedSubmitCount).toBe(0)
  expect(stats.blocked).toEqual([])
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

type ReviewedSubmitDiagnosticScope = {
  userId: string; sessionId: string; fillTurnId: string; applicationTaskId: string; jobId: string; approvalId: string
  workerTaskId?: string; constraintHash?: string
}

const REVIEWED_BROWSER_MANUAL_STAGE_PREFIX = "REVIEWED_BROWSER_MANUAL_STAGE "
const REVIEWED_BROWSER_MANUAL_STAGES = new Set([
  "reviewed_cover_letter_field", "reviewed_pdf_binding", "reviewed_pdf_unavailable",
  "submit_control_missing", "unconfirmed_outcome", "other",
])
const REVIEWED_COVER_FIELD_STAGE_PREFIX = "REVIEWED_COVER_FIELD_STAGE "
const REVIEWED_COVER_FIELD_STAGES = new Set([
  "invalid_input", "aborted", "field_missing", "field_ambiguous", "wrong_element", "field_nonempty",
  "field_readonly", "field_disabled", "maxlength", "locator_error", "evaluate_error", "fill_error", "readback_error", "readback_mismatch",
])
const REVIEWED_SUBMIT_ROUTE_STAGE_PREFIX = "REVIEWED_SUBMIT_ROUTE_STAGE "
const REVIEWED_SUBMIT_ROUTE_STAGES = new Set([
  "not_armed", "armed_no_candidate", "candidate_without_marker", "fence_unavailable", "request_started",
])
const REVIEWED_SUBMIT_STOP_PROBE_PREFIX = "REVIEWED_SUBMIT_STOP_PROBE "
const REVIEWED_SUBMIT_STOP_PROBE_STAGES = new Set(["turn_completed", "durable_stop", "probe_unavailable"])
const REVIEWED_GREENHOUSE_FORM_VALIDITY_PREFIX = "REVIEWED_GREENHOUSE_FORM_VALIDITY "
const REVIEWED_GREENHOUSE_FORM_VALIDITY_STAGES = new Set(["valid", "invalid", "unavailable"])
const REVIEWED_SUBMIT_PRE_CANDIDATE_PREFIX = "REVIEWED_SUBMIT_PRE_CANDIDATE_STAGE "
const REVIEWED_SUBMIT_PRE_CANDIDATE_STAGES = new Set([
  "post_frame_unavailable", "wrong_source_page", "wrong_source_frame", "action_mismatch", "method_mismatch",
])

function diagnosticReviewedStage(lines: readonly string[] | null, prefix: string, allowed: ReadonlySet<string>): string {
  if (lines === null) return "unavailable"
  let stage: string | null = null
  for (const line of lines) {
    if (!line.startsWith(prefix)) continue
    if (stage !== null) return "ambiguous"
    stage = line.slice(prefix.length)
  }
  if (stage === null) return "missing"
  return allowed.has(stage) ? stage : "invalid"
}

function diagnosticReviewedBrowserManualStage(lines: readonly string[] | null): string {
  return diagnosticReviewedStage(lines, REVIEWED_BROWSER_MANUAL_STAGE_PREFIX, REVIEWED_BROWSER_MANUAL_STAGES)
}

function diagnosticReviewedWorkerStages(lines: readonly string[] | null, firstLineIndex: number) {
  const scoped = lines && Number.isSafeInteger(firstLineIndex) && firstLineIndex >= 0 && firstLineIndex <= lines.length
    ? lines.slice(firstLineIndex) : null
  return { browserStage: diagnosticReviewedBrowserManualStage(scoped),
    fieldStage: diagnosticReviewedStage(scoped, REVIEWED_COVER_FIELD_STAGE_PREFIX, REVIEWED_COVER_FIELD_STAGES),
    routeStage: diagnosticReviewedStage(scoped, REVIEWED_SUBMIT_ROUTE_STAGE_PREFIX, REVIEWED_SUBMIT_ROUTE_STAGES),
    stopProbeStage: diagnosticReviewedStage(scoped, REVIEWED_SUBMIT_STOP_PROBE_PREFIX, REVIEWED_SUBMIT_STOP_PROBE_STAGES),
    formValidityStage: diagnosticReviewedStage(scoped, REVIEWED_GREENHOUSE_FORM_VALIDITY_PREFIX, REVIEWED_GREENHOUSE_FORM_VALIDITY_STAGES),
    preCandidateStage: diagnosticReviewedStage(scoped, REVIEWED_SUBMIT_PRE_CANDIDATE_PREFIX, REVIEWED_SUBMIT_PRE_CANDIDATE_STAGES) }
}

function diagnosticReviewedSubmitMarker(markers: readonly { data: unknown }[], scope: ReviewedSubmitDiagnosticScope): string {
  if (markers.length === 0) return "missing"
  if (markers.length !== 1) return "ambiguous"
  const data = jsonRecord(markers[0]?.data)
  if (!data || Object.keys(data).sort().join(",") !== "applicationTaskId,approvalId,constraintHash,executionId,fillTurnId,jobId,sessionId,userId,workerTaskId"
    || typeof data.executionId !== "string" || !data.executionId.trim()) return "mismatch"
  if (!(data.applicationTaskId === scope.applicationTaskId && data.userId === scope.userId
    && data.sessionId === scope.sessionId && data.fillTurnId === scope.fillTurnId && data.jobId === scope.jobId
    && data.approvalId === scope.approvalId)) return "mismatch"
  if (!scope.workerTaskId || !scope.constraintHash) return "unverified"
  return data.workerTaskId === scope.workerTaskId && data.constraintHash === scope.constraintHash ? "exact" : "mismatch"
}

async function reportReviewedSubmitFailure(
  kind: "native" | "stop", scope: ReviewedSubmitDiagnosticScope, child: Child | undefined, firstLineIndex: number,
): Promise<void> {
  const stages = diagnosticReviewedWorkerStages(child?.lines ?? null, firstLineIndex)
  let result: unknown = { kind, attempt: { state: "unknown", errorCode: null }, marker: "unknown", ...stages }
  try {
    const snapshot = await beforeDeadline(async () => {
      const task = await testDb.applicationTask.findFirst({ where: { id: scope.applicationTaskId, userId: scope.userId,
        sessionId: scope.sessionId, fillTurnId: scope.fillTurnId, jobId: scope.jobId }, select: { id: true } })
      if (!task) return { attempt: { state: "unknown", errorCode: null }, marker: "unknown" }
      const [attempts, markers] = await Promise.all([
        testDb.submissionAttempt.findMany({ where: { receiptId: scope.approvalId, userId: scope.userId, jobId: scope.jobId },
          select: { state: true, errorCode: true }, take: 2 }),
        testDb.applicationTaskEvent.findMany({ where: { taskId: scope.applicationTaskId, type: "submission_execution_started", actor: "worker" },
          select: { data: true }, take: 2 }),
      ])
      return { attempt: diagnosticReviewedSubmitAttempt(attempts), marker: diagnosticReviewedSubmitMarker(markers, scope) }
    }, Date.now() + 2_000)
    result = { kind, ...snapshot, ...stages }
  } catch { /* Diagnostics do not replace the original failure. */ }
  try { process.stderr.write(`REVIEWED_SUBMIT_FAILURE ${JSON.stringify(result)}\n`) } catch { /* Ignore diagnostic output failure. */ }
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
  const sessionIds = [ids.session, ...reviewedScopes.map(scope => scope.sessionId)]
  const [submitOutbox, privateOutbox, tasks, sessionTurns, sessionSubagents] = await Promise.all([
    testDb.agentOutbox.findMany({ where: { aggregateId: { in: sessionIds }, topic: "application.submit.dispatch" }, select: { payload: true } }),
    testDb.agentOutbox.findMany({ where: { aggregateId: { in: sessionIds }, topic: "application.completed-fill.dispatch.v1" }, select: { payload: true } }),
    testDb.applicationTask.findMany({ where: { sessionId: { in: sessionIds } }, select: { id: true, workerTaskId: true } }),
    testDb.agentTurn.findMany({ where: { sessionId: { in: sessionIds } }, select: { id: true } }),
    testDb.subAgentTask.findMany({ where: { sessionId: { in: sessionIds } }, select: { id: true } }),
  ])
  const ownedSubmitJobIds = new Set(submitOutbox.map(row => jsonString(row.payload, "workerTaskId")).filter((id): id is string => Boolean(id)))
  const ownedPrivateJobIds = new Set(privateOutbox.map(row => jsonString(row.payload, "workerTaskId")).filter((id): id is string => Boolean(id)))
  for (const task of tasks) if (task.workerTaskId) ownedSubmitJobIds.add(task.workerTaskId)
  const ownedApplicationTaskIds = new Set(tasks.map(task => task.id))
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
    removeScopedQueueJobs(completedFillQueue, job => {
      const applicationTaskId = jsonString(job.data, "applicationTaskId")
      return Boolean(job.id && ownedPrivateJobIds.has(job.id)) && applicationTaskId !== undefined && ownedApplicationTaskIds.has(applicationTaskId)
    }, queueCleanupDeadline),
  ])
  const failedQueueCleanup = queueCleanup.some(result => result.status === "rejected")
  await testDb.agentOutbox.deleteMany({ where: { aggregateId: { in: sessionIds } } })
  for (const { userId, jobId } of reviewedScopes) await testDb.agentArtifact.deleteMany({ where: { userId, jobId } })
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

describeWithServices("ApplicationTask production full-loop PostgreSQL integration", () => {
  beforeAll(async () => {
    // This fixture creates a TaskGraph-bound fill; exercise the matching production PATCH route.
    priorApplicationFillTaskGraph = process.env.ENABLE_APPLICATION_FILL_TASKGRAPH
    priorWorkerSecret = process.env.AGENT_WORKER_SECRET
    priorDatabaseUrl = process.env.DATABASE_URL
    priorCompletedFillDispatchMode = process.env.COMPLETED_FILL_DISPATCH_MODE
    process.env.ENABLE_APPLICATION_FILL_TASKGRAPH = "1"
    checkTlsAndIsolation()
    if (!enabled) return
    await Promise.all(tlsPaths.map(name => access(process.env[name]!)))
    await assertEgressBlocked()
    applyQueue = new Queue("apply-tasks", { connection: { host: "127.0.0.1", port: 6379, db: 15 } })
    completedFillQueue = new Queue("apply-completed-fill-v1", { connection: { host: "127.0.0.1", port: 6379, db: 15 } })
    turnQueue = new Queue("agent-turns", { connection: { host: "127.0.0.1", port: 6379, db: 15 } })
    subagentQueue = new Queue("agent-subagents", { connection: { host: "127.0.0.1", port: 6379, db: 15 } })
    originalCompletedFillQueuePaused = await completedFillQueue.isPaused()
    const privateCounts = await completedFillQueue.getJobCounts(...ALL_QUEUE_STATES)
    if (!ALL_QUEUE_STATES.every(state => Number.isSafeInteger(privateCounts[state]) && privateCounts[state] === 0)) {
      throw new Error("completed_fill_private_queue_not_empty")
    }
    if (!originalCompletedFillQueuePaused) await completedFillQueue.pause()
    if (await completedFillQueue.isPaused() !== true) throw new Error("completed_fill_private_queue_pause_unconfirmed")
    await testDb.$connect()
    dbConnected = true
    site = spawnFixture("site")
    await waitLine(site, "FIXTURE_READY")
    worker = spawnFixture("worker")
    await waitLine(worker, "WORKER_READY", 90_000)
  }, 120_000)

  afterAll(async () => {
    let cleanupError: unknown
    reviewedBridgeUnavailable = false
    holdReviewedRetry = false
    if (reviewedQueuePaused && turnQueue) try { await turnQueue.resume(); reviewedQueuePaused = false } catch (error) { cleanupError = error }
    try { await stopFixture(worker) } catch (error) { cleanupError ??= error }
    try { await stopReviewedBridge() } catch (error) { cleanupError ??= error }
    try { await stopFixture(site) } catch (error) { cleanupError ??= error }
    try { await cleanRunArtifacts() } catch (error) { cleanupError ??= error }
    const queueCloseDeadline = Date.now() + 4_000
    if (!cleanupError && originalCompletedFillQueuePaused === false && completedFillQueue) {
      try { if (await completedFillQueue.isPaused()) await completedFillQueue.resume() } catch (error) { cleanupError ??= error }
    }
    try { await closeQueueWithinDeadline(applyQueue, queueCloseDeadline) } catch (error) { cleanupError ??= error }
    try { await closeQueueWithinDeadline(completedFillQueue, queueCloseDeadline) } catch (error) { cleanupError ??= error }
    try { await closeQueueWithinDeadline(turnQueue, queueCloseDeadline) } catch (error) { cleanupError ??= error }
    try { await closeQueueWithinDeadline(subagentQueue, queueCloseDeadline) } catch (error) { cleanupError ??= error }
    try { await testDb.$disconnect(); dbConnected = false } catch (error) { cleanupError ??= error }
    if (priorWorkerSecret === undefined) delete process.env.AGENT_WORKER_SECRET
    else process.env.AGENT_WORKER_SECRET = priorWorkerSecret
    if (priorDatabaseUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = priorDatabaseUrl
    if (priorCompletedFillDispatchMode === undefined) delete process.env.COMPLETED_FILL_DISPATCH_MODE
    else process.env.COMPLETED_FILL_DISPATCH_MODE = priorCompletedFillDispatchMode
    if (priorApplicationFillTaskGraph === undefined) delete process.env.ENABLE_APPLICATION_FILL_TASKGRAPH
    else process.env.ENABLE_APPLICATION_FILL_TASKGRAPH = priorApplicationFillTaskGraph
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
    const primaryUser = await testDb.user.create({ data: {
      id: ids.user, email: candidateEmail, name: candidateName, plan: "pro",
      phone: "+353000000000", location: "Dublin", personaFields: [
        { key: "firstName", value: "A" }, { key: "lastName", value: "B" },
      ],
    } })
    createdUsers = [primaryUser.id]
    const foreignUser = await testDb.user.create({ data: { id: ids.foreignUser, email: `${ids.foreignUser}@example.test`, name: "Other Candidate", plan: "pro" } })
    createdUsers.push(foreignUser.id)
    const job = await testDb.job.create({ data: {
      id: ids.job, userId: ids.user, company: "ApplyMate Synthetic Fixture Employer", role: "Software Engineer", location: "Dublin",
      url: "https://boards.greenhouse.io/example/jobs/1", description: "Synthetic role description for isolated form-fill testing.", keywords: "TypeScript", score: 92,
      workflowState: "ready_to_apply", status: "saved",
    } })
    const resume = await testDb.resume.create({ data: {
      id: ids.resume, userId: ids.user, name: "Synthetic Resume", isDefault: true,
      content: { basics: { name: candidateName, email: primaryUser.email }, experience: [], education: [], skills: [] },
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

  it("rejects a stale reviewed source before creating a Fill or submit approval", async () => {
    const scenario = await startReviewedSource("denied")
    await readReviewedSourceProof(scenario)
    const { approvalId, waitItemId, applicationTaskId, approve } = await issueReviewedWait(scenario, "denied")
    const before = await requestFixtureStats()
    await testDb.job.update({ where: { id: scenario.jobId, userId: scenario.userId },
      data: { description: "Synthetic description changed after the verified review." } })
    const stale = await approve("stale")
    expect(stale.status).toBe(409)
    expect(await jsonResponse(stale)).toMatchObject({ error: { code: "wait_scope_mismatch" } })
    expect(await testDb.agentApproval.findUniqueOrThrow({ where: { id: approvalId } })).toMatchObject({ status: "pending", decidedAt: null, consumedAt: null })
    expect(await testDb.agentItem.findUniqueOrThrow({ where: { id: waitItemId } })).toMatchObject({ status: "started", revision: 0 })
    expect(await testDb.applicationTask.findUniqueOrThrow({ where: { id: applicationTaskId } })).toMatchObject({
      fillTurnId: null, workerTaskId: null, status: "waiting_for_user", checkpoint: "materials_ready" })
    expect(await testDb.applicationTaskEvent.count({ where: { taskId: applicationTaskId,
      type: { in: ["reviewed_material_source_bound", "reviewed_application_fill_browser_started", "form_filled"] } } })).toBe(0)
    expect(await testDb.agentOutbox.count({ where: { aggregateId: scenario.sessionId, topic: "agent.reviewed-fill.dispatch" } })).toBe(0)
    expect(await testDb.agentApproval.count({ where: { userId: scenario.userId, sessionId: scenario.sessionId, type: "submit_application" } })).toBe(0)
    const after = await requestFixtureStats()
    expect(after.submitCount).toBe(before.submitCount)
    expect(after.reviewedGetCount).toBe(before.reviewedGetCount)
    expect(after.reviewedMaterialExactCount).toBe(before.reviewedMaterialExactCount)
    await assertNoReviewedSubmit(scenario.sessionId, applicationTaskId, scenario.userId, scenario.jobId)
  }, 300_000)

  it("keeps an accepted handoff pending while its bridge is unavailable, then recovers a lost acknowledgement once", async () => {
    const bridgeOffset = reviewedBridgeAttempts.length
    const scenario = await startReviewedSource("positive"), proof = await readReviewedSourceProof(scenario)
    const { userId, sessionId, jobId, sourceTurnId, resumeId } = scenario
    const { approvalId, waitItemId, reviewTurnId, applicationTaskId, approve } = await issueReviewedWait(scenario, "positive")
    const { GET: getApplicationTasks } = await import("@/app/api/agent/application-tasks/route")
    const assertDeliveryProjection = async (pending: boolean) => {
      const path = `/api/agent/application-tasks?projection=reviewed-fill-delivery&sessionId=${encodeURIComponent(sessionId)}`
      const response = await getApplicationTasks(apiRequest(path, scenario.token, "GET"))
      expect(response.status).toBe(200)
      expect(response.headers.get("cache-control")).toBe("no-store, private")
      const body = await jsonResponse(response)
      const tasks = body.tasks
      const entry = Array.isArray(tasks) && tasks.length === 1 ? jsonRecord(tasks[0]) : null
      expect(Object.keys(body).length === 1 && Array.isArray(tasks) && (pending
        ? Boolean(entry && Object.keys(entry).length === 2 && entry.id === applicationTaskId && entry.reviewedFillDelivery === "pending")
        : tasks.length === 0)).toBe(true)
    }
    const before = await requestFixtureStats()
    if (!turnQueue || !worker) throw new Error("reviewed_worker_or_turn_queue_unavailable")
    const original = worker
    await turnQueue.pause()
    try {
      reviewedBridgeUnavailable = true
      const decision = await approve("positive")
      expect(decision.status).toBe(202)
      expect(await jsonResponse(decision)).toMatchObject({ waitId: approvalId, turnId: reviewTurnId, status: "approved", disposition: "resolved" })
      const outboxes = await testDb.agentOutbox.findMany({ where: { topic: "agent.reviewed-fill.dispatch", aggregateId: sessionId } })
      expect(outboxes).toHaveLength(1)
      const handoff = outboxes[0]!
      reviewedTargetOutboxId = handoff.id
      reviewedTargetScope = { userId, sessionId, predecessorTurnId: reviewTurnId }
      expect(handoff).toMatchObject({ idempotencyKey: `agent-reviewed-fill:${approvalId}`, publishedAt: null, attemptCount: 0 })
      expect(handoff.payload).toEqual({ schemaVersion: "agent-harness.v2.reviewed-fill-handoff.v1", approvalId, userId,
        sessionId, applicationTaskId, predecessorTurnId: reviewTurnId })
      await pollReviewed("reviewed_fill_unavailable_bridge_attempt_missing", async () => reviewedBridgeAttempts.some(
        attempt => attempt.outboxId === handoff.id && attempt.unavailable && attempt.status === null && !attempt.lost) ? true : null, 5_000)
      expect(await testDb.agentOutbox.findUniqueOrThrow({ where: { id: handoff.id }, select: { publishedAt: true, attemptCount: true } }))
        .toEqual({ publishedAt: null, attemptCount: 0 })
      expect(await testDb.applicationTask.findUniqueOrThrow({ where: { id: applicationTaskId }, select: { fillTurnId: true } }))
        .toEqual({ fillTurnId: null })
      await assertDeliveryProjection(true)
      expect(await testDb.agentInput.count({ where: { userId, sessionId, clientMessageId: handoff.idempotencyKey } })).toBe(0)
      expect(await testDb.agentApproval.findUniqueOrThrow({ where: { id: approvalId }, select: { status: true, consumedAt: true } }))
        .toEqual({ status: "approved", consumedAt: null })
      expect((await requestFixtureStats()).reviewedGetCount).toBe(before.reviewedGetCount)
      expect(await testDb.applicationTaskEvent.count({ where: { taskId: applicationTaskId,
        type: { in: ["reviewed_application_fill_browser_started", "form_filled"] } } })).toBe(0)
      await assertNoReviewedSubmit(sessionId, applicationTaskId, userId, jobId)

      reviewedBridgeUnavailable = false
      await pollReviewed("reviewed_fill_deferred_delivery_missing", async () => reviewedBridgeAttempts.some(
        attempt => attempt.outboxId === handoff.id && attempt.status === "deferred" && !attempt.lost) ? true : null, 30_000)
      expect(await testDb.agentOutbox.findUniqueOrThrow({ where: { id: handoff.id }, select: { publishedAt: true, attemptCount: true } }))
        .toEqual({ publishedAt: null, attemptCount: 0 })
      expect(await testDb.applicationTask.findUniqueOrThrow({ where: { id: applicationTaskId }, select: { fillTurnId: true } }))
        .toEqual({ fillTurnId: null })
      expect((await requestFixtureStats()).reviewedGetCount).toBe(before.reviewedGetCount)
      await turnQueue.resume()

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
      await assertDeliveryProjection(false)
      expect((await requestFixtureStats()).reviewedGetCount).toBe(before.reviewedGetCount)
      expect(await testDb.applicationTaskEvent.count({ where: { taskId: applicationTaskId, type: "reviewed_application_fill_browser_started" } })).toBe(0)
      await assertNoReviewedSubmit(sessionId, applicationTaskId, userId, jobId)

      await stopFixture(original)
      expect(original.exitCode).toBe(0)
      worker = spawnFixture("reviewed-worker", userId)
      await waitLine(worker, "WORKER_READY", 90_000)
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
      const after = await pollReviewed("reviewed_letter_exact_browser_readback_missing", async () => {
        const stats = await requestFixtureStats()
        return stats.reviewedMaterialExactCount > before.reviewedMaterialExactCount ? stats : null
      }, 20_000)
      expect(after.submitCount).toBe(before.submitCount)
      expect(after.reviewedGetCount).toBeGreaterThan(before.reviewedGetCount)
      await assertNoReviewedSubmit(sessionId, applicationTaskId, userId, jobId)
    } finally {
      reviewedBridgeUnavailable = false
      holdReviewedRetry = false
      reviewedTargetOutboxId = null
      reviewedTargetScope = null
      if (await turnQueue.isPaused()) await turnQueue.resume()
      reviewedQueuePaused = false
    }
  }, 300_000)

  it("submits the exact reviewed materials only after a separate approval to the isolated multipart receiver", async () => {
    const scenario = await startReviewedSource("submit"), proof = await readReviewedSourceProof(scenario)
    const { userId, sessionId, jobId, sourceTurnId, resumeId } = scenario
    const { applicationTaskId, reviewTurnId, approve } = await issueReviewedWait(scenario, "submit")
    const before = await requestFixtureStats()
    const reviewDecision = await approve("submit")
    expect(reviewDecision.status).toBe(202)
    const accepted = await jsonResponse(reviewDecision)
    expect(accepted.status === "approved" && accepted.turnId === reviewTurnId && accepted.disposition === "resolved").toBe(true)
    const fill = await pollReviewed("reviewed_submit_fill_timeout", async () => {
      const task = await testDb.applicationTask.findUniqueOrThrow({ where: { id: applicationTaskId } })
      if (task.status === "failed") throw new Error("reviewed_submit_fill_failed")
      return task.status === "waiting_for_authorization" && task.checkpoint === "form_filled" ? task : null
    }, 150_000)
    const fillTurnId = fill.fillTurnId
    if (!fillTurnId) throw new Error("reviewed_submit_fill_turn_missing")
    expect(fill.userId === userId && fill.sessionId === sessionId && fill.jobId === jobId && fill.resumeId === resumeId
      && fill.fillTurnUserId === userId && fill.fillTurnSessionId === sessionId).toBe(true)
    const browserProofs = await testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId,
      type: "reviewed_application_fill_browser_started", actor: "worker" }, select: { data: true } })
    expect(browserProofs).toHaveLength(1)
    const binding = parseReviewedApplicationFillBrowserStartEvent(browserProofs[0]?.data)
    expect(Boolean(binding && binding.userId === userId && binding.sessionId === sessionId && binding.jobId === jobId
      && binding.applicationTaskId === applicationTaskId && binding.fillTurnId === fillTurnId
      && canonicalJson(binding.proof) === canonicalJson(proof))).toBe(true)
    if (!binding) throw new Error("reviewed_submit_binding_missing")
    const approvals = await testDb.agentApproval.findMany({ where: { userId, sessionId, taskId: applicationTaskId,
      turnId: fillTurnId, type: "submit_application" } })
    expect(approvals).toHaveLength(1)
    const submit = approvals[0]!
    expect(submit.status === "pending" && submit.consumedAt === null && submit.decidedAt === null && submit.jobId === jobId).toBe(true)
    expect(await testDb.agentItem.count({ where: { id: `agent-wait:approval:${submit.id}`, sessionId, turnId: fillTurnId,
      type: "approval_request", status: "started" } })).toBe(1)
    const material = await bindReviewedApplicationSubmissionMaterial(submit.payload, binding.proof)
    const commitment = await hashReviewedApplicationMaterialProof(proof)
    const manifest = await testDb.agentArtifact.findUniqueOrThrow({ where: { id: `application:${applicationTaskId}` } })
    expect(Boolean(material && commitment && material.reviewedCoverLetterHash === commitment
      && submit.materialHash === await hashApplicationSubmissionMaterial(material)
      && isApplicationSubmissionManifest(manifest.content)
      && canonicalJson(manifest.content) === canonicalJson({ schemaVersion: "agent-harness.application-submission.v2", ...material, answersHash: submit.answersHash })
      && manifest.hash === `sha256:${submit.resourceHash}`)).toBe(true)
    expect((await requestFixtureStats()).reviewedNativeSubmitCount).toBe(before.reviewedNativeSubmitCount)
    await assertNoReviewedSubmit(sessionId, applicationTaskId, userId, jobId)

    const token = await signedBearer(userId)
    const { GET: getApproval } = await import("@/app/api/agent/sessions/[id]/approvals/[approvalId]/route")
    const receiptResponse = await getApproval(apiRequest(`/api/agent/sessions/${sessionId}/approvals/${submit.id}`, token, "GET"), {
      params: Promise.resolve({ id: sessionId, approvalId: submit.id }),
    })
    expect(receiptResponse.status).toBe(200)
    const receiptNonce = jsonString(await jsonResponse(receiptResponse), "receiptNonce")
    if (!receiptNonce) throw new Error("reviewed_submit_receipt_missing")
    const { POST: approvalAction } = await import("@/app/api/agent/sessions/[id]/actions/route")
    const actionPath = `/api/agent/sessions/${sessionId}/actions`
    const action = { type: "approval_response", approvalId: submit.id, decision: "approved", receiptNonce }
    const decide = () => approvalAction(apiRequest(actionPath, token, "POST", action), { params: Promise.resolve({ id: sessionId }) })
    const submitWorker = worker, submitWorkerLineOffset = submitWorker?.lines.length ?? 0
    expect((await decide()).status).toBe(200)
    const completed = await pollReviewed("reviewed_native_submit_timeout", async () => {
      const attempt = await testDb.submissionAttempt.findUnique({ where: { receiptId: submit.id } })
      if (attempt?.state === "failed") {
        await reportReviewedSubmitFailure("native", { userId, sessionId, fillTurnId, applicationTaskId, jobId, approvalId: submit.id },
          submitWorker, submitWorkerLineOffset)
        throw new Error("reviewed_native_submit_failed")
      }
      return attempt?.state === "submitted" && attempt.userId === userId && attempt.jobId === jobId ? attempt : null
    }, 150_000)
    expect(completed.responseRef !== null).toBe(true)
    const outboxes = await testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: "application.submit.dispatch" } })
    expect(outboxes).toHaveLength(1)
    const payload = jsonRecord(outboxes[0]!.payload)
    const workerTaskId = jsonString(payload, "workerTaskId")
    if (!payload || !workerTaskId) throw new Error("reviewed_submit_worker_task_missing")
    expect(payload.applicationTaskId === applicationTaskId && payload.userId === userId && payload.jobId === jobId
      && payload.sessionId === sessionId && payload.fillTurnId === fillTurnId && payload.receiptId === submit.id).toBe(true)
    const terminals = await waitForSubmissionTerminalProof({ taskId: applicationTaskId, userId, jobId, sessionId, fillTurnId,
      workerTaskId, approvalId: submit.id, constraintHash: payload.constraintHash })
    expect(jsonRecord(terminals[0]?.data)?.terminalState).toBe("completed")
    expect((await testDb.agentApproval.findUniqueOrThrow({ where: { id: submit.id } })).status).toBe("consumed")
    expect(await testDb.applicationTask.count({ where: { id: applicationTaskId, userId, sessionId, jobId, fillTurnId,
      status: "submitted", checkpoint: "submission_verified" } })).toBe(1)
    const observed = await requestFixtureStats()
    expect(observed.reviewedNativeSubmitCount - before.reviewedNativeSubmitCount).toBe(1)
    expect(observed.reviewedNativeExactCount - before.reviewedNativeExactCount).toBe(1)
    const replay = await decide()
    expect(replay.status).toBe(200)
    expect((await jsonResponse(replay)).duplicate).toBe(true)
    await delay(1_000)
    expect((await requestFixtureStats()).reviewedNativeSubmitCount - before.reviewedNativeSubmitCount).toBe(1)
    const replayJobs = (await submitQueueJobs()).filter(job => jsonString(job.data, "applicationTaskId") === applicationTaskId)
    expect(replayJobs.length === 1 && replayJobs[0]?.id === workerTaskId).toBe(true)
    expect(await replayJobs[0]!.getState()).toBe("completed")
    expect(await testDb.submissionAttempt.count({ where: { receiptId: submit.id, userId, jobId } })).toBe(1)
    expect(await testDb.agentOutbox.count({ where: { aggregateId: sessionId, topic: "application.submit.dispatch" } })).toBe(1)
    expect(sourceTurnId === proof.sourceTurnId).toBe(true)
  }, 300_000)

  it("stops the exact reviewed submission after its committed start marker and before native release", async () => {
    const scenario = await startReviewedSource("stop").catch(() => { throw new Error("reviewed_stop_source_unavailable") })
    const proof = await readReviewedSourceProof(scenario).catch(() => { throw new Error("reviewed_stop_source_proof_invalid") })
    const { userId, sessionId, jobId } = scenario
    const { applicationTaskId, reviewTurnId, approve } = await issueReviewedWait(scenario, "stop").catch(() => { throw new Error("reviewed_stop_review_wait_invalid") })
    const before = await requestFixtureStats()
    expect((await approve("stop")).status).toBe(202)
    const fill = await pollReviewed("reviewed_stop_fill_timeout", async () => {
      const task = await testDb.applicationTask.findUniqueOrThrow({ where: { id: applicationTaskId } })
      if (task.status === "failed") throw new Error("reviewed_stop_fill_failed")
      return task.status === "waiting_for_authorization" && task.checkpoint === "form_filled" ? task : null
    }, 150_000)
    const fillTurnId = fill.fillTurnId
    if (!fillTurnId || !turnQueue || !applyQueue || !worker) throw new Error("reviewed_stop_fixture_scope_missing")
    expect(fill.userId === userId && fill.sessionId === sessionId && fill.jobId === jobId
      && fill.fillTurnUserId === userId && fill.fillTurnSessionId === sessionId).toBe(true)
    const browserProofs = await testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId,
      type: "reviewed_application_fill_browser_started", actor: "worker" }, select: { data: true } })
    const binding = parseReviewedApplicationFillBrowserStartEvent(browserProofs[0]?.data)
    expect(browserProofs.length === 1 && Boolean(binding && binding.userId === userId && binding.sessionId === sessionId
      && binding.applicationTaskId === applicationTaskId && binding.fillTurnId === fillTurnId && binding.jobId === jobId
      && canonicalJson(binding.proof) === canonicalJson(proof))).toBe(true)
    await pollReviewed("reviewed_stop_wait_not_parked", async () => {
      const turn = await testDb.agentTurn.findFirst({ where: { id: fillTurnId, userId, sessionId },
        select: { status: true, leaseOwnerId: true, leaseExpiresAt: true } })
      return turn?.status === "waiting_for_approval" && turn.leaseOwnerId === null && turn.leaseExpiresAt === null ? true : null
    })
    const approvals = await testDb.agentApproval.findMany({ where: { userId, sessionId, taskId: applicationTaskId,
      turnId: fillTurnId, jobId, type: "submit_application" } })
    expect(approvals.length === 1 && approvals[0]?.status === "pending" && approvals[0]?.consumedAt === null).toBe(true)
    const submit = approvals[0]!
    expect(await testDb.submissionAttempt.count({ where: { userId, jobId } })).toBe(0)
    expect(await testDb.agentOutbox.count({ where: { aggregateId: sessionId, topic: "application.submit.dispatch" } })).toBe(0)
    expect((await submitQueueJobs()).filter(job => jsonString(job.data, "applicationTaskId") === applicationTaskId).length).toBe(0)
    expect((await requestFixtureStats()).reviewedNativeSubmitCount - before.reviewedNativeSubmitCount).toBe(0)
    let stopWorker: Child | undefined
    let turnPaused = false, applyPaused = false
    let failed = false
    try {
      await turnQueue.pause(); turnPaused = true
      await applyQueue.pause(); applyPaused = true
      const previous = worker
      await stopFixture(previous)
      if (previous.exitCode !== 0) throw new Error("reviewed_stop_previous_worker_join_unconfirmed")
      worker = undefined
      stopWorker = spawnFixture("reviewed-stop-worker", userId); worker = stopWorker
      await waitLine(stopWorker, "WORKER_READY", 90_000)
      const token = await signedBearer(userId)
      const { GET: getApproval } = await import("@/app/api/agent/sessions/[id]/approvals/[approvalId]/route")
      const receiptResponse = await getApproval(apiRequest(`/api/agent/sessions/${sessionId}/approvals/${submit.id}`, token, "GET"), {
        params: Promise.resolve({ id: sessionId, approvalId: submit.id }),
      })
      expect(receiptResponse.status).toBe(200)
      const receiptNonce = jsonString(await jsonResponse(receiptResponse), "receiptNonce")
      if (!receiptNonce) throw new Error("reviewed_stop_receipt_missing")
      const { POST: approvalAction } = await import("@/app/api/agent/sessions/[id]/actions/route")
      const actionPath = `/api/agent/sessions/${sessionId}/actions`
      const action = { type: "approval_response", approvalId: submit.id, decision: "approved", receiptNonce }
      const decide = () => approvalAction(apiRequest(actionPath, token, "POST", action), { params: Promise.resolve({ id: sessionId }) })
      const submitWorkerLineOffset = stopWorker.lines.length
      expect((await decide()).status).toBe(200)
      const outboxes = await testDb.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: "application.submit.dispatch" } })
      expect(outboxes.length).toBe(1)
      const payload = jsonRecord(outboxes[0]!.payload)
      const workerTaskId = jsonString(payload, "workerTaskId"), constraintHash = jsonString(payload, "constraintHash")
      if (!payload || !workerTaskId || !constraintHash) throw new Error("reviewed_stop_submit_identity_missing")
      expect(payload.applicationTaskId === applicationTaskId && payload.userId === userId && payload.jobId === jobId
        && payload.sessionId === sessionId && payload.fillTurnId === fillTurnId && payload.receiptId === submit.id).toBe(true)
      const turn = await pollReviewed("reviewed_stop_wakeup_not_queued", async () => {
        const current = await testDb.agentTurn.findFirst({ where: { id: fillTurnId, userId, sessionId },
          select: { status: true, revision: true, leaseOwnerId: true, leaseExpiresAt: true } })
        return current?.status === "queued" && current.leaseOwnerId === null && current.leaseExpiresAt === null ? current : null
      })
      if (!stopWorker.stdin) throw new Error("reviewed_stop_control_unavailable")
      const scope = { userId, sessionId, fillTurnId, applicationTaskId, jobId, approvalId: submit.id, workerTaskId, constraintHash }
      stopWorker.stdin.write(`arm-reviewed-submit-stop ${JSON.stringify(scope)}\n`)
      await waitLine(stopWorker, "REVIEWED_SUBMIT_STOP_ARMED")
      await applyQueue.resume(); applyPaused = false
      try {
        await waitLine(stopWorker, "REVIEWED_SUBMIT_STOP_MARKER_COMMITTED", 120_000)
      } catch (error) {
        await reportReviewedSubmitFailure("stop", scope, stopWorker, submitWorkerLineOffset)
        throw error
      }
      const starts = await testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId,
        type: "submission_execution_started", actor: "worker" }, select: { data: true } })
      const start = jsonRecord(starts[0]?.data)
      const executionId = jsonString(start, "executionId")
      expect(starts.length === 1 && Boolean(executionId) && start?.applicationTaskId === applicationTaskId
        && start?.userId === userId && start?.sessionId === sessionId && start?.fillTurnId === fillTurnId
        && start?.jobId === jobId && start?.workerTaskId === workerTaskId && start?.approvalId === submit.id
        && start?.constraintHash === constraintHash).toBe(true)
      const currentTurn = await testDb.agentTurn.findFirst({ where: { id: fillTurnId, userId, sessionId }, select: { status: true, revision: true } })
      expect(currentTurn?.status === "queued" && currentTurn.revision === turn.revision).toBe(true)
      const { POST: interrupt } = await import("@/app/api/agent/sessions/[id]/turns/[turnId]/interrupt/route")
      const stopCommandId = `reviewed-stop-${runId}`
      const stopResponse = await interrupt(apiRequest(`/api/agent/sessions/${sessionId}/turns/${fillTurnId}/interrupt`, token, "POST", {
        clientMessageId: stopCommandId, expectedRevision: turn.revision,
      }), { params: Promise.resolve({ id: sessionId, turnId: fillTurnId }) })
      expect(stopResponse.status).toBe(202)
      const stopResult = await jsonResponse(stopResponse)
      const stopInputId = jsonString(stopResult, "inputId")
      if (!stopInputId) throw new Error("reviewed_stop_input_missing")
      expect(stopResult.disposition === "interrupted" && stopResult.turnId === fillTurnId).toBe(true)
      const eventKey = `agent-command:${stopCommandId}`
      const [stoppedTurn, stopInputs, stopEvents] = await Promise.all([
        testDb.agentTurn.findFirst({ where: { id: fillTurnId, userId, sessionId }, select: { status: true } }),
        testDb.agentInput.findMany({ where: { id: stopInputId, userId, sessionId, targetTurnId: fillTurnId,
          clientMessageId: stopCommandId, delivery: "steer" }, take: 2 }),
        testDb.agentEvent.findMany({ where: { sessionId, turnId: fillTurnId,
          idempotencyKey: { in: [eventKey, `${eventKey}:turn-interrupted`] } }, take: 3 }),
      ])
      const stopInput = stopInputs[0], acceptedEvent = stopEvents.find(event => event.idempotencyKey === eventKey)
      const interruptedEvent = stopEvents.find(event => event.idempotencyKey === `${eventKey}:turn-interrupted`)
      const acceptedPayload = jsonRecord(acceptedEvent?.payload), interruptedPayload = jsonRecord(interruptedEvent?.payload)
      expect(stoppedTurn?.status === "interrupted" && stopInputs.length === 1 && stopEvents.length === 2
        && Boolean(acceptedEvent?.itemId) && acceptedEvent?.type === "input.accepted" && acceptedEvent.actor === "user"
        && acceptedEvent.taskId === null && acceptedEvent.correlationId === fillTurnId && acceptedEvent.causationId === null
        && acceptedEvent.sequence === stopInput?.acceptedSequence && String(acceptedEvent.sequence) === stopResult.sequence
        && Boolean(acceptedPayload && Object.keys(acceptedPayload).sort().join(",") === "clientMessageId,delivery,disposition,inputId,source")
        && acceptedPayload?.inputId === stopInputId && acceptedPayload.source === "user" && acceptedPayload.delivery === "steer"
        && acceptedPayload.disposition === "interrupted" && interruptedEvent?.type === "turn.interrupted"
        && interruptedEvent.actor === "orchestrator" && interruptedEvent.itemId === null && interruptedEvent.taskId === null
        && interruptedEvent.correlationId === fillTurnId && interruptedEvent.causationId === null
        && interruptedEvent.sequence > acceptedEvent.sequence && interruptedPayload?.reason === "command_interrupt"
        && interruptedPayload.turnId === "[REDACTED]" && Object.keys(interruptedPayload).sort().join(",") === "reason,turnId").toBe(true)
      stopWorker.stdin.write("release-reviewed-submit-stop\n")
      await waitLine(stopWorker, "REVIEWED_SUBMIT_STOP_RELEASED")
      await pollReviewed("reviewed_stop_settlement_timeout", async () => {
        const [task, attempt, facts] = await Promise.all([
          testDb.applicationTask.findUnique({ where: { id: applicationTaskId } }),
          testDb.submissionAttempt.findUnique({ where: { receiptId: submit.id } }),
          testDb.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId,
            type: { in: ["reviewed_submission_stopped_before_release", "reviewed_submission_stop_settled"] } }, select: { id: true, type: true, actor: true, data: true } }),
        ])
        if (task?.status !== "cancelled" || task.checkpoint !== "turn_stopped_before_submit" || attempt?.state !== "failed" || facts.length !== 2) return null
        const stopped = facts.find(fact => fact.type === "reviewed_submission_stopped_before_release")
        const settled = facts.find(fact => fact.type === "reviewed_submission_stop_settled")
        const stopData = jsonRecord(stopped?.data), settledData = jsonRecord(settled?.data)
        const stopKeys = ["applicationTaskId", "approvalId", "attemptId", "constraintHash", "executionId", "fillTurnId", "jobId",
          "outcome", "schemaVersion", "sessionId", "sourceTurnId", "stopAcceptedEventId", "stopInputId", "stopInterruptedEventId", "userId", "workerTaskId"]
        const matches = (data: Record<string, unknown> | null) => Boolean(data && data.applicationTaskId === applicationTaskId
          && data.userId === userId && data.sessionId === sessionId && data.fillTurnId === fillTurnId && data.jobId === jobId
          && data.approvalId === submit.id && data.workerTaskId === workerTaskId && data.constraintHash === constraintHash
          && data.executionId === executionId && data.sourceTurnId === scenario.sourceTurnId && data.attemptId === attempt.id
          && data.outcome === "never_granted" && data.stopInputId === stopInputId
          && data.stopAcceptedEventId === acceptedEvent?.id && data.stopInterruptedEventId === interruptedEvent?.id)
        return stopped?.actor === "worker" && settled?.actor === "worker" && matches(stopData) && matches(settledData)
          && stopData?.schemaVersion === "agent-harness.reviewed-submission-stop.v1"
          && settledData?.schemaVersion === "agent-harness.reviewed-submission-stop-settlement.v1"
          && Object.keys(stopData).sort().join(",") === stopKeys.sort().join(",")
          && Object.keys(settledData).sort().join(",") === [...stopKeys, "stopReceiptId", "attemptErrorHash"].sort().join(",")
          && typeof attempt.errorCode === "string" && attempt.errorCode.length > 0
          && settledData.attemptErrorHash === createHash("sha256").update(attempt.errorCode, "utf8").digest("hex")
          && settledData?.stopReceiptId === stopped.id && attempt.userId === userId && attempt.jobId === jobId && attempt.responseRef === null ? true : null
      }, 120_000)
      expect(await testDb.job.count({ where: { id: jobId, userId, status: "saved", workflowState: "ready_to_apply", appliedAt: null } })).toBe(1)
      expect((await testDb.agentApproval.findUniqueOrThrow({ where: { id: submit.id } })).status).toBe("consumed")
      expect((await requestFixtureStats()).reviewedNativeSubmitCount - before.reviewedNativeSubmitCount).toBe(0)
      expect((await decide()).status).toBe(409)
      await delay(1_000)
      const after = await requestFixtureStats()
      expect(after.reviewedNativeSubmitCount - before.reviewedNativeSubmitCount).toBe(0)
      expect(after.reviewedNativeExactCount - before.reviewedNativeExactCount).toBe(0)
      expect(after.reviewedSubmitCount).toBe(before.reviewedSubmitCount)
      expect(after.submitCount).toBe(before.submitCount)
      expect(after.blocked.length).toBe(0)
      expect(await testDb.submissionAttempt.count({ where: { receiptId: submit.id, userId, jobId } })).toBe(1)
      expect(await testDb.agentOutbox.count({ where: { aggregateId: sessionId, topic: "application.submit.dispatch" } })).toBe(1)
      expect(await testDb.applicationTaskEvent.count({ where: { taskId: applicationTaskId, type: "submission_evidence_recorded" } })).toBe(0)
      expect(await testDb.applicationTaskEvent.count({ where: { taskId: applicationTaskId, type: "form_filled", actor: "worker" } })).toBe(1)
      expect(await testDb.subAgentTask.count({ where: { sessionId, turnId: fillTurnId, role: "application_filler", taskType: "application_fill_for_review" } })).toBe(1)
      const turns = await testDb.agentTurn.findMany({ where: { userId, sessionId }, select: { id: true } })
      expect(turns.length === 3 && [scenario.sourceTurnId, reviewTurnId, fillTurnId].every(id => turns.some(turn => turn.id === id))).toBe(true)
    } catch (error) {
      failed = true
      throw error
    } finally {
      const cleanupWorker = stopWorker ?? worker
      let cleanupFailed = false
      try { if (cleanupWorker && !exited(cleanupWorker)) await stopFixture(cleanupWorker) } catch { cleanupFailed = true }
      const confirmedExit = !cleanupWorker || exited(cleanupWorker)
      if (!confirmedExit || cleanupWorker && cleanupWorker.exitCode !== 0) cleanupFailed = true
      if (confirmedExit) {
        if (worker === cleanupWorker) worker = undefined
        try { if (applyPaused && await applyQueue.isPaused()) await applyQueue.resume() } catch { cleanupFailed = true }
        try { if (turnPaused && await turnQueue.isPaused()) await turnQueue.resume() } catch { cleanupFailed = true }
      }
      if (cleanupFailed) {
        if (failed) process.stderr.write("REVIEWED_STOP_CLEANUP_UNCONFIRMED\n")
        else throw new Error("reviewed_stop_cleanup_unconfirmed")
      }
    }
  }, 300_000)

  it("publishes and consumes one reviewed completion after Stop wins before dispatch grant", async () => {
    await runReviewedCompletedFillStopOrder("stop-first")
  }, 300_000)

  it("publishes and consumes one reviewed completion when dispatch grant wins before Stop", async () => {
    await runReviewedCompletedFillStopOrder("grant-first")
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
