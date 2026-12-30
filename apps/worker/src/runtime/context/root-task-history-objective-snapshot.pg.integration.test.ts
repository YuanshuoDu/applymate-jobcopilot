import { createHash, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { spawn, type ChildProcess } from "node:child_process"
import { fileURLToPath } from "node:url"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { Queue, QueueEvents } from "bullmq"
import { publishRootTaskHistoryEligibleOwnerBuildIntent } from "../../queue/root-task-history-eligible-owner-build-relay.js"
import { Pool, type PoolClient } from "pg"
import { Redis } from "ioredis"
import type { ModelAdapter } from "@jobcopilot/agent-model"
import type { TenantScope } from "@jobcopilot/agent-protocol"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { canonicalJson } from "@jobcopilot/shared"
import { createCanonicalTurnContextBuilder } from "../canonical-turn-context-builder.js"
import type { DirectRootTaskHistoryReader } from "../canonical-turn-root-task-history.js"
import { TurnEngine } from "../turns/turn-engine.js"
import type { TurnEngineEventInput, TurnEngineOptions, TurnEngineStore } from "../turns/turn-engine-types.js"
import { COGNITIVE_AGENDA_EVENT_TYPE } from "../turns/cognitive-agenda-receipt.js"
import type { TurnLease } from "../turns/lease.js"
import {
  acquireRootTaskHistoryChronologyLock, appendRootTaskHistoryChronologyWitness, readRootTaskHistoryChronologyWitness,
} from "./root-task-history-chronology-witness.js"
import { createPgDirectRootTaskHistoryStore, type DirectRootTaskHistoryLoadInput } from "./root-task-history-direct-store.js"
import { readRootTaskHistoryFence } from "./root-task-history-fence.js"
import { revalidateRootTaskHistoryCertifiedReplay } from "./root-task-history-certified-replay.js"
import { withRootTaskHistoryObjectiveSnapshot, ROOT_TASK_HISTORY_OBJECTIVE_SNAPSHOT_EVENT_TYPE,
  ROOT_TASK_HISTORY_SEARCH_FOOTPRINT_SNAPSHOT_EVENT_TYPE } from "./root-task-history-objective-snapshot.js"
import { rootTaskHistoryObjectiveCountsKey } from "./root-task-history-objective-snapshot-counts.js"
import { readRootTaskHistorySteerEvidence } from "./root-task-history-steer-evidence.js"
import { withRootTaskHistorySessionAuthorization } from "./root-task-history-session-memory.js"
import { createPgInputClaimStore } from "./input-claim-store.js"
import { createPgContextOwnerFence, StepContextBuilder } from "./step-context-builder.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, updateRootObjectiveHistoryProjection } from "./objective-history-projection.js"
import { executionOwnerFence } from "../execution-owner.js"
import { createPgRootTaskStore } from "../subagents/root-task-store.js"
import { claimTurnLease } from "../turns/lease.js"
import { createPgTurnEngineStore } from "../turns/turn-engine-store.js"
import { commitTurnTerminal } from "../turns/turn-engine-terminal-commit.js"
import { matchesAgentOutboxIdentity } from "../outbox-identity.js"
import { toRepositoryJson } from "../turns/turn-engine-output.js"
import { readRootTaskHistoryEligibleCoverageCertificateStrict } from "./root-task-history-eligible-coverage-certificate.js"
import { readRootTaskHistoryExplicitConsentGeneration } from "./root-task-history-explicit-consent-generation.js"
import {
  EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION, EXPLICIT_OBJECTIVE_HISTORY_ORIGIN,
  EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS,
  type RootTaskHistoryCoverageSemanticsVersion,
} from "./root-task-history-origin.js"
import type { ValidatedRootTaskHistoryOutcome } from "./root-task-history.js"
import {
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_INTENT_TOPIC,
  authorizeRootTaskHistoryEligibleOwnerBuildPublication,
  persistExplicitObjectiveRootTaskHistoryEligibleOwnerBuildIntent,
  readRootTaskHistoryEligibleOwnerBuildIntent,
  verifyLockedRootTaskHistoryEligibleOwnerBuildIntent,
} from "../../queue/root-task-history-eligible-owner-build-intent.js"
import {
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME, ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE,
  type RootTaskHistoryEligibleOwnerBuildJobData,
} from "../../queue/root-task-history-eligible-owner-build-job.js"
import { ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3 } from "../../queue/root-task-history-eligible-owner-build-job-wire.js"
import { readRootTaskHistoryOwnerBuildStartAnchor } from "../../queue/root-task-history-owner-build-start-anchor.js"
import { subagentDispatchJobId } from "../subagents/dispatch-identity.js"
import { currentTaskGraph, loadTaskGraph } from "../subagents/task-graph-pg-state.js"
import { parseTaskGraphSnapshot, TASK_GRAPH_SNAPSHOT_VERSION, taskGraphItemId } from "../subagents/task-graph-snapshot.js"
import { parseTaskGraphResultPage, parseTaskGraphResultPageRequest } from "../subagents/task-graph-result-page-contract.js"
import { buildGroundedTaskGraphFinalResponse } from "../subagents/task-graph-final-response.js"
import { buildTaskGraphFinalSummaryBinding } from "../subagents/task-graph-final-summary-binding.js"
import { buildTaskGraphFinalSourceManifest } from "../subagents/task-graph-final-source-manifest.js"
import { validateRoleResult } from "../subagents/role-results.js"

const replaySourceBarrierPath = fileURLToPath(new URL("./root-task-history-owner-build-replay-source-barrier.fixture.mjs", import.meta.url))
type ReplaySourceBarrier = {
  arm(identity: unknown): boolean
  waitAtReplaySourceRead(): Promise<unknown>
  release(): boolean
  record(token: unknown, query: unknown, code: unknown): boolean
  consume(metadata: unknown): boolean
  close(): void
}
type ReplaySourceReadControl = Pick<ReplaySourceBarrier, "waitAtReplaySourceRead"> & {
  recordReplaySourceRead(token: unknown, query: unknown, code: unknown): boolean
}
const replaySourceBarrierFixture = await import(replaySourceBarrierPath) as unknown as {
  createOwnerBuildProbeIdentityBinding(marker: (value: string) => void): {
    bind(line: string, phase: string): boolean
    read(): { turnId: string; rootTaskId: string } | undefined
  }
  createOwnerBuildReplaySourceReadBarrier(marker: (value: string) => void, expected: unknown): ReplaySourceBarrier
  awaitOwnerBuildSourceRead(query: (statement: unknown, ...args: unknown[]) => Promise<unknown>, statement: unknown,
    args: unknown[], reads: { replay: boolean }, control: ReplaySourceReadControl): Promise<unknown>
}

const DATABASE_NAME = "applymate_agent_brain_ci"
const REDIS_PATH = "/15"
const OBJECTIVE = "Plan an engineering search"
const CRITERIA = ["Keep the search within the saved locations"]
const EMPTY_SNAPSHOT = { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] } as const
const UNAVAILABLE_BUDGET = {
  kind: "turn_budget_current", status: "unavailable", advisoryOnly: true, pointInTime: true,
  notPermission: true, notReservation: true, notCompletionEvidence: true,
} as const

function disposableUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!value) {
    if (process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true") throw new Error("Objective snapshot tests require disposable PostgreSQL")
    return null
  }
  const url = new URL(value)
  if (process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true" || url.protocol !== "postgresql:"
    || url.hostname !== "127.0.0.1" || url.port !== "5432" || url.username !== "postgres" || url.password !== "postgres"
    || url.pathname !== `/${DATABASE_NAME}` || url.search || url.hash) {
    throw new Error("Objective snapshot tests require the dedicated loopback disposable URL")
  }
  return value
}

function disposableRedisUrl(): string | null {
  const value = process.env.AGENT_TURN_REDIS_TEST_URL
  if (!value) {
    if (process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true" || process.env.RUN_AGENT_TURN_REDIS_INTEGRATION === "1") {
      throw new Error("Worker snapshot restart tests require disposable Redis")
    }
    return null
  }
  const url = new URL(value)
  if (process.env.CI !== "true" || process.env.AGENT_TURN_REDIS_TEST_DISPOSABLE !== "true"
    || process.env.RUN_AGENT_TURN_REDIS_INTEGRATION !== "1" || url.protocol !== "redis:"
    || !["127.0.0.1", "localhost", "::1"].includes(url.hostname) || url.port !== "6379"
    || url.pathname !== REDIS_PATH || url.username || url.password || url.search || url.hash
    || process.env.REDIS_URL !== value) {
    throw new Error("Worker snapshot restart tests accept only disposable Redis DB 15")
  }
  return value
}

type Scenario = Readonly<{
  userId: string
  sessionId: string
  foreignSessionId: string
  sourceSessionId: string
  turnId: string
  rootTaskId: string
  stepId: string
  sourceTurnId: string
  sourceRootTaskId: string
  lease: TurnLease
  scope: TenantScope
  turnInput: { goal: string; successCriteria: readonly string[] }
}>

type PersistedEvent = Readonly<{
  id: string
  sessionId: string
  turnId: string
  taskId: string
  sequence: number
  type: string
  correlationId: string
  idempotencyKey: string
  payload: unknown
}>

async function insertEventAndOutbox(client: PoolClient, event: PersistedEvent): Promise<void> {
  await client.query(`INSERT INTO "agent_events" ("id","sessionId","turnId","itemId","taskId","sequence","type","actor",
    "correlationId","causationId","idempotencyKey","payload")
    VALUES ($1,$2,$3,NULL,$4,$5,$6,'orchestrator',$7,NULL,$8,$9::jsonb)`,
  [event.id, event.sessionId, event.turnId, event.taskId, event.sequence, event.type, event.correlationId,
    event.idempotencyKey, JSON.stringify(event.payload)])
  const payload = { eventId: event.id, sessionId: event.sessionId, turnId: event.turnId, taskId: event.taskId,
    itemId: null, sequence: String(event.sequence), type: event.type, actor: "orchestrator",
    correlationId: event.correlationId, causationId: null, idempotencyKey: event.idempotencyKey, payload: event.payload }
  await client.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload")
    VALUES ($1,'agent.events',$2,$3,$4::jsonb)`,
  [`agent-outbox-${event.id}`, event.sessionId, `agent-event:${event.id}`, JSON.stringify(payload)])
}

async function insertSourceHistory(pool: Pool, scenario: Scenario): Promise<void> {
  const sourceGraph = parseTaskGraphSnapshot({ schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [{
    key: "analyst", templateId: "analyst", goal: "PRIVATE_SOURCE_NODE_GOAL", successCriteria: ["PRIVATE_SOURCE_CRITERION"],
    dependsOn: [], depth: 1, taskId: `${scenario.sourceRootTaskId}-analyst`,
  }] })
  const sourceChildId = `${scenario.sourceRootTaskId}-analyst`
  await pool.query(`INSERT INTO "agent_turns" ("id","sessionId","userId","status","source","input","modelProfileSnapshot",
    "toolPolicySnapshot","budgetSnapshot","rootTaskId","leaseVersion","updatedAt")
    VALUES ($1,$2,$3,'failed','user',$4::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,$5,1,CURRENT_TIMESTAMP)`,
  [scenario.sourceTurnId, scenario.sourceSessionId, scenario.userId, JSON.stringify(scenario.turnInput), scenario.sourceRootTaskId])
  await pool.query(`INSERT INTO "sub_agent_tasks" ("id","sessionId","turnId","rootTaskId","parentTaskId","path","depth","role","taskType",
    "status","goal","constraints","successCriteria","allowedActions","context","expectedOutputSchema","modelProfileSnapshot",
    "toolPolicySnapshot","budgetSnapshot","attemptCount","maxAttempts","completedAt","updatedAt")
    VALUES ($1,$2,$3,$1,NULL,'/source',0,'orchestrator','root','failed',$4,'[]'::jsonb,$5::jsonb,'[]'::jsonb,
      '{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,1,1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
  [scenario.sourceRootTaskId, scenario.sourceSessionId, scenario.sourceTurnId, OBJECTIVE, JSON.stringify(scenario.turnInput.successCriteria)])
  await pool.query(`INSERT INTO "sub_agent_tasks" ("id","sessionId","turnId","rootTaskId","parentTaskId","path","depth","role","taskType",
    "status","goal","constraints","successCriteria","allowedActions","context","expectedOutputSchema","result","modelProfileSnapshot",
    "toolPolicySnapshot","budgetSnapshot","attemptCount","maxAttempts","completedAt","updatedAt")
    VALUES ($1,$2,$3,$4,$4,'/source/analyst',1,'analyst','job_analysis','completed','PRIVATE_SOURCE_NODE_GOAL','[]'::jsonb,
      '["PRIVATE_SOURCE_CRITERION"]'::jsonb,'[]'::jsonb,'{}'::jsonb,'{}'::jsonb,'{"private":"PRIVATE_SOURCE_RESULT"}'::jsonb,
      '{}'::jsonb,'{}'::jsonb,'{}'::jsonb,1,1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
  [sourceChildId, scenario.sourceSessionId, scenario.sourceTurnId, scenario.sourceRootTaskId])
  await pool.query(`INSERT INTO "agent_items" ("id","sessionId","turnId","taskId","type","status","revision","content","completedAt","updatedAt")
    VALUES ($1,$2,$3,$4,'task_graph','completed',1,$5::jsonb,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
  [taskGraphItemId(scenario.sourceRootTaskId), scenario.sourceSessionId, scenario.sourceTurnId, scenario.sourceRootTaskId, JSON.stringify(sourceGraph)])

  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    await client.query("SELECT set_config($1,$2,true)", ["app.user_id", scenario.userId])
    const chronologyLock = await acquireRootTaskHistoryChronologyLock(client, scenario.userId)
    const start: PersistedEvent = { id: `objective-snapshot-source-start-${scenario.sourceTurnId}`, sessionId: scenario.sourceSessionId,
      turnId: scenario.sourceTurnId, taskId: scenario.sourceRootTaskId, sequence: 1, type: "turn.started",
      correlationId: scenario.sourceTurnId, idempotencyKey: `turn:${scenario.sourceTurnId}:event:turn-started`,
      payload: { goal: OBJECTIVE, taskId: scenario.sourceRootTaskId, rootTaskId: scenario.sourceRootTaskId } }
    const terminal: PersistedEvent = { id: `objective-snapshot-source-failed-${scenario.sourceTurnId}`, sessionId: scenario.sourceSessionId,
      turnId: scenario.sourceTurnId, taskId: scenario.sourceRootTaskId, sequence: 2, type: "turn.failed",
      correlationId: scenario.sourceTurnId, idempotencyKey: `turn:${scenario.sourceTurnId}:event:turn-failed:task_failed`,
      payload: { turnId: scenario.sourceTurnId, taskId: scenario.sourceRootTaskId, errorCode: "task_failed", finalItemId: null } }
    await insertEventAndOutbox(client, start)
    await insertEventAndOutbox(client, terminal)
    await client.query(`UPDATE "agent_sessions" SET "eventSequence"=2 WHERE "id"=$1 AND "userId"=$2`,
      [scenario.sourceSessionId, scenario.userId])
    await appendRootTaskHistoryChronologyWitness(client, { userId: scenario.userId, sessionId: scenario.sourceSessionId,
      turnId: scenario.sourceTurnId, rootTaskId: scenario.sourceRootTaskId, boundary: "turn_start", boundaryEventId: start.id }, chronologyLock)
    await appendRootTaskHistoryChronologyWitness(client, { userId: scenario.userId, sessionId: scenario.sourceSessionId,
      turnId: scenario.sourceTurnId, rootTaskId: scenario.sourceRootTaskId, boundary: "root_terminal", boundaryEventId: terminal.id }, chronologyLock)
    await client.query("COMMIT")
  } catch (error: unknown) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { client.release() }

  const projected = await pool.connect()
  try {
    await projected.query("BEGIN")
    const identity = { userId: scenario.userId, sessionId: scenario.sourceSessionId,
      turnId: scenario.sourceTurnId, rootTaskId: scenario.sourceRootTaskId }
    if (!await updateRootObjectiveHistoryProjection(projected, identity)
      || !await updateRootObjectiveHistoryProjection(projected, identity, { terminalEventId: `objective-snapshot-source-failed-${scenario.sourceTurnId}` })) {
      throw new Error("Source Root objective history projection did not validate")
    }
    await projected.query("COMMIT")
  } catch (error: unknown) {
    await projected.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { projected.release() }
}

async function createScenario(pool: Pool, includePriorHistory = true): Promise<Scenario> {
  const suffix = randomUUID(), userId = `objective-snapshot-user-${suffix}`
  const sessionId = `objective-snapshot-session-${suffix}`, foreignSessionId = `objective-snapshot-foreign-session-${suffix}`
  const sourceSessionId = `objective-snapshot-source-session-${suffix}`, turnId = `objective-snapshot-turn-${suffix}`
  const rootTaskId = `objective-snapshot-root-${suffix}`, stepId = `objective-snapshot-step-${suffix}`
  const sourceTurnId = `objective-snapshot-source-turn-${suffix}`, sourceRootTaskId = `objective-snapshot-source-root-${suffix}`
  const now = new Date(), expires = new Date(now.getTime() + 300_000)
  const turnInput = { goal: OBJECTIVE, successCriteria: CRITERIA }
  const scenario: Scenario = { userId, sessionId, foreignSessionId, sourceSessionId, turnId, rootTaskId, stepId, sourceTurnId,
    sourceRootTaskId, scope: { userId }, turnInput,
    lease: { userId, sessionId, turnId, ownerId: `objective-snapshot-owner-${suffix}`, leaseVersion: 1,
      leaseStartedAt: now, leaseExpiresAt: expires } }
  await pool.query(`INSERT INTO "User" ("id","email","updatedAt") VALUES ($1,$2,CURRENT_TIMESTAMP)`, [userId, `${userId}@example.invalid`])
  await pool.query(`UPDATE "User" SET "agentTaskHistoryMemoryEnabled"=TRUE,"agentTaskHistoryMemoryConsentVersion"=1,"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$1`, [userId])
  for (const id of [sessionId, foreignSessionId, ...(includePriorHistory ? [sourceSessionId] : [])]) {
    await pool.query(`INSERT INTO "agent_sessions" ("id","userId","goal","status","source","eventSequence","updatedAt")
      VALUES ($1,$2,$3,'running','user',0,CURRENT_TIMESTAMP)`, [id, userId, OBJECTIVE])
  }
  await pool.query(`INSERT INTO "agent_turns" ("id","sessionId","userId","status","source","input","modelProfileSnapshot",
    "toolPolicySnapshot","budgetSnapshot","rootTaskId","leaseOwnerId","leaseExpiresAt","leaseStartedAt","leaseVersion","updatedAt")
    VALUES ($1,$2,$3,'in_progress','user',$4::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,$5,$6,$7,$8,1,$8)`,
  [turnId, sessionId, userId, JSON.stringify(turnInput), rootTaskId, scenario.lease.ownerId, expires, now])
  await pool.query(`INSERT INTO "sub_agent_tasks" ("id","sessionId","turnId","rootTaskId","parentTaskId","path","depth","role","taskType",
    "status","goal","constraints","successCriteria","allowedActions","context","expectedOutputSchema","attemptCount","maxAttempts",
    "leaseOwner","leaseExpiresAt","updatedAt")
    VALUES ($1,$2,$3,$1,NULL,'/current',0,'orchestrator','root','running',$4,'[]'::jsonb,$5::jsonb,'[]'::jsonb,
      '{}'::jsonb,'{}'::jsonb,1,2,$6,$7,$8)`,
  [rootTaskId, sessionId, turnId, OBJECTIVE, JSON.stringify(CRITERIA), scenario.lease.ownerId, expires, now])
  await pool.query(`INSERT INTO "agent_steps" ("id","sessionId","turnId","taskId","ordinal","attempt","status","inputThroughSequence","consumedInputIds","modelProfileSnapshot")
    VALUES ($1,$2,$3,$4,1,1,'streaming',0,'[]'::jsonb,'{}'::jsonb)`, [stepId, sessionId, turnId, rootTaskId])

  if (includePriorHistory) await insertSourceHistory(pool, scenario)
  await insertCurrentStart(pool, scenario)
  return scenario
}

async function insertCurrentStart(pool: Pool, scenario: Scenario): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    await client.query("SELECT set_config($1,$2,true)", ["app.user_id", scenario.userId])
    const chronologyLock = await acquireRootTaskHistoryChronologyLock(client, scenario.userId)
    const event: PersistedEvent = { id: `objective-snapshot-current-start-${scenario.turnId}`, sessionId: scenario.sessionId,
      turnId: scenario.turnId, taskId: scenario.rootTaskId, sequence: 1, type: "turn.started", correlationId: scenario.turnId,
      idempotencyKey: `turn:${scenario.turnId}:event:turn-started`,
      payload: { goal: OBJECTIVE, taskId: scenario.rootTaskId, rootTaskId: scenario.rootTaskId } }
    await insertEventAndOutbox(client, event)
    await client.query(`UPDATE "agent_sessions" SET "eventSequence"=1 WHERE "id"=$1 AND "userId"=$2`, [scenario.sessionId, scenario.userId])
    await appendRootTaskHistoryChronologyWitness(client, { userId: scenario.userId, sessionId: scenario.sessionId,
      turnId: scenario.turnId, rootTaskId: scenario.rootTaskId, boundary: "turn_start", boundaryEventId: event.id }, chronologyLock)
    await client.query("COMMIT")
  } catch (error: unknown) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { client.release() }
}

type ReaderCounts = { sameSession: number; crossSession: number }
function directReader(pool: Pool, counts: ReaderCounts): DirectRootTaskHistoryReader {
  const reader = createPgDirectRootTaskHistoryStore(pool)
  return {
    load: input => reader.load(input),
    loadWithClient: async (client, input) => {
      if (input.crossSessionRootTaskHistoryEnabled === true) counts.crossSession += 1
      else counts.sameSession += 1
      return reader.loadWithClient(client, input)
    },
  }
}

function contextBuilder(pool: Pool, scenario: Scenario, counts: ReaderCounts) {
  return createCanonicalTurnContextBuilder({ pool, store: createPgInputClaimStore(pool, scenario.scope), scope: scenario.scope,
    lease: scenario.lease, rootTaskId: scenario.rootTaskId, rootAttemptCount: 1, turnInput: scenario.turnInput,
    rootTaskObjective: { goal: OBJECTIVE, successCriteria: CRITERIA }, planningEnabled: true, selectedJobMode: false,
    crossSessionRootTaskHistoryEnabled: true, rootTaskHistoryDirectReader: directReader(pool, counts),
    currentRootBudgetReader: async () => UNAVAILABLE_BUDGET })
}

async function buildContext(pool: Pool, scenario: Scenario, counts: ReaderCounts) {
  const builder = contextBuilder(pool, scenario, counts), now = new Date()
  return builder.build({ scope: scenario.scope, sessionId: scenario.sessionId, turnId: scenario.turnId, stepId: scenario.stepId,
    snapshot: EMPTY_SNAPSHOT, now, lease: { ownerId: scenario.lease.ownerId, leaseVersion: scenario.lease.leaseVersion, now } })
}

function engineStore(): TurnEngineStore {
  return {
    startStep: async input => ({ id: input.stepId, ordinal: input.ordinal }),
    updateStep: async () => undefined,
    createItem: async input => ({ id: input.itemId, revision: 0 }),
    updateItem: async input => ({ id: input.itemId, revision: input.expectedRevision + 1 }),
    appendEvent: async input => ({ id: input.id }),
    recordFinalResponse: async () => undefined,
  }
}

function failingClosedEngine(pool: Pool, scenario: Scenario) {
  const counts: ReaderCounts = { sameSession: 0, crossSession: 0 }
  const builder = contextBuilder(pool, scenario, counts)
  const stream = vi.fn<ModelAdapter["stream"]>(() => { throw new Error("provider stream must not run before history verification") })
  const model: ModelAdapter = { id: "objective-snapshot-test", profile: {
    provider: "fixture", model: "fixture", nativeTools: false, structuredOutput: false, streaming: true, continuationCursor: false,
    supportsParallelTools: false, supportsStreamingToolArgs: false, supportsReasoningSummary: false,
    supportsResponseContinuation: false, supportsProviderConversation: false, supportsBackgroundResponse: false,
    maxContextTokens: null, maxOutputTokens: null, costClass: "low",
  }, stream }
  const contextBuilderForEngine: TurnEngineOptions["contextBuilder"] = { build: request => {
    const now = request.now ?? new Date()
    return builder.build({ scope: request.scope, sessionId: request.sessionId, turnId: request.turnId, stepId: request.stepId,
      snapshot: request.snapshot, now,
      lease: { ownerId: scenario.lease.ownerId, leaseVersion: scenario.lease.leaseVersion, now }, taskId: request.taskId })
  } }
  const engine = new TurnEngine({ lease: scenario.lease, scope: scenario.scope, goal: OBJECTIVE, snapshot: EMPTY_SNAPSHOT,
    contextBuilder: contextBuilderForEngine, store: engineStore(), model, tools: [], rootTaskId: scenario.rootTaskId,
    executeTool: async () => { throw new Error("unexpected tool call") }, maxSteps: 1,
    idFactory: scoped => scoped.endsWith(":step:0") ? scenario.stepId : `${scoped}:${randomUUID()}` })
  return { run: () => engine.run(), stream, counts }
}

async function snapshotEvent(pool: Pool, sessionId: string) {
  const rows = await pool.query<Record<string, unknown>>(`SELECT "id","sequence","idempotencyKey","payload" FROM "agent_events"
    WHERE "sessionId"=$1 AND "type"=$2`, [sessionId, ROOT_TASK_HISTORY_OBJECTIVE_SNAPSHOT_EVENT_TYPE])
  return rows.rows
}

async function cleanup(pool: Pool, scenario: Scenario): Promise<void> {
  const sessionIds = [scenario.sessionId, scenario.foreignSessionId, scenario.sourceSessionId]
  await pool.query(`DELETE FROM "agent_outbox" WHERE "aggregateId"=ANY($1::text[])
    OR "aggregateId" IN (SELECT "id" FROM "agent_sessions" WHERE "userId"=$2)`, [sessionIds, scenario.userId]).catch(() => undefined)
  await pool.query(`DELETE FROM "User" WHERE "id"=$1`, [scenario.userId]).catch(() => undefined)
}

type WorkerScenario = Readonly<{ fixture: Scenario; turnId: string }>
async function createWorkerScenario(pool: Pool): Promise<WorkerScenario> {
  const suffix = randomUUID(), userId = `objective-snapshot-worker-user-${suffix}`
  const sessionId = `objective-snapshot-worker-session-${suffix}`, sourceSessionId = `objective-snapshot-worker-source-${suffix}`
  const foreignSessionId = `objective-snapshot-worker-foreign-${suffix}`
  const sourceTurnId = `objective-snapshot-worker-source-turn-${suffix}`
  const sourceRootTaskId = `objective-snapshot-worker-source-root-${suffix}`
  const now = new Date(), expires = new Date(now.getTime() + 300_000)
  const turnInput = { goal: OBJECTIVE, successCriteria: [] as readonly string[] }
  const fixture: Scenario = {
    userId, sessionId, sourceSessionId, foreignSessionId, turnId: `pending-${suffix}`,
    rootTaskId: `pending-root-${suffix}`, stepId: `pending-step-${suffix}`, sourceTurnId, sourceRootTaskId,
    scope: { userId }, turnInput,
    lease: { userId, sessionId, turnId: `pending-${suffix}`, ownerId: `pending-owner-${suffix}`, leaseVersion: 1,
      leaseStartedAt: now, leaseExpiresAt: expires },
  }
  scenarios.push(fixture)
  await pool.query(`INSERT INTO "User" ("id","email","updatedAt") VALUES ($1,$2,CURRENT_TIMESTAMP)`, [userId, `${userId}@example.invalid`])
  await pool.query(`UPDATE "User" SET "agentTaskHistoryMemoryEnabled"=TRUE,"agentTaskHistoryMemoryConsentVersion"=1,
    "updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$1`, [userId])
  await pool.query(`INSERT INTO "agent_sessions" ("id","userId","goal","status","source","eventSequence","updatedAt")
    VALUES ($1,$2,$3,'running','user',0,CURRENT_TIMESTAMP),($4,$2,$3,'running','user',0,CURRENT_TIMESTAMP)`,
  [sessionId, userId, OBJECTIVE, sourceSessionId])
  await insertSourceHistory(pool, fixture)

  const dbModuleName = "@/lib/db", commandsModuleName = "@/lib/agent/control-plane/commands/agent-command-service"
  const webDatabase = await import(dbModuleName) as unknown as { db: { $disconnect(): Promise<void> } }
  const commands = await import(commandsModuleName) as unknown as { AgentCommandService: new(db: unknown) => {
    start(input: { sessionId: string; userId: string; clientMessageId: string; source: "user";
      content: { type: "text"; text: string }[] }): Promise<{ turnId: string; inputId: string; disposition: string }>
  } }
  try {
    const accepted = await new commands.AgentCommandService(webDatabase.db).start({
      sessionId, userId, clientMessageId: `objective-snapshot-start-${suffix}`, source: "user",
      content: [{ type: "text", text: OBJECTIVE }],
    })
    expect(accepted.disposition).toBe("started")
    return { fixture, turnId: accepted.turnId }
  } finally { await webDatabase.db.$disconnect() }
}

function startFixtureWorker(mode: string, input: { turnId: string; forceContextFailureForDiagnostic?: boolean }): WorkerFixtureProcess {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, CI: "true", NODE_ENV: "test",
    DATABASE_URL: databaseUrl!, AGENT_RUNTIME_PG_TEST_URL: databaseUrl!, AGENT_RUNTIME_PG_TEST_DISPOSABLE: "true",
    AGENT_RUNTIME_PG_TEST_REQUIRED: "true", RUN_AGENT_TURN_REDIS_INTEGRATION: "1",
    AGENT_TURN_REDIS_TEST_URL: redisUrl!, AGENT_TURN_REDIS_TEST_DISPOSABLE: "true", REDIS_URL: redisUrl!,
    ENABLE_AGENT_CHILD_EXECUTION: "1", ENABLE_AGENT_WAIT_RESOLVER: "1", ENABLE_AGENT_TASK_GRAPH_PLANNING: "1",
    ENABLE_AGENT_CROSS_SESSION_ROOT_TASK_HISTORY: "1",
  }
  const child = spawn(process.execPath, ["--import", "tsx", restartFixturePath, mode, JSON.stringify(input)], {
    cwd: workerCwd, env, stdio: ["pipe", "pipe", "pipe"],
  }) as WorkerFixtureProcess
  child.output = []
  child.errors = []
  let stdout = "", stderr = ""
  child.stdout?.setEncoding("utf8")
  child.stderr?.setEncoding("utf8")
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk
    const lines = stdout.split("\n")
    stdout = lines.pop() ?? ""
    child.output.push(...lines.map(line => line.trim()).filter(Boolean))
  })
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk
    const lines = stderr.split("\n")
    stderr = lines.pop() ?? ""
    child.errors.push(...lines.map(line => line.trim()).filter(Boolean))
  })
  workerProcesses.push(child)
  return child
}

async function runSearchFootprintSnapshotProcess(mode: "search-footprint-snapshot-write" | "search-footprint-snapshot-replay",
  input: Record<string, unknown>): Promise<{ searchFootprints: { roles: string[]; locations: string[]; atsSources: string[] }; reused: boolean }> {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, CI: "true", NODE_ENV: "test",
    DATABASE_URL: databaseUrl!, AGENT_RUNTIME_PG_TEST_URL: databaseUrl!, AGENT_RUNTIME_PG_TEST_DISPOSABLE: "true",
    AGENT_RUNTIME_PG_TEST_REQUIRED: "true" }
  const child = spawn(process.execPath, ["--import", "tsx", restartFixturePath, mode, JSON.stringify(input)], {
    cwd: workerCwd, env, stdio: ["ignore", "pipe", "pipe"],
  })
  let stdout = "", stderr = ""
  child.stdout?.setEncoding("utf8"); child.stderr?.setEncoding("utf8")
  child.stdout?.on("data", (chunk: string) => { stdout += chunk })
  child.stderr?.on("data", (chunk: string) => { stderr += chunk })
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("Search-footprint snapshot process timed out")) }, 30_000)
    child.once("error", error => { clearTimeout(timeout); reject(error) })
    child.once("close", code => {
      clearTimeout(timeout)
      const line = stdout.split("\n").find(value => value.startsWith("FIXTURE_SEARCH_FOOTPRINT_SNAPSHOT "))
      if (code !== 0 || !line) { reject(new Error(`Search-footprint snapshot process failed: ${stderr || stdout}`)); return }
      try { resolve(JSON.parse(line.slice("FIXTURE_SEARCH_FOOTPRINT_SNAPSHOT ".length)) as Awaited<ReturnType<typeof runSearchFootprintSnapshotProcess>>) }
      catch (error: unknown) { reject(error) }
    })
  })
}

async function waitForFixtureLine(child: WorkerFixtureProcess, marker: string, timeoutMs = 30_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (marker === "FIXTURE_MODEL_CONTEXT_A_OK" && child.output.includes("FIXTURE_MODEL_CONTEXT_A_INVALID")) {
      throw new Error("Snapshot restart Worker A rejected its model context before the restart boundary")
    }
    const line = child.output.find(value => value.startsWith(marker))
    if (line) return line
    const fixtureFailure = child.errors.find(value => value.startsWith("OBJECTIVE_SNAPSHOT_RESTART_FIXTURE_FAILED"))
    if (fixtureFailure) throw new Error(`Snapshot restart Worker reported ${fixtureFailure}`)
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Snapshot restart Worker exited before ${marker}: ${child.errors.join(" | ")}`)
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`Snapshot restart Worker timed out at ${marker}; stdout=${child.output.join(" | ")}; stderr=${child.errors.join(" | ")}`)
}

async function forceWorkerExit(child: WorkerFixtureProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>(resolve => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 3_000)
    child.once("exit", () => { clearTimeout(timer); resolve() })
    child.kill("SIGKILL")
  })
}

async function stopFixtureWorker(child: WorkerFixtureProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>(resolve => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000)
    child.once("exit", () => { clearTimeout(timer); resolve() })
    child.stdin?.write("shutdown\n")
  })
}

async function removeFixtureTurnJobs(turnId: string): Promise<void> {
  if (!turnQueue || !workerRedis || !turnJobId) return
  for (let generation = 0; generation < 5; generation += 1) {
    const jobId = turnJobId(turnId, generation)
    await workerRedis.del(`${turnQueue.toKey(jobId)}:lock`)
    const job = await turnQueue.getJob(jobId)
    if (job) await job.remove().catch(() => undefined)
  }
}

async function waitForWakeupTurn(pool: Pool, turnId: string, sessionId: string, timeoutMs = 20_000): Promise<number> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = await pool.query(`SELECT turn."status", wait."status" AS "waitStatus", wait."consumedAt",
        dispatch."publishedAt", dispatch."attemptCount"
      FROM "agent_turns" turn JOIN "agent_wait_conditions" wait ON wait."turnId"=turn."id"
      JOIN "agent_outbox" dispatch ON dispatch."aggregateId"=turn."sessionId" AND dispatch."topic"='agent.turn.dispatch'
        AND dispatch."idempotencyKey"='turn-dispatch:'||turn."id"
      WHERE turn."id"=$1 AND turn."sessionId"=$2 AND wait."idempotencyKey"=$3`,
    [turnId, sessionId, `objective-snapshot-wait:${turnId}`])
    const row = result.rows[0], generation = Math.max(0, Number(row?.attemptCount ?? 0) - 1)
    const job = turnQueue && turnJobId ? await turnQueue.getJob(turnJobId(turnId, generation)) : null
    if (row?.status === "queued" && row.waitStatus === "ready" && !row.consumedAt && row.publishedAt && job) return generation
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error("Snapshot restart did not reach published durable wakeup")
}

async function readSnapshotEnvelope(pool: Pool, sessionId: string) {
  const result = await pool.query(`SELECT event."id",event."sequence",event."idempotencyKey",event."payload",
      outbox."id" AS "outboxId",outbox."topic",outbox."aggregateId",outbox."idempotencyKey" AS "outboxKey",outbox."payload" AS "outboxPayload"
    FROM "agent_events" event JOIN "agent_outbox" outbox ON outbox."id"='agent-outbox-'||event."id"
    WHERE event."sessionId"=$1 AND event."type"=$2
      AND substring(event."idempotencyKey" from '^root-task-history-objective-snapshot:(.*):[0-9a-f]{64}:v2$')=$1 ORDER BY event."sequence"`,
  [sessionId, ROOT_TASK_HISTORY_OBJECTIVE_SNAPSHOT_EVENT_TYPE])
  return result.rows
}

async function waitForTurnStatus(pool: Pool, turnId: string, expected: "completed" | "failed", timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = await pool.query(`SELECT "status" FROM "agent_turns" WHERE "id"=$1`, [turnId])
    if (result.rows[0]?.status === expected) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`Snapshot restart Turn did not reach ${expected}`)
}

const TURN_FAILURE_DIAGNOSTIC_CODES = new Set([
  "final_unverified", "step_limit", "model_incomplete", "persistence_conflict", "invalid_output",
  "budget_exhausted", "no_progress", "evidence_missing", "evidence_conflict", "business_precondition_failed",
  "discovery_memory_overflow",
])
const DLQ_DIAGNOSTIC_CODES = new Set([
  "schema_invalid_payload", "max_retries_exhausted", "execution_failed", "lease_lost",
  "cognitive_agenda_resume_fence_invalid",
])
const DLQ_ERROR_DIAGNOSTIC_CODES = new Set([
  "lease_not_available", "lease_lost", "invalid_payload", "cognitive_agenda_resume_fence_invalid", "turn_execution_error",
])
const WAIT_DIAGNOSTIC_STATES = new Set(["waiting", "ready", "consumed", "cancelled", "failed", "expired"])
const WAIT_DIAGNOSTIC_KINDS = new Set(["objective_snapshot", "native_verification", "other"])
const CHILD_DIAGNOSTIC_STATES = new Set(["queued", "retrying", "waiting", "waiting_for_user", "waiting_for_dependency", "running"])
const TASK_DIAGNOSTIC_STATES = new Set([...CHILD_DIAGNOSTIC_STATES, "completed", "failed", "interrupted", "cancelled", "closed"])
const CHILD_DIAGNOSTIC_ROLES = new Set(["analyst", "auditor", "prepare", "reviewer", "scout", "writer", "gate", "audit", "orchestrator"])
const TASK_DIAGNOSTIC_TYPES = new Set([
  "analysis", "application_fill", "application_fill_for_review", "audit", "cover_letter", "cover_letter_draft",
  "cover_letter_review", "job_analysis", "job_discovery", "native_verification", "ordinary_audit", "research",
  "root", "root_turn", "scheduled_application_prepare", "scheduled_taskgraph_gate", "selected_job_discovery",
])
function safeDiagnosticCode(value: unknown, allowed: ReadonlySet<string>): string | null {
  return typeof value === "string" ? allowed.has(value) ? value : "other" : null
}

async function workerAExecutionDiagnostic(pool: Pool, turnId: string) {
  const result = await pool.query<{
    turnStatus: string; rootStatus: string | null; stepStarted: boolean; modelStarted: boolean; modelFailed: boolean
    rootTaskLinked: boolean; rootTaskPresent: boolean
    waitCount: number; openChildCount: number
    objectiveWaitStatus: string | null; objectiveWaitConsumed: boolean; objectiveWaitTargetCount: number | null
    objectiveWaitMatchedCount: number | null
    waitRows: Array<{ kind: string; status: string; consumed: boolean; targetCount: number | null; matchedCount: number | null }>
    objectiveWaitTargets: Array<{ role: string | null; taskType: string | null; status: string | null }>
    openChildren: Array<{ role: string | null; taskType: string | null; status: string | null; isObjectiveWaitTarget: boolean }>
    waitingWaitCount: number; readyWaitCount: number; unconsumedWaitCount: number
    openChildStatus: string | null; openChildRole: string | null
    hasTurnFailedEvent: boolean; turnFailureCode: string | null; dlqReasonCode: string | null; dlqErrorCode: string | null
  }>(
    `SELECT turn."status" AS "turnStatus", root."status" AS "rootStatus",
       turn."rootTaskId" IS NOT NULL AS "rootTaskLinked", root."id" IS NOT NULL AS "rootTaskPresent",
       (SELECT COUNT(*)::int FROM "agent_wait_conditions" wait WHERE wait."turnId"=turn."id") AS "waitCount",
       objective_wait."status" AS "objectiveWaitStatus",
       COALESCE(objective_wait."consumedAt" IS NOT NULL,false) AS "objectiveWaitConsumed",
       CASE WHEN jsonb_typeof(objective_wait."targetTaskIds")='array' THEN jsonb_array_length(objective_wait."targetTaskIds") ELSE NULL END AS "objectiveWaitTargetCount",
       CASE WHEN jsonb_typeof(objective_wait."matchedTaskIds")='array' THEN jsonb_array_length(objective_wait."matchedTaskIds") ELSE NULL END AS "objectiveWaitMatchedCount",
       (SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'kind', CASE WHEN wait."idempotencyKey"='objective-snapshot-wait:'||turn."id" THEN 'objective_snapshot'
            WHEN wait."idempotencyKey" LIKE 'native-verification:%' THEN 'native_verification' ELSE 'other' END,
          'status', CASE WHEN wait."status" IN ('waiting','ready','consumed','cancelled','failed','expired') THEN wait."status" ELSE 'other' END,
          'consumed', wait."consumedAt" IS NOT NULL,
          'targetCount', CASE WHEN jsonb_typeof(wait."targetTaskIds")='array' THEN jsonb_array_length(wait."targetTaskIds") ELSE NULL END,
          'matchedCount', CASE WHEN jsonb_typeof(wait."matchedTaskIds")='array' THEN jsonb_array_length(wait."matchedTaskIds") ELSE NULL END
        ) ORDER BY wait."createdAt"), '[]'::jsonb)
        FROM (SELECT * FROM "agent_wait_conditions" WHERE "turnId"=turn."id" ORDER BY "createdAt" LIMIT 8) AS wait) AS "waitRows",
       (SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'role', CASE WHEN child."role" IN ('analyst','auditor','prepare','reviewer','scout','writer','gate','audit','orchestrator') THEN child."role" ELSE 'other' END,
          'taskType', CASE WHEN child."taskType" IN ('analysis','application_fill','application_fill_for_review','audit','cover_letter','cover_letter_draft','cover_letter_review','job_analysis','job_discovery','native_verification','ordinary_audit','research','root','root_turn','scheduled_application_prepare','scheduled_taskgraph_gate','selected_job_discovery') THEN child."taskType" ELSE 'other' END,
          'status', CASE WHEN child."status" IN ('queued','retrying','waiting','waiting_for_user','waiting_for_dependency','running','completed','failed','interrupted','cancelled','closed') THEN child."status" ELSE 'other' END
        ) ORDER BY target."taskId"), '[]'::jsonb)
        FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(objective_wait."targetTaskIds")='array' THEN objective_wait."targetTaskIds" ELSE '[]'::jsonb END) AS target("taskId")
        LEFT JOIN "sub_agent_tasks" child ON child."id"=target."taskId" AND child."turnId"=turn."id"
          AND child."sessionId"=turn."sessionId" AND child."rootTaskId"=turn."rootTaskId") AS "objectiveWaitTargets",
       (SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'role', CASE WHEN child."role" IN ('analyst','auditor','prepare','reviewer','scout','writer','gate','audit','orchestrator') THEN child."role" ELSE 'other' END,
          'taskType', CASE WHEN child."taskType" IN ('analysis','application_fill','application_fill_for_review','audit','cover_letter','cover_letter_draft','cover_letter_review','job_analysis','job_discovery','native_verification','ordinary_audit','research','root','root_turn','scheduled_application_prepare','scheduled_taskgraph_gate','selected_job_discovery') THEN child."taskType" ELSE 'other' END,
          'status', CASE WHEN child."status" IN ('queued','retrying','waiting','waiting_for_user','waiting_for_dependency','running') THEN child."status" ELSE 'other' END,
          'isObjectiveWaitTarget', EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(objective_wait."targetTaskIds")='array' THEN objective_wait."targetTaskIds" ELSE '[]'::jsonb END) AS target("taskId") WHERE target."taskId"=child."id")
        ) ORDER BY child."id"), '[]'::jsonb)
        FROM "sub_agent_tasks" child WHERE child."turnId"=turn."id" AND child."sessionId"=turn."sessionId"
          AND child."rootTaskId"=turn."rootTaskId" AND child."id"<>turn."rootTaskId"
          AND (child."status" IS NULL OR child."status" NOT IN ('completed','failed','interrupted','cancelled','closed'))) AS "openChildren",
       (SELECT COUNT(*)::int FROM "agent_wait_conditions" wait WHERE wait."turnId"=turn."id" AND wait."status"='waiting') AS "waitingWaitCount",
       (SELECT COUNT(*)::int FROM "agent_wait_conditions" wait WHERE wait."turnId"=turn."id" AND wait."status"='ready') AS "readyWaitCount",
       (SELECT COUNT(*)::int FROM "agent_wait_conditions" wait WHERE wait."turnId"=turn."id" AND wait."consumedAt" IS NULL) AS "unconsumedWaitCount",
       (SELECT COUNT(*)::int FROM "sub_agent_tasks" child WHERE child."turnId"=turn."id" AND child."id"<>turn."rootTaskId"
         AND (child."status" IS NULL OR child."status" NOT IN ('completed','failed','interrupted','cancelled','closed'))) AS "openChildCount",
       (SELECT child."status" FROM "sub_agent_tasks" child WHERE child."turnId"=turn."id" AND child."id"<>turn."rootTaskId"
         AND (child."status" IS NULL OR child."status" NOT IN ('completed','failed','interrupted','cancelled','closed')) ORDER BY child."id" LIMIT 1) AS "openChildStatus",
       (SELECT child."role" FROM "sub_agent_tasks" child WHERE child."turnId"=turn."id" AND child."id"<>turn."rootTaskId"
         AND (child."status" IS NULL OR child."status" NOT IN ('completed','failed','interrupted','cancelled','closed')) ORDER BY child."id" LIMIT 1) AS "openChildRole",
       EXISTS(SELECT 1 FROM "agent_events" WHERE "turnId"=$1 AND "type"='step.started') AS "stepStarted",
       EXISTS(SELECT 1 FROM "agent_events" WHERE "turnId"=$1 AND "type"='model.started') AS "modelStarted",
       EXISTS(SELECT 1 FROM "agent_events" WHERE "turnId"=$1 AND "type"='model.failed') AS "modelFailed",
       EXISTS(SELECT 1 FROM "agent_events" WHERE "turnId"=$1 AND "type"='turn.failed') AS "hasTurnFailedEvent",
       (SELECT "payload"->>'errorCode' FROM "agent_events" WHERE "turnId"=$1 AND "type"='turn.failed' ORDER BY "sequence" DESC LIMIT 1) AS "turnFailureCode",
       (SELECT "payload"->>'reason_code' FROM "agent_outbox" WHERE "topic"='agent.turn.dlq'
         AND ("aggregateId"=turn."id" OR "aggregateId"=turn."sessionId")
         AND "payload"->>'turnId'=turn."id" AND "payload"->>'sessionId'=turn."sessionId" LIMIT 1) AS "dlqReasonCode",
       (SELECT "payload"->>'error_code' FROM "agent_outbox" WHERE "topic"='agent.turn.dlq'
         AND ("aggregateId"=turn."id" OR "aggregateId"=turn."sessionId")
         AND "payload"->>'turnId'=turn."id" AND "payload"->>'sessionId'=turn."sessionId" LIMIT 1) AS "dlqErrorCode"
     FROM "agent_turns" turn LEFT JOIN "sub_agent_tasks" root ON root."id"=turn."rootTaskId"
       AND root."sessionId"=turn."sessionId" AND root."turnId"=turn."id"
       LEFT JOIN "agent_wait_conditions" objective_wait ON objective_wait."turnId"=turn."id"
         AND objective_wait."idempotencyKey"='objective-snapshot-wait:'||turn."id"
     WHERE turn."id"=$1`, [turnId])
  const row = result.rows[0]
  if (!row) return null
  return {
    ...row,
    objectiveWaitStatus: typeof row.objectiveWaitStatus === "string" ? WAIT_DIAGNOSTIC_STATES.has(row.objectiveWaitStatus) ? row.objectiveWaitStatus : "other" : null,
    openChildStatus: typeof row.openChildStatus === "string" ? CHILD_DIAGNOSTIC_STATES.has(row.openChildStatus) ? row.openChildStatus : "other" : null,
    openChildRole: typeof row.openChildRole === "string" ? CHILD_DIAGNOSTIC_ROLES.has(row.openChildRole) ? row.openChildRole : "other" : null,
    objectiveWaitTargets: row.objectiveWaitTargets.map(target => ({
      role: safeDiagnosticCode(target.role, CHILD_DIAGNOSTIC_ROLES),
      taskType: safeDiagnosticCode(target.taskType, TASK_DIAGNOSTIC_TYPES),
      status: safeDiagnosticCode(target.status, TASK_DIAGNOSTIC_STATES),
    })),
    openChildren: row.openChildren.map(child => ({
      role: safeDiagnosticCode(child.role, CHILD_DIAGNOSTIC_ROLES),
      taskType: safeDiagnosticCode(child.taskType, TASK_DIAGNOSTIC_TYPES),
      status: safeDiagnosticCode(child.status, CHILD_DIAGNOSTIC_STATES),
      isObjectiveWaitTarget: child.isObjectiveWaitTarget,
    })),
    waitRows: row.waitRows.map(wait => ({
      kind: safeDiagnosticCode(wait.kind, WAIT_DIAGNOSTIC_KINDS) ?? "other",
      status: safeDiagnosticCode(wait.status, WAIT_DIAGNOSTIC_STATES) ?? "other",
      consumed: wait.consumed,
      targetCount: wait.targetCount,
      matchedCount: wait.matchedCount,
    })),
    turnFailureCode: safeDiagnosticCode(row.turnFailureCode, TURN_FAILURE_DIAGNOSTIC_CODES),
    dlqReasonCode: safeDiagnosticCode(row.dlqReasonCode, DLQ_DIAGNOSTIC_CODES),
    dlqErrorCode: safeDiagnosticCode(row.dlqErrorCode, DLQ_ERROR_DIAGNOSTIC_CODES),
  }
}

async function loadAuthorizedCurrentHistory(pool: Pool, fixture: Scenario, turnId: string) {
  const current = await pool.query<{
    userId: string; sessionId: string; turnId: string; ownerId: string; leaseVersion: number | string;
    leaseStartedAt: Date | string; leaseExpiresAt: Date | string; rootTaskId: string;
    rootAttemptCount: number | string; stepId: string
  }>(`SELECT turn."userId", turn."sessionId", turn."id" AS "turnId", turn."leaseOwnerId" AS "ownerId",
      turn."leaseVersion", turn."leaseStartedAt", turn."leaseExpiresAt", root."id" AS "rootTaskId",
      root."attemptCount" AS "rootAttemptCount", step."id" AS "stepId"
    FROM "agent_turns" turn JOIN "sub_agent_tasks" root ON root."id"=turn."rootTaskId"
      AND root."sessionId"=turn."sessionId" AND root."turnId"=turn."id" AND root."rootTaskId"=root."id"
    JOIN "agent_steps" step ON step."sessionId"=turn."sessionId" AND step."turnId"=turn."id"
      AND step."taskId"=root."id" AND step."attempt"=root."attemptCount" AND step."status"='streaming'
    WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND turn."status"='in_progress'
      AND turn."leaseOwnerId" IS NOT NULL AND turn."leaseExpiresAt">CURRENT_TIMESTAMP
      AND root."status"='running' AND root."leaseOwner"=turn."leaseOwnerId" AND root."leaseExpiresAt">CURRENT_TIMESTAMP
    ORDER BY step."ordinal" DESC LIMIT 1`, [turnId, fixture.sessionId, fixture.userId])
  const owner = current.rows[0]
  if (!owner) throw new Error("Snapshot restart did not retain its active owner fence")
  const asDate = (value: Date | string) => value instanceof Date ? value : new Date(value)
  const lease: TurnLease = {
    userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, ownerId: owner.ownerId,
    leaseVersion: Number(owner.leaseVersion), leaseStartedAt: asDate(owner.leaseStartedAt), leaseExpiresAt: asDate(owner.leaseExpiresAt),
  }
  const rootTaskId = owner.rootTaskId, rootAttemptCount = Number(owner.rootAttemptCount), stepId = owner.stepId
  const input: DirectRootTaskHistoryLoadInput = { lease, rootTaskId, rootAttemptCount, stepId, now: new Date(),
    crossSessionRootTaskHistoryEnabled: true }
  const reader = createPgDirectRootTaskHistoryStore(pool), client = await pool.connect()
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED")
    const result = await withRootTaskHistorySessionAuthorization(client, {
      scope: { userId: fixture.userId }, lease, rootTaskId, rootAttemptCount, stepId, environmentGateEnabled: true,
    }, async (authorizedClient, _authorization, allowed) => {
      if (!allowed) throw new Error("Snapshot restart history authorization was not retained")
      return (await reader.loadWithClient(authorizedClient, input)).filter(outcome => outcome.sourceSessionDiffers === true)
    })
    await client.query("COMMIT")
    return {
      ownerId: lease.ownerId,
      consentEnabled: result.authorization.consentEnabled,
      gateEnabledAtCapture: result.authorization.gateEnabledAtCapture,
      historyReadAllowed: result.historyReadAllowed,
      sourceTurnIds: result.workResult.map(outcome => outcome.sourceTurnId),
    }
  } catch (error: unknown) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { client.release() }
}

async function runObjectiveSnapshotWorkerRestart(pool: Pool, corrupt: boolean): Promise<void> {
  const { fixture, turnId } = await createWorkerScenario(pool)
  let queuePaused = false
  let sourceSessionArchived = false
  let workerA: WorkerFixtureProcess | undefined, workerB: WorkerFixtureProcess | undefined
  try {
    if (await turnQueue!.isPaused()) await turnQueue!.resume()
    workerA = startFixtureWorker("worker-a", { turnId })
    const workerAPid = workerA.pid
    expect(workerAPid).toBeTruthy()
    await waitForFixtureLine(workerA, "FIXTURE_WORKER_READY_A")
    try { await waitForFixtureLine(workerA, "FIXTURE_MODEL_CONTEXT_A_OK", 45_000) } catch {
      const markers = ["FIXTURE_MODEL_STREAM_ENTERED_A", "FIXTURE_MODEL_CONTEXT_A_INVALID", "FIXTURE_MODEL_CONTEXT_A_OK"]
        .filter(marker => workerA!.output.includes(marker))
      const contextDiagnostic = workerA!.output.find(line => line.startsWith("FIXTURE_MODEL_CONTEXT_A_INVALID")) ?? "none"
      const historyDiagnostic = workerA!.output.find(line => line.startsWith("FIXTURE_HISTORY_A")) ?? "none"
      const execution = await workerAExecutionDiagnostic(pool, turnId)
      const fixtureFailure = ["OBJECTIVE_SNAPSHOT_RESTART_FIXTURE_FAILED_RESTART_BOUNDARY_MISSING", "OBJECTIVE_SNAPSHOT_RESTART_FIXTURE_FAILED_UNCLASSIFIED"]
        .find(marker => workerA!.errors.includes(marker)) ?? "none"
      throw new Error(`Snapshot restart Worker A did not reach its model context; markers=${markers.join(",") || "none"}; contextDiagnostic=${contextDiagnostic}; historyDiagnostic=${historyDiagnostic}; fixtureFailure=${fixtureFailure}; execution=${JSON.stringify(execution)}`)
    }
    const initialSnapshot = await readSnapshotEnvelope(pool, fixture.sessionId)
    expect(initialSnapshot).toHaveLength(1)
    const initialPayload = initialSnapshot[0]?.payload as Record<string, unknown>
    expect((initialPayload.outcomes as Array<{ sourceTurnId: string }>).map(outcome => outcome.sourceTurnId))
      .toEqual([fixture.sourceTurnId])
    const eligibleHistory = await loadAuthorizedCurrentHistory(pool, fixture, turnId)
    expect(eligibleHistory.ownerId).toBe(`web:${turnId}`)
    expect(eligibleHistory).toMatchObject({ consentEnabled: true, gateEnabledAtCapture: true, historyReadAllowed: true })
    expect(eligibleHistory.sourceTurnIds).toEqual([fixture.sourceTurnId])
    const archived = await pool.query(`UPDATE "agent_sessions" SET "status"='archived'
      WHERE "id"=$1 AND "userId"=$2 AND "status"='running' RETURNING "id"`, [fixture.sourceSessionId, fixture.userId])
    expect(archived.rowCount).toBe(1)
    sourceSessionArchived = true
    const excludedHistory = await loadAuthorizedCurrentHistory(pool, fixture, turnId)
    expect(excludedHistory.ownerId).toBe(`web:${turnId}`)
    expect(excludedHistory).toMatchObject({ consentEnabled: true, gateEnabledAtCapture: true, historyReadAllowed: true })
    expect(excludedHistory.sourceTurnIds).toEqual([])
    expect((await pool.query<{ enabled: boolean }>(`SELECT "agentTaskHistoryMemoryEnabled" AS "enabled" FROM "User" WHERE "id"=$1`,
      [fixture.userId])).rows[0]?.enabled).toBe(true)
    expect(await readSnapshotEnvelope(pool, fixture.sessionId)).toEqual(initialSnapshot)
    workerA.stdin?.write("continue-turn\n")
    await waitForFixtureLine(workerA, "FIXTURE_PARENT_SUSPENDED")
    const initialOutbox = initialSnapshot[0]?.outboxPayload as Record<string, unknown>
    expect(initialOutbox.payload).toEqual(initialPayload)
    expect((initialPayload.outcomes as Array<{ sourceTurnId: string }>).map(outcome => outcome.sourceTurnId))
      .toEqual([fixture.sourceTurnId])

    await turnQueue!.pause()
    queuePaused = true
    expect(await turnQueue!.isPaused()).toBe(true)
    workerA.stdin?.write("complete-child\n")
    await waitForFixtureLine(workerA, "FIXTURE_RESTART_BOUNDARY_READY")
    const sourceReads = await waitForFixtureLine(workerA, "FIXTURE_CROSS_SESSION_SOURCE_QUERY_COUNT_A")
    expect(Number(sourceReads.split(" ").at(-1))).toBeGreaterThan(0)
    const wakeupGeneration = await waitForWakeupTurn(pool, turnId, fixture.sessionId)
    expect(wakeupGeneration).toBeGreaterThan(0)

    if (corrupt) {
      const snapshotId = String(initialSnapshot[0]?.id)
      const outboxId = String(initialSnapshot[0]?.outboxId)
      const changedEvent = await pool.query(`UPDATE "agent_events" SET "payload"=jsonb_set("payload",'{objectiveDigest}','"tampered"'::jsonb)
        WHERE "id"=$1 AND "sessionId"=$2`, [snapshotId, fixture.sessionId])
      const changedOutbox = await pool.query(`UPDATE "agent_outbox" SET "payload"=jsonb_set("payload",'{payload,objectiveDigest}','"tampered"'::jsonb)
        WHERE "id"=$1 AND "aggregateId"=$2`, [outboxId, fixture.sessionId])
      expect(changedEvent.rowCount).toBe(1)
      expect(changedOutbox.rowCount).toBe(1)
    }
    const retainedBeforeRestart = await readSnapshotEnvelope(pool, fixture.sessionId)
    expect(retainedBeforeRestart).toHaveLength(1)
    expect((retainedBeforeRestart[0]?.outboxPayload as Record<string, unknown>).payload)
      .toEqual(retainedBeforeRestart[0]?.payload)
    if (corrupt) expect((retainedBeforeRestart[0]?.payload as Record<string, unknown>).objectiveDigest).toBe("tampered")
    else expect(retainedBeforeRestart).toEqual(initialSnapshot)

    await forceWorkerExit(workerA)
    expect(workerA.signalCode).toBe("SIGKILL")
    workerB = startFixtureWorker(corrupt ? "worker-b-corrupt" : "worker-b", { turnId })
    expect(workerB.pid).not.toBe(workerAPid)
    await waitForFixtureLine(workerB, "FIXTURE_WORKER_READY_B")
    await turnQueue!.resume()
    queuePaused = false

    if (corrupt) {
      await waitForFixtureLine(workerB, "FIXTURE_CORRUPTION_FAILED_CLOSED")
      await waitForFixtureLine(workerB, "FIXTURE_MODEL_STREAM_NOT_ENTERED_B")
      expect(workerB.output).not.toContain("FIXTURE_MODEL_STREAM_ENTERED_B")
      expect(await pool.query(`SELECT 1 FROM "agent_turns" WHERE "id"=$1 AND "status"='failed'`, [turnId]).then(result => result.rows))
        .toHaveLength(1)
      const terminal = await pool.query<{ payload: { errorCode?: string } }>(`SELECT "payload" FROM "agent_events"
        WHERE "turnId"=$1 AND "type"='turn.failed' ORDER BY "sequence" DESC LIMIT 1`, [turnId])
      expect(terminal.rows[0]?.payload.errorCode).toBe("persistence_conflict")
      const finalSnapshot = await readSnapshotEnvelope(pool, fixture.sessionId)
      expect(finalSnapshot).toEqual(retainedBeforeRestart)
      const replaySourceReads = await waitForFixtureLine(workerB, "FIXTURE_CROSS_SESSION_SOURCE_QUERY_COUNT_B")
      expect(Number(replaySourceReads.split(" ").at(-1))).toBe(0)
      await stopFixtureWorker(workerB)
      expect(workerB.exitCode).toBe(0)
    } else {
      const contextLine = await waitForFixtureLine(workerB, "FIXTURE_MODEL_CONTEXT_B_OK")
      expect(contextLine).toBe("FIXTURE_MODEL_CONTEXT_B_OK")
      expect(workerB.output).toContain("FIXTURE_MODEL_STREAM_ENTERED_B")
      const replaySourceReads = await waitForFixtureLine(workerB, "FIXTURE_CROSS_SESSION_SOURCE_QUERY_COUNT_B")
      expect(Number(replaySourceReads.split(" ").at(-1))).toBe(0)
      expect(await readSnapshotEnvelope(pool, fixture.sessionId)).toEqual(initialSnapshot)
      const payload = (await readSnapshotEnvelope(pool, fixture.sessionId))[0]?.payload as Record<string, unknown>
      const sourceTurnIds = (payload.outcomes as Array<{ sourceTurnId: string }>).map(outcome => outcome.sourceTurnId)
      expect(sourceTurnIds).toEqual([fixture.sourceTurnId])
      workerB.stdin?.write("release-model\n")
      try { await waitForTurnStatus(pool, turnId, "completed", 30_000) } catch {
        const childMarkers = workerA!.output.filter(line => line === "FIXTURE_PARENT_SUSPENDED" || line === "FIXTURE_CHILD_EXECUTOR_RETURNING_COMPLETED")
        const markers = workerB.output.filter(line => /^FIXTURE_(WORKER_READY_B|MODEL_STREAM_ENTERED_B|MODEL_CONTEXT_B_OK|CROSS_SESSION_SOURCE_QUERY_COUNT_B|MODEL_RELEASE_RECEIVED_B|MODEL_FINAL_TEXT_EMITTED_B|MODEL_COMPLETION_EVENT_B|NATIVE_VERIFIER_STARTED|NATIVE_VERIFIER_RETURNED)\b/.test(line))
        const phaseDiagnostics = workerB.output.filter(line => line.startsWith("FIXTURE_PHASE_DIAGNOSTICS_B ")).at(-1) ?? "none"
        const fixtureFailure = workerB.errors.find(line => line.startsWith("OBJECTIVE_SNAPSHOT_RESTART_FIXTURE_FAILED")) ?? "none"
        const execution = await workerAExecutionDiagnostic(pool, turnId)
        throw new Error(`Snapshot restart Turn did not reach completed; childMarkers=${childMarkers.join(",") || "none"}; workerBMarkers=${markers.join(",") || "none"}; phaseDiagnostics=${phaseDiagnostics}; fixtureFailure=${fixtureFailure}; execution=${JSON.stringify(execution)}`)
      }
      await stopFixtureWorker(workerB)
      expect(workerB.exitCode).toBe(0)
    }
  } finally {
    for (const child of [workerA, workerB]) if (child) await forceWorkerExit(child)
    if (sourceSessionArchived) await pool.query(`UPDATE "agent_sessions" SET "status"='running'
      WHERE "id"=$1 AND "userId"=$2 AND "status"='archived'`, [fixture.sourceSessionId, fixture.userId])
    if (!(await turnQueue!.isPaused())) { await turnQueue!.pause(); queuePaused = true }
    await removeFixtureTurnJobs(turnId)
    if (queuePaused || await turnQueue!.isPaused()) await turnQueue!.resume()
  }
}

const databaseUrl = disposableUrl(), redisUrl = disposableRedisUrl()
const describePg = databaseUrl ? describe : describe.skip
const describeWorkerRestart = databaseUrl && redisUrl ? describe : describe.skip
const restartFixturePath = fileURLToPath(new URL("./root-task-history-objective-snapshot-process-restart.fixture.mjs", import.meta.url))
const workerCwd = fileURLToPath(new URL("../../..", import.meta.url))
let pool: Pool | undefined
let workerRedis: Redis | undefined
let turnQueue: Queue | undefined
let turnJobId: ((turnId: string, generation?: number) => string) | undefined
const scenarios: Scenario[] = []
type WorkerFixtureProcess = ChildProcess & { output: string[]; errors: string[] }
const workerProcesses: WorkerFixtureProcess[] = []

describePg("root task history objective snapshot PostgreSQL durability", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl!
    pool = new Pool({ connectionString: databaseUrl!, max: 8 })
    if (redisUrl) {
      process.env.REDIS_URL = redisUrl
      const [turnModule, queueModule] = await Promise.all([
        import("../turns/recovery-scanner.js"), import("../turns/turn-queue.js"),
      ])
      turnJobId = turnModule.turnJobId
      workerRedis = new Redis(redisUrl, { maxRetriesPerRequest: null, connectTimeout: 2_000, retryStrategy: attempt => attempt > 3 ? null : 100 })
      await workerRedis.ping()
      turnQueue = new Queue(queueModule.TURN_QUEUE_NAME, { connection: workerRedis, skipVersionCheck: true })
      await turnQueue.waitUntilReady()
    }
  })
  afterEach(async () => {
    for (const child of workerProcesses.splice(0)) await forceWorkerExit(child)
    if (turnQueue && await turnQueue.isPaused()) await turnQueue.resume()
    while (scenarios.length) await cleanup(pool!, scenarios.pop()!)
  })
  afterAll(async () => {
    await turnQueue?.close()
    await workerRedis?.quit()
    await pool?.end()
  })

  it("commits a non-empty snapshot and replays it from a new connection without reloading prior outcomes", async () => {
    const fixture = await createScenario(pool!, true); scenarios.push(fixture)
    const reads: ReaderCounts = { sameSession: 0, crossSession: 0 }
    const firstContext = await buildContext(pool!, fixture, reads)
    const firstEvents = await snapshotEvent(pool!, fixture.sessionId)
    expect(firstEvents).toHaveLength(1)
    expect(firstContext.blocks.find(block => block.id === "observation:root-task-history")?.content).toMatchObject({
      historical: true, turns: [{ nodes: [{ taskKind: "analyst", status: "completed" }] }],
    })
    const storedPayload = firstEvents[0]?.payload as Record<string, unknown>
    expect(storedPayload.outcomes).toMatchObject([{ sourceTurnId: fixture.sourceTurnId, sourceRootTaskId: fixture.sourceRootTaskId,
      sourceSessionDiffers: true, taskGraph: { nodes: [{ templateId: "analyst", status: "completed" }] } }])
    const serialized = JSON.stringify(storedPayload)
    expect(serialized).not.toMatch(/PRIVATE_SOURCE_(NODE_GOAL|CRITERION|RESULT)/)
    const outbox = await pool!.query<Record<string, unknown>>(`SELECT "id","topic","aggregateId","idempotencyKey","payload"
      FROM "agent_outbox" WHERE "id"=$1`, [`agent-outbox-${String(firstEvents[0]?.id)}`])
    expect(outbox.rows).toHaveLength(1)
    expect(outbox.rows[0]).toMatchObject({ topic: "agent.events", aggregateId: fixture.sessionId,
      idempotencyKey: `agent-event:${String(firstEvents[0]?.id)}` })
    expect((outbox.rows[0]?.payload as Record<string, unknown>).payload).toEqual(storedPayload)
    expect(reads.crossSession).toBe(1)

    const firstPid = Number((await pool!.query<{ pid: number }>("SELECT pg_backend_pid()::int AS pid")).rows[0]?.pid)
    const replayPool = new Pool({ connectionString: databaseUrl!, max: 2 })
    try {
      const replayPid = Number((await replayPool.query<{ pid: number }>("SELECT pg_backend_pid()::int AS pid")).rows[0]?.pid)
      expect(replayPid).not.toBe(firstPid)
      const replayContext = await buildContext(replayPool, fixture, reads)
      expect(replayContext.blocks.find(block => block.id === "observation:root-task-history")?.content)
        .toEqual(firstContext.blocks.find(block => block.id === "observation:root-task-history")?.content)
      expect(reads.crossSession).toBe(1)
      expect(await snapshotEvent(replayPool, fixture.sessionId)).toHaveLength(1)
    } finally { await replayPool.end() }
  })

  it("commits and replays an immutable empty snapshot when no prior Root is eligible", async () => {
    const fixture = await createScenario(pool!, false); scenarios.push(fixture)
    const reads: ReaderCounts = { sameSession: 0, crossSession: 0 }
    await buildContext(pool!, fixture, reads)
    const first = await snapshotEvent(pool!, fixture.sessionId)
    expect(first).toHaveLength(1)
    expect((first[0]?.payload as Record<string, unknown>).outcomes).toEqual([])
    const sequenceBeforeReplay = (await pool!.query<{ eventSequence: string }>(`SELECT "eventSequence"::text AS "eventSequence" FROM "agent_sessions" WHERE "id"=$1`, [fixture.sessionId])).rows[0]?.eventSequence
    const replayPool = new Pool({ connectionString: databaseUrl!, max: 1 })
    try {
      const before = reads.crossSession
      await buildContext(replayPool, fixture, reads)
      expect(reads.crossSession).toBe(before)
      expect(await snapshotEvent(replayPool, fixture.sessionId)).toHaveLength(1)
      expect((await replayPool.query<{ eventSequence: string }>(`SELECT "eventSequence"::text AS "eventSequence" FROM "agent_sessions" WHERE "id"=$1`, [fixture.sessionId])).rows[0]?.eventSequence)
        .toBe(sequenceBeforeReplay)
    } finally { await replayPool.end() }
  })

  it("replays a footprint-only projection after a separate process restart without an outcomes payload", async () => {
    const fixture = await createScenario(pool!, false); scenarios.push(fixture)
    await pool!.query(`UPDATE "agent_turns" SET "input" = jsonb_set("input", '{intent}', $2::jsonb)
      WHERE "id"=$1 AND "sessionId"=$3 AND "userId"=$4`, [fixture.turnId,
      JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT), fixture.sessionId, fixture.userId])
    const client = await pool!.connect()
    let fence: Awaited<ReturnType<typeof readRootTaskHistoryFence>> | undefined
    try {
      await client.query("BEGIN")
      await client.query("SELECT set_config($1,$2,true)", ["app.user_id", fixture.userId])
      fence = await readRootTaskHistoryFence(client, { lease: fixture.lease, rootTaskId: fixture.rootTaskId,
        rootAttemptCount: 1, stepId: fixture.stepId, now: new Date(), crossSessionRootTaskHistoryEnabled: true,
        searchFootprintReadAllowed: true })
      const steer = await readRootTaskHistorySteerEvidence(client, fixture.scope, { sessionId: fixture.sessionId,
        turnId: fixture.turnId, stepId: fixture.stepId,
        lease: { ownerId: fixture.lease.ownerId, leaseVersion: fixture.lease.leaseVersion, now: new Date() } })
      expect(steer).toEqual({ kind: "no_accepted_steer" })
      await client.query("COMMIT")
    } catch (error: unknown) {
      await client.query("ROLLBACK").catch(() => undefined)
      throw error
    } finally { client.release() }
    if (!fence?.searchFootprintOrigin || !fence.searchFootprintStartWitness) throw new Error("Search-footprint restart fixture lacks an exact objective-origin fence")
    const searchFootprints = { roles: ["Backend Engineer"], locations: ["Dublin"], atsSources: ["lever"] }
    const processInput = { lease: { ...fixture.lease,
      leaseStartedAt: fixture.lease.leaseStartedAt.toISOString(), leaseExpiresAt: fixture.lease.leaseExpiresAt.toISOString() },
      rootTaskId: fixture.rootTaskId, authorization: { eventId: `search-footprint-auth-${fixture.turnId}`,
        sessionId: fixture.sessionId, userId: fixture.userId, consentVersion: 1, consentEnabled: false, gateEnabledAtCapture: false },
      fence: { currentStartSequence: fence.currentStartSequence.toString(), searchFootprintStartWitness: fence.searchFootprintStartWitness,
        objectiveDigest: fence.objectiveDigest, searchFootprintOrigin: fence.searchFootprintOrigin }, acceptedInputRevision: "0", searchFootprints }

    const firstProcess = await runSearchFootprintSnapshotProcess("search-footprint-snapshot-write", processInput)
    expect(firstProcess).toEqual({ searchFootprints, reused: false })
    const events = await pool!.query<Record<string, unknown>>(`SELECT "id","sequence","idempotencyKey","payload" FROM "agent_events"
      WHERE "sessionId"=$1 AND "type"=$2`, [fixture.sessionId, ROOT_TASK_HISTORY_SEARCH_FOOTPRINT_SNAPSHOT_EVENT_TYPE])
    expect(events.rows).toHaveLength(1)
    const payload = events.rows[0]?.payload as Record<string, unknown>
    expect(payload).toEqual({ schemaVersion: "agent-harness.v2.root-task-history-search-footprint-snapshot.v1", searchFootprints })
    expect(JSON.stringify(payload)).not.toMatch(/outcomes|sourceTurnId|sourceRootTaskId|PRIVATE|sessionId|userId|objectiveDigest/)
    expect(await snapshotEvent(pool!, fixture.sessionId)).toHaveLength(0)

    const afterRestart = await runSearchFootprintSnapshotProcess("search-footprint-snapshot-replay", processInput)
    expect(afterRestart).toEqual({ searchFootprints, reused: true })
    expect((await pool!.query(`SELECT "id" FROM "agent_events" WHERE "sessionId"=$1 AND "type"=$2`,
      [fixture.sessionId, ROOT_TASK_HISTORY_SEARCH_FOOTPRINT_SNAPSHOT_EVENT_TYPE])).rows).toHaveLength(1)
  })

  it("rolls back authorization, snapshot event, outbox, and sequence together", async () => {
    const fixture = await createScenario(pool!, true); scenarios.push(fixture)
    const before = (await pool!.query<{ eventSequence: string }>(`SELECT "eventSequence"::text AS "eventSequence" FROM "agent_sessions" WHERE "id"=$1`, [fixture.sessionId])).rows[0]?.eventSequence
    const reader = createPgDirectRootTaskHistoryStore(pool!)
    const client = await pool!.connect()
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED")
      const request: DirectRootTaskHistoryLoadInput = { lease: fixture.lease, rootTaskId: fixture.rootTaskId,
        rootAttemptCount: 1, stepId: fixture.stepId, now: new Date(), crossSessionRootTaskHistoryEnabled: true }
      const result = await withRootTaskHistorySessionAuthorization(client, { scope: fixture.scope, lease: fixture.lease,
        rootTaskId: fixture.rootTaskId, rootAttemptCount: 1, stepId: fixture.stepId, environmentGateEnabled: true },
      async (transactionClient, authorization, historyReadAllowed) => {
        expect(historyReadAllowed).toBe(true)
        const steerEvidence = await readRootTaskHistorySteerEvidence(transactionClient, fixture.scope, {
          sessionId: fixture.sessionId, turnId: fixture.turnId, stepId: fixture.stepId,
          lease: { ownerId: fixture.lease.ownerId, leaseVersion: fixture.lease.leaseVersion, now: request.now },
        })
        const fence = await readRootTaskHistoryFence(transactionClient, request)
        if (!fence) throw new Error("Current objective fence was unavailable")
        return withRootTaskHistoryObjectiveSnapshot({ client: transactionClient, lease: fixture.lease,
          rootTaskId: fixture.rootTaskId, authorization, fence, acceptedInputRevision: 0n, steerEvidence,
          loadOutcomes: async historyClient => (await reader.loadWithClient!(historyClient as PoolClient, request))
            .filter(outcome => outcome.sourceSessionDiffers === true) })
      })
      expect(result.workResult?.reused).toBe(false)
      expect(result.workResult?.outcomes).toHaveLength(1)
      await client.query("ROLLBACK")
      expect(await snapshotEvent(pool!, fixture.sessionId)).toHaveLength(0)
      expect((await pool!.query(`SELECT 1 FROM "agent_events" WHERE "sessionId"=$1 AND "type"='agent.plan.root_task_history_session_authorization'`, [fixture.sessionId])).rows)
        .toHaveLength(0)
      expect((await pool!.query(`SELECT 1 FROM "agent_outbox" WHERE "aggregateId"=$1
        AND "payload"->>'type' IN ('agent.plan.root_task_history_session_authorization','agent.plan.root_task_history_memory_snapshot')`,
      [fixture.sessionId])).rows).toHaveLength(0)
      expect((await pool!.query<{ eventSequence: string }>(`SELECT "eventSequence"::text AS "eventSequence" FROM "agent_sessions" WHERE "id"=$1`, [fixture.sessionId])).rows[0]?.eventSequence)
        .toBe(before)
    } catch (error: unknown) {
      await client.query("ROLLBACK").catch(() => undefined)
      throw error
    } finally { client.release() }
  })

  it("rejects a malformed committed payload before the Turn reaches the provider", async () => {
    const fixture = await createScenario(pool!, true); scenarios.push(fixture)
    await buildContext(pool!, fixture, { sameSession: 0, crossSession: 0 })
    const event = (await snapshotEvent(pool!, fixture.sessionId))[0]!
    await pool!.query(`UPDATE "agent_events" SET "payload"=jsonb_set("payload",'{objectiveDigest}','"tampered"'::jsonb)
      WHERE "id"=$1 AND "sessionId"=$2`, [event.id, fixture.sessionId])
    const runtime = failingClosedEngine(pool!, fixture), result = await runtime.run()
    expect(result).toMatchObject({ status: "failed", errorCode: "persistence_conflict" })
    expect(runtime.stream).not.toHaveBeenCalled()
    expect(runtime.counts.crossSession).toBe(0)
  })

  it("rejects a retained snapshot bound to a foreign session, foreign owner, or root before provider invocation", async () => {
    for (const mutation of ["session", "root"] as const) {
      const fixture = await createScenario(pool!, true); scenarios.push(fixture)
      await buildContext(pool!, fixture, { sameSession: 0, crossSession: 0 })
      const event = (await snapshotEvent(pool!, fixture.sessionId))[0]!
      if (mutation === "session") {
        await pool!.query(`UPDATE "agent_events" SET "sessionId"=$1 WHERE "id"=$2`, [fixture.foreignSessionId, event.id])
      } else {
        await pool!.query(`UPDATE "agent_events" SET "taskId"=$1 WHERE "id"=$2`, [fixture.sourceRootTaskId, event.id])
      }
      const runtime = failingClosedEngine(pool!, fixture), result = await runtime.run()
      expect(result).toMatchObject({ status: "failed", errorCode: "persistence_conflict" })
      expect(runtime.stream).not.toHaveBeenCalled()
    }

    const fixture = await createScenario(pool!, true); scenarios.push(fixture)
    const foreignOwner = await createScenario(pool!, false); scenarios.push(foreignOwner)
    await buildContext(pool!, fixture, { sameSession: 0, crossSession: 0 })
    const event = (await snapshotEvent(pool!, fixture.sessionId))[0]!
    await pool!.query(`UPDATE "agent_events" SET "sessionId"=$1 WHERE "id"=$2`, [foreignOwner.sessionId, event.id])
    const runtime = failingClosedEngine(pool!, fixture), result = await runtime.run()
    expect(result).toMatchObject({ status: "failed", errorCode: "persistence_conflict" })
    expect(runtime.stream).not.toHaveBeenCalled()
  })

  it("rejects a mismatched outbox and a missing outbox on replay", async () => {
    const fixture = await createScenario(pool!, true); scenarios.push(fixture)
    await buildContext(pool!, fixture, { sameSession: 0, crossSession: 0 })
    const event = (await snapshotEvent(pool!, fixture.sessionId))[0]!
    const outboxId = `agent-outbox-${String(event.id)}`
    await pool!.query(`UPDATE "agent_outbox" SET "topic"='agent.invalid' WHERE "id"=$1`, [outboxId])
    const mismatched = failingClosedEngine(pool!, fixture), mismatchResult = await mismatched.run()
    expect(mismatchResult).toMatchObject({ status: "failed", errorCode: "persistence_conflict" })
    expect(mismatched.stream).not.toHaveBeenCalled()

    await pool!.query(`UPDATE "agent_outbox" SET "topic"='agent.events' WHERE "id"=$1`, [outboxId])
    await pool!.query(`DELETE FROM "agent_outbox" WHERE "id"=$1`, [outboxId])
    const missing = failingClosedEngine(pool!, fixture), missingResult = await missing.run()
    expect(missingResult).toMatchObject({ status: "failed", errorCode: "persistence_conflict" })
    expect(missing.stream).not.toHaveBeenCalled()
  })

  it("rejects an orphan dispatch before first write and relies on PostgreSQL uniqueness for duplicate idempotency keys", async () => {
    const fixture = await createScenario(pool!, true); scenarios.push(fixture)
    await buildContext(pool!, fixture, { sameSession: 0, crossSession: 0 })
    const event = (await snapshotEvent(pool!, fixture.sessionId))[0]!
    const eventId = String(event.id)
    await expect(pool!.query(`INSERT INTO "agent_events" ("id","sessionId","turnId","itemId","taskId","sequence","type","actor",
      "correlationId","causationId","idempotencyKey","payload")
      VALUES ($1,$2,$3,NULL,$4,$5,'agent.plan.root_task_history_memory_snapshot','orchestrator',$4,NULL,$6,$7::jsonb)`,
    [`${eventId}-duplicate`, fixture.sessionId, fixture.turnId, fixture.rootTaskId, Number(event.sequence) + 1,
      event.idempotencyKey, JSON.stringify(event.payload)])).rejects.toMatchObject({ code: "23505" })

    await pool!.query(`DELETE FROM "agent_events" WHERE "id"=$1 AND "sessionId"=$2`, [eventId, fixture.sessionId])
    const orphan = failingClosedEngine(pool!, fixture), orphanResult = await orphan.run()
    expect(orphanResult).toMatchObject({ status: "failed", errorCode: "persistence_conflict" })
    expect(orphan.stream).not.toHaveBeenCalled()
    expect(await snapshotEvent(pool!, fixture.sessionId)).toHaveLength(0)
    expect((await pool!.query(`SELECT 1 FROM "agent_outbox" WHERE "id"=$1`, [`agent-outbox-${eventId}`])).rows).toHaveLength(1)
  })

  it("denies stale Turn leases and stale Root ownership/status before provider invocation", async () => {
    const fixture = await createScenario(pool!, true); scenarios.push(fixture)
    await pool!.query(`UPDATE "agent_turns" SET "leaseVersion"=2 WHERE "id"=$1 AND "sessionId"=$2`, [fixture.turnId, fixture.sessionId])
    const staleLease = failingClosedEngine(pool!, fixture)
    await expect(staleLease.run()).rejects.toMatchObject({ code: "lease_lost" })
    expect(staleLease.stream).not.toHaveBeenCalled()

    await pool!.query(`UPDATE "agent_turns" SET "leaseVersion"=1 WHERE "id"=$1 AND "sessionId"=$2`, [fixture.turnId, fixture.sessionId])
    await pool!.query(`UPDATE "sub_agent_tasks" SET "leaseOwner"=$1 WHERE "id"=$2 AND "sessionId"=$3`,
      [`stale-${fixture.lease.ownerId}`, fixture.rootTaskId, fixture.sessionId])
    const staleRootOwner = failingClosedEngine(pool!, fixture)
    await expect(staleRootOwner.run()).rejects.toMatchObject({ code: "lease_lost" })
    expect(staleRootOwner.stream).not.toHaveBeenCalled()

    await pool!.query(`UPDATE "sub_agent_tasks" SET "leaseOwner"=$1,"status"='failed' WHERE "id"=$2 AND "sessionId"=$3`,
      [fixture.lease.ownerId, fixture.rootTaskId, fixture.sessionId])
    const staleRoot = failingClosedEngine(pool!, fixture)
    await expect(staleRoot.run()).rejects.toMatchObject({ code: "lease_lost" })
    expect(staleRoot.stream).not.toHaveBeenCalled()
  })

  describeWorkerRestart("objective snapshot real Worker process restart with fixture ModelAdapter", () => {
    it("emits bounded history diagnostics for an opt-in fixture-only Worker A context failure", async () => {
      const { fixture, turnId } = await createWorkerScenario(pool!); scenarios.push(fixture)
      let worker: WorkerFixtureProcess | undefined
      let queuePaused = false
      try {
        if (await turnQueue!.isPaused()) await turnQueue!.resume()
        worker = startFixtureWorker("worker-a-diagnostic", { turnId, forceContextFailureForDiagnostic: true })
        await waitForFixtureLine(worker, "FIXTURE_WORKER_READY_A")
        expect(await waitForFixtureLine(worker, "FIXTURE_MODEL_CONTEXT_A_INVALID"))
          .toBe("FIXTURE_MODEL_CONTEXT_A_INVALID fixture_forced")
        expect(await waitForFixtureLine(worker, "FIXTURE_MODEL_CONTEXT_A_PROJECTION_"))
          .toMatch(/^FIXTURE_MODEL_CONTEXT_A_PROJECTION_(VALID|INVALID)$/)
        const diagnostic = await waitForFixtureLine(worker, "FIXTURE_HISTORY_A ")
        const diagnosticFields = diagnostic.slice("FIXTURE_HISTORY_A ".length).split(" ")
        const values = Object.fromEntries(diagnosticFields.map(field => {
          const [key, value] = field.split("=")
          return [key, value]
        })) as Record<string, string>
        const allowedFields: Record<string, RegExp> = {
          snapshots: /^\d+$/, outcomes: /^\d+$/, sourceQueries: /^\d+$/,
          sample: /^after_context$/, consistency: /^read_committed$/, clock: /^postgres_sample$/,
          liveOwner: /^(present|ambiguous|missing|unknown)$/,
          authRows: /^(0|1|2\+)$/, authState: /^(identity_conflict|valid|invalid|multiple_identity|orphan_outbox|missing|unknown)$/,
          authPayload: /^(valid|invalid|multiple|orphan_outbox|missing|unknown)$/,
          consent: /^(enabled|disabled|unknown)$/, capturedGate: /^(enabled|disabled|unknown)$/,
          runtimeGate: /^(enabled|disabled|unknown)$/, observedReadGate: /^(enabled|disabled|unknown)$/,
          observedSteer: /^(no_accepted_steer|accepted_steer|unsafe|error|not_reached)$/,
          observedSteerRootRows: /^(0|1|2\+|unknown)$/,
          observedSteerStepRows: /^(0|1|2\+|unknown)$/,
          observedSteerInputRows: /^(0|1|2\+|over64|unknown)$/,
          observedSteerEventRows: /^(0|1|2\+|over64|unknown)$/,
          observedSteerReason: /^(not_reached|probe_inconclusive|no_accepted_steer|accepted_steer|unsafe_unclassified|root_fence|step_fence|probe_unclassified|input_overflow|input_scope|input_lifecycle|input_schema|input_duplicate_identity|event_overflow|input_event_count|event_scope|event_schema|event_duplicate_identity|event_input_binding|input_event_missing)$/,
          observedTurnOrigin: /^(present|missing|not_reached)$/,
          observedRootFence: /^(present|missing|error|not_reached)$/,
          observedFenceOrigin: /^(present|missing|not_available|error|not_reached)$/,
          observedObjective: /^(present|missing|not_available|error|not_reached)$/,
          observedStartWitness: /^(present|missing|ambiguous|not_available|error|not_reached)$/,
          observedIdentity: /^(eligible|ineligible|not_reached)$/,
          probe: /^(complete|incomplete|timeout_inconclusive)$/,
        }
        expect(diagnosticFields).toHaveLength(Object.keys(allowedFields).length)
        expect(new Set(diagnosticFields.map(field => field.split("=")[0])).size).toBe(diagnosticFields.length)
        expect(Object.keys(values).sort()).toEqual(Object.keys(allowedFields).sort())
        for (const [key, pattern] of Object.entries(allowedFields)) expect(values[key]).toMatch(pattern)
        await waitForTurnStatus(pool!, turnId, "failed")
        expect((await pool!.query(`SELECT 1 FROM "agent_events" WHERE "turnId"=$1 AND "type"='turn.failed'`, [turnId])).rows)
          .toHaveLength(1)
        expect(worker.output).not.toContain("FIXTURE_RESTART_BOUNDARY_READY")
        await stopFixtureWorker(worker)
        expect(worker.exitCode).toBe(0)
      } finally {
        if (worker) await forceWorkerExit(worker)
        if (!(await turnQueue!.isPaused())) { await turnQueue!.pause(); queuePaused = true }
        try { await removeFixtureTurnJobs(turnId) } finally {
          if (queuePaused || await turnQueue!.isPaused()) await turnQueue!.resume()
        }
      }
    }, 45_000)

    it("replays the committed source snapshot in Worker B without requerying or replacing it", async () => {
      await runObjectiveSnapshotWorkerRestart(pool!, false)
    }, 120_000)

    it("fails closed on a corrupted snapshot before Worker B enters the fixture model stream", async () => {
      await runObjectiveSnapshotWorkerRestart(pool!, true)
    }, 120_000)
  })

  describeWorkerRestart("certified owner memory across a Worker process restart", () => {
    it("automatically discovers a committed native v2 owner build intent", runOwnerBuildAutomaticDiscoveryWitness, 120_000)
    it("resumes one linked native v3 build and reuses certified history on an explicit Objective", runOwnerBuildRestartWitness, 150_000)
  })

  it("revalidates only an exact explicit Objective native anchor for v3", async () => {
    const fixture = await createScenario(pool!, false); scenarios.push(fixture)
    const intent = OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT
    const valid = { goal: OBJECTIVE, successCriteria: CRITERIA, intent }
    const nestedValid = { goal: OBJECTIVE, successCriteria: CRITERIA, input: { intent } }
    const invalid = [
      { ...valid, input: { intent } },
      { goal: OBJECTIVE, successCriteria: CRITERIA, input: { intent: { ...intent, version: 2 } } },
      { ...valid, input: { intent: { ...intent, version: 2 } } },
      { ...valid, input: [] },
      ...EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS.map(key => ({ ...valid, [key]: null })),
    ]
    const read = async (input: unknown) => {
      await pool!.query(`UPDATE "agent_turns" SET "executionMode"='canonical_task_graph',"input"=$2::jsonb
        WHERE "id"=$1 AND "sessionId"=$3 AND "userId"=$4`, [fixture.turnId, JSON.stringify(input), fixture.sessionId, fixture.userId])
      return buildWitnessTransaction(pool!, fixture.userId, async client => {
        const lock = await acquireRootTaskHistoryChronologyLock(client, fixture.userId)
        return !!await readRootTaskHistoryOwnerBuildStartAnchor(client, fixture.scope, {
          sessionId: fixture.sessionId, turnId: fixture.turnId, rootTaskId: fixture.rootTaskId,
          nativeStartEventId: `objective-snapshot-current-start-${fixture.turnId}`,
        }, lock, "explicit-objective-v3")
      })
    }
    expect(await read(valid)).toBe(true)
    expect(await read(nestedValid)).toBe(true)
    const nativeStartEventId = `objective-snapshot-current-start-${fixture.turnId}`
    const staged = await buildWitnessTransaction(pool!, fixture.userId, async client => {
      const lock = await acquireRootTaskHistoryChronologyLock(client, fixture.userId)
      const anchor = await readRootTaskHistoryOwnerBuildStartAnchor(client, fixture.scope, {
        sessionId: fixture.sessionId, turnId: fixture.turnId, rootTaskId: fixture.rootTaskId, nativeStartEventId,
      }, lock, "explicit-objective-v3")
      if (!anchor) return undefined
      return persistExplicitObjectiveRootTaskHistoryEligibleOwnerBuildIntent(client, fixture.scope, fixture.sessionId,
        { kind: "bootstrap", expectedConsentVersion: 1 }, anchor)
    })
    expect(staged?.status).toBe("exact")
    if (staged?.status !== "exact") throw new Error("nested_v3_persistence_not_exact")
    const persistedProof = await buildWitnessTransaction(pool!, fixture.userId, async client => {
      const observed = await readRootTaskHistoryEligibleOwnerBuildIntent(client, fixture.scope, staged.jobId)
      return observed.status === "exact" && observed.sessionId === fixture.sessionId
        && await verifyLockedRootTaskHistoryEligibleOwnerBuildIntent(client, fixture.scope, observed)
        && await authorizeRootTaskHistoryEligibleOwnerBuildPublication(client, fixture.scope, observed)
    })
    expect(persistedProof).toBe(true)
    for (const candidate of invalid) expect(await read(candidate)).toBe(false)
  }, 30_000)

  it("keeps a native Objective start moving while a real consent update waits on the advisory lock", async () => {
    const userIds: string[] = [], sessionIds: string[] = []
    const settingsApplication = "owner-build-settings-" + randomUUID()
    const nativeApplication = "owner-build-native-" + randomUUID()
    let web: Awaited<ReturnType<typeof createOwnerBuildWeb>> | undefined
    let settingsClient: { $disconnect(): Promise<void> } | undefined
    let nativePool: Pool | undefined
    let blocker: PoolClient | undefined
    let blockerReleased = false
    let settingsUpdate: Promise<{ kind: string; consent?: { enabled: boolean; version: number } }> | undefined
    let nativeStart: Promise<{ id: string }> | undefined
    const cleanupFailures: string[] = []
    const addUser = async () => {
      const id = "owner-build-race-user-" + randomUUID()
      userIds.push(id)
      await pool!.query('INSERT INTO "User" ("id","email","updatedAt") VALUES ($1,$2,CURRENT_TIMESTAMP)',
        [id, id + "@example.invalid"])
      return id
    }
    const addSession = async (userId: string) => {
      const id = "owner-build-race-session-" + randomUUID()
      sessionIds.push(id)
      await pool!.query('INSERT INTO "agent_sessions" ("id","userId","goal","status","source","eventSequence","updatedAt")'
        + ' VALUES ($1,$2,$3,\'running\',\'user\',0,CURRENT_TIMESTAMP)', [id, userId, OBJECTIVE])
      return id
    }
    const prepareStart = async (userId: string, sessionId: string) => {
      const anchor = await web!.start(userId, sessionId, OBJECTIVE)
      const dispatch = { sessionId, turnId: anchor.turnId, ownerId: "web:" + anchor.turnId }
      const lease = await claimTurnLease(pool!, dispatch)
      const { markTurnDispatchClaimed } = await import("../turns/turn-queue.js")
      await markTurnDispatchClaimed(pool!, dispatch)
      const root = await createPgRootTaskStore(nativePool!).ensure({ lease, goal: OBJECTIVE, now: new Date(),
        allowedActions: [], modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} })
      const owner = executionOwnerFence({ kind: "turn", lease, taskId: root.id })
      const eventId = `turn:${anchor.turnId}:event:turn-started`
      const event: TurnEngineEventInput = { owner, id: eventId, itemId: null, type: "turn.started",
        correlationId: anchor.turnId, causationId: null, idempotencyKey: eventId,
        payload: { goal: OBJECTIVE, taskId: root.id, rootTaskId: root.id } }
      return { anchor: { ...anchor, rootTaskId: root.id }, owner, event }
    }
    const countIntentOutbox = async (sessionId: string) => (await pool!.query<{ id: string }>(
      'SELECT intent."id" FROM "agent_outbox" AS intent JOIN "agent_sessions" AS session'
      + ' ON session."id"=intent."aggregateId" AND session."userId"=$1'
      + ' WHERE intent."aggregateId"=$2 AND intent."topic"=$3 ORDER BY intent."id"',
      [userIds[0], sessionId, ownerBuildTopic])).rows
    const readSettingsWaiter = async (blockerPid: number) => {
      const result = await pool!.query<{ pid: number }>(`SELECT waiter."pid"::int AS "pid" FROM pg_stat_activity AS waiter
        WHERE waiter."application_name"=$1 AND waiter."datname"=current_database()
          AND waiter."wait_event_type"='Lock' AND waiter."wait_event"='advisory'
          AND $2::int=ANY(pg_blocking_pids(waiter."pid")) AND waiter."query" LIKE '%pg_advisory_xact_lock%' LIMIT 2`,
      [settingsApplication, blockerPid])
      ownerBuildCheck(result.rows.length <= 1, "settings_waiter_ambiguous")
      return result.rows[0]?.pid
    }
    const waitForSettingsWaiter = async (blockerPid: number) => {
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline) {
        const waiterPid = await readSettingsWaiter(blockerPid)
        if (waiterPid !== undefined) return waiterPid
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      throw new OwnerBuildWitnessError("settings_update_not_blocked_by_consent_lock")
    }
    const waitForStartBeforeRelease = async (pending: Promise<{ id: string }>) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        return await Promise.race([
          pending.then(value => ({ kind: "done" as const, value }), error => ({ kind: "failed" as const, error })),
          new Promise<{ kind: "timeout" }>(resolve => { timer = setTimeout(() => resolve({ kind: "timeout" }), 10_000) }),
        ])
      } finally { if (timer !== undefined) clearTimeout(timer) }
    }
    try {
      web = await createOwnerBuildWeb(databaseUrl!)
      const userId = await addUser(), initialConsent = await web.enable(userId)
      const settingsModulePath = "@/lib/agent-task-history-memory-consent"
      const settingsModule = await import(settingsModulePath) as {
        setAgentTaskHistoryMemoryConsent(userId: string, input: { enabled: boolean; expectedVersion: number }, client: object):
          Promise<{ kind: string; consent?: { enabled: boolean; version: number } }>
      }
      const { PrismaClient } = createRequire(new URL("../../../../web/package.json", import.meta.url))("@prisma/client") as {
        PrismaClient: new (options: { datasourceUrl: string }) => { $disconnect(): Promise<void> }
      }
      const settingsUrl = new URL(databaseUrl!)
      settingsUrl.searchParams.set("application_name", settingsApplication)
      const settingsPrisma = new PrismaClient({ datasourceUrl: settingsUrl.toString() })
      settingsClient = settingsPrisma
      const setConsent = (enabled: boolean, expectedVersion: number) => settingsModule.setAgentTaskHistoryMemoryConsent(
        userId, { enabled, expectedVersion }, settingsPrisma)

      nativePool = new Pool({ connectionString: databaseUrl!, application_name: nativeApplication, max: 1 })
      const nativeStore = createPgTurnEngineStore(nativePool, undefined, { objectiveHistoryBuildIntent: true,
        terminalLocatorOptions: { persistTerminalLocator: true, maintainEligibleDirectory: true } })
      const historicalSessionId = await addSession(userId)
      const historical = await web.start(userId, historicalSessionId, OBJECTIVE)
      // The bootstrap intent scans this durable source; its candidate index does not exist until the build runs.
      const historicalSource = await commitOwnerBuildHistoricalRoot(pool!, historical)
      ownerBuildCheck(historicalSource.userId === userId && historicalSource.sessionId === historicalSessionId,
        "historical_root_source_scope_unproved")
      const sourceReadback = await pool!.query<{ rootTaskId: string; witnessId: string; xid8: string }>(
        'SELECT turn."rootTaskId", turn."terminalWitnessEventId" AS "witnessId",'
        + ' turn."terminalWitnessXid8"::text AS "xid8" FROM "agent_turns" AS turn'
        + ' JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId" AND root."sessionId"=turn."sessionId"'
        + ' AND root."turnId"=turn."id" AND root."rootTaskId"=root."id" AND root."parentTaskId" IS NULL'
        + ' WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND turn."status"=\'completed\''
        + ' AND root."status"=\'completed\' AND root."role"=\'orchestrator\'',
      [historicalSource.turnId, historicalSessionId, userId])
      ownerBuildCheck(sourceReadback.rows.length === 1
        && sourceReadback.rows[0]?.rootTaskId === historicalSource.rootTaskId
        && sourceReadback.rows[0]?.witnessId === historicalSource.witnessId
        && sourceReadback.rows[0]?.xid8 === historicalSource.xid8, "historical_root_source_unproved")
      const initialGeneration = await pool!.query<{ generation: string }>(
        'SELECT "generation"::text AS "generation" FROM "agent_root_history_eligible_source_generations"'
        + ' WHERE "userId"=$1 AND "semanticsVersion"=$2', [userId, ownerBuildSemantics])
      expect(initialGeneration.rows).toEqual([])
      const firstSessionId = await addSession(userId), first = await prepareStart(userId, firstSessionId)
      const nativePid = Number((await nativePool.query<{ pid: number }>("SELECT pg_backend_pid()::int AS pid")).rows[0]?.pid)
      ownerBuildCheck(Number.isInteger(nativePid) && nativePid > 0, "native_backend_pid_unconfirmed")

      blocker = await pool!.connect()
      await blocker.query("BEGIN")
      await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended('applymate:agent-task-history-memory:' || $1::text,0))",
        [userId])
      const blockerPid = Number((await blocker.query<{ pid: number }>("SELECT pg_backend_pid()::int AS pid")).rows[0]?.pid)
      const lockHeld = async () => (await blocker!.query<{ held: boolean }>(`SELECT EXISTS (
        SELECT 1 FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='advisory' AND granted) AS "held"`)).rows[0]?.held === true
      ownerBuildCheck(Number.isInteger(blockerPid) && blockerPid > 0 && await lockHeld(), "consent_blocker_lock_unproved")

      settingsUpdate = setConsent(false, initialConsent)
      void settingsUpdate.catch(() => undefined)
      const settingsPid = await waitForSettingsWaiter(blockerPid)
      ownerBuildCheck(settingsPid !== blockerPid && settingsPid !== nativePid, "settings_connection_not_independent")

      nativeStart = nativeStore.appendEvent(first.event)
      const raced = await waitForStartBeforeRelease(nativeStart)
      if (raced.kind === "timeout") throw new OwnerBuildWitnessError("native_start_waited_for_consent_lock")
      if (raced.kind === "failed") throw raced.error
      expect(raced.value.id).toBe(first.event.id)
      const nativePidAfter = Number((await nativePool.query<{ pid: number }>("SELECT pg_backend_pid()::int AS pid")).rows[0]?.pid)
      expect(nativePidAfter).toBe(nativePid)
      expect(new Set([blockerPid, settingsPid, nativePidAfter]).size).toBe(3)
      expect(await lockHeld()).toBe(true)
      expect(await readSettingsWaiter(blockerPid)).toBe(settingsPid)

      const firstStarts = await pool!.query<{ id: string }>(`SELECT "id" FROM "agent_events" WHERE "sessionId"=$1
        AND "turnId"=$2 AND "type"='turn.started' AND "idempotencyKey"=$3`,
      [first.anchor.sessionId, first.anchor.turnId, first.event.idempotencyKey])
      expect(firstStarts.rows).toEqual([{ id: first.event.id }])
      const firstWitness = await buildWitnessTransaction(nativePool, userId, client => readRootTaskHistoryChronologyWitness(client,
        { userId, sessionId: first.anchor.sessionId, turnId: first.anchor.turnId, rootTaskId: first.anchor.rootTaskId,
          boundary: "turn_start", boundaryEventId: first.event.id }))
      expect(firstWitness?.eventId).toBeTruthy()
      expect(await countIntentOutbox(firstSessionId)).toEqual([])

      await blocker.query("COMMIT")
      blockerReleased = true
      blocker.release()
      blocker = undefined
      const disabled = await settingsUpdate
      ownerBuildCheck(disabled.kind === "updated" && disabled.consent?.enabled === false
        && disabled.consent.version === initialConsent + 1, "blocked_settings_update_not_committed")
      const reenabled = await setConsent(true, disabled.consent.version)
      ownerBuildCheck(reenabled.kind === "updated" && reenabled.consent?.enabled === true
        && reenabled.consent.version === disabled.consent.version + 1, "settings_reenable_unconfirmed")

      const replay = await nativeStore.appendEvent(first.event)
      expect(replay.id).toBe(first.event.id)
      const replayedStarts = await pool!.query<{ id: string }>(`SELECT "id" FROM "agent_events" WHERE "sessionId"=$1
        AND "turnId"=$2 AND "type"='turn.started' AND "idempotencyKey"=$3`,
      [first.anchor.sessionId, first.anchor.turnId, first.event.idempotencyKey])
      expect(replayedStarts.rows).toEqual([{ id: first.event.id }])
      const replayWitness = await buildWitnessTransaction(nativePool, userId, client => readRootTaskHistoryChronologyWitness(client,
        { userId, sessionId: first.anchor.sessionId, turnId: first.anchor.turnId, rootTaskId: first.anchor.rootTaskId,
          boundary: "turn_start", boundaryEventId: first.event.id }))
      expect(replayWitness?.eventId).toBe(firstWitness?.eventId)
      expect(await countIntentOutbox(firstSessionId)).toEqual([])

      const laterSessionId = await addSession(userId), later = await prepareStart(userId, laterSessionId)
      const laterStart = await nativeStore.appendEvent(later.event)
      expect(laterStart.id).toBe(later.event.id)
      const intent = await ownerBuildIntent(pool!, later.anchor)
      expect(intent.publication).toBe("pending")
      expect(intent.binding.data).toMatchObject({ schemaVersion: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2,
        kind: "bootstrap", userId, expectedConsentVersion: reenabled.consent.version,
        sourceSessionId: laterSessionId, sourceTurnId: later.anchor.turnId, sourceRootTaskId: later.anchor.rootTaskId,
        nativeStartEventId: later.event.id, nativeStartEventIdempotencyKey: later.event.idempotencyKey })
      const laterReplay = await nativeStore.appendEvent(later.event)
      expect(laterReplay.id).toBe(later.event.id)
      expect(await countIntentOutbox(laterSessionId)).toEqual([expect.objectContaining({ id: `agent-outbox-${intent.binding.id}` })])
      const intentAfterReplay = await ownerBuildIntent(pool!, later.anchor)
      expect(sameV2OwnerBuildIntent(intentAfterReplay, intent)).toBe(true)
    } finally {
      if (blocker && !blockerReleased) {
        try {
          ownerBuildCheck((await blocker.query("ROLLBACK")).command === "ROLLBACK", "consent_blocker_rollback_unconfirmed")
          blockerReleased = true
        } catch {
          cleanupFailures.push("consent_blocker_release")
          blocker.release(true)
          blocker = undefined
        }
      }
      await Promise.allSettled([...(settingsUpdate ? [settingsUpdate] : []), ...(nativeStart ? [nativeStart] : [])])
      blocker?.release()
      try { await settingsClient?.$disconnect() } catch { cleanupFailures.push("settings_client_close") }
      try { await nativePool?.end() } catch { cleanupFailures.push("native_pool_close") }
      try { await web?.close() } catch { cleanupFailures.push("web_client_close") }
      if (userIds.length) {
        try { await pool!.query('DELETE FROM "agent_outbox" WHERE "aggregateId"=ANY($1::text[])', [sessionIds]) }
        catch { cleanupFailures.push("outbox_cleanup") }
        try { await pool!.query('DELETE FROM "User" WHERE "id"=ANY($1::text[])', [userIds]) }
        catch { cleanupFailures.push("user_cleanup") }
        try {
          const remaining = await pool!.query<{ present: boolean }>(
            'SELECT EXISTS (SELECT 1 FROM "agent_outbox" WHERE "aggregateId"=ANY($1::text[]))'
            + ' OR EXISTS (SELECT 1 FROM "User" WHERE "id"=ANY($2::text[])) AS "present"', [sessionIds, userIds])
          ownerBuildCheck(remaining.rows.length === 1 && remaining.rows[0]?.present === false, "synthetic_owner_cleanup_unconfirmed")
        } catch { cleanupFailures.push("cleanup_readback") }
      }
      if (cleanupFailures.length) throw new Error("owner_build_consent_race_cleanup " + cleanupFailures.join(","))
    }
  }, 60_000)
})

const ownerBuildFixturePath = fileURLToPath(new URL("./root-task-history-owner-build-process-restart.fixture.mjs", import.meta.url))
const ownerBuildTopic = ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_INTENT_TOPIC
const ownerBuildSemantics = OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION
const explicitBuildSemantics = EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
const bootstrapLinkTopic = "agent.root-task-history.owner-build.bootstrap-continuation.v1"
const ownerBuildMarkers = new Set([
  "OWNER_BUILD_READY", "OWNER_BUILD_PROBE_ARMED", "OWNER_BUILD_CAPTURED", "OWNER_BUILD_PLAN_ACCEPTED", "OWNER_BUILD_REPLAYED", "OWNER_BUILD_CLOSED",
  "OWNER_BUILD_NOMINATOR_ATTESTED", "OWNER_BUILD_NOMINATION_HELD", "OWNER_BUILD_COLD_ARMED", "OWNER_BUILD_COLD_HISTORY_UNAVAILABLE",
  "OWNER_BUILD_REPLAY_SOURCE_READ_ARMED", "OWNER_BUILD_REPLAY_SOURCE_READ_HELD", "OWNER_BUILD_REPLAY_SOURCE_READ_RELEASED",
  "OWNER_BUILD_LOCKED_REQUEST_NO_HISTORY",
  "OWNER_BUILD_PROBE_IDENTITY_BOUND",
  "OWNER_BUILD_PROBE_MODEL_SELECTED", "OWNER_BUILD_PROBE_MODEL_NOT_SELECTED", "OWNER_BUILD_CAPTURE_FAILED", "OWNER_BUILD_CHILD_RESULT_VERIFIED",
  "OWNER_BUILD_CHILD_WAIT_ISSUED", "OWNER_BUILD_CHILD_WAIT_REPLY_SEEN", "OWNER_BUILD_CHILD_WAIT_RESUMED_RESULT_SEEN",
  "OWNER_BUILD_CHILD_RESULT_PAGE_REQUESTED", "OWNER_BUILD_CHILD_RESULT_PAGE_VERIFIED",
])
type BuildWitnessWorker = { process: ChildProcess; markers: Set<string>; failed: boolean; joined: boolean }
type BuildWitnessQueue = Queue<RootTaskHistoryEligibleOwnerBuildJobData>
type BuildWitnessAnchor = { userId: string; sessionId: string; turnId: string; inputId: string }
type BuildWitnessStarted = BuildWitnessAnchor & { rootTaskId: string; startEventId: string }
type BuildWitnessTerminal = BuildWitnessAnchor & { rootTaskId: string; witnessId: string; xid8: string }
type BuildWitnessHistoryLocator = Pick<BuildWitnessTerminal, "sessionId" | "turnId" | "rootTaskId">
type BuildWitnessHistoryScope = { removed: BuildWitnessHistoryLocator; retained: BuildWitnessHistoryLocator }
type BuildWitnessResultCount = { nodeOrdinal: number; role: "scout" | "analyst"; count: number }
type BuildWitnessCountedSource = BuildWitnessTerminal & { counts: readonly BuildWitnessResultCount[] }
type BuildWitnessRead = Extract<Awaited<ReturnType<typeof readRootTaskHistoryEligibleOwnerBuildIntent>>, { status: "exact" }>
type BuildWitnessProbeMode = { probeSessionId: string; probeJobId: string; coldSessionId: string; historyScope: BuildWitnessHistoryScope }
type BuildWitnessProcessMode = "a" | "b" | "dispatch" | { mode: "native-v3-a"; historyJobId: string; retainedSessionId: string }
  | (BuildWitnessProbeMode & ({ mode: "native-v3-b" } | { mode: "native-v3-c"; probeTurnId: string; probeRootTaskId: string; probeTaskId: string; probeWaitId: string }))
type ExitFence = { status: string; source: string }
type ExitTx = {
  $queryRaw<T>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T>
  agentSession: { deleteMany(input: { where: Pick<BuildWitnessAnchor, "userId"> & { id: string; status: string; source: string } }): Promise<{ count: number }> }
}
type WitnessPrisma = {
  $disconnect(): Promise<void>
  $transaction<T>(work: (tx: ExitTx) => Promise<T>, options: { timeout: number }): Promise<T>
}

class OwnerBuildWitnessError extends Error {}

const OWNER_BUILD_DIAGNOSTIC_NAMES = new Set(["AbortError", "DatabaseError", "Error", "PostgresError", "RangeError", "TurnEngineError", "TypeError", "error"])
const OWNER_BUILD_DIAGNOSTIC_CODES = new Set([
  "08001", "08003", "08006", "22023", "23503", "23505", "25P02", "40001", "40P01", "42501", "42601", "42703", "42P01",
  "55P03", "57000", "57014", "57P01", "checkpoint_conflict", "invalid_output", "lease_conflict", "persistence_conflict",
])
const OWNER_BUILD_DIAGNOSTIC_SYSTEM_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE"])
const OWNER_BUILD_DIAGNOSTIC_FENCE_MESSAGES = new Set([
  "task_graph_scope_invalid", "task_graph_session_fenced", "task_graph_turn_fenced",
  "task_graph_parent_fenced", "task_graph_step_fenced", "root_task_history_current_root_fenced",
  "root_task_history_current_step_fenced", "root_task_history_current_turn_fenced",
])

function ownerBuildErrorDiagnostic(error: unknown): Readonly<{ errorName: string; errorCode: string }> {
  try {
    const row = error && typeof error === "object" ? error as { name?: unknown; code?: unknown; message?: unknown } : undefined
    const name = typeof row?.name === "string" && OWNER_BUILD_DIAGNOSTIC_NAMES.has(row.name) ? row.name : "other"
    const rawCode = row?.code
    const code = rawCode === undefined && typeof row?.message === "string" && OWNER_BUILD_DIAGNOSTIC_FENCE_MESSAGES.has(row.message)
      ? row.message
      : typeof rawCode === "string" && (OWNER_BUILD_DIAGNOSTIC_CODES.has(rawCode)
        || OWNER_BUILD_DIAGNOSTIC_SYSTEM_CODES.has(rawCode)) ? rawCode : "other"
    return { errorName: name, errorCode: code }
  } catch { return { errorName: "other", errorCode: "other" } }
}
function ownerBuildCheck(condition: unknown, predicate: string): asserts condition {
  if (!condition) throw new OwnerBuildWitnessError(predicate)
}

function sameV2OwnerBuildIntent(left: BuildWitnessRead, right: BuildWitnessRead): boolean {
  return left.sessionId === right.sessionId && left.binding.id === right.binding.id
    && left.binding.data.schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2
    && right.binding.data.schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2
    && canonicalJson(left.binding.data) === canonicalJson(right.binding.data)
}

function startOwnerBuildWitnessWorker(mode: BuildWitnessProcessMode, ownerId: string, sourceSessionId: string): BuildWitnessWorker {
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, CI: "true", NODE_ENV: "test",
    DATABASE_URL: databaseUrl!, AGENT_RUNTIME_PG_TEST_URL: databaseUrl!, AGENT_RUNTIME_PG_TEST_DISPOSABLE: "true",
    AGENT_RUNTIME_PG_TEST_REQUIRED: "true", RUN_AGENT_TURN_REDIS_INTEGRATION: "1",
    AGENT_TURN_REDIS_TEST_URL: redisUrl!, AGENT_TURN_REDIS_TEST_DISPOSABLE: "true", REDIS_URL: redisUrl!,
  }
  const input = JSON.stringify({ ...(typeof mode === "string" ? { mode } : mode), ownerId, sourceSessionId, probeGoal: OBJECTIVE })
  const child = spawn(process.execPath, ["--import", "tsx", ownerBuildFixturePath, input], {
    cwd: workerCwd, env, stdio: ["pipe", "pipe", "pipe"],
  })
  const worker: BuildWitnessWorker = { process: child, markers: new Set(), failed: false, joined: false }
  child.once("close", () => { worker.joined = true })
  let pending = ""
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (pending + chunk).split("\n")
    pending = (lines.pop() ?? "").slice(-96)
    for (const line of lines) {
      if (ownerBuildMarkers.has(line)) worker.markers.add(line)
      if (line === "OWNER_BUILD_CAPTURE_FAILED" || line === "OWNER_BUILD_REPLAY_FAILED" || line === "OWNER_BUILD_SOURCE_FAILED"
        || line === "OWNER_BUILD_COLD_HISTORY_PRESENT") worker.failed = true
    }
  })
  // Keep subprocess output out of failures. Only the closed markers above travel to assertions.
  child.stderr?.resume()
  child.on("error", () => { worker.failed = true })
  child.stdin?.on("error", () => { worker.failed = true })
  return worker
}

function buildWitnessExited({ process }: BuildWitnessWorker): boolean {
  return process.exitCode !== null || process.signalCode !== null
}
function buildWitnessCommand(worker: BuildWitnessWorker,
  command: "arm-probe" | "resume-probe" | "resume-plan-replay" | "arm-cold" | "hold-replay-source-read"
    | "release-replay-source-read" | "release-nomination" | "shutdown"): void {
  ownerBuildCheck(worker.process.stdin?.writable && !buildWitnessExited(worker), "worker_command_channel")
  worker.process.stdin!.write(command + "\n")
}
function bindBuildWitnessProbeIdentity(worker: BuildWitnessWorker, identity: { turnId: string; rootTaskId: string }): void {
  ownerBuildCheck(worker.process.stdin?.writable && !buildWitnessExited(worker)
    && identity.turnId.length > 0 && identity.rootTaskId.length > 0, "worker_probe_identity_channel")
  worker.process.stdin!.write("bind-probe-identity " + JSON.stringify(identity) + "\n")
}

async function waitForOwnerBuild<T>(predicate: string, read: () => Promise<T | undefined>,
  worker?: BuildWitnessWorker, durationMs = 20_000): Promise<T> {
  const until = Date.now() + durationMs
  while (Date.now() < until) {
    ownerBuildCheck(!worker || (!worker.failed && !buildWitnessExited(worker)), predicate + "_worker_exited")
    const observed = await read()
    if (observed !== undefined) return observed
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new OwnerBuildWitnessError(predicate + "_timeout")
}

async function ownerBuildMarker(worker: BuildWitnessWorker, marker: string, durationMs = 20_000): Promise<void> {
  await waitForOwnerBuild(marker, async () => worker.markers.has(marker) ? true : undefined, worker, durationMs)
}

const probeTurnStatuses = new Set(["queued", "in_progress", "waiting_for_dependency", "waiting_for_user", "waiting_for_approval",
  "completed", "failed", "interrupted", "cancelled"])
const probeRootStatuses = new Set(["queued", "running", "retrying", "waiting", "waiting_for_user", "completed",
  "failed", "interrupted", "cancelled", "closed"])
const probeStepStatuses = new Set(["streaming", "waiting_for_tool", "waiting_for_approval", "waiting_for_user",
  "completed", "failed", "interrupted", "cancelled"])
// The Step store can persist an arbitrary error.code. Keep only the known pre-model failure codes.
const probeStepErrorCodes = new Set([
  "turn_execution_failed", "persistence_conflict", "invalid_output", "budget_exhausted",
  "lease_lost", "lease_not_available", "checkpoint_conflict", "owner_conflict", "store_conflict",
  "reference_owner_mismatch", "reference_owner_unknown", "attachment_owner_unknown",
  "context_estimate_exceeded", "invalid_request",
  // PostgreSQL invalid data, constraints, transaction, permissions, schema and cancellation.
  "22023", "22P02", "23503", "23505", "23514", "25P02", "40001", "40P01",
  "42501", "42703", "42883", "42P01", "55P03", "57014",
])

function probeStatus(value: unknown, statuses: ReadonlySet<string>) {
  if (value === null || value === undefined) return "absent"
  return typeof value === "string" && statuses.has(value) ? value : "other"
}

async function nativeProbeCaptureCheckpoint(observer: Pick<Pool, "query">, anchor: BuildWitnessAnchor, worker: BuildWitnessWorker) {
  const process = {
    exited: buildWitnessExited(worker),
    watcherFailed: worker.failed,
    selected: worker.markers.has("OWNER_BUILD_PROBE_MODEL_SELECTED"),
    notSelected: worker.markers.has("OWNER_BUILD_PROBE_MODEL_NOT_SELECTED"),
    captureFailed: worker.markers.has("OWNER_BUILD_CAPTURE_FAILED"),
  }
  try {
    const query = {
      text: `SELECT turn."status" AS "turnStatus",
        COALESCE(turn."leaseOwnerId" IS NOT NULL AND turn."leaseExpiresAt" > CURRENT_TIMESTAMP, false) AS "turnLease",
        turn."error" IS NOT NULL AS "turnError",
        root."status" AS "rootStatus",
        COALESCE(root."leaseOwner" IS NOT NULL AND root."leaseExpiresAt" > CURRENT_TIMESTAMP, false) AS "rootLease",
        step."status" AS "stepStatus", step."errorCode" IS NOT NULL AS "stepError",
        CASE WHEN step."errorCode" = ANY($7::text[]) THEN step."errorCode" END AS "knownStepErrorCode",
        COALESCE(step."ordinal" = 0, false) AS "firstStep",
        EXISTS (SELECT 1 FROM "agent_events" AS event WHERE event."sessionId" = turn."sessionId"
          AND event."turnId" = turn."id" AND event."taskId" = root."id" AND event."type" = 'step.started'
          AND event."correlationId" = step."id") AS "stepStarted",
        COALESCE(accepted."status" = 'consumed' AND accepted."consumedByStepId" = step."id"
          AND accepted."consumedAt" IS NOT NULL AND step."inputThroughSequence" >= accepted."acceptedSequence"
          AND step."consumedInputIds" @> jsonb_build_array(accepted."id"), false) AS "inputCheckpoint",
        EXISTS (SELECT 1 FROM "agent_events" AS event WHERE event."sessionId" = turn."sessionId"
          AND event."turnId" = turn."id" AND event."taskId" = root."id" AND event."type" = $6
          AND event."correlationId" = step."id") AS "agendaPersisted",
        EXISTS (SELECT 1 FROM "agent_events" AS event WHERE event."sessionId" = turn."sessionId"
          AND event."turnId" = turn."id" AND event."taskId" = root."id" AND event."type" = 'model.started'
          AND event."correlationId" = step."id") AS "modelStarted",
        EXISTS (SELECT 1 FROM "agent_events" AS event WHERE event."sessionId" = turn."sessionId"
          AND event."turnId" = turn."id" AND event."taskId" = root."id" AND event."type" = $5) AS "snapshotPresent"
        FROM "agent_turns" AS turn
        JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = $3
        JOIN "agent_inputs" AS accepted ON accepted."id" = $4 AND accepted."targetTurnId" = turn."id"
          AND accepted."sessionId" = turn."sessionId" AND accepted."userId" = $3
        LEFT JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."sessionId" = turn."sessionId"
          AND root."turnId" = turn."id" AND root."rootTaskId" = root."id" AND root."parentTaskId" IS NULL
          AND root."role" = 'orchestrator'
        LEFT JOIN LATERAL (
          SELECT "id", "status", "errorCode", "ordinal", "inputThroughSequence", "consumedInputIds"
            FROM "agent_steps" WHERE "sessionId" = turn."sessionId"
            AND "turnId" = turn."id" AND "taskId" = root."id"
          ORDER BY "ordinal" DESC, "attempt" DESC, "id" DESC LIMIT 1
        ) AS step ON true
        WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3`,
      values: [anchor.turnId, anchor.sessionId, anchor.userId, anchor.inputId, ROOT_TASK_HISTORY_OBJECTIVE_SNAPSHOT_EVENT_TYPE,
        COGNITIVE_AGENDA_EVENT_TYPE, [...probeStepErrorCodes]],
      query_timeout: 1_000,
    }
    const result = await observer.query<Record<string, unknown>>(query)
    if (result.rows.length !== 1) return { process, durable: { available: false } }
    const row = result.rows[0]!
    return { process, durable: {
      available: true, turn: probeStatus(row.turnStatus, probeTurnStatuses),
      turnLease: row.turnLease === true, turnError: row.turnError === true,
      root: probeStatus(row.rootStatus, probeRootStatuses), rootLease: row.rootLease === true,
      step: probeStatus(row.stepStatus, probeStepStatuses), stepError: row.stepError === true,
      stepErrorCode: row.stepError === true ? probeStatus(row.knownStepErrorCode ?? "other", probeStepErrorCodes) : "absent",
      firstStep: row.firstStep === true, stepStarted: row.stepStarted === true,
      inputCheckpoint: row.inputCheckpoint === true, agendaPersisted: row.agendaPersisted === true,
      modelStarted: row.modelStarted === true, snapshotPresent: row.snapshotPresent === true,
    } }
  } catch {
    return { process, durable: { available: false } }
  }
}

async function waitForNativeProbeCapture(observer: Pool, anchor: BuildWitnessAnchor, worker: BuildWitnessWorker): Promise<void> {
  try {
    await ownerBuildMarker(worker, "OWNER_BUILD_CAPTURED")
  } catch (error: unknown) {
    const failure = error instanceof OwnerBuildWitnessError ? error.message : null
    const reason = failure === "OWNER_BUILD_CAPTURED_timeout" || failure === "OWNER_BUILD_CAPTURED_worker_exited"
      ? failure : "capture_marker_wait_failed"
    const checkpoint = await nativeProbeCaptureCheckpoint(observer, anchor, worker)
    throw new OwnerBuildWitnessError(reason + " checkpoint=" + JSON.stringify(checkpoint))
  }
}

describe("native v3 probe failure checkpoint", () => {
  const anchor = { userId: "probe-owner", sessionId: "probe-session", turnId: "probe-turn", inputId: "probe-input" }
  const worker = (markers: string[] = [], failed = false): BuildWitnessWorker => ({
    process: { exitCode: null, signalCode: null } as ChildProcess, markers: new Set(markers), failed, joined: false,
  })

  it("exposes only explicitly allowlisted error names, codes, and exact fence messages", () => {
    expect(ownerBuildErrorDiagnostic({ name: "DatabaseError", code: "55P03" }))
      .toEqual({ errorName: "DatabaseError", errorCode: "55P03" })
    expect(ownerBuildErrorDiagnostic({ name: "Error", code: "persistence_conflict" }))
      .toEqual({ errorName: "Error", errorCode: "persistence_conflict" })
    expect(ownerBuildErrorDiagnostic({ name: "Error", code: "ECONNRESET" }))
      .toEqual({ errorName: "Error", errorCode: "ECONNRESET" })
    expect(ownerBuildErrorDiagnostic({ name: "Error", code: "22001" }))
      .toEqual({ errorName: "Error", errorCode: "other" })
    expect(ownerBuildErrorDiagnostic({ name: "PrivateErrorName", code: "ZZ999" }))
      .toEqual({ errorName: "other", errorCode: "other" })

    for (const message of OWNER_BUILD_DIAGNOSTIC_FENCE_MESSAGES) {
      expect(ownerBuildErrorDiagnostic(new Error(message))).toEqual({ errorName: "Error", errorCode: message })
    }
    expect(ownerBuildErrorDiagnostic(new Error("task_graph_step_fenced:private-root-id")))
      .toEqual({ errorName: "Error", errorCode: "other" })
    expect(ownerBuildErrorDiagnostic({ name: "Error", code: "ZZ999", message: "task_graph_step_fenced" }))
      .toEqual({ errorName: "Error", errorCode: "other" })
    expect(ownerBuildErrorDiagnostic(new Error("private-root-id")))
      .toEqual({ errorName: "Error", errorCode: "other" })
  })

  it("reports the exact accepted-input scope and distinguishes model selection from a failed watcher", async () => {
    const query = vi.fn(async () => ({ rows: [{
      turnStatus: "in_progress", turnLease: true, turnError: false, rootStatus: "running",
      rootLease: true, stepStatus: "streaming", stepError: false, modelStarted: true, snapshotPresent: false,
      firstStep: true, stepStarted: true, inputCheckpoint: true, agendaPersisted: true,
    }] }))
    const observed = await nativeProbeCaptureCheckpoint({ query } as unknown as Pick<Pool, "query">, anchor,
      worker(["OWNER_BUILD_PROBE_MODEL_NOT_SELECTED"], false))
    expect(query).toHaveBeenCalledOnce()
    expect(query).toHaveBeenCalledWith(expect.objectContaining({
      values: [anchor.turnId, anchor.sessionId, anchor.userId, anchor.inputId, ROOT_TASK_HISTORY_OBJECTIVE_SNAPSHOT_EVENT_TYPE,
        COGNITIVE_AGENDA_EVENT_TYPE, [...probeStepErrorCodes]],
      query_timeout: 1_000,
    }))
    expect(observed).toEqual({
      process: { exited: false, watcherFailed: false, selected: false, notSelected: true, captureFailed: false },
      durable: { available: true, turn: "in_progress", turnLease: true, turnError: false, root: "running",
        rootLease: true, step: "streaming", stepError: false, stepErrorCode: "absent", firstStep: true, stepStarted: true,
        inputCheckpoint: true, agendaPersisted: true, modelStarted: true, snapshotPresent: false },
    })
  })

  it.each(["checkpoint_conflict", "persistence_conflict", "42501", "turn_execution_failed"])(
    "reports known Step code %s with only the committed pre-model phases",
    async knownStepErrorCode => {
      const query = vi.fn(async () => ({ rows: [{
        turnStatus: "failed", rootStatus: "failed", stepStatus: "failed", stepError: true, knownStepErrorCode,
        firstStep: true, stepStarted: true, inputCheckpoint: false, agendaPersisted: false, modelStarted: false,
      }] }))
      const observed = await nativeProbeCaptureCheckpoint({ query } as unknown as Pick<Pool, "query">, anchor, worker())
      expect(observed.durable).toMatchObject({
        available: true, turn: "failed", root: "failed", step: "failed", stepError: true, stepErrorCode: knownStepErrorCode,
        firstStep: true, stepStarted: true, inputCheckpoint: false, agendaPersisted: false, modelStarted: false,
      })
    },
  )

  it("withholds unbound durable rows and excludes raw process, error and status text", async () => {
    const rows = vi.fn(async () => ({ rows: [] }))
    const missing = await nativeProbeCaptureCheckpoint({ query: rows } as unknown as Pick<Pool, "query">, anchor,
      worker(["OWNER_BUILD_CAPTURE_FAILED", "private-stdout"], true))
    expect(missing).toEqual({
      process: { exited: false, watcherFailed: true, selected: false, notSelected: false, captureFailed: true },
      durable: { available: false },
    })
    const probe = { query: vi.fn(async () => ({ rows: [{
      turnStatus: "private-status", rootStatus: null, stepStatus: "failed", turnLease: "private-lease", turnError: true,
      stepError: true, knownStepErrorCode: "private-error", stepStarted: "private-step", inputCheckpoint: "private-input",
      agendaPersisted: "private-agenda",
    }] })) } as unknown as Pick<Pool, "query">
    const closed = await nativeProbeCaptureCheckpoint(probe, anchor, worker())
    expect(closed.durable).toMatchObject({ available: true, turn: "other", turnLease: false, turnError: true, root: "absent",
      step: "failed", stepError: true, stepErrorCode: "other", stepStarted: false, inputCheckpoint: false, agendaPersisted: false })
    expect(JSON.stringify(closed)).not.toContain("private")
  })
})

describe("owner build replay source-read proof", () => {
  const expected = {
    ownerId: "probe-owner", probeSessionId: "probe-session",
    historyScope: {
      removed: { sessionId: "removed-session", turnId: "removed-turn", rootTaskId: "removed-root" },
      retained: { sessionId: "retained-session", turnId: "retained-turn", rootTaskId: "retained-root" },
    },
  } as const
  const probe = { turnId: "probe-turn", rootTaskId: "probe-root" }
  const request = { userId: expected.ownerId, sessionId: expected.probeSessionId, ...probe, taskId: probe.rootTaskId }
  type ReplayLocator = { sessionId: string; turnId: string; rootTaskId: string }

  function fixture() {
    const markers: string[] = []
    const barrier = replaySourceBarrierFixture.createOwnerBuildReplaySourceReadBarrier(value => markers.push(value), expected)
    const control = { waitAtReplaySourceRead: barrier.waitAtReplaySourceRead,
      recordReplaySourceRead: barrier.record }
    return { barrier, control, markers }
  }

  function lockedRead(barrier: ReplaySourceBarrier, control: ReplaySourceReadControl,
    source: ReplayLocator, code: string = "55P03", reads: { replay: boolean } = { replay: false }, queryOwner: string = expected.ownerId) {
    const error = Object.assign(new Error("synthetic database lock outcome"), { code })
    const query = vi.fn(async () => { throw error })
    const values = [source.sessionId, queryOwner, source.turnId, source.rootTaskId]
    const pending = replaySourceBarrierFixture.awaitOwnerBuildSourceRead(query, "SELECT", [values], reads, control)
    return { pending, query, reads }
  }

  it("requires one positive release and both exact source 55P03 outcomes for the bound request", async () => {
    const { barrier, control, markers } = fixture()
    expect(barrier.arm(probe)).toBe(true)
    const reads = { replay: false }
    const removed = lockedRead(barrier, control, expected.historyScope.removed, "55P03", reads)
    expect(markers).toContain("OWNER_BUILD_REPLAY_SOURCE_READ_HELD")
    expect(barrier.release()).toBe(true)
    await expect(removed.pending).rejects.toMatchObject({ code: "55P03" })
    const retained = lockedRead(barrier, control, expected.historyScope.retained, "55P03", reads)
    await expect(retained.pending).rejects.toMatchObject({ code: "55P03" })
    expect(reads.replay).toBe(false)
    expect(barrier.consume(request)).toBe(true)
    expect(barrier.consume(request)).toBe(false)
    expect(markers).toEqual([
      "OWNER_BUILD_REPLAY_SOURCE_READ_ARMED", "OWNER_BUILD_REPLAY_SOURCE_READ_HELD", "OWNER_BUILD_REPLAY_SOURCE_READ_RELEASED",
    ])
  })

  it("rejects one source, wrong owner, wrong source identity, and a mismatched model request", async () => {
    const one = fixture()
    expect(one.barrier.arm(probe)).toBe(true)
    const onlySource = lockedRead(one.barrier, one.control, expected.historyScope.removed)
    expect(one.barrier.release()).toBe(true)
    await expect(onlySource.pending).rejects.toMatchObject({ code: "55P03" })
    expect(one.barrier.consume(request)).toBe(false)

    const wrongOwner = fixture()
    expect(wrongOwner.barrier.arm(probe)).toBe(true)
    const ownerReads = { replay: false }
    const ownerRead = lockedRead(wrongOwner.barrier, wrongOwner.control, expected.historyScope.removed,
      "55P03", ownerReads, "foreign-owner")
    expect(wrongOwner.barrier.release()).toBe(true)
    await expect(ownerRead.pending).rejects.toMatchObject({ code: "55P03" })
    expect(ownerReads.replay).toBe(true)
    expect(wrongOwner.barrier.consume({ ...request, userId: "foreign-owner" })).toBe(false)

    const wrongSource = fixture()
    expect(wrongSource.barrier.arm(probe)).toBe(true)
    const mismatchedLocator = { ...expected.historyScope.removed, turnId: "foreign-turn" }
    const sourceRead = lockedRead(wrongSource.barrier, wrongSource.control, mismatchedLocator)
    expect(wrongSource.barrier.release()).toBe(true)
    await expect(sourceRead.pending).rejects.toMatchObject({ code: "55P03" })
    expect(sourceRead.reads.replay).toBe(true)
    expect(wrongSource.barrier.consume(request)).toBe(false)

    const mismatch = fixture()
    expect(mismatch.barrier.arm(probe)).toBe(true)
    const first = lockedRead(mismatch.barrier, mismatch.control, expected.historyScope.removed)
    expect(mismatch.barrier.release()).toBe(true)
    await expect(first.pending).rejects.toMatchObject({ code: "55P03" })
    const second = lockedRead(mismatch.barrier, mismatch.control, expected.historyScope.retained)
    await expect(second.pending).rejects.toMatchObject({ code: "55P03" })
    expect(mismatch.barrier.consume({ ...request, turnId: "foreign-turn" })).toBe(false)
  })

  it("does not carry prior source outcomes across a new armed window", async () => {
    const { barrier } = fixture()
    expect(barrier.arm(probe)).toBe(true)
    const waiting = barrier.waitAtReplaySourceRead()
    expect(barrier.release()).toBe(true)
    const priorToken = await waiting
    const identity = (source: ReplayLocator) => ({ ownerId: expected.ownerId, ...source })
    expect(barrier.record(priorToken, identity(expected.historyScope.removed), "55P03")).toBe(true)
    expect(barrier.record(priorToken, identity(expected.historyScope.retained), "55P03")).toBe(true)
    expect(barrier.consume(request)).toBe(true)

    expect(barrier.arm(probe)).toBe(true)
    const nextWaiting = barrier.waitAtReplaySourceRead()
    expect(barrier.release()).toBe(true)
    const currentToken = await nextWaiting
    expect(barrier.record(priorToken, identity(expected.historyScope.removed), "55P03")).toBe(false)
    expect(barrier.record(currentToken, identity(expected.historyScope.removed), "55P03")).toBe(false)
    expect(barrier.consume(request)).toBe(false)
  })

  it("rejects duplicate outcomes and SQLSTATE 57014", async () => {
    const duplicate = fixture()
    expect(duplicate.barrier.arm(probe)).toBe(true)
    const reads = { replay: false }
    const first = lockedRead(duplicate.barrier, duplicate.control, expected.historyScope.removed, "55P03", reads)
    expect(duplicate.barrier.release()).toBe(true)
    await expect(first.pending).rejects.toMatchObject({ code: "55P03" })
    const repeated = lockedRead(duplicate.barrier, duplicate.control, expected.historyScope.removed, "55P03", reads)
    await expect(repeated.pending).rejects.toMatchObject({ code: "55P03" })
    expect(duplicate.barrier.consume(request)).toBe(false)

    const duplicateRelease = fixture()
    expect(duplicateRelease.barrier.arm(probe)).toBe(true)
    const held = duplicateRelease.barrier.waitAtReplaySourceRead()
    expect(duplicateRelease.barrier.release()).toBe(true)
    expect(duplicateRelease.barrier.release()).toBe(false)
    const invalidatedToken = await held
    expect(duplicateRelease.barrier.record(invalidatedToken, {
      ownerId: expected.ownerId, ...expected.historyScope.removed,
    }, "55P03")).toBe(false)
    expect(duplicateRelease.barrier.consume(request)).toBe(false)

    const cancelled = fixture()
    expect(cancelled.barrier.arm(probe)).toBe(true)
    const timeout = lockedRead(cancelled.barrier, cancelled.control, expected.historyScope.removed, "57014")
    expect(cancelled.barrier.release()).toBe(true)
    await expect(timeout.pending).rejects.toMatchObject({ code: "57014" })
    expect(timeout.query).toHaveBeenCalledOnce()
    expect(timeout.reads.replay).toBe(true)
    expect(cancelled.barrier.consume(request)).toBe(false)
  })

  it("does not query or accept evidence when the barrier is unarmed or cancelled", async () => {
    const unarmed = fixture()
    const beforeArm = lockedRead(unarmed.barrier, unarmed.control, expected.historyScope.removed)
    await expect(beforeArm.pending).rejects.toThrow("owner_build_replay_source_read_not_released")
    expect(beforeArm.query).not.toHaveBeenCalled()
    expect(unarmed.barrier.consume(request)).toBe(false)

    const cancelled = fixture()
    expect(cancelled.barrier.arm(probe)).toBe(true)
    const pending = lockedRead(cancelled.barrier, cancelled.control, expected.historyScope.removed)
    cancelled.barrier.close()
    await expect(pending.pending).rejects.toThrow("owner_build_replay_source_read_not_released")
    expect(pending.query).not.toHaveBeenCalled()
    expect(cancelled.barrier.release()).toBe(false)
    expect(cancelled.barrier.consume(request)).toBe(false)
  })

  it("binds the probe identity once and only during capture", () => {
    const markers: string[] = []
    const binding = replaySourceBarrierFixture.createOwnerBuildProbeIdentityBinding(value => markers.push(value))
    const line = "bind-probe-identity " + JSON.stringify(probe)
    expect(binding.bind(line, "replay")).toBe(false)
    expect(binding.bind(line, "capture")).toBe(true)
    expect(binding.read()).toEqual(probe)
    expect(binding.bind(line, "capture")).toBe(false)
    expect(markers).toEqual(["OWNER_BUILD_PROBE_IDENTITY_BOUND"])
  })
})

async function joinOwnerBuildWorker(worker: BuildWitnessWorker, requireGraceful = false): Promise<void> {
  if (!worker.joined) {
    if (!buildWitnessExited(worker) && worker.process.stdin?.writable && worker.process.pid !== undefined) {
      buildWitnessCommand(worker, "shutdown")
    }
    const joined = async () => worker.joined ? true : undefined
    try { await waitForOwnerBuild("worker_graceful_join", joined, undefined, 7_000) }
    catch {
      if (!buildWitnessExited(worker) && worker.process.pid !== undefined) worker.process.kill("SIGKILL")
      await waitForOwnerBuild("worker_forced_join", joined, undefined, 5_000)
    }
  }
  if (requireGraceful) ownerBuildCheck(worker.process.exitCode === 0 && worker.markers.has("OWNER_BUILD_CLOSED"), "worker_graceful_close_unproved")
}

async function waitForBuildLock(observer: Pool, worker: BuildWitnessWorker, blockerPid: number, queue: BuildWitnessQueue,
  jobId: string, predicate: string) {
  return waitForOwnerBuild(predicate, async () => {
    const job = await queue.getJob(jobId)
    if (!job || await job.getState() !== "active") return undefined
    const blocked = await observer.query<{ blocked: boolean }>(
      'SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type=$2 AND wait_event=$3'
      + ' AND query LIKE $4 AND $5::int=ANY(pg_blocking_pids(pid))) AS blocked',
      ["owner-build-witness-" + worker.process.pid, "Lock", "advisory", "SELECT pg_advisory_xact_lock(%", blockerPid],
    )
    return blocked.rows[0]?.blocked ? job : undefined
  }, worker, 10_000)
}

async function buildWitnessTransaction<T>(observer: Pool, userId: string, work: (client: PoolClient) => Promise<T>,
  phase?: (name: string) => void): Promise<T> {
  phase?.("transaction_connect")
  const client = await observer.connect()
  let committed = false
  try {
    phase?.("transaction_begin")
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED")
    phase?.("transaction_statement_timeout")
    await client.query("SET LOCAL statement_timeout = '15s'")
    phase?.("transaction_owner_scope")
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", userId])
    phase?.("transaction_work")
    const result = await work(client)
    phase?.("transaction_commit")
    ownerBuildCheck((await client.query("COMMIT")).command === "COMMIT", "observer_commit_unconfirmed")
    committed = true
    return result
  } finally {
    if (!committed) await client.query("ROLLBACK").catch(() => undefined)
    client.release(!committed)
  }
}

async function ownerBuildCheckpoint(observer: PoolClient | Pool, userId: string, semantics: RootTaskHistoryCoverageSemanticsVersion = ownerBuildSemantics) {
  const result = await observer.query<{
    generation: string | null; consentVersion: number | null; producerRevision: string | null; verifierRevision: string | null
    producerPhase: string | null; verifierPhase: string | null; issued: boolean
  }>('SELECT '
    + '(SELECT "generation"::text FROM "agent_root_history_eligible_source_generations" WHERE "userId"=$1 AND "semanticsVersion"=$2) AS generation, '
    + '(SELECT "consentVersion" FROM "agent_root_history_eligible_source_generations" WHERE "userId"=$1 AND "semanticsVersion"=$2) AS "consentVersion", '
    + '(SELECT "revision"::text FROM "agent_root_history_eligible_coverage_checkpoints" WHERE "userId"=$1 AND "semanticsVersion"=$2) AS "producerRevision", '
    + '(SELECT "phase" FROM "agent_root_history_eligible_coverage_checkpoints" WHERE "userId"=$1 AND "semanticsVersion"=$2) AS "producerPhase", '
    + '(SELECT "revision"::text FROM "agent_root_history_eligible_verifier_checkpoints" WHERE "userId"=$1 AND "semanticsVersion"=$2) AS "verifierRevision", '
    + '(SELECT "phase" FROM "agent_root_history_eligible_verifier_checkpoints" WHERE "userId"=$1 AND "semanticsVersion"=$2) AS "verifierPhase", '
    + 'EXISTS (SELECT 1 FROM "agent_root_history_eligible_coverage_certificates" WHERE "userId"=$1 AND "semanticsVersion"=$2) AS issued',
  [userId, semantics])
  ownerBuildCheck(result.rows.length === 1 && result.rows[0], "checkpoint_read_unconfirmed")
  return result.rows[0]
}

async function waitBuildTurnParked(observer: Pool, anchor: BuildWitnessAnchor, worker: BuildWitnessWorker,
  expected: "waiting_for_user" | "waiting_for_dependency" | "completed" = "waiting_for_user"): Promise<BuildWitnessStarted> {
  return waitForOwnerBuild(expected === "completed" ? "native_source_terminal" : "native_turn_park", async () => {
    const row = (await observer.query<{ status: string; executionMode: string; rootTaskId: string; startEventId: string }>(
      'SELECT turn."status", turn."executionMode", turn."rootTaskId", event."id" AS "startEventId" FROM "agent_turns" AS turn'
      + ' JOIN "agent_events" AS event ON event."sessionId"=turn."sessionId" AND event."turnId"=turn."id"'
      + ' AND event."taskId"=turn."rootTaskId" AND event."type"=$4 AND event."actor"=$5'
      + ' AND event."idempotencyKey"=\'turn:\'||turn."id"||\':event:turn-started\''
      + ' WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND turn."source"=$6 AND turn."input"->\'intent\'=$7::jsonb',
    [anchor.turnId, anchor.sessionId, anchor.userId, "turn.started", "orchestrator", "user", JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT)])).rows
    ownerBuildCheck(row.length <= 1, "ambiguous_native_start")
    if (!row[0]) return undefined
    if (row[0].status === "failed") {
      const phase = expected === "waiting_for_user" ? "waiting_for_user"
        : worker.markers.has("OWNER_BUILD_CHILD_RESULT_PAGE_VERIFIED") ? "result_page_verified"
        : worker.markers.has("OWNER_BUILD_CHILD_RESULT_PAGE_REQUESTED") ? "result_page_requested"
        : worker.markers.has("OWNER_BUILD_CHILD_WAIT_RESUMED_RESULT_SEEN") ? "wait_resumed_result"
        : worker.markers.has("OWNER_BUILD_CHILD_WAIT_REPLY_SEEN") ? "wait_reply"
        : worker.markers.has("OWNER_BUILD_CHILD_WAIT_ISSUED") ? "wait_issued_no_reply" : "wait_not_issued"
      ownerBuildCheck(false, "native_turn_failed_" + phase)
    }
    ownerBuildCheck(row[0].executionMode === "canonical_task_graph", "native_turn_mode_invalid")
    return row[0].status === expected ? { ...anchor, rootTaskId: row[0].rootTaskId, startEventId: row[0].startEventId } : undefined
  }, worker)
}

async function ownerBuildIntent(observer: Pool, anchor: Pick<BuildWitnessAnchor, "userId" | "sessionId">): Promise<BuildWitnessRead> {
  return buildWitnessTransaction(observer, anchor.userId, async client => {
    const rows = (await client.query<{ id: string }>('SELECT intent."id" FROM "agent_outbox" AS intent'
      + ' JOIN "agent_sessions" AS session ON session."id"=intent."aggregateId" AND session."userId"=$1'
      + ' WHERE intent."aggregateId"=$2 AND intent."topic"=$3', [anchor.userId, anchor.sessionId, ownerBuildTopic])).rows
    ownerBuildCheck(rows.length === 1 && rows[0]?.id.startsWith("agent-outbox-"), "exact_staged_request_missing")
    const observed = await readRootTaskHistoryEligibleOwnerBuildIntent(client, { userId: anchor.userId }, rows[0].id.slice("agent-outbox-".length))
    ownerBuildCheck(observed.status === "exact" && observed.sessionId === anchor.sessionId
      && observed.binding.data.userId === anchor.userId
      && observed.binding.data.schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2
      && observed.binding.data.sourceSessionId === anchor.sessionId, "exact_staged_v2_binding_missing")
    return observed
  })
}

async function explicitOwnerBuildIntent(observer: Pool, anchor: BuildWitnessStarted, kind: "bootstrap" | "advance",
  consentVersion: number): Promise<BuildWitnessRead> {
  return buildWitnessTransaction(observer, anchor.userId, async client => {
    const rows = (await client.query<{ id: string }>('SELECT intent."id" FROM "agent_outbox" AS intent'
      + ' JOIN "agent_sessions" AS session ON session."id"=intent."aggregateId" AND session."userId"=$1'
      + ' WHERE intent."aggregateId"=$2 AND intent."topic"=$3 AND intent."payload"->>\'kind\'=$4 LIMIT 2',
    [anchor.userId, anchor.sessionId, ownerBuildTopic, kind])).rows
    ownerBuildCheck(rows.length === 1 && rows[0]?.id.startsWith("agent-outbox-"), "exact_staged_v3_request_missing")
    const observed = await readRootTaskHistoryEligibleOwnerBuildIntent(client, { userId: anchor.userId }, rows[0].id.slice("agent-outbox-".length))
    ownerBuildCheck(observed.status === "exact" && observed.sessionId === anchor.sessionId, "exact_staged_v3_binding_missing")
    const data = observed.binding.data
    ownerBuildCheck(data.schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3
      && data.semanticsVersion === explicitBuildSemantics && observed.binding.queueName === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME
      && data.userId === anchor.userId && data.kind === kind && data.expectedConsentVersion === consentVersion
      && data.sourceSessionId === anchor.sessionId && data.sourceTurnId === anchor.turnId
      && data.sourceRootTaskId === anchor.rootTaskId && data.nativeStartEventId === anchor.startEventId, "staged_v3_anchor_changed")
    return observed
  })
}

async function readExplicitBootstrapLink(observer: Pool, anchor: BuildWitnessStarted, bootstrap: BuildWitnessRead,
  consentVersion: number, generation: string): Promise<BuildWitnessRead> {
  const advance = await explicitOwnerBuildIntent(observer, anchor, "advance", consentVersion)
  const bootstrapJobId = bootstrap.binding.id, successorJobId = advance.binding.id
  const id = "agent-outbox-" + bootstrapJobId + "-continuation", key = bootstrapLinkTopic + ":" + bootstrapJobId
  const saved = await observer.query<{ id: string; topic: string; idempotencyKey: string; payload: unknown; pending: boolean }>(
    'SELECT link."id",link."topic",link."idempotencyKey",link."payload",link."publishedAt" IS NULL AS pending'
    + ' FROM "agent_outbox" AS link JOIN "agent_sessions" AS session ON session."id"=link."aggregateId" AND session."userId"=$1'
    + ' WHERE link."aggregateId"=$2 AND link."topic"=$3 LIMIT 2', [anchor.userId, anchor.sessionId, bootstrapLinkTopic],
  )
  const receipt = saved.rows[0]
  ownerBuildCheck(saved.rows.length === 1 && receipt?.id === id && receipt.topic === bootstrapLinkTopic
    && receipt.idempotencyKey === key && receipt.pending
    && canonicalJson(receipt.payload) === canonicalJson({ bootstrapJobId, successorJobId, sourceGeneration: generation, expectedConsentVersion: consentVersion })
    && bootstrapJobId !== successorJobId && canonicalJson(advance.binding.data) === canonicalJson({
      ...bootstrap.binding.data, kind: "advance", expectedSourceGeneration: generation,
    }), "immutable_bootstrap_link_unproved")
  return advance
}

async function waitForExplicitPublication(observer: Pool, queue: BuildWitnessQueue, worker: BuildWitnessWorker,
  anchor: BuildWitnessStarted, request: BuildWitnessRead) {
  const { data, id, name, queueName } = request.binding
  return waitForOwnerBuild("native_v3_automatic_publication", async () => {
    const stored = await explicitOwnerBuildIntent(observer, anchor, data.kind, data.expectedConsentVersion)
    if (stored.publication !== "published") return undefined
    const job = await queue.getJob(id)
    ownerBuildCheck(stored.binding.id === id && canonicalJson(stored.binding.data) === canonicalJson(data)
      && job?.id === id && job.name === name && job.queueName === queueName && canonicalJson(job.data) === canonicalJson(data),
    "native_v3_publication_identity_changed")
    ownerBuildCheck(["paused", "waiting"].includes(await job.getState()) && job.attemptsStarted === 0, "native_v3_job_escaped_hold")
    return job
  }, worker)
}

async function explicitOwnerBuildIntentHeld(queue: BuildWitnessQueue, request: BuildWitnessRead): Promise<boolean> {
  const { id, name, queueName, data } = request.binding
  const job = await queue.getJob(id)
  if (!job) return request.publication === "pending"
  if (job.id !== id || job.name !== name || job.queueName !== queueName || canonicalJson(job.data) !== canonicalJson(data)) return false
  return (request.publication === "pending" || request.publication === "published")
    && ["paused", "waiting"].includes(await job.getState()) && job.attemptsStarted === 0
}

const legacyNomination = {
  installer: readFileSync(new URL("../../../../web/prisma/rls/owner-history-relay.sql", import.meta.url), "utf8"),
  role: "applymate_owner_history_build_nominator", routine: "public.nominate_agent_owner_history_builds(timestamptz,text,integer)",
}
const explicitNomination = {
  installer: readFileSync(new URL("../../../../web/prisma/rls/owner-history-relay-v3.sql", import.meta.url), "utf8"),
  role: "applymate_owner_history_build_v3_nominator", routine: "public.nominate_agent_owner_history_builds_v3(timestamptz,text,integer)",
}

async function installOwnerBuildNominationSelector(observer: Pool, markInstalled: () => void, nomination = legacyNomination): Promise<void> {
  const { installer: nominationInstaller, role: nominationRole, routine: nominationRoutine } = nomination
  const client = await observer.connect()
  let committed = false
  try {
    await client.query("BEGIN")
    const existing = await client.query<{ rolePresent: boolean; functionPresent: boolean }>(
      "SELECT pg_catalog.to_regrole($1) IS NOT NULL AS \"rolePresent\","
      + " pg_catalog.to_regprocedure($2) IS NOT NULL AS \"functionPresent\"", [nominationRole, nominationRoutine])
    ownerBuildCheck(existing.rowCount === 1 && existing.rows[0]?.rolePresent === false
      && existing.rows[0]?.functionPresent === false, "nomination_fixture_objects_preexist")
    await client.query(nominationInstaller)
    ownerBuildCheck((await client.query("COMMIT")).command === "COMMIT", "nomination_fixture_install_unconfirmed")
    committed = true
    markInstalled()
    const installed = await client.query<{ rolePresent: boolean; functionPresent: boolean }>(
      "SELECT pg_catalog.to_regrole($1) IS NOT NULL AS \"rolePresent\","
      + " pg_catalog.to_regprocedure($2) IS NOT NULL AS \"functionPresent\"", [nominationRole, nominationRoutine])
    ownerBuildCheck(installed.rowCount === 1 && installed.rows[0]?.rolePresent === true
      && installed.rows[0]?.functionPresent === true, "nomination_fixture_install_unverified")
  } finally {
    if (!committed) await client.query("ROLLBACK").catch(() => undefined)
    client.release(!committed)
  }
}

async function removeOwnerBuildNominationSelector(observer: Pool, nomination = legacyNomination): Promise<void> {
  const { role: nominationRole, routine: nominationRoutine } = nomination
  const client = await observer.connect()
  let committed = false
  try {
    await client.query("BEGIN")
    const installed = await client.query<{ rolePresent: boolean; functionPresent: boolean }>(
      "SELECT pg_catalog.to_regrole($1) IS NOT NULL AS \"rolePresent\","
      + " pg_catalog.to_regprocedure($2) IS NOT NULL AS \"functionPresent\"", [nominationRole, nominationRoutine])
    ownerBuildCheck(installed.rowCount === 1 && installed.rows[0]?.rolePresent === true
      && installed.rows[0]?.functionPresent === true, "nomination_fixture_cleanup_unowned")
    await client.query("DROP FUNCTION " + nominationRoutine)
    await client.query('REVOKE USAGE ON SCHEMA public FROM "' + nominationRole + '"')
    await client.query('DROP ROLE "' + nominationRole + '"')
    ownerBuildCheck((await client.query("COMMIT")).command === "COMMIT", "nomination_fixture_cleanup_unconfirmed")
    committed = true
    const removed = await client.query<{ rolePresent: boolean; functionPresent: boolean }>(
      "SELECT pg_catalog.to_regrole($1) IS NOT NULL AS \"rolePresent\","
      + " pg_catalog.to_regprocedure($2) IS NOT NULL AS \"functionPresent\"", [nominationRole, nominationRoutine])
    ownerBuildCheck(removed.rowCount === 1 && removed.rows[0]?.rolePresent === false
      && removed.rows[0]?.functionPresent === false, "nomination_fixture_cleanup_unverified")
  } finally {
    if (!committed) await client.query("ROLLBACK").catch(() => undefined)
    client.release(!committed)
  }
}

async function waitOwnerBuildCompleted(queue: BuildWitnessQueue, intent: BuildWitnessRead,
  worker: BuildWitnessWorker, outcome: "bootstrapped" | "ready" | "unavailable") {
  return waitForOwnerBuild("owner_build_" + outcome, async () => {
    const { id, name, queueName, data } = intent.binding
    const observed = await queue.getJob(id)
    if (!observed) return undefined
    ownerBuildCheck(observed.id === id && Number.isSafeInteger(observed.timestamp) && observed.timestamp >= 0
      && observed.name === name && observed.queueName === queueName && canonicalJson(observed.data) === canonicalJson(data),
    "redis_job_identity_changed")
    const state = await observed.getState()
    ownerBuildCheck(state !== "failed", "owner_build_queue_failed")
    if (state !== "completed") return undefined
    // BullMQ can expose the completed state before this Job instance has the committed result.
    // Re-read only the same durable ID and bind the fresh record to the exact observed delivery.
    const completed = await queue.getJob(id)
    ownerBuildCheck(completed, "owner_build_completion_readback_missing")
    ownerBuildCheck(completed.id === id && completed.timestamp === observed.timestamp
      && completed.name === name && completed.queueName === queueName && canonicalJson(completed.data) === canonicalJson(data),
    "redis_job_identity_changed")
    const completedState = await completed.getState()
    ownerBuildCheck(completedState !== "failed", "owner_build_queue_failed")
    ownerBuildCheck(completedState === "completed", "owner_build_completion_state_changed")
    ownerBuildCheck(completed.returnvalue?.status === outcome, "owner_build_completion_unexpected")
    return completed
  }, worker, 35_000)
}

describe("owner build completion readback", () => {
  const binding = {
    id: "fixture-owner-build-completion", name: "owner-build-step",
    queueName: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME,
    data: {
      schemaVersion: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3, semanticsVersion: explicitBuildSemantics,
      userId: "fixture-owner", kind: "bootstrap", expectedConsentVersion: 1, expectedSourceGeneration: null,
      sourceSessionId: "fixture-session", sourceTurnId: "fixture-turn", sourceRootTaskId: "fixture-root",
      nativeStartEventId: "fixture-start-event", nativeStartEventIdempotencyKey: "fixture-start-key",
      nativeStartOutboxId: "fixture-start-outbox", nativeStartOutboxTopic: "agent.events",
      nativeStartOutboxIdempotencyKey: "fixture-outbox-key", startWitnessEventId: "fixture-witness", startWitnessXid8: "2",
    },
  }
  const intent = { binding } as unknown as BuildWitnessRead
  const worker = {
    process: { exitCode: null, signalCode: null }, markers: new Set<string>(), failed: false, joined: false,
  } as unknown as BuildWitnessWorker

  function job(overrides: Record<string, unknown> = {}) {
    return {
      id: binding.id, timestamp: 100, name: binding.name, queueName: binding.queueName,
      data: JSON.parse(canonicalJson(binding.data)) as unknown, returnvalue: null as unknown,
      getState: vi.fn(async () => "completed"), ...overrides,
    }
  }

  function queueFor(...jobs: unknown[]) {
    const pending = [...jobs]
    const getJob = vi.fn(async (_id: string) => pending.shift())
    return { queue: { getJob } as unknown as BuildWitnessQueue, getJob }
  }

  it("re-reads the same completed delivery after the state transition before accepting its result", async () => {
    const stale = job()
    const completed = job({ returnvalue: { status: "bootstrapped" } })
    const { queue, getJob } = queueFor(stale, completed)

    await expect(waitOwnerBuildCompleted(queue, intent, worker, "bootstrapped")).resolves.toBe(completed)
    expect(getJob.mock.calls).toEqual([[binding.id], [binding.id]])
    expect(stale.getState).toHaveBeenCalledOnce()
    expect(completed.getState).toHaveBeenCalledOnce()
  })

  it.each([
    ["ID", { id: "fixture-foreign-job" }],
    ["timestamp", { timestamp: 101 }],
    ["name", { name: "foreign-job-name" }],
    ["queue", { queueName: "foreign-queue" }],
    ["data", { data: { ...binding.data, expectedConsentVersion: 2 } }],
  ])("rejects a completed readback whose %s changed", async (_field, changed) => {
    const { queue, getJob } = queueFor(job(), job({ returnvalue: { status: "bootstrapped" }, ...changed }))

    await expect(waitOwnerBuildCompleted(queue, intent, worker, "bootstrapped"))
      .rejects.toThrow("redis_job_identity_changed")
    expect(getJob.mock.calls).toEqual([[binding.id], [binding.id]])
  })

  it("rejects an unexpected completed result immediately without another polling delay", async () => {
    vi.useFakeTimers()
    try {
      const { queue, getJob } = queueFor(job(), job({ returnvalue: { status: "ready" } }))

      await expect(waitOwnerBuildCompleted(queue, intent, worker, "bootstrapped"))
        .rejects.toThrow("owner_build_completion_unexpected")
      expect(getJob.mock.calls).toEqual([[binding.id], [binding.id]])
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("fails closed when the completed job disappears and does not consume a later replacement", async () => {
    const replacement = job({ timestamp: 101, returnvalue: { status: "bootstrapped" } })
    const { queue, getJob } = queueFor(job(), undefined, replacement)

    await expect(waitOwnerBuildCompleted(queue, intent, worker, "bootstrapped"))
      .rejects.toThrow("owner_build_completion_readback_missing")
    expect(getJob.mock.calls).toEqual([[binding.id], [binding.id]])
  })

  it("rejects a refreshed failed job instead of polling for a later state", async () => {
    const failed = job({ getState: vi.fn(async () => "failed") })
    const { queue, getJob } = queueFor(job(), failed, job({ returnvalue: { status: "bootstrapped" } }))

    await expect(waitOwnerBuildCompleted(queue, intent, worker, "bootstrapped"))
      .rejects.toThrow("owner_build_queue_failed")
    expect(getJob.mock.calls).toEqual([[binding.id], [binding.id]])
  })

  it("requires the refreshed record to remain completed", async () => {
    const refreshed = job({ returnvalue: { status: "bootstrapped" }, getState: vi.fn(async () => "waiting") })
    const { queue } = queueFor(job(), refreshed)

    await expect(waitOwnerBuildCompleted(queue, intent, worker, "bootstrapped"))
      .rejects.toThrow("owner_build_completion_state_changed")
    expect(refreshed.getState).toHaveBeenCalledOnce()
  })
})

async function createOwnerBuildWeb(database: string) {
  const objectiveModule = "@/lib/agent/control-plane/commands/objective-start"
  const consentModule = "@/lib/agent-task-history-memory-consent"
  const exitModule = "@/lib/agent/control-plane/commands/root-task-history-session-invalidation"
  const [objective, consent, sessionExit] = await Promise.all([
    import(objectiveModule) as Promise<{ ObjectiveStartCommandService: new (db: WitnessPrisma) => {
      start(input: { sessionId: string; userId: string; clientMessageId: string; source: "user"; objective: string;
        content: { type: "text"; text: string }[] }): Promise<{ turnId: string; inputId: string; disposition: string }>
    } }>,
    import(consentModule) as Promise<{ setAgentTaskHistoryMemoryConsent(userId: string, input: { enabled: boolean; expectedVersion: number },
      db: WitnessPrisma): Promise<{ kind: string; consent?: { enabled: boolean; version: number } }> }>,
    import(exitModule) as Promise<{
      lockRootTaskHistorySessionExit(tx: ExitTx, input: { userId: string; sessionId: string }): Promise<ExitFence | null>
      advanceRootTaskHistorySessionExitGeneration(tx: ExitTx, fence: ExitFence, count: number): Promise<void>
    }>,
  ])
  const { PrismaClient } = createRequire(new URL("../../../../web/package.json", import.meta.url))("@prisma/client") as {
    PrismaClient: new (options: { datasourceUrl: string }) => WitnessPrisma
  }
  const prisma = new PrismaClient({ datasourceUrl: database })
  const commands = new objective.ObjectiveStartCommandService(prisma)
  return {
    close: () => prisma.$disconnect(),
    async enable(userId: string) {
      const current = await consent.setAgentTaskHistoryMemoryConsent(userId, { enabled: true, expectedVersion: 0 }, prisma)
      ownerBuildCheck(current.kind === "updated" && current.consent?.enabled === true, "fixture_consent_unconfirmed")
      return current.consent.version
    },
    async start(userId: string, sessionId: string, goal: string): Promise<BuildWitnessAnchor> {
      const input = { userId, sessionId, source: "user" as const, clientMessageId: randomUUID(),
        objective: goal, content: [{ type: "text" as const, text: goal }] }
      const accepted = await commands.start(input)
      const replay = await commands.start(input)
      ownerBuildCheck(accepted.disposition === "started" && replay.disposition === "duplicate"
        && accepted.turnId === replay.turnId && accepted.inputId === replay.inputId, "web_objective_start_unconfirmed")
      return { userId, sessionId, turnId: accepted.turnId, inputId: accepted.inputId }
    },
    async exit(scope: Pick<BuildWitnessAnchor, "userId" | "sessionId">, beforeCommit?: (pid: number) => Promise<void>) {
      await prisma.$transaction(async tx => {
        const fence = await sessionExit.lockRootTaskHistorySessionExit(tx, scope)
        ownerBuildCheck(fence, "session_exit_fence_missing")
        const deleted = await tx.agentSession.deleteMany({ where: {
          id: scope.sessionId, userId: scope.userId, status: fence.status, source: fence.source,
        } })
        ownerBuildCheck(deleted.count === 1, "session_exit_unconfirmed")
        await sessionExit.advanceRootTaskHistorySessionExitGeneration(tx, fence, deleted.count)
        if (beforeCommit) {
          const pids = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
          ownerBuildCheck(pids.length === 1 && pids[0]?.pid > 0, "session_exit_pid_unconfirmed")
          await beforeCommit(pids[0].pid)
        }
      }, { timeout: 18_000 })
    },
  }
}

async function commitOwnerBuildHistoricalRoot(observer: Pool, source: BuildWitnessAnchor) {
  const payload = { sessionId: source.sessionId, turnId: source.turnId, ownerId: "web:" + source.turnId }
  const lease = await claimTurnLease(observer, payload)
  const { markTurnDispatchClaimed } = await import("../turns/turn-queue.js")
  await markTurnDispatchClaimed(observer, payload)
  const root = await createPgRootTaskStore(observer).ensure({
    lease, goal: OBJECTIVE, now: new Date(), allowedActions: [], modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {},
  })
  const owner = executionOwnerFence({ kind: "turn", lease, taskId: root.id })
  ownerBuildCheck(owner.kind === "turn" && owner.userId === source.userId, "source_owner_unproved")
  const store = createPgTurnEngineStore(observer)
  const started = "turn:" + source.turnId + ":event:turn-started"
  const start = await store.appendEvent({ owner, id: started, itemId: null, type: "turn.started",
    correlationId: source.turnId, causationId: null, idempotencyKey: started,
    payload: { goal: OBJECTIVE, taskId: root.id, rootTaskId: root.id } })
  const step = await store.startStep({ owner, stepId: root.id + "-fixture-step", ordinal: 0, attempt: 1,
    inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: {}, now: new Date() })
  const stepStarted = "turn:" + source.turnId + ":event:step-started:" + step.id
  await store.appendEvent({ owner, id: stepStarted, itemId: null, type: "step.started", correlationId: step.id,
    causationId: start.id, idempotencyKey: stepStarted, payload: { stepId: step.id, ordinal: step.ordinal, taskId: root.id } })

  const scope = { userId: source.userId }, claimNow = new Date()
  const builder = new StepContextBuilder(createPgInputClaimStore(observer, scope), createPgContextOwnerFence(observer))
  const claimed = await builder.build({ scope, sessionId: source.sessionId, turnId: source.turnId, taskId: root.id,
    stepId: step.id, rootInputId: source.inputId, snapshot: EMPTY_SNAPSHOT, now: claimNow,
    lease: { ownerId: owner.ownerId, leaseVersion: owner.leaseVersion, now: claimNow } })
  ownerBuildCheck(claimed.consumedInputIds.includes(source.inputId), "source_input_not_claimed")

  // Prepare the linked synthetic graph. The native terminal writer below creates the actual receipts and locator.
  const childId = root.id + "-analyst"
  const graph = parseTaskGraphSnapshot({ schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [{
    key: "analyst", templateId: "analyst", goal: "OWNER_BUILD_SOURCE_PRIVATE", successCriteria: ["Prepare a fixture result"],
    dependsOn: [], depth: 1, taskId: childId,
  }] })
  await buildWitnessTransaction(observer, source.userId, async client => {
    await client.query('INSERT INTO "sub_agent_tasks" ("id","sessionId","turnId","rootTaskId","parentTaskId","path",'
      + '"depth","role","taskType","status","goal","constraints","successCriteria","allowedActions","context","expectedOutputSchema",'
      + '"result","modelProfileSnapshot","toolPolicySnapshot","budgetSnapshot","attemptCount","maxAttempts","completedAt","updatedAt")'
      + ' VALUES ($1,$2,$3,$4,$4,$5,1,\'analyst\',\'job_analysis\',\'completed\',\'OWNER_BUILD_SOURCE_PRIVATE\',\'[]\','
      + '\'["Prepare a fixture result"]\',\'[]\',\'{}\',\'{}\',\'{}\',\'{}\',\'{}\',\'{}\',1,1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)',
    [childId, source.sessionId, source.turnId, root.id, root.path + "/analyst"])
    await client.query('INSERT INTO "agent_items" ("id","sessionId","turnId","taskId","type","status","revision","content",'
      + '"startedAt","completedAt","updatedAt") VALUES ($1,$2,$3,$4,\'task_graph\',\'completed\',1,$5::jsonb,'
      + 'CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)',
    [taskGraphItemId(root.id), source.sessionId, source.turnId, root.id, JSON.stringify(graph)])
  })
  const now = new Date(), usage = { inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0 }
  await store.updateStep({ owner, stepId: step.id, status: "completed", finishReason: "stop", errorCode: null, now, ...usage })
  const stepCompleted = "turn:" + source.turnId + ":event:step-completed:" + step.id
  await store.appendEvent({ owner, id: stepCompleted, itemId: null, type: "step.completed", correlationId: step.id,
    causationId: stepStarted, idempotencyKey: stepCompleted, payload: { stepId: step.id, status: "completed", taskId: root.id } })
  const terminal = await commitTurnTerminal(observer, { owner, response: JSON.stringify({ response: "Fixture source recorded" }), now,
    stepId: step.id, finalItemId: root.id + "-fixture-final", finalContent: { text: "Fixture source recorded" },
    stepCount: 1, toolCallCount: 0, usage }, undefined, { persistTerminalLocator: true, maintainEligibleDirectory: true })
  const terminalEvent = terminal.events.find(event => event.type === "turn.completed")
  const receipt = await observer.query<{ terminalEventId: string; witness: string; xid8: string }>(
    'SELECT "terminalEventId","terminalWitnessEventId" AS witness,"terminalWitnessXid8"::text AS xid8 FROM "agent_turns"'
    + ' WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3 AND "status"=$4',
    [source.turnId, source.sessionId, source.userId, "completed"],
  )
  const saved = receipt.rows[0]
  ownerBuildCheck(terminal.status === "completed" && terminalEvent && receipt.rows.length === 1
    && saved?.terminalEventId === terminalEvent.id && saved.witness && /^[1-9][0-9]*$/.test(saved.xid8), "source_terminal_unproved")
  return { ...source, rootTaskId: root.id, witnessId: saved.witness, xid8: saved.xid8 }
}

async function readNativeOwnerBuildHistoricalRoot(observer: Pool, source: BuildWitnessStarted,
  historyJobs: string | readonly string[]): Promise<BuildWitnessCountedSource> {
  return buildWitnessTransaction(observer, source.userId, async client => {
    await acquireRootTaskHistoryChronologyLock(client, source.userId)
    const terminal = await client.query<{ eventId: string; witnessId: string; xid8: string }>(
      'SELECT turn."terminalEventId" AS "eventId",turn."terminalWitnessEventId" AS "witnessId",turn."terminalWitnessXid8"::text AS xid8'
      + ' FROM "agent_turns" AS turn JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId" AND root."sessionId"=turn."sessionId"'
      + ' AND root."turnId"=turn."id" AND root."rootTaskId"=root."id" AND root."parentTaskId" IS NULL'
      + ' WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND root."id"=$4 AND root."role"=\'orchestrator\''
      + ' AND turn."status"=\'completed\' AND root."status"=\'completed\'',
    [source.turnId, source.sessionId, source.userId, source.rootTaskId],
    )
    const row = terminal.rows[0]
    ownerBuildCheck(terminal.rows.length === 1 && row?.eventId && row.witnessId && /^[1-9][0-9]*$/.test(row.xid8), "native_source_locator_unproved")
    const witness = await readRootTaskHistoryChronologyWitness(client, { ...source, boundary: "root_terminal", boundaryEventId: row.eventId }, "turn.completed")
    ownerBuildCheck(witness?.eventId === row.witnessId && witness.xid8 === row.xid8, "native_source_witness_unproved")

    const loaded = await loadTaskGraph(client, { ...source, parentTaskId: source.rootTaskId }, false)
    ownerBuildCheck(loaded.item && loaded.state && loaded.snapshot, "native_source_graph_missing")
    const nodes = currentTaskGraph(loaded).nodes
    if (typeof historyJobs !== "string") {
      const expected = new Map<string, readonly string[]>([
        ["candidate-scout", historyJobs.slice(0, 5)], ["analyst", historyJobs], ["empty-scout", []],
      ])
      ownerBuildCheck(nodes.length === expected.size && new Set(nodes.map(node => node.key)).size === expected.size,
        "native_count_source_graph_unproved")
      const sourceOrdinals = new Map(loaded.snapshot.nodes.map((node, index) => [node.taskId, index + 1]))
      const counts = nodes.map<BuildWitnessResultCount>(node => {
        const role = node.key === "analyst" ? "analyst" : "scout", jobIds = expected.get(node.key)
        const task = loaded.tasks.get(node.taskId), nodeOrdinal = sourceOrdinals.get(node.taskId)
        ownerBuildCheck(jobIds && nodeOrdinal && node.templateId === role && node.status === "completed" && node.verificationReport?.status === "passed"
          && task?.role === role && task.status === "completed", "native_count_source_verifier_unproved")
        const structured = validateRoleResult(ownerBuildRecord(task.result)?.structuredResult, role)
        const items = structured.role === "scout" ? structured.candidates : structured.findings
        const evidenceIds = structured.evidence.filter(item => item.kind === "job" && item.source === "greenhouse").map(item => item.ref)
        ownerBuildCheck(structured.status === "completed" && canonicalJson(items.map(item => item.jobId).sort()) === canonicalJson([...jobIds].sort())
          && structured.evidence.length === historyJobs.length && canonicalJson(evidenceIds.sort()) === canonicalJson([...historyJobs].sort()),
        "native_count_source_jobs_unproved")
        return { nodeOrdinal, role, count: items.length }
      })
      return { ...source, witnessId: row.witnessId, xid8: row.xid8, counts }
    }
    const historyJobId = historyJobs, analyst = nodes[0]
    const result = (analyst && loaded.tasks.get(analyst.taskId)?.result) as { structuredResult?: unknown } | undefined
    ownerBuildCheck(nodes.length === 1 && analyst?.key === "analyst" && analyst.status === "completed" && analyst.verificationReport?.status === "passed"
      && result?.structuredResult && canonicalJson(result.structuredResult) === canonicalJson({
        schemaVersion: "agent-harness.v2.subagent.result", role: "analyst", status: "completed", summary: "Assessed one saved role.",
        findings: [{ jobId: historyJobId, score: 8, evidenceIds: ["read:job:" + historyJobId] }],
        evidence: [{ id: "read:job:" + historyJobId, kind: "job", ref: historyJobId, source: "greenhouse" }],
      }), "native_source_analysis_unproved")
    return { ...source, witnessId: row.witnessId, xid8: row.xid8, counts: [{ nodeOrdinal: 1, role: "analyst", count: 1 }] }
  })
}

async function assertNoOwnedPlannerSnapshot(observer: Pool, anchor: BuildWitnessAnchor) {
  const checked = await observer.query<{ absent: boolean }>(
    'SELECT NOT (EXISTS (SELECT 1 FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"=$3)'
    + ' OR EXISTS (SELECT 1 FROM "agent_outbox" WHERE "aggregateId"=$1 AND "topic"=\'agent.events\''
    + ' AND "payload"->>\'turnId\'=$2 AND "payload"->>\'type\'=$3)) AS absent',
  [anchor.sessionId, anchor.turnId, ROOT_TASK_HISTORY_OBJECTIVE_SNAPSHOT_EVENT_TYPE],
  )
  ownerBuildCheck(checked.rows.length === 1 && checked.rows[0]?.absent, "unexpected_objective_snapshot")
}

async function readOwnerBuildPlannerEvent<Payload>(observer: Pool, anchor: BuildWitnessAnchor,
  key?: { id: string; idempotencyKey: string }) {
  const result = await observer.query<{
    id: string; turnId: string; sessionId: string; taskId: string; itemId: null; sequence: string; type: string
    actor: string; correlationId: string; causationId: string | null; idempotencyKey: string
    payload: Payload
    outbox: unknown; outboxCount: number; rootTaskId: string
  }>('SELECT event.*, event."sequence"::text AS "sequence", turn."rootTaskId", to_jsonb(lookup) AS outbox'
    + ', (SELECT count(*)::int FROM "agent_outbox" WHERE "topic"=$5 AND "aggregateId"=$1'
    + ' AND "payload"->>\'turnId\'=$2 AND "payload"->>\'type\'=$4'
    + ' AND "payload"->>\'idempotencyKey\'=event."idempotencyKey") AS "outboxCount"'
    + ' FROM "agent_events" AS event JOIN "agent_turns" AS turn ON turn."id"=event."turnId" AND turn."sessionId"=event."sessionId"'
    + ' LEFT JOIN "agent_outbox" AS lookup ON lookup."id"=\'agent-outbox-\' || event."id"'
    + ' WHERE event."sessionId"=$1 AND event."turnId"=$2 AND turn."userId"=$3 AND event."type"=$4'
    + (key ? ' AND (event."idempotencyKey"=$6 OR event."id"=$7)'
      : ' AND substring(event."idempotencyKey" from \'^root-task-history-objective-snapshot:(.*):[0-9a-f]{64}:v2$\')=$1')
    + ' LIMIT 3',
  [anchor.sessionId, anchor.turnId, anchor.userId, ROOT_TASK_HISTORY_OBJECTIVE_SNAPSHOT_EVENT_TYPE, "agent.events",
    ...(key ? [key.idempotencyKey, key.id] : [])])
  const event = result.rows[0]
  ownerBuildCheck(result.rows.length === 1 && event && event.taskId === event.rootTaskId && event.actor === "orchestrator"
    && event.itemId === null && event.causationId === null && event.correlationId === event.taskId,
  key ? "native_counts_event_unproved" : "native_v2_event_unproved")
  ownerBuildCheck(event.outboxCount === 1 && matchesAgentOutboxIdentity(event.outbox, {
    id: "agent-outbox-" + event.id, topic: "agent.events", aggregateId: event.sessionId, idempotencyKey: "agent-event:" + event.id,
    payload: { eventId: event.id, sessionId: event.sessionId, turnId: event.turnId, taskId: event.taskId, itemId: event.itemId,
      sequence: event.sequence, type: event.type, actor: event.actor, correlationId: event.correlationId,
      causationId: event.causationId, idempotencyKey: event.idempotencyKey, payload: toRepositoryJson(event.payload) },
  }), key ? "native_counts_outbox_unproved" : "native_v2_outbox_unproved")
  return event
}

async function readOwnerBuildPlannerSnapshot(observer: Pool, anchor: BuildWitnessAnchor, sources: readonly BuildWitnessCountedSource[]) {
  const snapshot = await readOwnerBuildPlannerEvent<{
    schemaVersion: string; acceptedInputRevision: string; canonicalOrigin: string; startWitnessXid8: string
    outcomes: { sourceTurnId: string; sourceRootTaskId: string; terminalXid8: string; terminalWitnessEventId: string
      sourceSessionDiffers: boolean; sourceNodeOrdinals: number[] }[]
  }>(observer, anchor)
  const { kind, version } = OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT
  const { payload } = snapshot
  ownerBuildCheck(payload?.schemaVersion === "agent-harness.v2.root-task-history-objective-snapshot.v2"
    && payload.canonicalOrigin === JSON.stringify(["user", kind, version]) && /^[1-9][0-9]*$/.test(payload.startWitnessXid8)
    && payload.outcomes.length === sources.length && new Set(payload.outcomes.map(outcome => outcome.sourceTurnId)).size === sources.length,
  "native_v2_source_unproved")
  const entries = payload.outcomes.flatMap((outcome, index) => {
    const source = sources.find(item => item.turnId === outcome.sourceTurnId)
    ownerBuildCheck(source && outcome.sourceRootTaskId === source.rootTaskId && BigInt(payload.startWitnessXid8) > BigInt(source.xid8)
      && outcome.sourceSessionDiffers === true && outcome.terminalXid8 === source.xid8 && outcome.terminalWitnessEventId === source.witnessId
      && canonicalJson(outcome.sourceNodeOrdinals) === canonicalJson(source.counts.map(count => count.nodeOrdinal)), "native_v2_source_unproved")
    return source.counts.map(count => ({ ...count, outcomePosition: index + 1, resultStatus: "completed" }))
  })
  const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex")
  const idempotencyKey = rootTaskHistoryObjectiveCountsKey(snapshot.id)
  const id = "agent-root-task-history-" + sha256(idempotencyKey)
  const counts = await readOwnerBuildPlannerEvent<unknown>(observer, anchor, { id, idempotencyKey })
  ownerBuildCheck(counts.id === id && counts.idempotencyKey === idempotencyKey && counts.taskId === snapshot.taskId
    && BigInt(counts.sequence) === BigInt(snapshot.sequence) + 1n && canonicalJson(counts.payload) === canonicalJson({
      schemaVersion: "agent-harness.v2.root-task-history-objective-reported-counts.v1", snapshotEventId: snapshot.id,
      snapshotDigest: sha256(JSON.stringify(toRepositoryJson(payload))), entries,
    }), "native_counts_binding_unproved")
  return { snapshot, counts }
}

async function readNativeProbeStreamingStepId(observer: Pool, anchor: BuildWitnessAnchor, rootTaskId: string): Promise<string> {
  return buildWitnessTransaction(observer, anchor.userId, async client => {
    const rows = await client.query<{ stepId: string; modelStarted: boolean }>('SELECT step."id" AS "stepId",'
      + ' EXISTS (SELECT 1 FROM "agent_events" AS event WHERE event."sessionId"=turn."sessionId"'
      + ' AND event."turnId"=turn."id" AND event."taskId"=root."id" AND event."type"=\'model.started\''
      + ' AND event."correlationId"=step."id") AS "modelStarted" FROM "agent_turns" AS turn'
      + ' JOIN "agent_sessions" AS session ON session."id"=turn."sessionId" AND session."userId"=turn."userId"'
      + ' JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId" AND root."sessionId"=turn."sessionId"'
      + ' AND root."turnId"=turn."id" AND root."rootTaskId"=root."id" AND root."parentTaskId" IS NULL'
      + ' AND root."role"=\'orchestrator\' AND root."status"=\'running\' AND root."interruptRequestedAt" IS NULL'
      + ' JOIN "agent_steps" AS step ON step."sessionId"=turn."sessionId" AND step."turnId"=turn."id"'
      + ' AND (step."taskId"=root."id" OR step."taskId" IS NULL) AND step."status"=\'streaming\' AND step."attempt"=1'
      + ' WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND turn."rootTaskId"=$4'
      + ' AND turn."status"=\'in_progress\' AND turn."leaseOwnerId" IS NOT NULL AND turn."leaseVersion">0'
      + ' AND turn."leaseExpiresAt">clock_timestamp() AND root."leaseOwner"=turn."leaseOwnerId"'
      + ' AND root."leaseExpiresAt">clock_timestamp() ORDER BY step."ordinal" DESC,step."id" DESC LIMIT 2',
    [anchor.turnId, anchor.sessionId, anchor.userId, rootTaskId])
    ownerBuildCheck(rows.rows.length === 1 && typeof rows.rows[0]?.stepId === "string"
      && rows.rows[0].stepId.length > 0 && rows.rows[0].modelStarted === true, "probe_active_streaming_step_unproved")
    return rows.rows[0]!.stepId
  })
}

async function revalidateNativeOwnerBuildReplay(observer: Pool, anchor: BuildWitnessAnchor & { rootTaskId: string }, stepId: string,
  original: Awaited<ReturnType<typeof readOwnerBuildPlannerSnapshot>>, sources: readonly BuildWitnessCountedSource[],
  phase: (name: string) => void = () => undefined) {
  return buildWitnessTransaction(observer, anchor.userId, async client => {
    phase("read_current_lease")
    const current = await client.query<{ leaseOwnerId: string; leaseVersion: number; leaseStartedAt: Date | string; leaseExpiresAt: Date | string;
      rootAttemptCount: number }>('SELECT turn."leaseOwnerId",turn."leaseVersion",turn."leaseStartedAt",turn."leaseExpiresAt",root."attemptCount" AS "rootAttemptCount"'
      + ' FROM "agent_turns" AS turn JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId" AND root."sessionId"=turn."sessionId"'
      + ' WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND root."id"=$4 AND root."parentTaskId" IS NULL',
    [anchor.turnId, anchor.sessionId, anchor.userId, anchor.rootTaskId])
    const row = current.rows[0]
    ownerBuildCheck(current.rows.length === 1 && row?.leaseOwnerId && Number.isSafeInteger(Number(row.leaseVersion))
      && Number(row.rootAttemptCount) >= 1, "replay_current_lease_unproved")
    const lease = { userId: anchor.userId, sessionId: anchor.sessionId, turnId: anchor.turnId, ownerId: row.leaseOwnerId,
      leaseVersion: Number(row.leaseVersion), leaseStartedAt: new Date(row.leaseStartedAt), leaseExpiresAt: new Date(row.leaseExpiresAt) }
    const input = { lease, rootTaskId: anchor.rootTaskId, rootAttemptCount: Number(row.rootAttemptCount), stepId, now: new Date(),
      crossSessionRootTaskHistoryEnabled: true as const, explicitObjectiveHistoryEnabled: true as const }
    phase("acquire_chronology_lock")
    const chronology = await acquireRootTaskHistoryChronologyLock(client, anchor.userId)
    phase("read_current_fence")
    const fence = await readRootTaskHistoryFence(client, input)
    ownerBuildCheck(fence, "replay_current_fence_missing")
    ownerBuildCheck(fence.currentOrigin === EXPLICIT_OBJECTIVE_HISTORY_ORIGIN, "replay_current_fence_unproved")
    phase("read_source_terminal_sequences")
    const ids = sources.map(source => source.turnId)
    const terminals = await client.query<{ turnId: string; sequence: string }>(
      'SELECT turn."id" AS "turnId",event."sequence"::text AS "sequence" FROM "agent_turns" AS turn'
      + ' JOIN "agent_events" AS event ON event."id"=turn."terminalEventId" AND event."sessionId"=turn."sessionId"'
      + ' WHERE turn."id"=ANY($1::text[]) AND turn."userId"=$2 AND turn."status" IN (\'completed\',\'failed\',\'interrupted\')',
    [ids, anchor.userId])
    const terminalByTurn = new Map(terminals.rows.map(value => [value.turnId, value.sequence]))
    ownerBuildCheck(terminals.rows.length === sources.length && sources.every(source => terminalByTurn.has(source.turnId)),
      "replay_terminal_sequence_unproved")
    phase("bind_snapshot_sources")
    const outcomes: ValidatedRootTaskHistoryOutcome[] = original.snapshot.payload.outcomes.map(value => {
      const source = sources.find(candidate => candidate.turnId === value.sourceTurnId && candidate.rootTaskId === value.sourceRootTaskId)
      const terminalSequence = source && terminalByTurn.get(source.turnId)
      ownerBuildCheck(Boolean(source && terminalSequence && value.sourceSessionDiffers === true
        && value.terminalXid8 === source.xid8 && value.terminalWitnessEventId === source.witnessId), "replay_snapshot_binding_unproved")
      return { sourceTurnId: value.sourceTurnId, sourceRootTaskId: value.sourceRootTaskId, terminalSequence: BigInt(terminalSequence!),
        terminalXid8: value.terminalXid8, terminalWitnessEventId: value.terminalWitnessEventId, sourceSessionDiffers: true,
        taskGraph: { revision: 1, nodes: [] }, sourceNodeOrdinals: value.sourceNodeOrdinals }
    })
    phase("revalidate_certified_sources")
    const result = await revalidateRootTaskHistoryCertifiedReplay(client, input, fence, chronology, outcomes)
    phase("verify_outcome_identity")
    ownerBuildCheck(result.every(value => outcomes.includes(value)), "replay_outcome_identity_changed")
    return result
  }, phase)
}

async function withBusyOwnerBuildGraph<T>(observer: Pool, rootTaskIds: readonly string[], operation: () => Promise<T>,
  phase: (name: string) => void = () => undefined): Promise<T> {
  phase("busy_blocker_connect")
  const blocker = await observer.connect()
  try {
    phase("busy_blocker_begin")
    ownerBuildCheck((await blocker.query("BEGIN")).command === "BEGIN", "replay_blocker_begin_unconfirmed")
    phase("busy_lock_source_roots")
    const locked = await blocker.query<{ id: string }>('SELECT "id" FROM "sub_agent_tasks" WHERE "id"=ANY($1::text[]) FOR UPDATE', [rootTaskIds])
    ownerBuildCheck(locked.rows.length === rootTaskIds.length && rootTaskIds.every(id => locked.rows.some(row => row.id === id)),
      "replay_blocker_lock_unconfirmed")
    phase("busy_run_replay")
    return await operation()
  } finally {
    await blocker.query("ROLLBACK").catch(() => undefined)
    blocker.release()
  }
}

function ownerBuildRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

async function readOwnerBuildPlannerPlan(observer: Pool, anchor: BuildWitnessAnchor, sourceTaskId: string) {
  return buildWitnessTransaction(observer, anchor.userId, async client => {
    await acquireRootTaskHistoryChronologyLock(client, anchor.userId)
    const turns = await client.query<{ rootTaskId: string | null; status: string }>(
      'SELECT turn."rootTaskId",turn."status" FROM "agent_turns" AS turn JOIN "agent_sessions" AS session'
      + ' ON session."id"=turn."sessionId" AND session."userId"=turn."userId"'
      + ' WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND turn."source"=$4 AND turn."input"->\'intent\'=$5::jsonb',
      [anchor.turnId, anchor.sessionId, anchor.userId, "user", JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT)],
    )
    const turn = turns.rows[0], rootTaskId = turn?.rootTaskId
    ownerBuildCheck(turns.rows.length === 1 && turn?.status === "in_progress" && rootTaskId, "probe_plan_root_unbound")
    const items = await client.query<{ id: string; stepId: string; type: string; status: string; content: unknown }>(
      'SELECT "id","stepId","type","status","content" FROM "agent_items"'
      + ' WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3 AND "type" IN ($4,$5)'
      + ' AND "content"->>\'toolCallId\'=$6 LIMIT 3',
      [anchor.sessionId, anchor.turnId, rootTaskId, "tool_call", "tool_result", "owner-build-plan"],
    )
    const call = items.rows.find(item => item.type === "tool_call"), result = items.rows.find(item => item.type === "tool_result")
    const callContent = ownerBuildRecord(call?.content), toolResult = ownerBuildRecord(result?.content)
    const input = ownerBuildRecord(callContent?.input), plannedNodes = Array.isArray(input?.nodes) ? input.nodes : []
    const planned = ownerBuildRecord(plannedNodes[0]), verification = ownerBuildRecord(planned?.verification)
    const criteria = Array.isArray(verification?.criteria) ? verification.criteria : []
    const criterion = ownerBuildRecord(criteria[0]), check = ownerBuildRecord(criterion?.check)
    const receipt = ownerBuildRecord(toolResult?.output), receiptNodes = Array.isArray(receipt?.nodes) ? receipt.nodes : []
    const receiptNode = ownerBuildRecord(receiptNodes[0]), taskId = receiptNode?.taskId
    ownerBuildCheck(items.rows.length === 2 && call && result && call.stepId && call.stepId === result.stepId
      && call.status === "completed" && result.status === "completed"
      && callContent?.toolCallId === "owner-build-plan" && callContent.toolName === "agent.plan"
      && callContent.toolVersion === "1" && callContent.status === "completed"
      && input?.expectedRevision === 0 && plannedNodes.length === 1 && planned?.key === "history-guided-analyst"
      && planned.templateId === "analyst" && verification?.role === "analyst"
      && verification.schemaVersion === "agent-harness.v2.task-graph-verification.v1" && criteria.length === 1
      && criterion?.id === "history-guided-fresh-finding-count" && check?.kind === "finding_count_gte"
      && check.minimum === 1 && receipt?.status === "accepted" && receipt.revision === 1
      && receiptNodes.length === 1 && receiptNode?.key === planned.key && typeof taskId === "string" && taskId.length > 0,
    "probe_plan_receipt_unproved")
    const completed = await client.query<{ id: string; itemId: string | null; correlationId: string | null; taskId: string | null; payload: unknown }>(
      'SELECT "id","itemId","correlationId","taskId","payload" FROM "agent_events"'
      + ' WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3 AND "type"=$4 AND "correlationId"=$5'
      + ' AND "itemId"=$6 AND "idempotencyKey"=$7 LIMIT 2',
      [anchor.sessionId, anchor.turnId, rootTaskId, "tool_call.completed", "owner-build-plan",
        call.id, `turn:${anchor.turnId}:event:tool-finished:owner-build-plan`],
    )
    const event = completed.rows[0], payload = ownerBuildRecord(event?.payload)
    ownerBuildCheck(completed.rows.length === 1 && event?.itemId === call.id && event.correlationId === "owner-build-plan"
      && event.taskId === rootTaskId && payload?.toolCallId === "owner-build-plan" && payload.toolName === "agent.plan"
      && payload.status === "completed" && payload.taskId === rootTaskId, "probe_plan_event_unproved")
    const count = await client.query<{ count: number }>(
      'SELECT count(*)::int AS "count" FROM "agent_items" WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3 AND "type"=$4',
      [anchor.sessionId, anchor.turnId, rootTaskId, "task_graph"],
    )
    const loaded = await loadTaskGraph(client, { userId: anchor.userId, sessionId: anchor.sessionId,
      turnId: anchor.turnId, rootTaskId, parentTaskId: rootTaskId }, false)
    ownerBuildCheck(count.rows[0]?.count === 1 && loaded.item?.id === taskGraphItemId(rootTaskId)
      && loaded.item.revision === 1 && loaded.state?.revision === 1 && loaded.snapshot?.schemaVersion === TASK_GRAPH_SNAPSHOT_VERSION,
    "probe_task_graph_revision_unproved")
    const snapshotNode = loaded.snapshot.nodes[0], current = currentTaskGraph(loaded), node = current.nodes[0]
    const task = loaded.tasks.get(taskId)
    ownerBuildCheck(loaded.snapshot.nodes.length === 1 && snapshotNode?.taskId === taskId
      && snapshotNode.key === "history-guided-analyst" && snapshotNode.templateId === "analyst"
      && snapshotNode.verification?.role === "analyst" && snapshotNode.verification.criteria.length === 1
      && snapshotNode.verification.criteria[0]?.id === "history-guided-fresh-finding-count"
      && snapshotNode.verification.criteria[0]?.check.kind === "finding_count_gte"
      && snapshotNode.verification.criteria[0]?.check.minimum === 1
      && node?.taskId === taskId && node.status === "queued" && node.verificationReport?.status !== "passed"
      && task?.status === "queued" && task.result === null && taskId !== sourceTaskId,
    "probe_fresh_child_not_queued_unverified")
    return { rootTaskId, taskId, stepId: call.stepId }
  })
}

async function waitOwnerBuildFreshChildWait(observer: Pool, anchor: BuildWitnessAnchor, rootTaskId: string, taskId: string,
  worker: BuildWitnessWorker) {
  return waitForOwnerBuild("probe_child_wait_parked", async () => {
    const waits = await observer.query<{ id: string; stepId: string; status: string; mode: string; targetTaskIds: string[];
      matchedTaskIds: string[]; consumedAt: Date | null; turnStatus: string; rootStatus: string }>(
      'SELECT wait."id",wait."stepId",wait."status",wait."mode",wait."targetTaskIds",wait."matchedTaskIds",wait."consumedAt",'
      + ' turn."status" AS "turnStatus",root."status" AS "rootStatus" FROM "agent_wait_conditions" AS wait'
      + ' JOIN "agent_turns" AS turn ON turn."id"=wait."turnId" AND turn."sessionId"=wait."sessionId" AND turn."userId"=wait."userId"'
      + ' JOIN "sub_agent_tasks" AS root ON root."id"=wait."parentTaskId" AND root."sessionId"=wait."sessionId"'
      + ' WHERE wait."userId"=$1 AND wait."sessionId"=$2 AND wait."turnId"=$3 AND wait."parentTaskId"=$4 LIMIT 3',
      [anchor.userId, anchor.sessionId, anchor.turnId, rootTaskId],
    )
    ownerBuildCheck(waits.rows.length < 3, "probe_wait_ambiguous")
    if (waits.rows.length === 0) return undefined
    const wait = waits.rows[0]!
    ownerBuildCheck(waits.rows.length === 1 && wait.status === "waiting" && wait.mode === "all"
      && wait.targetTaskIds.length === 1 && wait.targetTaskIds[0] === taskId && wait.matchedTaskIds.length === 0
      && wait.consumedAt === null && wait.turnStatus === "waiting_for_dependency" && wait.rootStatus === "waiting",
    "probe_wait_scope_changed")
    const items = await observer.query<{ stepId: string; type: string; status: string; content: unknown }>(
      'SELECT "stepId","type","status","content" FROM "agent_items" WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3'
      + ' AND "type" IN ($4,$5) AND "content"->>\'toolCallId\'=$6 LIMIT 3',
      [anchor.sessionId, anchor.turnId, rootTaskId, "tool_call", "tool_result", "owner-build-child-wait"],
    )
    const callRow = items.rows.find(row => row.type === "tool_call"), resultRow = items.rows.find(row => row.type === "tool_result")
    const call = ownerBuildRecord(callRow?.content), result = ownerBuildRecord(resultRow?.content)
    const input = ownerBuildRecord(call?.input), output = ownerBuildRecord(result?.output)
    ownerBuildCheck(items.rows.length === 2 && callRow?.status === "completed" && resultRow?.status === "completed"
      && callRow.stepId === wait.stepId && resultRow.stepId === wait.stepId
      && call?.toolCallId === "owner-build-child-wait" && call.toolName === "agent.wait" && call.toolVersion === "1"
      && call.status === "completed" && call.errorCode === null && input?.idempotencyKey === "owner-build-child-wait:" + anchor.turnId
      && input.mode === "all" && input.timeoutMs === 30_000 && Array.isArray(input.taskIds)
      && input.taskIds.length === 1 && input.taskIds[0] === taskId
      && result?.toolCallId === call.toolCallId && result.errorCode === null
      && output?.waitId === wait.id && output.status === "waiting", "probe_wait_receipt_unproved")
    return { id: wait.id, stepId: wait.stepId }
  }, worker)
}

async function readOwnerBuildFreshChildCompletion(observer: Pool, anchor: BuildWitnessAnchor, taskId: string, probeJobId: string) {
  return buildWitnessTransaction(observer, anchor.userId, async client => {
    await acquireRootTaskHistoryChronologyLock(client, anchor.userId)
    const turns = await client.query<{ status: string; rootTaskId: string | null }>(
      'SELECT turn."status",turn."rootTaskId" FROM "agent_turns" AS turn JOIN "agent_sessions" AS session'
      + ' ON session."id"=turn."sessionId" AND session."userId"=turn."userId"'
      + ' WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3', [anchor.turnId, anchor.sessionId, anchor.userId],
    )
    const rootTaskId = turns.rows[0]?.rootTaskId
    ownerBuildCheck(turns.rows.length === 1 && turns.rows[0]?.status === "completed" && rootTaskId,
      "probe_turn_not_completed")
    const loaded = await loadTaskGraph(client, { userId: anchor.userId, sessionId: anchor.sessionId,
      turnId: anchor.turnId, rootTaskId, parentTaskId: rootTaskId }, false)
    const graph = loaded.item && loaded.state && loaded.snapshot ? currentTaskGraph(loaded) : undefined
    const node = graph?.nodes.find(value => value.taskId === taskId)
    const child = loaded.tasks.get(taskId), envelope = ownerBuildRecord(child?.result)
    const result = ownerBuildRecord(envelope?.structuredResult)
    const finding = ownerBuildRecord(Array.isArray(result?.findings) ? result.findings[0] : undefined)
    const evidence = ownerBuildRecord(Array.isArray(result?.evidence) ? result.evidence[0] : undefined)
    const identity = await client.query<{ id: string; userId: string; sessionId: string; turnId: string;
      rootTaskId: string; parentTaskId: string; role: string; taskType: string; status: string }>(
      'SELECT task."id",session."userId",task."sessionId",task."turnId",task."rootTaskId",task."parentTaskId",task."role",task."taskType",task."status"'
      + ' FROM "sub_agent_tasks" AS task JOIN "agent_sessions" AS session ON session."id"=task."sessionId"'
      + ' JOIN "agent_turns" AS turn ON turn."id"=task."turnId" AND turn."sessionId"=task."sessionId" AND turn."userId"=session."userId"'
      + ' WHERE task."id"=$1 AND task."sessionId"=$2 AND task."turnId"=$3 AND task."rootTaskId"=$4'
      + ' AND task."parentTaskId"=$4 AND session."userId"=$5 LIMIT 2',
      [taskId, anchor.sessionId, anchor.turnId, rootTaskId, anchor.userId],
    )
    ownerBuildCheck(graph?.revision === 3 && graph.nodes.length === 1 && node?.key === "history-guided-analyst"
      && node.status === "completed" && node.verificationReport?.status === "passed"
      && child?.status === "completed" && child.role === "analyst" && child.taskType === "job_analysis"
      && identity.rows.length === 1 && identity.rows[0]?.id === taskId && identity.rows[0]?.userId === anchor.userId
      && identity.rows[0]?.sessionId === anchor.sessionId && identity.rows[0]?.turnId === anchor.turnId
      && identity.rows[0]?.rootTaskId === rootTaskId && identity.rows[0]?.parentTaskId === rootTaskId
      && identity.rows[0]?.role === "analyst" && identity.rows[0]?.taskType === "job_analysis"
      && identity.rows[0]?.status === "completed"
      && result?.schemaVersion === "agent-harness.v2.subagent.result" && result.role === "analyst" && result.status === "completed"
      && finding?.jobId === probeJobId && finding.score === 8 && evidence?.ref === probeJobId && evidence.kind === "job"
      && evidence.source === "greenhouse", "probe_child_verification_unproved")
    const toolItems = await client.query<{ stepId: string; type: string; status: string; content: unknown }>(
      'SELECT "stepId","type","status","content" FROM "agent_items" WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3'
      + ' AND "type" IN ($4,$5) AND "content"->>\'toolCallId\'=$6 LIMIT 3',
      [anchor.sessionId, anchor.turnId, taskId, "tool_call", "tool_result", "owner-build-probe-job"],
    )
    const callRow = toolItems.rows.find(row => row.type === "tool_call"), receiptRow = toolItems.rows.find(row => row.type === "tool_result")
    const call = ownerBuildRecord(callRow?.content), receipt = ownerBuildRecord(receiptRow?.content)
    const callInput = ownerBuildRecord(call?.input), receiptOutput = ownerBuildRecord(receipt?.output)
    const job = ownerBuildRecord(receiptOutput?.job)
    ownerBuildCheck(toolItems.rows.length === 2 && callRow?.status === "completed" && receiptRow?.status === "completed"
      && callRow.stepId === receiptRow.stepId && call?.toolCallId === "owner-build-probe-job"
      && call.toolName === "jobs.get" && call.toolVersion === "1"
      && call.status === "completed" && call.errorCode === null && callInput?.jobId === probeJobId
      && receipt?.toolCallId === call.toolCallId && receipt.errorCode === null
      && job?.id === probeJobId && job.company === "Synthetic current probe" && job.role === "Platform Engineer"
      && job.status === "saved" && job.source === "greenhouse", "probe_job_read_receipt_unproved")
    const pageItems = await client.query<{ id: string; stepId: string; type: string; status: string; content: unknown }>(
      'SELECT "id","stepId","type","status","content" FROM "agent_items" WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3'
      + ' AND "type" IN ($4,$5) AND "content"->>\'toolCallId\'=$6 LIMIT 3',
      [anchor.sessionId, anchor.turnId, rootTaskId, "tool_call", "tool_result", "owner-build-child-page"],
    )
    const pageCall = ownerBuildRecord(pageItems.rows.find(row => row.type === "tool_call")?.content)
    const pageResult = ownerBuildRecord(pageItems.rows.find(row => row.type === "tool_result")?.content)
    const pageRequest = parseTaskGraphResultPageRequest(pageCall?.input), page = parseTaskGraphResultPage(pageResult?.output)
    const pageItem = page?.availability === "available" && page.role === "analyst" ? page.items[0] : undefined
    const pageCallRow = pageItems.rows.find(row => row.type === "tool_call"), pageResultRow = pageItems.rows.find(row => row.type === "tool_result")
    const pageEvents = await client.query<{ id: string; itemId: string | null; correlationId: string | null; taskId: string | null; payload: unknown }>(
      'SELECT "id","itemId","correlationId","taskId","payload" FROM "agent_events"'
      + ' WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3 AND "type"=$4 AND "correlationId"=$5'
      + ' AND "itemId"=$6 AND "idempotencyKey"=$7 LIMIT 2',
      [anchor.sessionId, anchor.turnId, rootTaskId, "tool_call.completed", "owner-build-child-page", pageCallRow?.id,
        `turn:${anchor.turnId}:event:tool-finished:owner-build-child-page`],
    )
    const pageEvent = pageEvents.rows[0], pageEventPayload = ownerBuildRecord(pageEvent?.payload)
    ownerBuildCheck(pageItems.rows.length === 2 && pageCallRow?.stepId === pageResultRow?.stepId
      && pageCall?.toolCallId === "owner-build-child-page"
      && pageCall.toolName === "agent.list" && pageCall.toolVersion === "1" && pageCall.status === "completed"
      && pageRequest?.nodeKey === node?.key && pageRequest.expectedRevision === graph?.revision && pageRequest.offset === 0
      && pageCallRow?.status === "completed" && pageResultRow?.status === "completed"
      && pageResult?.toolCallId === pageCall.toolCallId && pageResult.errorCode === null
      && pageEvents.rows.length === 1 && pageEvent?.itemId === pageCallRow?.id
      && pageEvent.correlationId === "owner-build-child-page" && pageEvent.taskId === rootTaskId
      && pageEventPayload?.toolCallId === "owner-build-child-page" && pageEventPayload.toolName === "agent.list"
      && pageEventPayload.status === "completed" && pageEventPayload.errorCode === null && pageEventPayload.taskId === rootTaskId
      && page?.availability === "available" && page.graphRevision === graph?.revision && page.role === "analyst"
      && page.taskStatus === "completed" && page.resultStatus === "completed" && page.totalCount === 1
      && page.evidenceCount === 1 && page.offset === 0 && page.nextOffset === null
      && page.analysisSummaryTruncated === false && page.analysisSummary === result?.summary
      && pageItem?.jobId === probeJobId && pageItem.score === 8
      && pageItem.evidenceKinds.length === 1 && pageItem.evidenceKinds[0] === "job", "probe_current_result_page_unproved")
    const finals = await client.query<{ id: string; type: string; status: string; content: unknown; payload: unknown }>(
      'SELECT item."id",item."type",item."status",item."content",event."payload" FROM "agent_events" AS event'
      + ' JOIN "agent_items" AS item ON item."id"=event."itemId" AND item."sessionId"=event."sessionId" AND item."turnId"=event."turnId"'
      + ' WHERE event."sessionId"=$1 AND event."turnId"=$2 AND event."taskId"=$3 AND event."type"=$4 LIMIT 2',
      [anchor.sessionId, anchor.turnId, rootTaskId, "turn.completed"],
    )
    const final = ownerBuildRecord(finals.rows[0]?.content), finalData = ownerBuildRecord(finals.rows[0]?.payload)
    const finalEnvelope = ownerBuildRecord(final?.final), response = finalEnvelope?.response
    const binding = loaded.item && loaded.state && loaded.snapshot ? buildTaskGraphFinalSummaryBinding(loaded) : null
    const analyzedJobs = binding?.summary.analyzedJobs, analyzedJob = analyzedJobs?.[0], analyzedFinding = analyzedJob?.findings[0]
    const expectedResponse = binding ? buildGroundedTaskGraphFinalResponse(binding) : null
    const expectedManifest = binding && finals.rows[0]?.id
      ? buildTaskGraphFinalSourceManifest(binding, finals.rows[0].id) : null
    ownerBuildCheck(finals.rows.length === 1 && finals.rows[0]?.type === "agent_message" && finals.rows[0]?.status === "completed"
      && finalData?.turnId === anchor.turnId && finalData?.taskId === rootTaskId
      && finalData?.finalItemId === finals.rows[0]?.id
      && analyzedJobs?.length === 1 && analyzedJob?.jobId === probeJobId && analyzedJob.findings.length === 1
      && analyzedFinding?.taskId === taskId && analyzedFinding.score === finding?.score
      && typeof expectedResponse === "string" && typeof response === "string" && response === expectedResponse
      && final?.text === expectedResponse && expectedManifest !== null && final?.taskGraphSources !== undefined
      && canonicalJson(final?.taskGraphSources) === canonicalJson(expectedManifest), "probe_final_not_bound_to_child_result")
    return { rootTaskId, taskId, summary: result.summary as string, finalItemId: finals.rows[0]!.id }
  })
}

async function removeOwnerBuildJob(queue: Queue, redis: Redis, id: string) {
  const job = await queue.getJob(id)
  if (job) {
    // All fixture Workers are joined. Only this fixture's exact Job lock can remain after a forced exit.
    await redis.del(queue.toKey(id) + ":lock")
    await job.remove()
  }
  ownerBuildCheck(await queue.getJob(id) === undefined, "owned_job_cleanup_unconfirmed")
}

type FirstPageBinding = Pick<BuildWitnessRead["binding"], "id" | "name" | "queueName" | "data">

async function pauseAndCheckFirstOwnerBuildDelivery(queue: Pick<BuildWitnessQueue, "pause" | "getJob">,
  binding: FirstPageBinding, observed: { id?: string; timestamp: number }): Promise<void> {
  ownerBuildCheck(observed.id === binding.id, "first_page_delivery_changed")
  await queue.pause()
  // The earlier Job hash can predate the active state even when the Worker is now blocked.
  const active = await queue.getJob(binding.id)
  ownerBuildCheck(active?.id === binding.id && active.timestamp === observed.timestamp
    && active.name === binding.name && active.queueName === binding.queueName
    && canonicalJson(active.data) === canonicalJson(binding.data) && await active.getState() === "active"
    && active.attemptsStarted === 1 && active.attemptsMade === 0, "first_page_delivery_changed")
}

async function releaseFirstOwnerBuildPage(observer: Pool, queue: BuildWitnessQueue, worker: BuildWitnessWorker,
  request: BuildWitnessRead, userId: string): Promise<void> {
  await buildWitnessTransaction(observer, userId, async client => {
    await acquireRootTaskHistoryChronologyLock(client, userId)
    const result = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
    const pid = result.rows[0]?.pid
    ownerBuildCheck(typeof pid === "number" && pid > 0, "page_blocker_unproved")
    await queue.resume()
    const observed = await waitForBuildLock(observer, worker, pid, queue, request.binding.id, "first_build_page_blocked")
    await pauseAndCheckFirstOwnerBuildDelivery(queue, request.binding, observed)
  })
}

describe("first owner build delivery readback", () => {
  const binding = {
    id: "fixture-first-delivery", name: "owner-build-step", queueName: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME,
    data: {
      schemaVersion: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2, semanticsVersion: ownerBuildSemantics,
      userId: "fixture-owner", kind: "advance", expectedConsentVersion: 1, expectedSourceGeneration: "1",
      sourceSessionId: "fixture-session", sourceTurnId: "fixture-turn", sourceRootTaskId: "fixture-root",
      nativeStartEventId: "fixture-start-event", nativeStartEventIdempotencyKey: "fixture-start-key",
      nativeStartOutboxId: "fixture-start-outbox", nativeStartOutboxTopic: "agent.events",
      nativeStartOutboxIdempotencyKey: "fixture-outbox-key", startWitnessEventId: "fixture-witness", startWitnessXid8: "2",
    },
  } as const satisfies FirstPageBinding
  const observed = { id: binding.id, timestamp: 100, attemptsStarted: 0, attemptsMade: 0 }
  const active = {
    ...binding, timestamp: observed.timestamp, attemptsStarted: 1, attemptsMade: 0,
    data: JSON.parse(canonicalJson(binding.data)) as unknown, getState: async () => "active",
  }
  const queueFor = (job: unknown) => {
    let paused = false
    const pause = vi.fn(async () => { await Promise.resolve(); paused = true })
    const getJob = vi.fn(async (_id: string) => { expect(paused).toBe(true); return job })
    return { pause, getJob }
  }

  it("uses the fresh count only after pause completes", async () => {
    const queue = queueFor(active)
    await pauseAndCheckFirstOwnerBuildDelivery(queue as unknown as Pick<BuildWitnessQueue, "pause" | "getJob">, binding, observed)
    expect(queue.getJob.mock.calls).toEqual([[binding.id]])
  })

  it.each([
    ["a missing job", undefined],
    ["a second activation", { ...active, attemptsStarted: 2 }],
    ["a finished attempt", { ...active, attemptsMade: 1 }],
    ["an inactive job", { ...active, getState: async () => "waiting" }],
    ["a replaced job", { ...active, timestamp: 101 }],
    ["changed binding data", { ...active, data: { ...binding.data, expectedSourceGeneration: "2" } }],
  ])("rejects %s without polling for a different delivery", async (_reason, job) => {
    const queue = queueFor(job)
    await expect(pauseAndCheckFirstOwnerBuildDelivery(queue as unknown as Pick<BuildWitnessQueue, "pause" | "getJob">, binding, observed))
      .rejects.toThrow("first_page_delivery_changed")
    expect(queue.getJob.mock.calls).toEqual([[binding.id]])
  })
})

async function exactOwnerBuildCertificate(observer: Pool, userId: string, semantics: RootTaskHistoryCoverageSemanticsVersion = ownerBuildSemantics) {
  return buildWitnessTransaction(observer, userId, async client => {
    const lock = await acquireRootTaskHistoryChronologyLock(client, userId)
    const result = await readRootTaskHistoryEligibleCoverageCertificateStrict(client, { userId, semanticsVersion: semantics }, lock)
    const source = await ownerBuildCheckpoint(client, userId, semantics)
    ownerBuildCheck(result.status === "exact" && result.certificate.userId === userId
      && result.certificate.semanticsVersion === semantics && result.certificate.sourceGeneration === source.generation
      && result.certificate.producerRevision === source.producerRevision && result.certificate.verifierRevision === source.verifierRevision
      && source.producerPhase === "raw_scan_exhausted" && source.verifierPhase === "scans_exhausted", "certificate_checkpoint_unproved")
    return result.certificate
  })
}

async function cleanOwnerBuildWitnessWork(observer: Pool, queue: BuildWitnessQueue, redis: Redis, jobIds: Set<string>,
  userIds: string[], sessionIds: string[]) {
  ownerBuildCheck(turnQueue && turnJobId, "fixture_turn_queue_missing")
  const turnDispatches = await observer.query<{ turnId: string; sessionId: string; attemptCount: number }>(
    'SELECT "payload"->>\'turnId\' AS "turnId", "aggregateId" AS "sessionId", "attemptCount"'
    + ' FROM "agent_outbox" WHERE "topic"=$1 AND "aggregateId"=ANY($2::text[])'
    + ' AND "payload"->>\'sessionId\'="aggregateId"', ["agent.turn.dispatch", sessionIds],
  )
  for (const { turnId, sessionId, attemptCount } of turnDispatches.rows) {
    ownerBuildCheck(typeof turnId === "string" && Number.isSafeInteger(attemptCount) && attemptCount >= 0
      && attemptCount <= 20, "turn_cleanup_lineage_unconfirmed")
    for (let generation = 0; generation <= attemptCount; generation += 1) {
      const id = turnJobId(turnId, generation), job = await turnQueue.getJob(id)
      ownerBuildCheck(!job || (job.data.turnId === turnId && job.data.sessionId === sessionId), "turn_cleanup_foreign_job")
      await removeOwnerBuildJob(turnQueue, redis, id)
    }
  }
  for (const id of jobIds) await removeOwnerBuildJob(queue, redis, id)
  const remainingJobs = await buildWitnessJobCounts(queue)
  ownerBuildCheck(Object.values(remainingJobs).every(count => count === 0), "fixture_queue_cleanup_unconfirmed")
  await observer.query('DELETE FROM "agent_outbox" WHERE "aggregateId"=ANY($1::text[])', [sessionIds])
  await observer.query('DELETE FROM "User" WHERE "id"=ANY($1::text[])', [userIds])
  const remaining = await observer.query<{ present: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM "agent_outbox" WHERE "aggregateId"=ANY($1::text[]))'
    + ' OR EXISTS (SELECT 1 FROM "User" WHERE "id"=ANY($2::text[])) AS present',
  [sessionIds, userIds])
  ownerBuildCheck(remaining.rows[0]?.present === false, "owner_cleanup_unconfirmed")
}

function buildWitnessJobCounts(queue: BuildWitnessQueue) {
  return queue.getJobCounts("waiting", "paused", "delayed", "active", "completed", "failed", "prioritized", "waiting-children")
}

async function collectExplicitOwnerBuildCleanup(observer: Pool, queue: BuildWitnessQueue, legacyQueue: BuildWitnessQueue, redis: Redis, jobIds: Set<string>,
  userIds: string[], sessionIds: string[]) {
  const rows = await observer.query<{ id: string; payload: unknown }>(
    'SELECT intent."id",intent."payload" FROM "agent_outbox" AS intent'
    + ' JOIN "agent_sessions" AS session ON session."id"=intent."aggregateId" AND session."userId"=ANY($1::text[])'
    + ' WHERE intent."aggregateId"=ANY($2::text[]) AND intent."topic"=$3 LIMIT 16', [userIds, sessionIds, ownerBuildTopic],
  )
  ownerBuildCheck(rows.rows.length < 16, "v3_cleanup_intent_overflow")
  for (const row of rows.rows) {
    ownerBuildCheck(/^agent-outbox-root-task-history-eligible-owner-build-[0-9a-f]{64}$/.test(row.id), "v3_cleanup_intent_identity")
    const jobId = row.id.slice("agent-outbox-".length), job = await queue.getJob(jobId)
    ownerBuildCheck(!job || (job.queueName === queue.name && job.id === jobId
      && job.data.schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3
      && canonicalJson(job.data) === canonicalJson(row.payload)), "v3_cleanup_foreign_job")
    const misplaced = await legacyQueue.getJob(jobId)
    if (misplaced) {
      ownerBuildCheck(misplaced.id === jobId && misplaced.queueName === legacyQueue.name
        && misplaced.data.schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3
        && canonicalJson(misplaced.data) === canonicalJson(row.payload), "v3_cleanup_foreign_legacy_job")
      await removeOwnerBuildJob(legacyQueue, redis, jobId)
    }
    jobIds.add(jobId)
  }
}

type OwnerBuildChildDispatch = { outboxId: string; taskId: string; rootTaskId: string; role: string; status: string;
  attemptCount: number; publishedAt: Date | null; lastError: string | null }
type OwnerBuildChildScope = { userId: string; dispatches?: OwnerBuildChildDispatch[] }
async function readOwnerBuildChildDispatches(observer: Pool, userId: string, sessionId: string) {
  const dispatches = await observer.query<OwnerBuildChildDispatch>(
    'SELECT dispatch."id" AS "outboxId",task."id" AS "taskId",task."rootTaskId",task."role",task."status",'
    + 'dispatch."attemptCount",dispatch."publishedAt",dispatch."lastError"'
    + ' FROM "agent_outbox" AS dispatch JOIN "sub_agent_tasks" AS task ON task."sessionId"=dispatch."aggregateId"'
    + ' AND task."id"=dispatch."payload"->>\'taskId\' JOIN "agent_sessions" AS session ON session."id"=task."sessionId"'
    + ' WHERE dispatch."topic"=\'agent.subagent.dispatch\' AND dispatch."aggregateId"=$1 AND session."userId"=$2 LIMIT 8',
  [sessionId, userId],
  )
  ownerBuildCheck(dispatches.rows.length < 8, "child_cleanup_dispatch_overflow")
  return dispatches.rows
}

async function waitOwnerBuildChildDispatchPublished(observer: Pool, userId: string, sessionId: string,
  admission: OwnerBuildChildDispatch, worker: BuildWitnessWorker) {
  try {
    return await waitForOwnerBuild("probe_child_dispatch_published", async () => {
      const rows = await readOwnerBuildChildDispatches(observer, userId, sessionId), row = rows[0]
      ownerBuildCheck(rows.length === 1 && row?.outboxId === admission.outboxId
        && row.taskId === admission.taskId && row.rootTaskId === admission.rootTaskId,
      "probe_child_dispatch_scope_changed")
      if (row.publishedAt === null) return undefined
      ownerBuildCheck(row.attemptCount === 1 && row.lastError === null,
        "probe_child_dispatch_first_publish_unproved")
      return row
    }, worker)
  } catch (error: unknown) {
    if (error instanceof OwnerBuildWitnessError && error.message === "probe_child_dispatch_published_timeout") {
      const rows = await readOwnerBuildChildDispatches(observer, userId, sessionId).catch(() => [])
      const allowedRoles = new Set(["analyst", "prepare", "reviewer", "scout", "writer"])
      const allowedStatuses = new Set(["queued", "running", "waiting", "completed", "failed", "interrupted", "cancelled"])
      const candidates = rows.slice(0, 2).map(row => ({
        role: allowedRoles.has(row.role) ? row.role : "other",
        status: allowedStatuses.has(row.status) ? row.status : "other",
        attemptCount: Number.isSafeInteger(row.attemptCount) && row.attemptCount >= 0 ? Math.min(row.attemptCount, 1000) : null,
        published: row.publishedAt !== null,
        hasError: typeof row.lastError === "string" && row.lastError.length > 0,
      }))
      console.error(JSON.stringify({ diagnostic: "probe_child_dispatch_unpublished", rowCount: rows.length, candidates }))
    }
    throw error
  }
}

async function cleanOwnerBuildChildJobs(queue: Queue<{ taskId: string; sessionId: string; rootTaskId: string }>,
  redis: Redis, sessionId: string, dispatches: readonly OwnerBuildChildDispatch[]) {
  for (const row of dispatches) {
    ownerBuildCheck(Number.isSafeInteger(row.attemptCount) && row.attemptCount >= 0 && row.attemptCount <= 20, "child_cleanup_generation_invalid")
    for (let generation = 0; generation <= row.attemptCount; generation += 1) {
      const id = subagentDispatchJobId(row.taskId, generation), job = await queue.getJob(id)
      ownerBuildCheck(!job || (job.data.taskId === row.taskId && job.data.sessionId === sessionId
        && job.data.rootTaskId === row.rootTaskId), "child_cleanup_foreign_job")
      await removeOwnerBuildJob(queue, redis, id)
    }
  }
}

async function runOwnerBuildRestartWitness(): Promise<void> {
  const observer = pool!, redis = workerRedis!
  const queueName = ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME, mode = ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE
  const queueOptions = { connection: redis, skipVersionCheck: true }
  const queue = new Queue<RootTaskHistoryEligibleOwnerBuildJobData>(queueName, queueOptions)
  const legacyQueue = new Queue<RootTaskHistoryEligibleOwnerBuildJobData>(ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME, queueOptions)
  const childQueue = new Queue<{ taskId: string; sessionId: string; rootTaskId: string }>("agent-subagents", queueOptions)
  const events = new QueueEvents(queueName, { connection: redis, skipVersionCheck: true, autorun: false })
  const jobIds = new Set<string>(), delayed = new Set<string>()
  const workers: BuildWitnessWorker[] = [], sessionIds: string[] = [], userIds: string[] = []
  let web: Awaited<ReturnType<typeof createOwnerBuildWeb>> | undefined
  let wasPaused: boolean | undefined, childQueueWasPaused: boolean | undefined, failure: string | undefined, stage = "setup"
  let eventLoop: Promise<void> | undefined, nominationInstalled = false
  const childScopes = new Map<string, OwnerBuildChildScope>()
  const cleanupFailures: string[] = []
  const cleanupStep = async (label: string, operation: () => Promise<unknown>) => {
    try { await operation() } catch { cleanupFailures.push(label) }
  }
  const addSession = async (userId: string) => {
    const id = "build-session-" + randomUUID()
    sessionIds.push(id)
    await observer.query('INSERT INTO "agent_sessions" ("id","userId","goal","status","source","eventSequence","updatedAt")'
      + ' VALUES ($1,$2,$3,\'running\',\'user\',0,CURRENT_TIMESTAMP)', [id, userId, OBJECTIVE])
    return id
  }
  const addUser = async () => {
    const id = "build-user-" + randomUUID()
    userIds.push(id)
    await observer.query('INSERT INTO "User" ("id","email","updatedAt") VALUES ($1,$2,CURRENT_TIMESTAMP)', [id, id + "@example.invalid"])
    return id
  }
  try {
    await Promise.all([queue.waitUntilReady(), legacyQueue.waitUntilReady(), childQueue.waitUntilReady()])
    const initialPause = await queue.isPaused()
    ownerBuildCheck(Object.values(await buildWitnessJobCounts(queue)).every(count => count === 0), "fixture_v3_queue_not_empty")
    const childWork = await childQueue.getJobCounts("waiting", "paused", "delayed", "active", "prioritized", "waiting-children")
    ownerBuildCheck(Object.values(childWork).every(count => count === 0), "fixture_child_queue_has_runnable_work")
    wasPaused = initialPause
    await queue.pause()
    events.on("error", () => { failure ??= "queue_events_failed" })
    events.on("delayed", ({ jobId }) => { if (jobIds.has(jobId)) delayed.add(jobId) })
    await events.waitUntilReady()
    eventLoop = events.run().catch(() => { failure ??= "queue_events_failed" })

    web = await createOwnerBuildWeb(databaseUrl!)
    const ownerId = await addUser(), foreignId = await addUser()
    const scope = { userId: ownerId }, otherScope = { userId: foreignId }
    const sourceSessionId = await addSession(ownerId), retainedSessionId = await addSession(ownerId)
    const historyJobId = randomUUID(), probeJobId = randomUUID(), historyJobs = Array.from({ length: 6 }, () => randomUUID())
    const sourceChildren: OwnerBuildChildScope = { userId: ownerId }
    const retainedChildren: OwnerBuildChildScope = { userId: ownerId }
    childScopes.set(sourceSessionId, sourceChildren)
    childScopes.set(retainedSessionId, retainedChildren)
    await observer.query('INSERT INTO "Job" ("id","userId","company","role","location","status","url","description","source","updatedAt")'
      + " VALUES ($1,$2,'Synthetic employer','Backend Engineer','Dublin','saved',$3,'Synthetic owned role','greenhouse',CURRENT_TIMESTAMP)",
    [historyJobId, ownerId, "https://example.invalid/owner-build-history"],
    )
    await observer.query('INSERT INTO "Job" ("id","userId","company","role","location","status","url","description","source","updatedAt")'
      + " VALUES ($1,$2,'Synthetic current probe','Platform Engineer','Dublin','saved',$3,'Synthetic current owner probe','greenhouse',CURRENT_TIMESTAMP)",
    [probeJobId, ownerId, "https://example.invalid/owner-build-current-probe"],
    )
    await observer.query('INSERT INTO "Job" ("id","userId","company","role","location","status","url","description","source","updatedAt")'
      + ` SELECT fixture.id,$2,'Synthetic retained history',CASE WHEN fixture.ordinal <= 5 THEN 'Backend Engineer' ELSE 'Platform Engineer' END,
          'Dublin','saved','https://example.invalid/retained-history/' || fixture.id,'Synthetic retained role','greenhouse',CURRENT_TIMESTAMP
          FROM unnest($1::text[]) WITH ORDINALITY AS fixture(id,ordinal)`, [historyJobs, ownerId])
    await installOwnerBuildNominationSelector(observer, () => { nominationInstalled = true }, explicitNomination)

    stage = "native_source"
    const workerA = startOwnerBuildWitnessWorker({ mode: "native-v3-a", historyJobId, retainedSessionId }, ownerId, sourceSessionId)
    workers.push(workerA)
    await ownerBuildMarker(workerA, "OWNER_BUILD_NOMINATOR_ATTESTED")
    await ownerBuildMarker(workerA, "OWNER_BUILD_READY")
    await ownerBuildMarker(workerA, "OWNER_BUILD_NOMINATION_HELD")
    const historical = await web.start(ownerId, sourceSessionId, OBJECTIVE)
    const historicalStart = await waitBuildTurnParked(observer, historical, workerA, "completed")
    const source = await readNativeOwnerBuildHistoricalRoot(observer, historicalStart, historyJobId)
    sourceChildren.dispatches = await readOwnerBuildChildDispatches(observer, source.userId, source.sessionId)
    ownerBuildCheck(sourceChildren.dispatches.length === 1 && sourceChildren.dispatches[0]?.rootTaskId === source.rootTaskId, "source_child_dispatch_unproved")
    stage = "native_counted_source"
    const counted = await web.start(ownerId, retainedSessionId, OBJECTIVE)
    const retained = await readNativeOwnerBuildHistoricalRoot(observer, await waitBuildTurnParked(observer, counted, workerA, "completed"), historyJobs)
    retainedChildren.dispatches = await readOwnerBuildChildDispatches(observer, retained.userId, retained.sessionId)
    ownerBuildCheck(retainedChildren.dispatches.length === 3 && retainedChildren.dispatches.every(row => row.rootTaskId === retained.rootTaskId
      && row.status === "completed" && row.publishedAt !== null && row.lastError === null), "retained_source_child_dispatch_unproved")
    const initial = await ownerBuildCheckpoint(observer, ownerId, explicitBuildSemantics)
    const sourceIntents = await observer.query('SELECT 1 FROM "agent_outbox" WHERE "aggregateId"=ANY($1::text[]) AND "topic"=$2',
      [[source.sessionId, retained.sessionId], ownerBuildTopic])
    ownerBuildCheck(initial.generation === null && initial.consentVersion === null && initial.producerRevision === null
      && initial.verifierRevision === null && !initial.issued && sourceIntents.rows.length === 0, "unconsented_source_built_history")

    stage = "bootstrap"
    const consent = await web.enable(ownerId), otherConsent = await web.enable(foreignId)
    const boot = await web.start(ownerId, await addSession(ownerId), "Prepare the owner memory build")
    const anchor = await waitBuildTurnParked(observer, boot, workerA)
    const bootstrap = await explicitOwnerBuildIntent(observer, anchor, "bootstrap", consent)
    jobIds.add(bootstrap.binding.id)
    ownerBuildCheck(await queue.isPaused() && bootstrap.publication === "pending"
      && await queue.getJob(bootstrap.binding.id) === undefined, "bootstrap_intent_unproved")
    const foreign = await publishRootTaskHistoryEligibleOwnerBuildIntent(observer, queue, otherScope, bootstrap.binding.id, mode)
    const old = await publishRootTaskHistoryEligibleOwnerBuildIntent(observer, legacyQueue, scope, bootstrap.binding.id)
    const afterDenials = await explicitOwnerBuildIntent(observer, anchor, "bootstrap", consent)
    ownerBuildCheck(foreign.status === "unavailable" && old.status === "unavailable"
      && afterDenials.publication === "pending" && afterDenials.binding.id === bootstrap.binding.id
      && canonicalJson(afterDenials.binding.data) === canonicalJson(bootstrap.binding.data)
      && await queue.getJob(bootstrap.binding.id) === undefined && await legacyQueue.getJob(bootstrap.binding.id) === undefined,
    "foreign_or_old_lane_published_v3")
    await assertNoOwnedPlannerSnapshot(observer, boot)

    buildWitnessCommand(workerA, "release-nomination")
    await waitForExplicitPublication(observer, queue, workerA, anchor, bootstrap)
    await releaseFirstOwnerBuildPage(observer, queue, workerA, bootstrap, ownerId)
    const bootstrapped = await waitOwnerBuildCompleted(queue, bootstrap, workerA, "bootstrapped")
    const initialized = await ownerBuildCheckpoint(observer, ownerId, explicitBuildSemantics)
    ownerBuildCheck(await queue.isPaused() && initialized.generation === "1" && initialized.consentVersion === consent
      && initialized.producerRevision === null && initialized.verifierRevision === null && !initialized.issued,
    "v3_bootstrap_generation_unproved")
    const advance = await readExplicitBootstrapLink(observer, anchor, bootstrap, consent, initialized.generation)
    jobIds.add(advance.binding.id)
    ownerBuildCheck(bootstrapped.attemptsStarted === 1 && canonicalJson(bootstrapped.data) === canonicalJson(bootstrap.binding.data)
      && canonicalJson(bootstrapped.returnvalue) === canonicalJson({ status: "bootstrapped", sourceGeneration: initialized.generation,
        successorJobId: advance.binding.id, replayed: false }), "bootstrap_completion_link_changed")

    stage = "park_advance"
    await waitForExplicitPublication(observer, queue, workerA, anchor, advance)
    await releaseFirstOwnerBuildPage(observer, queue, workerA, advance, ownerId)
    const parked = await waitForOwnerBuild("first_v3_page_delayed", async () => {
      if (!delayed.has(advance.binding.id)) return undefined
      const job = await queue.getJob(advance.binding.id)
      return job?.id === advance.binding.id && await job.getState() === "delayed" ? job : undefined
    }, workerA)
    const checkpoint = await ownerBuildCheckpoint(observer, ownerId, explicitBuildSemantics)
    ownerBuildCheck(await queue.isPaused() && parked.attemptsStarted === 1 && parked.attemptsMade === 0
      && checkpoint.generation === initialized.generation && checkpoint.consentVersion === consent && checkpoint.producerRevision === "2"
      && checkpoint.producerPhase === "session_scan" && checkpoint.verifierRevision === null && !checkpoint.issued,
    "exact_first_v3_page_unproved")
    await joinOwnerBuildWorker(workerA, true)

    stage = "resume_advance"
    const probeSessionId = await addSession(ownerId), coldSessionId = await addSession(ownerId)
    const probeChildren: OwnerBuildChildScope = { userId: ownerId }
    childScopes.set(probeSessionId, probeChildren)
    const locate = ({ sessionId, turnId, rootTaskId }: BuildWitnessTerminal) => ({ sessionId, turnId, rootTaskId })
    const historyScope = { removed: locate(source), retained: locate(retained) }
    const probeMode = { probeSessionId, probeJobId, coldSessionId, historyScope }
    const workerB = startOwnerBuildWitnessWorker({ mode: "native-v3-b", ...probeMode }, ownerId, source.sessionId)
    workers.push(workerB)
    await ownerBuildMarker(workerB, "OWNER_BUILD_NOMINATOR_ATTESTED")
    await ownerBuildMarker(workerB, "OWNER_BUILD_READY")
    ownerBuildCheck(workerA.process.pid && workerB.process.pid && workerA.process.pid !== workerB.process.pid && await queue.isPaused(),
      "distinct_worker_process_unproved")
    await queue.resume()
    const ready = await waitOwnerBuildCompleted(queue, advance, workerB, "ready")
    await queue.pause()
    const certificate = await exactOwnerBuildCertificate(observer, ownerId, explicitBuildSemantics)
    const resumedIntent = await readExplicitBootstrapLink(observer, anchor, bootstrap, consent, initialized.generation)
    ownerBuildCheck(ready.attemptsStarted > parked.attemptsStarted && ready.timestamp === parked.timestamp
      && canonicalJson(ready.data) === canonicalJson(advance.binding.data) && certificate.sourceGeneration === checkpoint.generation
      && BigInt(certificate.producerRevision) > BigInt(checkpoint.producerRevision)
      && resumedIntent.publication === "published" && resumedIntent.binding.id === advance.binding.id, "resume_v3_checkpoint_unproved")

    stage = "retired_anchor"
    const stale = await web.start(foreignId, await addSession(foreignId), "Prepare retiring owner memory")
    const retiredAnchor = await waitBuildTurnParked(observer, stale, workerB)
    const fenced = await explicitOwnerBuildIntent(observer, retiredAnchor, "bootstrap", otherConsent)
    jobIds.add(fenced.binding.id)
    await waitForExplicitPublication(observer, queue, workerB, retiredAnchor, fenced)
    await web.exit(stale, async blocker => {
      await queue.resume()
      await waitForBuildLock(observer, workerB, blocker, queue, fenced.binding.id, "retired_anchor_blocked")
      await queue.pause()
    })
    const retired = await waitOwnerBuildCompleted(queue, fenced, workerB, "unavailable")
    ownerBuildCheck(retired.id === fenced.binding.id && canonicalJson(retired.data) === canonicalJson(fenced.binding.data),
      "retired_anchor_job_identity_changed")
    const unauthorized = await ownerBuildCheckpoint(observer, foreignId, explicitBuildSemantics)
    const legacy = await ownerBuildCheckpoint(observer, ownerId)
    ownerBuildCheck(unauthorized.generation === null && unauthorized.producerRevision === null
      && unauthorized.verifierRevision === null && !unauthorized.issued && legacy.generation === null
      && legacy.producerRevision === null && legacy.verifierRevision === null && !legacy.issued,
    "unauthorized_or_legacy_build_state_written")
    const jobs = await buildWitnessJobCounts(queue)
    ownerBuildCheck(jobs.completed === jobIds.size && Object.entries(jobs).every(([status, count]) => status === "completed" || count === 0)
      && await legacyQueue.getJob(advance.binding.id) === undefined, "unexpected_v3_queue_identity")

    stage = "native_snapshot"
    childQueueWasPaused = await childQueue.isPaused()
    const beforePlan = await childQueue.getJobCounts("waiting", "paused", "delayed", "active", "prioritized", "waiting-children")
    ownerBuildCheck(Object.values(beforePlan).every(count => count === 0), "probe_child_queue_not_idle")
    if (!childQueueWasPaused) await childQueue.pause()
    ownerBuildCheck(await childQueue.isPaused(), "probe_child_queue_pause_unconfirmed")
    buildWitnessCommand(workerB, "arm-probe")
    await ownerBuildMarker(workerB, "OWNER_BUILD_PROBE_ARMED")
    const probe = await web.start(ownerId, probeSessionId, OBJECTIVE)
    await waitForNativeProbeCapture(observer, probe, workerB)
    const original = await readOwnerBuildPlannerSnapshot(observer, probe, [source, retained])

    const setReplayStage = (phase: string) => { stage = "replay_lock_contention:" + phase }
    const replayAnchor = { ...probe, rootTaskId: original.snapshot.taskId }
    const replayStepId = await readNativeProbeStreamingStepId(observer, probe, replayAnchor.rootTaskId)
    setReplayStage("bind_probe_identity")
    bindBuildWitnessProbeIdentity(workerB, { turnId: replayAnchor.turnId, rootTaskId: replayAnchor.rootTaskId })
    await ownerBuildMarker(workerB, "OWNER_BUILD_PROBE_IDENTITY_BOUND")
    const blockedReplay = await withBusyOwnerBuildGraph(observer, [source.rootTaskId, retained.rootTaskId], () =>
      revalidateNativeOwnerBuildReplay(observer, replayAnchor, replayStepId, original, [source, retained],
        phase => setReplayStage("blocked_" + phase)), phase => setReplayStage("blocked_" + phase))
    setReplayStage("blocked_result")
    ownerBuildCheck(blockedReplay.length === 0, "replay_lock_timeout_exposed_history")
    const partiallyBlockedReplay = await withBusyOwnerBuildGraph(observer, [source.rootTaskId], () =>
      revalidateNativeOwnerBuildReplay(observer, replayAnchor, replayStepId, original, [source, retained],
        phase => setReplayStage("partial_" + phase)), phase => setReplayStage("partial_" + phase))
    setReplayStage("partial_result")
    ownerBuildCheck(partiallyBlockedReplay.length === 1 && partiallyBlockedReplay[0]?.sourceSessionDiffers === true
      && partiallyBlockedReplay[0].sourceTurnId === retained.turnId
      && partiallyBlockedReplay[0].sourceRootTaskId === retained.rootTaskId
      && partiallyBlockedReplay[0].terminalXid8 === retained.xid8
      && partiallyBlockedReplay[0].terminalWitnessEventId === retained.witnessId,
    "replay_lock_partial_recovery_unproved")
    const unlockedReplay = await revalidateNativeOwnerBuildReplay(observer, replayAnchor, replayStepId, original, [source, retained],
      phase => setReplayStage("unlocked_" + phase))
    setReplayStage("unlocked_result")
    ownerBuildCheck(unlockedReplay.length === original.snapshot.payload.outcomes.length
      && unlockedReplay.every(value => value.sourceSessionDiffers === true), "replay_after_unlock_unproved")
    stage = "replay_lock_contention:worker_request_under_lock"
    buildWitnessCommand(workerB, "hold-replay-source-read")
    await ownerBuildMarker(workerB, "OWNER_BUILD_REPLAY_SOURCE_READ_ARMED")
    buildWitnessCommand(workerB, "resume-probe")
    await ownerBuildMarker(workerB, "OWNER_BUILD_REPLAY_SOURCE_READ_HELD", 5_000)
    await withBusyOwnerBuildGraph(observer, [source.rootTaskId, retained.rootTaskId], async () => {
      buildWitnessCommand(workerB, "release-replay-source-read")
      await ownerBuildMarker(workerB, "OWNER_BUILD_REPLAY_SOURCE_READ_RELEASED", 5_000)
      await ownerBuildMarker(workerB, "OWNER_BUILD_PLAN_ACCEPTED", 5_000)
      await ownerBuildMarker(workerB, "OWNER_BUILD_LOCKED_REQUEST_NO_HISTORY", 5_000)
    }, phase => setReplayStage("worker_" + phase))
    stage = "park_for_snapshot_restart"
    const sourceAnalyst = sourceChildren.dispatches[0]
    ownerBuildCheck(sourceAnalyst, "source_analyst_identity_missing")
    const plan = await readOwnerBuildPlannerPlan(observer, probe, sourceAnalyst.taskId)
    ownerBuildCheck(plan.rootTaskId === replayAnchor.rootTaskId && plan.stepId === replayStepId,
      "probe_plan_streaming_step_identity_changed")
    probeChildren.dispatches = await readOwnerBuildChildDispatches(observer, ownerId, probeSessionId)
    const admittedDispatch = probeChildren.dispatches[0]
    ownerBuildCheck(probeChildren.dispatches.length === 1 && admittedDispatch?.taskId === plan.taskId
      && admittedDispatch.rootTaskId === plan.rootTaskId && await childQueue.isPaused(), "probe_child_dispatch_unproved")
    const unchanged = await readOwnerBuildPlannerSnapshot(observer, probe, [source, retained])
    ownerBuildCheck(unchanged.snapshot.id === original.snapshot.id && unchanged.counts.id === original.counts.id
      && unchanged.snapshot.sequence === original.snapshot.sequence && unchanged.counts.sequence === original.counts.sequence
      && canonicalJson(unchanged.snapshot.payload) === canonicalJson(original.snapshot.payload)
      && canonicalJson(unchanged.counts.payload) === canonicalJson(original.counts.payload), "replay_lock_mutated_snapshot")
    buildWitnessCommand(workerB, "resume-plan-replay")
    await ownerBuildMarker(workerB, "OWNER_BUILD_REPLAYED")
    const parkedProbe = await waitBuildTurnParked(observer, probe, workerB, "waiting_for_dependency")
    const probeWait = await waitOwnerBuildFreshChildWait(observer, probe, plan.rootTaskId, plan.taskId, workerB)
    const publishedDispatch = await waitOwnerBuildChildDispatchPublished(observer, ownerId, probeSessionId, admittedDispatch, workerB)
    const childJobGeneration = publishedDispatch.attemptCount - 1
    ownerBuildCheck(childJobGeneration === 0, "probe_child_dispatch_generation_unproved")
    const childJobId = subagentDispatchJobId(plan.taskId, childJobGeneration)
    const heldChild = await waitForOwnerBuild("probe_child_delivery_held", async () => {
      const childJob = await childQueue.getJob(childJobId)
      if (!childJob) return undefined
      ownerBuildCheck(childJob.id === childJobId && childJob.data.taskId === plan.taskId
        && childJob.data.sessionId === probe.sessionId && childJob.data.rootTaskId === plan.rootTaskId
        && ["paused", "waiting"].includes(await childJob.getState()) && childJob.attemptsStarted === 0,
      "probe_child_delivery_not_held")
      return childJob
    }, workerB)
    await joinOwnerBuildWorker(workerB, true)

    stage = "native_source_exit"
    await web.exit(source)
    const invalidatedGeneration = String(BigInt(certificate.sourceGeneration) + 1n)
    const invalidated = await ownerBuildCheckpoint(observer, ownerId, explicitBuildSemantics)
    ownerBuildCheck(invalidated.generation === invalidatedGeneration && invalidated.consentVersion === consent,
      "source_exit_did_not_advance_v3_generation")
    await buildWitnessTransaction(observer, ownerId, async client => {
      const lock = await acquireRootTaskHistoryChronologyLock(client, ownerId)
      const current = await readRootTaskHistoryExplicitConsentGeneration(client, ownerId, consent, lock)
      const obsolete = await readRootTaskHistoryEligibleCoverageCertificateStrict(client, { userId: ownerId, semanticsVersion: explicitBuildSemantics }, lock)
      ownerBuildCheck(current.status === "exact" && current.sourceGeneration === invalidatedGeneration
        && obsolete.status === "unavailable" && await queue.isPaused(), "exited_source_certificate_still_readable")
    })

    stage = "immutable_snapshot_restart_replay"
    const workerC = startOwnerBuildWitnessWorker({ mode: "native-v3-c", ...probeMode, probeTurnId: probe.turnId,
      probeRootTaskId: plan.rootTaskId, probeTaskId: plan.taskId, probeWaitId: probeWait.id }, ownerId, source.sessionId)
    workers.push(workerC)
    await ownerBuildMarker(workerC, "OWNER_BUILD_NOMINATOR_ATTESTED")
    await ownerBuildMarker(workerC, "OWNER_BUILD_READY")
    ownerBuildCheck(workerC.process.pid && ![workerA.process.pid, workerB.process.pid].includes(workerC.process.pid)
      && await queue.isPaused() && await childQueue.isPaused(), "distinct_snapshot_worker_unproved")
    buildWitnessCommand(workerC, "arm-probe")
    await ownerBuildMarker(workerC, "OWNER_BUILD_PROBE_ARMED")
    await childQueue.resume()
    await ownerBuildMarker(workerC, "OWNER_BUILD_REPLAYED")
    await ownerBuildMarker(workerC, "OWNER_BUILD_CHILD_RESULT_VERIFIED")
    await waitBuildTurnParked(observer, probe, workerC, "completed")
    const replay = await readOwnerBuildPlannerSnapshot(observer, probe, [source, retained])
    ownerBuildCheck(replay.snapshot.taskId === parkedProbe.rootTaskId
      && (["snapshot", "counts"] as const).every(key => {
        const before = original[key], after = replay[key]
        return before.id === after.id && before.idempotencyKey === after.idempotencyKey && before.sequence === after.sequence
          && canonicalJson(before.payload) === canonicalJson(after.payload)
      }), "native_snapshot_or_counts_replaced")
    const completedChild = await readOwnerBuildFreshChildCompletion(observer, probe, plan.taskId, probeJobId)
    const completedDispatches = await readOwnerBuildChildDispatches(observer, ownerId, probeSessionId)
    const completedJob = await childQueue.getJob(childJobId)
    ownerBuildCheck(completedChild.rootTaskId === plan.rootTaskId && completedChild.taskId === plan.taskId
      && completedChild.summary === "Current Platform Engineer role at Synthetic current probe was assessed."
      && completedDispatches.length === 1 && completedDispatches[0]?.outboxId === publishedDispatch.outboxId
      && completedDispatches[0]?.taskId === plan.taskId && completedDispatches[0]?.attemptCount === 1
      && completedDispatches[0]?.publishedAt !== null && completedDispatches[0]?.lastError === null
      && completedJob?.id === childJobId && completedJob.timestamp === heldChild.timestamp
      && completedJob.attemptsStarted === 1 && await completedJob.getState() === "completed",
    "probe_child_final_delivery_unproved")

    const warmedGeneration = String(BigInt(invalidatedGeneration) + 1n)
    await buildWitnessTransaction(observer, ownerId, async client => {
      const lock = await acquireRootTaskHistoryChronologyLock(client, ownerId)
      const current = await readRootTaskHistoryExplicitConsentGeneration(client, ownerId, consent, lock)
      const unavailable = await readRootTaskHistoryEligibleCoverageCertificateStrict(client,
        { userId: ownerId, semanticsVersion: explicitBuildSemantics }, lock)
      const checkpoint = await ownerBuildCheckpoint(client, ownerId, explicitBuildSemantics)
      ownerBuildCheck(current.status === "exact" && current.sourceGeneration === warmedGeneration
        && unavailable.status === "unavailable" && checkpoint.generation === warmedGeneration
        && checkpoint.consentVersion === consent && checkpoint.producerRevision === certificate.producerRevision
        && checkpoint.verifierRevision === certificate.verifierRevision, "warm_terminal_generation_unproved")
    })

    stage = "cold_after_source_exit"
    buildWitnessCommand(workerC, "arm-cold")
    await ownerBuildMarker(workerC, "OWNER_BUILD_COLD_ARMED")
    const cold = await web.start(ownerId, coldSessionId, OBJECTIVE)
    await ownerBuildMarker(workerC, "OWNER_BUILD_COLD_HISTORY_UNAVAILABLE")
    const coldAnchor = await waitBuildTurnParked(observer, cold, workerC)
    const coldAdvance = await explicitOwnerBuildIntent(observer, coldAnchor, "advance", consent)
    jobIds.add(coldAdvance.binding.id)
    const coldData = coldAdvance.binding.data
    ownerBuildCheck(coldData.schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3
      && coldData.semanticsVersion === explicitBuildSemantics && coldData.kind === "advance"
      && coldData.expectedConsentVersion === consent && coldData.expectedSourceGeneration === warmedGeneration
      && await explicitOwnerBuildIntentHeld(queue, coldAdvance),
      "cold_request_did_not_bind_advanced_generation")
    await assertNoOwnedPlannerSnapshot(observer, cold)
    await buildWitnessTransaction(observer, ownerId, async client => {
      const lock = await acquireRootTaskHistoryChronologyLock(client, ownerId)
      const current = await readRootTaskHistoryExplicitConsentGeneration(client, ownerId, consent, lock)
      const unavailable = await readRootTaskHistoryEligibleCoverageCertificateStrict(client,
        { userId: ownerId, semanticsVersion: explicitBuildSemantics }, lock)
      const blocked = await ownerBuildCheckpoint(client, ownerId, explicitBuildSemantics)
      ownerBuildCheck(current.status === "exact" && current.sourceGeneration === warmedGeneration
        && unavailable.status === "unavailable" && blocked.generation === warmedGeneration
        && blocked.consentVersion === consent && blocked.producerRevision === certificate.producerRevision
        && blocked.verifierRevision === certificate.verifierRevision,
      "cold_capture_advanced_unverified_generation")
    })
    ownerBuildCheck(await queue.isPaused(), "cold_queue_pause_lost")
    const coldAfter = await explicitOwnerBuildIntent(observer, coldAnchor, "advance", consent)
    const coldAfterData = coldAfter.binding.data
    ownerBuildCheck(coldAfter.binding.id === coldAdvance.binding.id
      && canonicalJson(coldAfterData) === canonicalJson(coldData)
      && coldAfterData.schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3
      && coldAfterData.semanticsVersion === explicitBuildSemantics && coldAfterData.kind === "advance"
      && coldAfterData.expectedConsentVersion === consent && coldAfterData.expectedSourceGeneration === warmedGeneration
      && await explicitOwnerBuildIntentHeld(queue, coldAfter), "cold_request_published_or_replaced")
    await joinOwnerBuildWorker(workerC, true)
  } catch (error: unknown) {
    if (stage.startsWith("replay_lock_contention:") && !(error instanceof OwnerBuildWitnessError)) {
      console.error(JSON.stringify({ diagnostic: "owner_build_v3_replay_operation_failed",
        phase: stage.slice("replay_lock_contention:".length), ...ownerBuildErrorDiagnostic(error) }))
    }
    failure ??= stage + ":" + (error instanceof OwnerBuildWitnessError ? error.message : "operation_failed")
  } finally {
    if (wasPaused !== undefined) await cleanupStep("pause", () => queue.pause())
    for (const worker of workers) await cleanupStep("worker_join", () => joinOwnerBuildWorker(worker))
    if (nominationInstalled && workers.every(worker => worker.joined)) {
      await cleanupStep("nomination_cleanup", () => removeOwnerBuildNominationSelector(observer, explicitNomination))
    }
    if (wasPaused !== undefined && cleanupFailures.length === 0) {
      await cleanupStep("owned_work", async () => {
        await collectExplicitOwnerBuildCleanup(observer, queue, legacyQueue, redis, jobIds, userIds, sessionIds)
        for (const [sessionId, { userId, dispatches }] of childScopes) {
          await cleanOwnerBuildChildJobs(childQueue, redis, sessionId, dispatches ?? await readOwnerBuildChildDispatches(observer, userId, sessionId))
        }
        await cleanOwnerBuildWitnessWork(observer, queue, redis, jobIds, userIds, sessionIds)
      })
    }
    if (wasPaused === false && cleanupFailures.length === 0) await cleanupStep("queue_restore", () => queue.resume())
    if (childQueueWasPaused === false && cleanupFailures.length === 0) await cleanupStep("child_queue_restore", () => childQueue.resume())
    await cleanupStep("queue_events_close", async () => { await events.close(); await eventLoop })
    for (const ownedQueue of [queue, legacyQueue, childQueue]) await cleanupStep("queue_close", () => ownedQueue.close())
    await cleanupStep("web_close", async () => { await web?.close() })
  }
  if (failure || cleanupFailures.length) throw new Error(
    "owner_build_v3_restart_witness " + [failure, ...cleanupFailures].filter(Boolean).join(" "),
  )
}

async function runOwnerBuildAutomaticDiscoveryWitness(): Promise<void> {
  const observer = pool!, redis = workerRedis!
  const queue = new Queue<RootTaskHistoryEligibleOwnerBuildJobData>(ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME,
    { connection: redis, skipVersionCheck: true })
  const jobIds = new Set<string>(), workers: BuildWitnessWorker[] = [], sessionIds: string[] = [], userIds: string[] = []
  let web: Awaited<ReturnType<typeof createOwnerBuildWeb>> | undefined, initialPause: boolean | undefined
  let nominationInstalled = false, queueIsOurs = false, failure: string | undefined, stage = "setup"
  const cleanupFailures: string[] = []
  const cleanupStep = async (label: string, operation: () => Promise<unknown>) => {
    try { await operation() } catch { cleanupFailures.push(label) }
  }
  const addSession = async (userId: string) => {
    const id = "build-session-" + randomUUID()
    sessionIds.push(id)
    await observer.query('INSERT INTO "agent_sessions" ("id","userId","goal","status","source","eventSequence","updatedAt")'
      + ' VALUES ($1,$2,$3,\'running\',\'user\',0,CURRENT_TIMESTAMP)', [id, userId, OBJECTIVE])
    return id
  }
  const addUser = async () => {
    const id = "build-user-" + randomUUID()
    userIds.push(id)
    await observer.query('INSERT INTO "User" ("id","email","updatedAt") VALUES ($1,$2,CURRENT_TIMESTAMP)', [id, id + "@example.invalid"])
    return id
  }
  try {
    await queue.waitUntilReady()
    initialPause = await queue.isPaused()
    ownerBuildCheck(Object.values(await buildWitnessJobCounts(queue)).every(count => count === 0), "fixture_queue_not_empty")
    queueIsOurs = true
    await queue.resume()
    web = await createOwnerBuildWeb(databaseUrl!)
    const ownerId = await addUser(), consent = await web.enable(ownerId)
    const historical = await web.start(ownerId, await addSession(ownerId), OBJECTIVE)
    await commitOwnerBuildHistoricalRoot(observer, historical)

    stage = "native_unpublished"
    await queue.pause()
    ownerBuildCheck(await queue.isPaused(), "automatic_queue_not_held")
    const workerA = startOwnerBuildWitnessWorker("a", ownerId, historical.sessionId)
    workers.push(workerA)
    await ownerBuildMarker(workerA, "OWNER_BUILD_READY")
    const automaticTurn = await web.start(ownerId, await addSession(ownerId), "Discover pending owner history")
    await waitBuildTurnParked(observer, automaticTurn, workerA)
    const pending = await ownerBuildIntent(observer, automaticTurn)
    ownerBuildCheck(pending.publication === "pending" && pending.binding.data.kind === "bootstrap"
      && pending.binding.data.expectedConsentVersion === consent
      && pending.binding.data.schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2
      && pending.binding.data.sourceSessionId === automaticTurn.sessionId
      && await queue.getJob(pending.binding.id) === undefined, "native_unpublished_intent_unproved")
    jobIds.add(pending.binding.id)
    await joinOwnerBuildWorker(workerA, true)
    const afterA = await ownerBuildIntent(observer, automaticTurn)
    ownerBuildCheck(afterA.publication === "pending" && sameV2OwnerBuildIntent(afterA, pending)
      && await queue.getJob(pending.binding.id) === undefined, "consumer_only_worker_published_intent")

    stage = "native_auto_dispatch"
    await installOwnerBuildNominationSelector(observer, () => { nominationInstalled = true })
    const workerB = startOwnerBuildWitnessWorker("dispatch", ownerId, historical.sessionId)
    workers.push(workerB)
    await ownerBuildMarker(workerB, "OWNER_BUILD_NOMINATOR_ATTESTED")
    await ownerBuildMarker(workerB, "OWNER_BUILD_READY")
    ownerBuildCheck(workerA.process.pid !== undefined && workerB.process.pid !== undefined
      && workerA.process.pid !== workerB.process.pid && await queue.isPaused(), "automatic_dispatcher_scope_unproved")
    const dispatched = await waitForOwnerBuild("native_auto_publication", async () => {
      const current = await ownerBuildIntent(observer, automaticTurn)
      if (current.publication !== "published") return undefined
      const job = await queue.getJob(pending.binding.id)
      ownerBuildCheck(job && job.id === pending.binding.id && job.name === pending.binding.name
        && job.queueName === pending.binding.queueName && canonicalJson(job.data) === canonicalJson(pending.binding.data),
      "automatic_dispatch_job_identity_mismatch")
      ownerBuildCheck(["paused", "waiting"].includes(await job.getState()), "automatic_job_escaped_queue_hold")
      return { current, job }
    }, workerB)
    ownerBuildCheck(sameV2OwnerBuildIntent(dispatched.current, pending), "automatic_published_payload_changed")
    await queue.resume()
    const completed = await waitOwnerBuildCompleted(queue, dispatched.current, workerB, "bootstrapped")
    ownerBuildCheck(completed.id === pending.binding.id && completed.name === pending.binding.name
      && completed.queueName === pending.binding.queueName && canonicalJson(completed.data) === canonicalJson(pending.binding.data),
    "automatic_processed_job_identity_changed")
    const checkpoint = await ownerBuildCheckpoint(observer, ownerId)
    ownerBuildCheck(checkpoint.generation === "1" && checkpoint.producerRevision === null && !checkpoint.issued,
      "automatic_bootstrap_unproved")
    await joinOwnerBuildWorker(workerB, true)
    await removeOwnerBuildNominationSelector(observer)
    nominationInstalled = false
  } catch (error: unknown) {
    failure ??= stage + ":" + (error instanceof OwnerBuildWitnessError ? error.message : "operation_failed")
  } finally {
    if (queueIsOurs) await cleanupStep("pause", () => queue.pause())
    for (const worker of workers) await cleanupStep("worker_join", () => joinOwnerBuildWorker(worker))
    if (nominationInstalled && workers.every(worker => worker.joined)) {
      await cleanupStep("nomination_cleanup", async () => {
        await removeOwnerBuildNominationSelector(observer)
        nominationInstalled = false
      })
    }
    if (queueIsOurs && cleanupFailures.length === 0) {
      await cleanupStep("owned_work", () => cleanOwnerBuildWitnessWork(observer, queue, redis, jobIds, userIds, sessionIds))
    }
    if (queueIsOurs && initialPause === false && cleanupFailures.length === 0) {
      await cleanupStep("queue_restore", () => queue.resume())
    }
    await cleanupStep("queue_close", () => queue.close())
    await cleanupStep("web_close", async () => { await web?.close() })
  }
  if (failure || cleanupFailures.length) throw new Error(
    "owner_build_automatic_discovery " + [failure, ...cleanupFailures].filter(Boolean).join(" "),
  )
}
