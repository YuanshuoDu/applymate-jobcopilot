import { describe, expect, it, vi } from "vitest"

import { isGuardedTurnEngineTransaction, ownerFenceSql, turnEngineTenantTransaction, TurnEngineCommitUnconfirmedError, type TurnEnginePool } from "./turn-engine-owner-sql.js"

const common = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", ownerId: "worker-1", leaseExpiresAt: new Date("2026-09-08T00:01:00Z") }

describe("turn owner SQL fence", () => {
  it("allows a current root lease to settle while waiting only when requested", () => {
    const owner = { ...common, kind: "turn" as const, taskId: "root-1", leaseVersion: 2 }
    expect(ownerFenceSql(owner, 1).where).toContain("= 'in_progress'")
    expect(ownerFenceSql(owner, 1, true).where).toContain("IN ('in_progress', 'waiting_for_user')")
  })

  it("requires child attempt, owner, live lease, interruption clear, and nonterminal root", () => {
    const owner = { ...common, kind: "task" as const, taskId: "child-1", ownerId: "child-worker", attemptCount: 3 }
    const fence = ownerFenceSql(owner, 1)
    expect(fence.joins).toContain('owner_task."rootTaskId" = $5')
    expect(fence.where).toContain('owner_task."attemptCount" = $7')
    expect(fence.where).toContain('owner_task."leaseExpiresAt" > CURRENT_TIMESTAMP')
    expect(fence.where).toContain('owner_task."interruptRequestedAt" IS NULL')
    expect(fence.where).toContain("root_task.\"status\" NOT IN")
  })

  it("sets tenant scope on the borrowed client and rolls back failed work", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = []
    const client = {
      query: async (sql: string, values?: readonly unknown[]) => { calls.push({ sql, values }); return { rows: [], rowCount: 1 } },
      release: () => undefined,
    }
    const pool = { connect: async () => client } as unknown as TurnEnginePool
    const failure = new Error("work failed")
    await expect(turnEngineTenantTransaction(pool, "user-1", async borrowed => {
      expect(borrowed).toBe(client)
      throw failure
    })).rejects.toBe(failure)
    expect(calls.map(call => call.sql)).toEqual(["BEGIN", "SELECT set_config($1, $2, true)", "ROLLBACK"])
    expect(calls[1]?.values).toEqual(["app.user_id", "user-1"])
  })
})

describe("protected turn transaction commit acknowledgement", () => {
  function fixture(commit: unknown, rollback: unknown = { command: "ROLLBACK" }) {
    const query = vi.fn(async (sql: string) => {
      if (sql === "COMMIT") { if (commit instanceof Error) throw commit; return commit }
      if (sql === "ROLLBACK") { if (rollback instanceof Error) throw rollback; return rollback }
      return { rows: [] }
    })
    const release = vi.fn(), client = { query, release }
    return { client, query, release, pool: { connect: async () => client } as unknown as TurnEnginePool }
  }
  it("returns only after the actual COMMIT command and releases the same client", async () => {
    const f = fixture({ command: "COMMIT" })
    const work = vi.fn(async client => { expect(client).toBe(f.client); return "done" })
    await expect(turnEngineTenantTransaction(f.pool, "user-1", work, { requireCommitAcknowledgement: true })).resolves.toBe("done")
    expect(f.query.mock.calls.map(([sql]) => sql)).toEqual(["BEGIN", "SELECT set_config($1, $2, true)", "COMMIT"])
    expect(f.release).toHaveBeenCalledExactlyOnceWith()
  })
  it("recognizes only the same Pool and client during the strict callback", async () => {
    const f = fixture({ command: "COMMIT" }), other = fixture({ command: "COMMIT" })
    f.query.mockImplementation(async sql => {
      if (sql === "COMMIT") {
        expect(isGuardedTurnEngineTransaction(f.pool, f.client as never)).toBe(false)
        return { command: "COMMIT" }
      }
      return { rows: [] }
    })
    await turnEngineTenantTransaction(f.pool, "user-1", async client => {
      expect(isGuardedTurnEngineTransaction(f.pool, client)).toBe(true)
      expect(isGuardedTurnEngineTransaction(other.pool, client)).toBe(false)
      expect(isGuardedTurnEngineTransaction(f.pool, other.client as never)).toBe(false)
      expect(isGuardedTurnEngineTransaction(f.pool, {} as never)).toBe(false)
    }, { requireCommitAcknowledgement: true })
    expect(isGuardedTurnEngineTransaction(f.pool, f.client as never)).toBe(false)
    await turnEngineTenantTransaction(other.pool, "user-1", async client => {
      expect(isGuardedTurnEngineTransaction(other.pool, client)).toBe(false)
    })
  })
  it("revokes the binding even when the callback fails", async () => {
    const f = fixture({ command: "COMMIT" }), error = new Error("work failed")
    await expect(turnEngineTenantTransaction(f.pool, "user-1", async client => {
      expect(isGuardedTurnEngineTransaction(f.pool, client)).toBe(true)
      throw error
    }, { requireCommitAcknowledgement: true })).rejects.toBe(error)
    expect(isGuardedTurnEngineTransaction(f.pool, f.client as never)).toBe(false)
  })
  it.each([{ command: "ROLLBACK" }, { rows: [] }, new Error("connection lost")])(
    "rejects and discards a connection with an unconfirmed COMMIT", async reply => {
      const f = fixture(reply)
      await expect(turnEngineTenantTransaction(f.pool, "user-1", async () => "done", { requireCommitAcknowledgement: true }))
        .rejects.toBeInstanceOf(TurnEngineCommitUnconfirmedError)
      expect(f.query.mock.calls.map(([sql]) => sql)).toEqual(["BEGIN", "SELECT set_config($1, $2, true)", "COMMIT"])
      expect(f.release).toHaveBeenCalledExactlyOnceWith(expect.any(TurnEngineCommitUnconfirmedError))
    },
  )
  it("rolls back failed work without masking it; uncertain rollback discards the client", async () => {
    const failure = new Error("work failed"), confirmed = fixture({ command: "COMMIT" })
    await expect(turnEngineTenantTransaction(confirmed.pool, "user-1", async () => { throw failure }, { requireCommitAcknowledgement: true }))
      .rejects.toBe(failure)
    expect(confirmed.release).toHaveBeenCalledExactlyOnceWith()
    const f = fixture({ command: "COMMIT" }, new Error("rollback failed"))
    await expect(turnEngineTenantTransaction(f.pool, "user-1", async () => { throw failure }, { requireCommitAcknowledgement: true }))
      .rejects.toBe(failure)
    expect(f.query.mock.calls.map(([sql]) => sql)).toEqual(["BEGIN", "SELECT set_config($1, $2, true)", "ROLLBACK"])
    expect(f.release).toHaveBeenCalledExactlyOnceWith(expect.any(Error))
    const missingTag = fixture({ command: "COMMIT" }, { rows: [] })
    await expect(turnEngineTenantTransaction(missingTag.pool, "user-1", async () => { throw failure }, { requireCommitAcknowledgement: true }))
      .rejects.toBe(failure)
    expect(missingTag.release).toHaveBeenCalledExactlyOnceWith(expect.any(Error))
  })
  it("preserves legacy handling of a missing COMMIT tag when not opted in", async () => {
    const f = fixture({ rows: [] })
    await expect(turnEngineTenantTransaction(f.pool, "user-1", async () => "done")).resolves.toBe("done")
    expect(f.release).toHaveBeenCalledExactlyOnceWith()
  })
})
