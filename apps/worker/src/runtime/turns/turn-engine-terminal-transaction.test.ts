import type pg from "pg"
import { buildAgentSourceMaterialFenceKey } from "@jobcopilot/shared"
import { describe, expect, it, vi } from "vitest"
import { withTurnTerminalTransaction } from "./turn-engine-terminal-transaction.js"

const userId = "terminal-owner"
const tenantSql = "SELECT set_config($1, $2, true)"
const verifySourceSql = "SELECT pg_current_xact_id()::text AS transaction_id"
const confirmedCommit = { guarded: true, reviewedFillSourceFence: true, requireCommitAcknowledgement: true } as const

function transaction(verifiedId = "107", commitCommand?: string) {
  const query = vi.fn(async (sql: string, _values?: readonly unknown[]) => {
    if (sql === verifySourceSql) return { rows: [{ transaction_id: verifiedId }] }
    if (sql.includes("AS lock_acquired")) return { rows: [{ transaction_id: "107" }] }
    if (sql === "COMMIT" && commitCommand !== undefined) return { rows: [], command: commitCommand }
    if (sql === "ROLLBACK") return { rows: [], command: "ROLLBACK" }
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
  ])("preserves $begin, tenant context and unchecked COMMIT for existing callers", async ({ guarded, begin }) => {
    const fake = transaction("107", "ROLLBACK")
    const work = vi.fn(async (client: pg.PoolClient) => {
      expect(client).toBe(fake.client)
      expect(fake.query.mock.calls).toEqual([[begin], [tenantSql, ["app.user_id", userId]]])
      return "terminal result"
    })
    await expect(withTurnTerminalTransaction(fake.pool, userId, { guarded, reviewedFillSourceFence: false }, work))
      .resolves.toBe("terminal result")
    expect(fake.query.mock.calls.at(-1)).toEqual(["COMMIT"])
    expect(fake.release.mock.calls).toEqual([[]])
  })

  it("returns the private writer result when PostgreSQL confirms COMMIT", async () => {
    const fake = transaction("107", "COMMIT")
    await expect(withTurnTerminalTransaction(fake.pool, userId, confirmedCommit, async () => "terminal result"))
      .resolves.toBe("terminal result")
    expect(fake.query.mock.calls.at(-1)).toEqual(["COMMIT"])
    expect(fake.release.mock.calls).toEqual([[]])
  })

  it.each([
    { command: "ROLLBACK", release: [] },
    { command: undefined, release: [true] },
    { command: "commit", release: [true] },
  ])("rejects the private writer result for COMMIT tag $command", async ({ command, release }) => {
    const fake = transaction("107", command)
    await expect(withTurnTerminalTransaction(fake.pool, userId, confirmedCommit, async () => "terminal result"))
      .rejects.toThrow("turn_terminal_commit_unconfirmed")
    expect(fake.query.mock.calls.at(-1)).toEqual(["COMMIT"])
    expect(fake.release.mock.calls).toEqual([release])
  })

  it("discards the private connection when the COMMIT query rejects", async () => {
    const fake = transaction()
    const lostCommit = new Error("connection lost during COMMIT")
    await expect(withTurnTerminalTransaction(fake.pool, userId, confirmedCommit, async () => {
      fake.query.mockRejectedValueOnce(lostCommit)
      return "terminal result"
    })).rejects.toBe(lostCommit)
    expect(fake.query.mock.calls.at(-1)).toEqual(["COMMIT"])
    expect(fake.release.mock.calls).toEqual([[true]])
  })

  it.each([true, false])("preserves the private writer error with a rollback failure of %s", async rollbackFails => {
    const fake = transaction()
    const failedWrite = new Error("terminal write failed")
    await expect(withTurnTerminalTransaction(fake.pool, userId, confirmedCommit, async () => {
      if (rollbackFails) fake.query.mockRejectedValueOnce(new Error("rollback connection lost"))
      throw failedWrite
    })).rejects.toBe(failedWrite)
    expect(fake.query.mock.calls.at(-1)).toEqual(["ROLLBACK"])
    expect(fake.release.mock.calls).toEqual([rollbackFails ? [true] : []])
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
