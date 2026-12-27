import { describe, expect, it } from "vitest"
import type { RepositoryJsonValue } from "@jobcopilot/agent-protocol"
import { projectDurableWaitOutcome } from "./durable-wait-dependency-revalidation.js"
import type { LoadedGraph } from "./task-graph-pg-state.js"
import type { TaskGraphCurrentNode } from "./task-graph-command-port.js"
import type { ContextSeedBlock, StepContextRequest } from "../context/step-context-builder.js"
import { TASK_GRAPH_RESULT_PAGE_SCHEMA, TASK_GRAPH_RESULT_PAGE_V1_SCHEMA } from "./task-graph-result-page-contract.js"
import { TASK_GRAPH_HISTORICAL_DISCOVERY_PAGE_SCHEMA, parseTaskGraphHistoricalDiscoveryPage } from "./task-graph-historical-discovery-page-contract.js"
import {
  attachTaskGraphResultApplicability, carryTaskGraphRepairInputBoundary, mergeRevalidatedWaitProjections,
  omitUnavailableTaskGraphWaitResults, projectClaimedTaskGraphRepairObservations, projectCurrentTaskGraphObservations,
  taskGraphResultLineageKeys,
} from "./task-graph-repair-applicability.js"
import type { StoredAgentInput } from "../context/input-claim-types.js"
import { mergeTaskGraphCurrentObservation } from "../canonical-turn-task-graph-context.js"
import { StepContextBuilder } from "../context/step-context-builder.js"
import type { InputClaimStore, InputClaimTransaction } from "../context/input-claim-store.js"

const output = {
  waitId: "wait-1", status: "ready", matchedTaskIds: ["repair-task", "other-task"], targetTaskIds: ["repair-task", "other-task"],
  tasks: [
    { taskId: "repair-task", status: "completed", result: { findings: ["old-finding"] }, failureReason: null,
      verificationReport: { status: "passed" }, repairReceipt: { evidenceDigest: "old-digest" } },
    { taskId: "other-task", status: "completed", result: { findings: ["unaffected"] }, failureReason: null },
  ] as RepositoryJsonValue[],
  aggregate: { findings: ["old-finding", "unaffected"] },
}

describe("current applicability of historical TaskGraph Wait results", () => {
  it("omits a superseded target and derived aggregate but preserves the rest of the settled Wait", () => {
    const recorded = structuredClone(output)
    const view = omitUnavailableTaskGraphWaitResults(output, new Set(["repair-task"]))
    expect(view).toEqual({ waitId: output.waitId, status: output.status, matchedTaskIds: output.matchedTaskIds,
      targetTaskIds: output.targetTaskIds, tasks: [
        { taskId: "repair-task", status: "completed", result: null, failureReason: null }, output.tasks[1],
      ] })
    expect(output).toEqual(recorded)
    expect(omitUnavailableTaskGraphWaitResults(output, new Set(["different-task"]))).toBe(output)
  })

  it("replaces only the exact cached or restored Wait whose latest projection removed historical evidence", () => {
    const prepared = { value: output, taskIds: output.targetTaskIds, mode: "all" as const }
    const archived = projectDurableWaitOutcome("wait-1", prepared)
    const refreshed = projectDurableWaitOutcome("wait-1", prepared, new Set(["repair-task"]))
    const ordinary = projectDurableWaitOutcome("wait-2", prepared)
    const cachedOrdinary = { ...ordinary, content: "unchanged" }
    expect(mergeRevalidatedWaitProjections([archived, cachedOrdinary], [], [refreshed, ordinary],
      new Set([archived.id, ordinary.id]))).toEqual([cachedOrdinary, refreshed])
    expect(mergeRevalidatedWaitProjections([], [archived], [refreshed], new Set())).toEqual([refreshed])
    expect(mergeRevalidatedWaitProjections([archived], [], [{ ...refreshed }], new Set([archived.id]))).toEqual([archived])
  })
})

const currentNode: TaskGraphCurrentNode = {
  key: "analyst-1", templateId: "analyst", goal: "Analyze current candidates", successCriteria: ["Use current inputs"],
  dependsOn: [], taskId: "analyst-task", status: "completed", readiness: "terminal", resultSummary: "old summary", failureReason: null,
}
const otherNode: TaskGraphCurrentNode = { ...currentNode, key: "scout-1", taskId: "scout-task", templateId: "scout" }
const scope = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root", parentTaskId: "root" }
const JOB_ID = `c${"0".repeat(23)}1`

describe("TaskGraph unavailable-result lineage", () => {
  it("withdraws native follow-ups linked to a superseded source and their descendants", () => {
    const snapshot = { nodes: [
      { key: "old-analyst", taskId: "old-analyst-task", dependsOn: [] },
      { key: "native-followup", taskId: "native-followup-task", dependsOn: [],
        nativeDelegation: { source: { origin: "task_graph", graphNodeKey: "old-analyst", taskId: "old-analyst-task" } } },
      { key: "native-descendant", taskId: "native-descendant-task", dependsOn: [],
        nativeDelegation: { source: { origin: "task_graph", graphNodeKey: "native-followup", taskId: "native-followup-task" } } },
      { key: "unrelated", taskId: "unrelated-task", dependsOn: [] },
    ] } as unknown as import("./task-graph-snapshot.js").TaskGraphSnapshot

    expect(taskGraphResultLineageKeys(snapshot, ["old-analyst"])).toEqual(
      new Set(["old-analyst", "native-followup", "native-descendant"]))
  })

  it("fails closed when either stored native source identity points at unavailable history", () => {
    const snapshot = { nodes: [
      { key: "old-analyst", taskId: "old-analyst-task", dependsOn: [] },
      { key: "native-key-mismatch", taskId: "native-key-mismatch-task", dependsOn: [],
        nativeDelegation: { source: { origin: "task_graph", graphNodeKey: "old-analyst", taskId: "another-task" } } },
      { key: "native-task-mismatch", taskId: "native-task-mismatch-task", dependsOn: [],
        nativeDelegation: { source: { origin: "task_graph", graphNodeKey: "another-key", taskId: "old-analyst-task" } } },
      { key: "unrelated", taskId: "unrelated-task", dependsOn: [],
        nativeDelegation: { source: { origin: "native_legacy", graphNodeKey: null, taskId: "old-analyst-task" } } },
    ] } as unknown as import("./task-graph-snapshot.js").TaskGraphSnapshot

    expect(taskGraphResultLineageKeys(snapshot, ["old-analyst"])).toEqual(
      new Set(["old-analyst", "native-key-mismatch", "native-task-mismatch"]))
  })
})

function unavailableGraph(revision: number, withInputBoundary = false): LoadedGraph {
  return {
    rootTaskId: "root", item: { id: "graph", revision, content: {}, createdAt: new Date(0) },
    snapshot: { nodes: [currentNode, otherNode].map(({ key, taskId }) => ({ key, taskId })) },
    state: { unavailableResultNodeKeys: new Set([currentNode.key]) }, tasks: new Map(),
    ...(withInputBoundary ? { currentAnalystRepairInputs: { scope, inputThroughSequenceByNodeKey: new Map([[currentNode.key, 4n]]) } } : {}),
  } as unknown as LoadedGraph
}

function pageObservation(nodeKey: string, revision: number, outputRevision = revision, id = `${nodeKey}-${revision}`): ContextSeedBlock {
  return { id, content: { toolCallId: id, toolName: "agent.list", input: { nodeKey, expectedRevision: revision, offset: 0 }, status: "completed",
    output: { schemaVersion: TASK_GRAPH_RESULT_PAGE_SCHEMA, trust: "untrusted", availability: "available", graphRevision: outputRevision,
      role: "scout", taskStatus: "completed", resultStatus: "completed", totalCount: 1, evidenceCount: 1, offset: 0, nextOffset: null,
      items: [{ jobId: JOB_ID, source: "other", evidenceKinds: ["job"] }] } } }
}

describe("TaskGraph result-page applicability", () => {
  it("replaces only exact stale pages for the current unavailable key across retained old revisions", () => {
    const nodes = [currentNode, otherNode]
    attachTaskGraphResultApplicability(nodes, unavailableGraph(9))
    const current = pageObservation(currentNode.key, 9)
    const archived = pageObservation(currentNode.key, 7)
    const unrelated = pageObservation(otherNode.key, 9)
    const legacyMode: ContextSeedBlock = { id: "historical", content: { toolCallId: "historical", toolName: "agent.list",
      input: { mode: "historical_discovery", offset: 0 }, status: "completed", output: { candidates: ["kept"] } } }
    const projected = projectCurrentTaskGraphObservations([current, archived, unrelated, legacyMode], nodes)
    expect(projected[0]?.content).toMatchObject({ output: { availability: "unavailable", graphRevision: 9, reason: "result_unavailable" } })
    expect(projected[1]?.content).toMatchObject({ output: { availability: "unavailable", graphRevision: 7, reason: "result_unavailable" } })
    expect(projected[2]).toBe(unrelated)
    expect(projected[3]).toBe(legacyMode)
  })

  it("removes malformed, mismatched, and legacy available result pages only for the exact unavailable node", () => {
    const nodes = [currentNode, otherNode]
    attachTaskGraphResultApplicability(nodes, unavailableGraph(9))
    const raw = pageObservation(currentNode.key, 9)
    const rawContent = raw.content as Record<string, unknown>
    const malformed = { ...raw, id: "malformed", content: {
      ...rawContent, output: { privateFindings: ["stale"] },
    } }
    const mismatched = pageObservation(currentNode.key, 9, 8, "mismatch")
    const legacy = { ...raw, id: "legacy", content: {
      ...rawContent, output: {
        schemaVersion: TASK_GRAPH_RESULT_PAGE_V1_SCHEMA, trust: "untrusted", availability: "available", graphRevision: 9,
        role: "scout", taskStatus: "completed", resultStatus: "completed", totalCount: 1, evidenceCount: 1, offset: 0, nextOffset: null,
        items: [{ jobId: JOB_ID, source: "other", evidenceKinds: ["job"] }],
      },
    } }
    const unrelated = pageObservation(otherNode.key, 9)
    const projected = projectCurrentTaskGraphObservations([malformed, mismatched, legacy, unrelated], nodes)
    expect(projected).toEqual([unrelated])
  })

  it("redacts current and archived page observations after a newer exact steer is claimed", () => {
    const nodes = [currentNode, otherNode]
    const graph = unavailableGraph(9, true)
    attachTaskGraphResultApplicability(nodes, graph)
    const graphContent = { kind: "task_graph_current", revision: 9, nodes }
    carryTaskGraphRepairInputBoundary(nodes, graphContent)
    const graphBlock: ContextSeedBlock = { id: "current-graph", content: graphContent }
    const current = pageObservation(currentNode.key, 9)
    const archived = pageObservation(currentNode.key, 7)
    const unrelated = pageObservation(otherNode.key, 9)
    const request = { scope: { userId: "owner" }, sessionId: "session", turnId: "turn", stepId: "fresh-step", taskId: "root",
      snapshot: { taskGraphRevision: 9 } } as unknown as StepContextRequest
    const input = { status: "consumed", userId: "owner", sessionId: "session", targetTurnId: "turn", delivery: "steer",
      consumedByStepId: "fresh-step", acceptedSequence: 5n } as unknown as StoredAgentInput
    const projected = projectClaimedTaskGraphRepairObservations([graphBlock, current, archived, unrelated], request, [input])
    expect(projected[1]?.content).toMatchObject({ output: { availability: "unavailable", graphRevision: 9 } })
    expect(projected[2]?.content).toMatchObject({ output: { availability: "unavailable", graphRevision: 7 } })
    expect(projected[3]).toBe(unrelated)
  })
})

describe("ambiguous cached TaskGraph pages through the real context paths", () => {
  function ambiguousPage(id: string, version: 1 | 2): ContextSeedBlock {
    const original = pageObservation(currentNode.key, 9, 9, id)
    const content = original.content as Record<string, unknown>
    const page = content.output as Record<string, unknown>
    return { ...original, content: { ...content, input: { nodeKey: currentNode.key, expectedRevision: 9, offset: 0, extra: true },
      output: { ...page, schemaVersion: version === 1 ? TASK_GRAPH_RESULT_PAGE_V1_SCHEMA : TASK_GRAPH_RESULT_PAGE_SCHEMA } } }
  }

  it("filters unattributed validated pages in the normal graph refresh while preserving other list modes", () => {
    const nodes = [currentNode, otherNode]
    attachTaskGraphResultApplicability(nodes, unavailableGraph(9))
    const badV1 = ambiguousPage("ambiguous-v1", 1), badV2 = ambiguousPage("ambiguous-v2", 2)
    const missingInput = { ...badV2, id: "missing-input", content: { ...(badV2.content as Record<string, unknown>), input: null } }
    const malformedOutput = { ...badV2, id: "not-a-page", content: {
      ...(badV2.content as Record<string, unknown>), output: { schemaVersion: TASK_GRAPH_RESULT_PAGE_SCHEMA, availability: "available" },
    } }
    const safe = pageObservation(otherNode.key, 9)
    const legacy = { id: "legacy", content: { toolName: "agent.list", input: { includeTerminal: true }, output: { tasks: [] } } }
    const historical = { id: "history", content: { toolName: "agent.list", input: { mode: "historical_discovery", offset: 0 },
      output: { schemaVersion: TASK_GRAPH_HISTORICAL_DISCOVERY_PAGE_SCHEMA, trust: "untrusted", availability: "available",
        observation: "historical_discovery", verificationStatus: "unverified", sourceToken: "a".repeat(64),
        sourceResultStatus: "completed", totalCount: 1, offset: 0, nextOffset: null, truncated: false, items: [{ jobId: JOB_ID }] } } }
    expect(parseTaskGraphHistoricalDiscoveryPage(historical.content.output)).not.toBeNull()
    const before = structuredClone([badV1, badV2, missingInput, malformedOutput, safe, legacy, historical])
    const snapshot = { system: [], profile: [], steerHistory: [], businessRefs: [],
      toolObservations: [badV1, badV2, missingInput, malformedOutput, safe, legacy, historical] }
    const actual = mergeTaskGraphCurrentObservation(snapshot, { revision: 9, nodes })
    expect(actual.toolObservations.map(block => block.id)).toEqual(["not-a-page", "scout-1-9", "legacy", "history", "task-graph-current"])
    expect([badV1, badV2, missingInput, malformedOutput, safe, legacy, historical]).toEqual(before)
  })

  it("filters unattributed pages when the actual Step builder claims a newer steer", async () => {
    const nodes = [currentNode, otherNode]
    attachTaskGraphResultApplicability(nodes, unavailableGraph(9, true))
    const badV1 = ambiguousPage("ambiguous-v1", 1), badV2 = ambiguousPage("ambiguous-v2", 2)
    const safe = pageObservation(otherNode.key, 9)
    const historical = { id: "history", content: { toolName: "agent.list", input: { mode: "historical_discovery", offset: 0 },
      output: { schemaVersion: TASK_GRAPH_HISTORICAL_DISCOVERY_PAGE_SCHEMA, trust: "untrusted", availability: "available",
        observation: "historical_discovery", verificationStatus: "unverified", sourceToken: "a".repeat(64),
        sourceResultStatus: "completed", totalCount: 1, offset: 0, nextOffset: null, truncated: false, items: [{ jobId: JOB_ID }] } } }
    // The pre-claim graph was still current during the refresh.
    const liveNodes = [currentNode, otherNode]
    attachTaskGraphResultApplicability(liveNodes, { ...unavailableGraph(9, true), state: {} } as unknown as LoadedGraph)
    const snapshot = mergeTaskGraphCurrentObservation({ system: [], profile: [], steerHistory: [], businessRefs: [],
      toolObservations: [badV1, badV2, safe, historical] }, { revision: 9, nodes: liveNodes })
    const steer = { id: "new-steer", userId: "owner", sessionId: "session", targetTurnId: "turn", delivery: "steer", status: "consumed",
      consumedByStepId: "fresh-step", acceptedSequence: 5n, content: [{ type: "text", text: "Updated" }] } as unknown as StoredAgentInput
    const store = { scope: { userId: "owner" }, withTransaction: async (run: (tx: InputClaimTransaction) => Promise<unknown>) => run({
      getCheckpoint: async () => ({ inputThroughSequence: 0n, consumedInputIds: [] }),
      claimInputs: async () => ({ inputs: [steer], newlyClaimedInputIds: ["new-steer"] }),
      persistCheckpoint: async () => undefined,
    } as unknown as InputClaimTransaction) } as InputClaimStore
    const context = await new StepContextBuilder(store).build({
      scope: { userId: "owner" }, sessionId: "session", turnId: "turn", taskId: "root", stepId: "fresh-step", snapshot,
    })
    expect(context.blocks.map(block => block.id)).not.toContain("observation:ambiguous-v1")
    expect(context.blocks.map(block => block.id)).not.toContain("observation:ambiguous-v2")
    expect(context.blocks.map(block => block.id)).toContain("observation:scout-1-9")
    expect(context.blocks.map(block => block.id)).toContain("observation:history")
  })
})
