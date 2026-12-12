import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import type pg from "pg"
import { TASK_GRAPH_VERIFICATION_LIMITS } from "../planning/task-graph-verification-cross-node.js"
import type { TaskGraphVerificationEvidenceProjection } from "../planning/task-graph-verification.js"
import type { TaskGraphReadScope } from "../subagents/task-graph-command-port.js"
import type { TaskGraphSnapshot } from "../subagents/task-graph-snapshot.js"
import type { ClaimedInputs, StepCheckpoint } from "./input-claim-store.js"
import type { ContextSeedBlock, StepContextRequest } from "./step-context-builder.js"

type Queryable = Pick<pg.PoolClient, "query">
type TaskEvidence = readonly [id: string, attempt: number, role: string, status: string, failure: string | null, digest: string]
type CoverageGroup = Readonly<{ scoutNodePosition: number; actualCount: number; requiredCount: number }>
export type AnalystCoverageBinding = Readonly<{
  scope: TaskGraphReadScope
  graphItemId: string
  revision: number
  taskIds: readonly string[]
}>
export type AnalystCoverageReadback = Readonly<{
  stepId: string
  graphDigest: string
  checkpoint: StepCheckpoint
  taskEvidence: readonly TaskEvidence[]
}>
export type AnalystCoverageCandidate = Readonly<{
  binding: AnalystCoverageBinding
  observed: AnalystCoverageReadback
  verifyWithClient: (client: Queryable) => Promise<readonly CoverageGroup[] | undefined>
}>

const CURRENT_GRAPH = "task-graph-current"
const OBSERVATION_ID = "task-graph-analyst-coverage-shortfall"
const COVERAGE_LOCK_TIMEOUT_MS = 100
const COVERAGE_EXECUTION_BUDGET_MS = 750
const coverageCandidates = new WeakMap<object, AnalystCoverageCandidate>()
const confirmedClaims = new WeakMap<ClaimedInputs, Readonly<{ candidate: AnalystCoverageCandidate; groups: readonly CoverageGroup[] }>>()
const SHA256 = /^[a-f0-9]{64}$/

export function attachAnalystCoverageCandidate(value: object, candidate: AnalystCoverageCandidate): void {
  coverageCandidates.set(value, candidate)
}

export function carryAnalystCoverageCandidate(source: object, observation: object): void {
  const candidate = coverageCandidates.get(source)
  if (candidate) attachAnalystCoverageCandidate(observation, candidate)
}

function timeoutLimitMs(value: unknown, maximum: number): number | undefined {
  const parsed = typeof value === "number" ? value
    : typeof value === "string" && /^(?:0|[1-9][0-9]*)$/.test(value) ? Number(value) : NaN
  return Number.isSafeInteger(parsed) && parsed >= 0 ? Math.min(parsed || maximum, maximum) : undefined
}

function budgetedCoverageClient(client: Queryable, deadline: number, statementLimitMs: number): Queryable {
  return new Proxy(client, { get(target, property, receiver) {
    if (property !== "query") return Reflect.get(target, property, receiver)
    return async (queryText: unknown, values?: unknown[]) => {
      if (typeof queryText !== "string") throw new Error("Coverage advisory query must be bounded SQL")
      const remainingMs = Math.floor(deadline - performance.now())
      if (remainingMs < 1) throw new Error("Coverage advisory budget expired")
      await target.query(`SELECT set_config('statement_timeout', LEAST($1::int, $2::int)::text || 'ms', true)`,
        [remainingMs, statementLimitMs])
      if (performance.now() >= deadline) throw new Error("Coverage advisory budget expired")
      return target.query(queryText, values as never)
    }
  } }) as Queryable
}

export async function readOptionalAnalystCoverage<T>(client: Queryable, read: (client: Queryable) => Promise<T | undefined>): Promise<T | undefined> {
  const savepoint = "task_graph_analyst_coverage_advisory"
  await client.query(`SAVEPOINT ${savepoint}`)
  const deadline = performance.now() + COVERAGE_EXECUTION_BUDGET_MS
  try {
    const result = await client.query(`SELECT current_setting('lock_timeout') AS "outerLockTimeout",
        current_setting('statement_timeout') AS "outerStatementTimeout",
        MAX(setting::int) FILTER (WHERE name = 'lock_timeout') AS "lockTimeoutMs",
        MAX(setting::int) FILTER (WHERE name = 'statement_timeout') AS "statementTimeoutMs"
      FROM pg_settings WHERE name IN ('lock_timeout', 'statement_timeout') AND unit = 'ms'`)
    const settings = result.rows[0] as Record<string, unknown> | undefined
    const lockLimitMs = timeoutLimitMs(settings?.lockTimeoutMs, COVERAGE_LOCK_TIMEOUT_MS)
    const statementLimitMs = timeoutLimitMs(settings?.statementTimeoutMs, COVERAGE_EXECUTION_BUDGET_MS)
    if (typeof settings?.outerLockTimeout !== "string" || typeof settings.outerStatementTimeout !== "string"
      || lockLimitMs === undefined || statementLimitMs === undefined || performance.now() >= deadline) throw new Error("Coverage advisory settings unavailable")
    await client.query(`SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)`,
      [`${lockLimitMs}ms`, `${statementLimitMs}ms`])
    const advisoryClient = budgetedCoverageClient(client, deadline, statementLimitMs)
    const value = await read(advisoryClient)
    if (value === undefined || performance.now() >= deadline) throw new Error("Coverage advisory evidence unavailable")
    await client.query(`SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)`,
      [settings.outerLockTimeout, settings.outerStatementTimeout])
    await client.query(`RELEASE SAVEPOINT ${savepoint}`)
    return value
  } catch { /* Restore the exact enclosing GUCs and discard advisory locks. */
    await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`)
  }
  await client.query(`RELEASE SAVEPOINT ${savepoint}`)
  return undefined
}

export async function readAnalystCoverageBasis(client: Queryable, binding: AnalystCoverageBinding, lockGraph = false): Promise<AnalystCoverageReadback | undefined> {
  const { scope, graphItemId, revision, taskIds } = binding
  if (scope.parentTaskId !== scope.rootTaskId || taskIds.length < 3 || taskIds.length > 9 || new Set(taskIds).size !== taskIds.length) return undefined
  // Materialize the exact graph row before reading the bounded child evidence.
  const result = await client.query(`WITH graph_basis AS MATERIALIZED (
      SELECT graph."sessionId", graph."turnId", graph."taskId", graph."content" FROM "agent_items" AS graph
      JOIN "agent_sessions" AS session ON session."id" = graph."sessionId" AND session."userId" = $1
      JOIN "agent_turns" AS turn ON turn."id" = graph."turnId" AND turn."sessionId" = graph."sessionId"
      JOIN "sub_agent_tasks" AS root ON root."id" = graph."taskId" AND root."rootTaskId" = root."id"
        AND root."sessionId" = graph."sessionId" AND root."turnId" = graph."turnId" AND root."parentTaskId" IS NULL
      WHERE graph."sessionId" = $2 AND graph."turnId" = $3 AND graph."taskId" = $4
        AND graph."id" = $9 AND graph."revision" = $10 AND graph."type" = 'task_graph'
        AND turn."userId" = $1 AND turn."rootTaskId" = $4 AND turn."status" = 'in_progress'
        AND turn."leaseOwnerId" = $5 AND turn."leaseVersion" = $6 AND turn."leaseExpiresAt" > clock_timestamp()
        AND turn."source" = 'user' AND turn."executionMode" = 'canonical_task_graph'
        AND jsonb_typeof(turn."input") = 'object' AND NOT (turn."input" ? 'input') AND turn."input"->'intent' = $12::jsonb
        AND root."role" = 'orchestrator' AND root."taskType" = 'root' AND root."status" = 'running'
        AND root."leaseOwner" = $7 AND root."attemptCount" = $8 AND root."leaseExpiresAt" > clock_timestamp()
        AND root."interruptRequestedAt" IS NULL${lockGraph ? ' FOR SHARE OF graph' : ''}
    )
    SELECT step."id" AS "stepId", step."inputThroughSequence"::text AS "throughSequence", step."consumedInputIds",
      encode(sha256(convert_to(graph."content"::text, 'UTF8')), 'hex') AS "graphDigest",
      (SELECT jsonb_agg(jsonb_build_array(task."id", task."attemptCount", task."role", task."status", task."failureReason",
        encode(sha256(convert_to(jsonb_build_array(task."taskType", task."expectedOutputSchema",
          task."allowedActions", task."context", task."result")::text, 'UTF8')), 'hex')) ORDER BY task."id")
       FROM "sub_agent_tasks" AS task WHERE task."id" = ANY($11::text[]) AND task."sessionId" = graph."sessionId"
         AND task."turnId" = graph."turnId" AND task."rootTaskId" = graph."taskId" AND task."parentTaskId" = graph."taskId"
         AND jsonb_typeof(task."result") = 'object') AS "taskEvidence"
    FROM graph_basis AS graph
    JOIN "agent_steps" AS step ON step."sessionId" = graph."sessionId" AND step."turnId" = graph."turnId"
      AND step."taskId" = graph."taskId" AND step."status" = 'streaming' AND step."attempt" = 1
    WHERE NOT EXISTS (SELECT 1 FROM "agent_inputs" AS pending WHERE pending."sessionId" = graph."sessionId"
        AND pending."targetTurnId" = graph."turnId" AND pending."userId" = $1
        AND pending."delivery" IN ('steer', 'follow_up') AND pending."status" IN ('accepted', 'queued'))
    LIMIT 2`,
  [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, scope.turnLeaseOwner, scope.turnLeaseVersion,
    scope.parentLeaseOwner, scope.parentAttemptCount, graphItemId, revision, taskIds, JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT)])
  if (result.rows.length !== 1) return undefined
  const row = result.rows[0] as Record<string, unknown> | undefined
  const evidence = row?.taskEvidence, ids = row?.consumedInputIds
  if (typeof row?.stepId !== "string" || !row.stepId || typeof row.throughSequence !== "string"
    || typeof row.graphDigest !== "string" || !SHA256.test(row.graphDigest)
    || !/^(?:0|[1-9][0-9]{0,18})$/.test(row.throughSequence) || !Array.isArray(ids) || ids.length > 256
    || !ids.every(id => typeof id === "string" && id.length > 0) || new Set(ids).size !== ids.length
    || !Array.isArray(evidence) || evidence.length !== taskIds.length || !evidence.every(isTaskEvidence)
    || new Set(evidence.map(task => task[0])).size !== taskIds.length || !evidence.every(task => taskIds.includes(task[0]))) return undefined
  return { stepId: row.stepId, graphDigest: row.graphDigest, checkpoint: { inputThroughSequence: BigInt(row.throughSequence), consumedInputIds: ids }, taskEvidence: evidence }
}

function isTaskEvidence(row: unknown): row is TaskEvidence {
  return Array.isArray(row) && row.length === 6 && typeof row[0] === "string"
    && Number.isSafeInteger(row[1]) && row[1] > 0 && typeof row[2] === "string" && typeof row[3] === "string"
    && (row[4] === null || typeof row[4] === "string") && typeof row[5] === "string" && SHA256.test(row[5])
}

function sameCheckpoint(left: StepCheckpoint, right: StepCheckpoint): boolean {
  return left.inputThroughSequence === right.inputThroughSequence && left.consumedInputIds.length === right.consumedInputIds.length
    && left.consumedInputIds.every(id => right.consumedInputIds.includes(id))
}

export async function confirmAnalystCoverage(
  client: Queryable, userId: string, candidate: AnalystCoverageCandidate,
): Promise<readonly CoverageGroup[] | undefined> {
  const { binding, observed } = candidate
  if (binding.scope.userId !== userId) return undefined
  return readOptionalAnalystCoverage(client, async advisoryClient => {
    const { lockTaskGraphScope } = await import("../subagents/task-graph-pg-state.js")
    await lockTaskGraphScope(advisoryClient, { ...binding.scope, stepId: observed.stepId })
    const confirmed = await readAnalystCoverageBasis(advisoryClient, binding, true)
    if (!confirmed || confirmed.stepId !== observed.stepId || confirmed.graphDigest !== observed.graphDigest
      || !sameCheckpoint(confirmed.checkpoint, observed.checkpoint)
      || JSON.stringify(confirmed.taskEvidence) !== JSON.stringify(observed.taskEvidence)) return undefined
    const groups = await candidate.verifyWithClient(advisoryClient)
    return groups?.length ? groups : undefined
  })
}

export function analystCoverageForClaim(request: StepContextRequest, persisted: StepCheckpoint): AnalystCoverageCandidate | undefined {
  const graphs = request.snapshot.toolObservations.filter(observation => observation.id === CURRENT_GRAPH)
  const content = graphs.length === 1 ? graphs[0]?.content : undefined
  const candidate = content && typeof content === "object" ? coverageCandidates.get(content) : undefined
  if (!candidate) return undefined
  const { binding, observed } = candidate
  const scope = binding.scope
  if (scope.userId !== request.scope.userId || scope.sessionId !== request.sessionId || scope.turnId !== request.turnId
    || scope.rootTaskId !== request.taskId || observed.stepId !== request.stepId || binding.revision !== request.snapshot.taskGraphRevision
    || !sameCheckpoint(observed.checkpoint, persisted)) return undefined
  return candidate
}

export function recordConfirmedAnalystCoverage(claimed: ClaimedInputs, candidate: AnalystCoverageCandidate, groups: readonly CoverageGroup[]): void {
  confirmedClaims.set(claimed, { candidate, groups })
}

export function withAnalystCoverageObservation(
  request: StepContextRequest, claimed: ClaimedInputs, checkpoint: StepCheckpoint, hasUnresolvedSteer: boolean,
): readonly ContextSeedBlock[] {
  const snapshot = request.snapshot.toolObservations
  const observations = snapshot.some(observation => observation.id === OBSERVATION_ID)
    ? snapshot.filter(observation => observation.id !== OBSERVATION_ID) : snapshot
  const confirmed = confirmedClaims.get(claimed)
  if (hasUnresolvedSteer || !confirmed || confirmed.candidate !== analystCoverageForClaim(request, checkpoint)) return observations
  return [...observations, { id: OBSERVATION_ID, content: { kind: "task_graph_analyst_coverage_shortfall", groups: confirmed.groups } }]
}

export function projectAnalystCoverageShortfalls(
  snapshot: TaskGraphSnapshot,
  keys: readonly string[],
  minimumPercent: number,
  analyst: TaskGraphVerificationEvidenceProjection,
  sources: ReadonlyMap<string, TaskGraphVerificationEvidenceProjection>,
): readonly CoverageGroup[] | undefined {
  if (analyst.role !== "analyst" || !analyst.findings.length || analyst.findings.length > TASK_GRAPH_VERIFICATION_LIMITS.maxItems
    || snapshot.nodes.length > 16 || keys.length < 2 || keys.length > 8 || new Set(keys).size !== keys.length
    || !Number.isInteger(minimumPercent) || minimumPercent < 1 || minimumPercent > 100) return undefined
  const visibleScouts = snapshot.nodes.filter(node => node.templateId === "scout" || node.nativeDelegation?.role === "scout")
  const selected = visibleScouts.flatMap((node, index) => keys.includes(node.key)
    ? [{ source: sources.get(node.key), position: index + 1 }] : [])
  if (selected.length !== keys.length) return undefined
  const findings = new Set(analyst.findings.map(finding => finding.jobId))
  if (findings.size !== analyst.findings.length) return undefined
  const union = new Set<string>()
  const groups: CoverageGroup[] = []
  for (const { source, position } of selected) {
    if (source?.role !== "scout" || !source.candidates.length || source.candidates.length > TASK_GRAPH_VERIFICATION_LIMITS.maxItems) return undefined
    const candidates = new Set(source.candidates.map(item => item.jobId))
    if (candidates.size !== source.candidates.length) return undefined
    let actualCount = 0
    for (const id of candidates) {
      union.add(id)
      if (findings.has(id)) actualCount++
    }
    const requiredCount = Math.ceil(candidates.size * minimumPercent / 100)
    if (actualCount < requiredCount) groups.push({ scoutNodePosition: position, actualCount, requiredCount })
  }
  return groups.length && [...findings].every(id => union.has(id)) ? groups : undefined
}
