import { beforeEach, describe, expect, it, vi } from "vitest"

import type { LeasePool } from "./lease.js"
import { dispatchPendingTurnOutbox } from "./recovery-scanner-delivery.js"
import { TURN_DISPATCH_LINEAGE_ERROR, turnJobId } from "./recovery-scanner-common.js"
import { classifyActiveReviewedFillDispatch, hasActiveReviewedFillOrigin } from "./active-reviewed-fill-dispatch-delivery.js"

vi.mock("./active-reviewed-fill-dispatch-delivery.js", () => ({
  classifyActiveReviewedFillDispatch: vi.fn(), hasActiveReviewedFillOrigin: vi.fn(),
}))
beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(classifyActiveReviewedFillDispatch).mockResolvedValue("ordinary")
  vi.mocked(hasActiveReviewedFillOrigin).mockResolvedValue(false)
})

function privateDeliveryFixture(privateKey: string, staleMutation?: "attemptCount" | "payload" | "publish" | "commitRollback" | "rollbackFailure") {
  const calls: Array<[string, unknown[]?]> = []
  const payload = { turnId: "turn-private", sessionId: "session-private", ownerId: "recovery-worker" }
  let outbox = { id: "dispatch-private", aggregateId: payload.sessionId, payload, attemptCount: 8,
    idempotencyKey: `turn-dispatch:${payload.turnId}`, publishedAt: null as Date | null, lastError: null as string | null }
  let mutated = false
  let commits = 0
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql === "COMMIT") return { rows: [], rowCount: 0, command: ++commits === 2 && staleMutation === "commitRollback" ? "ROLLBACK" : "COMMIT" }
      if (sql === "ROLLBACK") return { rows: [], rowCount: 0, command: staleMutation === "rollbackFailure" ? "UNKNOWN" : "ROLLBACK" }
      calls.push([sql, params])
      if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql)) return { rows: [], rowCount: 0 }
      if (sql.includes('SELECT dispatch."id", dispatch."aggregateId"')) {
        const selected = { ...outbox, payload: { ...outbox.payload } }
        if (staleMutation && staleMutation !== "publish" && staleMutation !== "commitRollback" && staleMutation !== "rollbackFailure" && !mutated) {
          mutated = true
          outbox = staleMutation === "attemptCount" ? { ...outbox, attemptCount: 9 }
            : { ...outbox, payload: { ...outbox.payload, ownerId: "replacement-worker" } }
        }
        return { rows: [selected], rowCount: 1 }
      }
      if (sql.includes('SELECT session."id"')) return { rows: [{ id: payload.sessionId }], rowCount: 1 }
      if (sql.startsWith('SELECT dispatch."id" FROM "agent_outbox" AS dispatch')) {
        const matches = params?.[0] === outbox.id && params[1] === outbox.aggregateId && params[2] === "agent.turn.dispatch"
          && params[3] === outbox.idempotencyKey && params[4] === outbox.attemptCount
          && params[5] === JSON.stringify(outbox.payload) && outbox.publishedAt === null
        return matches ? { rows: [{ id: outbox.id }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (sql.includes('FROM "agent_turns" AS turn')) return { rows: [{ id: payload.turnId, source: "user", executionMode: null }], rowCount: 1 }
      if (sql.startsWith('UPDATE "agent_outbox"') && sql.includes('RETURNING "id"')) {
        if (staleMutation === "publish") throw new Error("publish acknowledgement failed")
        const matches = params?.[0] === outbox.id && params[1] === outbox.aggregateId && params[2] === "agent.turn.dispatch"
          && params[3] === outbox.idempotencyKey && params[4] === outbox.attemptCount
          && params[5] === JSON.stringify(outbox.payload) && outbox.publishedAt === null
        if (!matches) return { rows: [], rowCount: 0 }
        outbox = { ...outbox, publishedAt: new Date("2026-12-03T12:00:00Z"), attemptCount: outbox.attemptCount + 1, lastError: null }
        return { rows: [{ id: outbox.id }], rowCount: 1 }
      }
      if (sql.startsWith('UPDATE "agent_outbox" AS dispatch')) {
        const matches = params?.[0] === outbox.id && params[3] === outbox.aggregateId && params[4] === "agent.turn.dispatch"
          && params[5] === outbox.idempotencyKey && params[6] === outbox.attemptCount
          && params[7] === JSON.stringify(outbox.payload) && outbox.publishedAt === null
        const isPrivate = params?.[8] === payload.turnId && privateKey === `reviewed-fill-terminal-only-recovery:${payload.turnId}`
          || params?.[8] === payload.turnId && privateKey === `reviewed-fill-terminal-only:${payload.turnId}`
        if (!matches || isPrivate) return { rows: [], rowCount: 0 }
        outbox = { ...outbox, attemptCount: outbox.attemptCount + 1, lastError: String(params?.[1]) }
        return { rows: [], rowCount: 1 }
      }
      return { rows: [], rowCount: 1 }
    }),
    release: vi.fn(),
  }
  const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool
  return { calls, client, pool, get outbox() { return outbox } }
}

describe("recovery scanner queue delivery", () => {
  it("keeps an active private rejection on the same job ID and publishes one acknowledgement on retry", async () => {
    const fake = privateDeliveryFixture("")
    const queue = { add: vi.fn().mockRejectedValueOnce(new Error("unknown queue result")).mockResolvedValueOnce(undefined) }
    vi.mocked(classifyActiveReviewedFillDispatch).mockResolvedValue("private")
    await expect(dispatchPendingTurnOutbox(fake.pool, queue, 1, { activeReviewedFill: true })).rejects.toThrow("turn_dispatch_delivery_uncertain")
    expect(fake.outbox).toMatchObject({ attemptCount: 8, publishedAt: null, lastError: null })
    expect(fake.calls.some(([sql]) => sql.startsWith('UPDATE "agent_outbox" AS dispatch'))).toBe(false)
    await expect(dispatchPendingTurnOutbox(fake.pool, queue, 1, { activeReviewedFill: true })).resolves.toBe(1)
    expect(queue.add.mock.calls.map(call => call[2]?.jobId)).toEqual([turnJobId("turn-private", 8), turnJobId("turn-private", 8)])
    expect(fake.outbox).toMatchObject({ attemptCount: 9, lastError: null })
    expect(vi.mocked(classifyActiveReviewedFillDispatch).mock.calls[0]?.[1].enabled).toBe(true)
  })

  it("does not alter an active private generation after an unconfirmed publish", async () => {
    const fake = privateDeliveryFixture("", "publish")
    const queue = { add: vi.fn().mockResolvedValue(undefined) }
    vi.mocked(classifyActiveReviewedFillDispatch).mockResolvedValue("private")
    await expect(dispatchPendingTurnOutbox(fake.pool, queue, 1, { activeReviewedFill: true })).rejects.toThrow("turn_dispatch_delivery_uncertain")
    expect(fake.outbox).toMatchObject({ attemptCount: 8, publishedAt: null, lastError: null })
    expect(fake.calls.some(([sql]) => sql.startsWith('UPDATE "agent_outbox" AS dispatch'))).toBe(false)
  })

  it("rejects an unconfirmed commit result and discards its connection", async () => {
    const fake = privateDeliveryFixture("", "commitRollback")
    const queue = { add: vi.fn().mockResolvedValue(undefined) }
    vi.mocked(classifyActiveReviewedFillDispatch).mockResolvedValue("private")
    await expect(dispatchPendingTurnOutbox(fake.pool, queue, 1, { activeReviewedFill: true })).rejects.toThrow("turn_dispatch_delivery_uncertain")
    expect(fake.client.release).toHaveBeenLastCalledWith(true)
    expect(fake.calls.some(([sql]) => sql.startsWith('UPDATE "agent_outbox" AS dispatch'))).toBe(false)
  })

  it("stops and discards the connection when a private enqueue rollback is unconfirmed", async () => {
    const fake = privateDeliveryFixture("", "rollbackFailure")
    const queue = { add: vi.fn().mockRejectedValue(new Error("unknown queue result")) }
    vi.mocked(classifyActiveReviewedFillDispatch).mockResolvedValue("private")
    await expect(dispatchPendingTurnOutbox(fake.pool, queue, 1, { activeReviewedFill: true })).rejects.toThrow("turn_dispatch_delivery_uncertain")
    expect(fake.client.release).toHaveBeenLastCalledWith(true)
    expect(fake.outbox).toMatchObject({ attemptCount: 8, publishedAt: null, lastError: null })
  })

  it("does not enqueue a blocked private row and does not opt in by default", async () => {
    const fake = privateDeliveryFixture("")
    const queue = { add: vi.fn() }
    vi.mocked(classifyActiveReviewedFillDispatch).mockResolvedValue("blocked")
    await expect(dispatchPendingTurnOutbox(fake.pool, queue, 1)).resolves.toBe(0)
    expect(queue.add).not.toHaveBeenCalled()
    expect(vi.mocked(classifyActiveReviewedFillDispatch).mock.calls[0]?.[1].enabled).toBe(false)
    expect(fake.outbox).toMatchObject({ attemptCount: 8, publishedAt: null, lastError: null })
  })

  it("does not mutate an ordinary failure when capture wins the Session fence", async () => {
    const fake = privateDeliveryFixture("")
    const failure = new Error("queue failure")
    const queue = { add: vi.fn().mockRejectedValue(failure) }
    vi.mocked(hasActiveReviewedFillOrigin).mockResolvedValue(true)
    await expect(dispatchPendingTurnOutbox(fake.pool, queue)).rejects.toBe(failure)
    expect(fake.outbox).toMatchObject({ attemptCount: 8, publishedAt: null, lastError: null })
    expect(fake.calls.some(([sql]) => sql.startsWith('UPDATE "agent_outbox" AS dispatch'))).toBe(false)
    expect(fake.calls.filter(([sql]) => sql.includes('SELECT session."id"'))).toHaveLength(2)
  })

  it("keeps the existing ordinary failed-add attempt and error behavior", async () => {
    const fake = privateDeliveryFixture("")
    const failure = new Error("queue failure")
    await expect(dispatchPendingTurnOutbox(fake.pool, { add: vi.fn().mockRejectedValue(failure) })).rejects.toBe(failure)
    expect(fake.outbox).toMatchObject({ attemptCount: 9, publishedAt: null, lastError: "queue_add_failed" })
  })

  it("does not poison a malformed payload belonging to a captured origin", async () => {
    const payload = { turnId: "turn-1", ownerId: "old-worker" }
    const row = { id: "dispatch-1", aggregateId: "session-1", idempotencyKey: "turn-dispatch:turn-1", payload,
      attemptCount: 4, lastError: null, publishedAt: null }
    const client = { query: vi.fn(async (sql: string) => {
      if (sql === "COMMIT") return { rows: [], rowCount: 0, command: "COMMIT" }
      if (sql.includes('SELECT dispatch."id", dispatch."aggregateId"')) return { rows: [row], rowCount: 1 }
      if (sql.includes('SELECT session."id"')) return { rows: [{ id: row.aggregateId }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    }), release: vi.fn() }
    const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool
    vi.mocked(hasActiveReviewedFillOrigin).mockResolvedValue(true)
    await expect(dispatchPendingTurnOutbox(pool, { add: vi.fn() })).resolves.toBe(0)
    expect(client.query.mock.calls.some(([sql]) => /^(UPDATE|INSERT)/.test(sql))).toBe(false)
  })

  it("never quarantines a malformed reserved owner even if the owner is oversized", async () => {
    const row = { id: "dispatch-1", aggregateId: "session-1", idempotencyKey: "turn-dispatch:turn-1",
      payload: { turnId: "turn-1", ownerId: "active-reviewed-fill-recovery:" + "x".repeat(300) },
      attemptCount: 4, lastError: null, publishedAt: null }
    const client = { query: vi.fn(async (sql: string) => sql.includes('SELECT dispatch."id", dispatch."aggregateId"')
      ? { rows: [row], rowCount: 1 } : { rows: [], rowCount: 0 }), release: vi.fn() }
    const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool
    await expect(dispatchPendingTurnOutbox(pool, { add: vi.fn() })).resolves.toBe(0)
    expect(client.query.mock.calls.some(([sql]) => /^(UPDATE|INSERT)/.test(sql))).toBe(false)
  })

  it("retains ordinary malformed-row quarantine when its Turn cannot be derived and no private origin exists", async () => {
    const row = { id: "dispatch-1", aggregateId: "session-1", idempotencyKey: "malformed-key",
      payload: { unrelated: true }, attemptCount: 0, lastError: null, publishedAt: null }
    const client = { query: vi.fn(async (sql: string) => {
      if (sql.includes('SELECT dispatch."id", dispatch."aggregateId"')) return { rows: [row], rowCount: 1 }
      if (sql.includes('SELECT session."id"')) return { rows: [{ id: row.aggregateId }], rowCount: 1 }
      if (sql.startsWith('UPDATE "agent_outbox" AS dispatch')) return { rows: [{ id: row.id }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    }), release: vi.fn() }
    const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool
    await expect(dispatchPendingTurnOutbox(pool, { add: vi.fn() })).resolves.toBe(0)
    expect(vi.mocked(hasActiveReviewedFillOrigin).mock.calls[0]?.[2]).toBe("")
    expect(client.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(true)
  })

  it.each([true, false])("checks both malformed Turn coordinates before deciding quarantine: active=%s", async active => {
    const row = { id: "dispatch-1", aggregateId: "session-1", idempotencyKey: "turn-dispatch:turn-key",
      payload: { turnId: "turn-payload", ownerId: "ordinary" }, attemptCount: 0, lastError: null, publishedAt: null }
    const client = { query: vi.fn(async (sql: string) => {
      if (sql.includes('SELECT dispatch."id", dispatch."aggregateId"')) return { rows: [row], rowCount: 1 }
      if (sql.includes('SELECT session."id"')) return { rows: [{ id: row.aggregateId }], rowCount: 1 }
      if (sql.startsWith('UPDATE "agent_outbox" AS dispatch')) return { rows: [{ id: row.id }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    }), release: vi.fn() }
    const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool
    vi.mocked(hasActiveReviewedFillOrigin).mockResolvedValueOnce(false).mockResolvedValueOnce(active)
    await expect(dispatchPendingTurnOutbox(pool, { add: vi.fn() })).resolves.toBe(0)
    expect(vi.mocked(hasActiveReviewedFillOrigin).mock.calls.map(call => call[2])).toEqual(["turn-key", "turn-payload"])
    expect(client.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(!active)
  })

  it("continues to a separate ordinary row after a blocked private row", async () => {
    const first = { id: "dispatch-a", aggregateId: "session-1", idempotencyKey: "turn-dispatch:turn-a", attemptCount: 1,
      payload: { turnId: "turn-a", sessionId: "session-1", ownerId: "a" }, lastError: null, publishedAt: null }
    const second = { ...first, id: "dispatch-b", idempotencyKey: "turn-dispatch:turn-b", payload: { ...first.payload, turnId: "turn-b" } }
    const client = { query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql === "COMMIT") return { rows: [], rowCount: 0, command: "COMMIT" }
      if (sql.includes('SELECT dispatch."id", dispatch."aggregateId"')) return { rows: [first, second], rowCount: 2 }
      if (sql.includes('SELECT session."id"')) return { rows: [{ id: first.aggregateId }], rowCount: 1 }
      if (sql.startsWith('SELECT dispatch."id" FROM "agent_outbox"')) return { rows: [{ id: params?.[0] }], rowCount: 1 }
      if (sql.includes('FROM "agent_turns" AS turn')) return { rows: [{ id: params?.[0], source: "user", executionMode: "canonical_task_graph" }], rowCount: 1 }
      if (sql.includes('SET "publishedAt" = CURRENT_TIMESTAMP')) return { rows: [{ id: params?.[0] }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    }), release: vi.fn() }
    const queue = { add: vi.fn().mockResolvedValue(undefined) }
    vi.mocked(classifyActiveReviewedFillDispatch).mockResolvedValueOnce("blocked").mockResolvedValueOnce("ordinary")
    await expect(dispatchPendingTurnOutbox({ connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool, queue)).resolves.toBe(1)
    expect(queue.add).toHaveBeenCalledOnce()
    expect(queue.add).toHaveBeenCalledWith("turn", second.payload, { jobId: turnJobId("turn-b", 1), attempts: 5 })
  })
  it("delivers an unrelated row before surfacing a private enqueue uncertainty", async () => {
    const first = { id: "dispatch-a", aggregateId: "session-1", idempotencyKey: "turn-dispatch:turn-a", attemptCount: 1,
      payload: { turnId: "turn-a", sessionId: "session-1", ownerId: "a" }, lastError: null, publishedAt: null }
    const second = { ...first, id: "dispatch-b", idempotencyKey: "turn-dispatch:turn-b", payload: { ...first.payload, turnId: "turn-b" } }
    const updates: unknown[] = []
    const client = { query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0, command: sql }
      if (sql.includes('SELECT dispatch."id", dispatch."aggregateId"')) return { rows: [first, second], rowCount: 2 }
      if (sql.includes('SELECT session."id"')) return { rows: [{ id: first.aggregateId }], rowCount: 1 }
      if (sql.startsWith('SELECT dispatch."id" FROM "agent_outbox"')) return { rows: [{ id: params?.[0] }], rowCount: 1 }
      if (sql.includes('FROM "agent_turns" AS turn')) return { rows: [{ id: params?.[0], source: "user", executionMode: "canonical_task_graph" }], rowCount: 1 }
      if (sql.includes('SET "publishedAt" = CURRENT_TIMESTAMP')) { updates.push(params?.[0]); return { rows: [{ id: params?.[0] }], rowCount: 1 } }
      return { rows: [], rowCount: 0 }
    }), release: vi.fn() }
    const queue = { add: vi.fn().mockRejectedValueOnce(new Error("unknown queue result")).mockResolvedValueOnce(undefined) }
    vi.mocked(classifyActiveReviewedFillDispatch).mockResolvedValueOnce("private").mockResolvedValueOnce("ordinary")
    await expect(dispatchPendingTurnOutbox({ connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool, queue, 2,
      { activeReviewedFill: true })).rejects.toThrow("turn_dispatch_delivery_uncertain")
    expect(queue.add.mock.calls.map(call => call[2]?.jobId)).toEqual([turnJobId("turn-a", 1), turnJobId("turn-b", 1)])
    expect(updates).toEqual(["dispatch-b"])
  })
  it("delivers an unrelated row before surfacing a private commit uncertainty", async () => {
    const first = { id: "dispatch-a", aggregateId: "session-1", idempotencyKey: "turn-dispatch:turn-a", attemptCount: 1,
      payload: { turnId: "turn-a", sessionId: "session-1", ownerId: "a" }, lastError: null, publishedAt: null }
    const second = { ...first, id: "dispatch-b", idempotencyKey: "turn-dispatch:turn-b", payload: { ...first.payload, turnId: "turn-b" } }
    const updates: unknown[] = []
    let commits = 0
    const client = { query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql === "COMMIT") return { rows: [], rowCount: 0, command: ++commits === 2 ? "ROLLBACK" : "COMMIT" }
      if (sql === "ROLLBACK") return { rows: [], rowCount: 0, command: "ROLLBACK" }
      if (sql.includes('SELECT dispatch."id", dispatch."aggregateId"')) return { rows: [first, second], rowCount: 2 }
      if (sql.includes('SELECT session."id"')) return { rows: [{ id: first.aggregateId }], rowCount: 1 }
      if (sql.startsWith('SELECT dispatch."id" FROM "agent_outbox"')) return { rows: [{ id: params?.[0] }], rowCount: 1 }
      if (sql.includes('FROM "agent_turns" AS turn')) return { rows: [{ id: params?.[0], source: "user", executionMode: "canonical_task_graph" }], rowCount: 1 }
      if (sql.includes('SET "publishedAt" = CURRENT_TIMESTAMP')) { updates.push(params?.[0]); return { rows: [{ id: params?.[0] }], rowCount: 1 } }
      return { rows: [], rowCount: 0 }
    }), release: vi.fn() }
    const queue = { add: vi.fn().mockResolvedValue(undefined) }
    vi.mocked(classifyActiveReviewedFillDispatch).mockResolvedValueOnce("private").mockResolvedValueOnce("ordinary")
    await expect(dispatchPendingTurnOutbox({ connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool, queue, 2,
      { activeReviewedFill: true })).rejects.toThrow("turn_dispatch_delivery_uncertain")
    expect(queue.add.mock.calls.map(call => call[2]?.jobId)).toEqual([turnJobId("turn-a", 1), turnJobId("turn-b", 1)])
    expect(updates).toEqual(["dispatch-a", "dispatch-b"])
    expect(client.release).toHaveBeenCalledWith(true)
  })
  it("enqueues a validated row under its generation ID before marking it published", async () => {
    const calls: Array<[string, unknown[]?]> = []
    const payload = { turnId: "turn-1", sessionId: "session-1", ownerId: "owner-1" }
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql === "COMMIT") return { rows: [], rowCount: 0, command: "COMMIT" }
        calls.push([sql, params])
        if (sql.includes('SELECT dispatch."id", dispatch."aggregateId"')) {
          return { rows: [{ id: "outbox-1", aggregateId: "session-1", payload, attemptCount: 2, idempotencyKey: "turn-dispatch:turn-1" }], rowCount: 1 }
        }
        if (sql.includes('SELECT session."id"')) return { rows: [{ id: "session-1" }], rowCount: 1 }
        if (sql.includes('SELECT dispatch."id" FROM "agent_outbox"')) return { rows: [{ id: "outbox-1" }], rowCount: 1 }
        if (sql.includes('FROM "agent_turns" AS turn')) return { rows: [{ id: "turn-1", source: "user", executionMode: null }], rowCount: 1 }
        if (sql.includes('SET "publishedAt" = CURRENT_TIMESTAMP')) return { rows: [{ id: "outbox-1" }], rowCount: 1 }
        return { rows: [], rowCount: 1 }
      }),
      release: vi.fn(),
    }
    const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool
    const queue = { add: vi.fn().mockResolvedValue(undefined) }

    await expect(dispatchPendingTurnOutbox(pool, queue)).resolves.toBe(1)

    expect(queue.add).toHaveBeenCalledWith("turn", payload, { jobId: turnJobId("turn-1", 2), attempts: 5 })
    const publishIndex = calls.findIndex(([sql]) => sql.includes('SET "publishedAt" = CURRENT_TIMESTAMP'))
    const lineageIndex = calls.findIndex(([sql]) => sql.includes('FROM "agent_turns" AS turn'))
    expect(calls[lineageIndex]?.[0]).toContain('turn."executionMode"')
    expect(lineageIndex).toBeGreaterThanOrEqual(0)
    expect(publishIndex).toBeGreaterThan(lineageIndex)
    expect(client.release).toHaveBeenCalledTimes(2)
  })

  it("does not let older safely held automation rows starve a later canonical dispatch", async () => {
    const heldRows = [
      { id: "unresolved-dispatch", aggregateId: "session-1", payload: { turnId: "turn-unresolved", sessionId: "session-1", ownerId: "agent-run:turn-unresolved" }, attemptCount: 0, publishedAt: null as Date | null },
      { id: "legacy-dispatch", aggregateId: "session-1", payload: { turnId: "turn-legacy", sessionId: "session-1", ownerId: "agent-run:turn-legacy" }, attemptCount: 0, publishedAt: null as Date | null },
    ]
    const canonical = { id: "canonical-dispatch", aggregateId: "session-1", payload: { turnId: "turn-canonical", sessionId: "session-1", ownerId: "agent-run:turn-canonical" }, attemptCount: 0, publishedAt: null as Date | null }
    const rows = [...heldRows, canonical]
    const calls: Array<[string, unknown[]?]> = []
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql === "COMMIT") return { rows: [], rowCount: 0, command: "COMMIT" }
        calls.push([sql, params])
        if (sql.includes('SELECT dispatch."id", dispatch."aggregateId"')) {
          // The SQL predicate removes only exact automation lineage pinned null/legacy.
          return { rows: [canonical], rowCount: 1 }
        }
        if (sql.includes('SELECT session."id"')) return { rows: [{ id: "session-1" }], rowCount: 1 }
        if (sql.includes('SELECT dispatch."id" FROM "agent_outbox"')) {
          return params?.[0] === canonical.id ? { rows: [{ id: canonical.id }], rowCount: 1 } : { rows: [], rowCount: 0 }
        }
        if (sql.includes('FROM "agent_turns" AS turn')) {
          return { rows: [{ id: "turn-canonical", source: "automation", executionMode: "canonical_task_graph" }], rowCount: 1 }
        }
        if (sql.includes('SET "publishedAt" = CURRENT_TIMESTAMP')) {
          const row = rows.find(candidate => candidate.id === params?.[0])
          if (row) {
            row.publishedAt = new Date("2026-10-19T09:00:00Z")
            row.attemptCount += 1
          }
          return { rows: row ? [{ id: row.id }] : [], rowCount: row ? 1 : 0 }
        }
        return { rows: [], rowCount: 1 }
      }),
      release: vi.fn(),
    }
    const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool
    const queue = { add: vi.fn().mockResolvedValue(undefined) }

    await expect(dispatchPendingTurnOutbox(pool, queue, 1)).resolves.toBe(1)

    const select = calls.find(([sql]) => sql.includes('SELECT dispatch."id", dispatch."aggregateId"'))?.[0] ?? ""
    expect(select).toContain('heldTurn."id" = dispatch."payload"->>\'turnId\'')
    expect(select).toContain('heldTurn."sessionId" = dispatch."payload"->>\'sessionId\'')
    expect(select).toContain('heldSession."id" = dispatch."aggregateId"')
    expect(select).toContain('heldSession."userId" = heldTurn."userId"')
    expect(select).toContain('heldTurn."source" = \'automation\'')
    expect(select).toContain('heldTurn."executionMode" IS NULL')
    expect(select).toContain('heldTurn."executionMode" = \'legacy_pipeline_adapter\'')
    expect(queue.add).toHaveBeenCalledWith("turn", canonical.payload, { jobId: turnJobId("turn-canonical", 0), attempts: 5 })
    expect(heldRows.map(row => row.publishedAt)).toEqual([null, null])
    expect(canonical.publishedAt).toEqual(new Date("2026-10-19T09:00:00Z"))
  })

  it("keeps malformed lineage eligible for quarantine instead of treating it as safely held", async () => {
    const malformed = { id: "mismatched-dispatch", aggregateId: "session-1", payload: { turnId: "turn-1", sessionId: "other-session", ownerId: "agent-run:turn-1" }, attemptCount: 0 }
    const calls: Array<[string, unknown[]?]> = []
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql === "COMMIT") return { rows: [], rowCount: 0, command: "COMMIT" }
        calls.push([sql, params])
        if (sql.includes('SELECT dispatch."id", dispatch."aggregateId"')) return { rows: [malformed], rowCount: 1 }
        if (sql.includes('SELECT session."id"')) return { rows: [{ id: "session-1" }], rowCount: 1 }
        if (sql.includes('SELECT dispatch."id" FROM "agent_outbox"')) return { rows: [{ id: malformed.id }], rowCount: 1 }
        return { rows: [], rowCount: 1 }
      }),
      release: vi.fn(),
    }
    const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool
    const queue = { add: vi.fn().mockResolvedValue(undefined) }

    await expect(dispatchPendingTurnOutbox(pool, queue, 1)).resolves.toBe(0)

    const select = calls.find(([sql]) => sql.includes('SELECT dispatch."id", dispatch."aggregateId"'))?.[0] ?? ""
    expect(select).toContain('heldTurn."sessionId" = dispatch."payload"->>\'sessionId\'')
    expect(calls).toContainEqual([
      expect.stringContaining('SET "attemptCount" = "attemptCount" + 1, "lastError" = $2'),
      [malformed.id, TURN_DISPATCH_LINEAGE_ERROR],
    ])
    expect(queue.add).not.toHaveBeenCalled()
  })

  it.each([null, "legacy_pipeline_adapter", "malformed"] as const)(
    "keeps an automation Turn with mode %s out of the canonical queue",
    async executionMode => {
      const client = {
        query: vi.fn(async (sql: string) => {
          if (sql === "COMMIT") return { rows: [], rowCount: 0, command: "COMMIT" }
          if (sql.includes('SELECT dispatch."id", dispatch."aggregateId"')) {
            return { rows: [{ id: "outbox-1", aggregateId: "session-1", payload: { turnId: "turn-1", sessionId: "session-1", ownerId: "agent-run:turn-1" }, attemptCount: 0 }], rowCount: 1 }
          }
          if (sql.includes('SELECT session."id"')) return { rows: [{ id: "session-1" }], rowCount: 1 }
          if (sql.includes('SELECT dispatch."id" FROM "agent_outbox"')) return { rows: [{ id: "outbox-1" }], rowCount: 1 }
          if (sql.includes('FROM "agent_turns" AS turn')) return { rows: [{ id: "turn-1", source: "automation", executionMode }], rowCount: 1 }
          return { rows: [], rowCount: 1 }
        }),
        release: vi.fn(),
      }
      const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool
      const queue = { add: vi.fn().mockResolvedValue(undefined) }

      await expect(dispatchPendingTurnOutbox(pool, queue)).resolves.toBe(0)

      expect(queue.add).not.toHaveBeenCalled()
      expect(client.query.mock.calls.some(([sql]) => String(sql).includes('SET "publishedAt" = CURRENT_TIMESTAMP'))).toBe(false)
    },
  )

  it("delivers a canonical-pinned automation Turn", async () => {
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql === "COMMIT") return { rows: [], rowCount: 0, command: "COMMIT" }
        if (sql.includes('SELECT dispatch."id", dispatch."aggregateId"')) {
          return { rows: [{ id: "outbox-1", aggregateId: "session-1", payload: { turnId: "turn-1", sessionId: "session-1", ownerId: "agent-run:turn-1" }, attemptCount: 0, idempotencyKey: "turn-dispatch:turn-1" }], rowCount: 1 }
        }
        if (sql.includes('SELECT session."id"')) return { rows: [{ id: "session-1" }], rowCount: 1 }
        if (sql.includes('SELECT dispatch."id" FROM "agent_outbox"')) return { rows: [{ id: "outbox-1" }], rowCount: 1 }
        if (sql.includes('FROM "agent_turns" AS turn')) return { rows: [{ id: "turn-1", source: "automation", executionMode: "canonical_task_graph" }], rowCount: 1 }
        if (sql.includes('SET "publishedAt" = CURRENT_TIMESTAMP')) return { rows: [{ id: "outbox-1" }], rowCount: 1 }
        return { rows: [], rowCount: 1 }
      }),
      release: vi.fn(),
    }
    const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool
    const queue = { add: vi.fn().mockResolvedValue(undefined) }

    await expect(dispatchPendingTurnOutbox(pool, queue)).resolves.toBe(1)

    expect(queue.add).toHaveBeenCalledOnce()
  })

  it.each(["reviewed-fill-terminal-only:turn-private", "reviewed-fill-terminal-only-recovery:turn-private"])(
    "retries a private dispatch failure at its same generation when reserved key %s exists",
    async privateKey => {
      const fake = privateDeliveryFixture(privateKey)
      const failure = new Error("queue rejected")
      const queue = { add: vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(undefined) }

      await expect(dispatchPendingTurnOutbox(fake.pool, queue)).rejects.toBe(failure)

      expect(fake.outbox).toMatchObject({ attemptCount: 8, publishedAt: null, lastError: null })
      const guardedError = fake.calls.find(([sql]) => sql.startsWith('UPDATE "agent_outbox" AS dispatch'))
      expect(guardedError?.[0]).toContain('private_receipt."idempotencyKey" IN')
      expect(guardedError?.[0]).not.toContain('private_receipt."topic"')
      expect(guardedError?.[1]?.[8]).toBe("turn-private")

      await expect(dispatchPendingTurnOutbox(fake.pool, queue)).resolves.toBe(1)

      expect(queue.add.mock.calls).toEqual([
        ["turn", { turnId: "turn-private", sessionId: "session-private", ownerId: "recovery-worker" },
          { jobId: turnJobId("turn-private", 8), attempts: 5 }],
        ["turn", { turnId: "turn-private", sessionId: "session-private", ownerId: "recovery-worker" },
          { jobId: turnJobId("turn-private", 8), attempts: 5 }],
      ])
      expect(fake.outbox).toMatchObject({ attemptCount: 9, publishedAt: new Date("2026-12-03T12:00:00Z"), lastError: null })
    },
  )

  it.each(["attemptCount", "payload"] as const)("skips a stale $field selection before queue.add or acknowledgement", async field => {
    const fake = privateDeliveryFixture(`reviewed-fill-terminal-only-recovery:turn-private`, field)
    const queue = { add: vi.fn().mockResolvedValue(undefined) }

    await expect(dispatchPendingTurnOutbox(fake.pool, queue)).resolves.toBe(0)

    const pending = fake.calls.find(([sql]) => sql.startsWith('SELECT dispatch."id" FROM "agent_outbox" AS dispatch'))
    expect(pending?.[0]).toContain('dispatch."attemptCount" = $5')
    expect(pending?.[0]).toContain('dispatch."payload" = $6::jsonb')
    expect(queue.add).not.toHaveBeenCalled()
    expect(fake.calls.some(([sql]) => sql.includes('SET "publishedAt" = CURRENT_TIMESTAMP'))).toBe(false)
    expect(fake.outbox.publishedAt).toBeNull()
  })
})
