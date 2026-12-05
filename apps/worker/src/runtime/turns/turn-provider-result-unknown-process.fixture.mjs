import { Pool } from "pg"
import { createCanonicalTurnRuntime } from "../canonical-turn-runtime.ts"
import { runTurnJob } from "./turn-queue.ts"

const [, , mode, raw] = process.argv
const input = JSON.parse(raw)
const pool = new Pool({ connectionString: process.env.AGENT_RUNTIME_PG_TEST_URL, max: 3 })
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
  if (mode !== "start-unknown" && mode !== "recover-unknown") throw new Error("fixture_mode_invalid")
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
      if (mode === "recover-unknown") throw new Error("fixture_recovery_must_not_call_model")
      return modelRuntime()
    },
  })
  const result = await runTurnJob({ data: input.payload, attemptsMade: 0 }, {
    pool, leaseMs: input.leaseMs, heartbeatMs: input.heartbeatMs,
    execute: ({ lease, signal }) => runtime.execute({ lease, signal }),
  })
  process.stdout.write(`RECOVERY_RESULT ${JSON.stringify({ status: result.status, summary: result.summary ?? null, modelFactoryCalls })}\n`)
  await runtime.close()
} catch (error) {
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "fixture_failed"
  process.stdout.write(`FIXTURE_ERROR ${code}\n`)
  process.exitCode = 1
} finally {
  await pool.end()
}
