const AGENDA_FAILURES = new Set(["cognitive_agenda_scope_invalid", "cognitive_agenda_sequence_invalid",
  "cognitive_agenda_receipt_invalid", "cognitive_agenda_resume_fence_invalid", "committed_agenda_resume_fence_invalid",
  "committed_agenda_supersession_invalid"])
const STEP_FAILURES = new Set(["pre_agenda_wait_recovery_conflict", "TurnEngine persistence conflict: pre-agenda Step proof",
  "TurnEngine persistence conflict: pre-agenda Step missing", "Pre-agenda Step recovery is inconsistent", "Pre-agenda Step was replaced"])
const OWNER_FAILURES = new Set(["turn_not_owned", "task_graph_turn_fenced", "root_turn_not_owned", "root_task_fenced",
  "root_turn_fenced", "root_session_fenced"])
const AGENDA_PREDICATES = new Set(["model_conflict", "step_shape", "step_ambiguity", "predecessor", "prior_receipt",
  "committed_agenda", "step_start", "consumed_inputs", "active_work", "steer_conflict", "fence_mismatch",
  "read_scope", "read_sequence", "read_receipt", "supersession"])
const AGENDA_READ_FAILURES = new Map([["cognitive_agenda_scope_invalid", "read_scope"],
  ["cognitive_agenda_sequence_invalid", "read_sequence"], ["cognitive_agenda_receipt_invalid", "read_receipt"],
  ["committed_agenda_supersession_invalid", "supersession"]])

function category(error) {
  try {
    const message = error?.message, name = error?.name, code = error?.code
    if (AGENDA_FAILURES.has(message)) return "agenda_fence"
    if (STEP_FAILURES.has(message)) return "pre_agenda"
    if (OWNER_FAILURES.has(message) || name === "ExecutionOwnerError") return "owner"
    if (code === "lease_lost" || code === "lease_not_available" || name === "LeaseUnavailable") return "lease"
  } catch { /* Treat uninspectable errors as opaque. */ }
  return "other"
}

function resultCategory(value) {
  try {
    if (value?.status === "failed") return "result_failed"
    if (value?.status === "completed") return "result_completed"
    if (["waiting", "waiting_for_user", "waiting_for_approval", "waiting_for_tool", "waiting_for_dependency"].includes(value?.status)) return "result_waiting"
    if (value?.status === "interrupted") return "result_interrupted"
  } catch { /* Treat uninspectable results as opaque. */ }
  return "result_other"
}

/** Observes the same private executor and client methods; it never changes their outcomes. */
export function createBoundedAgendaRestartObserver({ userId, sessionId, turnId, rootTaskId, stepId, ownerId, report }) {
  const seen = new Set()
  const emit = (stage, disposition, label) => {
    const line = `P3_BOUNDED_V1_TRACE ${stage} ${disposition} ${label}`
    if (seen.has(line)) return
    seen.add(line)
    try { report(line) } catch { /* The fixture observation is never authoritative. */ }
  }
  const leaseMatches = lease => !!lease && lease.userId === userId && lease.sessionId === sessionId
    && lease.turnId === turnId && lease.ownerId === ownerId
  const stepMatches = input => input?.stepId === stepId && input?.owner?.kind === "turn"
    && input.owner.userId === userId && input.owner.sessionId === sessionId && input.owner.turnId === turnId
    && input.owner.ownerId === ownerId && input.owner.taskId === rootTaskId && input.owner.rootTaskId === rootTaskId
  const safelyMatches = check => { try { return check() } catch { return false } }
  const invoke = (stage, fn, receiver, args) => {
    emit(stage, "entered", "none")
    const onError = error => {
      try { const phase = stage === "loader" && AGENDA_READ_FAILURES.get(error?.message); if (phase) emit("agenda_predicate", "threw", phase) } catch {}
      emit(stage, "threw", category(error))
    }
    let returned
    try { returned = Reflect.apply(fn, receiver, args) }
    catch (error) { onError(error); throw error }
    const onReturn = result => emit(stage, "returned", stage === "runtime" ? resultCategory(result) : "none")
    try {
      if (returned instanceof Promise) returned.then(onReturn, onError)
      else onReturn(returned)
    } catch { /* Optional observation cannot alter the returned value. */ }
    return returned
  }
  return Object.freeze({
    wrapLoader(loader) {
      return function (...args) {
        if (!safelyMatches(() => leaseMatches(args[1]))) return Reflect.apply(loader, this, args)
        const options = args[3] && typeof args[3] === "object" ? args[3] : {}
        const onAgendaDiagnostic = phase => {
          if (AGENDA_PREDICATES.has(phase)) emit("agenda_predicate", "threw", phase)
          try { if (typeof options.onAgendaDiagnostic === "function") options.onAgendaDiagnostic(phase) } catch {}
        }
        return invoke("loader", loader, this, [args[0], args[1], args[2], { ...options, onAgendaDiagnostic }])
      }
    },
    wrapRuntime(runtime) {
      return new Proxy(runtime, { get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver)
        if (property !== "execute" || typeof value !== "function") return value
        return function (...args) {
          const actualReceiver = this === receiver ? target : this
          return safelyMatches(() => leaseMatches(args[0]?.lease)) ? invoke("runtime", value, actualReceiver, args) : Reflect.apply(value, actualReceiver, args)
        }
      } })
    },
    wrapStore(store) {
      const proxy = new Proxy(store, { get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver)
        if (property !== "startStep" || typeof value !== "function") return value
        return function (...args) {
          const actualReceiver = this === receiver || this === proxy ? target : this
          return safelyMatches(() => stepMatches(args[0])) ? invoke("step_start", value, actualReceiver, args) : Reflect.apply(value, actualReceiver, args)
        }
      } })
      return proxy
    },
  })
}
