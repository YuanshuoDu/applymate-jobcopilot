import { TASK_GRAPH_LIMITS, type TaskGraphProposal } from "../planning/task-graph.js"
import { taskGraphVerificationCheckDependencyNodeKeys, taskGraphVerificationRole, validateTaskGraphVerificationContract } from "../planning/task-graph-verification.js"
import type { TaskGraphRepairRetryBlock } from "./task-graph-repair-retry-feedback.js"
import { projectTaskGraphRepairDependentIndexes } from "./task-graph-repair-dependents.js"

type Row = Record<string, unknown>
type NodeShape = Readonly<{ key: string; dependencies: readonly string[]; eligible: boolean; repair: boolean; criterionCount: number | null }>
function plain(value: unknown): Row | undefined {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
    const keys = Reflect.ownKeys(value), prototype = Object.getPrototypeOf(value)
    if ((prototype !== Object.prototype && prototype !== null) || keys.some(key => typeof key !== "string")) return undefined
    const result: Row = Object.create(null) as Row
    for (const key of keys as string[]) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor?.enumerable || !("value" in descriptor)) return undefined
      result[key] = descriptor.value
    }
    return result
  } catch { return undefined }
}
function dense(value: unknown, maximum: number, allowEmpty = false): unknown[] | undefined {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > maximum
      || (!allowEmpty && value.length === 0) || Reflect.ownKeys(value).length !== value.length + 1) return undefined
    const result: unknown[] = []
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
      if (!descriptor?.enumerable || !("value" in descriptor)) return undefined
      result.push(descriptor.value)
    }
    return result
  } catch { return undefined }
}
function text(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maximum
}
function readGraph(proposal: TaskGraphProposal): readonly NodeShape[] | undefined {
  const root = plain(proposal), revision = root?.expectedRevision, values = dense(root?.nodes, TASK_GRAPH_LIMITS.maxNodes)
  if (!root || Reflect.ownKeys(root).length !== 2 || !Object.hasOwn(root, "expectedRevision") || !Object.hasOwn(root, "nodes")
    || !Number.isSafeInteger(revision) || Number(revision) < 0 || !values) return undefined
  const parsed: NodeShape[] = [], keys = new Set<string>()
  for (const value of values) {
    const node = plain(value)
    if (!node) return undefined
    const templateId = node.templateId, key = node.key, goal = node.goal
    const role = typeof templateId === "string" ? taskGraphVerificationRole(templateId) : undefined
    const repair = Object.hasOwn(node, "repairOf"), hasVerification = Object.hasOwn(node, "verification")
    const expected = repair ? "dependsOn,goal,key,repairOf,successCriteria,templateId,verification"
      : hasVerification ? "dependsOn,goal,key,successCriteria,templateId,verification" : "dependsOn,goal,key,successCriteria,templateId"
    const dependencies = dense(node.dependsOn, TASK_GRAPH_LIMITS.maxDependencies, true)
    const criteria = dense(node.successCriteria, TASK_GRAPH_LIMITS.maxSuccessCriteria)
    if (Reflect.ownKeys(node).sort().join(",") !== expected || !text(key, TASK_GRAPH_LIMITS.maxKeyLength)
      || !text(templateId, TASK_GRAPH_LIMITS.maxTemplateIdLength) || !text(goal, TASK_GRAPH_LIMITS.maxGoalLength)
      || keys.has(key) || !dependencies || dependencies.some(item => !text(item, TASK_GRAPH_LIMITS.maxKeyLength))
      || new Set(dependencies).size !== dependencies.length || dependencies.includes(key)
      || !criteria || criteria.some(item => !text(item, TASK_GRAPH_LIMITS.maxCriterionLength))) return undefined
    if (repair && !validRepair(node.repairOf)) return undefined
    const verification = hasVerification ? validateTaskGraphVerificationContract(node.verification, templateId) : undefined
    if (hasVerification && (!role || !verification?.ok)) return undefined
    if (role && !hasVerification || repair && !role) return undefined
    if (verification?.ok && verification.contract.role !== role) return undefined
    const selectorKeys = verification?.ok && !repair
      ? verification.contract.criteria.flatMap(item => taskGraphVerificationCheckDependencyNodeKeys(item.check)) : []
    const eligible = Boolean(role && verification?.ok && !repair && selectorKeys.every(selector => dependencies.includes(selector)))
    const repairCriteria = repair ? dense((plain(node.repairOf))?.criterionIds, TASK_GRAPH_LIMITS.maxSuccessCriteria) : undefined
    parsed.push({ key, dependencies: dependencies as string[], eligible, repair, criterionCount: repairCriteria?.length ?? null })
    keys.add(key)
  }
  return parsed
}
function validRepair(value: unknown): boolean {
  const relation = plain(value)
  if (!relation || Reflect.ownKeys(relation).sort().join(",") !== "criterionIds,graphRootTaskId,nodeKey,taskId"
    || !text(relation.graphRootTaskId, 256) || !text(relation.nodeKey, TASK_GRAPH_LIMITS.maxKeyLength)
    || !text(relation.taskId, 256)) return false
  const criteria = dense(relation.criterionIds, TASK_GRAPH_LIMITS.maxSuccessCriteria)
  return Boolean(criteria && criteria.every(item => text(item, TASK_GRAPH_LIMITS.maxCriterionLength)) && new Set(criteria).size === criteria.length)
}

/** Projects bounded dependency waves for fresh typed Scout/Analyst nodes after a trusted repair denial. */
export function projectTaskGraphRepairIndependentWaves(
  proposal: TaskGraphProposal, blocks: readonly TaskGraphRepairRetryBlock[], verifiedDeferredNodeIndexes?: readonly number[],
): readonly (readonly number[])[] | undefined {
  try {
    const nodes = readGraph(proposal), blockValues = dense(blocks, TASK_GRAPH_LIMITS.maxNodes)
    if (!nodes || !blockValues) return undefined
    const blockIndexes: number[] = []
    let previousNode = -1
    for (const value of blockValues) {
      const current = plain(value), nodeIndex = current?.nodeIndex
      const positions = dense(current?.criterionIndexes, TASK_GRAPH_LIMITS.maxSuccessCriteria)
      const node = typeof nodeIndex === "number" ? nodes[nodeIndex] : undefined
      if (!current || Reflect.ownKeys(current).sort().join(",") !== "criterionIndexes,nodeIndex"
        || typeof nodeIndex !== "number" || !Number.isSafeInteger(nodeIndex) || nodeIndex <= previousNode
        || !node?.repair || node.criterionCount === null || !positions
        || positions.some((position, index) => typeof position !== "number" || !Number.isSafeInteger(position)
          || position < 0 || position >= node.criterionCount! || index > 0 && Number(positions[index - 1]) >= position)) return undefined
      blockIndexes.push(nodeIndex)
      previousNode = nodeIndex
    }
    const rawDeferred = verifiedDeferredNodeIndexes ?? projectTaskGraphRepairDependentIndexes(proposal, blocks)
    const deferred = dense(rawDeferred, nodes.length, true)
    if (!deferred || deferred.some((index, at) => {
      const previous = deferred[at - 1]
      return typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index >= nodes.length
        || at > 0 && (typeof previous !== "number" || previous >= index)
    })) return undefined
    const blocked = new Set<number>(deferred as number[])
    for (const index of blockIndexes) blocked.add(index)
    const byKey = new Map(nodes.map((node, index) => [node.key, index] as const)), indegree = nodes.map(() => 0)
    const children = nodes.map(() => [] as number[]), parents = nodes.map(() => [] as number[])
    for (const [index, node] of nodes.entries()) for (const dependency of node.dependencies) {
      const parent = byKey.get(dependency)
      if (parent === undefined) { blocked.add(index); continue }
      indegree[index] = indegree[index]! + 1
      children[parent]!.push(index)
      parents[index]!.push(parent)
    }
    const queue = indegree.flatMap((degree, index) => degree === 0 ? [index] : []), order: number[] = []
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const index = queue[cursor]!
      order.push(index)
      for (const child of children[index]!) { indegree[child] = indegree[child]! - 1; if (indegree[child] === 0) queue.push(child) }
    }
    if (order.length !== nodes.length) return undefined
    const excluded = new Set(blocked), levels = new Map<number, number>()
    for (const index of order) {
      if (excluded.has(index) || !nodes[index]!.eligible || parents[index]!.some(parent => excluded.has(parent))) {
        excluded.add(index)
        for (const child of children[index]!) excluded.add(child)
        continue
      }
      const priorLevels = parents[index]!.map(parent => levels.get(parent))
      if (priorLevels.some(level => level === undefined)) return undefined
      const level = priorLevels.length ? 1 + Math.max(...priorLevels as number[]) : 0
      if (level >= TASK_GRAPH_LIMITS.maxDepth) return undefined
      levels.set(index, level)
    }
    if (levels.size === 0) return undefined
    const waves: number[][] = []
    for (const [index, level] of levels) (waves[level] ??= []).push(index)
    return Object.freeze(waves.filter(Boolean).map(wave => Object.freeze(wave.sort((left, right) => left - right))))
  } catch { return undefined }
}
