import type pg from "pg"
import { sameTaskGraphFinalAnalystFreshPlanContracts } from "@jobcopilot/agent-protocol"
import { taskGraphVerificationDependencyNodeKeys, type TaskGraphVerificationContract } from "../planning/task-graph-verification.js"
import { evaluateTaskGraphObjectiveCoverage, type TaskGraphObjectiveCoverageResult } from "../planning/task-graph-objective-coverage.js"
import type { TaskGraphObjectiveLineageNode } from "../planning/task-graph-objective-lineage.js"
import type { TaskGraphScheduleInput } from "./task-graph-command-port.js"
import { assertSteeringReconciliationCall } from "./steering-reconciliation-history.js"
import { parseTaskGraphRepairReceipt, type TaskGraphVerificationReport } from "./task-graph-command-port.js"
import { parseSteeringReconciliationReceipt, steeringReconciliationIdempotencyKey,
  type PreparedSteeringReconciliation } from "./steering-reconciliation-contract.js"
import { readSteeringReconciliationState } from "./steering-reconciliation-read.js"
import { loadTaskGraph, type GraphIdentityScope, type LoadedGraph } from "./task-graph-pg-state.js"
import { proveAnalystCoverageRepair } from "./task-graph-analyst-coverage-repair.js"
import { verifyCompletedScoutDependencies } from "./task-graph-pg-completed-dependency-verification.js"
import { reverifyFailedTaskGraphNodeEvidence, verifyCompletedTaskGraphNodeEvidence } from "./task-graph-pg-verification.js"
import { canonicalTaskGraphJson, parseTaskGraphSnapshot, type StoredTaskGraphNode, type TaskGraphSnapshot } from "./task-graph-snapshot.js"
import { parseStoredTaskGraphVerificationReport, type TaskGraphStoredVerificationReport } from "./task-graph-verification-report.js"

type Client = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type Pair = Readonly<{ original: StoredTaskGraphNode; repair: StoredTaskGraphNode; scouts: readonly StoredTaskGraphNode[] }>
type Group = Readonly<{ analyst: StoredTaskGraphNode; scouts: readonly StoredTaskGraphNode[] }>
type Input = Readonly<{
  client: Client; input: TaskGraphScheduleInput; nodes: readonly TaskGraphObjectiveLineageNode[]
  provenance?: Pick<LoadedGraph, "sourceInputCheckpointByNodeKey" | "currentInputCheckpoint">
  prepared?: PreparedSteeringReconciliation; snapshot?: TaskGraphSnapshot
}>

/** Returns null outside the narrow consumed non-location steer replacement case. */
export async function evaluateTaskGraphFreshPlanObjectiveCoverage(input: Input): Promise<TaskGraphObjectiveCoverageResult | null> {
  const requirements = input.input.verificationRequirements, prepared = input.prepared
  if (!prepared || !input.snapshot || !input.provenance || requirements?.status !== "valid"
    || !requirements.requirements.some(requirement => requirement.kind === "candidate_count_gte")
    || !input.nodes.some(node => node.repairOf)) return null
  let preview: TaskGraphSnapshot
  try { preview = parseTaskGraphSnapshot(input.snapshot) } catch { return null }
  const groups = freshGroups(input.input, preview)
  if (!groups.length) return null

  const scope = input.input.scope
  const state = await readSteeringReconciliationState(input.client, scope)
  const currentInput = preparedInput(prepared, state, scope, input.input.proposal.expectedRevision)
  if (!currentInput) return unavailable()
  const callSequence = await assertSteeringReconciliationCall(input.client, scope, prepared.callId, "revise", prepared.expectedRevision)
  if (callSequence === null || callSequence <= currentInput.acceptedSequence) return unavailable()

  const loaded = await loadTaskGraph(input.client, scope, true, { includeSourceProvenance: true,
    currentStepId: scope.stepId, currentStepAttempt: 1 })
  if (!currentGraph(loaded, scope, prepared, input.input.proposal.expectedRevision, input.provenance, currentInput.acceptedSequence)
    || !samePersistedPreview(loaded.snapshot!, preview)) return unavailable()
  const pairs = historicalPairs(loaded, scope.rootTaskId)
  const matches = pairs.flatMap(pair => groups.flatMap(group => sameTaskGraphFinalAnalystFreshPlanContracts(
    pair.original, group.analyst, pair.scouts, group.scouts) ? [{ pair, group }] : []))
  if (matches.length !== 1) return null
  const { pair, group } = matches[0]!
  if (!await verifiedHistoricalPair(input.client, scope, loaded, pair, currentInput.acceptedSequence)) return unavailable()
  const excluded = new Set([pair.original.key, pair.repair.key, ...pair.scouts.map(node => node.key)])
  const excludedTaskIds = new Set([pair.original.taskId, pair.repair.taskId, ...pair.scouts.map(node => node.taskId)])
  if (retainedSourceReference(preview, excluded, excludedTaskIds)) return unavailable()
  const retained = input.nodes.filter(node => !excluded.has(node.key))
  if (excluded.size !== pair.scouts.length + 2 || !retained.some(node => node.key === group.analyst.key)) return unavailable()
  return evaluateTaskGraphObjectiveCoverage(requirements, retained, input.input.templates, scope.rootTaskId)
}

function preparedInput(prepared: PreparedSteeringReconciliation, state: Awaited<ReturnType<typeof readSteeringReconciliationState>>,
  scope: TaskGraphScheduleInput["scope"], expectedRevision: number): { acceptedSequence: bigint } | null {
  const receipt = parseSteeringReconciliationReceipt(prepared.receipt, scope)
  const ids = state.unresolvedInputs, current = ids[0]
  if (!receipt || prepared.decision !== "revise" || receipt.decision !== "revise" || receipt.schemaVersion !== "agent-harness.v2.plan-reconciliation.v1"
    || Object.keys(prepared).sort().join(",") !== "callId,decision,expectedRevision,idempotencyKey,inputThroughSequence,receipt,resultingRevision,scope,steerInputIds"
    || !sameScope(prepared.scope, scope) || prepared.expectedRevision !== expectedRevision || state.currentRevision !== expectedRevision
    || prepared.resultingRevision !== expectedRevision + 1 || receipt.observedRevision !== expectedRevision || receipt.resultingRevision !== expectedRevision + 1
    || receipt.stepId !== scope.stepId || receipt.steerInputIds.length !== 1 || prepared.steerInputIds.length !== 1
    || receipt.steerInputIds[0] !== prepared.steerInputIds[0] || !receipt.steerInputIds[0]
    || receipt.inputCheckpoint.throughSequence !== prepared.inputThroughSequence.toString()
    || prepared.inputThroughSequence !== state.decisionInputThroughSequence || state.decisionStepId !== scope.stepId
    || state.agendaPlanRevision !== expectedRevision || ids.length !== 1 || !current || current.id !== prepared.steerInputIds[0]
    || current.status !== "consumed" || current.consumedByStepId !== scope.stepId || current.acceptedSequence > prepared.inputThroughSequence
    || (state.lastReconciledInputThroughSequence !== undefined && state.lastReconciledInputThroughSequence >= current.acceptedSequence)
    || (state.latestUserRevision !== undefined && state.latestUserRevision.inputThroughSequence >= current.acceptedSequence)
    || prepared.idempotencyKey !== steeringReconciliationIdempotencyKey(scope, prepared.callId)) return null
  return { acceptedSequence: current.acceptedSequence }
}

function sameScope(left: PreparedSteeringReconciliation["scope"], right: TaskGraphScheduleInput["scope"]): boolean {
  return Object.keys(left).sort().join(",") === "parentAttemptCount,parentLeaseOwner,parentTaskId,rootTaskId,sessionId,stepId,turnId,turnLeaseOwner,turnLeaseVersion,userId"
    && canonicalTaskGraphJson(left) === canonicalTaskGraphJson(right)
}

function currentGraph(loaded: LoadedGraph, scope: GraphIdentityScope, prepared: PreparedSteeringReconciliation,
  expectedRevision: number, provenance: NonNullable<Input["provenance"]>, acceptedSequence: bigint): boolean {
  return scope.parentTaskId === scope.rootTaskId && loaded.discoveryTurnEligibility === "ordinary"
    && loaded.rootTaskId === scope.rootTaskId && loaded.item?.revision === expectedRevision
    && loaded.state?.revision === expectedRevision && loaded.snapshot !== null && loaded.item?.id.length > 0
    && loaded.currentInputCheckpoint?.inputThroughSequence === prepared.inputThroughSequence
    && provenance.currentInputCheckpoint?.inputThroughSequence === prepared.inputThroughSequence
    && prepared.inputThroughSequence >= acceptedSequence && loaded.sourceInputCheckpointByNodeKey !== undefined
}

function freshGroups(input: TaskGraphScheduleInput, preview: TaskGraphSnapshot): Group[] {
  const proposed = new Map<string, StoredTaskGraphNode>()
  for (const candidate of input.proposal.nodes) {
    const node = preview.nodes.find(value => value.key === candidate.key)
    if (!node || !sameProposal(candidate, node) || proposed.has(node.key)) return []
    proposed.set(node.key, node)
  }
  const proposedScouts = [...proposed.values()].filter(isScout)
  const groups: Group[] = []
  for (const analyst of proposed.values()) {
    if (!isAnalyst(analyst) || analyst.repairOf || analyst.nativeDelegation || analyst.dependsOn.length < 2 || analyst.dependsOn.length > 8) continue
    const scouts = analyst.dependsOn.map(key => proposed.get(key))
    if (scouts.some(node => !node || !isScout(node) || node.repairOf || node.nativeDelegation || node.dependsOn.length !== 0)) continue
    const ordered = scouts as StoredTaskGraphNode[]
    if (proposed.size !== ordered.length + 1 || proposedScouts.length !== ordered.length
      || !sameKeys(proposedScouts.map(node => node.key), ordered.map(node => node.key))) continue
    groups.push({ analyst, scouts: ordered })
  }
  return groups
}

function sameProposal(proposal: TaskGraphScheduleInput["proposal"]["nodes"][number], node: StoredTaskGraphNode): boolean {
  return proposal.key === node.key && proposal.templateId === node.templateId && proposal.goal === node.goal
    && canonicalTaskGraphJson(proposal.successCriteria) === canonicalTaskGraphJson(node.successCriteria)
    && canonicalTaskGraphJson(proposal.dependsOn) === canonicalTaskGraphJson(node.dependsOn)
    && sameOptional(proposal.verification, node.verification) && sameOptional(proposal.repairOf, node.repairOf)
}

function historicalPairs(loaded: LoadedGraph, rootTaskId: string): Pair[] {
  const snapshot = loaded.snapshot
  if (!snapshot) return []
  const pairs: Pair[] = []
  for (const original of snapshot.nodes.filter(node => isAnalyst(node) && !node.repairOf && !node.nativeDelegation)) {
    const contract = original.verification as TaskGraphVerificationContract
    const targets = contract.criteria.filter(criterion => criterion.check.kind === "findings_cover_each_scout_candidates_gte")
    if (targets.length !== 1 || !sameKeys(original.dependsOn, targets[0]!.check.kind === "findings_cover_each_scout_candidates_gte"
      ? targets[0]!.check.dependencyNodeKeys : [])) continue
    const scouts = original.dependsOn.map(key => snapshot.nodes.find(node => node.key === key))
    if (scouts.length < 2 || scouts.length > 8 || scouts.some(node => !node || !isScout(node) || node.repairOf || node.nativeDelegation || node.dependsOn.length)) continue
    const linked = snapshot.nodes.filter(node => node.repairOf?.graphRootTaskId === rootTaskId
      && node.repairOf.nodeKey === original.key && node.repairOf.taskId === original.taskId)
    if (linked.length !== 1) continue
    const repair = linked[0]!
    if (!isAnalyst(repair) || repair.nativeDelegation || !sameKeys(repair.dependsOn, original.dependsOn)
      || repair.repairOf?.criterionIds.length !== 1 || repair.repairOf.criterionIds[0] !== targets[0]!.id) continue
    const repairContract = repair.verification
    if (!repairContract || repairContract.criteria.length !== 1
      || canonicalTaskGraphJson(repairContract.criteria[0]) !== canonicalTaskGraphJson(targets[0])) continue
    const originalTask = loaded.tasks.get(original.taskId), repairTask = loaded.tasks.get(repair.taskId)
    if (originalTask?.status !== "failed" || originalTask.failureReason !== "task_graph_verification_failed"
      || repairTask?.status !== "completed" || repairTask.failureReason !== null) continue
    pairs.push({ original, repair, scouts: scouts as StoredTaskGraphNode[] })
  }
  return pairs
}

async function verifiedHistoricalPair(client: Client, scope: GraphIdentityScope, loaded: LoadedGraph, pair: Pair, acceptedSequence: bigint): Promise<boolean> {
  const snapshot = loaded.snapshot!, checkpoints = loaded.sourceInputCheckpointByNodeKey!
  if ([pair.original, pair.repair, ...pair.scouts].some(node => {
    const cursor = checkpoints.get(node.key)?.inputThroughSequence
    return typeof cursor !== "bigint" || cursor >= acceptedSequence
  })) return false
  const originalTask = loaded.tasks.get(pair.original.taskId), repairTask = loaded.tasks.get(pair.repair.taskId)
  const originalResult = record(originalTask?.result), repairResult = record(repairTask?.result)
  if (!originalTask || !repairTask || !originalResult || !repairResult || originalResult.status !== "completed" || repairResult.status !== "completed"
    || !Object.hasOwn(originalResult, "structuredResult") || !Object.hasOwn(repairResult, "structuredResult")
    || Object.hasOwn(originalResult, "taskGraphRepairReceipt")) return false
  const scouts = await verifyCompletedScoutDependencies(client, scope, snapshot, pair.repair)
  if (!scouts) return false
  const originalContract = pair.original.verification!, repairContract = pair.repair.verification!
  const originalStored = parseStoredTaskGraphVerificationReport(originalResult.taskGraphVerificationReport,
    originalContract.criteria.map(item => item.id), taskGraphVerificationDependencyNodeKeys(originalContract))
  const repairStored = parseStoredTaskGraphVerificationReport(repairResult.taskGraphVerificationReport,
    repairContract.criteria.map(item => item.id), taskGraphVerificationDependencyNodeKeys(repairContract))
  const targetCriterionId = pair.repair.repairOf?.criterionIds[0]
  const failedCriteria = originalStored?.criteria.filter(item => item.status === "failed") ?? []
  if (!originalStored || originalStored.status !== "failed" || !repairStored || repairStored.status !== "passed"
    || failedCriteria.length !== 1 || failedCriteria[0]?.criterionId !== targetCriterionId
    || originalStored.criteria.some(item => item.criterionId === targetCriterionId
      ? item.status !== "failed" || item.reasonCode !== "criterion_not_met"
      : item.status !== "passed" || item.reasonCode !== "criteria_met")
    || originalStored.dependencyBindings !== undefined && !sameOptional(originalStored.dependencyBindings, scouts.bindings)
    || !sameOptional(repairStored.dependencyBindings, scouts.bindings)
    || !parseTaskGraphRepairReceipt(repairResult.taskGraphRepairReceipt, { repairOf: pair.repair.repairOf,
      repairNodeKey: pair.repair.key, repairTaskId: pair.repair.taskId, report: repairStored })) return false
  const originalProof = await reverifyFailedTaskGraphNodeEvidence(client, {
    scope: { ...scope, taskId: pair.original.taskId, attemptCount: originalTask.attemptCount! }, snapshot, node: pair.original,
    structuredResult: originalResult.structuredResult, dependencies: scouts.projections, dependencyBindings: scouts.bindings,
    scoutJobDescriptionWitnesses: scouts.jobDescriptionWitnesses,
  })
  const repairProof = await verifyCompletedTaskGraphNodeEvidence(client, {
    scope: { ...scope, taskId: pair.repair.taskId, attemptCount: repairTask.attemptCount! }, snapshot, node: pair.repair,
    structuredResult: repairResult.structuredResult, dependencies: scouts.projections, dependencyBindings: scouts.bindings,
    scoutJobDescriptionWitnesses: scouts.jobDescriptionWitnesses,
  })
  if (originalProof.verified || originalProof.report.status !== "failed" || !samePublicReport(originalProof.report, originalStored)) return false
  if (repairProof.verified) return samePublicReport(repairProof.report, repairStored)
  const combined = await proveAnalystCoverageRepair(client, { phase: "readback", scope, graph: loaded, node: pair.repair,
    attemptCount: repairTask.attemptCount!, delta: repairProof, scouts })
  return combined?.current === false && combined.inputThroughSequence === checkpoints.get(pair.repair.key)?.inputThroughSequence
    && combined.evidence.verified && samePublicReport(combined.evidence.report, repairStored)
}

function samePublicReport(left: TaskGraphVerificationReport, right: TaskGraphStoredVerificationReport): boolean {
  return canonicalTaskGraphJson(left) === canonicalTaskGraphJson({ verifierVersion: right.verifierVersion, status: right.status,
    reasonCode: right.reasonCode, criteria: right.criteria, evidenceDigest: right.evidenceDigest, resultDigest: right.resultDigest })
}

function samePersistedPreview(loaded: TaskGraphSnapshot | LoadedGraph["snapshot"], preview: TaskGraphSnapshot): boolean {
  const source = loaded?.nodes ?? []
  return source.length <= preview.nodes.length && source.every(node => {
    const current = preview.nodes.find(candidate => candidate.key === node.key)
    return !!current && canonicalTaskGraphJson(current) === canonicalTaskGraphJson(node)
  })
}

export function retainedSourceReference(snapshot: TaskGraphSnapshot, excluded: ReadonlySet<string>, oldTaskIds: ReadonlySet<string>): boolean {
  const byKey = new Map(snapshot.nodes.map(node => [node.key, node] as const))
  const reaches = (key: string, path: ReadonlySet<string>): boolean => {
    if (excluded.has(key)) return true
    if (path.has(key)) return true
    const node = byKey.get(key)
    if (!node) return true
    const next = new Set(path).add(key)
    return node.dependsOn.some(dependency => reaches(dependency, next))
  }
  return snapshot.nodes.some(node => {
    if (excluded.has(node.key)) return false
    const relation = node.repairOf, nativeSource = record(record(node.nativeDelegation)?.source)
    return node.dependsOn.some(key => reaches(key, new Set()))
      || Boolean(relation && (excluded.has(relation.nodeKey) || oldTaskIds.has(relation.taskId)))
      || Boolean(nativeSource && (oldTaskIds.has(String(nativeSource.taskId))
        || typeof nativeSource.graphNodeKey === "string" && excluded.has(nativeSource.graphNodeKey)))
  })
}

function isAnalyst(node: StoredTaskGraphNode): boolean { return node.templateId === "analyst" && node.verificationDisposition === "typed" && node.verification?.role === "analyst" }
function isScout(node: StoredTaskGraphNode): boolean { return node.templateId === "scout" && node.verificationDisposition === "typed" && node.verification?.role === "scout" }
function record(value: unknown): Row | null { return value && typeof value === "object" && !Array.isArray(value) ? value as Row : null }
function sameKeys(left: readonly string[], right: readonly string[]): boolean { return left.length === right.length && left.every((key, index) => key === right[index]) }
function sameOptional(left: unknown, right: unknown): boolean { return left === undefined ? right === undefined : canonicalTaskGraphJson(left) === canonicalTaskGraphJson(right) }
function unavailable(): never { throw Object.assign(new Error("Fresh TaskGraph plan objective evidence is unavailable"), { code: "task_graph_fresh_plan_objective_coverage_unavailable" }) }
