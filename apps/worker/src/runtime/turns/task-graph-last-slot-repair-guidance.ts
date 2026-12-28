import { TypeGuard } from "@sinclair/typebox"
import { Value } from "@sinclair/typebox/value"
import type { ContextBlock, StepContext } from "../context/step-context-builder.js"
import type { TaskGraphNodeCapacity } from "../planning/task-graph-capacity.js"
import { taskGraphVerificationReportMatchesStatus, type TaskGraphCurrentNode } from "../subagents/task-graph-command-port.js"
import type { TaskGraphRecoveryDetail, TaskGraphRecoverySummary } from "./completion-recovery-context.js"
import type { TurnEngineOptions } from "./turn-engine-types.js"

type ContextBuilder = TurnEngineOptions["contextBuilder"]
type ObjectiveRepairScope = Readonly<{
  rootTaskId: string
  sessionId: string
  turnId: string
  stepId: string
  revision: number
}>
const objectiveRepairScopes = new WeakMap<ContextBlock, ObjectiveRepairScope>()
const CURRENT_GRAPH_BLOCK_ID = "observation:task-graph-current"

function currentGraphBlock(context: StepContext): ContextBlock | undefined {
  const matches = context.blocks.filter(block => block.id === CURRENT_GRAPH_BLOCK_ID)
  const [block] = matches
  if (matches.length !== 1 || block?.layer !== "tool_observation" || block.role !== "data"
    || block.trust !== "external_untrusted" || block.source !== "tool_or_subagent") return undefined
  const content = block.content
  return content && typeof content === "object" && !Array.isArray(content) && content.kind === "task_graph_current"
    && content.revision === context.taskGraphRevision ? block : undefined
}

export function withObjectiveLastSlotRepairContext(builder: ContextBuilder, rootTaskId: string | undefined): ContextBuilder {
  if (!rootTaskId) return builder
  return {
    ...builder,
    async build(request) {
      const context = await builder.build(request)
      const { sessionId, turnId, stepId, taskGraphRevision: revision } = context
      if (request.taskId !== rootTaskId || sessionId !== request.sessionId || turnId !== request.turnId
        || stepId !== request.stepId || revision === undefined || !Number.isSafeInteger(revision) || revision < 0) return context
      const graph = currentGraphBlock(context)
      if (!graph) return context
      // Only this request's graph object is marked. Context copies can retain it without adding keys to either object.
      const requestGraph: ContextBlock = Object.create(Object.getPrototypeOf(graph), Object.getOwnPropertyDescriptors(graph))
      objectiveRepairScopes.set(requestGraph, { rootTaskId, sessionId, turnId, stepId, revision })
      return { ...context, blocks: context.blocks.map(block => block === graph ? requestGraph : block) }
    },
  }
}

export function isObjectiveLastSlotRepairContext(context: StepContext, rootTaskId: string): boolean {
  const graph = currentGraphBlock(context)
  const scope = graph && objectiveRepairScopes.get(graph)
  return !!scope && scope.rootTaskId === rootTaskId && scope.sessionId === context.sessionId && scope.turnId === context.turnId
    && scope.stepId === context.stepId && scope.revision === context.taskGraphRevision
}

export type TaskGraphRecoveryCurrentGraph = Readonly<{
  revision: number
  nodes: readonly TaskGraphCurrentNode[]
  capacity?: TaskGraphNodeCapacity
}>

type MatchedDetail = Readonly<{ detail: TaskGraphRecoveryDetail; node: TaskGraphCurrentNode; criterionId?: string; repairs: readonly TaskGraphCurrentNode[]; hasPassedRepair: boolean }>

function matchDetail(detail: TaskGraphRecoveryDetail, graph: TaskGraphRecoveryCurrentGraph, rootTaskId: string): MatchedDetail | undefined {
  const node = graph.nodes[detail.nodeOrdinal - 1]
  if (!node?.verification || !node.verificationCriterionIds || !node.verificationReport
    || !taskGraphVerificationReportMatchesStatus(node.verificationReport, node.status)) return undefined
  let criterionId: string | undefined
  if (detail.criterionOrdinal !== undefined) {
    const index = detail.criterionOrdinal - 1, criterion = node.verification.criteria[index]
    const report = node.verificationReport.criteria[index]
    if (!criterion || !report || node.verificationCriterionIds[index] !== criterion.id || report.criterionId !== criterion.id
      || report.status !== detail.status || report.reasonCode !== detail.reasonCode) return undefined
    criterionId = criterion.id
  } else if (detail.reasonCode !== "repair_target_unresolved" || node.verificationReport.status !== "unverified"
    || node.verificationReport.reasonCode !== detail.reasonCode || !node.repairOf) return undefined
  // repairState describes the denial-time view; only this owner-read graph can say whether an attempt is still active.
  const related = graph.nodes.filter(candidate => candidate.repairOf?.graphRootTaskId === rootTaskId
    && candidate.repairOf.nodeKey === node.key && candidate.repairOf.taskId === node.taskId)
  const repairs = criterionId ? related.filter(candidate => candidate.repairOf!.criterionIds.includes(criterionId)) : []
  const hasPassedRepair = related.some(candidate => candidate.status === "completed" && candidate.repairReceipt !== undefined)
  return { detail, node, ...(criterionId ? { criterionId } : {}), repairs, hasPassedRepair }
}

export function matchRecoveryDetails(summary: TaskGraphRecoverySummary, graph: TaskGraphRecoveryCurrentGraph, rootTaskId: string): Readonly<{ items: readonly MatchedDetail[]; omitted: boolean }> | undefined {
  const matched: MatchedDetail[] = []
  for (const detail of summary.details) {
    const current = matchDetail(detail, graph, rootTaskId)
    if (!current) return matched.length || summary.omitted ? { items: matched, omitted: true } : undefined
    matched.push(current)
  }
  return matched.length || summary.omitted ? { items: matched, omitted: summary.omitted } : undefined
}

export function hasGroupedMissingRepairDetails(summary: TaskGraphRecoverySummary): boolean {
  const [first, second] = summary.details
  return summary.issue === "repair_receipt" && !summary.omitted && summary.details.length === 2
    && first?.nodeOrdinal === second?.nodeOrdinal && first?.criterionOrdinal !== second?.criterionOrdinal
    && summary.details.every(detail => detail.criterionOrdinal !== undefined && detail.status === "failed" && detail.repairState === "missing")
}

function priorRepairsLeaveOnly(
  graph: TaskGraphRecoveryCurrentGraph, target: TaskGraphCurrentNode, rootTaskId: string, remainingIds: readonly string[],
): boolean {
  const unresolved = new Set(target.verificationReport?.criteria.filter(check => check.status !== "passed").map(check => check.criterionId))
  let receipts = 0
  for (const node of graph.nodes) {
    if (node === target) continue
    const relation = node.repairOf
    if (!relation) {
      if (!node.verification || node.status !== "completed" || node.verificationReport?.status !== "passed") return false
      continue
    }
    // The full current parser already validates every receipt against its relation and exact passed report.
    if (relation.graphRootTaskId !== rootTaskId || relation.nodeKey !== target.key || relation.taskId !== target.taskId
      || node.status !== "completed" || !node.repairReceipt) return false
    for (const id of node.repairReceipt.criterionIds) if (!unresolved.delete(id)) return false
    receipts += 1
  }
  return receipts > 0 && unresolved.size === remainingIds.length && remainingIds.every(id => unresolved.has(id))
}

function visibleGroupedPlan(
  tools: readonly unknown[], graph: TaskGraphRecoveryCurrentGraph, target: TaskGraphCurrentNode, remainingIds: string[],
): boolean {
  if (tools.length > 128 || !target.verification) return false
  const plans = tools.filter(tool => {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) return false
    const name = Object.getOwnPropertyDescriptor(tool, "name")
    return name?.enumerable && name.value === "agent.plan"
  })
  if (plans.length !== 1) return false
  const inputSchema = Object.getOwnPropertyDescriptor(plans[0], "inputSchema")
  const schema: unknown = inputSchema?.enumerable ? inputSchema.value : undefined
  if (!TypeGuard.IsSchema(schema)) return false
  // Check that the request-visible contract supports both unchanged checks in a single Analyst repair.
  return Value.Check(schema, { expectedRevision: graph.revision, nodes: [{
    key: "grouped-repair", templateId: target.templateId, goal: "Repair both checks",
    successCriteria: ["Verify both checks"], dependsOn: target.dependsOn,
    verification: { ...target.verification, criteria: target.verification.criteria.filter(check => remainingIds.includes(check.id)) },
    repairOf: { nodeKey: target.key, taskId: target.taskId, criterionIds: remainingIds },
  }] })
}

export function lastSlotGroupedRepairAdvice(
  summary: TaskGraphRecoverySummary, matches: NonNullable<ReturnType<typeof matchRecoveryDetails>>,
  graph: TaskGraphRecoveryCurrentGraph, rootTaskId: string, tools: readonly unknown[],
): string | undefined {
  if (!hasGroupedMissingRepairDetails(summary) || matches.omitted || matches.items.length !== 2
    || graph.capacity?.remaining !== 1 || graph.capacity.ordinaryRemaining !== 1 || graph.capacity.reserveActive
    || !graph.capacity.repairRecorded) return undefined
  const [first, second] = matches.items
  if (!first || !second) return undefined
  const target = first.node
  if (target !== second.node || target.repairOf || target.templateId !== "analyst" || target.verification?.role !== "analyst"
    || target.status !== "failed" || target.verificationReport?.status !== "failed"
    || first.repairs.length || second.repairs.length || !first.criterionId || !second.criterionId) return undefined
  const ids = [first.criterionId, second.criterionId]
  if (!priorRepairsLeaveOnly(graph, target, rootTaskId, ids) || !visibleGroupedPlan(tools, graph, target, ids)) return undefined

  return "The current graph has exactly one repair slot and shows only two remaining failed checks on Analyst node "
    + first.detail.nodeOrdinal + ", criteria " + first.detail.criterionOrdinal + " and " + second.detail.criterionOrdinal
    + ". If current evidence still warrants repair, the visible agent.plan may evaluate one grouped typed repair under expectedRevision "
    + graph.revision + " carrying both existing criteria unchanged. Preserve the verified prior work. The existing Step allowance, planner admission, independent verifier and final completion gate still apply."
}
