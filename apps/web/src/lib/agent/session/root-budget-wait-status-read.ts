import { Prisma } from '@prisma/client'

export const ROOT_BUDGET_WAIT_STATUS_FLAG = 'AGENT_ROOT_CHILD_SHARED_STEP_BUDGET_ENABLED'
export const ROOT_BUDGET_WAIT_MAX_TARGETS = 64

export type RootBudgetWaitStatus = 'waiting' | 'ready' | 'timed_out' | 'scope_conflict' | 'interrupted' | 'closed'

export interface RootBudgetWaitStatusProjection {
  readonly status: RootBudgetWaitStatus
  readonly paused: boolean
  readonly deadlineAt: string
  readonly targetCount: number
  readonly endedTargetCount: number
}

export interface RootBudgetWaitStatusOwner {
  readonly userId: string
  readonly sessionId: string
  readonly turnId: string
  readonly rootTaskId: string
}

export type RootBudgetWaitStatusReader = Pick<Prisma.TransactionClient, '$queryRaw'>

interface RootBudgetWaitStatusRow {
  readonly waitId: unknown
  readonly userId: unknown
  readonly sessionId: unknown
  readonly turnId: unknown
  readonly rootTaskId: unknown
  readonly stepId: unknown
  readonly idempotencyKey: unknown
  readonly protocolVersion: unknown
  readonly anchorKind: unknown
  readonly anchorReceiptEventId: unknown
  readonly anchorStepId: unknown
  readonly anchorStepOrdinal: unknown
  readonly anchorRevision: unknown
  readonly status: unknown
  readonly errorCode: unknown
  readonly deadlineAt: unknown
  readonly createdAt: unknown
  readonly resolvedAt: unknown
  readonly suspendedAt: unknown
  readonly consumedAt: unknown
  readonly targetCount: unknown
  readonly endedTargetCount: unknown
  readonly targetIdsValid: unknown
  readonly matchedIdsValid: unknown
  readonly matchedSubset: unknown
  readonly sessionIdJoined: unknown
  readonly sessionUserId: unknown
  readonly sessionStatus: unknown
  readonly turnIdJoined: unknown
  readonly turnSessionId: unknown
  readonly turnUserId: unknown
  readonly turnRootTaskId: unknown
  readonly turnStatus: unknown
  readonly turnLeaseOwnerId: unknown
  readonly turnLeaseStartedAt: unknown
  readonly turnLeaseExpiresAt: unknown
  readonly rootId: unknown
  readonly rootSessionId: unknown
  readonly rootTurnId: unknown
  readonly rootRootTaskId: unknown
  readonly rootParentTaskId: unknown
  readonly rootRole: unknown
  readonly rootTaskType: unknown
  readonly rootStatus: unknown
  readonly rootLeaseOwner: unknown
  readonly rootLeaseExpiresAt: unknown
  readonly rootInterruptRequestedAt: unknown
  readonly rootClosedAt: unknown
  readonly stepIdJoined: unknown
  readonly stepSessionId: unknown
  readonly stepTurnId: unknown
  readonly stepTaskId: unknown
  readonly stepAttempt: unknown
  readonly stepStatus: unknown
  readonly readAt: unknown
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const STATUSES = new Set<RootBudgetWaitStatus>(['waiting', 'ready', 'timed_out', 'scope_conflict', 'interrupted', 'closed'])
const MAX_WAIT_MS = 60 * 60 * 1_000

export function rootBudgetWaitStatusEnabled(): boolean {
  return process.env[ROOT_BUDGET_WAIT_STATUS_FLAG] === 'true'
}

export async function readRootBudgetWaitStatus(
  client: RootBudgetWaitStatusReader,
  owner: RootBudgetWaitStatusOwner,
): Promise<RootBudgetWaitStatusProjection | null> {
  if (!rootBudgetWaitStatusEnabled() || ![owner.userId, owner.sessionId, owner.turnId, owner.rootTaskId].every(validId)) return null
  const rows = await client.$queryRaw<RootBudgetWaitStatusRow[]>(Prisma.sql`
    SELECT wait."id" AS "waitId", wait."userId", wait."sessionId", wait."turnId", wait."rootTaskId", wait."stepId",
      wait."idempotencyKey", wait."protocolVersion", wait."anchorKind", wait."anchorReceiptEventId", wait."anchorStepId",
      wait."anchorStepOrdinal", wait."anchorRevision", wait."status", wait."errorCode", wait."deadlineAt", wait."createdAt",
      wait."resolvedAt", wait."suspendedAt", wait."consumedAt",
      CASE WHEN jsonb_typeof(wait."targetTaskIds") = 'array' THEN jsonb_array_length(wait."targetTaskIds") ELSE NULL END AS "targetCount",
      CASE WHEN jsonb_typeof(wait."matchedTaskIds") = 'array' THEN jsonb_array_length(wait."matchedTaskIds") ELSE NULL END AS "endedTargetCount",
      CASE WHEN jsonb_typeof(wait."targetTaskIds") = 'array' THEN
        CASE WHEN jsonb_array_length(wait."targetTaskIds") BETWEEN 1 AND 64 THEN
          NOT EXISTS (SELECT 1 FROM jsonb_array_elements(wait."targetTaskIds") AS target(value)
            WHERE jsonb_typeof(target.value) IS DISTINCT FROM 'string' OR target.value #>> '{}' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$')
          AND (SELECT COUNT(*) = COUNT(DISTINCT target.value #>> '{}') FROM jsonb_array_elements(wait."targetTaskIds") AS target(value))
          AND COALESCE((SELECT array_agg(target.value #>> '{}' ORDER BY target.ordinality)
              = array_agg(target.value #>> '{}' ORDER BY (target.value #>> '{}') COLLATE "C")
            FROM jsonb_array_elements(wait."targetTaskIds") WITH ORDINALITY AS target(value, ordinality)), false)
        ELSE false END
      ELSE false END AS "targetIdsValid",
      CASE WHEN jsonb_typeof(wait."matchedTaskIds") = 'array' THEN
        CASE WHEN jsonb_array_length(wait."matchedTaskIds") BETWEEN 0 AND 64 THEN
          NOT EXISTS (SELECT 1 FROM jsonb_array_elements(wait."matchedTaskIds") AS matched(value)
            WHERE jsonb_typeof(matched.value) IS DISTINCT FROM 'string' OR matched.value #>> '{}' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$')
          AND (SELECT COUNT(*) = COUNT(DISTINCT matched.value #>> '{}') FROM jsonb_array_elements(wait."matchedTaskIds") AS matched(value))
          AND COALESCE((SELECT array_agg(matched.value #>> '{}' ORDER BY matched.ordinality)
              = array_agg(matched.value #>> '{}' ORDER BY (matched.value #>> '{}') COLLATE "C")
            FROM jsonb_array_elements(wait."matchedTaskIds") WITH ORDINALITY AS matched(value, ordinality)), true)
        ELSE false END
      ELSE false END AS "matchedIdsValid",
      CASE WHEN jsonb_typeof(wait."targetTaskIds") = 'array' THEN
        CASE WHEN jsonb_typeof(wait."matchedTaskIds") = 'array' THEN
          NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(wait."matchedTaskIds") AS matched(value)
            WHERE NOT (wait."targetTaskIds" @> jsonb_build_array(matched.value)))
        ELSE false END
      ELSE false END AS "matchedSubset",
      session."id" AS "sessionIdJoined", session."userId" AS "sessionUserId", session."status" AS "sessionStatus",
      turn."id" AS "turnIdJoined", turn."sessionId" AS "turnSessionId", turn."userId" AS "turnUserId",
      turn."rootTaskId" AS "turnRootTaskId", turn."status" AS "turnStatus", turn."leaseOwnerId" AS "turnLeaseOwnerId",
      turn."leaseStartedAt" AS "turnLeaseStartedAt", turn."leaseExpiresAt" AS "turnLeaseExpiresAt",
      root."id" AS "rootId", root."sessionId" AS "rootSessionId", root."turnId" AS "rootTurnId",
      root."rootTaskId" AS "rootRootTaskId", root."parentTaskId" AS "rootParentTaskId", root."role" AS "rootRole",
      root."taskType" AS "rootTaskType", root."status" AS "rootStatus", root."leaseOwner" AS "rootLeaseOwner",
      root."leaseExpiresAt" AS "rootLeaseExpiresAt", root."interruptRequestedAt" AS "rootInterruptRequestedAt", root."closedAt" AS "rootClosedAt",
      step."id" AS "stepIdJoined", step."sessionId" AS "stepSessionId", step."turnId" AS "stepTurnId",
      step."taskId" AS "stepTaskId", step."attempt" AS "stepAttempt", step."status" AS "stepStatus",
      clock_timestamp() AS "readAt"
    FROM "agent_root_budget_waits" AS wait
    LEFT JOIN "agent_sessions" AS session ON session."id" = wait."sessionId"
    LEFT JOIN "agent_turns" AS turn ON turn."id" = wait."turnId"
    LEFT JOIN "sub_agent_tasks" AS root ON root."id" = wait."rootTaskId"
    LEFT JOIN "agent_steps" AS step ON step."id" = wait."stepId"
    WHERE wait."userId" = ${owner.userId} AND wait."sessionId" = ${owner.sessionId}
      AND wait."turnId" = ${owner.turnId} AND wait."rootTaskId" = ${owner.rootTaskId}
      AND wait."consumedAt" IS NULL
    ORDER BY wait."createdAt" DESC, wait."id" DESC
    LIMIT 2`)
  return rows.length === 1 ? projectRow(rows[0]!, owner) : null
}

function projectRow(row: RootBudgetWaitStatusRow, owner: RootBudgetWaitStatusOwner): RootBudgetWaitStatusProjection | null {
  const targetCount = safeInteger(row.targetCount), endedTargetCount = safeInteger(row.endedTargetCount)
  const createdAt = dateMs(row.createdAt), deadlineAt = dateIso(row.deadlineAt)
  const resolvedAt = row.resolvedAt === null ? null : dateMs(row.resolvedAt)
  const suspendedAt = dateMs(row.suspendedAt), readAt = dateMs(row.readAt)
  if (row.userId !== owner.userId || row.sessionId !== owner.sessionId || row.turnId !== owner.turnId
    || row.rootTaskId !== owner.rootTaskId || row.sessionIdJoined !== owner.sessionId || row.sessionUserId !== owner.userId
    || row.turnIdJoined !== owner.turnId || row.turnSessionId !== owner.sessionId || row.turnUserId !== owner.userId
    || row.turnRootTaskId !== owner.rootTaskId || row.turnStatus !== 'waiting_for_dependency'
    || row.turnLeaseOwnerId !== null || row.turnLeaseStartedAt !== null || row.turnLeaseExpiresAt !== null
    || row.rootId !== owner.rootTaskId || row.rootSessionId !== owner.sessionId
    || row.rootTurnId !== owner.turnId || row.rootRootTaskId !== owner.rootTaskId || row.rootParentTaskId !== null
    || row.rootRole !== 'orchestrator' || row.rootTaskType !== 'root' || row.rootStatus !== 'waiting'
    || row.rootLeaseOwner !== null || row.rootLeaseExpiresAt !== null || row.rootInterruptRequestedAt !== null || row.rootClosedAt !== null
    || row.stepIdJoined !== row.stepId || row.stepSessionId !== owner.sessionId || row.stepTurnId !== owner.turnId
    || row.stepTaskId !== owner.rootTaskId || row.stepAttempt !== 1 || !validId(row.waitId) || row.idempotencyKey !== row.waitId
    || !validId(row.stepId) || row.protocolVersion !== 1 || !validAnchor(row) || row.targetIdsValid !== true
    || row.matchedIdsValid !== true || row.matchedSubset !== true || targetCount === null
    || targetCount < 1 || targetCount > ROOT_BUDGET_WAIT_MAX_TARGETS || endedTargetCount === null
    || endedTargetCount < 0 || endedTargetCount > targetCount || !createdAt || !deadlineAt || !suspendedAt || !readAt
    || row.consumedAt !== null || createdAt >= Date.parse(deadlineAt) || Date.parse(deadlineAt) > createdAt + MAX_WAIT_MS
    || suspendedAt < createdAt || suspendedAt > readAt || !['running', 'paused'].includes(String(row.sessionStatus))
    || !['waiting_for_dependency', 'interrupted'].includes(String(row.stepStatus))
    || typeof row.status !== 'string' || !STATUSES.has(row.status as RootBudgetWaitStatus)) return null

  const status = row.status as RootBudgetWaitStatus
  if ((status === 'ready' || status === 'timed_out' || status === 'scope_conflict') && row.sessionStatus !== 'paused') return null
  if (status === 'waiting' ? resolvedAt !== null || row.stepStatus !== 'waiting_for_dependency' || endedTargetCount === targetCount
    : resolvedAt === null || resolvedAt < suspendedAt || resolvedAt > readAt) return null
  if (status === 'interrupted' || status === 'closed') {
    if (row.stepStatus !== 'interrupted') return null
  } else if (row.stepStatus !== 'waiting_for_dependency') return null
  if (status === 'ready' && (endedTargetCount !== targetCount || resolvedAt! >= Date.parse(deadlineAt))) return null
  if (status === 'timed_out' && resolvedAt! < Date.parse(deadlineAt)) return null
  if (status === 'scope_conflict' ? row.errorCode !== 'root_budget_wait_scope_changed' || endedTargetCount !== 0
    : row.errorCode !== null) return null
  return { status, paused: row.sessionStatus === 'paused', deadlineAt, targetCount, endedTargetCount }
}

function validAnchor(row: RootBudgetWaitStatusRow): boolean {
  return validId(row.anchorReceiptEventId) && validId(row.anchorStepId) && nonNegativeInteger(row.anchorStepOrdinal)
    && (row.anchorKind === 'task_graph' ? positiveInteger(row.anchorRevision) : row.anchorKind === 'native_command' && row.anchorRevision === null)
}

function dateMs(value: unknown): number | null {
  const parsed = value instanceof Date ? value.getTime() : typeof value === 'string' ? Date.parse(value) : Number.NaN
  return Number.isFinite(parsed) ? parsed : null
}

function dateIso(value: unknown): string | null {
  const milliseconds = dateMs(value)
  if (milliseconds === null) return null
  const iso = new Date(milliseconds).toISOString()
  return value instanceof Date || iso === value ? iso : null
}

function safeInteger(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value
  return null
}

function nonNegativeInteger(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 }
function positiveInteger(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 }
function validId(value: unknown): value is string { return typeof value === 'string' && ID.test(value) }
