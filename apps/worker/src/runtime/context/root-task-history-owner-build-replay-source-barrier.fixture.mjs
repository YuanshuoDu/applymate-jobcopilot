export function createOwnerBuildReplaySourceReadBarrier(marker) {
  let gate = Promise.resolve(false), release = () => undefined, armed = false, waiting = false
  return {
    arm() {
      if (armed || waiting) return false
      gate = new Promise(resolve => { release = resolve }); armed = true
      marker("OWNER_BUILD_REPLAY_SOURCE_READ_ARMED")
      return true
    },
    release() { if (!waiting) return false; release(true); return true },
    async wait() {
      if (!armed) return false
      armed = false; waiting = true
      marker("OWNER_BUILD_REPLAY_SOURCE_READ_HELD")
      const resumed = await gate
      waiting = false
      return resumed === true
    },
    close() { release(false) },
  }
}

export function createOwnerBuildProbeIdentityBinding(marker) {
  let identity
  return {
    bind(line, phase) {
      const prefix = "bind-probe-identity "
      if (!line.startsWith(prefix)) return false
      let value
      try { value = JSON.parse(line.slice(prefix.length)) } catch { return false }
      if (phase !== "capture" || identity || !value || Array.isArray(value)
        || Object.keys(value).sort().join(",") !== "rootTaskId,turnId"
        || typeof value.turnId !== "string" || !value.turnId.length
        || typeof value.rootTaskId !== "string" || !value.rootTaskId.length) return false
      identity = Object.freeze({ turnId: value.turnId, rootTaskId: value.rootTaskId })
      marker("OWNER_BUILD_PROBE_IDENTITY_BOUND")
      return true
    },
    read: () => identity,
  }
}

export async function awaitOwnerBuildSourceRead(query, statement, args, source, scope, reads, control) {
  await control?.waitAtReplaySourceRead?.()
  try {
    const result = await query(statement, ...args)
    reads.replay = true
    return result
  } catch (error) {
    const code = error && typeof error === "object" ? error.code : undefined
    if (code === "55P03") {
      if (source === scope?.removed) reads.lockedRemovedSource = true
      if (source === scope?.retained) reads.lockedRetainedSource = true
    } else reads.replay = true
    throw error
  }
}
