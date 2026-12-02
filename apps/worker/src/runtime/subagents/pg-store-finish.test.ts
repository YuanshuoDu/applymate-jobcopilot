import { beforeEach, describe, expect, it, vi } from "vitest"
import type pg from "pg"
import { finishSubagentTask } from "./pg-store-finish.js"
import type { PgSubagentPool } from "./types.js"

const mocks = vi.hoisted(() => ({
  prepareTaskGraphFinish: vi.fn(),
  hasActiveSubagentDescendants: vi.fn(),
  interruptMatchingInSession: vi.fn(),
  taskGraphDeadlineLive: vi.fn(),
  lockScheduledGateFinish: vi.fn(),
  durableWaitHandoff: vi.fn(),
  lockDependencyPark: vi.fn(),
  persistGraphTransition: vi.fn(),
  reconcileGraphDependents: vi.fn(),
}))

vi.mock("./pg-store-lifecycle.js", () => ({ prepareTaskGraphFinish: mocks.prepareTaskGraphFinish }))
vi.mock("./durable-subagent-wait-handoff.js", () => ({ handoffDurableSubagentWaitWithGraph: mocks.durableWaitHandoff }))
vi.mock("./pg-store-descendant-completion.js", () => ({ hasActiveSubagentDescendants: mocks.hasActiveSubagentDescendants }))
vi.mock("./pg-store-subtree-interrupt.js", () => ({ interruptMatchingInSession: mocks.interruptMatchingInSession }))
vi.mock("./pg-store-claim.js", () => ({ taskGraphDeadlineLive: mocks.taskGraphDeadlineLive }))
vi.mock("./pg-store-gate-finish.js", () => ({ lockScheduledGateFinish: mocks.lockScheduledGateFinish }))
vi.mock("./reviewed-fill-dependency-wait-settlement.js", () => ({ lockReviewedFillDependencyPark: mocks.lockDependencyPark }))
vi.mock("./task-graph-pg-lifecycle.js", async importOriginal => ({
  ...await importOriginal<typeof import("./task-graph-pg-lifecycle.js")>(),
  persistGraphTransition: mocks.persistGraphTransition,
  reconcileGraphDependents: mocks.reconcileGraphDependents,
}))

const now = new Date("2026-11-13T10:00:00.000Z")
const liveTask = {
  id: "parent-1", userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1",
  parentTaskId: "root-1", path: "/root-1/parent-1", taskType: "job_discovery", role: "scout",
  status: "running", leaseOwner: "worker-1", attemptCount: 1, maxAttempts: 3,
  leaseExpiresAt: new Date("2026-11-13T10:01:00.000Z"), absoluteDeadlineAt: null,
  interruptRequestedAt: null, result: null, failureReason: null,
}

function fakePool(taskRows: readonly Record<string, unknown>[] = [liveTask]) {
  const calls: Array<[string, unknown[]?]> = []
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push([sql, params])
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK" || sql.includes("set_config")) return { rows: [], rowCount: 0 }
      if (sql.startsWith('SELECT "id", "userId", "status" FROM "agent_sessions"') && sql.includes("FOR UPDATE")) {
        return { rows: [{ id: "session-1", userId: "user-1", status: "running" }], rowCount: 1 }
      }
      if (sql.startsWith('SELECT task.*, session."userId" AS "userId"')) return { rows: taskRows, rowCount: taskRows.length }
      if (sql.startsWith('SELECT clock_timestamp() AS "checkedAt"')) return { rows: [{ checkedAt: now }], rowCount: 1 }
      if (sql.startsWith('UPDATE "sub_agent_tasks"')) return { rows: [], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    }),
    release: vi.fn(),
  }
  return { pool: { connect: vi.fn().mockResolvedValue(client) } as unknown as PgSubagentPool, client, calls }
}

function input(overrides: Record<string, unknown> = {}) {
  return { taskId: "parent-1", sessionId: "session-1", ownerId: "worker-1", attemptCount: 1,
    status: "completed" as const, result: { ok: true }, now, ...overrides }
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.prepareTaskGraphFinish.mockImplementation(async (_client: pg.PoolClient, value: { status: string; result: unknown }) => ({
    graph: null, status: value.status, result: value.result,
  }))
  mocks.hasActiveSubagentDescendants.mockResolvedValue(false)
  mocks.interruptMatchingInSession.mockResolvedValue(0)
  mocks.taskGraphDeadlineLive.mockResolvedValue(true)
  mocks.lockScheduledGateFinish.mockResolvedValue(true)
  mocks.durableWaitHandoff.mockResolvedValue(undefined)
  mocks.lockDependencyPark.mockResolvedValue(null)
})

describe("reviewed dependency-parked Fill finish", () => {
  const reviewed = { ...liveTask, role: "application_filler", taskType: "application_fill_for_review" }
  const graphScope = { userId: reviewed.userId, sessionId: reviewed.sessionId, turnId: reviewed.turnId,
    rootTaskId: reviewed.rootTaskId, parentTaskId: reviewed.rootTaskId }
  const graph = { scope: graphScope, taskId: reviewed.id, duplicate: false, event: { type: "task.completed", nodeKey: "fill" },
    state: { nodes: [{ key: "fill", taskId: reviewed.id, status: "completed" }] } }

  it("locks Turn and Root before graph or filler and settles only after the actual terminal writes", async () => {
    const db = fakePool([reviewed])
    const settle = vi.fn(async () => { await db.client.query("fixture observed dependency settlement") })
    mocks.lockDependencyPark.mockImplementation(async (client: pg.PoolClient) => {
      await client.query("fixture observed Turn and Root locks")
      return settle
    })
    mocks.prepareTaskGraphFinish.mockImplementation(async (client: pg.PoolClient) => {
      await client.query("fixture observed graph locks")
      return { graph, status: "completed", result: { status: "filled_for_user_review" } }
    })
    mocks.persistGraphTransition.mockImplementation(async (client: pg.PoolClient) => { await client.query("fixture observed graph completion") })
    mocks.reconcileGraphDependents.mockImplementation(async (client: pg.PoolClient) => { await client.query("fixture observed graph reconciliation") })
    await expect(finishSubagentTask(db.pool, input())).resolves.toBe("completed")
    expect(mocks.lockDependencyPark).toHaveBeenCalledWith(db.client, { userId: reviewed.userId, sessionId: reviewed.sessionId,
      turnId: reviewed.turnId, rootTaskId: reviewed.rootTaskId, fillerTaskId: reviewed.id, ownerId: "worker-1", attemptCount: 1 })
    expect(settle).toHaveBeenCalledExactlyOnceWith(now)
    const sql = db.calls.map(([statement]) => statement)
    const order = [sql.findIndex(s => s.includes('FROM "agent_sessions"') && s.includes("FOR UPDATE")),
      sql.indexOf("fixture observed Turn and Root locks"), sql.indexOf("fixture observed graph locks"),
      sql.findIndex(s => s.includes("FOR UPDATE OF task")), sql.findIndex(s => s.startsWith('UPDATE "sub_agent_tasks"')),
      sql.indexOf("fixture observed graph completion"), sql.indexOf("fixture observed graph reconciliation"),
      sql.indexOf("fixture observed dependency settlement"), sql.indexOf("COMMIT")]
    expect(order[0]).toBeGreaterThan(-1)
    expect(order.every((index, i) => i === 0 || index > order[i - 1]!)).toBe(true)
  })

  it.each([null, { ...graph, duplicate: true }, { ...graph, state: { nodes: [] } }])(
    "keeps the dependency unsettled without a confirmed exact graph completion", async graphResult => {
      const db = fakePool([reviewed]), settle = vi.fn()
      mocks.lockDependencyPark.mockResolvedValue(settle)
      mocks.prepareTaskGraphFinish.mockResolvedValue({ graph: graphResult, status: "completed", result: {} })
      await expect(finishSubagentTask(db.pool, input())).resolves.toBe("completed")
      expect(settle).not.toHaveBeenCalled()
    },
  )

  it("rolls the child finish back if the Wait receipt write is unconfirmed", async () => {
    const db = fakePool([reviewed])
    mocks.lockDependencyPark.mockResolvedValue(vi.fn().mockRejectedValue(new Error("reviewed_fill_dependency_settlement_unconfirmed")))
    mocks.prepareTaskGraphFinish.mockResolvedValue({ graph, status: "completed", result: {} })
    await expect(finishSubagentTask(db.pool, input())).rejects.toThrow("reviewed_fill_dependency_settlement_unconfirmed")
    expect(db.calls.some(([sql]) => sql === "COMMIT")).toBe(false)
    expect(db.calls.at(-1)?.[0]).toBe("ROLLBACK")
  })
})

describe("parent finish with descendants", () => {
  it("returns typed children-pending before any completion or mailbox writes", async () => {
    const db = fakePool()
    mocks.hasActiveSubagentDescendants.mockImplementation(async (client: Pick<pg.PoolClient, "query">) => {
      await client.query("WITH RECURSIVE descendants", [])
      return true
    })

    await expect(finishSubagentTask(db.pool, input())).resolves.toEqual({ status: "children_pending" })

    const sql = db.calls.map(([statement]) => statement)
    const taskLock = sql.findIndex(statement => statement.includes("FOR UPDATE OF task"))
    const clock = sql.findIndex(statement => statement.startsWith('SELECT clock_timestamp() AS "checkedAt"'))
    const barrier = sql.findIndex(statement => statement.includes("WITH RECURSIVE descendants"))
    expect(taskLock).toBeGreaterThan(-1)
    expect(clock).toBeGreaterThan(taskLock)
    expect(barrier).toBeGreaterThan(clock)
    expect(sql.some(statement => statement.startsWith('UPDATE "sub_agent_tasks"'))).toBe(false)
    expect(sql.some(statement => statement.includes('UPDATE "agent_mailbox_messages"') || statement.includes('INSERT INTO "agent_events"'))).toBe(false)
    expect(mocks.interruptMatchingInSession).not.toHaveBeenCalled()
    expect(db.client.release).toHaveBeenCalledOnce()
  })

  it("keeps stale lease loss distinct from a valid descendant wait", async () => {
    const stale = { ...liveTask, leaseOwner: "new-owner" }
    const db = fakePool([stale])

    await expect(finishSubagentTask(db.pool, input())).resolves.toBeNull()
    expect(mocks.hasActiveSubagentDescendants).not.toHaveBeenCalled()
  })

  it("uses a registered durable wait before the generic TaskGraph finish receipt", async () => {
    const db = fakePool()
    mocks.durableWaitHandoff.mockResolvedValue({ waitId: "wait-row-1", handoff: "suspended", waitStatus: "waiting", idempotent: false })

    await expect(finishSubagentTask(db.pool, input({ status: "waiting" }))).resolves.toBe("waiting")

    expect(mocks.durableWaitHandoff).toHaveBeenCalledOnce()
    expect(mocks.prepareTaskGraphFinish).not.toHaveBeenCalled()
    expect(db.calls.some(([sql]) => sql.includes("leaseSegmentStartedAt"))).toBe(true)
  })

  it("uses the generic finish path only when a durable wait is absent", async () => {
    const db = fakePool()
    const order: string[] = []
    mocks.durableWaitHandoff.mockImplementation(async () => { order.push("durable-wait"); return undefined })
    mocks.prepareTaskGraphFinish.mockImplementation(async (_client: pg.PoolClient, value: { status: string; result: unknown }) => {
      order.push("generic-finish")
      return { graph: null, status: value.status, result: value.result }
    })

    await expect(finishSubagentTask(db.pool, input({ status: "waiting" }))).resolves.toBe("waiting")

    expect(order).toEqual(["durable-wait", "generic-finish"])
    expect(mocks.prepareTaskGraphFinish).toHaveBeenCalledOnce()
  })

  it("interrupts descendants in the same transaction after a terminal failure", async () => {
    const db = fakePool()
    mocks.prepareTaskGraphFinish.mockResolvedValue({ graph: null, status: "failed", failureReason: "unverified", result: null })

    await expect(finishSubagentTask(db.pool, input())).resolves.toBe("failed")

    const updateIndex = db.calls.findIndex(([sql]) => sql.startsWith('UPDATE "sub_agent_tasks"'))
    expect(updateIndex).toBeGreaterThan(-1)
    expect(mocks.interruptMatchingInSession).toHaveBeenCalledWith(db.client, {
      sessionId: "session-1", rootTaskId: "root-1", targetPath: "/root-1/parent-1",
    }, "user-1", now)
    expect(db.calls.at(-1)?.[0]).toBe("COMMIT")
  })

  it("preserves descendants when a retryable failure is queued", async () => {
    const db = fakePool()

    await expect(finishSubagentTask(db.pool, input({ status: "failed", retryDisposition: "retryable" }))).resolves.toBe("retrying")

    expect(mocks.hasActiveSubagentDescendants).not.toHaveBeenCalled()
    expect(mocks.interruptMatchingInSession).not.toHaveBeenCalled()
  })
})
