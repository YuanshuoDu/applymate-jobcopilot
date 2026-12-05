const PHASES = Object.freeze({ "stop-first": "armed_before_grant", "grant-first": "ack_before_release" })

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

function exactAck(value, token) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  try {
    const keys = Reflect.ownKeys(value)
    return keys.length === 2 && keys.every(key => key === "status" || key === "attemptToken")
      && Object.getOwnPropertyDescriptor(value, "status")?.value === "started"
      && Object.getOwnPropertyDescriptor(value, "attemptToken")?.value === token
  } catch { return false }
}

/** Test-only one-shot barrier for a real held request; it never creates an ACK or request. */
export function createCompletedFillStopBarriers(order) {
  const phase = PHASES[order]
  if (!Object.hasOwn(PHASES, order) || !phase) throw new Error("completed_fill_barrier_order_invalid")
  const observed = deferred(), released = deferred(), closed = deferred()
  let seen = false, releasedOnce = false, closedOnce = false, continueOnce = false, decoratedOnce = false
  let activeClose

  function arrive(signal) {
    if (closedOnce || seen) throw new Error("completed_fill_barrier_phase_unavailable")
    seen = true
    observed.resolve(phase)
    return waitForRelease(signal)
  }

  async function waitForRelease(signal) {
    let onAbort
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(new Error("completed_fill_barrier_closed"))
      if (signal?.aborted) onAbort()
      else signal?.addEventListener("abort", onAbort, { once: true })
    })
    try { await Promise.race([released.promise, closed.promise.then(() => { throw new Error("completed_fill_barrier_closed") }), aborted]) }
    finally { if (onAbort) signal?.removeEventListener("abort", onAbort) }
    if (closedOnce || signal?.aborted || !releasedOnce) throw new Error("completed_fill_barrier_closed")
  }

  function release(candidate) {
    if (candidate !== phase || !seen || releasedOnce || closedOnce) return false
    releasedOnce = true
    released.resolve()
    return true
  }

  function decorateTransport(value) {
    if (closedOnce || decoratedOnce) throw new Error("completed_fill_barrier_transport_unavailable")
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("completed_fill_barrier_transport_invalid")
    let keys, request, attemptToken, proceed, finish
    try {
      keys = Reflect.ownKeys(value)
      const get = name => Object.getOwnPropertyDescriptor(value, name)?.value
      request = get("request"), attemptToken = get("attemptToken"), proceed = get("continue"), finish = get("close")
    } catch { throw new Error("completed_fill_barrier_transport_invalid") }
    if (keys.length !== 4 || !["request", "attemptToken", "continue", "close"].every(key => keys.includes(key))
      || !request || typeof attemptToken !== "string" || !attemptToken || typeof proceed !== "function" || typeof finish !== "function") {
      throw new Error("completed_fill_barrier_transport_invalid")
    }
    decoratedOnce = true
    let closePromise
    activeClose = () => closePromise ??= Promise.resolve().then(() => finish.call(value))
    return Object.freeze({ request, attemptToken,
      async continue(signal) {
        if (continueOnce || closedOnce || signal?.aborted) throw new Error("completed_fill_barrier_continue_unavailable")
        continueOnce = true
        let onAbort
        const aborted = new Promise((_, reject) => {
          onAbort = () => reject(new Error("completed_fill_barrier_closed"))
          if (signal?.aborted) onAbort()
          else signal?.addEventListener("abort", onAbort, { once: true })
        })
        let ack
        let pending
        try { pending = proceed.call(value, signal) }
        catch (error) { pending = Promise.reject(error) }
        try {
          ack = await Promise.race([
            Promise.resolve(pending),
            closed.promise.then(() => { throw new Error("completed_fill_barrier_closed") }),
            aborted,
          ])
        } finally { if (onAbort) signal?.removeEventListener("abort", onAbort) }
        if (!exactAck(ack, attemptToken)) throw new Error("completed_fill_barrier_ack_unverified")
        if (order === "grant-first") await arrive(signal)
        if (closedOnce || signal?.aborted) throw new Error("completed_fill_barrier_closed")
        return ack
      },
      close() {
        if (!closedOnce) { closedOnce = true; closed.resolve() }
        return activeClose()
      },
    })
  }

  return Object.freeze({ phase,
    afterArmed(signal) { return order === "stop-first" ? arrive(signal) : undefined },
    decorateTransport,
    waitForPhase(candidate) {
      if (candidate !== phase) return Promise.reject(new Error("completed_fill_barrier_phase_unavailable"))
      return Promise.race([observed.promise, closed.promise.then(() => { throw new Error("completed_fill_barrier_closed") })])
    },
    release,
    close() {
      if (!closedOnce) { closedOnce = true; closed.resolve() }
      return activeClose ? activeClose() : Promise.resolve("closed")
    },
  })
}
