const OBSERVATION_PREFIX = "REVIEWED_MULTIPART_RUNTIME_OBSERVATION "
const SCOPE_FIELDS = ["userId", "sessionId", "fillTurnId", "applicationTaskId", "rootTaskId", "approvalId"]
const CATEGORIES = new Map([
  ["application_fill_binding_invalid", "application_fill_binding_invalid"],
  ["application_fill_state_invalid", "application_fill_state_invalid"],
  ["application_fill_material_unavailable", "application_fill_material_unavailable"],
  ["turn_not_owned", "turn_not_owned"], ["turn_goal_missing", "turn_goal_missing"], ["turn_intent_invalid", "turn_intent_invalid"],
  ["selected_job_preparation_invalid", "selected_job_preparation_invalid"],
  ["scheduled_automation_context_invalid", "scheduled_automation_context_invalid"],
  ["cognitive_agenda_receipt_invalid", "cognitive_agenda_receipt_invalid"],
  ["cognitive_agenda_resume_fence_invalid", "cognitive_agenda_resume_fence_invalid"],
  ["turn_execution_failed", "turn_execution_failed"],
  ["lease_not_available", "lease_not_available"], ["lease_lost", "lease_lost"],
  ["persistence_conflict", "persistence_conflict"],
])
const STEP_START_CATEGORIES = new Map([[
  "active_reviewed_fill_step_origin_unconfirmed", "active_reviewed_fill_step_origin_unconfirmed",
]])
const STEP_START_ORIGIN_DIAGNOSTICS = new Set([
  "active_reviewed_fill_origin_input_scope_invalid", "active_reviewed_fill_origin_turn_scope_invalid",
  "active_reviewed_fill_origin_root_scope_invalid", "active_reviewed_fill_origin_root_lease_invalid",
  "active_reviewed_fill_origin_application_scope_invalid", "active_reviewed_fill_origin_prior_wait_shape_invalid",
  "active_reviewed_fill_origin_prior_wait_status_invalid", "active_reviewed_fill_origin_prior_wait_final_item_invalid",
  "active_reviewed_fill_origin_prior_wait_counts_invalid", "active_reviewed_fill_origin_prior_wait_application_invalid",
  "active_reviewed_fill_origin_prior_wait_id_missing_invalid", "active_reviewed_fill_origin_prior_wait_id_mismatch_invalid",
  "active_reviewed_fill_origin_prior_wait_dependency_invalid",
  "active_reviewed_fill_origin_lease_window_invalid", "active_reviewed_fill_origin_existing_record_invalid",
  "active_reviewed_fill_origin_insert_invalid", "active_reviewed_fill_origin_readback_invalid",
])
const SQLSTATES = new Map([
  ["23503", "database_foreign_key_conflict"], ["23505", "database_unique_conflict"],
  ["40001", "database_serialization_failure"], ["40P01", "database_deadlock"],
  ["55P03", "database_lock_unavailable"], ["57014", "database_query_cancelled"],
])

function categoryOf(value, stepStart = false) {
  const code = value && typeof value === "object" ? value.code : undefined
  if (typeof code === "string" && SQLSTATES.has(code)) return SQLSTATES.get(code)
  if (typeof code === "string" && CATEGORIES.has(code)) return CATEGORIES.get(code)
  const message = value instanceof Error ? value.message : typeof value === "string" ? value : undefined
  if (stepStart && value instanceof Error && value.name === "TurnEnginePersistenceConflict") {
    const diagnostic = Object.getOwnPropertyDescriptor(value, "activeReviewedFillStepOriginDiagnostic")
    if (diagnostic && !diagnostic.enumerable && "value" in diagnostic && typeof diagnostic.value === "string") {
      if (STEP_START_ORIGIN_DIAGNOSTICS.has(diagnostic.value)) return diagnostic.value
    }
    return STEP_START_CATEGORIES.get(message) ?? "persistence_conflict"
  }
  return CATEGORIES.get(message) ?? "unknown"
}

function exactScope(value, expectedUserId) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).sort().join(",") !== [...SCOPE_FIELDS].sort().join(",")) return false
  return value.userId === expectedUserId && SCOPE_FIELDS.every(key => typeof value[key] === "string"
    && value[key].length > 0 && value[key].trim() === value[key] && !value[key].includes("\0") && value[key].length <= 256)
}

/** Test-only observation. Every wrapper delegates to the original function and preserves its outcome. */
export function createMultipartRuntimeObservation({ expectedUserId, emit }) {
  let target, reported = false
  let fillPreparation = "not_observed", startStep = "not_called", startStepCategory = "none"
  const arm = scope => {
    if (target || typeof expectedUserId !== "string" || !expectedUserId || !exactScope(scope, expectedUserId)) return false
    target = Object.freeze(Object.fromEntries(SCOPE_FIELDS.map(key => [key, scope[key]])))
    reported = false
    return true
  }
  const armFromCommands = commands => {
    const prefix = "arm-reviewed-multipart-runtime-observation ", command = commands.find(value => value.startsWith(prefix))
    if (!command) return false
    try { return arm(JSON.parse(command.slice(prefix.length))) } catch { return false }
  }
  const matches = lease => target && lease?.userId === target.userId && lease?.sessionId === target.sessionId
    && lease?.turnId === target.fillTurnId
  const report = (lease, phase, outcome, value, stages = false) => {
    if (!matches(lease) || reported) return
    reported = true
    try { emit(`${OBSERVATION_PREFIX}${JSON.stringify({ phase, outcome, category: categoryOf(value),
      ...(stages ? { fillPreparation, startStep, startStepCategory } : {}) })}`) } catch { /* Diagnostics cannot change the runtime result. */ }
  }
  const observeLoader = (loader, phase) => async (pool, lease, ...args) => {
    try {
      const result = await loader(pool, lease, ...args)
      if (phase === "fill_preparation_loader" && matches(lease)) {
        fillPreparation = result?.resumeOnly === true ? "resume_only"
          : result?.available === true ? "available" : result === undefined ? "unavailable" : "other"
      }
      return result
    }
    catch (error) { report(lease, phase, "threw", error); throw error }
  }
  const wrapRuntimeFactory = (createRuntime, loadState, loadFillPreparation) => async (pool, options) => {
    const observedOptions = { ...options, stateLoader: observeLoader(loadState, "state_loader"),
      applicationFillPreparationLoader: observeLoader(loadFillPreparation, "fill_preparation_loader") }
    const createStore = options?.turnEngineStoreFactory
    const storeStages = typeof createStore === "function"
    if (storeStages) observedOptions.turnEngineStoreFactory = (...args) => {
      const store = createStore(...args)
      if (!store || typeof store !== "object" || typeof store.startStep !== "function") {
        startStep = "unavailable"
        return store
      }
      return new Proxy(store, { get(targetStore, property, receiver) {
        const method = Reflect.get(targetStore, property, receiver)
        if (property !== "startStep" || typeof method !== "function") return method
        return async input => {
          const owner = input?.owner
          const exact = target && owner?.kind === "turn" && owner.userId === target.userId
            && owner.sessionId === target.sessionId && owner.turnId === target.fillTurnId
            && owner.taskId === target.rootTaskId && owner.rootTaskId === target.rootTaskId
          if (exact) startStep = "entered"
          try {
            const result = await Reflect.apply(method, receiver, [input])
            if (exact) startStep = "returned"
            return result
          } catch (error) {
            if (exact) { startStep = "threw"; startStepCategory = categoryOf(error, true) }
            throw error
          }
        }
      } })
    }
    const runtime = await createRuntime(pool, observedOptions)
    return { ...runtime, execute: async input => {
      const exact = matches(input?.lease)
      if (exact && storeStages) { fillPreparation = "not_observed"; startStep = "not_called"; startStepCategory = "none" }
      try {
        const result = await runtime.execute(input)
        if (result?.status === "failed") report(input?.lease, "canonical_execute", "returned_failure", result.summary, exact && storeStages)
        return result
      } catch (error) { report(input?.lease, "canonical_execute", "threw", error, exact && storeStages); throw error }
    } }
  }
  return { arm, armFromCommands, wrapRuntimeFactory }
}

export function createMultipartRuntimeObserver(enabled, expectedUserId, emit, createRuntime, loadState, loadFillPreparation) {
  const observation = enabled ? createMultipartRuntimeObservation({ expectedUserId, emit }) : undefined
  return { observation, factory: observation ? observation.wrapRuntimeFactory(createRuntime, loadState, loadFillPreparation) : createRuntime }
}

export function armMultipartRuntimeObservation(commands, observer, emit) {
  if (observer?.armFromCommands(commands)) emit("REVIEWED_MULTIPART_RUNTIME_OBSERVATION_ARMED")
}

export function armMultipartFinalGate(commands, gate) {
  const prefix = "arm-reviewed-multipart-final ", command = commands.find(value => value.startsWith(prefix))
  if (command) gate?.arm(command.slice(prefix.length))
}
