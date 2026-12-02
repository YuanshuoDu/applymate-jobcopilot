import type pg from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION } from "./root-task-history-origin.js"
import type { RootTaskHistoryChronologyBackfillCursor, RootTaskHistoryChronologyBackfillTurn } from "./root-task-history-chronology-locator-backfill.js"
import type { RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import type { RootTaskHistoryEligibleSourceResult, RootTaskHistoryEligibleSourceTuple } from "./root-task-history-eligible-window-source.js"
import { verifyRootTaskHistoryEligibleVerifierRawPage } from "./root-task-history-eligible-verifier-raw-page.js"

const mocks = vi.hoisted(() => ({
  assertTransaction: vi.fn(), readGeneration: vi.fn(), readTurnPage: vi.fn(), readSource: vi.fn(),
}))
vi.mock("./root-task-history-chronology-witness.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./root-task-history-chronology-witness.js")>()
  return { ...actual, assertRootTaskHistoryChronologyTransaction: mocks.assertTransaction }
})
vi.mock("./root-task-history-chronology-locator-backfill.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./root-task-history-chronology-locator-backfill.js")>()
  return { ...actual, readOwnedRootTaskHistoryChronologyTurnPage: mocks.readTurnPage }
})
vi.mock("./root-task-history-eligible-generation.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./root-task-history-eligible-generation.js")>()
  return { ...actual, readRootTaskHistoryEligibleSourceGeneration: mocks.readGeneration }
})
vi.mock("./root-task-history-eligible-window-source.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./root-task-history-eligible-window-source.js")>()
  return { ...actual, readRootTaskHistoryEligibleSource: mocks.readSource }
})

const userId = "owner-1", sessionId = "session-1", generation = "7"
const semanticsVersion = OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION
const lock = { userId, xid8: "900" } as RootTaskHistoryChronologyLock
const createdAt = "2026-12-01T10:00:00.000Z"
const largeXid8 = "18446744073709551614"
type Input = Parameters<typeof verifyRootTaskHistoryEligibleVerifierRawPage>[1]
type Candidate = Record<string, unknown>
type Options = {
  rows: RootTaskHistoryChronologyBackfillTurn[]; limit: number; after?: RootTaskHistoryChronologyBackfillCursor
  generations?: readonly (string | null)[]; sourceResults?: Record<string, RootTaskHistoryEligibleSourceResult>
  candidates?: Record<string, Readonly<{ rows: readonly Candidate[]; rowCount: number }>>
  coverageVersion?: number
}
function turn(turnId: string, status = "failed", rootTaskId: string | null = `root-${turnId}`, hasLocator = true,
  time = createdAt): RootTaskHistoryChronologyBackfillTurn {
  return { turnId, status, rootTaskId, hasLocator, createdAt: time }
}
function source(row: RootTaskHistoryChronologyBackfillTurn, overrides: Partial<RootTaskHistoryEligibleSourceTuple> = {}): RootTaskHistoryEligibleSourceTuple {
  return { userId, sessionId, turnId: row.turnId, rootTaskId: row.rootTaskId ?? `root-${row.turnId}`,
    terminalEventId: `terminal-${row.turnId}`, witnessEventId: `witness-${row.turnId}`, xid8: largeXid8,
    semanticsVersion, scopeKey: "a".repeat(64), ...overrides }
}
function candidateFor(value: RootTaskHistoryEligibleSourceTuple, overrides: Partial<Candidate> = {}): Candidate {
  return { candidateId: "9", userId: value.userId, semanticsVersion: value.semanticsVersion, sourceGeneration: generation,
    scopeKey: value.scopeKey, sessionId: value.sessionId, rootTaskId: value.rootTaskId, turnId: value.turnId,
    terminalEventId: value.terminalEventId, terminalWitnessEventId: value.witnessEventId, xid8: value.xid8, ...overrides }
}
function page(rows: RootTaskHistoryChronologyBackfillTurn[], limit: number): {
  rows: RootTaskHistoryChronologyBackfillTurn[]; nextCursor: RootTaskHistoryChronologyBackfillCursor | null
} {
  const tail = rows.at(-1)
  return { rows, nextCursor: rows.length === limit && tail ? { userId, sessionId, createdAt: tail.createdAt, turnId: tail.turnId } : null }
}
function proved(row: RootTaskHistoryChronologyBackfillTurn, overrides: Partial<RootTaskHistoryEligibleSourceTuple> = {}): RootTaskHistoryEligibleSourceResult {
  return { status: "proved", source: source(row, overrides) }
}
function queryRows<T extends Candidate>(rows: T[], rowCount = rows.length) { return { rows, rowCount } }

function fixture(options: Options) {
  const calls: Array<{ sql: string; args: readonly unknown[] }> = [], steps: string[] = []
  const rawPage = page(options.rows, options.limit)
  const sourceResults = options.sourceResults ?? {}
  const client = { query: vi.fn(async (sql: string, args: readonly unknown[] = []) => {
    calls.push({ sql, args })
    steps.push("candidate")
    if (!sql.startsWith('SELECT candidate."candidateId"::text AS "candidateId"')) throw new Error("unexpected_query")
    const turnId = String(args[6])
    const override = options.candidates?.[turnId]
    if (override) return override
    const row = options.rows.find(value => value.turnId === turnId)!
    const sourceResult = sourceResults[turnId]
    const tuple = sourceResult?.status === "proved" ? sourceResult.source : source(row)
    return queryRows([candidateFor(tuple)])
  }) }
  mocks.assertTransaction.mockImplementation(async (sameClient: unknown, scopedUser: string, sameLock: unknown) => {
    expect(sameClient).toBe(client)
    expect(scopedUser).toBe(userId)
    expect(sameLock).toBe(lock)
    steps.push("owner-lock")
  })
  const generations = [...(options.generations ?? [generation, generation])]
  mocks.readGeneration.mockImplementation(async (sameClient: unknown, scope: Record<string, unknown>) => {
    expect(sameClient).toBe(client)
    expect(scope).toEqual({ userId, semanticsVersion: options.coverageVersion ?? semanticsVersion })
    steps.push("generation")
    const next = generations.length ? generations.shift()! : generation
    return next === null ? { status: "absent" } : { status: "exact", generation: next }
  })
  mocks.readTurnPage.mockImplementation(async (sameClient: unknown, pageInput: Record<string, unknown>) => {
    expect(sameClient).toBe(client)
    expect(Object.isFrozen(pageInput)).toBe(true)
    expect(pageInput.after === undefined || Object.isFrozen(pageInput.after)).toBe(true)
    expect(pageInput).toEqual({ userId, sessionId, limit: options.limit, ...(options.after ? { after: options.after } : {}) })
    steps.push("raw-page")
    return rawPage
  })
  mocks.readSource.mockImplementation(async (sameClient: unknown, scope: Record<string, unknown>, sameLock: unknown) => {
    expect(sameClient).toBe(client)
    expect(sameLock).toBe(lock)
    expect(Object.isFrozen(scope)).toBe(true)
    steps.push(`source:${String(scope.turnId)}`)
    const row = options.rows.find(value => value.turnId === scope.turnId)
    if (!row) throw new Error("unexpected_source")
    return sourceResults[row.turnId] ?? proved(row)
  })
  return { client: client as unknown as pg.PoolClient, calls, steps, rawPage }
}

beforeEach(() => vi.clearAllMocks())

describe("raw eligible verifier page", () => {
  it("uses the v3 generation and refuses a v2 source proof for the very same Turn", async () => {
    const version = EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
    const row = turn("explicit-turn")
    const input: Input = { userId, sessionId, sourceGeneration: generation, limit: 2 }

    const old = fixture({ rows: [row], limit: 2, coverageVersion: version })
    await expect(verifyRootTaskHistoryEligibleVerifierRawPage(old.client, input, lock, version))
      .resolves.toEqual({ status: "incompatible", reason: "invalid_scope" })
    expect(old.calls).toEqual([])

    const current = fixture({ rows: [row], limit: 2, coverageVersion: version,
      sourceResults: { [row.turnId]: proved(row, { semanticsVersion: version }) } })
    await expect(verifyRootTaskHistoryEligibleVerifierRawPage(current.client, input, lock, version))
      .resolves.toMatchObject({ status: "verified", counts: { scanned: 1, matched: 1, ineligible: 0 } })
    expect(mocks.readSource).toHaveBeenLastCalledWith(current.client,
      { userId, sessionId, turnId: row.turnId, rootTaskId: row.rootTaskId }, lock, version)
    expect(current.calls[0]?.args.slice(0, 3)).toEqual([userId, version, generation])
  })

  it("matches exact current-generation source tuples and returns the unchanged full-page cursor", async () => {
    const rows = [turn("turn-a"), turn("turn-b", "in_progress", null, false)]
    const fake = fixture({ rows, limit: 2 })
    const input: Input = { userId, sessionId, sourceGeneration: generation, limit: 2 }
    const result = await verifyRootTaskHistoryEligibleVerifierRawPage(fake.client, input, lock)
    expect(result).toEqual({ status: "verified", nextCursor: fake.rawPage.nextCursor,
      counts: { scanned: 2, matched: 1, ineligible: 1 } })
    expect(result.status === "verified" && result.nextCursor).toBe(fake.rawPage.nextCursor)
    expect(fake.steps).toEqual(["owner-lock", "generation", "raw-page", "source:turn-a", "candidate", "generation"])
    expect(mocks.assertTransaction).toHaveBeenCalledWith(fake.client, userId, lock)
    expect(mocks.readGeneration).toHaveBeenCalledTimes(2)
    expect(mocks.readSource).toHaveBeenCalledTimes(1)
    const query = fake.calls[0]!
    expect(query.args).toEqual([userId, semanticsVersion, generation, "a".repeat(64), sessionId, largeXid8,
      "turn-a", "terminal-turn-a", "witness-turn-a"])
    expect(query.sql).toContain('candidate."terminalWitnessXid8" = $6::xid8')
    expect(query.sql).toContain('candidate."turnId" COLLATE "C" = $7::text COLLATE "C"')
    expect(query.sql).toContain('candidate."terminalEventId" COLLATE "C" = $8::text COLLATE "C"')
    expect(query.sql).toContain('candidate."terminalWitnessEventId" COLLATE "C" = $9::text COLLATE "C"')
    expect(query.sql).toContain("LIMIT 2 FOR SHARE")
    expect(fake.calls.every(call => /^\s*SELECT\b/.test(call.sql))).toBe(true)
  })

  it("preserves source ineligible status and returns a null cursor for a partial page", async () => {
    const row = turn("turn-no-proof")
    const fake = fixture({ rows: [row], limit: 4, sourceResults: { [row.turnId]: { status: "ineligible" } } })
    await expect(verifyRootTaskHistoryEligibleVerifierRawPage(fake.client, { userId, sessionId, sourceGeneration: generation, limit: 4 }, lock))
      .resolves.toEqual({ status: "verified", nextCursor: null, counts: { scanned: 1, matched: 0, ineligible: 1 } })
    expect(fake.calls).toHaveLength(0)
  })

  it("preserves incompatible source reasons and never returns a cursor", async () => {
    const row = turn("turn-ambiguous")
    const fake = fixture({ rows: [row], limit: 1,
      sourceResults: { [row.turnId]: { status: "incompatible", reason: "ambiguous_raw_candidates" } } })
    await expect(verifyRootTaskHistoryEligibleVerifierRawPage(fake.client, { userId, sessionId, sourceGeneration: generation, limit: 1 }, lock))
      .resolves.toEqual({ status: "incompatible", reason: "ambiguous_raw_candidates" })
    expect(fake.calls).toHaveLength(0)
    expect(mocks.readGeneration).toHaveBeenCalledTimes(1)
  })

  it("rejects a proved source tuple bound to a different owner or Turn", async () => {
    const row = turn("turn-source-scope")
    const fake = fixture({ rows: [row], limit: 1,
      sourceResults: { [row.turnId]: proved(row, { sessionId: "session-other" }) } })
    await expect(verifyRootTaskHistoryEligibleVerifierRawPage(fake.client, { userId, sessionId, sourceGeneration: generation, limit: 1 }, lock))
      .resolves.toEqual({ status: "incompatible", reason: "invalid_scope" })
    expect(fake.calls).toHaveLength(0)
  })

  it("rejects an active Turn with a locator before source proof", async () => {
    const row = turn("turn-active", "in_progress", "root-active", true)
    const fake = fixture({ rows: [row], limit: 1 })
    await expect(verifyRootTaskHistoryEligibleVerifierRawPage(fake.client, { userId, sessionId, sourceGeneration: generation, limit: 1 }, lock))
      .resolves.toEqual({ status: "incompatible", reason: "locator_mismatch" })
    expect(mocks.readSource).not.toHaveBeenCalled()
    expect(fake.calls).toHaveLength(0)
  })

  it.each([
    ["missing", { rows: [], rowCount: 0 }, "candidate_missing"],
    ["duplicate", { rows: [candidateFor(source(turn("turn-candidate"))), candidateFor(source(turn("turn-candidate"), { witnessEventId: "other" }))], rowCount: 2 }, "candidate_ambiguous"],
    ["foreign owner", { rows: [candidateFor(source(turn("turn-candidate")), { userId: "owner-other" })], rowCount: 1 }, "candidate_mismatch"],
    ["wrong generation", { rows: [candidateFor(source(turn("turn-candidate")), { sourceGeneration: "8" })], rowCount: 1 }, "candidate_mismatch"],
    ["wrong scope", { rows: [candidateFor(source(turn("turn-candidate")), { scopeKey: "b".repeat(64) })], rowCount: 1 }, "candidate_mismatch"],
    ["wrong Session", { rows: [candidateFor(source(turn("turn-candidate")), { sessionId: "session-other" })], rowCount: 1 }, "candidate_mismatch"],
    ["wrong Root", { rows: [candidateFor(source(turn("turn-candidate")), { rootTaskId: "root-other" })], rowCount: 1 }, "candidate_mismatch"],
    ["wrong Turn", { rows: [candidateFor(source(turn("turn-candidate")), { turnId: "turn-other" })], rowCount: 1 }, "candidate_mismatch"],
    ["wrong terminal", { rows: [candidateFor(source(turn("turn-candidate")), { terminalEventId: "other" })], rowCount: 1 }, "candidate_mismatch"],
    ["wrong witness", { rows: [candidateFor(source(turn("turn-candidate")), { terminalWitnessEventId: "other" })], rowCount: 1 }, "candidate_mismatch"],
    ["wrong XID8", { rows: [candidateFor(source(turn("turn-candidate")), { xid8: "91" })], rowCount: 1 }, "candidate_mismatch"],
    ["row count disagreement", { rows: [candidateFor(source(turn("turn-candidate")))], rowCount: 2 }, "candidate_mismatch"],
  ] as const)("fails closed on %s candidate evidence", async (_case, candidate, reason) => {
    const row = turn("turn-candidate")
    const fake = fixture({ rows: [row], limit: 1, candidates: { [row.turnId]: candidate } })
    await expect(verifyRootTaskHistoryEligibleVerifierRawPage(fake.client, { userId, sessionId, sourceGeneration: generation, limit: 1 }, lock))
      .resolves.toEqual({ status: "incompatible", reason })
    expect(vi.mocked(mocks.readGeneration)).toHaveBeenCalledTimes(1)
  })

  it("rejects unavailable or changed generation before exposing progress", async () => {
    const row = turn("turn-generation")
    const absent = fixture({ rows: [row], limit: 1, generations: [null] })
    await expect(verifyRootTaskHistoryEligibleVerifierRawPage(absent.client, { userId, sessionId, sourceGeneration: generation, limit: 1 }, lock))
      .resolves.toEqual({ status: "incompatible", reason: "generation_unavailable" })
    expect(mocks.readTurnPage).toHaveBeenCalledTimes(0)

    const stale = fixture({ rows: [row], limit: 1, generations: ["8"] })
    await expect(verifyRootTaskHistoryEligibleVerifierRawPage(stale.client, { userId, sessionId, sourceGeneration: generation, limit: 1 }, lock))
      .resolves.toEqual({ status: "incompatible", reason: "generation_mismatch" })
    expect(mocks.readTurnPage).toHaveBeenCalledTimes(0)

    const changed = fixture({ rows: [row], limit: 1, generations: [generation, "8"] })
    await expect(verifyRootTaskHistoryEligibleVerifierRawPage(changed.client, { userId, sessionId, sourceGeneration: generation, limit: 1 }, lock))
      .resolves.toEqual({ status: "incompatible", reason: "generation_mismatch" })
    expect(changed.calls).toHaveLength(1)
  })

  it("rejects malformed raw cursor or page shape before returning a successful result", async () => {
    const row = turn("turn-page")
    const after = { userId, sessionId, createdAt: "2026-12-01T09:00:00.000Z", turnId: "turn-before" }
    const fake = fixture({ rows: [row], limit: 1, after })
    vi.mocked(mocks.readTurnPage).mockResolvedValueOnce({ rows: [row], nextCursor: null })
    await expect(verifyRootTaskHistoryEligibleVerifierRawPage(fake.client, { userId, sessionId, sourceGeneration: generation, limit: 1, after }, lock))
      .resolves.toEqual({ status: "incompatible", reason: "raw_page_invalid" })
    expect(fake.calls).toHaveLength(0)
  })

  it("rejects a cursor with any key outside the exact C7 owner Session scope", async () => {
    const row = turn("turn-extra-cursor")
    const cursor = { userId, sessionId, createdAt: "2026-12-01T09:00:00.000Z", turnId: "turn-before", extra: "ignored" }
    const fake = fixture({ rows: [row], limit: 1, after: { userId, sessionId, createdAt: cursor.createdAt, turnId: cursor.turnId } })
    const input = { userId, sessionId, sourceGeneration: generation, limit: 1, after: cursor } as unknown as Input
    await expect(verifyRootTaskHistoryEligibleVerifierRawPage(fake.client, input, lock))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(mocks.assertTransaction).not.toHaveBeenCalled()
    expect(mocks.readGeneration).not.toHaveBeenCalled()
    expect(mocks.readTurnPage).not.toHaveBeenCalled()
  })

  it("uses the frozen validated coordinates and C7 cursor if caller input changes during generation read", async () => {
    const row = turn("turn-snapshot")
    const originalAfter = { userId, sessionId, createdAt: "2026-12-01T09:00:00.000Z", turnId: "turn-before" }
    const mutableAfter = { ...originalAfter }
    const input = { userId, sessionId, sourceGeneration: generation, limit: 1, after: mutableAfter }
    const fake = fixture({ rows: [row], limit: 1, after: { ...originalAfter } })
    const readGeneration = vi.mocked(mocks.readGeneration)
    const originalRead = readGeneration.getMockImplementation()!
    let readCount = 0
    readGeneration.mockImplementation(async (...args) => {
      const result = await originalRead(...args)
      readCount++
      if (readCount === 1) {
        input.userId = "owner-other"
        input.sessionId = "session-other"
        input.sourceGeneration = "8"
        mutableAfter.userId = "owner-other"
        mutableAfter.sessionId = "session-other"
        mutableAfter.createdAt = "2026-12-01T11:00:00.000Z"
        mutableAfter.turnId = "turn-mutated"
      }
      return result
    })

    await expect(verifyRootTaskHistoryEligibleVerifierRawPage(fake.client, input, lock)).resolves.toMatchObject({
      status: "verified", counts: { scanned: 1, matched: 1, ineligible: 0 },
    })
    expect(mocks.readGeneration).toHaveBeenCalledTimes(2)
    expect(mocks.readSource).toHaveBeenCalledWith(fake.client,
      { userId, sessionId, turnId: row.turnId, rootTaskId: row.rootTaskId }, lock, semanticsVersion)
    expect(fake.calls[0]?.args).toEqual([userId, semanticsVersion, generation, "a".repeat(64), sessionId, largeXid8,
      row.turnId, `terminal-${row.turnId}`, `witness-${row.turnId}`])
    expect(fake.rawPage.nextCursor).toEqual({ userId, sessionId, createdAt: row.createdAt, turnId: row.turnId })
  })
})
