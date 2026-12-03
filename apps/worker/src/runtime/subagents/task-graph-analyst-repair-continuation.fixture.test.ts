import { MODEL_SCHEMA_VERSION, type HarnessModelRequest, type ModelStreamEvent } from "@jobcopilot/agent-model"
import { describe, expect, it, vi } from "vitest"
import { resolveRootTaskVerificationRequirements } from "../context/root-task-objective.js"
import { appendTaskGraphProposal, createInitialTaskGraphState, TASK_GRAPH_LIMITS } from "../planning/task-graph.js"
import { evaluateTaskGraphObjectiveCoverage } from "../planning/task-graph-objective-coverage.js"
import { TASK_GRAPH_TEMPLATES } from "./task-graph-templates.js"
import {
  createRepairContinuationChildAdapter, deltaRepairContinuationNode, freshRepairContinuationNode, initialRepairContinuationNodes,
  obsoleteRepairContinuationNode, repairContinuationJobIds, repairContinuationRequirements, repairContinuationScoutKeys,
  resolveRepairContinuationFinalItemId,
} from "./task-graph-analyst-repair-continuation.fixture.js"

async function collect(events: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  const result: ModelStreamEvent[] = []
  for await (const event of events) result.push(event)
  return result
}

describe("protected Analyst continuation inputs", () => {
  const groups = [["a1", "a2", "a3", "a4"], ["b1", "b2", "b3", "b4"]] as const

  it("derives the final item only from the completed Root result and its unique exact Turn receipt", () => {
    const scope = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root" }
    const rootResult = { status: "completed", finalItemId: "final-item" }
    const receipt = { id: "terminal-event", sessionId: "session", turnId: "turn", taskId: "root",
      type: "turn.completed", itemId: "final-item", actor: "orchestrator",
      payload: { turnId: "turn", taskId: "root", finalItemId: "final-item", usage: { inputTokens: 2, outputTokens: 1, estimatedCostUsd: 0 } } }
    expect(resolveRepairContinuationFinalItemId(rootResult, [receipt], scope, "terminal-event")).toBe("final-item")
    expect(resolveRepairContinuationFinalItemId(rootResult, [receipt], scope, null)).toBe("final-item")
    expect(resolveRepairContinuationFinalItemId(rootResult, [receipt], scope, undefined)).toBe("final-item")
    expect(resolveRepairContinuationFinalItemId(rootResult, [receipt], { ...scope, finalItemId: "final-item" }, "terminal-event")).toBe("final-item")
    expect(() => resolveRepairContinuationFinalItemId(rootResult, [receipt, receipt], scope, "terminal-event")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId({ ...rootResult, finalItemId: "other-item" }, [receipt], scope, "terminal-event")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId({ ...rootResult, status: "failed" }, [receipt], scope, "terminal-event")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(rootResult, [{ ...receipt, actor: "user" }], scope, "terminal-event")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(rootResult, [{ ...receipt, sessionId: "foreign-session" }], scope, null)).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(rootResult, [{ ...receipt, turnId: "foreign-turn" }], scope, null)).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(rootResult, [{ ...receipt, taskId: "foreign-root" }], scope, null)).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(rootResult, [{ ...receipt, payload: { ...receipt.payload, taskId: "foreign-root" } }], scope, "terminal-event")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(rootResult, [receipt], scope, "other-event")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(rootResult, [receipt], scope, "")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(rootResult, [{ ...receipt, id: "" }], scope, null)).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(rootResult, [receipt], { ...scope, finalItemId: "other-item" }, "terminal-event")).toThrow()
  })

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
