import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Pool, type PoolClient } from "pg"
import type { HarnessModelRequest, ModelAdapter, ModelCapabilityProfile } from "@jobcopilot/agent-model"
import { ROLE_RESULT_SCHEMA } from "../subagents/role-results.js"
import { taskGraphItemId } from "../subagents/task-graph-snapshot.js"
import type { TaskGraphExecutionScope } from "../subagents/task-graph-command-port.js"
import { createPgNativeVerificationPort } from "../subagents/pg-native-verification-port.js"
import { NATIVE_VERIFICATION_MODEL_REPORT_SCHEMA, parseNativeVerificationControl } from "../subagents/native-verification-contract.js"
import { parseNativeVerificationPacket } from "../subagents/native-verification-packet.js"
import { readRootAllTerminalResultProjection } from "./turn-engine-root-terminal-result-projection.js"
import type { PgSubagentPool } from "../subagents/types.js"

const DATABASE_NAME = "applymate_agent_brain_ci"
function disposableUrl(): string | null {
  const required = process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true", value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (process.env.CI !== "true" && !required) return null
  if (!value || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true") {
    if (required) throw new Error("Root terminal native verification acceptance needs the dedicated disposable CI URL")
    return null
  }
  const url = new URL(value)
  if (url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== "5432" || url.username !== "postgres"
    || url.password !== "postgres" || url.pathname !== `/${DATABASE_NAME}` || url.search || url.hash) {
    throw new Error("Root terminal native verification accepts only the named loopback disposable database")
  }
  return value
}
const databaseUrl = disposableUrl(), describePg = databaseUrl ? describe : describe.skip
const suffix = randomUUID(), ids = {
  user: `root-terminal-native-user-${suffix}`, session: `root-terminal-native-session-${suffix}`,
  job: randomUUID(),
  turn: `root-terminal-native-turn-${suffix}`, root: `root-terminal-native-root-${suffix}`,
  rootStep: `root-terminal-native-step-${suffix}`, turnOwner: `root-terminal-native-turn-owner-${suffix}`,
  taskOwner: `root-terminal-native-task-owner-${suffix}`,
}
const goal = "Verify the current persisted source facts"
const criteria = ["Use only the exact owned source result"]
const scope: TaskGraphExecutionScope = { userId: ids.user, sessionId: ids.session, turnId: ids.turn, rootTaskId: ids.root,
  parentTaskId: ids.root, stepId: ids.rootStep, turnLeaseOwner: ids.turnOwner, turnLeaseVersion: 1,
  parentLeaseOwner: ids.taskOwner, parentAttemptCount: 1 }
let pool: Pool | undefined

async function seed(): Promise<void> {
  await pool!.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`,
    [ids.user, `${ids.user}@example.invalid`])
  await pool!.query(`INSERT INTO "Job" ("id", "userId", "company", "role", "location", "status", "source", "description", "updatedAt")
    VALUES ($1, $2, 'Synthetic Employer', 'Research Engineer', 'Dublin', 'saved', 'agent', 'Synthetic source for evidence binding', CURRENT_TIMESTAMP)`,
  [ids.job, ids.user])
  await pool!.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
    VALUES ($1, $2, 'Root terminal native receipt', 'running', 'test', CURRENT_TIMESTAMP)`, [ids.session, ids.user])
  await pool!.query(`INSERT INTO "agent_turns"
    ("id", "sessionId", "userId", "rootTaskId", "status", "source", "input", "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot",
     "leaseOwnerId", "leaseExpiresAt", "leaseStartedAt", "leaseVersion", "updatedAt")
    VALUES ($1, $2, $3, NULL, 'in_progress', 'user', $4::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
      $5, CURRENT_TIMESTAMP + INTERVAL '5 minutes', CURRENT_TIMESTAMP, 1, CURRENT_TIMESTAMP)`,
  [ids.turn, ids.session, ids.user, JSON.stringify({ goal, successCriteria: criteria }), ids.turnOwner])
  await pool!.query(`INSERT INTO "sub_agent_tasks"
    ("id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth", "role", "taskType", "status", "goal",
     "constraints", "successCriteria", "allowedActions", "context", "expectedOutputSchema", "modelProfileSnapshot", "toolPolicySnapshot",
     "budgetSnapshot", "attemptCount", "maxAttempts", "leaseOwner", "leaseExpiresAt", "updatedAt")
    VALUES ($1, $2, $3, NULL, NULL, '/root', 0, 'orchestrator', 'root', 'running', $5,
      '[]'::jsonb, $6::jsonb, '["agent.spawn", "agent.followup", "jobs.search"]'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
      '{"subagentPolicy":{"maxConcurrency":8,"maxDepth":8,"maxFanOut":8,"maxAttempts":2}}'::jsonb,
      1, 2, $4, CURRENT_TIMESTAMP + INTERVAL '5 minutes', CURRENT_TIMESTAMP)` ,
  [ids.root, ids.session, ids.turn, ids.taskOwner, goal, JSON.stringify(criteria)])
  await pool!.query(`UPDATE "sub_agent_tasks" SET "rootTaskId" = $1 WHERE "id" = $1`, [ids.root])
  await pool!.query(`UPDATE "agent_turns" SET "rootTaskId" = $1 WHERE "id" = $2`, [ids.root, ids.turn])
  await pool!.query(`INSERT INTO "agent_steps" ("id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "status",
      "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot")
    VALUES ($1, $2, $3, $4, 0, 1, 'streaming', 0, '[]'::jsonb, '{}'::jsonb)`, [ids.rootStep, ids.session, ids.turn, ids.root])
}

type ProductionWorkerPhase = "analyst_source" | "native_auditor"
const NON_COMPLETED_WORKER_OUTCOMES = new Set(["retrying", "failed", "waiting", "waiting_for_user", "interrupted", "skipped", "lease_lost"])
const SOURCE_SEARCH_CALL_ID = "root-terminal-native-source-search"
type SourceModelTrace = { searchCalls: number; successfulReceiptReads: number }

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function sourceEvidenceFromSearchReceipt(request: HarnessModelRequest): { id: string; kind: "job"; ref: string; source: string } {
  const receipts = request.messages.flatMap(message => message.role === "tool"
    ? message.content.flatMap(part => part.type === "tool_result" && part.toolUseId === SOURCE_SEARCH_CALL_ID ? [part] : [])
    : [])
  const receipt = receipts[0]
  if (receipts.length !== 1 || !receipt || receipt.isError === true) throw new Error("root_terminal_native_source_search_receipt_unavailable")
  let output: unknown
  try { output = JSON.parse(receipt.content) as unknown } catch { throw new Error("root_terminal_native_source_search_receipt_unavailable") }
  const rows = record(output)?.jobs
  const job = Array.isArray(rows) && rows.length === 1 ? record(rows[0]) : null
  if (!job || job.id !== ids.job || typeof job.source !== "string" || !job.source.trim()) {
    throw new Error("root_terminal_native_source_search_receipt_unavailable")
  }
  return { id: `read:job:${job.id}`, kind: "job", ref: job.id, source: job.source }
}

async function completeWithProductionWorker(taskId: string, phase: ProductionWorkerPhase, sourceTrace?: SourceModelTrace): Promise<string> {
  const [{ AgentTreeManager }, { createProductionChildExecutor }, { PgSubagentTaskStore }, { runSubagentQueueJob }] = await Promise.all([
    import("../subagents/manager.js"), import("../subagents/production-child-runtime.js"),
    import("../subagents/pg-store.js"), import("../../queue/subagent-pause-dispatch.js"),
  ])
  const profile: ModelCapabilityProfile = { provider: "fixture", model: "root-terminal-native-verifier", nativeTools: true,
    structuredOutput: true, streaming: true, continuationCursor: false, supportsParallelTools: false,
    supportsStreamingToolArgs: false, supportsReasoningSummary: false, supportsResponseContinuation: false,
    supportsProviderConversation: false, supportsBackgroundResponse: false, maxContextTokens: null, maxOutputTokens: 128, costClass: "low" }
  const executor = createProductionChildExecutor({ pool: pool!, authorizeUsage: async () => ({ outputReservationRequired: false,
    maxOutputTokens: null, settle: async () => undefined, settleUnknown: async () => undefined }),
    modelRuntimeFactory: ({ task }) => {
      if (task.id !== taskId) throw new Error("root_terminal_native_model_task_unavailable")
      let output: string
      if (task.role === "auditor" && task.taskType === "native_verification") {
        const control = parseNativeVerificationControl(task.expectedOutputSchema)
        const packet = control ? parseNativeVerificationPacket(task.context, control) : null
        if (!packet) throw new Error("root_terminal_native_model_packet_unavailable")
        output = JSON.stringify({ schemaVersion: NATIVE_VERIFICATION_MODEL_REPORT_SCHEMA,
          criteria: packet.criteria.map(item => ({ criterionId: item.criterionId, disposition: "passed", reasonCode: "meets_criterion",
            evidenceReferenceIds: [packet.target.referenceId, ...packet.evidence.filter(entry => entry.kind === "tool_result").map(entry => entry.referenceId)] })) })
      } else if (task.role === "analyst" && task.taskType === "research") {
        if (phase !== "analyst_source") throw new Error("root_terminal_native_model_role_unavailable")
        let calls = 0
        return { id: "root-terminal-native-verifier", profile, async *stream(request: HarnessModelRequest) {
          calls += 1
          if (calls === 1) {
            if (sourceTrace) sourceTrace.searchCalls += 1
            yield { type: "tool_call_completed", callId: SOURCE_SEARCH_CALL_ID, name: "jobs.search",
              arguments: { target: "Research Engineer", location: "Dublin", source: "agent", limit: 5 } }
            yield { type: "completed", finishReason: "tool_calls" }
            return
          }
          const evidence = sourceEvidenceFromSearchReceipt(request)
          if (sourceTrace) sourceTrace.successfulReceiptReads += 1
          output = JSON.stringify({ schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst", status: "completed",
            findings: [{ jobId: evidence.ref, score: 8, evidenceIds: [evidence.id] }], evidence: [evidence],
            summary: "One synthetic source fact." })
          yield { type: "text_delta", text: output }
          yield { type: "usage", inputTokens: 23, outputTokens: 7, estimatedCostUsd: 0.001 }
          yield { type: "completed", finishReason: "stop" }
        } } satisfies ModelAdapter
      } else throw new Error("root_terminal_native_model_role_unavailable")
      return { id: "root-terminal-native-verifier", profile, async *stream(_request: HarnessModelRequest) {
        yield { type: "text_delta", text: output }
        yield { type: "usage", inputTokens: 23, outputTokens: 7, estimatedCostUsd: 0.001 }
        yield { type: "completed", finishReason: "stop" }
      } } satisfies ModelAdapter
    } })
  const manager = new AgentTreeManager(new PgSubagentTaskStore(pool!))
  try {
    const outcome = await runSubagentQueueJob(pool as unknown as PgSubagentPool, manager, executor,
      { taskId, sessionId: ids.session, rootTaskId: ids.root, ownerId: `root-terminal-native-${randomUUID()}` })
    if (outcome.status !== "completed") {
      const status = NON_COMPLETED_WORKER_OUTCOMES.has(outcome.status) ? outcome.status : "unknown"
      throw new Error(`root_terminal_native_${phase}_${status}`)
    }
    return taskId
  } finally { await manager.shutdown() }
}

async function readProjection(client: PoolClient, expectedDescendantCount = 2) {
  return readRootAllTerminalResultProjection(client, { scope, expectedDescendantCount })
}
async function rejectedProjection(client: PoolClient, expectedDescendantCount = 2): Promise<void> {
  await expect(readProjection(client, expectedDescendantCount)).rejects.toThrow("root_budget_terminal_result_unavailable")
}

describePg("Root terminal native verification receipts on disposable PostgreSQL", () => {
  beforeAll(async () => { pool = new Pool({ connectionString: databaseUrl!, max: 6 }); await seed() })
  afterAll(async () => {
    if (!pool) return
    await pool.query(`DELETE FROM "agent_outbox" WHERE "aggregateId" = $1`, [ids.session])
    await pool.query(`DELETE FROM "User" WHERE "id" = $1`, [ids.user])
    await pool.end()
  })

  it("replays one real issuance, completes via the production worker, and projects only its bounded proof", async () => {
    const { createPgTaskGraphCommandPort } = await import("../subagents/pg-task-graph-command-port.js")
    const graphWriter = createPgTaskGraphCommandPort(pool as unknown as PgSubagentPool)
    const source = await graphWriter.appendNativeCoordination!({ scope,
      request: { kind: "spawn", idempotencyKey: `root-terminal-source:${suffix}`, role: "analyst", taskType: "research",
        goal, successCriteria: criteria, allowedActions: ["jobs.search"], context: { fixture: "root-terminal-native-projection" } },
      outputSchemaMarker: { schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst" } })
    const sourceTaskId = source.child.taskId
    const sourceTrace: SourceModelTrace = { searchCalls: 0, successfulReceiptReads: 0 }
    await completeWithProductionWorker(sourceTaskId, "analyst_source", sourceTrace)
    expect(sourceTrace).toEqual({ searchCalls: 1, successfulReceiptReads: 1 })
    const searchItems = await pool!.query<{ calls: number; results: number; jobId: string | null; jobSource: string | null }>(`SELECT
      (SELECT COUNT(*)::int FROM "agent_items" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3
        AND "type" = 'tool_call' AND "status" = 'completed' AND "content"->>'toolCallId' = $4
        AND "content"->>'toolName' = 'jobs.search') AS "calls",
      (SELECT COUNT(*)::int FROM "agent_items" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3
        AND "type" = 'tool_result' AND "status" = 'completed' AND "content"->>'toolCallId' = $4
        AND "content"->>'errorCode' IS NULL) AS "results",
      (SELECT "content"->'output'->'jobs'->0->>'id' FROM "agent_items" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3
        AND "type" = 'tool_result' AND "content"->>'toolCallId' = $4 LIMIT 1) AS "jobId",
      (SELECT "content"->'output'->'jobs'->0->>'source' FROM "agent_items" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3
        AND "type" = 'tool_result' AND "content"->>'toolCallId' = $4 LIMIT 1) AS "jobSource"`,
    [ids.session, ids.turn, sourceTaskId, SOURCE_SEARCH_CALL_ID])
    expect(searchItems.rows[0]).toEqual({ calls: 1, results: 1, jobId: ids.job, jobSource: "agent" })
    const graph = await pool!.query<{ count: number }>(`SELECT COUNT(*)::int AS "count" FROM "agent_items"
      WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "taskId" = $4 AND "type" = 'task_graph'` ,
    [taskGraphItemId(ids.root), ids.session, ids.turn, ids.root])
    expect(graph.rows[0]?.count).toBe(1)

    const port = createPgNativeVerificationPort(pool as unknown as PgSubagentPool)
    const first = await port.ensureChildren(scope), replay = await port.ensureChildren(scope)
    expect(first.status).toBe("pending")
    expect(replay.status).toBe("pending")
    expect(first.controlTaskIds).toHaveLength(1)
    expect(replay.controlTaskIds).toEqual(first.controlTaskIds)
    const controlTaskId = first.controlTaskIds[0]!
    const durable = await pool!.query(`SELECT
      (SELECT COUNT(*)::int FROM "agent_events" WHERE "sessionId" = $1 AND "type" = 'native_verification.requested'
        AND "taskId" = $2 AND "idempotencyKey" = $3) AS "requests",
      (SELECT COUNT(*)::int FROM "agent_outbox" WHERE "aggregateId" = $1 AND "idempotencyKey" = $4) AS "dispatches",
      (SELECT COUNT(*)::int FROM "agent_outbox" WHERE "aggregateId" = $1 AND "topic" = 'agent.session.event'
        AND "idempotencyKey" IN (SELECT 'agent-event:' || "id" FROM "agent_events" WHERE "sessionId" = $1
          AND "type" = 'native_verification.requested' AND "taskId" = $2)) AS "eventOutboxes"`,
    [ids.session, controlTaskId, `native-verification-request:${(await readControlOperation(controlTaskId))}`, `subagent-dispatch:${controlTaskId}`])
    expect(durable.rows[0]).toEqual({ requests: 1, dispatches: 1, eventOutboxes: 1 })
    await completeWithProductionWorker(controlTaskId, "native_auditor")

    const client = await pool!.connect()
    try {
      await client.query("BEGIN")
      await client.query(`SELECT set_config('app.user_id', $1, true)`, [ids.user])
      const projection = await readProjection(client)
      expect(projection.nodes).toHaveLength(1)
      expect(projection.nativeControls).toHaveLength(1)
      expect(projection.nativeControls?.[0]).toMatchObject({ taskId: controlTaskId, status: "completed", disposition: "passed" })
      expect(projection.nativeControls?.[0]?.requestReceiptDigest).toMatch(/^[a-f0-9]{64}$/)
      expect(projection.nativeControls?.[0]?.evidencePacketDigest).toMatch(/^[a-f0-9]{64}$/)
      expect(projection.nativeControls?.[0]?.reportDigest).toMatch(/^[a-f0-9]{64}$/)
      expect(JSON.stringify(projection)).not.toContain(goal)
      expect(JSON.stringify(projection)).not.toContain("Use only the exact owned source result")

      await client.query("SAVEPOINT native_receipt_duplicate")
      const seq = await client.query<{ eventSequence: string | number }>(`UPDATE "agent_sessions" SET "eventSequence" = "eventSequence" + 1
        WHERE "id" = $1 RETURNING "eventSequence"`, [ids.session])
      const eventSequence = String(seq.rows[0]?.eventSequence)
      const requestEvent = await client.query<{ payload: unknown; causationId: string }>(`SELECT "payload", "causationId" FROM "agent_events"
        WHERE "sessionId" = $1 AND "taskId" = $2 AND "type" = 'native_verification.requested'`, [ids.session, controlTaskId])
      await client.query(`INSERT INTO "agent_events" ("id", "sessionId", "turnId", "itemId", "taskId", "sequence", "type", "actor",
          "correlationId", "causationId", "idempotencyKey", "payload")
        VALUES ($1, $2, $3, NULL, $4, $5, 'native_verification.requested', 'orchestrator', $3, $6, $7, $8::jsonb)`,
      [randomUUID(), ids.session, ids.turn, controlTaskId, eventSequence, requestEvent.rows[0]?.causationId,
        `native-verification-duplicate:${controlTaskId}`, JSON.stringify(requestEvent.rows[0]?.payload)])
      await rejectedProjection(client)
      await client.query("ROLLBACK TO SAVEPOINT native_receipt_duplicate")

      await client.query("SAVEPOINT native_receipt_missing")
      await client.query(`DELETE FROM "agent_events" WHERE "sessionId" = $1 AND "taskId" = $2
        AND "type" = 'native_verification.requested'`, [ids.session, controlTaskId])
      await rejectedProjection(client)
      await client.query("ROLLBACK TO SAVEPOINT native_receipt_missing")

      await client.query("SAVEPOINT native_receipt_payload")
      await client.query(`UPDATE "agent_events" SET "payload" = jsonb_set("payload", '{goalDigest}', to_jsonb($2::text))
        WHERE "sessionId" = $1 AND "taskId" = $3 AND "type" = 'native_verification.requested'`, [ids.session, "f".repeat(64), controlTaskId])
      await rejectedProjection(client)
      await client.query("ROLLBACK TO SAVEPOINT native_receipt_payload")

      await client.query("SAVEPOINT native_receipt_attempt")
      await client.query(`UPDATE "sub_agent_tasks" SET "attemptCount" = 2 WHERE "id" = $1`, [controlTaskId])
      await rejectedProjection(client)
      await client.query("ROLLBACK TO SAVEPOINT native_receipt_attempt")

      await client.query("SAVEPOINT native_receipt_marker")
      await client.query(`UPDATE "sub_agent_tasks" SET "expectedOutputSchema" = '{}'::jsonb WHERE "id" = $1`, [controlTaskId])
      await rejectedProjection(client)
      await client.query("ROLLBACK TO SAVEPOINT native_receipt_marker")

      await client.query("SAVEPOINT native_receipt_forged_marker_identity")
      await client.query(`UPDATE "sub_agent_tasks" SET "role" = 'scout', "taskType" = 'job_discovery' WHERE "id" = $1`, [controlTaskId])
      await rejectedProjection(client)
      await client.query("ROLLBACK TO SAVEPOINT native_receipt_forged_marker_identity")

      await client.query("SAVEPOINT native_receipt_wrong_owner")
      await client.query(`UPDATE "sub_agent_tasks" SET "expectedOutputSchema" = jsonb_set("expectedOutputSchema",
        '{owner,userId}', to_jsonb($2::text), true) WHERE "id" = $1`, [controlTaskId, `foreign-${ids.user}`])
      await rejectedProjection(client)
      await client.query("ROLLBACK TO SAVEPOINT native_receipt_wrong_owner")

      await client.query("SAVEPOINT native_receipt_wrong_root")
      await client.query(`UPDATE "sub_agent_tasks" SET "expectedOutputSchema" = jsonb_set("expectedOutputSchema",
        '{owner,rootTaskId}', to_jsonb($2::text), true) WHERE "id" = $1`, [controlTaskId, `foreign-${ids.root}`])
      await rejectedProjection(client)
      await client.query("ROLLBACK TO SAVEPOINT native_receipt_wrong_root")

      await client.query("SAVEPOINT native_receipt_wrong_marker_task")
      await client.query(`UPDATE "sub_agent_tasks" SET "expectedOutputSchema" = jsonb_set("expectedOutputSchema",
        '{controlTaskId}', to_jsonb($2::text), true) WHERE "id" = $1`, [controlTaskId, `foreign-${controlTaskId}`])
      await rejectedProjection(client)
      await client.query("ROLLBACK TO SAVEPOINT native_receipt_wrong_marker_task")

      await client.query("SAVEPOINT native_receipt_wrong_parent")
      const wrongParent = await client.query(`UPDATE "sub_agent_tasks" SET "parentTaskId" = $2 WHERE "id" = $1 RETURNING "id"`,
        [controlTaskId, sourceTaskId])
      expect(wrongParent.rowCount).toBe(1)
      await rejectedProjection(client)
      await client.query("ROLLBACK TO SAVEPOINT native_receipt_wrong_parent")

      await client.query("SAVEPOINT native_receipt_cross_root")
      const foreignRootId = `root-terminal-foreign-root-${suffix}`
      const foreignRoot = await client.query(`INSERT INTO "sub_agent_tasks"
        ("id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth", "role", "taskType", "status", "goal",
         "constraints", "successCriteria", "allowedActions", "context", "expectedOutputSchema", "modelProfileSnapshot", "toolPolicySnapshot",
         "budgetSnapshot", "attemptCount", "maxAttempts", "updatedAt")
        VALUES ($1, $2, $3, NULL, NULL, '/foreign-root', 0, 'orchestrator', 'root', 'running', 'foreign root',
          '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, 2,
          CURRENT_TIMESTAMP) RETURNING "id"`, [foreignRootId, ids.session, ids.turn])
      expect(foreignRoot.rowCount).toBe(1)
      await client.query(`UPDATE "sub_agent_tasks" SET "rootTaskId" = "id" WHERE "id" = $1`, [foreignRootId])
      const movedControl = await client.query(`UPDATE "sub_agent_tasks" SET "rootTaskId" = $2, "parentTaskId" = $2
        WHERE "id" = $1 RETURNING "id"`, [controlTaskId, foreignRootId])
      expect(movedControl.rowCount).toBe(1)
      await rejectedProjection(client, 1)
      await client.query("ROLLBACK TO SAVEPOINT native_receipt_cross_root")

      await client.query("SAVEPOINT native_receipt_packet_drift")
      await client.query(`UPDATE "sub_agent_tasks" SET "context" = '{}'::jsonb WHERE "id" = $1`, [controlTaskId])
      await rejectedProjection(client)
      await client.query("ROLLBACK TO SAVEPOINT native_receipt_packet_drift")

      await client.query("SAVEPOINT native_receipt_malformed_report")
      await client.query(`UPDATE "sub_agent_tasks" SET "result" = jsonb_set("result", '{nativeVerificationReport}',
        '{"malformed":true}'::jsonb, true) WHERE "id" = $1`, [controlTaskId])
      await rejectedProjection(client)
      await client.query("ROLLBACK TO SAVEPOINT native_receipt_malformed_report")

      await client.query("SAVEPOINT native_receipt_unrelated_child")
      const unrelatedId = `root-terminal-unrelated-${suffix}`
      await client.query(`INSERT INTO "sub_agent_tasks"
        ("id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth", "role", "taskType", "status", "goal",
         "constraints", "successCriteria", "allowedActions", "context", "expectedOutputSchema", "modelProfileSnapshot", "toolPolicySnapshot",
         "budgetSnapshot", "attemptCount", "maxAttempts", "completedAt", "updatedAt")
        VALUES ($1, $2, $3, $4, $4, '/root/unrelated', 1, 'analyst', 'research', 'completed', 'unrelated',
          '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, 2,
          CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`, [unrelatedId, ids.session, ids.turn, ids.root])
      await rejectedProjection(client, 3)
      await client.query("ROLLBACK TO SAVEPOINT native_receipt_unrelated_child")

      await client.query("SAVEPOINT native_receipt_failed_terminal")
      await client.query(`UPDATE "sub_agent_tasks" SET "status" = 'failed', "result" = NULL,
        "failureReason" = 'synthetic safe fixture failure' WHERE "id" = $1`, [controlTaskId])
      const failedProjection = await readProjection(client)
      expect(failedProjection.nativeControls?.[0]).toMatchObject({ status: "failed", disposition: "uncertain", reportDigest: null })
      await client.query("ROLLBACK TO SAVEPOINT native_receipt_failed_terminal")
      await client.query("COMMIT")
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined)
      throw error
    } finally { client.release() }
  }, 60_000)
})

async function readControlOperation(taskId: string): Promise<string> {
  const row = await pool!.query<{ expectedOutputSchema: unknown }>(`SELECT "expectedOutputSchema" FROM "sub_agent_tasks" WHERE "id" = $1`, [taskId])
  const control = parseNativeVerificationControl(row.rows[0]?.expectedOutputSchema)
  if (!control) throw new Error("root_terminal_native_control_marker_unavailable")
  return control.controlOperationId
}
