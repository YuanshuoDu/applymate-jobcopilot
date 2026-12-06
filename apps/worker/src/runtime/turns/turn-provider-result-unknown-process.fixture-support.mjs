const phases = new Set(["model_factory_called", "model_factory_not_called", "stream_entered", "restored_result_missing", "restored_result_verified"])

export function reportCompletedToolPhase(mode, phase) {
  if (mode === "recover-completed-tools" && phases.has(phase)) process.stdout.write(`COMPLETED_TOOL_RECOVERY_PHASE ${phase}\n`)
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
  const category = codeCategories.get(code) ?? (/^[0-9A-Z]{5}$/.test(code) ? "database" : "error")
  process.stdout.write(`COMPLETED_TOOL_RECOVERY_FAILURE ${category}\n`)
  return true
}
