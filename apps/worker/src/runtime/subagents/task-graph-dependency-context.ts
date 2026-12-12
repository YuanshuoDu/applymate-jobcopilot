import { parseTaskGraphRepairReceipt, parseTaskGraphVerificationReport, taskGraphVerificationReportMatchesStatus,
  type TaskGraphRepairReceipt, type TaskGraphVerificationReport } from "./task-graph-command-port.js"
import type { TaskGraphSourceIntent } from "./task-graph-pg-source-provenance.js"
import type { TaskGraphSnapshot } from "./task-graph-snapshot.js"
import type { GraphIdentityScope, GraphTaskRow } from "./task-graph-pg-state.js"
import { parseDependencyResultRecord } from "./task-graph-dependency-context-projection.js"

export { materializeTaskGraphDependencyContext, writerArtifactReferenceFromTaskContext,
  TASK_GRAPH_DEPENDENCY_CONTEXT_BYTE_LIMIT, TASK_GRAPH_DEPENDENCY_RESULT_BYTE_LIMIT } from "./task-graph-dependency-context-projection.js"

export function resolveTaskGraphRepairDependencies(snapshot: TaskGraphSnapshot, tasks: ReadonlyMap<string, GraphTaskRow>, rootTaskId: string): { satisfied: string[]; pending: string[] } {
  const unresolved = new Map<string, Set<string>>(), coverage = new Map<string, Map<string, number>>(), byKey = new Map(snapshot.nodes.map(node => [node.key, node] as const))
  for (const node of snapshot.nodes) {
    const task = tasks.get(node.taskId), ids = node.verification?.criteria.map(item => item.id) ?? [], result = parseDependencyResultRecord(task?.result)
    const report = node.verificationDisposition === "typed" ? parseTaskGraphVerificationReport(result?.taskGraphVerificationReport, ids) : undefined
    const evidenceBound = typeof report?.evidenceDigest === "string" && /^[a-f0-9]{64}$/.test(report.evidenceDigest)
    const unresolvedCriteria = report?.criteria.filter(item => item.status !== "passed").map(item => item.criterionId) ?? []
    const recoverableGap = evidenceBound || (report?.status === "unverified" && report.evidenceDigest === null)
    if (task?.status === "failed" && report && recoverableGap
      && taskGraphVerificationReportMatchesStatus(report, task.status) && task.failureReason === `task_graph_verification_${report.status}`) {
      if (unresolvedCriteria.length) { unresolved.set(node.key, new Set(unresolvedCriteria)); coverage.set(node.key, new Map()) }
    }
  }
  for (const repair of snapshot.nodes) {
    const relation = repair.repairOf, target = relation && byKey.get(relation.nodeKey), task = tasks.get(repair.taskId), ids = repair.verification?.criteria.map(item => item.id) ?? [], result = parseDependencyResultRecord(task?.result)
    const report = repair.verificationDisposition === "typed" ? parseTaskGraphVerificationReport(result?.taskGraphVerificationReport, ids) : undefined
    const receipt = parseTaskGraphRepairReceipt(result?.taskGraphRepairReceipt, { repairOf: relation, repairNodeKey: repair.key, repairTaskId: repair.taskId, report })
    const missing = relation && unresolved.get(relation.nodeKey), counts = relation && coverage.get(relation.nodeKey)
    if (!relation || !target || relation.graphRootTaskId !== rootTaskId || target.taskId !== relation.taskId || task?.status !== "completed"
      || task.failureReason !== null || !report || !taskGraphVerificationReportMatchesStatus(report, "completed")
      || !receipt || !missing || !counts || !relation.criterionIds.every(id => missing.has(id))) continue
    for (const id of receipt.criterionIds) counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  const satisfied: string[] = [], pending: string[] = []
  for (const [key, ids] of unresolved) {
    const counts = coverage.get(key)!
    if ([...ids].every(id => counts.get(id) === 1)) satisfied.push(key); else pending.push(key)
  }
  return { satisfied, pending }
}

export function isTaskGraphDependencyContextError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("task_graph_dependency_")
}

export type ScopedDependencyResult = GraphIdentityScope & Readonly<{
  key: string
  taskId: string
  status: string
  role: string
  expectedOutputSchema: unknown
  result: unknown
  failureReason?: string | null
  verificationDisposition?: TaskGraphSnapshot["nodes"][number]["verificationDisposition"]
  verification?: TaskGraphSnapshot["nodes"][number]["verification"]
  repairOf?: TaskGraphSnapshot["nodes"][number]["repairOf"]
  repairComposite?: true
  verificationReport?: TaskGraphVerificationReport
  repairLineage?: readonly (Pick<TaskGraphRepairReceipt, "criterionIds" | "evidenceDigest" | "verifierVersion"> & { resultDigest: string })[]
  sourceIntent?: TaskGraphSourceIntent
}>
