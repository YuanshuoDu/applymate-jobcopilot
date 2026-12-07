import { describe, expect, it, vi } from "vitest"
import { readAndLockRootBudgetWaitTree, rootBudgetWaitTaskState, sameRootBudgetWaitTasks, type RootBudgetWaitTaskRow } from "./root-budget-wait-consumer-tree.js"

const scope = { sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" }
const lease = { sessionId: scope.sessionId, turnId: scope.turnId, userId: "user-1", ownerId: "owner-1", leaseVersion: 1,
  leaseStartedAt: new Date("2026-12-07T10:00:00Z"), leaseExpiresAt: new Date("2026-12-07T11:00:00Z") }
function task(id: string, values: Partial<RootBudgetWaitTaskRow> = {}): RootBudgetWaitTaskRow {
  return { id, parentTaskId: scope.rootTaskId, ...scope, status: "completed", role: "researcher", directTaskId: id, depth: 1, cycle: false, ...values }
}
function clientFor(rows: RootBudgetWaitTaskRow[], refreshed = rows) {
  let treeCalls = 0
  const client = { query: vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes("WITH RECURSIVE tree AS")) return { rows: treeCalls++ === 0 ? rows : refreshed }
    if (sql.includes('FROM "sub_agent_tasks" WHERE "id" = ANY')) return { rows: rows.map(row => ({ id: row.id })), params }
    throw new Error("unexpected query")
  }) }
  return { client, get treeCalls() { return treeCalls } }
}

describe("root budget wait task tree", () => {
  it("locks exact child IDs and rereads the same scoped tree", async () => {
    const rows = [task("child-a"), task("child-desc", { parentTaskId: "child-a", directTaskId: "child-a", depth: 2, role: "analyst" })]
    const fake = clientFor(rows)
    await expect(readAndLockRootBudgetWaitTree(fake.client as never, lease, scope.rootTaskId)).resolves.toEqual(rows)
    expect(fake.treeCalls).toBe(2)
    expect(fake.client.query.mock.calls[1]?.[1]).toEqual([["child-a", "child-desc"]])
    expect(fake.client.query.mock.calls[1]?.[0]).toContain('ORDER BY "id" FOR UPDATE')
  })

  it("rejects scope drift and a changed tree after locking", async () => {
    const foreign = clientFor([task("child-a", { turnId: "foreign-turn" })])
    await expect(readAndLockRootBudgetWaitTree(foreign.client as never, lease, scope.rootTaskId)).rejects.toThrow("root_budget_wait_task_tree_invalid")
    const changed = clientFor([task("child-a")], [task("child-b")])
    await expect(readAndLockRootBudgetWaitTree(changed.client as never, lease, scope.rootTaskId)).rejects.toThrow("root_budget_wait_task_tree_changed")
  })

  it("keeps a completed parent incomplete while a descendant is running", () => {
    const rows = [task("child-a"), task("child-desc", { parentTaskId: "child-a", directTaskId: "child-a", depth: 2, role: "analyst", status: "running" })]
    const state = rootBudgetWaitTaskState(["child-a"], rows)
    expect(state.scopeChanged).toBe(false)
    expect(state.expected[0]).toMatchObject({ status: "completed", subtreeComplete: false, pendingDescendantCount: 1 })
  })

  it("marks an added waitable direct child as a scope conflict but ignores terminal history", () => {
    const rows = [task("child-a"), task("child-b", { status: "running" }), task("old-child", { status: "failed" })]
    expect(rootBudgetWaitTaskState(["child-a"], rows).scopeChanged).toBe(true)
    expect(rootBudgetWaitTaskState(["child-a"], [rows[0]!, rows[2]!]).scopeChanged).toBe(false)
  })

  it("rejects missing targets and compares only durable structural fields", () => {
    expect(() => rootBudgetWaitTaskState(["missing"], [task("child-a")])).toThrow("root_budget_wait_target_scope_changed")
    const state = rootBudgetWaitTaskState(["child-a"], [task("child-a")])
    expect(sameRootBudgetWaitTasks(state.expected, [{ ...state.expected[0]!, resultSummary: "untrusted", failureReason: "untrusted" }])).toBe(true)
  })
})
