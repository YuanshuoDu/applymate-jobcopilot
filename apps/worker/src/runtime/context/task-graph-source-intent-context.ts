import type { TaskGraphReadScope, TaskGraphPlanningCurrentState } from "../subagents/task-graph-command-port.js"
import { mergeTaskGraphCurrentObservation } from "../canonical-turn-task-graph-context.js"
import { canonicalJson } from "./context-snapshot-json.js"
import { InputClaimStoreError, type InputClaimTransaction, type StepCheckpoint } from "./input-claim-store.js"
import type { StepContextRequest, StepContextSnapshot } from "./step-context-builder.js"
import { projectTaskGraphRootSourceIntents } from "../subagents/task-graph-source-intent-context.js"

export type TaskGraphSourceIntentRefreshBinding = Readonly<{
  scope: TaskGraphReadScope
  graphItemId: string
  graphRevision: number
}>

const refreshBindings = new WeakMap<object, TaskGraphSourceIntentRefreshBinding>()
const CURRENT_GRAPH_ID = "task-graph-current"

/** Only refresh a complete advisory projection whose pre-claim checkpoint is unavailable. */
export function taskGraphSourceIntentRefreshCandidate(snapshot: StepContextSnapshot, planning: TaskGraphPlanningCurrentState): boolean {
  if (!planning.graphItemId || planning.currentInputCheckpoint !== null) return false
  const oldContent = record(currentGraphContent(snapshot))
  const nodes = oldContent && Array.isArray(oldContent.nodes) ? oldContent.nodes.map(record) : []
  if (!oldContent || oldContent.kind !== "task_graph_current" || oldContent.revision !== planning.current.revision
    || snapshot.taskGraphRevision !== planning.current.revision || !nodes.length || nodes.length > 16 || nodes.some(node => !node)) return false
  const keys = new Set(nodes.map(node => node!.key).filter((key): key is string => typeof key === "string"))
  if (keys.size !== nodes.length) return false
  const prior = projectTaskGraphRootSourceIntents(oldContent.sourceIntent, keys)
  const current = projectTaskGraphRootSourceIntents(planning.current.sourceIntent, keys)
  if (prior.length !== nodes.length || current.length !== nodes.length
    || prior.some(intent => intent.inputRelation !== "unknown") || current.some(intent => intent.inputRelation !== "unknown")) return false
  try {
    return prior.every((intent, index) => {
      const next = current[index], node = nodes[index]!
      return next?.nodeKey === intent.nodeKey && intent.nodeKey === node.key && intent.goal === next.goal
        && canonicalJson(intent.successCriteria) === canonicalJson(next.successCriteria)
        && intent.goal === node.goal && canonicalJson(intent.successCriteria) === canonicalJson(node.successCriteria)
    })
  } catch { return false }
}

export function bindTaskGraphSourceIntentRefresh(
  snapshot: StepContextSnapshot, binding: TaskGraphSourceIntentRefreshBinding,
): StepContextSnapshot {
  const content = currentGraphContent(snapshot)
  if (content) refreshBindings.set(content, binding)
  return snapshot
}

export function taskGraphSourceIntentRefreshBinding(snapshot: StepContextSnapshot): TaskGraphSourceIntentRefreshBinding | undefined {
  const content = currentGraphContent(snapshot)
  return content ? refreshBindings.get(content) : undefined
}

/** Revalidates the current source relation after the one durable input claim in the same transaction. */
export async function refreshTaskGraphSourceIntentAfterClaim(
  transaction: InputClaimTransaction, request: StepContextRequest, checkpoint: StepCheckpoint,
): Promise<StepContextSnapshot> {
  const binding = taskGraphSourceIntentRefreshBinding(request.snapshot)
  if (!binding) return request.snapshot
  const { scope } = binding, lease = request.lease
  if (!lease || scope.userId !== request.scope.userId || scope.sessionId !== request.sessionId
    || scope.turnId !== request.turnId
    || scope.rootTaskId !== request.taskId || scope.parentTaskId !== scope.rootTaskId
    || scope.turnLeaseOwner !== lease.ownerId || scope.turnLeaseVersion !== lease.leaseVersion || scope.parentLeaseOwner !== lease.ownerId) {
    throw new InputClaimStoreError("owner_conflict", "TaskGraph source intent owner fence changed")
  }
  if (!transaction.readTaskGraphPlanningForStep) throw new InputClaimStoreError("store_conflict", "TaskGraph source intent reader is unavailable")
  const persisted = await transaction.getCheckpoint({ ...request, lease })
  if (!sameCheckpoint(checkpoint, persisted)) throw new InputClaimStoreError("checkpoint_conflict", "TaskGraph source intent checkpoint changed")
  // This binding is root-Turn-only; TurnEngine starts its root Steps at attempt 1.
  const planning = await transaction.readTaskGraphPlanningForStep({ stepId: request.stepId, attempt: 1 })
  return refreshBoundTaskGraphSourceIntent(request.snapshot, binding, planning, persisted.inputThroughSequence)
}

/** Refreshes only the current graph's advisory source relation after the exact Step checkpoint is durable. */
export function refreshBoundTaskGraphSourceIntent(
  snapshot: StepContextSnapshot, binding: TaskGraphSourceIntentRefreshBinding,
  planning: TaskGraphPlanningCurrentState, throughSequence: bigint,
): StepContextSnapshot {
  const oldContent = record(currentGraphContent(snapshot))
  if (!oldContent || oldContent.kind !== "task_graph_current" || oldContent.revision !== binding.graphRevision
    || snapshot.taskGraphRevision !== binding.graphRevision || planning.graphItemId !== binding.graphItemId
    || planning.current.revision !== binding.graphRevision
    || !planning.currentInputCheckpoint || planning.currentInputCheckpoint.inputThroughSequence !== throughSequence) throw new Error("task_graph_source_intent_refresh_mismatch")
  const refreshed = mergeTaskGraphCurrentObservation(snapshot, planning.current)
  const fresh = refreshed.toolObservations.find(observation => observation.id === CURRENT_GRAPH_ID)
  const freshContent = fresh ? record(fresh.content) : undefined
  if (!freshContent || !sameWithoutSourceIntent(oldContent, freshContent)) throw new Error("task_graph_source_intent_graph_changed")
  assertOnlyRelationsChanged(oldContent, freshContent)
  return { ...snapshot, toolObservations: snapshot.toolObservations.map(observation => observation.id === CURRENT_GRAPH_ID
    ? { ...observation, content: freshContent } : observation) }
}

function currentGraphContent(snapshot: StepContextSnapshot): object | undefined {
  const matches = snapshot.toolObservations.filter(observation => observation.id === CURRENT_GRAPH_ID)
  const content = matches.length === 1 ? matches[0]?.content : undefined
  return record(content)?.kind === "task_graph_current" ? content as object : undefined
}

function sameCheckpoint(left: StepCheckpoint, right: StepCheckpoint): boolean {
  return left.inputThroughSequence === right.inputThroughSequence && left.consumedInputIds.length === right.consumedInputIds.length
    && new Set(left.consumedInputIds).size === left.consumedInputIds.length
    && new Set(right.consumedInputIds).size === right.consumedInputIds.length
    && left.consumedInputIds.every((id, index) => id === right.consumedInputIds[index])
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  try { const prototype = Object.getPrototypeOf(value); return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : undefined }
  catch { return undefined }
}

function withoutSourceIntent(value: Record<string, unknown>): Record<string, unknown> {
  const result = { ...value }
  delete result.sourceIntent
  return result
}

function sameWithoutSourceIntent(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  try { return canonicalJson(withoutSourceIntent(left)) === canonicalJson(withoutSourceIntent(right)) } catch { return false }
}

function assertOnlyRelationsChanged(oldContent: Record<string, unknown>, freshContent: Record<string, unknown>): void {
  const nodes = Array.isArray(oldContent.nodes) ? oldContent.nodes.map(record) : []
  if (!Array.isArray(oldContent.nodes) || !Array.isArray(freshContent.nodes) || nodes.some(node => !node)) throw new Error("task_graph_source_intent_nodes_invalid")
  const keys = new Set(nodes.map(node => String(node!.key)))
  const oldIntents = projectTaskGraphRootSourceIntents(oldContent.sourceIntent, keys)
  const freshIntents = projectTaskGraphRootSourceIntents(freshContent.sourceIntent, keys)
  if (!oldIntents.length || oldIntents.length !== freshIntents.length || oldIntents.length !== nodes.length) throw new Error("task_graph_source_intent_projection_invalid")
  for (let index = 0; index < oldIntents.length; index += 1) {
    const old = oldIntents[index]!, fresh = freshIntents[index]!, node = nodes[index]!
    if (old.nodeKey !== fresh.nodeKey || old.nodeKey !== node.key || old.goal !== fresh.goal
      || canonicalJson(old.successCriteria) !== canonicalJson(fresh.successCriteria)) throw new Error("task_graph_source_intent_binding_changed")
  }
}
