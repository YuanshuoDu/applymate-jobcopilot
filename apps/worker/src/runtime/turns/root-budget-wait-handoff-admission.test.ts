import { describe, expect, it, vi } from "vitest"
import { rootChildPendingBudgetWaitHandoff } from "../subagents/root-budget-wait-protocol.js"
import { readRootChildPendingBudgetWaitHandoff } from "./root-budget-wait-handoff-admission.js"

const owner = { sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" } as const
const stepId = "turn:turn-1:step:3"
const priorStep = { id: stepId, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId,
  ordinal: 3, attempt: 1, status: "completed" }
const validChildGap = { stepCount: "1", ordinalCount: "1", onlyChildSteps: true }
const lifecycle = () => [
  { id: "event-rejected", ...owner, type: "final.rejected", taskId: owner.rootTaskId, correlationId: stepId, itemId: null,
    idempotencyKey: `turn:${owner.turnId}:event:final-rejected:${stepId}`, sequence: "40", payload: { code: "business_precondition_failed",
      blocker: "child_tasks_pending", taskId: owner.rootTaskId, rootBudgetWaitHandoff: rootChildPendingBudgetWaitHandoff(stepId) } },
  { id: "event-completed", ...owner, type: "step.completed", taskId: owner.rootTaskId, correlationId: stepId, itemId: null,
    idempotencyKey: `turn:${owner.turnId}:event:step-completed:${stepId}`, sequence: "41", payload: { stepId, status: "completed", taskId: owner.rootTaskId } },
]
function client(stepRows: readonly Record<string, unknown>[], eventRows: readonly Record<string, unknown>[], gapRows = [validChildGap]) {
  const calls: Array<{ sql: string; values: readonly unknown[] }> = []
  return { calls, query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    calls.push({ sql, values })
    let rows = eventRows
    if (sql.includes('COUNT(*)::text AS "stepCount"')) rows = gapRows
    else if (sql.includes("WITH latest AS")) {
      const candidates = stepRows.filter(row => row.sessionId === values[0] && row.turnId === values[1]
        && row.taskId === values[2] && typeof row.ordinal === "number" && row.ordinal < Number(values[3]))
      const latestOrdinal = candidates.reduce<number | null>((latest, row) => latest === null ? row.ordinal as number : Math.max(latest, row.ordinal as number), null)
      rows = candidates.filter(row => row.ordinal === latestOrdinal)
    }
    return { rows, rowCount: rows.length }
  }) }
}

describe("Root budget Wait handoff admission", () => {
  it("finds the latest Root before an interleaved Child and accepts its exact handoff proof", async () => {
    const olderRootStep = { ...priorStep, id: "turn:turn-1:step:1", ordinal: 1 }
    const db = client([olderRootStep, priorStep], lifecycle())
    await expect(readRootChildPendingBudgetWaitHandoff(db as never, owner as never, 5, 32)).resolves.toBe(true)
    expect(db.calls[0]?.values).toEqual([owner.sessionId, owner.turnId, owner.rootTaskId, 5])
    expect(db.calls[0]?.sql).toContain('MAX("ordinal")')
    expect(db.calls[0]?.sql).toContain('"ordinal" < $4')
    expect(db.calls[1]?.values).toEqual([owner.sessionId, owner.turnId, owner.rootTaskId, stepId])
    expect(db.calls[1]?.sql).toContain('"type" IN (\'final.rejected\', \'step.completed\')')
    expect(db.calls[1]?.sql).not.toContain('"idempotencyKey" =')
    expect(db.calls[2]?.values).toEqual([owner.sessionId, owner.turnId, 3, 5, owner.rootTaskId])
    expect(db.calls[2]?.sql).toContain('COUNT(DISTINCT step."ordinal")')
  })

  it("rejects wrong-key duplicates, foreign scope and cross-attempt Steps", async () => {
    const duplicate = [...lifecycle(), { ...lifecycle()[0], id: "event-duplicate", idempotencyKey: "unexpected" }]
    await expect(readRootChildPendingBudgetWaitHandoff(client([priorStep], duplicate) as never, owner as never, 5, 32))
      .rejects.toThrow("root_budget_wait_handoff_lifecycle_invalid")
    const foreign = lifecycle().map(event => ({ ...event, turnId: "foreign-turn" }))
    await expect(readRootChildPendingBudgetWaitHandoff(client([priorStep], foreign) as never, owner as never, 5, 32))
      .rejects.toThrow("root_budget_wait_handoff_lifecycle_invalid")
    await expect(readRootChildPendingBudgetWaitHandoff(client([{ ...priorStep, attempt: 2 }], lifecycle()) as never, owner as never, 5, 32))
      .rejects.toThrow("root_budget_wait_handoff_step_invalid")
    await expect(readRootChildPendingBudgetWaitHandoff(client([{ ...priorStep, status: "streaming" }], lifecycle()) as never, owner as never, 5, 32))
      .rejects.toThrow("root_budget_wait_handoff_step_invalid")
    await expect(readRootChildPendingBudgetWaitHandoff(client([priorStep, { ...priorStep, id: "turn:turn-1:step:3:retry" }], lifecycle()) as never, owner as never, 5, 32))
      .rejects.toThrow("root_budget_wait_handoff_step_ambiguous")
  })

  it("treats an absent prior Root Step or absent handoff receipt as legacy admission", async () => {
    await expect(readRootChildPendingBudgetWaitHandoff(client([], []) as never, owner as never, 5, 32)).resolves.toBe(false)
    const completedOnly = [{ id: "event-completed", ...owner, type: "step.completed", taskId: owner.rootTaskId, correlationId: stepId,
      itemId: null, idempotencyKey: `turn:${owner.turnId}:event:step-completed:${stepId}`, sequence: "41", payload: { stepId, status: "completed", taskId: owner.rootTaskId } }]
    const db = client([priorStep], completedOnly)
    await expect(readRootChildPendingBudgetWaitHandoff(db as never, owner as never, 5, 32)).resolves.toBe(false)
    expect(db.calls).toHaveLength(2)
  })

  it.each([
    { stepCount: "0", ordinalCount: "0", onlyChildSteps: false },
    { stepCount: "2", ordinalCount: "1", onlyChildSteps: true },
    { stepCount: "1", ordinalCount: "1", onlyChildSteps: false },
  ])("rejects a missing, duplicate, or foreign/Root Step in the interleaved gap", async proof => {
    await expect(readRootChildPendingBudgetWaitHandoff(client([priorStep], lifecycle(), [proof]) as never, owner as never, 5, 32))
      .rejects.toThrow("root_budget_wait_handoff_step_gap_invalid")
  })

  it("bounds gap proof with the trusted budget and rejects invalid proposed ordinals", async () => {
    const overBudget = client([priorStep], lifecycle())
    await expect(readRootChildPendingBudgetWaitHandoff(overBudget as never, owner as never, 5, 0))
      .rejects.toThrow("root_budget_wait_handoff_step_gap_invalid")
    expect(overBudget.calls).toHaveLength(2)
    const invalid = client([], [])
    await expect(readRootChildPendingBudgetWaitHandoff(invalid as never, owner as never, 0, 32)).resolves.toBe(false)
    expect(invalid.calls).toHaveLength(0)
  })
})
