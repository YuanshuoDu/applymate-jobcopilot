import { afterEach, describe, expect, it, vi } from "vitest"
import type { TaskExecutionOwnerFence, TurnExecutionOwnerFence } from "../execution-owner.js"

const mocks = vi.hoisted(() => ({ reservations: vi.fn() }))
vi.mock("./turn-engine-root-step-reservations.js", () => ({
  readRootStepReservations: mocks.reservations,
  rootChildSharedStepBudgetEnabled: () => process.env.AGENT_ROOT_CHILD_SHARED_STEP_BUDGET_ENABLED === "true",
}))

import { enforceRootChildStepCreationBudget, enforceRootReservedStepAndUsageBudgetsWithDependencies,
  enforceRootStepAndUsageBudgetsWithPurpose, enforceRootStepBudgetWithDependencies, type RootStepAdmissionDependencies } from "./turn-engine-root-step-admission.js"

const owner: TurnExecutionOwnerFence = { kind: "turn", userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1",
  rootTaskId: "root-1", ownerId: "worker-1", leaseVersion: 3, leaseExpiresAt: new Date("2026-12-07T10:05:00Z") }
const childOwner: TaskExecutionOwnerFence = { kind: "task", userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId,
  taskId: "child-1", rootTaskId: owner.rootTaskId, ownerId: "child-worker-1", attemptCount: 1, leaseExpiresAt: owner.leaseExpiresAt }
const client = { query: vi.fn() }
function reservations(overrides: Record<string, unknown> = {}) {
  return { stepLimit: 8, usedSteps: 3, childFirstSteps: 1, rootContinuations: 2, currentChildFirstStep: false,
    rootContinuationPhase: "wait_and_wake", rootContinuationWaitId: "wait-1", rootContinuationStepId: null,
    rootTerminalResults: null, rootWaitableTargetRoots: 0, ...overrides }
}
function dependencies(): RootStepAdmissionDependencies {
  return { rootTaskId: current => current.taskId, rootSnapshot: async () => ({ limits: { maxSteps: 8 } }),
    rootLimits: snapshot => snapshot.limits as Record<string, unknown>,
    rootLimit: (limits, metric) => typeof limits[metric] === "number" ? limits[metric] as number : undefined,
    usageCount: async () => 3, enforceUsage: vi.fn(async () => undefined) }
}

afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks() })

describe("Root shared Step admission helpers", () => {
  it("spends exactly one reserved Root wait slot while preserving remaining Root capacity", async () => {
    vi.stubEnv("AGENT_ROOT_CHILD_SHARED_STEP_BUDGET_ENABLED", "true")
    mocks.reservations.mockResolvedValue(reservations())
    const deps = dependencies()
    await expect(enforceRootReservedStepAndUsageBudgetsWithDependencies(client, owner, { kind: "wait" }, deps)).resolves.toBe(3)
    expect(deps.enforceUsage).toHaveBeenCalledOnce()
  })

  it("rejects step admission that would consume child-reserved capacity", async () => {
    vi.stubEnv("AGENT_ROOT_CHILD_SHARED_STEP_BUDGET_ENABLED", "true")
    mocks.reservations.mockResolvedValue(reservations({ usedSteps: 5, childFirstSteps: 2, rootContinuations: 0 }))
    await expect(enforceRootStepBudgetWithDependencies(client, owner, 2, undefined, dependencies()))
      .rejects.toMatchObject({ code: "budget_exhausted", metric: "steps", limit: 8, attempted: 9 })
  })

  it("admits the two reserved Scout Steps and protected Root Wait/wake at maxSteps six", async () => {
    vi.stubEnv("AGENT_ROOT_CHILD_SHARED_STEP_BUDGET_ENABLED", "true")
    const rootOwner = owner
    const deps: RootStepAdmissionDependencies = { ...dependencies(), rootTaskId: current => current.rootTaskId }
    const childBeforeFirst = reservations({ stepLimit: 6, usedSteps: 2, childFirstSteps: 2, currentChildFirstStep: true,
      currentChildAttemptReservedSteps: 2, currentChildAttemptPolicy: "task_graph_scout_jobs_search_v1", rootContinuations: 2 })
    mocks.reservations.mockResolvedValueOnce(childBeforeFirst)
    await expect(enforceRootStepAndUsageBudgetsWithPurpose(client, childOwner, undefined, deps)).resolves.toBeUndefined()

    mocks.reservations.mockResolvedValueOnce({ ...childBeforeFirst, usedSteps: 3, childFirstSteps: 1,
      currentChildAttemptReservedSteps: 1 })
    await expect(enforceRootStepAndUsageBudgetsWithPurpose(client, childOwner, undefined, deps)).resolves.toBeUndefined()

    const rootBeforeWait = { ...childBeforeFirst, currentChildFirstStep: false }
    mocks.reservations.mockResolvedValueOnce(rootBeforeWait)
    await expect(enforceRootStepAndUsageBudgetsWithPurpose(client, rootOwner, { kind: "wait" }, deps)).resolves.toBe(1)
    mocks.reservations.mockResolvedValueOnce(rootBeforeWait)
    await expect(enforceRootStepAndUsageBudgetsWithPurpose(client, rootOwner, undefined, deps)).rejects.toMatchObject({
      code: "budget_exhausted", metric: "steps", limit: 6, attempted: 7, used: 2,
    })
  })

  it("keeps the flag-off child and Root path on legacy accounting without reading reservations", async () => {
    vi.stubEnv("AGENT_ROOT_CHILD_SHARED_STEP_BUDGET_ENABLED", "false")
    const deps = dependencies()
    await expect(enforceRootStepAndUsageBudgetsWithPurpose(client, childOwner, undefined, deps)).resolves.toBeUndefined()
    await expect(enforceRootChildStepCreationBudget(client, owner, 0, 0, undefined, 2)).resolves.toBeUndefined()
    expect(mocks.reservations).not.toHaveBeenCalled()
    expect(deps.enforceUsage).toHaveBeenCalledOnce()
  })

  it("rejects a target above the waitable-root ceiling before step writes", async () => {
    vi.stubEnv("AGENT_ROOT_CHILD_SHARED_STEP_BUDGET_ENABLED", "true")
    mocks.reservations.mockResolvedValue(reservations({ rootContinuations: 0, rootWaitableTargetRoots: 64 }))
    await expect(enforceRootChildStepCreationBudget(client, owner, 0, 1)).rejects.toThrow("root_budget_wait_target_limit")
  })
})
