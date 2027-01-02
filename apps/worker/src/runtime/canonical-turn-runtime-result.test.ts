import { describe, expect, it } from "vitest"
import { canonicalTurnExecutionResult } from "./canonical-turn-runtime-result.js"
import type { TurnEngineResult } from "./turns/turn-engine-types.js"

describe("canonical Turn execution result projection", () => {
  it("preserves the server-owned Root wait kind and receipt for queue handoff", () => {
    const result: TurnEngineResult = { status: "waiting_for_dependency", stepCount: 3, toolCallCount: 0,
      waitId: "root-budget-wait-1", waitKind: "root_budget" }
    expect(canonicalTurnExecutionResult(result)).toEqual({ status: "waiting_for_dependency", summary: undefined,
      waitId: "root-budget-wait-1", waitKind: "root_budget" })
  })

  it("preserves generic wait identity without labeling it as a Root budget wait", () => {
    const result: TurnEngineResult = { status: "waiting_for_dependency", stepCount: 2, toolCallCount: 1, waitId: "model-wait-1" }
    expect(canonicalTurnExecutionResult(result)).toEqual({ status: "waiting_for_dependency", summary: undefined, waitId: "model-wait-1" })
  })

  it("projects terminal status and safe summary without inventing wait fields", () => {
    const result: TurnEngineResult = { status: "failed", stepCount: 1, toolCallCount: 0, errorCode: "runtime_failed" }
    expect(canonicalTurnExecutionResult(result)).toEqual({ status: "failed", summary: "runtime_failed" })
  })
})
