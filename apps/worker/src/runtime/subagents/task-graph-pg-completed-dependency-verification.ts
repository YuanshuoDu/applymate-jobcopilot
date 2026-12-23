import { createHash } from "node:crypto"
import type pg from "pg"
import { evaluateTaskGraphVerification, taskGraphVerificationDependencyNodeKeys, type TaskGraphVerificationEvidenceProjection } from "../planning/task-graph-verification.js"
import { validateTaskGraphVerificationDependencySelectors, type TaskGraphVerificationCandidateProjectionV2 } from "../planning/task-graph-verification-cross-node.js"
import { canonicalTaskGraphJson, parseTaskGraphSnapshot, type StoredTaskGraphNode, type TaskGraphSnapshot } from "./task-graph-snapshot.js"
import type { GraphIdentityScope } from "./task-graph-pg-state.js"
import { verifyCompletedTaskGraphNodeEvidence } from "./task-graph-pg-verification.js"
import { parseStoredTaskGraphVerificationReport, type TaskGraphVerificationDependencyBinding } from "./task-graph-verification-report.js"
import { ROLE_RESULT_SCHEMA } from "./role-results.js"
import { TASK_GRAPH_TEMPLATES } from "./task-graph-templates.js"
import type { TaskGraphJobDescriptionWitnesses } from "./task-graph-job-description-proof.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
export type TaskGraphCompletedDependencyProof = Readonly<{
  projections: ReadonlyMap<string, TaskGraphVerificationEvidenceProjection>
  bindings: readonly TaskGraphVerificationDependencyBinding[]
  jobDescriptionWitnesses: ReadonlyMap<string, TaskGraphJobDescriptionWitnesses>
  scoutLocationCandidatesByNodeKey?: ReadonlyMap<string, readonly TaskGraphVerificationCandidateProjectionV2[]>
}>

/** Rebuild full current Scout evidence. A location view also requires the exact expected Scout binding. */
export async function verifyCompletedScoutDependencies(
  client: Queryable, scope: GraphIdentityScope, currentSnapshot: TaskGraphSnapshot, analyst: StoredTaskGraphNode,
  options?: Readonly<{ expectedLocationBinding: TaskGraphVerificationDependencyBinding }>,
): Promise<TaskGraphCompletedDependencyProof | null> {
  const contract = analyst.verification
  const keys = contract ? taskGraphVerificationDependencyNodeKeys(contract) : []
  const expectedLocationBinding = options?.expectedLocationBinding
  if (expectedLocationBinding && !keys.includes(expectedLocationBinding.nodeKey)) return null
  if (!keys.length) return { projections: new Map(), bindings: [], jobDescriptionWitnesses: new Map() }
  let snapshot: TaskGraphSnapshot
  try { snapshot = parseTaskGraphSnapshot(currentSnapshot) } catch { return null }
  if (!snapshot.nodes.some(node => node.taskId === analyst.taskId && node.key === analyst.key)
    || !validateTaskGraphVerificationDependencySelectors(snapshot.nodes)) return null
  const projections = new Map<string, TaskGraphVerificationEvidenceProjection>(), bindings: TaskGraphVerificationDependencyBinding[] = []
  const jobDescriptionWitnesses = new Map<string, TaskGraphJobDescriptionWitnesses>()
  const scoutLocationCandidatesByNodeKey = expectedLocationBinding
    ? new Map<string, readonly TaskGraphVerificationCandidateProjectionV2[]>() : undefined
  for (const key of keys) {
    const source = snapshot.nodes.find(node => node.key === key)
    if (!source || !analyst.dependsOn.includes(key) || source.templateId !== "scout" || source.verificationDisposition !== "typed"
      || source.verification?.role !== "scout") return null
    const result = await client.query(`SELECT task."id", task."sessionId", task."turnId", task."rootTaskId", task."parentTaskId",
        turn."rootTaskId" AS "turnRootTaskId", task."attemptCount", task."status", task."role", task."taskType", task."failureReason",
        task."expectedOutputSchema", task."allowedActions", task."result", session."userId" AS "userId"
      FROM "sub_agent_tasks" AS task JOIN "agent_sessions" AS session ON session."id" = task."sessionId"
      JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId"
      WHERE task."id" = $1 AND task."sessionId" = $2 AND task."turnId" = $3 AND task."rootTaskId" = $4
        AND task."parentTaskId" = $5 AND turn."rootTaskId" = $4 AND session."userId" = $6 AND turn."userId" = $6`,
    [source.taskId, scope.sessionId, scope.turnId, scope.rootTaskId, scope.parentTaskId, scope.userId])
    const task = result.rows[0] as Row | undefined
    if (!task || task.id !== source.taskId || task.sessionId !== scope.sessionId || task.turnId !== scope.turnId
      || task.rootTaskId !== scope.rootTaskId || task.parentTaskId !== scope.parentTaskId || task.turnRootTaskId !== scope.rootTaskId
      || task.userId !== scope.userId || task.status !== "completed" || task.failureReason !== null || task.role !== "scout"
      || !validAttempt(task.attemptCount) || !isValidScoutTaskEnvelope(source, task.taskType, task.expectedOutputSchema, task.allowedActions)) return null
    const envelope = parseObject(task.result)
    if (!envelope || envelope.status !== "completed" || !Object.hasOwn(envelope, "structuredResult")) return null
    const criterionIds = source.verification.criteria.map(criterion => criterion.id)
    const stored = parseStoredTaskGraphVerificationReport(envelope.taskGraphVerificationReport, criterionIds, [])
    if (!stored || stored.status !== "passed" || !stored.resultDigest || !stored.evidenceDigest) return null
    const locationBinding = expectedLocationBinding?.nodeKey === key ? expectedLocationBinding : undefined
    const verified = await verifyCompletedTaskGraphNodeEvidence(client, {
      scope: { ...scope, taskId: source.taskId, attemptCount: Number(task.attemptCount) },
      snapshot, node: source, structuredResult: envelope.structuredResult,
      ...(locationBinding ? { includeScoutLocationCandidates: true as const } : {}),
    })
    if (!verified.verified || verified.report.status !== "passed" || !verified.projection || verified.projection.role !== "scout"
      || canonicalTaskGraphJson(verified.report) !== canonicalTaskGraphJson({
        verifierVersion: stored.verifierVersion, status: stored.status, reasonCode: stored.reasonCode, criteria: stored.criteria,
        evidenceDigest: stored.evidenceDigest, resultDigest: stored.resultDigest,
      })) return null
    const binding = { nodeKey: key, taskId: source.taskId, attemptCount: Number(task.attemptCount),
      nodeDigest: digest(source), resultDigest: verified.report.resultDigest!, evidenceDigest: verified.report.evidenceDigest!, reportDigest: digest(verified.report) }
    if (locationBinding) {
      const candidates = verified.scoutLocationCandidates, originalCandidates = verified.projection.candidates
      if (!candidates || canonicalTaskGraphJson(locationBinding) !== canonicalTaskGraphJson(binding)
        || candidates.length !== originalCandidates.length) return null
      const sameCandidates = originalCandidates.every(({ jobId, evidenceIds }, index) => {
        const candidate = candidates[index]
        return candidate?.jobId === jobId && canonicalTaskGraphJson(candidate.evidenceIds) === canonicalTaskGraphJson(evidenceIds)
      })
      if (!sameCandidates) return null
      scoutLocationCandidatesByNodeKey?.set(key, candidates)
    }
    projections.set(key, verified.projection)
    if (verified.jobDescriptionWitnesses) jobDescriptionWitnesses.set(key, verified.jobDescriptionWitnesses)
    bindings.push(binding)
  }
  return { projections, bindings, jobDescriptionWitnesses, ...(scoutLocationCandidatesByNodeKey ? { scoutLocationCandidatesByNodeKey } : {}) }
}

export async function verifyRepairedTaskGraphFindings(
  client: Queryable, scope: GraphIdentityScope, snapshot: TaskGraphSnapshot, node: StoredTaskGraphNode,
  projection: TaskGraphVerificationEvidenceProjection,
): Promise<boolean> {
  const keys = node.verification ? taskGraphVerificationDependencyNodeKeys(node.verification) : []
  const proof = keys.length ? await verifyCompletedScoutDependencies(client, scope, snapshot, node) : { projections: new Map<string, TaskGraphVerificationEvidenceProjection>(), bindings: [] }
  return Boolean(proof && node.verification && evaluateTaskGraphVerification(node.verification, projection, proof.projections).status === "passed")
}

export function isValidScoutTaskEnvelope(source: StoredTaskGraphNode, taskType: unknown, schema: unknown, actions: unknown): boolean {
  const marker = parseObject(schema)
  if (!marker || !Reflect.ownKeys(marker).every(key => typeof key === "string")
    || Reflect.ownKeys(marker).sort().join(",") !== "role,schemaVersion"
    || marker.schemaVersion !== ROLE_RESULT_SCHEMA || marker.role !== "scout") return false
  if (!Array.isArray(actions) || actions.length > 32 || !Reflect.ownKeys(actions).every(key => key === "length"
    || typeof key === "string" && /^(0|[1-9][0-9]*)$/.test(key) && Number(key) < actions.length)
    || Reflect.ownKeys(actions).length !== actions.length + 1
    || Array.from({ length: actions.length }, (_, index) => {
      const action = actions[index]
      return typeof action === "string" && action.trim().length > 0 && action.length <= 128
    }).some(valid => !valid)) return false
  const exact = (expected: readonly string[]) => actions.length === expected.length && actions.every((action, index) => action === expected[index])
  const registered = source.registeredScoutEnvelope
  if (registered) return taskType === registered.taskType
    && canonicalTaskGraphJson(marker) === canonicalTaskGraphJson(registered.expectedOutputSchema)
    && exact(registered.allowedActions)
  return taskType === TASK_GRAPH_TEMPLATES.scout.taskType
    && canonicalTaskGraphJson(marker) === canonicalTaskGraphJson(TASK_GRAPH_TEMPLATES.scout.expectedOutputSchema)
    && (exact(TASK_GRAPH_TEMPLATES.scout.allowedActions) || exact(["jobs.get"]))
}
function validAttempt(value: unknown): boolean { return Number.isSafeInteger(value) && Number(value) >= 1 }
function digest(value: unknown): string { return createHash("sha256").update(canonicalTaskGraphJson(value)).digest("hex") }
function parseObject(value: unknown): Row | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return null } })() : value
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  try { const prototype = Object.getPrototypeOf(parsed); return prototype === Object.prototype || prototype === null ? parsed as Row : null } catch { return null }
}
