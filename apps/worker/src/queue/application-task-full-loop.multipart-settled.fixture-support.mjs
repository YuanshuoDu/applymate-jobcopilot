const ID_FIELDS = ["userId", "sessionId", "fillTurnId", "applicationTaskId", "rootTaskId", "approvalId"]

function exactScope(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join(",") === [...ID_FIELDS].sort().join(",")
    && ID_FIELDS.every(key => typeof value[key] === "string" && value[key].trim() === value[key] && value[key].length > 0 && value[key].length <= 256)
}

/** Test-only transport window and post-terminal/pre-Bull-ack barrier for the exact synthetic Fill. */
export function createSettledMultipartFixtureSupport(emit) {
  let scope, terminalArmed = false, releaseTerminal
  const matchesScope = (userId, sessionId, fillTurnId) => scope?.userId === userId && scope?.sessionId === sessionId && scope?.fillTurnId === fillTurnId
  const armFromCommands = commands => {
    const command = commands.find(value => value.startsWith("arm-reviewed-settled-multipart "))
    if (!command || scope) return false
    try { scope = exactScope(JSON.parse(command.slice("arm-reviewed-settled-multipart ".length))) ? Object.freeze(JSON.parse(command.slice("arm-reviewed-settled-multipart ".length))) : undefined }
    catch { return false }
    if (!scope) return false
    emit("REVIEWED_MULTIPART_SETTLED_TRANSPORT_ARMED")
    return true
  }
  const armTerminalFromCommands = commands => {
    const command = commands.find(value => value.startsWith("arm-reviewed-settled-terminal "))
    if (!command || terminalArmed) return false
    const fillTurnId = command.slice("arm-reviewed-settled-terminal ".length)
    if (fillTurnId !== scope?.fillTurnId || !fillTurnId || fillTurnId.trim() !== fillTurnId) return false
    terminalArmed = true
    emit("REVIEWED_MULTIPART_TERMINAL_BARRIER_ARMED")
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
      const result = await runtime.execute(input)
      if (!terminalArmed || result?.status !== "completed" || !matchesScope(input?.lease?.userId, input?.lease?.sessionId, input?.lease?.turnId)) return result
      terminalArmed = false
      await new Promise(resolve => {
        releaseTerminal = resolve
        emit("REVIEWED_MULTIPART_TERMINAL_COMMITTED_ACK_HELD")
      })
      emit("REVIEWED_MULTIPART_TERMINAL_ACK_RELEASED")
      return result
    } }
  }
  return { armFromCommands, armTerminalFromCommands, releaseFromCommands, release, matchesScope,
    get transportArmed() { return scope !== undefined }, wrapRuntimeFactory }
}
