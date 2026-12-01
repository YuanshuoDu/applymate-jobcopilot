import { request as httpsRequest } from "node:https"
import { connect as tlsConnect } from "node:tls"

function trackClose(stream, stop, onClose) {
  const part = { stream, closed: false, destroying: false }
  stream.on("error", stop)
  stream.once("close", () => {
    part.closed = true
    onClose()
  })
  return part
}

function destroyOpen(part) {
  if (!part || part.closed || part.destroying) return
  part.destroying = true
  try { part.stream.destroy() } catch { /* Wait for the close event. */ }
}

/** Binds one invocation to the reviewed capture and the fixture socket. */
export function createStage8Transport({ socketPath, ca, host, path, headers, attemptToken, proof, onStarted }) {
  let claimed = false, stopping = false, creatingRequest = false, ownershipUncertain = false
  let socketAttempted = false, acknowledged = false
  let request, socket, signal
  let resolveStarted, resolveClosed, resolveResponse
  const started = new Promise(resolve => { resolveStarted = resolve })
  const closed = new Promise(resolve => { resolveClosed = resolve })
  const response = new Promise(resolve => { resolveResponse = resolve })

  function proveClosed() {
    if (creatingRequest || (!stopping && !acknowledged) || (request && !request.closed) || (socket && !socket.closed)) return
    signal?.removeEventListener("abort", stop)
    resolveResponse(null)
    if (ownershipUncertain) {
      // The isolated process must contain an invocation whose resources cannot be accounted for.
      resolveClosed("uncertain")
      return
    }
    resolveClosed("closed")
    if (!acknowledged) resolveStarted({ status: socketAttempted || request ? "uncertain" : "not_started", attemptToken })
  }

  function stop() {
    stopping = true
    resolveResponse(null)
    destroyOpen(request)
    destroyOpen(socket)
    proveClosed()
  }

  function onClose() {
    if (!acknowledged && !stopping) stop()
    else proveClosed()
  }

  function receive(incoming) {
    incoming.on("error", () => resolveResponse(null))
    if (stopping) return incoming.destroy()
    incoming.pause()
    resolveResponse(incoming)
  }

  function start(capture) {
    let ended = false, flushed = false
    const acknowledge = () => {
      if (!ended || !flushed || stopping || acknowledged || socket.stream.authorized !== true) return
      try {
        onStarted({ capture, response, abort: stop })
        if (stopping) return
        acknowledged = true
        resolveStarted({ status: "started", attemptToken })
      } catch { stop() }
    }

    const createConnection = () => {
      if (!creatingRequest || stopping || socketAttempted) throw new Error("stage8_connection_unavailable")
      socketAttempted = true
      try {
        socket = trackClose(tlsConnect({ path: socketPath, servername: host, ca, rejectUnauthorized: true }), stop, onClose)
        socket.stream.once("secureConnect", acknowledge)
        return socket.stream
      } catch {
        ownershipUncertain = true
        throw new Error("stage8_connection_unavailable")
      }
    }

    // Keep ownership proof pending until request construction has returned.
    creatingRequest = true
    try {
      // With no Agent and our single connection factory, HTTPS can only use the tracked Unix-socket TLS connection.
      request = trackClose(httpsRequest({
        hostname: host, path, method: "POST", headers: headers(capture), createConnection,
      }, receive), stop, onClose)
      if (!socket) return stop()
      request.stream.once("finish", () => {
        flushed = true
        acknowledge()
      })
      request.stream.once("socket", assigned => {
        if (stopping) return
        if (assigned !== socket.stream) {
          ownershipUncertain = true
          return stop()
        }
        try {
          request.stream.end(capture.body)
          ended = true
          acknowledge()
        } catch { stop() }
      })
    } catch {
      if (socketAttempted && !request) ownershipUncertain = true
      stop()
    } finally {
      creatingRequest = false
      if (stopping) stop()
    }
  }

  return Object.freeze({
    attemptToken,
    continue(nextSignal) {
      // A repeated call waits for termination before returning uncertainty.
      if (claimed) return Promise.all([started, closed]).then(() => ({ status: "uncertain", attemptToken }))
      claimed = true
      signal = nextSignal
      if (stopping || signal.aborted) {
        stop()
        return started
      }
      signal.addEventListener("abort", stop, { once: true })
      void proof.then(capture => {
        if (stopping) return
        if (capture.status === "bound") start(capture)
        else stop()
      }, stop)
      return started
    },
    close() {
      stop()
      return closed
    },
  })
}
