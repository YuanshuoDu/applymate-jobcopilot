import { bindGuardedCompletedFillTarget } from "./application-task-full-loop.completed-fill-target.fixture.mjs"
import { createGuardedCompletedFillWorker } from "./application-task-full-loop.completed-fill-worker.fixture.mjs"
import { createCompletedFillStopBarriers } from "./application-task-full-loop.completed-fill-barriers.fixture.mjs"
import { createFixtureOwnedCompletedFillReadyHandler } from "./application-completed-fill-execution.js"
import { revokeCompletedFillAdmission } from "./application-completed-fill-admission.js"

const ORDERS = Object.freeze({ "stop-first": "armed_before_grant", "grant-first": "ack_before_release" })
const INPUT_KEYS = "identity,order,ordinaryWorker,pool,prepareInertTransport,queue"

function unavailable() { return new Error("completed_fill_controller_unavailable") }

async function closeUnownedTransport(value, expectedRequest, expectedToken) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  try {
    const keys = Reflect.ownKeys(value), read = key => Object.getOwnPropertyDescriptor(value, key)?.value
    const request = read("request"), token = read("attemptToken"), proceed = read("continue"), close = read("close")
    if (keys.length !== 4 || !["request", "attemptToken", "continue", "close"].every(key => keys.includes(key))
      || request !== expectedRequest || token !== expectedToken || typeof proceed !== "function" || typeof close !== "function") return false
    return await close.call(value) === "closed"
  } catch { return false }
}

function exactAdapter(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value), keys = Reflect.ownKeys(value), read = key => Object.getOwnPropertyDescriptor(value, key)
    if ((prototype !== Object.prototype && prototype !== null) || !Object.isFrozen(value)) return null
    if (keys.length !== 2 || !keys.includes("prepareHeld") || !keys.includes("observeReceipt")) return null
    const prepareHeld = read("prepareHeld"), observeReceipt = read("observeReceipt")
    if (!prepareHeld?.enumerable || !("value" in prepareHeld) || typeof prepareHeld.value !== "function"
      || !observeReceipt?.enumerable || !("value" in observeReceipt) || typeof observeReceipt.value !== "function") return null
    return Object.freeze({ prepareHeld: prepareHeld.value, observeReceipt: observeReceipt.value })
  } catch { return null }
}

function exactHandle(value, request, attemptToken) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  try {
    const keys = Reflect.ownKeys(value), read = key => Object.getOwnPropertyDescriptor(value, key)?.value
    return keys.length === 4 && ["request", "attemptToken", "continue", "close"].every(key => keys.includes(key))
      && read("request") === request && read("attemptToken") === attemptToken
      && typeof read("continue") === "function" && typeof read("close") === "function"
  } catch { return false }
}

function exactInput(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value), keys = Reflect.ownKeys(value)
    if ((prototype !== Object.prototype && prototype !== null) || keys.some(key => typeof key !== "string")
      || keys.sort().join(",") !== INPUT_KEYS) return null
    const read = key => Object.getOwnPropertyDescriptor(value, key)
    const fields = Object.fromEntries(keys.map(key => [key, read(key)]))
    if (Object.values(fields).some(field => !field || !field.enumerable || !("value" in field))) return null
    const input = Object.fromEntries(keys.map(key => [key, fields[key].value]))
    if (!Object.hasOwn(ORDERS, input.order) || !input.identity || typeof input.identity !== "object"
      || !input.pool || typeof input.pool.connect !== "function" || !input.queue
      || !input.ordinaryWorker || typeof input.prepareInertTransport !== "function") return null
    return input
  } catch { return null }
}

function matchesTargetScope(scope, target) {
  return scope && scope.userId === target.userId && scope.sessionId === target.sessionId
    && scope.turnId === target.fillTurnId && scope.fillTurnId === target.fillTurnId
    && scope.applicationTaskId === target.applicationTaskId && scope.jobId === target.jobId
    && scope.approvalId === target.receiptId && scope.constraintHash === target.constraintHash
    && scope.workerTaskId === target.workerTaskId && typeof scope.executionId === "string"
    && !!scope.executionId.trim()
}

/** Joins the already-guarded target, Worker, C4D execution and C5B controls without changing queue state. */
export async function createCompletedFillController(inputValue) {
  const input = exactInput(inputValue)
  if (!input) throw unavailable()
  const target = await bindGuardedCompletedFillTarget(input.pool, input.identity)
  if (!target || !Object.isFrozen(target) || !Object.isFrozen(target.submitPayload)) throw unavailable()

  const barriers = createCompletedFillStopBarriers(input.order)
  let started = false, closed = false, phaseWaited = false, phaseReleased = false, executionStarted = false
  let executionOutcome = "unavailable", executionPromise, shutdownPromise, runPromise = Promise.resolve()
  let settleRequested = false, lateTransportCloseUnconfirmed = false
  let ownedTransport, adapterUsed = false
  const pendingTransports = new Set()
  let completeSettlement
  const settlement = new Promise(resolve => { completeSettlement = resolve })
  const afterArmed = signal => {
    if (!started || closed) throw unavailable()
    return barriers.afterArmed(signal)
  }
  const prepareInertTransport = async (page, intent, token, resumeContext) => {
    if (!started || closed || adapterUsed || !Object.isFrozen(resumeContext)
      || Object.keys(resumeContext).sort().join(",") !== "firstName,resumeTempPath"
      || typeof resumeContext.firstName !== "string" || !resumeContext.firstName.trim()
      || typeof resumeContext.resumeTempPath !== "string" || !resumeContext.resumeTempPath.trim()) throw unavailable()
    adapterUsed = true
    const pending = Promise.resolve().then(() => input.prepareInertTransport(page, intent, token, resumeContext)).then(adapterValue => {
      const adapter = exactAdapter(adapterValue)
      if (!adapter || closed) return null
      return Object.freeze({
        async prepareHeld(request, attemptToken, route) {
          if (closed || ownedTransport || typeof attemptToken !== "string" || !attemptToken) return null
          const preparing = Promise.resolve().then(() => adapter.prepareHeld.call(adapterValue, request, attemptToken, route))
          pendingTransports.add(preparing)
          try {
            const handle = await preparing
            if (!handle) return null
            if (closed) {
              if (!await closeUnownedTransport(handle, request, attemptToken)) lateTransportCloseUnconfirmed = true
              return null
            }
            if (!exactHandle(handle, request, attemptToken)) return null
            ownedTransport = handle
            try { return barriers.decorateTransport(handle) }
            catch {
              ownedTransport = undefined
              if (!await closeUnownedTransport(handle, request, attemptToken)) lateTransportCloseUnconfirmed = true
              throw unavailable()
            }
          } finally { pendingTransports.delete(preparing) }
        },
        observeReceipt(signal) {
          if (closed || !ownedTransport) return Promise.resolve(undefined)
          return adapter.observeReceipt.call(adapterValue, signal)
        },
      })
    })
    pendingTransports.add(pending)
    try { return await pending } finally { pendingTransports.delete(pending) }
  }
  const execute = createFixtureOwnedCompletedFillReadyHandler({ fixtureOwnedTarget: target, prepareInertTransport, afterArmed })
  const onReady = async (scope, binding, handoff) => {
    if (!started || closed || executionStarted || !matchesTargetScope(scope, target)) throw unavailable()
    executionStarted = true
    executionPromise = Promise.resolve().then(() => execute(scope, binding, handoff)).then(() => {
      executionOutcome = "settled"
    }, () => {
      executionOutcome = "unavailable"
      throw unavailable()
    })
    try { await executionPromise } catch { completeSettlement("unavailable"); throw unavailable() }
  }
  let guarded
  try {
    guarded = await createGuardedCompletedFillWorker({ queue: input.queue, ordinaryWorker: input.ordinaryWorker, target, pool: input.pool, onReady })
  } catch {
    await barriers.close().catch(() => "uncertain")
    throw unavailable()
  }
  const worker = guarded?.worker, admission = guarded?.admission
  if (!worker || typeof worker.run !== "function" || typeof worker.close !== "function" || !admission
    || typeof worker.on !== "function" || typeof worker.off !== "function") {
    try { await worker?.close?.() } catch { /* No controller is exposed when ownership cannot be closed. */ }
    await barriers.close().catch(() => "uncertain")
    throw unavailable()
  }

  const onCompleted = job => {
    if (job?.id !== target.workerTaskId) return
    completeSettlement(executionStarted && executionOutcome === "settled" ? "completed" : "unavailable")
  }
  const onFailed = job => { if (job?.id === target.workerTaskId) completeSettlement("unavailable") }
  try { worker.on("completed", onCompleted); worker.on("failed", onFailed) }
  catch {
    closed = true
    revokeCompletedFillAdmission(admission)
    await barriers.close().catch(() => "uncertain")
    try { await worker.close() } catch { /* No controller is exposed when ownership cannot be closed. */ }
    throw unavailable()
  }

  async function waitForPhase(candidate) {
    if (!started || closed || phaseWaited || candidate !== barriers.phase) throw unavailable()
    phaseWaited = true
    try { return await barriers.waitForPhase(candidate) } catch { throw unavailable() }
  }
  function release(candidate) {
    if (!started || closed || !phaseWaited || phaseReleased || candidate !== barriers.phase
      || barriers.release(candidate) !== true) throw unavailable()
    phaseReleased = true
    return true
  }
  function start() {
    if (closed || started) throw unavailable()
    started = true
    try {
      runPromise = Promise.resolve(worker.run()).then(() => { completeSettlement("unavailable") }, () => { completeSettlement("unavailable") })
    } catch { completeSettlement("unavailable"); throw unavailable() }
    return "started"
  }
  async function waitForSettlement() {
    if (!started || closed || !phaseWaited || !phaseReleased || !executionStarted || settleRequested) throw unavailable()
    settleRequested = true
    return await settlement
  }
  function shutdown() {
    if (shutdownPromise) return shutdownPromise
    closed = true
    shutdownPromise = (async () => {
      completeSettlement("unavailable")
      revokeCompletedFillAdmission(admission)
      let transport = "uncertain", workerClose = Promise.resolve(false)
      try { transport = await barriers.close() } catch { /* Unconfirmed close remains unavailable. */ }
      try { workerClose = Promise.resolve(worker.close()).then(() => true, () => false) }
      catch { workerClose = Promise.resolve(false) }
      await Promise.allSettled([runPromise, executionPromise, ...pendingTransports].filter(Boolean))
      const workerClosed = await workerClose
      worker.off("completed", onCompleted)
      worker.off("failed", onFailed)
      return transport === "closed" && workerClosed && !lateTransportCloseUnconfirmed ? "closed" : "unavailable"
    })()
    return shutdownPromise
  }

  return Object.freeze({ start, waitForPhase, release, waitForSettlement, shutdown })
}
