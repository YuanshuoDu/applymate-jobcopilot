import type pg from "pg"
import type { TurnLease } from "../turns/lease.js"
import { assertSessionWorkAdmission } from "../session-gate.js"
import { MAX_DIRECT_TARGETS, parseRootBudgetWaitTargetTaskIds,
  parseRootBudgetWaitAnchor, parseRootBudgetWaitSha256Digest, rootBudgetWaitCandidateStepId,
  type RootBudgetWaitOutcome, type RootBudgetWaitTaskStatus } from "./root-budget-wait-protocol.js"
import { parsePersistedTaskGraphReceipt } from "./task-graph-pg-event-validation.js"
import { parseTaskGraphSnapshot, TASK_GRAPH_ITEM_TYPE, taskGraphItemId } from "./task-graph-snapshot.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
export type RootBudgetWaitDbRow = Row
export type RootBudgetWaitTaskRow = Row & {
  id: string; parentTaskId: string | null; sessionId: string; turnId: string | null; rootTaskId: string | null
  status: string; role: string; directTaskId: string; depth: number; cycle: boolean
}
const TASK_STATUS = new Set<RootBudgetWaitTaskStatus>(["queued", "running", "retrying", "waiting", "waiting_for_user", "completed", "failed", "interrupted", "cancelled", "closed"])
const TERMINAL_TASK = new Set<RootBudgetWaitTaskStatus>(["completed", "failed", "interrupted", "cancelled", "closed"])
const MAX_TREE_ROWS = 10_000
const MAX_TREE_DEPTH = 64
function invalid(code: string): never { throw new Error(`root_budget_wait_${code}`) }
function safeId(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value) }
function integer(value: unknown, min = 0): value is number { return Number.isSafeInteger(value) && Number(value) >= min }
function date(value: unknown): Date | null {
  const parsed = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null
  return parsed && Number.isFinite(parsed.getTime()) ? parsed : null
}
function id(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value) }
function sequence(value: unknown): string | null {
  const parsed = typeof value === "bigint" ? value.toString() : typeof value === "number" && Number.isSafeInteger(value) ? String(value) : String(value ?? "")
  return /^(0|[1-9][0-9]*)$/.test(parsed) ? parsed : null
}
function jsonIds(value: unknown): string[] | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return undefined } })() : value
  return Array.isArray(parsed) && parsed.length <= 256 && parsed.every(id) && new Set(parsed).size === parsed.length ? parsed : null
}

export const ROOT_BUDGET_WAIT_BINDING_FIELDS = ["boundWaitId", "boundUserId", "boundSessionId", "boundTurnId", "boundRootTaskId", "boundStepId",
  "boundInputThroughSequence", "boundConsumedInputIds", "boundOutcomeDigest", "boundContextDigest"] as const
export function rootBudgetWaitHasBinding(wait: Row): boolean { return ROOT_BUDGET_WAIT_BINDING_FIELDS.some(field => wait[field] != null) }

export function validateRootBudgetWaitBindingIdentity(wait: Row, lease: TurnLease, rootTaskId: string): boolean {
  if (!rootBudgetWaitHasBinding(wait)) return false
  const expectedStep = id(wait.id) ? rootBudgetWaitCandidateStepId(wait.id) : null
  if (!expectedStep || wait.userId !== lease.userId || wait.sessionId !== lease.sessionId || wait.turnId !== lease.turnId
    || wait.rootTaskId !== rootTaskId || wait.boundWaitId !== wait.id || wait.boundUserId !== lease.userId
    || wait.boundSessionId !== lease.sessionId || wait.boundTurnId !== lease.turnId || wait.boundRootTaskId !== rootTaskId
    || wait.boundStepId !== expectedStep) invalid("binding_identity_invalid")
  if (!parseRootBudgetWaitSha256Digest(wait.boundOutcomeDigest) || wait.consumedAt == null) invalid("binding_invalid")
  if (!parseRootBudgetWaitSha256Digest(wait.boundContextDigest)) invalid("binding_context_digest_invalid")
  if (!jsonIds(wait.boundConsumedInputIds) || sequence(wait.boundInputThroughSequence) === null) invalid("binding_fence_invalid")
  return true
}

export function validateRootBudgetWaitBoundBinding(wait: Row, lease: TurnLease, rootTaskId: string, digest: string): { stepId: string; contextDigest: string } {
  const stepId = id(wait.id) ? rootBudgetWaitCandidateStepId(wait.id) : null
  if (!stepId || !validateRootBudgetWaitBindingIdentity(wait, lease, rootTaskId) || wait.boundStepId !== stepId
    || wait.boundOutcomeDigest !== digest) invalid("binding_invalid")
  const contextDigest = parseRootBudgetWaitSha256Digest(wait.boundContextDigest)
  if (!contextDigest) invalid("binding_context_digest_invalid")
  return { stepId, contextDigest }
}

export async function validateRootBudgetWaitBoundStep(client: Queryable, lease: TurnLease, rootTaskId: string, wait: Row, stepId: string): Promise<void> {
  const row = (await client.query<Row>(`SELECT "id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "status", "inputThroughSequence", "consumedInputIds"
    FROM "agent_steps" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "taskId" = $4 FOR SHARE`,
  [stepId, lease.sessionId, lease.turnId, rootTaskId])).rows[0]
  const boundIds = jsonIds(wait.boundConsumedInputIds), stepIds = row && jsonIds(row.consumedInputIds)
  if (!row || row.id !== stepId || row.sessionId !== lease.sessionId || row.turnId !== lease.turnId || row.taskId !== rootTaskId
    || !integer(Number(row.ordinal), 1) || Number(row.ordinal) <= Number(wait.waitStepOrdinal) || Number(row.attempt) !== 1
    || !["streaming", "waiting_for_dependency", "waiting_for_tool", "waiting_for_approval", "waiting_for_user", "completed", "failed", "interrupted"].includes(String(row.status))
    || sequence(row.inputThroughSequence) !== sequence(wait.boundInputThroughSequence) || !boundIds || !stepIds
    || boundIds.length !== stepIds.length || !boundIds.every((value, index) => value === stepIds[index])) invalid("binding_step_invalid")
}

export async function validateRootBudgetWaitCandidateStep(client: Queryable, lease: TurnLease, rootTaskId: string,
  wait: Row, now: Date, stepId: string | undefined): Promise<string> {
  const expected = id(wait.id) ? rootBudgetWaitCandidateStepId(wait.id) : null
  if (!stepId || !expected || stepId !== expected) invalid("candidate_step_invalid")
  const step = (await client.query<Row>(`SELECT "id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "status", "createdAt"
    FROM "agent_steps" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "taskId" = $4 FOR SHARE`,
  [stepId, lease.sessionId, lease.turnId, rootTaskId])).rows[0]
  const createdAt = date(step?.createdAt), resolvedAt = date(wait.resolvedAt)
  if (!step || step.id !== expected || step.sessionId !== lease.sessionId || step.turnId !== lease.turnId || step.taskId !== rootTaskId
    || !integer(Number(step.ordinal), 1) || Number(step.ordinal) <= Number(wait.waitStepOrdinal) || Number(step.attempt) !== 1
    || step.status !== "queued" || !createdAt || !resolvedAt || createdAt < resolvedAt || createdAt > now) invalid("candidate_step_invalid")
  return expected
}

export async function lockRootBudgetWaitOwnerScope(client: Queryable, lease: TurnLease, turn: Row, rootTaskId: string, now: Date): Promise<void> {
  const session = await client.query(`SELECT "id" FROM "agent_sessions" WHERE "id" = $1 AND "userId" = $2 FOR UPDATE`, [lease.sessionId, lease.userId])
  if (session.rows.length !== 1) invalid("session_fenced")
  const locked = await client.query<Row>(`SELECT "id", "sessionId", "userId", "rootTaskId", "status", "leaseOwnerId", "leaseVersion", "leaseStartedAt", "leaseExpiresAt"
    FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3 FOR UPDATE`, [lease.turnId, lease.sessionId, lease.userId])
  const row = locked.rows[0]
  if (locked.rows.length !== 1 || !row || row.rootTaskId !== rootTaskId || row.status !== "in_progress" || row.leaseOwnerId !== lease.ownerId
    || Number(row.leaseVersion) !== lease.leaseVersion || date(row.leaseStartedAt)?.getTime() !== date(lease.leaseStartedAt)?.getTime()
    || date(row.leaseExpiresAt)?.getTime() !== date(lease.leaseExpiresAt)?.getTime() || (date(row.leaseExpiresAt)?.getTime() ?? 0) <= now.getTime()
    || turn.id !== lease.turnId || turn.sessionId !== lease.sessionId || turn.userId !== lease.userId || turn.status !== "in_progress"
    || turn.leaseOwnerId !== lease.ownerId || Number(turn.leaseVersion) !== lease.leaseVersion) invalid("turn_fenced")
  await assertSessionWorkAdmission(client, { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId })
  const root = await client.query<Row>(`SELECT task."id", task."sessionId", task."turnId", task."rootTaskId", task."parentTaskId", task."role", task."taskType",
      task."status", task."leaseOwner", task."leaseExpiresAt", task."attemptCount", task."interruptRequestedAt", task."completedAt", task."closedAt"
    FROM "sub_agent_tasks" AS task JOIN "agent_sessions" AS session ON session."id" = task."sessionId" AND session."userId" = $4
    WHERE task."id" = $1 AND task."sessionId" = $2 AND task."turnId" = $3 AND task."rootTaskId" = $1 AND task."parentTaskId" IS NULL
      AND task."role" = 'orchestrator' AND task."taskType" = 'root' FOR UPDATE OF task`, [rootTaskId, lease.sessionId, lease.turnId, lease.userId])
  const owned = root.rows[0]
  if (root.rows.length !== 1 || !owned || owned.status !== "running" || owned.leaseOwner !== lease.ownerId
    || Number(owned.attemptCount) !== 1 || (date(owned.leaseExpiresAt)?.getTime() ?? 0) <= now.getTime() || owned.interruptRequestedAt != null
    || owned.completedAt != null || owned.closedAt != null) invalid("root_fenced")
}

const WAIT_SELECT = `SELECT wait.*,
  wait_step."id" AS "waitStepRowId", wait_step."sessionId" AS "waitStepSessionId", wait_step."turnId" AS "waitStepTurnId",
  wait_step."taskId" AS "waitStepTaskId", wait_step."ordinal" AS "waitStepOrdinal", wait_step."attempt" AS "waitStepAttempt", wait_step."status" AS "waitStepStatus",
  anchor."id" AS "anchorStepRowId", anchor."sessionId" AS "anchorStepSessionId", anchor."turnId" AS "anchorStepTurnId",
  anchor."taskId" AS "anchorStepTaskId", anchor."ordinal" AS "anchorStepRowOrdinal", anchor."attempt" AS "anchorStepAttempt", anchor."status" AS "anchorStepStatus",
  event."id" AS "anchorEventRowId", event."sessionId" AS "anchorEventSessionId", event."turnId" AS "anchorEventTurnId",
  event."taskId" AS "anchorEventTaskId", event."itemId" AS "anchorEventItemId", event."type" AS "anchorEventType", event."actor" AS "anchorEventActor",
  event."causationId" AS "anchorEventCausationId", event."idempotencyKey" AS "anchorEventIdempotencyKey", event."payload" AS "anchorEventPayload",
  event_item."id" AS "anchorItemId", event_item."sessionId" AS "anchorItemSessionId", event_item."turnId" AS "anchorItemTurnId",
  event_item."taskId" AS "anchorItemTaskId", event_item."type" AS "anchorItemType", event_item."stepId" AS "anchorItemStepId",
  binding."waitId" AS "boundWaitId", binding."userId" AS "boundUserId", binding."sessionId" AS "boundSessionId",
  binding."turnId" AS "boundTurnId", binding."rootTaskId" AS "boundRootTaskId", binding."stepId" AS "boundStepId",
  binding."inputThroughSequence" AS "boundInputThroughSequence", binding."consumedInputIds" AS "boundConsumedInputIds",
  binding."outcomeDigest" AS "boundOutcomeDigest", binding."contextDigest" AS "boundContextDigest"
 FROM "agent_root_budget_waits" AS wait
 LEFT JOIN "agent_steps" AS wait_step ON wait_step."id" = wait."stepId" AND wait_step."sessionId" = wait."sessionId" AND wait_step."turnId" = wait."turnId"
 LEFT JOIN "agent_steps" AS anchor ON anchor."id" = wait."anchorStepId" AND anchor."sessionId" = wait."sessionId" AND anchor."turnId" = wait."turnId"
 LEFT JOIN "agent_events" AS event ON event."id" = wait."anchorReceiptEventId" AND event."sessionId" = wait."sessionId" AND event."turnId" = wait."turnId"
 LEFT JOIN "agent_items" AS event_item ON event_item."id" = event."itemId" AND event_item."sessionId" = event."sessionId" AND event_item."turnId" = event."turnId"
 LEFT JOIN "agent_root_budget_wait_bindings" AS binding ON binding."waitId" = wait."id"
 WHERE wait."userId" = $1 AND wait."sessionId" = $2 AND wait."turnId" = $3 AND wait."rootTaskId" = $4
 ORDER BY wait."createdAt" ASC, wait."id" ASC FOR UPDATE OF wait`

export async function readRootBudgetWaitRows(client: Queryable, lease: TurnLease, rootTaskId: string): Promise<RootBudgetWaitDbRow[]> {
  return (await client.query<RootBudgetWaitDbRow>(WAIT_SELECT, [lease.userId, lease.sessionId, lease.turnId, rootTaskId])).rows
}

export function validateRootBudgetWaitAnchor(wait: Row, lease: TurnLease, rootTaskId: string): void {
  const anchor = parseRootBudgetWaitAnchor({ kind: wait.anchorKind, receiptEventId: wait.anchorReceiptEventId,
    stepId: wait.anchorStepId, stepOrdinal: wait.anchorStepOrdinal, revision: wait.anchorRevision })
  if (!anchor || anchor.receiptEventId !== wait.anchorEventRowId || anchor.stepId !== wait.anchorStepRowId
    || wait.anchorStepSessionId !== lease.sessionId || wait.anchorStepTurnId !== lease.turnId || wait.anchorStepTaskId !== rootTaskId
    || Number(wait.anchorStepRowOrdinal) !== anchor.stepOrdinal || Number(wait.anchorStepAttempt) !== 1
    || !["streaming", "waiting_for_dependency", "completed"].includes(String(wait.anchorStepStatus))
    || wait.anchorEventSessionId !== lease.sessionId || wait.anchorEventTurnId !== lease.turnId || wait.anchorEventTaskId !== rootTaskId
    || wait.anchorEventItemId !== taskGraphItemId(rootTaskId) || !["item.started", "item.delta"].includes(String(wait.anchorEventType))
    || wait.anchorEventActor !== "orchestrator" || wait.anchorEventCausationId !== anchor.stepId || wait.anchorItemId !== taskGraphItemId(rootTaskId)
    || wait.anchorItemSessionId !== lease.sessionId || wait.anchorItemTurnId !== lease.turnId || wait.anchorItemTaskId !== rootTaskId
    || wait.anchorItemType !== TASK_GRAPH_ITEM_TYPE || wait.anchorItemStepId !== anchor.stepId) invalid("anchor_invalid")
  let payload: Row | null = null
  try { const raw = typeof wait.anchorEventPayload === "string" ? JSON.parse(wait.anchorEventPayload) as unknown : wait.anchorEventPayload
    if (raw && typeof raw === "object" && !Array.isArray(raw)) payload = raw as Row } catch { /* fail closed below */ }
  if (!payload || payload.kind !== (anchor.kind === "task_graph" ? "proposal" : "native_command")
    || anchor.kind === "task_graph" && payload.revision !== anchor.revision) invalid("anchor_invalid")
}

export async function validateRootBudgetWaitAnchorReceipt(client: Queryable, wait: Row, lease: TurnLease, rootTaskId: string): Promise<void> {
  validateRootBudgetWaitAnchor(wait, lease, rootTaskId)
  const graphId = taskGraphItemId(rootTaskId)
  const loaded = await client.query<Row>(`SELECT item."id", item."revision", item."content" FROM "agent_items" AS item
    JOIN "agent_sessions" AS session ON session."id" = item."sessionId" AND session."userId" = $4
    JOIN "agent_turns" AS turn ON turn."id" = item."turnId" AND turn."sessionId" = item."sessionId" AND turn."userId" = $4
    WHERE item."id" = $1 AND item."sessionId" = $2 AND item."turnId" = $3 AND item."taskId" = $5 AND item."type" = 'task_graph'`,
  [graphId, lease.sessionId, lease.turnId, lease.userId, rootTaskId])
  const item = loaded.rows[0], revision = Number(item?.revision)
  if (loaded.rows.length !== 1 || !item || item.id !== graphId || !integer(revision, 1)) invalid("anchor_invalid")
  let current
  try { current = parseTaskGraphSnapshot(item.content) } catch { return invalid("anchor_invalid") }
  const event = { type: wait.anchorEventType, itemId: wait.anchorEventItemId, taskId: wait.anchorEventTaskId, idempotencyKey: wait.anchorEventIdempotencyKey }
  try { parsePersistedTaskGraphReceipt(wait.anchorEventType, wait.anchorEventPayload, { id: graphId, revision }, current,
    { sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId, parentTaskId: rootTaskId }, event) }
  catch { invalid("anchor_invalid") }
}

export async function readAndLockRootBudgetWaitTree(client: Queryable, lease: TurnLease, rootTaskId: string): Promise<RootBudgetWaitTaskRow[]> {
  const query = `WITH RECURSIVE tree AS (
    SELECT task."id", task."parentTaskId", task."sessionId", task."turnId", task."rootTaskId", task."status", task."role",
      task."id" AS "directTaskId", 1 AS depth, ARRAY[task."id"]::text[] AS path, false AS cycle
    FROM "sub_agent_tasks" AS task WHERE task."parentTaskId" = $1
    UNION ALL
    SELECT child."id", child."parentTaskId", child."sessionId", child."turnId", child."rootTaskId", child."status", child."role",
      tree."directTaskId", tree.depth + 1, tree.path || child."id", child."id" = ANY(tree.path)
    FROM "sub_agent_tasks" AS child JOIN tree ON child."parentTaskId" = tree."id"
    WHERE NOT tree.cycle AND tree.depth < ${MAX_TREE_DEPTH}
  ) SELECT "id", "parentTaskId", "sessionId", "turnId", "rootTaskId", "status", "role", "directTaskId", depth, cycle
    FROM tree ORDER BY "directTaskId", depth, "id" LIMIT ${MAX_TREE_ROWS + 1}`
  const first = await client.query<RootBudgetWaitTaskRow>(query, [rootTaskId])
  if (first.rows.length > MAX_TREE_ROWS || first.rows.some(row => row.cycle || Number(row.depth) >= MAX_TREE_DEPTH)) invalid("task_tree_invalid")
  const ids = first.rows.map(row => row.id)
  if (new Set(ids).size !== ids.length) invalid("task_tree_invalid")
  if (ids.length > 0) {
    const locked = await client.query<{ id: string }>(`SELECT "id" FROM "sub_agent_tasks" WHERE "id" = ANY($1::text[]) ORDER BY "id" FOR UPDATE`, [ids])
    if (locked.rows.length !== ids.length) invalid("task_tree_invalid")
  }
  const refreshed = await client.query<RootBudgetWaitTaskRow>(query, [rootTaskId])
  if (refreshed.rows.length !== first.rows.length || refreshed.rows.some((row, index) => row.id !== first.rows[index]!.id)) invalid("task_tree_changed")
  const byId = new Map(refreshed.rows.map(row => [row.id, row]))
  for (const row of refreshed.rows) {
    const depth = Number(row.depth), parent = row.parentTaskId ? byId.get(row.parentTaskId) : undefined
    if (row.sessionId !== lease.sessionId || row.turnId !== lease.turnId || row.rootTaskId !== rootTaskId || !safeId(row.id)
      || !safeId(row.directTaskId) || typeof row.status !== "string" || !TASK_STATUS.has(row.status as RootBudgetWaitTaskStatus)
      || typeof row.role !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(row.role) || !integer(depth, 1)) invalid("task_tree_invalid")
    if (depth === 1 && (row.parentTaskId !== rootTaskId || row.directTaskId !== row.id)
      || depth > 1 && (!parent || parent.directTaskId !== row.directTaskId || Number(parent.depth) !== depth - 1)) invalid("task_tree_invalid")
  }
  return refreshed.rows
}

export function rootBudgetWaitTaskState(targetManifest: unknown, tasks: readonly RootBudgetWaitTaskRow[]): {
  scopeChanged: boolean; expected: RootBudgetWaitOutcome["tasks"]
} {
  const targetIds = parseRootBudgetWaitTargetTaskIds(targetManifest)
  if (!targetIds || targetIds.length > MAX_DIRECT_TARGETS) invalid("manifest_invalid")
  const direct = tasks.filter(task => Number(task.depth) === 1), targetRows = new Map(direct.map(task => [task.id, task]))
  const byDirect = new Map<string, RootBudgetWaitTaskRow[]>()
  for (const task of tasks) byDirect.set(task.directTaskId, [...(byDirect.get(task.directTaskId) ?? []), task])
  const expected = targetIds.map(taskId => {
    const target = targetRows.get(taskId), subtree = byDirect.get(taskId)
    if (!target || !subtree?.length) invalid("target_scope_changed")
    const pendingDescendantCount = subtree.filter(task => Number(task.depth) > 1 && !TERMINAL_TASK.has(task.status as RootBudgetWaitTaskStatus)).length
    const subtreeComplete = subtree.every(task => TERMINAL_TASK.has(task.status as RootBudgetWaitTaskStatus))
    return { taskId, status: target.status as RootBudgetWaitTaskStatus, role: target.role, subtreeComplete,
      pendingDescendantCount, resultSummary: null, failureReason: null }
  })
  const scopeChanged = direct.some(task => !targetIds.includes(task.id)
    && (byDirect.get(task.id) ?? []).some(descendant => !TERMINAL_TASK.has(descendant.status as RootBudgetWaitTaskStatus)))
  return { scopeChanged, expected }
}

export function sameRootBudgetWaitTasks(actual: RootBudgetWaitOutcome["tasks"], expected: RootBudgetWaitOutcome["tasks"]): boolean {
  return actual.length === expected.length && actual.every((task, index) => task.taskId === expected[index]!.taskId
    && task.status === expected[index]!.status && task.role === expected[index]!.role
    && task.subtreeComplete === expected[index]!.subtreeComplete && task.pendingDescendantCount === expected[index]!.pendingDescendantCount)
}
