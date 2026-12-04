import { MODEL_SCHEMA_VERSION, type HarnessModelRequest, type ModelStreamEvent } from "@jobcopilot/agent-model"
import type { PoolClient } from "pg"
import { describe, expect, it, vi } from "vitest"
import { resolveRootTaskVerificationRequirements } from "../context/root-task-objective.js"
import { appendTaskGraphProposal, createInitialTaskGraphState, TASK_GRAPH_LIMITS } from "../planning/task-graph.js"
import { evaluateTaskGraphObjectiveCoverage } from "../planning/task-graph-objective-coverage.js"
import { createTaskGraphPlanningTool } from "../tools/planning-executors.js"
import type { TaskGraphCommandPort } from "./task-graph-command-port.js"
import { createGraphTasks } from "./task-graph-pg-create.js"
import { validateRoleResult } from "./role-results.js"
import { projectValidatedRoleResult } from "./task-graph-result-projection.js"
import { taskGraphSnapshot } from "./task-graph-snapshot.js"
import { TASK_GRAPH_TEMPLATES } from "./task-graph-templates.js"
import {
  createRepairContinuationChildAdapter, deltaRepairContinuationNode, freshRepairContinuationNode, initialRepairContinuationNodes,
  obsoleteRepairContinuationNode, rebuiltScoutContinuation, repairContinuationCandidateCountDenial, repairContinuationJobIds,
  repairContinuationRequirements, repairContinuationScoutKeys,
  type RepairContinuationGroups,
} from "./task-graph-analyst-repair-continuation.fixture.js"

async function collect(events: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  const result: ModelStreamEvent[] = []
  for await (const event of events) result.push(event)
  return result
}

describe("protected Analyst continuation inputs", () => {
  const groups = [["a1", "a2", "a3", "a4"], ["b1", "b2", "b3", "b4"]] as const

  it("assigns the Web Objective's candidate count to one Scout lineage and keeps both four-job checks", () => {
    const coverage = (nodes: readonly unknown[]) => {
      const graph = appendTaskGraphProposal(createInitialTaskGraphState(), { expectedRevision: 0, nodes }, {
        registeredTemplateIds: new Set(Object.keys(TASK_GRAPH_TEMPLATES)), maxNodes: TASK_GRAPH_LIMITS.maxNodes, maxDepth: TASK_GRAPH_LIMITS.maxDepth,
      })
      if (!graph.ok) throw new Error(graph.error.code)
      const requirements = resolveRootTaskVerificationRequirements({ verificationRequirements: repairContinuationRequirements })
      expect(requirements.status).toBe("valid")
      return evaluateTaskGraphObjectiveCoverage(requirements, graph.state.nodes, TASK_GRAPH_TEMPLATES, "fixture-root")
    }

    const [first, second] = initialRepairContinuationNodes
    if (!first || !second) throw new Error("Missing the first two Scout groups")
    const fourCandidates = { kind: "candidate_count_gte", minimum: 4 }
    expect(first.verification.criteria).toEqual([{ id: "candidate-count", check: fourCandidates }])
    expect(second.verification.criteria).toEqual([{ id: "second-cohort-count", check: fourCandidates }])
    expect(coverage(initialRepairContinuationNodes)).toEqual({ status: "covered" })
    const duplicateLineage = initialRepairContinuationNodes.map(node =>
      node.key === "scout-b" ? { ...node, verification: first.verification } : node)
    expect(coverage(duplicateLineage)).toEqual({ status: "incomplete", requirements: [
      { id: "candidate-count", role: "scout", ...fourCandidates },
    ] })
  })

  it("uses only the missing group for the delta and both groups for the current Analyst", () => {
    expect(repairContinuationJobIds("scout-a", groups)).toEqual(groups[0])
    expect(repairContinuationJobIds("scout-b", groups)).toEqual(groups[1])
    expect(repairContinuationJobIds("analysis", groups)).toEqual(["a1"])
    expect(repairContinuationJobIds("analysis-repair", groups)).toEqual(["b1"])
    expect(repairContinuationJobIds("fresh-analysis", groups)).toEqual(["a1", "b1"])
    expect(() => repairContinuationJobIds("analysis-repair", [groups[0], groups[0]])).toThrow()
  })

  it("retains the original contract and Scouts when planning fresh work", () => {
    const original = initialRepairContinuationNodes.find(node => node.key === "analysis")
    const repair = deltaRepairContinuationNode("original-task")
    expect(repair.repairOf).toEqual({ nodeKey: "analysis", taskId: "original-task", criterionIds: ["each-scout"] })
    expect(repair.verification.criteria).toEqual(original?.verification.criteria.slice(0, 1))
    expect(freshRepairContinuationNode.verification).toEqual(original?.verification)
    expect(freshRepairContinuationNode.dependsOn).toEqual(repairContinuationScoutKeys)
    expect(freshRepairContinuationNode).not.toHaveProperty("repairOf")
    expect(obsoleteRepairContinuationNode("analysis").dependsOn).toEqual([...repairContinuationScoutKeys, "analysis"])
    expect(obsoleteRepairContinuationNode("analysis-repair").dependsOn).toEqual([...repairContinuationScoutKeys, "analysis-repair"])
    expect(obsoleteRepairContinuationNode("analysis").verification).toEqual(original?.verification)
  })

  it("only emits the repair result after observing its own B read", async () => {
    const scope = { userId: "owner", sessionId: "session", turnId: "turn", taskId: "repair-task" }
    const request: HarnessModelRequest = {
      schemaVersion: MODEL_SCHEMA_VERSION, provider: "fixture", model: "fixture-model", messages: [],
      tools: [{ name: "jobs.get" }], capabilities: { nativeTools: true, streaming: true, structuredOutput: true, continuationCursor: false },
      signal: new AbortController().signal, metadata: { ...scope, stepId: "step" },
    }
    const observe = vi.fn(() => ({ job: { id: "b1", source: "greenhouse" } }))
    const adapter = createRepairContinuationChildAdapter("analysis-repair", groups, scope, observe)
    await expect(collect(adapter.stream({ ...request, metadata: { ...request.metadata, userId: "different-owner" } }))).rejects.toThrow()
    expect(await collect(adapter.stream(request))).toMatchObject([
      { type: "tool_call_completed", name: "jobs.get", arguments: { jobId: "b1" } },
      { type: "completed", finishReason: "tool_calls" },
    ])
    expect(observe).not.toHaveBeenCalled()
    const events = await collect(adapter.stream(request))
    expect(observe).toHaveBeenCalledExactlyOnceWith(request, "jobs.get", { jobId: "b1" })
    const output = events.find(event => event.type === "text_delta")
    expect(output && JSON.parse(output.text)).toMatchObject({ findings: [{ jobId: "b1" }], evidence: [{ ref: "b1" }] })
  })
})

describe("protected fresh Scout continuation inputs", () => {
  const cohorts: RepairContinuationGroups = [["new-a1", "new-a2", "new-a3", "new-a4"], ["new-b1", "new-b2", "new-b3", "new-b4"]]
  const { initialNodes, plan, newAnalyst, scoutKeys } = rebuiltScoutContinuation
  const options = { registeredTemplateIds: new Set(Object.keys(TASK_GRAPH_TEMPLATES)), maxDepth: TASK_GRAPH_LIMITS.maxDepth, maxNodes: TASK_GRAPH_LIMITS.maxNodes }

  it("preserves each distinct Scout contract and remaps only the Analyst selectors in order", () => {
    expect(plan.map(node => node.key)).toEqual([...scoutKeys, "fresh-analysis"])
    const fourCandidates = { kind: "candidate_count_gte", minimum: 4 }
    expect(initialNodes[0]?.verification.criteria).toEqual([{ id: "candidate-count", check: fourCandidates }])
    expect(initialNodes[1]?.verification.criteria).toEqual([
      { id: "second-cohort-count", check: fourCandidates },
      { id: "candidate-evidence", check: { kind: "all_candidates_have_evidence", minimumItems: 4 } },
    ])
    expect(plan[0]?.verification).toEqual(initialNodes[0]?.verification)
    expect(plan[1]?.verification).toEqual(initialNodes[1]?.verification)
    expect(newAnalyst).toMatchObject({ dependsOn: scoutKeys, verification: { criteria: [
      { id: "each-scout", check: {
        kind: "findings_cover_each_scout_candidates_gte", dependencyNodeKeys: scoutKeys, minimumPercent: 25,
      } },
      { id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } },
    ] } })
    expect(newAnalyst).not.toHaveProperty("repairOf")
    const initial = appendTaskGraphProposal(createInitialTaskGraphState(), { expectedRevision: 0, nodes: initialNodes }, options)
    if (!initial.ok) throw new Error(initial.error.code)
    const current = appendTaskGraphProposal(initial.state, { expectedRevision: 1, nodes: plan }, options)
    if (!current.ok) throw new Error(current.error.code)
    const requirements = resolveRootTaskVerificationRequirements({ verificationRequirements: rebuiltScoutContinuation.requirements })
    expect(evaluateTaskGraphObjectiveCoverage(requirements, initial.state.nodes, TASK_GRAPH_TEMPLATES, "fixture-root")).toEqual({ status: "covered" })
    expect(evaluateTaskGraphObjectiveCoverage(requirements, current.state.nodes, TASK_GRAPH_TEMPLATES, "fixture-root")).toEqual({ status: "covered" })
    const taskIds = new Map(current.state.nodes.map(node => [node.key, "task-" + node.key]))
    expect(taskGraphSnapshot(current.state, taskIds).nodes.at(-1)).toMatchObject({
      verificationDisposition: "typed", verification: newAnalyst.verification,
    })
    const wrongSource = { ...newAnalyst, dependsOn: [repairContinuationScoutKeys[0], scoutKeys[1]] }
    const wrongPlan = appendTaskGraphProposal(initial.state, { expectedRevision: 1, nodes: [...plan.slice(0, 2), wrongSource] }, options)
    if (!wrongPlan.ok) throw new Error(wrongPlan.error.code)
    expect(() => taskGraphSnapshot(wrongPlan.state, taskIds)).toThrow("task_graph_snapshot_verification_dependency_invalid")
    expect(appendTaskGraphProposal(initial.state, { expectedRevision: 0, nodes: plan }, options))
      .toMatchObject({ ok: false, error: { code: "revision_mismatch" } })
  })

  it("reproduces the ordinary plan denial for the unchanged Objective candidate count on a resumed Step", async () => {
    const initial = appendTaskGraphProposal(createInitialTaskGraphState(), { expectedRevision: 0, nodes: initialNodes }, options)
    if (!initial.ok) throw new Error(initial.error.code)
    const rootTaskId = "fixture-root", userId = "fixture-owner", sessionId = "fixture-session", turnId = "fixture-turn"
    const requirements = resolveRootTaskVerificationRequirements({ verificationRequirements: repairContinuationRequirements })
    expect(evaluateTaskGraphObjectiveCoverage(requirements, initial.state.nodes, TASK_GRAPH_TEMPLATES, rootTaskId)).toEqual({ status: "covered" })
    const previous = { ...initial.state, nodes: initial.state.nodes.map(node => ({
      ...node, status: node.templateId === "scout" ? "completed" as const : "failed" as const,
    })) }
    const taskIds = new Map(previous.nodes.map(node => [node.key, "task-" + node.key]))
    const parent = { budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 4, maxFanOut: 4, maxAttempts: 2 } } }
    const provenance = { currentInputCheckpoint: { inputThroughSequence: 4n },
      sourceInputCheckpointByNodeKey: new Map(previous.nodes.map(node => [node.key, { inputThroughSequence: 1n }])) }
    const query = vi.fn(async () => ({ rows: [] }))
    const client = { query } as unknown as Pick<PoolClient, "query">
    const append = vi.fn<NonNullable<TaskGraphCommandPort["appendAndScheduleWithReconciliation"]>>(async input => {
      const { state, created, readyTaskIds } = await createGraphTasks(client, input, parent, previous, taskIds, provenance)
      return { status: "accepted", revision: state.revision, nodes: created, readyTaskIds }
    })
    const unexpectedCommand = () => Promise.reject(new Error("Expected the reconciliation planning entry"))
    const tool = createTaskGraphPlanningTool({
      commandPort: { appendAndSchedule: unexpectedCommand, readCurrent: unexpectedCommand, appendAndScheduleWithReconciliation: append },
      templates: TASK_GRAPH_TEMPLATES, verificationRequirements: requirements, turnLeaseOwner: "resumed-worker", turnLeaseVersion: 2,
      parentLeaseOwner: "resumed-worker", parentAttemptCount: () => 1,
    })
    const stepId = "steer-consuming-step", toolCallId = "fresh-plan"
    await expect(tool.execute({
      scope: { userId }, sessionId, turnId, stepId, toolCallId, rootTaskId, taskId: rootTaskId,
      capabilities: ["canManageChildren"], remainingTurnSteps: 2, reportProgress: async () => undefined, signal: new AbortController().signal,
    }, { expectedRevision: previous.revision, nodes: plan })).rejects.toMatchObject({
      code: repairContinuationCandidateCountDenial.code, safeOutput: repairContinuationCandidateCountDenial,
    })
    expect(append).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ verificationRequirements: requirements }),
      expect.objectContaining({ decision: "revise", expectedRevision: previous.revision, callId: toolCallId,
        scope: expect.objectContaining({ userId, sessionId, turnId, rootTaskId, stepId }) }))
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('FROM "agent_events"'),
      [sessionId, turnId, "agent.objective.locations_accepted", userId])
  })

  it("searches the new role and selects only fresh group evidence", async () => {
    const scope = { userId: "owner", sessionId: "session", turnId: "turn", taskId: "new-scout" }
    const request: HarnessModelRequest = {
      schemaVersion: MODEL_SCHEMA_VERSION, provider: "fixture", model: "fixture-model", messages: [],
      tools: [{ name: "jobs.search" }], capabilities: { nativeTools: true, streaming: true, structuredOutput: true, continuationCursor: false },
      signal: new AbortController().signal, metadata: { ...scope, stepId: "step" },
    }
    expect(repairContinuationJobIds("fresh-scout-a", cohorts)).toEqual(cohorts[0])
    expect(repairContinuationJobIds("fresh-scout-b", cohorts)).toEqual(cohorts[1])
    expect(repairContinuationJobIds("fresh-analysis", cohorts)).toEqual(["new-a1", "new-b1"])
    const rows = [...cohorts.flat(), "old-a1"].map(id => ({ id, source: "greenhouse" }))
    const scout = createRepairContinuationChildAdapter("fresh-scout-a", cohorts, scope, () => ({ jobs: rows }))
    expect(await collect(scout.stream(request))).toMatchObject([
      { type: "tool_call_completed", name: "jobs.search", arguments: { target: rebuiltScoutContinuation.target } },
      { type: "completed", finishReason: "tool_calls" },
    ])
    const result = (await collect(scout.stream(request))).find(event => event.type === "text_delta")
    if (!result) throw new Error("Missing fresh Scout evidence")
    const stored = validateRoleResult(JSON.parse(result.text), "scout")
    expect(stored).toMatchObject({ candidates: cohorts[0].map(jobId => ({ jobId })) })
    expect(projectValidatedRoleResult(stored)).toMatchObject({
      candidateCount: 4, evidenceCount: 4,
      candidates: ["new-a1", "new-a2", "new-a3"].map(jobId => ({ jobId, source: "greenhouse", evidenceKinds: ["job"] })),
    })
  })
})
