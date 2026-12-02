import { describe, expect, it, vi } from "vitest"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION } from "./root-task-history-origin.js"
import {
  decodeVerifierCandidateCursor, decodeVerifierCandidateRow, decodeVerifierPageInput, decodeVerifierRunCursor, decodeVerifierRunRow,
} from "./root-task-history-eligible-verifier-page-codec.js"

const scope = { userId: "owner", semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, sourceGeneration: "9223372036854775806" }
const scopeKey = "a".repeat(64)
const position = { xid8: "18446744073709551615", turnId: "Turn-😀", terminalEventId: "terminal", witnessEventId: "witness" }
const candidateCursor = { ...scope, scopeKey, ...position }
const runCursor = { ...candidateCursor, sessionId: "Session-街" }
const candidate = {
  ...runCursor, rootTaskId: "Root", candidateId: "9223372036854775807", serverEncoding: "UTF8",
}
const run = {
  ...scope, scopeKey, sessionId: "Session-街", serverEncoding: "UTF8",
  oldestXid8: "18446744073709551614", oldestTurnId: "older-turn", oldestTerminalEventId: "older-terminal", oldestWitnessEventId: "older-witness",
  oldestCandidateId: "9007199254740993", newestXid8: position.xid8, newestTurnId: position.turnId,
  newestTerminalEventId: position.terminalEventId, newestWitnessEventId: position.witnessEventId, newestCandidateId: candidate.candidateId,
}
const conflict = { code: "persistence_conflict" }

describe("closed verifier page data", () => {
  it("returns only exact, lossless tuples and keeps Session out of the candidate cursor", () => {
    const parsedCandidate = decodeVerifierCandidateRow(candidate, scope)
    expect(parsedCandidate).toEqual({
      ...runCursor, rootTaskId: "Root", candidateId: "9223372036854775807",
    })
    expect(decodeVerifierRunRow(run, scope)).toEqual({
      ...scope, scopeKey, sessionId: run.sessionId,
      oldest: { xid8: run.oldestXid8, turnId: run.oldestTurnId, terminalEventId: run.oldestTerminalEventId,
        witnessEventId: run.oldestWitnessEventId, candidateId: run.oldestCandidateId },
      newest: { ...position, candidateId: run.newestCandidateId },
    })
    expect(decodeVerifierPageInput({ ...scope, after: candidateCursor }, decodeVerifierCandidateCursor)).toEqual({
      scope, after: candidateCursor,
    })
    expect(decodeVerifierPageInput({ ...scope, after: runCursor }, decodeVerifierRunCursor)).toEqual({ scope, after: runCursor })
    expect(() => decodeVerifierCandidateCursor(runCursor, scope)).toThrow(expect.objectContaining(conflict))
    expect(() => decodeVerifierRunCursor(candidateCursor, scope)).toThrow(expect.objectContaining(conflict))
  })

  it("binds v3 scopes, candidates, and cursors to their own closed version", () => {
    const semanticsVersion = EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
    const explicit = { ...scope, semanticsVersion }
    const after = { ...candidateCursor, semanticsVersion }
    expect(decodeVerifierPageInput({ ...explicit, after }, decodeVerifierCandidateCursor)).toEqual({ scope: explicit, after })
    expect(decodeVerifierCandidateRow({ ...candidate, semanticsVersion }, explicit))
      .toMatchObject({ ...explicit, candidateId: candidate.candidateId })
    expect(() => decodeVerifierCandidateRow(candidate, explicit)).toThrow(expect.objectContaining(conflict))
    expect(() => decodeVerifierPageInput({ ...explicit, after: candidateCursor }, decodeVerifierCandidateCursor))
      .toThrow(expect.objectContaining(conflict))
    expect(() => decodeVerifierPageInput({ ...explicit, semanticsVersion: semanticsVersion + 1 }, decodeVerifierCandidateCursor))
      .toThrow(expect.objectContaining(conflict))
  })

  it.each([
    { candidateId: "01" }, { candidateId: "9223372036854775808" }, { candidateId: 1 },
    { xid8: "0" }, { xid8: "18446744073709551616" }, { xid8: 123 },
    { scopeKey: "A".repeat(64) }, { sessionId: " session " }, { turnId: "\ud800" },
    { rootTaskId: "é".repeat(129) }, { terminalEventId: position.witnessEventId }, { serverEncoding: "SQL_ASCII" },
    { userId: "other" }, { sourceGeneration: "1" }, { semanticsVersion: scope.semanticsVersion + 1 },
    { isCertified: true },
  ])("rejects malformed or out-of-scope candidate fields %j", change => {
    expect(() => decodeVerifierCandidateRow({ ...candidate, ...change }, scope)).toThrow(expect.objectContaining(conflict))
  })

  it("requires consistency between each run's oldest and newest positions and their candidate IDs", () => {
    const singleton = { ...run, oldestCandidateId: run.newestCandidateId, oldestXid8: run.newestXid8,
      oldestTurnId: run.newestTurnId, oldestTerminalEventId: run.newestTerminalEventId, oldestWitnessEventId: run.newestWitnessEventId }
    const result = decodeVerifierRunRow(singleton, scope)
    expect(result.oldest).toEqual(result.newest)
    expect(() => decodeVerifierRunRow({ ...singleton, oldestCandidateId: run.oldestCandidateId }, scope)).toThrow(expect.objectContaining(conflict))
    expect(() => decodeVerifierRunRow({ ...run, oldestCandidateId: run.newestCandidateId }, scope)).toThrow(expect.objectContaining(conflict))
    expect(() => decodeVerifierRunRow({ ...run, newestXid8: "1" }, scope)).toThrow(expect.objectContaining(conflict))
    expect(() => decodeVerifierRunRow({ ...run, newestCandidateId: "0" }, scope)).toThrow(expect.objectContaining(conflict))
  })

  it("rejects open and accessor-based cursors and snapshots the admitted values before use", () => {
    const readXid8 = vi.fn(() => position.xid8)
    const byAccessor = { ...candidateCursor }
    Object.defineProperty(byAccessor, "xid8", { get: readXid8, enumerable: true })
    expect(() => decodeVerifierPageInput({ ...scope, after: byAccessor }, decodeVerifierCandidateCursor)).toThrow(expect.objectContaining(conflict))
    expect(readXid8).not.toHaveBeenCalled()
    expect(() => decodeVerifierPageInput({ ...scope, offset: 1 }, decodeVerifierCandidateCursor)).toThrow(expect.objectContaining(conflict))
    expect(() => decodeVerifierPageInput({ ...scope, sourceGeneration: "01" }, decodeVerifierCandidateCursor)).toThrow(expect.objectContaining(conflict))
    const mutable = { ...candidateCursor }
    const decoded = decodeVerifierPageInput({ ...scope, after: mutable }, decodeVerifierCandidateCursor)
    mutable.turnId = "changed"
    expect(decoded.after?.turnId).toBe(position.turnId)
  })
})
