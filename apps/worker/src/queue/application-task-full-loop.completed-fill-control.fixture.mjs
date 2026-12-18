import { readFile } from "node:fs/promises"
import { posix } from "node:path"
import process from "node:process"
import {
  COMPLETED_FILL_GRANT_FIRST_ACK_HELD, COMPLETED_FILL_STOP_FIRST_ARMED,
} from "./application-task-full-loop.completed-fill-barriers.fixture.mjs"

const ADMIN_DATABASE = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"
const REDIS = "redis://127.0.0.1:6379/15"
const ORDINARY_LOGIN = "applymate_full_loop_worker"
const PRIVATE_LOGIN = "applymate_full_loop_completed_worker"
const MAX_LINE = 4096
const INPUT_CLOSE_TIMEOUT_MS = 1_000
const ARM = "arm-completed-fill-stop "
const RELEASE = "release-completed-fill-stop "
const ABORTED = "COMPLETED_FILL_CONTROLLER_ABORTED"
const COORDINATES = ["userId", "sessionId", "jobId", "applicationTaskId", "fillTurnId", "approvalId", "rootTaskId"]
const ATTACHMENT_CAPTURES = new Set(["REVIEWED_MULTIPART_CAPTURE bound", "REVIEWED_MULTIPART_CAPTURE attachment_unavailable",
  "REVIEWED_MULTIPART_CAPTURE headers_unavailable", "REVIEWED_MULTIPART_CAPTURE attachment_mismatch",
  "REVIEWED_MULTIPART_CAPTURE first_name_mismatch", "REVIEWED_MULTIPART_CAPTURE length_mismatch"])
const TRANSPORT = new Set(["REVIEWED_MULTIPART_START_ACKNOWLEDGED",
  "REVIEWED_MULTIPART_RECEIPT_OBSERVING", "REVIEWED_MULTIPART_RECEIPT_VERIFIED"])
const REQUEST_OBSERVATIONS = new Set(["no_matching_request", "request_seen_without_arm", "arm_attempted"])
const WORKER_MILESTONES = new Set(["claim_confirmed", "binding_and_queue_checked", "materials_loaded", "policy_allowed",
  "context_ready", "browser_entered", "transport_ready", "reservation_confirmed", "arm_committed"])
const ROUTE_BOUNDARIES = new Set([
  "route_install_registered", "route_install_unconfirmed", "route_arm_accepted", "route_arm_rejected",
  "route_entry_same_page_main_frame", "route_entry_other_page", "route_entry_other_frame", "route_entry_relation_unknown",
  "candidate_rejected_lifecycle", "candidate_rejected_started", "candidate_rejected_not_armed",
  "candidate_rejected_armed_intent", "candidate_rejected_duplicate", "candidate_admitted",
])

function localDatabaseUrl(value, login) {
  try {
    const url = new URL(value)
    return url.protocol === "postgresql:" && url.hostname === "127.0.0.1" && url.port === "5432"
      && url.pathname === "/applymate_agent_brain_ci" && decodeURIComponent(url.username) === login && !!url.password
  } catch { return false }
}
const SETTLEMENTS = new Set(["stopped", "submitted", "submission_uncertain", "pre_claim_unavailable",
  "stale_scope", "commit_uncertain", "unchanged", "unavailable"])

export async function readCompletedFillWorkerFixtureEnvironment() {
  const env = process.env
  const userId = env.APPLICATION_TASK_FULL_LOOP_USER_ID, path = env.APPLICATION_TASK_FULL_LOOP_SOCKET_PATH
  const socketPath = `${path}.rs`, caPath = env.AGENT_TEST_TLS_CA_PATH
  const tag = env.PGAPPNAME
  if (process.platform !== "linux" || env.CI !== "true" || env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true"
    || env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true" || env.AGENT_RUNTIME_PG_TEST_URL !== ADMIN_DATABASE
    || env.ENABLE_COMPLETED_FILL_PRIVATE_WORKER !== "1"
    || env.DATABASE_URL !== env.COMPLETED_FILL_ORDINARY_WORKER_DATABASE_URL
    || !localDatabaseUrl(env.DATABASE_URL, ORDINARY_LOGIN)
    || !localDatabaseUrl(env.COMPLETED_FILL_PRIVATE_WORKER_DATABASE_URL, PRIVATE_LOGIN)
    || env.AGENT_TURN_REDIS_TEST_DISPOSABLE !== "true" || env.RUN_AGENT_TURN_REDIS_INTEGRATION !== "1"
    || env.AGENT_TURN_REDIS_TEST_URL !== REDIS || env.REDIS_URL !== REDIS
    || env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED !== "true" || env.CLOAK_PROXY_URL !== "http://127.0.0.1:9443"
    || env.CLOAKBROWSER_AUTO_UPDATE !== "false" || !env.AGENT_TEST_TLS_CERT_PATH || !env.AGENT_TEST_TLS_KEY_PATH || !caPath
    || typeof userId !== "string" || userId.length > 128 || !/^full-loop-user-[a-zA-Z0-9_-]+$/.test(userId)
    || typeof tag !== "string" || !/^[A-Za-z0-9_.-]{1,63}$/.test(tag)
    || !path || !posix.isAbsolute(path) || posix.normalize(path) !== path
    || socketPath === env.APPLICATION_TASK_FULL_LOOP_REVIEWED_FILL_SOCKET_PATH) throw new Error(ABORTED)
  const ca = await readFile(caPath).catch(() => null)
  if (!ca?.length) throw new Error(ABORTED)
  return Object.freeze({ userId, socketPath, ca })
}

const exact = (value, keys) => value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
const validId = value => typeof value === "string" && value.length > 0 && value.length <= 256
  && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)

function parseArm(json, userId) {
  try {
    const data = JSON.parse(json)
    if (!exact(data, ["order", "coordinates"]) || (data.order !== "stop-first" && data.order !== "grant-first")) return null
    const coords = data.coordinates
    const keys = coords && Object.hasOwn(coords, "sourceTurnId") ? [...COORDINATES, "sourceTurnId"] : COORDINATES
    if (!exact(coords, keys) || !keys.every(key => validId(coords[key])) || coords.userId !== userId
      || coords.approvalId !== `application-fill:${coords.applicationTaskId}:${coords.fillTurnId}`
      || coords.sourceTurnId === coords.fillTurnId) return null
    // Count key tokens before accepting the decoded shape, so overwritten duplicate keys fail closed.
    const keyCount = [...json.matchAll(/"(?:[^"\\]|\\.)*"\s*(:)?/g)].filter(token => token[1]).length
    if (keyCount !== keys.length + 2) return null
    return { order: data.order, coordinates: Object.freeze(coords) }
  } catch { return null }
}

function closeOwnedParentInput(input) {
  return new Promise(resolve => {
    let settled = false, closed = false, failed = false
    const removeErrorListener = () => input.off("error", onError)
    const onError = () => { failed = true }
    const onClose = () => {
      closed = true
      queueMicrotask(finish)
    }
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      input.off("close", onClose)
      if (closed || !input.destroyed) removeErrorListener()
      else input.once("close", removeErrorListener)
      resolve(closed && !failed)
    }
    const timer = setTimeout(finish, INPUT_CLOSE_TIMEOUT_MS)
    input.once("close", onClose).on("error", onError)
    try { input.destroy() }
    catch { failed = true; finish() }
  })
}

/** One worker fixture, with the parent pipe as the sole command source. */
export async function createCompletedFillStopFixtureControl({ queue, pool, environment, report }) {
  const ordinaryIdle = () => queue.applyWorker.opts?.autorun === false && queue.applyWorker.isRunning() === false
  if (!pool || typeof pool.connect !== "function" || !queue.completedFillQueue
    || await queue.completedFillQueue.isPaused() || !ordinaryIdle() || await queue.applyQueue.isPaused() !== true || !ordinaryIdle()) throw new Error(ABORTED)
  const { userId, socketPath, ca } = environment
  let controller, attempt, controllerClose, closing, detachParent, parentInputClose, pendingPhase
  let ready = false, settled = false, aborted = false, stopping = false, listening = false

  function abort() {
    if (aborted) return
    aborted = true
    report(ABORTED)
  }

  function closeController() {
    if (controller && !controllerClose) {
      controllerClose = Promise.resolve().then(() => controller.close()).then(
        outcome => outcome === "closed" ? "closed" : "uncertain", () => "uncertain",
      )
    }
    return controllerClose
  }

  async function arm({ order, coordinates }) {
    try {
      const { createGuardedCompletedFillFixtureController, COMPLETED_FILL_GRANT_FIRST_ARMED } =
        await import("./application-task-full-loop.completed-fill-controller.fixture.mjs")
      if (stopping) return
      const phases = order === "stop-first" ? [COMPLETED_FILL_STOP_FIRST_ARMED]
        : [COMPLETED_FILL_GRANT_FIRST_ARMED, COMPLETED_FILL_GRANT_FIRST_ACK_HELD]
      let nextPhase = 0, workerMilestones = 0, requestObservations = 0, attachmentCaptures = 0
      controller = createGuardedCompletedFillFixtureController({ queue, pool, order, coordinates, ca, socketPath, observeMilestone(milestone) {
        if (!ready || settled || aborted || stopping) return
        // Preserve one duplicate so the reader can reject ambiguous evidence.
        if (REQUEST_OBSERVATIONS.has(milestone)) {
          if (requestObservations >= 2) return
          requestObservations += 1
          return report(`COMPLETED_FILL_REQUEST_OBSERVATION ${milestone}`)
        }
        if (!WORKER_MILESTONES.has(milestone) || workerMilestones > WORKER_MILESTONES.size) return
        workerMilestones += 1
        return report(`COMPLETED_FILL_WORKER_MILESTONE ${milestone}`)
      }, report(marker) {
        if (!ready || settled || aborted || stopping) return
        if (ATTACHMENT_CAPTURES.has(marker)) {
          if (attachmentCaptures >= 2) return
          attachmentCaptures += 1
          report(marker)
        } else if (TRANSPORT.has(marker) || [...ROUTE_BOUNDARIES].some(value => marker === `COMPLETED_FILL_ROUTE_BOUNDARY ${value}`)) report(marker)
        else if (!pendingPhase && nextPhase < phases.length && marker === phases[nextPhase]) {
          nextPhase += 1
          pendingPhase = marker
          report(marker)
        }
      } })
      await controller.start()
      if (stopping) return
      ready = true
      report("COMPLETED_FILL_CONTROLLER_READY")
      const result = await controller.waitForSettlement()
      if (stopping) return
      if (!SETTLEMENTS.has(result?.state)) throw new Error(ABORTED)
      settled = true
      pendingPhase = undefined
      report(`COMPLETED_FILL_STOP_SETTLED ${result.state}`)
    } catch {
      if (!stopping) abort()
      await closeController()
    }
  }

  function accept(line) {
    if (stopping || aborted || settled) return
    if (line.startsWith(ARM)) {
      const parsed = !attempt && parseArm(line.slice(ARM.length), userId)
      if (parsed) attempt = arm(parsed)
    } else if (ready && pendingPhase && line === RELEASE + pendingPhase) {
      try {
        if (controller.release(pendingPhase) === true) pendingPhase = undefined
      } catch {
        abort()
        void closeController()
      }
    }
  }

  function waitForParent(input, onWakeupCommand) {
    if (listening || stopping) return Promise.reject(new Error(ABORTED))
    listening = true
    return new Promise(resolve => {
      let frame = "", discarded = false
      const done = () => stopReading(false)
      function stopReading(explicitShutdown) {
        input.off("data", receive).off("end", done).off("error", done)
        input.pause()
        frame = ""
        detachParent = undefined
        if (explicitShutdown) {
          stopping = true
          parentInputClose = closeOwnedParentInput(input)
        }
        resolve()
      }
      detachParent = done
      function receive(chunk) {
        if (typeof chunk !== "string") return
        for (let cursor = 0; cursor < chunk.length && detachParent;) {
          const end = chunk.indexOf("\n", cursor), limit = end < 0 ? chunk.length : end
          if (!discarded && frame.length + limit - cursor <= MAX_LINE) frame += chunk.slice(cursor, limit)
          else { discarded = true; frame = "" }
          if (end < 0) return
          if (!discarded) {
            const line = frame.endsWith("\r") ? frame.slice(0, -1) : frame
            if (line === "shutdown") { stopReading(true); return }
            if (line === "start-reviewed-wakeups" || line === "stop-reviewed-wakeups") onWakeupCommand(line)
            else accept(line)
          }
          frame = ""
          discarded = false
          cursor = end + 1
        }
      }
      input.on("data", receive).once("end", done).once("error", done)
      if (input.readableEnded || input.destroyed) done()
    })
  }

  function close() {
    if (closing) return closing
    stopping = true
    detachParent?.()
    if (attempt && !settled) abort()
    void closeController()
    closing = Promise.resolve().then(async () => {
      await attempt
      const outcome = await closeController() ?? "closed"
      // The bootstrap still joins the Worker after this result, including on an input close failure.
      const inputClosed = await parentInputClose ?? true
      if (outcome === "closed" && inputClosed) return "closed"
      abort()
      return "uncertain"
    })
    return closing
  }

  return Object.freeze({ waitForParent, close })
}
