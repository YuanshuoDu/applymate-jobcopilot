import { Pool } from "pg"

const database = process.env.AGENT_RUNTIME_PG_TEST_URL
const redis = process.env.AGENT_TURN_REDIS_TEST_URL
const disposablePair = [["5432", "6379"], ["15432", "16379"]].some(([pgPort, redisPort]) =>
  database === `postgresql://nested_fixture:nested_fixture_only@127.0.0.1:${pgPort}/applymate_nested_delegation_ci`
  && redis === `redis://127.0.0.1:${redisPort}/15`)
const endpoint = process.env.AGENT_RUNTIME_USAGE_URL
const report = message => process.send?.(message)
let stage = "guard"

function command(expected, timeoutMs) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer)
      process.off("message", receive)
      process.off("disconnect", disconnected)
    }
    const stop = () => { cleanup(); reject(new Error("worker_barrier_closed")) }
    const disconnected = () => expected === "shutdown" ? (cleanup(), resolve()) : stop()
    const receive = message => {
      if (message !== expected) return
      cleanup()
      resolve()
    }
    const timer = setTimeout(stop, timeoutMs)
    process.on("message", receive)
    process.once("disconnect", disconnected)
  })
}

const profile = {
  provider: "anthropic", model: "fixture-root-http-budget", nativeTools: true, structuredOutput: true, streaming: true,
  continuationCursor: false, supportsParallelTools: false, supportsStreamingToolArgs: false, supportsReasoningSummary: false,
  supportsResponseContinuation: false, supportsProviderConversation: false, supportsBackgroundResponse: false,
  maxContextTokens: null, maxOutputTokens: null, defaultMaxOutputTokens: 128, costClass: "low",
}

async function run(pool, ids) {
  stage = "imports"
  const { createWorkerUsageAuthorizer } = await import("../../queue/ai-usage-bridge.ts")
  const { createProductionWorkerBootstrap } = await import("../../queue/production-bootstrap.ts")
  const { createCanonicalTurnRuntime } = await import("../canonical-turn-runtime.ts")
  const { loadCanonicalTurnState } = await import("../canonical-turn-state.ts")
  const { createProductionChildExecutor } = await import("./production-child-runtime.ts")
  const { normalizeSubagentPolicy } = await import("./types.ts")
  const { ROLE_RESULT_SCHEMA } = await import("./role-results.ts")
  const { closeSharedRedisConnections } = await import("../../redis.ts")
  const { enqueueTurn } = await import("../turns/turn-queue.ts")
  const { parseTurnJobPayload } = await import("../turns/lease.ts")
  stage = "runtime"
  const authorizeUsage = createWorkerUsageAuthorizer()
  let rootCalls = 0
  let runtime
  const ownerId = `fixture-root-http-${process.pid}`
  const rootAdapter = {
    id: "fixture-root-http", profile,
    async *stream(request) {
      if (++rootCalls !== 1 || request.tools?.some(tool => tool.name === "scout.delegate")) {
        report({ type: "unexpected_execution" })
        throw new Error("unexpected_root_execution")
      }
      const { rows: [turn] } = await pool.query(
        'SELECT "rootTaskId" FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3',
        [ids.turnId, ids.sessionId, ids.userId],
      )
      if (!turn?.rootTaskId) throw new Error("root_missing")
      const allowScout = command("run_scout", 30_000)
      report({ type: "root_started", cap: request.maxOutputTokens })
      await allowScout
      // Ordinary Root-owned child creation. No nested Scout profile, authority or row seeding.
      try {
        const spawn = await runtime.manager.spawnAtomic({
          userId: ids.userId, sessionId: ids.sessionId, turnId: ids.turnId,
          parentTaskId: turn.rootTaskId, role: "scout", taskType: "scout.read",
          goal: "Read synthetic job evidence", constraints: [], successCriteria: ["Return a Scout result"],
          allowedActions: ["jobs.search"], context: {},
          expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" },
          policy: normalizeSubagentPolicy({ maxConcurrency: 2, maxDepth: 1, maxFanOut: 1, maxAttempts: 1 }),
        }, "root-http-budget-fixture-scout")
        if (!spawn.atomic || spawn.duplicate) throw new Error("scout_spawn_failed")
      } catch (error) {
        report({ type: "worker_failed", stage: error?.message === "Child allowed actions exceed parent policy" ? "scout_policy" : "scout_spawn" })
        throw error
      }
      const release = command("release_root", 30_000)
      report({ type: "scout_spawned" })
      await release
      yield { type: "text_delta", text: "The saved fixture role is Software Engineer." }
      yield { type: "usage", inputTokens: 8, outputTokens: 4, estimatedCostUsd: 0.001 }
      yield { type: "completed", finishReason: "stop" }
    },
  }
  runtime = await createCanonicalTurnRuntime(pool, {
    workerId: ownerId, authorizeUsage,
    productionFlags: { childExecutionEnabled: true, coordinationEnabled: false, taskGraphPlanningEnabled: false,
      canonicalAutomationEnabled: false, consumeWaitOutcomes: false, turnBoundaryCompactionEnabled: false },
    // Supply an actual owned fixture record for the normal final evidence verifier.
    // Canonical state/lease loading and the context builder's ownership fence still run.
    stateLoader: async (statePool, lease, now, options) => {
      const state = await loadCanonicalTurnState(statePool, lease, now, options)
      const { rows: [job] } = await pool.query(
        'SELECT id, "userId", role FROM "Job" WHERE id = $1 AND "userId" = $2', [ids.jobId, lease.userId],
      )
      if (!job) throw new Error("owned_fixture_job_missing")
      const reference = { id: job.id, ownerId: job.userId, kind: "job", resource: "job", label: job.role }
      return { ...state, snapshot: { ...state.snapshot, businessRefs: [...state.snapshot.businessRefs, reference] } }
    },
    modelRuntimeFactory: () => ({ adapter: rootAdapter, registry: {}, candidates: [] }),
  })
  const executeScout = createProductionChildExecutor({
    pool, authorizeUsage, subagentManager: () => runtime.manager,
    modelRuntimeFactory: () => ({
      id: "fixture-scout-http", profile,
      async *stream() {
        report({ type: "unexpected_execution" })
        throw new Error("denied_scout_reached_model")
      },
    }),
  })
  // Capture the Web-owned dispatch before bootstrap starts the recovery scanner.
  // Both direct enqueue and scanner publication must use this exact generation-0 payload.
  stage = "web_dispatch"
  const dispatchKey = `turn-dispatch:${ids.turnId}`
  const dispatchResult = await pool.query(
    `SELECT dispatch."aggregateId", dispatch."topic", dispatch."idempotencyKey", dispatch."payload",
            dispatch."attemptCount", dispatch."publishedAt", dispatch."lastError",
            turn."id" AS "turnId", turn."sessionId", turn."userId", turn."source", turn."status", turn."leaseOwnerId"
     FROM "agent_outbox" AS dispatch
     JOIN "agent_turns" AS turn
       ON turn."id" = $2 AND turn."sessionId" = $3 AND turn."userId" = $4
     JOIN "agent_sessions" AS session
       ON session."id" = turn."sessionId" AND session."userId" = turn."userId"
     WHERE dispatch."idempotencyKey" = $1`,
    [dispatchKey, ids.turnId, ids.sessionId, ids.userId],
  )
  const dispatch = dispatchResult.rows[0]
  const dispatchPayload = parseTurnJobPayload(dispatch?.payload)
  if (dispatchResult.rows.length !== 1 || dispatch?.aggregateId !== ids.sessionId
    || dispatch?.topic !== "agent.turn.dispatch" || dispatch?.idempotencyKey !== dispatchKey
    || dispatch?.attemptCount !== 0 || dispatch?.publishedAt !== null || dispatch?.lastError !== null
    || dispatch?.turnId !== ids.turnId || dispatch?.sessionId !== ids.sessionId || dispatch?.userId !== ids.userId
    || dispatch?.source !== "user" || dispatch?.status !== "queued" || dispatch?.leaseOwnerId !== null
    || dispatchPayload?.turnId !== ids.turnId || dispatchPayload?.sessionId !== ids.sessionId
    || dispatchPayload?.ownerId !== `web:${ids.turnId}`) {
    throw new Error("web_dispatch_fixture_invalid")
  }
  stage = "bootstrap"
  let bootstrap
  try {
    bootstrap = await createProductionWorkerBootstrap({
      pool, runtime, ownerId,
      subagents: { intervalMs: 100, execute: input => {
        const { lease } = input
        if (lease.sessionId !== ids.sessionId || lease.turnId !== ids.turnId || lease.userId !== ids.userId
          || lease.role !== "scout" || lease.depth !== 1 || lease.parentTaskId !== lease.rootTaskId) {
          report({ type: "unexpected_execution" })
          throw new Error("unexpected_scout_lease")
        }
        return executeScout(input)
      } },
    })
    stage = "enqueue"
    await enqueueTurn(pool, bootstrap.turns.queue, dispatchPayload)
    stage = "execution"
    const stop = command("shutdown", 85_000)
    report({ type: "worker_ready" })
    await stop
  } finally {
    try { await bootstrap?.close() } finally { await closeSharedRedisConnections() }
  }
}

try {
  if (!process.send || process.env.CI !== "true" || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true"
    || process.env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true" || !disposablePair
    || process.env.DATABASE_URL !== database || process.env.AGENT_TURN_REDIS_TEST_DISPOSABLE !== "true"
    || process.env.REDIS_URL !== redis
    || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/api\/internal\/agent-runtime\/usage$/.test(endpoint ?? "")
    || !process.env.AGENT_WORKER_SECRET) throw new Error("disposable_services_required")
  const pool = new Pool({ connectionString: database, max: 8 })
  try { await run(pool, JSON.parse(process.argv[2])) } finally { await pool.end() }
} catch {
  report({ type: "worker_failed", stage })
  process.exitCode = 1
} finally {
  if (process.connected) process.disconnect()
}
