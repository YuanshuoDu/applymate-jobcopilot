import type { ModelMessage } from "@jobcopilot/agent-model"
import { ROOT_TASK_VERIFICATION_REQUIREMENTS_OBSERVATION_ID } from "../context/root-task-goal-criteria-context.js"
import { resolveRootTaskVerificationRequirements, type RootTaskVerificationRequirement } from "../context/root-task-objective.js"
import { parseTaskGraphCurrentVerificationMetadata, validateTaskGraphCurrentVerificationGraph } from "../canonical-turn-task-graph-verification-context.js"
import type { StepContext } from "../context/step-context-builder.js"
import { selectTaskGraphObjectiveRequirementLineages } from "../planning/task-graph-objective-lineage.js"
import { TASK_GRAPH_LIMITS } from "../planning/task-graph.js"
import { taskGraphNodeCapacity } from "../planning/task-graph-capacity.js"
import { TASK_GRAPH_OBJECTIVE_PROGRESS_OBSERVATION_ID } from "../context/task-graph-objective-progress.js"
import type { TaskGraphCurrentNode } from "../subagents/task-graph-command-port.js"

const GRAPH_ID = "observation:task-graph-current"
const REQUIREMENTS_ID = `observation:${ROOT_TASK_VERIFICATION_REQUIREMENTS_OBSERVATION_ID}`
const PROGRESS_ID = `observation:${TASK_GRAPH_OBJECTIVE_PROGRESS_OBSERVATION_ID}`
const ACTIVE = new Set(["queued", "running", "retrying", "waiting", "waiting_for_user"])
const STATUSES = new Set(["queued", "running", "retrying", "waiting", "waiting_for_user", "completed", "failed", "interrupted", "cancelled", "closed"])
const READINESS = new Set(["ready", "waiting_for_dependencies", "blocked_dependency", "active", "terminal"])
type Row = Record<string, unknown>
type Current = Readonly<{ revision: number; nodes: readonly TaskGraphCurrentNode[]; canPlan: boolean }>
type Evidence = Readonly<{ kind: "active" | "failed" | "unverified" | "inspect"; revision: number; capacity: boolean }>

function record(value: unknown): Row | undefined {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
    const prototype = Object.getPrototypeOf(value), keys = Reflect.ownKeys(value)
    if ((prototype !== Object.prototype && prototype !== null) || keys.some(key => typeof key !== "string")) return undefined
    const descriptors = Object.getOwnPropertyDescriptors(value)
    return keys.every(key => descriptors[key as string]?.enumerable && "value" in descriptors[key as string]!) ? value as Row : undefined
  } catch { return undefined }
}

function exact(value: unknown, keys: readonly string[]): Row | undefined {
  const row = record(value)
  if (!row) return undefined
  const own = Reflect.ownKeys(row)
  return own.length === keys.length && own.every(key => typeof key === "string" && keys.includes(key)) ? row : undefined
}

function array(value: unknown, max: number): unknown[] | undefined {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined
    const length = Object.getOwnPropertyDescriptor(value, "length")?.value
    if (!Number.isSafeInteger(length) || Number(length) < 0 || Number(length) > max || Reflect.ownKeys(value).length !== Number(length) + 1) return undefined
    const output: unknown[] = []
    for (let index = 0; index < Number(length); index += 1) {
      const item = Object.getOwnPropertyDescriptor(value, String(index))
      if (!item?.enumerable || !("value" in item)) return undefined
      output.push(item.value)
    }
    return output
  } catch { return undefined }
}

function text(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= max
}

function strings(value: unknown, max: number, itemMax: number): string[] | undefined {
  const values = array(value, max)
  return values?.every(item => text(item, itemMax)) ? values as string[] : undefined
}

function observation(blocks: unknown, id: string): Row | undefined {
  const values = array(blocks, 1_024)
  if (!values) return undefined
  let content: Row | undefined, found = false
  for (const value of values) {
    const block = record(value)
    if (!block) return undefined
    if (block.id !== id) continue
    if (found || block.layer !== "tool_observation" || block.role !== "data" || block.trust !== "external_untrusted"
      || block.source !== "tool_or_subagent") return undefined
    found = true
    content = record(block.content)
  }
  return content
}

function currentGraph(context: StepContext, revision: number): Current | undefined {
  const graph = observation(context.blocks, GRAPH_ID)
  if (!graph || graph.kind !== "task_graph_current" || graph.revision !== revision) return undefined
  const values = array(graph.nodes, TASK_GRAPH_LIMITS.maxPersistedNodes)
  if (!values) return undefined
  const nodes: TaskGraphCurrentNode[] = []
  for (const value of values) {
    const row = record(value)
    if (!row || !text(row.key, 128) || !text(row.taskId, 128) || !text(row.templateId, 128) || !text(row.goal, 1_200)
      || typeof row.status !== "string" || !STATUSES.has(row.status)
      || typeof row.readiness !== "string" || !READINESS.has(row.readiness)
      || row.resultSummary !== null && typeof row.resultSummary !== "string"
      || row.failureReason !== null && typeof row.failureReason !== "string") return undefined
    const successCriteria = strings(row.successCriteria, 8, 320), dependsOn = strings(row.dependsOn, 16, 128)
    const metadata = parseTaskGraphCurrentVerificationMetadata(row, row.templateId, row.key, row.taskId)
    if (!successCriteria || !dependsOn || !metadata) return undefined
    nodes.push({ key: row.key, taskId: row.taskId, templateId: row.templateId, goal: row.goal, successCriteria, dependsOn,
      status: row.status as TaskGraphCurrentNode["status"], readiness: row.readiness as TaskGraphCurrentNode["readiness"],
      resultSummary: null, failureReason: null, ...metadata })
  }
  if (!validateTaskGraphCurrentVerificationGraph(nodes)) return undefined
  const capacity = taskGraphNodeCapacity({ nodeCount: nodes.length,
    hasTypedVerification: nodes.some(node => node.verificationCriterionIds !== undefined),
    repairRecorded: nodes.some(node => node.repairOf !== undefined) })
  const projected = exact(graph.nodeCapacity, ["nodeCount", "maxNodes", "remaining", "ordinaryRemaining", "reserveActive", "repairRecorded"])
  const sameCapacity = capacity && projected && Object.keys(capacity).every(key => capacity[key as keyof typeof capacity] === projected[key])
  return { revision, nodes, canPlan: Boolean(sameCapacity && capacity.remaining > 0
    && (capacity.ordinaryRemaining > 0 || capacity.reserveActive)) }
}

function sameRequirement(expected: RootTaskVerificationRequirement, actual: Row): boolean {
  if (actual.id !== expected.id || actual.kind !== expected.kind) return false
  if (expected.kind !== "candidate_location_in") return actual.minimum === expected.minimum
  const locations = array(actual.locations, 8)
  return Boolean(locations && locations.length === expected.locations.length
    && expected.locations.every((item, index) => locations[index] === item))
}

function nodeState(node: TaskGraphCurrentNode, requirement: RootTaskVerificationRequirement, role: string): "active" | "failed" | "unverified" | "reported_passed" | "unknown" {
  if (node.verification?.role !== role) return "unknown"
  if (ACTIVE.has(node.status)) return "active"
  const report = node.verificationReport, criterion = report?.criteria.find(item => item.criterionId === requirement.id)
  if (node.status === "failed" && report?.status === "failed" && criterion?.status === "failed") return "failed"
  if ((node.status === "failed" || node.status === "completed") && report?.status === "unverified" && criterion?.status === "unverified") return "unverified"
  return node.status === "completed" && report?.status === "passed" && report.reasonCode === "criteria_met"
    && criterion?.status === "passed" && criterion.reasonCode === "criteria_met" ? "reported_passed" : "unknown"
}

function currentEvidence(context: StepContext, rootTaskId: string): Evidence | undefined {
  const revision = context.taskGraphRevision
  if (context.schemaVersion !== "agent-harness.v2" || !Number.isSafeInteger(revision) || Number(revision) < 0) return undefined
  const canonical = exact(observation(context.blocks, REQUIREMENTS_ID), ["kind", "trust", "source", "status", "requirements"])
  if (!canonical || canonical.kind !== "canonical_objective_verification_requirements" || canonical.trust !== "external_untrusted"
    || canonical.source !== "canonical_turn_objective" || canonical.status !== "valid") return undefined
  const canonicalRows = array(canonical.requirements, 8)
  if (!canonicalRows?.length) return undefined
  const requirementInputs: unknown[] = []
  for (const value of canonicalRows) {
    const raw = record(value), kind = raw?.kind
    const normalized = exact(value, ["id", "kind", kind === "candidate_location_in" ? "locations" : "minimum"])
    if (!normalized) return undefined
    requirementInputs.push(normalized.kind === "candidate_location_in"
      ? { id: normalized.id, check: { kind: normalized.kind, locations: normalized.locations } }
      : { id: normalized.id, check: { kind: normalized.kind, minimum: normalized.minimum } })
  }
  const resolution = resolveRootTaskVerificationRequirements({ verificationRequirements: {
    schemaVersion: "agent-harness.v2.objective-requirements.v2", requirements: requirementInputs,
  } })
  if (resolution.status !== "valid" || resolution.requirements.length !== canonicalRows.length) return undefined
  const progress = exact(observation(context.blocks, PROGRESS_ID), ["schemaVersion", "advisory", "revision", "requirements"])
  if (!progress || progress.schemaVersion !== "agent-harness.v2.objective-progress.v1" || progress.advisory !== true || progress.revision !== revision) return undefined
  const progressRows = array(progress.requirements, 8)
  if (!progressRows || progressRows.length !== resolution.requirements.length) return undefined
  const graph = currentGraph(context, Number(revision))
  if (!graph) return undefined
  const targets: Array<"active" | "failed" | "unverified"> = []
  let ambiguous = false, unresolvedFailure = false
  for (let index = 0; index < resolution.requirements.length; index += 1) {
    const requirement = resolution.requirements[index]!
    const progressRow = exact(progressRows[index], ["id", "kind", requirement.kind === "candidate_location_in" ? "locations" : "minimum", "status"])
    if (!progressRow || !sameRequirement(requirement, progressRow) || typeof progressRow.status !== "string"
      || !["missing", "active", "failed", "unverified", "reported_passed", "unknown"].includes(progressRow.status)) return undefined
    const lineages = selectTaskGraphObjectiveRequirementLineages(requirement, graph.nodes, rootTaskId)
    const role = requirement.kind === "finding_count_gte" ? "analyst" : "scout"
    if (lineages.status === "missing") {
      const referenced = graph.nodes.some(node => node.verificationCriterionIds?.includes(requirement.id))
      if (progressRow.status !== (referenced ? "unknown" : "missing")) ambiguous = true
      continue
    }
    if (lineages.status !== "selected" || lineages.lineages.length !== 1) {
      ambiguous = true
      if (progressRow.status === "failed" || progressRow.status === "unverified") unresolvedFailure = true
      if (lineages.status === "selected" && lineages.lineages.some(item => {
        const state = nodeState(item.node, requirement, role)
        return state === "failed" || state === "unverified"
      })) unresolvedFailure = true
      continue
    }
    const selected = lineages.lineages[0]!
    const check = selected.criterion.check
    if (selected.criterion.id !== requirement.id || selected.node.verification?.role !== role
      || (requirement.kind === "candidate_location_in"
        ? check.kind !== requirement.kind || check.locations.length !== requirement.locations.length
          || !check.locations.every((item, itemIndex) => item === requirement.locations[itemIndex])
        : check.kind !== requirement.kind || check.minimum < requirement.minimum)) {
      ambiguous = true
      if (progressRow.status === "failed" || progressRow.status === "unverified") unresolvedFailure = true
      continue
    }
    const derived = nodeState(selected.node, requirement, role)
    if (progressRow.status !== derived) ambiguous = true
    if (derived === "failed" || derived === "unverified") {
      unresolvedFailure = true
      if (progressRow.status === derived) targets.push(derived)
      else ambiguous = true
      continue
    }
    if (derived === "active") {
      const repair = selected.node.repairOf
      const target = repair && repair.graphRootTaskId === rootTaskId && repair.criterionIds.includes(requirement.id)
        ? graph.nodes.find(node => node.key === repair.nodeKey && node.taskId === repair.taskId) : undefined
      const targetState = target ? nodeState(target, requirement, role) : undefined
      if (target && (targetState === "failed" || targetState === "unverified") && progressRow.status === "active") {
        targets.push("active")
        unresolvedFailure = true
      }
      else ambiguous = true
      continue
    }
    if (derived === "unknown" || progressRow.status === "unknown") ambiguous = true
  }
  if (!unresolvedFailure) return undefined
  if (ambiguous || targets.length !== 1) return { kind: "inspect", revision: Number(revision), capacity: false }
  return { kind: targets[0]!, revision: Number(revision), capacity: graph.canPlan }
}

function visibleTools(value: unknown): ReadonlySet<string> | undefined {
  const tools = array(value, 128)
  if (!tools) return undefined
  const names = new Set<string>()
  for (const tool of tools) {
    const row = record(tool)
    if (!row || !text(row.name, 64) || !/^[a-z][a-z0-9_.-]*$/i.test(row.name)) return undefined
    names.add(row.name)
  }
  return names
}

/** Gives current Root-only, same-revision guidance from one unambiguous typed objective lineage. */
export function buildTaskGraphObjectiveFailureInstruction(
  context: StepContext, tools: readonly unknown[], rootTaskId: string | undefined, isCurrentRootStep: boolean,
  hasApplicableRecovery: boolean,
): ModelMessage | null {
  if (!isCurrentRootStep || hasApplicableRecovery || !text(rootTaskId, 128)) return null
  const evidence = currentEvidence(context, rootTaskId), names = visibleTools(tools)
  if (!evidence || !names) return null
  if (evidence.kind === "active") {
    const action = names.has("agent.wait")
      ? "Use the request-visible agent.wait for that existing repair and do not propose duplicate work. Reinspect the current graph and report after it settles."
      : "No request-visible agent.wait is available. Preserve the active repair, inspect current evidence if possible, and do not propose duplicate work."
    return { role: "system", content: [{ type: "text", text: `The current owner-read graph and typed verifier identify one active repair for this objective. ${action} This is advisory only; existing planning and completion gates remain authoritative.` }] }
  }
  if (evidence.kind === "inspect") {
    return { role: "system", content: [{ type: "text", text: "Current typed objective evidence has multiple unresolved or ambiguous lineages. Inspect the current graph and reports, preserve verified work, and do not propose another repair until one exact current target is established. This advisory grants no authority; existing verification and completion gates remain authoritative." }] }
  }
  const canPlan = names.has("agent.plan") && evidence.capacity
  const action = canPlan
    ? `Inspect the current typed report and result page. If a changed prerequisite and remaining graph capacity support a bounded repair, the request-visible agent.plan may propose it at expectedRevision ${evidence.revision}; do not repeat an unchanged failed action.`
    : !names.has("agent.plan") ? "No request-visible agent.plan is available; preserve the blocker and do not claim the requirement is complete."
      : "The current graph has no room for a repair; preserve the blocker and do not claim the requirement is complete."
  return { role: "system", content: [{ type: "text", text: `The current owner-read graph has one exact objective lineage with a failed or unverified typed report. ${action} Do not copy raw reports, task identities, or user evidence into instructions. This advisory grants no authority; the existing planner and independent verification gate decide validity.` }] }
}
