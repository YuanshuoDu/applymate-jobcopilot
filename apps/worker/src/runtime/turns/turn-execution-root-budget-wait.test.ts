import { afterEach, describe, expect, it, vi } from "vitest"
import { ROOT_CHILD_STEP_BUDGET_ENABLED_ENV } from "./turn-engine-root-step-reservations.js"
import { startRootBudgetLoopStep } from "./turn-execution-root-budget-wait.js"

afterEach(() => vi.unstubAllEnvs())

describe("Root budget loop Step seam", () => {
  it("leaves feature-off and non-Root execution on the legacy Step path", async () => {
    const writer = { currentCausationId: () => null, append: vi.fn() }
    const options = { identity: { kind: "turn", taskId: "root-1", rootTaskId: "root-1" }, store: {} }
    await expect(startRootBudgetLoopStep(options as never, writer as never, {} as never)).resolves.toBeNull()
    vi.stubEnv(ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, "true")
    const child = { ...options, identity: { kind: "task", taskId: "child-1", rootTaskId: "root-1" } }
    await expect(startRootBudgetLoopStep(child as never, writer as never, {} as never)).resolves.toBeNull()
    expect(writer.append).not.toHaveBeenCalled()
  })

  it("fails closed if the shared-budget gate is on without a Root store seam", async () => {
    vi.stubEnv(ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, "true")
    const options = { identity: { kind: "turn", taskId: "root-1", rootTaskId: "root-1" }, store: {} }
    await expect(startRootBudgetLoopStep(options as never, { currentCausationId: () => null } as never, {} as never))
      .rejects.toThrow("root_budget_terminal_store_unavailable")
  })
})
