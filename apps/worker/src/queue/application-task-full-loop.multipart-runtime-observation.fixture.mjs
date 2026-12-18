const OBSERVATION_PREFIX = "REVIEWED_MULTIPART_RUNTIME_OBSERVATION "
const SCOPE_FIELDS = ["userId", "sessionId", "fillTurnId", "applicationTaskId", "rootTaskId", "approvalId"]
const TURN_ENGINE_ERROR_CODES = new Set([
  "final_unverified", "step_limit", "model_incomplete", "persistence_conflict", "invalid_output", "budget_exhausted",
  "no_progress", "evidence_missing", "evidence_conflict", "business_precondition_failed", "discovery_memory_overflow",
])
const CATEGORIES = new Map([
  ["model_execution_failed", "model_execution_failed"], ["provider_unavailable", "provider_unavailable"],
  ["application_fill_binding_invalid", "application_fill_binding_invalid"],
  ["application_fill_state_invalid", "application_fill_state_invalid"],
  ["application_fill_material_unavailable", "application_fill_material_unavailable"],
  ["turn_not_owned", "turn_not_owned"], ["turn_goal_missing", "turn_goal_missing"], ["turn_intent_invalid", "turn_intent_invalid"],
  ["selected_job_preparation_invalid", "selected_job_preparation_invalid"],
  ["scheduled_automation_context_invalid", "scheduled_automation_context_invalid"],
  ["cognitive_agenda_receipt_invalid", "cognitive_agenda_receipt_invalid"],
  ["cognitive_agenda_resume_fence_invalid", "cognitive_agenda_resume_fence_invalid"],
  ["lease_not_available", "lease_not_available"], ["lease_lost", "lease_lost"],
  ["session_pause_requested", "session_pause_requested"],
  ["final_unverified", "final_unverified"], ["step_limit", "step_limit"],
  ["model_incomplete", "model_incomplete"], ["invalid_output", "invalid_output"],
  ["budget_exhausted", "budget_exhausted"], ["no_progress", "no_progress"],
  ["evidence_missing", "evidence_missing"], ["evidence_conflict", "evidence_conflict"],
  ["business_precondition_failed", "business_precondition_failed"],
  ["discovery_memory_overflow", "discovery_memory_overflow"],
  ["persistence_conflict", "persistence_conflict"],
])
const ERROR_NAMES = new Map([
  ["AbortError", "runtime_abort_error"], ["TimeoutError", "runtime_timeout_error"],
  ["TypeError", "runtime_type_error"], ["RangeError", "runtime_range_error"],
  ["ReferenceError", "runtime_reference_error"], ["SyntaxError", "runtime_syntax_error"],
  ["ConnectionError", "runtime_connection_error"], ["MaxRetriesPerRequestError", "runtime_redis_retry_error"],
  ["ReplyError", "runtime_redis_reply_error"], ["Error", "runtime_error"],
])
const SQLSTATES = new Map([
  ["23503", "database_foreign_key_conflict"], ["23505", "database_unique_conflict"],
  ["40001", "database_serialization_failure"], ["40P01", "database_deadlock"],
  ["55P03", "database_lock_unavailable"], ["57014", "database_query_cancelled"],
])

function categoryOf(value) {
  const code = value && typeof value === "object" ? value.code : undefined
  if (typeof code === "string" && SQLSTATES.has(code)) return SQLSTATES.get(code)
  if (typeof code === "string" && CATEGORIES.has(code)) return CATEGORIES.get(code)
  const message = value instanceof Error ? value.message : typeof value === "string" ? value : undefined
  if (typeof message === "string" && TURN_ENGINE_ERROR_CODES.has(message)) return "unknown"
  const known = CATEGORIES.get(message)
  if (known) return known
  return value instanceof Error ? ERROR_NAMES.get(value.name) ?? "unknown" : "unknown"
}

function exactScope(value, expectedUserId) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).sort().join(",") !== [...SCOPE_FIELDS].sort().join(",")) return false
  return value.userId === expectedUserId && SCOPE_FIELDS.every(key => typeof value[key] === "string"
    && value[key].length > 0 && value[key].trim() === value[key] && !value[key].includes("\0") && value[key].length <= 256)
}

/** Test-only observation. Every wrapper delegates to the original function and preserves its outcome. */
export function createMultipartRuntimeObservation({ expectedUserId, emit }) {
  let target, reported = false, loadedRoot, admittedRoot
  const arm = scope => {
    if (target || typeof expectedUserId !== "string" || !expectedUserId || !exactScope(scope, expectedUserId)) return false
    target = Object.freeze(Object.fromEntries(SCOPE_FIELDS.map(key => [key, scope[key]])))
    return true
  }
  const armFromCommands = commands => {
    const prefix = "arm-reviewed-multipart-runtime-observation ", command = commands.find(value => value.startsWith(prefix))
    if (!command) return false
    try { return arm(JSON.parse(command.slice(prefix.length))) } catch { return false }
  }
  const matches = lease => target && lease?.userId === target.userId && lease?.sessionId === target.sessionId
    && lease?.turnId === target.fillTurnId
  const reportCategory = (lease, phase, outcome, category) => {
    try {
      if (!matches(lease) || reported) return
      reported = true
      emit(`${OBSERVATION_PREFIX}${JSON.stringify({ phase, outcome, category })}`)
    } catch { /* Diagnostics cannot change the runtime result. */ }
  }
  const report = (lease, phase, outcome, value) => {
    let category = "unknown"
    try { category = categoryOf(value) } catch { /* Diagnostics cannot change the runtime result. */ }
    reportCategory(lease, phase, outcome, category)
  }
  const leaseIdentity = lease => {
    try {
      return matches(lease) && typeof lease.ownerId === "string" && lease.ownerId.trim()
        && Number.isSafeInteger(lease.leaseVersion) && lease.leaseVersion > 0
        ? Object.freeze({ userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId,
          ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, rootTaskId: target.rootTaskId }) : undefined
    } catch { return undefined }
  }
  const sameLease = (left, right) => left && right && left.userId === right.userId && left.sessionId === right.sessionId
    && left.turnId === right.turnId && left.ownerId === right.ownerId && left.leaseVersion === right.leaseVersion
    && left.rootTaskId === right.rootTaskId
  const observeModelTool = (identity, request, event) => {
    try {
      if (event?.type !== "tool_call_completed" || (event.name !== "agent.plan" && event.name !== "agent.wait")) return
      const advertised = Array.isArray(request?.tools) && request.tools.some(tool => tool && typeof tool === "object"
        && !Array.isArray(tool) && tool.name === event.name)
      const family = event.name === "agent.plan" ? "plan" : "wait"
      reportCategory(identity, "model_step", "tool_call", `${family}_${advertised ? "advertised" : "unadvertised"}`)
    } catch { /* A diagnostic cannot change the model stream. */ }
  }
  const matchesResumeModel = input => {
    try {
      return admittedRoot && input?.userId === target.userId && input.state?.scope?.userId === target.userId
        && input.state?.rootTaskId === target.rootTaskId
    } catch { return false }
  }
  const resumeMarker = value => {
    try { return value && typeof value === "object" && !Array.isArray(value)
      && Object.keys(value).join(",") === "resumeOnly" && value.resumeOnly === true }
    catch { return false }
  }
  const observeLoader = (loader, phase) => async (pool, lease, ...args) => {
    const identity = leaseIdentity(lease)
    try { if (phase === "state_loader" && matches(lease)) { loadedRoot = undefined; admittedRoot = undefined } }
    catch { /* Continue without diagnostic state. */ }
    try {
      const value = await loader(pool, lease, ...args)
      try {
        if (phase === "state_loader" && identity && value?.scope?.userId === target.userId
          && value?.rootTaskId === target.rootTaskId) loadedRoot = identity
        if (phase === "fill_preparation_loader" && matches(lease)) {
          admittedRoot = identity && sameLease(loadedRoot, identity) && resumeMarker(value) ? loadedRoot : undefined
          loadedRoot = undefined
        }
      } catch { /* Continue without diagnostic state. */ }
      return value
    }
    catch (error) { report(lease, phase, "threw", error); throw error }
  }
  const wrapRuntimeFactory = (createRuntime, loadState, loadFillPreparation) => async (pool, options) => {
    const modelFactory = options?.modelRuntimeFactory
    const modelRuntimeFactory = typeof modelFactory !== "function" ? modelFactory : async input => {
      const runtime = await modelFactory.call(options, input)
      if (!matchesResumeModel(input)) return runtime
      const identity = admittedRoot
      admittedRoot = undefined
      let adapter
      try { adapter = runtime?.adapter } catch { return runtime }
      if (!identity || !adapter || typeof adapter.stream !== "function") return runtime
      return { ...runtime, adapter: { ...adapter, async *stream(request) {
        for await (const event of adapter.stream(request)) {
          observeModelTool(identity, request, event)
          yield event
        }
      } } }
    }
    const runtime = await createRuntime(pool, { ...options, stateLoader: observeLoader(loadState, "state_loader"),
      applicationFillPreparationLoader: observeLoader(loadFillPreparation, "fill_preparation_loader"),
      ...(typeof modelFactory === "function" ? { modelRuntimeFactory } : {}) })
    return { ...runtime, execute: async input => {
      try {
        const result = await runtime.execute(input)
        if (result?.status === "failed") report(input?.lease, "canonical_execute", "returned_failure", { code: result.errorCode })
        return result
      } catch (error) { report(input?.lease, "canonical_execute", "threw", error); throw error }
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
