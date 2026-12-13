import { afterEach, describe, expect, it, vi } from "vitest"
import { ROOT_CHILD_STEP_BUDGET_ENABLED_ENV } from "./turn-engine-root-step-reservations.js"
import { RootBudgetWaitOrdinalRefreshRequiredError } from "./root-budget-wait-ordinal-refresh.js"
import { TurnStateRefreshRetryError } from "./turn-execution-question.js"
import { startRootBudgetLoopStep, type StepIntent } from "./turn-execution-root-budget-start.js"

afterEach(() => vi.unstubAllEnvs())

const intent: StepIntent = { stepId: "root-step", ordinal: 2, attempt: 1, inputThroughSequence: 4n,
  consumedInputIds: ["input-4"], modelProfileSnapshot: { schemaVersion: "test" }, now: new Date("2026-01-01T00:00:00.000Z") }
function writer(order: string[] = []) {
  return { currentCausationId: vi.fn(() => "current-cause"), seedCausationId: vi.fn((cause: string) => { order.push(`seed:${cause}`) }),
    append: vi.fn(async (type: string, id: string) => { order.push(`${type}:${id}`); return `${type}-event` }) }
}
function rootOptions(store: object) {
  return { identity: { kind: "turn", userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1", rootTaskId: "root-1" }, store }
}

describe("Root budget start and recheck orchestration", () => {
  it("replays a directly admitted terminal Step with its persisted cause", async () => {
    vi.stubEnv(ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, "true")
    const step = { id: "root-terminal:step:2", ordinal: 2 }, trace = writer()
    const startRootTerminalEvaluation = vi.fn(async () => ({ kind: "started" as const, step, projection: {},
      startedEventId: "terminal-start-event", startedCausationId: "terminal-cause", remainingTurnSteps: 3 }))
    const startRootStepOrWait = vi.fn()

    await expect(startRootBudgetLoopStep(rootOptions({ startRootTerminalEvaluation, startRootStepOrWait }) as never,
      trace as never, intent)).resolves.toMatchObject({ kind: "terminal_evaluation", step, startedCausationId: "terminal-cause" })
    expect(startRootTerminalEvaluation).toHaveBeenCalledWith({ identity: expect.objectContaining({ taskId: "root-1" }),
      inputThroughSequence: 4n, consumedInputIds: ["input-4"], modelProfileSnapshot: intent.modelProfileSnapshot,
      now: intent.now, causationId: "current-cause" })
    expect(startRootStepOrWait).not.toHaveBeenCalled()
    expect(trace.seedCausationId).toHaveBeenCalledWith("terminal-cause")
    expect(trace.append).toHaveBeenCalledWith("step.started", step.id, null,
      { stepId: step.id, ordinal: step.ordinal, taskId: "root-1" }, `step-started:${step.id}`)
  })

  it("rechecks terminal evidence once after Wait admission and preserves its causal order", async () => {
    vi.stubEnv(ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, "true")
    const order: string[] = [], step = { id: "root-terminal:step:2", ordinal: 2 }, trace = writer(order)
    let checks = 0
    const startRootTerminalEvaluation = vi.fn(async () => {
      order.push("terminal-check")
      checks += 1
      return checks === 1 ? { kind: "not_applicable" as const }
        : { kind: "started" as const, step, projection: {}, startedEventId: "terminal-start-event",
          startedCausationId: "rechecked-cause", remainingTurnSteps: 1 }
    })
    const startRootStepOrWait = vi.fn(async () => { order.push("wait-admission"); return { kind: "terminal_recheck_required" as const } })

    await expect(startRootBudgetLoopStep(rootOptions({ startRootTerminalEvaluation, startRootStepOrWait }) as never,
      trace as never, intent)).resolves.toMatchObject({ kind: "terminal_evaluation", step, startedCausationId: "rechecked-cause" })
    expect(startRootTerminalEvaluation).toHaveBeenCalledTimes(2)
    expect(startRootStepOrWait).toHaveBeenCalledTimes(1)
    expect(order).toEqual(["terminal-check", "wait-admission", "terminal-check", "seed:rechecked-cause", `step.started:${step.id}`])
  })

  it("keeps child-pending failure when its one terminal recheck is not applicable", async () => {
    vi.stubEnv(ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, "true")
    const startRootTerminalEvaluation = vi.fn(async () => ({ kind: "not_applicable" as const }))
    const startRootStepOrWait = vi.fn(async () => ({ kind: "terminal_recheck_required" as const }))
    const trace = writer()

    await expect(startRootBudgetLoopStep(rootOptions({ startRootTerminalEvaluation, startRootStepOrWait }) as never,
      trace as never, intent)).rejects.toMatchObject({ code: "business_precondition_failed", message: "child_tasks_pending" })
    expect(startRootTerminalEvaluation).toHaveBeenCalledTimes(2)
    expect(startRootStepOrWait).toHaveBeenCalledOnce()
    expect(trace.seedCausationId).not.toHaveBeenCalled()
    expect(trace.append).not.toHaveBeenCalled()
  })
  it("maps only the typed stale Root ordinal refresh signal to the existing state refresh retry", async () => {
    vi.stubEnv(ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, "true")
    const options = rootOptions({ startRootTerminalEvaluation: vi.fn(async () => ({ kind: "not_applicable" as const })),
      startRootStepOrWait: vi.fn(async () => { throw new RootBudgetWaitOrdinalRefreshRequiredError() }) })
    const error = await startRootBudgetLoopStep(options as never, writer() as never, intent).then(() => null, caught => caught)
    expect(error).toBeInstanceOf(TurnStateRefreshRetryError)
    expect(error).toMatchObject({ code: "turn_state_refresh_retry_required" })
  })

  it("does not upgrade a same-message plain error into a state refresh retry", async () => {
    vi.stubEnv(ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, "true")
    const options = rootOptions({ startRootTerminalEvaluation: vi.fn(async () => ({ kind: "not_applicable" as const })),
      startRootStepOrWait: vi.fn(async () => { throw new Error("root_budget_wait_step_ordinal_refresh_required") }) })
    await expect(startRootBudgetLoopStep(options as never, writer() as never, intent))
      .rejects.toThrow("root_budget_wait_step_ordinal_refresh_required")
  })

  it("keeps renewal marker and latest cause on the second terminal recheck", async () => {
    vi.stubEnv(ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, "true")
    const order: string[] = [], trace = writer(order)
    let cause = "cause-before-wait"
    trace.currentCausationId.mockImplementation(() => cause)
    const startRootTerminalEvaluation = vi.fn(async () => { order.push("terminal-check"); return { kind: "not_applicable" as const } })
    const startRootStepOrWait = vi.fn(async (input: { causationId: string }) => {
      expect(input.causationId).toBe("cause-before-wait")
      order.push("wait-admission")
      cause = "cause-after-wait"
      return { kind: "terminal_recheck_required" as const }
    })

    await expect(startRootBudgetLoopStep(rootOptions({ startRootTerminalEvaluation, startRootStepOrWait }) as never,
      trace as never, intent, true)).rejects.toMatchObject({ code: "business_precondition_failed", message: "child_tasks_pending" })

    expect(startRootTerminalEvaluation).toHaveBeenNthCalledWith(1, expect.objectContaining({
      causationId: "cause-before-wait", locationRenewal: true,
    }))
    expect(startRootTerminalEvaluation).toHaveBeenNthCalledWith(2, expect.objectContaining({
      causationId: "cause-after-wait", locationRenewal: true,
    }))
    expect(startRootStepOrWait).toHaveBeenCalledOnce()
    expect(order).toEqual(["terminal-check", "wait-admission", "terminal-check"])
    expect(trace.seedCausationId).not.toHaveBeenCalled()
    expect(trace.append).not.toHaveBeenCalled()
  })

  it.each(["wake_candidate_required", "candidate_replay_required"] as const)(
    "rejects a renewal before writing %s", async kind => {
      vi.stubEnv(ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, "true")
      const order: string[] = [], trace = writer(order)
      const startRootTerminalEvaluation = vi.fn(async () => {
        order.push("terminal-check")
        return { kind: "not_applicable" as const }
      })
      const startRootStepOrWait = vi.fn(async () => {
        order.push("wait-read")
        return { kind, waitId: "wait-1" }
      })
      const startRootBudgetWakeCandidate = vi.fn(async () => {
        order.push("candidate-write")
        return {} as never
      })

      await expect(startRootBudgetLoopStep(rootOptions({ startRootTerminalEvaluation, startRootStepOrWait,
        startRootBudgetWakeCandidate }) as never, trace as never, intent, true))
        .rejects.toMatchObject({ code: "persistence_conflict" })

      expect(order).toEqual(["terminal-check", "wait-read"])
      expect(startRootBudgetWakeCandidate).not.toHaveBeenCalled()
      expect(trace.seedCausationId).not.toHaveBeenCalled()
      expect(trace.append).not.toHaveBeenCalled()
    })
})
