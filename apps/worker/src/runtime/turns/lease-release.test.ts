import { beforeEach, describe, expect, it, vi } from "vitest"
import { acquireRootTaskHistoryChronologyLock, appendRootTaskHistoryChronologyWitness,
  ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE } from "../context/root-task-history-chronology-witness.js"
import { insertRootTaskHistoryEligibleCandidate } from "../context/root-task-history-eligible-window-insert.js"
import { taskGraphItemId } from "../subagents/task-graph-receipt-keys.js"
import { releaseTurnLease, releaseTurnLeaseWithTerminalDlq } from "./lease-release.js"
import { writeTerminalTurnDlqWithClient, type TerminalTurnDlqEvent } from "./turn-queue-terminal-settlement.js"
import type { LeasePool, TurnLease } from "./lease.js"

const { prepareTerminalMock } = vi.hoisted(() => ({ prepareTerminalMock: vi.fn() }))
vi.mock("../context/root-task-history-eligible-window-insert.js", () => ({
  insertRootTaskHistoryEligibleCandidate: vi.fn(),
}))
vi.mock("./turn-engine-terminal-history.js", () => ({ prepareSuccessfulRootTerminalMaintenance: prepareTerminalMock }))

beforeEach(() => { prepareTerminalMock.mockReset().mockResolvedValue(undefined) })

const now = new Date("2026-10-20T12:00:00Z")
const lease: TurnLease = { turnId: "turn-1", sessionId: "session-1", userId: "user-1", ownerId: "owner-1", leaseVersion: 4,
  leaseStartedAt: now, leaseExpiresAt: new Date("2026-10-20T12:01:00Z") }
const rootId = "root-1"
const optIn = { persistTerminalLocator: true } as const
const candidateOptIn = { ...optIn, persistEligibleCandidate: true } as const
const maintenanceOptIn = { persistTerminalLocator: true, maintainEligibleDirectory: true } as const
const explicitOptIn = { ...maintenanceOptIn, maintainExplicitObjectiveDirectory: true } as const
const terminalDlqEvent: TerminalTurnDlqEvent = { turnId: lease.turnId, sessionId: lease.sessionId, ownerId: lease.ownerId,
  attemptsMade: 5, reason_code: "max_retries_exhausted", error_code: "turn_execution_error" }
type CandidateWrite = Awaited<ReturnType<typeof insertRootTaskHistoryEligibleCandidate>>
function candidateWriter(result: CandidateWrite = { status: "ineligible" }) {
  const writer = vi.mocked(insertRootTaskHistoryEligibleCandidate)
  writer.mockReset().mockResolvedValue(result)
  return writer
}
const terminal = { id: "terminal-event", sessionId: lease.sessionId, turnId: lease.turnId, taskId: rootId, itemId: "final-1",
  sequence: "12", type: "turn.failed", actor: "orchestrator", correlationId: lease.turnId, causationId: "final-completed",
  idempotencyKey: `turn:${lease.turnId}:event:turn-failed:provider_error`, payload: { turnId: lease.turnId, taskId: rootId,
    errorCode: "provider_error", finalItemId: "final-1", final: { schemaVersion: "agent-harness.v2.final" } } }
const root = { id: rootId, rootTaskId: rootId, parentTaskId: null, role: "orchestrator", taskType: "root", status: "failed",
  leaseOwner: null, leaseExpiresAt: null, attemptCount: 1, completedAt: now, closedAt: null, nextAttemptAt: null, failureReason: "provider_error" }
const graph = { id: taskGraphItemId(rootId), sessionId: lease.sessionId, turnId: lease.turnId, taskId: rootId, type: "task_graph" }
const emptyLocator = { terminalEventId: null, terminalWitnessEventId: null, terminalWitnessXid8: null }

function fixture(input: { rootRow?: Record<string, unknown>; parent?: typeof terminal | typeof interrupted;
  graph?: typeof graph; locator?: Record<keyof typeof emptyLocator, string | null>; turnUpdateRows?: number;
  noProgressReceipt?: boolean; preReadMissing?: boolean; preReadRootTaskId?: string | null;
  returnedRootTaskId?: string | null; providerUnknown?: boolean; unknownStepCount?: number; unknownReceiptOwnerId?: string;
  dlqExisting?: { aggregateId: string; payloadMatches: boolean }; dlqInsertFailure?: Error } = {}) {
  const calls: Array<{ sql: string; values?: unknown[] }> = []
  const parent = input.parent ?? terminal
  const { id, ...parentFields } = parent
  const terminalOutbox = { id: `agent-outbox-${id}`, topic: "agent.events", aggregateId: parent.sessionId,
    idempotencyKey: `agent-event:${id}`, payload: { eventId: id, ...parentFields } }
  const events = new Map<string, Record<string, unknown>>([[parent.idempotencyKey, parent]])
  const outboxes = new Map<string, Record<string, unknown>>([[terminalOutbox.idempotencyKey, terminalOutbox]])
  const dlqKey = `turn-dlq:${lease.turnId}:${terminalDlqEvent.attemptsMade}:${terminalDlqEvent.reason_code}`
  if (input.dlqExisting) outboxes.set(dlqKey, { id: "existing-dlq", topic: "agent.turn.dlq", aggregateId: input.dlqExisting.aggregateId,
    idempotencyKey: dlqKey, payload: terminalDlqEvent, payloadMatches: input.dlqExisting.payloadMatches })
  if (input.providerUnknown) {
    for (const event of [providerUnknownStepEvent, providerUnknownStartEvent, providerUnknownReceiptEvent]) events.set(event.idempotencyKey, event)
  }
  if (input.noProgressReceipt) {
    const noProgress = { ...parent, id: "turn-failed-no-progress", idempotencyKey: `turn:${lease.turnId}:event:turn-failed:no_progress`,
      payload: { ...parent.payload, errorCode: "no_progress" } }
    events.set(noProgress.idempotencyKey, noProgress)
    outboxes.set(`agent-event:${noProgress.id}`, { id: `agent-outbox-${noProgress.id}`, topic: "agent.events",
      aggregateId: noProgress.sessionId, idempotencyKey: `agent-event:${noProgress.id}`, payload: {
        eventId: noProgress.id, sessionId: noProgress.sessionId, turnId: noProgress.turnId, taskId: noProgress.taskId,
        itemId: noProgress.itemId, sequence: noProgress.sequence, type: noProgress.type, actor: noProgress.actor,
        correlationId: noProgress.correlationId, causationId: noProgress.causationId,
        idempotencyKey: noProgress.idempotencyKey, payload: noProgress.payload,
      } })
  }
  const client = { query: vi.fn(async (sql: string, values?: unknown[]) => {
    calls.push({ sql, values })
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.includes("set_config") || sql.includes("pg_advisory_xact_lock")) return { rows: [], rowCount: 1 }
    if (sql.includes("pg_current_xact_id")) return { rows: [{ xid8: "55" }], rowCount: 1 }
    if (sql.startsWith('SELECT graph."id"')) {
      const [turnId, sessionId, userId, taskId, status, graphId] = values ?? []
      const item = input.graph
      const linked = item?.id === graphId && item?.turnId === turnId && item?.sessionId === sessionId
        && item?.taskId === taskId && item?.type === "task_graph" && userId === lease.userId && status === (input.rootRow ?? root).status
      return { rows: linked && item ? [{ id: item.id }] : [] }
    }
    if (sql.startsWith('SELECT turn."terminalEventId"')) {
      if (!input.locator) throw new Error("Unmigrated fixture reached the locator columns")
      return { rows: [input.locator] }
    }
    if (sql.includes('FROM "agent_sessions"')) return { rows: [{ id: lease.sessionId }], rowCount: 1 }
    if (sql.startsWith('SELECT "rootTaskId","leaseVersion"')) return { rows: input.providerUnknown ? [{ rootTaskId: rootId,
      leaseVersion: lease.leaseVersion, status: "failed", leaseOwnerId: null, leaseExpiresAt: null, completedAt: now,
      error: "provider_result_unknown", finalResponse: null }] : [] }
    if (sql.startsWith('SELECT "id","rootTaskId","parentTaskId"') && sql.includes('"result"')) return { rows: input.providerUnknown ? [{
      ...(input.rootRow ?? root), result: { status: "failed", errorCode: "provider_result_unknown" },
    }] : [] }
    if (sql.startsWith('SELECT "id","status","errorCode","attempt","completedAt"')) {
      const step = { id: providerUnknownStepId, status: "failed", errorCode: "provider_result_unknown", attempt: 1, completedAt: now }
      return { rows: input.providerUnknown ? Array.from({ length: input.unknownStepCount ?? 1 }, () => step) : [] }
    }
    if (sql.includes("\"type\"='model.started'") && sql.includes('FROM "agent_events"')) {
      return { rows: input.providerUnknown ? [{ id: providerUnknownStartEvent.id }] : [] }
    }
    if (sql.includes('"idempotencyKey"=$7') && sql.includes('FROM "agent_events"')) {
      return { rows: input.providerUnknown ? [providerUnknownStepEvent, parent, {
        ...providerUnknownReceiptEvent,
        payload: { ...providerUnknownReceiptEvent.payload, terminalOwnerId: input.unknownReceiptOwnerId ?? lease.ownerId },
      }] : [] }
    }
    if (sql.startsWith('SELECT turn."id"') && sql.includes('JOIN "agent_steps" AS step')) {
      return { rows: input.noProgressReceipt ? [{ id: lease.turnId }] : [], rowCount: input.noProgressReceipt ? 1 : 0 }
    }
    if (sql.startsWith('SELECT "rootTaskId" FROM "agent_turns"') && sql.includes('"leaseOwnerId"=$4')) {
      const rows = input.preReadMissing || input.turnUpdateRows === 0 ? []
        : [{ rootTaskId: input.preReadRootTaskId === undefined ? rootId : input.preReadRootTaskId }]
      return { rows, rowCount: rows.length }
    }
    if (sql.startsWith('SELECT "rootTaskId" FROM "agent_turns"')) return { rows: [{ rootTaskId: input.preReadRootTaskId === undefined ? rootId : input.preReadRootTaskId }], rowCount: 1 }
    if (sql.includes('UPDATE "agent_turns"')) return { rows: [{ rootTaskId: input.returnedRootTaskId === undefined ? rootId : input.returnedRootTaskId }], rowCount: input.turnUpdateRows ?? 1 }
    if (sql.includes('UPDATE "agent_inputs"')) return { rows: [], rowCount: 0 }
    if (sql.includes('FROM "sub_agent_tasks"')) return input.rootRow === null ? { rows: [], rowCount: 0 } : { rows: [input.rootRow ?? root], rowCount: 1 }
    if (sql.includes('FROM "agent_events"')) {
      if (sql.includes('WHERE "id"=$1 AND "sessionId"=$2')) {
        const row = [...events.values()].find(event => event.id === values?.[0] && event.sessionId === values?.[1]
          && event.turnId === values?.[2] && event.taskId === values?.[3])
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
      }
      if (sql.includes('AND "type"=$4')) {
        const row = [...events.values()].find(event => event.sessionId === values?.[0] && event.turnId === values?.[1]
          && event.taskId === values?.[2] && event.type === values?.[3] && String(event.idempotencyKey).startsWith(String(values?.[4])))
        return { rows: row ? [{ id: row.id }] : [], rowCount: row ? 1 : 0 }
      }
      const row = [...events.values()].find(event => event.idempotencyKey === values?.[0] || event.id === values?.[1]
        || event.idempotencyKey === values?.[2])
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
    }
    if (sql.includes('FROM "agent_outbox"')) {
      if (sql.includes('"payloadMatches"')) {
        const row = outboxes.get(String(values?.[0]))
        return { rows: row ? [{ ...row, payloadMatches: input.dlqExisting?.payloadMatches ?? true }] : [], rowCount: row ? 1 : 0 }
      }
      const row = [...outboxes.values()].find(entry => entry.idempotencyKey === values?.[0] || entry.id === values?.[1])
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
    }
    if (sql.includes('UPDATE "agent_sessions"')) return { rows: [{ eventSequence: "13" }], rowCount: 1 }
    if (sql.includes('INSERT INTO "agent_events"')) {
      const [id, sessionId, turnId, taskId, sequence, type, causationId, idempotencyKey, payload] = values ?? []
      const event = { id, sessionId, turnId, taskId, sequence, type, actor: "orchestrator", itemId: null,
        correlationId: taskId, causationId, idempotencyKey, payload: JSON.parse(String(payload)) }
      events.set(String(idempotencyKey), event)
      return { rows: [], rowCount: 1 }
    }
    if (sql.includes('INSERT INTO "agent_outbox"')) {
      const [id, topic, aggregateId, idempotencyKey, payload] = values ?? []
      if (topic === "agent.turn.dlq" && input.dlqInsertFailure) throw input.dlqInsertFailure
      if (outboxes.has(String(idempotencyKey))) return { rows: [], rowCount: 0 }
      outboxes.set(String(idempotencyKey), { id, topic, aggregateId, idempotencyKey, payload: JSON.parse(String(payload)) })
      return { rows: [], rowCount: 1 }
    }
    return { rows: [], rowCount: 1 }
  }), release: vi.fn() }
  return { client, calls, events, outboxes, pool: { connect: vi.fn(async () => client) } as unknown as LeasePool }
}

async function seedTerminalWitness(fake: ReturnType<typeof fixture>, event: typeof terminal | typeof interrupted) {
  const client = await fake.pool.connect()
  await client.query("BEGIN")
  const lock = await acquireRootTaskHistoryChronologyLock(client, lease.userId)
  await appendRootTaskHistoryChronologyWitness(client, { userId: lease.userId, sessionId: lease.sessionId,
    turnId: lease.turnId, rootTaskId: rootId, boundary: "root_terminal", boundaryEventId: event.id }, lock)
  await client.query("COMMIT")
  client.release()
}

const interrupted = { ...terminal, id: "interrupted-event", type: "turn.interrupted", itemId: null,
  idempotencyKey: `turn:${lease.turnId}:event:turn-interrupted`,
  payload: { turnId: lease.turnId, taskId: rootId, errorCode: "provider_error" } }
const providerUnknownStepId = "step-unknown"
const providerUnknownStartEvent = { id: "model-start-unknown", sessionId: lease.sessionId, turnId: lease.turnId, taskId: rootId,
  type: "model.started", actor: "orchestrator", itemId: null, correlationId: providerUnknownStepId, causationId: "agenda-unknown",
  idempotencyKey: `turn:${lease.turnId}:event:model-started:${providerUnknownStepId}`,
  payload: { taskId: rootId, model: "model", provider: "provider" } }
const providerUnknownStepEvent = { id: "step-failed-unknown", sessionId: lease.sessionId, turnId: lease.turnId, taskId: rootId,
  type: "step.completed", actor: "orchestrator", itemId: null, correlationId: providerUnknownStepId,
  causationId: providerUnknownStartEvent.id, idempotencyKey: `turn:${lease.turnId}:event:step-failed:${providerUnknownStepId}`,
  payload: { stepId: providerUnknownStepId, taskId: rootId, status: "failed", errorCode: "provider_result_unknown" } }
const providerUnknownReceiptEvent = { id: "receipt-unknown", sessionId: lease.sessionId, turnId: lease.turnId, taskId: rootId,
  type: "agent.plan.provider_result_unknown_receipt", actor: "orchestrator", itemId: null, correlationId: providerUnknownStepId,
  causationId: null, idempotencyKey: `turn:${lease.turnId}:event:provider-result-unknown:${providerUnknownStepId}`,
  payload: { schemaVersion: "agent-harness.v2.provider-result-unknown.v1", userId: lease.userId, sessionId: lease.sessionId,
    turnId: lease.turnId, rootTaskId: rootId, stepId: providerUnknownStepId, terminalOwnerId: lease.ownerId,
    terminalLeaseVersion: lease.leaseVersion, agendaEventId: "agenda-unknown", contextDigest: "a".repeat(64),
    modelStartedEventId: providerUnknownStartEvent.id, modelFailedEventId: null, usage: "unknown" } }
const providerUnknownTurnEvent = { ...terminal, id: "turn-failed-unknown", itemId: null,
  idempotencyKey: `turn:${lease.turnId}:event:turn-failed:provider_result_unknown`,
  payload: { turnId: lease.turnId, taskId: rootId, errorCode: "provider_result_unknown" } }

describe("terminal Turn lease chronology", () => {
  it("takes the chronology lock before Session and Turn writes, then records the verified root failure receipt", async () => {
    const fake = fixture({ graph })
    await expect(releaseTurnLease(fake.pool, lease, "failed", now)).resolves.toBe(true)
    const lock = fake.calls.findIndex(call => call.sql.includes("pg_advisory_xact_lock"))
    const xid = fake.calls.findIndex(call => call.sql.includes("pg_current_xact_id"))
    const session = fake.calls.findIndex(call => call.sql.includes('FROM "agent_sessions"') && call.sql.includes("FOR UPDATE"))
    const turn = fake.calls.findIndex(call => call.sql.includes('UPDATE "agent_turns"'))
    const marker = [...fake.events.values()].find(event => event.type === "agent.plan.root_task_history_chronology_witness")
    expect(lock).toBeLessThan(xid)
    expect(xid).toBeLessThan(session)
    expect(session).toBeLessThan(turn)
    expect(marker?.payload).toMatchObject({ boundary: "root_terminal", boundaryEventId: terminal.id, xid8: "55" })
    expect(fake.outboxes.size).toBe(2)
    expect(fake.calls.findIndex(call => call.sql.includes('INSERT INTO "agent_events"'))).toBeGreaterThan(turn)
    expect(fake.calls.some(call => call.sql.includes('JOIN "agent_items" AS graph') || call.sql.includes("terminalWitnessXid8"))).toBe(false)
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it.each(["failed", "interrupted"] as const)("seals the new %s witness in the opted-in release after locking its linked graph", async status => {
    const parent = status === "failed" ? terminal : interrupted
    const fake = fixture({ rootRow: { ...root, status }, parent, graph, locator: emptyLocator })
    await expect(releaseTurnLease(fake.pool, lease, status, now, optIn)).resolves.toBe(true)
    const rootLock = fake.calls.findIndex(call => call.sql.includes('FROM "sub_agent_tasks"') && call.sql.endsWith("FOR UPDATE"))
    const graphLock = fake.calls.findIndex(call => call.sql.startsWith('SELECT graph."id"'))
    const inserted = fake.calls.findIndex(call => call.sql.includes('INSERT INTO "agent_events"'))
    const written = fake.calls.findIndex(call => call.sql.includes('SET "terminalEventId"'))
    const marker = [...fake.events.values()].find(event => event.type === ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE)
    expect(rootLock).toBeGreaterThanOrEqual(0)
    expect(graphLock).toBeGreaterThan(rootLock)
    expect(fake.calls[graphLock]?.values).toEqual([lease.turnId, lease.sessionId, lease.userId, rootId, status, graph.id])
    expect(inserted).toBeGreaterThan(graphLock)
    expect(written).toBeGreaterThan(inserted)
    expect(fake.calls[written]?.values).toEqual([lease.turnId, lease.sessionId, lease.userId, rootId, status, parent.id, marker?.id, "55"])
    expect(fake.outboxes.get(`agent-event:${marker?.id}`)?.payload).toMatchObject({
      eventId: marker?.id, payload: { boundary: "root_terminal", boundaryEventId: parent.id, xid8: "55" },
    })
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("prepares before owner row locks and classifies a new witness even without its locator", async () => {
    const writer = candidateWriter()
    const maintain = vi.fn(async () => ({ status: "invalidated" as const, reason: "coverage_unavailable" as const, generation: "2" }))
    prepareTerminalMock.mockResolvedValueOnce({ status: "prepared", maintain })
    const fake = fixture()
    await expect(releaseTurnLease(fake.pool, lease, "failed", now, maintenanceOptIn)).resolves.toBe(true)
    const chronologyXid = fake.calls.findIndex(call => call.sql.includes("pg_current_xact_id"))
    const session = fake.calls.findIndex(call => call.sql.includes('FROM "agent_sessions"') && call.sql.includes("FOR UPDATE"))
    const sessionOrder = fake.client.query.mock.invocationCallOrder[session]!
    expect(prepareTerminalMock.mock.calls[0]?.[0]).toBe(fake.client)
    expect(prepareTerminalMock.mock.calls[0]?.[1]).toEqual({ userId: lease.userId, sessionId: lease.sessionId,
      turnId: lease.turnId, rootTaskId: rootId })
    expect(prepareTerminalMock.mock.calls[0]?.[3]).toEqual(maintenanceOptIn)
    expect(fake.client.query.mock.invocationCallOrder[chronologyXid]).toBeLessThan(prepareTerminalMock.mock.invocationCallOrder[0]!)
    expect(prepareTerminalMock.mock.invocationCallOrder[0]).toBeLessThan(sessionOrder)
    expect(fake.calls.some(call => call.sql.includes('SET "terminalEventId"'))).toBe(false)
    const witness = [...fake.events.values()].find(event => event.type === ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE)
    const witnessOutbox = fake.calls.findIndex(call => call.sql.startsWith('INSERT INTO "agent_outbox"')
      && call.values?.[3] === `agent-event:${String(witness?.id)}`)
    expect(maintain).toHaveBeenCalledOnce()
    expect(maintain.mock.invocationCallOrder[0]).toBeGreaterThan(fake.client.query.mock.invocationCallOrder[witnessOutbox]!)
    expect(writer).not.toHaveBeenCalled()
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it.each([{ preReadRootTaskId: rootId, returnedRootTaskId: "other-root" }, { preReadMissing: true, returnedRootTaskId: rootId }])(
    "rolls back instead of maintaining a missing or drifted Root binding: %j", async identity => {
      const fake = fixture(identity)
      await expect(releaseTurnLease(fake.pool, lease, "failed", now, maintenanceOptIn)).rejects.toMatchObject({ name: "TurnEnginePersistenceConflict" })
      expect(fake.calls.some(call => call.sql.includes('INSERT INTO "agent_events"'))).toBe(false)
      expect(fake.calls.at(-1)?.sql).toBe("ROLLBACK")
    },
  )

  it("preserves a genuinely null Root without preparing terminal maintenance", async () => {
    const fake = fixture({ preReadRootTaskId: null, returnedRootTaskId: null })
    await expect(releaseTurnLease(fake.pool, lease, "failed", now, maintenanceOptIn)).resolves.toBe(true)
    expect(prepareTerminalMock).not.toHaveBeenCalled()
    expect([...fake.events.values()].some(event => event.type === ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE)).toBe(false)
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("rolls back a newly witnessed release when the terminal maintainer fails", async () => {
    const maintain = vi.fn(async () => { throw new Error("terminal maintenance unavailable") })
    prepareTerminalMock.mockResolvedValueOnce({ status: "prepared", maintain })
    const fake = fixture({ graph, locator: emptyLocator })
    await expect(releaseTurnLease(fake.pool, lease, "failed", now, maintenanceOptIn)).rejects.toThrow("terminal maintenance unavailable")
    expect(maintain).toHaveBeenCalledOnce()
    expect(fake.calls.at(-1)?.sql).toBe("ROLLBACK")
  })

  it("persists the opt-in DLQ only after the exact failed lease and maintenance on the same tenant client", async () => {
    const maintain = vi.fn(async () => ({ status: "dormant" as const }))
    prepareTerminalMock.mockResolvedValueOnce({ status: "prepared", maintain })
    const fake = fixture({ graph, locator: emptyLocator })
    await expect(releaseTurnLeaseWithTerminalDlq(fake.pool, lease, now, maintenanceOptIn, terminalDlqEvent, writeTerminalTurnDlqWithClient)).resolves.toBe("committed")
    const setUser = fake.calls.findIndex(call => call.sql.includes("set_config('app.user_id'"))
    const session = fake.calls.findIndex(call => call.sql.includes('FROM "agent_sessions"') && call.sql.includes("FOR UPDATE"))
    const turn = fake.calls.findIndex(call => call.sql.includes('UPDATE "agent_turns"'))
    const dlqInsert = fake.calls.findIndex(call => call.sql.startsWith('INSERT INTO "agent_outbox"') && call.values?.[1] === "agent.turn.dlq")
    const dlqRead = fake.calls.findIndex(call => call.sql.includes('FROM "agent_outbox"') && call.sql.includes('"payloadMatches"'))
    expect(setUser).toBeGreaterThanOrEqual(0)
    expect(session).toBeGreaterThan(setUser)
    expect(turn).toBeGreaterThan(session)
    expect(maintain).toHaveBeenCalledOnce()
    expect(fake.client.query.mock.invocationCallOrder[dlqInsert]).toBeGreaterThan(maintain.mock.invocationCallOrder[0]!)
    expect(dlqInsert).toBeGreaterThan(turn)
    expect(fake.calls[dlqInsert]?.values?.slice(1, 4)).toEqual([
      "agent.turn.dlq", lease.sessionId, "turn-dlq:turn-1:5:max_retries_exhausted",
    ])
    expect(dlqRead).toBeGreaterThan(dlqInsert)
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("commits an opt-in final DLQ for an exact null Root without writing history evidence", async () => {
    const writer = candidateWriter()
    const fake = fixture({ preReadRootTaskId: null, returnedRootTaskId: null })
    await expect(releaseTurnLeaseWithTerminalDlq(fake.pool, lease, now, maintenanceOptIn, terminalDlqEvent, writeTerminalTurnDlqWithClient))
      .resolves.toBe("committed")

    const session = fake.calls.findIndex(call => call.sql.includes('FROM "agent_sessions"') && call.sql.includes("FOR UPDATE"))
    const turn = fake.calls.findIndex(call => call.sql.includes('UPDATE "agent_turns"'))
    const dlqInsert = fake.calls.findIndex(call => call.sql.startsWith('INSERT INTO "agent_outbox"') && call.values?.[1] === "agent.turn.dlq")
    expect(fake.calls[turn]?.values).toEqual([lease.turnId, lease.sessionId, lease.ownerId, lease.leaseVersion, "failed", now, lease.userId])
    expect(fake.calls[turn]?.sql).toMatch(/"userId"\s*=\s*\$7\s+AND\s+"leaseExpiresAt"\s*>\s*\$6/)
    expect(session).toBeGreaterThanOrEqual(0)
    expect(turn).toBeGreaterThan(session)
    expect(dlqInsert).toBeGreaterThan(turn)
    expect(writer).not.toHaveBeenCalled()
    expect(prepareTerminalMock).not.toHaveBeenCalled()
    expect(fake.calls.some(call => call.sql.includes('FROM "sub_agent_tasks"') || call.sql.startsWith('SELECT graph."id"'))).toBe(false)
    expect(fake.calls.some(call => call.sql.includes('INSERT INTO "agent_events"') || call.sql.includes('"terminalEventId"'))).toBe(false)
    expect(fake.calls[dlqInsert]?.values?.slice(1, 4)).toEqual([
      "agent.turn.dlq", lease.sessionId, "turn-dlq:turn-1:5:max_retries_exhausted",
    ])
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it.each([
    { preReadRootTaskId: null, returnedRootTaskId: rootId },
    { preReadRootTaskId: " " },
  ])("fails closed for malformed Root IDs or null Root drift: %j", async identity => {
    const fake = fixture(identity)
    await expect(releaseTurnLeaseWithTerminalDlq(fake.pool, lease, now, maintenanceOptIn, terminalDlqEvent, writeTerminalTurnDlqWithClient))
      .rejects.toMatchObject({ name: "TurnEnginePersistenceConflict" })
    expect(fake.calls.some(call => call.sql.startsWith('INSERT INTO "agent_outbox"') && call.values?.[1] === "agent.turn.dlq")).toBe(false)
    expect(fake.calls.at(-1)?.sql).toBe("ROLLBACK")
  })

  it("does not confirm a null Root replay or append another DLQ", async () => {
    const fake = fixture({ preReadRootTaskId: null, turnUpdateRows: 0, noProgressReceipt: true })
    await expect(releaseTurnLeaseWithTerminalDlq(fake.pool, lease, now, maintenanceOptIn, terminalDlqEvent, writeTerminalTurnDlqWithClient))
      .rejects.toMatchObject({ name: "TurnEnginePersistenceConflict" })
    expect(fake.calls.some(call => call.sql.startsWith('INSERT INTO "agent_outbox"') && call.values?.[1] === "agent.turn.dlq")).toBe(false)
    expect(fake.calls.at(-1)?.sql).toBe("ROLLBACK")
  })

  it("rolls back the exact failed lease when the in-transaction DLQ insert fails", async () => {
    const failure = new Error("synthetic outbox failure")
    prepareTerminalMock.mockResolvedValueOnce({ status: "prepared", maintain: vi.fn() })
    const fake = fixture({ graph, locator: emptyLocator, dlqInsertFailure: failure })
    await expect(releaseTurnLeaseWithTerminalDlq(fake.pool, lease, now, maintenanceOptIn, terminalDlqEvent, writeTerminalTurnDlqWithClient)).rejects.toBe(failure)
    expect(fake.calls.at(-1)?.sql).toBe("ROLLBACK")
    expect(fake.calls.some(call => call.sql === "COMMIT")).toBe(false)
  })

  it("rejects an old Turn aggregate collision and accepts only an exact Session aggregate replay", async () => {
    prepareTerminalMock.mockResolvedValueOnce({ status: "dormant" })
    const old = fixture({ graph, locator: emptyLocator, dlqExisting: { aggregateId: lease.turnId, payloadMatches: true } })
    await expect(releaseTurnLeaseWithTerminalDlq(old.pool, lease, now, maintenanceOptIn, terminalDlqEvent, writeTerminalTurnDlqWithClient))
      .rejects.toMatchObject({ name: "TurnTerminalDlqConflict" })
    expect(old.calls.at(-1)?.sql).toBe("ROLLBACK")

    prepareTerminalMock.mockResolvedValueOnce({ status: "dormant" })
    const exact = fixture({ graph, locator: emptyLocator, dlqExisting: { aggregateId: lease.sessionId, payloadMatches: true } })
    await expect(releaseTurnLeaseWithTerminalDlq(exact.pool, lease, now, maintenanceOptIn, terminalDlqEvent, writeTerminalTurnDlqWithClient)).resolves.toBe("committed")
    expect(exact.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it.each([{ noProgressReceipt: true }, { providerUnknown: true }])(
    "does not add a new DLQ when the failed lease is an exact known-terminal replay: %j", async replay => {
      prepareTerminalMock.mockResolvedValueOnce({ status: "dormant" })
      const fake = fixture({ ...replay, ...("providerUnknown" in replay ? {
        parent: providerUnknownTurnEvent, rootRow: { ...root, failureReason: "provider_result_unknown" },
      } : {}), turnUpdateRows: 0 })
      if ("providerUnknown" in replay) await seedTerminalWitness(fake, providerUnknownTurnEvent)
      await expect(releaseTurnLeaseWithTerminalDlq(fake.pool, lease, now, maintenanceOptIn, terminalDlqEvent, writeTerminalTurnDlqWithClient)).resolves.toBe("replayed")
      expect(fake.calls.some(call => call.sql.startsWith('INSERT INTO "agent_outbox"') && call.values?.[1] === "agent.turn.dlq")).toBe(false)
      expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
    },
  )

  it.each(["failed", "interrupted"] as const)("writes an eligible candidate after a fresh %s witness and locator", async status => {
    const writer = candidateWriter({ status: "inserted" })
    const parent = status === "failed" ? terminal : interrupted
    const fake = fixture({ rootRow: { ...root, status }, parent, graph, locator: emptyLocator })
    writer.mockImplementationOnce(async (_client, owner, lock) => {
      fake.calls.push({ sql: "eligible-candidate-writer", values: [owner] })
      expect(lock.userId).toBe(lease.userId)
      return { status: "inserted" }
    })
    await expect(releaseTurnLease(fake.pool, lease, status, now, candidateOptIn)).resolves.toBe(true)
    expect(writer).toHaveBeenCalledOnce()
    expect(writer.mock.calls[0]?.[0]).toBe(fake.client)
    expect(writer.mock.calls[0]?.[1]).toEqual({ userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId: rootId })
    const witness = fake.calls.findIndex(call => call.sql.includes('INSERT INTO "agent_events"'))
    const locator = fake.calls.findIndex(call => call.sql.includes('SET "terminalEventId"'))
    const candidate = fake.calls.findIndex(call => call.sql === "eligible-candidate-writer")
    expect(witness).toBeGreaterThanOrEqual(0)
    expect(locator).toBeGreaterThan(witness)
    expect(candidate).toBeGreaterThan(locator)
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it.each(["exact", "ineligible"] as const)("commits the fresh release when candidate classification is %s", async status => {
    const writer = candidateWriter({ status })
    const fake = fixture({ graph, locator: emptyLocator })
    await expect(releaseTurnLease(fake.pool, lease, "failed", now, candidateOptIn)).resolves.toBe(true)
    expect(writer).toHaveBeenCalledOnce()
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("classifies a fresh raw position even when no linked graph locator was written", async () => {
    const writer = candidateWriter({ status: "ineligible" })
    const fake = fixture()
    await expect(releaseTurnLease(fake.pool, lease, "failed", now, candidateOptIn)).resolves.toBe(true)
    expect(writer).toHaveBeenCalledOnce()
    expect(fake.calls.some(call => call.sql.includes('SET "terminalEventId"'))).toBe(false)
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it.each(["default", "locator-only"] as const)("keeps %s release from classifying eligible candidates", async mode => {
    const writer = candidateWriter()
    const fake = fixture({ graph, locator: emptyLocator })
    await expect(releaseTurnLease(fake.pool, lease, "failed", now, mode === "locator-only" ? optIn : undefined)).resolves.toBe(true)
    expect(writer).not.toHaveBeenCalled()
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("preserves the release and fresh witness when the graph is absent or mislinked", async () => {
    for (const item of [undefined, { ...graph, taskId: "foreign-root" }]) {
      const fake = fixture({ graph: item })
      await expect(releaseTurnLease(fake.pool, lease, "failed", now, optIn)).resolves.toBe(true)
      expect(fake.calls.some(call => call.sql.startsWith('SELECT graph."id"'))).toBe(true)
      expect(fake.calls.some(call => call.sql.includes("terminalWitnessXid8"))).toBe(false)
      expect([...fake.events.values()].some(event => event.type === ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE)).toBe(true)
      expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
    }
  })

  it("leaves an existing verified witness and its empty locator on the replay path", async () => {
    const writer = candidateWriter()
    const fake = fixture({ graph })
    const client = await fake.pool.connect()
    try {
      await client.query("BEGIN")
      const lock = await acquireRootTaskHistoryChronologyLock(client, lease.userId)
      await appendRootTaskHistoryChronologyWitness(client, { userId: lease.userId, sessionId: lease.sessionId,
        turnId: lease.turnId, rootTaskId: rootId, boundary: "root_terminal", boundaryEventId: terminal.id }, lock)
      await client.query("COMMIT")
    } finally { client.release() }
    const previous = [...fake.events]
    fake.calls.length = 0
    await expect(releaseTurnLease(fake.pool, lease, "failed", now, candidateOptIn)).resolves.toBe(true)
    expect([...fake.events]).toEqual(previous)
    expect(fake.calls.some(call => /INSERT INTO "agent_(events|outbox)"|SELECT graph\."id"|terminalWitnessXid8/.test(call.sql))).toBe(false)
    expect(writer).not.toHaveBeenCalled()
  })

  it("does not classify a missing terminal receipt or a persisted no-progress replay", async () => {
    const writer = candidateWriter()
    const missing = fixture({ rootRow: { ...root, status: "running", leaseOwner: lease.ownerId,
      leaseExpiresAt: lease.leaseExpiresAt, completedAt: null } })
    await expect(releaseTurnLease(missing.pool, lease, "failed", now, candidateOptIn)).resolves.toBe(true)
    expect(writer).not.toHaveBeenCalled()

    const terminalReplay = { ...terminal, idempotencyKey: `turn:${lease.turnId}:event:turn-failed:no_progress`,
      payload: { ...terminal.payload, errorCode: "no_progress" } }
    const replay = fixture({ parent: terminalReplay, turnUpdateRows: 0, noProgressReceipt: true })
    await expect(releaseTurnLease(replay.pool, lease, "failed", now, maintenanceOptIn)).resolves.toBe(true)
    expect(writer).not.toHaveBeenCalled()
    expect(prepareTerminalMock).not.toHaveBeenCalled()
    expect(replay.calls.some(call => call.sql.includes('INSERT INTO "agent_events"')
      || call.sql.includes('INSERT INTO "agent_outbox"'))).toBe(false)
    expect(replay.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("acknowledges only the exact committed provider-unknown terminal receipt", async () => {
    const rootRow = { ...root, failureReason: "provider_result_unknown" }
    const fake = fixture({ providerUnknown: true, parent: providerUnknownTurnEvent, rootRow, turnUpdateRows: 0 })
    const client = await fake.pool.connect()
    await client.query("BEGIN")
    const lock = await acquireRootTaskHistoryChronologyLock(client, lease.userId)
    await appendRootTaskHistoryChronologyWitness(client, { userId: lease.userId, sessionId: lease.sessionId,
      turnId: lease.turnId, rootTaskId: rootId, boundary: "root_terminal", boundaryEventId: providerUnknownTurnEvent.id }, lock)
    await client.query("COMMIT")
    fake.calls.length = 0

    await expect(releaseTurnLease(fake.pool, lease, "failed", now)).resolves.toBe(true)
    expect(fake.calls.some(call => call.sql.includes('UPDATE "agent_turns"'))).toBe(true)
    expect(fake.calls.some(call => call.sql.includes('INSERT INTO "agent_events"'))).toBe(false)
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it.each([
    ["duplicate failed Steps", { unknownStepCount: 2 }],
    ["foreign terminal owner", { unknownReceiptOwnerId: "another-owner" }],
  ] as const)("does not replay the provider-unknown lease for %s", async (_label, overrides) => {
    const rootRow = { ...root, failureReason: "provider_result_unknown" }
    const fake = fixture({ providerUnknown: true, parent: providerUnknownTurnEvent, rootRow, turnUpdateRows: 0, ...overrides })
    await expect(releaseTurnLease(fake.pool, lease, "failed", now)).resolves.toBe(false)
    expect(fake.calls.at(-1)?.sql).toBe("ROLLBACK")
  })

  it.each(["failed", "interrupted"] as const)("settles the admitted v3 fence before a %s release commits without a fresh witness", async status => {
    const fake = fixture({ rootRow: { ...root, status: "running" } })
    const maintain = vi.fn()
    const maintainWithoutFreshWitness = vi.fn(async () => {
      expect(fake.calls.some(call => call.sql.includes('UPDATE "agent_turns"'))).toBe(true)
      expect(fake.calls.some(call => call.sql === "COMMIT")).toBe(false)
    })
    prepareTerminalMock.mockResolvedValueOnce({ status: "prepared", maintain, maintainWithoutFreshWitness })
    await expect(releaseTurnLease(fake.pool, lease, status, now, explicitOptIn)).resolves.toBe(true)
    expect(maintainWithoutFreshWitness).toHaveBeenCalledExactlyOnceWith("unavailable")
    expect(maintain).not.toHaveBeenCalled()
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("rebinds an existing witness to v3 without writing a second receipt", async () => {
    const fake = fixture()
    const client = await fake.pool.connect()
    await client.query("BEGIN")
    const lock = await acquireRootTaskHistoryChronologyLock(client, lease.userId)
    const prior = await appendRootTaskHistoryChronologyWitness(client, { userId: lease.userId, sessionId: lease.sessionId,
      turnId: lease.turnId, rootTaskId: rootId, boundary: "root_terminal", boundaryEventId: terminal.id }, lock)
    await client.query("COMMIT")
    client.release()
    const previous = [...fake.events]
    const maintain = vi.fn(), maintainWithoutFreshWitness = vi.fn()
    prepareTerminalMock.mockResolvedValueOnce({ status: "prepared", maintain, maintainWithoutFreshWitness })

    await expect(releaseTurnLease(fake.pool, lease, "failed", now, explicitOptIn)).resolves.toBe(true)
    expect(maintainWithoutFreshWitness).toHaveBeenCalledExactlyOnceWith({ terminalEventId: terminal.id, ...prior })
    expect(maintain).not.toHaveBeenCalled()
    expect([...fake.events]).toEqual(previous)
  })

  it("does not acquire or run v3 maintenance on a release with a null Root or without an owned Turn", async () => {
    const nullRoot = fixture({ preReadRootTaskId: null, returnedRootTaskId: null })
    await expect(releaseTurnLease(nullRoot.pool, lease, "failed", now, explicitOptIn)).resolves.toBe(true)
    const unowned = fixture({ turnUpdateRows: 0 })
    await expect(releaseTurnLease(unowned.pool, lease, "interrupted", now, explicitOptIn)).resolves.toBe(false)
    expect(prepareTerminalMock).not.toHaveBeenCalled()
  })

  it("rolls back a newly written terminal state when the admitted v3 invalidation fails", async () => {
    const fake = fixture({ rootRow: { ...root, status: "running" } })
    const failure = new Error("fixture v3 generation CAS failure")
    const maintainWithoutFreshWitness = vi.fn(async () => { throw failure })
    prepareTerminalMock.mockResolvedValueOnce({ status: "prepared", maintain: vi.fn(), maintainWithoutFreshWitness })
    await expect(releaseTurnLease(fake.pool, lease, "failed", now, explicitOptIn)).rejects.toBe(failure)
    expect(maintainWithoutFreshWitness).toHaveBeenCalledExactlyOnceWith("unavailable")
    expect(fake.calls.at(-1)?.sql).toBe("ROLLBACK")
  })

  it("rolls back the release and new witness when the opted-in locator conflicts", async () => {
    const fake = fixture({ graph, locator: { terminalEventId: "different", terminalWitnessEventId: "witness", terminalWitnessXid8: "42" } })
    await expect(releaseTurnLease(fake.pool, lease, "failed", now, optIn)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.calls.some(call => call.sql.includes('INSERT INTO "agent_events"'))).toBe(true)
    expect(fake.calls.some(call => call.sql.includes('INSERT INTO "agent_outbox"'))).toBe(true)
    expect(fake.calls.some(call => call.sql.includes('SET "terminalEventId"'))).toBe(false)
    expect(fake.calls.at(-1)?.sql).toBe("ROLLBACK")
  })

  it.each(["incompatible", "storage"] as const)("rolls back the fresh release and witness on candidate %s", async failure => {
    const writer = candidateWriter()
    if (failure === "incompatible") writer.mockResolvedValue({ status: "incompatible", reason: "invalid_receipt" })
    else writer.mockRejectedValue(new Error("fixture_candidate_storage_failure"))
    const fake = fixture({ graph, locator: emptyLocator })
    const result = releaseTurnLease(fake.pool, lease, "failed", now, candidateOptIn)
    if (failure === "incompatible") await expect(result).rejects.toMatchObject({ code: "persistence_conflict" })
    else await expect(result).rejects.toThrow("fixture_candidate_storage_failure")
    expect(writer).toHaveBeenCalledOnce()
    expect(fake.calls.some(call => call.sql.includes('INSERT INTO "agent_events"'))).toBe(true)
    expect(fake.calls.some(call => call.sql.includes('INSERT INTO "agent_outbox"'))).toBe(true)
    expect(fake.calls.at(-1)?.sql).toBe("ROLLBACK")
  })

  it("releases the Turn but omits chronology when the root receipt is not terminal", async () => {
    const fake = fixture({ rootRow: { ...root, status: "running", leaseOwner: lease.ownerId, leaseExpiresAt: lease.leaseExpiresAt, completedAt: null } })
    await expect(releaseTurnLease(fake.pool, lease, "failed", now)).resolves.toBe(true)
    expect([...fake.events.values()].some(event => event.type === "agent.plan.root_task_history_chronology_witness")).toBe(false)
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("does not witness an interrupted release while the root receipt says failed", async () => {
    const fake = fixture({ parent: interrupted })
    await expect(releaseTurnLease(fake.pool, lease, "interrupted", now)).resolves.toBe(true)
    expect([...fake.events.values()].some(event => event.type === "agent.plan.root_task_history_chronology_witness")).toBe(false)
    expect(fake.calls.some(call => call.sql.includes('AND "type"=$4'))).toBe(false)
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("does not witness a failed release while the root receipt says interrupted", async () => {
    const fake = fixture({ rootRow: { ...root, status: "interrupted" } })
    await expect(releaseTurnLease(fake.pool, lease, "failed", now)).resolves.toBe(true)
    expect([...fake.events.values()].some(event => event.type === "agent.plan.root_task_history_chronology_witness")).toBe(false)
    expect(fake.calls.some(call => call.sql.includes('AND "type"=$4'))).toBe(false)
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })
})
