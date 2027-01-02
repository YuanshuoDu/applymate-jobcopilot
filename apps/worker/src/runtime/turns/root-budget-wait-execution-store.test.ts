import { describe, expect, it } from "vitest"
import type { RootBudgetWaitExecutionStoreApi } from "./root-budget-wait-execution-store.js"

describe("Root budget wait execution store seam", () => {
  it("keeps Root-only wait operations optional for legacy and test stores", () => {
    const disabled: RootBudgetWaitExecutionStoreApi = {}
    const enabled: RootBudgetWaitExecutionStoreApi = {
      startRootStepOrWait: async input => ({ kind: "waiting", step: { id: input.stepId, ordinal: input.ordinal }, waitId: "wait-1", stepStartedCausationId: "turn-started", stepStartedEventId: "event-step-started" }),
    }
    expect(disabled.startRootStepOrWait).toBeUndefined()
    expect(enabled.startRootStepOrWait).toBeTypeOf("function")
  })
})
