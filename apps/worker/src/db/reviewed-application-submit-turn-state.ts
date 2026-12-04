import type { PoolClient } from "pg"
import type { ApplicationSubmissionStartScope } from "./application-task-state.js"
import { hasExactResolvedApplicationSubmitWaitWithClient } from "./reviewed-application-submit-derived-wait.js"

export type ApplicationSubmissionTurnStopState = Readonly<{
  sessionStatus: string | undefined
  turnStatus: string | undefined
  interrupted: boolean
}>

type CompletedTurnRow = {
  status: string
  rootTaskId: string | null
  leaseOwnerId: string | null
  leaseStartedAt: Date | null
  leaseExpiresAt: Date | null
  leaseVersion: number
  revision: number
  completedAt: Date | null
}
type TerminalEventRow = {
  id: string
  type: string
  actor: string
  taskId: string | null
  itemId: string | null
  correlationId: string
  idempotencyKey: string | null
  payload: unknown
}

const NORMAL_TERMINAL_PAYLOAD_KEYS = "finalItemId,taskId,turnId,usage"
const USAGE_KEYS = "estimatedCostUsd,inputTokens,outputTokens"

export async function readApplicationSubmissionTurnStopStateWithClient(
  client: PoolClient,
  scope: ApplicationSubmissionStartScope,
): Promise<ApplicationSubmissionTurnStopState> {
  const session = await client.query<{ status: string }>(
    `SELECT "status" FROM "agent_sessions" WHERE "id" = $1 AND "userId" = $2`, [scope.sessionId, scope.userId],
  )
  const turn = await client.query<{ status: string }>(
    `SELECT "status" FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3`,
    [scope.turnId, scope.sessionId, scope.userId],
  )
  const interrupted = await client.query<{ stopped: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "type" = 'turn.interrupted') AS "stopped"`,
    [scope.sessionId, scope.turnId],
  )
  return {
    sessionStatus: session.rows[0]?.status,
    turnStatus: turn.rows[0]?.status,
    interrupted: interrupted.rows[0]?.stopped === true,
  }
}

/** Caller must already hold the source-material and exact Session/Turn owner fences. */
export async function hasNormallyCompletedApplicationSubmissionTurnWithClient(
  client: PoolClient,
  scope: ApplicationSubmissionStartScope,
): Promise<boolean> {
  return hasCompletedTurn(client, scope, true)
}

/** Read-only historical proof; never use this to authorize a new claim, write, or request. */
export async function hasNormallyCompletedApplicationSubmissionTurnForReplayWithClient(
  client: PoolClient,
  scope: ApplicationSubmissionStartScope,
): Promise<boolean> {
  if (scope.turnId !== scope.fillTurnId) return false
  return hasCompletedTurn(client, scope, false)
}

async function hasCompletedTurn(client: PoolClient, scope: ApplicationSubmissionStartScope, requireDerivedWait: boolean): Promise<boolean> {
  const session = await client.query<{ status: string }>(
    `SELECT "status" FROM "agent_sessions" WHERE "id" = $1 AND "userId" = $2`, [scope.sessionId, scope.userId],
  )
  const turn = await client.query<CompletedTurnRow>(`SELECT "status", "rootTaskId", "leaseOwnerId", "leaseStartedAt",
    "leaseExpiresAt", "leaseVersion", "revision", "completedAt" FROM "agent_turns"
    WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3 LIMIT 2`,
  [scope.turnId, scope.sessionId, scope.userId])
  const row = turn.rows[0]
  const sessionStatus = session.rows[0]?.status
  if (session.rows.length !== 1 || !["running", "completed", "waiting_for_user"].includes(sessionStatus ?? "")
    || turn.rows.length !== 1 || !row || row.status !== "completed" || !nonEmpty(row.rootTaskId)
    || row.leaseOwnerId !== null || row.leaseStartedAt !== null || row.leaseExpiresAt !== null
    || !Number.isSafeInteger(row.leaseVersion) || row.leaseVersion < 1 || !validDate(row.completedAt)) return false

  const events = await client.query<TerminalEventRow>(`SELECT "id", "type", "actor", "taskId", "itemId", "correlationId", "idempotencyKey", "payload"
    FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2
      AND "type" IN ('turn.completed', 'turn.failed', 'turn.interrupted', 'turn.interrupt.requested') LIMIT 2`,
  [scope.sessionId, scope.turnId])
  if (events.rows.length !== 1 || !matchesNormalCompletionEvent(events.rows[0], scope, row.rootTaskId)) return false
  const event = events.rows[0]!
  const payload = plainRecord(event.payload)
  const finalItemId = payload?.finalItemId
  if (!payload || !nonEmpty(finalItemId)) return false
  const item = await client.query<{ id: string; stepId: string }>(`SELECT "id", "stepId" FROM "agent_items" WHERE "id" = $1 AND "sessionId" = $2
    AND "turnId" = $3 AND "taskId" = $4 AND "type" = 'agent_message' AND "status" = 'completed'
    AND "phase" = 'final_answer' AND "revision" = 1 AND "completedAt" IS NOT NULL LIMIT 2`,
  [finalItemId, scope.sessionId, scope.turnId, row.rootTaskId])
  if (item.rows.length !== 1 || item.rows[0]?.id !== finalItemId || item.rows[0]?.stepId !== event.correlationId) return false
  if (sessionStatus === "waiting_for_user" && requireDerivedWait) {
    return Number.isSafeInteger(row.revision) && row.revision >= 1
      && await hasExactResolvedApplicationSubmitWaitWithClient(client, scope, row.revision)
  }
  return true
}

export async function hasExpectedApplicationSubmissionStartMarkerWithClient(
  client: PoolClient,
  scope: ApplicationSubmissionStartScope,
  phase: "marker" | "boundary",
): Promise<boolean> {
  const id = `evt_${scope.executionId}`
  const payload = {
    executionId: scope.executionId, workerTaskId: scope.workerTaskId, applicationTaskId: scope.applicationTaskId,
    userId: scope.userId, jobId: scope.jobId, sessionId: scope.sessionId, fillTurnId: scope.fillTurnId,
    approvalId: scope.approvalId, constraintHash: scope.constraintHash,
  }
  const starts = await client.query<{ id: string; actor: string; exact: boolean }>(
    `SELECT "id", "actor", ("data" = $4::jsonb) AS "exact" FROM "application_task_events"
       WHERE "taskId" = $1 AND "type" = 'submission_execution_started'
         AND ("data"->>'approvalId' = $2 OR "id" = $3 OR "data"->>'workerTaskId' = $5) LIMIT 2 FOR UPDATE`,
    [scope.applicationTaskId, scope.approvalId, id, JSON.stringify(payload), scope.workerTaskId],
  )
  if (phase === "marker") return starts.rows.length === 0
  const marker = starts.rows[0]
  return starts.rows.length === 1 && marker?.id === id && marker.actor === "worker" && marker.exact === true
}

function matchesNormalCompletionEvent(row: TerminalEventRow | undefined, scope: ApplicationSubmissionStartScope, rootTaskId: string): boolean {
  if (!row || row.type !== "turn.completed" || row.id !== `turn:${scope.turnId}:event:turn-completed`
    || row.actor !== "orchestrator" || row.taskId !== rootTaskId
    || !nonEmpty(row.itemId) || !nonEmpty(row.correlationId)
    || row.idempotencyKey !== `turn:${scope.turnId}:event:turn-completed`) return false
  const payload = plainRecord(row.payload)
  if (!payload || keys(payload) !== NORMAL_TERMINAL_PAYLOAD_KEYS || payload.turnId !== scope.turnId
    || payload.taskId !== rootTaskId || payload.finalItemId !== row.itemId) return false
  const usage = plainRecord(payload.usage)
  return !!usage && keys(usage) === USAGE_KEYS
    && nonNegative(usage.inputTokens) && nonNegative(usage.outputTokens) && nonNegative(usage.estimatedCostUsd)
}

function plainRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype ? value as Record<string, unknown> : undefined
}

function keys(value: Record<string, unknown>): string { return Object.keys(value).sort().join(",") }
function nonEmpty(value: unknown): value is string { return typeof value === "string" && !!value.trim() && value.trim() === value }
function nonNegative(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value) && value >= 0 }
function validDate(value: unknown): value is Date { return value instanceof Date && Number.isFinite(value.getTime()) }
