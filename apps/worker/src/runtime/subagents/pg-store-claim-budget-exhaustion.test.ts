import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Queryable } from "./pg-store-persistence.js"
import { admitQueuedChildRetryOrFail } from "./pg-store-claim-budget-exhaustion.js"
import { TASK_GRAPH_SHARED_STEP_BUDGET_FAILURE_REASON } from "../planning/task-graph-transition-rules.js"

const lifecycle = vi.hoisted(() => ({ prepare: vi.fn(), persist: vi.fn(), reconcile: vi.fn(), deleteDispatch: vi.fn() }))
const capacity = vi.hoisted(() => ({ check: vi.fn() }))
vi.mock("./task-graph-pg-lifecycle.js", () => ({
  prepareGraphTransition: lifecycle.prepare, persistGraphTransition: lifecycle.persist,
  reconcileGraphDependents: lifecycle.reconcile, deleteGraphDispatch: lifecycle.deleteDispatch,
}))
vi.mock("../turns/turn-engine-root-step-reservations.js", async importOriginal => ({
  ...await importOriginal<typeof import("../turns/turn-engine-root-step-reservations.js")>(),
  childRetryClaimHasCapacity: capacity.check,
}))

const input = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1",
  taskId: "child-1", attemptCount: 1, now: new Date("2026-12-11T12:00:00Z") }
const preparedGraph = { scope: { userId: input.userId, sessionId: input.sessionId, turnId: input.turnId,
  rootTaskId: input.rootTaskId, parentTaskId: input.rootTaskId } }

function clientWithUpdate(rowCount: number, order: string[] = []) {
  const statements: Array<{ sql: string; params?: unknown[] }> = []
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    statements.push({ sql, params })
    order.push(sql.startsWith("UPDATE") ? "update" : "query")
    return { rows: [], rowCount }
  })
  return { client: { query } as unknown as Queryable, query, order, statements }
}

beforeEach(() => {
  capacity.check.mockReset().mockResolvedValue(false)
  lifecycle.prepare.mockReset().mockResolvedValue(preparedGraph)
  lifecycle.persist.mockReset().mockResolvedValue(undefined)
  lifecycle.reconcile.mockReset().mockResolvedValue(undefined)
  lifecycle.deleteDispatch.mockReset().mockResolvedValue(undefined)
})

describe("budget rejected child retry terminalization", () => {
  it("checks the exact budget snapshot then fails the queued retry and reconciles dependents", async () => {
    const order: string[] = []
    capacity.check.mockImplementation(async () => { order.push("capacity"); return false })
    lifecycle.prepare.mockImplementation(async () => { order.push("prepare"); return preparedGraph })
    lifecycle.deleteDispatch.mockImplementation(async () => { order.push("delete") })
    lifecycle.persist.mockImplementation(async () => { order.push("persist") })
    lifecycle.reconcile.mockImplementation(async () => { order.push("reconcile") })
    const fake = clientWithUpdate(1, order)
    await expect(admitQueuedChildRetryOrFail(fake.client, input)).resolves.toBe(false)
    expect(capacity.check).toHaveBeenCalledWith(fake.client, { userId: input.userId, sessionId: input.sessionId,
      turnId: input.turnId, rootTaskId: input.rootTaskId })
    expect(lifecycle.prepare).toHaveBeenCalledWith(fake.client, { taskId: input.taskId, sessionId: input.sessionId,
      type: "task.failed", attemptCount: 1, failureReason: TASK_GRAPH_SHARED_STEP_BUDGET_FAILURE_REASON })
    const { sql, params } = fake.statements[0]!
    expect(sql).toContain('task."status" = \'queued\' AND task."attemptCount" = $5 AND task."maxAttempts" > $5')
    expect(sql).toContain('task."leaseOwner" IS NULL AND task."leaseExpiresAt" IS NULL')
    expect(sql).toContain('AND turn."userId" = $6 AND turn."rootTaskId" = $4')
    expect(sql).toContain('"failureReason" = $7')
    expect(sql).toContain('"completedAt" = $8, "updatedAt" = $8')
    const placeholders = [...new Set([...sql.matchAll(/\$(\d+)/g)].map(match => Number(match[1])))].sort((a, b) => a - b)
    expect(placeholders).toEqual(Array.from({ length: params?.length ?? 0 }, (_, index) => index + 1))
    expect(params).toEqual([input.taskId, input.sessionId, input.turnId, input.rootTaskId, input.attemptCount,
      input.userId, TASK_GRAPH_SHARED_STEP_BUDGET_FAILURE_REASON, input.now])
    expect(lifecycle.deleteDispatch).toHaveBeenCalledWith(fake.client, input.sessionId, input.taskId)
    expect(lifecycle.persist).toHaveBeenCalledWith(fake.client, preparedGraph, input.now)
    expect(lifecycle.reconcile).toHaveBeenCalledWith(fake.client, preparedGraph.scope, input.now)
    expect(order).toEqual(["capacity", "prepare", "update", "delete", "persist", "reconcile"])
  })

  it("rolls back by throwing when the exact retry fence no longer matches", async () => {
    const fake = clientWithUpdate(0)
    await expect(admitQueuedChildRetryOrFail(fake.client, input)).rejects.toThrow("child_retry_budget_terminal_fence_lost")
    expect(lifecycle.deleteDispatch).not.toHaveBeenCalled()
    expect(lifecycle.persist).not.toHaveBeenCalled()
    expect(lifecycle.reconcile).not.toHaveBeenCalled()
  })

  it.each([null, { blocked: true }])("fails closed when the durable graph transition is unavailable: %j", async graph => {
    lifecycle.prepare.mockResolvedValue(graph)
    const fake = clientWithUpdate(1)
    await expect(admitQueuedChildRetryOrFail(fake.client, input)).rejects.toThrow("child_retry_budget_graph_transition_unavailable")
    expect(fake.query).not.toHaveBeenCalled()
  })

  it("propagates lifecycle failures so the caller transaction cannot ACK the claim", async () => {
    lifecycle.reconcile.mockRejectedValue(new Error("graph_reconcile_failed"))
    const fake = clientWithUpdate(1)
    await expect(admitQueuedChildRetryOrFail(fake.client, input)).rejects.toThrow("graph_reconcile_failed")
    expect(lifecycle.persist).toHaveBeenCalledOnce()
    expect(lifecycle.reconcile).toHaveBeenCalledOnce()
  })

  it("keeps the retry when the production projection admits its two-Step reservation", async () => {
    capacity.check.mockResolvedValue(true)
    const fake = clientWithUpdate(0)
    await expect(admitQueuedChildRetryOrFail(fake.client, input)).resolves.toBe(true)
    expect(fake.query).not.toHaveBeenCalled()
    expect(lifecycle.prepare).not.toHaveBeenCalled()
  })
})
