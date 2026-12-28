const SUBMIT_IDENTITY_FIELDS = ["userId", "sessionId", "jobId", "fillTurnId", "applicationTaskId", "approvalId", "constraintHash"]
const LINEAGE_FIELDS = ["rootTaskId"]
const ARM_SCOPE_FIELDS = [...SUBMIT_IDENTITY_FIELDS, ...LINEAGE_FIELDS, "workerTaskId"]
const SUBMIT_START_FIELDS = [...SUBMIT_IDENTITY_FIELDS, "turnId", "workerTaskId", "executionId"]
const CONSTRAINT_HASH = /^[a-f0-9]{64}$/
const EXECUTION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function exactKeys(value, fields) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join(",") === [...fields].sort().join(",")
}

function validField(value) {
  return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 256
}

function validConstraintHash(value) {
  return typeof value === "string" && CONSTRAINT_HASH.test(value)
}

function validExecutionId(value) {
  return typeof value === "string" && EXECUTION_ID.test(value)
}

function exactSubmitStart(value) {
  return exactKeys(value, SUBMIT_START_FIELDS)
    && SUBMIT_IDENTITY_FIELDS.every(key => key === "constraintHash" ? validConstraintHash(value[key]) : validField(value[key]))
    && validField(value.turnId) && validField(value.workerTaskId) && validExecutionId(value.executionId)
}

function exactScope(value) {
  if (!exactKeys(value, ARM_SCOPE_FIELDS)) return false
  if (!SUBMIT_IDENTITY_FIELDS.every(key => key === "constraintHash" ? validConstraintHash(value[key]) : validField(value[key]))) return false
  return LINEAGE_FIELDS.every(key => validField(value[key])) && validField(value.workerTaskId)
}

/** Test-only transport window and post-terminal/pre-Bull-ack barrier for the exact synthetic Fill. */
export function createSettledMultipartFixtureSupport(emit) {
  let scope, boundExecutionId, terminalArmed = false, releaseTerminal
  const notify = code => { try { emit(code) } catch { /* Test-only diagnostics must not affect the Worker. */ } }
  const matchesScope = (userId, sessionId, fillTurnId) => scope?.userId === userId && scope?.sessionId === sessionId && scope?.fillTurnId === fillTurnId
  const matchesSubmitScope = candidate => {
    if (!scope || !exactSubmitStart(candidate) || !SUBMIT_IDENTITY_FIELDS.every(key => candidate[key] === scope[key])
      || candidate.turnId !== scope.fillTurnId || candidate.workerTaskId !== scope.workerTaskId) return false
    if (boundExecutionId === undefined) { boundExecutionId = candidate.executionId; return true }
    return boundExecutionId === candidate.executionId
  }
  const armFromCommands = commands => {
    const command = commands.find(value => value.startsWith("arm-reviewed-settled-multipart "))
    if (!command || scope) return false
    try {
      const candidate = JSON.parse(command.slice("arm-reviewed-settled-multipart ".length))
      scope = exactScope(candidate) ? Object.freeze(candidate) : undefined
    }
    catch { return false }
    if (!scope) return false
    notify("REVIEWED_MULTIPART_SETTLED_TRANSPORT_ARMED")
    return true
  }
  const armTerminalFromCommands = commands => {
    const command = commands.find(value => value.startsWith("arm-reviewed-settled-terminal "))
    if (!command || terminalArmed) return false
    const fillTurnId = command.slice("arm-reviewed-settled-terminal ".length)
    if (fillTurnId !== scope?.fillTurnId || !fillTurnId || fillTurnId.trim() !== fillTurnId) return false
    terminalArmed = true
    notify("REVIEWED_MULTIPART_TERMINAL_BARRIER_ARMED")
    return true
  }
  const release = () => { const resolve = releaseTerminal; releaseTerminal = undefined; resolve?.() }
  const releaseFromCommands = commands => {
    if (!commands.includes("release-reviewed-settled-terminal") || !releaseTerminal) return false
    release()
    return true
  }
  const wrapRuntimeFactory = createRuntime => async (pool, options) => {
    const runtime = await createRuntime(pool, options)
    return { ...runtime, execute: async input => {
      if (!terminalArmed) return runtime.execute(input)
      const exactLease = matchesScope(input?.lease?.userId, input?.lease?.sessionId, input?.lease?.turnId)
      notify(exactLease ? "REVIEWED_MULTIPART_TERMINAL_RUNTIME_EXECUTE_ENTERED" : "REVIEWED_MULTIPART_TERMINAL_RUNTIME_SCOPE_MISMATCH")
      let result
      try { result = await runtime.execute(input) }
      catch (error) {
        notify("REVIEWED_MULTIPART_TERMINAL_RUNTIME_THROWN")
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
