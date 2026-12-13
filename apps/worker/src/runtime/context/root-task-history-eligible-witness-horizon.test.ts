import { describe, expect, it, vi } from "vitest"
import {
  rootTaskHistoryEligibleScopeKey,
  type RootTaskHistoryEligibleCandidate,
  type RootTaskHistoryEligibleScope,
} from "./root-task-history-eligible-window.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import {
  readRootTaskHistoryEligibleWitnessHorizon,
  type RootTaskHistoryWitnessHorizonInput,
} from "./root-task-history-eligible-witness-horizon.js"

const scope: RootTaskHistoryEligibleScope = {
  semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION,
  objectiveDigest: "a".repeat(64),
  canonicalOrigin: JSON.stringify(["user", "none"]),
  scheduledCriteria: null,
}
const scopeKey = rootTaskHistoryEligibleScopeKey(scope)
const candidate: RootTaskHistoryEligibleCandidate = {
  userId: "user-a", sourceGeneration: "7", sessionId: "session-a", turnId: "turn-a", rootTaskId: "root-a",
  terminalEventId: "terminal-a", witnessEventId: "witness-a", xid8: "900",
}
const input: RootTaskHistoryWitnessHorizonInput = {
  ...scope, userId: candidate.userId, sourceGeneration: candidate.sourceGeneration,
  scopeKey, currentStartXid8: "1000", candidate,
}

type ProbeRow = Readonly<Record<string, unknown>>
function row(value: RootTaskHistoryEligibleCandidate = candidate, overrides: Record<string, unknown> = {}): ProbeRow {
  return { userId: value.userId, semanticsVersion: scope.semanticsVersion,
    sourceGeneration: value.sourceGeneration, scopeKey,
    sessionId: value.sessionId, turnId: value.turnId, rootTaskId: value.rootTaskId,
    terminalEventId: value.terminalEventId, witnessEventId: value.witnessEventId, xid8: value.xid8,
    serverEncoding: "UTF8", ...overrides }
}

function fakeClient(rows: readonly ProbeRow[], options: { forceRows?: boolean; reject?: boolean } = {}) {
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    if (options.reject) throw new Error("private database detail")
    const selected = options.forceRows ? [...rows] : rows.filter(value => value.userId === values[0]
      && value.semanticsVersion === values[1] && value.sourceGeneration === values[2] && value.scopeKey === values[3]
      && value.terminalEventId === values[4] && BigInt(String(value.xid8)) < BigInt(String(values[5])))
    return { rows: selected.slice(0, 2) }
  })
  return { query, client: { query } as unknown as Parameters<typeof readRootTaskHistoryEligibleWitnessHorizon>[0] }
}

describe("root-task-history-eligible-witness-horizon", () => {
  it("uses an owner/scope/event equality seek and a strict native XID8 cutoff capped at two", async () => {
    const fake = fakeClient([row()])
    expect(await readRootTaskHistoryEligibleWitnessHorizon(fake.client, input)).toEqual({ kind: "unique", candidate })
    const [sql, values] = fake.query.mock.calls[0]!
    expect(sql).toContain('candidate."userId" = $1')
    expect(sql).toContain('candidate."semanticsVersion" = $2')
    expect(sql).toContain('candidate."sourceGeneration" = $3::bigint')
    expect(sql).toContain('candidate."scopeKey" = $4')
    expect(sql).toContain('candidate."terminalEventId" = $5')
    expect(sql).toContain('candidate."terminalWitnessXid8" < $6::xid8')
    expect(sql).toContain("LIMIT 2")
    expect(sql).not.toContain("ORDER BY")
    expect(sql).not.toMatch(/afterCursor|\$7/)
    expect(values).toEqual([candidate.userId, scope.semanticsVersion, candidate.sourceGeneration,
      scopeKey, candidate.terminalEventId, "1000"])
  })

  it("counts only witnesses below the cutoff, including one split above it", async () => {
    const above = { ...candidate, witnessEventId: "witness-at-cutoff", xid8: "1000" }
    const fake = fakeClient([row(), row(above)])
    expect(await readRootTaskHistoryEligibleWitnessHorizon(fake.client, input)).toEqual({ kind: "unique", candidate })
  })

  it("keeps two below-cutoff witnesses ambiguous even if a page cursor could split them", async () => {
    const beforeCursor = { ...candidate, witnessEventId: "witness-older", xid8: "800" }
    const fake = fakeClient([row(), row(beforeCursor)])
    expect(await readRootTaskHistoryEligibleWitnessHorizon(fake.client, input)).toEqual({ kind: "ambiguous" })
    expect(fake.query.mock.calls[0]![0]).not.toContain("cursor")
    expect(fake.query.mock.calls[0]![1]).toHaveLength(6)
  })

  it("distinguishes no witness from a unique exact candidate", async () => {
    const none = fakeClient([])
    expect(await readRootTaskHistoryEligibleWitnessHorizon(none.client, input)).toEqual({ kind: "none" })
  })

  it("rejects wrong owner, scope, encoding, cutoff and any mismatched identity field", async () => {
    const foreign = fakeClient([row({ ...candidate, userId: "user-b" })], { forceRows: true })
    expect(await readRootTaskHistoryEligibleWitnessHorizon(foreign.client, input)).toEqual({ kind: "stale" })

    const wrongScope = fakeClient([row(candidate, { scopeKey: "f".repeat(64) })], { forceRows: true })
    expect(await readRootTaskHistoryEligibleWitnessHorizon(wrongScope.client, input)).toEqual({ kind: "stale" })

    for (const overrides of [
      { sessionId: "session-b" }, { turnId: "turn-b" }, { rootTaskId: "root-b" },
      { terminalEventId: "terminal-b" }, { witnessEventId: "witness-b" }, { xid8: "901" },
      { xid8: "1000" }, { xid8: "bad" }, { serverEncoding: "LATIN1" },
    ]) {
      const bad = fakeClient([row(candidate, overrides)], { forceRows: true })
      expect(await readRootTaskHistoryEligibleWitnessHorizon(bad.client, input)).toEqual({ kind: "stale" })
    }
  })

  it("does not query for a forged scope or foreign expected candidate", async () => {
    const fake = fakeClient([row()])
    expect(await readRootTaskHistoryEligibleWitnessHorizon(fake.client, { ...input, scopeKey: "f".repeat(64) }))
      .toEqual({ kind: "stale" })
    expect(await readRootTaskHistoryEligibleWitnessHorizon(fake.client, {
      ...input, candidate: { ...candidate, userId: "user-b" },
    })).toEqual({ kind: "stale" })
    expect(fake.query).not.toHaveBeenCalled()
  })

  it("fails closed without leaking a database error", async () => {
    const fake = fakeClient([], { reject: true })
    expect(await readRootTaskHistoryEligibleWitnessHorizon(fake.client, input)).toEqual({ kind: "unavailable" })
  })

  it("rejects malformed probe rows without projecting partial evidence", async () => {
    const client = { query: vi.fn(async () => ({ rows: [null] })) }
    expect(await readRootTaskHistoryEligibleWitnessHorizon(
      client as unknown as Parameters<typeof readRootTaskHistoryEligibleWitnessHorizon>[0], input,
    )).toEqual({ kind: "stale" })
  })
})
