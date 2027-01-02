import { randomUUID } from "node:crypto"
import { spawn, type ChildProcess } from "node:child_process"
import { fileURLToPath } from "node:url"
import { Queue } from "bullmq"
import { Redis } from "ioredis"
import { Pool, type PoolClient } from "pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { ROOT_CHILD_STEP_BUDGET_ENABLED_ENV } from "./turn-engine-root-step-reservations.js"
import { rootBudgetWaitCandidateStepId } from "../subagents/root-budget-wait-protocol.js"
// @ts-expect-error The test-only MJS fixture helper has no TypeScript declaration file.
import { rootBudgetWaitResumeErrorCodeCategory, rootBudgetWaitResumeErrorNameCategory } from "../../queue/root-budget-wait-process-restart.fixture-support.mjs"

const DATABASE_NAME = "applymate_agent_brain_ci"
const fixturePath = fileURLToPath(new URL("../../queue/root-budget-wait-process-restart.fixture.mjs", import.meta.url))
const workerCwd = fileURLToPath(new URL("../../..", import.meta.url))
const webTsconfigPath = fileURLToPath(new URL("../../../../web/tsconfig.json", import.meta.url))
const childTimeoutMs = 8_000
const workerOneWaitTimeoutMs = 70_000
const workerTwoCompletionTimeoutMs = 150_000
const workerTwoContextTimeoutMs = 90_000
const workerTwoTerminalTimeoutMs = 90_000
// The outer budget covers Worker 1 setup/restart plus Worker 2's sequential 330s phases and cleanup.
const processRestartIntegrationTimeoutMs = 600_000

type WorkerChild = ChildProcess & { output: string[]; errors: string[] }
type FixtureIds = { suffix: string; userId: string; sessionId: string; turnId?: string; waitId?: string; rootTaskId?: string; childTaskId?: string }
type WaitSnapshot = { waitId: string; waitStepId: string; rootTaskId: string; childTaskId: string }
type TestPausableQueue = { isPaused(): Promise<boolean>; pause(): Promise<unknown>; resume(): Promise<unknown> }
type PauseOwnership = { mayBePausedByTest: boolean }
type FixtureDiagnosticSource = Pick<WorkerChild, "output" | "errors">

const FIXTURE_PROGRESS_MARKERS = new Map<string, string>([
  ["COMMAND_ACCEPTANCE_STARTED", "command_acceptance_started"],
  ["COMMAND_ACCEPTANCE_IMPORTS_READY", "command_acceptance_imports_ready"],
  ["COMMAND_ACCEPTANCE_SERVICE_READY", "command_acceptance_service_ready"],
  ["COMMAND_ACCEPTANCE_FIRST_CALL_COMPLETE", "command_acceptance_first_call_complete"],
  ["COMMAND_ACCEPTANCE_REPLAY_COMPLETE", "command_acceptance_replay_complete"],
  ["WORKER_READY one", "worker_ready_one"], ["WORKER_READY two", "worker_ready_two"],
  ["ROOT_WAIT_PERSISTED", "root_wait_persisted"], ["ROOT_WAIT_CONTEXT_VERIFIED", "root_wait_context_verified"],
  ["ROOT_TURN_COMPLETED", "root_turn_completed"],
])
const FIXTURE_ERROR_CATEGORIES = new Map<string, string>([
  ["canonical_root_budget_wait_resolver_unavailable", "wait_resolver"],
  ["root_budget_process_fixture_flag_missing", "configuration"],
  ["root_budget_command_acceptance_requires_disposable_postgres", "configuration"],
  ["root_budget_wait_process_fixture_timeout", "wait_persistence"],
  ["root_budget_worker_one_unexpected_model_request", "fixture_model"],
  ["root_budget_worker_two_duplicate_model_request", "fixture_model"],
  ["root_budget_plan_tool_unavailable", "fixture_model"],
  ["root_budget_wait_context_message_missing_or_ambiguous", "context_validation"],
  ["root_budget_wait_context_message_invalid", "context_validation"],
  ["root_budget_wait_context_identity_or_status_invalid", "context_validation"],
  ["root_budget_worker_two_turn_terminal_failure", "turn_terminal"],
  ["root_budget_worker_two_turn_completion_timeout", "turn_timeout"],
  ["root_budget_fixture_unclassified_error", "other"],
  ["root_budget_fixture_close_failed", "cleanup"],
  ["root_budget_fixture_redis_close_failed", "cleanup"],
])

function safeFixtureProgress(output: readonly string[]): string {
  const stages: string[] = []
  for (const line of output) {
    const fixed = FIXTURE_PROGRESS_MARKERS.get(line)
    if (fixed) { stages.push(fixed); continue }
    const request = /^(ROOT_PLAN_MODEL_REQUEST|ROOT_EVALUATION_MODEL_REQUEST|CHILD_MODEL_REQUEST) ([1-5])$/.exec(line)
    if (request) stages.push(`${request[1]!.toLowerCase()}_${request[2]}`)
  }
  return stages.slice(-8).join(">") || "none"
}

function safeFixturePhase(progress: string): string {
  if (progress.includes("command_acceptance_")) return "command_acceptance"
  if (progress.includes("root_turn_completed")) return "completed"
  if (progress.includes("root_wait_context_verified")) return "post_restart_evaluation"
  if (progress.includes("root_wait_persisted")) return "parked_wait"
  if (progress.includes("child_model_request_")) return "child_execution"
  if (progress.includes("root_plan_model_request_2")) return "post_plan_wait"
  if (progress.includes("root_plan_model_request_1")) return "root_plan"
  if (progress.includes("worker_ready_one") || progress.includes("worker_ready_two")) return "turn_queue_dispatch"
  if (progress.includes("worker_ready_")) return "runtime_ready"
  return "bootstrap"
}

function safeFixtureErrorCategory(errors: readonly string[]): string {
  const first = errors[0]
  if (!first) return "none"
  if (first.startsWith("bootstrap_close: ") || first.startsWith("redis_close: ")) return "cleanup"
  return FIXTURE_ERROR_CATEGORIES.get(first) ?? "other"
}

const SAFE_FIXTURE_ERROR_NAME_CATEGORIES = new Set([
  "error", "type_error", "range_error", "reference_error", "syntax_error", "aggregate_error",
  "steering_marker_error", "turn_engine_error", "state_refresh_retry", "prepared_question_retry",
  "orphan_pause_usage_recovered", "non_error", "other",
])

function safeFixtureErrorNameCategory(errors: readonly string[]): string {
  const marker = errors.find(line => line.startsWith("ROOT_BUDGET_FIXTURE_ERROR_NAME "))
  if (!marker) return "none"
  const category = /^ROOT_BUDGET_FIXTURE_ERROR_NAME ([a-z_]+)$/.exec(marker)?.[1]
  return category && SAFE_FIXTURE_ERROR_NAME_CATEGORIES.has(category) ? category : "unavailable"
}

const SAFE_BOOTSTRAP_NODE_ERROR_CODES = new Map([
  ["ERR_MODULE_NOT_FOUND", "module_not_found"], ["ERR_PACKAGE_PATH_NOT_EXPORTED", "package_export"],
  ["ERR_PACKAGE_IMPORT_NOT_DEFINED", "package_import"], ["ERR_UNKNOWN_FILE_EXTENSION", "file_extension"],
  ["ERR_UNSUPPORTED_DIR_IMPORT", "directory_import"], ["ERR_INVALID_PACKAGE_CONFIG", "package_config"],
  ["ERR_REQUIRE_ESM", "require_esm"], ["ERR_INVALID_MODULE_SPECIFIER", "module_specifier"],
])
const SAFE_BOOTSTRAP_ERROR_NAMES = new Map([
  ["TypeError", "type_error"], ["SyntaxError", "syntax_error"], ["ReferenceError", "reference_error"],
  ["RangeError", "range_error"], ["AggregateError", "aggregate_error"], ["Error", "error"],
])
const SAFE_BOOTSTRAP_ERROR_CODE_CATEGORIES = new Set([
  "module_not_found", "package_export", "package_import", "file_extension", "directory_import", "package_config",
  "require_esm", "module_specifier", "no_code", "other", "non_error",
])

function safeFixtureBootstrapErrorCategory(errors: readonly string[]): string {
  for (const line of errors.slice(0, 12)) {
    const codeCategory = /^ROOT_BUDGET_FIXTURE_ERROR_CODE ([a-z_]+)$/.exec(line)?.[1]
    if (codeCategory) return SAFE_BOOTSTRAP_ERROR_CODE_CATEGORIES.has(codeCategory) ? codeCategory : "error_code_other"
    const nodeCode = /^Error \[(ERR_[A-Z0-9_]+)\]:/.exec(line)?.[1]
    if (nodeCode) return SAFE_BOOTSTRAP_NODE_ERROR_CODES.get(nodeCode) ?? "node_error_other"
    if (/^SyntaxError:/.test(line) && /(?:not valid JSON|property name .* JSON|in JSON at position)/i.test(line)) return "json_parse"
    if (/^SyntaxError:/.test(line) && /requested module .* does not provide an export named/i.test(line)) return "missing_export"
    if (/^SyntaxError:/.test(line) && /import statement outside a module/i.test(line)) return "module_mode"
    if (/^SyntaxError:/.test(line) && /(?:Unexpected token|Invalid or unexpected token)/i.test(line)) return "syntax_parse"
    const name = /^([A-Za-z]+Error):/.exec(line)?.[1]
    if (name) return SAFE_BOOTSTRAP_ERROR_NAMES.get(name) ?? "error_other"
  }
  return "none"
}

function fixtureFailureDiagnostic(child: FixtureDiagnosticSource): string {
  const stages = safeFixtureProgress(child.output)
  const nameCategory = safeFixtureErrorNameCategory(child.errors)
  const bootstrapCategory = safeFixtureBootstrapErrorCategory(child.errors)
  return `phase=${safeFixturePhase(stages)}; stages=${stages}; category=${safeFixtureErrorCategory(child.errors)}`
    + `${nameCategory === "none" ? "" : `; errorName=${nameCategory}`}`
    + `${bootstrapCategory === "none" ? "" : `; bootstrapError=${bootstrapCategory}`}; stderrLines=${child.errors.length}`
}

const SAFE_TERMINAL_STATUSES = new Set([
  "queued", "running", "streaming", "waiting_for_dependency", "waiting_for_tool", "waiting_for_user",
  "waiting", "completed", "failed", "interrupted", "cancelled", "closed", "retrying", "suspended",
])
const SAFE_TERMINAL_FAILURE_FAMILIES = new Map<string, string>([
  ["budget_exhausted", "budget"], ["step_limit", "budget"], ["root_step_budget_history_invalid", "budget"],
  ["turn_budget_limit_invalid", "budget"], ["turn_budget_usage_invalid", "budget"],
  ["task_graph_verification_unverified", "verification_unverified"], ["task_graph_verification_failed", "verification_failed"],
  ["invalid_structured_result", "structured_result_invalid"], ["final_unverified", "final_unverified"],
  ["evidence_missing", "evidence_missing"], ["evidence_conflict", "evidence_conflict"],
  ["task_graph_repair_target_unresolved", "repair_target_unresolved"],
  ["model_incomplete", "model"], ["output_budget_exhausted", "model"], ["provider_result_unknown", "model"],
  ["persistence_conflict", "persistence"], ["no_progress", "no_progress"],
  ["turn_execution_failed", "execution"], ["lease_lost", "lease"], ["root_budget_wait_turn_fenced", "lease"],
])
const SAFE_TERMINAL_EVENT_NAMES = new Map<string, string>([
  ["step.started", "stepStarted"], ["step.completed", "stepCompleted"],
  ["model.started", "modelStarted"], ["model.completed", "modelCompleted"],
  ["model.failed", "modelFailed"], ["model.usage", "modelUsage"],
])
const SAFE_VERIFICATION_STATUSES = new Set(["passed", "failed", "unverified"])
const SAFE_VERIFICATION_REASONS = new Set([
  "criteria_met", "criterion_not_met", "reported_score_below_minimum", "contract_invalid", "projection_invalid",
  "role_mismatch", "canonical_evidence_missing", "canonical_evidence_invalid", "canonical_evidence_ambiguous",
  "result_invalid", "result_ambiguous", "result_evidence_unbound", "repair_target_unresolved",
])
const SAFE_ROOT_WAIT_STATUSES = new Set(["waiting", "ready", "timed_out", "scope_conflict", "interrupted", "closed"])
const SAFE_STRUCTURED_OUTPUT_FAILURE_CATEGORIES = new Set([
  "missing_final_output", "result_too_large", "result_shape_invalid", "evidence_binding_invalid",
])

type TerminalStepSummary = { taskId: string; status: string; errorCode: string | null; count: number }
type TerminalEventSummary = { taskId: string; type: string; count: number }

function safeTerminalStatus(value: unknown): string {
  return typeof value === "string" && SAFE_TERMINAL_STATUSES.has(value) ? value : "other"
}

function safeTerminalFailureFamily(value: unknown): string {
  if (value == null) return "none"
  return typeof value === "string" ? SAFE_TERMINAL_FAILURE_FAMILIES.get(value) ?? "other" : "other"
}

function safeTerminalCount(value: unknown): string {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 1_000 ? String(value) : "many"
}

function safeOptionalCount(value: unknown): string { return value == null ? "missing" : safeTerminalCount(value) }

function safeBoolean(value: unknown): string { return value === true ? "yes" : value === false ? "no" : "unknown" }

function safeRootWaitStatus(value: unknown): string {
  return value == null ? "missing" : typeof value === "string" && SAFE_ROOT_WAIT_STATUSES.has(value) ? value : "other"
}

function safeResultEnvelopeStatus(value: unknown): string {
  return value == null ? "missing" : safeTerminalStatus(value)
}

function safeStructuredOutputFailureCategory(value: unknown): string {
  return value == null ? "none" : typeof value === "string" && SAFE_STRUCTURED_OUTPUT_FAILURE_CATEGORIES.has(value) ? value : "other"
}

function safeVerificationStatus(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "unavailable"
  const status = (value as Record<string, unknown>).status
  return typeof status === "string" && SAFE_VERIFICATION_STATUSES.has(status) ? status : "other"
}

function safeChildResultBoundary(input: {
  childStatus: unknown; resultStatus: unknown; structuredResultPresent: unknown; verificationReport: unknown
}): string {
  const childStatus = safeTerminalStatus(input.childStatus)
  const resultStatus = safeResultEnvelopeStatus(input.resultStatus)
  const verificationStatus = safeVerificationStatus(input.verificationReport)
  if (childStatus === "failed" && resultStatus === "completed"
    && (verificationStatus === "failed" || verificationStatus === "unverified")) return "completed_result_not_verified"
  if (childStatus === "failed" && (resultStatus === "failed" || resultStatus === "missing") && input.structuredResultPresent === false
    && (verificationStatus === "unavailable" || verificationStatus === "unverified")) {
    return "failed_without_structured_result"
  }
  return "undetermined"
}

function safeTaskStepSummary(taskId: string, rows: readonly TerminalStepSummary[]): string {
  const entries = rows.filter(row => row.taskId === taskId)
    .map(row => `${safeTerminalStatus(row.status)}:${safeTerminalCount(row.count)}/${safeTerminalFailureFamily(row.errorCode)}`)
  return [...new Set(entries)].sort().join(",") || "none"
}

function safeTaskEventSummary(taskId: string, rows: readonly TerminalEventSummary[]): string {
  return [...rows.filter(row => row.taskId === taskId)
    .flatMap(row => {
      const name = SAFE_TERMINAL_EVENT_NAMES.get(row.type)
      return name ? [`${name}:${safeTerminalCount(row.count)}`] : []
    })].sort().join(",") || "none"
}

function safeTaskStepCount(taskId: string, rows: readonly TerminalStepSummary[]): string {
  const count = rows.filter(row => row.taskId === taskId).reduce((total, row) => total + row.count, 0)
  return safeTerminalCount(count)
}

function safeVerificationSummary(value: unknown): string {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return "unavailable"
    const report = value as Record<string, unknown>
    const status = typeof report.status === "string" && SAFE_VERIFICATION_STATUSES.has(report.status) ? report.status : "other"
    const reason = typeof report.reasonCode === "string" && SAFE_VERIFICATION_REASONS.has(report.reasonCode) ? report.reasonCode : "other"
    if (!Array.isArray(report.criteria) || report.criteria.length > 8) return `${status}/${reason}:criteria_unavailable`
    const counts = { passed: 0, failed: 0, unverified: 0 }
    for (const criterion of report.criteria) {
      if (!criterion || typeof criterion !== "object" || Array.isArray(criterion)) return `${status}/${reason}:criteria_invalid`
      const criterionStatus = (criterion as Record<string, unknown>).status
      if (criterionStatus !== "passed" && criterionStatus !== "failed" && criterionStatus !== "unverified") {
        return `${status}/${reason}:criteria_invalid`
      }
      counts[criterionStatus] += 1
    }
    return `${status}/${reason}:${counts.passed}p${counts.failed}f${counts.unverified}u`
  } catch { return "unavailable" }
}

function projectSafeTerminalSnapshot(input: {
  turnStatus: unknown; turnError: unknown; rootStatus: unknown; rootFailure: unknown;
  childStatus: unknown; childFailure: unknown; childVerificationReport: unknown; rootTaskId: string; childTaskId: string;
  childEnvelopeStatus: unknown; childStructuredOutputFailureCategory: unknown; childHasFinalText: unknown;
  childHasStructuredResult: unknown; childResultStepCount: unknown; childResultToolCallCount: unknown;
  rootWaitStatus: unknown; waitConsumed: unknown; waitTargetsChild: unknown; bindingPresent: unknown;
  bindingMatchesCandidate: unknown; candidatePresent: unknown; candidateStatus: unknown;
  childToolCallCount: unknown; steps: readonly TerminalStepSummary[]; events: readonly TerminalEventSummary[]
}): string {
  return `terminal_snapshot=turn:${safeTerminalStatus(input.turnStatus)}/${safeTerminalFailureFamily(input.turnError)}`
    + `;root:${safeTerminalStatus(input.rootStatus)}/${safeTerminalFailureFamily(input.rootFailure)}`
    + `;child:${safeTerminalStatus(input.childStatus)}/${safeTerminalFailureFamily(input.childFailure)}`
    + `;childEnvelope=${safeResultEnvelopeStatus(input.childEnvelopeStatus)}/${safeStructuredOutputFailureCategory(input.childStructuredOutputFailureCategory)}`
    + `;childBoundary=${safeChildResultBoundary({ childStatus: input.childStatus, resultStatus: input.childEnvelopeStatus,
      structuredResultPresent: input.childHasStructuredResult, verificationReport: input.childVerificationReport })}`
    + `;childFields=finalText:${safeBoolean(input.childHasFinalText)},structuredResult:${safeBoolean(input.childHasStructuredResult)}`
    + `;resultCounts=steps:${safeOptionalCount(input.childResultStepCount)},toolCalls:${safeOptionalCount(input.childResultToolCallCount)}`
    + `;childVerification=${safeVerificationSummary(input.childVerificationReport)}`
    + `;rootWait=${safeRootWaitStatus(input.rootWaitStatus)};waitConsumed=${safeBoolean(input.waitConsumed)}`
    + `;waitTargetsChild=${safeBoolean(input.waitTargetsChild)};bindingPresent=${safeBoolean(input.bindingPresent)}`
    + `;bindingMatchesCandidate=${safeBoolean(input.bindingMatchesCandidate)}`
    + `;candidate=${safeBoolean(input.candidatePresent)}/${input.candidateStatus == null ? "missing" : safeTerminalStatus(input.candidateStatus)}`
    + `;rootSteps=${safeTaskStepSummary(input.rootTaskId, input.steps)}`
    + `;childSteps=${safeTaskStepSummary(input.childTaskId, input.steps)}`
    + `;childPhysicalSteps=${safeTaskStepCount(input.childTaskId, input.steps)};childToolCalls=${safeOptionalCount(input.childToolCallCount)}`
    + `;rootEvents=${safeTaskEventSummary(input.rootTaskId, input.events)}`
    + `;childEvents=${safeTaskEventSummary(input.childTaskId, input.events)}`
}

async function safeWorkerTwoTerminalSnapshot(ids: FixtureIds): Promise<string> {
  if (!pool || !ids.turnId || !ids.rootTaskId || !ids.childTaskId || !ids.waitId) return "terminal_snapshot=unavailable"
  const candidateId = rootBudgetWaitCandidateStepId(ids.waitId)
  if (!candidateId) return "terminal_snapshot=unavailable"
  let client: PoolClient | undefined
  try {
    client = await pool.connect()
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
    const state = await client.query<{ turnStatus: string; turnError: string | null; rootStatus: string | null;
      rootFailure: string | null; childStatus: string | null; childFailure: string | null; childVerificationReport: unknown;
      childEnvelopeStatus: string | null; childStructuredOutputFailureCategory: string | null; childHasFinalText: boolean;
      childHasStructuredResult: boolean; childResultStepCount: number | null; childResultToolCallCount: number | null;
      rootWaitStatus: string | null; waitConsumed: boolean; waitTargetsChild: boolean; bindingPresent: boolean;
      bindingMatchesCandidate: boolean; candidatePresent: boolean; candidateStatus: string | null }>(`SELECT turn."status" AS "turnStatus", turn."error" AS "turnError",
        root."status" AS "rootStatus", root."failureReason" AS "rootFailure",
        child."status" AS "childStatus", child."failureReason" AS "childFailure",
        child."result"->'taskGraphVerificationReport' AS "childVerificationReport",
        child."result"->>'status' AS "childEnvelopeStatus",
        child."result"->>'structuredOutputFailureCategory' AS "childStructuredOutputFailureCategory",
        COALESCE(child."result" ? 'finalText', false) AS "childHasFinalText",
        COALESCE(child."result" ? 'structuredResult', false) AS "childHasStructuredResult",
        CASE WHEN jsonb_typeof(child."result"->'stepCount') = 'number'
          AND (child."result"->>'stepCount') ~ '^(0|[1-9][0-9]{0,2}|1000)$'
          THEN (child."result"->>'stepCount')::int ELSE NULL END AS "childResultStepCount",
        CASE WHEN jsonb_typeof(child."result"->'toolCallCount') = 'number'
          AND (child."result"->>'toolCallCount') ~ '^(0|[1-9][0-9]{0,2}|1000)$'
          THEN (child."result"->>'toolCallCount')::int ELSE NULL END AS "childResultToolCallCount",
        wait."status" AS "rootWaitStatus", wait."consumedAt" IS NOT NULL AS "waitConsumed",
        COALESCE(wait."targetTaskIds" @> jsonb_build_array($4::text), false) AS "waitTargetsChild",
        binding."waitId" IS NOT NULL AS "bindingPresent", COALESCE(binding."stepId" = $7, false) AS "bindingMatchesCandidate",
        candidate."id" IS NOT NULL AS "candidatePresent", candidate."status" AS "candidateStatus"
      FROM "agent_turns" AS turn
      JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."sessionId" = turn."sessionId"
        AND root."turnId" = turn."id" AND root."parentTaskId" IS NULL
      LEFT JOIN "sub_agent_tasks" AS child ON child."id" = $4 AND child."sessionId" = turn."sessionId"
        AND child."turnId" = turn."id" AND child."rootTaskId" = root."id" AND child."parentTaskId" = root."id"
      LEFT JOIN "agent_root_budget_waits" AS wait ON wait."id" = $6 AND wait."userId" = turn."userId"
        AND wait."sessionId" = turn."sessionId" AND wait."turnId" = turn."id" AND wait."rootTaskId" = root."id"
      LEFT JOIN "agent_root_budget_wait_bindings" AS binding ON binding."waitId" = wait."id"
        AND binding."userId" = turn."userId" AND binding."sessionId" = turn."sessionId"
        AND binding."turnId" = turn."id" AND binding."rootTaskId" = root."id"
      LEFT JOIN "agent_steps" AS candidate ON candidate."id" = $7 AND candidate."sessionId" = turn."sessionId"
        AND candidate."turnId" = turn."id" AND candidate."taskId" = root."id"
      WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3 AND turn."rootTaskId" = $5`,
    [ids.turnId, ids.sessionId, ids.userId, ids.childTaskId, ids.rootTaskId, ids.waitId, candidateId])
    if (state.rows.length !== 1 || !state.rows[0]?.childStatus) {
      await client.query("ROLLBACK")
      return "terminal_snapshot=unavailable"
    }
    const steps = await client.query<TerminalStepSummary>(`SELECT "taskId", "status", "errorCode", COUNT(*)::int AS "count"
      FROM "agent_steps" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" IN ($3, $4)
      GROUP BY "taskId", "status", "errorCode" ORDER BY "taskId", "status", "errorCode" LIMIT 32`,
    [ids.sessionId, ids.turnId, ids.rootTaskId, ids.childTaskId])
    const events = await client.query<TerminalEventSummary>(`SELECT "taskId", "type", COUNT(*)::int AS "count"
      FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" IN ($3, $4)
        AND "type" IN ('step.started', 'step.completed', 'model.started', 'model.completed', 'model.failed', 'model.usage')
      GROUP BY "taskId", "type" ORDER BY "taskId", "type"`,
    [ids.sessionId, ids.turnId, ids.rootTaskId, ids.childTaskId])
    const snapshot = projectSafeTerminalSnapshot({ ...state.rows[0], rootTaskId: ids.rootTaskId,
      childTaskId: ids.childTaskId, steps: steps.rows, events: events.rows,
      childToolCallCount: (await client.query<{ count: number }>(`SELECT COUNT(*)::int AS "count" FROM "agent_items"
        WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "type" = 'tool_call'`,
      [ids.sessionId, ids.turnId, ids.childTaskId])).rows[0]?.count })
    await client.query("COMMIT")
    return snapshot
  } catch {
    try { await client?.query("ROLLBACK") } catch { /* Diagnostic read failure stays unavailable. */ }
    return "terminal_snapshot=unavailable"
  } finally {
    client?.release()
  }
}

async function pauseExclusiveTestQueue(queue: TestPausableQueue, ownership: PauseOwnership): Promise<void> {
  const wasPaused = await queue.isPaused()
  if (wasPaused) throw new Error("Disposable child queue was already paused before test mutation")
  ownership.mayBePausedByTest = true
  await queue.pause()
  if (!await queue.isPaused()) throw new Error("Disposable child queue pause could not be confirmed")
}

async function resumeOwnedTestQueue(queue: TestPausableQueue, ownership: PauseOwnership): Promise<void> {
  if (!ownership.mayBePausedByTest) return
  await queue.resume()
  if (await queue.isPaused()) throw new Error("Disposable child queue resume could not be confirmed")
  ownership.mayBePausedByTest = false
}

function includeCleanupFailure(primary: unknown, cleanup: unknown): AggregateError {
  return new AggregateError([primary, cleanup], "Root budget process restart test and cleanup both failed", { cause: primary })
}

describe("Root budget disposable queue pause ownership", () => {
  it("fails before mutation when the prior queue state is paused or unreadable", async () => {
    const ownership: PauseOwnership = { mayBePausedByTest: false }
    const pause = vi.fn(async () => undefined)
    const resume = vi.fn(async () => undefined)
    const alreadyPaused: TestPausableQueue = { isPaused: vi.fn(async () => true), pause, resume }
    await expect(pauseExclusiveTestQueue(alreadyPaused, ownership)).rejects.toThrow("already paused")
    expect(pause).not.toHaveBeenCalled()
    expect(ownership.mayBePausedByTest).toBe(false)

    const statusError = new Error("queue status unavailable")
    const unreadable: TestPausableQueue = { isPaused: vi.fn(async () => { throw statusError }), pause, resume }
    await expect(pauseExclusiveTestQueue(unreadable, ownership)).rejects.toBe(statusError)
    expect(pause).not.toHaveBeenCalled()
    expect(ownership.mayBePausedByTest).toBe(false)
  })

  it("keeps ownership across ambiguous pause and resume acknowledgements for cleanup retry", async () => {
    let paused = false
    let resumeAttempts = 0
    const pauseAckError = new Error("pause acknowledgement lost")
    const resumeAckError = new Error("resume acknowledgement lost")
    const queue: TestPausableQueue = {
      isPaused: vi.fn(async () => paused),
      pause: vi.fn(async () => { paused = true; throw pauseAckError }),
      resume: vi.fn(async () => {
        resumeAttempts += 1
        paused = false
        if (resumeAttempts === 1) throw resumeAckError
      }),
    }
    const ownership: PauseOwnership = { mayBePausedByTest: false }
    await expect(pauseExclusiveTestQueue(queue, ownership)).rejects.toBe(pauseAckError)
    expect(ownership.mayBePausedByTest).toBe(true)
    await expect(resumeOwnedTestQueue(queue, ownership)).rejects.toBe(resumeAckError)
    expect(ownership.mayBePausedByTest).toBe(true)
    await expect(resumeOwnedTestQueue(queue, ownership)).resolves.toBeUndefined()
    expect(ownership.mayBePausedByTest).toBe(false)
    expect(resumeAttempts).toBe(2)
  })

  it("reports cleanup failure after the original test error", () => {
    const primary = new Error("test assertion failed")
    const cleanup = new Error("queue resume failed")
    const combined = includeCleanupFailure(primary, cleanup)
    expect(combined.errors).toEqual([primary, cleanup])
    expect(combined.cause).toBe(primary)
  })

  it("projects only fixed process progress and error categories", () => {
    const diagnostic = fixtureFailureDiagnostic({
      output: ["WORKER_READY one", "ROOT_PLAN_MODEL_REQUEST 1", "COMMAND_ACCEPTED {\"turnId\":\"private-id\"}"],
      errors: ["canonical_root_budget_wait_resolver_unavailable", "private stderr"],
    })
    expect(diagnostic).toBe("phase=root_plan; stages=worker_ready_one>root_plan_model_request_1; category=wait_resolver; stderrLines=2")
    expect(diagnostic).not.toContain("private-id")
    expect(diagnostic).not.toContain("private stderr")
  })

  it("maps unknown process errors and output to bounded placeholders", () => {
    expect(rootBudgetWaitResumeErrorNameCategory(new TypeError("private error"))).toBe("type_error")
    expect(rootBudgetWaitResumeErrorNameCategory(new Error("private error"))).toBe("error")
    expect(rootBudgetWaitResumeErrorNameCategory({ name: "PrivateError" })).toBe("other")
    expect(rootBudgetWaitResumeErrorCodeCategory(Object.assign(new Error("private error"), { code: "ERR_MODULE_NOT_FOUND" })))
      .toBe("module_not_found")
    expect(rootBudgetWaitResumeErrorCodeCategory(Object.assign(new Error("private error"), { code: "MODULE_NOT_FOUND" })))
      .toBe("module_not_found")
    expect(rootBudgetWaitResumeErrorCodeCategory(new Error("private error"))).toBe("no_code")
    expect(fixtureFailureDiagnostic({ output: ["raw output with an ID"], errors: ["raw error text"] }))
      .toBe("phase=bootstrap; stages=none; category=other; stderrLines=1")
    expect(fixtureFailureDiagnostic({ output: [], errors: ["root_budget_fixture_unclassified_error",
      "ROOT_BUDGET_FIXTURE_ERROR_NAME type_error"] }))
      .toBe("phase=bootstrap; stages=none; category=other; errorName=type_error; stderrLines=2")
    const loaderDiagnostic = fixtureFailureDiagnostic({ output: [], errors: [
      "node:internal/modules/esm/resolve:690", "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'private' from '/private/root'"] })
    expect(loaderDiagnostic).toContain("bootstrapError=module_not_found")
    expect(loaderDiagnostic).not.toContain("private")
    expect(safeFixtureBootstrapErrorCategory(["TypeError: private message"])).toBe("type_error")
    expect(safeFixtureBootstrapErrorCategory(["Error [ERR_PRIVATE_CODE]: private message"])).toBe("node_error_other")
    expect(safeFixtureBootstrapErrorCategory(["ROOT_BUDGET_FIXTURE_ERROR_CODE module_not_found"])).toBe("module_not_found")
    expect(safeFixtureBootstrapErrorCategory(["SyntaxError: Expected property name in JSON at position 1: {private}"])).toBe("json_parse")
    expect(safeFixtureBootstrapErrorCategory(["SyntaxError: The requested module 'private-path' does not provide an export named 'private-export'"]))
      .toBe("missing_export")
    expect(safeFixtureBootstrapErrorCategory(["SyntaxError: Cannot use import statement outside a module"])).toBe("module_mode")
    expect(safeFixtureBootstrapErrorCategory(["SyntaxError: Unexpected token 'private'"])).toBe("syntax_parse")
    expect(fixtureFailureDiagnostic({ output: ["WORKER_READY one"], errors: [] }))
      .toBe("phase=turn_queue_dispatch; stages=worker_ready_one; category=none; stderrLines=0")
    expect(fixtureFailureDiagnostic({ output: ["COMMAND_ACCEPTANCE_STARTED", "COMMAND_ACCEPTANCE_IMPORTS_READY"],
      errors: ["root_budget_fixture_unclassified_error", "ROOT_BUDGET_FIXTURE_ERROR_NAME error"] }))
      .toBe("phase=command_acceptance; stages=command_acceptance_started>command_acceptance_imports_ready; category=other; errorName=error; stderrLines=2")
    const snapshot = projectSafeTerminalSnapshot({ turnStatus: "failed", turnError: "private error text",
      rootStatus: "waiting", rootFailure: null, childStatus: "running",
      childFailure: "task_graph_verification_failed", childVerificationReport: {
        status: "failed", reasonCode: "criterion_not_met",
        criteria: [{ criterionId: "private-criterion", status: "failed", reasonCode: "criterion_not_met" }],
      }, childEnvelopeStatus: "private-status", childStructuredOutputFailureCategory: "private-category",
      childHasFinalText: "private-presence", childHasStructuredResult: false,
      childResultStepCount: 1_001, childResultToolCallCount: -1,
      rootWaitStatus: "private-wait-status", waitConsumed: "private-consumed", waitTargetsChild: true,
      bindingPresent: false, bindingMatchesCandidate: false, candidatePresent: true, candidateStatus: "private-candidate-status",
      childToolCallCount: 1, rootTaskId: "private-root-id", childTaskId: "private-child-id",
      steps: [{ taskId: "private-child-id", status: "failed", errorCode: "private-step-error", count: 1 }],
      events: [{ taskId: "private-child-id", type: "model.started", count: 1 },
        { taskId: "private-child-id", type: "private.event", count: 1 }],
    })
    expect(snapshot).toBe("terminal_snapshot=turn:failed/other;root:waiting/none;child:running/verification_failed;childEnvelope=other/other;childBoundary=undetermined;childFields=finalText:unknown,structuredResult:no;resultCounts=steps:many,toolCalls:many;childVerification=failed/criterion_not_met:0p1f0u;rootWait=other;waitConsumed=unknown;waitTargetsChild=yes;bindingPresent=no;bindingMatchesCandidate=no;candidate=yes/other;rootSteps=none;childSteps=failed:1/other;childPhysicalSteps=1;childToolCalls=1;rootEvents=none;childEvents=modelStarted:1")
    expect(snapshot).not.toContain("private")
  })

  it("distinguishes child failure without structured output from TaskGraph rejection of a completed result", () => {
    const shared = {
      turnStatus: "failed", turnError: "private turn failure", rootStatus: "waiting", rootFailure: null,
      childFailure: "invalid_structured_result", childVerificationReport: { status: "unverified", reasonCode: "result_invalid",
        criteria: [{ criterionId: "PRIVATE_CRITERION", status: "unverified", reasonCode: "result_invalid" }] },
      childHasFinalText: false, childHasStructuredResult: false, childResultStepCount: 2, childResultToolCallCount: 1,
      rootWaitStatus: "ready", waitConsumed: false, waitTargetsChild: true, bindingPresent: false,
      bindingMatchesCandidate: false, candidatePresent: true, candidateStatus: "queued", childToolCallCount: 1,
      rootTaskId: "PRIVATE_ROOT_ID", childTaskId: "PRIVATE_CHILD_ID",
      steps: [{ taskId: "PRIVATE_CHILD_ID", status: "completed", errorCode: null, count: 1 }],
      events: [{ taskId: "PRIVATE_CHILD_ID", type: "model.completed", count: 1 }],
    }
    const childFailure = projectSafeTerminalSnapshot({ ...shared, childStatus: "failed", childEnvelopeStatus: "failed",
      childStructuredOutputFailureCategory: "result_shape_invalid" })
    expect(childFailure).toContain("childBoundary=failed_without_structured_result")
    expect(childFailure).toContain("childEnvelope=failed/result_shape_invalid")
    expect(childFailure).toContain("childFields=finalText:no,structuredResult:no")
    expect(childFailure).toContain("childVerification=unverified/result_invalid:0p0f1u")

    expect(safeChildResultBoundary({ childStatus: "failed", resultStatus: null,
      structuredResultPresent: false, verificationReport: null })).toBe("failed_without_structured_result")

    const verificationFailure = projectSafeTerminalSnapshot({ ...shared, childStatus: "failed",
      childFailure: "task_graph_verification_failed", childEnvelopeStatus: "completed",
      childStructuredOutputFailureCategory: null, childHasFinalText: true, childHasStructuredResult: false,
      childVerificationReport: { status: "failed", reasonCode: "criterion_not_met",
        criteria: [{ criterionId: "PRIVATE_CRITERION", status: "failed", finding: "PRIVATE_RESULT" }] },
    })
    expect(verificationFailure).toContain("childBoundary=completed_result_not_verified")
    expect(verificationFailure).toContain("childEnvelope=completed/none")
    expect(verificationFailure).toContain("childFields=finalText:yes,structuredResult:no")
    expect(verificationFailure).not.toContain("PRIVATE")
  })
})

function disposableDatabaseUrl(): string | null {
  const required = process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true"
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!value || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true") {
    if (required) throw new Error("Root budget process restart requires the dedicated disposable PostgreSQL service")
    return null
  }
  const url = new URL(value)
  if (url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== "5432"
    || url.username !== "postgres" || url.password !== "postgres" || url.pathname !== `/${DATABASE_NAME}`
    || url.search || url.hash) throw new Error("Root budget process restart accepts only the named loopback disposable PostgreSQL service")
  return value
}

function disposableRedisUrl(): string | null {
  const required = process.env.RUN_AGENT_TURN_REDIS_INTEGRATION === "1"
  const value = process.env.AGENT_TURN_REDIS_TEST_URL
  if (!value || process.env.AGENT_TURN_REDIS_TEST_DISPOSABLE !== "true") {
    if (required) throw new Error("Root budget process restart requires the dedicated disposable Redis service")
    return null
  }
  const url = new URL(value)
  if (url.protocol !== "redis:" || !["127.0.0.1", "localhost", "::1"].includes(url.hostname)
    || url.port !== "6379" || url.pathname !== "/15" || url.username || url.password || url.search || url.hash) {
    throw new Error("Root budget process restart accepts only the disposable loopback Redis DB 15 service")
  }
  return value
}

function assertDisposableSubagentQueueScope(): void {
  if (!redisUrl || process.env.AGENT_TURN_REDIS_TEST_DISPOSABLE !== "true"
    || process.env.RUN_AGENT_TURN_REDIS_INTEGRATION !== "1"
    || new URL(redisUrl).pathname !== "/15" || !redis || !subagentQueue) {
    throw new Error("Root budget queue pause requires the owned disposable Redis DB 15 service")
  }
}

const databaseUrl = disposableDatabaseUrl()
const redisUrl = disposableRedisUrl()
if (databaseUrl && redisUrl && process.env.CI === "true" && process.platform !== "linux") {
  throw new Error("Required Root budget process restart acceptance needs Linux SIGKILL support")
}
const describeWithServices = databaseUrl && redisUrl ? describe : describe.skip
const ownedProcesses: WorkerChild[] = []
let pool: Pool | undefined
let redis: Redis | undefined
let turnQueue: Queue<Record<string, unknown>> | undefined
let subagentQueue: Queue<Record<string, unknown>> | undefined
let subagentJobId: ((taskId: string, generation?: number) => string) | undefined
const queuePauseOwnership: PauseOwnership = { mayBePausedByTest: false }
let fixtureIds: FixtureIds | undefined
let closeSharedRedisConnections: (() => Promise<void>) | undefined
let originalDatabaseUrl: string | undefined
let originalRedisUrl: string | undefined

function startFixtureProcess(mode: "accept-message" | "worker-one" | "worker-two", ids: FixtureIds): WorkerChild {
  const child = spawn(process.execPath, ["--import", "tsx", fixturePath, mode, JSON.stringify(ids)], {
    cwd: workerCwd,
    env: { ...process.env, CI: "true", DATABASE_URL: databaseUrl!, REDIS_URL: redisUrl!,
      AGENT_RUNTIME_PG_TEST_URL: databaseUrl!, AGENT_TURN_REDIS_TEST_URL: redisUrl!,
      [ROOT_CHILD_STEP_BUDGET_ENABLED_ENV]: "true",
      ...(mode === "accept-message" ? { TSX_TSCONFIG_PATH: webTsconfigPath } : {}) },
    stdio: ["pipe", "pipe", "pipe"],
  }) as WorkerChild
  child.output = []
  child.errors = []
  let stdout = ""
  let stderr = ""
  child.stdout?.setEncoding("utf8")
  child.stderr?.setEncoding("utf8")
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk
    const lines = stdout.split("\n")
    stdout = lines.pop() ?? ""
    child.output.push(...lines.map(line => line.trim()).filter(Boolean))
  })
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk
    const lines = stderr.split("\n")
    stderr = lines.pop() ?? ""
    child.errors.push(...lines.map(line => line.trim()).filter(Boolean))
  })
  ownedProcesses.push(child)
  return child
}

async function waitForLine(child: WorkerChild, prefix: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const line = child.output.find(value => value.startsWith(prefix))
    if (line) return line
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Fixture exited before ${prefix}; ${fixtureFailureDiagnostic(child)}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`Timed out at ${prefix}; ${fixtureFailureDiagnostic(child)}`)
}

async function waitForQueueJob(queue: Queue<Record<string, unknown>>, jobId: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await queue.getJob(jobId)) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error("Timed out waiting for the durable child dispatch job")
}

function waitForExit(child: WorkerChild, stage: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); child.off("exit", onExit); child.off("error", onError) }
    const onExit = () => { cleanup(); resolve() }
    const onError = () => { cleanup(); reject(new Error(`${stage}: fixture process error`)) }
    const timer = setTimeout(() => { cleanup(); reject(new Error(`${stage}: fixture process did not exit`)) }, timeoutMs)
    child.once("exit", onExit)
    child.once("error", onError)
    if (child.exitCode !== null || child.signalCode !== null) onExit()
  })
}

async function stopOwnedProcess(child: WorkerChild): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  try { child.stdin?.write("shutdown\n") } catch { /* The process may already be exiting. */ }
  try { await waitForExit(child, "graceful cleanup", childTimeoutMs); return } catch { /* Fall through to the exact owned PID. */ }
  if (!child.pid || !child.kill("SIGKILL")) throw new Error("Owned fixture process rejected SIGKILL during cleanup")
  await waitForExit(child, "forced cleanup", childTimeoutMs)
  if (child.signalCode !== "SIGKILL") throw new Error("Owned fixture process did not report SIGKILL exit")
}

async function waitForPersistedWait(ids: FixtureIds, timeoutMs: number): Promise<WaitSnapshot> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const state = await pool!.query<{ waitId: string; waitStepId: string; waitStatus: string; suspendedAt: Date | null;
      targetTaskIds: unknown; turnStatus: string; leaseOwnerId: string | null; rootTaskId: string;
      stepStatus: string; childTaskId: string | null; childStatus: string | null }>(`SELECT wait."id" AS "waitId", wait."stepId" AS "waitStepId",
        wait."status" AS "waitStatus", wait."suspendedAt", wait."targetTaskIds", turn."status" AS "turnStatus",
        turn."leaseOwnerId", turn."rootTaskId", step."status" AS "stepStatus", child."id" AS "childTaskId",
        child."status" AS "childStatus"
      FROM "agent_root_budget_waits" AS wait
      JOIN "agent_turns" AS turn ON turn."id" = wait."turnId" AND turn."sessionId" = wait."sessionId" AND turn."userId" = wait."userId"
      JOIN "agent_steps" AS step ON step."id" = wait."stepId" AND step."sessionId" = wait."sessionId" AND step."turnId" = wait."turnId"
        AND step."taskId" = wait."rootTaskId"
      JOIN "sub_agent_tasks" AS child ON child."id" = wait."targetTaskIds"->>0 AND child."sessionId" = wait."sessionId"
        AND child."turnId" = wait."turnId" AND child."rootTaskId" = wait."rootTaskId" AND child."parentTaskId" = wait."rootTaskId"
      WHERE wait."turnId" = $1 AND wait."userId" = $2 AND wait."sessionId" = $3 AND wait."protocolVersion" = 1`,
    [ids.turnId, ids.userId, ids.sessionId])
    const row = state.rows[0]
    if (state.rows.length === 1 && row?.waitStatus === "waiting" && row.suspendedAt instanceof Date
      && row.turnStatus === "waiting_for_dependency" && row.leaseOwnerId === null
      && row.stepStatus === "waiting_for_dependency" && row.childTaskId && row.childStatus === "queued") {
      const targetIds = Array.isArray(row.targetTaskIds) ? row.targetTaskIds : []
      if (targetIds.length === 1 && targetIds[0] === row.childTaskId) {
        return { waitId: row.waitId, waitStepId: row.waitStepId, rootTaskId: row.rootTaskId, childTaskId: row.childTaskId }
      }
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error("Timed out waiting for the durable Root Wait, parked Step, and queued child")
}

async function removeFixtureQueueJobs(queue: Queue<Record<string, unknown>>, ids: FixtureIds): Promise<void> {
  if (!ids.turnId) return
  const jobs = await queue.getJobs(["waiting", "active", "delayed", "paused", "failed", "completed"], 0, 1_000)
  for (const job of jobs) {
    const isTurn = job.data.turnId === ids.turnId && job.data.sessionId === ids.sessionId
    const isChild = typeof ids.childTaskId === "string" && job.data.taskId === ids.childTaskId && job.data.sessionId === ids.sessionId
    if (!isTurn && !isChild || typeof job.id !== "string") continue
    await redis!.del(`${queue.toKey(job.id)}:lock`)
    await job.remove()
  }
}

async function cleanupTest(): Promise<void> {
  const cleanupFailures: unknown[] = []
  const attempt = async (operation: () => Promise<unknown>) => {
    try { await operation() }
    catch (error) { cleanupFailures.push(error) }
  }
  try {
    for (const child of [...ownedProcesses].reverse()) await attempt(() => stopOwnedProcess(child))
    if (turnQueue && redis && fixtureIds) await attempt(() => removeFixtureQueueJobs(turnQueue!, fixtureIds!))
    if (subagentQueue && redis && fixtureIds) await attempt(() => removeFixtureQueueJobs(subagentQueue!, fixtureIds!))
    if (pool && fixtureIds) await attempt(async () => {
      await pool!.query(`DELETE FROM "agent_outbox" WHERE "aggregateId" = $1`, [fixtureIds!.sessionId])
      await pool!.query(`DELETE FROM "User" WHERE "id" = $1`, [fixtureIds!.userId])
    })
  } finally {
    if (queuePauseOwnership.mayBePausedByTest && subagentQueue) {
      await attempt(() => resumeOwnedTestQueue(subagentQueue!, queuePauseOwnership))
    }
  }
  if (cleanupFailures.length === 1) throw cleanupFailures[0]
  if (cleanupFailures.length > 1) throw new AggregateError(cleanupFailures, "Root budget process restart cleanup had multiple failures")
}

describeWithServices("Root budget Wait process restart on disposable PostgreSQL and Redis", () => {
  beforeAll(async () => {
    originalDatabaseUrl = process.env.DATABASE_URL
    originalRedisUrl = process.env.REDIS_URL
    process.env.DATABASE_URL = databaseUrl!
    process.env.REDIS_URL = redisUrl!
    pool = new Pool({ connectionString: databaseUrl!, max: 8 })
    redis = new Redis(redisUrl!, { maxRetriesPerRequest: null, connectTimeout: 2_000,
      retryStrategy: attempt => attempt > 3 ? null : 100 })
    await redis.ping()
    const [{ SUBAGENT_QUEUE_NAME, subagentJobId: makeSubagentJobId }, { TURN_QUEUE_NAME }, redisModule] = await Promise.all([
      import("../../queue/subagent-queue.js"), import("./turn-queue.js"), import("../../redis.js"),
    ])
    subagentJobId = makeSubagentJobId
    closeSharedRedisConnections = redisModule.closeSharedRedisConnections
    turnQueue = new Queue(TURN_QUEUE_NAME, { connection: redis, skipVersionCheck: true })
    subagentQueue = new Queue(SUBAGENT_QUEUE_NAME, { connection: redis, skipVersionCheck: true })
    await Promise.all([turnQueue.waitUntilReady(), subagentQueue.waitUntilReady()])
    if (await subagentQueue.isPaused()) throw new Error("Disposable child queue was already paused before the test")
  }, 20_000)

  afterAll(async () => {
    try { await cleanupTest() }
    finally {
      await Promise.all([turnQueue?.close(), subagentQueue?.close()])
      await closeSharedRedisConnections?.()
      if (redis && redis.status !== "end") await redis.quit()
      await pool?.end()
      if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL
      else process.env.DATABASE_URL = originalDatabaseUrl
      if (originalRedisUrl === undefined) delete process.env.REDIS_URL
      else process.env.REDIS_URL = originalRedisUrl
    }
  })

  it("restarts at a durable Root Wait, runs the real child lifecycle, binds one candidate, and dispatches once", async () => {
    const suffix = randomUUID()
    fixtureIds = { suffix, userId: `root-budget-restart-user-${suffix}`, sessionId: `root-budget-restart-session-${suffix}` }
    const ids = fixtureIds
    let testFailure: unknown
    let hasTestFailure = false
    let workerTwoFailureSource: WorkerChild | undefined
    try {
      await pool!.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`,
        [ids.userId, `${ids.userId}@example.invalid`])
      await pool!.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
        VALUES ($1, $2, 'Recover a Root Wait after Worker restart', 'running', 'test', CURRENT_TIMESTAMP)`, [ids.sessionId, ids.userId])

      const acceptanceProcess = startFixtureProcess("accept-message", ids)
      const acceptanceLine = await waitForLine(acceptanceProcess, "COMMAND_ACCEPTED ", 20_000)
      await waitForExit(acceptanceProcess, "command acceptance", 10_000)
      expect(acceptanceProcess.exitCode).toBe(0)
      const acceptance = JSON.parse(acceptanceLine.slice("COMMAND_ACCEPTED ".length)) as {
        accepted: { turnId: string; disposition: string }; duplicate: { turnId: string; disposition: string }
      }
      expect(acceptance.accepted.disposition).toBe("started")
      expect(acceptance.duplicate).toMatchObject({ turnId: acceptance.accepted.turnId, disposition: "duplicate" })
      ids.turnId = acceptance.accepted.turnId

      // Configure only the accepted, still-queued disposable Turn before its first Worker claim.
      const boundedTurn = await pool!.query(`UPDATE "agent_turns" SET "budgetSnapshot" = $4::jsonb
        WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3 AND "status" = 'queued'
          AND "leaseOwnerId" IS NULL AND "rootTaskId" IS NULL RETURNING "id"`,
      [ids.turnId, ids.sessionId, ids.userId, JSON.stringify({ limits: { maxSteps: 4 } })])
      expect(boundedTurn.rowCount).toBe(1)

      const turns = await pool!.query<{ id: string; rootTaskId: string | null }>(`SELECT "id", "rootTaskId" FROM "agent_turns"
        WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3`, [ids.turnId, ids.sessionId, ids.userId])
      expect(turns.rows).toHaveLength(1)

      assertDisposableSubagentQueueScope()
      await pauseExclusiveTestQueue(subagentQueue!, queuePauseOwnership)
      expect(await subagentQueue!.isPaused()).toBe(true)
      const workerOne = startFixtureProcess("worker-one", ids)
      await waitForLine(workerOne, "WORKER_READY one", 20_000)
      await waitForLine(workerOne, "ROOT_WAIT_PERSISTED", workerOneWaitTimeoutMs)
      const wait = await waitForPersistedWait(ids, 10_000)
      ids.waitId = wait.waitId
      ids.rootTaskId = wait.rootTaskId
      ids.childTaskId = wait.childTaskId
      const candidateId = rootBudgetWaitCandidateStepId(wait.waitId)
      if (!candidateId) throw new Error("Root Wait did not produce its deterministic candidate ID")

      const plannedChildren = await pool!.query<{ id: string; role: string; taskType: string; status: string; attemptCount: number }>(`SELECT "id", "role", "taskType", "status", "attemptCount"
        FROM "sub_agent_tasks" WHERE "sessionId" = $1 AND "turnId" = $2 AND "rootTaskId" = $3 AND "parentTaskId" = $3`,
      [ids.sessionId, ids.turnId, wait.rootTaskId])
      expect(plannedChildren.rows).toEqual([{ id: wait.childTaskId, role: "scout", taskType: "job_discovery", status: "queued", attemptCount: 0 }])
      await waitForQueueJob(subagentQueue!, subagentJobId!(wait.childTaskId), 15_000)
      const planDispatch = await subagentQueue!.getJob(subagentJobId!(wait.childTaskId))
      expect(planDispatch).toBeDefined()
      expect(await planDispatch!.getState()).toMatch(/^(waiting|paused)$/)
      const candidateBeforeRestart = await pool!.query(`SELECT 1 FROM "agent_steps" WHERE "id" = $1`, [candidateId])
      expect(candidateBeforeRestart.rowCount).toBe(0)
      expect(await pool!.query(`SELECT 1 FROM "agent_root_budget_wait_bindings" WHERE "waitId" = $1`, [wait.waitId])).toMatchObject({ rowCount: 0 })
      expect(workerOne.output.filter(line => line.startsWith("ROOT_PLAN_MODEL_REQUEST "))).toEqual([
        "ROOT_PLAN_MODEL_REQUEST 1",
      ])

      if (!workerOne.pid) throw new Error("Worker one did not expose its owned child PID")
      const workerOnePid = workerOne.pid
      const workerOneExit = waitForExit(workerOne, "Worker one SIGKILL restart boundary", childTimeoutMs)
      const killed = workerOne.kill("SIGKILL")
      expect(killed).toBe(true)
      await workerOneExit
      expect({ pid: workerOne.pid, signalCode: workerOne.signalCode }).toEqual({ pid: workerOnePid, signalCode: "SIGKILL" })
      const parked = await pool!.query<{ status: string; leaseOwnerId: string | null }>(`SELECT "status", "leaseOwnerId" FROM "agent_turns"
        WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3`, [ids.turnId, ids.sessionId, ids.userId])
      expect(parked.rows).toEqual([{ status: "waiting_for_dependency", leaseOwnerId: null }])
      expect(await pool!.query(`SELECT 1 FROM "agent_steps" WHERE "id" = $1`, [candidateId])).toMatchObject({ rowCount: 0 })

      await resumeOwnedTestQueue(subagentQueue!, queuePauseOwnership)
      expect(await subagentQueue!.isPaused()).toBe(false)
      const workerTwo = startFixtureProcess("worker-two", ids)
      workerTwoFailureSource = workerTwo
      await waitForLine(workerTwo, "WORKER_READY two", 25_000)
      await waitForLine(workerTwo, "CHILD_MODEL_REQUEST 1", workerTwoCompletionTimeoutMs)
      await waitForLine(workerTwo, "ROOT_WAIT_CONTEXT_VERIFIED", workerTwoContextTimeoutMs)
      await waitForLine(workerTwo, "ROOT_TURN_COMPLETED", workerTwoTerminalTimeoutMs)

      expect(workerTwo.output.filter(line => line.startsWith("CHILD_MODEL_REQUEST "))).toEqual([
        "CHILD_MODEL_REQUEST 1", "CHILD_MODEL_REQUEST 2",
      ])
      expect(workerTwo.output.filter(line => line.startsWith("ROOT_EVALUATION_MODEL_REQUEST "))).toEqual(["ROOT_EVALUATION_MODEL_REQUEST 1"])
      const final = await pool!.query<{ turnStatus: string; rootStatus: string; childStatus: string; childAttemptCount: number;
        waitStatus: string; consumedAt: Date | null; waitStepStatus: string; candidateStatus: string | null }>(`SELECT turn."status" AS "turnStatus",
          root."status" AS "rootStatus", child."status" AS "childStatus", child."attemptCount" AS "childAttemptCount",
          wait."status" AS "waitStatus", wait."consumedAt", waitStep."status" AS "waitStepStatus", candidate."status" AS "candidateStatus"
        FROM "agent_turns" AS turn
        JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."turnId" = turn."id" AND root."sessionId" = turn."sessionId"
        JOIN "sub_agent_tasks" AS child ON child."id" = $4 AND child."rootTaskId" = root."id" AND child."turnId" = turn."id" AND child."sessionId" = turn."sessionId"
        JOIN "agent_root_budget_waits" AS wait ON wait."id" = $5 AND wait."turnId" = turn."id" AND wait."rootTaskId" = root."id"
        JOIN "agent_steps" AS waitStep ON waitStep."id" = wait."stepId" AND waitStep."turnId" = turn."id"
        LEFT JOIN "agent_steps" AS candidate ON candidate."id" = $6 AND candidate."turnId" = turn."id"
        WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3`,
      [ids.turnId, ids.sessionId, ids.userId, wait.childTaskId, wait.waitId, candidateId])
      expect(final.rows).toHaveLength(1)
      expect(final.rows[0]).toMatchObject({ turnStatus: "completed", rootStatus: "completed", childStatus: "completed",
        childAttemptCount: 1, waitStatus: "ready", waitStepStatus: "completed", candidateStatus: "completed" })
      expect(final.rows[0]?.consumedAt).toBeInstanceOf(Date)

      const binding = await pool!.query<{ waitId: string; stepId: string; inputThroughSequence: string; outcomeDigest: string; contextDigest: string }>(`SELECT "waitId", "stepId",
        "inputThroughSequence", "outcomeDigest", "contextDigest" FROM "agent_root_budget_wait_bindings"
        WHERE "userId" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $4 AND "waitId" = $5`,
      [ids.userId, ids.sessionId, ids.turnId, wait.rootTaskId, wait.waitId])
      expect(binding.rows).toHaveLength(1)
      expect(binding.rows[0]).toMatchObject({ waitId: wait.waitId, stepId: candidateId })
      expect(binding.rows[0]?.outcomeDigest).toMatch(/^sha256:[a-f0-9]{64}$/)
      expect(binding.rows[0]?.contextDigest).toMatch(/^sha256:[a-f0-9]{64}$/)
      const candidateEvents = await pool!.query<{ type: string; count: number }>(`SELECT "type", COUNT(*)::int AS "count" FROM "agent_events"
        WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "correlationId" = $4
          AND "type" IN ('step.started', 'model.started', 'model.completed', 'model.usage', 'step.completed') GROUP BY "type"`,
      [ids.sessionId, ids.turnId, wait.rootTaskId, candidateId])
      expect(Object.fromEntries(candidateEvents.rows.map(row => [row.type, row.count]))).toEqual({
        "step.started": 1, "model.started": 1, "model.completed": 1, "model.usage": 1, "step.completed": 1,
      })
      const waitResumed = await pool!.query<{ count: number }>(`SELECT COUNT(*)::int AS "count" FROM "agent_events"
        WHERE "sessionId" = $1 AND "turnId" = $2 AND "type" = 'turn.resumed' AND "idempotencyKey" = $3`,
      [ids.sessionId, ids.turnId, `root-budget-wait:${wait.waitId}:resumed`])
      expect(waitResumed.rows[0]?.count).toBe(1)
      const dispatch = await pool!.query<{ count: number; ownerId: string | null }>(`SELECT COUNT(*)::int AS "count", MAX("payload"->>'ownerId') AS "ownerId"
        FROM "agent_outbox" WHERE "aggregateId" = $1 AND "topic" = 'agent.turn.dispatch' AND "idempotencyKey" = $2`,
      [ids.sessionId, `turn-dispatch:${ids.turnId}`])
      expect(dispatch.rows).toEqual([{ count: 1, ownerId: `root-budget-wait:${wait.waitId}` }])
      const childDispatch = await pool!.query<{ count: number }>(`SELECT COUNT(*)::int AS "count" FROM "agent_outbox"
        WHERE "aggregateId" = $1 AND "topic" = 'agent.subagent.dispatch' AND "idempotencyKey" = $2`,
      [ids.sessionId, `subagent-dispatch:${wait.childTaskId}`])
      expect(childDispatch.rows[0]?.count).toBe(1)

      workerTwo.stdin?.write("shutdown\n")
      await waitForExit(workerTwo, "Worker two graceful shutdown", 20_000)
      expect(workerTwo.exitCode).toBe(0)
    } catch (error) {
      if (workerTwoFailureSource && workerTwoFailureSource.exitCode !== null
        && safeFixtureErrorCategory(workerTwoFailureSource.errors) === "turn_terminal"
        && !workerTwoFailureSource.output.includes("ROOT_WAIT_CONTEXT_VERIFIED")) {
        testFailure = new Error(`${fixtureFailureDiagnostic(workerTwoFailureSource)}; ${await safeWorkerTwoTerminalSnapshot(ids)}`)
      } else testFailure = error
      hasTestFailure = true
    }
    try { await cleanupTest() }
    catch (cleanupError) {
      if (hasTestFailure) testFailure = includeCleanupFailure(testFailure, cleanupError)
      else { testFailure = cleanupError; hasTestFailure = true }
    }
    if (hasTestFailure) throw testFailure
  }, processRestartIntegrationTimeoutMs)
})
