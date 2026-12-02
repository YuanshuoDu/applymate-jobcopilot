import { describe, expect, it, vi } from "vitest"
import { invalidateRootTaskHistoryEligibleRekeyFence } from "./root-task-history-eligible-rekey-fence.js"
import {
  EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION, EXPLICIT_OBJECTIVE_TURN_FILTER_VALUES, rootTaskHistoryExplicitObjectiveTurnPredicate,
} from "./root-task-history-origin.js"

type Client = Parameters<typeof invalidateRootTaskHistoryEligibleRekeyFence>[0]
type Row = Record<string, unknown>
type Result = { rows: Row[]; rowCount: number }
type Call = { sql: string; values: readonly unknown[] }
const identity = (userId: string, turnId = userId) => ({ userId, sessionId: "session-" + userId, turnId, rootTaskId: "root-" + turnId })

function client(initial: Record<string, string> = {}, explicitTurns: readonly string[] = [], failedCas?: string) {
  const generations = new Map(Object.entries(initial)), calls: Call[] = []
  let beforeTransaction: Map<string, string> | null = null
  const result = (rows: Row[] = []) => ({ rows, rowCount: rows.length })
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []): Promise<Result> => {
    calls.push({ sql, values })
    if (sql === "BEGIN") { beforeTransaction = new Map(generations); return result() }
    if (sql === "COMMIT") { beforeTransaction = null; return result() }
    if (sql === "ROLLBACK") {
      generations.clear()
      for (const [key, value] of beforeTransaction ?? []) generations.set(key, value)
      beforeTransaction = null
      return result()
    }
    if (sql.includes("pg_advisory_xact_lock")) return { rows: [], rowCount: 1 }
    if (sql.includes("pg_current_xact_id")) return result([{ xid8: "73" }])
    if (sql.startsWith('SELECT DISTINCT turn."userId"')) {
      const page = JSON.parse(String(values[0])) as ReturnType<typeof identity>[]
      expect(values.slice(1)).toEqual(EXPLICIT_OBJECTIVE_TURN_FILTER_VALUES)
      expect(sql).toContain(rootTaskHistoryExplicitObjectiveTurnPredicate("$2", "$3"))
      expect(sql).toContain('turn."rootTaskId"=page."rootTaskId"')
      expect(sql).toContain('root."status"=turn."status"')
      return result([...new Set(page.filter(row => explicitTurns.includes(row.turnId)).map(row => row.userId))]
        .map(userId => ({ userId })))
    }
    const [userId, semanticsVersion, previous] = values
    const key = String(userId) + ":" + String(semanticsVersion)
    const generation = generations.get(key)
    if (sql.startsWith('SELECT "userId"')) {
      expect(sql).toContain("FOR UPDATE")
      return generation === undefined ? result() : result([{ userId, semanticsVersion, generation,
        ...(semanticsVersion === EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION ? { consentVersion: 4 } : {}) }])
    }
    if (sql.startsWith('UPDATE "agent_root_history_eligible_source_generations"')) {
      expect(sql).toContain('"generation"=$3::bigint')
      if (key === failedCas || generation === undefined || generation !== previous) return result()
      const next = (BigInt(generation) + 1n).toString()
      generations.set(key, next)
      return result([{ userId, semanticsVersion, generation: next }])
    }
    throw new Error("Unexpected rekey-fence query")
  })
  return { client: { query } as unknown as Client, calls, generations, query }
}

describe("private Objective rekey generation fence", () => {
  it("locks all page owners in byte order before fencing existing v2 then matching v3 domains", async () => {
    const fake = client({ "owner-Z:2": "5", "owner-Z:3": "8", "owner-a:3": "24", "owner-Å:2": "41" }, ["explicit-z", "explicit-a-ring"])
    await fake.client.query("BEGIN")
    const page = [identity("owner-Å", "explicit-a-ring"), identity("owner-Z", "explicit-z"), identity("owner-a"), identity("owner-Z", "ordinary-z")]
    await invalidateRootTaskHistoryEligibleRekeyFence(fake.client, page)
    const lockIndexes = fake.calls.flatMap((call, index) => call.sql.includes("pg_advisory_xact_lock") ? [index] : [])
    const relevanceIndex = fake.calls.findIndex(call => call.sql.startsWith("SELECT DISTINCT"))
    const firstGenerationRead = fake.calls.findIndex(call => call.sql.startsWith('SELECT "userId"'))
    expect(lockIndexes.map(index => fake.calls[index]!.values[1])).toEqual(["owner-Z", "owner-a", "owner-Å"])
    expect(relevanceIndex).toBeGreaterThan(Math.max(...lockIndexes))
    expect(firstGenerationRead).toBeGreaterThan(relevanceIndex)
    expect(JSON.parse(String(fake.calls[relevanceIndex]?.values[0]))).toEqual(page)
    expect(fake.calls.filter(call => call.sql.startsWith('SELECT "userId"')).map(call => call.values)).toEqual([
      ["owner-Z", 2], ["owner-Z", 3], ["owner-a", 2], ["owner-Å", 2], ["owner-Å", 3],
    ])
    expect(fake.calls.filter(call => call.sql.startsWith("UPDATE")).map(call => call.values.slice(0, 3))).toEqual([
      ["owner-Z", 2, "5"], ["owner-Z", 3, "8"], ["owner-Å", 2, "41"],
    ])
    expect(Object.fromEntries(fake.generations)).toEqual({ "owner-Z:2": "6", "owner-Z:3": "9", "owner-a:3": "24", "owner-Å:2": "42" })
  })

  it("rolls back earlier owner and domain advances when the final v3 CAS fails", async () => {
    const initial = { "owner-a:2": "9", "owner-a:3": "10", "owner-b:2": "20", "owner-b:3": "21" }
    const fake = client(initial, ["owner-b", "owner-a"], "owner-b:3")
    await fake.client.query("BEGIN")
    await expect(invalidateRootTaskHistoryEligibleRekeyFence(fake.client, [identity("owner-b"), identity("owner-a")]))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(Object.fromEntries(fake.generations)).toEqual({ "owner-a:2": "10", "owner-a:3": "11", "owner-b:2": "21", "owner-b:3": "21" })
    await fake.client.query("ROLLBACK")
    expect(Object.fromEntries(fake.generations)).toEqual(initial)
  })

  it("never initializes an absent v2 generation when only a matching v3 generation exists", async () => {
    const fake = client({ "owner-a:3": "27" }, ["owner-a"])
    await fake.client.query("BEGIN")
    await invalidateRootTaskHistoryEligibleRekeyFence(fake.client, [identity("owner-a")])
    expect(Object.fromEntries(fake.generations)).toEqual({ "owner-a:3": "28" })
  })

  it("fails closed on generation overflow before an UPDATE", async () => {
    const fake = client({ "owner-a:2": "9223372036854775807" })
    await expect(invalidateRootTaskHistoryEligibleRekeyFence(fake.client, [identity("owner-a")]))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.calls.some(call => call.sql.startsWith("UPDATE"))).toBe(false)
  })

  it("rejects malformed or oversized pages before acquiring any chronology lock", async () => {
    const fake = client()
    await expect(invalidateRootTaskHistoryEligibleRekeyFence(fake.client, [identity(" owner-1")]))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    await expect(invalidateRootTaskHistoryEligibleRekeyFence(fake.client, Array.from({ length: 101 }, () => identity("owner-1"))))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.query).not.toHaveBeenCalled()
  })
})
