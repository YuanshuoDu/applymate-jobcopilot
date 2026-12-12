const [, , mode, raw] = process.argv
const input = JSON.parse(raw)
const ackPhases = new Set()
function ackPhase(name) {
  if ((mode === "recover-unknown" || mode === "recover-unknown-ack-lost") && !ackPhases.has(name)) { ackPhases.add(name); process.stdout.write(`${name}\n`) }
}
function queryPhase(sql) {
  if (sql === "BEGIN") return "begin"
  if (sql === "COMMIT") return "commit"
  if (sql === "ROLLBACK") return "rollback"
  if (typeof sql !== "string") return "other"
  const statement = sql.trim()
  if (statement.startsWith("SELECT pg_advisory_xact_lock")) return "chronology"
  if (statement.includes('FROM "agent_sessions"') && statement.includes("FOR UPDATE")) return "session_lock"
  if (statement.includes('FROM "agent_turns"') && statement.includes("FOR UPDATE")) return "turn_lock"
  if (statement.includes('FROM "sub_agent_tasks"') && statement.includes("FOR UPDATE")) return "root_lock"
  if (/^SELECT "id","taskId","ordinal","attempt","status","inputThroughSequence","consumedInputIds","modelProfileSnapshot"\s+FROM "agent_steps" WHERE "sessionId"=\$1 AND "turnId"=\$2 AND "taskId"=\$3 AND "status"='streaming'\s+ORDER BY "ordinal" DESC,"attempt" DESC LIMIT 2$/.test(statement)) return "step_candidates"
  if (statement.includes('FROM "agent_steps"')) return "step_read"
  if (statement.includes('FROM "agent_outbox" AS binding') && statement.includes('JOIN "agent_events" AS agenda')) return "context_binding_read"
  if (statement.includes("cognitive.agenda")) return "agenda_read"
  if (statement.includes("model.started")) return "model_evidence"
  if (statement.startsWith('INSERT INTO "agent_events"')) return "event_write"
  if (statement.startsWith('UPDATE "agent_steps"')) return "step_write"
  if (statement.startsWith('UPDATE "agent_turns"')) return "turn_write"
  if (statement.startsWith('UPDATE "sub_agent_tasks"')) return "root_write"
  if (statement.startsWith('UPDATE "agent_inputs"')) return "input_write"
  if (statement.includes('FROM "agent_outbox"')) return "outbox_read"
  if (statement.includes('FROM "agent_items"')) return "item_read"
  if (statement.includes('FROM "agent_wait_conditions"')) return "wait_read"
  if (statement.includes('FROM "agent_events"')) return "event_read"
  return "other"
}
function safeFailurePhase(error) {
  if (error && typeof error === "object" && error.name === "ProviderResultUnknownTerminalError") {
    return error.commit?.status === "provider_result_unknown" ? "ACK_PHASE_FAILURE_TERMINAL_COMMITTED" : "ACK_PHASE_FAILURE_TERMINAL_UNCERTAIN"
  }
  const known = new Map([
    ["provider_result_unknown_terminal_identity_invalid", "ACK_PHASE_FAILURE_IDENTITY"],
    ["provider_result_unknown_terminal_context_unavailable", "ACK_PHASE_FAILURE_CONTEXT"],
    ["provider_result_unknown_terminal_evidence_unavailable", "ACK_PHASE_FAILURE_EVIDENCE"],
    ["provider_result_unknown_terminal_duplicate", "ACK_PHASE_FAILURE_DUPLICATE"],
    ["provider_result_unknown_terminal_event_conflict", "ACK_PHASE_FAILURE_EVENT_CONFLICT"],
    ["provider_result_unknown_terminal_step_conflict", "ACK_PHASE_FAILURE_STEP_CONFLICT"],
    ["provider_result_unknown_terminal_turn_conflict", "ACK_PHASE_FAILURE_TURN_CONFLICT"],
    ["provider_result_unknown_terminal_root_conflict", "ACK_PHASE_FAILURE_ROOT_CONFLICT"],
    ["provider_result_unknown_terminal_commit_rolled_back", "ACK_PHASE_FAILURE_COMMIT_ROLLED_BACK"],
    ["provider_result_unknown_terminal_commit_unconfirmed", "ACK_PHASE_FAILURE_COMMIT_UNCONFIRMED"],
    ["provider_result_unknown_recovery_commit_unconfirmed", "ACK_PHASE_FAILURE_COMMIT_UNCONFIRMED"],
    ["provider_result_unknown_recovery_rollback_unconfirmed", "ACK_PHASE_FAILURE_ROLLBACK_UNCONFIRMED"],
  ])
  const message = error && typeof error === "object" && typeof error.message === "string" ? error.message : ""
  const code = error && typeof error === "object" && typeof error.code === "string" ? error.code : ""
  if (/^[0-9A-Z]{5}$/.test(code)) return "ACK_PHASE_FAILURE_DATABASE"
  if (code === "persistence_conflict") return "ACK_PHASE_FAILURE_PERSISTENCE_CONFLICT"
  if (error && typeof error === "object" && error.name === "SessionPauseRequestedError") return "ACK_PHASE_FAILURE_SESSION_PAUSED"
  if (error && typeof error === "object" && error.name === "TurnEnginePersistenceConflict") return "ACK_PHASE_FAILURE_OWNER_CONFLICT"
  if (error && typeof error === "object" && error.name === "TurnEngineError") return "ACK_PHASE_FAILURE_ENGINE_CONFLICT"
  return known.get(code) ?? known.get(message) ?? "ACK_PHASE_FAILURE_OTHER"
}

function readContinueCommand() {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      process.stdin.off("data", onData); process.stdin.off("error", onError); process.stdin.off("end", onEnd); process.stdin.off("close", onClose)
      process.stdin.pause(); process.stdin.destroy()
    }
    const finish = (error, value) => { cleanup(); error ? reject(error) : resolve(value) }
    const onData = value => finish(null, value), onError = () => finish(new Error("fixture_stdin_read_failed"))
    const onEnd = () => finish(new Error("fixture_stdin_closed")), onClose = () => finish(new Error("fixture_stdin_closed"))
    process.stdin.once("data", onData); process.stdin.once("error", onError); process.stdin.once("end", onEnd); process.stdin.once("close", onClose)
    process.stdin.resume()
  }).then(command => {
    if (String(command).trim() !== "continue-unknown-recovery") throw new Error("fixture_claim_barrier_command_invalid")
  })
}

if (mode === "stdin-reader-probe") {
  try { await readContinueCommand(); process.stdout.write("STDIN_READER_ACCEPTED\n") }
  catch (error) { process.stdout.write(error instanceof Error && error.message === "fixture_claim_barrier_command_invalid" ? "STDIN_READER_REJECTED\n" : "STDIN_READER_FAILED\n"); process.exitCode = 1 }
} else {
const { Pool } = await import("pg")
const { createCanonicalTurnRuntime } = await import("../canonical-turn-runtime.ts")
const { closeSharedRedisConnections } = await import("../../redis.js")
const { runTurnJob } = await import("./turn-queue.ts")
const { createPgTurnEngineStore } = await import("./turn-engine-store.ts")
const { createCompletedToolRecoveryStateLoader, reportCompletedToolFailure, reportRestoredToolObservation } =
  await import("./turn-provider-result-unknown-process.fixture-support.mjs")
const pool = new Pool({ connectionString: process.env.AGENT_RUNTIME_PG_TEST_URL, max: 3 })
let recoveryClient = null
let runtime
if (input.loseTerminalCommitAck === true) {
  const connect = pool.connect.bind(pool)
  pool.connect = async () => {
    const client = await connect()
    const query = client.query.bind(client)
    let terminalWrite = false
    let recoveryCandidate = false
    const candidatePhases = new Set()
    client.query = async (sql, ...args) => {
      const phase = queryPhase(sql)
      const statement = typeof sql === "string" ? sql.trim() : ""
      if (statement === "BEGIN") {
        recoveryCandidate = ackPhases.has("ACK_PHASE_EXECUTE_ENTERED")
        candidatePhases.clear()
        if (recoveryCandidate) candidatePhases.add("begin")
      } else if (recoveryCandidate && phase !== "other") candidatePhases.add(phase)
      if (recoveryCandidate && recoveryClient === null && phase === "step_candidates") {
        recoveryClient = client
        ackPhase("ACK_PHASE_RECOVERY_TRANSACTION_BOUND")
        for (const candidatePhase of candidatePhases) ackPhase(`ACK_PHASE_RECOVERY_${candidatePhase.toUpperCase()}`)
        ackPhase("ACK_PHASE_RECOVERY_STEP_CANDIDATES_QUERY")
      }
      const inRecovery = client === recoveryClient
      let result
      try { result = await query(sql, ...args) } catch (error) {
        if (inRecovery) ackPhase(`ACK_PHASE_RECOVERY_QUERY_FAILED_${phase.toUpperCase()}`)
        throw error
      }
      if (inRecovery && phase !== "other" && phase !== "commit" && phase !== "rollback") {
        ackPhase(`ACK_PHASE_RECOVERY_${phase.toUpperCase()}`)
      }
      if (inRecovery && phase === "step_candidates") {
        ackPhase(`ACK_PHASE_RECOVERY_STEP_CANDIDATE_ROWS_${result.rows.length > 1 ? "MULTIPLE" : result.rows.length}`)
      }
      if (inRecovery && phase === "session_lock") ackPhase("ACK_PHASE_RECOVERY_SESSION_LOCK")
      if (inRecovery && phase === "turn_lock") ackPhase("ACK_PHASE_RECOVERY_TURN_LOCK")
      if (inRecovery && phase === "root_lock") ackPhase("ACK_PHASE_RECOVERY_ROOT_LOCK")
      if (inRecovery && phase === "step_read") ackPhase("ACK_PHASE_RECOVERY_STEP_READ")
      if (inRecovery && phase === "agenda_read") ackPhase("ACK_PHASE_RECOVERY_AGENDA_READ")
      if (inRecovery && phase === "model_evidence") {
        ackPhase("ACK_PHASE_RECOVERY_MODEL_EVIDENCE_READ")
        ackPhase(`ACK_PHASE_RECOVERY_MODEL_EVIDENCE_ROWS_${result.rows.length > 1 ? "MULTIPLE" : result.rows.length}`)
      }
      if (inRecovery && phase === "context_binding_read") {
        ackPhase("ACK_PHASE_RECOVERY_CONTEXT_BINDING_READ")
        ackPhase(`ACK_PHASE_RECOVERY_CONTEXT_BINDING_ROWS_${result.rows.length > 1 ? "MULTIPLE" : result.rows.length}`)
      }
      if (inRecovery && typeof sql === "string" && sql.startsWith('UPDATE "sub_agent_tasks" SET "status"=\'failed\',"result"=$6::jsonb')
        && Array.isArray(args[0]) && args[0][6] === "provider_result_unknown") {
        terminalWrite = true
        ackPhase("ACK_PHASE_RECOVERY_TERMINAL_ROOT_WRITTEN")
      }
      if (statement === "COMMIT" && inRecovery && terminalWrite) {
        ackPhase("ACK_PHASE_RECOVERY_COMMIT_ACK_DROPPED")
        recoveryClient = null
        const error = new Error("fixture_commit_ack_lost")
        error.code = "provider_result_unknown_recovery_commit_unconfirmed"
        throw error
      }
      if (statement === "COMMIT" && inRecovery) {
        ackPhase("ACK_PHASE_RECOVERY_COMMITTED_WITHOUT_TERMINAL")
        recoveryClient = null
      }
      if (statement === "ROLLBACK" && inRecovery) {
        ackPhase("ACK_PHASE_RECOVERY_ROLLBACK_RETURNED")
        recoveryClient = null
      }
      return result
    }
    return client
  }
}
const profile = { provider: "fixture", model: "fixture-model", nativeTools: true, structuredOutput: true, streaming: true,
  continuationCursor: false, supportsParallelTools: false, supportsStreamingToolArgs: false, supportsReasoningSummary: false,
  supportsResponseContinuation: false, supportsProviderConversation: false, supportsBackgroundResponse: false,
  maxContextTokens: null, maxOutputTokens: 128, costClass: "low" }
let modelFactoryCalls = 0

function modelRuntime() {
  return { adapter: { id: "provider-result-unknown-fixture", profile, async *stream() {
    process.stdout.write("PROVIDER_STREAM_ENTERED\n")
    await new Promise(() => undefined)
  } }, registry: {}, candidates: [] }
}
function completedToolBatchModelRuntime() {
  return { adapter: { id: "provider-result-unknown-fixture", profile, async *stream(request) {
    if (mode === "start-completed-tools") {
      yield { type: "text_delta", text: "Searching jobs." }
      yield { type: "tool_call_completed", callId: "completed-discovery-list", name: "agent.list", arguments: { includeTerminal: false } }
      yield { type: "usage", inputTokens: 17, outputTokens: 5, estimatedCostUsd: 0.003 }
      yield { type: "completed", finishReason: "tool_calls" }
      return
    }
    if (!reportRestoredToolObservation(mode, request.messages)) throw new Error("fixture_restored_tool_observation_missing")
    await new Promise(() => undefined)
  } }, registry: {}, candidates: [] }
}

try {
  if (!["start-unknown", "recover-unknown", "recover-unknown-ack-lost", "start-completed-tools", "recover-completed-tools"].includes(mode)) throw new Error("fixture_mode_invalid")
  const [{ createPgTaskGraphCommandPort }, { TASK_GRAPH_TEMPLATES }, { loadCanonicalTurnState }] = await Promise.all([
    import("../subagents/pg-task-graph-command-port.ts"), import("../subagents/task-graph-templates.ts"), import("../canonical-turn-state.ts"),
  ])
  const productionFlags = {
    taskGraphPlanningEnabled: true,
    childExecutionEnabled: true,
    coordinationEnabled: true,
    consumeWaitOutcomes: true,
    canonicalAutomationEnabled: false,
    turnBoundaryCompactionEnabled: false,
  }
  runtime = await createCanonicalTurnRuntime(pool, {
    workerId: input.payload.ownerId,
    productionFlags,
    taskGraphCommandPort: createPgTaskGraphCommandPort(pool),
    taskGraphTemplates: TASK_GRAPH_TEMPLATES,
    stateLoader: createCompletedToolRecoveryStateLoader(mode, loadCanonicalTurnState),
    authorizeUsage: async () => ({
      outputReservationRequired: false,
      maxOutputTokens: null,
      settle: async () => undefined,
      settleUnknown: async () => undefined,
    }),
    turnEngineStoreFactory: (currentPool, terminalGuard) => {
      const base = createPgTurnEngineStore(currentPool, terminalGuard)
      return { ...base, async updateStep(input) {
        if (mode === "start-completed-tools" && input.status === "completed" && input.finishReason === "tool_calls") {
          process.stdout.write("TOOL_BATCH_DURABLE_BEFORE_STEP_CLOSE\n")
          await new Promise(() => undefined)
        }
        return base.updateStep(input)
      } }
    },
    modelRuntimeFactory: () => {
      modelFactoryCalls += 1
      if (mode === "start-unknown") return modelRuntime()
      if (mode === "start-completed-tools" || mode === "recover-completed-tools") return completedToolBatchModelRuntime()
      throw new Error("fixture_recovery_must_not_call_model")
    },
  })
  ackPhase("ACK_PHASE_RUNTIME_READY")
  const result = await runTurnJob({ data: input.payload, attemptsMade: 0 }, {
    pool, leaseMs: input.leaseMs, heartbeatMs: input.heartbeatMs,
    execute: async ({ lease, signal }) => {
      ackPhase("ACK_PHASE_EXECUTE_ENTERED")
      if (input.pauseAfterClaim === true) {
        if (mode !== "recover-unknown-ack-lost") throw new Error("fixture_claim_barrier_mode_invalid")
        process.stdout.write("WORKER_B_CLAIMED\n")
        await readContinueCommand()
      }
      const execution = await runtime.execute({ lease, signal })
      ackPhase("ACK_PHASE_EXECUTE_RETURNED")
      return execution
    },
  })
  ackPhase("ACK_PHASE_JOB_RETURNED")
  process.stdout.write(`RECOVERY_RESULT ${JSON.stringify({ status: result.status, summary: result.summary ?? null, modelFactoryCalls })}\n`)
} catch (error) {
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "fixture_failed"
  ackPhase("ACK_PHASE_FIXTURE_CAUGHT")
  if ((mode === "recover-unknown" || mode === "recover-unknown-ack-lost")
    && code !== "provider_result_unknown_recovery_commit_unconfirmed") ackPhase(safeFailurePhase(error))
  if (mode === "recover-unknown-ack-lost" && code === "provider_result_unknown_recovery_commit_unconfirmed") {
    process.stdout.write(`ACK_LOST_RESULT ${JSON.stringify({ errorCode: code, modelFactoryCalls })}\n`)
  } else if (reportCompletedToolFailure(mode, error, modelFactoryCalls)) {
    process.exitCode = 1
  } else {
    process.stdout.write(`FIXTURE_ERROR ${code}\n`)
    process.exitCode = 1
  }
} finally {
  try {
    await runtime?.close()
  } finally {
    ackPhase("ACK_PHASE_REDIS_CLOSE")
    try {
      await closeSharedRedisConnections()
      ackPhase("ACK_PHASE_REDIS_CLOSED")
    } finally {
      ackPhase("ACK_PHASE_POOL_END")
      await pool.end()
      ackPhase("ACK_PHASE_POOL_ENDED")
    }
  }
}
}
