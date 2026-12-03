import { createHash } from "node:crypto"
import type pg from "pg"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, taskGraphFinalAnalystReplacementFactsInput } from "@jobcopilot/agent-protocol"
import { resolveRootTaskVerificationRequirements } from "../context/root-task-objective.js"
import { evaluateTaskGraphObjectiveCoverage } from "../planning/task-graph-objective-coverage.js"
import { taskGraphVerificationDependencyNodeKeys } from "../planning/task-graph-verification.js"
import type { SteeringReconciliationState } from "./steering-reconciliation-contract.js"
import { steeringReconciliationSequence } from "./steering-reconciliation-contract.js"
import { readSteeringReconciliationState } from "./steering-reconciliation-read.js"
import { parseTaskGraphRepairReceipt, type TaskGraphReadScope } from "./task-graph-command-port.js"
import { readTaskGraphConfirmedLocationSteer } from "./task-graph-confirmed-location-steer.js"
import { resolveTaskGraphCurrentLocationEvidence } from "./task-graph-current-location-evidence.js"
import { buildTaskGraphLocationCoverageNodes, canRetainCompatiblePriorScouts } from "./task-graph-plan-objective-coverage.js"
import { verifyCompletedScoutDependencies } from "./task-graph-pg-completed-dependency-verification.js"
import { loadTaskGraph, type GraphTaskRow, type LoadedGraph } from "./task-graph-pg-state.js"
import { taskGraphProposalCausationByNodeKey } from "./task-graph-pg-source-provenance.js"
import { verifyCompletedTaskGraphNodeEvidence } from "./task-graph-pg-verification.js"
import { canonicalTaskGraphJson, parseTaskGraphSnapshot, taskGraphFingerprint, taskGraphItemId, type StoredTaskGraphNode } from "./task-graph-snapshot.js"
import { TASK_GRAPH_TEMPLATES } from "./task-graph-templates.js"
import { parseStoredTaskGraphVerificationReport } from "./task-graph-verification-report.js"

type Queryable = Pick<pg.PoolClient, "query">
type LatestRevision = NonNullable<SteeringReconciliationState["latestUserRevision"]>
type GraphWithItem = LoadedGraph & Required<{
  item: NonNullable<LoadedGraph["item"]>; snapshot: NonNullable<LoadedGraph["snapshot"]>
}>
type TerminalAnalystReplacementGraph = LoadedGraph & Readonly<{
  state: (NonNullable<LoadedGraph["state"]> & Readonly<{ unavailableResultNodeKeys?: ReadonlySet<string> }>) | null
}>
type Member = Readonly<{ nodeIndex: number; nodeKey: string; taskId: string; attempt: number }>
export type TaskGraphTerminalAnalystReplacement = Readonly<{
  rootTaskId: string; graphItemId: string; graphRevision: number; inputThroughSequence: string
  original: Member; repair: Member; replacement: Member; digest: string; factsDigest: string
  userId: string; sessionId: string; turnId: string
}>
export type TaskGraphTerminalAnalystReplacementRead =
  | Readonly<{ kind: "absent" | "unavailable" }>
  | Readonly<{ kind: "verified"; proof: TaskGraphTerminalAnalystReplacement }>
const issued = new WeakMap<TaskGraphTerminalAnalystReplacement, string>()
const byGraph = new WeakMap<LoadedGraph, TaskGraphTerminalAnalystReplacement>()
const unavailable: TaskGraphTerminalAnalystReplacementRead = { kind: "unavailable" }

export function hasUnavailableTaskGraphTerminalResults(loaded: TerminalAnalystReplacementGraph): boolean {
  return Boolean(loaded.state?.unavailableResultNodeKeys?.size)
}

/** Rebuild the same proof at native request, recovery and terminal readback. */
export async function readNativeTaskGraphTerminalAnalystReplacement(
  client: Queryable, scope: TaskGraphReadScope, graph: LoadedGraph,
): Promise<LoadedGraph | null> {
  if (!hasUnavailableTaskGraphTerminalResults(graph)) return graph
  const reconciliation = await readSteeringReconciliationState(client, { ...scope, stepId: undefined })
  const loaded = await loadTaskGraph(client, scope, true, { includeSourceProvenance: true })
  if (loaded.item?.id !== graph.item?.id || loaded.item?.revision !== graph.item?.revision) return null
  const result = await readTaskGraphTerminalAnalystReplacement(client, { scope, loaded, reconciliation })
  return result.kind === "verified" ? loaded : null
}

/** Revalidates, under the caller's owned graph/Turn locks, one fully replaced historical pair. */
export async function readTaskGraphTerminalAnalystReplacement(client: Queryable, input: Readonly<{
  scope: TaskGraphReadScope; loaded: TerminalAnalystReplacementGraph; reconciliation: SteeringReconciliationState
}>): Promise<TaskGraphTerminalAnalystReplacementRead> {
  const { scope, loaded, reconciliation } = input, unavailableKeys = loaded.state?.unavailableResultNodeKeys
  byGraph.delete(loaded)
  if (!unavailableKeys?.size) return { kind: "absent" }
  const { item, snapshot, state } = loaded, latest = reconciliation.latestUserRevision
  if (unavailableKeys.size !== 2 || !item || !snapshot || !state || !latest || reconciliation.unresolvedInputs.length
    || item.id !== taskGraphItemId(scope.rootTaskId) || scope.parentTaskId !== scope.rootTaskId
    || loaded.rootTaskId !== scope.rootTaskId || loaded.discoveryTurnEligibility !== "ordinary"
    || reconciliation.currentRevision !== item.revision || state.revision !== item.revision
    || latest.resultingRevision > item.revision || reconciliation.lastReconciledInputThroughSequence !== latest.inputThroughSequence
    || !loaded.sourceInputCheckpointByNodeKey) return unavailable
  const graph = { ...loaded, item, snapshot }
  const pair = historicalPair(graph, unavailableKeys)
  if (!pair || ![pair.original, pair.repair].every(node => {
    const cursor = loaded.sourceInputCheckpointByNodeKey!.get(node.key)?.inputThroughSequence
    return typeof cursor === "bigint" && cursor < latest.inputThroughSequence
  })) return unavailable
  const current = snapshot.nodes.filter(node => isTypedAnalyst(node) && !node.repairOf && !unavailableKeys.has(node.key)
    && loaded.sourceInputCheckpointByNodeKey!.get(node.key)?.inputThroughSequence === latest.inputThroughSequence
    && same(node.verification, pair.original.verification) && same(node.dependsOn, pair.original.dependsOn))
  const replacement = current[0], task = replacement && analystTask(loaded, replacement, "completed")
  const result = record(task?.result)
  if (current.length !== 1 || !replacement || !task || result?.status !== "completed" || Object.hasOwn(result, "taskGraphRepairReceipt")
    || snapshot.nodes.some(node => !unavailableKeys.has(node.key) && referencesHistory(node, unavailableKeys, pair))) return unavailable
  const { userId, sessionId, turnId, rootTaskId } = scope
  const confirmed = await readTaskGraphConfirmedLocationSteer(client, { userId, sessionId, turnId, rootTaskId }, latest.inputThroughSequence)
  if (confirmed.kind !== "confirmed" || !canRetainCompatiblePriorScouts(reconciliation, confirmed.acceptedInputSequence)) return unavailable
  const plan = await readReplacementPlan(client, scope, graph, latest, confirmed, replacement)
  if (!plan) return unavailable
  const location = await resolveTaskGraphCurrentLocationEvidence({
    client, loaded, scope, initialRequirements: resolveRootTaskVerificationRequirements(plan.input),
    verifiedCurrentLocations: confirmed.locations, acceptedInputSequence: confirmed.acceptedInputSequence, retainCompatiblePriorScouts: true,
  })
  if (location.status !== "available" || replacement.dependsOn.some(key => !location.compatibleRetainedNodeKeys.has(key))) return unavailable
  const applicable = snapshot.nodes.filter(node => !unavailableKeys.has(node.key))
  const requirements = evaluateTaskGraphObjectiveCoverage(location.effectiveRequirements,
    buildTaskGraphLocationCoverageNodes(applicable, location), TASK_GRAPH_TEMPLATES, scope.rootTaskId)
  if (requirements.status !== "covered") return unavailable

  const scouts = await verifyCompletedScoutDependencies(client, scope, snapshot, replacement)
  if (!scouts || !same(scouts.bindings, pair.bindings)) return unavailable
  const report = parseStoredTaskGraphVerificationReport(result.taskGraphVerificationReport,
    replacement.verification!.criteria.map(criterion => criterion.id), taskGraphVerificationDependencyNodeKeys(replacement.verification!))
  if (report?.status !== "passed" || !same(report.dependencyBindings, scouts.bindings)) return unavailable
  const verified = await verifyCompletedTaskGraphNodeEvidence(client, {
    scope: { ...scope, taskId: task.id, attemptCount: task.attemptCount! }, snapshot, node: replacement,
    structuredResult: result.structuredResult, dependencies: scouts.projections, dependencyBindings: scouts.bindings,
    scoutJobDescriptionWitnesses: scouts.jobDescriptionWitnesses,
  })
  if (!verified.verified || verified.projection?.role !== "analyst"
    || !same(report, { ...verified.report, dependencyBindings: scouts.bindings })) return unavailable

  const identity = {
    userId, sessionId, turnId, rootTaskId,
    graphItemId: item.id, graphRevision: item.revision, inputThroughSequence: latest.inputThroughSequence.toString(),
    original: member(graph, pair.original), repair: member(graph, pair.repair), replacement: member(graph, replacement),
  }
  const rows = taskGraphTerminalReplacementFacts(graph, identity)
  if (!rows) return unavailable
  const proof = Object.freeze({ ...identity, factsDigest: rows, digest: taskGraphFingerprint({ rows, identity, plan: plan.id, report,
    confirmed: { id: confirmed.acceptedInputId, sequence: confirmed.acceptedInputSequence.toString(), locations: confirmed.locations },
  }) })
  issued.set(proof, rows)
  byGraph.set(loaded, proof)
  return { kind: "verified", proof }
}

export function taskGraphTerminalAnalystReplacement(loaded: LoadedGraph): TaskGraphTerminalAnalystReplacement | undefined {
  const proof = byGraph.get(loaded)
  if (proof && loaded.item?.id === proof.graphItemId && loaded.item.revision === proof.graphRevision
    && loaded.rootTaskId === proof.rootTaskId && loaded.snapshot && issued.get(proof) === taskGraphTerminalReplacementFacts(loaded, proof)) return proof
}

/** Checks a branded historical omission and its two counterparts before final content is used. */
export function validTaskGraphTerminalAnalystHistory(binding: {
  rootTaskId?: unknown; graphItemId?: unknown; graphRevision: unknown; members: readonly unknown[]
}, value: unknown): boolean {
  const original = record(value), proof = original?.historicalRepair as TaskGraphTerminalAnalystReplacement | undefined
  if (!proof || !issued.has(proof) || binding.rootTaskId !== proof.rootTaskId || binding.graphItemId !== proof.graphItemId
    || binding.graphRevision !== proof.graphRevision || binding.members[proof.original.nodeIndex] !== value) return false
  const matches = (member: Member, kind: string, status: string) => {
    const row = record(binding.members[member.nodeIndex])
    return row?.nodeIndex === member.nodeIndex && row.taskId === member.taskId && row.nodeKey === member.nodeKey
      && row.role === "analyst" && row.templateId === "analyst" && row.taskType === "job_analysis"
      && row.kind === kind && row.taskStatus === status
  }
  return matches(proof.original, "historical", "failed") && matches(proof.repair, "historical", "completed")
    && matches(proof.replacement, "business", "completed")
}

function historicalPair(graph: GraphWithItem, keys: ReadonlySet<string>) {
  const nodes = graph.snapshot.nodes.filter(node => keys.has(node.key))
  const original = nodes.find(node => !node.repairOf), repair = nodes.find(node => node.repairOf)
  if (nodes.length !== 2 || !original || !repair || !isTypedAnalyst(original) || !isTypedAnalyst(repair)
    || !same(original.dependsOn, repair.dependsOn) || repair.repairOf?.taskId !== original.taskId
    || repair.repairOf.nodeKey !== original.key || repair.repairOf.graphRootTaskId !== graph.rootTaskId
    || repair.repairOf.criterionIds.length !== 1 || repair.verification!.criteria.length !== 1) return
  const missing = original.verification!.criteria.find(criterion => criterion.id === repair.repairOf!.criterionIds[0])
  if (missing?.check.kind !== "findings_cover_each_scout_candidates_gte" || !same(missing, repair.verification!.criteria[0])) return
  const old = record(analystTask(graph, original, "failed")?.result)
  const delta = record(analystTask(graph, repair, "completed")?.result)
  if (old?.status !== "completed" || delta?.status !== "completed" || Object.hasOwn(old, "taskGraphRepairReceipt")) return
  const originalReport = parseStoredTaskGraphVerificationReport(old.taskGraphVerificationReport,
    original.verification!.criteria.map(criterion => criterion.id), taskGraphVerificationDependencyNodeKeys(original.verification!))
  const repairReport = parseStoredTaskGraphVerificationReport(delta.taskGraphVerificationReport,
    [missing.id], taskGraphVerificationDependencyNodeKeys(repair.verification!))
  if (originalReport?.status !== "failed" || !originalReport.criteria.every(criterion => criterion.criterionId === missing.id
    ? criterion.status === "failed" && criterion.reasonCode === "criterion_not_met" : criterion.status === "passed")
    || repairReport?.status !== "passed" || !repairReport.dependencyBindings
    || !parseTaskGraphRepairReceipt(delta.taskGraphRepairReceipt, { repairOf: repair.repairOf,
      repairNodeKey: repair.key, repairTaskId: repair.taskId, report: repairReport })) return
  return { original, repair, bindings: repairReport.dependencyBindings }
}

function referencesHistory(node: StoredTaskGraphNode, keys: ReadonlySet<string>, pair: { original: StoredTaskGraphNode; repair: StoredTaskGraphNode }): boolean {
  const nativeSource = node.nativeDelegation?.source
  return node.dependsOn.some(key => keys.has(key)) || Boolean(node.repairOf && keys.has(node.repairOf.nodeKey))
    || nativeSource?.taskId === pair.original.taskId || nativeSource?.taskId === pair.repair.taskId
}

function isTypedAnalyst(node: StoredTaskGraphNode): boolean {
  return node.templateId === "analyst" && !node.nativeDelegation
    && node.verificationDisposition === "typed" && node.verification?.role === "analyst"
}

function analystTask(graph: LoadedGraph, node: StoredTaskGraphNode, status: "failed" | "completed"): GraphTaskRow | undefined {
  const task = graph.tasks.get(node.taskId)
  return task?.id === node.taskId && task.role === "analyst" && task.taskType === "job_analysis" && task.status === status
    && task.failureReason === (status === "failed" ? "task_graph_verification_failed" : null)
    && Number.isSafeInteger(task.attemptCount) && task.attemptCount! > 0 ? task : undefined
}

async function readReplacementPlan(client: Queryable, scope: TaskGraphReadScope, graph: GraphWithItem, latest: LatestRevision,
  confirmed: Readonly<{ acceptedInputId: string; acceptedInputSequence: bigint }>, node: StoredTaskGraphNode) {
  const { rows } = await client.query(`SELECT event."id", event."type", event."actor", event."itemId", event."taskId",
      event."causationId", event."correlationId", event."idempotencyKey", event."payload", event."sequence"::text AS "sequence",
      turn."input", step."inputThroughSequence"::text AS "cursor", EXISTS (
        SELECT 1 FROM "agent_inputs" AS input WHERE input."id" = $10 AND input."sessionId" = event."sessionId"
          AND input."targetTurnId" = event."turnId" AND input."userId" = $1 AND input."delivery" = 'steer'
          AND input."status" = 'consumed' AND input."consumedAt" IS NOT NULL AND input."cancelledAt" IS NULL
          AND input."acceptedSequence" = $11::bigint AND input."consumedByStepId" = step."id"
          AND step."consumedInputIds" @> jsonb_build_array(input."id")) AS "consumed"
    FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $1
    JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId" AND turn."userId" = $1
    LEFT JOIN "agent_steps" AS step ON step."id" = event."causationId" AND step."taskId" = $4
      AND step."sessionId" = event."sessionId" AND step."turnId" = event."turnId" AND step."attempt" = 1
    WHERE event."sessionId" = $2 AND event."turnId" = $3 AND event."itemId" = $5 AND turn."rootTaskId" = $4
      AND turn."source" = 'user' AND turn."executionMode" = 'canonical_task_graph' AND turn."status" = 'in_progress'
      AND NOT (turn."input" ? 'input') AND turn."input"->'intent' = $6::jsonb
      AND turn."leaseOwnerId" = $8 AND turn."leaseVersion" = $9 AND turn."leaseExpiresAt" > clock_timestamp()
      AND event."type" IN ('item.started', 'item.delta') AND event."payload"->>'kind' = 'proposal'
      AND event."payload"->'receipt'->'nodes' @> $7::jsonb
      AND NOT EXISTS (SELECT 1 FROM "agent_inputs" AS newer WHERE newer."sessionId" = event."sessionId"
        AND newer."targetTurnId" = event."turnId" AND newer."userId" = $1 AND newer."delivery" IN ('steer', 'follow_up')
        AND (newer."status" IN ('accepted', 'queued') OR newer."status" = 'consumed' AND newer."acceptedSequence" > $12::bigint))
    ORDER BY event."sequence" LIMIT 2`,
  [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, graph.item.id,
    JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT), JSON.stringify([{ key: node.key, taskId: node.taskId }]),
    scope.turnLeaseOwner, scope.turnLeaseVersion, confirmed.acceptedInputId, confirmed.acceptedInputSequence.toString(), latest.inputThroughSequence.toString()])
  const event = rows[0], payload = record(event?.payload), receipt = record(payload?.receipt)
  if (rows.length !== 1 || typeof event?.id !== "string" || event.type !== "item.delta" || event.consumed !== true
    || steeringReconciliationSequence(event.cursor) !== latest.inputThroughSequence
    || (steeringReconciliationSequence(event.sequence) ?? 0n) <= latest.inputThroughSequence
    || payload?.revision !== latest.resultingRevision || Object.hasOwn(payload, "observedRevision")
    || typeof payload.fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(payload.fingerprint)
    || !Array.isArray(receipt?.nodes) || receipt.nodes.length !== 1 || receipt.status !== "accepted"
    || taskGraphProposalCausationByNodeKey(rows, graph.item, graph.snapshot, scope).get(node.key) !== latest.stepId) return
  const admitted = parseTaskGraphSnapshot(record(payload.item)?.content).nodes.find(candidate => candidate.key === node.key)
  if (admitted && same(admitted, node)) return { id: event.id, input: event.input }
}

function member(graph: GraphWithItem, node: StoredTaskGraphNode): Member {
  return Object.freeze({ nodeIndex: graph.snapshot.nodes.indexOf(node), nodeKey: node.key, taskId: node.taskId,
    attempt: graph.tasks.get(node.taskId)!.attemptCount! })
}

function taskGraphTerminalReplacementFacts(graph: LoadedGraph, identity: Pick<TaskGraphTerminalAnalystReplacement, "original" | "repair" | "replacement">): string | null {
  const input = taskGraphFinalAnalystReplacementFactsInput(graph.rootTaskId, graph.snapshot, [...graph.tasks.values()], {
    originalNodeIndex: identity.original.nodeIndex, repairNodeIndex: identity.repair.nodeIndex, replacementNodeIndex: identity.replacement.nodeIndex,
  })
  return input === null ? null : createHash("sha256").update(input).digest("hex")
}
function same(left: unknown, right: unknown): boolean {
  return left !== undefined && right !== undefined && canonicalTaskGraphJson(left) === canonicalTaskGraphJson(right)
}
function record(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") { try { return record(JSON.parse(value) as unknown) } catch { return null } }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}
