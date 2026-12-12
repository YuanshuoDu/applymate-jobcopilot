import { describe, expect, it } from "vitest"
import {
  parseRootTaskHistoryEligibleVerifierProgress, rootTaskHistoryEligibleVerifierProgressAdvances,
  rootTaskHistoryEligibleVerifierProgressColumns, rootTaskHistoryEligibleVerifierProgressFromColumns,
  type RootTaskHistoryEligibleVerifierProgress,
} from "./root-task-history-eligible-verifier-cursor.js"

const empty: RootTaskHistoryEligibleVerifierProgress = {
  phase: "raw_to_candidate", rawCursor: null, candidateCursor: null, runCursor: null,
}
const rawBase = { phase: "raw_to_candidate" as const, candidateCursor: null, runCursor: null }
const raw = { ...rawBase, rawCursor: { lastSessionId: null, activeSessionId: "session-a",
  activeTurnCreatedAt: null, activeTurnId: null } }
const candidatePhase = { phase: "candidate_to_source" as const, rawCursor: raw.rawCursor, candidateCursor: null, runCursor: null }
const candidate = { ...candidatePhase, candidateCursor: { scopeKey: "a".repeat(64), xid8: "18446744073709551614",
  turnId: "turn-z", terminalEventId: "event-z", witnessEventId: "witness-z" } }
const runPhase = { ...candidate, phase: "run_integrity" as const, runCursor: null }
const run = { ...runPhase, runCursor: { scopeKey: "a".repeat(64), sessionId: "session-a", newestXid8: "9007199254740993",
  newestTurnId: "turn-a", newestTerminalEventId: "event-a", newestWitnessEventId: "witness-a" } }

describe("closed verifier cursor contract", () => {
  it("round-trips the three independent cursor shapes through their typed columns", () => {
    const progress = { ...run, rawCursor: { lastSessionId: "session-a", activeSessionId: null,
      activeTurnCreatedAt: null, activeTurnId: null } }
    const columns = rootTaskHistoryEligibleVerifierProgressColumns(progress)
    const row = Object.fromEntries([
      "phase rawLastSessionId rawActiveSessionId rawActiveTurnCreatedAt rawActiveTurnId candidateScopeKey candidateXid8 candidateTurnId candidateTerminalEventId candidateWitnessEventId runScopeKey runSessionId runNewestXid8 runNewestTurnId runNewestTerminalEventId runNewestWitnessEventId",
    ][0]!.split(" ").map((key, index) => [key, columns[index]]))
    expect(rootTaskHistoryEligibleVerifierProgressFromColumns(row)).toEqual(progress)
  })

  it("round-trips an exact active raw Turn key before later phases", () => {
    const progress = { ...rawBase, rawCursor: { lastSessionId: null, activeSessionId: "session-a",
      activeTurnCreatedAt: "2026-12-01T10:00:00.123Z", activeTurnId: "turn-1" } }
    const names = ["phase", "rawLastSessionId", "rawActiveSessionId", "rawActiveTurnCreatedAt", "rawActiveTurnId",
      "candidateScopeKey", "candidateXid8", "candidateTurnId", "candidateTerminalEventId", "candidateWitnessEventId",
      "runScopeKey", "runSessionId", "runNewestXid8", "runNewestTurnId", "runNewestTerminalEventId", "runNewestWitnessEventId"]
    const values = rootTaskHistoryEligibleVerifierProgressColumns(progress)
    const row = Object.fromEntries(names.map((name, index) => [name, values[index]]))
    expect(rootTaskHistoryEligibleVerifierProgressFromColumns(row)).toEqual(progress)
  })

  it("requires exact bounded identities, paired raw turns and unsigned native XID8 precision", () => {
    for (const bad of [
      { ...empty, unknown: true },
      { ...empty, phase: { toString: () => "raw_to_candidate" } },
      { ...empty, rawCursor: { lastSessionId: null, activeSessionId: null, activeTurnCreatedAt: null, activeTurnId: null } },
      { ...rawBase, rawCursor: { lastSessionId: "session-z", activeSessionId: "session-a", activeTurnCreatedAt: null, activeTurnId: null } },
      { ...rawBase, rawCursor: { lastSessionId: null, activeSessionId: "session-a", activeTurnCreatedAt: "2026-12-01T10:00:00.000Z", activeTurnId: null } },
      { ...candidatePhase, candidateCursor: { ...candidate.candidateCursor, xid8: "18446744073709551616" } },
      { ...candidatePhase, candidateCursor: { ...candidate.candidateCursor, xid8: "01" } },
      { ...runPhase, runCursor: { ...run.runCursor, sessionId: " session-a" } },
    ]) expect(() => parseRootTaskHistoryEligibleVerifierProgress(bad)).toThrow()
  })

  it("orders raw Session/Turn keys and preserves candidate native XID8 values", () => {
    expect(rootTaskHistoryEligibleVerifierProgressAdvances(empty, raw)).toBe(true)
    expect(rootTaskHistoryEligibleVerifierProgressAdvances(raw, { ...raw, rawCursor: {
      ...raw.rawCursor, activeTurnCreatedAt: "2026-12-01T10:00:00.000Z", activeTurnId: "turn-a",
    } })).toBe(true)
    const withTurn = { ...raw, rawCursor: { ...raw.rawCursor,
      activeTurnCreatedAt: "2026-12-01T10:00:00.000Z", activeTurnId: "turn-a",
    } }
    expect(rootTaskHistoryEligibleVerifierProgressAdvances(raw, withTurn)).toBe(true)
    expect(rootTaskHistoryEligibleVerifierProgressAdvances(withTurn, { ...raw, rawCursor: {
      ...raw.rawCursor, activeTurnCreatedAt: "2026-12-01T09:00:00.000Z", activeTurnId: "turn-a",
    } })).toBe(false)
    expect(rootTaskHistoryEligibleVerifierProgressAdvances(raw, { ...raw, rawCursor: {
      lastSessionId: "session-z", activeSessionId: null, activeTurnCreatedAt: null, activeTurnId: null,
    } })).toBe(false)
    expect(rootTaskHistoryEligibleVerifierProgressAdvances(raw, { ...raw, rawCursor: {
      lastSessionId: "session-a", activeSessionId: null, activeTurnCreatedAt: null, activeTurnId: null,
    } })).toBe(true)
    expect(rootTaskHistoryEligibleVerifierProgressAdvances(candidatePhase, candidate)).toBe(true)
    expect(rootTaskHistoryEligibleVerifierProgressAdvances(candidate, { ...candidate, candidateCursor: {
      ...candidate.candidateCursor, xid8: "18446744073709551613",
    } })).toBe(true)
    expect(rootTaskHistoryEligibleVerifierProgressAdvances(candidate, { ...candidate, candidateCursor: {
      ...candidate.candidateCursor, xid8: "18446744073709551615",
    } })).toBe(true)
  })

  it("validates run cursor shape while leaving indexed endpoint ordering to PostgreSQL", () => {
    expect(() => parseRootTaskHistoryEligibleVerifierProgress(candidatePhase)).toThrow()
    expect(rootTaskHistoryEligibleVerifierProgressAdvances(raw, candidatePhase)).toBe(false)
    expect(rootTaskHistoryEligibleVerifierProgressAdvances(candidate, runPhase)).toBe(true)
    expect(rootTaskHistoryEligibleVerifierProgressAdvances(runPhase, run)).toBe(true)
    expect(rootTaskHistoryEligibleVerifierProgressAdvances(run, { ...run, runCursor: {
      ...run.runCursor, newestXid8: "9007199254740994",
    } })).toBe(true)
    expect(rootTaskHistoryEligibleVerifierProgressAdvances(run, { ...run, runCursor: {
      ...run.runCursor, newestXid8: "9007199254740992",
    } })).toBe(true)
    expect(rootTaskHistoryEligibleVerifierProgressAdvances(empty, runPhase)).toBe(false)
    expect(rootTaskHistoryEligibleVerifierProgressAdvances(empty, { ...empty, phase: "scans_exhausted" })).toBe(false)
    expect(rootTaskHistoryEligibleVerifierProgressAdvances(run, { ...run, phase: "scans_exhausted",
      runCursor: { ...run.runCursor, newestXid8: "9007199254740994" } })).toBe(false)
    expect(rootTaskHistoryEligibleVerifierProgressAdvances({ ...empty, phase: "scans_exhausted" }, empty)).toBe(false)
  })

  it("rejects partial database tuples instead of silently reconstructing a cursor", () => {
    const values = rootTaskHistoryEligibleVerifierProgressColumns(empty)
    const names = ["phase", "rawLastSessionId", "rawActiveSessionId", "rawActiveTurnCreatedAt", "rawActiveTurnId",
      "candidateScopeKey", "candidateXid8", "candidateTurnId", "candidateTerminalEventId", "candidateWitnessEventId",
      "runScopeKey", "runSessionId", "runNewestXid8", "runNewestTurnId", "runNewestTerminalEventId", "runNewestWitnessEventId"]
    const row = Object.fromEntries(names.map((name, index) => [name, values[index]]))
    row.rawActiveTurnId = "turn-a"
    expect(() => rootTaskHistoryEligibleVerifierProgressFromColumns(row)).toThrow()
  })
})
