import { createHash } from "node:crypto"
import type pg from "pg"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { projectObjectivePlanningPersonaSnapshot } from "@jobcopilot/shared"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import type { TurnLease } from "../turns/lease.js"
import { OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT, OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT, loadOrCreateObjectivePlanningPersonaSnapshot,
  readObjectivePlanningPersonaSnapshotForCompaction } from "./objective-planning-persona-memory-pg.js"
import { objectivePlanningPersonaContextBlocks, projectObjectivePlanningPersonaFacts, type ObjectivePlanningPersonaFactRow } from "./objective-planning-persona-memory.js"
import { estimateObjectivePlanningPersonaContextTokens } from "./objective-planning-persona-memory.js"
import { rootBudgetWaitCandidateStepId } from "../subagents/root-budget-wait-protocol.js"
import { rootBudgetWaitContextInputFromOutcome } from "../subagents/root-budget-wait-model-request.js"

const lease: TurnLease = { userId: "user-a", sessionId: "session-a", turnId: "turn-a", ownerId: "worker-a", leaseVersion: 2,
  leaseStartedAt: new Date("2026-10-24T12:00:00.000Z"), leaseExpiresAt: new Date("2026-10-24T12:05:00.000Z") }
const input = { scope: { userId: lease.userId }, lease, rootTaskId: "root-a", rootAttemptCount: 1, stepId: "step-a" }
const fact: ObjectivePlanningPersonaFactRow = { id: "fact-secret-id", key: "preferred_location", category: "preferences", value: "Dublin",
  normalizedValue: "dublin", source: "manual", evidence: { label: "Preferred location" }, updatedAt: new Date("2026-10-24T12:00:00.000Z") }
const originV2WriteFlag = "ENABLE_OBJECTIVE_PLANNING_PERSONA_ORIGIN_V2"

beforeEach(() => vi.stubEnv(originV2WriteFlag, undefined))
afterEach(() => vi.unstubAllEnvs())

function fakePool(options: { failEventInsert?: boolean; failOutboxInsert?: boolean; emptyFacts?: boolean; facts?: readonly ObjectivePlanningPersonaFactRow[];
  retainedOverflow?: Record<string, unknown>; retainedSnapshot?: EventFixture; retainedSnapshotOutbox?: Record<string, unknown>;
  missingStreamingStep?: boolean; rootWakeRow?: Record<string, unknown> } = {}) {
  const statements: string[] = []
  const eventKeys: unknown[] = []
  const client = {
    query: vi.fn(async (sql: string, values: unknown[] = []) => {
      statements.push(sql)
      if (sql.includes('FROM "agent_events"')) {
        eventKeys.push(values[0])
        if (options.retainedOverflow && String(values[0]).startsWith(`objective-planning-persona-overflow:${lease.sessionId}:${lease.turnId}:`)) {
          return { rows: [options.retainedOverflow], rowCount: 1 }
        }
        if (options.retainedSnapshot && values[0] === snapshotKey) return { rows: [options.retainedSnapshot], rowCount: 1 }
        return { rows: [], rowCount: 0 }
      }
      if (sql.includes('FROM "agent_sessions"')) return { rows: [{ id: lease.sessionId }], rowCount: 1 }
      if (sql.includes('FROM "agent_turns"')) return { rows: [{ id: lease.turnId }], rowCount: 1 }
      if (sql.includes('FROM "sub_agent_tasks"')) return { rows: [{ id: "root-a" }], rowCount: 1 }
      if (sql.includes('FROM "agent_root_budget_waits" AS wait')) return { rows: options.rootWakeRow ? [options.rootWakeRow] : [], rowCount: options.rootWakeRow ? 1 : 0 }
      if (sql.includes('FROM "agent_steps"')) return { rows: options.missingStreamingStep ? [] : [{ id: "step-a" }], rowCount: options.missingStreamingStep ? 0 : 1 }
      if (sql.includes('FROM "persona_facts"')) return options.emptyFacts ? { rows: [], rowCount: 0 }
        : { rows: options.facts ? [...options.facts] : [fact], rowCount: options.facts?.length ?? 1 }
      if (sql.includes('FROM "agent_outbox"')) return options.retainedSnapshotOutbox
        && values[0] === options.retainedSnapshotOutbox.idempotencyKey ? { rows: [options.retainedSnapshotOutbox], rowCount: 1 }
        : { rows: [], rowCount: 0 }
      if (sql.includes('UPDATE "agent_sessions"')) return { rows: [{ eventSequence: "1" }], rowCount: 1 }
      if (sql.includes('INSERT INTO "agent_events"') && options.failEventInsert) throw new Error("private database failure")
      if (sql.includes('INSERT INTO "agent_outbox"') && options.failOutboxInsert) throw new Error("private outbox failure")
      if (sql.includes('INSERT INTO "agent_events"') || sql.includes('INSERT INTO "agent_outbox"')) return { rows: [], rowCount: 1 }
      return { rows: [], rowCount: 1 }
    }),
    release: vi.fn(),
  }
  const pool = { connect: vi.fn(async () => client) } as unknown as Pick<pg.Pool, "connect">
  return { pool, client, statements, eventKeys }
}

type EventFixture = Record<string, unknown> & {
  id: string; sessionId: string; turnId: string; taskId: string; sequence: string; type: string; payload: unknown; idempotencyKey: string
}
const snapshotKey = `objective-planning-persona-snapshot:${lease.sessionId}:v1`
const overflowKey = `objective-planning-persona-overflow:${lease.sessionId}:${lease.turnId}:v1`
const readInput = { scope: { userId: lease.userId }, lease, rootTaskId: "root-a", rootAttemptCount: 1 }

function eventFixture(type: string, key: string, payload: unknown, overrides: Partial<EventFixture> = {}): EventFixture {
  const id = `agent-objective-planning-persona-${createHash("sha256").update(key).digest("hex")}`
  return { id, sessionId: lease.sessionId, turnId: lease.turnId, taskId: "root-a", sequence: "8", type,
    actor: "orchestrator", itemId: null, correlationId: "root-a", causationId: null, idempotencyKey: key, payload, ...overrides }
}

function outboxFixture(event: EventFixture): Record<string, unknown> {
  return { id: `agent-outbox-${event.id}`, topic: "agent.events", aggregateId: event.sessionId,
    idempotencyKey: `agent-event:${event.id}`, payload: { eventId: event.id, sessionId: event.sessionId,
      turnId: event.turnId, taskId: event.taskId, itemId: null, sequence: event.sequence, type: event.type,
      actor: "orchestrator", correlationId: event.taskId, causationId: null, idempotencyKey: event.idempotencyKey,
      payload: event.payload } }
}

function fakeReadPool(options: {
  readonly events?: Readonly<Record<string, EventFixture>>
  readonly outboxes?: Readonly<Record<string, Record<string, unknown>>>
  readonly missingSession?: boolean
  readonly missingTurn?: boolean
  readonly missingRoot?: boolean
  readonly missingRetainedTurn?: boolean
  readonly missingRetainedTask?: boolean
  readonly mismatchedRetainedRoot?: boolean
  readonly emptyFacts?: boolean
} = {}) {
  const queries: Array<{ sql: string; values: unknown[] }> = []
  const client = {
    query: vi.fn(async (sql: string, values: unknown[] = []) => {
      queries.push({ sql, values })
      if (sql.includes('FROM "agent_sessions"')) return { rows: options.missingSession ? [] : [{ id: lease.sessionId }], rowCount: options.missingSession ? 0 : 1 }
      if (sql.includes('FROM "agent_turns"')) {
        const currentOwner = sql.includes('"rootTaskId"=$4') && sql.includes("FOR UPDATE")
        const missing = currentOwner ? options.missingTurn : options.missingRetainedTurn
          || options.mismatchedRetainedRoot && sql.includes('"rootTaskId"=$4')
        return { rows: missing ? [] : [{ id: currentOwner ? lease.turnId : String(values[0]) }], rowCount: missing ? 0 : 1 }
      }
      if (sql.includes('FROM "sub_agent_tasks"')) {
        const currentOwner = sql.includes('task."status"=\'running\'')
        const missing = currentOwner ? options.missingRoot : options.missingRetainedTask
        return { rows: missing ? [] : [{ id: currentOwner ? "root-a" : String(values[0]) }], rowCount: missing ? 0 : 1 }
      }
      if (sql.includes('FROM "agent_events"')) {
        const rows = Object.values(options.events ?? {}).filter(event => event.idempotencyKey === values[0] || event.id === values[1])
        return { rows, rowCount: rows.length }
      }
      if (sql.includes('FROM "agent_outbox"')) {
        const row = options.outboxes?.[String(values[0])] ?? Object.values(options.outboxes ?? {}).find(candidate => candidate.id === values[1])
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
      }
      if (sql.includes('FROM "persona_facts"')) return options.emptyFacts ? { rows: [], rowCount: 0 } : { rows: [fact], rowCount: 1 }
      return { rows: [], rowCount: 1 }
    }),
    release: vi.fn(),
  }
  const pool = { connect: vi.fn(async () => client) } as unknown as Pick<pg.Pool, "connect">
  return { pool, client, queries }
}

function retainedSnapshotEvent(): EventFixture {
  const result = projectObjectivePlanningPersonaFacts([fact])
  if (result.kind !== "accepted") throw new Error("Expected the fixture fact to fit the retained snapshot")
  return eventFixture(OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT, snapshotKey, result.payload)
}

function historicalSnapshotEvent(): EventFixture {
  return { ...retainedSnapshotEvent(), turnId: "turn-history", taskId: "root-history", correlationId: "root-history" }
}

function retainedOverflowEvent(): EventFixture {
  const rows = Array.from({ length: 33 }, (_, index): ObjectivePlanningPersonaFactRow => ({ ...fact, id: `fact-${index}`,
    key: `preference-${index}`, value: `value-${index}`, normalizedValue: `value-${index}` }))
  const result = projectObjectivePlanningPersonaFacts(rows)
  if (result.kind !== "overflow") throw new Error("Expected the oversized fixture to produce an overflow receipt")
  return eventFixture(OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT, overflowKey, result.payload)
}

function noWritesOrFactReads(queries: readonly { sql: string }[]): void {
  expect(queries.some(({ sql }) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql))).toBe(false)
  expect(queries.some(({ sql }) => sql.includes('FROM "persona_facts"'))).toBe(false)
}

describe("objective-planning persona snapshot transaction boundary", () => {
  it("admits only its exact queued Root wake candidate with a matching durable Wait proof", async () => {
    const outcome = { protocol: "agent.root-budget-wait.v1", waitId: "wait-a", status: "timed_out", errorCode: null,
      deadlineAt: "2026-09-01T17:00:00.000Z", targetTaskIds: ["child-a"], matchedTaskIds: [],
      tasks: [{ taskId: "child-a", status: "running", role: "scout", subtreeComplete: false,
        pendingDescendantCount: 0, resultSummary: null, failureReason: null }] }
    const rootBudgetWait = rootBudgetWaitContextInputFromOutcome(outcome)!, candidateId = rootBudgetWaitCandidateStepId(rootBudgetWait.waitId)!
    const fake = fakePool({ missingStreamingStep: true, emptyFacts: true, rootWakeRow: { id: rootBudgetWait.waitId, userId: lease.userId,
      sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId: input.rootTaskId, stepId: "wait-step", protocolVersion: 1,
      status: "timed_out", errorCode: null, deadlineAt: new Date(outcome.deadlineAt), targetTaskIds: outcome.targetTaskIds,
      matchedTaskIds: outcome.matchedTaskIds, result: outcome, resolvedAt: new Date("2026-09-01T17:00:02.000Z"),
      suspendedAt: new Date("2026-09-01T16:59:59.000Z"), consumedAt: null, waitStepRowId: "wait-step",
      waitStepTaskId: input.rootTaskId, waitStepAttempt: 1, waitStepOrdinal: 2, waitStepStatus: "waiting_for_dependency",
      candidateId, candidateTaskId: input.rootTaskId, candidateAttempt: 1, candidateOrdinal: 4, candidateStatus: "queued" } })

    await expect(loadOrCreateObjectivePlanningPersonaSnapshot(fake.pool, { ...input, stepId: candidateId, rootBudgetWait }))
      .resolves.toMatchObject({ kind: "accepted" })
    expect(fake.statements.some(statement => statement.includes('FOR UPDATE OF wait, wait_step, candidate'))).toBe(true)
  })

  it("rejects a queued Root wake candidate without its durable Wait proof before reading Persona facts", async () => {
    const candidateId = rootBudgetWaitCandidateStepId("wait-a")!, fake = fakePool({ missingStreamingStep: true })
    await expect(loadOrCreateObjectivePlanningPersonaSnapshot(fake.pool, { ...input, stepId: candidateId }))
      .rejects.toMatchObject({ code: "lease_lost" })
    noWritesOrFactReads(fake.statements.map(sql => ({ sql })))
  })

  it("keeps the original v1 instruction snapshot payload and key by default", async () => {
    const sourceId = "123e4567-e89b-42d3-a456-426614174012"
    const instruction: ObjectivePlanningPersonaFactRow = { ...fact, id: "default-v1-instruction", key: "objective_planning_instruction:default",
      category: "planning_instruction", value: "Keep the plan concise", normalizedValue: "keep the plan concise",
      sourceRef: `objective-planning-source:agent_input:${sourceId}`, evidence: { schemaVersion: "applymate.objective-planning-instruction.v2",
        label: "Objective planning instruction", sourceKind: "agent_input", sourceId, sourceSessionId: "source-session",
        sourceTurnId: "source-turn", delivery: "steer", acceptedSequence: "19",
        requestId: "123e4567-e89b-42d3-a456-426614174013" } }
    const expected = projectObjectivePlanningPersonaFacts([instruction])
    if (expected.kind !== "accepted") throw new Error("Expected the fixture instruction to fit the v1 snapshot")
    const fake = fakePool({ facts: [instruction] })
    const result = await loadOrCreateObjectivePlanningPersonaSnapshot(fake.pool, input)
    expect(result).toEqual({ kind: "accepted", projection: expected.payload.projection })
    const eventInsert = fake.client.query.mock.calls.find(([statement]) => statement.includes('INSERT INTO "agent_events"'))
    const eventId = `agent-objective-planning-persona-${createHash("sha256").update(snapshotKey).digest("hex")}`
    expect(eventInsert?.[1]?.[0]).toBe(eventId)
    expect(eventInsert?.[1]?.[6]).toBe(snapshotKey)
    expect(JSON.parse(String(eventInsert?.[1]?.[7]))).toEqual(expected.payload)
    const outboxInsert = fake.client.query.mock.calls.find(([statement]) => statement.includes('INSERT INTO "agent_outbox"'))
    expect(outboxInsert?.[1]?.[0]).toBe(`agent-outbox-${eventId}`)
    expect(outboxInsert?.[1]?.[3]).toBe(`agent-event:${eventId}`)
  })

  it("captures only the independent purpose and atomically appends a private Session snapshot", async () => {
    const fake = fakePool()
    const result = await loadOrCreateObjectivePlanningPersonaSnapshot(fake.pool, input)
    expect(result).toMatchObject({ kind: "accepted", projection: { purpose: "objective_planning", facts: [{ factId: fact.id }] } })
    const factRead = fake.statements.find(statement => statement.includes('FROM "persona_facts"'))
    expect(factRead).toContain("\"allowedUses\" @> ARRAY['objective_planning']::text[]")
    expect(factRead).toContain('ORDER BY "key","normalized_value","id" LIMIT $2')
    expect(fake.statements.some(statement => statement === "BEGIN ISOLATION LEVEL READ COMMITTED")).toBe(true)
    expect(fake.statements.some(statement => statement.includes("applymate:persona-facts:"))).toBe(true)
    expect(fake.statements.some(statement => statement.includes('INSERT INTO "agent_events"'))).toBe(true)
    expect(fake.client.query.mock.calls.find(([statement]) => statement.includes('FROM "persona_facts"'))?.[0]).toContain('"source_ref" AS "sourceRef"')
    expect(fake.statements.some(statement => statement.includes('INSERT INTO "agent_outbox"'))).toBe(true)
    expect(fake.client.query.mock.calls.find(([statement]) => statement.includes('FROM "persona_facts"'))?.[1])
      .toEqual([lease.userId, 33])
    const eventInsert = fake.client.query.mock.calls.find(([statement]) => statement.includes('INSERT INTO "agent_events"'))
    expect(eventInsert?.[1]?.[5]).toBe(OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT)
    expect(eventInsert?.[1]?.[6]).toBe(snapshotKey)
    expect(fake.client.query.mock.calls.some(([statement]) => statement.includes("'discovery'"))).toBe(false)
    expect(fake.statements.at(-1)).toBe("COMMIT")
    expect(fake.client.release).toHaveBeenCalledOnce()
  })

  it("persists only strict instruction selectors privately and returns projection-only Worker context", async () => {
    vi.stubEnv(originV2WriteFlag, "1")
    const sourceId = "123e4567-e89b-42d3-a456-426614174002"
    const requestId = "123e4567-e89b-42d3-a456-426614174003"
    const instruction: ObjectivePlanningPersonaFactRow = { ...fact, id: "instruction-fact", key: "objective_planning_instruction:source",
      category: "planning_instruction", value: "Prefer concise plans", normalizedValue: "prefer concise plans",
      sourceRef: `objective-planning-source:agent_input:${sourceId}`, evidence: { schemaVersion: "applymate.objective-planning-instruction.v2",
        label: "Objective planning instruction", sourceKind: "agent_input", sourceId, sourceSessionId: "source-session", sourceTurnId: "source-turn",
        delivery: "steer", acceptedSequence: "19", requestId } }
    const fake = fakePool({ facts: [instruction] })
    const result = await loadOrCreateObjectivePlanningPersonaSnapshot(fake.pool, input)
    if (result.kind !== "accepted") throw new Error("Expected a captured instruction projection")
    expect(JSON.stringify(result)).not.toContain(sourceId)
    expect(JSON.stringify(objectivePlanningPersonaContextBlocks(result.projection))).not.toContain(sourceId)
    const insert = fake.client.query.mock.calls.find(([statement]) => statement.includes('INSERT INTO "agent_events"'))
    const payload = JSON.parse(String(insert?.[1]?.[7])) as Record<string, unknown>
    expect(payload.schemaVersion).toBe("applymate.objective-planning-persona-snapshot.v2")
    expect(JSON.stringify(payload.instructionOrigins)).toContain(sourceId)
    expect(JSON.stringify(payload.instructionOrigins)).not.toContain(requestId)
    expect(JSON.stringify(payload.instructionOrigins)).not.toContain("Prefer concise plans")
  })

  it("replays a retained v1 snapshot without reading or enriching live instruction facts", async () => {
    const sourceId = "123e4567-e89b-42d3-a456-426614174002"
    const legacy = projectObjectivePlanningPersonaFacts([{ ...fact, id: "legacy-instruction", key: "objective_planning_instruction:legacy",
      category: "planning_instruction", value: "Saved before source tracking", normalizedValue: "saved before source tracking",
      sourceRef: sourceId, evidence: { schemaVersion: "applymate.objective-planning-instruction.v1", label: "Objective planning instruction",
        sourceSessionId: lease.sessionId, sourceTurnId: lease.turnId, sourceInputId: sourceId,
        requestId: "123e4567-e89b-42d3-a456-426614174003" } }])
    if (legacy.kind !== "accepted") throw new Error("Expected a valid retained v1 instruction snapshot")
    const event = eventFixture(OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT, snapshotKey, legacy.payload)
    const fake = fakePool({ retainedSnapshot: event, retainedSnapshotOutbox: outboxFixture(event),
      facts: [{ ...fact, id: "legacy-instruction", category: "planning_instruction", value: "Edited after snapshot" }] })
    await expect(loadOrCreateObjectivePlanningPersonaSnapshot(fake.pool, input)).resolves.toEqual({ kind: "accepted", projection: legacy.payload.projection })
    expect(event.payload).toMatchObject({ schemaVersion: "applymate.objective-planning-persona.v1" })
    expect(JSON.stringify(legacy.payload.projection)).toContain("Saved before source tracking")
    expect(JSON.stringify(legacy.payload.projection)).not.toContain(sourceId)
    expect(fake.statements.some(statement => statement.includes('FROM "persona_facts"'))).toBe(false)
    expect(fake.statements.some(statement => statement.includes('INSERT INTO "agent_events"'))).toBe(false)
    expect(fake.statements.some(statement => statement.includes('INSERT INTO "agent_outbox"'))).toBe(false)
    expect(fake.statements.at(-1)).toBe("COMMIT")
  })

  it("replays a retained v2 origin snapshot when new origin writes are disabled", async () => {
    const sourceId = "123e4567-e89b-42d3-a456-426614174022"
    const instruction: ObjectivePlanningPersonaFactRow = { ...fact, id: "retained-v2-instruction", key: "objective_planning_instruction:retained",
      category: "planning_instruction", value: "Prefer a concise review", normalizedValue: "prefer a concise review",
      sourceRef: `objective-planning-source:agent_input:${sourceId}`, evidence: { schemaVersion: "applymate.objective-planning-instruction.v2",
        label: "Objective planning instruction", sourceKind: "agent_input", sourceId, sourceSessionId: "source-session",
        sourceTurnId: "source-turn", delivery: "steer", acceptedSequence: "23",
        requestId: "123e4567-e89b-42d3-a456-426614174023" } }
    const projected = projectObjectivePlanningPersonaSnapshot([instruction])
    if (projected.kind !== "accepted") throw new Error("Expected the fixture instruction to fit a v2 snapshot")
    expect(projected.payload.schemaVersion).toBe("applymate.objective-planning-persona-snapshot.v2")
    const event = eventFixture(OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT, snapshotKey, projected.payload)
    const fake = fakePool({ retainedSnapshot: event, retainedSnapshotOutbox: outboxFixture(event), emptyFacts: true })
    await expect(loadOrCreateObjectivePlanningPersonaSnapshot(fake.pool, input)).resolves.toEqual({
      kind: "accepted", projection: projected.payload.projection,
    })
    expect(fake.statements.some(statement => statement.includes('FROM "persona_facts"'))).toBe(false)
    expect(fake.statements.some(statement => statement.includes('INSERT INTO "agent_events"'))).toBe(false)
    expect(fake.statements.some(statement => statement.includes('INSERT INTO "agent_outbox"'))).toBe(false)
    expect(fake.statements.at(-1)).toBe("COMMIT")
  })

  it("writes a valid empty Session snapshot so later consent cannot enter the existing Session", async () => {
    const fake = fakePool({ emptyFacts: true })
    const result = await loadOrCreateObjectivePlanningPersonaSnapshot(fake.pool, input)
    expect(result).toEqual({ kind: "accepted", projection: {
      schemaVersion: "applymate.objective-planning-persona-projection.v1", purpose: "objective_planning", facts: [],
    } })
    expect(fake.statements.some(statement => statement.includes('INSERT INTO "agent_events"'))).toBe(true)
    expect(fake.statements.some(statement => statement.includes('INSERT INTO "agent_outbox"'))).toBe(true)
  })

  it("rolls back a partially-written snapshot and returns only a safe persistence error", async () => {
    const fake = fakePool({ failEventInsert: true })
    await expect(loadOrCreateObjectivePlanningPersonaSnapshot(fake.pool, input)).rejects.toMatchObject({
      code: "persistence_conflict", message: "Objective-planning memory could not be verified; start a new Turn.",
    })
    expect(fake.statements.some(statement => statement === "ROLLBACK")).toBe(true)
    expect(fake.statements.some(statement => statement === "COMMIT")).toBe(false)
    expect(fake.statements.some(statement => statement.includes('INSERT INTO "agent_outbox"'))).toBe(false)
    expect(fake.client.release).toHaveBeenCalledOnce()
  })

  it("rolls back the private event if its matching outbox insert fails", async () => {
    const fake = fakePool({ failOutboxInsert: true })
    await expect(loadOrCreateObjectivePlanningPersonaSnapshot(fake.pool, input)).rejects.toMatchObject({
      code: "persistence_conflict", message: "Objective-planning memory could not be verified; start a new Turn.",
    })
    expect(fake.statements.some(statement => statement.includes('INSERT INTO "agent_events"'))).toBe(true)
    expect(fake.statements.some(statement => statement.includes('INSERT INTO "agent_outbox"'))).toBe(true)
    expect(fake.statements.at(-1)).toBe("ROLLBACK")
    expect(fake.statements.some(statement => statement === "COMMIT")).toBe(false)
  })

  it("fails closed on a present misbound Turn overflow instead of falling through to a Session snapshot", async () => {
    const fake = fakePool({ retainedOverflow: { id: "malformed-event", sessionId: "foreign-session", turnId: lease.turnId,
      taskId: "foreign-root", sequence: "1", type: OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT, actor: "orchestrator", itemId: null,
      correlationId: "foreign-root", causationId: null, idempotencyKey: "present-but-misbound", payload: {} } })
    const error = await loadOrCreateObjectivePlanningPersonaSnapshot(fake.pool, input).then(() => null, value => value)
    expect(error).toBeInstanceOf(TurnEngineError)
    expect(error).toMatchObject({ code: "persistence_conflict", message: "Objective-planning memory could not be verified; start a new Turn." })
    expect(fake.eventKeys).toHaveLength(1)
    expect(String(fake.eventKeys[0])).toContain(`objective-planning-persona-overflow:${lease.sessionId}:${lease.turnId}:v1`)
    expect(fake.statements.some(statement => statement.includes('FROM "persona_facts"'))).toBe(false)
    expect(fake.statements.some(statement => statement === "ROLLBACK")).toBe(true)
  })
})

describe("read-only objective-planning persona snapshot for compaction", () => {
  it("estimates the verified retained projection under the advisory and current-owner locks", async () => {
    const event = retainedSnapshotEvent()
    const fake = fakeReadPool({ events: { [snapshotKey]: event }, outboxes: { [`agent-event:${event.id}`]: outboxFixture(event) } })

    const result = await readObjectivePlanningPersonaSnapshotForCompaction(fake.pool, readInput)
    const projection = projectObjectivePlanningPersonaFacts([fact])
    if (projection.kind !== "accepted") throw new Error("Expected accepted fact projection")
    expect(result).toEqual({ kind: "accepted", estimatedTokens: estimateObjectivePlanningPersonaContextTokens(projection.payload.projection) })
    const sql = fake.queries.map(query => query.sql)
    const advisoryIndex = sql.findIndex(query => query.includes("pg_advisory_xact_lock"))
    const sessionIndex = sql.findIndex(query => query.includes('FROM "agent_sessions"'))
    const turnIndex = sql.findIndex(query => query.includes('FROM "agent_turns"'))
    const rootIndex = sql.findIndex(query => query.includes('FROM "sub_agent_tasks"'))
    const eventIndex = sql.findIndex(query => query.includes('FROM "agent_events"'))
    expect(advisoryIndex).toBeGreaterThan(0)
    expect(sessionIndex).toBeGreaterThan(advisoryIndex)
    expect(turnIndex).toBeGreaterThan(sessionIndex)
    expect(rootIndex).toBeGreaterThan(turnIndex)
    expect(eventIndex).toBeGreaterThan(rootIndex)
    expect(fake.queries[advisoryIndex]?.values).toEqual([lease.userId])
    expect(fake.queries[sessionIndex]?.values).toEqual([lease.sessionId, lease.userId])
    expect(fake.queries[turnIndex]?.values).toEqual([lease.turnId, lease.sessionId, lease.userId, "root-a", lease.ownerId, lease.leaseVersion])
    expect(fake.queries[rootIndex]?.values).toEqual(["root-a", lease.sessionId, lease.turnId, lease.userId, lease.ownerId, 1])
    expect(sql.some(query => query.includes('FROM "agent_steps"'))).toBe(false)
    expect(sql.at(-1)).toBe("COMMIT")
    expect(fake.client.release).toHaveBeenCalledOnce()
    noWritesOrFactReads(fake.queries)
  })

  it("accepts a valid same-Session snapshot from an earlier Turn and Root", async () => {
    const event = historicalSnapshotEvent()
    const fake = fakeReadPool({ events: { [snapshotKey]: event }, outboxes: { [`agent-event:${event.id}`]: outboxFixture(event) } })
    const result = await readObjectivePlanningPersonaSnapshotForCompaction(fake.pool, readInput)
    const projection = projectObjectivePlanningPersonaFacts([fact])
    if (projection.kind !== "accepted") throw new Error("Expected accepted fact projection")
    expect(result).toEqual({ kind: "accepted", estimatedTokens: estimateObjectivePlanningPersonaContextTokens(projection.payload.projection) })
    const historicalTurn = fake.queries.find(query => query.sql.includes('FROM "agent_turns"') && query.values[0] === "turn-history")
    expect(historicalTurn?.sql).toContain('AND "rootTaskId"=$4')
    expect(historicalTurn?.values).toEqual(["turn-history", lease.sessionId, lease.userId, "root-history"])
    expect(fake.queries.find(query => query.sql.includes('FROM "sub_agent_tasks"') && !query.sql.includes('task."status"=\'running\''))?.values)
      .toEqual(["root-history", lease.sessionId, "turn-history", lease.userId])
    noWritesOrFactReads(fake.queries)
  })

  it("rejects a retained historical Turn when its canonical Root differs from the event Root", async () => {
    const event = historicalSnapshotEvent()
    const fake = fakeReadPool({ events: { [snapshotKey]: event }, outboxes: { [`agent-event:${event.id}`]: outboxFixture(event) },
      mismatchedRetainedRoot: true })

    await expect(readObjectivePlanningPersonaSnapshotForCompaction(fake.pool, readInput)).rejects.toMatchObject({ code: "persistence_conflict" })
    const historicalTurn = fake.queries.find(query => query.sql.includes('FROM "agent_turns"') && query.values[0] === "turn-history")
    expect(historicalTurn?.sql).toContain('AND "rootTaskId"=$4')
    expect(historicalTurn?.values).toEqual(["turn-history", lease.sessionId, lease.userId, "root-history"])
    expect(fake.queries.some(query => query.sql.includes('FROM "sub_agent_tasks"') && !query.sql.includes('task."status"=\'running\'')))
      .toBe(false)
    expect(fake.queries.at(-1)?.sql).toBe("ROLLBACK")
    noWritesOrFactReads(fake.queries)
  })

  it("rejects a deterministic retained event ID with a mismatched idempotency key", async () => {
    const event = { ...retainedSnapshotEvent(), idempotencyKey: "corrupted-idempotency-key" }
    const fake = fakeReadPool({ events: { orphanedEvent: event } })

    await expect(readObjectivePlanningPersonaSnapshotForCompaction(fake.pool, readInput)).rejects.toMatchObject({ code: "persistence_conflict" })
    const snapshotRead = fake.queries.find(query => query.sql.includes('FROM "agent_events"') && query.values[0] === snapshotKey)
    expect(snapshotRead?.sql).toContain('OR "id"=$2')
    expect(snapshotRead?.values).toEqual([snapshotKey, event.id])
    expect(fake.queries.at(-1)?.sql).toBe("ROLLBACK")
    noWritesOrFactReads(fake.queries)
  })

  it("returns absent only when both retained event keys are genuinely missing", async () => {
    const fake = fakeReadPool()
    await expect(readObjectivePlanningPersonaSnapshotForCompaction(fake.pool, readInput)).resolves.toEqual({ kind: "absent" })
    expect(fake.queries.filter(query => query.sql.includes('FROM "agent_events"'))).toHaveLength(2)
    expect(fake.queries.at(-1)?.sql).toBe("COMMIT")
    noWritesOrFactReads(fake.queries)
  })

  it.each([
    ["snapshot", retainedSnapshotEvent],
    ["overflow", retainedOverflowEvent],
  ] as const)("rejects an orphaned %s outbox instead of treating memory as absent", async (_label, makeEvent) => {
    const event = makeEvent()
    const fake = fakeReadPool({ outboxes: { [`agent-event:${event.id}`]: outboxFixture(event) } })
    await expect(readObjectivePlanningPersonaSnapshotForCompaction(fake.pool, readInput)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.queries.some(query => query.sql.includes('FROM "agent_outbox"'))).toBe(true)
    expect(fake.queries.at(-1)?.sql).toBe("ROLLBACK")
    noWritesOrFactReads(fake.queries)
  })

  it.each([
    ["snapshot", retainedSnapshotEvent],
    ["overflow", retainedOverflowEvent],
  ] as const)("rejects an orphaned deterministic %s outbox ID with a mismatched key", async (_label, makeEvent) => {
    const event = makeEvent(), orphan = { ...outboxFixture(event), idempotencyKey: "agent-event:wrong-key" }
    const fake = fakeReadPool({ outboxes: { [orphan.idempotencyKey]: orphan } })
    await expect(readObjectivePlanningPersonaSnapshotForCompaction(fake.pool, readInput)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.queries.some(query => query.sql.includes('FROM "agent_outbox"') && query.sql.includes('OR "id"=$2'))).toBe(true)
    expect(fake.queries.at(-1)?.sql).toBe("ROLLBACK")
    noWritesOrFactReads(fake.queries)
  })

  it("uses a verified overflow receipt instead of a snapshot or a fact-table fallback", async () => {
    const event = retainedOverflowEvent()
    const fake = fakeReadPool({ events: { [overflowKey]: event }, outboxes: { [`agent-event:${event.id}`]: outboxFixture(event) } })
    await expect(readObjectivePlanningPersonaSnapshotForCompaction(fake.pool, readInput)).resolves.toEqual({ kind: "overflow" })
    expect(fake.queries.filter(query => query.sql.includes('FROM "agent_events"'))).toHaveLength(1)
    expect(fake.queries.some(query => query.sql.includes('FROM "agent_outbox"'))).toBe(true)
    noWritesOrFactReads(fake.queries)
  })

  it.each([
    ["malformed payload", (event: EventFixture) => ({ ...event, payload: { status: "accepted" } }), true],
    ["foreign retained owner", (event: EventFixture) => ({ ...event, sessionId: "foreign-session" }), true],
  ])("fails closed for %s without reading PersonaFact", async (_label, mutate, includeOutbox) => {
    const event = mutate(retainedSnapshotEvent())
    const fake = fakeReadPool({ events: { [snapshotKey]: event },
      outboxes: includeOutbox ? { [`agent-event:${event.id}`]: outboxFixture(event) } : {} })
    await expect(readObjectivePlanningPersonaSnapshotForCompaction(fake.pool, readInput)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.queries.at(-1)?.sql).toBe("ROLLBACK")
    expect(fake.client.release).toHaveBeenCalledOnce()
    noWritesOrFactReads(fake.queries)
  })

  it.each([
    ["orphan historical Turn", { missingRetainedTurn: true }],
    ["orphan historical Root", { missingRetainedTask: true }],
  ] as const)("rejects an extant snapshot with an %s owner instead of treating it as absent", async (_label, missing) => {
    const event = historicalSnapshotEvent()
    const fake = fakeReadPool({ events: { [snapshotKey]: event },
      outboxes: { [`agent-event:${event.id}`]: outboxFixture(event) }, ...missing })
    await expect(readObjectivePlanningPersonaSnapshotForCompaction(fake.pool, readInput)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.queries.some(query => query.sql.includes('FROM "agent_events"'))).toBe(true)
    expect(fake.queries.at(-1)?.sql).toBe("ROLLBACK")
    noWritesOrFactReads(fake.queries)
  })

  it("rejects a mismatched private outbox receipt for an extant snapshot", async () => {
    const event = retainedSnapshotEvent()
    const mismatchedOutbox = { ...outboxFixture(event), topic: "foreign.topic" }
    const fake = fakeReadPool({ events: { [snapshotKey]: event }, outboxes: { [`agent-event:${event.id}`]: mismatchedOutbox } })
    await expect(readObjectivePlanningPersonaSnapshotForCompaction(fake.pool, readInput)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.queries.some(query => query.sql.includes('FROM "agent_outbox"'))).toBe(true)
    expect(fake.queries.at(-1)?.sql).toBe("ROLLBACK")
    noWritesOrFactReads(fake.queries)
  })

  it("rejects an extant snapshot whose private outbox receipt is missing", async () => {
    const event = retainedSnapshotEvent()
    const fake = fakeReadPool({ events: { [snapshotKey]: event } })
    await expect(readObjectivePlanningPersonaSnapshotForCompaction(fake.pool, readInput)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.queries.some(query => query.sql.includes('FROM "agent_outbox"'))).toBe(true)
    expect(fake.queries.at(-1)?.sql).toBe("ROLLBACK")
    noWritesOrFactReads(fake.queries)
  })

  it.each([
    ["Session", { missingSession: true }],
    ["Turn", { missingTurn: true }],
    ["Root", { missingRoot: true }],
  ] as const)("rejects a stale %s owner before retained-event reads", async (_label, missing) => {
    const fake = fakeReadPool(missing)
    await expect(readObjectivePlanningPersonaSnapshotForCompaction(fake.pool, readInput)).rejects.toMatchObject({ code: "lease_lost" })
    expect(fake.queries.some(query => query.sql.includes('FROM "agent_events"'))).toBe(false)
    expect(fake.queries.at(-1)?.sql).toBe("ROLLBACK")
    noWritesOrFactReads(fake.queries)
  })
})
