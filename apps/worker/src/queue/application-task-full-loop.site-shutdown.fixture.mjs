import { unlink } from "node:fs/promises"

const SHUTDOWN_TIMEOUT_MS = 5_000
const INPUT_CLOSE_TIMEOUT_MS = 1_000

function beginServerClose(server) {
  return new Promise(resolve => {
    try {
      server.close(error => resolve(error ? false : true))
    } catch {
      resolve(false)
    }
  })
}

async function waitForCloseResults(closures, timeoutMs) {
  let timer
  const settled = Promise.allSettled(closures).then(results => ({ kind: "settled", results }))
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs)
  })
  try { return await Promise.race([settled, timeout]) }
  finally { if (timer) clearTimeout(timer) }
}

function destroyOwnedInput(input) {
  return new Promise(resolve => {
    let timer, settled = false, failed = false
    const finish = closed => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      input.off("close", onClose)
      if (closed) input.off("error", onError)
      else input.once("close", () => input.off("error", onError))
      resolve({ ok: closed && !failed })
    }
    const onClose = () => finish(true)
    const onError = () => { failed = true }
    input.once("close", onClose)
    input.on("error", onError)
    timer = setTimeout(() => finish(false), INPUT_CLOSE_TIMEOUT_MS)
    try {
      if (typeof input.destroy !== "function") { failed = true; finish(false); return }
      input.destroy()
    } catch { failed = true; finish(false) }
  })
}

/** Close only servers and connections explicitly owned by the synthetic site fixture. */
export async function closeSiteFixtureResources({
  servers, heldResponses, socketSets, socketPaths, unlinkPath = unlink, timeoutMs = SHUTDOWN_TIMEOUT_MS,
}) {
  const closures = servers.map(beginServerClose)
  let connectionFailure = false
  for (const server of servers) {
    try { server.closeAllConnections?.() } catch { connectionFailure = true }
  }
  for (const response of heldResponses) {
    try { response.destroy() } catch { connectionFailure = true }
  }
  for (const sockets of socketSets) for (const socket of sockets) {
    try { socket.destroy() } catch { connectionFailure = true }
  }

  const result = await waitForCloseResults(closures, timeoutMs)
  if (result.kind === "timeout") return { ok: false, code: "server_close_timeout" }
  if (result.results.some(row => row.status !== "fulfilled" || row.value !== true)) {
    return { ok: false, code: "server_close" }
  }
  if (connectionFailure) return { ok: false, code: "connection_close" }
  for (const path of socketPaths) {
    try { await unlinkPath(path) }
    catch (error) { if (error?.code !== "ENOENT") return { ok: false, code: "socket_unlink" } }
  }
  return { ok: true }
}

/** Keep reading fixture commands until shutdown, then await the complete cleanup. */
export function waitForSiteFixtureShutdown(input, onCommand, shutdown, onFailure) {
  let buffer = ""
  return new Promise(resolve => {
    const reportFailure = code => {
      try { onFailure(code) } catch { /* Shutdown errors never expose raw details. */ }
    }
    const onData = chunk => {
      buffer += String(chunk)
      const lines = buffer.split("\n")
      buffer = lines.pop() ?? ""
      for (const line of lines.map(value => value.trim()).filter(Boolean)) {
        if (line !== "shutdown") {
          onCommand(line)
          continue
        }
        input.off("data", onData)
        input.pause()
        const inputClosed = destroyOwnedInput(input)
        const fail = code => {
          reportFailure(code)
          resolve({ ok: false, code })
        }
        void Promise.resolve().then(shutdown).then(async result => {
          if (!(await inputClosed).ok) return fail("stdin_close")
          if (!result?.ok) return fail(result?.code ?? "shutdown_failed")
          resolve({ ok: true })
        }, async () => {
          fail((await inputClosed).ok ? "shutdown_failed" : "stdin_close")
        })
        return
      }
    }
    input.setEncoding("utf8")
    input.on("data", onData)
  })
}
