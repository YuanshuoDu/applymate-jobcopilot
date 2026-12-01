import { describe, expect, it, vi } from "vitest"
import { invalidateRootTaskHistoryEligibleRekeyFence } from "./root-task-history-eligible-rekey-fence.js"

type Client = Parameters<typeof invalidateRootTaskHistoryEligibleRekeyFence>[0]
type Row = Record<string, unknown>
type Result = { rows: Row[]; rowCount: number }
type Call = { sql: string; values: readonly unknown[] }
const MAX_GENERATION = "9223372036854775807"

function client(initial: Record<string, string> = {}) {
  const generations = new Map(Object.entries(initial)), calls: Call[] = []
  let beforeTransaction: Map<string, string> | null = null
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []): Promise<Result> => {
    calls.push({ sql, values })
    if (sql === "BEGIN") { beforeTransaction = new Map(generations); return { rows: [], rowCount: 0 } }
    if (sql === "COMMIT") { beforeTransaction = null; return { rows: [], rowCount: 0 } }
    if (sql === "ROLLBACK") {
      generations.clear()
      for (const [userId, value] of beforeTransaction ?? []) generations.set(userId, value)
      beforeTransaction = null
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes("pg_advisory_xact_lock")) return { rows: [], rowCount: 1 }
    if (sql.includes("pg_current_xact_id")) return { rows: [{ xid8: "73" }], rowCount: 1 }
    if (sql.startsWith('SELECT "userId"')) {
      const userId = String(values[0]), generation = generations.get(userId)
      return generation === undefined ? { rows: [], rowCount: 0 }
        : { rows: [{ userId, semanticsVersion: values[1], generation }], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO "agent_root_history_eligible_source_generations"')) {
      const userId = String(values[0]), current = generations.get(userId)
      if (current === MAX_GENERATION) return { rows: [], rowCount: 0 }
      const next = current === undefined ? "1" : (BigInt(current) + 1n).toString()
      generations.set(userId, next)
      return { rows: [{ userId, semanticsVersion: values[1], generation: next }], rowCount: 1 }
    }
    throw new Error("Unexpected rekey-fence query")
  })
  return { client: { query } as unknown as Client, calls, generations, query }
}

describe("private Objective rekey generation fence", () => {
  it("locks unique owners in UTF-8 byte order before reading or bumping existing generations", async () => {
    const fake = client({ "owner-Z": "5", "owner-Å": "41" })
    await fake.client.query("BEGIN")

    await invalidateRootTaskHistoryEligibleRekeyFence(fake.client, ["owner-Å", "owner-Z", "owner-a", "owner-Z"])

    const lockIndexes = fake.calls.flatMap((call, index) => call.sql.includes("pg_advisory_xact_lock") ? [index] : [])
    const firstGenerationRead = fake.calls.findIndex(call => call.sql.startsWith('SELECT "userId"'))
    expect(lockIndexes.map(index => fake.calls[index]!.values[1])).toEqual(["owner-Z", "owner-a", "owner-Å"])
    expect(firstGenerationRead).toBeGreaterThan(Math.max(...lockIndexes))
    expect(fake.calls.filter(call => call.sql.startsWith("INSERT INTO")).map(call => call.values[0])).toEqual(["owner-Z", "owner-Å"])
    expect(fake.generations.get("owner-Z")).toBe("6")
    expect(fake.generations.has("owner-a")).toBe(false)
    expect(fake.generations.get("owner-Å")).toBe("42")
  })

  it("keeps all owner bumps in the page transaction when a later bump fails", async () => {
    const fake = client({ "owner-a": "9", "owner-b": MAX_GENERATION })
    await fake.client.query("BEGIN")

    await expect(invalidateRootTaskHistoryEligibleRekeyFence(fake.client, ["owner-b", "owner-a"]))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.generations.get("owner-a")).toBe("10")
    await fake.client.query("ROLLBACK")

    expect(fake.generations.get("owner-a")).toBe("9")
    expect(fake.generations.get("owner-b")).toBe(MAX_GENERATION)
  })

  it("rejects malformed owners before acquiring any chronology lock", async () => {
    const fake = client()

    await expect(invalidateRootTaskHistoryEligibleRekeyFence(fake.client, [" owner-1"]))
      .rejects.toMatchObject({ code: "persistence_conflict" })

    expect(fake.query).not.toHaveBeenCalled()
  })
})
