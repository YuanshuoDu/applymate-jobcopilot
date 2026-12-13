import { describe, expect, it } from "vitest"
import type { TaskGraphPlanningCurrentState, TaskGraphReadScope } from "../subagents/task-graph-command-port.js"
import { mergeTaskGraphCurrentObservation } from "../canonical-turn-task-graph-context.js"
import { analystCoverageForClaim, attachAnalystCoverageCandidate, type AnalystCoverageCandidate } from "./task-graph-analyst-coverage-context.js"
import {
  bindTaskGraphSourceIntentRefresh, refreshBoundTaskGraphSourceIntent, taskGraphSourceIntentRefreshCandidate,
  type TaskGraphSourceIntentRefreshBinding,
} from "./task-graph-source-intent-context.js"
import type { StepContextSnapshot } from "./step-context-builder.js"

const scope: TaskGraphReadScope = { userId: "user-a", sessionId: "session-a", turnId: "turn-a", rootTaskId: "root-a", parentTaskId: "root-a",
  turnLeaseOwner: "worker-a", turnLeaseVersion: 4, parentLeaseOwner: "worker-a", parentAttemptCount: 2 }
const node = { key: "scout", templateId: "scout", goal: "Find roles", successCriteria: ["Return links"], dependsOn: [], taskId: "child-a",
  status: "completed", readiness: "terminal", resultSummary: null, failureReason: null } as const

function planning(inputRelation: string, overrides: Partial<TaskGraphPlanningCurrentState> = {}): TaskGraphPlanningCurrentState {
  const current = { revision: 3, nodes: [node], sourceIntent: [{ nodeKey: node.key, goal: node.goal,
    successCriteria: node.successCriteria, inputRelation }] } as unknown as TaskGraphPlanningCurrentState["current"]
  return { current, graphItemId: "graph-item-a", currentInputCheckpoint: null, ...overrides }
}
function snapshot(value = planning("unknown")): StepContextSnapshot {
  return mergeTaskGraphCurrentObservation({ system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] }, value.current)
}
function binding(): TaskGraphSourceIntentRefreshBinding { return { scope, graphItemId: "graph-item-a", graphRevision: 3 } }
function sourceIntent(value: StepContextSnapshot): unknown {
  return value.toolObservations.find(item => item.id === "task-graph-current")?.content
}

describe("TaskGraph source intent post-claim refresh", () => {
  it("refreshes only source relations for an exact complete graph after its checkpoint becomes available", () => {
    const initial = bindTaskGraphSourceIntentRefresh(snapshot(), binding())
    expect(taskGraphSourceIntentRefreshCandidate(initial, planning("unknown"))).toBe(true)
    const refreshed = refreshBoundTaskGraphSourceIntent(initial, binding(), planning("predates_current_inputs", {
      currentInputCheckpoint: { inputThroughSequence: 8n },
    }), 8n)
    const before = sourceIntent(initial) as Record<string, unknown>, after = sourceIntent(refreshed) as Record<string, unknown>
    expect(after.sourceIntent).toEqual([{ nodeKey: "scout", goal: node.goal, successCriteria: node.successCriteria, inputRelation: "predates_current_inputs" }])
    expect({ ...after, sourceIntent: undefined }).toEqual({ ...before, sourceIntent: undefined })
    expect((sourceIntent(initial) as Record<string, unknown>).sourceIntent).toMatchObject([{ inputRelation: "unknown" }])
  })

  it("keeps unknown advisory relation only when the exact current checkpoint is proven", () => {
    const initial = bindTaskGraphSourceIntentRefresh(snapshot(), binding())
    const refreshed = refreshBoundTaskGraphSourceIntent(initial, binding(), planning("unknown", {
      currentInputCheckpoint: { inputThroughSequence: 8n },
    }), 8n)
    expect((sourceIntent(refreshed) as Record<string, unknown>).sourceIntent).toMatchObject([{ inputRelation: "unknown" }])
    expect(() => refreshBoundTaskGraphSourceIntent(initial, binding(), planning("unknown"), 8n)).toThrow("task_graph_source_intent_refresh_mismatch")
  })

  it("keeps the freshly read private Analyst coverage carrier when reprojecting", () => {
    const checkpoint = { inputThroughSequence: 8n, consumedInputIds: ["steer-a"] }
    const current = planning("predates_current_inputs", { currentInputCheckpoint: { inputThroughSequence: 8n } })
    const candidate: AnalystCoverageCandidate = { binding: { scope, graphItemId: "graph-item-a", revision: 3, taskIds: ["scout-a", "analyst-a"] },
      observed: { stepId: "step-a", graphDigest: "a".repeat(64), checkpoint, taskEvidence: [] }, verifyWithClient: async () => [] }
    attachAnalystCoverageCandidate(current.current, candidate)
    const initial = bindTaskGraphSourceIntentRefresh(snapshot(), binding())
    const refreshed = refreshBoundTaskGraphSourceIntent(initial, binding(), current, 8n)
    expect(analystCoverageForClaim({ scope: { userId: scope.userId }, sessionId: scope.sessionId, turnId: scope.turnId,
      taskId: scope.rootTaskId, stepId: "step-a", snapshot: refreshed }, checkpoint)).toBe(candidate)
  })

  it.each([
    ["empty graph", planning("unknown", { current: { revision: 3, nodes: [], sourceIntent: [] } as never })],
    ["partial projection", planning("unknown", { current: { ...planning("unknown").current, sourceIntent: [] } })],
    ["unsupported relation", planning("invalid_relation")],
    ["checkpoint already present", planning("predates_current_inputs", { currentInputCheckpoint: { inputThroughSequence: 8n } })],
    ["missing graph identity", planning("unknown", { graphItemId: null })],
  ])("does not bind when there is no complete pre-claim source projection: %s", (_name, value) => {
    const currentSnapshot = snapshot(value)
    expect(taskGraphSourceIntentRefreshCandidate(currentSnapshot, value)).toBe(false)
  })

  it.each([
    ["graph item", planning("predates_current_inputs", { graphItemId: "other-item", currentInputCheckpoint: { inputThroughSequence: 8n } })],
    ["graph revision", planning("predates_current_inputs", { current: { ...planning("predates_current_inputs").current, revision: 4 }, currentInputCheckpoint: { inputThroughSequence: 8n } })],
    ["unproven unknown", planning("unknown")],
    ["node content", planning("predates_current_inputs", { current: { revision: 3, nodes: [{ ...node, goal: "changed" }], sourceIntent: [{ nodeKey: node.key,
      goal: "changed", successCriteria: node.successCriteria, inputRelation: "predates_current_inputs" }] } as never, currentInputCheckpoint: { inputThroughSequence: 8n } })],
  ])("fails closed when the post-claim graph identity drifts: %s", (_name, current) => {
    const initial = bindTaskGraphSourceIntentRefresh(snapshot(), binding())
    expect(() => refreshBoundTaskGraphSourceIntent(initial, binding(), current, 8n)).toThrow(/task_graph_source_intent/)
  })
})
