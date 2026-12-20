import { describe, expect, it, vi } from "vitest"
import type { ContextBlock, StepContext } from "../context/step-context-builder.js"
import type { TaskGraphRecoverySummary } from "./completion-recovery-context.js"
import { hasGroupedMissingRepairDetails, isObjectiveLastSlotRepairContext, withObjectiveLastSlotRepairContext } from "./task-graph-last-slot-repair-guidance.js"
import type { TurnEngineOptions } from "./turn-engine-types.js"

const rootTaskId = "root"
const request = { sessionId: "session", turnId: "turn", stepId: "step", taskId: rootTaskId,
  scope: { userId: "owner" }, snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] } }
const graph: ContextBlock = {
  id: "observation:task-graph-current", layer: "tool_observation", role: "data", trust: "external_untrusted", source: "tool_or_subagent",
  content: { kind: "task_graph_current", revision: 4, nodes: [] },
}
const context: StepContext = {
  schemaVersion: "agent-harness.v2", sessionId: request.sessionId, turnId: request.turnId, stepId: request.stepId,
  blocks: [graph], inputThroughSequence: 0n, consumedInputIds: [], canonicalJson: "{}", taskGraphRevision: 4,
}

describe("last-slot Objective repair context", () => {
  it("preserves both existing private builder hooks and only marks the exact Root context", async () => {
    const preflight = vi.fn(async () => undefined), goalRevision = vi.fn(() => "objective-revision")
    const base: TurnEngineOptions["contextBuilder"] = { build: vi.fn(async () => context),
      objectiveProgressGoalRevision: goalRevision, preflightDiscoveryPersonaMemory: preflight }
    const builder = withObjectiveLastSlotRepairContext(base, rootTaskId)
    expect(builder.preflightDiscoveryPersonaMemory).toBe(preflight)
    expect(builder.objectiveProgressGoalRevision).toBe(goalRevision)
    const marked = await builder.build(request)
    expect(isObjectiveLastSlotRepairContext({ ...marked, blocks: [...marked.blocks] }, rootTaskId)).toBe(true)
    const requestGraph = marked.blocks[0]!
    expect(requestGraph).not.toBe(graph)
    expect(Object.getOwnPropertyDescriptors(requestGraph)).toEqual(Object.getOwnPropertyDescriptors(graph))
    expect((await builder.build(request)).blocks[0]).not.toBe(requestGraph)
    expect(marked.blocks).toEqual(context.blocks)
    expect(marked.canonicalJson).toBe(context.canonicalJson)
    expect(Reflect.ownKeys(marked)).toEqual(Reflect.ownKeys(context))
    expect(isObjectiveLastSlotRepairContext(context, rootTaskId)).toBe(false)
    expect(isObjectiveLastSlotRepairContext(marked, "another-root")).toBe(false)
    expect(isObjectiveLastSlotRepairContext({ ...marked, blocks: [{ ...requestGraph }] }, rootTaskId)).toBe(false)
    for (const mismatch of [{ sessionId: "another-session" }, { turnId: "another-turn" }, { stepId: "another-step" }, { taskGraphRevision: 5 }]) {
      expect(isObjectiveLastSlotRepairContext({ ...marked, ...mismatch }, rootTaskId)).toBe(false)
    }
    for (const mismatch of [{ taskId: "a-child" }, { sessionId: "another-session" }, { turnId: "another-turn" }, { stepId: "another-step" }]) {
      expect(isObjectiveLastSlotRepairContext(await builder.build({ ...request, ...mismatch }), rootTaskId)).toBe(false)
    }
    expect(withObjectiveLastSlotRepairContext(base, undefined)).toBe(base)
  })

  it("only binds a unique current graph with the existing observation role and trust", async () => {
    for (const blocks of [[], [graph, { ...graph }], [{ ...graph, content: { kind: "task_graph_current", revision: 3 } }],
      [{ ...graph, source: "user_input" }], [{ ...graph, trust: "system" }]] as const) {
      const unmapped = { ...context, blocks }
      const builder = withObjectiveLastSlotRepairContext({ build: async () => unmapped }, rootTaskId)
      expect(await builder.build(request)).toBe(unmapped)
      expect(isObjectiveLastSlotRepairContext(unmapped, rootTaskId)).toBe(false)
    }
  })
})

describe("closed last-slot denial shape", () => {
  const valid: TaskGraphRecoverySummary = { issue: "repair_receipt", omitted: false, details: [
    { nodeOrdinal: 1, criterionOrdinal: 3, status: "failed", reasonCode: "criterion_not_met", repairState: "missing" },
    { nodeOrdinal: 1, criterionOrdinal: 4, status: "failed", reasonCode: "criterion_not_met", repairState: "missing" },
  ] }
  it("only nominates two distinct failed checks with missing receipts on the same node", () => {
    expect(hasGroupedMissingRepairDetails(valid)).toBe(true)
    const [first, second] = valid.details
    for (const details of [[first!, { ...second!, nodeOrdinal: 2 }], [first!, first!],
      [first!, { ...second!, repairState: "invalid_receipt" }], [first!, { ...second!, repairState: "terminal" }],
      [first!, { ...second!, status: "unverified" }], [first!, { ...second!, criterionOrdinal: undefined }]] as const) {
      expect(hasGroupedMissingRepairDetails({ ...valid, details })).toBe(false)
    }
    expect(hasGroupedMissingRepairDetails({ ...valid, omitted: true })).toBe(false)
    expect(hasGroupedMissingRepairDetails({ ...valid, issue: "verification_report" })).toBe(false)
  })
})
