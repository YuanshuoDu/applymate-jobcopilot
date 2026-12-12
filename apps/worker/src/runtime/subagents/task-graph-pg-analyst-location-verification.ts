import type pg from "pg"
import type { TaskGraphVerificationEvaluation, TaskGraphVerificationEvidenceProjection,
  TaskGraphVerificationReasonCode } from "../planning/task-graph-verification.js"
import { readObjectiveAnalystLocationPlanBinding } from "./task-graph-analyst-location-binding.js"
import { evaluateTaskGraphAnalystLocationConstraint } from "./task-graph-analyst-location-constraint.js"
import { verifyCompletedScoutDependencies, type TaskGraphCompletedDependencyProof } from "./task-graph-pg-completed-dependency-verification.js"
import type { GraphIdentityScope, LoadedGraph } from "./task-graph-pg-state.js"
import { verifyCompletedTaskGraphNodeEvidence, type TaskGraphPgVerificationResult,
  type TaskGraphVerificationScope } from "./task-graph-pg-verification.js"
import { canonicalTaskGraphJson, type StoredTaskGraphNode, type TaskGraphSnapshot } from "./task-graph-snapshot.js"
import type { TaskGraphStoredVerificationReport, TaskGraphVerificationDependencyBinding } from "./task-graph-verification-report.js"

type Queryable = Pick<pg.PoolClient, "query">
export type TaskGraphAnalystLocationAuthority =
  | Readonly<{ status: "not_required" }>
  | Readonly<{ status: "invalid_required" }>
  | Readonly<{ status: "bound"; selectedLocation: string; scoutBinding: TaskGraphVerificationDependencyBinding }>

type LocationVerificationInput = Readonly<{
  node: StoredTaskGraphNode
  authority: TaskGraphAnalystLocationAuthority
  dependencies: TaskGraphCompletedDependencyProof | null
}>

export async function readTaskGraphAnalystLocationAuthority(client: Queryable, scope: GraphIdentityScope,
  graph: Pick<LoadedGraph, "item" | "snapshot">, node: StoredTaskGraphNode,
): Promise<TaskGraphAnalystLocationAuthority> {
  const source = await readObjectiveAnalystLocationPlanBinding(client, scope, graph, node)
  if (source.kind === "absent") return { status: "not_required" }
  if (source.kind === "invalid") return { status: "invalid_required" }
  return { status: "bound", selectedLocation: source.binding.answer.selectedLocation, scoutBinding: source.binding.scout }
}

export function verifyTaskGraphAnalystLocationDependencies(client: Queryable, scope: GraphIdentityScope,
  snapshot: TaskGraphSnapshot, node: StoredTaskGraphNode, authority: TaskGraphAnalystLocationAuthority,
): Promise<TaskGraphCompletedDependencyProof | null> {
  return authority.status === "bound"
    ? verifyCompletedScoutDependencies(client, scope, snapshot, node, { expectedLocationBinding: authority.scoutBinding })
    : verifyCompletedScoutDependencies(client, scope, snapshot, node)
}

function unverified(baseline: TaskGraphVerificationEvaluation, reasonCode: TaskGraphVerificationReasonCode): TaskGraphVerificationEvaluation {
  return { status: "unverified", reasonCode,
    criteria: baseline.criteria.map(({ criterionId }) => ({ criterionId, status: "unverified", reasonCode })) }
}

/** Refine the existing Analyst membership criterion only after ordinary verification passes. */
export function evaluateTaskGraphPgAnalystLocation(input: LocationVerificationInput & Readonly<{
  baseline: TaskGraphVerificationEvaluation
  analystProjection?: TaskGraphVerificationEvidenceProjection
}>): TaskGraphVerificationEvaluation {
  const { baseline, authority, node, dependencies, analystProjection } = input
  if (authority.status === "not_required") return baseline
  if (authority.status === "invalid_required") return unverified(baseline, "canonical_evidence_invalid")
  if (baseline.status !== "passed") return baseline
  const { scoutBinding, selectedLocation } = authority
  const key = scoutBinding.nodeKey
  const membershipIds = node.verification?.criteria.flatMap(({ id, check }) =>
    check.kind === "findings_from_scout_dependency" && check.dependencyNodeKey === key ? [id] : []) ?? []
  if (node.templateId !== "analyst" || node.verificationDisposition !== "typed" || node.verification?.role !== "analyst"
    || !node.dependsOn.includes(key) || !membershipIds.length
    || membershipIds.some(id => !baseline.criteria.some(criterion => criterion.criterionId === id))) {
    return unverified(baseline, "contract_invalid")
  }
  const scoutProjection = dependencies?.projections.get(key)
  const scoutLocationCandidates = dependencies?.scoutLocationCandidatesByNodeKey?.get(key)
  if (!dependencies || !analystProjection || !scoutProjection || !scoutLocationCandidates) {
    return unverified(baseline, "canonical_evidence_missing")
  }
  if (dependencies.bindings.length !== 1 || canonicalTaskGraphJson(dependencies.bindings[0]) !== canonicalTaskGraphJson(scoutBinding)) {
    return unverified(baseline, "canonical_evidence_invalid")
  }
  const verdict = evaluateTaskGraphAnalystLocationConstraint({ selectedLocation, analystProjection, scoutProjection, scoutLocationCandidates })
  if (verdict.status === "passed") return baseline
  if (verdict.status === "unverified") return unverified(baseline, verdict.reasonCode)
  return { ...verdict, criteria: baseline.criteria.map(criterion => membershipIds.includes(criterion.criterionId)
    ? { criterionId: criterion.criterionId, ...verdict } : criterion) }
}

/** Write the location verdict in the existing report shape, with no private authority fields. */
export function refineTaskGraphAnalystLocationFinish(
  ordinary: TaskGraphPgVerificationResult, input: LocationVerificationInput,
): TaskGraphPgVerificationResult {
  const evaluation = evaluateTaskGraphPgAnalystLocation({ ...input, baseline: ordinary.evaluation, analystProjection: ordinary.projection })
  if (evaluation === ordinary.evaluation) return ordinary
  const report = { ...ordinary.report, ...evaluation }
  if (evaluation.status === "unverified") {
    return { ...ordinary, verified: false, evaluation, report: { ...report, evidenceDigest: null, resultDigest: null },
      structuredResult: undefined, persistDependencyBindings: false }
  }
  return { ...ordinary, verified: false, evaluation, report }
}

/** Rebuild the Analyst's own completed evidence and compare the entire stored report in the caller's transaction. */
export async function verifyCompletedTaskGraphAnalystLocation(client: Queryable,
  input: LocationVerificationInput & Readonly<{
    scope: TaskGraphVerificationScope
    snapshot: TaskGraphSnapshot
    structuredResult: unknown
    report: TaskGraphStoredVerificationReport
  }>,
): Promise<boolean> {
  const { authority, dependencies, scope, snapshot, node, structuredResult, report } = input
  if (authority.status !== "bound" || !dependencies || report.status !== "passed") return false
  const ordinary = await verifyCompletedTaskGraphNodeEvidence(client, { scope, snapshot, node, structuredResult,
    dependencies: dependencies.projections, dependencyBindings: dependencies.bindings,
    scoutJobDescriptionWitnesses: dependencies.jobDescriptionWitnesses })
  const verified = refineTaskGraphAnalystLocationFinish(ordinary, input)
  return verified.verified && verified.report.status === "passed"
    && canonicalTaskGraphJson({ ...verified.report, dependencyBindings: dependencies.bindings }) === canonicalTaskGraphJson(report)
}
