import { describe, expect, it, vi } from "vitest"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, ROOT_TASK_HISTORY_CHRONOLOGY_LOCK_NAMESPACE } from "@jobcopilot/shared"
import type { Prisma } from "@prisma/client"
import { advanceRootTaskHistorySessionExitGeneration, lockRootTaskHistorySessionExit } from "./root-task-history-session-invalidation"

type Session = { id: string; userId: string; status: string; source: string }
type Generation = readonly [version: number, generation: bigint]
type TransactionOptions = {
  generations?: readonly Generation[]
  generationRows?: unknown
  session?: Session | null
  sessionRows?: unknown[]
  transactionIds?: unknown[]
  lockResult?: unknown
}

const scope = { userId: "owner-1", sessionId: "session-1" }
const activeSession = { id: scope.sessionId, userId: scope.userId, status: "running", source: "user" }
const ordinaryCoverage = OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION
const explicitObjectiveCoverage = 3
const conflictCode = "root_task_history_session_invalidation_conflict"

function generationRow(semanticsVersion: number, generation: unknown, userId = scope.userId) {
  return { userId, semanticsVersion, generation }
}
function sqlText(query: unknown): string { return ((query as { strings?: readonly string[] }).strings ?? []).join("?") }
function values(query: unknown): readonly unknown[] { return (query as { values?: readonly unknown[] }).values ?? [] }

function makeTransaction(options: TransactionOptions = {}) {
  const order: string[] = []
  let generations = new Map(options.generations)
  let session = options.session === undefined ? activeSession : options.session
  const transactionIds = [...(options.transactionIds ?? ["17", "17"])]
  let transactionReadCount = 0
  const raw = {
    $queryRaw: vi.fn(async (query: unknown) => {
      const sql = sqlText(query)
      if (sql.includes("pg_advisory_xact_lock")) {
        order.push("owner-lock")
        return options.lockResult ?? [{ lock_acquired: "" }]
      }
      if (sql.includes("pg_current_xact_id()::text AS transaction_id")) {
        order.push(transactionReadCount++ === 0 ? "transaction-id-capture" : "transaction-id-verify")
        return [{ transaction_id: transactionIds.shift() }]
      }
      if (sql.includes('"agent_root_history_eligible_source_generations"')) {
        order.push("generation-lock")
        return options.generationRows === undefined
          ? [...generations].sort(([left], [right]) => left - right).map(([version, generation]) => generationRow(version, generation))
          : options.generationRows
      }
      if (sql.includes('FROM "agent_sessions"')) {
        order.push("session-lock")
        return options.sessionRows ?? (session ? [session] : [])
      }
      throw new Error("unexpected_history_invalidation_query")
    }),
    $executeRaw: vi.fn(async (query: unknown) => {
      if (!sqlText(query).includes('UPDATE "agent_root_history_eligible_source_generations"')) throw new Error("unexpected_history_invalidation_write")
      const [owner, version, expected] = values(query)
      order.push(`generation-bump:${version}`)
      if (owner !== scope.userId || typeof version !== "number" || typeof expected !== "bigint" || generations.get(version) !== expected) return 0
      generations.set(version, expected + BigInt(1))
      return 1
    }),
  }
  const tx = raw as unknown as Prisma.TransactionClient
  return {
    tx, raw, order,
    generations: () => [...generations],
    session: () => session,
    setGeneration(version: number, generation: bigint) { generations.set(version, generation) },
    exitSession(mode: "delete" | "cancel", count = 1) {
      order.push(`session-${mode}`)
      if (count === 1 && session) session = mode === "delete" ? null : { ...session, status: "aborted" }
      return count
    },
    async inTransaction(work: (client: Prisma.TransactionClient) => Promise<void>) {
      const originalSession = session
      const originalGenerations = new Map(generations)
      try {
        await work(tx)
      } catch (error) {
        session = originalSession
        generations = originalGenerations
        throw error
      }
    },
  }
}

describe("Root history Session exit invalidation", () => {
  const generationCases = [
    { name: "no existing domain", generations: [] },
    { name: "v2 only", generations: [[ordinaryCoverage, BigInt(7)]] },
    { name: "v3 only", generations: [[explicitObjectiveCoverage, BigInt(9)]] },
    { name: "both covered domains", generations: [[ordinaryCoverage, BigInt(7)], [explicitObjectiveCoverage, BigInt(9)]] },
  ] satisfies { name: string; generations: readonly Generation[] }[]

  it.each(generationCases)("preserves exact domain membership on a confirmed deletion with $name", async ({ generations }) => {
    const fake = makeTransaction({ generations })
    await fake.inTransaction(async tx => {
      const fence = await lockRootTaskHistorySessionExit(tx, scope)
      expect(fence).toMatchObject(activeSession)
      await advanceRootTaskHistorySessionExitGeneration(tx, fence!, fake.exitSession("delete"))
      await expect(advanceRootTaskHistorySessionExitGeneration(tx, fence!, 1)).rejects.toThrow(conflictCode)
    })
    expect(fake.session()).toBeNull()
    expect(fake.generations()).toEqual(generations.map(([version, generation]) => [version, generation + BigInt(1)]))
    expect(fake.raw.$executeRaw.mock.calls.map(([query]) => values(query))).toEqual(
      generations.map(([version, generation]) => [scope.userId, version, generation]),
    )
    expect(fake.order).toEqual([
      "owner-lock", "generation-lock", "session-lock",
      ...(generations.length ? ["transaction-id-capture"] : []),
      "session-delete",
      ...(generations.length ? ["transaction-id-verify", ...generations.map(([version]) => `generation-bump:${version}`)] : []),
    ])

    const [[ownerLock], [generationLock], [sessionLock]] = fake.raw.$queryRaw.mock.calls
    expect(sqlText(ownerLock)).toContain("pg_advisory_xact_lock(hashtextextended(")
    expect(sqlText(ownerLock)).toContain("::text AS lock_acquired")
    expect(values(ownerLock)).toEqual([ROOT_TASK_HISTORY_CHRONOLOGY_LOCK_NAMESPACE, scope.userId])
    expect(sqlText(generationLock)).toMatch(/WHERE "userId" = \? AND "semanticsVersion" IN \(\?,\?\)\s+ORDER BY "semanticsVersion" ASC\s+FOR UPDATE/)
    expect(values(generationLock)).toEqual([scope.userId, ordinaryCoverage, explicitObjectiveCoverage])
    expect(sqlText(sessionLock)).toContain("FOR UPDATE")
    expect(values(sessionLock)).toEqual([scope.sessionId, scope.userId])
    for (const [query] of fake.raw.$executeRaw.mock.calls) {
      expect(sqlText(query)).toMatch(/WHERE "userId" = \? AND "semanticsVersion" = \?\s+AND "generation" = \?/)
    }
  })

  it("uses the same owned Session facts for cancellation and preserves other domains", async () => {
    const automationSession = { ...activeSession, source: "automation" }
    const fake = makeTransaction({
      session: automationSession,
      generations: [[ordinaryCoverage, BigInt(7)], [explicitObjectiveCoverage, BigInt(9)], [4, BigInt(11)]],
      generationRows: [generationRow(ordinaryCoverage, BigInt(7)), generationRow(explicitObjectiveCoverage, BigInt(9))],
    })
    const fence = await lockRootTaskHistorySessionExit(fake.tx, scope)
    expect(fence).toMatchObject(automationSession)
    await advanceRootTaskHistorySessionExitGeneration(fake.tx, fence!, fake.exitSession("cancel"))
    expect(fake.session()).toMatchObject({ status: "aborted", source: "automation" })
    expect(fake.generations()).toEqual([[ordinaryCoverage, BigInt(8)], [explicitObjectiveCoverage, BigInt(10)], [4, BigInt(11)]])
  })

  it.each(["aborted", "archived"])("does not invalidate a Session already excluded as %s", async status => {
    const generations = [[ordinaryCoverage, BigInt(7)], [explicitObjectiveCoverage, BigInt(9)]] as const
    const fake = makeTransaction({ generations, session: { ...activeSession, status } })
    const fence = await lockRootTaskHistorySessionExit(fake.tx, scope)
    await advanceRootTaskHistorySessionExitGeneration(fake.tx, fence!, 1)
    expect(fake.raw.$executeRaw).not.toHaveBeenCalled()
    expect(fake.generations()).toEqual(generations)
  })

  it("does not write when the exact Session mutation changed no rows", async () => {
    const fake = makeTransaction({ generations: [[ordinaryCoverage, BigInt(7)], [explicitObjectiveCoverage, BigInt(9)]] })
    const fence = await lockRootTaskHistorySessionExit(fake.tx, scope)
    await advanceRootTaskHistorySessionExitGeneration(fake.tx, fence!, fake.exitSession("delete", 0))
    await expect(advanceRootTaskHistorySessionExitGeneration(fake.tx, fence!, 1)).rejects.toThrow(conflictCode)
    expect(fake.raw.$executeRaw).not.toHaveBeenCalled()
    expect(fake.session()).toEqual(activeSession)
  })

  it("does not write for missing, foreign, or duplicate Sessions", async () => {
    const generations = [[explicitObjectiveCoverage, BigInt(9)]] as const
    const missing = makeTransaction({ generations, session: null })
    expect(await lockRootTaskHistorySessionExit(missing.tx, scope)).toBeNull()
    expect(missing.raw.$executeRaw).not.toHaveBeenCalled()
    for (const sessionRows of [[{ ...activeSession, userId: "foreign" }], [activeSession, activeSession]]) {
      const fake = makeTransaction({ generations, sessionRows })
      await expect(lockRootTaskHistorySessionExit(fake.tx, scope)).rejects.toThrow(conflictCode)
      expect(fake.raw.$executeRaw).not.toHaveBeenCalled()
    }
  })

  it.each([
    { name: "non-array reply", rows: null },
    { name: "missing row fields", rows: [{}] },
    { name: "duplicate version", rows: [generationRow(2, BigInt(7)), generationRow(2, BigInt(9))] },
    { name: "out-of-order versions", rows: [generationRow(3, BigInt(7)), generationRow(2, BigInt(9))] },
    { name: "unsupported version", rows: [generationRow(4, BigInt(7))] },
    { name: "foreign owner", rows: [generationRow(3, BigInt(7), "foreign")] },
    { name: "non-native bigint", rows: [generationRow(3, "7")] },
    { name: "non-positive bigint", rows: [generationRow(3, BigInt(0))] },
    { name: "out-of-range bigint", rows: [generationRow(2, BigInt("9223372036854775808"))] },
  ])("rejects $name before locking the Session", async ({ rows }) => {
    const fake = makeTransaction({ generationRows: rows })
    await expect(lockRootTaskHistorySessionExit(fake.tx, scope)).rejects.toThrow(conflictCode)
    expect(fake.order).toEqual(["owner-lock", "generation-lock"])
    expect(fake.raw.$executeRaw).not.toHaveBeenCalled()
  })

  it("fails closed when the advisory lock result is unavailable", async () => {
    const fake = makeTransaction({ lockResult: [] })
    await expect(lockRootTaskHistorySessionExit(fake.tx, scope)).rejects.toThrow(conflictCode)
    expect(fake.order).toEqual(["owner-lock"])
  })

  it("requires the same transaction client and identifier before any CAS", async () => {
    const fake = makeTransaction({ generations: [[ordinaryCoverage, BigInt(7)]], transactionIds: ["17", "18"] })
    const other = makeTransaction()
    const fence = await lockRootTaskHistorySessionExit(fake.tx, scope)
    await expect(advanceRootTaskHistorySessionExitGeneration(other.tx, fence!, 1)).rejects.toThrow(conflictCode)
    await expect(advanceRootTaskHistorySessionExitGeneration(fake.tx, fence!, 1)).rejects.toThrow(conflictCode)
    expect(fake.raw.$executeRaw).not.toHaveBeenCalled()
    expect(other.raw.$executeRaw).not.toHaveBeenCalled()
  })

  it.each([-1, 2, NaN, 0.5])("does not write for mutation count %s", async count => {
    const fake = makeTransaction({ generations: [[ordinaryCoverage, BigInt(7)]] })
    const fence = await lockRootTaskHistorySessionExit(fake.tx, scope)
    await expect(advanceRootTaskHistorySessionExitGeneration(fake.tx, fence!, count)).rejects.toThrow(conflictCode)
    expect(fake.raw.$executeRaw).not.toHaveBeenCalled()
  })

  it("checks all increments before attempting either write if a generation is exhausted", async () => {
    const fake = makeTransaction({ generations: [
      [ordinaryCoverage, BigInt(7)], [explicitObjectiveCoverage, BigInt("9223372036854775807")],
    ] })
    const fence = await lockRootTaskHistorySessionExit(fake.tx, scope)
    await expect(advanceRootTaskHistorySessionExitGeneration(fake.tx, fence!, 1)).rejects.toThrow(conflictCode)
    expect(fake.raw.$executeRaw).not.toHaveBeenCalled()
  })

  it.each([ordinaryCoverage, explicitObjectiveCoverage])("propagates a lost CAS in domain %s to the exit transaction", async version => {
    const generations = [[ordinaryCoverage, BigInt(7)], [explicitObjectiveCoverage, BigInt(9)]] as const
    const fake = makeTransaction({ generations })
    await expect(fake.inTransaction(async tx => {
      const fence = await lockRootTaskHistorySessionExit(tx, scope)
      const count = fake.exitSession("cancel")
      fake.setGeneration(version, BigInt(10))
      await advanceRootTaskHistorySessionExitGeneration(tx, fence!, count)
    })).rejects.toThrow(conflictCode)
    expect(fake.raw.$executeRaw).toHaveBeenCalledTimes(version === ordinaryCoverage ? 1 : 2)
    expect(fake.session()).toEqual(activeSession)
    expect(fake.generations()).toEqual(generations)
  })
})
