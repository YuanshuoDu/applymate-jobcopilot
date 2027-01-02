import { describe, expect, it, vi } from "vitest"

import { spawnScoutAnalystAndWait } from "./root-orchestration.js"
import { ROLE_RESULT_SCHEMA } from "./role-results.js"
import type { AgentTreeManager } from "./manager.js"
import type { SubagentTaskRecord } from "./types.js"
import { ROOT_CHILD_STEP_BUDGET_ENABLED_ENV } from "../turns/turn-engine-root-step-reservations.js"

function task(id: string, role: string): SubagentTaskRecord {
  return { id, userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", path: `/root-1/${id}`, depth: 1, role, taskType: `${role}.read`, status: "queued", goal: role, constraints: [], successCriteria: [], allowedActions: [], context: {}, expectedOutputSchema: {}, result: null, failureReason: null, attemptCount: 0, maxAttempts: 3, leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null, budgetSnapshot: {}, toolPolicySnapshot: {} }
}

describe("Scout/Analyst root orchestration", () => {
  it("fails closed before legacy root orchestration side effects under the strict budget flag", async () => {
    const previousFlag = process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV]
    process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV] = "true"
    try {
      const spawn = vi.fn()
      const dispatch = vi.fn()
      const wait = vi.fn()
      const manager = { supportsAtomicSpawn: vi.fn(() => true), spawn, spawnAtomic: vi.fn(), interruptSubtree: vi.fn() } as unknown as AgentTreeManager

      await expect(spawnScoutAnalystAndWait(manager, { wait }, {
        userId: "user-1", sessionId: "session-1", turnId: "turn-1", parentTaskId: "root-1",
        scoutGoal: "find jobs", analystGoal: "score jobs",
      }, dispatch, { stepId: "step-1", timeoutMs: 10_000, idempotencyKey: "strict-root" }))
        .rejects.toThrow("root_step_budget_task_graph_authority_required")
      expect(manager.supportsAtomicSpawn).not.toHaveBeenCalled()
      expect(spawn).not.toHaveBeenCalled()
      expect(manager.spawnAtomic).not.toHaveBeenCalled()
      expect(wait).not.toHaveBeenCalled()
      expect(dispatch).not.toHaveBeenCalled()
    } finally {
      if (previousFlag === undefined) delete process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV]
      else process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV] = previousFlag
    }
  })

  it("spawns and dispatches both roles concurrently, then uses durable wait", async () => {
    const tasks = [task("task-scout", "scout"), task("task-analyst", "analyst")] as const
    const spawn = vi.fn().mockResolvedValueOnce(tasks[0]).mockResolvedValueOnce(tasks[1])
    const manager = { spawn } as unknown as AgentTreeManager
    const dispatched: string[] = []
    let activeDispatches = 0
    let maxActiveDispatches = 0
    const wait = vi.fn(async (input: { targetTaskIds: readonly string[] }) => ({ waitId: "wait-1", status: "waiting" as const, deadlineAt: "2026-09-03T00:10:00.000Z", matchedTaskIds: [...input.targetTaskIds] }))
    const result = await spawnScoutAnalystAndWait(manager, { wait }, { userId: "user-1", sessionId: "session-1", turnId: "turn-1", parentTaskId: "root-1", scoutGoal: "find jobs", analystGoal: "score jobs" }, async current => { activeDispatches += 1; maxActiveDispatches = Math.max(maxActiveDispatches, activeDispatches); dispatched.push(current.id); await Promise.resolve(); activeDispatches -= 1 }, { stepId: "step-1", timeoutMs: 10_000, idempotencyKey: "wait-1" })
    expect(manager.spawn).toHaveBeenCalledTimes(2)
    expect(spawn.mock.calls.map(([spec]) => spec.expectedOutputSchema)).toEqual([
      { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" },
      { schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst" },
    ])
    expect(dispatched).toEqual(["task-scout", "task-analyst"])
    expect(maxActiveDispatches).toBe(2)
    expect(result.tasks.map(item => item.rootTaskId)).toEqual(["root-1", "root-1"])
    expect(wait).toHaveBeenCalledWith(expect.objectContaining({ targetTaskIds: ["task-scout", "task-analyst"], mode: "all" }))
    expect(result.wait.status).toBe("waiting")
  })

  it("atomically spawns both roles without calling the external dispatcher", async () => {
    const tasks = [task("task-scout", "scout"), task("task-analyst", "analyst")] as const
    const spawnAtomic = vi.fn()
      .mockResolvedValueOnce({ task: tasks[0], duplicate: false, atomic: true })
      .mockResolvedValueOnce({ task: tasks[1], duplicate: true, atomic: true })
    const manager = { supportsAtomicSpawn: vi.fn(() => true), spawnAtomic, interruptSubtree: vi.fn().mockResolvedValue(1) } as unknown as AgentTreeManager
    const dispatch = vi.fn(async () => undefined)
    const wait = vi.fn(async (input: { targetTaskIds: readonly string[] }) => ({ waitId: "wait-atomic", status: "ready" as const, deadlineAt: "2026-09-03T00:10:00.000Z", matchedTaskIds: [...input.targetTaskIds] }))

    const result = await spawnScoutAnalystAndWait(manager, { wait }, { userId: "user-1", sessionId: "session-1", turnId: "turn-1", parentTaskId: "root-1", scoutGoal: "find jobs", analystGoal: "score jobs" }, dispatch, { stepId: "step-1", timeoutMs: 10_000, idempotencyKey: "root-run" })

    expect(spawnAtomic.mock.calls.map(([, key]) => key)).toEqual(["root-run:scout", "root-run:analyst"])
    expect(dispatch).not.toHaveBeenCalled()
    expect(result.tasks.map(item => item.id)).toEqual(["task-scout", "task-analyst"])
    expect(wait).toHaveBeenCalledWith(expect.objectContaining({ targetTaskIds: ["task-scout", "task-analyst"], mode: "all" }))
    expect(result.wait.status).toBe("ready")
  })

  it("fails explicitly when an atomic spawn does not return its task", async () => {
    const spawnAtomic = vi.fn()
      .mockResolvedValueOnce({ task: null, duplicate: true, atomic: true })
      .mockResolvedValueOnce({ task: task("task-analyst", "analyst"), duplicate: false, atomic: true })
    const manager = { supportsAtomicSpawn: vi.fn(() => true), spawnAtomic, interruptSubtree: vi.fn().mockResolvedValue(1) } as unknown as AgentTreeManager
    const dispatch = vi.fn(async () => undefined)

    await expect(spawnScoutAnalystAndWait(manager, {} as never, { userId: "u", sessionId: "s", turnId: "t", parentTaskId: "root-1", scoutGoal: "s", analystGoal: "a" }, dispatch, { stepId: "step", timeoutMs: 1, idempotencyKey: "key" })).rejects.toThrow("Atomic scout spawn did not return a task")
    expect(dispatch).not.toHaveBeenCalled()
  })

  it("rejects children that do not share one root task", async () => {
    const scout = task("task-scout", "scout")
    const analyst = { ...task("task-analyst", "analyst"), rootTaskId: "other-root" }
    const spawn = vi.fn().mockResolvedValueOnce(scout).mockResolvedValueOnce(analyst)
    const manager = { spawn, interruptSubtree: vi.fn().mockResolvedValue(1) } as unknown as AgentTreeManager

    await expect(spawnScoutAnalystAndWait(manager, {} as never, { userId: "u", sessionId: "s", turnId: "t", parentTaskId: "root-1", scoutGoal: "s", analystGoal: "a" }, async () => undefined, { stepId: "step", timeoutMs: 1, idempotencyKey: "key" })).rejects.toThrow("share one root")
  })

  it("requires a runtime-owned parent so both children share one root", async () => {
    const manager = {} as AgentTreeManager
    await expect(spawnScoutAnalystAndWait(manager, {} as never, { userId: "u", sessionId: "s", turnId: "t", parentTaskId: "", scoutGoal: "s", analystGoal: "a" }, async () => undefined, { stepId: "step", timeoutMs: 1, idempotencyKey: "key" })).rejects.toThrow(/parent task/)
  })

  it("interrupts the child that was created when the other spawn rejects", async () => {
    const scout = task("task-scout", "scout")
    const failure = new Error("analyst spawn failed")
    const spawn = vi.fn().mockResolvedValueOnce(scout).mockRejectedValueOnce(failure)
    const interruptSubtree = vi.fn().mockResolvedValue(1)
    const manager = { spawn, interruptSubtree } as unknown as AgentTreeManager

    await expect(spawnScoutAnalystAndWait(manager, {} as never, { userId: "user-1", sessionId: "session-1", turnId: "turn-1", parentTaskId: "root-1", scoutGoal: "s", analystGoal: "a" }, async () => undefined, { stepId: "step", timeoutMs: 1, idempotencyKey: "key" })).rejects.toBe(failure)
    expect(interruptSubtree).toHaveBeenCalledWith("session-1", "root-1", "/root-1/task-scout")
  })

  it("interrupts both created children when dispatch rejects", async () => {
    const tasks = [task("task-scout", "scout"), task("task-analyst", "analyst")] as const
    const interruptSubtree = vi.fn().mockResolvedValue(1)
    const manager = { spawn: vi.fn().mockResolvedValueOnce(tasks[0]).mockResolvedValueOnce(tasks[1]), interruptSubtree } as unknown as AgentTreeManager
    const failure = new Error("dispatch failed")

    await expect(spawnScoutAnalystAndWait(manager, {} as never, { userId: "user-1", sessionId: "session-1", turnId: "turn-1", parentTaskId: "root-1", scoutGoal: "s", analystGoal: "a" }, vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(undefined), { stepId: "step", timeoutMs: 1, idempotencyKey: "key" })).rejects.toBe(failure)
    expect(interruptSubtree).toHaveBeenCalledTimes(2)
  })

  it("interrupts both created children when durable wait rejects", async () => {
    const tasks = [task("task-scout", "scout"), task("task-analyst", "analyst")] as const
    const interruptSubtree = vi.fn().mockResolvedValue(1)
    const manager = { spawn: vi.fn().mockResolvedValueOnce(tasks[0]).mockResolvedValueOnce(tasks[1]), interruptSubtree } as unknown as AgentTreeManager
    const failure = new Error("wait failed")

    await expect(spawnScoutAnalystAndWait(manager, { wait: vi.fn().mockRejectedValue(failure) }, { userId: "user-1", sessionId: "session-1", turnId: "turn-1", parentTaskId: "root-1", scoutGoal: "s", analystGoal: "a" }, async () => undefined, { stepId: "step", timeoutMs: 1, idempotencyKey: "key" })).rejects.toBe(failure)
    expect(interruptSubtree).toHaveBeenCalledTimes(2)
  })

  it("does not interrupt an atomic duplicate child", async () => {
    const scout = task("task-scout", "scout")
    const analyst = task("task-analyst", "analyst")
    const spawnAtomic = vi.fn().mockResolvedValueOnce({ task: scout, duplicate: true, atomic: true }).mockResolvedValueOnce({ task: analyst, duplicate: false, atomic: true })
    const interruptSubtree = vi.fn().mockResolvedValue(1)
    const manager = { supportsAtomicSpawn: vi.fn(() => true), spawnAtomic, interruptSubtree } as unknown as AgentTreeManager
    const failure = new Error("wait failed")

    await expect(spawnScoutAnalystAndWait(manager, { wait: vi.fn().mockRejectedValue(failure) }, { userId: "user-1", sessionId: "session-1", turnId: "turn-1", parentTaskId: "root-1", scoutGoal: "s", analystGoal: "a" }, async () => undefined, { stepId: "step", timeoutMs: 1, idempotencyKey: "key" })).rejects.toBe(failure)
    expect(interruptSubtree).toHaveBeenCalledTimes(1)
    expect(interruptSubtree).toHaveBeenCalledWith("session-1", "root-1", "/root-1/task-analyst")
  })
})
