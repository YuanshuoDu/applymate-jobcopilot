import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION } from "./root-task-history-origin.js"
import { acquireRootTaskHistoryChronologyLock, type RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import { verifyRootTaskHistoryEligibleCandidatePage } from "./root-task-history-eligible-verifier-candidate-page.js"
import { readRootTaskHistoryEligibleSource, type RootTaskHistoryEligibleSourceTuple } from "./root-task-history-eligible-window-source.js"

vi.mock("./root-task-history-eligible-window-source.js", () => ({ readRootTaskHistoryEligibleSource: vi.fn() }))

const scope: { userId: string; semanticsVersion: number; sourceGeneration: string } = {
  userId: "owner", semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, sourceGeneration: "9223372036854775807",
}
const firstScope = "1".repeat(64), secondScope = "a".repeat(64)
const xid8 = "18446744073709551614"
const generationRow = { userId: scope.userId, semanticsVersion: scope.semanticsVersion, generation: scope.sourceGeneration }

function candidate(id: string, suffix: string, sessionId = "session-a", scopeKey = firstScope) {
  return { ...scope, scopeKey, sessionId, rootTaskId: "root-" + suffix, candidateId: id, serverEncoding: "UTF8",
    xid8, turnId: "turn-" + suffix, terminalEventId: "terminal-" + suffix, witnessEventId: "witness-" + suffix }
}
type Candidate = ReturnType<typeof candidate>
function cursor({ scopeKey, xid8, turnId, terminalEventId, witnessEventId }: Candidate) {
  return { ...scope, scopeKey, xid8, turnId, terminalEventId, witnessEventId }
}
function sourceOf({ candidateId: _id, sourceGeneration: _generation, serverEncoding: _encoding, ...source }: Candidate) {
  return { status: "proved" as const, source }
}
function run(oldest: Candidate, newest = oldest) {
  return { ...scope, semanticsVersion: newest.semanticsVersion, scopeKey: newest.scopeKey, sessionId: newest.sessionId, serverEncoding: "UTF8",
    oldestCandidateId: oldest.candidateId, oldestXid8: oldest.xid8, oldestTurnId: oldest.turnId,
    oldestTerminalEventId: oldest.terminalEventId, oldestWitnessEventId: oldest.witnessEventId,
    newestCandidateId: newest.candidateId, newestXid8: newest.xid8, newestTurnId: newest.turnId,
    newestTerminalEventId: newest.terminalEventId, newestWitnessEventId: newest.witnessEventId }
}
const newest = candidate("9223372036854775807", "c"), oldest = candidate("9007199254740993", "b")
const otherSession = candidate("12", "a", "session-b")
const otherScope = candidate("13", "z", "session-b", secondScope)
const candidates = [newest, oldest, otherSession, otherScope]
const fullRun = run(oldest, newest)
const errorReason = (reason: string) => ({ code: "persistence_conflict", message: "root_task_history_candidate_verification_" + reason })
type FixtureOptions = {
  coverageVersion?: number
  known?: readonly Candidate[]
  runs?: Readonly<Record<string, readonly unknown[]>>
  generations?: readonly (readonly unknown[])[]
  unavailableEndpoints?: boolean
}

async function fixture(pages: readonly (readonly unknown[])[], options: FixtureOptions = {}) {
  const pending = [...pages], generations = [...(options.generations ?? [])]
  const known = options.known ?? candidates
  const semanticsVersion = options.coverageVersion ?? scope.semanticsVersion
  const operations: string[] = []
  const result = (rows: readonly unknown[]) => ({ rows, rowCount: rows.length })
  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
    if (sql.includes("pg_advisory_xact_lock")) return result([])
    if (sql.includes("pg_current_xact_id()")) { operations.push("transaction"); return result([{ xid8: "99" }]) }
    if (sql.includes('FROM "agent_root_history_eligible_source_generations"')) {
      operations.push("generation")
      expect(values).toEqual([scope.userId, semanticsVersion])
      return result(generations.shift() ?? [{ ...generationRow, semanticsVersion, ...(semanticsVersion === EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION ? { consentVersion: 4 } : {}) }])
    }
    expect(sql).toMatch(/^SELECT /)
    expect(sql).not.toMatch(/"isCertified"|\b(?:UPDATE|INSERT|DELETE|OFFSET|SAVEPOINT)\b/i)
    expect(values.slice(0, 3)).toEqual([scope.userId, semanticsVersion, scope.sourceGeneration])
    if (sql.includes('FROM "agent_root_history_session_runs"')) {
      operations.push("run")
      const row = known.find(entry => entry.scopeKey === values[3] && entry.sessionId === values[4]
        && entry.xid8 === values[5] && entry.turnId === values[6]
        && entry.terminalEventId === values[7] && entry.witnessEventId === values[8])
      if (!row) throw new Error("Unknown verifier run seek")
      return result(options.runs?.[row.turnId] ?? [run(row)])
    }
    if (sql.includes('candidate."candidateId" = ANY')) {
      operations.push("endpoints")
      if (options.unavailableEndpoints) throw new Error("private underlying endpoint data")
      const ids = values[5] as string[]
      return result(known.filter(row => row.scopeKey === values[3] && row.sessionId === values[4] && ids.includes(row.candidateId)))
    }
    if (sql.includes(") = ($5::xid8")) {
      operations.push("prior")
      const matches = known.filter(row => row.scopeKey === values[3] && row.xid8 === values[4] && row.turnId === values[5]
        && row.terminalEventId === values[6] && row.witnessEventId === values[7])
      return result(matches)
    }
    if (!sql.includes('FROM "agent_root_history_eligible_candidates"')) throw new Error("Unexpected verifier fixture query")
    const rows = pending.shift()
    if (!rows) throw new Error("Unexpected additional verifier scan")
    operations.push("scan")
    return result(rows)
  })
  const client = { query } as unknown as Pick<pg.PoolClient, "query">
  const lock = await acquireRootTaskHistoryChronologyLock(client, scope.userId)
  query.mockClear()
  operations.length = 0
  vi.mocked(readRootTaskHistoryEligibleSource).mockReset().mockImplementation(async (sourceClient, owner, sourceLock) => {
    expect(sourceClient).toBe(client)
    expect(sourceLock).toBe(lock)
    operations.push("source")
    const row = known.find(entry => entry.userId === owner.userId && entry.sessionId === owner.sessionId
      && entry.turnId === owner.turnId && entry.rootTaskId === owner.rootTaskId)
    return row ? sourceOf(row) : { status: "ineligible" }
  })
  return { client, lock, query, operations }
}

describe("candidate-to-source and contiguous-run page proof", () => {
  it("verifies equal-XID8 ties across pages, a different Session, and a new scope with the same Session", async () => {
    const test = await fixture([[newest, oldest], [oldest, otherSession], [otherSession], [otherScope], [], [otherScope]], {
      runs: { [newest.turnId]: [fullRun], [oldest.turnId]: [fullRun] },
    })
    let after: ReturnType<typeof cursor> | null = null
    for (const [row, hasMore] of [[newest, true], [oldest, true], [otherSession, true], [otherScope, false]] as const) {
      const verified = await verifyRootTaskHistoryEligibleCandidatePage(
        test.client, { ...scope, ...(after ? { after } : {}) }, test.lock, 1,
      )
      expect(verified).toEqual({ verifiedCount: 1, hasMore, nextCursor: hasMore ? cursor(row) : null })
      after = verified.nextCursor
    }
    expect(test.operations.filter(item => item === "prior")).toHaveLength(3)
    const sourceOwners = vi.mocked(readRootTaskHistoryEligibleSource).mock.calls.map(([, owner]) => owner)
    expect(sourceOwners).toEqual([newest, newest, oldest, oldest, otherSession, otherSession, otherScope].map(row => ({
      userId: row.userId, sessionId: row.sessionId, turnId: row.turnId, rootTaskId: row.rootTaskId,
    })))
    expect(test.operations.slice(-2)).toEqual(["transaction", "generation"])
  })

  it("requests a v3 source proof for a v3 candidate and rejects an old proof at that position", async () => {
    const coverageVersion = EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
    const explicit = { ...newest, semanticsVersion: coverageVersion }
    const explicitScope = { ...scope, semanticsVersion: coverageVersion }
    const test = await fixture([[explicit], [explicit]], { coverageVersion, known: [explicit] })

    await expect(verifyRootTaskHistoryEligibleCandidatePage(test.client, explicitScope, test.lock))
      .resolves.toEqual({ verifiedCount: 1, hasMore: false, nextCursor: null })
    expect(readRootTaskHistoryEligibleSource).toHaveBeenLastCalledWith(test.client, {
      userId: scope.userId, sessionId: explicit.sessionId, turnId: explicit.turnId, rootTaskId: explicit.rootTaskId,
    }, test.lock, coverageVersion)
    vi.mocked(readRootTaskHistoryEligibleSource).mockResolvedValueOnce(sourceOf(newest))
    await expect(verifyRootTaskHistoryEligibleCandidatePage(test.client, explicitScope, test.lock))
      .rejects.toMatchObject(errorReason("source_mismatch"))
  })

  it("re-proves the saved oldest endpoint on a genuinely empty follow-up", async () => {
    const test = await fixture([[], []], { runs: { [oldest.turnId]: [fullRun] } })
    await expect(verifyRootTaskHistoryEligibleCandidatePage(test.client, { ...scope, after: cursor(oldest) }, test.lock))
      .resolves.toEqual({ verifiedCount: 0, hasMore: false, nextCursor: null })
    expect(test.operations.filter(item => ["scan", "prior", "source", "run", "endpoints"].includes(item)))
      .toEqual(["scan", "scan", "prior", "source", "run", "endpoints"])
  })

  it("does not end an exhausted page until the last anchor is its run's oldest endpoint", async () => {
    const test = await fixture([[], []], { runs: { [newest.turnId]: [fullRun] } })
    await expect(verifyRootTaskHistoryEligibleCandidatePage(test.client, { ...scope, after: cursor(newest) }, test.lock))
      .rejects.toMatchObject(errorReason("interval_discontinuity"))
  })

  it("requires the first candidate in a scope to be its run's newest endpoint", async () => {
    const test = await fixture([[oldest]], { runs: { [oldest.turnId]: [fullRun] } })
    await expect(verifyRootTaskHistoryEligibleCandidatePage(test.client, scope, test.lock))
      .rejects.toMatchObject(errorReason("interval_discontinuity"))
  })

  it("rejects adjacent same-Session candidates split between disjoint runs across a page boundary", async () => {
    const test = await fixture([[oldest], []])
    await expect(verifyRootTaskHistoryEligibleCandidatePage(test.client, { ...scope, after: cursor(newest) }, test.lock, 1))
      .rejects.toMatchObject(errorReason("interval_discontinuity"))
    expect(test.operations.filter(item => item === "run")).toHaveLength(2)
  })

  it("rejects a run that spans an intervening candidate from another Session", async () => {
    const interposed = { ...otherSession, turnId: "turn-bb" }
    const test = await fixture([[newest, interposed, oldest]], {
      known: [newest, oldest, interposed], runs: { [newest.turnId]: [fullRun] },
    })
    await expect(verifyRootTaskHistoryEligibleCandidatePage(test.client, scope, test.lock, 3))
      .rejects.toMatchObject(errorReason("interval_discontinuity"))
  })

  it("rejects leaving an unfinished run when the next scope has the same Session", async () => {
    const next = { ...otherScope, sessionId: newest.sessionId }
    const test = await fixture([[], [next]], {
      known: [newest, oldest, next], runs: { [newest.turnId]: [fullRun] },
    })
    await expect(verifyRootTaskHistoryEligibleCandidatePage(test.client, { ...scope, after: cursor(newest) }, test.lock, 1))
      .rejects.toMatchObject(errorReason("interval_discontinuity"))
  })

  it("rejects a stale prior cursor even if the remaining directory page is empty", async () => {
    const test = await fixture([[], []], { known: [oldest] })
    await expect(verifyRootTaskHistoryEligibleCandidatePage(test.client, { ...scope, after: cursor(newest) }, test.lock))
      .rejects.toMatchObject(errorReason("prior_candidate_invalid"))
    expect(readRootTaskHistoryEligibleSource).not.toHaveBeenCalled()
  })

  it("rejects prior candidate ID reuse in the next page before proving sources", async () => {
    const reused = { ...oldest, candidateId: newest.candidateId }
    const test = await fixture([[reused], []])
    await expect(verifyRootTaskHistoryEligibleCandidatePage(test.client, { ...scope, after: cursor(newest) }, test.lock))
      .rejects.toMatchObject(errorReason("prior_candidate_invalid"))
    expect(readRootTaskHistoryEligibleSource).not.toHaveBeenCalled()
  })

  it.each(["ineligible", "incompatible"] as const)("rejects an independently %s source", async status => {
    const test = await fixture([[newest]])
    vi.mocked(readRootTaskHistoryEligibleSource).mockResolvedValueOnce(status === "ineligible"
      ? { status } : { status, reason: "locator_mismatch" })
    await expect(verifyRootTaskHistoryEligibleCandidatePage(test.client, scope, test.lock))
      .rejects.toMatchObject(errorReason("source_" + status))
    expect(test.operations).not.toContain("run")
  })

  it.each([
    "userId", "scopeKey", "sessionId", "turnId", "rootTaskId", "terminalEventId", "witnessEventId", "xid8", "semanticsVersion",
  ] as const)("rejects a source proof mismatching %s", async key => {
    const test = await fixture([[newest]])
    const source = { ...sourceOf(newest).source,
      [key]: key === "semanticsVersion" ? scope.semanticsVersion + 1 : "different" } satisfies RootTaskHistoryEligibleSourceTuple
    vi.mocked(readRootTaskHistoryEligibleSource).mockResolvedValueOnce({ status: "proved", source })
    await expect(verifyRootTaskHistoryEligibleCandidatePage(test.client, scope, test.lock))
      .rejects.toMatchObject(errorReason("source_mismatch"))
    expect(test.operations).not.toContain("run")
  })

  it("rejects malformed candidate scope before using source proof", async () => {
    const test = await fixture([[{ ...newest, scopeKey: "invalid" }]])
    await expect(verifyRootTaskHistoryEligibleCandidatePage(test.client, scope, test.lock))
      .rejects.toMatchObject(errorReason("unavailable"))
    expect(readRootTaskHistoryEligibleSource).not.toHaveBeenCalled()
  })

  it("checks the real owner lock and authoritative generation before exposing progress", async () => {
    const test = await fixture([[newest]], {
      generations: [[generationRow], [generationRow], [{ ...generationRow, generation: "9223372036854775806" }]],
    })
    const unbranded = { userId: scope.userId, xid8: "99" } as RootTaskHistoryChronologyLock
    await expect(verifyRootTaskHistoryEligibleCandidatePage(test.client, scope, unbranded))
      .rejects.toMatchObject(errorReason("unavailable"))
    expect(test.query).not.toHaveBeenCalled()
    await expect(verifyRootTaskHistoryEligibleCandidatePage(test.client, scope, test.lock))
      .rejects.toMatchObject(errorReason("generation_changed"))
    expect(test.operations.slice(-4)).toEqual(["run", "endpoints", "transaction", "generation"])
  })

  it("uses a safe error label when a storage read throws", async () => {
    const test = await fixture([[newest]], { unavailableEndpoints: true })
    await expect(verifyRootTaskHistoryEligibleCandidatePage(test.client, scope, test.lock))
      .rejects.toMatchObject(errorReason("unavailable"))
  })
})
