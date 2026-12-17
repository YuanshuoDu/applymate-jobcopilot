import { beforeEach, describe, expect, it, vi } from "vitest"

import type { RootBudgetWaitPool } from "./root-budget-wait-db.js"
import { postgresRootBudgetWaitScanCapability, reconcileRootBudgetWaits, startRootBudgetWaitResolver,
  type RootBudgetWaitScanCapability } from "./root-budget-wait-resolver-scheduler.js"

type Row = Record<string, unknown>
type CursorRow = { topic: string; aggregateId: string; idempotencyKey: string; payload: Row }
type Fixture = ReturnType<typeof fixture>
const ok = (rows: Row[] = [], rowCount = rows.length) => ({ rows, rowCount })

function fixture(input: { candidates?: Row[]; waits?: Record<string, string[]>; capability?: boolean; loseCursorWrite?: number } = {}) {
  const state: { cursor: CursorRow | null; cursorWrites: number; queries: Array<{ sql: string; values: unknown[] }>; users: string[] } =
    { cursor: null, cursorWrites: 0, queries: [], users: [] }
  const candidates = [...(input.candidates ?? [])].sort((a, b) => String(a.turnId).localeCompare(String(b.turnId)))
  const client = {
    async query(sqlValue: unknown, valuesValue?: unknown[]) {
      const sql = String(sqlValue), values = valuesValue ?? []
      state.queries.push({ sql, values })
      if (sql.startsWith("BEGIN") || sql === "COMMIT" || sql === "ROLLBACK") return ok()
      if (sql.includes("clock_timestamp() AS \"now\"")) return ok([{ now: new Date() }])
      if (sql.includes("has_table_privilege")) {
        const allowed = input.capability !== false
        return ok([{ superuser: true, bypassRls: false, ownsAllGlobalTables: false, publicSchemaUsage: true,
          accessComplete: allowed, globalRlsActive: false, waitRlsEnabled: true, waitConstraintFunctions: true }])
      }
      if (sql.startsWith('INSERT INTO "agent_outbox"')) {
        if (state.cursor) return ok([], 0)
        state.cursor = { topic: String(values[1]), aggregateId: String(values[2]), idempotencyKey: String(values[3]), payload: {
          protocolVersion: 1, afterTurnId: null, leaseOwnerId: values[4], leaseToken: values[5], leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        } }
        return ok([{ payload: state.cursor.payload }])
      }
      if (sql.startsWith('SELECT "topic", "aggregateId", "idempotencyKey", "payload" FROM "agent_outbox"')) {
        return ok(state.cursor ? [state.cursor] : [])
      }
      if (sql.startsWith('UPDATE "agent_outbox"')) {
        state.cursorWrites += 1
        if (sql.includes('"payload"->>\'leaseToken\'')) {
          if (input.loseCursorWrite === state.cursorWrites) {
            state.cursor!.payload = { ...state.cursor!.payload, leaseOwnerId: "successor", leaseToken: "successor-token",
              leaseExpiresAt: new Date(Date.now() + 120_000).toISOString() }
            return ok([], 0)
          }
          const current = state.cursor
          if (!current || current.payload.leaseOwnerId !== values[1] || current.payload.leaseToken !== values[2]) return ok([], 0)
          current.payload = { protocolVersion: 1, afterTurnId: values[0] ?? null, leaseOwnerId: values[6] ? null : values[1],
            leaseToken: values[6] ? null : values[2], leaseExpiresAt: values[6] ? null : new Date(Date.now() + 60_000).toISOString() }
          return ok([], 1)
        }
        if (!state.cursor || state.cursor.idempotencyKey !== values[3]) return ok([], 0)
        state.cursor.payload = { protocolVersion: 1, afterTurnId: values[0] ?? null, leaseOwnerId: values[1], leaseToken: values[2],
          leaseExpiresAt: new Date(Date.now() + 60_000).toISOString() }
        return ok([], 1)
      }
      if (sql.startsWith('SELECT turn."userId"')) {
        const after = values[0] == null ? null : String(values[0]), limit = Number(values[1])
        const rows = candidates.filter(row => after === null || String(row.turnId) > after).slice(0, limit)
        return ok(rows)
      }
      if (sql.includes("set_config('app.user_id'")) { state.users.push(String(values[0])); return ok([{ set_config: values[0] }]) }
      if (sql.startsWith('SELECT session."userId"')) {
        const row = candidates.find(value => value.sessionId === values[0] && value.userId === values[1]
          && value.turnId === values[2] && value.rootTaskId === values[3])
        return ok(row ? [{ userId: row.userId }] : [])
      }
      if (sql.startsWith('SELECT "id" FROM "agent_root_budget_waits"')) {
        const row = candidates.find(value => value.turnId === values[2] && value.stepId === values[4])
        return ok((input.waits?.[String(values[2])] ?? (row ? [`wait-${String(values[2])}`] : [])).slice(0, 2).map(id => ({ id })))
      }
      throw new Error(`unexpected fake query: ${sql.slice(0, 64)}`)
    },
    release: vi.fn(),
  }
  return { pool: { connect: vi.fn(async () => client) } as unknown as RootBudgetWaitPool, state }
}

function candidate(turnId: string, userId = `user-${turnId}`): Row {
  return { userId, sessionId: `session-${turnId}`, turnId, rootTaskId: `root-${turnId}`, stepId: `step-${turnId}` }
}
const trusted = { verify: async () => true } satisfies RootBudgetWaitScanCapability
const resolveReady = vi.fn(async () => ({ waitId: "unused", status: "ready" as const, outcome: null, dispatched: true }))
function options(extra: Record<string, unknown> = {}) {
  return { enabled: true, capability: trusted, now: new Date(), resolve: resolveReady, ...extra }
}

describe("root-budget-wait-resolver-scheduler", () => {
  beforeEach(() => resolveReady.mockClear())
  it("does not touch the database by default and requires an explicit scanner capability", async () => {
    const f = fixture()
    expect(await reconcileRootBudgetWaits(f.pool)).toMatchObject({ status: "disabled" })
    expect(await reconcileRootBudgetWaits(f.pool, { enabled: true })).toMatchObject({ status: "unavailable", errorCode: "root_budget_wait_scan_unavailable" })
    expect(f.pool.connect).not.toHaveBeenCalled()
  })

  it("reports an enabled-but-unavailable scheduler with a fixed code without opening a connection", async () => {
    const f = fixture(), observed: string[] = []
    const scheduler = startRootBudgetWaitResolver(f.pool, { enabled: true, onReport: value => observed.push(value.errorCode ?? "none") })
    const result = await scheduler.runNow()
    await scheduler.close()
    expect(result.errorCode).toBe("root_budget_wait_scan_unavailable")
    expect(observed).toEqual(["root_budget_wait_scan_unavailable"])
    expect(f.pool.connect).not.toHaveBeenCalled()
  })

  it("fails closed when the actual database role cannot perform global RLS-safe discovery", async () => {
    const f = fixture({ capability: false, candidates: [candidate("turn-a")] })
    const result = await reconcileRootBudgetWaits(f.pool, options({ capability: postgresRootBudgetWaitScanCapability }))
    expect(result).toMatchObject({ status: "unavailable", errorCode: "root_budget_wait_scan_unavailable", scanned: 0 })
    expect(f.state.queries.some(query => query.sql.startsWith("SELECT turn."))).toBe(false)
    expect(f.state.queries.some(query => query.sql.startsWith('SELECT "id" FROM "agent_root_budget_waits"'))).toBe(false)
  })

  it("rejects a candidate role even when its table grants exist but RLS is active", async () => {
    const query = vi.fn(async () => ok([{ superuser: false, bypassRls: false, ownsAllGlobalTables: false, publicSchemaUsage: true,
      accessComplete: true, globalRlsActive: true, waitRlsEnabled: true, waitConstraintFunctions: true }]))
    await expect(postgresRootBudgetWaitScanCapability.verify({ query } as never)).resolves.toBe(false)
    expect(query).toHaveBeenCalledTimes(1)
  })

  it("rejects an untrusted grant-only role even when RLS has not been applied", async () => {
    const query = vi.fn(async () => ok([{ superuser: false, bypassRls: false, ownsAllGlobalTables: false, publicSchemaUsage: true,
      accessComplete: true, globalRlsActive: false, waitRlsEnabled: true, waitConstraintFunctions: true }]))
    await expect(postgresRootBudgetWaitScanCapability.verify({ query } as never)).resolves.toBe(false)
  })

  it("persists a fair keyset across scheduler restart and wraps to the beginning", async () => {
    const f = fixture({ candidates: [candidate("turn-a"), candidate("turn-b")] })
    const first = await reconcileRootBudgetWaits(f.pool, options({ batchSize: 1 }))
    expect(first).toMatchObject({ status: "scanned", scanned: 1, resolved: 1, dispatched: 1 })
    expect(f.state.cursor?.payload.afterTurnId).toBe("turn-a")
    const second = await reconcileRootBudgetWaits(f.pool, options({ batchSize: 1 }))
    expect(second.scanned).toBe(1)
    expect(f.state.queries.filter(query => query.sql.startsWith('SELECT turn."userId"')).map(query => query.values[0])).toEqual([null, "turn-a"])
    expect(f.state.cursor?.payload.afterTurnId).toBe("turn-b")
    await reconcileRootBudgetWaits(f.pool, options({ batchSize: 1 }))
    expect(f.state.queries.filter(query => query.sql.startsWith('SELECT turn."userId"')).map(query => query.values[0])).toEqual([null, "turn-a", "turn-b", null])
  })

  it("casts every lease value passed into variadic JSON builders to its PostgreSQL type", async () => {
    const f = fixture()
    await reconcileRootBudgetWaits(f.pool, options())
    await reconcileRootBudgetWaits(f.pool, options())

    const statements = f.state.queries.filter(query => query.sql.includes("jsonb_build_object"))
    expect(statements).toHaveLength(5)
    expect(statements[0]?.sql).toContain("'leaseOwnerId', $5::text")
    expect(statements[0]?.sql).toContain("'leaseToken', $6::text")
    expect(statements[1]?.sql).toContain("CASE WHEN $7::boolean THEN NULL ELSE $2::text END")
    expect(statements[1]?.sql).toContain("CASE WHEN $7::boolean THEN NULL ELSE $3::text END")
    expect(statements[2]?.sql).toContain("'leaseOwnerId', $5::text")
    expect(statements[2]?.sql).toContain("'leaseToken', $6::text")
    expect(statements[3]?.sql).toContain("'leaseOwnerId', $2::text")
    expect(statements[3]?.sql).toContain("'leaseToken', $3::text")
    expect(statements[4]?.sql).toContain("CASE WHEN $7::boolean THEN NULL ELSE $2::text END")
    expect(statements[4]?.sql).toContain("CASE WHEN $7::boolean THEN NULL ELSE $3::text END")
  })

  it("sets tenant scope only from the DB-discovered owner and advances past one failed wait", async () => {
    const f = fixture({ candidates: [candidate("turn-a"), candidate("turn-b")], waits: { "turn-a": ["wait-a"], "turn-b": ["wait-b"] } })
    const resolvedUsers: string[] = []
    const resolver = vi.fn(async ({ waitId, userId }: { waitId: string; userId: string }) => {
      resolvedUsers.push(userId)
      if (waitId === "wait-a") throw new Error("private resolver detail")
      return { waitId, status: "ready" as const, outcome: null, dispatched: false }
    })
    const result = await reconcileRootBudgetWaits(f.pool, options({ resolve: resolver }))
    expect(result).toMatchObject({ status: "scanned", scanned: 2, resolved: 1, dispatched: 0, failed: 1 })
    expect(f.state.users).toEqual(["user-turn-a", "user-turn-b"])
    expect(resolvedUsers).toEqual(["user-turn-a", "user-turn-b"])
    expect(f.state.cursor?.payload.afterTurnId).toBe("turn-b")
    expect(JSON.stringify(result)).not.toContain("private resolver detail")
  })

  it("isolates a malformed candidate with a valid turn key, advances, then retries it after wrap", async () => {
    const privateValue = "private-root-value"
    const f = fixture({ candidates: [{ ...candidate("turn-a"), rootTaskId: ` ${privateValue} ` }, candidate("turn-b")] })
    const resolver = vi.fn(async ({ waitId }: { waitId: string }) => ({ waitId, status: "waiting" as const, outcome: null, dispatched: false }))

    const first = await reconcileRootBudgetWaits(f.pool, options({ batchSize: 2, resolve: resolver }))
    expect(first).toMatchObject({ status: "scanned", errorCode: "root_budget_wait_scan_candidate_failed", scanned: 2, resolved: 0, failed: 1 })
    expect(resolver).toHaveBeenCalledOnce()
    expect(f.state.cursor?.payload.afterTurnId).toBe("turn-b")
    expect(JSON.stringify(first)).not.toContain(privateValue)

    const second = await reconcileRootBudgetWaits(f.pool, options({ batchSize: 2, resolve: resolver }))
    expect(second).toMatchObject({ status: "scanned", errorCode: "root_budget_wait_scan_candidate_failed", scanned: 2, failed: 1 })
    expect(resolver).toHaveBeenCalledTimes(2)
    expect(f.state.cursor?.payload.afterTurnId).toBe("turn-b")
  })

  it("fails closed and reports a fixed candidate error when the ordering key is unbounded", async () => {
    const privateValue = "z".repeat(300)
    const f = fixture({ candidates: [candidate("turn-a"), candidate(privateValue)] })
    const resolver = vi.fn(async ({ waitId }: { waitId: string }) => ({ waitId, status: "waiting" as const, outcome: null, dispatched: false }))

    const result = await reconcileRootBudgetWaits(f.pool, options({ batchSize: 2, resolve: resolver }))
    expect(result).toMatchObject({ status: "unavailable", errorCode: "root_budget_wait_scan_candidate_failed", scanned: 1, failed: 1 })
    expect(resolver).toHaveBeenCalledOnce()
    expect(f.state.cursor?.payload.afterTurnId).toBe("turn-a")
    expect(JSON.stringify(result)).not.toContain(privateValue)
  })

  it("does not treat a missing owner-scoped wait row as an empty successful scan", async () => {
    const f = fixture({ candidates: [candidate("turn-a")], waits: { "turn-a": [] } })
    const result = await reconcileRootBudgetWaits(f.pool, options())
    expect(result).toMatchObject({ status: "scanned", errorCode: "root_budget_wait_scan_candidate_failed", scanned: 1, failed: 1 })
    expect(resolveReady).not.toHaveBeenCalled()
    expect(f.state.cursor?.payload.afterTurnId).toBe("turn-a")
  })

  it("scans ready-before-handoff rows while their exact Wait Step is still waiting", async () => {
    const f = fixture({ candidates: [candidate("turn-a")], waits: { "turn-a": ["ready-wait"] } })
    const resolver = vi.fn(async ({ waitId }: { waitId: string }) => ({ waitId, status: "ready" as const, outcome: null, dispatched: false }))
    const result = await reconcileRootBudgetWaits(f.pool, options({ resolve: resolver }))
    expect(result).toMatchObject({ status: "scanned", scanned: 1, resolved: 1, dispatched: 0 })
    expect(resolver).toHaveBeenCalledWith(expect.objectContaining({ waitId: "ready-wait", userId: "user-turn-a", sessionId: "session-turn-a" }))
    const waitQuery = f.state.queries.find(query => query.sql.startsWith('SELECT "id" FROM "agent_root_budget_waits"'))
    expect(waitQuery?.sql).toContain("'ready'")
    expect(waitQuery?.sql).toContain("'scope_conflict'")
  })

  it("retries a failed candidate after cursor wrap instead of losing it", async () => {
    const f = fixture({ candidates: [candidate("turn-a")] })
    let calls = 0
    const resolver = vi.fn(async ({ waitId }: { waitId: string }) => {
      calls += 1
      if (calls === 1) throw new Error("transient")
      return { waitId, status: "waiting" as const, outcome: null, dispatched: false }
    })
    await reconcileRootBudgetWaits(f.pool, options({ resolve: resolver }))
    const replay = await reconcileRootBudgetWaits(f.pool, options({ resolve: resolver }))
    expect(replay).toMatchObject({ status: "scanned", scanned: 1, failed: 0 })
    expect(resolver).toHaveBeenCalledTimes(2)
  })

  it("cannot let an expired cursor owner advance after a successor has claimed it", async () => {
    const f = fixture({ candidates: [candidate("turn-a")], loseCursorWrite: 2 })
    const result = await reconcileRootBudgetWaits(f.pool, options())
    expect(result.status).toBe("busy")
    expect(f.state.cursor?.payload.afterTurnId).toBe(null)
    expect(f.state.cursor?.payload.leaseOwnerId).toBe("successor")
  })

  it("serializes periodic runs and close drains the in-flight reconciliation", async () => {
    const f = fixture({ candidates: [candidate("turn-a")] })
    let unblock!: () => void
    const gate = new Promise<void>(resolve => { unblock = resolve })
    const resolver = vi.fn(async ({ waitId }: { waitId: string }) => { await gate; return { waitId, status: "ready" as const, outcome: null, dispatched: false } })
    const scheduler = startRootBudgetWaitResolver(f.pool, options({ resolve: resolver, intervalMs: 60_000 }))
    const joined = scheduler.runNow()
    await vi.waitFor(() => expect(resolver).toHaveBeenCalledTimes(1))
    expect(resolver).toHaveBeenCalledTimes(1)
    unblock()
    await joined
    await scheduler.close()
    expect(resolver).toHaveBeenCalledTimes(1)
  })
})
