import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { decodeVerifierCandidateRow } from "./root-task-history-eligible-verifier-page-codec.js"
import {
  matchesVerifierRunEndpoint, readRootTaskHistoryVerifierContainingRun, readRootTaskHistoryVerifierPriorCandidate,
  readRootTaskHistoryVerifierPriorRun, sameVerifierRun,
} from "./root-task-history-eligible-verifier-run-membership.js"

const scope = { userId: "owner", semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, sourceGeneration: "9223372036854775806" }
const scopeKey = "a".repeat(64), sessionId = "session", xid8 = "18446744073709551615"
const scopeValues = [scope.userId, scope.semanticsVersion, scope.sourceGeneration, scopeKey]
const conflict = { code: "persistence_conflict" }

function candidate(id: string, suffix: string) {
  return { ...scope, scopeKey, sessionId, rootTaskId: "root-" + suffix, candidateId: id, serverEncoding: "UTF8",
    xid8, turnId: "turn-" + suffix, terminalEventId: "terminal-" + suffix, witnessEventId: "witness-" + suffix }
}
type StoredCandidate = ReturnType<typeof candidate>
function run(oldest: StoredCandidate, newest = oldest) {
  return { ...scope, scopeKey, sessionId, serverEncoding: "UTF8",
    oldestCandidateId: oldest.candidateId, oldestXid8: oldest.xid8, oldestTurnId: oldest.turnId,
    oldestTerminalEventId: oldest.terminalEventId, oldestWitnessEventId: oldest.witnessEventId,
    newestCandidateId: newest.candidateId, newestXid8: newest.xid8, newestTurnId: newest.turnId,
    newestTerminalEventId: newest.terminalEventId, newestWitnessEventId: newest.witnessEventId }
}

function fixture(pages: readonly (readonly unknown[])[]) {
  const pending = [...pages]
  const query = vi.fn(async (_sql: string, _values?: unknown[]) => {
    const rows = pending.shift()
    if (!rows) throw new Error("Unplanned verifier read")
    return { rows, rowCount: rows.length }
  })
  return { query, client: { query } as unknown as Pick<pg.PoolClient, "query"> }
}

const oldest = candidate("9007199254740993", "a")
const inside = candidate("9007199254740994", "b")
const newest = candidate("9223372036854775807", "c")
const later = candidate("9007199254740995", "d")

describe("exact candidate anchor", () => {
  const { xid8, turnId, terminalEventId, witnessEventId } = inside
  const after = { ...scope, scopeKey, xid8, turnId, terminalEventId, witnessEventId }

  it("uses the owner-generation ordered key and preserves the exact candidate identity", async () => {
    const test = fixture([[inside]])
    await expect(readRootTaskHistoryVerifierPriorCandidate(test.client, after))
      .resolves.toEqual(decodeVerifierCandidateRow(inside, scope))
    const [sql, args] = test.query.mock.calls[0]!
    expect(sql).toContain('candidate."sourceGeneration" = $3::bigint AND candidate."scopeKey" = $4::varchar')
    expect(sql).toContain('candidate."terminalWitnessEventId" COLLATE "C") = ($5::xid8')
    expect(sql).toMatch(/LIMIT 2$/)
    expect(args).toEqual([...scopeValues, xid8, turnId, terminalEventId, witnessEventId])
  })

  it.each([
    { name: "missing", rows: [] }, { name: "ambiguous", rows: [inside, { ...inside, candidateId: "7", sessionId: "other" }] },
    { name: "different witness", rows: [{ ...inside, witnessEventId: "different" }] },
    { name: "foreign scope", rows: [{ ...inside, scopeKey: "b".repeat(64) }] },
    { name: "foreign generation", rows: [{ ...inside, sourceGeneration: "1" }] },
  ])("rejects a $name anchor", async ({ rows }) => {
    const test = fixture([rows])
    await expect(readRootTaskHistoryVerifierPriorCandidate(test.client, after)).rejects.toMatchObject(conflict)
  })
})

describe("exact run anchor", () => {
  const { xid8, turnId, terminalEventId, witnessEventId } = newest
  const after = { ...scope, scopeKey, sessionId, xid8, turnId, terminalEventId, witnessEventId }
  const exact = run(oldest, newest)

  it("re-reads the exact indexed owner, scope, Session, generation and native newest tuple", async () => {
    const test = fixture([[exact]])
    const proved = await readRootTaskHistoryVerifierPriorRun(test.client, after)
    expect(proved).toMatchObject({ oldest: { candidateId: oldest.candidateId }, newest: { candidateId: newest.candidateId } })
    const [sql, args] = test.query.mock.calls[0]!
    expect(sql).toContain('run."sourceGeneration" = $3::bigint AND run."scopeKey" = $4::varchar AND run."sessionId" = $5::text')
    expect(sql).toContain('(run."newestXid8", run."newestTurnId" COLLATE "C", run."newestTerminalEventId" COLLATE "C"')
    expect(sql).toContain('run."newestWitnessEventId" COLLATE "C") = ($6::xid8, $7::text COLLATE "C", $8::text COLLATE "C", $9::text COLLATE "C")')
    expect(sql).toMatch(/LIMIT 2$/)
    expect(args).toEqual([...scopeValues, sessionId, xid8, turnId, terminalEventId, witnessEventId])
  })

  it.each([
    { name: "missing", rows: [] },
    { name: "ambiguous newest", rows: [exact, run(inside, newest)] },
    { name: "foreign owner", rows: [{ ...exact, userId: "other" }] },
    { name: "foreign scope", rows: [{ ...exact, scopeKey: "b".repeat(64) }] },
    { name: "foreign Session", rows: [{ ...exact, sessionId: "other" }] },
    { name: "foreign generation", rows: [{ ...exact, sourceGeneration: "1" }] },
    { name: "different witness tie", rows: [{ ...exact, newestWitnessEventId: "other" }] },
    { name: "different native xid8", rows: [{ ...run(newest), oldestXid8: "1", newestXid8: "1" }] },
  ])("rejects a $name anchor", async ({ rows }) => {
    const test = fixture([rows])
    await expect(readRootTaskHistoryVerifierPriorRun(test.client, after)).rejects.toMatchObject(conflict)
  })
})

describe("exact indexed run membership", () => {
  const selected = decodeVerifierCandidateRow(inside, scope)

  it("selects the nearest native tuple and binds both endpoints by lossless candidate ID in either returned order", async () => {
    const test = fixture([[run(oldest, newest), run(later)], [newest, oldest]])
    const proved = await readRootTaskHistoryVerifierContainingRun(test.client, selected)
    expect(proved.oldest.candidateId).toBe(oldest.candidateId)
    expect(proved.newest.candidateId).toBe(newest.candidateId)
    expect(matchesVerifierRunEndpoint(selected, proved.newest)).toBe(false)
    expect(sameVerifierRun(proved, { ...proved, newest: { ...proved.newest, witnessEventId: "other" } })).toBe(false)
    const [[seek, seekArgs], [endpoints, endpointArgs]] = test.query.mock.calls
    expect(seek).toContain('run."sourceGeneration" = $3::bigint AND run."scopeKey" = $4::varchar AND run."sessionId" = $5::text')
    expect(seek).toContain('>= ($6::xid8, $7::text COLLATE "C", $8::text COLLATE "C", $9::text COLLATE "C")')
    expect(seek).toContain('ORDER BY run."newestXid8" ASC, run."newestTurnId" COLLATE "C" ASC')
    expect(seek).toMatch(/LIMIT 2$/)
    expect(seekArgs).toEqual([...scopeValues, sessionId, xid8, inside.turnId, inside.terminalEventId, inside.witnessEventId])
    expect(endpoints).toContain('candidate."sessionId" = $5::text AND candidate."candidateId" = ANY($6::bigint[])')
    expect(endpoints).toMatch(/LIMIT 3$/)
    expect(endpointArgs).toEqual([...scopeValues, sessionId, [oldest.candidateId, newest.candidateId]])
    for (const [sql] of test.query.mock.calls) {
      expect(sql).toMatch(/^SELECT /)
      expect(sql).not.toMatch(/"isCertified"|OFFSET|UPDATE|INSERT|DELETE|::numeric/i)
    }
  })

  it.each([
    { name: "missing run", rows: [] },
    { name: "nearest run after the candidate", rows: [run(newest)] },
    { name: "nearest run before the candidate", rows: [run(oldest)] },
    { name: "equal newest position with a different oldest key", rows: [run(oldest, newest), run(inside, newest)] },
    { name: "overlap with the next same-Session run", rows: [run(oldest, newest), run(inside, later)] },
    { name: "foreign Session", rows: [{ ...run(oldest, newest), sessionId: "other" }] },
    { name: "a different candidate ID at the equal endpoint position", rows: [run({ ...inside, candidateId: "9" }, newest)] },
  ])("rejects $name before seeking endpoints", async ({ rows }) => {
    const test = fixture([rows])
    await expect(readRootTaskHistoryVerifierContainingRun(test.client, selected)).rejects.toMatchObject(conflict)
    expect(test.query).toHaveBeenCalledOnce()
  })

  it.each([
    { name: "missing", rows: [oldest] },
    { name: "duplicate", rows: [oldest, oldest] },
    { name: "foreign owner", rows: [oldest, { ...newest, userId: "another" }] },
    { name: "foreign generation", rows: [oldest, { ...newest, sourceGeneration: "1" }] },
    { name: "foreign scope", rows: [oldest, { ...newest, scopeKey: "b".repeat(64) }] },
    { name: "foreign Session", rows: [oldest, { ...newest, sessionId: "another" }] },
    { name: "wrong immutable witness", rows: [oldest, { ...newest, witnessEventId: "different" }] },
    { name: "wrong bigint identity", rows: [oldest, { ...newest, candidateId: "8" }] },
  ])("rejects a $name endpoint", async ({ rows }) => {
    const test = fixture([[run(oldest, newest)], rows])
    await expect(readRootTaskHistoryVerifierContainingRun(test.client, selected)).rejects.toMatchObject(conflict)
  })

  it("uses a single identity for a singleton and rejects a different Root at its exact candidate", async () => {
    const exact = fixture([[run(inside)], [inside]])
    await expect(readRootTaskHistoryVerifierContainingRun(exact.client, selected)).resolves.toMatchObject({
      oldest: { candidateId: inside.candidateId }, newest: { candidateId: inside.candidateId },
    })
    expect(exact.query.mock.calls[1]?.[1]).toEqual([...scopeValues, sessionId, [inside.candidateId]])
    const changed = fixture([[run(inside)], [{ ...inside, rootTaskId: "different-root" }]])
    await expect(readRootTaskHistoryVerifierContainingRun(changed.client, selected)).rejects.toMatchObject(conflict)
  })
})
