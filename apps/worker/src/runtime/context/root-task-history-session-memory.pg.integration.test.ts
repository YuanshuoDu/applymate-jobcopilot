import { createHash, randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { Pool, type PoolClient } from "pg"
import { DelayedError, Queue, QueueEvents, Worker } from "bullmq"
import { Redis } from "ioredis"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, schemaVersion } from "@jobcopilot/agent-protocol"
import { Type } from "@sinclair/typebox"
import type { ModelAdapter } from "@jobcopilot/agent-model"
import { redactAgentEvent, redactSensitiveText } from "@jobcopilot/shared"
// @ts-expect-error Worker Vitest supplies the Web alias for this cross-workspace race proof.
import { setAgentTaskHistoryMemoryConsent } from "@/lib/agent-task-history-memory-consent"
// @ts-expect-error Worker Vitest supplies the Web alias for the independent search-footprint opt-in.
import { setAgentSearchFootprintMemoryConsent } from "@/lib/agent-search-footprint-memory-consent"
// @ts-expect-error Worker Vitest supplies the Web alias for atomic Session consent snapshots.
import { sessionSnapshotFields, withAgentSearchFootprintSessionSnapshot } from "@/lib/agent-search-footprint-session-snapshot"
// @ts-expect-error Worker Vitest supplies the Web alias for the real event fact-store writer.
import { appendAgentEventWithOutboxInTransaction } from "@/lib/agent/session/fact-store"
// @ts-expect-error Worker Vitest supplies the Web alias for the owner-fenced Session exit helper.
import { advanceRootTaskHistorySessionExitGeneration, lockRootTaskHistorySessionExit } from "@/lib/agent/control-plane/commands/root-task-history-session-invalidation"
import { ROOT_TASK_HISTORY_SESSION_AUTHORIZATION_EVENT_TYPE, withRootTaskHistorySessionAuthorization,
  type AuthorizedRootTaskHistoryWork } from "./root-task-history-session-memory.js"
import { createPgInputClaimStore, createPgInputClaimTransaction } from "./input-claim-store.js"
import { StepContextBuilder } from "./step-context-builder.js"
import { readRootTaskHistorySteerEvidence } from "./root-task-history-steer-evidence.js"
import { executionOwnerFence, type TurnExecutionOwnerFence } from "../execution-owner.js"
import { createPgTurnEngineStore } from "../turns/turn-engine-store.js"
import { commitTurnTerminal } from "../turns/turn-engine-terminal-commit.js"
import { toRepositoryJson } from "../turns/turn-engine-output.js"
import { releaseTurnLease, type TurnLease } from "../turns/lease.js"
import { processRootTaskHistoryExplicitOwnerBuildJob } from "../../queue/root-task-history-explicit-owner-build-processor.js"
import {
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_INTENT_TOPIC,
  readRootTaskHistoryEligibleOwnerBuildIntent,
} from "../../queue/root-task-history-eligible-owner-build-intent.js"
import {
  inspectRootTaskHistoryEligibleOwnerBuildDelivery,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_NAME,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME,
  ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE,
  type RootTaskHistoryEligibleOwnerBuildJobBinding,
  type RootTaskHistoryOwnerBuildDelivery,
} from "../../queue/root-task-history-eligible-owner-build-job.js"
import { ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3 } from "../../queue/root-task-history-eligible-owner-build-job-wire.js"
import { acquireRootTaskHistoryChronologyLock, appendRootTaskHistoryChronologyWitness, readRootTaskHistoryChronologyWitness,
  type RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import { backfillRootTerminalChronologyLocatorPage } from "./root-task-history-chronology-locator-backfill.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, updateRootObjectiveHistoryProjection } from "./objective-history-projection.js"
import { bumpRootTaskHistoryEligibleSourceGeneration } from "./root-task-history-eligible-generation.js"
import { readRootTaskHistoryEligibleCoverageCheckpoint } from "./root-task-history-eligible-coverage-checkpoint.js"
import { runRootTaskHistoryEligibleCoverageStep } from "./root-task-history-eligible-coverage-step.js"
import { runRootTaskHistoryEligibleVerifierStep } from "./root-task-history-eligible-verifier-step.js"
import { issueRootTaskHistoryEligibleCoverageCertificate } from "./root-task-history-eligible-coverage-certificate.js"
import { readRootTaskHistoryCertifiedCandidates } from "./root-task-history-certified-candidates.js"
import { ROOT_TASK_HISTORY_OBJECTIVE_SNAPSHOT_EVENT_TYPE } from "./root-task-history-objective-snapshot.js"
import { createRootTaskHistoryObjectiveSnapshotIdentity, readRootTaskHistoryObjectiveSnapshotPayload,
  rootTaskHistoryObjectiveSnapshotKey } from "./root-task-history-objective-snapshot-codec.js"
import { matchesAgentOutboxIdentity } from "../outbox-identity.js"
import { readRootTaskHistoryFence, type RootTaskHistoryFenceInput } from "./root-task-history-fence.js"
import { readRootTaskHistoryCandidates } from "./root-task-history-source-store.js"
import { parseTaskGraphSnapshot, TASK_GRAPH_SNAPSHOT_VERSION, taskGraphFingerprint, taskGraphItemId, taskGraphProposalKey, taskGraphState } from "../subagents/task-graph-snapshot.js"
import { writePlanReceipt } from "../subagents/task-graph-pg-events.js"
import { persistGraphTransition, prepareGraphTransition } from "../subagents/task-graph-pg-lifecycle.js"
import { buildCanonicalRootTaskHistoryContext } from "../canonical-turn-root-task-history.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { createPgTaskGraphCommandPort } from "../subagents/pg-task-graph-command-port.js"
import { TASK_GRAPH_TEMPLATES } from "../subagents/task-graph-templates.js"
import { PgSubagentTaskStore } from "../subagents/pg-store.js"
import { createPgRootTaskStore } from "../subagents/root-task-store.js"
import { createObservedEvidenceIndex } from "../subagents/child-evidence.js"
import { parseAndBindStructuredResultOutcome } from "../subagents/child-structured-result-outcome.js"
import { createPgDirectRootTaskHistoryStore } from "./root-task-history-direct-store.js"
import { buildCognitiveActionAgenda } from "../turns/cognitive-action-agenda.js"
import { buildCognitiveAgendaReceipt, COGNITIVE_AGENDA_EVENT_TYPE } from "../turns/cognitive-agenda-receipt.js"
import { STEERING_RECONCILIATION_EVENT_TYPE, parseSteeringReconciliationReceipt } from "../subagents/steering-reconciliation-contract.js"
import type { TaskGraphReadScope, TaskGraphScheduleInput } from "../subagents/task-graph-command-port.js"
import type { SteeringReconciliationOperation } from "../subagents/steering-reconciliation-contract.js"
import type { StepContext } from "./step-context-builder.js"
import type { CanonicalTurnRuntimeOptions } from "../canonical-turn-runtime.js"
import type { RuntimeToolDefinition, ToolCallRequest, ToolRouterContext } from "../tools/types.js"
import { createCanonicalExecutionProjection } from "../canonical-execution-projection.js"
import { createCanonicalSessionProjection } from "../canonical-session-projection.js"
import { EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION } from "./root-task-history-origin.js"

type WebPrisma = {
  $connect(): Promise<void>; $disconnect(): Promise<void>
  $transaction<T>(work: (tx: unknown) => Promise<T>): Promise<T>
  user: { create(args: { data: { id: string; email: string } }): Promise<unknown> }
}
type SessionExitTransaction = Parameters<typeof lockRootTaskHistorySessionExit>[0] & {
  agentSession: { deleteMany(args: { where: { id: string; userId: string; status: string; source: string } }): Promise<{ count: number }> }
}
const webRequire = createRequire(new URL("../../../../web/package.json", import.meta.url))
const PrismaClient = (webRequire("@prisma/client") as {
  PrismaClient: new (options: { datasources: { db: { url: string } } }) => WebPrisma
}).PrismaClient
const DATABASE_NAME = "applymate_agent_brain_ci"
const PROTECTED_REDIS_URL = "redis://127.0.0.1:6379/15"
const WAIT_TIMEOUT_MS = 8_000
const BLOCKING_PROOF_TIMEOUT_MS = 3_500
const ACCEPTANCE_APPLICATION = `history-consent-accept-${randomUUID()}`
const EXPLICIT_OBJECTIVE_TERMINAL_OPTIONS = Object.freeze({ persistTerminalLocator: true, maintainEligibleDirectory: true,
  maintainExplicitObjectiveDirectory: true, refreshExplicitObjectiveBuild: true } as const)
const EXPLICIT_BOOTSTRAP_CONTINUATION_TOPIC = "agent.root-task-history.owner-build.bootstrap-continuation.v1"

function disposableUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!value) {
    if (process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true") throw new Error("History consent tests require disposable PostgreSQL")
    return null
  }
  const url = new URL(value)
  if (process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true" || url.protocol !== "postgresql:"
    || url.hostname !== "127.0.0.1" || url.port !== "5432" || url.username !== "postgres" || url.password !== "postgres"
    || url.pathname !== `/${DATABASE_NAME}` || url.search || url.hash) throw new Error("History consent tests require the dedicated loopback disposable URL")
  return value
}

const databaseUrl = disposableUrl(), describePg = databaseUrl ? describe : describe.skip
const protectedPgRedis = process.env.CI === "true" && process.env.GITHUB_ACTIONS === "true"
  && process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE === "true"
const itProtectedPgRedis = protectedPgRedis ? it : it.skip
const suffix = randomUUID(), prismaApplication = `history-consent-web-${suffix}`, workerApplication = `history-consent-worker-${suffix}`
let prisma: WebPrisma | undefined, pool: Pool | undefined
const users = new Set<string>(), sessions = new Set<string>()
type Fixture = { userId: string; sessionId: string; turnId: string; rootTaskId: string; stepId: string; lease: TurnLease }
type CertifiedCandidateRead = Awaited<ReturnType<typeof readRootTaskHistoryCertifiedCandidates>>
type CertifiedLockContentionResult = Readonly<{
  beforeTimeout: string | undefined
  afterTimeout: string | undefined
  transactionValue: number | undefined
  unavailable: CertifiedCandidateRead
  recovered: CertifiedCandidateRead
  elapsedMs: number
}>

function workerInput(fixture: Fixture) {
  return { scope: { userId: fixture.userId }, lease: fixture.lease, rootTaskId: fixture.rootTaskId,
    rootAttemptCount: 1, stepId: fixture.stepId, environmentGateEnabled: true }
}

async function withContextTransaction<T>(fixture: Fixture, work: AuthorizedRootTaskHistoryWork<T>) {
  const client = await pool!.connect()
  let committed = false
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED")
    const result = await withRootTaskHistorySessionAuthorization(client, workerInput(fixture), work)
    await client.query("COMMIT")
    committed = true
    return result
  } catch (error: unknown) {
    if (!committed) await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { client.release() }
}

async function createUser(): Promise<string> {
  const id = `history-consent-user-${randomUUID()}`
  users.add(id)
  await prisma!.user.create({ data: { id, email: `${id}@example.invalid` } })
  return id
}

async function createSession(userId: string): Promise<string> {
  const id = `history-consent-session-${randomUUID()}`
  sessions.add(id)
  await pool!.query(`INSERT INTO "agent_sessions" ("id","userId","goal","status","source","eventSequence","updatedAt")
    VALUES ($1,$2,'History consent integration','running','test',0,CURRENT_TIMESTAMP)`, [id, userId])
  return id
}

async function createTurn(userId: string, sessionId: string, writerPool: Pick<Pool, "query"> = pool!): Promise<Fixture> {
  const now = new Date(), expires = new Date(now.getTime() + 300_000), turnId = `history-consent-turn-${randomUUID()}`
  const rootTaskId = `history-consent-root-${randomUUID()}`, stepId = `history-consent-step-${randomUUID()}`
  const ownerId = `history-consent-owner-${randomUUID()}`
  await writerPool.query(`INSERT INTO "agent_turns" ("id","sessionId","userId","status","source","input","modelProfileSnapshot",
    "toolPolicySnapshot","budgetSnapshot","rootTaskId","leaseOwnerId","leaseExpiresAt","leaseStartedAt","leaseVersion","updatedAt")
    VALUES ($1,$2,$3,'in_progress','user',$4::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,$5,$6,$7,$8,1,$8)`,
  [turnId, sessionId, userId, JSON.stringify({ goal: "History consent integration" }), rootTaskId, ownerId, expires, now])
  await writerPool.query(`INSERT INTO "sub_agent_tasks" ("id","sessionId","turnId","rootTaskId","parentTaskId","path","depth","role","taskType","status","goal",
    "constraints","successCriteria","allowedActions","context","expectedOutputSchema","attemptCount","maxAttempts","leaseOwner","leaseExpiresAt","updatedAt")
    VALUES ($1,$2,$3,$1,NULL,$4,0,'orchestrator','root','running','History consent integration','[]'::jsonb,'[]'::jsonb,'[]'::jsonb,'{}'::jsonb,'{}'::jsonb,1,2,$5,$6,$7)`,
  [rootTaskId, sessionId, turnId, `/${rootTaskId}`, ownerId, expires, now])
  await writerPool.query(`INSERT INTO "agent_steps" ("id","sessionId","turnId","taskId","ordinal","attempt","status","inputThroughSequence","consumedInputIds","modelProfileSnapshot")
    VALUES ($1,$2,$3,$4,1,1,'streaming',0,'[]'::jsonb,'{}'::jsonb)`, [stepId, sessionId, turnId, rootTaskId])
  return { userId, sessionId, turnId, rootTaskId, stepId, lease: {
    userId, sessionId, turnId, ownerId, leaseVersion: 1, leaseStartedAt: now, leaseExpiresAt: expires,
  } }
}

async function createQueuedHistoryTurn(userId: string, sessionId: string): Promise<Fixture> {
  const turnId = `history-maintenance-turn-${randomUUID()}`, rootTaskId = `root-${turnId}`
  const stepId = `history-maintenance-step-${randomUUID()}`, now = new Date()
  const ownerId = `history-maintenance-owner-${randomUUID()}`, expires = new Date(now.getTime() + 300_000)
  await pool!.query(`INSERT INTO "agent_turns" ("id","sessionId","userId","status","source","input","modelProfileSnapshot",
    "toolPolicySnapshot","budgetSnapshot","rootTaskId","updatedAt")
    VALUES ($1,$2,$3,'queued','user',$4::jsonb,$5::jsonb,$6::jsonb,$7::jsonb,$8,$9)`,
  [turnId, sessionId, userId, JSON.stringify({ goal: "Find roles matching the candidate's engineering experience" }),
    JSON.stringify({ provider: "fixture", model: "fixture" }), JSON.stringify({ capabilities: ["read"], role: "orchestrator" }),
    JSON.stringify({ limits: { maxSteps: 1, maxToolCalls: 4 } }), rootTaskId, now])
  await pool!.query(`INSERT INTO "sub_agent_tasks" ("id","sessionId","turnId","rootTaskId","parentTaskId","path","depth","role","taskType","status","goal",
    "constraints","successCriteria","allowedActions","context","expectedOutputSchema","modelProfileSnapshot","toolPolicySnapshot","budgetSnapshot",
    "attemptCount","maxAttempts","updatedAt")
    VALUES ($1,$2,$3,$1,NULL,$4,0,'orchestrator','root','queued',$5,'[]'::jsonb,'[]'::jsonb,'["jobs.search"]'::jsonb,
      '{}'::jsonb,'{}'::jsonb,$6::jsonb,$7::jsonb,$8::jsonb,1,1,$9)`,
  [rootTaskId, sessionId, turnId, `/${rootTaskId}`, "Find roles matching the candidate's engineering experience",
    JSON.stringify({ provider: "fixture", model: "fixture" }), JSON.stringify({ capabilities: ["read"], role: "orchestrator" }),
    JSON.stringify({ limits: { maxSteps: 1, maxToolCalls: 4 } }), now])
  const fixture: Fixture = { userId, sessionId, turnId, rootTaskId, stepId, lease: {
    userId, sessionId, turnId, ownerId, leaseVersion: 0, leaseStartedAt: now, leaseExpiresAt: expires,
  } }
  await addCanonicalTaskGraph(fixture, true)
  await setMatchingHistoryObjective(fixture)
  return fixture
}

async function addCanonicalTaskGraph(fixture: Fixture, persistProposal = false): Promise<void> {
  const childTaskId = `${fixture.rootTaskId}-history-source`
  const proposal = { expectedRevision: 0, nodes: [{ key: "history-source", templateId: "analyst",
    goal: "Preserve the historical source task", successCriteria: ["The historical task identity remains bound"], dependsOn: [] }] }
  const snapshot = parseTaskGraphSnapshot({ schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [{
    key: "history-source", templateId: "analyst", goal: "Preserve the historical source task",
    successCriteria: ["The historical task identity remains bound"], dependsOn: [], depth: 1, taskId: childTaskId,
  }] })
  if (!persistProposal) {
    await pool!.query(`INSERT INTO "sub_agent_tasks" ("id","sessionId","turnId","rootTaskId","parentTaskId","path","depth","role","taskType",
      "status","goal","constraints","successCriteria","allowedActions","context","expectedOutputSchema","result","modelProfileSnapshot",
      "toolPolicySnapshot","budgetSnapshot","attemptCount","maxAttempts","completedAt","updatedAt")
      VALUES ($1,$2,$3,$4,$4,$5,1,'analyst','job_analysis','completed',$6,'[]'::jsonb,$7::jsonb,'[]'::jsonb,
        '{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,1,1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    [childTaskId, fixture.sessionId, fixture.turnId, fixture.rootTaskId, `/${fixture.rootTaskId}/history-source`,
      "Preserve the historical source task", JSON.stringify(["The historical task identity remains bound"])])
    await pool!.query(`INSERT INTO "agent_items" ("id","sessionId","turnId","taskId","type","status","revision","content","startedAt","completedAt","updatedAt")
      VALUES ($1,$2,$3,$4,'task_graph','completed',1,$5::jsonb,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    [taskGraphItemId(fixture.rootTaskId), fixture.sessionId, fixture.turnId, fixture.rootTaskId, JSON.stringify(snapshot)])
    return
  }

  const client = await pool!.connect()
  const now = new Date()
  try {
    await client.query("BEGIN")
    await client.query("SELECT set_config('app.user_id',$1,true)", [fixture.userId])
    await client.query(`INSERT INTO "sub_agent_tasks" ("id","sessionId","turnId","rootTaskId","parentTaskId","path","depth","role","taskType",
      "status","goal","constraints","successCriteria","allowedActions","context","expectedOutputSchema","modelProfileSnapshot",
      "toolPolicySnapshot","budgetSnapshot","attemptCount","maxAttempts","updatedAt")
      VALUES ($1,$2,$3,$4,$4,$5,1,'analyst','job_analysis','queued',$6,'[]'::jsonb,$7::jsonb,'[]'::jsonb,
        '{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,0,1,$8)`,
    [childTaskId, fixture.sessionId, fixture.turnId, fixture.rootTaskId, `/${fixture.rootTaskId}/history-source`,
      "Preserve the historical source task", JSON.stringify(["The historical task identity remains bound"]), now])
    const queuedState = taskGraphState(snapshot, 1, new Map([[childTaskId, { status: "queued" as const, failureReason: null }]]), [])
    await writePlanReceipt(client, {
      scope: { userId: fixture.userId, sessionId: fixture.sessionId, turnId: fixture.turnId,
        rootTaskId: fixture.rootTaskId, parentTaskId: fixture.rootTaskId },
      state: queuedState, snapshot, expectedRevision: 0, now, idempotencyKey: taskGraphProposalKey(fixture.rootTaskId, 0),
      fingerprint: taskGraphFingerprint(proposal),
      receipt: { status: "accepted", revision: 1, nodes: [{ key: "history-source", taskId: childTaskId, status: "queued" }], readyTaskIds: [childTaskId] },
    })
    const start = await prepareGraphTransition(client, {
      taskId: childTaskId, sessionId: fixture.sessionId, type: "task.started", attemptCount: 1,
    })
    if (!start || "blocked" in start) throw new Error("Canonical history graph child could not be started")
    const childOwner = `${fixture.lease.ownerId}-history-source`
    const startedChild = await client.query(`UPDATE "sub_agent_tasks" AS task SET "status"='running', "attemptCount"=1,
        "leaseOwner"=$6, "leaseExpiresAt"=$7, "startedAt"=$8, "updatedAt"=$8
      WHERE task."id"=$1 AND task."sessionId"=$2 AND task."turnId"=$3 AND task."rootTaskId"=$4
        AND task."parentTaskId"=$4 AND task."status"='queued' AND task."attemptCount"=0
        AND EXISTS (SELECT 1 FROM "agent_sessions" AS session WHERE session."id"=$2 AND session."userId"=$5)` ,
    [childTaskId, fixture.sessionId, fixture.turnId, fixture.rootTaskId, fixture.userId, childOwner, fixture.lease.leaseExpiresAt, now])
    if (startedChild.rowCount !== 1) throw new Error("Canonical history graph child start lost its owner scope")
    await persistGraphTransition(client, start, now)
    const completion = await prepareGraphTransition(client, {
      taskId: childTaskId, sessionId: fixture.sessionId, type: "task.completed", attemptCount: 1,
    })
    if (!completion || "blocked" in completion) throw new Error("Canonical history graph child could not be completed")
    const completedChild = await client.query(`UPDATE "sub_agent_tasks" AS task SET "status"='completed', "result"='{}'::jsonb,
        "leaseOwner"=NULL, "leaseExpiresAt"=NULL, "completedAt"=$7, "updatedAt"=$7
      WHERE task."id"=$1 AND task."sessionId"=$2 AND task."turnId"=$3 AND task."rootTaskId"=$4
        AND task."parentTaskId"=$4 AND task."status"='running' AND task."attemptCount"=1 AND task."leaseOwner"=$5
        AND EXISTS (SELECT 1 FROM "agent_sessions" AS session WHERE session."id"=$2 AND session."userId"=$6)` ,
    [childTaskId, fixture.sessionId, fixture.turnId, fixture.rootTaskId, childOwner, fixture.userId, now])
    if (completedChild.rowCount !== 1) throw new Error("Canonical history graph child completion lost its owner scope")
    await persistGraphTransition(client, completion, now)
    await client.query("COMMIT")
  } catch (error: unknown) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { client.release() }
}

async function setConsent(userId: string, enabled: boolean, expectedVersion: number) {
  const result = await setAgentTaskHistoryMemoryConsent(userId, { enabled, expectedVersion },
    prisma as unknown as Parameters<typeof setAgentTaskHistoryMemoryConsent>[2])
  if (result.kind !== "updated") throw new Error(`Consent mutation was ${result.kind}`)
  return result.consent
}

async function setSearchConsent(userId: string, enabled: boolean, expectedVersion: number) {
  const result = await setAgentSearchFootprintMemoryConsent(userId, { enabled, expectedVersion },
    prisma as unknown as Parameters<typeof setAgentSearchFootprintMemoryConsent>[2])
  if (result.kind !== "updated") throw new Error(`Search footprint consent mutation was ${result.kind}`)
  return result.consent
}

async function setSearchSnapshot(userId: string, sessionId: string, enabled: boolean, version: number) {
  await pool!.query(`UPDATE "agent_sessions" SET "searchFootprintMemoryEnabledAtCreation"=$1,
    "searchFootprintMemoryConsentVersionAtCreation"=$2 WHERE "id"=$3 AND "userId"=$4`, [enabled, version, sessionId, userId])
}

async function waitForAdvisoryWait(application: string): Promise<void> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS
  while (Date.now() < deadline) {
    const result = await pool!.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM pg_stat_activity
      WHERE application_name=$1 AND wait_event_type='Lock' AND wait_event='advisory'
        AND query LIKE '%pg_advisory_xact_lock%'`, [application])
    if (Number(result.rows[0]?.count) > 0) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`Timed out waiting for ${application} on the history consent advisory lock`)
}

async function waitForBlockedBy(application: string, blockerPid: number, timeoutMs = WAIT_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = await pool!.query<{ blocked: boolean }>(`SELECT EXISTS (
      SELECT 1 FROM pg_stat_activity AS waiter WHERE waiter.application_name=$1 AND waiter.wait_event_type='Lock'
        AND $2::int = ANY(pg_blocking_pids(waiter.pid))) AS blocked`, [application, blockerPid])
    if (result.rows[0]?.blocked) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`Timed out waiting for ${application} behind context transaction ${blockerPid}`)
}

async function acceptSteer(fixture: Fixture, id: string, text: string): Promise<bigint> {
  const client = await pool!.connect(), messageId = `${id}-message`
  try {
    await client.query("BEGIN")
    await client.query("SELECT set_config($1,$2,true)", ["application_name", ACCEPTANCE_APPLICATION])
    await client.query("SELECT set_config($1,$2,true)", ["app.user_id", fixture.userId])
    await client.query(`SELECT "id" FROM "agent_sessions" WHERE "id"=$1 AND "userId"=$2
      AND "status" NOT IN ('aborted','archived') FOR UPDATE`, [fixture.sessionId, fixture.userId])
    const itemId = randomUUID(), eventId = randomUUID(), parts = [{ type: "text", text }]
    const disposition = "steered", source = "user"
    const payload = { inputId: id, clientMessageId: messageId, delivery: "steer", disposition, source }
    const routing = { sessionId: fixture.sessionId, turnId: fixture.turnId, itemId, taskId: null,
      actor: "user" as const, correlationId: fixture.turnId, causationId: null, outboxTopic: "agent.session.event" as const }
    const safePayload = redactAgentEvent({ type: "input.accepted", body: "", data: payload, routing }).data
    if (!safePayload || Array.isArray(safePayload) || typeof safePayload !== "object") throw new Error("Accepted steer sanitizer rejected its canonical fixture")
    const itemContent = { clientMessageId: messageId, disposition, parts, source: "user" }
    await client.query(`INSERT INTO "agent_items" ("id","sessionId","turnId","type","status","phase","revision","content","startedAt","completedAt","updatedAt")
      VALUES ($1,$2,$3,'user_message','completed','commentary',0,$4::jsonb,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    [itemId, fixture.sessionId, fixture.turnId, JSON.stringify(itemContent)])
    const sequence = (await client.query<{ eventSequence: string | bigint }>(`UPDATE "agent_sessions" SET "eventSequence"="eventSequence"+1
      WHERE "id"=$1 AND "userId"=$2 RETURNING "eventSequence"`, [fixture.sessionId, fixture.userId])).rows[0]?.eventSequence
    if (sequence === undefined) throw new Error("Could not allocate accepted steer sequence")
    await client.query(`INSERT INTO "agent_events" ("id","sessionId","turnId","itemId","taskId","sequence","type","actor","correlationId","causationId","idempotencyKey","payload")
      VALUES ($1,$2,$3,$4,NULL,$5,'input.accepted','user',$3,NULL,$6,$7::jsonb)`,
    [eventId, fixture.sessionId, fixture.turnId, itemId, sequence, `agent-command:${messageId}`, JSON.stringify(safePayload)])
    await client.query(`INSERT INTO "agent_inputs" ("id","sessionId","targetTurnId","userId","clientMessageId","delivery","status","content","acceptedSequence")
      VALUES ($1,$2,$3,$4,$5,'steer','accepted',$6::jsonb,$7)`,
    [id, fixture.sessionId, fixture.turnId, fixture.userId, messageId, JSON.stringify(parts), sequence])
    await client.query("COMMIT")
    return BigInt(sequence)
  } catch (error: unknown) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { client.release() }
}

type SanitizedSteer = { inputId: string; itemId: string; eventId: string; sequence: bigint; expectedPayload: unknown; clientMessageId: string }
type ProducerTransaction = {
  agentItem: { create(args: { data: unknown }): Promise<unknown> }
  agentInput: { create(args: { data: unknown }): Promise<unknown> }
}

async function acceptSteerThroughEventProducer(fixture: Fixture, inputId: string, clientMessageId: string, text: string): Promise<SanitizedSteer> {
  const itemId = randomUUID(), parts = [{ type: "text", text }]
  const disposition = "steered", source = "user", payload = { inputId, clientMessageId, delivery: "steer", source, disposition }
  const routing = { sessionId: fixture.sessionId, turnId: fixture.turnId, itemId, taskId: null,
    actor: "user" as const, correlationId: fixture.turnId, causationId: null, outboxTopic: "agent.session.event" as const }
  const expectedPayload = redactAgentEvent({ type: "input.accepted", body: "", data: payload, routing }).data
  if (!expectedPayload || Array.isArray(expectedPayload) || typeof expectedPayload !== "object") throw new Error("Accepted steer sanitizer rejected its canonical fixture")
  const itemContent = { parts, clientMessageId, source, disposition }
  return prisma!.$transaction(async rawTransaction => {
    const tx = rawTransaction as ProducerTransaction
    await tx.agentItem.create({ data: { id: itemId, sessionId: fixture.sessionId, turnId: fixture.turnId, type: "user_message",
      status: "completed", phase: "commentary", revision: 0, content: itemContent, startedAt: new Date(), completedAt: new Date() } })
    const written = await appendAgentEventWithOutboxInTransaction(
      rawTransaction as Parameters<typeof appendAgentEventWithOutboxInTransaction>[0],
      { ...routing, type: "input.accepted", idempotencyKey: `agent-command:${clientMessageId}`,
        payload: payload as Parameters<typeof appendAgentEventWithOutboxInTransaction>[1]["payload"] },
    )
    if (written.duplicate) throw new Error("Accepted steer producer unexpectedly replayed a fixture event")
    await tx.agentInput.create({ data: { id: inputId, sessionId: fixture.sessionId, targetTurnId: fixture.turnId,
      userId: fixture.userId, clientMessageId, delivery: "steer", status: "accepted", content: parts, acceptedSequence: written.event.sequence } })
    return { inputId, itemId, eventId: written.event.id, sequence: written.event.sequence, expectedPayload, clientMessageId }
  })
}

async function readSteerEvidence(fixture: Fixture) {
  const client = await pool!.connect()
  try {
    await client.query("BEGIN")
    const evidence = await readRootTaskHistorySteerEvidence(client, { userId: fixture.userId }, {
      sessionId: fixture.sessionId, turnId: fixture.turnId, stepId: fixture.stepId,
      lease: { ownerId: fixture.lease.ownerId, leaseVersion: fixture.lease.leaseVersion, now: new Date() },
    })
    await client.query("COMMIT")
    return evidence
  } catch (error: unknown) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { client.release() }
}

async function setAcceptedEventInputId(eventId: string, inputId: string): Promise<void> {
  await pool!.query(`UPDATE "agent_events" SET "payload"=jsonb_set("payload",'{inputId}',to_jsonb($1::text)) WHERE "id"=$2`, [inputId, eventId])
  const outbox = await pool!.query(`UPDATE "agent_outbox" SET "payload"=jsonb_set("payload",'{payload,inputId}',to_jsonb($1::text))
    WHERE "idempotencyKey"='agent-event:' || $2`, [inputId, eventId])
  if (outbox.rowCount !== 1) throw new Error("Accepted event outbox projection was not unique")
}

async function buildAndClassifyContext(client: PoolClient, fixture: Fixture, historyReadAllowed: boolean) {
  const scope = { userId: fixture.userId }, now = new Date()
  const builder = new StepContextBuilder(createPgInputClaimStore(pool!, scope))
  const context = await builder.buildInTransaction(createPgInputClaimTransaction(client, scope), {
    scope, sessionId: fixture.sessionId, turnId: fixture.turnId, stepId: fixture.stepId,
    snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] },
    lease: { ownerId: fixture.lease.ownerId, leaseVersion: fixture.lease.leaseVersion, now }, now,
  })
  const steerEvidence = await readRootTaskHistorySteerEvidence(client, scope, {
    sessionId: fixture.sessionId, turnId: fixture.turnId, stepId: fixture.stepId,
    lease: { ownerId: fixture.lease.ownerId, leaseVersion: fixture.lease.leaseVersion, now },
  })
  return { context, steerEvidence, crossSessionReadAllowed: historyReadAllowed && steerEvidence.kind === "no_accepted_steer" }
}

async function createNextStep(fixture: Fixture): Promise<Fixture> {
  const stepId = `history-consent-step-${randomUUID()}`
  await pool!.query(`INSERT INTO "agent_steps" ("id","sessionId","turnId","taskId","ordinal","attempt","status","inputThroughSequence","consumedInputIds","modelProfileSnapshot")
    VALUES ($1,$2,$3,$4,2,1,'streaming',0,'[]'::jsonb,'{}'::jsonb)`, [stepId, fixture.sessionId, fixture.turnId, fixture.rootTaskId])
  return { ...fixture, stepId }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

type PgGate = {
  sessionId: string
  point: "after_begin" | "before_commit"
  reached: ReturnType<typeof deferred<void>>
  resume: ReturnType<typeof deferred<void>>
  backendIdentity?: ReturnType<typeof deferred<{ pid: number; applicationName: string }>>
  rollbackOnCommit?: boolean
  inspection?: ReturnType<typeof deferred<{ events: string; outboxes: string; eventSequence: string } | undefined>>
}

function testPool(applicationName: string, gate?: PgGate): Pick<Pool, "connect"> {
  return {
    async connect() {
      const client = await pool!.connect()
      await client.query("SELECT set_config('application_name',$1,false)", [applicationName])
      let gated = false
      const query = (...args: Parameters<PoolClient["query"]>) => {
        const sql = typeof args[0] === "string" ? args[0] : ""
        if (!gate || gated || !(gate.point === "after_begin" ? sql.startsWith("BEGIN") : sql === "COMMIT")) {
          return client.query(...args)
        }
        gated = true
        if (gate.point === "after_begin") return (async () => {
          const result = await client.query(...args)
          gate.reached.resolve()
          await gate.resume.promise
          return result
        })()
        return (async () => {
          if (gate.rollbackOnCommit) {
            const state = await client.query<{ events: string; outboxes: string; eventSequence: string }>(`SELECT
              (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "type"='agent.plan.root_task_history_chronology_witness'
                AND "payload"->>'boundary'='root_terminal') AS events,
              (SELECT COUNT(*)::text FROM "agent_outbox" WHERE "aggregateId"=$1 AND "topic"='agent.events'
                AND "payload"->'payload'->>'boundary'='root_terminal') AS outboxes,
              (SELECT "eventSequence"::text FROM "agent_sessions" WHERE "id"=$1) AS "eventSequence"`, [gate.sessionId])
            gate.inspection?.resolve(state.rows[0])
            await client.query("ROLLBACK")
            gate.reached.resolve()
            throw new Error("intentional chronology transaction rollback")
          }
          const backendResult = await client.query<{ pid: number; applicationName: string }>(`SELECT pg_backend_pid()::int AS pid,
            current_setting('application_name') AS "applicationName"`)
          const backend = backendResult.rows[0]
          gate.backendIdentity?.resolve({ pid: Number(backend?.pid), applicationName: String(backend?.applicationName ?? "") })
          gate.reached.resolve()
          await gate.resume.promise
          return client.query(...args)
        })()
      }
      return new Proxy(client, {
        get(target, property) {
          if (property === "query") return query
          const value: unknown = Reflect.get(target, property, target)
          return typeof value === "function" ? value.bind(target) : value
        },
      })
    },
  }
}

function turnOwner(fixture: Fixture): TurnExecutionOwnerFence {
  const owner = executionOwnerFence({ kind: "turn", taskId: fixture.rootTaskId, lease: fixture.lease })
  if (owner.kind !== "turn") throw new Error("Expected a Turn execution owner")
  return owner
}

async function appendRootTurnStarted(fixture: Fixture, writerPool = testPool(workerApplication)) {
  const key = `turn:${fixture.turnId}:event:turn-started`
  return createPgTurnEngineStore(writerPool as never).appendEvent({
    owner: turnOwner(fixture), id: key, itemId: null, type: "turn.started", correlationId: fixture.turnId,
    causationId: null, idempotencyKey: key,
    payload: { goal: "History consent integration", taskId: fixture.rootTaskId, rootTaskId: fixture.rootTaskId },
  })
}

async function prepareCompletedStep(fixture: Fixture, writerPool = testPool(workerApplication)) {
  const store = createPgTurnEngineStore(writerPool as never), owner = turnOwner(fixture)
  const started = await appendRootTurnStarted(fixture, writerPool)
  const stepStartedKey = `turn:${fixture.turnId}:event:step-started:${fixture.stepId}`
  const stepStarted = await store.appendEvent({
    owner, id: stepStartedKey, itemId: null, type: "step.started", correlationId: fixture.stepId,
    causationId: started.id, idempotencyKey: stepStartedKey,
    payload: { stepId: fixture.stepId, ordinal: 1, taskId: fixture.rootTaskId },
  })
  const now = new Date()
  await store.updateStep({ owner, stepId: fixture.stepId, status: "completed", finishReason: "stop", errorCode: null,
    inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0, now })
  const stepCompletedKey = `turn:${fixture.turnId}:event:step-completed:${fixture.stepId}`
  await store.appendEvent({
    owner, id: stepCompletedKey, itemId: null, type: "step.completed", correlationId: fixture.stepId,
    causationId: stepStarted.id, idempotencyKey: stepCompletedKey,
    payload: { stepId: fixture.stepId, status: "completed", taskId: fixture.rootTaskId },
  })
  return { store, owner, now }
}

async function recordSuccessfulTerminal(fixture: Fixture, store: ReturnType<typeof createPgTurnEngineStore>, owner: ReturnType<typeof turnOwner>, now: Date) {
  const result = await store.recordFinalResponse({
    owner, response: JSON.stringify({ response: "Terminal history fixture" }), now,
    terminal: { stepId: fixture.stepId, finalItemId: `history-final-${fixture.turnId}`,
      finalContent: { text: "Terminal history fixture" }, stepCount: 1, toolCallCount: 0,
      usage: { inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0 } },
  })
  if (!result || result.status !== "completed") throw new Error("Root TaskGraph terminal writer did not complete")
  const terminal = result.events.find(event => event.type === "turn.completed")
  if (!terminal) throw new Error("Root TaskGraph terminal event is missing")
  return terminal.id
}

async function completeRootTurn(fixture: Fixture, writerPool = testPool(workerApplication)) {
  const { store, owner, now } = await prepareCompletedStep(fixture, writerPool)
  return { eventId: await recordSuccessfulTerminal(fixture, store, owner, now), store, owner, now }
}

async function commitIndexedRootHistory(fixture: Fixture) {
  const prepared = await prepareCompletedStep(fixture)
  const terminal = await commitTurnTerminal(pool!, {
    owner: prepared.owner, response: JSON.stringify({ response: "Terminal history fixture" }), now: prepared.now,
    stepId: fixture.stepId, finalItemId: `history-final-${fixture.turnId}`,
    finalContent: { text: "Terminal history fixture" }, stepCount: 1, toolCallCount: 0,
    usage: { inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0 },
  }, undefined, { persistTerminalLocator: true, persistEligibleCandidate: true })
  const terminalEvent = terminal.events.find(event => event.type === "turn.completed")
  if (!terminalEvent) throw new Error("Opted-in Worker terminal event is missing")
  return terminalEvent
}

async function readCrossSessionCandidates(fixture: Fixture) {
  const input: RootTaskHistoryFenceInput = {
    lease: fixture.lease, rootTaskId: fixture.rootTaskId, rootAttemptCount: 1, stepId: fixture.stepId,
    now: new Date(), crossSessionRootTaskHistoryEnabled: true,
  }
  const result = await withContextTransaction(fixture, async (client, _authorization, allowed) => {
    if (!allowed) throw new Error("Chronology fixture lacks history consent")
    const fence = await readRootTaskHistoryFence(client, input)
    if (!fence) throw new Error("Current Root TaskGraph history fence is missing")
    return { fence, candidates: await readRootTaskHistoryCandidates(client, input, fence) }
  })
  return result.workResult
}

async function readChronologyWitness(input: {
  userId: string; sessionId: string; turnId: string; rootTaskId: string
  boundary: "turn_start" | "root_terminal"; boundaryEventId: string
}) {
  const client = await pool!.connect()
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED")
    await client.query("SELECT set_config('app.user_id',$1,true)", [input.userId])
    const result = await readRootTaskHistoryChronologyWitness(client, input)
    await client.query("COMMIT")
    return result
  } catch (error: unknown) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { client.release() }
}

async function setMatchingHistoryObjective(fixture: Fixture): Promise<void> {
  const client = await pool!.connect()
  try {
    await client.query("BEGIN")
    await client.query("SELECT set_config('app.user_id',$1,true)", [fixture.userId])
    const updated = await client.query(`UPDATE "sub_agent_tasks" SET "successCriteria"=$2::jsonb
      WHERE "id"=$1 AND "sessionId"=$3 AND "turnId"=$4`,
    [fixture.rootTaskId, JSON.stringify(["Find roles matching the candidate's engineering experience"]), fixture.sessionId, fixture.turnId])
    if (updated.rowCount !== 1 || !await updateRootObjectiveHistoryProjection(client, {
      userId: fixture.userId, sessionId: fixture.sessionId, turnId: fixture.turnId, rootTaskId: fixture.rootTaskId,
    })) throw new Error("History fixture objective projection did not persist")
    await client.query("COMMIT")
  } catch (error: unknown) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { client.release() }
}

async function setExplicitObjectiveTurn(fixture: Fixture): Promise<void> {
  const updated = await pool!.query(`UPDATE "agent_turns" SET "executionMode"='canonical_task_graph', "input"=$1::jsonb
    WHERE "id"=$2 AND "sessionId"=$3 AND "userId"=$4 AND "rootTaskId"=$5`,
  [JSON.stringify({ goal: "History consent integration", intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }),
    fixture.turnId, fixture.sessionId, fixture.userId, fixture.rootTaskId])
  if (updated.rowCount !== 1) throw new Error("Explicit Objective Turn fixture did not persist")
}

async function appendExplicitObjectiveRootTurnStarted(fixture: Fixture) {
  const store = createPgTurnEngineStore(pool! as never, undefined, {
    terminalLocatorOptions: EXPLICIT_OBJECTIVE_TERMINAL_OPTIONS, objectiveHistoryBuildIntent: "explicit-v3",
  })
  const key = `turn:${fixture.turnId}:event:turn-started`
  return store.appendEvent({ owner: turnOwner(fixture), id: key, itemId: null, type: "turn.started",
    correlationId: fixture.turnId, causationId: null, idempotencyKey: key,
    payload: { goal: "History consent integration", taskId: fixture.rootTaskId, rootTaskId: fixture.rootTaskId } })
}

async function findExplicitOwnerBuildJobId(fixture: Fixture, kind: "bootstrap" | "advance", generation?: string): Promise<string> {
  const rows = await pool!.query<{ id: string }>(`SELECT intent."id" FROM "agent_outbox" AS intent
    JOIN "agent_sessions" AS session ON session."id"=intent."aggregateId"
    WHERE session."id"=$1 AND session."userId"=$2 AND intent."topic"=$3
      AND intent."payload"->>'sourceSessionId'=$1 AND intent."payload"->>'sourceTurnId'=$4
      AND intent."payload"->>'sourceRootTaskId'=$7 AND intent."payload"->>'kind'=$5
      AND ($6::text IS NULL OR intent."payload"->>'expectedSourceGeneration'=$6)
    ORDER BY intent."id" LIMIT 2`, [fixture.sessionId, fixture.userId,
    ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_INTENT_TOPIC, fixture.turnId, kind, generation ?? null, fixture.rootTaskId])
  if (rows.rowCount !== rows.rows.length || rows.rows.length !== 1
    || !rows.rows[0]?.id.startsWith("agent-outbox-root-task-history-eligible-owner-build-")) {
    throw new Error("Exact explicit Objective owner-build outbox identity is missing")
  }
  return rows.rows[0].id.slice("agent-outbox-".length)
}

async function readExplicitOwnerBuildBinding(fixture: Fixture, jobId: string): Promise<RootTaskHistoryEligibleOwnerBuildJobBinding> {
  const client = await pool!.connect()
  let committed = false
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY")
    const tenant = await client.query<{ owner: string }>("SELECT set_config('app.user_id',$1,true) AS owner", [fixture.userId])
    if (tenant.rowCount !== 1 || tenant.rows.length !== 1 || tenant.rows[0]?.owner !== fixture.userId) {
      throw new Error("Explicit Objective intent tenant readback is unavailable")
    }
    const intent = await readRootTaskHistoryEligibleOwnerBuildIntent(client, { userId: fixture.userId }, jobId)
    await client.query("COMMIT"); committed = true
    if (intent.status !== "exact" || intent.sessionId !== fixture.sessionId
      || intent.binding.data.schemaVersion !== ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3) {
      throw new Error("Exact explicit Objective owner-build intent readback is unavailable")
    }
    return intent.binding
  } catch (error: unknown) {
    if (!committed) await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { client.release() }
}

type ExplicitOwnerBuildDeliveryResult =
  | Readonly<{ kind: "processed"; result: Awaited<ReturnType<typeof processRootTaskHistoryExplicitOwnerBuildJob>> }>
  | Readonly<{ kind: "delayed" }>

async function deliverExplicitOwnerBuildIntent(fixture: Fixture, binding: RootTaskHistoryEligibleOwnerBuildJobBinding,
  attemptsStarted = 1): Promise<ExplicitOwnerBuildDeliveryResult> {
  const token = `history-owner-build-${randomUUID()}`
  const job = {
    id: binding.id, name: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_NAME,
    queueName: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME, data: binding.data,
    token, attemptsStarted, repeatJobKey: undefined,
    extendLock: async (received: string) => received === token ? 1 : 0,
    moveToDelayed: async () => undefined,
  } as unknown as RootTaskHistoryOwnerBuildDelivery
  const inspected = inspectRootTaskHistoryEligibleOwnerBuildDelivery(job, token, ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE)
  if (inspected.jobId !== binding.id || inspected.userId !== fixture.userId) {
    throw new Error("Explicit Objective owner-build delivery identity changed")
  }
  try {
    return { kind: "processed", result: await processRootTaskHistoryExplicitOwnerBuildJob(pool!, job, token,
      { sessionId: fixture.sessionId, binding }) }
  } catch (error: unknown) {
    if (error instanceof DelayedError) return { kind: "delayed" }
    throw error
  }
}

async function prepareExplicitObjectiveBuild(fixture: Fixture) {
  await addCanonicalTaskGraph(fixture)
  await setExplicitObjectiveTurn(fixture)
  await setMatchingHistoryObjective(fixture)
  await setConsent(fixture.userId, true, 0)
  const started = await appendExplicitObjectiveRootTurnStarted(fixture)
  const startWitness = await readChronologyWitness({ userId: fixture.userId, sessionId: fixture.sessionId,
    turnId: fixture.turnId, rootTaskId: fixture.rootTaskId, boundary: "turn_start", boundaryEventId: started.id })
  if (!startWitness) throw new Error("Native explicit Objective start witness is missing")
  const bootstrapJobId = await findExplicitOwnerBuildJobId(fixture, "bootstrap")
  const bootstrapBinding = await readExplicitOwnerBuildBinding(fixture, bootstrapJobId)
  const bootstrapped = await deliverExplicitOwnerBuildIntent(fixture, bootstrapBinding)
  if (bootstrapped.kind !== "processed" || bootstrapped.result.status !== "bootstrapped") {
    throw new Error("Native explicit Objective bootstrap did not commit")
  }
  const advanceBinding = await readExplicitOwnerBuildBinding(fixture, bootstrapped.result.successorJobId)
  if (advanceBinding.data.kind !== "advance" || advanceBinding.data.expectedSourceGeneration !== bootstrapped.result.sourceGeneration) {
    throw new Error("Native explicit Objective bootstrap continuation is not generation-bound")
  }
  return { started, startWitness, bootstrapBinding, bootstrapped: bootstrapped.result, advanceBinding }
}

async function explicitOwnerBuildOutbox(fixture: Fixture) {
  const rows = await pool!.query(`SELECT intent."id",intent."topic",intent."aggregateId",intent."idempotencyKey",intent."payload"
    FROM "agent_outbox" AS intent JOIN "agent_sessions" AS session ON session."id"=intent."aggregateId"
    WHERE session."id"=$1 AND session."userId"=$2 AND intent."topic"=ANY($3::text[])
    ORDER BY intent."id"`, [fixture.sessionId, fixture.userId,
    [ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_INTENT_TOPIC, EXPLICIT_BOOTSTRAP_CONTINUATION_TOPIC]])
  return rows.rows
}

async function explicitObjectiveDurableState(fixture: Fixture) {
  const result = await pool!.query(`SELECT
    (SELECT jsonb_build_object('generation',generation."generation"::text,'consentVersion',generation."consentVersion")
      FROM "agent_root_history_eligible_source_generations" AS generation
      WHERE generation."userId"=$1 AND generation."semanticsVersion"=$2) AS generation,
    (SELECT to_jsonb(checkpoint) FROM "agent_root_history_eligible_coverage_checkpoints" AS checkpoint
      WHERE checkpoint."userId"=$1 AND checkpoint."semanticsVersion"=$2) AS producer,
    (SELECT to_jsonb(checkpoint) FROM "agent_root_history_eligible_verifier_checkpoints" AS checkpoint
      WHERE checkpoint."userId"=$1 AND checkpoint."semanticsVersion"=$2) AS verifier,
    (SELECT to_jsonb(certificate) FROM "agent_root_history_eligible_coverage_certificates" AS certificate
      WHERE certificate."userId"=$1 AND certificate."semanticsVersion"=$2) AS certificate,
    COALESCE((SELECT jsonb_agg(to_jsonb(candidate) ORDER BY candidate."candidateId")
      FROM "agent_root_history_eligible_candidates" AS candidate
      WHERE candidate."userId"=$1 AND candidate."semanticsVersion"=$2 AND candidate."sessionId"=$3), '[]'::jsonb) AS candidates,
    COALESCE((SELECT jsonb_agg(to_jsonb(run) ORDER BY run."sourceGeneration",run."scopeKey",run."sessionId",
        run."oldestXid8",run."oldestTurnId" COLLATE "C",run."oldestTerminalEventId" COLLATE "C",run."oldestWitnessEventId" COLLATE "C")
      FROM "agent_root_history_session_runs" AS run
      WHERE run."userId"=$1 AND run."semanticsVersion"=$2 AND run."sessionId"=$3), '[]'::jsonb) AS runs,
    (SELECT jsonb_build_object('status',turn."status",'finalResponse',turn."finalResponse")
      FROM "agent_turns" AS turn WHERE turn."id"=$4 AND turn."sessionId"=$3 AND turn."userId"=$1) AS turn,
    (SELECT jsonb_build_object('status',root."status",'result',root."result")
      FROM "sub_agent_tasks" AS root WHERE root."id"=$5 AND root."sessionId"=$3 AND root."turnId"=$4) AS root,
    COALESCE((SELECT jsonb_agg(to_jsonb(event) ORDER BY event."sequence") FROM "agent_events" AS event
      WHERE event."sessionId"=$3 AND event."turnId"=$4), '[]'::jsonb) AS events,
    COALESCE((SELECT jsonb_agg(to_jsonb(box) ORDER BY box."id") FROM "agent_outbox" AS box
      WHERE box."aggregateId"=$3 AND box."topic"='agent.events'), '[]'::jsonb) AS eventOutbox`,
  [fixture.userId, EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION, fixture.sessionId, fixture.turnId, fixture.rootTaskId])
  return result.rows[0]
}

async function prepareExplicitObjectiveTerminalInput(fixture: Fixture) {
  const prepared = await prepareCompletedStep(fixture)
  return {
    owner: prepared.owner, response: JSON.stringify({ response: "Terminal history fixture" }), now: prepared.now,
    stepId: fixture.stepId, finalItemId: `history-final-${fixture.turnId}`,
    finalContent: { text: "Terminal history fixture" }, stepCount: 1, toolCallCount: 0,
    usage: { inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0 },
  }
}

function failExplicitOwnerBuildIntentInsert(base: Pick<Pool, "connect">): Pick<Pool, "connect"> {
  return { async connect() {
    const client = await base.connect()
    const query = (...args: Parameters<PoolClient["query"]>) => {
      const sql = typeof args[0] === "string" ? args[0] : ""
      const values = Array.isArray(args[1]) ? args[1] : []
      if (sql.startsWith('INSERT INTO "agent_outbox"') && values[1] === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_INTENT_TOPIC) {
        throw new Error("fixture_explicit_owner_build_intent_write_unconfirmed")
      }
      return client.query(...args)
    }
    return new Proxy(client, { get(target, property) {
      if (property === "query") return query
      const value: unknown = Reflect.get(target, property, target)
      return typeof value === "function" ? value.bind(target) : value
    } })
  } }
}

const BRANCH_SCOUT_VERIFICATION = {
  schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION,
  role: "scout",
  criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }],
} as const

function branchAnalystVerification(scoutKey: string) {
  return { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst" as const,
    criteria: [{ id: "from-scout", check: { kind: "findings_from_scout_dependency" as const, dependencyNodeKey: scoutKey } },
      { id: "finding-count", check: { kind: "finding_count_gte" as const, minimum: 1 } }] }
}

function historyTaskGraphReadScope(fixture: Fixture): TaskGraphReadScope {
  return { userId: fixture.userId, sessionId: fixture.sessionId, turnId: fixture.turnId,
    rootTaskId: fixture.rootTaskId, parentTaskId: fixture.rootTaskId,
    turnLeaseOwner: fixture.lease.ownerId, turnLeaseVersion: fixture.lease.leaseVersion,
    parentLeaseOwner: fixture.lease.ownerId, parentAttemptCount: 1 }
}

function historyTaskGraphScope(fixture: Fixture, stepId: string): TaskGraphScheduleInput["scope"] {
  return { ...historyTaskGraphReadScope(fixture), stepId }
}

async function persistPlanAgenda(fixture: Fixture, stepId: string, graphRevision: number): Promise<void> {
  const context: StepContext = { schemaVersion: "agent-harness.v2", sessionId: fixture.sessionId,
    turnId: fixture.turnId, stepId, inputThroughSequence: 0n, consumedInputIds: [], blocks: [],
    canonicalJson: "{}", taskGraphRevision: graphRevision }
  const receipt = buildCognitiveAgendaReceipt({ sessionId: fixture.sessionId, turnId: fixture.turnId,
    taskId: fixture.rootTaskId, stepId, inputThroughSequence: 0n, consumedInputIds: [],
    agenda: buildCognitiveActionAgenda(context) })
  if (!receipt) throw new Error("Branch history fixture could not build the canonical plan agenda")
  const key = `cognitive.agenda:${stepId}`
  await createPgTurnEngineStore(testPool(workerApplication) as never).appendEvent({
    owner: turnOwner(fixture), id: `history-agenda-${stepId}`, itemId: null,
    type: COGNITIVE_AGENDA_EVENT_TYPE, correlationId: stepId, causationId: null,
    idempotencyKey: key, payload: toRepositoryJson(receipt),
  })
}

async function persistPlanCall(fixture: Fixture, stepId: string, callId: string, input: unknown): Promise<void> {
  const itemId = `history-plan-call-item-${callId}`
  await pool!.query(`INSERT INTO "agent_items" ("id","sessionId","turnId","stepId","taskId","type","status","content","startedAt","createdAt","updatedAt")
    VALUES ($1,$2,$3,$4,$5,'tool_call','started',$6::jsonb,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
  [itemId, fixture.sessionId, fixture.turnId, stepId, fixture.rootTaskId,
    JSON.stringify({ toolCallId: callId, toolName: "agent.plan", toolVersion: "1", input })])
  const key = `turn:${fixture.turnId}:event:tool-started:${callId}`
  await createPgTurnEngineStore(testPool(workerApplication) as never).appendEvent({
    owner: turnOwner(fixture), id: key, itemId, type: "tool_call.started", correlationId: callId,
    causationId: null, idempotencyKey: key, payload: { toolCallId: callId, toolName: "agent.plan", taskId: fixture.rootTaskId },
  })
}

async function createFailedScoutBranchReplacement(fixture: Fixture) {
  await appendRootTurnStarted(fixture)
  const templates = { scout: TASK_GRAPH_TEMPLATES.scout, analyst: TASK_GRAPH_TEMPLATES.analyst }
  const actions = [...new Set(["agent.plan", ...Object.values(templates).flatMap(template => template.allowedActions)])]
  await pool!.query(`UPDATE "sub_agent_tasks" SET "allowedActions"=$2::jsonb WHERE "id"=$1 AND "sessionId"=$3 AND "turnId"=$4`,
    [fixture.rootTaskId, JSON.stringify(actions), fixture.sessionId, fixture.turnId])
  const command = createPgTaskGraphCommandPort(pool!)
  const initialScope = historyTaskGraphScope(fixture, fixture.stepId)
  await persistPlanAgenda(fixture, fixture.stepId, 0)
  const initial = await command.appendAndSchedule({ scope: initialScope, templates, proposal: { expectedRevision: 0, nodes: [
    { key: "source-scout", templateId: "scout", goal: "Find initial candidates", successCriteria: ["Find one candidate"],
      dependsOn: [], verification: BRANCH_SCOUT_VERIFICATION },
    { key: "source-analyst", templateId: "analyst", goal: "Assess initial candidates", successCriteria: ["Return one finding"],
      dependsOn: ["source-scout"], verification: branchAnalystVerification("source-scout") },
  ] } })
  const scout = initial.nodes.find(node => node.key === "source-scout")
  if (initial.revision !== 1 || initial.nodes.length !== 2 || !scout) throw new Error("Branch history fixture did not create the typed Scout branch")

  const invalid = parseAndBindStructuredResultOutcome("{malformed", "scout", createObservedEvidenceIndex())
  if (invalid.kind !== "invalid" || invalid.category !== "result_shape_invalid") {
    throw new Error("Branch history fixture did not reproduce the registered Scout output parser failure")
  }
  expect(invalid).toEqual({ kind: "invalid", category: "result_shape_invalid" })
  const taskStore = new PgSubagentTaskStore(pool!)
  const ownerId = `history-invalid-scout-${randomUUID()}`
  const claimed = await taskStore.claim({ taskId: scout.taskId, sessionId: fixture.sessionId, ownerId,
    policy: { maxConcurrency: 8, maxDepth: 8, maxFanOut: 8, maxAttempts: 2 }, now: new Date() })
  if (!claimed || claimed.status !== "running") throw new Error("Branch history fixture could not claim the registered Scout")
  const childResult = { status: "failed", stepCount: 2, toolCallCount: 1, finalItemId: null,
    structuredOutputFailureCategory: invalid.category }
  const finished = await taskStore.finish({ taskId: scout.taskId, sessionId: fixture.sessionId, ownerId,
    attemptCount: claimed.attemptCount, status: "failed", retryDisposition: "terminal",
    failureReason: "invalid_structured_result", result: childResult, now: new Date() })
  if (finished !== "failed") throw new Error("Invalid Scout output did not reach the Worker terminal finish path")
  const failure = await pool!.query<{ status: string; failureReason: string | null; result: unknown }>(
    `SELECT "status","failureReason","result" FROM "sub_agent_tasks" WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3`,
    [scout.taskId, fixture.sessionId, fixture.turnId])
  const saved = failure.rows[0]?.result as Record<string, unknown> | undefined
  const report = saved?.taskGraphVerificationReport as Record<string, unknown> | undefined
  expect(failure.rows[0]).toMatchObject({ status: "failed", failureReason: "task_graph_verification_unverified" })
  expect(saved?.structuredOutputFailureCategory).toBe("result_shape_invalid")
  expect(report).toMatchObject({ status: "unverified", reasonCode: "result_invalid", evidenceDigest: null, resultDigest: null })

  const afterFailure = await command.readCurrent(historyTaskGraphReadScope(fixture))
  const failedScout = afterFailure.nodes.find(node => node.taskId === scout.taskId)
  const waitingAnalyst = afterFailure.nodes.find(node => node.key === "source-analyst")
  if (failedScout?.status !== "failed" || waitingAnalyst?.status !== "waiting") {
    throw new Error("Invalid Scout failure did not persist its failed source and waiting dependent")
  }
  const nextStep = await createNextStep(fixture)
  const scope = historyTaskGraphScope(nextStep, nextStep.stepId)
  await persistPlanAgenda(nextStep, nextStep.stepId, afterFailure.revision)
  const replaceBranch = { root: { nodeKey: failedScout.key, taskId: failedScout.taskId }, sources: [
    { nodeKey: failedScout.key, taskId: failedScout.taskId, replacementKey: "replacement-scout" },
    { nodeKey: waitingAnalyst.key, taskId: waitingAnalyst.taskId, replacementKey: "replacement-analyst" },
  ] }
  const nodes: TaskGraphScheduleInput["proposal"]["nodes"] = [
    { key: "replacement-scout", templateId: "scout", goal: "Refresh candidate evidence", successCriteria: ["Find one refreshed candidate"],
      dependsOn: [], verification: failedScout.verification ?? BRANCH_SCOUT_VERIFICATION },
    { key: "replacement-analyst", templateId: "analyst", goal: "Reassess refreshed evidence", successCriteria: ["Return one refreshed finding"],
      dependsOn: ["replacement-scout"], verification: branchAnalystVerification("replacement-scout") },
  ]
  const callId = `history-plan-${randomUUID()}`
  const callInput = { expectedRevision: afterFailure.revision, nodes, replaceBranch }
  await persistPlanCall(nextStep, nextStep.stepId, callId, callInput)
  const plan: TaskGraphScheduleInput = { scope, templates, proposal: { expectedRevision: afterFailure.revision, nodes }, replaceBranch }
  const operation: SteeringReconciliationOperation = { scope, decision: "revise", expectedRevision: afterFailure.revision, callId, replaceBranch }
  const accepted = await command.appendAndScheduleWithReconciliation!(plan, operation)
  const resultingRevision = afterFailure.revision + 2
  if (accepted.status !== "accepted" || accepted.revision !== resultingRevision) {
    throw new Error("Canonical branch command did not persist its descendant cancellation and replacement plan")
  }
  const receipts = await pool!.query<{ id: string; payload: unknown }>(`SELECT "id","payload" FROM "agent_events"
    WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3 AND "type"=$4
    ORDER BY "sequence" DESC LIMIT 2`,
  [fixture.sessionId, fixture.turnId, fixture.rootTaskId, STEERING_RECONCILIATION_EVENT_TYPE])
  const parsed = parseSteeringReconciliationReceipt(receipts.rows[0]?.payload)
  expect(receipts.rows).toHaveLength(1)
  expect(parsed?.failedBranch).toMatchObject({
    resultingRevision,
    cancellations: [{ source: { taskId: waitingAnalyst.taskId } }],
    agentPlanCall: { callId, stepId: nextStep.stepId, expectedRevision: afterFailure.revision },
    failedSource: { source: { taskId: scout.taskId } },
  })
  return { fixture: nextStep }
}

async function failAndReleaseRoot(fixture: Fixture): Promise<void> {
  const errorCode = "provider_error", key = `turn:${fixture.turnId}:event:turn-failed:${errorCode}`
  await createPgTurnEngineStore(testPool(workerApplication) as never).appendEvent({
    owner: turnOwner(fixture), id: key, itemId: null, type: "turn.failed", correlationId: fixture.turnId,
    causationId: null, idempotencyKey: key,
    payload: { turnId: fixture.turnId, taskId: fixture.rootTaskId, errorCode, finalItemId: null },
  })
  await createPgRootTaskStore(pool! as never).finish({ lease: fixture.lease, rootTaskId: fixture.rootTaskId,
    result: { status: "failed", stepCount: 2, toolCallCount: 1, errorCode }, now: new Date() })
  if (!await releaseTurnLease(pool! as never, fixture.lease, "failed", new Date())) {
    throw new Error("Branch history fixture could not commit the failed Root terminal witness")
  }
}

async function prepareLocatorLeaseRelease(fixture: Fixture, status: "failed" | "interrupted") {
  const { userId, sessionId, turnId, rootTaskId } = fixture
  await appendRootTurnStarted(fixture)
  const errorCode = status === "failed" ? "provider_error" : "interrupted"
  const type = status === "failed" ? "turn.failed" : "turn.interrupted"
  const key = `turn:${turnId}:event:${status === "failed" ? `turn-failed:${errorCode}` : "turn-interrupted"}`
  const saved = await createPgTurnEngineStore(testPool(workerApplication) as never).appendEvent({
    owner: turnOwner(fixture), id: key, itemId: null, type, correlationId: turnId,
    causationId: null, idempotencyKey: key,
    payload: status === "failed" ? { turnId, taskId: rootTaskId, errorCode, finalItemId: null } : { turnId, taskId: rootTaskId, errorCode },
  })
  const root = await pool!.query(`UPDATE "sub_agent_tasks" SET "status"=$6, "failureReason"=$5,
    "leaseOwner"=NULL, "leaseExpiresAt"=NULL, "completedAt"=CURRENT_TIMESTAMP, "updatedAt"=CURRENT_TIMESTAMP
    WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3 AND "rootTaskId"=$1 AND "leaseOwner"=$4 AND "status"='running'`,
  [rootTaskId, sessionId, turnId, fixture.lease.ownerId, errorCode, status])
  expect(root.rowCount).toBe(1)
  return { userId, sessionId, turnId, rootTaskId, boundary: "root_terminal" as const, boundaryEventId: saved.id }
}

async function readReleaseLocatorState(fixture: Fixture) {
  const result = await pool!.query(`SELECT "status", "leaseOwnerId", "leaseVersion", "leaseExpiresAt", "revision", "completedAt",
      "terminalEventId", "terminalWitnessEventId", "terminalWitnessXid8"::text, pg_typeof("terminalWitnessXid8")::text AS "xidType"
    FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3 AND "rootTaskId"=$4`,
  [fixture.turnId, fixture.sessionId, fixture.userId, fixture.rootTaskId])
  return result.rows[0]
}

async function seedHistoricalLocatorFailure(userId: string, sessionId: string, witnessed: boolean) {
  const fixture = await createTurn(userId, sessionId)
  await addCanonicalTaskGraph(fixture)
  const receipt = await prepareLocatorLeaseRelease(fixture, "failed")
  if (witnessed) {
    expect(await releaseTurnLease(pool! as never, fixture.lease, "failed")).toBe(true)
  } else {
    const turn = await pool!.query(`UPDATE "agent_turns" SET "status"='failed', "completedAt"=CURRENT_TIMESTAMP,
      "leaseOwnerId"=NULL, "leaseExpiresAt"=NULL, "leaseStartedAt"=NULL
      WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3 AND "rootTaskId"=$4 AND "status"='in_progress'`,
    [fixture.turnId, sessionId, userId, fixture.rootTaskId])
    expect(turn.rowCount).toBe(1)
  }
  return { fixture, receipt }
}

async function inLocatorHistoryTransaction<T>(userId: string,
  work: (client: PoolClient, lock: RootTaskHistoryChronologyLock) => Promise<T>, writerPool: Pick<Pool, "connect"> = pool!) {
  const client = await writerPool.connect()
  try {
    await client.query("BEGIN")
    await client.query("SELECT set_config('app.user_id',$1,true)", [userId])
    const result = await work(client, await acquireRootTaskHistoryChronologyLock(client, userId))
    await client.query("COMMIT")
    return result
  } catch (error: unknown) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { client.release() }
}

async function locatorSourceState(sessionId: string) {
  const result = await pool!.query(`SELECT
    (SELECT md5(COALESCE(jsonb_agg(to_jsonb(event) ORDER BY "id")::text, '[]')) FROM "agent_events" AS event
      WHERE "sessionId"=$1) AS events,
    (SELECT md5(COALESCE(jsonb_agg(to_jsonb(outbox) ORDER BY "id")::text, '[]')) FROM "agent_outbox" AS outbox
      WHERE "aggregateId"=$1) AS outboxes,
    (SELECT to_jsonb(ready) FROM "agent_objective_history_index_readiness" AS ready
      WHERE "indexName"='agent_turns_root_history_chronology_locator' AND "semanticsVersion"=1) AS readiness`, [sessionId])
  return result.rows[0]
}

async function buildPlannerHistoryContext(fixture: Fixture, contextPool: Pick<Pool, "connect"> = pool!,
  certifiedObjectiveSnapshot?: true) {
  const scope = { userId: fixture.userId }, now = new Date()
  const snapshot = { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] } as const
  const request = { scope, sessionId: fixture.sessionId, turnId: fixture.turnId, stepId: fixture.stepId,
    snapshot, lease: { ownerId: fixture.lease.ownerId, leaseVersion: fixture.lease.leaseVersion, now }, now }
  return buildCanonicalRootTaskHistoryContext({ pool: contextPool, scope, lease: fixture.lease,
    rootTaskId: fixture.rootTaskId, rootAttemptCount: 1,
    reader: createPgDirectRootTaskHistoryStore(contextPool, certifiedObjectiveSnapshot ? { certifiedObjectiveSnapshot } : undefined),
    base: new StepContextBuilder(createPgInputClaimStore(contextPool, scope)), request, snapshot, turnInput: { goal: "History consent integration" },
    crossSessionRootTaskHistoryEnabled: true })
}

async function buildObservedCertifiedHistory(current: Fixture, source: Fixture, connectionPool: Pick<Pool, "connect">) {
  const reads = { coverage: false, priorHistory: false, liveConsent: false }, sourceIds = new Set([source.sessionId, source.turnId, source.rootTaskId])
  let backendPid = 0, eventWrites = false, locatorQueries = 0, lockTimeoutFailures = 0
  const locatorLockTimeouts: string[] = []
  const contextPool = {
    async connect() {
      const client = await connectionPool.connect()
      try {
        const connection = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
        backendPid = connection.rows[0]?.pid ?? 0
      } catch (error: unknown) {
        client.release(true)
        throw error
      }
      const query = (...args: Parameters<PoolClient["query"]>) => {
        if (typeof args[0] === "string") {
          const sql = args[0], values = Array.isArray(args[1]) ? args[1] : []
          reads.coverage ||= sql.includes('"agent_root_history_eligible_') || sql.includes('"agent_root_history_session_runs"')
          reads.priorHistory ||= sql.includes('event."sessionId" <> $1') || sql.includes('AS "boundTerminalEventId"')
            || values.some(value => typeof value === "string" && sourceIds.has(value))
          reads.liveConsent ||= sql.includes('"agentTaskHistoryMemoryConsentVersion"=$2')
          eventWrites ||= sql.startsWith('INSERT INTO "agent_events"') || sql.startsWith('INSERT INTO "agent_outbox"')
          const parameters = Array.isArray(args[1]) ? args[1] as unknown[] : undefined
          const sourceLocator = sql.includes('SELECT turn."terminalEventId"')
            && sql.includes("FOR UPDATE OF turn FOR SHARE OF session, root, graph") && parameters?.length === 6
            && parameters[0] === source.turnId && parameters[1] === source.sessionId && parameters[2] === source.userId
            && parameters[3] === source.rootTaskId && parameters[4] === "completed"
            && parameters[5] === taskGraphItemId(source.rootTaskId)
          if (sourceLocator) {
            locatorQueries += 1
            return client.query<{ value: string }>("SELECT current_setting('lock_timeout') AS value").then(setting => {
              locatorLockTimeouts.push(setting.rows[0]?.value ?? "missing")
              return client.query(sql, values).catch((error: unknown) => {
                if (error !== null && typeof error === "object" && "code" in error && error.code === "55P03")
                  lockTimeoutFailures += 1
                throw error
              })
            })
          }
        }
        return client.query(...args)
      }
      return new Proxy(client, {
        get(target, property) {
          if (property === "query") return query
          const value: unknown = Reflect.get(target, property, target)
          return typeof value === "function" ? value.bind(target) : value
        },
      })
    },
  }
  const context = await buildPlannerHistoryContext(current, contextPool, true)
  return { context, reads, backendPid, eventWrites, locatorQueries, locatorLockTimeouts, lockTimeoutFailures }
}

function observedHistory(context: StepContext) {
  const content = context.blocks.find(block => block.id === "observation:root-task-history")?.content as {
    kind?: string; historical?: boolean; turns?: Array<{ nodes: Array<{ taskKind: string; status: string }> }>
  } | undefined
  return { present: content?.kind === "root_task_history", historical: content?.historical === true,
    turns: content?.turns?.map(turn => turn.nodes.map(node => node.taskKind === "analyst" && node.status === "completed")) }
}

async function readObjectiveWrites({ sessionId, userId }: Fixture) {
  const events = await pool!.query<{
    id: string; sessionId: string; turnId: string; taskId: string; itemId: string | null; sequence: string; type: string
    actor: string; correlationId: string; causationId: string | null; idempotencyKey: string; payload: unknown
  }>(`SELECT event."id", event."sessionId", event."turnId", event."taskId", event."itemId", event."sequence"::text,
    event."type", event."actor", event."correlationId", event."causationId", event."idempotencyKey", event."payload"
    FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id"=event."sessionId"
    WHERE session."id"=$1 AND session."userId"=$2 AND event."type"=$3 LIMIT 2`,
  [sessionId, userId, ROOT_TASK_HISTORY_OBJECTIVE_SNAPSHOT_EVENT_TYPE])
  const outboxes = await pool!.query(`SELECT box."id", box."topic", box."aggregateId", box."idempotencyKey", box."payload"
    FROM "agent_outbox" AS box JOIN "agent_sessions" AS session ON session."id"=box."aggregateId"
    WHERE session."id"=$1 AND session."userId"=$2
      AND (box."payload"->>'type'=$3 OR box."payload"->>'idempotencyKey' LIKE 'root-task-history-objective-snapshot:%') LIMIT 2`,
  [sessionId, userId, ROOT_TASK_HISTORY_OBJECTIVE_SNAPSHOT_EVENT_TYPE])
  return { events: events.rows, outboxes: outboxes.rows }
}

async function chronologyState(sessionId: string) {
  const result = await pool!.query<{ events: string; outboxes: string; eventSequence: string }>(`SELECT
    (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "type"='agent.plan.root_task_history_chronology_witness'
      AND "payload"->>'boundary'='root_terminal') AS events,
    (SELECT COUNT(*)::text FROM "agent_outbox" WHERE "aggregateId"=$1 AND "topic"='agent.events'
      AND "payload"->'payload'->>'boundary'='root_terminal') AS outboxes,
    (SELECT "eventSequence"::text FROM "agent_sessions" WHERE "id"=$1) AS "eventSequence"`, [sessionId])
  return result.rows[0]
}

async function readSingleTerminalFacts(fixture: Fixture) {
  const result = await pool!.query<{
    turnEvents: string; toolCalls: string; rootStatus: string; turnStatus: string; leaseOwnerId: string | null
    leaseExpiresAt: Date | null; sourceGeneration: string | null; candidateRows: string; runRows: string; dlqRows: string
  }>(`SELECT
    (SELECT COUNT(*)::text FROM "agent_events" WHERE "turnId"=$1 AND "sessionId"=$2 AND "taskId"=$3
      AND "type"='turn.failed' AND "payload"->>'taskId'=$3) AS "turnEvents",
    (SELECT COUNT(*)::text FROM "agent_events" WHERE "turnId"=$1 AND "sessionId"=$2 AND "taskId"=$3
      AND "type"='tool_call.completed') AS "toolCalls",
    (SELECT "status" FROM "sub_agent_tasks" WHERE "id"=$3 AND "sessionId"=$2 AND "turnId"=$1) AS "rootStatus",
    turn."status" AS "turnStatus", turn."leaseOwnerId", turn."leaseExpiresAt",
    (SELECT "generation"::text FROM "agent_root_history_eligible_source_generations"
      WHERE "userId"=$4 AND "semanticsVersion"=$5) AS "sourceGeneration",
    (SELECT COUNT(*)::text FROM "agent_root_history_eligible_candidates" WHERE "userId"=$4 AND "sessionId"=$2
      AND "sourceGeneration"=1) AS "candidateRows",
    (SELECT COUNT(*)::text FROM "agent_root_history_session_runs" WHERE "userId"=$4 AND "sessionId"=$2
      AND "sourceGeneration"=1) AS "runRows",
    (SELECT COUNT(*)::text FROM "agent_outbox" WHERE "aggregateId"=$2 AND "topic"='agent.turn.dlq'
      AND "payload"->>'turnId'=$1) AS "dlqRows"
    FROM "agent_turns" AS turn WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$4`,
  [fixture.turnId, fixture.sessionId, fixture.rootTaskId, fixture.userId, OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION])
  if (result.rows.length !== 1) throw new Error("Exact canonical terminal state is unavailable")
  return result.rows[0]!
}

async function readTerminalSettlementReplaySnapshot(fixture: Fixture) {
  const [terminal, chronology, failedEvents] = await Promise.all([
    readSingleTerminalFacts(fixture), chronologyState(fixture.sessionId),
    pool!.query<{ id: string; sequence: string; idempotencyKey: string; payload: unknown }>(`SELECT "id","sequence"::text,"idempotencyKey","payload"
      FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3 AND "type"='turn.failed'
        AND "actor"='orchestrator' AND "payload"->>'taskId'=$3 ORDER BY "sequence" LIMIT 2`,
    [fixture.sessionId, fixture.turnId, fixture.rootTaskId]),
  ])
  const terminalEventId = failedEvents.rows.length === 1 ? failedEvents.rows[0]!.id : null
  const [witnessEvents, chronologyOutboxes] = await Promise.all([
    pool!.query<{ id: string; sequence: string; idempotencyKey: string; payload: unknown }>(`SELECT "id","sequence"::text,"idempotencyKey","payload"
      FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3
        AND "type"='agent.plan.root_task_history_chronology_witness'
        AND "payload"->>'boundary'='root_terminal' AND "payload"->>'boundaryEventId'=$4 ORDER BY "sequence" LIMIT 2`,
    [fixture.sessionId, fixture.turnId, fixture.rootTaskId, terminalEventId]),
    pool!.query<{ id: string; topic: string; aggregateId: string; idempotencyKey: string; payload: unknown }>(`SELECT "id","topic","aggregateId","idempotencyKey","payload"
      FROM "agent_outbox" WHERE "aggregateId"=$1 AND "topic"='agent.events'
        AND "payload"->>'type'='agent.plan.root_task_history_chronology_witness'
        AND "payload"->'payload'->>'boundary'='root_terminal'
        AND "payload"->'payload'->>'boundaryEventId'=$2 ORDER BY "id" LIMIT 2`, [fixture.sessionId, terminalEventId]),
  ])
  const event = failedEvents.rows.length === 1 ? failedEvents.rows[0] : undefined
  const witness = event ? await readRootTaskHistoryChronologyWitness(pool!, { userId: fixture.userId,
    sessionId: fixture.sessionId, turnId: fixture.turnId, rootTaskId: fixture.rootTaskId,
    boundary: "root_terminal", boundaryEventId: event.id }, "turn.failed") : undefined
  return { terminal, chronology, failedEvents: failedEvents.rows, witnessEvents: witnessEvents.rows,
    chronologyOutboxes: chronologyOutboxes.rows, witness }
}

async function countMarkers(sessionId: string) {
  const rows = await pool!.query<{ events: string; outboxes: string; eventSequence: string }>(`SELECT
    (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "type"='agent.plan.root_task_history_session_authorization') AS events,
    (SELECT COUNT(*)::text FROM "agent_outbox" WHERE "aggregateId"=$1 AND "topic"='agent.events') AS outboxes,
    (SELECT "eventSequence"::text FROM "agent_sessions" WHERE "id"=$1) AS "eventSequence"`, [sessionId])
  return rows.rows[0]
}

describePg("root task history Session authorization PostgreSQL serialization", () => {
  beforeAll(async () => {
    const webUrl = new URL(databaseUrl!)
    webUrl.searchParams.set("application_name", prismaApplication)
    prisma = new PrismaClient({ datasources: { db: { url: webUrl.toString() } } })
    pool = new Pool({ connectionString: databaseUrl!, application_name: workerApplication, max: 8 })
    await prisma.$connect(); await pool.query("SELECT 1")
  })
  afterEach(async () => {
    for (const sessionId of sessions) await pool!.query(`DELETE FROM "agent_outbox" WHERE "aggregateId"=$1`, [sessionId]).catch(() => undefined)
    for (const userId of users) await pool!.query(`DELETE FROM "User" WHERE "id"=$1`, [userId]).catch(() => undefined)
    users.clear(); sessions.clear()
  })
  afterAll(async () => { await prisma?.$disconnect(); await pool?.end() })

  itProtectedPgRedis("recovers a rejected failed settlement once without replaying the canonical tool action", async () => {
    if (process.env.AGENT_TURN_REDIS_TEST_URL && process.env.AGENT_TURN_REDIS_TEST_URL !== PROTECTED_REDIS_URL) {
      throw new Error("Protected terminal recovery requires the disposable Redis database")
    }
    const userId = await createUser(), sessionId = await createSession(userId)
    const fixture = await createQueuedHistoryTurn(userId, sessionId)
    const generation = await inLocatorHistoryTransaction(userId, (client, lock) => bumpRootTaskHistoryEligibleSourceGeneration(client,
      { userId, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }, lock))
    expect(generation).toEqual({ status: "exact", generation: "1" })

    const redisUrl = PROTECTED_REDIS_URL
    const priorRedisUrl = process.env.REDIS_URL
    process.env.REDIS_URL = redisUrl
    let maintenanceFailureArmed = true, maintenanceRejectCount = 0
    let modelStreamCount = 0, toolActionCount = 0
    const guardedPool = {
      connect: async () => {
        const client = await pool!.connect()
        return new Proxy(client, { get(target, property) {
          if (property === "query") return async (query: unknown, values?: readonly unknown[]) => {
            if (maintenanceFailureArmed && typeof query === "string"
              && query.includes('UPDATE "agent_root_history_eligible_source_generations"')) {
              maintenanceFailureArmed = false
              maintenanceRejectCount += 1
              throw new Error("synthetic_generation_write_rejection")
            }
            return target.query(query as never, values as never)
          }
          const value = Reflect.get(target, property, target) as unknown
          return typeof value === "function" ? value.bind(target) : value
        } })
      },
      query: pool!.query.bind(pool!),
    } as unknown as Pool
    let rootFinishCalls = 0
    let rootFinishOutcome: "not_called" | "committed" | "root_session_fenced" | "root_turn_fenced" | "root_task_fenced"
      | "root_task_terminal" | "root_task_terminal_receipt_conflict" | "task_graph_session_fenced" | "task_graph_turn_fenced"
      | "task_graph_failed_root_fenced" | "task_graph_failed_root_scope_invalid" | "task_graph_failed_root_membership_invalid"
      | "task_graph_failed_root_transition_invalid" | "task_graph_failed_root_child_scope_invalid"
      | "task_graph_failed_root_child_fenced" | "root_objective_history_projection_failed" | "other_error" = "not_called"
    const rootTaskStore = createPgRootTaskStore(guardedPool as never)
    const observedRootTaskStore: NonNullable<CanonicalTurnRuntimeOptions["rootTaskStore"]> = {
      ...rootTaskStore,
      async finish(input) {
        rootFinishCalls += 1
        try {
          await rootTaskStore.finish(input)
          rootFinishOutcome = "committed"
        } catch (error: unknown) {
          const category = error instanceof Error ? error.message : ""
          const known = new Set([
            "root_session_fenced", "root_turn_fenced", "root_task_fenced", "root_task_terminal",
            "root_task_terminal_receipt_conflict", "task_graph_session_fenced", "task_graph_turn_fenced",
            "task_graph_failed_root_fenced", "task_graph_failed_root_scope_invalid",
            "task_graph_failed_root_membership_invalid", "task_graph_failed_root_transition_invalid",
            "task_graph_failed_root_child_scope_invalid", "task_graph_failed_root_child_fenced",
            "root_objective_history_projection_failed",
          ])
          rootFinishOutcome = known.has(category) ? category as typeof rootFinishOutcome : "other_error"
          throw error
        }
      },
    }
    const searchDefinition: RuntimeToolDefinition = {
      schemaVersion, name: "jobs.search", version: "1", description: "Read the local job fixture",
      capabilities: ["read"], inputSchema: Type.Object({}),
      outputSchema: Type.Object({ jobs: Type.Array(Type.Object({ id: Type.String() })) }),
      risk: "read", domain: "jobs", idempotency: "read_only", timeoutMs: 1_000,
      requiredCapabilities: ["read"], execute: async () => ({ jobs: [] }),
    }
    const definitions: RuntimeToolDefinition[] = [searchDefinition]
    const toolRuntimeFactory: NonNullable<CanonicalTurnRuntimeOptions["toolRuntimeFactory"]> = () => ({
      registry: {
        list: capabilities => definitions.filter(definition => !capabilities
          || definition.requiredCapabilities.every(capability => capabilities.includes(capability))),
        resolve: (name, version) => {
          const definition = definitions.find(value => value.name === name && value.version === version)
          if (!definition) throw new Error("fixture_tool_not_found")
          return definition
        },
        validateArguments: () => true,
        register: definition => { definitions.push(definition) },
      },
      router: { execute: async (_context: ToolRouterContext, request: ToolCallRequest) => {
        if (request.toolName === "jobs.search") toolActionCount += 1
        return { ...request, status: "completed", output: { jobs: [] }, errorCode: null }
      } } as never,
    })
    const modelProfile = {
      provider: "fixture", model: "fixture", nativeTools: true, structuredOutput: true, streaming: true,
      continuationCursor: false, supportsParallelTools: false, supportsStreamingToolArgs: false,
      supportsReasoningSummary: false, supportsResponseContinuation: false, supportsProviderConversation: false,
      supportsBackgroundResponse: false, maxContextTokens: null, maxOutputTokens: null, costClass: "low" as const,
    }
    const adapter: ModelAdapter = {
      id: "history-terminal-fixture", profile: modelProfile,
      async *stream() {
        modelStreamCount += 1
        if (modelStreamCount === 1) {
          yield { type: "tool_call_completed", callId: "history-search-once", name: "jobs.search", arguments: {} }
          yield { type: "completed", finishReason: "tool_calls" }
          return
        }
        yield { type: "text_delta", text: "Unexpected second model invocation" }
        yield { type: "completed", finishReason: "stop" }
      },
    }
    const { createCanonicalTurnRuntime } = await import("../canonical-turn-runtime.js")
    const runtime = await createCanonicalTurnRuntime(guardedPool, {
      workerId: `history-terminal-${suffix}`, privateTerminalHistoryMaintenance: true,
      rootTaskStore: observedRootTaskStore,
      executionProjection: createCanonicalExecutionProjection(guardedPool), sessionProjection: createCanonicalSessionProjection(guardedPool),
      selectedJobPreparationLoader: async () => undefined, applicationFillPreparationLoader: async () => undefined,
      toolRuntimeFactory,
      stateLoader: async (_runtimePool, lease) => ({
        scope: { userId: lease.userId }, source: "user", goal: "Find roles matching the candidate's engineering experience",
        turnInput: { goal: "Find roles matching the candidate's engineering experience" },
        rootTaskId: fixture.rootTaskId, modelProfileSnapshot: { provider: "fixture", model: "fixture" },
        toolPolicySnapshot: { capabilities: ["read"], role: "orchestrator" },
        budgetSnapshot: { limits: { maxSteps: 1, maxToolCalls: 4 } },
        snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] },
      }),
      modelRuntimeFactory: async () => ({ adapter, registry: {} as never, candidates: [] }),
      authorizeUsage: async () => ({ outputReservationRequired: false, maxOutputTokens: null,
        settleUnknown: async () => undefined, settle: async () => undefined }),
    })
    if (!runtime.terminalLocatorOptions) throw new Error("Canonical runtime did not expose its private terminal-maintenance capability")
    const executedLeases: TurnLease[] = []
    const execute = async (input: Parameters<typeof runtime.execute>[0]) => {
      executedLeases.push(input.lease)
      return runtime.execute(input)
    }
    const queueName = `history-terminal-${suffix}`
    const queueConnection = new Redis(redisUrl, { maxRetriesPerRequest: null, enableReadyCheck: false })
    const workerConnection = new Redis(redisUrl, { maxRetriesPerRequest: null, enableReadyCheck: false })
    const eventsConnection = new Redis(redisUrl, { maxRetriesPerRequest: null, enableReadyCheck: false })
    const queue = new Queue(queueName, { connection: queueConnection, skipVersionCheck: true })
    const events = new QueueEvents(queueName, { connection: eventsConnection, skipVersionCheck: true })
    const { runTurnJob } = await import("../turns/turn-queue.js")
    const worker = new Worker(queueName, job => runTurnJob(job, {
      pool: guardedPool, execute, requireCanonicalAutomationMode: true,
      terminalLocatorOptions: runtime.terminalLocatorOptions,
    }), { connection: workerConnection, concurrency: 1, skipVersionCheck: true })
    try {
      await Promise.all([queue.waitUntilReady(), events.waitUntilReady(), worker.waitUntilReady()])
      const { recoverTurnQueue, turnJobId } = await import("../turns/recovery-scanner.js")
      const firstDispatch = await recoverTurnQueue(guardedPool, queue, `history-initial-${suffix}`)
      expect(firstDispatch.dispatched).toBe(1)
      const firstJob = await queue.getJob(turnJobId(fixture.turnId, 0))
      if (!firstJob) throw new Error("Initial canonical dispatch was not queued")
      const firstJobOutcome = await firstJob.waitUntilFinished(events, WAIT_TIMEOUT_MS).then(result =>
        result?.status === "skipped" && result.reasonCode === "lease_not_available" ? "lease_not_available"
          : result?.status === "dead_lettered" ? "dead_lettered" : "other_resolved",
      error => error instanceof Error && error.message === "TurnEngine persistence conflict: root terminal chronology receipt"
        ? "terminal_chronology_conflict" : "other_rejected")
      const terminalProofPreflight = await pool!.query<{ rootRows: string; rootFailed: boolean; rootLeaseFree: boolean;
        rootFirstAttempt: boolean; rootCompleted: boolean; rootOpen: boolean; rootNoNextAttempt: boolean;
        failedEvents: string; exactFailedEvent: boolean; failedEventErrorCode: string | null }>(`WITH owned_turn AS (
          SELECT turn."id", turn."sessionId", turn."rootTaskId" FROM "agent_turns" AS turn
          JOIN "agent_sessions" AS session ON session."id"=turn."sessionId" AND session."userId"=turn."userId"
          WHERE turn."id"=$3 AND turn."sessionId"=$2 AND turn."userId"=$1 AND turn."rootTaskId"=$4
        ), root_fact AS (
          SELECT root.* FROM "sub_agent_tasks" AS root JOIN owned_turn AS turn
            ON turn."sessionId"=root."sessionId" AND turn."id"=root."turnId" AND turn."rootTaskId"=root."id"
          WHERE root."id"=$4 AND root."rootTaskId"=$4 AND root."parentTaskId" IS NULL
            AND root."role"='orchestrator' AND root."taskType"='root'
        ), failure_event AS (
          SELECT event.* FROM "agent_events" AS event JOIN owned_turn AS turn
            ON turn."sessionId"=event."sessionId" AND turn."id"=event."turnId"
          WHERE event."taskId"=$4 AND event."type"='turn.failed'
        )
        SELECT (SELECT COUNT(*)::text FROM root_fact) AS "rootRows",
          EXISTS (SELECT 1 FROM root_fact WHERE "status"='failed') AS "rootFailed",
          EXISTS (SELECT 1 FROM root_fact WHERE "leaseOwner" IS NULL AND "leaseExpiresAt" IS NULL) AS "rootLeaseFree",
          EXISTS (SELECT 1 FROM root_fact WHERE "attemptCount"=1) AS "rootFirstAttempt",
          EXISTS (SELECT 1 FROM root_fact WHERE "completedAt" IS NOT NULL) AS "rootCompleted",
          EXISTS (SELECT 1 FROM root_fact WHERE "closedAt" IS NULL) AS "rootOpen",
          EXISTS (SELECT 1 FROM root_fact WHERE "nextAttemptAt" IS NULL) AS "rootNoNextAttempt",
          (SELECT COUNT(*)::text FROM failure_event) AS "failedEvents",
          EXISTS (SELECT 1 FROM failure_event WHERE "actor"='orchestrator' AND "correlationId"=$3
            AND left("idempotencyKey",char_length($5))=$5
            AND "payload"->>'turnId'=$3 AND "payload"->>'taskId'=$4) AS "exactFailedEvent",
          (SELECT CASE event."payload"->>'errorCode' WHEN 'no_progress' THEN 'no_progress'
              WHEN 'provider_result_unknown' THEN 'provider_result_unknown' WHEN 'budget_exhausted' THEN 'budget_exhausted'
              WHEN 'final_unverified' THEN 'final_unverified' WHEN 'turn_execution_error' THEN 'turn_execution_error'
              ELSE 'other' END FROM failure_event AS event ORDER BY event."sequence" DESC LIMIT 1) AS "failedEventErrorCode"`,
      [userId, sessionId, fixture.turnId, fixture.rootTaskId, `turn:${fixture.turnId}:event:turn-failed:`])
      const terminalProofState = terminalProofPreflight.rows[0]
      const locatorAfterRejectedSettlement = await readReleaseLocatorState(fixture)
      const chronologyAfterRejectedSettlement = await chronologyState(sessionId)
      const factsAfterRejectedSettlement = await readSingleTerminalFacts(fixture)
      expect({
        firstJobOutcome,
        maintenanceRejectCount,
        rootFinishCalls,
        rootFinishOutcome,
        terminalProofState,
        turnStatus: factsAfterRejectedSettlement.turnStatus,
        rootStatus: factsAfterRejectedSettlement.rootStatus,
        turnEvents: factsAfterRejectedSettlement.turnEvents,
        toolCalls: factsAfterRejectedSettlement.toolCalls,
        sourceGeneration: factsAfterRejectedSettlement.sourceGeneration,
        candidateRows: factsAfterRejectedSettlement.candidateRows,
        runRows: factsAfterRejectedSettlement.runRows,
        leaseOwnedByInitialWorker: locatorAfterRejectedSettlement?.leaseOwnerId === `history-initial-${suffix}`,
        terminalEventAbsent: locatorAfterRejectedSettlement?.terminalEventId === null,
        terminalWitnessAbsent: locatorAfterRejectedSettlement?.terminalWitnessEventId === null
          && locatorAfterRejectedSettlement?.terminalWitnessXid8 === null,
        chronologyEvents: chronologyAfterRejectedSettlement.events,
        chronologyOutboxes: chronologyAfterRejectedSettlement.outboxes,
      }).toEqual({
        firstJobOutcome: "lease_not_available",
        maintenanceRejectCount: 1, rootFinishCalls: 1, rootFinishOutcome: "committed",
        terminalProofState: { rootRows: "1", rootFailed: true, rootLeaseFree: true,
          rootFirstAttempt: true, rootCompleted: true, rootOpen: true, rootNoNextAttempt: true,
          failedEvents: "1", exactFailedEvent: true, failedEventErrorCode: "budget_exhausted" },
        turnStatus: "in_progress", rootStatus: "failed", turnEvents: "1", toolCalls: "1",
        sourceGeneration: "1", candidateRows: "0", runRows: "0", leaseOwnedByInitialWorker: true,
        terminalEventAbsent: true, terminalWitnessAbsent: true, chronologyEvents: "0", chronologyOutboxes: "0",
      })
      const countsAfterRejectedSettlement = { modelStreamCount, toolActionCount }
      expect(countsAfterRejectedSettlement.modelStreamCount).toBe(1)
      expect(countsAfterRejectedSettlement.toolActionCount).toBe(1)

      const expired = await pool!.query(`UPDATE "agent_turns" SET "leaseExpiresAt"=$1,"updatedAt"=$1
        WHERE "id"=$2 AND "sessionId"=$3 AND "userId"=$4 AND "leaseOwnerId"=$5 AND "status"='in_progress'`,
      [new Date(Date.now() - 10_000), fixture.turnId, sessionId, userId, `history-initial-${suffix}`])
      expect(expired.rowCount).toBe(1)
      const resumed = await recoverTurnQueue(guardedPool, queue, `history-recovery-${suffix}`)
      expect(resumed).toMatchObject({ reclaimed: 1, dispatched: 1 })
      const recoveryJob = await queue.getJob(turnJobId(fixture.turnId, 2))
      if (!recoveryJob) throw new Error("Recovery scanner did not publish the successor generation")
      expect(await recoveryJob.waitUntilFinished(events, WAIT_TIMEOUT_MS)).toMatchObject({ status: "failed" })

      const terminal = await readSingleTerminalFacts(fixture)
      expect(terminal).toMatchObject({ turnEvents: "1", toolCalls: "1", rootStatus: "failed",
        turnStatus: "failed", leaseOwnerId: null, leaseExpiresAt: null, sourceGeneration: "2",
        candidateRows: "0", runRows: "0", dlqRows: "0" })
      expect(await chronologyState(sessionId)).toMatchObject({ events: "1", outboxes: "1" })
      const event = await pool!.query<{ id: string }>(`SELECT "id" FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2
        AND "taskId"=$3 AND "type"='turn.failed' AND "actor"='orchestrator' AND "payload"->>'taskId'=$3`,
      [sessionId, fixture.turnId, fixture.rootTaskId])
      expect(event.rows).toHaveLength(1)
      const committedSettlement = await readTerminalSettlementReplaySnapshot(fixture)
      expect({ failedEvents: committedSettlement.failedEvents.length, witnessEvents: committedSettlement.witnessEvents.length,
        chronologyOutboxes: committedSettlement.chronologyOutboxes.length, witness: committedSettlement.witness })
        .toEqual({ failedEvents: 1, witnessEvents: 1, chronologyOutboxes: 1,
          witness: { eventId: expect.any(String), xid8: expect.any(String) } })
      const executedLeaseCountAfterRecovery = executedLeases.length
      expect(maintenanceRejectCount).toBe(1)
      expect({ modelStreamCount, toolActionCount }).toEqual(countsAfterRejectedSettlement)

      const recoveryLease = executedLeases.find(lease => lease.ownerId === `history-recovery-${suffix}`)
      if (!recoveryLease) throw new Error("Confirmed recovery did not expose its exact claimed lease")
      expect(recoveryLease).toMatchObject({ turnId: fixture.turnId, sessionId, userId,
        ownerId: `history-recovery-${suffix}` })
      expect(recoveryLease.leaseExpiresAt.getTime()).toBeGreaterThan(recoveryLease.leaseStartedAt.getTime())
      const releaseReplay = await releaseTurnLease(guardedPool, recoveryLease, "failed", new Date(), runtime.terminalLocatorOptions)
      expect(releaseReplay).toBe(false)
      expect(await readTerminalSettlementReplaySnapshot(fixture)).toEqual(committedSettlement)

      const originalJobId = recoveryJob.id
      const originalJobData = recoveryJob.data
      if (!originalJobId) throw new Error("Confirmed recovery Bull job has no stable ID")
      await queue.pause()
      await recoveryJob.retry("completed")
      const duplicateJob = await queue.getJob(originalJobId)
      if (!duplicateJob) throw new Error("Completed recovery job was not retained for exact redelivery")
      expect({ id: duplicateJob.id, data: duplicateJob.data }).toEqual({ id: originalJobId, data: originalJobData })
      const duplicateOutcome = duplicateJob.waitUntilFinished(events, WAIT_TIMEOUT_MS)
      await queue.resume()
      expect(await duplicateOutcome).toMatchObject({
        status: "skipped", reasonCode: "lease_not_available",
      })
      expect(await readTerminalSettlementReplaySnapshot(fixture)).toEqual(committedSettlement)
      expect(executedLeases).toHaveLength(executedLeaseCountAfterRecovery)
      expect({ modelStreamCount, toolActionCount }).toEqual(countsAfterRejectedSettlement)
    } finally {
      await worker.close().catch(() => undefined)
      await events.close().catch(() => undefined)
      await queue.obliterate({ force: true }).catch(() => undefined)
      await queue.close().catch(() => undefined)
      await Promise.all([queueConnection.quit().catch(() => undefined), workerConnection.quit().catch(() => undefined), eventsConnection.quit().catch(() => undefined)])
      const { closeSharedRedisConnections } = await import("../../redis.js")
      await closeSharedRedisConnections()
      if (priorRedisUrl === undefined) delete process.env.REDIS_URL
      else process.env.REDIS_URL = priorRedisUrl
      await runtime.close()
    }
  })

  itProtectedPgRedis("rolls back a final DLQ insert failure and retries the exact terminal receipt through recovery", async () => {
    if (process.env.AGENT_TURN_REDIS_TEST_URL && process.env.AGENT_TURN_REDIS_TEST_URL !== PROTECTED_REDIS_URL) {
      throw new Error("Protected terminal recovery requires the disposable Redis database")
    }
    const userId = await createUser(), sessionId = await createSession(userId)
    const fixture = await createQueuedHistoryTurn(userId, sessionId)
    const generation = await inLocatorHistoryTransaction(userId, (client, lock) => bumpRootTaskHistoryEligibleSourceGeneration(client,
      { userId, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }, lock))
    expect(generation).toEqual({ status: "exact", generation: "1" })

    let dlqInsertFailureArmed = true, insertedThenRejected = 0
    const guardedPool = {
      connect: async () => {
        const client = await pool!.connect()
        return new Proxy(client, { get(target, property) {
          if (property === "query") return async (query: unknown, values?: readonly unknown[]) => {
            const result = await target.query(query as never, values as never)
            if (dlqInsertFailureArmed && typeof query === "string" && query.includes('INSERT INTO "agent_outbox"')
              && values?.[1] === "agent.turn.dlq") {
              if (result.rowCount !== 1) throw new Error("fixture_dlq_insert_did_not_insert")
              dlqInsertFailureArmed = false
              insertedThenRejected += 1
              throw new Error("synthetic_dlq_insert_ack_lost")
            }
            return result
          }
          const value = Reflect.get(target, property, target) as unknown
          return typeof value === "function" ? value.bind(target) : value
        } })
      },
      query: pool!.query.bind(pool!),
    } as unknown as Pool
    let modelStreamCount = 0, toolActionCount = 0
    const searchDefinition: RuntimeToolDefinition = {
      schemaVersion, name: "jobs.search", version: "1", description: "Read the local job fixture",
      capabilities: ["read"], inputSchema: Type.Object({}),
      outputSchema: Type.Object({ jobs: Type.Array(Type.Object({ id: Type.String() })) }),
      risk: "read", domain: "jobs", idempotency: "read_only", timeoutMs: 1_000,
      requiredCapabilities: ["read"], execute: async () => ({ jobs: [] }),
    }
    const definitions: RuntimeToolDefinition[] = [searchDefinition]
    const toolRuntimeFactory: NonNullable<CanonicalTurnRuntimeOptions["toolRuntimeFactory"]> = () => ({
      registry: {
        list: capabilities => definitions.filter(definition => !capabilities
          || definition.requiredCapabilities.every(capability => capabilities.includes(capability))),
        resolve: (name, version) => {
          const definition = definitions.find(value => value.name === name && value.version === version)
          if (!definition) throw new Error("fixture_tool_not_found")
          return definition
        },
        validateArguments: () => true,
        register: definition => { definitions.push(definition) },
      },
      router: { execute: async (_context: ToolRouterContext, request: ToolCallRequest) => {
        if (request.toolName === "jobs.search") toolActionCount += 1
        return { ...request, status: "completed", output: { jobs: [] }, errorCode: null }
      } } as never,
    })
    const modelProfile = {
      provider: "fixture", model: "fixture", nativeTools: true, structuredOutput: true, streaming: true,
      continuationCursor: false, supportsParallelTools: false, supportsStreamingToolArgs: false,
      supportsReasoningSummary: false, supportsResponseContinuation: false, supportsProviderConversation: false,
      supportsBackgroundResponse: false, maxContextTokens: null, maxOutputTokens: null, costClass: "low" as const,
    }
    const adapter: ModelAdapter = {
      id: "history-terminal-dlq-fixture", profile: modelProfile,
      async *stream() {
        modelStreamCount += 1
        if (modelStreamCount !== 1) throw new Error("fixture_model_replay_not_expected")
        yield { type: "tool_call_completed", callId: "history-dlq-search-once", name: "jobs.search", arguments: {} }
        yield { type: "completed", finishReason: "tool_calls" }
      },
    }
    const { createCanonicalTurnRuntime } = await import("../canonical-turn-runtime.js")
    const runtime = await createCanonicalTurnRuntime(guardedPool, {
      workerId: `history-dlq-runtime-${suffix}`, privateTerminalHistoryMaintenance: true,
      executionProjection: createCanonicalExecutionProjection(guardedPool), sessionProjection: createCanonicalSessionProjection(guardedPool),
      selectedJobPreparationLoader: async () => undefined, applicationFillPreparationLoader: async () => undefined,
      toolRuntimeFactory,
      stateLoader: async (_runtimePool, lease) => ({
        scope: { userId: lease.userId }, source: "user", goal: "Find roles matching the candidate's engineering experience",
        turnInput: { goal: "Find roles matching the candidate's engineering experience" },
        rootTaskId: fixture.rootTaskId, modelProfileSnapshot: { provider: "fixture", model: "fixture" },
        toolPolicySnapshot: { capabilities: ["read"], role: "orchestrator" },
        budgetSnapshot: { limits: { maxSteps: 1, maxToolCalls: 4 } },
        snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] },
      }),
      modelRuntimeFactory: async () => ({ adapter, registry: {} as never, candidates: [] }),
      authorizeUsage: async () => ({ outputReservationRequired: false, maxOutputTokens: null,
        settleUnknown: async () => undefined, settle: async () => undefined }),
    })
    if (!runtime.terminalLocatorOptions) throw new Error("Canonical runtime did not expose its private terminal-maintenance capability")
    const runtimeAttempts: Array<{ ownerId: string; attemptsMade: number; status: string }> = []
    const queueName = `history-terminal-dlq-${suffix}`
    const queueConnection = new Redis(PROTECTED_REDIS_URL, { maxRetriesPerRequest: null, enableReadyCheck: false })
    const workerConnection = new Redis(PROTECTED_REDIS_URL, { maxRetriesPerRequest: null, enableReadyCheck: false })
    const eventsConnection = new Redis(PROTECTED_REDIS_URL, { maxRetriesPerRequest: null, enableReadyCheck: false })
    const queue = new Queue(queueName, { connection: queueConnection, skipVersionCheck: true })
    const events = new QueueEvents(queueName, { connection: eventsConnection, skipVersionCheck: true })
    const priorRedisUrl = process.env.REDIS_URL
    process.env.REDIS_URL = PROTECTED_REDIS_URL
    let worker: Worker | undefined
    const initialOwner = `history-dlq-initial-${suffix}`
    const recoveryOwner = `history-dlq-recovery-${suffix}`
    try {
      const { runTurnJob } = await import("../turns/turn-queue.js")
      worker = new Worker(queueName, job => runTurnJob(job, {
        pool: guardedPool, requireCanonicalAutomationMode: true, terminalLocatorOptions: runtime.terminalLocatorOptions,
        execute: async input => {
          const result = await runtime.execute(input)
          runtimeAttempts.push({ ownerId: input.lease.ownerId, attemptsMade: job.attemptsMade, status: result.status })
          if (result.status !== "failed") throw new Error("fixture_expected_canonical_failed_result")
          throw new Error("synthetic_failure_after_canonical_failed_result")
        },
      }), { connection: workerConnection, concurrency: 1, skipVersionCheck: true })
      await Promise.all([queue.waitUntilReady(), events.waitUntilReady(), worker.waitUntilReady()])
      const { recoverTurnQueue, turnJobId } = await import("../turns/recovery-scanner.js")
      const firstDispatch = await recoverTurnQueue(guardedPool, queue, initialOwner)
      expect(firstDispatch).toMatchObject({ reclaimed: 0, dispatched: 1 })
      const firstJobId = turnJobId(fixture.turnId, 0)
      const firstJob = await queue.getJob(firstJobId)
      if (!firstJob) throw new Error("Initial canonical DLQ dispatch was not queued")
      const firstOutcome = await firstJob.waitUntilFinished(events, 60_000).then(() => "resolved", () => "rejected")
      expect(firstOutcome).toBe("rejected")
      const terminallyRejectedJob = await queue.getJob(firstJobId)
      if (!terminallyRejectedJob) throw new Error("Final failed Bull job was not retained")
      expect({ state: await terminallyRejectedJob.getState(), attemptsMade: terminallyRejectedJob.attemptsMade,
        insertedThenRejected }).toEqual({ state: "failed", attemptsMade: 5, insertedThenRejected: 1 })
      const beforeRecovery = await readTerminalSettlementReplaySnapshot(fixture)
      expect(beforeRecovery.terminal).toMatchObject({ turnEvents: "1", toolCalls: "1", rootStatus: "failed",
        turnStatus: "in_progress", leaseOwnerId: initialOwner, sourceGeneration: "1", candidateRows: "0", runRows: "0", dlqRows: "0" })
      expect({ chronologyEvents: beforeRecovery.chronology.events, chronologyOutboxes: beforeRecovery.chronology.outboxes,
        failedEvents: beforeRecovery.failedEvents.length, witnessEvents: beforeRecovery.witnessEvents.length,
        chronologyOutboxesByIdentity: beforeRecovery.chronologyOutboxes.length, witness: beforeRecovery.witness,
        dlqDisarmed: dlqInsertFailureArmed }).toEqual({ chronologyEvents: "0", chronologyOutboxes: "0",
          failedEvents: 1, witnessEvents: 0, chronologyOutboxesByIdentity: 0, witness: undefined, dlqDisarmed: false })
      expect(modelStreamCount).toBe(1)
      expect(toolActionCount).toBe(1)

      const expired = await pool!.query(`UPDATE "agent_turns" SET "leaseExpiresAt"=$1,"updatedAt"=$1
        WHERE "id"=$2 AND "sessionId"=$3 AND "userId"=$4 AND "leaseOwnerId"=$5 AND "status"='in_progress'`,
      [new Date(Date.now() - 10_000), fixture.turnId, sessionId, userId, initialOwner])
      expect(expired.rowCount).toBe(1)
      const resumed = await recoverTurnQueue(guardedPool, queue, recoveryOwner)
      expect(resumed).toMatchObject({ reclaimed: 1, dispatched: 1 })
      const recoveryJob = await queue.getJob(turnJobId(fixture.turnId, 2))
      if (!recoveryJob) throw new Error("Recovery scanner did not publish the successor DLQ generation")
      expect(await recoveryJob.waitUntilFinished(events, 60_000)).toMatchObject({
        status: "dead_lettered", reasonCode: "max_retries_exhausted",
      })
      const completedRecoveryJob = await queue.getJob(turnJobId(fixture.turnId, 2))
      if (!completedRecoveryJob) throw new Error("Completed recovery DLQ job was not retained")
      expect({ state: await completedRecoveryJob.getState(), attemptsMade: completedRecoveryJob.attemptsMade }).toEqual({
        state: "completed", attemptsMade: 5,
      })
      const finalSettlement = await readTerminalSettlementReplaySnapshot(fixture)
      expect(finalSettlement.terminal).toMatchObject({ turnEvents: "1", toolCalls: "1", rootStatus: "failed",
        turnStatus: "failed", leaseOwnerId: null, leaseExpiresAt: null, sourceGeneration: "2",
        candidateRows: "0", runRows: "0", dlqRows: "1" })
      expect({ chronologyEvents: finalSettlement.chronology.events, chronologyOutboxes: finalSettlement.chronology.outboxes,
        failedEvents: finalSettlement.failedEvents.length, witnessEvents: finalSettlement.witnessEvents.length,
        chronologyOutboxesByIdentity: finalSettlement.chronologyOutboxes.length,
        witness: finalSettlement.witness }).toEqual({ chronologyEvents: "1", chronologyOutboxes: "1",
          failedEvents: 1, witnessEvents: 1, chronologyOutboxesByIdentity: 1,
          witness: { eventId: expect.any(String), xid8: expect.any(String) } })
      expect(runtimeAttempts.filter(attempt => attempt.attemptsMade === 4)).toEqual([
        { ownerId: initialOwner, attemptsMade: 4, status: "failed" },
        { ownerId: recoveryOwner, attemptsMade: 4, status: "failed" },
      ])
      expect({ modelStreamCount, toolActionCount }).toEqual({ modelStreamCount: 1, toolActionCount: 1 })
      const dlq = await pool!.query<{ id: string; topic: string; aggregateId: string; idempotencyKey: string; payload: unknown }>(`SELECT "id","topic","aggregateId","idempotencyKey","payload"
        FROM "agent_outbox" WHERE "topic"='agent.turn.dlq' AND "aggregateId"=$1 AND "payload"->>'turnId'=$2
        ORDER BY "id" LIMIT 2`, [sessionId, fixture.turnId])
      expect(dlq.rows).toHaveLength(1)
      expect(dlq.rows[0]).toMatchObject({ topic: "agent.turn.dlq", aggregateId: sessionId,
        idempotencyKey: `turn-dlq:${fixture.turnId}:5:max_retries_exhausted`,
        payload: { turnId: fixture.turnId, sessionId, ownerId: recoveryOwner, attemptsMade: 5,
          reason_code: "max_retries_exhausted", error_code: "turn_execution_error" } })

      const finalExecutionCount = runtimeAttempts.length
      const completedJobId = completedRecoveryJob.id
      const completedJobData = completedRecoveryJob.data
      if (!completedJobId) throw new Error("Committed final DLQ Bull job has no stable ID")
      await queue.pause()
      await completedRecoveryJob.retry("completed")
      const duplicateJob = await queue.getJob(completedJobId)
      if (!duplicateJob) throw new Error("Committed final DLQ job was not retained for exact redelivery")
      expect({ id: duplicateJob.id, data: duplicateJob.data }).toEqual({ id: completedJobId, data: completedJobData })
      const duplicateOutcome = duplicateJob.waitUntilFinished(events, WAIT_TIMEOUT_MS)
      await queue.resume()
      expect(await duplicateOutcome).toMatchObject({ status: "skipped", reasonCode: "lease_not_available" })
      expect(await readTerminalSettlementReplaySnapshot(fixture)).toEqual(finalSettlement)
      expect(runtimeAttempts).toHaveLength(finalExecutionCount)
      expect({ modelStreamCount, toolActionCount }).toEqual({ modelStreamCount: 1, toolActionCount: 1 })
      const dlqAfterReplay = await pool!.query<{ id: string; topic: string; aggregateId: string; idempotencyKey: string; payload: unknown }>(`SELECT "id","topic","aggregateId","idempotencyKey","payload"
        FROM "agent_outbox" WHERE "topic"='agent.turn.dlq' AND "aggregateId"=$1 AND "payload"->>'turnId'=$2
        ORDER BY "id" LIMIT 2`, [sessionId, fixture.turnId])
      expect(dlqAfterReplay.rows).toEqual(dlq.rows)
    } finally {
      await worker?.close().catch(() => undefined)
      await events.close().catch(() => undefined)
      await queue.obliterate({ force: true }).catch(() => undefined)
      await queue.close().catch(() => undefined)
      await Promise.all([queueConnection.quit().catch(() => undefined), workerConnection.quit().catch(() => undefined), eventsConnection.quit().catch(() => undefined)])
      try {
        const { closeSharedRedisConnections } = await import("../../redis.js")
        await closeSharedRedisConnections()
      } finally {
        if (priorRedisUrl === undefined) delete process.env.REDIS_URL
        else process.env.REDIS_URL = priorRedisUrl
        await runtime.close()
      }
    }
  }, 120_000)

  itProtectedPgRedis("commits an exact null-Root final failure and Session-scoped DLQ through the Bull processor", async () => {
    if (process.env.AGENT_TURN_REDIS_TEST_URL && process.env.AGENT_TURN_REDIS_TEST_URL !== PROTECTED_REDIS_URL) {
      throw new Error("Protected terminal recovery requires the disposable Redis database")
    }
    const userId = await createUser(), sessionId = await createSession(userId)
    const turnId = `history-null-root-turn-${randomUUID()}`, ownerId = `history-null-root-worker-${suffix}`
    const goal = "Synthetic terminal failure for a queued Turn without a Root"
    await pool!.query(`INSERT INTO "agent_turns" ("id","sessionId","userId","status","source","input","modelProfileSnapshot",
      "toolPolicySnapshot","budgetSnapshot","rootTaskId","updatedAt")
      VALUES ($1,$2,$3,'queued','user',$4::jsonb,$5::jsonb,$6::jsonb,$7::jsonb,NULL,CURRENT_TIMESTAMP)`,
    [turnId, sessionId, userId, JSON.stringify({ goal }), JSON.stringify({ provider: "fixture", model: "fixture" }),
      JSON.stringify({ capabilities: [], role: "orchestrator" }), JSON.stringify({ limits: { maxSteps: 1, maxToolCalls: 1 } })])
    const generation = await inLocatorHistoryTransaction(userId, (client, lock) => bumpRootTaskHistoryEligibleSourceGeneration(client,
      { userId, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }, lock))
    expect(generation).toEqual({ status: "exact", generation: "1" })

    let clientSequence = 0, transactionSequence = 0
    const transactionByClient = new Map<number, number>()
    const committedTransactions = new Set<number>()
    const terminalWrites: Array<{ kind: "failed-turn" | "dlq"; clientId: number; transactionId: number | undefined }> = []
    const guardedPool = {
      connect: async () => {
        const client = await pool!.connect(), clientId = ++clientSequence
        return new Proxy(client, { get(target, property) {
          if (property === "query") return async (query: unknown, values?: readonly unknown[]) => {
            const sql = typeof query === "string" ? query : ""
            if (sql === "BEGIN") transactionByClient.set(clientId, ++transactionSequence)
            const result = await target.query(query as never, values as never)
            const transactionId = transactionByClient.get(clientId)
            if (sql.includes('UPDATE "agent_turns"') && values?.[4] === "failed") {
              terminalWrites.push({ kind: "failed-turn", clientId, transactionId })
            }
            if (sql.includes('INSERT INTO "agent_outbox"') && values?.[1] === "agent.turn.dlq") {
              terminalWrites.push({ kind: "dlq", clientId, transactionId })
            }
            if (sql === "COMMIT" && transactionId !== undefined) committedTransactions.add(transactionId)
            if (sql === "COMMIT" || sql === "ROLLBACK") transactionByClient.delete(clientId)
            return result
          }
          const value = Reflect.get(target, property, target) as unknown
          return typeof value === "function" ? value.bind(target) : value
        } })
      },
      query: pool!.query.bind(pool!),
    } as unknown as Pool

    const priorRedisUrl = process.env.REDIS_URL
    let queueConnection: Redis | undefined, workerConnection: Redis | undefined, eventsConnection: Redis | undefined
    let queue: Queue | undefined, events: QueueEvents | undefined, worker: Worker | undefined
    let closeRuntime: (() => Promise<void>) | undefined
    try {
      process.env.REDIS_URL = PROTECTED_REDIS_URL
      const { createCanonicalTurnRuntime } = await import("../canonical-turn-runtime.js")
      const runtime = await createCanonicalTurnRuntime(guardedPool, {
        workerId: `history-null-root-runtime-${suffix}`, privateTerminalHistoryMaintenance: true,
      })
      closeRuntime = () => runtime.close()
      if (!runtime.terminalLocatorOptions) throw new Error("Canonical runtime did not expose its private terminal-maintenance capability")
      const queueName = `history-null-root-${suffix}`
      queueConnection = new Redis(PROTECTED_REDIS_URL, { maxRetriesPerRequest: null, enableReadyCheck: false })
      workerConnection = new Redis(PROTECTED_REDIS_URL, { maxRetriesPerRequest: null, enableReadyCheck: false })
      eventsConnection = new Redis(PROTECTED_REDIS_URL, { maxRetriesPerRequest: null, enableReadyCheck: false })
      queue = new Queue(queueName, { connection: queueConnection, skipVersionCheck: true })
      events = new QueueEvents(queueName, { connection: eventsConnection, skipVersionCheck: true })
      const { runTurnJob } = await import("../turns/turn-queue.js")
      let executorCalls = 0
      const attemptNumbers: number[] = []
      const fixedFailure = new Error("synthetic_null_root_terminal_failure")
      worker = new Worker(queueName, job => runTurnJob(job, {
        pool: guardedPool, requireCanonicalAutomationMode: true, terminalLocatorOptions: runtime.terminalLocatorOptions,
        execute: async () => {
          executorCalls += 1
          attemptNumbers.push(job.attemptsMade)
          throw fixedFailure
        },
      }), { connection: workerConnection, concurrency: 1, skipVersionCheck: true })
      await Promise.all([queue.waitUntilReady(), events.waitUntilReady(), worker.waitUntilReady()])
      const { recoverTurnQueue, turnJobId } = await import("../turns/recovery-scanner.js")
      expect(await recoverTurnQueue(guardedPool, queue, ownerId)).toMatchObject({ reclaimed: 0, dispatched: 1 })
      const jobId = turnJobId(turnId, 0), job = await queue.getJob(jobId)
      if (!job) throw new Error("Null-Root canonical dispatch was not queued")
      expect(await job.waitUntilFinished(events, 60_000)).toEqual({ status: "dead_lettered", reasonCode: "max_retries_exhausted" })
      const completedJob = await queue.getJob(jobId)
      if (!completedJob) throw new Error("Completed null-Root Bull job was not retained")
      expect({ state: await completedJob.getState(), attemptsMade: completedJob.attemptsMade, executorCalls, attemptNumbers })
        .toEqual({ state: "completed", attemptsMade: 5, executorCalls: 5, attemptNumbers: [0, 1, 2, 3, 4] })

      const failedTurnWrites = terminalWrites.filter(write => write.kind === "failed-turn")
      const dlqWrites = terminalWrites.filter(write => write.kind === "dlq")
      expect(failedTurnWrites).toHaveLength(1)
      expect(dlqWrites).toHaveLength(1)
      const failedTurnWrite = failedTurnWrites[0]!, dlqWrite = dlqWrites[0]!
      if (failedTurnWrite.transactionId === undefined || dlqWrite.transactionId !== failedTurnWrite.transactionId) {
        throw new Error("Failed Turn and DLQ were not written in the same observed transaction")
      }
      expect(dlqWrite.clientId).toBe(failedTurnWrite.clientId)
      expect(committedTransactions.has(failedTurnWrite.transactionId)).toBe(true)

      const turn = await pool!.query<{ rootTaskId: string | null; status: string; leaseOwnerId: string | null;
        leaseExpiresAt: Date | null; terminalEventId: string | null; terminalWitnessEventId: string | null; terminalWitnessXid8: string | null }>(
        `SELECT "rootTaskId","status","leaseOwnerId","leaseExpiresAt","terminalEventId","terminalWitnessEventId",
          "terminalWitnessXid8"::text FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3`,
        [turnId, sessionId, userId])
      expect(turn.rows).toEqual([{ rootTaskId: null, status: "failed", leaseOwnerId: null, leaseExpiresAt: null,
        terminalEventId: null, terminalWitnessEventId: null, terminalWitnessXid8: null }])
      const roots = await pool!.query<{ count: string }>(`SELECT COUNT(*)::text AS "count" FROM "sub_agent_tasks"
        WHERE "sessionId"=$1 AND "turnId"=$2`, [sessionId, turnId])
      expect(roots.rows[0]?.count).toBe("0")
      const directory = await pool!.query<{ generation: string | null; generationRows: string; candidates: string; runs: string }>(`SELECT
        (SELECT "generation"::text FROM "agent_root_history_eligible_source_generations" WHERE "userId"=$1 AND "semanticsVersion"=$2) AS "generation",
        (SELECT COUNT(*)::text FROM "agent_root_history_eligible_source_generations" WHERE "userId"=$1 AND "semanticsVersion"=$2) AS "generationRows",
        (SELECT COUNT(*)::text FROM "agent_root_history_eligible_candidates" WHERE "userId"=$1 AND "sessionId"=$3) AS "candidates",
        (SELECT COUNT(*)::text FROM "agent_root_history_session_runs" WHERE "userId"=$1 AND "sessionId"=$3) AS "runs"`,
      [userId, OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, sessionId])
      expect(directory.rows[0]).toEqual({ generation: "1", generationRows: "1", candidates: "0", runs: "0" })
      const beforeReplayChronology = await chronologyState(sessionId)
      expect(beforeReplayChronology).toMatchObject({ events: "0", outboxes: "0" })
      const dlq = await pool!.query<{ id: string; topic: string; aggregateId: string; idempotencyKey: string; payload: unknown }>(`SELECT "id","topic","aggregateId","idempotencyKey","payload"
        FROM "agent_outbox" WHERE "topic"='agent.turn.dlq' AND "aggregateId"=$1 AND "payload"->>'turnId'=$2
        ORDER BY "id" LIMIT 2`, [sessionId, turnId])
      expect(dlq.rows).toHaveLength(1)
      expect(dlq.rows[0]).toMatchObject({ topic: "agent.turn.dlq", aggregateId: sessionId,
        idempotencyKey: `turn-dlq:${turnId}:5:max_retries_exhausted`,
        payload: { turnId, sessionId, ownerId, attemptsMade: 5, reason_code: "max_retries_exhausted", error_code: "turn_execution_error" } })

      const completedJobId = completedJob.id, completedJobData = completedJob.data
      if (!completedJobId) throw new Error("Completed null-Root Bull job has no stable ID")
      await queue.pause()
      await completedJob.retry("completed")
      const duplicateJob = await queue.getJob(completedJobId)
      if (!duplicateJob) throw new Error("Completed null-Root Bull job was not retained for exact redelivery")
      expect({ id: duplicateJob.id, data: duplicateJob.data }).toEqual({ id: completedJobId, data: completedJobData })
      const duplicateOutcome = duplicateJob.waitUntilFinished(events, WAIT_TIMEOUT_MS)
      await queue.resume()
      expect(await duplicateOutcome).toMatchObject({ status: "skipped", reasonCode: "lease_not_available" })
      expect(executorCalls).toBe(5)
      const turnAfterReplay = await pool!.query(`SELECT "rootTaskId","status","leaseOwnerId","leaseExpiresAt","terminalEventId","terminalWitnessEventId",
        "terminalWitnessXid8"::text FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3`, [turnId, sessionId, userId])
      expect(turnAfterReplay.rows).toEqual(turn.rows)
      expect(turnAfterReplay.rowCount).toBe(turn.rowCount)
      const dlqAfterReplay = await pool!.query(`SELECT "id","topic","aggregateId","idempotencyKey","payload" FROM "agent_outbox"
        WHERE "topic"='agent.turn.dlq' AND "aggregateId"=$1 AND "payload"->>'turnId'=$2 ORDER BY "id" LIMIT 2`,
      [sessionId, turnId])
      expect(dlqAfterReplay.rows).toEqual(dlq.rows)
      expect(dlqAfterReplay.rowCount).toBe(dlq.rowCount)
      expect(await chronologyState(sessionId)).toEqual(beforeReplayChronology)
      expect(await pool!.query(`SELECT (SELECT COUNT(*)::text FROM "agent_root_history_eligible_candidates" WHERE "userId"=$1 AND "sessionId"=$2) AS candidates,
        (SELECT COUNT(*)::text FROM "agent_root_history_session_runs" WHERE "userId"=$1 AND "sessionId"=$2) AS runs`, [userId, sessionId]))
        .toMatchObject({ rows: [{ candidates: "0", runs: "0" }] })
    } finally {
      await worker?.close().catch(() => undefined)
      await events?.close().catch(() => undefined)
      await queue?.obliterate({ force: true }).catch(() => undefined)
      await queue?.close().catch(() => undefined)
      await Promise.all([queueConnection?.quit().catch(() => undefined), workerConnection?.quit().catch(() => undefined),
        eventsConnection?.quit().catch(() => undefined)])
      try {
        const { closeSharedRedisConnections } = await import("../../redis.js")
        await closeSharedRedisConnections()
      } finally {
        if (priorRedisUrl === undefined) delete process.env.REDIS_URL
        else process.env.REDIS_URL = priorRedisUrl
        await closeRuntime?.()
      }
    }
  }, 120_000)

  it("serializes revocation-first authorization and keeps failed marker writes atomic", async () => {
    const userId = await createUser(), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    await setConsent(userId, true, 0)
    const blocker: PoolClient = await pool!.connect()
    await blocker.query("BEGIN")
    await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended('applymate:agent-task-history-memory:' || $1::text, 0))", [userId])
    let revoke: Promise<unknown> | undefined, authorize: Promise<unknown> | undefined
    try {
      revoke = setConsent(userId, false, 1)
      await waitForAdvisoryWait(prismaApplication)
      const callback: AuthorizedRootTaskHistoryWork<string> = async (_client, _authorization, allowed) => {
        expect(allowed).toBe(false)
        return "ordinary context still built"
      }
      authorize = withContextTransaction(fixture, callback)
      await waitForAdvisoryWait(workerApplication)
      await blocker.query("COMMIT")
      const [revoked, result] = await Promise.all([revoke, authorize]) as [unknown, Awaited<typeof authorize>]
      expect(revoked).toEqual({ enabled: false, version: 2 })
      expect(result).toMatchObject({ historyReadAllowed: false, workResult: "ordinary context still built",
        authorization: { consentEnabled: false, consentVersion: 2 } })
      expect(await countMarkers(sessionId)).toMatchObject({ events: "1", outboxes: "1", eventSequence: "1" })
    } finally {
      await blocker.query("ROLLBACK").catch(() => undefined)
      blocker.release()
      await Promise.allSettled([...(revoke ? [revoke] : []), ...(authorize ? [authorize] : [])])
    }

    const failedUser = await createUser(), failedSession = await createSession(failedUser), failedFixture = await createTurn(failedUser, failedSession)
    await setConsent(failedUser, true, 0)
    await expect(withContextTransaction(failedFixture, async () => {
      throw new Error("simulate context snapshot failure")
    })).rejects.toThrow("simulate context snapshot failure")
    expect(await countMarkers(failedSession)).toMatchObject({ events: "0", outboxes: "0", eventSequence: "0" })
  })

  it("pins before revoke when Worker owns the lock, and disables a later Session", async () => {
    const userId = await createUser(), sessionId = await createSession(userId), first = await createTurn(userId, sessionId)
    await setConsent(userId, true, 0)
    const entered = deferred<void>(), release = deferred<void>()
    const authorization = withContextTransaction(first, async (_client, _authorization, allowed) => {
      expect(allowed).toBe(true)
      entered.resolve(); await release.promise; return "authorized while lock held"
    })
    await entered.promise
    const revocation = setConsent(userId, false, 1)
    await waitForAdvisoryWait(prismaApplication)
    release.resolve()
    const [result, revoked] = await Promise.all([authorization, revocation])
    expect(result).toMatchObject({ historyReadAllowed: true, workResult: "authorized while lock held",
      authorization: { consentEnabled: true, consentVersion: 1 } })
    expect(revoked).toEqual({ enabled: false, version: 2 })

    const laterSession = await createSession(userId), later = await createTurn(userId, laterSession)
    const laterResult = await withContextTransaction(later, async (_client, _authorization, allowed) => {
      expect(allowed).toBe(false)
      return "ordinary context"
    })
    expect(laterResult).toMatchObject({ historyReadAllowed: false, workResult: "ordinary context",
      authorization: { consentEnabled: false, consentVersion: 2 } })
    expect(await countMarkers(laterSession)).toMatchObject({ events: "1", outboxes: "1", eventSequence: "1" })
  })

  it("rechecks current search consent on every read and never reauthorizes an old Session", async () => {
    const userId = await createUser(), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    const enabled = await setSearchConsent(userId, true, 0)
    await setSearchSnapshot(userId, sessionId, true, enabled.version)
    const previousGate = process.env.ENABLE_AGENT_SEARCH_FOOTPRINT_MEMORY
    process.env.ENABLE_AGENT_SEARCH_FOOTPRINT_MEMORY = "1"
    try {
      const read = () => withContextTransaction(fixture, async (_client, _authorization, _historyAllowed, searchAllowed) => searchAllowed)
      expect((await read()).searchFootprintReadAllowed).toBe(true)
      const revoked = await setSearchConsent(userId, false, enabled.version)
      expect((await read()).searchFootprintReadAllowed).toBe(false)
      const reenabled = await setSearchConsent(userId, true, revoked.version)
      expect(reenabled).toEqual({ enabled: true, version: revoked.version + 1 })
      expect((await read()).searchFootprintReadAllowed).toBe(false)

      const newSession = await createSession(userId), newFixture = await createTurn(userId, newSession)
      await setSearchSnapshot(userId, newSession, true, reenabled.version)
      const previousGateForOff = process.env.ENABLE_AGENT_SEARCH_FOOTPRINT_MEMORY
      delete process.env.ENABLE_AGENT_SEARCH_FOOTPRINT_MEMORY
      try { expect((await withContextTransaction(newFixture, async () => "ordinary context")).searchFootprintReadAllowed).toBe(false) }
      finally { process.env.ENABLE_AGENT_SEARCH_FOOTPRINT_MEMORY = previousGateForOff }
      expect((await withContextTransaction(newFixture, async () => "ordinary context")).searchFootprintReadAllowed).toBe(true)

      const legacySession = await createSession(userId), legacy = await createTurn(userId, legacySession)
      expect((await withContextTransaction(legacy, async () => "ordinary context")).searchFootprintReadAllowed).toBe(false)
    } finally {
      if (previousGate === undefined) delete process.env.ENABLE_AGENT_SEARCH_FOOTPRINT_MEMORY
      else process.env.ENABLE_AGENT_SEARCH_FOOTPRINT_MEMORY = previousGate
    }
  })

  it("keeps matching old and new Sessions denied at the exhausted version after terminal opt-out", async () => {
    const userId = await createUser(), maxVersion = 2_147_483_647
    await setConsent(userId, true, 0)
    await pool!.query(`UPDATE "User" SET "agentSearchFootprintMemoryEnabled"=TRUE,
      "agentSearchFootprintMemoryConsentVersion"=$2 WHERE "id"=$1`, [userId, maxVersion])

    const oldSession = await createSession(userId), oldFixture = await createTurn(userId, oldSession)
    await setSearchSnapshot(userId, oldSession, true, maxVersion)
    const newSession = await createSession(userId), newFixture = await createTurn(userId, newSession)
    await setSearchSnapshot(userId, newSession, true, maxVersion)

    const previousGate = process.env.ENABLE_AGENT_SEARCH_FOOTPRINT_MEMORY
    process.env.ENABLE_AGENT_SEARCH_FOOTPRINT_MEMORY = "1"
    try {
      const read = (fixture: Fixture) => withContextTransaction(fixture,
        async (_client, _authorization, historyAllowed, searchAllowed) => ({ historyAllowed, searchAllowed }))
      for (const fixture of [oldFixture, newFixture]) {
        const result = await read(fixture)
        expect(result.historyReadAllowed).toBe(true)
        expect(result.searchFootprintReadAllowed).toBe(false)
        expect(result.workResult).toEqual({ historyAllowed: true, searchAllowed: false })
      }

      const revoked = await pool!.query<{ enabled: boolean; version: number }>(`UPDATE "User"
        SET "agentSearchFootprintMemoryEnabled"=FALSE
        WHERE "id"=$1 AND "agentSearchFootprintMemoryEnabled"=TRUE
          AND "agentSearchFootprintMemoryConsentVersion"=$2
        RETURNING "agentSearchFootprintMemoryEnabled" AS "enabled",
          "agentSearchFootprintMemoryConsentVersion" AS "version"`, [userId, maxVersion])
      expect(revoked.rows[0]).toEqual({ enabled: false, version: maxVersion })

      for (const fixture of [oldFixture, newFixture]) {
        const result = await read(fixture)
        expect(result.historyReadAllowed).toBe(true)
        expect(result.searchFootprintReadAllowed).toBe(false)
        expect(result.workResult).toEqual({ historyAllowed: true, searchAllowed: false })
      }
    } finally {
      if (previousGate === undefined) delete process.env.ENABLE_AGENT_SEARCH_FOOTPRINT_MEMORY
      else process.env.ENABLE_AGENT_SEARCH_FOOTPRINT_MEMORY = previousGate
    }
  })

  it("serializes a search-footprint read with an in-flight revocation", async () => {
    const userId = await createUser(), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    const enabled = await setSearchConsent(userId, true, 0)
    await setSearchSnapshot(userId, sessionId, true, enabled.version)
    const previousGate = process.env.ENABLE_AGENT_SEARCH_FOOTPRINT_MEMORY
    process.env.ENABLE_AGENT_SEARCH_FOOTPRINT_MEMORY = "1"
    const entered = deferred<void>(), release = deferred<void>()
    let revocation: Promise<unknown> | undefined
    const read = withContextTransaction(fixture, async (_client, _authorization, _historyAllowed, searchAllowed) => {
      expect(searchAllowed).toBe(true)
      entered.resolve()
      await release.promise
      return "authorized before revocation"
    })
    try {
      await entered.promise
      revocation = setSearchConsent(userId, false, enabled.version)
      await waitForAdvisoryWait(prismaApplication)
      release.resolve()
      const [readResult, revoked] = await Promise.all([read, revocation])
      expect(readResult.searchFootprintReadAllowed).toBe(true)
      expect(revoked).toEqual({ enabled: false, version: enabled.version + 1 })
      expect((await withContextTransaction(fixture, async () => "ordinary context")).searchFootprintReadAllowed).toBe(false)
    } finally {
      release.resolve()
      await Promise.allSettled([read, ...(revocation ? [revocation] : [])])
      if (previousGate === undefined) delete process.env.ENABLE_AGENT_SEARCH_FOOTPRINT_MEMORY
      else process.env.ENABLE_AGENT_SEARCH_FOOTPRINT_MEMORY = previousGate
    }
  })

  it("rejects a lease owned by one user when its Session and eligible snapshot belong to another", async () => {
    const leaseOwnerId = await createUser(), sessionOwnerId = await createUser()
    const sessionId = await createSession(sessionOwnerId), fixture = await createTurn(sessionOwnerId, sessionId)
    await setSearchConsent(leaseOwnerId, true, 0)
    const sessionConsent = await setSearchConsent(sessionOwnerId, true, 0)
    await setSearchSnapshot(sessionOwnerId, sessionId, true, sessionConsent.version)
    const previousGate = process.env.ENABLE_AGENT_SEARCH_FOOTPRINT_MEMORY
    process.env.ENABLE_AGENT_SEARCH_FOOTPRINT_MEMORY = "1"
    const client = await pool!.connect()
    let workStarted = false
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED")
      const foreignInput = { ...workerInput(fixture), scope: { userId: leaseOwnerId },
        lease: { ...fixture.lease, userId: leaseOwnerId } }
      await expect(withRootTaskHistorySessionAuthorization(client, foreignInput, async () => {
        workStarted = true
        return "must not read"
      })).rejects.toMatchObject({ code: "lease_lost" })
      expect(workStarted).toBe(false)
    } finally {
      await client.query("ROLLBACK").catch(() => undefined)
      client.release()
      if (previousGate === undefined) delete process.env.ENABLE_AGENT_SEARCH_FOOTPRINT_MEMORY
      else process.env.ENABLE_AGENT_SEARCH_FOOTPRINT_MEMORY = previousGate
    }
  })

  it("serializes Session snapshot creation with a concurrent consent opt-in", async () => {
    const userId = await createUser(), sessionId = `history-consent-session-${randomUUID()}`
    sessions.add(sessionId)
    const entered = deferred<{ enabled: boolean; version: number }>(), release = deferred<void>()
    let mutation: Promise<unknown> | undefined
    const creation = withAgentSearchFootprintSessionSnapshot(prisma!, userId, async (
      tx: { agentSession: { create(args: { data: Record<string, unknown> }): Promise<unknown> } },
      snapshot: { enabled: boolean; version: number },
    ) => {
      await tx.agentSession.create({ data: {
        id: sessionId, userId, goal: "Snapshot race integration", status: "running", source: "test",
        ...sessionSnapshotFields(snapshot),
      } })
      entered.resolve(snapshot)
      await release.promise
      return snapshot
    })
    try {
      await expect(entered.promise).resolves.toEqual({ enabled: false, version: 0 })
      mutation = setSearchConsent(userId, true, 0)
      await waitForAdvisoryWait(prismaApplication)
      release.resolve()
      const [snapshot, updated] = await Promise.all([creation, mutation])
      expect(snapshot).toEqual({ enabled: false, version: 0 })
      expect(updated).toEqual({ enabled: true, version: 1 })
      const row = await pool!.query<{ snapshotEnabled: boolean; snapshotVersion: number }>(`SELECT
        "searchFootprintMemoryEnabledAtCreation" AS "snapshotEnabled",
        "searchFootprintMemoryConsentVersionAtCreation" AS "snapshotVersion"
        FROM "agent_sessions" WHERE "id"=$1 AND "userId"=$2`, [sessionId, userId])
      expect(row.rows[0]).toEqual({ snapshotEnabled: false, snapshotVersion: 0 })
      const consent = await pool!.query<{ consentEnabled: boolean; consentVersion: number }>(`SELECT
        "agentSearchFootprintMemoryEnabled" AS "consentEnabled",
        "agentSearchFootprintMemoryConsentVersion" AS "consentVersion" FROM "User" WHERE "id"=$1`, [userId])
      expect(consent.rows[0]).toEqual({ consentEnabled: true, consentVersion: 1 })
    } finally {
      release.resolve()
      await Promise.allSettled([creation, ...(mutation ? [mutation] : [])])
    }
  })

  it("binds sanitized accepted-steer identity to its input, item, and allocated sequence", async () => {
    const userId = await createUser(), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    await setConsent(userId, true, 0)
    const first = await acceptSteerThroughEventProducer(fixture, "49129422-9422-4922-8922-491294229422", "415-555-0100", "Prefer platform engineering roles.")
    const second = await acceptSteerThroughEventProducer(fixture, "49129422-9422-4922-8922-491294229423", "candidate+491234567890@example.test", "Keep the search focused on backend roles.")
    const accepted = [first, second]
    for (const record of accepted) {
      expect(redactSensitiveText(record.inputId)).not.toBe(record.inputId)
      const rows = await pool!.query<{ inputId: string; inputSequence: string; eventSequence: string; eventItemId: string; taskId: string | null; payload: unknown; itemId: string; itemContent: unknown }>(
        `SELECT input."id" AS "inputId", input."acceptedSequence"::text AS "inputSequence", event."sequence"::text AS "eventSequence",
          event."itemId" AS "eventItemId", event."taskId", event."payload", item."id" AS "itemId", item."content" AS "itemContent"
        FROM "agent_inputs" AS input JOIN "agent_events" AS event ON event."sessionId"=input."sessionId"
          AND event."turnId"=input."targetTurnId" AND event."sequence"=input."acceptedSequence" AND event."type"='input.accepted'
        JOIN "agent_items" AS item ON item."id"=event."itemId" AND item."sessionId"=event."sessionId" AND item."turnId"=event."turnId"
        WHERE input."id"=$1 AND event."id"=$2`, [record.inputId, record.eventId])
      expect(rows.rows).toHaveLength(1)
      const row = rows.rows[0]!
      expect(row).toMatchObject({ inputId: record.inputId, inputSequence: record.sequence.toString(),
        eventSequence: record.sequence.toString(), eventItemId: record.itemId, taskId: null, itemId: record.itemId,
        payload: record.expectedPayload })
      expect(row.payload).toMatchObject({ inputId: record.inputId, clientMessageId: redactSensitiveText(record.clientMessageId),
        delivery: "steer", source: "user", disposition: "steered" })
      expect(JSON.stringify(row.payload)).not.toContain(record.clientMessageId)
      expect(row.itemContent).toMatchObject({ clientMessageId: record.clientMessageId, source: "user", disposition: "steered" })
    }

    const redactedCollisionId = redactSensitiveText(first.inputId)
    expect(redactedCollisionId).toBe(redactSensitiveText(second.inputId))
    expect(redactedCollisionId).not.toBe(first.inputId)
    expect(redactedCollisionId).not.toBe(second.inputId)
    await setAcceptedEventInputId(first.eventId, redactedCollisionId)
    await setAcceptedEventInputId(second.eventId, redactedCollisionId)
    const collisionBindings = await pool!.query<{ inputId: string; inputSequence: string; eventSequence: string; eventItemId: string; projectedInputId: string }>(
      `SELECT input."id" AS "inputId", input."acceptedSequence"::text AS "inputSequence", event."sequence"::text AS "eventSequence",
        event."itemId" AS "eventItemId", event."payload"->>'inputId' AS "projectedInputId"
      FROM "agent_inputs" AS input JOIN "agent_events" AS event ON event."sessionId"=input."sessionId"
        AND event."turnId"=input."targetTurnId" AND event."sequence"=input."acceptedSequence" AND event."type"='input.accepted'
      WHERE input."id"=ANY($1::text[]) AND event."id"=ANY($2::text[]) ORDER BY input."acceptedSequence" ASC`,
      [[first.inputId, second.inputId], [first.eventId, second.eventId]])
    expect(collisionBindings.rows).toEqual(accepted.map(record => ({ inputId: record.inputId,
      inputSequence: record.sequence.toString(), eventSequence: record.sequence.toString(), eventItemId: record.itemId,
      projectedInputId: redactedCollisionId })))
    expect(await readSteerEvidence(fixture)).toEqual({ kind: "accepted_steer" })
    await setAcceptedEventInputId(first.eventId, first.inputId)
    await setAcceptedEventInputId(second.eventId, second.inputId)

    await pool!.query(`UPDATE "agent_events" SET "taskId"=$1 WHERE "id"=$2`, [fixture.rootTaskId, first.eventId])
    expect(await readSteerEvidence(fixture)).toEqual({ kind: "unsafe" })
    await pool!.query(`UPDATE "agent_events" SET "taskId"=NULL WHERE "id"=$1`, [first.eventId])

    await pool!.query(`UPDATE "agent_events" SET "itemId"=$1 WHERE "id"=$2`, [second.itemId, first.eventId])
    expect(await readSteerEvidence(fixture)).toEqual({ kind: "unsafe" })
    await pool!.query(`UPDATE "agent_events" SET "itemId"=$1 WHERE "id"=$2`, [first.itemId, first.eventId])

    await pool!.query(`UPDATE "agent_events" SET "sequence"=$1 WHERE "id"=$2`, [first.sequence + 10_000n, first.eventId])
    expect(await readSteerEvidence(fixture)).toEqual({ kind: "unsafe" })
    await pool!.query(`UPDATE "agent_events" SET "sequence"=$1 WHERE "id"=$2`, [first.sequence, first.eventId])

    await pool!.query(`UPDATE "agent_events" SET "payload"=jsonb_set("payload",'{inputId}',to_jsonb($1::text)) WHERE "id"=$2`, [second.inputId, first.eventId])
    expect(await readSteerEvidence(fixture)).toEqual({ kind: "unsafe" })
    await pool!.query(`UPDATE "agent_events" SET "payload"=$1::jsonb WHERE "id"=$2`, [JSON.stringify(first.expectedPayload), first.eventId])
    expect(await readSteerEvidence(fixture)).toEqual({ kind: "accepted_steer" })

    const context = await withContextTransaction(fixture, async (client, _authorization, allowed) => {
      expect(allowed).toBe(true)
      return buildAndClassifyContext(client, fixture, allowed)
    })
    expect(context.workResult.context.inputThroughSequence).toBe(second.sequence)
    expect(context.workResult.context.consumedInputIds).toEqual(expect.arrayContaining([first.inputId, second.inputId]))
    expect(context.workResult.steerEvidence).toEqual({ kind: "accepted_steer" })
    expect(context.workResult.crossSessionReadAllowed).toBe(false)
  })

  it("treats a steer accepted before context claim as a cross-session history barrier", async () => {
    const userId = await createUser(), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    await setConsent(userId, true, 0)
    const acceptedSequence = await acceptSteer(fixture, randomUUID(), "Prefer platform engineering roles.")
    const result = await withContextTransaction(fixture, async (client, _authorization, allowed) => {
      expect(allowed).toBe(true)
      return buildAndClassifyContext(client, fixture, allowed)
    })
    expect(result.historyReadAllowed).toBe(true)
    expect(result.workResult.context.inputThroughSequence).toBe(acceptedSequence)
    expect(result.workResult.context.consumedInputIds).toHaveLength(1)
    expect(result.workResult.steerEvidence).toEqual({ kind: "accepted_steer" })
    expect(result.workResult.crossSessionReadAllowed).toBe(false)
  })

  it("keeps a steer blocked behind context invisible to this Step and visible to the next", async () => {
    const userId = await createUser(), sessionId = await createSession(userId), first = await createTurn(userId, sessionId)
    await setConsent(userId, true, 0)
    const entered = deferred<{ pid: number; result: Awaited<ReturnType<typeof buildAndClassifyContext>> }>()
    const release = deferred<void>()
    let acceptance: Promise<bigint> | undefined
    const current = withContextTransaction(first, async (client, _authorization, allowed) => {
      const pid = Number((await client.query<{ pid: number }>("SELECT pg_backend_pid()::int AS pid")).rows[0]?.pid)
      if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("Could not read context backend id")
      const result = await buildAndClassifyContext(client, first, allowed)
      entered.resolve({ pid, result })
      await release.promise
      return result
    })
    try {
      const held = await entered.promise
      expect(held.result).toMatchObject({ crossSessionReadAllowed: true, steerEvidence: { kind: "no_accepted_steer" },
        context: { inputThroughSequence: 0n, consumedInputIds: [] } })
      const steerId = randomUUID()
      acceptance = acceptSteer(first, steerId, "Prioritise jobs with platform ownership.")
      await waitForBlockedBy(ACCEPTANCE_APPLICATION, held.pid)
      release.resolve()
      const [currentResult, acceptedSequence] = await Promise.all([current, acceptance])
      expect(currentResult).toMatchObject({ historyReadAllowed: true,
        workResult: { crossSessionReadAllowed: true, steerEvidence: { kind: "no_accepted_steer" } } })

      const next = await createNextStep(first)
      const later = await withContextTransaction(next, async (client, _authorization, allowed) => {
        expect(allowed).toBe(true)
        return buildAndClassifyContext(client, next, allowed)
      })
      expect(later.historyReadAllowed).toBe(true)
      expect(later.workResult.context.inputThroughSequence).toBe(acceptedSequence)
      expect(later.workResult.context.consumedInputIds).toContain(steerId)
      expect(later.workResult.steerEvidence).toEqual({ kind: "accepted_steer" })
      expect(later.workResult.crossSessionReadAllowed).toBe(false)
    } finally {
      release.resolve()
      await Promise.allSettled([current, ...(acceptance ? [acceptance] : [])])
    }
  })

  it("orders a committed source terminal before a waiting current start and includes the outcome", async () => {
    const userId = await createUser()
    const sourceSession = await createSession(userId), currentSession = await createSession(userId)
    const source = await createTurn(userId, sourceSession), current = await createTurn(userId, currentSession)
    await addCanonicalTaskGraph(source)
    await Promise.all([setMatchingHistoryObjective(source), setMatchingHistoryObjective(current)])
    await setConsent(userId, true, 0)
    const prepared = await prepareCompletedStep(source)
    const sourceApp = `history-chrono-terminal-${suffix}`, currentApp = `history-chrono-start-${suffix}`
    const gate: PgGate = { sessionId: source.sessionId, point: "before_commit", reached: deferred<void>(), resume: deferred<void>() }
    const terminalStore = createPgTurnEngineStore(testPool(sourceApp, gate) as never)
    const terminal = recordSuccessfulTerminal(source, terminalStore, prepared.owner, new Date())
    try {
      await gate.reached.promise
      const currentStart = appendRootTurnStarted(current, testPool(currentApp))
      await waitForAdvisoryWait(currentApp)
      gate.resume.resolve()
      const [terminalEventId, startEvent] = await Promise.all([terminal, currentStart])
      const history = await readCrossSessionCandidates(current)
      expect(history.fence.currentStartWitness).toBeDefined()
      expect(history.candidates.map(candidate => candidate.turnId)).toContain(source.turnId)
      const candidate = history.candidates.find(value => value.turnId === source.turnId)
      expect(BigInt(candidate?.terminalXid8 ?? "0")).toBeLessThan(BigInt(history.fence.currentStartWitness!.xid8))
      expect(await readChronologyWitness({ userId, sessionId: source.sessionId, turnId: source.turnId,
        rootTaskId: source.rootTaskId, boundary: "root_terminal", boundaryEventId: terminalEventId })).toMatchObject({ eventId: expect.any(String) })
      expect(startEvent.id).toBeTruthy()
    } finally {
      gate.resume.resolve()
      await Promise.allSettled([terminal])
    }
  })

  it("excludes a late source terminal whose stale transaction timestamp is earlier", async () => {
    const userId = await createUser()
    const sourceSession = await createSession(userId), currentSession = await createSession(userId)
    const source = await createTurn(userId, sourceSession), current = await createTurn(userId, currentSession)
    await addCanonicalTaskGraph(source)
    await Promise.all([setMatchingHistoryObjective(source), setMatchingHistoryObjective(current)])
    await setConsent(userId, true, 0)
    const prepared = await prepareCompletedStep(source)
    const sourceApp = `history-chrono-late-terminal-${suffix}`, currentApp = `history-chrono-winning-start-${suffix}`
    const gate: PgGate = { sessionId: source.sessionId, point: "after_begin", reached: deferred<void>(), resume: deferred<void>() }
    const terminalStore = createPgTurnEngineStore(testPool(sourceApp, gate) as never)
    const terminal = recordSuccessfulTerminal(source, terminalStore, prepared.owner, new Date())
    try {
      await gate.reached.promise
      await new Promise(resolve => setTimeout(resolve, 25))
      const currentStart = await appendRootTurnStarted(current, testPool(currentApp))
      gate.resume.resolve()
      const terminalEventId = await terminal
      const history = await readCrossSessionCandidates(current)
      expect(history.fence.currentStartWitness).toBeDefined()
      expect(history.candidates.map(candidate => candidate.turnId)).not.toContain(source.turnId)
      const terminalWitness = await readChronologyWitness({ userId, sessionId: source.sessionId, turnId: source.turnId,
        rootTaskId: source.rootTaskId, boundary: "root_terminal", boundaryEventId: terminalEventId })
      expect(terminalWitness).toBeDefined()
      expect(BigInt(terminalWitness!.xid8)).toBeGreaterThan(BigInt(history.fence.currentStartWitness!.xid8))
      const times = await pool!.query<{ terminalAt: Date; currentStartAt: Date }>(`SELECT terminal."createdAt" AS "terminalAt",
        started."createdAt" AS "currentStartAt" FROM "agent_events" AS terminal, "agent_events" AS started
        WHERE terminal."id"=$1 AND started."id"=$2`, [terminalEventId, currentStart.id])
      expect(times.rows[0]?.terminalAt.getTime()).toBeLessThan(times.rows[0]?.currentStartAt.getTime() ?? 0)
    } finally {
      gate.resume.resolve()
      await Promise.allSettled([terminal])
    }
  })

  it("keeps generic failure history ineligible until release writes its terminal witness", async () => {
    const userId = await createUser()
    const sourceSession = await createSession(userId), currentSession = await createSession(userId)
    const source = await createTurn(userId, sourceSession), current = await createTurn(userId, currentSession)
    await addCanonicalTaskGraph(source)
    await Promise.all([setMatchingHistoryObjective(source), setMatchingHistoryObjective(current)])
    await setConsent(userId, true, 0)
    await appendRootTurnStarted(source)
    const failureKey = `turn:${source.turnId}:event:turn-failed:provider_error`
    await createPgTurnEngineStore(testPool(workerApplication) as never).appendEvent({
      owner: turnOwner(source), id: failureKey, itemId: null, type: "turn.failed", correlationId: source.turnId,
      causationId: null, idempotencyKey: failureKey,
      payload: { turnId: source.turnId, taskId: source.rootTaskId, errorCode: "provider_error", finalItemId: null },
    })
    const failedAt = new Date()
    await pool!.query(`UPDATE "sub_agent_tasks" SET "status"='failed',"failureReason"='provider_error',"result"=$1::jsonb,
      "leaseOwner"=NULL,"leaseExpiresAt"=NULL,"completedAt"=$2,"updatedAt"=$2
      WHERE "id"=$3 AND "sessionId"=$4 AND "turnId"=$5 AND "rootTaskId"=$3 AND "status"='running'`,
    [JSON.stringify({ status: "failed", stepCount: 1, toolCallCount: 0, finalItemId: null, waitId: null }), failedAt,
      source.rootTaskId, source.sessionId, source.turnId])
    const pending = await pool!.query<{ turnStatus: string; rootStatus: string; failureEvents: string }>(`SELECT turn."status" AS "turnStatus",
      root."status" AS "rootStatus", (SELECT COUNT(*)::text FROM "agent_events" AS event WHERE event."sessionId"=turn."sessionId"
        AND event."turnId"=turn."id" AND event."taskId"=root."id" AND event."type"='turn.failed') AS "failureEvents"
      FROM "agent_turns" AS turn JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId"
      WHERE turn."id"=$1 AND turn."sessionId"=$2`, [source.turnId, source.sessionId])
    expect(pending.rows[0]).toMatchObject({ turnStatus: "in_progress", rootStatus: "failed", failureEvents: "1" })
    expect(await readChronologyWitness({ userId, sessionId: source.sessionId, turnId: source.turnId,
      rootTaskId: source.rootTaskId, boundary: "root_terminal", boundaryEventId: failureKey })).toBeUndefined()

    await appendRootTurnStarted(current, testPool(`history-chrono-failure-start-${suffix}`))
    const beforeRelease = await readCrossSessionCandidates(current)
    expect(beforeRelease.candidates.map(candidate => candidate.turnId)).not.toContain(source.turnId)
    expect(await releaseTurnLease(testPool(`history-chrono-failure-release-${suffix}`) as never, source.lease, "failed", new Date())).toBe(true)
    const releasedWitness = await readChronologyWitness({ userId, sessionId: source.sessionId, turnId: source.turnId,
      rootTaskId: source.rootTaskId, boundary: "root_terminal", boundaryEventId: failureKey })
    expect(releasedWitness).toBeDefined()
    expect(BigInt(releasedWitness!.xid8)).toBeGreaterThan(BigInt(beforeRelease.fence.currentStartWitness!.xid8))
    const afterRelease = await readCrossSessionCandidates(current)
    expect(afterRelease.candidates.map(candidate => candidate.turnId)).not.toContain(source.turnId)
  })

  it.each(["failed", "interrupted"] as const)("commits the exact Root locator with a real opted-in %s lease release", async status => {
    const userId = await createUser(), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    await addCanonicalTaskGraph(fixture)
    const receipt = await prepareLocatorLeaseRelease(fixture, status)
    expect(await readChronologyWitness(receipt)).toBeUndefined()
    expect(await readReleaseLocatorState(fixture)).toMatchObject({
      status: "in_progress", terminalEventId: null, terminalWitnessEventId: null, terminalWitnessXid8: null,
    })

    expect(await releaseTurnLease(pool! as never, fixture.lease, status, new Date(), { persistTerminalLocator: true })).toBe(true)
    const witness = await readChronologyWitness(receipt)
    expect(witness).toBeDefined()
    expect(await readReleaseLocatorState(fixture)).toMatchObject({
      status, leaseOwnerId: null, terminalEventId: receipt.boundaryEventId,
      terminalWitnessEventId: witness!.eventId, terminalWitnessXid8: witness!.xid8, xidType: "xid8",
    })
    expect(await chronologyState(sessionId)).toMatchObject({ events: "1", outboxes: "1" })
  })

  it.each(["default", "missing graph", "mislinked graph"] as const)("keeps the existing lease release witness with %s", async mode => {
    const userId = await createUser(), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    if (mode !== "missing graph") await addCanonicalTaskGraph(fixture)
    if (mode === "mislinked graph") {
      const item = await pool!.query(`UPDATE "agent_items" SET "taskId"=NULL
        WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3 AND "taskId"=$4`,
      [taskGraphItemId(fixture.rootTaskId), sessionId, fixture.turnId, fixture.rootTaskId])
      expect(item.rowCount).toBe(1)
    }
    const receipt = await prepareLocatorLeaseRelease(fixture, "failed")
    const options = mode === "default" ? undefined : { persistTerminalLocator: true } as const
    expect(await releaseTurnLease(pool! as never, fixture.lease, "failed", new Date(), options)).toBe(true)
    expect(await readChronologyWitness(receipt)).toBeDefined()
    expect(await readReleaseLocatorState(fixture)).toMatchObject({
      status: "failed", leaseOwnerId: null, terminalEventId: null, terminalWitnessEventId: null, terminalWitnessXid8: null,
    })
    expect(await chronologyState(sessionId)).toMatchObject({ events: "1", outboxes: "1" })
  })

  it("rolls back the opted-in lease release and its witness outbox on a conflicting locator", async () => {
    const userId = await createUser(), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    await addCanonicalTaskGraph(fixture)
    const receipt = await prepareLocatorLeaseRelease(fixture, "failed")
    const seeded = await pool!.query(`UPDATE "agent_turns" SET "terminalEventId"='conflicting-event',
      "terminalWitnessEventId"='conflicting-witness', "terminalWitnessXid8"='18446744073709551615'::xid8
      WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3 AND "rootTaskId"=$4`,
    [fixture.turnId, sessionId, userId, fixture.rootTaskId])
    expect(seeded.rowCount).toBe(1)
    const locatorBefore = await readReleaseLocatorState(fixture), chronologyBefore = await chronologyState(sessionId)
    expect(locatorBefore?.status).toBe("in_progress")
    expect(chronologyBefore).toMatchObject({ events: "0", outboxes: "0" })

    await expect(releaseTurnLease(pool! as never, fixture.lease, "failed", new Date(), { persistTerminalLocator: true }))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(await readReleaseLocatorState(fixture)).toEqual(locatorBefore)
    expect(await chronologyState(sessionId)).toEqual(chronologyBefore)
    expect(await readChronologyWitness(receipt)).toBeUndefined()
  })

  it("seals the opted-in Root terminal locator atomically and replays only the exact tuple", async () => {
    const userId = await createUser(), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    await addCanonicalTaskGraph(fixture)
    await appendRootTurnStarted(fixture)
    const errorCode = "provider_error", failureKey = `turn:${fixture.turnId}:event:turn-failed:${errorCode}`
    const failure = await createPgTurnEngineStore(testPool(workerApplication) as never).appendEvent({
      owner: turnOwner(fixture), id: failureKey, itemId: null, type: "turn.failed", correlationId: fixture.turnId,
      causationId: null, idempotencyKey: failureKey,
      payload: { turnId: fixture.turnId, taskId: fixture.rootTaskId, errorCode, finalItemId: null },
    })
    const finishedRoot = await pool!.query(`UPDATE "sub_agent_tasks" SET "status"='failed', "failureReason"=$5,
      "leaseOwner"=NULL, "leaseExpiresAt"=NULL, "completedAt"=CURRENT_TIMESTAMP, "updatedAt"=CURRENT_TIMESTAMP
      WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3 AND "rootTaskId"=$1 AND "leaseOwner"=$4 AND "status"='running'`,
    [fixture.rootTaskId, sessionId, fixture.turnId, fixture.lease.ownerId, errorCode])
    expect(finishedRoot.rowCount).toBe(1)
    const input = { userId, sessionId, turnId: fixture.turnId, rootTaskId: fixture.rootTaskId,
      boundary: "root_terminal" as const, boundaryEventId: failure.id }
    const append = (client: PoolClient, lock: RootTaskHistoryChronologyLock) =>
      appendRootTaskHistoryChronologyWitness(client, input, lock, { persistTerminalLocator: true })
    const inTransaction = async <T>(work: (client: PoolClient, lock: RootTaskHistoryChronologyLock) => Promise<T>,
      commit = true, tenant = userId) => {
      const client = await pool!.connect()
      try {
        await client.query("BEGIN")
        await client.query("SELECT set_config('app.user_id',$1,true)", [tenant])
        const result = await work(client, await acquireRootTaskHistoryChronologyLock(client, tenant))
        await client.query(commit ? "COMMIT" : "ROLLBACK")
        return result
      } catch (error: unknown) {
        await client.query("ROLLBACK").catch(() => undefined)
        throw error
      } finally { client.release() }
    }
    const locator = async (client: Pick<PoolClient, "query"> = pool!) => (await client.query(
      `SELECT "terminalEventId", "terminalWitnessEventId", "terminalWitnessXid8"::text
       FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3`, [fixture.turnId, sessionId, userId])).rows[0]
    const empty = { terminalEventId: null, terminalWitnessEventId: null, terminalWitnessXid8: null }
    const before = await chronologyState(sessionId)
    expect(await locator()).toEqual(empty)
    await expect(inTransaction(append)).rejects.toThrow(/chronology could not be verified/)
    expect(await chronologyState(sessionId)).toEqual(before)

    const stage = async (client: PoolClient, lock: RootTaskHistoryChronologyLock) => {
      const released = await client.query(`UPDATE "agent_turns" SET "status"='failed', "completedAt"=CURRENT_TIMESTAMP,
        "leaseOwnerId"=NULL, "leaseExpiresAt"=NULL, "leaseStartedAt"=NULL
        WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3 AND "rootTaskId"=$4 AND "status"='in_progress'
          AND "leaseOwnerId"=$5 AND "leaseVersion"=$6`,
      [fixture.turnId, sessionId, userId, fixture.rootTaskId, fixture.lease.ownerId, fixture.lease.leaseVersion])
      expect(released.rowCount).toBe(1)
      const witness = await append(client, lock)
      expect(witness.xid8).toBe(lock.xid8)
      expect(await locator(client)).toEqual({ terminalEventId: failure.id,
        terminalWitnessEventId: witness.eventId, terminalWitnessXid8: lock.xid8 })
      return witness
    }
    await inTransaction(stage, false)
    expect(await locator()).toEqual(empty)
    expect(await chronologyState(sessionId)).toEqual(before)

    const witness = await inTransaction(stage)
    expect(await readChronologyWitness(input)).toEqual(witness)
    const sealed = { terminalEventId: failure.id, terminalWitnessEventId: witness.eventId, terminalWitnessXid8: witness.xid8 }
    expect(await locator()).toEqual(sealed)
    const committed = await chronologyState(sessionId)
    expect(committed).toMatchObject({ events: "1", outboxes: "1" })
    await expect(inTransaction(append)).resolves.toEqual(witness)
    expect(await locator()).toEqual(sealed)
    expect(await chronologyState(sessionId)).toEqual(committed)

    const otherOwner = await createUser()
    await expect(inTransaction((client, lock) => appendRootTaskHistoryChronologyWitness(client,
      { ...input, userId: otherOwner }, lock, { persistTerminalLocator: true }), true, otherOwner))
      .rejects.toThrow(/chronology could not be verified/)
    await expect(inTransaction(async (client, lock) => {
      const removedLink = await client.query(`UPDATE "agent_items" SET "taskId"=NULL WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3`,
        [taskGraphItemId(fixture.rootTaskId), sessionId, fixture.turnId])
      expect(removedLink.rowCount).toBe(1)
      return append(client, lock)
    })).rejects.toThrow(/chronology could not be verified/)
    expect(await locator()).toEqual(sealed)

    const drift = { ...sealed, terminalWitnessXid8: "18446744073709551615" }
    await pool!.query(`UPDATE "agent_turns" SET "terminalWitnessXid8"=$4::xid8
      WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3`, [fixture.turnId, sessionId, userId, drift.terminalWitnessXid8])
    await expect(inTransaction(append)).rejects.toThrow(/chronology could not be verified/)
    expect(await locator()).toEqual(drift)
    expect(await chronologyState(sessionId)).toEqual(committed)
  })

  it("backfills exact historical locators across raw creation-time ties and leaves proofs unchanged", async () => {
    const userId = await createUser(), sessionId = await createSession(userId)
    const legacy = await seedHistoricalLocatorFailure(userId, sessionId, false)
    const history = await seedHistoricalLocatorFailure(userId, sessionId, true)
    const active = await createTurn(userId, sessionId)
    const scope = { userId, sessionId }
    const tiedAt = "2026-03-01T00:00:00.001Z"
    const ordered = [legacy.fixture.turnId, history.fixture.turnId, active.turnId].sort()
    await pool!.query(`UPDATE "agent_turns" SET "createdAt"=$3::timestamp WHERE "sessionId"=$1 AND "userId"=$2`,
      [sessionId, userId, tiedAt])
    const witness = await readChronologyWitness(history.receipt)
    expect(witness).toBeDefined()
    expect(await readChronologyWitness(legacy.receipt)).toBeUndefined()
    const before = await locatorSourceState(sessionId)
    expect(before?.readiness?.isReady).toBe(false)

    type Page = Awaited<ReturnType<typeof backfillRootTerminalChronologyLocatorPage>>
    const step = (limit: number, after?: NonNullable<Page["nextCursor"]>) => inLocatorHistoryTransaction(userId,
      (client, lock) => backfillRootTerminalChronologyLocatorPage(client, { ...scope, limit, ...(after ? { after } : {}) }, lock))
    let after: NonNullable<Page["nextCursor"]> | undefined
    for (const turnId of ordered) {
      const page = await step(1, after)
      expect(page.scanned).toBe(1)
      expect(page.nextCursor).toEqual({ ...scope, turnId, createdAt: tiedAt })
      expect([page.written, page.legacyAbsent, page.ineligible, page.exact]).toEqual([
        Number(turnId === history.fixture.turnId), Number(turnId === legacy.fixture.turnId), Number(turnId === active.turnId), 0,
      ])
      after = page.nextCursor!
    }
    expect(await step(1, after)).toEqual({ scanned: 0, written: 0, exact: 0, legacyAbsent: 0, ineligible: 0, nextCursor: null })
    expect(await step(64)).toEqual({ scanned: 3, written: 0, exact: 1, legacyAbsent: 1, ineligible: 1, nextCursor: null })

    const locators = await pool!.query(`SELECT "id", "terminalEventId", "terminalWitnessEventId",
      "terminalWitnessXid8"::text, pg_typeof("terminalWitnessXid8")::text AS "xidType"
      FROM "agent_turns" WHERE "sessionId"=$1 AND "userId"=$2 ORDER BY "id" COLLATE "C"`, [sessionId, userId])
    expect(locators.rows).toEqual(ordered.map(id => id === history.fixture.turnId
      ? { id, terminalEventId: history.receipt.boundaryEventId, terminalWitnessEventId: witness!.eventId,
          terminalWitnessXid8: witness!.xid8, xidType: "xid8" }
      : { id, terminalEventId: null, terminalWitnessEventId: null, terminalWitnessXid8: null, xidType: "xid8" }))
    const foreign = await createUser()
    await expect(inLocatorHistoryTransaction(foreign, (client, lock) =>
      backfillRootTerminalChronologyLocatorPage(client, { userId: foreign, sessionId, limit: 1 }, lock)))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(await locatorSourceState(sessionId)).toEqual(before)
  })

  it("rolls back an ambiguous historical page and fences archive before acquiring Turn locks", async () => {
    const userId = await createUser(), sessionId = await createSession(userId)
    const first = await seedHistoricalLocatorFailure(userId, sessionId, true)
    const second = await seedHistoricalLocatorFailure(userId, sessionId, true)
    await pool!.query(`UPDATE "agent_turns" SET "createdAt"=CASE WHEN "id"=$3 THEN '2026-03-01'::timestamp
      ELSE '2026-03-02'::timestamp END WHERE "sessionId"=$1 AND "userId"=$2`, [sessionId, userId, first.fixture.turnId])
    const decoyKey = `turn:${second.fixture.turnId}:event:turn-failed:alternate_error`
    await pool!.query(`WITH next AS (UPDATE "agent_sessions" SET "eventSequence"="eventSequence"+1
      WHERE "id"=$2 AND "userId"=$6 RETURNING "eventSequence")
      INSERT INTO "agent_events" ("id","sessionId","turnId","taskId","sequence","type","actor","correlationId","idempotencyKey","payload")
      SELECT $1,$2,$3,$4,next."eventSequence",'turn.failed','orchestrator',$3,$1,$5::jsonb FROM next`,
    [decoyKey, sessionId, second.fixture.turnId, second.fixture.rootTaskId,
      JSON.stringify({ turnId: second.fixture.turnId, taskId: second.fixture.rootTaskId, errorCode: "alternate_error", finalItemId: null }), userId])
    const before = await locatorSourceState(sessionId)
    const input = { userId, sessionId, limit: 2 }
    const page = (client: PoolClient, lock: RootTaskHistoryChronologyLock) => backfillRootTerminalChronologyLocatorPage(client, input, lock)
    await inLocatorHistoryTransaction(userId, async (client, lock) => {
      await expect(page(client, lock)).rejects.toMatchObject({ code: "persistence_conflict" })
      const rows = await client.query(`SELECT COUNT(*)::int AS "sealed" FROM "agent_turns"
        WHERE "sessionId"=$1 AND "userId"=$2 AND "terminalWitnessXid8" IS NOT NULL`, [sessionId, userId])
      expect(rows.rows).toEqual([{ sealed: 0 }])
    })
    expect(await locatorSourceState(sessionId)).toEqual(before)

    const removed = await pool!.query(`DELETE FROM "agent_events" WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3 AND "taskId"=$4`,
      [decoyKey, sessionId, second.fixture.turnId, second.fixture.rootTaskId])
    expect(removed.rowCount).toBe(1)
    const beforeArchive = await locatorSourceState(sessionId)
    const archive = await pool!.connect()
    const readerApplication = `locator-archive-${suffix}`
    let pending: Promise<unknown> | undefined
    try {
      await archive.query("BEGIN")
      const backend = await archive.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
      await archive.query(`UPDATE "agent_sessions" SET "status"='archived' WHERE "id"=$1 AND "userId"=$2`, [sessionId, userId])
      pending = inLocatorHistoryTransaction(userId, page, testPool(readerApplication))
      const rejected = expect(pending).rejects.toMatchObject({ code: "persistence_conflict" })
      await waitForBlockedBy(readerApplication, backend.rows[0]!.pid, BLOCKING_PROOF_TIMEOUT_MS)
      await archive.query("COMMIT")
      await rejected
    } finally {
      await archive.query("ROLLBACK").catch(() => undefined)
      archive.release()
      if (pending) await Promise.allSettled([pending])
    }
    const remaining = await pool!.query(`SELECT COUNT(*)::int AS "sealed" FROM "agent_turns"
      WHERE "sessionId"=$1 AND "userId"=$2 AND "terminalWitnessXid8" IS NOT NULL`, [sessionId, userId])
    expect(remaining.rows).toEqual([{ sealed: 0 }])
    expect(await locatorSourceState(sessionId)).toEqual(beforeArchive)
  })

  it("makes a same-session failed outcome visible only after its release commits before the next Turn", async () => {
    const userId = await createUser(), sessionId = await createSession(userId)
    const source = await createTurn(userId, sessionId)
    await addCanonicalTaskGraph(source)
    await setMatchingHistoryObjective(source)
    await setConsent(userId, true, 0)
    await appendRootTurnStarted(source)
    const failureKey = `turn:${source.turnId}:event:turn-failed:provider_error`
    const failure = await createPgTurnEngineStore(testPool(workerApplication) as never).appendEvent({
      owner: turnOwner(source), id: failureKey, itemId: null, type: "turn.failed", correlationId: source.turnId,
      causationId: null, idempotencyKey: failureKey,
      payload: { turnId: source.turnId, taskId: source.rootTaskId, errorCode: "provider_error", finalItemId: null },
    })
    await pool!.query(`UPDATE "sub_agent_tasks" SET "status"='failed',"failureReason"='provider_error',"result"=$1::jsonb,
      "leaseOwner"=NULL,"leaseExpiresAt"=NULL,"completedAt"=$2,"updatedAt"=$2
      WHERE "id"=$3 AND "sessionId"=$4 AND "turnId"=$5 AND "rootTaskId"=$3 AND "status"='running'`,
    [JSON.stringify({ status: "failed", stepCount: 1, toolCallCount: 0, finalItemId: null, waitId: null }), new Date(),
      source.rootTaskId, source.sessionId, source.turnId])

    const releaseApp = `history-release-${suffix}`
    const nextTurnApp = `history-next-turn-${suffix}`
    const nextTurnPool = new Pool({ connectionString: databaseUrl!, application_name: nextTurnApp, max: 1 })
    const backendIdentity = deferred<{ pid: number; applicationName: string }>()
    const gate: PgGate = { sessionId, point: "before_commit", reached: deferred<void>(), resume: deferred<void>(), backendIdentity }
    const release = releaseTurnLease(testPool(releaseApp, gate) as never, source.lease, "failed", new Date())
    let current: Fixture | undefined
    let currentCreation: Promise<Fixture> | undefined
    try {
      await gate.reached.promise
      const releaseBackend = await backendIdentity.promise
      const releasePid = releaseBackend.pid
      if (!Number.isSafeInteger(releasePid) || releasePid < 1) throw new Error("Could not identify gated release transaction connection")
      expect(releaseBackend.applicationName).toBe(releaseApp)
      currentCreation = createTurn(userId, sessionId, nextTurnPool)
      await waitForBlockedBy(nextTurnApp, releasePid, BLOCKING_PROOF_TIMEOUT_MS)
      gate.resume.resolve()
      const [released, created] = await Promise.all([release, currentCreation])
      expect(released).toBe(true)
      current = created
    } finally {
      gate.resume.resolve()
      await Promise.allSettled([release, ...(currentCreation ? [currentCreation] : [])])
      await nextTurnPool.end()
    }
    if (!current) throw new Error("Same-session next Turn was not created after release")
    await setMatchingHistoryObjective(current)
    const currentStart = await appendRootTurnStarted(current)

    const currentHistory = await readCrossSessionCandidates(current)
    const terminalWitness = await readChronologyWitness({ userId, sessionId, turnId: source.turnId,
      rootTaskId: source.rootTaskId, boundary: "root_terminal", boundaryEventId: failure.id })
    expect(terminalWitness).toBeDefined()
    expect(currentHistory.candidates.map(candidate => candidate.turnId)).toContain(source.turnId)
    expect(BigInt(terminalWitness!.xid8)).toBeLessThan(BigInt(currentHistory.fence.currentStartWitness!.xid8))
    const sequences = await pool!.query<{ terminal: string; started: string }>(`SELECT
      (SELECT "sequence"::text FROM "agent_events" WHERE "id"=$1) AS "terminal",
      (SELECT "sequence"::text FROM "agent_events" WHERE "id"=$2) AS "started"`, [failure.id, currentStart.id])
    expect(BigInt(sequences.rows[0]?.terminal ?? "0")).toBeLessThan(BigInt(sequences.rows[0]?.started ?? "0"))
  })

  it("rolls back terminal state, witness, outbox, and sequence together", async () => {
    const userId = await createUser(), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    const prepared = await prepareCompletedStep(fixture)
    const before = await chronologyState(sessionId)
    const gate: PgGate = { sessionId, point: "before_commit", reached: deferred<void>(), resume: deferred<void>(),
      rollbackOnCommit: true, inspection: deferred<{ events: string; outboxes: string; eventSequence: string } | undefined>() }
    const store = createPgTurnEngineStore(testPool(`history-chrono-rollback-${suffix}`, gate) as never)
    const terminal = recordSuccessfulTerminal(fixture, store, prepared.owner, new Date())
    await gate.reached.promise
    await expect(terminal).rejects.toThrow("intentional chronology transaction rollback")
    expect(await gate.inspection?.promise).toMatchObject({ events: "1", outboxes: "1" })
    expect(await chronologyState(sessionId)).toMatchObject({ events: "0", outboxes: "0", eventSequence: before?.eventSequence })
    const statuses = await pool!.query<{ turnStatus: string; rootStatus: string; terminalEvents: string }>(`SELECT turn."status" AS "turnStatus",
      root."status" AS "rootStatus", (SELECT COUNT(*)::text FROM "agent_events" AS event WHERE event."sessionId"=turn."sessionId"
        AND event."turnId"=turn."id" AND event."type"='turn.completed') AS "terminalEvents"
      FROM "agent_turns" AS turn JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId" WHERE turn."id"=$1`, [fixture.turnId])
    expect(statuses.rows[0]).toMatchObject({ turnStatus: "in_progress", rootStatus: "running", terminalEvents: "0" })
  })

  it("does not backfill a missing legacy terminal witness during history replay", async () => {
    const userId = await createUser()
    const sourceSession = await createSession(userId), currentSession = await createSession(userId)
    const source = await createTurn(userId, sourceSession), current = await createTurn(userId, currentSession)
    await addCanonicalTaskGraph(source)
    await Promise.all([setMatchingHistoryObjective(source), setMatchingHistoryObjective(current)])
    await setConsent(userId, true, 0)
    const terminalEventId = (await completeRootTurn(source)).eventId
    await appendRootTurnStarted(current)
    const witnessKey = `root-task-history-chronology-witness:root_terminal:${terminalEventId}:v1`
    await pool!.query(`DELETE FROM "agent_outbox" WHERE "idempotencyKey"=(
      SELECT 'agent-event:'||"id" FROM "agent_events" WHERE "sessionId"=$1 AND "idempotencyKey"=$2)` , [source.sessionId, witnessKey])
    await pool!.query(`DELETE FROM "agent_events" WHERE "sessionId"=$1 AND "idempotencyKey"=$2`, [source.sessionId, witnessKey])
    expect(await readChronologyWitness({ userId, sessionId: source.sessionId, turnId: source.turnId,
      rootTaskId: source.rootTaskId, boundary: "root_terminal", boundaryEventId: terminalEventId })).toBeUndefined()
    const history = await readCrossSessionCandidates(current)
    expect(history.candidates.map(candidate => candidate.turnId)).not.toContain(source.turnId)
    expect(await chronologyState(source.sessionId)).toMatchObject({ events: "0", outboxes: "0" })
  })

  it("projects a real failed-Scout branch replacement into same-session planner history only", async () => {
    const userId = await createUser(), sourceSessionId = await createSession(userId)
    const source = await createTurn(userId, sourceSessionId)
    await setMatchingHistoryObjective(source)
    await setConsent(userId, true, 0)

    const replacement = await createFailedScoutBranchReplacement(source)
    await failAndReleaseRoot(replacement.fixture)

    const sameSessionCurrent = await createTurn(userId, sourceSessionId)
    await setMatchingHistoryObjective(sameSessionCurrent)
    await appendRootTurnStarted(sameSessionCurrent)
    const sameSessionContext = await buildPlannerHistoryContext(sameSessionCurrent)
    const sameSessionHistory = sameSessionContext.blocks.find(block => block.id === "observation:root-task-history")
    expect(sameSessionHistory).toBeDefined()
    expect(sameSessionHistory?.content).toMatchObject({
      kind: "root_task_history",
      turns: [{
        label: "earlier terminal attempt",
        branchReplacementEpisode: {
          schemaVersion: "agent-harness.v2.root-task-history-branch-replacement-episode.v1",
          reason: "result_invalid",
          failedRole: "scout",
          replacedRoles: { scout: 1, analyst: 1, writer: 0, reviewer: 0, other: 0 },
          successorRoles: { scout: 1, analyst: 1, writer: 0, reviewer: 0, other: 0 },
        },
      }],
    })

    const crossSessionId = await createSession(userId), crossSessionCurrent = await createTurn(userId, crossSessionId)
    await setMatchingHistoryObjective(crossSessionCurrent)
    await appendRootTurnStarted(crossSessionCurrent)
    const crossSessionContext = await buildPlannerHistoryContext(crossSessionCurrent)
    const crossSessionHistory = crossSessionContext.blocks.find(block => block.id === "observation:root-task-history")
    expect(crossSessionHistory).toBeDefined()
    expect(crossSessionHistory?.content).toMatchObject({
      kind: "root_task_history",
      turns: [expect.objectContaining({ label: "earlier terminal attempt", nodes: expect.arrayContaining([
        expect.objectContaining({ taskKind: "scout", status: "cancelled" }),
        expect.objectContaining({ taskKind: "analyst", status: "cancelled" }),
      ]) })],
    })
    const crossSessionHistoryJson = JSON.stringify(crossSessionHistory?.content)
    expect(crossSessionHistoryJson).toContain("root_task_history")
    expect(crossSessionHistoryJson).not.toContain("branchReplacementEpisode")
    const authorization = await pool!.query<{ sessionId: string; consentEnabled: boolean; gateEnabledAtCapture: boolean }>(`SELECT
      "sessionId", "payload"->'consentEnabled' AS "consentEnabled", "payload"->'gateEnabledAtCapture' AS "gateEnabledAtCapture"
      FROM "agent_events" WHERE "sessionId" = ANY($1::text[]) AND "type"=$2 ORDER BY "sessionId"`,
    [[sourceSessionId, crossSessionId], ROOT_TASK_HISTORY_SESSION_AUTHORIZATION_EVENT_TYPE])
    expect(authorization.rows).toHaveLength(2)
    expect(authorization.rows).toEqual(expect.arrayContaining([
      { sessionId: sourceSessionId, consentEnabled: true, gateEnabledAtCapture: true },
      { sessionId: crossSessionId, consentEnabled: true, gateEnabledAtCapture: true },
    ]))
  })

  it("invalidates real C7 coverage on a Web Session exit and resumes at the new generation", async () => {
    const userId = await createUser(), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    const firstPool = new Pool({ connectionString: databaseUrl!, application_name: `history-coverage-first-${suffix}`, max: 1 })
    const resumePool = new Pool({ connectionString: databaseUrl!, application_name: `history-coverage-resume-${suffix}`, max: 1 })
    try {
      await addCanonicalTaskGraph(fixture)
      await setMatchingHistoryObjective(fixture)
      const sourceGeneration = await inLocatorHistoryTransaction(userId,
        (client, lock) => bumpRootTaskHistoryEligibleSourceGeneration(client,
          { userId, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }, lock), firstPool)
      expect(sourceGeneration).toEqual({ status: "exact", generation: "1" })

      const terminalEvent = await commitIndexedRootHistory(fixture)
      const witness = await readChronologyWitness({ userId, sessionId, turnId: fixture.turnId,
        rootTaskId: fixture.rootTaskId, boundary: "root_terminal", boundaryEventId: terminalEvent.id })
      if (!witness) throw new Error("Opted-in Worker terminal witness is missing")
      expect(await readReleaseLocatorState(fixture)).toMatchObject({ terminalEventId: terminalEvent.id,
        terminalWitnessEventId: witness.eventId, terminalWitnessXid8: witness.xid8 })
      const directoryBefore = await pool!.query<{ candidates: string; runs: string }>(`SELECT
        (SELECT COUNT(*)::text FROM "agent_root_history_eligible_candidates" WHERE "userId"=$1 AND "sessionId"=$2
          AND "sourceGeneration"=1) AS candidates,
        (SELECT COUNT(*)::text FROM "agent_root_history_session_runs" WHERE "userId"=$1 AND "sessionId"=$2
          AND "sourceGeneration"=1) AS runs`, [userId, sessionId])
      expect(directoryBefore.rows[0]).toEqual({ candidates: "1", runs: "1" })

      const first = await inLocatorHistoryTransaction(userId, async (client, lock) => {
        const pid = Number((await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid)
        return { pid, step: await runRootTaskHistoryEligibleCoverageStep(client, userId, lock),
          checkpoint: await readRootTaskHistoryEligibleCoverageCheckpoint(client,
            { userId, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }, lock) }
      }, firstPool)
      expect(first.step).toEqual({ status: "advanced", scanned: 1, inserted: 0, exact: 1, ineligible: 0 })
      expect(first.checkpoint).toMatchObject({ status: "exact", checkpoint: {
        sourceGeneration: "1", revision: "2", phase: "session_scan", lastExhaustedSessionId: sessionId, activeSession: null,
      } })

      const resumed = await inLocatorHistoryTransaction(userId, async (client, lock) => {
        const pid = Number((await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid)
        return { pid, step: await runRootTaskHistoryEligibleCoverageStep(client, userId, lock),
          checkpoint: await readRootTaskHistoryEligibleCoverageCheckpoint(client,
            { userId, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }, lock) }
      }, resumePool)
      expect(first.pid).toBeGreaterThan(0)
      expect(resumed.pid).toBeGreaterThan(0)
      expect(resumed.pid).not.toBe(first.pid)
      expect(resumed.step).toEqual({ status: "raw_scan_exhausted", scanned: 0, inserted: 0, exact: 0, ineligible: 0 })
      expect(resumed.checkpoint).toMatchObject({ status: "exact", checkpoint: {
        sourceGeneration: "1", revision: "3", phase: "raw_scan_exhausted", lastExhaustedSessionId: sessionId, activeSession: null,
      } })

      await setConsent(userId, true, 0)
      // The ordinary terminal writer adds a same-Session predecessor after the producer scan.
      const currentSession = await createSession(userId)
      const local = await createTurn(userId, currentSession)
      await addCanonicalTaskGraph(local)
      await setMatchingHistoryObjective(local)
      const localTerminal = await commitIndexedRootHistory(local)
      const localWitness = await readChronologyWitness({ userId, sessionId: currentSession, turnId: local.turnId,
        rootTaskId: local.rootTaskId, boundary: "root_terminal", boundaryEventId: localTerminal.id })
      if (!localWitness) throw new Error("Same-Session predecessor lacks its terminal witness")

      const current = await createTurn(userId, currentSession)
      await setMatchingHistoryObjective(current)
      await appendRootTurnStarted(current)

      // Verify both terminal Roots and the in-progress current Root in Session key order.
      const rawPages = sessionId < currentSession ? [1, 2] : [2, 1]
      for (const expected of [
        ...rawPages.map(verifiedCount => ({ status: "advanced", phase: "raw_to_candidate", verifiedCount })),
        { status: "phase_advanced", phase: "candidate_to_source", verifiedCount: 0 },
        { status: "phase_advanced", phase: "run_integrity", verifiedCount: 2 },
        { status: "scans_exhausted", phase: "scans_exhausted", verifiedCount: 2 },
      ]) {
        const step = await inLocatorHistoryTransaction(userId,
          (client, lock) => runRootTaskHistoryEligibleVerifierStep(client, userId, lock), resumePool)
        expect(step).toEqual(expected)
      }
      const fallback = await buildObservedCertifiedHistory(current, fixture, resumePool)
      expect(fallback.reads).toEqual({ coverage: true, priorHistory: false, liveConsent: true })
      expect(observedHistory(fallback.context)).toEqual({ present: true, historical: false, turns: [[true]] })
      const unavailableWrites = await readObjectiveWrites(current)
      expect([unavailableWrites.events.length, unavailableWrites.outboxes.length]).toEqual([0, 0])

      const ownerScope = { userId, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }
      const certificate = await inLocatorHistoryTransaction(userId,
        (client, lock) => issueRootTaskHistoryEligibleCoverageCertificate(client, ownerScope, lock), resumePool)
      expect(certificate).toEqual({ status: "exact", replayed: false, certificate: {
        ...ownerScope, sourceGeneration: "1", producerRevision: "3", verifierRevision: "6",
      } })

      const readBoth = () => inLocatorHistoryTransaction(userId, async (client, lock) => {
        const result = await withRootTaskHistorySessionAuthorization(client, workerInput(current),
          async (authorizedClient, authorization, allowed) => {
            if (!allowed) throw new Error("Certified history fixture lacks history consent")
            const input: RootTaskHistoryFenceInput = {
              lease: current.lease, rootTaskId: current.rootTaskId, rootAttemptCount: 1, stepId: current.stepId,
              now: new Date(), crossSessionRootTaskHistoryEnabled: true,
            }
            const fence = await readRootTaskHistoryFence(authorizedClient, input)
            if (!fence?.currentStartWitness) throw new Error("Certified history fixture lacks a witnessed current start")
            return {
              currentStart: fence.currentStartWitness, authorization, fence,
              canonical: await readRootTaskHistoryCandidates(authorizedClient, input, fence),
              certified: await readRootTaskHistoryCertifiedCandidates(authorizedClient, input, lock),
            }
          })
        return result.workResult
      }, resumePool)

      const receipt = await pool!.query<{ sequence: string }>(`SELECT "sequence"::text AS "sequence" FROM "agent_events"
        WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3 AND "taskId"=$4 AND "type"='turn.completed'`,
      [terminalEvent.id, sessionId, fixture.turnId, fixture.rootTaskId])
      if (receipt.rows.length !== 1 || !receipt.rows[0]?.sequence) throw new Error("Certified history fixture lacks a terminal sequence")
      const beforeDelete = await readBoth()
      expect(BigInt(witness.xid8)).toBeLessThan(BigInt(localWitness.xid8))
      expect(BigInt(localWitness.xid8)).toBeLessThan(BigInt(beforeDelete.currentStart.xid8))
      const [localCandidate] = beforeDelete.canonical
      expect(localCandidate).toMatchObject({
        sessionId: currentSession, turnId: local.turnId, rootTaskId: local.rootTaskId, terminalEventId: localTerminal.id,
        terminalWitnessEventId: localWitness.eventId, terminalXid8: localWitness.xid8,
      })
      expect(beforeDelete.canonical.slice(1)).toEqual([{
        sessionId, turnId: fixture.turnId, rootTaskId: fixture.rootTaskId, terminalEventId: terminalEvent.id,
        terminalSequence: BigInt(receipt.rows[0].sequence), terminalWitnessEventId: witness.eventId, terminalXid8: witness.xid8,
      }])
      expect(beforeDelete.certified).toEqual({ status: "exact", candidates: beforeDelete.canonical })

      const graphId = taskGraphItemId(fixture.rootTaskId)
      const graphBlocker = await pool!.connect()
      let graphLockOpen = false
      try {
        await graphBlocker.query("BEGIN")
        graphLockOpen = true
        const graph = await graphBlocker.query(`SELECT "id" FROM "agent_items" WHERE "id"=$1 AND "sessionId"=$2
          AND "turnId"=$3 AND "taskId"=$4 AND "type"='task_graph' FOR UPDATE`,
        [graphId, sessionId, fixture.turnId, fixture.rootTaskId])
        expect(graph.rowCount).toBe(1)

        const probe = await pool!.connect()
        try {
          await probe.query("BEGIN")
          const session = await probe.query(`SELECT "id" FROM "agent_sessions" WHERE "id"=$1 AND "userId"=$2 FOR UPDATE NOWAIT`,
            [sessionId, userId])
          const turn = await probe.query(`SELECT "id" FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3
            AND "rootTaskId"=$4 FOR UPDATE NOWAIT`, [fixture.turnId, sessionId, userId, fixture.rootTaskId])
          const root = await probe.query(`SELECT "id" FROM "sub_agent_tasks" WHERE "id"=$1 AND "sessionId"=$2
            AND "turnId"=$3 AND "rootTaskId"=$1 FOR UPDATE NOWAIT`, [fixture.rootTaskId, sessionId, fixture.turnId])
          expect([session.rowCount, turn.rowCount, root.rowCount]).toEqual([1, 1, 1])
        } finally {
          try { await probe.query("ROLLBACK") } finally { probe.release() }
        }

        const builderStartedAt = Date.now()
        const blockedBuilder = await buildObservedCertifiedHistory(current, fixture, resumePool)
        const builderElapsedMs = Date.now() - builderStartedAt
        expect(blockedBuilder.backendPid).toBeGreaterThan(0)
        expect(blockedBuilder.reads).toEqual({ coverage: true, priorHistory: true, liveConsent: true })
        expect(blockedBuilder.locatorQueries).toBe(1)
        expect(blockedBuilder.locatorLockTimeouts).toEqual(["1ms"])
        expect(blockedBuilder.lockTimeoutFailures).toBe(1)
        expect(builderElapsedMs).toBeLessThan(BLOCKING_PROOF_TIMEOUT_MS)
        expect(blockedBuilder.context.inputThroughSequence).toBe(fallback.context.inputThroughSequence)
        expect(observedHistory(blockedBuilder.context)).toEqual({ present: true, historical: false, turns: [[true]] })
        expect(blockedBuilder.eventWrites).toBe(false)
        const blockedWrites = await readObjectiveWrites(current)
        expect([blockedWrites.events.length, blockedWrites.outboxes.length]).toEqual([0, 0])
        const locatorLockTimeouts: string[] = []
        let locatorQueries = 0, lockTimeoutFailures = 0
        const observedPool: Pick<Pool, "connect"> = {
          async connect() {
            const client = await resumePool.connect()
            return new Proxy(client, { get(target, property) {
              if (property === "query") return async (...args: unknown[]) => {
                const [sql, values] = args
                const parameters = Array.isArray(values) ? values as unknown[] : undefined
                const exactLocator = typeof sql === "string" && sql.includes('SELECT turn."terminalEventId"')
                  && sql.includes("FOR UPDATE OF turn FOR SHARE OF session, root, graph") && parameters?.length === 6
                  && parameters[0] === fixture.turnId && parameters[1] === sessionId && parameters[2] === userId
                  && parameters[3] === fixture.rootTaskId && parameters[4] === "completed" && parameters[5] === graphId
                if (!exactLocator) return Reflect.apply(target.query, target, args)
                locatorQueries += 1
                const setting = await target.query<{ value: string }>("SELECT current_setting('lock_timeout') AS value")
                locatorLockTimeouts.push(setting.rows[0]?.value ?? "missing")
                const result = Reflect.apply(target.query, target, args) as Promise<unknown>
                return result.catch((error: unknown) => {
                  if (error !== null && typeof error === "object" && "code" in error && error.code === "55P03") {
                    lockTimeoutFailures += 1
                  }
                  throw error
                })
              }
              const value: unknown = Reflect.get(target, property, target)
              return typeof value === "function" ? value.bind(target) : value
            } })
          },
        }

        let markUnavailable!: () => void
        let allowRecovery!: () => void
        const unavailableReached = new Promise<void>(resolve => { markUnavailable = resolve })
        const recoveryAllowed = new Promise<void>(resolve => { allowRecovery = resolve })
        const readerWork = inLocatorHistoryTransaction(userId, async (client, lock) => {
          const authorized = await withRootTaskHistorySessionAuthorization(client, workerInput(current),
            async (authorizedClient, _authorization, allowed): Promise<CertifiedLockContentionResult> => {
              if (!allowed) throw new Error("Certified history fixture lacks history consent")
              const contentionInput: RootTaskHistoryFenceInput = {
                lease: current.lease, rootTaskId: current.rootTaskId, rootAttemptCount: 1, stepId: current.stepId,
                now: new Date(), crossSessionRootTaskHistoryEnabled: true,
              }
              await authorizedClient.query("SELECT set_config('statement_timeout',$1,true)", [String(BLOCKING_PROOF_TIMEOUT_MS)])
              await authorizedClient.query("SELECT set_config('lock_timeout',$1,true)", ["23ms"])
              const beforeTimeout = (await authorizedClient.query<{ value: string }>(
                "SELECT current_setting('lock_timeout') AS value")).rows[0]?.value
              const started = Date.now()
              const unavailable = await readRootTaskHistoryCertifiedCandidates(authorizedClient, contentionInput, lock)
              const elapsedMs = Date.now() - started
              const afterTimeout = (await authorizedClient.query<{ value: string }>(
                "SELECT current_setting('lock_timeout') AS value")).rows[0]?.value
              const transactionValue = (await authorizedClient.query<{ value: number }>("SELECT 1 AS value")).rows[0]?.value
              markUnavailable()
              await recoveryAllowed
              const recovered = await readRootTaskHistoryCertifiedCandidates(authorizedClient, contentionInput, lock)
              return { beforeTimeout, afterTimeout, transactionValue, unavailable, recovered, elapsedMs }
            })
          return authorized.workResult
        }, observedPool)

        const firstRead = await Promise.race([unavailableReached.then(() => "unavailable"),
          readerWork.then(() => "completed-before-unavailable")])
        expect(firstRead).toBe("unavailable")
        await graphBlocker.query("ROLLBACK")
        graphLockOpen = false
        allowRecovery()
        const contention = await readerWork
        expect(contention.unavailable).toEqual({ status: "unavailable" })
        expect(contention.recovered).toEqual(beforeDelete.certified)
        expect(contention.beforeTimeout).toBe("23ms")
        expect(contention.afterTimeout).toBe(contention.beforeTimeout)
        expect(contention.transactionValue).toBe(1)
        expect(contention.elapsedMs).toBeLessThan(BLOCKING_PROOF_TIMEOUT_MS)
        expect(locatorQueries).toBe(2)
        expect(locatorLockTimeouts).toEqual(["1ms", "1ms"])
        expect(lockTimeoutFailures).toBe(1)
      } finally {
        if (graphLockOpen) await graphBlocker.query("ROLLBACK").catch(() => undefined)
        graphBlocker.release()
      }

      const captured = await buildObservedCertifiedHistory(current, fixture, resumePool)
      expect(captured.backendPid).toBeGreaterThan(0)
      expect(captured.reads).toEqual({ coverage: true, priorHistory: true, liveConsent: true })
      expect(captured.context.inputThroughSequence).toBe(fallback.context.inputThroughSequence)
      expect(observedHistory(captured.context)).toEqual({ present: true, historical: true, turns: [[true], [true]] })

      const writes = await readObjectiveWrites(current)
      expect([writes.events.length, writes.outboxes.length]).toEqual([1, 1])
      const [event] = writes.events
      const identity = createRootTaskHistoryObjectiveSnapshotIdentity({
        lease: current.lease, authorization: beforeDelete.authorization, fence: beforeDelete.fence,
        acceptedInputRevision: fallback.context.inputThroughSequence, steerEvidence: { kind: "no_accepted_steer" },
      })
      if (!event || !identity) throw new Error("Expected an owned v2 Objective snapshot")
      const key = rootTaskHistoryObjectiveSnapshotKey(identity)
      expect(event.idempotencyKey === key && event.id === `agent-root-task-history-${createHash("sha256").update(key).digest("hex")}`
        && event.sessionId === currentSession && event.turnId === current.turnId && event.taskId === current.rootTaskId
        && event.itemId === null && event.actor === "orchestrator" && event.correlationId === current.rootTaskId
        && event.causationId === null && BigInt(event.sequence) > beforeDelete.fence.currentStartSequence).toBe(true)
      const outcomes = readRootTaskHistoryObjectiveSnapshotPayload(event.payload, identity)
      expect(outcomes?.length).toBe(1)
      const outcome = outcomes?.[0]
      expect(outcome?.sourceTurnId === fixture.turnId && outcome.sourceRootTaskId === fixture.rootTaskId
        && outcome.terminalSequence === BigInt(receipt.rows[0].sequence) && outcome.terminalXid8 === witness.xid8
        && outcome.terminalWitnessEventId === witness.eventId).toBe(true)
      expect(outcome?.taskGraph.nodes.map(node => ({ templateId: node.templateId, status: node.status })))
        .toEqual([{ templateId: "analyst", status: "completed" }])
      expect(matchesAgentOutboxIdentity(writes.outboxes[0], {
        id: `agent-outbox-${event.id}`, topic: "agent.events", aggregateId: currentSession, idempotencyKey: `agent-event:${event.id}`,
        payload: { eventId: event.id, sessionId: event.sessionId, turnId: event.turnId, taskId: event.taskId, itemId: event.itemId,
          sequence: event.sequence, type: event.type, actor: event.actor, correlationId: event.correlationId,
          causationId: event.causationId, idempotencyKey: key, payload: toRepositoryJson(event.payload) },
      })).toBe(true)
      const originalLedger = await locatorSourceState(currentSession)

      const ownerLocked = deferred<{ pid: number }>(), releaseOwner = deferred<void>()
      let held: Promise<unknown> | undefined, deletion: Promise<number> | undefined
      try {
        held = inLocatorHistoryTransaction(userId, async client => {
          const pid = Number((await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid)
          ownerLocked.resolve({ pid })
          await releaseOwner.promise
          return true
        }, firstPool)
        const blocker = await ownerLocked.promise
        expect(blocker.pid).toBeGreaterThan(0)
        deletion = prisma!.$transaction(async raw => {
          const tx = raw as SessionExitTransaction
          const fence = await lockRootTaskHistorySessionExit(tx, { userId, sessionId })
          if (!fence) return 0
          const removed = await tx.agentSession.deleteMany({ where: {
            id: sessionId, userId, status: fence.status, source: fence.source,
          } })
          await advanceRootTaskHistorySessionExitGeneration(tx, fence, removed.count)
          return removed.count
        })
        await waitForAdvisoryWait(prismaApplication)
        await waitForBlockedBy(prismaApplication, blocker.pid, BLOCKING_PROOF_TIMEOUT_MS)
        releaseOwner.resolve()
        await expect(deletion).resolves.toBe(1)
      } finally {
        releaseOwner.resolve()
        await Promise.allSettled([...(held ? [held] : []), ...(deletion ? [deletion] : [])])
      }

      const afterDelete = await pool!.query<{ generation: string; sessions: string; candidates: string; runs: string }>(`SELECT
        (SELECT "generation"::text FROM "agent_root_history_eligible_source_generations"
          WHERE "userId"=$1 AND "semanticsVersion"=$2) AS generation,
        (SELECT COUNT(*)::text FROM "agent_sessions" WHERE "id"=$3 AND "userId"=$1) AS sessions,
        (SELECT COUNT(*)::text FROM "agent_root_history_eligible_candidates" WHERE "userId"=$1 AND "sessionId"=$3) AS candidates,
        (SELECT COUNT(*)::text FROM "agent_root_history_session_runs" WHERE "userId"=$1 AND "sessionId"=$3) AS runs`,
      [userId, OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, sessionId])
      expect(afterDelete.rows[0]).toEqual({ generation: "2", sessions: "0", candidates: "0", runs: "0" })

      const deleted = await readBoth()
      expect(deleted.currentStart).toEqual(beforeDelete.currentStart)
      expect(deleted.canonical).toEqual([localCandidate])
      expect(deleted.certified).toEqual({ status: "unavailable" })

      const reconnectPool = new Pool({ connectionString: databaseUrl!, application_name: `history-objective-replay-${suffix}`, max: 1 })
      try {
        const replay = await buildObservedCertifiedHistory(current, fixture, reconnectPool)
        expect(replay.backendPid > 0 && replay.backendPid !== captured.backendPid).toBe(true)
        expect(replay.context.canonicalJson === captured.context.canonicalJson).toBe(true)
        expect(replay.reads).toEqual({ coverage: false, priorHistory: false, liveConsent: false })
        expect(replay.eventWrites).toBe(false)
        expect(await locatorSourceState(currentSession)).toEqual(originalLedger)
      } finally { await reconnectPool.end() }

      const restarted = await inLocatorHistoryTransaction(userId, async (client, lock) => ({
        step: await runRootTaskHistoryEligibleCoverageStep(client, userId, lock),
        checkpoint: await readRootTaskHistoryEligibleCoverageCheckpoint(client, ownerScope, lock),
      }), resumePool)
      expect(restarted.step).toEqual({ status: "advanced", scanned: 2, inserted: 1, exact: 0, ineligible: 1 })
      expect(restarted.checkpoint).toMatchObject({ status: "exact", checkpoint: {
        sourceGeneration: "2", revision: "5", phase: "session_scan", lastExhaustedSessionId: current.sessionId, activeSession: null,
      } })

      const exhausted = await inLocatorHistoryTransaction(userId, async (client, lock) => ({
        step: await runRootTaskHistoryEligibleCoverageStep(client, userId, lock),
        checkpoint: await readRootTaskHistoryEligibleCoverageCheckpoint(client, ownerScope, lock),
      }), resumePool)
      expect(exhausted.step).toEqual({ status: "raw_scan_exhausted", scanned: 0, inserted: 0, exact: 0, ineligible: 0 })
      expect(exhausted.checkpoint).toMatchObject({ status: "exact", checkpoint: {
        sourceGeneration: "2", revision: "6", phase: "raw_scan_exhausted", lastExhaustedSessionId: current.sessionId, activeSession: null,
      } })
    } finally {
      await Promise.all([firstPool.end(), resumePool.end()])
    }
  })

  it("renews one native v3 advance after successful terminal invalidation and keeps the stale receipt inert", async () => {
    const userId = await createUser(), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    const prepared = await prepareExplicitObjectiveBuild(fixture)
    expect(prepared.bootstrapped).toMatchObject({ status: "bootstrapped", sourceGeneration: "1", replayed: false })
    expect(prepared.advanceBinding.data).toMatchObject({ kind: "advance", expectedSourceGeneration: "1",
      sourceSessionId: sessionId, sourceTurnId: fixture.turnId, sourceRootTaskId: fixture.rootTaskId,
      nativeStartEventId: prepared.started.id, startWitnessEventId: prepared.startWitness.eventId,
      startWitnessXid8: prepared.startWitness.xid8 })

    const afterBootstrap = await explicitOwnerBuildOutbox(fixture)
    const bootstrapReplay = await deliverExplicitOwnerBuildIntent(fixture, prepared.bootstrapBinding, 2)
    expect(bootstrapReplay).toMatchObject({ kind: "processed", result: { status: "bootstrapped", sourceGeneration: "1", replayed: true,
      successorJobId: prepared.advanceBinding.id } })
    expect(await explicitOwnerBuildOutbox(fixture)).toEqual(afterBootstrap)

    expect(await deliverExplicitOwnerBuildIntent(fixture, prepared.advanceBinding)).toEqual({ kind: "delayed" })
    expect((await explicitObjectiveDurableState(fixture)).producer).toMatchObject({ sourceGeneration: 1 })
    const terminalInput = await prepareExplicitObjectiveTerminalInput(fixture)
    const completed = await commitTurnTerminal(pool!, terminalInput, undefined, EXPLICIT_OBJECTIVE_TERMINAL_OPTIONS)
    expect(completed.status).toBe("completed")
    const terminal = completed.events.find(event => event.type === "turn.completed")
    if (!terminal) throw new Error("Native explicit Objective terminal event is missing")
    const terminalWitness = await readChronologyWitness({ userId, sessionId, turnId: fixture.turnId,
      rootTaskId: fixture.rootTaskId, boundary: "root_terminal", boundaryEventId: terminal.id })
    if (!terminalWitness) throw new Error("Native explicit Objective terminal witness is missing")
    expect(BigInt(prepared.startWitness.xid8)).toBeLessThan(BigInt(terminalWitness.xid8))

    const terminalState = await explicitObjectiveDurableState(fixture)
    expect(terminalState.generation).toEqual({ generation: "2", consentVersion: prepared.bootstrapBinding.data.expectedConsentVersion })
    expect(terminalState.turn).toMatchObject({ status: "completed" })
    const replacementJobId = await findExplicitOwnerBuildJobId(fixture, "advance", "2")
    const replacement = await readExplicitOwnerBuildBinding(fixture, replacementJobId)
    expect(replacement.data).toMatchObject({ kind: "advance", expectedConsentVersion: prepared.bootstrapBinding.data.expectedConsentVersion,
      expectedSourceGeneration: "2", sourceSessionId: sessionId, sourceTurnId: fixture.turnId,
      sourceRootTaskId: fixture.rootTaskId, nativeStartEventId: prepared.started.id,
      startWitnessEventId: prepared.startWitness.eventId, startWitnessXid8: prepared.startWitness.xid8 })
    expect(replacement.id).not.toBe(prepared.advanceBinding.id)
    const outboxAfterTerminal = await explicitOwnerBuildOutbox(fixture)
    expect(outboxAfterTerminal.filter(row => row.topic === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_INTENT_TOPIC)).toHaveLength(3)
    expect(outboxAfterTerminal.filter(row => row.topic === EXPLICIT_BOOTSTRAP_CONTINUATION_TOPIC)).toHaveLength(1)

    const beforeStale = await explicitObjectiveDurableState(fixture)
    const stale = await deliverExplicitOwnerBuildIntent(fixture, prepared.advanceBinding, 2)
    expect(stale).toEqual({ kind: "processed", result: { status: "unavailable" } })
    expect(await explicitObjectiveDurableState(fixture)).toEqual(beforeStale)
    expect(await explicitOwnerBuildOutbox(fixture)).toEqual(outboxAfterTerminal)

    expect(await deliverExplicitOwnerBuildIntent(fixture, replacement)).toEqual({ kind: "delayed" })
    const resumed = await explicitObjectiveDurableState(fixture)
    expect(resumed.generation).toEqual(terminalState.generation)
    expect(resumed.producer).toMatchObject({ sourceGeneration: 2 })
    const beforeTerminalReplay = await explicitObjectiveDurableState(fixture)
    const terminalReplay = await commitTurnTerminal(pool!, terminalInput, undefined, EXPLICIT_OBJECTIVE_TERMINAL_OPTIONS)
    expect(terminalReplay.status).toBe("completed")
    expect(terminalReplay.events.map(event => event.id)).toEqual(completed.events.map(event => event.id))
    expect(await explicitObjectiveDurableState(fixture)).toEqual(beforeTerminalReplay)
    expect(await explicitOwnerBuildOutbox(fixture)).toEqual(outboxAfterTerminal)
  })

  it("rolls back terminal history and generation when its exact v3 refresh write cannot be confirmed", async () => {
    const userId = await createUser(), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    const prepared = await prepareExplicitObjectiveBuild(fixture)
    const terminalInput = await prepareExplicitObjectiveTerminalInput(fixture)
    const before = await explicitObjectiveDurableState(fixture), outboxBefore = await explicitOwnerBuildOutbox(fixture)
    await expect(commitTurnTerminal(failExplicitOwnerBuildIntentInsert(pool!) as never, terminalInput, undefined,
      EXPLICIT_OBJECTIVE_TERMINAL_OPTIONS)).rejects.toThrow("fixture_explicit_owner_build_intent_write_unconfirmed")
    expect(await explicitObjectiveDurableState(fixture)).toEqual(before)
    expect(await explicitOwnerBuildOutbox(fixture)).toEqual(outboxBefore)
    expect(before.generation).toEqual({ generation: "1", consentVersion: prepared.bootstrapBinding.data.expectedConsentVersion })
    expect(before.turn).toMatchObject({ status: "in_progress", finalResponse: null })
    expect(before.root).toMatchObject({ status: "running" })
    const terminalEvents = await pool!.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM "agent_events"
      WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3 AND "type"='turn.completed'`,
    [fixture.sessionId, fixture.turnId, fixture.rootTaskId])
    expect(terminalEvents.rows[0]?.count).toBe("0")
  })
})
