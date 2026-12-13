import { describe, expect, it, vi } from "vitest"
import { SESSION_WORK_ADMISSION } from "../session-gate.js"
import type { RootBudgetWaitRow } from "./root-budget-wait-db.js"
import { rootBudgetWaitCandidateStepId, rootBudgetWaitOutcomeDigest, ROOT_BUDGET_WAIT_PROTOCOL_V1 } from "./root-budget-wait-protocol.js"

vi.mock("./task-graph-pg-event-validation.js", () => ({ parsePersistedTaskGraphReceipt: vi.fn() }))
vi.mock("./task-graph-snapshot.js", () => ({ parseTaskGraphSnapshot: vi.fn(() => ({})), TASK_GRAPH_ITEM_TYPE: "task_graph",
  taskGraphItemId: (rootTaskId: string) => `task-graph:${rootTaskId}` }))

import { assertLatestRootBudgetWait, hasExactRootBudgetWaitBinding, lockRootBudgetWaitScope, rootBudgetWaitWorkAdmitted,
  validateRootBudgetWaitAnchor, writeRootBudgetWaitEvent } from "./root-budget-wait-db.js"

type QueryCall = { sql: string; values: readonly unknown[] }
type FakeClient = { calls: QueryCall[]; query<T>(sql: string, values?: readonly unknown[]): Promise<{ rows: T[]; rowCount: number }> }
function fakeClient(handler: (sql: string, values: readonly unknown[]) => Record<string, unknown>[]): FakeClient {
  const calls: QueryCall[] = []
  return { calls, async query<T>(sql: string, values: readonly unknown[] = []) {
    calls.push({ sql, values })
    const rows = handler(sql, values) as T[]
    return { rows, rowCount: rows.length }
  } }
}

type EventCall = { sql: string; values: readonly unknown[] }
function eventClient(handler: (sql: string, values: readonly unknown[]) => { rows: Record<string, unknown>[]; rowCount: number }) {
  const calls: EventCall[] = []
  return { calls, async query<T>(sql: string, values: readonly unknown[] = []) {
    calls.push({ sql, values })
    return handler(sql, values) as { rows: T[]; rowCount: number }
  } }
}
const lifecycleInput = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", itemId: null, taskId: "root-1",
  type: "step.completed", actor: "orchestrator", correlationId: "wait-step", causationId: "start-event",
  idempotencyKey: "turn:turn-1:event:step-completed:wait-step", topic: "agent.events" as const,
  payload: { stepId: "wait-step", status: "waiting_for_dependency", toolCallCount: 0, taskId: "root-1" } }

function wait(overrides: Record<string, unknown> = {}): RootBudgetWaitRow {
  return { id: "wait-1", userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", stepId: "wait-step",
    status: "waiting", protocolVersion: 1, idempotencyKey: "root-budget-wait:wait-1", anchorKind: "task_graph", anchorReceiptEventId: "anchor-event",
    anchorStepId: "anchor-step", anchorStepOrdinal: 2, anchorRevision: 1, deadlineAt: new Date("2026-12-07T10:00:00Z"),
    targetTaskIds: ["child-1"], matchedTaskIds: [], createdAt: new Date("2026-12-07T09:00:00Z"), ...overrides } as unknown as RootBudgetWaitRow
}

function scopeRows(waitRow: RootBudgetWaitRow): Map<string, Record<string, unknown>[]> {
  return new Map([
    ['SELECT "turnId", "rootTaskId" FROM "agent_root_budget_waits"', [{ turnId: waitRow.turnId, rootTaskId: waitRow.rootTaskId }]],
    ['SELECT "id", "userId", "status" FROM "agent_sessions"', [{ id: waitRow.sessionId, userId: waitRow.userId, status: "running" }]],
    ['FROM "agent_turns"', [{ id: waitRow.turnId, userId: waitRow.userId, sessionId: waitRow.sessionId, rootTaskId: waitRow.rootTaskId,
      status: "in_progress", leaseOwnerId: "worker-1", leaseVersion: 2, leaseExpiresAt: new Date("2026-12-07T09:01:00Z"), leaseStartedAt: new Date("2026-12-07T09:00:00Z") }]],
    ['FROM "sub_agent_tasks" AS task', [{ id: waitRow.rootTaskId, sessionId: waitRow.sessionId, turnId: waitRow.turnId, rootTaskId: waitRow.rootTaskId,
      parentTaskId: null, role: "orchestrator", taskType: "root", status: "waiting", leaseOwner: null, leaseExpiresAt: null,
      interruptRequestedAt: null, closedAt: null, attemptCount: 1 }]],
    ['SELECT * FROM "agent_root_budget_waits"', [waitRow]],
  ])
}

describe("root budget wait database fences", () => {
  it("locks Session, Turn, Root, then Wait and checks owner joins", async () => {
    const waitRow = wait(), rows = scopeRows(waitRow)
    const client = fakeClient(sql => [...rows].find(([needle]) => sql.includes(needle))?.[1] ?? [])
    await lockRootBudgetWaitScope(client as never, { userId: waitRow.userId, sessionId: waitRow.sessionId, waitId: waitRow.id })

    const ordered = client.calls.map(({ sql }) => sql).filter(sql => sql.includes("FOR UPDATE"))
    expect(ordered.map(sql => sql.includes('FROM "agent_sessions"') ? "session" : sql.includes('FROM "agent_turns"') ? "turn"
      : sql.includes('FROM "sub_agent_tasks"') ? "root" : sql.includes('FROM "agent_root_budget_waits"') ? "wait" : "identity"))
      .toEqual(["session", "turn", "root", "wait"])
    expect(ordered[0]).toContain('"userId" = $2')
    expect(ordered[1]).toContain('"sessionId" = $2 AND "userId" = $3')
    expect(ordered[2]).toContain('session."userId" = $4')
    expect(client.calls[0]?.sql).toContain('"userId" = $2 AND "sessionId" = $3')
  })

  it("uses the canonical Session work gate rather than only the RLS user setting", async () => {
    const client = fakeClient(() => [{ id: "session-1" }])
    await expect(rootBudgetWaitWorkAdmitted(client as never, { userId: "user-1", sessionId: "session-1", turnId: "turn-1" })).resolves.toBe(true)
    expect(client.calls[0]?.sql).toContain(SESSION_WORK_ADMISSION)
    expect(client.calls[0]?.values).toEqual(["session-1", "user-1", "turn-1"])
    const paused = fakeClient(() => [])
    await expect(rootBudgetWaitWorkAdmitted(paused as never, { userId: "user-1", sessionId: "session-1", turnId: "turn-1" })).resolves.toBe(false)
  })

  it("rejects an old Wait after a newer server Wait exists", async () => {
    const row = wait(), client = fakeClient(sql => sql.includes('"createdAt" >=') ? [{ id: "wait-newer" }] : [])
    await expect(assertLatestRootBudgetWait(client as never, row)).rejects.toThrow("Root budget wait is unavailable")
    expect(client.calls).toHaveLength(1)
  })

  it("rejects an unbound predecessor before replacing its dispatch generation", async () => {
    const row = wait(), previous = wait({ id: "wait-old", createdAt: new Date("2026-12-07T08:59:00Z"), consumedAt: null })
    const client = fakeClient(sql => sql.includes('"createdAt" >=') ? [] : sql.includes('"createdAt" <') ? [previous] : [])
    await expect(assertLatestRootBudgetWait(client as never, row)).rejects.toThrow("Root budget wait is unavailable")
  })

  it("accepts a current Wait with no later or unbound predecessor", async () => {
    const client = fakeClient(() => [])
    await expect(assertLatestRootBudgetWait(client as never, wait())).resolves.toBeUndefined()
    expect(client.calls).toHaveLength(2)
  })

  it.each([
    ["failed", 1, 1], ["interrupted", 1, 1], ["queued", 1, 1], ["streaming", 2, 2], ["streaming", 1, 1],
  ])("rejects a stale or non-live anchor (%s, attempt %s, ordinal %s)", async (anchorStatus, anchorAttempt, anchorOrdinal) => {
    const row = wait({ anchorStepOrdinal: 2 }), client = fakeClient((sql, values) => {
      if (sql.includes('FROM "agent_steps"')) return [
        { id: row.stepId, taskId: row.rootTaskId, attempt: 1, ordinal: 3, status: "waiting_for_dependency" },
        { id: row.anchorStepId, taskId: row.rootTaskId, attempt: anchorAttempt, ordinal: anchorOrdinal === 2 ? 2 : anchorOrdinal, status: anchorStatus },
      ]
      if (sql.includes('FROM "agent_items"')) return [{ id: "task-graph:root-1", revision: 1, content: {} }]
      if (sql.includes('FROM "agent_events" AS event')) return [{ id: "anchor-event", sessionId: row.sessionId, turnId: row.turnId,
        itemId: "task-graph:root-1", taskId: row.rootTaskId, type: "item.delta", actor: "orchestrator", correlationId: row.turnId,
        causationId: row.anchorStepId, idempotencyKey: "receipt-1", payload: { kind: "proposal", revision: 1 } }]
      return []
    })

    await expect(validateRootBudgetWaitAnchor(client as never, row)).resolves.toBe(false)
    expect(client.calls.some(call => call.sql.includes('FROM "agent_events" AS event'))).toBe(anchorStatus === "streaming" && anchorAttempt === 1 && anchorOrdinal === 2)
  })

  it("accepts a completed anchor only while the exact Step attempt and receipt remain current", async () => {
    const row = wait(), client = fakeClient(sql => {
      if (sql.includes('FROM "agent_steps"')) return [
        { id: row.stepId, taskId: row.rootTaskId, attempt: 1, ordinal: 3, status: "waiting_for_dependency" },
        { id: row.anchorStepId, taskId: row.rootTaskId, attempt: 1, ordinal: 2, status: "completed" },
      ]
      if (sql.includes('FROM "agent_items"')) return [{ id: "task-graph:root-1", revision: 1, content: {} }]
      if (sql.includes('FROM "agent_events" AS event')) return [{ id: "anchor-event", sessionId: row.sessionId, turnId: row.turnId,
        itemId: "task-graph:root-1", taskId: row.rootTaskId, type: "item.delta", actor: "orchestrator", correlationId: row.turnId,
        causationId: row.anchorStepId, idempotencyKey: "receipt-1", payload: { kind: "proposal", revision: 1 } }]
      return []
    })

    await expect(validateRootBudgetWaitAnchor(client as never, row)).resolves.toBe(true)
  })

  it("reads the binding through the exact definer lock and keeps a missing locked row fail closed", async () => {
    const row = wait({ status: "ready", consumedAt: new Date("2026-12-07T09:30:00Z"), matchedTaskIds: ["child-1"] })
    const candidateId = rootBudgetWaitCandidateStepId(row.id)!
    const result = { protocol: ROOT_BUDGET_WAIT_PROTOCOL_V1, waitId: row.id, status: "ready", errorCode: null,
      deadlineAt: "2026-12-07T10:00:00.000Z", targetTaskIds: ["child-1"], matchedTaskIds: ["child-1"],
      tasks: [{ taskId: "child-1", status: "completed", role: "scout", subtreeComplete: true, pendingDescendantCount: 0,
        resultSummary: null, failureReason: null }] }
    row.result = result
    const binding = { waitId: row.id, userId: row.userId, sessionId: row.sessionId, turnId: row.turnId, rootTaskId: row.rootTaskId,
      stepId: candidateId, inputThroughSequence: "0", consumedInputIds: [], outcomeDigest: rootBudgetWaitOutcomeDigest(result), contextDigest: "a".repeat(64) }
    const client = fakeClient((sql, values) => {
      if (sql.includes('FROM "agent_steps"')) return values[0] === row.stepId
        ? [{ id: row.stepId, taskId: row.rootTaskId, attempt: 1, ordinal: 3, status: "completed", completedAt: new Date() }]
        : [{ id: candidateId, taskId: row.rootTaskId, attempt: 1, ordinal: 4, status: "streaming", inputThroughSequence: "0", consumedInputIds: [] }]
      if (sql.includes("agent_internal.lock_agent_root_budget_wait_binding")) return [binding]
      return []
    })

    await expect(hasExactRootBudgetWaitBinding(client as never, row)).resolves.toBe(true)
    const lockCall = client.calls.find(call => call.sql.includes("agent_internal.lock_agent_root_budget_wait_binding"))
    expect(lockCall?.values).toEqual([row.id, row.userId, row.sessionId, row.turnId, row.rootTaskId, candidateId])
    expect(lockCall?.sql).not.toContain('FROM "agent_root_budget_wait_bindings"')

    const missing = fakeClient(sql => sql.includes("agent_internal.lock_agent_root_budget_wait_binding") ? [] :
      sql.includes('FROM "agent_steps"') ? [{ id: row.stepId, taskId: row.rootTaskId, attempt: 1, ordinal: 3, status: "completed", completedAt: new Date() }] : [])
    await expect(hasExactRootBudgetWaitBinding(missing as never, row)).resolves.toBe(false)
  })

  it("writes an event and outbox atomically under one transaction client", async () => {
    const client = eventClient(sql => sql.startsWith('SELECT "id", "turnId"') ? { rows: [], rowCount: 0 }
      : sql.startsWith('UPDATE "agent_sessions"') ? { rows: [{ eventSequence: "7" }], rowCount: 1 } : { rows: [], rowCount: 1 })
    await writeRootBudgetWaitEvent(client as never, lifecycleInput)
    const insertEvent = client.calls.find(call => call.sql.startsWith('INSERT INTO "agent_events"'))
    const insertOutbox = client.calls.find(call => call.sql.startsWith('INSERT INTO "agent_outbox"'))
    expect(insertEvent?.values?.slice(1, 11)).toEqual(["session-1", "turn-1", null, "root-1", "7", "step.completed", "orchestrator",
      "wait-step", "start-event", lifecycleInput.idempotencyKey])
    expect(JSON.parse(String(insertEvent?.values?.[11]))).toEqual(lifecycleInput.payload)
    expect(insertOutbox?.values?.[3]).toBe(`agent-event:${insertEvent?.values?.[0]}`)
    expect(JSON.parse(String(insertOutbox?.values?.[4]))).toMatchObject({ eventId: insertEvent?.values?.[0], sessionId: "session-1",
      turnId: "turn-1", taskId: "root-1", type: "step.completed", causationId: "start-event", payload: lifecycleInput.payload })
  })

  it("repairs only the exact completion outbox on ACK replay", async () => {
    const event = { id: "event-1", turnId: "turn-1", itemId: null, taskId: "root-1", type: "step.completed", actor: "orchestrator",
      correlationId: "wait-step", causationId: "start-event", idempotencyKey: lifecycleInput.idempotencyKey,
      payload: lifecycleInput.payload, sequence: "7" }
    const savedOutbox = { id: "agent-outbox-event-1", topic: "agent.events", aggregateId: "session-1", idempotencyKey: "agent-event:event-1",
      payload: { eventId: "event-1", sessionId: "session-1", turnId: "turn-1", itemId: null, taskId: "root-1", sequence: "7",
        type: "step.completed", actor: "orchestrator", correlationId: "wait-step", causationId: "start-event",
        idempotencyKey: lifecycleInput.idempotencyKey, payload: lifecycleInput.payload } }
    const client = eventClient((sql, values) => sql.startsWith('SELECT "id", "turnId"') ? { rows: [event], rowCount: 1 }
      : sql.startsWith('INSERT INTO "agent_outbox"') ? { rows: [], rowCount: 0 }
        : sql.startsWith('SELECT "id", "topic"') ? { rows: [savedOutbox], rowCount: 1 } : { rows: [], rowCount: 0 })
    await expect(writeRootBudgetWaitEvent(client as never, lifecycleInput)).resolves.toBeUndefined()
    expect(client.calls.some(call => call.sql.startsWith('UPDATE "agent_sessions"') || call.sql.startsWith('INSERT INTO "agent_events"'))).toBe(false)
    expect(client.calls).toHaveLength(3)
  })

  it("fails closed when replay finds a conflicting outbox", async () => {
    const event = { id: "event-1", turnId: "turn-1", itemId: null, taskId: "root-1", type: "step.completed", actor: "orchestrator",
      correlationId: "wait-step", causationId: "start-event", idempotencyKey: lifecycleInput.idempotencyKey,
      payload: lifecycleInput.payload, sequence: "7" }
    const client = eventClient((sql) => sql.startsWith('SELECT "id", "turnId"') ? { rows: [event], rowCount: 1 }
      : sql.startsWith('INSERT INTO "agent_outbox"') ? { rows: [], rowCount: 0 }
        : sql.startsWith('SELECT "id", "topic"') ? { rows: [{ id: "wrong", topic: "agent.events", aggregateId: "session-1",
          idempotencyKey: "agent-event:event-1", payload: {} }], rowCount: 1 } : { rows: [], rowCount: 0 })
    await expect(writeRootBudgetWaitEvent(client as never, lifecycleInput)).rejects.toThrow("Root budget wait is unavailable")
  })
})
