import { randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import { Pool, type QueryConfig } from "pg"
import { Redis } from "ioredis"
import { describe, expect, it, vi } from "vitest"
import type { HarnessModelRequest, ModelAdapter } from "@jobcopilot/agent-model"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import type { ProductionAgentFlags } from "../production-agent-flags.js"
import type { ProductionWorkerBootstrap } from "../../queue/production-bootstrap.js"
import { TASK_GRAPH_TEMPLATES } from "./task-graph-templates.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { ROLE_RESULT_SCHEMA } from "./role-results.js"
import { taskGraphItemId } from "./task-graph-snapshot.js"

const PG_URL = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"
const REDIS_URL = "redis://127.0.0.1:6379/15"
const objective = "Find and analyze one current software engineering role in Dublin"
type RootStage = "initial_plan" | "initial_wait" | "after_initial_wait" | "repair1_wait" | "after_repair1_wait"
  | "repair2_wait" | "after_repair2_wait" | "after_mixed_denial" | "fresh_wait" | "after_fresh_wait" | "final_repeat"
type InitialWaitDiagnosticStage = "not_entered" | "read_wait_receipt" | "validate_scout_task" | "verify_scout" | "read_graph"
  | "validate_analyst_dependency" | "read_pending_analyst" | "check_analyst_dispatch" | "prepare_repair_plan"
type AcceptancePhase = "service_probe" | "seed_user" | "objective_start" | "load_runtime" | "create_runtime"
  | "create_child_executor" | "create_bootstrap" | "wait_for_terminal" | "verify_terminal" | "read_graph"
  | "read_children" | "read_child_receipts" | "read_dispatches" | "read_final_events" | "cleanup_bootstrap"
  | "cleanup_rows" | "cleanup_database" | "cleanup_redis" | "cleanup_test_state"
type RuntimeImportName = "canonical_turn_runtime" | "pg_task_graph_command_port" | "production_bootstrap"
  | "subagent_queue" | "turn_queue"
type RuntimeImportStatus = "not_started" | "loading" | "loaded" | "rejected"
const scoutVerification = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout",
  criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }] } as const
const independentScoutVerification = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout",
  criteria: [{ id: "independent-candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }] } as const
const initialAnalystVerification = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst",
  criteria: [{ id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } }] } as const
const analystVerification = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst",
  criteria: [
    { id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } },
    { id: "findings-from-scout", check: { kind: "findings_from_scout_dependency", dependencyNodeKey: "independent-scout" } },
  ] } as const
const profile = {
  provider: "fixture", model: "fixture-model", nativeTools: true, structuredOutput: true, streaming: true,
  continuationCursor: false, supportsParallelTools: false, supportsStreamingToolArgs: false,
  supportsReasoningSummary: false, supportsResponseContinuation: false, supportsProviderConversation: false,
  supportsBackgroundResponse: false, maxContextTokens: null, maxOutputTokens: 192, costClass: "low" as const,
}
const databaseUrl = process.env.AGENT_RUNTIME_PG_TEST_URL
const redisUrl = process.env.AGENT_TURN_REDIS_TEST_URL
const acceptanceRequested = process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true"
  || process.env.AGENT_TURN_REDIS_TEST_REQUIRED === "true"
const disposableServices = process.env.CI === "true" && databaseUrl === PG_URL && process.env.DATABASE_URL === PG_URL
  && redisUrl === REDIS_URL && process.env.REDIS_URL === REDIS_URL
  && process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE === "true" && process.env.AGENT_TURN_REDIS_TEST_DISPOSABLE === "true"
  && process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true" && process.env.AGENT_TURN_REDIS_TEST_REQUIRED === "true"
  && process.env.RUN_AGENT_TURN_REDIS_INTEGRATION === "1"
if (acceptanceRequested && !disposableServices) {
  throw new Error("Independent-wave acceptance requires disposable PostgreSQL and Redis")
}
const describeWithServices = disposableServices ? describe : describe.skip
const webRequire = createRequire(new URL("../../../../web/package.json", import.meta.url))

type Row = Record<string, unknown>
type Started = Readonly<{ turnId: string; disposition: string }>
type ObjectiveStartService = Readonly<{ start(command: Readonly<{
  sessionId: string; userId: string; clientMessageId: string; source: "user"; objective: string
  content: readonly { type: "text"; text: string }[]
  verificationRequirements: Readonly<{ schemaVersion: "agent-harness.v2.objective-requirements.v1"; requirements: readonly unknown[] }>
}>): Promise<Started> }>
type PrismaHandle = Readonly<{ $disconnect(): Promise<void> }>

function record(value: unknown): Row | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try { const prototype = Object.getPrototypeOf(value); return prototype === Object.prototype || prototype === null ? value as Row : null }
  catch { return null }
}
function waitVerificationReport(value: unknown): Row | null {
  const task = record(value), result = record(task?.result)
  return record(task?.taskGraphVerificationReport ?? task?.verificationReport ?? result?.taskGraphVerificationReport)
}
function assertWaitVerificationReportProjections(): void {
  const report = { status: "failed", reasonCode: "criterion_not_met", criteria: [
    { criterionId: "candidate-count", status: "failed", reasonCode: "criterion_not_met" },
  ], evidenceDigest: "a".repeat(64), resultDigest: "b".repeat(64) }

  expect(waitVerificationReport({ status: "failed", result: { taskGraphVerificationReport: report } })).toEqual(report)
  expect(waitVerificationReport({ status: "failed", verificationReport: report })).toEqual(report)
}
function latestPair(request: HarnessModelRequest, callId: string): Readonly<{ name: string; input: unknown; result: unknown; isError: boolean }> | null {
  let use: { name: string; input: unknown } | undefined
  let result: { content: string; isError: boolean } | undefined
  for (const message of request.messages) for (const part of message.content) {
    if (message.role === "assistant" && part.type === "tool_use" && part.id === callId) use = { name: part.name, input: part.input }
    if (part.type === "tool_result" && part.toolUseId === callId && typeof part.content === "string") {
      result = { content: part.content, isError: part.isError === true }
    }
  }
  if (!use || !result) return null
  try { return { ...use, result: JSON.parse(result.content) as unknown, isError: result.isError } } catch { return null }
}
function graphFromRequest(request: HarnessModelRequest): Row | null {
  for (let mi = request.messages.length - 1; mi >= 0; mi -= 1) {
    const parts = request.messages[mi]!.content
    for (let pi = parts.length - 1; pi >= 0; pi -= 1) {
      const part = parts[pi]!
      if (part.type !== "text" || !part.text.includes('"kind":"task_graph_current"')) continue
      try { return record(JSON.parse(part.text.slice(part.text.indexOf("\n") + 1)) as unknown) } catch { return null }
    }
  }
  return null
}
function acceptedPlan(request: HarnessModelRequest, callId: string): Readonly<{ revision: number; nodes: readonly Row[] }> {
  const pair = latestPair(request, callId), output = record(pair?.result)
  if (!pair || pair.name !== "agent.plan" || pair.isError || output?.status !== "accepted"
    || !Number.isSafeInteger(output.revision) || !Array.isArray(output.nodes)) throw new Error("Expected accepted durable plan receipt")
  const nodes = output.nodes.map(record)
  if (nodes.some(node => !node)) throw new Error("Plan receipt included malformed nodes")
  return { revision: output.revision as number, nodes: nodes as Row[] }
}
function taskIdsByKey(nodes: readonly Row[], keys: readonly string[]): string[] {
  const ids = keys.map(key => {
    const node = nodes.find(item => item.key === key)
    return typeof node?.taskId === "string" ? node.taskId : ""
  })
  if (ids.some(id => !id)) throw new Error("Plan receipt omitted a required task identity")
  return ids
}
function waitResult(request: HarnessModelRequest, callId: string): Row {
  const pair = latestPair(request, callId), receipt = record(pair?.result)
  if (!pair || pair.name !== "agent.wait" || pair.isError || !receipt || typeof receipt.waitId !== "string") {
    throw new Error("Root did not receive its durable Wait receipt")
  }
  if (receipt.status === "ready") return receipt
  const resolved = latestPair(request, `wait:${receipt.waitId}`), outcome = record(resolved?.result)
  if (!resolved || resolved.isError || !outcome || outcome.status !== "ready") throw new Error("Root did not receive the resolved durable Wait outcome")
  return outcome
}
function dependencyContext(request: HarnessModelRequest): Row {
  const marker = "[harness context layer=profile trust=UNTRUSTED_DATA source=subagent-task]\n"
  const blocks = request.messages.flatMap(message => message.content.flatMap(part => {
    const text = record(part)?.text
    return typeof text === "string" && text.startsWith(marker) ? [text.slice(marker.length)] : []
  }))
  if (blocks.length !== 1) throw new Error("Analyst request omitted its actual dependency context")
  const context = record(record(JSON.parse(blocks[0] ?? "null"))?.context)
  const dependency = record(context?.taskGraphDependencyResults)
  if (dependency?.schemaVersion !== "agent-harness.v2.task-graph.dependency-evidence" || !Array.isArray(dependency.items)) {
    throw new Error("Analyst request omitted the typed dependency evidence")
  }
  return dependency
}
function waitForTerminal(pool: Pool, turnId: string, timeoutMs = 110_000): Promise<Row> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const poll = async () => {
      if (Date.now() >= deadline) { reject(new Error("Independent-wave Root did not reach a terminal state")); return }
      try {
        const query = {
          text: "SELECT \"status\", \"finalResponse\", \"error\" FROM \"agent_turns\" WHERE \"id\" = $1",
          values: [turnId], query_timeout: 5_000,
        }
        const result = await pool.query<{ status: string; finalResponse: unknown; error: string | null }>(query)
        const row = result.rows[0]
        if (row && ["completed", "failed", "interrupted", "cancelled"].includes(row.status)) { resolve(row as unknown as Row); return }
        if (Date.now() >= deadline) { reject(new Error("Independent-wave Root did not reach a terminal state")); return }
        setTimeout(() => { void poll() }, 50)
      } catch (error) { reject(error) }
    }
    void poll()
  })
}

const ROOT_DIAGNOSTIC_STATUSES = new Set(["queued", "running", "streaming", "waiting_for_user", "waiting_for_approval", "waiting_for_dependency", "completed", "failed", "interrupted", "cancelled"])
const ROOT_DIAGNOSTIC_STEP_STATUSES = new Set([
  "queued", "streaming", "waiting_for_tool", "waiting_for_approval", "waiting_for_user", "completed", "failed", "interrupted",
])
const ROOT_DIAGNOSTIC_FINISH_REASONS = new Set(["stop", "tool_calls", "length", "error"])
const ROOT_DIAGNOSTIC_TOOL_NAMES = new Set(["agent.plan", "agent.wait"])
const ROOT_WAIT_TOOL_NAMES = new Set(["agent.wait"])
const ROOT_DIAGNOSTIC_RESULT_STATUSES = new Set(["accepted", "duplicate", "rejected", "ready", "waiting", "timed_out", "failed", "error"])
const ROOT_DIAGNOSTIC_ERROR_CODES = new Set([
  "task_graph_plan_invalid", "task_graph_repair_retry_exhausted", "tool_execution_failed", "tool_result_storage_failed",
  "tool_result_replay_uncertain", "model_output_invalid", "model_unavailable", "runtime_error", "lease_lost",
  "turn_dispatch_failed", "context_overflow", "turn_failed", "no_progress", "task_graph_verification_unverified",
  "task_graph_objective_coverage_incomplete",
])
const ROOT_DIAGNOSTIC_EVENTS = ["model.started", "model.completed", "tool_call.started", "tool_call.completed",
  "tool_call.failed", "step.started", "step.completed", "turn.failed"] as const
const ROOT_DIAGNOSTIC_QUERY_TIMEOUT_MS = 2_000
const ROOT_DIAGNOSTIC_ITEM_CONTENT_MAX_BYTES = 2_048
const GRAPH_DIAGNOSTIC_KINDS = new Set(["proposal", "lifecycle"])
const GRAPH_DIAGNOSTIC_OUTER_TYPES = new Set(["item.started", "item.delta", "task_graph.lifecycle"])
const GRAPH_DIAGNOSTIC_LIFECYCLE_TYPES = new Set([
  "task.started", "task.queued", "task.gate_choice_resumed", "task.waiting", "task.waiting_for_user",
  "task.retrying", "task.completed", "task.failed", "task.interrupted", "task.cancelled", "task.closed",
])
const GRAPH_DIAGNOSTIC_NODE_KEYS = ["original-scout", "original-analyst", "repair-one", "repair-two",
  "independent-scout", "independent-analyst"] as const
const GRAPH_DIAGNOSTIC_NODE_KEY_SET: ReadonlySet<string> = new Set(GRAPH_DIAGNOSTIC_NODE_KEYS)
const GRAPH_DIAGNOSTIC_EVENT_LIMIT = 24
const ROOT_DIAGNOSTIC_TERMINAL_ERRORS = new Map([
  ["Expected accepted durable plan receipt", "scripted_plan_receipt_invalid"],
  ["Initial Scout did not durably fail", "scripted_initial_wait_invalid"],
  ["Root model request escaped its exact synthetic Turn scope", "synthetic_scope_mismatch"],
])
const INITIAL_WAIT_DIAGNOSTIC_STAGES = new Set([
  "not_entered", "read_wait_receipt", "validate_scout_task", "verify_scout", "read_graph",
  "validate_analyst_dependency", "read_pending_analyst", "check_analyst_dispatch", "prepare_repair_plan",
])
type ChildDiagnosticNodeKey = "original-scout" | "independent-scout" | "independent-analyst"
const INITIAL_SCOUT_DIAGNOSTIC_NODE_KEYS = ["original-scout"] as const
const FRESH_WAIT_DIAGNOSTIC_STAGES = new Set([
  "read_wait", "inspect_wait", "read_graph", "validate_wait", "verify_scout", "verify_analyst",
  "verify_projected_graph", "complete",
])
const FRESH_ANALYST_STREAM_STAGES = new Set([
  "not_started", "request_scope_check", "request_scope_rejected", "round_started", "dependency_context_read", "dependency_context_ready",
  "dependency_shape_check", "dependency_rejected", "dependency_verification_check", "dependency_verification_rejected",
  "tool_contract_check", "tool_unavailable", "jobs_get_requested", "unexpected_round", "second_round_entered",
  "jobs_get_receipt_check", "jobs_get_receipt_rejected", "jobs_get_receipt_accepted",
  "final_payload_emitted", "final_completion_emitted",
])
const REPAIR_SCOUT_STREAM_STAGES = new Set([
  "not_started", "request_scope_check", "request_scope_rejected", "round_started", "search_tool_contract_check",
  "search_requested", "search_receipt_check", "search_receipt_rejected", "independent_job_check",
  "independent_job_rejected", "independent_job_accepted", "empty_result_validated",
  "result_payload_emitted", "completion_emitted", "unexpected_round",
])
const REPAIR_SCOUT_RECEIPT_STATES = new Set([
  "not_checked", "accepted", "missing_pair", "missing_tool_use", "missing_tool_result", "result_content_invalid",
  "result_parse_invalid", "wrong_tool", "tool_error", "page_mismatch", "has_more_invalid",
])
const FRESH_WAIT_DIAGNOSTIC_STATUSES = new Set([
  "queued", "running", "retrying", "waiting", "waiting_for_user", "completed", "failed", "interrupted", "cancelled", "closed",
])
const FRESH_WAIT_DIAGNOSTIC_ROLES = new Set(["scout", "analyst"])
const FRESH_WAIT_DIAGNOSTIC_RECEIPT_STATUSES = new Set(["ready", "waiting", "timed_out", "failed", "error"])
const FRESH_WAIT_DIAGNOSTIC_GRAPH_KINDS = new Set(["task_graph_current"])
const FRESH_CHILD_DIAGNOSTIC_NODE_KEYS = ["independent-scout", "independent-analyst"] as const
const FRESH_SCOUT_SCRIPT_FAILURE_CATEGORIES = new Set([
  "missing_search_tool", "search_receipt_invalid", "synthetic_job_missing", "unexpected_scout_round",
])
const FRESH_CHILD_DIAGNOSTIC_FAILURE_REASONS = new Set([
  ...ROOT_DIAGNOSTIC_ERROR_CODES, "budget_exhausted", "invalid_structured_result", "turn_execution_failed",
  "child_resume_unavailable", "child_resume_evidence_unavailable",
])
const FRESH_CHILD_DIAGNOSTIC_RESULT_STATUSES = new Set(["completed", "failed", "unverified", "waiting"])
const FRESH_CHILD_DIAGNOSTIC_VERIFICATION_STATUSES = new Set(["passed", "failed"])
const FRESH_CHILD_DIAGNOSTIC_VERIFICATION_REASONS = new Set(["criteria_met", "criterion_not_met", "result_invalid"])
const FRESH_CHILD_DIAGNOSTIC_EVENTS = ["model.started", "model.completed", "model.failed", "model.usage",
  "tool_call.started", "tool_call.completed", "tool_call.failed", "step.started", "step.completed", "step.failed"] as const
const FRESH_CHILD_DIAGNOSTIC_EVENT_LIMIT = 96
const FRESH_CHILD_DIAGNOSTIC_GRAPH_MAX_BYTES = 16_384
const AFTER_REPAIR2_WAIT_STAGE_STAGES = new Set([
  "read_wait", "inspect_wait", "read_graph", "validate_wait", "verify_repair", "validate_source",
  "read_denial_counts", "prepare_mixed_plan", "emit_mixed_plan",
])
const AFTER_REPAIR2_WAIT_STAGE_TASK_STATUSES = new Set([
  "queued", "running", "retrying", "waiting", "waiting_for_user", "completed", "failed", "interrupted", "cancelled", "closed",
])
const AFTER_REPAIR2_WAIT_STAGE_RECEIPT_STATUSES = new Set(["ready", "waiting", "timed_out", "failed", "error", "cancelled"])
const AFTER_REPAIR2_WAIT_STAGE_GRAPH_KINDS = new Set(["task_graph_current"])
const AFTER_REPAIR2_WAIT_STAGE_VERIFICATION_STATUSES = new Set(["passed", "failed"])
const AFTER_REPAIR2_WAIT_STAGE_VERIFICATION_REASONS = new Set(["criteria_met", "criterion_not_met"])
const REPAIR_WAIT_DIAGNOSTIC_PROJECTIONS = new Set([
  "task_result_taskGraphVerificationReport", "task_verificationReport", "task_taskGraphVerificationReport", "missing",
])
const REPAIR_WAIT_DIAGNOSTIC_REPORT_STATUSES = new Set(["passed", "failed"])
const REPAIR_WAIT_DIAGNOSTIC_REASONS = new Set(["criteria_met", "criterion_not_met"])
const REPAIR_WAIT_DIAGNOSTIC_CRITERION_STATUSES = new Set(["passed", "failed"])
const FRESH_WAIT_VERIFICATION_STATUSES = new Set(["passed", "failed", "unverified"])
const FRESH_WAIT_VERIFICATION_REASONS = new Set([
  "criteria_met", "criterion_not_met", "reported_score_below_minimum", "contract_invalid", "projection_invalid",
  "role_mismatch", "canonical_evidence_missing", "canonical_evidence_invalid", "canonical_evidence_ambiguous",
  "result_invalid", "result_ambiguous", "result_evidence_unbound", "repair_target_unresolved",
])
const FRESH_WAIT_VERIFIER_VERSIONS = new Set([
  "agent-harness.v2.task-graph-verifier.v1", "agent-harness.v2.task-graph-verifier.v2",
])
const FRESH_WAIT_FAILURE_REASONS = new Set([
  "task_graph_verification_failed", "task_graph_verification_unverified", "tool_execution_failed", "turn_execution_failed",
  "lease_lost", "attempt_limit_exhausted", "deadline_exceeded", "budget_exhausted", "invalid_structured_result",
])

function safeDiagnosticEnum(value: unknown, allowed: ReadonlySet<string>): string {
  return typeof value === "string" && allowed.has(value) ? value : value == null ? "missing" : "other"
}
function safeDiagnosticInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null
}
function safeDiagnosticDigestClass(value: unknown): string {
  if (value === null) return "null"
  if (typeof value !== "string") return value === undefined ? "missing" : "invalid"
  return /^[a-f0-9]{64}$/.test(value) ? "sha256" : "invalid"
}
function initialWaitDiagnosticStage(value: unknown): string {
  return safeDiagnosticEnum(value, INITIAL_WAIT_DIAGNOSTIC_STAGES)
}
function childTaskFailureProjection(nodeKey: ChildDiagnosticNodeKey, task: Row | undefined, steps: readonly Row[]) {
  const result = record(task?.result)
  const report = record(result?.taskGraphVerificationReport ?? result?.verificationReport)
  const expectedRole = nodeKey === "independent-analyst" ? "analyst" : "scout"
  return {
    taskRowPresent: task !== undefined,
    role: safeDiagnosticEnum(task?.role, FRESH_WAIT_DIAGNOSTIC_ROLES),
    roleMatchesNode: task ? task.role === expectedRole : null,
    status: safeDiagnosticEnum(task?.status, FRESH_WAIT_DIAGNOSTIC_STATUSES),
    failureReason: safeDiagnosticEnum(task?.failureReason, FRESH_CHILD_DIAGNOSTIC_FAILURE_REASONS),
    resultPresent: task?.result !== null && task?.result !== undefined,
    resultStatus: safeDiagnosticEnum(result?.status, FRESH_CHILD_DIAGNOSTIC_RESULT_STATUSES),
    structuredResultPresent: result !== null && Object.hasOwn(result, "structuredResult"),
    verificationReportPresent: report !== null,
    verificationStatus: safeDiagnosticEnum(report?.status, FRESH_CHILD_DIAGNOSTIC_VERIFICATION_STATUSES),
    verificationReason: safeDiagnosticEnum(report?.reasonCode, FRESH_CHILD_DIAGNOSTIC_VERIFICATION_REASONS),
    stepCount: Math.min(3, steps.length),
    steps: steps.slice(0, 3).map(step => ({
      status: safeDiagnosticEnum(step.status, ROOT_DIAGNOSTIC_STEP_STATUSES),
      errorCode: safeDiagnosticEnum(step.errorCode, ROOT_DIAGNOSTIC_ERROR_CODES),
      finishReason: safeDiagnosticEnum(step.finishReason, ROOT_DIAGNOSTIC_FINISH_REASONS),
    })),
  }
}
function freshWaitVerificationDiagnostic(result: unknown): Readonly<Record<string, unknown>> {
  const envelope = record(result), report = record(envelope?.taskGraphVerificationReport)
  const structured = record(envelope?.structuredResult)
  const criteria = Array.isArray(report?.criteria) ? report.criteria : []
  return {
    resultStatus: safeDiagnosticEnum(envelope?.status, FRESH_WAIT_DIAGNOSTIC_STATUSES),
    structuredResultPresent: structured !== null,
    structuredResultRole: safeDiagnosticEnum(structured?.role, FRESH_WAIT_DIAGNOSTIC_ROLES),
    structuredResultStatus: safeDiagnosticEnum(structured?.status, FRESH_WAIT_DIAGNOSTIC_STATUSES),
    reportPresent: report !== null,
    verifierVersion: safeDiagnosticEnum(report?.verifierVersion, FRESH_WAIT_VERIFIER_VERSIONS),
    verificationStatus: safeDiagnosticEnum(report?.status, FRESH_WAIT_VERIFICATION_STATUSES),
    verificationReason: safeDiagnosticEnum(report?.reasonCode, FRESH_WAIT_VERIFICATION_REASONS),
    criterionCount: Math.min(criteria.length, 8),
    criteriaTruncated: criteria.length > 8,
    criteria: criteria.slice(0, 8).map(value => {
      const criterion = record(value)
      return {
        status: safeDiagnosticEnum(criterion?.status, FRESH_WAIT_VERIFICATION_STATUSES),
        reason: safeDiagnosticEnum(criterion?.reasonCode, FRESH_WAIT_VERIFICATION_REASONS),
      }
    }),
    evidenceDigestClass: safeDiagnosticDigestClass(report?.evidenceDigest),
    resultDigestClass: safeDiagnosticDigestClass(report?.resultDigest),
  }
}
function graphEventShapeDiagnostic(rows: readonly Readonly<{
  type: string; taskId: string | null; body: Row | null
}>[], taskIds: ReadonlyMap<string, string>): Readonly<Record<string, unknown>> {
  const events = rows.slice(0, GRAPH_DIAGNOSTIC_EVENT_LIMIT).map((row, index) => {
    const body = record(row.body), graphEvent = record(body?.event)
    const nodeKey = safeDiagnosticEnum(graphEvent?.nodeKey, GRAPH_DIAGNOSTIC_NODE_KEY_SET)
    const matchingTaskKeys = GRAPH_DIAGNOSTIC_NODE_KEYS.filter(key => taskIds.get(key) === row.taskId)
    const graphTaskKey = matchingTaskKeys.length === 1 ? matchingTaskKeys[0]
      : matchingTaskKeys.length > 1 ? "ambiguous" : "not_graph_node"
    return {
      ordinal: index + 1,
      kind: safeDiagnosticEnum(body?.kind, GRAPH_DIAGNOSTIC_KINDS),
      outerType: safeDiagnosticEnum(row.type, GRAPH_DIAGNOSTIC_OUTER_TYPES),
      lifecycleType: safeDiagnosticEnum(graphEvent?.type, GRAPH_DIAGNOSTIC_LIFECYCLE_TYPES),
      nodeKey,
      graphTaskKey,
      taskIdMatchesNodeKey: nodeKey === "missing" || nodeKey === "other" ? null : graphTaskKey === nodeKey,
      revision: safeDiagnosticInteger(body?.revision),
      expectedRevision: safeDiagnosticInteger(graphEvent?.expectedRevision),
    }
  })
  return { eventCount: rows.length, reportedEventCount: events.length, truncated: rows.length > events.length, events }
}
function terminalErrorCategory(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) return "none"
  if (ROOT_DIAGNOSTIC_ERROR_CODES.has(value)) return `error_code:${value}`
  const known = ROOT_DIAGNOSTIC_TERMINAL_ERRORS.get(value)
  if (known) return known
  return "other"
}
async function rootTerminalFailureDiagnostic(pool: Pool, input: Readonly<{
  sessionId: string; turnId: string; rootTaskId: string; userId: string; rootStage: RootStage; terminal: Row
  freshScoutScriptFailureCategory?: string
}>): Promise<Readonly<Record<string, unknown>>> {
  try {
    const rootTaskQuery: QueryConfig<unknown[]> & { query_timeout: number } = {
      text: `SELECT task."status", task."failureReason" FROM "sub_agent_tasks" AS task
         JOIN "agent_sessions" AS session ON session."id" = task."sessionId"
         JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId"
         WHERE task."id" = $3 AND task."sessionId" = $1 AND task."turnId" = $2 AND task."rootTaskId" = $3
           AND turn."rootTaskId" = $3 AND task."id" = turn."rootTaskId"
           AND session."userId" = $4 AND turn."userId" = $4 LIMIT 1`,
      values: [input.sessionId, input.turnId, input.rootTaskId, input.userId],
      query_timeout: ROOT_DIAGNOSTIC_QUERY_TIMEOUT_MS,
    }
    const stepsQuery: QueryConfig<unknown[]> & { query_timeout: number } = {
      text: `SELECT step."status", step."errorCode", step."finishReason" FROM "agent_steps" AS step
         JOIN "agent_sessions" AS session ON session."id" = step."sessionId"
         JOIN "agent_turns" AS turn ON turn."id" = step."turnId" AND turn."sessionId" = step."sessionId"
         WHERE step."sessionId" = $1 AND step."turnId" = $2 AND step."taskId" = $3
           AND turn."rootTaskId" = $3 AND session."userId" = $4 AND turn."userId" = $4
         ORDER BY step."ordinal", step."attempt" LIMIT 16`,
      values: [input.sessionId, input.turnId, input.rootTaskId, input.userId],
      query_timeout: ROOT_DIAGNOSTIC_QUERY_TIMEOUT_MS,
    }
    const itemsQuery: QueryConfig<unknown[]> & { query_timeout: number } = {
      text: `SELECT item."type",
           CASE WHEN octet_length(item."content"::text) <= $5 THEN item."content" ELSE NULL END AS "content",
           octet_length(item."content"::text) > $5 AS "contentOversized"
         FROM "agent_items" AS item
         JOIN "agent_sessions" AS session ON session."id" = item."sessionId"
         JOIN "agent_turns" AS turn ON turn."id" = item."turnId" AND turn."sessionId" = item."sessionId"
         WHERE item."sessionId" = $1 AND item."turnId" = $2 AND item."taskId" = $3
           AND item."type" IN ('tool_call', 'tool_result') AND turn."rootTaskId" = $3
           AND session."userId" = $4 AND turn."userId" = $4
         ORDER BY item."createdAt", item."id" LIMIT 32`,
      values: [input.sessionId, input.turnId, input.rootTaskId, input.userId, ROOT_DIAGNOSTIC_ITEM_CONTENT_MAX_BYTES],
      query_timeout: ROOT_DIAGNOSTIC_QUERY_TIMEOUT_MS,
    }
    const eventsQuery: QueryConfig<unknown[]> & { query_timeout: number } = {
      text: `SELECT event."type" FROM "agent_events" AS event
         JOIN "agent_sessions" AS session ON session."id" = event."sessionId"
         JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId"
         WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."taskId" = $3
           AND event."type" = ANY($5::text[]) AND turn."rootTaskId" = $3
           AND session."userId" = $4 AND turn."userId" = $4
         ORDER BY event."sequence" LIMIT 64`,
      values: [input.sessionId, input.turnId, input.rootTaskId, input.userId, [...ROOT_DIAGNOSTIC_EVENTS]],
      query_timeout: ROOT_DIAGNOSTIC_QUERY_TIMEOUT_MS,
    }
    const [rootTask, steps, items, events] = await Promise.all([
      pool.query<{ status: string; failureReason: string | null }, unknown[]>(rootTaskQuery),
      pool.query<{ status: string; errorCode: string | null; finishReason: string | null }, unknown[]>(stepsQuery),
      pool.query<{ type: string; content: unknown; contentOversized: boolean }, unknown[]>(itemsQuery),
      pool.query<{ type: string }, unknown[]>(eventsQuery),
    ])
    const calls = items.rows.filter(row => row.type === "tool_call").map(row => record(row.content)).filter(Boolean)
    const results = items.rows.filter(row => row.type === "tool_result").map(row => record(row.content)).filter(Boolean)
    const planCalls = calls.filter(item => item?.toolName === "agent.plan")
    const planCallIds = new Set(planCalls.map(item => item?.toolCallId).filter((value): value is string => typeof value === "string"))
    const planCallCount = planCalls.length
    const waitCallCount = calls.filter(item => item?.toolName === "agent.wait").length
    const otherCallCount = calls.filter(item => !ROOT_DIAGNOSTIC_TOOL_NAMES.has(String(item?.toolName ?? ""))).length
    const planResults = results.filter(item => typeof item?.toolCallId === "string" && planCallIds.has(item.toolCallId)).slice(0, 6).map(item => ({
      status: safeDiagnosticEnum(record(item?.output)?.status, ROOT_DIAGNOSTIC_RESULT_STATUSES),
      errorCode: safeDiagnosticEnum(item?.errorCode ?? record(item?.output)?.code, ROOT_DIAGNOSTIC_ERROR_CODES),
    }))
    const eventCounts = Object.fromEntries(ROOT_DIAGNOSTIC_EVENTS.map(type => [
      type, Math.min(64, events.rows.filter(row => row.type === type).length),
    ]))
    const root = rootTask.rows[0]
    const initialScoutDetails = input.rootStage === "after_initial_wait"
      ? await boundedChildFailureDiagnostic(pool, input, INITIAL_SCOUT_DIAGNOSTIC_NODE_KEYS)
        .catch(() => ({ available: false, reason: "initial_scout_projection_unavailable" }))
      : undefined
    const freshChildDetails = input.rootStage === "after_fresh_wait"
      ? await boundedChildFailureDiagnostic(pool, input, FRESH_CHILD_DIAGNOSTIC_NODE_KEYS)
        .catch(() => ({ available: false, reason: "fresh_child_projection_unavailable" }))
      : undefined
    return {
      available: true,
      turnStatus: safeDiagnosticEnum(input.terminal.status, ROOT_DIAGNOSTIC_STATUSES),
      turnErrorPresent: typeof input.terminal.error === "string" && input.terminal.error.length > 0,
      turnErrorCategory: terminalErrorCategory(input.terminal.error),
      rootTaskStatus: safeDiagnosticEnum(root?.status, ROOT_DIAGNOSTIC_STATUSES),
      rootFailureReason: safeDiagnosticEnum(root?.failureReason, ROOT_DIAGNOSTIC_ERROR_CODES),
      stepCount: Math.min(16, steps.rows.length),
      steps: steps.rows.map(step => ({
        status: safeDiagnosticEnum(step.status, ROOT_DIAGNOSTIC_STEP_STATUSES),
        errorCode: safeDiagnosticEnum(step.errorCode, ROOT_DIAGNOSTIC_ERROR_CODES),
        finishReason: safeDiagnosticEnum(step.finishReason, ROOT_DIAGNOSTIC_FINISH_REASONS),
      })),
      toolCallCount: Math.min(32, calls.length),
      agentPlanCallCount: planCallCount,
      agentWaitCallCount: waitCallCount,
      otherToolCallCount: otherCallCount,
      toolResultCount: Math.min(32, results.length),
      planResults,
      oversizedToolItemCount: items.rows.filter(row => row.contentOversized).length,
      eventCounts,
      eventWindowCapped: events.rows.length === 64,
      itemWindowCapped: items.rows.length === 32,
      ...(initialScoutDetails ? { initialScoutDetails } : {}),
      ...(freshChildDetails ? { freshChildDetails } : {}),
    }
  } catch {
    return { available: false, reason: "exact_root_projection_unavailable" }
  }
}
async function boundedChildFailureDiagnostic(pool: Pool, input: Readonly<{
  sessionId: string; turnId: string; rootTaskId: string; userId: string; freshScoutScriptFailureCategory?: string
}>, nodeKeys: readonly ChildDiagnosticNodeKey[]): Promise<Readonly<Record<string, unknown>>> {
  const graphQuery: QueryConfig<unknown[]> & { query_timeout: number } = {
    text: `SELECT CASE WHEN octet_length(item."content"::text) <= $6 THEN item."content" ELSE NULL END AS "content",
         octet_length(item."content"::text) > $6 AS "oversized"
       FROM "agent_items" AS item
       JOIN "agent_sessions" AS session ON session."id" = item."sessionId"
       JOIN "agent_turns" AS turn ON turn."id" = item."turnId" AND turn."sessionId" = item."sessionId"
       WHERE item."id" = $1 AND item."sessionId" = $2 AND item."turnId" = $3 AND item."taskId" = $4
         AND item."type" = 'task_graph' AND turn."rootTaskId" = $4
         AND session."userId" = $5 AND turn."userId" = $5 LIMIT 2`,
    values: [taskGraphItemId(input.rootTaskId), input.sessionId, input.turnId, input.rootTaskId, input.userId,
      FRESH_CHILD_DIAGNOSTIC_GRAPH_MAX_BYTES],
    query_timeout: ROOT_DIAGNOSTIC_QUERY_TIMEOUT_MS,
  }
  const graphResult = await pool.query<{ content: unknown; oversized: boolean }, unknown[]>(graphQuery)
  const graphRow = graphResult.rows[0]
  const graph = record(graphRow?.content)
  const graphNodes = Array.isArray(graph?.nodes) ? graph.nodes.map(record).filter((node): node is Row => node !== null) : []
  const nodeMatches = nodeKeys.map(nodeKey => ({
    nodeKey,
    matches: graphNodes.filter(node => node.key === nodeKey),
  }))
  const taskIds = nodeMatches.flatMap(({ matches }) => matches.length === 1 && typeof matches[0]?.taskId === "string"
    ? [matches[0].taskId] : [])
  const taskIdCounts = new Map<string, number>()
  for (const taskId of taskIds) taskIdCounts.set(taskId, (taskIdCounts.get(taskId) ?? 0) + 1)
  const uniqueTaskIds = [...taskIdCounts].filter(([, count]) => count === 1).map(([taskId]) => taskId)
  if (uniqueTaskIds.length === 0) return {
    available: true, graphPresent: graph !== null, graphOversized: graphRow?.oversized === true,
    ...(nodeKeys.includes("independent-scout") ? { scoutScriptFailureCategory:
      safeDiagnosticEnum(input.freshScoutScriptFailureCategory, FRESH_SCOUT_SCRIPT_FAILURE_CATEGORIES) } : {}),
    childNodes: nodeMatches.map(({ nodeKey, matches }) => ({ nodeKey, nodePresent: matches.length === 1,
      taskIdPresent: matches.length === 1 && typeof matches[0]?.taskId === "string", taskIdentityUnique: false })),
  }
  const taskRowsQuery: QueryConfig<unknown[]> & { query_timeout: number } = {
    text: `SELECT task."id", task."role", task."status", task."failureReason", task."result"
       FROM "sub_agent_tasks" AS task
       JOIN "agent_sessions" AS session ON session."id" = task."sessionId"
       JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId"
       WHERE task."id" = ANY($1::text[]) AND task."sessionId" = $2 AND task."turnId" = $3
         AND task."rootTaskId" = $4 AND task."parentTaskId" = $4 AND turn."rootTaskId" = $4
         AND session."userId" = $5 AND turn."userId" = $5 ORDER BY task."id" LIMIT 2`,
    values: [uniqueTaskIds, input.sessionId, input.turnId, input.rootTaskId, input.userId],
    query_timeout: ROOT_DIAGNOSTIC_QUERY_TIMEOUT_MS,
  }
  const stepsQuery: QueryConfig<unknown[]> & { query_timeout: number } = {
    text: `SELECT step."taskId", step."status", step."errorCode", step."finishReason"
       FROM "agent_steps" AS step
       JOIN "agent_sessions" AS session ON session."id" = step."sessionId"
       JOIN "agent_turns" AS turn ON turn."id" = step."turnId" AND turn."sessionId" = step."sessionId"
       WHERE step."sessionId" = $1 AND step."turnId" = $2 AND step."taskId" = ANY($3::text[])
         AND turn."rootTaskId" = $4 AND session."userId" = $5 AND turn."userId" = $5
       ORDER BY step."taskId", step."ordinal", step."attempt" LIMIT 6`,
    values: [input.sessionId, input.turnId, uniqueTaskIds, input.rootTaskId, input.userId],
    query_timeout: ROOT_DIAGNOSTIC_QUERY_TIMEOUT_MS,
  }
  const eventsQuery: QueryConfig<unknown[]> & { query_timeout: number } = {
    text: `SELECT event."taskId", event."type" FROM "agent_events" AS event
       JOIN "agent_sessions" AS session ON session."id" = event."sessionId"
       JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId"
       WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."taskId" = ANY($3::text[])
         AND event."type" = ANY($4::text[]) AND turn."rootTaskId" = $5
         AND session."userId" = $6 AND turn."userId" = $6
       ORDER BY event."sequence" LIMIT ${FRESH_CHILD_DIAGNOSTIC_EVENT_LIMIT}`,
    values: [input.sessionId, input.turnId, uniqueTaskIds, [...FRESH_CHILD_DIAGNOSTIC_EVENTS], input.rootTaskId, input.userId],
    query_timeout: ROOT_DIAGNOSTIC_QUERY_TIMEOUT_MS,
  }
  const [taskRows, stepRows, eventRows] = await Promise.all([
    pool.query<{ id: string; role: string; status: string; failureReason: string | null; result: unknown }, unknown[]>(taskRowsQuery),
    pool.query<{ taskId: string; status: string; errorCode: string | null; finishReason: string | null }, unknown[]>(stepsQuery),
    pool.query<{ taskId: string; type: string }, unknown[]>(eventsQuery),
  ])
  const taskById = new Map(taskRows.rows.map(task => [task.id, task]))
  return {
    available: true,
    graphPresent: graph !== null,
    graphOversized: graphRow?.oversized === true,
    ...(nodeKeys.includes("independent-scout") ? { scoutScriptFailureCategory:
      safeDiagnosticEnum(input.freshScoutScriptFailureCategory, FRESH_SCOUT_SCRIPT_FAILURE_CATEGORIES) } : {}),
    childNodes: nodeMatches.map(({ nodeKey, matches }) => {
      const taskId = matches.length === 1 && typeof matches[0]?.taskId === "string" ? matches[0].taskId : null
      const taskIdentityUnique = taskId !== null && taskIdCounts.get(taskId) === 1
      const task = taskIdentityUnique ? taskById.get(taskId) : undefined
      const childSteps = taskId ? stepRows.rows.filter(step => step.taskId === taskId).slice(0, 3) : []
      const eventCounts = Object.fromEntries(FRESH_CHILD_DIAGNOSTIC_EVENTS.map(type => [type,
        Math.min(FRESH_CHILD_DIAGNOSTIC_EVENT_LIMIT, eventRows.rows.filter(event => event.taskId === taskId && event.type === type).length),
      ]))
      return {
        nodeKey,
        nodePresent: matches.length === 1,
        taskIdPresent: taskId !== null,
        taskIdentityUnique,
        ...childTaskFailureProjection(nodeKey, task, childSteps),
        eventCounts,
        eventWindowCapped: eventRows.rows.length === FRESH_CHILD_DIAGNOSTIC_EVENT_LIMIT,
      }
    }),
  }
}
function expectFailedVerification(value: unknown, criterionId: string): void {
  const task = record(value)
  const report = waitVerificationReport(task)
  expect(report).toMatchObject({ status: "failed", reasonCode: "criterion_not_met", criteria: [
    { criterionId, status: "failed", reasonCode: "criterion_not_met" },
  ] })
  expect(report?.evidenceDigest).toMatch(/^[a-f0-9]{64}$/)
  expect(report?.resultDigest).toMatch(/^[a-f0-9]{64}$/)
}
function expectPassedVerification(value: unknown, criteria: readonly string[]): void {
  const task = record(value)
  const report = waitVerificationReport(task)
  expect(report).toMatchObject({ status: "passed", reasonCode: "criteria_met", criteria: criteria.map(criterionId => ({
    criterionId, status: "passed", reasonCode: "criteria_met",
  })) })
  expect(report?.evidenceDigest).toMatch(/^[a-f0-9]{64}$/)
  expect(report?.resultDigest).toMatch(/^[a-f0-9]{64}$/)
}
function passedVerificationIsValid(value: unknown, criteria: readonly string[]): boolean {
  const task = record(value)
  const report = waitVerificationReport(task)
  const rows = Array.isArray(report?.criteria) ? report.criteria.map(record) : []
  return report?.status === "passed" && report.reasonCode === "criteria_met"
    && rows.length === criteria.length
    && rows.every((row, index) => row?.criterionId === criteria[index]
      && row.status === "passed" && row.reasonCode === "criteria_met")
    && typeof report.evidenceDigest === "string" && /^[a-f0-9]{64}$/.test(report.evidenceDigest)
    && typeof report.resultDigest === "string" && /^[a-f0-9]{64}$/.test(report.resultDigest)
}
function repairWaitFailureProjection(request: HarnessModelRequest, callId: string, repairNodeKey: "repair-one" | "repair-two"): Readonly<Record<string, unknown>> {
  const waitPair = latestPair(request, callId)
  const waitReceipt = record(waitPair?.result)
  const waitIdPresent = typeof waitReceipt?.waitId === "string"
  const resolverPair = waitIdPresent ? latestPair(request, `wait:${waitReceipt.waitId as string}`) : null
  const resolverReceipt = record(resolverPair?.result)
  const effectiveWait = waitReceipt?.status === "ready" ? waitReceipt : resolverReceipt
  const tasksRaw = Array.isArray(effectiveWait?.tasks) ? effectiveWait.tasks : []
  const graph = graphFromRequest(request)
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes.map(record).filter((node): node is Row => node !== null) : []
  const original = nodes.find(node => node.key === "original-scout")
  const repair = nodes.find(node => node.key === repairNodeKey)
  const tasks = tasksRaw.slice(0, 3).map(record).map(task => {
    const taskResult = record(task?.result)
    const report = waitVerificationReport(task)
    const criteria = Array.isArray(report?.criteria) ? report.criteria.map(record).filter((row): row is Row => row !== null) : []
    const candidateCount = criteria.find(row => row.criterionId === "candidate-count")
    const reportProjection = task?.taskGraphVerificationReport !== undefined && task.taskGraphVerificationReport !== null
      ? "task_taskGraphVerificationReport"
      : task?.verificationReport !== undefined && task.verificationReport !== null ? "task_verificationReport"
      : taskResult?.taskGraphVerificationReport !== undefined && taskResult.taskGraphVerificationReport !== null
        ? "task_result_taskGraphVerificationReport" : "missing"
    return {
      role: safeDiagnosticEnum(task?.role, FRESH_WAIT_DIAGNOSTIC_ROLES),
      status: safeDiagnosticEnum(task?.status, ROOT_DIAGNOSTIC_STATUSES),
      failureReason: safeDiagnosticEnum(task?.failureReason, ROOT_DIAGNOSTIC_ERROR_CODES),
      taskIdPresent: typeof task?.taskId === "string",
      matchesRepairGraphTask: typeof task?.taskId === "string" && typeof repair?.taskId === "string"
        ? task.taskId === repair.taskId : null,
      reportProjection: safeDiagnosticEnum(reportProjection, REPAIR_WAIT_DIAGNOSTIC_PROJECTIONS),
      verificationStatus: safeDiagnosticEnum(report?.status, REPAIR_WAIT_DIAGNOSTIC_REPORT_STATUSES),
      verificationReason: safeDiagnosticEnum(report?.reasonCode, REPAIR_WAIT_DIAGNOSTIC_REASONS),
      verificationCriteriaCount: Math.min(8, criteria.length),
      candidateCountCriterionPresent: criteria.some(row => row.criterionId === "candidate-count"),
      candidateCountStatus: safeDiagnosticEnum(candidateCount?.status, REPAIR_WAIT_DIAGNOSTIC_CRITERION_STATUSES),
      evidenceDigestPresent: typeof report?.evidenceDigest === "string",
      resultDigestPresent: typeof report?.resultDigest === "string",
    }
  })
  return {
    waitPairPresent: waitPair !== null,
    waitPairName: safeDiagnosticEnum(waitPair?.name, new Set(["agent.wait"])),
    waitPairErrored: waitPair ? waitPair.isError : null,
    waitReceiptStatus: safeDiagnosticEnum(waitReceipt?.status, ROOT_DIAGNOSTIC_RESULT_STATUSES),
    waitReceiptCode: safeDiagnosticEnum(waitReceipt?.code, ROOT_DIAGNOSTIC_ERROR_CODES),
    waitIdPresent,
    resolverPairPresent: resolverPair !== null,
    resolverPairErrored: resolverPair ? resolverPair.isError : null,
    resolverStatus: safeDiagnosticEnum(resolverReceipt?.status, ROOT_DIAGNOSTIC_RESULT_STATUSES),
    resolverCode: safeDiagnosticEnum(resolverReceipt?.code, ROOT_DIAGNOSTIC_ERROR_CODES),
    effectiveWaitStatus: safeDiagnosticEnum(effectiveWait?.status, ROOT_DIAGNOSTIC_RESULT_STATUSES),
    taskCount: Math.min(16, tasksRaw.length),
    tasks,
    graphPresent: graph !== null,
    graphRevision: safeDiagnosticInteger(graph?.revision),
    originalScoutStatus: safeDiagnosticEnum(original?.status, ROOT_DIAGNOSTIC_STATUSES),
    repairNodeStatus: safeDiagnosticEnum(repair?.status, ROOT_DIAGNOSTIC_STATUSES),
  }
}

function freshWaitFailureProjection(request: HarnessModelRequest, callId: string, stage: unknown): Readonly<Record<string, unknown>> {
  const waitPair = latestPair(request, callId)
  const waitReceipt = record(waitPair?.result)
  const waitIdPresent = typeof waitReceipt?.waitId === "string"
  const resolverPair = waitIdPresent ? latestPair(request, `wait:${waitReceipt.waitId as string}`) : null
  const resolverReceipt = record(resolverPair?.result)
  const effectiveWait = waitReceipt?.status === "ready" ? waitReceipt : resolverReceipt
  const tasksRaw = Array.isArray(effectiveWait?.tasks) ? effectiveWait.tasks : []
  const tasks = tasksRaw.slice(0, 3).map(record)
  const graph = graphFromRequest(request)
  const graphNodes = Array.isArray(graph?.nodes) ? graph.nodes.map(record).filter((node): node is Row => node !== null) : []
  const nodeFor = (key: string) => graphNodes.find(node => node.key === key)
  const taskProjection = tasks.map(task => {
    const role = safeDiagnosticEnum(task?.role, FRESH_WAIT_DIAGNOSTIC_ROLES)
    const expectedNodeKey = role === "scout" ? "independent-scout" : role === "analyst" ? "independent-analyst" : null
    const graphNode = expectedNodeKey ? nodeFor(expectedNodeKey) : undefined
    const expectedCriteria = role === "scout" ? ["independent-candidate-count"]
      : role === "analyst" ? ["finding-count", "findings-from-scout"] : null
    const report = waitVerificationReport(task)
    return {
      role,
      status: safeDiagnosticEnum(task?.status, FRESH_WAIT_DIAGNOSTIC_STATUSES),
      taskIdPresent: typeof task?.taskId === "string",
      matchesProjectedNode: typeof task?.taskId === "string" && typeof graphNode?.taskId === "string"
        ? task.taskId === graphNode.taskId : null,
      verificationValid: expectedCriteria ? passedVerificationIsValid(task, expectedCriteria) : null,
      verificationCriteriaCount: Array.isArray(report?.criteria) ? Math.min(8, report.criteria.length) : 0,
    }
  })
  const original = nodeFor("original-scout")
  const analyst = nodeFor("independent-analyst")
  return {
    stage: safeDiagnosticEnum(stage, FRESH_WAIT_DIAGNOSTIC_STAGES),
    waitPairPresent: waitPair !== null,
    waitPairName: safeDiagnosticEnum(waitPair?.name, new Set(["agent.wait"])),
    waitPairErrored: waitPair ? waitPair.isError : null,
    waitReceiptStatus: safeDiagnosticEnum(waitReceipt?.status, FRESH_WAIT_DIAGNOSTIC_RECEIPT_STATUSES),
    waitIdPresent,
    resolverPairPresent: resolverPair !== null,
    resolverPairErrored: resolverPair ? resolverPair.isError : null,
    resolverStatus: safeDiagnosticEnum(resolverReceipt?.status, FRESH_WAIT_DIAGNOSTIC_RECEIPT_STATUSES),
    effectiveWaitStatus: safeDiagnosticEnum(effectiveWait?.status, FRESH_WAIT_DIAGNOSTIC_RECEIPT_STATUSES),
    taskCount: Math.min(16, tasksRaw.length),
    reportedTaskCount: taskProjection.length,
    tasks: taskProjection,
    graphPresent: graph !== null,
    graphKind: safeDiagnosticEnum(graph?.kind, FRESH_WAIT_DIAGNOSTIC_GRAPH_KINDS),
    graphRevision: safeDiagnosticInteger(graph?.revision),
    graphNodeCount: Math.min(16, graphNodes.length),
    originalScoutStatus: safeDiagnosticEnum(original?.status, FRESH_WAIT_DIAGNOSTIC_STATUSES),
    independentAnalystStatus: safeDiagnosticEnum(analyst?.status, FRESH_WAIT_DIAGNOSTIC_STATUSES),
    originalScoutStillFailed: original?.status === "failed",
    independentAnalystCompleted: analyst?.status === "completed",
  }
}
function initialWaitReceiptProjection(request: HarnessModelRequest, callId: string): Readonly<Record<string, unknown>> {
  const waitPair = latestPair(request, callId)
  const waitReceipt = record(waitPair?.result)
  const waitIdPresent = typeof waitReceipt?.waitId === "string"
  const resolverPair = waitIdPresent ? latestPair(request, `wait:${waitReceipt.waitId as string}`) : null
  const resolverReceipt = record(resolverPair?.result)
  const effectiveWait = waitReceipt?.status === "ready" ? waitReceipt : resolverReceipt
  const tasksRaw = Array.isArray(effectiveWait?.tasks) ? effectiveWait.tasks : []
  const scouts = tasksRaw.map(record).filter((task): task is Row => task?.role === "scout")
  const scout = scouts.length === 1 ? scouts[0] : undefined
  const report = waitVerificationReport(scout)
  return {
    waitPairPresent: waitPair !== null,
    waitPairName: safeDiagnosticEnum(waitPair?.name, ROOT_WAIT_TOOL_NAMES),
    waitPairErrored: waitPair ? waitPair.isError : null,
    waitReceiptStatus: safeDiagnosticEnum(waitReceipt?.status, ROOT_DIAGNOSTIC_RESULT_STATUSES),
    waitReceiptCode: safeDiagnosticEnum(waitReceipt?.code, ROOT_DIAGNOSTIC_ERROR_CODES),
    waitIdPresent,
    resolverPairPresent: resolverPair !== null,
    resolverPairErrored: resolverPair ? resolverPair.isError : null,
    resolverStatus: safeDiagnosticEnum(resolverReceipt?.status, ROOT_DIAGNOSTIC_RESULT_STATUSES),
    resolverCode: safeDiagnosticEnum(resolverReceipt?.code, ROOT_DIAGNOSTIC_ERROR_CODES),
    effectiveWaitStatus: safeDiagnosticEnum(effectiveWait?.status, ROOT_DIAGNOSTIC_RESULT_STATUSES),
    taskCount: Math.min(16, tasksRaw.length),
    scoutTaskCount: Math.min(16, scouts.length),
    scoutStatus: scouts.length === 1 ? safeDiagnosticEnum(scout?.status, FRESH_WAIT_DIAGNOSTIC_STATUSES)
      : scouts.length === 0 ? "missing" : "ambiguous",
    scoutFailureReason: safeDiagnosticEnum(scout?.failureReason, FRESH_CHILD_DIAGNOSTIC_FAILURE_REASONS),
    scoutResultPresent: scout?.result !== null && scout?.result !== undefined,
    scoutVerificationPresent: report !== null,
    scoutVerificationStatus: safeDiagnosticEnum(report?.status, FRESH_CHILD_DIAGNOSTIC_VERIFICATION_STATUSES),
    scoutVerificationReason: safeDiagnosticEnum(report?.reasonCode, FRESH_CHILD_DIAGNOSTIC_VERIFICATION_REASONS),
  }
}
async function freshWaitDurableChildDiagnostic(pool: Pool, request: HarnessModelRequest, scope: Readonly<{
  sessionId: string; turnId: string; rootTaskId: string; userId: string
}>): Promise<Readonly<Record<string, unknown>>> {
  try {
    const graph = graphFromRequest(request)
    const nodes = Array.isArray(graph?.nodes) ? graph.nodes.map(record).filter((node): node is Row => node !== null) : []
    const taskIds = ["independent-scout", "independent-analyst"].map(key => {
      const taskId = nodes.find(node => node.key === key)?.taskId
      return typeof taskId === "string" && taskId.length > 0 ? taskId : null
    })
    if (taskIds.some(taskId => taskId === null)) return { available: false, reason: "graph_task_binding_missing" }
    const query: QueryConfig<unknown[]> & { query_timeout: number } = {
      text: `SELECT task."role", task."status", task."failureReason", task."result",
           latest."status" AS "latestStepStatus", latest."errorCode" AS "latestStepErrorCode",
           latest."finishReason" AS "latestStepFinishReason"
         FROM "sub_agent_tasks" AS task
         JOIN "agent_sessions" AS session ON session."id" = task."sessionId"
         JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId"
         LEFT JOIN LATERAL (
           SELECT step."status", step."errorCode", step."finishReason"
           FROM "agent_steps" AS step
           WHERE step."sessionId" = task."sessionId" AND step."turnId" = task."turnId" AND step."taskId" = task."id"
           ORDER BY step."ordinal" DESC, step."attempt" DESC LIMIT 1
         ) AS latest ON true
         WHERE task."id" = ANY($1::text[]) AND task."sessionId" = $2 AND task."turnId" = $3
           AND task."rootTaskId" = $4 AND task."parentTaskId" = $4 AND task."role" = ANY($6::text[])
           AND turn."rootTaskId" = $4 AND session."userId" = $5 AND turn."userId" = $5
         ORDER BY task."role" LIMIT 3`,
      values: [taskIds, scope.sessionId, scope.turnId, scope.rootTaskId, scope.userId, [...FRESH_WAIT_DIAGNOSTIC_ROLES]],
      query_timeout: ROOT_DIAGNOSTIC_QUERY_TIMEOUT_MS,
    }
    const result = await pool.query<{
      role: string; status: string; failureReason: string | null; result: unknown
      latestStepStatus: string | null; latestStepErrorCode: string | null; latestStepFinishReason: string | null
    }, unknown[]>(query)
    return {
      available: true,
      reportedTaskCount: result.rows.length,
      tasks: result.rows.map(task => ({
        role: safeDiagnosticEnum(task.role, FRESH_WAIT_DIAGNOSTIC_ROLES),
        status: safeDiagnosticEnum(task.status, FRESH_WAIT_DIAGNOSTIC_STATUSES),
        failureReason: task.failureReason === null ? "none" : safeDiagnosticEnum(task.failureReason, FRESH_WAIT_FAILURE_REASONS),
        resultPresent: task.result !== null,
        verification: freshWaitVerificationDiagnostic(task.result),
        latestStepStatus: safeDiagnosticEnum(task.latestStepStatus, ROOT_DIAGNOSTIC_STATUSES),
        latestStepErrorCode: safeDiagnosticEnum(task.latestStepErrorCode, ROOT_DIAGNOSTIC_ERROR_CODES),
        latestStepFinishReason: safeDiagnosticEnum(task.latestStepFinishReason, ROOT_DIAGNOSTIC_FINISH_REASONS),
      })),
    }
  } catch {
    return { available: false, reason: "exact_child_projection_unavailable" }
  }
}
function repairTwoWaitFailureProjection(request: HarnessModelRequest, callId: string, stage: unknown): Readonly<Record<string, unknown>> {
  const waitPair = latestPair(request, callId)
  const waitReceipt = record(waitPair?.result)
  const waitIdPresent = typeof waitReceipt?.waitId === "string"
  const resolverPair = waitIdPresent ? latestPair(request, `wait:${waitReceipt.waitId as string}`) : null
  const resolverReceipt = record(resolverPair?.result)
  const effectiveWait = waitReceipt?.status === "ready" ? waitReceipt : resolverReceipt
  const tasksRaw = Array.isArray(effectiveWait?.tasks) ? effectiveWait.tasks : []
  const task = record(tasksRaw[0]), taskResult = record(task?.result)
  const report = waitVerificationReport(task)
  const criteria = Array.isArray(report?.criteria) ? report.criteria.map(record).filter((row): row is Row => row !== null) : []
  const candidateCount = criteria.find(row => row.criterionId === "candidate-count")
  const graph = graphFromRequest(request)
  const graphNodes = Array.isArray(graph?.nodes) ? graph.nodes.map(record).filter((node): node is Row => node !== null) : []
  const original = graphNodes.find(node => node.key === "original-scout")
  const repair = graphNodes.find(node => node.key === "repair-two")
  const taskIdMatchesRepairNode = typeof task?.taskId === "string" && typeof repair?.taskId === "string"
    ? task.taskId === repair.taskId : null
  const reportProjection = task?.taskGraphVerificationReport !== undefined && task.taskGraphVerificationReport !== null
    ? "task_taskGraphVerificationReport"
    : task?.verificationReport !== undefined && task.verificationReport !== null ? "task_verificationReport"
    : taskResult?.taskGraphVerificationReport !== undefined && taskResult.taskGraphVerificationReport !== null
      ? "task_result_taskGraphVerificationReport" : "missing"
  return {
    stage: safeDiagnosticEnum(stage, AFTER_REPAIR2_WAIT_STAGE_STAGES),
    waitPairPresent: waitPair !== null,
    waitPairName: safeDiagnosticEnum(waitPair?.name, new Set(["agent.wait"])),
    waitPairErrored: waitPair ? waitPair.isError : null,
    waitReceiptStatus: safeDiagnosticEnum(waitReceipt?.status, AFTER_REPAIR2_WAIT_STAGE_RECEIPT_STATUSES),
    waitIdPresent,
    resolverPairPresent: resolverPair !== null,
    resolverPairErrored: resolverPair ? resolverPair.isError : null,
    resolverStatus: safeDiagnosticEnum(resolverReceipt?.status, AFTER_REPAIR2_WAIT_STAGE_RECEIPT_STATUSES),
    effectiveWaitStatus: safeDiagnosticEnum(effectiveWait?.status, AFTER_REPAIR2_WAIT_STAGE_RECEIPT_STATUSES),
    taskCount: Math.min(16, tasksRaw.length),
    repairTaskPresent: task !== null,
    repairTaskRole: safeDiagnosticEnum(task?.role, FRESH_WAIT_DIAGNOSTIC_ROLES),
    repairTaskStatus: safeDiagnosticEnum(task?.status, AFTER_REPAIR2_WAIT_STAGE_TASK_STATUSES),
    repairTaskFailureReason: safeDiagnosticEnum(task?.failureReason, FRESH_CHILD_DIAGNOSTIC_FAILURE_REASONS),
    taskIdMatchesRepairNode,
    graphPresent: graph !== null,
    graphKind: safeDiagnosticEnum(graph?.kind, AFTER_REPAIR2_WAIT_STAGE_GRAPH_KINDS),
    graphRevisionValid: Number.isSafeInteger(graph?.revision),
    graphNodeCount: Math.min(16, graphNodes.length),
    originalSourcePresent: typeof original?.taskId === "string",
    originalSourceStatus: safeDiagnosticEnum(original?.status, AFTER_REPAIR2_WAIT_STAGE_TASK_STATUSES),
    repairNodePresent: repair !== undefined,
    repairNodeStatus: safeDiagnosticEnum(repair?.status, AFTER_REPAIR2_WAIT_STAGE_TASK_STATUSES),
    verificationPresent: report !== null,
    reportProjection: safeDiagnosticEnum(reportProjection, REPAIR_WAIT_DIAGNOSTIC_PROJECTIONS),
    verificationStatus: safeDiagnosticEnum(report?.status, AFTER_REPAIR2_WAIT_STAGE_VERIFICATION_STATUSES),
    verificationReason: safeDiagnosticEnum(report?.reasonCode, AFTER_REPAIR2_WAIT_STAGE_VERIFICATION_REASONS),
    verificationCriterionCount: Math.min(8, criteria.length),
    reportStatus: safeDiagnosticEnum(report?.status, REPAIR_WAIT_DIAGNOSTIC_REPORT_STATUSES),
    reportReason: safeDiagnosticEnum(report?.reasonCode, REPAIR_WAIT_DIAGNOSTIC_REASONS),
    criteriaCount: Math.min(8, criteria.length),
    candidateCountStatus: safeDiagnosticEnum(candidateCount?.status, REPAIR_WAIT_DIAGNOSTIC_CRITERION_STATUSES),
    candidateCountFailed: candidateCount?.status === "failed" && candidateCount.reasonCode === "criterion_not_met",
    evidenceDigestValid: typeof report?.evidenceDigest === "string" && /^[a-f0-9]{64}$/.test(report.evidenceDigest),
      resultDigestValid: typeof report?.resultDigest === "string" && /^[a-f0-9]{64}$/.test(report.resultDigest),
  }
}

describe("bounded initial Scout failure diagnostics", () => {
  it("keeps script stages and child failure fields inside closed categories", () => {
    expect(initialWaitDiagnosticStage("read_wait_receipt")).toBe("read_wait_receipt")
    expect(initialWaitDiagnosticStage("private worker exception text")).toBe("other")

    const projection = childTaskFailureProjection("original-scout", {
      id: "private-task-identity", role: "unexpected-role", status: "failed", failureReason: "private failure text",
      result: { status: "completed", structuredResult: { summary: "private result prose" },
        taskGraphVerificationReport: { status: "failed", reasonCode: "private verifier detail" } },
    }, [{ status: "failed", errorCode: "private error text", finishReason: "error" }])
    expect(projection).toMatchObject({ taskRowPresent: true, role: "other", roleMatchesNode: false,
      status: "failed", failureReason: "other", resultPresent: true, resultStatus: "completed",
      structuredResultPresent: true, verificationReportPresent: true, verificationStatus: "failed",
      verificationReason: "other", stepCount: 1,
      steps: [{ status: "failed", errorCode: "other", finishReason: "error" }] })
    const serialized = JSON.stringify(projection)
    expect(serialized).not.toContain("private-task-identity")
    expect(serialized).not.toContain("private failure text")
    expect(serialized).not.toContain("private result prose")
    expect(serialized).not.toContain("private verifier detail")
    expect(serialized).not.toContain("private error text")
  })

  it("projects only closed Wait and Scout receipt fields", () => {
    const request = { messages: [
      { role: "assistant", content: [{ type: "tool_use", id: "private-call-id", name: "agent.wait", input: { taskIds: ["private-task-id"] } }] },
      { role: "user", content: [{ type: "tool_result", toolUseId: "private-call-id", isError: false,
        content: JSON.stringify({ status: "ready", waitId: "private-wait-id", tasks: [{ taskId: "private-task-id",
          role: "scout", status: "failed", failureReason: "private child detail",
          result: { status: "failed", taskGraphVerificationReport: { status: "failed", reasonCode: "criterion_not_met",
            evidenceDigest: "private-hash" }, text: "private result prose" } }] }) }] },
    ] } as unknown as HarnessModelRequest
    const projection = initialWaitReceiptProjection(request, "private-call-id")
    expect(projection).toMatchObject({ waitPairPresent: true, waitPairName: "agent.wait", waitPairErrored: false,
      waitReceiptStatus: "ready", waitIdPresent: true, effectiveWaitStatus: "ready", taskCount: 1,
      scoutTaskCount: 1, scoutStatus: "failed", scoutFailureReason: "other", scoutResultPresent: true,
      scoutVerificationPresent: true, scoutVerificationStatus: "failed", scoutVerificationReason: "criterion_not_met" })
    const serialized = JSON.stringify(projection)
    expect(serialized).not.toContain("private-call-id")
    expect(serialized).not.toContain("private-task-id")
    expect(serialized).not.toContain("private-wait-id")
    expect(serialized).not.toContain("private child detail")
    expect(serialized).not.toContain("private result prose")
    expect(serialized).not.toContain("private-hash")
  })
})

describeWithServices("independent TaskGraph waves through production child Workers", () => {
  it("executes only the fresh Scout-to-Analyst branch after durable repair exhaustion", async () => {
    assertWaitVerificationReportProjections()
    expect(independentScoutVerification.criteria[0]?.id).not.toBe(scoutVerification.criteria[0]?.id)
    expect(independentScoutVerification.criteria[0]?.check).toEqual(scoutVerification.criteria[0]?.check)
    const suffix = randomUUID()
    const userId = `p3-1854-user-${suffix}`
    const sessionId = `p3-1854-session-${suffix}`
    const ownerId = `p3-1854-worker-${suffix}`
    const jobId = `48273164-2059-4873-8942-${suffix.replaceAll("-", "").slice(-12)}`
    const rootCall = (name: string) => `p3-1854-${name}:${suffix}`
    const db = new Pool({ connectionString: databaseUrl!, max: 8, connectionTimeoutMillis: 5_000 })
    const redis = new Redis(redisUrl!, { maxRetriesPerRequest: null, connectTimeout: 2_000,
      retryStrategy: attempt => attempt > 3 ? null : 100 })
    const priorStalled = process.env.BULLMQ_STALLED_INTERVAL_MS
    let bootstrap: ProductionWorkerBootstrap | undefined
    let turnId: string | undefined
    let userSeeded = false
    let rootTaskId: string | undefined
    let deniedBefore: { tasks: number; outbox: number } | undefined
    let deniedAfter: { tasks: number; outbox: number } | undefined
    let mixedProposal: Row | undefined
    let selectedWaveKeys: string[] = []
    const acceptedPlanRevisions: number[] = []
    let rootWaitRead = false
    let freshWaitFailure: Readonly<Record<string, unknown>> | undefined
    let independentAnalystStage = "not_started"
    let independentAnalystRound = 0
    let repair1WaitFailure: Readonly<Record<string, unknown>> | undefined
    let repair2WaitFailure: Readonly<Record<string, unknown>> | undefined
    let repairScoutStage = "not_started"
    let repairScoutRound = 0
    let repairScoutReceiptState = "not_checked"
    let freshScoutStage = "not_started"
    let freshScoutRound = 0
    let freshScoutReceiptState = "not_checked"
    let freshScoutScriptFailureCategory: string | undefined
    let initialWaitStage: InitialWaitDiagnosticStage = "not_entered"
    let initialWaitReceipt: Readonly<Record<string, unknown>> | undefined
    let childToolsSeen = new Set<string>()
    let rootStage: RootStage = "initial_plan"
    let phase: AcceptancePhase = "service_probe"
    const runtimeImports: Record<RuntimeImportName, RuntimeImportStatus> = {
      canonical_turn_runtime: "not_started", pg_task_graph_command_port: "not_started",
      production_bootstrap: "not_started", subagent_queue: "not_started", turn_queue: "not_started",
    }
    const loadRuntimeModule = async <T>(name: RuntimeImportName, load: () => Promise<T>): Promise<T> => {
      runtimeImports[name] = "loading"
      try {
        const module = await load()
        runtimeImports[name] = "loaded"
        return module
      } catch (error) {
        runtimeImports[name] = "rejected"
        throw error
      }
    }
    const diagnosticKinds = new Set<"failure" | "watchdog" | "cleanup_failure">()
    const emitDiagnostic = (kind: "failure" | "watchdog" | "cleanup_failure") => {
      if (diagnosticKinds.has(kind)) return
      diagnosticKinds.add(kind)
      console.error("INDEPENDENT_WAVES_DIAGNOSTIC " + JSON.stringify({ kind, phase, rootStage,
        rootTaskObserved: rootTaskId !== undefined, deniedPlanReadback: deniedBefore !== undefined && deniedAfter !== undefined,
        selectedWaveCount: selectedWaveKeys.length, childToolCount: childToolsSeen.size, rootWaitRead, runtimeImports,
        ...(kind === "failure" && rootStage === "after_initial_wait"
          ? { initialWaitScriptStage: initialWaitDiagnosticStage(initialWaitStage), initialWaitReceipt } : {}),
        ...(kind === "failure" && freshWaitFailure ? { freshWait: freshWaitFailure } : {}),
        ...(kind === "failure" && repair1WaitFailure ? { repair1Wait: repair1WaitFailure } : {}),
        ...(kind === "failure" && repair2WaitFailure ? { repair2Wait: repair2WaitFailure } : {}),
        ...(kind === "failure" && freshScoutScriptFailureCategory
          ? { freshScoutScriptFailureCategory: safeDiagnosticEnum(freshScoutScriptFailureCategory, FRESH_SCOUT_SCRIPT_FAILURE_CATEGORIES) }
          : {}),
        ...(kind === "failure" ? { repairScout: { stage: safeDiagnosticEnum(repairScoutStage, REPAIR_SCOUT_STREAM_STAGES),
          round: Math.min(3, Math.max(0, repairScoutRound)),
          receipt: safeDiagnosticEnum(repairScoutReceiptState, REPAIR_SCOUT_RECEIPT_STATES) },
          freshScout: { stage: safeDiagnosticEnum(freshScoutStage, REPAIR_SCOUT_STREAM_STAGES),
            round: Math.min(3, Math.max(0, freshScoutRound)),
            receipt: safeDiagnosticEnum(freshScoutReceiptState, REPAIR_SCOUT_RECEIPT_STATES) } } : {}) }))
    }
    const diagnosticTimer = setTimeout(() => emitDiagnostic("watchdog"), 150_000)
    let testFailureObserved = false
    try {
      process.env.BULLMQ_STALLED_INTERVAL_MS = "30000"
      phase = "service_probe"
      await redis.ping()
      vi.doMock("../../redis.js", () => ({ redisConnection: redis, redisCommandConnection: redis,
        closeSharedRedisConnections: async () => undefined }))
      phase = "seed_user"
      await db.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`,
        [userId, `${userId}@example.invalid`])
      userSeeded = true
      await db.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
        VALUES ($1, $2, $3, 'running', 'test', CURRENT_TIMESTAMP)`, [sessionId, userId, objective])
      const loaded: unknown = webRequire("@prisma/client")
      const PrismaClient = loaded && typeof loaded === "object" ? (loaded as { PrismaClient?: unknown }).PrismaClient : undefined
      if (typeof PrismaClient !== "function") throw new Error("Web Prisma client constructor is unavailable")
      const prisma = new (PrismaClient as new (options: { datasourceUrl: string }) => unknown)({ datasourceUrl: databaseUrl! }) as PrismaHandle
      let started: Started | undefined
      try {
        phase = "objective_start"
        const objectiveStartModule = "@/lib/agent/control-plane/commands/objective-start"
        const commandModule: unknown = await import(objectiveStartModule)
        const Constructor = commandModule && typeof commandModule === "object"
          ? (commandModule as { ObjectiveStartCommandService?: unknown }).ObjectiveStartCommandService : undefined
        if (typeof Constructor !== "function") throw new Error("Production ObjectiveStart command service is unavailable")
        const service = new (Constructor as new (db: unknown) => ObjectiveStartService)(prisma)
        started = await service.start({ sessionId, userId, clientMessageId: `p3-1854-objective:${suffix}`,
          source: "user", objective, content: [{ type: "text", text: objective }],
          verificationRequirements: { schemaVersion: "agent-harness.v2.objective-requirements.v1", requirements: [
            { id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } },
            { id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } },
          ] } })
      } finally { await prisma.$disconnect() }
      if (!started || started.disposition !== "started") throw new Error("Production ObjectiveStart did not start a Turn")
      turnId = started.turnId

      const flags: ProductionAgentFlags = { taskGraphPlanningEnabled: true, childExecutionEnabled: true,
        coordinationEnabled: true, consumeWaitOutcomes: true, canonicalAutomationEnabled: false,
        turnBoundaryCompactionEnabled: false }
      phase = "load_runtime"
      const canonical = await loadRuntimeModule("canonical_turn_runtime", () => import("../canonical-turn-runtime.js"))
      const commandPort = await loadRuntimeModule("pg_task_graph_command_port", () => import("./pg-task-graph-command-port.js"))
      const workerModule = await loadRuntimeModule("production_bootstrap", () => import("../../queue/production-bootstrap.js"))
      const childQueue = await loadRuntimeModule("subagent_queue", () => import("../../queue/subagent-queue.js"))
      const turnQueue = await loadRuntimeModule("turn_queue", () => import("../turns/turn-queue.js"))
      phase = "create_runtime"
      const runtime = await canonical.createCanonicalTurnRuntime(db, {
        workerId: ownerId, productionFlags: flags, taskGraphCommandPort: commandPort.createPgTaskGraphCommandPort(db),
        taskGraphTemplates: TASK_GRAPH_TEMPLATES,
        authorizeUsage: async () => ({ outputReservationRequired: false, maxOutputTokens: null,
          settle: async () => undefined, settleUnknown: async () => undefined }),
        modelRuntimeFactory: async ({ state }) => {
          rootTaskId = typeof state.rootTaskId === "string" ? state.rootTaskId : undefined
          if (!rootTaskId) {
            const root = await db.query<{ rootTaskId: string | null }>(
              `SELECT "rootTaskId" FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3`,
              [turnId, sessionId, userId])
            rootTaskId = root.rows[0]?.rootTaskId ?? undefined
          }
          if (!rootTaskId) throw new Error("Objective Root identity was not restored from the canonical Turn")
          const adapter: ModelAdapter = {
            id: "p3-1854-scripted-root", profile,
            async *stream(request: HarnessModelRequest) {
              if (request.metadata.userId !== userId || request.metadata.sessionId !== sessionId
                || request.metadata.turnId !== turnId || request.metadata.taskId !== rootTaskId) {
                throw new Error("Root model request escaped its exact synthetic Turn scope")
              }
              if (rootStage === "initial_plan") {
                rootStage = "initial_wait"
                yield { type: "tool_call_completed", callId: rootCall("initial-plan"), name: "agent.plan", arguments: {
                  expectedRevision: 0, nodes: [
                    { key: "original-scout", templateId: "scout",
                      goal: "Search for the original Dublin role", successCriteria: ["Return one evidence-bound candidate"],
                      dependsOn: [], verification: scoutVerification },
                    { key: "original-analyst", templateId: "analyst",
                      goal: "Analyze evidence from the original Scout", successCriteria: ["Return one evidence-bound finding"],
                      dependsOn: ["original-scout"], verification: initialAnalystVerification },
                  ],
                } }
                yield { type: "completed", finishReason: "tool_calls" }; return
              }
              if (rootStage === "initial_wait") {
                const plan = acceptedPlan(request, rootCall("initial-plan"))
                acceptedPlanRevisions.push(plan.revision)
                const graph = graphFromRequest(request), nodes = Array.isArray(graph?.nodes) ? graph.nodes.map(record) : []
                const analyst = nodes.find(node => node?.key === "original-analyst")
                expect(analyst).toMatchObject({ status: "waiting", dependsOn: ["original-scout"],
                  verification: { role: "analyst", criteria: [{ id: "finding-count" }] } })
                const analystTaskId = typeof analyst?.taskId === "string" ? analyst.taskId : ""
                expect(analystTaskId).not.toBe("")
                const analystDispatch = await db.query('SELECT "id" FROM "agent_outbox" WHERE "aggregateId" = $1 AND "topic" = $2 AND "idempotencyKey" = $3',
                  [sessionId, "agent.subagent.dispatch", "subagent-dispatch:" + analystTaskId])
                expect(analystDispatch.rowCount).toBe(0)
                const taskId = taskIdsByKey(plan.nodes, ["original-scout"])[0]!
                rootStage = "after_initial_wait"
                yield { type: "tool_call_completed", callId: rootCall("initial-wait"), name: "agent.wait", arguments: {
                  idempotencyKey: rootCall("initial-wait"), taskIds: [taskId], mode: "all", timeoutMs: 30_000,
                } }
                yield { type: "completed", finishReason: "tool_calls" }; return
              }
              if (rootStage === "after_initial_wait") {
                initialWaitStage = "read_wait_receipt"
                initialWaitReceipt = initialWaitReceiptProjection(request, rootCall("initial-wait"))
                const wait = waitResult(request, rootCall("initial-wait"))
                const task = record(Array.isArray(wait.tasks) ? wait.tasks[0] : null)
                initialWaitStage = "read_graph"
                const graph = graphFromRequest(request), nodes = Array.isArray(graph?.nodes) ? graph.nodes.map(record) : []
                initialWaitStage = "validate_scout_task"
                if (wait.status !== "ready" || task?.status !== "failed" || nodes.find(node => node?.key === "original-scout")?.status !== "failed") {
                  throw new Error("Initial Scout did not durably fail its typed criterion")
                }
                initialWaitStage = "verify_scout"
                expectFailedVerification(task, "candidate-count")
                initialWaitStage = "validate_analyst_dependency"
                const initialAnalyst = nodes.find(node => node?.key === "original-analyst")
                expect(initialAnalyst).toMatchObject({ status: "waiting", dependsOn: ["original-scout"] })
                const initialAnalystTaskId = typeof initialAnalyst?.taskId === "string" ? initialAnalyst.taskId : ""
                expect(initialAnalystTaskId).not.toBe("")
                initialWaitStage = "read_pending_analyst"
                const pendingAnalyst = await db.query<{ status: string; result: unknown; failureReason: string | null }>(
                  'SELECT task."status", task."result", task."failureReason" FROM "sub_agent_tasks" AS task ' +
                  'JOIN "agent_sessions" AS session ON session."id" = task."sessionId" ' +
                  'JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId" ' +
                  'WHERE task."id" = $1 AND task."sessionId" = $2 AND task."turnId" = $3 ' +
                  'AND task."rootTaskId" = $4 AND task."parentTaskId" = $4 AND session."userId" = $5 AND turn."userId" = $5',
                  [initialAnalystTaskId, sessionId, turnId, rootTaskId, userId])
                expect(pendingAnalyst.rows).toEqual([{ status: "waiting", result: null, failureReason: null }])
                initialWaitStage = "check_analyst_dispatch"
                const noAnalystDispatch = await db.query('SELECT "id" FROM "agent_outbox" WHERE "aggregateId" = $1 AND "topic" = $2 AND "idempotencyKey" = $3',
                  [sessionId, "agent.subagent.dispatch", "subagent-dispatch:" + initialAnalystTaskId])
                expect(noAnalystDispatch.rowCount).toBe(0)
                const originalTaskId = task?.taskId
                const revision = graph?.revision
                if (typeof originalTaskId !== "string" || !Number.isSafeInteger(revision)) throw new Error("Original Scout identity was absent")
                initialWaitStage = "prepare_repair_plan"
                rootStage = "repair1_wait"
                yield { type: "tool_call_completed", callId: rootCall("repair1-plan"), name: "agent.plan", arguments: {
                  expectedRevision: revision, nodes: [{ key: "repair-one", templateId: "scout",
                    goal: "Retry the original Dublin search once", successCriteria: ["Return one evidence-bound candidate"],
                    dependsOn: [], verification: scoutVerification,
                    repairOf: { nodeKey: "original-scout", taskId: originalTaskId, criterionIds: ["candidate-count"] } }],
                } }
                yield { type: "completed", finishReason: "tool_calls" }; return
              }
              if (rootStage === "repair1_wait") {
                const plan = acceptedPlan(request, rootCall("repair1-plan"))
                acceptedPlanRevisions.push(plan.revision)
                const taskId = taskIdsByKey(plan.nodes, ["repair-one"])[0]!
                rootStage = "after_repair1_wait"
                yield { type: "tool_call_completed", callId: rootCall("repair1-wait"), name: "agent.wait", arguments: {
                  idempotencyKey: rootCall("repair1-wait"), taskIds: [taskId], mode: "all", timeoutMs: 30_000,
                } }
                yield { type: "completed", finishReason: "tool_calls" }; return
              }
              if (rootStage === "after_repair1_wait") {
                try { repair1WaitFailure = repairWaitFailureProjection(request, rootCall("repair1-wait"), "repair-one") }
                catch { repair1WaitFailure = { available: false } }
                const wait = waitResult(request, rootCall("repair1-wait")), task = record(Array.isArray(wait.tasks) ? wait.tasks[0] : null)
                const graph = graphFromRequest(request), originalTaskId = (Array.isArray(graph?.nodes) ? graph.nodes.map(record) : [])
                  .find(node => node?.key === "original-scout")?.taskId
                if (wait.status !== "ready" || task?.status !== "failed") throw new Error("First repair Worker did not fail")
                expectFailedVerification(task, "candidate-count")
                const revision = graph?.revision
                if (typeof originalTaskId !== "string" || !Number.isSafeInteger(revision)) throw new Error("Repair target was absent")
                rootStage = "repair2_wait"
                yield { type: "tool_call_completed", callId: rootCall("repair2-plan"), name: "agent.plan", arguments: {
                  expectedRevision: revision, nodes: [{ key: "repair-two", templateId: "scout",
                    goal: "Retry the same original Dublin search again", successCriteria: ["Return one evidence-bound candidate"],
                    dependsOn: [], verification: scoutVerification,
                    repairOf: { nodeKey: "original-scout", taskId: originalTaskId, criterionIds: ["candidate-count"] } }],
                } }
                yield { type: "completed", finishReason: "tool_calls" }; return
              }
              if (rootStage === "repair2_wait") {
                const plan = acceptedPlan(request, rootCall("repair2-plan")), taskId = taskIdsByKey(plan.nodes, ["repair-two"])[0]!
                acceptedPlanRevisions.push(plan.revision)
                rootStage = "after_repair2_wait"
                yield { type: "tool_call_completed", callId: rootCall("repair2-wait"), name: "agent.wait", arguments: {
                  idempotencyKey: rootCall("repair2-wait"), taskIds: [taskId], mode: "all", timeoutMs: 30_000,
                } }
                yield { type: "completed", finishReason: "tool_calls" }; return
              }
              if (rootStage === "after_repair2_wait") {
                try { repair2WaitFailure = repairWaitFailureProjection(request, rootCall("repair2-wait"), "repair-two") }
                catch { repair2WaitFailure = { available: false } }
                let checkStage = "read_wait"
                try {
                  const wait = waitResult(request, rootCall("repair2-wait"))
                  checkStage = "inspect_wait"
                  const task = record(Array.isArray(wait.tasks) ? wait.tasks[0] : null)
                  checkStage = "read_graph"
                  const graph = graphFromRequest(request), nodes = Array.isArray(graph?.nodes) ? graph.nodes.map(record) : []
                  checkStage = "validate_wait"
                  if (wait.status !== "ready" || task?.status !== "failed" || nodes.find(node => node?.key === "original-scout")?.status !== "failed") {
                    throw new Error("Second repair Worker did not durably fail against the original criterion")
                  }
                  checkStage = "verify_repair"
                  expectFailedVerification(task, "candidate-count")
                  checkStage = "validate_source"
                  const original = nodes.find(node => node?.key === "original-scout")
                  if (typeof original?.taskId !== "string" || typeof graph?.revision !== "number") throw new Error("Repair exhaustion source was absent")
                  checkStage = "prepare_mixed_plan"
                  const mixed = {
                    expectedRevision: graph.revision,
                    nodes: [
                      { key: "repair-three", templateId: "scout", goal: "Repeat the exhausted original search",
                        successCriteria: ["Return one evidence-bound candidate"], dependsOn: [], verification: scoutVerification,
                        repairOf: { nodeKey: "original-scout", taskId: original.taskId, criterionIds: ["candidate-count"] } },
                      { key: "independent-scout", templateId: "scout", goal: "Search synthetic Dublin roles independently",
                        successCriteria: ["Return one evidence-bound candidate"], dependsOn: [], verification: independentScoutVerification },
                      { key: "independent-analyst", templateId: "analyst", goal: "Analyze the independent Scout evidence",
                        successCriteria: ["Return one evidence-bound finding from the Scout"], dependsOn: ["independent-scout"],
                        verification: analystVerification },
                    ],
                  }
                  mixedProposal = mixed
                  checkStage = "read_denial_counts"
                  deniedBefore = await graphWriteCounts(db, sessionId, turnId!, rootTaskId!)
                  rootStage = "after_mixed_denial"
                  checkStage = "emit_mixed_plan"
                  yield { type: "tool_call_completed", callId: rootCall("mixed-plan"), name: "agent.plan", arguments: mixed }
                  yield { type: "completed", finishReason: "tool_calls" }; return
                } catch (error) {
                  try {
                    repair2WaitFailure = { ...repair2WaitFailure,
                      stageProjection: repairTwoWaitFailureProjection(request, rootCall("repair2-wait"), checkStage) }
                  } catch {
                    repair2WaitFailure = { ...repair2WaitFailure,
                      stageProjection: { available: false, stage: safeDiagnosticEnum(checkStage, AFTER_REPAIR2_WAIT_STAGE_STAGES) } }
                  }
                  throw error
                }
              }
              if (rootStage === "after_mixed_denial") {
                const pair = latestPair(request, rootCall("mixed-plan")), output = record(pair?.result)
                if (!pair || pair.name !== "agent.plan" || pair.isError !== true || output?.code !== "task_graph_repair_retry_exhausted") {
                  throw new Error("Mixed exhausted plan did not return the production denial receipt")
                }
                const persistedMixedProposal = record(pair.input)
                const persistedMixedRevision = persistedMixedProposal?.expectedRevision
                if (!persistedMixedProposal || Object.keys(persistedMixedProposal).sort().join(",") !== "expectedRevision,nodes"
                  || typeof persistedMixedRevision !== "number" || !Number.isSafeInteger(persistedMixedRevision)
                  || !Array.isArray(persistedMixedProposal.nodes)) {
                  throw new Error("Matching durable tool_use omitted the exact mixed plan input")
                }
                expect(persistedMixedProposal).toEqual(mixedProposal)
                deniedAfter = await graphWriteCounts(db, sessionId, turnId!, rootTaskId!)
                if (!deniedBefore || deniedAfter.tasks !== deniedBefore.tasks || deniedAfter.outbox !== deniedBefore.outbox) {
                  throw new Error("Denied mixed plan wrote child or outbox rows")
                }
                expect(output).toMatchObject({ repairBlocks: [{ nodeIndex: 0, criterionIndexes: [0] }], independentNodeWaves: [[1], [2]] })
                const mixedNodes = persistedMixedProposal.nodes.map(record)
                if (mixedNodes.some(node => node === null)) throw new Error("Matching durable tool_use included malformed mixed plan nodes")
                const rawWaves = output.independentNodeWaves
                if (!Array.isArray(rawWaves)) throw new Error("Repair denial omitted independent wave guidance")
                const indexes = rawWaves.flatMap(wave => Array.isArray(wave) ? wave : [])
                if (indexes.some(index => typeof index !== "number" || !Number.isSafeInteger(index))) throw new Error("Wave hint contained an invalid node index")
                const selected = indexes.map(index => mixedNodes[index as number])
                if (selected.length !== 2 || selected.some(node => !node)) throw new Error("Wave hint did not select the Scout and dependent Analyst")
                selectedWaveKeys = selected.map(node => String(record(node)?.key ?? ""))
                const graph = graphFromRequest(request)
                if (!Number.isSafeInteger(graph?.revision) || graph?.revision !== persistedMixedRevision) {
                  throw new Error("Denied plan changed the revision bound to its matching durable tool_use")
                }
                await db.query(`INSERT INTO "Job" ("id", "userId", "company", "role", "location", "status", "url", "description", "source", "updatedAt")
                  VALUES ($1, $2, 'Synthetic Independent Wave', 'Software Engineer', 'Dublin', 'saved',
                    'https://jobs.example.invalid/p3-1854-synthetic', 'Synthetic role for local Worker tools', 'greenhouse', CURRENT_TIMESTAMP)`,
                [jobId, userId])
                freshScoutScriptFailureCategory = undefined
                rootStage = "fresh_wait"
                yield { type: "tool_call_completed", callId: rootCall("fresh-plan"), name: "agent.plan", arguments: {
                  expectedRevision: persistedMixedRevision, nodes: selected,
                } }
                yield { type: "completed", finishReason: "tool_calls" }; return
              }
              if (rootStage === "fresh_wait") {
                const plan = acceptedPlan(request, rootCall("fresh-plan"))
                acceptedPlanRevisions.push(plan.revision)
                const taskIds = taskIdsByKey(plan.nodes, ["independent-scout", "independent-analyst"])
                rootStage = "after_fresh_wait"
                yield { type: "tool_call_completed", callId: rootCall("fresh-wait"), name: "agent.wait", arguments: {
                  idempotencyKey: rootCall("fresh-wait"), taskIds, mode: "all", timeoutMs: 30_000,
                } }
                yield { type: "completed", finishReason: "tool_calls" }; return
              }
              if (rootStage === "after_fresh_wait" || rootStage === "final_repeat") {
                let checkStage = "read_wait"
                try {
                  const wait = waitResult(request, rootCall("fresh-wait"))
                  checkStage = "inspect_wait"
                  const tasks = Array.isArray(wait.tasks) ? wait.tasks.map(record) : []
                  checkStage = "read_graph"
                  const graph = graphFromRequest(request), nodes = Array.isArray(graph?.nodes) ? graph.nodes.map(record) : []
                  checkStage = "validate_wait"
                  if (wait.status !== "ready" || tasks.length !== 2
                    || !tasks.some(task => task?.role === "scout" && task.status === "completed")
                    || !tasks.some(task => task?.role === "analyst" && task.status === "completed")) {
                    throw new Error("Root did not receive both production verified child results through agent.wait")
                  }
                  checkStage = "verify_scout"
                  expectPassedVerification(tasks.find(task => task?.role === "scout"), ["independent-candidate-count"])
                  checkStage = "verify_analyst"
                  expectPassedVerification(tasks.find(task => task?.role === "analyst"), ["finding-count", "findings-from-scout"])
                  checkStage = "verify_projected_graph"
                  const original = nodes.find(node => node?.key === "original-scout")
                  const analyst = nodes.find(node => node?.key === "independent-analyst")
                  if (original?.status !== "failed" || analyst?.status !== "completed") throw new Error("Root current graph lost the unresolved original criterion or completed Analyst")
                  checkStage = "complete"
                  rootWaitRead = true
                  rootStage = "final_repeat"
                  yield { type: "text_delta", text: "The independent Scout and Analyst completed, but the original candidate-count criterion remains failed; the Objective is unresolved." }
                  yield { type: "completed", finishReason: "stop" }; return
                } catch (error) {
                  try {
                    const projection = freshWaitFailureProjection(request, rootCall("fresh-wait"), checkStage)
                    const durableChildren = rootTaskId && turnId
                      ? await freshWaitDurableChildDiagnostic(db, request, { sessionId, turnId, rootTaskId, userId })
                      : { available: false, reason: "root_scope_missing" }
                    freshWaitFailure = { ...projection, durableChildren,
                      analystStream: {
                        stage: safeDiagnosticEnum(independentAnalystStage, FRESH_ANALYST_STREAM_STAGES),
                        round: Math.min(3, Math.max(0, independentAnalystRound)),
                      } }
                  }
                  catch { freshWaitFailure = { available: false, stage: safeDiagnosticEnum(checkStage, FRESH_WAIT_DIAGNOSTIC_STAGES) } }
                  throw error
                }
              }
              throw new Error("Independent-wave Root reached an unexpected scripted stage")
            },
          }
          return { adapter, registry: {} as never, candidates: [] }
        },
      })
      phase = "create_child_executor"
      const { createProductionChildExecutor } = await import("./production-child-runtime.js")
      const childExecutor = createProductionChildExecutor({ pool: db,
        authorizeUsage: async () => ({ outputReservationRequired: false, maxOutputTokens: null,
          settle: async () => undefined, settleUnknown: async () => undefined }),
        modelRuntimeFactory: ({ task }) => {
          if (task.userId !== userId || task.sessionId !== sessionId || task.turnId !== turnId
            || task.rootTaskId !== rootTaskId || task.parentTaskId !== rootTaskId
            || (task.role !== "scout" && task.role !== "analyst")) throw new Error("Child Worker escaped exact synthetic owner/Root scope")
          let round = 0
          const repairOneScout = task.role === "scout" && task.goal === "Retry the original Dublin search once"
          const freshIndependentScout = task.role === "scout" && task.goal === "Search synthetic Dublin roles independently"
          const searchInput = { target: "Software Engineer", location: "Dublin", page: 1, limit: 10 }
          const callId = `p3-1854-read:${task.id}:${task.attemptCount}`
          const adapter: ModelAdapter = {
            id: `p3-1854-scripted-${task.role}`, profile,
            async *stream(request: HarnessModelRequest) {
              if (repairOneScout) repairScoutStage = "request_scope_check"
              if (freshIndependentScout) freshScoutStage = "request_scope_check"
              if (task.role === "analyst") independentAnalystStage = "request_scope_check"
              if (request.metadata.userId !== userId || request.metadata.sessionId !== sessionId
                || request.metadata.turnId !== turnId || request.metadata.taskId !== task.id) {
                if (repairOneScout) repairScoutStage = "request_scope_rejected"
                if (freshIndependentScout) freshScoutStage = "request_scope_rejected"
                if (task.role === "analyst") independentAnalystStage = "request_scope_rejected"
                throw new Error("Child model request escaped its exact task scope")
              }
              round += 1
              if (repairOneScout) {
                repairScoutRound = Math.min(3, round)
                repairScoutStage = "round_started"
              }
              if (freshIndependentScout) {
                freshScoutRound = Math.min(3, round)
                freshScoutStage = "round_started"
              }
              if (task.role === "analyst") {
                independentAnalystRound = Math.min(3, round)
                independentAnalystStage = "round_started"
              }
              if (task.role === "scout") {
                if (round === 1) {
                  if (repairOneScout) repairScoutStage = "search_tool_contract_check"
                  if (freshIndependentScout) freshScoutStage = "search_tool_contract_check"
                  const searchVisible = request.tools.some(tool => record(tool)?.name === "jobs.search")
                  if (task.goal === "Search synthetic Dublin roles independently" && !searchVisible) {
                    freshScoutScriptFailureCategory = "missing_search_tool"
                  }
                  expect(request.tools.map(tool => record(tool)?.name)).toContain("jobs.search")
                  childToolsSeen.add(`jobs.search:${task.id}`)
                  if (repairOneScout) repairScoutStage = "search_requested"
                  if (freshIndependentScout) freshScoutStage = "search_requested"
                  yield { type: "tool_call_completed", callId, name: "jobs.search", arguments: searchInput }
                  if (repairOneScout) repairScoutStage = "completion_emitted"
                  if (freshIndependentScout) freshScoutStage = "completion_emitted"
                  yield { type: "completed", finishReason: "tool_calls" }; return
                }
                if (round !== 2) {
                  if (repairOneScout) repairScoutStage = "unexpected_round"
                  if (freshIndependentScout) freshScoutStage = "unexpected_round"
                  if (task.goal === "Search synthetic Dublin roles independently") {
                    freshScoutScriptFailureCategory = "unexpected_scout_round"
                  }
                  throw new Error("Scout Worker received an unexpected model round")
                }
                if (repairOneScout) repairScoutStage = "search_receipt_check"
                if (freshIndependentScout) freshScoutStage = "search_receipt_check"
                const pair = latestPair(request, callId), output = record(pair?.result)
                const jobs = Array.isArray(output?.jobs) ? output.jobs.map(record) : []
                const hasToolUse = request.messages.some(message => message.role === "assistant"
                  && message.content.some(part => part.type === "tool_use" && part.id === callId))
                const hasToolResult = request.messages.some(message =>
                  message.content.some(part => part.type === "tool_result" && part.toolUseId === callId))
                const hasStringToolResult = request.messages.some(message =>
                  message.content.some(part => part.type === "tool_result" && part.toolUseId === callId
                    && typeof part.content === "string"))
                const receiptIssue = !hasToolUse ? "missing_tool_use"
                  : !hasToolResult ? "missing_tool_result"
                    : !hasStringToolResult ? "result_content_invalid"
                      : !pair ? "result_parse_invalid"
                        : pair.name !== "jobs.search" ? "wrong_tool"
                          : pair.isError ? "tool_error"
                            : output?.page !== 1 ? "page_mismatch"
                              : typeof output?.hasMore !== "boolean" ? "has_more_invalid" : null
                if (repairOneScout) repairScoutReceiptState = receiptIssue ?? "accepted"
                if (freshIndependentScout) freshScoutReceiptState = receiptIssue ?? "accepted"
                if (receiptIssue || !pair || !output) {
                  if (repairOneScout) repairScoutStage = "search_receipt_rejected"
                  if (freshIndependentScout) freshScoutStage = "search_receipt_rejected"
                  if (task.goal === "Search synthetic Dublin roles independently") {
                    freshScoutScriptFailureCategory = "search_receipt_invalid"
                  }
                  throw new Error("Scout did not observe the actual jobs.search result")
                }
                if (task.goal.includes("independently")) {
                  if (freshIndependentScout) freshScoutStage = "independent_job_check"
                  const job = jobs.find(item => item?.id === jobId)
                  if (!job || output.hasMore !== false) {
                    if (freshIndependentScout) freshScoutStage = "independent_job_rejected"
                    if (task.goal === "Search synthetic Dublin roles independently") {
                      freshScoutScriptFailureCategory = "synthetic_job_missing"
                    }
                    throw new Error("Independent Scout missed the synthetic owner job")
                  }
                  if (freshIndependentScout) freshScoutStage = "independent_job_accepted"
                  const evidence = { id: `read:job:${jobId}`, kind: "job", ref: jobId, source: "greenhouse" }
                  if (freshIndependentScout) freshScoutStage = "result_payload_emitted"
                  yield { type: "text_delta", text: JSON.stringify({ schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed",
                    candidates: [{ jobId, source: "greenhouse", url: null, evidenceIds: [evidence.id] }], evidence: [evidence],
                    summary: "Found one synthetic owner-scoped Dublin role" }) }
                } else {
                  if (jobs.length !== 0 || output.hasMore !== false) throw new Error("Exhausted Scout unexpectedly found a candidate")
                  if (repairOneScout) repairScoutStage = "empty_result_validated"
                  if (repairOneScout) repairScoutStage = "result_payload_emitted"
                  yield { type: "text_delta", text: JSON.stringify({ schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed",
                    candidates: [], evidence: [], summary: "No matching result on the synthetic first search page" }) }
                }
                if (repairOneScout) repairScoutStage = "completion_emitted"
                if (freshIndependentScout) freshScoutStage = "completion_emitted"
                yield { type: "completed", finishReason: "stop" }; return
              }
              if (round === 1) {
                independentAnalystStage = "dependency_context_read"
                const deps = dependencyContext(request), items = deps.items as unknown[]
                independentAnalystStage = "dependency_context_ready"
                const source = items.map(record).find(item => item?.dependencyKey === "independent-scout")
                const result = record(source?.result), candidates = Array.isArray(result?.candidates) ? result.candidates.map(record) : []
                independentAnalystStage = "dependency_shape_check"
                if (source?.role !== "scout" || source.taskStatus !== "completed" || candidates.length !== 1
                  || candidates[0]?.jobId !== jobId) {
                  independentAnalystStage = "dependency_rejected"
                  throw new Error("Analyst did not receive the persisted Scout result")
                }
                independentAnalystStage = "dependency_verification_check"
                try { expectPassedVerification({ taskGraphVerificationReport: source.verification }, ["independent-candidate-count"]) }
                catch (error) { independentAnalystStage = "dependency_verification_rejected"; throw error }
                independentAnalystStage = "tool_contract_check"
                if (!request.tools.map(tool => record(tool)?.name).includes("jobs.get")) {
                  independentAnalystStage = "tool_unavailable"
                  throw new Error("Analyst did not receive the jobs.get tool")
                }
                childToolsSeen.add(`jobs.get:${task.id}`)
                independentAnalystStage = "jobs_get_requested"
                yield { type: "tool_call_completed", callId, name: "jobs.get", arguments: { jobId } }
                yield { type: "completed", finishReason: "tool_calls" }; return
              }
              if (round !== 2) {
                independentAnalystStage = "unexpected_round"
                throw new Error("Analyst Worker received an unexpected model round")
              }
              independentAnalystStage = "second_round_entered"
              const pair = latestPair(request, callId), output = record(pair?.result), job = record(output?.job)
              independentAnalystStage = "jobs_get_receipt_check"
              if (pair?.name !== "jobs.get" || pair.isError || job?.id !== jobId || job.source !== "greenhouse") {
                independentAnalystStage = "jobs_get_receipt_rejected"
                throw new Error("Analyst did not observe the actual jobs.get result")
              }
              independentAnalystStage = "jobs_get_receipt_accepted"
              const evidence = { id: `read:job:${jobId}`, kind: "job", ref: jobId, source: "greenhouse" }
              independentAnalystStage = "final_payload_emitted"
              yield { type: "text_delta", text: JSON.stringify({ schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst", status: "completed",
                findings: [{ jobId, score: 8.5, evidenceIds: [evidence.id] }], evidence: [evidence],
                summary: "Analyzed the synthetic Scout result using the job record" }) }
              independentAnalystStage = "final_completion_emitted"
              yield { type: "completed", finishReason: "stop" }
            },
          }
          return adapter
        },
      })
      const { createTurnQueue } = await import("../turns/turn-queue.js")
      phase = "create_bootstrap"
      bootstrap = await workerModule.createProductionWorkerBootstrap({ pool: db, runtime, ownerId,
        turnQueueFactory: createTurnQueue, turnRecoveryIntervalMs: 100,
        waitResolver: { intervalMs: 10, batchSize: 10, ownerId: `p3-1854-wait-resolver-${suffix}` },
        subagents: { execute: childExecutor, intervalMs: 10 } })

      phase = "wait_for_terminal"
      const terminal = await waitForTerminal(db, turnId)
      phase = "verify_terminal"
      expect(terminal.status).toBe("failed")
      if (!rootWaitRead && rootTaskId) {
        const diagnostic = await rootTerminalFailureDiagnostic(db, { sessionId, turnId, rootTaskId, userId, rootStage, terminal,
          freshScoutScriptFailureCategory })
        console.error("INDEPENDENT_WAVES_ROOT_TERMINAL_FAILURE " + JSON.stringify(diagnostic))
      }
      expect(rootWaitRead).toBe(true)
      expect(selectedWaveKeys).toEqual(["independent-scout", "independent-analyst"])
      expect(deniedBefore).toEqual(deniedAfter)

      phase = "read_graph"
      const graphRead = await db.query<{ content: unknown; revision: number }>(
        `SELECT item."content", item."revision" FROM "agent_items" AS item
         JOIN "agent_sessions" AS session ON session."id" = item."sessionId"
         JOIN "agent_turns" AS turn ON turn."id" = item."turnId" AND turn."sessionId" = item."sessionId"
         WHERE item."id" = $1 AND item."sessionId" = $2 AND item."turnId" = $3 AND item."taskId" = $4
           AND item."type" = 'task_graph' AND session."userId" = $5 AND turn."userId" = $5`,
        [taskGraphItemId(rootTaskId!), sessionId, turnId, rootTaskId, userId])
      expect(graphRead.rows).toHaveLength(1)
      const graph = record(graphRead.rows[0]?.content), nodes = Array.isArray(graph?.nodes) ? graph.nodes.map(record) : []
      const taskIds = new Map(nodes.flatMap(node => typeof node?.key === "string" && typeof node.taskId === "string"
        ? [[node.key, node.taskId] as const] : []))
      const graphEvents = await db.query<{ type: string; taskId: string | null; payload: unknown }>(
        `SELECT event."type", event."taskId", event."payload" FROM "agent_events" AS event
         JOIN "agent_sessions" AS session ON session."id" = event."sessionId"
         JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId"
         WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."itemId" = $3
           AND session."userId" = $4 AND turn."userId" = $4 ORDER BY event."sequence" ASC`,
        [sessionId, turnId, taskGraphItemId(rootTaskId!), userId])
      const persistedEvents = graphEvents.rows.map(event => ({ ...event, body: record(event.payload) }))
      const planEvents = persistedEvents.filter(event => event.body?.kind === "proposal")
      const lifecycleEvents = persistedEvents.filter(event => event.body?.kind === "lifecycle")
      try {
        expect(persistedEvents).toHaveLength(16)
        expect(planEvents).toHaveLength(4)
        expect(planEvents.every(event => event.taskId === rootTaskId)).toBe(true)
        expect(planEvents[0]?.type).toBe("item.started")
        expect(planEvents.slice(1).every(event => event.type === "item.delta")).toBe(true)
        expect(planEvents.map(event => event.body?.revision)).toEqual(acceptedPlanRevisions)
        expect(acceptedPlanRevisions).toHaveLength(4)
        expect(lifecycleEvents).toHaveLength(12)
        expect(persistedEvents.every(event => record(event.body?.item)?.revision === event.body?.revision)).toBe(true)
        expect(lifecycleEvents.every(event => record(event.body?.event)?.expectedRevision === Number(event.body?.revision) - 1)).toBe(true)
        const expectedLifecycle: ReadonlyArray<readonly [string, readonly string[]]> = [
          ["original-scout", ["task.started", "task.failed"]],
          ["original-analyst", ["task.cancelled"]],
          ["repair-one", ["task.started", "task.failed"]],
          ["repair-two", ["task.started", "task.failed"]],
          ["independent-scout", ["task.started", "task.completed"]],
          ["independent-analyst", ["task.queued", "task.started", "task.completed"]],
        ]
        for (const [key, types] of expectedLifecycle) {
          const taskId = taskIds.get(key)
          const transitions = lifecycleEvents.filter(event => event.taskId === taskId)
            .map(event => record(event.body?.event)?.type)
          expect(transitions).toEqual(types)
        }
        const graphRevisions = persistedEvents.map(event => event.body?.revision)
        expect(graphRevisions).toEqual(Array.from({ length: 16 }, (_, index) => index + 1))
        expect(graphRevisions.at(-1)).toBe(graphRead.rows[0]?.revision)
        expect(lifecycleEvents.at(-1)).toMatchObject({
          type: "item.delta", taskId: taskIds.get("original-analyst"),
          body: { kind: "lifecycle", revision: 16,
            event: { type: "task.cancelled", nodeKey: "original-analyst", expectedRevision: 15 } },
        })
      } catch (error) {
        try {
          console.error("INDEPENDENT_WAVES_GRAPH_EVENT_SHAPE " + JSON.stringify({
            graphRevision: safeDiagnosticInteger(graphRead.rows[0]?.revision),
            ...graphEventShapeDiagnostic(persistedEvents, taskIds),
          }))
        } catch {
          console.error("INDEPENDENT_WAVES_GRAPH_EVENT_SHAPE projection_unavailable")
        }
        throw error
      }
      expect(nodes.map(node => node?.key)).toEqual([
        "original-scout", "original-analyst", "repair-one", "repair-two", "independent-scout", "independent-analyst",
      ])
      expect(nodes.every(node => node !== null && !Object.hasOwn(node, "status") && !Object.hasOwn(node, "failureReason"))).toBe(true)
      expect(nodes.find(node => node?.key === "original-analyst")?.dependsOn).toEqual(["original-scout"])
      expect(nodes.find(node => node?.key === "independent-analyst")?.dependsOn).toEqual(["independent-scout"])
      expect(nodes.some(node => node?.key === "repair-three")).toBe(false)
      const originalAnalystTaskId = taskIds.get("original-analyst")
      if (!originalAnalystTaskId) throw new Error("Original Analyst task identity is missing")

      phase = "read_children"
      const childRows = await db.query<{ id: string; role: string; status: string; result: unknown; failureReason: string | null }>(
        `SELECT task."id", task."role", task."status", task."result", task."failureReason"
         FROM "sub_agent_tasks" AS task JOIN "agent_sessions" AS session ON session."id" = task."sessionId"
         JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId"
         WHERE task."sessionId" = $1 AND task."turnId" = $2 AND task."rootTaskId" = $3
           AND task."parentTaskId" = $3 AND task."role" IN ('scout', 'analyst')
           AND session."userId" = $4 AND turn."userId" = $4 ORDER BY task."id"`,
        [sessionId, turnId, rootTaskId, userId])
      expect(childRows.rows).toHaveLength(6)
      const byId = new Map(childRows.rows.map(row => [row.id, row] as const))
      const originalAnalyst = byId.get(taskIds.get("original-analyst") ?? "")
      expect(originalAnalyst).toMatchObject({ role: "analyst", status: "cancelled", result: null, failureReason: "Root task failed." })
      for (const key of ["original-scout", "repair-one", "repair-two"]) {
        const row = byId.get(taskIds.get(key) ?? "")
        expect(row).toMatchObject({ role: "scout", status: "failed", failureReason: "task_graph_verification_failed" })
        expectFailedVerification(row?.result, "candidate-count")
      }
      for (const [key, role, criteria] of [
        ["independent-scout", "scout", ["independent-candidate-count"]],
        ["independent-analyst", "analyst", ["finding-count", "findings-from-scout"]],
      ] as const) {
        const row = byId.get(taskIds.get(key) ?? "")
        expect(row).toMatchObject({ role, status: "completed", failureReason: null })
        expectPassedVerification(row?.result, criteria)
      }
      expect(childToolsSeen.size).toBe(5)
      phase = "read_child_receipts"
      for (const [key, id] of taskIds) {
        const receipts = await db.query<{ type: string; toolName: string | null }>(
          `SELECT item."type", item."content"->>'toolName' AS "toolName" FROM "agent_items" AS item
           JOIN "agent_sessions" AS session ON session."id" = item."sessionId"
           JOIN "agent_turns" AS turn ON turn."id" = item."turnId" AND turn."sessionId" = item."sessionId"
           WHERE item."sessionId" = $1 AND item."turnId" = $2 AND item."taskId" = $3
             AND item."type" = 'tool_call' AND session."userId" = $4 AND turn."userId" = $4`,
          [sessionId, turnId, id, userId])
        if (key === "original-analyst") {
          expect(receipts.rows).toHaveLength(0)
          continue
        }
        expect(receipts.rows).toHaveLength(1)
        expect(receipts.rows[0]?.toolName).toBe(key === "independent-analyst" ? "jobs.get" : "jobs.search")
      }
      phase = "read_dispatches"
      const dispatches = await db.query<{ count: number }>(
        `SELECT COUNT(*)::int AS "count" FROM "agent_outbox" AS outbox
         WHERE outbox."aggregateId" = $1 AND outbox."topic" = 'agent.subagent.dispatch'
           AND outbox."idempotencyKey" = ANY($2::text[])`,
        [sessionId, [...taskIds.values()].map(id => `subagent-dispatch:${id}`)])
      expect(dispatches.rows[0]?.count).toBe(5)
      const originalAnalystDispatches = await db.query(
        `SELECT "id" FROM "agent_outbox" WHERE "aggregateId" = $1 AND "topic" = 'agent.subagent.dispatch'
           AND "idempotencyKey" = $2`,
        [sessionId, `subagent-dispatch:${originalAnalystTaskId}`])
      expect(originalAnalystDispatches.rowCount).toBe(0)

      const finalResponse = record(typeof terminal.finalResponse === "string"
        ? JSON.parse(terminal.finalResponse) as unknown : terminal.finalResponse)
      expect(finalResponse).toMatchObject({ schemaVersion: "agent-harness.v2.final", completed: false })
      phase = "read_final_events"
      const completedEvents = await db.query(
        `SELECT 1 FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "type" = 'turn.completed'`,
        [sessionId, turnId])
      expect(completedEvents.rows).toHaveLength(0)
      const finalRejections = await db.query<{ payload: unknown }>(
        `SELECT event."payload" FROM "agent_events" AS event
         JOIN "agent_sessions" AS session ON session."id" = event."sessionId"
         JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId"
         WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."taskId" = $3
           AND event."type" = 'final.rejected' AND session."userId" = $4 AND turn."userId" = $4`,
        [sessionId, turnId, rootTaskId, userId])
      expect(finalRejections.rows.length).toBeGreaterThan(0)
      expect(finalRejections.rows.some(row => record(row.payload)?.blocker === "task_graph_verification_unverified")).toBe(true)
    } catch (error) {
      testFailureObserved = true
      emitDiagnostic("failure")
      throw error
    } finally {
      try {
        phase = "cleanup_bootstrap"
        await bootstrap?.close()
        if (userSeeded) {
          phase = "cleanup_rows"
          await db.query(`DELETE FROM "agent_outbox" WHERE "aggregateId" = $1`, [sessionId])
          await db.query(`DELETE FROM "User" WHERE "id" = $1`, [userId])
        }
        phase = "cleanup_database"
        await db.end()
        if (redis.status !== "end") { phase = "cleanup_redis"; try { await redis.quit() } catch { redis.disconnect() } }
      } catch (error) {
        emitDiagnostic("cleanup_failure")
        if (!testFailureObserved) throw error
      } finally {
        phase = "cleanup_test_state"
        if (priorStalled === undefined) delete process.env.BULLMQ_STALLED_INTERVAL_MS
        else process.env.BULLMQ_STALLED_INTERVAL_MS = priorStalled
        vi.doUnmock("../../redis.js")
        clearTimeout(diagnosticTimer)
      }
    }
  }, 180_000)
})

async function graphWriteCounts(pool: Pool, sessionId: string, turnId: string, rootTaskId: string): Promise<{ tasks: number; outbox: number }> {
  const [tasks, outbox] = await Promise.all([
    pool.query<{ count: number }>(`SELECT COUNT(*)::int AS "count" FROM "sub_agent_tasks"
      WHERE "sessionId" = $1 AND "turnId" = $2 AND "rootTaskId" = $3 AND "parentTaskId" = $3 AND "role" <> 'orchestrator'`,
    [sessionId, turnId, rootTaskId]),
    pool.query<{ count: number }>(`SELECT COUNT(*)::int AS "count" FROM "agent_outbox"
      WHERE "aggregateId" = $1 AND "topic" = 'agent.subagent.dispatch'`, [sessionId]),
  ])
  return { tasks: tasks.rows[0]?.count ?? -1, outbox: outbox.rows[0]?.count ?? -1 }
}
