import { describe, expect, it } from "vitest"
import {
  MAX_DIRECT_TARGETS, ROOT_BUDGET_WAIT_PROTOCOL_V1, TIMEOUT_MS, parseRootBudgetWaitAnchor,
  parseRootBudgetWaitMatchedTaskIds, parseRootBudgetWaitOutcome, parseRootBudgetWaitSha256Digest, parseRootBudgetWaitTargetTaskIds,
  parseRootChildPendingBudgetWaitHandoff, parseRootChildPendingBudgetWaitHandoffEvidence,
  projectRootBudgetWaitOutcome, rootBudgetWaitOutcomeDigest,
  rootChildPendingBudgetWaitHandoff,
} from "./root-budget-wait-protocol.js"

const deadlineAt = "2026-12-07T12:00:00.000Z"
const targetTaskIds = ["child-a", "child-b"]
const task = (taskId: string, values: Record<string, unknown> = {}) => ({
  taskId, status: "completed", role: "researcher", subtreeComplete: true, pendingDescendantCount: 0,
  resultSummary: null, failureReason: null, ...values,
})
function outcome(values: Record<string, unknown> = {}) {
  return {
    protocol: ROOT_BUDGET_WAIT_PROTOCOL_V1, waitId: "wait-1", status: "ready", errorCode: null, deadlineAt,
    targetTaskIds, matchedTaskIds: targetTaskIds, tasks: [task("child-a"), task("child-b")], ...values,
  }
}

describe("Root budget wait protocol", () => {
  it("parses only an exact versioned child-pending Root handoff for its Step", () => {
    const handoff = rootChildPendingBudgetWaitHandoff("turn:turn-1:step:1")
    expect(handoff).toEqual({ protocol: "agent.root-child-pending-budget-wait-handoff.v1", stepId: "turn:turn-1:step:1" })
    expect(parseRootChildPendingBudgetWaitHandoff(handoff, "turn:turn-1:step:1")).toEqual(handoff)
    expect(parseRootChildPendingBudgetWaitHandoff(handoff, "turn:turn-1:step:2")).toBeNull()
    expect(parseRootChildPendingBudgetWaitHandoff({ ...handoff, extra: true }, "turn:turn-1:step:1")).toBeNull()
    expect(parseRootChildPendingBudgetWaitHandoff({ ...handoff, protocol: "agent.root-child-pending-budget-wait-handoff.v0" }, "turn:turn-1:step:1")).toBeNull()
    expect(rootChildPendingBudgetWaitHandoff("bad step id")).toBeNull()
  })

  it("requires exact rejected/completed event identity and durable sequence order", () => {
    const stepId = "turn:turn-1:step:1"
    const scope = { sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" }
    const step = { id: stepId, sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId, ordinal: 1, attempt: 1, status: "completed" }
    const events = [
      { id: "event-rejected", ...scope, type: "final.rejected", taskId: "root-1", correlationId: stepId, itemId: null,
        idempotencyKey: `turn:${scope.turnId}:event:final-rejected:${stepId}`, sequence: "40", payload: { code: "business_precondition_failed",
          blocker: "child_tasks_pending", taskId: "root-1", rootBudgetWaitHandoff: rootChildPendingBudgetWaitHandoff(stepId) } },
      { id: "event-completed", ...scope, type: "step.completed", taskId: "root-1", correlationId: stepId, itemId: null,
        idempotencyKey: `turn:${scope.turnId}:event:step-completed:${stepId}`, sequence: "41", payload: { stepId, status: "completed", taskId: "root-1" } },
    ]
    expect(parseRootChildPendingBudgetWaitHandoffEvidence(step, events, scope, stepId)).toBe("valid")
    expect(parseRootChildPendingBudgetWaitHandoffEvidence(step, [], scope, stepId)).toBe("absent")
    expect(parseRootChildPendingBudgetWaitHandoffEvidence(step, events.slice(0, 1), scope, stepId)).toBeNull()
    expect(parseRootChildPendingBudgetWaitHandoffEvidence(step, [...events, events[0]], scope, stepId)).toBeNull()
    expect(parseRootChildPendingBudgetWaitHandoffEvidence(step, [events[1], { ...events[0], sequence: "42" }], scope, stepId)).toBeNull()
    expect(parseRootChildPendingBudgetWaitHandoffEvidence(step, [...events, { ...events[0], id: "duplicate", idempotencyKey: "wrong-key" }], scope, stepId)).toBeNull()
    expect(parseRootChildPendingBudgetWaitHandoffEvidence(step, events.map(event => ({ ...event,
      idempotencyKey: event.idempotencyKey.replace(`turn:${scope.turnId}:`, "turn:foreign-turn:") })), scope, stepId)).toBeNull()
    expect(parseRootChildPendingBudgetWaitHandoffEvidence(step, [
      { ...events[0], idempotencyKey: `turn:${scope.turnId}:event:final-rejected:${stepId}:unexpected` }, events[1],
    ], scope, stepId)).toBeNull()
    expect(parseRootChildPendingBudgetWaitHandoffEvidence(step, [
      { ...events[0], id: "wrong-blocker", idempotencyKey: "wrong-key", payload: { code: "business_precondition_failed", blocker: "other" } },
      ...events,
    ], scope, stepId)).toBeNull()
    expect(parseRootChildPendingBudgetWaitHandoffEvidence(step, [
      { ...events[0], id: "wrong-blocker-marker", payload: { code: "business_precondition_failed", blocker: "other",
        rootBudgetWaitHandoff: rootChildPendingBudgetWaitHandoff(stepId) } },
      events[1],
    ], scope, stepId)).toBeNull()
    expect(parseRootChildPendingBudgetWaitHandoffEvidence(step, [events[0], { ...events[1], turnId: "foreign-turn" }], scope, stepId)).toBeNull()
    expect(parseRootChildPendingBudgetWaitHandoffEvidence({ ...step, attempt: 2 }, events, scope, stepId)).toBeNull()
    expect(parseRootChildPendingBudgetWaitHandoffEvidence(step, [
      { ...events[0], payload: { code: "business_precondition_failed", blocker: "child_tasks_pending", taskId: "root-1" } }, events[1],
    ], scope, stepId)).toBeNull()
    expect(parseRootChildPendingBudgetWaitHandoffEvidence(step, events, { ...scope, rootTaskId: "foreign-root" }, stepId)).toBeNull()
  })

  it("freezes the v1 constants and parses both exact anchor variants", () => {
    expect(ROOT_BUDGET_WAIT_PROTOCOL_V1).toBe("agent.root-budget-wait.v1")
    expect(MAX_DIRECT_TARGETS).toBe(64)
    expect(TIMEOUT_MS).toBe(3_600_000)
    expect(parseRootBudgetWaitAnchor({ kind: "task_graph", receiptEventId: "event-1", stepId: "step-1", stepOrdinal: 0, revision: 3 }))
      .toEqual({ kind: "task_graph", receiptEventId: "event-1", stepId: "step-1", stepOrdinal: 0, revision: 3 })
    expect(parseRootBudgetWaitAnchor({ kind: "native_command", receiptEventId: "event-2", stepId: "step-2", stepOrdinal: 4, revision: null }))
      .toEqual({ kind: "native_command", receiptEventId: "event-2", stepId: "step-2", stepOrdinal: 4, revision: null })
    expect(parseRootBudgetWaitAnchor({ kind: "native_command", receiptEventId: "event-2", stepId: "step-2", stepOrdinal: 4, revision: 1 })).toBeNull()
    expect(parseRootBudgetWaitAnchor({ kind: "task_graph", receiptEventId: "event-1", stepId: "step-1", stepOrdinal: 0, revision: 1, extra: true })).toBeNull()
  })

  it("accepts only sorted, unique, bounded manifests and matched subsets", () => {
    const sixtyFour = Array.from({ length: 64 }, (_, index) => `child-${String(index).padStart(2, "0")}`)
    expect(parseRootBudgetWaitTargetTaskIds(sixtyFour)).toEqual(sixtyFour)
    expect(parseRootBudgetWaitTargetTaskIds([...sixtyFour, "child-64"])).toBeNull()
    expect(parseRootBudgetWaitTargetTaskIds(["child-b", "child-a"])).toBeNull()
    expect(parseRootBudgetWaitTargetTaskIds(["child-a", "child-a"])).toBeNull()
    expect(parseRootBudgetWaitMatchedTaskIds(["child-a"], targetTaskIds)).toEqual(["child-a"])
    expect(parseRootBudgetWaitMatchedTaskIds(["child-z"], targetTaskIds)).toBeNull()
    expect(parseRootBudgetWaitMatchedTaskIds(["child-b", "child-a"], targetTaskIds)).toBeNull()
  })

  it("validates ready state, exact target ordering and terminal subtree evidence", () => {
    expect(parseRootBudgetWaitOutcome(outcome())).toMatchObject({ status: "ready", targetTaskIds, matchedTaskIds: targetTaskIds })
    expect(parseRootBudgetWaitOutcome(outcome({ tasks: [task("child-b"), task("child-a")] }))).toBeNull()
    expect(parseRootBudgetWaitOutcome(outcome({ tasks: [task("child-a", { subtreeComplete: false }), task("child-b")] }))).toBeNull()
    expect(parseRootBudgetWaitOutcome(outcome({ tasks: [task("child-a", { pendingDescendantCount: 1 }), task("child-b")] }))).toBeNull()
  })

  it("preserves the fixed budget failure code while accepting legacy v1 rows without it", () => {
    const budget = outcome({ tasks: [task("child-a", { status: "failed", role: "scout", failureReason: "private failure",
      failureCode: "budget_exhausted" }), task("child-b")] })
    expect(parseRootBudgetWaitOutcome(budget)?.tasks[0]).toMatchObject({ status: "failed", role: "scout", failureCode: "budget_exhausted" })
    expect(parseRootBudgetWaitOutcome(outcome())?.tasks[0]).not.toHaveProperty("failureCode")
    expect(parseRootBudgetWaitOutcome({ ...budget, tasks: [task("child-a", { status: "failed", role: "analyst", failureCode: "budget_exhausted" }), task("child-b")] })).toBeNull()
    expect(parseRootBudgetWaitOutcome({ ...budget, tasks: [task("child-a", { status: "running", role: "scout", failureCode: "budget_exhausted" }), task("child-b")] })).toBeNull()
    expect(parseRootBudgetWaitOutcome({ ...budget, tasks: [task("child-a", { status: "failed", role: "scout", failureCode: "provider_error" }), task("child-b")] })).toBeNull()
  })

  it("keeps timeout, interruption, close and scope conflict explicit", () => {
    const pending = task("child-b", { status: "running", subtreeComplete: false })
    expect(parseRootBudgetWaitOutcome(outcome({ status: "timed_out", matchedTaskIds: ["child-a"], tasks: [task("child-a"), pending] }))?.status).toBe("timed_out")
    expect(parseRootBudgetWaitOutcome(outcome({ status: "interrupted", matchedTaskIds: ["child-a"], tasks: [task("child-a"), pending] }))?.status).toBe("interrupted")
    expect(parseRootBudgetWaitOutcome(outcome({ status: "closed", matchedTaskIds: ["child-a"], tasks: [task("child-a"), pending] }))?.status).toBe("closed")
    expect(parseRootBudgetWaitOutcome(outcome({ status: "scope_conflict", errorCode: "root_budget_wait_scope_changed", matchedTaskIds: [] }))?.status).toBe("scope_conflict")
    expect(parseRootBudgetWaitOutcome(outcome({ status: "scope_conflict", errorCode: "root_budget_wait_scope_changed", matchedTaskIds: targetTaskIds }))).toBeNull()
    expect(parseRootBudgetWaitOutcome(outcome({ status: "timed_out", errorCode: "root_budget_wait_scope_changed" }))).toBeNull()
  })

  it("rejects malformed, oversized and unknown protocol history", () => {
    expect(parseRootBudgetWaitOutcome(outcome({ protocol: "agent.root-budget-wait.v0" }))).toBeNull()
    expect(parseRootBudgetWaitOutcome(outcome({ deadlineAt: "tomorrow" }))).toBeNull()
    expect(parseRootBudgetWaitOutcome(outcome({ targetTaskIds: [] }))).toBeNull()
    expect(parseRootBudgetWaitOutcome(outcome({ targetTaskIds: ["child-a", "child-b"], matchedTaskIds: ["child-z"] }))).toBeNull()
    expect(parseRootBudgetWaitOutcome(outcome({ tasks: [task("child-a", { resultSummary: "x".repeat(513) }), task("child-b")] }))).toBeNull()
    expect(parseRootBudgetWaitOutcome({ ...outcome(), oldField: "legacy" })).toBeNull()
  })

  it("drops persisted free text from the inert projection and exposes no tool identity", () => {
    const persisted = outcome({ tasks: [task("child-a", { resultSummary: "api_key=SECRET_VALUE", status: "failed", role: "scout", failureCode: "budget_exhausted" }),
      task("child-b", { failureReason: "email@example.com" })] })
    const projected = projectRootBudgetWaitOutcome(persisted)
    expect(projected).toMatchObject({ id: "root-budget-wait:wait-1", kind: "root_budget_wait_outcome" })
    expect(projected?.outcome.tasks.map(item => [item.resultSummary, item.failureReason])).toEqual([[null, null], [null, null]])
    expect(projected?.outcome.tasks[0]).toHaveProperty("failureCode", "budget_exhausted")
    expect(projected).not.toHaveProperty("toolCallId")
    expect(projected).not.toHaveProperty("toolName")
  })

  it("digests only the strict canonical outcome envelope", () => {
    const digest = rootBudgetWaitOutcomeDigest(outcome())
    expect(digest).toMatch(/^[a-f0-9]{64}$/)
    expect(rootBudgetWaitOutcomeDigest({ ...outcome(), oldField: "legacy" })).toBeNull()
    expect(rootBudgetWaitOutcomeDigest(outcome({ status: "scope_conflict", errorCode: "root_budget_wait_scope_changed", matchedTaskIds: [] }))?.slice(0, 8))
      .not.toBe(digest?.slice(0, 8))
  })

  it("parses only lowercase SHA-256 digests", () => {
    expect(parseRootBudgetWaitSha256Digest("a".repeat(64))).toBe("a".repeat(64))
    expect(parseRootBudgetWaitSha256Digest("A".repeat(64))).toBeNull()
    expect(parseRootBudgetWaitSha256Digest("a".repeat(63))).toBeNull()
  })
})
