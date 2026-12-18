import { lstat, readFile } from "node:fs/promises"
import { posix } from "node:path"
import process from "node:process"
import { APPLY_TIMEOUT_MS } from "./apply-job-finalization.js"
import {
  COMPLETED_FILL_GRANT_FIRST_ACK_HELD, COMPLETED_FILL_STOP_FIRST_ARMED, createCompletedFillStopOrderBarriers,
} from "./application-task-full-loop.completed-fill-barriers.fixture.mjs"
import { readGuardedCompletedFillTarget } from "./application-task-full-loop.completed-fill-target.fixture.mjs"
import { createGuardedCompletedFillFixtureWorker } from "./application-task-full-loop.completed-fill-worker.fixture.mjs"
import { provisionReviewedSubmitTransport, REVIEWED_MULTIPART_URL, REVIEWED_COMPLETED_FILL_URL } from "./application-task-full-loop.reviewed-submit-transport.mjs"

export const COMPLETED_FILL_GRANT_FIRST_ARMED = "COMPLETED_FILL_GRANT_FIRST_ARMED"

const unavailable = Object.freeze({ state: "unavailable" })
const TRANSPORT_REPORTS = new Set([
  "REVIEWED_MULTIPART_CAPTURE attachment_unavailable", "REVIEWED_MULTIPART_CAPTURE headers_unavailable",
  "REVIEWED_MULTIPART_CAPTURE attachment_mismatch", "REVIEWED_MULTIPART_CAPTURE first_name_mismatch",
  "REVIEWED_MULTIPART_CAPTURE length_mismatch", "REVIEWED_MULTIPART_CAPTURE bound",
  "REVIEWED_MULTIPART_START_ACKNOWLEDGED", "REVIEWED_MULTIPART_RECEIPT_OBSERVING", "REVIEWED_MULTIPART_RECEIPT_VERIFIED",
])
const ROUTE_BOUNDARIES = new Set([
  "route_install_registered", "route_install_unconfirmed", "route_arm_accepted", "route_arm_rejected",
  "route_entry_same_page_main_frame", "route_entry_other_page", "route_entry_other_frame", "route_entry_relation_unknown",
  "candidate_rejected_lifecycle", "candidate_rejected_started", "candidate_rejected_not_armed",
  "candidate_rejected_armed_intent", "candidate_rejected_duplicate", "candidate_admitted",
])

function failure(action) { return new Error(`completed_fill_fixture_controller_${action}_unavailable`) }
function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}
function settlementFor(disposition) {
  const state = disposition?.state
  if (["stopped", "submitted", "submission_uncertain"].includes(state) && typeof disposition.written === "boolean") {
    return Object.freeze({ state, written: disposition.written })
  }
  return ["pre_claim_unavailable", "stale_scope", "commit_uncertain", "unchanged"].includes(state)
    ? Object.freeze({ state }) : unavailable
}

/** Owns one guarded Apply Worker and its held transport. The fixture owner publishes and resumes the queue. */
export function createGuardedCompletedFillFixtureController(options) {
  const { order, queue, pool, coordinates, socketPath, ca, report, signal, observeMilestone } = options ?? {}
  const markers = order === "stop-first" ? [COMPLETED_FILL_STOP_FIRST_ARMED]
    : order === "grant-first" ? [COMPLETED_FILL_GRANT_FIRST_ARMED, COMPLETED_FILL_GRANT_FIRST_ACK_HELD] : []
  if (!markers.length || !queue || !pool || !coordinates || typeof report !== "function" || !Buffer.isBuffer(ca) || !ca.length
    || typeof socketPath !== "string" || (signal !== undefined && !(signal instanceof AbortSignal))) throw failure("setup")
  const scope = Object.freeze({ ...coordinates })
  const authority = Buffer.from(ca)
  const lifetime = new AbortController()
  const interrupted = deferred(), settlement = deferred()
  const phases = new Map(markers.map(marker => [marker, deferred()]))
  let startup, loop, worker, workerClose, active, barriers, timer, closing, pendingPhase, publishMilestone
  let started = false, transported = false, finished = false, nextPhase = 0

  function start() {
    if (startup || closing || signal?.aborted) return Promise.reject(failure("start"))
    signal?.addEventListener("abort", cancel, { once: true })
    timer = setTimeout(cancel, APPLY_TIMEOUT_MS)
    timer.unref()
    startup = assemble()
    return Promise.race([
      startup.catch(() => { cancel(); throw failure("start") }),
      interrupted.promise.then(() => { throw failure("start") }),
    ])
  }

  async function assemble() {
    worker = await createGuardedCompletedFillFixtureWorker({ queue, pool, async bindVerifiedAttempt() {
      if (scope.userId !== process.env.APPLICATION_TASK_FULL_LOOP_USER_ID) throw failure("binding")
      await checkProtectedReceiver(socketPath, authority)
      if (lifetime.signal.aborted) throw failure("binding")
      const target = await readTarget(pool, scope, lifetime.signal)
      if (!target || lifetime.signal.aborted) throw failure("binding")
      const [{ createCompletedFillExecution }, { observeCompletedFillMilestone }] = await Promise.all([
        import("./application-completed-fill-execution.js"), import("./application-completed-fill-runner.js"),
      ])
      if (lifetime.signal.aborted) throw failure("binding")
      publishMilestone = milestone => observeCompletedFillMilestone(observeMilestone, milestone)
      const execution = createCompletedFillExecution({
        target, signal: lifetime.signal, prepareTransport, afterArmed, observeMilestone,
        observeRouteBoundary(value) {
          if (!lifetime.signal.aborted && ROUTE_BOUNDARIES.has(value)) report(`COMPLETED_FILL_ROUTE_BOUNDARY ${value}`)
        },
      })
      return { target, onReady(ready) {
        if (!started || active || lifetime.signal.aborted) return Promise.reject(failure("ready"))
        active = Promise.resolve().then(() => execution.onReady(ready)).finally(() => {
          finished = true
          endPhases()
          settlement.resolve(settlementFor(execution.readDisposition()))
        })
        return active
      } }
    } })
    worker.on("error", cancel)
    if (lifetime.signal.aborted) throw failure("start")
    loop = worker.run().then(() => {
      if (!closing) cancel()
      return true
    }, () => { cancel(); return false })
    if (lifetime.signal.aborted || !worker.isRunning()) throw failure("start")
    started = true
  }

  async function prepareTransport(page, intent, attemptToken, facts) {
    if (!active || finished || transported || lifetime.signal.aborted || intent?.method !== "POST"
      || ![REVIEWED_MULTIPART_URL, REVIEWED_COMPLETED_FILL_URL].includes(intent.url)
      || !Object.isFrozen(facts) || typeof facts?.resumeTempPath !== "string" || !facts.resumeTempPath.trim()
      || typeof facts.firstName !== "string" || !facts.firstName.trim()) return null
    transported = true
    const native = provisionReviewedSubmitTransport({
      socketPath, ca: authority, resumePath: facts.resumeTempPath, expectedFirstName: facts.firstName, nativeResume: true,
      report: marker => { if (!lifetime.signal.aborted && TRANSPORT_REPORTS.has(marker)) report(marker) },
    })
    barriers = createCompletedFillStopOrderBarriers({ order, prepareTransport: native,
      reportPhase: marker => reachPhase(marker, () => barriers.release(marker)),
    })
    const adapter = await barriers.prepareTransport(page, intent, attemptToken)
    if (typeof adapter?.placeApprovedResume !== "function") return null
    publishMilestone?.("transport_ready")
    return adapter
  }

  async function afterArmed(signal) {
    publishMilestone?.("arm_committed")
    if (!barriers || signal.aborted || lifetime.signal.aborted) throw failure("phase")
    if (order === "stop-first") return barriers.afterArmed(signal)

    // The durable arm is visible before grant starts the existing continuation deadline.
    const released = deferred(), aborted = deferred()
    const abort = () => aborted.resolve()
    signal.addEventListener("abort", abort, { once: true })
    try {
      const announced = reachPhase(COMPLETED_FILL_GRANT_FIRST_ARMED, () => {
        if (signal.aborted) return false
        released.resolve()
        return true
      })
      const proceed = await Promise.race([
        Promise.all([announced, released.promise]).then(() => true), aborted.promise, interrupted.promise,
      ])
      if (!proceed || signal.aborted || lifetime.signal.aborted) throw failure("phase")
    } finally {
      if (pendingPhase?.marker === COMPLETED_FILL_GRANT_FIRST_ARMED) pendingPhase = undefined
      signal.removeEventListener("abort", abort)
    }
  }

  function reachPhase(marker, release) {
    if (lifetime.signal.aborted || finished || pendingPhase || marker !== markers[nextPhase]) throw failure("phase")
    nextPhase += 1
    pendingPhase = { marker, release }
    phases.get(marker).resolve(marker)
    return report(marker)
  }

  function endPhases() {
    pendingPhase = undefined
    for (const phase of phases.values()) phase.resolve(null)
  }

  function cancel() { void close() }

  function stopWorker() {
    if (worker && !workerClose) {
      workerClose = Promise.resolve().then(async () => {
        await worker.close()
        worker.off("error", cancel)
        return true
      }).catch(() => false)
    }
    return workerClose ?? true
  }

  function close() {
    if (closing) return closing
    const joined = deferred()
    closing = joined.promise
    lifetime.abort()
    interrupted.resolve()
    endPhases()
    if (!active) settlement.resolve(unavailable)
    signal?.removeEventListener("abort", cancel)
    clearTimeout(timer)
    const transport = Promise.resolve().then(() => barriers?.close() ?? "closed").catch(() => "uncertain")
    void stopWorker()
    void (async () => {
      await startup?.catch(() => undefined)
      const [transportState, workerClosed, loopJoined] = await Promise.all([
        transport, stopWorker(), loop ?? true, active?.catch(() => undefined),
      ])
      joined.resolve(transportState === "closed" && workerClosed && loopJoined ? "closed" : "uncertain")
    })().catch(() => joined.resolve("uncertain"))
    return closing
  }

  return Object.freeze({
    start,
    async waitForPhase(marker = markers[0]) {
      const phase = phases.get(marker)
      if (!started || closing || !phase) throw failure("phase")
      const reached = await phase.promise
      if (!reached) throw failure("phase")
      return reached
    },
    release(marker) {
      if (!started || closing || finished || !pendingPhase || marker !== pendingPhase.marker || !pendingPhase.release()) return false
      pendingPhase = undefined
      return true
    },
    async waitForSettlement() {
      if (!started) throw failure("settlement")
      return settlement.promise
    },
    close,
  })
}

async function checkProtectedReceiver(socketPath, ca) {
  const base = process.env.APPLICATION_TASK_FULL_LOOP_SOCKET_PATH, caPath = process.env.AGENT_TEST_TLS_CA_PATH
  if (!base || !caPath || !posix.isAbsolute(socketPath) || posix.normalize(socketPath) !== socketPath
    || socketPath !== `${base}.rs` || socketPath === process.env.APPLICATION_TASK_FULL_LOOP_REVIEWED_FILL_SOCKET_PATH) throw failure("receiver")
  const [socket, fixtureCA] = await Promise.all([lstat(socketPath), readFile(caPath)])
  if (!socket.isSocket() || (socket.mode & 0o777) !== 0o600 || socket.uid !== process.getuid?.()
    || !ca.equals(fixtureCA)) throw failure("receiver")
}

async function readTarget(pool, scope, signal) {
  const privateDbUrl = process.env.COMPLETED_FILL_PRIVATE_WORKER_DATABASE_URL
  if (signal.aborted || !privateDbUrl || pool.options?.connectionString !== privateDbUrl
    || privateDbUrl === process.env.AGENT_RUNTIME_PG_TEST_URL) return null
  const client = await pool.connect()
  if (signal.aborted) { client.release(); return null }
  try {
    if ((await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")).command !== "BEGIN" || signal.aborted) return null
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", scope.userId])
    return signal.aborted ? null : await readGuardedCompletedFillTarget(client, scope, { privateDispatch: true })
  } finally {
    const rollback = await client.query("ROLLBACK").catch(() => null)
    if (rollback?.command !== "ROLLBACK") {
      client.release(true)
      throw failure("binding")
    }
    client.release()
  }
}
