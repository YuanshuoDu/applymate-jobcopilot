import type { HarnessModelRequest, ModelAdapter } from "@jobcopilot/agent-model"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { ROLE_RESULT_SCHEMA } from "./role-results.js"

export const repairContinuationObjective = "Analyze at least 25 percent of both independently discovered cohorts."
export const repairContinuationSteer = "Review the same Scout cohorts again and verify the current findings."
export const repairContinuationScoutKeys = ["scout-a", "scout-b"] as const
export const repairContinuationCriterionId = "each-scout"
const findingCount = { id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } } as const
const candidateCount = { id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 4 } } as const
export const repairContinuationRequirements = {
  schemaVersion: "agent-harness.v2.objective-requirements.v1", requirements: [candidateCount, findingCount],
} as const
const coverage = { id: repairContinuationCriterionId, check: { kind: "findings_cover_each_scout_candidates_gte",
  dependencyNodeKeys: repairContinuationScoutKeys, minimumPercent: 25 } } as const
const analystVerification = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst",
  criteria: [coverage, findingCount] } as const
const scoutVerification = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout",
  criteria: [candidateCount] } as const
const analysis = { key: "analysis", templateId: "analyst", goal: repairContinuationObjective,
  successCriteria: ["Verify one finding from each group"], dependsOn: repairContinuationScoutKeys, verification: analystVerification } as const

export const initialRepairContinuationNodes = [
  ...repairContinuationScoutKeys.map((key, index) => ({ key, templateId: "scout", goal: "Discover fixture group " + (index + 1),
    successCriteria: ["Return four evidence-bound candidates"], dependsOn: [], verification: scoutVerification })),
  analysis,
]
export const freshRepairContinuationNode = { ...analysis, key: "fresh-analysis", goal: repairContinuationSteer } as const

export function deltaRepairContinuationNode(originalTaskId: string) {
  return { ...analysis, key: "analysis-repair", goal: "Verify the missing finding in the second Scout group",
    verification: { ...analystVerification, criteria: [coverage] },
    repairOf: { nodeKey: analysis.key, taskId: originalTaskId, criterionIds: [coverage.id] } }
}

export function obsoleteRepairContinuationNode(source: "analysis" | "analysis-repair") {
  return { ...freshRepairContinuationNode, key: "obsolete-" + source, dependsOn: [source],
    verification: { ...analystVerification, criteria: [findingCount] } }
}

export const repairContinuationProfile = {
  provider: "fixture", model: "fixture-model", nativeTools: true, structuredOutput: true, streaming: true,
  continuationCursor: false, supportsParallelTools: false, supportsStreamingToolArgs: false,
  supportsReasoningSummary: false, supportsResponseContinuation: false, supportsProviderConversation: false,
  supportsBackgroundResponse: false, maxContextTokens: null, maxOutputTokens: 128, costClass: "low" as const,
}

export type RepairContinuationChildKey = "scout-a" | "scout-b" | "analysis" | "analysis-repair" | "fresh-analysis"
export type RepairContinuationGroups = readonly [readonly string[], readonly string[]]
type ReadObservation = (request: HarnessModelRequest, toolName: "jobs.get" | "jobs.search", input: Record<string, unknown>) => unknown
type FixtureModelScope = Readonly<{ userId: string; sessionId: string; turnId: string; taskId: string }>

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function repairContinuationJobIds(key: RepairContinuationChildKey, groups: RepairContinuationGroups): readonly string[] {
  if (groups.some(group => group.length !== 4) || new Set(groups.flat()).size !== 8) throw new Error("Coverage witness requires two distinct four-job groups")
  const [a, b] = groups
  switch (key) {
    case "scout-a": return a
    case "scout-b": return b
    case "analysis": return [a[0]!]
    case "analysis-repair": return [b[0]!]
    case "fresh-analysis": return [a[0]!, b[0]!]
  }
}

export function createRepairContinuationChildAdapter(
  key: RepairContinuationChildKey, groups: RepairContinuationGroups, scope: FixtureModelScope, readObservation: ReadObservation,
): ModelAdapter {
  const ids = repairContinuationJobIds(key, groups)
  const scout = key === "scout-a" || key === "scout-b"
  const reads = scout
    ? [{ toolName: "jobs.search" as const, input: { target: "Software Engineer", location: "Dublin", limit: 10 } }]
    : ids.map(jobId => ({ toolName: "jobs.get" as const, input: { jobId } }))
  let round = 0
  return { id: "analyst-repair-continuation-child-" + key, profile: repairContinuationProfile,
    async *stream(request) {
      if (request.metadata.userId !== scope.userId || request.metadata.sessionId !== scope.sessionId
        || request.metadata.turnId !== scope.turnId || request.metadata.taskId !== scope.taskId) throw new Error("Coverage witness received a foreign child request")
      round += 1
      if (round === 1) {
        for (const [index, read] of reads.entries()) {
          if (!request.tools.some(tool => object(tool)?.name === read.toolName)) throw new Error("Coverage witness tool was unavailable")
          yield { type: "tool_call_completed", callId: `coverage-continuation:${scope.taskId}:read-${index + 1}`, name: read.toolName, arguments: read.input }
        }
        yield { type: "completed", finishReason: "tool_calls" }
        return
      }
      if (round !== 2) throw new Error("Coverage witness child repeated its evidence reads")
      const observed = reads.flatMap(read => {
        const output = object(readObservation(request, read.toolName, read.input))
        return scout && Array.isArray(output?.jobs) ? output.jobs.map(object) : [object(output?.job)]
      })
      if (ids.some(id => observed.filter(row => row?.id === id && row.source === "greenhouse").length !== 1)) {
        throw new Error("Coverage witness did not observe the selected owned Job evidence")
      }
      const evidence = ids.map(id => ({ id: `read:job:${id}`, kind: "job", ref: id, source: "greenhouse" }))
      const structuredResult = { schemaVersion: ROLE_RESULT_SCHEMA, role: scout ? "scout" : "analyst", status: "completed",
        evidence, summary: "Fixture evidence for " + key,
        ...(scout ? { candidates: ids.map((jobId, index) => ({ jobId, source: "greenhouse", url: null, evidenceIds: [evidence[index]!.id] })) }
          : { findings: ids.map((jobId, index) => ({ jobId, score: 8, evidenceIds: [evidence[index]!.id] })) }) }
      yield { type: "text_delta", text: JSON.stringify(structuredResult) }
      yield { type: "completed", finishReason: "stop" }
    },
  }
}
