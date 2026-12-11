import { describe, expect, it, vi } from "vitest"
import type pg from "pg"
import { SessionPauseRequestedError } from "../session-gate.js"
import { prepareSessionForWakeup } from "./session-reopen.js"

function client(options: { status?: string; reopened?: boolean; admitted?: boolean } = {}) {
  const calls: Array<{ sql: string; params?: unknown[] }> = []
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params })
    if (sql.includes('UPDATE "agent_sessions" SET "status" = \'running\'')) {
      const count = options.status === "waiting_for_user" && options.reopened !== false ? 1 : 0
      return { rows: [], rowCount: count }
    }
    if (sql.includes('SELECT session."id" FROM "agent_sessions" AS session')) {
      return { rows: options.admitted === false ? [] : [{ id: "session-1" }], rowCount: options.admitted === false ? 0 : 1 }
    }
    return { rows: [], rowCount: 0 }
  })
  return { query, calls, db: { query } as unknown as pg.PoolClient }
}

describe("prepareSessionForWakeup", () => {
  it("reopens only the exact locked waiting Session and checks admission before returning", async () => {
    const fake = client({ status: "waiting_for_user" })
    await expect(prepareSessionForWakeup(fake.db, {
      sessionId: "session-1", turnId: "turn-1", session: { userId: "user-1", status: "waiting_for_user" },
    })).resolves.toBeUndefined()
    const statements = fake.calls.map(call => call.sql)
    expect(statements).toEqual(expect.arrayContaining([
      expect.stringContaining('UPDATE "agent_executions"'),
      expect.stringContaining('UPDATE "agent_sessions" SET "status" = \'running\''),
      expect.stringContaining('SELECT session."id" FROM "agent_sessions" AS session'),
    ]))
    expect(statements.findIndex(sql => sql.includes('UPDATE "agent_sessions" SET "status"')))
      .toBeLessThan(statements.findIndex(sql => sql.includes('SELECT session."id" FROM "agent_sessions" AS session')))
  })

  it("preserves non-waiting status and refuses a failed exact status CAS", async () => {
    const running = client({ status: "running" })
    await prepareSessionForWakeup(running.db, { sessionId: "session-1", turnId: "turn-1", session: { userId: "user-1", status: "running" } })
    expect(running.calls.some(call => call.sql.includes('UPDATE "agent_sessions" SET "status"'))).toBe(false)

    const stale = client({ status: "waiting_for_user", reopened: false })
    await expect(prepareSessionForWakeup(stale.db, { sessionId: "session-1", turnId: "turn-1", session: { userId: "user-1", status: "waiting_for_user" } }))
      .rejects.toMatchObject({ code: "wait_scope_mismatch" })
    expect(stale.calls.some(call => call.sql.includes('SELECT session."id" FROM "agent_sessions" AS session'))).toBe(false)
  })

  it("rejects an unresolved pause after reactivation so the caller rolls back its transaction", async () => {
    const paused = client({ status: "waiting_for_user", admitted: false })
    await expect(prepareSessionForWakeup(paused.db, { sessionId: "session-1", turnId: "turn-1", session: { userId: "user-1", status: "waiting_for_user" } }))
      .rejects.toBeInstanceOf(SessionPauseRequestedError)
  })
})
