import { describe, expect, it, vi } from "vitest"
import type { LeasePool } from "./lease.js"
import { nominateExpiredActiveReviewedFillTurns, nominatePendingActiveReviewedFillDispatches } from "./active-reviewed-fill-recovery-nomination.js"

function pool(resultRows: Record<string, unknown>[], fail = false) {
  const calls: Array<[string, unknown[]?]> = []
  const client = {
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      calls.push([sql, values])
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 1 }
      if (fail) throw new Error("nomination unavailable")
      return { rows: resultRows, rowCount: resultRows.length }
    }),
    release: vi.fn(),
  }
  return { pool: { connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool, client, calls }
}

describe("bounded Active Fill recovery nomination", () => {
  it("reads only expired Turn identity hints and advances past a malformed identity row", async () => {
    const fake = pool([
      { userId: "user-a", sessionId: "session-a", turnId: "turn-a" },
      { userId: " user-b", sessionId: "session-b", turnId: "turn-b" },
    ])
    const now = new Date("2026-12-05T12:00:00.000Z")
    const page = await nominateExpiredActiveReviewedFillTurns(fake.pool, now, 2, "turn-prior")

    expect(page).toEqual({ rows: [{ userId: "user-a", sessionId: "session-a", turnId: "turn-a" }], nextCursor: "turn-b" })
    expect(fake.calls[1]).toEqual([
      expect.stringContaining("public.nominate_active_reviewed_fill_expired_turn_candidates($1::text,$2::timestamptz,$3::integer)"),
      ["turn-prior", now, 2],
    ])
    expect(fake.calls[1]?.[0]).not.toMatch(/payload|body|content|FOR UPDATE|UPDATE/i)
  })

  it("reads only pending-dispatch identity hints and keeps the opaque cursor", async () => {
    const fake = pool([{ userId: "user-b", sessionId: "session-b", turnId: "turn-b", dispatchId: "dispatch-b" }])
    const scanStartedAt = new Date("2026-12-05T12:00:00.000Z")
    const page = await nominatePendingActiveReviewedFillDispatches(fake.pool, 1, "dispatch-a", scanStartedAt)

    expect(page).toEqual({
      rows: [{ userId: "user-b", sessionId: "session-b", turnId: "turn-b", dispatchId: "dispatch-b" }],
      nextCursor: "dispatch-b",
    })
    expect(fake.calls[1]).toEqual([
      expect.stringContaining("public.nominate_active_reviewed_fill_pending_dispatch_candidates($1::text,$2::timestamptz,$3::integer)"),
      ["dispatch-a", scanStartedAt, 1],
    ])
    expect(fake.calls[1]?.[0]).not.toMatch(/payload|body|content|FOR UPDATE|UPDATE/i)
  })

  it("fails closed without falling back to a direct table scan when nomination is unavailable", async () => {
    const fake = pool([], true)
    await expect(nominatePendingActiveReviewedFillDispatches(fake.pool, 5, null, new Date("2026-12-05T12:00:00.000Z")))
      .resolves.toEqual({ rows: [], nextCursor: null })
    expect(fake.calls.filter(([sql]) => !["BEGIN", "COMMIT", "ROLLBACK"].includes(sql))).toHaveLength(1)
    expect(fake.calls.at(-1)?.[0]).toBe("ROLLBACK")
  })

  it("rejects invalid limits, dates, and cursors before connecting", async () => {
    const fake = pool([])
    await expect(nominatePendingActiveReviewedFillDispatches(fake.pool, 51, null, new Date())).rejects.toThrow("bounded")
    await expect(nominatePendingActiveReviewedFillDispatches(fake.pool, 1, " ", new Date())).rejects.toThrow("cursor")
    expect(() => nominatePendingActiveReviewedFillDispatches(fake.pool, 1, null, new Date(Number.NaN))).toThrow("scan start")
    expect(() => nominateExpiredActiveReviewedFillTurns(fake.pool, new Date(Number.NaN), 1, null)).toThrow("cutoff")
    expect(fake.pool.connect).not.toHaveBeenCalled()
  })
})
