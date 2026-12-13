import { randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import { readFile } from "node:fs/promises"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { fileURLToPath } from "node:url"
import { Pool } from "pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { recoverTurnQueue } from "./recovery-scanner.js"
import { claimTurnLease, releaseTurnLease } from "./lease.js"
import { recoverProviderResultUnknown } from "./turn-provider-result-unknown-recovery.js"
import { proveInteractiveDiscoveryListActivity, readInteractiveDiscoveryStepCausalEvents,
  readInteractiveDiscoveryStepItems } from "./interactive-discovery-completed-tool-batch-causal-proof.js"
import type { TurnJobPayload, TurnLease } from "./lease.js"

function disposableUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!value) {
    if (process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true") throw new Error("Disposable PostgreSQL is required")
    return null
  }
  const url = new URL(value)
  if (process.env.CI !== "true" || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true"
    || url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== "5432"
    || url.username !== "postgres" || url.password !== "postgres" || url.pathname !== "/applymate_agent_brain_ci"
    || url.search !== "" || url.hash !== "") throw new Error("A dedicated disposable PostgreSQL fixture is required")
  return value
}

const databaseUrl = disposableUrl()
const describeWithPostgres = databaseUrl ? describe : describe.skip
const webRequire = createRequire(new URL("../../../../web/package.json", import.meta.url))
const fixturePath = fileURLToPath(new URL("./turn-provider-result-unknown-process.fixture.mjs", import.meta.url))
const workerCwd = fileURLToPath(new URL("../../../", import.meta.url))
const safeRecoveryStages = ["BEGIN", "CHRONOLOGY", "SESSION_LOCK", "TURN_LOCK", "ROOT_LOCK", "STEP_CANDIDATES", "STEP_READ", "AGENDA_READ",
  "MODEL_EVIDENCE", "CONTEXT_BINDING_READ", "EVENT_WRITE", "STEP_WRITE", "TURN_WRITE", "ROOT_WRITE", "INPUT_WRITE", "OUTBOX_READ", "ITEM_READ", "WAIT_READ", "EVENT_READ", "OTHER"]
const safeAckPhases = new Set([...safeRecoveryStages.map(phase => `ACK_PHASE_RECOVERY_${phase}`),
  ...safeRecoveryStages.map(phase => `ACK_PHASE_RECOVERY_QUERY_FAILED_${phase}`),
  "ACK_PHASE_RECOVERY_TRANSACTION_BOUND", "ACK_PHASE_RECOVERY_STEP_CANDIDATES_QUERY", "ACK_PHASE_RECOVERY_STEP_CANDIDATE_ROWS_0",
  "ACK_PHASE_RECOVERY_STEP_CANDIDATE_ROWS_1", "ACK_PHASE_RECOVERY_STEP_CANDIDATE_ROWS_MULTIPLE", "ACK_PHASE_RECOVERY_MODEL_EVIDENCE_READ",
  "ACK_PHASE_RECOVERY_MODEL_EVIDENCE_ROWS_0", "ACK_PHASE_RECOVERY_MODEL_EVIDENCE_ROWS_1", "ACK_PHASE_RECOVERY_MODEL_EVIDENCE_ROWS_MULTIPLE",
  "ACK_PHASE_RECOVERY_CONTEXT_BINDING_ROWS_0", "ACK_PHASE_RECOVERY_CONTEXT_BINDING_ROWS_1", "ACK_PHASE_RECOVERY_CONTEXT_BINDING_ROWS_MULTIPLE",
  "ACK_PHASE_RECOVERY_TERMINAL_ROOT_WRITTEN", "ACK_PHASE_RECOVERY_COMMITTED_WITHOUT_TERMINAL", "ACK_PHASE_RECOVERY_COMMIT_ACK_DROPPED",
  "ACK_PHASE_RECOVERY_ROLLBACK_RETURNED", "ACK_PHASE_RUNTIME_READY", "ACK_PHASE_EXECUTE_ENTERED", "ACK_PHASE_EXECUTE_RETURNED",
  "ACK_PHASE_JOB_RETURNED", "ACK_PHASE_FIXTURE_CAUGHT", "ACK_PHASE_REDIS_CLOSE", "ACK_PHASE_REDIS_CLOSED", "ACK_PHASE_POOL_END", "ACK_PHASE_POOL_ENDED"])
const safeAckFailures = new Set(["ACK_PHASE_FAILURE_TERMINAL_COMMITTED", "ACK_PHASE_FAILURE_TERMINAL_UNCERTAIN", "ACK_PHASE_FAILURE_IDENTITY",
  "ACK_PHASE_FAILURE_CONTEXT", "ACK_PHASE_FAILURE_EVIDENCE", "ACK_PHASE_FAILURE_DUPLICATE", "ACK_PHASE_FAILURE_EVENT_CONFLICT",
  "ACK_PHASE_FAILURE_STEP_CONFLICT", "ACK_PHASE_FAILURE_TURN_CONFLICT", "ACK_PHASE_FAILURE_ROOT_CONFLICT",
  "ACK_PHASE_FAILURE_COMMIT_ROLLED_BACK", "ACK_PHASE_FAILURE_COMMIT_UNCONFIRMED", "ACK_PHASE_FAILURE_ROLLBACK_UNCONFIRMED",
  "ACK_PHASE_FAILURE_DATABASE", "ACK_PHASE_FAILURE_PERSISTENCE_CONFLICT", "ACK_PHASE_FAILURE_OWNER_CONFLICT", "ACK_PHASE_FAILURE_SESSION_PAUSED",
  "ACK_PHASE_FAILURE_ENGINE_CONFLICT", "ACK_PHASE_FAILURE_AFTER_NONE",
  "ACK_PHASE_FAILURE_OTHER"])
const safeCompletedRecoveryPhases = new Set(["model_factory_called", "model_factory_not_called", "stream_entered", "restored_result_missing", "restored_result_verified"])
const safeCompletedRecoveryStages = new Set(["state_loader_entered", "state_loader_returned", "turn_input_ineligible", "candidate_eligible", "candidate_ineligible",
  "owner_fence_rejected", "root_fence_rejected", "step_fence_rejected", "causal_evidence_unavailable", "tool_batch_proof_rejected",
  "tool_batch_step_fence_rejected", "tool_batch_agenda_rejected", "tool_batch_step_start_rejected", "tool_batch_model_receipts_rejected",
  "tool_batch_model_usage_rejected", "tool_batch_output_lifecycle_rejected", "tool_batch_call_inventory_rejected", "tool_batch_call_item_rejected",
  "tool_batch_loaded_item_projection_rejected", "tool_batch_reasoning_commentary_lifecycle_rejected",
  "tool_batch_activity_operation_rejected", "tool_batch_activity_payload_rejected", "tool_batch_activity_item_rejected",
  "tool_batch_activity_event_rejected", "tool_batch_activity_call_link_rejected",
  "tool_batch_loaded_proof_over_limit", "tool_batch_loaded_proof_id_invalid", "tool_batch_loaded_proof_id_duplicate",
  "tool_batch_loaded_proof_step_mismatch", "tool_batch_loaded_proof_task_mismatch", "tool_batch_loaded_proof_type_unsupported",
  "tool_batch_loaded_row_missing", "tool_batch_loaded_row_duplicate", "tool_batch_loaded_row_step_mismatch",
  "tool_batch_loaded_row_task_mismatch", "tool_batch_loaded_row_type_mismatch", "tool_batch_loaded_row_status_mismatch",
  "tool_batch_loaded_row_phase_mismatch", "tool_batch_loaded_row_revision_mismatch", "tool_batch_loaded_item_count_mismatch",
  "tool_batch_result_item_rejected", "tool_batch_item_lifecycle_rejected", "tool_batch_item_lifecycle_inventory_rejected",
  "tool_batch_call_item_completion_inventory_rejected", "tool_batch_tool_start_missing_rejected", "tool_batch_tool_start_ambiguous_rejected",
  "tool_batch_tool_completion_inventory_rejected",
  "tool_batch_result_item_start_inventory_rejected", "tool_batch_result_item_completion_inventory_rejected",
  "tool_batch_item_lifecycle_call_rejected", "tool_batch_item_lifecycle_tool_start_rejected", "tool_batch_item_lifecycle_tool_completion_rejected",
  "tool_batch_item_lifecycle_result_rejected", "tool_batch_item_lifecycle_causation_rejected", "tool_batch_lifecycle_mirror_rejected", "tool_batch_causal_chain_rejected", "tool_batch_close_evidence_rejected",
  "session_lock_started", "turn_lock_started", "admission_check_started", "root_fence_read_started", "step_fence_read_started",
  "causal_items_query_started", "causal_events_query_started", "causal_proof_evaluation_started", "context_binding_read_started",
  ...["database_undefined_column", "database_undefined_relation", "database_undefined_function", "database_type_mismatch", "database_syntax",
    "database_constraint", "database_authorization", "database_transaction", "database_connection", "database_resource",
    "database_cancelled", "database_other", "database_client", "driver_closed", "driver_connection", "driver_timeout", "driver_aborted", "other"]
    .map(category => `causal_items_query_failed_${category}`),
  "step_update_started", "step_event_append_started",
  "context_binding_mismatch", "step_write_conflict", "step_event_conflict", "tool_batch_recovered", "pre_model_resume_rejected", "state_load_failed", "state_loaded"])
const safeCompletedRecoveryFailures = new Set(["database_undefined_column", "database_undefined_relation", "database_type_mismatch", "database_syntax",
  "database_constraint", "database_authorization", "database_transaction", "database_schema", "database_other", "persistence_conflict", "step_conflict", "step_event_conflict", "provider_result_unknown", "commit_unconfirmed",
  "pre_model_resume_rejected", "turn_not_owned", "turn_input_invalid", "error"])
const safeCompletedBatchFailureStages = new Set(["user_row_write", "session_row_write", "start_command", "start_readback", "initial_dispatch",
  "first_worker_durable_batch", "cut_readback", "cut_assertions", "commentary_readback", "commentary_assertions", "binding_readback",
  "binding_assertions", "worker_one_kill", "lease_expiry", "recovery_dispatch", "recovery_worker_start", "restored_context",
  "restored_step_readback", "completion_event_readback", "step_close_readback", "queue_empty", "recovery_worker_stop"])
const safeCompletedBatchFailureNames = new Set(["AssertionError", "Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError",
  "AggregateError", "TimeoutError", "PrismaClientKnownRequestError", "PrismaClientInitializationError", "DatabaseError", "PostgresError", "other"])
const safeCompletedBatchSqlStateCategories = new Set(["none", "undefined_column", "undefined_table", "undefined_function", "syntax_or_access",
  "constraint_violation", "data_exception", "transaction_rollback", "connection_exception", "resource_limit", "cancelled", "other_sqlstate",
  "database_client", "non_sqlstate_code"])
const safeCausalSqlStateClasses = new Set(["not_observed", "unavailable", ...["00", "01", "02", "03", "08", "09", "0A", "0B", "0F", "0L", "0P", "0Z", "10", "11", "12",
  "13", "14", "15", "16", "17", "18", "19", "1B", "20", "21", "22", "23", "24", "25", "26", "27", "28", "2B", "2D", "2F", "34",
  "38", "39", "3B", "3D", "3F", "40", "42", "44", "53", "54", "55", "57", "58", "72", "F0", "F1", "F2", "F3", "F4", "FH", "HV", "P0", "XX"]
  .map(value => `class_${value}`)])
const safeCausalSqlStateSources = new Set(["direct", "cause", "original_error", "parent", "nested", "none"])
function safeCompletedBatchSqlStateCategory(value: unknown, errorName: string): string {
  if (typeof value !== "string" || value.length === 0) return "none"
  if (/^P\d{4}$/.test(value) && (errorName === "PrismaClientKnownRequestError" || errorName === "PrismaClientInitializationError")) return "database_client"
  if (!/^[0-9A-Z]{5}$/.test(value)) return "non_sqlstate_code"
  if (value === "42703") return "undefined_column"
  if (value === "42P01") return "undefined_table"
  if (value === "42883") return "undefined_function"
  if (value === "42601") return "syntax_or_access"
  if (value.startsWith("23")) return "constraint_violation"
  if (value.startsWith("22")) return "data_exception"
  if (value.startsWith("40")) return "transaction_rollback"
  if (value.startsWith("08")) return "connection_exception"
  if (value.startsWith("53")) return "resource_limit"
  if (value.startsWith("57")) return "cancelled"
  return "other_sqlstate"
}
function safeCompletedBatchErrorName(value: unknown): string {
  const name = value && typeof value === "object" && "name" in value ? (value as { name?: unknown }).name : undefined
  return typeof name === "string" && safeCompletedBatchFailureNames.has(name) ? name : "other"
}
function safeCompletedCausalSqlState(child: Child) {
  const markers = child.lines.filter(line => line.startsWith("COMPLETED_TOOL_RECOVERY_CAUSAL_SQLSTATE "))
  if (markers.length > 1) return { sqlStateClass: "other", source: "other" }
  const marker = markers[0]
  const match = marker && /^COMPLETED_TOOL_RECOVERY_CAUSAL_SQLSTATE ([A-Za-z0-9_]+) ([A-Za-z0-9_]+)$/.exec(marker)
  return {
    sqlStateClass: match && safeCausalSqlStateClasses.has(match[1]!) ? match[1]! : marker ? "other" : "not_observed",
    source: match && safeCausalSqlStateSources.has(match[2]!) ? match[2]! : marker ? "other" : "none",
  }
}
function safeCompletedBatchChildDiagnostic(label: "initial" | "recovery", child: Child | undefined) {
  if (!child) return { label, present: false }
  const stderrText = child.errors.slice(0, 32).join("\n")
  const sqlStateMatch = /(?:sqlstate|code)\s*[\[=: ]\s*([0-9A-Z]{5})/i.exec(stderrText)
  const errorLine = child.errors.find(line => /^[A-Za-z][A-Za-z0-9]*:/.test(line))
  const errorName = errorLine ? safeCompletedBatchErrorName({ name: errorLine.slice(0, errorLine.indexOf(":")) }) : "none"
  const recoveryFailures = child.lines.flatMap(line => {
    const match = /^COMPLETED_TOOL_RECOVERY_FAILURE ([a-z_]+)$/.exec(line)
    return match && safeCompletedRecoveryFailures.has(match[1]!) ? [match[1]!] : []
  }).slice(0, 4)
  const ackFailures = child.lines.filter(line => safeAckFailures.has(line)).slice(0, 4)
  return {
    label, present: true,
    exit: child.exitCode === null ? "running" : child.exitCode === 0 ? "zero" : "nonzero",
    signal: child.signalCode === null ? "none" : child.signalCode === "SIGKILL" ? "sigkill" : "other",
    stderrLineCount: Math.min(child.errors.length, 32), errorName,
    sqlStateCategory: sqlStateMatch ? safeCompletedBatchSqlStateCategory(sqlStateMatch[1], errorName) : "none",
    causalSqlState: safeCompletedCausalSqlState(child),
    recoveryFailures, ackFailures,
    recoveryPhases: observedCompletedRecoveryPhases(child).slice(0, 8),
    recoveryStages: observedCompletedRecoveryStages(child).slice(0, 12),
  }
}
function completedBatchFailureDiagnostic(stage: string, error: unknown, initial: Child | undefined, recovery: Child | undefined) {
  const source = error && typeof error === "object" ? error as { code?: unknown; cause?: unknown } : undefined
  const cause = source?.cause && typeof source.cause === "object" ? source.cause as { code?: unknown } : undefined
  const errorName = safeCompletedBatchErrorName(error)
  const causeErrorName = safeCompletedBatchErrorName(source?.cause)
  const sqlStateCategory = safeCompletedBatchSqlStateCategory(source?.code, errorName)
  const causeSqlStateCategory = safeCompletedBatchSqlStateCategory(cause?.code, causeErrorName)
  const isDatabaseCategory = (category: string) => category !== "none" && category !== "non_sqlstate_code"
  const failureKind = errorName === "AssertionError" ? "assertion"
    : isDatabaseCategory(sqlStateCategory) || isDatabaseCategory(causeSqlStateCategory) ? "database" : errorName === "TimeoutError" ? "timeout" : "runtime"
  return {
    stage: safeCompletedBatchFailureStages.has(stage) ? stage : "other",
    errorName, failureKind, sqlStateCategory, causeSqlStateCategory,
    children: [safeCompletedBatchChildDiagnostic("initial", initial), safeCompletedBatchChildDiagnostic("recovery", recovery)],
  }
}
function safeCompletedToolStartCounts(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { status: "unavailable" as const }
  const row = value as Record<string, unknown>
  const count = (entry: unknown): number | null => {
    const parsed = typeof entry === "number" ? entry : typeof entry === "string" && /^\d{1,4}$/.test(entry) ? Number(entry) : NaN
    return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 1024 ? parsed : null
  }
  const expectedCallItems = count(row.expectedCallItems), stepStarts = count(row.stepStarts)
  const correlationStarts = count(row.correlationStarts), itemStarts = count(row.itemStarts)
  const keyStarts = count(row.keyStarts), distinctEvents = count(row.distinctEvents)
  const distinctItems = count(row.distinctItems), distinctCorrelations = count(row.distinctCorrelations)
  if (expectedCallItems === null || stepStarts === null || correlationStarts === null || itemStarts === null || keyStarts === null
    || distinctEvents === null || distinctItems === null || distinctCorrelations === null)
    return { status: "invalid" as const }
  return { status: "available" as const, expectedCallItems, stepStarts, correlationStarts, itemStarts, keyStarts,
    distinctEvents, distinctItems, distinctCorrelations }
}
function completedToolStartCandidates<T extends { type: string; itemId: string | null; correlationId: string | null }>(
  events: readonly T[], expectedCallItemIds: ReadonlySet<string>, callId: string,
): readonly T[] {
  return events.filter(event => event.type === "tool_call.started"
    && (event.correlationId === callId || expectedCallItemIds.has(event.itemId ?? "")))
}
async function readCompletedToolStartCounts(pool: Pool, scope: { userId: string; sessionId: string; turnId: string; rootTaskId: string; stepId: string }) {
  try {
    const result = await pool.query(`WITH expected_call AS (
        SELECT item."id" FROM "agent_items" AS item
        JOIN "agent_sessions" AS item_session ON item_session."id"=item."sessionId" AND item_session."userId"=$6
        JOIN "agent_turns" AS item_turn ON item_turn."id"=item."turnId" AND item_turn."sessionId"=item."sessionId"
          AND item_turn."userId"=$6 AND item_turn."rootTaskId"=$3
        JOIN "agent_steps" AS expected_step ON expected_step."id"=item."stepId" AND expected_step."sessionId"=item."sessionId"
          AND expected_step."turnId"=item."turnId" AND expected_step."taskId"=$3 AND expected_step."attempt"=1
        WHERE item."sessionId"=$1 AND item."turnId"=$2 AND item."taskId"=$3 AND item."stepId"=$4
          AND item."type"='tool_call' AND item."content"->>'toolCallId'=$5
      ), candidate_start AS (
        SELECT event."id", event."itemId", event."correlationId", event."idempotencyKey", item."stepId" AS "eventItemStepId"
        FROM "agent_events" AS event LEFT JOIN "agent_items" AS item ON item."id"=event."itemId"
          AND item."sessionId"=event."sessionId" AND item."turnId"=event."turnId" AND item."taskId"=$3
        JOIN "agent_sessions" AS event_session ON event_session."id"=event."sessionId" AND event_session."userId"=$6
        JOIN "agent_turns" AS event_turn ON event_turn."id"=event."turnId" AND event_turn."sessionId"=event."sessionId"
          AND event_turn."userId"=$6 AND event_turn."rootTaskId"=$3
        WHERE event."sessionId"=$1 AND event."turnId"=$2 AND (event."taskId" IS NULL OR event."taskId"=$3)
          AND event."type"='tool_call.started'
          AND (event."correlationId"=$5 OR event."itemId" IN (SELECT "id" FROM expected_call))
      )
      SELECT (SELECT COUNT(*)::int FROM expected_call) AS "expectedCallItems",
        COUNT(*) FILTER (WHERE "eventItemStepId"=$4)::int AS "stepStarts",
        COUNT(*) FILTER (WHERE "correlationId"=$5)::int AS "correlationStarts",
        COUNT(*) FILTER (WHERE "itemId" IN (SELECT "id" FROM expected_call))::int AS "itemStarts",
        COUNT(*) FILTER (WHERE "idempotencyKey"=('turn:' || $2 || ':event:tool-started:' || $5))::int AS "keyStarts",
        COUNT(DISTINCT "id")::int AS "distinctEvents", COUNT(DISTINCT "itemId")::int AS "distinctItems",
        COUNT(DISTINCT "correlationId")::int AS "distinctCorrelations" FROM candidate_start`,
    [scope.sessionId, scope.turnId, scope.rootTaskId, scope.stepId, "completed-discovery-list", scope.userId])
    return safeCompletedToolStartCounts(result.rows[0])
  } catch { return { status: "unavailable" as const } }
}
type Prisma = { $disconnect(): Promise<void> }
type Start = { start(input: { sessionId: string; userId: string; clientMessageId: string; source: "user"; objective: string;
  content: readonly { type: "text"; text: string }[]; verificationRequirements: { schemaVersion: "agent-harness.v2.objective-requirements.v1";
    requirements: readonly { id: string; check: { kind: "candidate_count_gte"; minimum: number } }[] } }): Promise<{ turnId: string; inputId: string; disposition: string }> }
type DiscoveryStart = { start(input: { sessionId: string; userId: string; clientMessageId: string; source: "user";
  content: readonly { type: "text"; text: string }[]; intent: { kind: "interactive_discovery_shortlist"; version: 1 } }): Promise<{ turnId: string; disposition: string }> }
type Interrupt = { interrupt(input: { sessionId: string; userId: string; clientMessageId: string; source: "user";
  expectedTurnId: string; expectedRevision: number }): Promise<{ disposition: string }> }

async function createStartCommand() {
  const loaded: unknown = webRequire("@prisma/client")
  const constructor = loaded && typeof loaded === "object" ? (loaded as { PrismaClient?: unknown }).PrismaClient : undefined
  if (typeof constructor !== "function") throw new Error("Disposable Prisma client is unavailable")
  const prisma = new (constructor as new (options: { datasourceUrl: string }) => Prisma)({ datasourceUrl: databaseUrl! })
  try {
    const moduleName = "@/lib/agent/control-plane/commands/objective-start"
    const interruptModuleName = "@/lib/agent/control-plane/commands/agent-command-service"
    const [loadedModule, interruptModule]: unknown[] = await Promise.all([import(moduleName), import(interruptModuleName)])
    const service = (loadedModule as { ObjectiveStartCommandService?: unknown }).ObjectiveStartCommandService
    const interruptService = (interruptModule as { AgentCommandService?: unknown }).AgentCommandService
    if (typeof service !== "function" || typeof interruptService !== "function") throw new Error("Disposable Objective commands are unavailable")
    const agentCommands = new (interruptService as new (db: unknown) => DiscoveryStart & Interrupt)(prisma)
    return { prisma, start: new (service as new (db: unknown) => Start)(prisma),
      discoveryStart: agentCommands, interrupt: agentCommands }
  } catch (error) { await prisma.$disconnect(); throw error }
}

type Child = ChildProcessWithoutNullStreams & { lines: string[]; errors: string[] }
function startProcess(mode: string, input: unknown): Child {
  const needsDisposableServices = mode !== "stdin-reader-probe"
  const args = needsDisposableServices ? ["--import", "tsx", fixturePath, mode, JSON.stringify(input)] : [fixturePath, mode, JSON.stringify(input)]
  const child = spawn(process.execPath, args, {
    cwd: workerCwd,
    env: {
      PATH: process.env.PATH,
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      CI: "true",
      NODE_ENV: "test",
      ...(needsDisposableServices ? {
        AGENT_RUNTIME_PG_TEST_URL: databaseUrl!,
        AGENT_RUNTIME_PG_TEST_DISPOSABLE: "true",
        AGENT_RUNTIME_PG_TEST_REQUIRED: "true",
        DATABASE_URL: databaseUrl!,
      } : {}),
    },
    stdio: ["pipe", "pipe", "pipe"],
  }) as Child
  child.lines = []
  child.errors = []
  let buffer = ""
  let stderrBuffer = ""
  let stderrBytes = 0
  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk
    const parts = buffer.split("\n")
    buffer = parts.pop() ?? ""
    child.lines.push(...parts.map(line => line.trim()).filter(Boolean))
  })
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", (chunk: string) => {
    if (stderrBytes >= 16_384) return
    const boundedChunk = chunk.slice(0, 16_384 - stderrBytes)
    stderrBytes += boundedChunk.length
    stderrBuffer += boundedChunk
    const parts = stderrBuffer.split("\n")
    stderrBuffer = parts.pop() ?? ""
    if (child.errors.length < 32) child.errors.push(...parts.slice(0, 32 - child.errors.length).map(line => line.slice(0, 512)))
  })
  child.stderr.on("end", () => {
    if (stderrBuffer && child.errors.length < 32) child.errors.push(stderrBuffer.slice(0, 512))
  })
  return child
}

function observedAckPhases(child: Child): string[] {
  return [...new Set(child.lines.map(value => value.split(/[\s{]/, 1)[0]).filter(value => safeAckPhases.has(value)))]
}

function observedCompletedRecoveryPhases(child: Child): string[] {
  return [...new Set(child.lines.flatMap(value => {
    const match = /^COMPLETED_TOOL_RECOVERY_PHASE ([a-z_]+)$/.exec(value)
    return match && safeCompletedRecoveryPhases.has(match[1]!) ? [match[1]!] : []
  }))]
}

function observedCompletedRecoveryStages(child: Child): string[] {
  return [...new Set(child.lines.flatMap(value => {
    const match = /^COMPLETED_TOOL_RECOVERY_STAGE ([a-z_]+)$/.exec(value)
    return match && safeCompletedRecoveryStages.has(match[1]!) ? [match[1]!] : []
  }))]
}

async function waitForLine(child: Child, prefix: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const line = child.lines.find(value => value.startsWith(prefix))
    if (line) return line
    const failure = child.lines.find(value => safeAckFailures.has(value))
    if (failure) throw new Error(`Worker reached ${failure} before ${prefix}; phases: ${observedAckPhases(child).join(",") || "none"}`)
    const completedFailure = child.lines.find(value => {
      const match = /^COMPLETED_TOOL_RECOVERY_FAILURE ([a-z_]+)$/.exec(value)
      return !!match && safeCompletedRecoveryFailures.has(match[1]!)
    })
    if (completedFailure) throw new Error(`Worker reached ${completedFailure} before ${prefix}; phases: ${observedCompletedRecoveryPhases(child).join(",") || "none"}; stages: ${observedCompletedRecoveryStages(child).join(",") || "none"}`)
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Worker exited before ${prefix}; completed-recovery phases: ${observedCompletedRecoveryPhases(child).join(",") || "none"}; stages: ${observedCompletedRecoveryStages(child).join(",") || "none"}`)
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  const phases = observedAckPhases(child)
  const completedPhases = observedCompletedRecoveryPhases(child)
  throw new Error(`Timed out waiting for ${prefix}; observed phases: ${[...phases, ...completedPhases].join(",") || "none"}; stages: ${observedCompletedRecoveryStages(child).join(",") || "none"}`)
}

type ExitPhase = "initial-worker-kill" | "recovery-worker-after-ack-loss" | "recovery-worker-terminalized" | "stop-worker-kill" | "test-cleanup" | "stdin-reader-probe"

function safeExitStatus(child: Child): string {
  const exitCode = child.exitCode === null ? "null" : child.exitCode === 0 ? "0" : "nonzero"
  const signalCode = child.signalCode === null ? "null" : child.signalCode === "SIGKILL" ? "SIGKILL" : "other"
  const phases = observedAckPhases(child)
  return `exitCode=${exitCode};signalCode=${signalCode};redisClosed=${phases.includes("ACK_PHASE_REDIS_CLOSED")};poolEnded=${phases.includes("ACK_PHASE_POOL_ENDED")}`
}

async function waitForExit(child: Child, timeoutMs: number, phase: ExitPhase): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([new Promise<void>(resolve => child.once("exit", () => resolve())),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(
        `Worker exit timed out: ${phase}; ${safeExitStatus(child)}`)), timeoutMs) })])
  } finally { if (timer) clearTimeout(timer) }
}

async function waitForExpiry(pool: Pool, turnId: string): Promise<void> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const state = await pool.query<{ expired: boolean }>(`SELECT "leaseExpiresAt" <= clock_timestamp() AS "expired"
      FROM "agent_turns" WHERE "id"=$1`, [turnId])
    if (state.rows[0]?.expired === true) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error("Turn lease did not expire")
}

describe("completed provider tool batch failure diagnostics", () => {
  it("matches only the expected tool-call item or correlation in the candidate projection", () => {
    const events = [
      { type: "tool_call.started", itemId: "target-call-item", correlationId: "wrong-correlation" },
      { type: "tool_call.started", itemId: "prior-step-item", correlationId: "completed-discovery-list" },
      { type: "tool_call.started", itemId: "other-call-item", correlationId: "other-call", stepId: "current-step" },
      { type: "tool_call.completed", itemId: "target-call-item", correlationId: "completed-discovery-list" },
    ]
    expect(completedToolStartCandidates(events, new Set(["target-call-item"]), "completed-discovery-list")).toEqual(events.slice(0, 2))
  })

  it("projects only bounded tool-start counts and drops unexpected row values", () => {
    expect(safeCompletedToolStartCounts({ expectedCallItems: "1", stepStarts: "2", correlationStarts: "2", itemStarts: "1",
      keyStarts: "1", distinctEvents: "2", distinctItems: "2", distinctCorrelations: "1", privateId: "do-not-print" })).toEqual({
      status: "available", expectedCallItems: 1, stepStarts: 2, correlationStarts: 2, itemStarts: 1,
      keyStarts: 1, distinctEvents: 2, distinctItems: 2, distinctCorrelations: 1,
    })
    expect(safeCompletedToolStartCounts({ expectedCallItems: "99999" })).toEqual({ status: "invalid" })
    expect(JSON.stringify(safeCompletedToolStartCounts({ privateId: "private-user-id" }))).not.toContain("private-user-id")
  })

  it("prints only allowlisted causal item query categories through the fixture reporter", async () => {
    const supportPath: string = "./turn-provider-result-unknown-process.fixture-support.mjs"
    const support = await import(supportPath) as unknown as {
      reportCompletedToolRecoveryStage(mode: string, stage: string): void
    }
    const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
    try {
      const lifecycleStages = ["tool_batch_item_lifecycle_inventory_rejected", "tool_batch_item_lifecycle_call_rejected",
        "tool_batch_call_item_completion_inventory_rejected", "tool_batch_tool_start_missing_rejected", "tool_batch_tool_start_ambiguous_rejected",
        "tool_batch_tool_completion_inventory_rejected",
        "tool_batch_result_item_start_inventory_rejected", "tool_batch_result_item_completion_inventory_rejected",
        "tool_batch_item_lifecycle_tool_start_rejected", "tool_batch_item_lifecycle_tool_completion_rejected",
        "tool_batch_item_lifecycle_result_rejected", "tool_batch_item_lifecycle_causation_rejected", "tool_batch_lifecycle_mirror_rejected"]
      for (const stage of lifecycleStages) support.reportCompletedToolRecoveryStage("recover-completed-tools", stage)
      support.reportCompletedToolRecoveryStage("recover-completed-tools", "causal_items_query_failed_database_type_mismatch")
      support.reportCompletedToolRecoveryStage("recover-completed-tools", "causal_items_query_failed_private")
      expect(output).toHaveBeenCalledTimes(lifecycleStages.length + 1)
      expect(output.mock.calls.map(([line]) => line)).toEqual([...lifecycleStages.map(stage => `COMPLETED_TOOL_RECOVERY_STAGE ${stage}\n`),
        "COMPLETED_TOOL_RECOVERY_STAGE causal_items_query_failed_database_type_mismatch\n"])
    } finally { output.mockRestore() }
  })

  it("projects only an allowlisted SQLSTATE class and fixed wrapper source", async () => {
    const supportPath: string = "./turn-provider-result-unknown-process.fixture-support.mjs"
    const support = await import(supportPath) as unknown as {
      projectCausalItemsSqlState(error: unknown): { sqlStateClass: string; source: string }
    }
    const direct = Object.assign(new Error("private query text"), { code: "42P10" })
    const wrapped = Object.assign(new Error("private wrapper"), { cause: Object.assign(new Error("private server detail"), { code: "22023" }) })
    const malformed = Object.assign(new Error("private"), { code: "secret" })
    expect(support.projectCausalItemsSqlState(direct)).toEqual({ sqlStateClass: "class_42", source: "direct" })
    expect(support.projectCausalItemsSqlState(wrapped)).toEqual({ sqlStateClass: "class_22", source: "cause" })
    expect(support.projectCausalItemsSqlState(malformed)).toEqual({ sqlStateClass: "unavailable", source: "none" })
    expect(JSON.stringify([direct, wrapped, malformed].map(support.projectCausalItemsSqlState))).not.toContain("private")
  })

  it("emits the fixed SQLSTATE marker only for the causal-items query", async () => {
    const supportPath: string = "./turn-provider-result-unknown-process.fixture-support.mjs"
    const support = await import(supportPath) as unknown as {
      withCausalItemsQueryDiagnostics(pool: { connect(): Promise<{ query: (sql: string) => Promise<unknown> }> }, mode: string):
        { connect(): Promise<{ query: (sql: string) => Promise<unknown>; release(): void }> }
    }
    const failure = Object.assign(new Error("private SQL and row detail"), { code: "42P10" })
    const originalQuery = async () => { throw failure }
    const originalRelease = () => undefined
    const pooledClient = { query: originalQuery, release: originalRelease }
    const pool = { connect: async () => pooledClient }
    const diagnostic = support.withCausalItemsQueryDiagnostics(pool, "recover-completed-tools")
    const querySource = await readFile(new URL("./interactive-discovery-completed-tool-batch-causal-proof.ts", import.meta.url), "utf8")
    const match = /client\.query<Row>\(`([\s\S]*?)`, \[scope\.userId, scope\.sessionId, scope\.turnId, scope\.rootTaskId, stepId\]\)/.exec(querySource)
    if (!match?.[1]) throw new Error("Causal-items source query is unavailable")
    const causalQuery = match[1]
    const nearMatch = causalQuery.replace('SELECT item."id"', "SELECT *")
    expect(nearMatch).not.toBe(causalQuery)
    const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
    try {
      const client = await diagnostic.connect()
      await expect(client.query(causalQuery)).rejects.toBe(failure)
      expect(output).toHaveBeenCalledWith("COMPLETED_TOOL_RECOVERY_CAUSAL_SQLSTATE class_42 direct\n")
      output.mockClear()
      await expect(client.query(nearMatch)).rejects.toBe(failure)
      expect(output).not.toHaveBeenCalled()
      client.release()
      expect(pooledClient.query).toBe(originalQuery)
      expect(pooledClient.release).toBe(originalRelease)
    } finally { output.mockRestore() }
  })

  it("queries the exact owner scope and production tool-start candidate predicate", async () => {
    const query = vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({ rows: [{ expectedCallItems: 1, stepStarts: 1, correlationStarts: 1, itemStarts: 1,
      keyStarts: 1, distinctEvents: 1, distinctItems: 1, distinctCorrelations: 1 }] }))
    const scope = { userId: "diagnostic-user", sessionId: "diagnostic-session", turnId: "diagnostic-turn",
      rootTaskId: "diagnostic-root", stepId: "diagnostic-step" }
    expect(await readCompletedToolStartCounts({ query } as unknown as Pool, scope)).toMatchObject({ status: "available", stepStarts: 1 })
    const [sql, values] = query.mock.calls[0]!
    expect(sql).toContain('(event."correlationId"=$5 OR event."itemId" IN (SELECT "id" FROM expected_call))')
    expect(sql).not.toContain('OR item."stepId"=$4')
    expect(sql).toContain('event_turn."rootTaskId"=$3')
    expect(sql).toContain('item_turn."rootTaskId"=$3')
    expect(sql).toContain('expected_step."taskId"=$3 AND expected_step."attempt"=1')
    expect(values).toEqual([scope.sessionId, scope.turnId, scope.rootTaskId, scope.stepId, "completed-discovery-list", scope.userId])
  })

  it("keeps failure reports to fixed stage, error-name, SQLSTATE classes, and bounded worker phases", () => {
    const privateText = "private-error-text-and-query"
    const cause = Object.assign(new Error(privateText), { code: "23505" })
    const error = Object.assign(new Error(privateText, { cause }), { code: "42703" })
    const child = {
      lines: ["COMPLETED_TOOL_RECOVERY_PHASE model_factory_called", "COMPLETED_TOOL_RECOVERY_STAGE tool_batch_recovered",
        "COMPLETED_TOOL_RECOVERY_CAUSAL_SQLSTATE class_42 cause"],
      errors: [`PostgresError: ${privateText}`, "database code 42P01"], exitCode: null, signalCode: null,
    } as unknown as Child
    const projected = completedBatchFailureDiagnostic("cut_readback", error, child, undefined)

    expect(projected).toEqual({
      stage: "cut_readback", errorName: "Error", failureKind: "database", sqlStateCategory: "undefined_column",
      causeSqlStateCategory: "constraint_violation",
      children: [{ label: "initial", present: true, exit: "running", signal: "none", stderrLineCount: 2,
        errorName: "PostgresError", sqlStateCategory: "undefined_table", recoveryFailures: [], ackFailures: [], recoveryPhases: ["model_factory_called"],
        causalSqlState: { sqlStateClass: "class_42", source: "cause" }, recoveryStages: ["tool_batch_recovered"] }, { label: "recovery", present: false }],
    })
    expect(JSON.stringify(projected)).not.toContain(privateText)
    expect(JSON.stringify(projected)).not.toContain("42703")
    expect(JSON.stringify(projected)).not.toContain("42P01")
    const duplicate = (() => {
      child.lines.push("COMPLETED_TOOL_RECOVERY_CAUSAL_SQLSTATE class_22 cause")
      try {
        return completedBatchFailureDiagnostic("recovery_worker_start", error, child, undefined)
      } finally {
        child.lines.pop()
      }
    })()
    expect(duplicate.children[0]?.causalSqlState).toEqual({ sqlStateClass: "other", source: "other" })
    expect(safeCompletedBatchSqlStateCategory("P0001", "PostgresError")).toBe("other_sqlstate")
    expect(safeCompletedBatchSqlStateCategory("P2025", "PrismaClientKnownRequestError")).toBe("database_client")
  })

  it("maps unknown names and non-SQLSTATE codes to closed diagnostic values", () => {
    const projected = completedBatchFailureDiagnostic("private-stage", Object.assign(new Error("private"), { name: "PrivateError", code: "secret-code" }), undefined, undefined)
    expect(projected).toEqual({ stage: "other", errorName: "other", failureKind: "runtime", sqlStateCategory: "non_sqlstate_code",
      causeSqlStateCategory: "none", children: [{ label: "initial", present: false }, { label: "recovery", present: false }] })
    expect(JSON.stringify(projected)).not.toContain("secret")
    expect([...safeCompletedBatchSqlStateCategories].every(value => !value.includes("42703"))).toBe(true)
  })
})

async function verifyStdinReaderLifecycle(): Promise<void> {
  for (const { command, marker, exitCode } of [
    { command: "continue-unknown-recovery\n", marker: "STDIN_READER_ACCEPTED", exitCode: 0 },
    { command: "invalid-command\n", marker: "STDIN_READER_REJECTED", exitCode: 1 },
  ]) {
    const child = startProcess("stdin-reader-probe", {})
    let exitedNaturally = false
    try {
      child.stdin.write(command)
      await waitForExit(child, 5_000, "stdin-reader-probe")
      exitedNaturally = true
      if (!child.stdout.readableEnded) await new Promise<void>(resolve => child.stdout.once("end", () => resolve()))
      expect(child.lines).toContain(marker)
      expect(child.exitCode).toBe(exitCode)
    } finally {
      if (!exitedNaturally && child.exitCode === null && child.signalCode === null) {
        child.stdin.end()
        await waitForExit(child, 1_000, "stdin-reader-probe").catch(() => undefined)
      }
    }
  }
}

describeWithPostgres("provider-unknown recovery before Root rebind on disposable PostgreSQL", () => {
  let pool: Pool
  beforeAll(() => { pool = new Pool({ connectionString: databaseUrl!, max: 8 }) })
  afterAll(async () => { if (pool) await pool.end() })

  it("recovers an unknown result after Worker exit and lost COMMIT ACK without overriding a stale owner or user Stop", async () => {
    await verifyStdinReaderLifecycle()
    const suffix = randomUUID(), userId = `unknown-provider-owner-${suffix}`, sessionId = `unknown-provider-session-${suffix}`
    const objective = "Verify recovery of an unresolved model result"
    const commands = await createStartCommand()
    const queued: TurnJobPayload[] = []
    const queue = { add: async (_name: string, payload: TurnJobPayload) => { queued.push(payload) }, getJobState: async () => "unknown" as const }
    let first: Child | undefined, second: Child | undefined, fixtureCreated = false
    try {
      await pool.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`,
        [userId, `${userId}@example.invalid`])
      fixtureCreated = true
      await pool.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
        VALUES ($1, $2, $3, 'running', 'test', CURRENT_TIMESTAMP)`, [sessionId, userId, objective])
      const started = await commands.start.start({ sessionId, userId, clientMessageId: `unknown-provider-start-${suffix}`,
        source: "user", objective, content: [{ type: "text", text: objective }],
        verificationRequirements: { schemaVersion: "agent-harness.v2.objective-requirements.v1",
          requirements: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }] } })
      if (started.disposition !== "started") throw new Error("Objective fixture was not started")

      const leaseMs = 15_000, heartbeatMs = 30_000
      const initial = await recoverTurnQueue(pool, queue, `unknown-provider-worker-a-${suffix}`)
      expect(initial.dispatched).toBe(1)
      const originalJob = queued.shift()
      if (!originalJob || originalJob.turnId !== started.turnId || originalJob.sessionId !== sessionId) throw new Error("Initial Turn dispatch is unavailable")
      first = startProcess("start-unknown", { payload: originalJob, leaseMs, heartbeatMs })
      await waitForLine(first, "PROVIDER_STREAM_ENTERED", 30_000)
      const persistedStart = await pool.query<{ eventId: string; taskId: string; stepId: string; idempotencyKey: string;
        rootTaskId: string; rootOwner: string | null; stepStatus: string | null; totalModelStarts: string }>(`SELECT
        event."id" AS "eventId",event."taskId",event."correlationId" AS "stepId",event."idempotencyKey",
        root."id" AS "rootTaskId",root."leaseOwner" AS "rootOwner",step."status" AS "stepStatus",
        (SELECT COUNT(*)::text FROM "agent_events" AS started WHERE started."sessionId"=$1 AND started."turnId"=$2
          AND started."type"='model.started') AS "totalModelStarts"
        FROM "agent_events" AS event JOIN "agent_turns" AS turn ON turn."id"=event."turnId" AND turn."sessionId"=event."sessionId"
        JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId" AND root."sessionId"=turn."sessionId"
          AND root."turnId"=turn."id" AND root."parentTaskId" IS NULL
        LEFT JOIN "agent_steps" AS step ON step."id"=event."correlationId" AND step."sessionId"=event."sessionId"
          AND step."turnId"=event."turnId" AND step."taskId"=root."id"
        WHERE event."sessionId"=$1 AND event."turnId"=$2 AND event."type"='model.started'
          AND event."actor"='orchestrator' AND event."itemId" IS NULL AND event."taskId"=root."id"
        ORDER BY event."sequence"`, [sessionId, started.turnId])
      expect(persistedStart.rows).toHaveLength(1)
      const startedEvent = persistedStart.rows[0]!
      expect(startedEvent).toMatchObject({ taskId: startedEvent.rootTaskId, rootOwner: originalJob.ownerId,
        stepStatus: "streaming", totalModelStarts: "1" })
      expect(startedEvent.idempotencyKey).toBe(`turn:${started.turnId}:event:model-started:${startedEvent.stepId}`)
      const originalStepId = startedEvent.stepId
      const activeTurn = await pool.query<{ ownerId: string; leaseVersion: number; leaseStartedAt: Date | null; leaseExpiresAt: Date | null;
        revision: number }>(`SELECT "leaseOwnerId" AS "ownerId","leaseVersion","leaseStartedAt","leaseExpiresAt","revision"
        FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3`, [started.turnId, sessionId, userId])
      const activeLeaseRow = activeTurn.rows[0]
      if (!activeLeaseRow?.leaseStartedAt || !activeLeaseRow.leaseExpiresAt || activeLeaseRow.ownerId !== originalJob.ownerId) {
        throw new Error("Active Turn lease could not be verified")
      }
      const activeLease: TurnLease = { turnId: started.turnId, sessionId, userId, ownerId: activeLeaseRow.ownerId,
        leaseVersion: activeLeaseRow.leaseVersion, leaseStartedAt: activeLeaseRow.leaseStartedAt,
        leaseExpiresAt: activeLeaseRow.leaseExpiresAt }
      await expect(recoverProviderResultUnknown(pool, { ...activeLease, ownerId: `stale-${suffix}` }, new Date())).resolves.toBeNull()
      const afterStaleAttempt = await pool.query<{ receipts: string; status: string }>(`SELECT turn."status",
        (SELECT COUNT(*)::text FROM "agent_events" AS event WHERE event."sessionId"=$1 AND event."turnId"=$2
          AND event."type"='agent.plan.provider_result_unknown_receipt') AS "receipts"
        FROM "agent_turns" AS turn WHERE turn."sessionId"=$1 AND turn."id"=$2`, [sessionId, started.turnId])
      expect(afterStaleAttempt.rows).toEqual([{ status: "in_progress", receipts: "0" }])
      first.kill("SIGKILL")
      await waitForExit(first, 10_000, "initial-worker-kill")
      await waitForExpiry(pool, started.turnId)

      const recovery = await recoverTurnQueue(pool, queue, `unknown-provider-worker-b-${suffix}`)
      expect(recovery.reclaimed).toBe(1)
      expect(recovery.dispatched).toBe(1)
      const recoveryJob = queued.shift()
      if (!recoveryJob || recoveryJob.turnId !== started.turnId || recoveryJob.ownerId !== `unknown-provider-worker-b-${suffix}`) {
        throw new Error("Reclaimed Turn dispatch is unavailable")
      }
      const oldRoot = await pool.query<{ expired: boolean; stillOwnedByOldWorker: boolean }>(`SELECT
        root."leaseExpiresAt" <= clock_timestamp() AS "expired", root."leaseOwner"=$3 AS "stillOwnedByOldWorker"
        FROM "sub_agent_tasks" AS root WHERE root."id"=(SELECT "rootTaskId" FROM "agent_turns" WHERE "id"=$2)
          AND root."sessionId"=$1 AND root."turnId"=$2 AND root."attemptCount"=1`, [sessionId, started.turnId, originalJob.ownerId])
      expect(oldRoot.rows[0]).toEqual({ expired: true, stillOwnedByOldWorker: true })
      await expect(recoverProviderResultUnknown(pool, activeLease, new Date())).resolves.toBeNull()
      const afterReclaimStaleAttempt = await pool.query<{ ownerId: string | null; leaseVersion: number; turnStatus: string; receipts: string }>(`SELECT turn."leaseOwnerId" AS "ownerId",turn."leaseVersion",turn."status" AS "turnStatus",
        (SELECT COUNT(*)::text FROM "agent_events" AS event WHERE event."sessionId"=$1 AND event."turnId"=$2
          AND event."type"='agent.plan.provider_result_unknown_receipt') AS "receipts"
        FROM "agent_turns" AS turn WHERE turn."sessionId"=$1 AND turn."id"=$2`, [sessionId, started.turnId])
      expect(afterReclaimStaleAttempt.rows).toEqual([{
        ownerId: null, leaseVersion: activeLease.leaseVersion + 1, turnStatus: "queued", receipts: "0",
      }])

      second = startProcess("recover-unknown-ack-lost", { payload: recoveryJob, leaseMs, heartbeatMs,
        loseTerminalCommitAck: true, pauseAfterClaim: true })
      await waitForLine(second, "WORKER_B_CLAIMED", 30_000)
      const readClaimedRecovery = async () => {
        const snapshot = await pool.query<{ ownerId: string | null; leaseVersion: number; leaseStartedAt: Date | null;
          leaseExpiresAt: Date | null; turnStatus: string; rootStatus: string | null; rootOwner: string | null;
          rootLeaseExpiresAt: Date | null; rootAttemptCount: number | null; stepId: string | null; stepStatus: string | null;
          stepError: string | null; modelStarts: string; usages: string; receipts: string }>(`SELECT
          turn."leaseOwnerId" AS "ownerId",turn."leaseVersion",turn."leaseStartedAt",turn."leaseExpiresAt",turn."status" AS "turnStatus",
          root."status" AS "rootStatus",root."leaseOwner" AS "rootOwner",root."leaseExpiresAt" AS "rootLeaseExpiresAt",root."attemptCount" AS "rootAttemptCount",
          step."id" AS "stepId",step."status" AS "stepStatus",step."errorCode" AS "stepError",
          (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"='model.started') AS "modelStarts",
          (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"='model.usage') AS "usages",
          (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2
            AND "type"='agent.plan.provider_result_unknown_receipt') AS "receipts"
          FROM "agent_turns" AS turn
          LEFT JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId" AND root."sessionId"=turn."sessionId"
            AND root."turnId"=turn."id" AND root."parentTaskId" IS NULL
          LEFT JOIN LATERAL (SELECT "id","status","errorCode" FROM "agent_steps" AS candidate
            WHERE candidate."sessionId"=turn."sessionId" AND candidate."turnId"=turn."id" AND candidate."taskId"=root."id"
            ORDER BY candidate."ordinal" DESC,candidate."attempt" DESC LIMIT 1) AS step ON TRUE
          WHERE turn."sessionId"=$1 AND turn."id"=$2 AND turn."userId"=$3`, [sessionId, started.turnId, userId])
        if (snapshot.rows.length !== 1) throw new Error("Claimed recovery snapshot is unavailable")
        return snapshot.rows[0]!
      }
      const claimedBeforeStaleOwner = await readClaimedRecovery()
      expect(claimedBeforeStaleOwner).toMatchObject({ ownerId: recoveryJob.ownerId,
          turnStatus: "in_progress", rootStatus: "running", rootOwner: originalJob.ownerId, rootAttemptCount: 1,
        stepId: originalStepId, stepStatus: "streaming", modelStarts: "1", usages: "0", receipts: "0" })
      expect(claimedBeforeStaleOwner.leaseVersion).toBe(afterReclaimStaleAttempt.rows[0]!.leaseVersion + 1)
      if (claimedBeforeStaleOwner.ownerId === activeLease.ownerId || !claimedBeforeStaleOwner.leaseStartedAt
        || !claimedBeforeStaleOwner.leaseExpiresAt || claimedBeforeStaleOwner.leaseExpiresAt.getTime() <= Date.now()
        || !claimedBeforeStaleOwner.rootLeaseExpiresAt || claimedBeforeStaleOwner.rootLeaseExpiresAt.getTime() > Date.now()) {
        throw new Error("Worker B's exact lease or the held Step could not be verified")
      }
      await expect(recoverProviderResultUnknown(pool, activeLease, new Date())).resolves.toBeNull()
      await expect(releaseTurnLease(pool, activeLease, "queued", new Date())).resolves.toBe(false)
      const claimedAfterStaleOwner = await readClaimedRecovery()
      expect(claimedAfterStaleOwner).toEqual(claimedBeforeStaleOwner)
      expect(first.lines.filter(line => line === "PROVIDER_STREAM_ENTERED")).toHaveLength(1)
      if (!second.stdin.write("continue-unknown-recovery\n")) throw new Error("Worker B recovery barrier could not be released")
      const resultLine = await waitForLine(second, "ACK_LOST_RESULT ", 30_000)
      expect(JSON.parse(resultLine.slice("ACK_LOST_RESULT ".length))).toEqual({
        errorCode: "provider_result_unknown_recovery_commit_unconfirmed", modelFactoryCalls: 0,
      })
      expect(observedAckPhases(second)).toContain("ACK_PHASE_RECOVERY_TRANSACTION_BOUND")
      expect(observedAckPhases(second)).toContain("ACK_PHASE_RECOVERY_COMMIT_ACK_DROPPED")
      await waitForExit(second, 10_000, "recovery-worker-after-ack-loss")
      expect(second.exitCode).toBe(0)
      const terminal = await pool.query<{ turnStatus: string; turnError: string; rootStatus: string; rootError: string;
        stepId: string; stepStatus: string; stepError: string; starts: string; matchingStarts: string; usages: string; receipts: string; receiptUsage: string | null }>(`SELECT
        turn."status" AS "turnStatus", turn."error" AS "turnError", root."status" AS "rootStatus", root."failureReason" AS "rootError",
        step."id" AS "stepId",step."status" AS "stepStatus", step."errorCode" AS "stepError",
        (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"='model.started') AS "starts",
        (SELECT COUNT(*)::text FROM "agent_events" AS started WHERE started."sessionId"=$1 AND started."turnId"=$2
          AND started."type"='model.started' AND started."actor"='orchestrator' AND started."itemId" IS NULL
          AND started."taskId"=root."id" AND started."correlationId"=$3
          AND started."idempotencyKey"='turn:' || $2 || ':event:model-started:' || $3) AS "matchingStarts",
        (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"='model.usage') AS "usages",
        (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"='agent.plan.provider_result_unknown_receipt') AS "receipts",
        (SELECT event."payload"->>'usage' FROM "agent_events" AS event WHERE event."sessionId"=$1 AND event."turnId"=$2
          AND event."type"='agent.plan.provider_result_unknown_receipt' LIMIT 1) AS "receiptUsage"
        FROM "agent_turns" AS turn JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId" AND root."turnId"=turn."id"
        JOIN "agent_steps" AS step ON step."sessionId"=turn."sessionId" AND step."turnId"=turn."id" AND step."taskId"=root."id"
        WHERE turn."sessionId"=$1 AND turn."id"=$2 AND step."id"=$3 AND step."ordinal"=0`, [sessionId, started.turnId, originalStepId])
      expect(terminal.rows).toEqual([{ turnStatus: "failed", turnError: "provider_result_unknown", rootStatus: "failed", rootError: "provider_result_unknown",
        stepId: originalStepId, stepStatus: "failed", stepError: "provider_result_unknown", starts: "1", matchingStarts: "1",
        usages: "0", receipts: "1", receiptUsage: "unknown" }])
      await expect(claimTurnLease(pool, recoveryJob, new Date(), leaseMs)).rejects.toMatchObject({ code: "lease_not_available" })
      const afterAckLoss = await recoverTurnQueue(pool, queue, `unknown-provider-worker-c-${suffix}`)
      expect(afterAckLoss.dispatched).toBe(0)
      expect(afterAckLoss.reclaimed).toBe(0)
      expect(queued).toHaveLength(0)

      const stoppedObjective = "Verify Stop remains authoritative over unresolved provider results"
      const stoppedStart = await commands.start.start({ sessionId, userId, clientMessageId: `unknown-provider-stop-${suffix}`,
        source: "user", objective: stoppedObjective, content: [{ type: "text", text: stoppedObjective }],
        verificationRequirements: { schemaVersion: "agent-harness.v2.objective-requirements.v1",
          requirements: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }] } })
      if (stoppedStart.disposition !== "started") throw new Error("Stop Objective fixture was not started")
      const nextDispatch = await recoverTurnQueue(pool, queue, `unknown-provider-stop-worker-${suffix}`)
      expect(nextDispatch.dispatched).toBe(1)
      const stopJob = queued.shift()
      if (!stopJob || stopJob.turnId !== stoppedStart.turnId || stopJob.sessionId !== sessionId) throw new Error("Stop Turn dispatch is unavailable")
      second = startProcess("start-unknown", { payload: stopJob, leaseMs, heartbeatMs })
      await waitForLine(second, "PROVIDER_STREAM_ENTERED", 30_000)
      const stopLeaseRows = await pool.query<{ ownerId: string; leaseVersion: number; leaseStartedAt: Date | null;
        leaseExpiresAt: Date | null; revision: number }>(`SELECT "leaseOwnerId" AS "ownerId","leaseVersion","leaseStartedAt","leaseExpiresAt","revision"
        FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3`, [stoppedStart.turnId, sessionId, userId])
      const stopLeaseRow = stopLeaseRows.rows[0]
      if (!stopLeaseRow?.leaseStartedAt || !stopLeaseRow.leaseExpiresAt || stopLeaseRow.ownerId !== stopJob.ownerId) {
        throw new Error("Stop Turn lease could not be verified")
      }
      const stopLease: TurnLease = { turnId: stoppedStart.turnId, sessionId, userId, ownerId: stopLeaseRow.ownerId,
        leaseVersion: stopLeaseRow.leaseVersion, leaseStartedAt: stopLeaseRow.leaseStartedAt, leaseExpiresAt: stopLeaseRow.leaseExpiresAt }
      const stop = await commands.interrupt.interrupt({ sessionId, userId, clientMessageId: `stop-unknown-provider-${suffix}`,
        source: "user", expectedTurnId: stoppedStart.turnId, expectedRevision: stopLeaseRow.revision })
      expect(stop.disposition).toBe("interrupted")
      second.kill("SIGKILL")
      await waitForExit(second, 10_000, "stop-worker-kill")
      await expect(recoverProviderResultUnknown(pool, stopLease, new Date())).resolves.toBeNull()
      const stopped = await pool.query<{ turnStatus: string; rootStop: boolean; starts: string; usages: string; receipts: string }>(`SELECT
        turn."status" AS "turnStatus", root."interruptRequestedAt" IS NOT NULL AS "rootStop",
        (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"='model.started') AS "starts",
        (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"='model.usage') AS "usages",
        (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2
          AND "type"='agent.plan.provider_result_unknown_receipt') AS "receipts"
        FROM "agent_turns" AS turn JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId" AND root."turnId"=turn."id"
        WHERE turn."sessionId"=$1 AND turn."id"=$2`, [sessionId, stoppedStart.turnId])
      expect(stopped.rows).toEqual([{ turnStatus: "interrupted", rootStop: true, starts: "1", usages: "0", receipts: "0" }])
    } finally {
      first?.kill("SIGKILL")
      second?.kill("SIGKILL")
      const childrenStopped = await Promise.all([first, second].filter((child): child is Child => !!child)
        .map(child => waitForExit(child, 5_000, "test-cleanup").then(() => true, () => false)))
      await commands.prisma.$disconnect()
      if (fixtureCreated && childrenStopped.every(Boolean)) {
        await pool.query(`DELETE FROM "agent_outbox" WHERE "aggregateId"=$1`, [sessionId])
        await pool.query(`DELETE FROM "User" WHERE "id"=$1`, [userId])
      }
    }
  }, 120_000)

  it("terminalizes an interactive-discovery result after SIGKILL following the durable model start", async () => {
    const suffix = randomUUID(), userId = `unknown-discovery-owner-${suffix}`, sessionId = `unknown-discovery-session-${suffix}`
    const objective = "Discover and shortlist relevant jobs from my saved job inventory, using target roles and locations when configured."
    const commands = await createStartCommand()
    const queued: TurnJobPayload[] = []
    const queue = { add: async (_name: string, payload: TurnJobPayload) => { queued.push(payload) }, getJobState: async () => "unknown" as const }
    let first: Child | undefined, second: Child | undefined, fixtureCreated = false
    try {
      await pool.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`,
        [userId, `${userId}@example.invalid`])
      fixtureCreated = true
      await pool.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
        VALUES ($1, $2, $3, 'running', 'test', CURRENT_TIMESTAMP)`, [sessionId, userId, objective])
      const started = await commands.discoveryStart.start({ sessionId, userId, clientMessageId: `unknown-discovery-${suffix}`,
        source: "user", content: [{ type: "text", text: objective }],
        intent: { kind: "interactive_discovery_shortlist", version: 1 } })
      if (started.disposition !== "started") throw new Error("Interactive discovery fixture was not started")
      const beforeEnsure = await pool.query<{ rootTaskId: string | null }>(`SELECT "rootTaskId" FROM "agent_turns"
        WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3`, [started.turnId, sessionId, userId])
      expect(beforeEnsure.rows).toEqual([{ rootTaskId: null }])

      const leaseMs = 15_000, heartbeatMs = 30_000
      const initial = await recoverTurnQueue(pool, queue, `unknown-discovery-worker-a-${suffix}`)
      expect(initial.dispatched).toBe(1)
      const originalJob = queued.shift()
      if (!originalJob || originalJob.turnId !== started.turnId || originalJob.sessionId !== sessionId) {
        throw new Error("Initial discovery Turn dispatch is unavailable")
      }
      first = startProcess("start-unknown", { payload: originalJob, leaseMs, heartbeatMs })
      await waitForLine(first, "PROVIDER_STREAM_ENTERED", 30_000)
      const startedState = await pool.query<{ turnMode: string | null; starts: string; stepId: string | null; stepStatus: string | null }>(`SELECT
        turn."executionMode" AS "turnMode",
        (SELECT COUNT(*)::text FROM "agent_events" AS event WHERE event."sessionId"=$1 AND event."turnId"=$2 AND event."type"='model.started') AS "starts",
        step."id" AS "stepId", step."status" AS "stepStatus"
        FROM "agent_turns" AS turn LEFT JOIN "agent_steps" AS step
          ON step."sessionId"=turn."sessionId" AND step."turnId"=turn."id" AND step."taskId"=turn."rootTaskId"
        WHERE turn."sessionId"=$1 AND turn."id"=$2 AND turn."userId"=$3`, [sessionId, started.turnId, userId])
      expect(startedState.rows).toHaveLength(1)
      const persisted = startedState.rows[0]!
      expect(persisted).toMatchObject({ turnMode: "canonical_task_graph", starts: "1", stepStatus: "streaming" })
      if (!persisted.stepId) throw new Error("Streaming discovery Step is unavailable")
      const binding = await pool.query<{ count: string }>(`SELECT COUNT(*)::text AS "count" FROM "agent_outbox"
        WHERE "aggregateId"=$1 AND "topic"='agent.private.step-context-binding.v1'
          AND "payload"->>'userId'=$2 AND "payload"->>'turnId'=$3 AND "payload"->>'rootTaskId'=(SELECT "rootTaskId" FROM "agent_turns" WHERE "id"=$3)
          AND "payload"->>'stepId'=$4`, [sessionId, userId, started.turnId, persisted.stepId])
      expect(binding.rows).toEqual([{ count: "1" }])

      first.kill("SIGKILL")
      await waitForExit(first, 10_000, "initial-worker-kill")
      await waitForExpiry(pool, started.turnId)
      const recovered = await recoverTurnQueue(pool, queue, `unknown-discovery-worker-b-${suffix}`)
      expect(recovered).toMatchObject({ reclaimed: 1, dispatched: 1 })
      const recoveryJob = queued.shift()
      if (!recoveryJob || recoveryJob.turnId !== started.turnId || recoveryJob.sessionId !== sessionId) {
        throw new Error("Reclaimed discovery Turn dispatch is unavailable")
      }
      second = startProcess("recover-unknown", { payload: recoveryJob, leaseMs, heartbeatMs })
      const resultLine = await waitForLine(second, "RECOVERY_RESULT ", 30_000)
      expect(JSON.parse(resultLine.slice("RECOVERY_RESULT ".length))).toEqual({
        status: "failed", summary: "provider_result_unknown", modelFactoryCalls: 0,
      })
      await waitForExit(second, 10_000, "recovery-worker-terminalized")
      expect(second.exitCode).toBe(0)
      const terminal = await pool.query<{ turnStatus: string; turnError: string; rootStatus: string; rootError: string;
        stepCount: string; stepId: string; stepStatus: string; stepError: string; starts: string; completes: string;
        usages: string; receipts: string; receiptUsage: string | null }>(`SELECT
        turn."status" AS "turnStatus", turn."error" AS "turnError", root."status" AS "rootStatus", root."failureReason" AS "rootError",
        COUNT(step."id")::text AS "stepCount", MAX(step."id") AS "stepId", MAX(step."status") AS "stepStatus", MAX(step."errorCode") AS "stepError",
        (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"='model.started') AS "starts",
        (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"='model.completed') AS "completes",
        (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"='model.usage') AS "usages",
        (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"='agent.plan.provider_result_unknown_receipt') AS "receipts",
        (SELECT event."payload"->>'usage' FROM "agent_events" AS event WHERE event."sessionId"=$1 AND event."turnId"=$2
          AND event."type"='agent.plan.provider_result_unknown_receipt' LIMIT 1) AS "receiptUsage"
        FROM "agent_turns" AS turn JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId" AND root."turnId"=turn."id"
        LEFT JOIN "agent_steps" AS step ON step."sessionId"=turn."sessionId" AND step."turnId"=turn."id" AND step."taskId"=root."id"
        WHERE turn."sessionId"=$1 AND turn."id"=$2 GROUP BY turn."status",turn."error",root."status",root."failureReason"`,
      [sessionId, started.turnId])
      expect(terminal.rows).toEqual([{ turnStatus: "failed", turnError: "provider_result_unknown", rootStatus: "failed", rootError: "provider_result_unknown",
        stepCount: "1", stepId: persisted.stepId, stepStatus: "failed", stepError: "provider_result_unknown",
        starts: "1", completes: "0", usages: "0", receipts: "1", receiptUsage: "unknown" }])
      expect(queued).toHaveLength(0)
    } finally {
      first?.kill("SIGKILL")
      second?.kill("SIGKILL")
      const childrenStopped = await Promise.all([first, second].filter((child): child is Child => !!child)
        .map(child => waitForExit(child, 5_000, "test-cleanup").then(() => true, () => false)))
      await commands.prisma.$disconnect()
      if (fixtureCreated && childrenStopped.every(Boolean)) {
        await pool.query(`DELETE FROM "agent_outbox" WHERE "aggregateId"=$1`, [sessionId])
        await pool.query(`DELETE FROM "User" WHERE "id"=$1`, [userId])
      }
    }
  }, 120_000)

  it("continues a fully durable discovery tool batch after SIGKILL without replaying its call", async () => {
    const projectionClient = await pool.connect()
    try {
      await projectionClient.query("BEGIN")
      await projectionClient.query(`CREATE TEMP TABLE "agent_sessions" ("id" text, "userId" text) ON COMMIT DROP`)
      await projectionClient.query(`CREATE TEMP TABLE "agent_turns" ("id" text, "sessionId" text, "userId" text) ON COMMIT DROP`)
      await projectionClient.query(`CREATE TEMP TABLE "agent_steps" ("id" text, "sessionId" text, "turnId" text, "taskId" text, "attempt" integer, "status" text) ON COMMIT DROP`)
      await projectionClient.query(`CREATE TEMP TABLE "agent_items" ("id" text, "sessionId" text, "turnId" text, "stepId" text,
        "taskId" text, "type" text, "status" text, "phase" text, "revision" integer, "content" jsonb,
        "completedAt" timestamptz, "createdAt" timestamptz) ON COMMIT DROP`)
      await projectionClient.query(`CREATE TEMP TABLE "agent_events" ("id" text, "type" text, "actor" text, "sessionId" text,
        "turnId" text, "taskId" text, "sequence" bigint, "correlationId" text, "causationId" text, "itemId" text,
        "idempotencyKey" text, "payload" jsonb) ON COMMIT DROP`)
      const projectionScope = { userId: "projection-user", sessionId: "projection-session", turnId: "projection-turn", rootTaskId: "projection-root" }
      await projectionClient.query(`INSERT INTO "agent_sessions" VALUES ($1, $2)`, [projectionScope.sessionId, projectionScope.userId])
      await projectionClient.query(`INSERT INTO "agent_turns" VALUES ($1, $2, $3)`, [projectionScope.turnId, projectionScope.sessionId, projectionScope.userId])
      await projectionClient.query(`INSERT INTO "agent_steps" VALUES ($1, $2, $3, $4, 1, 'streaming')`,
        ["projection-step", projectionScope.sessionId, projectionScope.turnId, projectionScope.rootTaskId])
      const payloads = [
        { id: "valid", json: `{"operation":"list_subagents","data":{"count":2}}`, closed: true, count: 2 },
        { id: "valid-event-bad-payload", json: `{"operation":"list_subagents","data":{"count":2}}`, closed: true, count: 2 },
        { id: "zero", json: `{"operation":"list_subagents","data":{"count":0}}`, closed: true, count: 0 },
        { id: "content-array", json: `[]`, closed: false, count: null },
        { id: "content-scalar", json: `"scalar"`, closed: false, count: null },
        { id: "json-null", json: `null`, closed: false, count: null },
        { id: "sql-null", json: null, closed: false, count: null },
        { id: "data-array", json: `{"operation":"list_subagents","data":[]}`, closed: false, count: null },
        { id: "count-null", json: `{"operation":"list_subagents","data":{"count":null}}`, closed: false, count: null },
        { id: "content-extra", json: `{"operation":"list_subagents","data":{"count":2},"extra":true}`, closed: false, count: null },
        { id: "data-extra", json: `{"operation":"list_subagents","data":{"count":2,"extra":true}}`, closed: false, count: null },
        { id: "negative", json: `{"operation":"list_subagents","data":{"count":-1}}`, closed: true, count: null },
        { id: "over-range", json: `{"operation":"list_subagents","data":{"count":51}}`, closed: true, count: null },
        { id: "over-int32", json: `{"operation":"list_subagents","data":{"count":2147483648}}`, closed: true, count: null },
        { id: "long-number", json: `{"operation":"list_subagents","data":{"count":99999999999999999999999999999999999999999999999999}}`, closed: true, count: null },
        { id: "fraction", json: `{"operation":"list_subagents","data":{"count":2.5}}`, closed: true, count: null },
        { id: "exponent", json: `{"operation":"list_subagents","data":{"count":1e40}}`, closed: true, count: null },
        { id: "string-count", json: `{"operation":"list_subagents","data":{"count":"2"}}`, closed: false, count: null },
      ] as const
      for (const payload of payloads) {
        await projectionClient.query(`INSERT INTO "agent_items" VALUES ($1, $2, $3, $4, $5, 'subagent_activity', 'completed',
          'commentary', 0, $6::jsonb, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
        [payload.id, projectionScope.sessionId, projectionScope.turnId, "projection-step", projectionScope.rootTaskId, payload.json])
      }
      const eventPayloads = [
        { id: "valid-event", itemId: "valid", callId: "call-good", sequence: 2,
          payload: `{"type":"subagent_activity","operation":"list_subagents","status":"completed"}` },
        { id: "scalar-event", itemId: "valid-event-bad-payload", callId: "call-bad", sequence: 5, payload: `[]` },
      ] as const
      for (const event of eventPayloads) {
        await projectionClient.query(`INSERT INTO "agent_events" VALUES ($1, 'item.completed', 'tool', $2, $3, $4, $5,
          $3, NULL, $6, $7, $8::jsonb)`, [event.id, projectionScope.sessionId, projectionScope.turnId,
          projectionScope.rootTaskId, event.sequence, event.itemId,
          `coordination-activity:${projectionScope.sessionId}:${event.callId}:list_subagents`, event.payload])
      }
      const projected = await readInteractiveDiscoveryStepItems(projectionClient, projectionScope, "projection-step")
      expect(projected).toHaveLength(payloads.length)
      expect(projected?.every(row => !("content" in row))).toBe(true)
      for (const payload of payloads) {
        const row = projected?.find(candidate => candidate.id === payload.id)
        expect(row).toMatchObject({ activityContentClosed: payload.closed, activityCount: payload.count })
      }
      const events = await readInteractiveDiscoveryStepCausalEvents(projectionClient, projectionScope, "projection-step")
      expect(events).toHaveLength(2)
      expect(events?.map(event => event.type)).toEqual(["item.completed", "item.completed"])
      expect(events?.map(event => event.activityPayloadClosed)).toEqual([true, false])
      const loadedActivity = (id: string) => ({ id, stepId: "projection-step", taskId: projectionScope.rootTaskId,
        type: "subagent_activity", status: "completed", phase: "commentary", revision: 0,
        content: { operation: "list_subagents", data: { count: 2 } } })
      const proofInput = { stepItems: projected ?? [], loadedItems: [loadedActivity("valid"), loadedActivity("valid-event-bad-payload")],
        events: events ?? [], scope: projectionScope, stepId: "projection-step" }
      expect(proveInteractiveDiscoveryListActivity({ ...proofInput, callId: "call-good",
        toolStartEvent: { sequence: "1" }, toolDoneEvent: { sequence: "3" } })).toMatchObject({ itemId: "valid" })
      expect(proveInteractiveDiscoveryListActivity({ ...proofInput, callId: "call-bad",
        toolStartEvent: { sequence: "4" }, toolDoneEvent: { sequence: "6" } })).toBe("tool_batch_activity_event_rejected")
      const afterRejectedEvent = await projectionClient.query<{ status: string; terminalEventCount: string }>(`SELECT step."status",
          (SELECT COUNT(*)::text FROM "agent_events" AS event WHERE event."turnId"=step."turnId"
            AND event."taskId"=step."taskId" AND event."type" IN ('step.completed','model.completed')) AS "terminalEventCount"
        FROM "agent_steps" AS step WHERE step."id"='projection-step'`)
      expect(afterRejectedEvent.rows).toEqual([{ status: "streaming", terminalEventCount: "0" }])
      const completionPayloads = [
        { id: "completion-omitted-error", itemId: "completion-omitted-error-item", payload: `{"toolCallId":"projection-call-omitted","toolName":"jobs.search","status":"completed","taskId":"${projectionScope.rootTaskId}"}` },
        { id: "completion-explicit-null-error", itemId: "completion-explicit-null-error-item", payload: `{"toolCallId":"projection-call-null","toolName":"jobs.search","status":"completed","errorCode":null,"taskId":"${projectionScope.rootTaskId}"}` },
      ] as const
      for (const completion of completionPayloads) {
        await projectionClient.query(`INSERT INTO "agent_items" VALUES ($1, $2, $3, $4, $5, 'tool_call', 'completed',
          NULL, 1, '{}'::jsonb, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
        [completion.itemId, projectionScope.sessionId, projectionScope.turnId, "projection-step", projectionScope.rootTaskId])
        await projectionClient.query(`INSERT INTO "agent_events" VALUES ($1, 'tool_call.completed', 'orchestrator', $2, $3, $4, $5,
          $6, NULL, $7, $8, $9::jsonb)`, [completion.id, projectionScope.sessionId, projectionScope.turnId,
          projectionScope.rootTaskId, completion.id === "completion-omitted-error" ? 6 : 7, "projection-step",
          completion.itemId, `turn:${projectionScope.turnId}:event:tool-finished:${completion.id}`, completion.payload])
      }
      const completionEvents = await readInteractiveDiscoveryStepCausalEvents(projectionClient, projectionScope, "projection-step")
      expect(completionEvents).toHaveLength(4)
      expect(completionEvents?.filter(event => event.type === "tool_call.completed")).toHaveLength(2)
      const omittedErrorCode = completionEvents?.find(event => event.id === "completion-omitted-error")
      expect(omittedErrorCode).toMatchObject({ type: "tool_call.completed", eventItemType: "tool_call", toolCompletionPayloadClosed: false,
        toolCompletionPayload: { errorCode: null } })
      const explicitNullErrorCode = completionEvents?.find(event => event.id === "completion-explicit-null-error")
      expect(explicitNullErrorCode).toMatchObject({ type: "tool_call.completed", eventItemType: "tool_call", toolCompletionPayloadClosed: true,
        toolCompletionPayload: { errorCode: null } })
    } finally {
      await projectionClient.query("ROLLBACK")
      projectionClient.release()
    }

    const suffix = randomUUID(), userId = `completed-discovery-owner-${suffix}`, sessionId = `completed-discovery-session-${suffix}`
    const objective = "Discover and shortlist relevant jobs from my saved job inventory, using target roles and locations when configured."
    const commands = await createStartCommand()
    const queued: TurnJobPayload[] = []
    const queue = { add: async (_name: string, payload: TurnJobPayload) => { queued.push(payload) }, getJobState: async () => "unknown" as const }
    let first: Child | undefined, second: Child | undefined, fixtureCreated = false
    let diagnosticScope: { userId: string; sessionId: string; turnId: string; rootTaskId: string; stepId: string } | undefined
    let phase = "user_row_write"
    try {
      await pool.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`,
        [userId, `${userId}@example.invalid`])
      fixtureCreated = true
      phase = "session_row_write"
      await pool.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
        VALUES ($1, $2, $3, 'running', 'test', CURRENT_TIMESTAMP)`, [sessionId, userId, objective])
      phase = "start_command"
      const started = await commands.discoveryStart.start({ sessionId, userId, clientMessageId: `completed-discovery-${suffix}`,
        source: "user", content: [{ type: "text", text: objective }], intent: { kind: "interactive_discovery_shortlist", version: 1 } })
      if (started.disposition !== "started") throw new Error("Interactive discovery fixture was not started")
      phase = "start_readback"
      const beforeEnsure = await pool.query<{ rootTaskId: string | null }>(`SELECT "rootTaskId" FROM "agent_turns"
        WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3`, [started.turnId, sessionId, userId])
      expect(beforeEnsure.rows).toEqual([{ rootTaskId: null }])

      const leaseMs = 15_000, heartbeatMs = 30_000
      phase = "initial_dispatch"
      const initial = await recoverTurnQueue(pool, queue, `completed-discovery-worker-a-${suffix}`)
      expect(initial.dispatched).toBe(1)
      const originalJob = queued.shift()
      if (!originalJob || originalJob.turnId !== started.turnId || originalJob.sessionId !== sessionId) {
        throw new Error("Initial discovery Turn dispatch is unavailable")
      }
      phase = "first_worker_durable_batch"
      first = startProcess("start-completed-tools", { payload: originalJob, leaseMs, heartbeatMs })
      await waitForLine(first, "TOOL_BATCH_DURABLE_BEFORE_STEP_CLOSE", 30_000)
      phase = "cut_readback"
      const cut = await pool.query<{ rootTaskId: string; stepId: string; stepStatus: string; finishReason: string | null;
        inputTokens: number; outputTokens: number; cost: number; starts: string; completions: string; usages: string;
        callItems: string; resultItems: string; callRevision: number; resultRevision: number; callCompletionEvents: string;
        resultCompletionEvents: string; activityItems: string;
        activityRevision: number | null; activityEvents: string; stepClosures: string }>(`SELECT turn."rootTaskId", step."id" AS "stepId", step."status" AS "stepStatus",
          step."finishReason", step."inputTokens", step."outputTokens", step."estimatedCostUsd"::double precision AS "cost",
          (SELECT COUNT(*)::text FROM "agent_events" WHERE "turnId"=$2 AND "taskId"=step."taskId" AND "correlationId"=step."id" AND "type"='model.started') AS "starts",
          (SELECT COUNT(*)::text FROM "agent_events" WHERE "turnId"=$2 AND "taskId"=step."taskId" AND "correlationId"=step."id" AND "type"='model.completed') AS "completions",
          (SELECT COUNT(*)::text FROM "agent_events" WHERE "turnId"=$2 AND "taskId"=step."taskId" AND "correlationId"=step."id" AND "type"='model.usage') AS "usages",
          (SELECT COUNT(*)::text FROM "agent_items" WHERE "turnId"=$2 AND "taskId"=step."taskId" AND "stepId"=step."id" AND "type"='tool_call' AND "status"='completed') AS "callItems",
          (SELECT COUNT(*)::text FROM "agent_items" WHERE "turnId"=$2 AND "taskId"=step."taskId" AND "stepId"=step."id" AND "type"='tool_result' AND "status"='completed') AS "resultItems",
          (SELECT MIN("revision") FROM "agent_items" WHERE "turnId"=$2 AND "taskId"=step."taskId" AND "stepId"=step."id" AND "type"='tool_call' AND "status"='completed') AS "callRevision",
          (SELECT MIN("revision") FROM "agent_items" WHERE "turnId"=$2 AND "taskId"=step."taskId" AND "stepId"=step."id" AND "type"='tool_result' AND "status"='completed') AS "resultRevision",
          (SELECT COUNT(*)::text FROM "agent_items" AS item
            JOIN "agent_events" AS item_start ON item_start."sessionId"=item."sessionId" AND item_start."turnId"=item."turnId"
              AND item_start."taskId"=item."taskId" AND item_start."itemId"=item."id" AND item_start."type"='item.started'
              AND item_start."actor"='orchestrator' AND item_start."correlationId"=item."stepId"
              AND item_start."idempotencyKey"=('turn:' || item."turnId" || ':event:item-started:' || item."id")
            JOIN "agent_events" AS tool_start ON tool_start."sessionId"=item."sessionId" AND tool_start."turnId"=item."turnId"
              AND tool_start."taskId"=item."taskId" AND tool_start."itemId"=item."id" AND tool_start."type"='tool_call.started'
              AND tool_start."actor"='orchestrator' AND tool_start."correlationId"=(item."content"->>'toolCallId')
              AND tool_start."causationId"=item_start."id"
              AND tool_start."idempotencyKey"=('turn:' || item."turnId" || ':event:tool-started:' || (item."content"->>'toolCallId'))
            JOIN "agent_events" AS event ON event."sessionId"=item."sessionId" AND event."turnId"=item."turnId"
              AND event."taskId"=item."taskId" AND event."itemId"=item."id" AND event."type"='item.completed'
              AND event."actor"='orchestrator' AND event."correlationId"=item."id" AND event."causationId"=tool_start."id"
              AND event."sequence">tool_start."sequence"
              AND event."idempotencyKey"=('turn:' || item."turnId" || ':event:tool-call-completed:' || (item."content"->>'toolCallId') || ':' || item."id" || ':1')
            WHERE item."sessionId"=step."sessionId" AND item."turnId"=step."turnId" AND item."taskId"=step."taskId" AND item."stepId"=step."id"
              AND item."type"='tool_call' AND item."status"='completed' AND item."revision"=1
              AND item_start."sequence"<tool_start."sequence" AND tool_start."sequence"<event."sequence") AS "callCompletionEvents",
          (SELECT COUNT(*)::text FROM "agent_items" AS item
            JOIN "agent_items" AS call_item ON call_item."sessionId"=item."sessionId" AND call_item."turnId"=item."turnId"
              AND call_item."taskId"=item."taskId" AND call_item."stepId"=item."stepId" AND call_item."type"='tool_call'
              AND call_item."status"='completed' AND call_item."revision"=1
              AND call_item."content"->>'toolCallId'=item."content"->>'toolCallId'
            JOIN "agent_events" AS call_start ON call_start."sessionId"=call_item."sessionId" AND call_start."turnId"=call_item."turnId"
              AND call_start."taskId"=call_item."taskId" AND call_start."itemId"=call_item."id" AND call_start."type"='item.started'
              AND call_start."actor"='orchestrator' AND call_start."correlationId"=call_item."stepId"
              AND call_start."idempotencyKey"=('turn:' || call_item."turnId" || ':event:item-started:' || call_item."id")
            JOIN "agent_events" AS tool_start ON tool_start."sessionId"=call_item."sessionId" AND tool_start."turnId"=call_item."turnId"
              AND tool_start."taskId"=call_item."taskId" AND tool_start."itemId"=call_item."id" AND tool_start."type"='tool_call.started'
              AND tool_start."actor"='orchestrator' AND tool_start."correlationId"=(call_item."content"->>'toolCallId')
              AND tool_start."causationId"=call_start."id"
              AND tool_start."idempotencyKey"=('turn:' || call_item."turnId" || ':event:tool-started:' || (call_item."content"->>'toolCallId'))
            JOIN "agent_events" AS call_done ON call_done."sessionId"=call_item."sessionId" AND call_done."turnId"=call_item."turnId"
              AND call_done."taskId"=call_item."taskId" AND call_done."itemId"=call_item."id" AND call_done."type"='item.completed'
              AND call_done."actor"='orchestrator' AND call_done."correlationId"=call_item."id" AND call_done."causationId"=tool_start."id"
              AND call_done."idempotencyKey"=('turn:' || call_item."turnId" || ':event:tool-call-completed:' || (call_item."content"->>'toolCallId') || ':' || call_item."id" || ':1')
            JOIN "agent_events" AS tool_done ON tool_done."sessionId"=call_item."sessionId" AND tool_done."turnId"=call_item."turnId"
              AND tool_done."taskId"=call_item."taskId" AND tool_done."itemId"=call_item."id" AND tool_done."type"='tool_call.completed'
              AND tool_done."actor"='orchestrator' AND tool_done."correlationId"=(call_item."content"->>'toolCallId')
              AND tool_done."causationId"=call_done."id"
              AND tool_done."idempotencyKey"=('turn:' || call_item."turnId" || ':event:tool-finished:' || (call_item."content"->>'toolCallId'))
            JOIN "agent_events" AS item_start ON item_start."sessionId"=item."sessionId" AND item_start."turnId"=item."turnId"
              AND item_start."taskId"=item."taskId" AND item_start."itemId"=item."id" AND item_start."type"='item.started'
              AND item_start."actor"='orchestrator' AND item_start."correlationId"=item."stepId" AND item_start."causationId"=tool_done."id"
              AND item_start."idempotencyKey"=('turn:' || item."turnId" || ':event:item-started:' || item."id")
            JOIN "agent_events" AS event ON event."sessionId"=item."sessionId" AND event."turnId"=item."turnId"
              AND event."taskId"=item."taskId" AND event."itemId"=item."id" AND event."type"='item.completed'
              AND event."actor"='orchestrator' AND event."correlationId"=item."id" AND event."causationId"=item_start."id"
              AND event."sequence">item_start."sequence"
              AND event."idempotencyKey"=('turn:' || item."turnId" || ':event:tool-result-completed:' || (item."content"->>'toolCallId') || ':' || item."id" || ':1')
            WHERE item."sessionId"=step."sessionId" AND item."turnId"=step."turnId" AND item."taskId"=step."taskId" AND item."stepId"=step."id"
              AND item."type"='tool_result' AND item."status"='completed' AND item."revision"=1
              AND call_start."sequence"<tool_start."sequence" AND tool_start."sequence"<call_done."sequence"
              AND call_done."sequence"<tool_done."sequence" AND tool_done."sequence"<item_start."sequence"
              AND item_start."sequence"<event."sequence") AS "resultCompletionEvents",
          (SELECT COUNT(*)::text FROM "agent_items" WHERE "turnId"=$2 AND "taskId"=step."taskId" AND "stepId"=step."id" AND "type"='subagent_activity' AND "status"='completed') AS "activityItems",
          (SELECT MIN("revision") FROM "agent_items" WHERE "turnId"=$2 AND "taskId"=step."taskId" AND "stepId"=step."id" AND "type"='subagent_activity' AND "status"='completed') AS "activityRevision",
          (SELECT COUNT(*)::text FROM "agent_events" AS activity_event JOIN "agent_items" AS activity_item
            ON activity_item."id"=activity_event."itemId" AND activity_item."sessionId"=activity_event."sessionId"
              AND activity_item."turnId"=activity_event."turnId" AND activity_item."taskId"=activity_event."taskId"
            WHERE activity_event."sessionId"=$1 AND activity_event."turnId"=$2 AND activity_event."taskId"=step."taskId"
              AND activity_item."stepId"=step."id" AND activity_item."type"='subagent_activity'
              AND activity_item."status"='completed' AND activity_item."phase"='commentary' AND activity_item."revision"=0
              AND activity_event."type"='item.completed' AND activity_event."actor"='tool'
              AND activity_event."correlationId"=activity_item."turnId" AND activity_event."causationId" IS NULL
              AND activity_event."idempotencyKey"=('coordination-activity:' || $1 || ':completed-discovery-list:list_subagents')) AS "activityEvents",
          (SELECT COUNT(*)::text FROM "agent_events" WHERE "turnId"=$2 AND "taskId"=step."taskId" AND "correlationId"=step."id" AND "type"='step.completed') AS "stepClosures"
        FROM "agent_turns" AS turn JOIN "agent_steps" AS step ON step."sessionId"=turn."sessionId" AND step."turnId"=turn."id"
          AND step."taskId"=turn."rootTaskId" WHERE turn."sessionId"=$1 AND turn."id"=$2 AND turn."userId"=$3`,
      [sessionId, started.turnId, userId])
      phase = "cut_assertions"
      expect(cut.rows).toHaveLength(1)
      const persisted = cut.rows[0]!
      diagnosticScope = { userId, sessionId, turnId: started.turnId, rootTaskId: persisted.rootTaskId, stepId: persisted.stepId }
      expect(persisted).toMatchObject({ rootTaskId: expect.any(String), stepStatus: "streaming", finishReason: null,
        inputTokens: 0, outputTokens: 0, cost: 0, starts: "1", completions: "1", usages: "1",
        callItems: "1", resultItems: "1", callRevision: 1, resultRevision: 1,
        callCompletionEvents: "1", resultCompletionEvents: "1",
        activityItems: "1", activityRevision: 0, activityEvents: "1", stepClosures: "0" })
      phase = "commentary_readback"
      const commentary = await pool.query<{ itemId: string; status: string; phase: string; revision: number; id: string; type: string;
        causationId: string | null; usageId: string; callStartCauseId: string | null }>(`SELECT item."id" AS "itemId", item."status", item."phase", item."revision",
          event."id", event."type", event."causationId",
          (SELECT usage_event."id" FROM "agent_events" AS usage_event WHERE usage_event."sessionId"=$1 AND usage_event."turnId"=$2 AND usage_event."taskId"=step."taskId"
            AND usage_event."correlationId"=step."id" AND usage_event."type"='model.usage') AS "usageId",
          (SELECT call_start."causationId" FROM "agent_events" AS call_start JOIN "agent_items" AS call_item
            ON call_item."id"=call_start."itemId" AND call_item."sessionId"=call_start."sessionId" AND call_item."turnId"=call_start."turnId"
            WHERE call_start."sessionId"=$1 AND call_start."turnId"=$2 AND call_start."taskId"=step."taskId"
              AND call_item."stepId"=step."id" AND call_item."type"='tool_call' AND call_start."type"='item.started') AS "callStartCauseId"
        FROM "agent_steps" AS step JOIN "agent_items" AS item ON item."sessionId"=step."sessionId" AND item."turnId"=step."turnId"
          AND item."taskId"=step."taskId" AND item."stepId"=step."id"
        JOIN "agent_events" AS event ON event."sessionId"=item."sessionId" AND event."turnId"=item."turnId" AND event."itemId"=item."id"
        WHERE step."sessionId"=$1 AND step."turnId"=$2 AND step."taskId"=$3 AND step."id"=$4
          AND item."type"='agent_message' AND item."phase"='commentary' AND item."status"='completed' AND item."revision"=2
          AND event."type" IN ('item.started', 'item.delta', 'item.completed') ORDER BY event."sequence" ASC`,
      [sessionId, started.turnId, persisted.rootTaskId, persisted.stepId])
      phase = "commentary_assertions"
      expect(commentary.rows).toHaveLength(3)
      expect(commentary.rows.map(row => row.type)).toEqual(["item.started", "item.delta", "item.completed"])
      expect(commentary.rows.every(row => row.itemId === commentary.rows[0]!.itemId && row.status === "completed" && row.phase === "commentary" && row.revision === 2)).toBe(true)
      expect(commentary.rows[0]!.causationId).toBe(commentary.rows[0]!.usageId)
      expect(commentary.rows[1]!.causationId).toBe(commentary.rows[0]!.id)
      expect(commentary.rows[2]!.causationId).toBe(commentary.rows[1]!.id)
      expect(commentary.rows[0]!.callStartCauseId).toBe(commentary.rows[2]!.id)
      phase = "binding_readback"
      const binding = await pool.query<{ count: string }>(`SELECT COUNT(*)::text AS "count" FROM "agent_outbox"
        WHERE "aggregateId"=$1 AND "topic"='agent.private.step-context-binding.v1'
          AND "payload"->>'userId'=$2 AND "payload"->>'turnId'=$3 AND "payload"->>'rootTaskId'=$4 AND "payload"->>'stepId'=$5`,
      [sessionId, userId, started.turnId, persisted.rootTaskId, persisted.stepId])
      phase = "binding_assertions"
      expect(binding.rows).toEqual([{ count: "1" }])

      phase = "worker_one_kill"
      first.kill("SIGKILL")
      await waitForExit(first, 10_000, "initial-worker-kill")
      phase = "lease_expiry"
      await waitForExpiry(pool, started.turnId)
      phase = "recovery_dispatch"
      const reclaimed = await recoverTurnQueue(pool, queue, `completed-discovery-worker-b-${suffix}`)
      expect(reclaimed).toMatchObject({ reclaimed: 1, dispatched: 1 })
      const recoveryJob = queued.shift()
      if (!recoveryJob || recoveryJob.turnId !== started.turnId || recoveryJob.sessionId !== sessionId) {
        throw new Error("Reclaimed discovery Turn dispatch is unavailable")
      }
      phase = "recovery_worker_start"
      second = startProcess("recover-completed-tools", { payload: recoveryJob, leaseMs, heartbeatMs })
      await waitForLine(second, "RESTORED_TOOL_RESULT_IN_MODEL_CONTEXT", 30_000)
      phase = "restored_step_readback"
      const resumed = await pool.query<{ id: string; ordinal: number; status: string; finishReason: string | null;
        inputTokens: number; outputTokens: number; cost: number }>(`SELECT "id", "ordinal", "status", "finishReason", "inputTokens", "outputTokens", "estimatedCostUsd"::double precision AS "cost"
        FROM "agent_steps" WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3 ORDER BY "ordinal" ASC`,
      [sessionId, started.turnId, persisted.rootTaskId])
      expect(resumed.rows).toHaveLength(2)
      expect(resumed.rows[0]).toMatchObject({ id: persisted.stepId, ordinal: 0, status: "completed", finishReason: "tool_calls",
        inputTokens: 17, outputTokens: 5, cost: 0.003 })
      expect(resumed.rows[1]).toMatchObject({ ordinal: 1, status: "streaming" })
      phase = "completion_event_readback"
      const evidence = await pool.query<{ type: string; count: string; canonicalCount: string; mirrorCount: string }>(`SELECT "type", COUNT(*)::text AS "count",
          COUNT(*) FILTER (WHERE ("type"='tool_call.started' AND "idempotencyKey"=('turn:' || $2 || ':event:tool-started:' || $4))
            OR ("type"='tool_call.completed' AND "idempotencyKey"=('turn:' || $2 || ':event:tool-finished:' || $4)))::text AS "canonicalCount",
          COUNT(*) FILTER (WHERE ("type"='tool_call.started' AND left("idempotencyKey", length('turn:' || $3 || ':tool-lifecycle:' || $4 || ':started:'))
              = 'turn:' || $3 || ':tool-lifecycle:' || $4 || ':started:')
            OR ("type"='tool_call.completed' AND left("idempotencyKey", length('turn:' || $3 || ':tool-lifecycle:' || $4 || ':completed:'))
              = 'turn:' || $3 || ':tool-lifecycle:' || $4 || ':completed:'))::text AS "mirrorCount"
        FROM "agent_events"
        WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3
          AND "type" IN ('model.started', 'model.completed', 'model.usage', 'tool_call.started', 'tool_call.completed', 'tool_call.failed', 'step.completed', 'agent.plan.provider_result_unknown_receipt')
        GROUP BY "type" ORDER BY "type"`, [sessionId, started.turnId, persisted.rootTaskId, "completed-discovery-list"])
      const counts = Object.fromEntries(evidence.rows.map(row => [row.type, row.count]))
      expect(counts).toMatchObject({ "model.started": "2", "model.completed": "1", "model.usage": "1",
        "tool_call.started": "2", "tool_call.completed": "2", "step.completed": "1" })
      expect(Object.fromEntries(evidence.rows.filter(row => row.type === "tool_call.started" || row.type === "tool_call.completed")
        .map(row => [row.type, { count: row.count, canonicalCount: row.canonicalCount, mirrorCount: row.mirrorCount }]))).toEqual({
        "tool_call.started": { count: "2", canonicalCount: "1", mirrorCount: "1" },
        "tool_call.completed": { count: "2", canonicalCount: "1", mirrorCount: "1" },
      })
      expect(counts["tool_call.failed"]).toBeUndefined()
      expect(counts["agent.plan.provider_result_unknown_receipt"]).toBeUndefined()
      phase = "step_close_readback"
      const close = await pool.query<{ causationId: string | null; payload: unknown }>(`SELECT "causationId", "payload" FROM "agent_events"
        WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3 AND "type"='step.completed' AND "correlationId"=$4`,
      [sessionId, started.turnId, persisted.rootTaskId, persisted.stepId])
      const resultEvent = await pool.query<{ id: string }>(`SELECT event."id" FROM "agent_events" AS event JOIN "agent_items" AS item
        ON item."id"=event."itemId" AND item."sessionId"=event."sessionId" AND item."turnId"=event."turnId"
        WHERE event."sessionId"=$1 AND event."turnId"=$2 AND item."stepId"=$3 AND item."type"='tool_result'
          AND event."type"='item.completed' AND event."correlationId"=item."id"`, [sessionId, started.turnId, persisted.stepId])
      expect(resultEvent.rows).toHaveLength(1)
      expect(close.rows).toEqual([{ causationId: resultEvent.rows[0]!.id,
        payload: { stepId: persisted.stepId, status: "completed", toolCallCount: 1, taskId: persisted.rootTaskId } }])
      phase = "queue_empty"
      expect(queued).toHaveLength(0)
      phase = "recovery_worker_stop"
      second.kill("SIGKILL")
      await waitForExit(second, 10_000, "recovery-worker-terminalized")
    } catch (error) {
      if (process.env.CI === "true") {
        const diagnostic = completedBatchFailureDiagnostic(phase, error, first, second)
        const toolStarts = phase === "recovery_worker_start" && diagnosticScope
          ? await readCompletedToolStartCounts(pool, diagnosticScope) : { status: "not_applicable" }
        process.stdout.write(`P3_PROVIDER_UNKNOWN_TEST_FAILURE ${JSON.stringify({ ...diagnostic, persistedToolStarts: toolStarts })}\n`)
      }
      throw error
    } finally {
      first?.kill("SIGKILL")
      second?.kill("SIGKILL")
      const childrenStopped = await Promise.all([first, second].filter((child): child is Child => !!child)
        .map(child => waitForExit(child, 5_000, "test-cleanup").then(() => true, () => false)))
      await commands.prisma.$disconnect()
      if (fixtureCreated && childrenStopped.every(Boolean)) {
        await pool.query(`DELETE FROM "agent_outbox" WHERE "aggregateId"=$1`, [sessionId])
        await pool.query(`DELETE FROM "User" WHERE "id"=$1`, [userId])
      }
    }
  }, 120_000)
})
