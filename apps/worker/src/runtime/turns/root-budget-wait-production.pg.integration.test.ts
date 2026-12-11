import { randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { Queue } from "bullmq"
import { Redis } from "ioredis"
import { Pool, type PoolClient } from "pg"
import type { RepositoryJsonValue, TenantScope } from "@jobcopilot/agent-protocol"
import type { ModelAdapter, ModelCapabilityProfile } from "@jobcopilot/agent-model"
import { executionOwnerFence, type TurnExecutionOwnerFence } from "../execution-owner.js"
import { createPgContextOwnerFence, StepContextBuilder, type StepContext } from "../context/step-context-builder.js"
import { createPgInputClaimStore } from "../context/input-claim-store.js"
import { defaultSubagentPolicy, type PgSubagentPool, type SubagentPolicy } from "../subagents/types.js"
import { PgSubagentTaskStore } from "../subagents/pg-store.js"
import { createPgRootTaskStore } from "../subagents/root-task-store.js"
import { createRootBudgetWaitHandoff } from "../subagents/root-budget-wait-handoff.js"
import type { RootBudgetWaitPool } from "../subagents/root-budget-wait-db.js"
import { rootBudgetWaitContextInputFromOutcome } from "../subagents/root-budget-wait-model-request.js"
import { rootBudgetWaitCandidateStepId } from "../subagents/root-budget-wait-protocol.js"
import { resolveRootBudgetWait } from "../subagents/root-budget-wait-resolver.js"
import { createPgTaskGraphCommandPort } from "../subagents/pg-task-graph-command-port.js"
import { TASK_GRAPH_TEMPLATES } from "../subagents/task-graph-template-definitions.js"
import { parseTaskGraphSnapshot } from "../subagents/task-graph-snapshot.js"
import { taskGraphLifecycleKey, taskGraphProposalKey } from "../subagents/task-graph-receipt-keys.js"
import { buildCognitiveAgendaStepReceipt } from "./cognitive-agenda-progress-delta.js"
import { buildCognitiveActionAgenda } from "./cognitive-action-agenda.js"
import { COGNITIVE_AGENDA_EVENT_TYPE, cognitiveAgendaReceiptIdempotencyKey } from "./cognitive-agenda-receipt.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification-contract.js"
import { validateTaskGraphVerificationContract } from "../planning/task-graph-verification.js"
import { reconcilePendingSessionControls } from "../session-control/pause-recovery.js"
import { claimTurnLease, releaseTurnLease, type TurnJobPayload, type TurnLease } from "./lease.js"
import { createPgTurnEngineStore } from "./turn-engine-store.js"
import { runAdmittedModelStep } from "./admitted-model-step.js"
import { replayRootBudgetCandidateStart } from "./turn-execution-root-budget-wait.js"
import { TurnExecutionEventWriter } from "./turn-execution-events.js"
import type { TurnExecutionOptions, TurnExecutionStore } from "./turn-execution-types.js"
import { buildModelRequest } from "./turn-engine-messages.js"
import { toRepositoryJson } from "./turn-engine-types.js"
import { ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, readRootStepReservations } from "./turn-engine-root-step-reservations.js"
import { CHILD_STEP_RESERVATION_POLICY, taskGraphChildStepReservationPolicy } from "./turn-engine-child-step-reservation-ledger.js"
import { TASK_GRAPH_SHARED_STEP_BUDGET_FAILURE_REASON } from "../planning/task-graph-transition-rules.js"
import { dispatchPendingTurnOutbox, TURN_DISPATCH_TOPIC, turnJobId } from "./recovery-scanner.js"
import { RUNNABLE_SESSION } from "../session-gate.js"

const DATABASE_NAME = "applymate_agent_brain_ci"
const RUN_REDIS_INTEGRATION = process.env.RUN_AGENT_TURN_REDIS_INTEGRATION === "1"
// Invoke the production resolver transaction directly; this does not exercise bootstrap scanner wiring.
const PROFILE: ModelCapabilityProfile = {
  provider: "fixture", model: "fixture-model", nativeTools: false, structuredOutput: false, streaming: true,
  continuationCursor: false, supportsParallelTools: false, supportsStreamingToolArgs: false,
  supportsReasoningSummary: false, supportsResponseContinuation: false, supportsProviderConversation: false,
  supportsBackgroundResponse: false, maxContextTokens: null, maxOutputTokens: 512, costClass: "unknown",
}
const MODEL_SNAPSHOT: RepositoryJsonValue = { provider: PROFILE.provider, model: PROFILE.model }
const BUDGET_SNAPSHOT: RepositoryJsonValue = { limits: { maxSteps: 4 } }
const ROOT_BUDGET_WAIT_CHILD_NODE_KEY = "wait-target"
const SCOUT_VERIFICATION = {
  schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION,
  role: "scout",
  criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }],
} as const
const ANALYST_VERIFICATION = {
  schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION,
  role: "analyst",
  criteria: [{ id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } }],
} as const
const webRequire = createRequire(new URL("../../../../web/package.json", import.meta.url))

function withRootChildStepBudgetEnabled(test: () => Promise<void>): () => Promise<void> {
  return async () => {
    const previous = process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV]
    process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV] = "true"
    try { await test() }
    finally {
      if (previous === undefined) delete process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV]
      else process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV] = previous
    }
  }
}

type DisposablePrisma = { $disconnect(): Promise<void> }
type SessionControlService = Readonly<{ control(command: {
  sessionId: string; userId: string; clientMessageId: string; action: "pause" | "resume"
  expectedTurnId: string; expectedRevision: number
}): Promise<{ status: string; disposition: string }> }>
type InterruptService = Readonly<{ interrupt(command: {
  sessionId: string; userId: string; clientMessageId: string; source: "user"
  expectedTurnId: string | null; expectedRevision?: number | null
}): Promise<{ disposition: string; turnId: string }> }>
type WebServices = { prisma: DisposablePrisma; controls: SessionControlService; commands: InterruptService }
type Fixture = {
  suffix: string; userId: string; sessionId: string; turnId: string; rootTaskId: string
  rootStepId: string; childTaskId: string; childOwnerId: string; waitId: string
  siblingTaskId?: string; siblingOwnerId?: string
  policy: SubagentPolicy; taskStore: PgSubagentTaskStore
}
type RetryClaimIdentityRow = Readonly<{
  sessionMatches: unknown; turnMatches: unknown; rootMatches: unknown; childMatches: unknown; ownerClear: unknown
  waitIdRows: unknown; waitScopeRows: unknown; waitRootLinked: unknown; waitStatus: unknown
  childStatus: unknown; attemptCount: unknown; reservationRows: unknown
}>
type BoundRootBudgetCandidate = Readonly<{
  binding: Awaited<ReturnType<NonNullable<ReturnType<typeof createPgTurnEngineStore>["bindRootBudgetWakeCandidate"]>>>
  context: StepContext
}>
type SessionRowBarrier = { client: PoolClient; pid: number; released: boolean }

function disposableDatabaseUrl(): string | null {
  const required = process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true"
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!value || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true") {
    if (required) throw new Error("Root budget Wait acceptance needs its explicitly disposable database")
    return null
  }
  const url = new URL(value)
  if (url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== "5432"
    || url.username !== "postgres" || url.password !== "postgres" || url.pathname !== `/${DATABASE_NAME}`
    || url.search || url.hash) throw new Error("Root budget Wait acceptance accepts only the named loopback disposable database")
  return value
}

function dedicatedRedisUrl(): string | null {
  if (!RUN_REDIS_INTEGRATION) return null
  if (process.env.AGENT_TURN_REDIS_TEST_DISPOSABLE !== "true") {
    throw new Error("Root budget Wait dispatch acceptance requires an explicitly disposable Redis service")
  }
  const value = process.env.AGENT_TURN_REDIS_TEST_URL
  if (!value) throw new Error("AGENT_TURN_REDIS_TEST_URL is required when the Redis integration gate is enabled")
  const url = new URL(value)
  if (url.protocol !== "redis:" || !["127.0.0.1", "localhost", "::1"].includes(url.hostname)
    || url.port !== "6379" || url.pathname !== "/15" || url.username !== "" || url.password !== ""
    || url.search !== "" || url.hash !== "") {
    throw new Error("Root budget Wait dispatch acceptance accepts only a disposable loopback Redis DB 15 URL")
  }
  return value
}

const databaseUrl = disposableDatabaseUrl()
const redisUrl = dedicatedRedisUrl()
const describePg = databaseUrl ? describe : describe.skip
const itWithRedis = redisUrl ? it : it.skip
let pool: Pool | undefined
let fixture: Fixture | undefined

describePg("Root budget Wait production transactions on disposable PostgreSQL", () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl!, max: 6 })
  })

  afterAll(async () => { await pool?.end() })

  afterEach(async () => {
    if (!fixture || !pool) return
    await pool.query(`DELETE FROM "agent_outbox" WHERE "aggregateId" = $1`, [fixture.sessionId])
    await pool.query(`DELETE FROM "User" WHERE "id" = $1`, [fixture.userId])
    fixture = undefined
  })

  it("fails a retry whose exact fresh reservation no longer fits and wakes Root with the durable budget reason", withRootChildStepBudgetEnabled(async () => {
    expect(safeRetryClaimErrorCategory(Object.assign(new Error("private database detail"), {
      code: "23503", constraint: "agent_root_budget_waits_root_task_turn_session_fkey", table: "agent_root_budget_waits",
    }))).toBe("db=foreign_key;constraint=root_wait_root_scope;table=root_budget_waits")
    expect(safeRetryClaimErrorCategory(new Error("private database detail"))).not.toContain("private")
    fixture = await createWaitFixture(pool!, { maxSteps: 7, includeAnalyst: true })
    const scout = await fixture.taskStore.get(fixture.childTaskId, fixture.sessionId)
    if (!scout || scout.status !== "running" || !fixture.siblingTaskId || !fixture.siblingOwnerId) throw new Error("Retry witness child leases are incomplete")
    await expect(fixture.taskStore.finish({ taskId: fixture.childTaskId, sessionId: fixture.sessionId,
      ownerId: fixture.childOwnerId, attemptCount: scout.attemptCount, status: "failed",
      result: { status: "failed", errorCode: "fixture_retry" }, retryDisposition: "retryable", now: new Date() })).resolves.toBe("retrying")

    const before = await productionBudget(pool!, fixture)
    expect(before.usedSteps + before.childFirstSteps + before.rootContinuations + 2).toBeLessThanOrEqual(before.stepLimit)
    // Step ordinals are unique across this Turn, including the Root's persisted Steps.
    const latestStep = await pool!.query<{ ordinal: number | string }>(`SELECT COALESCE(MAX("ordinal"), -1) AS "ordinal"
      FROM "agent_steps" WHERE "sessionId" = $1 AND "turnId" = $2`, [fixture.sessionId, fixture.turnId])
    const lastOrdinal = Number(latestStep.rows[0]?.ordinal)
    if (!Number.isSafeInteger(lastOrdinal) || lastOrdinal < 2) throw new Error("Budget fixture Root Step ordinals are unavailable")
    for (let offset = 1; offset <= 3; offset++) {
      const ordinal = lastOrdinal + offset
      await pool!.query(`INSERT INTO "agent_steps"
        ("id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "status", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot", "startedAt", "completedAt")
        VALUES ($1, $2, $3, $4, $5, 1, 'completed', 0, '[]'::jsonb, $6::jsonb, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      [`root-budget-analyst-step-${fixture.suffix}-${ordinal}`, fixture.sessionId, fixture.turnId, fixture.siblingTaskId,
        ordinal, JSON.stringify(MODEL_SNAPSHOT)])
    }
    const analyst = await fixture.taskStore.get(fixture.siblingTaskId, fixture.sessionId)
    if (!analyst || analyst.status !== "running") throw new Error("Budget-consuming Analyst lease was lost")
    await expect(fixture.taskStore.finish({ taskId: fixture.siblingTaskId, sessionId: fixture.sessionId,
      ownerId: fixture.siblingOwnerId, attemptCount: analyst.attemptCount, status: "failed", failureReason: "fixture_sibling_failed",
      retryDisposition: "terminal", now: new Date() })).resolves.toBe("failed")
    const exhausted = await productionBudget(pool!, fixture)
    expect(exhausted.usedSteps + exhausted.childFirstSteps + exhausted.rootContinuations + 2).toBeGreaterThan(exhausted.stepLimit)

    await pool!.query(`UPDATE "sub_agent_tasks" SET "nextAttemptAt" = clock_timestamp() - INTERVAL '1 millisecond'
      WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $4
        AND "status" = 'queued' AND "attemptCount" = 1`, [fixture.childTaskId, fixture.sessionId, fixture.turnId, fixture.rootTaskId])
    const retryClaim = { taskId: fixture.childTaskId, sessionId: fixture.sessionId,
      ownerId: `${fixture.childOwnerId}-retry`, policy: fixture.policy, now: new Date() }
    const claimIdentityBefore = await safeRetryClaimIdentity(pool!, fixture)
    let claimResult: Awaited<ReturnType<typeof fixture.taskStore.claim>>
    try { claimResult = await fixture.taskStore.claim(retryClaim) }
    catch (error: unknown) {
      const claimIdentityAfter = await safeRetryClaimIdentity(pool!, fixture)
      throw new Error(`root_budget_retry_claim_failure; ${safeRetryClaimErrorCategory(error)}; before=${claimIdentityBefore}; after=${claimIdentityAfter}`)
    }
    expect(claimResult).toBeNull()
    const failed = await pool!.query<{ status: string; failureReason: string | null; completedAt: Date | null }>(`SELECT "status", "failureReason", "completedAt"
      FROM "sub_agent_tasks" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $4`,
    [fixture.childTaskId, fixture.sessionId, fixture.turnId, fixture.rootTaskId])
    expect(failed.rows).toEqual([{ status: "failed", failureReason: TASK_GRAPH_SHARED_STEP_BUDGET_FAILURE_REASON, completedAt: expect.any(Date) }])
    const event = await pool!.query<{ count: number; reason: string | null }>(`SELECT COUNT(*)::int AS "count",
        MAX(event."payload"->'event'->>'failureReason') AS "reason"
      FROM "agent_events" AS event WHERE event."sessionId" = $1 AND event."turnId" = $2
        AND event."taskId" = $3 AND event."type" = 'task.failed'`, [fixture.sessionId, fixture.turnId, fixture.childTaskId])
    expect(event.rows).toEqual([{ count: 1, reason: TASK_GRAPH_SHARED_STEP_BUDGET_FAILURE_REASON }])
    const attempts = await pool!.query<{ attempt: number; state: string; terminalStatus: string | null }>(`SELECT "attempt", "state", "terminalStatus"
      FROM "agent_child_step_reservations" WHERE "sessionId" = $1 AND "turnId" = $2 AND "rootTaskId" = $3 AND "taskId" = $4 ORDER BY "attempt"`,
    [fixture.sessionId, fixture.turnId, fixture.rootTaskId, fixture.childTaskId])
    expect(attempts.rows).toEqual([{ attempt: 1, state: "terminal", terminalStatus: "failed" }])
    expect(await fixture.taskStore.claim({ taskId: fixture.childTaskId, sessionId: fixture.sessionId,
      ownerId: `${fixture.childOwnerId}-duplicate`, policy: fixture.policy, now: new Date() })).toBeNull()
    expect(await pool!.query(`SELECT 1 FROM "agent_outbox" WHERE "topic" = 'agent.subagent.dispatch'
      AND "aggregateId" = $1 AND "idempotencyKey" = $2 AND "publishedAt" IS NULL`,
    [fixture.sessionId, `subagent-dispatch:${fixture.childTaskId}`])).toMatchObject({ rowCount: 0 })

    const resolution = await resolveRootBudgetWait({ pool: pool!, userId: fixture.userId, sessionId: fixture.sessionId,
      waitId: fixture.waitId, now: new Date() })
    expect(resolution).toMatchObject({ waitId: fixture.waitId, status: "ready", dispatched: true,
      outcome: { tasks: expect.arrayContaining([expect.objectContaining({ taskId: fixture.childTaskId,
        status: "failed", failureReason: null, failureCode: "budget_exhausted" })]) } })
    expect(JSON.stringify(rootBudgetWaitContextInputFromOutcome(resolution.outcome)?.projection)).toContain("budget_exhausted")
    expect(JSON.stringify(rootBudgetWaitContextInputFromOutcome(resolution.outcome)?.projection)).not.toContain(TASK_GRAPH_SHARED_STEP_BUDGET_FAILURE_REASON)
    await expect(resolveRootBudgetWait({ pool: pool!, userId: fixture.userId, sessionId: fixture.sessionId,
      waitId: fixture.waitId, now: new Date() })).resolves.toMatchObject({ waitId: fixture.waitId, status: "ready", dispatched: false,
        outcome: { tasks: expect.arrayContaining([expect.objectContaining({ taskId: fixture.childTaskId, failureCode: "budget_exhausted" })]) } })
    expect(await readWaitStatus(pool!, fixture)).toBe("ready")
    expect(await turnDispatchCount(pool!, fixture)).toBe(1)
  }), 30_000)

  itWithRedis("pause wins the Session row-lock queue, defers dispatch, and duplicate resume dispatches once", withRootChildStepBudgetEnabled(async () => {
    fixture = await createWaitFixture(pool!, { maxSteps: 6 })
    await finishChild(pool!, fixture)
    const pauseApplicationName = namedApplication(fixture.suffix, "pause")
    const resolverApplicationName = namedApplication(fixture.suffix, "pause-resolver")
    const web = await createWebServices(databaseUrl!, pauseApplicationName)
    const resolverPool = createNamedPool(databaseUrl!, resolverApplicationName)
    let barrier: SessionRowBarrier | undefined
    let barrierReleased = false
    let dispatchRedis: Redis | undefined
    let dispatchQueue: Queue<TurnJobPayload> | undefined
    let dispatchJobId: string | undefined
    let turnQueueMocked = false
    const pending: Promise<unknown>[] = []
    try {
      barrier = await holdSessionRow(pool!, fixture)
      const revision = await readTurnRevision(pool!, fixture.turnId)
      const pause = web.controls.control({ sessionId: fixture.sessionId, userId: fixture.userId,
        clientMessageId: `pause-${fixture.suffix}`, action: "pause", expectedTurnId: fixture.turnId, expectedRevision: revision })
      pending.push(pause)
      const pauseWaiterPid = await waitForRowLockWaiter(pool!, pauseApplicationName, [barrier.pid])
      const resolverState: ResolverDiagnostic = { state: "pending", errorCode: "none" }
      const resolve = trackRootBudgetWaitResolution({ pool: resolverPool, userId: fixture.userId, sessionId: fixture.sessionId,
        waitId: fixture.waitId, now: new Date() }, resolverState)
      pending.push(resolve)
      // PostgreSQL queues the later same-row request behind the earlier waiter; keep that chain anchored on the barrier.
      await waitForRowLockWaiter(pool!, resolverApplicationName, [pauseWaiterPid], resolverState)
      expect((await waitForRowLockWaiter(pool!, pauseApplicationName, [barrier.pid])) === pauseWaiterPid).toBe(true)
      await releaseSessionRow(barrier)
      barrierReleased = true
      await expect(pause).resolves.toMatchObject({ status: "pausing", disposition: "requested" })
      await expect(resolve).resolves.toMatchObject({ waitId: fixture.waitId, status: "ready", dispatched: false })
      expect(await readWaitStatus(pool!, fixture)).toBe("ready")
      expect(await turnDispatchCount(pool!, fixture)).toBe(0)
      const agendaEventId = await readRootAgendaEventId(pool!, fixture)
      const modelStartedEventId = await appendPauseModelEvent(pool!, fixture, "model.started", agendaEventId)
      expect(await reconcilePendingSessionControls(pool!)).toMatchObject({ scanned: 1, reconciled: 1, failed: 0 })
      expect(await readSessionStatus(pool!, fixture.sessionId)).toBe("pausing")
      expect(await pauseBlockedCallCount(pool!, fixture)).toBe(1)

      await appendPauseModelEvent(pool!, fixture, "model.completed", modelStartedEventId)
      expect(await reconcilePendingSessionControls(pool!)).toMatchObject({ scanned: 1, reconciled: 1, failed: 0 })
      expect(await readSessionStatus(pool!, fixture.sessionId)).toBe("paused")

      const resumeRevision = await readTurnRevision(pool!, fixture.turnId)
      const resumeCommand = { sessionId: fixture.sessionId, userId: fixture.userId,
        clientMessageId: `resume-${fixture.suffix}`, action: "resume" as const, expectedTurnId: fixture.turnId, expectedRevision: resumeRevision }
      await expect(web.controls.control(resumeCommand)).resolves.toMatchObject({ status: "resuming", disposition: "requested" })
      await expect(web.controls.control(resumeCommand)).resolves.toMatchObject({ status: "resuming", disposition: "duplicate" })
      const resumed = await reconcilePendingSessionControls(pool!)
      expect(resumed).toMatchObject({ scanned: 1, reconciled: 1, failed: 0 })
      expect(await readSessionStatus(pool!, fixture.sessionId)).toBe("running")
      expect(await turnDispatchCount(pool!, fixture)).toBe(1)
      await expect(web.controls.control(resumeCommand)).resolves.toMatchObject({ disposition: "duplicate" })
      expect(await reconcilePendingSessionControls(pool!)).toMatchObject({ scanned: 0, reconciled: 0, failed: 0 })
      expect(await turnDispatchCount(pool!, fixture)).toBe(1)
      const postResumeRepeat = await resolveRootBudgetWait({ pool: pool!, userId: fixture.userId, sessionId: fixture.sessionId,
        waitId: fixture.waitId, now: new Date() })
      expect(postResumeRepeat).toMatchObject({ waitId: fixture.waitId, status: "ready", dispatched: false })
      expect(await turnDispatchCount(pool!, fixture)).toBe(1)

      const dispatchRows = await readTurnDispatchRows(pool!, fixture)
      expect(dispatchRows).toHaveLength(1)
      const dispatchRow = dispatchRows[0]!
      expect(dispatchRow).toMatchObject({ topic: TURN_DISPATCH_TOPIC, aggregateId: fixture.sessionId,
        idempotencyKey: `turn-dispatch:${fixture.turnId}`, attemptCount: 0, publishedAt: null, lastError: null,
        payload: { turnId: fixture.turnId, sessionId: fixture.sessionId, ownerId: `root-budget-wait:${fixture.waitId}` } })
      const eligibleRows = await readEligiblePendingTurnDispatches(pool!)
      expect(eligibleRows).toEqual([{ id: dispatchRow.id, aggregateId: fixture.sessionId,
        payload: { turnId: fixture.turnId, sessionId: fixture.sessionId, ownerId: `root-budget-wait:${fixture.waitId}` } }])

      dispatchRedis = await connectDisposableRedis(redisUrl!)
      vi.doMock("../../redis.js", () => ({ redisConnection: dispatchRedis!, redisCommandConnection: dispatchRedis!,
        closeSharedRedisConnections: async () => undefined }))
      turnQueueMocked = true
      const { TURN_QUEUE_NAME } = await import("./turn-queue.js")
      dispatchQueue = new Queue<TurnJobPayload>(TURN_QUEUE_NAME, { connection: dispatchRedis, skipVersionCheck: true })
      await dispatchQueue.waitUntilReady()
      dispatchJobId = turnJobId(fixture.turnId, 0)
      expect(await dispatchQueue.getJob(dispatchJobId)).toBeUndefined()
      await expect(dispatchPendingTurnOutbox(pool!, dispatchQueue, 1)).resolves.toBe(1)

      const publishedRows = await readTurnDispatchRows(pool!, fixture)
      expect(publishedRows).toHaveLength(1)
      expect(publishedRows[0]).toMatchObject({ id: dispatchRow.id, topic: TURN_DISPATCH_TOPIC, aggregateId: fixture.sessionId,
        idempotencyKey: `turn-dispatch:${fixture.turnId}`, attemptCount: 1, publishedAt: expect.any(Date), lastError: null,
        payload: { turnId: fixture.turnId, sessionId: fixture.sessionId, ownerId: `root-budget-wait:${fixture.waitId}` } })
      const publishedJob = await dispatchQueue.getJob(dispatchJobId)
      expect(publishedJob).toBeDefined()
      expect(publishedJob?.name).toBe("turn")
      expect(publishedJob?.data).toEqual({ turnId: fixture.turnId, sessionId: fixture.sessionId,
        ownerId: `root-budget-wait:${fixture.waitId}` })
      expect(publishedJob?.opts.attempts).toBe(5)
      await expect(publishedJob?.getState()).resolves.toBe("waiting")

      const resumedLease = await claimTurnLease(pool!, { turnId: fixture.turnId, sessionId: fixture.sessionId,
        ownerId: `root-budget-wait:${fixture.waitId}` })
      const persistedModelProfileSnapshot = await readTurnModelProfileSnapshot(pool!, fixture)
      expect(persistedModelProfileSnapshot).toEqual(MODEL_SNAPSHOT)
      const roots = createPgRootTaskStore(pool! as unknown as PgSubagentPool)
      const root = await roots.ensure({ lease: resumedLease, goal: "Exercise a production Root budget Wait",
        allowedActions: ["agent.plan", "jobs.search"], modelProfileSnapshot: persistedModelProfileSnapshot,
        toolPolicySnapshot: {}, budgetSnapshot: BUDGET_SNAPSHOT })
      expect(root.id).toBe(fixture.rootTaskId)
      const owner = turnOwner(root.id, resumedLease)
      const store = createPgTurnEngineStore(pool!)
      const intent = { owner, stepId: `turn:${fixture.turnId}:step:2`, ordinal: 2, attempt: 1 as const,
        inputThroughSequence: 0n, consumedInputIds: [] as string[], modelProfileSnapshot: persistedModelProfileSnapshot,
        now: new Date(), causationId: null }
      await expect(store.startRootStepOrWait!(intent)).resolves.toMatchObject({ kind: "wake_candidate_required", waitId: fixture.waitId })
      const firstCandidate = await store.startRootBudgetWakeCandidate!({ owner, waitId: fixture.waitId,
        inputThroughSequence: 0n, modelProfileSnapshot: persistedModelProfileSnapshot })
      expect(firstCandidate).toMatchObject({ kind: "candidate", binding: "unbound", waitId: fixture.waitId })
      const firstBinding = await bindCandidate(pool!, fixture, resumedLease, owner, firstCandidate)
      expect(firstBinding.binding.kind).toBe("bound")
      const firstStepStartedEventId = await persistCandidateStartedEvent(store, fixture, owner, firstCandidate)
      expect(await countEvent(pool!, fixture, firstCandidate.step.id, "model.started")).toBe(0)

      // Requeue before model.started, then take a fresh lease to exercise the exact replay boundary.
      expect(await releaseTurnLease(pool!, resumedLease, "queued")).toBe(true)
      const restartedLease = await claimTurnLease(pool!, { turnId: fixture.turnId, sessionId: fixture.sessionId,
        ownerId: `root-budget-wait:${fixture.waitId}` })
      await roots.ensure({ lease: restartedLease, goal: "Exercise a production Root budget Wait",
        allowedActions: ["agent.plan", "jobs.search"], modelProfileSnapshot: persistedModelProfileSnapshot,
        toolPolicySnapshot: {}, budgetSnapshot: BUDGET_SNAPSHOT })
      const restartedOwner = turnOwner(fixture.rootTaskId, restartedLease)
      const replayIntent = { ...intent, owner: restartedOwner, now: new Date() }
      await expect(store.startRootStepOrWait!(replayIntent)).resolves.toMatchObject({ kind: "candidate_replay_required", waitId: fixture.waitId })
      const replayCandidate = await store.startRootBudgetWakeCandidate!({ owner: restartedOwner, waitId: fixture.waitId,
        inputThroughSequence: 0n, modelProfileSnapshot: persistedModelProfileSnapshot })
      expect(replayCandidate).toMatchObject({ kind: "candidate", binding: "bound_replay", waitId: fixture.waitId,
        step: { id: firstCandidate.step.id, ordinal: firstCandidate.step.ordinal } })
      expect(replayCandidate.stepStartedEventId).toBe(firstStepStartedEventId)
      const replayBinding = await bindCandidate(pool!, fixture, restartedLease, restartedOwner, replayCandidate)
      expect(replayBinding.binding.kind).toBe("bound_replay")
      expect(replayBinding.binding.contextDigest).toBe(firstBinding.binding.contextDigest)
      expect(await candidateBindingCount(pool!, fixture)).toBe(1)
      expect(await countEvent(pool!, fixture, firstCandidate.step.id, "model.started")).toBe(0)
      expect(await turnDispatchCount(pool!, fixture)).toBe(1)

      expect(await activeRootStreamingStepCount(pool!, fixture, restartedLease, replayCandidate.step.id)).toBe(1)
      const activeWriter = rootEventWriter(restartedOwner, store)
      await replayRootBudgetCandidateStart(activeWriter, replayCandidate.step, fixture.rootTaskId,
        replayCandidate.stepStartedCausationId)
      const replayedStepStarted = await readSingleEvent(pool!, fixture, replayCandidate.step.id, "step.started")
      expect(replayedStepStarted.id).toBe(firstStepStartedEventId)
      expect(replayedStepStarted.causationId).toBe(replayCandidate.stepStartedCausationId)
      const activeAgenda = buildCognitiveAgendaStepReceipt({ scope: { sessionId: fixture.sessionId, turnId: fixture.turnId,
        taskId: fixture.rootTaskId, stepId: replayCandidate.step.id }, rootTaskId: fixture.rootTaskId,
        context: replayBinding.context, agenda: buildCognitiveActionAgenda(replayBinding.context),
        inputThroughSequence: replayBinding.context.inputThroughSequence, consumedInputIds: replayBinding.context.consumedInputIds })
      const activeAgendaKey = cognitiveAgendaReceiptIdempotencyKey(replayCandidate.step.id)
      if (!activeAgenda || !activeAgendaKey) throw new Error("Root budget replay could not build the canonical agenda")
      const activeAgendaEventId = await activeWriter.append(COGNITIVE_AGENDA_EVENT_TYPE, replayCandidate.step.id, null,
        activeAgenda, activeAgendaKey)
      let releaseModelCall!: () => void
      let reportModelStarted!: () => void
      const modelCallGate = new Promise<void>(resolve => { releaseModelCall = resolve })
      const modelStarted = new Promise<void>(resolve => { reportModelStarted = resolve })
      const modelExecution = runAdmittedModelStep({ writer: activeWriter, stepId: replayCandidate.step.id,
        taskId: fixture.rootTaskId, provider: PROFILE.provider, model: PROFILE.model,
        invoke: async () => { reportModelStarted(); await modelCallGate; return { toolCalls: [] } } })
      try {
        await Promise.race([modelStarted, modelExecution.then(() => { throw new Error("Active model call completed before the pause witness") })])
        expect(await countEvent(pool!, fixture, replayCandidate.step.id, "model.started")).toBe(1)
        expect((await readSingleEvent(pool!, fixture, replayCandidate.step.id, "model.started")).causationId).toBe(activeAgendaEventId)
        expect(await unmatchedModelCallCount(pool!, fixture, replayCandidate.step.id)).toBe(1)
        const blockedCallsBefore = await pauseBlockedCallCount(pool!, fixture)
        const activePauseRevision = await readTurnRevision(pool!, fixture.turnId)
        await expect(web.controls.control({ sessionId: fixture.sessionId, userId: fixture.userId,
          clientMessageId: `pause-active-model-${fixture.suffix}`, action: "pause", expectedTurnId: fixture.turnId,
          expectedRevision: activePauseRevision })).resolves.toMatchObject({ status: "pausing", disposition: "requested" })
        await expect(reconcilePendingSessionControls(pool!)).resolves.toMatchObject({ scanned: 1, reconciled: 1, failed: 0 })
        expect(await readSessionStatus(pool!, fixture.sessionId)).toBe("pausing")
        expect(await pauseBlockedCallCount(pool!, fixture)).toBe(blockedCallsBefore + 1)
        expect(await latestPauseBlockerFlags(pool!, fixture)).toEqual({ call: true, streamingStep: true })
        expect(await activeRootStreamingStepCount(pool!, fixture, restartedLease, replayCandidate.step.id)).toBe(1)

        releaseModelCall()
        await expect(modelExecution).resolves.toMatchObject({ toolCalls: [] })
        expect(await countEvent(pool!, fixture, replayCandidate.step.id, "model.completed")).toBe(1)
        expect(await unmatchedModelCallCount(pool!, fixture, replayCandidate.step.id)).toBe(0)
        await expect(reconcilePendingSessionControls(pool!)).resolves.toMatchObject({ scanned: 1, reconciled: 1, failed: 0 })
        expect(await readSessionStatus(pool!, fixture.sessionId)).toBe("pausing")
        expect(await latestPauseBlockerFlags(pool!, fixture)).toEqual({ call: false, streamingStep: true })
      } finally {
        releaseModelCall()
        await modelExecution.catch(() => undefined)
      }
    } finally {
      if (barrier && !barrierReleased) await releaseSessionRow(barrier)
      await Promise.allSettled(pending)
      if (dispatchQueue && dispatchJobId) {
        await dispatchQueue.getJob(dispatchJobId).then(job => job?.remove()).catch(() => undefined)
      }
      await dispatchQueue?.close().catch(() => undefined)
      if (turnQueueMocked) vi.doUnmock("../../redis.js")
      if (dispatchRedis && dispatchRedis.status !== "end") await dispatchRedis.quit().catch(() => dispatchRedis?.disconnect())
      await resolverPool.end()
      await web.prisma.$disconnect()
    }
  }), 30_000)

  it("Stop wins the Session row-lock queue and prevents resolver dispatch", withRootChildStepBudgetEnabled(async () => {
    fixture = await createWaitFixture(pool!, { maxSteps: 6 })
    await finishChild(pool!, fixture)
    const stopApplicationName = namedApplication(fixture.suffix, "stop")
    const resolverApplicationName = namedApplication(fixture.suffix, "stop-resolver")
    const web = await createWebServices(databaseUrl!, stopApplicationName)
    const resolverPool = createNamedPool(databaseUrl!, resolverApplicationName)
    let barrier: SessionRowBarrier | undefined
    let barrierReleased = false
    const pending: Promise<unknown>[] = []
    try {
      barrier = await holdSessionRow(pool!, fixture)
      const revision = await readTurnRevision(pool!, fixture.turnId)
      const stopCommand = { sessionId: fixture.sessionId, userId: fixture.userId, clientMessageId: `stop-${fixture.suffix}`,
        source: "user" as const, expectedTurnId: fixture.turnId, expectedRevision: revision }
      const stop = web.commands.interrupt(stopCommand)
      pending.push(stop)
      const stopWaiterPid = await waitForRowLockWaiter(pool!, stopApplicationName, [barrier.pid])
      const resolverState: ResolverDiagnostic = { state: "pending", errorCode: "none" }
      const resolve = trackRootBudgetWaitResolution({ pool: resolverPool, userId: fixture.userId, sessionId: fixture.sessionId,
        waitId: fixture.waitId, now: new Date() }, resolverState)
      pending.push(resolve)
      // The resolver must follow Stop in the database queue, and Stop must remain blocked by the held Session row.
      await waitForRowLockWaiter(pool!, resolverApplicationName, [stopWaiterPid], resolverState)
      expect((await waitForRowLockWaiter(pool!, stopApplicationName, [barrier.pid])) === stopWaiterPid).toBe(true)
      await releaseSessionRow(barrier)
      barrierReleased = true
      await expect(stop).resolves.toMatchObject({ disposition: "interrupted" })
      await expect(resolve).resolves.toMatchObject({ waitId: fixture.waitId, status: "interrupted", dispatched: false })
      expect(await readWaitStatus(pool!, fixture)).toBe("interrupted")
      expect(await readTurnStatus(pool!, fixture.turnId)).toBe("interrupted")

      const finalResolution = await resolveRootBudgetWait({ pool: pool!, userId: fixture.userId, sessionId: fixture.sessionId,
        waitId: fixture.waitId, now: new Date() })
      expect(finalResolution.dispatched).toBe(false)
      expect(await turnDispatchCount(pool!, fixture)).toBe(0)
      expect(await candidateBindingCount(pool!, fixture)).toBe(0)
      expect(await countEvent(pool!, fixture, rootBudgetWaitCandidateStepId(fixture.waitId)!, "model.started")).toBe(0)
    } finally {
      if (barrier && !barrierReleased) await releaseSessionRow(barrier)
      await Promise.allSettled(pending)
      await resolverPool.end()
      await web.prisma.$disconnect()
    }
  }), 30_000)

  it("resolver wins the Session row-lock queue and duplicate resolution creates no second dispatch", withRootChildStepBudgetEnabled(async () => {
    fixture = await createWaitFixture(pool!, { maxSteps: 6 })
    await finishChild(pool!, fixture)
    const stopApplicationName = namedApplication(fixture.suffix, "late-stop")
    const resolverApplicationName = namedApplication(fixture.suffix, "first-resolver")
    const web = await createWebServices(databaseUrl!, stopApplicationName)
    const resolverPool = createNamedPool(databaseUrl!, resolverApplicationName)
    let barrier: SessionRowBarrier | undefined
    let barrierReleased = false
    const pending: Promise<unknown>[] = []
    try {
      barrier = await holdSessionRow(pool!, fixture)
      const revision = await readTurnRevision(pool!, fixture.turnId)
      const stopCommand = { sessionId: fixture.sessionId, userId: fixture.userId, clientMessageId: `late-stop-${fixture.suffix}`,
        source: "user" as const, expectedTurnId: fixture.turnId, expectedRevision: revision }
      const resolverState: ResolverDiagnostic = { state: "pending", errorCode: "none" }
      const resolve = trackRootBudgetWaitResolution({ pool: resolverPool, userId: fixture.userId, sessionId: fixture.sessionId,
        waitId: fixture.waitId, now: new Date() }, resolverState)
      pending.push(resolve)
      const resolverWaiterPid = await waitForRowLockWaiter(pool!, resolverApplicationName, [barrier.pid], resolverState)
      const stop = web.commands.interrupt(stopCommand)
      pending.push(stop)
      // The late Stop must remain behind the resolver while that resolver is still blocked by the barrier.
      await waitForRowLockWaiter(pool!, stopApplicationName, [resolverWaiterPid])
      expect((await waitForRowLockWaiter(pool!, resolverApplicationName, [barrier.pid], resolverState)) === resolverWaiterPid).toBe(true)
      await releaseSessionRow(barrier)
      barrierReleased = true
      await expect(resolve).resolves.toMatchObject({ waitId: fixture.waitId, status: "ready", dispatched: true })
      await expect(stop).rejects.toMatchObject({ code: "active_turn_changed" })
      expect(await readWaitStatus(pool!, fixture)).toBe("ready")

      const duplicate = await resolveRootBudgetWait({ pool: resolverPool, userId: fixture.userId, sessionId: fixture.sessionId,
        waitId: fixture.waitId, now: new Date() })
      expect(duplicate).toMatchObject({ waitId: fixture.waitId, status: "ready", dispatched: false })
      expect(await turnDispatchCount(pool!, fixture)).toBe(1)
      expect(await candidateBindingCount(pool!, fixture)).toBe(0)
      expect(await countEvent(pool!, fixture, rootBudgetWaitCandidateStepId(fixture.waitId)!, "model.started")).toBe(0)
    } finally {
      if (barrier && !barrierReleased) await releaseSessionRow(barrier)
      await Promise.allSettled(pending)
      await resolverPool.end()
      await web.prisma.$disconnect()
    }
  }), 30_000)
})

async function createWebServices(connectionString: string, applicationName: string): Promise<WebServices> {
  const loaded: unknown = webRequire("@prisma/client")
  const constructor = loaded && typeof loaded === "object" ? (loaded as { PrismaClient?: unknown }).PrismaClient : undefined
  if (typeof constructor !== "function") throw new Error("Web Prisma client constructor is unavailable")
  const datasource = new URL(connectionString)
  datasource.searchParams.set("application_name", applicationName)
  const prisma = new (constructor as new (options: { datasourceUrl: string }) => DisposablePrisma)({ datasourceUrl: datasource.toString() })
  try {
    const controlsModuleName = "@/lib/agent/control-plane/commands/session-control"
    const commandsModuleName = "@/lib/agent/control-plane/commands/agent-command-service"
    const [controlsModule, commandsModule]: [unknown, unknown] = await Promise.all([import(controlsModuleName), import(commandsModuleName)])
    const controlsConstructor = controlsModule && typeof controlsModule === "object"
      ? (controlsModule as { AgentSessionControlService?: unknown }).AgentSessionControlService : undefined
    const commandsConstructor = commandsModule && typeof commandsModule === "object"
      ? (commandsModule as { AgentCommandService?: unknown }).AgentCommandService : undefined
    if (typeof controlsConstructor !== "function" || typeof commandsConstructor !== "function") throw new Error("Web session control services are unavailable")
    return {
      prisma,
      controls: new (controlsConstructor as new (db: unknown) => SessionControlService)(prisma),
      commands: new (commandsConstructor as new (db: unknown) => InterruptService)(prisma),
    }
  } catch (error: unknown) {
    await prisma.$disconnect()
    throw error
  }
}

type TurnDispatchRow = { id: string; topic: string; aggregateId: string; idempotencyKey: string; payload: unknown;
  publishedAt: Date | null; attemptCount: number; lastError: string | null }

async function readTurnDispatchRows(database: Pool, value: Fixture): Promise<TurnDispatchRow[]> {
  return (await database.query<TurnDispatchRow>(`SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload",
    "publishedAt", "attemptCount", "lastError" FROM "agent_outbox"
    WHERE "aggregateId" = $1 AND "topic" = $2 AND "idempotencyKey" = $3`,
  [value.sessionId, TURN_DISPATCH_TOPIC, `turn-dispatch:${value.turnId}`])).rows
}

async function readTurnModelProfileSnapshot(database: Pool, value: Fixture): Promise<RepositoryJsonValue> {
  const result = await database.query<{ modelProfileSnapshot: RepositoryJsonValue }>(`SELECT "modelProfileSnapshot"
    FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3`,
  [value.turnId, value.sessionId, value.userId])
  const snapshot = result.rows[0]?.modelProfileSnapshot
  if (result.rows.length !== 1 || snapshot == null) throw new Error("Root budget Wait fixture could not read the exact persisted model profile")
  return snapshot
}

async function readEligiblePendingTurnDispatches(database: Pool): Promise<Array<{ id: string; aggregateId: string; payload: unknown }>> {
  return (await database.query<{ id: string; aggregateId: string; payload: unknown }>(`SELECT dispatch."id", dispatch."aggregateId", dispatch."payload"
    FROM "agent_outbox" AS dispatch JOIN "agent_sessions" AS session
      ON session."id" = dispatch."aggregateId" AND ${RUNNABLE_SESSION}
    WHERE dispatch."topic" = $1 AND dispatch."publishedAt" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "agent_turns" AS heldTurn JOIN "agent_sessions" AS heldSession
        ON heldSession."id" = heldTurn."sessionId" AND heldSession."userId" = heldTurn."userId"
        WHERE heldTurn."id" = dispatch."payload"->>'turnId' AND heldTurn."sessionId" = dispatch."payload"->>'sessionId'
          AND heldSession."id" = dispatch."aggregateId" AND heldTurn."source" = 'automation'
          AND (heldTurn."executionMode" IS NULL OR heldTurn."executionMode" = 'legacy_pipeline_adapter'))
    ORDER BY dispatch."createdAt" ASC, dispatch."id" ASC LIMIT 2`, [TURN_DISPATCH_TOPIC])).rows
}

async function connectDisposableRedis(url: string): Promise<Redis> {
  const redis = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: null, enableReadyCheck: false,
    connectTimeout: 2_000, retryStrategy: attempt => attempt > 3 ? null : 100 })
  try {
    await redis.connect()
    await redis.ping()
    return redis
  } catch (error: unknown) {
    redis.disconnect()
    throw error
  }
}

function namedApplication(suffix: string, purpose: string): string {
  return `rbw-${suffix.replaceAll("-", "").slice(0, 12)}-${purpose}`
}

function createNamedPool(connectionString: string, applicationName: string): Pool {
  return new Pool({ connectionString, application_name: applicationName, max: 1 })
}

async function holdSessionRow(database: Pool, value: Fixture): Promise<SessionRowBarrier> {
  const client = await database.connect()
  try {
    await client.query("BEGIN")
    const locked = await client.query(`SELECT "id" FROM "agent_sessions" WHERE "id" = $1 AND "userId" = $2 FOR UPDATE`, [value.sessionId, value.userId])
    if (locked.rowCount !== 1) throw new Error("Root budget fixture could not hold its exact Session barrier")
    const pid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid
    if (!Number.isSafeInteger(pid) || Number(pid) < 1) throw new Error("Root budget fixture Session barrier PID is unavailable")
    return { client, pid: Number(pid), released: false }
  } catch (error: unknown) {
    await client.query("ROLLBACK").catch(() => undefined)
    client.release()
    throw error
  }
}

async function releaseSessionRow(barrier: SessionRowBarrier): Promise<void> {
  if (barrier.released) return
  barrier.released = true
  try { await barrier.client.query("COMMIT") }
  finally { barrier.client.release() }
}

type ResolverDiagnostic = { state: "pending" | "resolved" | "rejected"; errorCode: "none" | "wait_invalid" | "wait_scope_error" | "other" }
type RowLockActivity = { pid: number; applicationName: string; state: string | null; waitType: string | null; waitEvent: string | null; query: string }
type RowLockRecord = { pid: number; lockType: string; mode: string; granted: boolean; sessionRelation: boolean }

function safeResolverErrorCode(error: unknown): ResolverDiagnostic["errorCode"] {
  if (!error || typeof error !== "object" || !("code" in error)) return "other"
  return error.code === "wait_invalid" || error.code === "wait_scope_error" ? error.code : "other"
}

function trackRootBudgetWaitResolution(input: Parameters<typeof resolveRootBudgetWait>[0], diagnostic: ResolverDiagnostic) {
  return resolveRootBudgetWait(input).then(
    result => {
      diagnostic.state = "resolved"
      return result
    },
    error => {
      diagnostic.state = "rejected"
      diagnostic.errorCode = safeResolverErrorCode(error)
      throw error
    },
  )
}

async function waitForRowLockWaiter(database: Pool, applicationName: string, blockingPids: readonly number[], resolver?: ResolverDiagnostic): Promise<number> {
  const deadline = Date.now() + 10_000
  let observed = false
  let observedWaitType = "none"
  let blockerCount = 0
  let blockersMatch = false
  let observedWaiterPid: number | null = null
  let observedBlockerPids: number[] = []
  while (Date.now() < deadline) {
    const result = await database.query<{ pid: number; waitType: string | null; blockers: number[] }>(`SELECT activity.pid,
      activity.wait_event_type AS "waitType", pg_blocking_pids(activity.pid) AS "blockers"
      FROM pg_stat_activity AS activity WHERE activity.application_name = $1 AND activity.state = 'active'
        AND activity.query ILIKE '%agent_sessions%' AND activity.query ILIKE '%FOR UPDATE%'
      ORDER BY activity.query_start DESC LIMIT 1`, [applicationName])
    const waiter = result.rows[0]
    const blockers = Array.isArray(waiter?.blockers) ? waiter.blockers.map(Number) : []
    observed = Boolean(waiter)
    observedWaiterPid = waiter ? Number(waiter.pid) : null
    observedBlockerPids = blockers
    observedWaitType = waiter?.waitType === "Lock" ? "lock" : waiter?.waitType ? "other" : "none"
    blockerCount = blockers.length
    blockersMatch = blockingPids.every(pid => blockers.includes(pid))
    if (observedWaitType === "lock" && blockersMatch) return Number(waiter!.pid)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const queue = await readRowLockQueueDiagnostic(database, { applicationName, expectedBlockerPids: blockingPids,
    waiterPid: observedWaiterPid, actualBlockerPids: observedBlockerPids }).catch(() => null)
  throw new Error(`Root budget fixture timed out waiting for the expected Session row-lock queue; observed=${observed}; waitType=${observedWaitType}; blockerCount=${blockerCount}; expectedBlockerCount=${blockingPids.length}; blockersMatch=${blockersMatch}; resolver=${resolver?.state ?? "untracked"}; resolverError=${resolver?.errorCode ?? "none"}; queue=${JSON.stringify(queue ?? "unavailable")}`)
}

async function readRowLockQueueDiagnostic(database: Pool, input: { applicationName: string; expectedBlockerPids: readonly number[];
  waiterPid: number | null; actualBlockerPids: readonly number[] }): Promise<Record<string, unknown>> {
  const expected = new Set(input.expectedBlockerPids)
  const pids = [...new Set([...input.expectedBlockerPids, ...input.actualBlockerPids, ...(input.waiterPid ? [input.waiterPid] : [])])]
  if (!pids.length) return { status: "no_observed_connections" }
  const [activityResult, lockResult] = await Promise.all([
    database.query<RowLockActivity>(`SELECT pid, application_name AS "applicationName", state,
      wait_event_type AS "waitType", wait_event AS "waitEvent", query
      FROM pg_stat_activity WHERE pid = ANY($1::int[])`, [pids]),
    database.query<RowLockRecord>(`SELECT pid, locktype AS "lockType", mode, granted,
      relation = to_regclass('"agent_sessions"') AS "sessionRelation"
      FROM pg_locks WHERE pid = ANY($1::int[])`, [pids]),
  ])
  const activities = new Map(activityResult.rows.map(row => [Number(row.pid), row]))
  const locks = lockResult.rows
  const waiter = input.waiterPid === null ? undefined : activities.get(input.waiterPid)
  const expectedBarrierPid = input.expectedBlockerPids[0]
  const expectedBarrier = expectedBarrierPid === undefined ? undefined : activities.get(expectedBarrierPid)
  const fixturePrefix = input.applicationName.match(/^(rbw-[^-]+-)/)?.[1]
  const role = (pid: number): string => {
    if (expected.has(pid)) return "expected_barrier"
    const app = activities.get(pid)?.applicationName ?? ""
    if (app === input.applicationName) return "observed_waiter"
    if (fixturePrefix && app.startsWith(fixturePrefix)) {
      const purpose = app.slice(fixturePrefix.length)
      const knownPurposes: Record<string, string> = {
        pause: "pause_control", "pause-resolver": "pause_resolver", stop: "stop_control",
        "stop-resolver": "stop_resolver", "late-stop": "late_stop_control", "first-resolver": "first_resolver",
      }
      return knownPurposes[purpose] ?? "same_fixture_other"
    }
    return app ? "other_application" : "unnamed_connection"
  }
  const state = (value: string | null | undefined): string => value === "active" ? "active"
    : value === "idle" ? "idle" : value?.startsWith("idle in transaction") ? "idle_in_transaction"
      : value ? "other" : "missing"
  const waitEvent = (value: string | null | undefined): string => value === "transactionid" || value === "tuple" || value === "relation"
    ? value : value ? "other" : "none"
  const lockType = (value: string): string => value === "transactionid" || value === "tuple" || value === "relation" || value === "virtualxid"
    ? value : "other"
  const lockMode = (value: string): string => value === "AccessShareLock" || value === "RowShareLock" || value === "RowExclusiveLock"
    || value === "ShareUpdateExclusiveLock" || value === "ShareLock" || value === "ShareRowExclusiveLock"
    || value === "ExclusiveLock" || value === "AccessExclusiveLock" ? value : "other"
  const queryScope = (value: string | null | undefined): string => {
    if (!value) return "missing"
    if (value.toLowerCase().includes("agent_sessions") && /for\s+update/i.test(value)) return "session_for_update"
    if (value.toLowerCase().includes("agent_sessions")) return "session_query"
    if (value.toLowerCase().includes("agent_outbox")) return "outbox_query"
    return "other"
  }
  const waiterLocks = input.waiterPid === null ? [] : locks.filter(lock => Number(lock.pid) === input.waiterPid)
  const barrierLocks = expectedBarrierPid === undefined ? [] : locks.filter(lock => Number(lock.pid) === expectedBarrierPid)
  const blockerRoles = [...new Set(input.actualBlockerPids.map(role))].sort()
  const blockerDiagnostics = input.actualBlockerPids.slice(0, 8).map(pid => {
    const activity = activities.get(pid)
    const blockerLocks = locks.filter(lock => Number(lock.pid) === pid)
    return {
      role: role(pid), state: state(activity?.state), waitType: activity?.waitType === "Lock" ? "lock" : activity?.waitType ? "other" : "none",
      waitEvent: waitEvent(activity?.waitEvent), queryScope: queryScope(activity?.query),
      heldLockTypes: [...new Set(blockerLocks.filter(lock => lock.granted).map(lock => lockType(lock.lockType)))].sort(),
      heldLockModes: [...new Set(blockerLocks.filter(lock => lock.granted).map(lock => lockMode(lock.mode)))].sort(),
      heldSessionRelationLock: blockerLocks.some(lock => lock.sessionRelation && lock.granted),
      heldTransactionIdLock: blockerLocks.some(lock => lock.lockType === "transactionid" && lock.granted),
    }
  })
  return {
    waiterIdentity: waiter && waiter.applicationName === input.applicationName ? "exact_application" : waiter ? "other_application" : "missing",
    waiterState: state(waiter?.state), waiterWaitType: waiter?.waitType === "Lock" ? "lock" : waiter?.waitType ? "other" : "none",
    waiterWaitEvent: waitEvent(waiter?.waitEvent),
    waiterQueryScope: queryScope(waiter?.query),
    waiterUnresolvedLockTypes: [...new Set(waiterLocks.filter(lock => !lock.granted).map(lock => lockType(lock.lockType)))].sort(),
    waiterUnresolvedLockModes: [...new Set(waiterLocks.filter(lock => !lock.granted).map(lock => lockMode(lock.mode)))].sort(),
    waiterSessionRelationLock: waiterLocks.some(lock => lock.sessionRelation && lock.granted),
    blockerRoles, blockerDiagnostics, blockerDiagnosticsTruncated: input.actualBlockerPids.length > blockerDiagnostics.length,
    expectedBarrierPresent: Boolean(expectedBarrier), expectedBarrierState: state(expectedBarrier?.state),
    expectedBarrierSessionRelationLock: barrierLocks.some(lock => lock.sessionRelation && lock.granted),
    expectedBarrierTransactionIdLock: barrierLocks.some(lock => lock.lockType === "transactionid" && lock.granted),
    actualBlockerCount: input.actualBlockerPids.length,
  }
}

async function createWaitFixture(database: Pool, options: { maxSteps?: number; includeAnalyst?: boolean } = {}): Promise<Fixture> {
  const suffix = randomUUID(), userId = `root-budget-wait-user-${suffix}`, sessionId = `root-budget-wait-session-${suffix}`
  const turnId = `root-budget-wait-turn-${suffix}`, rootTaskId = `root-${turnId}`
  const rootStepId = `turn:${turnId}:step:0`, childOwnerId = `root-budget-child-owner-${suffix}`
  const maxSteps = options.maxSteps ?? 4, budgetSnapshot: RepositoryJsonValue = { limits: { maxSteps } }
  const siblingOwnerId = `root-budget-analyst-owner-${suffix}`
  const policy = { ...defaultSubagentPolicy(), maxConcurrency: 8, maxFanOut: 8 }
  const taskStore = new PgSubagentTaskStore(database as unknown as PgSubagentPool)
  const created: Fixture = { suffix, userId, sessionId, turnId, rootTaskId, rootStepId,
    childTaskId: "", childOwnerId, waitId: "", policy, taskStore }
  try {
    await database.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`,
      [userId, `${userId}@example.invalid`])
    await database.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
      VALUES ($1, $2, 'Root budget Wait production acceptance', 'running', 'test', CURRENT_TIMESTAMP)`, [sessionId, userId])
    await database.query(`INSERT INTO "agent_turns"
      ("id", "sessionId", "userId", "status", "source", "input", "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot", "updatedAt")
      VALUES ($1, $2, $3, 'queued', 'user', $4::jsonb, $5::jsonb, '{}'::jsonb, $6::jsonb, CURRENT_TIMESTAMP)`,
    [turnId, sessionId, userId, JSON.stringify({ goal: "Exercise a production Root budget Wait" }), JSON.stringify(MODEL_SNAPSHOT), JSON.stringify(budgetSnapshot)])

    const lease = await claimTurnLease(database, { turnId, sessionId, ownerId: `root-budget-initial-${suffix}` })
    const roots = createPgRootTaskStore(database as unknown as PgSubagentPool)
    const plannedTemplates = [TASK_GRAPH_TEMPLATES.scout, ...(options.includeAnalyst ? [TASK_GRAPH_TEMPLATES.analyst] : [])]
    const rootActions = [...new Set(["agent.plan", ...plannedTemplates.flatMap(template => template.allowedActions)])]
    const root = await roots.ensure({ lease, goal: "Exercise a production Root budget Wait",
      allowedActions: rootActions, modelProfileSnapshot: MODEL_SNAPSHOT,
      toolPolicySnapshot: {}, budgetSnapshot })
    if (root.id !== rootTaskId) throw new Error("Root budget fixture could not create the expected Root task")
    const owner = turnOwner(root.id, lease)
    const turnStore = createPgTurnEngineStore(database)
    const started = await turnStore.startStep({ owner, stepId: rootStepId, ordinal: 0, attempt: 1,
      inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: MODEL_SNAPSHOT, now: new Date() })
    const stepStarted = await turnStore.appendEvent({ owner, id: `turn:${turnId}:event:step-started:${rootStepId}`, itemId: null,
      type: "step.started", correlationId: rootStepId, causationId: null,
      idempotencyKey: `turn:${turnId}:event:step-started:${rootStepId}`,
      payload: { stepId: rootStepId, ordinal: started.ordinal, taskId: root.id } })
    const contextBuilder = new StepContextBuilder(createPgInputClaimStore(database, { userId }), createPgContextOwnerFence(database))
    const context = await contextBuilder.build({
      scope: { userId }, sessionId, turnId, stepId: rootStepId, taskId: rootTaskId,
      snapshot: { system: [], profile: [], goal: { id: turnId, content: { goal: "Exercise a production Root budget Wait" } },
        steerHistory: [], businessRefs: [], toolObservations: [], taskGraphRevision: 0 },
      lease: { ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, now: new Date() },
    })
    const agenda = buildCognitiveActionAgenda(context)
    const agendaReceipt = buildCognitiveAgendaStepReceipt({ scope: { sessionId, turnId, taskId: rootTaskId, stepId: rootStepId },
      rootTaskId, context, agenda, inputThroughSequence: context.inputThroughSequence, consumedInputIds: context.consumedInputIds })
    const agendaKey = cognitiveAgendaReceiptIdempotencyKey(rootStepId)
    if (!agendaReceipt || !agendaKey) throw new Error("Root budget fixture could not build the canonical initial agenda")
    const agendaEventKey = `turn:${turnId}:event:${agendaKey}`
    await turnStore.appendEvent({ owner, id: agendaEventKey, itemId: null, type: COGNITIVE_AGENDA_EVENT_TYPE,
      correlationId: rootStepId, causationId: stepStarted.id, idempotencyKey: agendaEventKey, payload: toRepositoryJson(agendaReceipt) })
    const scoutNode = { key: ROOT_BUDGET_WAIT_CHILD_NODE_KEY, templateId: "scout", goal: "Search for current roles",
      successCriteria: ["Persist relevant results"], dependsOn: [], verification: SCOUT_VERIFICATION }
    const plan = await createPgTaskGraphCommandPort(database as unknown as PgSubagentPool).appendAndSchedule({
      scope: { userId, sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, stepId: rootStepId,
        turnLeaseOwner: lease.ownerId, turnLeaseVersion: lease.leaseVersion,
        parentLeaseOwner: lease.ownerId, parentAttemptCount: 1 },
      proposal: { expectedRevision: 0, nodes: options.includeAnalyst ? [
        scoutNode,
        { key: "budget-slack", templateId: "analyst", goal: "Use an unreserved child Step", successCriteria: ["Persist a bounded result"],
          dependsOn: [], verification: ANALYST_VERIFICATION },
      ] : [scoutNode] },
      templates: TASK_GRAPH_TEMPLATES,
    })
    expect(plan.status).toBe("accepted")
    const children = await database.query<{ id: string; role: string }>(`SELECT "id", "role" FROM "sub_agent_tasks"
      WHERE "sessionId" = $1 AND "turnId" = $2 AND "rootTaskId" = $3 AND "parentTaskId" = $3 ORDER BY "role"`,
    [sessionId, turnId, rootTaskId])
    const scout = children.rows.find(child => child.role === "scout")
    if (!scout || children.rows.length !== (options.includeAnalyst ? 2 : 1)) throw new Error("Root budget fixture child plan is incomplete")
    created.childTaskId = scout.id
    if (options.includeAnalyst) {
      const analyst = children.rows.find(child => child.role === "analyst")
      if (!analyst) throw new Error("Root budget fixture Analyst child is missing")
      created.siblingTaskId = analyst.id; created.siblingOwnerId = siblingOwnerId
    }
    const claimed = await taskStore.claim({ taskId: created.childTaskId, sessionId, ownerId: childOwnerId,
      policy, now: new Date() })
    if (!claimed || claimed.status !== "running" || !Number.isSafeInteger(claimed.attemptCount)) {
      throw new Error("Root budget fixture could not claim the planned child through its real lease writer")
    }
    if (created.siblingTaskId) {
      const analyst = await taskStore.claim({ taskId: created.siblingTaskId, sessionId, ownerId: siblingOwnerId, policy, now: new Date() })
      if (!analyst || analyst.status !== "running") throw new Error("Root budget fixture could not claim the unreserved Analyst child")
    }

    const planEvent = await database.query<{ id: string; content: unknown }>(`SELECT "id", "payload"->'item'->'content' AS "content"
      FROM "agent_events" WHERE "sessionId" = $1
      AND "turnId" = $2 AND "taskId" = $3 AND "idempotencyKey" = $4`,
    [sessionId, turnId, rootTaskId, taskGraphProposalKey(rootTaskId, 0)])
    if (planEvent.rows.length !== 1 || !planEvent.rows[0]?.content) throw new Error("Root budget fixture could not read the committed TaskGraph plan receipt")
    const persistedPlan = parseTaskGraphSnapshot(planEvent.rows[0].content)
    const persistedScout = persistedPlan.nodes.find(node => node.key === "wait-target")
    if (!persistedScout || persistedScout.verificationDisposition !== "typed"
      || taskGraphChildStepReservationPolicy(persistedScout.templateId, TASK_GRAPH_TEMPLATES.scout, persistedScout) !== CHILD_STEP_RESERVATION_POLICY) {
      throw new Error("Root budget fixture did not persist its registered typed Scout contract")
    }
    if (options.includeAnalyst) {
      const persistedAnalyst = persistedPlan.nodes.find(node => node.key === "budget-slack")
      if (!persistedAnalyst || persistedAnalyst.verificationDisposition !== "typed"
        || !validateTaskGraphVerificationContract(persistedAnalyst.verification, "analyst").ok) {
        throw new Error("Root budget fixture did not persist its registered typed Analyst contract")
      }
    }
    await turnStore.updateStep({ owner, stepId: rootStepId, status: "completed", finishReason: null, errorCode: null,
      inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, now: new Date() })
    const completed = await turnStore.appendEvent({ owner, id: `turn:${turnId}:event:step-completed:${rootStepId}`, itemId: null,
      type: "step.completed", correlationId: rootStepId, causationId: planEvent.rows[0]!.id,
      idempotencyKey: `turn:${turnId}:event:step-completed:${rootStepId}`,
      payload: { stepId: rootStepId, status: "completed", taskId: rootTaskId, toolCallCount: 1 } })
    const continuationStepId = `turn:${turnId}:step:1`
    const continuationAdmission = await turnStore.startRootStepOrWait!({ owner, stepId: continuationStepId, ordinal: 1, attempt: 1,
      inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: MODEL_SNAPSHOT, now: new Date(), causationId: completed.id })
    if (continuationAdmission.kind !== "started") throw new Error("Root budget fixture did not admit its available continuation Step")
    const continuationStarted = continuationAdmission.step
    expect(continuationStarted).toMatchObject({ id: continuationStepId, ordinal: 1 })
    const continuationWriter = rootEventWriter(owner, turnStore)
    continuationWriter.seedCausationId(completed.id)
    await continuationWriter.append("step.started", continuationStepId, null,
      { stepId: continuationStepId, ordinal: 1, taskId: rootTaskId }, `step-started:${continuationStepId}`)
    const continuationContext = await contextBuilder.build({ scope: { userId }, sessionId, turnId, stepId: continuationStepId,
      taskId: rootTaskId, snapshot: { system: [], profile: [], goal: { id: turnId,
        content: { goal: "Exercise a production Root budget Wait" } }, steerHistory: [], businessRefs: [], toolObservations: [], taskGraphRevision: 1 },
      lease: { ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, now: new Date() } })
    const continuationAgenda = buildCognitiveActionAgenda(continuationContext)
    const continuationAgendaReceipt = buildCognitiveAgendaStepReceipt({
      scope: { sessionId, turnId, taskId: rootTaskId, stepId: continuationStepId }, rootTaskId,
      context: continuationContext, agenda: continuationAgenda,
      inputThroughSequence: continuationContext.inputThroughSequence, consumedInputIds: continuationContext.consumedInputIds,
    })
    const continuationAgendaKey = cognitiveAgendaReceiptIdempotencyKey(continuationStepId)
    if (!continuationAgendaReceipt || !continuationAgendaKey) throw new Error("Root budget fixture could not build the post-plan agenda")
    await continuationWriter.append(COGNITIVE_AGENDA_EVENT_TYPE, continuationStepId, null,
      continuationAgendaReceipt, continuationAgendaKey)
    await runAdmittedModelStep({ writer: continuationWriter, stepId: continuationStepId, taskId: rootTaskId,
      provider: PROFILE.provider, model: PROFILE.model, invoke: async () => ({ toolCalls: [] }) })
    await turnStore.updateStep({ owner, stepId: continuationStepId, status: "completed", finishReason: null, errorCode: null,
      inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, now: new Date() })
    const continuationCompleted = await continuationWriter.append("step.completed", continuationStepId, null,
      { stepId: continuationStepId, status: "completed", taskId: rootTaskId, toolCallCount: 0 }, `step-completed:${continuationStepId}`)
    const expectedChildFirstSteps = 2 + (options.includeAnalyst ? 1 : 0)
    const preWaitBudget = await productionBudget(database, created)
    expect(preWaitBudget).toMatchObject({ stepLimit: maxSteps, usedSteps: 2, childFirstSteps: expectedChildFirstSteps,
      rootContinuations: 2, rootRemaining: 2, rootWaitableTargetRoots: 1 + (options.includeAnalyst ? 1 : 0) })
    expect(preWaitBudget.usedSteps + preWaitBudget.childFirstSteps + preWaitBudget.rootContinuations).toBe(maxSteps)
    const wait = await turnStore.startRootStepOrWait!({ owner, stepId: `turn:${turnId}:step:2`, ordinal: 2, attempt: 1,
      inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: MODEL_SNAPSHOT,
      now: new Date(), causationId: continuationCompleted })
    if (wait.kind !== "waiting") throw new Error("Root budget fixture did not enter the durable dependency Wait")
    created.waitId = wait.waitId
    await roots.finish({ lease, rootTaskId, result: { status: "waiting_for_dependency", stepCount: 3,
      toolCallCount: 1, waitId: wait.waitId, waitKind: "root_budget" }, now: new Date() })
    const handoff = await createRootBudgetWaitHandoff(database as unknown as RootBudgetWaitPool)({
      lease, waitId: wait.waitId, now: new Date(),
    })
    if (handoff.status !== "suspended") throw new Error("Root budget fixture did not commit the Wait handoff")
    const reservations = await productionBudget(database, created)
    expect(reservations).toMatchObject({ stepLimit: maxSteps, usedSteps: 3, childFirstSteps: expectedChildFirstSteps,
      rootContinuations: 1, rootRemaining: 1 })
    expect(reservations.usedSteps + reservations.childFirstSteps + reservations.rootContinuations).toBeLessThanOrEqual(maxSteps)
    return created
  } catch (error: unknown) {
    await database.query(`DELETE FROM "agent_outbox" WHERE "aggregateId" = $1`, [sessionId]).catch(() => undefined)
    await database.query(`DELETE FROM "User" WHERE "id" = $1`, [userId]).catch(() => undefined)
    throw error
  }
}

async function finishChild(database: Pool, value: Fixture): Promise<void> {
  const claimed = await value.taskStore.get(value.childTaskId, value.sessionId)
  if (!claimed || claimed.status !== "running" || claimed.leaseOwner !== value.childOwnerId) {
    throw new Error("Root budget fixture child lease was not durable before terminalization")
  }
  const finished = await value.taskStore.finish({ taskId: value.childTaskId, sessionId: value.sessionId,
    ownerId: value.childOwnerId, attemptCount: claimed.attemptCount, status: "failed",
    failureReason: "task_graph_verification_unverified", retryDisposition: "terminal", now: new Date() })
  expect(finished).toBe("failed")
  const terminal = await database.query<{ status: string; completedAt: Date | null; leaseOwner: string | null }>(`SELECT "status", "completedAt", "leaseOwner"
    FROM "sub_agent_tasks" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $4`,
  [value.childTaskId, value.sessionId, value.turnId, value.rootTaskId])
  expect(terminal.rows).toEqual([{ status: "failed", completedAt: expect.any(Date), leaseOwner: null }])
  const receipt = await database.query<{ count: number }>(`SELECT COUNT(*)::int AS "count" FROM "agent_events"
    WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "type" = 'item.delta'
      AND "idempotencyKey" = $4 AND "payload"->>'kind' = 'lifecycle'
      AND "payload"->'event'->>'type' = 'task.failed'
      AND "payload"->'event'->>'nodeKey' = $5`,
  [value.sessionId, value.turnId, value.childTaskId,
    taskGraphLifecycleKey(value.rootTaskId, ROOT_BUDGET_WAIT_CHILD_NODE_KEY, claimed.attemptCount, "task.failed"),
    ROOT_BUDGET_WAIT_CHILD_NODE_KEY])
  expect(receipt.rows[0]?.count).toBe(1)
}

async function readRootAgendaEventId(database: Pool, value: Fixture): Promise<string> {
  const agendaKey = cognitiveAgendaReceiptIdempotencyKey(value.rootStepId)
  if (!agendaKey) throw new Error("Root budget fixture has no agenda event key")
  const rows = await database.query<{ id: string }>(`SELECT "id" FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2
    AND "taskId" = $3 AND "correlationId" = $4 AND "type" = $5 AND "idempotencyKey" = $6`,
  [value.sessionId, value.turnId, value.rootTaskId, value.rootStepId, COGNITIVE_AGENDA_EVENT_TYPE, `turn:${value.turnId}:event:${agendaKey}`])
  if (rows.rows.length !== 1) throw new Error("Root budget fixture agenda event was not exact")
  return rows.rows[0]!.id
}

async function appendPauseModelEvent(database: Pool, value: Fixture, type: "model.started" | "model.completed", causationId: string): Promise<string> {
  const eventKind = type === "model.started" ? "model-started" : "model-completed"
  const idempotencyKey = `turn:${value.turnId}:event:${eventKind}:${value.rootStepId}`
  const eventId = idempotencyKey
  const payload = type === "model.started"
    ? { taskId: value.rootTaskId, provider: PROFILE.provider, model: PROFILE.model }
    : { taskId: value.rootTaskId, provider: PROFILE.provider, model: PROFILE.model, toolCallCount: 0 }
  const client = await database.connect()
  try {
    await client.query("BEGIN")
    const updated = await client.query<{ eventSequence: string | bigint }>(`UPDATE "agent_sessions" SET "eventSequence" = "eventSequence" + 1
      WHERE "id" = $1 AND "userId" = $2 RETURNING "eventSequence"`, [value.sessionId, value.userId])
    const eventSequence = updated.rows[0]?.eventSequence
    if (eventSequence === undefined) throw new Error("Root budget fixture session sequence was unavailable")
    const sequence = String(eventSequence)
    const event = { eventId, sessionId: value.sessionId, turnId: value.turnId, taskId: value.rootTaskId, itemId: null,
      sequence, type, actor: "orchestrator", correlationId: value.rootStepId, causationId, idempotencyKey, payload }
    await client.query(`INSERT INTO "agent_events" ("id", "sessionId", "turnId", "itemId", "taskId", "sequence", "type", "actor", "correlationId", "causationId", "idempotencyKey", "payload")
      VALUES ($1, $2, $3, NULL, $4, $5, $6, 'orchestrator', $7, $8, $9, $10::jsonb)`,
    [eventId, value.sessionId, value.turnId, value.rootTaskId, sequence, type, value.rootStepId, causationId, idempotencyKey, JSON.stringify(payload)])
    await client.query(`INSERT INTO "agent_outbox" ("id", "topic", "aggregateId", "idempotencyKey", "payload")
      VALUES ($1, 'agent.events', $2, $3, $4::jsonb)`,
    [`agent-outbox-${eventId}`, value.sessionId, `agent-event:${eventId}`, JSON.stringify(event)])
    await client.query("COMMIT")
    return eventId
  } catch (error: unknown) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

async function pauseBlockedCallCount(database: Pool, value: Fixture): Promise<number> {
  const rows = await database.query<{ count: number }>(`SELECT COUNT(*)::int AS "count" FROM "agent_events"
    WHERE "sessionId" = $1 AND "turnId" = $2 AND "type" = 'session.pause_blocked'
      AND "payload"->'blockers' ? 'started_external_call'`, [value.sessionId, value.turnId])
  return rows.rows[0]?.count ?? 0
}

async function bindCandidate(database: Pool, value: Fixture, lease: TurnLease,
  owner: TurnExecutionOwnerFence, candidate: Awaited<ReturnType<NonNullable<ReturnType<typeof createPgTurnEngineStore>["startRootBudgetWakeCandidate"]>>>):
  Promise<BoundRootBudgetCandidate> {
  const input = rootBudgetWaitContextInputFromOutcome(candidate.projection.outcome)
  if (!input || input.waitId !== value.waitId) throw new Error("Root budget fixture candidate has no strict outcome projection")
  const scope: TenantScope = { userId: value.userId }
  const builder = new StepContextBuilder(createPgInputClaimStore(database, scope), createPgContextOwnerFence(database))
  const snapshot = { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] }
  const context = await builder.build({ scope, sessionId: value.sessionId, turnId: value.turnId, stepId: candidate.step.id,
    taskId: value.rootTaskId, snapshot, now: new Date(), lease: { ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, now: new Date() },
    rootBudgetWait: input })
  const model = { profile: PROFILE } as unknown as ModelAdapter
  const request = buildModelRequest({ context, model, tools: [], sessionId: value.sessionId, turnId: value.turnId,
    stepId: candidate.step.id, userId: value.userId, taskId: value.rootTaskId, rootTaskId: value.rootTaskId,
    signal: new AbortController().signal })
  const binding = await createPgTurnEngineStore(database).bindRootBudgetWakeCandidate!({ owner, waitId: value.waitId, context, preparedRequest: request })
  return { binding, context }
}

async function persistCandidateStartedEvent(store: ReturnType<typeof createPgTurnEngineStore>, value: Fixture,
  owner: TurnExecutionOwnerFence, candidate: { step: { id: string; ordinal: number }; stepStartedCausationId: string }): Promise<string> {
  const key = `turn:${value.turnId}:event:step-started:${candidate.step.id}`
  return (await store.appendEvent({ owner, id: key, itemId: null, type: "step.started", correlationId: candidate.step.id,
    causationId: candidate.stepStartedCausationId, idempotencyKey: key,
    payload: { stepId: candidate.step.id, ordinal: candidate.step.ordinal, taskId: value.rootTaskId } })).id
}

function turnOwner(rootTaskId: string, lease: TurnLease): TurnExecutionOwnerFence {
  const owner = executionOwnerFence({ kind: "turn", taskId: rootTaskId, lease })
  if (owner.kind !== "turn") throw new Error("Root budget fixture requires a Root Turn owner fence")
  return owner
}

async function productionBudget(database: Pool, value: Fixture) {
  const client = await database.connect()
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED")
    const budget = await readRootStepReservations(client, { kind: "turn", userId: value.userId,
      sessionId: value.sessionId, turnId: value.turnId, taskId: value.rootTaskId, rootTaskId: value.rootTaskId })
    await client.query("COMMIT")
    return budget
  } catch (error: unknown) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { client.release() }
}

async function turnDispatchCount(database: Pool, value: Fixture): Promise<number> {
  const result = await database.query<{ count: number }>(`SELECT COUNT(*)::int AS "count" FROM "agent_outbox"
    WHERE "aggregateId" = $1 AND "topic" = 'agent.turn.dispatch' AND "idempotencyKey" = $2`,
  [value.sessionId, `turn-dispatch:${value.turnId}`])
  return result.rows[0]?.count ?? 0
}
async function candidateBindingCount(database: Pool, value: Fixture): Promise<number> {
  const result = await database.query<{ count: number }>(`SELECT COUNT(*)::int AS "count" FROM "agent_root_budget_wait_bindings"
    WHERE "userId" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $4 AND "waitId" = $5`,
  [value.userId, value.sessionId, value.turnId, value.rootTaskId, value.waitId])
  return result.rows[0]?.count ?? 0
}
async function countEvent(database: Pool, value: Fixture, stepId: string, type: string): Promise<number> {
  const result = await database.query<{ count: number }>(`SELECT COUNT(*)::int AS "count" FROM "agent_events"
    WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "correlationId" = $4 AND "type" = $5`,
  [value.sessionId, value.turnId, value.rootTaskId, stepId, type])
  return result.rows[0]?.count ?? 0
}
async function readSingleEvent(database: Pool, value: Fixture, stepId: string, type: string): Promise<{ id: string; causationId: string | null }> {
  const result = await database.query<{ id: string; causationId: string | null }>(`SELECT "id", "causationId" FROM "agent_events"
    WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "correlationId" = $4 AND "type" = $5`,
  [value.sessionId, value.turnId, value.rootTaskId, stepId, type])
  if (result.rows.length !== 1) throw new Error("Root budget fixture event was not exact")
  return result.rows[0]!
}
function rootEventWriter(owner: TurnExecutionOwnerFence, store: ReturnType<typeof createPgTurnEngineStore>): TurnExecutionEventWriter {
  // This is the same identity-to-owner mapping used by TurnEngine.bindStore, narrowed to the writer's append call.
  const executionStore: Pick<TurnExecutionStore, "appendEvent"> = {
    appendEvent: input => {
      const { identity, ...event } = input
      return store.appendEvent({ ...event, owner: identity })
    },
  }
  return new TurnExecutionEventWriter({ identity: owner, store: executionStore } as unknown as TurnExecutionOptions)
}
async function activeRootStreamingStepCount(database: Pool, value: Fixture, lease: TurnLease, stepId: string): Promise<number> {
  const result = await database.query<{ count: number }>(`SELECT COUNT(*)::int AS "count" FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = turn."userId"
    JOIN "sub_agent_tasks" AS task ON task."id" = turn."rootTaskId" AND task."sessionId" = turn."sessionId" AND task."turnId" = turn."id"
    JOIN "agent_steps" AS step ON step."sessionId" = turn."sessionId" AND step."turnId" = turn."id" AND step."taskId" = task."id"
    WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3 AND turn."status" = 'in_progress'
      AND turn."leaseOwnerId" = $4 AND turn."leaseVersion" = $5 AND turn."leaseExpiresAt" > $6
      AND session."status" IN ('running', 'pausing') AND task."id" = $7 AND task."rootTaskId" = task."id"
      AND task."parentTaskId" IS NULL AND task."role" = 'orchestrator' AND task."taskType" = 'root'
      AND task."status" = 'running' AND task."leaseOwner" = $4 AND task."leaseExpiresAt" > $6 AND task."attemptCount" = 1
      AND task."interruptRequestedAt" IS NULL AND step."id" = $8 AND step."status" = 'streaming'
      AND step."attempt" = 1`,
  [value.turnId, value.sessionId, value.userId, lease.ownerId, lease.leaseVersion, new Date(), value.rootTaskId, stepId])
  return result.rows[0]?.count ?? 0
}
async function unmatchedModelCallCount(database: Pool, value: Fixture, stepId: string): Promise<number> {
  const result = await database.query<{ count: number }>(`SELECT COUNT(*)::int AS "count" FROM "agent_events" AS started
    WHERE started."sessionId" = $1 AND started."turnId" = $2 AND started."taskId" = $3
      AND started."correlationId" = $4 AND started."type" = 'model.started' AND started."actor" = 'orchestrator'
      AND NOT EXISTS (SELECT 1 FROM "agent_events" AS finished WHERE finished."sessionId" = started."sessionId"
        AND finished."turnId" = started."turnId" AND finished."taskId" = started."taskId"
        AND finished."correlationId" = started."correlationId" AND finished."type" IN ('model.completed', 'model.failed'))`,
  [value.sessionId, value.turnId, value.rootTaskId, stepId])
  return result.rows[0]?.count ?? 0
}
async function latestPauseBlockerFlags(database: Pool, value: Fixture): Promise<{ call: boolean; streamingStep: boolean } | null> {
  const result = await database.query<{ call: boolean; streamingStep: boolean }>(`SELECT
    COALESCE("payload"->'blockers' ? 'started_external_call', false) AS "call",
    COALESCE("payload"->'blockers' ? 'streaming_step', false) AS "streamingStep"
    FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "type" = 'session.pause_blocked'
    ORDER BY "sequence" DESC LIMIT 1`, [value.sessionId, value.turnId])
  return result.rows[0] ?? null
}
async function readTurnRevision(database: Pool, turnId: string): Promise<number> {
  const result = await database.query<{ revision: number }>(`SELECT "revision" FROM "agent_turns" WHERE "id" = $1`, [turnId])
  if (result.rows.length !== 1 || !Number.isSafeInteger(result.rows[0]?.revision)) throw new Error("Root budget fixture Turn revision is unavailable")
  return result.rows[0]!.revision
}
async function readWaitStatus(database: Pool, value: Fixture): Promise<string> {
  const result = await database.query<{ status: string }>(`SELECT "status" FROM "agent_root_budget_waits"
    WHERE "id" = $1 AND "userId" = $2 AND "sessionId" = $3 AND "turnId" = $4 AND "rootTaskId" = $5`,
  [value.waitId, value.userId, value.sessionId, value.turnId, value.rootTaskId])
  return result.rows[0]?.status ?? "missing"
}
function safeClaimBoolean(value: unknown): string { return value === true ? "yes" : value === false ? "no" : "unknown" }
function safeClaimCount(value: unknown): string {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 100 ? String(value) : "many"
}
function safeClaimStatus(value: unknown): string {
  return typeof value === "string" && ["queued", "running", "waiting", "completed", "failed", "cancelled", "interrupted"].includes(value)
    ? value : "other"
}
function safeRetryClaimErrorCategory(error: unknown): string {
  if (!error || typeof error !== "object") return "db=unknown;constraint=other;table=other"
  const record = error as Record<string, unknown>
  const code = record.code
  const dbCode = code === "23503" ? "foreign_key" : code === "23505" ? "unique"
    : code === "23514" ? "check" : code === "40001" ? "serialization"
      : code === "40P01" ? "deadlock" : code === "55P03" ? "lock_unavailable"
        : code === "57014" ? "query_cancelled" : "other"
  const constraint = record.constraint === "agent_root_budget_waits_root_task_turn_session_fkey" ? "root_wait_root_scope" : "other"
  const table = record.table === "agent_root_budget_waits" ? "root_budget_waits"
    : record.table === "sub_agent_tasks" ? "sub_agent_tasks" : "other"
  return `db=${dbCode};constraint=${constraint};table=${table}`
}
async function safeRetryClaimIdentity(database: Pool, value: Fixture): Promise<string> {
  try {
    const result = await database.query<RetryClaimIdentityRow>(`SELECT
      EXISTS (SELECT 1 FROM "agent_sessions" AS session WHERE session."id" = $1 AND session."userId" = $2) AS "sessionMatches",
      EXISTS (SELECT 1 FROM "agent_turns" AS turn WHERE turn."id" = $3 AND turn."sessionId" = $1
        AND turn."userId" = $2 AND turn."rootTaskId" = $4) AS "turnMatches",
      EXISTS (SELECT 1 FROM "sub_agent_tasks" AS root WHERE root."id" = $4 AND root."sessionId" = $1
        AND root."turnId" = $3 AND root."rootTaskId" = $4 AND root."parentTaskId" IS NULL) AS "rootMatches",
      EXISTS (SELECT 1 FROM "sub_agent_tasks" AS child WHERE child."id" = $5 AND child."sessionId" = $1
        AND child."turnId" = $3 AND child."rootTaskId" = $4 AND child."parentTaskId" = $4
        AND child."role" = 'scout' AND child."taskType" = 'job_discovery') AS "childMatches",
      EXISTS (SELECT 1 FROM "sub_agent_tasks" AS child WHERE child."id" = $5 AND child."sessionId" = $1
        AND child."turnId" = $3 AND child."rootTaskId" = $4 AND child."leaseOwner" IS NULL
        AND child."leaseExpiresAt" IS NULL) AS "ownerClear",
      (SELECT COUNT(*)::int FROM "agent_root_budget_waits" AS wait WHERE wait."id" = $6) AS "waitIdRows",
      (SELECT COUNT(*)::int FROM "agent_root_budget_waits" AS wait WHERE wait."id" = $6 AND wait."userId" = $2
        AND wait."sessionId" = $1 AND wait."turnId" = $3 AND wait."rootTaskId" = $4) AS "waitScopeRows",
      EXISTS (SELECT 1 FROM "agent_root_budget_waits" AS wait JOIN "sub_agent_tasks" AS root
        ON root."id" = wait."rootTaskId" AND root."sessionId" = wait."sessionId" AND root."turnId" = wait."turnId"
        WHERE wait."id" = $6 AND wait."userId" = $2 AND wait."sessionId" = $1 AND wait."turnId" = $3
          AND wait."rootTaskId" = $4 AND root."id" = $4 AND root."parentTaskId" IS NULL) AS "waitRootLinked",
      (SELECT wait."status" FROM "agent_root_budget_waits" AS wait WHERE wait."id" = $6 AND wait."userId" = $2
        AND wait."sessionId" = $1 AND wait."turnId" = $3 AND wait."rootTaskId" = $4 LIMIT 1) AS "waitStatus",
      (SELECT child."status" FROM "sub_agent_tasks" AS child WHERE child."id" = $5 AND child."sessionId" = $1
        AND child."turnId" = $3 AND child."rootTaskId" = $4 LIMIT 1) AS "childStatus",
      (SELECT child."attemptCount" FROM "sub_agent_tasks" AS child WHERE child."id" = $5 AND child."sessionId" = $1
        AND child."turnId" = $3 AND child."rootTaskId" = $4 LIMIT 1) AS "attemptCount",
      (SELECT COUNT(*)::int FROM "agent_child_step_reservations" AS reservation WHERE reservation."sessionId" = $1
        AND reservation."turnId" = $3 AND reservation."rootTaskId" = $4 AND reservation."taskId" = $5) AS "reservationRows"`,
    [value.sessionId, value.userId, value.turnId, value.rootTaskId, value.childTaskId, value.waitId])
    const row = result.rows[0]
    if (!row) return "unavailable"
    return `sessionOwner=${safeClaimBoolean(row.sessionMatches)};turnRoot=${safeClaimBoolean(row.turnMatches)}`
      + `;root=${safeClaimBoolean(row.rootMatches)};child=${safeClaimBoolean(row.childMatches)}`
      + `;ownerClear=${safeClaimBoolean(row.ownerClear)};waitIdRows=${safeClaimCount(row.waitIdRows)}`
      + `;waitScopeRows=${safeClaimCount(row.waitScopeRows)};waitRootLinked=${safeClaimBoolean(row.waitRootLinked)}`
      + `;wait=${safeClaimStatus(row.waitStatus)};child=${safeClaimStatus(row.childStatus)}/${safeClaimCount(row.attemptCount)}`
      + `;reservations=${safeClaimCount(row.reservationRows)}`
  } catch { return "unavailable" }
}
async function readTurnStatus(database: Pool, turnId: string): Promise<string> {
  const result = await database.query<{ status: string }>(`SELECT "status" FROM "agent_turns" WHERE "id" = $1`, [turnId])
  return result.rows[0]?.status ?? "missing"
}
async function readSessionStatus(database: Pool, sessionId: string): Promise<string> {
  const result = await database.query<{ status: string }>(`SELECT "status" FROM "agent_sessions" WHERE "id" = $1`, [sessionId])
  return result.rows[0]?.status ?? "missing"
}
