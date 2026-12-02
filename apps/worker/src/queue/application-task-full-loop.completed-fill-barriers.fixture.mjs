export const COMPLETED_FILL_STOP_FIRST_ARMED = "COMPLETED_FILL_STOP_FIRST_ARMED"
export const COMPLETED_FILL_GRANT_FIRST_ACK_HELD = "COMPLETED_FILL_GRANT_FIRST_ACK_HELD"

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

function unavailable() {
  return new Error("completed_fill_stop_barrier_unavailable")
}

function acknowledgementStatus(value, token) {
  if (value === null || typeof value !== "object") return null
  const prototype = Object.getPrototypeOf(value)
  if ((prototype !== Object.prototype && prototype !== null) || Reflect.ownKeys(value).length !== 2
    || Object.getOwnPropertyDescriptor(value, "attemptToken")?.value !== token) return null
  const status = Object.getOwnPropertyDescriptor(value, "status")?.value
  return status === "started" || status === "not_started" || status === "uncertain" ? status : null
}

async function closeTransport(handle) {
  if (!handle) return "closed"
  const result = handle.close()
  return result instanceof Promise && await result === "closed" ? "closed" : "uncertain"
}

/** One isolated attempt. The caller owns the real Stop request and the original inert transport factory. */
export function createCompletedFillStopOrderBarriers({ order, prepareTransport, reportPhase }) {
  const phase = order === "stop-first" ? COMPLETED_FILL_STOP_FIRST_ARMED
    : order === "grant-first" ? COMPLETED_FILL_GRANT_FIRST_ACK_HELD : null
  if (!phase || typeof prepareTransport !== "function" || typeof reportPhase !== "function") throw unavailable()

  const cancelled = deferred()
  // Either the real continuation settled or the original handle confirmed it cannot send later.
  const dispatch = deferred()
  let prepared = false
  let binding
  let transport
  let continued = false
  let entered = false
  let resume
  let closing

  function close() {
    if (closing) return closing
    const completion = deferred()
    closing = completion.promise
    resume?.()
    resume = undefined
    cancelled.resolve()

    const cleanup = transport ? closeTransport(transport)
      : binding ? binding.then(closeTransport) : Promise.resolve("closed")
    void cleanup.then(status => {
      if (status === "closed") dispatch.resolve()
      completion.resolve(status)
    }, () => completion.resolve("uncertain"))
    return closing
  }

  function release(marker) {
    if (closing || marker !== phase || !resume) return false
    const proceed = resume
    resume = undefined
    proceed()
    return true
  }

  async function waitForRelease() {
    if (closing || entered) throw unavailable()
    entered = true
    const released = deferred()
    resume = released.resolve
    await Promise.race([Promise.all([reportPhase(phase), released.promise]), cancelled.promise])
    if (closing) throw unavailable()
  }

  async function afterArmed(signal) {
    if (order !== "stop-first") return
    const abort = () => { void close() }
    try {
      if (!transport || closing || signal.aborted) throw unavailable()
      signal.addEventListener("abort", abort, { once: true })
      await waitForRelease()
      if (closing || signal.aborted) throw unavailable()
    } catch {
      void close()
      throw unavailable()
    } finally {
      signal.removeEventListener("abort", abort)
    }
  }

  async function continueOnce(signal, attemptToken) {
    if (continued) {
      void close()
      await dispatch.promise
      throw unavailable()
    }
    if (closing || signal.aborted) {
      void close()
      throw unavailable()
    }
    continued = true
    const abort = () => { void close() }
    signal.addEventListener("abort", abort, { once: true })
    try {
      try {
        const original = transport.continue(signal)
        if (original instanceof Promise) void original.then(dispatch.resolve, () => dispatch.resolve())
        else void close()
      } catch {
        // A synchronous throw supplies no continuation promise to join.
        void close()
      }

      const acknowledgement = await dispatch.promise
      if (closing || signal.aborted) throw unavailable()
      const status = acknowledgementStatus(acknowledgement, attemptToken)
      if (!status) throw unavailable()
      if (order === "grant-first" && status === "started") {
        await waitForRelease()
        if (acknowledgementStatus(acknowledgement, attemptToken) !== "started") throw unavailable()
      }
      if (closing || signal.aborted) throw unavailable()
      return acknowledgement
    } catch {
      void close()
      throw unavailable()
    } finally {
      signal.removeEventListener("abort", abort)
    }
  }

  return Object.freeze({
    afterArmed,
    async prepareTransport(page, intent, attemptToken) {
      if (closing || prepared || typeof attemptToken !== "string" || !attemptToken.length || attemptToken.length > 64) return null
      prepared = true
      try {
        const adapter = await prepareTransport(page, intent, attemptToken)
        if (closing || typeof adapter?.prepareHeld !== "function" || typeof adapter.observeReceipt !== "function") return null
        const placeApprovedResume = adapter.placeApprovedResume
        if (placeApprovedResume !== undefined && typeof placeApprovedResume !== "function") return null
        return Object.freeze({
          ...(placeApprovedResume ? { placeApprovedResume: placeApprovedResume.bind(adapter) } : {}),
          async prepareHeld(request, token) {
            if (closing || binding || token !== attemptToken) return null
            binding = Promise.resolve().then(() => closing ? null : adapter.prepareHeld(request, token))
            try {
              transport = await binding
              if (!transport) return null
              if (closing || transport.attemptToken !== token || typeof transport.continue !== "function"
                || typeof transport.close !== "function") {
                void close()
                return null
              }
              return Object.freeze({ attemptToken: token, continue: signal => continueOnce(signal, token), close })
            } catch {
              void close()
              return null
            }
          },
          observeReceipt: adapter.observeReceipt.bind(adapter),
        })
      } catch {
        return null
      }
    },
    release,
    close,
  })
}
