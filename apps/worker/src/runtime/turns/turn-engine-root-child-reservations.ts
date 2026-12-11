import type pg from "pg"
import { MAX_DIRECT_TARGETS } from "../subagents/root-budget-wait-protocol.js"
import type { ExecutionOwnerFence } from "../execution-owner.js"
import { readChildStepReservationProjection } from "./turn-engine-child-step-reservation-ledger.js"

type QueryClient = Pick<pg.PoolClient, "query">
type Owner = Pick<ExecutionOwnerFence, "kind" | "userId" | "sessionId" | "turnId" | "taskId" | "rootTaskId"> & { attemptCount?: number }
type Row = Record<string, unknown>
const MAX_BIGINT = 9_223_372_036_854_775_807n
function invalid(): never { throw new Error("root_step_budget_history_invalid") }
function count(value: unknown): number {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(value)) return invalid()
  const parsed = BigInt(value)
  if (parsed > BigInt(Number.MAX_SAFE_INTEGER)) return invalid()
  return Number(parsed)
}
function record(value: unknown): Row | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : null
}

export type RootChildReservations = Readonly<{
  count: number; current: boolean; currentAttemptReservedSteps: number; currentAttemptPolicy: string | null
  activeRows: number; totalRows: number; waitableTargetRoots: number
}>
const CHILD_STEP_RESERVATION_ENABLED = "AGENT_ROOT_CHILD_SHARED_STEP_BUDGET_ENABLED"

/** Projects active child first-step reservations and exact waitable direct-child subtrees under the owner session fence. */
export async function readRootChildReservations(client: QueryClient, owner: Owner, rootTaskId: string, pendingPlan = false): Promise<RootChildReservations> {
  const ledger = pendingPlan || process.env[CHILD_STEP_RESERVATION_ENABLED] !== "true" ? undefined : await readChildStepReservationProjection(client, {
    userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId,
  }, owner.kind === "task" ? owner.taskId : undefined, owner.kind === "task" ? owner.attemptCount : undefined)
  const hasStep = `EXISTS (SELECT 1 FROM "agent_steps" AS step
    WHERE step."id" IS NOT NULL AND step."sessionId" = task."sessionId" AND step."turnId" = task."turnId"
      AND step."taskId" = task."id")`
  const active = `task."status" NOT IN ('completed', 'failed', 'interrupted', 'cancelled', 'closed')`
  const result = await client.query<Row>(`SELECT
      COUNT(*) FILTER (WHERE ${active} AND NOT ${hasStep}
        AND NOT (task."id" = ANY($6::text[])))::text AS "reservations",
      COUNT(*) FILTER (WHERE task."id" = $4)::text AS "currentTaskRows",
      COUNT(*) FILTER (WHERE task."id" = $4 AND ${active} AND NOT ${hasStep})::text AS "currentReservation",
      COUNT(*) FILTER (WHERE task."status" NOT IN ('queued', 'running', 'retrying', 'waiting', 'waiting_for_user', 'completed', 'failed', 'interrupted', 'cancelled', 'closed'))::text AS "invalidStatusRows",
      COUNT(*) FILTER (WHERE task."attemptCount" IS NULL OR task."attemptCount" < 0)::text AS "invalidAttemptRows",
      COUNT(*) FILTER (WHERE task."parentTaskId" IS NULL OR parent."id" IS NULL)::text AS "invalidParentRows",
      COUNT(*) FILTER (WHERE task."status" = 'waiting_for_user' AND NOT ${hasStep})::text AS "invalidPausedRows",
      COUNT(*) FILTER (WHERE task."status" IN ('completed', 'failed', 'interrupted', 'cancelled', 'closed')
        AND NOT ${hasStep} AND (task."completedAt" IS NULL OR task."leaseOwner" IS NOT NULL
          OR task."leaseExpiresAt" IS NOT NULL OR task."nextAttemptAt" IS NOT NULL))::text AS "invalidTerminalFenceRows",
      COUNT(*)::text AS "totalTaskRows", COUNT(*) FILTER (WHERE ${active})::text AS "activeTaskRows"
    FROM "sub_agent_tasks" AS task
    JOIN "agent_sessions" AS session ON session."id" = task."sessionId" AND session."userId" = $5
    JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId"
      AND turn."userId" = $5 AND turn."rootTaskId" = $3
    LEFT JOIN "sub_agent_tasks" AS parent ON parent."id" = task."parentTaskId"
      AND parent."sessionId" = task."sessionId" AND parent."turnId" = task."turnId" AND parent."rootTaskId" = $3
    WHERE task."sessionId" = $1 AND task."turnId" = $2 AND task."rootTaskId" = $3 AND task."id" <> $3`,
  [owner.sessionId, owner.turnId, rootTaskId, owner.kind === "task" ? owner.taskId : rootTaskId, owner.userId, ledger?.ledgerTaskIds ?? []])
  const row = record(result.rows[0])
  if (!row || count(row.invalidStatusRows) !== 0 || count(row.invalidAttemptRows) !== 0
    || count(row.invalidParentRows) !== 0 || count(row.invalidPausedRows) !== 0 || count(row.invalidTerminalFenceRows) !== 0) invalid()
  const currentRows = count(row.currentTaskRows), currentCount = count(row.currentReservation)
  const currentIsChild = owner.kind === "task" && owner.taskId !== rootTaskId
  if (currentIsChild && currentRows !== 1 || currentCount > 1) invalid()
  const roots = await client.query<Row>(`WITH RECURSIVE "waitableTree"("targetRootId", "taskId", "parentTaskId", "status") AS (
      SELECT child."id", child."id", child."parentTaskId", child."status"
      FROM "sub_agent_tasks" AS child
      JOIN "agent_sessions" AS session ON session."id" = child."sessionId" AND session."userId" = $4
      JOIN "agent_turns" AS turn ON turn."id" = child."turnId" AND turn."sessionId" = child."sessionId"
        AND turn."userId" = $4 AND turn."rootTaskId" = $3
      WHERE child."sessionId" = $1 AND child."turnId" = $2 AND child."rootTaskId" = $3
        AND child."parentTaskId" = $3 AND child."id" <> $3
      UNION
      SELECT tree."targetRootId", child."id", child."parentTaskId", child."status"
      FROM "waitableTree" AS tree
      JOIN "sub_agent_tasks" AS child ON child."parentTaskId" = tree."taskId"
        AND child."sessionId" = $1 AND child."turnId" = $2 AND child."rootTaskId" = $3
    )
    SELECT COUNT(DISTINCT "targetRootId") FILTER (WHERE "status" NOT IN ('completed', 'failed', 'interrupted', 'cancelled', 'closed'))::text AS "waitableTargetRoots"
    FROM "waitableTree"`, [owner.sessionId, owner.turnId, rootTaskId, owner.userId])
  const waitableTargetRoots = count(record(roots.rows[0])?.waitableTargetRoots)
  if (waitableTargetRoots > MAX_DIRECT_TARGETS) throw new Error("root_budget_wait_target_limit")
  const genericCount = count(row.reservations), genericCurrent = currentIsChild && currentCount === 1
  return { count: genericCount + (ledger?.reservedSteps ?? 0), current: genericCurrent || (ledger?.currentAttemptReservedSteps ?? 0) > 0,
    currentAttemptReservedSteps: ledger?.currentAttemptReservedSteps ?? 0, currentAttemptPolicy: ledger?.currentAttemptPolicy ?? null,
    activeRows: count(row.activeTaskRows), totalRows: count(row.totalTaskRows), waitableTargetRoots }
}
