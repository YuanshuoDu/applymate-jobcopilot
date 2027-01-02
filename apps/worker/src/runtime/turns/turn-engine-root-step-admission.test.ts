import { afterEach, describe, expect, it, vi } from "vitest"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"

const mocks = vi.hoisted(() => ({ reservations: vi.fn() }))
vi.mock("./turn-engine-root-step-reservations.js", () => ({
  readRootStepReservations: mocks.reservations,
  rootChildSharedStepBudgetEnabled: () => process.env.AGENT_ROOT_CHILD_SHARED_STEP_BUDGET_ENABLED === "true",
}))

import { enforceRootChildStepCreationBudget, enforceRootReservedStepAndUsageBudgetsWithDependencies,
  enforceRootStepBudgetWithDependencies, type RootStepAdmissionDependencies } from "./turn-engine-root-step-admission.js"

const owner: TurnExecutionOwnerFence = { kind: "turn", userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1",
  rootTaskId: "root-1", ownerId: "worker-1", leaseVersion: 3, leaseExpiresAt: new Date("2026-12-07T10:05:00Z") }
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

  it("rejects a target above the waitable-root ceiling before step writes", async () => {
    vi.stubEnv("AGENT_ROOT_CHILD_SHARED_STEP_BUDGET_ENABLED", "true")
    mocks.reservations.mockResolvedValue(reservations({ rootContinuations: 0, rootWaitableTargetRoots: 64 }))
    await expect(enforceRootChildStepCreationBudget(client, owner, 0, 1)).rejects.toThrow("root_budget_wait_target_limit")
  })
})
