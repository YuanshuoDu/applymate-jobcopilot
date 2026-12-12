import type pg from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { assertRootTaskHistoryChronologyTransaction, type RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import { beginOrResumeRootTaskHistoryEligibleCoverageCheckpoint, compareAndSetRootTaskHistoryEligibleCoverageCheckpoint,
  type RootTaskHistoryEligibleCoverageCheckpoint } from "./root-task-history-eligible-coverage-checkpoint.js"
import { readRootTaskHistoryEligibleSessionPage } from "./root-task-history-eligible-session-page.js"
import { readOwnedRootTaskHistoryChronologyTurnPage } from "./root-task-history-chronology-locator-backfill.js"
import { backfillRootTaskHistoryEligibleWindowPage } from "./root-task-history-eligible-window-backfill.js"
import { runRootTaskHistoryEligibleCoverageStep } from "./root-task-history-eligible-coverage-step.js"

vi.mock("./root-task-history-chronology-witness.js", () => ({ assertRootTaskHistoryChronologyTransaction: vi.fn() }))
vi.mock("./root-task-history-eligible-coverage-checkpoint.js", () => ({
  beginOrResumeRootTaskHistoryEligibleCoverageCheckpoint: vi.fn(), compareAndSetRootTaskHistoryEligibleCoverageCheckpoint: vi.fn(),
}))
vi.mock("./root-task-history-eligible-session-page.js", () => ({
  readRootTaskHistoryEligibleSessionPage: vi.fn(), ROOT_TASK_HISTORY_ELIGIBLE_SESSION_PAGE_SIZE: 64,
}))
vi.mock("./root-task-history-chronology-locator-backfill.js", () => ({ readOwnedRootTaskHistoryChronologyTurnPage: vi.fn() }))
vi.mock("./root-task-history-eligible-window-backfill.js", () => ({ backfillRootTaskHistoryEligibleWindowPage: vi.fn() }))

const userId = "owner-1", semanticsVersion = OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, sourceGeneration = "9"
const lock = { userId, xid8: "900" } as RootTaskHistoryChronologyLock
const createdAt = "2026-12-01T10:00:00.000Z"
const initial = (): RootTaskHistoryEligibleCoverageCheckpoint => ({ userId, semanticsVersion, sourceGeneration, revision: "1",
  phase: "session_scan", lastExhaustedSessionId: null, activeSession: null })
let state: RootTaskHistoryEligibleCoverageCheckpoint
let writes = 0
let query: ReturnType<typeof vi.fn>

function client() {
  const snapshots: Array<{ state: RootTaskHistoryEligibleCoverageCheckpoint; writes: number }> = []
  query = vi.fn(async (sql: string) => {
    if (sql === "SAVEPOINT root_task_history_eligible_coverage_step") snapshots.push({ state: structuredClone(state), writes })
    else if (sql === "ROLLBACK TO SAVEPOINT root_task_history_eligible_coverage_step") {
      const saved = snapshots.at(-1)
      if (saved) { state = saved.state; writes = saved.writes }
    } else if (sql === "RELEASE SAVEPOINT root_task_history_eligible_coverage_step") snapshots.pop()
    else if (sql === "INSERT candidate witness") writes++
    return { rows: [], rowCount: 0 }
  })
  return { query, client: { query } as unknown as Pick<pg.PoolClient, "query"> }
}
function sessionPage(sessionIds: string[], _afterSession?: string) {
  const done = sessionIds.length < 64
  const last = sessionIds.at(-1)
  return { sessions: sessionIds, generation: sourceGeneration, done,
    nextCursor: done || !last ? null : { userId, semanticsVersion, generation: sourceGeneration, sessionId: last } }
}
function turnPage(sessionId: string, turnIds: string[]) {
  const rows = turnIds.map(turnId => ({ turnId, status: "failed", rootTaskId: `root-${turnId}`, hasLocator: true, createdAt }))
  const last = rows.at(-1)
  return { rows, nextCursor: rows.length < 64 || !last ? null : { userId, sessionId, createdAt: last.createdAt, turnId: last.turnId } }
}
function counts(scanned: number, cursor: ReturnType<typeof turnPage>["nextCursor"]) {
  return { scanned, inserted: 0, exact: 0, ineligible: scanned, nextCursor: cursor }
}

describe("private eligible history coverage step", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    state = initial()
    writes = 0
    vi.mocked(assertRootTaskHistoryChronologyTransaction).mockResolvedValue(undefined)
    vi.mocked(beginOrResumeRootTaskHistoryEligibleCoverageCheckpoint).mockImplementation(async () => ({ status: "exact", replayed: true, checkpoint: state }))
    vi.mocked(compareAndSetRootTaskHistoryEligibleCoverageCheckpoint).mockImplementation(async (_client, input) => {
      if (input.expected?.revision !== state.revision || input.sourceGeneration !== state.sourceGeneration) {
        throw Object.assign(new Error("persistence_conflict"), { code: "persistence_conflict" })
      }
      state = { userId: input.userId, semanticsVersion: input.semanticsVersion, sourceGeneration: input.sourceGeneration,
        revision: (BigInt(state.revision) + 1n).toString(), ...input.next }
      return { status: "exact", replayed: false, checkpoint: state }
    })
  })

  it("resumes two Sessions across bounded Turn pages and proves the final empty Session seek", async () => {
    const db = client()
    const fullIds = Array.from({ length: 64 }, (_, index) => `turn-${String(index + 1).padStart(2, "0")}`)
    vi.mocked(readRootTaskHistoryEligibleSessionPage).mockResolvedValueOnce(sessionPage(["session-a", "session-b"]))
      .mockResolvedValueOnce(sessionPage(["session-b"], "session-a"))
      .mockResolvedValueOnce(sessionPage([], "session-b"))
    vi.mocked(readOwnedRootTaskHistoryChronologyTurnPage).mockResolvedValueOnce(turnPage("session-a", fullIds))
      .mockResolvedValueOnce(turnPage("session-a", ["turn-65"]))
      .mockResolvedValueOnce(turnPage("session-b", ["turn-1"]))
    vi.mocked(backfillRootTaskHistoryEligibleWindowPage).mockImplementation(async (sameClient, _input) => {
      await sameClient.query("INSERT candidate witness")
      const result = vi.mocked(readOwnedRootTaskHistoryChronologyTurnPage).mock.results.at(-1)?.value
      if (!result) throw new Error("missing_test_prefix")
      const page = await result
      return counts(page.rows.length, page.nextCursor)
    })

    await expect(runRootTaskHistoryEligibleCoverageStep(db.client, userId, lock)).resolves.toEqual({
      status: "advanced", scanned: 64, inserted: 0, exact: 0, ineligible: 64,
    })
    expect(state).toMatchObject({ revision: "2", lastExhaustedSessionId: null,
      activeSession: { sessionId: "session-a", lastTurnKey: { turnId: "turn-64" } } })
    const firstCandidateInput = vi.mocked(backfillRootTaskHistoryEligibleWindowPage).mock.calls[0]?.[1]
    const firstPrefixInput = vi.mocked(readOwnedRootTaskHistoryChronologyTurnPage).mock.calls[0]?.[1]
    expect(firstCandidateInput).toBe(firstPrefixInput)
    expect(Object.isFrozen(firstCandidateInput)).toBe(true)
    expect(firstCandidateInput).toMatchObject({ userId, sessionId: "session-a", limit: 64, sourceGeneration })

    await expect(runRootTaskHistoryEligibleCoverageStep(db.client, userId, lock)).resolves.toMatchObject({ status: "advanced", scanned: 1 })
    expect(state).toMatchObject({ revision: "3", lastExhaustedSessionId: "session-a", activeSession: null })
    await expect(runRootTaskHistoryEligibleCoverageStep(db.client, userId, lock)).resolves.toMatchObject({ status: "advanced", scanned: 1 })
    expect(state).toMatchObject({ revision: "4", lastExhaustedSessionId: "session-b", activeSession: null })
    await expect(runRootTaskHistoryEligibleCoverageStep(db.client, userId, lock)).resolves.toEqual({
      status: "raw_scan_exhausted", scanned: 0, inserted: 0, exact: 0, ineligible: 0,
    })
    expect(state).toMatchObject({ revision: "5", phase: "raw_scan_exhausted" })
    await expect(runRootTaskHistoryEligibleCoverageStep(db.client, userId, lock)).resolves.toMatchObject({ status: "already_exhausted" })
    expect(readRootTaskHistoryEligibleSessionPage).toHaveBeenNthCalledWith(2, db.client,
      { userId, semanticsVersion, after: { userId, semanticsVersion, generation: sourceGeneration, sessionId: "session-a" } }, lock)
    expect(readRootTaskHistoryEligibleSessionPage).toHaveBeenNthCalledWith(3, db.client,
      { userId, semanticsVersion, after: { userId, semanticsVersion, generation: sourceGeneration, sessionId: "session-b" } }, lock)
    expect(assertRootTaskHistoryChronologyTransaction).toHaveBeenCalledWith(db.client, userId, lock)
  })

  it("rolls back candidate writes and checkpoint changes on page disagreement", async () => {
    const db = client()
    vi.mocked(readRootTaskHistoryEligibleSessionPage).mockResolvedValueOnce(sessionPage(["session-a"]))
    vi.mocked(readOwnedRootTaskHistoryChronologyTurnPage).mockResolvedValueOnce(turnPage("session-a", ["turn-a", "turn-b"]))
    vi.mocked(backfillRootTaskHistoryEligibleWindowPage).mockImplementation(async sameClient => {
      await sameClient.query("INSERT candidate witness")
      return counts(1, null)
    })
    await expect(runRootTaskHistoryEligibleCoverageStep(db.client, userId, lock)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(state).toEqual(initial())
    expect(writes).toBe(0)
    expect(query.mock.calls.map(([sql]) => sql)).toContain("ROLLBACK TO SAVEPOINT root_task_history_eligible_coverage_step")
    expect(compareAndSetRootTaskHistoryEligibleCoverageCheckpoint).not.toHaveBeenCalled()
  })

  it("requires the empty follow-up after a full Turn page before exhausting that Session", async () => {
    const db = client()
    const fullIds = Array.from({ length: 64 }, (_, index) => `turn-${String(index + 1).padStart(2, "0")}`)
    vi.mocked(readRootTaskHistoryEligibleSessionPage).mockResolvedValueOnce(sessionPage(["session-a"]))
    vi.mocked(readOwnedRootTaskHistoryChronologyTurnPage).mockResolvedValueOnce(turnPage("session-a", fullIds))
      .mockResolvedValueOnce(turnPage("session-a", []))
    vi.mocked(backfillRootTaskHistoryEligibleWindowPage).mockImplementation(async (_client, input) =>
      counts(input.after ? 0 : 64, input.after ? null : turnPage("session-a", fullIds).nextCursor))
    await runRootTaskHistoryEligibleCoverageStep(db.client, userId, lock)
    expect(state.activeSession?.lastTurnKey?.turnId).toBe("turn-64")
    await expect(runRootTaskHistoryEligibleCoverageStep(db.client, userId, lock)).resolves.toMatchObject({ status: "advanced", scanned: 0 })
    expect(state).toMatchObject({ lastExhaustedSessionId: "session-a", activeSession: null })
    expect(readRootTaskHistoryEligibleSessionPage).toHaveBeenCalledTimes(1)
  })

  it("rolls back a completed candidate page when checkpoint compare-and-set fails", async () => {
    const db = client()
    vi.mocked(readRootTaskHistoryEligibleSessionPage).mockResolvedValueOnce(sessionPage(["session-a"]))
    vi.mocked(readOwnedRootTaskHistoryChronologyTurnPage).mockResolvedValueOnce(turnPage("session-a", ["turn-a"]))
    vi.mocked(backfillRootTaskHistoryEligibleWindowPage).mockImplementation(async sameClient => {
      await sameClient.query("INSERT candidate witness")
      return counts(1, null)
    })
    vi.mocked(compareAndSetRootTaskHistoryEligibleCoverageCheckpoint).mockRejectedValueOnce(
      Object.assign(new Error("persistence_conflict"), { code: "persistence_conflict" }))
    await expect(runRootTaskHistoryEligibleCoverageStep(db.client, userId, lock)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(state).toEqual(initial())
    expect(writes).toBe(0)
    expect(query.mock.calls.map(([sql]) => sql)).toContain("ROLLBACK TO SAVEPOINT root_task_history_eligible_coverage_step")
  })

  it("rejects a foreign generation from Session enumeration before reading or writing candidates", async () => {
    const db = client()
    vi.mocked(readRootTaskHistoryEligibleSessionPage).mockResolvedValueOnce({ ...sessionPage(["session-a"]), generation: "10" })
    await expect(runRootTaskHistoryEligibleCoverageStep(db.client, userId, lock)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(readOwnedRootTaskHistoryChronologyTurnPage).not.toHaveBeenCalled()
    expect(backfillRootTaskHistoryEligibleWindowPage).not.toHaveBeenCalled()
    expect(state).toEqual(initial())
  })
})
