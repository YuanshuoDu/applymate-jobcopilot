import { Pool } from "pg"
import { createCanonicalTurnRuntime } from "../canonical-turn-runtime.ts"
import { runTurnJob } from "./turn-queue.ts"

const [, , mode, raw] = process.argv
const input = JSON.parse(raw)
const pool = new Pool({ connectionString: process.env.AGENT_RUNTIME_PG_TEST_URL, max: 3 })
const ackPhases = new Set()
function ackPhase(name) {
  if (mode === "recover-unknown-ack-lost" && !ackPhases.has(name)) {
    ackPhases.add(name)
    process.stdout.write(`${name}\n`)
  }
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
  return known.get(code) ?? known.get(message) ?? "ACK_PHASE_FAILURE_OTHER"
}
if (input.loseTerminalCommitAck === true) {
  const connect = pool.connect.bind(pool)
  pool.connect = async () => {
    const client = await connect()
    const query = client.query.bind(client)
    let terminalWrite = false
    client.query = async (sql, ...args) => {
      const result = await query(sql, ...args)
      const statement = typeof sql === "string" ? sql.trim() : ""
      if (statement === "BEGIN") ackPhase("ACK_PHASE_BEGIN")
      if (statement.startsWith("SELECT pg_advisory_xact_lock")) ackPhase("ACK_PHASE_CHRONOLOGY_LOCK")
      if (statement.includes('FROM "agent_sessions"') && statement.includes("FOR UPDATE")) ackPhase("ACK_PHASE_SESSION_LOCK")
      if (statement.includes('FROM "agent_turns"') && statement.includes("FOR UPDATE")) ackPhase("ACK_PHASE_TURN_LOCK")
      if (statement.includes('FROM "agent_steps"')) ackPhase("ACK_PHASE_STEP_READ")
      if (statement.includes("cognitive.agenda")) ackPhase("ACK_PHASE_AGENDA_READ")
      if (statement.includes("model.started")) ackPhase("ACK_PHASE_MODEL_START_READ")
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
