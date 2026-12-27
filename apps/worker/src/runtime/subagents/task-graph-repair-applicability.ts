import type { RepositoryJsonValue } from "@jobcopilot/agent-protocol"
import { UNAVAILABLE_PROJECTION } from "../canonical-turn-task-graph-node-projection.js"
import type { StoredAgentInput } from "../context/input-claim-types.js"
import type { ContextSeedBlock, StepContextRequest } from "../context/step-context-builder.js"
import { taskGraphReviewConflictObservation } from "../context/task-graph-review-conflicts.js"
import type { TaskGraphCurrentNode, TaskGraphCurrentState } from "./task-graph-command-port.js"
import type { GraphIdentityScope, LoadedGraph } from "./task-graph-pg-state.js"
import type { TaskGraphSnapshot } from "./task-graph-snapshot.js"
import type { TaskGraphRootSourceIntent } from "./task-graph-source-intent-context.js"
import {
  parseTaskGraphResultPage, parseTaskGraphResultPageRequest, parseTaskGraphResultPageV1,
  TASK_GRAPH_RESULT_PAGE_SCHEMA,
} from "./task-graph-result-page-contract.js"

type RepairInputBoundary = Readonly<{ scope: GraphIdentityScope; revision: number; inputThroughSequenceByTaskId: ReadonlyMap<string, bigint>; nodeKeyByTaskId: ReadonlyMap<string, string> }>
type GraphObservation = Readonly<Record<string, unknown> & { nodes: readonly TaskGraphCurrentNode[]; sourceIntent?: readonly TaskGraphRootSourceIntent[] }>
type ResultApplicability = Readonly<{ taskIds: ReadonlySet<string>; nodeKeys: ReadonlySet<string> }>
const unavailableByCurrentNodes = new WeakMap<TaskGraphCurrentState["nodes"], ResultApplicability>()
const repairInputBoundaries = new WeakMap<object, RepairInputBoundary>()
const refreshedWaitProjections = new WeakSet<ContextSeedBlock>()

/** Includes dependent results even when visible snapshot order is not topological. */
export function taskGraphResultLineageKeys(snapshot: TaskGraphSnapshot, sources: Iterable<string>): ReadonlySet<string> {
  const keys = new Set(sources)
  const nodesByTaskId = new Map(snapshot.nodes.map(node => [node.taskId, node] as const))
  let priorSize: number
  do {
    priorSize = keys.size
    for (const node of snapshot.nodes) {
      if (node.dependsOn.some(key => keys.has(key)) || node.repairOf && keys.has(node.repairOf.nodeKey)) keys.add(node.key)
      const source = node.nativeDelegation?.source
      if (source?.origin !== "task_graph") continue
      const sourceNode = nodesByTaskId.get(source.taskId)
      if (source.graphNodeKey && keys.has(source.graphNodeKey) || sourceNode && keys.has(sourceNode.key)) keys.add(node.key)
    }
  } while (keys.size > priorSize)
  return keys
}

export function unavailableTaskGraphResultIds(graph: LoadedGraph): ReadonlySet<string> | undefined {
  const unavailable = graph.state?.unavailableResultNodeKeys
  if (!unavailable?.size || !graph.snapshot) return undefined
  return new Set(graph.snapshot.nodes.filter(node => unavailable.has(node.key)).map(node => node.taskId))
}

/** Carries transaction-derived exclusions alongside the display projection without adding model fields. */
export function attachTaskGraphResultApplicability(nodes: TaskGraphCurrentState["nodes"], graph: LoadedGraph): void {
  const unavailable = unavailableTaskGraphResultIds(graph)
  const unavailableNodeKeys = new Set(graph.snapshot?.nodes.filter(node => graph.state?.unavailableResultNodeKeys?.has(node.key)
    && nodes.some(current => current.key === node.key && current.taskId === node.taskId)).map(node => node.key) ?? [])
  if (unavailable?.size || unavailableNodeKeys.size) unavailableByCurrentNodes.set(nodes, { taskIds: unavailable ?? new Set(), nodeKeys: unavailableNodeKeys })
  const active = graph.currentAnalystRepairInputs
  if (!graph.item || !active) return
  const inputThroughSequenceByTaskId = new Map(nodes.flatMap(({ key, taskId }) => {
    const sequence = active.inputThroughSequenceByNodeKey.get(key)
    return sequence === undefined ? [] : [[taskId, sequence] as const]
  }))
  const nodeKeyByTaskId = new Map(nodes.flatMap(({ key, taskId }) => inputThroughSequenceByTaskId.has(taskId) ? [[taskId, key] as const] : []))
  if (inputThroughSequenceByTaskId.size) repairInputBoundaries.set(nodes, { scope: active.scope, revision: graph.item.revision, inputThroughSequenceByTaskId, nodeKeyByTaskId })
}

export function carryTaskGraphRepairInputBoundary(nodes: TaskGraphCurrentState["nodes"], content: GraphObservation): void {
  const boundary = repairInputBoundaries.get(nodes)
  if (boundary) repairInputBoundaries.set(content, boundary)
}

function jsonObject(value: RepositoryJsonValue): { readonly [key: string]: RepositoryJsonValue } | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value : undefined
}

/** Preserve Wait settlement and matched identities while omitting results that cannot inform current work. */
export function omitUnavailableTaskGraphWaitResults(output: RepositoryJsonValue, unavailable?: ReadonlySet<string>): RepositoryJsonValue {
  if (!unavailable?.size) return output
  const outcome = jsonObject(output)
  if (!outcome || !Array.isArray(outcome.tasks)) return output
  let changed = false
  const tasks = outcome.tasks.map(value => {
    const task = jsonObject(value)
    if (!task || typeof task.taskId !== "string" || !unavailable.has(task.taskId)) return value
    changed = true
    const { verificationReport: _report, repairReceipt: _receipt, ...publicTask } = task
    return { ...publicTask, result: null, failureReason: null }
  })
  if (!changed) return output
  const { aggregate: _aggregate, ...publicOutcome } = outcome
  return { ...publicOutcome, tasks }
}

export function projectCurrentTaskGraphObservations(
  observations: readonly ContextSeedBlock[], nodes: TaskGraphCurrentState["nodes"],
): readonly ContextSeedBlock[] {
  const unavailable = unavailableByCurrentNodes.get(nodes)
  if (!unavailable || (!unavailable.taskIds.size && !unavailable.nodeKeys.size)) return observations
  return observations.flatMap(item => {
    const projected = projectTaskGraphResultPageObservation(projectWaitObservation(item, unavailable.taskIds), unavailable.nodeKeys)
    return projected ? [projected] : []
  })
}

function projectWaitObservation(item: ContextSeedBlock, unavailable: ReadonlySet<string>): ContextSeedBlock {
  const content = jsonObject(item.content as RepositoryJsonValue)
  if (content?.toolName !== "agent.wait" || content.status !== "completed" || !content.output) return item
  const output = omitUnavailableTaskGraphWaitResults(content.output, unavailable)
  return output === content.output ? item : { ...item, content: { ...content, output } }
}

function projectTaskGraphResultPageObservation(item: ContextSeedBlock, unavailableNodeKeys: ReadonlySet<string>): ContextSeedBlock | null {
  if (!unavailableNodeKeys.size) return item
  const content = jsonObject(item.content as RepositoryJsonValue)
  if (content?.toolName !== "agent.list") return item
  const request = parseTaskGraphResultPageRequest(content.input)
  if (!Object.hasOwn(content, "output") || content.output === null) return item
  if (!request) {
    const page = parseTaskGraphResultPage(content.output) ?? parseTaskGraphResultPageV1(content.output)
    return page?.availability === "available" ? null : item
  }
  if (!unavailableNodeKeys.has(request.nodeKey)) return item
  const page = parseTaskGraphResultPage(content.output)
  if (page?.graphRevision === request.expectedRevision) {
    if (page.availability === "unavailable") return item
    return { ...item, content: { ...content, output: { schemaVersion: TASK_GRAPH_RESULT_PAGE_SCHEMA,
      trust: "untrusted", availability: "unavailable", graphRevision: page.graphRevision, reason: "result_unavailable" } } }
  }
  const legacyPage = parseTaskGraphResultPageV1(content.output)
  return legacyPage?.availability === "unavailable" && legacyPage.graphRevision === request.expectedRevision ? item : null
}

/** Recheck the refresh's proof cutoff using inputs returned by this Step's existing claim transaction. */
export function projectClaimedTaskGraphRepairObservations(
  observations: readonly ContextSeedBlock[], request: StepContextRequest, inputs: readonly StoredAgentInput[],
): readonly ContextSeedBlock[] {
  if (!inputs.length) return observations
  const block = observations.find(item => Boolean(item.content && typeof item.content === "object" && repairInputBoundaries.has(item.content)))
  if (!block) return observations
  const content = block.content as GraphObservation
  const boundary = repairInputBoundaries.get(content)!
  const { scope } = boundary
  if (request.scope.userId !== scope.userId || request.sessionId !== scope.sessionId || request.turnId !== scope.turnId
    || request.taskId !== scope.rootTaskId || request.snapshot.taskGraphRevision !== boundary.revision) return observations
  const lastClaimedSequence = inputs.reduce((latest, input) => input.status === "consumed" && input.userId === scope.userId
    && input.sessionId === scope.sessionId && input.targetTurnId === scope.turnId
    && (input.delivery === "steer" && input.consumedByStepId === request.stepId || input.delivery === "follow_up")
    && input.acceptedSequence > latest ? input.acceptedSequence : latest, 0n)
  const unavailable = new Set([...boundary.inputThroughSequenceByTaskId].filter(([, sequence]) => lastClaimedSequence > sequence).map(([id]) => id))
  if (!unavailable.size) return observations
  const unavailableNodeKeys = new Set([...unavailable].flatMap(taskId => {
    const key = boundary.nodeKeyByTaskId.get(taskId)
    return key ? [key] : []
  }))
  return observations.flatMap(item => {
    const projected = item === block ? { ...item, content: omitGraphObservationResults(content, unavailable) }
      : projectTaskGraphResultPageObservation(projectWaitObservation(item, unavailable), unavailableNodeKeys)
    return projected ? [projected] : []
  })
}

function omitGraphObservationResults(content: GraphObservation, unavailable: ReadonlySet<string>): GraphObservation {
  const { taskReportedCounts: _counts, taskReportedScoutOverlap: _overlap, reviewConflicts: _conflicts, sourceIntent, ...structure } = content
  const obsoleteKeys = new Set(content.nodes.filter(node => unavailable.has(node.taskId)).map(node => node.key))
  const nodes = content.nodes.map(node => {
    if (!unavailable.has(node.taskId)) return node
    const { verificationReport: _report, repairReceipt: _receipt, nativeResult: _native, discoveryAttemptHealth: _health,
      discoveryQueryFootprint: _footprint, executionFailureCategory: _execution, structuredOutputFailureCategory: _structured, ...plan } = node
    return { ...plan, resultProjection: UNAVAILABLE_PROJECTION, resultSummary: null, failureReason: null }
  })
  return { ...structure, nodes, ...taskGraphReviewConflictObservation(nodes),
    ...(sourceIntent ? { sourceIntent: sourceIntent.map(intent => obsoleteKeys.has(intent.nodeKey)
      ? { ...intent, inputRelation: "predates_current_inputs" as const } : intent) } : {}) }
}

export function recordRefreshedWaitProjection(projection: ContextSeedBlock): void {
  refreshedWaitProjections.add(projection)
}

/** A revalidated historical Wait supersedes cached copies of that same Wait only. */
export function mergeRevalidatedWaitProjections(
  cached: readonly ContextSeedBlock[], restored: readonly ContextSeedBlock[], consumed: readonly ContextSeedBlock[], seen: ReadonlySet<string>,
): readonly ContextSeedBlock[] {
  const replacementIds = new Set(consumed.filter(item => refreshedWaitProjections.has(item)).map(item => item.id))
  const existingIds = new Set([...seen, ...restored.map(item => item.id)])
  return [...cached.filter(item => !replacementIds.has(item.id)), ...restored.filter(item => !replacementIds.has(item.id)),
    ...consumed.filter(item => replacementIds.has(item.id) || !existingIds.has(item.id))]
}
