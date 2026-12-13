import { createHash } from "node:crypto"
import { TASK_GRAPH_LIMITS, type TaskGraphNodeProposal, type TaskGraphProposal } from "../planning/task-graph.js"
import type { TaskGraphExecutionScope, TaskGraphTaskTemplate } from "./task-graph-schedule-input.js"
import type { TaskGraphSnapshot } from "./task-graph-snapshot.js"
import type { TaskGraphSourceCheckpoint } from "./task-graph-pg-source-provenance.js"

export type RepairRepetitionEvidence = Readonly<{ fingerprint: string; stepId: string }>
export type RepairRepetitionObserver = (evidence: RepairRepetitionEvidence) => boolean
export type RepairRepetitionTracker = Readonly<{
  begin(): RepairRepetitionObserver
  finish(observer: RepairRepetitionObserver): void
}>

type FingerprintInput = Readonly<{
  proposal: TaskGraphProposal
  scope: TaskGraphExecutionScope
  graphRevision: number
  expectedRevision: number
  currentInputCheckpoint: TaskGraphSourceCheckpoint | null | undefined
  target: TaskGraphSnapshot["nodes"][number]
  rootTarget: TaskGraphSnapshot["nodes"][number]
  proposalNode: TaskGraphNodeProposal
  template: TaskGraphTaskTemplate
  exhaustedCriterionIds: readonly string[]
}>
export type RepairRepetitionBlock = Readonly<{ nodeIndex: number; criterionIndexes: readonly number[] }>
type CallState = { finished: boolean; current?: RepairRepetitionEvidence }
const MAX_DEPTH = 20, MAX_ENTRIES = 4096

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

/** Shared bounded own-data canonicalizer for retry fingerprints and their proposal binding. */
export function canonicalTaskGraphRepairRetryValue(value: unknown): string | undefined {
  return canonical(value)
}

function validText(value: unknown, maximum = 256): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum && value.trim() === value
}

/** Makes private evidence only from the exact validated one-node repair facts. */
export function createRepairRepetitionEvidence(input: FingerprintInput): RepairRepetitionEvidence | undefined {
  try {
    const { proposal, scope, proposalNode: node, target, rootTarget, currentInputCheckpoint: checkpoint } = input
    const proposalSnapshot = canonicalTaskGraphRepairRetryValue(proposal)
    const exhausted = input.exhaustedCriterionIds
    const criterionIds = node.repairOf?.criterionIds
    const criterionIndexes = Array.isArray(criterionIds) && Array.isArray(exhausted)
      ? criterionIds.flatMap((id, index) => exhausted.includes(id) ? [index] : []) : []
    const expectedBlocksCanonical = canonicalTaskGraphRepairRetryValue([{ nodeIndex: 0, criterionIndexes }])
    if (!validText(scope.userId) || !validText(scope.sessionId) || !validText(scope.turnId) || !validText(scope.rootTaskId)
      || !validText(scope.parentTaskId) || !validText(scope.stepId) || !validText(scope.turnLeaseOwner)
      || !validText(scope.parentLeaseOwner) || !Number.isSafeInteger(scope.turnLeaseVersion) || scope.turnLeaseVersion < 1
      || !Number.isSafeInteger(scope.parentAttemptCount) || scope.parentAttemptCount < 1
      || !Number.isSafeInteger(input.graphRevision) || input.graphRevision < 0 || input.expectedRevision !== input.graphRevision
      || !proposalSnapshot || proposal.expectedRevision !== input.expectedRevision || proposal.nodes.length !== 1
      || proposal.nodes[0] !== node || !criterionIds?.length || !criterionIndexes.length
      || criterionIndexes.length !== exhausted.length || new Set(exhausted).size !== exhausted.length
      || criterionIndexes.some(index => index >= criterionIds.length) || !expectedBlocksCanonical
      || !checkpoint || typeof checkpoint.inputThroughSequence !== "bigint" || checkpoint.inputThroughSequence < 0n
      || checkpoint.inputThroughSequence > (1n << 63n) - 1n || !node.repairOf || !node.verification
      || !target.verification || !rootTarget.verification
      || node.repairOf.graphRootTaskId !== scope.rootTaskId || node.repairOf.taskId !== target.taskId
      || node.repairOf.nodeKey !== target.key || !validText(target.key) || !validText(target.taskId)
      || !validText(rootTarget.key) || !validText(rootTarget.taskId) || !Array.isArray(node.dependsOn)
      || !Array.isArray(input.exhaustedCriterionIds) || !input.exhaustedCriterionIds.length
      || input.exhaustedCriterionIds.some(id => !node.repairOf!.criterionIds.includes(id))) return undefined
    const { key: _key, goal: _goal, successCriteria: _successCriteria, ...repair } = node
    const tuple = {
      version: 1,
      scope: { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId,
        parentTaskId: scope.parentTaskId, turnLeaseOwner: scope.turnLeaseOwner, turnLeaseVersion: scope.turnLeaseVersion,
        parentLeaseOwner: scope.parentLeaseOwner, parentAttemptCount: scope.parentAttemptCount },
      graphRevision: input.graphRevision, expectedRevision: input.expectedRevision,
      currentInputCheckpoint: checkpoint.inputThroughSequence.toString(),
      target: { key: target.key, taskId: target.taskId, templateId: target.templateId, dependsOn: target.dependsOn,
        verification: target.verification, ...(target.repairOf ? { repairOf: target.repairOf } : {}) },
      rootTarget: { key: rootTarget.key, taskId: rootTarget.taskId, templateId: rootTarget.templateId,
        dependsOn: rootTarget.dependsOn, verification: rootTarget.verification,
        ...(rootTarget.repairOf ? { repairOf: rootTarget.repairOf } : {}) },
      repair, template: { role: input.template.role, taskType: input.template.taskType, allowedActions: input.template.allowedActions,
        ...(input.template.constraints === undefined ? {} : { constraints: input.template.constraints }),
        ...(input.template.context === undefined ? {} : { context: input.template.context }),
        ...(input.template.expectedOutputSchema === undefined ? {} : { expectedOutputSchema: input.template.expectedOutputSchema }),
        ...(input.template.maxAttempts === undefined ? {} : { maxAttempts: input.template.maxAttempts }) },
      requestedCriterionIds: node.repairOf.criterionIds, exhaustedCriterionIds: input.exhaustedCriterionIds,
    }
    const encoded = canonicalTaskGraphRepairRetryValue(tuple)
    if (!encoded || Buffer.byteLength(encoded, "utf8") > TASK_GRAPH_LIMITS.maxSnapshotBytes) return undefined
    const evidence = Object.freeze({ fingerprint: createHash("sha256").update(`repair-repetition:v1\0${encoded}`).digest("hex"), stepId: scope.stepId })
    repetitionEvidenceBindings.set(evidence, { proposal, proposalNode: node, proposalSnapshot,
      expectedRevision: input.expectedRevision, expectedBlocksCanonical, evidence })
    return evidence
  } catch { return undefined }
}

/** Transfers a trusted fingerprint once into the existing error's private binding. */
type RepetitionEvidenceBinding = Readonly<{
  proposal: TaskGraphProposal; proposalNode: TaskGraphNodeProposal; proposalSnapshot: string; expectedRevision: number
  expectedBlocksCanonical: string; evidence: RepairRepetitionEvidence
}>
const repetitionEvidenceBindings = new WeakMap<object, RepetitionEvidenceBinding>()

/** Consumes a proof only for its exact proposal object and exact exhausted positions. */
export function consumeRepairRepetitionEvidence(
  value: unknown, proposal: TaskGraphProposal, blocks: readonly RepairRepetitionBlock[],
): RepairRepetitionEvidence | undefined {
  if (!value || typeof value !== "object") return undefined
  const binding = repetitionEvidenceBindings.get(value)
  if (!binding) return undefined
  repetitionEvidenceBindings.delete(value)
  try {
    const proposalSnapshot = canonicalTaskGraphRepairRetryValue(proposal)
    if (!proposalSnapshot || proposalSnapshot !== binding.proposalSnapshot || binding.proposal !== proposal
      || proposal.expectedRevision !== binding.expectedRevision || !Array.isArray(proposal.nodes)
      || proposal.nodes.length !== 1 || proposal.nodes[0] !== binding.proposalNode
      || canonicalTaskGraphRepairRetryValue(blocks) !== binding.expectedBlocksCanonical) return undefined
    return binding.evidence
  } catch { return undefined }
}

/** Tracks only consecutive, non-overlapping denials inside one live planning tool. */
export function createRepairRepetitionTracker(): RepairRepetitionTracker {
  let previous: RepairRepetitionEvidence | undefined, active = 0, overlapping = false
  const calls = new WeakMap<RepairRepetitionObserver, CallState>()
  function begin(): RepairRepetitionObserver {
    const prior = active === 0 && !overlapping ? previous : undefined
    if (active > 0) { overlapping = true; previous = undefined } else previous = undefined
    active += 1
    const state: CallState = { finished: false }
    let observed = false
    const observer: RepairRepetitionObserver = evidence => {
      if (observed || state.finished) return false
      observed = true
      if (overlapping || active !== 1 || !/^[a-f0-9]{64}$/.test(evidence.fingerprint)
        || !validText(evidence.stepId)) return false
      state.current = Object.freeze({ fingerprint: evidence.fingerprint, stepId: evidence.stepId })
      return Boolean(prior && prior.fingerprint === evidence.fingerprint && prior.stepId !== evidence.stepId)
    }
    calls.set(observer, state)
    return observer
  }
  function finish(observer: RepairRepetitionObserver): void {
    const state = calls.get(observer)
    if (!state || state.finished) return
    state.finished = true
    calls.delete(observer)
    active = Math.max(0, active - 1)
    if (active > 0) { overlapping = true; previous = undefined; return }
    if (overlapping) { overlapping = false; previous = undefined; return }
    previous = state.current
  }
  return Object.freeze({ begin, finish })
}
