import { describe, expect, it } from "vitest"

import { finalizeTurn, nativeFinalCandidateMatches, serializeFinalResponse, taskGraphFinalSummaryCopiesMatch } from "./finalizer.js"
import { buildGroundedTaskGraphFinalResponse } from "./subagents/task-graph-final-response.js"
import { buildTaskGraphFinalSummaryBinding, TASK_GRAPH_FINAL_SUMMARY_BINDING, type TaskGraphFinalSummaryBinding } from "./subagents/task-graph-final-summary-binding.js"
import { formatTaskGraphFinalSummary } from "./subagents/task-graph-final-summary-format.js"
import { buildTaskGraphFinalSidecars } from "./subagents/objective-tailor-final-sidecar.js"
import { OBJECTIVE_TAILOR_FINAL_OUTCOME_SCHEMA } from "./subagents/objective-tailor-final-summary-binding.js"
import { OBJECTIVE_TAILOR_FINAL_OUTCOME_SIDECAR_SCHEMA, OBJECTIVE_TAILOR_FINAL_OUTCOME_SIDECAR_V2_SCHEMA,
  OBJECTIVE_TAILOR_FINAL_OUTCOME_SIDECAR_V3_SCHEMA } from "@jobcopilot/agent-protocol"
import { ROLE_RESULT_SCHEMA } from "./subagents/role-results.js"
import { taskGraphItemId } from "./subagents/task-graph-snapshot.js"
import type { GraphTaskRow, LoadedGraph } from "./subagents/task-graph-pg-state.js"

function graphBinding(taskId = "task-1", graphRevision = 1): TaskGraphFinalSummaryBinding {
  const task: GraphTaskRow = { id: taskId, role: "scout", taskType: "research", status: "completed", failureReason: null,
    result: { status: "completed" } }
  const loaded = {
    rootTaskId: "root-1", item: { id: taskGraphItemId("root-1"), revision: graphRevision, content: {}, createdAt: new Date(0) },
    snapshot: { nodes: [{ taskId, key: "research", templateId: "scout" }] }, state: { revision: graphRevision }, tasks: new Map([[taskId, task]]),
  } as unknown as LoadedGraph
  const binding = buildTaskGraphFinalSummaryBinding(loaded)
  if (!binding) throw new Error("Expected a current TaskGraph final-summary binding")
  return binding
}

function coverLetterGraphBinding(): TaskGraphFinalSummaryBinding {
  const artifactRef = { artifactId: "private-cover-letter", version: 2, contentHash: `sha256:${"a".repeat(64)}`, sourceDigest: `sha256:${"b".repeat(64)}` }
  const task: GraphTaskRow = { id: "private-cover-letter-task", role: "writer", taskType: "cover_letter_draft", status: "completed", failureReason: null,
    result: { structuredResult: { schemaVersion: ROLE_RESULT_SCHEMA, role: "writer", status: "completed", artifactRef } } }
  const rootTaskId = "root-cover-letter"
  const loaded = { rootTaskId, item: { id: taskGraphItemId(rootTaskId), revision: 2, content: {}, createdAt: new Date(0) },
    snapshot: { nodes: [{ taskId: task.id, key: "writer", templateId: "cover_letter_writer" }] }, state: { revision: 2 },
    tasks: new Map([[task.id, task]]) } as unknown as LoadedGraph
  const binding = buildTaskGraphFinalSummaryBinding(loaded)
  if (!binding) throw new Error("Expected a current cover-letter final-summary binding")
  return binding
}

function followUpGraphBinding(): TaskGraphFinalSummaryBinding {
  const rootTaskId = "root-follow-up"
  const scoutTaskId = "task-scout-failed"
  const reviewerTaskId = "task-review-needs-revision"
  const artifactRef = { artifactId: "private-review-artifact", version: 3, contentHash: `sha256:${"a".repeat(64)}`, sourceDigest: `sha256:${"b".repeat(64)}` }
  const loaded = {
    rootTaskId,
    item: { id: taskGraphItemId(rootTaskId), revision: 5, content: {}, createdAt: new Date(0) },
    snapshot: { nodes: [
      { taskId: scoutTaskId, key: "search", templateId: "scout" },
      { taskId: reviewerTaskId, key: "review", templateId: "reviewer" },
    ] },
    state: { revision: 5 },
    tasks: new Map<string, GraphTaskRow>([
      [scoutTaskId, { id: scoutTaskId, role: "scout", taskType: "research", status: "failed", failureReason: "task_graph_verification_failed",
        result: { structuredResult: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "partial",
          candidates: [{ jobId: "job-follow-up", source: "fixture", url: "https://private.invalid/job-follow-up", evidenceIds: ["read:job:job-follow-up"] }],
          evidence: [{ id: "read:job:job-follow-up", kind: "job", ref: "job-follow-up", source: "fixture" }], summary: "PRIVATE_SCOUT_MODEL_PROSE" } } }],
      [reviewerTaskId, { id: reviewerTaskId, role: "reviewer", taskType: "review", status: "completed", failureReason: null,
        result: { structuredResult: { schemaVersion: ROLE_RESULT_SCHEMA, role: "reviewer", status: "completed", artifactRef,
          reviewStatus: "needs_revision", reviewHash: `sha256:${"c".repeat(64)}` } } }],
    ]),
  } as unknown as LoadedGraph
  const binding = buildTaskGraphFinalSummaryBinding(loaded)
  if (!binding) throw new Error("Expected a current TaskGraph follow-up binding")
  return binding
}

function waveGraphBinding(analystStatus: "completed" | "failed" = "completed",
  analystResultStatus: "completed" | "partial" = "completed"): TaskGraphFinalSummaryBinding {
  const rootTaskId = "root-wave"
  const taskRows: GraphTaskRow[] = [
    { id: "source-a", role: "scout", taskType: "job_discovery", status: "completed", failureReason: null,
      result: { status: "completed", structuredResult: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed",
        candidates: [{ jobId: "job-wave", source: "fixture", url: null, evidenceIds: ["source-job"] }],
        evidence: [{ id: "source-job", kind: "job", ref: "job-wave", source: "fixture" }], summary: "Scout source." } } },
    { id: "source-b", role: "analyst", taskType: "job_analysis", status: analystStatus,
      failureReason: analystStatus === "failed" ? "fixture_failed" : null,
      result: { status: "completed", structuredResult: { schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst", status: analystResultStatus,
        findings: [{ jobId: "job-wave", score: 8, evidenceIds: ["analysis-job"] }],
        evidence: [{ id: "analysis-job", kind: "job", ref: "job-wave", source: "fixture" }], summary: "Analyst source." } } },
  ]
  const graphRevision = 12, loaded = { rootTaskId, item: { id: taskGraphItemId(rootTaskId), revision: graphRevision, content: {}, createdAt: new Date(0) },
    snapshot: { nodes: taskRows.map((row, nodeIndex) => ({ taskId: row.id, key: `source-${nodeIndex + 1}`, templateId: row.role })) },
    state: { revision: graphRevision }, tasks: new Map(taskRows.map(row => [row.id, row])) } as unknown as LoadedGraph
  const base = buildTaskGraphFinalSummaryBinding(loaded)
  if (!base) throw new Error("Expected a current wave TaskGraph binding")
  return { ...base, objectiveTailorFinalOutcome: { schemaVersion: OBJECTIVE_TAILOR_FINAL_OUTCOME_SCHEMA, graphRevision,
    rootAttemptCount: 1, graphDigest: "a".repeat(64), sourceNodeCount: 2, sourceGraphDigest: "b".repeat(64), sourceStatusDigest: "c".repeat(64),
    slots: [{ ordinal: 1, status: "ready", evidenceDigest: "d".repeat(64) }, { ordinal: 2, status: "needs_revision", evidenceDigest: "e".repeat(64) }] } }
}

function boundTerminal(binding: TaskGraphFinalSummaryBinding, responseText: string, finalItemId = "final-item-1") {
  const summary = formatTaskGraphFinalSummary(binding.summary)
  const final = finalizeTurn({ goal: "Find a role", verification: { ok: true, evidenceRefs: [], businessChecks: [] },
    terminalReason: "goal_satisfied", response: responseText, summaryOverride: summary,
    usage: { inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0 }, stepCount: 1, toolCallCount: 0 })
  const sidecars = buildTaskGraphFinalSidecars(binding, finalItemId)
  if (!sidecars?.taskGraphSources) throw new Error("Expected a current TaskGraph source manifest")
  const finalContent = { text: responseText, final, ...sidecars }
  const response = serializeFinalResponse(final)
  return { finalItemId, finalContent, response, [TASK_GRAPH_FINAL_SUMMARY_BINDING]: binding }
}

describe("deterministic finalizer", () => {
  it("always emits the required final shape and attributable usage", () => {
    const response = finalizeTurn({ goal: "Find a role", terminalReason: "budget_exhausted", blocker: "Budget exhausted", usage: { inputTokens: 4, outputTokens: 3, estimatedCostUsd: 0.02 }, stepCount: 2, toolCallCount: 1, next: ["Resume", "Resume"] })
    expect(response).toMatchObject({ completed: false, notCompleted: ["Find a role"], blocker: "Budget exhausted", next: ["Resume"], usage: { inputTokens: 4, outputTokens: 3, estimatedCostUsd: 0.02 } })
    expect(response).not.toHaveProperty("answerEvidence")
    expect(JSON.parse(serializeFinalResponse(response))).toEqual(response)
  })

  it("replaces only the advisory summary while preserving the candidate response", () => {
    const response = finalizeTurn({ goal: "Find a role", verification: { ok: true, evidenceRefs: [], businessChecks: [] }, terminalReason: "goal_satisfied", response: "verified model candidate",
      summaryOverride: "Task-reported results: discovered jobs: 1 (complete).",
      usage: { inputTokens: 1, outputTokens: 2, estimatedCostUsd: 0.01 }, stepCount: 3, toolCallCount: 2 })
    expect(response.response).toBe("verified model candidate")
    expect(response.summary).toBe("Task-reported results: discovered jobs: 1 (complete).")
    expect(response).toMatchObject({ completedTasks: ["Turn goal"], notCompleted: [], stepCount: 3, toolCallCount: 2 })
  })

  it("omits invalid answer evidence without changing the final response or completion decision", () => {
    const response = finalizeTurn({ goal: "Find a role", verification: { ok: true, evidenceRefs: [], businessChecks: [] }, terminalReason: "goal_satisfied",
      response: "Role found.", answerEvidence: { schemaVersion: 1, sources: [{ key: "S1", kind: "job", label: "Engineer", excerpt: "Dublin role." }], rawOutput: "PRIVATE_OUTPUT" },
      usage: { inputTokens: 1, outputTokens: 2, estimatedCostUsd: 0.01 }, stepCount: 3, toolCallCount: 2 })

    expect(response.completed).toBe(true)
    expect(response.response).toBe("Role found.")
    expect(response).not.toHaveProperty("answerEvidence")
    expect(serializeFinalResponse(response)).not.toContain("PRIVATE_OUTPUT")
  })

  it("accepts the deterministic bound response while retaining the raw model candidate for native proof", () => {
    const binding = graphBinding()
    const rawModelCandidate = "All requested jobs were prepared and every application was submitted."
    const groundedResponse = buildGroundedTaskGraphFinalResponse(binding)
    const terminal = boundTerminal(binding, groundedResponse)
    const saved = JSON.parse(terminal.response) as { response: string; summary: string }

    expect(groundedResponse).not.toBe(rawModelCandidate)
    expect(nativeFinalCandidateMatches(terminal, groundedResponse, rawModelCandidate)).toBe(true)
    expect(nativeFinalCandidateMatches(terminal, rawModelCandidate, rawModelCandidate)).toBe(false)
    expect(taskGraphFinalSummaryCopiesMatch(binding, graphBinding(), terminal.finalContent, terminal.response, terminal.finalItemId)).toBe(true)
    expect(terminal.finalContent.text).toBe(groundedResponse)
    expect(terminal.finalContent.final.response).toBe(groundedResponse)
    expect(saved.response).toBe(groundedResponse)
    expect(saved.summary).toBe(formatTaskGraphFinalSummary(binding.summary))
  })

  it("accepts binding-derived optional follow-ups while retaining raw-candidate proof identity", () => {
    const binding = followUpGraphBinding()
    const rawModelCandidate = "PRIVATE_RAW_ADVICE: every application was submitted and received."
    const groundedResponse = buildGroundedTaskGraphFinalResponse(binding)
    const terminal = boundTerminal(binding, groundedResponse)
    const saved = JSON.parse(terminal.response) as { response: string; summary: string }

    expect(groundedResponse).toContain("Suggested next steps (optional):")
    expect(groundedResponse).toContain("Inspect the reported Search task outcome.")
    expect(groundedResponse).toContain("Inspect the recorded material review marked needs revision.")
    expect(groundedResponse).toContain("View the reported material results.")
    for (const privateValue of ["PRIVATE_RAW_ADVICE", "PRIVATE_SCOUT_MODEL_PROSE", "private-review-artifact", "private.invalid", "task-scout-failed"]) {
      expect(groundedResponse).not.toContain(privateValue)
    }
    expect(nativeFinalCandidateMatches(terminal, groundedResponse, rawModelCandidate)).toBe(true)
    expect(nativeFinalCandidateMatches(terminal, rawModelCandidate, rawModelCandidate)).toBe(false)
    expect(taskGraphFinalSummaryCopiesMatch(binding, followUpGraphBinding(), terminal.finalContent, terminal.response, terminal.finalItemId)).toBe(true)
    expect(terminal.finalContent.text).toBe(groundedResponse)
    expect(terminal.finalContent.final.response).toBe(groundedResponse)
    expect(saved.response).toBe(groundedResponse)
    expect(saved.summary).toBe(formatTaskGraphFinalSummary(binding.summary))
  })

  it("persists only the bound settled slot statuses and rejects missing or misplaced sidecars", () => {
    const binding = waveGraphBinding(), responseText = buildGroundedTaskGraphFinalResponse(binding), terminal = boundTerminal(binding, responseText)
    const sidecar = { schemaVersion: OBJECTIVE_TAILOR_FINAL_OUTCOME_SIDECAR_V2_SCHEMA, graphRevision: 12,
      slots: [{ ordinal: 1, status: "ready" }, { ordinal: 2, status: "needs_revision" }],
      sourceCounts: { discoveredJobs: { knownCount: 1, coverage: "complete" }, analyzedJobs: { knownCount: 1, coverage: "complete" } } }
    expect(terminal.finalContent.objectiveTailorFinalOutcomes).toEqual(sidecar)
    const sourceGroups = terminal.finalContent.objectiveTailorSourceGroups
    expect(sourceGroups).toBeDefined()
    expect(sourceGroups?.groups.discoveredJobs).toHaveLength(1)
    expect(sourceGroups?.groups.analyzedJobs).toHaveLength(1)
    expect(terminal.finalContent.final).not.toHaveProperty("objectiveTailorFinalOutcomes")
    expect(terminal.finalContent.final).not.toHaveProperty("objectiveTailorSourceGroups")
    expect(JSON.parse(terminal.response)).not.toHaveProperty("objectiveTailorFinalOutcomes")
    expect(JSON.parse(terminal.response)).not.toHaveProperty("objectiveTailorSourceGroups")
    expect(taskGraphFinalSummaryCopiesMatch(binding, waveGraphBinding(), terminal.finalContent, terminal.response, terminal.finalItemId)).toBe(true)
    expect(taskGraphFinalSummaryCopiesMatch(binding, waveGraphBinding(), { ...terminal.finalContent, objectiveTailorFinalOutcomes: undefined }, terminal.response, terminal.finalItemId)).toBe(false)
    expect(taskGraphFinalSummaryCopiesMatch(binding, waveGraphBinding(), { ...terminal.finalContent,
      objectiveTailorFinalOutcomes: { ...sidecar, slots: [{ ordinal: 1, status: "failed" }, { ordinal: 2, status: "needs_revision" }] } }, terminal.response, terminal.finalItemId)).toBe(false)
    expect(taskGraphFinalSummaryCopiesMatch(binding, waveGraphBinding(), { ...terminal.finalContent,
      objectiveTailorFinalOutcomes: { ...sidecar, graphRevision: 13 } }, terminal.response, terminal.finalItemId)).toBe(false)
    expect(taskGraphFinalSummaryCopiesMatch(binding, waveGraphBinding(), { ...terminal.finalContent,
      objectiveTailorFinalOutcomes: { ...sidecar, sourceCounts: { ...sidecar.sourceCounts,
        discoveredJobs: { knownCount: 2, coverage: "complete" } } } }, terminal.response, terminal.finalItemId)).toBe(false)
    expect(taskGraphFinalSummaryCopiesMatch(binding, waveGraphBinding(), { ...terminal.finalContent,
      objectiveTailorFinalOutcomes: { ...sidecar, sourceCounts: { ...sidecar.sourceCounts,
        analyzedJobs: { knownCount: 1, coverage: "partial" } } } }, terminal.response, terminal.finalItemId)).toBe(false)
    expect(taskGraphFinalSummaryCopiesMatch(binding, waveGraphBinding(), { ...terminal.finalContent,
      objectiveTailorFinalOutcomes: { schemaVersion: OBJECTIVE_TAILOR_FINAL_OUTCOME_SIDECAR_SCHEMA, slots: sidecar.slots } }, terminal.response, terminal.finalItemId)).toBe(false)
    expect(taskGraphFinalSummaryCopiesMatch(binding, waveGraphBinding(), { ...terminal.finalContent,
      objectiveTailorSourceGroups: { ...sourceGroups!, groups: { ...sourceGroups!.groups, discoveredJobs: [] } } }, terminal.response, terminal.finalItemId)).toBe(false)
    expect(taskGraphFinalSummaryCopiesMatch(binding, waveGraphBinding(), { ...terminal.finalContent,
      final: { ...terminal.finalContent.final, objectiveTailorFinalOutcomes: sidecar } }, terminal.response, terminal.finalItemId)).toBe(false)
    expect(taskGraphFinalSummaryCopiesMatch(binding, waveGraphBinding(), { ...terminal.finalContent,
      final: { ...terminal.finalContent.final, objectiveTailorSourceGroups: sourceGroups } }, terminal.response, terminal.finalItemId)).toBe(false)
    expect(taskGraphFinalSummaryCopiesMatch(binding, waveGraphBinding(), { ...terminal.finalContent,
      answerEvidence: { objectiveTailorFinalOutcomes: sidecar } }, terminal.response, terminal.finalItemId)).toBe(false)
    expect(taskGraphFinalSummaryCopiesMatch(binding, waveGraphBinding(), { ...terminal.finalContent,
      evidenceRefs: [{ objectiveTailorFinalOutcomes: sidecar }] }, terminal.response, terminal.finalItemId)).toBe(false)
    const injectedResponse = JSON.stringify({ ...JSON.parse(terminal.response), objectiveTailorFinalOutcomes: sidecar })
    expect(taskGraphFinalSummaryCopiesMatch(binding, waveGraphBinding(), terminal.finalContent, injectedResponse, terminal.finalItemId)).toBe(false)
    const injectedGroupsResponse = JSON.stringify({ ...JSON.parse(terminal.response), objectiveTailorSourceGroups: sourceGroups })
    expect(taskGraphFinalSummaryCopiesMatch(binding, waveGraphBinding(), terminal.finalContent, injectedGroupsResponse, terminal.finalItemId)).toBe(false)

    const currentBinding = { ...binding, objectiveTailorFinalOutcome: { ...binding.objectiveTailorFinalOutcome!,
      reportedScoreFloor: { status: "unavailable" as const } } }
    const currentTerminal = boundTerminal(currentBinding, responseText)
    expect(currentTerminal.finalContent.objectiveTailorFinalOutcomes).toMatchObject({ schemaVersion: OBJECTIVE_TAILOR_FINAL_OUTCOME_SIDECAR_V3_SCHEMA })
    expect(taskGraphFinalSummaryCopiesMatch(currentBinding, currentBinding, currentTerminal.finalContent,
      currentTerminal.response, currentTerminal.finalItemId)).toBe(true)
    expect(taskGraphFinalSummaryCopiesMatch(binding, currentBinding, terminal.finalContent,
      terminal.response, terminal.finalItemId)).toBe(false)
    expect(taskGraphFinalSummaryCopiesMatch(currentBinding, currentBinding, terminal.finalContent,
      terminal.response, terminal.finalItemId)).toBe(false)
  })

  it("finalizes retained partial facts from a failed Analyst without claiming its source group", () => {
    const binding = waveGraphBinding("failed", "partial"), responseText = buildGroundedTaskGraphFinalResponse(binding)
    const terminal = boundTerminal(binding, responseText)
    const sourceManifest = terminal.finalContent.taskGraphSources!
    const scoutKey = sourceManifest.sources.find(source => source.role === "scout")?.sourceKey

    expect(binding.summary.counts.analyzedJobs).toEqual({ knownCount: 1, coverage: "partial" })
    expect(terminal.finalContent.objectiveTailorFinalOutcomes?.sourceCounts.analyzedJobs).toEqual(binding.summary.counts.analyzedJobs)
    expect(sourceManifest.sources.map(source => [source.role, source.taskStatus, source.resultState])).toEqual([
      ["scout", "completed", "valid"], ["analyst", "failed", "valid"],
    ])
    expect(terminal.finalContent.objectiveTailorSourceGroups?.groups).toEqual({ discoveredJobs: [scoutKey], analyzedJobs: [] })
    expect(nativeFinalCandidateMatches(terminal, responseText, "raw candidate")).toBe(true)
    expect(taskGraphFinalSummaryCopiesMatch(binding, waveGraphBinding("failed", "partial"),
      terminal.finalContent, terminal.response, terminal.finalItemId)).toBe(true)

    const eligiblePartial = waveGraphBinding("completed", "partial"), eligibleTerminal = boundTerminal(eligiblePartial, responseText)
    const eligibleAnalystKey = eligibleTerminal.finalContent.taskGraphSources?.sources.find(source => source.role === "analyst")?.sourceKey
    expect(eligiblePartial.summary.counts.analyzedJobs).toEqual({ knownCount: 1, coverage: "partial" })
    expect(eligibleTerminal.finalContent.objectiveTailorSourceGroups?.groups.analyzedJobs).toEqual([eligibleAnalystKey])
    expect(taskGraphFinalSummaryCopiesMatch(binding, binding, { ...terminal.finalContent,
      objectiveTailorSourceGroups: eligibleTerminal.finalContent.objectiveTailorSourceGroups }, terminal.response, terminal.finalItemId)).toBe(false)
  })

  it("rejects matching but noncanonical copies even when the bound summary remains correct", () => {
    const binding = graphBinding()
    const groundedResponse = buildGroundedTaskGraphFinalResponse(binding)
    const terminal = boundTerminal(binding, groundedResponse)
    const wrongResponse = "Wrong reply copied consistently across the final item and serialized response."
    const wrongFinal = { ...terminal.finalContent.final, response: wrongResponse }
    const wrongContent = { ...terminal.finalContent, text: wrongResponse, final: wrongFinal }
    const wrongSerialized = serializeFinalResponse(wrongFinal)

    expect(wrongFinal.summary).toBe(formatTaskGraphFinalSummary(binding.summary))
    expect(wrongContent.text).toBe(wrongResponse)
    expect(wrongFinal.response).toBe(wrongResponse)
    expect((JSON.parse(wrongSerialized) as { response: string }).response).toBe(wrongResponse)
    expect(nativeFinalCandidateMatches({ ...terminal, finalContent: wrongContent, response: wrongSerialized }, wrongResponse, "raw model candidate")).toBe(false)
    expect(taskGraphFinalSummaryCopiesMatch(binding, graphBinding(), wrongContent, wrongSerialized, terminal.finalItemId)).toBe(false)
    expect(taskGraphFinalSummaryCopiesMatch(binding, graphBinding("task-stale"), terminal.finalContent, terminal.response, terminal.finalItemId)).toBe(false)
    expect(taskGraphFinalSummaryCopiesMatch(binding, graphBinding(), {
      ...terminal.finalContent, taskGraphSources: { ...terminal.finalContent.taskGraphSources, sources: [] },
    }, terminal.response, terminal.finalItemId)).toBe(false)
    expect(taskGraphFinalSummaryCopiesMatch(binding, graphBinding(), terminal.finalContent, terminal.response, "different-final-item")).toBe(false)
  })

  it("rejects a tampered v3 artifact commitment during terminal revalidation", () => {
    const binding = coverLetterGraphBinding(), groundedResponse = buildGroundedTaskGraphFinalResponse(binding)
    const terminal = boundTerminal(binding, groundedResponse)
    const manifest = terminal.finalContent.taskGraphSources
    if (!manifest || manifest.schemaVersion !== "agent-harness.v2.task-graph-sources.v4") throw new Error("Expected a v4 final source manifest")
    expect(manifest.sources[0]?.artifactVersionProof).toMatch(/^avp_[a-f0-9]{64}$/)
    const tampered = { ...terminal.finalContent, taskGraphSources: { ...manifest,
      sources: manifest.sources.map((source, index) => index === 0 ? { ...source, artifactVersionProof: `avp_${"0".repeat(64)}` } : source) } }
    expect(taskGraphFinalSummaryCopiesMatch(binding, coverLetterGraphBinding(), tampered, terminal.response, terminal.finalItemId)).toBe(false)
  })

  it("preserves exact candidate matching for unbound final responses", () => {
    const rawModelCandidate = "A verified answer without a TaskGraph binding."
    const final = finalizeTurn({ goal: "Find a role", verification: { ok: true, evidenceRefs: [], businessChecks: [] },
      terminalReason: "goal_satisfied", response: rawModelCandidate,
      usage: { inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0 }, stepCount: 1, toolCallCount: 0 })
    const finalContent = { text: rawModelCandidate, final }
    const response = serializeFinalResponse(final)
    const terminal = { finalContent, response }

    expect(nativeFinalCandidateMatches(terminal, rawModelCandidate, rawModelCandidate)).toBe(true)
    expect(nativeFinalCandidateMatches(terminal, "different persisted text", rawModelCandidate)).toBe(false)
    expect(taskGraphFinalSummaryCopiesMatch(undefined, undefined, finalContent, response, "final-item-1")).toBe(true)
    expect(taskGraphFinalSummaryCopiesMatch(undefined, undefined, { ...finalContent, objectiveTailorFinalOutcomes: { schemaVersion: OBJECTIVE_TAILOR_FINAL_OUTCOME_SIDECAR_SCHEMA, slots: [{ ordinal: 1, status: "ready" }] } }, response, "final-item-1")).toBe(false)
  })
})
