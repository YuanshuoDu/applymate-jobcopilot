import { createCompletedFillController } from "./application-task-full-loop.completed-fill-controller.fixture.mjs"
import { COMPLETED_FILL_DISPATCH_QUEUE_NAME } from "./application-completed-fill-outbox.js"
import { publishCompletedFillDispatchBatch } from "./application-completed-fill-publisher.js"
import { createCompletedFillDispatchQueue, isCompletedFillDispatchQueue } from "./apply-queue.js"

const IDENTITY_KEYS = "applicationTaskId,constraintHash,fillTurnId,jobId,receiptId,sessionId,userId,workerTaskId"
const PHASES = Object.freeze({ "stop-first": "armed_before_grant", "grant-first": "ack_before_release" })
const PRIVATE_URL = "https://boards.greenhouse.io/example-reviewed-submit/jobs/1"
const RECEIPT_BODY = "<!doctype html><title>Application received</title>"
const CONTROL_PREFIX = "arm-completed-fill-stop "

function exactRecord(value, names) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value), keys = Reflect.ownKeys(value)
    if ((prototype !== Object.prototype && prototype !== null) || keys.some(key => typeof key !== "string")
      || keys.sort().join(",") !== [...names].sort().join(",")) return null
    const fields = Object.fromEntries(keys.map(key => [key, Object.getOwnPropertyDescriptor(value, key)]))
    if (Object.values(fields).some(field => !field || !field.enumerable || !("value" in field))) return null
    return Object.fromEntries(keys.map(key => [key, fields[key].value]))
  } catch { return null }
}

function parseArm(line, userId) {
  if (typeof line !== "string" || line.length > 4_096 || !line.startsWith(CONTROL_PREFIX)) return null
  try {
    const command = exactRecord(JSON.parse(line.slice(CONTROL_PREFIX.length)), ["identity", "order"])
    const identity = exactRecord(command?.identity, IDENTITY_KEYS.split(","))
    if (!identity || !Object.hasOwn(PHASES, command?.order) || identity.userId !== userId
      || !userId?.startsWith("full-loop-user-") || !/^[a-f0-9]{64}$/.test(identity.constraintHash)) return null
    if (Object.values(identity).some(value => typeof value !== "string" || !value || value.length > 256
      || value !== value.trim() || /[\u0000-\u001f\u007f]/.test(value))) return null
    return Object.freeze({ identity: Object.freeze(identity), order: command.order })
  } catch { return null }
}

function exactIntent(intent) {
  const value = exactRecord(intent, ["method", "url"])
  return value?.url === PRIVATE_URL && value.method === "POST"
}

function waitForSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.resolve(undefined)
  return new Promise(resolve => {
    const abort = () => { signal.removeEventListener("abort", abort); resolve(undefined) }
    signal.addEventListener("abort", abort, { once: true })
    Promise.resolve(promise).then(value => {
      signal.removeEventListener("abort", abort)
      resolve(value)
    }, () => {
      signal.removeEventListener("abort", abort)
      resolve(undefined)
    })
  })
}

/** Native loopback transport adapter; it acknowledges only the exact TLS receiver response. */
export function createNativeCompletedFillTransport(page, intent, token) {
  if (!page || typeof page.on !== "function" || typeof page.off !== "function" || !exactIntent(intent)
    || typeof token !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(token)) return null
  let prepared = false, responseValue, resolveResponse, resolveTerminal, closePromise
  let terminal = false, continued = false, disposed = false
  let requestRef, routeRef
  const responseWait = new Promise(resolve => { resolveResponse = resolve })
  const terminalWait = new Promise(resolve => { resolveTerminal = resolve })
  const onResponse = response => {
    try { if (response.request() === requestRef && !responseValue) { responseValue = response; resolveResponse(response) } } catch { /* unavailable */ }
  }
  const finish = value => {
    if (terminal) return
    terminal = true
    resolveTerminal(value)
  }
  const onRequestFinished = request => { if (request === requestRef) finish("finished") }
  const onRequestFailed = request => { if (request === requestRef) finish("failed") }
  const detach = () => {
    if (disposed) return
    disposed = true
    page.off("response", onResponse)
    page.off("requestfinished", onRequestFinished)
    page.off("requestfailed", onRequestFailed)
  }
  return Object.freeze({
    async prepareHeld(request, attemptToken, route) {
      if (prepared || attemptToken !== token || !request || !route || typeof route.request !== "function") return null
      try {
        if (route.request() !== request || request.url() !== PRIVATE_URL || request.method() !== "POST"
          || !request.isNavigationRequest() || request.frame() !== page.mainFrame()) return null
      } catch { return null }
      prepared = true
      requestRef = request
      routeRef = route
      page.on("response", onResponse)
      page.on("requestfinished", onRequestFinished)
      page.on("requestfailed", onRequestFailed)
      return Object.freeze({ request, attemptToken: token,
        async continue(signal) {
          if (!prepared || continued || disposed || signal?.aborted || routeRef?.request() !== requestRef) throw new Error("completed_fill_route_continue_unavailable")
          continued = true
          await routeRef.continue()
          if (signal?.aborted) throw new Error("completed_fill_route_continue_unavailable")
          return Object.freeze({ status: "started", attemptToken: token })
        },
        close() {
          if (closePromise) return closePromise
          closePromise = (async () => {
            if (!continued) {
              try { await routeRef.abort("blockedbyclient"); finish("aborted"); detach(); return "closed" }
              catch { return "uncertain" }
            }
            const result = await terminalWait
            detach()
            return result === "finished" || result === "failed" ? "closed" : "uncertain"
          })()
          return closePromise
        },
      })
    },
    async observeReceipt(signal) {
      if (!prepared || !continued || disposed) return undefined
      const response = await waitForSignal(responseWait, signal)
      if (!response) return undefined
      try {
        if (response.request() !== requestRef || response.url() !== PRIVATE_URL || response.status() !== 200) return undefined
        if (await response.text() !== RECEIPT_BODY || signal?.aborted) return undefined
        return Object.freeze({ status: "received", attemptToken: token })
      } catch { return undefined }
    },
  })
}

function parseRelease(line, phase) {
  return typeof line === "string" && line === `release-completed-fill-stop ${phase}` ? phase : null
}

/** Runs only the dedicated publisher and a one-shot controller inside the guarded fixture process. */
export async function createCompletedFillControl(input) {
  const args = exactRecord(input, ["ordinaryWorker", "pool", "say"])
  const queue = args && createCompletedFillDispatchQueue()
  if (!args || !queue || !isCompletedFillDispatchQueue(queue) || queue.name !== COMPLETED_FILL_DISPATCH_QUEUE_NAME
    || typeof args.pool?.connect !== "function" || !args.ordinaryWorker || args.ordinaryWorker.name !== "apply-tasks"
    || typeof args.ordinaryWorker.isRunning !== "function" || typeof args.say !== "function"
    || await queue.isPaused() !== true || args.ordinaryWorker.isRunning() !== false) {
    try { await queue?.close() } catch { /* constructor failure remains closed */ }
    throw new Error("completed_fill_control_guard_failed")
  }
  let closed = false, poisoned = false, published = false, busy = false, controller
  let expectedPhase, armed = false, released = false, armPromise, settlementPromise
  let currentPoll = Promise.resolve(), commandTail = Promise.resolve(), unavailableReported = false, closePromise
  const report = value => { try { args.say(value) } catch { /* fixed diagnostics only */ } }
  const fail = () => {
    if (poisoned || closed) return false
    poisoned = true
    clearInterval(timer)
    if (!unavailableReported) { unavailableReported = true; report("COMPLETED_FILL_CONTROL_UNAVAILABLE") }
    if (controller) void controller.shutdown().catch(() => undefined)
    return false
  }
  const poll = async () => {
    if (closed || poisoned || published || busy) return
    busy = true
    currentPoll = (async () => {
      const count = await publishCompletedFillDispatchBatch({ enabled: true, pool: args.pool, queue, limit: 1 })
      if (count === 1) {
        published = true
        clearInterval(timer)
        report("COMPLETED_FILL_PRIVATE_DISPATCH_PUBLISHED")
      } else if (count !== 0) fail()
    })().catch(() => { fail() }).finally(() => { busy = false })
    await currentPoll
  }
  const timer = setInterval(() => { void poll() }, 250)
  timer.unref?.()
  report("COMPLETED_FILL_PRIVATE_CONTROL_READY")
  void poll()

  async function arm(line) {
    const command = parseArm(line, process.env.APPLICATION_TASK_FULL_LOOP_USER_ID)
    if (!command || controller || poisoned || closed || await queue.isPaused() !== true || args.ordinaryWorker.isRunning() !== false) return fail()
    expectedPhase = PHASES[command.order]
    try {
      controller = await createCompletedFillController({ identity: command.identity, order: command.order,
        ordinaryWorker: args.ordinaryWorker, pool: args.pool, queue,
        prepareInertTransport: async (page, intent, token) => createNativeCompletedFillTransport(page, intent, token) })
      if (closed || poisoned || controller.start() !== "started") return fail()
      report("COMPLETED_FILL_CONTROL_STARTED")
      armPromise = Promise.resolve(controller.waitForPhase(expectedPhase)).then(phase => {
        if (closed || poisoned || phase !== expectedPhase) return fail()
        armed = true
        report(`COMPLETED_FILL_CONTROL_ARMED ${phase}`)
        return true
      }).catch(() => fail())
      return true
    } catch { return fail() }
  }

  async function release(line) {
    const phase = parseRelease(line, expectedPhase)
    if (!phase || !armed || released || poisoned || closed || !controller) return fail()
    try {
      if (controller.release(phase) !== true) return fail()
      released = true
      report(`COMPLETED_FILL_CONTROL_RELEASED ${phase}`)
      settlementPromise = Promise.resolve(controller.waitForSettlement()).then(value => {
        if (value !== "completed" && value !== "unavailable") return fail()
        report(`COMPLETED_FILL_CONTROL_TERMINAL ${value}`)
        return value
      }).catch(() => fail())
      return true
    } catch { return fail() }
  }

  function accept(line) {
    if (closed) return Promise.resolve(false)
    commandTail = commandTail.then(async () => {
      if (closed || poisoned || typeof line !== "string" || line.length > 4_096) return fail()
      if (line.trim() === "") return true
      if (line.startsWith(CONTROL_PREFIX)) return arm(line)
      if (line.startsWith("release-completed-fill-stop ")) return release(line)
      return fail()
    }).catch(() => fail())
    return commandTail
  }

  function close() {
    if (closePromise) return closePromise
    closed = true
    clearInterval(timer)
    closePromise = (async () => {
      await currentPoll.catch(() => undefined)
      await commandTail.catch(() => undefined)
      const result = controller ? await controller.shutdown().catch(() => "unavailable") : "closed"
      await Promise.allSettled([armPromise, settlementPromise].filter(Boolean))
      let queueClosed = false
      try { await queue.close(); queueClosed = true } catch { /* keep shutdown unavailable */ }
      if (result !== "closed" || !queueClosed) throw new Error("completed_fill_control_shutdown_unavailable")
    })()
    return closePromise
  }

  return Object.freeze({ accept, close })
}
