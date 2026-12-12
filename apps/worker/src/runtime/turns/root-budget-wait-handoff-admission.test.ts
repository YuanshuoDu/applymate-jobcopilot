import { describe, expect, it, vi } from "vitest"
import { rootChildPendingBudgetWaitHandoff } from "../subagents/root-budget-wait-protocol.js"
import { readRootChildPendingBudgetWaitHandoff } from "./root-budget-wait-handoff-admission.js"

const owner = { sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" } as const
const stepId = "turn:turn-1:step:3"
const priorStep = { id: stepId, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId,
  ordinal: 3, attempt: 1, status: "completed" }
const lifecycle = () => [
  { id: "event-rejected", ...owner, type: "final.rejected", taskId: owner.rootTaskId, correlationId: stepId, itemId: null,
    idempotencyKey: `turn:${owner.turnId}:event:final-rejected:${stepId}`, sequence: "40", payload: { code: "business_precondition_failed",
      blocker: "child_tasks_pending", taskId: owner.rootTaskId, rootBudgetWaitHandoff: rootChildPendingBudgetWaitHandoff(stepId) } },
  { id: "event-completed", ...owner, type: "step.completed", taskId: owner.rootTaskId, correlationId: stepId, itemId: null,
    idempotencyKey: `turn:${owner.turnId}:event:step-completed:${stepId}`, sequence: "41", payload: { stepId, status: "completed", taskId: owner.rootTaskId } },
]
function client(stepRows: readonly Record<string, unknown>[], eventRows: readonly Record<string, unknown>[]) {
  const calls: Array<{ sql: string; values: readonly unknown[] }> = []
  return { calls, query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    calls.push({ sql, values })
    return { rows: sql.includes('FROM "agent_steps"') ? stepRows : eventRows, rowCount: 0 }
  }) }
}

describe("Root budget Wait handoff admission", () => {
  it("reads exact lifecycle candidates and accepts only one scoped, ordered receipt pair", async () => {
    const db = client([priorStep], lifecycle())
    await expect(readRootChildPendingBudgetWaitHandoff(db as never, owner as never, 4)).resolves.toBe(true)
    expect(db.calls[0]?.values).toEqual([owner.sessionId, owner.turnId, owner.rootTaskId, 3])
    expect(db.calls[1]?.values).toEqual([owner.sessionId, owner.turnId, owner.rootTaskId, stepId])
    expect(db.calls[1]?.sql).toContain('"type" IN (\'final.rejected\', \'step.completed\')')
    expect(db.calls[1]?.sql).not.toContain('"idempotencyKey" =')
  })

  it("rejects wrong-key duplicates, foreign scope and cross-attempt Steps", async () => {
    const duplicate = [...lifecycle(), { ...lifecycle()[0], id: "event-duplicate", idempotencyKey: "unexpected" }]
    await expect(readRootChildPendingBudgetWaitHandoff(client([priorStep], duplicate) as never, owner as never, 4))
      .rejects.toThrow("root_budget_wait_handoff_lifecycle_invalid")
    const foreign = lifecycle().map(event => ({ ...event, turnId: "foreign-turn" }))
    await expect(readRootChildPendingBudgetWaitHandoff(client([priorStep], foreign) as never, owner as never, 4))
      .rejects.toThrow("root_budget_wait_handoff_lifecycle_invalid")
    await expect(readRootChildPendingBudgetWaitHandoff(client([{ ...priorStep, attempt: 2 }], lifecycle()) as never, owner as never, 4))
      .rejects.toThrow("root_budget_wait_handoff_step_invalid")
  })

  it("treats ordinary completed Steps and absent prior Steps as legacy admission", async () => {
    await expect(readRootChildPendingBudgetWaitHandoff(client([], []) as never, owner as never, 4)).resolves.toBe(false)
    const completedOnly = [{ id: "event-completed", ...owner, type: "step.completed", taskId: owner.rootTaskId, correlationId: stepId,
      itemId: null, idempotencyKey: `turn:${owner.turnId}:event:step-completed:${stepId}`, sequence: "41", payload: { stepId, status: "completed", taskId: owner.rootTaskId } }]
    await expect(readRootChildPendingBudgetWaitHandoff(client([priorStep], completedOnly) as never, owner as never, 4)).resolves.toBe(false)
  })
})
