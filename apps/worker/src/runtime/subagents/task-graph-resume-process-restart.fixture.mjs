import { AsyncLocalStorage } from "node:async_hooks"
import { errorMonitor } from "node:events"
import { Buffer } from "node:buffer"
import { writeSync } from "node:fs"
import { isDeepStrictEqual } from "node:util"
import { Queue, Worker } from "bullmq"
import { Pool } from "pg"
import { createCanonicalTurnRuntime } from "../canonical-turn-runtime.ts"
import { loadCanonicalTurnState } from "../canonical-turn-state.ts"
import { createPgTurnEngineStore } from "../turns/turn-engine-store.ts"
import { TurnExecutionEventWriter } from "../turns/turn-execution-events.js"
import { inspectAgendaContextBinding, readAgendaContextBindingDigest } from "../turns/turn-agenda-context-binding.ts"
import { createPgTaskGraphCommandPort } from "./pg-task-graph-command-port.ts"
import { ROLE_RESULT_SCHEMA } from "./role-results.ts"
import { createProductionChildExecutor } from "./production-child-runtime.ts"
import { hashArtifactContent } from "./artifact-adapters.ts"
import { writerArtifactReferenceFromTaskContext } from "./task-graph-dependency-context.ts"
import { defaultSubagentPolicy, parseSubagentJobPayload } from "./types.ts"
import { PgSubagentTaskStore } from "./pg-store.ts"
import { AgentTreeManager } from "./manager.ts"
import { parseSubagentDispatchJobId } from "./dispatch-identity.ts"
import { createCorrectionWriterRestartModel } from "./task-graph-correction-writer-restart.fixture-support.mjs"
import { TASK_GRAPH_TEMPLATES } from "./task-graph-templates.ts"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, TASK_GRAPH_VERIFICATION_SCHEMA_VERSION_V2 } from "../planning/task-graph-verification.ts"
import { TASK_GRAPH_VERIFIER_VERSION } from "./task-graph-pg-verification.ts"
import { taskGraphItemId, taskGraphLifecycleKey } from "./task-graph-snapshot.ts"
import { parseTaskGraphSupersededScoutRetirementReceipt, TASK_GRAPH_SUPERSEDED_SCOUT_RETIREMENT_EVENT_TYPE } from "./task-graph-scout-retirement-contract.ts"
import { parsePlanLedger, projectPlanLedger } from "@jobcopilot/agent-protocol"

const [, , mode, rawIds] = process.argv, ids = JSON.parse(rawIds)
const sourceGoal = "Read the durable TaskGraph source", dependentGoal = "Summarize the restored TaskGraph source"
const followUpGoal = "Verify the restored TaskGraph summary after restart", followUpKey = "verification"
const discoveryScoutGoal = "Find the owner-scoped fixture job"
const discoveryAnalystGoal = "Score the restored owner-scoped fixture job"
const discoveryPlanCallId = "p3-process-restart-discovery-plan"
const discoveryWaitCallId = "p3-process-restart-discovery-wait-call"
const discoveryRecoveryWaitCallId = "p3-process-restart-discovery-recovery-wait-call"
const discoveryRecoveryWaitKey = "p3-process-restart-discovery-recovery-wait"
const discoveryAnalystPlanCallId = "p3-process-restart-discovery-analyst-plan"
const discoveryAnalystWaitCallId = "p3-process-restart-discovery-analyst-wait"
const boundedV1ObjectiveReconcileCallId = "p3-process-restart-bounded-v1-steering-reconcile"
const discoveryFinalMarker = "p3-process-restart-discovery-shortlist-ready"
const processRestartSearchInput = Object.freeze({ target: "Software Engineer", location: "Dublin", limit: 10 })
const successiveSeattleKey = "scout-seattle", successiveDublinKey = "scout-dublin-replacement", successiveBerlinKey = "scout-berlin-final"
const successiveWaitIds = ids => ({
  seattlePlan: `p3-1248-seattle-plan:${ids.turnId}`, seattleWait: `p3-1248-seattle-wait:${ids.turnId}`,
  dublinPlan: `p3-1248-dublin-plan:${ids.turnId}`, dublinRefresh: `p3-1248-dublin-refresh:${ids.turnId}`,
  retireSeattle: `p3-1248-retire-seattle:${ids.turnId}`,
  firstWait: `p3-1248-first-retirement-wait:${ids.turnId}`, berlinInspect: `p3-1248-berlin-inspect:${ids.turnId}`,
  berlinPlan: `p3-1248-berlin-plan:${ids.turnId}`, berlinRefresh: `p3-1248-berlin-refresh:${ids.turnId}`,
  retireDublin: `p3-1248-retire-dublin:${ids.turnId}`,
  finalWait: `p3-1248-final-wait:${ids.turnId}`, finalList: `p3-1248-final-list:${ids.turnId}`,
  initialWaitKey: `p3-1248-initial:${ids.turnId}`, firstWaitKey: `p3-1248-after-seattle:${ids.turnId}`,
  finalWaitKey: `p3-1248-after-dublin:${ids.turnId}`,
})
const TASK_GRAPH_KEY_ALLOWLIST = new Set(["source", "summary", followUpKey])
const CHILD_FAILURE_DIAGNOSTIC_CODES = new Set(["invalid_structured_result", "model_incomplete", "invalid_output", "tool_execution_failed", "timeout", "cancelled", "step_limit", "budget_exhausted", "no_progress", "evidence_missing", "evidence_conflict", "final_unverified", "child_turn_missing", "child_resume_unavailable", "child_resume_evidence_unavailable", "selected_job_sources_unavailable", "selected_job_context_unavailable", "subagent_role_unknown"])
const CHILD_EXCEPTION_DIAGNOSTIC_NAMES = new Set(["Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError", "AbortError", "TimeoutError"])
const TURN_WORKER_ERROR_DIAGNOSTIC_NAMES = new Set(["Error", "TypeError", "RangeError", "ReferenceError", "AbortError", "TimeoutError", "ConnectionError", "MaxRetriesPerRequestError", "ReplyError"])
const TURN_WORKER_ERROR_DIAGNOSTIC_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "ECONNABORTED", "NR_CLOSED"])
const TURN_STATUS_ALLOWLIST = new Set(["queued", "in_progress", "waiting_for_dependency", "waiting_for_approval", "waiting_for_user", "completed", "interrupted", "failed", "cancelled"])
const STEP_STATUS_ALLOWLIST = new Set(["completed", "failed", "interrupted", "waiting_for_tool", "waiting_for_approval", "waiting_for_user"])
const ROOT_TASK_STATUS_ALLOWLIST = new Set(["queued", "running", "retrying", "waiting", "waiting_for_user", "completed", "failed", "interrupted", "cancelled", "closed"])
const TASK_GRAPH_NODE_STATUS_ALLOWLIST = new Set(["queued", "running", "retrying", "waiting", "waiting_for_user", "completed", "failed", "interrupted", "cancelled", "closed"])
const ITEM_LIFECYCLE_STATUS_ALLOWLIST = new Set(["started", "completed", "failed", "cancelled"])
const TOOL_CALL_STATUS_ALLOWLIST = new Set(["started", "completed", "failed", "interrupted"])
const WAIT_OUTPUT_STATUS_ALLOWLIST = new Set(["waiting", "ready", "timed_out"])
const STEP_ERROR_CLASS_BY_CODE = new Map([
  ["40p01", "database_deadlock"], ["40001", "database_serialization"], ["55p03", "database_lock_wait"],
  ["coordination_invalid_input", "coordination_invalid_input"], ["coordination_task_not_found", "coordination_task_not_found"],
  ["coordination_scope_error", "coordination_scope_error"], ["coordination_wait_unavailable", "coordination_wait_unavailable"],
  ["wait_invalid", "wait_handoff_state"], ["wait_scope_error", "wait_handoff_state"], ["lease_lost", "turn_lease_state"],
  ["tool_execution_failed", "generic_tool_execution_failed"], ["business_precondition_failed", "business_precondition_failed"],
  ["invalid_output", "turn_output_invalid"], ["budget_exhausted", "turn_budget_exhausted"],
])
const RESTORED_GRAPH_GUARD_MARKERS = new Set([
  "snapshot_not_restored", "source_node_not_restored", "summary_node_not_restored", "other_node_not_restored",
  "wait_result_missing", "source_verification_not_restored", "summary_verification_not_restored",
  "source_projection_missing", "scout_not_completed", "replan_tool_missing", "analyst_plan_task_mismatch",
  "analyst_wait_tool_missing", "analyst_task_missing", "analyst_wait_receipt_invalid", "final_graph_incomplete", "other",
])
const resultMarker = "p3-process-restart-source-result", finalMarker = "p3-process-restart-parent-resumed-after-follow-up"
const planCallId = "p3-process-restart-plan", waitCallId = "p3-process-restart-wait"
const followUpPlanCallId = "p3-process-restart-follow-up-plan", followUpWaitCallId = "p3-process-restart-follow-up-wait"
const archivedWaitCallId = "p3-process-archived-wait-call", archivedWaitFinalMarker = "p3-process-archived-wait-resumed"
const archivedWaitFreshListCallId = "p3-process-archived-wait-fresh-list"
const SELECTED_JOB_STOP_REVIEW_PHASE_MARKERS = Object.freeze({
  commandReceived: "P3_SELECTED_JOB_STOP_REVIEW_PHASE_COMMAND_RECEIVED",
  round1Entered: "P3_SELECTED_JOB_STOP_REVIEW_PHASE_ROUND_1_ENTERED",
  artifactVersionReadYieldReached: "P3_SELECTED_JOB_STOP_REVIEW_PHASE_ARTIFACT_VERSION_READ_YIELD_REACHED",
  round2Entered: "P3_SELECTED_JOB_STOP_REVIEW_PHASE_ROUND_2_ENTERED",
  readyEmissionReached: "P3_SELECTED_JOB_STOP_REVIEW_PHASE_READY_EMISSION_REACHED",
})
const pool = new Pool({ connectionString: process.env.AGENT_RUNTIME_PG_TEST_URL, max: 5 })
const scoutClaimObservationContext = new AsyncLocalStorage()
let bootstrap
let selectedJobWorker
let sharedRedisModule
let stdinBuffer = ""
let initialWaitLineage = null
let archivedWaitChildProgress = 0
let successiveSeattleSearchHeld = false
const successiveHeldChildren = new Set()
const successiveClaimedBeforeModel = new Set()
let subagentRecoveryTrace
let subagentRecoveryTraceEmitted = false
const scoutClaimTraceInternals = new WeakMap()
const scoutClaimGraphStarted = new WeakSet()
const successiveChildLeases = new Map()
let successiveRootLease = null
let successiveRootProviderRequests = 0
const queuedCommands = []
const commandWaiters = new Map()
const OBJECTIVE_CONTEXT_FINGERPRINT_SCHEMA = "p3.objective-agenda-context-fingerprint.v3"
const OBJECTIVE_CONTEXT_FINGERPRINT_FIELDS = Object.freeze([
  "schemaVersion", "sessionId", "turnId", "stepId", "inputThroughSequence", "consumedInputIds", "blocks",
  "canonicalJson", "taskGraphRevision", "hasUnresolvedConsumedSteer", "planningClarifications", "steeringMarkerControl",
])
const OBJECTIVE_CONTEXT_BLOCK_KINDS = Object.freeze({
  layer: new Set(["system", "profile", "goal", "steer_history", "business", "tool_observation", "pending_input"]),
  role: new Set(["instruction", "data"]), trust: new Set(["system", "user_confirmed", "internal_record", "external_untrusted"]),
  source: new Set(["harness", "profile", "turn_goal", "root_task_success_criteria", "steer_history", "native_question_recovery",
    "business_reference", "context_snapshot_working_state", "tool_or_subagent", "user_input"]),
})
const OBJECTIVE_CONTEXT_OBSERVATION_KIND = Object.freeze({ layer: "tool_observation", role: "data", trust: "external_untrusted", source: "tool_or_subagent" })
const OBJECTIVE_CONTEXT_OBSERVATION_SPECS = Object.freeze({
  tool_result: { fields: ["toolCallId", "toolName", "input", "status", "output", "errorCode"], required: ["toolCallId", "toolName", "input", "status", "output"] },
  task_graph_current: { fields: ["kind", "revision", "rootSuccessCriteria", "reviewConflicts", "nodes", "taskReportedCounts", "nodeCapacity", "taskReportedScoutOverlap", "sourceIntent"], required: ["kind", "revision", "nodes"], kind: "task_graph_current" },
  task_graph_analyst_coverage_shortfall: { fields: ["kind", "groups"], required: ["kind", "groups"], kind: "task_graph_analyst_coverage_shortfall" },
  task_graph_child_deadlines: { fields: ["schemaVersion", "kind", "revision", "observedAt", "authorityNotice", "entries"], required: ["schemaVersion", "kind", "revision", "observedAt", "authorityNotice", "entries"], kind: "task_graph_child_deadlines" },
  objective_progress: { fields: ["schemaVersion", "advisory", "revision", "requirements"], required: ["schemaVersion", "advisory", "revision", "requirements"], schemaVersion: "agent-harness.v2.objective-progress.v1" },
  root_task_history: { fields: ["kind", "informationalOnly", "advisoryOnly", "notCurrentEvidence", "historical", "label", "turns"], required: ["kind", "informationalOnly", "advisoryOnly", "notCurrentEvidence", "label", "turns"], kind: "root_task_history" },
  root_task_history_search_footprint: { fields: ["kind", "historical", "informationalOnly", "advisoryOnly", "notCurrentEvidence", "roles", "locations", "atsSources"], required: ["kind", "historical", "informationalOnly", "advisoryOnly", "notCurrentEvidence", "roles", "locations", "atsSources"], kind: "root_task_history_search_footprint" },
  retry_source_steering: { fields: ["kind", "schemaVersion", "notice", "informationalOnly", "advisoryOnly", "notCurrentEvidence", "messages"], required: ["kind", "schemaVersion", "notice", "informationalOnly", "advisoryOnly", "notCurrentEvidence", "messages"], kind: "retry_source_steering" },
  turn_budget_current: { fields: ["kind", "status", "advisoryOnly", "pointInTime", "notPermission", "notReservation", "notCompletionEvidence", "budgets"], required: ["kind", "status", "advisoryOnly", "pointInTime", "notPermission", "notReservation", "notCompletionEvidence"], kind: "turn_budget_current" },
  canonical_objective_verification_requirements: { fields: ["kind", "trust", "source", "status", "requirements"], required: ["kind", "trust", "source", "status"], kind: "canonical_objective_verification_requirements" },
  canonical_objective_sponsorship_target_country: { fields: ["kind", "schemaVersion", "trust", "source", "status", "countryCode", "scope", "notJobLocation", "notEvidence", "notAuthority"], required: ["kind", "trust", "source", "status"], kind: "canonical_objective_sponsorship_target_country" },
  selected_job_history: { fields: ["kind", "informationalOnly", "label", "turns"], required: ["kind", "informationalOnly", "label", "turns"], kind: "selected_job_history" },
  selected_job_memory: { fields: ["kind", "informationalOnly", "schemaVersion", "graphRevision", "nodes"], required: ["kind", "informationalOnly", "schemaVersion", "graphRevision", "nodes"], kind: "selected_job_memory" },
  durable_context_snapshot: { fields: ["kind", "status", "authority", "provenance", "goal", "userConstraints", "answers", "openWork", "legacySnapshotFields", "approvalState", "artifacts", "doNotRepeat", "facts", "factValuesIncluded", "evidenceBodiesIncluded", "omissions", "reason"], required: ["kind", "status", "authority"], kind: "durable_context_snapshot" },
})
const MAX_OBJECTIVE_CONTEXT_OBSERVATION_DETAILS = 8
const MAX_OBJECTIVE_CONTEXT_OBSERVATION_BYTES = 524_288
function objectiveContextObservationSpec(content) {
  const keys = Object.keys(content).sort()
  const toolResult = OBJECTIVE_CONTEXT_OBSERVATION_SPECS.tool_result
  if (!keys.some(key => !toolResult.fields.includes(key)) && toolResult.required.every(key => Object.hasOwn(content, key))
    && typeof content.toolCallId === "string" && typeof content.toolName === "string" && typeof content.status === "string") {
    return { category: "tool_result", fields: toolResult.fields }
  }
  const category = Object.entries(OBJECTIVE_CONTEXT_OBSERVATION_SPECS).find(([name, spec]) => name !== "tool_result"
    && (typeof spec.kind === "string" && spec.kind === content.kind
      || typeof spec.schemaVersion === "string" && spec.schemaVersion === content.schemaVersion))
  if (!category) return null
  const [name, spec] = category
  if (keys.some(key => !spec.fields.includes(key)) || spec.required.some(key => !Object.hasOwn(content, key))) return null
  return { category: name, fields: spec.fields }
}
function objectiveContextObservationFingerprints(blocks) {
  if (!Array.isArray(blocks) || blocks.length > MAX_OBJECTIVE_CONTEXT_OBSERVATION_DETAILS) return null
  let totalBytes = 0
  const observations = []
  for (const [position, value] of blocks.entries()) {
    const block = record(value), content = record(block?.content)
    if (!block || typeof block.id !== "string" || !content) { observations.push({ position, unavailable: true }); continue }
    let serialized
    try { serialized = JSON.stringify(content) } catch { observations.push({ position, unavailable: true }); continue }
    if (typeof serialized !== "string") { observations.push({ position, unavailable: true }); continue }
    totalBytes += Buffer.byteLength(serialized, "utf8")
    if (totalBytes > MAX_OBJECTIVE_CONTEXT_OBSERVATION_BYTES) return null
    const spec = objectiveContextObservationSpec(content)
    if (!spec) { observations.push({ position, unavailable: true }); continue }
    try {
      observations.push({ position, category: spec.category, identity: hashArtifactContent({ id: block.id }),
        fields: Object.fromEntries(spec.fields.map(key => [key,
          hashArtifactContent(Object.hasOwn(content, key) ? { present: true, value: content[key] } : { present: false })])) })
    } catch { observations.push({ position, unavailable: true }) }
  }
  const identities = observations.filter(observation => !observation.unavailable).map(observation => observation.identity)
  return new Set(identities).size === identities.length ? observations : null
}
function objectiveContextBlockGroups(context) {
  const blocks = record(context)?.blocks
  if (!Array.isArray(blocks) || blocks.length > 128) return null
  const groups = new Map()
  for (const value of blocks) {
    const block = record(value)
    if (!block || Object.keys(block).sort().join(",") !== "content,id,layer,role,source,trust" || typeof block.id !== "string") return null
    const kind = Object.fromEntries(Object.entries(OBJECTIVE_CONTEXT_BLOCK_KINDS).map(([field, allowed]) => [
      field, allowed.has(block[field]) ? block[field] : "other",
    ]))
    const key = JSON.stringify(kind), group = groups.get(key) ?? { kind, blocks: [] }
    group.blocks.push(value)
    groups.set(key, group)
  }
  return [...groups.values()].map(group => ({ kind: group.kind, count: group.blocks.length, digest: hashArtifactContent(group.blocks),
    ...(JSON.stringify(group.kind) === JSON.stringify(OBJECTIVE_CONTEXT_OBSERVATION_KIND)
      ? { observationFingerprints: objectiveContextObservationFingerprints(group.blocks) } : {}) }))
    .sort((left, right) => JSON.stringify(left.kind).localeCompare(JSON.stringify(right.kind)))
}
const objectiveContextFingerprintSteps = new Set()
const originalBindAgendaStepContext = TurnExecutionEventWriter.prototype.bindAgendaStepContext
function writePrivateObjectiveDiagnostic(value) {
  try { writeSync(3, value + "\n") } catch { /* Missing diagnostic pipe leaves the comparison unavailable. */ }
}
TurnExecutionEventWriter.prototype.bindAgendaStepContext = function(context, enabled) {
  originalBindAgendaStepContext.call(this, context, enabled)
  if (ids.captureObjectiveContextFingerprint !== true || mode !== "resume-discovery" || enabled !== true) return
  const identity = record(this.options?.identity), source = record(context)
  if (!identity || identity.kind !== "turn" || identity.turnId !== ids.turnId || identity.taskId !== ids.rootTaskId
    || identity.rootTaskId !== ids.rootTaskId || !source || source.turnId !== ids.turnId
    || typeof source.stepId !== "string" || objectiveContextFingerprintSteps.has(source.stepId)) return
  objectiveContextFingerprintSteps.add(source.stepId)
  const phase = ids.boundedV1ObjectiveResume === true ? "worker_three" : "worker_two"
  try {
    const fields = Object.fromEntries(OBJECTIVE_CONTEXT_FINGERPRINT_FIELDS.map(key => {
      const present = Object.hasOwn(source, key)
      let value = source[key]
      if (key === "inputThroughSequence" && typeof value === "bigint") value = value.toString()
      return [key, hashArtifactContent(present ? { present: true, value } : { present: false })]
    }))
    const blockGroups = objectiveContextBlockGroups(source)
    writePrivateObjectiveDiagnostic(JSON.stringify({ schemaVersion: OBJECTIVE_CONTEXT_FINGERPRINT_SCHEMA,
      phase, fields, blockGroups, unlistedFieldPresent: Object.keys(source).some(key => !OBJECTIVE_CONTEXT_FINGERPRINT_FIELDS.includes(key)) }))
  } catch {
    writePrivateObjectiveDiagnostic(JSON.stringify({ schemaVersion: OBJECTIVE_CONTEXT_FINGERPRINT_SCHEMA,
      phase, available: false }))
  }
}
process.stdin.setEncoding("utf8")
function onStdinData(chunk) {
  stdinBuffer += chunk
  const lines = stdinBuffer.split("\n")
  stdinBuffer = lines.pop() ?? ""
  for (const command of lines.map(line => line.trim()).filter(Boolean)) { const waiters = commandWaiters.get(command), resolve = waiters?.shift()
    if (resolve) { if (!waiters.length) commandWaiters.delete(command); resolve() } else queuedCommands.push(command) }
}
process.stdin.on("data", onStdinData)
function say(value) { process.stdout.write(value + "\n") }
const SUCCESSIVE_RECOVERY_TRACE_PREFIX = "WORKER_B_RECOVERY_PREDICATE_TRACE "
const SUCCESSIVE_RECOVERY_STAGES = new Set(["candidate_not_seen", "candidate_seen", "session_lock_mismatch", "turn_lock_mismatch",
  "expiry_preview_rejected", "root_turn_not_recoverable", "task_lock_parity_mismatch", "recovery_clock_missing",
  "lease_expiry_fence_mismatch", "unsettled_external_call_rejected", "durable_wait_graph_blocked",
  "task_graph_transition_blocked", "task_graph_finish_blocked", "task_update_rejected"])
const SUCCESSIVE_WAIT_PROJECTION_STAGES = new Set(["invalid_input", "wait_row_count", "wait_validation", "lease_fence_validation",
  "wait_timestamp_validation", "timeout_validation", "target_validation", "target_match_validation", "call_result_validation",
  "call_timestamp_validation", "call_contract_validation", "safe_serialization_validation", "optimistic_update_missed"])
const SUCCESSIVE_WAIT_PROJECTION_DISPOSITIONS = new Set(["skipped", "repaired", "already_current", "rejected"])
const SUCCESSIVE_DISPATCH_KEYS = ["present", "payloadValid", "task", "session", "root", "owner", "generation", "published"]
function boundedRecoveryCount(value) { return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, 10_000) : 0 }
const SCOUT_CLAIM_STAGES = new Set(["not_started", "pool_checkout", "begin", "session_lock", "user_scope",
  "task_binding", "turn_lock", "session_admission", "root_lock", "task_lock", "dispatch_lock", "running_count",
  "wait_lookup", "graph", "task_update", "commit", "rollback", "client_release", "unknown_statement"])
function boundedClaimCounter(value, maximum = 10_000) {
  return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, maximum) : 0
}
function scoutClaimPoolValue(value, maximum = 10_000) {
  return Number.isSafeInteger(value) && value >= 0 && value <= maximum ? value : null
}
function scoutClaimPoolState() {
  return { max: 5, total: scoutClaimPoolValue(pool.totalCount, 5), idle: scoutClaimPoolValue(pool.idleCount, 5),
    waiting: Number.isSafeInteger(pool.waitingCount) && pool.waitingCount >= 0 ? Math.min(pool.waitingCount, 10_000) : null }
}
function refreshScoutClaimPoolState(observation) { observation.pool = scoutClaimPoolState() }
function newScoutClaimObservation() {
  const observation = {
    scope: "not_started", claimOutcome: "not_started", stage: "not_started", stageOutcome: "not_started",
    instrumentation: "not_started", queryCount: 0, queryReturnedCount: 0, queryRejectedCount: 0,
    unknownStatementCount: 0, lastRejectedStage: null, clientAcquired: false, clientReleased: false,
    pool: scoutClaimPoolState(),
  }
  scoutClaimTraceInternals.set(observation, { querySequence: 0, activeQuerySequence: 0 })
  return observation
}
function setScoutClaimStage(observation, stage, outcome) {
  observation.stage = SCOUT_CLAIM_STAGES.has(stage) ? stage : "unknown_statement"
  observation.stageOutcome = outcome
  if (outcome === "rejected") observation.lastRejectedStage = observation.stage
  refreshScoutClaimPoolState(observation)
}
function scoutClaimQueryStage(value, observation) {
  const query = typeof value === "string" ? value
    : value && typeof value === "object" && typeof value.text === "string" ? value.text : ""
  const sql = query.replace(/\s+/g, " ").trim().toLowerCase()
  if (sql === "begin" || sql.startsWith("begin ")) return "begin"
  if (sql === "commit" || sql.startsWith("commit ")) return "commit"
  if (sql === "rollback" || sql.startsWith("rollback ")) return "rollback"
  if (sql.includes("set_config('app.user_id'")) return "user_scope"
  if (sql.startsWith("update \"sub_agent_tasks\"") && sql.includes("set \"status\" = 'running'")) return "task_update"
  if (scoutClaimGraphStarted.has(observation)) return "graph"
  if (sql.includes("\"agent_items\"") || sql.includes("\"agent_events\"") || sql.includes("task_graph")) {
    scoutClaimGraphStarted.add(observation)
    return "graph"
  }
  if (sql.includes("\"agent_sessions\"")) return sql.includes("for update") ? "session_lock" : "session_admission"
  if (sql.includes("\"agent_turns\"") && sql.includes("for update")) return "turn_lock"
  if (sql.includes("\"agent_outbox\"")) return "dispatch_lock"
  if (sql.includes("\"agent_wait_conditions\"")) return "wait_lookup"
  if (sql.includes("\"sub_agent_tasks\"")) {
    if (sql.includes("count(*)")) return "running_count"
    if (sql.includes("for update")) return sql.includes("\"roottaskid\"") ? "task_lock" : "root_lock"
    if (sql.includes("\"parenttaskid\"")) {
      scoutClaimGraphStarted.add(observation)
      return "graph"
    }
    if (sql.includes("\"turnid\"") && sql.includes("\"roottaskid\"")) return "task_binding"
  }
  return "unknown_statement"
}
function observeScoutClaimClient(client, observation) {
  if (!client || typeof client.query !== "function" || typeof client.release !== "function") {
    observation.instrumentation = "unavailable"
    return client
  }
  const originalQuery = client.query, originalRelease = client.release
  const queryDescriptor = Object.getOwnPropertyDescriptor(client, "query")
  const releaseDescriptor = Object.getOwnPropertyDescriptor(client, "release")
  const internals = scoutClaimTraceInternals.get(observation)
  const restore = () => {
    if (queryDescriptor) Object.defineProperty(client, "query", queryDescriptor)
    else delete client.query
    if (releaseDescriptor) Object.defineProperty(client, "release", releaseDescriptor)
    else delete client.release
  }
  try {
    const observedQuery = function (...args) {
      if (scoutClaimObservationContext.getStore() !== observation) return Reflect.apply(originalQuery, client, args)
      const stage = scoutClaimQueryStage(args[0], observation), sequence = ++internals.querySequence
      internals.activeQuerySequence = sequence
      observation.queryCount = boundedClaimCounter(observation.queryCount + 1)
      if (stage === "unknown_statement") observation.unknownStatementCount = boundedClaimCounter(observation.unknownStatementCount + 1)
      setScoutClaimStage(observation, stage, "entered")
      let result
      try { result = Reflect.apply(originalQuery, client, args) }
      catch (error) {
        observation.queryRejectedCount = boundedClaimCounter(observation.queryRejectedCount + 1)
        setScoutClaimStage(observation, stage, "rejected")
        throw error
      }
      try {
        const then = result && (typeof result === "object" || typeof result === "function") ? result.then : undefined
        if (typeof then === "function") {
          then.call(result, () => {
            observation.queryReturnedCount = boundedClaimCounter(observation.queryReturnedCount + 1)
            if (internals.activeQuerySequence === sequence) setScoutClaimStage(observation, stage, "returned")
          }, () => {
            observation.queryRejectedCount = boundedClaimCounter(observation.queryRejectedCount + 1)
            if (internals.activeQuerySequence === sequence) setScoutClaimStage(observation, stage, "rejected")
            else observation.lastRejectedStage = stage
          })
        } else {
          observation.queryReturnedCount = boundedClaimCounter(observation.queryReturnedCount + 1)
          if (internals.activeQuerySequence === sequence) setScoutClaimStage(observation, stage, "returned")
        }
      } catch { /* Observation failures never change the original query result. */ }
      return result
    }
    const observedRelease = function (...args) {
      if (scoutClaimObservationContext.getStore() !== observation) return Reflect.apply(originalRelease, client, args)
      setScoutClaimStage(observation, "client_release", "entered")
      try { restore() } catch { observation.instrumentation = "unavailable" }
      try {
        const result = Reflect.apply(originalRelease, client, args)
        observation.clientReleased = true
        setScoutClaimStage(observation, "client_release", "returned")
        return result
      } catch (error) {
        setScoutClaimStage(observation, "client_release", "rejected")
        throw error
      }
    }
    Object.defineProperty(client, "query", { value: observedQuery, configurable: true, writable: true })
    Object.defineProperty(client, "release", { value: observedRelease, configurable: true, writable: true })
    observation.instrumentation = "available"
  } catch {
    try { restore() } catch { /* The inactive wrapper still forwards the original methods. */ }
    observation.instrumentation = "unavailable"
  }
  return client
}
const scoutClaimObservedPool = new Proxy(pool, {
  get(target, property) {
    if (property !== "connect") {
      const value = Reflect.get(target, property, target)
      return typeof value === "function" ? value.bind(target) : value
    }
    const connect = Reflect.get(target, property, target)
    return function (...args) {
      const observation = scoutClaimObservationContext.getStore()
      if (!observation || args.length !== 0) return Reflect.apply(connect, target, args)
      observation.instrumentation = "pending"
      setScoutClaimStage(observation, "pool_checkout", "entered")
      let checkout
      try { checkout = Reflect.apply(connect, target, args) }
      catch (error) {
        observation.instrumentation = "unavailable"
        setScoutClaimStage(observation, "pool_checkout", "rejected")
        throw error
      }
      if (!checkout || typeof checkout.then !== "function") {
        observation.instrumentation = "unavailable"
        observation.clientAcquired = Boolean(checkout)
        setScoutClaimStage(observation, "pool_checkout", "returned")
        return observeScoutClaimClient(checkout, observation)
      }
      return checkout.then(client => {
        observation.clientAcquired = true
        setScoutClaimStage(observation, "pool_checkout", "returned")
        return observeScoutClaimClient(client, observation)
      }, error => {
        observation.instrumentation = "unavailable"
        setScoutClaimStage(observation, "pool_checkout", "rejected")
        throw error
      })
    }
  },
})
function recoveryTraceBoolean(value) { return typeof value === "boolean" ? value : null }
function armSubagentRecoveryTrace() {
  const target = process.env.AGENT_RUNTIME_PG_TEST_RECOVERY_TRACE_TASK_ID
  const supportedMode = mode === "resume-successive-replan"
    || mode === "resume-discovery" && ids.scoutHistoryWitness === true
  if (!supportedMode || process.env.NODE_ENV !== "test"
    || typeof target !== "string" || !target || target.length > 256
    || mode === "resume-discovery" && (!hasScoutRestartScope() || target !== ids.scoutTaskId)) return
  subagentRecoveryTrace = { scanCount: 0, candidateNotSeenScanCount: 0, candidateSeenScanCount: 0,
    maxRecoveryPageCount: 0, maxFirstPageCandidateCount: 0, singleFullPageScanCount: 0, pagesTruncatedScanCount: 0,
    targetSeen: false, firstTargetSeenRejectionStage: null, waitProjectionDisposition: null,
    waitProjectionStage: null, childWaitResumable: null, waitRegistrationFound: null,
    waitRegistrationRejected: null, blockingExternalCall: null, dispatch: null, malformedTrace: false,
    ...(mode === "resume-discovery" && ids.scoutHistoryWitness === true ? { scoutRestartOperations: {
      scanCallCount: 0, lastScanEntered: false, lastScanReturned: false, lastScanPhase: "not_started",
      lastScanTargetRecovered: null, scanHorizonComparable: false,
      claimLookupCount: 0, claimCallCount: 0, lastClaimPhase: "not_started",
      lastClaimOutcome: "none", executeCallCount: 0, lastExecutePhase: "not_started",
      claimObservation: newScoutClaimObservation(),
    } } : {}) }
  const originalInfo = console.info.bind(console)
  console.info = (...args) => {
    const line = args[0]
    if (typeof line !== "string" || !line.startsWith(SUCCESSIVE_RECOVERY_TRACE_PREFIX)) return originalInfo(...args)
    try {
      const source = record(JSON.parse(line.slice(SUCCESSIVE_RECOVERY_TRACE_PREFIX.length)))
      const stage = source && SUCCESSIVE_RECOVERY_STAGES.has(source.rejectionStage) ? source.rejectionStage : null
      const pages = source && Array.isArray(source.pages) ? source.pages : null
      const pageCount = source && Number.isSafeInteger(source.pageCount) && source.pageCount >= 0
        && source.pageCount <= 10_000 ? source.pageCount : null
      const pageSummaries = pages?.map(record)
      const malformedPage = pageSummaries?.some(page => {
        if (!page || Object.keys(page).sort().join(",") !== "candidates,cursorUsed,page,targetSeen") return true
        return !Number.isSafeInteger(page.page) || page.page < 1 || page.page > pageCount
          || !Number.isSafeInteger(page.candidates) || page.candidates < 0 || page.candidates > 50
          || typeof page.targetSeen !== "boolean" || typeof page.cursorUsed !== "boolean"
      }) ?? true
      if (!source || !stage || !pages || pages.length > 16 || pageCount === null
        || typeof source.pagesTruncated !== "boolean"
        || !pageSummaries || malformedPage) {
        subagentRecoveryTrace.malformedTrace = true
        return
      }
      const targetSeen = pages.some(page => record(page)?.targetSeen === true)
      subagentRecoveryTrace.scanCount = boundedRecoveryCount(subagentRecoveryTrace.scanCount + 1)
      subagentRecoveryTrace.maxRecoveryPageCount = Math.max(subagentRecoveryTrace.maxRecoveryPageCount, pageCount)
      const firstPageCandidateCount = pageSummaries[0]?.candidates ?? 0
      subagentRecoveryTrace.maxFirstPageCandidateCount = Math.max(subagentRecoveryTrace.maxFirstPageCandidateCount, firstPageCandidateCount)
      if (pageCount === 1 && firstPageCandidateCount === 50) {
        subagentRecoveryTrace.singleFullPageScanCount = boundedRecoveryCount(subagentRecoveryTrace.singleFullPageScanCount + 1)
      }
      if (source.pagesTruncated) {
        subagentRecoveryTrace.pagesTruncatedScanCount = boundedRecoveryCount(subagentRecoveryTrace.pagesTruncatedScanCount + 1)
      }
      if (targetSeen) {
        subagentRecoveryTrace.targetSeen = true
        subagentRecoveryTrace.candidateSeenScanCount = boundedRecoveryCount(subagentRecoveryTrace.candidateSeenScanCount + 1)
        if (subagentRecoveryTrace.firstTargetSeenRejectionStage === null) {
          subagentRecoveryTrace.firstTargetSeenRejectionStage = stage
          subagentRecoveryTrace.waitProjectionDisposition = SUCCESSIVE_WAIT_PROJECTION_DISPOSITIONS.has(source.waitProjectionDisposition)
            ? source.waitProjectionDisposition : "other"
          subagentRecoveryTrace.waitProjectionStage = SUCCESSIVE_WAIT_PROJECTION_STAGES.has(source.waitProjectionStage)
            ? source.waitProjectionStage : source.waitProjectionStage === undefined ? null : "other"
          subagentRecoveryTrace.childWaitResumable = recoveryTraceBoolean(source.childWaitResumable)
          subagentRecoveryTrace.waitRegistrationFound = recoveryTraceBoolean(source.waitRegistrationFound)
          subagentRecoveryTrace.waitRegistrationRejected = recoveryTraceBoolean(source.waitRegistrationRejected)
          subagentRecoveryTrace.blockingExternalCall = recoveryTraceBoolean(source.blockingExternalCall)
          const dispatch = record(source.dispatch)
          subagentRecoveryTrace.dispatch = dispatch ? Object.fromEntries(SUCCESSIVE_DISPATCH_KEYS.map(key =>
            [key, recoveryTraceBoolean(dispatch[key])])) : null
        }
      } else if (stage === "candidate_not_seen") {
        subagentRecoveryTrace.candidateNotSeenScanCount = boundedRecoveryCount(subagentRecoveryTrace.candidateNotSeenScanCount + 1)
      }
    } catch { subagentRecoveryTrace.malformedTrace = true }
  }
}
function emitSubagentRecoveryTrace() {
  if (!subagentRecoveryTrace || subagentRecoveryTraceEmitted) return
  subagentRecoveryTraceEmitted = true
  if (subagentRecoveryTrace.scoutRestartOperations?.claimObservation) refreshScoutClaimPoolState(subagentRecoveryTrace.scoutRestartOperations.claimObservation)
  const marker = mode === "resume-discovery" ? "P3_DISCOVERY_SCOUT_RECOVERY_TRACE " : "P3_SUCCESSIVE_REPLAN_RECOVERY_TRACE "
  say(marker + JSON.stringify(subagentRecoveryTrace))
}
function noReservationUsageAuthorization() {
  return {
    outputReservationRequired: false,
    maxOutputTokens: null,
    settle: async () => undefined,
    settleUnknown: async (_settlement) => undefined,
  }
}
const ARCHIVED_WAIT_PROGRESS_PHASES = new Set([
  "model_stream_entered", "tools_validated", "root_identity_validated", "child_create_started", "child_create_failed",
  "child_created", "child_claim_started", "child_claim_failed", "child_claimed", "child_finish_started",
  "child_finish_failed", "child_finished", "child_pending", "wait_call_emitted", "model_stream_failed",
])
const ARCHIVED_WAIT_ERROR_KINDS = new Set(["none", "error", "type_error", "range_error", "syntax_error", "non_error"])
const MODEL_START_FAILURE_CODES = new Set([
  "agenda_context_model_start_scope_invalid", "agenda_context_model_start_receipt_missing",
  "committed_agenda_model_start_invalid", "pre_agenda_commit_unconfirmed", "session_pause_requested",
])
const MODEL_START_FAILURE_MESSAGES = new Map([
  ["agenda_context_model_start_scope_invalid", "agenda_context_model_start_scope_invalid"],
  ["agenda_context_model_start_receipt_missing", "agenda_context_model_start_receipt_missing"],
  ["committed_agenda_model_start_invalid", "committed_agenda_model_start_invalid"],
  ["pre_agenda_commit_unconfirmed", "pre_agenda_commit_unconfirmed"],
])
function archivedWaitFailureKind(error) {
  try {
    if (error instanceof TypeError) return "type_error"
    if (error instanceof RangeError) return "range_error"
    if (error instanceof SyntaxError) return "syntax_error"
    return error instanceof Error ? "error" : "non_error"
  } catch {
    return "non_error"
  }
}
function objectiveModelStartFailure(error) {
  const code = record(error)?.code
  const message = error instanceof Error ? error.message : ""
  const knownCode = MODEL_START_FAILURE_CODES.has(code) ? code : MODEL_START_FAILURE_MESSAGES.get(message)
  const sqlState = typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : null
  return { failure: knownCode ?? safeFailureCategory(error), sqlState }
}
async function objectiveAgendaContextBindingDiagnostic(pool, input) {
  const binding = inspectAgendaContextBinding(input)
  if (!binding || typeof input?.causationId !== "string") {
    return { available: false, receiptPresent: false, contextDigestMatchesCurrent: false }
  }
  let client
  let transactionOpen = false
  try {
    client = await pool.connect()
    await client.query("BEGIN")
    transactionOpen = true
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", binding.scope.userId])
    const storedDigest = await readAgendaContextBindingDigest(client, binding.scope, binding.scope.stepId, input.causationId)
    await client.query("COMMIT")
    transactionOpen = false
    return { available: true, receiptPresent: typeof storedDigest === "string", contextDigestMatchesCurrent: storedDigest === binding.digest }
  } catch {
    if (client && transactionOpen) await client.query("ROLLBACK").catch(() => undefined)
    return { available: false, receiptPresent: false, contextDigestMatchesCurrent: false }
  } finally { client?.release() }
}
async function inspectObjectiveModelStartInput(pool, input, ids, workerLeaseOwnerIds, deliveryEvidence, requireDeliveryEvidence = false) {
  if (input?.type !== "model.started") return { admitted: false, reason: "not_model_started" }
  const owner = record(input?.owner), payload = record(input?.payload)
  const stepId = input?.correlationId
  if (typeof ids.rootTaskId !== "string" || owner.kind !== "turn" || owner.userId !== ids.userId
    || owner.sessionId !== ids.sessionId || owner.turnId !== ids.turnId || owner.taskId !== ids.rootTaskId
    || owner.rootTaskId !== ids.rootTaskId) return { admitted: false, reason: "event_scope" }
  const ownerMatchesExpected = objectiveModelStartOwnerMatches(
    input, workerLeaseOwnerIds, deliveryEvidence, requireDeliveryEvidence)
  const leaseVersionValid = Number.isSafeInteger(owner.leaseVersion) && owner.leaseVersion > 0
  const leaseExpiryValid = owner.leaseExpiresAt instanceof Date && Number.isFinite(owner.leaseExpiresAt.getTime())
  if (!ownerMatchesExpected || !leaseVersionValid || !leaseExpiryValid) {
    return { admitted: false, reason: "event_lease", ownerMatchesExpected, leaseVersionValid, leaseExpiryValid }
  }
  if (typeof stepId !== "string" || stepId.trim() !== stepId || stepId.length === 0
    || input.idempotencyKey !== `turn:${ids.turnId}:event:model-started:${stepId}` || input.itemId !== null
    || typeof input.causationId !== "string" || input.causationId.trim() !== input.causationId
    || input.causationId.length === 0 || input.actor !== undefined) {
    return { admitted: false, reason: "event_identity" }
  }
  if (Object.keys(payload).sort().join(",") !== "model,provider,taskId" || payload.taskId !== ids.rootTaskId
    || typeof payload.model !== "string" || payload.model.length === 0
    || typeof payload.provider !== "string" || payload.provider.length === 0) {
    return { admitted: false, reason: "event_payload" }
  }
  try {
    const result = await pool.query(`SELECT
      EXISTS (SELECT 1 FROM "agent_steps" AS step
      JOIN "agent_turns" AS turn ON turn."id"=step."turnId" AND turn."sessionId"=step."sessionId"
        AND turn."rootTaskId"=step."taskId"
      JOIN "agent_sessions" AS session ON session."id"=turn."sessionId" AND session."userId"=turn."userId"
      WHERE step."id"=$1 AND step."sessionId"=$2 AND step."turnId"=$3 AND step."taskId"=$4
        AND step."status"='streaming' AND step."completedAt" IS NULL
        AND turn."userId"=$5 AND session."userId"=$5) AS "stepValid",
      EXISTS (SELECT 1 FROM "agent_turns" AS turn
        JOIN "agent_sessions" AS session ON session."id"=turn."sessionId" AND session."userId"=turn."userId"
        WHERE turn."id"=$3 AND turn."sessionId"=$2 AND turn."userId"=$5 AND turn."rootTaskId"=$4
          AND turn."status"='in_progress' AND turn."leaseOwnerId"=$6 AND turn."leaseVersion"=$7
          AND turn."leaseExpiresAt"=$8 AND turn."leaseExpiresAt">clock_timestamp()) AS "leaseValid",
      EXISTS (SELECT 1 FROM "agent_events" AS agenda WHERE agenda."sessionId"=$2
        AND agenda."turnId"=$3 AND agenda."taskId"=$4 AND agenda."correlationId"=$1
        AND agenda."idempotencyKey"=('turn:' || $3 || ':event:cognitive.agenda:' || $1)
        AND agenda."type"='cognitive.agenda' AND agenda."actor"='orchestrator' AND agenda."itemId" IS NULL
        AND agenda."payload"->>'schemaVersion' IN ('agent-harness.cognitive-agenda-receipt.v1','agent-harness.cognitive-agenda-receipt.v2')
        AND agenda."payload"->>'sessionId'=$2 AND agenda."payload"->>'turnId'=$3
        AND agenda."payload"->>'taskId'=$4 AND agenda."payload"->>'stepId'=$1) AS "agendaValid",
      NOT EXISTS (SELECT 1 FROM "agent_events" AS started WHERE started."sessionId"=$2
        AND started."turnId"=$3 AND started."taskId"=$4 AND started."type"='model.started'
        AND started."correlationId"=$1) AS "noPriorModelStart"`,
    [stepId, owner.sessionId, owner.turnId, owner.rootTaskId, owner.userId, owner.ownerId, owner.leaseVersion, owner.leaseExpiresAt])
    const row = result.rows.length === 1 ? result.rows[0] : null
    if (!row) return { admitted: false, reason: "query_result" }
    if (row.stepValid !== true) return { admitted: false, reason: "step_not_active" }
    if (row.leaseValid !== true) return { admitted: false, reason: "lease_not_current" }
    if (row.agendaValid !== true) return { admitted: false, reason: "agenda_missing" }
    if (row.noPriorModelStart !== true) return { admitted: false, reason: "model_start_exists" }
    return { admitted: true, reason: "admitted" }
  } catch { return { admitted: false, reason: "query_error" } }
}
function archivedWaitProgress(phase, progress = 0, errorKind = "none") {
  const safePhase = ARCHIVED_WAIT_PROGRESS_PHASES.has(phase) ? phase : "other"
  const safeProgress = Number.isSafeInteger(progress) && progress >= 0 && progress <= 7 ? progress : 0
  const safeErrorKind = ARCHIVED_WAIT_ERROR_KINDS.has(errorKind)
    ? errorKind : "other"
  say("P3_ARCHIVED_WAIT_PROGRESS " + JSON.stringify({ phase: safePhase, progress: safeProgress, errorKind: safeErrorKind }))
}
function restoredGraphGuardMarker(error) {
  const message = error instanceof Error ? error.message : ""
  let marker = "other"
  if (message === "p3_task_graph_revision_or_snapshot_not_restored") marker = "snapshot_not_restored"
  else if (message.startsWith("p3_task_graph_node_not_restored:")) {
    const key = message.slice("p3_task_graph_node_not_restored:".length)
    marker = key === "source" ? "source_node_not_restored"
      : key === "summary" ? "summary_node_not_restored" : "other_node_not_restored"
  } else if (message === "p3_durable_wait_result_missing") marker = "wait_result_missing"
  else if (message === "p3_discovery_restored_scout_not_completed") marker = "scout_not_completed"
  else if (message === "p3_discovery_replan_tool_missing") marker = "replan_tool_missing"
  else if (message === "p3_discovery_analyst_plan_task_mismatch") marker = "analyst_plan_task_mismatch"
  else if (message === "p3_discovery_analyst_wait_tool_missing") marker = "analyst_wait_tool_missing"
  else if (message === "p3_discovery_analyst_task_missing") marker = "analyst_task_missing"
  else if (message === "p3_discovery_analyst_wait_receipt_invalid") marker = "analyst_wait_receipt_invalid"
  else if (message === "p3_discovery_final_graph_incomplete") marker = "final_graph_incomplete"
  else if (message === "p3_typed_verification_report_not_restored:candidate-count") marker = "source_verification_not_restored"
  else if (message === "p3_typed_verification_report_not_restored:finding-count") marker = "summary_verification_not_restored"
  else if (message.startsWith("p3_restored_graph_source_projection_missing:")) marker = "source_projection_missing"
  return RESTORED_GRAPH_GUARD_MARKERS.has(marker) ? marker : "other"
}
function safeFailureCategory(error) {
  const code = record(error)?.code
  if (typeof code === "string") {
    const category = STEP_ERROR_CLASS_BY_CODE.get(code.toLowerCase())
    if (category) return category
  }
  if (error instanceof Error && error.message === "p3_persisted_plan_ledger_projection_invalid") {
    return "plan_ledger_projection_invalid"
  }
  if (error instanceof Error && error.name === "CoordinationError") return "coordination_scope_error"
  if (error instanceof Error && error.name === "AssertionError") return "task_graph_failure"
  return "other"
}
function safeScoutRestartModelFailureCategory(error, checkingArchivedScoutWait) {
  const category = safeFailureCategory(error)
  if (category !== "other" || !(error instanceof Error)) return category
  switch (error.message) {
    case "p3_discovery_restored_scout_not_completed": return "restored_scout_incomplete"
    case "p3_durable_wait_result_missing": return checkingArchivedScoutWait ? "archived_scout_wait_missing" : "archived_analyst_wait_missing"
    case "p3_discovery_replan_tool_missing": return "analyst_plan_tool_missing"
    case "p3_plan_receipt_missing":
    case "p3_plan_task_ids_missing":
    case "p3_discovery_analyst_plan_task_mismatch": return "analyst_plan_receipt_invalid"
    case "p3_discovery_analyst_wait_tool_missing": return "analyst_wait_tool_missing"
    case "p3_discovery_analyst_task_missing":
    case "p3_discovery_analyst_wait_receipt_invalid": return "analyst_wait_receipt_invalid"
    case "p3_typed_verification_report_not_restored:finding-count": return "analyst_verification_invalid"
    case "p3_discovery_final_graph_incomplete": return "final_graph_incomplete"
    default: return "other"
  }
}
function hasScoutRestartScope() {
  return ids.scoutHistoryWitness === true && ids.scoutTaskId !== ids.rootTaskId
    && [ids.userId, ids.sessionId, ids.turnId, ids.rootTaskId, ids.scoutTaskId].every(value =>
      typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 256)
}
function ownsScoutRestartRow(value) {
  return hasScoutRestartScope() && value?.userId === ids.userId && value.sessionId === ids.sessionId
    && value.turnId === ids.turnId && value.rootTaskId === ids.rootTaskId && value.parentTaskId === ids.rootTaskId
    && value.id === ids.scoutTaskId && value.role === "scout"
}
function ownsScoutRestartRoot(request) {
  const identity = request?.metadata
  return hasScoutRestartScope() && identity?.userId === ids.userId && identity.sessionId === ids.sessionId
    && identity.turnId === ids.turnId && identity.taskId === ids.rootTaskId
}
const scoutRestartStages = new Set()
function scoutRestartCheckpoint(stage) {
  if (scoutRestartStages.has(stage)) return
  scoutRestartStages.add(stage)
  try { say("P3_SCOUT_RESTART_CHECKPOINT " + stage) } catch { /* No effect on the fixture operation. */ }
}
const scoutRestartFailures = new Map([
  ["p3_discovery_restored_scout_not_completed", "scout_projection_incomplete"],
  ["p3_durable_wait_result_missing", "completed_wait_projection_missing"],
  ["p3_discovery_replan_tool_missing", "replan_tool_missing"],
  ["p3_plan_receipt_missing", "analyst_plan_receipt_missing"],
  ["p3_plan_task_ids_missing", "analyst_plan_target_missing"],
  ["p3_discovery_analyst_plan_task_mismatch", "analyst_plan_target_mismatch"],
  ["p3_discovery_analyst_wait_tool_missing", "analyst_wait_tool_missing"],
  ["p3_discovery_analyst_task_missing", "analyst_task_missing"],
  ["p3_discovery_analyst_wait_receipt_invalid", "analyst_wait_receipt_invalid"],
  ["p3_typed_verification_report_not_restored:finding-count", "analyst_verification_missing"],
  ["p3_discovery_final_graph_incomplete", "final_graph_incomplete"],
])
function observeScoutRestartRootFailure(error, request) {
  if (!ownsScoutRestartRoot(request)) return
  const reason = error instanceof Error ? scoutRestartFailures.get(error.message) : undefined
  scoutRestartCheckpoint("root_failure_" + (reason ?? "other"))
}
function scoutRestartWaitObservation(request, callId, taskId, role) {
  const original = record(latestToolResult(request, callId))
  if (!original) return "receipt_absent"
  const exactTarget = values => Array.isArray(values) && values.length === 1 && values[0] === taskId
  const waitId = original.waitId
  if (typeof waitId !== "string" || !waitId || !exactTarget(original.taskIds)) return "scope_mismatch"
  if (original.status === "ready" && exactTarget(original.matchedTaskIds)) return "inline_ready"
  if (original.status !== "waiting" || !Array.isArray(original.matchedTaskIds) || original.matchedTaskIds.length !== 0) return "receipt_other"
  const candidates = request.messages.flatMap(message => message?.content ?? []).filter(part =>
    part?.type === "tool_result" && part.toolUseId === "wait:" + waitId)
  if (candidates.length === 0) return "archive_absent"
  if (candidates.length !== 1 || typeof candidates[0].content !== "string" || candidates[0].isError === true) return "scope_mismatch"
  let outcome
  try { outcome = record(JSON.parse(candidates[0].content)) } catch { return "scope_mismatch" }
  if (outcome?.waitId !== waitId || !exactTarget(outcome.targetTaskIds)) return "scope_mismatch"
  const task = Array.isArray(outcome.tasks) && outcome.tasks.length === 1 ? record(outcome.tasks[0]) : null
  if (task?.taskId !== taskId || task.role !== role) return "scope_mismatch"
  if (outcome.status === "timed_out" && Array.isArray(outcome.matchedTaskIds) && outcome.matchedTaskIds.length === 0) return "archive_timed_out"
  if (outcome.status === "ready" && exactTarget(outcome.matchedTaskIds) && task.status === "completed") return "archive_ready"
  return "archive_other"
}
let observedScoutClaimOwner
function scoutRestartTaskStore() {
  const observationEnabled = mode === "resume-discovery" && ids.scoutHistoryWitness === true
    && Boolean(subagentRecoveryTrace?.scoutRestartOperations?.claimObservation)
  const store = new PgSubagentTaskStore(observationEnabled ? scoutClaimObservedPool : pool, 12_000)
  if (!hasScoutRestartScope() || !record(ids.historyReference)) return store
  const recover = store.recoverExpired.bind(store), claim = store.claim.bind(store), finish = store.finish.bind(store)
  store.recoverExpired = async input => {
    const trace = subagentRecoveryTrace?.scoutRestartOperations
    if (trace) {
      trace.scanCallCount = boundedRecoveryCount(trace.scanCallCount + 1)
      trace.lastScanEntered = true
      trace.lastScanReturned = false
      trace.lastScanPhase = "entered"
      trace.lastScanTargetRecovered = null
    }
    try {
      const recovered = await recover(input)
      const targetRecovered = recovered.some(task => ownsScoutRestartRow(task))
      if (trace) {
        trace.lastScanReturned = true
        trace.lastScanPhase = "returned"
        trace.lastScanTargetRecovered = targetRecovered
      }
      if (recovered.some(task => ownsScoutRestartRow(task) && task.attemptCount === 1
        && task.status === "queued" && task.leaseOwner === null && task.leaseExpiresAt === null)) {
        scoutRestartCheckpoint("expired_scout_attempt_recovered")
      }
      return recovered
    } catch (error) {
      if (trace) {
        trace.lastScanReturned = false
        trace.lastScanPhase = "rejected"
      }
      throw error
    }
  }
  const get = store.get.bind(store)
  store.get = async (taskId, sessionId) => {
    if (taskId !== ids.scoutTaskId || sessionId !== ids.sessionId) return get(taskId, sessionId)
    const trace = subagentRecoveryTrace?.scoutRestartOperations
    if (trace) {
      trace.claimLookupCount = boundedRecoveryCount(trace.claimLookupCount + 1)
      trace.lastClaimPhase = "lookup_entered"
      trace.lastClaimOutcome = "none"
    }
    try {
      const current = await get(taskId, sessionId)
      if (trace) {
        trace.lastClaimPhase = "lookup_returned"
        trace.lastClaimOutcome = current ? "task_present" : "task_absent"
      }
      return current
    } catch (error) {
      if (trace) {
        trace.lastClaimPhase = "lookup_rejected"
        trace.lastClaimOutcome = "none"
      }
      throw error
    }
  }
  store.claim = async input => {
    const targetClaim = input?.taskId === ids.scoutTaskId && input?.sessionId === ids.sessionId
      && input?.rootTaskId === ids.rootTaskId
    if (!targetClaim) return claim(input)
    const trace = subagentRecoveryTrace?.scoutRestartOperations
    if (trace) {
      trace.claimCallCount = boundedRecoveryCount(trace.claimCallCount + 1)
      trace.lastClaimPhase = "store_claim_entered"
      trace.lastClaimOutcome = "none"
    }
    const observation = trace?.claimObservation
    const observeClaim = observation?.scope === "not_started"
    try {
      if (observeClaim && observation) {
        observation.scope = "exact_scout_attempt"
        observation.claimOutcome = "entered"
      }
      const claimed = await (observeClaim && observation
        ? scoutClaimObservationContext.run(observation, () => claim(input))
        : claim(input))
      if (trace) {
        trace.lastClaimPhase = "store_claim_returned"
        trace.lastClaimOutcome = claimed === null ? "empty"
          : ownsScoutRestartRow(claimed) ? claimed.attemptCount === 2 ? "target_attempt_two" : "target_other_attempt"
            : "other"
      }
      if (observeClaim && observation) observation.claimOutcome = "returned"
      return claimed
    } catch (error) {
      if (trace) {
        trace.lastClaimPhase = "store_claim_rejected"
        trace.lastClaimOutcome = "none"
      }
      if (observeClaim && observation) observation.claimOutcome = "rejected"
      throw error
    }
  }
  store.finish = async input => {
    const status = await finish(input)
    if (status === "completed" && input.taskId === ids.scoutTaskId && input.sessionId === ids.sessionId
      && input.attemptCount === 2 && observedScoutClaimOwner && input.ownerId === observedScoutClaimOwner) {
      scoutRestartCheckpoint("scout_attempt_two_completed")
    }
    return status
  }
  return store
}
function assertSafeFailureCategoryProjection() {
  const known = safeFailureCategory(new Error("p3_persisted_plan_ledger_projection_invalid"))
  const unknown = safeFailureCategory(new Error("p3_persisted_plan_ledger_projection_invalid:private-detail"))
  const sharedWaitError = new Error("p3_durable_wait_result_missing")
  if (known !== "plan_ledger_projection_invalid" || unknown !== "other"
    || safeScoutRestartModelFailureCategory(sharedWaitError, true) !== "archived_scout_wait_missing"
    || safeScoutRestartModelFailureCategory(sharedWaitError, false) !== "archived_analyst_wait_missing"
    || safeScoutRestartModelFailureCategory(new Error("p3_durable_wait_result_missing:private-detail"), true) !== "other"
    || safeFailureCategory(sharedWaitError) !== "other") {
    throw new Error("p3_failure_category_projection_self_test_failed")
  }
}
function captureModelStreamFailure(model, onFailure) {
  return {
    ...model,
    stream(request) {
      return (async function* () {
        try {
          for await (const event of model.stream(request)) yield event
        } catch (error) {
          onFailure(error, request)
          throw error
        }
      })()
    },
  }
}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)) }
function waitForCommand(command) {
  const index = queuedCommands.indexOf(command)
  if (index >= 0) { queuedCommands.splice(index, 1); return Promise.resolve() }
  return new Promise(resolve => { const waiters = commandWaiters.get(command) ?? []; waiters.push(resolve); commandWaiters.set(command, waiters) })
}
function record(value) { return value && typeof value === "object" && !Array.isArray(value) ? value : null }
function assertNoPrivateArtifactFixtureData(value, serializedValue = rawIds) {
  const serialized = typeof serializedValue === "string" ? serializedValue : ""
  if (/(?:^|[,{])\s*"(?:body|draftBody|artifactRef|artifactReference)"\s*:/i.test(serialized)
    || /AC6_(?:PRIVATE_COVER_LETTER_|TRANSIENT_(?:JOB|RESUME|PERSONA)_SOURCE_)/.test(serialized)) {
    throw new Error("p3_second_worker_fixture_input_contains_private_artifact_data")
  }
  const visit = current => {
    if (typeof current === "string") return /AC6_(?:PRIVATE_COVER_LETTER_|TRANSIENT_(?:JOB|RESUME|PERSONA)_SOURCE_)/.test(current)
    if (Array.isArray(current)) return current.some(visit)
    const row = record(current)
    if (!row) return false
    return Object.entries(row).some(([key, child]) => {
      const normalized = key.replace(/[-_]/g, "").toLowerCase()
      return ["body", "draftbody", "artifactref", "artifactreference"].includes(normalized) || visit(child)
    })
  }
  if (visit(value)) throw new Error("p3_second_worker_fixture_input_contains_private_artifact_data")
}
function assertPrivateArtifactFixtureGuardSelfTest() {
  const safeInput = { selectedJob: { jobId: "p3-selected-job-fixture", expectedBodyHash: "sha256:fixture" } }
  assertNoPrivateArtifactFixtureData(safeInput, JSON.stringify(safeInput))
  const rejectedInputs = [
    { value: { nested: { selectedJob: { body: "AC6_PRIVATE_COVER_LETTER_fixture" } } } },
    { value: { runtime: { task: { context: { artifactRef: { artifactId: "private-ref" } } } } } },
    { value: { fixturePayload: { draft_body: "AC6_PRIVATE_COVER_LETTER_fixture" } } },
    { value: { nested: { safe: true } }, serialized: '{"nested":{"body":"AC6_PRIVATE_COVER_LETTER_fixture"},"nested":{"safe":true}}' },
    { value: { nested: { privateText: "AC6_PRIVATE_COVER_LETTER_fixture" } } },
    { value: { selectedJob: { source: "AC6_TRANSIENT_JOB_SOURCE_W2_fixture" } } },
    { value: { selectedJob: { source: "AC6_TRANSIENT_RESUME_SOURCE_W2_fixture" } } },
    { value: { selectedJob: { source: "AC6_TRANSIENT_PERSONA_SOURCE_W2_fixture" } } },
  ]
  for (const item of rejectedInputs) {
    let rejected = false
    try { assertNoPrivateArtifactFixtureData(item.value, item.serialized ?? JSON.stringify(item.value)) }
    catch (error) { rejected = error instanceof Error && error.message === "p3_second_worker_fixture_input_contains_private_artifact_data" }
    if (!rejected) throw new Error("p3_private_artifact_fixture_guard_self_test_failed")
  }
}
function assertDisposableServiceUrls() {
  const successiveMode = mode === "park-successive-replan" || mode === "resume-successive-replan"
  const localSuccessiveProof = successiveMode && process.env.AGENT_REPLAN_PROOF_LOCAL_DISPOSABLE === "1"
  const databaseValue = process.env.AGENT_RUNTIME_PG_TEST_URL
  const databaseConfiguredValue = process.env.DATABASE_URL
  const redisTestValue = process.env.AGENT_TURN_REDIS_TEST_URL
  const redisConfiguredValue = process.env.REDIS_URL
  if (process.env.CI !== "true" || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true"
    || process.env.AGENT_TURN_REDIS_TEST_DISPOSABLE !== "true"
    || successiveMode && process.env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true"
    || !databaseValue || !redisTestValue || !redisConfiguredValue) {
    throw new Error("p3_restart_fixture_requires_dedicated_disposable_ci_services")
  }
  try {
    const database = new URL(databaseValue)
    const redisTest = new URL(redisTestValue)
    const redisConfigured = new URL(redisConfiguredValue)
    const localSuccessivePair = (database.port === "15433" && redisTest.port === "16380")
      || (database.port === "15432" && redisTest.port === "16379")
    if (database.protocol !== "postgresql:" || database.hostname !== "127.0.0.1"
      || (localSuccessiveProof ? !localSuccessivePair : database.port !== "5432")
      || database.username !== "postgres" || database.password !== "postgres"
      || database.pathname !== "/applymate_agent_brain_ci" || database.search || database.hash
      || successiveMode && databaseConfiguredValue !== databaseValue
      || redisTest.protocol !== "redis:"
      || (localSuccessiveProof ? redisTest.hostname !== "127.0.0.1"
        : !["127.0.0.1", "localhost", "::1", "[::1]"].includes(redisTest.hostname))
      || (!localSuccessiveProof && redisTest.port !== "6379")
      || redisTest.pathname !== "/15" || redisTest.username || redisTest.password
      || redisTest.search || redisTest.hash || redisConfigured.href !== redisTest.href) {
      throw new Error("invalid")
    }
  } catch {
    throw new Error("p3_restart_fixture_rejects_non_disposable_service_urls")
  }
}
async function loadSharedRedisModule() {
  sharedRedisModule ??= await import("../../redis.ts")
  return sharedRedisModule
}
function turnErrorCategory(value) {
  if (typeof value !== "string") return "none"
  const prefix = value.slice(0, 2_000)
  if (prefix.trim().length === 0) return "none"
  const normalized = prefix.toLowerCase()
  if (/\b40p01\b|deadlock detected|deadlock found/.test(normalized)) return "database_deadlock"
  if (/\b40001\b|serialization failure/.test(normalized)) return "database_serialization"
  if (/\b55p03\b|\block_not_available\b|lock timeout/.test(normalized)) return "database_lock_wait"
  if (/\bwait_(?:invalid|scope_error)\b|durablewaithandofferror/.test(normalized)) return "wait_handoff_state"
  if (/\blease_lost\b|turnleaseerror/.test(normalized)) return "turn_lease_state"
  return "other"
}
function modelStepErrorClass(value) {
  if (typeof value !== "string") return "none"
  const code = value.slice(0, 2_000).trim().toLowerCase()
  if (code.length === 0) return "none"
  if (/^task_graph_[a-z0-9_]{1,80}$/.test(code)) return "task_graph_failure"
  return STEP_ERROR_CLASS_BY_CODE.get(code) ?? "other"
}
function fixedEnum(value, allowlist) {
  return value === null || value === undefined ? "none" : typeof value === "string" && allowlist.has(value) ? value : "other"
}
function waitFailureCategory(tool) {
  if (!tool.hasWaitToolCall) return "none"
  const errorClass = modelStepErrorClass(tool.waitToolErrorCode ?? tool.waitToolCallErrorCode)
  if (errorClass !== "none") return errorClass
  if (tool.waitToolCallStatus === "failed") return "generic_tool_execution_failed"
  return tool.hasWaitToolResult ? "none" : "tool_result_missing"
}
function taskStatusCounts(rows) {
  return rows.reduce((counts, row) => {
    const status = fixedEnum(row.status, ROOT_TASK_STATUS_ALLOWLIST)
    const key = status === "none" ? "other" : status
    counts[key] = (counts[key] ?? 0) + Number(row.count)
    return counts
  }, {})
}
function parentSuspensionProjection(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.waits)) return { diagnosticsAvailable: false }
  const matchedWaits = snapshot.waits.filter(wait => wait.matchesLatestWaitToolCall)
  const rootWaits = matchedWaits.filter(wait => wait.parentMatchesRoot)
  return {
    turnStatus: fixedEnum(snapshot.turnStatus, TURN_STATUS_ALLOWLIST),
    rootTaskStatus: snapshot.rootTaskStatus,
    latestModelStepStatus: fixedEnum(snapshot.latestModelStep?.status, STEP_STATUS_ALLOWLIST),
    latestModelStepErrorClass: snapshot.latestModelStep?.errorClass ?? "none",
    planFailureCategory: snapshot.planFailureCategory ?? "none",
    turnErrorCategory: snapshot.turnErrorCategory ?? "none",
    planAccepted: snapshot.planReceiptStatuses.some(status => status === "accepted" || status === "duplicate"),
    waitToolCallStatus: snapshot.waitToolCallStatus,
    waitToolCallLifecycleStatus: fixedEnum(snapshot.waitToolCallLifecycleStatus, ITEM_LIFECYCLE_STATUS_ALLOWLIST),
    waitToolResultLifecycleStatus: fixedEnum(snapshot.waitToolResultLifecycleStatus, ITEM_LIFECYCLE_STATUS_ALLOWLIST),
    waitToolOutputStatus: snapshot.waitToolOutputStatus,
    waitFailureCategory: snapshot.waitFailureCategory,
    waits: {
      count: snapshot.waits.length,
      rootCount: rootWaits.length,
      suspendedRootCount: rootWaits.filter(wait => wait.status === "waiting" && wait.hasSuspendedAt).length,
    },
    waitCallIdempotencyKeyPresent: snapshot.waitCallIdempotencyKeyPresent,
    graphNodeCount: snapshot.graph.nodeCount,
    initialWaitLineage: snapshot.initialWaitLineage,
    targetCounts: {
      requested: snapshot.requestedTaskCount,
      graphMatches: snapshot.requestedGraphMatchCount,
      taskRows: snapshot.requestedTaskRowMatchCount,
      graphRows: snapshot.graphTaskRowMatchCount,
    },
    missingKeys: {
      requestedGraph: snapshot.missingRequestedGraphTaskKeys,
      graphTasks: snapshot.missingGraphTaskKeys,
    },
    childStatusCounts: snapshot.childStatusCounts,
    likelyCause: snapshot.likelyCause,
  }
}
function stringArray(value) {
  let parsed = value
  if (typeof value === "string") {
    try { parsed = JSON.parse(value) } catch { return null }
  }
  return Array.isArray(parsed) && parsed.every(item => typeof item === "string") ? parsed : null
}
function isExpectedSourceProjection(value, jobId = "fixture-job-restart") {
  const projection = record(value), candidates = Array.isArray(projection?.candidates) ? projection.candidates.map(record) : [], candidate = candidates[0]
  return projection?.schemaVersion === "agent-harness.v2.task-graph.result-projection" && projection.trust === "untrusted"
    && projection.availability === "available" && projection.role === "scout" && projection.status === "completed"
    && projection.candidateCount === 1 && projection.evidenceCount === 1 && candidates.length === 1
    && candidate?.jobId === jobId && candidate.source === "greenhouse"
    && Array.isArray(candidate.evidenceKinds) && candidate.evidenceKinds.length === 1 && candidate.evidenceKinds[0] === "job"
}
const SOURCE_PROJECTION_AVAILABILITY = new Set(["available", "unavailable"])
const SOURCE_PROJECTION_ROLES = new Set(["scout", "analyst"])
const SOURCE_PROJECTION_STATUSES = new Set(["completed", "partial"])
const DIAGNOSTIC_COUNT_LIMIT = 99
const CHILD_RUNTIME_SCOPE_DIAGNOSTIC_LIMIT = 12
const CHILD_LEASE_SCOPE_DIAGNOSTIC_LIMIT = 12
const CHILD_LEASE_SCOPE_PHASES = new Set([
  "dispatch_context", "source_wait_state", "source_dispatch_state", "source_lookup", "source_verification",
  "source_completion", "dependent_dispatch", "dependency_context", "follow_up_context", "child_outcome", "child_exception",
  "diagnostic_limit_reached",
])
const RESTART_JOB_SOURCE_ENUMS = new Set(["greenhouse", "lever", "workday", "smartrecruiters", "personio", "jobs.read"])
const RESTART_RESULT_STATUSES = new Set(["completed", "partial", "failed"])
let childRuntimeScopeDiagnosticCount = 0
let childLeaseScopeDiagnosticCount = 0
function diagnosticEnum(value, allowlist) {
  if (value === null || value === undefined) return "missing"
  return typeof value === "string" && allowlist.has(value) ? value : "other"
}
function diagnosticCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, DIAGNOSTIC_COUNT_LIMIT) : null
}
function fixtureScopeMatch(value, expected) {
  return typeof value === "string" && typeof expected === "string" ? value === expected : null
}
function childLeaseScopeDiagnostic(lease, phase) {
  if (childLeaseScopeDiagnosticCount >= CHILD_LEASE_SCOPE_DIAGNOSTIC_LIMIT) return {
    phase: "diagnostic_limit_reached",
    leaseUserMatchesFixture: null,
    leaseSessionMatchesFixture: null,
    leaseTurnMatchesFixture: null,
  }
  childLeaseScopeDiagnosticCount++
  return {
    phase: CHILD_LEASE_SCOPE_PHASES.has(phase) ? phase : "other",
    leaseUserMatchesFixture: fixtureScopeMatch(lease?.userId, ids.userId),
    leaseSessionMatchesFixture: fixtureScopeMatch(lease?.sessionId, ids.sessionId),
    leaseTurnMatchesFixture: fixtureScopeMatch(lease?.turnId, ids.turnId),
  }
}
function emitChildRuntimeScopeDiagnostic(input) {
  if (childRuntimeScopeDiagnosticCount >= CHILD_RUNTIME_SCOPE_DIAGNOSTIC_LIMIT) return
  childRuntimeScopeDiagnosticCount++
  say("P3_CHILD_RUNTIME_SCOPE " + JSON.stringify({
    phase: input.phase,
    sessionMatchesFixture: fixtureScopeMatch(input.sessionId, ids.sessionId),
    turnMatchesFixture: fixtureScopeMatch(input.turnId, ids.turnId),
    userMatchesFixture: fixtureScopeMatch(input.userId, ids.userId),
    taskUserMatchesFixture: fixtureScopeMatch(input.taskUserId, ids.userId),
    modelTaskMatchesLease: fixtureScopeMatch(input.modelTaskId, input.leaseTaskId),
    matchingToolResultCount: diagnosticCount(input.matchingToolResultCount),
    resultJsonParsed: typeof input.resultJsonParsed === "boolean" ? input.resultJsonParsed : null,
    expectedJobPresent: typeof input.expectedJobPresent === "boolean" ? input.expectedJobPresent : null,
    returnedJobCount: diagnosticCount(input.returnedJobCount),
  }))
}
function toolResultDiagnostics(request, callId) {
  const messages = Array.isArray(request?.messages) ? request.messages : []
  let count = 0, latestContent = null
  for (const message of messages) {
    const content = Array.isArray(message?.content) ? message.content : []
    for (const part of content) {
      if (part?.type !== "tool_result" || part.toolUseId !== callId) continue
      count++
      latestContent = typeof part.content === "string" ? part.content : null
    }
  }
  if (latestContent === null) return { count: diagnosticCount(count), parsed: false }
  try { JSON.parse(latestContent); return { count: diagnosticCount(count), parsed: true } }
  catch { return { count: diagnosticCount(count), parsed: false } }
}
async function processRestartVerifierDiagnostic(lease, outcome) {
  const childResult = record(outcome?.result), structured = record(childResult?.structuredResult)
  const evidence = Array.isArray(structured?.evidence) ? structured.evidence.map(record).filter(Boolean) : []
  const jobEvidence = evidence.filter(item => item.kind === "job")
  const firstEvidence = jobEvidence[0]
  const evidenceSource = typeof firstEvidence?.source === "string" ? firstEvidence.source : null
  const rows = await pool.query(`SELECT result."status" AS "itemStatus", call."content"->>'status' AS "callStatus",
      result."content"->>'errorCode' AS "errorCode", jsonb_typeof(result."content"->'output'->'jobs') AS "jobsType",
      CASE WHEN jsonb_typeof(result."content"->'output'->'jobs') = 'array'
        THEN LEAST(jsonb_array_length(result."content"->'output'->'jobs'), ${DIAGNOSTIC_COUNT_LIMIT})::int ELSE NULL END AS "jobCount",
      COALESCE(jsonb_typeof(result."content"->'output'->'jobs') = 'array' AND stats."jobsValidShape", false) AS "jobsValidShape",
      LEAST(COALESCE(stats."matchingJobCount", 0), ${DIAGNOSTIC_COUNT_LIMIT})::int AS "matchingJobCount",
      COALESCE(stats."matchingJobSources", ARRAY[]::text[]) AS "matchingJobSources",
      CASE WHEN $6::text IS NULL THEN NULL ELSE stats."evidenceSourceMatches" END AS "evidenceSourceMatches"
    FROM "agent_items" AS result
    JOIN "agent_steps" AS resultStep ON resultStep."id" = result."stepId" AND resultStep."sessionId" = result."sessionId"
      AND resultStep."turnId" = result."turnId" AND resultStep."taskId" = result."taskId"
    JOIN "agent_items" AS call ON call."stepId" = result."stepId" AND call."sessionId" = result."sessionId"
      AND call."turnId" = result."turnId" AND call."taskId" = result."taskId" AND call."type" = 'tool_call'
      AND call."content"->>'toolCallId' = result."content"->>'toolCallId'
    JOIN "agent_steps" AS callStep ON callStep."id" = call."stepId" AND callStep."sessionId" = call."sessionId"
      AND callStep."turnId" = call."turnId" AND callStep."taskId" = call."taskId"
    LEFT JOIN LATERAL (
      SELECT
        count(*) FILTER (WHERE entry.job->>'id' = $5)::int AS "matchingJobCount",
        COALESCE(bool_and(
          jsonb_typeof(entry.job) = 'object' AND jsonb_typeof(entry.job->'id') = 'string'
          AND length(entry.job->>'id') > 0 AND btrim(entry.job->>'id') = entry.job->>'id'
        ) AND count(DISTINCT entry.job->>'id') = count(*), true) AS "jobsValidShape",
        array_agg(DISTINCT CASE
          WHEN entry.job->'source' IS NULL OR jsonb_typeof(entry.job->'source') = 'null' THEN 'jobs.read'
          WHEN jsonb_typeof(entry.job->'source') = 'string' AND length(entry.job->>'source') BETWEEN 1 AND 256
            AND btrim(entry.job->>'source') = entry.job->>'source'
            THEN CASE WHEN entry.job->>'source' = ANY(ARRAY['greenhouse','lever','workday','smartrecruiters','personio','jobs.read'])
              THEN entry.job->>'source' ELSE 'other' END
          ELSE 'invalid'
        END) FILTER (WHERE entry.job->>'id' = $5) AS "matchingJobSources",
        COALESCE(bool_and(CASE
          WHEN entry.job->'source' IS NULL OR jsonb_typeof(entry.job->'source') = 'null' THEN 'jobs.read' = $6::text
          WHEN jsonb_typeof(entry.job->'source') = 'string' AND length(entry.job->>'source') BETWEEN 1 AND 256
            AND btrim(entry.job->>'source') = entry.job->>'source' THEN entry.job->>'source' = $6::text
          ELSE false
        END) FILTER (WHERE entry.job->>'id' = $5), false) AS "evidenceSourceMatches"
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(result."content"->'output'->'jobs') = 'array'
        THEN result."content"->'output'->'jobs' ELSE '[]'::jsonb END) AS entry(job)
    ) AS stats ON true
    WHERE result."taskId" = $1 AND result."sessionId" = $2 AND result."turnId" = $3 AND resultStep."attempt" = $4
      AND callStep."attempt" = $4 AND result."type" = 'tool_result' AND call."content"->>'toolName' = 'jobs.search'
    ORDER BY resultStep."ordinal" ASC, result."createdAt" ASC, result."id" ASC LIMIT 9`,
  [lease.id, lease.sessionId, lease.turnId, lease.attemptCount, ids.jobId, evidenceSource])
  const persistedReads = rows.rows.slice(0, 8).map(raw => ({
    itemStatus: diagnosticEnum(raw.itemStatus, ITEM_LIFECYCLE_STATUS_ALLOWLIST),
    callStatus: diagnosticEnum(raw.callStatus, TOOL_CALL_STATUS_ALLOWLIST),
    hasErrorCode: typeof raw.errorCode === "string" && raw.errorCode.length > 0,
    jobsType: diagnosticEnum(raw.jobsType, new Set(["array"])),
    jobCount: diagnosticCount(raw.jobCount),
    jobsValidShape: raw.jobsValidShape === true,
    matchingJobCount: diagnosticCount(raw.matchingJobCount),
    matchingJobSources: Array.isArray(raw.matchingJobSources)
      ? [...new Set(raw.matchingJobSources.map(value => diagnosticEnum(value, RESTART_JOB_SOURCE_ENUMS)))].slice(0, 5) : [],
    evidenceSourceMatches: typeof raw.evidenceSourceMatches === "boolean" ? raw.evidenceSourceMatches : null,
  }))
  const claims = Array.isArray(structured?.candidates) ? structured.candidates.map(record).filter(Boolean)
    : Array.isArray(structured?.findings) ? structured.findings.map(record).filter(Boolean) : []
  say("P3_RESTART_VERIFIER_EVIDENCE_DIAGNOSTIC " + JSON.stringify({
    role: lease.role === "scout" || lease.role === "analyst" ? lease.role : "other",
    attempt: diagnosticCount(lease.attemptCount),
    childStatus: diagnosticEnum(outcome?.status, RESTART_RESULT_STATUSES),
    resultStatus: diagnosticEnum(childResult?.status, RESTART_RESULT_STATUSES),
    structuredResultStatus: diagnosticEnum(structured?.status, RESTART_RESULT_STATUSES),
    claimCount: diagnosticCount(claims.length),
    claimJobIdMatches: claims.slice(0, 5).map(item => item.jobId === ids.jobId),
    structuredEvidenceCount: diagnosticCount(evidence.length),
    jobEvidenceCount: diagnosticCount(jobEvidence.length),
    jobEvidence: jobEvidence.slice(0, 5).map(item => ({
      refMatchesRequestedJob: item.ref === ids.jobId,
      source: diagnosticEnum(item.source, RESTART_JOB_SOURCE_ENUMS),
    })),
    persistedSearchOutputCount: diagnosticCount(rows.rows.length),
    persistedSearchOutputLimitReached: rows.rows.length > 8,
    persistedReads,
  }))
}
function sourceProjectionDiagnostic(value) {
  if (value === null || value === undefined) return { category: "absent" }
  const projection = record(value)
  if (!projection) return { category: "invalid", shape: "not_object" }
  const candidates = Array.isArray(projection.candidates) ? projection.candidates : null
  const candidate = candidates?.length === 1 ? record(candidates[0]) : null
  const details = {
    category: "invalid",
    schema: projection.schemaVersion === "agent-harness.v2.task-graph.result-projection"
      ? "expected" : projection.schemaVersion === null || projection.schemaVersion === undefined ? "missing" : "other",
    availability: diagnosticEnum(projection.availability, SOURCE_PROJECTION_AVAILABILITY),
    role: diagnosticEnum(projection.role, SOURCE_PROJECTION_ROLES),
    status: diagnosticEnum(projection.status, SOURCE_PROJECTION_STATUSES),
    candidateCount: diagnosticCount(projection.candidateCount),
    evidenceCount: diagnosticCount(projection.evidenceCount),
    candidateArrayCount: candidates === null ? null : diagnosticCount(candidates.length),
    candidateIdentity: "unchecked",
  }
  if (details.schema !== "expected") return { ...details, category: "wrong_schema" }
  if (projection.trust !== "untrusted") return { ...details, invalidField: "trust" }
  if (details.availability === "unavailable") return { ...details, category: "unavailable" }
  if (details.availability !== "available") return { ...details, invalidField: "availability" }
  if (projection.role !== "scout") return { ...details, category: "wrong_role" }
  if (projection.status !== "completed") return { ...details, category: "wrong_status" }
  if (!candidates || details.candidateCount === null || details.evidenceCount === null) {
    return { ...details, invalidField: "count_or_candidates" }
  }
  if (details.candidateCount !== 1 || details.evidenceCount !== 1 || candidates.length !== 1) {
    return { ...details, category: "wrong_count" }
  }
  if (!candidate || !Array.isArray(candidate.evidenceKinds) || !candidate.evidenceKinds.every(kind => typeof kind === "string")) {
    return { ...details, invalidField: "candidate_shape" }
  }
  const candidateMatches = candidate.jobId === "fixture-job-restart" && candidate.source === "greenhouse"
    && candidate.evidenceKinds.length === 1 && candidate.evidenceKinds[0] === "job"
  return { ...details, category: candidateMatches ? "valid" : "candidate_identity_mismatch", candidateIdentity: candidateMatches ? "match" : "mismatch" }
}
function assertSourceProjectionDiagnostic() {
  const valid = {
    schemaVersion: "agent-harness.v2.task-graph.result-projection", trust: "untrusted", availability: "available",
    role: "scout", status: "completed", candidateCount: 1, evidenceCount: 1,
    candidates: [{ jobId: "fixture-job-restart", source: "greenhouse", evidenceKinds: ["job"] }],
  }
  const cases = [
    [null, "absent"],
    ["https://private.example/token", "invalid"],
    [{ schemaVersion: valid.schemaVersion, trust: "untrusted", availability: "unavailable" }, "unavailable"],
    [{ ...valid, schemaVersion: "private-projection-schema" }, "wrong_schema"],
    [{ ...valid, role: "private-role" }, "wrong_role"],
    [{ ...valid, status: "private-status" }, "wrong_status"],
    [{ ...valid, candidateCount: 2 }, "wrong_count"],
    [{ ...valid, candidates: [{ ...valid.candidates[0], jobId: "private-task-id" }] }, "candidate_identity_mismatch"],
  ]
  if (!isExpectedSourceProjection(valid) || sourceProjectionDiagnostic(valid).category !== "valid") {
    throw new Error("p3_source_projection_diagnostic_self_test_failed")
  }
  for (const [value, expectedCategory] of cases) {
    const serialized = JSON.stringify(sourceProjectionDiagnostic(value))
    if (!serialized.includes(`\"category\":\"${expectedCategory}\"`) || /private|https|token/i.test(serialized)) {
      throw new Error("p3_source_projection_diagnostic_self_test_failed")
    }
    if (isExpectedSourceProjection(value)) throw new Error("p3_source_projection_predicate_self_test_failed")
  }
  if (sourceProjectionDiagnostic({ ...valid, candidateCount: Number.MAX_SAFE_INTEGER }).candidateCount !== DIAGNOSTIC_COUNT_LIMIT) {
    throw new Error("p3_source_projection_count_bound_self_test_failed")
  }
}
function latestToolResultForExactToolInput(request, toolName, expectedInput) {
  const messages = Array.isArray(request?.messages) ? request.messages : []
  const uses = []
  let position = 0
  for (const message of messages) {
    const content = Array.isArray(message?.content) ? message.content : []
    for (const part of content) {
      if (message?.role === "assistant" && part?.type === "tool_use" && part.name === toolName
        && isDeepStrictEqual(part.input, expectedInput)) uses.push({ id: part.id, position })
      position++
    }
  }
  if (uses.length !== 1 || typeof uses[0]?.id !== "string" || !uses[0].id) return null
  const toolUseId = uses[0].id
  let sameIdUseCount = 0, resultCount = 0, result = null, resultPosition = -1
  position = 0
  for (const message of messages) {
    const content = Array.isArray(message?.content) ? message.content : []
    for (const part of content) {
      if (message?.role === "assistant" && part?.type === "tool_use" && part.id === toolUseId) sameIdUseCount++
      if (part?.type === "tool_result" && part.toolUseId === toolUseId) {
        resultCount++
        result = part
        resultPosition = position
      }
      position++
    }
  }
  if (sameIdUseCount !== 1 || resultCount !== 1 || result?.isError === true
    || resultPosition <= uses[0].position || typeof result.content !== "string") return null
  try {
    return { toolUseId, resultToolUseId: result.toolUseId, result: JSON.parse(result.content) }
  } catch { return null }
}
function latestToolResult(request, callId) {
  const messages = request.messages
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const content = messages[messageIndex]?.content ?? []
    for (let partIndex = content.length - 1; partIndex >= 0; partIndex -= 1) {
      const part = content[partIndex]
      if (part?.type !== "tool_result" || part.toolUseId !== callId) continue
      if (typeof part.content !== "string") return null
      try { return JSON.parse(part.content) } catch { return null }
    }
  }
  return null
}
function planToolPairFromRequest(request, callId = planCallId) {
  const messages = Array.isArray(request?.messages) ? request.messages : []
  let planToolUseCount = 0, planToolResultCount = 0, expectedRevision = null
  let planToolUsePosition = null, planToolResultPosition = null, position = 0
  for (const message of messages) {
    const content = Array.isArray(message?.content) ? message.content : []
    for (const part of content) {
      if (part?.type === "tool_use" && part.id === callId && part.name === "agent.plan") {
        planToolUseCount += 1
        if (planToolUseCount === 1) planToolUsePosition = position
        if (planToolUseCount === 1) {
          const input = record(part.input)
          expectedRevision = Number.isSafeInteger(input?.expectedRevision) ? input.expectedRevision : null
        }
      }
      if (part?.type === "tool_result" && part.toolUseId === callId) {
        planToolResultCount += 1
        if (planToolResultCount === 1) planToolResultPosition = position
      }
      position += 1
    }
  }
  return {
    planToolUseCount,
    planToolResultCount,
    planExpectedRevision: planToolUseCount === 1 ? expectedRevision : null,
    planToolPairMatches: planToolUseCount === 1 && planToolResultCount === 1
      && planToolUsePosition !== null && planToolResultPosition !== null && planToolResultPosition > planToolUsePosition,
    planExpectedRevisionMatches: planToolUseCount === 1 && expectedRevision === 0,
  }
}
function plannedTaskIds(request, callId = planCallId, expectedCount = 2) {
  const result = record(latestToolResult(request, callId))
  if (result?.status !== "accepted" || !Array.isArray(result.nodes)) throw new Error("p3_plan_receipt_missing")
  const taskIds = result.nodes.map(node => record(node)?.taskId)
  if (taskIds.length !== expectedCount || taskIds.some(taskId => typeof taskId !== "string")) throw new Error("p3_plan_task_ids_missing")
  return taskIds
}
function graphFromRequest(request) {
  const messages = request.messages
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const content = messages[messageIndex]?.content ?? []
    for (let partIndex = content.length - 1; partIndex >= 0; partIndex -= 1) {
      const part = content[partIndex]
      if (part?.type !== "text" || !part.text.includes('"kind":"task_graph_current"')) continue
      try { return record(JSON.parse(part.text.slice(part.text.indexOf("\n") + 1))) } catch { return null }
    }
  }
  return null
}
function taskGraphRequestObservationDiagnostic(request, planningRead) {
  const messages = Array.isArray(request?.messages) ? request.messages : []
  const observations = []
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const content = Array.isArray(messages[messageIndex]?.content) ? messages[messageIndex].content : []
    for (let partIndex = 0; partIndex < content.length; partIndex += 1) {
      const part = content[partIndex]
      if (part?.type !== "text" || !part.text.includes('"kind":"task_graph_current"')) continue
      let graph = null
      try { graph = record(JSON.parse(part.text.slice(part.text.indexOf("\n") + 1))) } catch { /* Diagnostic only. */ }
      const nodes = Array.isArray(graph?.nodes) ? graph.nodes : null
      observations.push({
        messageDistance: messages.length - messageIndex - 1,
        partDistance: content.length - partIndex - 1,
        graphValid: graph?.kind === "task_graph_current" && boundedTaskGraphRevision(graph.revision) !== null && nodes !== null,
        revision: boundedTaskGraphRevision(graph?.revision), nodeCount: nodes ? boundedFixtureCount(nodes.length) : null,
      })
    }
  }
  const selected = observations.at(-1) ?? null
  const selectedGraph = graphFromRequest(request)
  const selectedNodes = Array.isArray(selectedGraph?.nodes) ? selectedGraph.nodes : null
  const selectedGraphValid = selected ? selected.graphValid : null
  const requestGraphValid = Boolean(selectedGraph && Array.isArray(selectedGraph.nodes)
    && selectedGraph.kind === "task_graph_current" && boundedTaskGraphRevision(selectedGraph.revision) !== null)
  const selectedMatchesReader = selected === null
    ? selectedGraph === null
    : selectedGraphValid === true && requestGraphValid
      ? selected.revision === boundedTaskGraphRevision(selectedGraph.revision)
        && selected.nodeCount === boundedFixtureCount(selectedGraph.nodes.length)
      : null
  const read = record(planningRead)
  const currentRevision = read?.outcome === "returned" && read.scopeMatches === true
    ? boundedTaskGraphRevision(read.revision) : null
  const currentNodeCount = read?.outcome === "returned" && read.scopeMatches === true
    ? boundedFixtureCount(read.nodeCount) : null
  const planningMatchesTrustedRequest = selectedGraphValid === true && requestGraphValid
  return {
    messageCount: boundedFixtureCount(messages.length), observationCount: boundedFixtureCount(observations.length),
    validObservationCount: boundedFixtureCount(observations.filter(item => item.graphValid).length),
    selectedMessageDistance: selected?.messageDistance ?? null, selectedPartDistance: selected?.partDistance ?? null,
    selectedGraphValid, selectedRevision: selectedGraphValid === true ? selected.revision : null,
    selectedNodeCount: selectedGraphValid === true ? selected.nodeCount : null,
    matchesGraphFromRequest: selectedGraphValid === true || selected === null ? selectedMatchesReader : null,
    selectedRevisionMatchesPlanning: planningMatchesTrustedRequest && currentRevision !== null
      ? boundedTaskGraphRevision(selectedGraph.revision) === currentRevision : null,
    selectedNodeCountMatchesPlanning: planningMatchesTrustedRequest && currentNodeCount !== null
      ? boundedFixtureCount(selectedGraph.nodes.length) === currentNodeCount : null,
  }
}
function boundedFixtureCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, 99) : null
}
function boundedDiagnosticRevision(value) {
  return value === null || value === undefined ? null : boundedTaskGraphRevision(Number(value))
}
function boundedDiagnosticCount(value) {
  return value === null || value === undefined ? null : boundedFixtureCount(Number(value))
}
function projectPersistedGraphRead(graph) {
  const scopeMatches = typeof graph?.scopeMatches === "boolean" ? graph.scopeMatches : null
  const rowCount = boundedDiagnosticCount(graph?.rowCount)
  const exact = scopeMatches === true && rowCount === 1
  return {
    rowCount: exact ? rowCount : null,
    scopeMatches,
    schemaMatches: exact && typeof graph.schemaMatches === "boolean" ? graph.schemaMatches : null,
    nodesArray: exact && typeof graph.nodesArray === "boolean" ? graph.nodesArray : null,
    revision: exact ? boundedDiagnosticRevision(graph.revision) : null,
    nodeCount: exact ? boundedDiagnosticCount(graph.nodeCount) : null,
  }
}
function projectPersistedPlanRead(plan) {
  const scopeMatches = plan?.scopeCount === 1
  const callCount = scopeMatches ? boundedDiagnosticCount(plan.callCount) : null
  const resultCount = scopeMatches ? boundedDiagnosticCount(plan.resultCount) : null
  const pairCount = scopeMatches ? boundedDiagnosticCount(plan.pairCount) : null
  const exact = callCount === 1 && resultCount === 1 && pairCount === 1
  const missing = callCount === 0 && resultCount === 0 && pairCount === 0
  const receiptStatus = !scopeMatches ? "unavailable" : exact
    ? new Set(["accepted", "duplicate", "rejected", "failed"]).has(plan.receiptStatus) ? plan.receiptStatus : "other"
    : missing ? "missing" : "ambiguous"
  return {
    planKind: "initial_scout",
    scopeMatches,
    callCount, resultCount, pairCount,
    expectedRevision: exact ? boundedDiagnosticRevision(plan.expectedRevision) : null,
    receiptStatus,
    receiptRevision: exact ? boundedDiagnosticRevision(plan.receiptRevision) : null,
    scoutNodeCount: exact ? boundedDiagnosticCount(plan.scoutNodeCount) : null,
  }
}
function assertPersistedGraphDiagnosticProjection() {
  const graph = projectPersistedGraphRead({
    rowCount: 1, scopeMatches: true, schemaMatches: true, nodesArray: true, revision: 1, nodeCount: 1,
  })
  if (graph.scopeMatches !== true || graph.schemaMatches !== true || graph.revision !== 1 || graph.nodeCount !== 1) {
    throw new Error("p3_persisted_graph_diagnostic_self_test_failed")
  }
  const foreign = projectPersistedGraphRead({
    rowCount: 1, scopeMatches: false, schemaMatches: true, nodesArray: true, revision: 9, nodeCount: 8,
  })
  if (foreign.scopeMatches !== false || foreign.rowCount !== null || foreign.revision !== null
    || foreign.nodeCount !== null || foreign.schemaMatches !== null || foreign.nodesArray !== null) {
    throw new Error("p3_persisted_graph_diagnostic_self_test_failed")
  }
  const ambiguousGraph = projectPersistedGraphRead({
    rowCount: 2, scopeMatches: true, schemaMatches: true, nodesArray: true, revision: 9, nodeCount: 8,
  })
  if (ambiguousGraph.rowCount !== null || ambiguousGraph.revision !== null || ambiguousGraph.nodeCount !== null) {
    throw new Error("p3_persisted_graph_diagnostic_self_test_failed")
  }
  const plan = projectPersistedPlanRead({
    scopeCount: 1, callCount: 1, resultCount: 1, pairCount: 1, expectedRevision: "0",
    receiptStatus: "accepted", receiptRevision: "1", scoutNodeCount: 1,
  })
  if (plan.planKind !== "initial_scout" || plan.expectedRevision !== 0 || plan.receiptRevision !== 1
    || plan.scoutNodeCount !== 1 || plan.receiptStatus !== "accepted") {
    throw new Error("p3_persisted_plan_diagnostic_self_test_failed")
  }
  const ambiguous = projectPersistedPlanRead({
    scopeCount: 1, callCount: 2, resultCount: 1, pairCount: 1, expectedRevision: "0",
    receiptStatus: "accepted", receiptRevision: "1", scoutNodeCount: 1,
  })
  if (ambiguous.receiptStatus !== "ambiguous" || ambiguous.expectedRevision !== null
    || ambiguous.receiptRevision !== null || ambiguous.scoutNodeCount !== null) {
    throw new Error("p3_persisted_plan_diagnostic_self_test_failed")
  }
  const unpaired = projectPersistedPlanRead({
    scopeCount: 1, callCount: 1, resultCount: 1, pairCount: 0, expectedRevision: "0",
    receiptStatus: "accepted", receiptRevision: "1", scoutNodeCount: 1,
  })
  if (unpaired.receiptStatus !== "ambiguous" || unpaired.expectedRevision !== null
    || unpaired.receiptRevision !== null || unpaired.scoutNodeCount !== null) {
    throw new Error("p3_persisted_plan_diagnostic_self_test_failed")
  }
  const unscoped = projectPersistedPlanRead({
    scopeCount: 0, callCount: 9, resultCount: 9, pairCount: 9, expectedRevision: "0",
    receiptStatus: "accepted", receiptRevision: "1", scoutNodeCount: 8,
  })
  if (unscoped.scopeMatches !== false || unscoped.callCount !== null || unscoped.resultCount !== null
    || unscoped.pairCount !== null || unscoped.receiptRevision !== null || unscoped.scoutNodeCount !== null) {
    throw new Error("p3_persisted_plan_diagnostic_self_test_failed")
  }
}
function nodeTaskMap(nodes) {
  if (!Array.isArray(nodes)) return null
  const byKey = new Map()
  const taskIds = new Set()
  for (const value of nodes) {
    const taskNode = record(value)
    if (typeof taskNode?.key !== "string" || typeof taskNode.taskId !== "string"
      || byKey.has(taskNode.key) || taskIds.has(taskNode.taskId)) return null
    byKey.set(taskNode.key, taskNode.taskId)
    taskIds.add(taskNode.taskId)
  }
  return byKey
}
function sortedTaskGraphPairs(nodes) {
  const byKey = nodeTaskMap(nodes)
  return byKey ? [...byKey].sort(([left], [right]) => left.localeCompare(right)) : null
}
function compareTaskGraphNodes(left, right) {
  const leftPairs = sortedTaskGraphPairs(left), rightPairs = sortedTaskGraphPairs(right)
  return leftPairs && rightPairs && leftPairs.length === rightPairs.length
    ? leftPairs.every(([key, taskId], index) => key === rightPairs[index][0] && taskId === rightPairs[index][1])
    : leftPairs && rightPairs ? false : null
}
function mismatchedTaskGraphKeys(left, right) {
  const leftByKey = nodeTaskMap(left), rightByKey = nodeTaskMap(right)
  if (!leftByKey || !rightByKey) return []
  return [...new Set([...leftByKey.keys(), ...rightByKey.keys()])]
    .filter(key => leftByKey.get(key) !== rightByKey.get(key) && TASK_GRAPH_KEY_ALLOWLIST.has(key))
    .sort()
}
function boundedTaskGraphRevision(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647 ? value : null
}
function persistedTaskGraphSnapshot(item) {
  const row = record(item), content = record(row?.content)
  const nodes = Array.isArray(content?.nodes) ? content.nodes : null
  const revision = boundedTaskGraphRevision(Number(row?.revision))
  return {
    found: Boolean(row),
    valid: Boolean(nodes && nodeTaskMap(nodes)),
    nodeCount: nodes?.length ?? 0,
    revision,
    nodes,
  }
}
function assertPersistedGraphComparator() {
  const receipt = [{ key: "source", taskId: "task-a" }, { key: "summary", taskId: "task-b" }]
  const sameInDifferentOrder = [{ key: "summary", taskId: "task-b" }, { key: "source", taskId: "task-a" }]
  const sameIdentityDifferentDetails = [
    { key: "source", taskId: "task-a", goal: "diagnostic self-test only" },
    { key: "summary", taskId: "task-b", goal: "diagnostic self-test only" },
  ]
  const mismatch = [{ key: "source", taskId: "task-c" }, { key: "summary", taskId: "task-d" }]
  const persistedItem = { revision: 1, content: { nodes: sameInDifferentOrder } }
  const malformedItem = { revision: 1, content: { nodes: [{ key: "source" }] } }
  if (!persistedTaskGraphSnapshot(persistedItem).valid
    || compareTaskGraphNodes(receipt, persistedTaskGraphSnapshot(persistedItem).nodes) !== true
    || compareTaskGraphNodes(receipt, sameIdentityDifferentDetails) !== true
    || compareTaskGraphNodes(receipt, mismatch) !== false
    || boundedTaskGraphRevision(2_147_483_647) !== 2_147_483_647
    || boundedTaskGraphRevision(2_147_483_648) !== null
    || persistedTaskGraphSnapshot(null).found
    || compareTaskGraphNodes(receipt, persistedTaskGraphSnapshot(null).nodes) !== null
    || persistedTaskGraphSnapshot(malformedItem).valid
    || compareTaskGraphNodes(receipt, persistedTaskGraphSnapshot(malformedItem).nodes) !== null) {
    throw new Error("p3_persisted_graph_comparator_self_test_failed")
  }
}
function assertInitialPlanToolPair() {
  const requestFor = (useCount, resultCount, expectedRevision, resultFirst = false) => ({ messages: [{ content: [
    ...(resultFirst ? Array.from({ length: resultCount }, () => ({ type: "tool_result", toolUseId: planCallId, content: "{}" })) : []),
    ...Array.from({ length: useCount }, () => ({
      type: "tool_use", id: planCallId, name: "agent.plan", input: { expectedRevision },
    })),
    ...(!resultFirst ? Array.from({ length: resultCount }, () => ({ type: "tool_result", toolUseId: planCallId, content: "{}" })) : []),
  ] }] })
  const valid = planToolPairFromRequest(requestFor(1, 1, 0))
  const duplicate = planToolPairFromRequest(requestFor(2, 2, 0))
  const missingResult = planToolPairFromRequest(requestFor(1, 0, 0))
  const wrongRevision = planToolPairFromRequest(requestFor(1, 1, 1))
  const reversed = planToolPairFromRequest(requestFor(1, 1, 0, true))
  if (!valid.planToolPairMatches || !valid.planExpectedRevisionMatches || valid.planExpectedRevision !== 0
    || duplicate.planToolPairMatches || duplicate.planToolUseCount !== 2 || duplicate.planToolResultCount !== 2
    || missingResult.planToolPairMatches || missingResult.planToolResultCount !== 0
    || !wrongRevision.planToolPairMatches || wrongRevision.planExpectedRevisionMatches || wrongRevision.planExpectedRevision !== 1
    || reversed.planToolPairMatches || !reversed.planExpectedRevisionMatches) {
    throw new Error("p3_initial_plan_tool_pair_self_test_failed")
  }
}
function countOutside(source, target) {
  if (!Array.isArray(source) || !Array.isArray(target)) return null
  const targetIds = new Set(target)
  return source.filter(taskId => !targetIds.has(taskId)).length
}
async function initialWaitLineageFor(request, requestedTaskIds) {
  const planToolPair = planToolPairFromRequest(request, planCallId)
  const receipt = record(latestToolResult(request, planCallId))
  const receiptNodes = Array.isArray(receipt?.nodes) ? receipt.nodes : null
  const graph = graphFromRequest(request)
  const graphNodes = Array.isArray(graph?.nodes) ? graph.nodes : null
  const receiptRevision = boundedTaskGraphRevision(receipt?.revision)
  const graphRevision = boundedTaskGraphRevision(graph?.revision)
  let parentTaskId = null, persistedItem = null, persistedItemReadSucceeded = false
  try {
    const { rows: [item] } = await pool.query(`SELECT turn."rootTaskId" AS "parentTaskId", item."id", item."revision", item."content"
      FROM "agent_turns" AS turn LEFT JOIN "agent_items" AS item
        ON item."sessionId" = turn."sessionId" AND item."turnId" = turn."id"
          AND item."taskId" = turn."rootTaskId" AND item."type" = 'task_graph'
      WHERE turn."sessionId" = $1 AND turn."id" = $2
      ORDER BY item."revision" DESC NULLS LAST, item."updatedAt" DESC NULLS LAST LIMIT 1`, [ids.sessionId, ids.turnId])
    parentTaskId = typeof item?.parentTaskId === "string" ? item.parentTaskId : null
    persistedItem = typeof item?.id === "string" ? item : null
    persistedItemReadSucceeded = true
  } catch {}
  let proposalEvent = null
  if (typeof parentTaskId === "string") {
    try {
      const { rows: [event] } = await pool.query(`SELECT event."sequence", event."payload"
        FROM "agent_events" AS event
        WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."taskId" = $3
          AND ($4::text IS NULL OR event."itemId" = $4)
          AND event."type" IN ('item.started', 'item.delta') AND event."payload"->>'kind' = 'proposal'
        ORDER BY event."sequence" DESC LIMIT 1`, [ids.sessionId, ids.turnId, parentTaskId, persistedItem?.id ?? null])
      proposalEvent = event ?? null
    } catch {}
  }
  const persistedSnapshot = persistedTaskGraphSnapshot(persistedItem)
  const proposalPayload = record(proposalEvent?.payload)
  const eventReceipt = record(proposalPayload?.receipt)
  const eventReceiptNodes = Array.isArray(eventReceipt?.nodes) ? eventReceipt.nodes : null
  const embeddedItem = record(proposalPayload?.item)
  const embeddedContent = record(embeddedItem?.content)
  const embeddedNodes = Array.isArray(embeddedContent?.nodes) ? embeddedContent.nodes : null
  const payloadContentPresent = proposalPayload !== null && Object.hasOwn(proposalPayload, "content")
  const payloadContent = record(proposalPayload?.content)
  const payloadContentNodes = Array.isArray(payloadContent?.nodes) ? payloadContent.nodes : null
  const proposalEventRevision = boundedTaskGraphRevision(proposalPayload?.revision)
  const eventReceiptRevision = boundedTaskGraphRevision(eventReceipt?.revision)
  const embeddedItemRevision = boundedTaskGraphRevision(embeddedItem?.revision)
  const receiptIds = receiptNodes?.map(value => record(value)?.taskId) ?? null
  const graphIds = graphNodes?.map(value => record(value)?.taskId) ?? null
  const validIds = values => Array.isArray(values) && values.every(value => typeof value === "string")
  const sameIds = (left, right) => validIds(left) && validIds(right)
    && left.length === right.length && new Set(left).size === left.length
    && new Set(right).size === right.length && left.every(value => right.includes(value))
  const receiptByKey = nodeTaskMap(receiptNodes)
  const graphNodeKeysMissingReceipt = receiptNodes && graphNodes
    ? [...new Set(graphNodes.flatMap(value => {
      const graphNode = record(value)
      return graphNode && typeof graphNode.key === "string" && TASK_GRAPH_KEY_ALLOWLIST.has(graphNode.key)
        && receiptByKey?.get(graphNode.key) !== graphNode.taskId ? [graphNode.key] : []
    }))].sort()
    : []
  return {
    ...planToolPair,
    proposalReceiptFound: receipt?.status === "accepted" && receiptNodes !== null,
    proposalNodeCount: receiptNodes?.length ?? 0,
    graphNodeCount: graphNodes?.length ?? 0,
    receiptRevision,
    graphRevision,
    persistedItemReadSucceeded,
    persistedItemFound: persistedSnapshot.found,
    persistedItemValid: persistedSnapshot.valid,
    persistedItemNodeCount: persistedSnapshot.nodeCount,
    persistedItemRevision: persistedSnapshot.revision,
    proposalRevisionMatchesGraph: receiptRevision !== null && receiptRevision === graphRevision,
    requestMatchesReceipt: sameIds(requestedTaskIds, receiptIds),
    requestMatchesCurrentGraph: sameIds(requestedTaskIds, graphIds),
    proposalMatchesGraph: compareTaskGraphNodes(receiptNodes, graphNodes) === true,
    proposalMatchesPersistedItem: compareTaskGraphNodes(receiptNodes, persistedSnapshot.nodes),
    persistedItemMatchesGraph: compareTaskGraphNodes(persistedSnapshot.nodes, graphNodes),
    requestedIdsOutsideReceiptCount: countOutside(requestedTaskIds, receiptIds),
    requestedIdsOutsideGraphCount: countOutside(requestedTaskIds, graphIds),
    graphNodeKeysMissingReceipt,
    receiptPersistedMismatchKeys: mismatchedTaskGraphKeys(receiptNodes, persistedSnapshot.nodes),
    persistedGraphMismatchKeys: mismatchedTaskGraphKeys(persistedSnapshot.nodes, graphNodes),
    proposalEventFound: Boolean(proposalEvent),
    proposalEventRevision,
    requestResultTaskIdentityMapMatchesEventReceipt: compareTaskGraphNodes(receiptNodes, eventReceiptNodes),
    eventReceiptTaskIdentityMapMatchesEmbeddedContent: compareTaskGraphNodes(eventReceiptNodes, embeddedNodes),
    embeddedContentTaskIdentityMapMatchesCurrentPersistedItem: compareTaskGraphNodes(embeddedNodes, persistedSnapshot.nodes),
    embeddedContentTaskIdentityMapMatchesPayloadContent: payloadContentPresent
      ? compareTaskGraphNodes(embeddedNodes, payloadContentNodes) : null,
    proposalEventRevisionMatchesReceipt: proposalEventRevision !== null && eventReceiptRevision !== null
      ? proposalEventRevision === eventReceiptRevision : null,
    proposalEventRevisionMatchesEmbeddedItem: proposalEventRevision !== null && embeddedItemRevision !== null
      ? proposalEventRevision === embeddedItemRevision : null,
    proposalEventRevisionMatchesCurrentPersistedItemRow: proposalEventRevision !== null && persistedSnapshot.revision !== null
      ? proposalEventRevision === persistedSnapshot.revision : null,
    eventReceiptEmbeddedTaskIdentityMapMismatchKeys: mismatchedTaskGraphKeys(eventReceiptNodes, embeddedNodes),
    embeddedCurrentPersistedTaskIdentityMapMismatchKeys: mismatchedTaskGraphKeys(embeddedNodes, persistedSnapshot.nodes),
    embeddedPayloadTaskIdentityMapMismatchKeys: payloadContentPresent
      ? mismatchedTaskGraphKeys(embeddedNodes, payloadContentNodes) : null,
  }
}
function assertLatestGraphObservationSelection() {
  const request = { messages: [
    { content: [{ type: "text", text: '[context]\n{"kind":"task_graph_current","revision":1,"nodes":[{"key":"source","taskId":"old"}]}' }] },
    { content: [{ type: "text", text: '[context]\n{"kind":"task_graph_current","revision":2,"nodes":[{"key":"source","taskId":"latest"}]}' }] },
  ] }
  if (graphFromRequest(request)?.revision !== 2) throw new Error("p3_latest_graph_observation_selection_failed")
}
function assertTaskGraphRequestObservationDiagnostic() {
  const graphText = graph => `[context]\n${JSON.stringify(graph)}`
  const request = { messages: [
    { content: [{ type: "text", text: graphText({ kind: "task_graph_current", revision: 3,
      nodes: [{ key: "scout", taskId: "private-old-task", goal: "private old prompt" }] }) }] },
    { content: [{ type: "text", text: graphText({ kind: "task_graph_current", revision: 4,
      nodes: [{ key: "scout", taskId: "private-current-task", goal: "private current prompt" },
        { key: "analyst", taskId: "private-analyst-task" }] }) }] },
  ] }
  const exact = taskGraphRequestObservationDiagnostic(request, {
    outcome: "returned", scopeMatches: true, revision: 4, nodeCount: 2,
  })
  if (exact.observationCount !== 2 || exact.validObservationCount !== 2
    || exact.selectedMessageDistance !== 0 || exact.selectedPartDistance !== 0
    || exact.selectedGraphValid !== true || exact.selectedRevision !== 4 || exact.selectedNodeCount !== 2
    || exact.matchesGraphFromRequest !== true || exact.selectedRevisionMatchesPlanning !== true
    || exact.selectedNodeCountMatchesPlanning !== true) {
    throw new Error("p3_task_graph_request_observation_diagnostic_self_test_failed")
  }
  const drift = taskGraphRequestObservationDiagnostic(request, {
    outcome: "returned", scopeMatches: true, revision: 5, nodeCount: 1,
  })
  if (drift.selectedRevisionMatchesPlanning !== false || drift.selectedNodeCountMatchesPlanning !== false) {
    throw new Error("p3_task_graph_request_observation_diagnostic_self_test_failed")
  }
  const malformed = taskGraphRequestObservationDiagnostic({ messages: [
    { content: [{ type: "text", text: '[context]\n{"kind":"task_graph_current","revision":999999999999,"nodes":null}' }] },
  ] }, { outcome: "returned", scopeMatches: true, revision: 1, nodeCount: 0 })
  if (malformed.observationCount !== 1 || malformed.validObservationCount !== 0
    || malformed.selectedGraphValid !== false || malformed.selectedRevision !== null || malformed.selectedNodeCount !== null
    || malformed.matchesGraphFromRequest !== null || malformed.selectedRevisionMatchesPlanning !== null
    || malformed.selectedNodeCountMatchesPlanning !== null) {
    throw new Error("p3_task_graph_request_observation_diagnostic_self_test_failed")
  }
  const unscoped = boundedPlanningRead({ outcome: "returned", scopeMatches: false, revision: 0, nodeCount: 0 })
  const unscopedComparison = taskGraphRequestObservationDiagnostic(request, {
    outcome: "returned", scopeMatches: false, revision: 0, nodeCount: 0,
  })
  if (unscoped.revision !== null || unscoped.nodeCount !== null
    || unscopedComparison.selectedRevisionMatchesPlanning !== null
    || unscopedComparison.selectedNodeCountMatchesPlanning !== null) {
    throw new Error("p3_task_graph_request_observation_diagnostic_self_test_failed")
  }
  const empty = taskGraphRequestObservationDiagnostic({ messages: [] }, {
    outcome: "not_started", scopeMatches: null, revision: null, nodeCount: null,
  })
  if (empty.observationCount !== 0 || empty.validObservationCount !== 0 || empty.selectedRevision !== null
    || empty.selectedNodeCount !== null || empty.selectedRevisionMatchesPlanning !== null
    || empty.selectedNodeCountMatchesPlanning !== null) {
    throw new Error("p3_task_graph_request_observation_diagnostic_self_test_failed")
  }
  const output = JSON.stringify({ exact, drift, malformed, empty })
  if (["private-old-task", "private-current-task", "private-analyst-task", "private old prompt", "private current prompt"]
    .some(value => output.includes(value))) {
    throw new Error("p3_task_graph_request_observation_diagnostic_self_test_leaked_private_data")
  }
}
function assertLatestToolResultSelection() {
  const request = { messages: [
    { content: [{ type: "tool_result", toolUseId: planCallId,
      content: JSON.stringify({ status: "accepted", nodes: [{ taskId: "stale" }] }) }] },
    { content: [{ type: "tool_result", toolUseId: "unrelated-call",
      content: JSON.stringify({ status: "accepted", nodes: [{ taskId: "unrelated" }] }) },
    { type: "tool_result", toolUseId: planCallId,
      content: JSON.stringify({ status: "accepted", nodes: [{ taskId: "latest" }] }) }] },
  ] }
  if (plannedTaskIds(request, planCallId, 1)[0] !== "latest") throw new Error("p3_latest_tool_result_selection_failed")
  const invalidNewest = { messages: [...request.messages, { content: [
    { type: "tool_result", toolUseId: planCallId, content: "{invalid json" },
  ] }] }
  if (latestToolResult(invalidNewest, planCallId) !== null) throw new Error("p3_latest_invalid_tool_result_fail_closed_failed")
}
function waitOutcomesFromRequest(request) {
  const outcomes = []
  for (const part of request.messages.flatMap(message => message.content)) {
    if (part.type !== "tool_result" || !part.toolUseId.startsWith("wait:") || typeof part.content !== "string") continue
    try { const outcome = record(JSON.parse(part.content)); if (outcome && Array.isArray(outcome.tasks)) outcomes.push(outcome) } catch { /* Ignore unrelated malformed results. */ }
  }
  return outcomes
}
function waitOutcomeFromRequest(request, predicate) {
  const outcome = waitOutcomesFromRequest(request).find(predicate ?? (() => true))
  if (!outcome) throw new Error("p3_durable_wait_result_missing"); return outcome
}
function exactToolPair(request, callId) {
  const uses = [], results = []
  let position = 0
  for (const message of request?.messages ?? []) for (const part of message?.content ?? []) {
    if (message?.role === "assistant" && part?.type === "tool_use" && part.id === callId) uses.push({ part, position })
    if (part?.type === "tool_result" && part.toolUseId === callId) results.push({ part, position })
    position++
  }
  if (uses.length === 0 && results.length === 0) return { status: "absent" }
  if (uses.length !== 1 || results.length !== 1 || results[0].position <= uses[0].position
    || results[0].part.isError === true || typeof results[0].part.content !== "string") return { status: "invalid" }
  try {
    return { status: "paired", name: uses[0].part.name, input: uses[0].part.input,
      output: record(JSON.parse(results[0].part.content)) }
  } catch { return { status: "invalid" } }
}
const scoutRestartLifecycleSteps = [
  { type: "task.started", attempt: 1, status: "running" },
  { type: "task.retrying", attempt: 1, status: "queued" },
  { type: "task.started", attempt: 2, status: "running" },
  { type: "task.completed", attempt: 2, status: "completed" },
]
function scoutRestartLifecycleEvents() {
  return scoutRestartLifecycleSteps.map((step, index) => ({ ...step, expectedRevision: index + 1,
    revision: index + 2, idempotencyKey: taskGraphLifecycleKey(ids.rootTaskId, "scout", step.attempt, step.type) }))
}
function scoutRestartLifecycleMatches(witness, graph, nodes, scout, analyst, request) {
  if (!witness || witness.ownerId !== ids.userId || witness.sessionId !== ids.sessionId || witness.turnId !== ids.turnId
    || witness.rootTaskId !== ids.rootTaskId || witness.turnRootTaskId !== ids.rootTaskId || witness.taskId !== ids.scoutTaskId
    || witness.graphSessionId !== ids.sessionId || witness.graphTurnId !== ids.turnId || witness.graphTaskId !== ids.rootTaskId
    || witness.taskSessionId !== ids.sessionId || witness.taskTurnId !== ids.turnId
    || witness.taskRootTaskId !== ids.rootTaskId || witness.taskParentTaskId !== ids.rootTaskId || witness.taskRole !== "scout"
    || !graph || graph.kind !== "task_graph_current" || graph.revision !== witness.graphRevision
    || !Array.isArray(graph.nodes) || !isDeepStrictEqual(graph.nodes, nodes)
    || !Array.isArray(witness.snapshotNodes) || witness.snapshotNodes.length !== nodes.length) return false
  const expectedScout = node("scout", "scout", discoveryScoutGoal, ["Read one owner-scoped job"], [])
  const expectedAnalyst = node("analyst", "analyst", discoveryAnalystGoal, ["Return an evidence-bound score"], ["scout"])
  const nodeFields = ["key", "templateId", "goal", "successCriteria", "dependsOn", "taskId"]
  const matchesNode = (current, stored, expected) => {
    const row = record(current), snapshot = record(stored)
    return !!row && !!snapshot && nodeFields.every(key => isDeepStrictEqual(row[key], key === "taskId" ? expected.taskId : expected[key])
      && isDeepStrictEqual(snapshot[key], key === "taskId" ? expected.taskId : expected[key]))
  }
  if (nodes.length !== (analyst ? 2 : 1) || !matchesNode(nodes[0], witness.snapshotNodes[0], { ...expectedScout, taskId: ids.scoutTaskId })
    || scout?.key !== "scout" || scout.templateId !== "scout" || scout.goal !== discoveryScoutGoal
    || !isDeepStrictEqual(scout.successCriteria, ["Read one owner-scoped job"]) || !isDeepStrictEqual(scout.dependsOn, [])
    || scout.taskId !== ids.scoutTaskId) return false
  if (analyst && (!matchesNode(nodes[1], witness.snapshotNodes[1], { ...expectedAnalyst, taskId: analyst.taskId })
    || analyst.key !== "analyst" || analyst.templateId !== "analyst" || analyst.goal !== discoveryAnalystGoal
    || !isDeepStrictEqual(analyst.dependsOn, ["scout"]))) return false
  const initialPlan = exactToolPair(request, discoveryPlanCallId)
  const initialReceipt = record(initialPlan.output), initialInput = record(initialPlan.input)
  const initialPlanned = Array.isArray(initialReceipt?.nodes) ? record(initialReceipt.nodes[0]) : null
  if (initialPlan.status !== "paired" || initialPlan.name !== "agent.plan" || initialInput?.expectedRevision !== 0
    || !isDeepStrictEqual(initialInput.nodes, [expectedScout]) || initialReceipt?.status !== "accepted"
    || initialReceipt.revision !== 1 || !Array.isArray(initialReceipt.nodes) || initialReceipt.nodes.length !== 1
    || initialPlanned?.key !== "scout" || initialPlanned.taskId !== ids.scoutTaskId || initialPlanned.status !== "queued") return false
  const events = witness.events
  if (!Array.isArray(events) || events.length > scoutRestartLifecycleSteps.length) return false
  const expectedEvents = scoutRestartLifecycleEvents()
  for (let index = 0; index < events.length; index += 1) {
    const event = record(events[index]), expected = expectedEvents[index]
    if (!event || event.envelopeType !== "item.delta" || event.payloadKind !== "lifecycle" || event.actor !== "system"
      || event.correlationId !== ids.turnId || event.causationId !== null || event.taskId !== ids.scoutTaskId
      || event.itemId !== taskGraphItemId(ids.rootTaskId) || event.idempotencyKey !== expected.idempotencyKey
      || event.type !== expected.type || event.expectedRevision !== expected.expectedRevision || event.revision !== expected.revision
      || !/^\d+$/.test(String(event.sequence)) || index > 0 && BigInt(event.sequence) <= BigInt(events[index - 1].sequence)) return false
  }
  const states = [
    { status: "queued", attemptCount: 0 }, { status: "running", attemptCount: 1 },
    { status: "queued", attemptCount: 1 }, { status: "running", attemptCount: 2 },
    { status: "completed", attemptCount: 2 },
  ]
  const state = states[events.length]
  if (!state || witness.taskStatus !== state.status || Number(witness.attemptCount) !== state.attemptCount
    || scout.status !== state.status) return false
  if (!analyst) return witness.analystTaskId === null && witness.analystEvents === null
    && exactToolPair(request, discoveryAnalystPlanCallId).status === "absent"
    && witness.graphRevision === 1 + events.length
  const planCall = exactToolPair(request, discoveryAnalystPlanCallId)
  const plan = record(planCall.output), input = record(planCall.input)
  const planned = Array.isArray(plan?.nodes) ? record(plan.nodes[0]) : null
  const analystSteps = [{ type: "task.started", attempt: 1, expectedRevision: 6, revision: 7 },
    { type: "task.completed", attempt: 1, expectedRevision: 7, revision: 8 }]
  const analystEvents = witness.analystEvents
  if (events.length !== 4 || state.status !== "completed" || !Array.isArray(analystEvents)
    || analystEvents.length > analystSteps.length || witness.analystTaskId !== analyst.taskId) return false
  for (let index = 0; index < analystEvents.length; index += 1) {
    const event = record(analystEvents[index]), expected = analystSteps[index]
    if (!event || event.envelopeType !== "item.delta" || event.payloadKind !== "lifecycle" || event.actor !== "system"
      || event.correlationId !== ids.turnId || event.causationId !== null || event.taskId !== analyst.taskId
      || event.itemId !== taskGraphItemId(ids.rootTaskId)
      || event.idempotencyKey !== taskGraphLifecycleKey(ids.rootTaskId, "analyst", expected.attempt, expected.type)
      || event.type !== expected.type || event.expectedRevision !== expected.expectedRevision || event.revision !== expected.revision
      || !/^\d+$/.test(String(event.sequence))
      || index > 0 && BigInt(event.sequence) <= BigInt(analystEvents[index - 1].sequence)
      || BigInt(event.sequence) <= BigInt(events[events.length - 1].sequence)) return false
  }
  const analystStates = [{ status: "queued", attemptCount: 0 }, { status: "running", attemptCount: 1 },
    { status: "completed", attemptCount: 1 }]
  const analystState = analystStates[analystEvents.length]
  return !!analystState && witness.analystStatus === analystState.status
    && Number(witness.analystAttemptCount) === analystState.attemptCount && analyst.status === analystState.status
    && witness.graphRevision === 6 + analystEvents.length && planCall.status === "paired"
    && planCall.name === "agent.plan" && input?.expectedRevision === 5
    && isDeepStrictEqual(input.nodes, [expectedAnalyst]) && plan?.status === "accepted" && plan.revision === 6
    && Array.isArray(plan.nodes) && plan.nodes.length === 1 && planned?.key === "analyst"
    && planned.taskId === analyst.taskId && planned.status === "queued"
}
async function readScoutRestartLifecycleWitness(analystTaskId) {
  const { rows } = await pool.query(`
    SELECT session."userId" AS "ownerId", graph."sessionId" AS "graphSessionId",
      graph."turnId" AS "graphTurnId", graph."taskId" AS "graphTaskId", graph."revision" AS "graphRevision",
      graph."content" AS "graphContent", CASE WHEN jsonb_typeof(graph."content"->'nodes') = 'array'
        THEN jsonb_array_length(graph."content"->'nodes') ELSE 0 END AS "graphNodeCount",
      turn."rootTaskId" AS "turnRootTaskId", graphNode.ordinality::int AS "taskOrdinal",
      graphNode.value->>'key' AS "nodeKey", task."id" AS "taskId", task."sessionId" AS "taskSessionId",
      task."turnId" AS "taskTurnId", task."rootTaskId" AS "taskRootTaskId",
      task."parentTaskId" AS "taskParentTaskId", task."role" AS "taskRole",
      task."status" AS "taskStatus", task."attemptCount", event."taskId" AS "eventTaskId",
      event."itemId" AS "eventItemId", event."type" AS "envelopeType", event."actor",
      event."correlationId", event."causationId", event."sequence", event."idempotencyKey",
      event."payload"->>'kind' AS "payloadKind", event."payload"->'event'->>'type' AS "type",
      event."payload"->'event'->>'expectedRevision' AS "expectedRevision", event."payload"->>'revision' AS "revision"
    FROM "agent_items" AS graph
    JOIN "agent_turns" AS turn ON turn."id" = graph."turnId" AND turn."sessionId" = graph."sessionId"
    JOIN "agent_sessions" AS session ON session."id" = graph."sessionId"
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(graph."content"->'nodes') = 'array'
      THEN graph."content"->'nodes' ELSE '[]'::jsonb END) WITH ORDINALITY AS graphNode(value, ordinality)
    JOIN "sub_agent_tasks" AS task ON task."id" = graphNode.value->>'taskId'
      AND task."sessionId" = graph."sessionId" AND task."turnId" = graph."turnId"
      AND task."rootTaskId" = turn."rootTaskId" AND task."parentTaskId" = turn."rootTaskId"
      AND ((graphNode.ordinality = 1 AND graphNode.value->>'key' = 'scout'
          AND task."id" = $6 AND task."role" = 'scout')
        OR (graphNode.ordinality = 2 AND graphNode.value->>'key' = 'analyst'
          AND $7::text IS NOT NULL AND task."id" = $7 AND task."role" = 'analyst'))
    LEFT JOIN "agent_events" AS event ON event."sessionId" = graph."sessionId"
      AND event."turnId" = graph."turnId" AND event."itemId" = graph."id" AND event."taskId" = task."id"
      AND event."type" IN ('item.delta', 'task_graph.lifecycle') AND event."payload"->>'kind' = 'lifecycle'
    WHERE graph."id" = $1 AND graph."sessionId" = $2 AND graph."turnId" = $3
      AND graph."taskId" = $4 AND graph."type" = 'task_graph' AND turn."rootTaskId" = $4
      AND turn."userId" = $5 AND session."userId" = $5
    ORDER BY graphNode.ordinality, event."sequence" LIMIT 8`,
  [taskGraphItemId(ids.rootTaskId), ids.sessionId, ids.turnId, ids.rootTaskId,
    ids.userId, ids.scoutTaskId, analystTaskId ?? null])
  if (rows.length === 0 || rows.length > 6) return null
  const first = rows[0], snapshot = record(first.graphContent)
  if (rows.some(row => row.ownerId !== ids.userId || row.graphSessionId !== ids.sessionId
    || row.graphTurnId !== ids.turnId || row.graphTaskId !== ids.rootTaskId
    || row.graphRevision !== first.graphRevision || row.graphNodeCount !== first.graphNodeCount
    || row.turnRootTaskId !== ids.rootTaskId)) return null
  const taskFor = ordinal => rows.find(row => row.taskOrdinal === ordinal)
  const scoutTask = taskFor(1), analystTask = taskFor(2)
  if (!scoutTask || scoutTask.nodeKey !== "scout" || scoutTask.taskId !== ids.scoutTaskId
    || analystTaskId === undefined && analystTask || analystTaskId !== undefined
      && (!analystTask || analystTask.nodeKey !== "analyst" || analystTask.taskId !== analystTaskId)) return null
  if (rows.some(row => ![1, 2].includes(row.taskOrdinal)
    || row.taskOrdinal === 1 && (row.taskSessionId !== ids.sessionId || row.taskTurnId !== ids.turnId
      || row.taskRootTaskId !== ids.rootTaskId || row.taskParentTaskId !== ids.rootTaskId || row.taskRole !== "scout"
      || row.taskStatus !== scoutTask.taskStatus || row.attemptCount !== scoutTask.attemptCount)
    || row.taskOrdinal === 2 && (row.taskSessionId !== ids.sessionId || row.taskTurnId !== ids.turnId
      || row.taskRootTaskId !== ids.rootTaskId || row.taskParentTaskId !== ids.rootTaskId || row.taskRole !== "analyst"
      || row.taskStatus !== analystTask.taskStatus || row.attemptCount !== analystTask.attemptCount))) return null
  const eventsFor = ordinal => rows.filter(row => row.taskOrdinal === ordinal && row.eventTaskId !== null).map(row => ({
    taskId: row.eventTaskId, itemId: row.eventItemId, envelopeType: row.envelopeType,
    actor: row.actor, correlationId: row.correlationId, causationId: row.causationId,
    sequence: String(row.sequence), idempotencyKey: row.idempotencyKey,
    payloadKind: row.payloadKind, type: row.type, expectedRevision: Number(row.expectedRevision),
    revision: Number(row.revision),
  }))
  const analystEvents = analystTask ? eventsFor(2) : null
  return { ownerId: first.ownerId, sessionId: ids.sessionId, turnId: ids.turnId, rootTaskId: ids.rootTaskId,
    turnRootTaskId: first.turnRootTaskId, graphSessionId: first.graphSessionId,
    graphTurnId: first.graphTurnId, graphTaskId: first.graphTaskId, graphRevision: Number(first.graphRevision),
    snapshotNodes: Array.isArray(snapshot?.nodes) ? snapshot.nodes.map(record) : null,
    taskId: scoutTask.taskId, taskSessionId: scoutTask.taskSessionId, taskTurnId: scoutTask.taskTurnId,
    taskRootTaskId: scoutTask.taskRootTaskId, taskParentTaskId: scoutTask.taskParentTaskId,
    taskRole: scoutTask.taskRole, taskStatus: scoutTask.taskStatus, attemptCount: Number(scoutTask.attemptCount),
    events: eventsFor(1), analystTaskId: analystTask?.taskId ?? null,
    analystStatus: analystTask?.taskStatus ?? null,
    analystAttemptCount: analystTask ? Number(analystTask.attemptCount) : null, analystEvents }
}
function safeGraphReadFailureClass(error) {
  const category = safeFailureCategory(error)
  if (category.startsWith("database_")) return "database"
  if (category.includes("task_graph") || category.includes("coordination")) return "task_graph"
  return "other"
}
function boundedPlanningRead(planningRead) {
  const read = record(planningRead)
  const outcome = new Set(["not_started", "returned", "failed"]).has(read?.outcome) ? read.outcome : "failed"
  const scopeMatches = typeof read?.scopeMatches === "boolean" ? read.scopeMatches : null
  const trustedScope = outcome === "returned" && scopeMatches === true
  const errorClass = new Set(["none", "database", "task_graph", "other"]).has(read?.errorClass)
    ? read.errorClass : outcome === "failed" ? "other" : "none"
  return {
    calls: boundedFixtureCount(read?.calls), outcome,
    revision: trustedScope ? boundedTaskGraphRevision(read?.revision) : null,
    nodeCount: trustedScope ? boundedFixtureCount(read?.nodeCount) : null,
    scopeMatches,
    errorClass: outcome === "failed" ? errorClass : "none",
  }
}
async function readDiscoveryGraphFailureSnapshot(request, planningRead) {
  const snapshot = {
    planningRead: boundedPlanningRead(planningRead),
    requestObservation: taskGraphRequestObservationDiagnostic(request, planningRead),
    persisted: { readStatus: "unavailable", errorClass: "other", graph: null, plan: null },
  }
  let client, transaction = false
  try {
    client = await pool.connect()
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
    transaction = true
    await client.query("SELECT set_config('app.user_id', $1, true)", [ids.userId])
    const graphResult = await client.query(`SELECT COUNT(*)::int AS "rowCount",
        bool_and(graph."sessionId" = $2 AND graph."turnId" = $3 AND graph."taskId" = $4
          AND graph."type" = 'task_graph' AND turn."rootTaskId" = $4
          AND turn."userId" = $5 AND session."userId" = $5) AS "scopeMatches",
        bool_and(graph."content"->>'schemaVersion' = 'agent-harness.v2.task-graph') AS "schemaMatches",
        bool_and(jsonb_typeof(graph."content"->'nodes') = 'array') AS "nodesArray",
        max(graph."revision") AS "revision",
        max(CASE WHEN jsonb_typeof(graph."content"->'nodes') = 'array'
          THEN jsonb_array_length(graph."content"->'nodes') ELSE NULL END) AS "nodeCount"
      FROM "agent_items" AS graph
      LEFT JOIN "agent_turns" AS turn ON turn."id" = graph."turnId" AND turn."sessionId" = graph."sessionId"
      LEFT JOIN "agent_sessions" AS session ON session."id" = graph."sessionId"
      WHERE graph."id" = $1`,
    [taskGraphItemId(ids.rootTaskId), ids.sessionId, ids.turnId, ids.rootTaskId, ids.userId])
    const planResult = await client.query(`WITH scoped_turn AS (
        SELECT turn."id", turn."sessionId", turn."rootTaskId"
        FROM "agent_turns" AS turn JOIN "agent_sessions" AS session ON session."id" = turn."sessionId"
        WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."rootTaskId" = $3
          AND turn."userId" = $4 AND session."userId" = $4
      ), root_items AS (
        SELECT item.*, turn."rootTaskId" AS "rootTaskId" FROM "agent_items" AS item JOIN scoped_turn AS turn
          ON turn."id" = item."turnId" AND turn."sessionId" = item."sessionId"
        WHERE item."type" IN ('tool_call', 'tool_result')
          AND (item."taskId" IS NULL OR item."taskId" = turn."rootTaskId")
      ), plan_calls AS (
        SELECT item.* FROM root_items AS item JOIN "agent_steps" AS step
          ON step."id" = item."stepId" AND step."sessionId" = item."sessionId"
          AND step."turnId" = item."turnId" AND (step."taskId" IS NULL OR step."taskId" = item."rootTaskId")
        WHERE item."type" = 'tool_call' AND item."content"->>'toolName' = 'agent.plan'
          AND item."content"->>'toolCallId' = $5
      ), plan_results AS (
        SELECT item.* FROM root_items AS item
        WHERE item."type" = 'tool_result' AND item."content"->>'toolCallId' = $5
      ), exact_pairs AS (
        SELECT call."content" AS "callContent", result."content" AS "resultContent"
        FROM plan_calls AS call JOIN plan_results AS result
          ON result."content"->>'toolCallId' = call."content"->>'toolCallId'
          AND result."stepId" = call."stepId"
      )
      SELECT (SELECT COUNT(*)::int FROM scoped_turn) AS "scopeCount",
        (SELECT COUNT(*)::int FROM plan_calls) AS "callCount",
        (SELECT COUNT(*)::int FROM plan_results) AS "resultCount",
        (SELECT COUNT(*)::int FROM exact_pairs) AS "pairCount",
        (SELECT CASE WHEN COUNT(*) = 1 THEN MAX("callContent"->'input'->>'expectedRevision') ELSE NULL END FROM exact_pairs) AS "expectedRevision",
        (SELECT CASE WHEN COUNT(*) = 1 THEN MAX("resultContent"->'output'->>'status') ELSE NULL END FROM exact_pairs) AS "receiptStatus",
        (SELECT CASE WHEN COUNT(*) = 1 THEN MAX("resultContent"->'output'->>'revision') ELSE NULL END FROM exact_pairs) AS "receiptRevision",
        (SELECT CASE WHEN COUNT(*) = 1 THEN (
          SELECT COUNT(*)::int FROM exact_pairs AS pair CROSS JOIN LATERAL jsonb_array_elements(
            CASE WHEN jsonb_typeof(pair."resultContent"->'output'->'nodes') = 'array'
              THEN pair."resultContent"->'output'->'nodes' ELSE '[]'::jsonb END
          ) AS node WHERE node.value->>'key' = 'scout'
        ) ELSE NULL END FROM exact_pairs) AS "scoutNodeCount"`,
    [ids.turnId, ids.sessionId, ids.rootTaskId, ids.userId, discoveryPlanCallId])
    const graph = record(graphResult.rows[0]), plan = record(planResult.rows[0])
    await client.query("COMMIT")
    transaction = false
    snapshot.persisted = {
      readStatus: "available", errorClass: "none",
      graph: graph ? projectPersistedGraphRead(graph) : null,
      plan: plan ? projectPersistedPlanRead(plan) : null,
    }
  } catch (error) {
    if (transaction) await client?.query("ROLLBACK").catch(() => undefined)
    snapshot.persisted.errorClass = safeGraphReadFailureClass(error)
  } finally {
    try { client?.release() } catch { /* Diagnostic cleanup cannot affect the original failure. */ }
  }
  return snapshot
}
function scoutRestartGraphMatches(request, graph, nodes, scout, analyst, witness) {
  return ownsScoutRestartRoot(request) && scoutRestartLifecycleMatches(witness, graph, nodes, scout, analyst, request)
}
function scoutRestartRecoveryWaitObservation(request, taskId, oldWaitId) {
  const pair = exactToolPair(request, discoveryRecoveryWaitCallId)
  if (pair.status === "absent") return "receipt_absent"
  if (pair.status !== "paired" || pair.name !== "agent.wait"
    || !isDeepStrictEqual(pair.input, waitArgs(discoveryRecoveryWaitKey, [taskId]))) return "scope_mismatch"
  const output = record(pair.output)
  const exactTask = task => task?.taskId === taskId && task.role === "scout" && task.status === "completed"
  const exactIds = values => Array.isArray(values) && values.length === 1 && values[0] === taskId
  if (!output || typeof output.waitId !== "string" || !output.waitId || output.waitId === oldWaitId
    || !exactIds(output.taskIds)) return "scope_mismatch"
  if (output.status === "ready" && exactIds(output.matchedTaskIds)
    && Array.isArray(output.tasks) && output.tasks.length === 1 && exactTask(record(output.tasks[0]))) return "inline_ready"
  if (output.status !== "waiting" || !Array.isArray(output.matchedTaskIds) || output.matchedTaskIds.length !== 0) return "receipt_other"
  const archived = request.messages.flatMap(message => message?.content ?? []).filter(part =>
    part?.type === "tool_result" && part.toolUseId === "wait:" + output.waitId)
  if (archived.length !== 1 || archived[0].isError === true || typeof archived[0].content !== "string") return "scope_mismatch"
  let outcome
  try { outcome = record(JSON.parse(archived[0].content)) } catch { return "scope_mismatch" }
  const tasks = Array.isArray(outcome?.tasks) ? outcome.tasks.map(record) : []
  if (outcome?.waitId !== output.waitId || !exactIds(outcome.targetTaskIds) || tasks.length !== 1
    || tasks[0]?.taskId !== taskId || tasks[0]?.role !== "scout") return "archive_other"
  if (outcome.status === "timed_out" && Array.isArray(outcome.matchedTaskIds) && outcome.matchedTaskIds.length === 0) {
    return "archive_timed_out"
  }
  if (!exactIds(outcome.matchedTaskIds) || !exactTask(tasks[0])) return "archive_other"
  return outcome.status === "ready" ? "archive_ready" : "archive_other"
}
function usesScoutRestartTimeoutRecovery(observation) { return observation === "archive_timed_out" }
function scoutRestartTimeoutRecoveryDisposition(request, graph, nodes, scout, analyst, witness) {
  if (!usesScoutRestartTimeoutRecovery(scoutRestartWaitObservation(request, discoveryWaitCallId, ids.scoutTaskId, "scout"))) {
    throw new Error("p3_discovery_wait_recovery_scope_invalid")
  }
  const originalWait = exactToolPair(request, discoveryWaitCallId)
  const originalOutput = record(originalWait.output), originalInput = record(originalWait.input)
  if (originalWait.status !== "paired" || originalWait.name !== "agent.wait"
    || !isDeepStrictEqual(originalInput, waitArgs("p3-process-restart-discovery-wait", [ids.scoutTaskId]))
    || originalOutput?.status !== "waiting" || typeof originalOutput.waitId !== "string"
    || !scoutRestartGraphMatches(request, graph, nodes, scout, analyst, witness)) {
    throw new Error("p3_discovery_wait_recovery_scope_invalid")
  }
  const recoveryWait = scoutRestartRecoveryWaitObservation(request, ids.scoutTaskId, originalOutput.waitId)
  if (recoveryWait === "receipt_absent") {
    if (analyst || !request.tools.some(tool => record(tool)?.name === "agent.wait")) {
      throw new Error("p3_discovery_wait_recovery_scope_invalid")
    }
    return "request_wait"
  }
  if (!["inline_ready", "archive_ready"].includes(recoveryWait) || scout.status !== "completed") {
    throw new Error("p3_discovery_wait_recovery_not_ready")
  }
  assertPassedVerificationReport(scout.verificationReport, "candidate-count")
  return recoveryWait
}
function assertScoutRestartTimeoutRecoverySelfTest() {
  const taskId = ids.scoutTaskId
  const lifecycleEvents = scoutRestartLifecycleEvents()
  const states = [
    { status: "queued", attemptCount: 0 }, { status: "running", attemptCount: 1 },
    { status: "queued", attemptCount: 1 }, { status: "running", attemptCount: 2 },
    { status: "completed", attemptCount: 2 },
  ]
  const makeRequest = ({ ownerId = ids.userId, lifecycleCount = 0, originalStatus = "timed_out",
    analyst = false, analystLifecycleCount = 0 } = {}) => {
    const state = states[lifecycleCount]
    const scout = { ...node("scout", "scout", discoveryScoutGoal, ["Read one owner-scoped job"], []),
      taskId, status: state.status }
    if (state.status === "completed") scout.verificationReport = {
      verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "passed", reasonCode: "criteria_met", evidenceDigest: "a".repeat(64),
      criteria: [{ criterionId: "candidate-count", status: "passed", reasonCode: "criteria_met" }],
    }
    const analystStates = [{ status: "queued", attemptCount: 0 }, { status: "running", attemptCount: 1 },
      { status: "completed", attemptCount: 1 }]
    const analystState = analystStates[analystLifecycleCount]
    const analystNode = analyst ? { ...node("analyst", "analyst", discoveryAnalystGoal,
      ["Return an evidence-bound score"], ["scout"]), taskId: "p3-scout-timeout-self-test-analyst",
      status: analystState.status } : null
    const graph = { kind: "task_graph_current", revision: 1 + lifecycleCount + (analyst ? 1 + analystLifecycleCount : 0),
      nodes: analystNode ? [scout, analystNode] : [scout] }
    const events = lifecycleEvents.slice(0, lifecycleCount).map((event, index) => ({
      taskId, itemId: taskGraphItemId(ids.rootTaskId), envelopeType: "item.delta", actor: "system",
      correlationId: ids.turnId, causationId: null, sequence: String(100 + index), idempotencyKey: event.idempotencyKey,
      payloadKind: "lifecycle", type: event.type, expectedRevision: event.expectedRevision, revision: event.revision,
    }))
    const analystEvents = [
      { type: "task.started", attempt: 1, expectedRevision: 6, revision: 7 },
      { type: "task.completed", attempt: 1, expectedRevision: 7, revision: 8 },
    ].slice(0, analystLifecycleCount).map((event, index) => ({
      taskId: analystNode.taskId, itemId: taskGraphItemId(ids.rootTaskId), envelopeType: "item.delta",
      actor: "system", correlationId: ids.turnId, causationId: null, sequence: String(200 + index),
      idempotencyKey: taskGraphLifecycleKey(ids.rootTaskId, "analyst", event.attempt, event.type),
      payloadKind: "lifecycle", type: event.type, expectedRevision: event.expectedRevision, revision: event.revision,
    }))
    const snapshotNodes = [node("scout", "scout", discoveryScoutGoal, ["Read one owner-scoped job"], []),
      ...(analystNode ? [node("analyst", "analyst", discoveryAnalystGoal, ["Return an evidence-bound score"], ["scout"])] : [])]
      .map((value, index) => ({ ...value, taskId: index === 0 ? taskId : analystNode.taskId }))
    const witness = { ownerId: ids.userId, sessionId: ids.sessionId, turnId: ids.turnId, rootTaskId: ids.rootTaskId,
      turnRootTaskId: ids.rootTaskId, graphSessionId: ids.sessionId, graphTurnId: ids.turnId, graphTaskId: ids.rootTaskId,
      graphRevision: graph.revision, snapshotNodes, taskId, taskSessionId: ids.sessionId, taskTurnId: ids.turnId,
      taskRootTaskId: ids.rootTaskId, taskParentTaskId: ids.rootTaskId, taskRole: "scout",
      taskStatus: state.status, attemptCount: state.attemptCount, events,
      analystTaskId: analystNode?.taskId ?? null, analystStatus: analystNode?.status ?? null,
      analystAttemptCount: analyst ? analystState.attemptCount : null, analystEvents: analyst ? analystEvents : null }
    const waitInput = waitArgs("p3-process-restart-discovery-wait", [taskId])
    const waitId = "p3-scout-timeout-self-test-old-wait"
    const archive = {
      waitId, status: originalStatus, targetTaskIds: [taskId],
      matchedTaskIds: originalStatus === "ready" ? [taskId] : [],
      tasks: [{ taskId, role: "scout", status: originalStatus === "ready" ? "completed" : "running" }],
    }
    const messages = [
      { role: "assistant", content: [{ type: "tool_use", id: discoveryPlanCallId, name: "agent.plan",
        input: { expectedRevision: 0, nodes: [node("scout", "scout", discoveryScoutGoal, ["Read one owner-scoped job"], [])] } }] },
      { role: "assistant", content: [{ type: "tool_result", toolUseId: discoveryPlanCallId,
        content: JSON.stringify({ status: "accepted", revision: 1, nodes: [{ key: "scout", taskId, status: "queued" }] }) }] },
      { role: "assistant", content: [{ type: "text", text: "{\"kind\":\"task_graph_current\"}\n" + JSON.stringify(graph) }] },
      { role: "assistant", content: [{ type: "tool_use", id: discoveryWaitCallId, name: "agent.wait", input: waitInput }] },
      { role: "assistant", content: [{ type: "tool_result", toolUseId: discoveryWaitCallId,
        content: JSON.stringify({ status: "waiting", waitId, taskIds: [taskId], matchedTaskIds: [] }) }] },
      { role: "assistant", content: [{ type: "tool_result", toolUseId: "wait:" + waitId, content: JSON.stringify(archive) }] },
    ]
    if (analyst) {
      const recoveryWaitId = "p3-scout-timeout-self-test-recovery-wait"
      const report = scout.verificationReport
      messages.push(
        { role: "assistant", content: [{ type: "tool_use", id: discoveryRecoveryWaitCallId, name: "agent.wait",
          input: waitArgs(discoveryRecoveryWaitKey, [taskId]) }] },
        { role: "assistant", content: [{ type: "tool_result", toolUseId: discoveryRecoveryWaitCallId,
          content: JSON.stringify({ status: "waiting", waitId: recoveryWaitId, taskIds: [taskId], matchedTaskIds: [] }) }] },
        { role: "assistant", content: [{ type: "tool_result", toolUseId: "wait:" + recoveryWaitId,
          content: JSON.stringify({ waitId: recoveryWaitId, status: "ready", targetTaskIds: [taskId],
            matchedTaskIds: [taskId], tasks: [{ taskId, role: "scout", status: "completed", verificationReport: report }] }) }] },
        { role: "assistant", content: [{ type: "tool_use", id: discoveryAnalystPlanCallId, name: "agent.plan",
          input: { expectedRevision: 5, nodes: [node("analyst", "analyst", discoveryAnalystGoal,
            ["Return an evidence-bound score"], ["scout"])] } }] },
        { role: "assistant", content: [{ type: "tool_result", toolUseId: discoveryAnalystPlanCallId,
          content: JSON.stringify({ status: "accepted", revision: 6,
            nodes: [{ key: "analyst", taskId: analystNode.taskId, status: "queued" }] }) }] },
      )
    }
    return {
      graph, scout, analyst: analystNode, witness,
      request: {
        metadata: { userId: ownerId, sessionId: ids.sessionId, turnId: ids.turnId, taskId: ids.rootTaskId },
        tools: [{ name: "agent.wait" }, { name: "agent.plan" }], messages,
      },
    }
  }
  const expectError = (action, message) => {
    try { action() } catch (error) {
      if (error instanceof Error && error.message === message) return
    }
    throw new Error("p3_discovery_wait_recovery_self_test_failed")
  }
  for (let lifecycleCount = 0; lifecycleCount <= lifecycleEvents.length; lifecycleCount += 1) {
    const progressed = makeRequest({ lifecycleCount }), graph = graphFromRequest(progressed.request)
    if (!usesScoutRestartTimeoutRecovery(scoutRestartWaitObservation(progressed.request, discoveryWaitCallId, taskId, "scout"))
      || scoutRestartTimeoutRecoveryDisposition(progressed.request, graph, graph?.nodes.map(record) ?? [],
        progressed.scout, null, progressed.witness) !== "request_wait") {
      throw new Error("p3_discovery_wait_recovery_self_test_failed")
    }
  }
  for (let analystLifecycleCount = 0; analystLifecycleCount <= 2; analystLifecycleCount += 1) {
    const timedOut = makeRequest({ lifecycleCount: 4, analyst: true, analystLifecycleCount })
    const graph = graphFromRequest(timedOut.request), nodes = graph?.nodes.map(record) ?? []
    if (scoutRestartTimeoutRecoveryDisposition(timedOut.request, graph, nodes, timedOut.scout, timedOut.analyst,
      timedOut.witness) !== "archive_ready") throw new Error("p3_discovery_wait_recovery_self_test_failed")
  }
  const originalReady = makeRequest({ originalStatus: "ready" })
  if (usesScoutRestartTimeoutRecovery(scoutRestartWaitObservation(originalReady.request, discoveryWaitCallId, taskId, "scout"))) {
    throw new Error("p3_discovery_wait_recovery_self_test_failed")
  }
  const foreignOwner = makeRequest({ ownerId: "p3-foreign-scout-timeout-owner" })
  expectError(() => scoutRestartTimeoutRecoveryDisposition(foreignOwner.request,
    graphFromRequest(foreignOwner.request), [foreignOwner.scout], foreignOwner.scout, null, foreignOwner.witness),
    "p3_discovery_wait_recovery_scope_invalid")
  const staleRevision = makeRequest({ lifecycleCount: 0 })
  const staleGraph = { ...staleRevision.graph, revision: 2 }
  staleRevision.request.messages[2].content[0].text = "{\"kind\":\"task_graph_current\"}\n" + JSON.stringify(staleGraph)
  expectError(() => scoutRestartTimeoutRecoveryDisposition(staleRevision.request,
    graphFromRequest(staleRevision.request), [staleRevision.scout], staleRevision.scout, null, staleRevision.witness),
    "p3_discovery_wait_recovery_scope_invalid")
  const missingLifecycle = makeRequest({ lifecycleCount: 4 })
  missingLifecycle.witness.events.pop()
  expectError(() => scoutRestartTimeoutRecoveryDisposition(missingLifecycle.request, missingLifecycle.graph,
    missingLifecycle.graph.nodes, missingLifecycle.scout, null, missingLifecycle.witness), "p3_discovery_wait_recovery_scope_invalid")
  const staleLifecycle = makeRequest({ lifecycleCount: 4 })
  staleLifecycle.witness.events[1].expectedRevision = 1
  expectError(() => scoutRestartTimeoutRecoveryDisposition(staleLifecycle.request, staleLifecycle.graph,
    staleLifecycle.graph.nodes, staleLifecycle.scout, null, staleLifecycle.witness), "p3_discovery_wait_recovery_scope_invalid")
  const foreignLifecycle = makeRequest({ lifecycleCount: 4 })
  foreignLifecycle.witness.events[2].taskId = "p3-foreign-scout-timeout-task"
  expectError(() => scoutRestartTimeoutRecoveryDisposition(foreignLifecycle.request, foreignLifecycle.graph,
    foreignLifecycle.graph.nodes, foreignLifecycle.scout, null, foreignLifecycle.witness), "p3_discovery_wait_recovery_scope_invalid")
  const futureLifecycle = makeRequest({ lifecycleCount: 4 })
  futureLifecycle.witness.events.push({ ...futureLifecycle.witness.events[3], type: "task.started",
    idempotencyKey: taskGraphLifecycleKey(ids.rootTaskId, "scout", 3, "task.started"), expectedRevision: 5,
    revision: 6, sequence: "104" })
  expectError(() => scoutRestartTimeoutRecoveryDisposition(futureLifecycle.request, futureLifecycle.graph,
    futureLifecycle.graph.nodes, futureLifecycle.scout, null, futureLifecycle.witness), "p3_discovery_wait_recovery_scope_invalid")
  const badAnalystRevision = makeRequest({ lifecycleCount: 4, analyst: true })
  badAnalystRevision.request.messages.find(message => message.content.some(part => part.id === discoveryAnalystPlanCallId))
    .content[0].input.expectedRevision = 1
  expectError(() => scoutRestartTimeoutRecoveryDisposition(badAnalystRevision.request, badAnalystRevision.graph,
    badAnalystRevision.graph.nodes, badAnalystRevision.scout, badAnalystRevision.analyst, badAnalystRevision.witness),
    "p3_discovery_wait_recovery_scope_invalid")
  const outOfOrderAnalyst = makeRequest({ lifecycleCount: 4, analyst: true, analystLifecycleCount: 1 })
  outOfOrderAnalyst.witness.analystEvents[0].sequence = outOfOrderAnalyst.witness.events[3].sequence
  expectError(() => scoutRestartTimeoutRecoveryDisposition(outOfOrderAnalyst.request, outOfOrderAnalyst.graph,
    outOfOrderAnalyst.graph.nodes, outOfOrderAnalyst.scout, outOfOrderAnalyst.analyst, outOfOrderAnalyst.witness),
    "p3_discovery_wait_recovery_scope_invalid")
  const wrongAnalystDependency = makeRequest({ lifecycleCount: 4, analyst: true })
  const wrongGraph = { ...wrongAnalystDependency.graph, nodes: wrongAnalystDependency.graph.nodes.map(value =>
    value.key === "analyst" ? { ...value, dependsOn: [] } : value) }
  wrongAnalystDependency.analyst.dependsOn = []
  wrongAnalystDependency.witness.snapshotNodes[1].dependsOn = []
  wrongAnalystDependency.request.messages[2].content[0].text = "{\"kind\":\"task_graph_current\"}\n" + JSON.stringify(wrongGraph)
  const wrongCurrentGraph = graphFromRequest(wrongAnalystDependency.request)
  expectError(() => scoutRestartTimeoutRecoveryDisposition(wrongAnalystDependency.request, wrongCurrentGraph,
    wrongCurrentGraph.nodes, wrongAnalystDependency.scout, wrongAnalystDependency.analyst, wrongAnalystDependency.witness),
    "p3_discovery_wait_recovery_scope_invalid")
  const secondTimeout = makeRequest()
  const recoveryWaitId = "p3-scout-timeout-self-test-recovery-wait"
  secondTimeout.request.messages.push(
    { role: "assistant", content: [{ type: "tool_use", id: discoveryRecoveryWaitCallId, name: "agent.wait",
      input: waitArgs(discoveryRecoveryWaitKey, [taskId]) }] },
    { role: "assistant", content: [{ type: "tool_result", toolUseId: discoveryRecoveryWaitCallId,
      content: JSON.stringify({ status: "waiting", waitId: recoveryWaitId, taskIds: [taskId], matchedTaskIds: [] }) }] },
    { role: "assistant", content: [{ type: "tool_result", toolUseId: "wait:" + recoveryWaitId,
      content: JSON.stringify({ waitId: recoveryWaitId, status: "timed_out", targetTaskIds: [taskId], matchedTaskIds: [],
        tasks: [{ taskId, role: "scout", status: "running" }] }) }] },
  )
  if (scoutRestartRecoveryWaitObservation(secondTimeout.request, taskId, "p3-scout-timeout-self-test-old-wait") !== "archive_timed_out") {
    throw new Error("p3_discovery_wait_recovery_self_test_failed")
  }
  expectError(() => scoutRestartTimeoutRecoveryDisposition(secondTimeout.request,
    graphFromRequest(secondTimeout.request), [secondTimeout.scout], secondTimeout.scout, null, secondTimeout.witness),
    "p3_discovery_wait_recovery_not_ready")
}

function restoredWaitEvidenceFromRequest(request) {
  return request.messages.flatMap(message => message.content).flatMap(part => {
    if (part.type !== "tool_result" || typeof part.content !== "string") return []
    let value
    try { value = record(JSON.parse(part.content)) } catch { return [] }
    const output = record(value?.output) ?? value
    if (!output || typeof output.waitId !== "string") return []
    const durable = typeof part.toolUseId === "string" && part.toolUseId.startsWith("wait:")
    const targets = Array.isArray(output.targetTaskIds) ? output.targetTaskIds : output.taskIds
    const tasks = Array.isArray(output.tasks) ? output.tasks.map(record).filter(Boolean) : []
    return [{
      source: durable ? "durable_wait_outcome" : "original_wait_receipt",
      status: diagnosticEnum(output.status, WAIT_OUTPUT_STATUS_ALLOWLIST),
      targetCount: Array.isArray(targets) ? Math.min(targets.length, 16) : null,
      matchedCount: Array.isArray(output.matchedTaskIds) ? Math.min(output.matchedTaskIds.length, 16) : null,
      taskCount: Array.isArray(output.tasks) ? Math.min(output.tasks.length, 16) : null,
      completedTaskCount: tasks.filter(task => task?.status === "completed").length,
    }]
  }).slice(0, 4)
}
function assertPassedVerificationReport(value, criterionId) {
  const report = record(value), criteria = Array.isArray(report?.criteria) ? report.criteria.map(record) : []
  const criterion = criteria.find(item => item?.criterionId === criterionId)
  if (report?.verifierVersion !== TASK_GRAPH_VERIFIER_VERSION || report.status !== "passed" || report.reasonCode !== "criteria_met"
    || !/^[a-f0-9]{64}$/.test(report.evidenceDigest ?? "") || criteria.length !== 1
    || criterion?.status !== "passed" || criterion.reasonCode !== "criteria_met") {
    throw new Error("p3_typed_verification_report_not_restored:" + criterionId)
  }
  return report
}
function modelProfile() {
  return { provider: "fixture", model: "fixture-model", nativeTools: true, structuredOutput: true, streaming: true,
    continuationCursor: false, supportsParallelTools: false, supportsStreamingToolArgs: false, supportsReasoningSummary: false,
    supportsResponseContinuation: false, supportsProviderConversation: false, supportsBackgroundResponse: false, maxContextTokens: null, maxOutputTokens: 128, costClass: "low" }
}
function selectedJobDraftModel(selected, task, observations) {
  const callId = `ac6-selected-job-draft-receipt:attempt:${task.attemptCount}`
  const baseArtifactId = `cover-letter-base:${hashArtifactContent({ userId: selected.userId, jobId: selected.jobId }).slice(7)}`
  const baseHash = hashArtifactContent({ kind: "cover_letter_base", jobId: selected.jobId })
  let rounds = 0
  return {
    id: "ac6-disposable-pg-selected-job-model", profile: modelProfile(),
    async *stream(request) {
      rounds++
      if (rounds === 1) {
        observeSelectedJobSourceCanaries(request, selected, 1, observations)
        yield { type: "tool_call_completed", callId, name: "cover_letter.draft", arguments: {
          baseArtifactId, baseHash, content: selected.body, constraints: { maxWords: 160 },
        } }
        yield { type: "completed", finishReason: "tool_calls" }
        return
      }
      const receipt = record(latestToolResult(request, callId))
      const artifactRef = record(receipt?.artifactRef)
      if (!artifactRef) throw new Error("p3_selected_job_draft_receipt_missing")
      yield { type: "text_delta", text: JSON.stringify({
        schemaVersion: ROLE_RESULT_SCHEMA, role: "writer", status: "completed", artifactRef,
      }) }
      yield { type: "completed", finishReason: "stop" }
    },
  }
}
function selectedJobSourceCanaries(selected, worker) {
  const suffix = typeof selected.jobId === "string" && selected.jobId.startsWith("p3-selected-job-")
    ? selected.jobId.slice("p3-selected-job-".length) : ""
  if (!suffix) throw new Error("p3_selected_job_source_canary_unavailable")
  return {
    job: `AC6_TRANSIENT_JOB_SOURCE_W${worker}_${suffix}`,
    resume: `AC6_TRANSIENT_RESUME_SOURCE_W${worker}_${suffix}`,
    persona: `AC6_TRANSIENT_PERSONA_SOURCE_W${worker}_${suffix}`,
  }
}
function observeSelectedJobSourceCanaries(request, selected, worker, observations) {
  const requestText = JSON.stringify(request)
  const current = selectedJobSourceCanaries(selected, worker)
  const sourceCanariesReloaded = {
    job: requestText.includes(current.job),
    resume: requestText.includes(current.resume),
    persona: requestText.includes(current.persona),
  }
  observations.sourceCanariesReloaded = sourceCanariesReloaded
  const old = worker === 2 ? selectedJobSourceCanaries(selected, 1) : null
  if (old) observations.previousSourceCanariesAbsent = {
    job: !requestText.includes(old.job),
    resume: !requestText.includes(old.resume),
    persona: !requestText.includes(old.persona),
  }
  if (Object.values(sourceCanariesReloaded).some(value => !value)
    || (old && Object.values(observations.previousSourceCanariesAbsent).some(value => !value))) {
    throw new Error("p3_selected_job_transient_source_canaries_invalid")
  }
}
function selectedJobReviewerModel(selected, task, observations) {
  const artifactRef = writerArtifactReferenceFromTaskContext(task.context, selected.jobId)
  const bodyPrefix = "p3-selected-job-"
  if (typeof selected.jobId !== "string" || !selected.jobId.startsWith(bodyPrefix) || selected.jobId.length <= bodyPrefix.length) {
    throw new Error("p3_selected_job_fixture_body_canary_unavailable")
  }
  const privateBodyCanary = `AC6_PRIVATE_COVER_LETTER_${selected.jobId.slice(bodyPrefix.length)}`
  observations.writerReceiptReferenceRecovered = true
  const readCallId = `ac6-selected-job-review-read:attempt:${task.attemptCount}`
  const reviewCallId = `ac6-selected-job-review-receipt:attempt:${task.attemptCount}`
  const stopBeforeReview = task.id === selected.stopReviewerTaskId
  let rounds = 0
  return {
    id: "ac6-disposable-pg-selected-job-model", profile: modelProfile(),
    async *stream(request) {
      rounds++
      if (stopBeforeReview && rounds === 1) say(SELECTED_JOB_STOP_REVIEW_PHASE_MARKERS.round1Entered)
      if (rounds === 1) {
        observeSelectedJobSourceCanaries(request, selected, 2, observations)
        observations.advertisedTools = request.tools.map(tool => record(tool)?.name).filter(name => typeof name === "string")
        // Audit every model-visible request field, while excluding the opaque AbortSignal.
        const modelVisibleRequest = Object.fromEntries(Object.entries(request).filter(([key]) => key !== "signal"))
        const preReadContext = JSON.stringify({ request: modelVisibleRequest, taskContext: task.context })
        observations.preReadContextHash = hashArtifactContent(preReadContext)
        observations.privateBodyAbsentBeforeRead = !preReadContext.includes(privateBodyCanary)
        if (!observations.privateBodyAbsentBeforeRead) throw new Error("p3_selected_job_reviewer_received_body_before_persisted_read")
        if (stopBeforeReview) say(SELECTED_JOB_STOP_REVIEW_PHASE_MARKERS.artifactVersionReadYieldReached)
        yield { type: "tool_call_completed", callId: readCallId, name: "artifact.version.read", arguments: { artifactRef } }
        yield { type: "completed", finishReason: "tool_calls" }
        return
      }
      if (stopBeforeReview && rounds === 2) say(SELECTED_JOB_STOP_REVIEW_PHASE_MARKERS.round2Entered)
      if (rounds === 2) {
        const readResult = record(latestToolResult(request, readCallId))
        const readArtifactRef = record(readResult?.artifactRef)
        observations.sawBody = readArtifactRef?.artifactId === artifactRef.artifactId
          && readArtifactRef?.version === artifactRef.version
          && readArtifactRef?.contentHash === artifactRef.contentHash
          && readArtifactRef?.sourceDigest === artifactRef.sourceDigest
          && readResult?.content === privateBodyCanary
          && hashArtifactContent(readResult.content) === selected.expectedBodyHash
        if (!observations.sawBody) throw new Error("p3_selected_job_reviewer_did_not_receive_artifact_body")
        if (stopBeforeReview) {
          say(SELECTED_JOB_STOP_REVIEW_PHASE_MARKERS.readyEmissionReached)
          say("P3_SELECTED_JOB_STOP_REVIEW_READY " + task.id)
          await waitForCommand("release-selected-job-review:" + task.id)
        }
        yield { type: "tool_call_completed", callId: reviewCallId, name: "artifact.review", arguments: {
          artifactRef, decision: "passed", findings: [],
        } }
        yield { type: "completed", finishReason: "tool_calls" }
        return
      }
      const receipt = record(latestToolResult(request, reviewCallId))
      if (stopBeforeReview) {
        observations.reviewWriteError = receipt?.error ?? null
        if (observations.reviewWriteError !== "private_artifact_review_failed") {
          throw new Error("p3_selected_job_stopped_review_write_not_rejected")
        }
        say("P3_SELECTED_JOB_STOP_REVIEW_REJECTED " + task.id)
        const reviewHash = hashArtifactContent({ status: "stale", stoppedTaskId: task.id, artifactRef })
        yield { type: "text_delta", text: JSON.stringify({
          schemaVersion: ROLE_RESULT_SCHEMA, role: "reviewer", status: "completed", artifactRef,
          reviewStatus: "stale", reviewHash,
        }) }
        yield { type: "completed", finishReason: "stop" }
        return
      }
      if (receipt?.status !== "stale" || typeof receipt.reviewHash !== "string") {
        throw new Error("p3_selected_job_stale_review_receipt_missing")
      }
      observations.reviewStatus = receipt.status
      yield { type: "text_delta", text: JSON.stringify({
        schemaVersion: ROLE_RESULT_SCHEMA, role: "reviewer", status: "completed", artifactRef,
        reviewStatus: receipt.status, reviewHash: receipt.reviewHash,
      }) }
      yield { type: "completed", finishReason: "stop" }
    },
  }
}
async function startSelectedJobQueueWorker(runtime) {
  const { redisConnection } = await loadSharedRedisModule()
  const selected = record(ids.selectedJob)
  if (!selected || typeof selected.queueName !== "string" || selected.queueName.length === 0) return null
  const worker = new Worker(selected.queueName, async job => {
    const payload = parseSubagentJobPayload(job.data)
    if (!payload || payload.sessionId !== selected.sessionId || payload.rootTaskId !== selected.rootTaskId) {
      throw new Error("p3_selected_job_queue_payload_scope_invalid")
    }
    const dispatchIdentity = selected.correctionWriterMode === true
      ? parseSubagentDispatchJobId(job.id, payload.taskId)
      : undefined
    if (selected.correctionWriterMode === true) {
      if (!dispatchIdentity || payload.taskId !== selected.correctionWriterTaskId) {
        throw new Error("p3_correction_writer_dispatch_identity_invalid")
      }
      say(`P3_CORRECTION_WRITER_BULL_DELIVERY ${payload.taskId} ${dispatchIdentity.generation} ${process.pid}`)
    }
    if (payload.taskId === selected.stopReviewerTaskId) {
      say("P3_SELECTED_JOB_STOP_REVIEW_QUEUED " + payload.taskId)
      await waitForCommand("start-selected-job-review:" + payload.taskId)
      say(SELECTED_JOB_STOP_REVIEW_PHASE_MARKERS.commandReceived)
    }
    let leaseIdentity = null
    let childResult = null
    const observations = {}
    const outcome = await runtime.manager.run(payload, async ({ lease }) => {
      if (lease.turnId !== selected.turnId || lease.rootTaskId !== selected.rootTaskId
        || lease.parentTaskId !== selected.rootTaskId || lease.userId !== selected.userId) {
        throw new Error("p3_selected_job_child_lease_scope_invalid")
      }
      const taskSelection = record(record(lease.context)?.selectedJobPreparation)
      const selectedTaskIds = [selected.writerTaskId, selected.reviewerTaskId, selected.stopReviewerTaskId, selected.correctionWriterTaskId]
        .filter(taskId => typeof taskId === "string")
      if (taskSelection?.jobId !== selected.jobId || !selectedTaskIds.includes(lease.id)) {
        throw new Error("p3_selected_job_task_lineage_invalid")
      }
      leaseIdentity = {
        role: lease.role, ownerId: lease.ownerId, attemptCount: lease.attemptCount,
        taskId: lease.id, path: lease.path,
      }
      const turnStore = createPgTurnEngineStore(pool)
      const gatedTurnStore = {
        ...turnStore,
        async startStep(input) {
          if (selected.correctionWriterMode === true && selected.pauseAfterCorrectionReceipt === true
            && input.owner.kind === "task" && input.owner.taskId === selected.correctionWriterTaskId
            && input.attempt === 1 && observations.predecessorArtifactRead === true
            && observations.draftToolCallEmitted === true
            && observations.postDraftStepGateReached !== true) {
            observations.postDraftStepGateReached = true
            say(`P3_CORRECTION_WRITER_POST_DRAFT_STEP_GATE ${lease.id} ${lease.attemptCount}`)
            await waitForCommand(`continue-correction-writer:${lease.id}`)
          }
          return turnStore.startStep(input)
        },
      }
      const executor = createProductionChildExecutor({
        pool,
        turnStore: gatedTurnStore,
        authorizeUsage: async () => noReservationUsageAuthorization(),
        modelRuntimeFactory: ({ task }) => {
          if (task.id === selected.correctionWriterTaskId && selected.correctionWriterMode === true) {
            return createCorrectionWriterRestartModel({ selected, task, observations, modelProfile,
              latestToolResult, record, say, roleResultSchema: ROLE_RESULT_SCHEMA })
          }
          if (task.role === "writer") return selectedJobDraftModel(selected, task, observations)
          if (task.role === "reviewer") return selectedJobReviewerModel(selected, task, observations)
          throw new Error("p3_unexpected_selected_job_child_role")
        },
      })
      childResult = await executor({ lease })
      return childResult
    }, dispatchIdentity)
    const structured = record(record(childResult?.result)?.structuredResult)
    const settlement = {
      ...(selected.correctionWriterMode === true && dispatchIdentity ? { dispatchGeneration: dispatchIdentity.generation } : {}),
      ...leaseIdentity,
      managerStatus: outcome.status,
      childStatus: childResult?.status ?? null,
      artifactRef: structured?.artifactRef ?? null,
      reviewStatus: structured?.reviewStatus ?? null,
      reviewHash: structured?.reviewHash ?? null,
      observations,
    }
    const settlementJson = JSON.stringify(settlement)
    say("P3_SELECTED_JOB_CHILD_SETTLED " + payload.taskId + " " + settlementJson)
    if (selected.correctionWriterMode === true && dispatchIdentity) {
      say(`P3_CORRECTION_WRITER_SETTLED ${payload.taskId} ${dispatchIdentity.generation} ${settlementJson}`)
    }
    return outcome
  }, { connection: redisConnection, skipVersionCheck: true, concurrency: 1,
    ...(selected.correctionWriterMode === true ? { lockDuration: 1_000, stalledInterval: 500, maxStalledCount: 1 } : {}) })
  selectedJobWorker = worker
  await worker.waitUntilReady()
  say("P3_SELECTED_JOB_QUEUE_READY " + selected.queueName)
  return worker
}
function flags() {
  return { cognitiveLoopEnabled: false, planningEnabled: true, planningExecutionEnabled: true, taskGraphPlanningEnabled: true,
    childExecutionEnabled: true, coordinationEnabled: true, consumeWaitOutcomes: true, canonicalAutomationEnabled: false }
}
async function runCorrectionWriterRestartWorker(resume) {
  const selected = record(ids.selectedJob)
  if (!selected || selected.correctionWriterMode !== true || typeof selected.correctionWriterTaskId !== "string") {
    throw new Error("p3_correction_writer_restart_scope_missing")
  }
  if (resume) {
    assertNoPrivateArtifactFixtureData(selected, JSON.stringify(selected))
    if (["body", "baseArtifactId", "baseHash", "predecessorRef", "correctionReadCallId"].some(key => Object.hasOwn(selected, key))) {
      throw new Error("p3_correction_writer_resume_fixture_input_contains_private_artifact_data")
    }
  }
  const ownerId = `p3-correction-writer-worker-${resume ? "two" : "one"}-${process.pid}`
  const manager = new AgentTreeManager(new PgSubagentTaskStore(pool, 2_500), { heartbeatMs: 200 })
  const runtime = await startRuntime(ownerId, resume, manager)
  await startSelectedJobQueueWorker(runtime)
  say("P3_CORRECTION_WRITER_RESTART_READY " + (resume ? "worker_two" : "worker_one"))
  await waitForStop()
}
function assertRestoredGraph(request) {
  const graph = graphFromRequest(request), nodes = Array.isArray(graph?.nodes) ? graph.nodes.map(record) : [], expected = ids.expectedSnapshot?.nodes
  if (graph?.kind !== "task_graph_current" || !Number.isSafeInteger(graph.revision) || graph.revision <= ids.expectedRevision
    || !Array.isArray(expected) || nodes.length !== expected.length) throw new Error("p3_task_graph_revision_or_snapshot_not_restored")
  const byKey = new Map(nodes.map(node => [node?.key, node]))
  for (const node of expected) {
    const current = byKey.get(node.key)
    if (!current || current.taskId !== node.taskId || current.goal !== node.goal || current.status !== "completed" || current.readiness !== "terminal") {
      throw new Error("p3_task_graph_node_not_restored:" + node.key)
    }
  }
  waitOutcomeFromRequest(request, outcome => outcome.status === "ready" && outcome.tasks.length === expected.length
    && outcome.tasks.every(task => record(task)?.status === "completed"))
  assertPassedVerificationReport(byKey.get("source")?.verificationReport, "candidate-count")
  assertPassedVerificationReport(byKey.get("summary")?.verificationReport, "finding-count")
  const wait = waitOutcomeFromRequest(request, outcome => outcome.status === "ready" && outcome.tasks.length === expected.length)
  for (const task of wait.tasks.map(record)) {
    const criterionId = task?.role === "scout" ? "candidate-count" : task?.role === "analyst" ? "finding-count" : ""
    assertPassedVerificationReport(task?.verificationReport, criterionId)
  }
  const sourceNode = byKey.get("source")
  if (!sourceNode || !isExpectedSourceProjection(sourceNode.resultProjection, ids.jobId)) {
    throw new Error("p3_restored_graph_source_projection_missing:" + JSON.stringify(sourceProjectionDiagnostic(sourceNode?.resultProjection)))
  }
  say("P3_RESTORED_GRAPH_OK " + JSON.stringify({ revision: graph.revision, nodeCount: nodes.length }))
  say("P3_PARENT_RESUME_CONTEXT_OK")
  return graph
}
function assertFollowUpGraph(request) {
  const graph = graphFromRequest(request), nodes = Array.isArray(graph?.nodes) ? graph.nodes.map(record) : [], expected = ids.expectedSnapshot?.nodes
  if (graph?.kind !== "task_graph_current" || !Number.isSafeInteger(graph.revision) || !Array.isArray(expected) || nodes.length !== expected.length + 1) {
    throw new Error("p3_follow_up_graph_not_restored")
  }
  const byKey = new Map(nodes.map(node => [node?.key, node]))
  for (const node of expected) {
    const current = byKey.get(node.key)
    if (!current || current.taskId !== node.taskId || current.goal !== node.goal || current.status !== "completed" || current.readiness !== "terminal") {
      throw new Error("p3_original_graph_node_changed:" + node.key)
    }
  }
  const followUp = byKey.get(followUpKey)
  if (!followUp || followUp.goal !== followUpGoal || followUp.dependsOn?.length !== 1 || followUp.dependsOn[0] !== "summary"
    || followUp.status !== "completed" || followUp.readiness !== "terminal") throw new Error("p3_follow_up_graph_node_not_completed")
  const wait = waitOutcomeFromRequest(request, outcome => outcome.status === "ready" && outcome.tasks.length === 1
    && record(outcome.tasks[0])?.taskId === followUp.taskId && record(outcome.tasks[0])?.status === "completed")
  const waitedFollowUp = record(wait.tasks[0])
  if (JSON.stringify(wait).includes(followUpGoal) || record(waitedFollowUp?.result)?.truncated !== true) {
    throw new Error("p3_follow_up_wait_redaction_invalid")
  }
  assertPassedVerificationReport(waitedFollowUp?.verificationReport, "finding-count")
  return { revision: graph.revision, taskId: followUp.taskId }
}
async function waitForParentSuspended(ownerId, timeoutMs = 20_000) {
  const waitIdempotencyKey = waitArgs("p3-process-restart-wait", []).idempotencyKey
  const deadline = Date.now() + timeoutMs; while (Date.now() < deadline) {
    const result = await pool.query(`SELECT turn."status" AS "turnStatus", wait."status" AS "waitStatus", wait."suspendedAt", item."revision", item."content"
      FROM "agent_turns" AS turn JOIN "agent_wait_conditions" AS wait ON wait."turnId" = turn."id"
      JOIN "agent_items" AS item ON item."turnId" = turn."id" AND item."type" = 'task_graph'
      WHERE turn."id" = $1 AND wait."parentTaskId" = turn."rootTaskId" AND wait."idempotencyKey" = $2
      ORDER BY wait."createdAt" DESC LIMIT 1`, [ids.turnId, waitIdempotencyKey])
    const row = result.rows[0], content = record(row?.content)
    if (row?.turnStatus === "waiting_for_dependency" && row?.waitStatus === "waiting" && row.suspendedAt && Number(row.revision) > 0 && Array.isArray(content?.nodes) && content.nodes.length === 2) { say("P3_PARENT_SUSPENDED " + JSON.stringify({ ownerId, revision: Number(row.revision), snapshot: content })); return }
    await sleep(20)
  }
  say("P3_PARENT_SUSPENSION_DIAGNOSTICS " + JSON.stringify(parentSuspensionProjection(await parentSuspensionDiagnostics())))
  throw new Error("p3_parent_wait_not_suspended")
}
async function waitForDiscoveryParentSuspended(ownerId, timeoutMs = 20_000) {
  const waitIdempotencyKey = waitArgs("p3-process-restart-discovery-wait", []).idempotencyKey
  const deadline = Date.now() + timeoutMs; while (Date.now() < deadline) {
    const result = await pool.query(`SELECT turn."status" AS "turnStatus", wait."status" AS "waitStatus", wait."suspendedAt", item."revision", item."content"
      FROM "agent_turns" AS turn JOIN "agent_wait_conditions" AS wait ON wait."turnId" = turn."id"
      JOIN "agent_items" AS item ON item."turnId" = turn."id" AND item."type" = 'task_graph'
      WHERE turn."id" = $1 AND wait."parentTaskId" = turn."rootTaskId" AND wait."idempotencyKey" = $2
      ORDER BY wait."createdAt" DESC LIMIT 1`, [ids.turnId, waitIdempotencyKey])
    const row = result.rows[0], content = record(row?.content)
    if (row?.turnStatus === "waiting_for_dependency" && row?.waitStatus === "waiting" && row.suspendedAt
      && Number(row.revision) > 0 && Array.isArray(content?.nodes) && content.nodes.length === 1
      && record(content.nodes[0])?.key === "scout") {
      say("P3_DISCOVERY_PARENT_SUSPENDED " + JSON.stringify({ ownerId, revision: Number(row.revision), snapshot: content })); return
    }
    await sleep(20)
  }
  say("P3_PARENT_SUSPENSION_DIAGNOSTICS " + JSON.stringify(parentSuspensionProjection(
    await parentSuspensionDiagnostics(waitIdempotencyKey, 1),
  )))
  throw new Error("p3_discovery_parent_wait_not_suspended")
}
async function parentSuspensionDiagnostics(expectedWaitIdempotencyKey = null, expectedGraphNodeCount = 2) {
  try {
    const [turnResult, stepResult, toolResult, waitResult, graphResult, childResult, taskRowResult] = await Promise.all([
      pool.query(`SELECT turn."status" AS "turnStatus", turn."rootTaskId" IS NOT NULL AS "hasRootTask",
          root."status" AS "rootTaskStatus", turn."startedAt" IS NOT NULL AS "hasStartedAt", turn."error" AS "turnError"
        FROM "agent_turns" AS turn LEFT JOIN "sub_agent_tasks" AS root
          ON root."id" = turn."rootTaskId" AND root."sessionId" = turn."sessionId" AND root."turnId" = turn."id"
        WHERE turn."id" = $1`, [ids.turnId]),
      pool.query(`SELECT step."ordinal", step."status", step."errorCode" FROM "agent_steps" AS step
        JOIN "agent_turns" AS turn ON turn."id" = step."turnId"
        WHERE turn."id" = $1 AND (step."taskId" IS NULL OR step."taskId" = turn."rootTaskId")
        ORDER BY step."ordinal"`, [ids.turnId]),
      pool.query(`WITH target_turn AS (
          SELECT "id", "sessionId", "rootTaskId" FROM "agent_turns" WHERE "id" = $1
        ), parent_items AS (
          SELECT item."type", item."status" AS "lifecycleStatus", item."content"->>'toolName' AS "toolName",
            item."content"->>'toolCallId' AS "toolCallId",
            item."content"->>'errorCode' AS "errorCode",
            item."content"->>'status' AS "toolOutcomeStatus",
            item."content"->'input'->'taskIds' AS "inputTaskIds",
            item."content"->'input'->>'idempotencyKey' AS "waitIdempotencyKey",
            item."createdAt" AS "createdAt",
            item."content"->'output'->>'status' AS "outputStatus",
            item."content"->'output'->>'status' AS "planReceiptStatus"
          FROM "agent_items" AS item JOIN target_turn AS turn ON turn."id" = item."turnId"
          WHERE item."sessionId" = turn."sessionId" AND (item."taskId" IS NULL OR item."taskId" = turn."rootTaskId")
            AND item."type" IN ('tool_call', 'tool_result')
        ), latest_wait_call AS (
          SELECT * FROM parent_items WHERE "type" = 'tool_call' AND "toolName" = 'agent.wait'
            AND ($2::text IS NULL OR "waitIdempotencyKey" = $2)
          ORDER BY "createdAt" DESC LIMIT 1
        )
        SELECT EXISTS (SELECT 1 FROM parent_items WHERE "type" = 'tool_call' AND "toolName" = 'agent.plan') AS "hasPlanToolCall",
          EXISTS (SELECT 1 FROM parent_items AS call JOIN parent_items AS result ON result."toolCallId" = call."toolCallId"
            WHERE call."type" = 'tool_call' AND call."toolName" = 'agent.plan' AND result."type" = 'tool_result') AS "hasPlanToolResult",
          EXISTS (SELECT 1 FROM parent_items AS call JOIN parent_items AS result ON result."toolCallId" = call."toolCallId"
            WHERE call."type" = 'tool_call' AND call."toolName" = 'agent.plan' AND result."type" = 'tool_result'
              AND (call."toolOutcomeStatus" = 'failed' OR call."errorCode" IS NOT NULL OR result."errorCode" IS NOT NULL)) AS "hasFailedPlanToolResult",
          ARRAY(SELECT result."planReceiptStatus" FROM parent_items AS call JOIN parent_items AS result ON result."toolCallId" = call."toolCallId"
            WHERE call."type" = 'tool_call' AND call."toolName" = 'agent.plan' AND result."type" = 'tool_result'
              AND result."planReceiptStatus" IN ('accepted', 'duplicate', 'rejected')
            ORDER BY result."planReceiptStatus") AS "planReceiptStatuses",
          (SELECT COALESCE(call."errorCode", result."errorCode") FROM parent_items AS call
            JOIN parent_items AS result ON result."toolCallId" = call."toolCallId"
            WHERE call."type" = 'tool_call' AND call."toolName" = 'agent.plan' AND result."type" = 'tool_result'
              AND (call."toolOutcomeStatus" = 'failed' OR call."errorCode" IS NOT NULL OR result."errorCode" IS NOT NULL)
            ORDER BY result."createdAt" DESC LIMIT 1) AS "planErrorCode",
          EXISTS (SELECT 1 FROM latest_wait_call) AS "hasWaitToolCall",
          EXISTS (SELECT 1 FROM latest_wait_call AS call JOIN parent_items AS result ON result."toolCallId" = call."toolCallId"
            WHERE result."type" = 'tool_result') AS "hasWaitToolResult",
          (SELECT call."toolOutcomeStatus" FROM latest_wait_call AS call) AS "waitToolCallStatus",
          (SELECT call."lifecycleStatus" FROM latest_wait_call AS call) AS "waitToolCallLifecycleStatus",
          (SELECT call."waitIdempotencyKey" FROM latest_wait_call AS call) AS "waitCallIdempotencyKey",
          (SELECT call."inputTaskIds" FROM latest_wait_call AS call) AS "waitCallTaskIds",
          (SELECT result."lifecycleStatus" FROM latest_wait_call AS call JOIN parent_items AS result ON result."toolCallId" = call."toolCallId"
            WHERE result."type" = 'tool_result' ORDER BY result."createdAt" DESC LIMIT 1) AS "waitToolResultLifecycleStatus",
          (SELECT result."outputStatus" FROM latest_wait_call AS call JOIN parent_items AS result ON result."toolCallId" = call."toolCallId"
            WHERE result."type" = 'tool_result' ORDER BY result."createdAt" DESC LIMIT 1) AS "waitToolOutputStatus",
          (SELECT result."errorCode" FROM latest_wait_call AS call JOIN parent_items AS result ON result."toolCallId" = call."toolCallId"
            WHERE result."type" = 'tool_result' ORDER BY result."createdAt" DESC LIMIT 1) AS "waitToolErrorCode",
          (SELECT call."errorCode" FROM latest_wait_call AS call) AS "waitToolCallErrorCode"`, [ids.turnId, expectedWaitIdempotencyKey]),
      pool.query(`SELECT wait."idempotencyKey" AS "waitIdempotencyKey", wait."status" AS "waitStatus", wait."targetTaskIds", wait."parentTaskId" = turn."rootTaskId" AS "parentMatchesRoot",
          wait."suspendedAt" IS NOT NULL AS "hasSuspendedAt"
        FROM "agent_wait_conditions" AS wait JOIN "agent_turns" AS turn ON turn."id" = wait."turnId"
        WHERE turn."id" = $1`, [ids.turnId]),
      pool.query(`SELECT item."revision", item."content"->'nodes' AS "nodes", jsonb_typeof(item."content"->'nodes') = 'array' AS "hasNodeArray",
          CASE WHEN jsonb_typeof(item."content"->'nodes') = 'array' THEN jsonb_array_length(item."content"->'nodes') ELSE NULL END AS "nodeCount"
        FROM "agent_items" AS item JOIN "agent_turns" AS turn ON turn."id" = item."turnId"
        WHERE turn."id" = $1 AND item."sessionId" = turn."sessionId" AND item."taskId" = turn."rootTaskId"
          AND item."type" = 'task_graph' ORDER BY item."revision" DESC, item."updatedAt" DESC LIMIT 1`, [ids.turnId]),
      pool.query(`SELECT child."status", COUNT(*)::int AS "count"
        FROM "sub_agent_tasks" AS child JOIN "agent_turns" AS turn
          ON turn."id" = child."turnId" AND turn."sessionId" = child."sessionId" AND turn."rootTaskId" = child."parentTaskId"
        WHERE turn."id" = $1 GROUP BY child."status"`, [ids.turnId]),
      pool.query(`SELECT child."id" FROM "sub_agent_tasks" AS child JOIN "agent_turns" AS turn
        ON turn."id" = child."turnId" AND turn."sessionId" = child."sessionId" AND turn."rootTaskId" = child."parentTaskId"
        WHERE turn."id" = $1`, [ids.turnId]),
    ])
    const turn = turnResult.rows[0]
    const graph = graphResult.rows[0]
    const tool = toolResult.rows[0] ?? {}
    const graphNodes = Array.isArray(graph?.nodes) ? graph.nodes.map(record) : []
    const graphTaskIds = graphNodes.map(node => node?.taskId).filter(taskId => typeof taskId === "string")
    const taskIds = taskRowResult.rows.map(row => row.id).filter(taskId => typeof taskId === "string")
    const requestedTaskIds = stringArray(tool.waitCallTaskIds)
    const matchingWait = waitResult.rows.find(row => row.parentMatchesRoot
      && typeof tool.waitCallIdempotencyKey === "string" && row.waitIdempotencyKey === tool.waitCallIdempotencyKey)
    const persistedWaitTaskIds = stringArray(matchingWait?.targetTaskIds)
    const latestStep = stepResult.rows[stepResult.rows.length - 1]
    const taskIdSet = new Set(taskIds)
    const graphTaskIdSet = new Set(graphTaskIds)
    const missingGraphTaskKeys = graphNodes.flatMap(node => {
      const key = typeof node?.key === "string" ? node.key : null
      return key && TASK_GRAPH_KEY_ALLOWLIST.has(key)
        && (typeof node.taskId !== "string" || !taskIdSet.has(node.taskId)) ? [key] : []
    })
    const missingRequestedGraphTaskKeys = requestedTaskIds ? graphNodes.flatMap(node => {
      const key = typeof node?.key === "string" ? node.key : null
      return key && TASK_GRAPH_KEY_ALLOWLIST.has(key)
        && (typeof node.taskId !== "string" || !requestedTaskIds.includes(node.taskId)) ? [key] : []
    }) : []
    const snapshot = {
      turnStatus: turn?.turnStatus ?? null,
      hasTurn: Boolean(turn),
      hasRootTask: Boolean(turn?.hasRootTask),
      rootTaskStatus: fixedEnum(turn?.rootTaskStatus, ROOT_TASK_STATUS_ALLOWLIST),
      hasStartedAt: Boolean(turn?.hasStartedAt),
      hasError: typeof turn?.turnError === "string" && turn.turnError.length > 0,
      turnErrorCategory: turnErrorCategory(turn?.turnError),
      modelStepCount: stepResult.rows.length,
      latestModelStep: stepResult.rows.length ? {
        ordinal: Number(latestStep.ordinal),
        status: latestStep.status,
        hasErrorCode: typeof latestStep.errorCode === "string" && latestStep.errorCode.length > 0,
        errorClass: modelStepErrorClass(latestStep.errorCode),
      } : null,
      hasPlanToolCall: Boolean(tool.hasPlanToolCall),
      hasPlanToolResult: Boolean(tool.hasPlanToolResult),
      hasFailedPlanToolResult: Boolean(tool.hasFailedPlanToolResult),
      planFailureCategory: modelStepErrorClass(tool.planErrorCode),
      planReceiptStatuses: Array.isArray(tool.planReceiptStatuses) ? tool.planReceiptStatuses : [],
      hasWaitToolCall: Boolean(tool.hasWaitToolCall),
      waitToolCallStatus: fixedEnum(tool.waitToolCallStatus, TOOL_CALL_STATUS_ALLOWLIST),
      waitToolCallLifecycleStatus: fixedEnum(tool.waitToolCallLifecycleStatus, ITEM_LIFECYCLE_STATUS_ALLOWLIST),
      waitToolResultLifecycleStatus: fixedEnum(tool.waitToolResultLifecycleStatus, ITEM_LIFECYCLE_STATUS_ALLOWLIST),
      waitCallIdempotencyKeyPresent: typeof tool.waitCallIdempotencyKey === "string",
      waitToolOutputStatus: fixedEnum(tool.waitToolOutputStatus, WAIT_OUTPUT_STATUS_ALLOWLIST),
      waitFailureCategory: waitFailureCategory(tool),
      initialWaitLineage,
      waits: waitResult.rows.map(row => ({
        status: row.waitStatus,
        parentMatchesRoot: Boolean(row.parentMatchesRoot),
        hasSuspendedAt: Boolean(row.hasSuspendedAt),
        matchesLatestWaitToolCall: typeof tool.waitCallIdempotencyKey === "string"
          && row.waitIdempotencyKey === tool.waitCallIdempotencyKey,
      })),
      graph: graph ? { present: true, revision: Number(graph.revision), hasNodeArray: Boolean(graph.hasNodeArray), nodeCount: graph.nodeCount === null ? null : Number(graph.nodeCount) }
        : { present: false, revision: null, hasNodeArray: false, nodeCount: null },
      graphTaskIdCount: graphNodes.filter(node => typeof node?.taskId === "string").length,
      taskRowCount: taskIds.length,
      requestedTaskCount: requestedTaskIds?.length ?? null,
      requestedGraphMatchCount: requestedTaskIds?.filter(taskId => graphTaskIdSet.has(taskId)).length ?? null,
      requestedTaskRowMatchCount: requestedTaskIds?.filter(taskId => taskIdSet.has(taskId)).length ?? null,
      persistedWaitTaskCount: persistedWaitTaskIds?.length ?? null,
      persistedWaitGraphMatchCount: persistedWaitTaskIds?.filter(taskId => graphTaskIdSet.has(taskId)).length ?? null,
      persistedWaitTaskRowMatchCount: persistedWaitTaskIds?.filter(taskId => taskIdSet.has(taskId)).length ?? null,
      graphTaskRowMatchCount: graphTaskIds.filter(taskId => taskIdSet.has(taskId)).length,
      missingRequestedGraphTaskKeys: [...new Set(missingRequestedGraphTaskKeys)].sort(),
      missingGraphTaskKeys: [...new Set(missingGraphTaskKeys)].sort(),
      childStatusCounts: taskStatusCounts(childResult.rows),
    }
    snapshot.likelyCause = !snapshot.hasTurn ? "turn_missing"
      : snapshot.modelStepCount === 0 ? "model_never_ran"
      : !snapshot.hasPlanToolCall ? "plan_not_called"
      : snapshot.hasFailedPlanToolResult || !snapshot.hasPlanToolResult
        || !snapshot.planReceiptStatuses.some(status => status === "accepted" || status === "duplicate")
        || !snapshot.graph.present ? "plan_failed_or_incomplete"
       : !snapshot.graph.hasNodeArray || snapshot.graph.nodeCount !== expectedGraphNodeCount ? "graph_shape_mismatch"
        : !snapshot.hasWaitToolCall ? "wait_call_missing"
        : !snapshot.hasWaitToolResult && snapshot.waitFailureCategory !== "none" && snapshot.waitFailureCategory !== "tool_result_missing"
          ? "wait_tool_failed_before_wait_persistence"
        : !snapshot.hasWaitToolResult ? "wait_result_missing_or_unknown"
       : snapshot.requestedTaskCount === null ? "wait_target_ids_unreadable"
      : snapshot.requestedGraphMatchCount !== snapshot.requestedTaskCount ? "requested_ids_not_in_graph"
      : snapshot.requestedTaskRowMatchCount !== snapshot.requestedTaskCount ? "requested_graph_tasks_missing_child_rows"
       : !snapshot.waits.some(wait => wait.parentMatchesRoot && wait.matchesLatestWaitToolCall)
         && snapshot.waitFailureCategory !== "none" ? "wait_tool_failed_before_wait_persistence"
       : !snapshot.waits.some(wait => wait.parentMatchesRoot && wait.matchesLatestWaitToolCall) ? "wait_row_missing_or_parent_mismatch"
      : snapshot.turnStatus === "failed" ? "turn_failed"
       : !snapshot.waits.some(wait => wait.parentMatchesRoot && wait.matchesLatestWaitToolCall
         && wait.status === "waiting" && wait.hasSuspendedAt) ? "wait_row_not_suspended"
      : "suspension_predicate_not_met"
    return snapshot
  } catch {
    return { diagnosticsAvailable: false }
  }
}
async function projectPersistedPlanLedger() {
  const { rows: [item] } = await pool.query(`SELECT item."taskId", item."revision", item."content" FROM "agent_items" AS item WHERE item."sessionId" = $1 AND item."turnId" = $2 AND item."type" = 'task_graph'`, [ids.sessionId, ids.turnId])
  if (!item) throw new Error("p3_persisted_plan_ledger_graph_missing")
  const { rows: tasks } = await pool.query(`SELECT "id", "sessionId", "status", "role", "goal", "result", "updatedAt" FROM "sub_agent_tasks" WHERE "sessionId" = $1 AND "turnId" = $2 AND ("id" = $3 OR "parentTaskId" = $3)`, [ids.sessionId, ids.turnId, item.taskId])
  const ledger = projectPlanLedger({ sessionId: ids.sessionId, revision: Number(item.revision), rootTaskId: item.taskId, graph: item.content, tasks })
  if (!ledger || !parsePlanLedger(JSON.stringify(ledger))) throw new Error("p3_persisted_plan_ledger_projection_invalid")
  return ledger
}
function toolCall(callId, name, args) { return { type: "tool_call_completed", callId, name, arguments: args } }
const fixtureVerifications = {
  scout: { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout", criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }] },
  analyst: { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst", criteria: [{ id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } }] },
}
function node(key, templateId, goal, successCriteria, dependsOn) {
  const verification = fixtureVerifications[templateId]
  if (!verification) throw new Error("p3_fixture_verification_template_unsupported")
  return { key, templateId, goal, successCriteria, dependsOn, verification }
}
function waitArgs(key, taskIds) { return { idempotencyKey: key + ":" + ids.turnId, taskIds, mode: "all", timeoutMs: 30_000 } }
async function startRuntime(workerOwnerId, resume, manager) {
  return createCanonicalTurnRuntime(pool, {
    workerId: workerOwnerId, productionFlags: flags(), taskGraphCommandPort: createPgTaskGraphCommandPort(pool),
    taskGraphTemplates: TASK_GRAPH_TEMPLATES, authorizeUsage: async () => noReservationUsageAuthorization(),
    ...(manager ? { manager } : {}),
    modelRuntimeFactory() {
      let modelRounds = 0
      return { adapter: {
        id: resume ? "p3-process-restart-resume-model" : "p3-process-restart-plan-model", profile: modelProfile(),
        async *stream(request) {
          modelRounds++
          if (!resume && modelRounds === 1) {
            yield toolCall(planCallId, "agent.plan", { expectedRevision: 0, nodes: [
              node("source", "scout", sourceGoal, ["Persist source evidence"], []),
              node("summary", "analyst", dependentGoal, ["Use restored dependency evidence"], ["source"]),
            ] })
            yield { type: "completed", finishReason: "tool_calls" }; return
          }
          if (!resume && modelRounds === 2) {
            const taskIds = plannedTaskIds(request)
            initialWaitLineage = await initialWaitLineageFor(request, taskIds)
            if (!initialWaitLineage.planToolPairMatches || !initialWaitLineage.planExpectedRevisionMatches
              || !initialWaitLineage.proposalMatchesGraph || !initialWaitLineage.proposalRevisionMatchesGraph) {
              throw new Error("p3_initial_wait_plan_graph_mismatch")
            }
            yield toolCall(waitCallId, "agent.wait", waitArgs("p3-process-restart-wait", taskIds))
            yield { type: "completed", finishReason: "tool_calls" }; return
          }
          if (resume) {
            try {
              const graph = graphFromRequest(request), nodes = Array.isArray(graph?.nodes) ? graph.nodes.map(record) : []
              const followUp = nodes.find(item => item?.key === followUpKey)
              if (!followUp) {
                const restored = assertRestoredGraph(request)
                if (!request.tools.some(tool => record(tool)?.name === "agent.plan")) throw new Error("p3_follow_up_plan_tool_missing")
                yield toolCall(followUpPlanCallId, "agent.plan", { expectedRevision: restored.revision,
                  nodes: [node(followUpKey, "analyst", followUpGoal, ["Verify the restored summary evidence"], ["summary"])] })
                yield { type: "completed", finishReason: "tool_calls" }; return
              }
              const waitReady = waitOutcomesFromRequest(request).some(outcome => outcome.status === "ready"
                && outcome.tasks.some(task => record(task)?.taskId === followUp.taskId && record(task)?.status === "completed"))
              if (!waitReady) {
                const taskIds = plannedTaskIds(request, followUpPlanCallId, 1)
                if (followUp.taskId !== taskIds[0]) throw new Error("p3_follow_up_plan_task_mismatch")
                if (!request.tools.some(tool => record(tool)?.name === "agent.wait")) throw new Error("p3_follow_up_wait_tool_missing")
                yield toolCall(followUpWaitCallId, "agent.wait", waitArgs("p3-process-restart-follow-up-wait", taskIds))
                yield { type: "completed", finishReason: "tool_calls" }; return
              }
              if (followUp.status !== "completed") throw new Error("p3_follow_up_waited_task_not_completed")
              const state = assertFollowUpGraph(request)
              const ledger = await projectPersistedPlanLedger()
              say("P3_PLAN_LEDGER_PROJECTION " + JSON.stringify(ledger))
              say("P3_FOLLOW_UP_GRAPH_READY " + JSON.stringify(state)); await waitForCommand("finalize-parent")
              say("P3_FOLLOW_UP_GRAPH_OK " + JSON.stringify(state))
              yield { type: "text_delta", text: finalMarker }; yield { type: "completed", finishReason: "stop" }; return
            } catch (error) {
              say("P3_PARENT_MODEL_FAILURE_CLASS " + safeFailureCategory(error))
              say("P3_PARENT_MODEL_FAILURE_GUARD " + restoredGraphGuardMarker(error))
              throw error
            }
          }
          throw new Error("p3_unexpected_parent_model_round")
        },
      }, registry: {}, candidates: [] }
    },
  })
}
function objectiveTurnDeliveryProjection(input, turnJobId) {
  const activeCount = Number.isSafeInteger(input.activeCount) ? Math.min(input.activeCount, 2) : 0
  const activeRows = Array.isArray(input.activeRows) ? input.activeRows : []
  const dispatchRows = Array.isArray(input.dispatchRows) ? input.dispatchRows : []
  const turnRows = Array.isArray(input.turnRows) ? input.turnRows : []
  const active = activeCount === 1 && activeRows.length === 1 ? record(activeRows[0]) : null
  const dispatch = dispatchRows.length === 1 ? record(dispatchRows[0]) : null
  const turn = turnRows.length === 1 ? record(turnRows[0]) : null
  const activeData = record(active?.data)
  const dispatchPayload = record(dispatch?.payload)
  const dispatchIdentityMatches = !!dispatch && dispatch.topic === input.expected.topic
    && dispatch.aggregateId === input.expected.sessionId && dispatch.idempotencyKey === input.expected.idempotencyKey
    && exactObjectiveTurnDeliveryPayload(dispatchPayload) && dispatchPayload.turnId === input.expected.turnId
    && dispatchPayload.sessionId === input.expected.sessionId
  const attemptCount = dispatch?.attemptCount
  const publishedGeneration = Number.isSafeInteger(attemptCount) && attemptCount >= 1 && attemptCount <= 100_001
    && dispatch?.publishedAt != null ? attemptCount - 1 : null
  const generation = active && Number.isSafeInteger(active.generation) && active.generation >= 0
    && active.generation <= 100_000 ? active.generation : null
  const outboxPublished = publishedGeneration !== null
    && Number.isFinite(Date.parse(String(dispatch?.publishedAt)))
  const activeJobIdMatchesPublishedGeneration = !!active && active.canonicalJobId === true
    && generation !== null && publishedGeneration !== null && generation === publishedGeneration
    && active.jobId === turnJobId(input.expected.turnId, publishedGeneration)
  const activePayloadMatchesOutbox = exactObjectiveTurnDeliveryPayload(activeData)
    && exactObjectiveTurnDeliveryPayload(dispatchPayload)
    && activeData.turnId === dispatchPayload.turnId && activeData.sessionId === dispatchPayload.sessionId
    && activeData.ownerId === dispatchPayload.ownerId
  const leaseExpiresAt = Date.parse(String(turn?.leaseExpiresAt ?? ""))
  const leaseScopeMatches = !!turn && turn.id === input.expected.turnId
    && turn.sessionId === input.expected.sessionId && turn.userId === input.expected.userId
    && turn.rootTaskId === input.expected.rootTaskId && turn.status === "in_progress"
  const leaseOwnerMatchesDispatch = typeof turn?.leaseOwnerId === "string" && turn.leaseOwnerId.length > 0
    && activeData?.ownerId === dispatchPayload?.ownerId && turn.leaseOwnerId === dispatchPayload?.ownerId
  const leaseVersionAdvanced = Number.isSafeInteger(turn?.leaseVersion)
    && Number.isSafeInteger(input.expected.priorLeaseVersion)
    && turn.leaseVersion > input.expected.priorLeaseVersion
  const leaseExpiryValid = Number.isFinite(leaseExpiresAt) && leaseExpiresAt > Date.now()
  const accepted = activeCount === 1 && dispatchRows.length === 1 && turnRows.length === 1
    && dispatchIdentityMatches && outboxPublished && activeJobIdMatchesPublishedGeneration
    && activePayloadMatchesOutbox && leaseScopeMatches && leaseOwnerMatchesDispatch
    && leaseVersionAdvanced && leaseExpiryValid
  return {
    activeCount, generation, outboxCount: Math.min(dispatchRows.length, 2), dispatchIdentityMatches,
    outboxPublished, activeJobIdMatchesPublishedGeneration, activePayloadMatchesOutbox,
    leaseScopeMatches, leaseOwnerMatchesDispatch, leaseVersionAdvanced, leaseExpiryValid, accepted,
  }
}
function objectiveTurnJobGeneration(jobId, turnId, turnJobId) {
  if (typeof jobId !== "string") return null
  const match = /-(0|[1-9][0-9]*)$/.exec(jobId)
  if (!match) return null
  const generation = Number(match[1])
  return Number.isSafeInteger(generation) && generation >= 0 && generation <= 100_000
    && jobId === turnJobId(turnId, generation) ? generation : null
}
function exactObjectiveTurnDeliveryPayload(value) {
  const row = record(value)
  return !!row && Object.keys(row).sort().join(",") === "ownerId,sessionId,turnId"
    && [row.turnId, row.sessionId, row.ownerId].every(item => typeof item === "string" && item.trim().length > 0)
}
function objectiveTurnDeliveryActiveCandidates(capture, expected, publishedGeneration, turnJobId) {
  const invalid = { activeCount: 2, activeRows: [] }
  if (!capture || capture.overflow === true || capture.ambiguous === true
    || !Number.isSafeInteger(capture.count) || capture.count < 0 || capture.count > 4
    || !Array.isArray(capture.rows) || capture.rows.length !== capture.count
    || !Number.isSafeInteger(publishedGeneration) || publishedGeneration < 0 || publishedGeneration > 100_000) {
    return invalid
  }
  const activeRows = []
  for (const value of capture.rows) {
    const row = record(value)
    if (!row) return invalid
    if (row.completion === "lease_not_available_skip") {
      const data = record(row.data), generation = row.generation
      if (row.canonicalJobId !== true || !Number.isSafeInteger(generation) || generation < 0
        || generation >= publishedGeneration || row.jobId !== turnJobId(expected.turnId, generation)
        || !exactObjectiveTurnDeliveryPayload(data) || data.turnId !== expected.turnId
        || data.sessionId !== expected.sessionId) return invalid
      continue
    }
    if (row.completion !== null) return invalid
    activeRows.push(row)
  }
  return { activeCount: Math.min(activeRows.length, 2), activeRows }
}
function observeObjectiveTurnQueueActive(capture, job, turnId, turnJobId) {
  if (!capture || !Array.isArray(capture.rows) || !Number.isSafeInteger(capture.count)) return
  const jobId = typeof job?.id === "string" ? job.id : null
  const data = record(job?.data)
  const generation = objectiveTurnJobGeneration(jobId, turnId, turnJobId)
  if (generation === null && data?.turnId !== turnId) return
  if (capture.count >= 4) {
    capture.count = 5
    capture.overflow = true
    return
  }
  if (capture.rows.some(row => row?.jobId === jobId)) capture.ambiguous = true
  if (jobId === null || !data) capture.ambiguous = true
  capture.rows.push({ jobId, generation, canonicalJobId: generation !== null, data, completion: null })
  capture.count += 1
}
function observeObjectiveTurnQueueCompletion(capture, job, result) {
  const jobId = typeof job?.id === "string" ? job.id : null
  if (!capture || jobId === null || !Array.isArray(capture.rows)) return
  const matches = capture.rows.filter(row => row?.jobId === jobId)
  if (matches.length === 0) return
  if (matches.length !== 1 || matches[0].completion !== null) {
    capture.ambiguous = true
    return
  }
  const outcome = record(result)
  matches[0].completion = outcome && Object.keys(outcome).sort().join(",") === "reasonCode,status"
    && outcome.status === "skipped" && outcome.reasonCode === "lease_not_available"
    ? "lease_not_available_skip" : "other"
}
function observeObjectiveTurnQueueFailure(capture, job) {
  const jobId = typeof job?.id === "string" ? job.id : null
  if (!capture || jobId === null || !Array.isArray(capture.rows)) return
  const matches = capture.rows.filter(row => row?.jobId === jobId)
  if (matches.length === 0) return
  if (matches.length !== 1 || matches[0].completion !== null) {
    capture.ambiguous = true
    return
  }
  matches[0].completion = "other"
}
function objectiveTurnDeliveryBinding(projection, dispatchRows, turnRows) {
  const rejected = { accepted: false, ownerId: null, leaseVersion: null }
  if (projection?.accepted !== true || !Array.isArray(dispatchRows) || dispatchRows.length !== 1
    || !Array.isArray(turnRows) || turnRows.length !== 1) return rejected
  const dispatch = record(dispatchRows[0]), payload = record(dispatch?.payload), turn = record(turnRows[0])
  if (!exactObjectiveTurnDeliveryPayload(payload) || !Number.isSafeInteger(turn?.leaseVersion)) return rejected
  return { accepted: true, ownerId: payload.ownerId, leaseVersion: turn.leaseVersion }
}
function objectiveTurnDeliveryEventMatches(evidence, input) {
  const binding = objectiveTurnDeliveryEventBinding(evidence, input)
  return binding.ownerMatches && binding.leaseVersionMatches
}
function objectiveTurnDeliveryProofMode(ids, rootModelStartCandidate) {
  return rootModelStartCandidate && ids?.requireObjectiveTurnDeliveryProof === true
    && validObjectiveTurnDeliveryProofFixture(ids)
}
function validObjectiveTurnDeliveryProofFixture(ids) {
  return ids?.objectiveStart === true && ids?.checkpointAfterWaitConsume === true
    && ids?.holdRootBeforeModelStart === true && Number.isSafeInteger(ids?.deliveryPriorLeaseVersion)
    && ids.deliveryPriorLeaseVersion >= 0 && ids?.boundedV1ObjectiveResume !== true
}
function objectiveModelStartOwnerMatches(input, workerLeaseOwnerIds, deliveryEvidence, requireDeliveryEvidence) {
  const owner = record(input?.owner)
  return requireDeliveryEvidence
    ? deliveryEvidence !== undefined && objectiveTurnDeliveryEventMatches(deliveryEvidence, input)
    : Array.isArray(workerLeaseOwnerIds) && workerLeaseOwnerIds.includes(owner?.ownerId)
}
function objectiveTurnDeliveryEventBinding(evidence, input) {
  const owner = record(input?.owner)
  const accepted = evidence?.accepted === true && typeof evidence.ownerId === "string"
    && Number.isSafeInteger(evidence.leaseVersion)
  return {
    ownerMatches: accepted && owner?.ownerId === evidence.ownerId,
    leaseVersionMatches: accepted && owner?.leaseVersion === evidence.leaseVersion,
  }
}
function objectiveTurnDeliveryDiagnostic(proof) {
  return {
    activeCount: proof.activeCount, generation: proof.generation, outboxCount: proof.outboxCount,
    dispatchIdentityMatches: proof.dispatchIdentityMatches, outboxPublished: proof.outboxPublished,
    activeJobIdMatchesPublishedGeneration: proof.activeJobIdMatchesPublishedGeneration,
    activePayloadMatchesOutbox: proof.activePayloadMatchesOutbox, leaseScopeMatches: proof.leaseScopeMatches,
    leaseOwnerMatchesDispatch: proof.leaseOwnerMatchesDispatch, leaseVersionAdvanced: proof.leaseVersionAdvanced,
    leaseExpiryValid: proof.leaseExpiryValid, accepted: proof.accepted,
  }
}
function assertObjectiveTurnDeliveryProjectionControls(turnJobId) {
  const expected = { turnId: "fixture-turn", sessionId: "fixture-session", userId: "fixture-user",
    rootTaskId: "fixture-root", priorLeaseVersion: 4, topic: "agent.turn.dispatch",
    idempotencyKey: "turn-dispatch:fixture-turn" }
  const payload = { turnId: expected.turnId, sessionId: expected.sessionId, ownerId: "fixture-owner" }
  const dispatch = { topic: expected.topic, aggregateId: expected.sessionId, idempotencyKey: expected.idempotencyKey,
    payload, attemptCount: 3, publishedAt: new Date(Date.now() - 1_000) }
  const turn = { id: expected.turnId, sessionId: expected.sessionId, userId: expected.userId,
    rootTaskId: expected.rootTaskId, status: "in_progress", leaseOwnerId: payload.ownerId,
    leaseVersion: 5, leaseExpiresAt: new Date(Date.now() + 60_000) }
  const active = { jobId: turnJobId(expected.turnId, 2), generation: 2, canonicalJobId: true, data: payload, completion: null }
  const project = (activeRows = [active], dispatchRows = [dispatch], turnRows = [turn]) =>
    objectiveTurnDeliveryProjection({ activeCount: activeRows.length, activeRows, dispatchRows, turnRows, expected }, turnJobId)
  if (!project().accepted
    || project([{ ...active, data: { ...payload, ownerId: "foreign-owner" } }]).accepted
    || project([{ ...active, jobId: turnJobId(expected.turnId, 1), generation: 1 }]).accepted
    || project([active, active]).accepted || project([active], [dispatch, dispatch]).accepted) {
    throw new Error("p3_objective_turn_delivery_projection_controls_failed")
  }
  const readCapture = capture => {
    const candidates = objectiveTurnDeliveryActiveCandidates(capture, expected, 2, turnJobId)
    const projection = objectiveTurnDeliveryProjection({ ...candidates, dispatchRows: [dispatch], turnRows: [turn], expected }, turnJobId)
    return { projection, binding: objectiveTurnDeliveryBinding(projection, [dispatch], [turn]) }
  }
  const priorJob = { id: turnJobId(expected.turnId, 1), data: { ...payload, ownerId: "prior-worker" } }
  const currentJob = { id: active.jobId, data: payload }
  const observed = { count: 0, rows: [], overflow: false, ambiguous: false }
  observeObjectiveTurnQueueActive(observed, priorJob, expected.turnId, turnJobId)
  observeObjectiveTurnQueueCompletion(observed, priorJob, { status: "skipped", reasonCode: "lease_not_available" })
  observeObjectiveTurnQueueActive(observed, currentJob, expected.turnId, turnJobId)
  const recovered = readCapture(observed)
  const event = { owner: { ownerId: payload.ownerId, leaseVersion: turn.leaseVersion } }
  const strictProcessOwners = ["worker-pid-owner", "wait-resolver-pid-owner"]
  const strictWorkerEvent = { owner: { ownerId: strictProcessOwners[0] } }
  const strictResolverEvent = { owner: { ownerId: strictProcessOwners[1] } }
  const exactCheckpoint = { objectiveStart: true, checkpointAfterWaitConsume: true,
    holdRootBeforeModelStart: true, requireObjectiveTurnDeliveryProof: true, deliveryPriorLeaseVersion: 4 }
  const workerThreeObjective = { objectiveStart: true, holdRootBeforeModelStart: true }
  const boundedV1Objective = { ...exactCheckpoint, boundedV1ObjectiveResume: true }
  const interactiveDiscovery = { checkpointAfterWaitConsume: true, holdRootBeforeModelStart: true,
    requireObjectiveTurnDeliveryProof: true, deliveryPriorLeaseVersion: 4 }
  if (!validObjectiveTurnDeliveryProofFixture(exactCheckpoint)
    || validObjectiveTurnDeliveryProofFixture({ ...exactCheckpoint, objectiveStart: false })
    || validObjectiveTurnDeliveryProofFixture({ ...exactCheckpoint, checkpointAfterWaitConsume: false })
    || validObjectiveTurnDeliveryProofFixture({ ...exactCheckpoint, holdRootBeforeModelStart: false })
    || validObjectiveTurnDeliveryProofFixture({ ...exactCheckpoint, deliveryPriorLeaseVersion: undefined })
    || validObjectiveTurnDeliveryProofFixture(boundedV1Objective)
    || !objectiveTurnDeliveryProofMode(exactCheckpoint, true)
    || objectiveTurnDeliveryProofMode(workerThreeObjective, true)
    || objectiveTurnDeliveryProofMode(boundedV1Objective, true)
    || objectiveTurnDeliveryProofMode(interactiveDiscovery, true)
    || objectiveTurnDeliveryProofMode(exactCheckpoint, false)) {
    throw new Error("p3_objective_turn_delivery_proof_scope_controls_failed")
  }
  if (!recovered.projection.accepted || !recovered.binding.accepted
    || !objectiveTurnDeliveryEventMatches(recovered.binding, event)
    || objectiveTurnDeliveryEventMatches(recovered.binding, { owner: { ownerId: "prior-worker", leaseVersion: 5 } })
    || objectiveTurnDeliveryEventMatches(recovered.binding, { owner: { ownerId: payload.ownerId, leaseVersion: 4 } })
    || objectiveTurnDeliveryEventMatches({ ...recovered.binding, accepted: false }, event)
    || objectiveTurnDeliveryEventMatches(null, event)
    || !objectiveModelStartOwnerMatches(event, strictProcessOwners, recovered.binding, true)
    || objectiveModelStartOwnerMatches(event, strictProcessOwners, null, true)
    || !objectiveModelStartOwnerMatches(strictWorkerEvent, strictProcessOwners, undefined, false)
    || !objectiveModelStartOwnerMatches(strictResolverEvent, strictProcessOwners, undefined, false)
    || objectiveModelStartOwnerMatches(event, strictProcessOwners, undefined, false)
    || objectiveModelStartOwnerMatches({ owner: { ownerId: "foreign-process-owner" } }, strictProcessOwners, undefined, false)) {
    throw new Error("p3_objective_turn_delivery_binding_controls_failed")
  }
  const priorSkipped = observed.rows[0]
  const unconfirmedPrior = readCapture({ count: 2, rows: [{ ...priorSkipped, completion: null }, active], overflow: false, ambiguous: false })
  const sameGenerationSkip = readCapture({ count: 2, rows: [{ ...priorSkipped, generation: 2,
    jobId: turnJobId(expected.turnId, 2) }, active], overflow: false, ambiguous: false })
  const foreignPrior = readCapture({ count: 2, rows: [{ ...priorSkipped, data: { ...payload, sessionId: "foreign-session" } }, active], overflow: false, ambiguous: false })
  const multipleActive = readCapture({ count: 2, rows: [active, active], overflow: false, ambiguous: false })
  const wrongSkip = { count: 0, rows: [], overflow: false, ambiguous: false }
  observeObjectiveTurnQueueActive(wrongSkip, priorJob, expected.turnId, turnJobId)
  observeObjectiveTurnQueueCompletion(wrongSkip, priorJob, { status: "skipped", reasonCode: "other" })
  observeObjectiveTurnQueueActive(wrongSkip, currentJob, expected.turnId, turnJobId)
  const extraCompletionShape = { count: 0, rows: [], overflow: false, ambiguous: false }
  observeObjectiveTurnQueueActive(extraCompletionShape, priorJob, expected.turnId, turnJobId)
  observeObjectiveTurnQueueCompletion(extraCompletionShape, priorJob,
    { status: "skipped", reasonCode: "lease_not_available", unexpected: true })
  observeObjectiveTurnQueueActive(extraCompletionShape, currentJob, expected.turnId, turnJobId)
  const missingSkip = { count: 0, rows: [], overflow: false, ambiguous: false }
  observeObjectiveTurnQueueActive(missingSkip, priorJob, expected.turnId, turnJobId)
  observeObjectiveTurnQueueActive(missingSkip, currentJob, expected.turnId, turnJobId)
  const duplicateActive = { count: 0, rows: [], overflow: false, ambiguous: false }
  observeObjectiveTurnQueueActive(duplicateActive, priorJob, expected.turnId, turnJobId)
  observeObjectiveTurnQueueActive(duplicateActive, priorJob, expected.turnId, turnJobId)
  observeObjectiveTurnQueueCompletion(duplicateActive, priorJob, { status: "skipped", reasonCode: "lease_not_available" })
  observeObjectiveTurnQueueActive(duplicateActive, currentJob, expected.turnId, turnJobId)
  const duplicateCompletion = { count: 0, rows: [], overflow: false, ambiguous: false }
  observeObjectiveTurnQueueActive(duplicateCompletion, priorJob, expected.turnId, turnJobId)
  observeObjectiveTurnQueueCompletion(duplicateCompletion, priorJob, { status: "skipped", reasonCode: "lease_not_available" })
  observeObjectiveTurnQueueCompletion(duplicateCompletion, priorJob, { status: "skipped", reasonCode: "lease_not_available" })
  observeObjectiveTurnQueueActive(duplicateCompletion, currentJob, expected.turnId, turnJobId)
  const currentSkipped = { count: 0, rows: [], overflow: false, ambiguous: false }
  observeObjectiveTurnQueueActive(currentSkipped, currentJob, expected.turnId, turnJobId)
  observeObjectiveTurnQueueCompletion(currentSkipped, currentJob, { status: "skipped", reasonCode: "lease_not_available" })
  const overflow = { count: 0, rows: [], overflow: false, ambiguous: false }
  for (let index = 0; index < 5; index += 1) observeObjectiveTurnQueueActive(overflow, currentJob, expected.turnId, turnJobId)
  if (unconfirmedPrior.projection.accepted || unconfirmedPrior.binding.accepted
    || sameGenerationSkip.projection.accepted || foreignPrior.projection.accepted
    || multipleActive.projection.accepted || readCapture(wrongSkip).projection.accepted
    || readCapture(extraCompletionShape).projection.accepted || readCapture(missingSkip).projection.accepted
    || readCapture(duplicateActive).projection.accepted
    || readCapture(duplicateCompletion).projection.accepted || readCapture(currentSkipped).projection.accepted
    || readCapture(overflow).projection.accepted) {
    throw new Error("p3_objective_turn_delivery_ambiguity_controls_failed")
  }
  return true
}
async function readObjectiveTurnDeliveryProjection(pool, capture, expected, turnJobId) {
  const captureCount = Number.isSafeInteger(capture?.count) && capture.count >= 0 ? Math.min(capture.count, 2) : 0
  const unavailable = {
    activeCount: captureCount, generation: null, outboxCount: 0,
    dispatchIdentityMatches: false, outboxPublished: false, activeJobIdMatchesPublishedGeneration: false,
    activePayloadMatchesOutbox: false, leaseScopeMatches: false, leaseOwnerMatchesDispatch: false,
    leaseVersionAdvanced: false, leaseExpiryValid: false, accepted: false, ownerId: null, leaseVersion: null,
  }
  try {
    const [dispatches, turns] = await Promise.all([
      pool.query(`SELECT "topic", "aggregateId", "idempotencyKey", "payload", "publishedAt", "attemptCount"
        FROM "agent_outbox" WHERE "aggregateId"=$1 AND "topic"=$2 AND "idempotencyKey"=$3 LIMIT 2`,
      [expected.sessionId, expected.topic, expected.idempotencyKey]),
      pool.query(`SELECT turn."id", turn."sessionId", turn."userId", turn."rootTaskId", turn."status",
          turn."leaseOwnerId", turn."leaseVersion", turn."leaseExpiresAt"
        FROM "agent_turns" AS turn JOIN "agent_sessions" AS session
          ON session."id"=turn."sessionId" AND session."userId"=turn."userId"
        WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3
          AND turn."rootTaskId"=$4 AND session."id"=$2 AND session."userId"=$3 LIMIT 2`,
      [expected.turnId, expected.sessionId, expected.userId, expected.rootTaskId]),
    ])
    const dispatch = dispatches.rows.length === 1 ? record(dispatches.rows[0]) : null
    const attemptCount = dispatch?.attemptCount
    const publishedGeneration = Number.isSafeInteger(attemptCount) && attemptCount >= 1 && attemptCount <= 100_001
      && dispatch?.publishedAt != null ? attemptCount - 1 : null
    const candidates = objectiveTurnDeliveryActiveCandidates(capture, expected, publishedGeneration, turnJobId)
    const projection = objectiveTurnDeliveryProjection({ ...candidates,
      dispatchRows: dispatches.rows, turnRows: turns.rows, expected }, turnJobId)
    return { ...projection, ...objectiveTurnDeliveryBinding(projection, dispatches.rows, turns.rows) }
  } catch {
    return unavailable
  }
}
async function startDiscoveryRuntime(workerOwnerId, resume, workerLeaseOwnerIds = [workerOwnerId], deliveryProof = null) {
  let waitOutcomeCheckpointUsed = false
  let modelStartBarrierUsed = false
  let modelStartGateDiagnosticUsed = false
  let deliveryProofDiagnosticUsed = false
  let objectiveModelStreamCount = 0
  const stateLoader = resume && mode === "resume-discovery" && ids.checkpointAfterWaitConsume === true
    ? async (statePool, lease, now, loaderOptions) => {
      const state = await loadCanonicalTurnState(statePool, lease, now, loaderOptions)
      if (!waitOutcomeCheckpointUsed && lease.turnId === ids.turnId && loaderOptions?.consumeWaitOutcomes === true) {
        waitOutcomeCheckpointUsed = true
        say("P3_DISCOVERY_WAIT_OUTCOME_COMMITTED")
        await waitForCommand("continue-after-wait-outcome-commit")
      }
      return state
    }
    : undefined
  const turnEngineStoreFactory = resume && mode === "resume-discovery" && ids.holdRootBeforeModelStart === true
    ? (storePool, terminalGuard) => {
      say("P3_DISCOVERY_MODEL_START_GATE_ACTIVE")
      const store = createPgTurnEngineStore(storePool, terminalGuard)
      return {
        ...store,
        async appendEvent(input, proof) {
          const owner = record(input?.owner), payload = record(input?.payload)
          const rootModelStartCandidate = input?.type === "model.started"
            && (owner.taskId === ids.rootTaskId || owner.rootTaskId === ids.rootTaskId || payload.taskId === ids.rootTaskId)
          const requiresDeliveryEvidence = objectiveTurnDeliveryProofMode(ids, rootModelStartCandidate)
          let deliveryEvidence = requiresDeliveryEvidence ? null : undefined
          if (rootModelStartCandidate && deliveryProof) {
            deliveryEvidence = await readObjectiveTurnDeliveryProjection(storePool, deliveryProof.capture, {
              turnId: ids.turnId, sessionId: ids.sessionId, userId: ids.userId, rootTaskId: ids.rootTaskId,
              priorLeaseVersion: deliveryProof.priorLeaseVersion, topic: deliveryProof.topic,
              idempotencyKey: deliveryProof.idempotencyKey,
            }, deliveryProof.turnJobId)
            if (!deliveryProofDiagnosticUsed) {
              deliveryProofDiagnosticUsed = true
              const eventBinding = objectiveTurnDeliveryEventBinding(deliveryEvidence, input)
              say("P3_DISCOVERY_TURN_DELIVERY_PROOF " + JSON.stringify({ worker: deliveryProof.worker,
                ...objectiveTurnDeliveryDiagnostic(deliveryEvidence),
                eventOwnerMatchesDelivery: eventBinding.ownerMatches === true,
                eventLeaseVersionMatchesDelivery: eventBinding.leaseVersionMatches === true,
                negativeControlsPassed: deliveryProof.negativeControlsPassed }))
            }
          }
          const gate = await inspectObjectiveModelStartInput(
            storePool, input, ids, workerLeaseOwnerIds, deliveryEvidence, requiresDeliveryEvidence)
          if (!modelStartGateDiagnosticUsed && rootModelStartCandidate && !gate.admitted) {
            modelStartGateDiagnosticUsed = true
            say("P3_DISCOVERY_MODEL_START_GATE_REJECTED " + JSON.stringify({ reason: gate.reason,
              ownerMatchesExpected: gate.ownerMatchesExpected === true, leaseVersionValid: gate.leaseVersionValid === true,
              leaseExpiryValid: gate.leaseExpiryValid === true }))
          }
          if (!modelStartBarrierUsed && gate.admitted) {
            modelStartBarrierUsed = true
            say("P3_DISCOVERY_ROOT_BEFORE_MODEL_START " + JSON.stringify({ modelStartedPersisted: false }))
            await waitForCommand("continue-before-model-start")
            say("P3_OBJECTIVE_MODEL_START_CONTINUED")
          }
          let result
          try { result = await store.appendEvent(input, proof) }
          catch (error) {
            if (gate.admitted) {
              try {
                const failure = objectiveModelStartFailure(error)
                const contextBinding = failure.failure === "agenda_context_model_start_receipt_missing"
                  ? await objectiveAgendaContextBindingDiagnostic(storePool, input)
                  : { available: false, receiptPresent: false, contextDigestMatchesCurrent: false }
                say("P3_OBJECTIVE_MODEL_START_APPEND_REJECTED " + JSON.stringify({ ...failure, contextBinding }))
              } catch {}
            }
            throw error
          }
          if (gate.admitted) {
            say("P3_OBJECTIVE_MODEL_START_PERSISTED")
          }
          return result
        },
      }
    }
    : undefined
  const historyManager = ids.scoutHistoryWitness === true
    ? new AgentTreeManager(scoutRestartTaskStore(), { heartbeatMs: 2_000 })
    : undefined
  const planningReadObservation = {
    calls: 0, outcome: "not_started", revision: null, nodeCount: null, scopeMatches: null, errorClass: "none",
  }
  const taskGraphCommandPort = createPgTaskGraphCommandPort(pool)
  const runtimeTaskGraphCommandPort = ids.scoutHistoryWitness === true ? {
    ...taskGraphCommandPort,
    async readCurrentForPlanning(scope) {
      planningReadObservation.calls = boundedFixtureCount(planningReadObservation.calls + 1)
      planningReadObservation.scopeMatches = scope?.userId === ids.userId && scope?.sessionId === ids.sessionId
        && scope?.turnId === ids.turnId && scope?.rootTaskId === ids.rootTaskId
      try {
        const result = await taskGraphCommandPort.readCurrentForPlanning(scope)
        const current = record(result?.current), nodes = Array.isArray(current?.nodes) ? current.nodes : null
        planningReadObservation.outcome = "returned"
        planningReadObservation.revision = boundedTaskGraphRevision(current?.revision)
        planningReadObservation.nodeCount = nodes ? boundedFixtureCount(nodes.length) : null
        planningReadObservation.errorClass = "none"
        return result
      } catch (error) {
        planningReadObservation.outcome = "failed"
        planningReadObservation.revision = null
        planningReadObservation.nodeCount = null
        planningReadObservation.errorClass = safeGraphReadFailureClass(error)
        throw error
      }
    },
  } : taskGraphCommandPort
  return createCanonicalTurnRuntime(pool, {
    workerId: workerOwnerId, productionFlags: flags(), taskGraphCommandPort: runtimeTaskGraphCommandPort,
    taskGraphTemplates: TASK_GRAPH_TEMPLATES, authorizeUsage: async () => noReservationUsageAuthorization(),
    ...(historyManager ? { manager: historyManager } : {}),
    ...(stateLoader ? { stateLoader } : {}),
    ...(turnEngineStoreFactory ? { turnEngineStoreFactory } : {}),
    modelRuntimeFactory() {
      let modelRounds = 0
      let checkingArchivedScoutWait = false
      const adapter = {
        id: resume ? "p3-process-restart-discovery-resume-model" : "p3-process-restart-discovery-plan-model", profile: modelProfile(),
        async *stream(request) {
          modelRounds++
          if (ids.objectiveStart === true) {
            objectiveModelStreamCount++
            say("P3_OBJECTIVE_ROOT_MODEL_STREAM " + JSON.stringify({ round: objectiveModelStreamCount, runtimeRound: modelRounds }))
          }
          checkingArchivedScoutWait = false
          const graph = graphFromRequest(request), nodes = Array.isArray(graph?.nodes) ? graph.nodes.map(record) : []
          if (!resume && modelRounds === 1) {
            if (!request.tools.some(tool => record(tool)?.name === "agent.plan")) throw new Error("p3_discovery_initial_plan_tool_missing")
            yield toolCall(discoveryPlanCallId, "agent.plan", { expectedRevision: 0, nodes: [
              node("scout", "scout", discoveryScoutGoal, ["Read one owner-scoped job"], []),
            ] })
            yield { type: "completed", finishReason: "tool_calls" }; return
          }
          if (!resume && modelRounds === 2) {
            const taskIds = plannedTaskIds(request, discoveryPlanCallId, 1)
            yield toolCall(discoveryWaitCallId, "agent.wait", waitArgs("p3-process-restart-discovery-wait", taskIds))
            yield { type: "completed", finishReason: "tool_calls" }; return
          }
          if (!resume) throw new Error("p3_unexpected_discovery_first_worker_model_round")

          const observe = ownsScoutRestartRoot(request)
          if (observe) scoutRestartCheckpoint("root_model_entered")
          const scout = nodes.find(item => item?.key === "scout")
          const analyst = nodes.find(item => item?.key === "analyst")
          const observeScout = observe && scout?.taskId === ids.scoutTaskId
          const initialWaitObservation = observeScout
            ? scoutRestartWaitObservation(request, discoveryWaitCallId, scout.taskId, "scout") : null
          if (observeScout && usesScoutRestartTimeoutRecovery(initialWaitObservation)) {
            const lifecycleWitness = await readScoutRestartLifecycleWitness(analyst?.taskId)
            const recoveryWait = scoutRestartTimeoutRecoveryDisposition(request, graph, nodes, scout, analyst, lifecycleWitness)
            if (recoveryWait === "request_wait") {
              scoutRestartCheckpoint("root_scout_recovery_wait_requested")
              yield toolCall(discoveryRecoveryWaitCallId, "agent.wait", waitArgs(discoveryRecoveryWaitKey, [scout.taskId]))
              yield { type: "completed", finishReason: "tool_calls" }; return
            }
            scoutRestartCheckpoint("root_scout_recovery_wait_" + recoveryWait)
          } else if (!scout || scout.status !== "completed" || typeof scout.taskId !== "string") {
            if (observe) say("P3_DISCOVERY_GRAPH_READ_SNAPSHOT " + JSON.stringify(
              await readDiscoveryGraphFailureSnapshot(request, planningReadObservation),
            ))
            say("P3_DISCOVERY_RESTORED_GRAPH_SHAPE " + JSON.stringify({
              graphPresent: Boolean(graph), graphKindMatches: graph?.kind === "task_graph_current",
              graphRevision: Number.isSafeInteger(graph?.revision) && graph.revision >= 0 ? graph.revision : null,
              nodeCount: Math.min(nodes.length, 16), scoutNodeCount: nodes.filter(item => item?.key === "scout").length,
              scoutStatus: diagnosticEnum(scout?.status, TASK_GRAPH_NODE_STATUS_ALLOWLIST),
              scoutTaskIdPresent: typeof scout?.taskId === "string",
              waitEvidence: restoredWaitEvidenceFromRequest(request),
            }))
            throw new Error("p3_discovery_restored_scout_not_completed")
          }
          if (observeScout) scoutRestartCheckpoint("root_scout_projection_completed")
          if (ids.boundedV1ObjectiveResume === true) {
            if (ids.objectiveStart !== true || typeof ids.boundedV1ObjectiveWaitId !== "string"
              || analyst || nodes.length !== 1 || scout.key !== "scout") {
              throw new Error("p3_bounded_v1_objective_graph_invalid")
            }
            checkingArchivedScoutWait = true
            let archivedScoutWait
            try {
              archivedScoutWait = waitOutcomeFromRequest(request, outcome => outcome.status === "ready"
                && outcome.waitId === ids.boundedV1ObjectiveWaitId
                && Array.isArray(outcome.targetTaskIds) && outcome.targetTaskIds.length === 1
                && outcome.targetTaskIds[0] === scout.taskId
                && Array.isArray(outcome.matchedTaskIds) && outcome.matchedTaskIds.length === 1
                && outcome.matchedTaskIds[0] === scout.taskId
                && outcome.tasks.length === 1 && record(outcome.tasks[0])?.taskId === scout.taskId
                && record(outcome.tasks[0])?.role === "scout" && record(outcome.tasks[0])?.status === "completed")
            } finally { checkingArchivedScoutWait = false }
            assertPassedVerificationReport(record(archivedScoutWait.tasks[0])?.verificationReport, "candidate-count")
            if (!request.tools.some(tool => record(tool)?.name === "agent.reconcile")) {
              throw new Error("p3_bounded_v1_objective_reconcile_tool_missing")
            }
            if (!Number.isSafeInteger(graph.revision) || graph.revision < 0) {
              throw new Error("p3_bounded_v1_objective_graph_revision_invalid")
            }
            const reconciliation = record(latestToolResult(request, boundedV1ObjectiveReconcileCallId))
            if (ids.boundedV1ObjectiveFinalSlot === true) {
              if (modelRounds !== 1 || reconciliation !== null) {
                throw new Error("p3_bounded_v1_objective_final_slot_model_round_invalid")
              }
              say("P3_BOUNDED_V1_OBJECTIVE_FINAL_CANDIDATE")
              yield { type: "text_delta", text: JSON.stringify({ schemaVersion: "agent-harness.v2.final", response: "p3-process-restart-bounded-v1-witness" }) }
              yield { type: "completed", finishReason: "stop" }; return
            }
            if (reconciliation === null && modelRounds === 1) {
              yield toolCall(boundedV1ObjectiveReconcileCallId, "agent.reconcile", {
                decision: "keep", expectedRevision: graph.revision,
              })
              yield { type: "completed", finishReason: "tool_calls" }; return
            }
            if (modelRounds !== 2 || reconciliation?.decision !== "keep"
              || reconciliation.revision !== graph.revision || reconciliation.reconciledInputCount !== 72) {
              throw new Error("p3_bounded_v1_objective_reconcile_receipt_invalid")
            }
            say("P3_BOUNDED_V1_OBJECTIVE_FINAL_CANDIDATE")
            yield { type: "text_delta", text: JSON.stringify({ schemaVersion: "agent-harness.v2.final", response: "p3-process-restart-bounded-v1-witness" }) }
            yield { type: "completed", finishReason: "stop" }; return
          }
          if (!analyst) {
            if (observeScout) scoutRestartCheckpoint("scout_wait_" + initialWaitObservation)
            if (!(observeScout && initialWaitObservation === "archive_timed_out")) {
              checkingArchivedScoutWait = true
              waitOutcomeFromRequest(request, outcome => outcome.status === "ready"
                && outcome.tasks.some(task => record(task)?.taskId === scout.taskId && record(task)?.status === "completed"))
              checkingArchivedScoutWait = false
            }
            if (!request.tools.some(tool => record(tool)?.name === "agent.plan")) throw new Error("p3_discovery_replan_tool_missing")
            if (observeScout) scoutRestartCheckpoint("root_analyst_replan_requested")
            yield toolCall(discoveryAnalystPlanCallId, "agent.plan", { expectedRevision: graph.revision, nodes: [
              node("analyst", "analyst", discoveryAnalystGoal, ["Return an evidence-bound score"], ["scout"]),
            ] })
            yield { type: "completed", finishReason: "tool_calls" }; return
          }
          if (observeScout && typeof analyst.taskId === "string") {
            const plan = record(latestToolResult(request, discoveryAnalystPlanCallId))
            if (plan?.status === "accepted" && Array.isArray(plan.nodes) && plan.nodes.length === 1
              && record(plan.nodes[0])?.taskId === analyst.taskId && Array.isArray(analyst.dependsOn)
              && analyst.dependsOn.length === 1 && analyst.dependsOn[0] === "scout") scoutRestartCheckpoint("root_current_analyst_dependency")
            scoutRestartCheckpoint("analyst_wait_" + scoutRestartWaitObservation(request, discoveryAnalystWaitCallId, analyst.taskId, "analyst"))
          }
          if (analyst.status !== "completed") {
            const taskIds = plannedTaskIds(request, discoveryAnalystPlanCallId, 1)
            if (analyst.taskId !== taskIds[0]) throw new Error("p3_discovery_analyst_plan_task_mismatch")
            if (!request.tools.some(tool => record(tool)?.name === "agent.wait")) throw new Error("p3_discovery_analyst_wait_tool_missing")
            if (observeScout) scoutRestartCheckpoint("root_analyst_wait_requested")
            yield toolCall(discoveryAnalystWaitCallId, "agent.wait", waitArgs("p3-process-restart-discovery-analyst-wait", taskIds))
            yield { type: "completed", finishReason: "tool_calls" }; return
          }
          if (typeof analyst.taskId !== "string") throw new Error("p3_discovery_analyst_task_missing")
          const originalAnalystWait = record(latestToolResult(request, discoveryAnalystWaitCallId))
          const analystWaitId = originalAnalystWait?.waitId
          if (originalAnalystWait?.status !== "waiting" || typeof analystWaitId !== "string"
            || !Array.isArray(originalAnalystWait.taskIds) || originalAnalystWait.taskIds.length !== 1
            || originalAnalystWait.taskIds[0] !== analyst.taskId
            || !Array.isArray(originalAnalystWait.matchedTaskIds) || originalAnalystWait.matchedTaskIds.length !== 0) {
            throw new Error("p3_discovery_analyst_wait_receipt_invalid")
          }
          const analystWaitProjection = request.messages.flatMap(message => message.content).find(part =>
            part.type === "tool_result" && part.toolUseId === "wait:" + analystWaitId)
          let analystWaitOutcome = null
          if (typeof analystWaitProjection?.content === "string") {
            try { analystWaitOutcome = record(JSON.parse(analystWaitProjection.content)) } catch { /* Invalid archive stays absent. */ }
          }
          const archivedAnalystTasks = Array.isArray(analystWaitOutcome?.tasks) ? analystWaitOutcome.tasks.map(record) : []
          if (analystWaitOutcome?.waitId !== analystWaitId || analystWaitOutcome.status !== "ready"
            || !Array.isArray(analystWaitOutcome.targetTaskIds) || analystWaitOutcome.targetTaskIds.length !== 1
            || analystWaitOutcome.targetTaskIds[0] !== analyst.taskId
            || !Array.isArray(analystWaitOutcome.matchedTaskIds) || analystWaitOutcome.matchedTaskIds.length !== 1
            || analystWaitOutcome.matchedTaskIds[0] !== analyst.taskId || archivedAnalystTasks.length !== 1
            || archivedAnalystTasks[0]?.taskId !== analyst.taskId || archivedAnalystTasks[0]?.role !== "analyst"
            || archivedAnalystTasks[0]?.status !== "completed") {
            throw new Error("p3_durable_wait_result_missing")
          }
          assertPassedVerificationReport(archivedAnalystTasks[0]?.verificationReport, "finding-count")
          if (nodes.length !== 2 || nodes.some(item => item?.status !== "completed")) throw new Error("p3_discovery_final_graph_incomplete")
          say("P3_DISCOVERY_RESTORED_FINAL_GRAPH " + JSON.stringify({ revision: graph.revision, nodeCount: nodes.length }))
          yield { type: "text_delta", text: JSON.stringify({ schemaVersion: "agent-harness.v2.final", response: discoveryFinalMarker }) }
          yield { type: "completed", finishReason: "stop" }; return
        },
      }
      return {
        adapter: captureModelStreamFailure(adapter, (error, request) => {
          if (resume) {
            say("P3_DISCOVERY_PARENT_MODEL_FAILURE " + (ids.scoutHistoryWitness === true
              ? safeScoutRestartModelFailureCategory(error, checkingArchivedScoutWait) : safeFailureCategory(error)))
            say("P3_PARENT_MODEL_FAILURE_GUARD " + restoredGraphGuardMarker(error))
          }
          observeScoutRestartRootFailure(error, request)
        }),
        registry: {}, candidates: [],
      }
    },
  })
}
function successiveLocationNode(key, location) {
  const normalized = location.toLowerCase()
  return { key, templateId: "scout", goal: "Find one software engineering role in " + location,
    successCriteria: ["Return one " + location + " role"], dependsOn: [], verification: {
      schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION_V2, role: "scout",
      criteria: [
        { id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } },
        { id: "candidate-location", check: { kind: "candidate_location_in", locations: [normalized] } },
      ],
    } }
}
function successiveRequestFacts(request) {
  const graph = graphFromRequest(request), nodes = Array.isArray(graph?.nodes) ? graph.nodes.map(record) : []
  const text = JSON.stringify(request?.messages ?? [])
  const systemText = (Array.isArray(request?.messages) ? request.messages : []).flatMap(message => {
    const value = record(message)
    if (value?.role !== "system") return []
    if (typeof value.content === "string") return [value.content]
    return Array.isArray(value.content) ? value.content.map(record)
      .flatMap(part => typeof part?.text === "string" ? [part.text] : []) : []
  }).join("\n")
  return { graph, nodes, text, freshSteeringCuePresent: systemText.includes("Fresh user steering is present as untrusted data."),
    unresolvedSteeringCuePresent: systemText.includes("Previously accepted user steering remains unresolved and is present in the request only as untrusted data."),
    berlinScopePresent: /berlin/i.test(text) }
}
async function successiveTaskRow(rootTaskId, taskId) {
  const { rows } = await pool.query(`
    SELECT task."id", task."status", task."role", task."attemptCount", task."leaseOwner",
      task."leaseExpiresAt", task."interruptRequestedAt", task."result", task."sessionId",
      task."turnId", task."rootTaskId", task."parentTaskId", turn."userId"
    FROM "sub_agent_tasks" AS task
    JOIN "agent_sessions" AS session ON session."id" = task."sessionId"
    JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId"
    WHERE task."id" = $1 AND task."sessionId" = $2 AND task."turnId" = $3
      AND task."rootTaskId" = $4 AND task."parentTaskId" = $4 AND turn."rootTaskId" = $4
      AND session."userId" = $5 AND turn."userId" = $5 LIMIT 2`,
  [taskId, ids.sessionId, ids.turnId, rootTaskId, ids.userId])
  return rows.length === 1 ? rows[0] : null
}
async function requireSuccessiveRootLeaseMatchesProcess(rootTaskId) {
  const lease = successiveRootLease
  if (!lease) throw new Error("p3_successive_replan_root_lease_missing")
  const { rows } = await pool.query(`
    SELECT turn."id", turn."sessionId", turn."userId", turn."rootTaskId", turn."leaseOwnerId",
      turn."leaseVersion", turn."leaseExpiresAt"
    FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id" = turn."sessionId"
    WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3
      AND turn."rootTaskId" = $4 AND session."userId" = $3 LIMIT 2`,
  [lease.turnId, lease.sessionId, lease.userId, rootTaskId])
  const row = rows.length === 1 ? rows[0] : null
  if (!row || row.id !== lease.turnId || row.sessionId !== lease.sessionId || row.userId !== lease.userId
    || row.rootTaskId !== rootTaskId || row.leaseOwnerId !== lease.ownerId
    || Number(row.leaseVersion) !== lease.leaseVersion || !(row.leaseExpiresAt instanceof Date)
    || row.leaseExpiresAt.getTime() <= Date.now()) throw new Error("p3_successive_replan_root_lease_mismatch")
  return true
}
function observedSuccessiveLeaseMatches(rootTaskId, row) {
  const lease = successiveChildLeases.get(row?.id)
  return Boolean(lease && row.userId === ids.userId && row.sessionId === ids.sessionId
    && row.turnId === ids.turnId && row.rootTaskId === rootTaskId && row.parentTaskId === rootTaskId
    && lease.userId === ids.userId && lease.sessionId === ids.sessionId && lease.turnId === ids.turnId
    && lease.rootTaskId === rootTaskId && lease.parentTaskId === rootTaskId
    && lease.attemptCount === row.attemptCount && lease.leaseOwner === row.leaseOwner
    && lease.ownerId === row.leaseOwner)
}
async function executeSuccessiveChild({ lease }, childExecutor) {
  if (!lease || lease.role !== "scout" || lease.userId !== ids.userId || lease.sessionId !== ids.sessionId
    || lease.turnId !== ids.turnId || typeof lease.id !== "string" || typeof lease.ownerId !== "string"
    || typeof lease.rootTaskId !== "string" || !lease.rootTaskId || lease.parentTaskId !== lease.rootTaskId
    || lease.leaseOwner !== lease.ownerId || !Number.isSafeInteger(lease.attemptCount) || lease.attemptCount < 1
    || !(lease.leaseExpiresAt instanceof Date) || lease.leaseExpiresAt.getTime() <= Date.now()) {
    throw new Error("p3_successive_replan_child_lease_invalid")
  }
  successiveChildLeases.set(lease.id, {
    userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId,
    rootTaskId: lease.rootTaskId, parentTaskId: lease.parentTaskId,
    ownerId: lease.ownerId, leaseOwner: lease.leaseOwner, attemptCount: lease.attemptCount,
  })
  if (mode === "park-successive-replan" && typeof lease.goal === "string" && lease.goal.includes("Dublin")) {
    await waitForSuccessiveTaskStarted(lease.rootTaskId, lease.id, successiveDublinKey)
    successiveClaimedBeforeModel.add(lease.id)
    say("P3_SUCCESSIVE_REPLAN_CHILD_CLAIMED_BEFORE_MODEL " + JSON.stringify({ role: "scout", location: "dublin",
      claimObserved: true, startLifecycleObserved: true, modelStarted: false, toolStarted: false }))
    await waitForCommand("release-dublin-before-model")
  }
  return await childExecutor({ lease })
}
async function successiveWaitState(rootTaskId, key) {
  const { rows } = await pool.query(`
    SELECT turn."status" AS "turnStatus", wait."status" AS "waitStatus", wait."suspendedAt",
      graph."revision", graph."content"
    FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id" = turn."sessionId"
    JOIN "agent_wait_conditions" AS wait ON wait."userId" = turn."userId"
      AND wait."sessionId" = turn."sessionId" AND wait."turnId" = turn."id"
      AND wait."parentTaskId" = turn."rootTaskId" AND wait."idempotencyKey" = $4
    JOIN "agent_items" AS graph ON graph."sessionId" = turn."sessionId" AND graph."turnId" = turn."id"
      AND graph."taskId" = turn."rootTaskId" AND graph."id" = $5 AND graph."type" = 'task_graph'
    WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3 AND session."userId" = $3 LIMIT 2`,
  [ids.turnId, ids.sessionId, ids.userId, key, taskGraphItemId(rootTaskId)])
  return rows.length === 1 ? rows[0] : null
}
async function waitForSuccessiveSuspendedWait(rootTaskId, key, expectedKeys, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const wait = await successiveWaitState(rootTaskId, key)
    const graph = record(wait?.content), nodes = Array.isArray(graph?.nodes) ? graph.nodes.map(record) : []
    const keys = nodes.map(node => node?.key).sort()
    if (wait?.turnStatus === "waiting_for_dependency" && wait.waitStatus === "waiting" && wait.suspendedAt
      && isDeepStrictEqual(keys, [...expectedKeys].sort())) return { wait, nodes }
    await sleep(25)
  }
  throw new Error("p3_successive_replan_wait_not_suspended")
}
async function waitForSuccessiveTaskStarted(rootTaskId, taskId, nodeKey, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const row = await successiveTaskRow(rootTaskId, taskId)
    if (row?.status === "running" && row.role === "scout" && observedSuccessiveLeaseMatches(rootTaskId, row)
      && row.leaseOwner && row.leaseExpiresAt instanceof Date && row.leaseExpiresAt.getTime() > Date.now()
      && row.interruptRequestedAt === null) {
      const { rows } = await pool.query(`
        SELECT COUNT(*)::int AS "count" FROM "agent_events" AS event
        JOIN "agent_sessions" AS session ON session."id" = event."sessionId"
        JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId"
        WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."itemId" = $3 AND event."taskId" = $4
          AND event."type" IN ('task_graph.lifecycle', 'item.delta')
          AND event."payload"->>'kind' = 'lifecycle' AND event."payload"->'event'->>'type' = 'task.started'
          AND event."payload"->'event'->>'nodeKey' = $5
          AND event."idempotencyKey" = $6 AND turn."rootTaskId" = $7
          AND session."userId" = $8 AND turn."userId" = $8`,
      [ids.sessionId, ids.turnId, taskGraphItemId(rootTaskId), taskId, nodeKey,
        taskGraphLifecycleKey(rootTaskId, nodeKey, row.attemptCount, "task.started"), rootTaskId, ids.userId])
      if (rows[0]?.count === 1) return row
    }
    await sleep(25)
  }
  throw new Error("p3_successive_replan_dublin_start_not_observed")
}
async function waitForSuccessiveChildBoundary(taskId, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (successiveHeldChildren.has(taskId) || successiveClaimedBeforeModel.has(taskId)) return
    await sleep(25)
  }
  throw new Error("p3_successive_replan_dublin_child_not_held")
}
async function waitForSuccessiveChildSearchHeld(taskId, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (successiveHeldChildren.has(taskId)) return
    await sleep(25)
  }
  throw new Error("p3_successive_replan_dublin_search_not_held")
}
async function successiveGraphRevision(rootTaskId) {
  const { rows } = await pool.query(`
    SELECT graph."revision" FROM "agent_items" AS graph
    JOIN "agent_sessions" AS session ON session."id" = graph."sessionId"
    JOIN "agent_turns" AS turn ON turn."id" = graph."turnId" AND turn."sessionId" = graph."sessionId"
    WHERE graph."id" = $1 AND graph."sessionId" = $2 AND graph."turnId" = $3 AND graph."taskId" = $4
      AND graph."type" = 'task_graph' AND turn."rootTaskId" = $4
      AND session."userId" = $5 AND turn."userId" = $5 LIMIT 2`,
  [taskGraphItemId(rootTaskId), ids.sessionId, ids.turnId, rootTaskId, ids.userId])
  return rows.length === 1 && Number.isSafeInteger(rows[0]?.revision) ? rows[0].revision : null
}
async function readSuccessiveRetirement(rootTaskId, nodeKey, taskId, replacementTaskId, callId) {
  const task = await successiveTaskRow(rootTaskId, taskId)
  if (!task || task.status !== "interrupted" || task.role !== "scout" || !Number.isSafeInteger(task.attemptCount)) return null
  const [receiptResult, ackResult] = await Promise.all([
    pool.query(`
      SELECT event."sequence", event."type", event."actor", event."correlationId", event."itemId",
        event."taskId", event."causationId", event."payload", call."stepId" AS "actionStepId",
        EXISTS (SELECT 1 FROM "agent_outbox" outbox WHERE outbox."idempotencyKey" = 'agent-event:' || event."id") AS "hasOutbox"
      FROM "agent_events" AS event
      JOIN "agent_items" AS call ON call."sessionId" = event."sessionId" AND call."turnId" = event."turnId"
        AND call."taskId" = $3 AND call."type" = 'tool_call' AND call."content"->>'toolCallId' = $4
      JOIN "agent_sessions" AS session ON session."id" = event."sessionId"
      JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId"
      WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."type" = $5
        AND event."taskId" = $6 AND event."itemId" = $7 AND turn."rootTaskId" = $3
        AND session."userId" = $8 AND turn."userId" = $8 ORDER BY event."sequence" LIMIT 2`,
    [ids.sessionId, ids.turnId, rootTaskId, callId, TASK_GRAPH_SUPERSEDED_SCOUT_RETIREMENT_EVENT_TYPE,
      taskId, taskGraphItemId(rootTaskId), ids.userId]),
    pool.query(`
      SELECT event."sequence", event."type", event."actor", event."correlationId", event."itemId",
        event."taskId", event."causationId", event."payload", event."idempotencyKey",
        EXISTS (SELECT 1 FROM "agent_outbox" outbox WHERE outbox."idempotencyKey" = 'agent-event:' || event."id") AS "hasOutbox"
      FROM "agent_events" AS event
      JOIN "agent_sessions" AS session ON session."id" = event."sessionId"
      JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId"
      WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."taskId" = $3
        AND event."type" = 'item.delta' AND event."payload"->'event'->>'type' = 'task.interrupted'
        AND event."idempotencyKey" = $4 AND turn."rootTaskId" = $5
        AND session."userId" = $6 AND turn."userId" = $6 ORDER BY event."sequence" LIMIT 2`,
    [ids.sessionId, ids.turnId, taskId, taskGraphLifecycleKey(rootTaskId, nodeKey, task.attemptCount, "task.interrupted"),
      rootTaskId, ids.userId]),
  ])
  if (receiptResult.rows.length !== 1 || ackResult.rows.length !== 1) return null
  const receiptRow = receiptResult.rows[0], ack = ackResult.rows[0]
  const receipt = parseTaskGraphSupersededScoutRetirementReceipt(receiptRow.payload,
    { sessionId: ids.sessionId, turnId: ids.turnId, rootTaskId, taskId })
  const ackPayload = record(ack.payload), ackEvent = record(ackPayload?.event)
  if (!receipt || receipt.attempt !== task.attemptCount || receipt.replacementTaskId !== replacementTaskId
    || receiptRow.type !== TASK_GRAPH_SUPERSEDED_SCOUT_RETIREMENT_EVENT_TYPE || receiptRow.actor !== "system"
    || receiptRow.correlationId !== ids.turnId || receiptRow.itemId !== taskGraphItemId(rootTaskId)
    || receiptRow.taskId !== taskId || receiptRow.causationId !== receiptRow.actionStepId || receiptRow.hasOutbox !== false
    || ack.type !== "item.delta" || ack.actor !== "system" || ack.correlationId !== ids.turnId
    || ack.itemId !== taskGraphItemId(rootTaskId) || ack.taskId !== taskId || ack.causationId !== null
    || ack.hasOutbox !== true || ackPayload?.kind !== "lifecycle" || ackEvent?.type !== "task.interrupted"
    || BigInt(ack.sequence) <= BigInt(receiptRow.sequence)) return null
  return { receipt, task }
}
async function waitForSuccessiveDublinReclaim(rootTaskId, taskId, priorAttempt, timeoutMs = 90_000) {
  if (!Number.isSafeInteger(priorAttempt) || priorAttempt < 0) throw new Error("p3_successive_replan_prior_attempt_missing")
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const row = await successiveTaskRow(rootTaskId, taskId)
    if (row?.status === "running" && row.role === "scout" && row.attemptCount > priorAttempt
      && observedSuccessiveLeaseMatches(rootTaskId, row)
      && row.leaseExpiresAt instanceof Date && row.leaseExpiresAt.getTime() > Date.now()
      && row.interruptRequestedAt === null) return row
    await sleep(25)
  }
  emitSubagentRecoveryTrace()
  throw new Error("p3_successive_replan_dublin_not_reclaimed")
}
function successiveBerlinResultVerified(row, expectedJobId) {
  const result = record(row?.result), structured = record(result?.structuredResult)
  const candidates = Array.isArray(structured?.candidates) ? structured.candidates.map(record) : []
  const report = record(result?.taskGraphVerificationReport)
  const criteria = Array.isArray(report?.criteria) ? report.criteria.map(record) : []
  return row?.status === "completed" && row.role === "scout" && structured?.role === "scout"
    && candidates.length === 1 && candidates[0]?.jobId === expectedJobId
    && report?.verifierVersion === TASK_GRAPH_VERIFIER_VERSION && report.status === "passed"
    && report.reasonCode === "criteria_met" && /^[a-f0-9]{64}$/.test(String(report.evidenceDigest ?? ""))
    && criteria.length === 2 && ["candidate-count", "candidate-location"].every(id => criteria.some(criterion =>
      criterion?.criterionId === id && criterion.status === "passed" && criterion.reasonCode === "criteria_met"))
}
async function waitForSuccessiveBerlinVerified(rootTaskId, taskId, expectedJobId, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const row = await successiveTaskRow(rootTaskId, taskId)
    if (successiveBerlinResultVerified(row, expectedJobId)) return row
    if (row && ["failed", "interrupted", "cancelled", "closed"].includes(row.status)) {
      throw new Error("p3_successive_replan_berlin_child_not_verified")
    }
    await sleep(25)
  }
  throw new Error("p3_successive_replan_berlin_child_not_verified")
}
async function countSuccessiveBerlinPlans(rootTaskId) {
  const { rows } = await pool.query(`
    SELECT COUNT(*)::int AS "count" FROM "agent_items" AS call
    JOIN "agent_sessions" AS session ON session."id" = call."sessionId"
    JOIN "agent_turns" AS turn ON turn."id" = call."turnId" AND turn."sessionId" = call."sessionId"
    WHERE call."sessionId" = $1 AND call."turnId" = $2 AND call."taskId" = $3
      AND call."type" = 'tool_call' AND call."content"->>'toolName' = 'agent.plan'
      AND call."content"->'input'->'nodes' @> $4::jsonb AND turn."rootTaskId" = $3
      AND session."userId" = $5 AND turn."userId" = $5`,
  [ids.sessionId, ids.turnId, rootTaskId, JSON.stringify([{ key: successiveBerlinKey }]), ids.userId])
  return rows.length === 1 && (rows[0]?.count === 0 || rows[0]?.count === 1) ? rows[0].count : null
}
function successiveWaitArgs(key, taskIds) {
  return { idempotencyKey: key, taskIds, mode: "all", timeoutMs: 30_000 }
}
async function currentSuccessiveRootId() {
  if (typeof ids.rootTaskId === "string" && ids.rootTaskId) return ids.rootTaskId
  const { rows } = await pool.query(`
    SELECT turn."rootTaskId" FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id" = turn."sessionId"
    WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3
      AND session."userId" = $3 AND turn."rootTaskId" IS NOT NULL LIMIT 2`,
  [ids.turnId, ids.sessionId, ids.userId])
  if (rows.length !== 1 || typeof rows[0]?.rootTaskId !== "string") throw new Error("p3_successive_replan_root_missing")
  return rows[0].rootTaskId
}
async function waitForSuccessiveRootId(timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try { return await currentSuccessiveRootId() } catch { await sleep(25) }
  }
  throw new Error("p3_successive_replan_root_not_initialized")
}
function acceptedNodeTaskId(request, callId, nodeKey) {
  const result = record(latestToolResult(request, callId))
  if (result?.status !== "accepted" || !Array.isArray(result.nodes)) return null
  const matches = result.nodes.map(record).filter(node => node?.key === nodeKey)
  return matches.length === 1 && typeof matches[0]?.taskId === "string" ? matches[0].taskId : null
}
async function assertSuccessiveLiveTask(rootTaskId, node) {
  if (typeof node?.taskId !== "string") throw new Error("p3_successive_replan_task_missing")
  const row = await successiveTaskRow(rootTaskId, node.taskId)
  if (!row || row.status !== "running" || row.role !== "scout"
    || !observedSuccessiveLeaseMatches(rootTaskId, row)
    || !(row.leaseExpiresAt instanceof Date) || row.leaseExpiresAt.getTime() <= Date.now()
    || row.interruptRequestedAt !== null) throw new Error("p3_successive_replan_live_task_missing")
  return row
}
async function waitForSuccessiveInitialWait(rootTaskId, calls) {
  const state = await waitForSuccessiveSuspendedWait(rootTaskId, calls.initialWaitKey, [successiveSeattleKey])
  const seattle = state.nodes.find(node => node?.key === successiveSeattleKey)
  if (typeof seattle?.taskId !== "string") throw new Error("p3_successive_replan_seattle_task_missing")
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    const row = await successiveTaskRow(rootTaskId, seattle.taskId)
    if (!row || row.role !== "scout") throw new Error("p3_successive_replan_seattle_ownership_invalid")
    if (row.status === "queued") {
      if (row.leaseOwner !== null || row.leaseExpiresAt !== null || row.interruptRequestedAt !== null) {
        throw new Error("p3_successive_replan_seattle_ownership_invalid")
      }
      await sleep(25)
      continue
    }
    if (row.status === "running" && !successiveChildLeases.has(seattle.taskId)) {
      await sleep(25)
      continue
    }
    if (row.status !== "running" || row.attemptCount < 1
      || !observedSuccessiveLeaseMatches(rootTaskId, row) || !(row.leaseExpiresAt instanceof Date)
      || row.leaseExpiresAt.getTime() <= Date.now() || row.interruptRequestedAt !== null) {
      throw new Error("p3_successive_replan_seattle_not_live")
    }
    if (!successiveSeattleSearchHeld) { await sleep(25); continue }
    say("P3_SUCCESSIVE_REPLAN_SEATTLE_WAITING " + JSON.stringify({
      planAccepted: true, waitSuspended: true, seattleLive: true,
    }))
    return
  }
  throw new Error("p3_successive_replan_seattle_not_live")
}
async function waitForSuccessiveFirstRetirement(rootTaskId, calls) {
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    const state = await successiveWaitState(rootTaskId, calls.firstWaitKey)
    const graph = record(state?.content), nodes = Array.isArray(graph?.nodes) ? graph.nodes.map(record) : []
    const seattle = nodes.find(node => node?.key === successiveSeattleKey)
    const dublin = nodes.find(node => node?.key === successiveDublinKey)
    const [retirement, dublinRow] = seattle && dublin ? await Promise.all([
      readSuccessiveRetirement(rootTaskId, successiveSeattleKey, seattle.taskId, dublin.taskId, calls.retireSeattle),
      successiveTaskRow(rootTaskId, dublin.taskId),
    ]) : [null, null]
    if (state?.turnStatus === "waiting_for_dependency" && state.waitStatus === "waiting" && state.suspendedAt
      && nodes.length === 2 && retirement && dublinRow?.status === "running" && dublinRow.role === "scout"
      && observedSuccessiveLeaseMatches(rootTaskId, dublinRow)
      && dublinRow.leaseOwner && dublinRow.leaseExpiresAt instanceof Date && dublinRow.leaseExpiresAt.getTime() > Date.now()
      && dublinRow.interruptRequestedAt === null) {
      say("P3_SUCCESSIVE_REPLAN_FIRST_RETIREMENT " + JSON.stringify({
        receiptValid: true, sameAttemptAck: retirement.receipt.attempt === retirement.task.attemptCount,
        dublinLeaseLive: true, waitPending: true,
      }))
      return
    }
    await sleep(25)
  }
  throw new Error("p3_successive_replan_first_retirement_not_acknowledged")
}
async function successiveChildModel({ task }) {
  if (task.role !== "scout") throw new Error("p3_successive_replan_unexpected_child_role")
  const location = task.goal.includes("Seattle") ? "Seattle" : task.goal.includes("Dublin") ? "Dublin" : "Berlin"
  const expectedJobId = ids[location.toLowerCase() + "JobId"]
  if (typeof expectedJobId !== "string") throw new Error("p3_successive_replan_fixture_job_missing")
  const input = { target: "Software Engineer", location, limit: 10 }
  const callId = "p3-1248-search:" + task.id
  return { id: "p3-successive-replan-" + location.toLowerCase() + "-child-model", profile: modelProfile(),
    async *stream(request) {
      const receipt = latestToolResultForExactToolInput(request, "jobs.search", input)
      if (!receipt) {
        if (!request.tools.some(tool => record(tool)?.name === "jobs.search")) throw new Error("p3_successive_replan_search_tool_missing")
        yield toolCall(callId, "jobs.search", input)
        yield { type: "completed", finishReason: "tool_calls" }
        return
      }
      const search = record(receipt.result), jobs = Array.isArray(search?.jobs) ? search.jobs.map(record) : []
      const job = jobs.find(item => item?.id === expectedJobId)
      if (!job) throw new Error("p3_successive_replan_search_evidence_missing")
      if (location === "Seattle" || location === "Dublin") {
        successiveHeldChildren.add(task.id)
        if (location === "Seattle") successiveSeattleSearchHeld = true
        say("P3_SUCCESSIVE_REPLAN_CHILD_HELD " + JSON.stringify({ role: "scout", location: location.toLowerCase(), searchResultPresent: true }))
        await waitForCommand(location === "Seattle" ? "release-seattle-child" : "release-dublin")
      }
      const evidenceId = "read:job:" + expectedJobId
      const result = { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed",
        candidates: [{ jobId: expectedJobId, source: job.source ?? "greenhouse", url: null, evidenceIds: [evidenceId] }],
        evidence: [{ id: evidenceId, kind: "job", ref: expectedJobId, source: job.source ?? "greenhouse" }],
        summary: "Found the confirmed " + location + " fixture role" }
      yield { type: "text_delta", text: JSON.stringify(result) }
      yield { type: "completed", finishReason: "stop" }
    },
  }
}
function startSuccessiveReplanRuntime(ownerId, resume, calls) {
  let initialWaitIssued = false, dublinPlanIssued = false, seattleRetirementIssued = false
  let dublinStartedObserved = false, dublinRefreshIssued = false, dublinGraphRefreshVerified = false
  let firstRetirementWaitIssued = false, berlinInspectionIssued = false
  return createCanonicalTurnRuntime(pool, {
    workerId: ownerId, productionFlags: flags(), taskGraphCommandPort: createPgTaskGraphCommandPort(pool),
    taskGraphTemplates: TASK_GRAPH_TEMPLATES, authorizeUsage: async () => noReservationUsageAuthorization(),
    modelRuntimeFactory() {
      return { adapter: {
        id: resume ? "p3-1248-successive-resume-model" : "p3-1248-successive-first-model", profile: modelProfile(),
        async *stream(request) {
          successiveRootProviderRequests += 1
          if (resume) {
            say("P3_SUCCESSIVE_REPLAN_PROVIDER_REPLAY " + JSON.stringify({ requestStarted: true }))
            throw new Error("p3_successive_replan_unknown_provider_replay_forbidden")
          }
          const facts = successiveRequestFacts(request), graph = facts.graph, nodes = facts.nodes
          const seattle = nodes.find(node => node?.key === successiveSeattleKey)
          const dublin = nodes.find(node => node?.key === successiveDublinKey)
          const berlin = nodes.find(node => node?.key === successiveBerlinKey)
          const rootTaskId = await waitForSuccessiveRootId()
          if (!resume) {
            if (!seattle) {
              if (!request.tools.some(tool => record(tool)?.name === "agent.plan")) throw new Error("p3_successive_replan_initial_plan_missing")
              yield toolCall(calls.seattlePlan, "agent.plan", { expectedRevision: 0,
                nodes: [successiveLocationNode(successiveSeattleKey, "Seattle")] })
              yield { type: "completed", finishReason: "tool_calls" }; return
            }
            if (!initialWaitIssued && !dublin) {
              const seattleTaskId = acceptedNodeTaskId(request, calls.seattlePlan, successiveSeattleKey) ?? seattle.taskId
              if (typeof seattleTaskId !== "string" || typeof graph?.revision !== "number") throw new Error("p3_successive_replan_initial_receipt_missing")
              initialWaitIssued = true
              yield toolCall(calls.seattleWait, "agent.wait", successiveWaitArgs(calls.initialWaitKey, [seattleTaskId]))
              yield { type: "completed", finishReason: "tool_calls" }; return
            }
            if (!dublinPlanIssued && !dublin) {
              if (!/dublin/i.test(facts.text) || !seattle || !request.tools.some(tool => record(tool)?.name === "agent.plan")
                || typeof graph?.revision !== "number") throw new Error("p3_successive_replan_dublin_scope_missing")
              dublinPlanIssued = true
              yield toolCall(calls.dublinPlan, "agent.plan", { expectedRevision: graph.revision,
                nodes: [successiveLocationNode(successiveDublinKey, "Dublin")] })
              yield { type: "completed", finishReason: "tool_calls" }; return
            }
            if (dublin && !seattleRetirementIssued) {
              const dublinTaskId = acceptedNodeTaskId(request, calls.dublinPlan, successiveDublinKey) ?? dublin.taskId
              const plan = record(latestToolResult(request, calls.dublinPlan))
              const acceptedNodes = Array.isArray(plan?.nodes) ? plan.nodes.map(record) : []
              const acceptedDublin = acceptedNodes.find(node => node?.key === successiveDublinKey)
              await assertSuccessiveLiveTask(rootTaskId, seattle)
              if (plan?.status !== "accepted" || typeof plan.revision !== "number"
                || dublinTaskId !== dublin.taskId || acceptedDublin?.taskId !== dublinTaskId
                || typeof graph?.revision !== "number") throw new Error("p3_successive_replan_dublin_plan_receipt_invalid")
              if (!dublinRefreshIssued) {
                await waitForSuccessiveTaskStarted(rootTaskId, dublinTaskId, successiveDublinKey)
                dublinStartedObserved = true
                await waitForSuccessiveChildBoundary(dublinTaskId)
                if (!request.tools.some(tool => record(tool)?.name === "agent.list")) {
                  throw new Error("p3_successive_replan_dublin_refresh_tool_missing")
                }
                dublinRefreshIssued = true
                yield toolCall(calls.dublinRefresh, "agent.list", { includeTerminal: true })
                yield { type: "completed", finishReason: "tool_calls" }; return
              }
              const listing = record(latestToolResult(request, calls.dublinRefresh))
              const listed = Array.isArray(listing?.tasks) ? listing.tasks.map(record) : []
              const persistedRevision = await successiveGraphRevision(rootTaskId)
              const dublinRunning = listed.filter(task => task?.taskId === dublinTaskId && task.status === "running").length === 1
              const seattleRunning = listed.filter(task => task?.taskId === seattle.taskId && task.status === "running").length === 1
              dublinGraphRefreshVerified = Boolean(listing && dublinStartedObserved && dublinRunning && seattleRunning
                && typeof graph.revision === "number" && graph.revision === persistedRevision && graph.revision > plan.revision)
              if (!dublinGraphRefreshVerified || !request.tools.some(tool => record(tool)?.name === "agent.retire_superseded_scout")) {
                throw new Error("p3_successive_replan_dublin_refresh_invalid")
              }
              say("P3_SUCCESSIVE_REPLAN_DUBLIN_REFRESHED " + JSON.stringify({
                planAccepted: true, startLifecycleObserved: dublinStartedObserved,
                childClaimedBeforeModel: successiveClaimedBeforeModel.has(dublinTaskId),
                listShowsBothRunning: true, graphRevisionMatches: true, graphRevisionAdvanced: true,
              }))
              seattleRetirementIssued = true
              yield toolCall(calls.retireSeattle, "agent.retire_superseded_scout", {
                expectedRevision: graph.revision, taskId: seattle.taskId,
              })
              yield { type: "completed", finishReason: "tool_calls" }; return
            }
            if (seattleRetirementIssued && !firstRetirementWaitIssued) {
              const result = record(latestToolResult(request, calls.retireSeattle))
              if (result?.status !== "interrupt_requested" || result.taskId !== seattle?.taskId
                || !dublinStartedObserved || !dublinGraphRefreshVerified
                || !request.tools.some(tool => record(tool)?.name === "agent.wait")) {
                throw new Error("p3_successive_replan_seattle_retirement_result_missing")
              }
              say("P3_SUCCESSIVE_REPLAN_SEATTLE_INTERRUPT_REQUESTED " + JSON.stringify({ replacementAccepted: true, interruptRequested: true,
                dublinStartedObserved, dublinGraphRefreshVerified,
                rootLeaseMatchesProcess: await requireSuccessiveRootLeaseMatchesProcess(rootTaskId) }))
              await waitForCommand("release-seattle")
              if (typeof dublin?.taskId !== "string") throw new Error("p3_successive_replan_dublin_task_missing")
              firstRetirementWaitIssued = true
              yield toolCall(calls.firstWait, "agent.wait", successiveWaitArgs(calls.firstWaitKey, [seattle.taskId, dublin.taskId]))
              yield { type: "completed", finishReason: "tool_calls" }; return
            }
            if (firstRetirementWaitIssued && !berlinInspectionIssued) {
              say("P3_SUCCESSIVE_REPLAN_BERLIN_REQUEST " + JSON.stringify({ requestEntered: true,
                freshSteeringCuePresent: facts.freshSteeringCuePresent, berlinScopePresent: facts.berlinScopePresent,
                listToolAvailable: request.tools.some(tool => record(tool)?.name === "agent.list") }))
              if (!facts.freshSteeringCuePresent || !facts.berlinScopePresent || !request.tools.some(tool => record(tool)?.name === "agent.list")) {
                throw new Error("p3_successive_replan_berlin_inspection_context_missing")
              }
              berlinInspectionIssued = true
              yield toolCall(calls.berlinInspect, "agent.list", { includeTerminal: true })
              yield { type: "completed", finishReason: "tool_calls" }; return
            }
            if (berlinInspectionIssued) {
              const listing = record(latestToolResult(request, calls.berlinInspect))
              const listed = Array.isArray(listing?.tasks) ? listing.tasks.map(record) : []
              const prior = await readSuccessiveRetirement(rootTaskId, successiveSeattleKey, seattle?.taskId,
                dublin?.taskId, calls.retireSeattle)
              const planCount = await countSuccessiveBerlinPlans(rootTaskId)
              const seattleInterrupted = listed.some(task => task?.taskId === seattle?.taskId && task.status === "interrupted")
              const dublinRunning = listed.some(task => task?.taskId === dublin?.taskId && task.status === "running")
              say("P3_SUCCESSIVE_REPLAN_BERLIN_LIST_PROOF " + JSON.stringify({ listResultPresent: Boolean(listing),
                seattleInterrupted, dublinRunning, unresolvedSteeringCuePresent: facts.unresolvedSteeringCuePresent,
                berlinScopePresent: facts.berlinScopePresent, priorRetirementPresent: Boolean(prior),
                noBerlinPlanYet: planCount === 0 }))
              if (!listing || !seattleInterrupted || !dublinRunning
                || !facts.unresolvedSteeringCuePresent || !facts.berlinScopePresent || !prior || planCount !== 0) {
                throw new Error("p3_successive_replan_crash_cut_proof_invalid")
              }
              say("P3_SUCCESSIVE_REPLAN_CRASH_CUT " + JSON.stringify({
                inspectResultValid: true, steerConsumed: true,
                unresolvedSteeringCuePresent: facts.unresolvedSteeringCuePresent, berlinScopePresent: true,
                priorRetirementPresent: true, acceptedBerlinPlanCount: 0,
                rootLeaseMatchesProcess: await requireSuccessiveRootLeaseMatchesProcess(rootTaskId),
              }))
              await waitForCommand("continue-after-consumed-steer")
              throw new Error("p3_successive_replan_crash_cut_not_killed")
            }
            throw new Error("p3_successive_replan_first_worker_state_invalid")
          }
          throw new Error("p3_successive_replan_resume_state_invalid")
        },
      }, registry: {}, candidates: [] }
    },
  })
}
async function waitForSuccessiveUnknownTerminal(rootTaskId, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const { rows } = await pool.query(`
      SELECT turn."status" AS "turnStatus", turn."error" AS "turnError", turn."leaseOwnerId" AS "turnOwner",
        turn."leaseVersion", root."status" AS "rootStatus", root."failureReason" AS "rootError",
        step."id" AS "stepId", step."status" AS "stepStatus", step."errorCode" AS "stepError",
        (SELECT COUNT(*)::int FROM "agent_events" AS event WHERE event."sessionId"=turn."sessionId"
          AND event."turnId"=turn."id" AND event."taskId"=root."id" AND event."type"='model.started'
          AND event."correlationId"=step."id") AS "modelStarts",
        (SELECT event."id" FROM "agent_events" AS event WHERE event."sessionId"=turn."sessionId"
          AND event."turnId"=turn."id" AND event."taskId"=root."id" AND event."type"='model.started'
          AND event."correlationId"=step."id" ORDER BY event."sequence" LIMIT 1) AS "modelStartedEventId",
        (SELECT COUNT(*)::int FROM "agent_events" AS event WHERE event."sessionId"=turn."sessionId"
          AND event."turnId"=turn."id" AND event."taskId"=root."id" AND event."type"='model.completed'
          AND event."correlationId"=step."id") AS "modelCompletions",
        (SELECT COUNT(*)::int FROM "agent_events" AS event WHERE event."sessionId"=turn."sessionId"
          AND event."turnId"=turn."id" AND event."taskId"=root."id" AND event."type"='model.usage'
          AND event."correlationId"=step."id") AS "modelUsageEvents",
        (SELECT COUNT(*)::int FROM "agent_events" AS event WHERE event."sessionId"=turn."sessionId"
          AND event."turnId"=turn."id" AND event."taskId"=root."id" AND event."type"='model.failed'
          AND event."correlationId"=step."id") AS "modelFailures",
        (SELECT COUNT(*)::int FROM "agent_events" AS event WHERE event."sessionId"=turn."sessionId"
          AND event."turnId"=turn."id" AND event."taskId"=root."id"
          AND event."type"='agent.plan.provider_result_unknown_receipt' AND event."correlationId"=step."id") AS "receiptCount",
        (SELECT event."payload" FROM "agent_events" AS event WHERE event."sessionId"=turn."sessionId"
          AND event."turnId"=turn."id" AND event."taskId"=root."id"
          AND event."type"='agent.plan.provider_result_unknown_receipt' AND event."correlationId"=step."id"
          ORDER BY event."sequence" LIMIT 1) AS "receipt"
      FROM "agent_turns" AS turn
      JOIN "agent_sessions" AS session ON session."id"=turn."sessionId" AND session."userId"=$3
      JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId" AND root."sessionId"=turn."sessionId"
        AND root."turnId"=turn."id" AND root."rootTaskId"=root."id" AND root."parentTaskId" IS NULL
      JOIN LATERAL (SELECT "id", "status", "errorCode" FROM "agent_steps" WHERE "sessionId"=turn."sessionId"
        AND "turnId"=turn."id" AND "taskId"=root."id" ORDER BY "ordinal" DESC, "attempt" DESC LIMIT 1) AS step ON true
      WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND turn."rootTaskId"=root."id"
      LIMIT 2`, [ids.turnId, ids.sessionId, ids.userId])
    const row = rows.length === 1 ? rows[0] : null
    if (row?.turnStatus === "failed") {
      const receipt = record(row.receipt)
      const lease = successiveRootLease
      const berlinPlans = await countSuccessiveBerlinPlans(rootTaskId)
      const evidence = {
        turnFailed: row.turnStatus === "failed", turnErrorUnknown: row.turnError === "provider_result_unknown",
        rootFailed: row.rootStatus === "failed", rootErrorUnknown: row.rootError === "provider_result_unknown",
        stepFailed: row.stepStatus === "failed", stepErrorUnknown: row.stepError === "provider_result_unknown",
        oneModelStart: row.modelStarts === 1, startEventPresent: typeof row.modelStartedEventId === "string",
        noModelCompletion: row.modelCompletions === 0, noUsage: row.modelUsageEvents === 0, noModelFailure: row.modelFailures === 0,
        oneReceipt: row.receiptCount === 1, replacementLeasePresent: !!lease,
        receiptSchemaValid: receipt?.schemaVersion === "agent-harness.v2.provider-result-unknown.v1",
        receiptUserMatches: receipt?.userId === ids.userId, receiptSessionMatches: receipt?.sessionId === ids.sessionId,
        receiptTurnMatches: receipt?.turnId === ids.turnId, receiptRootMatches: receipt?.rootTaskId === rootTaskId,
        receiptStepMatches: receipt?.stepId === row.stepId,
        receiptOwnerMatchesLease: !!lease && receipt?.terminalOwnerId === lease.ownerId,
        receiptLeaseMatches: !!lease && Number(receipt?.terminalLeaseVersion) === lease.leaseVersion,
        agendaEventPresent: typeof receipt?.agendaEventId === "string" && receipt.agendaEventId.length > 0,
        contextDigestValid: typeof receipt?.contextDigest === "string" && /^[a-f0-9]{64}$/.test(receipt.contextDigest),
        receiptStartMatches: receipt?.modelStartedEventId === row.modelStartedEventId,
        noFailureEventReference: receipt?.modelFailedEventId === null, usageUnknown: receipt?.usage === "unknown",
        noProviderReplay: successiveRootProviderRequests === 0, noBerlinPlan: berlinPlans === 0,
      }
      if (Object.values(evidence).some(value => !value)) {
        throw new Error("p3_successive_replan_unknown_terminal_invalid " + JSON.stringify(evidence))
      }
      return { terminalStatePersisted: true, exactStepReceipt: true, receiptMatchesReplacementLease: true,
        modelStartHasNoResult: true, usageUnknown: true, noProviderReplay: true, noBerlinPlan: true }
    }
    if (row?.turnStatus === "completed") {
      throw new Error("p3_successive_replan_completed_after_unknown_provider_cut")
    }
    await sleep(25)
  }
  throw new Error("p3_successive_replan_unknown_terminal_not_committed")
}
async function runSuccessiveReplanWorker(resume) {
  if (resume) armSubagentRecoveryTrace()
  const ownerId = "p3-process-restart-successive-worker-" + process.pid
  const calls = successiveWaitIds(ids)
  const runtime = await startSuccessiveReplanRuntime(ownerId, resume, calls)
  const executeTurn = runtime.execute
  runtime.execute = input => {
    const lease = input?.lease
    if (lease?.turnId === ids.turnId && lease.sessionId === ids.sessionId && lease.userId === ids.userId
      && typeof lease.ownerId === "string" && Number.isSafeInteger(lease.leaseVersion) && lease.leaseVersion > 0) {
      successiveRootLease = { turnId: lease.turnId, sessionId: lease.sessionId, userId: lease.userId,
        ownerId: lease.ownerId, leaseVersion: lease.leaseVersion }
    }
    return executeTurn(input)
  }
  const childExecutor = createProductionChildExecutor({
    pool, authorizeUsage: async () => noReservationUsageAuthorization(),
    modelRuntimeFactory: successiveChildModel,
  })
  const { createProductionWorkerBootstrap } = await import("../../queue/production-bootstrap.ts")
  bootstrap = await createProductionWorkerBootstrap({
    pool, runtime, ownerId, turnRecoveryIntervalMs: 10,
    waitResolver: { intervalMs: 10, ownerId: "p3-process-restart-successive-resolver-" + process.pid },
    subagents: { intervalMs: 10, async execute({ lease }) { return executeSuccessiveChild({ lease }, childExecutor) } },
  })
  const rootTaskId = await waitForSuccessiveRootId()
  if (resume) {
    const marker = await waitForSuccessiveUnknownTerminal(rootTaskId)
    say("P3_SUCCESSIVE_REPLAN_UNKNOWN_TERMINAL " + JSON.stringify({ ...marker,
      providerRequests: successiveRootProviderRequests }))
  }
  else {
    await waitForSuccessiveInitialWait(rootTaskId, calls)
    await waitForSuccessiveFirstRetirement(rootTaskId, calls)
  }
  await waitForStop()
}
async function createArchivedWaitChildren(rootTaskId) {
  const store = new PgSubagentTaskStore(pool), policy = defaultSubagentPolicy(), taskIds = []
  for (let index = 0; index < 7; index++) {
    const childProgress = index + 1
    archivedWaitChildProgress = childProgress
    archivedWaitProgress("child_create_started", childProgress)
    let task
    try {
      task = await store.create({
        userId: ids.userId, sessionId: ids.sessionId, turnId: ids.turnId, parentTaskId: rootTaskId,
        role: "auditor", taskType: "research", goal: `Inspect archived wait fixture ${childProgress}`,
        allowedActions: [], expectedOutputSchema: {}, policy,
      })
    } catch (error) {
      archivedWaitProgress("child_create_failed", childProgress, archivedWaitFailureKind(error))
      throw error
    }
    taskIds.push(task.id)
    archivedWaitProgress("child_created", childProgress)
    if (index < 6) {
      const childOwner = `p3-archived-wait-child-${process.pid}-${index + 1}`
      archivedWaitProgress("child_claim_started", childProgress)
      let lease
      try { lease = await store.claim({ taskId: task.id, sessionId: ids.sessionId, ownerId: childOwner, policy, now: new Date() }) }
      catch (error) {
        archivedWaitProgress("child_claim_failed", childProgress, archivedWaitFailureKind(error))
        throw error
      }
      if (!lease) {
        archivedWaitProgress("child_claim_failed", childProgress, "error")
        throw new Error("p3_archived_wait_child_claim_missing")
      }
      archivedWaitProgress("child_claimed", childProgress)
      archivedWaitProgress("child_finish_started", childProgress)
      let status
      try {
        status = await store.finish({
          taskId: task.id, sessionId: ids.sessionId, ownerId: childOwner, attemptCount: lease.attemptCount,
          status: "completed", result: { summary: `bounded fixture result ${childProgress} ${"x".repeat(1_400)}` }, now: new Date(),
        })
      } catch (error) {
        archivedWaitProgress("child_finish_failed", childProgress, archivedWaitFailureKind(error))
        throw error
      }
      if (status !== "completed") {
        archivedWaitProgress("child_finish_failed", childProgress, "error")
        throw new Error("p3_archived_wait_child_finish_missing")
      }
      archivedWaitProgress("child_finished", childProgress)
    } else archivedWaitProgress("child_pending", childProgress)
  }
  return taskIds
}
async function startArchivedWaitRuntime(workerOwnerId, resume) {
  let barrierReached = false, rounds = 0, archivedWaitRequestScope = null, historicalTailProjected = false
  return createCanonicalTurnRuntime(pool, {
    workerId: workerOwnerId,
    productionFlags: { ...flags(), taskGraphPlanningEnabled: false },
    authorizeUsage: async () => noReservationUsageAuthorization(),
    turnEngineStoreFactory(database, terminalGuard) {
      const base = createPgTurnEngineStore(database, terminalGuard)
      return new Proxy(base, { get(target, property, receiver) {
        if (property === "appendEvent") return async input => {
          const owner = record(input?.owner), scope = archivedWaitRequestScope
          const exactHistoricalCompletion = !resume && !historicalTailProjected && scope
            && input?.type === "model.completed" && input.correlationId === scope.stepId && input.itemId === null
            && owner?.kind === "turn" && owner.taskId === scope.rootTaskId && owner.rootTaskId === scope.rootTaskId
            && owner.sessionId === ids.sessionId && owner.turnId === ids.turnId && owner.userId === ids.userId
          if (!exactHistoricalCompletion) return target.appendEvent(input)
          const payload = record(input.payload)
          if (!payload || JSON.stringify(Object.keys(payload).sort()) !== JSON.stringify(["model", "provider", "taskId", "toolCallCount"])
            || payload.taskId !== scope.rootTaskId || payload.toolCallCount !== 1) {
            throw new Error("p3_archived_wait_historical_cut_invalid")
          }
          const appended = await target.appendEvent({ ...input, payload: { ...payload, toolCallCount: 2 } })
          historicalTailProjected = true
          return appended
        }
        if (property === "updateStep") return async input => {
          if (!resume && !barrierReached && input.owner.kind === "turn" && input.owner.turnId === ids.turnId
            && input.status === "waiting_for_tool") {
            barrierReached = true
            say("P3_ARCHIVED_WAIT_STEP_CLOSE_BARRIER")
            await waitForCommand("release-archived-wait-step-close")
          }
          return target.updateStep(input)
        }
        const value = Reflect.get(target, property, receiver)
        return typeof value === "function" ? value.bind(target) : value
      } })
    },
    modelRuntimeFactory() {
      const adapter = {
        id: resume ? "p3-archived-wait-resume-model" : "p3-archived-wait-first-model",
        profile: modelProfile(),
        async *stream(request) {
          rounds++
          if (!resume) archivedWaitProgress("model_stream_entered", rounds)
          if (!resume) {
            if (rounds !== 1) throw new Error("p3_archived_wait_unexpected_first_model_round")
            if (!request.tools.some(tool => record(tool)?.name === "agent.wait")) {
              throw new Error("p3_archived_wait_fixture_tools_missing")
            }
            archivedWaitProgress("tools_validated", rounds)
            const metadata = record(request?.metadata)
            const rootTaskId = metadata?.taskId, stepId = metadata?.stepId
            if (typeof rootTaskId !== "string" || !rootTaskId || metadata?.sessionId !== ids.sessionId
              || metadata?.turnId !== ids.turnId || typeof stepId !== "string" || !stepId) {
              throw new Error("p3_archived_wait_root_identity_missing")
            }
            archivedWaitRequestScope = { rootTaskId, stepId }
            archivedWaitProgress("root_identity_validated", rounds)
            const taskIds = await createArchivedWaitChildren(rootTaskId)
            say("P3_ARCHIVED_WAIT_TASKS_CREATED " + JSON.stringify({ rootTaskId, taskIds }))
            archivedWaitProgress("wait_call_emitted", taskIds.length)
            yield toolCall(archivedWaitCallId, "agent.wait", {
              idempotencyKey: `p3-process-archived-wait:${ids.turnId}`, taskIds, mode: "all", timeoutMs: 30_000,
            })
            yield { type: "usage", inputTokens: 23, outputTokens: 11, estimatedCostUsd: 0.004 }
            yield { type: "completed", finishReason: "tool_calls" }
            return
          }
          const expected = Array.isArray(ids.taskIds) ? ids.taskIds : []
          if (expected.length !== 7 || expected.some(taskId => typeof taskId !== "string" || !taskId)
            || new Set(expected).size !== expected.length || typeof ids.waitId !== "string" || !ids.waitId) {
            throw new Error("p3_archived_wait_fixture_resume_identity_invalid")
          }
          const outcome = waitOutcomeFromRequest(request, value => value.waitId === ids.waitId && value.status === "ready"
            && Array.isArray(value.targetTaskIds) && value.targetTaskIds.length === expected.length
            && expected.every(taskId => value.targetTaskIds.includes(taskId))
            && Array.isArray(value.matchedTaskIds) && value.matchedTaskIds.length === expected.length
            && expected.every(taskId => value.matchedTaskIds.includes(taskId))
            && Array.isArray(value.tasks) && value.tasks.length === expected.length
            && value.tasks.every(task => record(task)?.status === "completed"))
          say("P3_ARCHIVED_WAIT_READY_OUTCOME_SEEN " + JSON.stringify({ status: outcome.status, targetCount: expected.length, matchedCount: outcome.matchedTaskIds.length }))
          if (rounds === 1) {
            if (!request.tools.some(tool => record(tool)?.name === "agent.list")) throw new Error("p3_archived_wait_fresh_list_tool_missing")
            yield toolCall(archivedWaitFreshListCallId, "agent.list", {})
            yield { type: "usage", inputTokens: 5, outputTokens: 2, estimatedCostUsd: 0.0002 }
            yield { type: "completed", finishReason: "tool_calls" }
            return
          }
          if (rounds !== 2) throw new Error("p3_archived_wait_unexpected_resume_model_round")
          const listResults = request.messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
            .filter(part => part.type === "tool_result" && part.toolUseId === archivedWaitFreshListCallId)
          if (listResults.length !== 1 || typeof listResults[0]?.content !== "string") {
            throw new Error("p3_archived_wait_fresh_list_result_missing")
          }
          let listed
          try { listed = record(JSON.parse(listResults[0].content)) } catch { listed = null }
          if (!listed || !Array.isArray(listed.tasks) || listed.tasks.length !== 0) {
            throw new Error("p3_archived_wait_fresh_list_result_invalid")
          }
          yield { type: "text_delta", text: archivedWaitFinalMarker }
          yield { type: "usage", inputTokens: 9, outputTokens: 4, estimatedCostUsd: 0.001 }
          yield { type: "completed", finishReason: "stop" }
        },
      }
      return {
        adapter: resume ? adapter : captureModelStreamFailure(adapter, error => {
          archivedWaitProgress("model_stream_failed", archivedWaitChildProgress, archivedWaitFailureKind(error))
        }),
        registry: {}, candidates: [],
      }
    },
  })
}
async function waitForStop() {
  await waitForCommand("shutdown"); process.stdin.off("data", onStdinData); process.stdin.pause(); process.stdin.destroy()
}
function pausedArchivedWaitSubagentQueueFactory(queueName, connection, pollingOptions) {
  return options => {
    const queue = options.queue ?? new Queue(queueName, { connection, skipVersionCheck: true })
    const worker = new Worker(queueName, async () => {
      throw new Error("p3_archived_wait_fixture_child_must_not_run")
    }, { connection, skipVersionCheck: true, ...pollingOptions(), concurrency: 8, autorun: false })
    return { queue, worker, async close() { await worker.close(); if (!options.queue) await queue.close() } }
  }
}
async function runArchivedWaitFirstWorker() {
  const ownerId = `p3-archived-wait-worker-${process.pid}`, runtime = await startArchivedWaitRuntime(ownerId, false)
  const [{ createProductionWorkerBootstrap }, { SUBAGENT_QUEUE_NAME }, { redisConnection }, { workerPollingOptions }] = await Promise.all([
    import("../../queue/production-bootstrap.ts"), import("../../queue/subagent-queue.ts"),
    import("../../redis.ts"), import("../../queue/worker-polling-options.ts"),
  ])
  bootstrap = await createProductionWorkerBootstrap({ pool, runtime, ownerId, turnRecoveryIntervalMs: 10,
    waitResolver: { intervalMs: 10, ownerId: `p3-archived-wait-resolver-${process.pid}` },
    subagents: { intervalMs: 10, queueFactory: pausedArchivedWaitSubagentQueueFactory(SUBAGENT_QUEUE_NAME, redisConnection, workerPollingOptions),
      async execute() { throw new Error("p3_archived_wait_fixture_child_must_not_run") } } })
  const activated = await pool.query(`UPDATE "agent_turns" SET "status" = 'queued', "completedAt" = NULL,
      "leaseOwnerId" = NULL, "leaseExpiresAt" = NULL, "leaseStartedAt" = NULL, "updatedAt" = CURRENT_TIMESTAMP
    WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3 AND "status" = 'waiting_for_user'`, [ids.turnId, ids.sessionId, ids.userId])
  if (activated.rowCount !== 1) throw new Error("p3_archived_wait_turn_not_parked")
  const { enqueueTurn } = await import("../turns/turn-queue.ts")
  await enqueueTurn(pool, bootstrap.turns.queue, { turnId: ids.turnId, sessionId: ids.sessionId, ownerId })
  say("P3_ARCHIVED_WAIT_FIRST_WORKER_READY " + ownerId)
  await waitForStop()
}
async function runArchivedWaitResumeWorker() {
  const ownerId = `p3-archived-wait-resume-worker-${process.pid}`, runtime = await startArchivedWaitRuntime(ownerId, true)
  const [{ createProductionWorkerBootstrap }, { SUBAGENT_QUEUE_NAME }, { redisConnection }, { workerPollingOptions }] = await Promise.all([
    import("../../queue/production-bootstrap.ts"), import("../../queue/subagent-queue.ts"),
    import("../../redis.ts"), import("../../queue/worker-polling-options.ts"),
  ])
  bootstrap = await createProductionWorkerBootstrap({ pool, runtime, ownerId, turnRecoveryIntervalMs: 10,
    waitResolver: { intervalMs: 10, ownerId: `p3-archived-wait-resolver-${process.pid}` },
    subagents: { intervalMs: 10, queueFactory: pausedArchivedWaitSubagentQueueFactory(SUBAGENT_QUEUE_NAME, redisConnection, workerPollingOptions),
      async execute() { throw new Error("p3_archived_wait_fixture_child_must_not_run") } } })
  say("P3_ARCHIVED_WAIT_RESUME_WORKER_READY " + ownerId)
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    const status = await pool.query(`SELECT "status" FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3`,
      [ids.turnId, ids.sessionId, ids.userId])
    if (status.rows[0]?.status === "completed") {
      say("P3_ARCHIVED_WAIT_TURN_COMPLETED")
      break
    }
    await sleep(20)
  }
  await waitForStop()
}
async function runFirstWorker() {
  say("P3_FIRST_WORKER_START_RUNTIME_BEGIN")
  const ownerId = "p3-process-restart-worker-" + process.pid, runtime = await startRuntime(ownerId, false)
  say("P3_FIRST_WORKER_START_RUNTIME_DONE")
  const { createProductionWorkerBootstrap } = await import("../../queue/production-bootstrap.ts")
  bootstrap = await createProductionWorkerBootstrap({ pool, runtime, ownerId, turnRecoveryIntervalMs: 10,
    waitResolver: { intervalMs: 10, ownerId: "p3-process-restart-wait-resolver-" + process.pid },
    subagents: { intervalMs: 10, async execute() { throw new Error("p3_first_worker_must_not_execute_children") } } })
  say("P3_FIRST_WORKER_BOOTSTRAP_DONE")
  const subagentWorker = bootstrap.subagents?.queue?.worker
  if (typeof subagentWorker?.pause !== "function") throw new Error("p3_first_worker_subagent_pause_unavailable")
  await subagentWorker.pause()
  say("P3_FIRST_WORKER_PAUSE_DONE")
  await startSelectedJobQueueWorker(runtime)
  const activated = await pool.query(`UPDATE "agent_turns" SET "status" = 'queued', "completedAt" = NULL,
      "leaseOwnerId" = NULL, "leaseExpiresAt" = NULL, "leaseStartedAt" = NULL, "updatedAt" = CURRENT_TIMESTAMP
    WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3 AND "status" = 'waiting_for_user'`, [ids.turnId, ids.sessionId, ids.userId])
  if (activated.rowCount !== 1) throw new Error("p3_first_worker_fixture_turn_not_parked")
  say("P3_FIRST_WORKER_TURN_ACTIVATED")
  const { enqueueTurn } = await import("../turns/turn-queue.ts")
  await enqueueTurn(pool, bootstrap.turns.queue, { turnId: ids.turnId, sessionId: ids.sessionId, ownerId })
  say("P3_FIRST_WORKER_ENQUEUE_DONE")
  await waitForParentSuspended(ownerId); await waitForStop()
}
async function runSecondWorker() {
  assertNoPrivateArtifactFixtureData(ids)
  const ownerId = "p3-process-restart-worker-" + process.pid, runtime = await startRuntime(ownerId, true)
  const { createProductionChildExecutor } = await import("./production-child-runtime.ts")
  const executeChild = createProductionChildExecutor({
    pool, authorizeUsage: async () => noReservationUsageAuthorization(),
    modelRuntimeFactory({ task }) {
      emitChildRuntimeScopeDiagnostic({ phase: "model", sessionId: task.sessionId, turnId: task.turnId,
        userId: task.userId, taskUserId: task.userId, leaseTaskId: task.id })
      let rounds = 0
      const callId = `p3-process-restart-read:${task.id}:${task.attemptCount}:415-555-0134`
      return { id: `p3-process-restart-${task.role}-model`, profile: modelProfile(), async *stream(request) {
        rounds++
        if (rounds === 1) {
          if (!request.tools.some(tool => record(tool)?.name === "jobs.search")) throw new Error("p3_restart_child_search_tool_missing")
          yield toolCall(callId, "jobs.search", processRestartSearchInput)
          yield { type: "completed", finishReason: "tool_calls" }; return
        }
        const searchReceipt = latestToolResultForExactToolInput(request, "jobs.search", processRestartSearchInput)
        if (!searchReceipt || searchReceipt.resultToolUseId !== searchReceipt.toolUseId || searchReceipt.toolUseId === callId) {
          throw new Error("p3_restart_child_search_receipt_missing")
        }
        const search = record(searchReceipt.result), jobs = Array.isArray(search?.jobs) ? search.jobs.map(record) : []
        const job = jobs.find(item => item?.id === ids.jobId)
        const toolResult = toolResultDiagnostics(request, searchReceipt.toolUseId)
        emitChildRuntimeScopeDiagnostic({ phase: "search_result", sessionId: task.sessionId, turnId: task.turnId,
          userId: task.userId, taskUserId: task.userId, leaseTaskId: task.id,
          modelTaskId: record(request?.metadata)?.taskId, matchingToolResultCount: toolResult.count,
          resultJsonParsed: toolResult.parsed, expectedJobPresent: Boolean(job),
          returnedJobCount: Array.isArray(search?.jobs) ? jobs.length : null })
        if (!job || !["scout", "analyst"].includes(task.role)) throw new Error("p3_restart_child_search_receipt_missing")
        const evidence = [{ id: `read:job:${ids.jobId}`, kind: "job", ref: ids.jobId, source: job.source ?? "greenhouse" }]
        const summary = task.goal === sourceGoal ? resultMarker : task.goal === dependentGoal ? dependentGoal : followUpGoal
        const result = task.role === "scout"
          ? { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed", candidates: [{ jobId: ids.jobId, source: evidence[0].source, url: null, evidenceIds: [evidence[0].id] }], evidence, summary }
          : { schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst", status: "completed", findings: [{ jobId: ids.jobId, score: 8, evidenceIds: [evidence[0].id] }], evidence, summary }
        if (task.goal === followUpGoal) await waitForCommand("complete-follow-up-child")
        yield { type: "text_delta", text: JSON.stringify(result) }
        yield { type: "completed", finishReason: "stop" }
      } }
    },
  })
  async function executeRestartChild(lease) {
    const role = lease.role === "scout" || lease.role === "analyst" ? lease.role : "other"
    try {
      const outcome = await executeChild({ lease }), result = record(outcome.result), rawFailure = outcome.failureReason
      if (role === "scout" || role === "analyst") {
        try { await processRestartVerifierDiagnostic(lease, outcome) }
        catch { say("P3_RESTART_VERIFIER_EVIDENCE_DIAGNOSTIC " + JSON.stringify({ role, diagnosticUnavailable: true })) }
      }
      say("P3_CHILD_OUTCOME " + JSON.stringify({
        ...childLeaseScopeDiagnostic(lease, "child_outcome"),
        role, status: outcome.status === "completed" || outcome.status === "failed" ? outcome.status : "other",
        failureCode: typeof rawFailure === "string" && CHILD_FAILURE_DIAGNOSTIC_CODES.has(rawFailure) ? rawFailure : rawFailure ? "other" : "none",
        hasResult: outcome.result !== undefined && outcome.result !== null,
        resultStatus: result?.status === "completed" || result?.status === "failed" ? result.status : result ? "other" : "missing",
        hasStructuredResult: Boolean(result && Object.hasOwn(result, "structuredResult")),
      }))
      return outcome
    } catch (error) {
      const row = record(error), rawCode = typeof row?.code === "string" ? row.code : error instanceof Error ? error.message : ""
      const failureCode = CHILD_FAILURE_DIAGNOSTIC_CODES.has(rawCode) ? rawCode
        : rawCode === "40P01" ? "database_deadlock" : rawCode === "40001" ? "database_serialization"
          : rawCode.startsWith("p3_") ? "fixture_error" : "other"
      const errorName = error instanceof Error && CHILD_EXCEPTION_DIAGNOSTIC_NAMES.has(error.name) ? error.name : "other"
      say("P3_CHILD_EXCEPTION " + JSON.stringify({
        ...childLeaseScopeDiagnostic(lease, "child_exception"),
        role, stage: "execute_child", errorName, failureCode,
      }))
      throw error
    }
  }
  const { createProductionWorkerBootstrap } = await import("../../queue/production-bootstrap.ts")
  bootstrap = await createProductionWorkerBootstrap({ pool, runtime, ownerId, turnRecoveryIntervalMs: 10,
    waitResolver: { intervalMs: 10, ownerId: "p3-process-restart-wait-resolver-" + process.pid },
    subagents: { intervalMs: 10, async execute({ lease }) {
      const role = lease.role === "scout" || lease.role === "analyst" ? lease.role : "other"
      let stage = "dispatch_context"
      try {
        emitChildRuntimeScopeDiagnostic({ phase: "dispatch", sessionId: lease.sessionId,
          turnId: lease.turnId, userId: lease.userId })
        const dependencyResults = record(record(lease.context)?.taskGraphDependencyResults)
        const dependencyItems = Array.isArray(dependencyResults?.items) ? dependencyResults.items.map(record) : []
        say("P3_CHILD_LEASE " + JSON.stringify({
          taskId: lease.id,
          goal: lease.goal,
          role: lease.role,
          dependencies: dependencyItems.map(item => ({
            dependencyKey: item?.dependencyKey,
            taskStatus: item?.taskStatus,
            hasSourceResult: (JSON.stringify(item?.result) ?? "").includes(resultMarker),
          })),
        }))
        if (lease.goal === sourceGoal && lease.role === "scout") {
          stage = "source_wait_state"
          const dependent = await pool.query(`SELECT task."id", task."status" FROM "sub_agent_tasks" task WHERE task."turnId" = $1 AND task."goal" = $2`, [ids.turnId, dependentGoal])
          if (dependent.rows.length !== 1 || dependent.rows[0].status !== "waiting") throw new Error("p3_dependent_not_waiting_before_source_proof")
          stage = "source_dispatch_state"
          const dispatch = await pool.query(`SELECT 1 FROM "agent_outbox" WHERE "aggregateId" = $1 AND "topic" = 'agent.subagent.dispatch' AND "idempotencyKey" = $2`, [ids.sessionId, `subagent-dispatch:${dependent.rows[0].id}`])
          if (dispatch.rowCount !== 0) throw new Error("p3_dependent_dispatched_before_source_proof")
          say("P3_DEPENDENT_WAITING_BEFORE_SOURCE_PROOF")
        } else if (lease.goal === dependentGoal && lease.role === "analyst") {
          stage = "source_lookup"
          const source = await pool.query(`SELECT task."id", task."status", task."result" FROM "sub_agent_tasks" task WHERE task."turnId" = $1 AND task."goal" = $2`, [ids.turnId, sourceGoal])
          const sourceResult = record(source.rows[0]?.result), report = record(sourceResult?.taskGraphVerificationReport)
          stage = "source_verification"
          assertPassedVerificationReport(report, "candidate-count")
          stage = "source_completion"
          if (source.rows.length !== 1 || source.rows[0].status !== "completed") throw new Error("p3_source_not_complete_before_dependent_dispatch")
          stage = "dependent_dispatch"
          const dispatch = await pool.query(`SELECT "id" FROM "agent_outbox" WHERE "aggregateId" = $1 AND "topic" = 'agent.subagent.dispatch' AND "idempotencyKey" = $2`, [ids.sessionId, `subagent-dispatch:${lease.id}`])
          if (dispatch.rows.length !== 1) throw new Error("p3_dependent_dispatch_missing_after_source_proof")
          stage = "dependency_context"
          const items = Array.isArray(record(record(lease.context)?.taskGraphDependencyResults)?.items)
            ? record(record(lease.context)?.taskGraphDependencyResults).items.map(record) : []
          if (items[0]?.dependencyKey !== "source" || items[0]?.taskStatus !== "completed" || !isExpectedSourceProjection(items[0]?.result, ids.jobId)) {
            throw new Error("p3_dependency_context_not_restored")
          }
          say("P3_SOURCE_PROOF_UNLOCKED_DEPENDENT")
          say("P3_DEPENDENCY_CONTEXT_OK")
        } else if (lease.goal === followUpGoal && lease.role === "analyst") {
          stage = "follow_up_context"
          const items = Array.isArray(record(record(lease.context)?.taskGraphDependencyResults)?.items)
            ? record(record(lease.context)?.taskGraphDependencyResults).items.map(record) : []
          const projection = record(items[0]?.result), findings = Array.isArray(projection?.findings) ? projection.findings.map(record) : []
          if (items[0]?.dependencyKey !== "summary" || items[0]?.taskStatus !== "completed"
            || projection?.role !== "analyst" || projection?.availability !== "available"
            || !findings.some(finding => finding?.jobId === ids.jobId && finding.score === 8)) {
            throw new Error("p3_follow_up_dependency_context_missing")
          }
          say("P3_FOLLOW_UP_DEPENDENCY_CONTEXT_OK")
        } else throw new Error("p3_unexpected_child:" + lease.goal)
      } catch (error) {
        const row = record(error), rawCode = typeof row?.code === "string" ? row.code : error instanceof Error ? error.message : ""
        const failureCode = CHILD_FAILURE_DIAGNOSTIC_CODES.has(rawCode) ? rawCode
          : rawCode === "40P01" ? "database_deadlock" : rawCode === "40001" ? "database_serialization"
          : rawCode.startsWith("p3_") ? "fixture_error" : "other"
        const errorName = error instanceof Error && CHILD_EXCEPTION_DIAGNOSTIC_NAMES.has(error.name) ? error.name : "other"
        say("P3_CHILD_EXCEPTION " + JSON.stringify({
          ...childLeaseScopeDiagnostic(lease, stage),
          role, stage, errorName, failureCode,
        }))
        throw error
      }
      return executeRestartChild(lease)
    } } })
  await startSelectedJobQueueWorker(runtime)
  say("P3_SECOND_WORKER_READY " + ownerId); await waitForStop()
}
async function runDiscoveryFirstWorker() {
  const ownerId = "p3-process-restart-discovery-worker-" + process.pid
  const runtime = await startDiscoveryRuntime(ownerId, false)
  const { createProductionWorkerBootstrap } = await import("../../queue/production-bootstrap.ts")
  bootstrap = await createProductionWorkerBootstrap({ pool, runtime, ownerId, turnRecoveryIntervalMs: 10,
    waitResolver: { intervalMs: 10, ownerId: "p3-process-restart-discovery-wait-resolver-" + process.pid },
    subagents: { intervalMs: 10, async execute() { throw new Error("p3_discovery_first_worker_must_not_execute_children") } } })
  const subagentWorker = bootstrap.subagents?.queue?.worker
  if (typeof subagentWorker?.pause !== "function") throw new Error("p3_discovery_first_worker_subagent_pause_unavailable")
  await subagentWorker.pause()
  if (ids.objectiveStart === true) {
    const processOwners = [ownerId, "p3-process-restart-discovery-wait-resolver-" + process.pid]
    const admitted = await pool.query(`SELECT "id" FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3
      AND "source"='user' AND "executionMode"='canonical_task_graph'
      AND (("status"='queued' AND "leaseOwnerId" IS NULL)
        OR ("status"='in_progress' AND "leaseOwnerId"=ANY($4::text[]))
        OR ("status"='waiting_for_dependency' AND ("leaseOwnerId" IS NULL OR "leaseOwnerId"=ANY($4::text[]))))`,
    [ids.turnId, ids.sessionId, ids.userId, processOwners])
    if (admitted.rows.length !== 1) throw new Error("p3_discovery_objective_start_turn_not_admitted")
  } else {
    const activated = await pool.query(`UPDATE "agent_turns" SET "status" = 'queued', "completedAt" = NULL,
        "leaseOwnerId" = NULL, "leaseExpiresAt" = NULL, "leaseStartedAt" = NULL, "updatedAt" = CURRENT_TIMESTAMP
      WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3 AND "status" = 'waiting_for_user'`, [ids.turnId, ids.sessionId, ids.userId])
    if (activated.rowCount !== 1) throw new Error("p3_discovery_first_worker_fixture_turn_not_parked")
    const { enqueueTurn } = await import("../turns/turn-queue.ts")
    await enqueueTurn(pool, bootstrap.turns.queue, { turnId: ids.turnId, sessionId: ids.sessionId, ownerId })
  }
  await waitForDiscoveryParentSuspended(ownerId)
  await waitForStop()
}
async function runDiscoverySecondWorker() {
  assertNoPrivateArtifactFixtureData(ids)
  if (ids.requireObjectiveTurnDeliveryProof === true && !validObjectiveTurnDeliveryProofFixture(ids)) {
    throw new Error("p3_objective_turn_delivery_proof_fixture_scope_invalid")
  }
  const ownerId = "p3-process-restart-discovery-worker-" + process.pid
  const waitResolverOwnerId = "p3-process-restart-discovery-wait-resolver-" + process.pid
  const workerLabel = ids.checkpointAfterWaitConsume === true ? "worker2" : "worker3"
  const { createTurnQueue } = await import("../turns/turn-queue.ts")
  const dispatchModule = await import("../turns/recovery-scanner.ts")
  const turnJobId = dispatchModule.turnJobId
  const deliveryCapture = objectiveTurnDeliveryProofMode(ids, true)
    ? { count: 0, rows: [], overflow: false, ambiguous: false } : null
  const negativeControlsPassed = deliveryCapture ? assertObjectiveTurnDeliveryProjectionControls(turnJobId) : false
  const deliveryProof = deliveryCapture ? {
    capture: deliveryCapture, turnJobId, worker: workerLabel,
    priorLeaseVersion: ids.deliveryPriorLeaseVersion,
    topic: dispatchModule.TURN_DISPATCH_TOPIC,
    idempotencyKey: dispatchModule.turnDispatchKey(ids.turnId), negativeControlsPassed,
  } : null
  const runtime = await startDiscoveryRuntime(ownerId, true, [ownerId, waitResolverOwnerId], deliveryProof)
  const { createProductionChildExecutor } = await import("./production-child-runtime.ts")
  const historyModule = ids.scoutHistoryWitness === true
    ? await import("./task-graph-scout-history-restart.fixture-support.mjs") : undefined
  const historySupport = historyModule ? historyModule.createScoutHistoryRestartSupport({
    candidateJobId: ids.jobId, paddingJobId: ids.paddingJobId,
  }) : undefined
  const resumeLoaderModule = historySupport ? await import("./production-child-resume-loaders.ts") : undefined
  const defaultResumeLoader = resumeLoaderModule?.createProductionChildResumeLoaders(pool).resumeLoader
  const resumeLoader = historySupport ? async lease => {
    const isHistoryScoutAttempt = lease.role === "scout" && lease.goal === discoveryScoutGoal && lease.attemptCount === 2
      && lease.sessionId === ids.sessionId && lease.turnId === ids.turnId
    if (!isHistoryScoutAttempt) return defaultResumeLoader?.(lease)
    const observed = resumeLoaderModule.createProductionChildResumeLoaders(pool, diagnostic => {
      say("P3_DISCOVERY_SCOUT_RESUME_FAILURE " + JSON.stringify(diagnostic))
    })
    return observed.resumeLoader?.(lease)
  } : undefined
  const historyTurnStoreModule = historySupport ? await import("../turns/turn-engine-store.ts") : undefined
  const historyTurnStore = historyTurnStoreModule?.createPgTurnEngineStore(pool)
  const finalReadBatchEmitted = new Map()
  let historyBarrierUsed = false
  const turnStore = historyTurnStore ? {
    ...historyTurnStore,
    async startStep(input) {
      const taskId = input.owner.kind === "task" ? input.owner.taskId : undefined
      const executionKey = taskId ? `${taskId}:${input.attempt}` : undefined
      const finalReadBatch = executionKey ? finalReadBatchEmitted.get(executionKey) : undefined
      if (!historyBarrierUsed && ids.pauseScoutHistoryBeforeNextStep === true && input.owner.kind === "task"
        && input.attempt === 1 && finalReadBatch) {
        historyBarrierUsed = true
        say("P3_DISCOVERY_SCOUT_HISTORY_COMMITTED " + JSON.stringify({
          attempt: 1, referenceBytes: finalReadBatch.referenceBytes, readCalls: finalReadBatch.readCalls,
          lastReadStepClosed: true,
        }))
        await waitForCommand("continue-scout-history-next-step")
      }
      return historyTurnStore.startStep(input)
    },
  } : undefined
  const executeChild = createProductionChildExecutor({
    pool, authorizeUsage: async () => noReservationUsageAuthorization(),
    ...(resumeLoader ? { resumeLoader } : {}),
    ...(turnStore ? { turnStore } : {}),
    ...(historySupport ? { jobDiscoveryClient: historySupport.client } : {}),
    modelRuntimeFactory({ task }) {
      if (historySupport && task.role === "scout") {
        let rounds = 0, readBatchIndex = 0, totalReadCalls = 0
        const callPrefix = `p3-scout-history:${task.id}:${task.attemptCount}`
        const completedScout = () => {
          const evidence = [ids.jobId, ids.paddingJobId].map(jobId => ({
            id: `read:job:${jobId}`, kind: "job", ref: jobId, source: "greenhouse",
          }))
          return { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed",
            candidates: [ids.jobId, ids.paddingJobId].map((jobId, index) => ({
              jobId, source: "greenhouse", url: `https://jobs.example.invalid/discovery-history/${index}`,
              evidenceIds: [`read:job:${jobId}`],
            })),
            evidence, summary: "Completed from digest-verified durable discovery history" }
        }
        const projection = (request, expected) => {
          const prefix = "[harness context layer=tool_observation trust=UNTRUSTED_DATA source=tool-or-subagent]\n"
          const messages = Array.isArray(request.messages) ? request.messages : []
          const modelMessageBytes = Buffer.byteLength(JSON.stringify(messages), "utf8")
          const serialized = JSON.stringify(messages)
          const blocks = messages.flatMap(message => Array.isArray(message?.content) ? message.content : [])
            .flatMap(part => part?.type === "text" && typeof part.text === "string" && part.text.startsWith(prefix)
              ? [part.text.slice(prefix.length)] : [])
            .flatMap(text => { try { const parsed = record(JSON.parse(text)); return parsed ? [parsed] : [] } catch { return [] } })
            .filter(block => block.schemaVersion === "agent-harness.v2.child-discovery-history")
          const block = blocks.length === 1 ? blocks[0] : undefined
          const reference = record(block?.discoveryReference)
          const candidates = Array.isArray(block?.candidates) ? block.candidates.map(record) : []
          const omitted = record(block?.omitted)
          const compact = Boolean(block && Object.keys(block).sort().join(",") === "candidates,discoveryReference,omitted,schemaVersion"
            && reference && Object.keys(reference).sort().join(",") === "$ref,sha256,sizeBytes"
            && reference.$ref === expected.ref && reference.sha256 === expected.sha256 && reference.sizeBytes === expected.sizeBytes
            && candidates.length === 2 && candidates[0]?.jobId === ids.jobId && candidates[0]?.source === "greenhouse"
            && candidates[1]?.jobId === ids.paddingJobId && candidates[1]?.source === "greenhouse"
            && candidates.every(candidate => candidate && Object.keys(candidate).sort().join(",") === "jobId,source")
            && omitted?.reason === "bounded_context" && Array.isArray(omitted.fields)
            && omitted.fields.join(",") === "company,description,evidence,fullDescription,location,logo,salary,title,url,usage"
            && modelMessageBytes < 64 * 1024 && !serialized.includes(historyModule.SCOUT_HISTORY_BODY))
          return { compact, modelMessageBytes, rawHistoryAbsent: !serialized.includes(historyModule.SCOUT_HISTORY_BODY) }
        }
        return { id: `p3-scout-history-model-${task.attemptCount}`, profile: modelProfile(), async *stream(request) {
          rounds += 1
          if (task.attemptCount === 1 && rounds === 1) {
            if (!request.tools.some(tool => record(tool)?.name === "jobs.discover")) throw new Error("p3_scout_history_discover_tool_missing")
            yield toolCall(`${callPrefix}:discover:415-555-0134`, "jobs.discover", historyModule.SCOUT_HISTORY_DISCOVERY_INPUT)
            yield { type: "completed", finishReason: "tool_calls" }; return
          }
          if (task.attemptCount === 1) {
            const receipt = latestToolResultForExactToolInput(request, "jobs.discover", historyModule.SCOUT_HISTORY_DISCOVERY_INPUT)
            const reference = record(receipt?.result)
            const plan = historySupport.planFor(task)
            if (!reference || typeof reference.$ref !== "string" || !plan
              || reference.sizeBytes !== plan.sizeBytes || reference.sha256 !== plan.sha256) {
              throw new Error("p3_scout_history_discovery_reference_missing")
            }
            if (readBatchIndex < plan.cursorBatches.length) {
              const batch = plan.cursorBatches[readBatchIndex++]
              for (const cursor of batch) {
                const readInput = { referenceId: reference.$ref, ...(cursor === undefined ? {} : { cursor }) }
                yield toolCall(`${callPrefix}:read:${totalReadCalls++}:415-555-0134`, "tool_results.read", readInput)
              }
              if (readBatchIndex === plan.cursorBatches.length) {
                finalReadBatchEmitted.set(`${task.id}:${task.attemptCount}`, {
                  referenceBytes: plan.sizeBytes, readCalls: totalReadCalls,
                })
              }
              yield { type: "completed", finishReason: "tool_calls" }; return
            }
            if (ids.pauseScoutHistoryBeforeNextStep === true) throw new Error("p3_scout_history_pre_step_barrier_missing")
            const compact = projection(request, { ref: reference.$ref, sha256: reference.sha256, sizeBytes: reference.sizeBytes })
            if (!compact.compact) throw new Error("p3_scout_history_live_projection_missing")
            yield { type: "text_delta", text: JSON.stringify(completedScout()) }
            yield { type: "completed", finishReason: "stop" }; return
          }
          if (task.attemptCount === 2 && rounds === 1) {
            const expected = record(ids.historyReference)
            if (!expected || typeof expected.ref !== "string" || typeof expected.sha256 !== "string"
              || !Number.isSafeInteger(expected.sizeBytes)) throw new Error("p3_scout_history_resume_reference_missing")
            const compact = projection(request, expected)
            if (!compact.compact) throw new Error("p3_scout_history_resume_projection_missing")
            say("P3_DISCOVERY_SCOUT_HISTORY_RESUMED " + JSON.stringify({
              attempt: 2, compactContext: compact.compact, modelMessageBytes: compact.modelMessageBytes,
              rawHistoryAbsent: compact.rawHistoryAbsent,
            }))
            yield { type: "text_delta", text: JSON.stringify(completedScout()) }
            yield { type: "completed", finishReason: "stop" }; return
          }
          throw new Error("p3_unexpected_scout_history_model_attempt")
        } }
      }
      let rounds = 0
      const callId = `p3-process-restart-discovery-read:${task.id}:${task.attemptCount}:415-555-0134`
      return { id: `p3-process-restart-discovery-${task.role}-model`, profile: modelProfile(), async *stream(request) {
        rounds++
        if (rounds === 1) {
          if (!request.tools.some(tool => record(tool)?.name === "jobs.search")) throw new Error("p3_discovery_child_search_tool_missing")
          yield toolCall(callId, "jobs.search", processRestartSearchInput)
          yield { type: "completed", finishReason: "tool_calls" }; return
        }
        if (task.role !== "scout" && task.role !== "analyst") throw new Error("p3_unexpected_discovery_child_role")
        const searchReceipt = latestToolResultForExactToolInput(request, "jobs.search", processRestartSearchInput)
        if (!searchReceipt || searchReceipt.resultToolUseId !== searchReceipt.toolUseId || searchReceipt.toolUseId === callId) {
          throw new Error("p3_discovery_child_search_receipt_missing")
        }
        const search = record(searchReceipt.result), jobs = Array.isArray(search?.jobs) ? search.jobs.map(record) : []
        if (!jobs.some(item => item?.id === ids.jobId)) throw new Error("p3_discovery_child_search_receipt_missing")
        const evidence = [{ id: `read:job:${ids.jobId}`, kind: "job", ref: ids.jobId, source: "greenhouse" }]
        const result = task.role === "scout"
          ? { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed", candidates: [{ jobId: ids.jobId, source: evidence[0].source, url: null, evidenceIds: [evidence[0].id] }], evidence, summary: "Found the persisted fixture role" }
          : { schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst", status: "completed", findings: [{ jobId: ids.jobId, score: 8.5, evidenceIds: [evidence[0].id] }], evidence, summary: "Scored the persisted fixture role" }
        yield { type: "text_delta", text: JSON.stringify(result) }
        yield { type: "completed", finishReason: "stop" }
      } }
    },
  })
  const { createProductionWorkerBootstrap } = await import("../../queue/production-bootstrap.ts")
  if (ids.scoutHistoryWitness === true) {
    armSubagentRecoveryTrace()
    if (subagentRecoveryTrace) {
      void waitForCommand("emit-discovery-scout-recovery-trace").then(emitSubagentRecoveryTrace)
    }
  }
  const turnQueueFactory = deliveryCapture ? options => {
    const consumer = createTurnQueue(options)
    // Attach synchronously inside the injected factory before the real Bull Worker emits lifecycle events.
    consumer.worker.on("active", job => observeObjectiveTurnQueueActive(deliveryCapture, job, ids.turnId, turnJobId))
    consumer.worker.on("completed", (job, result) => observeObjectiveTurnQueueCompletion(deliveryCapture, job, result))
    consumer.worker.on("failed", job => observeObjectiveTurnQueueFailure(deliveryCapture, job))
    return consumer
  } : undefined
  bootstrap = await createProductionWorkerBootstrap({ pool, runtime, ownerId, turnRecoveryIntervalMs: 10,
    ...(turnQueueFactory ? { turnQueueFactory } : {}),
    waitResolver: { intervalMs: 10, ownerId: waitResolverOwnerId },
    subagents: { intervalMs: 10, async execute({ lease }) {
      const targetAttemptTwo = ownsScoutRestartRow(lease) && lease.attemptCount === 2
      const trace = targetAttemptTwo ? subagentRecoveryTrace?.scoutRestartOperations : undefined
      if (trace) {
        trace.executeCallCount = boundedRecoveryCount(trace.executeCallCount + 1)
        trace.lastExecutePhase = "entered"
      }
      if (targetAttemptTwo && record(ids.historyReference)) {
        observedScoutClaimOwner = lease.ownerId
        scoutRestartCheckpoint("scout_attempt_two_claimed")
      }
      say("P3_DISCOVERY_CHILD_STARTED " + lease.id + " " + lease.role)
      let outcome
      try {
        outcome = await executeChild({ lease })
        if (trace) trace.lastExecutePhase = "returned"
      } catch (error) {
        if (trace) trace.lastExecutePhase = "rejected"
        throw error
      }
      try { await processRestartVerifierDiagnostic(lease, outcome) }
      catch { say("P3_RESTART_VERIFIER_EVIDENCE_DIAGNOSTIC " + JSON.stringify({
        role: lease.role === "scout" || lease.role === "analyst" ? lease.role : "other",
        diagnosticUnavailable: true,
      })) }
      say("P3_DISCOVERY_CHILD_SETTLED " + lease.id + " " + lease.role + " " + outcome.status)
      return outcome
    } } })
  if (ids.observeScoutQueue === true) {
    const taskId = ids.scoutTaskId, rootTaskId = ids.scoutRootTaskId
    const originalGeneration = ids.scoutOriginalDispatchGeneration, retryGeneration = ids.scoutRetryDispatchGeneration
    const childWorker = bootstrap.subagents?.queue?.worker
    if (typeof taskId !== "string" || typeof rootTaskId !== "string"
      || !Number.isSafeInteger(originalGeneration) || originalGeneration < 0
      || !Number.isSafeInteger(retryGeneration) || retryGeneration !== originalGeneration + 1
      || typeof childWorker?.on !== "function") {
      say("P3_DISCOVERY_SCOUT_QUEUE_BINDING_UNAVAILABLE")
    } else {
      const observed = new Set()
      const mark = event => {
        if (["observer_bound", "active", "stalled", "completed", "failed", "worker_error"].includes(event)
          && !observed.has(event)) {
          observed.add(event)
          say("P3_DISCOVERY_SCOUT_QUEUE_EVENT " + event)
        }
      }
      const exactJobGeneration = job => {
        const row = record(job), payload = parseSubagentJobPayload(row?.data)
        const generation = typeof row?.id === "string" ? parseSubagentDispatchJobId(row.id, taskId)?.generation : undefined
        if (payload?.taskId !== taskId || payload.sessionId !== ids.sessionId || payload.rootTaskId !== rootTaskId) return null
        if (generation === originalGeneration) return "original"
        if (generation === retryGeneration) return "retry"
        return null
      }
      childWorker.on("active", job => { const generation = exactJobGeneration(job); if (generation) mark(generation + "_active") })
      childWorker.on("completed", job => { const generation = exactJobGeneration(job); if (generation) mark(generation + "_completed") })
      childWorker.on("failed", job => { const generation = exactJobGeneration(job); if (generation) mark(generation + "_failed") })
      childWorker.on("stalled", jobId => {
        if (typeof jobId !== "string") return
        const generation = parseSubagentDispatchJobId(jobId, taskId)?.generation
        if (generation === originalGeneration) mark("original_stalled")
        if (generation === retryGeneration) mark("retry_stalled")
      })
      childWorker.on(errorMonitor, () => mark("worker_error"))
      mark("observer_bound")
    }
  }
  const turnWorker = bootstrap.turns?.worker
  let turnWorkerDiagnosticCount = 0
  const boundedWorkerNumber = (value, maximum) => Number.isSafeInteger(value) && value >= 1 && value <= maximum ? value : null
  const turnJobPrefix = turnJobId(ids.turnId, 0).slice(0, -1)
  const generationForJob = job => {
    const match = typeof job?.id === "string" ? /-(0|[1-9][0-9]*)$/.exec(job.id) : null
    if (!match) return null
    const generation = Number(match[1])
    return Number.isSafeInteger(generation) && generation >= 0 && generation <= 100_000 ? generation : null
  }
  const observeTurnWorker = (event, source = null) => {
    try {
      if (turnWorkerDiagnosticCount >= 16) return
      let generation = null
      let errorName = null
      let errorCode = null
      if (event === "stalled") {
        if (typeof source !== "string" || !source.startsWith(turnJobPrefix)) return
        generation = generationForJob({ id: source })
        if (generation === null) return
      } else if (event === "error") {
        const name = source instanceof Error ? source.name : null
        errorName = TURN_WORKER_ERROR_DIAGNOSTIC_NAMES.has(name) ? name : "other"
        const code = record(source)?.code
        errorCode = typeof code === "string" && TURN_WORKER_ERROR_DIAGNOSTIC_CODES.has(code) ? code : "other"
      } else if (event !== "observer_attached") {
        const payload = record(source?.data)
        if (payload?.turnId !== ids.turnId || payload.sessionId !== ids.sessionId) return
        generation = generationForJob(source)
      }
      const workerState = turnWorker
      const opts = record(workerState?.opts) ?? {}
      const registrySize = bootstrap.turns?.active?.size
      const marker = {
        worker: workerLabel,
        event,
        isRunning: typeof workerState?.isRunning === "function" ? (() => { try { const value = workerState.isRunning(); return typeof value === "boolean" ? value : null } catch { return null } })() : null,
        isPaused: typeof workerState?.isPaused === "function" ? (() => { try { const value = workerState.isPaused(); return typeof value === "boolean" ? value : null } catch { return null } })() : null,
        stalledInterval: boundedWorkerNumber(opts.stalledInterval, 300_000),
        lockDuration: boundedWorkerNumber(opts.lockDuration, 300_000),
        concurrency: boundedWorkerNumber(opts.concurrency, 64),
        activeRegistryCount: typeof registrySize === "number" && Number.isSafeInteger(registrySize) && registrySize >= 0 && registrySize <= 64 ? registrySize : null,
        generation,
        errorName,
        errorCode,
      }
      say("P3_DISCOVERY_TURN_WORKER " + JSON.stringify(marker))
      turnWorkerDiagnosticCount += 1
    } catch {
      // Diagnostics must never affect Turn processing.
    }
  }
  if (turnWorker && typeof turnWorker.on === "function") {
    observeTurnWorker("observer_attached")
    turnWorker.on("active", job => observeTurnWorker("active", job))
    turnWorker.on("completed", job => observeTurnWorker("completed", job))
    turnWorker.on("failed", job => observeTurnWorker("failed", job))
    // Observe Worker errors without adding a consuming listener or changing BullMQ's default error handling.
    turnWorker.on(errorMonitor, error => observeTurnWorker("error", error))
    turnWorker.on("stalled", (jobId, previousState) => {
      if (previousState === "active") observeTurnWorker("stalled", jobId)
    })
  }
  say("P3_DISCOVERY_SECOND_WORKER_READY " + ownerId)
  await waitForStop()
}
try {
  assertLatestGraphObservationSelection()
  assertTaskGraphRequestObservationDiagnostic()
  assertPersistedGraphDiagnosticProjection()
  assertLatestToolResultSelection()
  assertPersistedGraphComparator()
  assertInitialPlanToolPair()
  assertSafeFailureCategoryProjection()
  assertSourceProjectionDiagnostic()
  if (mode === "self-test") say("P3_FIXTURE_SELF_TEST_OK")
  else if (mode === "worker2-input-guard-self-test") {
    assertPrivateArtifactFixtureGuardSelfTest()
    say("P3_PRIVATE_FIXTURE_GUARD_OK")
    process.stdin.off("data", onStdinData); process.stdin.pause(); process.stdin.destroy()
  }
  else if (mode === "scout-restart-timeout-self-test") {
    assertScoutRestartTimeoutRecoverySelfTest()
    say("P3_SCOUT_RESTART_TIMEOUT_SELF_TEST_OK")
    process.stdin.off("data", onStdinData); process.stdin.pause(); process.stdin.destroy()
  }
  else if (mode === "correction-writer-worker-one" || mode === "correction-writer-worker-two"
    || mode === "park-parent" || mode === "resume-parent" || mode === "park-discovery" || mode === "resume-discovery"
    || mode === "park-successive-replan" || mode === "resume-successive-replan"
    || mode === "crash-archived-wait" || mode === "resume-archived-wait") {
    assertDisposableServiceUrls()
    await loadSharedRedisModule()
    if (mode === "correction-writer-worker-one") await runCorrectionWriterRestartWorker(false)
    else if (mode === "correction-writer-worker-two") await runCorrectionWriterRestartWorker(true)
    else if (mode === "park-parent") await runFirstWorker()
    else if (mode === "resume-parent") await runSecondWorker()
    else if (mode === "park-discovery") await runDiscoveryFirstWorker()
    else if (mode === "resume-discovery") await runDiscoverySecondWorker()
    else if (mode === "park-successive-replan") await runSuccessiveReplanWorker(false)
    else if (mode === "resume-successive-replan") await runSuccessiveReplanWorker(true)
    else if (mode === "crash-archived-wait") await runArchivedWaitFirstWorker()
    else await runArchivedWaitResumeWorker()
  }
  else throw new Error("p3_unknown_process_restart_mode")
} catch (error) {
  if (mode === "resume-discovery" && ids.objectiveStart === true) {
    const source = record(error), cause = record(source?.cause)
    const errorNames = new Set(["AssertionError", "CoordinationError", "Error", "TypeError", "RangeError",
      "ReferenceError", "SyntaxError", "AggregateError", "PrismaClientKnownRequestError", "DatabaseError", "PostgresError"])
    const errorName = value => errorNames.has(record(value)?.name) ? record(value).name : "other"
    say("P3_OBJECTIVE_RESTART_FAILURE " + JSON.stringify({
      failureCategory: safeFailureCategory(error), guardMarker: restoredGraphGuardMarker(error), errorName: errorName(error),
      codePresent: typeof source?.code === "string", causeCategory: cause ? safeFailureCategory(cause) : "none",
      causeName: cause ? errorName(cause) : "none", causeCodePresent: typeof cause?.code === "string",
    }))
  }
  process.stderr.write((error instanceof Error ? error.stack ?? error.message : String(error)) + "\n"); process.exitCode = 1
  process.stdin.off("data", onStdinData); process.stdin.pause(); process.stdin.destroy()
} finally {
  try { if (selectedJobWorker) await selectedJobWorker.close() } catch (error) { process.stderr.write("p3_selected_job_worker_close_failed:" + String(error) + "\n"); process.exitCode = 1 }
  try { if (bootstrap) await bootstrap.close() } catch (error) { process.stderr.write("p3_bootstrap_close_failed:" + String(error) + "\n"); process.exitCode = 1 }
  try { await pool.end() } catch (error) { process.stderr.write("p3_pool_end_failed:" + String(error) + "\n"); process.exitCode = 1 }
  try { if (sharedRedisModule) await sharedRedisModule.closeSharedRedisConnections() }
  catch (error) { process.stderr.write("p3_redis_close_failed:" + String(error) + "\n"); process.exitCode = 1 }
}
