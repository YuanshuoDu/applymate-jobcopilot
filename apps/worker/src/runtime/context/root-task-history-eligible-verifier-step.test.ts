import type pg from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import type { RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import type { RootTaskHistoryEligibleVerifierCheckpoint } from "./root-task-history-eligible-verifier-checkpoint.js"
import { RootTaskHistoryCandidateVerificationError } from "./root-task-history-eligible-verifier-run-membership.js"
import { RootTaskHistoryRunVerificationIntegrityError } from "./root-task-history-eligible-verifier-run-page.js"
import type { RootTaskHistoryEligibleVerifierProgress } from "./root-task-history-eligible-verifier-cursor.js"
import { runRootTaskHistoryEligibleVerifierStep } from "./root-task-history-eligible-verifier-step.js"

const mocks = vi.hoisted(() => ({
  assert: vi.fn(), begin: vi.fn(), save: vi.fn(), sessions: vi.fn(), raw: vi.fn(), candidate: vi.fn(), run: vi.fn(),
}))
vi.mock("./root-task-history-chronology-witness.js", async importOriginal => ({
  ...await importOriginal<typeof import("./root-task-history-chronology-witness.js")>(),
  assertRootTaskHistoryChronologyTransaction: mocks.assert,
}))
vi.mock("./root-task-history-eligible-verifier-checkpoint.js", () => ({
  beginOrResumeRootTaskHistoryEligibleVerifierCheckpoint: mocks.begin,
  compareAndSetRootTaskHistoryEligibleVerifierCheckpoint: mocks.save,
}))
vi.mock("./root-task-history-eligible-session-page.js", () => ({
  readRootTaskHistoryEligibleSessionPage: mocks.sessions, ROOT_TASK_HISTORY_ELIGIBLE_SESSION_PAGE_SIZE: 64,
}))
vi.mock("./root-task-history-eligible-verifier-raw-page.js", () => ({ verifyRootTaskHistoryEligibleVerifierRawPage: mocks.raw }))
vi.mock("./root-task-history-eligible-verifier-candidate-page.js", () => ({ verifyRootTaskHistoryEligibleCandidatePage: mocks.candidate }))
vi.mock("./root-task-history-eligible-verifier-run-page.js", async importOriginal => ({
  ...await importOriginal<typeof import("./root-task-history-eligible-verifier-run-page.js")>(),
  verifyRootTaskHistoryEligibleRunPage: mocks.run,
}))

const userId = "owner-1", semanticsVersion = OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, sourceGeneration = "9"
const lock = { userId, xid8: "900" } as RootTaskHistoryChronologyLock
const scope = { userId, semanticsVersion, sourceGeneration }
const turnCreatedAt = "2026-12-01T10:00:00.001Z"
const candidatePageCursor = { ...scope, scopeKey: "a".repeat(64), xid8: "18446744073709551614",
  turnId: "turn-z", terminalEventId: "event-z", witnessEventId: "witness-z" }
const candidateBeforeCursor = { scopeKey: "9".repeat(64), xid8: "1", turnId: "turn-a",
  terminalEventId: "event-a", witnessEventId: "witness-a" }
const runPageCursor = { ...candidatePageCursor, sessionId: "session-a" }
const runError = new RootTaskHistoryRunVerificationIntegrityError()
let state: RootTaskHistoryEligibleVerifierCheckpoint
let calls: string[]
let client: Pick<pg.PoolClient, "query">

function initial(phase: RootTaskHistoryEligibleVerifierProgress["phase"] = "raw_to_candidate",
  rawCursor: RootTaskHistoryEligibleVerifierProgress["rawCursor"] = null): RootTaskHistoryEligibleVerifierCheckpoint {
  return { ...scope, producerRevision: "5", revision: "1", phase, rawCursor, candidateCursor: null, runCursor: null }
}
function database() {
  calls = []
  const query = vi.fn(async (sql: string) => { calls.push(sql); return { rows: [], rowCount: 0 } })
  client = { query } as unknown as Pick<pg.PoolClient, "query">
}
function sessionPage(sessions: string[]) {
  const done = sessions.length < 64, last = sessions.at(-1)
  return { sessions, generation: sourceGeneration, done,
    nextCursor: done || !last ? null : { userId, semanticsVersion, generation: sourceGeneration, sessionId: last } }
}
function setCheckpoint(next: RootTaskHistoryEligibleVerifierCheckpoint) {
  state = next
  mocks.begin.mockImplementation(async () => ({ status: "exact", replayed: true, checkpoint: state }))
  mocks.save.mockImplementation(async (_client, _owner, expected, progress) => {
    if (expected.revision !== state.revision) throw Object.assign(new Error("persistence_conflict"), { code: "persistence_conflict" })
    state = { ...state, ...progress, revision: (BigInt(state.revision) + 1n).toString() }
    return { status: "exact", replayed: false, checkpoint: state }
  })
}

describe("one-page durable history verifier coordinator", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    database()
    setCheckpoint(initial())
    mocks.assert.mockResolvedValue(undefined)
    mocks.sessions.mockResolvedValue(sessionPage(["session-a"]))
    mocks.raw.mockResolvedValue({ status: "verified", nextCursor: null, counts: { scanned: 1, matched: 0, ineligible: 1 } })
    mocks.candidate.mockResolvedValue({ verifiedCount: 0, hasMore: false, nextCursor: null })
    mocks.run.mockResolvedValue({ verifiedCount: 0, hasMore: false, nextCursor: null })
  })

  it("returns unavailable before page access until C7 has exact exhausted authority", async () => {
    mocks.begin.mockResolvedValueOnce({ status: "unavailable" })
    await expect(runRootTaskHistoryEligibleVerifierStep(client, userId, lock)).resolves.toEqual({ status: "unavailable" })
    expect(mocks.sessions).not.toHaveBeenCalled()
    expect(mocks.raw).not.toHaveBeenCalled()
    expect(mocks.save).not.toHaveBeenCalled()
    expect(calls).toEqual(["SAVEPOINT root_history_eligible_verifier_step", "RELEASE SAVEPOINT root_history_eligible_verifier_step"])
  })

  it("resumes one exact raw Turn page and advances only its stored cursor", async () => {
    setCheckpoint(initial("raw_to_candidate", { lastSessionId: null, activeSessionId: "session-a",
      activeTurnCreatedAt: turnCreatedAt, activeTurnId: "turn-63" }))
    mocks.raw.mockResolvedValueOnce({ status: "verified", nextCursor: {
      userId, sessionId: "session-a", createdAt: "2026-12-01T10:00:00.002Z", turnId: "turn-64",
    }, counts: { scanned: 64, matched: 60, ineligible: 4 } })
    await expect(runRootTaskHistoryEligibleVerifierStep(client, userId, lock)).resolves.toMatchObject({
      status: "advanced", phase: "raw_to_candidate", verifiedCount: 64,
    })
    expect(mocks.sessions).not.toHaveBeenCalled()
    expect(mocks.raw).toHaveBeenCalledWith(client, { userId, sessionId: "session-a", sourceGeneration, limit: 64,
      after: { userId, sessionId: "session-a", createdAt: turnCreatedAt, turnId: "turn-63" } }, lock, semanticsVersion)
    expect(state.rawCursor).toEqual({ lastSessionId: null, activeSessionId: "session-a",
      activeTurnCreatedAt: "2026-12-01T10:00:00.002Z", activeTurnId: "turn-64" })
  })

  it("uses the C7 owner Session keyset, retires a short raw page, and advances a generation-bound candidate cursor", async () => {
    setCheckpoint(initial("raw_to_candidate", { lastSessionId: "session-0", activeSessionId: null,
      activeTurnCreatedAt: null, activeTurnId: null }))
    await expect(runRootTaskHistoryEligibleVerifierStep(client, userId, lock)).resolves.toMatchObject({
      status: "advanced", phase: "raw_to_candidate", verifiedCount: 1,
    })
    expect(mocks.sessions).toHaveBeenCalledWith(client, { userId, semanticsVersion,
      after: { userId, semanticsVersion, generation: sourceGeneration, sessionId: "session-0" } }, lock)
    expect(state.rawCursor).toEqual({ lastSessionId: "session-a", activeSessionId: null,
      activeTurnCreatedAt: null, activeTurnId: null })

    setCheckpoint({ ...initial("candidate_to_source", state.rawCursor), candidateCursor: candidateBeforeCursor })
    mocks.candidate.mockResolvedValueOnce({ verifiedCount: 64, hasMore: true, nextCursor: candidatePageCursor })
    await expect(runRootTaskHistoryEligibleVerifierStep(client, userId, lock)).resolves.toMatchObject({
      status: "advanced", phase: "candidate_to_source", verifiedCount: 64,
    })
    expect(mocks.candidate).toHaveBeenCalledWith(client, { ...scope, after: { ...scope, ...candidateBeforeCursor } }, lock)
    expect(state.candidateCursor).toEqual({ scopeKey: candidatePageCursor.scopeKey, xid8: candidatePageCursor.xid8,
      turnId: candidatePageCursor.turnId, terminalEventId: candidatePageCursor.terminalEventId,
      witnessEventId: candidatePageCursor.witnessEventId })
  })

  it("uses a real empty Session seek as the raw-phase exhaustion witness", async () => {
    mocks.sessions.mockResolvedValueOnce(sessionPage([]))
    await expect(runRootTaskHistoryEligibleVerifierStep(client, userId, lock)).resolves.toEqual({
      status: "phase_advanced", phase: "candidate_to_source", verifiedCount: 0,
    })
    expect(mocks.raw).not.toHaveBeenCalled()
    expect(state.phase).toBe("candidate_to_source")
    expect(state.rawCursor).toBeNull()
  })

  it("advances candidate then run phases and exposes only the exhausted marker", async () => {
    setCheckpoint(initial("candidate_to_source", { lastSessionId: "session-z", activeSessionId: null,
      activeTurnCreatedAt: null, activeTurnId: null }))
    mocks.candidate.mockResolvedValueOnce({ verifiedCount: 3, hasMore: false, nextCursor: null })
    await expect(runRootTaskHistoryEligibleVerifierStep(client, userId, lock)).resolves.toMatchObject({
      status: "phase_advanced", phase: "run_integrity", verifiedCount: 3,
    })
    expect(mocks.run).not.toHaveBeenCalled()

    setCheckpoint({ ...state, phase: "run_integrity", runCursor: {
      scopeKey: "a".repeat(64), sessionId: "session-a", newestXid8: "9007199254740993",
      newestTurnId: "turn-a", newestTerminalEventId: "event-a", newestWitnessEventId: "witness-a",
    } })
    mocks.run.mockResolvedValueOnce({ verifiedCount: 0, hasMore: false, nextCursor: null })
    const result = await runRootTaskHistoryEligibleVerifierStep(client, userId, lock)
    expect(result).toEqual({ status: "scans_exhausted", phase: "scans_exhausted", verifiedCount: 0 })
    expect(result).not.toHaveProperty("ready")
    expect(mocks.run).toHaveBeenCalledWith(client, { ...scope, after: {
      ...runPageCursor, xid8: "9007199254740993", turnId: "turn-a", terminalEventId: "event-a", witnessEventId: "witness-a",
    } }, lock)
  })

  it("rolls back incompatible raw evidence without checkpoint advancement", async () => {
    mocks.raw.mockResolvedValueOnce({ status: "incompatible", reason: "candidate_missing" })
    await expect(runRootTaskHistoryEligibleVerifierStep(client, userId, lock)).resolves.toEqual({
      status: "incompatible", phase: "raw_to_candidate", reason: "candidate_missing",
    })
    expect(mocks.save).not.toHaveBeenCalled()
    expect(calls).toEqual(["SAVEPOINT root_history_eligible_verifier_step", "ROLLBACK TO SAVEPOINT root_history_eligible_verifier_step",
      "RELEASE SAVEPOINT root_history_eligible_verifier_step"])
  })

  it("rolls back and propagates integrity and transient run errors without retrying", async () => {
    setCheckpoint(initial("run_integrity", { lastSessionId: "session-z", activeSessionId: null,
      activeTurnCreatedAt: null, activeTurnId: null }))
    mocks.run.mockRejectedValueOnce(runError)
    await expect(runRootTaskHistoryEligibleVerifierStep(client, userId, lock)).rejects.toBeInstanceOf(RootTaskHistoryRunVerificationIntegrityError)
    expect(mocks.run).toHaveBeenCalledTimes(1)
    expect(mocks.save).not.toHaveBeenCalled()
    expect(calls.at(-2)).toBe("ROLLBACK TO SAVEPOINT root_history_eligible_verifier_step")

    calls = []
    mocks.run.mockReset()
    const transient = Object.assign(new Error("root_task_history_run_verification_sql_transient"), { code: "40001" })
    mocks.run.mockRejectedValueOnce(transient)
    await expect(runRootTaskHistoryEligibleVerifierStep(client, userId, lock)).rejects.toBe(transient)
    expect(mocks.run).toHaveBeenCalledTimes(1)
    expect(mocks.save).not.toHaveBeenCalled()
    expect(calls.at(-2)).toBe("ROLLBACK TO SAVEPOINT root_history_eligible_verifier_step")
  })

  it("does not retry or hide candidate verification failures", async () => {
    setCheckpoint(initial("candidate_to_source", { lastSessionId: "session-z", activeSessionId: null,
      activeTurnCreatedAt: null, activeTurnId: null }))
    const failure = new RootTaskHistoryCandidateVerificationError("interval_discontinuity")
    mocks.candidate.mockRejectedValueOnce(failure)
    await expect(runRootTaskHistoryEligibleVerifierStep(client, userId, lock)).rejects.toBe(failure)
    expect(mocks.candidate).toHaveBeenCalledTimes(1)
    expect(mocks.save).not.toHaveBeenCalled()
    expect(calls.at(-2)).toBe("ROLLBACK TO SAVEPOINT root_history_eligible_verifier_step")
  })
})
