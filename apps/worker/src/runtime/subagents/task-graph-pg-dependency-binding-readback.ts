import type pg from "pg"
import {
  evaluateTaskGraphVerification,
  evaluateTaskGraphVerificationWithReverifiedEmptyAnalyst,
  taskGraphVerificationDependencyNodeKeys,
  TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION,
  type TaskGraphVerificationEvidenceProjection,
} from "../planning/task-graph-verification.js"
import type { GraphIdentityScope, LoadedGraph } from "./task-graph-pg-state.js"
import { emptyAnalystCoverageDigest, hasNoCurrentAttemptTaskGraphToolReceipts } from "./task-graph-empty-analyst-proof.js"
import { parseStoredTaskGraphVerificationReport, TASK_GRAPH_EMPTY_ANALYST_VERIFIER_VERSION } from "./task-graph-verification-report.js"
import { canonicalTaskGraphJson } from "./task-graph-snapshot.js"
import { readTaskGraphAnalystLocationAuthority, verifyCompletedTaskGraphAnalystLocation,
  verifyTaskGraphAnalystLocationDependencies } from "./task-graph-pg-analyst-location-verification.js"
import { loadTaskGraphVerificationReceipts } from "./task-graph-pg-verification-receipts.js"
import { loadTaskGraphDependencyResults } from "./task-graph-pg-dependency-context-loader.js"
import { taskGraphResultLineageKeys } from "./task-graph-repair-applicability.js"
import { validateRoleResult } from "./role-results.js"
import { taskGraphResultDigest, verifyCompletedTaskGraphNodeEvidence, type TaskGraphVerificationScope } from "./task-graph-pg-verification.js"
import { proveAnalystCoverageRepair } from "./task-graph-analyst-coverage-repair.js"
import { parseTaskGraphRepairReceipt } from "./task-graph-command-port.js"
import { taskGraphHasScoutJobDescriptionWitness, taskGraphJobDescriptionConflict, taskGraphJobDescriptionDependencyNodeKeys,
  taskGraphJobDescriptionWitnesses, type TaskGraphJobDescriptionWitnesses } from "./task-graph-job-description-proof.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>

/** Verifies private source bindings before any current graph projection or completion decision. */
export async function revalidateTaskGraphDependencyBindings(client: Queryable, scope: GraphIdentityScope, loaded: LoadedGraph): Promise<LoadedGraph> {
  const snapshot = loaded.snapshot
  if (!snapshot) return loaded
  const typedNodes = snapshot.nodes.filter(node => node.verificationDisposition === "typed" && node.verification)
  if (!typedNodes.length) return loaded
  const unavailable = new Set<string>()
  const inputThroughSequenceByNodeKey = new Map<string, bigint>()
  for (const node of typedNodes) {
    const task = loaded.tasks.get(node.taskId), result = parseObject(task?.result)
    const storedValue = parseObject(result?.taskGraphVerificationReport)
    const keys = taskGraphVerificationDependencyNodeKeys(node.verification!)
    const authority = node.templateId === "analyst" && task?.status === "completed"
      ? await readTaskGraphAnalystLocationAuthority(client, scope, loaded, node) : { status: "not_required" as const }
    if (authority.status === "invalid_required" || authority.status === "bound" && (!keys.length || !storedValue)) {
      throw new Error("task_graph_verification_report_invalid")
    }
    if (!keys.length && !storedValue?.dependencyBindings) continue
    if (!result || !Object.hasOwn(result, "taskGraphVerificationReport")) continue
    const report = parseStoredTaskGraphVerificationReport(result.taskGraphVerificationReport, node.verification!.criteria.map(item => item.id), keys)
    if (!report) throw new Error("task_graph_verification_report_invalid")
    if (authority.status === "bound" && report.status !== "passed") throw new Error("task_graph_verification_report_invalid")
    if (report.status !== "passed" && !report.dependencyBindings) continue
    const proof = await verifyTaskGraphAnalystLocationDependencies(client, scope, snapshot, node, authority)
    if (!proof || !report.dependencyBindings
      || canonicalTaskGraphJson(report.dependencyBindings) !== canonicalTaskGraphJson(proof.bindings)) {
      throw new Error("task_graph_verification_report_invalid")
    }
    if (authority.status === "bound") {
      const attemptCount = Number(task?.attemptCount)
      if (!task || task.role !== "analyst" || task.failureReason !== null || !Number.isSafeInteger(attemptCount) || attemptCount < 1
        || !await verifyCompletedTaskGraphAnalystLocation(client, { scope: { ...scope, taskId: node.taskId, attemptCount }, snapshot,
          node, authority, dependencies: proof, structuredResult: result.structuredResult, report })) {
        throw new Error("task_graph_verification_report_invalid")
      }
      continue
    }
    if (report.verifierVersion === TASK_GRAPH_EMPTY_ANALYST_VERIFIER_VERSION) {
      if (!task) throw new Error("task_graph_verification_report_invalid")
      await validateFailedEmptyAnalyst(client, scope, task, result, node, report, proof.projections, proof.bindings)
      continue
    }
    if (report.status === "passed") {
      if (!task) throw new Error("task_graph_verification_report_invalid")
      if (node.templateId === "analyst" && task.role === "analyst") {
        let conflict: boolean
        try {
          conflict = await hasPersistedAnalystDescriptionConflict(client, scope, task.id, Number(task.attemptCount),
            result.structuredResult, node, proof.projections, proof.jobDescriptionWitnesses)
        } catch { throw new Error("task_graph_verification_report_invalid") }
        if (conflict) {
          throw new Error("task_graph_verification_report_invalid")
        }
      }
      if (currentAnalystMatchesReport(task, result, node, report, proof.projections)) continue
      if (!parseTaskGraphRepairReceipt(result.taskGraphRepairReceipt, { repairOf: node.repairOf, repairNodeKey: node.key,
        repairTaskId: node.taskId, report }) || !task.attemptCount || !Number.isSafeInteger(task.attemptCount) || task.attemptCount < 1) {
        throw new Error("task_graph_verification_report_invalid")
      }
      const delta = await verifyCompletedTaskGraphNodeEvidence(client, { scope: { ...scope, taskId: node.taskId, attemptCount: task.attemptCount },
        snapshot, node, structuredResult: result.structuredResult, dependencies: proof.projections, scoutJobDescriptionWitnesses: proof.jobDescriptionWitnesses })
      const combined = await proveAnalystCoverageRepair(client, { phase: "readback", scope, graph: loaded, node, attemptCount: task.attemptCount, delta, scouts: proof })
      if (!combined || canonicalTaskGraphJson({ ...combined.evidence.report, dependencyBindings: proof.bindings }) !== canonicalTaskGraphJson(report)) {
        throw new Error("task_graph_verification_report_invalid")
      }
      const sourceKeys = [node.key, node.repairOf!.nodeKey]
      if (combined.current) {
        for (const key of taskGraphResultLineageKeys(snapshot, sourceKeys)) {
          const previous = inputThroughSequenceByNodeKey.get(key)
          if (previous === undefined || combined.inputThroughSequence < previous) inputThroughSequenceByNodeKey.set(key, combined.inputThroughSequence)
        }
      } else {
        for (const key of sourceKeys) unavailable.add(key)
      }
    }
  }
  const graph = projectCurrentTaskGraphResults(loaded, unavailable)
  for (const key of graph.state?.repairSatisfiedNodeKeys ?? []) {
    const target = snapshot.nodes.find(node => node.key === key)
    if (!target?.verification || !taskGraphVerificationDependencyNodeKeys(target.verification).length) continue
    const [composite] = await loadTaskGraphDependencyResults(client, scope, [key], snapshot.nodes, graph.state?.unavailableResultNodeKeys)
    if (!composite?.repairComposite) throw new Error("task_graph_verification_report_invalid")
  }
  return inputThroughSequenceByNodeKey.size ? { ...graph, currentAnalystRepairInputs: { scope, inputThroughSequenceByNodeKey } } : graph
}

function projectCurrentTaskGraphResults(loaded: LoadedGraph, sources: ReadonlySet<string>): LoadedGraph {
  const { snapshot, state } = loaded
  if (!sources.size || !snapshot || !state) return loaded
  const unavailable = taskGraphResultLineageKeys(snapshot, sources)
  return { ...loaded, state: { ...state, unavailableResultNodeKeys: unavailable,
    repairSatisfiedNodeKeys: state.repairSatisfiedNodeKeys?.filter(key => !unavailable.has(key)),
    repairPendingNodeKeys: state.repairPendingNodeKeys?.filter(key => !unavailable.has(key)) } }
}

async function hasPersistedAnalystDescriptionConflict(
  client: Queryable,
  scope: GraphIdentityScope,
  taskId: string,
  attemptCount: number,
  structuredResult: unknown,
  node: NonNullable<LoadedGraph["snapshot"]>["nodes"][number],
  dependencies: ReadonlyMap<string, TaskGraphVerificationEvidenceProjection>,
  scoutWitnesses: ReadonlyMap<string, TaskGraphJobDescriptionWitnesses>,
): Promise<boolean> {
  if (!node.verification || !Number.isSafeInteger(attemptCount) || attemptCount < 1) return false
  const analyst = validateRoleResult(structuredResult, "analyst")
  if (analyst.role !== "analyst") return false
  const requiredScoutNodeKeys = taskGraphJobDescriptionDependencyNodeKeys(node.verification)
  if (!taskGraphHasScoutJobDescriptionWitness({ analyst, dependencies, requiredScoutNodeKeys, scoutWitnesses })) return false
  const receipts = await loadTaskGraphVerificationReceipts(client, { ...scope, taskId, attemptCount })
  const analystWitnesses = taskGraphJobDescriptionWitnesses(receipts, analyst.findings.map(finding => finding.jobId), "analyst")
  return taskGraphJobDescriptionConflict({ analyst, dependencies, requiredScoutNodeKeys, scoutWitnesses, analystWitnesses })
}

async function validateFailedEmptyAnalyst(
  client: Queryable,
  scope: GraphIdentityScope,
  task: NonNullable<ReturnType<LoadedGraph["tasks"]["get"]>>,
  result: Row,
  node: NonNullable<LoadedGraph["snapshot"]>["nodes"][number],
  report: NonNullable<ReturnType<typeof parseStoredTaskGraphVerificationReport>>,
  dependencies: ReadonlyMap<string, TaskGraphVerificationEvidenceProjection>,
  dependencyBindings: Parameters<typeof emptyAnalystCoverageDigest>[0]["dependencyBindings"],
): Promise<void> {
  if (report.verifierVersion !== TASK_GRAPH_EMPTY_ANALYST_VERIFIER_VERSION || report.status !== "failed"
    || !node.verification || node.templateId !== "analyst" || task.role !== "analyst" || task.status !== "failed"
    || task.failureReason !== "task_graph_verification_failed" || !Number.isSafeInteger(task.attemptCount) || Number(task.attemptCount) < 1) {
    throw new Error("task_graph_verification_report_invalid")
  }
  let analyst: ReturnType<typeof validateRoleResult>
  try { analyst = validateRoleResult(result.structuredResult, "analyst") } catch { throw new Error("task_graph_verification_report_invalid") }
  if (analyst.role !== "analyst" || analyst.status !== "completed" || analyst.findings.length !== 0 || analyst.evidence.length !== 0) {
    throw new Error("task_graph_verification_report_invalid")
  }
  const resultDigest = taskGraphResultDigest(analyst)
  const dependencyNodeKeys = taskGraphVerificationDependencyNodeKeys(node.verification)
  const verificationScope: TaskGraphVerificationScope = { ...scope, taskId: node.taskId, attemptCount: Number(task.attemptCount) }
  if (resultDigest !== report.resultDigest || dependencyNodeKeys.length < 2
    || !await hasNoCurrentAttemptTaskGraphToolReceipts(client, verificationScope)) {
    throw new Error("task_graph_verification_report_invalid")
  }
  const projection: TaskGraphVerificationEvidenceProjection = {
    schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, role: "analyst", findings: [], evidenceIds: [],
  }
  const evaluation = evaluateTaskGraphVerificationWithReverifiedEmptyAnalyst(node.verification, projection, dependencies)
  if (evaluation.status !== "failed" || canonicalTaskGraphJson({ status: evaluation.status, reasonCode: evaluation.reasonCode, criteria: evaluation.criteria })
    !== canonicalTaskGraphJson({ status: report.status, reasonCode: report.reasonCode, criteria: report.criteria })) {
    throw new Error("task_graph_verification_report_invalid")
  }
  const digest = emptyAnalystCoverageDigest({ scope: verificationScope, node, resultDigest, dependencyNodeKeys, dependencyBindings })
  if (!digest || digest !== report.evidenceDigest) throw new Error("task_graph_verification_report_invalid")
}

function currentAnalystMatchesReport(
  task: NonNullable<ReturnType<LoadedGraph["tasks"]["get"]>>,
  result: Row,
  node: NonNullable<LoadedGraph["snapshot"]>["nodes"][number],
  report: NonNullable<ReturnType<typeof parseStoredTaskGraphVerificationReport>>,
  dependencies: ReadonlyMap<string, TaskGraphVerificationEvidenceProjection>,
): boolean {
  if (!node.verification || task.status !== "completed" || task.failureReason !== null || task.role !== "analyst") {
    throw new Error("task_graph_verification_report_invalid")
  }
  let analyst: ReturnType<typeof validateRoleResult>
  try { analyst = validateRoleResult(result.structuredResult, "analyst") } catch { throw new Error("task_graph_verification_report_invalid") }
  if (analyst.role !== "analyst" || analyst.status !== "completed"
    || taskGraphResultDigest(analyst) !== report.resultDigest) throw new Error("task_graph_verification_report_invalid")
  const projection: TaskGraphVerificationEvidenceProjection = {
    schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION,
    role: "analyst",
    findings: analyst.findings.map(({ jobId, score, evidenceIds }) => ({ jobId, score, evidenceIds })),
    evidenceIds: analyst.evidence.map(item => item.id),
  }
  const evaluation = evaluateTaskGraphVerification(node.verification, projection, dependencies)
  return evaluation.status === "passed" && canonicalTaskGraphJson(evaluation)
    === canonicalTaskGraphJson({ status: report.status, reasonCode: report.reasonCode, criteria: report.criteria })
}

function parseObject(value: unknown): Row | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return null } })() : value
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  try { const prototype = Object.getPrototypeOf(parsed); return prototype === Object.prototype || prototype === null ? parsed as Row : null } catch { return null }
}
