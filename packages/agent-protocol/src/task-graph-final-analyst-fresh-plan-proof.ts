import { parsePersistedTaskGraphNode, validTaskGraphResultEnvelopeKeys } from "./plan-ledger-task-graph-metadata.js"
import { remapTaskGraphVerificationCheckSelectors } from "./task-graph-verification-selector-remap.js"
import type { TaskGraphFinalAnalystReplacementPositions } from "./task-graph-final-analyst-replacement-proof.js"

export const TASK_GRAPH_FINAL_ANALYST_FRESH_PLAN_STORAGE_SCHEMA = "agent-harness.v2.task-graph-sources.v6" as const
export type TaskGraphFinalAnalystScoutRemap = Readonly<{ originalNodeIndex: number; freshNodeIndex: number }>
export type TaskGraphFinalAnalystFreshPlanProofPositions = TaskGraphFinalAnalystReplacementPositions & Readonly<{
  scoutRemap: readonly TaskGraphFinalAnalystScoutRemap[]
  admissionDigest: string
}>
type Row = Record<string, unknown>
type DigestCanonicalJson = (canonicalJson: string) => string | null
const HEX = /^[a-f0-9]{64}$/
const MAX_NODES = 11

/** Compares complete typed contracts after an authored-order, one-to-one Scout selector remap. */
export function sameTaskGraphFinalAnalystFreshPlanContracts(originalValue: unknown, freshValue: unknown,
  originalScoutValues: readonly unknown[], freshScoutValues: readonly unknown[]): boolean {
  try {
    const original = record(originalValue), fresh = record(freshValue)
    if (!original || !fresh || !analyst(original) || !analyst(fresh) || !parsePersistedTaskGraphNode(original)
      || !parsePersistedTaskGraphNode(fresh) || !denseNodes(originalScoutValues) || !denseNodes(freshScoutValues)
      || originalScoutValues.length !== freshScoutValues.length) return false
    const oldKeys: string[] = [], freshKeys: string[] = [], mapping = new Map<string, string>()
    for (let index = 0; index < originalScoutValues.length; index += 1) {
      const oldScout = record(originalScoutValues[index]), newScout = record(freshScoutValues[index])
      if (!oldScout || !newScout || !scout(oldScout) || !scout(newScout) || !parsePersistedTaskGraphNode(oldScout)
        || !parsePersistedTaskGraphNode(newScout) || !same(oldScout.verification, newScout.verification)) return false
      oldKeys.push(String(oldScout.key)); freshKeys.push(String(newScout.key)); mapping.set(String(oldScout.key), String(newScout.key))
    }
    return new Set(oldKeys).size === oldKeys.length && new Set(freshKeys).size === freshKeys.length
      && same(original.dependsOn, oldKeys) && same(fresh.dependsOn, freshKeys)
      && same(remapContract(original.verification, mapping), fresh.verification)
  } catch { return false }
}

/** Parses the closed private sidecar once for both the Worker writer and Web reader. */
export function parseTaskGraphFinalAnalystFreshPlanProofPositions(value: unknown): TaskGraphFinalAnalystFreshPlanProofPositions | null {
  const row = record(value), remap = row?.scoutRemap
  if (!row || !exact(row, "admissionDigest,originalNodeIndex,repairNodeIndex,replacementNodeIndex,scoutRemap")
    || !positions(row) || typeof row.admissionDigest !== "string" || !HEX.test(row.admissionDigest) || !denseRemap(remap)) return null
  return { originalNodeIndex: row.originalNodeIndex as number, repairNodeIndex: row.repairNodeIndex as number,
    replacementNodeIndex: row.replacementNodeIndex as number, admissionDigest: row.admissionDigest as string,
    scoutRemap: remap.map(pair => ({ originalNodeIndex: pair.originalNodeIndex, freshNodeIndex: pair.freshNodeIndex })) }
}

/** Reconstructs V6 facts from current graph rows and exact task/report bindings. */
export function taskGraphFinalAnalystFreshPlanFactsInput(rootTaskId: string, graph: unknown, taskRows: readonly unknown[],
  positionsValue: unknown, digestCanonicalJson: DigestCanonicalJson): string | null {
  try {
    const positions = parseTaskGraphFinalAnalystFreshPlanProofPositions(positionsValue), snapshot = record(graph)
    if (!positions || !snapshot || !id(rootTaskId) || !Array.isArray(snapshot.nodes) || snapshot.nodes.length > MAX_NODES
      || !denseArray(snapshot.nodes) || !Array.isArray(taskRows) || taskRows.length > MAX_NODES + 1
      || typeof digestCanonicalJson !== "function") return null
    const nodes = snapshot.nodes.map(record), { originalNodeIndex: oi, repairNodeIndex: ri, replacementNodeIndex: fi, scoutRemap } = positions
    const original = nodes[oi], repair = nodes[ri], replacement = nodes[fi]
    if (!original || !repair || !replacement || !analyst(original) || !analyst(repair) || !analyst(replacement)
      || Object.hasOwn(original, "repairOf") || Object.hasOwn(replacement, "repairOf")
      || !Array.isArray(original.dependsOn) || !Array.isArray(repair.dependsOn) || !Array.isArray(replacement.dependsOn)
      || canonical(original.dependsOn) !== canonical(repair.dependsOn)) return null
    const relation = record(repair.repairOf)
    if (!relation || relation.graphRootTaskId !== rootTaskId || relation.nodeKey !== original.key || relation.taskId !== original.taskId
      || !repairContract(original, repair, relation)) return null
    const originalScouts: Row[] = [], freshScouts: Row[] = []
    for (let index = 0; index < scoutRemap.length; index += 1) {
      const pair = scoutRemap[index]!, oldScout = nodes[pair.originalNodeIndex], freshScout = nodes[pair.freshNodeIndex]
      if (!oldScout || !freshScout || !scout(oldScout) || !scout(freshScout)
        || oldScout.key !== original.dependsOn[index] || freshScout.key !== replacement.dependsOn[index]
        || !same(oldScout.verification, freshScout.verification) || pair.originalNodeIndex >= oi || pair.freshNodeIndex <= ri || pair.freshNodeIndex >= fi) return null
      originalScouts.push(oldScout); freshScouts.push(freshScout)
    }
    if (original.dependsOn.length !== scoutRemap.length || replacement.dependsOn.length !== scoutRemap.length
      || !sameTaskGraphFinalAnalystFreshPlanContracts(original, replacement, originalScouts, freshScouts)
      || !uniqueFreshAnalyst(nodes, fi, replacement)
      || nodes.some((node, index) => ![oi, ri].includes(index) && referencesHistory(node, original, repair))) return null
    const selected = [original, repair, replacement, ...originalScouts, ...freshScouts]
    if (selected.some(node => !parsePersistedTaskGraphNode(node))) return null
    const tasks = new Map<string, Row>()
    for (const raw of taskRows) {
      const task = record(raw)
      if (!task || !id(task.id) || tasks.has(task.id)) return null
      tasks.set(task.id, task)
    }
    const facts = selected.map((node, index) => taskFacts(node, index, original, repair, replacement, relation, nodes, tasks, digestCanonicalJson))
    if (facts.some(item => !item) || new Set(selected.map(node => node.taskId)).size !== selected.length) return null
    const body = canonical({ positions, nodes: selected, tasks: facts })
    return body.length <= 128 * 1024 ? `taskGraphFinalAnalystFreshPlanFacts:v1\0${body}` : null
  } catch { return null }
}

export function taskGraphFinalAnalystFreshPlanProofInput(input: Readonly<{
  finalItemId: string; graphRevision: number; rootTaskId: string; userId: string; sessionId: string; turnId: string
  positions: TaskGraphFinalAnalystFreshPlanProofPositions; factsDigest: string
}>): string | null {
  try {
    const positions = parseTaskGraphFinalAnalystFreshPlanProofPositions(input.positions)
    if (![input.finalItemId, input.rootTaskId, input.userId, input.sessionId, input.turnId].every(id)
      || !Number.isSafeInteger(input.graphRevision) || input.graphRevision < 1 || !positions || !HEX.test(input.factsDigest)) return null
    return `taskGraphFinalAnalystFreshPlanProof:v1\0${canonical({ ...input, positions })}`
  } catch { return null }
}

function taskFacts(node: Row, index: number, original: Row, repair: Row, replacement: Row, relation: Row, nodes: readonly (Row | null)[],
  tasks: ReadonlyMap<string, Row>, digest: DigestCanonicalJson): Row | null {
  const task = tasks.get(String(node.taskId)), result = task && record(task.result), report = result && record(result.taskGraphVerificationReport)
  const role = index < 3 ? "analyst" : "scout", failed = index === 0
  if (!task || !result || !report || !id(node.key) || !id(node.taskId) || !Number.isSafeInteger(task.attemptCount) || Number(task.attemptCount) < 1
    || task.role !== role || task.taskType !== (role === "analyst" ? "job_analysis" : "job_discovery")
    || task.status !== (failed ? "failed" : "completed") || task.failureReason !== (failed ? "task_graph_verification_failed" : null)
    || result.status !== "completed" || !validTaskGraphResultEnvelopeKeys(result)) return null
  const deps = index === 0 ? original.dependsOn as unknown[] : index === 1 ? repair.dependsOn as unknown[]
    : index === 2 ? replacement.dependsOn as unknown[] : []
  if (failed ? !failedReport(report, original.verification, relation) : !passedReport(report, node.verification)) return null
  if (!(index === 0 && failed && report.status === "failed" && report.dependencyBindings === undefined)
    && !bindings(report, deps, nodes, tasks, digest)) return null
  if (index === 1 ? !repairReceipt(result.taskGraphRepairReceipt, relation, repair, report)
    : Object.hasOwn(result, "taskGraphRepairReceipt")) return null
  return { id: task.id, attemptCount: task.attemptCount, status: task.status, failureReason: task.failureReason, result }
}

function bindings(report: Row, keys: readonly unknown[], nodes: readonly (Row | null)[], tasks: ReadonlyMap<string, Row>, digest: DigestCanonicalJson): boolean {
  const expected = [...keys].sort(), actual = report.dependencyBindings
  if (!expected.length) return actual === undefined
  if (!Array.isArray(actual) || actual.length !== expected.length) return false
  return actual.every((raw, index) => {
    const item = record(raw), matches = nodes.filter(node => node?.key === expected[index]), node = matches[0]
    const task = node && tasks.get(String(node.taskId)), result = task && record(task.result), evidence = result && record(result.taskGraphVerificationReport)
    return !!item && matches.length === 1 && !!node && !!task && !!result && !!evidence && exact(item,
      "attemptCount,evidenceDigest,nodeDigest,nodeKey,reportDigest,resultDigest,taskId")
      && item.nodeKey === node.key && item.taskId === node.taskId && item.attemptCount === task.attemptCount
      && item.resultDigest === evidence.resultDigest && item.evidenceDigest === evidence.evidenceDigest
      && HEX.test(String(item.nodeDigest)) && HEX.test(String(item.reportDigest))
      && digest(canonical(scoutNode(node))) === item.nodeDigest && digest(canonical(reportFacts(evidence))) === item.reportDigest
  })
}

function passedReport(report: Row, contractValue: unknown): boolean {
  const contract = record(contractValue), criteria = contract?.criteria
  return !!contract && Array.isArray(criteria) && report.status === "passed" && report.reasonCode === "criteria_met"
    && HEX.test(String(report.resultDigest)) && HEX.test(String(report.evidenceDigest)) && Array.isArray(report.criteria)
    && report.criteria.length === criteria.length && report.criteria.every((raw, index) => record(raw)?.criterionId === record(criteria[index])?.id
      && record(raw)?.status === "passed" && record(raw)?.reasonCode === "criteria_met")
}

function failedReport(report: Row, contractValue: unknown, relation: Row): boolean {
  const contract = record(contractValue), criteria = contract?.criteria, actual = report.criteria
  if (!contract || !Array.isArray(criteria) || !Array.isArray(actual) || report.status !== "failed" || report.reasonCode !== "criterion_not_met"
    || !HEX.test(String(report.resultDigest)) || !HEX.test(String(report.evidenceDigest)) || actual.length !== criteria.length) return false
  const failed = actual.filter(item => record(item)?.status === "failed")
  return failed.length === 1 && record(failed[0])?.criterionId === (Array.isArray(relation.criterionIds) ? relation.criterionIds[0] : null)
    && actual.every((raw, index) => record(raw)?.criterionId === record(criteria[index])?.id
    && (record(raw)?.status === "passed" && record(raw)?.reasonCode === "criteria_met"
      || record(raw)?.status === "failed" && record(raw)?.reasonCode === "criterion_not_met"))
}

function repairContract(original: Row, repair: Row, relation: Row): boolean {
  const old = record(original.verification), next = record(repair.verification), ids = relation.criterionIds
  const a = old?.criteria, b = next?.criteria
  if (!exact(relation, "criterionIds,graphRootTaskId,nodeKey,taskId") || !Array.isArray(ids) || ids.length !== 1
    || !Array.isArray(a) || !Array.isArray(b) || b.length !== 1) return false
  const missing = a.map(record).find(item => item?.id === ids[0])
  return !!missing && record(missing.check)?.kind === "findings_cover_each_scout_candidates_gte"
    && same(record(b[0])?.check, missing.check)
}

function repairReceipt(value: unknown, relation: Row, repair: Row, report: Row): boolean {
  const receipt = record(value), ids = relation.criterionIds
  return !!receipt && exact(receipt, "criterionIds,evidenceDigest,graphRootTaskId,repairNodeKey,repairTaskId,schemaVersion,targetNodeKey,targetTaskId,verifierVersion")
    && receipt.schemaVersion === "agent-harness.v2.task-graph-repair-receipt.v1" && receipt.verifierVersion === "agent-harness.v2.task-graph-verifier.v1"
    && receipt.graphRootTaskId === relation.graphRootTaskId && receipt.targetNodeKey === relation.nodeKey && receipt.targetTaskId === relation.taskId
    && receipt.repairNodeKey === repair.key && receipt.repairTaskId === repair.taskId && receipt.evidenceDigest === report.evidenceDigest
    && Array.isArray(ids) && Array.isArray(receipt.criterionIds) && same(receipt.criterionIds, ids)
}

function remapContract(value: unknown, mapping: ReadonlyMap<string, string>): unknown {
  const contract = record(value)
  return contract && Array.isArray(contract.criteria) ? { ...contract, criteria: contract.criteria.map(raw => {
    const criterion = record(raw)
    return criterion ? { ...criterion, check: remapTaskGraphVerificationCheckSelectors(criterion.check, mapping) } : null
  }) } : null
}

function referencesHistory(node: Row | null, original: Row, repair: Row): boolean {
  if (!node) return true
  const keys = [original.key, repair.key], taskIds = [original.taskId, repair.taskId], relation = record(node.repairOf)
  const source = record(record(node.nativeDelegation)?.source)
  return (Array.isArray(node.dependsOn) && node.dependsOn.some(key => keys.includes(key)))
    || Boolean(relation && keys.includes(relation.nodeKey)) || Boolean(source && taskIds.includes(source.taskId))
}

function uniqueFreshAnalyst(nodes: readonly (Row | null)[], index: number, replacement: Row): boolean {
  return nodes.filter((node, candidate) => candidate !== index && analyst(node) && !Object.hasOwn(node, "repairOf")
    && same(node.dependsOn, replacement.dependsOn) && same(node.verification, replacement.verification)).length === 0
}
function analyst(node: Row | null): node is Row { return node?.templateId === "analyst" && node.verificationDisposition === "typed" && record(node.verification)?.role === "analyst" }
function scout(node: Row | null): node is Row { return node?.templateId === "scout" && node.verificationDisposition === "typed" && record(node.verification)?.role === "scout" && !Object.hasOwn(node, "repairOf") }
function scoutNode(node: Row): Row { return { key: node.key, templateId: node.templateId, goal: node.goal, successCriteria: node.successCriteria,
  dependsOn: node.dependsOn, depth: Number(node.depth), taskId: node.taskId, verificationDisposition: "typed", verification: node.verification,
  ...(Object.hasOwn(node, "packageRefs") ? { packageRefs: node.packageRefs } : {}),
  ...(Object.hasOwn(node, "registeredScoutEnvelope") ? { registeredScoutEnvelope: node.registeredScoutEnvelope } : {}) } }
function reportFacts(report: Row): Row { return { verifierVersion: report.verifierVersion, status: report.status, reasonCode: report.reasonCode,
  criteria: Array.isArray(report.criteria) ? report.criteria.map(record).map(item => item && ({ criterionId: item.criterionId, status: item.status, reasonCode: item.reasonCode })) : [],
  evidenceDigest: report.evidenceDigest, resultDigest: report.resultDigest } }
function positions(value: Row): boolean { return [value.originalNodeIndex, value.repairNodeIndex, value.replacementNodeIndex].every(index => Number.isSafeInteger(index)
  && Number(index) >= 0 && Number(index) < MAX_NODES) && Number(value.originalNodeIndex) < Number(value.repairNodeIndex)
  && Number(value.repairNodeIndex) < Number(value.replacementNodeIndex) }
function denseRemap(value: unknown): value is readonly TaskGraphFinalAnalystScoutRemap[] {
  return Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype && value.length >= 2 && value.length <= 8
    && Reflect.ownKeys(value).length === value.length + 1 && denseArray(value) && value.every(row => record(row) && exact(row, "freshNodeIndex,originalNodeIndex")
      && Number.isSafeInteger(row.originalNodeIndex) && Number(row.originalNodeIndex) >= 0 && Number(row.originalNodeIndex) < MAX_NODES
      && Number.isSafeInteger(row.freshNodeIndex) && Number(row.freshNodeIndex) >= 0 && Number(row.freshNodeIndex) < MAX_NODES)
    && new Set(value.map(row => row.originalNodeIndex)).size === value.length && new Set(value.map(row => row.freshNodeIndex)).size === value.length
}
function denseNodes(value: readonly unknown[]): boolean { return Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype
  && value.length >= 2 && value.length <= 8 && denseArray(value) }
function id(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value) }
function record(value: unknown): Row | null {
  if (typeof value === "string") { try { return record(JSON.parse(value) as unknown) } catch { return null } }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value), keys = Reflect.ownKeys(value), descriptors = Object.getOwnPropertyDescriptors(value)
    return (prototype === Object.prototype || prototype === null) && keys.every(key => typeof key === "string"
      && !!descriptors[key as string] && "value" in descriptors[key as string] && descriptors[key as string]!.enumerable)
      ? value as Row : null
  } catch { return null }
}
function denseArray(value: readonly unknown[]): boolean { return Reflect.ownKeys(value).length === value.length + 1
  && Array.from({ length: value.length }, (_, index) => Object.hasOwn(value, index)).every(Boolean) }
function exact(value: object, keys: string): boolean { return Reflect.ownKeys(value).sort().join(",") === keys }
function same(left: unknown, right: unknown): boolean { return left !== undefined && right !== undefined && canonical(left) === canonical(right) }
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  const row = record(value)
  if (row) return `{${Object.keys(row).sort().map(key => `${JSON.stringify(key)}:${canonical(row[key])}`).join(",")}}`
  const text = JSON.stringify(value)
  if (text === undefined) throw new TypeError("task_graph_final_analyst_fresh_plan_json_invalid")
  return text
}
