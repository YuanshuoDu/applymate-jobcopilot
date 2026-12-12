import { describe, expect, it, vi } from "vitest"
import type { TaskGraphProposal } from "../planning/task-graph.js"
import type { TaskGraphSnapshot } from "./task-graph-snapshot.js"
import {
  createTaskGraphRepairRetryError,
  takeTaskGraphRepairRetryFeedback,
  TASK_GRAPH_REPAIR_RETRY_EXHAUSTED,
  type TaskGraphRepairRetryBlock,
} from "./task-graph-repair-retry-feedback.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { createRepairRepetitionEvidence } from "./task-graph-repair-repetition.js"

function proposal(): TaskGraphProposal {
  return {
    expectedRevision: 7,
    nodes: [
      { key: "independent", templateId: "scout", goal: "Other work", successCriteria: ["Find work"], dependsOn: [],
        verification: { schemaVersion: "agent-harness.v2.task-graph-verification.v1", role: "scout",
          criteria: [{ id: "count", check: { kind: "candidate_count_gte", minimum: 1 } }] } },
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
const singleBlock = [{ nodeIndex: 0, criterionIndexes: [1] }] as const satisfies readonly TaskGraphRepairRetryBlock[]

function singleProposal(): TaskGraphProposal {
  return { expectedRevision: 7, nodes: [proposal().nodes[1]!] }
}

function repetitionProof(value: TaskGraphProposal) {
  const proposalNode = value.nodes[0]!
  const target: TaskGraphSnapshot["nodes"][number] = { key: "target", taskId: "target-task", templateId: "scout", goal: "Target",
    successCriteria: ["Find"], dependsOn: [], depth: 1, verificationDisposition: "typed", verification: proposalNode.verification! }
  return createRepairRepetitionEvidence({ proposal: value,
    scope: { userId: "user-a", sessionId: "session-a", turnId: "turn-a", rootTaskId: "root-1", parentTaskId: "root-1",
      stepId: "step-a", turnLeaseOwner: "turn-owner", turnLeaseVersion: 1, parentLeaseOwner: "root-owner", parentAttemptCount: 1 },
    graphRevision: value.expectedRevision, expectedRevision: value.expectedRevision,
    currentInputCheckpoint: { inputThroughSequence: 4n }, target, rootTarget: target, proposalNode,
    template: { role: "scout", taskType: "discovery", allowedActions: ["jobs.search"] },
    exhaustedCriterionIds: [proposalNode.repairOf!.criterionIds[1]!] })
}

describe("TaskGraph repair retry feedback binding", () => {
  it("returns only original zero-based positions once for the exact proposal", () => {
    const value = proposal(), error = createTaskGraphRepairRetryError(value, block)
    expect(error.code).toBe(TASK_GRAPH_REPAIR_RETRY_EXHAUSTED)
    expect(takeTaskGraphRepairRetryFeedback(error, value)).toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED, repairBlocks: block })
    expect(takeTaskGraphRepairRetryFeedback(error, value)).toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED })
  })

  it("falls back to code only for a cloned proposal or a changed positional snapshot", () => {
    const value = proposal(), error = createTaskGraphRepairRetryError(value, block)
    expect(takeTaskGraphRepairRetryFeedback(error, { ...value }, undefined, true)).toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED })

    const changed = proposal(), changedError = createTaskGraphRepairRetryError(changed, block)
    const repair = changed.nodes[1] as unknown as { repairOf: { criterionIds: string[] } }
    repair.repairOf.criterionIds[1] = "third"
    expect(takeTaskGraphRepairRetryFeedback(changedError, changed, undefined, true)).toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED })
  })

  it("adds only transitive in-batch dependents from the exact one-use proposal", () => {
    const value = proposal()
    const nodes = [...value.nodes, { key: "downstream", templateId: "analyst", goal: "Use repair", successCriteria: ["Review"], dependsOn: ["repair"],
      verification: { schemaVersion: "agent-harness.v2.task-graph-verification.v1", role: "analyst",
        criteria: [{ id: "review", check: { kind: "finding_count_gte", minimum: 1 } }] } }]
    const exact = { expectedRevision: value.expectedRevision, nodes } as TaskGraphProposal
    const error = createTaskGraphRepairRetryError(exact, block)
    expect(takeTaskGraphRepairRetryFeedback(error, exact)).toEqual({
      code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED, repairBlocks: block, deferredNodeIndexes: [2],
    })
    expect(takeTaskGraphRepairRetryFeedback(error, exact)).toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED })

    const withWaves = createTaskGraphRepairRetryError(exact, block)
    expect(takeTaskGraphRepairRetryFeedback(withWaves, exact, undefined, true)).toEqual({
      code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED, repairBlocks: block, deferredNodeIndexes: [2], independentNodeWaves: [[0]],
    })
  })

  it("adds independent waves only after explicit opt-in and preserves existing feedback fields", () => {
    const value = proposal(), optedIn = createTaskGraphRepairRetryError(value, block)
    expect(takeTaskGraphRepairRetryFeedback(optedIn, value, undefined, true)).toEqual({
      code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED, repairBlocks: block, independentNodeWaves: [[0]],
    })
    expect(takeTaskGraphRepairRetryFeedback(optedIn, value, undefined, true)).toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED })

    const defaulted = createTaskGraphRepairRetryError(value, block)
    expect(takeTaskGraphRepairRetryFeedback(defaulted, value)).toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED, repairBlocks: block })
    const disabled = createTaskGraphRepairRetryError(value, block)
    expect(takeTaskGraphRepairRetryFeedback(disabled, value, undefined, false)).toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED, repairBlocks: block })
    const lookalike = createTaskGraphRepairRetryError(value, block)
    expect(takeTaskGraphRepairRetryFeedback(lookalike, value, undefined, "true" as unknown as boolean))
      .toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED, repairBlocks: block })
  })

  it("omits only the new wave hint when the candidate projection is malformed", () => {
    const value = proposal()
    const candidate = value.nodes[0] as unknown as { verification: unknown }
    candidate.verification = { schemaVersion: "unknown", role: "scout", criteria: [] }
    const error = createTaskGraphRepairRetryError(value, block)
    expect(takeTaskGraphRepairRetryFeedback(error, value, undefined, true))
      .toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED, repairBlocks: block })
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
    expect(takeTaskGraphRepairRetryFeedback(fake, proposal(), undefined, true)).toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED })

    const malformed = Object.defineProperty({}, "nodes", { enumerable: true, get: () => { throw new Error("must not run") } })
    Object.defineProperty(malformed, "expectedRevision", { enumerable: true, value: 7 })
    const error = createTaskGraphRepairRetryError(malformed as TaskGraphProposal, block)
    expect(takeTaskGraphRepairRetryFeedback(error, malformed as TaskGraphProposal)).toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED })
  })

  it("adds the strategy hint only when the private proof matches the exact proposal and positions", () => {
    const value = singleProposal(), observer = vi.fn(() => true)
    const error = createTaskGraphRepairRetryError(value, singleBlock, repetitionProof(value))
    expect(takeTaskGraphRepairRetryFeedback(error, value, observer)).toEqual({
      code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED, repairBlocks: singleBlock, nextAction: "change_strategy",
    })
    expect(observer).toHaveBeenCalledTimes(1)

    const wrongPositions = createTaskGraphRepairRetryError(value,
      [{ nodeIndex: 0, criterionIndexes: [0] }], repetitionProof(value))
    expect(takeTaskGraphRepairRetryFeedback(wrongPositions, value, observer).nextAction).toBeUndefined()
    expect(observer).toHaveBeenCalledTimes(1)

    const cloned = singleProposal(), originalProof = repetitionProof(value)
    const wrongProposal = createTaskGraphRepairRetryError(cloned, singleBlock, originalProof)
    expect(takeTaskGraphRepairRetryFeedback(wrongProposal, cloned, observer).nextAction).toBeUndefined()
    expect(observer).toHaveBeenCalledTimes(1)
  })

  it("consumes repetition proof safely when its proposal is mutated before binding", () => {
    const value = singleProposal(), observer = vi.fn(() => true), proof = repetitionProof(value)
    ;(value as unknown as { nodes: unknown }).nodes = null
    expect(() => createTaskGraphRepairRetryError(value, singleBlock, proof)).not.toThrow()
    const error = createTaskGraphRepairRetryError(value, singleBlock, proof)
    expect(takeTaskGraphRepairRetryFeedback(error, value, observer)).toEqual({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED })
    expect(observer).not.toHaveBeenCalled()
  })
})
