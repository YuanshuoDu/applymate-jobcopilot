import { randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { Pool, type PoolClient } from "pg"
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
import { acquireRootTaskHistoryChronologyLock, appendRootTaskHistoryChronologyWitness, readRootTaskHistoryChronologyWitness,
  type RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import { backfillRootTerminalChronologyLocatorPage } from "./root-task-history-chronology-locator-backfill.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, updateRootObjectiveHistoryProjection } from "./objective-history-projection.js"
import { bumpRootTaskHistoryEligibleSourceGeneration } from "./root-task-history-eligible-generation.js"
import { readRootTaskHistoryEligibleCoverageCheckpoint } from "./root-task-history-eligible-coverage-checkpoint.js"
import { runRootTaskHistoryEligibleCoverageStep } from "./root-task-history-eligible-coverage-step.js"
import { runRootTaskHistoryEligibleVerifierStep } from "./root-task-history-eligible-verifier-step.js"
import { issueRootTaskHistoryEligibleCoverageCertificate, readRootTaskHistoryEligibleCoverageCertificateStrict } from "./root-task-history-eligible-coverage-certificate.js"
import { readCertifiedRootTaskHistoryEligibleWindow } from "./root-task-history-certified-eligible-window.js"
import { rootTaskHistoryEligibleScopeKey } from "./root-task-history-eligible-window.js"
import { projectRootTaskHistory } from "./root-task-history.js"
import { readRootTaskHistoryFence, type RootTaskHistoryFenceInput } from "./root-task-history-fence.js"
import { readRootTaskHistoryCandidates } from "./root-task-history-source-store.js"
import { parseTaskGraphSnapshot, TASK_GRAPH_SNAPSHOT_VERSION, taskGraphItemId } from "../subagents/task-graph-snapshot.js"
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
const WAIT_TIMEOUT_MS = 8_000
const BLOCKING_PROOF_TIMEOUT_MS = 3_500
const ACCEPTANCE_APPLICATION = `history-consent-accept-${randomUUID()}`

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
const suffix = randomUUID(), prismaApplication = `history-consent-web-${suffix}`, workerApplication = `history-consent-worker-${suffix}`
let prisma: WebPrisma | undefined, pool: Pool | undefined
const users = new Set<string>(), sessions = new Set<string>()
type Fixture = { userId: string; sessionId: string; turnId: string; rootTaskId: string; stepId: string; lease: TurnLease }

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

async function addCanonicalTaskGraph(fixture: Fixture): Promise<void> {
  const childTaskId = `${fixture.rootTaskId}-history-source`
  const snapshot = parseTaskGraphSnapshot({ schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [{
    key: "history-source", templateId: "analyst", goal: "Preserve the historical source task",
    successCriteria: ["The historical task identity remains bound"], dependsOn: [], depth: 1, taskId: childTaskId,
  }] })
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

type AppendBoundaryObservation = {
  candidateCount: string; runCount: string; candidateTurnId: string | null; candidateXid8: string | null
  oldestTurnId: string | null; oldestXid8: string | null; newestTurnId: string | null; newestXid8: string | null
  isCertified: boolean | null; generation: string | null; certificateSourceGeneration: string | null
  certificateProducerRevision: string | null; certificateVerifierRevision: string | null
  terminalEvents: string; terminalWitnesses: string; terminalWitnessOutboxes: string; eventSequence: string | null
}
type PgGateAppendScope = Readonly<{ userId: string; sourceGeneration: string; turnId: string; rootTaskId: string }>
const APPEND_BOUNDARY_SQL = `SELECT
  (SELECT COUNT(*)::text FROM "agent_root_history_eligible_candidates" candidate
    WHERE candidate."userId"=$1 AND candidate."sessionId"=$2 AND candidate."semanticsVersion"=$5
      AND candidate."sourceGeneration"=$3::bigint) AS "candidateCount",
  (SELECT COUNT(*)::text FROM "agent_root_history_session_runs" run
    WHERE run."userId"=$1 AND run."sessionId"=$2 AND run."semanticsVersion"=$5
      AND run."sourceGeneration"=$3::bigint) AS "runCount",
  (SELECT candidate."turnId" FROM "agent_root_history_eligible_candidates" candidate
    WHERE candidate."userId"=$1 AND candidate."sessionId"=$2 AND candidate."semanticsVersion"=$5
      AND candidate."sourceGeneration"=$3::bigint AND candidate."turnId"=$4 AND candidate."rootTaskId"=$6 LIMIT 1) AS "candidateTurnId",
  (SELECT candidate."terminalWitnessXid8"::text FROM "agent_root_history_eligible_candidates" candidate
    WHERE candidate."userId"=$1 AND candidate."sessionId"=$2 AND candidate."semanticsVersion"=$5
      AND candidate."sourceGeneration"=$3::bigint AND candidate."turnId"=$4 AND candidate."rootTaskId"=$6 LIMIT 1) AS "candidateXid8",
  (SELECT run."oldestTurnId" FROM "agent_root_history_session_runs" run
    WHERE run."userId"=$1 AND run."sessionId"=$2 AND run."semanticsVersion"=$5
      AND run."sourceGeneration"=$3::bigint LIMIT 1) AS "oldestTurnId",
  (SELECT run."oldestXid8"::text FROM "agent_root_history_session_runs" run
    WHERE run."userId"=$1 AND run."sessionId"=$2 AND run."semanticsVersion"=$5
      AND run."sourceGeneration"=$3::bigint LIMIT 1) AS "oldestXid8",
  (SELECT run."newestTurnId" FROM "agent_root_history_session_runs" run
    WHERE run."userId"=$1 AND run."sessionId"=$2 AND run."semanticsVersion"=$5
      AND run."sourceGeneration"=$3::bigint LIMIT 1) AS "newestTurnId",
  (SELECT run."newestXid8"::text FROM "agent_root_history_session_runs" run
    WHERE run."userId"=$1 AND run."sessionId"=$2 AND run."semanticsVersion"=$5
      AND run."sourceGeneration"=$3::bigint LIMIT 1) AS "newestXid8",
  (SELECT run."isCertified" FROM "agent_root_history_session_runs" run
    WHERE run."userId"=$1 AND run."sessionId"=$2 AND run."semanticsVersion"=$5
      AND run."sourceGeneration"=$3::bigint LIMIT 1) AS "isCertified",
  (SELECT generation."generation"::text FROM "agent_root_history_eligible_source_generations" generation
    WHERE generation."userId"=$1 AND generation."semanticsVersion"=$5) AS "generation",
  (SELECT certificate."sourceGeneration"::text FROM "agent_root_history_eligible_coverage_certificates" certificate
    WHERE certificate."userId"=$1 AND certificate."semanticsVersion"=$5) AS "certificateSourceGeneration",
  (SELECT certificate."producerRevision"::text FROM "agent_root_history_eligible_coverage_certificates" certificate
    WHERE certificate."userId"=$1 AND certificate."semanticsVersion"=$5) AS "certificateProducerRevision",
  (SELECT certificate."verifierRevision"::text FROM "agent_root_history_eligible_coverage_certificates" certificate
    WHERE certificate."userId"=$1 AND certificate."semanticsVersion"=$5) AS "certificateVerifierRevision",
  (SELECT COUNT(*)::text FROM "agent_events" event WHERE event."sessionId"=$2 AND event."turnId"=$4
    AND event."type"='turn.completed') AS "terminalEvents",
  (SELECT COUNT(*)::text FROM "agent_events" event WHERE event."sessionId"=$2 AND event."turnId"=$4
    AND event."type"='agent.plan.root_task_history_chronology_witness' AND event."payload"->>'boundary'='root_terminal') AS "terminalWitnesses",
  (SELECT COUNT(*)::text FROM "agent_outbox" outbox WHERE outbox."aggregateId"=$2 AND outbox."topic"='agent.events'
    AND outbox."payload"->>'turnId'=$4 AND outbox."payload"->>'type'='agent.plan.root_task_history_chronology_witness'
    AND outbox."payload"->'payload'->>'boundary'='root_terminal') AS "terminalWitnessOutboxes",
  (SELECT session."eventSequence"::text FROM "agent_sessions" session WHERE session."id"=$2 AND session."userId"=$1) AS "eventSequence"`

type PgGate = {
  sessionId: string
  point: "after_begin" | "before_commit"
  reached: ReturnType<typeof deferred<void>>
  resume: ReturnType<typeof deferred<void>>
  backendIdentity?: ReturnType<typeof deferred<{ pid: number; applicationName: string }>>
  rollbackOnCommit?: boolean
  inspection?: ReturnType<typeof deferred<{ events: string; outboxes: string; eventSequence: string } | undefined>>
  appendScope?: PgGateAppendScope
  appendInspection?: ReturnType<typeof deferred<AppendBoundaryObservation | undefined>>
  externalAppendInspection?: ReturnType<typeof deferred<AppendBoundaryObservation | undefined>>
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
          if (gate.appendScope) {
            const values = [gate.appendScope.userId, gate.sessionId, gate.appendScope.sourceGeneration,
              gate.appendScope.turnId, OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, gate.appendScope.rootTaskId]
            const inside = await client.query<AppendBoundaryObservation>(APPEND_BOUNDARY_SQL, values)
            const outside = await pool!.query<AppendBoundaryObservation>(APPEND_BOUNDARY_SQL, values)
            gate.appendInspection?.resolve(inside.rows[0])
            gate.externalAppendInspection?.resolve(outside.rows[0])
          }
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

/** Uses only the actual locator, C7, C8 and certificate writers for one owner. */
async function certifyHistoryFixture(userId: string, sourceSessionIds: readonly string[]) {
  const generation = await inLocatorHistoryTransaction(userId, async (client, lock) => {
    const admitted = await bumpRootTaskHistoryEligibleSourceGeneration(client,
      { userId, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }, lock)
    for (const sessionId of sourceSessionIds) {
      const page = await backfillRootTerminalChronologyLocatorPage(client, { userId, sessionId, limit: 32 }, lock)
      expect(page.nextCursor).toBeNull()
      expect(page.written + page.exact).toBe(1)
    }
    return admitted
  })
  expect(generation.status).toBe("exact")
  let producerDone = false
  for (let count = 0; count < 32 && !producerDone; count += 1) {
    const result = await inLocatorHistoryTransaction(userId,
      (client, lock) => runRootTaskHistoryEligibleCoverageStep(client, userId, lock))
    expect(["advanced", "raw_scan_exhausted"]).toContain(result.status)
    producerDone = result.status === "raw_scan_exhausted"
  }
  expect(producerDone).toBe(true)
  let verifierDone = false
  for (let count = 0; count < 32 && !verifierDone; count += 1) {
    const result = await inLocatorHistoryTransaction(userId,
      (client, lock) => runRootTaskHistoryEligibleVerifierStep(client, userId, lock))
    expect(["advanced", "phase_advanced", "scans_exhausted"]).toContain(result.status)
    verifierDone = result.status === "scans_exhausted"
  }
  expect(verifierDone).toBe(true)
  const certificate = await inLocatorHistoryTransaction(userId, (client, lock) =>
    issueRootTaskHistoryEligibleCoverageCertificate(client,
      { userId, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }, lock))
  expect(certificate.status).toBe("exact")
  if (certificate.status !== "exact") throw new Error("certified_history_certificate_unavailable")
  return certificate.certificate
}

/** Busy historical row must leave the caller's transaction and timeout usable. */
async function assertCertifiedHistoryBusyRecovery(fixture: Fixture, historical: { sessionId: string; turnId: string; rootTaskId: string },
  currentPrior: { turnId: string; rootTaskId: string }, sourceGeneration: string) {
  const input: RootTaskHistoryFenceInput = { lease: fixture.lease, rootTaskId: fixture.rootTaskId,
    rootAttemptCount: 1, stepId: fixture.stepId, now: new Date(), crossSessionRootTaskHistoryEnabled: true }
  const store = createPgDirectRootTaskHistoryStore(pool!)
  const read = () => inLocatorHistoryTransaction(fixture.userId, (client, lock) =>
    withRootTaskHistorySessionAuthorization(client, workerInput(fixture), async (authorized, authorization, allowed) => {
      expect(allowed).toBe(true)
      const window = await readCertifiedRootTaskHistoryEligibleWindow(authorized,
        { fenceInput: input, authorization, historyReadAllowed: allowed }, lock)
      expect(window.status).toBe("exact")
      if (window.status !== "exact") throw new Error("certified_history_window_unavailable")
      expect(window.page).toMatchObject({ rawRowCount: 1, rows: [{ sessionId: historical.sessionId,
        turnId: historical.turnId, rootTaskId: historical.rootTaskId, sourceGeneration }],
      work: { skippedCurrentSessionRuns: 1, runContainmentSeekCount: 1 } })
      const fence = await readRootTaskHistoryFence(authorized, input)
      if (!fence?.currentStartWitness || !fence.currentOrigin || !window.page.rows[0]) throw new Error("certified_history_order_unavailable")
      const scopeKey = rootTaskHistoryEligibleScopeKey({ semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION,
        objectiveDigest: fence.objectiveDigest, canonicalOrigin: fence.currentOrigin,
        scheduledCriteria: fence.scheduledAutomationCriteria ?? null })
      const run = await authorized.query<{ isCertified: boolean; xid8: string }>(`SELECT run."isCertified", run."newestXid8"::text AS "xid8"
        FROM "agent_root_history_session_runs" run
        JOIN "agent_root_history_eligible_candidates" newest ON newest."candidateId"=run."newestCandidateId"
          AND newest."sourceGeneration"=run."sourceGeneration" AND newest."scopeKey"=run."scopeKey"
          AND newest."userId"=run."userId" AND newest."sessionId"=run."sessionId"
        JOIN "agent_root_history_eligible_candidates" oldest ON oldest."candidateId"=run."oldestCandidateId"
          AND oldest."sourceGeneration"=run."sourceGeneration" AND oldest."scopeKey"=run."scopeKey"
          AND oldest."userId"=run."userId" AND oldest."sessionId"=run."sessionId"
        WHERE run."userId"=$1 AND run."sessionId"=$2 AND run."semanticsVersion"=$3 AND run."sourceGeneration"=$4::bigint
          AND newest."turnId"=$5 AND newest."rootTaskId"=$6 AND oldest."turnId"=$5 AND oldest."rootTaskId"=$6
          AND run."scopeKey"=$7 AND newest."terminalWitnessXid8"=run."newestXid8" AND oldest."terminalWitnessXid8"=run."oldestXid8"`,
      [fixture.userId, fixture.sessionId, OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, sourceGeneration, currentPrior.turnId, currentPrior.rootTaskId, scopeKey])
      expect(run.rows).toHaveLength(1)
      expect(run.rows[0]?.isCertified).toBe(false)
      if (!run.rows[0]) throw new Error("certified_history_order_unavailable")
      expect(BigInt(window.page.rows[0].xid8)).toBeLessThan(BigInt(run.rows[0].xid8))
      expect(BigInt(run.rows[0].xid8)).toBeLessThan(BigInt(fence.currentStartWitness.xid8))
      const certified = await store.loadCertifiedWithClient(authorized,
        { fenceInput: input, authorization, historyReadAllowed: allowed }, lock)
      if (certified.status !== "exact") throw new Error("certified_history_packet_unavailable")
      const legacy = await store.loadWithClient(authorized, input)
      const legacyCrossSession = legacy.filter(outcome => outcome.sourceSessionDiffers === true)
      expect(legacy.filter(outcome => outcome.sourceSessionDiffers === false)).toMatchObject([
        { sourceTurnId: currentPrior.turnId, sourceRootTaskId: currentPrior.rootTaskId },
      ])
      const legacySameSession = await store.loadWithClient(authorized, { ...input, crossSessionRootTaskHistoryEnabled: false })
      expect(legacySameSession).toMatchObject([{ sourceTurnId: currentPrior.turnId, sourceRootTaskId: currentPrior.rootTaskId }])
      expect(certified.outcomes).toEqual(legacyCrossSession)
      expect(certified.packet).toEqual(projectRootTaskHistory(legacyCrossSession, true))
      expect(certified.packet).not.toBeNull()
      expect(certified.outcomes).toHaveLength(1)
      expect(certified.outcomes[0]).toMatchObject({ sourceTurnId: historical.turnId,
        sourceRootTaskId: historical.rootTaskId, sourceSessionDiffers: true })
      return certified
    }))
  const baseline = (await read()).workResult
  const blocker = await pool!.connect()
  try {
    await blocker.query("BEGIN")
    const held = await blocker.query(`SELECT "id" FROM "agent_sessions" WHERE "id"=$1 AND "userId"=$2 FOR UPDATE`,
      [historical.sessionId, fixture.userId])
    expect(held.rowCount).toBe(1)
    await inLocatorHistoryTransaction(fixture.userId, (client, lock) =>
      withRootTaskHistorySessionAuthorization(client, workerInput(fixture), async (authorized, authorization, allowed) => {
        expect(allowed).toBe(true)
        await authorized.query("SELECT set_config('statement_timeout',$1,true)", [String(BLOCKING_PROOF_TIMEOUT_MS)])
        const before = await authorized.query<{ lock_timeout: string }>("SHOW lock_timeout")
        const result = await store.loadCertifiedWithClient(authorized,
          { fenceInput: input, authorization, historyReadAllowed: allowed }, lock)
        expect(result).toEqual({ status: "unavailable" })
        expect((await authorized.query<{ value: number }>("SELECT 1 AS value")).rows[0]?.value).toBe(1)
        const after = await authorized.query<{ lock_timeout: string }>("SHOW lock_timeout")
        expect(after.rows).toEqual(before.rows)
      }))
  } finally {
    try { await blocker.query("ROLLBACK") } finally { blocker.release() }
  }
  expect((await read()).workResult).toEqual(baseline)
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

async function buildPlannerHistoryContext(fixture: Fixture) {
  const scope = { userId: fixture.userId }, now = new Date()
  const snapshot = { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] } as const
  const request = { scope, sessionId: fixture.sessionId, turnId: fixture.turnId, stepId: fixture.stepId,
    snapshot, lease: { ownerId: fixture.lease.ownerId, leaseVersion: fixture.lease.leaseVersion, now }, now }
  return buildCanonicalRootTaskHistoryContext({ pool: pool!, scope, lease: fixture.lease,
    rootTaskId: fixture.rootTaskId, rootAttemptCount: 1, reader: createPgDirectRootTaskHistoryStore(pool!),
    base: new StepContextBuilder(createPgInputClaimStore(pool!, scope)), request, snapshot, turnInput: { goal: "History consent integration" },
    crossSessionRootTaskHistoryEnabled: true })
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

  it("invalidates a C7 page that raced a real canonical terminal and indexes the terminal in the next generation", async () => {
    const userId = await createUser(), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    await addCanonicalTaskGraph(fixture)
    await setMatchingHistoryObjective(fixture)
    const prepared = await prepareCompletedStep(fixture)
    const sourceGeneration = await inLocatorHistoryTransaction(userId, (client, lock) =>
      bumpRootTaskHistoryEligibleSourceGeneration(client,
        { userId, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }, lock))
    expect(sourceGeneration).toEqual({ status: "exact", generation: "1" })

    const terminalApplication = `history-terminal-race-${randomUUID()}`
    const pageReady = deferred<{ pid: number }>(), releasePage = deferred<void>()
    let page: Promise<unknown> | undefined
    let completion: ReturnType<typeof commitTurnTerminal> | undefined
    try {
      page = inLocatorHistoryTransaction(userId, async (client, lock) => {
        const step = await runRootTaskHistoryEligibleCoverageStep(client, userId, lock)
        const checkpoint = await readRootTaskHistoryEligibleCoverageCheckpoint(client,
          { userId, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }, lock)
        expect(step).toEqual({ status: "advanced", scanned: 1, inserted: 0, exact: 0, ineligible: 1 })
        expect(checkpoint).toMatchObject({ status: "exact", checkpoint: { sourceGeneration: "1", lastExhaustedSessionId: sessionId } })
        const pid = Number((await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid)
        pageReady.resolve({ pid })
        await releasePage.promise
      })
      const owner = await Promise.race([pageReady.promise, page.then(() => { throw new Error("C7 page ended before its barrier") })])
      expect(owner.pid).toBeGreaterThan(0)
      completion = commitTurnTerminal(testPool(terminalApplication), {
        owner: prepared.owner, response: JSON.stringify({ response: "Terminal history fixture" }), now: prepared.now,
        stepId: fixture.stepId, finalItemId: `history-final-${fixture.turnId}`,
        finalContent: { text: "Terminal history fixture" }, stepCount: 1, toolCallCount: 0,
        usage: { inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0 },
      }, undefined, { persistTerminalLocator: true, maintainEligibleDirectory: true })
      void completion.catch(() => undefined)
      await waitForBlockedBy(terminalApplication, owner.pid, BLOCKING_PROOF_TIMEOUT_MS)
      releasePage.resolve()
      await page
      const terminal = await completion
      const terminalEvent = terminal.events.find(event => event.type === "turn.completed")
      if (!terminalEvent) throw new Error("Canonical terminal event is missing")
      const witness = await readChronologyWitness({ userId, sessionId, turnId: fixture.turnId,
        rootTaskId: fixture.rootTaskId, boundary: "root_terminal", boundaryEventId: terminalEvent.id })
      expect(witness).toBeDefined()
      expect(await readReleaseLocatorState(fixture)).toMatchObject({ status: "completed", terminalEventId: terminalEvent.id,
        terminalWitnessEventId: witness!.eventId, terminalWitnessXid8: witness!.xid8 })

      const currentGeneration = await pool!.query<{ generation: string }>(`SELECT "generation"::text AS generation
        FROM "agent_root_history_eligible_source_generations" WHERE "userId"=$1 AND "semanticsVersion"=$2`,
      [userId, OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION])
      expect(currentGeneration.rows).toEqual([{ generation: "2" }])
      await inLocatorHistoryTransaction(userId, async (client, lock) => {
        await expect(readRootTaskHistoryEligibleCoverageCheckpoint(client,
          { userId, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }, lock))
          .rejects.toMatchObject({ code: "persistence_conflict" })
      })

      const restarted = await inLocatorHistoryTransaction(userId, async (client, lock) => ({
        step: await runRootTaskHistoryEligibleCoverageStep(client, userId, lock),
        checkpoint: await readRootTaskHistoryEligibleCoverageCheckpoint(client,
          { userId, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }, lock),
      }))
      expect(restarted.step).toEqual({ status: "advanced", scanned: 1, inserted: 1, exact: 0, ineligible: 0 })
      expect(restarted.checkpoint).toMatchObject({ status: "exact", checkpoint: { sourceGeneration: "2", lastExhaustedSessionId: sessionId } })
      const rows = await pool!.query(`SELECT candidate."terminalEventId", candidate."terminalWitnessEventId",
          candidate."terminalWitnessXid8"::text AS "xid8", run."sourceGeneration"::text AS "generation"
        FROM "agent_root_history_eligible_candidates" candidate JOIN "agent_root_history_session_runs" run
          ON run."userId"=candidate."userId" AND run."semanticsVersion"=candidate."semanticsVersion"
            AND run."sourceGeneration"=candidate."sourceGeneration" AND run."scopeKey"=candidate."scopeKey"
            AND run."sessionId"=candidate."sessionId"
        WHERE candidate."userId"=$1 AND candidate."sessionId"=$2 AND candidate."turnId"=$3
          AND candidate."rootTaskId"=$4 AND candidate."sourceGeneration"=2`, [userId, sessionId, fixture.turnId, fixture.rootTaskId])
      expect(rows.rows).toEqual([{ terminalEventId: terminalEvent.id, terminalWitnessEventId: witness!.eventId,
        xid8: witness!.xid8, generation: "2" }])
    } finally {
      releasePage.resolve()
      await Promise.allSettled([...(page ? [page] : []), ...(completion ? [completion] : [])])
    }
  })

  it("completes a canonical terminal in private maintenance mode when no generation exists", async () => {
    const userId = await createUser(), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    await addCanonicalTaskGraph(fixture)
    await setMatchingHistoryObjective(fixture)
    const prepared = await prepareCompletedStep(fixture)
    const terminal = await commitTurnTerminal(pool!, {
      owner: prepared.owner, response: JSON.stringify({ response: "Terminal history fixture" }), now: prepared.now,
      stepId: fixture.stepId, finalItemId: `history-final-${fixture.turnId}`,
      finalContent: { text: "Terminal history fixture" }, stepCount: 1, toolCallCount: 0,
      usage: { inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0 },
    }, undefined, { persistTerminalLocator: true, maintainEligibleDirectory: true })
    const terminalEvent = terminal.events.find(event => event.type === "turn.completed")
    if (!terminalEvent) throw new Error("Canonical terminal event is missing")
    const witness = await readChronologyWitness({ userId, sessionId, turnId: fixture.turnId,
      rootTaskId: fixture.rootTaskId, boundary: "root_terminal", boundaryEventId: terminalEvent.id })
    expect(witness).toBeDefined()
    expect(await readReleaseLocatorState(fixture)).toMatchObject({ status: "completed", terminalEventId: terminalEvent.id,
      terminalWitnessEventId: witness!.eventId, terminalWitnessXid8: witness!.xid8 })
    const generation = await pool!.query(`SELECT 1 FROM "agent_root_history_eligible_source_generations"
      WHERE "userId"=$1 AND "semanticsVersion"=$2`, [userId, OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION])
    expect(generation.rowCount).toBe(0)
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

      const prepared = await prepareCompletedStep(fixture)
      const terminal = await commitTurnTerminal(pool!, {
        owner: prepared.owner, response: JSON.stringify({ response: "Terminal history fixture" }), now: prepared.now,
        stepId: fixture.stepId, finalItemId: `history-final-${fixture.turnId}`,
        finalContent: { text: "Terminal history fixture" }, stepCount: 1, toolCallCount: 0,
        usage: { inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0 },
      }, undefined, { persistTerminalLocator: true, persistEligibleCandidate: true })
      const terminalEvent = terminal.events.find(event => event.type === "turn.completed")
      if (!terminalEvent) throw new Error("Opted-in Worker terminal event is missing")
      const witness = await readChronologyWitness({ userId, sessionId, turnId: fixture.turnId,
        rootTaskId: fixture.rootTaskId, boundary: "root_terminal", boundaryEventId: terminalEvent.id })
      expect(witness).toBeDefined()
      expect(await readReleaseLocatorState(fixture)).toMatchObject({ terminalEventId: terminalEvent.id,
        terminalWitnessEventId: witness!.eventId, terminalWitnessXid8: witness!.xid8 })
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

      const restarted = await inLocatorHistoryTransaction(userId, async (client, lock) => ({
        step: await runRootTaskHistoryEligibleCoverageStep(client, userId, lock),
        checkpoint: await readRootTaskHistoryEligibleCoverageCheckpoint(client,
          { userId, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }, lock),
      }), resumePool)
      expect(restarted.step).toEqual({ status: "raw_scan_exhausted", scanned: 0, inserted: 0, exact: 0, ineligible: 0 })
      expect(restarted.checkpoint).toMatchObject({ status: "exact", checkpoint: {
        sourceGeneration: "2", revision: "5", phase: "raw_scan_exhausted", lastExhaustedSessionId: null, activeSession: null,
      } })
    } finally {
      await Promise.all([firstPool.end(), resumePool.end()])
    }
  })

  it("keeps a certified generation stable across committed terminal appends and rolls back an uncommitted append", async () => {
    const userId = await createUser()
    const sourceSession = await createSession(userId), appendSession = await createSession(userId), readerSession = await createSession(userId)
    await setConsent(userId, true, 0)
    const source = await createTurn(userId, sourceSession)
    await addCanonicalTaskGraph(source)
    await setMatchingHistoryObjective(source)
    const sourcePrepared = await prepareCompletedStep(source)
    const sourceTerminal = await commitTurnTerminal(pool!, {
      owner: sourcePrepared.owner, response: JSON.stringify({ response: "Certified source fixture" }), now: sourcePrepared.now,
      stepId: source.stepId, finalItemId: `history-final-${source.turnId}`,
      finalContent: { text: "Certified source fixture" }, stepCount: 1, toolCallCount: 0,
      usage: { inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0 },
    }, undefined, { persistTerminalLocator: true, maintainEligibleDirectory: true })
    const sourceTerminalEvent = sourceTerminal.events.find(event => event.type === "turn.completed")
    if (!sourceTerminalEvent) throw new Error("Canonical source terminal event is missing")
    const sourceWitness = await readChronologyWitness({ userId, sessionId: sourceSession, turnId: source.turnId,
      rootTaskId: source.rootTaskId, boundary: "root_terminal", boundaryEventId: sourceTerminalEvent.id })
    expect(sourceWitness).toBeDefined()

    const certificate = await certifyHistoryFixture(userId, [sourceSession])
    const readAuthority = () => inLocatorHistoryTransaction(userId, async (client, lock) => {
      const current = await readRootTaskHistoryEligibleCoverageCertificateStrict(client,
        { userId, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }, lock)
      const generation = await client.query<{ generation: string }>(`SELECT "generation"::text AS generation
        FROM "agent_root_history_eligible_source_generations" WHERE "userId"=$1 AND "semanticsVersion"=$2`,
      [userId, OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION])
      return { current, generation: generation.rows[0]?.generation }
    })
    const assertAuthorityUnchanged = async () => expect(await readAuthority()).toEqual({
      current: { status: "exact", certificate }, generation: certificate.sourceGeneration,
    })
    await assertAuthorityUnchanged()

    const append = await createTurn(userId, appendSession)
    await addCanonicalTaskGraph(append)
    await setMatchingHistoryObjective(append)
    const appendPrepared = await prepareCompletedStep(append)
    const appendBefore = await chronologyState(appendSession)
    const appendValues = [userId, appendSession, certificate.sourceGeneration, append.turnId,
      OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, append.rootTaskId]
    const appendGate: PgGate = { sessionId: appendSession, point: "before_commit", reached: deferred<void>(), resume: deferred<void>(),
      appendScope: { userId, sourceGeneration: certificate.sourceGeneration, turnId: append.turnId, rootTaskId: append.rootTaskId },
      appendInspection: deferred<AppendBoundaryObservation | undefined>(),
      externalAppendInspection: deferred<AppendBoundaryObservation | undefined>() }
    const appendCommit = commitTurnTerminal(testPool(`history-certified-append-${suffix}`, appendGate) as never, {
      owner: appendPrepared.owner, response: JSON.stringify({ response: "Committed certified append" }), now: appendPrepared.now,
      stepId: append.stepId, finalItemId: `history-final-${append.turnId}`,
      finalContent: { text: "Committed certified append" }, stepCount: 1, toolCallCount: 0,
      usage: { inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0 },
    }, undefined, { persistTerminalLocator: true, maintainEligibleDirectory: true })
    try {
      await Promise.race([appendGate.reached.promise, appendCommit.then(() => {
        throw new Error("Certified append transaction passed its commit gate unexpectedly")
      }, error => { throw error })])
      const [staged, external] = await Promise.all([appendGate.appendInspection!.promise, appendGate.externalAppendInspection!.promise])
      expect(external).toMatchObject({ candidateCount: "0", runCount: "0", candidateTurnId: null,
        oldestTurnId: null, newestTurnId: null, terminalEvents: "0", terminalWitnesses: "0", terminalWitnessOutboxes: "0",
        generation: certificate.sourceGeneration, certificateSourceGeneration: certificate.sourceGeneration,
        certificateProducerRevision: certificate.producerRevision, certificateVerifierRevision: certificate.verifierRevision,
        eventSequence: appendBefore?.eventSequence })
      expect(staged).toMatchObject({ candidateCount: "1", runCount: "1", candidateTurnId: append.turnId,
        oldestTurnId: append.turnId, newestTurnId: append.turnId, isCertified: false,
        terminalEvents: "1", terminalWitnesses: "1", terminalWitnessOutboxes: "1",
        generation: certificate.sourceGeneration, certificateSourceGeneration: certificate.sourceGeneration,
        certificateProducerRevision: certificate.producerRevision, certificateVerifierRevision: certificate.verifierRevision })
      expect(staged?.candidateXid8).toBe(staged?.oldestXid8)
      expect(staged?.candidateXid8).toBe(staged?.newestXid8)
      expect(BigInt(staged?.candidateXid8 ?? "0")).toBeGreaterThan(BigInt(sourceWitness!.xid8))
      expect(BigInt(staged?.eventSequence ?? "0")).toBeGreaterThan(BigInt(appendBefore?.eventSequence ?? "0"))
      appendGate.resume.resolve()
      const committed = await appendCommit
      const event = committed.events.find(candidate => candidate.type === "turn.completed")
      if (!event) throw new Error("Committed append terminal event is missing")
      const witness = await readChronologyWitness({ userId, sessionId: appendSession, turnId: append.turnId,
        rootTaskId: append.rootTaskId, boundary: "root_terminal", boundaryEventId: event.id })
      expect(witness).toBeDefined()
      expect(witness!.xid8).toBe(staged?.candidateXid8)
      expect(await pool!.query<AppendBoundaryObservation>(APPEND_BOUNDARY_SQL, appendValues).then(result => result.rows[0]))
        .toEqual(staged)
      await assertAuthorityUnchanged()
    } finally {
      appendGate.resume.resolve()
      await Promise.allSettled([appendCommit])
    }

    const rollback = await createTurn(userId, appendSession)
    await addCanonicalTaskGraph(rollback)
    await setMatchingHistoryObjective(rollback)
    const rollbackPrepared = await prepareCompletedStep(rollback), beforeRollback = await chronologyState(appendSession)
    const rollbackGate: PgGate = { sessionId: appendSession, point: "before_commit", rollbackOnCommit: true,
      reached: deferred<void>(), resume: deferred<void>(), appendScope: { userId, sourceGeneration: certificate.sourceGeneration,
        turnId: rollback.turnId, rootTaskId: rollback.rootTaskId },
      inspection: deferred<{ events: string; outboxes: string; eventSequence: string } | undefined>(),
      appendInspection: deferred<AppendBoundaryObservation | undefined>(),
      externalAppendInspection: deferred<AppendBoundaryObservation | undefined>() }
    const rollbackCommit = commitTurnTerminal(testPool(`history-certified-rollback-${suffix}`, rollbackGate) as never, {
      owner: rollbackPrepared.owner, response: JSON.stringify({ response: "Rolled back certified append" }), now: rollbackPrepared.now,
      stepId: rollback.stepId, finalItemId: `history-final-${rollback.turnId}`,
      finalContent: { text: "Rolled back certified append" }, stepCount: 1, toolCallCount: 0,
      usage: { inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0 },
    }, undefined, { persistTerminalLocator: true, maintainEligibleDirectory: true })
    await expect(rollbackCommit).rejects.toThrow("intentional chronology transaction rollback")
    const [rolledBackStage, committedOnly] = await Promise.all([rollbackGate.appendInspection!.promise,
      rollbackGate.externalAppendInspection!.promise])
    expect(rolledBackStage).toMatchObject({ candidateCount: "2", runCount: "1", candidateTurnId: rollback.turnId,
      oldestTurnId: append.turnId, newestTurnId: rollback.turnId, isCertified: false,
      terminalEvents: "1", terminalWitnesses: "1", terminalWitnessOutboxes: "1",
      generation: certificate.sourceGeneration, certificateSourceGeneration: certificate.sourceGeneration,
      certificateProducerRevision: certificate.producerRevision, certificateVerifierRevision: certificate.verifierRevision })
    expect(BigInt(rolledBackStage?.oldestXid8 ?? "0")).toBeLessThan(BigInt(rolledBackStage?.newestXid8 ?? "0"))
    expect(rolledBackStage?.candidateXid8).toBe(rolledBackStage?.newestXid8)
    expect(committedOnly).toMatchObject({ candidateCount: "1", runCount: "1", candidateTurnId: null,
      oldestTurnId: append.turnId, newestTurnId: append.turnId, isCertified: false,
      terminalEvents: "0", terminalWitnesses: "0", terminalWitnessOutboxes: "0",
      generation: certificate.sourceGeneration, certificateSourceGeneration: certificate.sourceGeneration,
      certificateProducerRevision: certificate.producerRevision, certificateVerifierRevision: certificate.verifierRevision,
      eventSequence: beforeRollback?.eventSequence })
    expect(await rollbackGate.inspection?.promise).toMatchObject({ events: "2", outboxes: "2" })
    expect(await chronologyState(appendSession)).toEqual(beforeRollback)
    expect(await readReleaseLocatorState(rollback)).toMatchObject({ status: "in_progress", terminalEventId: null,
      terminalWitnessEventId: null, terminalWitnessXid8: null })
    const rollbackStatus = await pool!.query<{ turnStatus: string; rootStatus: string; terminalEvents: string }>(`SELECT turn."status" AS "turnStatus",
      root."status" AS "rootStatus", (SELECT COUNT(*)::text FROM "agent_events" event WHERE event."sessionId"=turn."sessionId"
        AND event."turnId"=turn."id" AND event."type"='turn.completed') AS "terminalEvents"
      FROM "agent_turns" turn JOIN "sub_agent_tasks" root ON root."id"=turn."rootTaskId"
      WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND root."turnId"=turn."id"` ,
    [rollback.turnId, appendSession, userId])
    expect(rollbackStatus.rows).toEqual([{ turnStatus: "in_progress", rootStatus: "running", terminalEvents: "0" }])
    await assertAuthorityUnchanged()
    const afterRollback = await pool!.query<AppendBoundaryObservation>(APPEND_BOUNDARY_SQL, [userId, appendSession,
      certificate.sourceGeneration, rollback.turnId, OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, rollback.rootTaskId])
    expect(afterRollback.rows[0]).toMatchObject({ candidateCount: "1", runCount: "1", candidateTurnId: null,
      terminalEvents: "0", terminalWitnesses: "0", terminalWitnessOutboxes: "0", eventSequence: beforeRollback?.eventSequence })
    expect(await pool!.query<AppendBoundaryObservation>(APPEND_BOUNDARY_SQL, appendValues).then(result => result.rows[0]))
      .toMatchObject({ candidateCount: "1", runCount: "1", candidateTurnId: append.turnId,
        oldestTurnId: append.turnId, newestTurnId: append.turnId, isCertified: false,
        generation: certificate.sourceGeneration, certificateSourceGeneration: certificate.sourceGeneration,
        certificateProducerRevision: certificate.producerRevision, certificateVerifierRevision: certificate.verifierRevision })

    const reader = await createTurn(userId, readerSession)
    await setMatchingHistoryObjective(reader)
    await appendRootTurnStarted(reader)
    const fenceInput: RootTaskHistoryFenceInput = { lease: reader.lease, rootTaskId: reader.rootTaskId,
      rootAttemptCount: 1, stepId: reader.stepId, now: new Date(), crossSessionRootTaskHistoryEnabled: true }
    const store = createPgDirectRootTaskHistoryStore(pool!)
    const authorizedRead = await inLocatorHistoryTransaction(userId, (client, lock) =>
      withRootTaskHistorySessionAuthorization(client, workerInput(reader), async (authorized, authorization, allowed) => {
        expect(allowed).toBe(true)
        return store.loadCertifiedWithClient(authorized, { fenceInput, authorization, historyReadAllowed: allowed }, lock)
      }))
    expect(authorizedRead.historyReadAllowed).toBe(true)
    expect(authorizedRead.workResult.status).toBe("exact")
    if (authorizedRead.workResult.status !== "exact") throw new Error("Certified append reader returned unavailable")
    expect(authorizedRead.workResult.outcomes).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceTurnId: source.turnId, sourceRootTaskId: source.rootTaskId }),
      expect.objectContaining({ sourceTurnId: append.turnId, sourceRootTaskId: append.rootTaskId }),
    ]))
    expect(authorizedRead.workResult.outcomes.map(outcome => outcome.sourceTurnId)).not.toContain(rollback.turnId)
    expect(authorizedRead.workResult.packet).not.toBeNull()
  }, 90_000)

  it("reads a real certified historical packet and recovers after an exact source row is busy", async () => {
    const userId = await createUser()
    await setConsent(userId, true, 0)
    const historicalSession = await createSession(userId), currentSession = await createSession(userId)
    const goal = "Find software engineering roles in Dublin"
    const jobId = randomUUID()
    await pool!.query(`INSERT INTO "Job" ("id","userId","company","role","location","status","url","description","source","updatedAt")
      VALUES ($1,$2,'Fixture Labs','Software Engineer','Dublin','saved',$3,'Synthetic owned role','greenhouse',CURRENT_TIMESTAMP)`,
    [jobId, userId, "https://jobs.example.invalid/fixture-role"])
    // @ts-expect-error Worker Vitest supplies the Web alias for the genuine command service.
    const { AgentCommandService } = await import("@/lib/agent/control-plane/commands/agent-command-service")
    const { createCanonicalTurnRuntime } = await import("../canonical-turn-runtime.js")
    const { runTurnJob } = await import("../turns/turn-queue.js")
    const { createPgDurableWaitPort } = await import("../subagents/durable-wait-store.js")
    const { reconcileDurableWaits } = await import("../subagents/durable-wait-resolver.js")
    const { createProductionChildExecutor } = await import("../subagents/production-child-runtime.js")
    const { runSubagentQueueJob } = await import("../../queue/subagent-pause-dispatch.js")
    const { classifyCertifiedHistoryScoutDiagnostic, createCertifiedHistoryModelScript, startCertifiedHistoryCurrentTurn,
      buildCertifiedHistoryScoutResult } = await import("./root-task-history-certified-read.fixture.js")
    const runHistorical = async (targetSession: string) => {
      const started = await new AgentCommandService(prisma as never).start({ userId, sessionId: targetSession,
        clientMessageId: `history-certified-${randomUUID()}`, source: "user", content: [{ type: "text", text: goal }] })
      expect(started.disposition).toBe("started")
      const ownerId = `history-certified-worker-${randomUUID()}`
      let release!: () => void
      const script = createCertifiedHistoryModelScript({ goal, releaseAfterWait: new Promise(resolve => { release = resolve }) })
      const authorizeUsage = async () => ({ outputReservationRequired: false, maxOutputTokens: null,
        settle: async () => undefined, settleUnknown: async () => undefined })
      const runtime = await createCanonicalTurnRuntime(pool!, { workerId: ownerId,
        productionFlags: { taskGraphPlanningEnabled: true, childExecutionEnabled: true, coordinationEnabled: true,
          consumeWaitOutcomes: true, canonicalAutomationEnabled: false, turnBoundaryCompactionEnabled: false },
        taskGraphCommandPort: createPgTaskGraphCommandPort(pool!), taskGraphTemplates: TASK_GRAPH_TEMPLATES,
        authorizeUsage, modelRuntimeFactory: () => ({ adapter: script.adapter, registry: {} as never, candidates: [] }) })
      try {
        const payload = { turnId: started.turnId, sessionId: targetSession, ownerId }
        const run = () => runTurnJob({ data: payload, attemptsMade: 0 }, { pool: pool!, execute: runtime.execute,
          waitHandoff: input => createPgDurableWaitPort(pool!).suspendAndRelease(input) })
        const waiting = await run()
        expect(waiting.status).toBe("waiting_for_dependency")
        if (!("waitId" in waiting) || !waiting.waitId) throw new Error("certified_history_wait_unavailable")
        const bound = await pool!.query<{ rootTaskId: string; taskId: string }>(`SELECT root."id" AS "rootTaskId", child."id" AS "taskId"
          FROM "agent_turns" turn JOIN "agent_sessions" session ON session."id"=turn."sessionId" AND session."userId"=turn."userId"
          JOIN "sub_agent_tasks" root ON root."id"=turn."rootTaskId" AND root."sessionId"=turn."sessionId" AND root."turnId"=turn."id"
          JOIN "sub_agent_tasks" child ON child."parentTaskId"=root."id" AND child."rootTaskId"=root."id" AND child."turnId"=turn."id"
          WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND child."role"='scout'`,
        [started.turnId, targetSession, userId])
        expect(bound.rows).toHaveLength(1)
        const { rootTaskId, taskId } = bound.rows[0]!
        const wait = await pool!.query<{ targetTaskIds: unknown; status: string }>(`SELECT "targetTaskIds","status"
          FROM "agent_wait_conditions" WHERE "id"=$1 AND "userId"=$2 AND "sessionId"=$3 AND "turnId"=$4 AND "parentTaskId"=$5`,
        [waiting.waitId, userId, targetSession, started.turnId, rootTaskId])
        expect(wait.rows).toEqual([{ targetTaskIds: [taskId], status: "waiting" }])
        let childRound = 0
        const executor = createProductionChildExecutor({ pool: pool!, authorizeUsage,
          jobDiscoveryClient: { discover: async () => { throw new Error("fixture_external_discovery_forbidden") } },
          modelRuntimeFactory: () => ({ ...script.adapter, async *stream(request) {
            childRound += 1
            if (childRound === 1) {
              yield { type: "tool_call_completed" as const, callId: "certified-history-search", name: "jobs.search",
                arguments: { target: "Software Engineer", location: "Dublin", limit: 10 } }
              yield { type: "completed" as const, finishReason: "tool_calls" as const }
              return
            }
            if (childRound !== 2) throw new Error("certified_history_unexpected_child_request")
            yield { type: "text_delta" as const, text: buildCertifiedHistoryScoutResult(request) }
            yield { type: "completed" as const, finishReason: "stop" as const }
          } }) })
        let execution: "not_called" | "returned" | "threw" = "not_called"
        let errorName: unknown, errorCode: unknown
        const observedExecutor: typeof executor = async input => {
          try {
            const result = await executor(input)
            execution = "returned"
            return result
          } catch (error: unknown) {
            execution = "threw"
            if (error instanceof Error) errorName = error.name
            if (error && typeof error === "object" && "code" in error) errorCode = error.code
            throw error
          }
        }
        const child = await runSubagentQueueJob(pool!, runtime.manager, observedExecutor,
          { taskId, sessionId: targetSession, rootTaskId, ownerId: `history-child-${randomUUID()}` })
        if (child.status !== "completed") {
          try {
            const diagnostic = await pool!.query<{ failureReason: unknown; structuredFailure: unknown; searchCalls: number;
              searchCompleted: number; searchResults: number; searchSucceeded: number }>(`SELECT task."failureReason",
                task."result"->>'structuredOutputFailureCategory' AS "structuredFailure",
                COUNT(item."id") FILTER (WHERE item."type"='tool_call')::int AS "searchCalls",
                COUNT(item."id") FILTER (WHERE item."type"='tool_call' AND item."status"='completed')::int AS "searchCompleted",
                COUNT(item."id") FILTER (WHERE item."type"='tool_result')::int AS "searchResults",
                COUNT(item."id") FILTER (WHERE item."type"='tool_result' AND item."status"='completed'
                  AND item."content"->>'errorCode' IS NULL)::int AS "searchSucceeded"
              FROM "sub_agent_tasks" task JOIN "agent_sessions" session ON session."id"=task."sessionId" AND session."userId"=$4
              LEFT JOIN "agent_steps" step ON step."taskId"=task."id" AND step."sessionId"=task."sessionId"
                AND step."turnId"=task."turnId" AND step."attempt"=task."attemptCount"
              LEFT JOIN "agent_items" item ON item."stepId"=step."id" AND item."taskId"=task."id"
                AND item."sessionId"=task."sessionId" AND item."turnId"=task."turnId"
                AND item."type" IN ('tool_call','tool_result') AND item."content"->>'toolCallId'='certified-history-search'
              WHERE task."id"=$1 AND task."sessionId"=$2 AND task."turnId"=$3 AND task."rootTaskId"=$5
              GROUP BY task."id",task."failureReason",task."result"`, [taskId, targetSession, started.turnId, userId, rootTaskId])
            const row = diagnostic.rows[0]
            if (diagnostic.rows.length !== 1 || !row) throw new Error("fixture_diagnostic_unavailable")
            console.error("CERTIFIED_HISTORY_SCOUT_FAILURE", JSON.stringify(classifyCertifiedHistoryScoutDiagnostic({
              rounds: childRound, execution, errorName, errorCode, failureReason: row.failureReason,
              structuredFailure: row.structuredFailure, searchCalls: row.searchCalls, searchCompleted: row.searchCompleted,
              searchResults: row.searchResults, searchSucceeded: row.searchSucceeded, reason: child.reason,
            })))
          } catch { console.error("CERTIFIED_HISTORY_SCOUT_FAILURE diagnostic_unavailable") }
        }
        expect(child.status).toBe("completed")
        const verified = await pool!.query<{ result: unknown }>(`SELECT "result" FROM "sub_agent_tasks" WHERE "id"=$1 AND "sessionId"=$2
          AND "turnId"=$3 AND "rootTaskId"=$4 AND "status"='completed'`, [taskId, targetSession, started.turnId, rootTaskId])
        expect(verified.rows).toHaveLength(1)
        expect(verified.rows[0]?.result).toMatchObject({ taskGraphVerificationReport: { status: "passed",
          criteria: expect.arrayContaining([expect.objectContaining({ criterionId: "candidate-count", status: "passed" })]) } })
        const toolEvidence = await pool!.query<{ count: number }>(`SELECT COUNT(*)::int AS "count" FROM "agent_items" AS result
          JOIN "agent_items" AS call_item ON call_item."sessionId"=result."sessionId" AND call_item."turnId"=result."turnId"
            AND call_item."taskId"=result."taskId" AND call_item."stepId"=result."stepId"
            AND call_item."content"->>'toolCallId'=result."content"->>'toolCallId'
          JOIN "agent_steps" step ON step."id"=result."stepId" AND step."sessionId"=result."sessionId"
            AND step."turnId"=result."turnId" AND step."taskId"=result."taskId"
          JOIN "sub_agent_tasks" task ON task."id"=result."taskId" AND task."sessionId"=result."sessionId"
            AND task."turnId"=result."turnId" AND step."attempt"=task."attemptCount"
          WHERE result."sessionId"=$1 AND result."turnId"=$2 AND result."taskId"=$3 AND result."type"='tool_result'
            AND result."status"='completed' AND result."content"->>'errorCode' IS NULL
            AND call_item."type"='tool_call' AND call_item."status"='completed' AND call_item."content"->>'toolName'='jobs.search'
            AND call_item."content"->>'status'='completed'
            AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE
              WHEN jsonb_typeof(result."content"->'output'->'jobs')='array' THEN result."content"->'output'->'jobs'
              ELSE '[]'::jsonb END) AS job WHERE job->>'id'=$4)`, [targetSession, started.turnId, taskId, jobId])
        expect(toolEvidence.rows[0]?.count).toBe(1)
        const resolved = await reconcileDurableWaits(pool!, { ownerId: `history-wait-${randomUUID()}` })
        expect(resolved.woken).toBeGreaterThan(0)
        const resumed = await pool!.query<{ status: string; matchedTaskIds: unknown; turnStatus: string; leaseOwnerId: string | null }>(
          `SELECT wait."status",wait."matchedTaskIds",turn."status" AS "turnStatus",turn."leaseOwnerId"
           FROM "agent_wait_conditions" wait JOIN "agent_turns" turn
             ON turn."id"=wait."turnId" AND turn."sessionId"=wait."sessionId" AND turn."userId"=wait."userId"
           WHERE wait."id"=$1 AND wait."userId"=$2 AND wait."sessionId"=$3 AND wait."turnId"=$4 AND wait."parentTaskId"=$5`,
        [waiting.waitId, userId, targetSession, started.turnId, rootTaskId])
        expect(resumed.rows).toEqual([{ status: "ready", matchedTaskIds: [taskId], turnStatus: "queued", leaseOwnerId: null }])
        release()
        const terminal = await run()
        expect(terminal.status).toBe("completed")
        const consumed = await pool!.query(`SELECT "id" FROM "agent_wait_conditions" WHERE "id"=$1 AND "userId"=$2
          AND "sessionId"=$3 AND "turnId"=$4 AND "parentTaskId"=$5 AND "status"='ready' AND "consumedAt" IS NOT NULL`,
        [waiting.waitId, userId, targetSession, started.turnId, rootTaskId])
        expect(consumed.rowCount).toBe(1)
        const persisted = await pool!.query(`SELECT event."id" FROM "agent_turns" turn JOIN "sub_agent_tasks" root
          ON root."id"=turn."rootTaskId" AND root."sessionId"=turn."sessionId" AND root."turnId"=turn."id" AND root."status"='completed'
          JOIN "agent_events" event ON event."sessionId"=turn."sessionId" AND event."turnId"=turn."id"
            AND event."taskId"=root."id" AND event."type"='turn.completed'
          WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND turn."rootTaskId"=$4 AND turn."status"='completed'`,
        [started.turnId, targetSession, userId, rootTaskId])
        expect(persisted.rows).toHaveLength(1)
        return { sessionId: targetSession, turnId: started.turnId, rootTaskId }
      } finally {
        release()
        await runtime.close()
      }
    }
    const historical = await runHistorical(historicalSession)
    const currentPrior = await runHistorical(currentSession)
    let current: Awaited<ReturnType<typeof startCertifiedHistoryCurrentTurn>> | undefined
    try {
      current = await startCertifiedHistoryCurrentTurn({ pool: pool!, prisma, userId, sessionId: currentSession, goal })
      const certificate = await certifyHistoryFixture(userId, [historicalSession, currentSession])
      await assertCertifiedHistoryBusyRecovery({ userId, sessionId: currentSession, turnId: current.lease.turnId,
        rootTaskId: current.rootTaskId, stepId: current.stepId, lease: current.lease },
      historical, currentPrior, certificate.sourceGeneration)
    } finally {
      await current?.close()
    }
  }, 90_000)
})
