import { describe, expect, it } from "vitest"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import {
  rootTaskHistoryEligibleScopeKey, snapshotCertifiedWindowFacts, validateInput,
  type RootTaskHistoryEligibleCertifiedWindowInput,
} from "./root-task-history-eligible-window-scope.js"

const semanticsVersion = OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION
const objectiveDigest = "a".repeat(64), canonicalOrigin = JSON.stringify(["automation", "none"])
const cursor = { sourceGeneration: "7", xid8: "11", turnId: "turn", terminalEventId: "terminal", witnessEventId: "witness" }

function facts() {
  const criteria = { targetRoles: [" Engineer "], targetLocations: [" Dublin "], minScore: 70 }
  return { userId: "owner", currentSessionId: "current", currentStartXid8: "12", objectiveDigest,
    canonicalOrigin, scheduledCriteria: criteria, afterCursor: { ...cursor },
    scopeKey: rootTaskHistoryEligibleScopeKey({ semanticsVersion, objectiveDigest, canonicalOrigin, scheduledCriteria: criteria }) }
}

describe("eligible certified-window scope", () => {
  it("captures the normalized criteria and exact cursor while preserving the original scope key", () => {
    const input = facts()
    const snapshot = snapshotCertifiedWindowFacts(input)
    input.currentSessionId = "changed"
    input.scheduledCriteria.targetRoles[0] = "changed"
    input.afterCursor.turnId = "changed"
    expect(snapshot.currentSessionId).toBe("current")
    expect(snapshot.scheduledCriteria).toEqual({ targetRoles: ["Engineer"], targetLocations: ["Dublin"], minScore: 70 })
    expect(snapshot.afterCursor).toEqual(cursor)
    expect(validateInput({ ...snapshot, semanticsVersion, sourceGeneration: "7" }, 1)).toBe(12n)
  })

  it.each([
    { sourceGeneration: "7" }, { semanticsVersion }, { certificate: {} }, { isCertified: true },
  ])("rejects caller-supplied proof fields", fields => {
    expect(() => snapshotCertifiedWindowFacts({ ...facts(), ...fields })).toThrow("root_task_history_eligible_window_invalid")
  })

  it("requires own cursor facts and reads no supplied accessor", () => {
    const input = facts()
    const withExtra = { ...input, afterCursor: { ...input.afterCursor, certified: true } }
    expect(() => snapshotCertifiedWindowFacts(withExtra)).toThrow("root_task_history_eligible_window_invalid")
    const accessed: string[] = []
    const getter = Object.defineProperty(input, "userId", { enumerable: true, get() { accessed.push("read"); return "owner" } })
    expect(() => snapshotCertifiedWindowFacts(getter)).toThrow("root_task_history_eligible_window_invalid")
    expect(accessed).toEqual([])
  })

  it("preserves the valid absence of a continuation and rejects noncanonical criteria boundaries", () => {
    const { afterCursor: _after, ...input } = facts()
    const withoutCursor: RootTaskHistoryEligibleCertifiedWindowInput = { ...input, afterCursor: undefined }
    expect(snapshotCertifiedWindowFacts(withoutCursor).afterCursor).toBeUndefined()
    const badCriteria = { ...input.scheduledCriteria, targetRoles: Object.assign(["Engineer"], { extra: "unexpected" }) }
    expect(() => snapshotCertifiedWindowFacts({ ...input, scheduledCriteria: badCriteria }))
      .toThrow("root_task_history_eligible_window_invalid")
  })
})
