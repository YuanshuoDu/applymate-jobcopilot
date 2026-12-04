import type pg from "pg"
import { describe, expect, it, vi } from "vitest"

import { reclaimExpiredScheduledGateTurns } from "./recovery-scanner-scheduled-gate.js"

describe("scheduled Gate recovery module", () => {
  it("does not query when the shared recovery batch has no remaining capacity", async () => {
    const query = vi.fn()
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    await expect(reclaimExpiredScheduledGateTurns(client, new Date(0), 0)).resolves.toEqual([])
    expect(query).not.toHaveBeenCalled()
  })

  it("uses the caller's transaction and remaining batch bound", async () => {
    const query = vi.fn(async (_sql: string, _values: readonly unknown[]) => ({ rows: [] }))
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const now = new Date("2026-01-01T00:00:00.000Z")
    await expect(reclaimExpiredScheduledGateTurns(client, now, 3)).resolves.toEqual([])
    expect(query).toHaveBeenCalledTimes(1)
    expect(query.mock.calls[0]?.[1]).toEqual([now, 3])
  })
})
