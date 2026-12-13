import { TASK_GRAPH_LIMITS, type TaskGraphProposal } from "../planning/task-graph.js"
import { projectTaskGraphRepairDependentIndexes } from "./task-graph-repair-dependents.js"

export const TASK_GRAPH_REPAIR_RETRY_EXHAUSTED = "task_graph_repair_retry_exhausted" as const
export type TaskGraphRepairRetryBlock = Readonly<{ nodeIndex: number; criterionIndexes: readonly number[] }>
export type TaskGraphRepairRetryFeedback = Readonly<{
  code: typeof TASK_GRAPH_REPAIR_RETRY_EXHAUSTED
  repairBlocks?: readonly TaskGraphRepairRetryBlock[]
  deferredNodeIndexes?: readonly number[]
}>
type Snapshot = Readonly<{ proposal: TaskGraphProposal; canonical: string; criterionCounts: readonly (number | null)[] }>
type Binding = Snapshot & Readonly<{ blocks: readonly TaskGraphRepairRetryBlock[] }>
const bindings = new WeakMap<object, Binding>()
const MAX_SNAPSHOT_DEPTH = 20
const MAX_SNAPSHOT_ENTRIES = 4096

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : null
}

function canonical(value: unknown, seen = new Set<object>(), depth = 0, budget = { entries: 0 }): string | undefined {
  if (++budget.entries > MAX_SNAPSHOT_ENTRIES || depth > MAX_SNAPSHOT_DEPTH) return undefined
  if (value === null) return "null"
  if (typeof value === "string") return value.length <= TASK_GRAPH_LIMITS.maxSnapshotBytes ? JSON.stringify(value) : undefined
  if (typeof value === "boolean") return value ? "true" : "false"
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : undefined
  if (!value || typeof value !== "object" || seen.has(value)) return undefined
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype || value.length > TASK_GRAPH_LIMITS.maxSnapshotBytes
        || Reflect.ownKeys(value).length !== value.length + 1) return undefined
      const entries: string[] = []
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
        if (!descriptor?.enumerable || !("value" in descriptor)) return undefined
        const encoded = canonical(descriptor.value, seen, depth + 1, budget)
        if (encoded === undefined) return undefined
        entries.push(encoded)
      }
      return `[${entries.join(",")}]`
    }
    const object = record(value)
    if (!object) return undefined
    const keys = Reflect.ownKeys(object)
    if (keys.length > 64 || keys.some(key => typeof key !== "string")) return undefined
    const entries: string[] = []
    for (const key of (keys as string[]).sort()) {
      const descriptor = Object.getOwnPropertyDescriptor(object, key)
      if (!descriptor?.enumerable || !("value" in descriptor)) return undefined
      const encoded = canonical(descriptor.value, seen, depth + 1, budget)
      if (encoded === undefined) return undefined
      entries.push(`${JSON.stringify(key)}:${encoded}`)
    }
    return `{${entries.join(",")}}`
  } finally { seen.delete(value) }
}

function inspectProposal(proposal: TaskGraphProposal): Snapshot | undefined {
  try {
    const root = record(proposal)
    if (!root || Reflect.ownKeys(root).length !== 2 || !Object.hasOwn(root, "expectedRevision") || !Object.hasOwn(root, "nodes")) return undefined
    const revision = Object.getOwnPropertyDescriptor(root, "expectedRevision")
    const nodesDescriptor = Object.getOwnPropertyDescriptor(root, "nodes")
    if (!revision?.enumerable || !("value" in revision) || !Number.isSafeInteger(revision.value) || revision.value < 0
      || !nodesDescriptor?.enumerable || !("value" in nodesDescriptor) || !Array.isArray(nodesDescriptor.value)) return undefined
    const nodes = nodesDescriptor.value as readonly unknown[]
    if (nodes.length < 1 || nodes.length > TASK_GRAPH_LIMITS.maxNodes) return undefined
    const canonicalValue = canonical(proposal)
    if (canonicalValue === undefined || canonicalValue.length > TASK_GRAPH_LIMITS.maxSnapshotBytes) return undefined
    const criterionCounts: Array<number | null> = []
    for (let index = 0; index < nodes.length; index += 1) {
      const nodeDescriptor = Object.getOwnPropertyDescriptor(nodes, String(index)), node = nodeDescriptor?.value
      const nodeRecord = nodeDescriptor?.enumerable && nodeDescriptor && "value" in nodeDescriptor ? record(node) : null
      if (!nodeRecord) return undefined
      const repairDescriptor = Object.getOwnPropertyDescriptor(nodeRecord, "repairOf")
      if (!repairDescriptor) { criterionCounts.push(null); continue }
      if (!repairDescriptor.enumerable || !("value" in repairDescriptor)) return undefined
      const relation = record(repairDescriptor.value)
      const criteriaDescriptor = relation && Object.getOwnPropertyDescriptor(relation, "criterionIds")
      if (!relation || !criteriaDescriptor?.enumerable || !("value" in criteriaDescriptor)
        || !Array.isArray(criteriaDescriptor.value)) return undefined
      const criteria = criteriaDescriptor.value as readonly unknown[]
      if (criteria.length < 1 || criteria.length > TASK_GRAPH_LIMITS.maxSuccessCriteria
        || criteria.some((item, criterionIndex) => typeof item !== "string" || !item.trim()
          || item.length > TASK_GRAPH_LIMITS.maxCriterionLength || criteria.indexOf(item) !== criterionIndex)) return undefined
      const nodeKey = Object.getOwnPropertyDescriptor(relation, "nodeKey")?.value
      const taskId = Object.getOwnPropertyDescriptor(relation, "taskId")?.value
      const graphRootTaskId = Object.getOwnPropertyDescriptor(relation, "graphRootTaskId")
      if (typeof nodeKey !== "string" || !nodeKey.trim() || nodeKey.length > TASK_GRAPH_LIMITS.maxKeyLength
        || typeof taskId !== "string" || !taskId.trim() || taskId.length > 256
        || graphRootTaskId && (!graphRootTaskId.enumerable || !("value" in graphRootTaskId)
          || typeof graphRootTaskId.value !== "string" || !graphRootTaskId.value.trim())) return undefined
      criterionCounts.push(criteria.length)
    }
    return { proposal, canonical: canonicalValue, criterionCounts }
  } catch { return undefined }
}

function copyBlocks(value: unknown, criterionCounts: readonly (number | null)[]): readonly TaskGraphRepairRetryBlock[] | undefined {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length < 1
      || value.length > criterionCounts.length || Reflect.ownKeys(value).length !== value.length + 1) return undefined
    const result: TaskGraphRepairRetryBlock[] = []
    let previousNode = -1
    for (let index = 0; index < value.length; index += 1) {
      const blockDescriptor = Object.getOwnPropertyDescriptor(value, String(index))
      const block = blockDescriptor?.enumerable && "value" in blockDescriptor ? record(blockDescriptor.value) : null
      if (!block || Reflect.ownKeys(block).length !== 2 || !Object.hasOwn(block, "nodeIndex") || !Object.hasOwn(block, "criterionIndexes")) return undefined
      const nodeIndexDescriptor = Object.getOwnPropertyDescriptor(block, "nodeIndex")
      const criteriaDescriptor = Object.getOwnPropertyDescriptor(block, "criterionIndexes")
      const nodeIndex = nodeIndexDescriptor?.value, criteriaValue = criteriaDescriptor?.value
      if (!nodeIndexDescriptor?.enumerable || !("value" in nodeIndexDescriptor)
        || !criteriaDescriptor?.enumerable || !("value" in criteriaDescriptor)
        || typeof nodeIndex !== "number" || !Number.isSafeInteger(nodeIndex) || nodeIndex < 0
        || nodeIndex >= criterionCounts.length || nodeIndex <= previousNode || !Array.isArray(criteriaValue)) return undefined
      const count = criterionCounts[nodeIndex]
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1
        || Object.getPrototypeOf(criteriaValue) !== Array.prototype || criteriaValue.length < 1
        || criteriaValue.length > count || Reflect.ownKeys(criteriaValue).length !== criteriaValue.length + 1) return undefined
      const criterionIndexes: number[] = []
      let previousCriterion = -1
      for (let item = 0; item < criteriaValue.length; item += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(criteriaValue, String(item)), criterionIndex = descriptor?.value
        if (!descriptor?.enumerable || !("value" in descriptor) || typeof criterionIndex !== "number"
          || !Number.isSafeInteger(criterionIndex) || criterionIndex <= previousCriterion || criterionIndex >= count) return undefined
        criterionIndexes.push(criterionIndex)
        previousCriterion = criterionIndex
      }
      result.push(Object.freeze({ nodeIndex: nodeIndex as number, criterionIndexes: Object.freeze(criterionIndexes) }))
      previousNode = nodeIndex as number
    }
    return Object.freeze(result)
  } catch { return undefined }
}

/** Binds safe positional diagnosis to this exact rejected proposal for one in-process read. */
export function createTaskGraphRepairRetryError(
  proposal: TaskGraphProposal, blocks: readonly TaskGraphRepairRetryBlock[],
): Error & { readonly code: typeof TASK_GRAPH_REPAIR_RETRY_EXHAUSTED } {
  const error = new Error("TaskGraph repair retry was exhausted.")
  Object.defineProperty(error, "code", { value: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED, enumerable: true })
  const snapshot = inspectProposal(proposal), copiedBlocks = snapshot && copyBlocks(blocks, snapshot.criterionCounts)
  if (snapshot && copiedBlocks) bindings.set(error, { ...snapshot, blocks: copiedBlocks })
  return Object.freeze(error) as Error & { readonly code: typeof TASK_GRAPH_REPAIR_RETRY_EXHAUSTED }
}

/** Consumes only a helper-created denial whose proposal identity and full positional snapshot still match. */
export function takeTaskGraphRepairRetryFeedback(error: unknown, proposal: TaskGraphProposal): TaskGraphRepairRetryFeedback {
  const fallback: TaskGraphRepairRetryFeedback = { code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED }
  if (!error || (typeof error !== "object" && typeof error !== "function")) return fallback
  const binding = bindings.get(error as object)
  if (!binding) return fallback
  bindings.delete(error as object)
  if (binding.proposal !== proposal) return fallback
  const current = inspectProposal(proposal)
  if (!current || current.canonical !== binding.canonical) return fallback
  const deferredNodeIndexes = projectTaskGraphRepairDependentIndexes(proposal, binding.blocks)
  if (!deferredNodeIndexes) return fallback
  return Object.freeze({ code: TASK_GRAPH_REPAIR_RETRY_EXHAUSTED, repairBlocks: binding.blocks,
    ...(deferredNodeIndexes.length > 0 ? { deferredNodeIndexes } : {}) })
}
