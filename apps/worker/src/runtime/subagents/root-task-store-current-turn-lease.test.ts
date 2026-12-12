import { describe, expect, it, vi } from "vitest"
import type pg from "pg"
import { lockAndReadCurrentRootTaskTurnLease } from "./root-task-store-current-turn-lease.js"

const lease = {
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
      { rows: [{ rootTaskId: "root-1" }], rowCount: 1 },
      { rows: [{ rootTaskId: "root-1", leaseExpiresAt: currentExpiry, leaseLive: true }], rowCount: 1 },
    ])
    await expect(lockAndReadCurrentRootTaskTurnLease({ client: db, lease, now })).resolves.toEqual({
      rootTaskId: "root-1", leaseExpiresAt: currentExpiry,
    })
    expect(db.calls).toHaveLength(2)
    expect(db.calls[0]?.[0]).toContain("FOR UPDATE")
    expect(db.calls[1]?.[0]).toContain("GREATEST($6::timestamptz, clock_timestamp())")
    expect(db.calls[1]?.[0]).toContain('"leaseOwnerId" = $4 AND "leaseVersion" = $5')
  })

  it("rejects an expiry that became stale while waiting for the locked Turn", async () => {
    const db = client([
      { rows: [{ rootTaskId: "root-1" }], rowCount: 1 },
      { rows: [{ rootTaskId: "root-1", leaseExpiresAt: new Date("2026-09-07T00:00:31.000Z"), leaseLive: false }], rowCount: 1 },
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
      { rows: [{ rootTaskId: "root-1" }], rowCount: 1 },
      { rows: [{ rootTaskId: "root-2", leaseExpiresAt: new Date("2026-09-07T00:05:00.000Z"), leaseLive: true }], rowCount: 1 },
    ])
    await expect(lockAndReadCurrentRootTaskTurnLease({ client: db, lease, now })).resolves.toBeNull()
  })

  it("rejects a missing Root link field instead of treating it as an unlinked Turn", async () => {
    const db = client([
      { rows: [{}], rowCount: 1 },
      { rows: [{ leaseExpiresAt: new Date("2026-09-07T00:05:00.000Z"), leaseLive: true }], rowCount: 1 },
    ])
    await expect(lockAndReadCurrentRootTaskTurnLease({ client: db, lease, now })).resolves.toBeNull()
    expect(db.calls).toHaveLength(1)
  })
})
