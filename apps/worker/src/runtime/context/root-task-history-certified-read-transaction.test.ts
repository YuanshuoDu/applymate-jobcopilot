import { describe, expect, it } from "vitest"
import { withBoundCertifiedSourceLock } from "./root-task-history-certified-read-transaction.js"

type Queryable = Parameters<typeof withBoundCertifiedSourceLock>[0]
type Reply = { rows: Record<string, unknown>[]; rowCount: number; command: string }

function clientFixture(options: { lockTimeout?: boolean; failRollback?: boolean } = {}) {
  const outerTimeout = "23ms"
  let lockTimeout = outerTimeout
  let savepointTimeout: string | undefined
  let aborted = false
  const calls: string[] = []
  const configuredTimeouts: string[] = []
  const reply = (rows: Record<string, unknown>[] = [], command = "SELECT"): Reply => ({ rows, rowCount: rows.length, command })
  const query = async (sql: string, values: readonly unknown[] = []): Promise<Reply> => {
    calls.push(sql)
    if (sql === "SAVEPOINT root_task_history_certified_source_lock") {
      savepointTimeout = lockTimeout
      return reply([], "SAVEPOINT")
    }
    if (sql === `SELECT current_setting('lock_timeout') AS "lockTimeout"`) {
      if (aborted) throw new Error("savepoint requires recovery")
      return reply([{ lockTimeout }])
    }
    if (sql.startsWith(`SELECT set_config('lock_timeout'`)) {
      if (aborted) throw new Error("savepoint requires recovery")
      lockTimeout = String(values[0])
      configuredTimeouts.push(lockTimeout)
      return reply([{ lockTimeout }])
    }
    if (sql === "SELECT source proof") {
      if (options.lockTimeout) {
        aborted = true
        throw Object.assign(new Error("lock wait exceeded"), { code: "55P03" })
      }
      return reply([{ source: "exact" }])
    }
    if (sql.startsWith("ROLLBACK TO SAVEPOINT")) {
      if (options.failRollback) throw new Error("cleanup not confirmed")
      lockTimeout = savepointTimeout ?? lockTimeout
      aborted = false
      return reply([], "ROLLBACK")
    }
    if (sql.startsWith("RELEASE SAVEPOINT")) return reply([], "RELEASE")
    if (sql === "SELECT ordinary follow-up") return reply([{ usable: true }])
    throw new Error("unexpected query")
  }
  return { client: { query } as unknown as Queryable, calls, configuredTimeouts, outerTimeout, query, get lockTimeout() { return lockTimeout } }
}

describe("bounded certified source lock transaction", () => {
  it("sets only a 1ms lock acquisition bound and restores the exact caller timeout after success", async () => {
    const fake = clientFixture()
    const result = await withBoundCertifiedSourceLock(fake.client, async () => {
      await fake.query("SELECT source proof")
      return "proved"
    })
    expect(result).toEqual({ status: "read", value: "proved" })
    expect(fake.calls).toEqual([
      "SAVEPOINT root_task_history_certified_source_lock",
      `SELECT current_setting('lock_timeout') AS "lockTimeout"`,
      `SELECT set_config('lock_timeout', $1, true) AS "lockTimeout"`,
      "SELECT source proof",
      `SELECT set_config('lock_timeout', $1, true) AS "lockTimeout"`,
      `SELECT current_setting('lock_timeout') AS "lockTimeout"`,
      "RELEASE SAVEPOINT root_task_history_certified_source_lock",
    ])
    expect(fake.configuredTimeouts).toEqual(["1ms", fake.outerTimeout])
    expect(fake.lockTimeout).toBe(fake.outerTimeout)
  })

  it("recovers a lock timeout at the savepoint and leaves the caller transaction usable", async () => {
    const fake = clientFixture({ lockTimeout: true })
    const result = await withBoundCertifiedSourceLock(fake.client, () => fake.query("SELECT source proof"))
    expect(result).toEqual({ status: "lock_timeout" })
    expect(fake.calls).toContain("ROLLBACK TO SAVEPOINT root_task_history_certified_source_lock")
    expect(fake.lockTimeout).toBe(fake.outerTimeout)
    await expect(fake.query("SELECT ordinary follow-up")).resolves.toMatchObject({ rows: [{ usable: true }] })
  })

  it("does not misclassify other database failures and fails closed if savepoint recovery is uncertain", async () => {
    const failed = clientFixture()
    const error = Object.assign(new Error("statement cancelled"), { code: "57014" })
    await expect(withBoundCertifiedSourceLock(failed.client, async () => { throw error })).rejects.toBe(error)
    expect(failed.lockTimeout).toBe(failed.outerTimeout)

    const uncertain = clientFixture({ lockTimeout: true, failRollback: true })
    await expect(withBoundCertifiedSourceLock(uncertain.client, () => uncertain.query("SELECT source proof")))
      .rejects.toMatchObject({ code: "persistence_conflict" })
  })
})
