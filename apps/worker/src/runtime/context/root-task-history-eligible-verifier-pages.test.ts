import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { acquireRootTaskHistoryChronologyLock, type RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import {
  readRootTaskHistoryEligibleVerifierCandidatePage, readRootTaskHistoryEligibleVerifierRunPage,
  type RootTaskHistoryEligibleVerifierCandidateCursor, type RootTaskHistoryEligibleVerifierRunCursor,
} from "./root-task-history-eligible-verifier-pages.js"

const scope = {
  userId: "owner", semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, sourceGeneration: "9223372036854775806",
}
const scopeValues = [scope.userId, scope.semanticsVersion, scope.sourceGeneration]
const firstScope = "1".repeat(64), secondScope = "b".repeat(64)
const maximumXid8 = "18446744073709551615", priorXid8 = "18446744073709551614"
const transactionXid8 = "18446744073709551613"
const conflict = { code: "persistence_conflict" }

function order(id: string, xid8: string) {
  return { xid8, turnId: "turn-" + id, terminalEventId: "terminal-" + id, witnessEventId: "witness-" + id }
}
function candidate(id: string, xid8: string, overrides: Record<string, unknown> = {}) {
  return { ...scope, scopeKey: firstScope, sessionId: "session", rootTaskId: "root", serverEncoding: "UTF8",
    candidateId: id, ...order(id, xid8), ...overrides }
}
function candidateAfter(id: string, xid8: string, scopeKey = firstScope): RootTaskHistoryEligibleVerifierCandidateCursor {
  return { ...scope, scopeKey, ...order(id, xid8) }
}
function run(oldestId: string, oldestXid8: string, newestId: string, newestXid8: string, overrides: Record<string, unknown> = {}) {
  const oldest = order(oldestId, oldestXid8), newest = order(newestId, newestXid8)
  return { ...scope, scopeKey: firstScope, sessionId: "session", serverEncoding: "UTF8",
    oldestCandidateId: oldestId, oldestXid8, oldestTurnId: oldest.turnId, oldestTerminalEventId: oldest.terminalEventId,
    oldestWitnessEventId: oldest.witnessEventId, newestCandidateId: newestId, newestXid8, newestTurnId: newest.turnId,
    newestTerminalEventId: newest.terminalEventId, newestWitnessEventId: newest.witnessEventId, ...overrides }
}
const generationRow = { userId: scope.userId, semanticsVersion: scope.semanticsVersion, generation: scope.sourceGeneration }
type Options = {
  generations?: readonly (readonly unknown[])[]
  rowCounts?: readonly number[]
  xid8?: string
  moveTransactionOnPage?: boolean
}

async function fixture(pages: readonly (readonly unknown[])[], options: Options = {}) {
  const pending = [...pages], generations = [...(options.generations ?? [])]
  let xid8 = options.xid8 ?? transactionXid8
  const windows: { sql: string; args: unknown[] }[] = [], events: string[] = []
  const query = vi.fn(async (sql: string, args: unknown[] = []) => {
    if (sql.includes("pg_advisory_xact_lock")) return { rows: [], rowCount: 1 }
    if (sql.includes("pg_current_xact_id()")) {
      events.push("transaction")
      return { rows: [{ xid8 }], rowCount: 1 }
    }
    if (sql.includes('FROM "agent_root_history_eligible_source_generations"')) {
      events.push("generation")
      expect(args).toEqual(scopeValues.slice(0, 2))
      const rows = generations.shift() ?? [generationRow]
      return { rows, rowCount: rows.length }
    }
    if (!sql.includes('FROM "agent_root_history_eligible_candidates"')
      && !sql.includes('FROM "agent_root_history_session_runs"')) throw new Error("Unexpected verifier fixture query")
    const rows = pending.shift()
    if (!rows) throw new Error("Unexpected additional verifier page query")
    events.push(sql.includes('FROM "agent_root_history_session_runs"') ? "run" : "candidate")
    windows.push({ sql, args })
    if (options.moveTransactionOnPage) xid8 = "99"
    return { rows, rowCount: options.rowCounts?.[windows.length - 1] ?? rows.length }
  })
  const client = { query } as unknown as Pick<pg.PoolClient, "query">
  const lock = await acquireRootTaskHistoryChronologyLock(client, scope.userId)
  query.mockClear()
  events.length = 0
  return { client, lock, query, windows, events }
}

function expectReadOnlyWindow(sql: string) {
  expect(sql).toMatch(/^SELECT /)
  expect(sql).toContain('"semanticsVersion" = $2')
  expect(sql).toContain('"sourceGeneration" = $3::bigint')
  expect(sql).not.toMatch(/\b(?:OFFSET|JOIN|COUNT|UPDATE|INSERT|DELETE|TRUNCATE|ALTER|CREATE|SET)\b|::numeric/i)
  expect(sql).toMatch(/LIMIT \$[0-9]+::integer$/)
}

describe("candidate verifier pages", () => {
  it("uses the ordered prefix, then spends only remaining lookahead budget on later scopes", async () => {
    const first = candidate("9223372036854775807", maximumXid8), second = candidate("9223372036854775806", priorXid8)
    const carry = candidate("33", "123")
    const later = candidate("34", "400", { scopeKey: secondScope })
    const last = candidate("35", "399", { scopeKey: secondScope })
    const test = await fixture([[first, second, carry], [carry], [later, last], [last], []])

    const start = await readRootTaskHistoryEligibleVerifierCandidatePage(test.client, scope, test.lock, 2)
    expect(start.rows.map(row => row.candidateId)).toEqual([first.candidateId, second.candidateId])
    expect(start.rows[0]).toMatchObject({ ...scope, scopeKey: firstScope, candidateId: first.candidateId, xid8: maximumXid8,
      sessionId: first.sessionId, rootTaskId: first.rootTaskId, witnessEventId: first.witnessEventId })
    expect(start.rows[0]).not.toHaveProperty("serverEncoding")
    expect(start.hasMore).toBe(true)
    expect(start.nextCursor).toEqual(candidateAfter(second.candidateId, priorXid8))

    const middle = await readRootTaskHistoryEligibleVerifierCandidatePage(test.client, { ...scope, after: start.nextCursor! }, test.lock, 2)
    expect(middle.rows.map(row => row.candidateId)).toEqual([carry.candidateId, later.candidateId])
    expect(middle.hasMore).toBe(true)
    expect(middle.nextCursor).toEqual(candidateAfter(later.candidateId, later.xid8, secondScope))

    const end = await readRootTaskHistoryEligibleVerifierCandidatePage(test.client, { ...scope, after: middle.nextCursor! }, test.lock, 2)
    expect(end.rows.map(row => row.candidateId)).toEqual([last.candidateId])
    expect(end).toMatchObject({ hasMore: false, nextCursor: null })
    expect(test.windows.map(({ args }) => args)).toEqual([
      [...scopeValues, 3],
      [...scopeValues, firstScope, priorXid8, second.turnId, second.terminalEventId, second.witnessEventId, 3],
      [...scopeValues, firstScope, 2],
      [...scopeValues, secondScope, later.xid8, later.turnId, later.terminalEventId, later.witnessEventId, 3],
      [...scopeValues, secondScope, 2],
    ])
    const statements = test.windows.map(({ sql }) => sql)
    statements.forEach(sql => {
      expectReadOnlyWindow(sql)
      expect(sql).toContain('ORDER BY candidate."scopeKey" ASC, candidate."terminalWitnessXid8" DESC, candidate."turnId" COLLATE "C" DESC')
    })
    expect(statements[0]).not.toContain('AND candidate."scopeKey"')
    expect(statements[1]).toContain('candidate."scopeKey" = $4::varchar')
    expect(statements[1]).toContain('< ($5::xid8, $6::text COLLATE "C", $7::text COLLATE "C", $8::text COLLATE "C")')
    expect(statements[2]).toContain('candidate."scopeKey" > $4::varchar')
    expect(statements[2]).not.toContain('$5::xid8')
    expect(test.events).toEqual([
      "transaction", "generation", "candidate", "transaction", "generation",
      "transaction", "generation", "candidate", "candidate", "transaction", "generation",
      "transaction", "generation", "candidate", "candidate", "transaction", "generation",
    ])
  })

  it("stays in a fixed scope when that seek already fills the lookahead budget", async () => {
    const test = await fixture([[candidate("6", "6"), candidate("5", "5")]])
    const result = await readRootTaskHistoryEligibleVerifierCandidatePage(
      test.client, { ...scope, after: candidateAfter("7", "7") }, test.lock, 1,
    )
    expect(result.nextCursor).toEqual(candidateAfter("6", "6"))
    expect(test.windows).toHaveLength(1)
    expect(test.windows[0]?.args.at(-1)).toBe(2)
  })

  it("uses the full default budget on the initial seek and returns an exact empty page", async () => {
    const test = await fixture([[]])
    await expect(readRootTaskHistoryEligibleVerifierCandidatePage(test.client, scope, test.lock))
      .resolves.toEqual({ rows: [], hasMore: false, nextCursor: null })
    expect(test.windows[0]?.args).toEqual([...scopeValues, 65])
  })

  it("rejects a duplicate order position in the lookahead even when Session and bigint identity differ", async () => {
    const row = candidate("13", "35")
    const test = await fixture([[row, { ...row, sessionId: "other-session", candidateId: "14" }]])
    await expect(readRootTaskHistoryEligibleVerifierCandidatePage(test.client, scope, test.lock, 1)).rejects.toMatchObject(conflict)
  })

  it.each([
    { name: "foreign fixed scope", pages: [[candidate("4", "4", { scopeKey: secondScope })]], seeks: 1 },
    { name: "equal later scope", pages: [[], [candidate("4", "4")]], seeks: 2 },
    { name: "at the strict cursor", pages: [[candidate("5", "5"), candidate("4", "4")]], seeks: 1 },
  ])("rejects $name on continuation", async ({ pages, seeks }) => {
    const test = await fixture(pages)
    await expect(readRootTaskHistoryEligibleVerifierCandidatePage(
      test.client, { ...scope, after: candidateAfter("5", "5") }, test.lock, 1,
    )).rejects.toMatchObject(conflict)
    expect(test.windows).toHaveLength(seeks)
  })

  it("rejects reused candidate identity and invalid row counts, including in lookahead", async () => {
    const first = candidate("12", "30")
    const tests = await Promise.all([
      fixture([[first, candidate(first.candidateId, "29")]]),
      fixture([[first]], { rowCounts: [0] }),
      fixture([[first, candidate("2", "29"), candidate("3", "28")]]),
      fixture([[first, candidate("2", "29", { userId: "foreign" })]]),
    ])
    for (const test of tests) {
      await expect(readRootTaskHistoryEligibleVerifierCandidatePage(test.client, scope, test.lock, 1)).rejects.toMatchObject(conflict)
    }
  })
})

describe("run verifier pages", () => {
  it("reads exact endpoints and seeks the native composite newest tuple without recollating Session prefixes", async () => {
    const first = run("6", "6", "7", priorXid8, { sessionId: "session-ä" })
    const second = run("9223372036854775805", maximumXid8, "9223372036854775805", maximumXid8, { sessionId: "session-ä" })
    const third = run("9", "8", "10", "9", { sessionId: "session-z" })
    const last = run("11", "11", "11", "11", { scopeKey: secondScope })
    const test = await fixture([[first, second, third], [third, last]])
    const page = await readRootTaskHistoryEligibleVerifierRunPage(test.client, scope, test.lock, 2)
    expect(page.rows[0]).toEqual({
      ...scope, scopeKey: firstScope, sessionId: first.sessionId,
      oldest: { ...order("6", "6"), candidateId: "6" },
      newest: { ...order("7", priorXid8), candidateId: "7" },
    })
    const expected: RootTaskHistoryEligibleVerifierRunCursor = {
      ...scope, scopeKey: firstScope, sessionId: second.sessionId, ...order(second.newestCandidateId, maximumXid8),
    }
    expect(page.hasMore).toBe(true)
    expect(page.nextCursor).toEqual(expected)
    const end = await readRootTaskHistoryEligibleVerifierRunPage(test.client, { ...scope, after: page.nextCursor! }, test.lock, 2)
    expect(end.rows.map(row => row.sessionId)).toEqual([third.sessionId, last.sessionId])
    expect(end).toMatchObject({ hasMore: false, nextCursor: null })

    expect(test.windows.map(({ args }) => args)).toEqual([
      [...scopeValues, 3],
      [...scopeValues, firstScope, second.sessionId, maximumXid8, second.newestTurnId, second.newestTerminalEventId,
        second.newestWitnessEventId, 3],
    ])
    for (const { sql } of test.windows) {
      expectReadOnlyWindow(sql)
      expect(sql).toContain('ORDER BY run."scopeKey" ASC, run."sessionId" ASC, run."newestXid8" ASC, run."newestTurnId" COLLATE "C" ASC')
      expect(sql).not.toMatch(/"(scopeKey|sessionId)"\s+COLLATE|"isCertified"/)
    }
    expect(test.windows[1]?.sql).toContain('AND (run."scopeKey", run."sessionId", run."newestXid8", run."newestTurnId" COLLATE "C"')
    expect(test.windows[1]?.sql).toContain('> ($4::varchar, $5::text, $6::xid8, $7::text COLLATE "C", $8::text COLLATE "C", $9::text COLLATE "C")')
    expect(test.events).toEqual([
      "transaction", "generation", "run", "transaction", "generation",
      "transaction", "generation", "run", "transaction", "generation",
    ])
  })

  it("rejects a newest-position duplicate straddling a page boundary with distinct oldest positions", async () => {
    const test = await fixture([[run("1", "1", "3", "3"), run("2", "2", "3", "3")]])
    await expect(readRootTaskHistoryEligibleVerifierRunPage(test.client, scope, test.lock, 1)).rejects.toMatchObject(conflict)
    expect(test.windows[0]?.args.at(-1)).toBe(2)
  })

  it.each([
    { name: "a re-entered Session prefix", rows: [
      run("1", "1", "2", "2"), run("3", "3", "4", "4", { sessionId: "second" }), run("5", "5", "6", "6"),
    ] },
    { name: "a repeated oldest primary key", rows: [run("1", "1", "2", "2"), run("1", "1", "3", "3")] },
    { name: "a backwards newest tuple", rows: [run("3", "3", "4", "4"), run("1", "1", "2", "2")] },
  ])("rejects $name", async ({ rows }) => {
    const test = await fixture([rows])
    await expect(readRootTaskHistoryEligibleVerifierRunPage(test.client, scope, test.lock, 2)).rejects.toMatchObject(conflict)
  })

  it("rejects a run at the strict continuation cursor", async () => {
    const exact = run("2", "2", "3", "3")
    const test = await fixture([[exact]])
    const after = { ...candidateAfter("3", "3"), sessionId: exact.sessionId }
    await expect(readRootTaskHistoryEligibleVerifierRunPage(test.client, { ...scope, after }, test.lock, 1)).rejects.toMatchObject(conflict)
  })
})

describe("verifier page owner and generation fences", () => {
  it.each([
    { name: "missing", rows: [] },
    { name: "foreign", rows: [{ ...generationRow, userId: "other" }] },
    { name: "stale", rows: [{ ...generationRow, generation: "5" }] },
    { name: "ambiguous", rows: [generationRow, generationRow] },
  ])("rejects a $name generation before any directory query", async ({ rows }) => {
    const test = await fixture([], { generations: [rows] })
    await expect(readRootTaskHistoryEligibleVerifierCandidatePage(test.client, scope, test.lock)).rejects.toMatchObject(conflict)
    expect(test.events).toEqual(["transaction", "generation"])
    expect(test.windows).toHaveLength(0)
  })

  it("discards the page if the authoritative generation changes after its read", async () => {
    const test = await fixture([[run("2", "2", "3", "3")]], {
      generations: [[generationRow], [{ ...generationRow, generation: "9223372036854775807" }]],
    })
    await expect(readRootTaskHistoryEligibleVerifierRunPage(test.client, scope, test.lock, 1)).rejects.toMatchObject(conflict)
    expect(test.events).toEqual(["transaction", "generation", "run", "transaction", "generation"])
  })

  it("requires the actual branded owner lock on the same live transaction before and after the read", async () => {
    const test = await fixture([[candidate("12", "30")]], { moveTransactionOnPage: true })
    const unbranded = { userId: scope.userId, xid8: transactionXid8 } as RootTaskHistoryChronologyLock
    const otherOwner = await acquireRootTaskHistoryChronologyLock(test.client, "other")
    test.events.length = 0
    await expect(readRootTaskHistoryEligibleVerifierCandidatePage(test.client, scope, unbranded)).rejects.toMatchObject(conflict)
    await expect(readRootTaskHistoryEligibleVerifierCandidatePage(test.client, scope, otherOwner)).rejects.toMatchObject(conflict)
    expect(test.events).toEqual([])
    const otherTransaction = await fixture([], { xid8: "123" })
    await expect(readRootTaskHistoryEligibleVerifierCandidatePage(otherTransaction.client, scope, test.lock)).rejects.toMatchObject(conflict)
    expect(otherTransaction.events).toEqual(["transaction"])
    await expect(readRootTaskHistoryEligibleVerifierCandidatePage(test.client, scope, test.lock)).rejects.toMatchObject(conflict)
    expect(test.events).toEqual(["transaction", "generation", "candidate", "transaction"])
  })

  it.each([0, 1.5, 65, Number.NaN])("rejects an invalid page cap before using the client", async limit => {
    const test = await fixture([])
    await expect(readRootTaskHistoryEligibleVerifierCandidatePage(test.client, scope, test.lock, limit)).rejects.toMatchObject(conflict)
    expect(test.query).not.toHaveBeenCalled()
  })

  it("rejects a foreign continuation cursor before using the client", async () => {
    const test = await fixture([])
    const after = { ...candidateAfter("1", "1"), sourceGeneration: "1" }
    await expect(readRootTaskHistoryEligibleVerifierCandidatePage(test.client, { ...scope, after }, test.lock)).rejects.toMatchObject(conflict)
    expect(test.query).not.toHaveBeenCalled()
  })
})
