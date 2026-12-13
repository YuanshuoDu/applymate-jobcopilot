import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { acquireRootTaskHistoryChronologyLock, type RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import type { RootTaskHistoryEligibleVerifierRunCursor } from "./root-task-history-eligible-verifier-page-codec.js"
import {
  RootTaskHistoryRunVerificationIntegrityError, verifyRootTaskHistoryEligibleRunPage,
} from "./root-task-history-eligible-verifier-run-page.js"

const scope = { userId: "owner", semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, sourceGeneration: "9223372036854775807" }
const scopeValues = [scope.userId, scope.semanticsVersion, scope.sourceGeneration]
const firstScope = "1".repeat(64), secondScope = "a".repeat(64), xid8 = "18446744073709551615"
const generationRow = { userId: scope.userId, semanticsVersion: scope.semanticsVersion, generation: scope.sourceGeneration }

function candidate(id: string, suffix: string, sessionId = "session-a", scopeKey = firstScope) {
  return { ...scope, scopeKey, sessionId, rootTaskId: "root-" + suffix, candidateId: id, serverEncoding: "UTF8",
    xid8, turnId: "turn-" + suffix, terminalEventId: "terminal-" + suffix, witnessEventId: "witness-" + suffix }
}
type StoredCandidate = ReturnType<typeof candidate>
function run(oldest: StoredCandidate, newest = oldest) {
  return { ...scope, scopeKey: newest.scopeKey, sessionId: newest.sessionId, serverEncoding: "UTF8",
    oldestCandidateId: oldest.candidateId, oldestXid8: oldest.xid8, oldestTurnId: oldest.turnId,
    oldestTerminalEventId: oldest.terminalEventId, oldestWitnessEventId: oldest.witnessEventId,
    newestCandidateId: newest.candidateId, newestXid8: newest.xid8, newestTurnId: newest.turnId,
    newestTerminalEventId: newest.terminalEventId, newestWitnessEventId: newest.witnessEventId }
}
type StoredRun = ReturnType<typeof run>
function cursor(row: StoredRun): RootTaskHistoryEligibleVerifierRunCursor {
  return { ...scope, scopeKey: row.scopeKey, sessionId: row.sessionId, xid8: row.newestXid8,
    turnId: row.newestTurnId, terminalEventId: row.newestTerminalEventId, witnessEventId: row.newestWitnessEventId }
}
function key(row: StoredRun): readonly string[] {
  return [row.scopeKey, row.sessionId, row.newestXid8, row.newestTurnId, row.newestTerminalEventId, row.newestWitnessEventId]
}

const oldest = candidate("9007199254740993", "a")
const newest = candidate("9007199254740994", "\uE000")
const nextOldest = candidate("9007199254740995", "\u{10000}")
const nextNewest = candidate("9223372036854775807", "\u{10001}")
const otherSession = { ...candidate("5", "a", "session-b"), xid8: "2" }
const otherScope = { ...candidate("6", "a", "session-b", secondScope), xid8: "1" }
const first = run(oldest, newest), second = run(nextOldest, nextNewest), third = run(otherSession), fourth = run(otherScope)
const directory = [first, second, third, fourth]
const candidates = [newest, oldest, nextNewest, nextOldest, otherSession, otherScope]

type FixtureOptions = Readonly<{
  priorRows?: readonly unknown[]
  endpointRows?: readonly unknown[]
  endpointError?: Error
  generations?: readonly (readonly unknown[])[]
  transactionXids?: readonly string[]
}>

async function fixture(scans: readonly (readonly unknown[])[], options: FixtureOptions = {}) {
  const pending = [...scans], generations = [...(options.generations ?? [])]
  const transactionXids = [...(options.transactionXids ?? [])]
  const operations: string[] = []
  const result = (rows: readonly unknown[]) => ({ rows, rowCount: rows.length })
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    if (sql.includes("pg_advisory_xact_lock")) return result([])
    if (sql.includes("pg_current_xact_id()")) {
      operations.push("transaction")
      return result([{ xid8: transactionXids.shift() ?? "99" }])
    }
    if (sql.includes('FROM "agent_root_history_eligible_source_generations"')) {
      operations.push("generation")
      expect(values).toEqual(scopeValues.slice(0, 2))
      return result(generations.shift() ?? [generationRow])
    }
    expect(sql).toMatch(/^SELECT /)
    expect(sql).not.toMatch(/"isCertified"|\b(?:OFFSET|UPDATE|INSERT|DELETE|COUNT)\b|::numeric/i)
    expect(values.slice(0, 3)).toEqual(scopeValues)
    if (sql.includes('FROM "agent_root_history_session_runs"')) {
      if (sql.includes(") = ($6::xid8")) {
        operations.push("prior")
        return result(options.priorRows ?? directory.filter(row => key(row).every((part, index) => part === values[index + 3])))
      }
      operations.push("scan")
      const rows = pending.shift()
      if (!rows) throw new Error("Unexpected additional run scan")
      return result(rows)
    }
    if (sql.includes('candidate."candidateId" = ANY($6::bigint[])')) {
      operations.push("endpoints")
      if (options.endpointError) throw options.endpointError
      const ids = values[5] as readonly string[]
      return result(options.endpointRows ?? candidates.filter(row =>
        row.scopeKey === values[3] && row.sessionId === values[4] && ids.includes(row.candidateId)))
    }
    throw new Error("Unexpected run verification query")
  })
  const client = { query } as unknown as Pick<pg.PoolClient, "query">
  const lock = await acquireRootTaskHistoryChronologyLock(client, scope.userId)
  query.mockClear()
  operations.length = 0
  return { client, lock, query, operations }
}

describe("independent eligible run page", () => {
  it("admits only emitted runs, re-reads both endpoints by immutable IDs, and preserves native order through scope and Session changes", async () => {
    const test = await fixture([[first, second], [second, third], [third, fourth], [fourth]])
    let after: RootTaskHistoryEligibleVerifierRunCursor | undefined
    for (const [row, hasMore] of [[first, true], [second, true], [third, true], [fourth, false]] as const) {
      const verified = await verifyRootTaskHistoryEligibleRunPage(test.client, { ...scope, after }, test.lock, 1)
      expect(verified).toEqual({ verifiedCount: 1, hasMore, nextCursor: hasMore ? cursor(row) : null })
      expect(Object.isFrozen(verified)).toBe(true)
      if (verified.nextCursor) expect(Object.isFrozen(verified.nextCursor)).toBe(true)
      after = verified.nextCursor ?? undefined
    }
    const scans = test.query.mock.calls.filter(([sql]) => sql.includes('ORDER BY run."scopeKey"'))
    expect(scans.map(([, values]) => values)).toEqual([
      [...scopeValues, 2], ...[first, second, third].map(row => [...scopeValues, ...key(row), 2]),
    ])
    expect(scans[1]?.[0]).toContain('> ($4::varchar, $5::text, $6::xid8, $7::text COLLATE "C"')
    const anchors = test.query.mock.calls.filter(([sql]) => sql.includes(") = ($6::xid8"))
    expect(anchors.map(([, values]) => values)).toEqual([first, second, third].map(row => [...scopeValues, ...key(row)]))
    const endpoints = test.query.mock.calls.filter(([sql]) => sql.includes("ANY($6::bigint[])"))
    expect(endpoints.map(([, values]) => values)).toEqual([first, first, second, second, third, third, fourth].map(row =>
      [...scopeValues, row.scopeKey, row.sessionId, [...new Set([row.oldestCandidateId, row.newestCandidateId])]]))
    expect(test.operations.slice(-4)).toEqual(["endpoints", "endpoints", "transaction", "generation"])
  })

  it.each([
    { name: "overlap across a page boundary", row: run(oldest, nextNewest), acrossBoundary: true },
    { name: "shared endpoint across a page boundary", row: run(newest, nextNewest), acrossBoundary: true },
    { name: "overlap within one page", row: run(oldest, nextNewest), acrossBoundary: false },
    { name: "shared endpoint within one page", row: run(newest, nextNewest), acrossBoundary: false },
  ])("rejects $name", async ({ row, acrossBoundary }) => {
    const earlierOldest = candidate("7", "0")
    const earlier = run(earlierOldest, newest)
    const test = await fixture([[...(acrossBoundary ? [] : [earlier]), row]], {
      priorRows: [earlier], endpointRows: [earlierOldest, newest],
    })
    await expect(verifyRootTaskHistoryEligibleRunPage(
      test.client, { ...scope, after: acrossBoundary ? cursor(earlier) : undefined }, test.lock, 2,
    )).rejects.toBeInstanceOf(RootTaskHistoryRunVerificationIntegrityError)
    expect(test.operations.filter(item => item === "endpoints")).toHaveLength(1)
  })

  it("re-proves the prior run and the generation on an empty continuation", async () => {
    const test = await fixture([[]])
    await expect(verifyRootTaskHistoryEligibleRunPage(test.client, { ...scope, after: cursor(first) }, test.lock))
      .resolves.toEqual({ verifiedCount: 0, hasMore: false, nextCursor: null })
    expect(test.operations.slice(-4)).toEqual(["prior", "endpoints", "transaction", "generation"])
  })

  it.each([
    { name: "missing", priorRows: [] },
    { name: "ambiguous", priorRows: [first, run(newest)] },
    { name: "foreign Session", priorRows: [{ ...first, sessionId: "wrong" }] },
  ])("rejects a $name prior run on an empty continuation", async ({ priorRows }) => {
    const test = await fixture([[]], { priorRows })
    await expect(verifyRootTaskHistoryEligibleRunPage(test.client, { ...scope, after: cursor(first) }, test.lock))
      .rejects.toBeInstanceOf(RootTaskHistoryRunVerificationIntegrityError)
    expect(test.operations).not.toContain("endpoints")
  })

  it("rejects a duplicate newest position in C8C.1 lookahead before endpoint reads", async () => {
    const test = await fixture([[first, run(newest)]])
    await expect(verifyRootTaskHistoryEligibleRunPage(test.client, scope, test.lock, 1))
      .rejects.toBeInstanceOf(RootTaskHistoryRunVerificationIntegrityError)
    expect(test.operations).not.toContain("endpoints")
  })

  it.each([
    { name: "missing", rows: [oldest] },
    { name: "duplicate", rows: [oldest, oldest] },
    { name: "foreign scope", rows: [oldest, { ...newest, scopeKey: secondScope }] },
    { name: "foreign Session", rows: [oldest, { ...newest, sessionId: otherSession.sessionId }] },
    { name: "foreign generation", rows: [oldest, { ...newest, sourceGeneration: "4" }] },
    { name: "wrong candidate ID", rows: [oldest, { ...newest, candidateId: "8" }] },
    { name: "malformed xid8", rows: [oldest, { ...newest, xid8: "18446744073709551616" }] },
  ])("rejects a $name endpoint without progress", async ({ rows }) => {
    const test = await fixture([[first, second]], { endpointRows: rows })
    await expect(verifyRootTaskHistoryEligibleRunPage(test.client, scope, test.lock, 1))
      .rejects.toBeInstanceOf(RootTaskHistoryRunVerificationIntegrityError)
  })

  it("rejects an unbranded lock and detects owner transaction drift after endpoint proof", async () => {
    const test = await fixture([[first]], { transactionXids: ["99", "99", "99", "100"] })
    const unbranded = { userId: scope.userId, xid8: "99" } as RootTaskHistoryChronologyLock
    await expect(verifyRootTaskHistoryEligibleRunPage(test.client, scope, unbranded))
      .rejects.toBeInstanceOf(RootTaskHistoryRunVerificationIntegrityError)
    expect(test.query).not.toHaveBeenCalled()
    await expect(verifyRootTaskHistoryEligibleRunPage(test.client, scope, test.lock))
      .rejects.toBeInstanceOf(RootTaskHistoryRunVerificationIntegrityError)
    expect(test.operations.slice(-2)).toEqual(["endpoints", "transaction"])
  })

  it("checks the authoritative generation again after endpoint proof", async () => {
    const test = await fixture([[first]], { generations: [[generationRow], [generationRow], [{ ...generationRow, generation: "4" }]] })
    await expect(verifyRootTaskHistoryEligibleRunPage(test.client, scope, test.lock))
      .rejects.toBeInstanceOf(RootTaskHistoryRunVerificationIntegrityError)
    expect(test.operations.slice(-3)).toEqual(["endpoints", "transaction", "generation"])
  })

  it.each(["40001", "40P01", "55P03", "57014"])("preserves only the known transient SQLSTATE %s", async code => {
    const test = await fixture([[first]], { endpointError: Object.assign(new Error("private database data"), { code }) })
    const result = verifyRootTaskHistoryEligibleRunPage(test.client, scope, test.lock)
    await expect(result).rejects.toMatchObject({ code, message: "root_task_history_run_verification_sql_transient" })
    await expect(result).rejects.not.toHaveProperty("cause")
  })

  it("scrubs an unrecognized storage failure", async () => {
    const test = await fixture([[first]], { endpointError: Object.assign(new Error("private database data"), { code: "XX000" }) })
    const result = verifyRootTaskHistoryEligibleRunPage(test.client, scope, test.lock)
    await expect(result).rejects.toMatchObject({ code: "persistence_conflict", message: "root_task_history_run_verification_unavailable" })
    await expect(result).rejects.not.toHaveProperty("cause")
  })
})
