import { createHash, randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Pool as PgPool, type PoolClient } from "pg"
import { canonicalJson } from "@jobcopilot/shared"

import type { TurnLease } from "../turns/lease.js"
import type { SubagentLease } from "../subagents/types.js"
import type { ExecutionOwner, ExecutionOwnerFence } from "../execution-owner.js"
import { resolveProductionAgentFlags } from "../production-agent-flags.js"
import { PolicyEngine } from "../policy/engine.js"
import { ROLE_RESULT_SCHEMA } from "../subagents/role-results.js"
import { verifyScheduledPrepareToolResultReference } from "../subagents/scheduled-prepare-tool-result-verification.js"
import { createToolResultReferenceRepository, isVerifiedToolResultChunk } from "./tool-result-reference-repo.js"
import { MAX_TOOL_RESULT_BYTES, MAX_TOOL_RESULT_READ_BYTES, prepareToolResultJson, type CanonicalToolSourceName, type PutToolResultInput, type ToolResultReferenceRepository } from "./tool-result-reference-types.js"
import { InMemoryToolLifecycleSink, ToolLifecycle } from "./lifecycle.js"
import { InMemoryToolResultReferenceStore } from "./redaction.js"
import { createReadOnlyTools, type JobRecord, type ReadToolDataSource } from "./read-tools.js"
import { ToolRegistry } from "./registry.js"
import { ToolRouter } from "./router.js"
import { createToolRouterExecutor } from "../turns/turn-engine-helpers.js"
import { executeToolWithItems, TurnExecutionEventWriter, type PersistedToolExecutionReceipt } from "../turns/turn-execution-events.js"
import { createPgTurnEngineStore } from "../turns/turn-engine-store.js"
import type { TurnEngineStore } from "../turns/turn-engine-types.js"
import type { TurnExecutionOptions, TurnExecutionStore } from "../turns/turn-execution-types.js"
import { analystJobSourceMaterialDigest, ANALYST_JOB_SOURCE_PROOF_SCHEMA, jobSourceMaterialDigest, SCOUT_JOB_SOURCE_PROOF_SCHEMA } from "./job-source-proof.js"

const DATABASE_NAME = "applymate_agent_brain_ci"
const RUNTIME_ROLE = "agent_runtime_p1_test"

function dedicatedDisposableUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!value) return null

  const url = new URL(value)
  if (
    process.env.CI !== "true"
    || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true"
    || url.protocol !== "postgresql:"
    || url.hostname !== "127.0.0.1"
    || url.port !== "5432"
    || url.username !== "postgres"
    || url.password !== "postgres"
    || url.pathname !== `/${DATABASE_NAME}`
    || url.search !== ""
    || url.hash !== ""
  ) {
    throw new Error("Agent runtime PostgreSQL integration tests require the dedicated disposable CI service URL")
  }
  return value
}

const databaseUrl = dedicatedDisposableUrl()
const describeWithPostgres = databaseUrl ? describe : describe.skip

type OwnerFixture = {
  readonly userId: string
  readonly sessionId: string
  readonly turnId: string
  readonly rootTaskId: string
  readonly stepId: string
  readonly owner: { readonly kind: "turn"; readonly taskId: string; readonly lease: TurnLease }
}

function fixture(label: string): OwnerFixture {
  const suffix = randomUUID()
  const userId = `p1-${label}-${suffix}`
  const sessionId = `p1-session-${label}-${suffix}`
  const turnId = `p1-turn-${label}-${suffix}`
  const rootTaskId = `p1-root-${label}-${suffix}`
  const stepId = `p1-step-${label}-${suffix}`
  const leaseExpiresAt = new Date(Date.now() + 5 * 60_000)
  const leaseStartedAt = new Date(Date.now() - 1000)
  const lease = {
    turnId,
    sessionId,
    ownerId: `worker-${label}`,
    userId,
    leaseVersion: 1,
    leaseStartedAt,
    leaseExpiresAt,
  }
  return { userId, sessionId, turnId, rootTaskId, stepId, owner: { kind: "turn", taskId: rootTaskId, lease } }
}

type ScheduledPrepareFixture = {
  readonly root: OwnerFixture
  readonly taskId: string
  readonly stepId: string
  readonly attemptCount: number
  readonly owner: { readonly kind: "task"; readonly lease: SubagentLease }
}

function scheduledPrepareFixture(root: OwnerFixture): ScheduledPrepareFixture {
  const taskId = `subagent-${randomUUID()}`, stepId = `p1-prepare-step-${randomUUID()}`, attemptCount = 2
  const ownerId = root.owner.lease.ownerId
  const lease: SubagentLease = {
    id: taskId, userId: root.userId, sessionId: root.sessionId, turnId: root.turnId, rootTaskId: root.rootTaskId,
    parentTaskId: root.rootTaskId, path: `/root/${taskId}`, depth: 1, role: "prepare", taskType: "scheduled_application_prepare",
    status: "running", goal: "Prepare scheduled materials", constraints: [], successCriteria: [], allowedActions: ["scheduled.application.prepare"],
    context: {}, expectedOutputSchema: {}, result: null, failureReason: null, attemptCount, maxAttempts: 3, leaseOwner: ownerId,
    leaseExpiresAt: root.owner.lease.leaseExpiresAt, interruptRequestedAt: null, budgetSnapshot: {}, toolPolicySnapshot: {}, ownerId,
    signal: new AbortController().signal,
  }
  return { root, taskId, stepId, attemptCount, owner: { kind: "task", lease } }
}

function largePrepareReceipt(taskId: string, attemptCount: number) {
  const jobs = Array.from({ length: 50 }, (_, index) => ({ jobId: `c${index.toString(36).padStart(24, "0")}`, status: "prepared" as const }))
  return {
    schemaVersion: ROLE_RESULT_SCHEMA, role: "prepare" as const, status: "completed" as const, taskId, attemptCount,
    snapshotDigest: `sha256:${"a".repeat(64)}`, checkpointDigest: "b".repeat(64), jobs,
    materials: jobs.map((job, index) => ({ jobId: job.jobId, kind: "resume" as const, artifactRef: {
      artifactId: `scheduled-draft:${index.toString(16).padStart(64, "0")}`, version: 1,
      contentHash: `sha256:${"c".repeat(64)}`, sourceDigest: `sha256:${"d".repeat(64)}`,
    } })),
  }
}

async function seedOwner(pool: PgPool, value: OwnerFixture): Promise<void> {
  await pool.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`, [
    value.userId, `${value.userId}@example.invalid`,
  ])
  await pool.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
    VALUES ($1, $2, 'P1 PostgreSQL private result test', 'running', 'test', CURRENT_TIMESTAMP)`, [
    value.sessionId, value.userId,
  ])
  await pool.query(`INSERT INTO "agent_turns"
    ("id", "sessionId", "userId", "status", "source", "input", "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot", "rootTaskId", "leaseOwnerId", "leaseExpiresAt", "leaseStartedAt", "leaseVersion", "updatedAt")
    VALUES ($1, $2, $3, 'in_progress', 'user', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, NULL, $4, $5, $6, 1, CURRENT_TIMESTAMP)`, [
    value.turnId, value.sessionId, value.userId, value.owner.lease.ownerId,
    value.owner.lease.leaseExpiresAt, value.owner.lease.leaseStartedAt,
  ])
  await pool.query(`INSERT INTO "sub_agent_tasks"
    ("id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth", "role", "taskType", "status", "goal", "constraints", "successCriteria", "allowedActions", "context", "expectedOutputSchema", "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot", "attemptCount", "maxAttempts", "updatedAt")
    VALUES ($1, $2, $3, NULL, NULL, '/root', 0, 'orchestrator', 'root', 'running', 'P1 PostgreSQL private result test', '{}'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 0, 1, CURRENT_TIMESTAMP)`, [
    value.rootTaskId, value.sessionId, value.turnId,
  ])
  await pool.query(`UPDATE "sub_agent_tasks" SET "rootTaskId" = $1 WHERE "id" = $1`, [value.rootTaskId])
  await pool.query(`UPDATE "agent_turns" SET "rootTaskId" = $1 WHERE "id" = $2`, [value.rootTaskId, value.turnId])
  await pool.query(`INSERT INTO "agent_steps"
    ("id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot")
    VALUES ($1, $2, $3, $4, 1, 1, 0, '[]'::jsonb, '{}'::jsonb)`, [
    value.stepId, value.sessionId, value.turnId, value.rootTaskId,
  ])
}

async function seedToolCall(pool: PgPool, owner: OwnerFixture, toolCallId: string): Promise<void> {
  await pool.query(`INSERT INTO "agent_items" ("id", "sessionId", "turnId", "stepId", "taskId", "type", "status", "content", "updatedAt")
    VALUES ($1, $2, $3, $4, $5, 'tool_call', 'started', $6::jsonb, CURRENT_TIMESTAMP)`, [
    `p1-tool-call-${randomUUID()}`, owner.sessionId, owner.turnId, owner.stepId, owner.rootTaskId,
    JSON.stringify({ toolCallId, toolName: "notes.read" }),
  ])
}

async function seedScheduledPrepareTask(pool: PgPool, value: ScheduledPrepareFixture): Promise<void> {
  const lease = value.owner.lease
  await pool.query(`INSERT INTO "sub_agent_tasks"
    ("id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth", "role", "taskType", "status", "goal",
     "constraints", "successCriteria", "allowedActions", "context", "expectedOutputSchema", "modelProfileSnapshot", "toolPolicySnapshot",
     "budgetSnapshot", "attemptCount", "maxAttempts", "leaseOwner", "leaseExpiresAt", "updatedAt")
    VALUES ($1, $2, $3, $4, $4, $5, 1, 'prepare', 'scheduled_application_prepare', 'running', 'Prepare fixture',
      '[]'::jsonb, '[]'::jsonb, $6::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
      $7, 3, $8, $9, CURRENT_TIMESTAMP)`, [value.taskId, value.root.sessionId, value.root.turnId,
    value.root.rootTaskId, lease.path, JSON.stringify(lease.allowedActions), value.attemptCount, lease.ownerId, lease.leaseExpiresAt])
  await pool.query(`INSERT INTO "agent_steps"
    ("id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "status", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot")
    VALUES ($1, $2, $3, $4, 1, $5, 'streaming', 0, '[]'::jsonb, '{}'::jsonb)`, [value.stepId, value.root.sessionId, value.root.turnId, value.taskId, value.attemptCount])
}

type AnalystProofFixture = Readonly<{
  readonly root: OwnerFixture
  readonly taskId: string
  readonly attemptCount: 1
  readonly stepIds: readonly [string, string]
  readonly persistedLeaseExpiresAt: Date
  readonly owner: { readonly kind: "task"; readonly lease: SubagentLease }
  readonly identity: ExecutionOwnerFence
}>

function analystProofFixture(root: OwnerFixture): AnalystProofFixture {
  const taskId = `p1-analyst-${randomUUID()}`, attemptCount = 1 as const
  const ownerId = root.owner.lease.ownerId
  const leaseExpiresAt = new Date(Date.now() + 10 * 60_000), persistedLeaseExpiresAt = new Date(Date.now() + 20 * 60_000)
  const lease: SubagentLease = {
    id: taskId, userId: root.userId, sessionId: root.sessionId, turnId: root.turnId, rootTaskId: root.rootTaskId,
    parentTaskId: root.rootTaskId, path: `/root/${taskId}`, depth: 1, role: "analyst", taskType: "job_analysis",
    status: "running", goal: "Analyze one owned Objective job", constraints: [], successCriteria: [], allowedActions: ["jobs.get"],
    context: {}, expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst" }, result: null, failureReason: null,
    attemptCount, maxAttempts: 3, leaseOwner: ownerId, leaseExpiresAt, interruptRequestedAt: null,
    budgetSnapshot: {}, toolPolicySnapshot: {}, ownerId, signal: new AbortController().signal,
  }
  return { root, taskId, attemptCount, persistedLeaseExpiresAt,
    stepIds: [`p1-analyst-step-valid-${randomUUID()}`, `p1-analyst-step-profile-drift-${randomUUID()}`],
    owner: { kind: "task", lease },
    identity: { kind: "task", userId: root.userId, sessionId: root.sessionId, turnId: root.turnId, taskId,
      rootTaskId: root.rootTaskId, ownerId, attemptCount, leaseExpiresAt } }
}

async function seedAnalystProofTask(pool: PgPool, value: AnalystProofFixture): Promise<void> {
  const lease = value.owner.lease
  const profile = { objectiveTailorProfile: "agent-harness.v2.objective-tailor-execution-budget.v1", limits: { maxSteps: 96, maxOutputTokens: 128 } }
  await pool.query(`UPDATE "agent_turns" SET "status" = 'waiting_for_dependency', "executionMode" = 'canonical_task_graph',
    "budgetSnapshot" = $2::jsonb, "input" = $3::jsonb WHERE "id" = $1`, [value.root.turnId, JSON.stringify(profile),
    JSON.stringify({ goal: "Find matching jobs", intent: { kind: "objective_task_graph_execution", version: 1 } })])
  await pool.query(`UPDATE "sub_agent_tasks" SET "status" = 'waiting' WHERE "id" = $1`, [value.root.rootTaskId])
  await pool.query(`INSERT INTO "sub_agent_tasks"
    ("id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth", "role", "taskType", "status", "goal",
     "constraints", "successCriteria", "allowedActions", "context", "expectedOutputSchema", "modelProfileSnapshot", "toolPolicySnapshot",
     "budgetSnapshot", "attemptCount", "maxAttempts", "leaseOwner", "leaseExpiresAt", "updatedAt")
    VALUES ($1, $2, $3, $4, $4, $5, 1, 'analyst', 'job_analysis', 'running', 'Analyze one owned Objective job',
      '[]'::jsonb, '[]'::jsonb, '["jobs.get"]'::jsonb, '{}'::jsonb, $6::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
      $7, 3, $8, $9, CURRENT_TIMESTAMP)`, [value.taskId, value.root.sessionId, value.root.turnId, value.root.rootTaskId,
    lease.path, JSON.stringify({ schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst" }), value.attemptCount, lease.ownerId, value.persistedLeaseExpiresAt])
}

async function seedScheduledPrepareToolCall(pool: PgPool, value: ScheduledPrepareFixture, toolCallId: string): Promise<void> {
  await pool.query(`INSERT INTO "agent_items" ("id", "sessionId", "turnId", "stepId", "taskId", "type", "status", "content", "updatedAt")
    VALUES ($1, $2, $3, $4, $5, 'tool_call', 'completed', $6::jsonb, CURRENT_TIMESTAMP)`, [
    `p1-prepare-call-${randomUUID()}`, value.root.sessionId, value.root.turnId, value.stepId, value.taskId,
    JSON.stringify({ toolCallId, toolName: "scheduled.application.prepare", toolVersion: "1", status: "completed", errorCode: null, input: {} }),
  ])
}

async function setRuntimeRole(client: PoolClient): Promise<void> {
  await client.query(`SET ROLE "${RUNTIME_ROLE}"`)
}

function runtimePool(
  adminPool: PgPool,
  backendPids: number[],
  afterQuery?: (sql: string, values: readonly unknown[] | undefined) => Promise<void>,
): Pick<PgPool, "connect"> {
  return {
    async connect() {
      const client = await adminPool.connect()
      try {
        await setRuntimeRole(client)
        const identity = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
        backendPids.push(identity.rows[0]!.pid)
        if (!afterQuery) return client
        const query = client.query.bind(client)
        const observedClient = {
          async query(...args: Parameters<typeof client.query>) {
            const result = await query(...args)
            const values = Array.isArray(args[1]) ? args[1] as readonly unknown[] : undefined
            if (typeof args[0] === "string") await afterQuery(args[0], values)
            return result
          },
          release: (error?: Error | boolean) => client.release(error),
        }
        return observedClient as unknown as typeof client
      } catch (error) {
        client.release()
        throw error
      }
    },
  }
}

type ScoutProofFixture = Readonly<{
  readonly root: OwnerFixture
  readonly taskId: string
  readonly attemptCount: 1
  readonly stepIds: readonly [string, string, string, string]
  readonly persistedLeaseExpiresAt: Date
  readonly owner: { readonly kind: "task"; readonly lease: SubagentLease }
  readonly identity: ExecutionOwnerFence
}>

function scoutProofFixture(root: OwnerFixture): ScoutProofFixture {
  const taskId = `p1-scout-${randomUUID()}`
  const attemptCount = 1 as const
  const ownerId = root.owner.lease.ownerId
  const leaseExpiresAt = new Date(Date.now() + 10 * 60_000)
  const persistedLeaseExpiresAt = new Date(Date.now() + 20 * 60_000)
  const lease: SubagentLease = {
    id: taskId, userId: root.userId, sessionId: root.sessionId, turnId: root.turnId, rootTaskId: root.rootTaskId,
    parentTaskId: root.rootTaskId, path: `/root/${taskId}`, depth: 1, role: "scout", taskType: "job_discovery",
    status: "running", goal: "Read one owned synthetic job", constraints: [], successCriteria: [], allowedActions: ["jobs.get"],
    context: {}, expectedOutputSchema: {}, result: null, failureReason: null, attemptCount, maxAttempts: 3,
    leaseOwner: ownerId, leaseExpiresAt, interruptRequestedAt: null, budgetSnapshot: {}, toolPolicySnapshot: {}, ownerId,
    signal: new AbortController().signal,
  }
  return {
    root, taskId, attemptCount, persistedLeaseExpiresAt, stepIds: [
      `p1-scout-step-inline-${randomUUID()}`, `p1-scout-step-archive-${randomUUID()}`,
      `p1-scout-step-race-${randomUUID()}`, `p1-scout-step-stale-${randomUUID()}`,
    ],
    owner: { kind: "task", lease },
    identity: { kind: "task", userId: root.userId, sessionId: root.sessionId, turnId: root.turnId,
      taskId, rootTaskId: root.rootTaskId, ownerId, attemptCount, leaseExpiresAt },
  }
}

async function seedScoutProofTask(pool: PgPool, value: ScoutProofFixture): Promise<void> {
  const lease = value.owner.lease
  await pool.query(`UPDATE "agent_turns" SET "status" = 'waiting_for_dependency' WHERE "id" = $1`, [value.root.turnId])
  await pool.query(`UPDATE "sub_agent_tasks" SET "status" = 'waiting' WHERE "id" = $1`, [value.root.rootTaskId])
  await pool.query(`INSERT INTO "sub_agent_tasks"
    ("id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth", "role", "taskType", "status", "goal",
     "constraints", "successCriteria", "allowedActions", "context", "expectedOutputSchema", "modelProfileSnapshot", "toolPolicySnapshot",
     "budgetSnapshot", "attemptCount", "maxAttempts", "leaseOwner", "leaseExpiresAt", "updatedAt")
    VALUES ($1, $2, $3, $4, $4, $5, 1, 'scout', 'job_discovery', 'running', 'Read one owned synthetic job',
      '[]'::jsonb, '[]'::jsonb, '["jobs.get"]'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
      $6, 3, $7, $8, CURRENT_TIMESTAMP)`, [value.taskId, value.root.sessionId, value.root.turnId, value.root.rootTaskId,
    lease.path, value.attemptCount, lease.ownerId, value.persistedLeaseExpiresAt])
}

async function seedSyntheticJob(pool: PgPool, userId: string, jobId: string, description: string): Promise<void> {
  await pool.query(`INSERT INTO "Job"
    ("id", "userId", "company", "role", "location", "status", "score", "url", "description", "salary", "source", "keywords", "createdAt", "updatedAt")
    VALUES ($1, $2, 'Synthetic Test Employer', 'Software Engineer', 'Dublin', 'saved', 87,
      'https://example.invalid/jobs/1455', $3, '€70k-€90k', 'greenhouse', 'TypeScript, PostgreSQL', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
  [jobId, userId, description])
}

function sourceProofReadSource(pool: Pick<PgPool, "connect">): ReadToolDataSource {
  const unused = async (): Promise<never> => { throw new Error("unused_job_source_tool") }
  return {
    searchJobs: unused,
    async getJob(userId, jobId) {
      const client = await pool.connect()
      try {
        await client.query("BEGIN")
        await client.query("SELECT set_config('app.user_id', $1, true)", [userId])
        const result = await client.query<JobRecord>(`SELECT "id", "company", "role", "location", "status", "score", "url", "source", "salary", "description", "keywords"
          FROM "Job" WHERE "id" = $1 AND "userId" = $2`, [jobId, userId])
        await client.query("COMMIT")
        return result.rows[0] ?? null
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined)
        throw error
      } finally { client.release() }
    },
    retrievePersona: unused,
    getBaseResume: unused,
    getApplicationState: unused,
  }
}

function executionStore(store: TurnEngineStore, beforeProof?: (input: Parameters<TurnExecutionStore["updateItem"]>[0]) => Promise<void>): TurnExecutionStore {
  return {
    startStep: ({ identity, ...input }) => store.startStep({ ...input, owner: identity }),
    updateStep: ({ identity, ...input }) => store.updateStep({ ...input, owner: identity }),
    createItem: ({ identity, ...input }) => store.createItem({ ...input, owner: identity }),
    async updateItem({ identity, ...input }) {
      if (input.jobSourceProof) await beforeProof?.({ identity, ...input })
      return store.updateItem({ ...input, owner: identity })
    },
    appendEvent: ({ identity, ...input }) => store.appendEvent({ ...input, owner: identity }),
  }
}

function sourceProofRouter(pool: Pick<PgPool, "connect">, source: { readonly root: OwnerFixture; readonly taskId: string; readonly owner: ExecutionOwner }): ToolRouter {
  const sink = new InMemoryToolLifecycleSink()
  const resolveOwner = (context: { sessionId: string; turnId: string; stepId: string; taskId?: string; rootTaskId?: string }) => {
    if (context.sessionId !== source.root.sessionId || context.turnId !== source.root.turnId
      || context.taskId !== source.taskId || context.rootTaskId !== source.root.rootTaskId) throw new Error("fixture_owner_mismatch")
    return source.owner
  }
  const registry = new ToolRegistry(createReadOnlyTools(sourceProofReadSource(pool)))
  const lifecycle = new ToolLifecycle({
    sink,
    references: new InMemoryToolResultReferenceStore(),
    durableResults: createToolResultReferenceRepository(pool),
    resolveOwner,
  })
  const policy = new PolicyEngine({ snapshot: { version: "policy.v1", rules: [{
    id: "1455-scout-jobs-get-read", roles: ["subagent"], tools: ["jobs.get"], toolVersions: ["1"],
    risks: ["read"], domains: ["jobs"], requiredCapabilities: ["read"], outcome: "allow",
    reasonCode: "source_proof_fixture_read_allowed", reason: "Allow the real read-only Scout Job lookup in this fixture",
  }] } })
  return new ToolRouter(registry, lifecycle, policy)
}

async function runScoutJobGet(input: {
  readonly adminPool: PgPool
  readonly runtimePool: Pick<PgPool, "connect">
  readonly observerPool?: PgPool
  readonly scout: ScoutProofFixture
  readonly stepId: string
  readonly callId: string
  readonly jobId: string
  readonly beforeProof?: (input: Parameters<TurnExecutionStore["updateItem"]>[0]) => Promise<void>
  readonly afterQuery?: (sql: string, values: readonly unknown[] | undefined) => Promise<void>
}): Promise<{ result: Awaited<ReturnType<typeof executeToolWithItems>>; receipt: PersistedToolExecutionReceipt | undefined; store: TurnEngineStore }> {
  if (input.afterQuery && !input.observerPool) throw new Error("source_proof_observer_pool_required")
  const storePool = input.afterQuery && input.observerPool
    ? runtimePool(input.observerPool, [], input.afterQuery) : input.runtimePool
  const store = createPgTurnEngineStore(storePool, undefined, { enableJobSourceProofWrites: true })
  const now = () => new Date()
  const step = await store.startStep({ owner: input.scout.identity, stepId: input.stepId, ordinal: 0,
    attempt: input.scout.attemptCount, inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: {}, now: now() })
  const router = sourceProofRouter(input.runtimePool, input.scout)
  const options = {
    identity: input.scout.identity,
    scope: { userId: input.scout.root.userId },
    goal: "Read an owned synthetic source listing",
    snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] },
    contextBuilder: { build: async () => { throw new Error("fixture_model_context_unused") } },
    store: executionStore(store, input.beforeProof),
    model: { id: "unused-source-proof-fixture-model", profile: {} as never, async *stream() { throw new Error("fixture_model_unused") } },
    tools: [],
    executeTool: createToolRouterExecutor(router),
    actorRole: "subagent",
    capabilities: ["read"],
    now,
    idFactory: (prefix: string) => prefix,
  } satisfies TurnExecutionOptions
  const writer = new TurnExecutionEventWriter(options)
  let receipt: PersistedToolExecutionReceipt | undefined
  const result = await executeToolWithItems(options, writer, step,
    { id: input.callId, name: "jobs.get", arguments: { jobId: input.jobId } }, now, undefined,
    value => { receipt = value })
  return { result, receipt, store }
}

async function runAnalystJobGet(input: {
  readonly runtimePool: Pick<PgPool, "connect">
  readonly analyst: AnalystProofFixture
  readonly stepId: string
  readonly ordinal: number
  readonly callId: string
  readonly jobId: string
  readonly beforeProof?: (input: Parameters<TurnExecutionStore["updateItem"]>[0]) => Promise<void>
}): Promise<{ result: Awaited<ReturnType<typeof executeToolWithItems>>; receipt: PersistedToolExecutionReceipt | undefined }> {
  const store = createPgTurnEngineStore(input.runtimePool)
  const now = () => new Date()
  const step = await store.startStep({ owner: input.analyst.identity, stepId: input.stepId, ordinal: input.ordinal,
    attempt: input.analyst.attemptCount, inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: {}, now: now() })
  const router = sourceProofRouter(input.runtimePool, input.analyst)
  const options = {
    identity: input.analyst.identity, scope: { userId: input.analyst.root.userId },
    goal: "Analyze an owned Objective source listing",
    snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] },
    contextBuilder: { build: async () => { throw new Error("fixture_model_context_unused") } },
    store: executionStore(store, input.beforeProof),
    model: { id: "unused-analyst-source-proof-fixture-model", profile: {} as never, async *stream() { throw new Error("fixture_model_unused") } },
    tools: [], executeTool: createToolRouterExecutor(router), actorRole: "subagent", capabilities: ["read"], now,
    idFactory: (prefix: string) => prefix,
  } satisfies TurnExecutionOptions
  const writer = new TurnExecutionEventWriter(options)
  let receipt: PersistedToolExecutionReceipt | undefined
  const result = await executeToolWithItems(options, writer, step, { id: input.callId, name: "jobs.get", arguments: { jobId: input.jobId } }, now,
    undefined, value => { receipt = value })
  return { result, receipt }
}

describeWithPostgres("PostgreSQL private tool-result persistence (P1 slice)", () => {
  const ownerA = fixture("owner-a")
  const ownerB = fixture("owner-b")
  const ownerC = fixture("prepare-restart")
  const ownerProof = fixture("source-proof")
  const ownerAnalyst = fixture("objective-analyst-source-proof")
  const scheduledPrepare = scheduledPrepareFixture(ownerC)
  const scoutProof = scoutProofFixture(ownerProof)
  const analystProof = analystProofFixture(ownerAnalyst)
  let adminPool: PgPool | undefined
  let writerPool: PgPool | undefined
  let readerPool: PgPool | undefined
  let writer: ToolResultReferenceRepository
  let reader: ToolResultReferenceRepository
  let resultId: string
  const writerBackendPids: number[] = []
  const readerBackendPids: number[] = []

  beforeAll(async () => {
    adminPool = new PgPool({ connectionString: databaseUrl!, max: 2 })
    await adminPool.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${RUNTIME_ROLE}') THEN
        CREATE ROLE ${RUNTIME_ROLE} NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS;
      END IF;
    END $$`)
    await adminPool.query(`ALTER ROLE ${RUNTIME_ROLE} NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS`)
    await adminPool.query(`GRANT SELECT ON "agent_sessions", "agent_turns", "agent_steps", "agent_items", "sub_agent_tasks" TO ${RUNTIME_ROLE}`)
    await adminPool.query(`GRANT UPDATE ("id") ON "agent_sessions", "agent_turns", "agent_steps", "sub_agent_tasks" TO ${RUNTIME_ROLE}`)
    await adminPool.query(`GRANT SELECT ON "Job" TO ${RUNTIME_ROLE}`)
    await adminPool.query(`GRANT INSERT ON "agent_steps", "agent_items", "agent_events", "agent_outbox" TO ${RUNTIME_ROLE}`)
    await adminPool.query(`GRANT UPDATE ("eventSequence") ON "agent_sessions" TO ${RUNTIME_ROLE}`)
    await adminPool.query(`GRANT UPDATE ("status", "phase", "content", "revision", "startedAt", "completedAt", "updatedAt") ON "agent_items" TO ${RUNTIME_ROLE}`)
    await adminPool.query(`GRANT SELECT ON "agent_events", "agent_outbox" TO ${RUNTIME_ROLE}`)
    await adminPool.query(`GRANT SELECT, INSERT ON "agent_tool_result_references" TO ${RUNTIME_ROLE}`)
    await adminPool.query(`GRANT UPDATE ("id") ON "agent_tool_result_references" TO ${RUNTIME_ROLE}`)
    await adminPool.query(`GRANT SELECT, INSERT ON "agent_tool_source_proofs" TO ${RUNTIME_ROLE}`)
    await seedOwner(adminPool, ownerA)
    await seedOwner(adminPool, ownerB)
    await seedOwner(adminPool, ownerProof)
    await seedOwner(adminPool, ownerAnalyst)
    await seedScoutProofTask(adminPool, scoutProof)
    await seedAnalystProofTask(adminPool, analystProof)

    writerPool = new PgPool({ connectionString: databaseUrl!, max: 1 })
    writer = createToolResultReferenceRepository(runtimePool(writerPool, writerBackendPids))
    readerPool = new PgPool({ connectionString: databaseUrl!, max: 1 })
    reader = createToolResultReferenceRepository(runtimePool(readerPool, readerBackendPids))
  })

  afterAll(async () => {
    await writerPool?.end()
    await readerPool?.end()
    if (adminPool) {
      await adminPool.query(`DELETE FROM "User" WHERE "id" = ANY($1::text[])`, [[ownerA.userId, ownerB.userId, ownerC.userId, ownerProof.userId, ownerAnalyst.userId]])
      await adminPool.end()
    }
  })

  it("persists across a new pool and enforces owner-scoped RLS for reads", async () => {
    const roleState = await readerPool!.connect()
    try {
      await setRuntimeRole(roleState)
      const result = await roleState.query<{
        isSuperuser: boolean
        bypassesRls: boolean
        ownsTable: boolean
        tableRlsEnabled: boolean
        rowSecurityActive: boolean
      }>(`SELECT role.rolsuper AS "isSuperuser", role.rolbypassrls AS "bypassesRls",
          pg_get_userbyid(relation.relowner) = current_user AS "ownsTable", relation.relrowsecurity AS "tableRlsEnabled",
          row_security_active(relation.oid) AS "rowSecurityActive"
        FROM pg_roles role CROSS JOIN pg_class AS relation
        WHERE role.rolname = current_user AND relation.oid = 'agent_tool_result_references'::regclass`)
      expect(result.rows[0]).toEqual({
        isSuperuser: false,
        bypassesRls: false,
        ownsTable: false,
        tableRlsEnabled: true,
        rowSecurityActive: true,
      })
    } finally {
      roleState.release()
    }

    const input: PutToolResultInput = {
      stepId: ownerA.stepId,
      toolCallId: `call-${randomUUID()}`,
      value: { private: "owner A durable tool result", nested: { status: "complete" } },
    }
    await seedToolCall(writerPool!, ownerA, input.toolCallId)
    const stored = await writer!.put(ownerA.owner, input)
    resultId = stored.id
    await writerPool!.end()
    writerPool = undefined

    const ownerARead = await reader!.read(ownerA.owner, { referenceId: resultId })
    expect(ownerARead).toMatchObject({
      ref: resultId,
      byteCount: stored.byteCount,
      sha256: stored.sha256,
      chunk: JSON.stringify({ nested: { status: "complete" }, private: "owner A durable tool result" }),
      nextCursor: null,
    })

    const policyProbe = await readerPool!.connect()
    try {
      await setRuntimeRole(policyProbe)
      await policyProbe.query("BEGIN")
      await policyProbe.query("SELECT set_config('app.user_id', $1, true)", [ownerB.userId])
      const rows = await policyProbe.query<{ id: string }>(
        `SELECT "id" FROM "agent_tool_result_references" WHERE "id" = $1`,
        [resultId],
      )
      expect(rows.rows).toEqual([])
      await policyProbe.query("COMMIT")
    } catch (error) {
      await policyProbe.query("ROLLBACK").catch(() => undefined)
      throw error
    } finally {
      policyProbe.release()
    }

    const ownerBRead = await reader!.read(ownerB.owner, { referenceId: resultId })
    expect(ownerBRead).toBeNull()
    expect(writerBackendPids[0]).toBeDefined()
    expect(readerBackendPids[0]).toBeDefined()
    expect(readerBackendPids[0]).not.toBe(writerBackendPids[0])
  })

  it("writes exact digest-only Scout Job proofs for inline and archived results, with rollback on source drift", async () => {
    const proofPool = new PgPool({ connectionString: databaseUrl!, max: 2 })
    const proofBackendPids: number[] = []
    const proofRuntimePool = runtimePool(proofPool, proofBackendPids)
    const makeJobId = () => `c${randomUUID().replaceAll("-", "").slice(0, 24)}`
    const inlineJobId = makeJobId(), archiveJobId = makeJobId(), raceJobId = makeJobId(), staleJobId = makeJobId()
    const inlineDescription = "Synthetic inline listing; contact inline@example.invalid for details."
    const archiveDescription = "Synthetic archived listing details. ".repeat(500)
    const raceDescription = "Synthetic source-drift listing."
    const staleDescription = "Synthetic stale-attempt listing."
    try {
      await seedSyntheticJob(adminPool!, ownerProof.userId, inlineJobId, inlineDescription)
      await seedSyntheticJob(adminPool!, ownerProof.userId, archiveJobId, archiveDescription)
      await seedSyntheticJob(adminPool!, ownerProof.userId, raceJobId, raceDescription)
      await seedSyntheticJob(adminPool!, ownerProof.userId, staleJobId, staleDescription)

      const inlineCallId = `source-inline-${randomUUID()}`
      const inlineRun = await runScoutJobGet({ adminPool: adminPool!, runtimePool: proofRuntimePool, scout: scoutProof,
        stepId: scoutProof.stepIds[0], callId: inlineCallId, jobId: inlineJobId })
      expect(inlineRun.result.status).toBe("completed")
      expect(inlineRun.receipt).toBeDefined()
      const inlineReceipt = inlineRun.receipt!
      expect(inlineReceipt.callItem.id).toBe(`task:${scoutProof.taskId}:item:tool-call:${inlineCallId}`)
      expect(inlineReceipt.resultItem.id).toBe(`task:${scoutProof.taskId}:item:tool-result:${inlineCallId}`)
      const expectedInlineJob: JobRecord = { id: inlineJobId, company: "Synthetic Test Employer", role: "Software Engineer",
        location: "Dublin", status: "saved", score: 87, url: "https://example.invalid/jobs/1455", description: inlineDescription,
        salary: "€70k-€90k", source: "greenhouse", keywords: "TypeScript, PostgreSQL" }
      const inlineDigest = jobSourceMaterialDigest(expectedInlineJob)
      expect(inlineDigest).toMatch(/^[a-f0-9]{64}$/)
      expect(inlineReceipt.result.output).toMatchObject({ job: { id: inlineJobId } })

      const inlineCallItem = await adminPool!.query<{ id: string; sessionId: string; turnId: string; taskId: string;
        stepId: string; type: string; status: string; revision: number; content: unknown }>(`SELECT "id", "sessionId", "turnId", "taskId",
          "stepId", "type", "status", "revision", "content" FROM "agent_items" WHERE "id" = $1`, [inlineReceipt.callItem.id])
      expect(inlineCallItem.rows).toHaveLength(1)
      expect(inlineCallItem.rows[0]).toMatchObject({ id: inlineReceipt.callItem.id, sessionId: ownerProof.sessionId,
        turnId: ownerProof.turnId, taskId: scoutProof.taskId, stepId: scoutProof.stepIds[0], type: "tool_call",
        status: "completed", revision: inlineReceipt.callItem.revision,
        content: { toolCallId: inlineCallId, toolName: "jobs.get", toolVersion: "1", status: "completed", errorCode: null,
          input: { jobId: inlineJobId } } })

      const inlineProof = await adminPool!.query<{ id: string; userId: string; sessionId: string; turnId: string; rootTaskId: string;
        taskId: string; attemptCount: number; stepId: string; toolCallId: string; resultItemId: string; resultItemRevision: number;
        jobId: string; proofSchemaVersion: string; materialDigest: string }>(`SELECT "id", "userId", "sessionId", "turnId", "rootTaskId", "taskId",
          "attemptCount", "stepId", "toolCallId", "resultItemId", "resultItemRevision", "jobId", "proofSchemaVersion", "materialDigest"
        FROM "agent_tool_source_proofs" WHERE "resultItemId" = $1`, [inlineReceipt.resultItem.id])
      expect(inlineProof.rows).toHaveLength(1)
      expect(inlineProof.rows[0]).toMatchObject({ userId: ownerProof.userId, sessionId: ownerProof.sessionId,
        turnId: ownerProof.turnId, rootTaskId: ownerProof.rootTaskId, taskId: scoutProof.taskId, attemptCount: 1,
        stepId: scoutProof.stepIds[0], toolCallId: inlineCallId,
        resultItemId: inlineReceipt.resultItem.id,
        resultItemRevision: 1, jobId: inlineJobId, proofSchemaVersion: SCOUT_JOB_SOURCE_PROOF_SCHEMA, materialDigest: inlineDigest })
      expect(JSON.stringify(inlineProof.rows[0])).not.toContain(inlineDescription)

      const archiveCallId = `source-archive-${randomUUID()}`
      const archiveRun = await runScoutJobGet({ adminPool: adminPool!, runtimePool: proofRuntimePool, scout: scoutProof,
        stepId: scoutProof.stepIds[1], callId: archiveCallId, jobId: archiveJobId })
      expect(archiveRun.result.status).toBe("completed")
      expect(archiveRun.receipt).toBeDefined()
      const archiveReceipt = archiveRun.receipt!
      expect(archiveReceipt.callItem.id).toBe(`task:${scoutProof.taskId}:item:tool-call:${archiveCallId}`)
      expect(archiveReceipt.resultItem.id).toBe(`task:${scoutProof.taskId}:item:tool-result:${archiveCallId}`)
      const archiveCallItem = await adminPool!.query<{ id: string; sessionId: string; turnId: string; taskId: string;
        stepId: string; type: string; status: string; revision: number; content: unknown }>(`SELECT "id", "sessionId", "turnId", "taskId",
          "stepId", "type", "status", "revision", "content" FROM "agent_items" WHERE "id" = $1`, [archiveReceipt.callItem.id])
      expect(archiveCallItem.rows).toHaveLength(1)
      expect(archiveCallItem.rows[0]).toMatchObject({ id: archiveReceipt.callItem.id, sessionId: ownerProof.sessionId,
        turnId: ownerProof.turnId, taskId: scoutProof.taskId, stepId: scoutProof.stepIds[1], type: "tool_call",
        status: "completed", revision: archiveReceipt.callItem.revision,
        content: { toolCallId: archiveCallId, toolName: "jobs.get", toolVersion: "1", status: "completed", errorCode: null,
          input: { jobId: archiveJobId } } })
      const archiveOutput = archiveReceipt.result.output
      expect(archiveOutput).toMatchObject({ $ref: expect.any(String), sizeBytes: expect.any(Number), sha256: expect.stringMatching(/^[a-f0-9]{64}$/) })
      const archiveReference = archiveOutput as { $ref: string; sizeBytes: number; sha256: string }
      const archiveRef = archiveReference.$ref
      const archiveRow = await adminPool!.query<{ id: string; userId: string; sessionId: string; turnId: string; stepId: string;
        taskId: string; toolCallId: string; sha256: string; byteCount: number; sanitizedJson: unknown }>(`SELECT "id", "userId", "sessionId", "turnId", "stepId", "taskId",
          "toolCallId", "sha256", "byteCount", "sanitizedJson" FROM "agent_tool_result_references" WHERE "id" = $1`, [archiveRef])
      expect(archiveRow.rows).toHaveLength(1)
      expect(archiveRow.rows[0]).toMatchObject({ id: archiveRef, userId: ownerProof.userId, sessionId: ownerProof.sessionId,
        turnId: ownerProof.turnId, stepId: scoutProof.stepIds[1], taskId: scoutProof.taskId, toolCallId: archiveCallId,
        sha256: archiveReference.sha256, byteCount: archiveReference.sizeBytes })
      expect(archiveRow.rows[0]!.byteCount).toBeGreaterThan(8 * 1024)
      const expectedArchiveJob: JobRecord = { ...expectedInlineJob, id: archiveJobId, description: archiveDescription }
      const archiveDigest = jobSourceMaterialDigest(expectedArchiveJob)
      const archiveProof = await adminPool!.query<{ userId: string; sessionId: string; turnId: string; rootTaskId: string;
        taskId: string; attemptCount: number; stepId: string; toolCallId: string; resultItemId: string; resultItemRevision: number;
        jobId: string; proofSchemaVersion: string; materialDigest: string }>(`SELECT "userId", "sessionId", "turnId", "rootTaskId", "taskId",
          "attemptCount", "stepId", "toolCallId", "resultItemId", "resultItemRevision", "jobId", "proofSchemaVersion", "materialDigest"
        FROM "agent_tool_source_proofs" WHERE "resultItemId" = $1`, [archiveReceipt.resultItem.id])
      expect(archiveProof.rows).toEqual([{ userId: ownerProof.userId, sessionId: ownerProof.sessionId, turnId: ownerProof.turnId,
        rootTaskId: ownerProof.rootTaskId, taskId: scoutProof.taskId, attemptCount: 1, stepId: scoutProof.stepIds[1],
        toolCallId: archiveCallId,
        resultItemId: archiveReceipt.resultItem.id, resultItemRevision: 1, jobId: archiveJobId,
        proofSchemaVersion: SCOUT_JOB_SOURCE_PROOF_SCHEMA, materialDigest: archiveDigest }])
      expect(JSON.stringify(archiveProof.rows[0])).not.toContain(archiveDescription)

      const columnResult = await adminPool!.query<{ columnName: string }>(`SELECT "column_name" AS "columnName"
        FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'agent_tool_source_proofs' ORDER BY ordinal_position`)
      expect(columnResult.rows.map(row => row.columnName)).toEqual([
        "id", "userId", "sessionId", "turnId", "rootTaskId", "taskId", "attemptCount", "stepId", "toolCallId",
        "resultItemId", "resultItemRevision", "jobId", "proofSchemaVersion", "materialDigest", "createdAt",
      ])

      const rlsProbe = await proofPool.connect()
      try {
        await setRuntimeRole(rlsProbe)
        await rlsProbe.query("BEGIN")
        await rlsProbe.query("SELECT set_config('app.user_id', $1, true)", [ownerB.userId])
        const hidden = await rlsProbe.query<{ id: string }>(`SELECT "id" FROM "agent_tool_source_proofs" WHERE "resultItemId" = $1`, [inlineReceipt.resultItem.id])
        expect(hidden.rows).toEqual([])
        const rlsState = await rlsProbe.query<{ enabled: boolean; active: boolean }>(`SELECT relation.relrowsecurity AS "enabled",
          row_security_active(relation.oid) AS "active" FROM pg_class AS relation
          WHERE relation.oid = 'agent_tool_source_proofs'::regclass`)
        expect(rlsState.rows).toEqual([{ enabled: true, active: true }])
        await rlsProbe.query("COMMIT")
      } catch (error) {
        await rlsProbe.query("ROLLBACK").catch(() => undefined)
        throw error
      } finally { rlsProbe.release() }

      const revisionChange = await adminPool!.query<{ revision: number }>(`UPDATE "agent_items" SET "revision" = "revision" + 1
        WHERE "id" = $1 AND "status" = 'completed' AND "revision" = 1 RETURNING "revision"`, [inlineReceipt.resultItem.id])
      expect(revisionChange.rows).toEqual([{ revision: 2 }])
      const unchangedProof = await adminPool!.query<{ resultItemRevision: number; materialDigest: string }>(`SELECT "resultItemRevision", "materialDigest"
        FROM "agent_tool_source_proofs" WHERE "resultItemId" = $1`, [inlineReceipt.resultItem.id])
      expect(unchangedProof.rows).toEqual([{ resultItemRevision: 1, materialDigest: inlineDigest }])

      const raceCallId = `source-race-${randomUUID()}`
      const raceResultItemId = `task:${scoutProof.taskId}:item:tool-result:${raceCallId}`
      let racedJobOwner = false
      const afterCandidate = async (sql: string, values: readonly unknown[] | undefined) => {
        if (racedJobOwner || !sql.includes(`result_item."status" = 'started'`)
          || values?.[9] !== raceResultItemId || values?.[11] !== raceJobId) return
        const moved = await adminPool!.query(`UPDATE "Job" SET "userId" = $2 WHERE "id" = $1 AND "userId" = $3`,
          [raceJobId, ownerB.userId, ownerProof.userId])
        expect(moved.rowCount).toBe(1)
        racedJobOwner = true
      }
      await expect(runScoutJobGet({ adminPool: adminPool!, runtimePool: proofRuntimePool, scout: scoutProof,
        observerPool: proofPool, stepId: scoutProof.stepIds[2], callId: raceCallId, jobId: raceJobId, afterQuery: afterCandidate }))
        .rejects.toMatchObject({ name: "TurnEnginePersistenceConflict" })
      expect(racedJobOwner).toBe(true)
      const raceItem = await adminPool!.query<{ status: string; revision: number }>(`SELECT "status", "revision" FROM "agent_items" WHERE "id" = $1`, [raceResultItemId])
      expect(raceItem.rows).toEqual([{ status: "started", revision: 0 }])
      const raceProof = await adminPool!.query(`SELECT "id" FROM "agent_tool_source_proofs" WHERE "resultItemId" = $1`, [raceResultItemId])
      expect(raceProof.rows).toEqual([])

      const staleCallId = `source-stale-${randomUUID()}`
      const staleResultItemId = `task:${scoutProof.taskId}:item:tool-result:${staleCallId}`
      let changedAttempt = false
      const staleAttempt = async (update: Parameters<TurnExecutionStore["updateItem"]>[0]) => {
        if (changedAttempt || update.itemId !== staleResultItemId || update.jobSourceProof?.jobId !== staleJobId) return
        const changed = await adminPool!.query(`UPDATE "sub_agent_tasks" SET "attemptCount" = 2
          WHERE "id" = $1 AND "attemptCount" = 1`, [scoutProof.taskId])
        expect(changed.rowCount).toBe(1)
        changedAttempt = true
      }
      await expect(runScoutJobGet({ adminPool: adminPool!, runtimePool: proofRuntimePool, scout: scoutProof,
        stepId: scoutProof.stepIds[3], callId: staleCallId, jobId: staleJobId, beforeProof: staleAttempt }))
        .rejects.toMatchObject({ name: "TurnEnginePersistenceConflict" })
      expect(changedAttempt).toBe(true)
      const staleItem = await adminPool!.query<{ status: string; revision: number }>(`SELECT "status", "revision" FROM "agent_items" WHERE "id" = $1`, [staleResultItemId])
      expect(staleItem.rows).toEqual([{ status: "started", revision: 0 }])
      const staleProof = await adminPool!.query(`SELECT "id" FROM "agent_tool_source_proofs" WHERE "resultItemId" = $1`, [staleResultItemId])
      expect(staleProof.rows).toEqual([])
      expect(proofBackendPids.length).toBeGreaterThan(0)
    } finally { await proofPool.end() }
  }, 30_000)

  const wavesFlagAvailable = Object.prototype.hasOwnProperty.call(resolveProductionAgentFlags({
    ENABLE_AGENT_TASK_GRAPH_PLANNING: "1", ENABLE_AGENT_CHILD_EXECUTION: "1", ENABLE_AGENT_WAIT_RESOLVER: "1",
    ENABLE_AGENT_OBJECTIVE_TAILOR_WAVES: "1",
  }), "objectiveTailorWavesEnabled")

  it.skipIf(!wavesFlagAvailable)("persists exact Objective Analyst raw material only while the server waves profile remains current", async () => {
    const featureKeys = ["ENABLE_AGENT_TASK_GRAPH_PLANNING", "ENABLE_AGENT_CHILD_EXECUTION", "ENABLE_AGENT_WAIT_RESOLVER",
      "ENABLE_AGENT_OBJECTIVE_TAILOR_WAVES"] as const
    const previous = featureKeys.map(key => process.env[key])
    featureKeys.forEach(key => { process.env[key] = "1" })
    const proofPool = new PgPool({ connectionString: databaseUrl!, max: 2 })
    const proofRuntimePool = runtimePool(proofPool, [])
    const makeJobId = () => `c${randomUUID().replaceAll("-", "").slice(0, 24)}`
    const validJobId = makeJobId(), driftJobId = makeJobId()
    const validDescription = "Synthetic Objective listing with private raw contact valid@example.invalid."
    const driftDescription = "Synthetic Objective listing whose profile changes before commit."
    try {
      await seedSyntheticJob(adminPool!, ownerAnalyst.userId, validJobId, validDescription)
      await seedSyntheticJob(adminPool!, ownerAnalyst.userId, driftJobId, driftDescription)
      const callId = `analyst-source-${randomUUID()}`
      const run = await runAnalystJobGet({ runtimePool: proofRuntimePool, analyst: analystProof,
        stepId: analystProof.stepIds[0], ordinal: 0, callId, jobId: validJobId })
      expect(run.result.status).toBe("completed")
      expect(run.receipt).toBeDefined()
      const receipt = run.receipt!
      expect(receipt.result.output).toMatchObject({ job: { id: validJobId } })
      const digest = analystJobSourceMaterialDigest({ id: validJobId, company: "Synthetic Test Employer", role: "Software Engineer",
        location: "Dublin", status: "saved", score: 87, url: "https://example.invalid/jobs/1455",
        description: validDescription, salary: "€70k-€90k", source: "greenhouse", keywords: "TypeScript, PostgreSQL" })
      expect(digest).toMatch(/^[a-f0-9]{64}$/)
      const proof = await adminPool!.query<{ userId: string; sessionId: string; turnId: string; rootTaskId: string;
        taskId: string; attemptCount: number; stepId: string; toolCallId: string; resultItemId: string; resultItemRevision: number;
        jobId: string; proofSchemaVersion: string; materialDigest: string }>(`SELECT "userId", "sessionId", "turnId", "rootTaskId", "taskId",
          "attemptCount", "stepId", "toolCallId", "resultItemId", "resultItemRevision", "jobId", "proofSchemaVersion", "materialDigest"
        FROM "agent_tool_source_proofs" WHERE "resultItemId" = $1`, [receipt.resultItem.id])
      expect(proof.rows).toEqual([{ userId: ownerAnalyst.userId, sessionId: ownerAnalyst.sessionId, turnId: ownerAnalyst.turnId,
        rootTaskId: ownerAnalyst.rootTaskId, taskId: analystProof.taskId, attemptCount: analystProof.attemptCount,
        stepId: analystProof.stepIds[0], toolCallId: callId, resultItemId: receipt.resultItem.id,
        resultItemRevision: receipt.resultItem.revision, jobId: validJobId, proofSchemaVersion: ANALYST_JOB_SOURCE_PROOF_SCHEMA,
        materialDigest: digest }])
      expect(JSON.stringify(proof.rows[0])).not.toContain(validDescription)

      const staleCallId = `analyst-profile-drift-${randomUUID()}`
      const staleResultId = `task:${analystProof.taskId}:item:tool-result:${staleCallId}`
      let changedProfile = false
      const changeObjectiveProfile = async (input: Parameters<TurnExecutionStore["updateItem"]>[0]) => {
        if (changedProfile || input.itemId !== staleResultId || input.jobSourceProof?.jobId !== driftJobId) return
        const changed = await adminPool!.query(`UPDATE "agent_turns" SET "budgetSnapshot" = $2::jsonb WHERE "id" = $1`,
          [ownerAnalyst.turnId, JSON.stringify({ objectiveTailorProfile: "agent-harness.v2.objective-tailor-execution-budget.v1", limits: { maxSteps: 95 } })])
        expect(changed.rowCount).toBe(1)
        changedProfile = true
      }
      await expect(runAnalystJobGet({ runtimePool: proofRuntimePool, analyst: analystProof,
        stepId: analystProof.stepIds[1], ordinal: 1, callId: staleCallId, jobId: driftJobId,
        beforeProof: changeObjectiveProfile })).rejects.toMatchObject({ name: "TurnEnginePersistenceConflict" })
      expect(changedProfile).toBe(true)
      const staleItem = await adminPool!.query<{ status: string; revision: number }>(`SELECT "status", "revision" FROM "agent_items" WHERE "id" = $1`, [staleResultId])
      expect(staleItem.rows).toEqual([{ status: "started", revision: 0 }])
      const staleProof = await adminPool!.query(`SELECT "id" FROM "agent_tool_source_proofs" WHERE "resultItemId" = $1`, [staleResultId])
      expect(staleProof.rows).toEqual([])
    } finally {
      featureKeys.forEach((key, index) => {
        const value = previous[index]
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      })
      await proofPool.end()
    }
  }, 30_000)

  it("persists a large Prepare receipt across a Worker restart with the exact attempt and tool-call binding", async () => {
    await seedOwner(adminPool!, ownerC)
    await seedScheduledPrepareTask(adminPool!, scheduledPrepare)
    const toolCallId = `prepare-${randomUUID()}`
    await seedScheduledPrepareToolCall(adminPool!, scheduledPrepare, toolCallId)
    const source = "scheduled.application.prepare" as CanonicalToolSourceName
    const value = largePrepareReceipt(scheduledPrepare.taskId, scheduledPrepare.attemptCount)
    const prepared = prepareToolResultJson(value, source, scheduledPrepare.taskId, scheduledPrepare.attemptCount)
    const readerCallId = `prepare-read-${randomUUID()}`
    expect(prepared.bytes).toBeGreaterThan(8 * 1024)
    expect(prepared.bytes).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES)

    const writerBackend: number[] = [], readerBackend: number[] = []
    let beforeRestartPool: PgPool | undefined = new PgPool({ connectionString: databaseUrl!, max: 1 })
    let afterRestartPool: PgPool | undefined = new PgPool({ connectionString: databaseUrl!, max: 1 })
    try {
      const beforeRestart = createToolResultReferenceRepository(runtimePool(beforeRestartPool, writerBackend))
      const stored = await beforeRestart.put(scheduledPrepare.owner, {
        stepId: scheduledPrepare.stepId, toolCallId, value,
      })
      expect(stored.sanitizedJson).toEqual(prepared.value)
      expect(stored.taskId).toBe(scheduledPrepare.taskId)
      expect(stored.toolCallId).toBe(toolCallId)
      expect(stored.byteCount).toBe(prepared.bytes)
      expect(stored.sha256).toBe(prepared.sha256)
      expect(stored.sha256).toBe(createHash("sha256").update(canonicalJson(stored.sanitizedJson), "utf8").digest("hex"))

      await beforeRestartPool.end()
      beforeRestartPool = undefined
      const restartedOwnerId = `${scheduledPrepare.owner.lease.ownerId}-restarted`
      const restartedOwner = {
        kind: "task" as const,
        lease: { ...scheduledPrepare.owner.lease, ownerId: restartedOwnerId, leaseOwner: restartedOwnerId },
      }
      const rollover = await adminPool!.query<{ attemptCount: number; status: string }>(`UPDATE "sub_agent_tasks"
        SET "leaseOwner" = $2 WHERE "id" = $1 AND "status" = 'running' AND "attemptCount" = $3
        RETURNING "attemptCount", "status"`, [scheduledPrepare.taskId, restartedOwnerId, scheduledPrepare.attemptCount])
      expect(rollover.rows).toEqual([{ attemptCount: scheduledPrepare.attemptCount, status: "running" }])

      const afterRestart = createToolResultReferenceRepository(runtimePool(afterRestartPool, readerBackend))
      await expect(afterRestart.read(ownerC.owner, { referenceId: stored.id }, readerCallId))
        .rejects.toMatchObject({ code: "tool_result_fence_rejected" })
      await expect(afterRestart.read(scheduledPrepare.owner, { referenceId: stored.id }, readerCallId))
        .rejects.toMatchObject({ code: "tool_result_fence_rejected" })
      const retried = await afterRestart.put(restartedOwner, {
        stepId: scheduledPrepare.stepId, toolCallId, value,
      })
      expect(retried.id).toBe(stored.id)
      expect(retried.taskId).toBe(stored.taskId)
      expect(retried.sha256).toBe(stored.sha256)
      expect(retried.byteCount).toBe(stored.byteCount)
      const identityCount = await adminPool!.query<{ count: number }>(`SELECT COUNT(*)::int AS "count"
        FROM "agent_tool_result_references" WHERE "stepId" = $1 AND "toolCallId" = $2`, [scheduledPrepare.stepId, toolCallId])
      expect(identityCount.rows[0]?.count).toBe(1)

      const chunks: string[] = []
      let cursor: string | undefined
      let last: Awaited<ReturnType<typeof afterRestart.read>> = null
      for (let index = 0; index < Math.ceil(stored.byteCount / 2_048) + 2; index += 1) {
        last = await afterRestart.read(restartedOwner, {
          referenceId: stored.id, ...(cursor === undefined ? {} : { cursor }),
        }, readerCallId)
        expect(last).not.toBeNull()
        const encodedChunk = JSON.stringify(last)
        expect(encodedChunk).toBeTypeOf("string")
        expect(Buffer.byteLength(encodedChunk!, "utf8")).toBeLessThanOrEqual(MAX_TOOL_RESULT_READ_BYTES)
        expect(isVerifiedToolResultChunk(last, restartedOwner, readerCallId)).toBe(true)
        chunks.push(last!.chunk)
        if (last!.nextCursor === null) break
        cursor = last!.nextCursor
      }
      const encoded = chunks.join("")
      expect(last?.nextCursor).toBeNull()
      expect(encoded).toBe(prepared.encoded)
      expect(Buffer.byteLength(encoded, "utf8")).toBe(stored.byteCount)
      expect(createHash("sha256").update(encoded, "utf8").digest("hex")).toBe(stored.sha256)
      expect(writerBackend[0]).toBeDefined()
      expect(readerBackend[0]).toBeDefined()
      expect(readerBackend[0]).not.toBe(writerBackend[0])

      const reference = { $ref: stored.id, sizeBytes: stored.byteCount, sha256: stored.sha256 }
      const verificationScope = { userId: ownerC.userId, sessionId: ownerC.sessionId, turnId: ownerC.turnId,
        rootTaskId: ownerC.rootTaskId, taskId: scheduledPrepare.taskId, attemptCount: scheduledPrepare.attemptCount }
      await adminPool!.query(`UPDATE "sub_agent_tasks" SET "attemptCount" = $2 WHERE "id" = $1`, [
        scheduledPrepare.taskId, scheduledPrepare.attemptCount + 1,
      ])
      await expect(afterRestart.read(restartedOwner, { referenceId: stored.id }, readerCallId))
        .rejects.toMatchObject({ code: "tool_result_fence_rejected" })
      const staleVerificationClient = await afterRestartPool.connect()
      try {
        await setRuntimeRole(staleVerificationClient)
        await staleVerificationClient.query("BEGIN")
        await staleVerificationClient.query("SELECT set_config('app.user_id', $1, true)", [ownerC.userId])
        await expect(verifyScheduledPrepareToolResultReference(staleVerificationClient, {
          reference, scope: verificationScope, mode: { phase: "finish", ownerId: restartedOwner.lease.ownerId },
          stepId: scheduledPrepare.stepId, toolCallId, expectedResult: value,
        })).resolves.toBeNull()
        await staleVerificationClient.query("COMMIT")
      } catch (error) {
        await staleVerificationClient.query("ROLLBACK").catch(() => undefined)
        throw error
      } finally {
        staleVerificationClient.release()
      }
      await adminPool!.query(`UPDATE "sub_agent_tasks" SET "attemptCount" = $2 WHERE "id" = $1`, [
        scheduledPrepare.taskId, scheduledPrepare.attemptCount,
      ])

      await adminPool!.query(`UPDATE "agent_steps" SET "status" = 'completed' WHERE "id" = $1`, [scheduledPrepare.stepId])
      await adminPool!.query(`UPDATE "sub_agent_tasks" SET "status" = 'completed', "failureReason" = NULL,
        "leaseOwner" = NULL, "leaseExpiresAt" = NULL WHERE "id" = $1`, [scheduledPrepare.taskId])
      const verificationClient = await afterRestartPool.connect()
      try {
        await setRuntimeRole(verificationClient)
        await verificationClient.query("BEGIN")
        await verificationClient.query("SELECT set_config('app.user_id', $1, true)", [ownerC.userId])
        const verificationInput = { reference, scope: verificationScope, mode: { phase: "persisted_gate" as const },
          stepId: scheduledPrepare.stepId, toolCallId, expectedResult: value }
        await expect(verifyScheduledPrepareToolResultReference(verificationClient, verificationInput)).resolves.toEqual(value)
        await expect(verifyScheduledPrepareToolResultReference(verificationClient, {
          ...verificationInput, toolCallId: `wrong-${toolCallId}`,
        })).resolves.toBeNull()
        await expect(verifyScheduledPrepareToolResultReference(verificationClient, {
          ...verificationInput, reference: { ...reference, sha256: "e".repeat(64) },
        })).resolves.toBeNull()
        await expect(verifyScheduledPrepareToolResultReference(verificationClient, {
          ...verificationInput, scope: { ...verificationScope, attemptCount: scheduledPrepare.attemptCount + 1 },
        })).resolves.toBeNull()
        await verificationClient.query("COMMIT")
      } catch (error) {
        await verificationClient.query("ROLLBACK").catch(() => undefined)
        throw error
      } finally {
        verificationClient.release()
      }
    } finally {
      await beforeRestartPool?.end()
      await afterRestartPool?.end()
    }
  })
})
