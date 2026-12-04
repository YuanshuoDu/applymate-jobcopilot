import { beforeEach, describe, expect, it, vi } from "vitest"
import type pg from "pg"
import type { RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { readCertifiedRootTaskHistoryEligibleWindow } from "./root-task-history-certified-eligible-window.js"

const mocks = vi.hoisted(() => ({ fence: vi.fn(), certificate: vi.fn(), window: vi.fn(), certifiedWindow: vi.fn(), chronology: vi.fn(), steer: vi.fn() }))
vi.mock("./root-task-history-fence.js", async importOriginal => ({
  ...await importOriginal<typeof import("./root-task-history-fence.js")>(), readRootTaskHistoryFence: mocks.fence,
}))
vi.mock("./root-task-history-steer-evidence.js", () => ({ readRootTaskHistorySteerEvidence: mocks.steer }))
vi.mock("./root-task-history-eligible-coverage-certificate.js", () => ({ readRootTaskHistoryEligibleCoverageCertificate: mocks.certificate }))
vi.mock("./root-task-history-chronology-witness.js", async importOriginal => ({
  ...await importOriginal<typeof import("./root-task-history-chronology-witness.js")>(), assertRootTaskHistoryChronologyTransaction: mocks.chronology,
}))
vi.mock("./root-task-history-eligible-window.js", async importOriginal => ({
  ...await importOriginal<typeof import("./root-task-history-eligible-window.js")>(), readRootTaskHistoryEligibleWindow: mocks.window,
  readRootTaskHistoryEligibleCertifiedWindow: mocks.certifiedWindow,
}))
const userId = "user-a", sessionId = "session-current"
const lock = { userId, xid8: "900" } as RootTaskHistoryChronologyLock
const fenceInput = { lease: { userId, sessionId, turnId: "turn-current", ownerId: "worker", leaseVersion: 1,
  leaseStartedAt: new Date("2026-01-01"), leaseExpiresAt: new Date("2026-01-02") }, rootTaskId: "root-current",
  rootAttemptCount: 1, stepId: "step-current", now: new Date("2026-01-01"), crossSessionRootTaskHistoryEnabled: true }
const authorization = { userId, sessionId, eventId: "auth", consentVersion: 3, consentEnabled: true, gateEnabledAtCapture: true }
const input = { fenceInput, authorization, historyReadAllowed: true }
const fence = { currentStartSequence: 4n, currentStartWitness: { eventId: "start-witness", xid8: "300" },
  objectiveDigest: "a".repeat(64), currentOrigin: JSON.stringify(["user", "none"]) }
const cert = { userId, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION,
  sourceGeneration: "7", producerRevision: "8", verifierRevision: "9" }
const rows = [{ userId, sourceGeneration: "7", sessionId: "old-session", turnId: "old-turn", rootTaskId: "old-root",
  terminalEventId: "terminal", witnessEventId: "witness", xid8: "200" },
  { userId, sourceGeneration: "7", sessionId: "other-session", turnId: "older-turn", rootTaskId: "older-root",
    terminalEventId: "older-terminal", witnessEventId: "older-witness", xid8: "150" }]
const page = { rows, rawRowCount: 2, cursor: null, work: { candidateSeekCount: 2, runContainmentSeekCount: 0, skippedCurrentSessionRuns: 0 } }
const unavailable = { status: "unavailable" }
const query = vi.fn()
const client = { query } as unknown as pg.PoolClient

beforeEach(() => {
  vi.clearAllMocks()
  query.mockResolvedValue({ rows: [{ userId }], rowCount: 1 })
  mocks.chronology.mockResolvedValue(undefined)
  mocks.fence.mockResolvedValue(fence)
  mocks.steer.mockResolvedValue({ kind: "no_accepted_steer" })
  mocks.certificate.mockResolvedValue({ status: "exact", certificate: cert })
  mocks.certifiedWindow.mockResolvedValue({ status: "exact", certificate: cert, window: page })
})

describe("private certified eligible history window", () => {
  it("revalidates the certificate after a bounded window on the same client and returns its ordered coordinates", async () => {
    const result = await readCertifiedRootTaskHistoryEligibleWindow(client, input, lock)
    expect(result).toEqual({ status: "exact", page })
    expect(mocks.fence).toHaveBeenCalledWith(client, fenceInput)
    expect(mocks.certificate).toHaveBeenCalledTimes(2)
    expect(mocks.certificate).toHaveBeenNthCalledWith(1, client, { userId, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }, lock)
    expect(mocks.certifiedWindow).toHaveBeenCalledWith(client, { userId, currentSessionId: sessionId,
      currentStartXid8: "300", objectiveDigest: fence.objectiveDigest, canonicalOrigin: fence.currentOrigin,
      scheduledCriteria: null, scopeKey: expect.stringMatching(/^[a-f0-9]{64}$/) }, lock)
    expect(mocks.window).not.toHaveBeenCalled()
    expect(mocks.certificate.mock.invocationCallOrder[0]).toBeLessThan(mocks.certifiedWindow.mock.invocationCallOrder[0]!)
    expect(mocks.certifiedWindow.mock.invocationCallOrder[0]).toBeLessThan(mocks.certificate.mock.invocationCallOrder[1]!)
  })
  it.each([
    ["disabled", { ...input, historyReadAllowed: false }],
    ["foreign owner", { ...input, authorization: { ...authorization, userId: "foreign" } }],
    ["foreign session", { ...input, authorization: { ...authorization, sessionId: "foreign" } }],
    ["consent off", { ...input, authorization: { ...authorization, consentEnabled: false } }],
  ])("fails closed before reading the window for %s", async (_label, bad) => {
    expect(await readCertifiedRootTaskHistoryEligibleWindow(client, bad, lock)).toEqual(unavailable)
    expect(mocks.window).not.toHaveBeenCalled()
    expect(mocks.certifiedWindow).not.toHaveBeenCalled()
  })
  it.each(["accepted_steer", "unsafe"])("does not seek when steering evidence is %s", async kind => {
    mocks.steer.mockResolvedValueOnce({ kind })
    expect(await readCertifiedRootTaskHistoryEligibleWindow(client, input, lock)).toEqual(unavailable)
    expect(mocks.window).not.toHaveBeenCalled()
    expect(mocks.certifiedWindow).not.toHaveBeenCalled()
    expect(mocks.certificate).not.toHaveBeenCalled()
  })
  it("rejects wrong tenant and a chronology lock for another client or owner", async () => {
    query.mockResolvedValueOnce({ rows: [{ userId: "foreign" }], rowCount: 1 })
    expect(await readCertifiedRootTaskHistoryEligibleWindow(client, input, lock)).toEqual(unavailable)
    mocks.chronology.mockRejectedValueOnce(new Error("wrong transaction"))
    expect(await readCertifiedRootTaskHistoryEligibleWindow(client, input, lock)).toEqual(unavailable)
    expect(mocks.window).not.toHaveBeenCalled()
    expect(mocks.certifiedWindow).not.toHaveBeenCalled()
  })
  it.each([undefined, { ...fence, currentStartWitness: undefined }, { ...fence, currentOrigin: undefined },
    { ...fence, objectiveDigest: "invalid" }])("rejects missing or invalid fenced start/scope", async candidate => {
    mocks.fence.mockResolvedValueOnce(candidate)
    expect(await readCertifiedRootTaskHistoryEligibleWindow(client, input, lock)).toEqual(unavailable)
    expect(mocks.window).not.toHaveBeenCalled()
    expect(mocks.certifiedWindow).not.toHaveBeenCalled()
  })
  it("rejects missing first certificate without seeking", async () => {
    mocks.certificate.mockResolvedValueOnce(unavailable)
    expect(await readCertifiedRootTaskHistoryEligibleWindow(client, input, lock)).toEqual(unavailable)
    expect(mocks.window).not.toHaveBeenCalled()
    expect(mocks.certifiedWindow).not.toHaveBeenCalled()
  })
  it.each(["userId", "semanticsVersion", "sourceGeneration", "producerRevision", "verifierRevision"] as const)("rejects a changed certificate %s", async key => {
    mocks.certificate.mockResolvedValueOnce({ status: "exact", certificate: cert })
      .mockResolvedValueOnce({ status: "exact", certificate: { ...cert, [key]: key === "semanticsVersion" ? 99 : "changed" } })
    expect(await readCertifiedRootTaskHistoryEligibleWindow(client, input, lock)).toEqual(unavailable)
  })
  it("does not return partial rows when the bounded reader throws or final certificate disappears", async () => {
    mocks.certifiedWindow.mockRejectedValueOnce(new Error("unverified run"))
    expect(await readCertifiedRootTaskHistoryEligibleWindow(client, input, lock)).toEqual(unavailable)
    mocks.certificate.mockResolvedValueOnce({ status: "exact", certificate: cert }).mockResolvedValueOnce(unavailable)
    expect(await readCertifiedRootTaskHistoryEligibleWindow(client, input, lock)).toEqual(unavailable)
    expect(mocks.window).not.toHaveBeenCalled()
  })
  it("rejects an unavailable certified read without legacy fallback", async () => {
    mocks.certifiedWindow.mockResolvedValueOnce(unavailable)
    expect(await readCertifiedRootTaskHistoryEligibleWindow(client, input, lock)).toEqual(unavailable)
    expect(mocks.window).not.toHaveBeenCalled()
  })
  it.each(["userId", "semanticsVersion", "sourceGeneration", "producerRevision", "verifierRevision"] as const)(
    "rejects certified window proof drift in %s", async key => {
      mocks.certifiedWindow.mockResolvedValueOnce({ status: "exact", window: page,
        certificate: { ...cert, [key]: key === "semanticsVersion" ? 99 : "changed" } })
      expect(await readCertifiedRootTaskHistoryEligibleWindow(client, input, lock)).toEqual(unavailable)
      expect(mocks.window).not.toHaveBeenCalled()
    },
  )
})
