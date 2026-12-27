import { describe, expect, it } from "vitest"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import type { TaskGraphSnapshot } from "./task-graph-snapshot.js"
import type { TaskGraphExecutionScope, TaskGraphTaskTemplate } from "./task-graph-schedule-input.js"
import type { TaskGraphNodeProposal } from "../planning/task-graph.js"
import {
  createRepairRepetitionEvidence,
  createRepairRepetitionTracker,
  type RepairRepetitionEvidence,
} from "./task-graph-repair-repetition.js"
import { sealRepairRepetitionPrior } from "./task-graph-repair-restart.js"

const scope: TaskGraphExecutionScope = {
  userId: "user-a", sessionId: "session-a", turnId: "turn-a", rootTaskId: "root-a", parentTaskId: "root-a",
  stepId: "step-a", turnLeaseOwner: "turn-owner", turnLeaseVersion: 4, parentLeaseOwner: "root-owner", parentAttemptCount: 2,
}
const verification = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout" as const,
  criteria: [{ id: "count", check: { kind: "candidate_count_gte" as const, minimum: 2 } }] }
const target: TaskGraphSnapshot["nodes"][number] = { key: "target", taskId: "target-task", templateId: "scout",
  goal: "Find roles", successCriteria: ["Find roles"], dependsOn: [], depth: 1, verificationDisposition: "typed", verification }
const proposalNode: TaskGraphNodeProposal = { key: "repair-a", templateId: "scout", goal: "Try again", successCriteria: ["Find roles"],
  dependsOn: [], verification, repairOf: { graphRootTaskId: "root-a", nodeKey: "target", taskId: "target-task", criterionIds: ["count"] } }
const template: TaskGraphTaskTemplate = { role: "scout", taskType: "discovery", allowedActions: ["jobs.search"] }

function evidence(overrides: Partial<Parameters<typeof createRepairRepetitionEvidence>[0]> = {}): RepairRepetitionEvidence | undefined {
  const node = overrides.proposalNode ?? proposalNode
  const graphRevision = overrides.graphRevision ?? 7, expectedRevision = overrides.expectedRevision ?? graphRevision
  const proposal = overrides.proposal ?? { expectedRevision, nodes: [node] }
  return createRepairRepetitionEvidence({ scope, graphRevision, expectedRevision, currentInputCheckpoint: { inputThroughSequence: 11n },
    target, rootTarget: target, template, exhaustedCriterionIds: ["count"], ...overrides, proposal, proposalNode: node })
}

function observe(tracker: ReturnType<typeof createRepairRepetitionTracker>, item: RepairRepetitionEvidence): boolean {
  const callback = tracker.begin()
  const repeated = callback(item)
  tracker.finish(callback)
  return repeated
}

describe("repair repetition evidence", () => {
  it("ignores only the proposed key and wording, and compares separate Root Steps", () => {
    const first = evidence()!
    const revisedNode = { ...proposalNode, key: "renamed", goal: "Different prose", successCriteria: ["New words"] }
    const revised = evidence({ scope: { ...scope, stepId: "step-b" }, proposalNode: revisedNode })!
    expect(revised.fingerprint).toBe(first.fingerprint)
    expect(revised.stepId).not.toBe(first.stepId)
    const tracker = createRepairRepetitionTracker()
    expect(observe(tracker, first)).toBe(false)
    expect(observe(tracker, revised)).toBe(true)
  })

  it.each([
    ["owner", { scope: { ...scope, userId: "user-b" } }],
    ["lease owner", { scope: { ...scope, turnLeaseOwner: "other" } }],
    ["lease version", { scope: { ...scope, turnLeaseVersion: 5 } }],
    ["parent attempt", { scope: { ...scope, parentAttemptCount: 3 } }],
    ["graph revision", { graphRevision: 8, expectedRevision: 8 }],
    ["input checkpoint", { currentInputCheckpoint: { inputThroughSequence: 12n } }],
    ["target task", { target: { ...target, taskId: "other-task" }, proposalNode: { ...proposalNode,
      repairOf: { ...proposalNode.repairOf!, taskId: "other-task" } } }],
    ["target dependencies", { target: { ...target, dependsOn: ["new-dependency"] } }],
    ["repair dependencies", { proposalNode: { ...proposalNode, dependsOn: ["new-dependency"] } }],
    ["template", { template: { ...template, taskType: "research" } }],
    ["verification", { proposalNode: { ...proposalNode, verification: { ...verification, criteria: [
      { id: "count", check: { kind: "candidate_count_gte" as const, minimum: 3 } },
    ] } } }],
    ["requested criteria", { target: { ...target, verification: { ...verification, criteria: [
      { id: "other", check: { kind: "candidate_count_gte" as const, minimum: 2 } },
    ] } }, rootTarget: { ...target, verification: { ...verification, criteria: [
      { id: "other", check: { kind: "candidate_count_gte" as const, minimum: 2 } },
    ] } }, proposalNode: { ...proposalNode, verification: { ...verification, criteria: [
      { id: "other", check: { kind: "candidate_count_gte" as const, minimum: 2 } },
    ] }, repairOf: { ...proposalNode.repairOf!, criterionIds: ["other"] } }, exhaustedCriterionIds: ["other"] }],
  ])("changes the fingerprint when %s changes", (_name, change) => {
    expect(evidence(change as Partial<Parameters<typeof createRepairRepetitionEvidence>[0]>)?.fingerprint)
      .not.toBe(evidence()?.fingerprint)
  })

  it("changes the fingerprint when a valid partial exhausted subset changes", () => {
    const twoCriteriaVerification = { ...verification, criteria: [...verification.criteria,
      { id: "evidence", check: { kind: "evidence_count_gte" as const, minimum: 1 } }] }
    const relation = { ...proposalNode.repairOf!, criterionIds: ["count", "evidence"] }
    const twoCriteriaTarget = { ...target, verification: twoCriteriaVerification }
    const twoCriteriaNode = { ...proposalNode, verification: twoCriteriaVerification, repairOf: relation }
    const count = evidence({ target: twoCriteriaTarget, rootTarget: twoCriteriaTarget, proposalNode: twoCriteriaNode,
      exhaustedCriterionIds: ["count"] })
    const second = evidence({ target: twoCriteriaTarget, rootTarget: twoCriteriaTarget, proposalNode: twoCriteriaNode,
      exhaustedCriterionIds: ["evidence"] })
    expect(count).toBeDefined()
    expect(second).toBeDefined()
    expect(second?.fingerprint).not.toBe(count?.fingerprint)
  })

  it("accepts ordinary and nested targets while binding the nested lineage", () => {
    const ordinary = evidence()
    const nestedTarget = { ...target, key: "prior-repair", taskId: "prior-task",
      repairOf: { graphRootTaskId: "root-a", nodeKey: "target", taskId: "target-task", criterionIds: ["count"] } }
    const nested = evidence({ target: nestedTarget, proposalNode: { ...proposalNode,
      repairOf: { graphRootTaskId: "root-a", nodeKey: "prior-repair", taskId: "prior-task", criterionIds: ["count"] } } })
    expect(ordinary).toBeDefined()
    expect(nested).toBeDefined()
    expect(nested?.fingerprint).not.toBe(ordinary?.fingerprint)
  })

  it("withholds evidence for absent, malformed, or impossible checkpoint and step data", () => {
    expect(evidence({ currentInputCheckpoint: null })).toBeUndefined()
    expect(evidence({ currentInputCheckpoint: { inputThroughSequence: -1n } })).toBeUndefined()
    expect(evidence({ scope: { ...scope, stepId: " " } })).toBeUndefined()
    expect(evidence({ expectedRevision: 8 })).toBeUndefined()
  })
})

describe("per-instance repair repetition tracker", () => {
  it("matches one sealed prior after lease and Root attempt change, using a distinct new Step", () => {
    const prior = sealRepairRepetitionPrior({ scope: { userId: scope.userId, sessionId: scope.sessionId,
      turnId: scope.turnId, rootTaskId: scope.rootTaskId }, stepId: "step-before-restart", inputThroughSequence: 11n,
    proposal: { expectedRevision: 7, nodes: [proposalNode] }, blocks: [{ nodeIndex: 0, criterionIndexes: [0] }] })
    expect(prior).toBeDefined()
    const tracker = createRepairRepetitionTracker(prior)
    const current = evidence({ scope: { ...scope, stepId: "step-after-restart", turnLeaseOwner: "new-worker",
      turnLeaseVersion: 5, parentLeaseOwner: "new-root-attempt", parentAttemptCount: 3 },
      proposalNode: { ...proposalNode, key: "renamed", goal: "Changed wording", successCriteria: ["New words"] } })!
    expect(observe(tracker, current)).toBe(true)
  })

  it.each([
    ["another owner", { scope: { ...scope, userId: "user-b" } }],
    ["new input", { currentInputCheckpoint: { inputThroughSequence: 12n } }],
    ["new revision", { graphRevision: 8, expectedRevision: 8 }],
    ["new dependency", { proposalNode: { ...proposalNode, dependsOn: ["other"] } }],
    ["new typed check", { proposalNode: { ...proposalNode, verification: { ...verification, criteria: [
      { id: "count", check: { kind: "candidate_count_gte" as const, minimum: 3 } },
    ] } } }],
  ])("does not match recovered evidence after %s", (_name, change) => {
    const prior = sealRepairRepetitionPrior({ scope: { userId: scope.userId, sessionId: scope.sessionId,
      turnId: scope.turnId, rootTaskId: scope.rootTaskId }, stepId: "step-before-restart", inputThroughSequence: 11n,
    proposal: { expectedRevision: 7, nodes: [proposalNode] }, blocks: [{ nodeIndex: 0, criterionIndexes: [0] }] })
    const tracker = createRepairRepetitionTracker(prior)
    const current = evidence({ scope: { ...scope, stepId: "step-after-restart" },
      ...(change as Partial<Parameters<typeof createRepairRepetitionEvidence>[0]>) })
    expect(current).toBeDefined()
    expect(observe(tracker, current!)).toBe(false)
  })

  it("consumes recovered evidence on an early call and cannot reuse it in a second tool", () => {
    const prior = sealRepairRepetitionPrior({ scope: { userId: scope.userId, sessionId: scope.sessionId,
      turnId: scope.turnId, rootTaskId: scope.rootTaskId }, stepId: "step-before-restart", inputThroughSequence: 11n,
    proposal: { expectedRevision: 7, nodes: [proposalNode] }, blocks: [{ nodeIndex: 0, criterionIndexes: [0] }] })
    const first = createRepairRepetitionTracker(prior), second = createRepairRepetitionTracker(prior)
    const early = first.begin()
    first.finish(early)
    const current = evidence({ scope: { ...scope, stepId: "step-after-restart" } })!
    expect(observe(first, current)).toBe(false)
    expect(observe(second, current)).toBe(false)
  })

  it("does not hint for the prior Step itself or an overlapping recovered attempt", () => {
    const prior = sealRepairRepetitionPrior({ scope: { userId: scope.userId, sessionId: scope.sessionId,
      turnId: scope.turnId, rootTaskId: scope.rootTaskId }, stepId: "step-before-restart", inputThroughSequence: 11n,
    proposal: { expectedRevision: 7, nodes: [proposalNode] }, blocks: [{ nodeIndex: 0, criterionIndexes: [0] }] })
    const replayTracker = createRepairRepetitionTracker(prior)
    expect(observe(replayTracker, evidence({ scope: { ...scope, stepId: "step-before-restart" } })!)).toBe(false)

    const overlappingTracker = createRepairRepetitionTracker(prior), first = overlappingTracker.begin(), second = overlappingTracker.begin()
    expect(first(evidence({ scope: { ...scope, stepId: "parallel-a" } })!)).toBe(false)
    expect(second(evidence({ scope: { ...scope, stepId: "parallel-b" } })!)).toBe(false)
    overlappingTracker.finish(first)
    overlappingTracker.finish(second)
    expect(observe(overlappingTracker, evidence({ scope: { ...scope, stepId: "after-overlap-a" } })!)).toBe(false)
    expect(observe(overlappingTracker, evidence({ scope: { ...scope, stepId: "after-overlap-b" } })!)).toBe(true)
  })

  it("needs the same fingerprint on a distinct step and has no state in a new tool instance", () => {
    const first = evidence()!, second = evidence({ scope: { ...scope, stepId: "step-b" } })!
    const tracker = createRepairRepetitionTracker()
    expect(observe(tracker, first)).toBe(false)
    expect(observe(tracker, second)).toBe(true)
    expect(observe(createRepairRepetitionTracker(), second)).toBe(false)
  })

  it("clears the previous observation when a tool call ends without eligible feedback", () => {
    const tracker = createRepairRepetitionTracker(), first = evidence()!, second = evidence({ scope: { ...scope, stepId: "step-b" } })!
    expect(observe(tracker, first)).toBe(false)
    const noFeedback = tracker.begin()
    tracker.finish(noFeedback)
    expect(observe(tracker, second)).toBe(false)
    expect(observe(tracker, evidence({ scope: { ...scope, stepId: "step-c" } })!)).toBe(true)
  })

  it("suppresses the entire overlapping A/B/C cluster until all executions finish", () => {
    const tracker = createRepairRepetitionTracker()
    const a = tracker.begin(), b = tracker.begin()
    expect(b(evidence({ scope: { ...scope, stepId: "step-b" } })!)).toBe(false)
    tracker.finish(b)
    const c = tracker.begin()
    expect(c(evidence({ scope: { ...scope, stepId: "step-c" } })!)).toBe(false)
    tracker.finish(c)
    expect(a(evidence({ scope: { ...scope, stepId: "step-a" } })!)).toBe(false)
    tracker.finish(a)
    expect(observe(tracker, evidence({ scope: { ...scope, stepId: "step-d" } })!)).toBe(false)
    expect(observe(tracker, evidence({ scope: { ...scope, stepId: "step-e" } })!)).toBe(true)
  })

  it("keeps finalization isolated between tracker instances", () => {
    const first = createRepairRepetitionTracker(), second = createRepairRepetitionTracker()
    const callback = first.begin()
    second.finish(callback)
    expect(callback(evidence()!)).toBe(false)
    first.finish(callback)
    expect(observe(first, evidence({ scope: { ...scope, stepId: "step-b" } })!)).toBe(true)
  })
})
