import type pg from "pg"
import { parseRootBudgetWaitMatchedTaskIds, parseRootBudgetWaitOutcome, parseRootBudgetWaitTargetTaskIds,
  ROOT_BUDGET_WAIT_PROTOCOL_V1, TIMEOUT_MS, type RootBudgetWaitOutcome, type RootBudgetWaitStatus, type RootBudgetWaitTaskStatus } from "./root-budget-wait-protocol.js"
import { failRootBudgetWait, hasExactRootBudgetWaitBinding, lockRootBudgetWaitScope,
  outcomeFromRootBudgetWaitRow, rootBudgetWaitDate, validateRootBudgetWaitAnchor,
  withRootBudgetWaitTransaction, type RootBudgetWaitPool, type RootBudgetWaitRow } from "./root-budget-wait-db.js"
import { completeRootBudgetWaitStep, resumeRootBudgetWaitTurn } from "./root-budget-wait-handoff.js"
import { TASK_GRAPH_SHARED_STEP_BUDGET_FAILURE_REASON } from "../planning/task-graph-transition-rules.js"

type Queryable = Pick<pg.PoolClient, "query">
type DbRow = Record<string, unknown>
export type RootBudgetWaitTaskTreeRow = { id: string; parentTaskId: string | null; rootTaskId: string; turnId: string; sessionId: string;
  status: RootBudgetWaitTaskStatus; role: string; taskType: string; failureReason: string | null; branchId: string; depth: number; cycle: boolean;
  storedDepth: number; completedAt: unknown; absoluteDeadlineAt: unknown }
type TargetTree = { tasks: RootBudgetWaitOutcome["tasks"]; drift: boolean; allCompleteByDeadline: boolean; earliestTaskDeadline: Date | null;
  invalidCompletionTime: boolean; latestTerminalAt: Date | null }
const TERMINAL = new Set(["completed", "failed", "interrupted", "cancelled", "closed"])
const TASK_STATUSES = new Set(["queued", "running", "retrying", "waiting", "waiting_for_user", ...TERMINAL])
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.trim() === value && value.length <= 256

/** Projects the complete recursive child forest; even terminal parents stay pending while descendants run. */
export function summarizeRootBudgetWaitTrees(wait: Pick<RootBudgetWaitRow, "id" | "rootTaskId" | "sessionId" | "turnId" | "deadlineAt">,
  targets: readonly string[], rows: readonly DbRow[]): TargetTree {
  if (rows.length > 100_000) failRootBudgetWait()
  const parsed: RootBudgetWaitTaskTreeRow[] = rows.map(row => ({ id: String(row.id), parentTaskId: row.parentTaskId == null ? null : String(row.parentTaskId),
    rootTaskId: String(row.rootTaskId), turnId: String(row.turnId), sessionId: String(row.sessionId), status: String(row.status) as RootBudgetWaitTaskStatus,
    role: String(row.role), taskType: String(row.taskType), failureReason: typeof row.failureReason === "string" ? row.failureReason : null,
    branchId: String(row.branchId), depth: Number(row.depth), storedDepth: Number(row.storedDepth), cycle: row.cycle === true,
    completedAt: row.completedAt, absoluteDeadlineAt: row.absoluteDeadlineAt }))
  if (parsed.some((row, index) => !text(row.id) || row.rootTaskId !== wait.rootTaskId || row.turnId !== wait.turnId || row.sessionId !== wait.sessionId
    || !Object.hasOwn(rows[index]!, "taskType") || typeof rows[index]!.taskType !== "string"
    || !Object.hasOwn(rows[index]!, "failureReason") || rows[index]!.failureReason != null && typeof rows[index]!.failureReason !== "string"
    || !Object.hasOwn(rows[index]!, "absoluteDeadlineAt") || row.absoluteDeadlineAt != null && !rootBudgetWaitDate(row.absoluteDeadlineAt)
    || !TASK_STATUSES.has(row.status) || row.cycle || !Number.isSafeInteger(row.depth) || row.depth < 0 || row.storedDepth !== row.depth + 1)
    || new Set(parsed.map(row => row.id)).size !== parsed.length) failRootBudgetWait()
  const direct = new Map(parsed.filter(row => row.depth === 0 && row.parentTaskId === wait.rootTaskId).map(row => [row.id, row]))
  if (parsed.filter(row => row.depth === 0).length !== direct.size || targets.some(id => !direct.has(id))) failRootBudgetWait()
  const pending = new Map<string, number>()
  for (const row of parsed) if (row.depth > 0 && !TERMINAL.has(row.status)) pending.set(row.branchId, (pending.get(row.branchId) ?? 0) + 1)
  const waitable = [...direct.values()].filter(row => !TERMINAL.has(row.status) || (pending.get(row.id) ?? 0) > 0).map(row => row.id).sort()
  const drift = waitable.some(id => !targets.includes(id))
  const tasks = targets.map(id => {
    const row = direct.get(id)!, pendingDescendantCount = pending.get(id) ?? 0
    const failureCode = row.status === "failed" && row.role === "scout" && row.taskType === "job_discovery"
      && row.failureReason === TASK_GRAPH_SHARED_STEP_BUDGET_FAILURE_REASON ? "budget_exhausted" as const : null
    return { taskId: id, status: row.status, role: row.role, subtreeComplete: TERMINAL.has(row.status) && pendingDescendantCount === 0,
      pendingDescendantCount, resultSummary: null, failureReason: null, ...(failureCode ? { failureCode } : {}) }
  })
  if (!parseRootBudgetWaitOutcome({ protocol: ROOT_BUDGET_WAIT_PROTOCOL_V1, waitId: wait.id, status: "closed", errorCode: null,
    deadlineAt: new Date(0).toISOString(), targetTaskIds: targets, matchedTaskIds: tasks.filter(task => task.subtreeComplete).map(task => task.taskId), tasks })) failRootBudgetWait()
  const deadlineAt = rootBudgetWaitDate(wait.deadlineAt)?.getTime() ?? Number.NEGATIVE_INFINITY
  const targetRows = parsed.filter(row => targets.includes(row.branchId))
  const absoluteDeadlines = targetRows.flatMap(row => { const date = rootBudgetWaitDate(row.absoluteDeadlineAt); return date ? [date] : [] })
  const earliestTaskDeadline = absoluteDeadlines.reduce<Date | null>((earliest, date) => !earliest || date < earliest ? date : earliest, null)
  const allCompleteByDeadline = targets.every(id => parsed.filter(row => row.branchId === id).every(row => {
    const completedAt = rootBudgetWaitDate(row.completedAt), taskDeadline = rootBudgetWaitDate(row.absoluteDeadlineAt)
    return TERMINAL.has(row.status) && !!completedAt && completedAt.getTime() <= deadlineAt
      && (!taskDeadline || completedAt.getTime() <= taskDeadline.getTime())
  }))
  const invalidCompletionTime = targetRows.some(row => TERMINAL.has(row.status) && !rootBudgetWaitDate(row.completedAt))
  const latestTerminalAt = targetRows.reduce<Date | null>((latest, row) => {
    if (!TERMINAL.has(row.status)) return latest
    const completedAt = rootBudgetWaitDate(row.completedAt)
    return completedAt && (!latest || completedAt > latest) ? completedAt : latest
  }, null)
  return { tasks, drift, allCompleteByDeadline, earliestTaskDeadline, invalidCompletionTime, latestTerminalAt }
}

async function targetTrees(client: Queryable, wait: RootBudgetWaitRow, targets: readonly string[]): Promise<TargetTree> {
  const query = `WITH RECURSIVE tree AS (
      SELECT task."id", task."parentTaskId", task."rootTaskId", task."turnId", task."sessionId", task."status", task."role", task."taskType", task."failureReason", task."depth" AS "storedDepth", task."completedAt", task."absoluteDeadlineAt",
        task."id" AS "branchId", 0 AS "depth", ARRAY[task."id"]::text[] AS "visited", false AS "cycle"
      FROM "sub_agent_tasks" AS task WHERE task."parentTaskId" = $1
      UNION ALL
      SELECT child."id", child."parentTaskId", child."rootTaskId", child."turnId", child."sessionId", child."status", child."role", child."taskType", child."failureReason", child."depth", child."completedAt", child."absoluteDeadlineAt",
        parent."branchId", parent."depth" + 1, parent."visited" || child."id", child."id" = ANY(parent."visited")
      FROM "sub_agent_tasks" AS child JOIN tree AS parent ON child."parentTaskId" = parent."id" WHERE NOT parent."cycle"
    ) SELECT "id", "parentTaskId", "rootTaskId", "turnId", "sessionId", "status", "role", "taskType", "failureReason", "branchId", "depth", "storedDepth", "cycle", "completedAt", "absoluteDeadlineAt"
      FROM tree ORDER BY "branchId", "depth", "id" LIMIT 10001`
  const first = await client.query<DbRow>(query, [wait.rootTaskId])
  if (first.rows.length > 10_000) failRootBudgetWait()
  const ids = first.rows.map(row => row.id)
  if (ids.some(id => !text(id)) || new Set(ids).size !== ids.length) failRootBudgetWait()
  if (ids.length > 0) {
    const locked = await client.query<DbRow>(`SELECT "id" FROM "sub_agent_tasks" WHERE "id" = ANY($1::text[]) ORDER BY "id" FOR UPDATE`, [ids])
    if (locked.rows.length !== ids.length) failRootBudgetWait()
  }
  const refreshed = await client.query<DbRow>(query, [wait.rootTaskId])
  if (refreshed.rows.length !== first.rows.length || refreshed.rows.some((row, index) => row.id !== ids[index])) failRootBudgetWait()
  return summarizeRootBudgetWaitTrees(wait, targets, refreshed.rows)
}

function makeOutcome(wait: RootBudgetWaitRow, targets: readonly string[], trees: TargetTree,
  status: Exclude<RootBudgetWaitStatus, "waiting">): RootBudgetWaitOutcome {
  const errorCode = status === "scope_conflict" ? "root_budget_wait_scope_changed" : null
  const matchedTaskIds = status === "scope_conflict" ? [] : trees.tasks.filter(task => task.subtreeComplete).map(task => task.taskId)
  const deadlineAt = rootBudgetWaitDate(wait.deadlineAt)?.toISOString()
  const outcome = parseRootBudgetWaitOutcome({ protocol: ROOT_BUDGET_WAIT_PROTOCOL_V1, waitId: wait.id, status, errorCode, deadlineAt,
    targetTaskIds: targets, matchedTaskIds, tasks: trees.tasks })
  if (!outcome) failRootBudgetWait()
  return outcome
}

export function planRootBudgetWaitResolution(input: { priorStatus: "closed" | "interrupted" | null; drift: boolean; allComplete: boolean;
  allCompleteByDeadline: boolean; deadlineAt: Date; checkedAt: Date }): Exclude<RootBudgetWaitStatus, "waiting"> | null {
  if (input.priorStatus) return input.priorStatus
  if (input.drift) return "scope_conflict"
  if (input.allComplete && (input.deadlineAt > input.checkedAt || input.allCompleteByDeadline)) return "ready"
  if (input.deadlineAt <= input.checkedAt || input.allComplete) return "timed_out"
  return null
}

export type RootBudgetWaitResolution = Readonly<{ waitId: string; status: RootBudgetWaitStatus; outcome: RootBudgetWaitOutcome | null; dispatched: boolean }>
/** Resolves only a persisted server wait; no model tool-call item or user-visible free text is created. */
export async function resolveRootBudgetWait(input: { pool: RootBudgetWaitPool; userId: string; sessionId: string; waitId: string; now: Date }): Promise<RootBudgetWaitResolution> {
  if (![input.userId, input.sessionId, input.waitId].every(text) || !(input.now instanceof Date) || !Number.isFinite(input.now.getTime())) failRootBudgetWait("wait_invalid")
  return withRootBudgetWaitTransaction(input.pool, input.userId, async client => {
    const { session, turn, root, wait } = await lockRootBudgetWaitScope(client, input)
    const targets = parseRootBudgetWaitTargetTaskIds(wait.targetTaskIds), matched = targets && parseRootBudgetWaitMatchedTaskIds(wait.matchedTaskIds, targets)
    if (!targets || !matched) failRootBudgetWait()
    if (wait.status !== "waiting") {
      const outcome = outcomeFromRootBudgetWaitRow(wait)
      if (await hasExactRootBudgetWaitBinding(client, wait)) return { waitId: wait.id, status: outcome.status, outcome, dispatched: false }
    }
    if (!await validateRootBudgetWaitAnchor(client, wait)) failRootBudgetWait()
    const suspended = wait.suspendedAt != null
    if (wait.status !== "waiting") {
      const outcome = outcomeFromRootBudgetWaitRow(wait), closed = ["aborted", "archived"].includes(String(session.status))
      const released = turn.status === "waiting_for_dependency" && turn.leaseOwnerId == null && turn.leaseExpiresAt == null && turn.leaseStartedAt == null
      const canWake = suspended && released && root.status === "waiting" && root.interruptRequestedAt == null && root.closedAt == null && !closed
        && ["ready", "timed_out", "scope_conflict"].includes(outcome.status)
      const dispatched = canWake && await resumeRootBudgetWaitTurn(client, { wait, turn, root, outcome, now: input.now }) === "queued"
      return { waitId: wait.id, status: outcome.status, outcome, dispatched }
    }
    const trees = await targetTrees(client, wait, targets), deadline = rootBudgetWaitDate(wait.deadlineAt), createdAt = rootBudgetWaitDate(wait.createdAt)
    if (!deadline || !createdAt || deadline.getTime() < createdAt.getTime() || deadline.getTime() > createdAt.getTime() + TIMEOUT_MS
      || wait.resolvedAt != null || wait.result != null || wait.errorCode != null || matched.length !== 0) failRootBudgetWait()
    const checkedAt = rootBudgetWaitDate((await client.query<{ checkedAt: unknown }>(`SELECT clock_timestamp() AS "checkedAt"`)).rows[0]?.checkedAt)
    if (!checkedAt) failRootBudgetWait()
    if (trees.latestTerminalAt && trees.latestTerminalAt > checkedAt) failRootBudgetWait()
    const sessionClosed = ["aborted", "archived"].includes(String(session.status))
    const stopped = turn.status === "interrupted" || root.status === "interrupted" || root.interruptRequestedAt != null
    const closed = sessionClosed || ["completed", "failed", "cancelled", "closed"].includes(String(turn.status))
      || ["completed", "failed", "cancelled", "closed"].includes(String(root.status)) || root.closedAt != null
    const priorStatus = closed ? "closed" as const : stopped ? "interrupted" as const : null
    const liveLease = turn.status === "in_progress" && text(turn.leaseOwnerId) && Number.isSafeInteger(Number(turn.leaseVersion))
      && Number(turn.leaseVersion) > 0 && (rootBudgetWaitDate(turn.leaseExpiresAt)?.getTime() ?? 0) > checkedAt.getTime()
    const rootRunning = root.status === "running" && root.leaseOwner === turn.leaseOwnerId
      && (rootBudgetWaitDate(root.leaseExpiresAt)?.getTime() ?? 0) > checkedAt.getTime() && root.interruptRequestedAt == null && root.closedAt == null
    const rootReturned = root.status === "waiting" && root.leaseOwner == null && root.leaseExpiresAt == null
    const validLiveLease = liveLease && (rootRunning || rootReturned)
    const released = turn.status === "waiting_for_dependency" && turn.leaseOwnerId == null && turn.leaseExpiresAt == null && turn.leaseStartedAt == null && rootReturned
    if (!priorStatus && (suspended ? !released && !validLiveLease : !validLiveLease)) failRootBudgetWait()
    const allComplete = trees.tasks.every(task => task.subtreeComplete)
    if (trees.invalidCompletionTime) failRootBudgetWait()
    const taskDeadline = trees.earliestTaskDeadline
    const effectiveDeadline = taskDeadline && taskDeadline < deadline ? taskDeadline : deadline
    if (taskDeadline && taskDeadline.getTime() < createdAt.getTime()) failRootBudgetWait()
    const status = planRootBudgetWaitResolution({ priorStatus, drift: trees.drift, allComplete,
      allCompleteByDeadline: trees.allCompleteByDeadline, deadlineAt: effectiveDeadline, checkedAt })
    if (!status) return { waitId: wait.id, status: "waiting", outcome: null, dispatched: false }
    const outcome = makeOutcome(wait, targets, trees, status)
    const changed = await client.query(`UPDATE "agent_root_budget_waits" SET "status" = $1, "matchedTaskIds" = $2::jsonb,
      "errorCode" = $3, "result" = $4::jsonb, "resolvedAt" = $5, "updatedAt" = $5
      WHERE "id" = $6 AND "userId" = $7 AND "sessionId" = $8 AND "turnId" = $9 AND "rootTaskId" = $10 AND "protocolVersion" = 1 AND "status" = 'waiting'`,
    [status, JSON.stringify(outcome.matchedTaskIds), outcome.errorCode, JSON.stringify(outcome), checkedAt, wait.id, wait.userId, wait.sessionId, wait.turnId, wait.rootTaskId])
    if (changed.rowCount !== 1) failRootBudgetWait()
    if (status === "interrupted" || status === "closed") await completeRootBudgetWaitStep(client, wait, status, checkedAt)
    const canWake = suspended && released && root.status === "waiting" && root.interruptRequestedAt == null && root.closedAt == null
      && !sessionClosed && ["ready", "timed_out", "scope_conflict"].includes(status)
    const wakeWait = { ...wait, status, errorCode: outcome.errorCode, matchedTaskIds: outcome.matchedTaskIds,
      result: outcome, suspendedAt: wait.suspendedAt ?? checkedAt }
    const dispatched = canWake && await resumeRootBudgetWaitTurn(client, { wait: wakeWait, turn, root, outcome, now: checkedAt }) === "queued"
    return { waitId: wait.id, status, outcome, dispatched }
  })
}
