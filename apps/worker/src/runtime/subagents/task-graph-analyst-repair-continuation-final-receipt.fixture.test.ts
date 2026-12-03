import { describe, expect, it } from "vitest"
import { resolveRepairContinuationFinalItemId } from "./task-graph-analyst-repair-continuation-final-receipt.fixture.js"

describe("protected continuation final receipt", () => {
  const scope = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root" }
  const result = { status: "completed", finalItemId: "final-item" }
  const receipt = { id: "terminal-event", sessionId: "session", turnId: "turn", taskId: "root",
    type: "turn.completed", itemId: "final-item", actor: "orchestrator",
    payload: { turnId: "turn", taskId: "root", finalItemId: "final-item", usage: { inputTokens: 2, outputTokens: 1, estimatedCostUsd: 0 } } }

  it("returns only the final item shared by the completed Root result and its exact terminal receipt", () => {
    expect(resolveRepairContinuationFinalItemId(result, [receipt], scope, "terminal-event")).toBe("final-item")
    expect(resolveRepairContinuationFinalItemId(result, [receipt], scope, null)).toBe("final-item")
    expect(resolveRepairContinuationFinalItemId(result, [receipt], scope, undefined)).toBe("final-item")
    expect(resolveRepairContinuationFinalItemId(result, [receipt], { ...scope, finalItemId: "final-item" }, "terminal-event")).toBe("final-item")
  })

  it("rejects duplicate, stale, cross-root, or differently bound completion receipts", () => {
    expect(() => resolveRepairContinuationFinalItemId(result, [receipt, receipt], scope, "terminal-event")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId({ ...result, finalItemId: "other-item" }, [receipt], scope, "terminal-event")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId({ ...result, status: "failed" }, [receipt], scope, "terminal-event")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(result, [{ ...receipt, actor: "user" }], scope, "terminal-event")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(result, [{ ...receipt, sessionId: "foreign-session" }], scope, null)).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(result, [{ ...receipt, turnId: "foreign-turn" }], scope, null)).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(result, [{ ...receipt, taskId: "foreign-root" }], scope, null)).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(result, [{ ...receipt, payload: { ...receipt.payload, taskId: "foreign-root" } }], scope, "terminal-event")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(result, [receipt], scope, "other-event")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(result, [receipt], scope, "")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(result, [{ ...receipt, id: "" }], scope, null)).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(result, [receipt], { ...scope, finalItemId: "other-item" }, "terminal-event")).toThrow()
  })
})
