import { describe, expect, it, vi } from "vitest"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { acquireRootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import type pg from "pg"
import {
  admitRootTaskHistoryEligibleSourceGeneration, bootstrapRootTaskHistoryEligibleSourceGeneration,
  revalidateRootTaskHistoryEligibleSourceGenerationAdmission,
} from "./root-task-history-eligible-generation-maintenance.js"

type Client = Pick<pg.PoolClient, "query">
type Scope = Readonly<{ userId: string; semanticsVersion: number }>
const scope: Scope = { userId: "owner-1", semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }
const maxGeneration = "9223372036854775807"

function fixture(initial?: string, beforeRead?: () => Promise<void>) {
  let generation = initial, xid8 = "100"
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    if (sql.includes("pg_advisory_xact_lock")) return { rows: [], rowCount: 1 }
    if (sql.includes("pg_current_xact_id")) return { rows: [{ xid8 }], rowCount: 1 }
    if (sql.startsWith('SELECT "userId"')) {
      expect(sql).toContain('"userId" = $1 AND "semanticsVersion" = $2 FOR UPDATE')
      expect(values).toEqual([scope.userId, scope.semanticsVersion])
      await beforeRead?.()
      return generation === undefined ? { rows: [], rowCount: 0 }
        : { rows: [{ userId: scope.userId, semanticsVersion: scope.semanticsVersion, generation }], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO "agent_root_history_eligible_source_generations"')) {
      expect(values).toEqual([scope.userId, scope.semanticsVersion])
      expect(sql).toContain('VALUES ($1, $2, 1::bigint)')
      expect(sql).toContain('ON CONFLICT ("userId", "semanticsVersion") DO NOTHING')
      if (generation !== undefined) return { rows: [], rowCount: 0 }
      generation = "1"
      return { rows: [{ userId: scope.userId, semanticsVersion: scope.semanticsVersion, generation }], rowCount: 1 }
    }
    throw new Error("Unexpected generation maintenance SQL")
  })
  return {
    client: { query } as unknown as Client, query,
    setGeneration(value: string | undefined) { generation = value },
    setXid(value: string) { xid8 = value },
  }
}

async function lock(fake: ReturnType<typeof fixture>, userId = scope.userId) {
  return acquireRootTaskHistoryChronologyLock(fake.client, userId)
}

describe("private Root history generation maintenance", () => {
  it("initializes only absence and preserves an existing generation exactly", async () => {
    const empty = fixture()
    const emptyLock = await lock(empty)
    await expect(bootstrapRootTaskHistoryEligibleSourceGeneration(empty.client, scope, emptyLock))
      .resolves.toEqual({ status: "initialized", generation: "1" })
    expect(empty.query.mock.calls.findIndex(([sql]) => sql.includes("pg_advisory_xact_lock")))
      .toBeLessThan(empty.query.mock.calls.findIndex(([sql]) => sql.startsWith('SELECT "userId"')))
    expect(empty.query.mock.calls.some(([sql]) => sql.includes('"agent_sessions"'))).toBe(false)

    const existing = fixture(maxGeneration)
    const existingLock = await lock(existing)
    await expect(bootstrapRootTaskHistoryEligibleSourceGeneration(existing.client, scope, existingLock))
      .resolves.toEqual({ status: "existing", generation: maxGeneration })
    expect(existing.query.mock.calls.some(([sql]) => sql.startsWith("INSERT"))).toBe(false)
  })

  it("does not run the unstamped generic bootstrap for explicit Objective semantics", async () => {
    const fake = fixture(), chronology = await lock(fake)
    const calls = fake.query.mock.calls.length
    await expect(bootstrapRootTaskHistoryEligibleSourceGeneration(fake.client,
      { userId: scope.userId, semanticsVersion: 3 }, chronology)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.query.mock.calls).toHaveLength(calls)
  })

  it("keeps missing terminal admission dormant and does not initialize storage", async () => {
    const fake = fixture()
    const chronology = await lock(fake)
    await expect(admitRootTaskHistoryEligibleSourceGeneration(fake.client, scope, chronology))
      .resolves.toEqual({ status: "dormant" })
    expect(fake.query.mock.calls.some(([sql]) => sql.startsWith("INSERT"))).toBe(false)
    expect(fake.query.mock.calls.some(([sql]) => /^(UPDATE|DELETE)/.test(sql))).toBe(false)
  })

  it("admits an exact existing row and revalidates it on the same client and transaction", async () => {
    const fake = fixture("42")
    const chronology = await lock(fake)
    const result = await admitRootTaskHistoryEligibleSourceGeneration(fake.client, scope, chronology)
    expect(result.status).toBe("admitted")
    if (result.status !== "admitted") throw new Error("expected admission")
    expect(result.admission).toMatchObject({ userId: scope.userId, semanticsVersion: scope.semanticsVersion,
      generation: "42", xid8: chronology.xid8 })
    const selects = fake.query.mock.calls.filter(([sql]) => sql.startsWith('SELECT "userId"'))
    expect(selects).toHaveLength(1)
    expect(selects[0]?.[0]).toContain("FOR UPDATE")
    await expect(revalidateRootTaskHistoryEligibleSourceGenerationAdmission(fake.client, scope, result.admission)).resolves.toBeUndefined()
  })

  it("rejects owner/client/transaction mismatches before performing late reads", async () => {
    const fake = fixture("9")
    const foreign = await lock(fake, "owner-2")
    const calls = fake.query.mock.calls.length
    await expect(admitRootTaskHistoryEligibleSourceGeneration(fake.client, scope, foreign)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.query.mock.calls).toHaveLength(calls)

    const ownerLock = await lock(fake)
    const admitted = await admitRootTaskHistoryEligibleSourceGeneration(fake.client, scope, ownerLock)
    if (admitted.status !== "admitted") throw new Error("expected admission")
    const other = fixture("9")
    const otherCalls = other.query.mock.calls.length
    await expect(revalidateRootTaskHistoryEligibleSourceGenerationAdmission(other.client, scope, admitted.admission))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(other.query.mock.calls).toHaveLength(otherCalls)
    await expect(revalidateRootTaskHistoryEligibleSourceGenerationAdmission(fake.client, { ...scope, userId: "owner-2" }, admitted.admission))
      .rejects.toMatchObject({ code: "persistence_conflict" })
  })

  it("rejects generation drift and a changed native transaction", async () => {
    const fake = fixture("4")
    const chronology = await lock(fake)
    const admitted = await admitRootTaskHistoryEligibleSourceGeneration(fake.client, scope, chronology)
    if (admitted.status !== "admitted") throw new Error("expected admission")
    fake.setGeneration("5")
    await expect(revalidateRootTaskHistoryEligibleSourceGenerationAdmission(fake.client, scope, admitted.admission))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    fake.setGeneration("4")
    fake.setXid("101")
    await expect(revalidateRootTaskHistoryEligibleSourceGenerationAdmission(fake.client, scope, admitted.admission))
      .rejects.toMatchObject({ code: "persistence_conflict" })
  })

  it("snapshots owner and semantics before an awaited row-lock read", async () => {
    let unblock!: () => void
    const held = new Promise<void>(resolve => { unblock = resolve })
    const fake = fixture("12", () => held)
    const chronology = await lock(fake)
    const mutable = { ...scope }
    const pending = admitRootTaskHistoryEligibleSourceGeneration(fake.client, mutable, chronology)
    mutable.userId = "owner-2"
    unblock()
    const result = await pending
    expect(result.status).toBe("admitted")
    if (result.status === "admitted") expect(result.admission.userId).toBe(scope.userId)
    expect(fake.query.mock.calls.filter(([sql]) => sql.startsWith('SELECT "userId"'))[0]?.[1])
      .toEqual([scope.userId, scope.semanticsVersion])
  })

  it.each(["0", "01", "9223372036854775808", "not-a-generation"])("rejects malformed stored generation %s", async generation => {
    const fake = fixture(generation)
    const chronology = await lock(fake)
    await expect(admitRootTaskHistoryEligibleSourceGeneration(fake.client, scope, chronology))
      .rejects.toMatchObject({ code: "persistence_conflict" })
  })
})
