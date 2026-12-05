import { describe, expect, it, vi } from "vitest"

import { hasReservedTurnDispatchOwner, inspectTurnDispatchJob, turnDispatchKey, turnJobId, withTransaction } from "./recovery-scanner-common.js"
import type { LeasePool } from "./lease.js"

describe("recovery scanner shared helpers", () => {
  it("creates stable dispatch keys and colon-free queue job IDs", () => {
    expect(turnDispatchKey("turn_1")).toBe("turn-dispatch:turn_1")
    expect(turnJobId("turn:one", 2)).toBe(`agent-turn-${Buffer.from("turn:one").toString("base64url")}-2`)
    expect(() => turnJobId("turn_1", -1)).toThrow(RangeError)
  })

  it("recognizes malformed reserved payloads without invoking accessors", () => {
    expect(hasReservedTurnDispatchOwner({ ownerId: "active-reviewed-fill-recovery:" })).toBe(true)
    expect(hasReservedTurnDispatchOwner({ ownerId: "active-reviewed-fill-recovery:x", extra: true })).toBe(true)
    expect(hasReservedTurnDispatchOwner({ ownerId: "ordinary" })).toBe(false)
    const accessor = Object.defineProperty({}, "ownerId", { get: () => { throw new Error("must not run") } })
    expect(hasReservedTurnDispatchOwner(accessor)).toBe(false)
  })

  it("proves missing only by exact undefined and treats every exact extant state as present", async () => {
    const payload = { turnId: "turn-1", sessionId: "session-1", ownerId: "private-owner" }
    const missing = { add: vi.fn(), getJob: vi.fn().mockResolvedValue(undefined) }
    await expect(inspectTurnDispatchJob(missing, "job-1", payload)).resolves.toBe("missing")
    for (const state of ["waiting", "active", "completed", "failed", "unknown"]) {
      const getState = vi.fn().mockResolvedValue(state)
      const queue = { add: vi.fn(), getJob: vi.fn().mockResolvedValue({ id: "job-1", data: payload, getState }) }
      await expect(inspectTurnDispatchJob(queue, "job-1", payload)).resolves.toBe("present")
      expect(getState).not.toHaveBeenCalled()
    }
  })

  it("holds unavailable queue lookups, malformed jobs and identity mismatches", async () => {
    const payload = { turnId: "turn-1", sessionId: "session-1", ownerId: "private-owner" }
    const cases = [
      { add: vi.fn() },
      { add: vi.fn(), getJob: vi.fn().mockResolvedValue(null) },
      { add: vi.fn(), getJob: vi.fn().mockRejectedValue(new Error("redis")) },
      { add: vi.fn(), getJob: vi.fn().mockResolvedValue({ id: "other", data: payload }) },
      { add: vi.fn(), getJob: vi.fn().mockResolvedValue({ id: "job-1", data: { ...payload, ownerId: "other" } }) },
    ]
    for (const queue of cases) await expect(inspectTurnDispatchJob(queue, "job-1", payload)).resolves.toBe("unavailable")
  })

  it("commits successful work and rolls back failures while releasing the client", async () => {
    const client = { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 1 }), release: vi.fn() }
    const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool
    await expect(withTransaction(pool, async () => "done")).resolves.toBe("done")
    expect(client.query.mock.calls.map(([sql]) => sql)).toEqual(["BEGIN", "COMMIT"])
    expect(client.release).toHaveBeenCalledOnce()

    client.query.mockClear()
    client.query.mockImplementation(async (sql: string) => {
      if (sql === "COMMIT") throw new Error("commit failed")
      return { rows: [], rowCount: 1 }
    })
    await expect(withTransaction(pool, async () => "done")).rejects.toThrow("commit failed")
    expect(client.query.mock.calls.map(([sql]) => sql)).toEqual(["BEGIN", "COMMIT", "ROLLBACK"])
    expect(client.release).toHaveBeenCalledTimes(2)
  })
})
