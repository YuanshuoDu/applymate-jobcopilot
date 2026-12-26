import { TASK_GRAPH_LIMITS, type TaskGraphProposal } from "../planning/task-graph.js"
import type { TaskGraphRepairRetryBlock } from "./task-graph-repair-retry-feedback.js"

type Row = Record<string, unknown>
type GraphNode = Readonly<{ key: string; dependencies: readonly string[]; criterionCount: number }>

function row(value: unknown): Row | undefined {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
    const prototype = Object.getPrototypeOf(value), keys = Reflect.ownKeys(value)
    if ((prototype !== Object.prototype && prototype !== null) || keys.some(key => typeof key !== "string")) return undefined
    for (const key of keys as string[]) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor?.enumerable || !("value" in descriptor)) return undefined
    }
    return value as Row
  } catch { return undefined }
}

function field(value: Row, name: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, name)
  return descriptor?.enumerable && "value" in descriptor ? descriptor.value : undefined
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

function boundedKey(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maximum
}

function block(value: unknown): { readonly nodeIndex: number; readonly criterionIndexes: readonly number[] } | undefined {
  const valueRow = row(value)
  if (!valueRow || Reflect.ownKeys(valueRow).length !== 2 || !Object.hasOwn(valueRow, "nodeIndex")
    || !Object.hasOwn(valueRow, "criterionIndexes")) return undefined
  const nodeIndex = field(valueRow, "nodeIndex"), criterionIndexes = dense(field(valueRow, "criterionIndexes"), TASK_GRAPH_LIMITS.maxSuccessCriteria)
  if (typeof nodeIndex !== "number" || !Number.isSafeInteger(nodeIndex) || nodeIndex < 0 || !criterionIndexes
    || criterionIndexes.some(item => typeof item !== "number" || !Number.isSafeInteger(item) || item < 0)
    || new Set(criterionIndexes).size !== criterionIndexes.length) return undefined
  return { nodeIndex, criterionIndexes: criterionIndexes as number[] }
}

function graph(proposal: TaskGraphProposal): readonly GraphNode[] | undefined {
  const root = row(proposal)
  if (!root || Reflect.ownKeys(root).length !== 2 || !Object.hasOwn(root, "expectedRevision") || !Object.hasOwn(root, "nodes")) return undefined
  const expectedRevision = field(root, "expectedRevision"), nodes = dense(field(root, "nodes"), TASK_GRAPH_LIMITS.maxNodes)
  if (!Number.isSafeInteger(expectedRevision) || Number(expectedRevision) < 0 || !nodes) return undefined
  const result: GraphNode[] = [], keys = new Set<string>()
  for (const value of nodes) {
    const node = row(value)
    if (!node) return undefined
    const key = field(node, "key"), dependenciesValue = field(node, "dependsOn")
    if (!boundedKey(key, TASK_GRAPH_LIMITS.maxKeyLength) || keys.has(key)) return undefined
    const dependencies = dense(dependenciesValue, TASK_GRAPH_LIMITS.maxDependencies, true)
    if (!dependencies || dependencies.some(dependency => !boundedKey(dependency, TASK_GRAPH_LIMITS.maxKeyLength))
      || new Set(dependencies).size !== dependencies.length || dependencies.includes(key)) return undefined
    let criterionCount = 0
    if (Object.hasOwn(node, "repairOf")) {
      const relation = row(field(node, "repairOf")), ids = relation && dense(field(relation, "criterionIds"), TASK_GRAPH_LIMITS.maxSuccessCriteria)
      if (!relation || !ids || ids.some(id => !boundedKey(id, TASK_GRAPH_LIMITS.maxCriterionLength))
        || new Set(ids).size !== ids.length) return undefined
      criterionCount = ids.length
    }
    keys.add(key)
    result.push({ key, dependencies: dependencies as string[], criterionCount })
  }
  return result
}

/** Projects the bounded transitive in-batch dependent closure of trusted exhausted repair positions. */
export function projectTaskGraphRepairDependentIndexes(
  proposal: TaskGraphProposal, blocks: readonly TaskGraphRepairRetryBlock[],
): readonly number[] | undefined {
  try {
    const nodes = graph(proposal), blockValues = dense(blocks, TASK_GRAPH_LIMITS.maxNodes)
    if (!nodes || !blockValues) return undefined
    const seeds = new Set<number>()
    let previous = -1
    for (const value of blockValues) {
      const current = block(value), count = current ? nodes[current.nodeIndex]?.criterionCount : undefined
      if (!current || current.nodeIndex <= previous || current.nodeIndex >= nodes.length || !count
        || current.criterionIndexes.some(index => index >= count)) return undefined
      seeds.add(current.nodeIndex)
      previous = current.nodeIndex
    }
    if (seeds.size === 0) return undefined
    const byKey = new Map(nodes.map((node, index) => [node.key, index] as const)), affected = new Set(seeds)
    let changed = true
    while (changed) {
      changed = false
      for (let index = 0; index < nodes.length; index += 1) {
        if (affected.has(index) || !nodes[index]!.dependencies.some(key => {
          const dependencyIndex = byKey.get(key)
          return dependencyIndex !== undefined && affected.has(dependencyIndex)
        })) continue
        affected.add(index)
        changed = true
      }
    }
    if (!isAcyclic(nodes, byKey)) return undefined
    return Object.freeze([...affected].filter(index => !seeds.has(index)).sort((left, right) => left - right))
  } catch { return undefined }
}

function isAcyclic(nodes: readonly GraphNode[], byKey: ReadonlyMap<string, number>): boolean {
  const indegree = nodes.map(() => 0), children = nodes.map(() => [] as number[])
  for (const [index, node] of nodes.entries()) for (const dependency of node.dependencies) {
    const parent = byKey.get(dependency)
    if (parent === undefined) continue
    indegree[index] = indegree[index]! + 1
    children[parent]!.push(index)
  }
  const queue = indegree.flatMap((degree, index) => degree === 0 ? [index] : [])
  for (let cursor = 0; cursor < queue.length; cursor += 1) for (const child of children[queue[cursor]!]!) {
    indegree[child] = indegree[child]! - 1
    if (indegree[child] === 0) queue.push(child)
  }
  return queue.length === nodes.length
}
