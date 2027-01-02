import { randomUUID } from "node:crypto"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { Pool } from "pg"
import type { HarnessModelRequest, ModelAdapter, ModelStreamEvent } from "@jobcopilot/agent-model"
import type { StepContext } from "../context/step-context-builder.js"
import { createPgTaskGraphCommandPort } from "../subagents/pg-task-graph-command-port.js"
import { PgSubagentTaskStore } from "../subagents/pg-store.js"
import { TASK_GRAPH_TEMPLATES } from "../subagents/task-graph-template-definitions.js"
import { taskGraphItemId } from "../subagents/task-graph-snapshot.js"
import { defaultSubagentPolicy, type PgSubagentPool, type SubagentPolicy } from "../subagents/types.js"
import type { TaskGraphScheduleInput } from "../subagents/task-graph-command-port.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { createPgTurnEngineStore } from "./turn-engine-store.js"
import { TurnEngine } from "./turn-engine.js"
import { cognitiveAgendaReceiptIdempotencyKey } from "./cognitive-agenda-receipt.js"
import { executionId, type TurnExecutionIdentity } from "./turn-execution-types.js"
import { ROOT_CHILD_STEP_BUDGET_ENABLED_ENV } from "./turn-engine-root-step-reservations.js"

const DATABASE_NAME = "applymate_agent_brain_ci"
const SAFE_DIAGNOSTIC_ERROR_CODES = new Set([
  "final_unverified", "step_limit", "model_incomplete", "persistence_conflict", "invalid_output",
  "budget_exhausted", "no_progress", "evidence_missing", "evidence_conflict", "business_precondition_failed",
  "turn_execution_failed", "root_step_budget_history_invalid",
  "discovery_memory_overflow", "root_budget_wait_all_terminal_evidence_unavailable", "root_budget_wait_target_limit",
  "root_budget_wait_target_deadline_unresolved", "root_budget_wait_scope_changed", "root_budget_wait_turn_fenced",
  "root_budget_wait_step_intent_invalid", "root_budget_wait_store_unavailable", "root_budget_wait_handoff_unavailable",
  "root_budget_wait_candidate_unknown_result", "root_budget_terminal_result_unavailable", "root_budget_wait_binding_conflict",
])
const FIXTURE_MODEL_PROFILE = {
  provider: "fixture", model: "fixture-model", nativeTools: true, structuredOutput: true, streaming: true, continuationCursor: false,
  supportsParallelTools: false, supportsStreamingToolArgs: true, supportsReasoningSummary: true, supportsResponseContinuation: false,
  supportsProviderConversation: false, supportsBackgroundResponse: false, maxContextTokens: null, maxOutputTokens: null, costClass: "low" as const,
}
const TYPED_SCOUT_VERIFICATION: NonNullable<TaskGraphScheduleInput["proposal"]["nodes"][number]["verification"]> = {
  schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION,
  role: "scout",
  criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }],
}

function rootStepFixtureIdFactory(turnId: string, rootStepId: string): (scoped: string) => string {
  const canonicalRootStepId = `turn:${turnId}:step:0`
  if (rootStepId !== canonicalRootStepId) throw new Error("root budget fixture Step id is not canonical")
  return scoped => scoped === canonicalRootStepId ? canonicalRootStepId : scoped
}

describe("shared Step budget fixture ID mapping", () => {
  it("reuses only the exact Root Step ID and keeps start and agenda event IDs distinct", () => {
    const turnId = "fixture-turn"
    const rootTaskId = "fixture-root"
    const rootStepId = `turn:${turnId}:step:0`
    const identity: TurnExecutionIdentity = {
      kind: "turn", userId: "fixture-user", sessionId: "fixture-session", turnId,
      taskId: rootTaskId, rootTaskId, ownerId: "fixture-owner", leaseVersion: 1,
      leaseExpiresAt: new Date("2099-01-01T00:00:00.000Z"),
    }
    const idFactory = rootStepFixtureIdFactory(turnId, rootStepId)
    const agendaKey = cognitiveAgendaReceiptIdempotencyKey(rootStepId)
    if (!agendaKey) throw new Error("canonical fixture agenda key unavailable")
    const mappedRootStepIds = [idFactory(rootStepId), idFactory(rootStepId)]
    const stepStartedId = idFactory(executionId(identity, `event:step-started:${rootStepId}`))
    const agendaEventId = idFactory(executionId(identity, `event:${agendaKey}`))

    expect(mappedRootStepIds).toEqual([rootStepId, rootStepId])
    expect(new Set([rootStepId, stepStartedId, agendaEventId]).size).toBe(3)
  })
})

function disposableDatabaseUrl(): string | null {
  const required = process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true"
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!value || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true") {
    if (required) throw new Error("Shared-step-budget PostgreSQL acceptance needs its explicitly disposable database")
    return null
  }
  const url = new URL(value)
  if (url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== "5432"
    || url.username !== "postgres" || url.password !== "postgres" || url.pathname !== `/${DATABASE_NAME}`
    || url.search || url.hash) throw new Error("Shared-step-budget acceptance accepts only the named loopback disposable database")
  return value
}

const databaseUrl = disposableDatabaseUrl()
const describePg = databaseUrl ? describe : describe.skip
const policy: SubagentPolicy = { ...defaultSubagentPolicy(), maxConcurrency: 128, maxFanOut: 128 }
const previousBudgetFlag = process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV]
let pool: Pool | undefined
let fixture: Fixture | undefined

type Fixture = {
  userId: string
  sessionId: string
  turnId: string
  rootTaskId: string
  rootStepId: string
  maxSteps: number
  turnOwner: string
  leaseStartedAt: Date
  leaseExpiresAt: Date
  policy: SubagentPolicy
  store: PgSubagentTaskStore
  commandPort: ReturnType<typeof createPgTaskGraphCommandPort>
}

type SideEffectSnapshot = {
  directWaitableSubtrees: number
  tasks: number
  steps: number
  graphItems: number
  events: number
  outbox: number
  dispatches: number
}

describePg("shared Root and child Step budget on disposable PostgreSQL", () => {
  beforeAll(async () => {
    process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV] = "true"
    pool = new Pool({ connectionString: databaseUrl!, max: 4 })
  })

  afterAll(async () => {
    await pool?.end()
    if (previousBudgetFlag === undefined) delete process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV]
    else process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV] = previousBudgetFlag
  })

  beforeEach(async () => {
    fixture = await seedFixture(pool!)
  })

  afterEach(async () => {
    if (!fixture || !pool) return
    await deleteFixture(fixture)
    fixture = undefined
  })

  it("commits an initial two-child TaskGraph plan with exact shared Step reservations", async () => {
    await deleteFixture(fixture!)
    fixture = await seedFixture(pool!, 7)
    const execution = await runRootUntilModel(fixture!)
    try {
      expect(await hasProductionAgenda(fixture!)).toBe(true)
      const before = await sideEffectSnapshot(fixture!)
      const receipt = await fixture!.commandPort.appendAndSchedule(planInput(fixture!, [
        { key: "planned-scout-a", templateId: "scout", goal: "Search for current roles A", successCriteria: ["Persist relevant results"], dependsOn: [], verification: TYPED_SCOUT_VERIFICATION },
        { key: "planned-scout-b", templateId: "scout", goal: "Search for current roles B", successCriteria: ["Persist relevant results"], dependsOn: [], verification: TYPED_SCOUT_VERIFICATION },
      ]))

      expect(receipt).toMatchObject({ status: "accepted", revision: 1, nodes: [
        { key: "planned-scout-a", status: "queued" }, { key: "planned-scout-b", status: "queued" },
      ] })
      expect(receipt.readyTaskIds).toHaveLength(2)
      expect(await waitableDirectSubtreeCount(fixture!)).toBe(2)
      const after = await sideEffectSnapshot(fixture!)
      expect(after.tasks).toBe(before.tasks + 2)
      expect(after.graphItems).toBe(1)
      expect(after.events).toBeGreaterThan(before.events)
      expect(after.outbox).toBeGreaterThan(before.outbox)
      expect(after.dispatches).toBe(before.dispatches + 2)
    } finally { execution.release(); await execution.done }
  })

  it("rolls back an over-budget initial two-child TaskGraph plan without durable side effects", async () => {
    await deleteFixture(fixture!)
    fixture = await seedFixture(pool!, 6)
    const execution = await runRootUntilModel(fixture!)
    try {
      expect(await hasProductionAgenda(fixture!)).toBe(true)
      const before = await sideEffectSnapshot(fixture!)
      await expect(fixture!.commandPort.appendAndSchedule(planInput(fixture!, [
        { key: "planned-scout-a", templateId: "scout", goal: "Search for current roles A", successCriteria: ["Persist relevant results"], dependsOn: [], verification: TYPED_SCOUT_VERIFICATION },
        { key: "planned-scout-b", templateId: "scout", goal: "Search for current roles B", successCriteria: ["Persist relevant results"], dependsOn: [], verification: TYPED_SCOUT_VERIFICATION },
      ]))).rejects.toMatchObject({ code: "budget_exhausted", metric: "steps", limit: 6, used: 1, attempted: 7 })

      expect(await sideEffectSnapshot(fixture!)).toEqual(before)
      expect(await waitableDirectSubtreeCount(fixture!)).toBe(0)
    } finally { execution.release(); await execution.done }
  })

  it("creates a retry reservation only when one exact concurrent claim advances the attempt", async () => {
    await deleteFixture(fixture!)
    fixture = await seedFixture(pool!, 6)
    const execution = await runRootUntilModel(fixture!)
    try {
      const receipt = await fixture!.commandPort.appendAndSchedule(planInput(fixture!))
      expect(receipt.readyTaskIds).toHaveLength(1)
      const taskId = receipt.readyTaskIds[0]!
      const first = await fixture!.store.claim({ taskId, sessionId: fixture!.sessionId, ownerId: `retry-first-${fixture!.userId}`,
        policy: fixture!.policy, now: new Date() })
      expect(first).toMatchObject({ attemptCount: 1, status: "running" })
      const ownerId = first?.leaseOwner
      if (!ownerId) throw new Error("First Scout attempt did not retain its exact lease owner")
      await expect(fixture!.store.finish({ taskId, sessionId: fixture!.sessionId, ownerId, attemptCount: 1, status: "failed",
        result: { status: "failed", errorCode: "fixture_retry" }, retryDisposition: "retryable", now: new Date() })).resolves.toBe("retrying")

      const beforeClaim = await pool!.query<{ attempt: number; state: string; terminalStatus: string | null }>(`SELECT "attempt", "state", "terminalStatus"
        FROM "agent_child_step_reservations" WHERE "userId" = $1 AND "sessionId" = $2 AND "turnId" = $3
          AND "rootTaskId" = $4 AND "taskId" = $5 ORDER BY "attempt"`,
      [fixture!.userId, fixture!.sessionId, fixture!.turnId, fixture!.rootTaskId, taskId])
      expect(beforeClaim.rows).toEqual([{ attempt: 1, state: "terminal", terminalStatus: "failed" }])
      await expect(fixture!.store.finish({ taskId, sessionId: fixture!.sessionId, ownerId, attemptCount: 1, status: "failed",
        result: { status: "failed", errorCode: "late_fixture_retry" }, retryDisposition: "retryable", now: new Date() })).resolves.toBeNull()

      await pool!.query(`UPDATE "sub_agent_tasks" SET "nextAttemptAt" = clock_timestamp() - INTERVAL '1 millisecond'
        WHERE "id" = $1 AND "sessionId" = $2 AND "status" = 'queued' AND "attemptCount" = 1`, [taskId, fixture!.sessionId])
      const claims = await Promise.all(["retry-a", "retry-b"].map(owner => fixture!.store.claim({ taskId, sessionId: fixture!.sessionId,
        ownerId: `${owner}-${fixture!.userId}`, policy: fixture!.policy, now: new Date() })))
      expect(claims.filter(Boolean)).toHaveLength(1)
      expect(claims.find(Boolean)).toMatchObject({ attemptCount: 2, status: "running" })
      const afterClaim = await pool!.query<{ attempt: number; state: string; claimedAt: Date | null; terminalStatus: string | null }>(`SELECT "attempt", "state", "claimedAt", "terminalStatus"
        FROM "agent_child_step_reservations" WHERE "userId" = $1 AND "sessionId" = $2 AND "turnId" = $3
          AND "rootTaskId" = $4 AND "taskId" = $5 ORDER BY "attempt"`,
      [fixture!.userId, fixture!.sessionId, fixture!.turnId, fixture!.rootTaskId, taskId])
      expect(afterClaim.rows).toHaveLength(2)
      expect(afterClaim.rows[0]).toMatchObject({ attempt: 1, state: "terminal", terminalStatus: "failed" })
      expect(afterClaim.rows[1]).toMatchObject({ attempt: 2, state: "reserved", terminalStatus: null })
      expect(afterClaim.rows[1]?.claimedAt).toBeInstanceOf(Date)
    } finally { execution.release(); await execution.done }
  })

  it("rejects a strict legacy child create when no validated TaskGraph anchor exists", async () => {
    const before = await sideEffectSnapshot(fixture!)
    await expect(createDirectChildren(fixture!, 1)).rejects.toThrow("root_step_budget_task_graph_authority_required")
    expect(await sideEffectSnapshot(fixture!)).toEqual(before)
  })

  it("rejects malformed Root wait manifests and cross-Turn root references in PostgreSQL", async () => {
    const grants = await pool!.query<{ candidateExecute: boolean; publicExecute: boolean }>(`SELECT
      has_function_privilege('applymate_candidate', 'public.agent_root_budget_wait_string_array_valid(jsonb,integer,integer)', 'EXECUTE')
        AND has_function_privilege('applymate_candidate', 'public.agent_root_budget_wait_matched_ids_valid(jsonb,jsonb)', 'EXECUTE')
        AND has_function_privilege('applymate_candidate', 'public.agent_root_budget_wait_consumed_input_ids_valid(jsonb)', 'EXECUTE') AS "candidateExecute",
      EXISTS (SELECT 1 FROM pg_proc AS proc CROSS JOIN LATERAL aclexplode(COALESCE(proc.proacl, acldefault('f', proc.proowner))) AS acl
        WHERE proc.oid IN ('public.agent_root_budget_wait_string_array_valid(jsonb,integer,integer)'::regprocedure,
          'public.agent_root_budget_wait_matched_ids_valid(jsonb,jsonb)'::regprocedure,
          'public.agent_root_budget_wait_consumed_input_ids_valid(jsonb)'::regprocedure)
          AND acl.grantee = 0 AND acl.privilege_type = 'EXECUTE') AS "publicExecute"`)
    expect(grants.rows[0]).toEqual({ candidateExecute: true, publicExecute: false })
    const valid = { targetTaskIds: ["target-a", "target-b"], matchedTaskIds: [] }
    await insertRootBudgetWait(fixture!, valid)
    const invalidCases = [
      { anchorRevision: null },
      { targetTaskIds: ["target-a", "target-a"] },
      { targetTaskIds: ["target-a", 7] },
      { targetTaskIds: { target: "target-a" } },
      { targetTaskIds: [" "] },
      { targetTaskIds: [] },
      { matchedTaskIds: ["target-a", "target-a"] },
      { matchedTaskIds: [7] },
      { matchedTaskIds: { matched: "target-a" } },
      { status: "ready" as const, matchedTaskIds: ["target-a"], resolved: true, result: { status: "ready" } },
      { status: "ready" as const, matchedTaskIds: ["target-a", "other-target"], resolved: true, result: { status: "ready" } },
    ]
    for (const invalid of invalidCases) {
      await expect(insertRootBudgetWait(fixture!, { ...valid, ...invalid })).rejects.toMatchObject({ code: "23514" })
    }

    const foreign = await seedForeignTurnRoot(fixture!)
    await expect(insertRootBudgetWait(fixture!, { ...valid, rootTaskId: foreign.rootTaskId })).rejects.toMatchObject({ code: "23503" })

    const emptyBindingWait = await insertRootBudgetWait(fixture!, valid)
    await expect(insertRootBudgetWaitBinding(fixture!, emptyBindingWait, [])).resolves.toBeUndefined()
    const fullBindingWait = await insertRootBudgetWait(fixture!, valid)
    await expect(insertRootBudgetWaitBinding(fixture!, fullBindingWait, Array.from({ length: 256 }, (_, index) => `input-${index}`)))
      .resolves.toBeUndefined()

    for (const invalidIds of ["not-an-array", [""], [" input-1"], ["input-1", 7], ["input-1", "input-1"],
      Array.from({ length: 257 }, (_, index) => `input-${index}`)]) {
      const wait = await insertRootBudgetWait(fixture!, valid)
      await expect(insertRootBudgetWaitBinding(fixture!, wait, invalidIds)).rejects.toMatchObject({ code: "23514" })
    }
  })
})

async function seedFixture(pool: Pool, maxSteps = 128): Promise<Fixture> {
  const suffix = randomUUID()
  const userId = `root-budget-user-${suffix}`
  const sessionId = `root-budget-session-${suffix}`
  const turnId = `root-budget-turn-${suffix}`
  const rootTaskId = `root-budget-root-${suffix}`
  const rootStepId = `turn:${turnId}:step:0`
  const turnOwner = `root-budget-owner-${suffix}`
  const budgetSnapshot = { limits: { maxSteps }, subagentPolicy: policy }

  await pool.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`,
    [userId, `${userId}@example.invalid`])
  await pool.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
    VALUES ($1, $2, 'shared Root child budget acceptance', 'running', 'test', CURRENT_TIMESTAMP)`, [sessionId, userId])
  const insertedTurn = await pool.query<{ leaseStartedAt: Date; leaseExpiresAt: Date }>(`INSERT INTO "agent_turns"
    ("id", "sessionId", "userId", "status", "source", "input", "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot",
     "leaseOwnerId", "leaseExpiresAt", "leaseStartedAt", "leaseVersion", "updatedAt")
    VALUES ($1, $2, $3, 'in_progress', 'user', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, $4::jsonb,
      $5, CURRENT_TIMESTAMP + INTERVAL '5 minutes', CURRENT_TIMESTAMP, 1, CURRENT_TIMESTAMP)
    RETURNING "leaseStartedAt", "leaseExpiresAt"`,
  [turnId, sessionId, userId, JSON.stringify(budgetSnapshot), turnOwner])
  const durableLease = insertedTurn.rows[0]
  if (!durableLease || !(durableLease.leaseStartedAt instanceof Date) || !(durableLease.leaseExpiresAt instanceof Date)) {
    throw new Error("root budget fixture did not persist its lease epoch")
  }
  const insertedRoot = await pool.query<{ leaseExpiresAt: Date }>(`INSERT INTO "sub_agent_tasks"
    ("id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth", "role", "taskType", "status", "goal",
     "constraints", "successCriteria", "allowedActions", "context", "expectedOutputSchema", "modelProfileSnapshot", "toolPolicySnapshot",
     "budgetSnapshot", "attemptCount", "maxAttempts", "leaseOwner", "leaseExpiresAt", "updatedAt")
    VALUES ($1, $2, $3, NULL, NULL, '/root', 0, 'orchestrator', 'root', 'running', 'shared Root child budget acceptance',
      '[]'::jsonb, '[]'::jsonb, $7::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
      $4::jsonb, 1, 2, $5, $6, CURRENT_TIMESTAMP) RETURNING "leaseExpiresAt"`,
  [rootTaskId, sessionId, turnId, JSON.stringify(budgetSnapshot), turnOwner, durableLease.leaseExpiresAt,
    JSON.stringify(["agent.plan", ...TASK_GRAPH_TEMPLATES.scout.allowedActions])])
  if (insertedRoot.rows.length !== 1 || !(insertedRoot.rows[0]?.leaseExpiresAt instanceof Date)
    || insertedRoot.rows[0].leaseExpiresAt.getTime() !== durableLease.leaseExpiresAt.getTime()) {
    throw new Error("root budget fixture Turn and Root leases do not share one epoch")
  }
  await pool.query(`UPDATE "sub_agent_tasks" SET "rootTaskId" = $1 WHERE "id" = $1`, [rootTaskId])
  await pool.query(`UPDATE "agent_turns" SET "rootTaskId" = $1 WHERE "id" = $2`, [rootTaskId, turnId])
  await pool.query(`INSERT INTO "agent_steps"
    ("id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "status", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot")
    VALUES ($1, $2, $3, $4, 1, 1, 'streaming', 0, '[]'::jsonb, '{}'::jsonb)`,
  [rootStepId, sessionId, turnId, rootTaskId])

  return {
    userId, sessionId, turnId, rootTaskId, rootStepId, maxSteps, turnOwner,
    leaseStartedAt: durableLease.leaseStartedAt, leaseExpiresAt: durableLease.leaseExpiresAt, policy,
    store: new PgSubagentTaskStore(pool as unknown as PgSubagentPool),
    commandPort: createPgTaskGraphCommandPort(pool as unknown as PgSubagentPool),
  }
}

type HeldRootExecution = Readonly<{ release(): void; done: ReturnType<TurnEngine["run"]> }>

async function runRootUntilModel(value: Fixture): Promise<HeldRootExecution> {
  const leaseResult = await pool!.query<{ turnStatus: string; leaseOwnerId: string; leaseVersion: number; leaseStartedAt: Date;
    leaseExpiresAt: Date; rootStatus: string; leaseOwner: string; attemptCount: number; rootLeaseExpiresAt: Date }>(`SELECT turn."status" AS "turnStatus", turn."leaseOwnerId",
      turn."leaseVersion", turn."leaseStartedAt", turn."leaseExpiresAt", root."status" AS "rootStatus",
      root."leaseOwner", root."attemptCount", root."leaseExpiresAt" AS "rootLeaseExpiresAt"
    FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = turn."userId"
    JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."sessionId" = turn."sessionId" AND root."turnId" = turn."id"
      AND root."rootTaskId" = root."id"
    WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3 AND turn."rootTaskId" = $4`,
  [value.turnId, value.sessionId, value.userId, value.rootTaskId])
  const persistedLease = leaseResult.rows[0]
  if (!persistedLease || persistedLease.turnStatus !== "in_progress" || persistedLease.leaseOwnerId !== value.turnOwner
    || persistedLease.leaseVersion !== 1 || !(persistedLease.leaseStartedAt instanceof Date)
    || !(persistedLease.leaseExpiresAt instanceof Date) || persistedLease.rootStatus !== "running"
    || persistedLease.leaseOwner !== value.turnOwner || Number(persistedLease.attemptCount) !== 1
    || !(persistedLease.rootLeaseExpiresAt instanceof Date)
    || persistedLease.leaseStartedAt.getTime() !== value.leaseStartedAt.getTime()
    || persistedLease.leaseExpiresAt.getTime() !== value.leaseExpiresAt.getTime()
    || persistedLease.rootLeaseExpiresAt.getTime() !== persistedLease.leaseExpiresAt.getTime()) {
    throw new Error("root budget fixture persisted lease epoch is not exact")
  }
  const priorData = await pool!.query<{ matchingSteps: number; otherSteps: number; items: number; events: number }>(`SELECT
    (SELECT COUNT(*)::int FROM "agent_steps" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "taskId" = $4) AS "matchingSteps",
    (SELECT COUNT(*)::int FROM "agent_steps" WHERE "sessionId" = $2 AND "turnId" = $3 AND "taskId" = $4 AND "id" <> $1) AS "otherSteps",
    (SELECT COUNT(*)::int FROM "agent_items" WHERE "sessionId" = $2 AND "turnId" = $3) AS "items",
    (SELECT COUNT(*)::int FROM "agent_events" WHERE "sessionId" = $2 AND "turnId" = $3) AS "events"`,
  [value.rootStepId, value.sessionId, value.turnId, value.rootTaskId])
  if (priorData.rows[0]?.matchingSteps !== 1 || priorData.rows[0]?.otherSteps !== 0
    || priorData.rows[0]?.items !== 0 || priorData.rows[0]?.events !== 0) {
    throw new Error("root budget fixture placeholder Step is not isolated from other durable data")
  }
  const removed = await pool!.query(`DELETE FROM "agent_steps" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "taskId" = $4`,
  [value.rootStepId, value.sessionId, value.turnId, value.rootTaskId])
  if (removed.rowCount !== 1) throw new Error("root budget fixture did not remove exactly its isolated placeholder Step")
  let markStarted!: () => void, unblockModel!: () => void
  const modelStarted = new Promise<void>(resolve => { markStarted = resolve })
  const modelRelease = new Promise<void>(resolve => { unblockModel = resolve })
  const model: ModelAdapter = {
    id: "shared-step-budget-fixture-model", profile: FIXTURE_MODEL_PROFILE,
    async *stream(_request: HarnessModelRequest): AsyncGenerator<ModelStreamEvent> {
      markStarted()
      await modelRelease
      yield { type: "text_delta", text: "The root budget fixture reached its real agenda gate." }
      yield { type: "completed", finishReason: "stop" }
    },
  }
  const controller = new AbortController()
  const done = new TurnEngine({
    lease: { userId: value.userId, sessionId: value.sessionId, turnId: value.turnId, ownerId: persistedLease.leaseOwnerId,
      leaseVersion: persistedLease.leaseVersion, leaseStartedAt: persistedLease.leaseStartedAt,
      leaseExpiresAt: persistedLease.leaseExpiresAt },
    scope: { userId: value.userId }, goal: "shared Root and child Step budget acceptance",
    snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] },
    contextBuilder: { build: async ({ sessionId, turnId, stepId }): Promise<StepContext> => ({
      schemaVersion: "agent-harness.v2", sessionId, turnId, stepId,
      inputThroughSequence: 0n, consumedInputIds: [], blocks: [], canonicalJson: "{}",
    }) },
    store: createPgTurnEngineStore(pool!), model, tools: [], executeTool: async () => { throw new Error("unexpected fixture tool call") },
    rootTaskId: value.rootTaskId, taskId: value.rootTaskId, actorRole: "orchestrator", maxSteps: value.maxSteps,
    budget: { maxSteps: value.maxSteps }, now: () => new Date(), signal: controller.signal,
    idFactory: rootStepFixtureIdFactory(value.turnId, value.rootStepId),
  }).run()
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    const outcome = await Promise.race([
      modelStarted.then(() => ({ kind: "model_started" as const })),
      done.then(result => ({ kind: "turn_resolved" as const, result }), () => ({ kind: "rejected" as const })),
      new Promise<{ kind: "timeout" }>(resolve => { timeout = setTimeout(() => resolve({ kind: "timeout" }), 10_000) }),
    ])
    if (outcome.kind !== "model_started") {
      controller.abort(new Error("root budget agenda model barrier did not open"))
      if (outcome.kind === "turn_resolved") {
        const code = typeof outcome.result.errorCode === "string" && SAFE_DIAGNOSTIC_ERROR_CODES.has(outcome.result.errorCode)
          ? outcome.result.errorCode : "other"
        const waitKind = outcome.result.waitKind ?? "none"
        const failureProjection = await readRootFailureProjection(value).catch(() => "failureProjection=unavailable")
        throw new Error([
          "root budget Turn resolved before model barrier",
          `status=${outcome.result.status}`,
          `code=${code}`,
          `steps=${outcome.result.stepCount}`,
          `calls=${outcome.result.toolCallCount}`,
          `waitKind=${waitKind}`,
          failureProjection,
        ].join(", "))
      }
      throw new Error(outcome.kind === "rejected"
        ? "root budget real execution rejected before its model barrier"
        : "root budget real execution did not reach its model barrier")
    }
    return { release: unblockModel, done }
  } catch (error: unknown) {
    unblockModel()
    await Promise.race([done.catch(() => undefined), new Promise(resolve => setTimeout(resolve, 5_000))])
    throw error
  } finally { if (timeout) clearTimeout(timeout) }
}

async function readRootFailureProjection(value: Fixture): Promise<string> {
  const result = await pool!.query<Record<string, unknown>>(`SELECT
      session."status" AS "sessionStatus", turn."status" AS "turnStatus", turn."error" AS "turnError",
      root."status" AS "rootStatus", root."failureReason" AS "rootFailureReason",
      step."status" AS "stepStatus", step."errorCode" AS "stepErrorCode",
      (SELECT COUNT(*)::int FROM "agent_events" AS event WHERE event."sessionId" = turn."sessionId" AND event."turnId" = turn."id"
        AND event."taskId" = root."id" AND event."correlationId" = $5 AND event."type" = 'step.started' AND event."actor" = 'orchestrator') AS "stepStartedEvents",
      (SELECT COUNT(*)::int FROM "agent_events" AS event WHERE event."sessionId" = turn."sessionId" AND event."turnId" = turn."id"
        AND event."taskId" = root."id" AND event."correlationId" = $5 AND event."type" = 'cognitive.agenda' AND event."actor" = 'orchestrator') AS "agendaEvents",
      (SELECT COUNT(*)::int FROM "agent_events" AS event WHERE event."sessionId" = turn."sessionId" AND event."turnId" = turn."id"
        AND event."taskId" = root."id" AND event."correlationId" = $5 AND event."type" = 'model.started' AND event."actor" = 'orchestrator') AS "modelStartedEvents",
      (SELECT COUNT(*)::int FROM "agent_events" AS event WHERE event."sessionId" = turn."sessionId" AND event."turnId" = turn."id"
        AND event."taskId" = root."id" AND event."type" = 'turn.failed' AND event."actor" = 'orchestrator') AS "turnFailedEvents",
      (SELECT MAX(event."payload"->>'errorCode') FROM "agent_events" AS event WHERE event."sessionId" = turn."sessionId" AND event."turnId" = turn."id"
        AND event."taskId" = root."id" AND event."type" = 'turn.failed' AND event."actor" = 'orchestrator') AS "turnFailedCode"
    FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = turn."userId"
    JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."sessionId" = turn."sessionId" AND root."turnId" = turn."id"
      AND root."rootTaskId" = root."id"
    LEFT JOIN "agent_steps" AS step ON step."id" = $5 AND step."sessionId" = turn."sessionId" AND step."turnId" = turn."id"
      AND step."taskId" = root."id"
    WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3 AND turn."rootTaskId" = $4`,
  [value.turnId, value.sessionId, value.userId, value.rootTaskId, value.rootStepId])
  const row = result.rows[0]
  if (!row) return "failureStage=scope_unavailable"
  const stepStarted = Number(row.stepStartedEvents ?? 0), agenda = Number(row.agendaEvents ?? 0), modelStarted = Number(row.modelStartedEvents ?? 0)
  const failureStage = row.stepStatus == null ? "before_step_row" : stepStarted === 0 ? "before_step_started"
    : agenda === 0 ? "before_agenda" : modelStarted === 0 ? "before_model_started" : "after_model_started"
  const category = (candidate: unknown): string => typeof candidate === "string" && SAFE_DIAGNOSTIC_ERROR_CODES.has(candidate)
    ? candidate : candidate == null ? "none" : "other"
  const status = (candidate: unknown): string => typeof candidate === "string"
    && ["running", "in_progress", "waiting_for_dependency", "completed", "failed", "interrupted", "queued"].includes(candidate)
    ? candidate : candidate == null ? "none" : "other"
  return [
    `failureStage=${failureStage}`,
    `session=${status(row.sessionStatus)}`,
    `turn=${status(row.turnStatus)}`,
    `turnError=${category(row.turnError)}`,
    `root=${status(row.rootStatus)}`,
    `rootFailure=${category(row.rootFailureReason)}`,
    `step=${status(row.stepStatus)}`,
    `stepError=${category(row.stepErrorCode)}`,
    `stepStarted=${stepStarted}`,
    `agenda=${agenda}`,
    `modelStarted=${modelStarted}`,
    `turnFailed=${Number(row.turnFailedEvents ?? 0)}`,
    `turnFailedCode=${category(row.turnFailedCode)}`,
  ].join(",")
}

async function hasProductionAgenda(value: Fixture): Promise<boolean> {
  const result = await pool!.query<{ count: number }>(`SELECT COUNT(*)::int AS "count" FROM "agent_events"
    WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "type" = 'cognitive.agenda'
      AND "correlationId" = $4 AND "itemId" IS NULL AND "actor" = 'orchestrator'`,
  [value.sessionId, value.turnId, value.rootTaskId, value.rootStepId])
  return result.rows[0]?.count === 1
}

async function deleteFixture(value: Fixture): Promise<void> {
  await pool!.query(`DELETE FROM "agent_outbox" WHERE "aggregateId" = $1`, [value.sessionId])
  await pool!.query(`DELETE FROM "User" WHERE "id" = $1`, [value.userId])
}

async function createDirectChildren(value: Fixture, count: number): Promise<string[]> {
  const childIds: string[] = []
  for (let index = 0; index < count; index += 1) {
    const child = await value.store.create({
      userId: value.userId,
      sessionId: value.sessionId,
      turnId: value.turnId,
      parentTaskId: value.rootTaskId,
      role: "scout",
      taskType: "job_search",
      goal: `Existing direct child ${index}`,
      allowedActions: ["jobs.search"],
      context: {},
      expectedOutputSchema: {},
      policy: value.policy,
    })
    childIds.push(child.id)
  }
  return childIds
}

function planInput(value: Fixture, nodes: TaskGraphScheduleInput["proposal"]["nodes"] = [
  { key: "planned-scout", templateId: "scout", goal: "Search for current roles", successCriteria: ["Persist relevant results"], dependsOn: [],
    verification: TYPED_SCOUT_VERIFICATION },
]): TaskGraphScheduleInput {
  return {
    scope: {
      userId: value.userId,
      sessionId: value.sessionId,
      turnId: value.turnId,
      rootTaskId: value.rootTaskId,
      parentTaskId: value.rootTaskId,
      stepId: value.rootStepId,
      turnLeaseOwner: value.turnOwner,
      turnLeaseVersion: 1,
      parentLeaseOwner: value.turnOwner,
      parentAttemptCount: 1,
    },
    proposal: { expectedRevision: 0, nodes },
    templates: { scout: TASK_GRAPH_TEMPLATES.scout },
  }
}

async function waitableDirectSubtreeCount(value: Fixture): Promise<number> {
  const result = await pool!.query<{ count: number }>(`WITH RECURSIVE tree("directTaskId", "taskId", "status") AS (
      SELECT task."id", task."id", task."status" FROM "sub_agent_tasks" AS task
      WHERE task."sessionId" = $1 AND task."turnId" = $2 AND task."rootTaskId" = $3 AND task."parentTaskId" = $3
      UNION ALL
      SELECT tree."directTaskId", child."id", child."status" FROM tree
      JOIN "sub_agent_tasks" AS child ON child."parentTaskId" = tree."taskId" AND child."sessionId" = $1
        AND child."turnId" = $2 AND child."rootTaskId" = $3
    )
    SELECT COUNT(DISTINCT "directTaskId")::int AS "count" FROM tree
    WHERE "status" NOT IN ('completed', 'failed', 'interrupted', 'cancelled', 'closed')`, [value.sessionId, value.turnId, value.rootTaskId])
  return result.rows[0]?.count ?? 0
}

async function sideEffectSnapshot(value: Fixture): Promise<SideEffectSnapshot> {
  const row = (await pool!.query<SideEffectSnapshot>(`SELECT
      (SELECT COUNT(*)::int FROM "sub_agent_tasks" AS task JOIN "agent_sessions" AS session
        ON session."id" = task."sessionId" AND session."userId" = $1
        WHERE task."sessionId" = $2 AND task."turnId" = $3 AND task."rootTaskId" = $4) AS "tasks",
      (SELECT COUNT(*)::int FROM "agent_steps" AS step JOIN "agent_sessions" AS session
        ON session."id" = step."sessionId" AND session."userId" = $1
        WHERE step."sessionId" = $2 AND step."turnId" = $3
          AND (step."taskId" = $4 OR EXISTS (SELECT 1 FROM "sub_agent_tasks" AS task
            WHERE task."id" = step."taskId" AND task."sessionId" = $2 AND task."turnId" = $3 AND task."rootTaskId" = $4))) AS "steps",
      (SELECT COUNT(*)::int FROM "agent_items" AS item WHERE item."sessionId" = $2 AND item."turnId" = $3
        AND item."id" = $5 AND item."taskId" = $4) AS "graphItems",
      (SELECT COUNT(*)::int FROM "agent_events" AS event WHERE event."sessionId" = $2 AND event."turnId" = $3) AS "events",
      (SELECT COUNT(*)::int FROM "agent_outbox" WHERE "aggregateId" = $2) AS "outbox",
      (SELECT COUNT(*)::int FROM "agent_outbox" WHERE "aggregateId" = $2 AND "topic" = 'agent.subagent.dispatch') AS "dispatches"`,
  [value.userId, value.sessionId, value.turnId, value.rootTaskId, taskGraphItemId(value.rootTaskId)])).rows[0]
  if (!row) throw new Error("shared-step-budget fixture could not read its scoped side-effect snapshot")
  return { ...row, directWaitableSubtrees: await waitableDirectSubtreeCount(value) }
}

async function insertRootBudgetWait(value: Fixture, overrides: Partial<{
  anchorRevision: number | null; targetTaskIds: unknown; matchedTaskIds: unknown; status: "waiting" | "ready"
  resolved: boolean; result: unknown; rootTaskId: string
}> = {}): Promise<{ waitId: string; stepId: string }> {
  const suffix = randomUUID(), stepId = `root-budget-wait-step-${suffix}`, waitId = `root-budget-wait-${suffix}`
  const ordinalResult = await pool!.query<{ ordinal: number | string }>(`SELECT COALESCE(MAX("ordinal"), 1) + 1 AS "ordinal"
    FROM "agent_steps" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3`,
  [value.sessionId, value.turnId, value.rootTaskId])
  const ordinal = Number(ordinalResult.rows[0]?.ordinal)
  if (!Number.isSafeInteger(ordinal) || ordinal < 2) throw new Error("root-budget-wait fixture could not allocate a unique Step ordinal")
  const anchorResult = await pool!.query<{ ordinal: number | string }>(`SELECT "ordinal" FROM "agent_steps"
    WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "taskId" = $4`,
  [value.rootStepId, value.sessionId, value.turnId, value.rootTaskId])
  const anchorOrdinal = Number(anchorResult.rows[0]?.ordinal)
  if (!Number.isSafeInteger(anchorOrdinal) || anchorOrdinal < 0) throw new Error("root-budget-wait fixture could not read its exact anchor Step")
  await pool!.query(`INSERT INTO "agent_steps"
    ("id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "status", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot")
    VALUES ($1, $2, $3, $4, $5, 1, 'queued', 0, '[]'::jsonb, '{}'::jsonb)`,
  [stepId, value.sessionId, value.turnId, value.rootTaskId, ordinal])
  await pool!.query(`INSERT INTO "agent_root_budget_waits"
    ("id", "userId", "sessionId", "turnId", "rootTaskId", "stepId", "idempotencyKey", "protocolVersion",
     "anchorKind", "anchorReceiptEventId", "anchorStepId", "anchorStepOrdinal", "anchorRevision", "targetTaskIds", "matchedTaskIds",
     "status", "deadlineAt", "resolvedAt", "result")
    VALUES ($1, $2, $3, $4, $5, $6, $7, 1, 'task_graph', $8, $9, $10, $11, $12::jsonb, $13::jsonb,
      $14, CURRENT_TIMESTAMP + INTERVAL '30 minutes', $15, $16::jsonb)`,
  [waitId, value.userId, value.sessionId, value.turnId, overrides.rootTaskId ?? value.rootTaskId, stepId, waitId,
    `root-budget-anchor-${suffix}`, value.rootStepId, anchorOrdinal, overrides.anchorRevision === undefined ? 1 : overrides.anchorRevision,
    JSON.stringify(overrides.targetTaskIds ?? ["target-a", "target-b"]), JSON.stringify(overrides.matchedTaskIds ?? []),
    overrides.status ?? "waiting", overrides.resolved ? new Date() : null,
    overrides.result === undefined ? null : JSON.stringify(overrides.result)])
  return { waitId, stepId }
}

async function insertRootBudgetWaitBinding(value: Fixture, wait: { waitId: string; stepId: string }, consumedInputIds: unknown): Promise<void> {
  await pool!.query(`INSERT INTO "agent_root_budget_wait_bindings"
    ("waitId", "userId", "sessionId", "turnId", "rootTaskId", "stepId", "inputThroughSequence", "consumedInputIds", "outcomeDigest", "contextDigest")
    VALUES ($1, $2, $3, $4, $5, $6, 0, $7::jsonb, $8, $9)`,
  [wait.waitId, value.userId, value.sessionId, value.turnId, value.rootTaskId, wait.stepId,
    JSON.stringify(consumedInputIds), "0".repeat(64), "1".repeat(64)])
}

async function seedForeignTurnRoot(value: Fixture): Promise<{ rootTaskId: string }> {
  const suffix = randomUUID(), turnId = `root-budget-foreign-turn-${suffix}`, rootTaskId = `root-budget-foreign-root-${suffix}`
  await pool!.query(`INSERT INTO "agent_turns"
    ("id", "sessionId", "userId", "status", "source", "input", "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot",
     "leaseOwnerId", "leaseExpiresAt", "leaseStartedAt", "leaseVersion", "completedAt", "updatedAt")
    VALUES ($1, $2, $3, 'failed', 'user', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
      NULL, NULL, NULL, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
  [turnId, value.sessionId, value.userId])
  await pool!.query(`INSERT INTO "sub_agent_tasks"
    ("id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth", "role", "taskType", "status", "goal",
     "constraints", "successCriteria", "allowedActions", "context", "expectedOutputSchema", "modelProfileSnapshot", "toolPolicySnapshot",
     "budgetSnapshot", "attemptCount", "maxAttempts", "failureReason", "completedAt", "leaseOwner", "leaseExpiresAt", "updatedAt")
    VALUES ($1, $2, $3, NULL, NULL, '/root', 0, 'orchestrator', 'root', 'failed', 'foreign root fixture',
      '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
      '{}'::jsonb, 1, 1, 'fixture terminal', CURRENT_TIMESTAMP, NULL, NULL, CURRENT_TIMESTAMP)`,
  [rootTaskId, value.sessionId, turnId])
  await pool!.query(`UPDATE "sub_agent_tasks" SET "rootTaskId" = $1 WHERE "id" = $1`, [rootTaskId])
  await pool!.query(`UPDATE "agent_turns" SET "rootTaskId" = $1 WHERE "id" = $2`, [rootTaskId, turnId])
  return { rootTaskId }
}
