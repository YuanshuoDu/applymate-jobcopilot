import { describe, expect, it, vi } from "vitest"
import type pg from "pg"
import { withCertifiedRootTaskHistoryReadTransaction } from "./root-task-history-certified-read-transaction.js"

function fixture(initial = "4s") {
  let timeout = initial, saved = "", aborted = false, fail = ""
  const calls: string[] = []
  const query = vi.fn(async (sql: string, values?: readonly string[]) => {
    calls.push(sql)
    if (sql.startsWith("ROLLBACK TO")) {
      if (fail === "rollback") throw new Error("rollback failed")
      timeout = saved; aborted = false
      return { rows: [], command: "ROLLBACK" }
    }
    if (aborted) throw new Error("transaction aborted")
    if (sql.startsWith("SAVEPOINT")) { saved = timeout; return { rows: [], command: "SAVEPOINT" } }
    if (sql.startsWith("RELEASE")) {
      if (fail === "release") throw new Error("release failed")
      return { rows: [], command: "RELEASE" }
    }
    if (sql.includes("current_setting")) return { rows: [{ value: fail === "verify" && calls.length > 1 ? "wrong" : timeout }], command: "SELECT" }
    if (sql.includes("set_config")) {
      if (fail === "restore" && values?.[0] !== "1ms") throw new Error("restore failed")
      timeout = values?.[0] ?? ""
      return { rows: [{ value: timeout }], command: "SELECT" }
    }
    return { rows: [{ ok: true }], command: "SELECT" }
  })
  return { client: { query } as unknown as pg.PoolClient, calls, getTimeout: () => timeout,
    abort: () => { aborted = true }, fail: (mode: string) => { fail = mode } }
}
const unavailable = { status: "unavailable" as const }
const exact = { status: "exact" as const, value: "safe" }
const error = "root_task_history_certified_transaction_uncertain"

describe("private certified read transaction", () => {
  it("restores the original local lock timeout after an exact result", async () => {
    const f = fixture("2s")
    expect(await withCertifiedRootTaskHistoryReadTransaction(f.client, async () => {
      expect(f.getTimeout()).toBe("1ms")
      return exact
    })).toEqual(exact)
    expect(f.getTimeout()).toBe("2s")
    expect(f.calls.map(sql => sql.split(" ")[0])).toEqual(["SELECT", "SAVEPOINT", "SELECT", "SELECT", "RELEASE", "SELECT"])
    expect(f.calls.every(sql => !/^(INSERT|UPDATE|DELETE)/i.test(sql))).toBe(true)
  })
  it.each(["unavailable", "throw", "swallowed_sql"] as const)("recovers a usable transaction for %s", async mode => {
    const f = fixture("0")
    expect(await withCertifiedRootTaskHistoryReadTransaction(f.client, async () => {
      if (mode === "throw") throw new Error("ordinary query failure")
      if (mode === "swallowed_sql") f.abort()
      return unavailable
    })).toEqual(unavailable)
    expect(f.getTimeout()).toBe("0")
    expect(f.calls.some(sql => sql.startsWith("ROLLBACK TO SAVEPOINT"))).toBe(true)
    await expect(f.client.query("SELECT 1")).resolves.toMatchObject({ command: "SELECT" })
  })
  it("returns unavailable when restoring throws but savepoint recovery is confirmed", async () => {
    const f = fixture(); f.fail("restore")
    expect(await withCertifiedRootTaskHistoryReadTransaction(f.client, async () => exact)).toEqual(unavailable)
    expect(f.getTimeout()).toBe("4s")
    await expect(f.client.query("SELECT 1")).resolves.toMatchObject({ command: "SELECT" })
  })
  it.each(["rollback", "release", "verify"])("propagates uncertainty if %s cannot be confirmed", async fail => {
    const f = fixture(); f.fail(fail)
    const operation: () => Promise<typeof unavailable | typeof exact> = fail === "rollback" || fail === "verify" ? async () => unavailable : async () => exact
    await expect(withCertifiedRootTaskHistoryReadTransaction(f.client, operation)).rejects.toThrow(error)
  })
  it("rejects same-client reentry and propagates the uncertainty to the transaction owner", async () => {
    const f = fixture()
    await expect(withCertifiedRootTaskHistoryReadTransaction(f.client, async () =>
      withCertifiedRootTaskHistoryReadTransaction(f.client, async () => exact))).rejects.toThrow(error)
    expect(f.getTimeout()).toBe("4s")
  })
  it("does not assume a failed initial transaction can be committed", async () => {
    const f = fixture(); f.abort()
    await expect(withCertifiedRootTaskHistoryReadTransaction(f.client, async () => exact)).rejects.toThrow(error)
  })
})
