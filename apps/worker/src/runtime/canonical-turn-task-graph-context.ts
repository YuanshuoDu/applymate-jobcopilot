import { Buffer } from "node:buffer"
import type { StepContextSnapshot } from "./context/step-context-builder.js"
import { type TaskGraphCurrentNode, type TaskGraphCommandPort, type TaskGraphCurrentState, type TaskGraphReadScope } from "./subagents/task-graph-command-port.js"
import { parseTaskGraphResultProjection, taskGraphResultProjectionBytes, taskGraphResultProjectionItems, UNAVAILABLE_PROJECTION } from "./canonical-turn-task-graph-node-projection.js"
import { parseTaskGraphCurrentVerificationMetadata, taskGraphCurrentVerificationMetadataBytes, validateTaskGraphCurrentVerificationGraph } from "./canonical-turn-task-graph-verification-context.js"
import type { TurnLease } from "./turns/lease.js"
import type { SubagentTaskRecord } from "./subagents/types.js"
import { readRootPlanCriteriaObservation } from "./subagents/root-plan-criteria.js"
import { carryTaskGraphRepairInputBoundary, projectCurrentTaskGraphObservations } from "./subagents/task-graph-repair-applicability.js"
import { nativeGraphNodeFields } from "./canonical-turn-native-graph-context.js"
import { retireStaleTaskGraphRepair } from "./turns/completion-recovery-context.js"
import { withTaskGraphCurrentPlanningObservation } from "./canonical-turn-task-graph-capacity.js"
import { classifyCurrentTaskGraphExecutionFailure } from "./subagents/task-graph-failure-category.js"
import { isBoundTaskGraphTerminalFailureCueProjection } from "./subagents/task-graph-terminal-failure-cue.js"
import { TASK_GRAPH_CHILD_DEADLINE_FAILURE_REASON } from "./subagents/task-graph-child-deadline.js"
import { hasTaskGraphVerificationUnverifiedFailureReason, projectTaskGraphStructuredFailureCategory, taskGraphStructuredFailureCategoryBytes } from "./subagents/task-graph-structured-failure-category.js"
import { parseTaskGraphCurrentDiscoveryAttemptHealth, parseTaskGraphCurrentDiscoveryQueryFootprint, type TaskGraphDiscoveryTurnEligibility } from "./subagents/task-graph-discovery-attempt-health.js"
import { withTaskGraphRootSourceIntent } from "./subagents/task-graph-source-intent-context.js"
import { carryAnalystCoverageCandidate } from "./context/task-graph-analyst-coverage-context.js"
import { taskGraphReviewConflictObservation } from "./context/task-graph-review-conflicts.js"
import { replaceTaskGraphChildDeadlineObservation } from "./context/task-graph-child-deadline-observation.js"
import { OBJECTIVE_TAILOR_CANDIDATE_CATALOG_SCHEMA, type ObjectiveTailorCandidateCatalog } from "./subagents/objective-tailor-candidate.js"
import { OBJECTIVE_TAILOR_GRAPH_MAX_NODES } from "@jobcopilot/agent-protocol"
import { projectObjectiveTailorWaveSourceIntent, projectObjectiveTailorWaveView } from "./canonical-turn-objective-tailor-wave-view.js"
const SELECTED_JOB_ROOT_TOOLS = new Set(["agent.plan", "agent.wait", "agent.list", "list_subagents", "agent.ask_user", "agent.reconcile"])

export function isSelectedJobRootTool(definition: unknown): boolean {
  const name = record(definition)?.name
  return typeof name === "string" && SELECTED_JOB_ROOT_TOOLS.has(name)
}
export function selectedJobToolAllowed(name: string): boolean { return SELECTED_JOB_ROOT_TOOLS.has(name) }
/** Restrict selected-job root context to coordination tools and the current graph observation. */
export function selectedJobSnapshot(snapshot: StepContextSnapshot): StepContextSnapshot {
  return {
    ...snapshot,
    toolObservations: snapshot.toolObservations.filter(observation => {
      const content = record(observation.content)
      const toolName = content?.toolName
      return (typeof toolName === "string" && SELECTED_JOB_ROOT_TOOLS.has(toolName))
        || (observation.id === "task-graph-current" && content?.kind === "task_graph_current")
    }),
  }
}

const OBSERVATION_ID = "task-graph-current"
export const OBJECTIVE_TAILOR_CANDIDATE_CATALOG_OBSERVATION_ID = "objective-tailor-candidate-catalog"
const MAX_NODES = 16
const MAX_TEXT = 160_000
const MAX_RESULT_PROJECTION_TOTAL_BYTES = 16 * 1024
const MAX_RESULT_PROJECTION_TOTAL_ITEMS = 24
const MAX_VERIFICATION_CONTEXT_BYTES = 32 * 1024
const STATUSES = new Set(["queued", "running", "retrying", "waiting", "waiting_for_user", "completed", "failed", "interrupted", "cancelled", "closed"])
const READINESS = new Set(["ready", "waiting_for_dependencies", "blocked_dependency", "active", "terminal"])

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}
function ownEnumerableDataValue(value: object, key: string): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return descriptor?.enumerable && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined
  } catch { return undefined }
}
function text(value: unknown, maxLength: number, path: string, clip = false): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("task_graph_current_state_invalid")
  if (value.length > maxLength && !clip) throw new Error(`task_graph_current_state_invalid:${path}`)
  return value.slice(0, maxLength)
}
function stringList(value: unknown, maxItems: number, maxLength: number, path: string): string[] {
  if (!Array.isArray(value) || value.length > maxItems) throw new Error(`task_graph_current_state_invalid:${path}`)
  return value.map((item, index) => text(item, maxLength, `${path}[${index}]`))
}
function node(value: unknown, turn: TaskGraphDiscoveryTurnEligibility): TaskGraphCurrentNode {
  const row = record(value)
  if (!row || typeof row.status !== "string" || !STATUSES.has(row.status) || typeof row.readiness !== "string" || !READINESS.has(row.readiness)) throw new Error("task_graph_current_state_invalid:node")
  const key = text(row.key, 128, "key"), taskId = text(row.taskId, 128, "taskId")
  const templateId = text(row.templateId, 128, "templateId")
  const verification = parseTaskGraphCurrentVerificationMetadata(row, templateId, key, taskId)
  if (!verification) throw new Error("task_graph_current_state_invalid:verification")
  const native = nativeGraphNodeFields(row)
  const discoveryAttemptHealth = parseTaskGraphCurrentDiscoveryAttemptHealth(row, { templateId, status: row.status, verification: verification.verification, repairOf: verification.repairOf, repairReceipt: verification.repairReceipt, native: Boolean(native.native), nativeResult: Boolean(native.nativeResult) })
  const discoveryQueryFootprint = parseTaskGraphCurrentDiscoveryQueryFootprint(row, { templateId, status: row.status, verification: verification.verification, repairOf: verification.repairOf, repairReceipt: verification.repairReceipt, native: Boolean(native.native), nativeResult: Boolean(native.nativeResult) }, turn)
  const failureReason = ownEnumerableDataValue(row, "failureReason")
  const resumeFailureReason = failureReason === "child_resume_unavailable" || failureReason === "child_resume_evidence_unavailable"
  const report = verification.verificationReport
  const contract = verification.verification
  const reportCriteria = report?.criteria
  const unverifiedResumeFailure = resumeFailureReason && contract !== undefined && report?.status === "unverified"
    && report.reasonCode === "result_invalid" && report.evidenceDigest === null && report.resultDigest === null
    && reportCriteria !== undefined && reportCriteria.length === contract.criteria.length
    && reportCriteria.every(item => item.status === "unverified" && item.reasonCode === "result_invalid")
    && (templateId === "scout" && contract.role === "scout" || templateId === "analyst" && contract.role === "analyst")
  const unverifiedDeadlineFailure = failureReason === TASK_GRAPH_CHILD_DEADLINE_FAILURE_REASON && report?.status === "unverified"
  const persistedSetupCue = isBoundTaskGraphTerminalFailureCueProjection(row, {
    taskId, status: row.status, category: ownEnumerableDataValue(row, "executionFailureCategory"),
  })
  const executionFailureCategory = persistedSetupCue ? "execution_setup_unavailable"
    : resumeFailureReason && !unverifiedResumeFailure ? undefined
    : classifyCurrentTaskGraphExecutionFailure(row, {
      hasVerifiedReport: Boolean(report) && !unverifiedResumeFailure && !unverifiedDeadlineFailure,
      isNative: Boolean(native.native || native.nativeResult),
    })
  const structuredOutputFailureCategory = verification.repairOf || verification.repairReceipt || native.native || native.nativeResult || !hasTaskGraphVerificationUnverifiedFailureReason(row) ? undefined
    : projectTaskGraphStructuredFailureCategory(row, { status: row.status, templateId, verification: verification.verification, verificationReport: verification.verificationReport })
  return {
    key, templateId,
    goal: text(row.goal, 1200, "goal", true), successCriteria: stringList(row.successCriteria, 8, 320, "successCriteria"),
    dependsOn: stringList(row.dependsOn, MAX_NODES, 128, "dependsOn"), taskId,
    status: row.status as TaskGraphCurrentNode["status"], readiness: row.readiness as TaskGraphCurrentNode["readiness"],
    resultSummary: null,
    resultProjection: parseTaskGraphResultProjection(row.resultProjection), ...(discoveryAttemptHealth ? { discoveryAttemptHealth } : {}),
    ...(discoveryQueryFootprint ? { discoveryQueryFootprint } : {}),
    ...verification, ...native, ...(executionFailureCategory ? { executionFailureCategory } : {}), ...(structuredOutputFailureCategory ? { structuredOutputFailureCategory } : {}),
    failureReason: null,
  }
}

/** Replace an old read with the server-fenced current graph, as untrusted model evidence. */
export function mergeTaskGraphCurrentObservation(snapshot: StepContextSnapshot, value: TaskGraphCurrentState & { sourceIntent?: unknown }): StepContextSnapshot {
  const state = record(value), wave = projectObjectiveTailorWaveView(value)
  if (!state || wave.status === "invalid" || !Number.isSafeInteger(state.revision) || Number(state.revision) < 0
    || !Array.isArray(state.nodes) || state.nodes.length > (wave.status === "valid" ? OBJECTIVE_TAILOR_GRAPH_MAX_NODES : MAX_NODES)) throw new Error("task_graph_current_state_invalid")
  const visibleCount = wave.status === "valid" ? wave.sourceNodeCount : state.nodes.length
  const rootSuccessCriteria = readRootPlanCriteriaObservation(state)
  let verificationBytes = 0
  let queryFootprintBytes = 0
  const turn: TaskGraphDiscoveryTurnEligibility = ownEnumerableDataValue(state, "discoveryTurnEligibility") === "ordinary" ? "ordinary" : "unknown"
  const nodes = state.nodes.map((value, index) => {
    const item = node(value, turn)
    if (index < visibleCount) {
      verificationBytes += taskGraphCurrentVerificationMetadataBytes(item) + Math.max(0, taskGraphStructuredFailureCategoryBytes(item.structuredOutputFailureCategory) - 1) + (item.discoveryAttemptHealth ? Buffer.byteLength(JSON.stringify(item.discoveryAttemptHealth), "utf8") : 0)
      if (item.discoveryQueryFootprint) queryFootprintBytes += Buffer.byteLength(JSON.stringify(item.discoveryQueryFootprint), "utf8")
    }
    if (verificationBytes > MAX_VERIFICATION_CONTEXT_BYTES) throw new Error("task_graph_current_verification_too_large")
    return item
  })
  let projectedBytes = 0
  let projectedItems = 0
  const prioritizedIndexes: number[] = []
  const ordinaryIndexes: number[] = []
  nodes.forEach((item, index) => {
    if (index >= visibleCount) return
    if (item.verificationReport?.status === "failed" || item.verificationReport?.status === "unverified") prioritizedIndexes.push(index)
    else ordinaryIndexes.push(index)
  })
  const projectedNodes = nodes.map((item, index) => index < visibleCount ? item : { ...item, resultProjection: UNAVAILABLE_PROJECTION })
  for (const index of [...prioritizedIndexes, ...ordinaryIndexes]) {
    const item = nodes[index]!
    const bytes = taskGraphResultProjectionBytes(item.resultProjection!)
    const count = taskGraphResultProjectionItems(item.resultProjection!)
    if (projectedBytes + bytes > MAX_RESULT_PROJECTION_TOTAL_BYTES || projectedItems + count > MAX_RESULT_PROJECTION_TOTAL_ITEMS) {
      projectedNodes[index] = { ...item, resultProjection: UNAVAILABLE_PROJECTION }
      continue
    }
    projectedBytes += bytes
    projectedItems += count
  }
  const allocatedNodes = projectedNodes
  const keys = new Set(allocatedNodes.map(item => item.key))
  if (keys.size !== allocatedNodes.length || !validateTaskGraphCurrentVerificationGraph(allocatedNodes)) throw new Error("task_graph_current_state_invalid:dependencies")
  const sourceNodes = allocatedNodes.slice(0, visibleCount)
  const contextNodes = verificationBytes + queryFootprintBytes <= MAX_VERIFICATION_CONTEXT_BYTES ? sourceNodes
    : sourceNodes.map(({ discoveryQueryFootprint: _omitted, ...item }) => item)
  let planningFacts: unknown
  try { planningFacts = Object.getOwnPropertyDescriptor(state, "planningFacts")?.value } catch { planningFacts = undefined }
  let baseContent: Record<string, unknown> & Readonly<{ nodes: readonly TaskGraphCurrentNode[] }> = withTaskGraphCurrentPlanningObservation({
    kind: "task_graph_current", revision: Number(state.revision),
    ...(rootSuccessCriteria?.length ? { rootSuccessCriteria } : {}), ...taskGraphReviewConflictObservation(contextNodes), nodes: contextNodes,
  }, planningFacts, Number(state.revision), sourceNodes, MAX_TEXT)
  if (wave.status === "valid") {
    const { nodeCapacity: _closedCapacity, ...withoutCapacity } = baseContent
    baseContent = { ...withoutCapacity, objectiveTailorWave: wave.view }
  }
  let sourceIntent: unknown
  try { sourceIntent = Object.getOwnPropertyDescriptor(state, "sourceIntent")?.value } catch { sourceIntent = undefined }
  const content = withTaskGraphRootSourceIntent(baseContent, wave.status === "valid" ? projectObjectiveTailorWaveSourceIntent(sourceIntent, new Set(sourceNodes.map(item => item.key))) : sourceIntent, MAX_TEXT)
  if (JSON.stringify(content).length > MAX_TEXT) throw new Error("task_graph_current_state_too_large")
  carryAnalystCoverageCandidate(value, content)
  carryTaskGraphRepairInputBoundary(value.nodes, content)
  const current = retireStaleTaskGraphRepair({ ...snapshot, taskGraphRevision: value.revision,
    toolObservations: [...projectCurrentTaskGraphObservations(snapshot.toolObservations, value.nodes)
      .filter(observation => observation.id !== OBSERVATION_ID), { id: OBSERVATION_ID, content }] }, value.revision)
  return replaceTaskGraphChildDeadlineObservation(current, {
    revision: Number(state.revision), nodes, packet: ownEnumerableDataValue(state, "activeChildDeadlines"),
  })
}

/** Replaces any prior catalog observation with only a bounded public projection for the exact current graph revision. */
export function appendObjectiveTailorCandidateCatalog(
  snapshot: StepContextSnapshot, value: unknown, expectedRevision: number | undefined,
): StepContextSnapshot {
  const catalog = parseObjectiveTailorCandidateCatalog(value, expectedRevision)
  return { ...snapshot, toolObservations: [
    ...snapshot.toolObservations.filter(observation => observation.id !== OBJECTIVE_TAILOR_CANDIDATE_CATALOG_OBSERVATION_ID),
    ...(catalog ? [{ id: OBJECTIVE_TAILOR_CANDIDATE_CATALOG_OBSERVATION_ID,
      content: { kind: "objective_tailor_candidate_catalog", catalog } }] : []),
  ] }
}

function parseObjectiveTailorCandidateCatalog(value: unknown, expectedRevision: number | undefined): ObjectiveTailorCandidateCatalog | undefined {
  try {
    const row = exactDataObject(value, "candidates,graphRevision,schemaVersion")
    if (!row || row.schemaVersion !== OBJECTIVE_TAILOR_CANDIDATE_CATALOG_SCHEMA || !Number.isSafeInteger(row.graphRevision)
      || row.graphRevision !== expectedRevision || !Number.isSafeInteger(expectedRevision) || Number(expectedRevision) < 1
      || !Array.isArray(row.candidates) || Object.getPrototypeOf(row.candidates) !== Array.prototype
      || row.candidates.length > 8 || Reflect.ownKeys(row.candidates).length !== row.candidates.length + 1) return undefined
    const candidates: ObjectiveTailorCandidateCatalog["candidates"][number][] = [], refs = new Set<string>()
    for (let index = 0; index < row.candidates.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(row.candidates, String(index))
      const candidate = descriptor?.enumerable && Object.hasOwn(descriptor, "value")
        ? exactDataObject(descriptor.value, "candidateRef,company,score,title") : undefined
      if (!candidate || typeof candidate.candidateRef !== "string" || !/^otc1_[a-f0-9]{64}$/.test(candidate.candidateRef)
        || refs.has(candidate.candidateRef) || typeof candidate.title !== "string" || !candidate.title.trim()
        || candidate.title.trim() !== candidate.title || candidate.title.length > 160 || typeof candidate.company !== "string"
        || !candidate.company.trim() || candidate.company.trim() !== candidate.company || candidate.company.length > 160
        || typeof candidate.score !== "number" || !Number.isFinite(candidate.score) || candidate.score < 0 || candidate.score > 10) return undefined
      refs.add(candidate.candidateRef)
      candidates.push({ candidateRef: candidate.candidateRef, title: candidate.title, company: candidate.company, score: candidate.score })
    }
    return { schemaVersion: OBJECTIVE_TAILOR_CANDIDATE_CATALOG_SCHEMA, graphRevision: Number(row.graphRevision), candidates }
  } catch { return undefined }
}

function exactDataObject(value: unknown, keys: string): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  try {
    const actual = Reflect.ownKeys(value), expected = keys.split(",")
    if ((Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
      || actual.length !== expected.length || actual.some(key => typeof key !== "string" || !expected.includes(key))) return undefined
    for (const key of expected) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return undefined
    }
    return value as Record<string, unknown>
  } catch { return undefined }
}

export async function loadTaskGraphCurrentObservation(
  snapshot: StepContextSnapshot,
  commandPort: TaskGraphCommandPort | undefined,
  lease: TurnLease,
  root: Pick<SubagentTaskRecord, "id" | "attemptCount">,
): Promise<StepContextSnapshot> {
  if (!commandPort) throw new Error("task_graph_runtime_dependencies_unavailable")
  const scope: TaskGraphReadScope = {
    userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId: root.id, parentTaskId: root.id,
    turnLeaseOwner: lease.ownerId, turnLeaseVersion: lease.leaseVersion, parentLeaseOwner: lease.ownerId, parentAttemptCount: root.attemptCount,
  }
  return mergeTaskGraphCurrentObservation(snapshot, await commandPort.readCurrent(scope))
}
