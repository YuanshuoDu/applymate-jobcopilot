import { createHash } from "node:crypto"
import type pg from "pg"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, taskGraphFinalAnalystFreshPlanFactsInput,
  type TaskGraphFinalAnalystFreshPlanProofPositions } from "@jobcopilot/agent-protocol"
import { steeringReconciliationRevision, steeringReconciliationSequence, type SteeringReconciliationState } from "./steering-reconciliation-contract.js"
import { parseTaskGraphRepairReceipt, type TaskGraphReadScope } from "./task-graph-command-port.js"
import { taskGraphVerificationDependencyNodeKeys } from "../planning/task-graph-verification.js"
import { verifyCompletedScoutDependencies } from "./task-graph-pg-completed-dependency-verification.js"
import type { GraphTaskRow, LoadedGraph } from "./task-graph-pg-state.js"
import { taskGraphProposalCausationByNodeKey } from "./task-graph-pg-source-provenance.js"
import { verifyCompletedTaskGraphNodeEvidence } from "./task-graph-pg-verification.js"
import { proveAnalystCoverageRepair } from "./task-graph-analyst-coverage-repair.js"
import { canonicalTaskGraphJson, taskGraphItemId, type StoredTaskGraphNode } from "./task-graph-snapshot.js"
import { parseStoredTaskGraphVerificationReport } from "./task-graph-verification-report.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type Member = Readonly<{ nodeIndex: number; nodeKey: string; taskId: string; attempt: number }>
export type TaskGraphTerminalAnalystFreshPlanProof = Readonly<{
  rootTaskId: string; graphItemId: string; graphRevision: number; inputThroughSequence: string
  original: Member; repair: Member; replacement: Member; positions: TaskGraphFinalAnalystFreshPlanProofPositions
  originalScouts: readonly Member[]; freshScouts: readonly Member[]
  factsDigest: string; admissionDigest: string; digest: string; userId: string; sessionId: string; turnId: string
}>
export type TaskGraphTerminalAnalystFreshPlanRead = Readonly<{ kind: "absent" | "unavailable" }>
  | Readonly<{ kind: "verified"; proof: TaskGraphTerminalAnalystFreshPlanProof; historicalNodeIndices: ReadonlySet<number> }>
type FreshGraph = LoadedGraph & Readonly<{ item: NonNullable<LoadedGraph["item"]>; snapshot: NonNullable<LoadedGraph["snapshot"]>;
  state: NonNullable<LoadedGraph["state"]> & Readonly<{ unavailableResultNodeKeys?: ReadonlySet<string> }> }>
const issued = new WeakMap<TaskGraphTerminalAnalystFreshPlanProof, string>()
const byGraph = new WeakMap<LoadedGraph, TaskGraphTerminalAnalystFreshPlanProof>()
const unavailable: TaskGraphTerminalAnalystFreshPlanRead = { kind: "unavailable" }
/** Revalidates one current non-location plan that replaces a verified historical pair. */
export async function readTaskGraphTerminalAnalystFreshPlan(client: Queryable, input: Readonly<{
  scope: TaskGraphReadScope; loaded: LoadedGraph; reconciliation: SteeringReconciliationState
}>): Promise<TaskGraphTerminalAnalystFreshPlanRead> {
  const { scope, loaded, reconciliation } = input
  byGraph.delete(loaded)
  if (!isFreshGraph(loaded)) return { kind: "absent" }
  const keys = loaded.state.unavailableResultNodeKeys
  if (!keys?.size) return { kind: "absent" }
  try {
    const latest = reconciliation.latestUserRevision, snapshot = loaded.snapshot, item = loaded.item
    if (keys.size !== 2 || !latest || reconciliation.unresolvedInputs.length || loaded.discoveryTurnEligibility !== "ordinary"
      || scope.parentTaskId !== scope.rootTaskId || loaded.rootTaskId !== scope.rootTaskId || item.id !== taskGraphItemId(scope.rootTaskId)
      || item.revision !== loaded.state.revision || item.revision !== reconciliation.currentRevision
      || reconciliation.lastReconciledInputThroughSequence !== latest.inputThroughSequence || !loaded.sourceInputCheckpointByNodeKey
      || !steeringReconciliationRevision(latest.resultingRevision) || latest.resultingRevision > item.revision
      || latest.soleSteerSequence !== latest.inputThroughSequence
      || !Array.isArray(latest.acceptedSteerInputs) || latest.acceptedSteerInputs.length !== 1) return unavailable
    const pair = historicalPair(loaded, keys)
    if (!pair || ![pair.original, pair.repair].every(node => checkpoint(loaded, node.key) !== null
      && checkpoint(loaded, node.key)! < latest.inputThroughSequence)) return unavailable
    const freshAnalysts = snapshot.nodes.filter(node => analyst(node) && !node.repairOf
      && checkpoint(loaded, node.key) === latest.inputThroughSequence)
    if (freshAnalysts.length !== 1) return unavailable
    const replacement = freshAnalysts[0]!, freshScouts = nodesForKeys(snapshot.nodes, replacement.dependsOn)
    const originalScouts = nodesForKeys(snapshot.nodes, pair.original.dependsOn)
    if (!freshScouts || !originalScouts || freshScouts.length < 2 || freshScouts.length > 8 || originalScouts.length !== freshScouts.length
      || freshScouts.some(node => !scout(node) || checkpoint(loaded, node.key) !== latest.inputThroughSequence)
      || originalScouts.some(node => !scout(node) || checkpoint(loaded, node.key) === null
        || checkpoint(loaded, node.key)! >= latest.inputThroughSequence)
      || snapshot.nodes.some(node => ![pair.original, pair.repair].includes(node)
        && node.dependsOn.some(key => originalScouts.some(scoutNode => scoutNode?.key === key)))) return unavailable
    const plan = await readAcceptedFreshPlan(client, scope, loaded, reconciliation, [...freshScouts, replacement])
    if (!plan) return unavailable
    const oldProof = await verifyCompletedScoutDependencies(client, scope, snapshot, pair.original)
    const freshProof = await verifyCompletedScoutDependencies(client, scope, snapshot, replacement)
    if (!oldProof || !freshProof || !same(sortedBindings(oldProof.bindings), pair.bindings)) return unavailable
    const repairTask = analystTask(loaded, pair.repair, "completed"), repairResult = record(repairTask?.result)
    if (!repairTask || !repairResult) return unavailable
    const delta = await verifyCompletedTaskGraphNodeEvidence(client, { scope: { ...scope, taskId: repairTask.id,
      attemptCount: repairTask.attemptCount! }, snapshot, node: pair.repair, structuredResult: repairResult.structuredResult,
      dependencies: oldProof.projections, dependencyBindings: oldProof.bindings, scoutJobDescriptionWitnesses: oldProof.jobDescriptionWitnesses })
    const carryover = await proveAnalystCoverageRepair(client, { phase: "readback", scope, graph: loaded, node: pair.repair,
      attemptCount: repairTask.attemptCount!, delta, scouts: oldProof })
    if (!carryover || carryover.evidence.report.status !== "passed"
      || carryover.evidence.report.reasonCode !== pair.repairReport.reasonCode
      || carryover.evidence.report.evidenceDigest !== pair.repairReport.evidenceDigest
      || carryover.evidence.report.resultDigest !== pair.repairReport.resultDigest
      || !same(carryover.evidence.report.criteria, pair.repairReport.criteria)) return unavailable
    const replacementTask = analystTask(loaded, replacement, "completed")
    const result = record(replacementTask?.result), report = result && parseStoredTaskGraphVerificationReport(result.taskGraphVerificationReport,
      replacement.verification!.criteria.map(criterion => criterion.id), replacement.dependsOn)
    if (!replacementTask || !result || report?.status !== "passed"
      || !same(report.dependencyBindings, sortedBindings(freshProof.bindings))) return unavailable
    const verified = await verifyCompletedTaskGraphNodeEvidence(client, { scope: { ...scope, taskId: replacementTask.id,
      attemptCount: replacementTask.attemptCount! }, snapshot, node: replacement, structuredResult: result.structuredResult,
      dependencies: freshProof.projections, dependencyBindings: freshProof.bindings, scoutJobDescriptionWitnesses: freshProof.jobDescriptionWitnesses })
    if (!verified.verified || verified.projection?.role !== "analyst"
      || !same(report, { ...verified.report, dependencyBindings: sortedBindings(freshProof.bindings) })) return unavailable
    const positions = { originalNodeIndex: snapshot.nodes.indexOf(pair.original), repairNodeIndex: snapshot.nodes.indexOf(pair.repair),
      replacementNodeIndex: snapshot.nodes.indexOf(replacement), scoutRemap: originalScouts.map((node, index) => ({
        originalNodeIndex: snapshot.nodes.indexOf(node!), freshNodeIndex: snapshot.nodes.indexOf(freshScouts[index]!),
      })), admissionDigest: plan.admissionDigest }
    const facts = taskGraphFinalAnalystFreshPlanFactsInput(scope.rootTaskId, snapshot, [...loaded.tasks.values()], positions, digestCanonicalJson)
    if (!facts) return unavailable
    const identity = { rootTaskId: scope.rootTaskId, graphItemId: item.id, graphRevision: item.revision,
      inputThroughSequence: latest.inputThroughSequence.toString(), original: member(loaded, pair.original),
      repair: member(loaded, pair.repair), replacement: member(loaded, replacement),
      originalScouts: originalScouts.map(node => member(loaded, node!)), freshScouts: freshScouts.map(node => member(loaded, node!)), positions,
      factsDigest: digestText(facts), admissionDigest: plan.admissionDigest, userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId }
    const proof = Object.freeze({ ...identity, digest: digestCanonicalJson(canonicalTaskGraphJson(identity))! })
    issued.set(proof, facts)
    byGraph.set(loaded, proof)
    const historicalNodeIndices = new Set([positions.originalNodeIndex, positions.repairNodeIndex,
      ...positions.scoutRemap.map(pairing => pairing.originalNodeIndex)])
    return { kind: "verified", proof, historicalNodeIndices }
  } catch { return unavailable }
}

export function taskGraphTerminalAnalystFreshPlan(loaded: LoadedGraph): TaskGraphTerminalAnalystFreshPlanProof | undefined {
  const proof = byGraph.get(loaded), facts = proof && taskGraphFinalAnalystFreshPlanFactsInput(loaded.rootTaskId, loaded.snapshot,
    [...loaded.tasks.values()], proof.positions, digestCanonicalJson)
  return proof && loaded.item?.id === proof.graphItemId && loaded.item.revision === proof.graphRevision
    && loaded.rootTaskId === proof.rootTaskId && facts !== null && facts === issued.get(proof) ? proof : undefined
}

export function validTaskGraphTerminalAnalystFreshPlanHistory(binding: { rootTaskId?: unknown; graphItemId?: unknown;
  graphRevision: unknown; members: readonly unknown[] }, value: unknown): boolean {
  const memberValue = record(value), proof = memberValue?.historicalFreshPlan as TaskGraphTerminalAnalystFreshPlanProof | undefined
  if (!proof || !issued.has(proof) || binding.rootTaskId !== proof.rootTaskId || binding.graphItemId !== proof.graphItemId
    || binding.graphRevision !== proof.graphRevision || binding.members[proof.original.nodeIndex] !== value
    || !memberValue || memberValue.kind !== "historical" || memberValue.taskStatus !== "failed" || memberValue.role !== "analyst"
    || memberValue.taskType !== "job_analysis" || memberValue.nodeKey !== proof.original.nodeKey || memberValue.taskId !== proof.original.taskId) return false
  const matches = (entry: Member, kind: string, role: string, status: string) => {
    const row = record(binding.members[entry.nodeIndex])
    return row?.nodeIndex === entry.nodeIndex && row.nodeKey === entry.nodeKey && row.taskId === entry.taskId
      && row.kind === kind && row.role === role && row.taskStatus === status
      && row.taskType === (role === "scout" ? "job_discovery" : "job_analysis")
  }
  return matches(proof.repair, "historical", "analyst", "completed") && matches(proof.replacement, "business", "analyst", "completed")
    && proof.originalScouts.length === proof.positions.scoutRemap.length && proof.freshScouts.length === proof.positions.scoutRemap.length
    && proof.positions.scoutRemap.every((pair, index) => proof.originalScouts[index]?.nodeIndex === pair.originalNodeIndex
      && proof.freshScouts[index]?.nodeIndex === pair.freshNodeIndex
      && matches(proof.originalScouts[index]!, "historical", "scout", "completed")
      && matches(proof.freshScouts[index]!, "business", "scout", "completed"))
}
function historicalPair(graph: FreshGraph, keys: ReadonlySet<string>) {
  const pair = graph.snapshot.nodes.filter(node => keys.has(node.key)), original = pair.find(node => !node.repairOf), repair = pair.find(node => node.repairOf)
  if (pair.length !== 2 || !original || !repair || !analyst(original) || !analyst(repair)
    || !same(original.dependsOn, repair.dependsOn) || repair.repairOf?.taskId !== original.taskId
    || repair.repairOf.nodeKey !== original.key || repair.repairOf.graphRootTaskId !== graph.rootTaskId
    || repair.repairOf.criterionIds.length !== 1 || repair.verification!.criteria.length !== 1) return null
  const missing = original.verification!.criteria.find(criterion => criterion.id === repair.repairOf!.criterionIds[0])
  if (missing?.check.kind !== "findings_cover_each_scout_candidates_gte" || !same(missing, repair.verification!.criteria[0])) return null
  const old = record(analystTask(graph, original, "failed")?.result), delta = record(analystTask(graph, repair, "completed")?.result)
  if (!old || !delta || Object.hasOwn(old, "taskGraphRepairReceipt")) return null
  const oldReport = parseStoredTaskGraphVerificationReport(old.taskGraphVerificationReport,
    original.verification!.criteria.map(row => row.id), taskGraphVerificationDependencyNodeKeys(original.verification!))
  const repairReport = parseStoredTaskGraphVerificationReport(delta.taskGraphVerificationReport,
    [missing.id], taskGraphVerificationDependencyNodeKeys(repair.verification!))
  if (oldReport?.status !== "failed" || !oldReport.criteria.every(row => row.criterionId === missing.id
    ? row.status === "failed" && row.reasonCode === "criterion_not_met" : row.status === "passed")
    || repairReport?.status !== "passed" || !repairReport.dependencyBindings
    || !parseTaskGraphRepairReceipt(delta.taskGraphRepairReceipt, { repairOf: repair.repairOf,
      repairNodeKey: repair.key, repairTaskId: repair.taskId, report: repairReport })) return null
  return { original, repair, bindings: repairReport.dependencyBindings, repairReport }
}

function analystTask(graph: LoadedGraph, node: StoredTaskGraphNode, status: "failed" | "completed"): GraphTaskRow | undefined {
  const task = graph.tasks.get(node.taskId)
  return task?.id === node.taskId && task.role === "analyst" && task.taskType === "job_analysis" && task.status === status
    && task.failureReason === (status === "failed" ? "task_graph_verification_failed" : null)
    && Number.isSafeInteger(task.attemptCount) && task.attemptCount! > 0 ? task : undefined
}

async function readAcceptedFreshPlan(client: Queryable, scope: TaskGraphReadScope, graph: FreshGraph,
  reconciliation: SteeringReconciliationState, nodes: readonly StoredTaskGraphNode[]): Promise<Readonly<{ admissionDigest: string }> | null> {
  const latest = reconciliation.latestUserRevision!, input = latest.acceptedSteerInputs![0]!, item = graph.item, admissionRevision = latest.resultingRevision
  const { rows } = await client.query(`SELECT event."id", event."type", event."actor", event."itemId", event."taskId", event."causationId",
      event."correlationId", event."idempotencyKey", event."payload", event."sequence"::text AS "sequence",
      step."inputThroughSequence"::text AS "cursor", EXISTS (
        SELECT 1 FROM "agent_inputs" AS input WHERE input."id" = $10 AND input."sessionId" = event."sessionId"
          AND input."targetTurnId" = event."turnId" AND input."userId" = $1 AND input."delivery" = 'steer'
          AND input."status" = 'consumed' AND input."consumedAt" IS NOT NULL AND input."cancelledAt" IS NULL
          AND input."acceptedSequence" = $11::bigint AND input."consumedByStepId" = step."id"
          AND step."consumedInputIds" @> jsonb_build_array(input."id")) AS "consumed"
    FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $1
    JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId" AND turn."userId" = $1
    JOIN "agent_steps" AS step ON step."id" = event."causationId" AND step."sessionId" = event."sessionId"
      AND step."turnId" = event."turnId" AND step."taskId" = $4 AND step."attempt" = 1
    WHERE event."sessionId" = $2 AND event."turnId" = $3 AND event."itemId" = $5 AND turn."rootTaskId" = $4
      AND turn."source" = 'user' AND turn."executionMode" = 'canonical_task_graph' AND turn."status" = 'in_progress'
      AND NOT (turn."input" ? 'input') AND turn."input"->'intent' = $6::jsonb AND turn."leaseOwnerId" = $8
      AND turn."leaseVersion" = $9 AND turn."leaseExpiresAt" > clock_timestamp() AND event."type" = 'item.delta'
      AND event."causationId" = $7 AND step."inputThroughSequence" = $11::bigint
      AND event."payload"->>'kind' = 'proposal' AND event."payload"->>'revision' = $12
      AND event."payload"->'receipt'->>'status' = 'accepted' AND event."payload"->>'fingerprint' ~ '^[0-9a-f]{64}$'
      AND event."sequence" > $11::bigint AND NOT EXISTS (SELECT 1 FROM "agent_inputs" AS newer
        WHERE newer."sessionId" = event."sessionId" AND newer."targetTurnId" = event."turnId" AND newer."userId" = $1
          AND newer."delivery" IN ('steer', 'follow_up') AND (newer."status" IN ('accepted', 'queued')
            OR newer."status" = 'consumed' AND newer."acceptedSequence" > $11::bigint)) ORDER BY event."sequence" LIMIT 2`,
  [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, item.id, JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT),
    latest.stepId, scope.turnLeaseOwner, scope.turnLeaseVersion, input.id, latest.inputThroughSequence.toString(), String(admissionRevision)])
  const event = rows[0], payload = record(event?.payload), receipt = record(payload?.receipt)
  if (rows.length !== 1 || event.type !== "item.delta" || event.actor !== "orchestrator" || event.taskId !== scope.rootTaskId
    || event.correlationId !== scope.turnId || event.causationId !== latest.stepId || event.consumed !== true
    || steeringReconciliationSequence(event.cursor) !== latest.inputThroughSequence
    || (steeringReconciliationSequence(event.sequence) ?? 0n) <= latest.inputThroughSequence
    || payload?.revision !== admissionRevision || Object.hasOwn(payload, "observedRevision") || typeof payload.fingerprint !== "string"
    || !Array.isArray(receipt?.nodes) || receipt.nodes.length !== nodes.length || receipt.status !== "accepted"
    || !receiptMatches(receipt.nodes, nodes)) return null
  const causes = taskGraphProposalCausationByNodeKey(rows, item, graph.snapshot, scope)
  const caused = [...causes].filter(([, stepId]) => stepId === latest.stepId).map(([key]) => key)
  if (caused.length !== nodes.length || new Set(caused).size !== nodes.length
    || nodes.some(node => !caused.includes(node.key))) return null
  const accepted = record(payload.item)
  if (!accepted || accepted.stepId !== latest.stepId || accepted.revision !== admissionRevision || !same(accepted.content, graph.snapshot)) return null
  return { admissionDigest: digestText(canonicalTaskGraphJson({ eventId: event.id, sequence: event.sequence, stepId: latest.stepId,
    inputId: input.id, inputSequence: latest.inputThroughSequence.toString(), revision: admissionRevision, fingerprint: payload.fingerprint,
    nodes: receipt.nodes })) }
}

function checkpoint(graph: LoadedGraph, key: string): bigint | null {
  const value = graph.sourceInputCheckpointByNodeKey?.get(key)?.inputThroughSequence
  return typeof value === "bigint" ? value : null
}
function nodesForKeys(nodes: readonly StoredTaskGraphNode[], keys: readonly string[]): StoredTaskGraphNode[] | null {
  const found = keys.map(key => nodes.find(node => node.key === key))
  return found.length === keys.length && found.every((node): node is StoredTaskGraphNode => node !== undefined) ? found : null
}
function analyst(node: StoredTaskGraphNode): boolean { return node.templateId === "analyst" && !node.nativeDelegation
  && node.verificationDisposition === "typed" && node.verification?.role === "analyst" }
function scout(node: StoredTaskGraphNode): boolean { return node.templateId === "scout" && !node.nativeDelegation
  && node.verificationDisposition === "typed" && node.verification?.role === "scout" && !node.repairOf }
function member(graph: FreshGraph, node: StoredTaskGraphNode): Member {
  return { nodeIndex: graph.snapshot.nodes.indexOf(node), nodeKey: node.key, taskId: node.taskId, attempt: graph.tasks.get(node.taskId)!.attemptCount! }
}
function receiptMatches(values: readonly unknown[], nodes: readonly StoredTaskGraphNode[]): boolean {
  const expected = new Map(nodes.map(node => [node.key, node.taskId] as const)), seen = new Set<string>()
  return values.every(value => {
    const row = record(value)
    if (!row || typeof row.key !== "string" || typeof row.taskId !== "string" || seen.has(row.key)
      || expected.get(row.key) !== row.taskId || row.status !== "queued" && row.status !== "waiting") return false
    seen.add(row.key)
    return true
  }) && seen.size === expected.size
}
function sortedBindings(value: readonly Readonly<{ nodeKey: string }>[] | undefined) {
  return value ? [...value].sort((left, right) => left.nodeKey.localeCompare(right.nodeKey)) : undefined
}
function digestCanonicalJson(value: string): string | null { return /^[\s\S]{1,131072}$/.test(value) ? digestText(value) : null }
function digestText(value: string): string { return createHash("sha256").update(value).digest("hex") }
function same(left: unknown, right: unknown): boolean { return left !== undefined && right !== undefined && canonicalTaskGraphJson(left) === canonicalTaskGraphJson(right) }
function isFreshGraph(graph: LoadedGraph): graph is FreshGraph { return graph.item !== null && graph.snapshot !== null && graph.state !== null }
function record(value: unknown): Row | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return null } })() : value
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  try { const prototype = Object.getPrototypeOf(parsed); return prototype === Object.prototype || prototype === null ? parsed as Row : null } catch { return null }
}
