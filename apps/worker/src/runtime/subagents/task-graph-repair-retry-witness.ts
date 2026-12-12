import { createHash } from "node:crypto"
import { taskGraphVerificationCheckDependencyNodeKeys, taskGraphVerificationRole } from "../planning/task-graph-verification.js"
import type { TaskGraphNodeProposal } from "../planning/task-graph.js"
import { parseTaskGraphVerificationReport } from "./task-graph-command-port.js"
import { loadTaskGraphDependencyResults } from "./task-graph-pg-dependency-context-loader.js"
import type { TaskGraphSourceCheckpoint } from "./task-graph-pg-source-provenance.js"
import type { Queryable } from "./pg-store-persistence.js"
import { materializeTaskGraphDependencyContext } from "./task-graph-dependency-context.js"
import { projectTaskGraphDependencySourceIntent } from "./task-graph-source-intent-context.js"
import { TASK_GRAPH_RESULT_PROJECTION_SCHEMA, type TaskGraphScheduleInput } from "./task-graph-command-port.js"
import { canonicalTaskGraphJson, type TaskGraphSnapshot } from "./task-graph-snapshot.js"

type Node = TaskGraphSnapshot["nodes"][number]
export type TaskGraphRepairRetryAttempt = Readonly<{
  node: Node; status: string; result: unknown; context: unknown; checkpoint: TaskGraphSourceCheckpoint | null | undefined
}>
type WitnessOptions = Readonly<{
  client: Queryable
  input: TaskGraphScheduleInput
  rootTarget: Node
  proposal: TaskGraphNodeProposal
  graphNodes: readonly Node[]
  priorAttempts: readonly TaskGraphRepairRetryAttempt[]
  currentInputCheckpoint: TaskGraphSourceCheckpoint | null | undefined
  sourceInputCheckpointByNodeKey: ReadonlyMap<string, TaskGraphSourceCheckpoint | null> | undefined
}>

/** Resolves the immutable original node behind a nested repair target. */
export function findTaskGraphRepairRootTarget(target: Node, graphNodes: readonly Node[], rootTaskId: string): Node | undefined {
  const byKey = new Map(graphNodes.map(node => [node.key, node] as const)), seen = new Set([target.key])
  let current = target
  while (current.repairOf) {
    const relation = current.repairOf, parent = byKey.get(relation.nodeKey)
    if (relation.graphRootTaskId !== rootTaskId || seen.has(relation.nodeKey) || !parent || parent.taskId !== relation.taskId) return undefined
    current = parent
    seen.add(current.key)
  }
  return current
}

/** Enforces the bounded retry only after two exact failed repairs cover this criterion. */
export async function assertTaskGraphRepairRetryHasProgress(options: WitnessOptions): Promise<void> {
  const { client, input, rootTarget, proposal, graphNodes } = options
  const relation = proposal.repairOf
  if (!relation || !rootTarget.verification) return
  const immediateTarget = graphNodes.find(node => node.key === relation.nodeKey && node.taskId === relation.taskId)
  if (!immediateTarget || findTaskGraphRepairRootTarget(immediateTarget, graphNodes, input.scope.rootTaskId) !== rootTarget) {
    throw new Error("task_graph_repair_target_unresolved")
  }
  for (const criterionId of relation.criterionIds) {
    if (!rootTarget.verification.criteria.some(item => item.id === criterionId)) throw new Error("task_graph_repair_target_unresolved")
    const attempts = options.priorAttempts.filter(attempt => attempt.status === "failed"
      && attempt.node.repairOf?.criterionIds.includes(criterionId)
      && findTaskGraphRepairRootTarget(attempt.node, graphNodes, input.scope.rootTaskId) === rootTarget)
    if (attempts.length < 2) continue
    const checkpoints = attempts.map(attempt => attempt.checkpoint)
    const current = options.currentInputCheckpoint
    const checkpointsBound = attempts.every(attempt => {
      const source = options.sourceInputCheckpointByNodeKey?.get(attempt.node.key), value = attempt.checkpoint
      return source !== null && source !== undefined && value !== null && value !== undefined
        && source.inputThroughSequence === value.inputThroughSequence
    })
    if (current && checkpointsBound && checkpoints.every((value): value is TaskGraphSourceCheckpoint => value !== null && value !== undefined)
      && hasStrictlyNewerInput(current, checkpoints as TaskGraphSourceCheckpoint[])
      && await hasConsumedRootInput(client, input, current, checkpoints as TaskGraphSourceCheckpoint[])) continue

    const criterion = rootTarget.verification.criteria.find(item => item.id === criterionId)
    const relevantKeys = criterion ? taskGraphVerificationCheckDependencyNodeKeys(criterion.check) : []
    const candidateKeys = new Set(proposal.dependsOn)
    const selectedKeys = relevantKeys.filter(key => candidateKeys.has(key))
    if (selectedKeys.length && await hasNewRelevantDependencyEvidence(client, input, selectedKeys, graphNodes, attempts)) continue
    throw Object.assign(new Error("A new verified prerequisite is required before another repair."), {
      code: "task_graph_repair_retry_exhausted",
    })
  }
}

function hasStrictlyNewerInput(current: TaskGraphSourceCheckpoint, previous: readonly TaskGraphSourceCheckpoint[]): boolean {
  return previous.every(checkpoint => current.inputThroughSequence > checkpoint.inputThroughSequence)
}

async function hasConsumedRootInput(
  client: Queryable, input: TaskGraphScheduleInput, current: TaskGraphSourceCheckpoint,
  previous: readonly TaskGraphSourceCheckpoint[],
): Promise<boolean> {
  const maxPrevious = previous.reduce((max, checkpoint) => checkpoint.inputThroughSequence > max ? checkpoint.inputThroughSequence : max, 0n)
  if (current.inputThroughSequence <= maxPrevious) return false
  const result = await client.query(`WITH current_step AS MATERIALIZED (
      SELECT step."id", step."ordinal", step."inputThroughSequence"
      FROM "agent_steps" AS step
      JOIN "agent_turns" AS turn ON turn."id" = step."turnId" AND turn."sessionId" = step."sessionId"
      JOIN "agent_sessions" AS session ON session."id" = step."sessionId" AND session."userId" = turn."userId"
      JOIN "sub_agent_tasks" AS root ON root."id" = step."taskId" AND root."sessionId" = step."sessionId" AND root."turnId" = step."turnId"
      WHERE step."id" = $1 AND step."sessionId" = $2 AND step."turnId" = $3 AND step."taskId" = $4
        AND step."status" = 'streaming' AND step."inputThroughSequence" = $8::bigint
        AND turn."rootTaskId" = $4 AND turn."userId" = $5 AND turn."status" = 'in_progress'
        AND turn."leaseOwnerId" = $6 AND turn."leaseVersion" = $7 AND turn."leaseExpiresAt" > clock_timestamp()
        AND root."rootTaskId" = $4 AND root."parentTaskId" IS NULL AND root."status" = 'running'
        AND root."leaseOwner" = $10 AND root."attemptCount" = $11 AND root."interruptRequestedAt" IS NULL
        AND root."leaseExpiresAt" > clock_timestamp()
        AND session."status" NOT IN ('aborted', 'archived') AND session."userId" = $5
      FOR SHARE OF step
    )
    SELECT EXISTS (
      SELECT 1 FROM current_step AS current
      JOIN "agent_inputs" AS input ON input."sessionId" = $2 AND input."targetTurnId" = $3 AND input."userId" = $5
      JOIN "agent_steps" AS consumed ON consumed."id" = input."consumedByStepId"
      WHERE input."delivery" IN ('steer', 'follow_up') AND input."status" = 'consumed'
        AND input."consumedAt" IS NOT NULL AND input."cancelledAt" IS NULL
        AND input."acceptedSequence" > $9::bigint AND input."acceptedSequence" <= $8::bigint
        AND consumed."sessionId" = $2 AND consumed."turnId" = $3 AND consumed."taskId" = $4
        AND consumed."attempt" = 1 AND consumed."ordinal" <= current."ordinal"
        AND consumed."inputThroughSequence" >= input."acceptedSequence" AND consumed."inputThroughSequence" <= $8::bigint
        AND jsonb_typeof(consumed."consumedInputIds") = 'array'
        AND consumed."consumedInputIds" @> jsonb_build_array(input."id")
        AND ((consumed."id" = current."id" AND consumed."status" = 'streaming')
          OR (consumed."ordinal" < current."ordinal" AND consumed."status" = 'completed'))
    ) AS "hasProgress"`,
  [input.scope.stepId, input.scope.sessionId, input.scope.turnId, input.scope.rootTaskId, input.scope.userId,
    input.scope.turnLeaseOwner, input.scope.turnLeaseVersion, current.inputThroughSequence.toString(), maxPrevious.toString(),
    input.scope.parentLeaseOwner, input.scope.parentAttemptCount])
  return (result.rows[0] as Record<string, unknown> | undefined)?.hasProgress === true
}

async function hasNewRelevantDependencyEvidence(
  client: Queryable, input: TaskGraphScheduleInput, relevantKeys: readonly string[],
  graphNodes: readonly Node[], attempts: readonly TaskGraphRepairRetryAttempt[],
): Promise<boolean> {
  const current = await currentDependencyWitnesses(client, input, relevantKeys, graphNodes)
  if (!current) return false
  const byKey = new Map(graphNodes.map(node => [node.key, node] as const))
  const histories = attempts.map(attempt => parseDependencyWitnesses(attempt.context, attempt.node.dependsOn, relevantKeys, byKey))
  if (histories.some(value => value === null)) return false
  return relevantKeys.some(key => {
    const digest = current.get(key)
    return !!digest && histories.every(history => history?.has(key) && history.get(key) !== digest)
  })
}

async function currentDependencyWitnesses(
  client: Queryable, input: TaskGraphScheduleInput, keys: readonly string[], graphNodes: readonly Node[],
): Promise<ReadonlyMap<string, string> | null> {
  try {
    const dependencies = await loadTaskGraphDependencyResults(client, input.scope, keys, graphNodes)
    if (dependencies.length !== keys.length) return null
    const context = materializeTaskGraphDependencyContext({}, input.scope, keys, dependencies)
    return parseDependencyWitnesses(context, keys, keys, new Map(graphNodes.map(node => [node.key, node] as const)))
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("task_graph_dependency_")) return null
    throw error
  }
}

function parseDependencyWitnesses(
  contextValue: unknown, expectedKeys: readonly string[], relevantKeys: readonly string[], nodes: ReadonlyMap<string, Node>,
): ReadonlyMap<string, string> | null {
  const context = record(contextValue), stored = context && record(context.taskGraphDependencyResults)
  if (!stored) return expectedKeys.length === 0 ? new Map() : null
  if (!exactKeys(stored, "items,schemaVersion") || stored.schemaVersion !== "agent-harness.v2.task-graph.dependency-evidence"
    || !denseArray(stored.items, 8) || stored.items.length !== expectedKeys.length) return null
  const expected = new Set(expectedKeys), relevant = new Set(relevantKeys), seen = new Set<string>(), result = new Map<string, string>()
  for (const value of stored.items) {
    const item = record(value), key = item?.dependencyKey
    if (!item || typeof key !== "string" || !expected.has(key) || seen.has(key) || !validContextItemShape(item)) return null
    seen.add(key)
    const node = nodes.get(key)
    if (!node || !validDependencyRole(item.role, node) || item.taskStatus !== "completed") return null
    if (relevant.has(key)) {
      const digest = relevantScoutEvidenceDigest(item, node)
      if (!digest) return null
      result.set(key, digest)
    }
  }
  return seen.size === expected.size ? result : null
}

function relevantScoutEvidenceDigest(item: Record<string, unknown>, node: Node): string | null {
  if (node.verificationDisposition !== "typed" || node.verification?.role !== "scout"
    || item.role !== "scout" || !validScoutProjection(item.result)) return null
  const report = parseTaskGraphVerificationReport(item.verification, node.verification.criteria.map(criterion => criterion.id))
  const lineage = report && normalizedRepairLineage(report, item.repairLineage)
  if (!report || !lineage || !digest(report.evidenceDigest) || !digest(report.resultDigest)) return null
  try {
    return createHash("sha256").update(canonicalTaskGraphJson({ dependencyKey: item.dependencyKey, taskId: node.taskId,
      verifierVersion: report.verifierVersion, status: report.status, evidenceDigest: report.evidenceDigest,
      resultDigest: report.resultDigest, repairLineage: lineage }), "utf8").digest("hex")
  } catch { return null }
}

function normalizedRepairLineage(report: NonNullable<ReturnType<typeof parseTaskGraphVerificationReport>>, value: unknown): string | null {
  if (report.status === "passed") return value === undefined ? "[]" : null
  if (report.status !== "failed" || !denseArray(value, 8) || !value.length) return null
  const counts = new Map<string, number>(), entries: Array<Record<string, unknown>> = []
  for (const entryValue of value) {
    const entry = record(entryValue)
    if (!entry || !exactKeys(entry, "criterionIds,evidenceDigest,resultDigest,verifierVersion")
      || entry.verifierVersion !== report.verifierVersion || !digest(entry.evidenceDigest) || !digest(entry.resultDigest)
      || !denseArray(entry.criterionIds, 8) || !entry.criterionIds.length || entry.criterionIds.some(id => typeof id !== "string")) return null
    const criterionIds = [...entry.criterionIds as string[]].sort()
    entries.push({ criterionIds, evidenceDigest: entry.evidenceDigest, resultDigest: entry.resultDigest, verifierVersion: entry.verifierVersion })
    for (const id of criterionIds) counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  const unresolved = report.criteria.filter(item => item.status !== "passed").map(item => item.criterionId)
  if (!unresolved.length || !unresolved.every(id => counts.get(id) === 1) || [...counts.keys()].some(id => !unresolved.includes(id))) return null
  return canonicalTaskGraphJson(entries.sort((left, right) => canonicalTaskGraphJson(left).localeCompare(canonicalTaskGraphJson(right))))
}

function validScoutProjection(value: unknown): boolean {
  const projection = record(value)
  if (!projection || !exactKeys(projection, "availability,candidateCount,candidates,evidenceCount,role,schemaVersion,status,trust")
    || projection.schemaVersion !== TASK_GRAPH_RESULT_PROJECTION_SCHEMA || projection.trust !== "untrusted"
    || projection.availability !== "available" || projection.role !== "scout"
    || (projection.status !== "completed" && projection.status !== "partial")
    || !count(projection.candidateCount) || !count(projection.evidenceCount) || !denseArray(projection.candidates, 3)) return false
  if (projection.candidates.length !== Math.min(projection.candidateCount, 3)) return false
  return projection.candidates.every(raw => {
    const candidate = record(raw)
    return !!candidate && exactKeys(candidate, "evidenceKinds,jobId,source") && safeId(candidate.jobId)
      && typeof candidate.source === "string" && ["greenhouse", "lever", "workday", "smartrecruiters", "personio", "other"].includes(candidate.source)
      && denseArray(candidate.evidenceKinds, 4) && candidate.evidenceKinds.every(kind => typeof kind === "string" && ["job", "persona", "resume", "source"].includes(kind))
      && new Set(candidate.evidenceKinds).size === candidate.evidenceKinds.length
  })
}

function validContextItemShape(item: Record<string, unknown>): boolean {
  const role = item.role, base = ["dependencyKey", "role", "taskStatus", "result"]
  const allowed = [...base, ...(role === "reviewer" ? ["dependencyTaskId"] : []), "verification", "repairLineage", "sourceIntent"]
  if (Object.keys(item).some(key => !allowed.includes(key)) || !base.every(key => Object.hasOwn(item, key)) || !record(item.result)) return false
  if (role === "reviewer" ? !safeId(item.dependencyTaskId) : Object.hasOwn(item, "dependencyTaskId")) return false
  if (Object.hasOwn(item, "sourceIntent") && !projectTaskGraphDependencySourceIntent(item.sourceIntent)) return false
  return true
}

function validDependencyRole(role: unknown, node: Node): boolean {
  if (role !== "scout" && role !== "analyst" && role !== "writer" && role !== "reviewer") return false
  return taskGraphVerificationRole(node.templateId) === undefined || taskGraphVerificationRole(node.templateId) === role
}
function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try { const prototype = Object.getPrototypeOf(value); return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : null } catch { return null }
}
function exactKeys(value: Record<string, unknown>, expected: string): boolean { return Object.keys(value).sort().join(",") === expected }
function denseArray(value: unknown, maximum: number): value is unknown[] {
  return Array.isArray(value) && value.length <= maximum && Reflect.ownKeys(value).length === value.length + 1
    && Reflect.ownKeys(value).every(key => key === "length" || typeof key === "string" && /^(0|[1-9][0-9]*)$/.test(key) && Number(key) < value.length)
}
function digest(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/.test(value) }
function count(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 }
function safeId(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/.test(value) }
