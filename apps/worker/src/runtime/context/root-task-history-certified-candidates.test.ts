import { beforeEach, describe, expect, it, vi } from "vitest"
import type pg from "pg"
import type { RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { rootTaskHistoryEligibleScopeKey } from "./root-task-history-eligible-window.js"
import { readCertifiedRootTaskHistoryCandidates } from "./root-task-history-certified-candidates.js"

const mocks = vi.hoisted(() => ({ window: vi.fn(), fence: vi.fn(), certificate: vi.fn(), source: vi.fn(), hydrate: vi.fn() }))
vi.mock("./root-task-history-certified-eligible-window.js", () => ({ readCertifiedRootTaskHistoryEligibleWindow: mocks.window }))
vi.mock("./root-task-history-fence.js", async original => ({
  ...await original<typeof import("./root-task-history-fence.js")>(), readRootTaskHistoryFence: mocks.fence,
}))
vi.mock("./root-task-history-eligible-coverage-certificate.js", () => ({ readRootTaskHistoryEligibleCoverageCertificate: mocks.certificate }))
vi.mock("./root-task-history-eligible-window-source.js", () => ({ readRootTaskHistoryEligibleSource: mocks.source }))
vi.mock("./root-task-history-source-store.js", () => ({ readExactRootTaskHistorySource: mocks.hydrate }))

const userId = "owner", sessionId = "current"
const client = { query: vi.fn() } as unknown as pg.PoolClient
const lock = { userId, xid8: "900" } as RootTaskHistoryChronologyLock
const fenceInput = { lease: { userId, sessionId, turnId: "current-turn", ownerId: "worker", leaseVersion: 1,
  leaseStartedAt: new Date("2026-01-01"), leaseExpiresAt: new Date("2026-01-02") }, rootTaskId: "current-root",
  rootAttemptCount: 1, stepId: "current-step", now: new Date("2026-01-01"), crossSessionRootTaskHistoryEnabled: true }
const authorization = { userId, sessionId, eventId: "auth", consentVersion: 1, consentEnabled: true, gateEnabledAtCapture: true }
const input = { fenceInput, authorization, historyReadAllowed: true }
const scope = { semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, objectiveDigest: "a".repeat(64),
  canonicalOrigin: JSON.stringify(["user", "none"]), scheduledCriteria: null }
const scopeKey = rootTaskHistoryEligibleScopeKey(scope)
const fence = { currentStartSequence: 4n, currentStartWitness: { eventId: "start-witness", xid8: "900" },
  objectiveDigest: scope.objectiveDigest, currentOrigin: scope.canonicalOrigin }
const cert = { userId, semanticsVersion: scope.semanticsVersion, sourceGeneration: "7", producerRevision: "8", verifierRevision: "9" }
const work = { candidateSeekCount: 3, runContainmentSeekCount: 0, skippedCurrentSessionRuns: 0 }
const tuple = (index: number) => ({ userId, sourceGeneration: "7", sessionId: `old-session-${index}`,
  turnId: `turn-${index}`, rootTaskId: `root-${index}`, terminalEventId: `terminal-${index}`,
  witnessEventId: `witness-${index}`, xid8: String(800 - index) })
const tuples = [tuple(0), tuple(1)]
const page = (rows = tuples) => ({ rows, rawRowCount: rows.length, cursor: null, work })
const unavailable = { status: "unavailable" }
const candidate = (row: ReturnType<typeof tuple>) => ({ sessionId: row.sessionId, turnId: row.turnId, rootTaskId: row.rootTaskId,
  terminalEventId: row.terminalEventId, terminalSequence: 10n, terminalXid8: row.xid8, terminalWitnessEventId: row.witnessEventId })

beforeEach(() => {
  vi.clearAllMocks()
  mocks.window.mockResolvedValue({ status: "exact", page: page() })
  mocks.fence.mockResolvedValue(fence)
  mocks.certificate.mockResolvedValue({ status: "exact", certificate: cert })
  mocks.source.mockImplementation(async (_client, owner) => {
    const row = tuples.find(item => item.turnId === owner.turnId)
    return row ? { status: "proved", source: { ...row, semanticsVersion: scope.semanticsVersion, scopeKey } } : { status: "ineligible" }
  })
  mocks.hydrate.mockImplementation(async (_client, _input, _fence, row) => candidate(row))
})

describe("certified root task history candidate hydration", () => {
  it("proves and hydrates exact sources on the same client, retaining native order and counters", async () => {
    const result = await readCertifiedRootTaskHistoryCandidates(client, input, lock)
    expect(result).toEqual({ status: "exact", candidates: tuples.map(candidate), rawRowCount: 2, work })
    expect(mocks.window).toHaveBeenCalledWith(client, input, lock)
    expect(mocks.source).toHaveBeenCalledTimes(2)
    for (const [index, row] of tuples.entries()) {
      expect(mocks.source).toHaveBeenNthCalledWith(index + 1, client,
        { userId, sessionId: row.sessionId, turnId: row.turnId, rootTaskId: row.rootTaskId }, lock, { lockMode: "skip_locked" })
      expect(mocks.hydrate).toHaveBeenNthCalledWith(index + 1, client, fenceInput, fence, row)
    }
    expect(mocks.certificate).toHaveBeenCalledTimes(2)
    expect(mocks.fence).toHaveBeenCalledTimes(2)
  })
  it("does not hydrate without a certified window or current certificate", async () => {
    mocks.window.mockResolvedValueOnce(unavailable)
    expect(await readCertifiedRootTaskHistoryCandidates(client, input, lock)).toEqual(unavailable)
    mocks.certificate.mockResolvedValueOnce(unavailable)
    expect(await readCertifiedRootTaskHistoryCandidates(client, input, lock)).toEqual(unavailable)
    expect(mocks.source).not.toHaveBeenCalled()
    expect(mocks.hydrate).not.toHaveBeenCalled()
  })
  it.each(["userId", "semanticsVersion", "sourceGeneration", "producerRevision", "verifierRevision"] as const)("rejects changed certificate %s", async key => {
    mocks.certificate.mockResolvedValueOnce({ status: "exact", certificate: cert })
      .mockResolvedValueOnce({ status: "exact", certificate: { ...cert, [key]: key === "semanticsVersion" ? 99 : "changed" } })
    expect(await readCertifiedRootTaskHistoryCandidates(client, input, lock)).toEqual(unavailable)
  })
  it.each(["eventId", "xid8"] as const)("rejects drifted current start %s", async key => {
    mocks.fence.mockResolvedValueOnce(fence).mockResolvedValueOnce({ ...fence, currentStartWitness: { ...fence.currentStartWitness, [key]: "changed" } })
    expect(await readCertifiedRootTaskHistoryCandidates(client, input, lock)).toEqual(unavailable)
  })
  it.each(["userId", "sessionId", "turnId", "rootTaskId", "terminalEventId", "witnessEventId", "xid8", "semanticsVersion", "scopeKey"] as const)("rejects source proof drift in %s", async key => {
    mocks.source.mockImplementationOnce(async () => ({ status: "proved", source: { ...tuples[0], semanticsVersion: scope.semanticsVersion, scopeKey,
      [key]: key === "semanticsVersion" ? 99 : "changed" } }))
    expect(await readCertifiedRootTaskHistoryCandidates(client, input, lock)).toEqual(unavailable)
  })
  it.each(["sessionId", "turnId", "rootTaskId", "terminalEventId", "terminalXid8", "terminalWitnessEventId"] as const)("rejects hydrated identity drift in %s", async key => {
    mocks.hydrate.mockResolvedValueOnce({ ...candidate(tuples[0]!), [key]: "changed" })
    expect(await readCertifiedRootTaskHistoryCandidates(client, input, lock)).toEqual(unavailable)
  })
  it("rejects current-session, duplicate, reordered, and excess coordinates", async () => {
    for (const rows of [[{ ...tuples[0]!, sessionId }], [tuples[0]!, tuples[0]!], [...tuples].reverse(), Array.from({ length: 129 }, (_, i) => tuple(i))]) {
      mocks.window.mockResolvedValueOnce({ status: "exact", page: page(rows) })
      expect(await readCertifiedRootTaskHistoryCandidates(client, input, lock)).toEqual(unavailable)
    }
  })
  it("requires source proof and exact hydrated row, and does not return partial results on errors", async () => {
    mocks.source.mockResolvedValueOnce({ status: "ineligible" })
    expect(await readCertifiedRootTaskHistoryCandidates(client, input, lock)).toEqual(unavailable)
    expect(mocks.hydrate).not.toHaveBeenCalled()
    mocks.source.mockResolvedValueOnce({ status: "incompatible", reason: "invalid_receipt" })
    expect(await readCertifiedRootTaskHistoryCandidates(client, input, lock)).toEqual(unavailable)
    mocks.hydrate.mockResolvedValueOnce(undefined)
    expect(await readCertifiedRootTaskHistoryCandidates(client, input, lock)).toEqual(unavailable)
    mocks.source.mockRejectedValueOnce(new Error("unavailable"))
    expect(await readCertifiedRootTaskHistoryCandidates(client, input, lock)).toEqual(unavailable)
  })
  it("proves every bounded coordinate while limiting returned accepted candidates to 64", async () => {
    const rows = Array.from({ length: 128 }, (_, i) => tuple(i))
    mocks.window.mockResolvedValueOnce({ status: "exact", page: page(rows) })
    mocks.source.mockImplementation(async (_client, owner) => {
      const row = rows.find(item => item.turnId === owner.turnId)!
      return { status: "proved", source: { ...row, semanticsVersion: scope.semanticsVersion, scopeKey } }
    })
    const result = await readCertifiedRootTaskHistoryCandidates(client, input, lock)
    expect(result).toEqual({ status: "exact", candidates: rows.slice(0, 64).map(candidate), rawRowCount: 128, work })
    expect(mocks.source).toHaveBeenCalledTimes(128)
    expect(mocks.hydrate).toHaveBeenCalledTimes(128)
  })
})
