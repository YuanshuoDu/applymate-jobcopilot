import { createPgRootTaskStore } from "../runtime/subagents/root-task-store.js"
import { sameTaskGraphFinalSummaryBinding, TASK_GRAPH_FINAL_SUMMARY_BINDING } from "../runtime/subagents/task-graph-final-summary-binding.js"

const SUBMIT_IDENTITY_FIELDS = ["userId", "sessionId", "jobId", "fillTurnId", "applicationTaskId", "approvalId", "constraintHash"]
const ARM_SCOPE_FIELDS = [...SUBMIT_IDENTITY_FIELDS, "rootTaskId", "workerTaskId"]
const SUBMIT_START_FIELDS = [...SUBMIT_IDENTITY_FIELDS, "turnId", "workerTaskId", "executionId"]
const CONSTRAINT_HASH = /^[a-f0-9]{64}$/
const EXECUTION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const ADMISSION_PHASES = ["special_owner", "special_hint", "special_source_fence", "special_session_lock", "special_turn_update", "special_root_bind", "special_proof_read", "special_wake_item", "special_wake_events", "special_dispatch_read", "special_dispatch_write", "special_commit", "special_rollback", "special_other", "candidate_owner", "candidate_task_link", "candidate_commit", "candidate_rollback", "candidate_other", "ordinary_session_lock", "ordinary_turn_update", "ordinary_commit", "ordinary_rollback", "ordinary_other"]
const RUNTIME_ERROR_CODES = new Map([["persistence_conflict", "persistence_conflict"], ["turn_execution_failed", "turn_execution_failed"], ["lease_lost", "lease_lost"], ["session_pause_requested", "session_pause_requested"], ["40001", "database_serialization"], ["40P01", "database_deadlock"], ["08006", "database_connection"], ["23505", "database_unique_conflict"], ["42501", "database_permission"]])
const RUNTIME_ERROR_NAMES = new Map([["TurnEnginePersistenceConflict", "persistence_conflict"], ["TurnLeaseError", "turn_lease"], ["SessionPauseRequestedError", "session_pause_requested"], ["TaskGraphVerificationRecovery", "task_graph_verification"]])
const RUNTIME_FAILURE_MODULES = new Set(["canonical-approved-application-submit-settled-resume", "approved-fill-resume-terminal-step", "turn-engine-terminal-commit", "turn-engine-terminal-transaction", "session-gate", "approved-fill-settled-terminal-claim", "approved-fill-settled-terminal-proof", "turn-queue-admission", "turn-queue", "canonical-turn-runtime", "turn-engine", "turn-execution-loop"])
const RUNTIME_CONFLICT_RESOURCES = [[/^TurnEngine persistence conflict: selected-job finalization(?: |$)/, "selected_job_finalization"], [/^TurnEngine persistence conflict: root task \S+ fence$/, "root_task_fence"], [/^TurnEngine persistence conflict: root task \S+ completion$/, "root_completion_cas"], [/^TurnEngine persistence conflict: turn \S+ completion$/, "turn_completion_cas"], [/^TurnEngine persistence conflict: terminal (?:objective history|chronology) \S+$/, "terminal_history"], [/^TurnEngine persistence conflict: event outbox \S+ identity$/, "event_outbox_identity"]]
function safeRuntimeThrowDiagnostic(error) {
  try {
    const value = error && typeof error === "object" ? error : {}, code = typeof value.code === "string" ? RUNTIME_ERROR_CODES.get(value.code) : undefined
    const cause = code ?? RUNTIME_ERROR_NAMES.get(typeof value.name === "string" ? value.name : "") ?? "other", stack = typeof value.stack === "string" ? value.stack : ""
    const frame = stack.split(/\r?\n/).find(line => /[/\\]src[/\\]runtime[/\\]/.test(line) && !line.includes(".test.")), module = frame && /[/\\]([a-z0-9-]+)\.(?:ts|js)(?::\d+)?/i.exec(frame)?.[1]
    const stage = module && RUNTIME_FAILURE_MODULES.has(module) ? module : frame ? "other" : "missing"
    return `stage=${stage} cause=${cause}${cause === "persistence_conflict" ? ` conflict=${runtimeConflictCategory(value.message)}` : ""}`
  } catch { return "stage=other cause=other" }
}
function runtimeConflictCategory(message) { return RUNTIME_CONFLICT_RESOURCES.find(([pattern]) => pattern.test(typeof message === "string" ? message : ""))?.[1] ?? "unclassified" }
function exactKeys(value, fields) { return value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join(",") === [...fields].sort().join(",") }
function validField(value) { return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 256 }
function validConstraintHash(value) { return typeof value === "string" && CONSTRAINT_HASH.test(value) }
function validExecutionId(value) { return typeof value === "string" && EXECUTION_ID.test(value) }
function exactSubmitStart(value) { return exactKeys(value, SUBMIT_START_FIELDS) && SUBMIT_IDENTITY_FIELDS.every(key => key === "constraintHash" ? validConstraintHash(value[key]) : validField(value[key])) && validField(value.turnId) && validField(value.workerTaskId) && validExecutionId(value.executionId) }
function exactScope(value) { return exactKeys(value, ARM_SCOPE_FIELDS) && SUBMIT_IDENTITY_FIELDS.every(key => key === "constraintHash" ? validConstraintHash(value[key]) : validField(value[key])) && validField(value.rootTaskId) && validField(value.workerTaskId) }

/** Test-only transport window and post-terminal/pre-Bull-ack barrier for the exact synthetic Fill. */
export function createSettledMultipartFixtureSupport(emit) {
  let scope, boundExecutionId, terminalArmed = false, releaseTerminal
  const admissionTrace = new Map(), instrumentedPools = new WeakSet(), instrumentedClients = new WeakSet(), clientTraces = new WeakMap()
  const guardTrace = { completionCheck: "none", proofHintCount: 0, signalAborted: false,
    initialBindingPresent: false, latestBindingPresent: false, bindingsSame: false }
  let initialBinding
  let guardDiagnosticEmitted = false
  const notify = code => { try { emit(code) } catch { /* Test-only diagnostics must not affect the Worker. */ } }
  const recordAdmission = (phase, outcome) => {
    if (!ADMISSION_PHASES.includes(phase)) return
    const previous = admissionTrace.get(phase)
    admissionTrace.set(phase, { outcome, count: Math.min(99, (previous?.count ?? 0) + 1) })
  }
  const reportAdmission = commands => {
    if (!commands.includes("report-reviewed-settled-admission")) return false
    notify(`REVIEWED_MULTIPART_ADMISSION_TRACE ${ADMISSION_PHASES.map(phase => { const observed = admissionTrace.get(phase); return `${phase}=${observed?.outcome ?? "none"},${observed?.count ?? 0}` }).join(" ")}`)
    return true
  }
  const instrumentClient = client => {
    if (!client || typeof client !== "object" || instrumentedClients.has(client) || typeof client.query !== "function") return
    instrumentedClients.add(client)
    const originalQuery = client.query
    client.query = function (...args) {
      if (!terminalArmed || !scope) return originalQuery.apply(this, args)
      const config = args[0] && typeof args[0] === "object" ? args[0] : undefined
      const sql = typeof args[0] === "string" ? args[0] : typeof config?.text === "string" ? config.text : ""
      const values = Array.isArray(args[1]) ? args[1] : Array.isArray(config?.values) ? config.values : []
      const statement = sql.replace(/\s+/g, " ").trim().toLowerCase()
      const compactStatement = statement.replace(/\s*,\s*/g, ",")
      const exactScope = values.includes(scope.sessionId) && values.includes(scope.fillTurnId)
      let trace = clientTraces.get(this)
      if (statement === "begin" || statement === "begin isolation level read committed") {
        trace = { kind: undefined, terminalCandidate: statement.includes("isolation level read committed"), proofHints: 0 }
        clientTraces.set(this, trace)
      }
      let phase
      if (trace?.terminalCandidate && !trace.kind && exactScope && statement.startsWith('select turn."id", turn."status", turn."finalresponse"') && statement.includes("for update")) {
        trace.kind = "settled_terminal"
      } else if (trace?.kind === "settled_terminal") {
        if (compactStatement.startsWith('select "id","userid","jobid","sessionid","fillturnid","fillturnsessionid","fillturnuserid" from "application_tasks"')) {
          trace.proofHints = Math.min(2, trace.proofHints + 1)
          guardTrace.proofHintCount = trace.proofHints
        }
      } else if (trace && !trace.kind && exactScope) {
        if (statement.includes('join "agent_turns" as turn') && statement.includes('turn."roottaskid"')) {
          trace.kind = "special"
          phase = "special_owner"
        } else if (statement.includes('join "agent_turns" as turn')) {
          trace.kind = "candidate"
          phase = "candidate_owner"
        } else if (statement.includes('exists (select 1 from "agent_turns" as turn') && statement.includes("for update")) {
          trace.kind = "ordinary"
          phase = "ordinary_session_lock"
        }
      } else if (trace?.kind === "special") {
        phase = statement === "commit" ? "special_commit" : statement === "rollback" ? "special_rollback"
          : statement.includes('select "id","status","checkpoint","workertaskid" from "application_tasks"') ? "special_hint"
            : statement.includes("pg_advisory_xact_lock") || statement.includes("pg_current_xact_id()") ? "special_source_fence"
              : statement.includes('from "agent_sessions"') && statement.includes("for update") && statement.includes('"userid"') && statement.includes('"status"') ? "special_session_lock"
                : statement.includes('update "agent_turns" as turn') ? "special_turn_update" : statement.includes('update "sub_agent_tasks" as root') ? "special_root_bind"
                  : statement.includes('from "agent_items"') ? "special_wake_item" : statement.includes('from "agent_events"') && statement.includes('"itemid"=$3') ? "special_wake_events"
                    : statement.includes('from "agent_outbox" as dispatch') ? "special_dispatch_read" : statement.startsWith('update "agent_outbox"') ? "special_dispatch_write" : "special_proof_read"
      } else if (trace?.kind === "candidate") phase = statement === "commit" ? "candidate_commit" : statement === "rollback" ? "candidate_rollback"
        : statement.includes('select "id" from "application_tasks" where "fillturnid"=$1') ? "candidate_task_link" : "candidate_other"
      else if (trace?.kind === "ordinary") phase = statement === "commit" ? "ordinary_commit" : statement === "rollback" ? "ordinary_rollback"
        : statement.startsWith('update "agent_turns"') ? "ordinary_turn_update" : "ordinary_other"
      const callbackIndex = args.findIndex((value, index) => index > 0 && index === args.length - 1 && typeof value === "function")
      if (callbackIndex >= 0) {
        const callback = args[callbackIndex]
        args[callbackIndex] = (error, result) => { if (phase) recordAdmission(phase, error ? "query_error" : queryOutcome(result, phase)); callback(error, result) }
        const result = originalQuery.apply(this, args)
        if (["special_commit", "special_rollback", "candidate_commit", "candidate_rollback", "ordinary_commit", "ordinary_rollback"].includes(phase)) clientTraces.delete(this)
        return result
      }
      const result = originalQuery.apply(this, args)
      if (phase) void Promise.resolve(result).then(value => recordAdmission(phase, queryOutcome(value, phase)), () => recordAdmission(phase, "query_error"))
      if (["special_commit", "special_rollback", "candidate_commit", "candidate_rollback", "ordinary_commit", "ordinary_rollback"].includes(phase)) clientTraces.delete(this)
      return result
    }
  }
  const instrumentPool = pool => {
    if (!pool || typeof pool !== "object" || instrumentedPools.has(pool) || typeof pool.connect !== "function") return
    instrumentedPools.add(pool)
    const originalConnect = pool.connect
    pool.connect = function (...args) {
      const callbackIndex = args.findIndex((value, index) => index === 0 && typeof value === "function")
      if (callbackIndex >= 0) { const callback = args[callbackIndex]; args[callbackIndex] = (error, client, release) => { if (!error) instrumentClient(client); callback(error, client, release) }; return originalConnect.apply(this, args) }
      return originalConnect.apply(this, args).then(client => { instrumentClient(client); return client })
    }
  }
  const matchesScope = (userId, sessionId, fillTurnId) => scope?.userId === userId && scope?.sessionId === sessionId && scope?.fillTurnId === fillTurnId
  const matchesSubmitScope = candidate => {
    if (!scope || !exactSubmitStart(candidate) || !SUBMIT_IDENTITY_FIELDS.every(key => candidate[key] === scope[key]) || candidate.turnId !== scope.fillTurnId || candidate.workerTaskId !== scope.workerTaskId) return false
    if (boundExecutionId === undefined) { boundExecutionId = candidate.executionId; return true } return boundExecutionId === candidate.executionId
  }
  const armFromCommands = commands => {
    const command = commands.find(value => value.startsWith("arm-reviewed-settled-multipart ")); if (!command || scope) return false
    try { const candidate = JSON.parse(command.slice("arm-reviewed-settled-multipart ".length)); scope = exactScope(candidate) ? Object.freeze(candidate) : undefined } catch { return false }
    if (!scope) return false; notify("REVIEWED_MULTIPART_SETTLED_TRANSPORT_ARMED"); return true
  }
  const armTerminalFromCommands = commands => {
    const command = commands.find(value => value.startsWith("arm-reviewed-settled-terminal ")); if (!command || terminalArmed) return false
    const fillTurnId = command.slice("arm-reviewed-settled-terminal ".length)
    if (fillTurnId !== scope?.fillTurnId || !fillTurnId || fillTurnId.trim() !== fillTurnId) return false
    terminalArmed = true; initialBinding = undefined; admissionTrace.clear(); Object.assign(guardTrace, { completionCheck: "none", proofHintCount: 0,
      signalAborted: false, initialBindingPresent: false, latestBindingPresent: false, bindingComparisonAvailable: false, bindingsSame: false })
    guardDiagnosticEmitted = false; notify("REVIEWED_MULTIPART_TERMINAL_BARRIER_ARMED"); return true
  }
  const release = () => { const resolve = releaseTerminal; releaseTerminal = undefined; resolve?.() }
  const releaseFromCommands = commands => { const reported = reportAdmission(commands); if (!commands.includes("release-reviewed-settled-terminal") || !releaseTerminal) return reported; release(); return true }
  const wrapRuntimeFactory = createRuntime => async (pool, options) => {
    instrumentPool(pool)
    const sourceStore = options.rootTaskStore ?? createPgRootTaskStore(pool)
    let initialFillTaskId
    const rootTaskStore = new Proxy(sourceStore, { get(target, key) {
      if (key !== "checkCompletion") return Reflect.get(target, key, target)
      return async input => {
        const isExact = matchesScope(input?.lease?.userId, input?.lease?.sessionId, input?.lease?.turnId) && input?.rootTaskId === scope.rootTaskId
        const isGuard = isExact && input?.client && input?.terminalAdmission !== undefined
        const isSettledPreparationCheck = input?.taskGraphVerification === true && input?.nativeVerificationPassed === false
          && input?.requireTaskGraph === true && input?.client === undefined && input?.terminalAdmission === undefined
        let result
        try { result = await Reflect.apply(target.checkCompletion, target, [input]) }
        catch (error) { if (isGuard) guardTrace.completionCheck = "threw"; throw error }
        const binding = result?.ok === true ? result[TASK_GRAPH_FINAL_SUMMARY_BINDING] : undefined
        if (isExact && !input?.client && result?.ok === true && Array.isArray(binding?.members) && binding.members.length === 1) {
          initialFillTaskId = binding.members[0]?.taskId
        }
        if (terminalArmed && isExact && isSettledPreparationCheck && result?.ok === true && binding && initialBinding === undefined) {
          try { initialBinding = binding } catch { initialBinding = undefined }
        }
        if (!isGuard) return result
        guardTrace.initialBindingPresent = initialBinding !== undefined && initialBinding !== null
        guardTrace.latestBindingPresent = binding !== undefined && binding !== null
        guardTrace.bindingComparisonAvailable = false
        guardTrace.bindingsSame = false
        if (guardTrace.initialBindingPresent && guardTrace.latestBindingPresent) {
          try {
            guardTrace.bindingsSame = sameTaskGraphFinalSummaryBinding(initialBinding, binding)
            guardTrace.bindingComparisonAvailable = true
          } catch { /* diagnostic failure must not change completion behavior */ }
        }
        if (result?.ok !== true) guardTrace.completionCheck = "rejected"
        else if (!binding) guardTrace.completionCheck = "missing_binding"
        else {
          const member = binding.members?.[0]
          const matches = binding.rootTaskId === scope.rootTaskId && Number.isSafeInteger(binding.graphRevision) && binding.graphRevision > 0
            && binding.members?.length === 1 && member?.taskId === initialFillTaskId && member.templateId === "application_filler"
            && member.role === "application_filler" && member.taskType === "application_fill_for_review" && member.taskStatus === "completed"
          guardTrace.completionCheck = matches ? "filler_projection_match" : "filler_projection_mismatch"
        }
        return result
      }
    } })
    const runtime = await createRuntime(pool, { ...options, rootTaskStore })
    return { ...runtime, execute: async input => {
      if (!terminalArmed) return runtime.execute(input)
      const exactLease = matchesScope(input?.lease?.userId, input?.lease?.sessionId, input?.lease?.turnId)
      notify(exactLease ? "REVIEWED_MULTIPART_TERMINAL_RUNTIME_EXECUTE_ENTERED" : "REVIEWED_MULTIPART_TERMINAL_RUNTIME_SCOPE_MISMATCH")
      let result
      try { result = await runtime.execute(input) }
      catch (error) {
        notify("REVIEWED_MULTIPART_TERMINAL_RUNTIME_THROWN")
        const diagnostic = safeRuntimeThrowDiagnostic(error)
        notify(`REVIEWED_MULTIPART_TERMINAL_RUNTIME_THROW_DIAGNOSTIC ${diagnostic}`)
        guardTrace.signalAborted = input?.signal?.aborted === true
        if (!guardDiagnosticEmitted && guardTrace.proofHintCount > 0
          && diagnostic.includes("conflict=selected_job_finalization")) {
          if (guardTrace.completionCheck === "none" || guardTrace.completionCheck === "threw") {
            guardTrace.initialBindingPresent = initialBinding !== undefined && initialBinding !== null
            guardTrace.latestBindingPresent = false
            guardTrace.bindingComparisonAvailable = false
            guardTrace.bindingsSame = false
          }
          guardDiagnosticEmitted = true
          notify(`REVIEWED_MULTIPART_TERMINAL_GUARD_DIAGNOSTIC completionCheck=${guardTrace.completionCheck} proofHints=${guardTrace.proofHintCount} signalAborted=${guardTrace.signalAborted} initialBindingPresent=${guardTrace.initialBindingPresent} latestBindingPresent=${guardTrace.latestBindingPresent} bindingComparisonAvailable=${guardTrace.bindingComparisonAvailable} bindingsSame=${guardTrace.bindingsSame}`)
        }
        throw error
      }
      if (!exactLease) return result
      if (result?.status !== "completed") {
        notify("REVIEWED_MULTIPART_TERMINAL_RUNTIME_RETURNED_OTHER")
        return result
      }
      terminalArmed = false
      await new Promise(resolve => {
        releaseTerminal = resolve
        notify("REVIEWED_MULTIPART_TERMINAL_RUNTIME_RETURNED_COMPLETED")
        notify("REVIEWED_MULTIPART_TERMINAL_COMMITTED_ACK_HELD")
      })
      notify("REVIEWED_MULTIPART_TERMINAL_ACK_RELEASED")
      return result
    } }
  }
  return { armFromCommands, armTerminalFromCommands, releaseFromCommands, release, matchesScope,
    matchesSubmitScope, get transportArmed() { return scope !== undefined }, wrapRuntimeFactory }
}

function queryOutcome(result, phase) {
  if (["special_commit", "special_rollback", "candidate_commit", "candidate_rollback", "ordinary_commit", "ordinary_rollback"].includes(phase)) return "ok"
  const count = Array.isArray(result?.rows) ? result.rows.length : result?.rowCount
  if (!Number.isSafeInteger(count) || count < 0) return "other"
  return count === 0 ? "zero" : count === 1 ? "one" : "multiple"
}
