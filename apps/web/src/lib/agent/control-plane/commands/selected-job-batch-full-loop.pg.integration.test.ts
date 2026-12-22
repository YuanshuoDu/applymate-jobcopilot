import { randomUUID } from "node:crypto"
import { spawn, type ChildProcess } from "node:child_process"
import { resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

import { PrismaClient } from "@prisma/client"
import { schemaVersion, SELECTED_JOB_BATCH_SLOT_IDS, VERIFIED_SHORTLIST_SELECTION_SCHEMA, selectedJobBatchTemplatesForSlot } from "@jobcopilot/agent-protocol"
import { SignJWT } from "jose"
import { NextRequest } from "next/server"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"

import { EXTENSION_TOKEN_AUDIENCE, EXTENSION_TOKEN_ISSUER, getAuthJwtSecret } from "@/lib/auth-secret"
import { canonicalTaskGraphItemId } from "@/lib/agent/session/final-task-graph-source-detail"
import { parseFinalTaskGraphSourceManifest } from "@/lib/agent/session/final-task-graph-source-manifest"

vi.mock("@/lib/safe-auth", () => ({ safeAuth: async () => null }))

const PG_URL = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"
const REDIS_URL = "redis://127.0.0.1:6379/15"
const runId = randomUUID().replaceAll("-", "")
const userId = `batch-full-loop-user-${runId}`
const sessionId = `batch-full-loop-session-${runId}`
const sourceTurnId = `batch-full-loop-source-turn-${runId}`
const sourceRootId = `batch-full-loop-source-root-${runId}`
const sourceScoutId = `batch-full-loop-source-scout-${runId}`
const sourceGraphId = canonicalTaskGraphItemId(sourceRootId)
const jobIds = [`batch-full-loop-job-${runId}-1`, `batch-full-loop-job-${runId}-2`] as const
const clientMessageId = `batch-full-loop-command-${runId}`
const resumeId = `batch-full-loop-resume-${runId}`
const selectedJobIds = [...jobIds]
const objectiveRunId = randomUUID().replaceAll("-", "")
const objectiveUserId = `batch-full-loop-user-${objectiveRunId}`
const objectiveSessionId = `batch-full-loop-objective-session-${objectiveRunId}`
const objectiveResumeId = `batch-full-loop-objective-resume-${objectiveRunId}`
const objectiveJobIds = [randomUUID(), randomUUID()] as const
const objectiveJobRoles = ["Synthetic Objective Engineer Alpha", "Synthetic Objective Engineer Beta"] as const
const objectiveStartMessageId = `batch-full-loop-objective-start-${objectiveRunId}`
const objectiveBatchMessageId = `batch-full-loop-objective-batch-${objectiveRunId}`
const fixtureUserIds = new Set([userId])

type BatchCommand = Readonly<{
  sessionId: string
  clientMessageId: string
  source: Readonly<{ sessionId: string; sourceTurnId: string; rootTaskId: string; graphItemId: string; graphRevision: number }>
  selectedJobIds: readonly string[]
}>
const legacyBatchCommand: BatchCommand = {
  sessionId, clientMessageId,
  source: { sessionId, sourceTurnId, rootTaskId: sourceRootId, graphItemId: sourceGraphId, graphRevision: 1 },
  selectedJobIds,
}

function checkedUrl(value: string | undefined, kind: "postgres" | "redis"): string | null {
  if (!value) {
    if (process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true") throw new Error(`Selected Job batch full-loop requires disposable ${kind}`)
    return null
  }
  const url = new URL(value)
  const valid = kind === "postgres"
    ? process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE === "true" && value === PG_URL && process.env.DATABASE_URL === value
      && url.protocol === "postgresql:" && url.hostname === "127.0.0.1" && url.port === "5432"
      && url.username === "postgres" && url.password === "postgres" && url.pathname === "/applymate_agent_brain_ci"
      && !url.search && !url.hash
    : process.env.RUN_AGENT_TURN_REDIS_INTEGRATION === "1" && process.env.AGENT_TURN_REDIS_TEST_DISPOSABLE === "true"
      && value === REDIS_URL && process.env.REDIS_URL === value && url.protocol === "redis:"
      && url.hostname === "127.0.0.1" && url.port === "6379" && url.pathname === "/15"
      && !url.username && !url.password && !url.search && !url.hash
  if (!valid) throw new Error(`Selected Job batch full-loop rejects non-dedicated ${kind}`)
  return value
}

const databaseUrl = checkedUrl(process.env.AGENT_RUNTIME_PG_TEST_URL, "postgres")
const redisUrl = checkedUrl(process.env.AGENT_TURN_REDIS_TEST_URL, "redis")
if ((databaseUrl === null) !== (redisUrl === null)) throw new Error("Selected Job batch full-loop requires both disposable services")
if (databaseUrl && redisUrl && process.env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true") {
  throw new Error("Selected Job batch full-loop requires the explicit disposable PG guard")
}
const enabled = databaseUrl !== null && redisUrl !== null
const describeWithServices = enabled ? describe : describe.skip
const db = new PrismaClient({ datasources: { db: { url: databaseUrl ?? PG_URL } } })
const workerCwd = resolve(process.cwd(), "../worker")
const fixturePath = resolve(workerCwd, "src/queue/selected-job-batch-full-loop.fixture.mjs")
const reviewedProofFixturePath = resolve(workerCwd, "src/queue/selected-job-batch-reviewed-proof.fixture.mjs")

type Fixture = ChildProcess & { readonly lines: string[]; readonly errors: string[]; spawnFailed: boolean }
const REVIEWED_PROOF_DIAGNOSTIC_MARKER = "BATCH_REVIEWED_PROOF_DIAGNOSTIC"
const REVIEWED_PROOF_DIAGNOSTIC_OUTCOMES = ["proof_result", "child_exception"] as const
const REVIEWED_PROOF_DIAGNOSTIC_STAGES = ["unknown", "service_guard", "input", "module_load", "connect", "begin", "source_fence",
  "session_read", "turn_read", "owner_scope", "corrected_read", "initial_read", "stale_read", "rollback", "release", "pool_close", "complete"] as const
const REVIEWED_PROOF_QUERY_BOUNDARIES = ["none", "other_read", "turn_binding", "graph_binding", "task_context", "user_source",
  "job_source", "resume_source", "persona_source", "draft_head", "artifact_version", "review_receipt", "tool_items", "tool_events", "tool_lifecycle"] as const
const REVIEWED_PROOF_QUERY_ROWS = ["unavailable", "zero", "one", "two", "three_plus"] as const
type ReviewedProofDiagnostic = Readonly<{
  outcome: typeof REVIEWED_PROOF_DIAGNOSTIC_OUTCOMES[number]
  stage: typeof REVIEWED_PROOF_DIAGNOSTIC_STAGES[number]
  queryBoundary: typeof REVIEWED_PROOF_QUERY_BOUNDARIES[number]
  queryRows: typeof REVIEWED_PROOF_QUERY_ROWS[number]
  proofReadsCompleted: boolean
  corrected: boolean
  initial: boolean
  staleRevisionRejected: boolean
  queryFailure: boolean
}>
type ReviewedProofRun = Readonly<{ ok: true; diagnostic: null } | { ok: false; diagnostic: ReviewedProofDiagnostic | Readonly<{
  outcome: "timeout" | "spawn_error" | "invalid_output"; stage: "unknown"; queryBoundary: "none"; queryRows: "unavailable"
  proofReadsCompleted: false; corrected: false; initial: false; staleRevisionRejected: false; queryFailure: false
}> }>
let worker: Fixture | undefined
let connected = false
let routeDb: PrismaClient | undefined

function startWorker(modelPhase: "batch" | "objective" = "batch", ownerId = userId): Fixture {
  const child = spawn(process.execPath, ["--import", "tsx", "src/queue/selected-job-batch-full-loop.fixture.mjs"], {
    cwd: workerCwd,
    env: {
      ...process.env,
      CI: "true",
      DATABASE_URL: databaseUrl!, AGENT_RUNTIME_PG_TEST_URL: databaseUrl!,
      REDIS_URL: redisUrl!, AGENT_TURN_REDIS_TEST_URL: redisUrl!,
      AGENT_RUNTIME_PG_TEST_DISPOSABLE: "true", AGENT_RUNTIME_PG_TEST_REQUIRED: "true",
      AGENT_TURN_REDIS_TEST_DISPOSABLE: "true", RUN_AGENT_TURN_REDIS_INTEGRATION: "1",
      ENABLE_AGENT_TASK_GRAPH_PLANNING: "1", ENABLE_AGENT_CHILD_EXECUTION: "1", ENABLE_AGENT_WAIT_RESOLVER: "1",
      SELECTED_JOB_BATCH_FULL_LOOP_USER_ID: ownerId,
      SELECTED_JOB_BATCH_FULL_LOOP_MODEL_PHASE: modelPhase,
      ...(modelPhase === "objective" ? {
        SELECTED_JOB_BATCH_FULL_LOOP_OBJECTIVE_ROLES: objectiveJobRoles.join("\n"),
        SELECTED_JOB_BATCH_FULL_LOOP_OBJECTIVE_JOB_IDS: objectiveJobIds.join(","),
      } : {}),
    },
    stdio: ["pipe", "pipe", "pipe"],
  }) as Fixture
  Object.defineProperties(child, { lines: { value: [] }, errors: { value: [] }, spawnFailed: { value: false, writable: true } })
  child.on("error", () => { child.spawnFailed = true })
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

function childEnded(child: Fixture): boolean {
  return child.spawnFailed || child.exitCode !== null || child.signalCode !== null
}

function childState(child: Fixture) {
  return { exitCode: child.exitCode, signalCode: child.signalCode, spawnFailed: child.spawnFailed,
    stdoutLineCount: child.lines.length, stderrLineCount: child.errors.length }
}

async function waitForMarker(child: Fixture, marker: string, timeoutMs = 60_000): Promise<void> {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (child.lines.some(line => line === marker || line.startsWith(`${marker} `))) return
    if (childEnded(child)) throw new Error(`Selected Job batch Worker exited before ${marker}; ${JSON.stringify(childState(child))}`)
    await delay(25)
  }
  throw new Error(`Selected Job batch Worker did not reach ${marker}; ${JSON.stringify(childState(child))}`)
}

async function waitForExit(child: Fixture, timeoutMs: number): Promise<boolean> {
  if (childEnded(child)) return true
  return new Promise(resolveExit => {
    const timer = setTimeout(() => resolveExit(false), timeoutMs)
    child.once("exit", () => { clearTimeout(timer); resolveExit(true) })
    child.once("error", () => { clearTimeout(timer); resolveExit(true) })
  })
}

function waitForChildClose(child: ChildProcess, timeoutMs: number, hasClosed: () => boolean): Promise<boolean> {
  if (hasClosed()) return Promise.resolve(true)
  return new Promise(resolveClose => {
    let settled = false
    const finish = (closed: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.off("close", onClose)
      resolveClose(closed)
    }
    const onClose = () => finish(true)
    const timer = setTimeout(() => finish(hasClosed()), timeoutMs)
    child.once("close", onClose)
    if (hasClosed()) finish(true)
  })
}

async function stopWorker(child: Fixture | undefined): Promise<void> {
  if (!child || childEnded(child)) return
  child.stdin?.write("shutdown\n")
  if (!await waitForExit(child, 10_000)) {
    child.kill("SIGKILL")
    await waitForExit(child, 1_000)
  }
}

function decodeReviewedProofDiagnostic(line: string): ReviewedProofDiagnostic | null {
  const fields = line.split(" ")
  if (fields.length !== 10 || fields[0] !== REVIEWED_PROOF_DIAGNOSTIC_MARKER
    || !REVIEWED_PROOF_DIAGNOSTIC_OUTCOMES.includes(fields[1] as typeof REVIEWED_PROOF_DIAGNOSTIC_OUTCOMES[number])
    || !REVIEWED_PROOF_DIAGNOSTIC_STAGES.includes(fields[2] as typeof REVIEWED_PROOF_DIAGNOSTIC_STAGES[number])
    || !REVIEWED_PROOF_QUERY_BOUNDARIES.includes(fields[3] as typeof REVIEWED_PROOF_QUERY_BOUNDARIES[number])
    || !REVIEWED_PROOF_QUERY_ROWS.includes(fields[4] as typeof REVIEWED_PROOF_QUERY_ROWS[number])
    || fields.slice(5).some(value => value !== "true" && value !== "false")
    || fields[1] === "proof_result" && fields[2] === "unknown") return null
  const [outcome, stage, queryBoundary, queryRows, proofReadsCompleted, corrected, initial, staleRevisionRejected, queryFailure] = fields.slice(1)
  return { outcome: outcome as ReviewedProofDiagnostic["outcome"], stage: stage as ReviewedProofDiagnostic["stage"],
    queryBoundary: queryBoundary as ReviewedProofDiagnostic["queryBoundary"], queryRows: queryRows as ReviewedProofDiagnostic["queryRows"],
    proofReadsCompleted: proofReadsCompleted === "true", corrected: corrected === "true", initial: initial === "true",
    staleRevisionRejected: staleRevisionRejected === "true", queryFailure: queryFailure === "true" }
}

function reviewedProofRunFailure(outcome: "timeout" | "spawn_error" | "invalid_output"): ReviewedProofRun {
  return { ok: false, diagnostic: { outcome, stage: "unknown", queryBoundary: "none", queryRows: "unavailable",
    proofReadsCompleted: false, corrected: false, initial: false, staleRevisionRejected: false, queryFailure: false } }
}

function reviewedProofChildException(): ReviewedProofRun {
  return { ok: false, diagnostic: { outcome: "child_exception", stage: "unknown", queryBoundary: "none", queryRows: "unavailable",
    proofReadsCompleted: false, corrected: false, initial: false, staleRevisionRejected: false, queryFailure: false } }
}

async function runReviewedProofFixture(input: unknown): Promise<ReviewedProofRun> {
  const child = spawn(process.execPath, ["--import", "tsx", reviewedProofFixturePath], {
    cwd: workerCwd,
    env: { ...process.env, CI: "true", DATABASE_URL: databaseUrl!, AGENT_RUNTIME_PG_TEST_URL: databaseUrl!,
      REDIS_URL: redisUrl!, AGENT_TURN_REDIS_TEST_URL: redisUrl!, AGENT_RUNTIME_PG_TEST_DISPOSABLE: "true",
      AGENT_RUNTIME_PG_TEST_REQUIRED: "true", AGENT_TURN_REDIS_TEST_DISPOSABLE: "true",
      RUN_AGENT_TURN_REDIS_INTEGRATION: "1", SELECTED_JOB_BATCH_FULL_LOOP_USER_ID: userId },
    stdio: ["pipe", "pipe", "pipe"],
  })
  let pending = "", successCount = 0, unexpectedOutput = false
  const diagnostics: ReviewedProofDiagnostic[] = []
  let spawnError = false, inputWriteError = false, childClosed = false
  const consumeLine = (line: string) => {
    if (line === "BATCH_REVIEWED_PROOF_RESULT true true true") successCount++
    else {
      const decoded = decodeReviewedProofDiagnostic(line)
      if (decoded) diagnostics.push(decoded)
      else unexpectedOutput = true
    }
  }
  child.on("error", () => { spawnError = true })
  child.once("close", () => { childClosed = true })
  child.stdin?.on("error", () => { inputWriteError = true })
  child.stderr?.resume()
  child.stdout?.setEncoding("utf8")
  child.stdout?.on("data", chunk => {
    pending += String(chunk)
    if (pending.length > 256) { pending = ""; unexpectedOutput = true; return }
    const parts = pending.split("\n")
    pending = parts.pop() ?? ""
    for (const line of parts.map(value => value.trim()).filter(Boolean)) consumeLine(line)
  })
  const closed = waitForChildClose(child, 30_000, () => childClosed)
  child.stdin?.end(`${JSON.stringify(input)}\n`)
  if (!await closed) { child.kill("SIGKILL"); await waitForChildClose(child, 1_000, () => childClosed); return reviewedProofRunFailure("timeout") }
  if (pending.trim()) consumeLine(pending.trim())
  if (spawnError) return reviewedProofRunFailure("spawn_error")
  if (unexpectedOutput || successCount + diagnostics.length > 1) return reviewedProofRunFailure("invalid_output")
  if (successCount + diagnostics.length === 0) {
    return child.exitCode !== 0 || child.signalCode !== null || inputWriteError
      ? reviewedProofChildException() : reviewedProofRunFailure("invalid_output")
  }
  if (successCount === 1 && child.exitCode === 0 && !inputWriteError) return { ok: true, diagnostic: null }
  const diagnostic = diagnostics[0]
  if (diagnostic && (diagnostic.outcome === "proof_result" && child.exitCode === 0
    || diagnostic.outcome === "child_exception" && child.exitCode !== 0)) return { ok: false, diagnostic }
  if (successCount === 1 && child.exitCode !== 0) return reviewedProofChildException()
  return reviewedProofRunFailure("invalid_output")
}

describe("reviewed batch proof diagnostic marker", () => {
  it("decodes only the closed enum and boolean fields", () => {
    expect(decodeReviewedProofDiagnostic(`${REVIEWED_PROOF_DIAGNOSTIC_MARKER} proof_result complete tool_events one true false true true false`))
      .toEqual({ outcome: "proof_result", stage: "complete", queryBoundary: "tool_events", queryRows: "one",
        proofReadsCompleted: true, corrected: false, initial: true, staleRevisionRejected: true, queryFailure: false })
    expect(decodeReviewedProofDiagnostic(`${REVIEWED_PROOF_DIAGNOSTIC_MARKER} child_exception unknown none unavailable false false false false true`))
      .toEqual({ outcome: "child_exception", stage: "unknown", queryBoundary: "none", queryRows: "unavailable",
        proofReadsCompleted: false, corrected: false, initial: false, staleRevisionRejected: false, queryFailure: true })
    expect(decodeReviewedProofDiagnostic(`${REVIEWED_PROOF_DIAGNOSTIC_MARKER} proof_result unknown none unavailable true false true true false`)).toBeNull()
    expect(decodeReviewedProofDiagnostic(`${REVIEWED_PROOF_DIAGNOSTIC_MARKER} proof_result complete tool_events one true false true true false extra`)).toBeNull()
    expect(decodeReviewedProofDiagnostic(`${REVIEWED_PROOF_DIAGNOSTIC_MARKER} child_exception corrected_read tool_events unavailable true false false false true`))
      .toMatchObject({ outcome: "child_exception", stage: "corrected_read", queryBoundary: "tool_events", queryFailure: true })
    expect(decodeReviewedProofDiagnostic(`${REVIEWED_PROOF_DIAGNOSTIC_MARKER} proof_result corrected_read private_table zero true false false false false`)).toBeNull()
  })
})

function plain(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : null
  } catch { return null }
}

const DIAGNOSTIC_STATUSES = ["queued", "in_progress", "waiting_for_user", "waiting_for_approval", "running", "retrying", "waiting", "streaming", "started", "completed", "failed", "interrupted", "cancelled", "closed"] as const
const DIAGNOSTIC_ROLES = ["orchestrator", "writer", "reviewer", "scout", "analyst", "prepare", "auditor"] as const
const DIAGNOSTIC_SUMMARY_ROLES = ["orchestrator", "writer", "reviewer", "other"] as const
const DIAGNOSTIC_TOOLS = ["agent.plan", "agent.wait", "jobs.search", "jobs.get", "cover_letter.draft", "artifact.version.read", "artifact.review"] as const
const DIAGNOSTIC_RESULTS = ["accepted", "duplicate", "ready", "waiting", "passed", "needs_revision", "rejected", "stale", "completed", "failed", "partial", "prepared", "skipped"] as const
const DIAGNOSTIC_FAILURE_CODES = new Set([
  "budget_exhausted", "business_precondition_failed", "child_context_owner_mismatch", "child_resume_unavailable",
  "cover_letter_base_unavailable", "discovery_memory_overflow", "final_unverified", "fixture_child_owner_mismatch",
  "fixture_cross_slot_plan_not_rejected", "fixture_plan_receipt_invalid", "fixture_reviewer_read_receipt_invalid",
  "fixture_reviewer_tool_receipt_invalid", "fixture_selected_job_context_missing", "fixture_turn_owner_mismatch",
  "fixture_wait_limit_exceeded", "fixture_wait_receipt_invalid", "fixture_writer_tool_receipt_invalid", "input_changed",
  "invalid_output", "invalid_provenance", "invalid_structured_result", "no_progress", "not_found", "persistence_conflict",
  "precondition_failed", "receipt_conflict", "root_terminal", "selected_job_base_resume_missing", "selected_job_batch_completion_unavailable",
  "selected_job_batch_plan_invalid", "selected_job_batch_unavailable", "selected_job_context_unavailable", "selected_job_input_unavailable",
  "selected_job_not_found", "selected_job_output_contract_unavailable", "selected_job_scope_invalid", "selected_job_sources_unavailable",
  "stale_hash", "stale_source", "task_fence_denied", "task_graph_revision_mismatch", "task_graph_runtime_dependencies_unavailable",
  "task_graph_schedule_failed", "task_graph_templates_unavailable", "task_graph_verification_unverified", "tool_execution_failed",
  "turn_execution_error", "unrecoverable_error", "writer_review_dependency_invalid", "writer_review_receipt_unavailable",
  "writer_review_status_invalid",
  "objective_plan_receipt_invalid", "objective_wait_receipt_invalid", "objective_wait_limit_exceeded",
  "objective_scout_read_unavailable", "objective_analyst_dependency_unavailable", "objective_analyst_read_unavailable",
  "objective_fixture_root_scope_invalid", "objective_fixture_child_scope_invalid", "objective_fixture_child_cohort_invalid",
  "objective_fixture_child_role_invalid",
])
const DATABASE_CONSTRAINT_CODES = new Set(["P2002", "P2003", "P2014", "23502", "23503", "23505", "23514"])
const DATABASE_ERROR_CODES = new Set(["40001", "40P01", "57P01"])

function diagnosticEnum(value: unknown, allowed: readonly string[]): string {
  return typeof value === "string" && allowed.includes(value) ? value : "other"
}

function diagnosticFailureCode(value: unknown): string {
  if (value == null) return "none"
  if (typeof value !== "string" || value.length > 512) return "other"
  if (DIAGNOSTIC_FAILURE_CODES.has(value)) return value
  if (DATABASE_CONSTRAINT_CODES.has(value) || /foreign key|23503|P2003/i.test(value)) return "database_constraint"
  if (DATABASE_ERROR_CODES.has(value) || /SQLSTATE|deadlock detected|serialization failure/i.test(value)) return "database_error"
  return "other"
}

function diagnosticAttempt(value: unknown): string {
  return typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 ? "other" : value <= 3 ? String(value) : "4+"
}

function diagnosticGroups<T extends Record<string, string>>(rows: readonly T[]) {
  const groups = new Map<string, { row: T; count: number }>()
  for (const row of rows.slice(0, 64)) {
    const key = JSON.stringify(row), previous = groups.get(key)
    groups.set(key, previous ? { ...previous, count: previous.count + 1 } : { row, count: 1 })
  }
  return [...groups.values()].slice(0, 16).map(({ row, count }) => ({ ...row, count }))
}

function diagnosticBatchRole(templateId: unknown): string {
  for (const slot of SELECTED_JOB_BATCH_SLOT_IDS) {
    const templates = selectedJobBatchTemplatesForSlot(slot)
    if (templateId === templates?.writerTemplateId) return "writer"
    if (templateId === templates?.reviewerTemplateId) return "reviewer"
  }
  return "other"
}

function diagnosticToolResult(value: unknown): string {
  if (value == null) return "none"
  const result = plain(value)
  if (!result) return "value"
  const status = result.status ?? result.reviewStatus
  if (typeof status === "string" && DIAGNOSTIC_RESULTS.includes(status as typeof DIAGNOSTIC_RESULTS[number])) return status
  return diagnosticFailureCode(result.code) !== "none" && diagnosticFailureCode(result.code) !== "other" ? "failed" : "value"
}

async function readBatchFailureDiagnostic(turnId: string, targetSessionId = sessionId, targetUserId = userId) {
  const turn = await db.agentTurn.findFirst({ where: { id: turnId, sessionId: targetSessionId, userId: targetUserId },
    select: { status: true, executionMode: true, rootTaskId: true, error: true } })
  if (!turn) return { turnStatus: "missing", root: null, children: [], graph: null, tools: [] }
  const rootId = turn.rootTaskId
  const root = rootId ? await db.subAgentTask.findFirst({ where: { id: rootId, sessionId: targetSessionId, turnId, rootTaskId: rootId, parentTaskId: null },
    select: { role: true, status: true, failureReason: true } }) : null
  const children = root ? await db.subAgentTask.findMany({ where: { sessionId: targetSessionId, turnId, rootTaskId: rootId, parentTaskId: rootId },
    select: { id: true, role: true, status: true, failureReason: true }, orderBy: { createdAt: "asc" }, take: 8 }) : []
  const taskIds = rootId ? [rootId, ...children.map(task => task.id)] : []
  const taskRoles = new Map<string, string>()
  if (root && rootId) taskRoles.set(rootId, diagnosticEnum(root.role, DIAGNOSTIC_ROLES))
  for (const task of children) taskRoles.set(task.id, diagnosticEnum(task.role, DIAGNOSTIC_ROLES))
  const graph = rootId ? await db.agentItem.findFirst({ where: { sessionId: targetSessionId, turnId, taskId: rootId, type: "task_graph" },
    orderBy: { revision: "desc" }, select: { status: true, content: true } }) : null
  const items = taskIds.length ? await db.agentItem.findMany({ where: { sessionId: targetSessionId, turnId, taskId: { in: taskIds }, type: { in: ["tool_call", "tool_result"] } },
    orderBy: { createdAt: "asc" }, take: 128, select: { type: true, status: true, taskId: true, content: true } }) : []
  const steps = taskIds.length ? await db.agentStep.findMany({ where: { sessionId: targetSessionId, turnId, taskId: { in: taskIds } },
    orderBy: { ordinal: "asc" }, take: 128, select: { taskId: true, status: true, attempt: true, errorCode: true } }) : []
  const calls = new Map<string, Record<string, unknown>>()
  for (const item of items) {
    const content = plain(item.content)
    if (item.type === "tool_call" && typeof content?.toolCallId === "string") calls.set(content.toolCallId, content)
  }
  const toolSummary = DIAGNOSTIC_SUMMARY_ROLES.map(role => {
    const roleItems = items.filter(item => diagnosticEnum(taskRoles.get(item.taskId ?? ""), DIAGNOSTIC_SUMMARY_ROLES) === role)
    const toolCalls = roleItems.filter(item => item.type === "tool_call"), toolResults = roleItems.filter(item => item.type === "tool_result")
    const callRows = toolCalls.map(item => { const call = plain(item.content); return {
      tool: diagnosticEnum(call?.toolName, DIAGNOSTIC_TOOLS), status: diagnosticEnum(call?.status ?? item.status, DIAGNOSTIC_STATUSES),
      failureCode: diagnosticFailureCode(call?.errorCode),
    } })
    const resultRows = toolResults.map(item => { const result = plain(item.content), call = typeof result?.toolCallId === "string" ? calls.get(result.toolCallId) : undefined; return {
      tool: diagnosticEnum(call?.toolName, DIAGNOSTIC_TOOLS), status: diagnosticEnum(call?.status ?? item.status, DIAGNOSTIC_STATUSES),
      result: diagnosticToolResult(result?.output), failureCode: diagnosticFailureCode(call?.errorCode ?? result?.errorCode),
    } })
    return { role, toolCallCount: Math.min(toolCalls.length, 64), toolCalls: diagnosticGroups(callRows),
      toolResultCount: Math.min(toolResults.length, 64), toolResults: diagnosticGroups(resultRows) }
  })
  const stepSummary = DIAGNOSTIC_SUMMARY_ROLES.map(role => {
    const roleSteps = steps.filter(step => diagnosticEnum(taskRoles.get(step.taskId ?? ""), DIAGNOSTIC_SUMMARY_ROLES) === role)
    return { role, count: Math.min(roleSteps.length, 64), states: diagnosticGroups(roleSteps.map(step => ({
      status: diagnosticEnum(step.status, DIAGNOSTIC_STATUSES), attempt: diagnosticAttempt(step.attempt), failureCode: diagnosticFailureCode(step.errorCode),
    }))) }
  })
  const nodes = Array.isArray(plain(graph?.content)?.nodes) ? plain(graph?.content)!.nodes as unknown[] : []
  return {
    turn: { status: diagnosticEnum(turn.status, DIAGNOSTIC_STATUSES), executionMode: turn.executionMode === "canonical_task_graph" ? turn.executionMode : "other",
      failureCode: diagnosticFailureCode(turn.error) },
    root: root ? { role: diagnosticEnum(root.role, DIAGNOSTIC_ROLES), status: diagnosticEnum(root.status, DIAGNOSTIC_STATUSES),
      failureCode: diagnosticFailureCode(root.failureReason) } : null,
    children: children.map(task => ({ role: diagnosticEnum(task.role, DIAGNOSTIC_ROLES), status: diagnosticEnum(task.status, DIAGNOSTIC_STATUSES),
      failureCode: diagnosticFailureCode(task.failureReason) })),
    graph: graph ? { status: diagnosticEnum(graph.status, DIAGNOSTIC_STATUSES), nodeCount: Math.min(nodes.length, 16),
      nodes: nodes.slice(0, 16).map(value => { const node = plain(value); return { role: diagnosticBatchRole(node?.templateId), status: diagnosticEnum(node?.status, DIAGNOSTIC_STATUSES) } }) } : null,
    steps: stepSummary, tools: toolSummary,
  }
}

async function bearer(subjectId = userId): Promise<string> {
  return new SignJWT({ authVersion: 1 }).setProtectedHeader({ alg: "HS256" })
    .setIssuer(EXTENSION_TOKEN_ISSUER).setAudience(EXTENSION_TOKEN_AUDIENCE)
    .setSubject(subjectId).setIssuedAt().setExpirationTime("5m").sign(getAuthJwtSecret())
}

async function postObjective(token: string) {
  const { POST } = await import("@/app/api/agent/sessions/[id]/start-objective/route")
  const request = new NextRequest(`http://localhost/api/agent/sessions/${objectiveSessionId}/start-objective`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": objectiveStartMessageId },
    body: JSON.stringify({ schemaVersion, clientMessageId: objectiveStartMessageId,
      objective: "Find and verify two synthetic Dublin Software Engineer roles.",
      content: [{ type: "text", text: "Use the owned synthetic saved roles and the available read tools." }] }),
  })
  return POST(request, { params: Promise.resolve({ id: objectiveSessionId }) })
}

async function getObjectiveShortlist(token: string, identity: { graphItemId: string; turnId: string; rootTaskId: string; revision: number }, taskIds: readonly string[]) {
  const { GET } = await import("@/app/api/agent/sessions/[id]/tasks/route")
  const url = new URL(`http://localhost/api/agent/sessions/${objectiveSessionId}/tasks`)
  for (const taskId of taskIds) url.searchParams.append("taskId", taskId)
  url.searchParams.set("graphItemId", identity.graphItemId)
  url.searchParams.set("graphTurnId", identity.turnId)
  url.searchParams.set("rootTaskId", identity.rootTaskId)
  url.searchParams.set("graphRevision", String(identity.revision))
  return GET(new NextRequest(url, { headers: { authorization: `Bearer ${token}` } }),
    { params: Promise.resolve({ id: objectiveSessionId }) })
}

async function postBatch(token: string, input: BatchCommand = legacyBatchCommand) {
  const { POST } = await import("@/app/api/agent/sessions/[id]/prepare-selected-jobs/route")
  const request = new NextRequest(`http://localhost/api/agent/sessions/${input.sessionId}/prepare-selected-jobs`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": input.clientMessageId },
    body: JSON.stringify({ schemaVersion: VERIFIED_SHORTLIST_SELECTION_SCHEMA, clientMessageId: input.clientMessageId,
      source: input.source, selectedJobIds: input.selectedJobIds }),
  })
  return POST(request, { params: Promise.resolve({ id: input.sessionId }) })
}

async function getBatch(token: string, turnId: string, targetSessionId = sessionId) {
  const { GET } = await import("@/app/api/agent/sessions/[id]/selected-job-batches/[turnId]/route")
  const request = new NextRequest(`http://localhost/api/agent/sessions/${targetSessionId}/selected-job-batches/${turnId}`, {
    headers: { authorization: `Bearer ${token}` },
  })
  return GET(request, { params: Promise.resolve({ id: targetSessionId, turnId }) })
}

async function waitForPublishedDispatch(turnId: string, timeoutMs = 15_000, targetSessionId = sessionId) {
  const until = Date.now() + timeoutMs, idempotencyKey = `turn-dispatch:${turnId}`
  while (Date.now() < until) {
    const rows = await db.agentOutbox.findMany({ where: { topic: "agent.turn.dispatch", aggregateId: targetSessionId, idempotencyKey },
      select: { id: true, payload: true, publishedAt: true } })
    if (rows.length === 1 && rows[0]?.publishedAt instanceof Date) return rows
    await delay(50)
  }
  throw new Error("Selected Job batch dispatch was not durably published")
}

async function seedSourceAndOwner(): Promise<void> {
  fixtureUserIds.add(userId)
  const user = await db.user.create({ data: { id: userId, email: `${runId}@batch-fixture.example.test`, name: "Synthetic Batch Candidate",
    plan: "pro", accountStatus: "active", authVersion: 1 } })
  expect(user).toMatchObject({ accountStatus: "active", authVersion: 1 })
  await db.job.createMany({ data: jobIds.map((id, index) => ({ id, userId, company: `Synthetic Batch Employer ${index + 1}`,
    role: "Software Engineer", location: "Dublin", status: "saved", score: 90 - index,
    url: `https://jobs.example.invalid/${id}`, description: "Synthetic owned role used only by the disposable selected-job batch fixture.",
    keywords: "TypeScript", workflowState: "draft" })) })
  await db.resume.create({ data: { id: resumeId, userId, name: "Synthetic Batch Resume", isDefault: true,
    content: { basics: { name: user.name, email: user.email }, experience: [], education: [], skills: [] } } })
  await db.agentSession.create({ data: { id: sessionId, userId, goal: "Prepare reviewed draft materials for two synthetic jobs", status: "running", source: "selected_job_batch_fixture" } })
  await db.agentTurn.create({ data: { id: sourceTurnId, sessionId, userId, source: "user", status: "completed",
    rootTaskId: sourceRootId, input: { goal: "Find and rank two synthetic roles", intent: { kind: "interactive_discovery_shortlist", version: 1 } },
    modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {}, completedAt: new Date() } })
  const shortlist = { schemaVersion: 1, status: "completed", failures: [], items: jobIds.map((jobId, index) => ({
    jobId, score: 9 - index, evidenceIds: [`read:job:${jobId}`],
  })) }
  const sourceNode = { key: "source-scout", templateId: "scout", goal: "Find synthetic jobs",
    successCriteria: ["Return owner-scoped synthetic Job evidence"], dependsOn: [], depth: 1, taskId: sourceScoutId }
  await db.subAgentTask.create({ data: { id: sourceRootId, sessionId, turnId: sourceTurnId, rootTaskId: sourceRootId,
    parentTaskId: null, path: "/", depth: 0, role: "orchestrator", taskType: "root", status: "completed",
    goal: "Find and rank two synthetic roles", constraints: [], successCriteria: [], allowedActions: [], context: {},
    expectedOutputSchema: { schemaVersion: "agent-harness.v2.subagent.result", role: "orchestrator" },
    result: { status: "completed", stepCount: 1, toolCallCount: 0, finalItemId: "synthetic-discovery-final", waitId: null,
      structuredResult: { interactiveDiscoveryShortlist: shortlist } }, completedAt: new Date() } })
  await db.subAgentTask.create({ data: { id: sourceScoutId, sessionId, turnId: sourceTurnId, rootTaskId: sourceRootId,
    parentTaskId: sourceRootId, path: "/1", depth: 1, role: "scout", taskType: "scout", status: "completed",
    goal: "Find synthetic jobs", constraints: [], successCriteria: sourceNode.successCriteria, allowedActions: [], context: {},
    expectedOutputSchema: { schemaVersion: "agent-harness.v2.subagent.result", role: "scout" },
    result: { schemaVersion: "agent-harness.v2.subagent.result", role: "scout", status: "completed",
      candidates: jobIds.map(jobId => ({ jobId, source: "fixture", url: null, evidenceIds: [`read:job:${jobId}`] })),
      evidence: jobIds.map(jobId => ({ id: `read:job:${jobId}`, kind: "job", ref: jobId, source: "fixture" })), summary: "Synthetic completed shortlist source" },
    completedAt: new Date() } })
  await db.agentItem.create({ data: { id: sourceGraphId, sessionId, turnId: sourceTurnId, taskId: sourceRootId,
    type: "task_graph", status: "completed", revision: 1, content: { schemaVersion: "agent-harness.v2.task-graph", nodes: [sourceNode] },
    completedAt: new Date() } })
}

async function seedObjectiveOwner(): Promise<void> {
  fixtureUserIds.add(objectiveUserId)
  const user = await db.user.create({ data: { id: objectiveUserId, email: `${objectiveRunId}@objective-batch-fixture.example.test`,
    name: "Synthetic Objective Candidate", plan: "pro", accountStatus: "active", authVersion: 1 } })
  await db.job.createMany({ data: objectiveJobIds.map((id, index) => ({ id, userId: objectiveUserId,
    company: `Synthetic Objective Employer ${index + 1}`, role: objectiveJobRoles[index]!, location: "Dublin", status: "saved",
    score: 92 - index * 6, url: `https://jobs.example.invalid/${id}`,
    description: "Synthetic saved role for the protected Objective shortlist fixture.", keywords: "TypeScript", source: "manual", workflowState: "draft" })) })
  await db.resume.create({ data: { id: objectiveResumeId, userId: objectiveUserId, name: "Synthetic Objective Resume", isDefault: true,
    content: { basics: { name: user.name, email: user.email }, experience: [], education: [], skills: [] } } })
  await db.agentSession.create({ data: { id: objectiveSessionId, userId: objectiveUserId,
    goal: "Find and verify two synthetic Dublin Software Engineer roles", status: "running", source: "objective_batch_fixture" } })
}

async function callBinding(turnId: string, targetSessionId = sessionId, targetUserId = userId) {
  const turn = await db.agentTurn.findFirst({ where: { id: turnId, sessionId: targetSessionId, userId: targetUserId },
    select: { id: true, input: true, status: true, executionMode: true, rootTaskId: true } })
  const input = plain(turn?.input), binding = plain(input?.verifiedShortlistSelection)
  return { turn, input, binding }
}

describeWithServices("selected-job batch production full-loop", () => {
  beforeAll(async () => {
    if (!enabled) return
    await db.$connect()
    connected = true
  }, 60_000)

  afterAll(async () => {
    await stopWorker(worker)
    if (connected) {
      await db.user.deleteMany({ where: { id: { in: [...fixtureUserIds] } } })
      await db.$disconnect()
      if (routeDb) await routeDb.$disconnect()
      connected = false
    }
  }, 60_000)

  afterEach(async () => {
    await stopWorker(worker)
    worker = undefined
  })

  it("replays one authenticated batch command through two real Writer/Reviewer pairs and grounded receipts", async () => {
    await seedSourceAndOwner()
    worker = startWorker()
    await waitForMarker(worker, "BATCH_WORKER_READY")

    const { db: importedRouteDb } = await import("@/lib/db")
    routeDb = importedRouteDb
    const token = await bearer()
    const first = await postBatch(token)
    expect(first.status).toBe(202)
    const started = plain(await first.json())
    expect(started).toMatchObject({ disposition: "started" })
    const turnId = started?.turnId
    expect(typeof turnId).toBe("string")
    if (typeof turnId !== "string") throw new Error("Selected Job batch command did not return its canonical Turn")

    await waitForMarker(worker, "BATCH_CROSS_SLOT_REJECTED")
    await waitForMarker(worker, "BATCH_PLAN_PERSISTED")
    const atBarrier = await callBinding(turnId)
    expect(atBarrier.turn).toMatchObject({ status: "in_progress", executionMode: "canonical_task_graph" })
    expect(atBarrier.input?.intent).toEqual({ kind: "selected_job_batch_preparation", version: 1 })
    expect(atBarrier.binding?.selectedJobIds).toEqual(selectedJobIds)
    expect(atBarrier.binding?.source).toEqual({ sessionId, sourceTurnId, rootTaskId: sourceRootId, graphItemId: sourceGraphId, graphRevision: 1 })
    expect(atBarrier.turn?.rootTaskId).toBeTruthy()

    const events = await db.agentItem.findMany({ where: { sessionId, turnId, type: { in: ["tool_call", "tool_result"] } },
      select: { type: true, content: true } })
    const calls = events.filter(item => item.type === "tool_call").map(item => plain(item.content)).filter((item): item is Record<string, unknown> => item !== null)
    const results = new Map(events.filter(item => item.type === "tool_result").map(item => plain(item.content))
      .filter((item): item is Record<string, unknown> => item !== null).map(item => [String(item.toolCallId), item]))
    const batchPlanCalls = calls.filter(call => call.toolName === "agent.plan")
    const rejectedPlan = batchPlanCalls.find(call => call.status === "failed" && call.errorCode === "selected_job_batch_plan_invalid")
    expect(rejectedPlan).toBeDefined()
    const rejectedInput = plain(rejectedPlan?.input)
    const rejectedNodes = Array.isArray(rejectedInput?.nodes) ? rejectedInput.nodes.map(plain).filter((node): node is Record<string, unknown> => node !== null) : []
    const slot1 = selectedJobBatchTemplatesForSlot(SELECTED_JOB_BATCH_SLOT_IDS[0])!
    const slot2 = selectedJobBatchTemplatesForSlot(SELECTED_JOB_BATCH_SLOT_IDS[1])!
    const crossedDependency = [slot1, slot2].some((reviewerSlot, index) => {
      const otherWriterSlot = index === 0 ? slot2 : slot1
      const reviewerNode = rejectedNodes.find(node => node.templateId === reviewerSlot.reviewerTemplateId)
      const otherWriter = rejectedNodes.find(node => node.templateId === otherWriterSlot.writerTemplateId)
      return typeof otherWriter?.key === "string" && Array.isArray(reviewerNode?.dependsOn)
        && reviewerNode.dependsOn.length === 1 && reviewerNode.dependsOn[0] === otherWriter.key
    })
    expect(crossedDependency).toBe(true)
    const acceptedBatchPlans = batchPlanCalls.filter(call => call.status === "completed" && call.errorCode === null
      && plain(results.get(String(call.toolCallId))?.output)?.status === "accepted")
    expect(batchPlanCalls).toHaveLength(2)
    expect(acceptedBatchPlans).toHaveLength(1)
    const acceptedPlanOutput = plain(results.get(String(acceptedBatchPlans[0]?.toolCallId))?.output)
    const admissionRevision = acceptedPlanOutput?.revision
    expect(acceptedPlanOutput?.status).toBe("accepted")
    if (typeof admissionRevision !== "number" || !Number.isSafeInteger(admissionRevision)) {
      throw new Error("Accepted batch plan did not return an integer revision")
    }
    expect(admissionRevision).toBe(1)

    const graph = await db.agentItem.findFirst({ where: { sessionId, turnId, taskId: atBarrier.turn?.rootTaskId, type: "task_graph" },
      select: { id: true, revision: true, content: true } })
    const graphContent = plain(graph?.content), nodes = Array.isArray(graphContent?.nodes)
      ? graphContent.nodes.map(plain).filter((node): node is Record<string, unknown> => node !== null) : []
    const barrierRevision = graph?.revision
    if (typeof barrierRevision !== "number" || !Number.isSafeInteger(barrierRevision)) {
      throw new Error("Barrier TaskGraph did not have an integer revision")
    }
    expect(barrierRevision).toBeGreaterThanOrEqual(admissionRevision)
    expect(nodes).toHaveLength(4)
    for (let index = 0; index < jobIds.length; index++) {
      const templates = selectedJobBatchTemplatesForSlot(SELECTED_JOB_BATCH_SLOT_IDS[index]!)!
      const writer = nodes.find(node => node.templateId === templates.writerTemplateId)
      const reviewer = nodes.find(node => node.templateId === templates.reviewerTemplateId)
      expect(writer?.dependsOn).toEqual([])
      expect(reviewer?.dependsOn).toEqual([writer?.key])
    }

    const duplicate = await postBatch(token)
    expect(duplicate.status).toBe(202)
    expect(await duplicate.json()).toMatchObject({ disposition: "duplicate", turnId })
    expect(await db.agentInput.count({ where: { sessionId, userId, clientMessageId } })).toBe(1)
    const dispatchRows = await waitForPublishedDispatch(turnId)
    expect(dispatchRows).toHaveLength(1)
    expect(plain(dispatchRows[0]?.payload)).toMatchObject({ turnId, sessionId, ownerId: `web:${turnId}` })
    expect(dispatchRows[0]?.publishedAt).toBeInstanceOf(Date)
    const sessionTurns = await db.agentTurn.findMany({ where: { sessionId, userId }, select: { id: true, input: true } })
    expect(sessionTurns.filter(row => plain(plain(row.input)?.intent)?.kind === "selected_job_batch_preparation").map(row => row.id)).toEqual([turnId])

    worker.stdin?.write("continue-batch\n")
    const terminal = await waitForTurnTerminal(turnId, worker)
    if (terminal.status !== "completed") {
      try { console.error(`Selected Job batch terminal diagnostic ${JSON.stringify(await readBatchFailureDiagnostic(turnId))}`) }
      catch { console.error('Selected Job batch terminal diagnostic {"diagnostic":"unavailable"}') }
    }
    expect({ status: terminal.status, executionMode: terminal.executionMode }).toMatchObject({ status: "completed", executionMode: "canonical_task_graph" })
    const rootTaskId = terminal.rootTaskId
    expect(rootTaskId).toBeTruthy()
    if (!rootTaskId) throw new Error("Completed batch Turn has no canonical Root")
    const childRows = await db.subAgentTask.findMany({ where: { sessionId, turnId, rootTaskId, parentTaskId: rootTaskId },
      select: { id: true, role: true, status: true, context: true, result: true } })
    expect(childRows).toHaveLength(6)
    const terminalGraph = await db.agentItem.findFirst({ where: { sessionId, turnId, taskId: rootTaskId, type: "task_graph" },
      select: { id: true, content: true, revision: true } })
    const terminalNodes = Array.isArray(plain(terminalGraph?.content)?.nodes)
      ? (plain(terminalGraph?.content)!.nodes as unknown[]).map(plain).filter((node): node is Record<string, unknown> => node !== null) : []
    expect(terminalGraph?.id).toBe(graph?.id)
    const terminalRevision = terminalGraph?.revision
    if (typeof terminalRevision !== "number" || !Number.isSafeInteger(terminalRevision)) {
      throw new Error("Terminal TaskGraph did not have an integer revision")
    }
    expect(terminalRevision).toBeGreaterThanOrEqual(barrierRevision)
    expect(terminalRevision).toBeGreaterThan(admissionRevision)
    expect(terminalNodes).toHaveLength(6)
    const nodeIdentity = (node: Record<string, unknown>) => ({
      key: node.key, taskId: node.taskId, templateId: node.templateId, dependsOn: node.dependsOn,
    })
    for (const initialNode of nodes) {
      expect(terminalNodes.map(nodeIdentity)).toContainEqual(nodeIdentity(initialNode))
    }
    const correctionWriterNode = terminalNodes.find(node => node.key === "writer-correction-slot-1")
    const correctionReviewerNode = terminalNodes.find(node => node.key === "reviewer-correction-slot-1")
    expect(correctionWriterNode).toBeDefined()
    expect(correctionWriterNode?.dependsOn).toEqual([nodes.find(node => node.key === "reviewer-slot-1")?.key])
    expect(correctionReviewerNode?.dependsOn).toEqual([correctionWriterNode?.key])
    expect(terminalNodes.filter(node => typeof node.key === "string" && node.key.includes("correction"))).toHaveLength(2)
    for (let index = 0; index < jobIds.length; index++) {
      const templates = selectedJobBatchTemplatesForSlot(SELECTED_JOB_BATCH_SLOT_IDS[index]!)!
      const initialWriterNode = nodes.find(node => node.templateId === templates.writerTemplateId)
      const initialReviewerNode = nodes.find(node => node.templateId === templates.reviewerTemplateId)
      const writerNode = terminalNodes.find(node => node.key === initialWriterNode?.key)
      const reviewerNode = terminalNodes.find(node => node.key === initialReviewerNode?.key)
      const writer = childRows.find(row => row.id === writerNode?.taskId)
      const reviewer = childRows.find(row => row.id === reviewerNode?.taskId)
      expect(writer).toMatchObject({ role: "writer", status: "completed" })
      expect(reviewer).toMatchObject({ role: "reviewer", status: "completed" })
      expect(plain(plain(writer?.context)?.selectedJobPreparation)?.jobId).toBe(jobIds[index])
      expect(plain(plain(reviewer?.context)?.selectedJobPreparation)?.jobId).toBe(jobIds[index])
      expect(reviewerNode?.dependsOn).toEqual([writerNode?.key])
    }
    const correctionWriter = childRows.find(row => row.id === correctionWriterNode?.taskId)
    const correctionReviewer = childRows.find(row => row.id === correctionReviewerNode?.taskId)
    const initialReviewer = childRows.find(row => row.id === nodes.find(node => node.key === "reviewer-slot-1")?.taskId)
    expect(correctionWriter).toMatchObject({ role: "writer", status: "completed" })
    expect(correctionReviewer).toMatchObject({ role: "reviewer", status: "completed" })
    expect(plain(plain(initialReviewer?.result)?.structuredResult)).toMatchObject({ role: "reviewer", status: "completed", reviewStatus: "needs_revision" })
    expect(plain(plain(correctionReviewer?.result)?.structuredResult)).toMatchObject({ role: "reviewer", status: "completed", reviewStatus: "passed" })
    expect(plain(plain(correctionWriter?.context)?.selectedJobPreparation)?.jobId).toBe(jobIds[0])
    expect(plain(plain(correctionReviewer?.context)?.selectedJobPreparation)?.jobId).toBe(jobIds[0])

    const completedPlanItems = await db.agentItem.findMany({ where: { sessionId, turnId, type: "tool_call" }, select: { content: true } })
    const planCalls = completedPlanItems.map(item => plain(item.content)).filter((item): item is Record<string, unknown> => item !== null)
      .filter(item => item.toolName === "agent.plan")
    expect(planCalls).toHaveLength(3)
    const correctionPlanCalls = planCalls.filter(call => {
      const input = plain(call.input)
      if (!Array.isArray(input?.nodes) || input.nodes.length !== 2) return false
      const nodes = input.nodes.map(plain)
      return nodes[0]?.key === "writer-correction-slot-1" && nodes[1]?.key === "reviewer-correction-slot-1"
    })
    expect(correctionPlanCalls).toHaveLength(1)
    const correctionPlanCall = correctionPlanCalls[0]
    expect(correctionPlanCall?.status).toBe("completed")
    const correctionPlanInput = plain(correctionPlanCall?.input)
    const correctionPlanNodes = Array.isArray(correctionPlanInput?.nodes)
      ? correctionPlanInput.nodes.map(plain).filter((node): node is Record<string, unknown> => node !== null) : []
    expect(correctionPlanNodes.map(node => node.key)).toEqual(["writer-correction-slot-1", "reviewer-correction-slot-1"])
    expect(correctionPlanNodes[0]?.templateId).toBe(selectedJobBatchTemplatesForSlot(SELECTED_JOB_BATCH_SLOT_IDS[0]!)?.writerTemplateId)
    expect(correctionPlanNodes[1]?.templateId).toBe(selectedJobBatchTemplatesForSlot(SELECTED_JOB_BATCH_SLOT_IDS[0]!)?.reviewerTemplateId)

    const versions = await db.agentArtifactVersion.findMany({ where: { userId, sessionId, jobId: { in: selectedJobIds }, artifactType: "cover_letter" },
      select: { id: true, artifactId: true, version: true, jobId: true, contentHash: true, sourceDigest: true, previousHash: true, taskId: true } })
    const reviews = await db.agentArtifactReview.findMany({ where: { userId, sessionId, jobId: { in: selectedJobIds } },
      select: { artifactVersionId: true, artifactId: true, version: true, jobId: true, contentHash: true, sourceDigest: true,
        currentSourceDigest: true, status: true, taskId: true, reviewHash: true } })
    expect(versions).toHaveLength(3)
    expect(reviews).toHaveLength(3)
    const job1Versions = versions.filter(row => row.jobId === jobIds[0]).sort((left, right) => left.version - right.version)
    const job2Versions = versions.filter(row => row.jobId === jobIds[1])
    expect(job1Versions).toHaveLength(2)
    expect(job2Versions).toHaveLength(1)
    const initialDraft = job1Versions[0]!
    const correctedDraft = job1Versions[1]!
    const independentDraft = job2Versions[0]!
    expect(initialDraft.version).toBe(1)
    expect(correctedDraft.version).toBe(initialDraft.version + 1)
    expect(correctedDraft.previousHash).toBe(initialDraft.contentHash)
    expect(correctedDraft.artifactId).toBe(initialDraft.artifactId)
    expect(correctedDraft.sourceDigest).toBe(initialDraft.sourceDigest)
    expect(independentDraft.version).toBe(1)
    expect(independentDraft.previousHash).toBeNull()
    expect(new Set(versions.map(row => row.sourceDigest)).size).toBe(2)
    expect(new Set(versions.map(row => row.artifactId)).size).toBe(2)
    expect(initialDraft.taskId).toBe(nodes.find(node => node.key === "writer-slot-1")?.taskId)
    expect(correctedDraft.taskId).toBe(correctionWriterNode?.taskId)
    expect(independentDraft.taskId).toBe(nodes.find(node => node.key === "writer-slot-2")?.taskId)
    const initialReview = reviews.find(row => row.taskId === nodes.find(node => node.key === "reviewer-slot-1")?.taskId)
    const correctionReview = reviews.find(row => row.taskId === correctionReviewerNode?.taskId)
    const independentReview = reviews.find(row => row.taskId === nodes.find(node => node.key === "reviewer-slot-2")?.taskId)
    expect(initialReview).toMatchObject({ artifactVersionId: initialDraft.id, artifactId: initialDraft.artifactId,
      version: initialDraft.version, contentHash: initialDraft.contentHash, sourceDigest: initialDraft.sourceDigest,
      currentSourceDigest: initialDraft.sourceDigest, status: "needs_revision" })
    expect(correctionReview).toMatchObject({ artifactVersionId: correctedDraft.id, artifactId: correctedDraft.artifactId,
      version: correctedDraft.version, contentHash: correctedDraft.contentHash, sourceDigest: correctedDraft.sourceDigest,
      currentSourceDigest: correctedDraft.sourceDigest, status: "passed" })
    expect(independentReview).toMatchObject({ artifactVersionId: independentDraft.id, artifactId: independentDraft.artifactId,
      version: independentDraft.version, contentHash: independentDraft.contentHash, sourceDigest: independentDraft.sourceDigest,
      currentSourceDigest: independentDraft.sourceDigest, status: "passed" })
    for (const review of [initialReview, correctionReview, independentReview]) {
      expect(review?.reviewHash).toMatch(/^sha256:[a-f0-9]{64}$/)
      expect(childRows.find(row => row.id === review?.taskId)).toMatchObject({ role: "reviewer", status: "completed" })
    }

    const workbenchResponse = await getBatch(token, turnId)
    expect(workbenchResponse.status).toBe(200)
    const workbench = plain(await workbenchResponse.json())
    expect(workbench).toMatchObject({ sessionId, turnId, status: "completed",
      graph: { itemId: graph?.id, rootTaskId, revision: terminalRevision },
      jobs: [
        { slotId: "slot-1", jobId: jobIds[0], status: "completed", writer: { status: "completed",
          artifactRef: { artifactId: correctedDraft.artifactId, version: correctedDraft.version,
            contentHash: correctedDraft.contentHash, sourceDigest: correctedDraft.sourceDigest } },
          reviewer: { status: "completed", reviewStatus: "passed" } },
        { slotId: "slot-2", jobId: jobIds[1], status: "completed", writer: { status: "completed",
          artifactRef: { artifactId: independentDraft.artifactId, version: independentDraft.version,
            contentHash: independentDraft.contentHash, sourceDigest: independentDraft.sourceDigest } },
          reviewer: { status: "completed", reviewStatus: "passed" } },
      ] })
    const workbenchText = JSON.stringify(workbench)
    expect(workbenchText).not.toContain("BATCH_FEEDBACK_JOB_1_ONLY")
    expect(workbenchText).not.toContain("BATCH_FEEDBACK_JOB_2_MUST_NOT_LEAK")
    expect(workbenchText).not.toContain("Synthetic corrected job-specific cover letter")

    const slot2WriterNode = nodes.find(node => node.key === "writer-slot-2")
    const slot2ReviewerNode = nodes.find(node => node.key === "reviewer-slot-2")
    if (typeof terminalGraph?.id !== "string" || typeof correctionWriterNode?.taskId !== "string"
      || typeof correctionReviewerNode?.taskId !== "string" || typeof slot2WriterNode?.taskId !== "string"
      || typeof slot2ReviewerNode?.taskId !== "string" || typeof correctionReview?.reviewHash !== "string"
      || typeof independentReview?.reviewHash !== "string") throw new Error("Completed batch proof bindings are incomplete")
    const reviewedProof = await runReviewedProofFixture({
      scope: { sessionId, sourceTurnId: turnId, rootTaskId, graphItemId: terminalGraph.id,
        graphRevision: terminalRevision, staleGraphRevision: terminalRevision - 1 },
      expectedSlots: [
        { slotId: SELECTED_JOB_BATCH_SLOT_IDS[0], jobId: jobIds[0], writerTaskId: correctionWriterNode.taskId,
          reviewerTaskId: correctionReviewerNode.taskId, artifactId: correctedDraft.artifactId, version: correctedDraft.version,
          contentHash: correctedDraft.contentHash, sourceDigest: correctedDraft.sourceDigest, reviewHash: correctionReview.reviewHash },
        { slotId: SELECTED_JOB_BATCH_SLOT_IDS[1], jobId: jobIds[1], writerTaskId: slot2WriterNode.taskId,
          reviewerTaskId: slot2ReviewerNode.taskId, artifactId: independentDraft.artifactId, version: independentDraft.version,
          contentHash: independentDraft.contentHash, sourceDigest: independentDraft.sourceDigest, reviewHash: independentReview.reviewHash },
      ],
    })
    expect(reviewedProof.ok, reviewedProof.ok ? undefined
      : `Reviewed batch proof diagnostic ${JSON.stringify(reviewedProof.diagnostic)}`).toBe(true)

    const finalItem = await db.agentItem.findFirst({ where: { sessionId, turnId, taskId: rootTaskId,
      type: "agent_message", phase: "final_answer", status: "completed" }, select: { content: true } })
    const finalText = JSON.stringify(finalItem?.content ?? terminal.finalResponse ?? "")
    expect(finalText).toContain("Job 1: Writer completed; Reviewer completed; review passed.")
    expect(finalText).toContain("Job 2: Writer completed; Reviewer completed; review passed.")

    const terminalToolItems = await db.agentItem.findMany({ where: { sessionId, turnId, type: "tool_call" }, select: { content: true } })
    const actionTools = terminalToolItems.map(item => plain(item.content)?.toolName).filter((name): name is string => typeof name === "string")
    expect(actionTools).not.toContain("apply.submit")
    expect(actionTools.some(name => name.startsWith("browser.") || name.startsWith("form.") || name.startsWith("application.")
      || name.startsWith("approval.") || name.startsWith("employer."))).toBe(false)
    expect(await db.agentApproval.count({ where: { userId, sessionId } })).toBe(0)
    expect(await db.applicationTask.count({ where: { userId, sessionId } })).toBe(0)
    expect(await db.submissionAttempt.count({ where: { userId, jobId: { in: selectedJobIds } } })).toBe(0)
    await stopWorker(worker)
    worker = undefined
  }, 180_000)

  it("uses a real completed Objective shortlist for one authenticated, replay-safe batch", async () => {
    await seedObjectiveOwner()
    worker = startWorker("objective", objectiveUserId)
    await waitForMarker(worker, "BATCH_WORKER_READY")
    const { db: importedRouteDb } = await import("@/lib/db")
    routeDb = importedRouteDb
    const token = await bearer(objectiveUserId)
    const startedResponse = await postObjective(token)
    expect(startedResponse.status).toBe(202)
    const started = plain(await startedResponse.json())
    expect(started?.disposition).toBe("started")
    const objectiveTurnId = started?.turnId
    expect(typeof objectiveTurnId).toBe("string")
    if (typeof objectiveTurnId !== "string") throw new Error("Objective command did not return its canonical Turn")

    const objectiveTerminal = await waitForTurnTerminal(objectiveTurnId, worker, 120_000, objectiveSessionId, objectiveUserId)
    if (objectiveTerminal.status !== "completed") {
      try { console.error(`Objective shortlist terminal diagnostic ${JSON.stringify(await readBatchFailureDiagnostic(objectiveTurnId, objectiveSessionId, objectiveUserId))}`) }
      catch { console.error("Objective shortlist terminal diagnostic unavailable") }
    }
    expect(objectiveTerminal).toMatchObject({ status: "completed", executionMode: "canonical_task_graph" })
    const rootTaskId = objectiveTerminal.rootTaskId
    expect(typeof rootTaskId).toBe("string")
    if (typeof rootTaskId !== "string") throw new Error("Completed Objective has no canonical Root")
    const graph = await db.agentItem.findFirst({ where: { sessionId: objectiveSessionId, turnId: objectiveTurnId,
      taskId: rootTaskId, type: "task_graph" }, orderBy: { revision: "desc" },
      select: { id: true, sessionId: true, turnId: true, taskId: true, status: true, completedAt: true, revision: true, content: true } })
    if (!graph) throw new Error("Completed Objective has no canonical TaskGraph")
    // The graph is a revisioned plan projection. The terminal transaction completes the Root, Turn and final answer.
    expect(graph).toMatchObject({ id: canonicalTaskGraphItemId(rootTaskId), sessionId: objectiveSessionId,
      turnId: objectiveTurnId, taskId: rootTaskId, status: "streaming", completedAt: null })
    const root = await db.subAgentTask.findFirst({
      where: { id: rootTaskId, sessionId: objectiveSessionId, turnId: objectiveTurnId, rootTaskId, parentTaskId: null },
      select: { role: true, taskType: true, status: true, failureReason: true, leaseOwner: true, result: true },
    })
    expect(root).toMatchObject({ role: "orchestrator", taskType: "root", status: "completed", failureReason: null, leaseOwner: null })
    const rootResult = plain(root?.result)
    expect(rootResult?.status).toBe("completed")
    const finalItemId = rootResult?.finalItemId
    if (typeof finalItemId !== "string" || !finalItemId) throw new Error("Completed Objective Root did not bind a final item")
    const finalItem = await db.agentItem.findFirst({
      where: { id: finalItemId, sessionId: objectiveSessionId, turnId: objectiveTurnId, taskId: rootTaskId },
      select: { type: true, phase: true, status: true, revision: true, content: true },
    })
    expect(finalItem).toMatchObject({ type: "agent_message", phase: "final_answer", status: "completed", revision: 1 })
    const finalManifest = parseFinalTaskGraphSourceManifest(plain(finalItem?.content)?.taskGraphSources)
    expect(finalManifest?.graphRevision).toBe(graph.revision)
    const graphContent = plain(graph.content)
    const graphNodes = Array.isArray(graphContent?.nodes)
      ? graphContent.nodes.map(plain).filter((node): node is Record<string, unknown> => node !== null) : []
    expect(graphNodes).toHaveLength(4)
    expect(graphNodes.every(node => typeof node.taskId === "string" && typeof node.key === "string")).toBe(true)
    const scoutNodes = graphNodes.filter(node => node.templateId === "scout")
    const analystNodes = graphNodes.filter(node => node.templateId === "analyst")
    expect(scoutNodes).toHaveLength(2)
    expect(analystNodes).toHaveLength(2)
    for (const analyst of analystNodes) {
      expect(analyst.verificationDisposition).toBe("typed")
      expect(analyst.verification).toMatchObject({ schemaVersion: "agent-harness.v2.task-graph-verification.v1", role: "analyst" })
      expect(Array.isArray(analyst.dependsOn)).toBe(true)
      const dependencies = analyst.dependsOn as unknown[]
      expect(dependencies).toHaveLength(1)
      expect(scoutNodes.some(node => node.key === dependencies[0])).toBe(true)
    }

    const graphTaskIds = [rootTaskId, ...graphNodes.map(node => node.taskId).filter((id): id is string => typeof id === "string")]
    const objectiveTasks = await db.subAgentTask.findMany({ where: { sessionId: objectiveSessionId, turnId: objectiveTurnId,
      rootTaskId, parentTaskId: rootTaskId }, select: { id: true, role: true, taskType: true, status: true, failureReason: true } })
    expect(objectiveTasks).toHaveLength(4)
    expect(objectiveTasks.every(task => task.status === "completed" && task.failureReason === null)).toBe(true)
    const sourceToolItems = await db.agentItem.findMany({ where: { sessionId: objectiveSessionId, turnId: objectiveTurnId,
      taskId: { in: graphTaskIds.slice(1) }, type: { in: ["tool_call", "tool_result"] } },
      select: { type: true, status: true, taskId: true, content: true } })
    const sourceCalls = sourceToolItems.filter(item => item.type === "tool_call")
      .map(item => ({ taskId: item.taskId, status: item.status, content: plain(item.content) }))
      .filter((item): item is { taskId: string; status: string; content: Record<string, unknown> } => item.content !== null)
    const sourceResults = new Map(sourceToolItems.filter(item => item.type === "tool_result")
      .map(item => plain(item.content)).filter((item): item is Record<string, unknown> => item !== null)
      .map(item => [String(item.toolCallId), item]))
    for (let index = 0; index < objectiveJobIds.length; index += 1) {
      const scout = graphNodes.find(node => node.key === `objective-scout-${index + 1}`)
      const analyst = graphNodes.find(node => node.key === `objective-analyst-${index + 1}`)
      expect(scout?.taskId).toBeTruthy()
      expect(analyst?.taskId).toBeTruthy()
      const scoutCall = sourceCalls.find(item => item.taskId === scout?.taskId && item.content.toolName === "jobs.search")
      const analystCall = sourceCalls.find(item => item.taskId === analyst?.taskId && item.content.toolName === "jobs.get")
      expect(scoutCall?.status).toBe("completed")
      expect(plain(scoutCall?.content.input)?.target).toBe(objectiveJobRoles[index])
      expect(analystCall?.status).toBe("completed")
      const searchResult = plain(sourceResults.get(String(scoutCall?.content.toolCallId))?.output)
      const searchJobs = Array.isArray(searchResult?.jobs) ? searchResult.jobs.map(plain) : []
      expect(searchJobs).toHaveLength(1)
      expect(searchJobs[0]?.id).toBe(objectiveJobIds[index])
      const getInput = plain(analystCall?.content.input)
      expect(getInput?.jobId).toBe(objectiveJobIds[index])
      const jobResult = plain(sourceResults.get(String(analystCall?.content.toolCallId))?.output)
      expect(plain(jobResult?.job)?.id).toBe(objectiveJobIds[index])
    }

    const graphIdentity = { graphItemId: graph.id, turnId: objectiveTurnId, rootTaskId, revision: graph.revision }
    const staleResponse = await getObjectiveShortlist(token, { ...graphIdentity, revision: graph.revision + 1 }, graphTaskIds)
    expect(staleResponse.status).toBe(200)
    const stalePayload = plain(await staleResponse.json())
    expect(stalePayload).toMatchObject({ tasks: [], planLedger: null })
    expect(stalePayload).not.toHaveProperty("discoveryShortlist")

    const shortlistResponse = await getObjectiveShortlist(token, graphIdentity, graphTaskIds)
    expect(shortlistResponse.status).toBe(200)
    const shortlistPayload = plain(await shortlistResponse.json())
    const shortlist = plain(shortlistPayload?.discoveryShortlist)
    expect(shortlist?.identity).toEqual({ sessionId: objectiveSessionId, ...graphIdentity })
    const verifiedResult = plain(shortlist?.result)
    expect(verifiedResult).toMatchObject({ schemaVersion: 1, status: "completed", failures: [] })
    const verifiedItems = Array.isArray(verifiedResult?.items)
      ? verifiedResult.items.map(plain).filter((item): item is Record<string, unknown> => item !== null) : []
    expect(verifiedItems.map(item => item.jobId)).toEqual([...objectiveJobIds])
    expect(verifiedItems.every(item => Array.isArray(item.evidenceIds) && item.evidenceIds.length === 1
      && item.evidenceIds[0] === `read:job:${String(item.jobId)}`)).toBe(true)

    await stopWorker(worker)
    worker = undefined
    worker = startWorker("batch", objectiveUserId)
    await waitForMarker(worker, "BATCH_WORKER_READY")
    const selectedIds = verifiedItems.map(item => String(item.jobId))
    const batchCommand: BatchCommand = { sessionId: objectiveSessionId, clientMessageId: objectiveBatchMessageId,
      source: { sessionId: objectiveSessionId, sourceTurnId: graphIdentity.turnId, rootTaskId: graphIdentity.rootTaskId,
        graphItemId: graphIdentity.graphItemId, graphRevision: graphIdentity.revision }, selectedJobIds: selectedIds }
    const first = await postBatch(token, batchCommand)
    expect(first.status).toBe(202)
    const batchStarted = plain(await first.json())
    expect(batchStarted?.disposition).toBe("started")
    const batchTurnId = batchStarted?.turnId
    expect(typeof batchTurnId).toBe("string")
    if (typeof batchTurnId !== "string") throw new Error("Selected batch command did not return its canonical Turn")

    await waitForMarker(worker, "BATCH_CROSS_SLOT_REJECTED")
    await waitForMarker(worker, "BATCH_PLAN_PERSISTED")
    const atBarrier = await callBinding(batchTurnId, objectiveSessionId, objectiveUserId)
    expect(atBarrier.turn).toMatchObject({ status: "in_progress", executionMode: "canonical_task_graph" })
    expect(atBarrier.binding?.selectedJobIds).toEqual(selectedIds)
    expect(atBarrier.binding?.source).toEqual(batchCommand.source)
    const replay = await postBatch(token, batchCommand)
    expect(replay.status).toBe(202)
    expect(await replay.json()).toMatchObject({ disposition: "duplicate", turnId: batchTurnId })
    expect(await db.agentInput.count({ where: { sessionId: objectiveSessionId, userId: objectiveUserId,
      clientMessageId: objectiveBatchMessageId } })).toBe(1)
    const dispatchRows = await waitForPublishedDispatch(batchTurnId, 15_000, objectiveSessionId)
    expect(dispatchRows).toHaveLength(1)
    expect(plain(dispatchRows[0]?.payload)).toMatchObject({ turnId: batchTurnId, sessionId: objectiveSessionId,
      ownerId: `web:${batchTurnId}` })
    const selectedTurns = await db.agentTurn.findMany({ where: { sessionId: objectiveSessionId, userId: objectiveUserId },
      select: { id: true, input: true } })
    expect(selectedTurns.filter(row => plain(plain(row.input)?.intent)?.kind === "selected_job_batch_preparation")
      .map(row => row.id)).toEqual([batchTurnId])

    worker.stdin?.write("continue-batch\n")
    const batchTerminal = await waitForTurnTerminal(batchTurnId, worker, 120_000, objectiveSessionId, objectiveUserId)
    if (batchTerminal.status !== "completed") {
      try { console.error(`Objective batch terminal diagnostic ${JSON.stringify(await readBatchFailureDiagnostic(batchTurnId, objectiveSessionId, objectiveUserId))}`) }
      catch { console.error("Objective batch terminal diagnostic unavailable") }
    }
    expect(batchTerminal).toMatchObject({ status: "completed", executionMode: "canonical_task_graph" })
    const workbenchResponse = await getBatch(token, batchTurnId, objectiveSessionId)
    expect(workbenchResponse.status).toBe(200)
    const workbench = plain(await workbenchResponse.json())
    expect(workbench).toMatchObject({ sessionId: objectiveSessionId, turnId: batchTurnId, status: "completed" })
    const batchJobs = Array.isArray(workbench?.jobs)
      ? workbench.jobs.map(plain).filter((job): job is Record<string, unknown> => job !== null) : []
    expect(batchJobs.map(job => job.jobId)).toEqual(selectedIds)
    for (const [index, job] of batchJobs.entries()) {
      const writer = plain(job.writer), artifactRef = plain(writer?.artifactRef), reviewer = plain(job.reviewer)
      expect(job).toMatchObject({ slotId: `slot-${index + 1}`, status: "completed" })
      expect(writer?.status).toBe("completed")
      expect(typeof artifactRef?.artifactId).toBe("string")
      expect(Number.isSafeInteger(artifactRef?.version)).toBe(true)
      expect(artifactRef?.contentHash).toMatch(/^sha256:[a-f0-9]{64}$/)
      expect(artifactRef?.sourceDigest).toMatch(/^sha256:[a-f0-9]{64}$/)
      expect(reviewer).toMatchObject({ status: "completed", reviewStatus: "passed" })
    }
    expect(await db.agentApproval.count({ where: { userId: objectiveUserId, sessionId: objectiveSessionId } })).toBe(0)
    expect(await db.applicationTask.count({ where: { userId: objectiveUserId, sessionId: objectiveSessionId } })).toBe(0)
    expect(await db.submissionAttempt.count({ where: { userId: objectiveUserId, jobId: { in: selectedIds } } })).toBe(0)
    const actions = await db.agentItem.findMany({ where: { sessionId: objectiveSessionId, type: "tool_call" }, select: { content: true } })
    const actionNames = actions.map(item => plain(item.content)?.toolName).filter((name): name is string => typeof name === "string")
    expect(actionNames).not.toContain("apply.submit")
    expect(actionNames.some(name => name.startsWith("browser.") || name.startsWith("form.") || name.startsWith("application.")
      || name.startsWith("approval.") || name.startsWith("employer."))).toBe(false)
  }, 300_000)
})

async function waitForTurnTerminal(turnId: string, child: Fixture, timeoutMs = 120_000, targetSessionId = sessionId, targetUserId = userId) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const turn = await db.agentTurn.findFirst({ where: { id: turnId, sessionId: targetSessionId, userId: targetUserId },
      select: { id: true, status: true, executionMode: true, rootTaskId: true, finalResponse: true } })
    if (turn && ["completed", "failed", "interrupted", "cancelled"].includes(turn.status)) return turn
    if (childEnded(child)) throw new Error(`Selected Job batch Worker exited before terminal Turn; ${JSON.stringify(childState(child))}`)
    await delay(100)
  }
  throw new Error(`Selected Job batch Turn did not terminalize; ${JSON.stringify(childState(child))}`)
}
