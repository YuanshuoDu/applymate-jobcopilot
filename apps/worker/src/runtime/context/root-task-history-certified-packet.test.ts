import { beforeEach, describe, expect, it, vi } from "vitest"
import type pg from "pg"
import type { RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import type { ValidatedRootTaskHistoryOutcome } from "./root-task-history.js"
import type { RootTaskHistoryCandidate } from "./root-task-history-source-store.js"
import { projectRootTaskHistory } from "./root-task-history.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { readCertifiedRootTaskHistoryPacket } from "./root-task-history-certified-packet.js"

const mocks = vi.hoisted(() => ({ candidates: vi.fn(), fence: vi.fn(), certificate: vi.fn() }))
vi.mock("./root-task-history-certified-eligible-window.js", async original => ({
  ...await original<typeof import("./root-task-history-certified-eligible-window.js")>(),
  readCertifiedRootTaskHistoryCandidates: mocks.candidates,
}))
vi.mock("./root-task-history-fence.js", async original => ({
  ...await original<typeof import("./root-task-history-fence.js")>(), readRootTaskHistoryFence: mocks.fence,
}))
vi.mock("./root-task-history-eligible-coverage-certificate.js", () => ({ readRootTaskHistoryEligibleCoverageCertificate: mocks.certificate }))

const userId = "owner", sessionId = "session-current"
const client = { query: vi.fn() } as unknown as pg.PoolClient
const lock = { userId, xid8: "900" } as RootTaskHistoryChronologyLock
const fenceInput = { lease: { userId, sessionId, turnId: "turn-current", ownerId: "worker", leaseVersion: 1,
  leaseStartedAt: new Date("2026-01-01"), leaseExpiresAt: new Date("2026-01-02") }, rootTaskId: "root-current",
  rootAttemptCount: 1, stepId: "step-current", now: new Date("2026-01-01"), crossSessionRootTaskHistoryEnabled: true }
const authorization = { userId, sessionId, eventId: "auth", consentVersion: 1, consentEnabled: true, gateEnabledAtCapture: true }
const input = { fenceInput, authorization, historyReadAllowed: true }
const fence = { currentStartSequence: 4n, currentStartWitness: { eventId: "start-witness", xid8: "900" },
  objectiveDigest: "a".repeat(64), currentOrigin: JSON.stringify(["user", "none"]) }
const cert = { userId, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION,
  sourceGeneration: "7", producerRevision: "8", verifierRevision: "9" }
const candidate = (i: number) => ({ sessionId: `source-session-${i}`, turnId: `source-turn-${i}`, rootTaskId: `source-root-${i}`,
  terminalEventId: `terminal-${i}`, terminalSequence: BigInt(100 - i), terminalXid8: String(800 - i), terminalWitnessEventId: `witness-${i}` })
const candidates = [candidate(0), candidate(1)]
const node = { key: "private-key", templateId: "scout", goal: "private goal", successCriteria: ["private criterion"], dependsOn: [],
  taskId: "private-task", status: "failed", readiness: "terminal", resultSummary: "private result", failureReason: "private failure" } as const
const outcome = (source: RootTaskHistoryCandidate): ValidatedRootTaskHistoryOutcome => ({
  sourceTurnId: source.turnId, sourceRootTaskId: source.rootTaskId, terminalSequence: source.terminalSequence,
  terminalXid8: source.terminalXid8, terminalWitnessEventId: source.terminalWitnessEventId,
  sourceSessionDiffers: true, taskGraph: { revision: 1, nodes: [node] },
})
const loadOutcome = vi.fn<(source: RootTaskHistoryCandidate) => Promise<ValidatedRootTaskHistoryOutcome | undefined>>(async source => outcome(source))
const unavailable = { status: "unavailable" }
const work = { candidateSeekCount: 3, runContainmentSeekCount: 0, skippedCurrentSessionRuns: 0 }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.certificate.mockResolvedValue({ status: "exact", certificate: cert })
  mocks.fence.mockResolvedValue(fence)
  mocks.candidates.mockResolvedValue({ status: "exact", candidates, rawRowCount: 2, work })
  loadOutcome.mockImplementation(async source => outcome(source))
})

describe("private certified history packet", () => {
  it("uses the canonical packet codec on same-client sources without exposing private evidence", async () => {
    const result = await readCertifiedRootTaskHistoryPacket(client, input, lock, loadOutcome)
    const outcomes = candidates.map(outcome)
    expect(result).toEqual({ status: "exact", outcomes, packet: projectRootTaskHistory(outcomes, true) })
    expect(mocks.candidates).toHaveBeenCalledWith(client, input, lock)
    expect(client.query).not.toHaveBeenCalled()
    expect(loadOutcome.mock.calls.map(([source]) => source.turnId)).toEqual(candidates.map(source => source.turnId))
    expect(mocks.certificate).toHaveBeenCalledTimes(2)
    expect(mocks.fence).toHaveBeenCalledTimes(2)
    const packet = JSON.stringify(result.status === "exact" ? result.packet : null)
    expect(packet).not.toContain("private")
    expect(packet).not.toContain("source-turn")
  })
  it.each([
    ["not authorized", { ...input, historyReadAllowed: false }],
    ["different owner", { ...input, authorization: { ...authorization, userId: "other" } }],
    ["different session", { ...input, authorization: { ...authorization, sessionId: "other" } }],
    ["consent off", { ...input, authorization: { ...authorization, consentEnabled: false } }],
    ["not cross-session", { ...input, fenceInput: { ...fenceInput, crossSessionRootTaskHistoryEnabled: false } }],
  ])("fails closed for %s", async (_label, denied) => {
    expect(await readCertifiedRootTaskHistoryPacket(client, denied, lock, loadOutcome)).toEqual(unavailable)
    expect(loadOutcome).not.toHaveBeenCalled()
  })
  it("rejects unavailable candidates or certificate without graph reads", async () => {
    mocks.certificate.mockResolvedValueOnce(unavailable)
    expect(await readCertifiedRootTaskHistoryPacket(client, input, lock, loadOutcome)).toEqual(unavailable)
    mocks.candidates.mockResolvedValueOnce(unavailable)
    expect(await readCertifiedRootTaskHistoryPacket(client, input, lock, loadOutcome)).toEqual(unavailable)
    expect(loadOutcome).not.toHaveBeenCalled()
  })
  it.each(["userId", "semanticsVersion", "sourceGeneration", "producerRevision", "verifierRevision"] as const)("rejects changed certificate %s", async key => {
    mocks.certificate.mockResolvedValueOnce({ status: "exact", certificate: cert })
      .mockResolvedValueOnce({ status: "exact", certificate: { ...cert, [key]: key === "semanticsVersion" ? 99 : "changed" } })
    expect(await readCertifiedRootTaskHistoryPacket(client, input, lock, loadOutcome)).toEqual(unavailable)
  })
  it.each(["eventId", "xid8"] as const)("rejects changed start %s", async key => {
    mocks.fence.mockResolvedValueOnce(fence).mockResolvedValueOnce({ ...fence, currentStartWitness: { ...fence.currentStartWitness, [key]: "changed" } })
    expect(await readCertifiedRootTaskHistoryPacket(client, input, lock, loadOutcome)).toEqual(unavailable)
  })
  it("rejects busy, bad graph and thrown database work without returning partial data", async () => {
    loadOutcome.mockResolvedValueOnce(undefined)
    expect(await readCertifiedRootTaskHistoryPacket(client, input, lock, loadOutcome)).toEqual(unavailable)
    loadOutcome.mockRejectedValueOnce(new Error("db failure"))
    expect(await readCertifiedRootTaskHistoryPacket(client, input, lock, loadOutcome)).toEqual(unavailable)
    loadOutcome.mockResolvedValueOnce({ ...outcome(candidates[0]!), taskGraph: { revision: -1, nodes: [node] } })
    expect(await readCertifiedRootTaskHistoryPacket(client, input, lock, loadOutcome)).toEqual(unavailable)
  })
  it.each(["sourceTurnId", "sourceRootTaskId", "terminalSequence", "terminalXid8", "terminalWitnessEventId", "sourceSessionDiffers"] as const)("rejects mismatched graph outcome %s", async field => {
    loadOutcome.mockResolvedValueOnce({ ...outcome(candidates[0]!), [field]: field === "sourceSessionDiffers" ? false : field === "terminalSequence" ? 1n : "wrong" })
    expect(await readCertifiedRootTaskHistoryPacket(client, input, lock, loadOutcome)).toEqual(unavailable)
  })
  it("rejects missing start or final certificate", async () => {
    mocks.fence.mockResolvedValueOnce({ ...fence, currentStartWitness: undefined })
    expect(await readCertifiedRootTaskHistoryPacket(client, input, lock, loadOutcome)).toEqual(unavailable)
    mocks.certificate.mockResolvedValueOnce({ status: "exact", certificate: cert }).mockResolvedValueOnce(unavailable)
    expect(await readCertifiedRootTaskHistoryPacket(client, input, lock, loadOutcome)).toEqual(unavailable)
  })
  it("keeps the existing graph load cap and packet rank", async () => {
    const rows = Array.from({ length: 10 }, (_, i) => candidate(i))
    mocks.candidates.mockResolvedValueOnce({ status: "exact", candidates: rows, rawRowCount: 10, work })
    const result = await readCertifiedRootTaskHistoryPacket(client, input, lock, loadOutcome)
    expect(loadOutcome).toHaveBeenCalledTimes(8)
    expect(result).toEqual({ status: "exact", outcomes: rows.slice(0, 8).map(outcome), packet: projectRootTaskHistory(rows.slice(0, 8).map(outcome), true) })
  })
  it("accepts an empty certified window without fabricating a packet", async () => {
    mocks.candidates.mockResolvedValueOnce({ status: "exact", candidates: [], rawRowCount: 0, work })
    expect(await readCertifiedRootTaskHistoryPacket(client, input, lock, loadOutcome)).toEqual({ status: "exact", outcomes: [], packet: null })
    expect(loadOutcome).not.toHaveBeenCalled()
  })
})
