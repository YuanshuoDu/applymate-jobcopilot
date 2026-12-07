import type pg from "pg"

import {
  failRootBudgetWait,
  lockRootBudgetWaitScope,
  outcomeFromRootBudgetWaitRow,
  rootBudgetWaitDate,
  rootBudgetWaitWorkAdmitted,
  validateRootBudgetWaitAnchor,
  type RootBudgetWaitRow,
} from "../subagents/root-budget-wait-db.js"
import { resumeRootBudgetWaitTurn } from "../subagents/root-budget-wait-handoff.js"
import { ROOT_BUDGET_WAIT_STATUSES } from "../subagents/root-budget-wait-protocol.js"

type Client = Pick<pg.PoolClient, "query">
type Scope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string | null; now: Date }>
export type RootBudgetWaitSessionResume = "none" | "waiting" | "queued"

function exactParkedRoot(wait: RootBudgetWaitRow, turn: Record<string, unknown>, root: Record<string, unknown>): boolean {
  return turn.id === wait.turnId && turn.sessionId === wait.sessionId && turn.userId === wait.userId && turn.rootTaskId === wait.rootTaskId
    && turn.status === "waiting_for_dependency" && turn.leaseOwnerId == null && turn.leaseExpiresAt == null && turn.leaseStartedAt == null
    && root.id === wait.rootTaskId && root.sessionId === wait.sessionId && root.turnId === wait.turnId && root.rootTaskId === wait.rootTaskId
    && root.parentTaskId == null && root.role === "orchestrator" && root.taskType === "root" && Number(root.attemptCount) === 1
    && root.status === "waiting" && root.leaseOwner == null && root.leaseExpiresAt == null
    && root.interruptRequestedAt == null && root.closedAt == null
}

async function markSessionRunning(client: Client, scope: Scope): Promise<void> {
  const updated = await client.query(`UPDATE "agent_sessions" SET "status" = 'running', "updatedAt" = $3
    WHERE "id" = $1 AND "userId" = $2 AND "status" = 'resuming'`, [scope.sessionId, scope.userId, scope.now])
  if (updated.rowCount !== 1 || !await rootBudgetWaitWorkAdmitted(client, scope)) failRootBudgetWait()
}

/** Resumes children behind a parked Root wait, or requeues only its exact persisted outcome. */
export async function resumeRootBudgetWaitSession(client: pg.PoolClient, scope: Scope): Promise<RootBudgetWaitSessionResume> {
  if (!Number.isFinite(scope.now.getTime())) failRootBudgetWait("wait_invalid")
  const rows = (await client.query<Record<string, unknown>>(`SELECT "id", "rootTaskId", "status" FROM "agent_root_budget_waits"
    WHERE "userId" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "consumedAt" IS NULL ORDER BY "createdAt", "id"`,
  [scope.userId, scope.sessionId, scope.turnId])).rows
  if (rows.length === 0) return "none"
  if (rows.length !== 1 || scope.rootTaskId === null || rows[0]?.rootTaskId !== scope.rootTaskId
    || typeof rows[0]?.id !== "string" || !rows[0].id.trim() || !ROOT_BUDGET_WAIT_STATUSES.includes(String(rows[0]?.status) as typeof ROOT_BUDGET_WAIT_STATUSES[number])) failRootBudgetWait()
  const blockers = await client.query<Record<string, unknown>>(`SELECT
    EXISTS (SELECT 1 FROM "agent_wait_conditions" WHERE "userId" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "consumedAt" IS NULL) AS "genericWait",
    EXISTS (SELECT 1 FROM "agent_approvals" WHERE "userId" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "status" = 'pending') AS "pendingApproval",
    EXISTS (SELECT 1 FROM "agent_items" WHERE "sessionId" = $2 AND "turnId" = $3 AND "type" = 'question' AND "status" = 'started'
      AND "content"->>'waitKind' = 'question') AS "pendingQuestion"`, [scope.userId, scope.sessionId, scope.turnId])
  const blocker = blockers.rows[0]
  if (blockers.rows.length !== 1 || !blocker || [blocker.genericWait, blocker.pendingApproval, blocker.pendingQuestion].some(value => typeof value !== "boolean" || value)) failRootBudgetWait()

  const locked = await lockRootBudgetWaitScope(client as pg.PoolClient, { userId: scope.userId, sessionId: scope.sessionId, waitId: rows[0].id })
  const { session, turn, root, wait } = locked
  if (session.status !== "resuming" || wait.consumedAt != null || wait.turnId !== scope.turnId || wait.rootTaskId !== scope.rootTaskId
    || wait.userId !== scope.userId || wait.sessionId !== scope.sessionId || !await validateRootBudgetWaitAnchor(client, wait)) failRootBudgetWait()

  const parked = exactParkedRoot(wait, turn, root)
  if (wait.status === "waiting") {
    if (!parked || rootBudgetWaitDate(wait.suspendedAt) === null || wait.result != null || wait.resolvedAt != null || wait.errorCode != null) failRootBudgetWait()
    await markSessionRunning(client, scope)
    return "waiting"
  }

  if (rootBudgetWaitDate(wait.suspendedAt) === null || !["ready", "timed_out", "scope_conflict"].includes(wait.status)
    || root.status !== "waiting" || root.leaseOwner != null || root.leaseExpiresAt != null
    || root.interruptRequestedAt != null || root.closedAt != null) failRootBudgetWait()
  const outcome = outcomeFromRootBudgetWaitRow(wait)
  await markSessionRunning(client, scope)
  const resumed = await resumeRootBudgetWaitTurn(client, { wait, turn, root, outcome, now: scope.now })
  if (resumed === "pause_fenced" || resumed === "already_consumed") failRootBudgetWait()
  return "queued"
}
