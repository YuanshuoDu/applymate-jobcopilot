import { afterEach, describe, expect, it, vi } from "vitest"
import type { PoolClient } from "pg"
import type { LeasePool } from "./lease.js"
import { reclaimExpiredTurnsWithDurableCursor } from "./recovery-scanner-cursor-store.js"

const now = new Date("2030-01-01T00:00:00.000Z")
afterEach(() => vi.unstubAllEnvs())
const cursorRows = ["reviewed_fill_terminal", "scheduled_gate", "stale_in_progress"].map(lane => ({
  acquired: true, lane, cursorUpdatedAt: null, cursorTurnId: null,
  throughUpdatedAt: null, throughTurnId: null, nextLane: 0,
}))

function poolFor(options: { enabled?: boolean; authorized?: boolean; authorizationError?: Error; rows?: unknown[] } = {}) {
  const query = vi.fn(async (sql: string) => {
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [], rowCount: 0 }
    if (sql.startsWith("SET LOCAL ROLE ")) return { rows: [] }
    if (sql.includes("pg_has_role")) return { rows: [{ enabled: options.enabled ?? true, currentUser: "worker" }] }
    if (sql.includes("applymate_recovery_scan_authorized_v1")) {
      if (options.authorizationError) throw options.authorizationError
      return { rows: [{ authorized: options.authorized ?? true }] }
    }
    if (sql.includes("applymate_recovery_scan_lock_v1")) return { rows: options.rows ?? cursorRows }
    if (sql.startsWith("SELECT to_char(turn.")) return { rows: [{ updatedAt: "2030-01-01T00:00:00.000", turnId: "high" }] }
    if (sql.includes("applymate_recovery_scan_write_v1")) return { rows: [{ applymate_recovery_scan_write_v1: true }] }
    if (sql.includes("FROM \"agent_outbox\" AS receipt")) return { rows: [] }
    if (sql.includes("WITH stale AS MATERIALIZED")) return { rows: [] }
    if (sql.includes("WITH stale AS (")) return { rows: [] }
    throw new Error(`unexpected scanner query: ${sql.slice(0, 80)}`)
  })
  const client = { query, release: vi.fn() }
  const pool = { connect: vi.fn().mockResolvedValue(client) }
  return { query, pool: pool as unknown as LeasePool, client: client as unknown as PoolClient }
}

describe("durable recovery scanner capability gate", () => {
  it("stays off by default without opening a database connection", async () => {
    vi.stubEnv("APPLYMATE_DURABLE_RECOVERY_SCANNER_ENABLED", "false")
    const fake = poolFor()
    await expect(reclaimExpiredTurnsWithDurableCursor(fake.pool, now, 3)).resolves.toBeNull()
    expect(fake.pool.connect).not.toHaveBeenCalled()
  })

  it("falls back when the current database principal lacks the explicit scanner role", async () => {
    vi.stubEnv("APPLYMATE_DURABLE_RECOVERY_SCANNER_ENABLED", "true")
    const fake = poolFor({ enabled: false })
    await expect(reclaimExpiredTurnsWithDurableCursor(fake.pool, now, 3)).resolves.toBeNull()
    expect(fake.query.mock.calls.some(([sql]) => String(sql).includes("applymate_recovery_scan_lock_v1"))).toBe(false)
    expect(fake.query.mock.calls.at(-1)?.[0]).toBe("COMMIT")
  })

  it("rejects an unapproved login before reading or writing durable scanner state", async () => {
    vi.stubEnv("APPLYMATE_DURABLE_RECOVERY_SCANNER_ENABLED", "true")
    const fake = poolFor({ authorized: false })
    await expect(reclaimExpiredTurnsWithDurableCursor(fake.pool, now, 3))
      .rejects.toThrow("recovery_scan_authorization_denied")
    const sql = fake.query.mock.calls.map(([query]) => String(query))
    expect(sql.indexOf("SET LOCAL ROLE applymate_recovery_scanner"))
      .toBeLessThan(sql.findIndex(query => query.includes("applymate_recovery_scan_authorized_v1")))
    expect(sql.some(query => query.includes("applymate_recovery_scan_lock_v1"))).toBe(false)
    expect(sql.some(query => query.includes("applymate_recovery_scan_write_v1"))).toBe(false)
    expect(sql.at(-1)).toBe("ROLLBACK")
  })

  it("rolls back if the durable login authorization check is unavailable", async () => {
    vi.stubEnv("APPLYMATE_DURABLE_RECOVERY_SCANNER_ENABLED", "true")
    const fake = poolFor({ authorizationError: new Error("synthetic authorization query error") })
    await expect(reclaimExpiredTurnsWithDurableCursor(fake.pool, now, 3))
      .rejects.toThrow("recovery_scan_authorization_unavailable")
    const sql = fake.query.mock.calls.map(([query]) => String(query))
    expect(sql.some(query => query.includes("applymate_recovery_scan_lock_v1"))).toBe(false)
    expect(sql.some(query => query.includes("applymate_recovery_scan_write_v1"))).toBe(false)
    expect(sql.at(-1)).toBe("ROLLBACK")
  })

  it("leaves both cursor and candidate work untouched when another scanner holds the scheduler row", async () => {
    vi.stubEnv("APPLYMATE_DURABLE_RECOVERY_SCANNER_ENABLED", "true")
    const fake = poolFor({ rows: [{ acquired: false, lane: null, cursorUpdatedAt: null, cursorTurnId: null,
      throughUpdatedAt: null, throughTurnId: null, nextLane: null }] })
    await expect(reclaimExpiredTurnsWithDurableCursor(fake.pool, now, 3)).resolves.toEqual([])
    expect(fake.query.mock.calls.some(([sql]) => String(sql).includes("FROM \"agent_outbox\" AS receipt"))).toBe(false)
    expect(fake.query.mock.calls.some(([sql]) => String(sql).includes("applymate_recovery_scan_write_v1"))).toBe(false)
    expect(fake.query.mock.calls.at(-1)?.[0]).toBe("COMMIT")
  })

  it("rolls back malformed persisted lane state before selecting any candidate", async () => {
    vi.stubEnv("APPLYMATE_DURABLE_RECOVERY_SCANNER_ENABLED", "true")
    const fake = poolFor({ rows: cursorRows.slice(0, 2) })
    await expect(reclaimExpiredTurnsWithDurableCursor(fake.pool, now, 3)).rejects.toThrow("recovery_scan_cursor_state_unavailable")
    expect(fake.query.mock.calls.some(([sql]) => String(sql).includes("FROM \"agent_outbox\" AS receipt"))).toBe(false)
    expect(fake.query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK")
  })

  it("projects the exact Session owner and status required by active-reviewed receipt validation", async () => {
    vi.stubEnv("APPLYMATE_DURABLE_RECOVERY_SCANNER_ENABLED", "true")
    const fake = poolFor()
    await expect(reclaimExpiredTurnsWithDurableCursor(fake.pool, now, 1)).resolves.toEqual([])
    const staleSql = fake.query.mock.calls.map(([sql]) => String(sql))
      .find(sql => sql.includes("WITH stale AS MATERIALIZED"))
    expect(staleSql).toContain('session."userId" AS "sessionUserId"')
    expect(staleSql).toContain('session."status" AS "sessionStatus"')
  })
})
