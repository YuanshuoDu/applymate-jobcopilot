import type { TaskGraphState } from "../planning/task-graph.js"
import { parseTaskGraphRepairReceipt, parseTaskGraphVerificationReport, taskGraphVerificationReportMatchesStatus, type TaskGraphScheduleInput } from "./task-graph-command-port.js"
import type { Queryable } from "./pg-store-persistence.js"
import { canonicalTaskGraphJson, parseTaskGraphSnapshot, taskGraphItemId, taskGraphSnapshot, type TaskGraphSnapshot } from "./task-graph-snapshot.js"
import type { TaskGraphSourceProvenance } from "./task-graph-pg-source-provenance.js"
import { collectTaskGraphRepairRetryExhaustedCriteria, findTaskGraphRepairRootTarget, type TaskGraphRepairRetryAttempt } from "./task-graph-repair-retry-witness.js"
import { createTaskGraphRepairRetryError, type TaskGraphRepairRetryBlock } from "./task-graph-repair-retry-feedback.js"
import { createRepairRepetitionEvidence } from "./task-graph-repair-repetition.js"
import { isTerminalSubagentStatus } from "./types.js"

export async function validateTaskGraphRepairTargets(
  client: Queryable, input: TaskGraphScheduleInput, current: TaskGraphState, priorTaskIds: ReadonlyMap<string, string>,
  provenance?: Partial<Pick<TaskGraphSourceProvenance, "sourceInputCheckpointByNodeKey" | "currentInputCheckpoint">>,
): Promise<void> {
  const proposals = input.proposal.nodes.filter(node => node.repairOf)
  if (!proposals.length) return
  const scope = input.scope
  const stored = await client.query(`SELECT item."content" FROM "agent_items" AS item
    JOIN "agent_sessions" AS session ON session."id" = item."sessionId"
    JOIN "agent_turns" AS turn ON turn."id" = item."turnId" AND turn."sessionId" = item."sessionId"
    WHERE item."id" = $1 AND item."sessionId" = $2 AND item."turnId" = $3 AND item."taskId" = $4
      AND item."type" = 'task_graph' AND session."userId" = $5 AND turn."userId" = $5 FOR UPDATE OF item`,
  [taskGraphItemId(scope.parentTaskId), scope.sessionId, scope.turnId, scope.parentTaskId, scope.userId])
  const snapshot = stored.rows[0] ? parseTaskGraphSnapshot((stored.rows[0] as Record<string, unknown>).content) : undefined
  if (!snapshot || canonicalTaskGraphJson(snapshot) !== canonicalTaskGraphJson(taskGraphSnapshot(current, priorTaskIds))) throw new Error("task_graph_repair_snapshot_invalid")
  assertNoLineageRepairConflict(snapshot.nodes, current.nodes, proposals, scope.rootTaskId)
  const retryBlocks: TaskGraphRepairRetryBlock[] = []
  let repetitionFacts: Parameters<typeof createRepairRepetitionEvidence>[0] | undefined
  let canReportPositions = true
  for (const [nodeIndex, proposal] of input.proposal.nodes.entries()) {
    if (!proposal.repairOf) continue
    const relation = proposal.repairOf!
    const target = snapshot.nodes.find(node => node.key === relation.nodeKey)
    const ids = target?.verification?.criteria.map(item => item.id) ?? []
    if (relation.graphRootTaskId !== scope.rootTaskId || !target || target.taskId !== relation.taskId
      || target.verificationDisposition !== "typed" || !target.verification || !ids.length) throw new Error("task_graph_repair_target_unresolved")
    const result = await client.query(`SELECT task."id", task."status", task."role", task."failureReason", task."result",
        task."rootTaskId", task."parentTaskId", task."sessionId", task."turnId"
      FROM "sub_agent_tasks" AS task JOIN "agent_sessions" AS session ON session."id" = task."sessionId"
      JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId"
      WHERE task."id" = $1 AND task."sessionId" = $2 AND task."turnId" = $3 AND task."rootTaskId" = $4
        AND task."parentTaskId" = $5 AND session."userId" = $6 AND turn."userId" = $6 FOR UPDATE OF task`,
    [target.taskId, scope.sessionId, scope.turnId, scope.rootTaskId, scope.parentTaskId, scope.userId])
    const row = result.rows[0] as Record<string, unknown> | undefined
    const report = parseTaskGraphVerificationReport(object(row?.result)?.taskGraphVerificationReport, ids)
    if (!row || row.id !== relation.taskId || row.status !== "failed" || row.role !== input.templates[proposal.templateId]?.role
      || row.rootTaskId !== scope.rootTaskId || row.parentTaskId !== scope.parentTaskId || row.sessionId !== scope.sessionId
      || row.turnId !== scope.turnId || !report || !taskGraphVerificationReportMatchesStatus(report, "failed")
      || row.failureReason !== `task_graph_verification_${report.status}`) throw new Error("task_graph_repair_target_unresolved")
    const statuses = new Map(report.criteria.map(item => [item.criterionId, item.status] as const))
    if (!relation.criterionIds.every(id => statuses.get(id) === "failed" || statuses.get(id) === "unverified")) throw new Error("task_graph_repair_criteria_resolved")
    const relationIds = new Set(relation.criterionIds)
    const inheritedGuards = (proposal.verification?.criteria ?? []).filter(item => !relationIds.has(item.id))
    if (inheritedGuards.some(item => statuses.get(item.id) !== "passed")) throw new Error("task_graph_repair_target_unresolved")
    const rootTarget = findTaskGraphRepairRootTarget(target, snapshot.nodes, scope.rootTaskId)
    if (!rootTarget) throw new Error("task_graph_repair_target_unresolved")
    const priorRepairs = snapshot.nodes.filter(node => node.repairOf
      && findTaskGraphRepairRootTarget(node, snapshot.nodes, scope.rootTaskId) === rootTarget)
    if (priorRepairs.length) {
      const attempts = await loadPriorRepairAttempts(client, scope, priorRepairs, provenance)
      if (hasResolvingRepairReceipt(priorRepairs, attempts, relation.criterionIds)) throw new Error("task_graph_repair_criteria_resolved")
      const assessment = await collectTaskGraphRepairRetryExhaustedCriteria({ client, input, rootTarget, proposal, graphNodes: snapshot.nodes,
        priorAttempts: attempts, currentInputCheckpoint: provenance?.currentInputCheckpoint,
        sourceInputCheckpointByNodeKey: provenance?.sourceInputCheckpointByNodeKey })
      if (assessment.exhaustedCriterionIds.length) {
        canReportPositions &&= assessment.canReportPositions
        if (assessment.canReportPositions) {
          retryBlocks.push({ nodeIndex, criterionIndexes: relation.criterionIds.flatMap((id, index) =>
            assessment.exhaustedCriterionIds.includes(id) ? [index] : []) })
          if (input.proposal.nodes.length === 1 && nodeIndex === 0) {
            repetitionFacts = { proposal: input.proposal, scope, graphRevision: current.revision, expectedRevision: input.proposal.expectedRevision,
              currentInputCheckpoint: provenance?.currentInputCheckpoint, target, rootTarget, proposalNode: proposal,
              template: input.templates[proposal.templateId]!, exhaustedCriterionIds: assessment.exhaustedCriterionIds }
          }
        }
      }
    }
  }
  if (retryBlocks.length || !canReportPositions) {
    const onlySingleRepair = canReportPositions && input.proposal.nodes.length === 1 && retryBlocks.length === 1
      && retryBlocks[0]?.nodeIndex === 0 && input.proposal.nodes[0]?.repairOf
      && input.rootSuccessCriteria === undefined && input.replaceUnstarted === undefined
      && input.replaceBranch === undefined && input.replaceOperationalFailure === undefined
    const repetitionEvidence = onlySingleRepair && repetitionFacts ? createRepairRepetitionEvidence(repetitionFacts) : undefined
    throw createTaskGraphRepairRetryError(input.proposal, canReportPositions ? retryBlocks : [], repetitionEvidence)
  }
}

function assertNoLineageRepairConflict(
  nodes: TaskGraphSnapshot["nodes"], currentNodes: TaskGraphState["nodes"],
  proposals: readonly TaskGraphScheduleInput["proposal"]["nodes"][number][], rootTaskId: string,
): void {
  const claimed = new Set<string>()
  const statuses = new Map(currentNodes.map(node => [`${node.key}\0${node.taskId ?? ""}`, node.status] as const))
  for (const proposal of proposals) {
    const relation = proposal.repairOf, target = relation && nodes.find(node => node.key === relation.nodeKey && node.taskId === relation.taskId)
    const root = target && findTaskGraphRepairRootTarget(target, nodes, rootTaskId)
    if (!relation || !root) continue
    for (const criterionId of relation.criterionIds) {
      const key = `${root.key}\0${root.taskId}\0${criterionId}`
      if (claimed.has(key) || nodes.some(node => {
        const status = statuses.get(`${node.key}\0${node.taskId}`)
        return node.repairOf?.criterionIds.includes(criterionId) && (!status || !isTerminalSubagentStatus(status))
          && findTaskGraphRepairRootTarget(node, nodes, rootTaskId) === root
      })) {
        throw Object.assign(new Error("Overlapping TaskGraph repair"), { code: "task_graph_repair_conflict" })
      }
      claimed.add(key)
    }
  }
}

async function loadPriorRepairAttempts(
  client: Queryable, scope: TaskGraphScheduleInput["scope"], repairs: TaskGraphSnapshot["nodes"],
  provenance?: Partial<Pick<TaskGraphSourceProvenance, "sourceInputCheckpointByNodeKey">>,
): Promise<TaskGraphRepairRetryAttempt[]> {
  const result = await client.query(`SELECT task."id", task."status", task."result", task."context" FROM "sub_agent_tasks" AS task
    JOIN "agent_sessions" AS session ON session."id" = task."sessionId"
    JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId"
    WHERE task."id" = ANY($1::text[]) AND task."sessionId" = $2 AND task."turnId" = $3
      AND task."rootTaskId" = $4 AND task."parentTaskId" = $5 AND turn."rootTaskId" = $4
      AND session."userId" = $6 AND turn."userId" = $6 FOR SHARE OF task`,
  [repairs.map(node => node.taskId), scope.sessionId, scope.turnId, scope.rootTaskId, scope.parentTaskId, scope.userId])
  const byId = new Map(result.rows.map(value => { const row = value as Record<string, unknown>; return [String(row.id), row] as const }))
  if (byId.size !== repairs.length) throw new Error("task_graph_repair_target_scope_invalid")
  return repairs.map(node => {
    const row = byId.get(node.taskId)!
    return { node, status: String(row.status), result: row.result, context: row.context,
      checkpoint: provenance?.sourceInputCheckpointByNodeKey?.get(node.key) }
  })
}

function hasResolvingRepairReceipt(
  repairs: TaskGraphSnapshot["nodes"], attempts: readonly TaskGraphRepairRetryAttempt[], criterionIds: readonly string[],
): boolean {
  const byId = new Map(attempts.map(attempt => [attempt.node.taskId, attempt] as const))
  for (const repair of repairs) {
    const attempt = byId.get(repair.taskId)!, ids = repair.verification?.criteria.map(item => item.id) ?? []
    const resultValue = object(attempt.result)
    const report = parseTaskGraphVerificationReport(resultValue?.taskGraphVerificationReport, ids)
    const receipt = parseTaskGraphRepairReceipt(resultValue?.taskGraphRepairReceipt, {
      repairOf: repair.repairOf, repairNodeKey: repair.key, repairTaskId: repair.taskId, report,
    })
    if (attempt.status === "completed" && report?.status === "passed" && taskGraphVerificationReportMatchesStatus(report, "completed")
      && receipt?.criterionIds.some(id => criterionIds.includes(id))) return true
  }
  return false
}

function object(value: unknown): Record<string, unknown> | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return null } })() : value
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
}
