import { unlink } from "node:fs/promises"

const SHUTDOWN_TIMEOUT_MS = 5_000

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
        void Promise.resolve().then(shutdown).then(result => {
          if (!result?.ok) reportFailure(result?.code ?? "shutdown_failed")
          resolve(result?.ok ? result : { ok: false, code: result?.code ?? "shutdown_failed" })
        }, () => {
          reportFailure("shutdown_failed")
          resolve({ ok: false, code: "shutdown_failed" })
        })
        return
      }
    }
    input.setEncoding("utf8")
    input.on("data", onData)
  })
}
