// Disposable Linux fixture only. Its IPC markers and environment flags do not prove
// process-tree cleanup or egress isolation; the enclosing harness must verify both.
import { mkdtemp, chmod, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

if (process.platform !== "linux" || process.env.CI !== "true"
  || process.env.COMPLETED_FILL_PROCESS_ISOLATION_DISPOSABLE !== "1"
  || process.env.COMPLETED_FILL_PROCESS_ISOLATION_EGRESS_ENFORCED !== "1"
  || process.env.CLOAKBROWSER_AUTO_UPDATE !== "false" || typeof process.send !== "function") {
  throw new Error("completed_fill_isolation_fixture_unavailable")
}

let context
let closing
let controllerLost = false
let normalClose = false
async function close() {
  if (!context) return
  if (!closing) closing = Promise.resolve().then(async () => {
    await context.close()
  })
  return closing
}

process.on("disconnect", () => {
  controllerLost = true
  if (!normalClose) process.exitCode = 1
  void close().catch(() => {})
})
process.on("message", message => {
  if (message !== "close") return
  void close().then(() => {
    normalClose = true
    if (process.connected) process.send("browser_close_requested")
    if (process.connected) process.disconnect()
  }, () => { process.exitCode = 1; if (process.connected) process.disconnect() })
})

try {
  const { binaryInfo, launchPersistentContext } = await import("cloakbrowser")
  if (!binaryInfo().installed) throw new Error("browser_unavailable")
  const profile = await mkdtemp(join(tmpdir(), "completed-fill-isolation-"))
  await chmod(profile, 0o700)
  const metadata = await stat(profile)
  if ((metadata.mode & 0o777) !== 0o700 || metadata.uid !== process.getuid?.()) {
    throw new Error("profile_unavailable")
  }
  context = await launchPersistentContext({ headless: true, humanize: true, userDataDir: profile })
  if (controllerLost || !process.connected) throw new Error("controller_unavailable")
  const page = await context.newPage()
  await page.goto("about:blank")
  if (!process.connected) throw new Error("controller_unavailable")
  process.send("browser_started")
} catch {
  await close().catch(() => {})
  if (process.connected) process.send("browser_unavailable")
  process.exitCode = 1
  if (process.connected) process.disconnect()
}
