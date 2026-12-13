import { createHash } from "node:crypto"
import { Prisma, type PrismaClient } from "@prisma/client"
import { describe, expect, it, vi } from "vitest"
import {
  OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT, OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT, OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT,
  projectObjectivePlanningPersonaFacts,
  type ObjectivePlanningPersonaFactRow,
} from "@jobcopilot/shared"
import { readObjectivePlanningPersonaSnapshot } from "./objective-planning-persona-snapshot-read"

const input = { userId: "user-1", sessionId: "session-1" }
const taskId = "root-1", turnId = "turn-1"
type Event = {
  id: string; sessionId: string; turnId: string; taskId: string; itemId: null; sequence: bigint; type: string
  actor: string; correlationId: string; causationId: null; idempotencyKey: string; payload: unknown; createdAt: Date
}
type Outbox = { id: string; topic: string; aggregateId: string; idempotencyKey: string; payload: unknown }

function fact(id: string, key = id, value = `value-${id}`): ObjectivePlanningPersonaFactRow {
  return { id, key, category: "preference", value, normalizedValue: value.trim().toLowerCase(), source: "confirmed_persona",
    evidence: { label: `Label ${key}` }, updatedAt: new Date("2026-10-24T12:00:00.000Z") }
}
function acceptedPayload(rows: readonly ObjectivePlanningPersonaFactRow[] = [fact("fact-secret", "role", "Engineer")]) {
  const result = projectObjectivePlanningPersonaFacts(rows)
  if (result.kind !== "accepted") throw new Error("Expected accepted snapshot")
  return result.payload
}
function overflowPayload() {
  const result = projectObjectivePlanningPersonaFacts([fact("too-large", "secret-key", "x".repeat(9000))])
  if (result.kind !== "overflow") throw new Error("Expected overflow snapshot")
  return result.payload
}
function makeEvent(type: string, key: string, payload: unknown, eventTurnId = turnId, eventTaskId = taskId,
  eventSessionId = input.sessionId): Event {
  return { id: "agent-objective-planning-persona-" + createHash("sha256").update(key).digest("hex"), sessionId: eventSessionId,
    turnId: eventTurnId, taskId: eventTaskId, itemId: null, sequence: BigInt(9), type, actor: "orchestrator", correlationId: eventTaskId,
    causationId: null, idempotencyKey: key, payload, createdAt: new Date("2026-10-24T12:30:00.000Z") }
}
function makeOutbox(event: Event): Outbox {
  return { id: "agent-outbox-" + event.id, topic: "agent.events", aggregateId: event.sessionId,
    idempotencyKey: "agent-event:" + event.id, payload: { eventId: event.id, sessionId: event.sessionId,
      turnId: event.turnId, taskId: event.taskId, itemId: null, sequence: String(event.sequence), type: event.type,
      actor: event.actor, correlationId: event.correlationId, causationId: null, idempotencyKey: event.idempotencyKey, payload: event.payload } }
}
function fixture(initialEvent: Event | null = makeEvent(OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT,
  `objective-planning-persona-snapshot:${input.sessionId}:v1`, acceptedPayload()), sessionId = input.sessionId) {
  const state = { events: initialEvent ? [initialEvent] : [] as Event[], outboxes: initialEvent ? [makeOutbox(initialEvent)] : [] as Outbox[] }
  const tx = {
    agentSession: { findFirst: vi.fn(async (): Promise<{ id: string; userId: string } | null> => ({ id: sessionId, userId: input.userId })) },
    agentEvent: { findMany: vi.fn(async () => state.events) },
    agentTurn: { findMany: vi.fn(async () => state.events.map(event => ({ id: event.turnId, sessionId: event.sessionId,
      userId: input.userId, source: "user", executionMode: "canonical_task_graph", rootTaskId: event.taskId }))) },
    subAgentTask: { findMany: vi.fn(async () => state.events.map(event => ({ id: event.taskId, sessionId: event.sessionId,
      turnId: event.turnId, rootTaskId: event.taskId, parentTaskId: null, role: "orchestrator", taskType: "root" }))) },
    agentOutbox: { findMany: vi.fn(async () => state.outboxes) },
  }
  const database = { $transaction: vi.fn(async <T>(callback: (client: Prisma.TransactionClient) => Promise<T>) =>
    callback(tx as unknown as Prisma.TransactionClient)) } as unknown as Pick<PrismaClient, "$transaction">
  return { state, tx, database }
}

describe("owner-scoped objective-planning Persona snapshot reader", () => {
  it("hides foreign and missing Sessions behind not_found before reading private events", async () => {
    const f = fixture()
    f.tx.agentSession.findFirst.mockResolvedValueOnce(null)
    await expect(readObjectivePlanningPersonaSnapshot(f.database, input)).resolves.toEqual({ kind: "not_found" })
    expect(f.tx.agentEvent.findMany).not.toHaveBeenCalled()
    expect(f.tx.agentSession.findFirst).toHaveBeenCalledWith({ where: { id: input.sessionId, userId: input.userId },
      select: { id: true, userId: true } })
  })

  it("distinguishes never captured from an immutable empty captured snapshot", async () => {
    const absent = fixture(null)
    await expect(readObjectivePlanningPersonaSnapshot(absent.database, input)).resolves.toEqual({ kind: "not_captured" })
    const emptyPayload = acceptedPayload([])
    const emptyEvent = makeEvent(OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT,
      `objective-planning-persona-snapshot:${input.sessionId}:v1`, emptyPayload)
    const empty = fixture(emptyEvent)
    await expect(readObjectivePlanningPersonaSnapshot(empty.database, input)).resolves.toEqual({
      kind: "captured", capturedAt: "2026-10-24T12:30:00.000Z", facts: [],
    })
  })

  it("returns only safe projected fields from a same-owner Turn and Root in one repeatable-read transaction", async () => {
    const f = fixture()
    const result = await readObjectivePlanningPersonaSnapshot(f.database, input)
    expect(result).toEqual({ kind: "captured", capturedAt: "2026-10-24T12:30:00.000Z", facts: [{ key: "role",
      label: "Label role", category: "preference", source: "confirmed_persona", value: "Engineer", updatedAt: "2026-10-24T12:00:00.000Z" }] })
    expect(JSON.stringify(result)).not.toContain("fact-secret")
    expect(JSON.stringify(result)).not.toContain("normalizedValue")
    expect(JSON.stringify(result)).not.toContain("digest")
    expect(JSON.stringify(result)).not.toContain(f.state.events[0]!.id)
    expect(f.database.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
    expect(f.tx.agentTurn.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {
      sessionId: input.sessionId, userId: input.userId, OR: [{ id: turnId, rootTaskId: taskId }],
    } }))
  })

  it("projects the newest valid overflow without exposing event payload or fact text", async () => {
    const first = makeEvent(OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT,
      `objective-planning-persona-overflow:${input.sessionId}:${turnId}:v1`, overflowPayload())
    const secondTurn = "turn-2"
    const second = makeEvent(OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT,
      `objective-planning-persona-overflow:${input.sessionId}:${secondTurn}:v1`, overflowPayload(), secondTurn, "root-2")
    second.sequence = BigInt(12)
    const f = fixture(first)
    f.state.events.push(second)
    f.state.outboxes.push(makeOutbox(second))
    const result = await readObjectivePlanningPersonaSnapshot(f.database, input)
    expect(result).toEqual({ kind: "overflow", reason: "byte_limit", observedFactCount: 1 })
    expect(JSON.stringify(result)).not.toContain("secret-key")
    expect(JSON.stringify(result)).not.toContain("too-large")
  })

  it("accepts the exact overflow key composed from maximum valid Session and Turn IDs", async () => {
    const sessionId = "s".repeat(128), longTurnId = "t".repeat(128), longRootId = "r".repeat(128)
    const key = `objective-planning-persona-overflow:${sessionId}:${longTurnId}:v1`
    expect(key.length).toBeGreaterThan(128)
    const f = fixture(makeEvent(OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT, key, overflowPayload(), longTurnId, longRootId, sessionId), sessionId)
    await expect(readObjectivePlanningPersonaSnapshot(f.database, { userId: input.userId, sessionId }))
      .resolves.toEqual({ kind: "overflow", reason: "byte_limit", observedFactCount: 1 })
  })

  it("rejects malformed or oversized identity components and a modified full overflow key", async () => {
    const longTurnId = "t".repeat(129)
    const longTurnKey = `objective-planning-persona-overflow:${input.sessionId}:${longTurnId}:v1`
    const invalidTurn = fixture(makeEvent(OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT, longTurnKey,
      overflowPayload(), longTurnId, taskId))
    await expect(readObjectivePlanningPersonaSnapshot(invalidTurn.database, input)).resolves.toEqual({ kind: "unavailable" })
    expect(invalidTurn.tx.agentTurn.findMany).not.toHaveBeenCalled()

    const expectedKey = `objective-planning-persona-overflow:${input.sessionId}:${turnId}:v1`
    const tampered = fixture(makeEvent(OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT, `${expectedKey}:extra`, overflowPayload()))
    await expect(readObjectivePlanningPersonaSnapshot(tampered.database, input)).resolves.toEqual({ kind: "unavailable" })
    expect(tampered.tx.agentTurn.findMany).not.toHaveBeenCalled()

    const invalidSession = fixture()
    await expect(readObjectivePlanningPersonaSnapshot(invalidSession.database, { userId: input.userId,
      sessionId: "s".repeat(129) })).resolves.toEqual({ kind: "not_found" })
    expect(invalidSession.database.$transaction).not.toHaveBeenCalled()
  })

  it("rejects a persisted fact-limit overflow count that the bounded SQL query cannot produce", async () => {
    const projection = projectObjectivePlanningPersonaFacts(Array.from(
      { length: OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT + 1 }, (_, index) => fact(`limit-${index}`),
    ))
    if (projection.kind !== "overflow") throw new Error("Expected SQL sentinel overflow")
    const payload = { ...projection.payload, observedFactCount: OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT + 2 }
    const key = `objective-planning-persona-overflow:${input.sessionId}:${turnId}:v1`
    const f = fixture(makeEvent(OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT, key, payload))
    await expect(readObjectivePlanningPersonaSnapshot(f.database, input)).resolves.toEqual({ kind: "unavailable" })
  })

  it.each(["tampered digest", "unknown event version", "wrong Turn source", "wrong root", "duplicate event", "missing outbox", "changed outbox payload"])(
    "fails closed on %s", async scenario => {
      const f = fixture()
      const event = f.state.events[0]!
      if (scenario === "tampered digest") event.payload = { ...event.payload as object, digest: "0".repeat(64) }
      if (scenario === "unknown event version") {
        event.idempotencyKey = `objective-planning-persona-snapshot:${input.sessionId}:v2`
        event.id = "agent-objective-planning-persona-" + createHash("sha256").update(event.idempotencyKey).digest("hex")
      }
      if (scenario === "wrong Turn source") f.tx.agentTurn.findMany.mockResolvedValueOnce([{
        id: turnId, sessionId: input.sessionId, userId: input.userId, source: "scheduled",
        executionMode: "canonical_task_graph", rootTaskId: taskId,
      }])
      if (scenario === "wrong root") f.tx.subAgentTask.findMany.mockResolvedValueOnce([])
      if (scenario === "duplicate event") f.state.events.push({ ...event })
      if (scenario === "missing outbox") f.state.outboxes = []
      if (scenario === "changed outbox payload") f.state.outboxes[0]!.payload = { corrupted: true }
      await expect(readObjectivePlanningPersonaSnapshot(f.database, input)).resolves.toEqual({ kind: "unavailable" })
    },
  )

  it("treats a same-session orphan outbox as ambiguous instead of not_captured", async () => {
    const f = fixture(null)
    f.state.outboxes.push({ id: "agent-outbox-agent-objective-planning-persona-orphan", topic: "agent.events",
      aggregateId: input.sessionId, idempotencyKey: "corrupted-key", payload: {} })
    await expect(readObjectivePlanningPersonaSnapshot(f.database, input)).resolves.toEqual({ kind: "unavailable" })
  })
})
