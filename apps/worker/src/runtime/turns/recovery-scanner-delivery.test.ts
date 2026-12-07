import { describe, expect, it, vi } from "vitest"

import type { LeasePool } from "./lease.js"
import { dispatchPendingTurnOutbox } from "./recovery-scanner-delivery.js"
import { TURN_DISPATCH_LINEAGE_ERROR, turnJobId } from "./recovery-scanner-common.js"

type TestRow = { id: string; aggregateId: string; userId: string; topic?: string; payload: unknown; attemptCount: number; publishedAt?: Date | null; lastError?: string | null }
type TestTurn = { id: string; source: string; executionMode: string | null }

function makeHarness(input: {
  rows: TestRow[]
  candidates?: TestRow[]
  capability?: boolean
  sessionExists?: boolean
  turn?: TestTurn | null
}) {
  const calls: Array<[string, unknown[]?]> = []
  const rows = input.rows
  const candidates = input.candidates ?? rows
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push([sql, params])
      if (sql.includes("has_function_privilege")) return { rows: [{ enabled: input.capability === true }], rowCount: 1 }
      if (sql.includes("agent_turn_dispatch_private_source_page_v1($1)")) {
        const page = candidates.filter(candidate => candidate.topic === "agent.turn.dispatch")
          .slice(0, Math.max(0, Number(params?.[0]) || 0)).map(({ id, aggregateId, userId }) => ({ id, aggregateId, userId }))
        return { rows: page, rowCount: page.length }
      }
      if (sql.includes('ORDER BY dispatch."createdAt" ASC')) {
        const page = sql.includes('SELECT dispatch."id", dispatch."aggregateId", session."userId"')
          ? candidates.filter(candidate => candidate.topic === params?.[0])
          .slice(0, Math.max(0, Number(params?.[1]) || 0)).map(({ id, aggregateId, userId }) => ({ id, aggregateId, userId }))
          : []
        return { rows: page, rowCount: page.length }
      }
      if (sql.includes("set_config('app.user_id'")) return { rows: [{ set_config: params?.[0] }], rowCount: 1 }
      if ((sql.includes('SELECT session."id" FROM "agent_sessions"') || sql.includes('SELECT "id" FROM "agent_sessions"'))
        && sql.includes("FOR UPDATE")) {
        const owned = input.sessionExists !== false && rows.some(candidate => candidate.aggregateId === params?.[0]
          && candidate.userId === params?.[1])
        return { rows: owned ? [{ id: params?.[0] }] : [], rowCount: owned ? 1 : 0 }
      }
      if (sql.includes('SELECT dispatch."id", dispatch."aggregateId", dispatch."payload", dispatch."attemptCount", session."userId"')) {
        const row = rows.find(candidate => candidate.id === params?.[0] && candidate.aggregateId === params?.[1]
          && candidate.topic === params?.[2]
          && candidate.userId === params?.[3] && candidate.publishedAt == null)
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
      }
      if (sql.includes('FROM "agent_turns" AS turn')) {
        return { rows: input.turn ? [input.turn] : [{ id: "turn-1", source: "user", executionMode: null }], rowCount: 1 }
      }
      if (sql.includes('INSERT INTO "agent_outbox"')) return { rows: [], rowCount: 1 }
      if (sql.includes('SET "publishedAt" = CURRENT_TIMESTAMP, "attemptCount"')) {
        const row = sql.includes('WHERE "id" = $1 AND "aggregateId" = $2 AND "topic" = $3 AND "publishedAt" IS NULL')
          ? rows.find(candidate => candidate.id === params?.[0] && candidate.aggregateId === params?.[1]
            && candidate.topic === params?.[2] && candidate.publishedAt == null)
          : undefined
        if (row) { row.publishedAt = new Date("2026-10-19T09:00:00Z"); row.attemptCount += 1; row.lastError = null }
        return { rows: [], rowCount: row ? 1 : 0 }
      }
      if (sql.includes('SET "attemptCount" = "attemptCount" + 1, "lastError" = $2')) {
        const idIndex = sql.includes('AND "topic" = $5') ? 0 : 0
        const row = rows.find(candidate => candidate.id === params?.[idIndex] && candidate.aggregateId === params?.[sql.includes('AND "topic" = $5') ? 3 : 2])
        if (row) {
          row.attemptCount += 1
          row.lastError = String(params?.[1])
          if (sql.includes('"publishedAt" = CURRENT_TIMESTAMP')) row.publishedAt = new Date("2026-10-19T09:00:00Z")
        }
        return { rows: [], rowCount: row ? 1 : 0 }
      }
      return { rows: [], rowCount: 1 }
    }),
    release: vi.fn(),
  }
  const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool
  const queue = { add: vi.fn().mockResolvedValue(undefined) }
  return { calls, rows, client, pool, queue }
}

const validRow = (overrides: Partial<TestRow> = {}): TestRow => ({
  id: "outbox-1", aggregateId: "session-1", userId: "user-1",
  topic: "agent.turn.dispatch",
  payload: { turnId: "turn-1", sessionId: "session-1", ownerId: "owner-1" }, attemptCount: 0, publishedAt: null,
  ...overrides,
})

describe("recovery scanner queue delivery", () => {
  it("enqueues a revalidated row under its generation ID before marking it published", async () => {
    const row = validRow({ attemptCount: 2 })
    const h = makeHarness({ rows: [row] })

    await expect(dispatchPendingTurnOutbox(h.pool, h.queue)).resolves.toBe(1)

    expect(h.queue.add).toHaveBeenCalledWith("turn", row.payload, { jobId: turnJobId("turn-1", 2), attempts: 5 })
    const source = h.calls.find(([sql]) => sql.includes('ORDER BY dispatch."createdAt" ASC'))?.[0] ?? ""
    const lineageIndex = h.calls.findIndex(([sql]) => sql.includes('FROM "agent_turns" AS turn'))
    const publishIndex = h.calls.findIndex(([sql]) => sql.includes('SET "publishedAt" = CURRENT_TIMESTAMP, "attemptCount"'))
    expect(source).toContain('heldTurn."id" = dispatch."payload"->>\'turnId\'')
    expect(source).toContain('heldTurn."executionMode" = \'legacy_pipeline_adapter\'')
    expect(h.calls.some(([sql, params]) => sql.includes("set_config('app.user_id'") && params?.[0] === "user-1")).toBe(true)
    expect(h.calls[lineageIndex]?.[0]).toContain('turn."executionMode"')
    expect(publishIndex).toBeGreaterThan(lineageIndex)
    expect(h.client.release).toHaveBeenCalledTimes(2)
  })

  it("uses only the bounded capability page for a restricted Worker and rechecks the owner row", async () => {
    const row = validRow()
    const h = makeHarness({ rows: [row], capability: true })

    await expect(dispatchPendingTurnOutbox(h.pool, h.queue, 100)).resolves.toBe(1)

    const page = h.calls.find(([sql]) => sql.includes("agent_turn_dispatch_private_source_page_v1($1)"))
    expect(page?.[1]).toEqual([50])
    expect(h.calls.some(([sql]) => sql.includes('ORDER BY dispatch."createdAt" ASC'))).toBe(false)
    expect(h.calls).toContainEqual(["SELECT set_config('app.user_id', $1, true)", ["user-1"]])
    const recheck = h.calls.find(([sql]) => sql.includes('SELECT dispatch."id", dispatch."aggregateId", dispatch."payload"'))
    expect(recheck?.[0]).toContain('dispatch."id" = $1 AND dispatch."aggregateId" = $2')
    expect(recheck?.[1]).toEqual(["outbox-1", "session-1", "agent.turn.dispatch", "user-1"])
    expect(Object.keys({ id: row.id, aggregateId: row.aggregateId, userId: row.userId })).toEqual(["id", "aggregateId", "userId"])
  })

  it("caps the fallback identity page at the same dispatch batch bound", async () => {
    const h = makeHarness({ rows: [validRow()] })

    await expect(dispatchPendingTurnOutbox(h.pool, h.queue, 100)).resolves.toBe(1)

    const page = h.calls.find(([sql]) => sql.includes('ORDER BY dispatch."createdAt" ASC'))
    expect(page?.[1]).toEqual(["agent.turn.dispatch", 50])
  })

  it("does not treat a dispatch identity without its exact topic as eligible", async () => {
    const row = validRow()
    delete row.topic
    const h = makeHarness({ rows: [row] })

    await expect(dispatchPendingTurnOutbox(h.pool, h.queue)).resolves.toBe(0)
    expect(h.queue.add).not.toHaveBeenCalled()
  })

  it("does not fall back or queue when the capability identity no longer has the exact owned session", async () => {
    const row = validRow()
    const h = makeHarness({ rows: [row], capability: true, sessionExists: false })

    await expect(dispatchPendingTurnOutbox(h.pool, h.queue)).resolves.toBe(0)

    expect(h.calls.some(([sql]) => sql.includes("agent_turn_dispatch_private_source_page_v1($1)"))).toBe(true)
    expect(h.calls.some(([sql]) => sql.includes('ORDER BY dispatch."createdAt" ASC'))).toBe(false)
    expect(h.calls.some(([sql]) => sql.includes('SELECT dispatch."id", dispatch."aggregateId", dispatch."payload"'))).toBe(false)
    expect(h.queue.add).not.toHaveBeenCalled()
  })

  it("does not let safely held automation rows starve a later canonical dispatch", async () => {
    const heldRows = [
      validRow({ id: "unresolved-dispatch", payload: { turnId: "turn-unresolved", sessionId: "session-1", ownerId: "agent-run:turn-unresolved" } }),
      validRow({ id: "legacy-dispatch", payload: { turnId: "turn-legacy", sessionId: "session-1", ownerId: "agent-run:turn-legacy" } }),
    ]
    const canonical = validRow({ id: "canonical-dispatch", payload: { turnId: "turn-canonical", sessionId: "session-1", ownerId: "agent-run:turn-canonical" } })
    const h = makeHarness({ rows: [...heldRows, canonical], candidates: [canonical], turn: { id: "turn-canonical", source: "automation", executionMode: "canonical_task_graph" } })

    await expect(dispatchPendingTurnOutbox(h.pool, h.queue, 1)).resolves.toBe(1)

    const source = h.calls.find(([sql]) => sql.includes('ORDER BY dispatch."createdAt" ASC'))?.[0] ?? ""
    expect(source).toContain('heldTurn."id" = dispatch."payload"->>\'turnId\'')
    expect(source).toContain('heldTurn."sessionId" = dispatch."payload"->>\'sessionId\'')
    expect(source).toContain('heldSession."id" = dispatch."aggregateId"')
    expect(source).toContain('heldSession."userId" = heldTurn."userId"')
    expect(source).toContain('heldTurn."source" = \'automation\'')
    expect(source).toContain('heldTurn."executionMode" IS NULL')
    expect(h.queue.add).toHaveBeenCalledWith("turn", canonical.payload, { jobId: turnJobId("turn-canonical", 0), attempts: 5 })
    expect(heldRows.map(candidate => candidate.publishedAt)).toEqual([null, null])
    expect(canonical.publishedAt).toEqual(new Date("2026-10-19T09:00:00Z"))
  })

  it("quarantines malformed lineage in the same owner-scoped transaction", async () => {
    const malformed = validRow({ id: "mismatched-dispatch", payload: { turnId: "turn-1", sessionId: "other-session", ownerId: "agent-run:turn-1" } })
    const h = makeHarness({ rows: [malformed] })

    await expect(dispatchPendingTurnOutbox(h.pool, h.queue, 1)).resolves.toBe(0)

    expect(h.calls).toContainEqual(["SELECT set_config('app.user_id', $1, true)", ["user-1"]])
    const quarantine = h.calls.find(([sql]) => sql.includes('SET "attemptCount" = "attemptCount" + 1, "lastError" = $2'))
    expect(quarantine?.[1]).toEqual([malformed.id, TURN_DISPATCH_LINEAGE_ERROR, malformed.aggregateId, "agent.turn.dispatch"])
    expect(h.queue.add).not.toHaveBeenCalled()
  })

  it("dead-letters malformed payloads through the owned Session aggregate", async () => {
    const malformed = validRow({ payload: { turnId: "turn-1", invalid: true } })
    const h = makeHarness({ rows: [malformed] })

    await expect(dispatchPendingTurnOutbox(h.pool, h.queue, 1)).resolves.toBe(0)

    const insert = h.calls.find(([sql]) => sql.includes('INSERT INTO "agent_outbox"'))
    expect(insert?.[1]?.[2]).toBe("session-1")
    expect(String(insert?.[1]?.[4])).toContain('"reason_code":"schema_invalid_payload"')
    expect(h.queue.add).not.toHaveBeenCalled()
  })

  it.each([null, "legacy_pipeline_adapter"] as const)(
    "keeps an automation Turn with mode %s out of the canonical queue",
    async executionMode => {
      const row = validRow({ payload: { turnId: "turn-1", sessionId: "session-1", ownerId: "agent-run:turn-1" } })
      const h = makeHarness({ rows: [row], turn: { id: "turn-1", source: "automation", executionMode } })

      await expect(dispatchPendingTurnOutbox(h.pool, h.queue)).resolves.toBe(0)

      expect(h.queue.add).not.toHaveBeenCalled()
      expect(h.calls.some(([sql]) => String(sql).includes('SET "publishedAt" = CURRENT_TIMESTAMP, "attemptCount"'))).toBe(false)
    },
  )

  it("delivers an automation Turn pinned to the canonical graph", async () => {
    const row = validRow({ payload: { turnId: "turn-1", sessionId: "session-1", ownerId: "agent-run:turn-1" } })
    const h = makeHarness({ rows: [row], turn: { id: "turn-1", source: "automation", executionMode: "canonical_task_graph" } })

    await expect(dispatchPendingTurnOutbox(h.pool, h.queue)).resolves.toBe(1)

    expect(h.queue.add).toHaveBeenCalledOnce()
  })
})
