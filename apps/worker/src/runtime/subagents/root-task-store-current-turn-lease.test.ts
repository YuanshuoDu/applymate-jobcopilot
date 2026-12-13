import { describe, expect, it, vi } from "vitest"
import type pg from "pg"
import type { TurnLease } from "../turns/lease.js"
import { lockAndReadCurrentRootTaskTurnLease, lockOpenRootTaskSession, rootTaskTransaction } from "./root-task-store-current-turn-lease.js"

const lease: TurnLease = {
  turnId: "turn-1", sessionId: "session-1", userId: "user-1", ownerId: "worker-1", leaseVersion: 3,
  leaseStartedAt: new Date("2026-09-07T00:00:00.000Z"), leaseExpiresAt: new Date("2026-09-07T00:01:00.000Z"),
}
const now = new Date("2026-09-07T00:00:30.000Z")
function client(results: Readonly<{ rows: Record<string, unknown>[]; rowCount: number }>[]) {
  const calls: unknown[][] = []
  const query = vi.fn(async (...args: unknown[]) => {
    calls.push(args)
    return results.shift() ?? { rows: [], rowCount: 0 }
  })
  return { query: query as unknown as pg.PoolClient["query"], calls }
}

describe("lockAndReadCurrentRootTaskTurnLease", () => {
  it("locks the exact Turn before reading its current heartbeat expiry", async () => {
    const currentExpiry = new Date("2026-09-07T00:05:00.000Z")
    const db = client([
      { rows: [{ rootTaskId: "root-1", leaseStartedAt: lease.leaseStartedAt }], rowCount: 1 },
      { rows: [{ rootTaskId: "root-1", leaseStartedAt: lease.leaseStartedAt, leaseExpiresAt: currentExpiry, leaseLive: true }], rowCount: 1 },
    ])
    await expect(lockAndReadCurrentRootTaskTurnLease({ client: db, lease, now })).resolves.toEqual({
      rootTaskId: "root-1", leaseStartedAt: lease.leaseStartedAt, leaseExpiresAt: currentExpiry,
    })
    expect(db.calls).toHaveLength(2)
    expect(db.calls[0]?.[0]).toContain("FOR UPDATE")
    expect(db.calls[1]?.[0]).toContain("GREATEST($6::timestamptz, clock_timestamp())")
    expect(db.calls[1]?.[0]).toContain('"leaseOwnerId" = $4 AND "leaseVersion" = $5')
    expect(db.calls[1]?.[0]).toContain('"leaseStartedAt" = $7')
    const lockValues = db.calls[0]?.[1]
    if (!Array.isArray(lockValues)) throw new Error("fixture_lock_values_missing")
    expect(lockValues).toHaveLength(7)
    expect(lockValues[6]).toEqual(lease.leaseStartedAt)
  })

  it("rejects an expiry that became stale while waiting for the locked Turn", async () => {
    const db = client([
      { rows: [{ rootTaskId: "root-1", leaseStartedAt: lease.leaseStartedAt }], rowCount: 1 },
      { rows: [{ rootTaskId: "root-1", leaseStartedAt: lease.leaseStartedAt, leaseExpiresAt: new Date("2026-09-07T00:00:31.000Z"), leaseLive: false }], rowCount: 1 },
    ])
    await expect(lockAndReadCurrentRootTaskTurnLease({ client: db, lease, now })).resolves.toBeNull()
    expect(db.calls[0]?.[0]).toContain('"leaseExpiresAt" > $6')
    expect(db.calls[1]?.[0]).toContain("clock_timestamp()")
  })

  it("does not run the post-lock check when the exact Turn row was not locked", async () => {
    const db = client([{ rows: [], rowCount: 0 }])
    await expect(lockAndReadCurrentRootTaskTurnLease({ client: db, lease, now })).resolves.toBeNull()
    expect(db.calls).toHaveLength(1)
  })

  it("rejects a changed Root link after the locked snapshot", async () => {
    const db = client([
      { rows: [{ rootTaskId: "root-1", leaseStartedAt: lease.leaseStartedAt }], rowCount: 1 },
      { rows: [{ rootTaskId: "root-2", leaseStartedAt: lease.leaseStartedAt, leaseExpiresAt: new Date("2026-09-07T00:05:00.000Z"), leaseLive: true }], rowCount: 1 },
    ])
    await expect(lockAndReadCurrentRootTaskTurnLease({ client: db, lease, now })).resolves.toBeNull()
  })

  it("rejects a missing Root link field instead of treating it as an unlinked Turn", async () => {
    const db = client([
      { rows: [{}], rowCount: 1 },
      { rows: [{ leaseStartedAt: lease.leaseStartedAt, leaseExpiresAt: new Date("2026-09-07T00:05:00.000Z"), leaseLive: true }], rowCount: 1 },
    ])
    await expect(lockAndReadCurrentRootTaskTurnLease({ client: db, lease, now })).resolves.toBeNull()
    expect(db.calls).toHaveLength(1)
  })

  it("rejects a same-owner claim when its lease start changed", async () => {
    const changedStart = new Date("2026-09-07T00:00:01.000Z")
    const db = client([{ rows: [{ rootTaskId: "root-1", leaseStartedAt: changedStart }], rowCount: 1 }])
    await expect(lockAndReadCurrentRootTaskTurnLease({ client: db, lease, now })).resolves.toBeNull()
    expect(db.calls).toHaveLength(1)
  })
})


describe("rootTaskTransaction", () => {
  it("rolls back work that fails before commit and releases the client", async () => {
    const db = client([]), pool = { connect: vi.fn(async () => ({ ...db, release: vi.fn() })) } as unknown as pg.Pool
    await expect(rootTaskTransaction(pool, lease.userId, async () => { throw new Error("fixture_invalid_root") })).rejects.toThrow("fixture_invalid_root")
    expect(db.calls.map(call => call[0])).toEqual(["BEGIN", "SELECT set_config($1, $2, true)", "ROLLBACK"])
  })

  it("locks only the exact active owner Session", async () => {
    const db = client([{ rows: [{ id: lease.sessionId }], rowCount: 1 }])
    await expect(lockOpenRootTaskSession({ query: db.query } as pg.PoolClient, lease)).resolves.toBeUndefined()
    expect(db.calls[0]?.[0]).toContain('"status" NOT IN (\'aborted\', \'archived\') FOR UPDATE')
  })
})
