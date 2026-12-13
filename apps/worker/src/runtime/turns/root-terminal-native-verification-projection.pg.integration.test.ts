import { randomUUID } from "node:crypto"
import { Queue, Worker } from "bullmq"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Pool, type PoolClient } from "pg"
import { Redis } from "ioredis"
import type { HarnessModelRequest, ModelAdapter, ModelCapabilityProfile } from "@jobcopilot/agent-model"
import { ROLE_RESULT_SCHEMA } from "../subagents/role-results.js"
import { taskGraphItemId } from "../subagents/task-graph-snapshot.js"
import type { TaskGraphExecutionScope } from "../subagents/task-graph-command-port.js"
import { createPgNativeVerificationPort } from "../subagents/pg-native-verification-port.js"
import { NATIVE_VERIFICATION_MODEL_REPORT_SCHEMA, parseNativeVerificationControl } from "../subagents/native-verification-contract.js"
import { parseNativeVerificationPacket } from "../subagents/native-verification-packet.js"
import { readRootAllTerminalResultProjection } from "./turn-engine-root-terminal-result-projection.js"
import type { PgSubagentPool, SubagentJobPayload } from "../subagents/types.js"

const DATABASE_NAME = "applymate_agent_brain_ci"
const PG_INTEGRATION_REQUIRED = process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true"
const RUN_REDIS_INTEGRATION = process.env.RUN_AGENT_TURN_REDIS_INTEGRATION === "1"
const INTEGRATION_SELECTED = PG_INTEGRATION_REQUIRED || RUN_REDIS_INTEGRATION
  || process.env.AGENT_RUNTIME_PG_TEST_URL !== undefined || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== undefined
  || process.env.AGENT_TURN_REDIS_TEST_URL !== undefined || process.env.AGENT_TURN_REDIS_TEST_DISPOSABLE !== undefined
function disposableUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!INTEGRATION_SELECTED) return null
  if (!PG_INTEGRATION_REQUIRED) throw new Error("Root terminal native verification requires explicit disposable PostgreSQL selection")
  if (!value || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true") {
    throw new Error("Root terminal native verification acceptance needs the dedicated disposable CI URL")
  }
  const url = new URL(value)
  if (url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== "5432" || url.username !== "postgres"
    || url.password !== "postgres" || url.pathname !== `/${DATABASE_NAME}` || url.search || url.hash) {
    throw new Error("Root terminal native verification accepts only the named loopback disposable database")
  }
  if (process.env.DATABASE_URL !== value) throw new Error("Root terminal native verification requires the matching disposable DATABASE_URL")
  return value
}
function dedicatedRedisUrl(): string | null {
  if (!INTEGRATION_SELECTED) return null
  if (!RUN_REDIS_INTEGRATION || process.env.AGENT_TURN_REDIS_TEST_DISPOSABLE !== "true") {
    throw new Error("Root terminal native verification queue needs the explicitly disposable Redis service")
  }
  const value = process.env.AGENT_TURN_REDIS_TEST_URL
  if (!value) throw new Error("Root terminal native verification queue requires AGENT_TURN_REDIS_TEST_URL")
  const url = new URL(value)
  if (url.protocol !== "redis:" || !["127.0.0.1", "localhost", "::1"].includes(url.hostname)
    || url.port !== "6379" || url.pathname !== "/15" || url.username || url.password || url.search || url.hash
    || process.env.REDIS_URL !== value) {
    throw new Error("Root terminal native verification queue accepts only the disposable loopback Redis DB 15 URL")
  }
  return value
}
const databaseUrl = disposableUrl(), redisUrl = dedicatedRedisUrl()
const describePg = databaseUrl && redisUrl ? describe : describe.skip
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
let redis: Redis | undefined
const queues: Queue<SubagentJobPayload>[] = []
const workers: Worker<SubagentJobPayload>[] = []
const managers: Array<{ shutdown(): Promise<void> }> = []
let closeSharedRedisConnections: (() => Promise<void>) | undefined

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

type ProductionWorkerPhase = Readonly<{ kind: "analyst_source"; sourceTrace: SourceModelTrace }> | Readonly<{ kind: "native_auditor" }>
const NON_COMPLETED_WORKER_OUTCOMES = new Set(["retrying", "failed", "waiting", "waiting_for_user", "interrupted", "skipped", "lease_lost"])
type SourceModelTrace = { searchCalls: number; successfulReceiptReads: number }
type ProductionWorkerTrace = { completedTaskIds: string[]; auditorStartedTaskIds: string[] }
function sourceSearchCallId(taskId: string): string { return `root-terminal-native-source-search-${taskId}` }

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function sourceEvidenceFromSearchReceipt(request: HarnessModelRequest, callId: string): { id: string; kind: "job"; ref: string; source: string } {
  const receipts = request.messages.flatMap(message => message.role === "tool"
    ? message.content.flatMap(part => part.type === "tool_result" && part.toolUseId === callId ? [part] : [])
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

async function createProductionQueueWorker(queueName: string, phases: ReadonlyMap<string, ProductionWorkerPhase>, trace: ProductionWorkerTrace) {
  const [{ AgentTreeManager }, { createProductionChildExecutor }, { PgSubagentTaskStore },
    { runSubagentQueueJob }, { runWithSubagentConcurrencyDeferral }, { parseSubagentJobPayload }, { parseSubagentDispatchJobId }] = await Promise.all([
    import("../subagents/manager.js"), import("../subagents/production-child-runtime.js"),
    import("../subagents/pg-store.js"), import("../../queue/subagent-pause-dispatch.js"),
    import("../../queue/subagent-concurrency-deferral.js"), import("../subagents/types.js"), import("../subagents/dispatch-identity.js"),
  ])
  const profile: ModelCapabilityProfile = { provider: "fixture", model: "root-terminal-native-verifier", nativeTools: true,
    structuredOutput: true, streaming: true, continuationCursor: false, supportsParallelTools: false,
    supportsStreamingToolArgs: false, supportsReasoningSummary: false, supportsResponseContinuation: false,
    supportsProviderConversation: false, supportsBackgroundResponse: false, maxContextTokens: null, maxOutputTokens: 128, costClass: "low" }
  const executor = createProductionChildExecutor({ pool: pool!, authorizeUsage: async () => ({ outputReservationRequired: false,
    maxOutputTokens: null, settle: async () => undefined, settleUnknown: async () => undefined }),
    modelRuntimeFactory: ({ task }) => {
      const phase = phases.get(task.id)
      if (!phase) throw new Error("root_terminal_native_model_task_unavailable")
      let output: string
      if (task.role === "auditor" && task.taskType === "native_verification") {
        if (phase.kind !== "native_auditor") throw new Error("root_terminal_native_model_role_unavailable")
        const control = parseNativeVerificationControl(task.expectedOutputSchema)
        const packet = control ? parseNativeVerificationPacket(task.context, control) : null
        if (!packet) throw new Error("root_terminal_native_model_packet_unavailable")
        output = JSON.stringify({ schemaVersion: NATIVE_VERIFICATION_MODEL_REPORT_SCHEMA,
          criteria: packet.criteria.map(item => ({ criterionId: item.criterionId, disposition: "passed", reasonCode: "meets_criterion",
            evidenceReferenceIds: [packet.target.referenceId, ...packet.evidence.filter(entry => entry.kind === "tool_result").map(entry => entry.referenceId)] })) })
      } else if (task.role === "analyst" && task.taskType === "research") {
        if (phase.kind !== "analyst_source") throw new Error("root_terminal_native_model_role_unavailable")
        const callId = sourceSearchCallId(task.id)
        let calls = 0
        return { id: "root-terminal-native-verifier", profile, async *stream(request: HarnessModelRequest) {
          calls += 1
          if (calls === 1) {
            phase.sourceTrace.searchCalls += 1
            yield { type: "tool_call_completed", callId, name: "jobs.search",
              arguments: { target: "Research Engineer", location: "Dublin", source: "agent", limit: 5 } }
            yield { type: "completed", finishReason: "tool_calls" }
            return
          }
          const evidence = sourceEvidenceFromSearchReceipt(request, callId)
          phase.sourceTrace.successfulReceiptReads += 1
          output = JSON.stringify({ schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst", status: "completed",
            findings: [{ jobId: evidence.ref, score: 8, evidenceIds: [evidence.id] }], evidence: [evidence],
            summary: "One synthetic source fact." })
          yield { type: "text_delta", text: output }
          yield { type: "usage", inputTokens: 23, outputTokens: 7, estimatedCostUsd: 0.001 }
          yield { type: "completed", finishReason: "stop" }
        } } satisfies ModelAdapter
      } else throw new Error("root_terminal_native_model_role_unavailable")
      return { id: "root-terminal-native-verifier", profile, async *stream(_request: HarnessModelRequest) {
        if (phase.kind === "native_auditor") trace.auditorStartedTaskIds.push(task.id)
        yield { type: "text_delta", text: output }
        yield { type: "usage", inputTokens: 23, outputTokens: 7, estimatedCostUsd: 0.001 }
        yield { type: "completed", finishReason: "stop" }
      } } satisfies ModelAdapter
    } })
  const manager = new AgentTreeManager(new PgSubagentTaskStore(pool!))
  const worker = new Worker<SubagentJobPayload>(queueName, async (job, token) => {
    const payload = parseSubagentJobPayload(job.data)
    const identity = payload && parseSubagentDispatchJobId(job.id, payload.taskId)
    if (!payload || !identity) throw new Error("root_terminal_native_dispatch_identity_invalid")
    const outcome = await runWithSubagentConcurrencyDeferral({ job, token, run: () =>
      runSubagentQueueJob(pool as unknown as PgSubagentPool, manager, executor, payload, identity) })
    if (outcome.status !== "completed") {
      const status = NON_COMPLETED_WORKER_OUTCOMES.has(outcome.status) ? outcome.status : "unknown"
      throw new Error(`root_terminal_native_queue_${status}`)
    }
    trace.completedTaskIds.push(identity.taskId)
    return { taskId: identity.taskId, status: "completed" }
  }, { connection: redis!, skipVersionCheck: true, concurrency: 1 })
  workers.push(worker)
  managers.push(manager)
  await worker.waitUntilReady()
  return { worker, manager }
}

async function waitForCompletedQueueJob(queue: Queue<SubagentJobPayload>, jobId: string): Promise<void> {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const job = await queue.getJob(jobId)
    if (job) {
      const state = await job.getState()
      if (state === "completed") return
      if (state === "failed") throw new Error("root_terminal_native_queue_job_failed")
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error("root_terminal_native_queue_job_timeout")
}

async function readProjection(client: PoolClient, expectedDescendantCount = 2) {
  return readRootAllTerminalResultProjection(client, { scope, expectedDescendantCount })
}
async function rejectedProjection(client: PoolClient, expectedDescendantCount = 2): Promise<void> {
  await expect(readProjection(client, expectedDescendantCount)).rejects.toThrow("root_budget_terminal_result_unavailable")
}

describePg("Root terminal native verification receipts on disposable PostgreSQL", () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl!, max: 6 })
    redis = new Redis(redisUrl!, { lazyConnect: true, maxRetriesPerRequest: null, enableReadyCheck: false,
      connectTimeout: 2_000, retryStrategy: attempt => attempt > 3 ? null : 100 })
    await redis.connect()
    await redis.ping()
    await seed()
  })
  afterAll(async () => {
    for (const worker of workers.reverse()) await worker.close().catch(() => undefined)
    for (const manager of managers.reverse()) await manager.shutdown().catch(() => undefined)
    for (const queue of queues.reverse()) {
      await queue.obliterate({ force: true }).catch(() => undefined)
      await queue.close().catch(() => undefined)
    }
    if (redis && redis.status !== "end") await redis.quit().catch(() => redis?.disconnect())
    await closeSharedRedisConnections?.().catch(() => undefined)
    if (!pool) return
    await pool.query(`DELETE FROM "agent_outbox" WHERE "aggregateId" = $1`, [ids.session])
    await pool.query(`DELETE FROM "User" WHERE "id" = $1`, [ids.user])
    await pool.end()
  })

  it("replays one real issuance, completes via the production worker, and projects only its bounded proof", async () => {
    const { createPgTaskGraphCommandPort } = await import("../subagents/pg-task-graph-command-port.js")
    const dispatchModule = await import("../../queue/subagent-queue.js")
    closeSharedRedisConnections = (await import("../../redis.js")).closeSharedRedisConnections
    const queueName = `agent-subagents-root-terminal-native-${suffix}`
    const dispatchQueue = new Queue<SubagentJobPayload>(queueName, { connection: redis!, skipVersionCheck: true })
    queues.push(dispatchQueue)
    await dispatchQueue.waitUntilReady()
    const graphWriter = createPgTaskGraphCommandPort(pool as unknown as PgSubagentPool)
    const source = await graphWriter.appendNativeCoordination!({ scope,
      request: { kind: "spawn", idempotencyKey: `root-terminal-source:${suffix}`, role: "analyst", taskType: "research",
        goal, successCriteria: criteria, allowedActions: ["jobs.search"], context: { fixture: "root-terminal-native-projection" } },
      outputSchemaMarker: { schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst" } })
    const sourceTaskId = source.child.taskId
    const sourceTrace: SourceModelTrace = { searchCalls: 0, successfulReceiptReads: 0 }
    const phases = new Map<string, ProductionWorkerPhase>([[sourceTaskId, { kind: "analyst_source", sourceTrace }]])
    const workerTrace: ProductionWorkerTrace = { completedTaskIds: [], auditorStartedTaskIds: [] }
    const runtime = await createProductionQueueWorker(queueName, phases, workerTrace)
    expect(await dispatchModule.dispatchPendingSubagentOutbox(pool as unknown as PgSubagentPool, dispatchQueue, 1, ids.session)).toBe(1)
    const sourceJobId = dispatchModule.subagentJobId(sourceTaskId)
    await waitForCompletedQueueJob(dispatchQueue, sourceJobId)
    expect(workerTrace.completedTaskIds).toEqual([sourceTaskId])
    expect(sourceTrace).toEqual({ searchCalls: 1, successfulReceiptReads: 1 })
    const sourceCallId = sourceSearchCallId(sourceTaskId)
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
    [ids.session, ids.turn, sourceTaskId, sourceCallId])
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
    phases.set(controlTaskId, { kind: "native_auditor" })
    const durable = await pool!.query(`SELECT
      (SELECT COUNT(*)::int FROM "agent_events" WHERE "sessionId" = $1 AND "type" = 'native_verification.requested'
        AND "taskId" = $2 AND "idempotencyKey" = $3) AS "requests",
      (SELECT COUNT(*)::int FROM "agent_outbox" WHERE "aggregateId" = $1 AND "idempotencyKey" = $4) AS "dispatches",
      (SELECT COUNT(*)::int FROM "agent_outbox" WHERE "aggregateId" = $1 AND "topic" = 'agent.session.event'
        AND "idempotencyKey" IN (SELECT 'agent-event:' || "id" FROM "agent_events" WHERE "sessionId" = $1
          AND "type" = 'native_verification.requested' AND "taskId" = $2)) AS "eventOutboxes"`,
    [ids.session, controlTaskId, `native-verification-request:${(await readControlOperation(controlTaskId))}`, `subagent-dispatch:${controlTaskId}`])
    expect(durable.rows[0]).toEqual({ requests: 1, dispatches: 1, eventOutboxes: 1 })
    expect(await dispatchModule.dispatchPendingSubagentOutbox(pool as unknown as PgSubagentPool, dispatchQueue, 1, ids.session)).toBe(1)
    const controlJobId = dispatchModule.subagentJobId(controlTaskId)
    await waitForCompletedQueueJob(dispatchQueue, controlJobId)
    expect(workerTrace.completedTaskIds).toEqual([sourceTaskId, controlTaskId])
    expect(workerTrace.auditorStartedTaskIds).toEqual([controlTaskId])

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

    const secondCandidate = `${goal} after a second current read`
    const second = await port.ensureRootGoal({ scope, candidateText: secondCandidate })
    const secondReplay = await port.ensureRootGoal({ scope, candidateText: secondCandidate })
    expect(second.status).toBe("pending")
    expect(secondReplay.status).toBe("pending")
    expect(second.controlTaskIds).toHaveLength(2)
    expect(secondReplay.controlTaskIds).toEqual(second.controlTaskIds)
    expect(second.pendingControlTaskIds).toHaveLength(1)
    expect(second.pendingTaskIds).toEqual(second.pendingControlTaskIds)
    const unclaimedAuditorId = second.pendingControlTaskIds[0]!
    const unclaimedTask = await pool!.query<{ path: string; status: string; attemptCount: number; leaseOwner: string | null;
      leaseExpiresAt: Date | null; result: unknown }>(`SELECT "path", "status", "attemptCount", "leaseOwner", "leaseExpiresAt", "result"
        FROM "sub_agent_tasks" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3
          AND "rootTaskId" = $4 AND "parentTaskId" = $4 AND "role" = 'auditor' AND "taskType" = 'native_verification'`,
    [unclaimedAuditorId, ids.session, ids.turn, ids.root])
    expect(unclaimedTask.rows).toHaveLength(1)
    expect(unclaimedTask.rows[0]).toMatchObject({ status: "queued", attemptCount: 0, leaseOwner: null, result: null })
    expect(unclaimedTask.rows[0]?.leaseExpiresAt).toBeNull()
    const unclaimedPath = unclaimedTask.rows[0]?.path
    if (!unclaimedPath) throw new Error("root_terminal_native_unclaimed_path_unavailable")

    const unclaimedOperation = await readControlOperation(unclaimedAuditorId)
    const unclaimedIssuance = await pool!.query(`SELECT
      (SELECT COUNT(*)::int FROM "agent_events" WHERE "sessionId" = $1 AND "type" = 'native_verification.requested'
        AND "taskId" = $2 AND "idempotencyKey" = $3) AS "requests",
      (SELECT COUNT(*)::int FROM "agent_outbox" WHERE "aggregateId" = $1 AND "idempotencyKey" = $4) AS "dispatches",
      (SELECT COUNT(*)::int FROM "agent_outbox" WHERE "aggregateId" = $1 AND "topic" = 'agent.session.event'
        AND "idempotencyKey" IN (SELECT 'agent-event:' || "id" FROM "agent_events" WHERE "sessionId" = $1
          AND "type" = 'native_verification.requested' AND "taskId" = $2)) AS "eventOutboxes"`,
    [ids.session, unclaimedAuditorId, `native-verification-request:${unclaimedOperation}`, `subagent-dispatch:${unclaimedAuditorId}`])
    expect(unclaimedIssuance.rows[0]).toEqual({ requests: 1, dispatches: 1, eventOutboxes: 1 })

    const unclaimedQueue = new Queue<SubagentJobPayload>(`agent-subagents-root-terminal-native-unclaimed-${suffix}`,
      { connection: redis!, skipVersionCheck: true })
    queues.push(unclaimedQueue)
    await unclaimedQueue.waitUntilReady()
    expect(await dispatchModule.dispatchPendingSubagentOutbox(pool as unknown as PgSubagentPool,
      unclaimedQueue, 1, ids.session)).toBe(1)
    const unclaimedJobId = dispatchModule.subagentJobId(unclaimedAuditorId)
    const unclaimedJob = await unclaimedQueue.getJob(unclaimedJobId)
    expect(unclaimedJob).toBeDefined()
    expect(await unclaimedJob!.getState()).toBe("waiting")
    expect(unclaimedJob!.attemptsMade).toBe(0)

    expect(await runtime.manager.interruptSubtree(ids.session, ids.root, unclaimedPath)).toBe(1)
    const interruptedTask = await pool!.query<{ status: string; attemptCount: number; leaseOwner: string | null;
      leaseExpiresAt: Date | null; result: unknown }>(`SELECT "status", "attemptCount", "leaseOwner", "leaseExpiresAt", "result"
        FROM "sub_agent_tasks" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3
          AND "rootTaskId" = $4 AND "parentTaskId" = $4`, [unclaimedAuditorId, ids.session, ids.turn, ids.root])
    expect(interruptedTask.rows).toHaveLength(1)
    expect(interruptedTask.rows[0]).toMatchObject({ status: "interrupted", attemptCount: 0, leaseOwner: null, result: null })
    expect(interruptedTask.rows[0]?.leaseExpiresAt).toBeNull()
    expect(await unclaimedJob!.getState()).toBe("waiting")
    expect(unclaimedJob!.attemptsMade).toBe(0)
    expect(workerTrace.completedTaskIds).toEqual([sourceTaskId, controlTaskId])
    expect(workerTrace.auditorStartedTaskIds).toEqual([controlTaskId])

    const uncertain = await port.ensureRootGoal({ scope, candidateText: secondCandidate })
    const uncertainReplay = await port.ensureRootGoal({ scope, candidateText: secondCandidate })
    expect(uncertain.status).toBe("uncertain")
    expect(uncertainReplay.status).toBe("uncertain")
    expect(uncertain.controlTaskIds).toEqual(second.controlTaskIds)
    expect(uncertainReplay.controlTaskIds).toEqual(second.controlTaskIds)
    expect(uncertain.feedback).toMatchObject([{ controlTaskId: unclaimedAuditorId, targetTaskId: ids.root,
      disposition: "uncertain", criteria: [] }])
    expect(uncertainReplay.feedback).toEqual(uncertain.feedback)
    const replayedIssuance = await pool!.query(`SELECT
      (SELECT COUNT(*)::int FROM "agent_events" WHERE "sessionId" = $1 AND "type" = 'native_verification.requested'
        AND "taskId" = $2 AND "idempotencyKey" = $3) AS "requests",
      (SELECT COUNT(*)::int FROM "agent_outbox" WHERE "aggregateId" = $1 AND "idempotencyKey" = $4) AS "dispatches",
      (SELECT COUNT(*)::int FROM "agent_outbox" WHERE "aggregateId" = $1 AND "topic" = 'agent.session.event'
        AND "idempotencyKey" IN (SELECT 'agent-event:' || "id" FROM "agent_events" WHERE "sessionId" = $1
          AND "type" = 'native_verification.requested' AND "taskId" = $2)) AS "eventOutboxes"`,
    [ids.session, unclaimedAuditorId, `native-verification-request:${unclaimedOperation}`, `subagent-dispatch:${unclaimedAuditorId}`])
    expect(replayedIssuance.rows[0]).toEqual({ requests: 1, dispatches: 1, eventOutboxes: 1 })

    const terminalClient = await pool!.connect()
    try {
      await terminalClient.query("BEGIN")
      await terminalClient.query(`SELECT set_config('app.user_id', $1, true)`, [ids.user])
      const projection = await readProjection(terminalClient, 3)
      expect(projection.nodes).toHaveLength(1)
      expect(projection.nativeControls).toHaveLength(2)
      expect(projection.nativeControls).toContainEqual(expect.objectContaining({ taskId: controlTaskId,
        status: "completed", disposition: "passed" }))
      expect(projection.nativeControls).toContainEqual(expect.objectContaining({ taskId: unclaimedAuditorId,
        status: "interrupted", disposition: "uncertain", reportDigest: null }))
      expect(JSON.stringify(projection)).not.toContain(goal)
      expect(JSON.stringify(projection)).not.toContain(criteria[0])
      expect(JSON.stringify(projection)).not.toContain(secondCandidate)
      await terminalClient.query("COMMIT")
    } catch (error) {
      await terminalClient.query("ROLLBACK").catch(() => undefined)
      throw error
    } finally { terminalClient.release() }
  }, 60_000)
})

async function readControlOperation(taskId: string): Promise<string> {
  const row = await pool!.query<{ expectedOutputSchema: unknown }>(`SELECT "expectedOutputSchema" FROM "sub_agent_tasks" WHERE "id" = $1`, [taskId])
  const control = parseNativeVerificationControl(row.rows[0]?.expectedOutputSchema)
  if (!control) throw new Error("root_terminal_native_control_marker_unavailable")
  return control.controlOperationId
}
