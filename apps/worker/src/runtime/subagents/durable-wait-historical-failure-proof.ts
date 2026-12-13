import type pg from "pg"
import { AGENT_STREAM_SCHEMA_VERSION } from "@jobcopilot/agent-protocol"
import { parseDiscoveryAttemptSidecar } from "./child-discovery-attempt.js"
import { TASK_GRAPH_CHILD_DEADLINE_FAILURE_REASON } from "./task-graph-child-deadline.js"
import { parseDiscoveryRecovery } from "./task-graph-discovery-recovery-contract.js"
import { isTaskGraphOperationalNoResultEnvelope } from "./task-graph-pg-operational-failure-evidence.js"
import { parseTaskGraphVerificationReport, taskGraphVerificationReportMatchesStatus, type TaskGraphVerificationReport } from "./task-graph-command-port.js"
import type { GraphIdentityScope } from "./task-graph-pg-state.js"
import { canonicalTaskGraphJson, parseTaskGraphEvent, parseTaskGraphSnapshot, taskGraphItemId, taskGraphLifecycleKey, type StoredTaskGraphNode } from "./task-graph-snapshot.js"

type Client = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type HistoricalFailureTask = Readonly<Record<string, unknown>>
type Input = Readonly<{ scope: GraphIdentityScope; task: HistoricalFailureTask; archivedReport: unknown }>
export type ConsumedTaskGraphFailureReport = Readonly<{ criterionIds: readonly string[]; report: TaskGraphVerificationReport }>

export const SCOUT_SHARED_OUTPUT_BUDGET_DENIAL = "output_budget_exhausted"

export function filterReplayedFailureReason(archived: unknown, authoritative: unknown): unknown {
  const budgetDenial = SCOUT_SHARED_OUTPUT_BUDGET_DENIAL
  return archived !== authoritative && (archived === budgetDenial || authoritative === budgetDenial) ? null : archived
}

// These reasons are only for re-reading a report already archived in a consumed wait.
const HISTORICAL_FAILURE_REASONS = new Set([
  "child_resume_unavailable", "child_resume_evidence_unavailable", TASK_GRAPH_CHILD_DEADLINE_FAILURE_REASON,
])
const FAILED_SCOUT_RESULT_FIELDS = ["status", "stepCount", "toolCallCount", "finalItemId", "discoveryAttempt", "discoveryRecovery"]
const EVENT_LIMIT = 2
const MAX_SEQUENCE = 9_223_372_036_854_775_807n

export function isOrdinaryBudgetScoutNode(node: StoredTaskGraphNode): boolean {
  const registered = node.registeredScoutEnvelope
  return node.templateId === "scout" && node.verificationDisposition === "typed" && node.verification?.role === "scout"
    && !node.repairOf && !node.nativeDelegation
    && registered?.role === "scout" && registered.taskType === "job_discovery"
    && registered.allowedActions.includes("jobs.discover") && !registered.allowedActions.includes("scout.delegate")
}

function object(value: unknown): Row | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return null } })() : value
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  try {
    const prototype = Object.getPrototypeOf(parsed), descriptors = Object.getOwnPropertyDescriptors(parsed)
    return (prototype === Object.prototype || prototype === null) && Reflect.ownKeys(parsed).every(key => typeof key === "string"
      && descriptors[key]?.enumerable && "value" in descriptors[key]!) ? parsed as Row : null
  } catch { return null }
}
function exact(value: Row | null, keys: readonly string[]): value is Row {
  return value !== null && Reflect.ownKeys(value).length === keys.length
    && Reflect.ownKeys(value).every(key => typeof key === "string" && keys.includes(key))
}

/** Match the server's failed ChildExecutor envelope before or after adding its graph report. */
export function isSharedOutputBudgetDeniedScoutResult(value: unknown, attemptCount: number, stored: boolean): boolean {
  const row = object(value)
  if (!row || row.status !== "failed" || !Number.isSafeInteger(row.stepCount) || Number(row.stepCount) < 0
    || !Number.isSafeInteger(row.toolCallCount) || Number(row.toolCallCount) < 0
    || row.finalItemId !== null && (typeof row.finalItemId !== "string" || !row.finalItemId.trim())
    || Object.hasOwn(row, "taskGraphVerificationReport") !== stored
    || Object.keys(row).some(key => key !== "taskGraphVerificationReport" && !FAILED_SCOUT_RESULT_FIELDS.includes(key))) return false
  return (!Object.hasOwn(row, "discoveryAttempt") || parseDiscoveryAttemptSidecar(row.discoveryAttempt, attemptCount) !== null)
    && (!Object.hasOwn(row, "discoveryRecovery") || parseDiscoveryRecovery(row.discoveryRecovery)?.attemptCount === attemptCount)
}

function same(left: unknown, right: unknown): boolean {
  try { return canonicalTaskGraphJson(left) === canonicalTaskGraphJson(right) } catch { return false }
}
function sequence(value: unknown): string | null {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,18}$/.test(value)) return null
  try { return BigInt(value) <= MAX_SEQUENCE ? value : null } catch { return null }
}
function failureReport(value: unknown, criterionIds: readonly string[]): TaskGraphVerificationReport | null {
  const report = parseTaskGraphVerificationReport(value, criterionIds)
  return report?.status === "unverified" && report.reasonCode === "result_invalid"
    && report.evidenceDigest === null && report.resultDigest === null
    && report.criteria.every(item => item.status === "unverified" && item.reasonCode === "result_invalid")
    && taskGraphVerificationReportMatchesStatus(report, "failed") ? report : null
}

function receiptMatches(row: Row, scope: GraphIdentityScope, taskId: string, attemptCount: number, reason: string,
  role: "scout" | "analyst", archivedReport: unknown, authoritativeReport: unknown): ConsumedTaskGraphFailureReport | null {
  const payload = object(row.payload), item = object(payload?.item), event = parseTaskGraphEvent(object(payload?.event))
  if (!exact(payload, ["kind", "event", "revision", "item"]) || payload?.kind !== "lifecycle" || !item || !event
    || event.type !== "task.failed" || event.failureReason !== reason || !Number.isSafeInteger(event.expectedRevision)
    || payload.revision !== event.expectedRevision + 1 || !exact(item, ["schemaVersion", "id", "sessionId", "turnId", "stepId", "taskId", "type", "status", "phase", "revision", "content", "startedAt", "completedAt", "createdAt", "updatedAt"])
    || item.schemaVersion !== AGENT_STREAM_SCHEMA_VERSION || item.id !== taskGraphItemId(scope.rootTaskId)
    || item.sessionId !== scope.sessionId || item.turnId !== scope.turnId || item.taskId !== scope.parentTaskId
    || item.type !== "task_graph" || item.revision !== payload.revision || item.phase !== null
    || !(item.status === "streaming" || item.status === "running")
    || !(item.stepId === null || typeof item.stepId === "string")) return null

  let snapshot
  try { snapshot = parseTaskGraphSnapshot(item.content) } catch { return null }
  const node = snapshot.nodes.find(candidate => candidate.taskId === taskId)
  if (!node || node.templateId !== role || node.verificationDisposition !== "typed"
    || !node.verification || node.verification.role !== role) return null
  if (reason === SCOUT_SHARED_OUTPUT_BUDGET_DENIAL && !isOrdinaryBudgetScoutNode(node)) return null
  const key = taskGraphLifecycleKey(scope.rootTaskId, node.key, attemptCount, "task.failed")
  const eventSequence = sequence(row.sequence)
  if (!eventSequence || typeof row.id !== "string" || row.sessionId !== scope.sessionId || row.turnId !== scope.turnId
    || row.itemId !== taskGraphItemId(scope.rootTaskId) || row.taskId !== taskId || row.type !== "item.delta"
    || row.actor !== "system" || row.correlationId !== scope.turnId || row.causationId !== null
    || row.idempotencyKey !== key || event.nodeKey !== node.key || event.idempotencyKey !== key
    || item.revision !== event.expectedRevision + 1 || !same(snapshot.nodes.find(candidate => candidate.key === event.nodeKey), node)
    || row.sessionUserId !== scope.userId || row.turnUserId !== scope.userId || row.turnRootTaskId !== scope.rootTaskId) return null

  const expectedOutbox = { eventId: row.id, sessionId: row.sessionId, turnId: row.turnId, itemId: row.itemId, taskId: row.taskId,
    sequence: eventSequence, type: row.type, actor: row.actor, correlationId: row.correlationId, causationId: row.causationId,
    idempotencyKey: row.idempotencyKey, payload: row.payload }
  if (row.outboxTopic !== "agent.session.event" || row.outboxAggregateId !== scope.sessionId
    || row.outboxIdempotencyKey !== `agent-event:${row.id}` || !same(row.outboxPayload, expectedOutbox)) return null

  const criterionIds = node.verification.criteria.map(criterion => criterion.id)
  const report = failureReport(authoritativeReport, criterionIds), archived = failureReport(archivedReport, criterionIds)
  return report && archived && same(report, archived) ? { criterionIds, report } : null
}

/** Revalidates only an already-consumed wait's typed failure report; this grants no replacement authority. */
export async function readConsumedTaskGraphFailureReport(client: Client, input: Input): Promise<ConsumedTaskGraphFailureReport | null> {
  const { scope, task } = input
  const taskId = task.id, attemptCount = task.attemptCount, role = task.role
  const result = object(task.result), authoritativeReport = result?.taskGraphVerificationReport
  const rolePair = role === "scout" && task.taskType === "job_discovery"
    || role === "analyst" && task.taskType === "job_analysis"
  if (!scope.userId || !scope.sessionId || !scope.turnId || !scope.rootTaskId || scope.parentTaskId !== scope.rootTaskId
    || typeof taskId !== "string" || taskId.trim() !== taskId || !taskId
    || task.status !== "failed" || typeof attemptCount !== "number" || !Number.isSafeInteger(attemptCount) || attemptCount < 1 || !rolePair
    || role !== "scout" && role !== "analyst"
    || typeof task.failureReason !== "string" || !authoritativeReport) return null
  if (task.failureReason === SCOUT_SHARED_OUTPUT_BUDGET_DENIAL
    ? role !== "scout" || !isSharedOutputBudgetDeniedScoutResult(result, attemptCount, true)
    : !HISTORICAL_FAILURE_REASONS.has(task.failureReason) || !isTaskGraphOperationalNoResultEnvelope(result)) return null

  const rows = await client.query<Row>(`SELECT event."id", event."sessionId", event."turnId", event."itemId", event."taskId", event."sequence"::text AS "sequence",
      event."type", event."actor", event."correlationId", event."causationId", event."idempotencyKey", event."payload",
      session."userId" AS "sessionUserId", turn."userId" AS "turnUserId", turn."rootTaskId" AS "turnRootTaskId",
      outbox."topic" AS "outboxTopic", outbox."aggregateId" AS "outboxAggregateId",
      outbox."idempotencyKey" AS "outboxIdempotencyKey", outbox."payload" AS "outboxPayload"
    FROM "agent_events" AS event
    JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $4
    JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId"
      AND turn."userId" = $4 AND turn."rootTaskId" = $5
    LEFT JOIN "agent_outbox" AS outbox ON outbox."idempotencyKey" = 'agent-event:' || event."id"
    WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."taskId" = $3
      AND event."itemId" = $6 AND event."type" = 'item.delta' AND event."actor" = 'system'
      AND event."correlationId" = $2 AND event."causationId" IS NULL
      AND event."payload"->>'kind' = 'lifecycle' AND event."payload"->'event'->>'type' = 'task.failed'
    ORDER BY event."sequence" DESC LIMIT ${EVENT_LIMIT}`, [scope.sessionId, scope.turnId, taskId, scope.userId,
    scope.rootTaskId, taskGraphItemId(scope.rootTaskId)])
  const currentAttemptSuffix = `:${attemptCount}:task.failed`
  const currentAttemptRows = rows.rows.filter(row => typeof row.idempotencyKey === "string"
    && row.idempotencyKey.endsWith(currentAttemptSuffix))
  if (currentAttemptRows.length !== 1) return null
  const row = currentAttemptRows[0]!
  return receiptMatches(row, scope, taskId, attemptCount, task.failureReason, role, input.archivedReport, authoritativeReport)
}
