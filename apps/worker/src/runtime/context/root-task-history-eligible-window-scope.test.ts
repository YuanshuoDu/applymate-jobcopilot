import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION, EXPLICIT_OBJECTIVE_HISTORY_ORIGIN } from "./root-task-history-origin.js"
import {
  rootTaskHistoryEligibleScopeKey, snapshotCertifiedWindowFacts, validateInput,
  type RootTaskHistoryEligibleCertifiedWindowInput,
} from "./root-task-history-eligible-window-scope.js"
import { readRootTaskHistoryEligibleCertifiedWindow, readRootTaskHistoryEligiblePage } from "./root-task-history-eligible-window.js"

const { readCertificate } = vi.hoisted(() => ({ readCertificate: vi.fn() }))
vi.mock("./root-task-history-eligible-coverage-certificate.js", () => ({
  readRootTaskHistoryEligibleCoverageCertificate: readCertificate,
}))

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
  it("binds explicit Objective only to the new coverage version and rejects old proof shape", () => {
    const explicit = { canonicalOrigin: EXPLICIT_OBJECTIVE_HISTORY_ORIGIN, objectiveDigest, scheduledCriteria: null,
      semanticsVersion: EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION }
    const noIntent = { ...explicit, canonicalOrigin: '["user","none"]', semanticsVersion }
    const scopeKey = rootTaskHistoryEligibleScopeKey(explicit)
    expect(scopeKey).not.toBe(rootTaskHistoryEligibleScopeKey(noIntent))
    const window = { ...explicit, scopeKey, userId: "owner", currentSessionId: "current", currentStartXid8: "12", sourceGeneration: "7" }
    expect(validateInput(window, 1)).toBe(12n)
    expect(() => validateInput({ ...window, semanticsVersion }, 1)).toThrow("root_task_history_eligible_window_invalid")
    expect(() => rootTaskHistoryEligibleScopeKey({ ...noIntent, semanticsVersion: explicit.semanticsVersion })).toThrow()
    expect(() => rootTaskHistoryEligibleScopeKey({ ...explicit, scheduledCriteria: facts().scheduledCriteria })).toThrow()
  })

  it.each([semanticsVersion, EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION])(
    "keeps the explicit cold window dormant even with a coverage-%s certificate", async certificateVersion => {
      readCertificate.mockReset()
      const version = EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
      const explicit = { canonicalOrigin: EXPLICIT_OBJECTIVE_HISTORY_ORIGIN, objectiveDigest, scheduledCriteria: null }
      const scopeKey = rootTaskHistoryEligibleScopeKey({ ...explicit, semanticsVersion: version })
      const userId = "owner"
      readCertificate.mockResolvedValueOnce({ status: "exact", certificate: { userId, semanticsVersion: certificateVersion,
        sourceGeneration: "7", producerRevision: "4", verifierRevision: "5" } })
      const query = vi.fn()
      const client = { query } as unknown as pg.PoolClient
      const lock = { userId } as Parameters<typeof readRootTaskHistoryEligibleCertifiedWindow>[2]
      const input = { ...explicit, scopeKey, userId, currentSessionId: "current", currentStartXid8: "12" }
      await expect(readRootTaskHistoryEligibleCertifiedWindow(client, input, lock)).resolves.toEqual({ status: "unavailable" })
      await expect(readRootTaskHistoryEligiblePage(client, { ...input, semanticsVersion: version, sourceGeneration: "7" }))
        .rejects.toThrow("root_task_history_eligible_window_invalid")
      expect(readCertificate).not.toHaveBeenCalled()
      expect(query).not.toHaveBeenCalled()
    },
  )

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
