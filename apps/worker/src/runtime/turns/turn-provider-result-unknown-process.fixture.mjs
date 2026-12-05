import { Pool } from "pg"
import { createCanonicalTurnRuntime } from "../canonical-turn-runtime.ts"
import { runTurnJob } from "./turn-queue.ts"

const [, , mode, raw] = process.argv
const input = JSON.parse(raw)
const pool = new Pool({ connectionString: process.env.AGENT_RUNTIME_PG_TEST_URL, max: 3 })
const ackPhases = new Set()
let lastQueryPhase = "none"
function ackPhase(name) {
  if (mode === "recover-unknown-ack-lost" && !ackPhases.has(name)) {
    ackPhases.add(name)
    process.stdout.write(`${name}\n`)
  }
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
  if (statement.includes('FROM "agent_steps"')) return "step_read"
  if (statement.includes("cognitive.agenda")) return "agenda_read"
  if (statement.includes("model.started")) return "model_evidence"
  if (statement.includes('FROM "agent_outbox" AS binding') && statement.includes('JOIN "agent_events" AS agenda')) return "context_binding_read"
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
  if (error && typeof error === "object" && error.name === "TurnEnginePersistenceConflict") {
    return `ACK_PHASE_FAILURE_OWNER_CONFLICT_AFTER_${lastQueryPhase.toUpperCase()}`
  }
  if (error && typeof error === "object" && error.name === "TurnEngineError") return "ACK_PHASE_FAILURE_ENGINE_CONFLICT"
  return known.get(code) ?? known.get(message) ?? `ACK_PHASE_FAILURE_AFTER_${lastQueryPhase.toUpperCase()}`
}
if (input.loseTerminalCommitAck === true) {
  const connect = pool.connect.bind(pool)
  pool.connect = async () => {
    const client = await connect()
    const query = client.query.bind(client)
    let terminalWrite = false
    client.query = async (sql, ...args) => {
      const phase = queryPhase(sql)
      let result
      try { result = await query(sql, ...args) } catch (error) { lastQueryPhase = phase; throw error }
      lastQueryPhase = phase
      const statement = typeof sql === "string" ? sql.trim() : ""
      if (statement === "BEGIN") ackPhase("ACK_PHASE_BEGIN")
      if (statement.startsWith("SELECT pg_advisory_xact_lock")) ackPhase("ACK_PHASE_CHRONOLOGY_LOCK")
      if (statement.includes('FROM "agent_sessions"') && statement.includes("FOR UPDATE")) ackPhase("ACK_PHASE_SESSION_LOCK")
      if (statement.includes('FROM "agent_turns"') && statement.includes("FOR UPDATE")) ackPhase("ACK_PHASE_TURN_LOCK")
      if (statement.includes('FROM "agent_steps"')) ackPhase("ACK_PHASE_STEP_READ")
      if (statement.includes("cognitive.agenda")) ackPhase("ACK_PHASE_AGENDA_READ")
      if (statement.includes("model.started")) ackPhase("ACK_PHASE_MODEL_START_READ")
      if (phase === "model_evidence") ackPhase(`ACK_PHASE_MODEL_EVIDENCE_ROWS_${result.rows.length > 1 ? "MULTIPLE" : result.rows.length}`)
      if (phase === "context_binding_read") ackPhase(`ACK_PHASE_CONTEXT_BINDING_ROWS_${result.rows.length > 1 ? "MULTIPLE" : result.rows.length}`)
      if (typeof sql === "string" && sql.startsWith('UPDATE "sub_agent_tasks" SET "status"=\'failed\',"result"=$6::jsonb')
        && Array.isArray(args[0]) && args[0][6] === "provider_result_unknown") {
        terminalWrite = true
        ackPhase("ACK_PHASE_TERMINAL_ROOT_WRITTEN")
      }
      if (sql === "COMMIT" && terminalWrite) {
        ackPhase("ACK_PHASE_COMMIT_ACK_DROPPED")
        const error = new Error("fixture_commit_ack_lost")
        error.code = "provider_result_unknown_recovery_commit_unconfirmed"
        throw error
      }
      if (sql === "COMMIT" && ackPhases.has("ACK_PHASE_MODEL_START_READ") && !terminalWrite) {
        ackPhase("ACK_PHASE_RECOVERY_COMMIT_WITHOUT_TERMINAL")
      }
      if (sql === "ROLLBACK" && terminalWrite) ackPhase("ACK_PHASE_ROLLBACK_RETURNED")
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

try {
  if (mode !== "start-unknown" && mode !== "recover-unknown" && mode !== "recover-unknown-ack-lost") throw new Error("fixture_mode_invalid")
  const [{ createPgTaskGraphCommandPort }, { TASK_GRAPH_TEMPLATES }] = await Promise.all([
    import("../subagents/pg-task-graph-command-port.ts"),
    import("../subagents/task-graph-templates.ts"),
  ])
  const productionFlags = {
    taskGraphPlanningEnabled: true,
    childExecutionEnabled: true,
    coordinationEnabled: true,
    consumeWaitOutcomes: true,
    canonicalAutomationEnabled: false,
    turnBoundaryCompactionEnabled: false,
  }
  const runtime = await createCanonicalTurnRuntime(pool, {
    workerId: input.payload.ownerId,
    productionFlags,
    taskGraphCommandPort: createPgTaskGraphCommandPort(pool),
    taskGraphTemplates: TASK_GRAPH_TEMPLATES,
    authorizeUsage: async () => ({
      outputReservationRequired: false,
      maxOutputTokens: null,
      settle: async () => undefined,
      settleUnknown: async () => undefined,
    }),
    modelRuntimeFactory: () => {
      modelFactoryCalls += 1
      if (mode !== "start-unknown") throw new Error("fixture_recovery_must_not_call_model")
      return modelRuntime()
    },
  })
  ackPhase("ACK_PHASE_RUNTIME_READY")
  const result = await runTurnJob({ data: input.payload, attemptsMade: 0 }, {
    pool, leaseMs: input.leaseMs, heartbeatMs: input.heartbeatMs,
    execute: async ({ lease, signal }) => {
      ackPhase("ACK_PHASE_EXECUTE_ENTERED")
      const execution = await runtime.execute({ lease, signal })
      ackPhase("ACK_PHASE_EXECUTE_RETURNED")
      return execution
    },
  })
  ackPhase("ACK_PHASE_JOB_RETURNED")
  process.stdout.write(`RECOVERY_RESULT ${JSON.stringify({ status: result.status, summary: result.summary ?? null, modelFactoryCalls })}\n`)
  await runtime.close()
} catch (error) {
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "fixture_failed"
  ackPhase("ACK_PHASE_FIXTURE_CAUGHT")
  if (mode === "recover-unknown-ack-lost" && code !== "provider_result_unknown_recovery_commit_unconfirmed") ackPhase(safeFailurePhase(error))
  if (mode === "recover-unknown-ack-lost" && code === "provider_result_unknown_recovery_commit_unconfirmed") {
    process.stdout.write(`ACK_LOST_RESULT ${JSON.stringify({ errorCode: code, modelFactoryCalls })}\n`)
  } else {
    process.stdout.write(`FIXTURE_ERROR ${code}\n`)
    process.exitCode = 1
  }
} finally {
  ackPhase("ACK_PHASE_POOL_END")
  await pool.end()
  ackPhase("ACK_PHASE_POOL_ENDED")
}
