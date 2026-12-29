import { redactSensitiveText } from "@jobcopilot/shared"
import { deriveTaskGraphReadModel, TASK_GRAPH_LIMITS } from "../planning/task-graph.js"
import { parseTaskGraphRepairReceipt, parseTaskGraphVerificationReport, taskGraphVerificationReportMatchesStatus,
  type TaskGraphCurrentNode, type TaskGraphCurrentState, type TaskGraphReadScope } from "./task-graph-command-port.js"
import { classifyTaskGraphStructuredOutputFailure } from "./task-graph-structured-failure-category.js"
import { taskGraphNativeCurrentView } from "./task-graph-native-result.js"
import { taskGraphNativeNodeView } from "./task-graph-native-state.js"
import { attachTaskGraphResultApplicability } from "./task-graph-repair-applicability.js"
import { projectTaskGraphResult, taskGraphResultProjectionBytes, taskGraphResultProjectionItemCount,
  TASK_GRAPH_RESULT_PROJECTION_ITEMS_TOTAL, TASK_GRAPH_RESULT_PROJECTION_TOTAL_BYTE_LIMIT } from "./task-graph-result-projection.js"
import type { GraphTaskRow, LoadedGraph } from "./task-graph-pg-state.js"
import type { StoredTaskGraphNode } from "./task-graph-snapshot.js"
import { projectTaskGraphDiscoveryAttemptHealth, projectTaskGraphDiscoveryAttemptQueryFootprint,
  type TaskGraphDiscoveryTurnEligibility } from "./task-graph-discovery-attempt-health.js"
import { parseDiscoveryAttemptSidecar } from "./child-discovery-attempt.js"
import { parseDiscoveryQueryFootprint, type DiscoveryQueryFootprint } from "./child-discovery-query-footprint.js"
import { isOrdinaryGenericScout } from "./task-graph-discovery-recovery-page.js"
import { SCHEDULED_AUDIT_TEMPLATE_ID } from "./scheduled-audit-contract.js"
import { SCHEDULED_GATE_TEMPLATE_ID } from "./scheduled-gate-contract.js"
import { isScheduledTaskGraphSpecializedEnvelope } from "./task-graph-pg-specialized-envelope.js"
import { parseObjectiveTailorGraph, type ObjectiveTailorGraph } from "@jobcopilot/agent-protocol"
import { bindTaskGraphTerminalFailureCueProjection, parseTaskGraphTerminalFailureCue } from "./task-graph-terminal-failure-cue.js"

export function currentTaskGraph(loaded: LoadedGraph, scope?: TaskGraphReadScope): TaskGraphCurrentState {
  if (!loaded.state || !loaded.snapshot) return { revision: 0, nodes: [] }
  const read = deriveTaskGraphReadModel(loaded.state)
  const taskByKey = new Map(loaded.snapshot.nodes.map(node => [node.key, loaded.tasks.get(node.taskId)!] as const))
  let projectionBytes = 0
  let projectionItems = 0
  let hasOrdinaryQueryFootprint = false
  const turn = loaded.discoveryTurnEligibility ?? "unknown"
  const nodes: TaskGraphCurrentNode[] = read.map(node => {
    const task = taskByKey.get(node.key)!
    const stored = loaded.snapshot!.nodes.find(candidate => candidate.key === node.key)!
    const unavailable = loaded.state?.unavailableResultNodeKeys?.has(node.key)
    const verification = stored.verificationDisposition === "typed" ? stored.verification : undefined,
      verificationCriterionIds = verification?.criteria.map(criterion => criterion.id), taskResult = parseObject(task.result)
    const hasReport = Boolean(taskResult && Object.hasOwn(taskResult, "taskGraphVerificationReport")), verificationReport = verificationCriterionIds
      ? parseTaskGraphVerificationReport(taskResult?.taskGraphVerificationReport, verificationCriterionIds) : undefined
    const specializedEnvelope = isScheduledTaskGraphSpecializedEnvelope({ snapshot: loaded.snapshot, tasks: loaded.tasks, node: stored, task })
    const gateEnvelope = specializedEnvelope === "gate"
    if (stored.templateId === SCHEDULED_GATE_TEMPLATE_ID && (task.status === "waiting_for_user" || task.status === "completed") && !gateEnvelope) {
      throw new Error("task_graph_verification_report_invalid")
    }
    if (stored.templateId === SCHEDULED_AUDIT_TEMPLATE_ID && task.status === "completed" && specializedEnvelope !== "audit") {
      throw new Error("task_graph_verification_report_invalid")
    }
    const repairOf = stored.repairOf?.graphRootTaskId === loaded.rootTaskId ? stored.repairOf : undefined
    const hasReceipt = Boolean(taskResult && Object.hasOwn(taskResult, "taskGraphRepairReceipt"))
    const repairReceipt = parseTaskGraphRepairReceipt(taskResult?.taskGraphRepairReceipt, {
      repairOf, repairNodeKey: stored.key, repairTaskId: stored.taskId, report: verificationReport,
    })
    if (hasReport && specializedEnvelope === null && (!verificationReport || !taskGraphVerificationReportMatchesStatus(verificationReport, task.status)
      || verificationReport.reasonCode === "repair_target_unresolved" && !repairOf)
      || stored.verificationDisposition === "typed" && (task.status === "completed" || task.status === "failed") && !verificationReport
      || hasReceipt && !repairReceipt
      || stored.repairOf && task.status === "completed" && verificationReport?.status === "passed" && !repairReceipt) throw new Error("task_graph_verification_report_invalid")
    const ordinaryGenericScout = isOrdinaryGenericScout(stored, task)
    const structuredOutputFailureCategory = classifyTaskGraphStructuredOutputFailure({ snapshotNode: stored, task, verificationReport, hasRepairReceipt: Boolean(repairReceipt) })
    const discoveryAttemptHealth = unavailable ? undefined : projectTaskGraphDiscoveryAttemptHealth(stored, task, taskResult)
    const attemptProperty = dataProperty(taskResult, "discoveryAttempt")
    const ordinaryDiscoveryAttemptValidated = Boolean(discoveryAttemptHealth && ordinaryGenericScout && attemptProperty.present
      && validDiscoveryAttemptFootprint(attemptProperty.value))
    const repairDiscoveryAttemptValidated = Boolean(repairOf && repairReceipt && task.status === "completed"
      && verificationReport?.status === "passed" && isRegisteredScoutRepair(stored, task)
      && attemptProperty.present && parseDiscoveryAttemptSidecar(attemptProperty.value, task.attemptCount ?? NaN)
      && validDiscoveryAttemptFootprint(attemptProperty.value))
    const discoveryAttemptValidated = ordinaryDiscoveryAttemptValidated || repairDiscoveryAttemptValidated
    let discoveryQueryFootprint: DiscoveryQueryFootprint | undefined
    if (!unavailable) {
      try { discoveryQueryFootprint = projectTaskGraphDiscoveryAttemptQueryFootprint(stored, task, task.result, turn) } catch { discoveryQueryFootprint = undefined }
    }
    if (discoveryQueryFootprint) hasOrdinaryQueryFootprint = true
    const projectionSource = unavailable ? null : taskGraphProjectionSource(task.result, taskResult, Boolean(verificationReport), Boolean(repairReceipt),
      discoveryAttemptValidated)
    const proposedProjection = projectTaskGraphResult(task.role, task.status, projectionSource)
    const bytes = taskGraphResultProjectionBytes(proposedProjection)
    const items = taskGraphResultProjectionItemCount(proposedProjection)
    const projectionFits = projectionBytes + bytes <= TASK_GRAPH_RESULT_PROJECTION_TOTAL_BYTE_LIMIT
      && projectionItems + items <= TASK_GRAPH_RESULT_PROJECTION_ITEMS_TOTAL
    const resultProjection = projectionFits ? proposedProjection : projectTaskGraphResult("", "", null)
    if (projectionFits) {
      projectionBytes += bytes
      projectionItems += items
    }
    const setupCue = unavailable ? undefined : currentSetupFailureCue({ loaded, scope, stored, task, taskResult, verificationReport, specializedEnvelope })
    const currentNode: TaskGraphCurrentNode = {
      key: node.key, templateId: node.templateId, goal: node.goal, successCriteria: node.successCriteria,
      dependsOn: node.dependsOn, taskId: stored.taskId,
      status: task.status, readiness: node.readiness, resultSummary: unavailable ? null : resultSummary(task.result),
      resultProjection, ...(discoveryAttemptHealth ? { discoveryAttemptHealth } : {}),
      ...(discoveryQueryFootprint ? { discoveryQueryFootprint } : {}),
      ...(verification ? { verification } : {}), ...(verificationCriterionIds ? { verificationCriterionIds } : {}),
      ...(!unavailable && verificationReport ? { verificationReport } : {}),
      ...(repairOf ? { repairOf } : {}), ...(!unavailable && repairReceipt ? { repairReceipt } : {}),
      ...(stored.nativeDelegation ? unavailable ? { native: taskGraphNativeNodeView(stored.nativeDelegation) }
        : taskGraphNativeCurrentView(stored.nativeDelegation, task) : {}),
      failureReason: unavailable ? null : safeText(task.failureReason, 500),
      ...(setupCue ? { executionFailureCategory: setupCue.category } : {}),
      ...(!unavailable && structuredOutputFailureCategory ? { structuredOutputFailureCategory } : {}),
    }
    if (setupCue) bindTaskGraphTerminalFailureCueProjection(currentNode, setupCue)
    return currentNode
  })
  attachTaskGraphResultApplicability(nodes, loaded)
  const objectiveTailor = objectiveTailorCurrentMarker(loaded, read)
  const activeChildDeadlines = currentActiveChildDeadlines(loaded)
  return { revision: loaded.state.revision, nodes, ...(objectiveTailor ? { objectiveTailor } : {}),
    ...(activeChildDeadlines ? { activeChildDeadlines } : {}),
    ...(objectiveTailor || hasOrdinaryQueryFootprint ? { discoveryTurnEligibility: "ordinary" } : {}) }
}

function objectiveTailorCurrentMarker(loaded: LoadedGraph, read: readonly ReturnType<typeof deriveTaskGraphReadModel>[number][]): ObjectiveTailorGraph | undefined {
  const snapshot = loaded.snapshot!, state = loaded.state!, snapshotHas = Object.hasOwn(snapshot, "objectiveTailor"), stateHas = Object.hasOwn(state, "objectiveTailor")
  if (!snapshotHas && !stateHas) return undefined
  if (!snapshotHas || !stateHas || loaded.discoveryTurnEligibility !== "ordinary" || !loaded.item
    || loaded.item.revision !== state.revision || read.length !== snapshot.nodes.length) {
    throw new Error("task_graph_objective_tailor_current_invalid")
  }
  if (snapshot.nodes.some((node, index) => {
    const current = read[index]
    return !current || node.key !== current.key || node.templateId !== current.templateId || node.taskId !== current.taskId
      || node.goal !== current.goal || JSON.stringify(node.successCriteria) !== JSON.stringify(current.successCriteria)
      || JSON.stringify(node.dependsOn) !== JSON.stringify(current.dependsOn)
      || JSON.stringify(node.verification) !== JSON.stringify(current.verification)
  })) throw new Error("task_graph_objective_tailor_current_invalid")
  const marker = parseObjectiveTailorGraph(snapshot.objectiveTailor, snapshot.nodes)
  const stateMarker = parseObjectiveTailorGraph(state.objectiveTailor, state.nodes)
  const projection = parseObjectiveTailorGraph(snapshot.objectiveTailor, read.map((node, index) => ({ ...node,
    verificationDisposition: snapshot.nodes[index]?.verificationDisposition })))
  if (!marker || !stateMarker || !projection || JSON.stringify(marker) !== JSON.stringify(stateMarker)
    || JSON.stringify(marker) !== JSON.stringify(projection)) throw new Error("task_graph_objective_tailor_current_invalid")
  const expected = { scout: ["scout", "job_discovery"], analyst: ["analyst", "job_analysis"],
    cover_letter_writer: ["writer", "cover_letter_draft"], cover_letter_reviewer: ["reviewer", "cover_letter_review"] } as const
  for (const node of snapshot.nodes) {
    const task = loaded.tasks.get(node.taskId), binding = expected[node.templateId as keyof typeof expected]
    if (!task || task.id !== node.taskId || !binding || task.role !== binding[0] || task.taskType !== binding[1]) {
      throw new Error("task_graph_objective_tailor_current_invalid")
    }
  }
  return marker
}

function currentSetupFailureCue(input: {
  loaded: LoadedGraph; scope?: TaskGraphReadScope; stored: StoredTaskGraphNode; task: GraphTaskRow
  taskResult: Record<string, unknown> | null; verificationReport: ReturnType<typeof parseTaskGraphVerificationReport>; specializedEnvelope: unknown
}) {
  const { loaded, scope, stored, task, taskResult, verificationReport } = input
  const template = stored.templateId
  if (!scope || scope.parentTaskId !== scope.rootTaskId || scope.rootTaskId !== loaded.rootTaskId
    || loaded.discoveryTurnEligibility !== "ordinary" || input.specializedEnvelope !== null
    || (template !== "scout" && template !== "analyst") || task.role !== template
    || task.taskType !== (template === "scout" ? "job_discovery" : "job_analysis")
    || task.status !== "failed" || task.failureReason !== "task_graph_verification_unverified"
    || stored.verificationDisposition !== "typed" || stored.verification?.role !== template
    || stored.repairOf !== undefined || stored.nativeDelegation !== undefined) return undefined
  const ids = stored.verification.criteria.map(criterion => criterion.id), report = verificationReport
  if (report?.status !== "unverified" || report.reasonCode !== "result_invalid" || report.evidenceDigest !== null
    || report.resultDigest !== null || report.criteria.length !== ids.length
    || report.criteria.some((criterion, index) => criterion.criterionId !== ids[index]
      || criterion.status !== "unverified" || criterion.reasonCode !== "result_invalid")) return undefined
  const marker = dataProperty(taskResult, "taskGraphTerminalFailureCue")
  if (!marker.present || !validPositiveAttempt(task.attemptCount)) return undefined
  return parseTaskGraphTerminalFailureCue(marker.value, {
    userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId,
    nodeKey: stored.key, taskId: stored.taskId, attemptCount: task.attemptCount,
  })
}
function validPositiveAttempt(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) > 0 }

const ACTIVE_CHILD_STATUSES = new Set(["queued", "running", "retrying", "waiting", "waiting_for_user"])
function strictUtcMilliseconds(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return null
  const instant = Date.parse(value)
  return Number.isFinite(instant) && new Date(instant).toISOString() === value ? instant : null
}
function currentActiveChildDeadlines(loaded: LoadedGraph): NonNullable<TaskGraphCurrentState["activeChildDeadlines"]> | undefined {
  let observedAt: string | undefined, observedInstant: number | null = null
  const entries: Array<{ nodeKey: string; deadlineAt: string }> = []
  for (const node of loaded.snapshot!.nodes) {
    const task = loaded.tasks.get(node.taskId)
    if (!task || !ACTIVE_CHILD_STATUSES.has(task.status)) continue
    const currentObservedAt = task.deadlineObservedAt
    if (typeof currentObservedAt !== "string") continue
    const instant = strictUtcMilliseconds(currentObservedAt)
    if (instant === null || observedAt !== undefined && observedAt !== currentObservedAt) return undefined
    observedAt = currentObservedAt
    observedInstant = instant
    const deadlineAt = task.absoluteDeadlineAt
    const deadlineInstant = strictUtcMilliseconds(deadlineAt)
    if (deadlineInstant !== null && deadlineInstant > instant) entries.push({ nodeKey: node.key, deadlineAt: deadlineAt as string })
  }
  if (!observedAt || observedInstant === null || entries.length === 0 || entries.length > TASK_GRAPH_LIMITS.maxPersistedNodes) return undefined
  return { revision: loaded.state!.revision, observedAt, entries }

}

function taskGraphProjectionSource(
  original: unknown,
  result: Record<string, unknown> | null,
  hasValidatedReport: boolean,
  hasValidatedReceipt: boolean,
  hasValidatedDiscoveryAttempt: boolean,
): unknown {
  if (!result || (!hasValidatedReport && !hasValidatedReceipt && !hasValidatedDiscoveryAttempt)) return original
  const copy = Object.create(Object.getPrototypeOf(result)) as Record<PropertyKey, unknown>
  for (const key of Reflect.ownKeys(result)) {
    if ((hasValidatedReport && key === "taskGraphVerificationReport") || (hasValidatedReceipt && key === "taskGraphRepairReceipt")
      || (hasValidatedDiscoveryAttempt && key === "discoveryAttempt")) continue
    Object.defineProperty(copy, key, Object.getOwnPropertyDescriptor(result, key)!)
  }
  return copy
}

function validDiscoveryAttemptFootprint(value: unknown): boolean {
  const sidecar = dataProperty(value, "queryFootprint")
  return !sidecar.present || Boolean(parseDiscoveryQueryFootprint(sidecar.value))
}
function isRegisteredScoutRepair(node: StoredTaskGraphNode, task: GraphTaskRow): boolean {
  if (!node.repairOf) return false
  // Reuse the canonical registered-Scout identity check; the caller separately validates repairOf/report/receipt.
  return isOrdinaryGenericScout({ ...node, repairOf: undefined }, task)
}
function dataProperty(value: unknown, key: string): { present: boolean; value?: unknown } {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return { present: false }
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return descriptor ? { present: true, ...(descriptor.enumerable && "value" in descriptor ? { value: descriptor.value } : {}) } : { present: false }
  } catch { return { present: true } }
}
function resultSummary(value: unknown): string | null {
  const row = parseObject(value)
  return row && typeof row.summary === "string" ? safeText(row.summary, 500) : value === null ? null : "Result stored; details are available through the scoped wait observation."
}
function safeText(value: string | null, limit: number): string | null {
  if (value === null) return null
  const safe = redactSensitiveText(value).replace(/[\u0000-\u001f\u007f]/g, " ").trim()
  let output = ""
  for (const character of safe) {
    if (Buffer.byteLength(output + character, "utf8") > limit) break
    output += character
  }
  return output || null
}
function parseObject(value: unknown): Record<string, unknown> | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return null } })() : value
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
}
