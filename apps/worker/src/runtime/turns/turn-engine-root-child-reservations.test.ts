import { describe, expect, it, vi } from "vitest"
import { readRootChildReservations } from "./turn-engine-root-child-reservations.js"

const owner = { kind: "turn" as const, userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1", rootTaskId: "root-1" }
function client(waitable = "2") {
  const query = vi.fn(async (sql: string, _values?: readonly unknown[]) => sql.includes('AS "reservations"')
    ? { rows: [{ reservations: "3", currentTaskRows: "0", currentReservation: "0", invalidStatusRows: "0", invalidAttemptRows: "0",
      invalidParentRows: "0", invalidPausedRows: "0", invalidTerminalFenceRows: "0", totalTaskRows: "4", activeTaskRows: "3" }] }
    : { rows: [{ waitableTargetRoots: waitable }] })
  return { query }
}

describe("Root child reservations", () => {
  it("counts only direct subtrees that still contain a waitable descendant", async () => {
    const db = client("2")
    await expect(readRootChildReservations(db as never, owner, "root-1")).resolves.toEqual({
      count: 3, current: false, activeRows: 3, totalRows: 4, waitableTargetRoots: 2,
    })
    const treeSql = String(db.query.mock.calls[1]?.[0])
    expect(treeSql).toContain('WITH RECURSIVE "waitableTree"')
    expect(treeSql).toContain('child."parentTaskId" = $3')
    expect(treeSql).toContain("UNION\n")
    expect(treeSql).toContain("COUNT(DISTINCT \"targetRootId\") FILTER")
  })

  it("counts only descendants owned by the exact user/session/Turn/Root and excludes Root itself", async () => {
    const db = client("0")
    await expect(readRootChildReservations(db as never, owner, "root-1")).resolves.toMatchObject({ totalRows: 4 })
    const [sql, values] = db.query.mock.calls[0]!
    expect(String(sql)).toContain('session."userId" = $5')
    expect(String(sql)).toContain('turn."rootTaskId" = $3')
    expect(String(sql)).toContain('WHERE task."sessionId" = $1 AND task."turnId" = $2 AND task."rootTaskId" = $3 AND task."id" <> $3')
    expect(values).toEqual([owner.sessionId, owner.turnId, "root-1", owner.taskId, owner.userId])
  })

  it("keeps exactly 64 waitable direct subtrees and fails closed above the cap", async () => {
    await expect(readRootChildReservations(client("64") as never, owner, "root-1"))
      .resolves.toMatchObject({ waitableTargetRoots: 64 })
    await expect(readRootChildReservations(client("65") as never, owner, "root-1"))
      .rejects.toThrow("root_budget_wait_target_limit")
  })

  it("rejects malformed or overflowing persisted counts", async () => {
    const db = { query: vi.fn(async (sql: string) => sql.includes('AS "reservations"')
      ? { rows: [{ reservations: "01", currentTaskRows: "0", currentReservation: "0", invalidStatusRows: "0", invalidAttemptRows: "0",
        invalidParentRows: "0", invalidPausedRows: "0", invalidTerminalFenceRows: "0", totalTaskRows: "0", activeTaskRows: "0" }] }
      : { rows: [{ waitableTargetRoots: "0" }] }) }
    await expect(readRootChildReservations(db as never, owner, "root-1")).rejects.toThrow("root_step_budget_history_invalid")
  })
})
