import type pg from "pg"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "@jobcopilot/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { insertRootTaskHistoryEligibleCandidate } from "./root-task-history-eligible-window-insert.js"
import { backfillRootTaskHistoryEligibleWindowPage } from "./root-task-history-eligible-window-backfill.js"
import { assertRootTaskHistoryChronologyTransaction, type RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import { readRootTaskHistoryEligibleSourceGeneration } from "./root-task-history-eligible-generation.js"

vi.mock("./root-task-history-eligible-window-insert.js", () => ({ insertRootTaskHistoryEligibleCandidate: vi.fn() }))
vi.mock("./root-task-history-chronology-witness.js", () => ({ assertRootTaskHistoryChronologyTransaction: vi.fn() }))
vi.mock("./root-task-history-eligible-generation.js", () => ({ readRootTaskHistoryEligibleSourceGeneration: vi.fn() }))

const owner = { userId: "owner", sessionId: "session" }
const sourceGeneration = "7"
const input = { ...owner, limit: 2, sourceGeneration }
const lock = { userId: owner.userId, xid8: "500" } as RootTaskHistoryChronologyLock
const createdAt = "2026-03-01T00:00:00.001Z"
type Turn = { turnId: string; status: string; rootTaskId: string | null; hasLocator: boolean; createdAt: string }
const turn = (turnId: string, status = "failed", hasLocator = true, rootTaskId: string | null = `root-${turnId}`): Turn =>
  ({ turnId, status, hasLocator, rootTaskId, createdAt })

function database(pages: Turn[][], owned = true) {
  const query = vi.fn(async (sql: string, values?: readonly unknown[]) => {
    if (sql.includes('FROM "agent_sessions"')) return { rows: owned ? [{ id: owner.sessionId }] : [] }
    if (sql.includes('FROM "agent_turns" AS turn')) return { rows: pages.shift() ?? [] }
    if (/^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT) /.test(sql)) return { rows: [] }
    throw new Error("Unexpected backfill SQL")
  })
  return { query, client: { query } as unknown as Pick<pg.PoolClient, "query"> }
}

describe("private eligible history window backfill", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(assertRootTaskHistoryChronologyTransaction).mockResolvedValue(undefined)
    vi.mocked(readRootTaskHistoryEligibleSourceGeneration).mockResolvedValue({ status: "exact", generation: sourceGeneration })
    vi.mocked(insertRootTaskHistoryEligibleCandidate).mockResolvedValue({ status: "ineligible" })
  })

  it("walks owned raw pages in immutable C-order and preserves writer dispositions", async () => {
    const db = database([
      [turn("a", "completed"), turn("b", "running", false)],
      [turn("c", "failed"), turn("d", "interrupted")],
      [],
    ])
    vi.mocked(insertRootTaskHistoryEligibleCandidate).mockImplementation(async (_client, value) => ({
      status: value.turnId === "a" ? "inserted" : value.turnId === "c" ? "exact" : "inserted",
    }))
    const first = await backfillRootTaskHistoryEligibleWindowPage(db.client, input, lock)
    expect(first).toEqual({ scanned: 2, inserted: 1, exact: 0, ineligible: 1,
      nextCursor: { ...owner, createdAt, turnId: "b" } })
    const second = await backfillRootTaskHistoryEligibleWindowPage(db.client, { ...input, after: first.nextCursor! }, lock)
    expect(second).toEqual({ scanned: 2, inserted: 1, exact: 1, ineligible: 0,
      nextCursor: { ...owner, createdAt, turnId: "d" } })
    const end = await backfillRootTaskHistoryEligibleWindowPage(db.client, { ...input, after: second.nextCursor! }, lock)
    expect(end).toEqual({ scanned: 0, inserted: 0, exact: 0, ineligible: 0, nextCursor: null })
    expect(insertRootTaskHistoryEligibleCandidate).toHaveBeenNthCalledWith(1, db.client,
      { ...owner, turnId: "a", rootTaskId: "root-a" }, lock, sourceGeneration, OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION)
    expect(insertRootTaskHistoryEligibleCandidate).toHaveBeenNthCalledWith(2, db.client,
      { ...owner, turnId: "c", rootTaskId: "root-c" }, lock, sourceGeneration, OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION)
    expect(assertRootTaskHistoryChronologyTransaction).toHaveBeenCalledTimes(3)
    expect(db.query.mock.calls.filter(([sql]) => sql.includes('FROM "agent_turns" AS turn')).map(([, values]) => values)).toEqual([
      [owner.sessionId, owner.userId, null, null, 2],
      [owner.sessionId, owner.userId, createdAt, "b", 2],
      [owner.sessionId, owner.userId, createdAt, "d", 2],
    ])
    expect(db.query.mock.calls.find(([sql]) => sql.includes('FROM "agent_turns" AS turn'))?.[0])
      .toContain('ORDER BY turn."createdAt" ASC, turn."id" COLLATE "C" ASC LIMIT $5 FOR UPDATE OF turn')
  })

  it("refuses foreign or stale cursors and a chronology lock from another transaction", async () => {
    const db = database([[turn("a")]])
    await expect(backfillRootTaskHistoryEligibleWindowPage(db.client, {
      ...input, after: { ...owner, createdAt, turnId: "a", userId: "foreign" },
    }, lock)).rejects.toMatchObject({ code: "persistence_conflict" })
    await expect(backfillRootTaskHistoryEligibleWindowPage(db.client, {
      ...input, after: { ...owner, createdAt, turnId: "z" },
    }, lock)).rejects.toMatchObject({ code: "persistence_conflict" })
    const lockDb = database([])
    vi.mocked(assertRootTaskHistoryChronologyTransaction).mockRejectedValueOnce(new Error("foreign transaction"))
    await expect(backfillRootTaskHistoryEligibleWindowPage(lockDb.client, input, lock)).rejects.toThrow("foreign transaction")
    expect(lockDb.query).not.toHaveBeenCalled()
    expect(insertRootTaskHistoryEligibleCandidate).not.toHaveBeenCalled()
  })

  it("rolls back earlier candidate writes when a later row is incompatible", async () => {
    const db = database([[turn("a", "completed"), turn("b")]])
    vi.mocked(insertRootTaskHistoryEligibleCandidate).mockImplementation(async (_client, value) => value.turnId === "a"
      ? { status: "inserted" } : { status: "incompatible", reason: "locator_mismatch" })
    await expect(backfillRootTaskHistoryEligibleWindowPage(db.client, input, lock))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(insertRootTaskHistoryEligibleCandidate).toHaveBeenCalledTimes(2)
    expect(db.query.mock.calls.slice(-2).map(([sql]) => sql)).toEqual([
      "ROLLBACK TO SAVEPOINT root_task_history_eligible_window_backfill_page",
      "RELEASE SAVEPOINT root_task_history_eligible_window_backfill_page",
    ])
  })

  it("rolls back the page when a later same-client candidate write throws", async () => {
    const db = database([[turn("a", "completed"), turn("b")]])
    vi.mocked(insertRootTaskHistoryEligibleCandidate).mockResolvedValueOnce({ status: "inserted" })
      .mockRejectedValueOnce(new Error("candidate persistence failed"))
    await expect(backfillRootTaskHistoryEligibleWindowPage(db.client, input, lock)).rejects.toThrow("candidate persistence failed")
    expect(db.query.mock.calls.slice(-2).map(([sql]) => sql)).toEqual([
      "ROLLBACK TO SAVEPOINT root_task_history_eligible_window_backfill_page",
      "RELEASE SAVEPOINT root_task_history_eligible_window_backfill_page",
    ])
  })

  it("consults the writer for a terminal row even when its locator is null", async () => {
    const db = database([[turn("a", "completed", false)]])
    vi.mocked(insertRootTaskHistoryEligibleCandidate).mockResolvedValueOnce({ status: "incompatible", reason: "locator_mismatch" })
    await expect(backfillRootTaskHistoryEligibleWindowPage(db.client, input, lock))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(insertRootTaskHistoryEligibleCandidate).toHaveBeenCalledWith(db.client,
      { ...owner, turnId: "a", rootTaskId: "root-a" }, lock, sourceGeneration, OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION)
  })

  it("counts locator-backed rows as ineligible only after the writer proves no legacy position", async () => {
    const db = database([[turn("a", "completed", true)]])
    const result = await backfillRootTaskHistoryEligibleWindowPage(db.client, { ...input, limit: 1 }, lock)
    expect(result).toEqual({ scanned: 1, inserted: 0, exact: 0, ineligible: 1,
      nextCursor: { ...owner, createdAt, turnId: "a" } })
    expect(insertRootTaskHistoryEligibleCandidate).toHaveBeenCalledTimes(1)
    expect(db.query.mock.calls.at(-1)?.[0]).toBe("RELEASE SAVEPOINT root_task_history_eligible_window_backfill_page")
    expect(db.query.mock.calls.some(([sql]) => sql.startsWith("ROLLBACK TO SAVEPOINT"))).toBe(false)
  })

  it("replays a complete page without changing its owner-bound cursor", async () => {
    const db = database([[turn("a"), turn("b")], [turn("a"), turn("b")]])
    vi.mocked(insertRootTaskHistoryEligibleCandidate).mockResolvedValueOnce({ status: "inserted" })
      .mockResolvedValueOnce({ status: "inserted" }).mockResolvedValueOnce({ status: "exact" }).mockResolvedValueOnce({ status: "exact" })
    const first = await backfillRootTaskHistoryEligibleWindowPage(db.client, input, lock)
    const replay = await backfillRootTaskHistoryEligibleWindowPage(db.client, input, lock)
    expect(replay.nextCursor).toEqual(first.nextCursor)
    expect(replay).toEqual({ scanned: 2, inserted: 0, exact: 2, ineligible: 0, nextCursor: first.nextCursor })
  })

  it("rolls back a raw page when the authoritative generation drifts during classification", async () => {
    const db = database([[turn("a", "running", false, null)]])
    vi.mocked(readRootTaskHistoryEligibleSourceGeneration).mockResolvedValueOnce({ status: "exact", generation: sourceGeneration })
      .mockResolvedValueOnce({ status: "exact", generation: "8" })
    await expect(backfillRootTaskHistoryEligibleWindowPage(db.client, input, lock))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(insertRootTaskHistoryEligibleCandidate).not.toHaveBeenCalled()
    expect(db.query.mock.calls.slice(-2).map(([sql]) => sql)).toEqual([
      "ROLLBACK TO SAVEPOINT root_task_history_eligible_window_backfill_page",
      "RELEASE SAVEPOINT root_task_history_eligible_window_backfill_page",
    ])
  })
})
