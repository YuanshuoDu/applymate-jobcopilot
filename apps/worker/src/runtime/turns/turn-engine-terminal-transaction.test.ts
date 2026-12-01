import type pg from "pg"
import { buildAgentSourceMaterialFenceKey } from "@jobcopilot/shared"
import { describe, expect, it, vi } from "vitest"
import { withTurnTerminalTransaction } from "./turn-engine-terminal-transaction.js"

const userId = "terminal-owner"
const tenantSql = "SELECT set_config($1, $2, true)"
const verifySourceSql = "SELECT pg_current_xact_id()::text AS transaction_id"

function transaction(verifiedId = "107") {
  const query = vi.fn(async (sql: string, _values?: readonly unknown[]) => {
    if (sql === verifySourceSql) return { rows: [{ transaction_id: verifiedId }] }
    if (sql.includes("AS lock_acquired")) return { rows: [{ transaction_id: "107" }] }
    return { rows: [] }
  })
  const release = vi.fn()
  const client = { query, release } as unknown as pg.PoolClient
  const pool = { connect: vi.fn(async () => client) } as unknown as Pick<pg.Pool, "connect">
  return { pool, client, query, release }
}

describe("withTurnTerminalTransaction", () => {
  it.each([
    { guarded: false, begin: "BEGIN" },
    { guarded: true, begin: "BEGIN ISOLATION LEVEL READ COMMITTED" },
  ])("preserves $begin and tenant context without the reviewed opt-in", async ({ guarded, begin }) => {
    const fake = transaction()
    const work = vi.fn(async (client: pg.PoolClient) => {
      expect(client).toBe(fake.client)
      expect(fake.query.mock.calls).toEqual([[begin], [tenantSql, ["app.user_id", userId]]])
      return "terminal result"
    })
    await expect(withTurnTerminalTransaction(fake.pool, userId, { guarded, reviewedFillSourceFence: false }, work))
      .resolves.toBe("terminal result")
    expect(fake.query.mock.calls.at(-1)).toEqual(["COMMIT"])
    expect(fake.release).toHaveBeenCalledOnce()
  })

  it("rolls back and releases the client without entering the writer if the source lock cannot be verified", async () => {
    const fake = transaction("108")
    const work = vi.fn()
    await expect(withTurnTerminalTransaction(fake.pool, userId, { guarded: true, reviewedFillSourceFence: true }, work))
      .rejects.toThrow("source material fence transaction verification failed")
    expect(fake.query.mock.calls).toEqual([
      ["BEGIN ISOLATION LEVEL READ COMMITTED"],
      [tenantSql, ["app.user_id", userId]],
      [expect.stringContaining("AS lock_acquired"), [buildAgentSourceMaterialFenceKey(userId)]],
      [verifySourceSql],
      ["ROLLBACK"],
    ])
    expect(work).not.toHaveBeenCalled()
    expect(fake.release).toHaveBeenCalledOnce()
  })
})
