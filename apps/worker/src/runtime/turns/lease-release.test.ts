import { describe, expect, it, vi } from "vitest"
import { acquireRootTaskHistoryChronologyLock, appendRootTaskHistoryChronologyWitness,
  ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE } from "../context/root-task-history-chronology-witness.js"
import { taskGraphItemId } from "../subagents/task-graph-receipt-keys.js"
import { releaseTurnLease } from "./lease-release.js"
import type { LeasePool, TurnLease } from "./lease.js"

const now = new Date("2026-10-20T12:00:00Z")
const lease: TurnLease = { turnId: "turn-1", sessionId: "session-1", userId: "user-1", ownerId: "owner-1", leaseVersion: 4,
  leaseStartedAt: now, leaseExpiresAt: new Date("2026-10-20T12:01:00Z") }
const rootId = "root-1"
const optIn = { persistTerminalLocator: true } as const
const terminal = { id: "terminal-event", sessionId: lease.sessionId, turnId: lease.turnId, taskId: rootId, itemId: "final-1",
  sequence: "12", type: "turn.failed", actor: "orchestrator", correlationId: lease.turnId, causationId: "final-completed",
  idempotencyKey: `turn:${lease.turnId}:event:turn-failed:provider_error`, payload: { turnId: lease.turnId, taskId: rootId,
    errorCode: "provider_error", finalItemId: "final-1", final: { schemaVersion: "agent-harness.v2.final" } } }
const root = { id: rootId, rootTaskId: rootId, parentTaskId: null, role: "orchestrator", taskType: "root", status: "failed",
  leaseOwner: null, leaseExpiresAt: null, attemptCount: 1, completedAt: now, closedAt: null, nextAttemptAt: null, failureReason: "provider_error" }
const graph = { id: taskGraphItemId(rootId), sessionId: lease.sessionId, turnId: lease.turnId, taskId: rootId, type: "task_graph" }
const emptyLocator = { terminalEventId: null, terminalWitnessEventId: null, terminalWitnessXid8: null }

function fixture(input: { rootRow?: Record<string, unknown>; parent?: typeof terminal | typeof interrupted;
  graph?: typeof graph; locator?: Record<keyof typeof emptyLocator, string | null> } = {}) {
  const calls: Array<{ sql: string; values?: unknown[] }> = []
  const parent = input.parent ?? terminal
  const { id, ...parentFields } = parent
  const terminalOutbox = { id: `agent-outbox-${id}`, topic: "agent.events", aggregateId: parent.sessionId,
    idempotencyKey: `agent-event:${id}`, payload: { eventId: id, ...parentFields } }
  const events = new Map<string, Record<string, unknown>>([[parent.idempotencyKey, parent]])
  const outboxes = new Map<string, Record<string, unknown>>([[terminalOutbox.idempotencyKey, terminalOutbox]])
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
    if (sql.includes('UPDATE "agent_turns"')) return { rows: [{ rootTaskId: rootId }], rowCount: 1 }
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
      outboxes.set(String(idempotencyKey), { id, topic, aggregateId, idempotencyKey, payload: JSON.parse(String(payload)) })
      return { rows: [], rowCount: 1 }
    }
    return { rows: [], rowCount: 1 }
  }), release: vi.fn() }
  return { client, calls, events, outboxes, pool: { connect: vi.fn(async () => client) } as unknown as LeasePool }
}

const interrupted = { ...terminal, id: "interrupted-event", type: "turn.interrupted", itemId: null,
  idempotencyKey: `turn:${lease.turnId}:event:turn-interrupted`,
  payload: { turnId: lease.turnId, taskId: rootId, errorCode: "provider_error" } }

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
    await expect(releaseTurnLease(fake.pool, lease, "failed", now, optIn)).resolves.toBe(true)
    expect([...fake.events]).toEqual(previous)
    expect(fake.calls.some(call => /INSERT INTO "agent_(events|outbox)"|SELECT graph\."id"|terminalWitnessXid8/.test(call.sql))).toBe(false)
  })

  it("rolls back the release and new witness when the opted-in locator conflicts", async () => {
    const fake = fixture({ graph, locator: { terminalEventId: "different", terminalWitnessEventId: "witness", terminalWitnessXid8: "42" } })
    await expect(releaseTurnLease(fake.pool, lease, "failed", now, optIn)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.calls.some(call => call.sql.includes('INSERT INTO "agent_events"'))).toBe(true)
    expect(fake.calls.some(call => call.sql.includes('INSERT INTO "agent_outbox"'))).toBe(true)
    expect(fake.calls.some(call => call.sql.includes('SET "terminalEventId"'))).toBe(false)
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
