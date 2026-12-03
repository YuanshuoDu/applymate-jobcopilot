import { MODEL_SCHEMA_VERSION, type HarnessModelRequest, type ModelStreamEvent } from "@jobcopilot/agent-model"
import { describe, expect, it, vi } from "vitest"
import {
  createRepairContinuationChildAdapter, deltaRepairContinuationNode, freshRepairContinuationNode, initialRepairContinuationNodes,
  obsoleteRepairContinuationNode, repairContinuationJobIds, repairContinuationScoutKeys,
} from "./task-graph-analyst-repair-continuation.fixture.js"

async function collect(events: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  const result: ModelStreamEvent[] = []
  for await (const event of events) result.push(event)
  return result
}

describe("protected Analyst continuation inputs", () => {
  const groups = [["a1", "a2", "a3", "a4"], ["b1", "b2", "b3", "b4"]] as const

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
