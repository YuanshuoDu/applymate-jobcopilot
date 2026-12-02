import { Pool } from "pg"
import {
  isNativeV3Witness, observeNativeV3ProbeModel, observeOwnerBuildQueries, ownerBuildFixtureControls, ownerBuildFixtureInput,
  ownerBuildProbePlan, ownerBuildProbePlanAccepted, restrictedOwnerBuildNominationPool,
} from "./root-task-history-owner-build-v3-restart-mode.fixture.mjs"

const pgUrl = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"
const redisUrl = "redis://127.0.0.1:6379/15"

function assertDisposableServices(env) {
  if (env.CI !== "true" || env.NODE_ENV !== "test" || env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true"
    || env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true" || env.AGENT_RUNTIME_PG_TEST_URL !== pgUrl
    || env.DATABASE_URL !== pgUrl || env.AGENT_TURN_REDIS_TEST_DISPOSABLE !== "true"
    || env.RUN_AGENT_TURN_REDIS_INTEGRATION !== "1" || env.AGENT_TURN_REDIS_TEST_URL !== redisUrl
    || env.REDIS_URL !== redisUrl) throw new Error("owner_build_disposable_services_required")
}

function marker(value) { process.stdout.write(value + "\n") }

function historyFrames(request) {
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
  return history
}

function historyProjection(request) {
  const history = historyFrames(request)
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
const usage = { type: "usage", inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0.001 }
function toolOutput(request, callId) {
  const part = request.messages.flatMap(message => message.content).findLast(value =>
    value.type === "tool_result" && value.toolUseId === callId)
  if (!part) return undefined
  if (part.isError || typeof part.content !== "string") throw new Error("owner_build_source_tool_result_invalid")
  return JSON.parse(part.content)
}
async function* historySourceRoot(request) {
  const planId = "owner-build-source-plan", waitId = "owner-build-source-wait"
  const plan = toolOutput(request, planId)
  yield usage
  if (plan === undefined) {
    yield { type: "tool_call_completed", callId: planId, name: "agent.plan", arguments: { expectedRevision: 0, nodes: [{
      key: "analyst", templateId: "analyst", goal: "OWNER_BUILD_SOURCE_PRIVATE", successCriteria: ["Assess the saved synthetic role"],
      dependsOn: [], verification: { schemaVersion: "agent-harness.v2.task-graph-verification.v1", role: "analyst",
        criteria: [{ id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } }] },
    }] } }
    yield done
    return
  }
  const node = plan?.nodes?.[0]
  if (!["accepted", "duplicate"].includes(plan?.status) || !Array.isArray(plan?.nodes) || plan.nodes.length !== 1 || node?.key !== "analyst"
    || typeof node.taskId !== "string") throw new Error("owner_build_source_plan_invalid")
  const wait = toolOutput(request, waitId)
  if (wait === undefined) {
    yield { type: "tool_call_completed", callId: waitId, name: "agent.wait", arguments: {
      idempotencyKey: waitId + ":" + request.metadata.turnId, taskIds: [node.taskId], mode: "all", timeoutMs: 20_000,
    } }
    yield done
    return
  }
  const outcome = wait?.status === "waiting" ? toolOutput(request, "wait:" + wait.waitId) : wait
  const analyst = outcome?.tasks?.[0]
  if (outcome?.status !== "ready" || outcome.waitId !== wait?.waitId || !Array.isArray(outcome.tasks)
    || outcome.tasks.length !== 1 || analyst?.taskId !== node.taskId
    || analyst.role !== "analyst" || analyst.status !== "completed" || analyst.verificationReport?.status !== "passed") {
    throw new Error("owner_build_source_analyst_incomplete")
  }
  yield { type: "text_delta", text: JSON.stringify({ schemaVersion: "agent-harness.v2.final", response: "The saved role was assessed." }) }
  yield { type: "completed", finishReason: "stop" }
}
function historySourceChild(input, task) {
  if (input.mode !== "native-v3-a" || task.userId !== input.ownerId || task.sessionId !== input.sourceSessionId
    || task.role !== "analyst" || task.taskType !== "job_analysis") throw new Error("owner_build_unexpected_child_model")
  return { id: "owner-build-source-analyst", profile, async *stream(request) {
    const callId = "owner-build-source-job", jobId = input.historyJobId
    const observed = toolOutput(request, callId)
    yield usage
    if (observed === undefined) {
      yield { type: "tool_call_completed", callId, name: "jobs.get", arguments: { jobId } }
      yield done
      return
    }
    const job = observed?.job
    if (job?.id !== jobId || job.source !== "greenhouse") throw new Error("owner_build_source_job_unbound")
    const evidence = { id: "read:job:" + jobId, kind: "job", ref: jobId, source: job.source }
    yield { type: "text_delta", text: JSON.stringify({ schemaVersion: "agent-harness.v2.subagent.result", role: "analyst",
      status: "completed", findings: [{ jobId, score: 8, evidenceIds: [evidence.id] }], evidence: [evidence], summary: "Assessed one saved role." }) }
    yield { type: "completed", finishReason: "stop" }
  } }
}
function modelFactory(input, control, reads) {
  const observeProbe = observeNativeV3ProbeModel(input, marker)
  let original, probePlan
  return ({ state }) => ({ adapter: {
    id: "owner-build-restart-fixture", profile,
    async *stream(request) {
      const own = state.scope.userId === input.ownerId
      const sessionId = request.metadata.sessionId
      if (own && input.mode === "native-v3-a" && sessionId === input.sourceSessionId) {
        try { yield* historySourceRoot(request) }
        catch { marker("OWNER_BUILD_SOURCE_FAILED"); throw new Error("owner_build_source_failed") }
        return
      }
      if (own && input.mode === "native-v3-b" && sessionId === input.coldSessionId) {
        if (control.phase() !== "cold" || reads.coldSource || historyFrames(request).length !== 0) {
          marker("OWNER_BUILD_COLD_HISTORY_PRESENT")
          throw new Error("owner_build_cold_history_unexpected")
        }
        marker("OWNER_BUILD_COLD_HISTORY_UNAVAILABLE")
      }
      const probe = own && state.goal === input.probeGoal
        && (input.mode === "b" || (input.mode === "native-v3-b" && sessionId === input.probeSessionId))
      observeProbe(control.phase(), state, request.metadata, probe)
      if (probe && original === undefined) {
        try {
          if (control.phase() !== "capture" || !reads.coverage || !reads.source) throw new Error("certified_read_missing")
          original = historyProjection(request)
          if (input.mode === "native-v3-b") probePlan = ownerBuildProbePlan(historyFrames(request)[0])
        } catch { marker("OWNER_BUILD_CAPTURE_FAILED"); throw new Error("owner_build_capture_failed") }
        marker("OWNER_BUILD_CAPTURED")
        if (!await control.proceed) throw new Error("owner_build_fixture_shutdown")
        if (probePlan) yield { type: "tool_call_completed", callId: "owner-build-plan", name: "agent.plan", arguments: probePlan }
        else yield { type: "tool_call_completed", callId: "owner-build-list", name: "agent.list", arguments: {} }
      } else {
        if (probe) {
          try {
            if (control.phase() !== "replay" || reads.replay || historyProjection(request) !== original) throw new Error("replay_changed")
            if (probePlan) {
              if (!ownerBuildProbePlanAccepted(toolOutput(request, "owner-build-plan"))) throw new Error("plan_receipt_invalid")
              marker("OWNER_BUILD_PLAN_ACCEPTED")
              if (!await control.awaitPlanReplay()) throw new Error("owner_build_fixture_shutdown")
              if (control.phase() !== "replay" || reads.replay || historyProjection(request) !== original) throw new Error("replay_changed")
            }
          } catch { marker("OWNER_BUILD_REPLAY_FAILED"); throw new Error("owner_build_replay_failed") }
          marker("OWNER_BUILD_REPLAYED")
        }
        yield { type: "tool_call_completed", callId: "owner-build-park", name: "agent.ask_user", arguments: parkQuestion }
      }
      yield usage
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
  const explicit = isNativeV3Witness(input)
  const nominationPool = input.mode === "dispatch" || explicit
    ? restrictedOwnerBuildNominationPool(pgUrl, marker, explicit, control.beforeScan) : undefined
  try {
    await startup.startProductionWorkerRuntime({ pool, workerId,
      rootTaskHistoryOwnerBuild: nominationPool ? (explicit ? { mode: "native-explicit-v3", nominationPool } : { nominationPool }) : true,
    productionFlags: {
      taskGraphPlanningEnabled: true, childExecutionEnabled: true, coordinationEnabled: true, consumeWaitOutcomes: true,
      canonicalAutomationEnabled: false, turnBoundaryCompactionEnabled: false, crossSessionRootTaskHistoryEnabled: true,
    },
    onBootstrapReady: storeBootstrap, startAgentRunWorker() {},
    }, {
    createCanonicalTurnRuntime(runtimePool, options) {
      return runtime.createCanonicalTurnRuntime(runtimePool, { ...options,
        privateTerminalHistoryMaintenance: explicit ? "certified-explicit" : "certified",
        privateObjectiveHistoryBuildIntent: explicit ? "explicit-v3" : true, modelRuntimeFactory: modelFactory(input, control, readStats),
        ...templates.taskGraphRuntimeOptions(commands.createPgTaskGraphCommandPort(runtimePool)) })
    },
    createOptionalProductionChildExecutor(options) {
      return child.createOptionalProductionChildExecutor({ ...options, authorizeUsage,
        modelRuntimeFactory: ({ task }) => historySourceChild(input, task) })
    },
    createWorkerUsageAuthorizer: () => authorizeUsage,
    createCanonicalExecutionProjection: execution.createCanonicalExecutionProjection,
    createCanonicalSessionProjection: session.createCanonicalSessionProjection,
    startProductionAgentRuntime(options) {
      return bootstrap.startProductionAgentRuntime({ ...options, bootstrapOptions(instance) {
        const base = options.bootstrapOptions(instance)
        return { ...base, ownerId: workerId, turnRecoveryIntervalMs: 40,
          ...(explicit ? { waitResolver: { ...base.waitResolver, intervalMs: 40 }, subagents: { ...base.subagents, intervalMs: 40 } } : {}) }
      } })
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
  const control = ownerBuildFixtureControls(marker, input.mode === "native-v3-a", input.mode === "native-v3-b", input.mode === "native-v3-b")
  const reads = observeOwnerBuildQueries(pool, input.sourceSessionId, control.phase, isNativeV3Witness(input))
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
  await run(ownerBuildFixtureInput(JSON.parse(process.argv[2] ?? "null")))
} catch {
  process.stderr.write("OWNER_BUILD_CHILD_FAILED\n")
  process.exitCode = 1
}
