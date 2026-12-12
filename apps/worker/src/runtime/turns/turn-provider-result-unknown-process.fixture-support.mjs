import { createHash } from "node:crypto"

const phases = new Set(["model_factory_called", "model_factory_not_called", "stream_entered", "restored_result_missing", "restored_result_verified"])
const causalItemsQueryFingerprint = "63991c3c5074a16ee842433e180012610e423f89cd178eb311b2d5492d591150"
const causalSqlStateClasses = new Set(["00", "01", "02", "03", "08", "09", "0A", "0B", "0F", "0L", "0P", "0Z", "10", "11", "12", "13",
  "14", "15", "16", "17", "18", "19", "1B", "20", "21", "22", "23", "24", "25", "26", "27", "28", "2B", "2D", "2F", "34",
  "38", "39", "3B", "3D", "3F", "40", "42", "44", "53", "54", "55", "57", "58", "72", "F0", "F1", "F2", "F3", "F4", "FH", "HV", "P0", "XX"])
const causalWrapperKeys = new Map([["cause", "cause"], ["originalError", "original_error"], ["parent", "parent"]])
const causalQueryMarkers = new Map([
  ["recover-completed-tools", "COMPLETED_TOOL_RECOVERY_CAUSAL_SQLSTATE"],
  ["resume-discovery", "P3_DISCOVERY_CAUSAL_SQLSTATE"],
])
const recoveryStages = new Set(["state_loader_entered", "state_loader_returned", "turn_input_ineligible", "candidate_eligible", "candidate_ineligible",
  "owner_fence_rejected", "root_fence_rejected", "step_fence_rejected", "causal_evidence_unavailable", "tool_batch_proof_rejected",
  "tool_batch_step_fence_rejected", "tool_batch_agenda_rejected", "tool_batch_step_start_rejected", "tool_batch_model_receipts_rejected",
  "tool_batch_model_usage_rejected", "tool_batch_output_lifecycle_rejected", "tool_batch_call_inventory_rejected", "tool_batch_call_item_rejected",
  "tool_batch_loaded_item_projection_rejected", "tool_batch_reasoning_commentary_lifecycle_rejected",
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
  "context_binding_mismatch", "step_write_conflict", "step_event_conflict", "tool_batch_recovered", "pre_model_resume_rejected",
  "session_lock_started", "turn_lock_started", "admission_check_started", "root_fence_read_started", "step_fence_read_started",
  "causal_items_query_started", "causal_events_query_started", "causal_proof_evaluation_started", "context_binding_read_started",
  ...["database_undefined_column", "database_undefined_relation", "database_undefined_function", "database_type_mismatch", "database_syntax",
    "database_constraint", "database_authorization", "database_transaction", "database_connection", "database_resource",
    "database_cancelled", "database_other", "database_client", "driver_closed", "driver_connection", "driver_timeout", "driver_aborted", "other"]
    .map(category => `causal_items_query_failed_${category}`),
  "step_update_started", "step_event_append_started",
  "state_load_failed", "state_loaded"])

function safeOwnData(value, key) {
  if (!value || (typeof value !== "object" && typeof value !== "function")) return undefined
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined
  } catch { return undefined }
}

function isCausalItemsProofQuery(sql) {
  if (typeof sql !== "string") return false
  const normalized = sql.replace(/\s+/g, " ").trim()
  return createHash("sha256").update(normalized).digest("hex") === causalItemsQueryFingerprint
}

export function projectCausalItemsSqlState(error) {
  let current = error
  let source = "direct"
  const seen = new Set()
  for (let depth = 0; depth < 3 && current && (typeof current === "object" || typeof current === "function"); depth += 1) {
    if (seen.has(current)) break
    seen.add(current)
    const code = safeOwnData(current, "code")
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) && causalSqlStateClasses.has(code.slice(0, 2))) {
      return { sqlStateClass: `class_${code.slice(0, 2)}`, source }
    }
    let next
    let nextSource
    for (const [key, label] of causalWrapperKeys) {
      const candidate = safeOwnData(current, key)
      if (candidate && (typeof candidate === "object" || typeof candidate === "function")) {
        next = candidate
        nextSource = label
        break
      }
    }
    if (!next) break
    current = next
    source = depth === 0 ? nextSource : "nested"
  }
  return { sqlStateClass: "unavailable", source: "none" }
}

export function withCausalItemsQueryDiagnostics(pool, mode) {
  const marker = causalQueryMarkers.get(mode)
  if (!marker) return pool
  const connect = pool.connect.bind(pool)
  return {
    async connect(...args) {
      const client = await connect(...args)
      const originalQuery = client.query
      const originalRelease = client.release
      const query = originalQuery.bind(client)
      const release = originalRelease.bind(client)
      client.query = async (sql, ...queryArgs) => {
        try { return await query(sql, ...queryArgs) }
        catch (error) {
          if (isCausalItemsProofQuery(sql)) {
            const diagnostic = projectCausalItemsSqlState(error)
            process.stdout.write(`${marker} ${diagnostic.sqlStateClass} ${diagnostic.source}\n`)
          }
          throw error
        }
      }
      client.release = (...releaseArgs) => {
        client.query = originalQuery
        client.release = originalRelease
        return release(...releaseArgs)
      }
      return client
    },
  }
}

export function reportCompletedToolPhase(mode, phase) {
  if (mode === "recover-completed-tools" && phases.has(phase)) process.stdout.write(`COMPLETED_TOOL_RECOVERY_PHASE ${phase}\n`)
}

export function reportCompletedToolRecoveryStage(mode, stage) {
  if (mode === "recover-completed-tools" && recoveryStages.has(stage)) process.stdout.write(`COMPLETED_TOOL_RECOVERY_STAGE ${stage}\n`)
}

export function createCompletedToolRecoveryStateLoader(mode, loader) {
  return async (pool, lease, at, options = {}) => {
    const trace = mode === "recover-completed-tools"
    if (trace) reportCompletedToolRecoveryStage(mode, "state_loader_entered")
    try {
      const statePool = trace ? withCausalItemsQueryDiagnostics(pool, mode) : pool
      const state = await loader(statePool, lease, at, { ...options, ...(trace ? { reportRecoveryStage: stage => reportCompletedToolRecoveryStage(mode, stage) } : {}) })
      if (trace) reportCompletedToolRecoveryStage(mode, "state_loader_returned")
      return state
    } catch (error) {
      if (trace) reportCompletedToolRecoveryStage(mode, "state_load_failed")
      throw error
    }
  }
}

export function reportRestoredToolObservation(mode, messages) {
  if (mode !== "recover-completed-tools") return true
  reportCompletedToolPhase(mode, "stream_entered")
  if (!JSON.stringify(messages).includes("completed-discovery-list")) {
    reportCompletedToolPhase(mode, "restored_result_missing")
    return false
  }
  reportCompletedToolPhase(mode, "restored_result_verified")
  process.stdout.write("RESTORED_TOOL_RESULT_IN_MODEL_CONTEXT\n")
  return true
}

export function reportCompletedToolFailure(mode, error, modelFactoryCalls) {
  if (mode !== "recover-completed-tools") return false
  reportCompletedToolPhase(mode, modelFactoryCalls > 0 ? "model_factory_called" : "model_factory_not_called")
  const record = error && typeof error === "object" ? error : null
  const code = record && typeof record.code === "string" ? record.code : ""
  const codeCategories = new Map([
    ["persistence_conflict", "persistence_conflict"],
    ["interactive_discovery_result_step_conflict", "step_conflict"],
    ["interactive_discovery_result_step_event_conflict", "step_event_conflict"],
    ["provider_result_unknown", "provider_result_unknown"],
    ["provider_result_unknown_recovery_commit_unconfirmed", "commit_unconfirmed"],
  ])
  const messageCategories = new Map([
    ["committed_agenda_resume_fence_invalid", "pre_model_resume_rejected"],
    ["turn_not_owned", "turn_not_owned"],
    ["turn_goal_missing", "turn_input_invalid"],
    ["turn_intent_invalid", "turn_input_invalid"],
    ["interactive_discovery_result_step_conflict", "step_conflict"],
    ["interactive_discovery_result_step_event_conflict", "step_event_conflict"],
    ["provider_result_unknown", "provider_result_unknown"],
    ["provider_result_unknown_recovery_commit_unconfirmed", "commit_unconfirmed"],
  ])
  const sqlStateCategory = (value) => {
    if (!/^[0-9A-Z]{5}$/.test(value)) return null
    if (value === "42703") return "database_undefined_column"
    if (value === "42P01") return "database_undefined_relation"
    if (value === "42804") return "database_type_mismatch"
    if (value === "42601") return "database_syntax"
    if (value.startsWith("23")) return "database_constraint"
    if (value.startsWith("28")) return "database_authorization"
    if (value.startsWith("25") || value.startsWith("40")) return "database_transaction"
    if (value.startsWith("42")) return "database_schema"
    return "database_other"
  }
  const safeCategory = codeCategories.get(code) ?? messageCategories.get(typeof record?.message === "string" ? record.message : "")
    ?? sqlStateCategory(code) ?? "error"
  process.stdout.write(`COMPLETED_TOOL_RECOVERY_FAILURE ${safeCategory}\n`)
  return true
}
