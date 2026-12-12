import { describe, expect, it, vi } from "vitest"
import type pg from "pg"

import { createCanonicalExecutionProjection, finishCanonicalTurnProjections } from "./canonical-execution-projection.js"

type Call = { readonly sql: string; readonly params?: readonly unknown[] }

function fakePool(options: { rowCount?: number | null; failOnUpdate?: boolean; sessionStatus?: string; sessionUserId?: string } = {}) {
  const calls: Call[] = []
  const client = {
    query: vi.fn(async (sql: string, params?: readonly unknown[]) => {
      calls.push({ sql, params })
      if (options.failOnUpdate && sql.startsWith("UPDATE")) throw new Error("projection database unavailable")
      if (sql.includes('SELECT "id" FROM "agent_sessions"')) {
        const open = !["missing", "aborted", "archived"].includes(options.sessionStatus ?? "running") && (options.sessionUserId ?? "user-1") === "user-1"
        return open ? { rows: [{ id: "session-1" }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      return { rows: [], rowCount: options.rowCount ?? 1 }
    }),
    release: vi.fn(),
  }
  const pool = { connect: vi.fn(async () => client) } as unknown as pg.Pool
  return { pool, client, calls }
}

const identity = { userId: "user-1", sessionId: "session-1", turnId: "turn-1" }

describe("canonical terminal projection fanout", () => {
  it("finishes both projections with the same exact owner and unknown result", async () => {
    const execution = { finish: vi.fn(async () => undefined) }
    const session = { finish: vi.fn(async () => undefined) }
    const result = { status: "failed" as const, errorCode: "provider_result_unknown" }
    await finishCanonicalTurnProjections(execution, session, identity, result)
    expect(execution.finish).toHaveBeenCalledWith({ ...identity, result })
    expect(session.finish).toHaveBeenCalledWith({ ...identity, result })
  })

  it("does not require an optional execution projection", async () => {
    const session = { finish: vi.fn(async () => undefined) }
    await finishCanonicalTurnProjections(undefined, session, identity, { status: "failed" })
    expect(session.finish).toHaveBeenCalledOnce()
  })
})

function update(fake: ReturnType<typeof fakePool>): Call {
  const call = fake.calls.find(item => item.sql.startsWith("UPDATE"))
  if (!call) throw new Error("missing update")
  return call
}

describe("canonical automation execution projection", () => {
  it("scopes every mutation to the user, session, and automation source", async () => {
    const fake = fakePool()
    const projection = createCanonicalExecutionProjection(fake.pool)

    await projection.start(identity)
    await projection.finish({ ...identity, result: { status: "completed" } })

    const updates = fake.calls.filter(call => call.sql.startsWith("UPDATE"))
    expect(updates).toHaveLength(2)
    for (const call of updates) {
      expect(call.sql).toContain('execution."userId" = $1')
      expect(call.sql).toContain('execution."sessionId" = $2')
      expect(call.sql).toContain('session."id" = $2')
      expect(call.sql).toContain('session."userId" = $1')
      expect(call.sql).toContain('session."status" NOT IN (\'aborted\', \'archived\')')
      expect(call.sql).toContain('session."source" = \'automation\'')
      expect(call.sql).toContain('turn."id" = $3')
      expect(call.sql).toContain('turn."sessionId" = $2')
      expect(call.sql).toContain('turn."userId" = $1')
      expect(call.sql).toContain('turn."source" = \'automation\'')
      expect(call.params?.slice(0, 3)).toEqual(["user-1", "session-1", "turn-1"])
    }
    expect(fake.calls.filter(call => call.sql.includes("set_config('app.user_id'"))).toHaveLength(2)
  })

  it("moves an active queued execution to running with a start timestamp", async () => {
    const fake = fakePool()
    await createCanonicalExecutionProjection(fake.pool).start(identity)

    const call = update(fake)
    expect(call.sql).toContain('SET "status" = \'running\'')
    expect(call.sql).toContain('SET "status" = \'running\', "startedAt" = COALESCE("startedAt", CURRENT_TIMESTAMP)')
    expect(call.sql).toContain("IN ('queued', 'paused', 'waiting_for_user')")
    expect(call.params).toEqual(["user-1", "session-1", "turn-1"])
  })

  it.each([
    ["completed", "completed"],
    ["failed", "failed"],
    ["waiting_for_dependency", "paused"],
    ["waiting_for_user", "waiting_for_user"],
    ["waiting_for_approval", "waiting_for_user"],
    ["interrupted", "paused"],
  ] as const)("maps %s to the control status %s", async (turnStatus, expectedStatus) => {
    const fake = fakePool()
    await createCanonicalExecutionProjection(fake.pool).finish({ ...identity, result: { status: turnStatus, errorCode: "turn_error" } })

    const call = update(fake)
    expect(call.params?.slice(0, 4)).toEqual(["user-1", "session-1", "turn-1", expectedStatus])
    if (expectedStatus === "failed") expect(call.params?.[4]).toBe("turn_error")
    else expect(call.params?.[4]).toBeNull()
  })

  it("preserves cancelled and terminal rows through conditional SQL", async () => {
    const fake = fakePool({ rowCount: 0 })
    const projection = createCanonicalExecutionProjection(fake.pool)

    await projection.start(identity)
    await projection.finish({ ...identity, result: { status: "completed" } })

    const updates = fake.calls.filter(call => call.sql.startsWith("UPDATE"))
    expect(updates[0]?.sql).toContain("IN ('queued', 'paused', 'waiting_for_user')")
    expect(updates[1]?.sql).toContain("IN ('queued', 'running', 'paused', 'waiting_for_user')")
    expect(updates[1]?.sql).not.toContain("'cancelled'")
    expect(updates[0]?.params).toEqual(["user-1", "session-1", "turn-1"])
    expect(updates[1]?.params?.slice(0, 3)).toEqual(["user-1", "session-1", "turn-1"])
    expect(fake.client.release).toHaveBeenCalledTimes(2)
  })

  it("rejects missing and oversized Turn identities before opening a transaction", async () => {
    const projection = createCanonicalExecutionProjection(fakePool().pool)

    await expect(projection.start({ ...identity, turnId: "" })).rejects.toThrow("turnId is invalid")
    await expect(projection.finish({ ...identity, turnId: "💩".repeat(65), result: { status: "completed" } })).rejects.toThrow("turnId is invalid")
  })

  it("fences both updates to the current automation Turn and excludes newer Turns", async () => {
    const fake = fakePool()
    await createCanonicalExecutionProjection(fake.pool).finish({ ...identity, result: { status: "completed" } })

    const call = update(fake)
    expect(call.sql).toContain('turn."id" = $3')
    expect(call.sql).toContain('turn."sessionId" = $2')
    expect(call.sql).toContain('turn."userId" = $1')
    expect(call.sql).toContain('turn."source" = \'automation\'')
    expect(call.sql).toContain('newer_turn."createdAt" > turn."createdAt"')
    expect(call.sql).toContain('newer_turn."createdAt" = turn."createdAt"')
    expect(call.sql).toContain('newer_turn."id" > turn."id"')
    expect(call.params?.slice(0, 3)).toEqual(["user-1", "session-1", "turn-1"])
  })

  it("leaves a missing execution as a successful no-op", async () => {
    const fake = fakePool({ rowCount: 0 })
    await expect(createCanonicalExecutionProjection(fake.pool).finish({ ...identity, result: { status: "failed" } })).resolves.toBeUndefined()
  })

  it("propagates projection failures and rolls back the transaction", async () => {
    const fake = fakePool({ failOnUpdate: true })
    await expect(createCanonicalExecutionProjection(fake.pool).start(identity)).rejects.toThrow("projection database unavailable")
    expect(fake.calls.some(call => call.sql === "ROLLBACK")).toBe(true)
    expect(fake.client.release).toHaveBeenCalledTimes(1)
  })

  it("does not open a transaction for a queued or otherwise unmapped outcome", async () => {
    const fake = fakePool()
    await createCanonicalExecutionProjection(fake.pool).finish({ ...identity, result: { status: "queued" as never } })
    expect(fake.pool.connect).not.toHaveBeenCalled()
  })

  it("locks the open session before the projection update", async () => {
    const fake = fakePool()
    await createCanonicalExecutionProjection(fake.pool).start(identity)
    expect(fake.calls.findIndex(call => call.sql.includes('SELECT "id" FROM "agent_sessions"'))).toBeLessThan(fake.calls.findIndex(call => call.sql.startsWith("UPDATE")))
    expect(fake.calls.find(call => call.sql.includes('SELECT "id" FROM "agent_sessions"'))?.sql).toContain("FOR UPDATE")
  })

  it.each(["missing", "aborted", "archived"])("fails closed for a %s session before mutation", async (sessionStatus) => {
    const fake = fakePool({ sessionStatus })
    await expect(createCanonicalExecutionProjection(fake.pool).start(identity)).rejects.toThrow("execution_projection_session_fenced")
    await expect(createCanonicalExecutionProjection(fake.pool).finish({ ...identity, result: { status: "completed" } })).rejects.toThrow("execution_projection_session_fenced")
    expect(fake.calls.some(call => call.sql.startsWith("UPDATE"))).toBe(false)
    expect(fake.calls.some(call => call.sql === "ROLLBACK")).toBe(true)
  })

  it("fails closed for a cross-user session before mutation", async () => {
    const fake = fakePool({ sessionUserId: "user-2" })
    await expect(createCanonicalExecutionProjection(fake.pool).finish({ ...identity, result: { status: "completed" } })).rejects.toThrow("execution_projection_session_fenced")
    expect(fake.calls.some(call => call.sql.startsWith("UPDATE"))).toBe(false)
    expect(fake.calls.some(call => call.sql === "ROLLBACK")).toBe(true)
  })
})
