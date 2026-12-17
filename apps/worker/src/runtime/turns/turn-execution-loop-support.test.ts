import { describe, expect, it } from "vitest"
import type { ModelStepResult } from "./turn-engine-model.js"
import { discoveryReplayOverflowStepIds, hasAcceptedAgentPlan } from "./turn-execution-loop-support.js"

describe("turn execution loop support", () => {
  it("accepts only a bounded array of non-empty discovery replay Step IDs", () => {
    expect(discoveryReplayOverflowStepIds({ discoveryReplayStepIds: ["step-1", "step-2"] })).toEqual(["step-1", "step-2"])
    expect(discoveryReplayOverflowStepIds({ discoveryReplayStepIds: ["step-1", ""] })).toEqual([])
    expect(discoveryReplayOverflowStepIds({ discoveryReplayStepIds: "step-1" })).toEqual([])
  })

  it.each(["accepted", "duplicate"] as const)("recognizes a persisted %s agent.plan result", status => {
    const output = { toolCalls: [{ id: "plan-call", name: "agent.plan" }] } as unknown as ModelStepResult
    const snapshot = { toolObservations: [{ id: "tool-result:plan-call", content: {
      toolCallId: "plan-call", toolName: "agent.plan", status: "completed", errorCode: null, output: { status },
    } }] }
    expect(hasAcceptedAgentPlan(output, snapshot as never)).toBe(true)
  })

  it("rejects failed, mismatched, or missing plan receipts", () => {
    const output = { toolCalls: [{ id: "plan-call", name: "agent.plan" }] } as unknown as ModelStepResult
    expect(hasAcceptedAgentPlan(output, { toolObservations: [{ id: "tool-result:plan-call", content: {
      toolCallId: "plan-call", toolName: "agent.plan", status: "failed", errorCode: "rejected", output: { status: "accepted" },
    } }] } as never)).toBe(false)
    expect(hasAcceptedAgentPlan(output, { toolObservations: [] } as never)).toBe(false)
  })
})
