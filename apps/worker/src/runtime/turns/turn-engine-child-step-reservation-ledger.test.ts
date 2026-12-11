import { describe, expect, it, vi } from "vitest"
import type pg from "pg"
import { TASK_GRAPH_TEMPLATES } from "../subagents/task-graph-template-definitions.js"
import {
  CHILD_STEP_RESERVATION_LIMIT, CHILD_STEP_RESERVATION_POLICY, childStepReservationRequired,
  finishChildStepAttempt, holdExpiredChildStepAttempt, markChildStepAttemptClaimed,
  readChildStepReservationProjection, taskGraphChildStepReservationPolicy,
} from "./turn-engine-child-step-reservation-ledger.js"

type Queryable = Pick<pg.PoolClient, "query">
const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" }
const task = { rootTaskId: scope.rootTaskId, parentTaskId: scope.rootTaskId, role: "scout", taskType: "job_discovery",
  allowedActions: [...TASK_GRAPH_TEMPLATES.scout.allowedActions] }
function client(results: readonly Record<string, unknown>[]) {
  let index = 0
  const query = vi.fn(async (_sql: string, _values?: readonly unknown[]) => results[index++] ?? { rows: [], rowCount: 0 })
  return { queryable: { query } as unknown as Queryable, query }
}

describe("TaskGraph child Step reservation policy", () => {
  it("requires the direct Scout contract even when its action list is missing or changed", () => {
    expect(childStepReservationRequired("scout", "job_discovery", [])).toBe(true)
    expect(childStepReservationRequired("scout", "job_discovery", ["jobs.get"])).toBe(true)
    expect(childStepReservationRequired("analyst", TASK_GRAPH_TEMPLATES.analyst.taskType, TASK_GRAPH_TEMPLATES.analyst.allowedActions)).toBe(false)
    expect(taskGraphChildStepReservationPolicy("analyst", TASK_GRAPH_TEMPLATES.analyst)).toBeNull()
  })

  it("issues only the versioned policy for the exact server Scout template", () => {
    expect(taskGraphChildStepReservationPolicy("scout", TASK_GRAPH_TEMPLATES.scout)).toBe(CHILD_STEP_RESERVATION_POLICY)
    expect(taskGraphChildStepReservationPolicy("scout", { ...TASK_GRAPH_TEMPLATES.scout, allowedActions: ["jobs.search", "jobs.get"] })).toBeNull()
    expect(CHILD_STEP_RESERVATION_LIMIT).toBe(2)
  })
})

describe("durable child attempt reservations", () => {
  it("claims a fresh reservation only for the exact running attempt", async () => {
    const f = client([
      { rows: [{ state: "reserved", claimedAt: null, attemptCount: 1, status: "running", ...task }], rowCount: 1 },
      { rows: [], rowCount: 1 },
    ])
    await expect(markChildStepAttemptClaimed(f.queryable, scope, "child-1", 1, false)).resolves.toBe(true)
    expect(f.query).toHaveBeenCalledTimes(2)
    expect(f.query.mock.calls[1]?.[0]).toContain('"claimedAt" IS NULL')
  })

  it("keeps a durable same-attempt resume on its claimed reservation", async () => {
    const f = client([{ rows: [{ state: "reserved", claimedAt: new Date(), attemptCount: 2, status: "running", ...task }], rowCount: 1 }])
    await expect(markChildStepAttemptClaimed(f.queryable, scope, "child-1", 2, true)).resolves.toBe(true)
    expect(f.query).toHaveBeenCalledTimes(1)
  })

  it("rolls back a mismatched claim before mutating the reservation", async () => {
    const f = client([{ rows: [{ state: "reserved", claimedAt: null, attemptCount: 2, status: "running", ...task }], rowCount: 1 }])
    await expect(markChildStepAttemptClaimed(f.queryable, scope, "child-1", 1, false))
      .rejects.toThrow("root_child_step_reservation_history_invalid")
    expect(f.query).toHaveBeenCalledTimes(1)
  })

  it("requires a terminal result before release and reserves a full fresh retry attempt", async () => {
    const empty = client([])
    await expect(finishChildStepAttempt(empty.queryable, scope, "child-1", 1, "running"))
      .rejects.toThrow("root_child_step_reservation_history_invalid")
    expect(empty.query).not.toHaveBeenCalled()

    const retry = client([{ rows: [], rowCount: 1 }, { rows: [], rowCount: 1 }])
    await expect(finishChildStepAttempt(retry.queryable, scope, "child-1", 1, "failed", 2)).resolves.toBeUndefined()
    expect(retry.query).toHaveBeenCalledTimes(2)
    expect(retry.query.mock.calls[1]?.[1]).toContain(2)
  })

  it("holds an expired claimed attempt instead of refunding its unused Steps", async () => {
    const f = client([{ rows: [], rowCount: 1 }])
    await expect(holdExpiredChildStepAttempt(f.queryable, scope, "child-1", 3)).resolves.toBeUndefined()
    expect(f.query.mock.calls[0]?.[0]).toContain('"claimedAt" IS NOT NULL')
    expect(f.query.mock.calls[0]?.[0]).toContain("\"state\" = 'reserved'")
  })

  it("fails closed when an active direct Scout has no trusted TaskGraph reservation", async () => {
    const f = client([{ rows: [], rowCount: 0 }, { rows: [{ id: "child-1" }], rowCount: 1 }])
    await expect(readChildStepReservationProjection(f.queryable, scope))
      .rejects.toThrow("root_child_step_reservation_history_invalid")
    expect(f.query).toHaveBeenCalledTimes(2)
  })
})
