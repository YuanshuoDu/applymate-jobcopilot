import { randomUUID } from "node:crypto"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { Pool } from "pg"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { OBJECTIVE_SPONSORSHIP_TARGET_COUNTRY_SCHEMA_VERSION } from "@jobcopilot/shared"
import type { HarnessModelRequest, ModelAdapter, ModelCapabilityProfile } from "@jobcopilot/agent-model"

import { loadCanonicalTurnState } from "../canonical-turn-state.js"
import { executionOwnerFence, type ExecutionOwnerFence } from "../execution-owner.js"
import { PolicyEngine } from "../policy/engine.js"
import { createWorkerToolRuntime } from "../tools/index.js"
import { InMemoryToolLifecycleSink } from "../tools/lifecycle.js"
import { createPgTurnEngineStore } from "../turns/turn-engine-store.js"
import { TurnExecutionEventWriter, executeToolWithItems, type PersistedToolExecutionReceipt } from "../turns/turn-execution-events.js"
import type { TurnExecutionOptions, TurnExecutionStore } from "../turns/turn-execution-types.js"
import { claimTurnLease, type TurnLease } from "../turns/lease.js"
import { createPgDurableWaitPort } from "./durable-wait-store.js"
import { reconcileDurableWaits } from "./durable-wait-resolver.js"
import { AgentTreeManager } from "./manager.js"
import { PgSubagentTaskStore } from "./pg-store.js"
import { parseSubagentDispatchJobId } from "./dispatch-identity.js"
import { createPgRootTaskStore } from "./root-task-store.js"
import { createPgTaskGraphCommandPort } from "./pg-task-graph-command-port.js"
import { loadTaskGraph } from "./task-graph-pg-state.js"
import { bindSponsorshipFinalAnswer, TASK_GRAPH_FINAL_SUMMARY_BINDING, type TaskGraphFinalSummaryBinding } from "./task-graph-final-summary-binding.js"
import { TASK_GRAPH_TEMPLATES } from "./task-graph-template-definitions.js"
import { verifyCompletedTaskGraphNodeEvidence } from "./task-graph-pg-verification.js"
import { readSponsorshipFinalAnswerWithClient } from "./sponsorship-final-answer-reader.js"
import { buildGroundedTaskGraphFinalResponse } from "./task-graph-final-response.js"
import { formatTaskGraphFinalSummary } from "./task-graph-final-summary-format.js"
import { buildTaskGraphFinalSourceManifest } from "./task-graph-final-source-manifest.js"
import { createCanonicalTurnTerminalGuard } from "../canonical-turn-native-verification-runtime.js"
import { checkTaskGraphTerminalVerification, TASK_GRAPH_VERIFICATION_BLOCKER } from "../turns/turn-execution-completion-gate.js"
import { commitTurnTerminal } from "../turns/turn-engine-terminal-commit.js"
import type { JobDiscoveryClient } from "../tools/job-discovery-client.js"
import { ROLE_RESULT_SCHEMA } from "./role-results.js"
import { readPrivateSponsorshipContext, type SponsorshipPrivateContextReadDiagnosticStage } from "./sponsorship-private-context-reader.js"
import { NATIVE_VERIFICATION_MODEL_REPORT_SCHEMA, digestNativeVerificationValue, parseNativeVerificationControl } from "./native-verification-contract.js"
import { parseNativeVerificationPacket } from "./native-verification-packet.js"
import { templatesForInteractiveScoutDelegation } from "./nested-scout-profile.js"
import { defaultSubagentPolicy, parseSubagentJobPayload, type PgSubagentPool, type SubagentJobPayload, type SubagentLease, type SubagentTaskRecord } from "./types.js"
import type { TurnEngineToolExecutor } from "../turns/turn-engine-tool-executor.js"

const DATABASE_NAME = "applymate_agent_brain_ci"
const SOURCE_CANARY = "PRIVATE-SOURCING-CANARY: visa sponsorship may be considered for this role."
const PRIVATE_REVIEW_DESCRIPTION = `For this Backend Engineer role in Ireland, work visa sponsorship is available. PRIVATE-SPONSORSHIP-REVIEW-CANARY. ${"Additional listing details. ".repeat(285)}`
const MODEL = { provider: "fixture", model: "fixture-model" }

type Fixture = Readonly<{ userId: string; sessionId: string; turnId: string; ownerId: string; jobIds: readonly [string, string]; suffix: string }>
type WaitMode = "all" | "any"
type Scenario = WaitMode | "canary" | "exact-available" | "exact-unavailable"

function dedicatedDisposableUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!value) {
    if (process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true") throw new Error("Required private sponsorship context integration has no disposable PostgreSQL URL")
    return null
  }
  let url: URL
  try { url = new URL(value) } catch { throw new Error("Private sponsorship context integration requires the dedicated disposable CI PostgreSQL URL") }
  if (process.env.CI !== "true" || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true"
    || process.env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true" || url.protocol !== "postgresql:"
    || url.hostname !== "127.0.0.1" || url.port !== "5432" || url.username !== "postgres"
    || url.password !== "postgres" || url.pathname !== `/${DATABASE_NAME}` || url.search !== "" || url.hash !== ""
    || process.env.DATABASE_URL !== value) {
    throw new Error("Private sponsorship context integration accepts only the required dedicated disposable PostgreSQL service")
  }
  return value
}

const databaseUrl = dedicatedDisposableUrl()
const productionChildRuntime = databaseUrl ? await import("./production-child-runtime.js") : null
const describeWithDisposablePostgres = databaseUrl ? describe : describe.skip
const fixtures: Fixture[] = []

function fixture(): Fixture {
  const suffix = randomUUID()
  const value: Fixture = {
    userId: `p3-sponsorship-private-user-${suffix}`,
    sessionId: `p3-sponsorship-private-session-${suffix}`,
    turnId: `p3-sponsorship-private-turn-${suffix}`,
    ownerId: `p3-sponsorship-private-owner-${suffix}`,
    jobIds: [randomUUID(), randomUUID()], suffix,
  }
  fixtures.push(value)
  return value
}

async function seed(pool: Pool, value: Fixture): Promise<void> {
  await pool.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`, [
    value.userId, `${value.userId}@example.invalid`,
  ])
  await pool.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
    VALUES ($1, $2, 'Check saved job sponsorship evidence', 'running', 'test', CURRENT_TIMESTAMP)`, [value.sessionId, value.userId])
  await pool.query(`INSERT INTO "agent_turns"
    ("id", "sessionId", "userId", "status", "source", "input", "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot", "updatedAt")
    VALUES ($1, $2, $3, 'queued', 'user', $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb, CURRENT_TIMESTAMP)`, [
    value.turnId, value.sessionId, value.userId,
    JSON.stringify({ goal: "Check saved job sponsorship evidence", intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
      sponsorshipTargetCountry: { schemaVersion: OBJECTIVE_SPONSORSHIP_TARGET_COUNTRY_SCHEMA_VERSION, countryCode: "IE" } }), JSON.stringify(MODEL),
    JSON.stringify({ version: "policy.v1", rules: [] }), JSON.stringify({ limits: { maxSteps: 12, maxToolCalls: 24 } }),
  ])
  for (let index = 0; index < value.jobIds.length; index += 1) {
    await pool.query(`INSERT INTO "Job" ("id", "userId", "company", "role", "location", "status", "url", "description", "source", "workflowState", "updatedAt")
      VALUES ($1, $2, $3, 'Backend Engineer', 'Dublin', 'saved', $4, $5, 'greenhouse', 'draft', CURRENT_TIMESTAMP)`, [
      value.jobIds[index], value.userId, `Fixture Employer ${index + 1}`, `https://jobs.example.test/role-${index + 1}`, `${SOURCE_CANARY} listing-${index + 1}`,
    ])
  }
}

function subagentLease(task: SubagentTaskRecord, ownerId: string): SubagentLease {
  if (!task.leaseExpiresAt || !task.leaseOwner || task.attemptCount < 1) throw new Error("Fixture child did not receive a current lease")
  return { ...task, ownerId, leaseExpiresAt: task.leaseExpiresAt, signal: new AbortController().signal }
}

function makePolicy(): PolicyEngine {
  return new PolicyEngine({ snapshot: { version: "policy.v1", rules: [
    { id: "private-sponsorship-jobs-get", roles: ["subagent"], tools: ["jobs.get"], risks: ["read"], domains: ["jobs"],
      outcome: "allow", reasonCode: "fixture_read_allowed", reason: "Allow the fixture owner-scoped read" },
    { id: "private-sponsorship-root-wait", roles: ["orchestrator"], tools: ["agent.wait"], risks: ["internal_write"], domains: ["coordination"],
      requiredCapabilities: ["canManageChildren"], outcome: "allow", reasonCode: "fixture_wait_allowed", reason: "Allow the fixture durable wait" },
    { id: "private-sponsorship-root-review", roles: ["orchestrator"], tools: ["agent.review_sponsorship"], risks: ["internal_write"], domains: ["coordination"],
      requiredCapabilities: ["canManageChildren"], outcome: "allow", reasonCode: "fixture_review_allowed", reason: "Allow the fixture source-bound review request" },
  ] } })
}

/**
 * Production TurnEngine.bindStore adapts the persisted owner-based store to
 * the shared execution loop's identity-based store. These focused fixture
 * calls use executeToolWithItems directly, so keep the same owner forwarding
 * for the exact store operations that writer needs.
 */
function bindToolExecutionStore(store: ReturnType<typeof createPgTurnEngineStore>): TurnExecutionOptions["store"] {
  return {
    createItem: ({ identity, ...input }) => store.createItem({ ...input, owner: identity }),
    updateItem: ({ identity, ...input }) => store.updateItem({ ...input, owner: identity }),
    appendEvent: ({ identity, ...input }) => store.appendEvent({ ...input, owner: identity }),
  } as TurnExecutionStore
}

function toolOptions(input: {
  identity: ExecutionOwnerFence
  store: ReturnType<typeof createPgTurnEngineStore>
  router: ReturnType<typeof createWorkerToolRuntime>["router"]
  actorRole: "orchestrator" | "subagent"
  capabilities: readonly string[]
}): TurnExecutionOptions {
  return {
    identity: input.identity,
    scope: { userId: input.identity.userId },
    goal: "Check saved job sponsorship evidence",
    snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] },
    contextBuilder: { build: async () => ({}) as never },
    store: bindToolExecutionStore(input.store),
    model: {} as never,
    tools: [],
    actorRole: input.actorRole,
    capabilities: input.capabilities,
    signal: new AbortController().signal,
    executeTool: (async (request: Parameters<TurnEngineToolExecutor>[0]) => {
      const routed = await input.router.execute({
        scope: request.scope, sessionId: request.sessionId, turnId: request.turnId, stepId: request.stepId,
        taskId: request.taskId, rootTaskId: request.rootTaskId, actorRole: request.actorRole,
        capabilities: request.capabilities, signal: request.signal,
      }, { id: request.call.id, toolName: request.call.toolName, toolVersion: request.call.toolVersion, input: request.call.input })
      return { id: routed.id, toolName: routed.toolName, toolVersion: routed.toolVersion,
        status: routed.status, ...(routed.output === undefined ? {} : { output: routed.output }), errorCode: routed.errorCode }
    }) as TurnEngineToolExecutor,
  } as unknown as TurnExecutionOptions
}

async function invokeTool(input: {
  identity: ExecutionOwnerFence
  store: ReturnType<typeof createPgTurnEngineStore>
  router: ReturnType<typeof createWorkerToolRuntime>["router"]
  actorRole: "orchestrator" | "subagent"
  capabilities: readonly string[]
  stepId: string
  ordinal?: number
  call: { id: string; name: string; arguments: unknown }
  onResultItemPersisted?: (receipt: PersistedToolExecutionReceipt) => void
}): Promise<unknown> {
  const options = toolOptions(input)
  const step = { id: input.stepId, ordinal: input.ordinal ?? 0 }
  const result = await executeToolWithItems(options, new TurnExecutionEventWriter(options), step,
    { id: input.call.id, name: input.call.name, arguments: input.call.arguments }, () => new Date(), undefined, input.onResultItemPersisted)
  if (result.status !== "completed") throw new Error(`Fixture ${input.call.name} failed with ${result.errorCode ?? "no error code"}`)
  return result.output
}

async function assertPersistedJobSourceProof(input: {
  pool: Pool
  value: Fixture
  rootTaskId: string
  child: SubagentLease
  stepId: string
  jobId: string
  receipt: PersistedToolExecutionReceipt | undefined
}): Promise<void> {
  const receipt = input.receipt
  if (!receipt) throw new Error("Fixture jobs.get did not persist a result receipt")
  expect(receipt.toolName).toBe("jobs.get")
  expect(receipt.result.status).toBe("completed")
  const proofRows = await input.pool.query<{
    userId: string; sessionId: string; turnId: string; rootTaskId: string; taskId: string; attemptCount: number
    stepId: string; toolCallId: string; resultItemId: string; resultItemRevision: number; jobId: string
    proofSchemaVersion: string; materialDigest: string; callStatus: string; callRevision: number
    resultStatus: string; resultRevision: number
  }>(`SELECT proof."userId", proof."sessionId", proof."turnId", proof."rootTaskId", proof."taskId", proof."attemptCount",
      proof."stepId", proof."toolCallId", proof."resultItemId", proof."resultItemRevision", proof."jobId",
      proof."proofSchemaVersion", proof."materialDigest", call_item."status" AS "callStatus", call_item."revision" AS "callRevision",
      result."status" AS "resultStatus", result."revision" AS "resultRevision"
    FROM "agent_tool_source_proofs" AS proof
    JOIN "agent_sessions" AS session ON session."id" = proof."sessionId" AND session."userId" = proof."userId"
    JOIN "agent_turns" AS turn ON turn."id" = proof."turnId" AND turn."sessionId" = proof."sessionId"
      AND turn."userId" = proof."userId" AND turn."rootTaskId" = proof."rootTaskId"
    JOIN "sub_agent_tasks" AS task ON task."id" = proof."taskId" AND task."sessionId" = proof."sessionId"
      AND task."turnId" = proof."turnId" AND task."rootTaskId" = proof."rootTaskId"
      AND task."parentTaskId" = proof."rootTaskId" AND task."role" = 'scout' AND task."taskType" = 'job_discovery'
      AND task."attemptCount" = proof."attemptCount"
    JOIN "agent_steps" AS step ON step."id" = proof."stepId" AND step."sessionId" = proof."sessionId"
      AND step."turnId" = proof."turnId" AND step."taskId" = proof."taskId" AND step."attempt" = proof."attemptCount"
    JOIN "agent_items" AS call_item ON call_item."id" = $9 AND call_item."sessionId" = proof."sessionId" AND call_item."turnId" = proof."turnId"
      AND call_item."taskId" = proof."taskId" AND call_item."stepId" = proof."stepId" AND call_item."type" = 'tool_call'
      AND call_item."status" = 'completed' AND call_item."phase" IS NULL AND call_item."content"->>'toolCallId' = proof."toolCallId"
      AND call_item."content"->>'toolName' = 'jobs.get' AND call_item."content"->>'toolVersion' = '1'
      AND call_item."content"->'input'->>'jobId' = $13
    JOIN "agent_items" AS result ON result."id" = proof."resultItemId" AND result."sessionId" = proof."sessionId"
      AND result."turnId" = proof."turnId" AND result."taskId" = proof."taskId" AND result."stepId" = proof."stepId"
      AND result."type" = 'tool_result' AND result."status" = 'completed' AND result."phase" IS NULL
      AND result."revision" = proof."resultItemRevision" AND result."content"->>'toolCallId' = proof."toolCallId"
    JOIN "Job" AS job ON job."id" = proof."jobId" AND job."userId" = proof."userId"
    WHERE proof."userId" = $1 AND proof."sessionId" = $2 AND proof."turnId" = $3 AND proof."rootTaskId" = $4
      AND proof."taskId" = $5 AND proof."attemptCount" = $6 AND proof."stepId" = $7 AND proof."toolCallId" = $8
      AND proof."resultItemId" = $11 AND proof."resultItemRevision" = $12 AND proof."jobId" = $13
      AND call_item."revision" = $10 AND job."id" = $13
    LIMIT 2`, [input.value.userId, input.value.sessionId, input.value.turnId, input.rootTaskId, input.child.id,
    input.child.attemptCount, input.stepId, receipt.toolCallId, receipt.callItem.id, receipt.callItem.revision,
    receipt.resultItem.id, receipt.resultItem.revision, input.jobId])
  expect(proofRows.rows.length).toBe(1)
  const proof = proofRows.rows[0]
  expect(proof?.userId).toBe(input.value.userId)
  expect(proof?.sessionId).toBe(input.value.sessionId)
  expect(proof?.turnId).toBe(input.value.turnId)
  expect(proof?.rootTaskId).toBe(input.rootTaskId)
  expect(proof?.taskId).toBe(input.child.id)
  expect(proof?.attemptCount).toBe(input.child.attemptCount)
  expect(proof?.stepId).toBe(input.stepId)
  expect(proof?.toolCallId).toBe(receipt.toolCallId)
  expect(proof?.resultItemId).toBe(receipt.resultItem.id)
  expect(proof?.resultItemRevision).toBe(receipt.resultItem.revision)
  expect(proof?.jobId).toBe(input.jobId)
  expect(proof?.proofSchemaVersion).toBe("agent-harness.v2.scout-job-source-proof.v1")
  expect(typeof proof?.materialDigest === "string" && /^[a-f0-9]{64}$/.test(proof.materialDigest)).toBe(true)
  expect(proof?.callStatus).toBe("completed")
  expect(proof?.callRevision).toBe(receipt.callItem.revision)
  expect(proof?.resultStatus).toBe("completed")
  expect(proof?.resultRevision).toBe(receipt.resultItem.revision)

  const completedEvents = await input.pool.query<{ count: number }>(`SELECT COUNT(event."id")::int AS "count"
    FROM "agent_events" AS event JOIN "agent_items" AS result ON result."id" = $7
    WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."taskId" = $3 AND event."itemId" = result."id"
      AND event."type" = 'item.completed' AND event."actor" = 'subagent' AND event."correlationId" = result."id"
      AND event."idempotencyKey" = $4 AND event."payload"->>'itemId' = result."id"
      AND event."payload"->>'status' = 'completed' AND event."payload"->'content' = result."content"
      AND result."stepId" = $5 AND result."revision" = $6`, [input.value.sessionId, input.value.turnId, input.child.id,
    `task:${input.child.id}:event:tool-result-completed:${receipt.toolCallId}:${receipt.resultItem.id}:${receipt.resultItem.revision}`,
    input.stepId, receipt.resultItem.revision, receipt.resultItem.id])
  expect(completedEvents.rows[0]?.count).toBe(1)
}

async function assertPersistedJobSourceProofFromWait(input: {
  pool: Pool
  value: Fixture
  rootTaskId: string
  task: Readonly<{ id: string; attemptCount: number }>
  stepId: string
  jobId: string
  toolCallId: string
}): Promise<void> {
  if (!input.toolCallId.trim()) throw new Error("Fixture jobs.get call identity was unavailable")
  const proofRows = await input.pool.query<{
    userId: string; sessionId: string; turnId: string; rootTaskId: string; taskId: string; attemptCount: number
    stepId: string; toolCallId: string; callItemId: string; callStatus: string; callRevision: number
    resultItemId: string; resultItemRevision: number; resultStatus: string; resultRevision: number; jobId: string
    proofSchemaVersion: string; materialDigest: string
  }>(`SELECT proof."userId", proof."sessionId", proof."turnId", proof."rootTaskId", proof."taskId", proof."attemptCount",
      proof."stepId", proof."toolCallId", proof."resultItemId", proof."resultItemRevision", proof."jobId",
      proof."proofSchemaVersion", proof."materialDigest", call_item."id" AS "callItemId", call_item."status" AS "callStatus", call_item."revision" AS "callRevision",
      result."status" AS "resultStatus", result."revision" AS "resultRevision"
    FROM "agent_tool_source_proofs" AS proof
    JOIN "agent_sessions" AS session ON session."id" = proof."sessionId" AND session."userId" = proof."userId"
    JOIN "agent_turns" AS turn ON turn."id" = proof."turnId" AND turn."sessionId" = proof."sessionId"
      AND turn."userId" = proof."userId" AND turn."rootTaskId" = proof."rootTaskId"
    JOIN "sub_agent_tasks" AS task ON task."id" = proof."taskId" AND task."sessionId" = proof."sessionId"
      AND task."turnId" = proof."turnId" AND task."rootTaskId" = proof."rootTaskId"
      AND task."parentTaskId" = proof."rootTaskId" AND task."role" = 'scout' AND task."taskType" = 'job_discovery'
      AND task."attemptCount" = proof."attemptCount" AND task."status" = 'completed' AND task."leaseOwner" IS NULL AND task."leaseExpiresAt" IS NULL
    JOIN "agent_steps" AS step ON step."id" = proof."stepId" AND step."sessionId" = proof."sessionId"
      AND step."turnId" = proof."turnId" AND step."taskId" = proof."taskId" AND step."attempt" = proof."attemptCount"
    JOIN "agent_items" AS call_item ON call_item."sessionId" = proof."sessionId" AND call_item."turnId" = proof."turnId"
      AND call_item."taskId" = proof."taskId" AND call_item."stepId" = proof."stepId" AND call_item."type" = 'tool_call'
      AND call_item."status" = 'completed' AND call_item."phase" IS NULL AND call_item."content"->>'toolCallId' = proof."toolCallId"
      AND call_item."content"->>'toolName' = 'jobs.get' AND call_item."content"->>'toolVersion' = '1'
      AND call_item."content"->'input'->>'jobId' = $9
    JOIN "agent_items" AS result ON result."id" = proof."resultItemId" AND result."sessionId" = proof."sessionId"
      AND result."turnId" = proof."turnId" AND result."taskId" = proof."taskId" AND result."stepId" = proof."stepId"
      AND result."type" = 'tool_result' AND result."status" = 'completed' AND result."phase" IS NULL
      AND result."revision" = proof."resultItemRevision" AND result."content"->>'toolCallId' = proof."toolCallId"
    JOIN "Job" AS job ON job."id" = proof."jobId" AND job."userId" = proof."userId"
    WHERE proof."userId" = $1 AND proof."sessionId" = $2 AND proof."turnId" = $3 AND proof."rootTaskId" = $4
      AND proof."taskId" = $5 AND proof."attemptCount" = $6 AND proof."stepId" = $7 AND proof."toolCallId" = $8
      AND proof."jobId" = $9 AND job."id" = $9
    LIMIT 2`, [input.value.userId, input.value.sessionId, input.value.turnId, input.rootTaskId, input.task.id,
    input.task.attemptCount, input.stepId, input.toolCallId, input.jobId])
  expect(proofRows.rows.length).toBe(1)
  const proof = proofRows.rows[0]
  expect(proof?.userId).toBe(input.value.userId)
  expect(proof?.sessionId).toBe(input.value.sessionId)
  expect(proof?.turnId).toBe(input.value.turnId)
  expect(proof?.rootTaskId).toBe(input.rootTaskId)
  expect(proof?.taskId).toBe(input.task.id)
  expect(proof?.attemptCount).toBe(input.task.attemptCount)
  expect(proof?.stepId).toBe(input.stepId)
  expect(proof?.toolCallId).toBe(input.toolCallId)
  expect(proof?.jobId).toBe(input.jobId)
  expect(proof?.proofSchemaVersion).toBe("agent-harness.v2.scout-job-source-proof.v1")
  expect(typeof proof?.materialDigest === "string" && /^[a-f0-9]{64}$/.test(proof.materialDigest)).toBe(true)
  expect(proof?.callItemId).toBeTruthy()
  expect(proof?.callStatus).toBe("completed")
  expect(Number.isSafeInteger(proof?.callRevision)).toBe(true)
  expect(proof?.resultStatus).toBe("completed")
  expect(Number.isSafeInteger(proof?.resultRevision)).toBe(true)
  expect(proof?.resultItemId).toBeTruthy()
  expect(proof?.resultItemRevision).toBe(proof?.resultRevision)

  const completedEvents = await input.pool.query<{ count: number }>(`SELECT COUNT(event."id")::int AS "count"
    FROM "agent_events" AS event JOIN "agent_items" AS result ON result."id" = $7
    WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."taskId" = $3 AND event."itemId" = result."id"
      AND event."type" = 'item.completed' AND event."actor" = 'subagent' AND event."correlationId" = result."id"
      AND event."idempotencyKey" = $4 AND event."payload"->>'itemId' = result."id"
      AND event."payload"->>'status' = 'completed' AND event."payload"->'content' = result."content"
      AND result."stepId" = $5 AND result."revision" = $6`, [input.value.sessionId, input.value.turnId, input.task.id,
    `task:${input.task.id}:event:tool-result-completed:${input.toolCallId}:${proof?.resultItemId}:${proof?.resultItemRevision}`,
    input.stepId, proof?.resultItemRevision, proof?.resultItemId])
  expect(completedEvents.rows[0]?.count).toBe(1)
}

async function finishScout(input: {
  tasks: PgSubagentTaskStore
  child: SubagentLease
  jobId: string
  candidateIndex: number
}): Promise<void> {
  const evidenceId = `read:job:${input.jobId}`
  const result = {
    status: "completed", stepCount: 1, toolCallCount: 1,
    structuredResult: {
      schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed",
      candidates: [{ jobId: input.jobId, source: "greenhouse", url: `https://jobs.example.test/role-${input.candidateIndex + 1}`, evidenceIds: [evidenceId] }],
      evidence: [{ id: evidenceId, kind: "job", ref: input.jobId, source: "greenhouse" }],
      summary: "A saved job listing was read for this fixture.",
    },
  }
  const finished = await input.tasks.finish({ taskId: input.child.id, sessionId: input.child.sessionId,
    ownerId: input.child.ownerId, attemptCount: input.child.attemptCount, status: "completed", result, now: new Date() })
  if (finished !== "completed") throw new Error(`Fixture Scout ${input.candidateIndex + 1} did not finish`)
}

async function persistCompletedScoutVerificationReports(pool: Pool, input: Readonly<{
  userId: string; sessionId: string; turnId: string; rootTaskId: string
}>): Promise<void> {
  const client = await pool.connect()
  let open = false
  try {
    await client.query("BEGIN")
    open = true
    await client.query("SELECT set_config('app.user_id', $1, true)", [input.userId])
    const graphScope = { userId: input.userId, sessionId: input.sessionId, turnId: input.turnId,
      rootTaskId: input.rootTaskId, parentTaskId: input.rootTaskId }
    const loaded = await loadTaskGraph(client, graphScope, true)
    if (!loaded.snapshot || !loaded.item) throw new Error("Fixture TaskGraph source was not persisted")
    for (const node of loaded.snapshot.nodes) {
      const task = loaded.tasks.get(node.taskId)
      const envelope = task?.result && typeof task.result === "object" && !Array.isArray(task.result)
        ? task.result as Record<string, unknown> : undefined
      if (!task || !envelope || !Object.hasOwn(envelope, "structuredResult") || task.status !== "completed"
        || !Number.isSafeInteger(task.attemptCount) || !task.attemptCount) throw new Error("Fixture Scout result was not completed")
      const verified = await verifyCompletedTaskGraphNodeEvidence(client, {
        scope: { ...graphScope, taskId: node.taskId, attemptCount: task.attemptCount },
        snapshot: loaded.snapshot, node, structuredResult: envelope.structuredResult,
      })
      if (!verified.verified || verified.report.status !== "passed") {
        throw new Error(`Fixture TaskGraph evidence did not verify: ${verified.report.reasonCode}`)
      }
      const stored = await client.query(`UPDATE "sub_agent_tasks" SET "result" = jsonb_set("result", '{taskGraphVerificationReport}', $1::jsonb, true), "updatedAt" = CURRENT_TIMESTAMP
        WHERE "id" = $2 AND "sessionId" = $3 AND "turnId" = $4 AND "rootTaskId" = $5 AND "parentTaskId" = $5
          AND "role" = 'scout' AND "taskType" = 'job_discovery' AND "status" = 'completed' AND "attemptCount" = $6
          AND "result"->>'status' = 'completed'`, [JSON.stringify(verified.report), node.taskId, input.sessionId,
        input.turnId, input.rootTaskId, task.attemptCount])
      if (stored.rowCount !== 1) throw new Error("Fixture verification report lost its completed Scout fence")
    }
    await client.query("COMMIT")
    open = false
  } catch (error) {
    if (open) await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { client.release() }
}

async function commitGroundedFinalAnswer(input: Readonly<{
  pool: Pool
  engine: ReturnType<typeof createPgTurnEngineStore>
  identity: ExecutionOwnerFence
  lease: TurnLease
  scope: Parameters<typeof readSponsorshipFinalAnswerWithClient>[1]["scope"]
  rootAttemptCount: number
  stepId: string
  stepCount: number
  toolCallCount: number
  binding: TaskGraphFinalSummaryBinding
  nativeVerificationPassed: boolean
  expectSourceDriftBlocked?: boolean
}>): Promise<Readonly<{ committed: boolean; response: string; finalItemId: string; terminalAnswerRead: boolean; terminalAnswerAvailable: boolean }>> {
  if (input.identity.kind !== "turn" || input.identity.taskId !== input.identity.rootTaskId) {
    throw new Error("Fixture final answer requires the exact Root Turn identity")
  }
  const finalItemId = `p3-sponsorship-final-${randomUUID()}`
  const responseText = buildGroundedTaskGraphFinalResponse(input.binding)
  const summary = formatTaskGraphFinalSummary(input.binding.summary)
  const final = { schemaVersion: "agent-harness.v2.final", response: responseText, summary }
  const sources = buildTaskGraphFinalSourceManifest(input.binding, finalItemId)
  const finalContent = { text: responseText, final, ...(sources ? { taskGraphSources: sources } : {}) }
  const response = JSON.stringify(final)
  await input.engine.updateStep({ owner: input.identity, stepId: input.stepId, status: "completed", finishReason: "stop",
    errorCode: null, inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0.001, now: new Date() })
  await input.engine.appendEvent({ owner: input.identity, id: randomUUID(), itemId: null, type: "step.completed",
    correlationId: input.stepId, causationId: null, idempotencyKey: `turn:${input.identity.turnId}:event:step-completed:${input.stepId}`,
    payload: { stepId: input.stepId, status: "completed", taskId: input.identity.taskId } })
  let terminalAnswerRead = false
  let terminalAnswerAvailable = false
  const guard = createCanonicalTurnTerminalGuard({
    enabled: true,
    // The PG witness exercises sponsorship/source and TaskGraph gates. Native
    // semantic completion is an independent prerequisite; this fixture marks
    // its result explicitly rather than pretending the sponsorship test proves it.
    nativeVerification: { checkTerminal: async () => ({ nativeVerificationPassed: input.nativeVerificationPassed }) } as never,
    checkRootGraph: async (client, nativeVerificationPassed, admission) =>
      checkTaskGraphTerminalVerification(client, input.lease, input.identity.rootTaskId, nativeVerificationPassed, true, admission),
    readSponsorshipFinalAnswer: async (client, stepId, graphBinding, targetCountryCode) => {
      terminalAnswerRead = true
      const answer = await readSponsorshipFinalAnswerWithClient(client, { scope: { ...input.scope, stepId }, rootAttemptCount: input.rootAttemptCount,
        targetCountryCode, graphBinding, expectedStepStatus: "completed" })
      terminalAnswerAvailable = answer !== undefined
      return answer
    },
  })
  if (!guard) throw new Error("Fixture sponsorship terminal guard was unavailable")
  const terminalInput = { owner: input.identity, stepId: input.stepId, finalItemId, finalContent,
    stepCount: input.stepCount, toolCallCount: input.toolCallCount,
    usage: { inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0.001 }, response, now: new Date(),
    [TASK_GRAPH_FINAL_SUMMARY_BINDING]: input.binding }
  try {
    await commitTurnTerminal(input.pool, terminalInput as never, guard)
    return { committed: true, response: responseText, finalItemId, terminalAnswerRead, terminalAnswerAvailable }
  } catch (error) {
    if (!input.expectSourceDriftBlocked) throw error
    expect(error).toMatchObject({ name: "TaskGraphVerificationRecovery", blocker: TASK_GRAPH_VERIFICATION_BLOCKER })
    expect(terminalAnswerRead).toBe(true)
    expect(terminalAnswerAvailable).toBe(false)
    return { committed: false, response: responseText, finalItemId, terminalAnswerRead, terminalAnswerAvailable }
  }
}
async function executeSponsorshipAuditor(pool: Pool, input: Readonly<{

  taskId: string; sessionId: string; rootTaskId: string; polarity: "available" | "unavailable"

}>): Promise<{
  outcome: { status: string }; requests: HarnessModelRequest[]
}> {
  const [{ createProductionChildExecutor }, { runSubagentQueueJob }] = await Promise.all([
    import("./production-child-runtime.js"), import("../../queue/subagent-pause-dispatch.js"),
  ])
  const requests: HarnessModelRequest[] = []
  const profile: ModelCapabilityProfile = {
    provider: "fixture", model: "sponsorship-review-deterministic", nativeTools: true, structuredOutput: true, streaming: true,
    continuationCursor: false, supportsParallelTools: false, supportsStreamingToolArgs: false, supportsReasoningSummary: false,
    supportsResponseContinuation: false, supportsProviderConversation: false, supportsBackgroundResponse: false,
    maxContextTokens: null, maxOutputTokens: 128, costClass: "low",
  }
  const executor = createProductionChildExecutor({
    pool,
    authorizeUsage: async () => ({ outputReservationRequired: false, maxOutputTokens: null,
      settle: async () => undefined, settleUnknown: async () => undefined }),
    modelRuntimeFactory: ({ task }) => {
      const control = parseNativeVerificationControl(task.expectedOutputSchema)
      const packet = control ? parseNativeVerificationPacket(task.context, control) : null
      if (!control || !packet || task.id !== input.taskId || packet.target.kind !== "sponsorship_source") {
        throw new Error("fixture_sponsorship_packet_unavailable")
      }
      const sourceEvidence = packet.evidence.find(item => {
        if (item.kind !== "saved_job_listing_description_segment") return false
        try {
          const summary = JSON.parse(item.summary) as { quote?: unknown }
          return typeof summary.quote === "string" && summary.quote.includes("Backend Engineer")
            && summary.quote.includes("Ireland") && summary.quote.includes(`sponsorship is ${input.polarity}`)
        } catch { return false }
      })
      if (!sourceEvidence || packet.criteria.length !== 2) throw new Error("fixture_sponsorship_source_segment_unavailable")
      const passingCriterionIndex = input.polarity === "available" ? 0 : 1
      return {
        id: "sponsorship-review-deterministic", profile,
        async *stream(request: HarnessModelRequest) {
          requests.push(request)
          const report = { schemaVersion: NATIVE_VERIFICATION_MODEL_REPORT_SCHEMA,
            criteria: packet.criteria.map((criterion, index) => index === passingCriterionIndex
              ? { criterionId: criterion.criterionId, disposition: "passed", reasonCode: "meets_criterion",
                evidenceReferenceIds: [sourceEvidence.referenceId] }
              : { criterionId: criterion.criterionId, disposition: "failed", reasonCode: "does_not_meet_criterion",
                evidenceReferenceIds: [] }) }
          yield { type: "text_delta", text: JSON.stringify(report) }
          yield { type: "usage", inputTokens: 173, outputTokens: 41, estimatedCostUsd: 0.013 }
          yield { type: "completed", finishReason: "stop" }
        },
      } satisfies ModelAdapter
    },
  })
  const manager = new AgentTreeManager(new PgSubagentTaskStore(pool))
  try {
    const outcome = await runSubagentQueueJob(pool as unknown as PgSubagentPool, manager, executor, {
      taskId: input.taskId, sessionId: input.sessionId, rootTaskId: input.rootTaskId,
      ownerId: `p3-sponsorship-auditor-${randomUUID()}`,
    })
    return { outcome, requests }
  } finally { await manager.shutdown() }
}

async function startFixtureScoutGraph(db: Pool, value: Fixture, scoutCount: 1 | 2 = value.jobIds.length,
  options: Readonly<{ nestedScout?: boolean }> = {}) {
  const turnLease = await claimTurnLease(db, { turnId: value.turnId, sessionId: value.sessionId, ownerId: value.ownerId }, new Date(), 300_000)
  const rootStore = createPgRootTaskStore(db)
  const root = await rootStore.ensure({ lease: turnLease, goal: "Check saved job sponsorship evidence",
    allowedActions: ["agent.wait", "jobs.get", "agent.review_sponsorship"], modelProfileSnapshot: MODEL,
    toolPolicySnapshot: { version: "policy.v1", rules: [] }, budgetSnapshot: { limits: { maxSteps: 12, maxToolCalls: 24 } } })
  const engine = createPgTurnEngineStore(db, undefined, { enableJobSourceProofWrites: true })
  const rootIdentity = executionOwnerFence({ kind: "turn", taskId: root.id, lease: turnLease })
  await engine.appendEvent({ owner: rootIdentity, id: `p3-sponsorship-private-turn-started-${value.suffix}`, itemId: null,
    type: "turn.started", correlationId: value.turnId, causationId: null,
    idempotencyKey: `turn:${value.turnId}:event:turn-started`,
    payload: { goal: "Check saved job sponsorship evidence", taskId: root.id, rootTaskId: root.id } })
  const rootWaitStep = await engine.startStep({ owner: rootIdentity, stepId: `p3-sponsorship-private-root-wait-${value.suffix}`,
    ordinal: 0, attempt: 1, inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: MODEL, now: new Date() })
  const templates = options.nestedScout
    ? templatesForInteractiveScoutDelegation(TASK_GRAPH_TEMPLATES, TASK_GRAPH_TEMPLATES)
    : TASK_GRAPH_TEMPLATES
  if (!templates) throw new Error("Fixture nested Scout template was unavailable")
  const graph = await createPgTaskGraphCommandPort(db).appendAndSchedule({
    scope: { userId: value.userId, sessionId: value.sessionId, turnId: value.turnId, rootTaskId: root.id, parentTaskId: root.id,
      stepId: rootWaitStep.id, turnLeaseOwner: turnLease.ownerId, turnLeaseVersion: turnLease.leaseVersion,
      parentLeaseOwner: root.leaseOwner!, parentAttemptCount: root.attemptCount },
    proposal: { expectedRevision: 0, nodes: value.jobIds.slice(0, scoutCount).map((_, index) => ({
      key: `scout-${index + 1}`, templateId: "scout", goal: `Inspect fixture listing ${index + 1}`,
      successCriteria: ["Return the current saved listing as a structured candidate."], dependsOn: [],
      verification: { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout" as const,
        criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte" as const, minimum: 1 } }] },
    })) },
    templates,
  })
  expect(graph.nodes).toHaveLength(scoutCount)
  return { turnLease, rootStore, root, engine, rootIdentity, rootWaitStep, graph }
}

describeWithDisposablePostgres("private sponsorship context reader with disposable PostgreSQL", () => {
  let pool: Pool | undefined

  beforeAll(async () => {
    if (!databaseUrl) return
    pool = new Pool({ connectionString: databaseUrl, max: 8 })
    await pool.query("SELECT 1")
  })

  afterEach(async () => {
    if (!pool) return
    for (const value of fixtures.splice(0)) {
      await pool.query(`DELETE FROM "agent_outbox" WHERE "aggregateId" = $1`, [value.sessionId])
      await pool.query(`DELETE FROM "User" WHERE "id" = $1`, [value.userId])
    }
  })

  afterAll(async () => { await pool?.end() })

  it.each(["valid", "missing", "foreign_step", "invalid_digest"] as const)("binds the native Scout only to its persisted archived Job (%s)", async mode => {
    const db = pool
    if (!db || !productionChildRuntime) throw new Error("Disposable PostgreSQL fixture was not initialized")
    const value = fixture(), jobId = value.jobIds[0]
    await seed(db, value)
    await db.query('UPDATE "Job" SET "description" = $3 WHERE "id" = $1 AND "userId" = $2', [jobId, value.userId, PRIVATE_REVIEW_DESCRIPTION])
    const { engine, graph, rootWaitStep } = await startFixtureScoutGraph(db, value, 1)
    const tasks = new PgSubagentTaskStore(db, 300_000), ownerId = `native-archive-scout-${value.suffix}`
    const claimed = await tasks.claim({ taskId: graph.nodes[0]!.taskId, sessionId: value.sessionId,
      ownerId, policy: defaultSubagentPolicy(), now: new Date() })
    if (!claimed) throw new Error("Fixture Scout did not acquire a lease")
    const child = subagentLease(claimed, ownerId)
    const callId = `native-archive-job-get-${value.suffix}`
    const profile: ModelCapabilityProfile = {
      provider: "fixture", model: "native-archive-scout", nativeTools: true, structuredOutput: true, streaming: true,
      continuationCursor: false, supportsParallelTools: false, supportsStreamingToolArgs: false, supportsReasoningSummary: false,
      supportsResponseContinuation: false, supportsProviderConversation: false, supportsBackgroundResponse: false,
      maxContextTokens: null, maxOutputTokens: 512, costClass: "low",
    }
    let invocations = 0
    const executor = productionChildRuntime.createProductionChildExecutor({
      pool: db, turnStore: engine,
      authorizeUsage: async () => ({ outputReservationRequired: false, maxOutputTokens: null, settle: async () => undefined, settleUnknown: async () => undefined }),
      jobDiscoveryClient: { async discover() { throw new Error("Fixture only permits the saved Job read") } },
      modelRuntimeFactory: () => ({
        id: "native-archive-scout", profile,
        async *stream(request) {
          invocations += 1
          if (invocations === 1) {
            yield { type: "tool_call_completed", callId, name: "jobs.get", arguments: { jobId } }
            yield { type: "completed", finishReason: "tool_calls" }
            return
          }
          expect(JSON.stringify(request.messages)).not.toContain("PRIVATE-SPONSORSHIP-REVIEW-CANARY")
          const stored = await db.query<{ id: string; byteCount: number; stepStatus: string; attempt: number }>(`SELECT archive."id",
              archive."byteCount", step."status" AS "stepStatus", step."attempt"
            FROM "agent_items" AS item
            JOIN "agent_steps" AS step ON step."id" = item."stepId" AND step."sessionId" = item."sessionId"
              AND step."turnId" = item."turnId" AND step."taskId" = item."taskId"
            JOIN "agent_tool_result_references" AS archive ON archive."id" = item."content"->'output'->>'$ref'
              AND archive."sessionId" = item."sessionId" AND archive."turnId" = item."turnId" AND archive."taskId" = item."taskId"
              AND archive."stepId" = item."stepId" AND archive."toolCallId" = item."content"->>'toolCallId'
            WHERE item."type" = 'tool_result' AND item."status" = 'completed' AND archive."toolCallId" = $1
              AND archive."taskId" = $2 AND archive."sessionId" = $3 AND archive."userId" = $4`,
          [callId, child.id, value.sessionId, value.userId])
          expect(stored.rows).toHaveLength(1)
          const archive = stored.rows[0]!
          expect(archive).toMatchObject({ stepStatus: "completed", attempt: child.attemptCount })
          expect(archive.byteCount).toBeGreaterThan(8 * 1024)
          if (mode === "missing") {
            expect((await db.query('DELETE FROM "agent_tool_result_references" WHERE "id" = $1 AND "userId" = $2', [archive.id, value.userId])).rowCount).toBe(1)
          } else if (mode === "foreign_step") {
            expect((await db.query('UPDATE "agent_tool_result_references" SET "stepId" = $3 WHERE "id" = $1 AND "userId" = $2',
              [archive.id, value.userId, rootWaitStep.id])).rowCount).toBe(1)
          } else if (mode === "invalid_digest") {
            expect((await db.query(`UPDATE "agent_tool_result_references" SET "sanitizedJson" = jsonb_set("sanitizedJson",
              '{job,location}', '"Cork"'::jsonb) WHERE "id" = $1 AND "userId" = $2`, [archive.id, value.userId])).rowCount).toBe(1)
          }
          yield { type: "text_delta", text: JSON.stringify({ schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed",
            candidates: [{ jobId, source: "greenhouse", url: null, evidenceIds: ["fixture-job"] }],
            evidence: [{ id: "fixture-job", kind: "job", ref: jobId, source: "greenhouse" }], summary: "Found one saved Job" }) }
          yield { type: "completed", finishReason: "stop" }
        },
      }),
    })
    const outcome = await executor({ lease: child })
    expect(invocations).toBe(2)
    if (mode !== "valid") {
      expect(outcome).toMatchObject({ status: "failed", failureReason: "invalid_structured_result",
        result: { structuredOutputFailureCategory: "evidence_binding_invalid" } })
      return
    }
    expect(outcome).toMatchObject({ status: "completed", result: { toolCallCount: 1, structuredResult: {
      candidates: [{ jobId, evidenceIds: [`read:job:${jobId}`] }],
    } } })
    expect(JSON.stringify(outcome.result)).not.toContain("PRIVATE-SPONSORSHIP-REVIEW-CANARY")
    expect(await tasks.finish({ taskId: child.id, sessionId: child.sessionId, ownerId: child.ownerId,
      attemptCount: child.attemptCount, status: "completed", result: outcome.result, now: new Date() })).toBe("completed")
    expect(await tasks.get(child.id, child.sessionId)).toMatchObject({ status: "completed", result: {
      taskGraphVerificationReport: { status: "passed", evidenceDigest: expect.stringMatching(/^[a-f0-9]{64}$/) },
    } })
  })
  it("finishes an archived-job Scout only after its same-attempt native child wait is consumed", async () => {
    const db = pool
    if (!db || !productionChildRuntime) throw new Error("Disposable PostgreSQL fixture was not initialized")
    const value = fixture(), jobId = value.jobIds[0]
    await seed(db, value)
    await db.query('UPDATE "Job" SET "description" = $3, "url" = $4 WHERE "id" = $1 AND "userId" = $2',
      [jobId, value.userId, PRIVATE_REVIEW_DESCRIPTION, "https://jobs.example.test/role-1"])
    const { turnLease, rootStore, engine, rootIdentity, rootWaitStep, graph, root } =
      await startFixtureScoutGraph(db, value, 1, { nestedScout: true })
    const parentTaskId = graph.nodes[0]?.taskId
    if (!parentTaskId) throw new Error("Fixture TaskGraph Scout was not scheduled")

    const tasks = new PgSubagentTaskStore(db, 300_000)
    const manager = new AgentTreeManager(tasks)
    const { runSubagentQueueJob } = await import("../../queue/subagent-pause-dispatch.js")
    // Exercise the production outbox publisher with a BullMQ-shaped adapter.
    // Mocking the unused shared Redis clients keeps this PostgreSQL-only witness
    // from opening or leaking Redis connections; no BullMQ delivery is claimed.
    const queueRuntime = await (async () => {
      vi.doMock("../../redis.js", () => ({
        redisConnection: { disconnect: () => undefined },
        redisCommandConnection: { disconnect: () => undefined },
        closeSharedRedisConnections: async () => undefined,
      }))
      try { return await import("../../queue/subagent-queue.js") }
      finally { vi.doUnmock("../../redis.js") }
    })()
    const runPublishedTask = async (expectedTaskId: string) => {
      const queued: Array<{ name: string; payload: SubagentJobPayload; options?: { jobId?: string; attempts?: number; delay?: number } }> = []
      const queueAdapter = { async add(name: string, payload: SubagentJobPayload,
        options?: { jobId?: string; attempts?: number; delay?: number }) { queued.push({ name, payload, options }) } }
      expect(await queueRuntime.dispatchPendingSubagentOutbox(db as unknown as PgSubagentPool,
        queueAdapter, 10, value.sessionId)).toBe(1)
      expect(queued.length === 1 && queued[0]?.name === "subagent" && queued[0]?.payload.taskId === expectedTaskId
        && queued[0]?.payload.sessionId === value.sessionId && queued[0]?.payload.rootTaskId === root.id).toBe(true)
      const job = queued[0]
      if (!job) throw new Error("Production subagent dispatcher did not yield one fixture job")
      const dispatchIdentity = parseSubagentDispatchJobId(job.options?.jobId, expectedTaskId)
      expect(dispatchIdentity !== null).toBe(true)
      if (!dispatchIdentity) throw new Error("Production subagent dispatcher job ID was invalid")
      const published = await db.query<{ status: string; attemptCount: number; leaseOwner: string | null;
        leaseExpiresAt: Date | null; dispatchAttemptCount: number; publishedAt: Date | null; payload: unknown }>(`SELECT task."status",
          task."attemptCount", task."leaseOwner", task."leaseExpiresAt", dispatch."attemptCount" AS "dispatchAttemptCount",
          dispatch."publishedAt", dispatch."payload"
        FROM "sub_agent_tasks" AS task
        JOIN "agent_outbox" AS dispatch ON dispatch."aggregateId" = task."sessionId"
          AND dispatch."topic" = 'agent.subagent.dispatch' AND dispatch."idempotencyKey" = 'subagent-dispatch:' || task."id"
        WHERE task."id" = $1 AND task."sessionId" = $2 LIMIT 2`, [expectedTaskId, value.sessionId])
      const row = published.rows[0]
      const durablePayload = row ? parseSubagentJobPayload(row.payload) : null
      expect(published.rows.length === 1 && row?.status === "queued" && row.leaseOwner === null && row.leaseExpiresAt === null
        && row.publishedAt instanceof Date && Number.isSafeInteger(row.dispatchAttemptCount)
        && row.dispatchAttemptCount === dispatchIdentity.generation + 1 && durablePayload?.taskId === job.payload.taskId
        && durablePayload.sessionId === job.payload.sessionId && durablePayload.rootTaskId === job.payload.rootTaskId
        && durablePayload.ownerId === job.payload.ownerId).toBe(true)
      const claimCapacity = await db.query<{ runningLeaseCount: number; maxConcurrency: number; rootStatus: string; rootLeaseLive: boolean }>(`SELECT
          (SELECT COUNT(*)::int FROM "sub_agent_tasks" AS active WHERE active."sessionId" = parent."sessionId"
            AND active."status" = 'running' AND active."leaseExpiresAt" > clock_timestamp()) AS "runningLeaseCount",
          COALESCE(NULLIF(parent."budgetSnapshot"->'subagentPolicy'->>'maxConcurrency', '')::int, 4) AS "maxConcurrency",
          root."status" AS "rootStatus", (root."leaseOwner" IS NOT NULL AND root."leaseExpiresAt" > clock_timestamp()) AS "rootLeaseLive"
        FROM "sub_agent_tasks" AS parent
        JOIN "sub_agent_tasks" AS root ON root."id" = parent."rootTaskId" AND root."sessionId" = parent."sessionId"
          AND root."turnId" = parent."turnId"
        WHERE parent."id" = $1 AND parent."sessionId" = $2 AND parent."turnId" = $3 AND parent."rootTaskId" = $4
        LIMIT 2`, [expectedTaskId, value.sessionId, value.turnId, root.id])
      expect(claimCapacity.rows).toEqual([{ runningLeaseCount: 1, maxConcurrency: 4, rootStatus: "running", rootLeaseLive: true }])
      return runSubagentQueueJob(db as unknown as PgSubagentPool, manager, executor, job.payload, dispatchIdentity)
    }
    const waitKey = `p3-sponsorship-scout-wait:${value.suffix}`
    const jobGetCallId = `p3-sponsorship-scout-archive:${value.suffix}`
    let targetTaskId: string | undefined
    let parentInvocations = 0
    let nestedInvocations = 0
    const profile: ModelCapabilityProfile = {
      provider: "fixture", model: "archived-scout-wait-deterministic", nativeTools: true, structuredOutput: true, streaming: true,
      continuationCursor: false, supportsParallelTools: false, supportsStreamingToolArgs: false, supportsReasoningSummary: false,
      supportsResponseContinuation: false, supportsProviderConversation: false, supportsBackgroundResponse: false,
      maxContextTokens: null, maxOutputTokens: 512, costClass: "low",
    }
    const jobDiscoveryClient: JobDiscoveryClient = {
      async discover(request) {
        const evidenceId = `fixture-discovery-${value.suffix}`
        return {
          jobs: [{ id: jobId, title: "Backend Engineer", company: "Fixture Employer 1", location: "Dublin",
            url: "https://jobs.example.test/role-1", description: "Fixture listing", fullDescription: "Fixture listing details",
            salary: null, logo: null, source: "greenhouse", evidenceRefs: [evidenceId] }],
          evidence: [{ evidenceId, jobId, kind: "source" as const, source: "greenhouse",
            url: "https://jobs.example.test/role-1", summary: "Saved fixture listing" }],
          nextCursor: null,
          usage: { ledgerKey: `private-archive-wait:${request.toolCallId}`, toolName: "jobs.discover", toolVersion: "1",
            toolCallId: request.toolCallId, sessionId: request.sessionId, turnId: request.turnId, stepId: request.stepId,
            requests: 1, jobsProcessed: 1, jobsSucceeded: 1, jobsFailed: 0, providerFailures: 0, aiCalls: 0,
            providers: ["greenhouse"], estimatedCostUsd: 0, durationMs: 1 },
        }
      },
    }
    const finalScoutText = (evidenceId: string) => JSON.stringify({
      schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed",
      candidates: [{ jobId, source: "greenhouse", url: "https://jobs.example.test/role-1", evidenceIds: [evidenceId] }],
      evidence: [{ id: evidenceId, kind: "job", ref: jobId, source: "greenhouse" }],
      summary: "Read one saved fixture listing.",
    })
    const executor = productionChildRuntime.createProductionChildExecutor({
      pool: db, turnStore: engine, subagentManager: () => manager, jobDiscoveryClient,
      authorizeUsage: async () => ({ outputReservationRequired: false, maxOutputTokens: null,
        settle: async () => undefined, settleUnknown: async () => undefined }),
      modelRuntimeFactory: ({ task }) => ({
        id: task.id === parentTaskId ? "archived-scout-wait-parent" : "archived-scout-wait-nested",
        profile,
        async *stream(request) {
          if (task.id === parentTaskId) {
            parentInvocations += 1
            if (parentInvocations === 1) {
              expect(JSON.stringify(request.tools)).toContain('"name":"jobs.discover"')
              yield { type: "tool_call_completed", callId: `p3-sponsorship-parent-discover:${value.suffix}`,
                name: "jobs.discover", arguments: { targetRoles: ["Backend Engineer"], targetLocations: ["Dublin"], source: "greenhouse", pageSize: 2 } }
              yield { type: "completed", finishReason: "tool_calls" }
              return
            }
            if (parentInvocations === 2) {
              expect(JSON.stringify(request.tools)).toContain('"name":"scout.delegate"')
              yield { type: "tool_call_completed", callId: `p3-sponsorship-parent-delegate:${value.suffix}`,
                name: "scout.delegate", arguments: { goal: "Read the saved fixture listing", sourceSlice: ["greenhouse"] } }
              yield { type: "completed", finishReason: "tool_calls" }
              return
            }
            if (parentInvocations === 3) {
              expect(JSON.stringify(request.tools)).toContain('"name":"jobs.get"')
              expect(JSON.stringify(request.tools)).toContain('"name":"wait_subagents"')
              const targetRows = await db.query<{ id: string }>(`SELECT task."id" FROM "sub_agent_tasks" AS task
                JOIN "agent_sessions" AS session ON session."id" = task."sessionId"
                JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId"
                WHERE task."sessionId" = $1 AND task."turnId" = $2 AND task."rootTaskId" = $3 AND task."parentTaskId" = $4
                  AND task."depth" = 2 AND task."role" = 'scout' AND task."taskType" = 'job_discovery'
                  AND task."status" = 'queued' AND session."userId" = $5 AND turn."userId" = $5 AND turn."rootTaskId" = $3`,
              [value.sessionId, value.turnId, root.id, parentTaskId, value.userId])
              if (targetRows.rows.length !== 1) throw new Error("Fixture nested Scout was not durably delegated")
              targetTaskId = targetRows.rows[0]!.id
              yield { type: "tool_call_completed", callId: jobGetCallId, name: "jobs.get", arguments: { jobId } }
              yield { type: "tool_call_completed", callId: `p3-sponsorship-parent-wait:${value.suffix}`,
                name: "wait_subagents", arguments: { idempotencyKey: waitKey, taskIds: [targetTaskId], mode: "all", timeoutMs: 30_000 } }
              yield { type: "completed", finishReason: "tool_calls" }
              return
            }
            if (parentInvocations === 4) {
              expect(JSON.stringify(request.messages)).not.toContain("PRIVATE-SPONSORSHIP-REVIEW-CANARY")
              yield { type: "text_delta", text: finalScoutText("fixture-archived-job") }
              yield { type: "usage", inputTokens: 23, outputTokens: 11, estimatedCostUsd: 0 }
              yield { type: "completed", finishReason: "stop" }
              return
            }
            throw new Error("Fixture parent Scout invocation sequence was invalid")
          }
          if (task.parentTaskId !== parentTaskId || task.depth !== 2) throw new Error("Fixture executor received an unrelated task")
          nestedInvocations += 1
          if (nestedInvocations === 1) {
            expect(JSON.stringify(request.tools)).toContain('"name":"jobs.discover"')
            yield { type: "tool_call_completed", callId: `p3-sponsorship-nested-discover:${value.suffix}`,
              name: "jobs.discover", arguments: { targetRoles: ["Backend Engineer"], targetLocations: ["Dublin"], source: "greenhouse", pageSize: 2 } }
            yield { type: "completed", finishReason: "tool_calls" }
            return
          }
          if (nestedInvocations === 2) {
            yield { type: "text_delta", text: finalScoutText(`fixture-discovery-${value.suffix}`) }
            yield { type: "usage", inputTokens: 19, outputTokens: 9, estimatedCostUsd: 0 }
            yield { type: "completed", finishReason: "stop" }
            return
          }
          throw new Error("Fixture nested Scout invocation sequence was invalid")
        },
      }),
    })

    try {
      const firstParentRun = await runPublishedTask(parentTaskId)
      expect(firstParentRun.status).toBe("waiting")
      expect(targetTaskId).toBeTruthy()
      const waitingParent = await tasks.get(parentTaskId, value.sessionId)
      expect(waitingParent).toMatchObject({ status: "waiting", rootTaskId: root.id, parentTaskId: root.id,
        depth: 1, role: "scout", taskType: "job_discovery" })
      if (!waitingParent) throw new Error("Fixture Scout parent wait was not persisted")
      expect(waitingParent.attemptCount).toBeGreaterThan(0)

      const nestedRun = await runPublishedTask(targetTaskId!)
      expect(nestedRun.status).toBe("completed")
      const nestedTask = await tasks.get(targetTaskId!, value.sessionId)
      expect(nestedTask).toMatchObject({ status: "completed", rootTaskId: root.id, parentTaskId, depth: 2,
        role: "scout", taskType: "job_discovery" })
      if (!nestedTask) throw new Error("Fixture nested Scout completion was not persisted")
      expect(nestedTask.attemptCount).toBeGreaterThan(0)
      const resolved = await reconcileDurableWaits(db, { ownerId: `p3-sponsorship-wait-resolver-${value.suffix}`, now: new Date() })
      // This report counts only root-parent waits. The child scanner runs after
      // that transaction and its result is intentionally not folded into it.
      expect(resolved).toEqual({ scanned: 1, resolved: 0, woken: 0 })
      const readyChildWait = await db.query<{ status: string; targetTaskIds: unknown; matchedTaskIds: unknown;
        suspendedAt: Date | null; resolvedAt: Date | null; consumedAt: Date | null; parentTaskId: string;
        parentStatus: string; parentAttempt: number; stepId: string; stepStatus: string; stepAttempt: number;
        targetTaskId: string; targetStatus: string; targetAttempt: number; targetParentTaskId: string;
        targetRootTaskId: string; targetRole: string; targetTaskType: string }>(`SELECT wait."status", wait."targetTaskIds", wait."matchedTaskIds",
          wait."suspendedAt", wait."resolvedAt", wait."consumedAt", parent."id" AS "parentTaskId",
          parent."status" AS "parentStatus", parent."attemptCount" AS "parentAttempt", step."id" AS "stepId",
          step."status" AS "stepStatus", step."attempt" AS "stepAttempt", target."id" AS "targetTaskId",
          target."status" AS "targetStatus", target."attemptCount" AS "targetAttempt",
          target."parentTaskId" AS "targetParentTaskId", target."rootTaskId" AS "targetRootTaskId",
          target."role" AS "targetRole", target."taskType" AS "targetTaskType"
        FROM "agent_wait_conditions" AS wait
        JOIN "sub_agent_tasks" AS parent ON parent."id" = wait."parentTaskId" AND parent."sessionId" = wait."sessionId"
          AND parent."turnId" = wait."turnId"
        JOIN "agent_steps" AS step ON step."id" = wait."stepId" AND step."sessionId" = wait."sessionId"
          AND step."turnId" = wait."turnId" AND step."taskId" = parent."id"
        JOIN "sub_agent_tasks" AS target ON target."id" = $6 AND target."sessionId" = parent."sessionId"
          AND target."turnId" = parent."turnId" AND target."rootTaskId" = parent."rootTaskId"
          AND target."parentTaskId" = parent."id"
        JOIN "agent_sessions" AS session ON session."id" = wait."sessionId" AND session."userId" = wait."userId"
        JOIN "agent_turns" AS turn ON turn."id" = wait."turnId" AND turn."sessionId" = wait."sessionId"
          AND turn."userId" = wait."userId" AND turn."rootTaskId" = $7
        WHERE wait."userId" = $1 AND wait."sessionId" = $2 AND wait."turnId" = $3
          AND wait."parentTaskId" = $4 AND wait."idempotencyKey" = $5 AND parent."rootTaskId" = $7
          AND parent."attemptCount" = step."attempt" AND target."attemptCount" = $8
        LIMIT 2`, [value.userId, value.sessionId, value.turnId, parentTaskId, waitKey, targetTaskId, root.id, nestedTask.attemptCount])
      expect(readyChildWait.rows).toHaveLength(1)
      const readyWait = readyChildWait.rows[0]!
      expect(readyWait).toMatchObject({ status: "ready", targetTaskIds: [targetTaskId], matchedTaskIds: [targetTaskId],
        suspendedAt: expect.any(Date), resolvedAt: expect.any(Date), consumedAt: null, parentTaskId,
        parentStatus: "queued", stepStatus: "waiting_for_tool", targetTaskId, targetStatus: "completed",
        targetAttempt: nestedTask.attemptCount, targetParentTaskId: parentTaskId, targetRootTaskId: root.id,
        targetRole: "scout", targetTaskType: "job_discovery" })
      expect(readyWait.stepAttempt).toBe(readyWait.parentAttempt)
      expect(readyWait.parentAttempt).toBe(waitingParent.attemptCount)

      const resumedParentRun = await runPublishedTask(parentTaskId)
      expect(resumedParentRun.status).toBe("completed")
      expect(parentInvocations).toBe(4)
      expect(nestedInvocations).toBe(2)
      const completedParent = await tasks.get(parentTaskId, value.sessionId)
      expect(completedParent).toMatchObject({ status: "completed", failureReason: null, result: {
        status: "completed", structuredResult: { candidates: [{ jobId, evidenceIds: [`read:job:${jobId}`] }] },
        taskGraphVerificationReport: { status: "passed", evidenceDigest: expect.stringMatching(/^[a-f0-9]{64}$/) },
      } })
      expect(JSON.stringify(completedParent?.result)).not.toContain("PRIVATE-SPONSORSHIP-REVIEW-CANARY")

      const waitRows = await db.query<{ status: string; targetTaskIds: unknown; matchedTaskIds: unknown; suspendedAt: Date | null;
        resolvedAt: Date | null; consumedAt: Date | null; stepId: string; stepStatus: string; stepAttempt: number; stepOrdinal: number;
        taskStatus: string; taskAttempt: number; nextStepId: string | null; nextStepStatus: string | null; nextStepAttempt: number | null;
        waitCallCount: number; waitResultCount: number }>(`SELECT wait."status", wait."targetTaskIds", wait."matchedTaskIds", wait."suspendedAt",
          wait."resolvedAt", wait."consumedAt", step."id" AS "stepId", step."status" AS "stepStatus",
          step."attempt" AS "stepAttempt", step."ordinal" AS "stepOrdinal", task."status" AS "taskStatus",
          task."attemptCount" AS "taskAttempt", next."id" AS "nextStepId", next."status" AS "nextStepStatus",
          next."attempt" AS "nextStepAttempt",
          (SELECT COUNT(*)::int FROM "agent_items" AS call WHERE call."sessionId" = wait."sessionId" AND call."turnId" = wait."turnId"
            AND call."taskId" = wait."parentTaskId" AND call."stepId" = wait."stepId" AND call."type" = 'tool_call'
            AND call."content"->>'toolName' = 'wait_subagents' AND call."content"->'input'->>'idempotencyKey' = wait."idempotencyKey") AS "waitCallCount",
          (SELECT COUNT(*)::int FROM "agent_items" AS result JOIN "agent_items" AS call
            ON call."sessionId" = result."sessionId" AND call."turnId" = result."turnId" AND call."taskId" = result."taskId"
              AND call."stepId" = result."stepId" AND call."type" = 'tool_call' AND call."content"->>'toolName' = 'wait_subagents'
              AND call."content"->'input'->>'idempotencyKey' = wait."idempotencyKey"
            WHERE result."sessionId" = wait."sessionId" AND result."turnId" = wait."turnId"
              AND result."taskId" = wait."parentTaskId" AND result."stepId" = wait."stepId"
              AND result."type" = 'tool_result' AND result."content"->>'toolCallId' = call."content"->>'toolCallId') AS "waitResultCount"
        FROM "agent_wait_conditions" AS wait
        JOIN "sub_agent_tasks" AS task ON task."id" = wait."parentTaskId" AND task."sessionId" = wait."sessionId" AND task."turnId" = wait."turnId"
        JOIN "agent_steps" AS step ON step."id" = wait."stepId" AND step."sessionId" = wait."sessionId"
          AND step."turnId" = wait."turnId" AND step."taskId" = wait."parentTaskId"
        LEFT JOIN LATERAL (SELECT nextStep."id", nextStep."status", nextStep."attempt" FROM "agent_steps" AS nextStep
          WHERE nextStep."sessionId" = step."sessionId" AND nextStep."turnId" = step."turnId"
            AND nextStep."taskId" = step."taskId" AND nextStep."attempt" = step."attempt" AND nextStep."ordinal" > step."ordinal"
          ORDER BY nextStep."ordinal" LIMIT 1) AS next ON true
        JOIN "agent_sessions" AS session ON session."id" = task."sessionId"
        JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId"
        WHERE wait."userId" = $1 AND wait."sessionId" = $2 AND wait."turnId" = $3 AND wait."parentTaskId" = $4
          AND wait."idempotencyKey" = $5 AND task."rootTaskId" = $6 AND task."attemptCount" = $7
          AND session."userId" = $1 AND turn."userId" = $1 AND turn."rootTaskId" = $6
        LIMIT 2`, [value.userId, value.sessionId, value.turnId, parentTaskId, waitKey, root.id, completedParent!.attemptCount])
      expect(waitRows.rows).toHaveLength(1)
      expect(waitRows.rows[0]).toMatchObject({ status: "ready", targetTaskIds: [targetTaskId], matchedTaskIds: [targetTaskId],
        suspendedAt: expect.any(Date), resolvedAt: expect.any(Date), consumedAt: expect.any(Date),
        stepStatus: "waiting_for_tool", stepAttempt: completedParent!.attemptCount,
        taskStatus: "completed", taskAttempt: completedParent!.attemptCount, nextStepId: expect.any(String),
        nextStepStatus: "completed", nextStepAttempt: completedParent!.attemptCount, waitCallCount: 1, waitResultCount: 1 })

      const archivedRows = await db.query<{ stepId: string; stepStatus: string; stepAttempt: number; archiveId: string; byteCount: number }>(
        `SELECT step."id" AS "stepId", step."status" AS "stepStatus", step."attempt" AS "stepAttempt",
            archive."id" AS "archiveId", archive."byteCount"
         FROM "agent_items" AS call JOIN "agent_items" AS result ON result."sessionId" = call."sessionId"
           AND result."turnId" = call."turnId" AND result."taskId" = call."taskId" AND result."stepId" = call."stepId"
           AND result."type" = 'tool_result' AND result."status" = 'completed'
           AND result."content"->>'toolCallId' = call."content"->>'toolCallId'
         JOIN "agent_steps" AS step ON step."id" = call."stepId" AND step."sessionId" = call."sessionId"
           AND step."turnId" = call."turnId" AND step."taskId" = call."taskId"
         JOIN "agent_tool_result_references" AS archive ON archive."id" = result."content"->'output'->>'$ref'
           AND archive."userId" = $1 AND archive."sessionId" = call."sessionId" AND archive."turnId" = call."turnId"
           AND archive."taskId" = call."taskId" AND archive."stepId" = call."stepId"
           AND archive."toolCallId" = call."content"->>'toolCallId'
         JOIN "agent_sessions" AS session ON session."id" = call."sessionId"
         JOIN "agent_turns" AS turn ON turn."id" = call."turnId" AND turn."sessionId" = call."sessionId"
         WHERE call."sessionId" = $2 AND call."turnId" = $3 AND call."taskId" = $4 AND call."type" = 'tool_call'
           AND call."content"->>'toolCallId' = $5 AND call."content"->>'toolName' = 'jobs.get'
           AND call."content"->'input'->>'jobId' = $6 AND session."userId" = $1 AND turn."userId" = $1
           AND turn."rootTaskId" = $7
         LIMIT 2`, [value.userId, value.sessionId, value.turnId, parentTaskId, jobGetCallId, jobId, root.id])
      expect(archivedRows.rows).toHaveLength(1)
      const jobGetStepId = archivedRows.rows[0]!.stepId
      expect(waitRows.rows[0]!.stepId).toBe(jobGetStepId)
      expect(archivedRows.rows[0]).toMatchObject({ stepStatus: "waiting_for_tool", stepAttempt: completedParent!.attemptCount })
      expect(archivedRows.rows[0]!.byteCount).toBeGreaterThan(8 * 1024)
      await assertPersistedJobSourceProofFromWait({ pool: db, value, rootTaskId: root.id,
        task: { id: parentTaskId, attemptCount: completedParent!.attemptCount },
        stepId: jobGetStepId, jobId, toolCallId: jobGetCallId })

      const durable = createPgDurableWaitPort(db)
      const lifecycleSink = new InMemoryToolLifecycleSink()
      let currentRootLease = turnLease
      const runtime = createWorkerToolRuntime(db, {
        sink: lifecycleSink,
        resolveOwner: context => {
          if (context.taskId === root.id) return { kind: "turn", taskId: root.id, lease: currentRootLease }
          throw new Error("Fixture lifecycle owner was not found")
        },
      }, makePolicy(), { manager, wait: durable, sponsorshipReviewEnabled: true,
        nativeCoordination: { enabled: true, turnLeaseOwner: turnLease.ownerId,
          turnLeaseVersion: turnLease.leaseVersion, parentLeaseOwner: turnLease.ownerId,
          parentAttemptCount: () => root.attemptCount } })

      const scoutWait = await invokeTool({ identity: rootIdentity, store: engine, router: runtime.router,
        actorRole: "orchestrator", capabilities: ["canManageChildren"], stepId: rootWaitStep.id,
        call: { id: `p3-sponsorship-scout-root-wait:${value.suffix}`, name: "agent.wait", arguments: {
          idempotencyKey: `p3-sponsorship-scout-root-wait-key:${value.suffix}`,
          taskIds: [parentTaskId], mode: "all", timeoutMs: 30_000,
        } } }) as { status: string; matchedTaskIds: string[]; tasks: Array<{ taskId: string; status: string; role: string }> }
      expect(scoutWait).toMatchObject({ status: "ready", matchedTaskIds: [parentTaskId],
        tasks: [{ taskId: parentTaskId, status: "completed", role: "scout" }] })
      expect(JSON.stringify(scoutWait)).not.toContain("PRIVATE-SPONSORSHIP-REVIEW-CANARY")
      await engine.updateStep({ owner: rootIdentity, stepId: rootWaitStep.id, status: "completed", finishReason: "tool_calls",
        errorCode: null, inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0, now: new Date() })

      const reviewStep = await engine.startStep({ owner: rootIdentity, stepId: `p3-sponsorship-nested-review:${value.suffix}`,
        ordinal: 1, attempt: 1, inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: MODEL, now: new Date() })
      const review = await invokeTool({ identity: rootIdentity, store: engine, router: runtime.router,
        actorRole: "orchestrator", capabilities: ["canManageChildren"], stepId: reviewStep.id, ordinal: reviewStep.ordinal,
        call: { id: `p3-sponsorship-nested-review-call:${value.suffix}`, name: "agent.review_sponsorship", arguments: { jobId } } }) as {
          taskId: string; status: string }
      expect(review.status).toBe("queued")
      await engine.updateStep({ owner: rootIdentity, stepId: reviewStep.id, status: "completed", finishReason: "tool_calls",
        errorCode: null, inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0, now: new Date() })

      const auditorWaitStep = await engine.startStep({ owner: rootIdentity, stepId: `p3-sponsorship-nested-review-wait:${value.suffix}`,
        ordinal: reviewStep.ordinal + 1, attempt: 1, inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: MODEL, now: new Date() })
      const auditorWait = await invokeTool({ identity: rootIdentity, store: engine, router: runtime.router,
        actorRole: "orchestrator", capabilities: ["canManageChildren"], stepId: auditorWaitStep.id, ordinal: auditorWaitStep.ordinal,
        call: { id: `p3-sponsorship-nested-review-wait-call:${value.suffix}`, name: "agent.wait", arguments: {
          idempotencyKey: `p3-sponsorship-nested-review-wait-key:${value.suffix}`,
          taskIds: [review.taskId], mode: "all", timeoutMs: 30_000,
        } } }) as { waitId: string; status: string }
      expect(auditorWait.status).toBe("waiting")
      await engine.updateStep({ owner: rootIdentity, stepId: auditorWaitStep.id, status: "waiting_for_tool", finishReason: "tool_calls",
        errorCode: null, inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0, now: new Date() })
      const auditorHandoff = await durable.suspendAndRelease({ lease: currentRootLease, waitId: auditorWait.waitId, now: new Date() })
      expect(auditorHandoff).toMatchObject({ handoff: "suspended", waitStatus: "waiting" })

      const executed = await executeSponsorshipAuditor(db, { taskId: review.taskId, sessionId: value.sessionId,
        rootTaskId: root.id, polarity: "available" })
      expect(executed.outcome.status).toBe("completed")
      expect(executed.requests).toHaveLength(1)
      expect(executed.requests[0]?.tools).toEqual([])
      expect(JSON.stringify(executed.requests[0]?.messages)).toContain("PRIVATE-SPONSORSHIP-REVIEW-CANARY")
      const reviewerRows = await db.query<{ status: string; failureReason: string | null; result: unknown;
        qualityGateResult: unknown; context: unknown; expectedOutputSchema: unknown }>(
        `SELECT "status", "failureReason", "result", "qualityGateResult", "context", "expectedOutputSchema"
         FROM "sub_agent_tasks" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $4
           AND "parentTaskId" = $4 AND "role" = 'auditor' AND "taskType" = 'native_verification'`,
        [review.taskId, value.sessionId, value.turnId, root.id])
      expect(reviewerRows.rows).toHaveLength(1)
      const reviewerRow = reviewerRows.rows[0]!
      expect(reviewerRow).toMatchObject({ status: "completed", failureReason: null, result: { status: "completed", toolCallCount: 0 } })
      expect(reviewerRow.qualityGateResult).toMatchObject({ disposition: "failed" })
      const reviewerControl = parseNativeVerificationControl(reviewerRow.expectedOutputSchema)
      expect(reviewerControl?.target).toMatchObject({ kind: "sponsorship_source", jobId,
        scoutTaskId: parentTaskId, scoutAttempt: completedParent!.attemptCount })
      if (reviewerControl?.target.kind !== "sponsorship_source" || completedParent?.result == null) {
        throw new Error("Fixture reviewer was not bound to the completed nested Scout result")
      }
      expect(reviewerControl.target.scoutResultDigest).toBe(`sha256:${digestNativeVerificationValue(completedParent.result)}`)
      const reviewerPacket = reviewerControl ? parseNativeVerificationPacket(reviewerRow.context, reviewerControl) : null
      expect(reviewerPacket?.target.kind).toBe("sponsorship_source")
      expect(reviewerPacket?.evidence.some(item => item.kind === "saved_job_listing_description_segment")).toBe(true)
      expect(JSON.stringify({ result: reviewerRow.result, quality: reviewerRow.qualityGateResult })).not.toContain("PRIVATE-SPONSORSHIP-REVIEW-CANARY")
      const publicReviewRows = await db.query<{ type: string; payload: unknown }>(`SELECT "type", "payload" FROM "agent_events"
        WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" IN ($3, $4)`, [value.sessionId, value.turnId, root.id, review.taskId])
      const publicReviewOutbox = await db.query<{ payload: unknown }>(`SELECT outbox."payload" FROM "agent_outbox" AS outbox
        JOIN "agent_events" AS event ON event."id" = outbox."payload"->>'eventId'
        WHERE outbox."aggregateId" = $1 AND event."turnId" = $2 AND event."taskId" IN ($3, $4)` ,
        [value.sessionId, value.turnId, root.id, review.taskId])
      expect(JSON.stringify({ events: publicReviewRows.rows, outbox: publicReviewOutbox.rows }))
        .not.toContain("PRIVATE-SPONSORSHIP-REVIEW-CANARY")

      const auditorResolver = await reconcileDurableWaits(db, { ownerId: `p3-sponsorship-nested-review-resolver:${value.suffix}`, now: new Date() })
      expect(auditorResolver).toMatchObject({ resolved: 1, woken: 1 })
      currentRootLease = await claimTurnLease(db, { turnId: value.turnId, sessionId: value.sessionId,
        ownerId: `p3-sponsorship-nested-review-resume:${value.suffix}` }, new Date(), 300_000)
      const resumedRoot = await rootStore.ensure({ lease: currentRootLease, goal: "Check saved job sponsorship evidence",
        allowedActions: ["agent.wait", "jobs.get", "agent.review_sponsorship"], modelProfileSnapshot: MODEL,
        toolPolicySnapshot: { version: "policy.v1", rules: [] }, budgetSnapshot: { limits: { maxSteps: 12, maxToolCalls: 24 } } })
      expect(resumedRoot.id).toBe(root.id)
      const resumedIdentity = executionOwnerFence({ kind: "turn", taskId: root.id, lease: currentRootLease })
      const restored = await loadCanonicalTurnState(db, currentRootLease, new Date(), { consumeWaitOutcomes: true })
      expect(restored.snapshot.toolObservations.filter(item => item.id === `wait-result:${auditorWait.waitId}`)).toHaveLength(1)
      const currentRootRows = await db.query<{ parentTaskId: string | null; attemptCount: number }>(
        `SELECT "parentTaskId", "attemptCount" FROM "sub_agent_tasks"
         WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $1`,
        [root.id, value.sessionId, value.turnId])
      expect(currentRootRows.rows).toHaveLength(1)
      const currentRootAttempt = Number(currentRootRows.rows[0]?.attemptCount)
      expect(currentRootRows.rows[0]?.parentTaskId).toBeNull()
      const privateReviewStep = await engine.startStep({ owner: resumedIdentity, stepId: `p3-sponsorship-nested-private-review:${value.suffix}`,
        ordinal: auditorWaitStep.ordinal + 1, attempt: 1, inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: MODEL, now: new Date() })
      const privateContext = await readPrivateSponsorshipContext(db, { userId: value.userId, sessionId: value.sessionId,
        turnId: value.turnId, taskId: root.id, rootTaskId: root.id, rootAttemptCount: currentRootAttempt,
        turnLeaseOwner: currentRootLease.ownerId, turnLeaseVersion: currentRootLease.leaseVersion, stepId: privateReviewStep.id },
      restored.snapshot.toolObservations)
      expect(privateContext).toHaveLength(1)
      expect(privateContext?.[0]).toMatchObject({ jobId, observation: {
        status: "explicit", claim: { kind: "work_visa_sponsorship", polarity: "available", countryCode: "IE" },
        citation: { sourceRef: "saved_job_listing.description", quote: expect.stringContaining("Backend Engineer") },
        sourceContext: { sourceUrl: "https://jobs.example.test/role-1", trustBoundary: "untrusted_saved_job_listing",
          descriptionExcerpt: expect.stringContaining("PRIVATE-SPONSORSHIP-REVIEW-CANARY") },
      } })
      const finalScope = { userId: value.userId, sessionId: value.sessionId, turnId: value.turnId, rootTaskId: root.id,
        parentTaskId: root.id, stepId: privateReviewStep.id, turnLeaseOwner: currentRootLease.ownerId,
        turnLeaseVersion: currentRootLease.leaseVersion, parentLeaseOwner: currentRootLease.ownerId,
        parentAttemptCount: currentRootAttempt }
      const finalClient = await db.connect()
      const tracedSql: string[] = []
      let graphBinding: TaskGraphFinalSummaryBinding | undefined
      let candidateBinding: Awaited<ReturnType<typeof readSponsorshipFinalAnswerWithClient>> | undefined
      try {
        await finalClient.query("BEGIN")
        await finalClient.query("SELECT set_config('app.user_id', $1, true)", [value.userId])
        const graphGate = await checkTaskGraphTerminalVerification(finalClient, currentRootLease, root.id, true, true)
        if (!graphGate.ok) throw new Error("Fixture final answer TaskGraph verification failed")
        graphBinding = graphGate[TASK_GRAPH_FINAL_SUMMARY_BINDING]
        if (!graphBinding) throw new Error("Fixture final answer requires the production TaskGraph completion binding")
        const traced = { query: (sql: string, values?: readonly unknown[]) => {
          tracedSql.push(sql)
          return finalClient.query(sql, values as never)
        } }
        candidateBinding = await readSponsorshipFinalAnswerWithClient(traced as never, { scope: finalScope,
          rootAttemptCount: currentRootAttempt, targetCountryCode: "IE", graphBinding, expectedStepStatus: "streaming" })
        expect(candidateBinding?.outcomes).toHaveLength(1)
        expect(candidateBinding?.outcomes[0]).toMatchObject({ jobId, status: "explicit", polarity: "available",
          reviewerTaskId: review.taskId })
        const rootLockIndex = tracedSql.findIndex(sql => sql.includes('task."leaseOwner" = $6') && sql.includes("FOR UPDATE OF task"))
        const reviewerLockIndex = tracedSql.findIndex(sql => sql.includes('task."role" = \'auditor\'') && sql.includes("FOR UPDATE OF task"))
        const sourceTaskLockIndex = tracedSql.findIndex(sql => sql.includes('task."role" = \'scout\'') && sql.includes("FOR SHARE OF task"))
        const jobLockIndex = tracedSql.findIndex(sql => sql.includes('FROM "Job"') && sql.includes("FOR SHARE"))
        expect(rootLockIndex).toBeGreaterThanOrEqual(0)
        expect(reviewerLockIndex).toBeGreaterThan(rootLockIndex)
        expect(sourceTaskLockIndex).toBeGreaterThan(reviewerLockIndex)
        expect(jobLockIndex).toBeGreaterThan(sourceTaskLockIndex)

        const competing = await db.connect()
        let lockError: unknown
        try {
          await competing.query("BEGIN")
          await competing.query("SET LOCAL lock_timeout = '150ms'")
          await competing.query(`UPDATE "Job" SET "description" = "description" WHERE "id" = $1 AND "userId" = $2`, [jobId, value.userId])
        } catch (error) { lockError = error }
        finally {
          await competing.query("ROLLBACK").catch(() => undefined)
          competing.release()
        }
        expect((lockError as { code?: unknown } | undefined)?.code).toBe("55P03")
        await finalClient.query("COMMIT")
      } catch (error) {
        await finalClient.query("ROLLBACK").catch(() => undefined)
        throw error
      } finally { finalClient.release() }
      if (!graphBinding) throw new Error("Fixture final answer TaskGraph binding was not retained")
      const reviewedFinalBinding = bindSponsorshipFinalAnswer(graphBinding, candidateBinding)
      expect(reviewedFinalBinding).not.toBeNull()
      if (!reviewedFinalBinding) throw new Error("Fixture could not bind the same Scout review to its current graph")

      await db.query(`UPDATE "Job" SET "description" = 'Listing changed after the nested Scout review completed.', "updatedAt" = CURRENT_TIMESTAMP
        WHERE "id" = $1 AND "userId" = $2`, [jobId, value.userId])
      const afterDrift = await readPrivateSponsorshipContext(db, { userId: value.userId, sessionId: value.sessionId,
        turnId: value.turnId, taskId: root.id, rootTaskId: root.id, rootAttemptCount: currentRootAttempt,
        turnLeaseOwner: currentRootLease.ownerId, turnLeaseVersion: currentRootLease.leaseVersion, stepId: privateReviewStep.id },
      restored.snapshot.toolObservations)
      expect(afterDrift).toBeUndefined()
      expect(JSON.stringify(afterDrift ?? [])).not.toContain("PRIVATE-SPONSORSHIP-REVIEW-CANARY")
      const rootCounts = await db.query<{ stepCount: number; toolCallCount: number }>(`SELECT
        (SELECT COUNT(*)::int FROM "agent_steps" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3) AS "stepCount",
        (SELECT COUNT(*)::int FROM "agent_items" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "type" = 'tool_call') AS "toolCallCount"`,
        [value.sessionId, value.turnId, root.id])
      expect(rootCounts.rows).toEqual([{ stepCount: 4, toolCallCount: 3 }])
      const staleTerminal = await commitGroundedFinalAnswer({ pool: db, engine, identity: resumedIdentity,
        lease: currentRootLease, scope: finalScope, rootAttemptCount: currentRootAttempt,
        stepId: privateReviewStep.id, stepCount: rootCounts.rows[0]!.stepCount, toolCallCount: rootCounts.rows[0]!.toolCallCount,
        binding: reviewedFinalBinding, nativeVerificationPassed: true, expectSourceDriftBlocked: true })
      expect(staleTerminal.committed).toBe(false)
      expect(staleTerminal.terminalAnswerRead).toBe(true)
      expect(staleTerminal.terminalAnswerAvailable).toBe(false)
      expect(staleTerminal.response).toContain("listing explicitly states that work visa sponsorship is available")
      expect(staleTerminal.response).toContain("Selected sponsorship country: Ireland")
      expect(staleTerminal.response).not.toContain("in Ireland")
      expect(staleTerminal.response).toContain("listing text at review time, not employer policy or a guarantee")
      expect(staleTerminal.response).not.toContain("PRIVATE-SPONSORSHIP-REVIEW-CANARY")
      const afterRejectedCommit = await db.query<{ status: string; finalResponse: string | null }>(
        `SELECT "status", "finalResponse" FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3`,
        [value.turnId, value.sessionId, value.userId])
      expect(afterRejectedCommit.rows).toEqual([{ status: "in_progress", finalResponse: null }])
      const rejectedFinalItem = await db.query(`SELECT 1 FROM "agent_items" WHERE "id" = $1 AND "sessionId" = $2`,
        [staleTerminal.finalItemId, value.sessionId])
      expect(rejectedFinalItem.rows).toHaveLength(0)
    } finally {
      await manager.shutdown()
    }
  })

  it.each(["all", "canary", "exact-available", "exact-unavailable"] as const)(
    "rebinds a consumed async %s wait to current same-owner source and keeps excerpts out of public events", async (scenario: Scenario) => {
    const db = pool
    if (!db) throw new Error("Disposable PostgreSQL fixture was not initialized")
    const value = fixture()
    const mode: WaitMode = scenario === "all" ? "all" : "any"
    const privateReviewDescription = scenario === "canary"
      ? `For this Backend Engineer role in Ireland, work visa sponsorship is available. PRIVATE-SPONSORSHIP-REVIEW-CANARY. ${"Additional listing details. ".repeat(285)}`
      : scenario === "exact-available"
        ? "For this Backend Engineer role in Ireland, work visa sponsorship is available."
        : scenario === "exact-unavailable"
          ? "For this Backend Engineer role in Ireland, work visa sponsorship is unavailable."
          : ""
    if (scenario === "canary") expect(Buffer.byteLength(privateReviewDescription, "utf8")).toBeLessThanOrEqual(8 * 1024)
    await seed(db, value)
    if (scenario !== "all") {
      await db.query(`UPDATE "agent_turns" SET "input" = $2::jsonb WHERE "id" = $1`, [value.turnId, JSON.stringify({
        goal: "Check saved job sponsorship evidence", intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
        sponsorshipTargetCountry: { schemaVersion: OBJECTIVE_SPONSORSHIP_TARGET_COUNTRY_SCHEMA_VERSION, countryCode: "IE" },
      })])
      await db.query(`UPDATE "Job" SET "description" = $3, "url" = $4, "updatedAt" = CURRENT_TIMESTAMP
        WHERE "id" = $1 AND "userId" = $2`, [value.jobIds[0], value.userId, privateReviewDescription,
        "https://jobs.example.test/role-1"])
    }
    const { turnLease, rootStore, root, engine, rootIdentity, rootWaitStep, graph } = await startFixtureScoutGraph(db, value)
    const tasks = new PgSubagentTaskStore(db, 300_000)
    const policy = defaultSubagentPolicy()
    const childLeases: SubagentLease[] = []
    for (let index = 0; index < value.jobIds.length; index += 1) {
      const graphNode = graph.nodes[index]
      if (!graphNode) throw new Error(`Fixture TaskGraph Scout ${index + 1} was not scheduled`)
      const ownerId = `p3-sponsorship-private-child-owner-${value.suffix}-${index}`
      const claimed = await tasks.claim({ taskId: graphNode.taskId, sessionId: value.sessionId, ownerId, policy, now: new Date() })
      if (!claimed) throw new Error(`Fixture Scout ${index + 1} did not acquire a lease`)
      const childLease = subagentLease(claimed, ownerId)
      childLeases.push(childLease)
    }

    const lifecycleSink = new InMemoryToolLifecycleSink()
    let currentRootLease: TurnLease = turnLease
    const childLeaseById = new Map(childLeases.map(lease => [lease.id, lease]))
    const runtime = createWorkerToolRuntime(db, {
      sink: lifecycleSink,
      resolveOwner: context => {
        if (context.taskId === root.id) return { kind: "turn", taskId: root.id, lease: currentRootLease }
        const lease = context.taskId ? childLeaseById.get(context.taskId) : undefined
        if (lease) return { kind: "task", lease }
        throw new Error("Fixture lifecycle owner was not found")
      },
    }, makePolicy(), { manager: new AgentTreeManager(tasks), wait: createPgDurableWaitPort(db) })

    // Each child performs a real owner-scoped jobs.get through the production
    // ToolLifecycle capture and the TurnEngineStore's canonical proof writer.
    const scoutEvidenceSteps: Array<{ id: string; taskId: string; ordinal: number }> = []
    for (let index = 0; index < childLeases.length; index += 1) {
      const child = childLeases[index]!
      const identity = executionOwnerFence({ kind: "task", lease: child })
      const stepId = `p3-sponsorship-private-child-step-${value.suffix}-${index}`
      const step = await engine.startStep({ owner: identity, stepId, ordinal: 0, attempt: child.attemptCount,
        inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: MODEL, now: new Date() })
      scoutEvidenceSteps.push({ id: step.id, taskId: child.id, ordinal: step.ordinal })
      let persistedReceipt: PersistedToolExecutionReceipt | undefined
      const output = await invokeTool({ identity, store: engine, router: runtime.router, actorRole: "subagent", capabilities: [], stepId: step.id,
        onResultItemPersisted: receipt => { persistedReceipt = receipt },
        call: { id: `p3-sponsorship-private-jobs-get-${value.suffix}-${index}`, name: "jobs.get", arguments: { jobId: value.jobIds[index] } } }) as unknown
      if (scenario !== "canary" || index !== 0) {
        const inlineOutput = output as { job?: { id?: string; description?: string | null } | null }
        expect(inlineOutput.job?.id).toBe(value.jobIds[index])
        const expectedDescription = index === 0 && scenario.startsWith("exact-")
          ? privateReviewDescription : `${SOURCE_CANARY} listing-${index + 1}`
        expect(inlineOutput.job?.description).toBe(expectedDescription)
      }
      await assertPersistedJobSourceProof({ pool: db, value, rootTaskId: root.id, child, stepId: step.id,
        jobId: value.jobIds[index]!, receipt: persistedReceipt })
      if (scenario === "canary" && index === 0) {
        const receipt = persistedReceipt
        if (!receipt) throw new Error("Fixture jobs.get did not persist its result item identity")
        const storedResultRows = await db.query<{ status: string; revision: number; content: unknown }>(`SELECT "status", "revision", "content"
          FROM "agent_items" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "taskId" = $4 AND "stepId" = $5
            AND "type" = 'tool_result' AND "status" = 'completed' AND "phase" IS NULL AND "revision" = $6`,
        [receipt.resultItem.id, value.sessionId, value.turnId, child.id, step.id, receipt.resultItem.revision])
        expect(storedResultRows.rows).toHaveLength(1)
        expect(storedResultRows.rows[0]).toMatchObject({ status: "completed", revision: receipt.resultItem.revision })
        const storedContent = storedResultRows.rows[0]!.content as { toolCallId?: unknown; output?: unknown; errorCode?: unknown }
        expect(storedContent.toolCallId).toBe(receipt.toolCallId)
        expect(storedContent.errorCode).toBeNull()
        const archive = storedContent.output as { $ref?: unknown; sizeBytes?: unknown; sha256?: unknown } | undefined
        expect(Object.keys(archive ?? {}).sort()).toEqual(["$ref", "sha256", "sizeBytes"])
        expect(typeof archive?.$ref === "string" && Number(archive.sizeBytes) > 8 * 1024
          && typeof archive.sha256 === "string" && /^[a-f0-9]{64}$/.test(archive.sha256)).toBe(true)
        if (typeof archive?.$ref !== "string") throw new Error("Fixture review jobs.get did not archive its result")
        const archiveRows = await db.query<{ userId: string; sessionId: string; turnId: string; stepId: string; taskId: string;
          toolCallId: string; sha256: string; byteCount: number; sanitizedJson: unknown }>(`SELECT "userId", "sessionId", "turnId", "stepId", "taskId",
            "toolCallId", "sha256", "byteCount", "sanitizedJson" FROM "agent_tool_result_references"
          WHERE "id" = $1 AND "userId" = $2 AND "sessionId" = $3 AND "turnId" = $4 AND "stepId" = $5 AND "taskId" = $6 AND "toolCallId" = $7`,
        [archive.$ref, value.userId, value.sessionId, value.turnId, step.id, child.id, receipt.toolCallId])
        expect(archiveRows.rows).toHaveLength(1)
        const archived = archiveRows.rows[0]!
        expect(archived).toMatchObject({ userId: value.userId, sessionId: value.sessionId, turnId: value.turnId,
          stepId: step.id, taskId: child.id, toolCallId: receipt.toolCallId, sha256: archive.sha256 })
        expect(archived.byteCount).toBeGreaterThan(8 * 1024)
        expect(archived.byteCount).toBe(Number(archive.sizeBytes))
        const archivedJob = (archived.sanitizedJson as { job?: { id?: unknown; description?: unknown } }).job
        expect(archivedJob?.id).toBe(value.jobIds[0])
        expect(typeof archivedJob?.description === "string" && archivedJob.description === privateReviewDescription).toBe(true)
      }
      await engine.updateStep({ owner: identity, stepId: step.id, status: "completed", finishReason: "stop", errorCode: null,
        inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, now: new Date() })
    }

    const durable = createPgDurableWaitPort(db)
    const waitIdKey = `p3-sponsorship-private-wait-${value.suffix}`
    let allPartialRaceApplied = false
    const waitPort = {
      wait: async (invocation: Parameters<typeof durable.wait>[0]) => {
        // executeWaitSubagents has already read both children at this point.
        // Completing A here makes the real DB wait store observe a partial
        // matched set while its persisted original tool snapshot still lags.
        if (mode === "all" && !allPartialRaceApplied) {
          allPartialRaceApplied = true
          await finishScout({ tasks, child: childLeases[0]!, jobId: value.jobIds[0], candidateIndex: 0 })
        }
        return durable.wait(invocation)
      },
      cancel: durable.cancel?.bind(durable),
    }
    const waitRuntime = createWorkerToolRuntime(db, {
      sink: lifecycleSink,
      resolveOwner: context => {
        if (context.taskId === root.id) return { kind: "turn", taskId: root.id, lease: currentRootLease }
        const lease = context.taskId ? childLeaseById.get(context.taskId) : undefined
        if (lease) return { kind: "task", lease }
        throw new Error("Fixture lifecycle owner was not found")
      },
    }, makePolicy(), { manager: new AgentTreeManager(tasks), wait: waitPort })
    const rootOptions = toolOptions({ identity: rootIdentity, store: engine, router: waitRuntime.router,
      actorRole: "orchestrator", capabilities: ["canManageChildren"] })
    const rootCallId = `p3-sponsorship-private-root-wait-call-${value.suffix}`
    const rawWaitOutput = await executeToolWithItems(rootOptions, new TurnExecutionEventWriter(rootOptions), rootWaitStep,
      { id: rootCallId, name: "agent.wait", arguments: { idempotencyKey: waitIdKey, taskIds: childLeases.map(child => child.id), mode, timeoutMs: 30_000 } },
      () => new Date())
    expect(rawWaitOutput.status).toBe("completed")
    expect(rawWaitOutput.output).toMatchObject({ status: "waiting", taskIds: childLeases.map(child => child.id) })
    const initial = rawWaitOutput.output as { waitId: string; matchedTaskIds: string[]; tasks: Array<{ status: string }> }
    expect(initial.waitId).toMatch(/^wait-/)
    expect(initial.matchedTaskIds).toEqual(mode === "all" ? [childLeases[0]!.id] : [])
    expect(initial.tasks.map(task => task.status)).toEqual(["running", "running"])

    await engine.updateStep({ owner: rootIdentity, stepId: rootWaitStep.id, status: "waiting_for_tool", finishReason: "tool_calls", errorCode: null,
      inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0, now: new Date() })
    const handoff = await durable.suspendAndRelease({ lease: turnLease, waitId: initial.waitId, now: new Date() })
    expect(handoff).toMatchObject({ handoff: "suspended", waitStatus: "waiting" })

    // A still-running child may need another model step after Root's wait step.
    // Step ordinals are Turn-global, so this child step sits between the wait
    // and the Root's resumed step and must not hide the nearest Root wait.
    const completingChildIndex = mode === "any" ? 0 : 1
    const completingChild = childLeases[completingChildIndex]!
    const completingChildIdentity = executionOwnerFence({ kind: "task", lease: completingChild })
    const interleavedChildStep = await engine.startStep({ owner: completingChildIdentity,
      stepId: `p3-sponsorship-private-child-interleave-${value.suffix}`, ordinal: 0,
      attempt: completingChild.attemptCount, inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: MODEL, now: new Date() })
    expect(interleavedChildStep.ordinal).toBeGreaterThan(rootWaitStep.ordinal)
    await engine.updateStep({ owner: completingChildIdentity, stepId: interleavedChildStep.id, status: "completed",
      finishReason: "stop", errorCode: null, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, now: new Date() })
    await finishScout({ tasks, child: completingChild, jobId: value.jobIds[completingChildIndex]!, candidateIndex: completingChildIndex })
    const resolver = await reconcileDurableWaits(db, { ownerId: `p3-sponsorship-private-resolver-${value.suffix}`, now: new Date() })
    expect(resolver.resolved).toBe(1)
    expect(resolver.woken).toBe(1)
    // any resolves on A; B can complete afterward without joining the matched set.
    if (mode === "any") await finishScout({ tasks, child: childLeases[1]!, jobId: value.jobIds[1], candidateIndex: 1 })
    await persistCompletedScoutVerificationReports(db, { userId: value.userId, sessionId: value.sessionId,
      turnId: value.turnId, rootTaskId: root.id })

    currentRootLease = await claimTurnLease(db, { turnId: value.turnId, sessionId: value.sessionId,
      ownerId: `p3-sponsorship-private-resume-${value.suffix}` }, new Date(), 300_000)
    const resumedRoot = await rootStore.ensure({ lease: currentRootLease, goal: "Check saved job sponsorship evidence",
      allowedActions: ["agent.wait", "jobs.get", "agent.review_sponsorship"], modelProfileSnapshot: MODEL,
      toolPolicySnapshot: { version: "policy.v1", rules: [] }, budgetSnapshot: { limits: { maxSteps: 12, maxToolCalls: 24 } } })
    expect(resumedRoot.id).toBe(root.id)
    const restored = await loadCanonicalTurnState(db, currentRootLease, new Date(), { consumeWaitOutcomes: true })
    const durableProjection = restored.snapshot.toolObservations.filter(item => item.id === `wait-result:${initial.waitId}`)
    expect(durableProjection).toHaveLength(1)

    const resumedIdentity = executionOwnerFence({ kind: "turn", taskId: root.id, lease: currentRootLease })
    const currentStep = await engine.startStep({ owner: resumedIdentity, stepId: `p3-sponsorship-private-root-resume-${value.suffix}`,
      ordinal: 0, attempt: 1, inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: MODEL, now: new Date() })
    expect(currentStep.ordinal).toBeGreaterThan(interleavedChildStep.ordinal)
    const expectedStepOrder = [
      { id: rootWaitStep.id, taskId: root.id, ordinal: rootWaitStep.ordinal },
      ...scoutEvidenceSteps,
      { id: interleavedChildStep.id, taskId: completingChild.id, ordinal: interleavedChildStep.ordinal },
      { id: currentStep.id, taskId: resumedRoot.id, ordinal: currentStep.ordinal },
    ]
    const persistedStepOrder = await db.query<{ id: string; taskId: string; ordinal: number }>(`SELECT step."id", step."taskId", step."ordinal"
      FROM "agent_steps" AS step
      JOIN "agent_turns" AS turn ON turn."id" = step."turnId" AND turn."sessionId" = step."sessionId"
      WHERE step."sessionId" = $1 AND step."turnId" = $2 AND turn."userId" = $3 AND turn."rootTaskId" = $4
        AND step."id" = ANY($5::text[]) ORDER BY step."ordinal"`,
    [value.sessionId, value.turnId, value.userId, root.id, expectedStepOrder.map(step => step.id)])
    expect(persistedStepOrder.rows).toEqual(expectedStepOrder)
    const currentRoot = await pool!.query<{ parentTaskId: string | null; attemptCount: number }>(
      `SELECT "parentTaskId", "attemptCount" FROM "sub_agent_tasks" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3`,
      [root.id, value.sessionId, value.turnId])
    expect(currentRoot.rows).toEqual([{ parentTaskId: null, attemptCount: 1 }])

    const readerInput = { userId: value.userId, sessionId: value.sessionId, turnId: value.turnId, taskId: root.id, rootTaskId: root.id,
      rootAttemptCount: Number(currentRoot.rows[0]?.attemptCount), turnLeaseOwner: currentRootLease.ownerId,
      turnLeaseVersion: currentRootLease.leaseVersion, stepId: currentStep.id }
    const sourceReadStages: SponsorshipPrivateContextReadDiagnosticStage[] = []
    const context = await readPrivateSponsorshipContext(db, readerInput, restored.snapshot.toolObservations,
      stage => sourceReadStages.push(stage))
    const expectedCount = mode === "all" ? 2 : 1
    if (!context || context.length !== expectedCount) {
      console.error(`sponsorship-private-context-reader source diagnostic stages: ${sourceReadStages.slice(0, 16).join(",")}`)
    }
    expect(context).toHaveLength(expectedCount)
    expect(context?.map(entry => entry.jobId).sort()).toEqual(mode === "all" ? [...value.jobIds].sort() : [value.jobIds[0]])
    const expectedSourceCanary = scenario === "canary" ? "PRIVATE-SPONSORSHIP-REVIEW-CANARY"
      : scenario === "all" ? SOURCE_CANARY : privateReviewDescription
    for (const entry of context ?? []) {
      const observation = entry.observation
      if (observation.status !== "inconclusive") throw new Error("Fixture source observation was not inconclusive")
      expect(observation.reason).toBe("interpretation_unverified")
      expect(observation.sourceContext?.trustBoundary).toBe("untrusted_saved_job_listing")
      expect(typeof observation.sourceContext?.descriptionExcerpt === "string"
        && observation.sourceContext.descriptionExcerpt.includes(expectedSourceCanary)).toBe(true)
    }

    const wrongOwner = await readPrivateSponsorshipContext(db, { ...readerInput, turnLeaseOwner: "foreign-private-reader-owner" }, restored.snapshot.toolObservations)
    expect(wrongOwner).toBeUndefined()

    if (scenario !== "all") {
      const currentRootAttempt = Number(currentRoot.rows[0]?.attemptCount)
      const reviewerPolarity = scenario === "exact-unavailable" ? "unavailable" : "available"
      const reviewManager = new AgentTreeManager(tasks)
      const reviewRuntime = createWorkerToolRuntime(db, {
        sink: lifecycleSink,
        resolveOwner: context => {
          if (context.taskId === root.id) return { kind: "turn", taskId: root.id, lease: currentRootLease }
          const lease = context.taskId ? childLeaseById.get(context.taskId) : undefined
          if (lease) return { kind: "task", lease }
          throw new Error("Fixture lifecycle owner was not found")
        },
      }, makePolicy(), { manager: reviewManager, wait: durable, sponsorshipReviewEnabled: true,
        nativeCoordination: { enabled: true, turnLeaseOwner: currentRootLease.ownerId,
          turnLeaseVersion: currentRootLease.leaseVersion, parentLeaseOwner: currentRootLease.ownerId,
          parentAttemptCount: () => currentRootAttempt } })
      try {
        const reviewCallId = `p3-sponsorship-review-request-${value.suffix}`
        const review = await invokeTool({ identity: resumedIdentity, store: engine, router: reviewRuntime.router,
          actorRole: "orchestrator", capabilities: ["canManageChildren"], stepId: currentStep.id, ordinal: 1,
          call: { id: reviewCallId, name: "agent.review_sponsorship", arguments: { jobId: value.jobIds[0] } } }) as { taskId: string; status: string }
        expect(review.status).toBe("queued")
        await engine.updateStep({ owner: resumedIdentity, stepId: currentStep.id, status: "completed", finishReason: "tool_calls", errorCode: null,
          inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0, now: new Date() })

        const auditorWaitStep = await engine.startStep({ owner: resumedIdentity, stepId: `p3-sponsorship-review-wait-${value.suffix}`,
          ordinal: 2, attempt: 1, inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: MODEL, now: new Date() })
        const auditorWaitCallId = `p3-sponsorship-review-wait-call-${value.suffix}`
        const auditorWait = await invokeTool({ identity: resumedIdentity, store: engine, router: reviewRuntime.router,
          actorRole: "orchestrator", capabilities: ["canManageChildren"], stepId: auditorWaitStep.id, ordinal: 2,
          call: { id: auditorWaitCallId, name: "agent.wait", arguments: { idempotencyKey: `p3-sponsorship-review-wait-key-${value.suffix}`,
            taskIds: [review.taskId], mode: "any", timeoutMs: 30_000 } } }) as { waitId: string; status: string }
        expect(auditorWait.status).toBe("waiting")
        await engine.updateStep({ owner: resumedIdentity, stepId: auditorWaitStep.id, status: "waiting_for_tool", finishReason: "tool_calls", errorCode: null,
          inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0, now: new Date() })
        const auditorHandoff = await durable.suspendAndRelease({ lease: currentRootLease, waitId: auditorWait.waitId, now: new Date() })
        expect(auditorHandoff).toMatchObject({ handoff: "suspended", waitStatus: "waiting" })

        const executed = await executeSponsorshipAuditor(db, { taskId: review.taskId, sessionId: value.sessionId,
          rootTaskId: root.id, polarity: reviewerPolarity })
        expect(executed.outcome.status).toBe("completed")
        expect(executed.requests).toHaveLength(1)
        expect(executed.requests[0]?.tools).toEqual([])
        expect(JSON.stringify(executed.requests[0]?.messages)).toContain(scenario === "canary"
          ? "PRIVATE-SPONSORSHIP-REVIEW-CANARY" : privateReviewDescription)
        const auditorStepRows = await db.query<{ ordinal: number; attempt: number }>(`SELECT "ordinal", "attempt" FROM "agent_steps"
          WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3`, [value.sessionId, value.turnId, review.taskId])
        expect(auditorStepRows.rows).toHaveLength(1)
        const auditorStepOrdinal = Number(auditorStepRows.rows[0]?.ordinal)
        expect(Number(auditorStepRows.rows[0]?.attempt)).toBe(1)
        expect(auditorStepOrdinal).toBeGreaterThan(auditorWaitStep.ordinal)

        const reviewerRows = await db.query<{ status: string; failureReason: string | null; result: unknown; qualityGateResult: unknown;
          context: unknown; expectedOutputSchema: unknown }>(
          `SELECT "status", "failureReason", "result", "qualityGateResult", "context", "expectedOutputSchema" FROM "sub_agent_tasks"
           WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $4 AND "parentTaskId" = $4
             AND "role" = 'auditor' AND "taskType" = 'native_verification'`, [review.taskId, value.sessionId, value.turnId, root.id])
        expect(reviewerRows.rows).toHaveLength(1)
        const reviewerRow = reviewerRows.rows[0]!
        expect(reviewerRow).toMatchObject({ status: "completed", failureReason: null,
          result: { status: "completed", toolCallCount: 0 } })
        const reviewerControl = parseNativeVerificationControl(reviewerRow.expectedOutputSchema)
        const reviewerPacket = reviewerControl ? parseNativeVerificationPacket(reviewerRow.context, reviewerControl) : null
        const citedStatusPhrase = `sponsorship is ${reviewerPolarity}`
        const citedSource = reviewerPacket?.evidence.find(item => {
          if (item.kind !== "saved_job_listing_description_segment") return false
          try {
            const summary = JSON.parse(item.summary) as { quote?: unknown }
            return typeof summary.quote === "string" && summary.quote.includes("Backend Engineer")
              && summary.quote.includes("Ireland") && summary.quote.includes(citedStatusPhrase)
          } catch { return false }
        })
        expect(citedSource?.referenceId).toMatch(/^sponsorship-citation:[a-f0-9]{32}$/)
        const citedSegment = JSON.parse(citedSource!.summary) as { startByte: number; endByte: number; quote: string }
        expect(Buffer.from(privateReviewDescription, "utf8").subarray(citedSegment.startByte, citedSegment.endByte)
          .toString("utf8")).toBe(citedSegment.quote)
        if (scenario === "canary") expect(citedSegment.quote).toContain("PRIVATE-SPONSORSHIP-REVIEW-CANARY")
        else expect(citedSegment).toEqual({ sourceRef: "saved_job_listing.description", startByte: 0,
          endByte: Buffer.byteLength(privateReviewDescription, "utf8"), quote: privateReviewDescription })
        const qualityGate = reviewerRow.qualityGateResult as { disposition?: unknown; criteria?: unknown }
        expect(qualityGate.disposition).toBe("failed")
        expect(qualityGate.criteria).toEqual(reviewerPolarity === "available" ? [
          { criterionId: "criterion-1", disposition: "passed", reasonCode: "meets_criterion",
            evidenceReferenceIds: [citedSource!.referenceId] },
          { criterionId: "criterion-2", disposition: "failed", reasonCode: "does_not_meet_criterion", evidenceReferenceIds: [] },
        ] : [
          { criterionId: "criterion-1", disposition: "failed", reasonCode: "does_not_meet_criterion", evidenceReferenceIds: [] },
          { criterionId: "criterion-2", disposition: "passed", reasonCode: "meets_criterion",
            evidenceReferenceIds: [citedSource!.referenceId] },
        ])
        const reviewPublicRows = await db.query<{ type: string; payload: unknown }>(`SELECT "type", "payload" FROM "agent_events"
          WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" IN ($3, $4)`
        , [value.sessionId, value.turnId, root.id, review.taskId])
        const reviewPublicOutbox = await db.query<{ payload: unknown }>(`SELECT outbox."payload" FROM "agent_outbox" AS outbox
          JOIN "agent_events" AS event ON event."id" = outbox."payload"->>'eventId'
          WHERE outbox."aggregateId" = $1 AND event."turnId" = $2 AND event."taskId" IN ($3, $4)`
        , [value.sessionId, value.turnId, root.id, review.taskId])
        expect(JSON.stringify({ events: reviewPublicRows.rows, outbox: reviewPublicOutbox.rows, result: reviewerRow.result }))
          .not.toContain("PRIVATE-SPONSORSHIP-REVIEW-CANARY")

        const auditorResolver = await reconcileDurableWaits(db, { ownerId: `p3-sponsorship-review-resolver-${value.suffix}`, now: new Date() })
        expect(auditorResolver.resolved).toBe(1)
        expect(auditorResolver.woken).toBe(1)
        currentRootLease = await claimTurnLease(db, { turnId: value.turnId, sessionId: value.sessionId,
          ownerId: `p3-sponsorship-review-resume-${value.suffix}` }, new Date(), 300_000)
        const reviewerResumedRoot = await rootStore.ensure({ lease: currentRootLease, goal: "Check saved job sponsorship evidence",
          allowedActions: ["agent.wait", "jobs.get", "agent.review_sponsorship"], modelProfileSnapshot: MODEL,
          toolPolicySnapshot: { version: "policy.v1", rules: [] }, budgetSnapshot: { limits: { maxSteps: 12, maxToolCalls: 24 } } })
        expect(reviewerResumedRoot.id).toBe(root.id)
        const reviewerResumedIdentity = executionOwnerFence({ kind: "turn", taskId: root.id, lease: currentRootLease })
        const reviewerRestored = await loadCanonicalTurnState(db, currentRootLease, new Date(), { consumeWaitOutcomes: true })
        const privateReviewStep = await engine.startStep({ owner: executionOwnerFence({ kind: "turn", taskId: root.id, lease: currentRootLease }),
          stepId: `p3-sponsorship-review-private-context-${value.suffix}`, ordinal: 3, attempt: 1,
          inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: MODEL, now: new Date() })
        expect(auditorStepOrdinal).toBeLessThan(privateReviewStep.ordinal)
        const priorRootStepRows = await db.query<{ ordinal: number; attempt: number }>(`SELECT "ordinal", "attempt" FROM "agent_steps"
          WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "ordinal" < $4
          ORDER BY "ordinal" DESC LIMIT 1`, [value.sessionId, value.turnId, root.id, privateReviewStep.ordinal])
        expect(priorRootStepRows.rows).toHaveLength(1)
        expect(Number(priorRootStepRows.rows[0]?.ordinal)).toBe(auditorWaitStep.ordinal)
        expect(Number(priorRootStepRows.rows[0]?.attempt)).toBe(1)
        const reviewReadStages: SponsorshipPrivateContextReadDiagnosticStage[] = []
        const reviewContext = await readPrivateSponsorshipContext(db, { userId: value.userId, sessionId: value.sessionId,
          turnId: value.turnId, taskId: root.id, rootTaskId: root.id, rootAttemptCount: currentRootAttempt,
          turnLeaseOwner: currentRootLease.ownerId, turnLeaseVersion: currentRootLease.leaseVersion, stepId: privateReviewStep.id },
        reviewerRestored.snapshot.toolObservations, stage => reviewReadStages.push(stage))
        if (!reviewContext || reviewContext.length !== 1) {
          console.error(`sponsorship-private-context-reader diagnostic stages: ${reviewReadStages.slice(0, 16).join(",")}`)
        }
        expect(reviewContext).toHaveLength(1)
        expect(reviewContext?.[0]?.jobId).toBe(value.jobIds[0])
        const reviewedObservation = reviewContext?.[0]?.observation
        if (!reviewedObservation || !("sourceContext" in reviewedObservation)) throw new Error("Review readback lacks source context")
        expect(reviewedObservation.sourceContext).toMatchObject({ sourceUrl: "https://jobs.example.test/role-1",
          trustBoundary: "untrusted_saved_job_listing" })
        const currentSource = reviewedObservation.sourceContext.descriptionExcerpt
        expect(Buffer.byteLength(currentSource, "utf8")).toBeLessThanOrEqual(1024)
        if (scenario === "canary") {
          if (reviewedObservation?.status !== "inconclusive") throw new Error("Multi-sentence canary listing must remain inconclusive")
          expect(reviewedObservation.reason).toBe("interpretation_unverified")
          expect("citation" in reviewedObservation).toBe(false)
          expect(currentSource).toContain("PRIVATE-SPONSORSHIP-REVIEW-CANARY")
          expect(currentSource.length).toBeLessThan(privateReviewDescription.length)
        } else {
          if (reviewedObservation?.status !== "explicit") throw new Error("Exact single-sentence listing must be explicit")
          expect(reviewedObservation.claim).toMatchObject({ kind: "work_visa_sponsorship",
            polarity: reviewerPolarity, countryCode: "IE" })
          expect(reviewedObservation.citation).toEqual({ sourceRef: "saved_job_listing.description", quote: privateReviewDescription })
          expect(reviewedObservation.sourceContext.descriptionExcerpt).toBe(privateReviewDescription)
          expect(reviewedObservation.sourceContext.descriptionExcerptStartByte).toBe(0)
        }
        const oldPrivateExcerpt = currentSource
        expect(currentSource.length).toBeGreaterThan(0)
        const finalScope = { userId: value.userId, sessionId: value.sessionId, turnId: value.turnId,
          rootTaskId: root.id, parentTaskId: root.id, stepId: privateReviewStep.id,
          turnLeaseOwner: currentRootLease.ownerId, turnLeaseVersion: currentRootLease.leaseVersion,
          parentLeaseOwner: currentRootLease.ownerId, parentAttemptCount: currentRootAttempt }
        let reviewedFinalBinding: TaskGraphFinalSummaryBinding | null = null
        if (scenario.startsWith("exact-")) {
          const finalClient = await db.connect()
          const tracedSql: string[] = []
          let graphBinding: TaskGraphFinalSummaryBinding | undefined
          let candidateBinding: Awaited<ReturnType<typeof readSponsorshipFinalAnswerWithClient>> | undefined
          try {
            await finalClient.query("BEGIN")
            await finalClient.query("SELECT set_config('app.user_id', $1, true)", [value.userId])
            const graphGate = await checkTaskGraphTerminalVerification(finalClient, currentRootLease, root.id, true, true)
            if (!graphGate.ok) throw new Error("Fixture final answer TaskGraph verification failed")
            graphBinding = graphGate[TASK_GRAPH_FINAL_SUMMARY_BINDING]
            if (!graphBinding) throw new Error("Fixture final answer requires the production TaskGraph completion binding")
            const traced = { query: (sql: string, values?: readonly unknown[]) => {
              tracedSql.push(sql)
              return finalClient.query(sql, values as never)
            } }
            candidateBinding = await readSponsorshipFinalAnswerWithClient(traced as never, { scope: finalScope,
              rootAttemptCount: currentRootAttempt, targetCountryCode: "IE", graphBinding, expectedStepStatus: "streaming" })
            expect(candidateBinding?.outcomes).toHaveLength(1)
            const rootLockIndex = tracedSql.findIndex(sql => sql.includes('task."leaseOwner" = $6') && sql.includes("FOR UPDATE OF task"))
            const reviewerLockIndex = tracedSql.findIndex(sql => sql.includes('task."role" = \'auditor\'') && sql.includes("FOR UPDATE OF task"))
            const sourceTaskLockIndex = tracedSql.findIndex(sql => sql.includes('task."role" = \'scout\'') && sql.includes("FOR SHARE OF task"))
            const jobLockIndex = tracedSql.findIndex(sql => sql.includes('FROM "Job"') && sql.includes("FOR SHARE"))
            expect(rootLockIndex).toBeGreaterThanOrEqual(0)
            expect(reviewerLockIndex).toBeGreaterThan(rootLockIndex)
            expect(sourceTaskLockIndex).toBeGreaterThan(reviewerLockIndex)
            expect(jobLockIndex).toBeGreaterThan(sourceTaskLockIndex)

            const wrongOwner = await readSponsorshipFinalAnswerWithClient(traced as never, { scope: {
              ...finalScope, turnLeaseOwner: "foreign-sponsorship-owner", parentLeaseOwner: "foreign-sponsorship-owner",
            }, rootAttemptCount: currentRootAttempt, targetCountryCode: "IE", graphBinding, expectedStepStatus: "streaming" })
            expect(wrongOwner).toBeUndefined()
            const wrongAttempt = await readSponsorshipFinalAnswerWithClient(traced as never, { scope: finalScope,
              rootAttemptCount: currentRootAttempt + 1, targetCountryCode: "IE", graphBinding, expectedStepStatus: "streaming" })
            expect(wrongAttempt).toBeUndefined()

            const competing = await db.connect()
            let lockError: unknown
            try {
              await competing.query("BEGIN")
              await competing.query("SET LOCAL lock_timeout = '150ms'")
              await competing.query(`UPDATE "Job" SET "description" = "description" WHERE "id" = $1 AND "userId" = $2`,
                [value.jobIds[0], value.userId])
            } catch (error) { lockError = error }
            finally {
              await competing.query("ROLLBACK").catch(() => undefined)
              competing.release()
            }
            expect((lockError as { code?: unknown } | undefined)?.code).toBe("55P03")
            await finalClient.query("COMMIT")
          } catch (error) {
            await finalClient.query("ROLLBACK").catch(() => undefined)
            throw error
          } finally { finalClient.release() }
          if (!graphBinding) throw new Error("Fixture final answer TaskGraph binding was not retained")
          reviewedFinalBinding = bindSponsorshipFinalAnswer(graphBinding, candidateBinding)
          expect(reviewedFinalBinding).not.toBeNull()
          if (!reviewedFinalBinding) throw new Error("Fixture could not bind the current reviewed source to its graph")
        }
        await db.query(`UPDATE "Job" SET "description" = 'Listing changed after the sponsorship review completed.', "updatedAt" = CURRENT_TIMESTAMP
          WHERE "id" = $1 AND "userId" = $2`, [value.jobIds[0], value.userId])
        const afterReviewDrift = await readPrivateSponsorshipContext(db, { userId: value.userId, sessionId: value.sessionId,
          turnId: value.turnId, taskId: root.id, rootTaskId: root.id, rootAttemptCount: currentRootAttempt,
          turnLeaseOwner: currentRootLease.ownerId, turnLeaseVersion: currentRootLease.leaseVersion, stepId: privateReviewStep.id },
        reviewerRestored.snapshot.toolObservations)
        expect(afterReviewDrift).toBeUndefined()
        const postDriftCitations = (afterReviewDrift ?? []).flatMap(entry => entry.observation.status === "explicit"
          ? [entry.observation.citation.quote] : [])
        expect(postDriftCitations).toEqual([])
        expect(JSON.stringify(afterReviewDrift ?? [])).not.toContain(oldPrivateExcerpt)
        if (scenario.startsWith("exact-")) {
          if (!reviewedFinalBinding) throw new Error("Fixture exact source did not bind a terminal answer")
          const staleTerminal = await commitGroundedFinalAnswer({ pool: db, engine, identity: reviewerResumedIdentity,
            lease: currentRootLease, scope: finalScope, rootAttemptCount: currentRootAttempt,
            stepId: privateReviewStep.id, stepCount: 4, toolCallCount: 4,
            binding: reviewedFinalBinding, nativeVerificationPassed: true, expectSourceDriftBlocked: true })
          expect(staleTerminal.committed).toBe(false)
          expect(staleTerminal.terminalAnswerRead).toBe(true)
          expect(staleTerminal.terminalAnswerAvailable).toBe(false)
          expect(staleTerminal.response).toContain(`work visa sponsorship is ${reviewerPolarity}`)
          expect(staleTerminal.response).toContain("Selected sponsorship country: Ireland")
          expect(staleTerminal.response).not.toContain("in Ireland")
          expect(staleTerminal.response).toContain("listing text at review time, not employer policy or a guarantee")
          expect(staleTerminal.response).not.toContain(privateReviewDescription)
          expect(staleTerminal.response).not.toContain("reviewBindingDigest")
          expect(staleTerminal.response).not.toContain("sponsorship-citation:")
          const afterRejectedCommit = await db.query<{ status: string; finalResponse: string | null }>(
            `SELECT "status", "finalResponse" FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3`,
            [value.turnId, value.sessionId, value.userId])
          expect(afterRejectedCommit.rows).toEqual([{ status: "in_progress", finalResponse: null }])
          const rejectedFinalItem = await db.query(`SELECT 1 FROM "agent_items" WHERE "id" = $1 AND "sessionId" = $2`,
            [staleTerminal.finalItemId, value.sessionId])
          expect(rejectedFinalItem.rows).toHaveLength(0)
        }
      } finally { await reviewManager.shutdown() }
    }

    if (mode === "all") {
      await db.query(`UPDATE "Job" SET "description" = 'Changed source after the durable jobs.get receipt', "updatedAt" = CURRENT_TIMESTAMP
        WHERE "id" = $1 AND "userId" = $2`, [value.jobIds[0], value.userId])
      const drifted = await readPrivateSponsorshipContext(db, readerInput, restored.snapshot.toolObservations)
      const driftedSourceMatches = drifted?.filter((entry) => entry.jobId === value.jobIds[0]) ?? []
      expect(driftedSourceMatches).toHaveLength(0)
      const unchanged = drifted?.filter((entry) => entry.jobId === value.jobIds[1]) ?? []
      expect(unchanged).toHaveLength(1)
      const unchangedObservation = unchanged[0]?.observation
      if (unchangedObservation?.status !== "inconclusive") throw new Error("Unchanged source observation was not inconclusive")
      expect(unchangedObservation.reason).toBe("interpretation_unverified")
      expect(unchangedObservation.sourceContext?.trustBoundary).toBe("untrusted_saved_job_listing")
      expect(typeof unchangedObservation.sourceContext?.descriptionExcerpt === "string"
        && unchangedObservation.sourceContext.descriptionExcerpt.includes(SOURCE_CANARY)).toBe(true)
    }

    const waitRows = await db.query<{ id: string; resultItemId: string | null }>(`SELECT call_item."id", result."id" AS "resultItemId"
      FROM "agent_items" AS call_item JOIN "agent_items" AS result ON result."taskId" = call_item."taskId" AND result."stepId" = call_item."stepId"
        AND result."turnId" = call_item."turnId" AND result."sessionId" = call_item."sessionId" AND result."type" = 'tool_result'
        AND result."content"->>'toolCallId' = call_item."content"->>'toolCallId'
      WHERE call_item."sessionId" = $1 AND call_item."turnId" = $2 AND call_item."taskId" = $3 AND call_item."type" = 'tool_call'
        AND call_item."content"->>'toolCallId' = $4`,
    [value.sessionId, value.turnId, root.id, rootCallId])
    expect(waitRows.rows).toHaveLength(1)
    const publicRows = await db.query<{ content: unknown }>(`SELECT "content" FROM "agent_items"
      WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "id" = $4`,
    [value.sessionId, value.turnId, root.id, waitRows.rows[0]?.resultItemId])
    const publicTimeline = JSON.stringify(publicRows.rows)
    const waitSourceCanary = expectedSourceCanary
    expect(publicTimeline).not.toContain(waitSourceCanary)
    expect(publicTimeline).not.toContain("sourceContext")
    expect(publicTimeline).not.toContain("untrusted_saved_job_listing")
    const waitEvents = await db.query<{ type: string; payload: unknown }>(`SELECT "type", "payload" FROM "agent_events"
      WHERE "sessionId" = $1 AND "turnId" = $2 AND ("taskId" = $3 OR "type" = 'turn.resumed')
        AND ("itemId" = $4 OR "type" = 'turn.resumed')`,
    [value.sessionId, value.turnId, root.id, waitRows.rows[0]?.id])
    const publicEvents = JSON.stringify(waitEvents.rows)
    expect(publicEvents).not.toContain(waitSourceCanary)
    expect(publicEvents).not.toContain("sourceContext")
    expect(publicEvents).not.toContain("untrusted_saved_job_listing")
    const publicWaitLifecycle = lifecycleSink.events.filter(event => event.item.type === "tool_result" && event.item.toolCallId === rootCallId)
    expect(JSON.stringify(publicWaitLifecycle)).not.toContain(waitSourceCanary)
    expect(JSON.stringify(publicWaitLifecycle)).not.toContain("sourceContext")

    if (mode === "all") {
      const rootAttemptCount = Number(currentRoot.rows[0]?.attemptCount)
      const finalScope = { userId: value.userId, sessionId: value.sessionId, turnId: value.turnId,
        rootTaskId: root.id, parentTaskId: root.id, stepId: currentStep.id,
        turnLeaseOwner: currentRootLease.ownerId, turnLeaseVersion: currentRootLease.leaseVersion,
        parentLeaseOwner: currentRootLease.ownerId, parentAttemptCount: rootAttemptCount }
      const finalClient = await db.connect()
      let graphBinding: TaskGraphFinalSummaryBinding | undefined
      let currentAnswer: Awaited<ReturnType<typeof readSponsorshipFinalAnswerWithClient>> | undefined
      try {
        await finalClient.query("BEGIN")
        await finalClient.query("SELECT set_config('app.user_id', $1, true)", [value.userId])
        const graphGate = await checkTaskGraphTerminalVerification(finalClient, currentRootLease, root.id, false, true)
        if (!graphGate.ok) throw new Error("Fixture no-review TaskGraph verification failed")
        graphBinding = graphGate[TASK_GRAPH_FINAL_SUMMARY_BINDING]
        if (!graphBinding) throw new Error("Fixture no-review answer requires the production TaskGraph completion binding")
        currentAnswer = await readSponsorshipFinalAnswerWithClient(finalClient, { scope: finalScope,
          rootAttemptCount, targetCountryCode: "IE", graphBinding, expectedStepStatus: "streaming" })
        await finalClient.query("COMMIT")
      } catch (error) {
        await finalClient.query("ROLLBACK").catch(() => undefined)
        throw error
      } finally { finalClient.release() }
      if (!graphBinding) throw new Error("Fixture no-review TaskGraph binding was not retained")
      expect(currentAnswer?.outcomes).toEqual([])
      const noReviewBinding = bindSponsorshipFinalAnswer(graphBinding, currentAnswer)
      expect(noReviewBinding).not.toBeNull()
      if (!noReviewBinding) throw new Error("Fixture did not bind the no-review outcome")
      const noReviewText = buildGroundedTaskGraphFinalResponse(noReviewBinding)
      expect(noReviewText).toMatch(/Search results: 2 unique jobs/)
      expect(noReviewText).toContain("Selected sponsorship country: Ireland. No current completed listing review was available, so availability is unknown.")
      expect(noReviewText).toContain("An absent review is not evidence that sponsorship is unavailable.")
      expect(noReviewText).not.toContain(SOURCE_CANARY)

      const completed = await commitGroundedFinalAnswer({ pool: db, engine, identity: resumedIdentity,
        lease: currentRootLease, scope: finalScope, rootAttemptCount, stepId: currentStep.id,
        stepCount: 2, toolCallCount: 2, binding: noReviewBinding, nativeVerificationPassed: false })
      expect(completed.committed).toBe(true)
      expect(completed.terminalAnswerRead).toBe(true)
      expect(completed.terminalAnswerAvailable).toBe(true)
      expect(completed.response).toBe(noReviewText)
      const terminalTurn = await db.query<{ status: string; finalResponse: string | null }>(
        `SELECT "status", "finalResponse" FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3`,
        [value.turnId, value.sessionId, value.userId])
      expect(terminalTurn.rows[0]?.status).toBe("completed")
      expect(terminalTurn.rows[0]?.finalResponse).toContain("availability is unknown")
    }
  })
})
