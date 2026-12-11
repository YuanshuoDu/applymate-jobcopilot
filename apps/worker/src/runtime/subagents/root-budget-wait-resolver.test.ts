import { describe, expect, it } from "vitest"
import { planRootBudgetWaitResolution, summarizeRootBudgetWaitTrees } from "./root-budget-wait-resolver.js"
import { TASK_GRAPH_SHARED_STEP_BUDGET_FAILURE_REASON } from "../planning/task-graph-transition-rules.js"

const wait = { id: "wait-1", rootTaskId: "root-1", sessionId: "session-1", turnId: "turn-1", deadlineAt: new Date("2026-12-07T10:00:00.000Z") }
function task(id: string, parentTaskId: string | null, status: string, depth: number, branchId: string, completedAt: unknown,
  extra: Record<string, unknown> = {}) {
  return { id, parentTaskId, rootTaskId: wait.rootTaskId, sessionId: wait.sessionId, turnId: wait.turnId, status, role: "writer", depth,
    taskType: "writer", failureReason: null, storedDepth: depth + 1, branchId, cycle: false, completedAt, absoluteDeadlineAt: null, ...extra }
}

describe("root budget wait tree resolution", () => {
  it("keeps a failed direct child pending while its grandchild is active", () => {
    const result = summarizeRootBudgetWaitTrees(wait, ["child-1"], [
      task("child-1", wait.rootTaskId, "failed", 0, "child-1", new Date("2026-12-07T09:00:00Z")),
      task("grandchild-1", "child-1", "running", 1, "child-1", null),
    ])

    expect(result.drift).toBe(false)
    expect(result.tasks[0]).toMatchObject({ taskId: "child-1", status: "failed", subtreeComplete: false, pendingDescendantCount: 1,
      resultSummary: null, failureReason: null })
    expect(result.allCompleteByDeadline).toBe(false)
  })

  it("detects a new waitable direct child outside the immutable target manifest", () => {
    const result = summarizeRootBudgetWaitTrees(wait, ["child-1"], [
      task("child-1", wait.rootTaskId, "completed", 0, "child-1", new Date("2026-12-07T09:00:00Z")),
      task("child-2", wait.rootTaskId, "queued", 0, "child-2", null),
    ])

    expect(result.drift).toBe(true)
    expect(result.tasks.map(row => row.taskId)).toEqual(["child-1"])
  })

  it("maps only the exact terminal Scout budget reason to the safe parent-Wait code", () => {
    const budget = summarizeRootBudgetWaitTrees(wait, ["child-1"], [
      task("child-1", wait.rootTaskId, "failed", 0, "child-1", new Date("2026-12-07T09:00:00Z"),
        { role: "scout", taskType: "job_discovery", failureReason: TASK_GRAPH_SHARED_STEP_BUDGET_FAILURE_REASON }),
    ])
    const other = summarizeRootBudgetWaitTrees(wait, ["child-1"], [
      task("child-1", wait.rootTaskId, "failed", 0, "child-1", new Date("2026-12-07T09:00:00Z"),
        { role: "scout", taskType: "job_discovery", failureReason: "provider_error" }),
    ])

    expect(budget.tasks[0]).toMatchObject({ status: "failed", role: "scout", failureReason: null, failureCode: "budget_exhausted" })
    expect(other.tasks[0]).not.toHaveProperty("failureCode")
  })

  it("requires durable completion timestamps to prove readiness by the deadline", () => {
    const before = summarizeRootBudgetWaitTrees(wait, ["child-1"], [
      task("child-1", wait.rootTaskId, "completed", 0, "child-1", new Date("2026-12-07T09:59:59Z")),
    ])
    const after = summarizeRootBudgetWaitTrees(wait, ["child-1"], [
      task("child-1", wait.rootTaskId, "completed", 0, "child-1", new Date("2026-12-07T10:00:01Z")),
    ])
    const missing = summarizeRootBudgetWaitTrees(wait, ["child-1"], [
      task("child-1", wait.rootTaskId, "completed", 0, "child-1", null),
    ])

    expect(before.allCompleteByDeadline).toBe(true)
    expect(after.allCompleteByDeadline).toBe(false)
    expect(missing.allCompleteByDeadline).toBe(false)
  })

  it("uses the earliest task SLA even when a late terminal timestamp precedes the server Wait deadline", () => {
    const result = summarizeRootBudgetWaitTrees(wait, ["child-1"], [
      task("child-1", wait.rootTaskId, "completed", 0, "child-1", new Date("2026-12-07T09:40:00Z"),
        { absoluteDeadlineAt: new Date("2026-12-07T09:30:00Z") }),
    ])

    expect(result.earliestTaskDeadline).toEqual(new Date("2026-12-07T09:30:00Z"))
    expect(result.allCompleteByDeadline).toBe(false)
  })

  it("applies descendant SLAs to terminal-parent subtrees", () => {
    const result = summarizeRootBudgetWaitTrees(wait, ["child-1"], [
      task("child-1", wait.rootTaskId, "failed", 0, "child-1", new Date("2026-12-07T09:00:00Z")),
      task("grandchild-1", "child-1", "completed", 1, "child-1", new Date("2026-12-07T09:50:00Z"),
        { absoluteDeadlineAt: new Date("2026-12-07T09:45:00Z") }),
    ])

    expect(result.tasks[0]?.subtreeComplete).toBe(true)
    expect(result.earliestTaskDeadline).toEqual(new Date("2026-12-07T09:45:00Z"))
    expect(result.allCompleteByDeadline).toBe(false)
  })

  it("times out a completed subtree whose target SLA was missed", () => {
    expect(planRootBudgetWaitResolution({ priorStatus: null, drift: false, allComplete: true, allCompleteByDeadline: false,
      deadlineAt: new Date("2026-12-07T09:30:00Z"), checkedAt: new Date("2026-12-07T09:50:00Z") })).toBe("timed_out")
  })

  it("accepts a delayed scan only when durable completions prove every deadline was met", () => {
    expect(planRootBudgetWaitResolution({ priorStatus: null, drift: false, allComplete: true, allCompleteByDeadline: true,
      deadlineAt: new Date("2026-12-07T09:30:00Z"), checkedAt: new Date("2026-12-07T10:30:00Z") })).toBe("ready")
  })

  it.each([
    ["foreign Turn", { turnId: "turn-foreign" }],
    ["stale stored depth", { storedDepth: 8 }],
    ["cycle", { cycle: true }],
  ])("fails closed on %s", (_label, extra) => {
    expect(() => summarizeRootBudgetWaitTrees(wait, ["child-1"], [
      task("child-1", wait.rootTaskId, "completed", 0, "child-1", new Date("2026-12-07T09:00:00Z"), extra),
    ])).toThrow("Root budget wait is unavailable")
  })

  it.each(["taskType", "failureReason"] as const)("fails closed when durable task %s is absent", key => {
    const row = task("child-1", wait.rootTaskId, "failed", 0, "child-1", new Date("2026-12-07T09:00:00Z"))
    delete (row as Record<string, unknown>)[key]
    expect(() => summarizeRootBudgetWaitTrees(wait, ["child-1"], [row])).toThrow("Root budget wait is unavailable")
  })
})
