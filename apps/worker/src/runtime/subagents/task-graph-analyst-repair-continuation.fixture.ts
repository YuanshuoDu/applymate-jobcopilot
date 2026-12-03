import type { Pool } from "pg"
import type { HarnessModelRequest, ModelAdapter } from "@jobcopilot/agent-model"
import { formatObjectiveLocationSteerMessage } from "@jobcopilot/agent-protocol"
import { canonicalJson } from "@jobcopilot/shared"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { ROLE_RESULT_SCHEMA } from "./role-results.js"
import { parseTaskGraphSnapshot, taskGraphItemId } from "./task-graph-snapshot.js"

export const repairContinuationObjective = "Analyze at least 25 percent of both independently discovered cohorts."
export const repairContinuationLocations = ["dublin"] as const
export const repairContinuationSteer = formatObjectiveLocationSteerMessage(repairContinuationLocations)
export const repairContinuationScoutKeys = ["scout-a", "scout-b"] as const
export const repairContinuationCriterionId = "each-scout"
const findingCount = { id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } } as const
const candidateCount = { id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 4 } } as const
export const repairContinuationScoutCriterionIds = { "scout-a": candidateCount.id, "scout-b": "second-cohort-count" } as const
export const repairContinuationRequirements = {
  schemaVersion: "agent-harness.v2.objective-requirements.v1", requirements: [candidateCount, findingCount],
} as const
const coverage = { id: repairContinuationCriterionId, check: { kind: "findings_cover_each_scout_candidates_gte",
  dependencyNodeKeys: repairContinuationScoutKeys, minimumPercent: 25 } } as const
const analystVerification = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst",
  criteria: [coverage, findingCount] } as const
const analysis = { key: "analysis", templateId: "analyst", goal: repairContinuationObjective,
  successCriteria: ["Verify one finding from each group"], dependsOn: repairContinuationScoutKeys, verification: analystVerification } as const

export const initialRepairContinuationNodes = [
  ...repairContinuationScoutKeys.map((key, index) => ({ key, templateId: "scout", goal: "Discover fixture group " + (index + 1),
    successCriteria: ["Return four evidence-bound candidates"], dependsOn: [], verification: {
      schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout" as const,
      criteria: [{ ...candidateCount, id: repairContinuationScoutCriterionIds[key] }],
    } })),
  analysis,
]
export const freshRepairContinuationNode = { ...analysis, key: "fresh-analysis", goal: "Verify findings for both confirmed Dublin Scout cohorts" } as const

export function deltaRepairContinuationNode(originalTaskId: string) {
  return { ...analysis, key: "analysis-repair", goal: "Verify the missing finding in the second Scout group",
    verification: { ...analystVerification, criteria: [coverage] },
    repairOf: { nodeKey: analysis.key, taskId: originalTaskId, criterionIds: [coverage.id] } }
}

export function obsoleteRepairContinuationNode(source: "analysis" | "analysis-repair") {
  return { ...freshRepairContinuationNode, key: "obsolete-" + source, dependsOn: [...repairContinuationScoutKeys, source] }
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

type FinalScope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string; finalItemId?: string }>
type Row = Record<string, unknown>

export function resolveRepairContinuationFinalItemId(
  rootResult: unknown, receipts: readonly Row[], scope: FinalScope, terminalEventId: unknown,
): string {
  const result = object(rootResult), receipt = receipts[0], payload = object(receipt?.payload)
  const finalItemId = result?.finalItemId
  const receiptId = receipt?.id
  const locatorMatches = terminalEventId === null || terminalEventId === undefined
    || (typeof terminalEventId === "string" && !!terminalEventId.trim() && terminalEventId === receiptId)
  if (result?.status !== "completed" || typeof finalItemId !== "string" || !finalItemId.trim()
    || typeof receiptId !== "string" || !receiptId.trim() || !locatorMatches || receipts.length !== 1
    || receipt?.sessionId !== scope.sessionId || receipt?.turnId !== scope.turnId || receipt?.taskId !== scope.rootTaskId
    || receipt.type !== "turn.completed" || receipt.itemId !== finalItemId
    || receipt.actor !== "orchestrator" || payload?.turnId !== scope.turnId || payload.taskId !== scope.rootTaskId
    || payload.finalItemId !== finalItemId || (scope.finalItemId !== undefined && scope.finalItemId !== finalItemId)) {
    throw new Error("Coverage witness lost the exact durable final item receipt")
  }
  return finalItemId
}

function sourcePositions(manifest: Row | undefined): unknown[] {
  return Array.isArray(manifest?.sources) ? manifest.sources.map(source => object(source)?.nodeIndex) : []
}

/** Uses the Web projections on the actual owner-scoped rows and terminal event from the disposable run. */
export async function readRepairContinuationFinalFacts(database: Pick<Pool, "connect">, scope: FinalScope) {
  const { userId, sessionId, turnId, rootTaskId } = scope
  const client = await database.connect()
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
    await client.query("SELECT set_config('app.user_id', $1, true)", [userId])
    const { rows: parents } = await client.query<Row>(
      `SELECT session."userId", turn."id", turn."sessionId", turn."rootTaskId", turn."status", turn."finalResponse", turn."terminalEventId",
         root."status" AS "rootStatus", root."role" AS "rootRole", root."taskType" AS "rootTaskType", root."result" AS "rootResult"
       FROM "agent_sessions" AS session JOIN "agent_turns" AS turn ON turn."sessionId" = session."id" AND turn."userId" = session."userId"
       JOIN "sub_agent_tasks" AS root ON root."id" = $4 AND root."sessionId" = turn."sessionId" AND root."turnId" = turn."id"
         AND root."rootTaskId" = root."id" AND root."parentTaskId" IS NULL
       WHERE session."id" = $1 AND session."userId" = $2 AND turn."id" = $3 AND turn."rootTaskId" = $4`,
      [sessionId, userId, turnId, rootTaskId])
    const turn = parents[0]
    if (parents.length !== 1 || turn?.status !== "completed" || typeof turn.finalResponse !== "string") {
      throw new Error("Coverage witness has no completed owned Turn")
    }
    if (turn.rootStatus !== "completed" || turn.rootRole !== "orchestrator" || turn.rootTaskType !== "root") {
      throw new Error("Coverage witness has no completed owned Root")
    }
    const rootResult = object(turn.rootResult)
    const { rows: receipts } = await client.query<Row>(
      `SELECT "id", "sessionId", "turnId", "taskId", "type", "itemId", "actor", "payload" FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2
         AND "taskId" = $3 AND "type" = 'turn.completed' ORDER BY "sequence" LIMIT 2`,
      [sessionId, turnId, rootTaskId])
    const finalItemId = resolveRepairContinuationFinalItemId(rootResult, receipts, scope, turn.terminalEventId)

    const { rows: items } = await client.query<Row>(
      `SELECT "id", "sessionId", "turnId", "taskId", "type", "status", "phase", "revision", "content" FROM "agent_items"
       WHERE "id" IN ($1, $2) AND "sessionId" = $3 AND "turnId" = $4 AND "taskId" = $5`,
      [finalItemId, taskGraphItemId(rootTaskId), sessionId, turnId, rootTaskId])
    const finalItem = items.find(row => row.id === finalItemId && row.type === "agent_message"
      && row.status === "completed" && row.phase === "final_answer")
    const graph = items.find(row => row.id === taskGraphItemId(rootTaskId) && row.type === "task_graph")
    const content = object(finalItem?.content), manifest = object(content?.taskGraphSources)
    const final = object(JSON.parse(turn.finalResponse) as unknown)
    if (items.length !== 2 || !finalItem || !graph || typeof graph.revision !== "number" || !manifest
      || manifest.graphRevision !== graph.revision || !final || typeof final.response !== "string"
      || final.response !== content?.text || canonicalJson(final) !== canonicalJson(content.final)) {
      throw new Error("Coverage witness final copies or graph binding differ")
    }
    const snapshot = parseTaskGraphSnapshot(graph.content)
    const taskIds = [rootTaskId, ...snapshot.nodes.map(node => node.taskId)]
    const { rows: taskRows } = await client.query<Row>(
      `SELECT "id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "role", "taskType", "status",
         "goal", "result", "context", "failureReason", "attemptCount", "updatedAt" FROM "sub_agent_tasks"
       WHERE "sessionId" = $1 AND "turnId" = $2 AND "rootTaskId" = $3 AND "id" = ANY($4::text[])`,
      [sessionId, turnId, rootTaskId, taskIds])
    if (taskRows.length !== taskIds.length || taskRows.find(task => task.id === rootTaskId)?.status !== "completed") {
      throw new Error("Coverage witness lost its completed Root or persisted graph members")
    }

    const { rows: events } = await client.query<Row>(
      `SELECT "type", "payload" FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3
         AND "itemId" = $4 AND "type" IN ('item.completed', 'turn.completed') ORDER BY "sequence" LIMIT 3`,
      [sessionId, turnId, rootTaskId, finalItemId])
    const itemCompleted = object(events[0]?.payload), turnCompleted = object(events[1]?.payload)
    if (events.length !== 2 || events[0]?.type !== "item.completed" || itemCompleted?.itemId !== finalItemId
      || canonicalJson(itemCompleted.content) !== canonicalJson(content)
      || events[1]?.type !== "turn.completed" || turnCompleted?.finalItemId !== finalItemId
      || turnCompleted.taskId !== rootTaskId || turnCompleted.turnId !== turnId) {
      throw new Error("Coverage witness lost the exact terminal item and Turn receipts")
    }

    const detailModuleName = "@/lib/agent/session/final-task-graph-source-detail"
    const streamModuleName = "@/lib/agent/session/stream-redaction"
    const detailModule = object(await import(detailModuleName)), streamModule = object(await import(streamModuleName))
    const sourceKey = detailModule?.canonicalTaskGraphSourceKey, project = detailModule?.projectFinalTaskGraphSourceDetail
    const redact = streamModule?.redactStreamEventPayload
    if (typeof sourceKey !== "function" || typeof project !== "function" || typeof redact !== "function") {
      throw new Error("Coverage witness cannot load the production Workbench source projectors")
    }
    const sourceDetail = (nodeIndex: number, ownerId = userId): unknown => project({
      userId: ownerId, sessionId, finalItemId, sourceKey: sourceKey(finalItemId, graph.revision, nodeIndex),
      session: { id: turn.sessionId, userId: turn.userId }, finalItem, turn, graphRows: [graph], taskRows,
    })
    const detail = sourceDetail(4)
    const stream = object(redact("item.completed", itemCompleted, { sessionId, turnId, itemId: finalItemId, taskId: rootTaskId }))
    const publicManifest = object(object(stream?.content)?.taskGraphSources)
    return {
      finalItemId, final, manifest, detail, positions: sourcePositions(manifest), publicPositions: sourcePositions(publicManifest),
      historicalDetails: [sourceDetail(2), sourceDetail(3)], foreignDetail: sourceDetail(4, userId + "-foreign"),
      publicText: JSON.stringify({ detail, stream }),
    }
  } finally { await client.query("ROLLBACK").catch(() => undefined); client.release() }
}
