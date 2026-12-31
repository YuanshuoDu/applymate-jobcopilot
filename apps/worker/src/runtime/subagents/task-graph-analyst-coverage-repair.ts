import { createHash } from "node:crypto"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { projectAnalystCoverageShortfalls } from "../context/task-graph-analyst-coverage-context.js"
import { isValidTaskGraphRepairRelation } from "../planning/task-graph-repair-relation.js"
import { evaluateTaskGraphVerification, TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, taskGraphVerificationDependencyNodeKeys } from "../planning/task-graph-verification.js"
import type { Queryable } from "./pg-store-persistence.js"
import { proveInheritedCoverageRepairRootInput } from "./task-graph-analyst-coverage-root-input.js"
import type { TaskGraphCompletedDependencyProof } from "./task-graph-pg-completed-dependency-verification.js"
import { reverifyFailedTaskGraphNodeEvidence, taskGraphResultDigest, type TaskGraphPgVerificationResult } from "./task-graph-pg-verification.js"
import { loadTaskGraphSourceProvenance, parseTaskGraphSourceCheckpoint, taskGraphProposalCausationByNodeKey } from "./task-graph-pg-source-provenance.js"
import type { GraphIdentityScope, LoadedGraph } from "./task-graph-pg-state.js"
import { canonicalResultEvidenceIds, mergeRepairedRoleResults } from "./task-graph-repair-evidence-projection.js"
import { canonicalTaskGraphJson, parseTaskGraphSnapshot, type StoredTaskGraphNode } from "./task-graph-snapshot.js"
import { parseStoredTaskGraphVerificationReport, publicTaskGraphVerificationReport, TASK_GRAPH_VERIFIER_VERSION } from "./task-graph-verification-report.js"
import { validateRoleResult } from "./role-results.js"

type Row = Record<string, unknown>
type RepairInput = Readonly<{
  phase: "finish" | "readback"
  scope: GraphIdentityScope
  graph: LoadedGraph
  node: StoredTaskGraphNode
  attemptCount: number
  delta: TaskGraphPgVerificationResult
  scouts: TaskGraphCompletedDependencyProof
}>
type CoverageRepairProof = Readonly<{ current: boolean; inputThroughSequence: bigint; evidence: TaskGraphPgVerificationResult }>

const PROOF_DOMAIN = "agent-harness.v2.analyst-coverage-repair-evidence.v1"
const MAX_PLAN_RECEIPTS = 32
const DIGEST = /^[a-f0-9]{64}$/

function record(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined
}

function digest(value: unknown): string {
  return createHash("sha256").update(canonicalTaskGraphJson(value)).digest("hex")
}

function admits(payload: Row | undefined, node: StoredTaskGraphNode): boolean {
  const entries = record(payload?.receipt)?.nodes
  return Array.isArray(entries) && entries.some(raw => {
    const entry = record(raw)
    return entry?.key === node.key && entry.taskId === node.taskId
  })
}

function sourceAdmission(rows: readonly Row[], node: StoredTaskGraphNode, stepId: string | null | undefined) {
  if (!stepId) return undefined
  const matches = rows.filter(row => row.causationId === stepId && admits(record(row.payload), node))
  const row = matches[0], payload = record(row?.payload)
  if (matches.length !== 1 || typeof row?.id !== "string" || !row.id || typeof row.eventSequence !== "string"
    || !/^[1-9][0-9]{0,18}$/.test(row.eventSequence) || typeof payload?.fingerprint !== "string" || !DIGEST.test(payload.fingerprint)) return undefined
  const checkpoint = parseTaskGraphSourceCheckpoint(row.inputCursor, row.consumedInputIds)
  if (!checkpoint || !Array.isArray(row.consumedInputIds) || BigInt(row.eventSequence) <= checkpoint.inputThroughSequence) return undefined
  try {
    const approved = parseTaskGraphSnapshot(record(payload.item)?.content).nodes.find(value => value.key === node.key)
    if (!approved || canonicalTaskGraphJson(approved) !== canonicalTaskGraphJson(node)) return undefined
  } catch { return undefined }
  const consumedInputIds = row.consumedInputIds as readonly string[]
  return { checkpoint: { stepId, ordinal: row.stepOrdinal, consumedInputIds },
    binding: { nodeKey: node.key, taskId: node.taskId, planEventId: row.id, eventSequence: row.eventSequence,
      admittedRevision: payload.revision, planFingerprint: payload.fingerprint, stepId,
      inputThroughSequence: checkpoint.inputThroughSequence.toString(), consumedInputIdsDigest: digest([...consumedInputIds].sort()) } }
}

function failedCoverageTarget(graph: LoadedGraph, node: StoredTaskGraphNode) {
  const task = graph.tasks.get(node.taskId), contract = node.verification
  if (node.templateId !== "analyst" || node.verificationDisposition !== "typed" || node.repairOf || node.nativeDelegation
    || contract?.role !== "analyst" || task?.role !== "analyst" || task.taskType !== "job_analysis"
    || task.status !== "failed" || task.failureReason !== "task_graph_verification_failed"
    || !task.attemptCount || !Number.isSafeInteger(task.attemptCount) || task.attemptCount < 1) return undefined
  const result = record(task.result), structured = record(result?.structuredResult)
  if (result?.status !== "completed" || structured?.role !== "analyst" || !Array.isArray(structured.findings) || !structured.findings.length) return undefined
  const keys = taskGraphVerificationDependencyNodeKeys(contract)
  const report = parseStoredTaskGraphVerificationReport(result.taskGraphVerificationReport, contract.criteria.map(item => item.id), keys)
  const failed = report?.criteria.filter(item => item.status !== "passed")
  if (report?.verifierVersion !== TASK_GRAPH_VERIFIER_VERSION || report.status !== "failed" || report.dependencyBindings
    || failed?.length !== 1 || failed[0]?.reasonCode !== "criterion_not_met") return undefined
  const criterion = contract.criteria.find(item => item.id === failed[0]?.criterionId)
  if (criterion?.check.kind !== "findings_cover_each_scout_candidates_gte") return undefined
  return { node, contract, criterionId: criterion.id, check: criterion.check, keys, attemptCount: task.attemptCount,
    report: publicTaskGraphVerificationReport(report), structuredResult: structured }
}

async function repairAdmission(
  client: Queryable, scope: GraphIdentityScope, graph: LoadedGraph, node: StoredTaskGraphNode, sourceKeys: readonly string[],
) {
  if (!graph.item || !graph.snapshot) return undefined
  const { item, snapshot } = graph
  const selected = [node, ...sourceKeys.flatMap(key => snapshot.nodes.filter(source => source.key === key))]
  if (selected.length !== sourceKeys.length + 1) return undefined
  const selectors = selected.map(({ key, taskId }) => ({ key, taskId }))
  const { rows } = await client.query<Row>(`SELECT event."id", event."type", event."itemId", event."taskId", event."actor",
      event."correlationId", event."causationId", event."idempotencyKey", event."sequence"::text AS "eventSequence", event."payload",
      step."inputThroughSequence"::text AS "inputCursor", step."consumedInputIds", step."ordinal" AS "stepOrdinal",
      encode(sha256(convert_to(turn."input"::text, 'UTF8')), 'hex') AS "turnInputDigest",
      EXISTS (SELECT 1 FROM "agent_inputs" AS input WHERE input."sessionId" = event."sessionId"
        AND input."targetTurnId" = event."turnId" AND input."userId" = $1 AND input."delivery" IN ('steer', 'follow_up')
        AND (input."status" IN ('accepted', 'queued') OR input."acceptedSequence" > step."inputThroughSequence")) AS "newerInput"
    FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $1
    JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId" AND turn."userId" = $1
    JOIN "agent_items" AS graph ON graph."id" = event."itemId" AND graph."sessionId" = event."sessionId"
      AND graph."turnId" = event."turnId" AND graph."taskId" = event."taskId" AND graph."type" = 'task_graph' AND graph."revision" = $6
    LEFT JOIN "agent_steps" AS step ON step."id" = event."causationId" AND step."sessionId" = event."sessionId"
      AND step."turnId" = event."turnId" AND step."taskId" = event."taskId" AND step."attempt" = 1
    WHERE event."sessionId" = $2 AND event."turnId" = $3 AND event."taskId" = $4 AND event."itemId" = $5 AND turn."rootTaskId" = $4
      AND turn."source" = 'user' AND turn."executionMode" = 'canonical_task_graph' AND jsonb_typeof(turn."input") = 'object'
      AND NOT (turn."input" ? 'input') AND turn."input"->'intent' = $7::jsonb
      AND event."type" IN ('item.started', 'item.delta') AND event."payload"->>'kind' IN ('proposal', 'native_command')
      AND EXISTS (SELECT 1 FROM jsonb_array_elements($8::jsonb) AS selected("value")
        WHERE event."payload"->'receipt'->'nodes' @> jsonb_build_array(selected."value"))
    ORDER BY event."sequence" DESC LIMIT $9`,
  [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, item.id, item.revision,
    JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT), JSON.stringify(selectors), MAX_PLAN_RECEIPTS + 1])
  if (rows.length > MAX_PLAN_RECEIPTS) return undefined
  const causes = taskGraphProposalCausationByNodeKey(rows, item, snapshot, scope)
  const matching = rows.filter(row => row.causationId === causes.get(node.key) && admits(record(row.payload), node))
  const repairPlan = matching[0], payload = record(repairPlan?.payload), receipt = record(payload?.receipt)
  if (matching.length !== 1 || !repairPlan || typeof repairPlan.newerInput !== "boolean"
    || typeof repairPlan.turnInputDigest !== "string" || !DIGEST.test(repairPlan.turnInputDigest)
    || payload?.kind !== "proposal" || repairPlan.type !== "item.delta" || Object.hasOwn(payload, "observedRevision")
    || receipt?.status !== "accepted") return undefined
  const checkpoint = parseTaskGraphSourceCheckpoint(repairPlan.inputCursor, repairPlan.consumedInputIds)
  if (!checkpoint) return undefined
  let admittedSnapshotDigest: string
  try {
    const admitted = parseTaskGraphSnapshot(record(payload.item)?.content)
    if (selected.some(current => {
      const prior = admitted.nodes.find(source => source.key === current.key)
      return !prior || canonicalTaskGraphJson(prior) !== canonicalTaskGraphJson(current)
    })) return undefined
    admittedSnapshotDigest = digest(admitted)
  } catch { return undefined }
  const provenance = await loadTaskGraphSourceProvenance(client, scope, item, snapshot, rows)
  const inputThroughSequence = checkpoint.inputThroughSequence
  const sources = selected.flatMap(source => {
    if (provenance.sourceInputCheckpointByNodeKey.get(source.key)?.inputThroughSequence !== inputThroughSequence) return []
    const admission = sourceAdmission(rows, source, causes.get(source.key))
    return admission ? [admission] : []
  })
  const captured = sources[0]
  if (!captured || sources.length !== selected.length
    || sources.some(({ binding }) => binding.inputThroughSequence !== inputThroughSequence.toString())) return undefined
  const sameLocalInputs = sources.every(({ binding }) => binding.consumedInputIdsDigest === captured.binding.consumedInputIdsDigest)
  const inheritedRootInput = sameLocalInputs ? undefined
    : await proveInheritedCoverageRepairRootInput(client, scope, inputThroughSequence, sources.map(source => source.checkpoint))
  if (!sameLocalInputs && !inheritedRootInput) return undefined
  return { current: !repairPlan.newerInput, inputThroughSequence,
    binding: { graphItemId: item.id, admittedSnapshotDigest, sources: sources.map(source => source.binding),
      turnInputDigest: repairPlan.turnInputDigest, ...(inheritedRootInput && { inheritedRootInput }) } }
}

/** Rebuild the admission-time proof without including its current applicability in the persisted digest. */
export async function proveAnalystCoverageRepair(client: Queryable, input: RepairInput): Promise<CoverageRepairProof | undefined> {
  const { graph, node, delta, scouts, attemptCount } = input
  const { userId, sessionId, turnId, rootTaskId, parentTaskId } = input.scope
  const scope = { userId, sessionId, turnId, rootTaskId, parentTaskId }
  const snapshot = graph.snapshot, relation = node.repairOf
  const repairTask = graph.tasks.get(node.taskId)
  if (!snapshot || scope.parentTaskId !== scope.rootTaskId || graph.rootTaskId !== scope.rootTaskId
    || node.nativeDelegation || node.templateId !== "analyst"
    || node.verificationDisposition !== "typed" || relation?.graphRootTaskId !== scope.rootTaskId
    || repairTask?.role !== "analyst" || repairTask.taskType !== "job_analysis"
    || repairTask.attemptCount !== attemptCount || repairTask.failureReason !== null
    || relation.criterionIds.length !== 1 || delta.verified || delta.report.status !== "failed"
    || delta.report.reasonCode !== "criterion_not_met" || delta.report.verifierVersion !== TASK_GRAPH_VERIFIER_VERSION
    || delta.projection?.role !== "analyst" || !delta.projection.findings.length
    || !delta.report.evidenceDigest || !delta.report.resultDigest
    || !Number.isSafeInteger(attemptCount) || attemptCount < 1) return undefined
  const targetNode = snapshot.nodes.find(source => source.key === relation.nodeKey && source.taskId === relation.taskId)
  const target = targetNode && failedCoverageTarget(graph, targetNode)
  if (!target
    || relation.criterionIds[0] !== target.criterionId || !isValidTaskGraphRepairRelation(node, target.node)
    || !sameKeys(node.dependsOn, target.node.dependsOn)
    || !sameKeys(scouts.bindings.map(source => source.nodeKey), target.keys)
    || snapshot.nodes.filter(source => source.repairOf?.nodeKey === target.node.key && source.repairOf.taskId === target.node.taskId
      && source.repairOf.criterionIds.includes(target.criterionId)).length !== 1) return undefined
  const admission = await repairAdmission(client, scope, graph, node, [target.node.key, ...target.keys])
  if (!admission) return undefined
  if (input.phase === "finish" && (!admission.current || snapshot.nodes.some(source =>
    source !== targetNode && !graph.state?.unavailableResultNodeKeys?.has(source.key) && failedCoverageTarget(graph, source)))) {
    return undefined
  }
  const original = await reverifyFailedTaskGraphNodeEvidence(client, {
    scope: { ...scope, taskId: target.node.taskId, attemptCount: target.attemptCount },
    snapshot, node: target.node, structuredResult: target.structuredResult, dependencies: scouts.projections,
    scoutJobDescriptionWitnesses: scouts.jobDescriptionWitnesses,
  })
  if (original.projection?.role !== "analyst" || canonicalTaskGraphJson(original.report) !== canonicalTaskGraphJson(target.report)) return undefined
  const deficits = projectAnalystCoverageShortfalls(snapshot, target.check.dependencyNodeKeys, target.check.minimumPercent,
    original.projection, scouts.projections)
  if (deficits?.length !== 1) return undefined
  const visibleScouts = snapshot.nodes.filter(source => source.templateId === "scout" || source.nativeDelegation?.role === "scout")
  const source = visibleScouts[deficits[0]!.scoutNodePosition - 1]
  const group = source && scouts.projections.get(source.key)
  if (group?.role !== "scout") return undefined
  const candidateIds = new Set(group.candidates.map(item => item.jobId))
  const originalIds = new Set(original.projection.findings.map(item => item.jobId))
  if (delta.projection.findings.some(item => !candidateIds.has(item.jobId))
    || !delta.projection.findings.some(item => !originalIds.has(item.jobId))
    || conflictingDescriptions(original, delta)) return undefined

  try {
    const combined = mergeRepairedRoleResults([
      { result: validateRoleResult(original.structuredResult, "analyst"), criterionIds: [] },
      { result: validateRoleResult(delta.structuredResult, "analyst"), criterionIds: relation.criterionIds },
    ], target.node)
    if (combined.role !== "analyst" || combined.status !== "completed") return undefined
    const checked = evaluateTaskGraphVerification(target.contract, {
      schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, role: "analyst", findings: combined.findings,
      evidenceIds: canonicalResultEvidenceIds(combined),
    }, scouts.projections)
    const criterion = checked.criteria.find(item => item.criterionId === target.criterionId)
    if (checked.status !== "passed" || criterion?.status !== "passed") return undefined
    const evaluation = { status: "passed", reasonCode: "criteria_met", criteria: [criterion] } as const
    const evidenceDigest = digest({
      domain: PROOF_DOMAIN, scope, admission: admission.binding, criterionId: target.criterionId, scoutBindings: scouts.bindings,
      original: { taskId: target.node.taskId, nodeKey: target.node.key, attemptCount: target.attemptCount, report: original.report },
      repair: { taskId: node.taskId, nodeKey: node.key, attemptCount, report: delta.report },
      combinedResultDigest: taskGraphResultDigest(combined),
    })
    return { current: admission.current, inputThroughSequence: admission.inputThroughSequence,
      evidence: { ...delta, verified: true, evaluation, report: { ...delta.report, ...evaluation, evidenceDigest } } }
  } catch { return undefined }
}

function sameKeys(left: readonly string[], right: readonly string[]): boolean {
  return JSON.stringify([...left].sort()) === JSON.stringify([...right].sort())
}

function conflictingDescriptions(original: TaskGraphPgVerificationResult, delta: TaskGraphPgVerificationResult): boolean {
  const keys = new Set([...(original.jobDescriptionWitnesses?.keys() ?? []), ...(delta.jobDescriptionWitnesses?.keys() ?? [])])
  for (const key of keys) {
    const descriptions = new Set([...(original.jobDescriptionWitnesses?.get(key) ?? []), ...(delta.jobDescriptionWitnesses?.get(key) ?? [])])
    if (descriptions.size > 1) return true
  }
  return false
}
