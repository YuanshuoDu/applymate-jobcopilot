import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { provesRootBudgetWaitOrdinalRefresh } from "./root-budget-wait-ordinal-refresh.js"
import { PLAN_SCHEMA_REPAIR_ERROR_CODE } from "./turn-execution-plan-repair.js"

const owner = { kind: "turn" as const, userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1", rootTaskId: "root-1",
  ownerId: "worker-1", leaseVersion: 3, leaseExpiresAt: new Date("2026-12-12T10:05:00Z") }
const priorRoot = { id: "turn:turn-1:step:3:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", sessionId: owner.sessionId,
  turnId: owner.turnId, taskId: owner.rootTaskId, ordinal: 3, attempt: 1, status: "completed", errorCode: null,
  sessionUserId: owner.userId, turnUserId: owner.userId, turnRootTaskId: owner.rootTaskId, rootRowId: owner.rootTaskId,
  rootRowRootTaskId: owner.rootTaskId, rootParentTaskId: null, rootRole: "orchestrator", rootTaskType: "root" }
const childGap = { stepCount: "1", ordinalCount: "1", onlyChildSteps: true }
const candidateId = (ordinal: number) => `turn:${owner.turnId}:step:${ordinal}:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`

function client(options: { priorRows?: readonly Record<string, unknown>[]; gapRows?: readonly Record<string, unknown>[] } = {}) {
  const calls: Array<{ sql: string; values: readonly unknown[] }> = []
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    calls.push({ sql, values })
    const rows = sql.includes('AS "sessionUserId"') ? options.priorRows ?? [priorRoot]
      : options.gapRows ?? [childGap]
    return { rows, rowCount: rows.length }
  })
  return { calls, client: { query } as unknown as Pick<pg.PoolClient, "query"> }
}

describe("Root budget Wait stale ordinal refresh proof", () => {
  it("proves a stale first proposal only when its whole Turn gap is same-Root Child Steps", async () => {
    const db = client()
    await expect(provesRootBudgetWaitOrdinalRefresh({ client: db.client, owner, stepId: candidateId(4), proposedOrdinal: 4,
      authoritativeNextOrdinal: 5, stepLimit: 32 })).resolves.toBe(true)
    expect(db.calls).toHaveLength(2)
    expect(db.calls[0]?.values).toEqual([owner.sessionId, owner.turnId, owner.rootTaskId, 4, owner.userId])
    expect(db.calls[0]?.sql).toContain('turn."userId" = $5')
    expect(db.calls[0]?.sql).toContain('root."rootTaskId" = $3')
    expect(db.calls[1]?.values).toEqual([owner.sessionId, owner.turnId, 3, 5, owner.rootTaskId])
  })

  it("allows a repeated fresh attempt to refresh after another Child takes its proposed slot", async () => {
    const db = client({ gapRows: [{ stepCount: "2", ordinalCount: "2", onlyChildSteps: true }] })
    await expect(provesRootBudgetWaitOrdinalRefresh({ client: db.client, owner, stepId: candidateId(5), proposedOrdinal: 5,
      authoritativeNextOrdinal: 6, stepLimit: 32 })).resolves.toBe(true)
    expect(db.calls[1]?.values).toEqual([owner.sessionId, owner.turnId, 3, 6, owner.rootTaskId])
  })

  it("preserves the exact persisted plan-repair checkpoint before a Child takes the next Root ordinal", async () => {
    const db = client({ priorRows: [{ ...priorRoot, errorCode: PLAN_SCHEMA_REPAIR_ERROR_CODE, finishReason: "tool_calls" }] })
    await expect(provesRootBudgetWaitOrdinalRefresh({ client: db.client, owner, stepId: candidateId(4), proposedOrdinal: 4,
      authoritativeNextOrdinal: 5, stepLimit: 32 })).resolves.toBe(true)
    expect(db.calls[0]?.sql).toContain('step."finishReason"')
    expect(db.calls).toHaveLength(2)
  })

  it.each([
    { stepId: `turn:${owner.turnId}:step:4:untrusted-suffix`, proposedOrdinal: 4, authoritativeNextOrdinal: 5, stepLimit: 32 },
    { stepId: candidateId(4), proposedOrdinal: 4, authoritativeNextOrdinal: 4, stepLimit: 32 },
    { stepId: candidateId(4), proposedOrdinal: 4, authoritativeNextOrdinal: 5, stepLimit: 0 },
    { stepId: candidateId(4), proposedOrdinal: 4, authoritativeNextOrdinal: 5, stepLimit: 32, owner: { ...owner, taskId: "foreign-root" } },
  ])("rejects malformed or out-of-scope proposal before reading evidence", async input => {
    const db = client()
    await expect(provesRootBudgetWaitOrdinalRefresh({ client: db.client, owner, ...input } as never)).resolves.toBe(false)
    expect(db.calls).toHaveLength(0)
  })

  it.each([
    { ...priorRoot, ordinal: null },
    { ...priorRoot, ordinal: "3" },
    { ...priorRoot, attempt: 2 },
    { ...priorRoot, status: "failed" },
    { ...priorRoot, errorCode: PLAN_SCHEMA_REPAIR_ERROR_CODE, finishReason: "stop" },
    { ...priorRoot, errorCode: "unknown_error", finishReason: "tool_calls" },
    { ...priorRoot, sessionUserId: "foreign-user" },
    { ...priorRoot, turnRootTaskId: "foreign-root" },
  ])("rejects non-number, non-completed, or foreign predecessor rows", async prior => {
    const db = client({ priorRows: [prior] })
    await expect(provesRootBudgetWaitOrdinalRefresh({ client: db.client, owner, stepId: candidateId(4), proposedOrdinal: 4,
      authoritativeNextOrdinal: 5, stepLimit: 32 })).resolves.toBe(false)
    expect(db.calls).toHaveLength(1)
  })

  it("rejects an intervening Root, missing/duplicate ordinal, foreign Child or over-budget gap", async () => {
    for (const gapRows of [
      [{ stepCount: "0", ordinalCount: "0", onlyChildSteps: false }],
      [{ stepCount: "2", ordinalCount: "1", onlyChildSteps: true }],
      [{ stepCount: "1", ordinalCount: "1", onlyChildSteps: false }],
    ]) {
      const db = client({ gapRows })
      await expect(provesRootBudgetWaitOrdinalRefresh({ client: db.client, owner, stepId: candidateId(4), proposedOrdinal: 4,
        authoritativeNextOrdinal: 5, stepLimit: 32 })).resolves.toBe(false)
      expect(db.calls).toHaveLength(2)
    }
    const overBudget = client()
    await expect(provesRootBudgetWaitOrdinalRefresh({ client: overBudget.client, owner, stepId: candidateId(5), proposedOrdinal: 5,
      authoritativeNextOrdinal: 6, stepLimit: 1 })).resolves.toBe(false)
    expect(overBudget.calls).toHaveLength(1)
  })
})
