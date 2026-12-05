import { describe, expect, it } from "vitest"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import {
  advanceRootTaskHistoryEligibleVerifierCandidatePhase, advanceRootTaskHistoryEligibleVerifierRawPhase,
  advanceRootTaskHistoryEligibleVerifierRunPhase,
} from "./root-task-history-eligible-verifier-phase.js"
import type { RootTaskHistoryEligibleVerifierProgress } from "./root-task-history-eligible-verifier-cursor.js"

const scope = { userId: "owner-1", semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, sourceGeneration: "9" }
const createdAt = "2026-12-01T10:00:00.001Z"
const candidatePageCursor = { ...scope, scopeKey: "a".repeat(64), xid8: "18446744073709551614",
  turnId: "turn-z", terminalEventId: "event-z", witnessEventId: "witness-z" }
const runPageCursor = { ...candidatePageCursor, sessionId: "session-a" }
const rawPhase = (): RootTaskHistoryEligibleVerifierProgress => ({
  phase: "raw_to_candidate", rawCursor: null, candidateCursor: null, runCursor: null,
})
const verifiedRaw = (scanned: number, nextCursor: { userId: string; sessionId: string; createdAt: string; turnId: string } | null) => ({
  status: "verified" as const, nextCursor, counts: { scanned, matched: scanned, ineligible: 0 },
})
function progress(phase: RootTaskHistoryEligibleVerifierProgress["phase"]): RootTaskHistoryEligibleVerifierProgress {
  return { ...rawPhase(), phase, rawCursor: { lastSessionId: "session-z", activeSessionId: null,
    activeTurnCreatedAt: null, activeTurnId: null } }
}

describe("closed verifier phase progression", () => {
  it("keeps a full raw page inside its Session and retires only on the short page", () => {
    const first = advanceRootTaskHistoryEligibleVerifierRawPhase(rawPhase(), scope, "session-a",
      verifiedRaw(64, { userId: scope.userId, sessionId: "session-a", createdAt, turnId: "turn-64" }))
    expect(first.rawCursor).toEqual({ lastSessionId: null, activeSessionId: "session-a",
      activeTurnCreatedAt: createdAt, activeTurnId: "turn-64" })
    const last = advanceRootTaskHistoryEligibleVerifierRawPhase(first, scope, "session-a", verifiedRaw(1, null))
    expect(last).toMatchObject({ phase: "raw_to_candidate", rawCursor: {
      lastSessionId: "session-a", activeSessionId: null, activeTurnCreatedAt: null, activeTurnId: null,
    } })
  })

  it("switches to candidate verification only after the empty Session seek", () => {
    expect(advanceRootTaskHistoryEligibleVerifierRawPhase(rawPhase(), scope, null)).toEqual({
      phase: "candidate_to_source", rawCursor: null, candidateCursor: null, runCursor: null,
    })
    const prior = progress("raw_to_candidate")
    expect(advanceRootTaskHistoryEligibleVerifierRawPhase(prior, scope, null).rawCursor).toEqual(prior.rawCursor)
  })

  it("stores only verified candidate and run cursors, then marks scans exhausted without certifying readiness", () => {
    const candidateFirst = advanceRootTaskHistoryEligibleVerifierCandidatePhase(progress("candidate_to_source"), scope,
      { verifiedCount: 64, hasMore: true, nextCursor: candidatePageCursor })
    expect(candidateFirst).toMatchObject({ phase: "candidate_to_source", candidateCursor: {
      scopeKey: candidatePageCursor.scopeKey, xid8: candidatePageCursor.xid8, turnId: candidatePageCursor.turnId,
    } })
    const runStart = advanceRootTaskHistoryEligibleVerifierCandidatePhase(candidateFirst, scope,
      { verifiedCount: 2, hasMore: false, nextCursor: null })
    expect(runStart).toMatchObject({ phase: "run_integrity", candidateCursor: candidateFirst.candidateCursor, runCursor: null })
    const runFirst = advanceRootTaskHistoryEligibleVerifierRunPhase(runStart, scope,
      { verifiedCount: 64, hasMore: true, nextCursor: runPageCursor })
    expect(runFirst).toMatchObject({ phase: "run_integrity", runCursor: {
      scopeKey: runPageCursor.scopeKey, sessionId: runPageCursor.sessionId, newestXid8: runPageCursor.xid8,
    } })
    const exhausted = advanceRootTaskHistoryEligibleVerifierRunPhase(runFirst, scope,
      { verifiedCount: 0, hasMore: false, nextCursor: null })
    expect(exhausted).toMatchObject({ phase: "scans_exhausted", runCursor: runFirst.runCursor })
  })

  it("rejects malformed, cross-owner, or non-advancing page evidence", () => {
    const wrongOwnerCursor = { ...candidatePageCursor, userId: "other-owner" }
    const run = progress("run_integrity")
    for (const action of [
      () => advanceRootTaskHistoryEligibleVerifierRawPhase(rawPhase(), scope, "session-a", verifiedRaw(64, null)),
      () => advanceRootTaskHistoryEligibleVerifierRawPhase(rawPhase(), scope, null, verifiedRaw(0, null)),
      () => advanceRootTaskHistoryEligibleVerifierRawPhase(rawPhase(), scope, "session-a",
        verifiedRaw(64, { userId: "other-owner", sessionId: "session-a", createdAt, turnId: "turn-64" })),
      () => advanceRootTaskHistoryEligibleVerifierRawPhase(rawPhase(), scope, "session-a",
        verifiedRaw(64, { userId: scope.userId, sessionId: "other-session", createdAt, turnId: "turn-64" })),
      () => advanceRootTaskHistoryEligibleVerifierRawPhase({ ...rawPhase(), rawCursor: {
        lastSessionId: "session-z", activeSessionId: "session-a", activeTurnCreatedAt: null, activeTurnId: null,
      } }, scope, null),
      () => advanceRootTaskHistoryEligibleVerifierCandidatePhase(progress("candidate_to_source"), scope,
        { verifiedCount: 64, hasMore: true, nextCursor: wrongOwnerCursor }),
      () => advanceRootTaskHistoryEligibleVerifierRunPhase(run, scope,
        { verifiedCount: 1, hasMore: false, nextCursor: runPageCursor }),
    ]) expect(action).toThrow(TurnEngineError)
  })
})
