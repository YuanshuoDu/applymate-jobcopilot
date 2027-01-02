import { randomUUID } from "node:crypto"
import { spawn, type ChildProcess } from "node:child_process"
import { fileURLToPath } from "node:url"
import { Queue } from "bullmq"
import { Redis } from "ioredis"
import { Pool, type PoolClient } from "pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, validateTaskGraphVerificationContract } from "../planning/task-graph-verification.js"
import { TASK_GRAPH_TEMPLATES } from "../subagents/task-graph-template-definitions.js"
import { templatesForInteractiveScoutDelegation } from "../subagents/nested-scout-profile.js"
import { TASK_GRAPH_ITEM_TYPE, parseTaskGraphSnapshot, taskGraphItemId, taskGraphProposalKey } from "../subagents/task-graph-snapshot.js"
import { CHILD_STEP_RESERVATION_POLICY, taskGraphChildStepReservationPolicy } from "./turn-engine-child-step-reservation-ledger.js"
import { redactJobReadOutput } from "../tools/job-read-output-redaction.js"
import { ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, readRootStepReservations } from "./turn-engine-root-step-reservations.js"
import { rootBudgetWaitCandidateStepId } from "../subagents/root-budget-wait-protocol.js"
import { turnJobId } from "./recovery-scanner-common.js"
import { parseTurnJobPayload, renewTurnLease } from "./lease.js"
import { sameRootBudgetWaitJsonSnapshot } from "./root-budget-wait-wake-store.js"
import { snapshotRootBudgetWaitModelRequest } from "./root-budget-wait-binding-store.js"
import { toRepositoryJson } from "./turn-engine-types.js"
import { createPgRootTaskStore } from "../subagents/root-task-store.js"
// @ts-expect-error The test-only MJS fixture helper has no TypeScript declaration file.
import { rootBudgetWaitRequestSnapshotProjection, rootBudgetWaitResumeErrorCodeCategory, rootBudgetWaitResumeErrorNameCategory, rootBudgetWaitResumeFailureCategory, rootBudgetWaitStateLoadQueryPhase } from "../../queue/root-budget-wait-process-restart.fixture-support.mjs"

const DATABASE_NAME = "applymate_agent_brain_ci"
const fixturePath = fileURLToPath(new URL("../../queue/root-budget-wait-process-restart.fixture.mjs", import.meta.url))
const workerCwd = fileURLToPath(new URL("../../..", import.meta.url))
const webTsconfigPath = fileURLToPath(new URL("../../../../web/tsconfig.json", import.meta.url))
const ROOT_BUDGET_WAIT_RESUME_TEST_DIAGNOSTICS_ENV = "AGENT_ROOT_BUDGET_WAIT_RESUME_TEST_DIAGNOSTICS"
const childTimeoutMs = 8_000
const workerOneWaitTimeoutMs = 70_000
const workerTwoCompletionTimeoutMs = 150_000
const workerTwoContextTimeoutMs = 90_000
const workerTwoTerminalTimeoutMs = 90_000
// The outer budget covers Worker 1 setup/restart plus Worker 2's sequential 330s phases and cleanup.
const processRestartIntegrationTimeoutMs = 600_000

type WorkerChild = ChildProcess & { output: string[]; errors: string[] }
type FixtureIds = { suffix: string; userId: string; sessionId: string; jobId: string; turnId?: string; waitId?: string; rootTaskId?: string; childTaskId?: string }
type WaitSnapshot = { waitId: string; waitStepId: string; rootTaskId: string; childTaskId: string; executionMode: null }
type TestPausableQueue = { isPaused(): Promise<boolean>; pause(): Promise<unknown>; resume(): Promise<unknown> }
type PauseOwnership = { mayBePausedByTest: boolean }
type FixtureDiagnosticSource = Pick<WorkerChild, "output" | "errors">
type JsonRecord = Record<string, unknown>

function jsonRecord(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : null
}

async function loadRootPlanFailureCategory(): Promise<(error: unknown) => string> {
  const supportPath = fileURLToPath(new URL("../../queue/root-budget-wait-process-restart.fixture-support.mjs", import.meta.url))
  const support = jsonRecord(await import(supportPath))
  const classify = support?.rootBudgetPlanFailureCategory
  if (typeof classify !== "function") throw new Error("root_budget_plan_failure_classifier_unavailable")
  return classify as (error: unknown) => string
}

const ROOT_PLAN_FAILURE_CATEGORIES = new Set(["scout_contract", "scout_envelope", "reservation_history", "root_budget_history",
  "continuation_budget", "template_policy", "dependency_verification", "event_outbox", "session_sequence",
  "graph_item_revision", "database_failure", "other"])

function safeRootPlanFailureCategory(lines: readonly string[]): string {
  const marker = lines.find(line => line.startsWith("ROOT_PLAN_SCHEDULE_FAILURE "))
  if (!marker) return "none"
  const match = /^ROOT_PLAN_SCHEDULE_FAILURE ([a-z_]+)$/.exec(marker)
  return match && ROOT_PLAN_FAILURE_CATEGORIES.has(match[1]!) ? match[1]! : "unavailable"
}

type PlanReceiptDiagnosticCounts = Readonly<{
  planCalls: number; completedCalls: number; failedCalls: number; acceptedResults: number; failedResults: number;
  reservationHistoryRejections: number; revisionRejections: number; proposalEvents: number; acceptedProposalEvents: number;
  proposalStartEvents: number; proposalDeltaEvents: number; planFailureCategory: string | null
}>

function safePlanReceiptDiagnostic(counts: PlanReceiptDiagnosticCounts): string {
  const values = Object.values(counts)
  if (!values.filter((value): value is number => typeof value === "number").every(value => Number.isSafeInteger(value) && value >= 0)) {
    return "plan_diagnostic=unavailable"
  }
  const categories = new Set(["schedule_failed", "continuation_budget", "scout_envelope", "objective_requirements",
    "revision", "graph_capacity", "template_policy", "policy_denied", "tool_schema", "execution_failed",
    "reservation_history", "root_budget_history", "other", "none"])
  const failureCategory = counts.planFailureCategory && categories.has(counts.planFailureCategory)
    ? counts.planFailureCategory : "unavailable"
  return `plan_calls=${counts.planCalls};completed_calls=${counts.completedCalls};failed_calls=${counts.failedCalls}`
    + `;accepted_results=${counts.acceptedResults};failed_results=${counts.failedResults}`
    + `;reservation_history_rejections=${counts.reservationHistoryRejections};revision_rejections=${counts.revisionRejections}`
    + `;proposal_events=${counts.proposalEvents};accepted_proposals=${counts.acceptedProposalEvents}`
    + `;proposal_started=${counts.proposalStartEvents};proposal_delta=${counts.proposalDeltaEvents};failure_category=${failureCategory}`
}

async function readPlanReceiptDiagnostic(pool: Pool, ids: FixtureIds, rootTaskId: string, itemId: string, proposalKey: string): Promise<string> {
  const result = await pool.query<PlanReceiptDiagnosticCounts>(`SELECT
    (SELECT COUNT(*)::int FROM "agent_items" AS call JOIN "agent_sessions" AS session ON session."id" = call."sessionId" AND session."userId" = $3
      JOIN "agent_turns" AS turn ON turn."id" = call."turnId" AND turn."sessionId" = call."sessionId" AND turn."userId" = $3
        AND turn."rootTaskId" = $4 WHERE call."sessionId" = $1 AND call."turnId" = $2 AND call."taskId" = $4
          AND call."type" = 'tool_call' AND call."content"->>'toolName' = 'agent.plan') AS "planCalls",
    (SELECT COUNT(*)::int FROM "agent_items" AS call JOIN "agent_sessions" AS session ON session."id" = call."sessionId" AND session."userId" = $3
      JOIN "agent_turns" AS turn ON turn."id" = call."turnId" AND turn."sessionId" = call."sessionId" AND turn."userId" = $3
        AND turn."rootTaskId" = $4 WHERE call."sessionId" = $1 AND call."turnId" = $2 AND call."taskId" = $4
          AND call."type" = 'tool_call' AND call."content"->>'toolName' = 'agent.plan' AND call."content"->>'status' = 'completed') AS "completedCalls",
    (SELECT COUNT(*)::int FROM "agent_items" AS call JOIN "agent_sessions" AS session ON session."id" = call."sessionId" AND session."userId" = $3
      JOIN "agent_turns" AS turn ON turn."id" = call."turnId" AND turn."sessionId" = call."sessionId" AND turn."userId" = $3
        AND turn."rootTaskId" = $4 WHERE call."sessionId" = $1 AND call."turnId" = $2 AND call."taskId" = $4
          AND call."type" = 'tool_call' AND call."content"->>'toolName' = 'agent.plan' AND call."content"->>'status' = 'failed') AS "failedCalls",
    (SELECT COUNT(DISTINCT call."id")::int FROM "agent_items" AS call JOIN "agent_items" AS result
      ON result."sessionId" = call."sessionId" AND result."turnId" = call."turnId" AND result."taskId" = call."taskId"
        AND result."stepId" = call."stepId" AND result."type" = 'tool_result' AND result."status" = 'completed'
        AND result."content"->>'toolCallId' = call."content"->>'toolCallId'
      JOIN "agent_sessions" AS session ON session."id" = call."sessionId" AND session."userId" = $3
      JOIN "agent_turns" AS turn ON turn."id" = call."turnId" AND turn."sessionId" = call."sessionId" AND turn."userId" = $3
        AND turn."rootTaskId" = $4 WHERE call."sessionId" = $1 AND call."turnId" = $2 AND call."taskId" = $4
          AND call."type" = 'tool_call' AND call."content"->>'toolName' = 'agent.plan'
          AND result."content"->'output'->>'status' = 'accepted' AND result."content"->'errorCode' = 'null'::jsonb) AS "acceptedResults",
    (SELECT COUNT(DISTINCT call."id")::int FROM "agent_items" AS call JOIN "agent_items" AS result
      ON result."sessionId" = call."sessionId" AND result."turnId" = call."turnId" AND result."taskId" = call."taskId"
        AND result."stepId" = call."stepId" AND result."type" = 'tool_result' AND result."status" = 'completed'
        AND result."content"->>'toolCallId' = call."content"->>'toolCallId'
      JOIN "agent_sessions" AS session ON session."id" = call."sessionId" AND session."userId" = $3
      JOIN "agent_turns" AS turn ON turn."id" = call."turnId" AND turn."sessionId" = call."sessionId" AND turn."userId" = $3
        AND turn."rootTaskId" = $4 WHERE call."sessionId" = $1 AND call."turnId" = $2 AND call."taskId" = $4
          AND call."type" = 'tool_call' AND call."content"->>'toolName' = 'agent.plan'
          AND result."content"->'errorCode' IS DISTINCT FROM 'null'::jsonb) AS "failedResults",
    (SELECT COUNT(DISTINCT call."id")::int FROM "agent_items" AS call JOIN "agent_items" AS result
      ON result."sessionId" = call."sessionId" AND result."turnId" = call."turnId" AND result."taskId" = call."taskId"
        AND result."stepId" = call."stepId" AND result."type" = 'tool_result' AND result."status" = 'completed'
        AND result."content"->>'toolCallId' = call."content"->>'toolCallId'
      JOIN "agent_sessions" AS session ON session."id" = call."sessionId" AND session."userId" = $3
      JOIN "agent_turns" AS turn ON turn."id" = call."turnId" AND turn."sessionId" = call."sessionId" AND turn."userId" = $3
        AND turn."rootTaskId" = $4 WHERE call."sessionId" = $1 AND call."turnId" = $2 AND call."taskId" = $4
          AND call."type" = 'tool_call' AND call."content"->>'toolName' = 'agent.plan'
          AND result."content"->>'errorCode' = 'root_child_step_reservation_history_invalid') AS "reservationHistoryRejections",
    (SELECT COUNT(DISTINCT call."id")::int FROM "agent_items" AS call JOIN "agent_items" AS result
      ON result."sessionId" = call."sessionId" AND result."turnId" = call."turnId" AND result."taskId" = call."taskId"
        AND result."stepId" = call."stepId" AND result."type" = 'tool_result' AND result."status" = 'completed'
        AND result."content"->>'toolCallId' = call."content"->>'toolCallId'
      JOIN "agent_sessions" AS session ON session."id" = call."sessionId" AND session."userId" = $3
      JOIN "agent_turns" AS turn ON turn."id" = call."turnId" AND turn."sessionId" = call."sessionId" AND turn."userId" = $3
        AND turn."rootTaskId" = $4 WHERE call."sessionId" = $1 AND call."turnId" = $2 AND call."taskId" = $4
          AND call."type" = 'tool_call' AND call."content"->>'toolName' = 'agent.plan'
          AND result."content"->>'errorCode' IN ('revision_mismatch', 'task_graph_revision_mismatch')) AS "revisionRejections",
    (SELECT COUNT(*)::int FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $3
      JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId" AND turn."userId" = $3
        AND turn."rootTaskId" = $4 WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."taskId" = $4
          AND event."itemId" = $5 AND event."idempotencyKey" = $6 AND event."payload"->>'kind' = 'proposal') AS "proposalEvents",
    (SELECT COUNT(*)::int FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $3
      JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId" AND turn."userId" = $3
        AND turn."rootTaskId" = $4 WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."taskId" = $4
          AND event."itemId" = $5 AND event."idempotencyKey" = $6 AND event."payload"->>'kind' = 'proposal'
          AND event."payload"->'receipt'->>'status' = 'accepted') AS "acceptedProposalEvents",
    (SELECT COUNT(*)::int FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $3
      JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId" AND turn."userId" = $3
        AND turn."rootTaskId" = $4 WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."taskId" = $4
          AND event."itemId" = $5 AND event."idempotencyKey" = $6 AND event."type" = 'item.started') AS "proposalStartEvents",
    (SELECT COUNT(*)::int FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $3
      JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId" AND turn."userId" = $3
        AND turn."rootTaskId" = $4 WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."taskId" = $4
          AND event."itemId" = $5 AND event."idempotencyKey" = $6 AND event."type" = 'item.delta') AS "proposalDeltaEvents",
    COALESCE((SELECT CASE result."content"->>'errorCode'
      WHEN 'task_graph_schedule_failed' THEN 'schedule_failed'
      WHEN 'task_graph_continuation_budget_required' THEN 'continuation_budget'
      WHEN 'task_graph_registered_scout_envelope_invalid' THEN 'scout_envelope'
      WHEN 'task_graph_objective_requirements_invalid' THEN 'objective_requirements'
      WHEN 'revision_mismatch' THEN 'revision'
      WHEN 'node_limit' THEN 'graph_capacity'
      WHEN 'task_graph_template_policy_rejected' THEN 'template_policy'
      WHEN 'policy_denied' THEN 'policy_denied'
      WHEN 'invalid_input' THEN 'tool_schema'
      WHEN 'tool_execution_failed' THEN 'execution_failed'
      WHEN 'root_child_step_reservation_history_invalid' THEN 'reservation_history'
      WHEN 'root_step_budget_history_invalid' THEN 'root_budget_history'
      ELSE 'other' END
      FROM "agent_items" AS call JOIN "agent_items" AS result
        ON result."sessionId" = call."sessionId" AND result."turnId" = call."turnId" AND result."taskId" = call."taskId"
          AND result."stepId" = call."stepId" AND result."type" = 'tool_result' AND result."status" = 'completed'
          AND result."content"->>'toolCallId' = call."content"->>'toolCallId'
      JOIN "agent_sessions" AS session ON session."id" = call."sessionId" AND session."userId" = $3
      JOIN "agent_turns" AS turn ON turn."id" = call."turnId" AND turn."sessionId" = call."sessionId" AND turn."userId" = $3
        AND turn."rootTaskId" = $4 WHERE call."sessionId" = $1 AND call."turnId" = $2 AND call."taskId" = $4
          AND call."type" = 'tool_call' AND call."content"->>'toolName' = 'agent.plan'
      ORDER BY call."createdAt" DESC LIMIT 1), 'none') AS "planFailureCategory"`,
    [ids.sessionId, ids.turnId, ids.userId, rootTaskId, itemId, proposalKey])
  const counts = result.rows[0]
  return counts ? safePlanReceiptDiagnostic(counts) : "plan_diagnostic=unavailable"
}

describe("Root budget disposable search fixture redaction", () => {
  it("preserves a bare UUIDv4 Job ID in the production jobs.search redactor", () => {
    const id = randomUUID()
    const safe = redactJobReadOutput("jobs.search", { jobs: [{ id, source: "manual", url: null }], page: 1, hasMore: false })
    expect(safe).not.toBe("[REDACTED]")
    expect(safe).toMatchObject({ jobs: [{ id }] })
  })
})

const FIXTURE_PROGRESS_MARKERS = new Map<string, string>([
  ["COMMAND_ACCEPTANCE_STARTED", "command_acceptance_started"],
  ["COMMAND_ACCEPTANCE_IMPORTS_READY", "command_acceptance_imports_ready"],
  ["COMMAND_ACCEPTANCE_SERVICE_READY", "command_acceptance_service_ready"],
  ["COMMAND_ACCEPTANCE_FIRST_CALL_COMPLETE", "command_acceptance_first_call_complete"],
  ["COMMAND_ACCEPTANCE_REPLAY_COMPLETE", "command_acceptance_replay_complete"],
  ["WORKER_READY one", "worker_ready_one"], ["WORKER_READY two", "worker_ready_two"],
  ["ROOT_PRE_WAIT_MODEL_BARRIER", "root_pre_wait_model_barrier"],
  ["CHILD_SEARCH_RESULT_BOUND", "child_search_result_bound"],
  ["ROOT_WAIT_PERSISTED", "root_wait_persisted"], ["ROOT_WAIT_CONTEXT_VERIFIED", "root_wait_context_verified"],
  ["ROOT_TURN_COMPLETED", "root_turn_completed"],
])
const FIXTURE_ERROR_CATEGORIES = new Map<string, string>([
  ["canonical_root_budget_wait_resolver_unavailable", "wait_resolver"],
  ["root_budget_process_fixture_flag_missing", "configuration"],
  ["root_budget_command_acceptance_requires_disposable_postgres", "configuration"],
  ["root_budget_search_tool_unavailable", "fixture_model"],
  ["root_budget_child_unexpected_model_request", "fixture_model"],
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
const SAFE_ROOT_BUDGET_WAIT_RESUME_STAGES = new Set([
  "input", "prior_step", "owner_fence", "reservation_before", "wait_identity", "turn_lease", "root_task", "root_steps",
  "wait_row", "wait_anchor", "wait_outcome", "reservation_after", "handoff_events", "completed_sequence", "candidate_phase",
  "prior_step_start", "prior_agenda", "wait_step_start", "wait_step_outbox", "resume_event",
])
const SAFE_ROOT_STEP_RESERVATION_READ_STAGES = new Set([
  "isolation", "root_budget", "family_rows", "used_steps", "child_reservations", "pending_plan", "continuation_ledger",
])
const SAFE_ROOT_CONTINUATION_LEDGER_STAGES = new Set([
  "wait_rows_entered", "wait_rows_returned", "wait_shape_validated", "wait_anchor_entered", "wait_anchor_returned",
  "wait_anchor_validated", "candidate_rows_entered", "candidate_rows_returned", "binding_rows_entered", "binding_rows_returned",
  "candidate_identity_validated", "binding_consumption_validated", "exact_binding_entered", "exact_binding_returned",
  "candidate_unbound_wait_pending", "candidate_unbound_streaming", "candidate_unbound_waiting_for_tool",
  "candidate_unbound_waiting_for_approval", "candidate_unbound_waiting_for_user", "candidate_unbound_waiting_for_dependency",
  "candidate_unbound_completed", "candidate_unbound_failed", "candidate_unbound_interrupted", "candidate_unbound_other",
  "candidate_accepted",
])
const SAFE_ROOT_CANDIDATE_STEP_UPDATE_PHASES = new Set(["entered", "returned", "rejected"])
const SAFE_ROOT_CANDIDATE_STEP_UPDATE_STATUSES = new Set(["streaming", "completed", "failed", "interrupted", "waiting_for_tool", "waiting_for_approval", "waiting_for_user", "other"])
const SAFE_ROOT_CANDIDATE_STEP_UPDATE_CODES = new Set(["none", "lease_lost", "turn_fenced", "budget_history", "resume_fence", "turn_not_owned", "other"])
const SAFE_ROOT_BUDGET_WAIT_RESUME_GATE_STAGES = new Set([
  "fence_validation_entered", "current_fence", "steer_resume_accepted", "ordinary_scope_missing",
  "resume_capability_missing", "root_step_pair_missing", "prior_root_step_invalid", "prior_close_missing", "candidate_phase_detected",
  "proof_started", "proof_accepted", "proof_rejected",
])
const SAFE_ROOT_WAIT_POST_PROOF_STAGES = new Set([
  "state_load_entered", "state_load_returned", "state_load_failed", "model_runtime_factory_entered", "model_runtime_factory_returned",
  "terminal_evaluation_entered", "terminal_evaluation_returned_started", "terminal_evaluation_returned_not_applicable",
  "root_step_or_wait_entered", "root_step_or_wait_returned_waiting", "root_step_or_wait_returned_wake_candidate_required",
  "root_step_or_wait_returned_candidate_replay_required", "root_step_or_wait_returned_terminal_recheck_required",
  "root_step_or_wait_returned_started", "root_step_or_wait_returned_other", "wake_candidate_entered", "wake_candidate_returned",
  "wake_binding_entered", "wake_binding_returned",
])
const SAFE_ROOT_WAIT_POST_PROOF_FAILURES = new Set([
  "all_terminal_evidence", "child_pending", "continuation_missing", "anchor_missing", "turn_fenced", "root_fenced", "lease_expired",
  "turn_not_owned", "lease_lost", "lease_not_available", "state_objective_invalid", "agenda_resume_invalid", "agenda_commit_unconfirmed", "question_recovery_invalid", "root_terminal", "terminal_receipt", "history_projection",
  "wait_ambiguous", "wait_invalid", "step_start_missing", "candidate_input", "candidate_identity", "candidate_wait", "candidate_step",
  "candidate_consumed", "candidate_ordinal", "candidate_insert", "candidate_outcome", "candidate_cause", "remaining_steps",
  "context_invalid", "binding_input", "input_fence", "request_snapshot", "owner_invalid", "binding_scope", "candidate_fence", "candidate_root", "binding_outcome", "context_mismatch", "binding_replay", "binding_consumed",
  "binding_insert", "consume_conflict", "wait_step_complete", "candidate_start", "step_intent", "session_fenced", "step_corrupt",
  "resume_accounting_invalid", "wait_graph_snapshot_invalid",
  "wait_stopped", "deadline_scope", "deadline_invalid", "target_deadline", "target_limit", "step_replay", "step_ordinal", "cause_missing",
  "step_insert", "manifest_invalid", "wait_insert", "terminal_projection", "terminal_step_insert", "terminal_step_start",
  "terminal_step_replay", "terminal_unknown_result", "terminal_input_fence", "database_lock_unavailable", "database_deadlock",
  "database_serialization", "database_unique_conflict", "database_reference_conflict", "database_permission", "database_other", "budget_history", "other",
  "context_snapshot_missing", "steering_marker_invalid", "wait_turn_fenced", "wait_outcome_invalid", "wait_verification_invalid",
  "wait_repair_receipt_invalid", "tool_result_replay", "persistence_conflict",
])

function safeRootBudgetWaitResumeFailureStage(errors: readonly string[]): string {
  const marker = errors.find(line => line.startsWith("ROOT_WAIT_RESUME_PROOF_STAGE "))
  if (!marker) return "none"
  const stage = /^ROOT_WAIT_RESUME_PROOF_STAGE ([a-z_]+)$/.exec(marker)?.[1]
  return stage && SAFE_ROOT_BUDGET_WAIT_RESUME_STAGES.has(stage) ? stage : "unavailable"
}

function safeRootBudgetWaitResumeOperationStage(errors: readonly string[]): string {
  const marker = errors.filter(line => line.startsWith("ROOT_WAIT_RESUME_PROOF_OPERATION_STAGE ")).at(-1)
  if (!marker) return "none"
  const match = /^ROOT_WAIT_RESUME_PROOF_OPERATION_STAGE ([a-z_]+) (entered|returned)$/.exec(marker)
  const stage = match?.[1], phase = match?.[2]
  return stage && SAFE_ROOT_BUDGET_WAIT_RESUME_STAGES.has(stage) && phase ? `${stage}:${phase}` : "unavailable"
}

function safeRootStepReservationReadStage(errors: readonly string[]): string {
  const marker = errors.filter(line => line.startsWith("ROOT_STEP_RESERVATION_PHASE ")).at(-1)
  if (!marker) return "none"
  const match = /^ROOT_STEP_RESERVATION_PHASE ([a-z_]+) (entered|returned)$/.exec(marker)
  const stage = match?.[1], phase = match?.[2]
  return stage && SAFE_ROOT_STEP_RESERVATION_READ_STAGES.has(stage) && phase ? `${stage}:${phase}` : "unavailable"
}

function safeRootStepReservationReadHistory(errors: readonly string[]): string {
  const markers = errors.filter(line => line.startsWith("ROOT_STEP_RESERVATION_PHASE ")).slice(-8)
  return markers.map(marker => {
    const match = /^ROOT_STEP_RESERVATION_PHASE ([a-z_]+) (entered|returned)$/.exec(marker)
    const stage = match?.[1], phase = match?.[2]
    return stage && SAFE_ROOT_STEP_RESERVATION_READ_STAGES.has(stage) && phase ? `${stage}:${phase}` : "unavailable"
  }).join(">") || "none"
}

function safeRootContinuationLedgerStage(errors: readonly string[]): string {
  const marker = errors.filter(line => line.startsWith("ROOT_CONTINUATION_LEDGER_STAGE ")).at(-1)
  if (!marker) return "none"
  const stage = /^ROOT_CONTINUATION_LEDGER_STAGE ([a-z_]+)$/.exec(marker)?.[1]
  return stage && SAFE_ROOT_CONTINUATION_LEDGER_STAGES.has(stage) ? stage : "unavailable"
}

function safeRootContinuationLedgerHistory(errors: readonly string[]): string {
  const markers = errors.filter(line => line.startsWith("ROOT_CONTINUATION_LEDGER_STAGE ")).slice(-8)
  return markers.map(marker => {
    const stage = /^ROOT_CONTINUATION_LEDGER_STAGE ([a-z_]+)$/.exec(marker)?.[1]
    return stage && SAFE_ROOT_CONTINUATION_LEDGER_STAGES.has(stage) ? stage : "unavailable"
  }).join(">") || "none"
}

function safeRootBudgetWaitResumeGateStage(errors: readonly string[]): string {
  const marker = errors.filter(line => line.startsWith("ROOT_WAIT_RESUME_GATE_STAGE ")).at(-1)
  if (!marker) return "none"
  const stage = /^ROOT_WAIT_RESUME_GATE_STAGE ([a-z_]+)$/.exec(marker)?.[1]
  return stage && SAFE_ROOT_BUDGET_WAIT_RESUME_GATE_STAGES.has(stage) ? stage : "unavailable"
}

function safeRootBudgetWaitResumeGateStages(errors: readonly string[]): string {
  const stages = errors.flatMap(line => {
    const marker = /^ROOT_WAIT_RESUME_GATE_STAGE ([a-z_]+)$/.exec(line)
    return marker ? [SAFE_ROOT_BUDGET_WAIT_RESUME_GATE_STAGES.has(marker[1]!) ? marker[1]! : "unavailable"] : []
  })
  return stages.slice(-8).join(">") || "none"
}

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

function safeRootWaitPostProofStages(output: readonly string[]): string {
  const stages = output.flatMap(line => {
    const marker = /^ROOT_WAIT_POST_PROOF_STAGE ([a-z_]+)$/.exec(line)
    return marker ? [SAFE_ROOT_WAIT_POST_PROOF_STAGES.has(marker[1]!) ? marker[1]! : "unavailable"] : []
  })
  return stages.slice(-12).join(">") || "none"
}

function safeRootCandidateStepUpdateHistory(output: readonly string[]): string {
  const markers = output.filter(line => line.startsWith("ROOT_WAIT_CANDIDATE_STEP_UPDATE ")).slice(-8)
  return markers.map(marker => {
    const match = /^ROOT_WAIT_CANDIDATE_STEP_UPDATE ([a-z_]+) ([a-z_]+) ([a-z_]+) ([a-z_]+)$/.exec(marker)
    const [, phase, status, code, rejection] = match ?? []
    return phase && status && code && rejection && SAFE_ROOT_CANDIDATE_STEP_UPDATE_PHASES.has(phase)
      && SAFE_ROOT_CANDIDATE_STEP_UPDATE_STATUSES.has(status) && SAFE_ROOT_CANDIDATE_STEP_UPDATE_CODES.has(code)
      && SAFE_ROOT_CANDIDATE_STEP_UPDATE_CODES.has(rejection) ? `${phase}:${status}:${code}:${rejection}` : "unavailable"
  }).join(">") || "none"
}

function safeRootWaitPostProofFailure(output: readonly string[]): string {
  const marker = output.filter(line => line.startsWith("ROOT_WAIT_POST_PROOF_FAILURE ")).at(-1)
  if (!marker) return "none"
  const parsed = /^ROOT_WAIT_POST_PROOF_FAILURE ([a-z_]+) ([a-z_]+)$/.exec(marker)
  const category = parsed?.[1], name = parsed?.[2]
  return category && name && SAFE_ROOT_WAIT_POST_PROOF_FAILURES.has(category) && SAFE_ROOT_WAIT_STATE_LOAD_ERROR_NAMES.has(name)
    ? `${category}/${name}` : "unavailable"
}

const SAFE_ROOT_WAIT_STATE_LOAD_ERROR_NAMES = new Set(["error", "type_error", "range_error", "reference_error", "syntax_error", "aggregate_error",
  "steering_marker_error", "turn_engine_error", "state_refresh_retry", "prepared_question_retry", "orphan_pause_usage_recovered", "non_error", "other"])

function safeRootWaitStateLoadFailureEntry(marker: string): string {
  const parsed = /^ROOT_WAIT_STATE_LOAD_FAILURE ([a-z_]+) ([a-z_]+)$/.exec(marker)
  const category = parsed?.[1], name = parsed?.[2]
  return category && name && SAFE_ROOT_WAIT_POST_PROOF_FAILURES.has(category) && SAFE_ROOT_WAIT_STATE_LOAD_ERROR_NAMES.has(name)
    ? `${category}/${name}` : "unavailable"
}

function safeRootWaitStateLoadFailure(output: readonly string[]): string {
  const marker = output.filter(line => line.startsWith("ROOT_WAIT_STATE_LOAD_FAILURE ")).at(-1)
  return marker ? safeRootWaitStateLoadFailureEntry(marker) : "none"
}

function safeRootWaitStateLoadFailureHistory(output: readonly string[]): string {
  const markers = output.filter(line => line.startsWith("ROOT_WAIT_STATE_LOAD_FAILURE ")).slice(-8)
  return markers.length === 0 ? "none" : markers.map(safeRootWaitStateLoadFailureEntry).join(">")
}

const SAFE_ROOT_STATE_LOAD_PHASES = new Set(["turn_lock", "turn_lease", "root_steps", "root_candidate", "wait_consumption", "turn_projection", "context_snapshot",
  "intent_projection", "question_context", "historical_advisories", "archived_wait_control", "resume_accounting", "agenda_resume", "commit", "post_commit"])
function safeRootWaitStateLoadPhase(output: readonly string[]): string {
  const marker = output.filter(line => line.startsWith("ROOT_WAIT_STATE_LOAD_PHASE ")).at(-1)
  if (!marker) return "none"
  const phase = /^ROOT_WAIT_STATE_LOAD_PHASE ([a-z_]+)$/.exec(marker)?.[1]
  return phase && SAFE_ROOT_STATE_LOAD_PHASES.has(phase) ? phase : "unavailable"
}

const SAFE_REQUEST_SNAPSHOT_STATUSES = new Set(["absent", "invalid", "unavailable", "valid"])
function safeRootWaitRequestSnapshotProjection(output: readonly string[]): string {
  const marker = output.filter(line => line.startsWith("ROOT_WAIT_REQUEST_SNAPSHOT ")).at(-1)
  if (!marker) return "none"
  const projection = marker.slice("ROOT_WAIT_REQUEST_SNAPSHOT ".length)
  const match = /^request_shape=(invalid|unavailable|valid);signal=(absent|invalid|valid);metadata=(absent|invalid|valid);messages=(absent|invalid|valid);tools=(absent|invalid|valid);capabilities=(absent|invalid|valid);outputSchema=(absent|invalid|valid);toolChoice=(absent|invalid|valid);continuation=(absent|invalid|valid);maxOutputTokens=(absent|invalid|valid)$/.exec(projection)
  if (!match || match.slice(1).some(value => !SAFE_REQUEST_SNAPSHOT_STATUSES.has(value!))) return "unavailable"
  return projection
}

const SAFE_ROOT_STATE_QUERY_PHASES = new Set(["client_release", "session", "turn", "steps", "root_candidate", "root_wait", "root_binding", "waits", "items",
  "events", "inputs", "snapshot", "transaction", "session_config", "advisory_lock", "unavailable"])
function safeRootWaitStateQueryTrace(output: readonly string[]): string {
  const marker = output.filter(line => line.startsWith("ROOT_WAIT_STATE_QUERY_TRACE ")).at(-1)
  if (!marker) return "none"
  return marker.slice("ROOT_WAIT_STATE_QUERY_TRACE ".length).split(">")
    .slice(-12).map(token => {
      const match = /^([a-z_]+)_(entered|returned|failed)$/.exec(token)
      const phase = match?.[1]
      return phase && SAFE_ROOT_STATE_QUERY_PHASES.has(phase) ? token : "unavailable_entered"
    }).join(">") || "none"
}

function safeFixturePhase(progress: string): string {
  if (progress.includes("command_acceptance_")) return "command_acceptance"
  if (progress.includes("root_turn_completed")) return "completed"
  if (progress.includes("root_wait_context_verified")) return "post_restart_evaluation"
  if (progress.includes("root_wait_persisted")) return "parked_wait"
  if (progress.includes("root_pre_wait_model_barrier")) return "pre_wait_budget_check"
  if (progress.includes("child_model_request_")) return "child_execution"
  if (progress.includes("root_plan_model_request_2")) return "post_plan_wait"
  if (progress.includes("root_plan_model_request_1")) return "root_plan"
  if (progress.includes("worker_ready_one") || progress.includes("worker_ready_two")) return "turn_queue_dispatch"
  if (progress.includes("worker_ready_")) return "runtime_ready"
  return "bootstrap"
}

function safeFixtureErrorCategory(errors: readonly string[]): string {
  const first = errors.find(line => !line.startsWith("ROOT_WAIT_RESUME_PROOF_STAGE ")
    && !line.startsWith("ROOT_WAIT_RESUME_GATE_STAGE ") && !line.startsWith("ROOT_WAIT_RESUME_PROOF_OPERATION_STAGE "))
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
  const base = `phase=${safeFixturePhase(stages)}; stages=${stages}; category=${safeFixtureErrorCategory(child.errors)}`
    + `; resumeGateStage=${safeRootBudgetWaitResumeGateStage(child.errors)}`
    + `; resumeProofStage=${safeRootBudgetWaitResumeFailureStage(child.errors)}`
    + `${nameCategory === "none" ? "" : `; errorName=${nameCategory}`}`
    + `${bootstrapCategory === "none" ? "" : `; bootstrapError=${bootstrapCategory}`}; stderrLines=${child.errors.length}`
  const resumeGateStages = safeRootBudgetWaitResumeGateStages(child.errors)
  const postProofStages = safeRootWaitPostProofStages(child.output), postProofFailure = safeRootWaitPostProofFailure(child.output)
  const stateLoadFailure = safeRootWaitStateLoadFailure(child.output)
  const stateLoadFailureHistory = safeRootWaitStateLoadFailureHistory(child.output)
  const stateLoadPhase = safeRootWaitStateLoadPhase(child.output)
  const requestSnapshot = safeRootWaitRequestSnapshotProjection(child.output)
  const stateQueryTrace = safeRootWaitStateQueryTrace(child.output)
  const candidateStepUpdateHistory = safeRootCandidateStepUpdateHistory(child.output)
  const resumeProofOperationStage = safeRootBudgetWaitResumeOperationStage(child.errors)
  const reservationReadStage = safeRootStepReservationReadStage(child.errors)
  const reservationReadHistory = safeRootStepReservationReadHistory(child.errors)
  const continuationLedgerStage = safeRootContinuationLedgerStage(child.errors)
  const continuationLedgerHistory = safeRootContinuationLedgerHistory(child.errors)
  return `${base}${resumeProofOperationStage === "none" ? "" : `; resumeProofOperationStage=${resumeProofOperationStage}`}`
    + (reservationReadStage === "none" ? "" : `; reservationReadStage=${reservationReadStage}; reservationReadHistory=${reservationReadHistory}`)
    + (continuationLedgerStage === "none" ? "" : `; continuationLedgerStage=${continuationLedgerStage}; continuationLedgerHistory=${continuationLedgerHistory}`)
    + (candidateStepUpdateHistory === "none" ? "" : `; candidateStepUpdateHistory=${candidateStepUpdateHistory}`)
    + (resumeGateStages === "none" ? "" : `; resumeGateStages=${resumeGateStages}`)
    + (postProofStages === "none" && postProofFailure === "none" ? "" : `; postProofStages=${postProofStages}; postProofFailure=${postProofFailure}`)
    + (stateLoadFailure === "none" ? "" : `; stateLoadFailure=${stateLoadFailure}`)
    + (stateLoadFailureHistory === "none" ? "" : `; stateLoadFailureHistory=${stateLoadFailureHistory}`)
    + (stateLoadPhase === "none" ? "" : `; stateLoadPhase=${stateLoadPhase}`)
    + (requestSnapshot === "none" ? "" : `; requestSnapshot=${requestSnapshot}`)
    + (stateQueryTrace === "none" ? "" : `; stateQueryTrace=${stateQueryTrace}`)
}

function safeWorkerOneWaitFailureCategory(error: unknown): "timeout" | "worker_exit" | "other" {
  if (!(error instanceof Error)) return "other"
  if (error.message.startsWith("Timed out at ROOT_WAIT_PERSISTED;")) return "timeout"
  if (error.message.startsWith("Fixture exited before ROOT_WAIT_PERSISTED;")) return "worker_exit"
  return "other"
}

const SAFE_TERMINAL_STATUSES = new Set([
  "queued", "running", "waiting_for_dependency", "waiting_for_tool", "waiting_for_user",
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
  ["turn_execution_failed", "execution"], ["business_precondition_failed", "completion_gate"],
  ["invalid_output", "output"], ["lease_lost", "lease"], ["root_budget_wait_turn_fenced", "lease"],
])
const SAFE_TERMINAL_EVENT_NAMES = new Map<string, string>([
  ["step.started", "stepStarted"], ["step.completed", "stepCompleted"],
  ["model.started", "modelStarted"], ["model.completed", "modelCompleted"],
  ["model.failed", "modelFailed"], ["model.usage", "modelUsage"],
])
const SAFE_VERIFICATION_STATUSES = new Set(["passed", "failed", "unverified"])
const SAFE_STRUCTURED_OUTPUT_FAILURE_CATEGORIES = new Set([
  "missing_final_output", "result_too_large", "result_shape_invalid", "evidence_binding_invalid",
])
const SAFE_VERIFICATION_REASONS = new Set([
  "criteria_met", "criterion_not_met", "reported_score_below_minimum", "contract_invalid", "projection_invalid",
  "role_mismatch", "canonical_evidence_missing", "canonical_evidence_invalid", "canonical_evidence_ambiguous",
  "result_invalid", "result_ambiguous", "result_evidence_unbound", "repair_target_unresolved",
])

type TerminalStepSummary = { taskId: string; status: string; errorCode: string | null; count: number }
type TerminalEventSummary = { taskId: string; type: string; count: number }
type SafeTurnFailureRow = Readonly<{ failureFamily: string; count: number }>
type SafeTurnDlqRow = Readonly<{ reasonCategory: string; errorCategory: string; count: number }>
type WorkerTwoWaitSnapshot = Readonly<{
  turnStatus: unknown; turnError: unknown; turnLeaseCleared: unknown; rootStatus: unknown; rootFailure: unknown;
  rootLeaseCleared: unknown; rootLeaseMatchesTurn: unknown; childStatus: unknown; childFailure: unknown;
  childVerificationReport: unknown; childEnvelopeStatus: unknown; childStructuredOutputFailureCategory: unknown;
  childHasFinalText: unknown; childHasStructuredResult: unknown; childResultStepCount: unknown; childResultToolCallCount: unknown;
  waitStatus: unknown; waitStatusCount: unknown; waitErrorCode: unknown;
  waitResolved: unknown; waitSuspended: unknown; waitConsumed: unknown; waitTargetCount: unknown; waitMatchedCount: unknown;
  waitStepStatus: unknown; waitStepError: unknown; candidateRows: unknown; candidateStatus: unknown; candidateError: unknown;
  bindingRows: unknown; bindingMatchesCandidate: unknown; resumedEvents: unknown; exactResumedEvents: unknown;
  failedEvents: unknown; exactFailedEvents: unknown; dispatchRows: unknown; dispatchPublishedRows: unknown;
  dispatchAttempts: unknown; dispatchOwnerRows: unknown; rootSteps: readonly TerminalStepSummary[];
  childSteps: readonly TerminalStepSummary[]; rootEvents: readonly TerminalEventSummary[];
  childEvents: readonly TerminalEventSummary[]; failedEventFamilies: readonly SafeTurnFailureRow[];
  rootTaskId: string; childTaskId: string;
}>
type RootWaitBudgetProjection = Pick<Awaited<ReturnType<typeof readRootStepReservations>>,
  "stepLimit" | "usedSteps" | "childFirstSteps" | "rootContinuations" | "rootRemaining" | "rootWaitableTargetRoots">
type RootBudgetAdmissionProjection = Pick<Awaited<ReturnType<typeof readRootStepReservations>>,
  "stepLimit" | "usedSteps" | "childFirstSteps" | "rootContinuations" | "rootContinuationPhase" | "rootRemaining">
type RootBudgetAdmissionStepRow = Readonly<{ status: unknown; count: unknown }>
type RootBudgetAdmissionDiagnostic = Readonly<{
  rootTaskRows: unknown; childTaskRows: unknown; rootSteps: readonly RootBudgetAdmissionStepRow[];
  budget: RootBudgetAdmissionProjection | null;
}>
type RootStepOrdinalDiagnosticRow = Readonly<{ ordinal: unknown; status: unknown; errorCode: unknown; count: unknown }>
type FinalRejectedDiagnosticRow = Readonly<{ ordinal: unknown; code: unknown; blocker: unknown; count: unknown }>
type WorkerOneWaitDiagnostic = Readonly<{
  turnStatus: unknown; turnError: unknown; turnLeaseCleared: unknown; rootStatus: unknown; rootFailure: unknown;
  childStatus: unknown; childFailure: unknown; waitStatus: unknown; waitStatusCount: unknown;
  waitRows: unknown; waitingRows: unknown; suspendedRows: unknown; waitStepRows: unknown; missingWaitStepRows: unknown;
  rootTaskId: string; childTaskId: string; rootSteps: readonly TerminalStepSummary[]; rootEvents: readonly TerminalEventSummary[];
  rootStepOrdinals: readonly RootStepOrdinalDiagnosticRow[];
  finalRejectedRows: readonly FinalRejectedDiagnosticRow[]; budget: RootWaitBudgetProjection | null;
}>

function safeTerminalStatus(value: unknown): string {
  return typeof value === "string" && SAFE_TERMINAL_STATUSES.has(value) ? value : "other"
}

function safeResultEnvelopeStatus(value: unknown): string {
  return value == null ? "missing" : safeTerminalStatus(value)
}

function safeStructuredOutputFailureCategory(value: unknown): string {
  return value == null ? "none"
    : typeof value === "string" && SAFE_STRUCTURED_OUTPUT_FAILURE_CATEGORIES.has(value) ? value : "other"
}

function safeVerificationStatus(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "unavailable"
  const status = (value as Record<string, unknown>).status
  return typeof status === "string" && SAFE_VERIFICATION_STATUSES.has(status) ? status : "other"
}

function safeTerminalFailureFamily(value: unknown): string {
  if (value == null) return "none"
  return typeof value === "string" ? SAFE_TERMINAL_FAILURE_FAMILIES.get(value) ?? "other" : "other"
}

function safeTerminalCount(value: unknown): string {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 1_000 ? String(value) : "many"
}

function safeOptionalCount(value: unknown): string { return value == null ? "missing" : safeTerminalCount(value) }

function safeOptionalTerminalCount(value: unknown): string { return value == null ? "none" : safeTerminalCount(value) }

const SAFE_ROOT_WAIT_STATES = new Set(["waiting", "ready", "timed_out", "interrupted", "closed", "scope_conflict"])

function safeRootWaitStatus(value: unknown, distinctCount: unknown): string {
  if (distinctCount === 0) return "none"
  if (distinctCount !== 1) return "mixed"
  return typeof value === "string" && SAFE_ROOT_WAIT_STATES.has(value) ? value : "other"
}

function safeBoolean(value: unknown): string { return value === true ? "yes" : value === false ? "no" : "unknown" }

const SAFE_TURN_JOB_STATES = new Set(["completed", "failed", "delayed", "active", "prioritized", "waiting", "waiting-children", "paused", "unknown"])
const SAFE_TURN_JOB_FAILURES = new Map([
  ["turn_execution_error", "execution"], ["lease_not_available", "lease_not_available"], ["lease_lost", "lease"],
  ["cognitive_agenda_resume_fence_invalid", "resume_fence"], ["schema_invalid_payload", "payload_invalid"],
])
const SAFE_TURN_DLQ_REASONS = new Set(["schema", "max_retries", "execution", "lease", "resume_fence", "other"])
const SAFE_TURN_DLQ_ERRORS = new Set(["execution", "lease_not_available", "lease", "resume_fence", "payload_invalid", "other"])

function safeTurnJobFailure(value: unknown): string {
  if (value == null || value === "") return "none"
  return typeof value === "string" ? SAFE_TURN_JOB_FAILURES.get(value) ?? "other" : "other"
}

function exactTurnJobPayloadMatches(value: unknown, expected: Readonly<{ turnId: string; sessionId: string; ownerId: string }>): boolean {
  const parsed = parseTurnJobPayload(value)
  return parsed !== null && parsed.turnId === expected.turnId && parsed.sessionId === expected.sessionId && parsed.ownerId === expected.ownerId
}

function projectSafeTurnJobSnapshot(input: Readonly<{
  outboxAttempts: unknown; generation: unknown; state: unknown; attemptsMade: unknown; maxAttempts: unknown;
  processed: unknown; finished: unknown; jobIdMatches: unknown; payloadMatches: unknown; failure: unknown;
  turnStatus: unknown; leaseVersion: unknown
}>): string {
  const state = typeof input.state === "string" && SAFE_TURN_JOB_STATES.has(input.state) ? input.state : "unknown"
  return `bull=outbox:${safeOptionalTerminalCount(input.outboxAttempts)}/generation:${safeOptionalTerminalCount(input.generation)}`
    + `/${state}/attempts:${safeOptionalTerminalCount(input.attemptsMade)}of${safeOptionalTerminalCount(input.maxAttempts)}`
    + `/processed:${safeBoolean(input.processed)}/finished:${safeBoolean(input.finished)}`
    + `/jobId:${safeBoolean(input.jobIdMatches)}/payload:${safeBoolean(input.payloadMatches)}/failure:${safeTurnJobFailure(input.failure)}`
    + `/turn:${safeTerminalStatus(input.turnStatus)}/leaseVersion:${safeTerminalCount(input.leaseVersion)}`
}

function projectSafeTurnDlqSummary(rows: readonly SafeTurnDlqRow[]): string {
  if (rows.length === 0) return "dlq=none"
  if (rows.length > 8) return "dlq=many"
  return `dlq=${[...rows].map(row => {
    const reason = SAFE_TURN_DLQ_REASONS.has(row.reasonCategory) ? row.reasonCategory : "other"
    const error = SAFE_TURN_DLQ_ERRORS.has(row.errorCategory) ? row.errorCategory : "other"
    return `${reason}/${error}:${safeTerminalCount(row.count)}`
  }).sort().join(",")}`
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

const SAFE_FINAL_REJECTION_CODES = new Set([
  "business_precondition_failed", "scheduled_post_gate_plan_required", "steering_reconciliation_pending",
])
const SAFE_FINAL_REJECTION_BLOCKERS = new Set([
  "child_tasks_pending", "task_graph_verification_unverified", "native_verification_pending",
  "evidence_missing", "evidence_conflict", "scheduled_post_gate_plan_required", "steering_reconciliation_pending",
])

function safeFinalRejectionCode(value: unknown): string {
  return typeof value === "string" && SAFE_FINAL_REJECTION_CODES.has(value) ? value : "other"
}

function safeFinalRejectionBlocker(value: unknown): string {
  return typeof value === "string" && SAFE_FINAL_REJECTION_BLOCKERS.has(value) ? value : "other"
}

function safeExactRootStepSummary(rows: number, status: unknown, errorCode: unknown): string {
  if (rows === 0) return "none"
  if (rows !== 1) return "many"
  return `${safeTerminalStatus(status)}/${safeTerminalFailureFamily(errorCode)}`
}

function safeRootStepOrdinal(value: unknown): string {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 1_000 ? String(value) : "other"
}

function safeRootStepOrdinalSummary(rows: readonly RootStepOrdinalDiagnosticRow[]): string {
  if (rows.length === 0) return "none"
  if (rows.length > 8) return "many"
  return [...rows].sort((a, b) => {
    const left = typeof a.ordinal === "number" && Number.isSafeInteger(a.ordinal) ? a.ordinal : Number.MAX_SAFE_INTEGER
    const right = typeof b.ordinal === "number" && Number.isSafeInteger(b.ordinal) ? b.ordinal : Number.MAX_SAFE_INTEGER
    return left - right
  }).map(row => `${safeRootStepOrdinal(row.ordinal)}:${safeTerminalStatus(row.status)}`
    + `/${safeTerminalFailureFamily(row.errorCode)}:${safeTerminalCount(row.count)}`).join(",")
}

function safeRootStepOrdinalStatus(rows: readonly RootStepOrdinalDiagnosticRow[], ordinal: number): string {
  const matched = rows.filter(row => row.ordinal === ordinal)
  if (matched.length === 0) return "none"
  if (matched.length !== 1) return "many"
  return `${safeTerminalStatus(matched[0]!.status)}/${safeTerminalFailureFamily(matched[0]!.errorCode)}`
}

function safeFinalRejectedSummary(rows: readonly FinalRejectedDiagnosticRow[]): string {
  if (rows.length === 0) return "0/none/none"
  const total = rows.reduce((sum, row) => {
    return typeof row.count === "number" && Number.isSafeInteger(row.count) && row.count >= 0
      ? sum + row.count : Number.NaN
  }, 0)
  const codes = new Set(rows.map(row => safeFinalRejectionCode(row.code)))
  const blockers = new Set(rows.map(row => safeFinalRejectionBlocker(row.blocker)))
  const overflow = rows.length >= 8
  const code = overflow || codes.size !== 1 ? "mixed" : [...codes][0]!
  const blocker = overflow || blockers.size !== 1 ? "mixed" : [...blockers][0]!
  return `${safeTerminalCount(total)}/${code}/${blocker}`
}

function safeFinalRejectedOrdinalSummary(rows: readonly FinalRejectedDiagnosticRow[]): string {
  if (rows.length === 0) return "none"
  if (rows.length > 8) return "many"
  return rows.map(row => `${safeRootStepOrdinal(row.ordinal)}:${safeTerminalCount(row.count)}`
    + `/${safeFinalRejectionCode(row.code)}/${safeFinalRejectionBlocker(row.blocker)}`).join(",")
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

function safeChildResultBoundary(input: {
  childStatus: unknown; resultStatus: unknown; structuredResultPresent: unknown; verificationReport: unknown
}): string {
  const childStatus = safeTerminalStatus(input.childStatus)
  const resultStatus = safeResultEnvelopeStatus(input.resultStatus)
  const verificationStatus = safeVerificationStatus(input.verificationReport)
  if (childStatus === "failed" && resultStatus === "completed"
    && (verificationStatus === "failed" || verificationStatus === "unverified")) return "completed_result_not_verified"
  if (childStatus === "failed" && (resultStatus === "failed" || resultStatus === "missing")
    && input.structuredResultPresent === false
    && (verificationStatus === "unavailable" || verificationStatus === "unverified")) {
    return "failed_without_structured_result"
  }
  return "undetermined"
}

function projectSafeTerminalSnapshot(input: {
  turnStatus: unknown; turnError: unknown; rootStatus: unknown; rootFailure: unknown;
  childStatus: unknown; childFailure: unknown; childVerificationReport: unknown; rootTaskId: string; childTaskId: string;
  childEnvelopeStatus: unknown; childStructuredOutputFailureCategory: unknown; childHasFinalText: unknown;
  childHasStructuredResult: unknown; childResultStepCount: unknown; childResultToolCallCount: unknown;
  steps: readonly TerminalStepSummary[]; events: readonly TerminalEventSummary[]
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
    + `;rootSteps=${safeTaskStepSummary(input.rootTaskId, input.steps)}`
    + `;childSteps=${safeTaskStepSummary(input.childTaskId, input.steps)}`
    + `;rootEvents=${safeTaskEventSummary(input.rootTaskId, input.events)}`
    + `;childEvents=${safeTaskEventSummary(input.childTaskId, input.events)}`
}

function safeOptionalStatus(status: unknown, errorCode: unknown): string {
  return status == null ? "none" : `${safeTerminalStatus(status)}/${safeTerminalFailureFamily(errorCode)}`
}

function safeRootWakeCandidateErrorCode(value: unknown): string {
  if (value == null) return "none"
  return value === "root_budget_wait_turn_fenced" || value === "lease_lost" ? value : "other"
}

function safeRootWakeCandidateStatus(status: unknown, errorCode: unknown): string {
  return status == null ? "none" : `${safeTerminalStatus(status)}/${safeRootWakeCandidateErrorCode(errorCode)}`
}

function safeTurnFailureSummary(rows: readonly SafeTurnFailureRow[]): string {
  if (rows.length === 0) return "none"
  if (rows.length > 8) return "many"
  return [...rows].map(row => {
    const family = typeof row.failureFamily === "string" && ["budget", "verification_unverified", "verification_failed",
      "structured_result_invalid", "final_unverified", "evidence_missing", "evidence_conflict", "repair_target_unresolved",
      "model", "persistence", "no_progress", "execution", "completion_gate", "output", "lease", "other"].includes(row.failureFamily)
      ? row.failureFamily : "other"
    return `${family}:${safeTerminalCount(row.count)}`
  }).sort().join(",")
}

function projectSafeWorkerTwoWaitSnapshot(input: WorkerTwoWaitSnapshot): string {
  return `terminal_snapshot=turn:${safeTerminalStatus(input.turnStatus)}/${safeTerminalFailureFamily(input.turnError)}`
    + `/leaseCleared:${safeBoolean(input.turnLeaseCleared)};root:${safeTerminalStatus(input.rootStatus)}`
    + `/${safeTerminalFailureFamily(input.rootFailure)}/leaseCleared:${safeBoolean(input.rootLeaseCleared)}`
    + `/leaseMatchesTurn:${safeBoolean(input.rootLeaseMatchesTurn)}`
    + `;child:${safeTerminalStatus(input.childStatus)}/${safeTerminalFailureFamily(input.childFailure)}`
    + `;childEnvelope=${safeResultEnvelopeStatus(input.childEnvelopeStatus)}/${safeStructuredOutputFailureCategory(input.childStructuredOutputFailureCategory)}`
    + `;childBoundary=${safeChildResultBoundary({ childStatus: input.childStatus, resultStatus: input.childEnvelopeStatus,
      structuredResultPresent: input.childHasStructuredResult, verificationReport: input.childVerificationReport })}`
    + `;childFields=finalText:${safeBoolean(input.childHasFinalText)},structuredResult:${safeBoolean(input.childHasStructuredResult)}`
    + `;resultCounts=steps:${safeOptionalCount(input.childResultStepCount)},toolCalls:${safeOptionalCount(input.childResultToolCallCount)}`
    + `;childVerification=${safeVerificationSummary(input.childVerificationReport)}`
    + `;wait=${safeRootWaitStatus(input.waitStatus, input.waitStatusCount)}/${safeTerminalFailureFamily(input.waitErrorCode)}`
    + `/resolved:${safeBoolean(input.waitResolved)}/suspended:${safeBoolean(input.waitSuspended)}`
    + `/consumed:${safeBoolean(input.waitConsumed)}/targets:${safeTerminalCount(input.waitTargetCount)}`
    + `/matched:${safeTerminalCount(input.waitMatchedCount)}`
    + `;waitStep=${safeOptionalStatus(input.waitStepStatus, input.waitStepError)}`
    + `;candidate=${safeTerminalCount(input.candidateRows)}/${safeRootWakeCandidateStatus(input.candidateStatus, input.candidateError)}`
    + `;binding=${safeTerminalCount(input.bindingRows)}/${safeTerminalCount(input.bindingMatchesCandidate)}`
    + `;resume=${safeTerminalCount(input.resumedEvents)}/${safeTerminalCount(input.exactResumedEvents)}`
    + `;turnFailed=${safeTerminalCount(input.failedEvents)}/${safeTerminalCount(input.exactFailedEvents)}`
    + `/${safeTurnFailureSummary(input.failedEventFamilies)}`
    + `;dispatch=${safeTerminalCount(input.dispatchRows)}/${safeTerminalCount(input.dispatchPublishedRows)}`
    + `/${safeOptionalTerminalCount(input.dispatchAttempts)}/${safeTerminalCount(input.dispatchOwnerRows)}`
    + `;rootSteps=${safeTaskStepSummary(input.rootTaskId, input.rootSteps)}`
    + `;childSteps=${safeTaskStepSummary(input.childTaskId, input.childSteps)}`
    + `;rootEvents=${safeTaskEventSummary(input.rootTaskId, input.rootEvents)}`
    + `;childEvents=${safeTaskEventSummary(input.childTaskId, input.childEvents)}`
}

function projectSafeWorkerOneWaitSnapshot(input: WorkerOneWaitDiagnostic): string {
  const budget = input.budget
    ? `${safeTerminalCount(input.budget.stepLimit)}/${safeTerminalCount(input.budget.usedSteps)}`
      + `/${safeTerminalCount(input.budget.childFirstSteps)}/${safeTerminalCount(input.budget.rootContinuations)}`
      + `/${safeTerminalCount(input.budget.rootRemaining)}/${safeTerminalCount(input.budget.rootWaitableTargetRoots)}`
    : "unavailable"
  return `worker_one_snapshot=turn:${safeTerminalStatus(input.turnStatus)}/${safeTerminalFailureFamily(input.turnError)}`
    + `/leaseCleared:${safeBoolean(input.turnLeaseCleared)}`
    + `;root:${safeTerminalStatus(input.rootStatus)}/${safeTerminalFailureFamily(input.rootFailure)}`
    + `;child:${safeTerminalStatus(input.childStatus)}/${safeTerminalFailureFamily(input.childFailure)}`
    + `;wait:${safeRootWaitStatus(input.waitStatus, input.waitStatusCount)}`
    + `/${safeTerminalCount(input.waitRows)}/${safeTerminalCount(input.waitingRows)}/${safeTerminalCount(input.suspendedRows)}`
    + `/${safeTerminalCount(input.waitStepRows)}/${safeTerminalCount(input.missingWaitStepRows)}`
    + `;rootStep1=${safeRootStepOrdinalStatus(input.rootStepOrdinals, 1)}`
    + `;rootStepOrdinals=${safeRootStepOrdinalSummary(input.rootStepOrdinals)}`
    + `;finalRejected=${safeFinalRejectedSummary(input.finalRejectedRows)}`
    + `;finalRejectedOrdinals=${safeFinalRejectedOrdinalSummary(input.finalRejectedRows)}`
    + `;rootSteps=${safeTaskStepSummary(input.rootTaskId, input.rootSteps)}`
    + `;rootEvents=${safeTaskEventSummary(input.rootTaskId, input.rootEvents)};budget=${budget}`
}

const SAFE_ROOT_BUDGET_STEP_STATUSES = new Set([
  "queued", "streaming", "waiting_for_tool", "waiting_for_approval", "waiting_for_user", "waiting_for_dependency",
  "completed", "failed", "interrupted",
])
const SAFE_ROOT_BUDGET_CONTINUATION_PHASES = new Set([
  "none", "wait_and_wake", "wait_pending", "wake_pending", "wake_candidate", "stopped",
  "all_terminal_evaluation", "all_terminal_consumed",
])

function safeRootBudgetCardinality(value: unknown): string {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return "unavailable"
  return value === 0 ? "none" : value === 1 ? "one" : "many"
}

function safeRootBudgetStepSummary(rows: readonly RootBudgetAdmissionStepRow[]): string {
  return rows.slice(0, 8).map(row => {
    const status = typeof row.status === "string" && SAFE_ROOT_BUDGET_STEP_STATUSES.has(row.status) ? row.status : "other"
    return `${status}:${safeTerminalCount(row.count)}`
  }).join(",") || "none"
}

function safeRootBudgetAdmissionProjection(input: RootBudgetAdmissionDiagnostic): string {
  const budget = input.budget
  const budgetSummary = budget
    ? `${safeTerminalCount(budget.stepLimit)}/${safeTerminalCount(budget.usedSteps)}`
      + `/${safeTerminalCount(budget.childFirstSteps)}/${safeTerminalCount(budget.rootContinuations)}`
      + `/${typeof budget.rootContinuationPhase === "string" && SAFE_ROOT_BUDGET_CONTINUATION_PHASES.has(budget.rootContinuationPhase)
        ? budget.rootContinuationPhase : "other"}/${safeTerminalCount(budget.rootRemaining)}`
    : "unavailable"
  return `worker_one_admission=rootRows=${safeRootBudgetCardinality(input.rootTaskRows)}`
    + `;childRows=${safeRootBudgetCardinality(input.childTaskRows)};rootSteps=${safeRootBudgetStepSummary(input.rootSteps)}`
    + `;budget=${budgetSummary}`
}

async function safeWorkerOneBudgetAdmissionSnapshot(ids: FixtureIds): Promise<string> {
  if (!pool || !ids.turnId) return "worker_one_admission=unavailable"
  let client: PoolClient | undefined
  try {
    client = await pool.connect()
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY")
    const scope = await client.query<{
      rootTaskId: string | null; rootTaskRows: number; childTaskRows: number
    }>(`SELECT turn."rootTaskId" AS "rootTaskId",
        (SELECT COUNT(*)::int FROM "sub_agent_tasks" AS root WHERE root."id" = turn."rootTaskId"
          AND root."sessionId" = turn."sessionId" AND root."turnId" = turn."id" AND root."parentTaskId" IS NULL) AS "rootTaskRows",
        (SELECT COUNT(*)::int FROM "sub_agent_tasks" AS child WHERE child."sessionId" = turn."sessionId"
          AND child."turnId" = turn."id" AND child."rootTaskId" = turn."rootTaskId"
          AND child."parentTaskId" = turn."rootTaskId") AS "childTaskRows"
      FROM "agent_turns" AS turn
      JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = turn."userId"
      WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3`,
    [ids.turnId, ids.sessionId, ids.userId])
    const row = scope.rows[0]
    if (scope.rows.length !== 1 || !row?.rootTaskId || row.rootTaskRows !== 1
      || (ids.rootTaskId && ids.rootTaskId !== row.rootTaskId)) {
      await client.query("ROLLBACK")
      return safeRootBudgetAdmissionProjection({ rootTaskRows: row?.rootTaskRows ?? 0,
        childTaskRows: row?.childTaskRows ?? 0, rootSteps: [], budget: null })
    }
    const rootSteps = await client.query<RootBudgetAdmissionStepRow>(`SELECT step."status", COUNT(*)::int AS "count"
      FROM "agent_steps" AS step
      JOIN "agent_sessions" AS session ON session."id" = step."sessionId" AND session."userId" = $3
      JOIN "agent_turns" AS turn ON turn."id" = step."turnId" AND turn."sessionId" = step."sessionId"
        AND turn."userId" = $3 AND turn."rootTaskId" = $4
      WHERE step."sessionId" = $1 AND step."turnId" = $2 AND step."taskId" = $4
      GROUP BY step."status" ORDER BY step."status" LIMIT 8`, [ids.sessionId, ids.turnId, ids.userId, row.rootTaskId])
    let budget: RootBudgetAdmissionProjection | null = null
    try {
      const current = await readRootStepReservations(client, { kind: "turn", userId: ids.userId, sessionId: ids.sessionId,
        turnId: ids.turnId, taskId: row.rootTaskId, rootTaskId: row.rootTaskId })
      budget = current
    } catch { /* The diagnostic reports only ledger availability, never a raw database error. */ }
    const snapshot = safeRootBudgetAdmissionProjection({ rootTaskRows: row.rootTaskRows,
      childTaskRows: row.childTaskRows, rootSteps: rootSteps.rows, budget })
    await client.query("COMMIT")
    return snapshot
  } catch {
    try { await client?.query("ROLLBACK") } catch { /* Diagnostic read failure stays unavailable. */ }
    return "worker_one_admission=unavailable"
  } finally { client?.release() }
}

async function safeWorkerTwoTerminalSnapshot(ids: FixtureIds): Promise<string> {
  if (!pool || !ids.turnId || !ids.rootTaskId || !ids.childTaskId || !ids.waitId) return "terminal_snapshot=unavailable"
  let client: PoolClient | undefined
  try {
    client = await pool.connect()
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
    const candidateId = rootBudgetWaitCandidateStepId(ids.waitId)
    const resumedKey = `root-budget-wait:${ids.waitId}:resumed`
    const dispatchKey = `turn-dispatch:${ids.turnId}`
    const dispatchOwner = `root-budget-wait:${ids.waitId}`
    const state = await client.query<WorkerTwoWaitSnapshot>(`SELECT turn."status" AS "turnStatus", turn."error" AS "turnError",
        turn."leaseOwnerId" IS NULL AS "turnLeaseCleared",
        root."status" AS "rootStatus", root."failureReason" AS "rootFailure",
        root."leaseOwner" IS NULL AND root."leaseExpiresAt" IS NULL AS "rootLeaseCleared",
        root."leaseOwner" IS NOT NULL AND root."leaseOwner" = turn."leaseOwnerId" AS "rootLeaseMatchesTurn",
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
        wait."status" AS "waitStatus", CASE WHEN wait."id" IS NULL THEN 0 ELSE 1 END::int AS "waitStatusCount",
        wait."errorCode" AS "waitErrorCode", wait."resolvedAt" IS NOT NULL AS "waitResolved",
        wait."suspendedAt" IS NOT NULL AS "waitSuspended", wait."consumedAt" IS NOT NULL AS "waitConsumed",
        CASE WHEN jsonb_typeof(wait."targetTaskIds") = 'array' THEN jsonb_array_length(wait."targetTaskIds") ELSE NULL END::int AS "waitTargetCount",
        CASE WHEN jsonb_typeof(wait."matchedTaskIds") = 'array' THEN jsonb_array_length(wait."matchedTaskIds") ELSE NULL END::int AS "waitMatchedCount",
        waitStep."status" AS "waitStepStatus", waitStep."errorCode" AS "waitStepError",
        (SELECT COUNT(*)::int FROM "agent_steps" AS candidate WHERE candidate."sessionId" = turn."sessionId"
          AND candidate."turnId" = turn."id" AND candidate."taskId" = root."id" AND candidate."id" = $6) AS "candidateRows",
        (SELECT candidate."status" FROM "agent_steps" AS candidate WHERE candidate."sessionId" = turn."sessionId"
          AND candidate."turnId" = turn."id" AND candidate."taskId" = root."id" AND candidate."id" = $6 LIMIT 1) AS "candidateStatus",
        (SELECT candidate."errorCode" FROM "agent_steps" AS candidate WHERE candidate."sessionId" = turn."sessionId"
          AND candidate."turnId" = turn."id" AND candidate."taskId" = root."id" AND candidate."id" = $6 LIMIT 1) AS "candidateError",
        (SELECT COUNT(*)::int FROM "agent_root_budget_wait_bindings" AS binding WHERE binding."userId" = turn."userId"
          AND binding."sessionId" = turn."sessionId" AND binding."turnId" = turn."id" AND binding."rootTaskId" = root."id"
          AND binding."waitId" = wait."id") AS "bindingRows",
        (SELECT COUNT(*)::int FROM "agent_root_budget_wait_bindings" AS binding WHERE binding."userId" = turn."userId"
          AND binding."sessionId" = turn."sessionId" AND binding."turnId" = turn."id" AND binding."rootTaskId" = root."id"
          AND binding."waitId" = wait."id" AND binding."stepId" = $6) AS "bindingMatchesCandidate",
        (SELECT COUNT(*)::int FROM "agent_events" AS event WHERE event."sessionId" = turn."sessionId"
          AND event."turnId" = turn."id" AND event."type" = 'turn.resumed') AS "resumedEvents",
        (SELECT COUNT(*)::int FROM "agent_events" AS event WHERE event."sessionId" = turn."sessionId"
          AND event."turnId" = turn."id" AND event."type" = 'turn.resumed' AND event."itemId" IS NULL
          AND event."taskId" IS NULL AND event."actor" = 'system' AND event."correlationId" = turn."id"
          AND event."causationId" = wait."id" AND event."idempotencyKey" = $7
          AND event."payload"->>'waitId' = wait."id" AND event."payload"->>'turnId' = turn."id"
          AND event."payload"->>'status' = wait."status"
          AND CASE WHEN wait."errorCode" IS NULL THEN event."payload"->'errorCode' = 'null'::jsonb
            ELSE event."payload"->>'errorCode' = wait."errorCode" END
          AND event."payload"->'matchedTaskIds' = wait."matchedTaskIds") AS "exactResumedEvents",
        (SELECT COUNT(*)::int FROM "agent_events" AS event WHERE event."sessionId" = turn."sessionId"
          AND event."turnId" = turn."id" AND event."type" = 'turn.failed') AS "failedEvents",
        (SELECT COUNT(*)::int FROM "agent_events" AS event WHERE event."sessionId" = turn."sessionId"
          AND event."turnId" = turn."id" AND event."type" = 'turn.failed' AND event."itemId" IS NOT NULL
          AND event."taskId" = root."id" AND event."actor" = 'orchestrator' AND event."correlationId" = turn."id"
          AND left(event."idempotencyKey", char_length('turn:' || turn."id" || ':event:turn-failed:'))
            = 'turn:' || turn."id" || ':event:turn-failed:'
          AND event."payload"->>'turnId' = turn."id" AND event."payload"->>'taskId' = root."id"
          AND event."payload"->>'errorCode' IS NOT NULL
          AND event."idempotencyKey" = 'turn:' || turn."id" || ':event:turn-failed:' || (event."payload"->>'errorCode')) AS "exactFailedEvents",
        (SELECT COUNT(*)::int FROM "agent_outbox" AS outbox WHERE outbox."aggregateId" = turn."sessionId"
          AND outbox."topic" = 'agent.turn.dispatch' AND outbox."idempotencyKey" = $8) AS "dispatchRows",
        (SELECT COUNT(*)::int FROM "agent_outbox" AS outbox WHERE outbox."aggregateId" = turn."sessionId"
          AND outbox."topic" = 'agent.turn.dispatch' AND outbox."idempotencyKey" = $8 AND outbox."publishedAt" IS NOT NULL) AS "dispatchPublishedRows",
        (SELECT MAX(outbox."attemptCount")::int FROM "agent_outbox" AS outbox WHERE outbox."aggregateId" = turn."sessionId"
          AND outbox."topic" = 'agent.turn.dispatch' AND outbox."idempotencyKey" = $8) AS "dispatchAttempts",
        (SELECT COUNT(*)::int FROM "agent_outbox" AS outbox WHERE outbox."aggregateId" = turn."sessionId"
          AND outbox."topic" = 'agent.turn.dispatch' AND outbox."idempotencyKey" = $8 AND outbox."payload"->>'ownerId' = $9) AS "dispatchOwnerRows"
      FROM "agent_turns" AS turn
      JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."sessionId" = turn."sessionId"
        AND root."turnId" = turn."id" AND root."parentTaskId" IS NULL
      LEFT JOIN "sub_agent_tasks" AS child ON child."id" = $4 AND child."sessionId" = turn."sessionId"
        AND child."turnId" = turn."id" AND child."rootTaskId" = root."id" AND child."parentTaskId" = root."id"
      LEFT JOIN "agent_root_budget_waits" AS wait ON wait."id" = $10 AND wait."userId" = turn."userId"
        AND wait."sessionId" = turn."sessionId" AND wait."turnId" = turn."id" AND wait."rootTaskId" = root."id"
      LEFT JOIN "agent_steps" AS waitStep ON waitStep."id" = wait."stepId" AND waitStep."sessionId" = wait."sessionId"
        AND waitStep."turnId" = wait."turnId" AND waitStep."taskId" = wait."rootTaskId"
      WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3 AND turn."rootTaskId" = $5`,
    [ids.turnId, ids.sessionId, ids.userId, ids.childTaskId, ids.rootTaskId, candidateId, resumedKey, dispatchKey, dispatchOwner, ids.waitId])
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
    const failedEventFamilies = await client.query<SafeTurnFailureRow>(`SELECT CASE event."payload"->>'errorCode'
        WHEN 'budget_exhausted' THEN 'budget' WHEN 'step_limit' THEN 'budget'
        WHEN 'business_precondition_failed' THEN 'completion_gate' WHEN 'lease_lost' THEN 'lease'
        WHEN 'root_budget_wait_turn_fenced' THEN 'lease' WHEN 'no_progress' THEN 'no_progress'
        WHEN 'turn_execution_failed' THEN 'execution' WHEN 'persistence_conflict' THEN 'persistence'
        WHEN 'model_incomplete' THEN 'model' WHEN 'provider_result_unknown' THEN 'model'
        ELSE 'other' END AS "failureFamily", COUNT(*)::int AS "count"
      FROM "agent_events" AS event JOIN "agent_sessions" AS session
        ON session."id" = event."sessionId" AND session."userId" = $3
      JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId"
        AND turn."userId" = $3 AND turn."rootTaskId" = $4
      WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."type" = 'turn.failed'
        AND event."actor" = 'orchestrator' GROUP BY "failureFamily" ORDER BY "failureFamily" LIMIT 8`,
    [ids.sessionId, ids.turnId, ids.userId, ids.rootTaskId])
    const waitSnapshot = projectSafeWorkerTwoWaitSnapshot({ ...state.rows[0]!, rootSteps: steps.rows.filter(row => row.taskId === ids.rootTaskId),
      childSteps: steps.rows.filter(row => row.taskId === ids.childTaskId), rootEvents: events.rows.filter(row => row.taskId === ids.rootTaskId),
      childEvents: events.rows.filter(row => row.taskId === ids.childTaskId), failedEventFamilies: failedEventFamilies.rows,
      rootTaskId: ids.rootTaskId, childTaskId: ids.childTaskId })
    await client.query("COMMIT")
    return waitSnapshot
  } catch {
    try { await client?.query("ROLLBACK") } catch { /* Diagnostic read failure stays unavailable. */ }
    return "terminal_snapshot=unavailable"
  } finally {
    client?.release()
  }
}

async function safeTurnQueueGenerationSnapshot(ids: FixtureIds): Promise<string> {
  if (!pool || !turnQueue || !ids.turnId || !ids.sessionId || !ids.userId || !ids.rootTaskId || !ids.waitId) return "bull=unavailable"
  try {
    const expectedOwner = `root-budget-wait:${ids.waitId}`
    const dispatch = await pool.query<{ attempts: number; ownerId: string | null; published: boolean; turnStatus: string; leaseVersion: number }>(
      `SELECT dispatch."attemptCount" AS "attempts", dispatch."payload"->>'ownerId' AS "ownerId",
          dispatch."publishedAt" IS NOT NULL AS "published", turn."status" AS "turnStatus", turn."leaseVersion"
       FROM "agent_outbox" AS dispatch
       JOIN "agent_turns" AS turn ON turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3
         AND turn."rootTaskId" = $5
       JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = turn."userId"
       WHERE dispatch."topic" = 'agent.turn.dispatch' AND dispatch."aggregateId" = $2
         AND dispatch."idempotencyKey" = $4 AND dispatch."payload"->>'turnId' = $1
         AND dispatch."payload"->>'sessionId' = $2 AND dispatch."payload"->>'ownerId' = $6
       LIMIT 2`,
      [ids.turnId, ids.sessionId, ids.userId, `turn-dispatch:${ids.turnId}`, ids.rootTaskId, expectedOwner])
    if (dispatch.rows.length !== 1) return `bull=dispatch_${dispatch.rows.length === 0 ? "missing" : "ambiguous"}`
    const row = dispatch.rows[0]!
    if (row.published !== true || !Number.isSafeInteger(row.attempts) || row.attempts < 1 || row.ownerId !== expectedOwner) {
      return "bull=dispatch_mismatch"
    }
    const generation = Math.max(0, row.attempts - 1)
    const expectedJobId = turnJobId(ids.turnId, generation)
    const job = await turnQueue.getJob(expectedJobId)
    if (!job) return projectSafeTurnJobSnapshot({ outboxAttempts: row.attempts, generation, state: "unknown",
      attemptsMade: null, maxAttempts: null, processed: null, finished: null, jobIdMatches: false,
      payloadMatches: false, failure: null, turnStatus: row.turnStatus, leaseVersion: row.leaseVersion })
    const payload = jsonRecord(job.data)
    const state = await job.getState().catch(() => "unknown")
    return projectSafeTurnJobSnapshot({ outboxAttempts: row.attempts, generation, state,
      attemptsMade: job.attemptsMade, maxAttempts: job.opts.attempts,
      processed: job.processedOn != null, finished: job.finishedOn != null,
      jobIdMatches: job.id === expectedJobId,
      payloadMatches: exactTurnJobPayloadMatches(payload, { turnId: ids.turnId, sessionId: ids.sessionId, ownerId: expectedOwner }),
      failure: job.failedReason, turnStatus: row.turnStatus, leaseVersion: row.leaseVersion })
  } catch { return "bull=unavailable" }
}

async function safeTurnDeadLetterSnapshot(ids: FixtureIds): Promise<string> {
  if (!pool || !ids.turnId || !ids.sessionId || !ids.waitId) return "dlq=unavailable"
  try {
    const result = await pool.query<SafeTurnDlqRow>(
      `SELECT CASE payload->>'reason_code'
          WHEN 'schema_invalid_payload' THEN 'schema' WHEN 'max_retries_exhausted' THEN 'max_retries'
          WHEN 'execution_failed' THEN 'execution' WHEN 'lease_lost' THEN 'lease'
          WHEN 'cognitive_agenda_resume_fence_invalid' THEN 'resume_fence' ELSE 'other' END AS "reasonCategory",
        CASE payload->>'error_code'
          WHEN 'turn_execution_error' THEN 'execution' WHEN 'lease_not_available' THEN 'lease_not_available'
          WHEN 'lease_lost' THEN 'lease' WHEN 'cognitive_agenda_resume_fence_invalid' THEN 'resume_fence'
          WHEN 'invalid_payload' THEN 'payload_invalid' ELSE 'other' END AS "errorCategory",
        COUNT(*)::int AS "count"
       FROM "agent_outbox"
       WHERE "topic" = 'agent.turn.dlq' AND "aggregateId" = $1
         AND "payload"->>'turnId' = $1 AND "payload"->>'sessionId' = $2
         AND "payload"->>'ownerId' = $3
       GROUP BY "reasonCategory", "errorCategory"
       ORDER BY "reasonCategory", "errorCategory" LIMIT 9`,
      [ids.turnId, ids.sessionId, `root-budget-wait:${ids.waitId}`])
    return projectSafeTurnDlqSummary(result.rows)
  } catch { return "dlq=unavailable" }
}

async function safeWorkerOneWaitSnapshot(ids: FixtureIds): Promise<string> {
  if (!pool || !ids.turnId) return "worker_one_snapshot=unavailable"
  let client: PoolClient | undefined
  try {
    client = await pool.connect()
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY")
    const scope = await client.query<{
      rootTaskId: string | null; rootTaskRows: number; childTaskId: string | null; childTaskRows: number
    }>(`SELECT turn."rootTaskId" AS "rootTaskId",
        (SELECT COUNT(*)::int FROM "sub_agent_tasks" AS root WHERE root."id" = turn."rootTaskId"
          AND root."sessionId" = turn."sessionId" AND root."turnId" = turn."id" AND root."parentTaskId" IS NULL) AS "rootTaskRows",
        (SELECT MIN(child."id") FROM "sub_agent_tasks" AS child WHERE child."sessionId" = turn."sessionId"
          AND child."turnId" = turn."id" AND child."rootTaskId" = turn."rootTaskId"
          AND child."parentTaskId" = turn."rootTaskId") AS "childTaskId",
        (SELECT COUNT(*)::int FROM "sub_agent_tasks" AS child WHERE child."sessionId" = turn."sessionId"
          AND child."turnId" = turn."id" AND child."rootTaskId" = turn."rootTaskId"
          AND child."parentTaskId" = turn."rootTaskId") AS "childTaskRows"
      FROM "agent_turns" AS turn
      JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = turn."userId"
      WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3`,
    [ids.turnId, ids.sessionId, ids.userId])
    const scopeRow = scope.rows[0]
    const rootTaskId = scopeRow?.rootTaskId ?? null
    const childTaskId = scopeRow?.childTaskId ?? null
    const rootTaskRows = scopeRow?.rootTaskRows ?? 0
    const childTaskRows = scopeRow?.childTaskRows ?? 0
    const scopeLabel = `rootRows=${rootTaskRows === 0 ? "none" : rootTaskRows === 1 ? "one" : "many"}`
      + `;childRows=${childTaskRows === 0 ? "none" : childTaskRows === 1 ? "one" : "many"}`
    if (scope.rows.length !== 1 || rootTaskRows !== 1 || childTaskRows !== 1 || !rootTaskId || !childTaskId
      || (ids.rootTaskId && ids.rootTaskId !== rootTaskId) || (ids.childTaskId && ids.childTaskId !== childTaskId)) {
      await client.query("ROLLBACK")
      return `worker_one_snapshot=scope_unavailable;${scopeLabel}`
    }
    const state = await client.query<{
      turnStatus: string; turnError: string | null; turnLeaseCleared: boolean; rootStatus: string; rootFailure: string | null;
      childStatus: string; childFailure: string | null; waitStatus: string | null; waitStatusCount: number; waitRows: number;
      waitingRows: number; suspendedRows: number; waitStepRows: number; missingWaitStepRows: number
    }>(`SELECT turn."status" AS "turnStatus", turn."error" AS "turnError", turn."leaseOwnerId" IS NULL AS "turnLeaseCleared",
        root."status" AS "rootStatus", root."failureReason" AS "rootFailure",
        child."status" AS "childStatus", child."failureReason" AS "childFailure",
        MIN(wait."status") AS "waitStatus", COUNT(DISTINCT wait."status")::int AS "waitStatusCount",
        COUNT(wait."id")::int AS "waitRows",
        COUNT(wait."id") FILTER (WHERE wait."status" = 'waiting')::int AS "waitingRows",
        COUNT(wait."id") FILTER (WHERE wait."suspendedAt" IS NOT NULL)::int AS "suspendedRows",
        COUNT(wait."id") FILTER (WHERE waitStep."status" = 'waiting_for_dependency')::int AS "waitStepRows",
        COUNT(wait."id") FILTER (WHERE wait."id" IS NOT NULL AND waitStep."id" IS NULL)::int AS "missingWaitStepRows"
      FROM "agent_turns" AS turn
      JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = $3
      JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."sessionId" = turn."sessionId"
        AND root."turnId" = turn."id" AND root."parentTaskId" IS NULL
      JOIN "sub_agent_tasks" AS child ON child."id" = $4 AND child."sessionId" = turn."sessionId"
        AND child."turnId" = turn."id" AND child."rootTaskId" = root."id" AND child."parentTaskId" = root."id"
      LEFT JOIN "agent_root_budget_waits" AS wait ON wait."userId" = turn."userId" AND wait."sessionId" = turn."sessionId"
        AND wait."turnId" = turn."id" AND wait."rootTaskId" = root."id"
      LEFT JOIN "agent_steps" AS waitStep ON waitStep."id" = wait."stepId" AND waitStep."sessionId" = wait."sessionId"
        AND waitStep."turnId" = wait."turnId" AND waitStep."taskId" = root."id"
      WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3 AND turn."rootTaskId" = $5
      GROUP BY turn."status", turn."error", turn."leaseOwnerId" IS NULL, root."status", root."failureReason",
        child."status", child."failureReason"`,
      [ids.turnId, ids.sessionId, ids.userId, childTaskId, rootTaskId])
    if (state.rows.length !== 1) {
      await client.query("ROLLBACK")
      return "worker_one_snapshot=unavailable"
    }
    const rootSteps = await client.query<TerminalStepSummary>(`SELECT "taskId", "status", "errorCode", COUNT(*)::int AS "count"
      FROM "agent_steps" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3
      GROUP BY "taskId", "status", "errorCode" ORDER BY "status", "errorCode" LIMIT 16`,
      [ids.sessionId, ids.turnId, rootTaskId])
    const rootEvents = await client.query<TerminalEventSummary>(`SELECT "taskId", "type", COUNT(*)::int AS "count"
      FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3
        AND "type" IN ('step.started', 'step.completed', 'model.started', 'model.completed', 'model.failed', 'model.usage')
        GROUP BY "taskId", "type" ORDER BY "type"`, [ids.sessionId, ids.turnId, rootTaskId])
    const rootStepOrdinals = await client.query<RootStepOrdinalDiagnosticRow>(`SELECT step."ordinal", step."status", step."errorCode", COUNT(*)::int AS "count"
      FROM "agent_steps" AS step
      JOIN "agent_sessions" AS session ON session."id" = step."sessionId" AND session."userId" = $3
      JOIN "agent_turns" AS turn ON turn."id" = step."turnId" AND turn."sessionId" = step."sessionId" AND turn."userId" = $3
        AND turn."rootTaskId" = $4
      WHERE step."sessionId" = $1 AND step."turnId" = $2 AND step."taskId" = $4
      GROUP BY step."ordinal", step."status", step."errorCode" ORDER BY step."ordinal", step."status", step."errorCode" LIMIT 8`,
      [ids.sessionId, ids.turnId, ids.userId, rootTaskId])
    const finalRejected = await client.query<FinalRejectedDiagnosticRow>(`SELECT step."ordinal", event."payload"->>'code' AS "code",
        event."payload"->>'blocker' AS "blocker", COUNT(*)::int AS "count"
      FROM "agent_events" AS event
      JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $3
      JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId"
        AND turn."userId" = $3 AND turn."rootTaskId" = $4
      LEFT JOIN "agent_steps" AS step ON step."id" = event."correlationId" AND step."sessionId" = event."sessionId"
        AND step."turnId" = event."turnId" AND step."taskId" = event."taskId"
      WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."taskId" = $4
        AND event."type" = 'final.rejected' AND event."actor" = 'orchestrator'
      GROUP BY step."ordinal", event."payload"->>'code', event."payload"->>'blocker'
      ORDER BY step."ordinal" NULLS FIRST, event."payload"->>'code', event."payload"->>'blocker' LIMIT 8`,
      [ids.sessionId, ids.turnId, ids.userId, rootTaskId])
    let budget: RootWaitBudgetProjection | null = null
    try {
      budget = await readRootStepReservations(client, { kind: "turn", userId: ids.userId, sessionId: ids.sessionId,
        turnId: ids.turnId, taskId: rootTaskId, rootTaskId })
    } catch { /* Keep the bounded Wait/task snapshot even when the ledger itself is unreadable. */ }
      const snapshot = projectSafeWorkerOneWaitSnapshot({ ...state.rows[0]!, rootTaskId, childTaskId,
        rootSteps: rootSteps.rows, rootEvents: rootEvents.rows,
      rootStepOrdinals: rootStepOrdinals.rows, finalRejectedRows: finalRejected.rows, budget })
    await client.query("COMMIT")
    return snapshot
  } catch {
    try { await client?.query("ROLLBACK") } catch { /* Diagnostic read failure stays unavailable. */ }
    return "worker_one_snapshot=unavailable"
  } finally { client?.release() }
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

  it("projects only fixed process progress and error categories", async () => {
    const rootBudgetPlanFailureCategory = await loadRootPlanFailureCategory()
    const diagnostic = fixtureFailureDiagnostic({
      output: ["WORKER_READY one", "ROOT_PLAN_MODEL_REQUEST 1", "COMMAND_ACCEPTED {\"turnId\":\"private-id\"}"],
      errors: ["ROOT_WAIT_RESUME_GATE_STAGE fence_validation_entered", "ROOT_WAIT_RESUME_GATE_STAGE proof_started",
        "ROOT_WAIT_RESUME_GATE_STAGE proof_rejected", "ROOT_WAIT_RESUME_PROOF_STAGE wait_anchor",
        "canonical_root_budget_wait_resolver_unavailable", "private stderr"],
    })
    expect(diagnostic).toBe("phase=root_plan; stages=worker_ready_one>root_plan_model_request_1; category=wait_resolver; resumeGateStage=proof_rejected; resumeProofStage=wait_anchor; stderrLines=6; resumeGateStages=fence_validation_entered>proof_started>proof_rejected")
    expect(diagnostic).not.toContain("private-id")
    expect(diagnostic).not.toContain("private stderr")
    expect(safeRootWakeCandidateErrorCode("root_budget_wait_turn_fenced")).toBe("root_budget_wait_turn_fenced")
    expect(safeRootWakeCandidateErrorCode("lease_lost")).toBe("lease_lost")
    expect(safeRootWakeCandidateErrorCode("private-error-id")).toBe("other")
    expect(safeRootWakeCandidateErrorCode(null)).toBe("none")
    const postProof = fixtureFailureDiagnostic({
      output: ["ROOT_WAIT_POST_PROOF_STAGE state_load_entered", "ROOT_WAIT_POST_PROOF_STAGE state_load_returned",
        "ROOT_WAIT_POST_PROOF_STAGE root_step_or_wait_entered", "ROOT_WAIT_POST_PROOF_STAGE unknownstage",
        "ROOT_WAIT_POST_PROOF_STAGE private-id", "ROOT_WAIT_POST_PROOF_FAILURE continuation_missing error"],
      errors: [],
    })
    expect(postProof).toContain("postProofStages=state_load_entered>state_load_returned>root_step_or_wait_entered>unavailable")
    expect(postProof).toContain("postProofFailure=continuation_missing/error")
    expect(postProof).not.toContain("private-id")
    const leaseFailure = fixtureFailureDiagnostic({
      output: ["ROOT_WAIT_POST_PROOF_STAGE state_load_entered", "ROOT_WAIT_POST_PROOF_STAGE state_load_failed",
        "ROOT_WAIT_POST_PROOF_FAILURE lease_lost error"],
      errors: [],
    })
    expect(leaseFailure).toContain("postProofStages=state_load_entered>state_load_failed")
    expect(leaseFailure).toContain("postProofFailure=lease_lost/error")
    const bindingInputFailure = fixtureFailureDiagnostic({ output: ["ROOT_WAIT_POST_PROOF_FAILURE binding_input type_error"], errors: [] })
    expect(bindingInputFailure).toContain("postProofFailure=binding_input/type_error")
    const requestSnapshotFailure = fixtureFailureDiagnostic({ output: ["ROOT_WAIT_POST_PROOF_FAILURE request_snapshot error"], errors: [] })
    expect(requestSnapshotFailure).toContain("postProofFailure=request_snapshot/error")
    const request = ({ schemaVersion: "agent-harness.v2", provider: "fixture", model: "fixture-model", messages: [], tools: [],
      capabilities: { nativeTools: true, structuredOutput: true, streaming: true, continuationCursor: false }, signal: new AbortController().signal,
      metadata: { sessionId: "fixture-session", turnId: "fixture-turn", stepId: "fixture-step", taskId: "fixture-task" } } as Parameters<typeof snapshotRootBudgetWaitModelRequest>[0])
    expect(rootBudgetWaitRequestSnapshotProjection(snapshotRootBudgetWaitModelRequest, request))
      .toBe("request_shape=valid;signal=valid;metadata=valid;messages=valid;tools=valid;capabilities=valid;outputSchema=absent;toolChoice=absent;continuation=absent;maxOutputTokens=absent")
    const unsafeTool = ({ ...request, tools: [{ name: "private-tool", parameters: { properties: { secret: { type: "string", description: undefined } } } }] } as Parameters<typeof snapshotRootBudgetWaitModelRequest>[0])
    const unsafeToolProjection = rootBudgetWaitRequestSnapshotProjection(snapshotRootBudgetWaitModelRequest, unsafeTool)
    expect(unsafeToolProjection).toContain(";tools=invalid;")
    expect(unsafeToolProjection).not.toContain("private-tool")
    expect(rootBudgetWaitRequestSnapshotProjection(snapshotRootBudgetWaitModelRequest, { ...request, signal: {} }))
      .toContain("signal=invalid")
    expect(rootBudgetWaitRequestSnapshotProjection(snapshotRootBudgetWaitModelRequest, { ...request,
      metadata: { ...request.metadata, privateExtra: "private-value" } })).toContain("metadata=invalid")
    const projectedRequestFailure = fixtureFailureDiagnostic({ output: [
      "ROOT_WAIT_POST_PROOF_FAILURE request_snapshot error",
      "ROOT_WAIT_REQUEST_SNAPSHOT request_shape=valid;signal=valid;metadata=valid;messages=valid;tools=invalid;capabilities=valid;outputSchema=absent;toolChoice=absent;continuation=absent;maxOutputTokens=absent",
    ], errors: [] })
    expect(projectedRequestFailure).toContain("requestSnapshot=request_shape=valid;signal=valid;metadata=valid;messages=valid;tools=invalid")
    const unrecognizedRequestFailure = fixtureFailureDiagnostic({ output: ["ROOT_WAIT_REQUEST_SNAPSHOT request_shape=valid;signal=valid;private-id"], errors: [] })
    expect(unrecognizedRequestFailure).toContain("requestSnapshot=unavailable")
    expect(unrecognizedRequestFailure).not.toContain("private-id")
    const ownerFailure = fixtureFailureDiagnostic({ output: ["ROOT_WAIT_POST_PROOF_FAILURE owner_invalid error"], errors: [] })
    expect(ownerFailure).toContain("postProofFailure=owner_invalid/error")
    const databasePostProofFailure = fixtureFailureDiagnostic({ output: ["ROOT_WAIT_POST_PROOF_FAILURE database_lock_unavailable error"], errors: [] })
    expect(databasePostProofFailure).toContain("postProofFailure=database_lock_unavailable/error")
    const unknownPostProofFailure = fixtureFailureDiagnostic({ output: ["ROOT_WAIT_POST_PROOF_FAILURE private-error-id private-name"], errors: [] })
    expect(unknownPostProofFailure).toContain("postProofFailure=unavailable")
    expect(unknownPostProofFailure).not.toContain("private-error-id")
    const stateQueryDiagnostic = fixtureFailureDiagnostic({ output: [
      "ROOT_WAIT_STATE_QUERY_TRACE turn_entered>turn_returned>steps_entered>steps_returned>root_candidate_entered>root_candidate_failed>private_id",
    ], errors: [] })
    expect(stateQueryDiagnostic).toContain("stateQueryTrace=turn_entered>turn_returned>steps_entered>steps_returned>root_candidate_entered>root_candidate_failed>unavailable_entered")
    expect(stateQueryDiagnostic).not.toContain("private_id")
    const releaseDiagnostic = fixtureFailureDiagnostic({ output: [
      "ROOT_WAIT_STATE_QUERY_TRACE transaction_entered>transaction_returned>client_release_entered>client_release_failed",
    ], errors: [] })
    expect(releaseDiagnostic).toContain("stateQueryTrace=transaction_entered>transaction_returned>client_release_entered>client_release_failed")
    const stateLoadFailure = fixtureFailureDiagnostic({ output: [
      "ROOT_WAIT_POST_PROOF_STAGE state_load_entered", "ROOT_WAIT_STATE_LOAD_FAILURE turn_not_owned error",
      "ROOT_WAIT_STATE_LOAD_FAILURE private-error-id private-name",
    ], errors: [] })
    expect(stateLoadFailure).toContain("stateLoadFailure=unavailable")
    expect(stateLoadFailure).not.toContain("private-error-id")
    const allowedStateLoadFailure = fixtureFailureDiagnostic({ output: ["ROOT_WAIT_STATE_LOAD_FAILURE root_terminal turn_engine_error"], errors: [] })
    expect(allowedStateLoadFailure).toContain("stateLoadFailure=root_terminal/turn_engine_error")
    const databaseStateLoadFailure = fixtureFailureDiagnostic({ output: ["ROOT_WAIT_STATE_LOAD_FAILURE database_lock_unavailable error"], errors: [] })
    expect(databaseStateLoadFailure).toContain("stateLoadFailure=database_lock_unavailable/error")
    const stateLoadFailureHistory = fixtureFailureDiagnostic({ output: [
      "ROOT_WAIT_STATE_LOAD_FAILURE budget_history error",
      "ROOT_WAIT_STATE_LOAD_FAILURE agenda_resume_invalid error",
      "ROOT_WAIT_STATE_LOAD_FAILURE private-error-id private-name",
    ], errors: [] })
    expect(stateLoadFailureHistory).toContain("stateLoadFailureHistory=budget_history/error>agenda_resume_invalid/error>unavailable")
    expect(stateLoadFailureHistory).not.toContain("private-error-id")
    const stateLoadFailureHistoryCapped = fixtureFailureDiagnostic({ output: [
      "ROOT_WAIT_STATE_LOAD_FAILURE private-error-id private-name",
      ...Array.from({ length: 8 }, () => "ROOT_WAIT_STATE_LOAD_FAILURE turn_not_owned error"),
    ], errors: [] })
    expect(stateLoadFailureHistoryCapped).toContain(`stateLoadFailureHistory=${Array.from({ length: 8 }, () => "turn_not_owned/error").join(">")}`)
    expect(stateLoadFailureHistoryCapped).not.toContain("unavailable>turn_not_owned")
    const operationStage = fixtureFailureDiagnostic({ output: [], errors: ["ROOT_WAIT_RESUME_PROOF_OPERATION_STAGE wait_row returned"] })
    expect(operationStage).toContain("resumeProofOperationStage=wait_row:returned")
    const unknownOperationStage = fixtureFailureDiagnostic({ output: [], errors: ["ROOT_WAIT_RESUME_PROOF_OPERATION_STAGE private-operation-id entered"] })
    expect(unknownOperationStage).toContain("resumeProofOperationStage=unavailable")
    expect(unknownOperationStage).not.toContain("private-operation-id")
    const reservationReadStage = fixtureFailureDiagnostic({ output: [], errors: ["ROOT_STEP_RESERVATION_PHASE continuation_ledger entered"] })
    expect(reservationReadStage).toContain("reservationReadStage=continuation_ledger:entered")
    expect(reservationReadStage).toContain("reservationReadHistory=continuation_ledger:entered")
    const unknownReservationReadStage = fixtureFailureDiagnostic({ output: [], errors: ["ROOT_STEP_RESERVATION_PHASE private-stage entered"] })
    expect(unknownReservationReadStage).toContain("reservationReadStage=unavailable")
    expect(unknownReservationReadStage).not.toContain("private-stage")
    const reservationReadHistory = fixtureFailureDiagnostic({ output: [], errors: [
      "ROOT_STEP_RESERVATION_PHASE private-stage entered",
      ...Array.from({ length: 8 }, (_, index) => `ROOT_STEP_RESERVATION_PHASE ${index % 2 ? "continuation_ledger" : "family_rows"} ${index % 2 ? "entered" : "returned"}`),
    ] })
    expect(reservationReadHistory).toContain(`reservationReadHistory=${Array.from({ length: 8 }, (_, index) => `${index % 2 ? "continuation_ledger:entered" : "family_rows:returned"}`).join(">")}`)
    expect(reservationReadHistory).not.toContain("private-stage")
    const continuationLedgerStage = fixtureFailureDiagnostic({ output: [], errors: ["ROOT_CONTINUATION_LEDGER_STAGE candidate_unbound_failed"] })
    expect(continuationLedgerStage).toContain("continuationLedgerStage=candidate_unbound_failed")
    expect(continuationLedgerStage).toContain("continuationLedgerHistory=candidate_unbound_failed")
    const unknownContinuationLedgerStage = fixtureFailureDiagnostic({ output: [], errors: ["ROOT_CONTINUATION_LEDGER_STAGE private-stage"] })
    expect(unknownContinuationLedgerStage).toContain("continuationLedgerStage=unavailable")
    expect(unknownContinuationLedgerStage).not.toContain("private-stage")
    const continuationLedgerHistory = fixtureFailureDiagnostic({ output: [], errors: [
      "ROOT_CONTINUATION_LEDGER_STAGE private-stage",
      ...Array.from({ length: 8 }, (_, index) => `ROOT_CONTINUATION_LEDGER_STAGE ${index % 2 ? "candidate_rows_returned" : "candidate_unbound_streaming"}`),
    ] })
    expect(continuationLedgerHistory).toContain(`continuationLedgerHistory=${Array.from({ length: 8 }, (_, index) => index % 2 ? "candidate_rows_returned" : "candidate_unbound_streaming").join(">")}`)
    expect(continuationLedgerHistory).not.toContain("private-stage")
    const candidateStepUpdate = fixtureFailureDiagnostic({ output: [
      "ROOT_WAIT_CANDIDATE_STEP_UPDATE entered failed lease_lost none",
      "ROOT_WAIT_CANDIDATE_STEP_UPDATE returned failed lease_lost none",
    ], errors: [] })
    expect(candidateStepUpdate).toContain("candidateStepUpdateHistory=entered:failed:lease_lost:none>returned:failed:lease_lost:none")
    const unknownCandidateStepUpdate = fixtureFailureDiagnostic({ output: [
      "ROOT_WAIT_CANDIDATE_STEP_UPDATE failed failed private-code private-id",
    ], errors: [] })
    expect(unknownCandidateStepUpdate).toContain("candidateStepUpdateHistory=unavailable")
    expect(unknownCandidateStepUpdate).not.toContain("private-code")
    expect(unknownCandidateStepUpdate).not.toContain("private-id")
    const cappedCandidateStepUpdates = fixtureFailureDiagnostic({ output: [
      "ROOT_WAIT_CANDIDATE_STEP_UPDATE entered streaming none none",
      ...Array.from({ length: 8 }, (_, index) => `ROOT_WAIT_CANDIDATE_STEP_UPDATE ${index % 2 ? "returned" : "entered"} failed lease_lost none`),
    ], errors: [] })
    expect(cappedCandidateStepUpdates).toContain(`candidateStepUpdateHistory=${Array.from({ length: 8 }, (_, index) => `${index % 2 ? "returned" : "entered"}:failed:lease_lost:none`).join(">")}`)
    expect(cappedCandidateStepUpdates).not.toContain("entered:streaming:none:none")
    const stateLoadPhase = fixtureFailureDiagnostic({ output: ["ROOT_WAIT_STATE_LOAD_PHASE wait_consumption"], errors: [] })
    expect(stateLoadPhase).toContain("stateLoadPhase=wait_consumption")
    const unknownStateLoadPhase = fixtureFailureDiagnostic({ output: ["ROOT_WAIT_STATE_LOAD_PHASE private-phase-id"], errors: [] })
    expect(unknownStateLoadPhase).toContain("stateLoadPhase=unavailable")
    expect(unknownStateLoadPhase).not.toContain("private-phase-id")
    expect(rootBudgetPlanFailureCategory(new Error("root_child_step_reservation_history_invalid"))).toBe("reservation_history")
    expect(rootBudgetPlanFailureCategory(Object.assign(new Error("private message"), { code: "task_graph_continuation_budget_required" })))
      .toBe("continuation_budget")
    expect(rootBudgetPlanFailureCategory(Object.assign(new Error("private message"), { code: "23505" }))).toBe("database_failure")
    expect(rootBudgetPlanFailureCategory(new Error("private raw error"))).toBe("other")
    expect(safeRootPlanFailureCategory(["ROOT_PLAN_SCHEDULE_FAILURE reservation_history", "private output id"])).toBe("reservation_history")
    expect(safeRootPlanFailureCategory(["ROOT_PLAN_SCHEDULE_FAILURE private-id"])).toBe("unavailable")
    const gateSequence = fixtureFailureDiagnostic({ output: [], errors: [
      "ROOT_WAIT_RESUME_GATE_STAGE proof_started", "ROOT_WAIT_RESUME_GATE_STAGE candidate_phase_detected",
      "ROOT_WAIT_RESUME_GATE_STAGE proof_started", "ROOT_WAIT_RESUME_GATE_STAGE proof_accepted",
      ...Array.from({ length: 10 }, (_, index) => `ROOT_WAIT_RESUME_GATE_STAGE ${index % 2 ? "proof_started" : "candidate_phase_detected"}`),
      "ROOT_WAIT_RESUME_GATE_STAGE private-identity",
    ] })
    expect(gateSequence).toContain("resumeGateStages=candidate_phase_detected>proof_started>candidate_phase_detected>proof_started>candidate_phase_detected>proof_started>candidate_phase_detected>proof_started")
    expect(gateSequence).not.toContain("private-identity")
  })

  it("maps unknown process errors and output to bounded placeholders", () => {
    expect(rootBudgetWaitStateLoadQueryPhase('SELECT "id" FROM "agent_steps" WHERE "turnId" = $1')).toBe("steps")
    expect(rootBudgetWaitStateLoadQueryPhase('SELECT root."id" FROM "sub_agent_tasks" AS root JOIN "agent_turns" AS turn ON true'))
      .toBe("root_candidate")
    expect(rootBudgetWaitStateLoadQueryPhase("SELECT private_value FROM private_table")).toBe("unavailable")
    const safeErrors = new Map([
      ["root_budget_wait_candidate_fence_invalid", "candidate_fence"],
      ["root_budget_wait_binding_input_invalid", "binding_input"], ["root_budget_wait_input_fence_invalid", "input_fence"],
      ["root_budget_wait_request_snapshot_invalid", "request_snapshot"],
      ["root_budget_wait_owner_invalid", "owner_invalid"],
      ["root_budget_wait_candidate_root_invalid", "candidate_root"],
      ["root_task_lease_snapshot_invalid", "root_lease_snapshot"],
      ["root_turn_not_owned", "turn_not_owned"], ["root_task_terminal", "root_terminal"], ["root_task_terminal_receipt_conflict", "terminal_receipt"],
      ["root_objective_history_projection_failed", "history_projection"],
      ["turn_goal_missing", "state_objective_invalid"], ["committed_agenda_resume_fence_invalid", "agenda_resume_invalid"],
      ["committed_agenda_commit_unconfirmed", "agenda_commit_unconfirmed"], ["question_recovery_history_collision", "question_recovery_invalid"],
      ["context_snapshot_missing", "context_snapshot_missing"], ["steering_marker_state_invalid", "steering_marker_invalid"],
      ["archived_wait_accounting_invalid", "resume_accounting_invalid"],
      ["final_evidence_recovery_marker_invalid", "resume_accounting_invalid"],
      ["provider_usage_unknown", "resume_accounting_invalid"], ["plan_schema_repair_proof_invalid", "resume_accounting_invalid"],
      ["task_graph_verification_report_invalid", "wait_verification_invalid"],
      ...Array.from(new Set(["task_graph_snapshot_invalid", "task_graph_snapshot_objective_tailor_invalid", "task_graph_snapshot_root_criteria_invalid",
        "task_graph_snapshot_verification_invalid", "task_graph_snapshot_verification_disposition_invalid", "task_graph_snapshot_repair_invalid",
        "task_graph_snapshot_native_delegation_invalid", "task_graph_snapshot_registered_scout_envelope_invalid", "task_graph_snapshot_duplicate",
        "task_graph_snapshot_dependency_invalid", "task_graph_snapshot_verification_dependency_invalid", "task_graph_snapshot_cycle_invalid",
        "task_graph_snapshot_capacity_invalid", "task_graph_task_id_missing", "task_graph_snapshot_template_unsupported",
        "task_graph_snapshot_too_large", "task_graph_wait_identity_invalid", "task_graph_revision_invalid", "task_graph_task_missing",
        "task_graph_json_invalid"]), code => [code, "wait_graph_snapshot_invalid"] as const),
      ["wait_consume_turn_fenced", "wait_turn_fenced"], ["wait_consume_outcome_invalid", "wait_outcome_invalid"],
      ["wait_consume_verification_report_invalid", "wait_verification_invalid"],
      ["wait_consume_repair_receipt_invalid", "wait_repair_receipt_invalid"], ["persistence_conflict", "persistence_conflict"],
      ["tool_result_replay_uncertain", "tool_result_replay"],
    ])
    expect(rootBudgetWaitResumeFailureCategory(new Error("root_budget_wait_candidate_fence_invalid"), safeErrors)).toBe("candidate_fence")
    expect(rootBudgetWaitResumeFailureCategory(new Error("root_budget_wait_candidate_root_invalid"), safeErrors)).toBe("candidate_root")
    expect(rootBudgetWaitResumeFailureCategory(new Error("root_task_lease_snapshot_invalid"), safeErrors)).toBe("root_lease_snapshot")
    expect(rootBudgetWaitResumeFailureCategory(new Error("root_turn_not_owned"), safeErrors)).toBe("turn_not_owned")
    expect(rootBudgetWaitResumeFailureCategory(new Error("root_task_terminal"), safeErrors)).toBe("root_terminal")
    expect(rootBudgetWaitResumeFailureCategory(new Error("turn_goal_missing"), safeErrors)).toBe("state_objective_invalid")
    expect(rootBudgetWaitResumeFailureCategory(new Error("committed_agenda_resume_fence_invalid"), safeErrors)).toBe("agenda_resume_invalid")
    expect(rootBudgetWaitResumeFailureCategory(new Error("committed_agenda_commit_unconfirmed"), safeErrors)).toBe("agenda_commit_unconfirmed")
    expect(rootBudgetWaitResumeFailureCategory(new Error("question_recovery_history_collision"), safeErrors)).toBe("question_recovery_invalid")
    expect(rootBudgetWaitResumeFailureCategory(new Error("archived_wait_accounting_invalid"), safeErrors)).toBe("resume_accounting_invalid")
    expect(rootBudgetWaitResumeFailureCategory(new Error("final_evidence_recovery_marker_invalid"), safeErrors)).toBe("resume_accounting_invalid")
    expect(rootBudgetWaitResumeFailureCategory(new Error("provider_usage_unknown"), safeErrors)).toBe("resume_accounting_invalid")
    expect(rootBudgetWaitResumeFailureCategory(new Error("plan_schema_repair_proof_invalid"), safeErrors)).toBe("resume_accounting_invalid")
    expect(rootBudgetWaitResumeFailureCategory(new Error("task_graph_verification_report_invalid"), safeErrors)).toBe("wait_verification_invalid")
    for (const code of ["task_graph_snapshot_invalid", "task_graph_snapshot_objective_tailor_invalid", "task_graph_snapshot_root_criteria_invalid",
      "task_graph_snapshot_verification_invalid", "task_graph_snapshot_verification_disposition_invalid", "task_graph_snapshot_repair_invalid",
      "task_graph_snapshot_native_delegation_invalid", "task_graph_snapshot_registered_scout_envelope_invalid", "task_graph_snapshot_duplicate",
      "task_graph_snapshot_dependency_invalid", "task_graph_snapshot_verification_dependency_invalid", "task_graph_snapshot_cycle_invalid",
      "task_graph_snapshot_capacity_invalid", "task_graph_task_id_missing", "task_graph_snapshot_template_unsupported",
      "task_graph_snapshot_too_large", "task_graph_wait_identity_invalid", "task_graph_revision_invalid", "task_graph_task_missing",
      "task_graph_json_invalid"]) {
      expect(rootBudgetWaitResumeFailureCategory(new Error(code), safeErrors)).toBe("wait_graph_snapshot_invalid")
    }
    expect(rootBudgetWaitResumeFailureCategory(new Error("wait_consume_verification_report_invalid"), safeErrors)).toBe("wait_verification_invalid")
    expect(rootBudgetWaitResumeFailureCategory(new Error("tool_result_replay_uncertain"), safeErrors)).toBe("tool_result_replay")
    expect(rootBudgetWaitResumeErrorNameCategory(new Error("private message"))).toBe("error")
    expect(rootBudgetWaitResumeErrorNameCategory(new TypeError("private message"))).toBe("type_error")
    expect(rootBudgetWaitResumeErrorNameCategory({ name: "PrivateError" })).toBe("other")
    expect(rootBudgetWaitResumeErrorCodeCategory(Object.assign(new Error("private error"), { code: "ERR_MODULE_NOT_FOUND" })))
      .toBe("module_not_found")
    expect(rootBudgetWaitResumeErrorCodeCategory(Object.assign(new Error("private error"), { code: "MODULE_NOT_FOUND" })))
      .toBe("module_not_found")
    expect(rootBudgetWaitResumeErrorCodeCategory(new Error("private error"))).toBe("no_code")
    expect(rootBudgetWaitResumeFailureCategory(Object.assign(new Error("private database text"), { code: "55P03" }), safeErrors))
      .toBe("database_lock_unavailable")
    expect(rootBudgetWaitResumeFailureCategory(Object.assign(new Error("private database text"), { code: "XY999" }), safeErrors))
      .toBe("database_other")
    expect(rootBudgetWaitResumeFailureCategory(new Error("private exception text"), safeErrors)).toBe("other")
    expect(fixtureFailureDiagnostic({ output: ["raw output with an ID"], errors: ["raw error text"] }))
      .toBe("phase=bootstrap; stages=none; category=other; resumeGateStage=none; resumeProofStage=none; stderrLines=1")
    expect(fixtureFailureDiagnostic({ output: [], errors: ["root_budget_fixture_unclassified_error",
      "ROOT_BUDGET_FIXTURE_ERROR_NAME type_error"] }))
      .toBe("phase=bootstrap; stages=none; category=other; resumeGateStage=none; resumeProofStage=none; errorName=type_error; stderrLines=2")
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
      .toBe("phase=turn_queue_dispatch; stages=worker_ready_one; category=none; resumeGateStage=none; resumeProofStage=none; stderrLines=0")
    expect(fixtureFailureDiagnostic({ output: [], errors: ["ROOT_WAIT_RESUME_GATE_STAGE proof_accepted"] }))
      .toBe("phase=bootstrap; stages=none; category=none; resumeGateStage=proof_accepted; resumeProofStage=none; stderrLines=1; resumeGateStages=proof_accepted")
    expect(safeWorkerOneWaitFailureCategory(new Error("Timed out at ROOT_WAIT_PERSISTED; private cause"))).toBe("timeout")
    expect(safeWorkerOneWaitFailureCategory(new Error("Fixture exited before ROOT_WAIT_PERSISTED; private cause"))).toBe("worker_exit")
    expect(safeWorkerOneWaitFailureCategory(new Error("private error"))).toBe("other")
    expect(safeWorkerOneWaitFailureCategory("private error")).toBe("other")
    expect(safeExactRootStepSummary(0, "private", "private")).toBe("none")
    expect(safeExactRootStepSummary(1, "completed", null)).toBe("completed/none")
    expect(safeExactRootStepSummary(1, "failed", "business_precondition_failed")).toBe("failed/completion_gate")
    expect(safeExactRootStepSummary(1, "failed", "private-error")).toBe("failed/other")
    expect(safeFinalRejectedSummary([])).toBe("0/none/none")
    expect(safeFinalRejectedSummary([{ ordinal: 1, code: "business_precondition_failed", blocker: "child_tasks_pending", count: 1 }]))
      .toBe("1/business_precondition_failed/child_tasks_pending")
    expect(safeFinalRejectedSummary([{ ordinal: "private", code: "private-code", blocker: "private-blocker", count: 1 }]))
      .toBe("1/other/other")
    expect(fixtureFailureDiagnostic({ output: ["COMMAND_ACCEPTANCE_STARTED", "COMMAND_ACCEPTANCE_IMPORTS_READY"],
      errors: ["root_budget_fixture_unclassified_error", "ROOT_BUDGET_FIXTURE_ERROR_NAME error"] }))
      .toBe("phase=command_acceptance; stages=command_acceptance_started>command_acceptance_imports_ready; category=other; resumeGateStage=none; resumeProofStage=none; errorName=error; stderrLines=2")
    const snapshot = projectSafeTerminalSnapshot({ turnStatus: "failed", turnError: "private error text",
      rootStatus: "waiting", rootFailure: null, childStatus: "running",
      childFailure: "task_graph_verification_failed", childVerificationReport: {
        status: "failed", reasonCode: "criterion_not_met",
        criteria: [{ criterionId: "private-criterion", status: "failed", reasonCode: "criterion_not_met" }],
      }, childEnvelopeStatus: null, childStructuredOutputFailureCategory: null, childHasFinalText: null,
      childHasStructuredResult: null, childResultStepCount: null, childResultToolCallCount: null,
      rootTaskId: "private-root-id", childTaskId: "private-child-id",
      steps: [{ taskId: "private-child-id", status: "failed", errorCode: "private-step-error", count: 1 }],
      events: [{ taskId: "private-child-id", type: "model.started", count: 1 },
        { taskId: "private-child-id", type: "private.event", count: 1 }],
    })
    expect(snapshot).toBe("terminal_snapshot=turn:failed/other;root:waiting/none;child:running/verification_failed"
      + ";childEnvelope=missing/none;childBoundary=undetermined;childFields=finalText:unknown,structuredResult:unknown"
      + ";resultCounts=steps:missing,toolCalls:missing;childVerification=failed/criterion_not_met:0p1f0u"
      + ";rootSteps=none;childSteps=failed:1/other;rootEvents=none;childEvents=modelStarted:1")
    expect(snapshot).not.toContain("private")
    const waitSnapshot = projectSafeWorkerOneWaitSnapshot({ turnStatus: "failed", turnError: "private turn error",
      turnLeaseCleared: false, rootStatus: "running", rootFailure: null, childStatus: "queued", childFailure: null,
      waitStatus: "waiting", waitStatusCount: 1, waitRows: 1, waitingRows: 1, suspendedRows: 0,
      waitStepRows: 1, missingWaitStepRows: 0, rootTaskId: "private-root-id", childTaskId: "private-child-id",
      rootSteps: [{ taskId: "private-root-id", status: "failed", errorCode: "private-step-error", count: 1 }],
      rootEvents: [{ taskId: "private-root-id", type: "model.started", count: 1 }],
      rootStepOrdinals: [
        { ordinal: 0, status: "completed", errorCode: null, count: 1 },
        { ordinal: 1, status: "failed", errorCode: "business_precondition_failed", count: 1 },
      ],
      finalRejectedRows: [{ ordinal: 1, code: "business_precondition_failed", blocker: "child_tasks_pending", count: 1 }],
      budget: { stepLimit: 6, usedSteps: 2, childFirstSteps: 2, rootContinuations: 2,
        rootRemaining: 2, rootWaitableTargetRoots: 1 } })
    expect(waitSnapshot).toBe("worker_one_snapshot=turn:failed/other/leaseCleared:no;root:running/none;child:queued/none"
      + ";wait:waiting/1/1/0/1/0;rootStep1=failed/completion_gate"
      + ";rootStepOrdinals=0:completed/none:1,1:failed/completion_gate:1"
      + ";finalRejected=1/business_precondition_failed/child_tasks_pending;finalRejectedOrdinals=1:1/business_precondition_failed/child_tasks_pending"
      + ";rootSteps=failed:1/other;rootEvents=modelStarted:1;budget=6/2/2/2/2/1")
    const workerTwoSnapshot = projectSafeWorkerTwoWaitSnapshot({
      turnStatus: "failed", turnError: "private turn text", turnLeaseCleared: true,
      rootStatus: "waiting", rootFailure: null, rootLeaseCleared: true, rootLeaseMatchesTurn: false,
      childStatus: "completed", childFailure: null, childVerificationReport: {
        status: "passed", reasonCode: "criteria_met", criteria: [{ status: "passed" }],
      }, childEnvelopeStatus: "completed", childStructuredOutputFailureCategory: null,
      childHasFinalText: true, childHasStructuredResult: true, childResultStepCount: 2, childResultToolCallCount: 1,
      waitStatus: "ready", waitStatusCount: 1, waitErrorCode: "private wait code", waitResolved: true,
      waitSuspended: true, waitConsumed: false, waitTargetCount: 1, waitMatchedCount: 1,
      waitStepStatus: "completed", waitStepError: null, candidateRows: 1, candidateStatus: "running", candidateError: null,
      bindingRows: 0, bindingMatchesCandidate: 0, resumedEvents: 1, exactResumedEvents: 1,
      failedEvents: 1, exactFailedEvents: 1, dispatchRows: 1, dispatchPublishedRows: 1,
      dispatchAttempts: 1, dispatchOwnerRows: 1,
      rootSteps: [{ taskId: "root", status: "completed", errorCode: null, count: 2 },
        { taskId: "root", status: "waiting_for_dependency", errorCode: null, count: 1 }],
      childSteps: [{ taskId: "child", status: "completed", errorCode: null, count: 2 }],
      rootEvents: [{ taskId: "root", type: "model.started", count: 2 }],
      childEvents: [{ taskId: "child", type: "model.completed", count: 2 }],
      failedEventFamilies: [{ failureFamily: "completion_gate", count: 1 }, { failureFamily: "private family", count: 1 }],
      rootTaskId: "root", childTaskId: "child",
    })
    expect(workerTwoSnapshot).toBe("terminal_snapshot=turn:failed/other/leaseCleared:yes;root:waiting/none/leaseCleared:yes/leaseMatchesTurn:no"
      + ";child:completed/none;childEnvelope=completed/none;childBoundary=undetermined;childFields=finalText:yes,structuredResult:yes;resultCounts=steps:2,toolCalls:1"
      + ";childVerification=passed/criteria_met:1p0f0u;wait=ready/other/resolved:yes/suspended:yes/consumed:no/targets:1/matched:1"
      + ";waitStep=completed/none;candidate=1/running/none;binding=0/0;resume=1/1;turnFailed=1/1/completion_gate:1,other:1;dispatch=1/1/1/1"
      + ";rootSteps=completed:2/none,waiting_for_dependency:1/none;childSteps=completed:2/none;rootEvents=modelStarted:2;childEvents=modelCompleted:2")
    expect(workerTwoSnapshot).not.toContain("private")
    expect(projectSafeTurnJobSnapshot({ outboxAttempts: 3, generation: 2, state: "completed", attemptsMade: 4,
      maxAttempts: 5, processed: true, finished: true, jobIdMatches: true, payloadMatches: true,
      failure: "turn_execution_error", turnStatus: "failed", leaseVersion: 2 }))
      .toBe("bull=outbox:3/generation:2/completed/attempts:4of5/processed:yes/finished:yes/jobId:yes/payload:yes/failure:execution/turn:failed/leaseVersion:2")
    const dlqSnapshot = projectSafeTurnDlqSummary([{ reasonCategory: "max_retries", errorCategory: "execution", count: 1 },
      { reasonCategory: "private reason", errorCategory: "private error", count: 1 }])
    expect(dlqSnapshot).toBe("dlq=max_retries/execution:1,other/other:1")
    expect(dlqSnapshot).not.toContain("private")
    const expectedPayload = { turnId: "private-turn", sessionId: "private-session", ownerId: "private-owner" }
    expect(exactTurnJobPayloadMatches(expectedPayload, expectedPayload)).toBe(true)
    expect(exactTurnJobPayloadMatches({ ...expectedPayload, unexpected: "private" }, expectedPayload)).toBe(false)
    expect(exactTurnJobPayloadMatches({ ...expectedPayload, turnId: "foreign-turn" }, expectedPayload)).toBe(false)
    expect(exactTurnJobPayloadMatches([expectedPayload], expectedPayload)).toBe(false)
    expect(projectSafeTurnJobSnapshot({ outboxAttempts: "raw", generation: -1, state: "private", attemptsMade: Number.NaN,
      maxAttempts: "secret", processed: "raw", finished: false, jobIdMatches: true, payloadMatches: false,
      failure: "private reason", turnStatus: "private", leaseVersion: -1 })).not.toContain("private")
    expect(waitSnapshot).not.toContain("private")
    const admissionSnapshot = safeRootBudgetAdmissionProjection({ rootTaskRows: 1, childTaskRows: 0,
      rootSteps: [{ status: "streaming", count: 1 }, { status: "completed", count: 1 }, { status: "private", count: 4 }],
      budget: { stepLimit: 4, usedSteps: 3, childFirstSteps: 1, rootContinuations: 1,
        rootContinuationPhase: "wait_and_wake", rootRemaining: 0 } })
    expect(admissionSnapshot).toBe("worker_one_admission=rootRows=one;childRows=none;rootSteps=streaming:1,completed:1,other:4;budget=4/3/1/1/wait_and_wake/0")
    expect(admissionSnapshot).not.toContain("private")
    expect(safeRootBudgetAdmissionProjection({ rootTaskRows: "private", childTaskRows: -1,
      rootSteps: [{ status: "private", count: Number.NaN }], budget: null }))
      .toBe("worker_one_admission=rootRows=unavailable;childRows=unavailable;rootSteps=other:many;budget=unavailable")
    expect(projectSafeWorkerOneWaitSnapshot({ turnStatus: "private", turnError: "private", turnLeaseCleared: "private",
      rootStatus: "private", rootFailure: "private", childStatus: "private", childFailure: "private", waitStatus: "private",
      waitStatusCount: 3, waitRows: -1, waitingRows: 1.1, suspendedRows: Number.NaN, waitStepRows: "raw",
      missingWaitStepRows: 0, rootTaskId: "private", childTaskId: "private", rootSteps: [], rootEvents: [],
      rootStepOrdinals: [{ ordinal: "private", status: "private", errorCode: "private", count: -1 }],
      finalRejectedRows: [{ ordinal: "private", code: "private", blocker: "private", count: -1 }], budget: null }))
      .toBe("worker_one_snapshot=turn:other/other/leaseCleared:unknown;root:other/other;child:other/other"
        + ";wait:mixed/many/many/many/many/0;rootStep1=none;rootStepOrdinals=other:other/other:many"
        + ";finalRejected=many/other/other;finalRejectedOrdinals=other:many/other/other;rootSteps=none;rootEvents=none;budget=unavailable")
  })

  it("distinguishes child failure without structured output from TaskGraph rejection of a completed result", () => {
    expect(safeChildResultBoundary({ childStatus: "failed", resultStatus: "failed",
      structuredResultPresent: false, verificationReport: null })).toBe("failed_without_structured_result")
    expect(safeChildResultBoundary({ childStatus: "failed", resultStatus: "completed",
      structuredResultPresent: false, verificationReport: { status: "unverified" } }))
      .toBe("completed_result_not_verified")
    expect(safeChildResultBoundary({ childStatus: "failed", resultStatus: "private",
      structuredResultPresent: "private", verificationReport: "private" })).toBe("undetermined")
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

function withRootChildStepBudgetEnabled(test: () => Promise<void>): () => Promise<void> {
  return async () => {
    const previous = process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV]
    process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV] = "true"
    try { await test() }
    finally {
      if (previous === undefined) delete process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV]
      else process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV] = previous
    }
  }
}

function startFixtureProcess(mode: "accept-message" | "worker-one" | "worker-one-negative" | "worker-two" | "worker-three", ids: FixtureIds,
  extraEnv: Readonly<Record<string, string>> = {}): WorkerChild {
  const child = spawn(process.execPath, ["--import", "tsx", fixturePath, mode, JSON.stringify(ids)], {
    cwd: workerCwd,
    env: { ...process.env, CI: "true", DATABASE_URL: databaseUrl!, REDIS_URL: redisUrl!,
      AGENT_RUNTIME_PG_TEST_URL: databaseUrl!, AGENT_TURN_REDIS_TEST_URL: redisUrl!,
      [ROOT_CHILD_STEP_BUDGET_ENABLED_ENV]: "true",
      [ROOT_BUDGET_WAIT_RESUME_TEST_DIAGNOSTICS_ENV]: "1",
      ...extraEnv,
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

async function waitForErrorLine(child: WorkerChild, expected: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (child.errors.includes(expected)) return
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Fixture exited before diagnostic stage; ${fixtureFailureDiagnostic(child)}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`Timed out waiting for fixed diagnostic stage; ${fixtureFailureDiagnostic(child)}`)
}

async function waitForTurnFailure(ids: FixtureIds, timeoutMs: number): Promise<void> {
  if (!ids.turnId) throw new Error("root_budget_expected_failure_turn_missing")
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = await pool!.query<{ status: string }>(`SELECT "status" FROM "agent_turns"
      WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3`, [ids.turnId, ids.sessionId, ids.userId])
    const status = result.rows[0]?.status
    if (status === "failed") return
    if (["completed", "interrupted", "cancelled", "closed"].includes(String(status))) {
      throw new Error("root_budget_expected_turn_failure_not_observed")
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error("root_budget_expected_turn_failure_timeout")
}

async function waitForQueueJob(queue: Queue<Record<string, unknown>>, jobId: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await queue.getJob(jobId)) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error("Timed out waiting for the durable child dispatch job")
}

async function waitForTurnLockWait(applicationName: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = await pool!.query<{ waiting: boolean }>(`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
      WHERE application_name = $1 AND state = 'active' AND wait_event_type = 'Lock') AS "waiting"`, [applicationName])
    if (result.rows[0]?.waiting) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error("Timed out waiting for the scoped Root ensure query to block on the held Turn lock")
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
    const state = await pool!.query<{ waitId: string; waitStepId: string; waitStatus: string; suspendedAt: Date | null; executionMode: string | null;
      targetTaskIds: unknown; turnStatus: string; leaseOwnerId: string | null; rootTaskId: string;
      stepStatus: string; childTaskId: string | null; childStatus: string | null }>(`SELECT wait."id" AS "waitId", wait."stepId" AS "waitStepId",
        wait."status" AS "waitStatus", wait."suspendedAt", wait."targetTaskIds", turn."status" AS "turnStatus", turn."executionMode",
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
      && row.turnStatus === "waiting_for_dependency" && row.leaseOwnerId === null && row.executionMode === null
      && row.stepStatus === "waiting_for_dependency" && row.childTaskId && row.childStatus === "queued") {
      const targetIds = Array.isArray(row.targetTaskIds) ? row.targetTaskIds : []
      if (targetIds.length === 1 && targetIds[0] === row.childTaskId) {
        return { waitId: row.waitId, waitStepId: row.waitStepId, rootTaskId: row.rootTaskId, childTaskId: row.childTaskId, executionMode: null }
      }
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error("Timed out waiting for the durable Root Wait, parked Step, and queued child")
}

async function assertAcceptedScoutPlanReceipt(pool: Pool, ids: FixtureIds, rootTaskId: string, workerOutput: readonly string[] = []): Promise<string> {
  const itemId = taskGraphItemId(rootTaskId)
  const proposalKey = taskGraphProposalKey(rootTaskId, 0)
  if (!proposalKey) throw new Error("Root budget fixture plan idempotency key unavailable")
  const events = await pool.query<{ id: string; sequence: string; type: string; actor: string; itemId: string;
    taskId: string; causationId: string | null; idempotencyKey: string | null; payload: unknown; eventOutboxCount: string }>(
    `SELECT event."id", event."sequence"::text AS "sequence", event."type", event."actor", event."itemId",
        event."taskId", event."causationId", event."idempotencyKey", event."payload",
        (SELECT COUNT(*)::text FROM "agent_outbox" AS outbox WHERE outbox."topic" = 'agent.session.event'
          AND outbox."aggregateId" = event."sessionId" AND outbox."idempotencyKey" = 'agent-event:' || event."id") AS "eventOutboxCount"
      FROM "agent_events" AS event
      JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $3
      JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId"
        AND turn."userId" = $3 AND turn."rootTaskId" = $4
      JOIN "agent_items" AS item ON item."id" = event."itemId" AND item."sessionId" = event."sessionId"
        AND item."turnId" = event."turnId" AND item."taskId" = $4 AND item."type" = $7 AND item."revision" = 1
        AND item."stepId" = event."causationId" AND item."content" = event."payload"->'item'->'content'
      JOIN "agent_steps" AS step ON step."id" = event."causationId" AND step."sessionId" = event."sessionId"
        AND step."turnId" = event."turnId" AND step."taskId" = $4 AND step."attempt" = 1
      WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."itemId" = $5 AND event."taskId" = $4
        AND event."idempotencyKey" = $6 AND event."type" = 'item.started' AND event."actor" = 'orchestrator'
        AND event."payload"->>'kind' = 'proposal' AND event."payload"->'receipt'->>'status' = 'accepted'
        AND event."payload"->'receipt'->>'revision' = '1'`,
    [ids.sessionId, ids.turnId, ids.userId, rootTaskId, itemId, proposalKey, TASK_GRAPH_ITEM_TYPE])
  if (events.rows.length !== 1) {
    const commandFailure = safeRootPlanFailureCategory(workerOutput)
    const category = commandFailure === "none" ? "" : `;command_failure_category=${commandFailure}`
    throw new Error(`root_budget_plan_receipt_unavailable${category}; ${await readPlanReceiptDiagnostic(pool, ids, rootTaskId, itemId, proposalKey)}`)
  }
  const event = events.rows[0]!
  expect(event.eventOutboxCount).toBe("1")
  expect(event.type).toBe("item.started")
  expect(event.actor).toBe("orchestrator")
  expect(event.itemId).toBe(itemId)
  expect(event.taskId).toBe(rootTaskId)
  expect(event.idempotencyKey).toBe(proposalKey)
  expect(event.causationId).toBeTruthy()

  const toolReceipts = await pool.query<{ callId: string; callContent: unknown; resultContent: unknown }>(
    `SELECT call."id" AS "callId", call."content" AS "callContent", result."content" AS "resultContent"
      FROM "agent_items" AS call
      JOIN "agent_items" AS result ON result."sessionId" = call."sessionId" AND result."turnId" = call."turnId"
        AND result."taskId" = call."taskId" AND result."stepId" = call."stepId" AND result."type" = 'tool_result'
        AND result."status" = 'completed' AND result."content"->>'toolCallId' = call."content"->>'toolCallId'
      WHERE call."sessionId" = $1 AND call."turnId" = $2 AND call."taskId" = $3 AND call."stepId" = $4
        AND call."type" = 'tool_call' AND call."status" = 'completed'
        AND call."content"->>'toolName' = 'agent.plan' AND call."content"->>'toolVersion' = '1'
        AND call."content"->>'status' = 'completed' AND call."content"->'errorCode' = 'null'::jsonb
        AND result."content"->'errorCode' = 'null'::jsonb
        AND result."content"->'output'->>'status' = 'accepted' AND result."content"->'output'->>'revision' = '1'`,
    [ids.sessionId, ids.turnId, rootTaskId, event.causationId])
  expect(toolReceipts.rows).toHaveLength(1)
  const callContent = jsonRecord(toolReceipts.rows[0]?.callContent)
  const resultContent = jsonRecord(toolReceipts.rows[0]?.resultContent)
  const toolOutput = jsonRecord(resultContent?.output)
  expect(callContent?.toolCallId).toBeTruthy()
  expect(toolOutput).toMatchObject({ status: "accepted", revision: 1 })
  const toolNodes = Array.isArray(toolOutput?.nodes) ? toolOutput.nodes : []
  expect(toolNodes).toHaveLength(1)
  const toolNode = jsonRecord(toolNodes[0])
  expect(toolNode).toMatchObject({ key: "restart-child", status: "queued" })
  expect(typeof toolNode?.taskId).toBe("string")
  expect(toolOutput?.readyTaskIds).toEqual([toolNode?.taskId])

  const payload = jsonRecord(event.payload)
  const item = jsonRecord(payload?.item)
  const receipt = jsonRecord(payload?.receipt)
  expect(payload).toMatchObject({ kind: "proposal", revision: 1 })
  expect(payload?.fingerprint).toMatch(/^[0-9a-f]{64}$/)
  expect(item).toMatchObject({ id: itemId, sessionId: ids.sessionId, turnId: ids.turnId, taskId: rootTaskId,
    type: TASK_GRAPH_ITEM_TYPE, revision: 1, stepId: event.causationId })
  expect(receipt).toMatchObject({ status: "accepted", revision: 1 })

  const graph = parseTaskGraphSnapshot(item?.content)
  expect(graph.nodes).toHaveLength(1)
  const node = graph.nodes[0]!
  const interactiveScoutTemplate = templatesForInteractiveScoutDelegation(TASK_GRAPH_TEMPLATES, TASK_GRAPH_TEMPLATES)?.scout
  if (!interactiveScoutTemplate?.expectedOutputSchema) throw new Error("Root budget fixture interactive Scout template was unavailable")
  expect(node.taskId).toBe(toolNode?.taskId)
  expect(node).toMatchObject({ key: "restart-child", templateId: "scout", goal: "Produce a deterministic child result",
    verificationDisposition: "typed" })
  if (typeof node.taskId !== "string") throw new Error("root_budget_plan_child_identity_invalid")
  expect(node.verification?.schemaVersion).toBe(TASK_GRAPH_VERIFICATION_SCHEMA_VERSION)
  expect(validateTaskGraphVerificationContract(node.verification, "scout").ok).toBe(true)
  expect(taskGraphChildStepReservationPolicy(node.templateId, interactiveScoutTemplate, node)).toBe(CHILD_STEP_RESERVATION_POLICY)
  expect(node.registeredScoutEnvelope).toMatchObject({ role: interactiveScoutTemplate.role,
    taskType: interactiveScoutTemplate.taskType, expectedOutputSchema: interactiveScoutTemplate.expectedOutputSchema,
    allowedActions: [...interactiveScoutTemplate.allowedActions] })
  expect(receipt?.nodes).toMatchObject([{ key: node.key, taskId: node.taskId, status: "queued" }])
  expect(receipt?.readyTaskIds).toEqual([node.taskId])

  const persisted = await pool.query<{ status: string; attemptCount: number; role: string; taskType: string; allowedActions: unknown;
    parentTaskId: string; rootTaskId: string; attempt: number; policyVersion: number; policy: string; reservedSteps: number;
    state: string; receiptEventId: string; receiptSequence: string; graphItemId: string; graphRevision: number;
    nodeKey: string; planStepId: string; planFingerprint: string; dispatchOutboxCount: string }>(
    `SELECT task."status", task."attemptCount", task."role", task."taskType", task."allowedActions",
        task."parentTaskId", task."rootTaskId", reservation."attempt", reservation."policyVersion", reservation."policy",
        reservation."reservedSteps", reservation."state", reservation."receiptEventId", reservation."receiptSequence"::text AS "receiptSequence",
        reservation."graphItemId", reservation."graphRevision", reservation."nodeKey", reservation."planStepId", reservation."planFingerprint",
        (SELECT COUNT(*)::text FROM "agent_outbox" AS outbox WHERE outbox."topic" = 'agent.subagent.dispatch'
          AND outbox."aggregateId" = task."sessionId" AND outbox."idempotencyKey" = 'subagent-dispatch:' || task."id"
          AND outbox."payload"->>'taskId' = task."id" AND outbox."payload"->>'rootTaskId' = task."rootTaskId") AS "dispatchOutboxCount"
      FROM "sub_agent_tasks" AS task
      JOIN "agent_sessions" AS session ON session."id" = task."sessionId" AND session."userId" = $2
      JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId"
        AND turn."userId" = $2 AND turn."rootTaskId" = $5
      JOIN "agent_child_step_reservations" AS reservation ON reservation."taskId" = task."id"
        AND reservation."userId" = session."userId" AND reservation."sessionId" = task."sessionId"
        AND reservation."turnId" = task."turnId" AND reservation."rootTaskId" = task."rootTaskId"
      WHERE task."id" = $1 AND task."sessionId" = $3 AND task."turnId" = $4
        AND task."parentTaskId" = $5 AND task."rootTaskId" = $5 AND reservation."userId" = $2 AND reservation."attempt" = 1`,
    [node.taskId, ids.userId, ids.sessionId, ids.turnId, rootTaskId])
  expect(persisted.rows).toHaveLength(1)
  expect(persisted.rows[0]).toMatchObject({ status: "queued", attemptCount: 0, role: "scout", taskType: "job_discovery",
    allowedActions: [...interactiveScoutTemplate.allowedActions], parentTaskId: rootTaskId, rootTaskId, attempt: 1, policyVersion: 1,
    policy: CHILD_STEP_RESERVATION_POLICY, reservedSteps: 2, state: "reserved", receiptEventId: event.id,
    receiptSequence: event.sequence, graphItemId: itemId, graphRevision: 1, nodeKey: node.key, planStepId: event.causationId,
    planFingerprint: payload?.fingerprint, dispatchOutboxCount: "1" })
  return node.taskId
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

  it("round-trips model profile snapshots through PostgreSQL JSONB with key-order-independent equality", async () => {
    const snapshot = toRepositoryJson({ provider: "fixture", model: "fixture-model", costClass: "low",
      nested: { z: "last", alpha: "first" }, values: ["first", "second"] })
    const result = await pool!.query<{ snapshot: unknown }>(`SELECT $1::jsonb AS "snapshot"`, [JSON.stringify(snapshot)])
    expect(result.rows).toHaveLength(1)
    expect(result.rows[0]?.snapshot).toEqual(snapshot)
    expect(JSON.stringify(result.rows[0]?.snapshot)).not.toBe(JSON.stringify(snapshot))
    expect(sameRootBudgetWaitJsonSnapshot(result.rows[0]?.snapshot, snapshot)).toBe(true)
  }, 10_000)

  it.each([
    { label: "before expiry", expiryMs: 10_000, crossesExpiry: false },
    { label: "after expiry", expiryMs: 8_000, crossesExpiry: true },
  ])("rechecks the locked Turn lease after a two-connection lock wait $label", async boundary => {
    const suffix = randomUUID(), userId = `root-lease-lock-user-${suffix}`, sessionId = `root-lease-lock-session-${suffix}`
    const turnId = `root-lease-lock-turn-${suffix}`, rootTaskId = `root-lease-lock-root-${suffix}`
    const ownerId = `root-lease-lock-owner-${suffix}`, applicationName = `root-lease-lock-${suffix}`
    const goal = "Check a lease after a blocked row lock", claimNow = new Date(), expiry = new Date(Date.now() + boundary.expiryMs)
    const priorRootExpiry = new Date(claimNow.getTime() - 1_000)
    const lockClient = await pool!.connect()
    const contender = new Pool({ connectionString: databaseUrl!, max: 1, application_name: applicationName })
    let lockOpen = false, pending: Promise<unknown> | undefined
    try {
      await pool!.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`,
        [userId, `${userId}@example.invalid`])
      await pool!.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
        VALUES ($1, $2, $3, 'running', 'test', CURRENT_TIMESTAMP)`, [sessionId, userId, goal])
      await pool!.query(`INSERT INTO "agent_turns" ("id", "sessionId", "userId", "status", "source", "input", "rootTaskId",
          "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot", "executionMode", "leaseOwnerId", "leaseVersion", "leaseStartedAt", "leaseExpiresAt", "updatedAt")
        VALUES ($1, $2, $3, 'in_progress', 'user', jsonb_build_object('goal', $8::text), $4,
          '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 'canonical_task_graph', $5, 1, $6, $7, CURRENT_TIMESTAMP)`,
      [turnId, sessionId, userId, rootTaskId, ownerId, claimNow, expiry, goal])
      await pool!.query(`INSERT INTO "sub_agent_tasks" ("id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth",
          "role", "taskType", "status", "goal", "constraints", "successCriteria", "allowedActions", "context", "expectedOutputSchema",
          "attemptCount", "maxAttempts", "leaseOwner", "leaseExpiresAt", "startedAt", "updatedAt")
        VALUES ($1, $2, $3, $1, NULL, $4, 0, 'orchestrator', 'root', 'running', $5, '[]'::jsonb, '[]'::jsonb,
          '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, 1, 'previous-owner', $6, $7, CURRENT_TIMESTAMP)`,
      [rootTaskId, sessionId, turnId, `/${rootTaskId}`, goal, priorRootExpiry, claimNow])

      await lockClient.query("BEGIN")
      lockOpen = true
      const held = await lockClient.query(`SELECT "id" FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 FOR UPDATE`, [turnId, sessionId])
      expect(held.rowCount).toBe(1)
      pending = createPgRootTaskStore(contender).ensure({
        lease: { turnId, sessionId, userId, ownerId, leaseVersion: 1, leaseStartedAt: claimNow, leaseExpiresAt: expiry }, goal, now: claimNow,
      })
      await waitForTurnLockWait(applicationName, 5_000)
      if (boundary.crossesExpiry) await new Promise(resolve => setTimeout(resolve, Math.max(0, expiry.getTime() + 100 - Date.now())))
      else await new Promise(resolve => setTimeout(resolve, 100))
      await lockClient.query("COMMIT")
      lockOpen = false
      if (boundary.crossesExpiry) await expect(pending).rejects.toThrow("root_turn_not_owned")
      else await expect(pending).resolves.toBeDefined()
      const saved = await pool!.query<{ status: string; leaseOwner: string | null; leaseExpiresAt: Date | null }>(`SELECT root."status", root."leaseOwner", root."leaseExpiresAt"
        FROM "sub_agent_tasks" AS root WHERE root."id" = $1 AND root."sessionId" = $2 AND root."turnId" = $3`,
      [rootTaskId, sessionId, turnId])
      expect(saved.rows).toHaveLength(1)
      if (boundary.crossesExpiry) expect(saved.rows[0]).toMatchObject({ status: "running", leaseOwner: "previous-owner", leaseExpiresAt: priorRootExpiry })
      else expect(saved.rows[0]).toMatchObject({ status: "running", leaseOwner: ownerId, leaseExpiresAt: expiry })
    } finally {
      if (lockOpen) await lockClient.query("ROLLBACK").catch(() => undefined)
      await pending?.catch(() => undefined)
      lockClient.release()
      await contender.end()
      await pool!.query(`DELETE FROM "agent_outbox" WHERE "aggregateId" = $1`, [sessionId]).catch(() => undefined)
      await pool!.query(`DELETE FROM "User" WHERE "id" = $1`, [userId]).catch(() => undefined)
    }
  }, 15_000)

  it("preserves the Root wake slot when a four-Step budget cannot finish a two-Step child", withRootChildStepBudgetEnabled(async () => {
    const suffix = randomUUID()
    const ids: FixtureIds = { suffix, userId: `root-budget-restart-user-${suffix}`, sessionId: `root-budget-restart-session-${suffix}`,
      jobId: randomUUID() }
    fixtureIds = ids
    let testFailure: unknown
    let hasTestFailure = false
    let workerOneFailureSource: WorkerChild | undefined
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
      const workerOne = startFixtureProcess("worker-one-negative", ids)
      workerOneFailureSource = workerOne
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
      const ledger = await readRootStepReservations(pool!, { kind: "turn", userId: ids.userId, sessionId: ids.sessionId,
        turnId: ids.turnId!, taskId: wait.rootTaskId, rootTaskId: wait.rootTaskId })
      expect({ stepLimit: ledger.stepLimit, usedSteps: ledger.usedSteps, childFirstSteps: ledger.childFirstSteps,
        rootContinuations: ledger.rootContinuations, rootContinuationPhase: ledger.rootContinuationPhase,
        rootRemaining: ledger.rootRemaining }).toEqual({ stepLimit: 4, usedSteps: 2, childFirstSteps: 1,
        rootContinuations: 1, rootContinuationPhase: "wait_pending", rootRemaining: 1 })
      const physicalSteps = await pool!.query<{ taskId: string; count: number }>(`SELECT "taskId", COUNT(*)::int AS "count"
        FROM "agent_steps" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" IN ($3, $4) GROUP BY "taskId"`,
      [ids.sessionId, ids.turnId, wait.rootTaskId, wait.childTaskId])
      expect({ root: physicalSteps.rows.find(row => row.taskId === wait.rootTaskId)?.count ?? 0,
        child: physicalSteps.rows.find(row => row.taskId === wait.childTaskId)?.count ?? 0 }).toEqual({ root: 2, child: 0 })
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
      await waitForTurnFailure(ids, workerTwoTerminalTimeoutMs)
      await waitForExit(workerTwo, "Worker two expected fail-closed budget boundary", 20_000)
      expect(workerTwo.exitCode).toBe(1)
      expect(workerTwo.output.filter(line => line.startsWith("CHILD_MODEL_REQUEST "))).toEqual(["CHILD_MODEL_REQUEST 1"])
      expect(workerTwo.output.filter(line => line.startsWith("ROOT_EVALUATION_MODEL_REQUEST "))).toEqual([])
      expect(workerTwo.output).not.toContain("ROOT_WAIT_CONTEXT_VERIFIED")
      const bounded = await safeWorkerTwoTerminalSnapshot(ids)
      expect(bounded).toContain("turn:failed/")
      expect(bounded).toContain("child:failed/verification_unverified")
      expect(bounded).toContain("childBoundary=failed_without_structured_result")
      expect(bounded).toContain("childFields=finalText:no,structuredResult:no")
      expect(bounded).toContain("rootWait=ready;waitConsumed=no;waitTargetsChild=yes")
      expect(bounded).toContain("bindingPresent=no;bindingMatchesCandidate=no;candidate=no/missing")
      expect(bounded).toContain("rootSteps=completed:1/none,waiting_for_dependency:1/none")
      expect(bounded).toContain("childSteps=completed:1/none;childPhysicalSteps=1")
      expect(bounded).toContain("childEvents=modelCompleted:1,modelStarted:1,modelUsage:1,stepCompleted:1,stepStarted:1")
      const failedLedger = await readRootStepReservations(pool!, { kind: "turn", userId: ids.userId, sessionId: ids.sessionId,
        turnId: ids.turnId!, taskId: wait.rootTaskId, rootTaskId: wait.rootTaskId })
      expect({ stepLimit: failedLedger.stepLimit, usedSteps: failedLedger.usedSteps, childFirstSteps: failedLedger.childFirstSteps,
        rootContinuations: failedLedger.rootContinuations, rootContinuationPhase: failedLedger.rootContinuationPhase,
        rootRemaining: failedLedger.rootRemaining }).toEqual({ stepLimit: 4, usedSteps: 3, childFirstSteps: 0,
        rootContinuations: 1, rootContinuationPhase: "wake_pending", rootRemaining: 1 })
    } catch (error) {
      if (workerOneFailureSource
        && ["pre_wait_budget_check", "post_plan_wait"].includes(safeFixturePhase(safeFixtureProgress(workerOneFailureSource.output)))
        && !workerOneFailureSource.output.includes("ROOT_WAIT_PERSISTED")) {
        const admissionSnapshot = await safeWorkerOneBudgetAdmissionSnapshot(ids)
        const waitSnapshot = safeFixturePhase(safeFixtureProgress(workerOneFailureSource.output)) === "pre_wait_budget_check"
          ? await safeWorkerOneWaitSnapshot(ids) : "wait_snapshot=not_yet_persisted"
        testFailure = new Error(`${fixtureFailureDiagnostic(workerOneFailureSource)}; waitFailure=${safeWorkerOneWaitFailureCategory(error)}; ${admissionSnapshot}; ${waitSnapshot}`)
      } else if (workerTwoFailureSource
        && workerTwoFailureSource.output.some(line => line.startsWith("CHILD_MODEL_REQUEST "))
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
  }), processRestartIntegrationTimeoutMs)

  it("restarts at a durable Root Wait, runs the real child lifecycle, binds one candidate, and dispatches once", withRootChildStepBudgetEnabled(async () => {
    const suffix = randomUUID()
    fixtureIds = { suffix, userId: `root-budget-restart-user-${suffix}`, sessionId: `root-budget-restart-session-${suffix}`,
      jobId: randomUUID() }
    const ids = fixtureIds
    let testFailure: unknown
    let hasTestFailure = false
    let workerOneWaitRequested = false
    let workerOneFailureSource: WorkerChild | undefined
    let workerTwoFailureSource: WorkerChild | undefined
    try {
      await pool!.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`,
        [ids.userId, `${ids.userId}@example.invalid`])
      await pool!.query(`INSERT INTO "Job" ("id", "userId", "company", "role", "location", "status", "url", "source", "updatedAt")
        VALUES ($1, $2, 'RootBudgetFixture', 'Software Engineer', 'Dublin', 'saved', $3, 'manual', CURRENT_TIMESTAMP)`,
      [ids.jobId, ids.userId, `https://example.invalid/jobs/${ids.suffix}`])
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
      [ids.turnId, ids.sessionId, ids.userId, JSON.stringify({ limits: { maxSteps: 6 } })])
      expect(boundedTurn.rowCount).toBe(1)

      const turns = await pool!.query<{ id: string; rootTaskId: string | null }>(`SELECT "id", "rootTaskId" FROM "agent_turns"
        WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3`, [ids.turnId, ids.sessionId, ids.userId])
      expect(turns.rows).toHaveLength(1)

      assertDisposableSubagentQueueScope()
      await pauseExclusiveTestQueue(subagentQueue!, queuePauseOwnership)
      expect(await subagentQueue!.isPaused()).toBe(true)
      const workerOne = startFixtureProcess("worker-one", ids)
      workerOneFailureSource = workerOne
      await waitForLine(workerOne, "WORKER_READY one", 20_000)
      await waitForLine(workerOne, "ROOT_PRE_WAIT_MODEL_BARRIER", workerOneWaitTimeoutMs)
      const root = await pool!.query<{ rootTaskId: string | null }>(`SELECT "rootTaskId" FROM "agent_turns"
        WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3`, [ids.turnId, ids.sessionId, ids.userId])
      expect(root.rows).toHaveLength(1)
      expect(root.rows[0]?.rootTaskId).toBeTruthy()
      const rootTaskId = root.rows[0]!.rootTaskId!
      ids.rootTaskId = rootTaskId
      ids.childTaskId = await assertAcceptedScoutPlanReceipt(pool!, ids, rootTaskId, workerOne.output)
      const preWaitClient = await pool!.connect()
      let preWaitBudget: Awaited<ReturnType<typeof readRootStepReservations>> | undefined
      try {
        await preWaitClient.query("BEGIN ISOLATION LEVEL READ COMMITTED")
        preWaitBudget = await readRootStepReservations(preWaitClient, { kind: "turn", userId: ids.userId, sessionId: ids.sessionId,
          turnId: ids.turnId!, taskId: root.rows[0]!.rootTaskId!, rootTaskId: root.rows[0]!.rootTaskId! })
        await preWaitClient.query("COMMIT")
      } catch (error) {
        await preWaitClient.query("ROLLBACK")
        throw error
      } finally { preWaitClient.release() }
      expect(preWaitBudget).toMatchObject({ stepLimit: 6, usedSteps: 2, childFirstSteps: 2, rootContinuations: 2 })
      workerOne.stdin?.write("continue-root\n")
      workerOneWaitRequested = true
      await waitForLine(workerOne, "ROOT_WAIT_PERSISTED", workerOneWaitTimeoutMs)
      const wait = await waitForPersistedWait(ids, 10_000)
      expect(wait.executionMode).toBeNull()
      ids.waitId = wait.waitId
      ids.rootTaskId = wait.rootTaskId
      ids.childTaskId = wait.childTaskId
      const candidateId = rootBudgetWaitCandidateStepId(wait.waitId)
      if (!candidateId) throw new Error("Root Wait did not produce its deterministic candidate ID")

      const plannedChildren = await pool!.query<{ id: string; role: string; taskType: string; status: string; attemptCount: number }>(`SELECT "id", "role", "taskType", "status", "attemptCount"
        FROM "sub_agent_tasks" WHERE "sessionId" = $1 AND "turnId" = $2 AND "rootTaskId" = $3 AND "parentTaskId" = $3`,
      [ids.sessionId, ids.turnId, wait.rootTaskId])
      expect(plannedChildren.rows).toEqual([{ id: wait.childTaskId, role: "scout", taskType: "job_discovery", status: "queued", attemptCount: 0 }])
      const reservationClient = await pool!.connect()
      let budget: Awaited<ReturnType<typeof readRootStepReservations>> | undefined
      try {
        await reservationClient.query("BEGIN ISOLATION LEVEL READ COMMITTED")
        budget = await readRootStepReservations(reservationClient, { kind: "turn", userId: ids.userId, sessionId: ids.sessionId,
          turnId: ids.turnId!, taskId: wait.rootTaskId, rootTaskId: wait.rootTaskId })
        await reservationClient.query("COMMIT")
      } catch (error) {
        await reservationClient.query("ROLLBACK")
        throw error
      } finally { reservationClient.release() }
      expect(budget).toMatchObject({ stepLimit: 6, usedSteps: 3, childFirstSteps: 2, rootContinuations: 1 })
      await waitForQueueJob(subagentQueue!, subagentJobId!(wait.childTaskId), 15_000)
      const planDispatch = await subagentQueue!.getJob(subagentJobId!(wait.childTaskId))
      expect(planDispatch).toBeDefined()
      expect(await planDispatch!.getState()).toMatch(/^(waiting|paused)$/)
      const candidateBeforeRestart = await pool!.query(`SELECT 1 FROM "agent_steps" WHERE "id" = $1`, [candidateId])
      expect(candidateBeforeRestart.rowCount).toBe(0)
      expect(await pool!.query(`SELECT 1 FROM "agent_root_budget_wait_bindings" WHERE "waitId" = $1`, [wait.waitId])).toMatchObject({ rowCount: 0 })
      expect(workerOne.output.filter(line => line.startsWith("ROOT_PLAN_MODEL_REQUEST "))).toEqual([
        "ROOT_PLAN_MODEL_REQUEST 1",
        "ROOT_PLAN_MODEL_REQUEST 2",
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
      const workerTwo = startFixtureProcess("worker-two", ids, { ROOT_WAIT_CANDIDATE_RESTART_BARRIER: "1" })
      workerTwoFailureSource = workerTwo
      await waitForLine(workerTwo, "WORKER_READY two", 25_000)
      expect(workerTwo.output).toContain("ROOT_WAIT_RESUME_DIAGNOSTICS_ACTIVE two")
      await waitForLine(workerTwo, "CHILD_MODEL_REQUEST 2", workerTwoCompletionTimeoutMs)
      await waitForLine(workerTwo, "CHILD_SEARCH_RESULT_BOUND", workerTwoCompletionTimeoutMs)
      await waitForLine(workerTwo, "ROOT_WAIT_CANDIDATE_CREATED", workerTwoTerminalTimeoutMs)

      const oldLease = await pool!.query<{ status: string; leaseOwnerId: string; leaseVersion: number; leaseStartedAt: Date; leaseExpiresAt: Date;
        rootStatus: string; rootOwner: string; rootExpiresAt: Date; candidateStatus: string; waitStatus: string; consumedAt: Date | null }>(`SELECT
          turn."status", turn."leaseOwnerId", turn."leaseVersion", turn."leaseStartedAt", turn."leaseExpiresAt",
          root."status" AS "rootStatus", root."leaseOwner" AS "rootOwner", root."leaseExpiresAt" AS "rootExpiresAt",
          candidate."status" AS "candidateStatus", wait."status" AS "waitStatus", wait."consumedAt"
        FROM "agent_turns" AS turn
        JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."sessionId" = turn."sessionId" AND root."turnId" = turn."id"
        JOIN "agent_root_budget_waits" AS wait ON wait."id" = $4 AND wait."turnId" = turn."id" AND wait."rootTaskId" = root."id"
        JOIN "agent_steps" AS candidate ON candidate."id" = $5 AND candidate."taskId" = root."id" AND candidate."turnId" = turn."id"
        WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3`,
      [ids.turnId, ids.sessionId, ids.userId, wait.waitId, candidateId])
      expect(oldLease.rows).toHaveLength(1)
      const waitDispatchOwner = `root-budget-wait:${wait.waitId}`
      expect(oldLease.rows[0]).toMatchObject({ status: "in_progress", leaseOwnerId: waitDispatchOwner,
        rootStatus: "running", rootOwner: waitDispatchOwner, candidateStatus: "queued", waitStatus: "ready", consumedAt: null })
      expect(oldLease.rows[0]?.rootExpiresAt).toEqual(oldLease.rows[0]?.leaseExpiresAt)

      if (!workerTwo.pid) throw new Error("Worker two did not expose its owned child PID")
      const workerTwoPid = workerTwo.pid
      const workerTwoExit = waitForExit(workerTwo, "Worker two candidate SIGKILL boundary", childTimeoutMs)
      expect(workerTwo.kill("SIGKILL")).toBe(true)
      await workerTwoExit
      expect({ pid: workerTwo.pid, signalCode: workerTwo.signalCode }).toEqual({ pid: workerTwoPid, signalCode: "SIGKILL" })

      const workerThree = startFixtureProcess("worker-three", ids, {
        ROOT_WAIT_CANDIDATE_RECOVERY_BARRIER: "1", ROOT_WAIT_CANDIDATE_ROOT_ENSURE_BARRIER: "1",
      })
      workerTwoFailureSource = workerThree
      await waitForLine(workerThree, "WORKER_READY three", 25_000)
      if (!workerThree.pid) throw new Error("Worker three did not expose its recovery PID")
      const recoveryOwner = `root-budget-worker-three-${workerThree.pid}`
      expect(recoveryOwner).not.toBe(waitDispatchOwner)
      expect(workerThree.output).toContain("ROOT_WAIT_RESUME_DIAGNOSTICS_ACTIVE three")
      await waitForLine(workerThree, "ROOT_WAIT_CANDIDATE_STATE_READY", 100_000)
      await waitForErrorLine(workerThree, "ROOT_WAIT_RESUME_GATE_STAGE proof_accepted", 5_000)
      const acceptedStages = workerThree.errors.filter(line => line.startsWith("ROOT_WAIT_RESUME_GATE_STAGE "))
      expect(acceptedStages).toContain("ROOT_WAIT_RESUME_GATE_STAGE candidate_phase_detected")
      expect(acceptedStages).toContain("ROOT_WAIT_RESUME_GATE_STAGE proof_started")
      expect(acceptedStages).toContain("ROOT_WAIT_RESUME_GATE_STAGE proof_accepted")

      const rebound = await pool!.query<{ status: string; leaseOwnerId: string; leaseVersion: number; leaseStartedAt: Date; leaseExpiresAt: Date;
        rootStatus: string; rootOwner: string; rootExpiresAt: Date; waitStatus: string; consumedAt: Date | null; candidateStatus: string;
        candidateAttempt: number; bindingCount: number; candidateEffectCount: number }>(`SELECT
          turn."status", turn."leaseOwnerId", turn."leaseVersion", turn."leaseStartedAt", turn."leaseExpiresAt",
          root."status" AS "rootStatus", root."leaseOwner" AS "rootOwner", root."leaseExpiresAt" AS "rootExpiresAt",
          wait."status" AS "waitStatus", wait."consumedAt", candidate."status" AS "candidateStatus", candidate."attempt" AS "candidateAttempt",
          (SELECT COUNT(*)::int FROM "agent_root_budget_wait_bindings" AS binding WHERE binding."waitId" = $4 OR binding."stepId" = $5) AS "bindingCount",
          (SELECT COUNT(*)::int FROM "agent_items" AS item WHERE item."sessionId" = turn."sessionId" AND item."turnId" = turn."id" AND item."stepId" = $5)
            + (SELECT COUNT(*)::int FROM "agent_events" AS event WHERE event."sessionId" = turn."sessionId" AND event."turnId" = turn."id"
              AND (event."correlationId" = $5 OR event."payload"->>'stepId' = $5)) AS "candidateEffectCount"
        FROM "agent_turns" AS turn
        JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."sessionId" = turn."sessionId" AND root."turnId" = turn."id"
        JOIN "agent_root_budget_waits" AS wait ON wait."id" = $4 AND wait."turnId" = turn."id" AND wait."rootTaskId" = root."id"
        JOIN "agent_steps" AS candidate ON candidate."id" = $5 AND candidate."taskId" = root."id" AND candidate."turnId" = turn."id"
        WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3`,
      [ids.turnId, ids.sessionId, ids.userId, wait.waitId, candidateId])
      expect(rebound.rows).toHaveLength(1)
      expect(rebound.rows[0]).toMatchObject({ status: "in_progress", leaseOwnerId: recoveryOwner,
        rootStatus: "running", rootOwner: recoveryOwner, waitStatus: "ready", consumedAt: null,
        candidateStatus: "queued", candidateAttempt: 1, bindingCount: 0, candidateEffectCount: 0 })
      expect(rebound.rows[0]?.leaseVersion).toBeGreaterThan(oldLease.rows[0]!.leaseVersion)
      expect(oldLease.rows[0]!.rootExpiresAt.getTime()).toBeLessThanOrEqual(rebound.rows[0]!.leaseStartedAt.getTime())
      expect(rebound.rows[0]?.rootExpiresAt).toEqual(rebound.rows[0]?.leaseExpiresAt)
      const reboundLease = rebound.rows[0]!
      const renewed = await renewTurnLease(pool!, { turnId: ids.turnId!, sessionId: ids.sessionId, ownerId: reboundLease.leaseOwnerId,
        userId: ids.userId, leaseVersion: reboundLease.leaseVersion, leaseStartedAt: reboundLease.leaseStartedAt,
        leaseExpiresAt: reboundLease.leaseExpiresAt }, new Date(), 300_000)
      expect(renewed).not.toBeNull()
      expect(renewed!.leaseExpiresAt.getTime()).toBeGreaterThan(reboundLease.leaseExpiresAt.getTime())
      workerThree.stdin?.write("continue-state\n")
      await waitForLine(workerThree, "ROOT_WAIT_CANDIDATE_ROOT_ENSURED", workerTwoContextTimeoutMs)
      const afterEnsure = await pool!.query<{ leaseExpiresAt: Date; rootExpiresAt: Date }>(`SELECT turn."leaseExpiresAt", root."leaseExpiresAt" AS "rootExpiresAt"
        FROM "agent_turns" AS turn JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId"
          AND root."sessionId" = turn."sessionId" AND root."turnId" = turn."id"
        WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3`, [ids.turnId, ids.sessionId, ids.userId])
      expect(afterEnsure.rows).toHaveLength(1)
      expect(afterEnsure.rows[0]?.rootExpiresAt).toEqual(afterEnsure.rows[0]?.leaseExpiresAt)
      expect(afterEnsure.rows[0]!.leaseExpiresAt.getTime()).toBeGreaterThan(reboundLease.leaseExpiresAt.getTime())
      workerThree.stdin?.write("continue-root-ensure\n")
      await waitForLine(workerThree, "ROOT_WAIT_CONTEXT_VERIFIED", workerTwoContextTimeoutMs)
      await waitForLine(workerThree, "ROOT_TURN_COMPLETED", workerTwoTerminalTimeoutMs)

      expect(workerTwo.output.filter(line => line.startsWith("CHILD_MODEL_REQUEST "))).toEqual([
        "CHILD_MODEL_REQUEST 1", "CHILD_MODEL_REQUEST 2",
      ])
      expect(workerTwo.output.filter(line => line.startsWith("ROOT_EVALUATION_MODEL_REQUEST "))).toEqual([])
      expect(workerThree.output.filter(line => line.startsWith("ROOT_EVALUATION_MODEL_REQUEST "))).toEqual(["ROOT_EVALUATION_MODEL_REQUEST 1"])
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

      const childExecution = await pool!.query<{ childSteps: number; stepStarts: number; modelStarts: number; modelCompletions: number;
        searchCalls: number; completedSearchResults: number; searchResultJobCount: number; searchResultJobId: string | null;
        verificationStatus: string | null; verificationCriterionStatus: string | null; reservationRows: number;
        reservationState: string; reservationStatus: string | null }>(`SELECT
          (SELECT COUNT(*)::int FROM "agent_steps" AS step WHERE step."sessionId" = $1 AND step."turnId" = $2 AND step."taskId" = $3) AS "childSteps",
          (SELECT COUNT(*)::int FROM "agent_events" AS event WHERE event."sessionId" = $1 AND event."turnId" = $2
            AND event."taskId" = $3 AND event."type" = 'step.started') AS "stepStarts",
          (SELECT COUNT(*)::int FROM "agent_events" AS event WHERE event."sessionId" = $1 AND event."turnId" = $2
            AND event."taskId" = $3 AND event."type" = 'model.started') AS "modelStarts",
          (SELECT COUNT(*)::int FROM "agent_events" AS event WHERE event."sessionId" = $1 AND event."turnId" = $2
            AND event."taskId" = $3 AND event."type" = 'model.completed') AS "modelCompletions",
          (SELECT COUNT(*)::int FROM "agent_items" AS call WHERE call."sessionId" = $1 AND call."turnId" = $2
            AND call."taskId" = $3 AND call."type" = 'tool_call' AND call."status" = 'completed'
            AND call."content"->>'toolName' = 'jobs.search') AS "searchCalls",
          (SELECT COUNT(*)::int FROM "agent_items" AS call JOIN "agent_items" AS result
            ON result."sessionId" = call."sessionId" AND result."turnId" = call."turnId" AND result."taskId" = call."taskId"
              AND result."type" = 'tool_result' AND result."status" = 'completed'
              AND result."content"->>'toolCallId' = call."content"->>'toolCallId'
            WHERE call."sessionId" = $1 AND call."turnId" = $2 AND call."taskId" = $3 AND call."type" = 'tool_call'
              AND call."content"->>'toolName' = 'jobs.search' AND result."content"->>'errorCode' IS NULL) AS "completedSearchResults",
          (SELECT MAX(jsonb_array_length(result."content"->'output'->'jobs'))::int FROM "agent_items" AS call
            JOIN "agent_items" AS result ON result."sessionId" = call."sessionId" AND result."turnId" = call."turnId"
              AND result."taskId" = call."taskId" AND result."type" = 'tool_result'
              AND result."content"->>'toolCallId' = call."content"->>'toolCallId'
            WHERE call."sessionId" = $1 AND call."turnId" = $2 AND call."taskId" = $3 AND call."type" = 'tool_call'
              AND call."content"->>'toolName' = 'jobs.search' AND jsonb_typeof(result."content"->'output'->'jobs') = 'array') AS "searchResultJobCount",
          (SELECT MAX(result."content"->'output'->'jobs'->0->>'id') FROM "agent_items" AS call
            JOIN "agent_items" AS result ON result."sessionId" = call."sessionId" AND result."turnId" = call."turnId"
              AND result."taskId" = call."taskId" AND result."type" = 'tool_result'
              AND result."content"->>'toolCallId' = call."content"->>'toolCallId'
            WHERE call."sessionId" = $1 AND call."turnId" = $2 AND call."taskId" = $3 AND call."type" = 'tool_call'
              AND call."content"->>'toolName' = 'jobs.search' AND jsonb_typeof(result."content"->'output'->'jobs') = 'array') AS "searchResultJobId",
          (SELECT task."result"->'taskGraphVerificationReport'->>'status' FROM "sub_agent_tasks" AS task
            WHERE task."id" = $3 AND task."sessionId" = $1 AND task."turnId" = $2) AS "verificationStatus",
          (SELECT task."result"->'taskGraphVerificationReport'->'criteria'->0->>'status' FROM "sub_agent_tasks" AS task
            WHERE task."id" = $3 AND task."sessionId" = $1 AND task."turnId" = $2) AS "verificationCriterionStatus",
          (SELECT COUNT(*)::int FROM "agent_child_step_reservations" AS reservation
            WHERE reservation."userId" = $4 AND reservation."sessionId" = $1 AND reservation."turnId" = $2
              AND reservation."rootTaskId" = $5 AND reservation."taskId" = $3 AND reservation."attempt" = 1
              AND reservation."policyVersion" = 1 AND reservation."policy" = 'task_graph_scout_jobs_search_v1'
              AND reservation."reservedSteps" = 2 AND reservation."state" = 'terminal') AS "reservationRows",
          (SELECT "state" FROM "agent_child_step_reservations" WHERE "userId" = $4 AND "sessionId" = $1 AND "turnId" = $2
            AND "rootTaskId" = $5 AND "taskId" = $3 AND "attempt" = 1) AS "reservationState",
          (SELECT "terminalStatus" FROM "agent_child_step_reservations" WHERE "userId" = $4 AND "sessionId" = $1 AND "turnId" = $2
            AND "rootTaskId" = $5 AND "taskId" = $3 AND "attempt" = 1) AS "reservationStatus"`,
      [ids.sessionId, ids.turnId, wait.childTaskId, ids.userId, wait.rootTaskId])
      expect(childExecution.rows).toEqual([{ childSteps: 2, stepStarts: 2, modelStarts: 2, modelCompletions: 2,
        searchCalls: 1, completedSearchResults: 1, searchResultJobCount: 1, searchResultJobId: ids.jobId,
        verificationStatus: "passed", verificationCriterionStatus: "passed", reservationRows: 1,
        reservationState: "terminal", reservationStatus: "completed" }])

      const binding = await pool!.query<{ waitId: string; stepId: string; inputThroughSequence: string; outcomeDigest: string; contextDigest: string }>(`SELECT "waitId", "stepId",
        "inputThroughSequence", "outcomeDigest", "contextDigest" FROM "agent_root_budget_wait_bindings"
        WHERE "userId" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $4 AND "waitId" = $5`,
      [ids.userId, ids.sessionId, ids.turnId, wait.rootTaskId, wait.waitId])
      expect(binding.rows).toHaveLength(1)
      expect(binding.rows[0]).toMatchObject({ waitId: wait.waitId, stepId: candidateId })
      expect(binding.rows[0]?.outcomeDigest).toMatch(/^[a-f0-9]{64}$/)
      expect(binding.rows[0]?.contextDigest).toMatch(/^[a-f0-9]{64}$/)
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
      expect(dispatch.rows).toEqual([{ count: 1, ownerId: recoveryOwner }])
      const childDispatch = await pool!.query<{ count: number }>(`SELECT COUNT(*)::int AS "count" FROM "agent_outbox"
        WHERE "aggregateId" = $1 AND "topic" = 'agent.subagent.dispatch' AND "idempotencyKey" = $2`,
      [ids.sessionId, `subagent-dispatch:${wait.childTaskId}`])
      expect(childDispatch.rows[0]?.count).toBe(1)

      workerThree.stdin?.write("shutdown\n")
      await waitForExit(workerThree, "Worker three graceful shutdown", 20_000)
      expect(workerThree.exitCode).toBe(0)
    } catch (error) {
      if (workerOneWaitRequested && workerOneFailureSource
        && safeFixturePhase(safeFixtureProgress(workerOneFailureSource.output)) === "pre_wait_budget_check"
        && !workerOneFailureSource.output.includes("ROOT_WAIT_PERSISTED")) {
        testFailure = new Error(`${fixtureFailureDiagnostic(workerOneFailureSource)}; waitFailure=${safeWorkerOneWaitFailureCategory(error)}; ${await safeWorkerOneWaitSnapshot(ids)}`)
      } else if (workerTwoFailureSource
        && (workerTwoFailureSource.output.some(line => line.startsWith("CHILD_MODEL_REQUEST "))
          || (workerTwoFailureSource.exitCode !== null
            && (safeFixtureErrorCategory(workerTwoFailureSource.errors) === "turn_terminal"
              || safeRootWaitStateLoadFailure(workerTwoFailureSource.output) !== "none")))
        && !workerTwoFailureSource.output.includes("ROOT_WAIT_CONTEXT_VERIFIED")) {
        const [turnSnapshot, bullSnapshot, deadLetterSnapshot] = await Promise.all([
          safeWorkerTwoTerminalSnapshot(ids), safeTurnQueueGenerationSnapshot(ids), safeTurnDeadLetterSnapshot(ids),
        ])
        testFailure = new Error(`${fixtureFailureDiagnostic(workerTwoFailureSource)}; ${turnSnapshot}; ${bullSnapshot}; ${deadLetterSnapshot}`)
      } else testFailure = error
      hasTestFailure = true
    }
    try { await cleanupTest() }
    catch (cleanupError) {
      if (hasTestFailure) testFailure = includeCleanupFailure(testFailure, cleanupError)
      else { testFailure = cleanupError; hasTestFailure = true }
    }
    if (hasTestFailure) throw testFailure
  }), processRestartIntegrationTimeoutMs)
})
