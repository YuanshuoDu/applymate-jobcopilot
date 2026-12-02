import { createInterface } from "node:readline"
import { Pool } from "pg"

const pgUrl = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"
const redisUrl = "redis://127.0.0.1:6379/15"

function assertDisposableServices(env) {
  if (env.CI !== "true" || env.NODE_ENV !== "test" || env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true"
    || env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true" || env.AGENT_RUNTIME_PG_TEST_URL !== pgUrl
    || env.DATABASE_URL !== pgUrl || env.AGENT_TURN_REDIS_TEST_DISPOSABLE !== "true"
    || env.RUN_AGENT_TURN_REDIS_INTEGRATION !== "1" || env.AGENT_TURN_REDIS_TEST_URL !== redisUrl
    || env.REDIS_URL !== redisUrl) throw new Error("owner_build_disposable_services_required")
}

function inScope(input) {
  if (!input || !["a", "b", "dispatch"].includes(input.mode) || Object.keys(input).sort().join(",") !== "mode,ownerId,probeGoal,sourceSessionId"
    || ![input.ownerId, input.probeGoal, input.sourceSessionId].every(value =>
      typeof value === "string" && value.length > 0 && value.length <= 160 && value.trim() === value)) {
    throw new Error("owner_build_fixture_input_invalid")
  }
  return input
}

function marker(value) { process.stdout.write(value + "\n") }

function restrictedNominationPool() {
  const pool = new Pool({ connectionString: pgUrl, application_name: "owner-build-nominator-" + process.pid, max: 1 })
  return {
    async connect() {
      const client = await pool.connect()
      const release = client.release.bind(client)
      try {
        if ((await client.query('SET ROLE "applymate_owner_history_build_nominator"')).command !== "SET") throw new Error()
        const role = await client.query("SELECT CURRENT_USER::text AS role")
        if (role.rowCount !== 1 || role.rows[0]?.role !== "applymate_owner_history_build_nominator") throw new Error()
        marker("OWNER_BUILD_NOMINATOR_ATTESTED")
        client.release = error => {
          if (error) return release(error)
          void client.query("RESET ROLE").then(() => release(), () => release(true))
        }
        return client
      } catch {
        release(true)
        throw new Error("owner_build_nomination_role_unavailable")
      }
    },
    end: () => pool.end(),
  }
}

function observeQueries(pool, sourceSessionId, phase) {
  const calls = { coverage: false, source: false, replay: false }
  const connect = pool.connect.bind(pool), wrapped = new WeakSet()
  function instrument(client) {
    if (wrapped.has(client)) return client
    wrapped.add(client)
    const query = client.query.bind(client)
    client.query = (statement, ...args) => {
      const sql = typeof statement === "string" ? statement : statement?.text
      const values = Array.isArray(args[0]) ? args[0] : statement?.values
      if (typeof sql === "string" && phase() !== "idle") {
        const coverage = sql.includes('"agent_root_history_eligible_') || sql.includes('"agent_root_history_session_runs"')
        const source = sql.includes('AS "boundTerminalEventId"') || sql.includes('event."sessionId" <> $1')
          || Boolean(values?.includes(sourceSessionId))
        if (phase() === "capture") {
          calls.coverage ||= sql.includes('"agent_root_history_eligible_coverage_certificates"')
          calls.source ||= source
        } else if (coverage || source) calls.replay = true
      }
      return query(statement, ...args)
    }
    return client
  }
  pool.connect = callback => typeof callback === "function"
    ? connect((error, client, release) => callback(error, client ? instrument(client) : client, release))
    : connect().then(instrument)
  return calls
}

function controls() {
  let phase = "idle", release
  const proceed = new Promise(resolve => { release = resolve })
  const commands = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const stopped = new Promise(resolve => commands.once("close", () => { release(false); resolve() }))
  commands.on("line", line => {
    if (line === "arm-probe" && phase === "idle") {
      phase = "capture"
      marker("OWNER_BUILD_PROBE_ARMED")
    } else if (line === "resume-probe" && phase === "capture") {
      phase = "replay"
      release(true)
    } else if (line === "shutdown") commands.close()
    else {
      process.exitCode = 1
      commands.close()
    }
  })
  return { stopped, proceed, phase: () => phase, close: () => commands.close() }
}

function historyProjection(request) {
  const history = []
  for (const message of request.messages) {
    for (const part of message.content) {
      if (part.type !== "text" || typeof part.text !== "string") continue
      for (const line of part.text.split("\n")) {
        if (!line.startsWith("{")) continue
        try {
          const value = JSON.parse(line)
          if (value?.kind === "root_task_history" && value.historical === true) history.push(value)
        } catch { /* Other context fields can contain unrelated text. */ }
      }
    }
  }
  if (history.length !== 1 || history[0].turns.length !== 1
    || !history[0].turns[0].nodes.some(node => node.taskKind === "analyst" && node.status === "completed")
    || JSON.stringify(request.messages).includes("OWNER_BUILD_SOURCE_PRIVATE")) {
    throw new Error("owner_build_history_projection_missing")
  }
  return JSON.stringify(history[0])
}

const authorizeUsage = async () => ({ outputReservationRequired: false, maxOutputTokens: null,
  settle: async () => undefined, settleUnknown: async () => undefined })
const profile = {
  provider: "fixture", model: "fixture", nativeTools: true, structuredOutput: false, streaming: true,
  continuationCursor: false, supportsParallelTools: false, supportsStreamingToolArgs: false, supportsReasoningSummary: false,
  supportsResponseContinuation: false, supportsProviderConversation: false, supportsBackgroundResponse: false,
  maxContextTokens: null, maxOutputTokens: null, costClass: "low",
}
const parkQuestion = { question: "Which test option should remain parked?", choices: [{ label: "Keep parked", value: "park" }] }
const done = { type: "completed", finishReason: "tool_calls" }

function modelFactory(input, control, reads) {
  let original
  return ({ state }) => ({ adapter: {
    id: "owner-build-restart-fixture", profile,
    async *stream(request) {
      const probe = input.mode === "b" && state.scope.userId === input.ownerId && state.goal === input.probeGoal
      if (probe && original === undefined) {
        try {
          if (control.phase() !== "capture" || !reads.coverage || !reads.source) throw new Error("certified_read_missing")
          original = historyProjection(request)
        } catch { marker("OWNER_BUILD_CAPTURE_FAILED"); throw new Error("owner_build_capture_failed") }
        marker("OWNER_BUILD_CAPTURED")
        if (!await control.proceed) throw new Error("owner_build_fixture_shutdown")
        yield { type: "tool_call_completed", callId: "owner-build-list", name: "agent.list", arguments: {} }
      } else {
        if (probe) {
          try {
            if (control.phase() !== "replay" || reads.replay || historyProjection(request) !== original) throw new Error("replay_changed")
          } catch { marker("OWNER_BUILD_REPLAY_FAILED"); throw new Error("owner_build_replay_failed") }
          marker("OWNER_BUILD_REPLAYED")
        }
        yield { type: "tool_call_completed", callId: "owner-build-park", name: "agent.ask_user", arguments: parkQuestion }
      }
      yield { type: "usage", inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0.001 }
      yield done
    },
  }, registry: {}, candidates: [] })
}

async function startRuntime(pool, input, control, readStats, storeBootstrap) {
  const [bootstrap, startup, runtime, child, commands, templates, execution, session] = await Promise.all([
    import("../../queue/production-bootstrap.ts"), import("../../queue/production-worker-runtime.ts"),
    import("../canonical-turn-runtime.ts"), import("../subagents/production-child-runtime.ts"),
    import("../subagents/pg-task-graph-command-port.ts"), import("../subagents/task-graph-templates.ts"),
    import("../canonical-execution-projection.ts"), import("../canonical-session-projection.ts"),
  ])
  const workerId = "owner-build-witness-" + process.pid
  // ObjectiveStart already persists canonical Turn dispatch for the bootstrap recovery scanner.
  const nominationPool = input.mode === "dispatch" ? restrictedNominationPool() : undefined
  try {
    await startup.startProductionWorkerRuntime({ pool, workerId,
      rootTaskHistoryOwnerBuild: nominationPool ? { nominationPool } : true,
    productionFlags: {
      taskGraphPlanningEnabled: true, childExecutionEnabled: true, coordinationEnabled: true, consumeWaitOutcomes: true,
      canonicalAutomationEnabled: false, turnBoundaryCompactionEnabled: false, crossSessionRootTaskHistoryEnabled: true,
    },
    onBootstrapReady: storeBootstrap, startAgentRunWorker() {},
    }, {
    createCanonicalTurnRuntime(runtimePool, options) {
      return runtime.createCanonicalTurnRuntime(runtimePool, { ...options, privateTerminalHistoryMaintenance: "certified",
        privateObjectiveHistoryBuildIntent: true, modelRuntimeFactory: modelFactory(input, control, readStats),
        ...templates.taskGraphRuntimeOptions(commands.createPgTaskGraphCommandPort(runtimePool)) })
    },
    createOptionalProductionChildExecutor(options) {
      return child.createOptionalProductionChildExecutor({ ...options, authorizeUsage,
        modelRuntimeFactory() { throw new Error("owner_build_unexpected_child_model") } })
    },
    createWorkerUsageAuthorizer: () => authorizeUsage,
    createCanonicalExecutionProjection: execution.createCanonicalExecutionProjection,
    createCanonicalSessionProjection: session.createCanonicalSessionProjection,
    startProductionAgentRuntime(options) {
      return bootstrap.startProductionAgentRuntime({ ...options, bootstrapOptions: instance => ({
        ...options.bootstrapOptions(instance), ownerId: workerId, turnRecoveryIntervalMs: 40,
      }) })
    },
    })
  } catch (error) {
    await nominationPool?.end().catch(() => undefined)
    throw error
  }
  return nominationPool
}

async function run(input) {
  const pool = new Pool({ connectionString: pgUrl, application_name: "owner-build-witness-" + process.pid,
    max: 8, connectionTimeoutMillis: 5_000 })
  const control = controls()
  const reads = observeQueries(pool, input.sourceSessionId, control.phase)
  let bootstrap, nominationPool
  try {
    nominationPool = await startRuntime(pool, input, control, reads, value => { bootstrap = value })
    marker("OWNER_BUILD_READY")
    await control.stopped
  } finally {
    control.close()
    process.stdin.destroy()
    let closeFailed = false
    const close = async action => { try { await action() } catch { closeFailed = true } }
    await close(async () => { await bootstrap?.close() })
    await close(async () => { await nominationPool?.end() })
    await close(() => pool.end())
    await close(async () => { await (await import("../../redis.ts")).closeSharedRedisConnections() })
    if (closeFailed) throw new Error("owner_build_cleanup_failed")
  }
  if (process.exitCode !== 1) marker("OWNER_BUILD_CLOSED")
}

try {
  assertDisposableServices(process.env)
  await run(inScope(JSON.parse(process.argv[2] ?? "null")))
} catch {
  process.stderr.write("OWNER_BUILD_CHILD_FAILED\n")
  process.exitCode = 1
}
