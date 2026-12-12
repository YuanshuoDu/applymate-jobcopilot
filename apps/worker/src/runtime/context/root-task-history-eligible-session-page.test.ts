import { describe, expect, it, vi } from "vitest"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { assertRootTaskHistoryChronologyTransaction, type RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import { readRootTaskHistoryEligibleSourceGeneration } from "./root-task-history-eligible-generation.js"
import { readRootTaskHistoryEligibleSessionPage, ROOT_TASK_HISTORY_ELIGIBLE_SESSION_PAGE_SIZE } from "./root-task-history-eligible-session-page.js"
import type { RootTaskHistoryEligibleSessionCursor } from "./root-task-history-eligible-session-page.js"

vi.mock("./root-task-history-chronology-witness.js", () => ({ assertRootTaskHistoryChronologyTransaction: vi.fn() }))
vi.mock("./root-task-history-eligible-generation.js", () => ({ readRootTaskHistoryEligibleSourceGeneration: vi.fn() }))

const scope = { userId: "owner-1", semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }
const generation = "9223372036854775806"
const lock = { userId: scope.userId, xid8: "55" } as RootTaskHistoryChronologyLock
type Row = { id: string; userId: string; status: string }
type QueryCall = { sql: string; values: unknown[] }

function row(id: string, status = "completed", userId = scope.userId): Row { return { id, userId, status } }
function fixture(pages: readonly (readonly unknown[])[], rowCounts?: readonly number[]) {
  const queue = [...pages], calls: QueryCall[] = [], order: string[] = []
  const client = { query: vi.fn(async (sql: string, values?: unknown[]) => {
    order.push("session")
    calls.push({ sql, values: values ? [...values] : [] })
    const rows = queue.shift() ?? []
    return { rows, rowCount: rowCounts?.[calls.length - 1] ?? rows.length }
  }) }
  const queryable = client as unknown as Parameters<typeof readRootTaskHistoryEligibleSessionPage>[0]
  vi.mocked(assertRootTaskHistoryChronologyTransaction).mockReset().mockImplementation(async () => { order.push("lock") })
  vi.mocked(readRootTaskHistoryEligibleSourceGeneration).mockReset().mockImplementation(async () => {
    order.push("generation")
    return { status: "exact", generation }
  })
  return { client: queryable, calls, order }
}
function scopedCursor(sessionId: string, overrides: Partial<RootTaskHistoryEligibleSessionCursor> = {}): RootTaskHistoryEligibleSessionCursor {
  return { ...scope, generation, sessionId, ...overrides }
}

describe("private eligible history Session page", () => {
  it("uses distinct bounded first and strict-next C-order queries and discovers done after a full page", async () => {
    const ids = Array.from({ length: ROOT_TASK_HISTORY_ELIGIBLE_SESSION_PAGE_SIZE }, (_, index) => `session-${String(index).padStart(3, "0")}`)
    const fake = fixture([ids.map(id => row(id)), []])
    const first = await readRootTaskHistoryEligibleSessionPage(fake.client, scope, lock)
    const next = await readRootTaskHistoryEligibleSessionPage(fake.client, { ...scope, after: first.nextCursor! }, lock)

    const cursor = first.nextCursor
    expect(first.sessions.length).toBe(ROOT_TASK_HISTORY_ELIGIBLE_SESSION_PAGE_SIZE)
    expect(first.done).toBe(false)
    expect(cursor !== null && cursor.sessionId === ids.at(-1) && cursor.generation === generation).toBe(true)
    expect(next.sessions.length).toBe(0)
    expect(next.done).toBe(true)
    expect(next.nextCursor).toBeNull()
    expect(fake.calls.length).toBe(2)
    expect(fake.calls[0]?.sql.includes('session."status" NOT IN (\'aborted\', \'archived\')')).toBe(true)
    expect(fake.calls[0]?.sql.includes('ORDER BY session."id" COLLATE "C" ASC LIMIT 64')).toBe(true)
    expect(fake.calls[0]?.sql.toLowerCase().includes("offset")).toBe(false)
    expect(fake.calls.every(call => !call.sql.includes("terminalEventId")
      && !call.sql.includes("agent_root_history_eligible_candidates"))).toBe(true)
    expect(fake.calls[0]?.values).toEqual([scope.userId])
    expect(fake.calls[1]?.sql.includes('session."id" COLLATE "C" > $2::text COLLATE "C"')).toBe(true)
    expect(fake.calls[1]?.sql.includes('ORDER BY session."id" COLLATE "C" ASC LIMIT 64')).toBe(true)
    expect(fake.calls[1]?.values).toEqual([scope.userId, ids.at(-1)])
    expect(fake.order).toEqual(["lock", "generation", "session", "generation", "lock", "generation", "session", "generation"])
    expect(vi.mocked(assertRootTaskHistoryChronologyTransaction).mock.calls[0]?.[0]).toBe(fake.client)
    expect(vi.mocked(readRootTaskHistoryEligibleSourceGeneration).mock.calls.every(call => call[0] === fake.client
      && call[1].userId === scope.userId && call[1].semanticsVersion === scope.semanticsVersion)).toBe(true)
  })

  it.each([
    ["foreign owner", [row("session-1", "completed", "owner-2")]],
    ["aborted source", [row("session-1", "aborted")]],
    ["archived source", [row("session-1", "archived")]],
    ["malformed identifier", [row(" session-1 ")]],
    ["malformed status", [{ id: "session-1", userId: scope.userId, status: "" }]],
    ["misordered rows", [row("session-2"), row("session-1")]],
    ["duplicate rows", [row("session-1"), row("session-1")]],
  ] as const)("rejects %s without advancing", async (_case, rows) => {
    const fake = fixture([rows])
    await expect(readRootTaskHistoryEligibleSessionPage(fake.client, scope, lock)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.calls.length).toBe(1)
  })

  it("rejects overfull pages and result count disagreement", async () => {
    const overfull = fixture([Array.from({ length: ROOT_TASK_HISTORY_ELIGIBLE_SESSION_PAGE_SIZE + 1 }, (_, index) => row(`s-${index}`))])
    await expect(readRootTaskHistoryEligibleSessionPage(overfull.client, scope, lock)).rejects.toMatchObject({ code: "persistence_conflict" })
    const inconsistent = fixture([[row("session-1")]], [0])
    await expect(readRootTaskHistoryEligibleSessionPage(inconsistent.client, scope, lock)).rejects.toMatchObject({ code: "persistence_conflict" })
  })

  it.each(["owner", "generation", "semantics", "noncanonical generation", "extra field", "malformed id"] as const)("rejects a cursor with a stale %s", async failure => {
    const fake = fixture([[]])
    const cursor = failure === "owner" ? scopedCursor("session-1", { userId: "owner-2" })
      : failure === "generation" ? scopedCursor("session-1", { generation: "91" })
      : failure === "semantics" ? scopedCursor("session-1", { semanticsVersion: scope.semanticsVersion + 1 })
      : failure === "noncanonical generation" ? scopedCursor("session-1", { generation: "091" })
      : failure === "malformed id" ? scopedCursor(" session-1 ")
      : { ...scopedCursor("session-1"), extra: true } as RootTaskHistoryEligibleSessionCursor
    await expect(readRootTaskHistoryEligibleSessionPage(fake.client, { ...scope, after: cursor }, lock))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.calls.length).toBe(0)
  })

  it("requires an existing exact generation and rejects a generation change during the page", async () => {
    const absent = fixture([[]])
    vi.mocked(readRootTaskHistoryEligibleSourceGeneration).mockResolvedValueOnce({ status: "absent" })
    await expect(readRootTaskHistoryEligibleSessionPage(absent.client, scope, lock)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(absent.calls.length).toBe(0)

    const changed = fixture([[row("session-1")]])
    vi.mocked(readRootTaskHistoryEligibleSourceGeneration)
      .mockResolvedValueOnce({ status: "exact", generation })
      .mockResolvedValueOnce({ status: "exact", generation: "9223372036854775805" })
    await expect(readRootTaskHistoryEligibleSessionPage(changed.client, scope, lock)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(changed.calls.length).toBe(1)

    const malformed = fixture([[]])
    vi.mocked(readRootTaskHistoryEligibleSourceGeneration).mockResolvedValueOnce({ status: "exact", generation: "01" })
    await expect(readRootTaskHistoryEligibleSessionPage(malformed.client, scope, lock)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(malformed.calls.length).toBe(0)
  })

  it("does not return an advanceable page when the Session query is unavailable", async () => {
    const fake = fixture([[]])
    fake.client.query = vi.fn(async () => { throw new Error("fixture_query_unavailable") }) as typeof fake.client.query
    await expect(readRootTaskHistoryEligibleSessionPage(fake.client, scope, lock)).rejects.toThrow("fixture_query_unavailable")
    expect(fake.order).toEqual(["lock", "generation"])
  })
})
