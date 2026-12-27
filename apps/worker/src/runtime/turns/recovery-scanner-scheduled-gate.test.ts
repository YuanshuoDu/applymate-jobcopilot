import { describe, expect, it, vi } from "vitest"
import type { PoolClient } from "pg"
import { reclaimExpiredScheduledGateTurns } from "./recovery-scanner-scheduled-gate.js"

const now = new Date("2026-10-20T12:00:00Z")

describe("scheduled Gate recovery extraction", () => {
  it("keeps zero-budget calls query-free", async () => {
    const query = vi.fn()
    await expect(reclaimExpiredScheduledGateTurns({ query } as unknown as Pick<PoolClient, "query">, now, 0)).resolves.toEqual([])
    expect(query).not.toHaveBeenCalled()
  })

  it("retains the exact stale Gate shortlist query and bounded limit", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] })
    await expect(reclaimExpiredScheduledGateTurns({ query } as unknown as Pick<PoolClient, "query">, now, 7)).resolves.toEqual([])
    const [sql, args] = query.mock.calls[0]!
    expect(sql).toContain('execution."checkpoint" = \'gate\'')
    expect(sql).toContain('execution."state"->>\'nextStage\' = \'gate\'')
    expect(sql).toContain("LIMIT $2 FOR UPDATE OF session, turn, execution, root SKIP LOCKED")
    expect(args).toEqual([now, 7, null, null, null, null])
  })
})
