import { Buffer } from "node:buffer"
import { describe, expect, it, vi } from "vitest"
import { insertRootTaskHistoryEligibleRunCandidate } from "./root-task-history-eligible-run-insert.js"

type Candidate = Parameters<typeof insertRootTaskHistoryEligibleRunCandidate>[1]
type Point = Pick<Candidate, "xid8" | "turnId" | "terminalEventId" | "witnessEventId">
type Stored = Candidate & { candidateId: string }
type Endpoint = Point & { candidateId: string }
type Run = Omit<Pick<Candidate, "userId" | "sourceGeneration" | "scopeKey" | "semanticsVersion" | "sessionId">, "sourceGeneration">
  & { sourceGeneration: string; oldest: Endpoint; newest: Endpoint; isCertified: boolean }
type Call = { sql: string; args: readonly unknown[] }
const userId = "user-1", scopeKey = "a".repeat(64), semanticsVersion = 2
const sourceGeneration = "9007199254740993", scope = { userId, sourceGeneration, scopeKey, semanticsVersion }

function candidate(xid8: string, sessionId: string, turnId = `turn-${xid8}`, terminalEventId = `event-${turnId}`, witnessEventId = `witness-${terminalEventId}`): Candidate {
  return { ...scope, xid8, sessionId, turnId, rootTaskId: `root-${turnId}`, terminalEventId, witnessEventId }
}
function compare(left: Point, right: Point): number {
  const xid8 = BigInt(left.xid8), other = BigInt(right.xid8)
  if (xid8 !== other) return xid8 < other ? -1 : 1
  const keys = ["turnId", "terminalEventId", "witnessEventId"] as const
  return keys.map(key => Buffer.compare(Buffer.from(left[key]), Buffer.from(right[key]))).find(order => order !== 0) ?? 0
}
function pointFrom(args: readonly unknown[], start: number): Point {
  const [xid8, turnId, terminalEventId, witnessEventId] = args.slice(start, start + 4).map(String)
  return { xid8: xid8!, turnId: turnId!, terminalEventId: terminalEventId!, witnessEventId: witnessEventId! }
}
function inScope(row: Pick<Candidate, "userId" | "semanticsVersion" | "sourceGeneration" | "scopeKey">, args: readonly unknown[]): boolean {
  return row.userId === args[0] && row.semanticsVersion === args[1] && row.sourceGeneration === args[2] && row.scopeKey === args[3]
}

function store(options: { corruptEndpoint?: boolean; rejectRunInsert?: boolean; rejectRunUpdate?: boolean } = {}) {
  let sequence = 9007199254740992n
  let candidates: Stored[] = [], runs: Run[] = []
  let savepoint: { candidates: Stored[]; runs: Run[] } | undefined
  const calls: Call[] = []
  function endpointExists(run: Run, point: Endpoint) {
    return candidates.some(row => row.candidateId === point.candidateId && row.sessionId === run.sessionId
      && row.sourceGeneration === run.sourceGeneration
      && inScope(row, [run.userId, run.semanticsVersion, run.sourceGeneration, run.scopeKey]) && compare(row, point) === 0)
  }
  const query = vi.fn(async (sql: string, args: readonly unknown[] = []) => {
    calls.push({ sql, args })
    if (sql.startsWith('SELECT candidate."candidateId"')) {
      const expected = pointFrom(args, 4)
      const operator = sql.match(/\) ([<=>]) \(\$5::xid8/)?.[1]
      expect(["<", "=", ">"]).toContain(operator)
      expect(sql).toContain('candidate."sourceGeneration" = $3::bigint')
      expect(sql).toContain('candidate."turnId" COLLATE "C"')
      expect(sql).toContain('candidate."terminalEventId" COLLATE "C"')
      expect(sql).toContain('candidate."terminalWitnessEventId" COLLATE "C"')
      const matches = candidates.filter(row => inScope(row, args) && Math.sign(compare(row, expected)) === (operator === "<" ? -1 : operator === ">" ? 1 : 0))
        .sort((left, right) => (operator === "<" ? -1 : 1) * compare(left, right)).slice(0, operator === "=" ? 2 : 1)
      return { rows: matches.map(row => ({ ...row, terminalWitnessXid8: row.xid8, terminalWitnessEventId: row.witnessEventId })) }
    }
    if (sql.startsWith("WITH nearest")) {
      const key = pointFrom(args, 5)
      expect(sql).toContain('LIMIT 2 FOR UPDATE')
      expect(sql).toContain('endpoint."sessionId" = run."sessionId"')
      expect(sql).toContain('endpoint."sourceGeneration" = run."sourceGeneration"')
      return { rows: runs.filter(run => inScope(run, args) && run.sessionId === args[4] && compare(run.newest, key) >= 0)
        .sort((left, right) => compare(left.newest, right.newest)).slice(0, 2).map(run => ({
          ...run,
          oldestMatches: !options.corruptEndpoint && endpointExists(run, run.oldest), newestMatches: endpointExists(run, run.newest),
          oldestXid8: run.oldest.xid8, oldestTurnId: run.oldest.turnId, oldestTerminalEventId: run.oldest.terminalEventId,
          oldestWitnessEventId: run.oldest.witnessEventId, oldestCandidateId: run.oldest.candidateId,
          newestXid8: run.newest.xid8, newestTurnId: run.newest.turnId, newestTerminalEventId: run.newest.terminalEventId,
          newestWitnessEventId: run.newest.witnessEventId, newestCandidateId: run.newest.candidateId,
        })) }
    }
    if (sql.startsWith('SELECT 1 FROM "agent_root_history_session_runs"')) return { rows: runs.filter(run => inScope(run, args)).slice(0, 1) }
    if (sql.startsWith("SAVEPOINT")) {
      savepoint = { candidates: [...candidates], runs: [...runs] }
      return { rows: [] }
    }
    if (sql.startsWith("ROLLBACK TO SAVEPOINT")) {
      if (!savepoint) throw new Error("Missing test savepoint")
      ;({ candidates, runs } = savepoint)
      return { rows: [] }
    }
    if (sql.startsWith("RELEASE SAVEPOINT")) {
      savepoint = undefined
      return { rows: [] }
    }
    if (sql.startsWith('INSERT INTO "agent_root_history_eligible_candidates"')) {
      expect(sql).toContain("$7::xid8")
      const candidateId = (++sequence).toString()
      candidates.push({ userId: String(args[0]), semanticsVersion: Number(args[1]), sourceGeneration: String(args[2]),
        scopeKey: String(args[3]), sessionId: String(args[4]), rootTaskId: String(args[5]), ...pointFrom(args, 6), candidateId })
      return { rows: [{ candidateId }], rowCount: 1 }
    }
    if (/^(INSERT INTO|UPDATE) "agent_root_history_session_runs"/.test(sql)) {
      const run = { userId: String(args[0]), semanticsVersion: Number(args[1]), sourceGeneration: String(args[2]),
        scopeKey: String(args[3]), sessionId: String(args[4]), oldest: { ...pointFrom(args, 5), candidateId: String(args[13]) },
        newest: { ...pointFrom(args, 9), candidateId: String(args[14]) }, isCertified: false }
      expect(endpointExists(run, run.oldest)).toBe(true)
      expect(endpointExists(run, run.newest)).toBe(true)
      if (sql.startsWith("UPDATE")) {
        const previous = pointFrom(args, 15)
        const index = runs.findIndex(row => inScope(row, args) && row.sessionId === run.sessionId && !row.isCertified
          && compare(row.oldest, previous) === 0 && row.oldest.candidateId === args[19] && row.newest.candidateId === args[20])
        if (index < 0 || options.rejectRunUpdate) return { rows: [], rowCount: 0 }
        runs[index] = run
      } else {
        expect(sql).toContain("FALSE)")
        if (options.rejectRunInsert) return { rows: [], rowCount: 0 }
        runs.push(run)
      }
      return { rows: [], rowCount: 1 }
    }
    throw new Error(`Unexpected fixture query: ${sql}`)
  })
  const client = { query } as unknown as Parameters<typeof insertRootTaskHistoryEligibleRunCandidate>[0]
  return { client, calls, options, get runs() { return runs }, get candidates() { return candidates },
    async insert(row: Candidate) { return insertRootTaskHistoryEligibleRunCandidate(client, row) } }
}

function bounds(directory: ReturnType<typeof store>) {
  return [...directory.runs].sort((a, b) => compare(a.oldest, b.oldest)).map(run => [run.sessionId, run.oldest.xid8, run.newest.xid8, run.isCertified])
}
const runWrite = ({ sql }: Call) => /^(UPDATE|INSERT INTO) "agent_root_history_session_runs"/.test(sql)
const anyWrite = ({ sql }: Call) => /^(UPDATE|INSERT INTO) "agent_root_history_/.test(sql)

describe("eligible history candidate and run insertion", () => {
  it("keeps identical positions and maximal runs isolated by canonical source generation", async () => {
    const fake = store(), first = candidate("20", "session-a")
    const second = { ...first, sourceGeneration: "9223372036854775807" }
    await expect(fake.insert(first)).resolves.toBe("inserted")
    await expect(fake.insert(second)).resolves.toBe("inserted")
    expect(fake.candidates).toHaveLength(2)
    expect(fake.runs.map(run => run.sourceGeneration).sort()).toEqual([sourceGeneration, second.sourceGeneration].sort())
    const generationSeek = fake.calls.find(call => call.sql.startsWith('SELECT candidate."candidateId"')
      && call.args[2] === second.sourceGeneration)
    expect(generationSeek?.sql).toContain('candidate."sourceGeneration" = $3::bigint')
    expect(generationSeek?.args[2]).toBe(second.sourceGeneration)
  })

  it("rejects malformed or out-of-range generation before any query", async () => {
    const fake = store()
    await expect(fake.insert({ ...candidate("20", "session-a"), sourceGeneration: "01" }))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.calls).toEqual([])
  })

  it("creates an empty directory, extends either end, and appends an interior row without rewriting its run", async () => {
    const fake = store()
    for (const xid8 of ["20", "10", "30"]) await expect(fake.insert(candidate(xid8, "session-a"))).resolves.toBe("inserted")
    expect(bounds(fake)).toEqual([["session-a", "10", "30", false]])
    expect(fake.calls.filter(runWrite)).toHaveLength(3)
    const before = fake.calls.length
    await expect(fake.insert(candidate("25", "session-a"))).resolves.toBe("inserted")
    expect(fake.calls.slice(before).filter(runWrite)).toEqual([])
    expect(bounds(fake)).toEqual([["session-a", "10", "30", false]])
    expect(fake.runs[0]?.oldest.candidateId).toBe("9007199254740994")
  })

  it("splits a different Session's run at its immediate neighbors and keeps isolated runs and other scopes intact", async () => {
    const fake = store()
    for (const xid8 of ["10", "20", "40", "50"]) await fake.insert(candidate(xid8, "session-a"))
    await fake.insert({ ...candidate("31", "session-a"), userId: "different-user" })
    await fake.insert({ ...candidate("29", "session-a"), scopeKey: "b".repeat(64) })
    const before = fake.calls.length
    await expect(fake.insert(candidate("30", "session-b"))).resolves.toBe("inserted")
    expect(fake.calls.slice(before).filter(runWrite)).toHaveLength(3)
    await expect(fake.insert(candidate("35", "session-c"))).resolves.toBe("inserted")
    expect(bounds(fake)).toEqual([
      ["session-a", "10", "20", false], ["session-a", "29", "29", false], ["session-b", "30", "30", false],
      ["session-a", "31", "31", false], ["session-c", "35", "35", false], ["session-a", "40", "50", false],
    ])
  })

  it("uses C byte order at equal xid8 and retains distinct tuples of the same Turn", async () => {
    const fake = store()
    const xid8 = "18446744073709551614"
    const older = candidate(xid8, "session-a", "turn-\ue000")
    const newer = candidate(xid8, "session-a", "turn-\u{10000}")
    await fake.insert(newer)
    await fake.insert(older)
    const anotherForSameTurn = { ...newer, terminalEventId: "different-terminal", witnessEventId: "different-witness" }
    await fake.insert(anotherForSameTurn)
    expect(fake.candidates).toHaveLength(3)
    expect(fake.runs[0]?.oldest.turnId).toBe(older.turnId)
    expect(fake.runs[0]?.newest.turnId).toBe(newer.turnId)
    expect(fake.runs[0]?.newest.terminalEventId).toBe(newer.terminalEventId)
    expect(fake.runs[0]?.newest.xid8).toBe(xid8)
  })

  it("verifies exact replay without mutating a candidate or its run", async () => {
    const fake = store()
    const record = candidate("20", "session-a")
    await fake.insert(record)
    const before = fake.calls.length
    await expect(fake.insert(record)).resolves.toBe("exact")
    expect(fake.calls.slice(before).filter(anyWrite)).toEqual([])
    await expect(fake.insert({ ...record, rootTaskId: "other-root" })).rejects.toMatchObject({ code: "persistence_conflict" })
  })

  it.each(["oldest", "newest"] as const)("rejects an incorrect %s ID even when its declared tuple is present", async kind => {
    const fake = store()
    await fake.insert(candidate("20", "session-a"))
    await fake.insert(candidate("40", "session-a"))
    const run = fake.runs[0]!
    const other = kind === "oldest" ? run.newest : run.oldest
    run[kind] = { ...run[kind], candidateId: other.candidateId }
    const before = fake.calls.length

    await expect(fake.insert(candidate("30", "session-b"))).rejects.toMatchObject({ code: "persistence_conflict" })
    const calls = fake.calls.slice(before)
    expect(calls.some(anyWrite)).toBe(false)
    const sql = calls.find(call => call.sql.startsWith("WITH nearest"))!.sql
    const keys = [...sql.matchAll(/WHERE "candidateId" = run\."(oldest|newest)CandidateId"\s+LIMIT 1\s+\) AS endpoint\s+WHERE endpoint\."userId" = run\."userId"/g)]
      .map(match => match[1])
    expect(keys).toEqual(["oldest", "newest"])
    expect(sql).toContain('endpoint."semanticsVersion" = run."semanticsVersion"')
    expect(sql).toContain('endpoint."scopeKey" = run."scopeKey"')
    expect(sql).toContain('endpoint."sessionId" = run."sessionId"')
    expect(sql).toContain('endpoint."terminalWitnessXid8", endpoint."turnId" COLLATE "C", endpoint."terminalEventId" COLLATE "C", endpoint."terminalWitnessEventId" COLLATE "C"')
  })

  it.each(["wrong endpoint", "no run", "separate same-Session runs", "certified run", "cross-generation endpoint"])("fails closed on %s before writing", async corruption => {
    const fake = store()
    await fake.insert(candidate("20", "session-a"))
    await fake.insert(candidate("40", "session-a"))
    const run = fake.runs[0]!
    if (corruption === "wrong endpoint") fake.options.corruptEndpoint = true
    if (corruption === "no run") fake.runs.splice(0, 1)
    if (corruption === "separate same-Session runs") fake.runs.splice(0, 1,
      { ...run, newest: run.oldest }, { ...run, oldest: run.newest })
    if (corruption === "certified run") run.isCertified = true
    if (corruption === "cross-generation endpoint") run.sourceGeneration = "1"
    const before = fake.calls.length
    await expect(fake.insert(candidate("30", "session-b"))).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.calls.slice(before).some(anyWrite)).toBe(false)
  })

  it.each(["rejectRunInsert", "rejectRunUpdate"] as const)("rolls back the staged candidate and run rewrite on %s", async failure => {
    const fake = store()
    await fake.insert(candidate("20", "session-a"))
    await fake.insert(candidate("40", "session-a"))
    const previousCandidates = [...fake.candidates], previousRuns = [...fake.runs], start = fake.calls.length
    fake.options[failure] = true
    await expect(fake.insert(candidate("30", "session-b"))).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.candidates).toEqual(previousCandidates)
    expect(fake.runs).toEqual(previousRuns)
    expect(fake.calls.slice(start).filter(anyWrite).length).toBeGreaterThanOrEqual(2)
    expect(fake.calls.slice(-2).map(({ sql }) => sql)).toEqual([
      "ROLLBACK TO SAVEPOINT root_task_history_eligible_insert", "RELEASE SAVEPOINT root_task_history_eligible_insert",
    ])
  })
})
