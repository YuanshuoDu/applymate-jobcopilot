import { createHash } from "node:crypto"
import { describe, expect, it, vi } from "vitest"
import {
  ROOT_TASK_HISTORY_ELIGIBLE_PAGE_SIZE,
  ROOT_TASK_HISTORY_ELIGIBLE_RAW_LANE_BUDGET,
  readRootTaskHistoryEligibleCertifiedWindow,
  readRootTaskHistoryEligiblePage,
  readRootTaskHistoryEligibleWindow,
  rootTaskHistoryEligibleScopeKey,
  rootTaskHistoryEligibleSql,
  type RootTaskHistoryEligibleCandidate,
  type RootTaskHistoryEligibleCertifiedWindowInput,
  type RootTaskHistoryEligibleCursor,
  type RootTaskHistoryEligibleInput,
  type RootTaskHistoryEligibleScope,
} from "./root-task-history-eligible-window.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { acquireRootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"

const scope: RootTaskHistoryEligibleScope = {
  semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION,
  objectiveDigest: "a".repeat(64),
  canonicalOrigin: JSON.stringify(["user", "none"]),
  scheduledCriteria: null,
}
const scopeKey = rootTaskHistoryEligibleScopeKey(scope)
const input: RootTaskHistoryEligibleInput = {
  ...scope, userId: "user-a", sourceGeneration: "7", currentSessionId: "session-current", currentStartXid8: "11900", scopeKey,
}

function candidate(xid8: number, sessionId: string, key: string, event = "event", witness = "witness"): RootTaskHistoryEligibleCandidate {
  return { userId: input.userId, sourceGeneration: input.sourceGeneration, sessionId, turnId: key, rootTaskId: `root-${key}`,
    terminalEventId: `${event}-${key}`, witnessEventId: `${witness}-${key}`, xid8: String(xid8) }
}
function tuple(row: RootTaskHistoryEligibleCandidate): RootTaskHistoryEligibleCursor {
  return { sourceGeneration: row.sourceGeneration, xid8: row.xid8, turnId: row.turnId,
    terminalEventId: row.terminalEventId, witnessEventId: row.witnessEventId }
}
function compareBytes(left: string, right: string): number { return Buffer.compare(Buffer.from(left), Buffer.from(right)) }
function compareNewest(left: RootTaskHistoryEligibleCursor, right: RootTaskHistoryEligibleCursor): number {
  const xid = BigInt(left.xid8), other = BigInt(right.xid8)
  if (xid !== other) return xid > other ? -1 : 1
  for (const [a, b] of [[left.turnId, right.turnId], [left.terminalEventId, right.terminalEventId], [left.witnessEventId, right.witnessEventId]]) {
    const order = compareBytes(a, b)
    if (order) return -order
  }
  return 0
}
function compareOldest(left: RootTaskHistoryEligibleCursor, right: RootTaskHistoryEligibleCursor): number {
  return -compareNewest(left, right)
}

type Run = { sessionId: string; sourceGeneration: string; newest: RootTaskHistoryEligibleCursor; oldest: RootTaskHistoryEligibleCursor; isCertified: boolean;
  newestCandidateId: string; oldestCandidateId: string; newestEndpoint: RootTaskHistoryEligibleCandidate; oldestEndpoint: RootTaskHistoryEligibleCandidate }
function maximalRuns(rows: readonly RootTaskHistoryEligibleCandidate[]): Run[] {
  const sorted = [...rows].sort((a, b) => compareNewest(tuple(a), tuple(b))), result: Run[] = []
  const candidateIds = new Map(sorted.map((row, index) => [row, String(index + 1)]))
  for (let index = 0; index < sorted.length;) {
    const sessionId = sorted[index]!.sessionId, generation = sorted[index]!.sourceGeneration, first = index
    while (index + 1 < sorted.length && sorted[index + 1]!.sessionId === sessionId
      && sorted[index + 1]!.sourceGeneration === generation) index++
    const newestEndpoint = sorted[first]!, oldestEndpoint = sorted[index]!
    result.push({ sessionId, sourceGeneration: newestEndpoint.sourceGeneration,
      newest: tuple(newestEndpoint), oldest: tuple(oldestEndpoint), isCertified: true,
      newestCandidateId: candidateIds.get(newestEndpoint)!, oldestCandidateId: candidateIds.get(oldestEndpoint)!,
      newestEndpoint, oldestEndpoint })
    index++
  }
  return result
}

function fakeClient(rows: readonly RootTaskHistoryEligibleCandidate[], options: {
  run?: (row: Run) => Run; noRuns?: boolean; candidate?: RootTaskHistoryEligibleCandidate; serverEncoding?: string; missingEndpointIds?: boolean
  runRow?: (row: Record<string, unknown>) => Record<string, unknown>
} = {}) {
  const sorted = [...rows].sort((a, b) => compareNewest(tuple(a), tuple(b)))
  const runs = maximalRuns(sorted), calls: Array<{ sql: string; values: readonly unknown[] }> = []
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    calls.push({ sql, values })
    if (sql.includes("WITH nearest AS MATERIALIZED")) {
      const sought = { sourceGeneration: String(values[2]), xid8: String(values[5]), turnId: String(values[6]), terminalEventId: String(values[7]), witnessEventId: String(values[8]) }
      const found = (options.noRuns ? [] : runs).filter(run => run.sourceGeneration === values[2]
        && run.sessionId === values[4] && compareNewest(run.newest, sought) <= 0)
        .sort((a, b) => compareOldest(a.newest, b.newest))[0]
      if (!found) return { rows: [] }
      const run = options.run ? options.run(found) : found
      const row = { userId: input.userId, semanticsVersion: input.semanticsVersion,
        sourceGeneration: run.sourceGeneration, scopeKey,
        sessionId: run.sessionId, isCertified: run.isCertified,
        newestCandidateId: options.missingEndpointIds ? undefined : run.newestCandidateId,
        oldestCandidateId: options.missingEndpointIds ? undefined : run.oldestCandidateId,
        newestEndpointCandidateId: options.missingEndpointIds ? undefined : found.newestCandidateId,
        oldestEndpointCandidateId: options.missingEndpointIds ? undefined : found.oldestCandidateId,
        newestCandidateUserId: found.newestEndpoint.userId, oldestCandidateUserId: found.oldestEndpoint.userId,
        newestCandidateSourceGeneration: found.newestEndpoint.sourceGeneration,
        oldestCandidateSourceGeneration: found.oldestEndpoint.sourceGeneration,
        newestCandidateSemanticsVersion: input.semanticsVersion, oldestCandidateSemanticsVersion: input.semanticsVersion,
        newestCandidateScopeKey: scopeKey, oldestCandidateScopeKey: scopeKey,
        newestCandidateSessionId: found.newestEndpoint.sessionId, oldestCandidateSessionId: found.oldestEndpoint.sessionId,
        newestCandidateXid8: found.newestEndpoint.xid8, oldestCandidateXid8: found.oldestEndpoint.xid8,
        newestCandidateTurnId: found.newestEndpoint.turnId, oldestCandidateTurnId: found.oldestEndpoint.turnId,
        newestCandidateTerminalEventId: found.newestEndpoint.terminalEventId, oldestCandidateTerminalEventId: found.oldestEndpoint.terminalEventId,
        newestCandidateWitnessEventId: found.newestEndpoint.witnessEventId, oldestCandidateWitnessEventId: found.oldestEndpoint.witnessEventId,
        newestXid8: run.newest.xid8, newestTurnId: run.newest.turnId,
        newestTerminalEventId: run.newest.terminalEventId, newestWitnessEventId: run.newest.witnessEventId,
        oldestXid8: run.oldest.xid8, oldestTurnId: run.oldest.turnId,
        oldestTerminalEventId: run.oldest.terminalEventId, oldestWitnessEventId: run.oldest.witnessEventId }
      return { rows: [options.runRow ? options.runRow(row) : row] }
    }
    if (sql.includes('FROM "agent_root_history_eligible_candidates"')) {
      const after = sql.includes("< ($5::xid8")
      const bound = BigInt(String(values[4]))
      const cursor = after ? { sourceGeneration: String(values[2]), xid8: String(values[4]), turnId: String(values[5]), terminalEventId: String(values[6]), witnessEventId: String(values[7]) } : undefined
      const match = options.candidate ?? sorted.find(row => row.userId === values[0] && row.sourceGeneration === values[2]
        && row.xid8 !== "0" && BigInt(row.xid8) < (after ? BigInt(input.currentStartXid8) : bound)
        && (!cursor || compareOldest(tuple(row), cursor) < 0))
      return { rows: match ? [{ userId: match.userId, semanticsVersion: input.semanticsVersion,
        sourceGeneration: match.sourceGeneration, scopeKey,
        sessionId: match.sessionId, turnId: match.turnId, rootTaskId: match.rootTaskId,
        terminalEventId: match.terminalEventId, terminalWitnessEventId: match.witnessEventId, xid8: match.xid8,
        serverEncoding: options.serverEncoding ?? "UTF8" }] : [] }
    }
    throw new Error("unexpected_query")
  })
  return { query, calls, client: { query } as unknown as Parameters<typeof readRootTaskHistoryEligiblePage>[0] }
}

function manyCandidates(): RootTaskHistoryEligibleCandidate[] {
  const rows: RootTaskHistoryEligibleCandidate[] = []
  for (let index = 0; index < 180; index++) rows.push(candidate(12000 - index, input.currentSessionId, `prefix-${index}`))
  for (let index = 0; index < 150; index++) {
    const xid = 11000 - index
    rows.push(candidate(xid, `other-${index % 2}`, `other-${index}`, index % 2 ? "a" : "Z", "w"))
    rows.push(candidate(xid, input.currentSessionId, `current-${index}`, index % 2 ? "z" : "A", "w"))
  }
  const ambiguous = rows.find(row => row.turnId === "other-0")!
  rows.push({ ...ambiguous, terminalEventId: "event-ambiguous-terminal", witnessEventId: "witness-ambiguous" })
  rows.push(candidate(9000, "other-0", "older-than-window"))
  rows.push(candidate(9500, "other-1", "other-scope", "scope", "scope"))
  return rows
}

describe("root-task-history-eligible-window", () => {
  it("keys the complete Objective commitment, origin, scheduled criteria and semantics", () => {
    const scheduled = { targetRoles: ["Engineer"], targetLocations: ["Berlin"], minScore: 70 }
    const base = { ...scope, canonicalOrigin: JSON.stringify(["automation", "none"]), scheduledCriteria: scheduled }
    expect(rootTaskHistoryEligibleScopeKey(base)).not.toBe(rootTaskHistoryEligibleScopeKey({ ...base, objectiveDigest: "b".repeat(64) }))
    expect(rootTaskHistoryEligibleScopeKey(base)).not.toBe(rootTaskHistoryEligibleScopeKey({ ...base, canonicalOrigin: JSON.stringify(["automation", "interactive_discovery_shortlist", 1]) }))
    expect(() => rootTaskHistoryEligibleScopeKey({ ...base, canonicalOrigin: JSON.stringify(["user", "objective_task_graph_execution", 1]) }))
      .toThrow("root_task_history_eligible_window_invalid")
    expect(rootTaskHistoryEligibleScopeKey(base)).not.toBe(rootTaskHistoryEligibleScopeKey({ ...base, scheduledCriteria: { ...scheduled, minScore: 71 } }))
    expect(() => rootTaskHistoryEligibleScopeKey({ ...base, scheduledCriteria: { ...scheduled, targetRoles: [] } })).toThrow("root_task_history_eligible_window_invalid")
    expect(() => rootTaskHistoryEligibleScopeKey({ ...base, canonicalOrigin: '["automation", "none", 2]' })).toThrow("root_task_history_eligible_window_invalid")
  })

  it("preserves legacy Unicode trimming and the 160 UTF-16-unit criteria bound", () => {
    const long = "工".repeat(100), roles = `\u3000${long}\u3000`, locations = `\u00a0${long}\u00a0`
    const base = { ...scope, canonicalOrigin: JSON.stringify(["automation", "none"]),
      scheduledCriteria: { targetRoles: [roles], targetLocations: [locations], minScore: 70 } }
    expect(Buffer.byteLength(roles, "utf8")).toBeGreaterThan(256)
    expect(rootTaskHistoryEligibleScopeKey(base)).toBe(createHash("sha256").update(JSON.stringify([
      "agent-harness.v2.root-task-history-eligible-ordinary-scope.v1", scope.semanticsVersion, scope.objectiveDigest,
      base.canonicalOrigin, [[long], [long], 70],
    ])).digest("hex"))
    expect(() => rootTaskHistoryEligibleScopeKey({ ...base,
      scheduledCriteria: { ...base.scheduledCriteria, targetRoles: ["工".repeat(161)] } })).toThrow("root_task_history_eligible_window_invalid")
    expect(() => rootTaskHistoryEligibleScopeKey({ ...base,
      scheduledCriteria: { ...base.scheduledCriteria, targetLocations: ["\0"] } })).toThrow("root_task_history_eligible_window_invalid")
  })

  it("skips only certified containing runs after the exact global candidate seek", async () => {
    const rows = manyCandidates(), { client, calls } = fakeClient(rows)
    const result = await readRootTaskHistoryEligibleWindow(client, input)
    const expected = rows.filter(row => row.sessionId !== input.currentSessionId && BigInt(row.xid8) < BigInt(input.currentStartXid8))
      .sort((a, b) => compareNewest(tuple(a), tuple(b))).slice(0, ROOT_TASK_HISTORY_ELIGIBLE_RAW_LANE_BUDGET)
    expect(result.rows).toEqual(expected)
    expect(result.rows.filter(row => row.turnId === "other-0")).toHaveLength(2)
    expect(result.rawRowCount).toBe(128)
    expect(result.work.candidateSeekCount).toBeLessThanOrEqual(2 * ROOT_TASK_HISTORY_ELIGIBLE_RAW_LANE_BUDGET + 2)
    expect(result.work.runContainmentSeekCount).toBeLessThanOrEqual(ROOT_TASK_HISTORY_ELIGIBLE_RAW_LANE_BUDGET + 1)
    expect(result.work.skippedCurrentSessionRuns).toBe(result.work.runContainmentSeekCount)
    expect(result.work.runContainmentSeekCount).toBeGreaterThan(50)
    expect(calls.filter(call => call.sql.includes('FROM "agent_root_history_eligible_candidates"')).every(call => call.sql.includes("LIMIT 1"))).toBe(true)
    expect(calls.filter(call => call.sql.includes('FROM "agent_root_history_session_runs"')).every(call => call.sql.includes("LIMIT 1"))).toBe(true)
    expect(rootTaskHistoryEligibleSql("first")).toContain('candidate."terminalWitnessXid8" < $5::xid8')
    expect(rootTaskHistoryEligibleSql("first")).toContain('candidate."sourceGeneration" = $3::bigint')
    expect(rootTaskHistoryEligibleSql("after")).toContain('candidate."terminalWitnessEventId" COLLATE "C")')
    expect(rootTaskHistoryEligibleSql("first")).not.toContain('sessionId" <>')
    expect(rootTaskHistoryEligibleSql("run")).toContain('WHERE newest."candidateId" = run."newestCandidateId" LIMIT 1')
    expect(rootTaskHistoryEligibleSql("run")).toContain('WHERE oldest."candidateId" = run."oldestCandidateId" LIMIT 1')
  })

  it("continues by the full C-ordered tuple without duplicates and enforces the raw page limit", async () => {
    const rows = manyCandidates(), fake = fakeClient(rows)
    const first = await readRootTaskHistoryEligiblePage(fake.client, input)
    expect(first.rows).toHaveLength(ROOT_TASK_HISTORY_ELIGIBLE_PAGE_SIZE)
    expect(first.cursor).toEqual(tuple(first.rows.at(-1)!))
    const second = await readRootTaskHistoryEligiblePage(fake.client, { ...input, afterCursor: first.cursor! })
    expect(second.rows).toHaveLength(ROOT_TASK_HISTORY_ELIGIBLE_PAGE_SIZE)
    expect(new Set([...first.rows, ...second.rows].map(row => JSON.stringify(tuple(row)))).size).toBe(128)
    await expect(readRootTaskHistoryEligiblePage(fake.client, input, 65)).rejects.toThrow("root_task_history_eligible_window_invalid")
  })

  it("rejects a cursor from another generation before issuing an indexed seek", async () => {
    const fake = fakeClient(manyCandidates())
    await expect(readRootTaskHistoryEligiblePage(fake.client, { ...input, afterCursor: {
      sourceGeneration: "8", xid8: "9000", turnId: "cursor-turn", terminalEventId: "cursor-event", witnessEventId: "cursor-witness",
    } }, 1)).rejects.toThrow("root_task_history_eligible_window_invalid")
    expect(fake.calls).toEqual([])
  })

  it("does not borrow a same-tuple run endpoint from another generation", async () => {
    const base = candidate(9000, input.currentSessionId, "same-generation-position")
    const next = { ...base, sourceGeneration: "8" }
    const fake = fakeClient([base, next], { run: run => ({ ...run, sourceGeneration: input.sourceGeneration }) })
    await expect(readRootTaskHistoryEligiblePage(fake.client, { ...input, sourceGeneration: "8" }, 1))
      .rejects.toThrow("root_task_history_eligible_window_invalid")
    expect(fake.calls.filter(call => call.sql.includes('FROM "agent_root_history_eligible_candidates"'))[0]?.values[2]).toBe("8")
    expect(fake.calls.filter(call => call.sql.includes("WITH nearest AS MATERIALIZED"))[0]?.values[2]).toBe("8")
  })

  it("rejects missing, uncertified, wrong-session and non-advancing run proofs", async () => {
    const current = candidate(9000, input.currentSessionId, "only-current")
    const noRun = fakeClient([current], { noRuns: true })
    await expect(readRootTaskHistoryEligiblePage(noRun.client, input, 1)).rejects.toThrow("root_task_history_eligible_window_invalid")
    for (const mutate of [
      (run: Run) => ({ ...run, isCertified: false }),
      (run: Run) => ({ ...run, sessionId: "foreign-session" }),
      (run: Run) => ({ ...run, oldest: { ...run.oldest, xid8: "9001" } }),
      (run: Run) => ({ ...run, oldestCandidateId: "wrong-endpoint" }),
    ]) {
      const bad = fakeClient([current], { run: mutate })
      await expect(readRootTaskHistoryEligiblePage(bad.client, input, 1)).rejects.toThrow("root_task_history_eligible_window_invalid")
    }
    const missingIds = fakeClient([current], { missingEndpointIds: true })
    await expect(readRootTaskHistoryEligiblePage(missingIds.client, input, 1)).rejects.toThrow("root_task_history_eligible_window_invalid")
  })

  it("caps repeated current-Session run seeks even if a directory is malformed", async () => {
    let candidateIndex = 0
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("WITH nearest AS MATERIALIZED")) {
        const xid8 = String(9001 - candidateIndex), endpointId = xid8
        return { rows: [{ userId: input.userId, semanticsVersion: input.semanticsVersion,
          sourceGeneration: input.sourceGeneration, newestCandidateSourceGeneration: input.sourceGeneration,
          oldestCandidateSourceGeneration: input.sourceGeneration, scopeKey,
          sessionId: input.currentSessionId, isCertified: true,
          newestCandidateId: endpointId, oldestCandidateId: endpointId,
          newestEndpointCandidateId: endpointId, oldestEndpointCandidateId: endpointId,
          newestCandidateUserId: input.userId, oldestCandidateUserId: input.userId,
          newestCandidateSemanticsVersion: input.semanticsVersion, oldestCandidateSemanticsVersion: input.semanticsVersion,
          newestCandidateScopeKey: scopeKey, oldestCandidateScopeKey: scopeKey,
          newestCandidateSessionId: input.currentSessionId, oldestCandidateSessionId: input.currentSessionId,
          newestXid8: xid8, newestTurnId: `current-${xid8}`, newestTerminalEventId: `event-${xid8}`, newestWitnessEventId: `witness-${xid8}`,
          oldestXid8: xid8, oldestTurnId: `current-${xid8}`, oldestTerminalEventId: `event-${xid8}`, oldestWitnessEventId: `witness-${xid8}`,
          newestCandidateXid8: xid8, newestCandidateTurnId: `current-${xid8}`, newestCandidateTerminalEventId: `event-${xid8}`,
          newestCandidateWitnessEventId: `witness-${xid8}`, oldestCandidateXid8: xid8,
          oldestCandidateTurnId: `current-${xid8}`, oldestCandidateTerminalEventId: `event-${xid8}`,
          oldestCandidateWitnessEventId: `witness-${xid8}` }] }
      }
      if (sql.includes('FROM "agent_root_history_eligible_candidates"')) {
        const xid8 = String(9000 - candidateIndex++)
        return { rows: [{ userId: input.userId, semanticsVersion: input.semanticsVersion,
          sourceGeneration: input.sourceGeneration, scopeKey, sessionId: input.currentSessionId,
          turnId: `current-${xid8}`, rootTaskId: `root-${xid8}`, terminalEventId: `event-${xid8}`,
          terminalWitnessEventId: `witness-${xid8}`, xid8, serverEncoding: "UTF8" }] }
      }
      const xid8 = String(9001 - candidateIndex)
      return { rows: [{ userId: input.userId, semanticsVersion: input.semanticsVersion,
        sourceGeneration: input.sourceGeneration, scopeKey, sessionId: input.currentSessionId,
        isCertified: true, newestXid8: xid8, newestTurnId: `current-${xid8}`, newestTerminalEventId: `event-${xid8}`,
        newestWitnessEventId: `witness-${xid8}`, oldestXid8: xid8, oldestTurnId: `current-${xid8}`,
        oldestTerminalEventId: `event-${xid8}`, oldestWitnessEventId: `witness-${xid8}` }] }
    })
    await expect(readRootTaskHistoryEligiblePage({ query } as unknown as Parameters<typeof readRootTaskHistoryEligiblePage>[0], input, 1))
      .rejects.toThrow("root_task_history_eligible_window_invalid")
    expect(query.mock.calls.filter(([sql]) => sql.includes('FROM "agent_root_history_eligible_candidates"')
      && !sql.includes("WITH nearest AS MATERIALIZED"))).toHaveLength(3)
    expect(query.mock.calls.filter(([sql]) => sql.includes('WITH nearest AS MATERIALIZED'))).toHaveLength(2)
  })

  it("rejects a candidate outside the strict start cutoff and a forged scope", async () => {
    const future = candidate(11900, "other", "at-cutoff")
    const badFuture = fakeClient([future], { candidate: future })
    await expect(readRootTaskHistoryEligiblePage(badFuture.client, input, 1)).rejects.toThrow("root_task_history_eligible_window_invalid")
    const badEncoding = fakeClient([candidate(9000, "other", "wrong-encoding")], { serverEncoding: "LATIN1" })
    await expect(readRootTaskHistoryEligiblePage(badEncoding.client, input, 1)).rejects.toThrow("root_task_history_eligible_window_invalid")
    const badScope = fakeClient([])
    await expect(readRootTaskHistoryEligiblePage(badScope.client, { ...input, scopeKey: "f".repeat(64) }, 1))
      .rejects.toThrow("root_task_history_eligible_window_invalid")
    expect(badScope.calls).toHaveLength(0)
  })

  it("skips a certified current-Session run that contains the exclusive cursor", async () => {
    const crossing = fakeClient([
      candidate(9500, input.currentSessionId, "run-newest"),
      candidate(9000, input.currentSessionId, "run-oldest"),
      candidate(8800, "other-after-run", "after-run"),
    ])
    const afterCursor = { sourceGeneration: input.sourceGeneration, xid8: "9200", turnId: "cursor-turn",
      terminalEventId: "cursor-event", witnessEventId: "cursor-witness" }
    const result = await readRootTaskHistoryEligiblePage(crossing.client, { ...input, afterCursor }, 1)
    expect(result.rows.map(row => row.turnId)).toEqual(["after-run"])
    expect(result.work.runContainmentSeekCount).toBe(1)
    expect(result.work.candidateSeekCount).toBe(2)
    const runSql = rootTaskHistoryEligibleSql("run")
    expect(runSql.indexOf("WITH nearest AS MATERIALIZED")).toBeLessThan(runSql.indexOf("FROM nearest AS run"))
    expect(runSql.indexOf("LIMIT 1")).toBeLessThan(runSql.indexOf("JOIN"))
    expect(runSql).toContain("JOIN LATERAL")
    expect(runSql).toContain('FROM "agent_root_history_eligible_candidates" AS newest')
    expect(runSql).toContain("ORDER BY run.\"newestXid8\" ASC")
    expect(runSql).toContain("LIMIT 1")
  })
})

const certifiedFacts: RootTaskHistoryEligibleCertifiedWindowInput = {
  userId: input.userId, currentSessionId: input.currentSessionId, currentStartXid8: input.currentStartXid8,
  canonicalOrigin: input.canonicalOrigin, objectiveDigest: input.objectiveDigest, scheduledCriteria: input.scheduledCriteria, scopeKey,
}

function certificateIdentity(sourceGeneration = input.sourceGeneration, producerRevision = "8", verifierRevision = "9") {
  return { userId: input.userId, semanticsVersion: input.semanticsVersion, sourceGeneration, producerRevision, verifierRevision }
}

async function certifiedClient(rows: readonly RootTaskHistoryEligibleCandidate[], options?: Parameters<typeof fakeClient>[1]) {
  const indexed = fakeClient(rows, options)
  const state = {
    xid8: "11901", certificate: certificateIdentity(), present: true,
    storedCertificate: undefined as ReturnType<typeof certificateIdentity> | undefined,
    verifierPhase: "scans_exhausted", producerPhase: "raw_scan_exhausted",
    onIndexed: undefined as (() => void) | undefined,
    beforeQuery: undefined as ((sql: string) => void) | undefined,
  }
  const owner = { userId: input.userId, semanticsVersion: input.semanticsVersion }
  const calls: string[] = []
  function result(data: Record<string, unknown>[], command = "SELECT") { return { rows: data, rowCount: data.length, command } }
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    calls.push(sql)
    state.beforeQuery?.(sql)
    if (sql === "SELECT 1 AS usable") return result([{ usable: 1 }])
    if (sql.includes("pg_advisory_xact_lock")) return result([{}])
    if (sql.includes("pg_current_xact_id()")) return result([{ xid8: state.xid8 }])
    const verb = sql.split(" ", 1)[0]!
    if (["SAVEPOINT", "ROLLBACK", "RELEASE"].includes(verb)) return result([], verb)

    const { sourceGeneration, producerRevision, verifierRevision } = state.certificate
    if (sql.includes('FROM "agent_root_history_eligible_source_generations"')) {
      expect(values).toEqual([input.userId, input.semanticsVersion])
      return result([{ ...owner, generation: sourceGeneration }])
    }
    if (sql.includes('FROM "agent_root_history_eligible_coverage_checkpoints"')) {
      return result([{ ...owner, sourceGeneration, revision: producerRevision, phase: state.producerPhase,
        lastExhaustedSessionId: null, activeSessionId: null, activeTurnCreatedAt: null, activeTurnId: null }])
    }
    if (sql.includes('FROM "agent_root_history_eligible_verifier_checkpoints"')) {
      return result([{ ...owner, sourceGeneration, producerRevision, revision: verifierRevision, phase: state.verifierPhase,
        rawLastSessionId: null, rawActiveSessionId: null, rawActiveTurnCreatedAt: null, rawActiveTurnId: null,
        candidateScopeKey: null, candidateXid8: null, candidateTurnId: null, candidateTerminalEventId: null,
        candidateWitnessEventId: null, runScopeKey: null, runSessionId: null, runNewestXid8: null,
        runNewestTurnId: null, runNewestTerminalEventId: null, runNewestWitnessEventId: null }])
    }
    if (sql.includes('FROM "agent_root_history_eligible_coverage_certificates"')) {
      expect(values).toEqual([input.userId, input.semanticsVersion])
      return result(state.present ? [{ ...(state.storedCertificate ?? state.certificate) }] : [])
    }
    state.onIndexed?.()
    return indexed.query(sql, values)
  })
  const client = { query } as unknown as Parameters<typeof readRootTaskHistoryEligibleCertifiedWindow>[0]
  const lock = await acquireRootTaskHistoryChronologyLock(client, input.userId)
  calls.length = 0
  return { calls, indexed, state, client, lock,
    read: (facts = certifiedFacts) => readRootTaskHistoryEligibleCertifiedWindow(client, facts, lock) }
}

describe("root task history eligible certified window", () => {
  it.each([true, false])("preserves ordering and bounds when an exact certificate covers a run with bit %s", async isCertified => {
    const rows = manyCandidates(), db = await certifiedClient(rows, { run: run => ({ ...run, isCertified }) })
    const legacy = fakeClient(rows)
    const expected = await readRootTaskHistoryEligibleWindow(legacy.client, input)
    await expect(db.read()).resolves.toEqual({ status: "exact", certificate: certificateIdentity(), window: expected })
    expect(expected.rows).toHaveLength(ROOT_TASK_HISTORY_ELIGIBLE_RAW_LANE_BUDGET)
    expect(expected.rows.every(row => row.sessionId !== input.currentSessionId && BigInt(row.xid8) < BigInt(input.currentStartXid8))).toBe(true)
    expect(db.indexed.calls).toEqual(legacy.calls)
    const certificateSql = db.calls.filter(sql => sql.includes('FROM "agent_root_history_eligible_coverage_certificates"'))
    expect(certificateSql).toHaveLength(2)
    expect(db.calls.indexOf(certificateSql[0]!)).toBeLessThan(db.calls.indexOf(db.indexed.calls[0]!.sql))
    expect(db.calls.lastIndexOf(certificateSql[1]!)).toBeGreaterThan(db.calls.lastIndexOf(db.indexed.calls.at(-1)!.sql))
    expect(db.calls.every(sql => !/^(?:UPDATE|INSERT|DELETE|ALTER|GRANT) /.test(sql))).toBe(true)
  })

  it("uses the current certificate generation for candidate and run parameters", async () => {
    const rows = [
      { ...candidate(9200, input.currentSessionId, "current-generation-8"), sourceGeneration: "8" },
      { ...candidate(9100, "other", "previous-session-generation-8"), sourceGeneration: "8" },
      candidate(9000, "older", "older-generation"),
    ]
    const db = await certifiedClient(rows, { run: run => ({ ...run, isCertified: false }) })
    db.state.certificate = certificateIdentity("8")
    const result = await db.read()
    expect(result).toMatchObject({ status: "exact", certificate: certificateIdentity("8"), window: {
      rows: [rows[1]], rawRowCount: 1, work: { skippedCurrentSessionRuns: 1 },
    } })
    expect(db.indexed.calls.length).toBeGreaterThan(0)
    expect(db.indexed.calls.every(call => call.values[2] === "8")).toBe(true)
  })

  it("keeps the existing multi-page entry limited to runs with a true bit", async () => {
    const db = fakeClient([candidate(9000, input.currentSessionId, "current")], { run: run => ({ ...run, isCertified: false }) })
    await expect(readRootTaskHistoryEligibleWindow(db.client, input)).rejects.toThrow("root_task_history_eligible_window_invalid")
  })

  it.each(["absent", "stale certificate", "partial producer", "partial verifier", "malformed certificate", "foreign certificate"] as const)(
    "runs no directory SQL for an %s proof", async mode => {
      const db = await certifiedClient(manyCandidates())
      if (mode === "absent") db.state.present = false
      if (mode === "partial producer") db.state.producerPhase = "session_scan"
      if (mode === "partial verifier") db.state.verifierPhase = "run_integrity"
      if (mode === "stale certificate") db.state.storedCertificate = certificateIdentity("6")
      if (mode === "malformed certificate") db.state.storedCertificate = certificateIdentity("7", "8", "009")
      if (mode === "foreign certificate") db.state.storedCertificate = { ...certificateIdentity(), userId: "foreign" }
      await expect(db.read()).resolves.toEqual({ status: "unavailable" })
      expect(db.indexed.calls).toHaveLength(0)
    })

  it("rejects foreign ownership and a different client's transaction before indexed SQL", async () => {
    const db = await certifiedClient(manyCandidates()), other = await certifiedClient(manyCandidates())
    await expect(db.read({ ...certifiedFacts, userId: "foreign" })).resolves.toEqual({ status: "unavailable" })
    other.state.xid8 = "11902"
    await expect(readRootTaskHistoryEligibleCertifiedWindow(other.client, certifiedFacts, db.lock)).resolves.toEqual({ status: "unavailable" })
    expect(db.indexed.calls).toHaveLength(0)
    expect(other.indexed.calls).toHaveLength(0)
  })

  it("rejects a stale cursor or incompatible scope before any directory seek", async () => {
    const db = await certifiedClient(manyCandidates())
    const afterCursor = { ...tuple(candidate(11500, "other", "previous-generation")), sourceGeneration: "6" }
    await expect(db.read({ ...certifiedFacts, afterCursor })).resolves.toEqual({ status: "unavailable" })
    await expect(db.read({ ...certifiedFacts, scopeKey: "f".repeat(64) })).resolves.toEqual({ status: "unavailable" })
    expect(db.indexed.calls).toHaveLength(0)
  })

  it("resumes a current cursor with the identical strict native tuple and cutoff", async () => {
    const rows = [
      candidate(11900, "other", "at-cutoff"),
      candidate(9500, input.currentSessionId, "run-newest"),
      candidate(9000, input.currentSessionId, "run-oldest"),
      candidate(8800, "other", "after-run", "a"),
      candidate(8800, "other", "after-run", "Z"),
    ]
    const db = await certifiedClient(rows, { run: run => ({ ...run, isCertified: false }) })
    const afterCursor = { ...tuple(rows[1]!), xid8: "9200" }
    const expected = await readRootTaskHistoryEligibleWindow(fakeClient(rows).client, { ...input, afterCursor })
    await expect(db.read({ ...certifiedFacts, afterCursor })).resolves.toEqual({
      status: "exact", certificate: certificateIdentity(), window: expected,
    })
    expect(expected.rows.map(row => row.terminalEventId)).toEqual(["a-after-run", "Z-after-run"])
  })

  it.each([
    { latest: certificateIdentity("8"), changed: "generation" },
    { latest: certificateIdentity("7", "10"), changed: "producer revision" },
    { latest: certificateIdentity("7", "8", "10"), changed: "verifier revision" },
  ])("discards the window when the new exact certificate changes $changed", async ({ latest }) => {
    const db = await certifiedClient([candidate(9000, "other", "candidate")])
    db.state.onIndexed = () => { db.state.certificate = latest }
    await expect(db.read()).resolves.toEqual({ status: "unavailable" })
    expect(db.calls.filter(sql => sql.includes('FROM "agent_root_history_eligible_coverage_certificates"'))).toHaveLength(2)
    expect(db.indexed.calls.length).toBeGreaterThan(0)
  })

  it("discards an already-read window when the certificate disappears or the transaction changes", async () => {
    const rows = [candidate(9000, "other", "candidate")]
    const lost = await certifiedClient(rows)
    lost.state.onIndexed = () => { lost.state.present = false }
    await expect(lost.read()).resolves.toEqual({ status: "unavailable" })
    const changed = await certifiedClient(rows)
    changed.state.onIndexed = () => { changed.state.xid8 = "11902" }
    await expect(changed.read()).resolves.toEqual({ status: "unavailable" })
    expect(lost.indexed.calls.length).toBeGreaterThan(0)
    expect(changed.indexed.calls.length).toBeGreaterThan(0)
  })

  it("recovers a failed first certificate read before returning unavailable", async () => {
    const db = await certifiedClient([candidate(9000, "other", "candidate")])
    let failed = false
    db.state.beforeQuery = sql => {
      if (!failed && sql.includes('FROM "agent_root_history_eligible_source_generations"')) {
        failed = true
        throw new Error("fixture_certificate_sql_failure")
      }
    }
    await expect(db.read()).resolves.toEqual({ status: "unavailable" })
    const savepoint = "SAVEPOINT root_task_history_eligible_certified_window"
    const rollback = "ROLLBACK TO SAVEPOINT root_task_history_eligible_certified_window"
    const release = "RELEASE SAVEPOINT root_task_history_eligible_certified_window"
    expect(db.calls.indexOf(savepoint)).toBeGreaterThanOrEqual(0)
    expect(db.calls.indexOf(savepoint)).toBeLessThan(db.calls.findIndex(sql => sql.includes('FROM "agent_root_history_eligible_source_generations"')))
    expect(db.calls.indexOf(rollback)).toBeGreaterThan(db.calls.indexOf(savepoint))
    expect(db.calls.indexOf(release)).toBeGreaterThan(db.calls.indexOf(rollback))
    await expect(db.client.query("SELECT 1 AS usable")).resolves.toMatchObject({ rows: [{ usable: 1 }] })
    expect(db.indexed.calls).toHaveLength(0)
  })

  it.each(["ROLLBACK TO", "RELEASE"])("propagates %s failure while recovering an unavailable read", async verb => {
    const db = await certifiedClient([candidate(9000, "other", "candidate")])
    db.state.present = false
    db.state.beforeQuery = sql => {
      if (sql === `${verb} SAVEPOINT root_task_history_eligible_certified_window`) throw new Error("fixture_recovery_failure")
    }
    await expect(db.read()).rejects.toThrow()
    expect(db.indexed.calls).toHaveLength(0)
  })

  it.each([
    ["missing bit", { isCertified: undefined }],
    ["string bit", { isCertified: "false" }],
    ["foreign endpoint", { oldestCandidateUserId: "foreign" }],
    ["wrong Session", { newestCandidateSessionId: "other-session" }],
    ["wrong generation", { newestCandidateSourceGeneration: "6" }],
    ["wrong tuple", { oldestCandidateTerminalEventId: "foreign-event" }],
    ["missing endpoint", { oldestEndpointCandidateId: null }],
  ])("rejects a run with %s even with exact authority", async (_label, corruption) => {
    const db = await certifiedClient([candidate(9000, input.currentSessionId, "current")], {
      runRow: row => ({ ...row, isCertified: false, ...corruption }),
    })
    await expect(db.read()).resolves.toEqual({ status: "unavailable" })
    expect(db.calls.some(sql => sql === "ROLLBACK TO SAVEPOINT root_task_history_eligible_certified_window")).toBe(true)
  })

  it("does not recover a window through a caller-supplied run proof or override generation", async () => {
    const db = await certifiedClient(manyCandidates())
    const override = { ...certifiedFacts, sourceGeneration: "7", isCertified: true }
    await expect(db.read(override)).resolves.toEqual({ status: "unavailable" })
    expect(db.calls).toHaveLength(0)
  })
})
