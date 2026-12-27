import type { SubagentTaskStatus } from "../subagents/types.js"
import type { ObjectiveTailorGraph } from "@jobcopilot/agent-protocol"
import type { TaskGraphNativeDelegationMetadata } from "../subagents/task-graph-native-state.js"
import { taskGraphVerificationRole, validateTaskGraphVerificationContract, type TaskGraphVerificationContract } from "./task-graph-verification.js"
import { isValidTaskGraphRepairRelation } from "./task-graph-repair-relation.js"
import { isTaskGraphBlocking, isTaskGraphEventType, isTaskGraphTerminal, sameTaskGraphEvent, taskGraphEventAllowed, taskGraphNextStatus } from "./task-graph-transition-rules.js"
import { createScheduledPostGateTaskGraphAppender, hasScheduledTaskGraphPackageRefsShape, parseScheduledTaskGraphPackageRefs,
  parseTaskGraphProposalRepairOf, taskGraphProposalTextArray as textArray } from "./scheduled-post-gate-task-graph-append.js"
import { appendObjectiveTailorTaskGraphProposalWithValidator } from "./objective-tailor-task-graph-append.js"
import { TASK_GRAPH_BRANCH_KEY_MAX_LENGTH, TASK_GRAPH_MAX_PROPOSAL_NODES } from "@jobcopilot/agent-protocol/task-graph-failed-branch-reconciliation"
export { isValidTaskGraphRepairRelation } from "./task-graph-repair-relation.js"
export type TaskGraphNodeStatus = SubagentTaskStatus
export type TaskGraphVerificationDisposition = "typed" | "legacy_unverified" | "specialized"
export type TaskGraphRepairOf = Readonly<{ graphRootTaskId: string; nodeKey: string; taskId: string; criterionIds: string[] }>
export type TaskGraphNodeProposal = Readonly<{
  key: string; templateId: string; goal: string
  /** Explanatory instructions only; these strings are never treated as verification proof. */
  successCriteria: readonly string[]; dependsOn: readonly string[]; verification?: TaskGraphVerificationContract; repairOf?: TaskGraphRepairOf; nativeDelegation?: TaskGraphNativeDelegationMetadata; packageRefs?: readonly string[]
}>
export type TaskGraphProposal = Readonly<{ expectedRevision: number; nodes: readonly TaskGraphNodeProposal[] }>
export type TaskGraphNode = TaskGraphNodeProposal & Readonly<{ depth: number; status: TaskGraphNodeStatus; taskId?: string; failureReason?: string; verificationDisposition?: TaskGraphVerificationDisposition }>
export type TaskGraphState = Readonly<{
  revision: number; nodes: readonly TaskGraphNode[]; appliedEvents: readonly TaskGraphEvent[]
  repairSatisfiedNodeKeys?: readonly string[]; repairPendingNodeKeys?: readonly string[]; objectiveTailor?: ObjectiveTailorGraph
  /** Transaction-derived result exclusions. Stored node statuses and receipts stay authoritative history. */
  unavailableResultNodeKeys?: ReadonlySet<string>
}>
export type TaskGraphValidationOptions = Readonly<{ registeredTemplateIds: ReadonlySet<string>; maxNodes: number; maxDepth: number }>
/** Generic proposal limits stay separate from the larger persisted scheduled graph limit. */
export const TASK_GRAPH_LIMITS = {
  maxProposalBytes: 32_000,
  maxSnapshotBytes: 40_000,
  maxNodes: TASK_GRAPH_MAX_PROPOSAL_NODES,
  maxPersistedNodes: 11, maxScheduledPostGateAppendNodes: 4, maxScheduledPackageRefs: 50,
  maxDepth: 8,
  maxKeyLength: TASK_GRAPH_BRANCH_KEY_MAX_LENGTH,
  maxTemplateIdLength: 128,
  maxGoalLength: 1200,
  maxSuccessCriteria: 8,
  maxCriterionLength: 320,
  maxDependencies: 8,
} as const
export type TaskGraphEventType = "task.started" | "task.queued" | "task.gate_choice_resumed" | "task.waiting" | "task.waiting_for_user" | "task.retrying" | "task.completed" | "task.failed" | "task.interrupted" | "task.cancelled" | "task.closed"
type TaskGraphEventBase = Readonly<{ idempotencyKey: string; expectedRevision: number; nodeKey: string }>
export type TaskGraphEvent = TaskGraphEventBase & (
  | Readonly<{ type: Exclude<TaskGraphEventType, "task.failed" | "task.gate_choice_resumed"> }>
  | Readonly<{ type: "task.failed"; failureReason: string }>
  | Readonly<{ type: "task.gate_choice_resumed"; gateTaskId: string; requestAttemptCount: number; resumedAttemptCount: number }>
)
export type TaskGraphErrorCode = "invalid_shape" | "invalid_options" | "invalid_state" | "revision_mismatch" | "empty_proposal" | "duplicate_key" | "unknown_template" | "missing_dependency" | "dependency_cycle" | "node_limit" | "depth_limit" | "node_not_found" | "invalid_transition" | "dependencies_incomplete" | "blocked_dependency" | "idempotency_conflict" | "verification_required" | "verification_invalid" | "unsupported_verification_template" | "repair_invalid"
export type TaskGraphError = Readonly<{ code: TaskGraphErrorCode; path: string; message: string }>
export type TaskGraphFailure = Readonly<{ ok: false; error: TaskGraphError }>
export type TaskGraphValidationResult = TaskGraphFailure | Readonly<{ ok: true; proposal: TaskGraphProposal; addedNodes: readonly TaskGraphNode[] }>
export type TaskGraphAppendResult = TaskGraphFailure | Readonly<{ ok: true; state: TaskGraphState; addedNodes: readonly TaskGraphNode[] }>
export type TaskGraphTransitionResult = TaskGraphFailure | Readonly<{ ok: true; state: TaskGraphState; duplicate: boolean }>
export type TaskGraphReadiness = "ready" | "waiting_for_dependencies" | "blocked_dependency" | "active" | "terminal"
export type TaskGraphReadNode = TaskGraphNode & Readonly<{ readiness: TaskGraphReadiness }>
const NODE_KEYS = "dependsOn,goal,key,successCriteria,templateId"
const NODE_KEYS_WITH_VERIFICATION = `${NODE_KEYS},verification`
const NODE_KEYS_WITH_REPAIR = "dependsOn,goal,key,repairOf,successCriteria,templateId,verification"
function fail(code: TaskGraphErrorCode, path: string, message: string): TaskGraphFailure {
  return { ok: false, error: { code, path, message } }
}
function plainRecord(value: unknown, keys: string): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return (prototype === Object.prototype || prototype === null)
    && Object.getOwnPropertySymbols(value).length === 0
    && Object.keys(value).sort().join(",") === keys
}
function text(value: unknown, maxLength = Number.MAX_SAFE_INTEGER): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLength
}
function integer(value: unknown, minimum: number): value is number { return Number.isSafeInteger(value) && (value as number) >= minimum }
function parseNode(value: unknown, index: number): TaskGraphNodeProposal | TaskGraphFailure {
  const path = `nodes[${index}]`
  if (!plainRecord(value, NODE_KEYS) && !plainRecord(value, NODE_KEYS_WITH_VERIFICATION) && !plainRecord(value, NODE_KEYS_WITH_REPAIR)
    && !hasScheduledTaskGraphPackageRefsShape(value, plainRecord)) return fail("invalid_shape", path, "Node must contain the exact TaskGraph fields and optional typed verification, repair relation, or package references")
  const node = value as Record<string, unknown>
  const key = node.key, templateId = node.templateId, goal = node.goal
  if (!text(key, TASK_GRAPH_LIMITS.maxKeyLength) || !text(templateId, TASK_GRAPH_LIMITS.maxTemplateIdLength)
    || !text(goal, TASK_GRAPH_LIMITS.maxGoalLength)) return fail("invalid_shape", path, "key, templateId, and goal must be non-empty and within their length limits")
  const packageRefs = parseScheduledTaskGraphPackageRefs(node, TASK_GRAPH_LIMITS.maxScheduledPackageRefs, textArray)
  if (!packageRefs.valid) return fail("invalid_shape", `${path}.packageRefs`, "packageRefs is required only for scheduled Execute nodes and must contain unique valid references")
  const successCriteria = node.successCriteria, dependsOn = node.dependsOn
  if (!textArray(successCriteria, false, TASK_GRAPH_LIMITS.maxSuccessCriteria, TASK_GRAPH_LIMITS.maxCriterionLength)) return fail("invalid_shape", `${path}.successCriteria`, "Success criteria must contain one to eight non-empty strings of at most 320 characters")
  if (!textArray(dependsOn, true, TASK_GRAPH_LIMITS.maxDependencies, TASK_GRAPH_LIMITS.maxKeyLength)) return fail("invalid_shape", `${path}.dependsOn`, "dependsOn must contain at most eight non-empty local keys of at most 128 characters")
  if (new Set(dependsOn).size !== dependsOn.length) return fail("invalid_shape", `${path}.dependsOn`, "Dependencies must be unique")
  let repairOf: TaskGraphRepairOf | undefined
  if (Object.hasOwn(node, "repairOf")) {
    const parsed = parseTaskGraphProposalRepairOf(node.repairOf, index, { plainRecord, text, textArray,
      maxKeyLength: TASK_GRAPH_LIMITS.maxKeyLength, maxCriteria: TASK_GRAPH_LIMITS.maxSuccessCriteria })
    if ("ok" in parsed) return parsed
    repairOf = parsed
  }
  return { key, templateId, goal, successCriteria: [...successCriteria], dependsOn: [...dependsOn], ...(Object.hasOwn(node, "verification") ? { verification: node.verification as TaskGraphVerificationContract } : {}), ...(repairOf ? { repairOf } : {}), ...(packageRefs.packageRefs ? { packageRefs: packageRefs.packageRefs } : {}) }
}
function validateNodeVerification(node: TaskGraphNodeProposal, index: number, state: TaskGraphState): TaskGraphNodeProposal | TaskGraphFailure {
  const supported = taskGraphVerificationRole(node.templateId) !== undefined
  if (node.repairOf && !supported) return fail("repair_invalid", `nodes[${index}].repairOf`, "Only typed Scout and Analyst nodes can repair criteria")
  if (!supported && node.verification === undefined) return node
  if (node.verification === undefined) return fail("verification_required", `nodes[${index}].verification`, "Scout and Analyst nodes require typed verification criteria")
  const result = validateTaskGraphVerificationContract(node.verification, node.templateId)
  if (!result.ok) return fail(result.error.code === "unsupported_template" ? "unsupported_verification_template" : "verification_invalid", `nodes[${index}].${result.error.path}`, "Typed verification contract is not valid for the registered template")
  if (node.repairOf) { const target = state.nodes.find(item => item.key === node.repairOf!.nodeKey); if (!target || !isValidTaskGraphRepairRelation(node, target)) return fail("repair_invalid", `nodes[${index}].repairOf`, "Repair must match criteria on an existing typed node without adding a dependency edge") }
  return { ...node, verification: result.contract }
}
export function createInitialTaskGraphState(): TaskGraphState {
  return { revision: 0, nodes: [], appliedEvents: [] }
}
export function validateTaskGraphProposal(value: unknown, state: TaskGraphState, options: TaskGraphValidationOptions): TaskGraphValidationResult { return validateTaskGraphProposalWithinLimit(value, state, options, TASK_GRAPH_LIMITS.maxNodes, TASK_GRAPH_LIMITS.maxNodes) }
function validateTaskGraphProposalWithinLimit(
  value: unknown, state: TaskGraphState, options: TaskGraphValidationOptions, hardMaxNodes: number, maxAddedNodes: number, allowObjectiveTailorState = false,
): TaskGraphValidationResult {
  if (!integer(state?.revision, 0) || !Array.isArray(state.nodes) || !Array.isArray(state.appliedEvents)) return fail("invalid_state", "state", "TaskGraph state is malformed")
  if (!allowObjectiveTailorState && Object.hasOwn(state, "objectiveTailor")) return fail("invalid_state", "state.objectiveTailor", "Generic TaskGraph appends cannot extend Objective Tailor state")
  if (!options || typeof options.registeredTemplateIds?.has !== "function" || !integer(options.maxNodes, 1) || !integer(options.maxDepth, 1)) return fail("invalid_options", "options", "Registered templates and positive node/depth limits are required")
  const maxNodes = Math.min(options.maxNodes, hardMaxNodes)
  const maxDepth = Math.min(options.maxDepth, TASK_GRAPH_LIMITS.maxDepth)
  if (!plainRecord(value, "expectedRevision,nodes") || !integer(value.expectedRevision, 0) || !Array.isArray(value.nodes)) return fail("invalid_shape", "proposal", "Proposal must contain exactly expectedRevision and nodes")
  if (value.expectedRevision !== state.revision) return fail("revision_mismatch", "expectedRevision", "Proposal revision is stale")
  if (value.nodes.length === 0) return fail("empty_proposal", "nodes", "Proposal must append at least one node")
  if (value.nodes.length > maxAddedNodes) return fail("node_limit", "nodes", "TaskGraph append limit exceeded")
  if (state.nodes.length + value.nodes.length > maxNodes) return fail("node_limit", "nodes", "TaskGraph node limit exceeded")
  const nodes: TaskGraphNodeProposal[] = []
  const keys = new Set(state.nodes.map(node => node.key))
  for (let index = 0; index < value.nodes.length; index++) {
    const parsed = parseNode(value.nodes[index], index)
    if ("ok" in parsed) return parsed
    if (keys.has(parsed.key)) return fail("duplicate_key", `nodes[${index}].key`, "Node keys must be unique across the graph")
    if (!options.registeredTemplateIds.has(parsed.templateId)) return fail("unknown_template", `nodes[${index}].templateId`, "Template ID is not registered")
    const verified = validateNodeVerification(parsed, index, state)
    if ("ok" in verified) return verified
    keys.add(verified.key); nodes.push(verified)
  }
  const all: readonly (TaskGraphNode | TaskGraphNodeProposal)[] = [...state.nodes, ...nodes]
  const byKey = new Map<string, TaskGraphNode | TaskGraphNodeProposal>(all.map(node => [node.key, node] as const))
  const indegree = new Map<string, number>(all.map(node => [node.key, 0] as const))
  const children = new Map<string, string[]>(all.map(node => [node.key, []] as const))
  for (const node of all) for (const dependency of node.dependsOn) {
    if (!byKey.has(dependency)) return fail("missing_dependency", `nodes.${node.key}.dependsOn`, `Unknown local dependency: ${dependency}`)
    indegree.set(node.key, indegree.get(node.key)! + 1); children.get(dependency)!.push(node.key)
  }
  const depths = new Map<string, number>()
  const queue = all.filter(node => indegree.get(node.key) === 0).map(node => node.key)
  let processed = 0
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const key = queue[cursor]!, node = byKey.get(key)!, depth = node.dependsOn.reduce<number>((maximum, dependency) => Math.max(maximum, depths.get(dependency) ?? 0), 0) + 1
    depths.set(key, depth); processed++
     if (depth > maxDepth) return fail("depth_limit", `nodes.${key}`, "TaskGraph depth limit exceeded")
    for (const child of children.get(key)!) {
      indegree.set(child, indegree.get(child)! - 1)
      if (indegree.get(child) === 0) queue.push(child)
    }
  }
  if (processed !== all.length) return fail("dependency_cycle", "nodes", "Dependencies must form a directed acyclic graph")
  const proposal: TaskGraphProposal = { expectedRevision: value.expectedRevision, nodes }
  const addedNodes = nodes.map(node => ({
    ...node, depth: depths.get(node.key)!, status: "queued" as const,
  }))
  return { ok: true, proposal, addedNodes }
}
export function appendTaskGraphProposal(state: TaskGraphState, value: unknown, options: TaskGraphValidationOptions): TaskGraphAppendResult {
  const validation = validateTaskGraphProposal(value, state, options)
  if (!validation.ok) return validation
  return { ok: true, state: { revision: state.revision + 1, nodes: [...state.nodes, ...validation.addedNodes], appliedEvents: state.appliedEvents, repairSatisfiedNodeKeys: state.repairSatisfiedNodeKeys, repairPendingNodeKeys: state.repairPendingNodeKeys,
    ...(state.unavailableResultNodeKeys ? { unavailableResultNodeKeys: state.unavailableResultNodeKeys } : {}) }, addedNodes: validation.addedNodes }
}
export function appendObjectiveTailorTaskGraphProposal(state: TaskGraphState, value: unknown, options: TaskGraphValidationOptions, nextMarker: unknown): TaskGraphAppendResult {
  return appendObjectiveTailorTaskGraphProposalWithValidator(state, value, options, nextMarker,
    (proposal, current, limits, hardMaxNodes, maxAddedNodes) => validateTaskGraphProposalWithinLimit(proposal, current, limits, hardMaxNodes, maxAddedNodes, true))
}
/** Appends the bounded server-owned suffix after a scheduled Gate, up to the persisted graph ceiling. */
const appendScheduledPostGate = createScheduledPostGateTaskGraphAppender(validateTaskGraphProposalWithinLimit, TASK_GRAPH_LIMITS)
export function appendScheduledPostGateTaskGraphProposal(state: TaskGraphState, value: unknown, options: TaskGraphValidationOptions): TaskGraphAppendResult { return appendScheduledPostGate(state, value, options) }
function blockedByDependency(node: TaskGraphNode, byKey: ReadonlyMap<string, TaskGraphNode>, memo: Map<string, boolean>, repaired: ReadonlySet<string>, pending: ReadonlySet<string>, unavailable?: ReadonlySet<string>): boolean {
  const known = memo.get(node.key)
  if (known !== undefined) return known
  const blocked = unavailable?.has(node.key) === true || node.dependsOn.some(key => {
    const dependency = byKey.get(key)
    return !dependency || ((isTaskGraphBlocking(dependency.status) && !repaired.has(key) && !pending.has(key))
      || blockedByDependency(dependency, byKey, memo, repaired, pending, unavailable))
  })
  memo.set(node.key, blocked); return blocked
}
export function deriveTaskGraphReadModel(state: TaskGraphState): readonly TaskGraphReadNode[] {
  const byKey = new Map<string, TaskGraphNode>(state.nodes.map(node => [node.key, node] as const)), blocked = new Map<string, boolean>(), repaired = new Set(state.repairSatisfiedNodeKeys ?? []), pending = new Set(state.repairPendingNodeKeys ?? [])
  return state.nodes.map(node => {
    let readiness: TaskGraphReadiness
    if (node.status === "queued" || node.status === "waiting") {
      if (blockedByDependency(node, byKey, blocked, repaired, pending, state.unavailableResultNodeKeys)) readiness = "blocked_dependency"
      else readiness = node.dependsOn.every(key => byKey.get(key)?.status === "completed" || repaired.has(key)) ? "ready" : "waiting_for_dependencies"
    }
    else readiness = isTaskGraphTerminal(node.status) ? "terminal" : "active"
    return { ...node, readiness }
  })
}
export function deriveReadyTaskGraphNodes(state: TaskGraphState): readonly TaskGraphNode[] {
  return deriveTaskGraphReadModel(state).filter(node => node.status === "queued" && node.readiness === "ready")
}
function parseEvent(value: unknown): TaskGraphEvent | TaskGraphFailure {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail("invalid_shape", "event", "Event must be an object")
  const row = value as Record<string, unknown>
  if (!text(row.type) || !text(row.idempotencyKey) || !text(row.nodeKey) || !integer(row.expectedRevision, 0)) return fail("invalid_shape", "event", "Event identity, node key, and revision are required")
  const type = row.type as TaskGraphEventType
  if (!isTaskGraphEventType(type)) return fail("invalid_shape", "event.type", "Unsupported task event")
  const keys = type === "task.failed" ? "expectedRevision,failureReason,idempotencyKey,nodeKey,type"
    : type === "task.gate_choice_resumed" ? "expectedRevision,gateTaskId,idempotencyKey,nodeKey,requestAttemptCount,resumedAttemptCount,type"
      : "expectedRevision,idempotencyKey,nodeKey,type"
  if (!plainRecord(value, keys) || (type === "task.failed" && !text(row.failureReason))
    || (type === "task.gate_choice_resumed" && (!text(row.gateTaskId) || !integer(row.requestAttemptCount, 1)
      || !integer(row.resumedAttemptCount, 1) || row.resumedAttemptCount !== row.requestAttemptCount + 1))) {
    return fail("invalid_shape", "event", "Event has an invalid exact shape")
  }
  return type === "task.failed"
    ? { type, idempotencyKey: row.idempotencyKey as string, expectedRevision: row.expectedRevision as number, nodeKey: row.nodeKey as string, failureReason: row.failureReason as string }
    : type === "task.gate_choice_resumed"
      ? { type, idempotencyKey: row.idempotencyKey as string, expectedRevision: row.expectedRevision as number, nodeKey: row.nodeKey as string,
        gateTaskId: row.gateTaskId as string, requestAttemptCount: row.requestAttemptCount as number, resumedAttemptCount: row.resumedAttemptCount as number }
    : { type, idempotencyKey: row.idempotencyKey as string, expectedRevision: row.expectedRevision as number, nodeKey: row.nodeKey as string }
}
export function reduceTaskGraphEvent(state: TaskGraphState, value: unknown): TaskGraphTransitionResult {
  const objectiveTailor = Object.getOwnPropertyDescriptor(state, "objectiveTailor")
  if (objectiveTailor && (!objectiveTailor.enumerable || !Object.hasOwn(objectiveTailor, "value"))) return fail("invalid_state", "state.objectiveTailor", "Objective Tailor state must be an enumerable data property")
  const event = parseEvent(value)
  if ("ok" in event) return event
  const previous = state.appliedEvents.find(applied => applied.idempotencyKey === event.idempotencyKey)
  if (previous) return sameTaskGraphEvent(previous, event) ? { ok: true, state, duplicate: true } : fail("idempotency_conflict", "event.idempotencyKey", "Idempotency key was already used for a different event")
  if (event.expectedRevision !== state.revision) return fail("revision_mismatch", "event.expectedRevision", "Event revision is stale")
  const node = state.nodes.find(item => item.key === event.nodeKey)
  if (!node) return fail("node_not_found", "event.nodeKey", "TaskGraph node does not exist")
  if (!taskGraphEventAllowed(node.status, event.type, event.type === "task.failed" ? event.failureReason : undefined)) return fail("invalid_transition", "event.type", `Cannot apply ${event.type} to ${node.status}`)
  if (event.type === "task.gate_choice_resumed" && (node.key !== "gate" || node.templateId !== "gate"
    || node.taskId !== event.gateTaskId || node.depth !== 4 || node.dependsOn.length !== 1 || node.dependsOn[0] !== "prepare"
    || node.verificationDisposition !== "specialized")) {
    return fail("invalid_transition", "event.nodeKey", "Only the registered scheduled Gate can resume from a private choice")
  }
  if (event.type === "task.started" || event.type === "task.queued" || event.type === "task.gate_choice_resumed") {
    const byKey = new Map<string, TaskGraphNode>(state.nodes.map(item => [item.key, item] as const)), repaired = new Set(state.repairSatisfiedNodeKeys ?? []), pending = new Set(state.repairPendingNodeKeys ?? [])
    if (blockedByDependency(node, byKey, new Map(), repaired, pending, state.unavailableResultNodeKeys)) return fail("blocked_dependency", "event.nodeKey", "A blocking dependency prevents this node from becoming ready")
    if (!node.dependsOn.every(key => byKey.get(key)?.status === "completed" || repaired.has(key))) return fail("dependencies_incomplete", "event.nodeKey", "All dependencies must be completed before a node can be queued or started")
  }
  const updated = state.nodes.map(item => item.key !== node.key ? item : {
    ...item, status: taskGraphNextStatus(event.type), ...(event.type === "task.failed" ? { failureReason: event.failureReason } : {}),
  })
  return { ok: true, state: { revision: state.revision + 1, nodes: updated, appliedEvents: [...state.appliedEvents, event], repairSatisfiedNodeKeys: state.repairSatisfiedNodeKeys, repairPendingNodeKeys: state.repairPendingNodeKeys,
    ...(state.unavailableResultNodeKeys ? { unavailableResultNodeKeys: state.unavailableResultNodeKeys } : {}),
    ...(objectiveTailor ? { objectiveTailor: objectiveTailor.value as ObjectiveTailorGraph } : {}) }, duplicate: false }
}
