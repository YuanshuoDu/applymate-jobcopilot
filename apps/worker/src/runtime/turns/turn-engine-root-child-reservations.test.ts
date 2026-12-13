import { describe, expect, it, vi } from "vitest"
import { readRootChildReservations, reserveChildStepAttemptForClaim } from "./turn-engine-root-child-reservations.js"

const owner = { kind: "turn" as const, userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1", rootTaskId: "root-1" }
function client(waitable = "2") {
  const query = vi.fn(async (sql: string, _values?: readonly unknown[]) => sql.includes('AS "reservations"')
    ? { rows: [{ reservations: "3", currentTaskRows: "0", currentReservation: "0", invalidStatusRows: "0", invalidAttemptRows: "0",
      invalidParentRows: "0", invalidPausedRows: "0", invalidTerminalFenceRows: "0", totalTaskRows: "4", activeTaskRows: "3" }] }
    : { rows: [{ waitableTargetRoots: waitable }] })
  return { query }
}

describe("Root child reservations", () => {
  it("creates a later attempt only from the exact failed proof and live advancing lease", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 })
    await expect(reserveChildStepAttemptForClaim({ query } as never, owner, "child-1", 1, 2, "worker-2")).resolves.toBeUndefined()
    const [sql, values] = query.mock.calls[0]!
    expect(String(sql)).toContain('prior."state" = \'terminal\' AND prior."terminalStatus" = \'failed\'')
    expect(String(sql)).toContain('prior."claimedAt" IS NOT NULL AND prior."terminalAt" IS NOT NULL')
    expect(String(sql)).toContain('task."attemptCount" = $8 AND task."leaseOwner" = $9')
    expect(String(sql)).toContain('task."leaseExpiresAt" > clock_timestamp()')
    expect(String(sql)).toContain('ON CONFLICT DO NOTHING')
    expect(values).toEqual(["user-1", "session-1", "turn-1", "root-1", "child-1", 1,
      expect.stringMatching(/^child-step-reservation-/), 2, "worker-2"])
  })

  it("rejects a conflicting or mismatched attempt without inserting a second reservation", async () => {
    const conflict = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 })
    await expect(reserveChildStepAttemptForClaim({ query: conflict } as never, owner, "child-1", 1, 2, "worker-2"))
      .rejects.toThrow("root_child_step_reservation_history_invalid")
    expect(conflict).toHaveBeenCalledTimes(1)
    const invalid = vi.fn()
    await expect(reserveChildStepAttemptForClaim({ query: invalid } as never, owner, "child-1", 1, 3, "worker-2"))
      .rejects.toThrow("root_child_step_reservation_history_invalid")
    expect(invalid).not.toHaveBeenCalled()
  })

  it("counts only direct subtrees that still contain a waitable descendant", async () => {
    const db = client("2")
    await expect(readRootChildReservations(db as never, owner, "root-1")).resolves.toEqual({
      count: 3, current: false, currentAttemptReservedSteps: 0, currentAttemptPolicy: null,
      activeRows: 3, totalRows: 4, waitableTargetRoots: 2,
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
    expect(values).toEqual([owner.sessionId, owner.turnId, "root-1", owner.taskId, owner.userId, []])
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
