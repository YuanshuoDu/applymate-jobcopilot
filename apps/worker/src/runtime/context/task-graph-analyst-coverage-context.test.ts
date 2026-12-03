import { describe, expect, it } from "vitest"
import { TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, type TaskGraphVerificationEvidenceProjection } from "../planning/task-graph-verification.js"
import { TASK_GRAPH_SNAPSHOT_VERSION, type TaskGraphSnapshot } from "../subagents/task-graph-snapshot.js"
import {
  analystCoverageForClaim, attachAnalystCoverageCandidate, projectAnalystCoverageShortfalls, recordConfirmedAnalystCoverage, withAnalystCoverageObservation,
  type AnalystCoverageCandidate,
} from "./task-graph-analyst-coverage-context.js"
import type { StepContextRequest } from "./step-context-builder.js"

const snapshot: TaskGraphSnapshot = {
  schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION,
  nodes: ["scout-x", "other", "scout-b", "scout-a"].map(key => ({
    key, taskId: key + "-task", templateId: key === "other" ? "analyst" : "scout",
    goal: "Discover a cohort", successCriteria: ["Find jobs"],
    dependsOn: [], depth: 1,
  })),
}
const schemaVersion = TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION
const scout = (...jobIds: string[]): TaskGraphVerificationEvidenceProjection => ({
  schemaVersion, role: "scout", candidates: jobIds.map(jobId => ({ jobId, evidenceIds: [] })), evidenceIds: [],
})
const analyst = (...jobIds: string[]): TaskGraphVerificationEvidenceProjection => ({
  schemaVersion, role: "analyst", findings: jobIds.map(jobId => ({ jobId, score: 8, evidenceIds: [] })), evidenceIds: [],
})
const keys = ["scout-a", "scout-b"]

describe("verified Analyst coverage shortfalls", () => {
  it.each([
    ["job-a", 2],
    ["job-b", 3],
  ] as const)("identifies the deficiency opposite %s in the full visible Scout order", (reported, position) => {
    const groups = projectAnalystCoverageShortfalls(snapshot, keys, 25, analyst(reported),
      new Map([["scout-a", scout("a1", "a2", "a3", "job-a")], ["scout-b", scout("b1", "b2", "b3", "job-b")]]))
    expect(groups).toEqual([{ scoutNodePosition: position, actualCount: 0, requiredCount: 1 }])
  })

  it("counts shared findings in both selected groups with the existing integer threshold", () => {
    const sources = new Map([["scout-a", scout("shared", "a1")], ["scout-b", scout("shared", "b1", "b2")]])
    expect(projectAnalystCoverageShortfalls(snapshot, keys, 50, analyst("shared"), sources))
      .toEqual([{ scoutNodePosition: 2, actualCount: 1, requiredCount: 2 }])
    expect(projectAnalystCoverageShortfalls(snapshot, keys, 50, analyst("shared", "b1"), sources)).toBeUndefined()
  })

  it("omits a different failure cause or an unavailable group", () => {
    const sources = new Map([["scout-a", scout("a1")], ["scout-b", scout("b1")]])
    for (const found of [analyst(), analyst("outside"), analyst("a1", "a1")]) {
      expect(projectAnalystCoverageShortfalls(snapshot, keys, 50, found, sources)).toBeUndefined()
    }
    expect(projectAnalystCoverageShortfalls(snapshot, keys, 50, analyst("a1"), new Map([["scout-a", scout("a1")]]))).toBeUndefined()
  })
})

describe("private coverage proof", () => {
  it("strips a supplied hint and renders only the exact live observation after confirmed readback", () => {
    const scope = {
      userId: "owner-private", sessionId: "session-private", turnId: "turn-private", rootTaskId: "root-private", parentTaskId: "root-private",
      turnLeaseOwner: "lease-private", turnLeaseVersion: 1, parentLeaseOwner: "lease-private", parentAttemptCount: 1,
    }
    const graph = { kind: "task_graph_current", revision: 3, nodes: [] }
    const checkpoint = { inputThroughSequence: 4n, consumedInputIds: ["private-input"] }
    const groups = [{ scoutNodePosition: 2, actualCount: 0, requiredCount: 1 }]
    const candidate: AnalystCoverageCandidate = {
      binding: { scope, graphItemId: "private-document", revision: 3, taskIds: ["private-task-1", "private-task-2", "private-task-3"] },
      observed: { stepId: "private-step", graphDigest: "f".repeat(64), checkpoint, taskEvidence: [] },
      verifyWithClient: async () => groups,
    }
    const hintId = "task-graph-analyst-coverage-shortfall"
    const request: StepContextRequest = {
      scope, sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId, stepId: candidate.observed.stepId,
      snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], taskGraphRevision: 3,
        toolObservations: [{ id: "task-graph-current", content: graph }, { id: hintId, content: "supplied hint" }] },
    }
    const claimed = { inputs: [], newlyClaimedInputIds: [] }
    const read = (input = request) => withAnalystCoverageObservation(input, claimed, checkpoint, false)
    const sanitized = [{ id: "task-graph-current", content: graph }]
    expect(read()).toEqual(sanitized)
    expect(analystCoverageForClaim(request, checkpoint)).toBeUndefined()
    attachAnalystCoverageCandidate(graph, candidate)
    expect(analystCoverageForClaim(request, checkpoint)).toBe(candidate)
    expect(read()).toEqual(sanitized)
    recordConfirmedAnalystCoverage(claimed, candidate, groups)
    expect(read({ ...request, taskId: "other-root" })).toEqual(sanitized)
    expect(read({ ...request, stepId: "other-step" })).toEqual(sanitized)
    expect(read({ ...request, snapshot: { ...request.snapshot, taskGraphRevision: 4 } })).toEqual(sanitized)
    expect(read()).toEqual([...sanitized, { id: hintId, content: { kind: "task_graph_analyst_coverage_shortfall", groups } }])
  })
})
