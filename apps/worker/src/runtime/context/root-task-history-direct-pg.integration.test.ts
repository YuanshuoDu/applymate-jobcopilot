import { randomUUID } from "node:crypto"
import { Buffer } from "node:buffer"
import { performance } from "node:perf_hooks"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Pool as PgPool, type PoolClient } from "pg"
import { parseTaskGraphSnapshot, TASK_GRAPH_SNAPSHOT_VERSION, taskGraphItemId } from "../subagents/task-graph-snapshot.js"
import { ROLE_RESULT_SCHEMA } from "../subagents/role-results.js"
import { createDiscoveryQueryFootprint } from "../subagents/child-discovery-query-footprint.js"
import { DISCOVERY_ATTEMPT_HEALTH_SCHEMA_VERSION } from "../subagents/child-discovery-attempt.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { TASK_GRAPH_VERIFIER_VERSION } from "../subagents/task-graph-pg-verification.js"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { createPgDirectRootTaskHistoryStore, type DirectRootTaskHistoryLoadInput,
  type DirectRootTaskHistorySearchFootprintLoadInput } from "./root-task-history-direct-store.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, updateRootObjectiveHistoryProjection } from "./objective-history-projection.js"
import { projectRootTaskHistory, type ValidatedRootTaskHistoryOutcome } from "./root-task-history.js"
import { acquireRootTaskHistoryChronologyLock, appendRootTaskHistoryChronologyWitness } from "./root-task-history-chronology-witness.js"
import { readRootTaskHistoryFence } from "./root-task-history-fence.js"
import { buildRootTaskHistoryCrossSessionWindow, type RootTaskHistoryCrossSessionWindowInput } from "./root-task-history-source-window.js"
import type { TurnLease } from "../turns/lease.js"

const DATABASE_NAME = "applymate_agent_brain_ci"
const SOURCE_SEQUENCE_STRIDE = 6
const ROOT_HISTORY_FIXTURE_SEED_BATCH_SIZE = 2
const CURRENT_START_SEQUENCE = 10_000
const FIXTURE_EVENT_SEQUENCE = 20_000
const SCHEDULED_FIXTURE_EVENT_SEQUENCE = 30_000
type RootHistoryDiagnosticStage =
  | "manual_pool_connect"
  | "manual_begin"
  | "manual_limits"
  | "manual_user_scope"
  | "manual_fence"
  | "manual_witness_lookup"
  | "manual_page_first"
  | "manual_page_second"
  | "manual_page_empty"
  | "manual_witness_count"
  | "manual_rollback"
  | "manual_release"
  | "wrapped_store_load"
  | "diagnostic_pool_close"
  | "wrapped_pool_connect"
  | "wrapped_begin"
  | "wrapped_limits"
  | "wrapped_fence"
  | "wrapped_index_readiness"
  | "wrapped_cross_session_page"
  | "wrapped_graph_load"
  | "wrapped_other_query"
type RootHistoryDiagnosticFailure = "lock_timeout" | "statement_cancelled" | "client_query_timeout" | "pool_close_timeout" | "other"
type RootHistoryDiagnosticLeaseReporter = (cancel: (() => void) | undefined) => void
const ROOT_HISTORY_DIAGNOSTIC_ABORT = new Error("root_history_diagnostic_client_discarded")
const MAX_ROOT_HISTORY_DIAGNOSTIC_EVENTS = 64
// Reserve timeout, wrapped-load completion, and each of the three bounded failure sites.
const ROOT_HISTORY_DIAGNOSTIC_TERMINAL_RESERVE = 5
type RootHistoryDiagnosticEvent = "start" | "pass" | "near_timeout" | "failure"
type RootHistoryDiagnosticBudget = { count: number }
const rootHistoryDiagnosticBudget: RootHistoryDiagnosticBudget = { count: 0 }

function reserveRootHistoryDiagnosticEvent(
  budget: RootHistoryDiagnosticBudget,
  event: RootHistoryDiagnosticEvent,
  stage: RootHistoryDiagnosticStage,
): boolean {
  const terminal = event === "near_timeout" || event === "failure" || (event === "pass" && stage === "wrapped_store_load")
  const limit = terminal ? MAX_ROOT_HISTORY_DIAGNOSTIC_EVENTS
    : MAX_ROOT_HISTORY_DIAGNOSTIC_EVENTS - ROOT_HISTORY_DIAGNOSTIC_TERMINAL_RESERVE
  if (budget.count >= limit) return false
  budget.count += 1
  return true
}

function writeRootHistoryDiagnostic(
  event: RootHistoryDiagnosticEvent,
  stage: RootHistoryDiagnosticStage,
  failure?: RootHistoryDiagnosticFailure,
): void {
  if (!reserveRootHistoryDiagnosticEvent(rootHistoryDiagnosticBudget, event, stage)) return
  const kind = failure ? ` kind=${failure}` : ""
  process.stderr.write(`[root-history-pg] ${event} stage=${stage}${kind}\n`)
}

function disposableUrl(): string | null {
  const required = process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true", value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (process.env.CI !== "true" && !required) return null
  if (!value || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true") {
    if (required) throw new Error("Root-task history needs the disposable PostgreSQL CI service")
    return null
  }
  const url = new URL(value)
  if (url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== "5432"
    || url.username !== "postgres" || url.password !== "postgres" || url.pathname !== `/${DATABASE_NAME}` || url.search || url.hash) {
    throw new Error("Root-task history requires the dedicated disposable PostgreSQL URL")
  }
  return value
}

function gate() {
  let open!: () => void
  const promise = new Promise<void>(resolve => { open = resolve })
  return { open, promise }
}

function withTimeout<T>(promise: Promise<T>, message: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error(message)), 10_000) }),
  ]).finally(() => { if (timeout) clearTimeout(timeout) })
}

type QueryObserverEvent = "start" | "complete" | "rejected"
type QueryObserverHooks = Readonly<{
  connection?: (event: QueryObserverEvent) => void
  query?: (event: QueryObserverEvent, sql: string) => void
}>

function observeQueries(pool: PgPool, afterQuery: (sql: string, values?: readonly unknown[], rows?: readonly unknown[]) => Promise<void>,
  hooks?: QueryObserverHooks): Pick<PgPool, "connect"> {
  return {
    connect: async () => {
      hooks?.connection?.("start")
      let client: PoolClient
      try {
        client = await pool.connect()
        hooks?.connection?.("complete")
      } catch (error: unknown) {
        hooks?.connection?.("rejected")
        throw error
      }
      const originalQuery = client.query.bind(client)
      const query = async (sql: string, values?: readonly unknown[]) => {
        hooks?.query?.("start", sql)
        try {
          const result = await originalQuery(sql, values ? [...values] : undefined)
          await afterQuery(sql, values, result.rows)
          hooks?.query?.("complete", sql)
          return result
        } catch (error: unknown) {
          hooks?.query?.("rejected", sql)
          throw error
        }
      }
      return new Proxy(client, {
        get(target, property) {
          if (property === "query") return query
          const value = Reflect.get(target, property, target)
          return typeof value === "function" ? value.bind(target) : value
        },
      })
    },
  }
}

type TypedContractPhase = "update_current" | "seed_sources" | "project_sources" | "enable_index"
  | "indexed_load" | "reset_index" | "indexed_assertions" | "fallback_load" | "fallback_assertions"
  | "restore_current" | "delete_sources" | "complete"
type TypedContractQueryKind = "transaction" | "tenant_scope" | "readiness" | "fence" | "candidate_page"
  | "graph" | "replacement_history" | "other"
const TYPED_CONTRACT_PHASES: readonly TypedContractPhase[] = ["update_current", "seed_sources", "project_sources",
  "enable_index", "indexed_load", "reset_index", "indexed_assertions", "fallback_load", "fallback_assertions",
  "restore_current", "delete_sources"]
const MAX_TYPED_CONTRACT_QUERY_EVENTS = 64

function typedContractQueryKind(sql: string): TypedContractQueryKind {
  const normalized = sql.toLowerCase()
  if (normalized.includes("with terminal_window as materialized")) return "candidate_page"
  if (normalized.includes('"agent_objective_history_index_readiness"')) return "readiness"
  if (normalized.includes("steering_reconciliation")) return "replacement_history"
  if (normalized.includes('"agent_items"') && normalized.includes("task_graph")) return "graph"
  if (/^\s*(begin|commit|rollback)\b/.test(normalized)) return "transaction"
  if (normalized.includes("set_config")) return "tenant_scope"
  if (normalized.includes("for update") || normalized.includes("for share")) return "fence"
  return "other"
}

function queryLevelDuplicateWitnessSql(sql: string, witnessIdParameter: number, fixtureScopeParameter: number): string {
  const witnessId = `$${witnessIdParameter}`
  const fixtureScope = `$${fixtureScopeParameter}`
  return `WITH "fixture_manifest" AS MATERIALIZED (
      SELECT ${fixtureScope}::jsonb AS manifest
    ), "fixture_sessions" AS MATERIALIZED (
      SELECT source_session.* FROM "fixture_manifest" AS manifest
      CROSS JOIN LATERAL jsonb_array_elements_text(manifest.manifest->'sessions') AS fixture("id")
      JOIN public."agent_sessions" AS source_session ON source_session."id" = fixture."id"
    ), "agent_sessions" AS NOT MATERIALIZED (
      SELECT * FROM "fixture_sessions"
    ), "fixture_turns" AS MATERIALIZED (
      SELECT source_turn.* FROM "fixture_manifest" AS manifest
      CROSS JOIN LATERAL jsonb_array_elements_text(manifest.manifest->'turns') AS fixture("id")
      JOIN public."agent_turns" AS source_turn ON source_turn."id" = fixture."id"
    ), "agent_turns" AS NOT MATERIALIZED (
      SELECT * FROM "fixture_turns"
    ), "fixture_tasks" AS MATERIALIZED (
      SELECT source_task.* FROM "fixture_manifest" AS manifest
      CROSS JOIN LATERAL jsonb_array_elements_text(manifest.manifest->'rootTasks') AS fixture("id")
      JOIN public."sub_agent_tasks" AS source_task ON source_task."id" = fixture."id"
    ), "sub_agent_tasks" AS NOT MATERIALIZED (
      SELECT * FROM "fixture_tasks"
    ), "fixture_events" AS MATERIALIZED (
      SELECT source_event.*
      FROM "fixture_manifest" AS manifest
      CROSS JOIN LATERAL jsonb_array_elements_text(manifest.manifest->'events') AS fixture("id")
      JOIN public."agent_events" AS source_event ON source_event."id" = fixture."id"
    ), "agent_events" AS MATERIALIZED (
      SELECT * FROM "fixture_events"
      UNION ALL
      SELECT (jsonb_populate_record(NULL::public.agent_events,
        to_jsonb(source_witness) || jsonb_build_object('id', source_witness."id" || ':query-duplicate'))).*
      FROM "fixture_events" AS source_witness WHERE source_witness."id" = ${witnessId}
    ), "agent_outbox" AS MATERIALIZED (
      SELECT source_dispatch.*
      FROM "fixture_events" AS event
      JOIN public."agent_outbox" AS source_dispatch ON source_dispatch."id" = 'agent-outbox-' || event."id"
      UNION ALL
      SELECT (jsonb_populate_record(NULL::public.agent_outbox,
        to_jsonb(source_dispatch) || jsonb_build_object(
          'id', 'agent-outbox-' || shadow_witness."id",
          'idempotencyKey', 'agent-event:' || shadow_witness."id",
          'payload', jsonb_build_object('eventId', shadow_witness."id", 'sessionId', shadow_witness."sessionId",
            'turnId', shadow_witness."turnId", 'taskId', shadow_witness."taskId", 'itemId', shadow_witness."itemId",
            'sequence', shadow_witness."sequence"::text, 'type', shadow_witness."type", 'actor', shadow_witness."actor",
            'correlationId', shadow_witness."correlationId", 'causationId', shadow_witness."causationId",
            'idempotencyKey', shadow_witness."idempotencyKey", 'payload', shadow_witness.payload)))).*
      FROM "agent_events" AS shadow_witness
      JOIN "fixture_events" AS source_witness
        ON shadow_witness."id" = source_witness."id" || ':query-duplicate'
      JOIN public."agent_outbox" AS source_dispatch ON source_dispatch."id" = 'agent-outbox-' || source_witness."id"
    )
    SELECT "root_task_history_query_level_duplicate".*
    FROM (${sql}) AS "root_task_history_query_level_duplicate"
    CROSS JOIN (SELECT $3::text) AS "root_task_history_parameter_type_anchor"`
}

function queryLevelDuplicateWitnessPool(
  pool: PgPool,
  witnessId: string,
  fixtureScope: string,
  onStage: (stage: RootHistoryDiagnosticStage) => void,
  onLease: RootHistoryDiagnosticLeaseReporter,
): Pick<PgPool, "connect"> {
  return {
    connect: async () => {
      onStage("wrapped_pool_connect")
      const client = await pool.connect()
      const originalQuery = client.query.bind(client)
      const originalRelease = client.release.bind(client)
      let released = false
      let queryFailed = false
      const release = (error?: Error | boolean) => {
        if (released) return
        released = true
        onLease(undefined)
        originalRelease(error ?? (queryFailed ? ROOT_HISTORY_DIAGNOSTIC_ABORT : undefined))
      }
      const forceRelease = () => release(ROOT_HISTORY_DIAGNOSTIC_ABORT)
      onLease(forceRelease)
      const query = async (sql: string, values?: readonly unknown[]) => {
        try {
          if (sql === "BEGIN") {
            onStage("wrapped_begin")
            const result = await originalQuery(sql)
            onStage("wrapped_limits")
            await originalQuery("SET LOCAL lock_timeout = '2000ms'")
            await originalQuery("SET LOCAL statement_timeout = '10s'")
            await originalQuery("SET LOCAL max_parallel_workers_per_gather = 0")
            return result
          }
          if (sql.includes("FOR UPDATE")) onStage("wrapped_fence")
          else if (sql.includes('FROM "agent_objective_history_index_readiness"')) onStage("wrapped_index_readiness")
          else if (sql.includes("WITH terminal_window AS MATERIALIZED (") && sql.includes('event."sessionId" <> $1')) {
            onStage("wrapped_cross_session_page")
          } else if (sql.includes('FROM "agent_items" AS item')) onStage("wrapped_graph_load")
          else onStage("wrapped_other_query")
          const result = !sql.includes("WITH terminal_window AS MATERIALIZED (") || !sql.includes('event."sessionId" <> $1')
            ? await originalQuery(sql, values ? [...values] : undefined)
            : await originalQuery(queryLevelDuplicateWitnessSql(sql, (values?.length ?? 0) + 1, (values?.length ?? 0) + 2),
              [...(values ?? []), witnessId, fixtureScope])
          return result
        } catch (error: unknown) {
          queryFailed = true
          throw error
        }
      }
      return new Proxy(client, {
        get(target, property) {
          if (property === "query") return query
          if (property === "release") return release
          const value = Reflect.get(target, property, target)
          return typeof value === "function" ? value.bind(target) : value
        },
      })
    },
  }
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined
}

function rootHistoryDiagnosticFailure(error: unknown): RootHistoryDiagnosticFailure {
  const code = errorCode(error)
  if (error && typeof error === "object" && "message" in error && error.message === "Query read timeout") {
    return "client_query_timeout"
  }
  return code === "55P03" ? "lock_timeout" : code === "57014" ? "statement_cancelled" : "other"
}

function queryRecords(rows: readonly unknown[] | undefined): Array<Record<string, unknown>> {
  const records: Array<Record<string, unknown>> = []
  for (const row of rows ?? []) {
    if (row && typeof row === "object" && !Array.isArray(row)) records.push(row as Record<string, unknown>)
  }
  return records
}

type SafeExplainNode = Readonly<{
  depth: number; nodeType: string; relation?: string; index?: string; joinType?: string
  planRows?: number; totalCost?: number; actualRows?: number; actualLoops?: number; rowsRemovedByFilter?: number
}>

type SafeExplainPlan = Readonly<{ planningMs?: number; executionMs?: number; nodes: readonly SafeExplainNode[] }>

function safeExplainPlan(value: unknown): SafeExplainPlan {
  if (!Array.isArray(value) || !value[0] || typeof value[0] !== "object" || Array.isArray(value[0])) return { nodes: [] }
  const explain = value[0] as Record<string, unknown>
  const root = explain.Plan
  const pending: Array<Readonly<{ node: unknown; depth: number }>> = [{ node: root, depth: 0 }]
  const result: SafeExplainNode[] = []
  while (pending.length > 0 && result.length < 128) {
    const current = pending.pop()!
    if (!current.node || typeof current.node !== "object" || Array.isArray(current.node)) continue
    const node = current.node as Record<string, unknown>
    if (typeof node["Node Type"] !== "string") continue
    const safeText = (key: string): string | undefined => {
      const candidate = node[key]
      return typeof candidate === "string" && candidate.length <= 128 ? candidate : undefined
    }
    const safeNumber = (key: string): number | undefined => {
      const candidate = node[key]
      return typeof candidate === "number" && Number.isFinite(candidate) ? candidate : undefined
    }
    result.push({ depth: current.depth, nodeType: node["Node Type"],
      ...(safeText("Relation Name") ? { relation: safeText("Relation Name") } : {}),
      ...(safeText("Index Name") ? { index: safeText("Index Name") } : {}),
      ...(safeText("Join Type") ? { joinType: safeText("Join Type") } : {}),
      ...(safeNumber("Plan Rows") !== undefined ? { planRows: safeNumber("Plan Rows") } : {}),
      ...(safeNumber("Total Cost") !== undefined ? { totalCost: safeNumber("Total Cost") } : {}),
      ...(safeNumber("Actual Rows") !== undefined ? { actualRows: safeNumber("Actual Rows") } : {}),
      ...(safeNumber("Actual Loops") !== undefined ? { actualLoops: safeNumber("Actual Loops") } : {}),
      ...(safeNumber("Rows Removed by Filter") !== undefined
        ? { rowsRemovedByFilter: safeNumber("Rows Removed by Filter") } : {}),
    })
    if (Array.isArray(node.Plans)) {
      for (const child of [...node.Plans].reverse()) pending.push({ node: child, depth: current.depth + 1 })
    }
  }
  const safeTopNumber = (key: string): number | undefined => {
    const candidate = explain[key]
    return typeof candidate === "number" && Number.isFinite(candidate) ? candidate : undefined
  }
  return {
    ...(safeTopNumber("Planning Time") !== undefined ? { planningMs: safeTopNumber("Planning Time") } : {}),
    ...(safeTopNumber("Execution Time") !== undefined ? { executionMs: safeTopNumber("Execution Time") } : {}),
    nodes: result,
  }
}

type SameSessionPageObservation = Readonly<{
  rawRowCount: number
  cursor: Readonly<{ sequence: unknown; turnId: unknown; terminalEventId: unknown }>
  candidates: readonly Readonly<{ sequence: string; turnId: string; terminalEventId: string }>[]
}>

function sameSessionPageObservation(rows: readonly unknown[] | undefined): SameSessionPageObservation | undefined {
  const records = queryRecords(rows)
  const metadata = records.find(row => typeof row.pageRawRowCount === "number")
  if (!metadata || typeof metadata.pageRawRowCount !== "number") return undefined
  const candidates = records.flatMap(row => {
    const sequence = row.terminalSequence
    if (row.isPageWatermark !== false || typeof row.turnId !== "string" || typeof row.terminalEventId !== "string"
      || (typeof sequence !== "string" && typeof sequence !== "number" && typeof sequence !== "bigint")) return []
    return [{ sequence: String(sequence), turnId: row.turnId, terminalEventId: row.terminalEventId }]
  })
  return { rawRowCount: metadata.pageRawRowCount, cursor: { sequence: metadata.pageCursorSequence,
    turnId: metadata.pageCursorTurnId, terminalEventId: metadata.pageCursorTerminalEventId }, candidates }
}

type Source = Readonly<{
  turnId: string; rootTaskId: string; childId: string; finalItemId: string; sessionId: string; userId: string
  goal: string; criteria: readonly string[]; input: unknown; startSequence: number
  status?: "completed" | "failed" | "interrupted"; rootStatus?: "completed" | "failed" | "interrupted"
  correlationTargetId?: string; stepStatus?: "completed" | "streaming" | "failed"
  stepReceipt?: "missing" | "mismatched" | "duplicate"
  scoutResult?: unknown
  completedChildren?: readonly Readonly<{
    key: string; templateId: string; role: string; taskType: string; goal: string; successCriteria: readonly string[]; result?: unknown
  }>[]
  failureChildren?: readonly Readonly<{ key: string; templateId: string; role: string; taskType: string; failureReason: string }>[]
  turnSource?: string; turnExecutionMode?: "canonical_task_graph"; terminalCreatedAt?: Date
  persistTaskGraph?: boolean
  searchFootprint?: Readonly<{ role: string; location: string; atsSource: "greenhouse" | "lever" | "workday" | "smartrecruiters" | "personio" }>
}>

const databaseUrl = disposableUrl(), describePg = databaseUrl ? describe : describe.skip, suffix = randomUUID()
const userId = `root-history-user-${suffix}`, otherUserId = `root-history-other-user-${suffix}`
const sessionId = `root-history-session-${suffix}`, otherSessionId = `root-history-other-session-${suffix}`
const scheduledSessionId = `root-history-scheduled-session-${suffix}`
const foreignSessionId = `root-history-foreign-session-${suffix}`
const archivedSessionId = `root-history-archived-session-${suffix}`
const currentTurnId = `root-history-current-turn-${suffix}`, currentRootTaskId = `root-history-current-root-${suffix}`
const currentStepId = `root-history-current-step-${suffix}`, workerId = `worker-${suffix}`
const footprintCurrentSessionId = `root-history-footprint-current-session-${suffix}`
const footprintCurrentTurnId = `root-history-footprint-current-turn-${suffix}`
const footprintCurrentRootTaskId = `root-history-footprint-current-root-${suffix}`
const footprintCurrentStepId = `root-history-footprint-current-step-${suffix}`
const scheduledCurrentTurnId = `root-history-scheduled-current-turn-${suffix}`
const scheduledCurrentRootTaskId = `root-history-scheduled-current-root-${suffix}`
const scheduledCurrentStepId = `root-history-scheduled-current-step-${suffix}`
const currentStartCreatedAt = new Date("2030-01-01T00:00:00.000Z")
const objective = "Plan an engineering search"
const criteria = ["Keep the search within the saved locations"]
const scheduledSnapshot = (targetRoles: readonly string[], overrides: Record<string, unknown> = {}) => ({
  schemaVersion: "agent-harness.v2.scheduled-automation-snapshot.v1",
  targetRoles, targetLocations: ["Dublin"], minScore: 70,
  dailyCap: 10, requireApproval: true, autoApply: false, ...overrides,
})

function scheduledTurnInput(snapshot: unknown) {
  return { goal: objective, successCriteria: criteria, automationRunMode: "scheduled", scheduledAutomationSnapshot: snapshot }
}
function objectiveIntentInput(goal = objective) {
  return { goal, successCriteria: criteria, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }
}
function reportedScoutResult(finalItemId: string) {
  return { finalItemId, finalText: "", status: "completed", stepCount: 0, toolCallCount: 0,
    structuredResult: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "partial", summary: "private summary",
      evidence: [{ id: "e1", kind: "job", ref: "job-1", source: "greenhouse" }],
      candidates: [{ jobId: "job-1", source: "greenhouse", url: "https://private.example/1", evidenceIds: ["e1"] }] } }
}
function searchFootprintScoutResult(search: NonNullable<Source["searchFootprint"]>) {
  return {
    taskGraphVerificationReport: { verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "passed", reasonCode: "criteria_met",
      criteria: [{ criterionId: "scout-count", status: "passed", reasonCode: "criteria_met" }],
      evidenceDigest: "a".repeat(64), resultDigest: "b".repeat(64) },
    discoveryAttempt: { attemptCount: 1, health: { schemaVersion: DISCOVERY_ATTEMPT_HEALTH_SCHEMA_VERSION,
      attemptedCalls: 1, completedCalls: 1, failedCalls: 0, unresolvedCalls: 0, candidateCount: 7,
      providerFailures: 1, materializationFailures: 2, hasMore: true },
      queryFootprint: createDiscoveryQueryFootprint([{ criteria: { targetRoles: [search.role], targetLocations: [search.location],
        source: search.atsSource, pageSize: 20, hasCursor: true }, outcome: "completed", requestCount: 2,
        observedCandidateCount: 7, providerFailures: 1, materializationFailures: 2, hasMore: true }]) },
  }
}
const matching: Source[] = [
  { turnId: `root-history-source-a-${suffix}`, rootTaskId: `root-history-root-a-${suffix}`, childId: `root-history-child-a-${suffix}`,
    finalItemId: `root-history-final-a-${suffix}`, sessionId, userId, goal: objective, criteria, input: { goal: ` ${objective} `, successCriteria: criteria }, startSequence: 1,
    terminalCreatedAt: new Date("2020-01-01T00:00:00.000Z"), scoutResult: reportedScoutResult(`root-history-final-a-${suffix}`) },
  { turnId: `root-history-source-b-${suffix}`, rootTaskId: `root-history-root-b-${suffix}`, childId: `root-history-child-b-${suffix}`,
    finalItemId: `root-history-final-b-${suffix}`, sessionId, userId, goal: objective, criteria,
    input: { input: { goal: objective, successCriteria: criteria } }, startSequence: 5, status: "failed",
    terminalCreatedAt: new Date("2021-01-01T00:00:00.000Z"),
    failureChildren: [
      { key: "setup", templateId: "scout", role: "scout", taskType: "job_discovery", failureReason: "selected_job_context_unavailable" },
      { key: "resume", templateId: "analyst", role: "analyst", taskType: "job_analysis", failureReason: "child_resume_unavailable" },
      { key: "output", templateId: "cover_letter_writer", role: "writer", taskType: "cover_letter", failureReason: "invalid_structured_result" },
    ] },
]
const mismatched: Source = { turnId: `root-history-mismatch-${suffix}`, rootTaskId: `root-history-mismatch-root-${suffix}`,
  childId: `root-history-mismatch-child-${suffix}`, finalItemId: `root-history-mismatch-final-${suffix}`, sessionId, userId,
  goal: "A different search", criteria, input: { goal: "A different search", successCriteria: criteria }, startSequence: 8 }
const changedCriteria: Source = { turnId: `root-history-criteria-${suffix}`, rootTaskId: `root-history-criteria-root-${suffix}`,
  childId: `root-history-criteria-child-${suffix}`, finalItemId: `root-history-criteria-final-${suffix}`, sessionId, userId,
  goal: objective, criteria: ["Different criterion"], input: { goal: objective, successCriteria: criteria }, startSequence: 12 }
const selectedJob: Source = { turnId: `root-history-selected-job-${suffix}`, rootTaskId: `root-history-selected-job-root-${suffix}`,
  childId: `root-history-selected-job-child-${suffix}`, finalItemId: `root-history-selected-job-final-${suffix}`, sessionId, userId,
  goal: objective, criteria, input: { input: { goal: objective, successCriteria: criteria, selectedJobPreparation: null } }, startSequence: 16 }
const otherSession: Source = { turnId: `root-history-other-session-turn-${suffix}`, rootTaskId: `root-history-other-session-root-${suffix}`,
  childId: `root-history-other-session-child-${suffix}`, finalItemId: `root-history-other-session-final-${suffix}`,
  sessionId: otherSessionId, userId, goal: objective, criteria, input: { goal: objective, successCriteria: criteria }, startSequence: 1,
  terminalCreatedAt: new Date("2022-01-01T00:00:00.000Z"),
  scoutResult: reportedScoutResult(`root-history-other-session-final-${suffix}`),
  failureChildren: [{ key: "foreign-session", templateId: "scout", role: "scout", taskType: "job_discovery", failureReason: "selected_job_context_unavailable" }] }
const crossEqualTimeHigherTurnId: Source = { turnId: `${otherSession.turnId}-z`, rootTaskId: `root-history-equal-time-root-${suffix}`,
  childId: `root-history-equal-time-child-${suffix}`, finalItemId: `root-history-equal-time-final-${suffix}`,
  sessionId: otherSessionId, userId, goal: objective, criteria, input: { goal: objective, successCriteria: criteria }, startSequence: 17,
  terminalCreatedAt: new Date("2022-01-01T00:00:00.000Z"), completedChildren: [
    { key: "analyst", templateId: "analyst", role: "analyst", taskType: "job_analysis",
      goal: "Assess a matching role", successCriteria: ["Assess the role"] },
  ] }
const crossWrongSource: Source = { turnId: `root-history-cross-source-${suffix}`, rootTaskId: `root-history-cross-source-root-${suffix}`,
  childId: `root-history-cross-source-child-${suffix}`, finalItemId: `root-history-cross-source-final-${suffix}`,
  sessionId: otherSessionId, userId, goal: objective, criteria, input: { goal: objective, successCriteria: criteria }, startSequence: 5,
  turnSource: "automation", terminalCreatedAt: new Date("2023-01-01T00:00:00.000Z") }
const crossWrongOrigin: Source = { turnId: `root-history-cross-origin-${suffix}`, rootTaskId: `root-history-cross-origin-root-${suffix}`,
  childId: `root-history-cross-origin-child-${suffix}`, finalItemId: `root-history-cross-origin-final-${suffix}`,
  sessionId: otherSessionId, userId, goal: objective, criteria,
  input: { goal: objective, successCriteria: criteria, intent: { kind: "interactive_discovery_shortlist", version: 1 } }, startSequence: 9,
  terminalCreatedAt: new Date("2024-01-01T00:00:00.000Z") }
const sameSessionUnrelated: Source[] = Array.from({ length: 65 }, (_, index): Source => {
  const unrelatedObjective = `Unrelated indexed history objective ${index}`
  return { turnId: `root-history-same-filler-${index}-${suffix}`, rootTaskId: `root-history-same-filler-root-${index}-${suffix}`,
    childId: `root-history-same-filler-child-${index}-${suffix}`, finalItemId: `root-history-same-filler-final-${index}-${suffix}`,
    sessionId, userId, goal: unrelatedObjective, criteria, input: { goal: unrelatedObjective, successCriteria: criteria },
    startSequence: 200 + index * 4, terminalCreatedAt: new Date(Date.UTC(2025, 0, 1, 0, 0, index)) }
})
function strictInvalidStepReceiptSources(prefix: string, count: number, firstStartSequence: number): Source[] {
  return Array.from({ length: count }, (_, index): Source => ({
    turnId: `root-history-${prefix}-turn-${index}-${suffix}`, rootTaskId: `root-history-${prefix}-root-${index}-${suffix}`,
    childId: `root-history-${prefix}-child-${index}-${suffix}`, finalItemId: `root-history-${prefix}-final-${index}-${suffix}`,
    sessionId, userId, goal: objective, criteria, input: { goal: objective, successCriteria: criteria },
    startSequence: firstStartSequence + index * 8, stepReceipt: "duplicate",
  }))
}
const crossSessionWrongOriginFillers: Source[] = Array.from({ length: 65 }, (_, index): Source => ({
  turnId: `root-history-cross-filler-${index}-${suffix}`, rootTaskId: `root-history-cross-filler-root-${index}-${suffix}`,
  childId: `root-history-cross-filler-child-${index}-${suffix}`, finalItemId: `root-history-cross-filler-final-${index}-${suffix}`,
  sessionId: otherSessionId, userId, goal: objective, criteria,
  input: { goal: objective, successCriteria: criteria, intent: { kind: "interactive_discovery_shortlist", version: 1 } },
  startSequence: 200 + index * 4, terminalCreatedAt: new Date(Date.UTC(2025, 0, 1, 0, 0, index)),
}))
const archivedSource: Source = { turnId: `root-history-archived-${suffix}`, rootTaskId: `root-history-archived-root-${suffix}`,
  childId: `root-history-archived-child-${suffix}`, finalItemId: `root-history-archived-final-${suffix}`,
  sessionId: archivedSessionId, userId, goal: objective, criteria, input: { goal: objective, successCriteria: criteria }, startSequence: 1,
  terminalCreatedAt: new Date("2025-01-01T00:00:00.000Z") }
const foreignScopeCorrelation: Source = { turnId: `root-history-foreign-step-turn-${suffix}`, rootTaskId: `root-history-foreign-step-root-${suffix}`,
  childId: `root-history-foreign-step-child-${suffix}`, finalItemId: `root-history-foreign-step-final-${suffix}`,
  sessionId, userId, goal: objective, criteria, input: { goal: objective, successCriteria: criteria }, startSequence: 24,
  correlationTargetId: `source-step-${otherSession.turnId}` }
const otherUser: Source = { turnId: `root-history-other-user-turn-${suffix}`, rootTaskId: `root-history-other-user-root-${suffix}`,
  childId: `root-history-other-user-child-${suffix}`, finalItemId: `root-history-other-user-final-${suffix}`,
  sessionId: foreignSessionId, userId: otherUserId, goal: objective, criteria, input: { goal: objective, successCriteria: criteria }, startSequence: 1,
  failureChildren: [{ key: "foreign-user", templateId: "analyst", role: "analyst", taskType: "job_analysis", failureReason: "child_resume_unavailable" }] }
const searchFootprintMatch: Source = { turnId: `root-history-footprint-match-${suffix}`, rootTaskId: `root-history-footprint-match-root-${suffix}`,
  childId: `root-history-footprint-match-child-${suffix}`, finalItemId: `root-history-footprint-match-final-${suffix}`,
  sessionId: otherSessionId, userId, goal: objective, criteria, input: objectiveIntentInput(), startSequence: 500,
  turnExecutionMode: "canonical_task_graph", terminalCreatedAt: new Date("2026-01-01T00:00:00.000Z"),
  searchFootprint: { role: "Backend Engineer", location: "Dublin", atsSource: "lever" } }
const searchFootprintWrongObjective: Source = { turnId: `root-history-footprint-objective-${suffix}`, rootTaskId: `root-history-footprint-objective-root-${suffix}`,
  childId: `root-history-footprint-objective-child-${suffix}`, finalItemId: `root-history-footprint-objective-final-${suffix}`,
  sessionId: otherSessionId, userId, goal: "Search for a different role", criteria, input: objectiveIntentInput("Search for a different role"),
  startSequence: 600, turnExecutionMode: "canonical_task_graph", terminalCreatedAt: new Date("2026-01-02T00:00:00.000Z"),
  searchFootprint: { role: "Foreign Objective Role", location: "Berlin", atsSource: "workday" } }
const searchFootprintForeignTenant: Source = { turnId: `root-history-footprint-tenant-${suffix}`, rootTaskId: `root-history-footprint-tenant-root-${suffix}`,
  childId: `root-history-footprint-tenant-child-${suffix}`, finalItemId: `root-history-footprint-tenant-final-${suffix}`,
  sessionId: foreignSessionId, userId: otherUserId, goal: objective, criteria, input: objectiveIntentInput(), startSequence: 3,
  turnExecutionMode: "canonical_task_graph", terminalCreatedAt: new Date("2026-01-03T00:00:00.000Z"),
  searchFootprint: { role: "Foreign Tenant Role", location: "Cork", atsSource: "personio" } }
const searchFootprintFuture: Source = { turnId: `root-history-footprint-future-${suffix}`, rootTaskId: `root-history-footprint-future-root-${suffix}`,
  childId: `root-history-footprint-future-child-${suffix}`, finalItemId: `root-history-footprint-future-final-${suffix}`,
  sessionId: otherSessionId, userId, goal: objective, criteria, input: objectiveIntentInput(), startSequence: 800,
  turnExecutionMode: "canonical_task_graph", terminalCreatedAt: new Date("2031-01-01T00:00:00.000Z"),
  searchFootprint: { role: "Future Role", location: "Oslo", atsSource: "greenhouse" } }
const searchFootprintWrongVersion: Source = { turnId: `root-history-footprint-version-${suffix}`, rootTaskId: `root-history-footprint-version-root-${suffix}`,
  childId: `root-history-footprint-version-child-${suffix}`, finalItemId: `root-history-footprint-version-final-${suffix}`,
  sessionId: otherSessionId, userId, goal: objective, criteria,
  input: { ...objectiveIntentInput(), intent: { ...OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, version: 2 } }, startSequence: 700,
  turnExecutionMode: "canonical_task_graph", terminalCreatedAt: new Date("2026-01-04T00:00:00.000Z"),
  searchFootprint: { role: "Wrong Version Role", location: "Prague", atsSource: "personio" } }
const searchFootprintExtraIntent: Source = { turnId: `root-history-footprint-extra-${suffix}`, rootTaskId: `root-history-footprint-extra-root-${suffix}`,
  childId: `root-history-footprint-extra-child-${suffix}`, finalItemId: `root-history-footprint-extra-final-${suffix}`,
  sessionId: otherSessionId, userId, goal: objective, criteria,
  input: { ...objectiveIntentInput(), intent: { ...OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, extra: true } }, startSequence: 710,
  turnExecutionMode: "canonical_task_graph", terminalCreatedAt: new Date("2026-01-05T00:00:00.000Z"),
  searchFootprint: { role: "Extra Intent Role", location: "Paris", atsSource: "workday" } }
const searchFootprintWrongSource: Source = { turnId: `root-history-footprint-source-${suffix}`, rootTaskId: `root-history-footprint-source-root-${suffix}`,
  childId: `root-history-footprint-source-child-${suffix}`, finalItemId: `root-history-footprint-source-final-${suffix}`,
  sessionId: otherSessionId, userId, goal: objective, criteria, input: objectiveIntentInput(), startSequence: 720,
  turnSource: "automation", turnExecutionMode: "canonical_task_graph", terminalCreatedAt: new Date("2026-01-06T00:00:00.000Z"),
  searchFootprint: { role: "Wrong Source Role", location: "London", atsSource: "greenhouse" } }
const searchFootprintScalarTopIntent: Source = { turnId: `root-history-footprint-scalar-top-${suffix}`, rootTaskId: `root-history-footprint-scalar-top-root-${suffix}`,
  childId: `root-history-footprint-scalar-top-child-${suffix}`, finalItemId: `root-history-footprint-scalar-top-final-${suffix}`,
  sessionId: otherSessionId, userId, goal: objective, criteria,
  input: { ...objectiveIntentInput(), intent: "malformed" }, startSequence: 730,
  turnExecutionMode: "canonical_task_graph", terminalCreatedAt: new Date("2026-01-07T00:00:00.000Z"),
  searchFootprint: { role: "Scalar Top Intent Role", location: "Rome", atsSource: "lever" } }
const searchFootprintScalarNestedIntent: Source = { turnId: `root-history-footprint-scalar-nested-${suffix}`, rootTaskId: `root-history-footprint-scalar-nested-root-${suffix}`,
  childId: `root-history-footprint-scalar-nested-child-${suffix}`, finalItemId: `root-history-footprint-scalar-nested-final-${suffix}`,
  sessionId: otherSessionId, userId, goal: objective, criteria,
  input: { ...objectiveIntentInput(), input: { goal: objective, successCriteria: criteria, intent: "malformed" } }, startSequence: 740,
  turnExecutionMode: "canonical_task_graph", terminalCreatedAt: new Date("2026-01-08T00:00:00.000Z"),
  searchFootprint: { role: "Scalar Nested Intent Role", location: "Madrid", atsSource: "workday" } }
const future: Source = { turnId: `root-history-future-turn-${suffix}`, rootTaskId: `root-history-future-root-${suffix}`,
  childId: `root-history-future-child-${suffix}`, finalItemId: `root-history-future-final-${suffix}`,
  sessionId, userId, goal: objective, criteria, input: { goal: objective, successCriteria: criteria }, startSequence: 2101,
  terminalCreatedAt: new Date("2031-01-01T00:00:00.000Z") }
const equalCutoff: Source = { turnId: `root-history-equal-cutoff-${suffix}`, rootTaskId: `root-history-equal-cutoff-root-${suffix}`,
  childId: `root-history-equal-cutoff-child-${suffix}`, finalItemId: `root-history-equal-cutoff-final-${suffix}`,
  sessionId: otherSessionId, userId, goal: objective, criteria, input: { goal: objective, successCriteria: criteria }, startSequence: 13,
  terminalCreatedAt: currentStartCreatedAt }
const inconsistentTerminal: Source = { turnId: `root-history-terminal-mismatch-turn-${suffix}`, rootTaskId: `root-history-terminal-mismatch-root-${suffix}`,
  childId: `root-history-terminal-mismatch-child-${suffix}`, finalItemId: `root-history-terminal-mismatch-final-${suffix}`,
  sessionId, userId, goal: objective, criteria, input: { goal: objective, successCriteria: criteria }, startSequence: 20,
  status: "completed", rootStatus: "failed" }
const streamingTerminalStep: Source = { turnId: `root-history-streaming-step-turn-${suffix}`, rootTaskId: `root-history-streaming-step-root-${suffix}`,
  childId: `root-history-streaming-step-child-${suffix}`, finalItemId: `root-history-streaming-step-final-${suffix}`, sessionId, userId,
  goal: objective, criteria, input: { goal: objective, successCriteria: criteria }, startSequence: 28, stepStatus: "streaming" }
const failedTerminalStep: Source = { turnId: `root-history-failed-step-turn-${suffix}`, rootTaskId: `root-history-failed-step-root-${suffix}`,
  childId: `root-history-failed-step-child-${suffix}`, finalItemId: `root-history-failed-step-final-${suffix}`, sessionId, userId,
  goal: objective, criteria, input: { goal: objective, successCriteria: criteria }, startSequence: 32, stepStatus: "failed" }
const missingStepReceipt: Source = { turnId: `root-history-missing-step-event-turn-${suffix}`, rootTaskId: `root-history-missing-step-event-root-${suffix}`,
  childId: `root-history-missing-step-event-child-${suffix}`, finalItemId: `root-history-missing-step-event-final-${suffix}`, sessionId, userId,
  goal: objective, criteria, input: { goal: objective, successCriteria: criteria }, startSequence: 36, stepReceipt: "missing" }
const mismatchedStepReceipt: Source = { turnId: `root-history-mismatched-step-event-turn-${suffix}`, rootTaskId: `root-history-mismatched-step-event-root-${suffix}`,
  childId: `root-history-mismatched-step-event-child-${suffix}`, finalItemId: `root-history-mismatched-step-event-final-${suffix}`, sessionId, userId,
  goal: objective, criteria, input: { goal: objective, successCriteria: criteria }, startSequence: 40, stepReceipt: "mismatched" }
const duplicateStepReceipt: Source = { turnId: `root-history-duplicate-step-event-turn-${suffix}`, rootTaskId: `root-history-duplicate-step-event-root-${suffix}`,
  childId: `root-history-duplicate-step-event-child-${suffix}`, finalItemId: `root-history-duplicate-step-event-final-${suffix}`, sessionId, userId,
  goal: objective, criteria, input: { goal: objective, successCriteria: criteria }, startSequence: 44, stepReceipt: "duplicate" }
const initialRootHistorySources: readonly Source[] = [
  ...matching, mismatched, changedCriteria, selectedJob, otherSession, crossEqualTimeHigherTurnId,
  crossWrongSource, crossWrongOrigin, archivedSource, equalCutoff, foreignScopeCorrelation, otherUser,
  searchFootprintWrongObjective, searchFootprintForeignTenant,
  inconsistentTerminal, streamingTerminalStep, failedTerminalStep, missingStepReceipt, mismatchedStepReceipt,
  duplicateStepReceipt, ...crossSessionWrongOriginFillers,
]
const duplicateWitnessFixtureScope = [
  { sessionId, turnId: currentTurnId },
  ...initialRootHistorySources.map(source => ({ sessionId: source.sessionId, turnId: source.turnId })),
  { sessionId: future.sessionId, turnId: future.turnId },
]
const duplicateWitnessFixtureTurnIds = [...new Set(duplicateWitnessFixtureScope.map(scope => scope.turnId))]
let duplicateWitnessFixtureManifestJson: string | undefined
let capturedFixtureEventIds: string[] | undefined
function duplicateWitnessFixtureManifest(): string {
  if (!duplicateWitnessFixtureManifestJson) throw new Error("Root history fixture manifest is unavailable")
  return duplicateWitnessFixtureManifestJson
}
let pool: PgPool | undefined
let lease: TurnLease

async function insertUser(id: string): Promise<void> {
  await pool!.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`, [id, `${id}@example.invalid`])
}

async function insertSession(id: string, owner: string, sequence: number): Promise<void> {
  await pool!.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "eventSequence", "updatedAt")
    VALUES ($1, $2, $3, 'running', 'test', $4, CURRENT_TIMESTAMP)`, [id, owner, objective, sequence])
}

function terminalEventKey(source: Source): string {
  const status = source.status ?? "completed"
  return status === "completed" ? `turn:${source.turnId}:event:turn-completed`
    : status === "failed" ? `turn:${source.turnId}:event:turn-failed:task_failed`
      : `turn:${source.turnId}:event:turn-interrupted`
}

type EventReceipt = Readonly<{
  id: string; sessionId: string; turnId: string; taskId: string; sequence: number
  itemId: string | null; type: string; correlationId: string; causationId: string | null; idempotencyKey: string; payload: unknown
}>

const BOUNDARY_EVENT_INSERT = `INSERT INTO "agent_events" ("id","sessionId","turnId","itemId","taskId","sequence","type","actor",
  "correlationId","causationId","idempotencyKey","payload","createdAt")`
const EVENT_OUTBOX_INSERT = `INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload")`

function eventOutboxValues(event: EventReceipt) {
  const payload = { eventId: event.id, sessionId: event.sessionId, turnId: event.turnId, taskId: event.taskId,
    itemId: event.itemId, sequence: String(event.sequence), type: event.type, actor: "orchestrator",
    correlationId: event.correlationId, causationId: event.causationId, idempotencyKey: event.idempotencyKey, payload: event.payload }
  return [`agent-outbox-${event.id}`, event.sessionId, `agent-event:${event.id}`, JSON.stringify(payload)]
}

async function insertEventOutbox(client: PoolClient, event: EventReceipt): Promise<void> {
  await client.query(`${EVENT_OUTBOX_INSERT} VALUES ($1,'agent.events',$2,$3,$4::jsonb)`, eventOutboxValues(event))
}

function boundaryEventValues(event: EventReceipt, createdAt: Date) {
  return [event.id, event.sessionId, event.turnId, event.itemId, event.taskId, event.sequence, event.type, event.correlationId,
    event.causationId, event.idempotencyKey, JSON.stringify(event.payload), createdAt]
}

async function insertBoundaryEvent(client: PoolClient, event: EventReceipt, createdAt: Date): Promise<void> {
  await client.query(`${BOUNDARY_EVENT_INSERT} VALUES ($1,$2,$3,$4,$5,$6,$7,'orchestrator',$8,$9,$10,$11::jsonb,$12)`,
    boundaryEventValues(event, createdAt))
  await insertEventOutbox(client, event)
  capturedFixtureEventIds?.push(event.id)
}

async function insertBoundaryEventBatch(
  client: PoolClient, events: readonly Readonly<{ event: EventReceipt; createdAt: Date }>[],
): Promise<void> {
  const eventValues = events.map(({ event, createdAt }) => boundaryEventValues(event, createdAt))
  const eventRows = eventValues.map((values, index) => {
    const offset = values.length * index
    return `($${offset + 1},$${offset + 2},$${offset + 3},$${offset + 4},$${offset + 5},$${offset + 6},$${offset + 7},'orchestrator',
      $${offset + 8},$${offset + 9},$${offset + 10},$${offset + 11}::jsonb,$${offset + 12})`
  })
  const inserted = await client.query(`${BOUNDARY_EVENT_INSERT} VALUES ${eventRows.join(",\n")}`, eventValues.flat())
  const outboxValues = events.map(({ event }) => eventOutboxValues(event))
  const outboxRows = outboxValues.map((values, index) => {
    const offset = values.length * index
    return `($${offset + 1},'agent.events',$${offset + 2},$${offset + 3},$${offset + 4}::jsonb)`
  })
  const enqueued = await client.query(`${EVENT_OUTBOX_INSERT} VALUES ${outboxRows.join(",\n")}`, outboxValues.flat())
  if (inserted.rowCount !== events.length || enqueued.rowCount !== events.length) throw new Error("Root history fixture boundary batch was incomplete")
  capturedFixtureEventIds?.push(...events.map(({ event }) => event.id))
}

async function insertCurrentStartBoundary(input: Readonly<{
  userId: string; sessionId: string; turnId: string; rootTaskId: string; eventId: string; goal: string; sequence: number; createdAt: Date
}> = { userId, sessionId, turnId: currentTurnId, rootTaskId: currentRootTaskId,
  eventId: `root-history-current-start-${suffix}`, goal: objective, sequence: CURRENT_START_SEQUENCE, createdAt: currentStartCreatedAt }): Promise<void> {
  const client = await pool!.connect()
  try {
    await client.query("BEGIN")
    await client.query("SELECT set_config($1,$2,true)", ["app.user_id", input.userId])
    const lock = await acquireRootTaskHistoryChronologyLock(client, input.userId)
    const event: EventReceipt = { id: input.eventId, sessionId: input.sessionId, turnId: input.turnId,
      taskId: input.rootTaskId, sequence: input.sequence, itemId: null, type: "turn.started", correlationId: input.turnId,
      causationId: null, idempotencyKey: `turn:${input.turnId}:event:turn-started`,
      payload: { goal: input.goal, taskId: input.rootTaskId, rootTaskId: input.rootTaskId } }
    await client.query(`INSERT INTO "agent_events" ("id","sessionId","turnId","itemId","taskId","sequence","type","actor","correlationId","idempotencyKey","payload","createdAt")
      VALUES ($1,$2,$3,NULL,$4,$5,$6,'orchestrator',$7,$8,$9::jsonb,$10)`,
    [event.id, input.sessionId, input.turnId, input.rootTaskId, event.sequence, event.type, event.correlationId,
      event.idempotencyKey, JSON.stringify(event.payload), input.createdAt])
    await insertEventOutbox(client, event)
    capturedFixtureEventIds?.push(event.id)
    const witness = await appendRootTaskHistoryChronologyWitness(client, { userId: input.userId, sessionId: input.sessionId,
      turnId: input.turnId, rootTaskId: input.rootTaskId, boundary: "turn_start", boundaryEventId: event.id }, lock)
    capturedFixtureEventIds?.push(witness.eventId)
    await client.query("COMMIT")
  } catch (error: unknown) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { client.release() }
}

async function insertFootprintCurrentTurn(): Promise<TurnLease> {
  const leaseExpiresAt = new Date(Date.now() + 5 * 60_000), input = objectiveIntentInput()
  await insertSession(footprintCurrentSessionId, userId, FIXTURE_EVENT_SEQUENCE)
  await pool!.query(`INSERT INTO "agent_turns" ("id","sessionId","userId","status","source","input","modelProfileSnapshot",
    "toolPolicySnapshot","budgetSnapshot","rootTaskId","leaseOwnerId","leaseExpiresAt","leaseStartedAt","leaseVersion","updatedAt")
    VALUES ($1,$2,$3,'in_progress','user',$4::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,$5,$6,$7,CURRENT_TIMESTAMP,1,CURRENT_TIMESTAMP)`,
  [footprintCurrentTurnId, footprintCurrentSessionId, userId, JSON.stringify(input), footprintCurrentRootTaskId, workerId, leaseExpiresAt])
  await pool!.query(`INSERT INTO "sub_agent_tasks" ("id","sessionId","turnId","rootTaskId","parentTaskId","path","depth","role","taskType","status","goal",
    "constraints","successCriteria","allowedActions","context","expectedOutputSchema","modelProfileSnapshot","toolPolicySnapshot","budgetSnapshot",
    "attemptCount","maxAttempts","leaseOwner","leaseExpiresAt","completedAt","updatedAt")
    VALUES ($1,$2,$3,$1,NULL,'/footprint-current',0,'orchestrator','root','running',$4,'[]'::jsonb,$5::jsonb,'[]'::jsonb,
      '{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,2,3,$6,$7,NULL,CURRENT_TIMESTAMP)`,
  [footprintCurrentRootTaskId, footprintCurrentSessionId, footprintCurrentTurnId, objective, JSON.stringify(criteria), workerId, leaseExpiresAt])
  await pool!.query(`INSERT INTO "agent_steps" ("id","sessionId","turnId","taskId","ordinal","attempt","status","inputThroughSequence","consumedInputIds","modelProfileSnapshot")
    VALUES ($1,$2,$3,$4,1,1,'streaming',0,'[]'::jsonb,'{}'::jsonb)`,
  [footprintCurrentStepId, footprintCurrentSessionId, footprintCurrentTurnId, footprintCurrentRootTaskId])
  await insertCurrentStartBoundary({ userId, sessionId: footprintCurrentSessionId, turnId: footprintCurrentTurnId,
    rootTaskId: footprintCurrentRootTaskId, eventId: `root-history-footprint-current-start-${suffix}`,
    goal: objective, sequence: CURRENT_START_SEQUENCE, createdAt: currentStartCreatedAt })
  return { turnId: footprintCurrentTurnId, sessionId: footprintCurrentSessionId, userId, ownerId: workerId,
    leaseVersion: 1, leaseStartedAt: new Date(), leaseExpiresAt }
}

async function insertScheduledCurrentTurn(input: unknown): Promise<TurnLease> {
  const leaseExpiresAt = new Date(Date.now() + 5 * 60_000)
  await pool!.query(`INSERT INTO "agent_turns" ("id","sessionId","userId","status","source","input","modelProfileSnapshot",
    "toolPolicySnapshot","budgetSnapshot","rootTaskId","leaseOwnerId","leaseExpiresAt","leaseStartedAt","leaseVersion","updatedAt")
    VALUES ($1,$2,$3,'in_progress','automation',$4::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,$5,$6,$7,CURRENT_TIMESTAMP,1,CURRENT_TIMESTAMP)`,
  [scheduledCurrentTurnId, scheduledSessionId, userId, JSON.stringify(input), scheduledCurrentRootTaskId, workerId, leaseExpiresAt])
  await pool!.query(`INSERT INTO "sub_agent_tasks" ("id","sessionId","turnId","rootTaskId","parentTaskId","path","depth","role","taskType","status","goal",
    "constraints","successCriteria","allowedActions","context","expectedOutputSchema","modelProfileSnapshot","toolPolicySnapshot","budgetSnapshot",
    "attemptCount","maxAttempts","leaseOwner","leaseExpiresAt","completedAt","updatedAt")
    VALUES ($1,$2,$3,$1,NULL,'/scheduled-current',0,'orchestrator','root','running',$4,'[]'::jsonb,$5::jsonb,'[]'::jsonb,
      '{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,1,3,$6,$7,NULL,CURRENT_TIMESTAMP)`,
  [scheduledCurrentRootTaskId, scheduledSessionId, scheduledCurrentTurnId, objective, JSON.stringify(criteria), workerId, leaseExpiresAt])
  await pool!.query(`INSERT INTO "agent_steps" ("id","sessionId","turnId","taskId","ordinal","attempt","status","inputThroughSequence","consumedInputIds","modelProfileSnapshot")
    VALUES ($1,$2,$3,$4,1,1,'streaming',0,'[]'::jsonb,'{}'::jsonb)`,
  [scheduledCurrentStepId, scheduledSessionId, scheduledCurrentTurnId, scheduledCurrentRootTaskId])
  await insertCurrentStartBoundary({ userId, sessionId: scheduledSessionId, turnId: scheduledCurrentTurnId,
    rootTaskId: scheduledCurrentRootTaskId, eventId: `root-history-scheduled-current-start-${suffix}`,
    goal: objective, sequence: CURRENT_START_SEQUENCE, createdAt: currentStartCreatedAt })
  return { turnId: scheduledCurrentTurnId, sessionId: scheduledSessionId, userId, ownerId: workerId,
    leaseVersion: 1, leaseStartedAt: new Date(), leaseExpiresAt }
}

async function insertSourceBoundaryEvents(input: Readonly<{
  source: Source; startSequence: number; terminalSequence: number; terminalItemId: string | null
  terminalType: string; correlationId: string; terminalKey: string; terminalPayload: unknown
  terminalCausationId: string | null; stepReceipts: readonly EventReceipt[]; completedReceipts: readonly EventReceipt[]
  writeTerminalWitness: boolean
  startCreatedAt: Date; terminalCreatedAt: Date
  batchBoundaryEvents?: true
}>): Promise<void> {
  const { source } = input, client = await pool!.connect()
  try {
    await client.query("BEGIN")
    await client.query("SELECT set_config($1,$2,true)", ["app.user_id", source.userId])
    const lock = await acquireRootTaskHistoryChronologyLock(client, source.userId)
    const start: EventReceipt = { id: `root-history-start-${source.turnId}`, sessionId: source.sessionId,
      turnId: source.turnId, taskId: source.rootTaskId, sequence: input.startSequence, itemId: null,
      type: "turn.started", correlationId: source.turnId, causationId: null,
      idempotencyKey: `turn:${source.turnId}:event:turn-started`,
      payload: { goal: source.goal, taskId: source.rootTaskId, rootTaskId: source.rootTaskId } }
    const terminal: EventReceipt = { id: input.terminalKey, sessionId: source.sessionId,
      turnId: source.turnId, taskId: source.rootTaskId, sequence: input.terminalSequence, itemId: input.terminalItemId,
      type: input.terminalType, correlationId: input.correlationId, causationId: input.terminalCausationId,
      idempotencyKey: input.terminalKey, payload: input.terminalPayload }
    const events = [
      { event: start, createdAt: input.startCreatedAt },
      ...input.stepReceipts.map(event => ({ event, createdAt: input.startCreatedAt })),
      ...input.completedReceipts.map(event => ({ event, createdAt: input.terminalCreatedAt })),
      { event: terminal, createdAt: input.terminalCreatedAt },
    ]
    if (input.batchBoundaryEvents) await insertBoundaryEventBatch(client, events)
    else for (const { event, createdAt } of events) await insertBoundaryEvent(client, event, createdAt)
    const startWitness = await appendRootTaskHistoryChronologyWitness(client, { userId: source.userId, sessionId: source.sessionId,
      turnId: source.turnId, rootTaskId: source.rootTaskId, boundary: "turn_start", boundaryEventId: start.id }, lock)
    capturedFixtureEventIds?.push(startWitness.eventId)
    if (input.writeTerminalWitness) {
      const terminalWitness = await appendRootTaskHistoryChronologyWitness(client, { userId: source.userId,
        sessionId: source.sessionId, turnId: source.turnId, rootTaskId: source.rootTaskId,
        boundary: "root_terminal", boundaryEventId: terminal.id }, lock)
      capturedFixtureEventIds?.push(terminalWitness.eventId)
    }
    await client.query("COMMIT")
  } catch (error: unknown) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { client.release() }
}

async function insertSource(source: Source, options: Readonly<{ batchBoundaryEvents?: true }> = {}): Promise<void> {
  const status = source.status ?? "completed"
  const rootStatus = source.rootStatus ?? status
  const terminalCreatedAt = source.terminalCreatedAt ?? new Date("2026-01-01T00:00:00.000Z")
  const startCreatedAt = new Date(terminalCreatedAt.getTime() - 1)
  const scoutEnvelope = source.searchFootprint ? { role: "scout" as const, taskType: "job_discovery",
    expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" as const }, allowedActions: ["jobs.discover"] } : undefined
  const scoutVerification = source.searchFootprint ? { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout",
    criteria: [{ id: "scout-count", check: { kind: "candidate_count_gte", minimum: 1 } }] } : undefined
  const children = [
    { id: source.childId, key: "scout", templateId: "scout", role: "scout", taskType: scoutEnvelope?.taskType ?? "scout", status: "completed" as const,
      failureReason: null, goal: "Find matching roles", successCriteria: ["Find one role"], result: source.scoutResult
        ?? (source.searchFootprint ? searchFootprintScoutResult(source.searchFootprint) : null),
      allowedActions: scoutEnvelope?.allowedActions ?? [], expectedOutputSchema: scoutEnvelope?.expectedOutputSchema ?? {} },
    ...(source.completedChildren ?? []).map(child => ({
      id: `${source.childId}-${child.key}`, key: child.key, templateId: child.templateId, role: child.role,
      taskType: child.taskType, status: "completed" as const, failureReason: null, goal: child.goal,
      successCriteria: child.successCriteria, result: child.result ?? null, allowedActions: [], expectedOutputSchema: {},
    })),
    ...(source.failureChildren ?? []).map(failure => ({
      id: `${source.childId}-${failure.key}`, key: `failure-${failure.key}`, templateId: failure.templateId,
      role: failure.role, taskType: failure.taskType, status: "failed" as const, failureReason: failure.failureReason,
      goal: `Inspect ${failure.key} prerequisites`, successCriteria: [`Complete ${failure.key} work`],
      result: { finalText: `PRIVATE_${failure.key.toUpperCase()}_RESULT` }, allowedActions: [], expectedOutputSchema: {},
    })),
  ]
  const graph = parseTaskGraphSnapshot({ schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: children.map(child => ({
    key: child.key, templateId: child.templateId, goal: child.goal, successCriteria: child.successCriteria,
    dependsOn: [], depth: 1, taskId: child.id,
    ...(child.key === "scout" && scoutEnvelope && scoutVerification ? { verificationDisposition: "typed",
      verification: scoutVerification, registeredScoutEnvelope: scoutEnvelope } : {}),
  })) })
  await pool!.query(`INSERT INTO "agent_turns" ("id", "sessionId", "userId", "status", "source", "input", "modelProfileSnapshot",
    "toolPolicySnapshot", "budgetSnapshot", "rootTaskId", "executionMode", "leaseOwnerId", "leaseExpiresAt", "leaseStartedAt", "leaseVersion", "updatedAt")
    VALUES ($1, $2, $3, $4, $5, $6::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, $7, $8, NULL, NULL, NULL, 1, CURRENT_TIMESTAMP)`,
  [source.turnId, source.sessionId, source.userId, status, source.turnSource ?? "user", JSON.stringify(source.input), source.rootTaskId,
    source.turnExecutionMode ?? null])
  await pool!.query(`INSERT INTO "sub_agent_tasks" ("id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth", "role", "taskType", "status", "goal",
    "constraints", "successCriteria", "allowedActions", "context", "expectedOutputSchema", "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot", "attemptCount", "maxAttempts", "completedAt", "updatedAt")
    VALUES ($1, $2, $3, $1, NULL, '/source', 0, 'orchestrator', 'root', $4, $5, '[]'::jsonb, $6::jsonb, '[]'::jsonb,
      '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, 3, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
  [source.rootTaskId, source.sessionId, source.turnId, rootStatus, source.goal, JSON.stringify(source.criteria)])
  for (const child of children) {
    await pool!.query(`INSERT INTO "sub_agent_tasks" ("id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth", "role", "taskType", "status", "goal",
      "constraints", "successCriteria", "allowedActions", "context", "expectedOutputSchema", "result", "failureReason",
      "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot", "attemptCount", "maxAttempts", "completedAt", "updatedAt")
      VALUES ($1, $2, $3, $4, $4, $5, 1, $6, $7, $8, $9, '[]'::jsonb, $10::jsonb, $11::jsonb,
        '{}'::jsonb, $12::jsonb, $13::jsonb, $14, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
    [child.id, source.sessionId, source.turnId, source.rootTaskId, `/source/${child.key}`, child.role, child.taskType, child.status,
      child.goal, JSON.stringify(child.successCriteria), JSON.stringify(child.allowedActions), JSON.stringify(child.expectedOutputSchema),
      child.result === null ? null : JSON.stringify(child.result), child.failureReason])
  }
  if (source.persistTaskGraph === false) {
    await pool!.query(`INSERT INTO "agent_items" ("id", "sessionId", "turnId", "taskId", "type", "status", "revision", "content", "completedAt", "updatedAt")
      VALUES ($1, $2, $3, $4, 'agent_message', 'completed', 0, '{"text":"done"}'::jsonb, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
    [source.finalItemId, source.sessionId, source.turnId, source.rootTaskId])
  } else {
    await pool!.query(`INSERT INTO "agent_items" ("id", "sessionId", "turnId", "taskId", "type", "status", "revision", "content", "completedAt", "updatedAt")
      VALUES ($1, $2, $3, $4, 'task_graph', 'completed', 1, $5::jsonb, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
        ($6, $2, $3, $4, 'agent_message', 'completed', 0, '{"text":"done"}'::jsonb, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
    [taskGraphItemId(source.rootTaskId), source.sessionId, source.turnId, source.rootTaskId, JSON.stringify(graph), source.finalItemId])
  }
  const startSequence = source.startSequence * SOURCE_SEQUENCE_STRIDE
  const duplicateStepReceipt = source.stepReceipt === "duplicate"
  const itemStartedOffset = duplicateStepReceipt ? 3 : 2
  const itemCompletedOffset = duplicateStepReceipt ? 4 : 3
  const terminalOffset = status === "completed" ? (duplicateStepReceipt ? 5 : 4) : 2
  const terminalSequence = startSequence + terminalOffset
  const terminalType = status === "completed" ? "turn.completed" : status === "failed" ? "turn.failed" : "turn.interrupted"
  const terminalItemId = status === "completed" ? source.finalItemId : null
  const sourceStepId = `source-step-${source.turnId}`
  const stepReceipts: EventReceipt[] = []
  if (status === "completed") {
    await pool!.query(`INSERT INTO "agent_steps" ("id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "status", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot")
      VALUES ($1, $2, $3, $4, 1, 1, $5, 0, '[]'::jsonb, '{}'::jsonb)`,
    [sourceStepId, source.sessionId, source.turnId, source.rootTaskId, source.stepStatus ?? "completed"])
    await pool!.query(`UPDATE "agent_items" SET "stepId"=$1,"phase"='final_answer',"revision"=1
      WHERE "id"=$2 AND "sessionId"=$3 AND "turnId"=$4 AND "taskId"=$5 AND "type"='agent_message'`,
    [sourceStepId, source.finalItemId, source.sessionId, source.turnId, source.rootTaskId])
    if (source.stepReceipt !== "missing") {
      const count = source.stepReceipt === "duplicate" ? 2 : 1
      for (let index = 0; index < count; index += 1) {
        const stepPayload = { stepId: sourceStepId, status: source.stepReceipt === "mismatched" ? "failed" : "completed", taskId: source.rootTaskId }
        const key = `turn:${source.turnId}:event:step-completed:${sourceStepId}${index ? `:duplicate-${index}` : ""}`
        stepReceipts.push({ id: `root-history-step-completed-${index}-${source.turnId}`, sessionId: source.sessionId,
          turnId: source.turnId, taskId: source.rootTaskId, sequence: startSequence + (duplicateStepReceipt && index === 1 ? 2 : 1 + index),
          itemId: null, type: "step.completed", correlationId: sourceStepId, causationId: null,
          idempotencyKey: key, payload: stepPayload })
      }
    }
  }
  const correlationId = status === "completed" ? (source.correlationTargetId ?? sourceStepId) : source.turnId
  const errorCode = status === "failed" ? "task_failed" : status === "interrupted" ? "interrupted" : undefined
  const terminalKey = terminalEventKey(source)
  const terminalPayload = status === "completed" ? { turnId: source.turnId, taskId: source.rootTaskId, finalItemId: source.finalItemId,
    usage: { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 } }
    : status === "failed" ? { turnId: source.turnId, taskId: source.rootTaskId, errorCode, finalItemId: null }
      : { turnId: source.turnId, taskId: source.rootTaskId, errorCode }
  const startEventId = `root-history-start-${source.turnId}`
  const itemStartedId = `turn:${source.turnId}:event:item-started:${source.finalItemId}`
  const itemCompletedId = `turn:${source.turnId}:event:final-completed:${source.finalItemId}:1`
  const completedReceipts: EventReceipt[] = status === "completed" ? [
    { id: itemStartedId, sessionId: source.sessionId, turnId: source.turnId, taskId: source.rootTaskId,
      sequence: startSequence + itemStartedOffset, itemId: source.finalItemId, type: "item.started",
      correlationId: sourceStepId, causationId: stepReceipts[0]?.id ?? startEventId, idempotencyKey: itemStartedId,
      payload: { itemId: source.finalItemId, type: "agent_message", phase: "final_answer" } },
    { id: itemCompletedId, sessionId: source.sessionId, turnId: source.turnId, taskId: source.rootTaskId,
      sequence: startSequence + itemCompletedOffset, itemId: source.finalItemId, type: "item.completed",
      correlationId: source.finalItemId, causationId: itemStartedId, idempotencyKey: itemCompletedId,
      payload: { itemId: source.finalItemId, status: "completed", content: { text: "done" } } },
  ] : []
  const terminalCausationId = completedReceipts[completedReceipts.length - 1]?.id ?? null
  // Keep malformed completed rows as rejection fixtures without fabricating witnesses for invalid receipts.
  const writeTerminalWitness = status !== "completed"
    || ((source.stepStatus === undefined || source.stepStatus === "completed")
      && (source.correlationTargetId === undefined || source.correlationTargetId === sourceStepId))
  await insertSourceBoundaryEvents({ source, startSequence, terminalSequence, terminalItemId,
    terminalType, correlationId, terminalKey, terminalPayload, terminalCausationId, stepReceipts, completedReceipts, writeTerminalWitness,
    startCreatedAt, terminalCreatedAt, ...options })
}

async function insertSourcesInBoundedBatches(
  sources: readonly Source[], options: Readonly<{ batchBoundaryEvents?: true }> = {},
): Promise<void> {
  for (let offset = 0; offset < sources.length; offset += ROOT_HISTORY_FIXTURE_SEED_BATCH_SIZE) {
    const batch = sources.slice(offset, offset + ROOT_HISTORY_FIXTURE_SEED_BATCH_SIZE)
    const settled = await Promise.allSettled(batch.map(source => insertSource(source, options)))
    for (const result of settled) {
      if (result.status === "rejected") throw result.reason
    }
  }
}

async function projectSources(
  sources: readonly Source[], options: Readonly<{ reuseTenantScope?: true }> = {},
): Promise<void> {
  const client = await pool!.connect()
  try {
    await client.query("BEGIN")
    let scopedUserId: string | undefined
    for (const source of sources) {
      if (!options.reuseTenantScope || scopedUserId !== source.userId) {
        await client.query("SELECT set_config($1,$2,true)", ["app.user_id", source.userId])
        scopedUserId = source.userId
      }
      const identity = { userId: source.userId, sessionId: source.sessionId, turnId: source.turnId, rootTaskId: source.rootTaskId }
      const objectiveProjected = await updateRootObjectiveHistoryProjection(client, identity)
      if (!objectiveProjected) throw new Error(`Objective-history projection failed for ${source.turnId}`)
      const terminalProjected = await updateRootObjectiveHistoryProjection(client, identity,
        { terminalEventId: terminalEventKey(source) })
      if (!terminalProjected) throw new Error(`Objective-history terminal projection failed for ${source.turnId}`)
    }
    await client.query("COMMIT")
  } catch (error: unknown) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

async function deleteSourceFixtures(sources: readonly Pick<Source, "sessionId" | "turnId">[]): Promise<void> {
  if (!sources.length) return
  const client = await pool!.connect(), turnIdsBySession = new Map<string, string[]>()
  for (const source of sources) {
    const turnIds = turnIdsBySession.get(source.sessionId) ?? []
    turnIds.push(source.turnId)
    turnIdsBySession.set(source.sessionId, turnIds)
  }
  try {
    await client.query("BEGIN")
    for (const [fixtureSessionId, turnIds] of turnIdsBySession) {
      await client.query(`DELETE FROM "agent_outbox" WHERE "aggregateId"=$1 AND "payload"->>'turnId'=ANY($2::text[])`, [fixtureSessionId, turnIds])
      await client.query(`DELETE FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = ANY($2::text[])`, [fixtureSessionId, turnIds])
      await client.query(`DELETE FROM "agent_items" WHERE "sessionId" = $1 AND "turnId" = ANY($2::text[])`, [fixtureSessionId, turnIds])
      await client.query(`DELETE FROM "agent_steps" WHERE "sessionId" = $1 AND "turnId" = ANY($2::text[])`, [fixtureSessionId, turnIds])
      await client.query(`DELETE FROM "sub_agent_tasks" WHERE "sessionId" = $1 AND "turnId" = ANY($2::text[])
        AND "parentTaskId" IS NOT NULL`, [fixtureSessionId, turnIds])
      await client.query(`DELETE FROM "sub_agent_tasks" WHERE "sessionId" = $1 AND "turnId" = ANY($2::text[])
        AND "parentTaskId" IS NULL`, [fixtureSessionId, turnIds])
      await client.query(`DELETE FROM "agent_turns" WHERE "sessionId" = $1 AND "id" = ANY($2::text[])`, [fixtureSessionId, turnIds])
    }
    await client.query("COMMIT")
  } catch (error: unknown) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { client.release() }
}

async function setObjectiveHistoryIndexReady(ready: boolean): Promise<void> {
  const result = await pool!.query(`INSERT INTO "agent_objective_history_index_readiness" ("indexName", "semanticsVersion", "isReady")
    VALUES ($2, $3, $1) ON CONFLICT ("indexName", "semanticsVersion")
    DO UPDATE SET "isReady" = $1, "updatedAt" = CURRENT_TIMESTAMP`,
  [ready, "agent_turns_objective_history", OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION])
  if (result.rowCount !== 1) throw new Error("Objective-history readiness row could not be written")
}

async function updateCurrentTurn(source: string, input: unknown): Promise<void> {
  await pool!.query(`UPDATE "agent_turns" SET "source" = $2, "input" = $3::jsonb WHERE "id" = $1 AND "sessionId" = $4`,
    [currentTurnId, source, JSON.stringify(input), sessionId])
}

async function updateScheduledCurrentTurn(input: unknown): Promise<void> {
  await pool!.query(`UPDATE "agent_turns" SET "input" = $2::jsonb WHERE "id" = $1 AND "sessionId" = $3`,
    [scheduledCurrentTurnId, JSON.stringify(input), scheduledSessionId])
}

async function updateTurnInputJson(turnId: string, inputJson: string): Promise<void> {
  await pool!.query(`UPDATE "agent_turns" SET "input" = $2::jsonb WHERE "id" = $1`, [turnId, inputJson])
}

async function withObjectiveHistoryIndexReady<T>(run: () => Promise<T>): Promise<T> {
  await setObjectiveHistoryIndexReady(true)
  try {
    return await run()
  } finally {
    await setObjectiveHistoryIndexReady(false)
  }
}

describePg("direct Root-task history PostgreSQL source validation", () => {
  beforeAll(async () => {
    pool = new PgPool({ connectionString: databaseUrl!, max: 2 })
    lease = { turnId: currentTurnId, sessionId, userId, ownerId: workerId, leaseVersion: 1,
      leaseStartedAt: new Date(), leaseExpiresAt: new Date(Date.now() + 5 * 60_000) }
    await insertUser(userId)
    await insertUser(otherUserId)
    await insertSession(sessionId, userId, FIXTURE_EVENT_SEQUENCE)
    await insertSession(otherSessionId, userId, FIXTURE_EVENT_SEQUENCE)
    await insertSession(foreignSessionId, otherUserId, FIXTURE_EVENT_SEQUENCE)
    await insertSession(archivedSessionId, userId, FIXTURE_EVENT_SEQUENCE)
    await pool.query(`UPDATE "agent_sessions" SET "status" = 'archived' WHERE "id" = $1`, [archivedSessionId])
    const fixtureEventIds: string[] = []
    capturedFixtureEventIds = fixtureEventIds
    try {
      for (const source of initialRootHistorySources) await insertSource(source)
      const input = { goal: objective, successCriteria: criteria }
      await pool.query(`INSERT INTO "agent_turns" ("id", "sessionId", "userId", "status", "source", "input", "modelProfileSnapshot",
        "toolPolicySnapshot", "budgetSnapshot", "rootTaskId", "leaseOwnerId", "leaseExpiresAt", "leaseStartedAt", "leaseVersion", "updatedAt")
        VALUES ($1, $2, $3, 'in_progress', 'user', $4::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, $5, $6,
          CURRENT_TIMESTAMP + INTERVAL '5 minutes', CURRENT_TIMESTAMP, 1, CURRENT_TIMESTAMP)`,
      [currentTurnId, sessionId, userId, JSON.stringify(input), currentRootTaskId, workerId])
      await pool.query(`INSERT INTO "sub_agent_tasks" ("id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth", "role", "taskType", "status", "goal",
        "constraints", "successCriteria", "allowedActions", "context", "expectedOutputSchema", "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot", "attemptCount", "maxAttempts", "leaseOwner", "leaseExpiresAt", "completedAt", "updatedAt")
        VALUES ($1, $2, $3, $1, NULL, '/current', 0, 'orchestrator', 'root', 'running', $4, '[]'::jsonb, $5::jsonb,
          '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 2, 3, $6, CURRENT_TIMESTAMP + INTERVAL '5 minutes', NULL, CURRENT_TIMESTAMP)`,
      [currentRootTaskId, sessionId, currentTurnId, objective, JSON.stringify(criteria), workerId])
      await pool.query(`INSERT INTO "agent_steps" ("id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "status", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot")
        VALUES ($1, $2, $3, $4, 1, 1, 'streaming', 0, '[]'::jsonb, '{}'::jsonb)`,
      [currentStepId, sessionId, currentTurnId, currentRootTaskId])
      await insertCurrentStartBoundary()
      await insertSource(future)
      await projectSources([...matching, otherSession, crossEqualTimeHigherTurnId, crossWrongOrigin, equalCutoff, future,
        ...crossSessionWrongOriginFillers, searchFootprintWrongObjective, searchFootprintForeignTenant])
    } finally { capturedFixtureEventIds = undefined }
    const fixtureEvents = await pool.query<{ id: string }>(
      `SELECT "id" FROM public."agent_events" WHERE "id" = ANY($1::text[])`, [fixtureEventIds])
    expect(fixtureEventIds.length).toBeGreaterThan(0)
    expect(new Set(fixtureEventIds).size).toBe(fixtureEventIds.length)
    expect(fixtureEvents.rows).toHaveLength(fixtureEventIds.length)
    expect(new Set(fixtureEvents.rows.map(event => event.id))).toEqual(new Set(fixtureEventIds))
    duplicateWitnessFixtureManifestJson = JSON.stringify({
      sessions: [...new Set(duplicateWitnessFixtureScope.map(scope => scope.sessionId))],
      turns: duplicateWitnessFixtureTurnIds,
      rootTasks: [
        ...new Set([currentRootTaskId, ...initialRootHistorySources.map(source => source.rootTaskId), future.rootTaskId]),
      ],
      events: fixtureEventIds,
    })
  })

  afterAll(async () => {
    if (pool) {
      await setObjectiveHistoryIndexReady(false).catch(() => undefined)
      await pool.query(`DELETE FROM "agent_outbox" WHERE "aggregateId" = ANY($1::text[])`,
        [[sessionId, otherSessionId, scheduledSessionId, foreignSessionId, archivedSessionId, footprintCurrentSessionId]]).catch(() => undefined)
      await pool.query(`DELETE FROM "User" WHERE "id" = ANY($1::text[])`, [[userId, otherUserId]]).catch(() => undefined)
      await pool.end()
    }
  })

  it("projects only bounded prior same-tenant objective Scout criteria through PostgreSQL", async () => {
    const currentFixture = { sessionId: footprintCurrentSessionId, turnId: footprintCurrentTurnId }
    const extraSources = [searchFootprintWrongVersion, searchFootprintExtraIntent, searchFootprintWrongSource,
      searchFootprintScalarTopIntent, searchFootprintScalarNestedIntent]
    let targetCreated = false
    try {
      const historicalSources = [searchFootprintMatch, ...extraSources]
      for (const source of historicalSources) await insertSource(source)
      await projectSources(historicalSources)
      const footprintLease = await insertFootprintCurrentTurn()
      targetCreated = true
      // Give the future fixture a real post-boundary XID; timestamps alone do not make it future.
      await insertSource(searchFootprintFuture)
      await projectSources([searchFootprintFuture])
      const input: DirectRootTaskHistorySearchFootprintLoadInput = { lease: footprintLease, rootTaskId: footprintCurrentRootTaskId,
        rootAttemptCount: 2, stepId: footprintCurrentStepId, now: new Date(), searchFootprintReadAllowed: true }
      const consentOff = await createPgDirectRootTaskHistoryStore(pool!).loadSearchFootprints({ ...input, searchFootprintReadAllowed: false })
      expect(consentOff).toEqual({ roles: [], locations: [], atsSources: [] })

      await updateTurnInputJson(footprintCurrentTurnId, JSON.stringify({ ...objectiveIntentInput(),
        intent: { ...OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, version: 2 } }))
      const invalidTargetQueries: string[] = []
      const invalidTargetStore = createPgDirectRootTaskHistoryStore(observeQueries(pool!, async sql => { invalidTargetQueries.push(sql) }))
      await expect(invalidTargetStore.loadSearchFootprints(input)).resolves.toEqual({ roles: [], locations: [], atsSources: [] })
      expect(invalidTargetQueries.some(sql => sql.includes("WITH terminal_window AS MATERIALIZED"))).toBe(false)
      await updateTurnInputJson(footprintCurrentTurnId, JSON.stringify(objectiveIntentInput()))

      const sourceQueries: string[] = []
      const store = createPgDirectRootTaskHistoryStore(observeQueries(pool!, async sql => { sourceQueries.push(sql) }))
      const footprint = await store.loadSearchFootprints(input)
      expect(footprint).toEqual({ roles: ["Backend Engineer"], locations: ["Dublin"], atsSources: ["lever"] })
      expect(JSON.stringify(footprint)).not.toMatch(/root-history-footprint|Foreign Objective Role|Foreign Tenant Role|Future Role|Wrong Version Role|Extra Intent Role|Wrong Source Role|Scalar Top Intent Role|Scalar Nested Intent Role|Berlin|Cork|Oslo|Prague|Paris|London|Rome|Madrid|pageSize|hasCursor|candidateCount|providerFailures|materializationFailures/)
      const sourceWindow = sourceQueries.find(sql => sql.includes("WITH terminal_window AS MATERIALIZED")) ?? ""
      expect(sourceWindow).toContain("'objective_task_graph_execution'")
      expect(sourceWindow).toContain('turn."source" IS DISTINCT FROM \'user\'')
      expect(sourceWindow).not.toContain("'interactive_discovery_shortlist'")

      const client = await pool!.connect()
      try {
        await client.query("BEGIN")
        await client.query("SELECT set_config($1,$2,true)", ["app.user_id", otherUserId])
        await expect(store.loadSearchFootprintsWithClient(client, input)).rejects.toThrow("root_task_history_scope_mismatch")
      } finally {
        await client.query("ROLLBACK").catch(() => undefined)
        client.release()
      }
    } finally {
      try {
        if (targetCreated) await updateTurnInputJson(footprintCurrentTurnId, JSON.stringify(objectiveIntentInput())).catch(() => undefined)
        await deleteSourceFixtures([searchFootprintMatch, ...extraSources, searchFootprintFuture, currentFixture])
      } finally {
        await pool!.query(`DELETE FROM "agent_sessions" WHERE "id" = $1 AND "userId" = $2`, [footprintCurrentSessionId, userId])
      }
    }
  }, 60_000)

  it("returns same-user/session Roots with the exact canonical objective and a distinct source Root ID", async () => {
    const input: DirectRootTaskHistoryLoadInput = { lease, rootTaskId: currentRootTaskId,
      rootAttemptCount: 2, stepId: currentStepId, now: new Date() }
    const history = await createPgDirectRootTaskHistoryStore(pool!).load(input)

    expect(history.map(item => item.sourceTurnId)).toEqual([matching[1]!.turnId, matching[0]!.turnId])
    expect(history.map(item => item.sourceRootTaskId)).toEqual([matching[1]!.rootTaskId, matching[0]!.rootTaskId])
    expect(history.map(item => item.terminalSequence)).toEqual([32n, 10n])
    expect(history.map(item => item.taskGraph.nodes.length)).toEqual([4, 1])
    expect(history[0]?.nodeLessons?.map(lesson => lesson?.executionFailureCategory)).toEqual([
      undefined, "execution_setup_unavailable", "resume_state_unavailable", "structured_output_invalid",
    ])
    expect(history[0]?.nodeLessons?.slice(1).every(lesson => lesson?.criterionFailures.length === 0
      && lesson.successfulRepairs === undefined)).toBe(true)
    const projectedHistory = projectRootTaskHistory(history)
    expect(projectedHistory?.content).toMatchObject({ kind: "root_task_history", advisoryOnly: true, notCurrentEvidence: true })
    const projectedTurns = (projectedHistory?.content as { turns: Array<{ nodes: readonly unknown[] }> } | undefined)?.turns
    expect(projectedTurns).toHaveLength(2)
    expect(projectedTurns?.[0]?.nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ lesson: expect.objectContaining({ executionFailureCategory: "execution_setup_unavailable" }) }),
      expect.objectContaining({ lesson: expect.objectContaining({ executionFailureCategory: "resume_state_unavailable" }) }),
      expect.objectContaining({ lesson: expect.objectContaining({ executionFailureCategory: "structured_output_invalid" }) }),
    ]))
    expect(JSON.stringify(projectedHistory)).not.toMatch(/selected_job_context_unavailable|child_resume_unavailable|invalid_structured_result|PRIVATE_(SETUP|RESUME|OUTPUT|FOREIGN-SESSION|FOREIGN-USER)_RESULT/)
    expect(history.some(item => item.sourceTurnId === matching[0]!.turnId)).toBe(true)
    expect(history.some(item => [mismatched.turnId, changedCriteria.turnId, selectedJob.turnId,
      otherSession.turnId, foreignScopeCorrelation.turnId, otherUser.turnId, future.turnId, inconsistentTerminal.turnId,
      streamingTerminalStep.turnId, failedTerminalStep.turnId, missingStepReceipt.turnId, mismatchedStepReceipt.turnId,
      duplicateStepReceipt.turnId].includes(item.sourceTurnId))).toBe(false)
  })

  it("filters roots without their exact TaskGraph item before the raw and graph-load bounds", async () => {
    const graphless: Source[] = Array.from({ length: 8 }, (_, index): Source => ({
      turnId: `root-history-graphless-turn-${index}-${suffix}`,
      rootTaskId: `root-history-graphless-root-${index}-${suffix}`,
      childId: `root-history-graphless-child-${index}-${suffix}`,
      finalItemId: `root-history-graphless-final-${index}-${suffix}`,
      sessionId, userId, goal: objective, criteria, input: { goal: objective, successCriteria: criteria },
      startSequence: 1_000 + index * 8, persistTaskGraph: false,
    }))
    try {
      for (const source of graphless) await insertSource(source)

      const pageTurnIds: string[] = [], graphLoads: string[] = []
      const observed = observeQueries(pool!, async (sql, values, rows) => {
        if (sql.includes("WITH terminal_window AS MATERIALIZED (")) {
          pageTurnIds.push(...queryRecords(rows).filter(row => row.isPageWatermark === false && typeof row.turnId === "string")
            .map(row => row.turnId as string))
        }
        if (sql.includes('FROM "agent_items" AS item')) graphLoads.push(String(values?.[2]))
      })
      const input: DirectRootTaskHistoryLoadInput = { lease, rootTaskId: currentRootTaskId,
        rootAttemptCount: 2, stepId: currentStepId, now: new Date() }
      const history = await createPgDirectRootTaskHistoryStore(observed).load(input)

      expect(pageTurnIds.some(turnId => graphless.some(source => source.turnId === turnId))).toBe(false)
      expect(graphLoads).toEqual([matching[1]!.turnId, matching[0]!.turnId])
      expect(history.map(item => item.sourceTurnId)).toEqual([matching[1]!.turnId, matching[0]!.turnId])
    } finally {
      await deleteSourceFixtures(graphless)
    }
  }, 60_000)

  it("advances an empty strict-validation page and finds valid same-session history after 64 raw rows", async () => {
    const invalidSources = strictInvalidStepReceiptSources("page-invalid-first-window", 64, 400)
    try {
      for (const source of invalidSources) await insertSource(source)

      const pageQueries: string[] = [], pageRawCounts: number[] = [], pageTurnIds: string[] = [], pageObservations: SameSessionPageObservation[] = [], graphLoads: string[] = []
      const observed = observeQueries(pool!, async (sql, values, rows) => {
        if (sql.includes("WITH terminal_window AS MATERIALIZED (")) {
          pageQueries.push(sql)
          const records = queryRecords(rows)
          const observation = sameSessionPageObservation(rows)
          if (observation) pageObservations.push(observation)
          const metadata = records.find(row => typeof row.pageRawRowCount === "number")
          if (typeof metadata?.pageRawRowCount === "number") pageRawCounts.push(metadata.pageRawRowCount)
          pageTurnIds.push(...records.filter(row => row.isPageWatermark === false && typeof row.turnId === "string")
            .map(row => row.turnId as string))
        }
        if (sql.includes('FROM "agent_items" AS item')) graphLoads.push(String(values?.[2]))
      })
      const input: DirectRootTaskHistoryLoadInput = { lease, rootTaskId: currentRootTaskId,
        rootAttemptCount: 2, stepId: currentStepId, now: new Date() }
      const history = await createPgDirectRootTaskHistoryStore(observed).load(input)

      expect(pageQueries).toHaveLength(2)
      expect(pageRawCounts[0]).toBe(64)
      expect(pageTurnIds.slice(0, 64)).toEqual([...invalidSources].reverse().map(source => source.turnId))
      expect(pageObservations).toHaveLength(2)
      // The first raw page consists entirely of fixture rows that survive every outer join.
      expect(pageObservations[0]?.rawRowCount).toBe(64)
      expect(pageObservations[0]?.candidates).toHaveLength(64)
      expect(pageObservations[0]?.cursor).toEqual(pageObservations[0]?.candidates[63])
      expect(pageObservations[1]!.rawRowCount).toBeGreaterThan(0)
      expect(pageObservations[1]!.rawRowCount).toBeLessThanOrEqual(64)
      expect(history.map(item => item.sourceTurnId)).toEqual([matching[1]!.turnId, matching[0]!.turnId])
      expect(graphLoads).toEqual([matching[1]!.turnId, matching[0]!.turnId])
      expect(graphLoads.some(turnId => invalidSources.some(source => source.turnId === turnId))).toBe(false)
    } finally {
      await deleteSourceFixtures(invalidSources)
    }
  }, 60_000)

  it("exhausts the same-session raw budget without starving the independent cross-session lane", async () => {
    const invalidSources = strictInvalidStepReceiptSources("page-invalid-same-lane-budget", 128, 500)
    try {
      for (const source of invalidSources) await insertSource(source)

      let sameSessionPages = 0, crossSessionPages = 0
      const sameSessionRawCounts: number[] = [], sameSessionTurnIds: string[] = [], sameSessionObservations: SameSessionPageObservation[] = [], graphLoads: string[] = []
      const observed = observeQueries(pool!, async (sql, values, rows) => {
        if (sql.includes("WITH terminal_window AS MATERIALIZED (")) {
          const records = queryRecords(rows)
          const metadata = records.find(row => typeof row.pageRawRowCount === "number")
          if (sql.includes('event."sessionId" <> $1')) crossSessionPages += 1
          else {
            sameSessionPages += 1
            const observation = sameSessionPageObservation(rows)
            if (observation) sameSessionObservations.push(observation)
            if (typeof metadata?.pageRawRowCount === "number") sameSessionRawCounts.push(metadata.pageRawRowCount)
            sameSessionTurnIds.push(...records.filter(row => row.isPageWatermark === false && typeof row.turnId === "string")
              .map(row => row.turnId as string))
          }
        }
        if (sql.includes('FROM "agent_items" AS item')) graphLoads.push(String(values?.[2]))
      })
      const input: DirectRootTaskHistoryLoadInput = { lease, rootTaskId: currentRootTaskId,
        rootAttemptCount: 2, stepId: currentStepId, now: new Date(), crossSessionRootTaskHistoryEnabled: true }
      const history = await createPgDirectRootTaskHistoryStore(observed).load(input)

      expect(sameSessionPages).toBe(2)
      expect(crossSessionPages).toBe(1)
      expect(sameSessionRawCounts).toEqual([64, 64])
      expect(sameSessionTurnIds).toEqual([...invalidSources].reverse().map(source => source.turnId))
      expect(sameSessionObservations).toHaveLength(2)
      // Both full pages consist entirely of fixture rows that survive every outer join.
      for (const page of sameSessionObservations) {
        expect(page.rawRowCount).toBe(64)
        expect(page.candidates).toHaveLength(64)
        expect(page.cursor).toEqual(page.candidates[63])
      }
      expect(history.map(item => item.sourceTurnId)).toEqual([
        equalCutoff.turnId, crossEqualTimeHigherTurnId.turnId, otherSession.turnId,
      ])
      expect(graphLoads).toEqual(history.map(item => item.sourceTurnId))
      expect(graphLoads.some(turnId => invalidSources.some(source => source.turnId === turnId))).toBe(false)
    } finally {
      await deleteSourceFixtures(invalidSources)
    }
  }, 60_000)

  it("uses UTF-8 C-collation order for same-xid cross-session cursor pages", async () => {
    const client = await pool!.connect()
    try {
      const encoding = await client.query<{ server_encoding: string }>("SHOW server_encoding")
      expect(encoding.rows[0]?.server_encoding).toBe("UTF8")

      const astralId = "\u{10000}", bmpId = "\uFFFF"
      expect(astralId < bmpId).toBe(true)
      expect(Buffer.compare(Buffer.from(astralId, "utf8"), Buffer.from(bmpId, "utf8"))).toBeGreaterThan(0)
      const input: RootTaskHistoryCrossSessionWindowInput = {
        currentSessionId: "unicode-current-session", userId: "unicode-owner", currentTurnId: "unicode-current-turn",
        currentStartXid8: "99", scheduledCriteria: null, objectiveDigest: "unicode-objective",
        semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, canonicalOrigin: '["user","none"]', limit: 1,
      }
      // Keep the builder's page/watermark CTEs intact and feed them synthetic rows through a query-level source CTE.
      const synthetic = `SELECT 'event-astral'::text AS "terminalEventId", 'unicode-session'::text AS "sessionId",
          U&'\\+010000'::text AS "turnId", 'root-astral'::text AS "taskId", 1::bigint AS "sequence",
          'witness-astral'::text AS "terminalWitnessEventId", '8'::text AS "terminalWitnessXid8", 1::bigint AS "terminalWitnessCount"
        UNION ALL
        SELECT 'event-bmp'::text, 'unicode-session'::text, U&'\\FFFF'::text, 'root-bmp'::text, 1::bigint,
          'witness-bmp'::text, '8'::text, 1::bigint`
      const readPage = async (afterCursor?: RootTaskHistoryCrossSessionWindowInput["afterCursor"]) => {
        const query = buildRootTaskHistoryCrossSessionWindow({ ...input, ...(afterCursor ? { afterCursor } : {}) })
        const pageStart = query.sql.indexOf("), page AS MATERIALIZED (")
        expect(pageStart).toBeGreaterThan(0)
        // The synthetic eligible source omits the builder's eight eligibility parameters; rebase the remaining page slots.
        const pageCtes = query.sql.slice(pageStart + 2).replace(/\$(\d+)/g, (_placeholder, slot: string) => `$${Number(slot) - 8}`)
        const sql = `WITH eligible_candidates AS MATERIALIZED (${synthetic}),${pageCtes}`
        const result = await client.query<Record<string, unknown>>(sql, [...query.values.slice(8)])
        const pageRows = result.rows.filter(row => row.isPageWatermark !== true)
        const watermarks = result.rows.filter(row => row.isPageWatermark === true)
        expect(watermarks).toHaveLength(1)
        return { pageRows, watermark: watermarks[0] }
      }

      const first = await readPage()
      expect(first.pageRows.map(row => row.turnId)).toEqual([astralId])
      expect(first.watermark?.pageRawRowCount).toBe(1)
      const firstCursor = {
        xid8: String(first.watermark?.pageCursorXid8), turnId: String(first.watermark?.pageCursorTurnId),
        terminalEventId: String(first.watermark?.pageCursorTerminalEventId),
        witnessEventId: String(first.watermark?.pageCursorWitnessEventId),
      }
      const second = await readPage(firstCursor)
      expect(second.pageRows.map(row => row.turnId)).toEqual([bmpId])
      expect(second.watermark?.pageRawRowCount).toBe(1)
      const exhausted = await readPage({
        xid8: String(second.watermark?.pageCursorXid8), turnId: String(second.watermark?.pageCursorTurnId),
        terminalEventId: String(second.watermark?.pageCursorTerminalEventId),
        witnessEventId: String(second.watermark?.pageCursorWitnessEventId),
      })
      expect(exhausted.pageRows).toEqual([])
      expect(exhausted.watermark?.pageRawRowCount).toBe(0)
      expect(exhausted.watermark?.pageCursorXid8).toBeNull()
    } finally {
      client.release()
    }
  }, 60_000)

  it("keeps full cross-session witness multiplicity across keyset pages without weakening table constraints", async () => {
    const budget = { count: 0 }
    for (let index = 0; index < MAX_ROOT_HISTORY_DIAGNOSTIC_EVENTS; index += 1) {
      reserveRootHistoryDiagnosticEvent(budget, "start", "wrapped_other_query")
    }
    expect(budget.count).toBe(MAX_ROOT_HISTORY_DIAGNOSTIC_EVENTS - ROOT_HISTORY_DIAGNOSTIC_TERMINAL_RESERVE)
    expect(reserveRootHistoryDiagnosticEvent(budget, "pass", "wrapped_store_load")).toBe(true)
    expect(reserveRootHistoryDiagnosticEvent(budget, "near_timeout", "wrapped_other_query")).toBe(true)
    for (let index = 0; index < 3; index += 1) {
      expect(reserveRootHistoryDiagnosticEvent(budget, "failure", "wrapped_other_query")).toBe(true)
    }
    expect(budget.count).toBe(MAX_ROOT_HISTORY_DIAGNOSTIC_EVENTS)
    expect(reserveRootHistoryDiagnosticEvent(budget, "failure", "wrapped_other_query")).toBe(false)

    const input: DirectRootTaskHistoryLoadInput = { lease, rootTaskId: currentRootTaskId,
      rootAttemptCount: 2, stepId: currentStepId, now: new Date(), crossSessionRootTaskHistoryEnabled: true }
    expect(duplicateWitnessFixtureScope).toEqual([
      { sessionId, turnId: currentTurnId },
      ...initialRootHistorySources.map(source => ({ sessionId: source.sessionId, turnId: source.turnId })),
      { sessionId: future.sessionId, turnId: future.turnId },
    ])
    expect(duplicateWitnessFixtureScope).toHaveLength(initialRootHistorySources.length + 2)
    expect([...new Set(duplicateWitnessFixtureScope.map(scope => scope.sessionId))].sort()).toEqual(
      [archivedSessionId, foreignSessionId, otherSessionId, sessionId].sort())
    expect(duplicateWitnessFixtureScope).toEqual(expect.arrayContaining([
      { sessionId: otherSessionId, turnId: equalCutoff.turnId },
      { sessionId: otherSessionId, turnId: otherSession.turnId },
      { sessionId: otherSessionId, turnId: crossEqualTimeHigherTurnId.turnId },
      { sessionId: otherSessionId, turnId: crossWrongOrigin.turnId },
      { sessionId: otherSessionId, turnId: crossWrongSource.turnId },
      { sessionId: archivedSessionId, turnId: archivedSource.turnId },
      { sessionId: foreignSessionId, turnId: otherUser.turnId },
      { sessionId, turnId: foreignScopeCorrelation.turnId },
      ...crossSessionWrongOriginFillers.map(source => ({ sessionId: source.sessionId, turnId: source.turnId })),
    ]))
    expect(duplicateWitnessFixtureScope).not.toContainEqual({ sessionId: scheduledSessionId, turnId: scheduledCurrentTurnId })

    let diagnosticPool: PgPool | undefined
    let activeClientCancel: (() => void) | undefined
    let baseWitnessId: string | undefined
    let activeStage: RootHistoryDiagnosticStage = "manual_pool_connect"
    let failureStage: RootHistoryDiagnosticStage | undefined
    let failureKind: RootHistoryDiagnosticFailure | undefined
    const timeoutDiagnostic = setTimeout(() => {
      writeRootHistoryDiagnostic("near_timeout", activeStage)
      activeClientCancel?.()
    }, 50_000)
    const runStage = async <T>(stage: RootHistoryDiagnosticStage, run: () => Promise<T>): Promise<T> => {
      activeStage = stage
      writeRootHistoryDiagnostic("start", stage)
      try {
        const result = await run()
        writeRootHistoryDiagnostic("pass", stage)
        return result
      } catch (error: unknown) {
        failureStage ??= activeStage
        failureKind ??= rootHistoryDiagnosticFailure(error)
        throw error
      }
    }
    try {
      diagnosticPool = new PgPool({ connectionString: databaseUrl!, max: 1, connectionTimeoutMillis: 5_000,
        query_timeout: 10_000, statement_timeout: 10_000, options: "-c lock_timeout=2000ms", allowExitOnIdle: true })
      const manualClient = await runStage("manual_pool_connect", () => diagnosticPool!.connect())
      let manualClientReleased = false
      let manualQueryFailed = false
      const releaseManualClient = (error?: Error) => {
        if (manualClientReleased) return
        manualClientReleased = true
        if (activeClientCancel === forceReleaseManualClient) activeClientCancel = undefined
        manualClient.release(error ?? (manualQueryFailed ? ROOT_HISTORY_DIAGNOSTIC_ABORT : undefined))
      }
      const forceReleaseManualClient = () => releaseManualClient(ROOT_HISTORY_DIAGNOSTIC_ABORT)
      activeClientCancel = forceReleaseManualClient
      const runManualStage = async <T>(stage: RootHistoryDiagnosticStage, run: () => Promise<T>): Promise<T> => {
        try {
          return await runStage(stage, run)
        } catch (error: unknown) {
          manualQueryFailed = true
          throw error
        }
      }
      let manualBodyFailed = false
      let manualRollbackFailed = false
      try {
        await runManualStage("manual_begin", () => manualClient.query("BEGIN"))
        await runManualStage("manual_limits", async () => {
          await manualClient.query("SET LOCAL lock_timeout = '2000ms'")
          await manualClient.query("SET LOCAL statement_timeout = '10s'")
          await manualClient.query("SET LOCAL max_parallel_workers_per_gather = 0")
        })
        await runManualStage("manual_user_scope", () => manualClient.query("SELECT set_config($1,$2,true)", ["app.user_id", userId]))
        const fence = await runManualStage("manual_fence", () => readRootTaskHistoryFence(manualClient, input))
        expect(fence?.currentStartWitness?.xid8).toBeTruthy()
        expect(fence?.currentOrigin).toBeTruthy()
        if (!fence?.currentStartWitness || !fence.currentOrigin) throw new Error("Cross-session fence is unavailable")
        const witness = await runManualStage("manual_witness_lookup", () => manualClient.query<{ id: string }>(`SELECT "id" FROM "agent_events"
          WHERE "sessionId" = $1 AND "turnId" = $2 AND "causationId" = $3
            AND "type" = 'agent.plan.root_task_history_chronology_witness'`,
        [otherSessionId, equalCutoff.turnId, terminalEventKey(equalCutoff)]))
        expect(witness.rows).toHaveLength(1)
        baseWitnessId = witness.rows[0]?.id
        expect(baseWitnessId).toBeTruthy()
        if (!baseWitnessId) throw new Error("Cross-session terminal witness is unavailable")

        const window: RootTaskHistoryCrossSessionWindowInput = {
          currentSessionId: input.lease.sessionId, userId: input.lease.userId, currentTurnId: input.lease.turnId,
          currentStartXid8: fence.currentStartWitness.xid8,
          scheduledCriteria: fence.scheduledAutomationCriteria ? JSON.stringify(fence.scheduledAutomationCriteria) : null,
          objectiveDigest: fence.objectiveDigest, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION,
          canonicalOrigin: fence.currentOrigin, limit: 1,
        }
        const readPage = async (
          stage: RootHistoryDiagnosticStage,
          afterCursor?: RootTaskHistoryCrossSessionWindowInput["afterCursor"],
        ) => runManualStage(stage, async () => {
          const query = buildRootTaskHistoryCrossSessionWindow({ ...window, ...(afterCursor ? { afterCursor } : {}) })
          const querySql = queryLevelDuplicateWitnessSql(query.sql, query.values.length + 1, query.values.length + 2)
          const queryValues = [...query.values, baseWitnessId, duplicateWitnessFixtureManifest()]
          if (stage === "manual_page_first") {
            const explain = await manualClient.query<{ "QUERY PLAN": unknown }>(
              `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON, COSTS TRUE, TIMING FALSE) ${querySql}`, queryValues)
            const safePlan = safeExplainPlan(explain.rows[0]?.["QUERY PLAN"])
            const graphItemNodes = safePlan.nodes.filter(node => node.relation === "agent_items"
              || node.index?.startsWith("agent_items_")).slice(0, 16)
            console.info(`[root-history-keyset-pg-explain-analyze] ${JSON.stringify({
              planningMs: safePlan.planningMs, executionMs: safePlan.executionMs, graphItemNodes,
            })}`)
          }
          const result = await manualClient.query<Record<string, unknown>>(
            querySql, queryValues)
          const pageRows = result.rows.filter(row => row.isPageWatermark !== true)
          const watermarks = result.rows.filter(row => row.isPageWatermark === true)
          expect(watermarks).toHaveLength(1)
          return { pageRows, watermark: watermarks[0] }
        })

        const first = await readPage("manual_page_first")
        expect(first.pageRows).toHaveLength(1)
        expect(first.pageRows[0]?.terminalEventId).toBe(terminalEventKey(equalCutoff))
        expect(Number(first.pageRows[0]?.terminalWitnessCount)).toBe(2)
        expect(first.pageRows[0]?.terminalWitnessEventId).toBe(`${baseWitnessId}:query-duplicate`)
        expect(first.watermark?.pageRawRowCount).toBe(1)
        expect(first.watermark?.pageCursorXid8).toBe(first.pageRows[0]?.terminalWitnessXid8)
        expect(first.watermark?.pageCursorTurnId).toBe(first.pageRows[0]?.turnId)
        expect(first.watermark?.pageCursorTerminalEventId).toBe(first.pageRows[0]?.terminalEventId)
        expect(first.watermark?.pageCursorWitnessEventId).toBe(first.pageRows[0]?.terminalWitnessEventId)
        const cursor = {
          xid8: String(first.watermark?.pageCursorXid8), turnId: String(first.watermark?.pageCursorTurnId),
          terminalEventId: String(first.watermark?.pageCursorTerminalEventId),
          witnessEventId: String(first.watermark?.pageCursorWitnessEventId),
        }
        const second = await readPage("manual_page_second", cursor)
        expect(second.pageRows).toHaveLength(1)
        expect(second.pageRows[0]?.terminalEventId).toBe(terminalEventKey(equalCutoff))
        expect(second.pageRows[0]?.terminalWitnessEventId).toBe(baseWitnessId)
        expect(Number(second.pageRows[0]?.terminalWitnessCount)).toBe(2)
        expect(second.watermark?.pageRawRowCount).toBe(1)

        const empty = await readPage("manual_page_empty", { xid8: "1", turnId: "", terminalEventId: "", witnessEventId: "" })
        expect(empty.pageRows).toHaveLength(0)
        expect(empty.watermark?.pageRawRowCount).toBe(0)
        expect(empty.watermark?.pageCursorXid8).toBeNull()
        expect(empty.watermark?.pageCursorTurnId).toBeNull()
        expect(empty.watermark?.pageCursorTerminalEventId).toBeNull()
        expect(empty.watermark?.pageCursorWitnessEventId).toBeNull()
        const persistedWitnesses = await runManualStage("manual_witness_count", () => manualClient.query<{ count: string }>(`SELECT COUNT(*)::text AS "count" FROM "agent_events"
          WHERE "sessionId" = $1 AND "turnId" = $2 AND "causationId" = $3
            AND "type" = 'agent.plan.root_task_history_chronology_witness'`,
        [otherSessionId, equalCutoff.turnId, terminalEventKey(equalCutoff)]))
        expect(persistedWitnesses.rows[0]?.count).toBe("1")
      } catch (error: unknown) {
        manualBodyFailed = true
        failureStage ??= activeStage
        failureKind ??= rootHistoryDiagnosticFailure(error)
        throw error
      } finally {
        if (!manualClientReleased) {
          activeStage = "manual_rollback"
          writeRootHistoryDiagnostic("start", "manual_rollback")
          try {
            await manualClient.query("ROLLBACK")
            writeRootHistoryDiagnostic("pass", "manual_rollback")
          } catch (error: unknown) {
            manualQueryFailed = true
            manualRollbackFailed = true
            writeRootHistoryDiagnostic("failure", "manual_rollback", rootHistoryDiagnosticFailure(error))
            if (!manualBodyFailed) {
              failureStage ??= "manual_rollback"
              failureKind ??= rootHistoryDiagnosticFailure(error)
            }
          }
          activeStage = "manual_release"
          writeRootHistoryDiagnostic("start", activeStage)
          releaseManualClient()
          writeRootHistoryDiagnostic("pass", activeStage)
        }
      }
      if (manualRollbackFailed && !manualBodyFailed) throw new Error("root_history_manual_rollback_failed")

      let wrappedStage: RootHistoryDiagnosticStage | undefined
      const historyWithShadowWitness = await runStage("wrapped_store_load", async () => {
        const store = createPgDirectRootTaskHistoryStore(queryLevelDuplicateWitnessPool(diagnosticPool!, baseWitnessId!, duplicateWitnessFixtureManifest(), stage => {
          if (wrappedStage) writeRootHistoryDiagnostic("pass", wrappedStage)
          wrappedStage = stage
          activeStage = stage
          writeRootHistoryDiagnostic("start", stage)
        }, cancel => { activeClientCancel = cancel }))
        const result = await store.load(input)
        if (wrappedStage) writeRootHistoryDiagnostic("pass", wrappedStage)
        return result
      })
      expect(historyWithShadowWitness.some(item => item.sourceTurnId === equalCutoff.turnId)).toBe(false)
      expect(historyWithShadowWitness.map(item => item.sourceTurnId)).toContain(otherSession.turnId)
    } catch (error: unknown) {
      failureStage ??= activeStage
      failureKind ??= rootHistoryDiagnosticFailure(error)
      writeRootHistoryDiagnostic("failure", failureStage ?? activeStage, failureKind ?? rootHistoryDiagnosticFailure(error))
      throw error
    } finally {
      clearTimeout(timeoutDiagnostic)
      activeClientCancel?.()
      if (diagnosticPool) {
        activeStage = "diagnostic_pool_close"
        writeRootHistoryDiagnostic("start", activeStage)
        let closeTimer: ReturnType<typeof setTimeout> | undefined
        const closeResult = await Promise.race([
          diagnosticPool.end().then(() => "closed" as const, () => "failed" as const),
          new Promise<"timeout">(resolve => { closeTimer = setTimeout(() => resolve("timeout"), 5_000) }),
        ])
        if (closeTimer) clearTimeout(closeTimer)
        if (closeResult === "closed") writeRootHistoryDiagnostic("pass", activeStage)
        else {
          const failure = closeResult === "timeout" ? "pool_close_timeout" : "other"
          failureStage ??= "diagnostic_pool_close"
          failureKind ??= failure
          writeRootHistoryDiagnostic("failure", "diagnostic_pool_close", failure)
          if (failureStage === "diagnostic_pool_close") throw new Error("root_history_diagnostic_pool_close_failed")
        }
      }
    }
  }, 60_000)

  it("reloads owner-scoped history and merges only witnessed terminal-before-start outcomes by xid8", async () => {
    const input: DirectRootTaskHistoryLoadInput = { lease, rootTaskId: currentRootTaskId,
      rootAttemptCount: 2, stepId: currentStepId, now: new Date(), crossSessionRootTaskHistoryEnabled: true }
    const history = await createPgDirectRootTaskHistoryStore(pool!).load(input)

    expect(history.map(item => item.sourceTurnId)).toEqual([
      equalCutoff.turnId, crossEqualTimeHigherTurnId.turnId, otherSession.turnId, matching[1]!.turnId, matching[0]!.turnId,
    ])
    const xids = history.map(item => BigInt(item.terminalXid8!))
    expect(xids.every((xid, index) => index === 0 || xids[index - 1]! > xid)).toBe(true)
    expect(history.every(item => typeof item.terminalWitnessEventId === "string")).toBe(true)
    expect(history[1]?.taskGraph.nodes).toHaveLength(2)
    expect(history[1]?.nodeLessons?.[1]?.executionFailureCategory).toBeUndefined()
    expect(history[1]?.reportedOutputs).toBeUndefined()
    expect(history[2]?.sourceSessionDiffers).toBe(true)
    expect(history[2]?.nodeLessons?.[1]?.executionFailureCategory).toBeUndefined()
    expect(history[3]?.sourceSessionDiffers).toBe(false)
    expect(history[3]?.nodeLessons?.[1]?.executionFailureCategory).toBe("execution_setup_unavailable")
    expect(history[4]?.reportedOutputs).toEqual([{ role: "scout", candidateCount: 1, resultStatus: "partial" }])
    expect(history.map(item => item.sourceSessionDiffers)).toEqual([true, true, true, false, false])
    expect(history.some(item => [crossWrongSource.turnId, crossWrongOrigin.turnId, archivedSource.turnId,
      foreignScopeCorrelation.turnId, otherUser.turnId, future.turnId].includes(item.sourceTurnId))).toBe(false)
    expect(projectRootTaskHistory(history, true)?.content).toMatchObject({ kind: "root_task_history", advisoryOnly: true, notCurrentEvidence: true })
  })

  it("rechecks a source session lifecycle change after the bounded terminal scan", async () => {
    const input: DirectRootTaskHistoryLoadInput = { lease, rootTaskId: currentRootTaskId,
      rootAttemptCount: 2, stepId: currentStepId, now: new Date(), crossSessionRootTaskHistoryEnabled: true }
    for (const status of ["archived", "aborted"] as const) {
      const scan = gate(), resume = gate()
      let paused = false
      const observed = observeQueries(pool!, async sql => {
        if (!paused && sql.includes('event."sessionId" <> $1')) {
          paused = true
          scan.open()
          await resume.promise
        }
      })
      const pending = createPgDirectRootTaskHistoryStore(observed).load(input)
      await scan.promise
      try {
        await pool!.query(`UPDATE "agent_sessions" SET "status" = $2 WHERE "id" = $1`, [otherSessionId, status])
      } finally {
        resume.open()
      }
      const history = await pending
      expect(history.some(item => item.sourceTurnId === otherSession.turnId)).toBe(false)
      await pool!.query(`UPDATE "agent_sessions" SET "status" = 'running' WHERE "id" = $1`, [otherSessionId])
    }
  })

  it("skips a locked cross-session source instead of blocking its graph reload", async () => {
    const input: DirectRootTaskHistoryLoadInput = { lease, rootTaskId: currentRootTaskId,
      rootAttemptCount: 2, stepId: currentStepId, now: new Date(), crossSessionRootTaskHistoryEnabled: true }
    const blocker = await pool!.connect()
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      await blocker.query("BEGIN")
      await blocker.query(`SELECT "id" FROM "agent_sessions" WHERE "id" = $1 FOR UPDATE`, [otherSessionId])
      const history = await Promise.race([
        createPgDirectRootTaskHistoryStore(pool!).load(input),
        new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("cross-session graph reload blocked")), 3_000) }),
      ])
      expect(history.some(item => item.sourceTurnId === otherSession.turnId)).toBe(false)
      expect(history.map(item => item.sourceTurnId)).toEqual([matching[1]!.turnId, matching[0]!.turnId])
    } finally {
      if (timeout) clearTimeout(timeout)
      await blocker.query("ROLLBACK").catch(() => undefined)
      blocker.release()
    }
  })

  it("finds exact same-session objectives behind more than 64 newer unrelated indexed outcomes", async () => {
    for (const source of sameSessionUnrelated) await insertSource(source)
    await projectSources(sameSessionUnrelated)
    await withObjectiveHistoryIndexReady(async () => {
      const graphLoads: string[] = []
      const observed = observeQueries(pool!, async (sql, values) => {
        if (sql.includes('FROM "agent_items" AS item')) graphLoads.push(String(values?.[2]))
      })
      const input: DirectRootTaskHistoryLoadInput = { lease, rootTaskId: currentRootTaskId,
        rootAttemptCount: 2, stepId: currentStepId, now: new Date(), objectiveHistoryIndexEnabled: true }
      const history = await createPgDirectRootTaskHistoryStore(observed).load(input)

      expect(history.map(item => item.sourceTurnId)).toEqual([matching[1]!.turnId, matching[0]!.turnId])
      expect(graphLoads).toEqual([matching[1]!.turnId, matching[0]!.turnId])
      const fillerTurnIds = new Set(sameSessionUnrelated.map(source => source.turnId))
      expect(graphLoads.filter(turnId => fillerTurnIds.has(turnId))).toEqual([])
    })
  })

  it("filters changed typed contracts before the indexed limit and keeps fallback recall bounded", async ({ onTestFailed }) => {
    const requirements = (candidateMinimum: number, reverse = false) => {
      const rows = [
        { id: "candidate-count", check: { kind: "candidate_count_gte", minimum: candidateMinimum } },
        { id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } },
      ]
      return { schemaVersion: "agent-harness.v2.objective-requirements.v1", requirements: reverse ? rows.reverse() : rows }
    }
    const currentInput = { goal: objective, successCriteria: criteria, verificationRequirements: requirements(2) }
    const base = (suffix: string, startSequence: number, value: unknown): Source => ({
      turnId: `root-history-contract-${suffix}-${suffix === "old" ? "old" : "current"}-${randomUUID()}`,
      rootTaskId: `root-history-contract-root-${randomUUID()}`, childId: `root-history-contract-child-${randomUUID()}`,
      finalItemId: `root-history-contract-final-${randomUUID()}`, sessionId, userId, goal: objective, criteria,
      input: { goal: objective, successCriteria: criteria, verificationRequirements: value }, startSequence,
    })
    const exactOld = base("match", 600, requirements(2, true))
    const exactRecent = base("match", 960, requirements(2))
    const changed = Array.from({ length: 65 }, (_, index) => base(`changed-${index}`, 700 + index * 4, requirements(3)))
    const sources = [exactOld, ...changed, exactRecent]
    const originalInput = { goal: objective, successCriteria: criteria }

    expect(sources).toHaveLength(67)
    const fixturePool = pool!
    let phase: TypedContractPhase = "update_current"
    let phaseStartedAt = performance.now()
    const phaseDurations = new Map<TypedContractPhase, number>()
    const enterPhase = (next: TypedContractPhase) => {
      const now = performance.now()
      phaseDurations.set(phase, (phaseDurations.get(phase) ?? 0) + now - phaseStartedAt)
      phase = next
      phaseStartedAt = now
    }
    const elapsedFor = (value: TypedContractPhase, now = performance.now()) =>
      (phaseDurations.get(value) ?? 0) + (phase === value ? now - phaseStartedAt : 0)
    const millis = (value: number) => Math.max(0, Math.round(value))
    const preparationMs = () => millis(elapsedFor("update_current") + elapsedFor("seed_sources") + elapsedFor("project_sources"))
    const indexMs = () => millis(elapsedFor("enable_index") + elapsedFor("indexed_load")
      + elapsedFor("reset_index") + elapsedFor("indexed_assertions"))
    const fallbackMs = () => millis(elapsedFor("fallback_load") + elapsedFor("fallback_assertions"))
    const cleanupMs = () => millis(elapsedFor("restore_current") + elapsedFor("delete_sources"))
    let checkouts = 0, releases = 0
    const acquired = () => { checkouts++ }
    const released = () => { releases++ }
    fixturePool.on("acquire", acquired)
    fixturePool.on("release", released)
    let querySequence = 0, queryCompleted = 0, queryRejected = 0, omittedQueryEvents = 0
    let activeQuery: Readonly<{ sequence: number; kind: TypedContractQueryKind; startedAt: number }> | undefined
    let lastCompletedQuery: Readonly<{ sequence: number; kind: TypedContractQueryKind }> | undefined
    const queryEvents: string[] = []
    const recordQueryEvent = (value: string) => {
      if (queryEvents.length < MAX_TYPED_CONTRACT_QUERY_EVENTS) queryEvents.push(value)
      else omittedQueryEvents++
    }
    let connectionsStarted = 0, connectionsCompleted = 0, connectionsRejected = 0
    let activeConnectionStartedAt: number | undefined
    const observeConnection = (event: QueryObserverEvent) => {
      if (event === "start") {
        connectionsStarted++
        activeConnectionStartedAt = performance.now()
      } else {
        if (event === "complete") connectionsCompleted++
        else connectionsRejected++
        activeConnectionStartedAt = undefined
      }
    }
    const observeFallbackQuery = (event: QueryObserverEvent, sql: string) => {
      if (event === "start") {
        const sequence = ++querySequence, kind = typedContractQueryKind(sql)
        activeQuery = { sequence, kind, startedAt: performance.now() }
        recordQueryEvent("q" + sequence + ":start:" + kind)
        return
      }
      const current = activeQuery
      if (!current) return
      if (event === "complete") {
        queryCompleted++
        lastCompletedQuery = { sequence: current.sequence, kind: current.kind }
        recordQueryEvent("q" + current.sequence + ":complete:" + current.kind)
      } else {
        queryRejected++
        recordQueryEvent("q" + current.sequence + ":rejected:" + current.kind)
      }
      activeQuery = undefined
    }
    let reported = false, failureReported = false, cleanupReported = false
    const report = (outcome: "failed" | "complete" = "failed") => {
      if (reported) return
      reported = true
      failureReported = outcome === "failed"
      const now = performance.now()
      const phases = TYPED_CONTRACT_PHASES.map(value => value + ":" + millis(elapsedFor(value, now))).join(",")
      const currentQuery = activeQuery
        ? activeQuery.sequence + ":" + activeQuery.kind + ":" + millis(now - activeQuery.startedAt) : "none"
      const lastQuery = lastCompletedQuery ? lastCompletedQuery.sequence + ":" + lastCompletedQuery.kind : "none"
      const connection = activeConnectionStartedAt === undefined ? "idle" : "active:" + millis(now - activeConnectionStartedAt)
      process.stderr.write("[root-history-pg] typed_contract outcome=" + outcome + " phase=" + phase
        + " phase_elapsed_ms=" + millis(elapsedFor(phase, now))
        + " prepare_ms=" + preparationMs() + " index_ms=" + indexMs()
        + " fallback_ms=" + fallbackMs() + " cleanup_ms=" + cleanupMs()
        + " phases_ms=" + phases + " connections=" + connectionsStarted + "/" + connectionsCompleted + "/"
        + connectionsRejected + ":" + connection + " queries=" + querySequence + "/" + queryCompleted + "/" + queryRejected
        + " active_query=" + currentQuery + " last_query=" + lastQuery
        + " query_events=" + (queryEvents.join(",") || "none") + " query_events_omitted=" + omittedQueryEvents
        + " checkouts=" + checkouts + " releases=" + releases + " pool_total=" + fixturePool.totalCount
        + " pool_idle=" + fixturePool.idleCount + " pool_waiting=" + fixturePool.waitingCount + "\n")
    }
    const reportCleanupCompletion = () => {
      if (!failureReported || cleanupReported) return
      cleanupReported = true
      process.stderr.write("[root-history-pg] typed_contract_cleanup cleanup_ms=" + cleanupMs() + "\n")
    }
    onTestFailed(() => report("failed"))
    try {
      await updateCurrentTurn("user", currentInput)
      try {
        enterPhase("seed_sources")
        await insertSourcesInBoundedBatches(sources, { batchBoundaryEvents: true })
        enterPhase("project_sources")
        await projectSources(sources, { reuseTenantScope: true })
        const input: DirectRootTaskHistoryLoadInput = { lease, rootTaskId: currentRootTaskId,
          rootAttemptCount: 2, stepId: currentStepId, now: new Date(), objectiveHistoryIndexEnabled: true }

        enterPhase("enable_index")
        const indexed = await withObjectiveHistoryIndexReady(async () => {
          enterPhase("indexed_load")
          try { return await createPgDirectRootTaskHistoryStore(fixturePool).load(input) }
          catch (error) { report("failed"); throw error }
          finally { enterPhase("reset_index") }
        })
        enterPhase("indexed_assertions")
        expect(indexed.map(item => item.sourceTurnId)).toEqual([exactRecent.turnId, exactOld.turnId])

        enterPhase("fallback_load")
        const observedFallbackPool = observeQueries(fixturePool, async () => undefined, {
          connection: observeConnection,
          query: observeFallbackQuery,
        })
        const fallback = await createPgDirectRootTaskHistoryStore(observedFallbackPool).load({ ...input, objectiveHistoryIndexEnabled: false })
        enterPhase("fallback_assertions")
        expect(fallback.map(item => item.sourceTurnId)).toEqual([exactRecent.turnId, exactOld.turnId])
        expect(fallback.some(item => changed.some(source => source.turnId === item.sourceTurnId))).toBe(false)
      } catch (error) {
        report("failed")
        throw error
      } finally {
        enterPhase("restore_current")
        try { await updateCurrentTurn("user", originalInput) }
        catch (error) { report("failed"); throw error }
        finally {
          enterPhase("delete_sources")
          await deleteSourceFixtures(sources)
          reportCleanupCompletion()
        }
      }
    } catch (error) {
      report("failed")
      throw error
    } finally {
      fixturePool.off("acquire", acquired)
      fixturePool.off("release", released)
    }
    enterPhase("complete")
    report("complete")
  })

  it("holds readiness through indexed candidate selection while an explicit reset is attempted", async () => {
    await withObjectiveHistoryIndexReady(async () => {
      const readinessRead = gate(), continueCandidateSelection = gate()
      let readinessPaused = false
      let candidateSql: string | undefined
      const observed = observeQueries(pool!, async sql => {
        if (!readinessPaused && sql.includes('FROM "agent_objective_history_index_readiness"')) {
          readinessPaused = true
          readinessRead.open()
          await continueCandidateSelection.promise
        }
        if (sql.includes("WITH terminal_window")) candidateSql = sql
      })
      const input: DirectRootTaskHistoryLoadInput = { lease, rootTaskId: currentRootTaskId,
        rootAttemptCount: 2, stepId: currentStepId, now: new Date(), objectiveHistoryIndexEnabled: true }
      let reader: Promise<readonly ValidatedRootTaskHistoryOutcome[]> | undefined
      let resetter: PoolClient | undefined
      try {
        reader = createPgDirectRootTaskHistoryStore(observed).load(input)
        await withTimeout(readinessRead.promise, "readiness row was not read")

        resetter = await pool!.connect()
        await resetter.query("BEGIN")
        await resetter.query("SET LOCAL lock_timeout = '1000ms'")
        let resetError: unknown
        let resetCommitted = false
        try {
          await resetter.query(`UPDATE "agent_objective_history_index_readiness"
            SET "isReady" = FALSE, "updatedAt" = CURRENT_TIMESTAMP
            WHERE "indexName" = $1 AND "semanticsVersion" = $2`,
          ["agent_turns_objective_history", OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION])
          await resetter.query("COMMIT")
          resetCommitted = true
        } catch (error: unknown) {
          resetError = error
          await resetter.query("ROLLBACK").catch(() => undefined)
        }
        expect(resetCommitted).toBe(false)
        expect(errorCode(resetError)).toBe("55P03")

        continueCandidateSelection.open()
        const history = await withTimeout(reader, "indexed candidate selection did not finish")
        expect(candidateSql).toContain('FROM "agent_turns" AS turn')
        expect(history.map(item => item.sourceTurnId)).toEqual([matching[1]!.turnId, matching[0]!.turnId])
      } finally {
        continueCandidateSelection.open()
        if (resetter) {
          await resetter.query("ROLLBACK").catch(() => undefined)
          resetter.release()
        }
        if (reader) await reader.catch(() => undefined)
      }
    })
  })

  it("filters more than 64 newer cross-session wrong-origin rows before loading graphs", async () => {
    await withObjectiveHistoryIndexReady(async () => {
      const graphLoads: string[] = []
      const observed = observeQueries(pool!, async (sql, values) => {
        if (sql.includes('FROM "agent_items" AS item')) graphLoads.push(String(values?.[2]))
      })
      const input: DirectRootTaskHistoryLoadInput = { lease, rootTaskId: currentRootTaskId,
        rootAttemptCount: 2, stepId: currentStepId, now: new Date(), crossSessionRootTaskHistoryEnabled: true,
        objectiveHistoryIndexEnabled: true }
      const history = await createPgDirectRootTaskHistoryStore(observed).load(input)

      expect(history.map(item => item.sourceTurnId)).toEqual([
        equalCutoff.turnId, crossEqualTimeHigherTurnId.turnId, otherSession.turnId, matching[1]!.turnId, matching[0]!.turnId,
      ])
      const xids = history.map(item => BigInt(item.terminalXid8!))
      expect(xids.every((xid, index) => index === 0 || xids[index - 1]! > xid)).toBe(true)
      expect(graphLoads).toEqual(history.map(item => item.sourceTurnId))
      const fillerTurnIds = new Set(crossSessionWrongOriginFillers.map(source => source.turnId))
      expect(graphLoads.filter(turnId => fillerTurnIds.has(turnId))).toEqual([])
      expect(history.some(item => [crossWrongOrigin.turnId, future.turnId].includes(item.sourceTurnId))).toBe(false)
    })
  })

  it("keeps matching scheduled history behind malformed and mismatched rows in indexed and legacy windows", async () => {
    const targetRoles = ["Platform Engineer"]
    const validSnapshot = scheduledSnapshot(targetRoles)
    const malformedSameSession: Source[] = Array.from({ length: 65 }, (_, index): Source => ({
      turnId: `root-history-scheduled-malformed-${index}-${suffix}`, rootTaskId: `root-history-scheduled-malformed-root-${index}-${suffix}`,
      childId: `root-history-scheduled-malformed-child-${index}-${suffix}`, finalItemId: `root-history-scheduled-malformed-final-${index}-${suffix}`,
      sessionId: scheduledSessionId, userId, turnSource: "automation", goal: objective, criteria,
      input: scheduledTurnInput(scheduledSnapshot(targetRoles, { autoApply: "false" })),
      startSequence: 500 + index * 4, terminalCreatedAt: new Date(Date.UTC(2025, 0, 1, 0, 0, index)),
    }))
    const mismatchGroup = (dimension: "targetRoles" | "targetLocations" | "minScore", firstSequence: number, day: number): Source[] =>
      Array.from({ length: 65 }, (_, index): Source => {
        const roles = dimension === "targetRoles" ? ["Different role"] : targetRoles
        const overrides = dimension === "targetLocations" ? { targetLocations: ["Berlin"] }
          : dimension === "minScore" ? { minScore: 71 } : {}
        return {
          turnId: `root-history-scheduled-${dimension}-mismatch-${index}-${suffix}`,
          rootTaskId: `root-history-scheduled-${dimension}-mismatch-root-${index}-${suffix}`,
          childId: `root-history-scheduled-${dimension}-mismatch-child-${index}-${suffix}`,
          finalItemId: `root-history-scheduled-${dimension}-mismatch-final-${index}-${suffix}`,
          sessionId: scheduledSessionId, userId, turnSource: "automation", goal: objective, criteria,
          input: scheduledTurnInput(scheduledSnapshot(roles, overrides)),
          startSequence: firstSequence + index * 4, terminalCreatedAt: new Date(Date.UTC(2025, 0, day, 0, 0, index)),
        }
      })
    const mismatchedRoles = mismatchGroup("targetRoles", 800, 2)
    // Keep each six-event Turn range unique within this session. The earlier
    // baseline fixture reserves sequences 12606–12610 for its future Turn.
    const mismatchedLocations = mismatchGroup("targetLocations", 1120, 3)
    const mismatchedMinScores = mismatchGroup("minScore", 1380, 4)
    const hugeExponentMalformed: Source = {
      turnId: `root-history-scheduled-huge-number-${suffix}`, rootTaskId: `root-history-scheduled-huge-number-root-${suffix}`,
      childId: `root-history-scheduled-huge-number-child-${suffix}`, finalItemId: `root-history-scheduled-huge-number-final-${suffix}`,
      sessionId: scheduledSessionId, userId, turnSource: "automation", goal: objective, criteria,
      input: scheduledTurnInput(scheduledSnapshot(targetRoles)), startSequence: 760,
      terminalCreatedAt: new Date("2025-01-01T00:00:01.000Z"),
    }
    const matchingSameSession: Source = {
      turnId: `root-history-scheduled-match-same-${suffix}`, rootTaskId: `root-history-scheduled-match-same-root-${suffix}`,
      childId: `root-history-scheduled-match-same-child-${suffix}`, finalItemId: `root-history-scheduled-match-same-final-${suffix}`,
      sessionId: scheduledSessionId, userId, turnSource: "automation", goal: objective, criteria,
      input: scheduledTurnInput(validSnapshot), startSequence: 460, terminalCreatedAt: new Date("2021-01-01T00:00:00.000Z"),
    }
    const numericBoundarySnapshot = scheduledSnapshot(targetRoles, { minScore: 100 })
    const numericBoundaryMatch: Source = {
      turnId: `root-history-scheduled-number-match-${suffix}`, rootTaskId: `root-history-scheduled-number-match-root-${suffix}`,
      childId: `root-history-scheduled-number-match-child-${suffix}`, finalItemId: `root-history-scheduled-number-match-final-${suffix}`,
      sessionId: scheduledSessionId, userId, turnSource: "automation", goal: objective, criteria,
      input: scheduledTurnInput(numericBoundarySnapshot), startSequence: 470,
      terminalCreatedAt: new Date("2022-01-01T00:00:00.000Z"),
    }
    const matchingCrossSession: Source = {
      turnId: `root-history-scheduled-match-cross-${suffix}`, rootTaskId: `root-history-scheduled-match-cross-root-${suffix}`,
      childId: `root-history-scheduled-match-cross-child-${suffix}`, finalItemId: `root-history-scheduled-match-cross-final-${suffix}`,
      sessionId: otherSessionId, userId, turnSource: "automation", goal: objective, criteria,
      input: scheduledTurnInput(validSnapshot), startSequence: 790, terminalCreatedAt: new Date("2020-01-01T00:00:00.000Z"),
    }
    const mismatchedCriteria = [...mismatchedRoles, ...mismatchedLocations, ...mismatchedMinScores]
    const sources = [...malformedSameSession, ...mismatchedCriteria, hugeExponentMalformed,
      matchingSameSession, numericBoundaryMatch, matchingCrossSession]
    expect(sources).toHaveLength(264)
    await insertSession(scheduledSessionId, userId, SCHEDULED_FIXTURE_EVENT_SEQUENCE)
    await pool!.query(`UPDATE "agent_sessions" SET "eventSequence" = $2 WHERE "id" = $1`, [otherSessionId, SCHEDULED_FIXTURE_EVENT_SEQUENCE])
    await insertSourcesInBoundedBatches(sources)
    const hugeExponentInput = JSON.stringify(hugeExponentMalformed.input).replace('"minScore":70', '"minScore":1e10000')
    const preciseBoundaryInput = JSON.stringify(numericBoundaryMatch.input)
      .replace('"minScore":100', '"minScore":100.00000000000000000000000001')
      .replace('"dailyCap":10', '"dailyCap":10.00000000000000000000000001')
    await updateTurnInputJson(hugeExponentMalformed.turnId, hugeExponentInput)
    await updateTurnInputJson(numericBoundaryMatch.turnId, preciseBoundaryInput)
    await projectSources(sources)
    const scheduledLease = await insertScheduledCurrentTurn(scheduledTurnInput(validSnapshot))

    try {
      for (const crossSession of [false, true]) {
        for (const indexed of [false, true]) {
          const graphLoads: string[] = []
          const observed = observeQueries(pool!, async (sql, values) => {
            if (sql.includes('FROM "agent_items" AS item')) graphLoads.push(String(values?.[2]))
          })
          const input: DirectRootTaskHistoryLoadInput = {
            lease: scheduledLease, rootTaskId: scheduledCurrentRootTaskId, rootAttemptCount: 1, stepId: scheduledCurrentStepId, now: new Date(),
            ...(crossSession ? { crossSessionRootTaskHistoryEnabled: true } : {}),
            ...(indexed ? { objectiveHistoryIndexEnabled: true } : { objectiveHistoryIndexEnabled: false }),
          }
          const run = () => createPgDirectRootTaskHistoryStore(observed).load(input)
          const history = indexed ? await withObjectiveHistoryIndexReady(run) : await run()
          const expected = crossSession ? [matchingSameSession.turnId, matchingCrossSession.turnId] : [matchingSameSession.turnId]
          expect(new Set(history.map(item => item.sourceTurnId))).toEqual(new Set(expected))
          expect(graphLoads).toEqual(history.map(item => item.sourceTurnId))
          const rejectedIds = new Set([...malformedSameSession, ...mismatchedCriteria, hugeExponentMalformed].map(source => source.turnId))
          expect(graphLoads.some(turnId => rejectedIds.has(turnId))).toBe(false)
        }
      }

      await updateScheduledCurrentTurn(scheduledTurnInput(numericBoundarySnapshot))
      for (const crossSession of [false, true]) {
        for (const indexed of [false, true]) {
          const graphLoads: string[] = []
          const observed = observeQueries(pool!, async (sql, values) => {
            if (sql.includes('FROM "agent_items" AS item')) graphLoads.push(String(values?.[2]))
          })
          const input: DirectRootTaskHistoryLoadInput = {
            lease: scheduledLease, rootTaskId: scheduledCurrentRootTaskId, rootAttemptCount: 1, stepId: scheduledCurrentStepId, now: new Date(),
            ...(crossSession ? { crossSessionRootTaskHistoryEnabled: true } : {}),
            ...(indexed ? { objectiveHistoryIndexEnabled: true } : { objectiveHistoryIndexEnabled: false }),
          }
          const run = () => createPgDirectRootTaskHistoryStore(observed).load(input)
          const history = indexed ? await withObjectiveHistoryIndexReady(run) : await run()
          expect(history.map(item => item.sourceTurnId)).toEqual([numericBoundaryMatch.turnId])
          expect(graphLoads).toEqual([numericBoundaryMatch.turnId])
        }
      }
    } finally {
      await updateScheduledCurrentTurn(scheduledTurnInput(validSnapshot))
    }

    const manualSource: Source = {
      turnId: `root-history-manual-source-${suffix}`, rootTaskId: `root-history-manual-root-${suffix}`,
      childId: `root-history-manual-child-${suffix}`, finalItemId: `root-history-manual-final-${suffix}`,
      sessionId, userId, turnSource: "automation", goal: objective, criteria,
      input: { goal: objective, successCriteria: criteria, automationRunMode: "manual", scheduledAutomationSnapshot: { schemaVersion: "invalid" } },
      startSequence: 490, terminalCreatedAt: new Date("2022-01-01T00:00:00.000Z"),
    }
    const legacyAutomationSource: Source = {
      turnId: `root-history-legacy-automation-source-${suffix}`, rootTaskId: `root-history-legacy-automation-root-${suffix}`,
      childId: `root-history-legacy-automation-child-${suffix}`, finalItemId: `root-history-legacy-automation-final-${suffix}`,
      sessionId, userId, turnSource: "automation", goal: objective, criteria,
      input: { goal: objective, successCriteria: criteria }, startSequence: 495,
      terminalCreatedAt: new Date("2022-01-02T00:00:00.000Z"),
    }
    await insertSource(manualSource)
    await insertSource(legacyAutomationSource)
    await projectSources([manualSource, legacyAutomationSource])
    await updateCurrentTurn("automation", { goal: objective, successCriteria: criteria, automationRunMode: "manual" })
    try {
      const legacyHistory = await createPgDirectRootTaskHistoryStore(pool!).load({
        lease, rootTaskId: currentRootTaskId, rootAttemptCount: 2, stepId: currentStepId, now: new Date(),
        objectiveHistoryIndexEnabled: false,
      })
      expect(legacyHistory.map(item => item.sourceTurnId)).toContain(manualSource.turnId)
      expect(legacyHistory.map(item => item.sourceTurnId)).toContain(legacyAutomationSource.turnId)
      const indexedHistory = await withObjectiveHistoryIndexReady(() => createPgDirectRootTaskHistoryStore(pool!).load({
        lease, rootTaskId: currentRootTaskId, rootAttemptCount: 2, stepId: currentStepId, now: new Date(),
        objectiveHistoryIndexEnabled: true,
      }))
      expect(indexedHistory.map(item => item.sourceTurnId)).toContain(manualSource.turnId)
      expect(indexedHistory.map(item => item.sourceTurnId)).toContain(legacyAutomationSource.turnId)
      expect(indexedHistory.map(item => item.sourceTurnId)).toContain(matching[0]!.turnId)
      expect(indexedHistory.map(item => item.sourceTurnId)).toContain(matching[1]!.turnId)
      const scheduledTurnIds = new Set([...malformedSameSession, ...mismatchedCriteria, hugeExponentMalformed,
        matchingSameSession, numericBoundaryMatch, matchingCrossSession].map(source => source.turnId))
      expect(indexedHistory.some(item => scheduledTurnIds.has(item.sourceTurnId))).toBe(false)
    } finally {
      await updateCurrentTurn("user", { goal: objective, successCriteria: criteria })
    }
  }, 30_000)
})
