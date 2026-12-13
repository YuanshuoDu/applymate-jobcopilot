function validText(value) { return typeof value === "string" && value.length > 0 && value.length <= 160 && value.trim() === value }

function validLocator(value) {
  return value && Object.keys(value).sort().join(",") === "rootTaskId,sessionId,turnId"
    && Object.values(value).every(validText)
}

function validExpected(value) {
  const scope = value?.historyScope
  if (!value || Object.keys(value).sort().join(",") !== "historyScope,ownerId,probeSessionId"
    || !validText(value.ownerId) || !validText(value.probeSessionId)
    || !scope || Object.keys(scope).sort().join(",") !== "removed,retained"
    || !validLocator(scope.removed) || !validLocator(scope.retained)) return false
  return scope.removed.sessionId !== value.probeSessionId && scope.retained.sessionId !== value.probeSessionId
    && JSON.stringify(scope.removed) !== JSON.stringify(scope.retained)
}

function validProbeIdentity(value) {
  return value && Object.keys(value).sort().join(",") === "rootTaskId,turnId"
    && validText(value.turnId) && validText(value.rootTaskId)
}

export function createOwnerBuildReplaySourceReadBarrier(marker, expected) {
  let state = "idle", generation = 0, token, identity, releaseGate, finishGate, releaseCount = 0, outcomes
  const reset = () => {
    token = Object.freeze({ generation: ++generation })
    outcomes = new Set()
    releaseCount = 0
    let resolve
    releaseGate = new Promise(done => { resolve = done })
    finishGate = resolve
  }
  const invalidate = () => { state = "invalid"; finishGate?.(false) }
  const locatorFor = query => [expected?.historyScope?.removed, expected?.historyScope?.retained]
    .find(source => source?.sessionId === query?.sessionId && source.turnId === query.turnId && source.rootTaskId === query.rootTaskId)
  return {
    arm(probe) {
      if (!validExpected(expected) || !validProbeIdentity(probe) || !["idle", "consumed", "cancelled", "invalid"].includes(state)) return false
      reset()
      identity = Object.freeze({ turnId: probe.turnId, rootTaskId: probe.rootTaskId })
      state = "armed"
      marker("OWNER_BUILD_REPLAY_SOURCE_READ_ARMED")
      return true
    },
    async waitAtReplaySourceRead() {
      if (state === "armed") {
        state = "held"
        marker("OWNER_BUILD_REPLAY_SOURCE_READ_HELD")
      }
      if (state === "held") return await releaseGate === true ? token : null
      return state === "released" ? token : null
    },
    release() {
      if (state !== "held" || releaseCount !== 0) { invalidate(); return false }
      releaseCount = 1
      state = "released"
      finishGate?.(true)
      marker("OWNER_BUILD_REPLAY_SOURCE_READ_RELEASED")
      return true
    },
    record(tokenValue, query, code) {
      if (state !== "released" || tokenValue !== token || !query || !validText(query.ownerId)
        || !validText(query.sessionId) || !validText(query.turnId) || !validText(query.rootTaskId)) {
        invalidate()
        return false
      }
      const source = locatorFor(query)
      if (!source || query.ownerId !== expected.ownerId || code !== "55P03") {
        invalidate()
        return false
      }
      const key = source === expected.historyScope.removed ? "removed" : "retained"
      if (outcomes.has(key)) { invalidate(); return false }
      outcomes.add(key)
      return true
    },
    consume(metadata) {
      const valid = state === "released" && releaseCount === 1 && outcomes?.size === 2
        && metadata?.userId === expected.ownerId && metadata?.sessionId === expected.probeSessionId
        && metadata?.turnId === identity?.turnId && metadata?.taskId === identity?.rootTaskId
      state = "consumed"
      return valid
    },
    close() {
      if (state !== "consumed") state = "cancelled"
      finishGate?.(false)
    },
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
      if (phase !== "capture" || identity || !validProbeIdentity(value)) return false
      identity = Object.freeze({ turnId: value.turnId, rootTaskId: value.rootTaskId })
      marker("OWNER_BUILD_PROBE_IDENTITY_BOUND")
      return true
    },
    read: () => identity,
  }
}

export async function awaitOwnerBuildSourceRead(query, statement, args, reads, control) {
  const token = await control?.waitAtReplaySourceRead?.()
  if (!token) {
    reads.replay = true
    throw new Error("owner_build_replay_source_read_not_released")
  }
  const values = Array.isArray(args[0]) ? args[0] : statement?.values
  const identity = { sessionId: values?.[0], ownerId: values?.[1], turnId: values?.[2], rootTaskId: values?.[3] }
  try {
    const result = await query(statement, ...args)
    control?.recordReplaySourceRead?.(token, identity, undefined)
    reads.replay = true
    return result
  } catch (error) {
    const code = error && typeof error === "object" ? error.code : undefined
    if (!control?.recordReplaySourceRead?.(token, identity, code)) reads.replay = true
    throw error
  }
}
