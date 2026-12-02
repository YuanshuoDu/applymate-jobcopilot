import type pg from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { isValidRootObjectiveHistoryTerminalReceipt } from "./objective-history-projection.js"
import { lockRootTerminalChronologyLocator, sealRootTerminalChronologyLocator } from "./root-task-history-chronology-locator.js"
import {
  backfillRootTerminalChronologyLocatorPage, readOwnedRootTaskHistoryChronologyTurnPage,
} from "./root-task-history-chronology-locator-backfill.js"
import {
  EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION, EXPLICIT_OBJECTIVE_TURN_FILTER_VALUES,
  rootTaskHistoryExplicitObjectiveTurnPredicate,
} from "./root-task-history-origin.js"
import { assertRootTaskHistoryChronologyTransaction, readVerifiedRootTerminalChronologyReceipt,
  type RootTaskHistoryChronologyLock, type VerifiedRootTerminalChronologyReceipt } from "./root-task-history-chronology-witness.js"

vi.mock("./objective-history-projection.js", () => ({ isValidRootObjectiveHistoryTerminalReceipt: vi.fn() }))
vi.mock("./root-task-history-chronology-locator.js", () => ({
  lockRootTerminalChronologyLocator: vi.fn(), sealRootTerminalChronologyLocator: vi.fn(),
}))
vi.mock("./root-task-history-chronology-witness.js", () => ({
  assertRootTaskHistoryChronologyTransaction: vi.fn(), readVerifiedRootTerminalChronologyReceipt: vi.fn(),
}))

const owner = { userId: "owner", sessionId: "session" }
const input = { ...owner, limit: 2 }
const lock = { userId: owner.userId, xid8: "500" } as RootTaskHistoryChronologyLock
const createdAt = "2026-03-01T00:00:00.001Z"
const turn = (turnId: string, status = "failed", hasLocator = false) => ({
  turnId, status, hasLocator, createdAt, rootTaskId: `root-${turnId}`,
})
const oldXid8 = "18446744073709551615"
const terminal = (turnId: string) => ({ id: `terminal-${turnId}`, type: "turn.failed" })

function database(pages: ReturnType<typeof turn>[][], candidates: Record<string, ReturnType<typeof terminal>[]> = {},
  owned = true) {
  const query = vi.fn(async (sql: string, values?: readonly unknown[]) => {
    if (sql.includes('FROM "agent_sessions"')) return { rows: owned ? [{ id: owner.sessionId }] : [] }
    if (sql.includes('FROM "agent_turns" AS turn')) return { rows: pages.shift() ?? [] }
    if (sql.includes('FROM "agent_events"')) {
      const turnId = String(values?.[1])
      return { rows: candidates[turnId] ?? [terminal(turnId)] }
    }
    if (/^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT) /.test(sql)) return { rows: [] }
    throw new Error("Unexpected backfill SQL")
  })
  return { query, client: { query } as unknown as Pick<pg.PoolClient, "query"> }
}

describe("private Root terminal chronology locator backfill", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(assertRootTaskHistoryChronologyTransaction).mockResolvedValue(undefined)
    vi.mocked(lockRootTerminalChronologyLocator).mockResolvedValue({
      terminalEventId: null, terminalWitnessEventId: null, terminalWitnessXid8: null,
    })
    vi.mocked(isValidRootObjectiveHistoryTerminalReceipt).mockResolvedValue(true)
    vi.mocked(readVerifiedRootTerminalChronologyReceipt).mockImplementation(async (_client, scope, terminalEventId) =>
      ({ ...scope, terminalEventId, witness: { eventId: `witness-${scope.turnId}`, xid8: oldXid8 } }) as VerifiedRootTerminalChronologyReceipt)
    vi.mocked(sealRootTerminalChronologyLocator).mockResolvedValue("written")
  })

  it("applies the same explicit Objective predicate before the immutable v3 keyset limit", async () => {
    const db = database([[turn("a")], [turn("a")]])
    const version = EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
    await expect(readOwnedRootTaskHistoryChronologyTurnPage(db.client, input, version))
      .resolves.toEqual({ rows: [turn("a")], nextCursor: null })
    const [session, query] = db.query.mock.calls
    expect(session?.[0]).toContain("FOR UPDATE")
    const predicate = rootTaskHistoryExplicitObjectiveTurnPredicate("$6", "$7")
    expect(query?.[0]).toContain(predicate)
    expect(query?.[0]).toContain(`((turn."input" ? 'intent') <> COALESCE((turn."input"->'input') ? 'intent', FALSE))`)
    expect(query?.[0].indexOf(predicate)).toBeLessThan(query?.[0].indexOf("ORDER BY") ?? -1)
    expect(query?.[0]).toContain('ORDER BY turn."createdAt" ASC, turn."id" COLLATE "C" ASC LIMIT $5 FOR UPDATE OF turn')
    expect(query?.[1]).toEqual([owner.sessionId, owner.userId, null, null, 2, ...EXPLICIT_OBJECTIVE_TURN_FILTER_VALUES])

    await readOwnedRootTaskHistoryChronologyTurnPage(db.client, input)
    expect(db.query.mock.calls.at(-1)?.[0]).not.toContain('turn."executionMode"')
    expect(db.query.mock.calls.at(-1)?.[1]).toEqual([owner.sessionId, owner.userId, null, null, 2])
    db.query.mockClear()
    await expect(readOwnedRootTaskHistoryChronologyTurnPage(db.client, input, version + 1))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(db.query).not.toHaveBeenCalled()
  })

  it("keeps missing legacy witnesses unprojected while advancing the owned raw Turn page", async () => {
    const db = database([[turn("a", "waiting_for_user"), turn("b")], [turn("c"), turn("d", "failed", true)], []])
    vi.mocked(readVerifiedRootTerminalChronologyReceipt).mockResolvedValueOnce(undefined)
    vi.mocked(sealRootTerminalChronologyLocator).mockResolvedValueOnce("written").mockResolvedValueOnce("exact")
    const first = await backfillRootTerminalChronologyLocatorPage(db.client, input, lock)
    expect(first).toEqual({ scanned: 2, nextCursor: { ...owner, createdAt, turnId: "b" },
      written: 0, exact: 0, legacyAbsent: 1, ineligible: 1 })
    const second = await backfillRootTerminalChronologyLocatorPage(db.client, { ...input, after: first.nextCursor! }, lock)
    expect(second).toEqual({ scanned: 2, nextCursor: { ...owner, createdAt, turnId: "d" },
      written: 1, exact: 1, legacyAbsent: 0, ineligible: 0 })
    const end = await backfillRootTerminalChronologyLocatorPage(db.client, { ...input, after: second.nextCursor! }, lock)
    expect(end).toEqual({ scanned: 0, nextCursor: null, written: 0, exact: 0, legacyAbsent: 0, ineligible: 0 })

    expect(assertRootTaskHistoryChronologyTransaction).toHaveBeenNthCalledWith(1, db.client, owner.userId, lock)
    const calls = db.query.mock.calls
    expect(vi.mocked(assertRootTaskHistoryChronologyTransaction).mock.invocationCallOrder[0])
      .toBeLessThan(db.query.mock.invocationCallOrder[1]!)
    expect(calls[1]?.[0]).toContain('"id" = $1 AND "userId" = $2 AND "status" NOT IN (\'aborted\', \'archived\') FOR UPDATE')
    expect(calls[1]?.[1]).toEqual([owner.sessionId, owner.userId])
    const pageCalls = calls.filter(([sql]) => sql.includes('FROM "agent_turns" AS turn'))
    expect(pageCalls.map(([, values]) => values)).toEqual([
      [owner.sessionId, owner.userId, null, null, 2],
      [owner.sessionId, owner.userId, createdAt, "b", 2],
      [owner.sessionId, owner.userId, createdAt, "d", 2],
    ])
    expect(pageCalls[0]?.[0]).toContain('ORDER BY turn."createdAt" ASC, turn."id" COLLATE "C" ASC LIMIT $5 FOR UPDATE OF turn')
    expect(pageCalls[0]?.[0]).not.toContain('turn."status" IN')
    expect(lockRootTerminalChronologyLocator).toHaveBeenCalledTimes(3)
    expect(sealRootTerminalChronologyLocator).toHaveBeenNthCalledWith(1, db.client,
      expect.objectContaining({ ...owner, turnId: "c", rootTaskId: "root-c", witness: { eventId: "witness-c", xid8: oldXid8 } }), true)
  })

  it("rejects another owner's Session, out-of-bounds page limits and foreign cursors before loading Turns", async () => {
    const db = database([], {}, false)
    await expect(backfillRootTerminalChronologyLocatorPage(db.client, input, lock)).rejects.toMatchObject({ code: "persistence_conflict" })
    const bound = { ...owner, turnId: "a", createdAt }
    for (const bad of [{ ...input, limit: 65 }, { ...input, limit: 0 },
      { ...input, after: { ...bound, sessionId: "foreign-session" } },
      { ...input, after: { ...bound, turnId: "界".repeat(90) } },
      { ...input, after: { ...bound, createdAt: "2026-02-31T00:00:00.001Z" } }]) {
      await expect(backfillRootTerminalChronologyLocatorPage(db.client, bad, lock)).rejects.toMatchObject({ code: "persistence_conflict" })
    }
    expect(assertRootTaskHistoryChronologyTransaction).toHaveBeenCalledTimes(1)
    expect(db.query.mock.calls.some(([sql]) => sql.includes('FROM "agent_turns"'))).toBe(false)
  })

  it("rolls the whole page back when the next Root terminal evidence is ambiguous", async () => {
    const db = database([[turn("a"), turn("b")]], { b: [terminal("b"), terminal("other")] })
    await expect(backfillRootTerminalChronologyLocatorPage(db.client, input, lock)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(sealRootTerminalChronologyLocator).toHaveBeenCalledTimes(1)
    expect(readVerifiedRootTerminalChronologyReceipt).toHaveBeenCalledTimes(1)
    const calls = db.query.mock.calls
    const terminalQueries = calls.filter(([sql]) => sql.includes('FROM "agent_events"'))
    expect(terminalQueries[1]?.[0]).toContain('ORDER BY "sequence" DESC LIMIT 2')
    expect(terminalQueries[1]?.[1]).toEqual([owner.sessionId, "b", "root-b"])
    expect(calls.slice(-2).map(([sql]) => sql)).toEqual([
      "ROLLBACK TO SAVEPOINT root_terminal_chronology_locator_page",
      "RELEASE SAVEPOINT root_terminal_chronology_locator_page",
    ])
  })

  it("rejects a present locator with missing witness and wrong-status terminal evidence", async () => {
    vi.mocked(readVerifiedRootTerminalChronologyReceipt).mockResolvedValueOnce(undefined)
    await expect(backfillRootTerminalChronologyLocatorPage(database([[turn("a", "failed", true)]]).client, input, lock))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    const wrongType = database([[turn("a")]], { a: [{ ...terminal("a"), type: "turn.interrupted" }] })
    await expect(backfillRootTerminalChronologyLocatorPage(wrongType.client, input, lock))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(readVerifiedRootTerminalChronologyReceipt).toHaveBeenCalledTimes(1)
    expect(sealRootTerminalChronologyLocator).not.toHaveBeenCalled()
  })

  it("rejects duplicate or regressing raw keys", async () => {
    for (const rows of [[turn("a"), { ...turn("a"), createdAt: "2026-03-01T00:00:00.002Z" }], [turn("b"), turn("a")]]) {
      const db = database([rows])
      await expect(backfillRootTerminalChronologyLocatorPage(db.client, input, lock)).rejects.toMatchObject({ code: "persistence_conflict" })
    }
  })
})
