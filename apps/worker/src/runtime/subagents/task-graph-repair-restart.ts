import { createHash } from "node:crypto"
import { Buffer } from "node:buffer"
import { TASK_GRAPH_LIMITS, type TaskGraphProposal } from "../planning/task-graph.js"
import type { RepairRepetitionBlock } from "./task-graph-repair-repetition.js"

const MAX_DEPTH = 20, MAX_ENTRIES = 4096
const priorBrand: unique symbol = Symbol("repair-repetition-prior")
export type RepairRepetitionPrior = Readonly<{ readonly [priorBrand]: true }>
type StableScope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string }>
type PriorBinding = Readonly<{ stepId: string; recoveryFingerprint: string }>
const priorBindings = new WeakMap<object, PriorBinding>()

function canonical(value: unknown, seen = new Set<object>(), depth = 0, budget = { entries: 0 }): string | undefined {
  if (++budget.entries > MAX_ENTRIES || depth > MAX_DEPTH) return undefined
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
        const item = canonical(descriptor.value, seen, depth + 1, budget)
        if (item === undefined) return undefined
        entries.push(item)
      }
      return `[${entries.join(",")}]`
    }
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return undefined
    const keys = Reflect.ownKeys(value)
    if (keys.length > 64 || keys.some(key => typeof key !== "string")) return undefined
    const entries: string[] = []
    for (const key of (keys as string[]).sort()) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor?.enumerable || !("value" in descriptor)) return undefined
      const item = canonical(descriptor.value, seen, depth + 1, budget)
      if (item === undefined) return undefined
      entries.push(`${JSON.stringify(key)}:${item}`)
    }
    return `{${entries.join(",")}}`
  } catch { return undefined } finally { seen.delete(value) }
}

/** Shared bounded own-data canonicalizer for retry fingerprints and proposal bindings. */
export function canonicalTaskGraphRepairRetryValue(value: unknown): string | undefined { return canonical(value) }

function safeText(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 256
}
function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : undefined
}
function copyBlocks(value: unknown, criteria: readonly unknown[]): readonly RepairRepetitionBlock[] | undefined {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length !== 1
      || Reflect.ownKeys(value).length !== 2) return undefined
    const blockDescriptor = Object.getOwnPropertyDescriptor(value, "0")
    const block = blockDescriptor?.enumerable && "value" in blockDescriptor ? record(blockDescriptor.value) : undefined
    if (!block || Reflect.ownKeys(block).length !== 2) return undefined
    const nodeDescriptor = Object.getOwnPropertyDescriptor(block, "nodeIndex")
    const criteriaDescriptor = Object.getOwnPropertyDescriptor(block, "criterionIndexes")
    const positions = criteriaDescriptor?.value
    if (!nodeDescriptor?.enumerable || !("value" in nodeDescriptor) || nodeDescriptor.value !== 0
      || !criteriaDescriptor?.enumerable || !("value" in criteriaDescriptor) || !Array.isArray(positions)
      || Object.getPrototypeOf(positions) !== Array.prototype || positions.length < 1
      || positions.length > criteria.length || Reflect.ownKeys(positions).length !== positions.length + 1) return undefined
    const copied: number[] = []
    for (let index = 0; index < positions.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(positions, String(index)), position = descriptor?.value
      if (!descriptor?.enumerable || !("value" in descriptor) || typeof position !== "number"
        || !Number.isSafeInteger(position) || position < 0 || position >= criteria.length
        || index > 0 && position <= copied[index - 1]!) return undefined
      copied.push(position)
    }
    return Object.freeze([Object.freeze({ nodeIndex: 0, criterionIndexes: Object.freeze(copied) })])
  } catch { return undefined }
}

/** Creates the stable comparison key shared by a recovered denial and a fresh validated denial. */
export function createRepairRepetitionRecoveryFingerprint(input: Readonly<{
  scope: StableScope; inputThroughSequence: bigint; graphRevision: number; proposal: TaskGraphProposal
  blocks: readonly RepairRepetitionBlock[]
}>): string | undefined {
  try {
    const { scope, proposal, inputThroughSequence, graphRevision } = input
    if (![scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId].every(safeText)
      || typeof inputThroughSequence !== "bigint" || inputThroughSequence < 0n || inputThroughSequence > (1n << 63n) - 1n
      || !Number.isSafeInteger(graphRevision) || graphRevision < 0) return undefined
    const proposalText = canonicalTaskGraphRepairRetryValue(proposal)
    const proposalRecord = record(proposal), nodeList = proposalRecord?.nodes
    if (!proposalText || !proposalRecord || Object.keys(proposalRecord).length !== 2
      || proposalRecord.expectedRevision !== graphRevision || !Array.isArray(nodeList) || nodeList.length !== 1) return undefined
    const node = record(nodeList[0]), relation = record(node?.repairOf), criterionIds = relation?.criterionIds
    if (!node || !relation || !Array.isArray(criterionIds) || criterionIds.length < 1
      || criterionIds.some(id => !safeText(id)) || new Set(criterionIds).size !== criterionIds.length
      || !node.verification || !Array.isArray(node.dependsOn)) return undefined
    const blocks = copyBlocks(input.blocks, criterionIds)
    if (!blocks) return undefined
    const { key: _key, goal: _goal, successCriteria: _successCriteria, ...repair } = node
    if (relation.graphRootTaskId !== scope.rootTaskId) return undefined
    const value = canonicalTaskGraphRepairRetryValue({ version: 1,
      scope: { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId },
      graphRevision, inputThroughSequence: inputThroughSequence.toString(), expectedRevision: graphRevision, repair, blocks })
    if (!value || Buffer.byteLength(value, "utf8") > TASK_GRAPH_LIMITS.maxSnapshotBytes) return undefined
    return createHash("sha256").update(`repair-repetition-restart:v1\0${value}`).digest("hex")
  } catch { return undefined }
}

/** Seals only a previously validated, normalized one-node denial for in-process, one-use comparison. */
export function sealRepairRepetitionPrior(input: Readonly<{
  scope: StableScope; stepId: string; inputThroughSequence: bigint; proposal: TaskGraphProposal
  blocks: readonly RepairRepetitionBlock[]
}>): RepairRepetitionPrior | undefined {
  try {
    if (!safeText(input.stepId) || !input.proposal) return undefined
    const recoveryFingerprint = createRepairRepetitionRecoveryFingerprint({ ...input, graphRevision: input.proposal.expectedRevision })
    if (!recoveryFingerprint) return undefined
    const prior = Object.freeze({}) as RepairRepetitionPrior
    priorBindings.set(prior, Object.freeze({ stepId: input.stepId, recoveryFingerprint }))
    return prior
  } catch { return undefined }
}

/** Consumes a recovered comparison once; the handle exposes no stored fields. */
export function takeRepairRepetitionPrior(value: RepairRepetitionPrior | undefined): PriorBinding | undefined {
  if (!value || typeof value !== "object") return undefined
  const binding = priorBindings.get(value)
  if (!binding) return undefined
  priorBindings.delete(value)
  return binding
}
