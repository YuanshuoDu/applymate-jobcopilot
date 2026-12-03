import type { RepositoryJsonValue } from "@jobcopilot/agent-protocol"
import { UNAVAILABLE_PROJECTION } from "../canonical-turn-task-graph-node-projection.js"
import type { StoredAgentInput } from "../context/input-claim-types.js"
import type { ContextSeedBlock, StepContextRequest } from "../context/step-context-builder.js"
import { taskGraphReviewConflictObservation } from "../context/task-graph-review-conflicts.js"
import type { TaskGraphCurrentNode, TaskGraphCurrentState } from "./task-graph-command-port.js"
import type { GraphIdentityScope, LoadedGraph } from "./task-graph-pg-state.js"
import type { TaskGraphSnapshot } from "./task-graph-snapshot.js"
import type { TaskGraphRootSourceIntent } from "./task-graph-source-intent-context.js"

type RepairInputBoundary = Readonly<{ scope: GraphIdentityScope; revision: number; inputThroughSequenceByTaskId: ReadonlyMap<string, bigint> }>
type GraphObservation = Readonly<Record<string, unknown> & { nodes: readonly TaskGraphCurrentNode[]; sourceIntent?: readonly TaskGraphRootSourceIntent[] }>
const unavailableByCurrentNodes = new WeakMap<TaskGraphCurrentState["nodes"], ReadonlySet<string>>()
const repairInputBoundaries = new WeakMap<object, RepairInputBoundary>()
const refreshedWaitProjections = new WeakSet<ContextSeedBlock>()

/** Includes dependent results even when visible snapshot order is not topological. */
export function taskGraphResultLineageKeys(snapshot: TaskGraphSnapshot, sources: Iterable<string>): ReadonlySet<string> {
  const keys = new Set(sources)
  let priorSize: number
  do {
    priorSize = keys.size
    for (const node of snapshot.nodes) {
      if (node.dependsOn.some(key => keys.has(key)) || node.repairOf && keys.has(node.repairOf.nodeKey)) keys.add(node.key)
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
  if (unavailable?.size) unavailableByCurrentNodes.set(nodes, unavailable)
  const active = graph.currentAnalystRepairInputs
  if (!graph.item || !active) return
  const inputThroughSequenceByTaskId = new Map(nodes.flatMap(({ key, taskId }) => {
    const sequence = active.inputThroughSequenceByNodeKey.get(key)
    return sequence === undefined ? [] : [[taskId, sequence] as const]
  }))
  if (inputThroughSequenceByTaskId.size) repairInputBoundaries.set(nodes, { scope: active.scope, revision: graph.item.revision, inputThroughSequenceByTaskId })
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

export function projectCurrentTaskGraphWaitObservations(
  observations: readonly ContextSeedBlock[], nodes: TaskGraphCurrentState["nodes"],
): readonly ContextSeedBlock[] {
  const unavailable = unavailableByCurrentNodes.get(nodes)
  if (!unavailable?.size) return observations
  return observations.map(item => projectWaitObservation(item, unavailable))
}

function projectWaitObservation(item: ContextSeedBlock, unavailable: ReadonlySet<string>): ContextSeedBlock {
  const content = jsonObject(item.content as RepositoryJsonValue)
  if (content?.toolName !== "agent.wait" || content.status !== "completed" || !content.output) return item
  const output = omitUnavailableTaskGraphWaitResults(content.output, unavailable)
  return output === content.output ? item : { ...item, content: { ...content, output } }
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
  return observations.map(item => item === block ? { ...item, content: omitGraphObservationResults(content, unavailable) }
    : projectWaitObservation(item, unavailable))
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
