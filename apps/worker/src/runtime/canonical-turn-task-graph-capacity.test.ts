import { describe, expect, it } from "vitest"
import type { TaskGraphCurrentNode } from "./subagents/task-graph-command-port.js"
import { withTaskGraphCurrentPlanningObservation } from "./canonical-turn-task-graph-capacity.js"

function currentNode(overrides: Partial<TaskGraphCurrentNode> = {}): TaskGraphCurrentNode {
  return {
    key: "current", templateId: "scout", goal: "Find evidence", successCriteria: ["Return evidence"], dependsOn: [],
    taskId: "private-task-id", status: "failed", readiness: "terminal", resultSummary: null, failureReason: null,
    ...overrides,
  }
}

function capacity(nodes: readonly TaskGraphCurrentNode[]) {
  const value = withTaskGraphCurrentPlanningObservation({ kind: "task_graph_current", revision: 4, nodes }, undefined, 4, nodes, 160_000)
  return "nodeCapacity" in value ? value.nodeCapacity : undefined
}

function planningFacts() {
  const count = (knownCount: number) => ({ coverage: "complete", knownCount })
  return {
    graphRevision: 4,
    counts: {
      analyzedJobs: count(6), artifactReferences: count(7), discoveredJobs: count(8),
      prepareJobs: count(9), reviewOutcomes: count(10),
    },
  }
}

describe("current TaskGraph capacity projection", () => {
  it("reserves only the last lifetime slot while typed criteria have no accepted repair", () => {
    const value = capacity([currentNode({ verificationCriterionIds: ["finding-count"] })])

    expect(value).toEqual({ nodeCount: 1, maxNodes: 8, remaining: 7, ordinaryRemaining: 6, reserveActive: true, repairRecorded: false })
    expect(Object.keys(value ?? {}).sort()).toEqual([
      "maxNodes", "nodeCount", "ordinaryRemaining", "remaining", "repairRecorded", "reserveActive",
    ])
    expect(JSON.stringify(value)).not.toContain("private-task-id")
  })

  it("releases the global reserve for a current accepted repair relation", () => {
    const value = capacity([
      currentNode({ key: "target", verificationCriterionIds: ["finding-count"] }),
      currentNode({
        key: "repair", taskId: "repair-private-id", verificationCriterionIds: ["finding-count"],
        repairOf: { graphRootTaskId: "root-private-id", nodeKey: "target", taskId: "target-private-id", criterionIds: ["finding-count"] },
      }),
    ])

    expect(value).toMatchObject({ nodeCount: 2, maxNodes: 8, remaining: 6, ordinaryRemaining: 6, reserveActive: false, repairRecorded: true })
    expect(JSON.stringify(value)).not.toMatch(/private|root-private|target-private/)
  })

  it("keeps eight-node legacy and already-full typed histories readable with no append capacity", () => {
    const legacy = capacity(Array.from({ length: 8 }, (_, index) => currentNode({ key: `legacy-${index}` })))
    const oldTyped = capacity(Array.from({ length: 8 }, (_, index) => currentNode({ key: `typed-${index}`, verificationCriterionIds: ["finding-count"] })))

    expect(legacy).toMatchObject({ nodeCount: 8, remaining: 0, ordinaryRemaining: 0, reserveActive: false, repairRecorded: false })
    expect(oldTyped).toMatchObject({ nodeCount: 8, remaining: 0, ordinaryRemaining: 0, reserveActive: false, repairRecorded: false })
  })

  it("omits unsupported capacity without changing the base observation", () => {
    const nodes = Array.from({ length: 9 }, (_, index) => currentNode({ key: `unsupported-${index}` }))
    const base = { kind: "task_graph_current", revision: 4, nodes }

    expect(withTaskGraphCurrentPlanningObservation(base, undefined, 4, nodes, 160_000)).toEqual(base)
  })

  it("keeps capacity and drops optional counts when both facts cannot fit together", () => {
    const nodes = [currentNode({ verificationCriterionIds: ["finding-count"] })]
    const base = { kind: "task_graph_current", revision: 4, nodes, padding: "x".repeat(800) }
    const facts = planningFacts()
    const capacityOnly = withTaskGraphCurrentPlanningObservation(base, undefined, 4, nodes, 10_000)
    const countsOnly = withTaskGraphCurrentPlanningObservation(base, facts, 4, nodes, 10_000)
    const capacityValue = "nodeCapacity" in capacityOnly ? capacityOnly.nodeCapacity : undefined
    const countValue = "taskReportedCounts" in countsOnly ? countsOnly.taskReportedCounts : undefined
    expect(capacityValue).toBeDefined()
    expect(countValue).toBeDefined()

    const capacityLength = JSON.stringify({ ...base, nodeCapacity: capacityValue }).length
    const countsLength = JSON.stringify({ ...base, taskReportedCounts: countValue }).length
    const maxChars = Math.max(capacityLength, countsLength)
    const combinedLength = JSON.stringify({ ...base, nodeCapacity: capacityValue, taskReportedCounts: countValue }).length
    expect(capacityLength).toBeLessThanOrEqual(maxChars)
    expect(countsLength).toBeLessThanOrEqual(maxChars)
    expect(combinedLength).toBeGreaterThan(maxChars)

    const result = withTaskGraphCurrentPlanningObservation(base, facts, 4, nodes, maxChars)
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(maxChars)
    expect(JSON.stringify(result)).toBe(JSON.stringify({ ...base, nodeCapacity: capacityValue }))
    expect(result).toHaveProperty("nodeCapacity", capacityValue)
    expect(result).not.toHaveProperty("taskReportedCounts")
  })

  it("preserves legacy serialized bytes when all projected facts fit", () => {
    const nodes = [currentNode({ status: "completed", verificationCriterionIds: ["finding-count"] })]
    const base = { kind: "task_graph_current", revision: 4, nodes }
    const facts = {
      ...planningFacts(),
      scoutOverlap: {
        coverage: "complete",
        scouts: [{
          key: "current", taskStatus: "completed", resultStatus: "completed", resultCoverage: "complete",
          reportedCount: 8, sharedCount: 3,
        }],
      },
    }

    const result = withTaskGraphCurrentPlanningObservation(base, facts, 4, nodes, 10_000)

    expect(JSON.stringify(result)).toBe(JSON.stringify({
      ...base,
      taskReportedCounts: {
        discoveredJobs: { knownCount: 8, coverage: "complete" },
        analyzedJobs: { knownCount: 6, coverage: "complete" },
        prepareJobs: { knownCount: 9, coverage: "complete" },
        artifactReferences: { knownCount: 7, coverage: "complete" },
        reviewOutcomes: { knownCount: 10, coverage: "complete" },
      },
      nodeCapacity: {
        nodeCount: 1, maxNodes: 8, remaining: 7, ordinaryRemaining: 6, reserveActive: true, repairRecorded: false,
      },
      taskReportedScoutOverlap: {
        coverage: "complete",
        scouts: [{
          key: "current", taskStatus: "completed", resultCoverage: "complete", reportedCount: 8, sharedCount: 3,
        }],
      },
    }))
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(10_000)
  })

  it("omits capacity when the base plus capacity exceeds the limit", () => {
    const nodes = [currentNode({ verificationCriterionIds: ["finding-count"] })]
    const base = { kind: "task_graph_current", revision: 4, nodes }
    const maxChars = JSON.stringify(base).length

    const result = withTaskGraphCurrentPlanningObservation(base, undefined, 4, nodes, maxChars)

    expect(result).toEqual(base)
    expect(JSON.stringify(result).length).toBe(maxChars)
  })
})
