import { describe, expect, it, vi } from "vitest"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { acquireRootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import {
  bumpRootTaskHistoryEligibleSourceGeneration, readRootTaskHistoryEligibleSourceGeneration,
  readRootTaskHistoryEligibleSourceGenerationForUpdate,
} from "./root-task-history-eligible-generation.js"

type Client = Parameters<typeof readRootTaskHistoryEligibleSourceGeneration>[0]
type Scope = Parameters<typeof readRootTaskHistoryEligibleSourceGeneration>[1]
const scope = { userId: "owner-1", semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }
const foreignScope = { ...scope, userId: "owner-2" }
const maxGeneration = "9223372036854775807"

function transactionClient(initial?: string, bumpError?: Error) {
  let xid8 = "100", generation = initial, generationBeforeTransaction = initial
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    if (sql === "BEGIN") { generationBeforeTransaction = generation; return { rows: [], rowCount: 0 } }
    if (sql === "ROLLBACK") { generation = generationBeforeTransaction; return { rows: [], rowCount: 0 } }
    if (sql.includes("pg_advisory_xact_lock")) return { rows: [], rowCount: 1 }
    if (sql.includes("pg_current_xact_id")) return { rows: [{ xid8 }], rowCount: 1 }
    if (sql.startsWith('SELECT "userId"')) {
      expect(sql).toContain('"userId" = $1 AND "semanticsVersion" = $2')
      expect(sql).toContain('"generation"::text')
      if (values[0] !== scope.userId || values[1] !== scope.semanticsVersion || generation === undefined) {
        return { rows: [], rowCount: 0 }
      }
      return { rows: [{ ...scope, generation }], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO "agent_root_history_eligible_source_generations"')) {
      expect(values).toEqual([scope.userId, scope.semanticsVersion])
      expect(sql).toContain('VALUES ($1, $2, 1::bigint)')
      expect(sql).toContain('ON CONFLICT ("userId", "semanticsVersion")')
      expect(sql).toContain('existing."generation" + 1::bigint')
      expect(sql).toContain('existing."generation" < 9223372036854775807::bigint')
      expect(sql).toContain('RETURNING "userId", "semanticsVersion", "generation"::text')
      if (bumpError) throw bumpError
      if (generation === maxGeneration) return { rows: [], rowCount: 0 }
      generation = generation === undefined ? "1" : (BigInt(generation) + 1n).toString()
      return { rows: [{ ...scope, generation }], rowCount: 1 }
    }
    throw new Error("Unexpected SQL in source generation fixture")
  })
  return { client: { query } as unknown as Client, query, setXid(value: string) { xid8 = value } }
}

function returnedRows(rows: readonly Record<string, unknown>[], rowCount = rows.length) {
  const query = vi.fn(async () => ({ rows, rowCount }))
  return { query, client: { query } as unknown as Client }
}

describe("private Root history source generation", () => {
  it("distinguishes absence, initializes at one and reads both increments on the same client", async () => {
    const fake = transactionClient()
    await expect(readRootTaskHistoryEligibleSourceGeneration(fake.client, scope)).resolves.toEqual({ status: "absent" })
    await fake.client.query("BEGIN")
    const lock = await acquireRootTaskHistoryChronologyLock(fake.client, scope.userId)
    await expect(bumpRootTaskHistoryEligibleSourceGeneration(fake.client, scope, lock)).resolves.toEqual({ status: "exact", generation: "1" })
    await expect(readRootTaskHistoryEligibleSourceGeneration(fake.client, scope)).resolves.toEqual({ status: "exact", generation: "1" })
    const extraScope = { ...scope, generation: "77" }
    await expect(bumpRootTaskHistoryEligibleSourceGeneration(fake.client, extraScope, lock)).resolves.toEqual({ status: "exact", generation: "2" })
    await expect(readRootTaskHistoryEligibleSourceGeneration(fake.client, foreignScope)).resolves.toEqual({ status: "absent" })
    const statements = fake.query.mock.calls.map(([sql]) => sql)
    expect(statements.filter(sql => sql.startsWith("INSERT"))).toHaveLength(2)
    for (const [index, sql] of statements.entries()) {
      if (sql.startsWith("INSERT")) expect(statements[index - 1]).toContain("pg_current_xact_id")
    }
    expect(statements.some(sql => /ready|certified|agent_sessions/.test(sql))).toBe(false)
  })

  it("uses the caller transaction, including rollback of the increment", async () => {
    const fake = transactionClient("42")
    await fake.client.query("BEGIN")
    const lock = await acquireRootTaskHistoryChronologyLock(fake.client, scope.userId)
    await expect(bumpRootTaskHistoryEligibleSourceGeneration(fake.client, scope, lock)).resolves.toMatchObject({ generation: "43" })
    await expect(readRootTaskHistoryEligibleSourceGeneration(fake.client, scope)).resolves.toMatchObject({ generation: "43" })
    await fake.client.query("ROLLBACK")
    await expect(readRootTaskHistoryEligibleSourceGeneration(fake.client, scope)).resolves.toEqual({ status: "exact", generation: "42" })
  })

  it("locks only an existing exact generation after validating the owner transaction", async () => {
    const fake = transactionClient("42")
    const lock = await acquireRootTaskHistoryChronologyLock(fake.client, scope.userId)
    await expect(readRootTaskHistoryEligibleSourceGenerationForUpdate(fake.client, scope, lock))
      .resolves.toEqual({ status: "exact", generation: "42" })
    const statements = fake.query.mock.calls.map(([sql]) => sql)
    const xidCheck = statements.findIndex(sql => sql.includes("pg_current_xact_id"))
    const rowLock = statements.findIndex(sql => sql.startsWith('SELECT "userId"'))
    expect(xidCheck).toBeLessThan(rowLock)
    expect(statements[rowLock]).toContain("FOR UPDATE")
    expect(statements.some(sql => /^(INSERT|UPDATE|DELETE)/.test(sql))).toBe(false)

    const absent = transactionClient()
    const absentLock = await acquireRootTaskHistoryChronologyLock(absent.client, scope.userId)
    await expect(readRootTaskHistoryEligibleSourceGenerationForUpdate(absent.client, scope, absentLock))
      .resolves.toEqual({ status: "absent" })
  })

  it("rejects foreign owner and transaction locks before locking a generation row", async () => {
    const fake = transactionClient("7")
    const foreign = await acquireRootTaskHistoryChronologyLock(fake.client, foreignScope.userId)
    const before = fake.query.mock.calls.length
    await expect(readRootTaskHistoryEligibleSourceGenerationForUpdate(fake.client, scope, foreign))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.query.mock.calls).toHaveLength(before)
    const owned = await acquireRootTaskHistoryChronologyLock(fake.client, scope.userId)
    const other = transactionClient("7")
    other.setXid("101")
    await expect(readRootTaskHistoryEligibleSourceGenerationForUpdate(other.client, scope, owned))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(other.query.mock.calls.map(([sql]) => sql)).toEqual(['SELECT pg_current_xact_id()::text AS "xid8"'])
  })

  it("rejects another owner's lock and a lock from another transaction before writing", async () => {
    const fake = transactionClient()
    const foreign = await acquireRootTaskHistoryChronologyLock(fake.client, foreignScope.userId)
    await expect(bumpRootTaskHistoryEligibleSourceGeneration(fake.client, scope, foreign)).rejects.toMatchObject({ code: "persistence_conflict" })
    const owned = await acquireRootTaskHistoryChronologyLock(fake.client, scope.userId)
    const otherClient = transactionClient()
    otherClient.setXid("101")
    await expect(bumpRootTaskHistoryEligibleSourceGeneration(otherClient.client, scope, owned)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.query.mock.calls.some(([sql]) => sql.startsWith("INSERT"))).toBe(false)
    expect(otherClient.query.mock.calls.map(([sql]) => sql)).toEqual(['SELECT pg_current_xact_id()::text AS "xid8"'])
  })

  it.each([
    { userId: "" }, { userId: " owner-1" }, { userId: "owner\0" }, { userId: "界".repeat(90) }, { userId: "\ud800" },
    { semanticsVersion: scope.semanticsVersion + 2 }, { semanticsVersion: "2" },
  ])("rejects malformed or unsupported scope %j without touching storage", async change => {
    const fake = transactionClient()
    const lock = await acquireRootTaskHistoryChronologyLock(fake.client, scope.userId)
    fake.query.mockClear()
    const invalid = { ...scope, ...change } as Scope
    await expect(readRootTaskHistoryEligibleSourceGeneration(fake.client, invalid)).rejects.toMatchObject({ code: "persistence_conflict" })
    await expect(bumpRootTaskHistoryEligibleSourceGeneration(fake.client, invalid, lock)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.query).not.toHaveBeenCalled()
  })

  it.each([0, "0", "-1", "01", " 7 ", "1e2", "9223372036854775808", 9007199254740992, null])(
    "rejects a malformed stored generation %j", async generation => {
      const fake = returnedRows([{ ...scope, generation }])
      await expect(readRootTaskHistoryEligibleSourceGeneration(fake.client, scope)).rejects.toMatchObject({ code: "persistence_conflict" })
    },
  )

  it("rejects ambiguous rows and rows whose owner or semantics do not match", async () => {
    const row = { ...scope, generation: "7" }
    for (const rows of [[row, row], [{ ...row, userId: foreignScope.userId }], [{ ...row, semanticsVersion: scope.semanticsVersion - 1 }]]) {
      await expect(readRootTaskHistoryEligibleSourceGeneration(returnedRows(rows).client, scope)).rejects.toMatchObject({ code: "persistence_conflict" })
    }
    await expect(readRootTaskHistoryEligibleSourceGeneration(returnedRows([row], 0).client, scope)).rejects.toMatchObject({ code: "persistence_conflict" })
  })

  it("increments past JavaScript's safe integer range and explicitly rejects native bigint overflow", async () => {
    const large = transactionClient("9007199254740993")
    const largeLock = await acquireRootTaskHistoryChronologyLock(large.client, scope.userId)
    await expect(bumpRootTaskHistoryEligibleSourceGeneration(large.client, scope, largeLock)).resolves.toEqual({ status: "exact", generation: "9007199254740994" })
    const full = transactionClient(maxGeneration)
    const fullLock = await acquireRootTaskHistoryChronologyLock(full.client, scope.userId)
    await expect(bumpRootTaskHistoryEligibleSourceGeneration(full.client, scope, fullLock)).rejects.toMatchObject({ code: "persistence_conflict" })
    await expect(readRootTaskHistoryEligibleSourceGeneration(full.client, scope)).resolves.toEqual({ status: "exact", generation: maxGeneration })
  })

  it("advances existing v3 generations with UPDATE only and preserves the consent stamp", async () => {
    const v3 = { userId: scope.userId, semanticsVersion: 3 }
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("pg_advisory_xact_lock")) return { rows: [{}], rowCount: 1 }
      if (sql.includes("pg_current_xact_id")) return { rows: [{ xid8: "100" }], rowCount: 1 }
      if (sql.startsWith('UPDATE "agent_root_history_eligible_source_generations"')) {
        expect(sql).toContain('SET "generation" = existing."generation" + 1::bigint')
        expect(sql).toContain('"consentVersion" IS NOT NULL')
        expect(sql).toContain('"consentVersion" >= 0')
        expect(sql).not.toContain("INSERT")
        return { rows: [{ ...v3, generation: "43", consentVersion: 9 }], rowCount: 1 }
      }
      throw new Error("Unexpected v3 generation SQL")
    })
    const client = { query } as unknown as Client
    const chronology = await acquireRootTaskHistoryChronologyLock(client, v3.userId)
    await expect(bumpRootTaskHistoryEligibleSourceGeneration(client, v3, chronology))
      .resolves.toEqual({ status: "exact", generation: "43" })
    expect(query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "agent_root_history_eligible_source_generations"'))).toBe(false)
  })

  it.each([undefined, null, "9", -1])("rejects malformed v3 consent stamps %j", async consentVersion => {
    const v3 = { userId: scope.userId, semanticsVersion: 3 }
    const fake = returnedRows([{ ...v3, generation: "2", consentVersion }])
    await expect(readRootTaskHistoryEligibleSourceGeneration(fake.client, v3)).rejects.toMatchObject({ code: "persistence_conflict" })
  })

  it("preserves PostgreSQL serialization failures for the caller to handle", async () => {
    const serialization = Object.assign(new Error("concurrent row change"), { code: "40001" })
    const fake = transactionClient("9", serialization)
    const lock = await acquireRootTaskHistoryChronologyLock(fake.client, scope.userId)
    await expect(bumpRootTaskHistoryEligibleSourceGeneration(fake.client, scope, lock)).rejects.toBe(serialization)
  })
})
