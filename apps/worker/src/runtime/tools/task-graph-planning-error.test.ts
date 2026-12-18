import { describe, expect, it } from "vitest"
import type { TaskGraphProposal } from "../planning/task-graph.js"
import {
  createTaskGraphRepairRetryError,
  TASK_GRAPH_REPAIR_RETRY_EXHAUSTED,
} from "../subagents/task-graph-repair-retry-feedback.js"
import { projectTaskGraphPlanningError, taskGraphPlanningErrorCode } from "./task-graph-planning-error.js"

const proposal: TaskGraphProposal = { expectedRevision: 4, nodes: [{ key: "repair", templateId: "scout", goal: "Research",
  successCriteria: ["Find roles"], dependsOn: [], repairOf: { graphRootTaskId: "root", nodeKey: "target", taskId: "task",
    criterionIds: ["count"] } }] }

describe("TaskGraph planning safe error projection", () => {
  it("keeps ordinary errors code only and does not invoke an accessor code", () => {
    const plain = Object.assign(new Error("private reason"), { code: "task_graph_repair_retry_exhausted", targetTaskId: "private-task", criterionId: "private-check" })
    expect(projectTaskGraphPlanningError(plain, taskGraphPlanningErrorCode(plain)!, proposal)).toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED })
    expect(JSON.stringify(projectTaskGraphPlanningError(plain, TASK_GRAPH_REPAIR_RETRY_EXHAUSTED, proposal))).not.toContain("private")
    let observed = 0
    expect(projectTaskGraphPlanningError(plain, TASK_GRAPH_REPAIR_RETRY_EXHAUSTED, proposal, () => { observed += 1; return true }))
      .toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED })
    expect(observed).toBe(0)

    let reads = 0
    const accessor = Object.defineProperty({}, "code", { enumerable: true, get: () => { reads += 1; return TASK_GRAPH_REPAIR_RETRY_EXHAUSTED } })
    expect(taskGraphPlanningErrorCode(accessor)).toBeUndefined()
    expect(reads).toBe(0)
  })

  it("projects only helper-bound repair positions and falls back for another proposal", () => {
    const error = createTaskGraphRepairRetryError(proposal, [{ nodeIndex: 0, criterionIndexes: [0] }])
    expect(projectTaskGraphPlanningError(error, TASK_GRAPH_REPAIR_RETRY_EXHAUSTED, proposal)).toEqual({
      code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED, repairBlocks: [{ nodeIndex: 0, criterionIndexes: [0] }],
    })
    const next = createTaskGraphRepairRetryError(proposal, [{ nodeIndex: 0, criterionIndexes: [0] }])
    expect(projectTaskGraphPlanningError(next, TASK_GRAPH_REPAIR_RETRY_EXHAUSTED, { ...proposal })).toEqual({
      code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED,
    })
  })

  it("preserves existing bounded revision and objective-coverage errors", () => {
    const stale = Object.assign(new Error("private"), { code: "revision_mismatch", currentRevision: 12, userId: "private-user" })
    expect(projectTaskGraphPlanningError(stale, "revision_mismatch", proposal)).toEqual({ code: "revision_mismatch", currentRevision: 12 })
    expect(projectTaskGraphPlanningError(Object.assign(new Error(), { code: "revision_mismatch", currentRevision: -1 }), "revision_mismatch", proposal))
      .toEqual({ code: "revision_mismatch" })

    const requirements = [{ id: "candidate-count", kind: "candidate_count_gte", role: "scout", minimum: 3 }]
    const coverage = Object.assign(new Error("private"), { code: "task_graph_objective_coverage_incomplete", requirements })
    expect(projectTaskGraphPlanningError(coverage, coverage.code, proposal)).toEqual({ code: coverage.code, requirements })
    expect(projectTaskGraphPlanningError(Object.assign(new Error(), {
      code: coverage.code, requirements: [{ ...requirements[0], role: "reviewer" }, { id: "secret" }],
    }), coverage.code, proposal)).toEqual({ code: coverage.code })
  })
})
