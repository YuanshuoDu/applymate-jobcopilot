export const TASK_GRAPH_FINAL_ANALYST_REPLACEMENT_STORAGE_SCHEMA = "agent-harness.v2.task-graph-sources.v5" as const
export type TaskGraphFinalAnalystReplacementPositions = Readonly<{
  originalNodeIndex: number
  repairNodeIndex: number
  replacementNodeIndex: number
}>
const DIGEST = /^[a-f0-9]{64}$/
const MAX_NODES = 11

/** Reconstructs only persisted facts already covered by terminal verification. */
export function taskGraphFinalAnalystReplacementFactsInput(
  rootTaskId: string, graph: unknown, taskRows: readonly unknown[], positions: TaskGraphFinalAnalystReplacementPositions,
): string | null {
  try {
    const snapshot = record(graph), { originalNodeIndex, repairNodeIndex, replacementNodeIndex } = positions
    if (!snapshot || !Array.isArray(snapshot.nodes) || snapshot.nodes.length > MAX_NODES || taskRows.length > MAX_NODES + 1
      || !validPositions(positions)) return null
    const snapshotNodes = snapshot.nodes
    const [original, repair, replacement] = [originalNodeIndex, repairNodeIndex, replacementNodeIndex].map(index => record(snapshotNodes[index]))
    if (!original || !repair || !replacement || !Array.isArray(original.dependsOn)
      || [original, repair, replacement].some(node => node.templateId !== "analyst" || node.verificationDisposition !== "typed")
      || Object.hasOwn(original, "repairOf") || Object.hasOwn(replacement, "repairOf")
      || canonical(original.verification) !== canonical(replacement.verification)
      || canonical(original.dependsOn) !== canonical(replacement.dependsOn)
      || canonical(original.dependsOn) !== canonical(repair.dependsOn)) return null
    const relation = record(repair.repairOf)
    if (!relation || relation.nodeKey !== original.key || relation.taskId !== original.taskId || relation.graphRootTaskId !== rootTaskId) return null
    const scouts = original.dependsOn.map(key => snapshotNodes.filter((raw: unknown) => record(raw)?.key === key).map(record))
    if (scouts.some(matches => matches.length !== 1 || matches[0]?.templateId !== "scout")
      || new Set(original.dependsOn).size !== scouts.length) return null
    const nodes = [original, repair, replacement, ...scouts.map(matches => matches[0]!)]
    const rows = nodes.map((node, index) => {
      const matches = taskRows.map(record).filter(task => task?.id === node.taskId)
      const task = matches[0], result = task && record(task.result), report = result && record(result.taskGraphVerificationReport)
      if (matches.length !== 1 || !task || !result || !report || !safeId(node.taskId) || !safeId(node.key)
        || !Number.isSafeInteger(task.attemptCount) || Number(task.attemptCount) < 1
        || task.role !== node.templateId || task.taskType !== (index < 3 ? "job_analysis" : "job_discovery")
        || task.status !== (index === 0 ? "failed" : "completed") || result.status !== "completed"
        || task.failureReason !== (index === 0 ? "task_graph_verification_failed" : null)
        || report.status !== (index === 0 ? "failed" : "passed")
        || !isDigest(report.resultDigest) || !isDigest(report.evidenceDigest)) return null
      const receipt = record(result.taskGraphRepairReceipt)
      if (index === 1 ? !receipt || receipt.targetTaskId !== original.taskId || receipt.repairTaskId !== repair.taskId
        || receipt.graphRootTaskId !== relation.graphRootTaskId || receipt.evidenceDigest !== report.evidenceDigest
        : Object.hasOwn(result, "taskGraphRepairReceipt")) return null
      return { id: task.id, attemptCount: task.attemptCount, status: task.status, failureReason: task.failureReason, result }
    })
    if (rows.some(row => !row) || new Set(nodes.map(node => node.taskId)).size !== nodes.length) return null
    const body = canonical({ positions, nodes, rows })
    return body.length <= 128 * 1024 ? `taskGraphFinalAnalystReplacementFacts:v1\0${body}` : null
  } catch { return null }
}

export function taskGraphFinalAnalystReplacementProofInput(input: Readonly<{
  finalItemId: string; graphRevision: number; rootTaskId: string;
  userId: string; sessionId: string; turnId: string;
  positions: TaskGraphFinalAnalystReplacementPositions; factsDigest: string
}>): string | null {
  if (![input.finalItemId, input.rootTaskId, input.userId, input.sessionId, input.turnId].every(safeId) || !Number.isSafeInteger(input.graphRevision) || input.graphRevision < 1
    || !validPositions(input.positions) || !isDigest(input.factsDigest)) return null
  return `taskGraphFinalAnalystReplacementProof:v1\0${canonical(input)}`
}

function isDigest(value: unknown): value is string { return typeof value === "string" && DIGEST.test(value) }
function safeId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)
}
function validPositions(value: TaskGraphFinalAnalystReplacementPositions): boolean {
  const { originalNodeIndex, repairNodeIndex, replacementNodeIndex } = value
  return [originalNodeIndex, repairNodeIndex, replacementNodeIndex].every(index => Number.isSafeInteger(index) && index >= 0 && index < MAX_NODES)
    && originalNodeIndex < repairNodeIndex && repairNodeIndex < replacementNodeIndex
}
function record(value: unknown): Record<string, unknown> | null {
  const parsed = typeof value === "string" ? JSON.parse(value) as unknown : value
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    && (Object.getPrototypeOf(parsed) === Object.prototype || Object.getPrototypeOf(parsed) === null) ? parsed as Record<string, unknown> : null
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  const object = value && typeof value === "object" ? record(value) : null
  if (object) return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${canonical(object[key])}`).join(",")}}`
  const text = JSON.stringify(value)
  if (text === undefined) throw new TypeError("task_graph_final_analyst_replacement_json_invalid")
  return text
}
