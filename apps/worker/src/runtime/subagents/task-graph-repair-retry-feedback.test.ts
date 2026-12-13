import { describe, expect, it } from "vitest"
import type { TaskGraphProposal } from "../planning/task-graph.js"
import {
  createTaskGraphRepairRetryError,
  takeTaskGraphRepairRetryFeedback,
  TASK_GRAPH_REPAIR_RETRY_EXHAUSTED,
  type TaskGraphRepairRetryBlock,
} from "./task-graph-repair-retry-feedback.js"

function proposal(): TaskGraphProposal {
  return {
    expectedRevision: 7,
    nodes: [
      { key: "independent", templateId: "scout", goal: "Other work", successCriteria: ["Find work"], dependsOn: [] },
      { key: "repair", templateId: "scout", goal: "Retry one criterion", successCriteria: ["Find work"], dependsOn: [],
        repairOf: { graphRootTaskId: "root-1", nodeKey: "target", taskId: "target-task", criterionIds: ["first", "second"] },
        verification: { schemaVersion: "agent-harness.v2.task-graph-verification.v1", role: "scout",
          criteria: [
            { id: "first", check: { kind: "candidate_count_gte", minimum: 1 } },
            { id: "second", check: { kind: "candidate_count_gte", minimum: 2 } },
          ] } },
    ],
  }
}

const block = [{ nodeIndex: 1, criterionIndexes: [1] }] as const satisfies readonly TaskGraphRepairRetryBlock[]

describe("TaskGraph repair retry feedback binding", () => {
  it("returns only original zero-based positions once for the exact proposal", () => {
    const value = proposal(), error = createTaskGraphRepairRetryError(value, block)
    expect(error.code).toBe(TASK_GRAPH_REPAIR_RETRY_EXHAUSTED)
    expect(takeTaskGraphRepairRetryFeedback(error, value)).toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED, repairBlocks: block })
    expect(takeTaskGraphRepairRetryFeedback(error, value)).toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED })
  })

  it("falls back to code only for a cloned proposal or a changed positional snapshot", () => {
    const value = proposal(), error = createTaskGraphRepairRetryError(value, block)
    expect(takeTaskGraphRepairRetryFeedback(error, { ...value })).toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED })

    const changed = proposal(), changedError = createTaskGraphRepairRetryError(changed, block)
    const repair = changed.nodes[1] as unknown as { repairOf: { criterionIds: string[] } }
    repair.repairOf.criterionIds[1] = "third"
    expect(takeTaskGraphRepairRetryFeedback(changedError, changed)).toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED })
  })

  it("adds only transitive in-batch dependents from the exact one-use proposal", () => {
    const value = proposal()
    const nodes = [...value.nodes, { key: "downstream", templateId: "analyst", goal: "Use repair", successCriteria: ["Review"], dependsOn: ["repair"] }]
    const exact = { expectedRevision: value.expectedRevision, nodes } as TaskGraphProposal
    const error = createTaskGraphRepairRetryError(exact, block)
    expect(takeTaskGraphRepairRetryFeedback(error, exact)).toEqual({
      code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED, repairBlocks: block, deferredNodeIndexes: [2],
    })
    expect(takeTaskGraphRepairRetryFeedback(error, exact)).toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED })
  })

  it("falls back to code only if the graph projection is malformed", () => {
    const value = proposal()
    const repair = value.nodes[1] as unknown as { dependsOn: string[] }
    repair.dependsOn = ["external", "external"]
    const error = createTaskGraphRepairRetryError(value, block)
    expect(takeTaskGraphRepairRetryFeedback(error, value)).toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED })
  })

  it.each([
    ["empty blocks", []],
    ["repeated node", [{ nodeIndex: 1, criterionIndexes: [0] }, { nodeIndex: 1, criterionIndexes: [1] }]],
    ["unsorted criterion positions", [{ nodeIndex: 1, criterionIndexes: [1, 0] }]],
    ["repeated criterion position", [{ nodeIndex: 1, criterionIndexes: [1, 1] }]],
    ["out of range node", [{ nodeIndex: 8, criterionIndexes: [0] }]],
    ["negative node", [{ nodeIndex: -1, criterionIndexes: [0] }]],
    ["fractional node", [{ nodeIndex: 1.5, criterionIndexes: [0] }]],
    ["non enumerable position", [Object.defineProperties({}, {
      nodeIndex: { value: 1, enumerable: false }, criterionIndexes: { value: [0], enumerable: true },
    })]],
    ["non repair node", [{ nodeIndex: 0, criterionIndexes: [0] }]],
    ["out of range criterion", [{ nodeIndex: 1, criterionIndexes: [2] }]],
    ["fractional criterion", [{ nodeIndex: 1, criterionIndexes: [0.5] }]],
  ])("rejects %s without positional output", (_name, blocks) => {
    const value = proposal(), error = createTaskGraphRepairRetryError(value, blocks as readonly TaskGraphRepairRetryBlock[])
    expect(takeTaskGraphRepairRetryFeedback(error, value)).toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED })
  })

  it("rejects accessor and sparse position arrays without evaluating accessors", () => {
    let reads = 0
    const getterBlock = Object.defineProperty({}, "nodeIndex", { enumerable: true, get: () => { reads += 1; return 1 } })
    Object.defineProperty(getterBlock, "criterionIndexes", { enumerable: true, value: [1] })
    const value = proposal(), error = createTaskGraphRepairRetryError(value, [getterBlock] as unknown as readonly TaskGraphRepairRetryBlock[])
    expect(reads).toBe(0)
    expect(takeTaskGraphRepairRetryFeedback(error, value)).toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED })

    const sparse = new Array(1) as unknown as readonly TaskGraphRepairRetryBlock[]
    const sparseError = createTaskGraphRepairRetryError(value, sparse)
    expect(takeTaskGraphRepairRetryFeedback(sparseError, value)).toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED })
  })

  it("does not trust lookalike errors or proposals that cannot be snapshotted", () => {
    const fake = { code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED, repairBlocks: block }
    expect(takeTaskGraphRepairRetryFeedback(fake, proposal())).toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED })

    const malformed = Object.defineProperty({}, "nodes", { enumerable: true, get: () => { throw new Error("must not run") } })
    Object.defineProperty(malformed, "expectedRevision", { enumerable: true, value: 7 })
    const error = createTaskGraphRepairRetryError(malformed as TaskGraphProposal, block)
    expect(takeTaskGraphRepairRetryFeedback(error, malformed as TaskGraphProposal)).toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED })
  })
})
