import { createHook } from "node:async_hooks"
const phases = new Set([
  "worker_role_validation", "worker_runtime_modules", "worker_queue_setup", "worker_apply_worker_close", "worker_apply_results_pool", "worker_queue_pause_check", "worker_queue_worker_count_check",
  "worker_queue_idle_check", "worker_queue_runnable_check", "worker_queue_target_fresh_check", "worker_private_runtime_prepare", "worker_wake_observer",
  "worker_resume_observer", "worker_private_runtime_start", "worker_ready_marker", "worker_start_command", "worker_exact_intent", "worker_queue_preflight",
  "worker_guarded_setup", "worker_registration", "worker_last_readiness", "worker_armed_marker",
])

export function parkedSettledApplyPhaseMarker(value) {
  const phase = typeof value === "string" && phases.has(value) ? value : "unclassified"
  return `PARKED_SETTLED_APPLY_PHASE ${phase}`
}

/** Fixed, saturated counts; malformed snapshots cannot be mistaken for an idle process. */
export function projectParkedSettledResources(resources, stdin) {
  try {
    if (!Array.isArray(resources) || resources.length > 1024 || Reflect.ownKeys(resources).length !== resources.length + 1) return null
    const result = { pipe: 0, tcp: 0, timer: 0, immediate: 0, process: 0, other: 0, stdin: "unavailable" }
    for (let index = 0; index < resources.length; index++) {
      const property = Object.getOwnPropertyDescriptor(resources, String(index))
      if (!property?.enumerable || !("value" in property) || typeof property.value !== "string") return null
      const name = property.value
      const key = name === "PipeWrap" || name === "TTYWrap" ? "pipe"
        : name === "TCPWrap" || name === "TCPSocketWrap" || name === "TCPServerWrap" ? "tcp"
          : name === "Timeout" ? "timer" : name === "Immediate" ? "immediate" : name === "ProcessWrap" ? "process" : "other"
      result[key] = Math.min(2, result[key] + 1)
    }
    try {
      if (stdin && typeof stdin === "object" && !Array.isArray(stdin)
        && (Object.getPrototypeOf(stdin) === Object.prototype || Object.getPrototypeOf(stdin) === null)
        && Reflect.ownKeys(stdin).length === 2) {
        const ended = Object.getOwnPropertyDescriptor(stdin, "readableEnded"), destroyed = Object.getOwnPropertyDescriptor(stdin, "destroyed")
        if (ended?.enumerable && destroyed?.enumerable && "value" in ended && "value" in destroyed
          && typeof ended.value === "boolean" && typeof destroyed.value === "boolean") {
          result.stdin = ended.value ? "ended" : destroyed.value ? "destroyed" : "open"
        }
      }
    } catch { /* An unreadable stdin snapshot remains unavailable. */ }
    return result
  } catch { return null }
}

export function observeParkedSettledResources(report, input, getResources = () => process.getActiveResourcesInfo()) {
  let value = null
  try { value = projectParkedSettledResources(getResources(), { readableEnded: input.readableEnded, destroyed: input.destroyed }) } catch {}
  try { report(`PARKED_SETTLED_RESOURCES ${value ? JSON.stringify(value) : "unavailable"}`) } catch {}
}
function exactStreamState(value, endedKey) {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)
      || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
      || Reflect.ownKeys(value).length !== 2) return "unavailable"
    const ended = Object.getOwnPropertyDescriptor(value, endedKey), destroyed = Object.getOwnPropertyDescriptor(value, "destroyed")
    if (!ended?.enumerable || !destroyed?.enumerable || !("value" in ended) || !("value" in destroyed)
      || typeof ended.value !== "boolean" || typeof destroyed.value !== "boolean") return "unavailable"
    return ended.value ? "ended" : destroyed.value ? "destroyed" : "open"
  } catch { return "unavailable" }
}

export function projectParkedSettledShutdownResources(resources, input) {
  try {
    if (!input || typeof input !== "object" || Array.isArray(input)
      || (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)
      || Reflect.ownKeys(input).length !== 3) return null
    const stdin = Object.getOwnPropertyDescriptor(input, "stdin")
    const stdout = Object.getOwnPropertyDescriptor(input, "stdout")
    const stderr = Object.getOwnPropertyDescriptor(input, "stderr")
    if (!stdin?.enumerable || !stdout?.enumerable || !stderr?.enumerable
      || !("value" in stdin) || !("value" in stdout) || !("value" in stderr)) return null
    const base = projectParkedSettledResources(resources, stdin.value)
    return base ? { ...base, stdout: exactStreamState(stdout.value, "writableEnded"), stderr: exactStreamState(stderr.value, "writableEnded") } : null
  } catch { return null }
}

function processStreamStates() {
  const state = (stream, endedKey) => {
    try { return { [endedKey]: stream[endedKey], destroyed: stream.destroyed } } catch { return null }
  }
  return { stdin: state(process.stdin, "readableEnded"), stdout: state(process.stdout, "writableEnded"), stderr: state(process.stderr, "writableEnded") }
}

const timeoutOrigins = ["settled_publisher", "submit_publisher", "wake_consumer", "bullmq", "ioredis", "postgres",
  "reviewed_transport", "parked_fixture", "worker_runtime", "node_runtime", "other"]
const timeoutSampleStages = ["early", "near_deadline", "last_chance"]
const timeoutOrigin = stack => {
  const frames = stack.split("\n").filter(line => /^\s*at /.test(line)
    && !line.includes("application-task-full-loop.parked-settled-apply-observation.fixture.mjs"))
  const caller = frames.find(line => !line.includes("node:") && !line.includes("internal/"))
  if (!caller) return "node_runtime"
  const callerFrame = caller.toLowerCase()
  return callerFrame.includes("settled-approved-fill-resume-publisher") ? "settled_publisher"
    : callerFrame.includes("application-submit-outbox") ? "submit_publisher"
      : callerFrame.includes("runtime/wakeup/consumer") || callerFrame.includes("runtime\\wakeup\\consumer") ? "wake_consumer"
        : callerFrame.includes("bullmq") ? "bullmq"
          : callerFrame.includes("ioredis") ? "ioredis"
            : callerFrame.includes("pg-pool") || callerFrame.includes("/pg/") || callerFrame.includes("\\pg\\") ? "postgres"
              : callerFrame.includes("application-task-full-loop.reviewed-submit-transport") ? "reviewed_transport"
                : callerFrame.includes("application-task-full-loop.parked-settled") ? "parked_fixture"
                  : /[\\/]apps[\\/]worker[\\/]/i.test(caller) ? "worker_runtime" : "other"
}
let activeTimeoutObserver

/** Observes live referenced Timeout origins with fixed labels; the hook adds no handles. */
export function startParkedSettledTimeoutOriginObserver(getResources = () => process.getActiveResourcesInfo()) {
  const active = new Map()
  const samples = new Map()
  let trackingIntact = true
  const hook = createHook({
    init(asyncId, type, _triggerAsyncId, resource) {
      if (type !== "Timeout") return
      if (active.size >= 512 || !resource || typeof resource.hasRef !== "function") { trackingIntact = false; return }
      let stack = ""
      try { stack = new Error().stack ?? "" } catch { trackingIntact = false }
      active.set(asyncId, { resource, origin: timeoutOrigin(stack) })
    },
    destroy(asyncId) { active.delete(asyncId) },
  })
  hook.enable()
  const observer = {
    snapshot(stage) {
      const origins = Object.fromEntries(timeoutOrigins.map(origin => [origin, 0]))
      const liveIds = new Set()
      let referenced = 0
      let observed = 0
      let snapshotExact = trackingIntact
      try {
        for (const [asyncId, entry] of active) {
          const hasRef = entry.resource.hasRef()
          if (typeof hasRef !== "boolean") { trackingIntact = false; snapshotExact = false; continue }
          if (!hasRef) continue
          liveIds.add(asyncId)
          referenced++
          origins[entry.origin] = Math.min(2, origins[entry.origin] + 1)
        }
        observed = getResources().filter(name => name === "Timeout").length
        if (Math.min(2, observed) !== Math.min(2, referenced)) snapshotExact = false
      } catch { snapshotExact = false }
      if (timeoutSampleStages.includes(stage)) samples.set(stage, samples.has(stage) ? null : snapshotExact ? liveIds : null)
      const sets = [...samples.values()]
      const continuity = sets.length < timeoutSampleStages.length ? "incomplete" : sets.some(set => !set) ? "ambiguous"
        : [...sets[0]].some(asyncId => sets.every(set => set.has(asyncId))) ? "same_timer" : "no_same_timer"
      return { state: snapshotExact ? "exact" : "ambiguous", referenced: Math.min(2, referenced), observed: Math.min(2, observed),
        origins: snapshotExact ? origins : Object.fromEntries(timeoutOrigins.map(origin => [origin, 0])), continuity }
    },
    close() {
      hook.disable()
      active.clear()
      samples.clear()
      if (activeTimeoutObserver === observer) activeTimeoutObserver = undefined
    },
  }
  activeTimeoutObserver?.close()
  activeTimeoutObserver = observer
  return observer
}

function reportParkedSettledTimeoutOrigins(report, stage) {
  if (!activeTimeoutObserver) return
  try { report(`PARKED_SETTLED_TIMEOUT_ORIGINS ${stage} ${JSON.stringify(activeTimeoutObserver.snapshot(stage))}`) } catch {}
}

export function observeParkedSettledShutdownResources(report, stage, getResources = () => process.getActiveResourcesInfo(), getStreams = processStreamStates) {
  if (!shutdownStages.has(stage)) return
  let value = null
  try { value = projectParkedSettledShutdownResources(getResources(), getStreams()) } catch {}
  try { report(`PARKED_SETTLED_SHUTDOWN_RESOURCES ${stage} ${value ? JSON.stringify(value) : "unavailable"}`) } catch {}
  reportParkedSettledTimeoutOrigins(report, stage)
}

/** These optional observations never keep an otherwise idle fixture alive. */
export function scheduleParkedSettledResourceSamples(report, input, getResources = () => process.getActiveResourcesInfo(), timeoutObserver) {
  for (const [stage, delay] of [["early", 250], ["near_deadline", 8_000], ["last_chance", 9_500]]) {
    let timer
    try {
      timer = setTimeout(() => {
        let value = null
        try { value = projectParkedSettledResources(getResources(), { readableEnded: input.readableEnded, destroyed: input.destroyed }) } catch {}
        try { report(`PARKED_SETTLED_RESOURCE_SAMPLE ${stage} ${value ? JSON.stringify(value) : "unavailable"}`) } catch {}
        reportParkedSettledTimeoutOrigins(report, stage)
        if (stage === "last_chance") timeoutObserver?.close()
      }, delay)
      timer.unref()
    } catch { if (timer) clearTimeout(timer) }
  }
}

export async function assertParkedSettledRole(pool, expected, nomination, database) {
  const { rows } = await pool.query(`SELECT current_user AS "login", session_user AS "sessionLogin", current_database() AS "database",
    role.rolsuper AS "superuser", role.rolbypassrls AS "bypassRls", role.rolcanlogin AS "canLogin",
    row_security_active('agent_sessions'::regclass) AS "sessionRls", row_security_active('agent_outbox'::regclass) AS "outboxRls",
    has_column_privilege('agent_outbox', 'payload', 'SELECT') AS "payloadSelect"
    FROM pg_catalog.pg_roles AS role WHERE role.rolname = current_user`)
  const role = rows[0]
  if (rows.length !== 1 || role?.login !== expected || role.sessionLogin !== expected || role.database !== database
    || role.superuser !== false || role.bypassRls !== false || role.canLogin !== true || role.sessionRls !== true || role.outboxRls !== true
    || role.payloadSelect !== !nomination) throw new Error("parked_settled_role_boundary_invalid")
}

export async function waitForParkedSettledWorker(queue) {
  const deadline = Date.now() + 9_000
  while (Date.now() < deadline) {
    if (await queue.applyQueue.getWorkersCount() === 1) return
    await new Promise(resolveWait => setTimeout(resolveWait, 50))
  }
  throw new Error("parked_settled_apply_worker_registration_timeout")
}

export function readParkedSettledCommand(input) {
  input.setEncoding("utf8")
  return new Promise((resolveCommand, rejectCommand) => {
    let buffer = ""
    const cleanup = () => { input.off("data", onData); input.off("end", onEnd); input.off("error", onError) }
    const onEnd = () => { cleanup(); rejectCommand(new Error("parked_settled_worker_input_closed")) }
    const onError = () => { cleanup(); rejectCommand(new Error("parked_settled_worker_input_failed")) }
    const onData = chunk => {
      buffer += String(chunk)
      if (buffer.length > 512) return onError()
      const lines = buffer.split("\n")
      buffer = lines.pop() ?? ""
      if (!lines.length) return
      cleanup()
      resolveCommand(lines[0].trim())
    }
    input.on("data", onData); input.once("end", onEnd); input.once("error", onError)
  })
}

const shutdownStages = new Set(["shutdown_command", "apply_worker_close", "apply_run", "private_runtime_close",
  "cleanup_apply_worker_close", "cleanup_apply_run", "queue_worker_close", "queue_close", "browser_slots_close",
  "apply_results_pool_close", "worker_pool_close", "nomination_pool_close", "redis_close"])
const shutdownDispositions = new Set(["started", "completed", "failed"])

function reportShutdownStage(report, stage, disposition) {
  if (!shutdownStages.has(stage) || !shutdownDispositions.has(disposition)) return
  try { report(`PARKED_SETTLED_SHUTDOWN_STAGE ${stage} ${disposition}`) } catch { /* Optional observation. */ }
}

export async function observeParkedSettledShutdownStage(report, stage, action, observation = {}) {
  reportShutdownStage(report, stage, "started")
  try {
    const result = await action()
    reportShutdownStage(report, stage, "completed")
    return result
  } catch (error) {
    reportShutdownStage(report, stage, "failed")
    throw error
  } finally {
    observeParkedSettledShutdownResources(report, stage, observation.getResources, observation.getStreams)
  }
}
