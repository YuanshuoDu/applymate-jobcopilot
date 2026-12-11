import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Pool as PgPool, type PoolClient } from "pg"
import { createPgDirectRootTaskHistoryStore } from "./root-task-history-direct-store.js"
import { acquireRootTaskHistoryChronologyLock, appendRootTaskHistoryChronologyWitness } from "./root-task-history-chronology-witness.js"
import { updateRootObjectiveHistoryProjection } from "./objective-history-projection.js"
import { projectRootTaskHistoryExplainPlan } from "./root-task-history-cross-session-window.fixture.js"
import { parseTaskGraphSnapshot, TASK_GRAPH_SNAPSHOT_VERSION, taskGraphItemId } from "../subagents/task-graph-snapshot.js"
import type { TurnLease } from "../turns/lease.js"

const DATABASE_NAME = "applymate_agent_brain_ci"
const MATCHING_CANDIDATES = 80
const CANDIDATE_PAGE_SIZE = 64
const GRAPH_LOAD_LIMIT = 8
type FixtureCandidate = Readonly<{
  turnId: string; rootTaskId: string; childTaskId: string; sessionId: string; userId: string
  goal: string; source: string; terminalAt: Date; ordinal?: number
}>
type ObservedCrossQuery = Readonly<{
  sql: string; values: readonly unknown[]; rowCount: number; rawPageCount: number | null; ordinals: readonly number[]
}>

function disposableUrl(): string | null {
  const required = process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true", value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (process.env.CI !== "true" && !required) return null
  if (!value || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true") {
    if (required) throw new Error("Cross-session history needs the disposable PostgreSQL CI service")
    return null
  }
  const url = new URL(value)
  if (url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== "5432"
    || url.username !== "postgres" || url.password !== "postgres" || url.pathname !== `/${DATABASE_NAME}` || url.search || url.hash) {
    throw new Error("Cross-session history requires the dedicated disposable PostgreSQL URL")
  }
  return value
}

const databaseUrl = disposableUrl(), describePg = databaseUrl ? describe : describe.skip, suffix = randomUUID()
const userId = `xwindow-user-${suffix}`, foreignUserId = `xwindow-foreign-user-${suffix}`
const currentSessionId = `xwindow-current-session-${suffix}`, historySessionId = `xwindow-history-session-${suffix}`
const foreignSessionId = `xwindow-foreign-session-${suffix}`
const currentTurnId = `xwindow-current-turn-${suffix}`, currentRootTaskId = `xwindow-current-root-${suffix}`
const currentStepId = `xwindow-current-step-${suffix}`, leaseOwner = `xwindow-worker-${suffix}`
const objective = "Cross-session Objective history witness"
const criteria = ["Use only verified prior history"]
const matchingTurnIds = Array.from({ length: MATCHING_CANDIDATES }, (_, index) =>
  `xwindow-match-${suffix}-${String(index).padStart(3, "0")}`)
const matchingOrdinals = new Map(matchingTurnIds.map((id, ordinal) => [id, ordinal] as const))
const terminalTimes = new Map<string, number>()
const eventSequences = new Map<string, number>()
const fixtureSessionIds = [currentSessionId, historySessionId, foreignSessionId]
let pool: PgPool | undefined
let lease: TurnLease
let observedCrossQuery: ObservedCrossQuery | undefined
let observedCrossQueryCount = 0

function objectiveInput(goal: string): string {
  return JSON.stringify({ goal, successCriteria: criteria })
}

async function insertUser(client: PgPool, id: string): Promise<void> {
  await client.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`,
    [id, `${id}@example.invalid`])
}

async function insertSession(client: PgPool, id: string, owner: string): Promise<void> {
  await client.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "eventSequence", "updatedAt")
    VALUES ($1, $2, $3, 'running', 'test', 0, CURRENT_TIMESTAMP)`, [id, owner, objective])
  eventSequences.set(id, 0)
}

async function insertEventOutbox(client: PoolClient, event: Readonly<{
  id: string; sessionId: string; turnId: string; taskId: string; sequence: number; type: string
  correlationId: string; idempotencyKey: string; payload: unknown
}>): Promise<void> {
  const payload = { eventId: event.id, sessionId: event.sessionId, turnId: event.turnId, taskId: event.taskId,
    itemId: null, sequence: String(event.sequence), type: event.type, actor: "orchestrator",
    correlationId: event.correlationId, causationId: null, idempotencyKey: event.idempotencyKey, payload: event.payload }
  await client.query(`INSERT INTO "agent_outbox" ("id", "topic", "aggregateId", "idempotencyKey", "payload")
    VALUES ($1, 'agent.events', $2, $3, $4::jsonb)`,
  [`agent-outbox-${event.id}`, event.sessionId, `agent-event:${event.id}`, JSON.stringify(payload)])
}

async function insertEvent(client: PoolClient, event: Readonly<{
  id: string; sessionId: string; turnId: string; taskId: string; sequence: number; type: string
  correlationId: string; idempotencyKey: string; payload: unknown; createdAt: Date
}>): Promise<void> {
  await client.query(`INSERT INTO "agent_events" ("id", "sessionId", "turnId", "itemId", "taskId", "sequence", "type", "actor",
    "correlationId", "causationId", "idempotencyKey", "payload", "createdAt")
    VALUES ($1, $2, $3, NULL, $4, $5, $6, 'orchestrator', $7, NULL, $8, $9::jsonb, $10)`,
  [event.id, event.sessionId, event.turnId, event.taskId, event.sequence, event.type, event.correlationId,
    event.idempotencyKey, JSON.stringify(event.payload), event.createdAt])
  await insertEventOutbox(client, event)
}

async function insertCurrentTurn(): Promise<void> {
  const client = await pool!.connect(), expires = new Date(Date.now() + 5 * 60_000)
  try {
    await client.query("BEGIN")
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", userId])
    await client.query(`INSERT INTO "agent_turns" ("id", "sessionId", "userId", "status", "source", "input", "modelProfileSnapshot",
      "toolPolicySnapshot", "budgetSnapshot", "rootTaskId", "executionMode", "leaseOwnerId", "leaseExpiresAt", "leaseStartedAt", "leaseVersion", "updatedAt")
      VALUES ($1, $2, $3, 'in_progress', 'user', $4::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, $5, 'canonical_task_graph', $6, $7, CURRENT_TIMESTAMP, 1, CURRENT_TIMESTAMP)`,
    [currentTurnId, currentSessionId, userId, objectiveInput(objective), currentRootTaskId, leaseOwner, expires])
    await client.query(`INSERT INTO "sub_agent_tasks" ("id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth", "role", "taskType", "status", "goal",
      "constraints", "successCriteria", "allowedActions", "context", "expectedOutputSchema", "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot",
      "attemptCount", "maxAttempts", "leaseOwner", "leaseExpiresAt", "completedAt", "updatedAt")
      VALUES ($1, $2, $3, $1, NULL, '/current', 0, 'orchestrator', 'root', 'running', $4, '[]'::jsonb, $5::jsonb,
        '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, 3, $6, $7, NULL, CURRENT_TIMESTAMP)`,
    [currentRootTaskId, currentSessionId, currentTurnId, objective, JSON.stringify(criteria), leaseOwner, expires])
    await client.query(`INSERT INTO "agent_steps" ("id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "status", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot")
      VALUES ($1, $2, $3, $4, 1, 1, 'streaming', 0, '[]'::jsonb, '{}'::jsonb)`,
    [currentStepId, currentSessionId, currentTurnId, currentRootTaskId])
    await client.query("COMMIT")
    lease = { turnId: currentTurnId, sessionId: currentSessionId, userId, ownerId: leaseOwner, leaseVersion: 1,
      leaseStartedAt: new Date(), leaseExpiresAt: expires }
  } catch {
    await client.query("ROLLBACK").catch(() => undefined)
    throw new Error("cross_session_history_current_fixture_failed")
  } finally { client.release() }
}

async function insertCandidate(candidate: FixtureCandidate): Promise<void> {
  const client = await pool!.connect()
  try {
    await client.query("BEGIN")
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", candidate.userId])
    const lock = await acquireRootTaskHistoryChronologyLock(client, candidate.userId)
    const input = objectiveInput(candidate.goal)
    await client.query(`INSERT INTO "agent_turns" ("id", "sessionId", "userId", "status", "source", "input", "modelProfileSnapshot",
      "toolPolicySnapshot", "budgetSnapshot", "rootTaskId", "executionMode", "leaseOwnerId", "leaseExpiresAt", "leaseStartedAt", "leaseVersion", "updatedAt")
      VALUES ($1, $2, $3, 'failed', $4, $5::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, $6, 'canonical_task_graph', NULL, NULL, NULL, 1, CURRENT_TIMESTAMP)`,
    [candidate.turnId, candidate.sessionId, candidate.userId, candidate.source, input, candidate.rootTaskId])
    await client.query(`INSERT INTO "sub_agent_tasks" ("id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth", "role", "taskType", "status", "goal",
      "constraints", "successCriteria", "allowedActions", "context", "expectedOutputSchema", "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot", "attemptCount", "maxAttempts", "completedAt", "updatedAt")
      VALUES ($1, $2, $3, $1, NULL, '/source', 0, 'orchestrator', 'root', 'failed', $4, '[]'::jsonb, $5::jsonb,
        '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
    [candidate.rootTaskId, candidate.sessionId, candidate.turnId, candidate.goal, JSON.stringify(criteria)])
    const snapshot = parseTaskGraphSnapshot({ schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [{
      key: "discovery", templateId: "scout", goal: "Find prior evidence", successCriteria: ["Complete discovery"],
      dependsOn: [], depth: 1, taskId: candidate.childTaskId,
    }] })
    await client.query(`INSERT INTO "sub_agent_tasks" ("id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth", "role", "taskType", "status", "goal",
      "constraints", "successCriteria", "allowedActions", "context", "expectedOutputSchema", "result", "failureReason", "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot",
      "attemptCount", "maxAttempts", "completedAt", "updatedAt")
      VALUES ($1, $2, $3, $4, $4, '/source/discovery', 1, 'scout', 'scout', 'failed', 'Find prior evidence', '[]'::jsonb,
        '["Complete discovery"]'::jsonb, '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, NULL, 'task_failed', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
    [candidate.childTaskId, candidate.sessionId, candidate.turnId, candidate.rootTaskId])
    await client.query(`INSERT INTO "agent_items" ("id", "sessionId", "turnId", "taskId", "type", "status", "revision", "content", "completedAt", "updatedAt")
      VALUES ($1, $2, $3, $4, 'task_graph', 'completed', 1, $5::jsonb, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
    [taskGraphItemId(candidate.rootTaskId), candidate.sessionId, candidate.turnId, candidate.rootTaskId, JSON.stringify(snapshot)])

    const previousSequence = eventSequences.get(candidate.sessionId) ?? 0
    const startSequence = previousSequence + 1, terminalSequence = previousSequence + 2
    const startEventId = `xwindow-start-${candidate.turnId}`
    const terminalEventId = `xwindow-terminal-${candidate.turnId}`
    const startAt = new Date(candidate.terminalAt.getTime() - 1_000)
    await insertEvent(client, { id: startEventId, sessionId: candidate.sessionId, turnId: candidate.turnId,
      taskId: candidate.rootTaskId, sequence: startSequence, type: "turn.started", correlationId: candidate.turnId,
      idempotencyKey: `turn:${candidate.turnId}:event:turn-started`,
      payload: { goal: candidate.goal, taskId: candidate.rootTaskId, rootTaskId: candidate.rootTaskId }, createdAt: startAt })
    const terminalPayload = { turnId: candidate.turnId, taskId: candidate.rootTaskId, errorCode: "task_failed", finalItemId: null }
    await insertEvent(client, { id: terminalEventId, sessionId: candidate.sessionId, turnId: candidate.turnId,
      taskId: candidate.rootTaskId, sequence: terminalSequence, type: "turn.failed", correlationId: candidate.turnId,
      idempotencyKey: `turn:${candidate.turnId}:event:turn-failed:task_failed`, payload: terminalPayload, createdAt: candidate.terminalAt })
    await client.query(`UPDATE "agent_sessions" SET "eventSequence" = $2 WHERE "id" = $1 AND "userId" = $3`,
      [candidate.sessionId, terminalSequence, candidate.userId])
    await appendRootTaskHistoryChronologyWitness(client, { userId: candidate.userId, sessionId: candidate.sessionId,
      turnId: candidate.turnId, rootTaskId: candidate.rootTaskId, boundary: "turn_start", boundaryEventId: startEventId }, lock)
    await appendRootTaskHistoryChronologyWitness(client, { userId: candidate.userId, sessionId: candidate.sessionId,
      turnId: candidate.turnId, rootTaskId: candidate.rootTaskId, boundary: "root_terminal", boundaryEventId: terminalEventId }, lock)
    const identity = { userId: candidate.userId, sessionId: candidate.sessionId, turnId: candidate.turnId, rootTaskId: candidate.rootTaskId }
    if (!await updateRootObjectiveHistoryProjection(client, identity)
      || !await updateRootObjectiveHistoryProjection(client, identity, { terminalEventId })) {
      throw new Error("cross_session_history_projection_failed")
    }
    await client.query("COMMIT")
    eventSequences.set(candidate.sessionId, terminalSequence + 2)
    if (candidate.ordinal !== undefined) terminalTimes.set(candidate.turnId, candidate.terminalAt.getTime())
  } catch {
    await client.query("ROLLBACK").catch(() => undefined)
    throw new Error("cross_session_history_candidate_fixture_failed")
  } finally { client.release() }
}

async function insertCurrentStartBoundary(): Promise<void> {
  const client = await pool!.connect()
  try {
    await client.query("BEGIN")
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", userId])
    const lock = await acquireRootTaskHistoryChronologyLock(client, userId)
    const sequence = (eventSequences.get(currentSessionId) ?? 0) + 1
    const eventId = `xwindow-current-start-${suffix}`
    await insertEvent(client, { id: eventId, sessionId: currentSessionId, turnId: currentTurnId, taskId: currentRootTaskId,
      sequence, type: "turn.started", correlationId: currentTurnId,
      idempotencyKey: `turn:${currentTurnId}:event:turn-started`,
      payload: { goal: objective, taskId: currentRootTaskId, rootTaskId: currentRootTaskId }, createdAt: new Date("2026-01-01T00:00:00.000Z") })
    await client.query(`UPDATE "agent_sessions" SET "eventSequence" = $2 WHERE "id" = $1 AND "userId" = $3`,
      [currentSessionId, sequence, userId])
    await appendRootTaskHistoryChronologyWitness(client, { userId, sessionId: currentSessionId, turnId: currentTurnId,
      rootTaskId: currentRootTaskId, boundary: "turn_start", boundaryEventId: eventId }, lock)
    await client.query("COMMIT")
    eventSequences.set(currentSessionId, sequence + 1)
  } catch {
    await client.query("ROLLBACK").catch(() => undefined)
    throw new Error("cross_session_history_start_fixture_failed")
  } finally { client.release() }
}

function captureCrossSessionQuery(delegate: PgPool): Pick<PgPool, "connect"> {
  return {
    connect: async () => {
      const client = await delegate.connect(), originalQuery = client.query.bind(client)
      const query = async (sql: string, values?: readonly unknown[]) => {
        const result = await originalQuery(sql, values ? [...values] : undefined)
        if (sql.includes("WITH eligible_candidates AS (") && sql.includes('event."sessionId" <> $1')) {
          observedCrossQueryCount += 1
          const ordinals = result.rows.filter(row => row.isPageWatermark === false).map(row =>
            matchingOrdinals.get(String(row.turnId)) ?? -1)
          const rawCount = result.rows[0]?.pageRawRowCount
          const rawPageCount = typeof rawCount === "number" ? rawCount : null
          observedCrossQuery = { sql, values: [...(values ?? [])], rowCount: result.rows.length, rawPageCount, ordinals }
        }
        return result
      }
      return new Proxy(client, { get(target, property) {
        if (property === "query") return query
        const value = Reflect.get(target, property, target)
        return typeof value === "function" ? value.bind(target) : value
      } })
    },
  }
}

async function explainCapturedQuery(query: ObservedCrossQuery): Promise<unknown> {
  const client = await pool!.connect()
  try {
    await client.query("BEGIN READ ONLY")
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", userId])
    const result = await client.query<{ "QUERY PLAN": unknown }>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query.sql}`, [...query.values])
    const plan = result.rows[0]?.["QUERY PLAN"]
    await client.query("ROLLBACK")
    return plan
  } catch {
    await client.query("ROLLBACK").catch(() => undefined)
    throw new Error("cross_session_history_explain_failed")
  } finally { client.release() }
}

async function cleanupFixture(): Promise<void> {
  if (!pool) return
  const users = [userId, foreignUserId]
  try {
    await pool.query(`DELETE FROM "agent_outbox" WHERE "aggregateId" = ANY($1::text[])`, [fixtureSessionIds])
    await pool.query(`DELETE FROM "agent_events" WHERE "sessionId" = ANY($1::text[])`, [fixtureSessionIds])
    await pool.query(`DELETE FROM "agent_items" WHERE "sessionId" = ANY($1::text[])`, [fixtureSessionIds])
    await pool.query(`DELETE FROM "agent_steps" WHERE "sessionId" = ANY($1::text[])`, [fixtureSessionIds])
    await pool.query(`DELETE FROM "sub_agent_tasks" WHERE "sessionId" = ANY($1::text[])`, [fixtureSessionIds])
    await pool.query(`DELETE FROM "agent_turns" WHERE "sessionId" = ANY($1::text[])`, [fixtureSessionIds])
    await pool.query(`DELETE FROM "agent_sessions" WHERE "id" = ANY($1::text[])`, [fixtureSessionIds])
    await pool.query(`DELETE FROM "User" WHERE "id" = ANY($1::text[])`, [users])
  } catch { throw new Error("cross_session_history_fixture_cleanup_failed") }
}

describePg("cross-session Root history source-window PostgreSQL witness", () => {
  beforeAll(async () => {
    pool = new PgPool({ connectionString: databaseUrl!, max: 3 })
    try {
      await insertUser(pool, userId)
      await insertUser(pool, foreignUserId)
      await insertSession(pool, currentSessionId, userId)
      await insertSession(pool, historySessionId, userId)
      await insertSession(pool, foreignSessionId, foreignUserId)
      await insertCurrentTurn()

      for (let ordinal = 0; ordinal < MATCHING_CANDIDATES; ordinal += 1) {
        const turnId = matchingTurnIds[ordinal]!
        await insertCandidate({ turnId, rootTaskId: `xwindow-root-${suffix}-${ordinal}`,
          childTaskId: `xwindow-child-${suffix}-${ordinal}`, sessionId: historySessionId, userId,
          goal: objective, source: "user", ordinal,
          terminalAt: new Date(Date.UTC(2026, 0, 1, 0, 0, MATCHING_CANDIDATES - ordinal)) })
      }
      await insertCandidate({ turnId: `xwindow-wrong-objective-${suffix}`, rootTaskId: `xwindow-wrong-objective-root-${suffix}`,
        childTaskId: `xwindow-wrong-objective-child-${suffix}`, sessionId: historySessionId, userId,
        goal: "A different Objective", source: "user", terminalAt: new Date("2026-02-01T00:00:00.000Z") })
      await insertCandidate({ turnId: `xwindow-wrong-origin-${suffix}`, rootTaskId: `xwindow-wrong-origin-root-${suffix}`,
        childTaskId: `xwindow-wrong-origin-child-${suffix}`, sessionId: historySessionId, userId,
        goal: objective, source: "automation", terminalAt: new Date("2026-02-02T00:00:00.000Z") })
      await insertCandidate({ turnId: `xwindow-foreign-${suffix}`, rootTaskId: `xwindow-foreign-root-${suffix}`,
        childTaskId: `xwindow-foreign-child-${suffix}`, sessionId: foreignSessionId, userId: foreignUserId,
        goal: objective, source: "user", terminalAt: new Date("2026-02-03T00:00:00.000Z") })
      await insertCurrentStartBoundary()
      await insertCandidate({ turnId: `xwindow-current-session-${suffix}`, rootTaskId: `xwindow-current-session-root-${suffix}`,
        childTaskId: `xwindow-current-session-child-${suffix}`, sessionId: currentSessionId, userId,
        goal: objective, source: "user", terminalAt: new Date("2026-02-04T00:00:00.000Z") })
    } catch {
      await cleanupFixture().catch(() => undefined)
      throw new Error("cross_session_history_fixture_setup_failed")
    }
  }, 90_000)

  afterAll(async () => {
    if (pool) {
      await cleanupFixture().catch(() => undefined)
      await pool.end()
      pool = undefined
    }
  }, 30_000)

  it("orders trusted chronology before the 64-row page and records pre-LIMIT PostgreSQL work", async () => {
    const input = { lease, rootTaskId: currentRootTaskId, rootAttemptCount: 1, stepId: currentStepId, now: new Date(),
      crossSessionRootTaskHistoryEnabled: true }
    let history: Awaited<ReturnType<ReturnType<typeof createPgDirectRootTaskHistoryStore>["load"]>>
    try { history = await createPgDirectRootTaskHistoryStore(captureCrossSessionQuery(pool!)).load(input) }
    catch { throw new Error("cross_session_history_store_read_failed") }

    expect(observedCrossQueryCount).toBe(1)
    expect(observedCrossQuery?.rowCount).toBe(CANDIDATE_PAGE_SIZE)
    expect(observedCrossQuery?.rawPageCount).toBe(CANDIDATE_PAGE_SIZE)
    const expectedPageOrdinals = Array.from({ length: CANDIDATE_PAGE_SIZE }, (_, index) => MATCHING_CANDIDATES - index - 1)
    expect(observedCrossQuery?.ordinals.length === expectedPageOrdinals.length
      && observedCrossQuery.ordinals.every((ordinal, index) => ordinal === expectedPageOrdinals[index])).toBe(true)

    const expectedGraphOrdinals = Array.from({ length: GRAPH_LOAD_LIMIT }, (_, index) => MATCHING_CANDIDATES - index - 1)
    const graphOrdinals = history.map(row => matchingOrdinals.get(row.sourceTurnId) ?? -1)
    expect(history.length).toBe(GRAPH_LOAD_LIMIT)
    expect(graphOrdinals.length === expectedGraphOrdinals.length
      && graphOrdinals.every((ordinal, index) => ordinal === expectedGraphOrdinals[index])).toBe(true)
    expect(history.every(row => row.sourceSessionDiffers === true && typeof row.terminalXid8 === "string")).toBe(true)
    const xidValues = history.map(row => typeof row.terminalXid8 === "string" ? BigInt(row.terminalXid8) : 0n)
    expect(xidValues.every((xid, index) => index === 0 || xidValues[index - 1]! > xid)).toBe(true)
    const selectedTimes = history.map(row => terminalTimes.get(row.sourceTurnId) ?? -1)
    expect(selectedTimes.length === GRAPH_LOAD_LIMIT && selectedTimes.every((time, index) => index === 0 || selectedTimes[index - 1]! < time)).toBe(true)

    if (!observedCrossQuery) throw new Error("cross_session_history_query_capture_missing")
    const planValue = await explainCapturedQuery(observedCrossQuery)
    const projection = projectRootTaskHistoryExplainPlan(planValue)
    if (!projection) throw new Error("cross_session_history_plan_projection_missing")
    expect(projection.limitRows).toBe(CANDIDATE_PAGE_SIZE)
    expect(projection.preLimitMaxActualRows >= MATCHING_CANDIDATES).toBe(true)
    expect(projection.nodes.some(node => node.beforeLimit && node.nodeType === "WindowAgg"
      && node.actualRows !== null && node.actualRows >= MATCHING_CANDIDATES)).toBe(true)
  }, 90_000)
})
