import { spawn } from "node:child_process"
import { createInterface } from "node:readline"

import { describe, expect, it } from "vitest"

const shutdownModule = new URL("./application-task-full-loop.pre-intent-shutdown.fixture.mjs", import.meta.url)
const wakeupsClosed = "REVIEWED_PRE_INTENT_WAKEUPS_CLOSED"
const publisherClosed = "REVIEWED_PRE_INTENT_SUBMIT_PUBLISHER_CLOSED"
const producersStopped = "REVIEWED_PRE_INTENT_PRODUCERS_STOPPED"
const workerDrained = "REVIEWED_PRE_INTENT_WORKER_DRAINED"
const resourceOrder = [
  "wakeups", "publisher", "bootstrap", "apply-worker", "apply-queue", "browser", "apply-results-pool", "pool", "redis",
]
const shutdownOrder = [
  "PROBE_CLOSING wakeups", wakeupsClosed, "PROBE_CLOSING publisher", publisherClosed,
  "PROBE_CLOSING bootstrap", "PROBE_CLOSING apply-worker", "PROBE_CLOSING apply-queue", producersStopped,
  "PROBE_CLOSING browser", "PROBE_CLOSING apply-results-pool", "PROBE_CLOSING pool", "PROBE_CLOSING redis", workerDrained,
]
const probe = [
  'import { writeSync } from "node:fs"',
  'import { closeFullLoopFixtureWorker } from ' + JSON.stringify(shutdownModule.href),
  'const [mode, failAt, exitCode] = process.argv.slice(1)',
  'const quiescenceRequested = mode === "pre-intent"',
  'const write = line => writeSync(1, line + "\\n")',
  'const close = name => async () => {',
  '  await new Promise(resolve => setImmediate(resolve))',
  '  write("PROBE_CLOSING " + name)',
  '  if (name === failAt) throw new Error("synthetic close error")',
  '}',
  'const publisher = { close: close("publisher") }, bootstrap = { close: close("bootstrap") }',
  'const applyWorker = { close: close("apply-worker") }, applyQueue = { close: close("apply-queue") }',
  'const pool = { end: close("pool") }, redis = { closeSharedRedisConnections: close("redis") }',
  'if (quiescenceRequested) {',
  '  process.stdin.once("end", () => write("PROBE_PARENT_EOF"))',
  '  setInterval(() => {}, 1_000)',
  '}',
  'process.exitCode = Number(exitCode)',
  'try {',
  '  await closeFullLoopFixtureWorker({',
  '    quiescenceRequested, reviewedWakeups: Promise.resolve({ close: close("wakeups") }), publisher, bootstrap, applyWorker, applyQueue,',
  '    closeAllSlots: close("browser"), loadApplyResultsPool: async () => ({ end: close("apply-results-pool") }), pool, redis,',
  '  })',
  '  write("PROBE_RETURNED")',
  '} catch (error) {',
  '  if (!(error instanceof Error) || error.message !== "synthetic close error") throw error',
  '  write("PROBE_ERROR_PROPAGATED")',
  '  process.exitCode = 1',
  '}',
].join("\n")

function startProbe(mode: "pre-intent" | "normal", failAt = "", exitCode = 0) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", probe, mode, failAt, String(exitCode)], {
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  })
  const output = createInterface({ input: child.stdout })
  const lines: string[] = []
  const errors: string[] = []
  output.on("line", line => lines.push(line))
  child.stdin.on("error", () => { errors.push("probe_stdin_failed") })
  child.stderr.setEncoding("utf8").on("data", chunk => errors.push(String(chunk)))
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject)
    child.once("close", (code, signal) => resolve({ code, signal }))
  })
  return { child, lines, errors, closed }
}

async function awaitProbeExit({ closed }: ReturnType<typeof startProbe>, timeoutMs = 2_000) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Shutdown probe did not exit")), timeoutMs)
  })
  try { return await Promise.race([closed, deadline]) }
  finally { if (timer) clearTimeout(timer) }
}

async function disposeProbe(run: ReturnType<typeof startProbe>) {
  if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill()
  await awaitProbeExit(run, 1_000)
}

describe("application full-loop pre-intent Worker shutdown", () => {
  it.each([0, 7])("closes every producer before parent EOF and preserves exit status %i", async exitCode => {
    const run = startProbe("pre-intent", "", exitCode)
    try {
      await expect.poll(() => run.lines.includes(workerDrained), { timeout: 2_000 }).toBe(true)
      expect(run.lines).toEqual(shutdownOrder)
      expect(run.child.exitCode).toBeNull()

      run.child.stdin.end()
      expect(await awaitProbeExit(run)).toEqual({ code: exitCode, signal: null })
      expect(run.lines.at(-1)).toBe("PROBE_PARENT_EOF")
      expect(run.errors).toEqual([])
    } finally { await disposeProbe(run) }
  })

  it.each(["wakeups", "publisher", "bootstrap", "browser"])("exits with failure when %s fails before its acknowledgement", async failAt => {
    const run = startProbe("pre-intent", failAt)
    try {
      expect(await awaitProbeExit(run)).toEqual({ code: 1, signal: null })
      expect(run.lines).toEqual(shutdownOrder.slice(0, shutdownOrder.indexOf("PROBE_CLOSING " + failAt) + 1))
      expect(run.errors).toEqual([])
    } finally { await disposeProbe(run) }
  })

  it("keeps normal shutdown ordering and propagates its exceptions to its caller", async () => {
    const normal = startProbe("normal")
    const failed = startProbe("normal", "bootstrap")
    try {
      expect(await awaitProbeExit(normal)).toEqual({ code: 0, signal: null })
      expect(normal.lines).toEqual([...resourceOrder.map(name => "PROBE_CLOSING " + name), "PROBE_RETURNED"])
      expect(await awaitProbeExit(failed)).toEqual({ code: 1, signal: null })
      expect(failed.lines).toEqual(["PROBE_CLOSING wakeups", "PROBE_CLOSING publisher", "PROBE_CLOSING bootstrap", "PROBE_ERROR_PROPAGATED"])
    } finally { await Promise.all([disposeProbe(normal), disposeProbe(failed)]) }
  })
})
