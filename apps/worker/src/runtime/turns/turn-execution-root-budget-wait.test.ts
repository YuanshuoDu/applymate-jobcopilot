import { afterEach, describe, expect, it, vi } from "vitest"
import { ROOT_CHILD_STEP_BUDGET_ENABLED_ENV } from "./turn-engine-root-step-reservations.js"
import { RootBudgetWaitOrdinalRefreshRequiredError } from "./root-budget-wait-ordinal-refresh.js"
import { TurnStateRefreshRetryError } from "./turn-execution-question.js"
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

  it("performs one terminal-evidence recheck when the child finishes before Wait admission", async () => {
    vi.stubEnv(ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, "true")
    let childTerminal = false, releaseAdmission!: () => void, admissionReached!: () => void
    const admissionBarrier = new Promise<void>(resolve => { releaseAdmission = resolve })
    const admissionEntered = new Promise<void>(resolve => { admissionReached = resolve })
    const startRootTerminalEvaluation = vi.fn(async () => childTerminal
      ? { kind: "started" as const, step: { id: "root-terminal:step:2", ordinal: 2 }, projection: {},
        startedEventId: "terminal-start-event", startedCausationId: "terminal-cause", remainingTurnSteps: 1 }
      : { kind: "not_applicable" as const })
    const startRootStepOrWait = vi.fn(async () => {
      admissionReached()
      await admissionBarrier
      return { kind: "terminal_recheck_required" as const }
    })
    const options = { identity: { kind: "turn", taskId: "root-1", rootTaskId: "root-1" },
      store: { startRootTerminalEvaluation, startRootStepOrWait } }
    const writer = { currentCausationId: () => "cause-before-terminal", seedCausationId: vi.fn(), append: vi.fn() }

    const admission = startRootBudgetLoopStep(options as never, writer as never, {} as never)
    await admissionEntered
    expect(startRootTerminalEvaluation).toHaveBeenCalledOnce()
    childTerminal = true
    releaseAdmission()
    await expect(admission).resolves.toMatchObject({
      kind: "terminal_evaluation", step: { id: "root-terminal:step:2", ordinal: 2 }, startedCausationId: "terminal-cause",
    })
    expect(startRootTerminalEvaluation).toHaveBeenCalledTimes(2)
    expect(startRootStepOrWait).toHaveBeenCalledOnce()
    expect(writer.seedCausationId).toHaveBeenCalledOnce()
    expect(writer.append).toHaveBeenCalledOnce()
  })

  it("keeps child-pending failure when the bounded terminal recheck finds no eligible evaluation", async () => {
    vi.stubEnv(ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, "true")
    const startRootTerminalEvaluation = vi.fn(async () => ({ kind: "not_applicable" as const }))
    const startRootStepOrWait = vi.fn(async () => ({ kind: "terminal_recheck_required" as const }))
    const options = { identity: { kind: "turn", taskId: "root-1", rootTaskId: "root-1" },
      store: { startRootTerminalEvaluation, startRootStepOrWait } }

    await expect(startRootBudgetLoopStep(options as never, { currentCausationId: () => null } as never, {} as never))
      .rejects.toMatchObject({ code: "business_precondition_failed", message: "child_tasks_pending" })
    expect(startRootTerminalEvaluation).toHaveBeenCalledTimes(2)
  })

  it("maps a non-full-budget handoff back to the existing child-pending failure", async () => {
    vi.stubEnv(ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, "true")
    const options = { identity: { kind: "turn", taskId: "root-1", rootTaskId: "root-1" },
      store: { startRootTerminalEvaluation: vi.fn(async () => ({ kind: "not_applicable" as const })),
        startRootStepOrWait: vi.fn(async () => { throw new Error("root_budget_wait_child_pending") }) } }

    await expect(startRootBudgetLoopStep(options as never, { currentCausationId: () => null } as never, {} as never))
      .rejects.toMatchObject({ code: "business_precondition_failed", message: "child_tasks_pending" })
  })

  it("maps only the typed stale Root ordinal refresh signal to the existing state refresh retry", async () => {
    vi.stubEnv(ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, "true")
    const options = { identity: { kind: "turn", taskId: "root-1", rootTaskId: "root-1" },
      store: { startRootTerminalEvaluation: vi.fn(async () => ({ kind: "not_applicable" as const })),
        startRootStepOrWait: vi.fn(async () => { throw new RootBudgetWaitOrdinalRefreshRequiredError() }) } }
    const error = await startRootBudgetLoopStep(options as never, { currentCausationId: () => null } as never, {} as never)
      .then(() => null, caught => caught)
    expect(error).toBeInstanceOf(TurnStateRefreshRetryError)
    expect(error).toMatchObject({ code: "turn_state_refresh_retry_required" })
  })

  it("does not upgrade a same-message plain error into a state refresh retry", async () => {
    vi.stubEnv(ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, "true")
    const options = { identity: { kind: "turn", taskId: "root-1", rootTaskId: "root-1" },
      store: { startRootTerminalEvaluation: vi.fn(async () => ({ kind: "not_applicable" as const })),
        startRootStepOrWait: vi.fn(async () => { throw new Error("root_budget_wait_step_ordinal_refresh_required") }) } }
    await expect(startRootBudgetLoopStep(options as never, { currentCausationId: () => null } as never, {} as never))
      .rejects.toThrow("root_budget_wait_step_ordinal_refresh_required")
  })
})
