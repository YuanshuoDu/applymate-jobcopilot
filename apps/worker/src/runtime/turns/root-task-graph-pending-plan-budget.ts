import type pg from "pg"
import { canonicalTaskGraphJson, parseTaskGraphSnapshot, taskGraphItemId, taskGraphProposalKey, type StoredTaskGraphNode, type TaskGraphSnapshot } from "../subagents/task-graph-snapshot.js"
import { assertSessionWorkAdmission } from "../session-gate.js"
import { CHILD_STEP_RESERVATION_POLICY, taskGraphChildStepReservationPolicy, type ChildStepReservationPolicy, type InitialChildStepReservationBinding } from "./turn-engine-child-step-reservation-ledger.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type Owner = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string }>
export type PendingRootTaskGraphPlanExecution = Readonly<{
  stepId: string; turnLeaseOwner: string; turnLeaseVersion: number; parentLeaseOwner: string; parentAttemptCount: number
}>
export type PendingRootTaskGraphPlanNode = Readonly<{
  key: string; role: string; taskType: string; status: "queued" | "waiting"; snapshotNode: Omit<StoredTaskGraphNode, "taskId">
  stepPolicy?: ChildStepReservationPolicy
}>
type PlanContext = {
  client: Queryable; xid: string; owner: Owner; execution: PendingRootTaskGraphPlanExecution; fingerprint: string; nodes: ReadonlyMap<string, PendingRootTaskGraphPlanNode>
  created: Map<string, string>; pendingNodeKey: string | null; receiptClaimed: boolean; active: boolean
}
export type PendingRootTaskGraphPlanBudgetAuthority = object & { readonly __pendingRootTaskGraphPlanBudgetAuthority: unique symbol }
const contexts = new WeakMap<object, PlanContext>()
const clientContexts = new WeakMap<object, PlanContext>()

function invalid(): never { throw new Error("root_step_budget_history_invalid") }
function row(value: unknown): Row | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : null
}
function exactOwner(left: Owner, right: Owner): boolean {
  return left.userId === right.userId && left.sessionId === right.sessionId && left.turnId === right.turnId && left.rootTaskId === right.rootTaskId
}
function revoke(authority: PendingRootTaskGraphPlanBudgetAuthority, context: PlanContext | undefined): void {
  if (!context) return
  context.active = false; contexts.delete(authority)
  if (clientContexts.get(context.client) === context) clientContexts.delete(context.client)
}
function clean(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value)
}
async function transactionId(client: Queryable): Promise<string> {
  const result = await client.query(`SELECT txid_current()::text AS "xid", current_setting('transaction_isolation') AS "isolation"`)
  const first = row(result.rows[0])
  if (!first || first.isolation !== "read committed" || typeof first.xid !== "string" || !/^[1-9][0-9]*$/.test(first.xid)) invalid()
  return first.xid
}
async function currentContext(client: Queryable, authority: PendingRootTaskGraphPlanBudgetAuthority, owner: Owner): Promise<PlanContext> {
  const context = contexts.get(authority)
  if (!context || !context.active || context.client !== client || !exactOwner(context.owner, owner)
    || clientContexts.get(client) !== context) {
    revoke(authority, context); invalid()
  }
  try {
    if (await transactionId(client) !== context.xid) { revoke(authority, context); invalid() }
  } catch {
    revoke(authority, context); invalid()
  }
  return context
}
async function noPriorPlanOrChildren(client: Queryable, owner: Owner, execution: PendingRootTaskGraphPlanExecution): Promise<void> {
  const scope = await client.query(`SELECT session."status" AS "sessionStatus", turn."status" AS "turnStatus",
      turn."rootTaskId", root."id", root."rootTaskId" AS "taskRootTaskId", root."turnId",
      root."parentTaskId", root."role", root."taskType", root."status" AS "rootStatus", root."interruptRequestedAt"
    FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = $3
    JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."sessionId" = turn."sessionId"
      AND root."turnId" = turn."id"
    JOIN "agent_steps" AS step ON step."id" = $9 AND step."sessionId" = turn."sessionId" AND step."turnId" = turn."id"
      AND step."taskId" = root."id" AND step."status" = 'streaming'
    WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3 AND turn."rootTaskId" = $4
      AND root."id" = $4 AND root."rootTaskId" = $4 AND root."parentTaskId" IS NULL
      AND turn."status" = 'in_progress' AND turn."leaseOwnerId" = $5 AND turn."leaseVersion" = $6
      AND root."role" = 'orchestrator' AND root."taskType" = 'root' AND root."status" = 'running'
      AND root."leaseOwner" = $7 AND root."attemptCount" = $8 AND root."interruptRequestedAt" IS NULL
      AND turn."leaseExpiresAt" > clock_timestamp() AND root."leaseExpiresAt" > clock_timestamp()
      FOR UPDATE OF session, turn, root, step`,
  [owner.turnId, owner.sessionId, owner.userId, owner.rootTaskId, execution.turnLeaseOwner, execution.turnLeaseVersion,
    execution.parentLeaseOwner, execution.parentAttemptCount, execution.stepId])
  const root = row(scope.rows[0])
  if (scope.rows.length !== 1 || !root || root.rootTaskId !== owner.rootTaskId || root.id !== owner.rootTaskId
    || root.taskRootTaskId !== owner.rootTaskId || root.turnId !== owner.turnId || root.parentTaskId != null
    || root.sessionStatus !== "running" || root.turnStatus !== "in_progress" || root.rootStatus !== "running"
    || root.interruptRequestedAt != null) invalid()
  await assertSessionWorkAdmission(client, owner)
  const item = await client.query(`SELECT "id" FROM "agent_items" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3`,
    [taskGraphItemId(owner.rootTaskId), owner.sessionId, owner.turnId])
  const events = await client.query(`SELECT "id" FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2
    AND "itemId" = $3 AND "taskId" = $4 AND "type" IN ('item.started', 'item.delta')
      AND "payload"->>'kind' IN ('proposal', 'native_command')`, [owner.sessionId, owner.turnId, taskGraphItemId(owner.rootTaskId), owner.rootTaskId])
  const children = await client.query(`SELECT "id" FROM "sub_agent_tasks" WHERE "sessionId" = $1 AND "turnId" = $2
    AND "rootTaskId" = $3 AND "id" <> $3`, [owner.sessionId, owner.turnId, owner.rootTaskId])
  if (item.rows.length || events.rows.length || children.rows.length) invalid()
}

export async function beginPendingRootTaskGraphPlanBudget(
  client: Queryable,
  input: Readonly<{ owner: Owner; execution: PendingRootTaskGraphPlanExecution; expectedRevision: number; fingerprint: string; nodes: readonly PendingRootTaskGraphPlanNode[] }>,
): Promise<PendingRootTaskGraphPlanBudgetAuthority> {
  if (input.expectedRevision !== 0 || !/^[0-9a-f]{64}$/.test(input.fingerprint) || input.nodes.length < 1 || input.nodes.length > 8
    || !input.owner.userId || !input.owner.sessionId || !input.owner.turnId || !input.owner.rootTaskId
    || !clean(input.execution.stepId) || !clean(input.execution.turnLeaseOwner) || !clean(input.execution.parentLeaseOwner)
    || !Number.isSafeInteger(input.execution.turnLeaseVersion) || input.execution.turnLeaseVersion < 1
    || !Number.isSafeInteger(input.execution.parentAttemptCount) || input.execution.parentAttemptCount < 1) invalid()
  const nodes = new Map<string, PendingRootTaskGraphPlanNode>()
  for (const node of input.nodes) {
    if (!clean(node.key) || !clean(node.role) || !clean(node.taskType)
      || (node.status !== "queued" && node.status !== "waiting") || nodes.has(node.key)) invalid()
    nodes.set(node.key, node)
  }
  if (clientContexts.has(client)) invalid()
  const xid = await transactionId(client)
  await noPriorPlanOrChildren(client, input.owner, input.execution)
  if (await transactionId(client) !== xid) invalid()
  const authority = Object.freeze({}) as PendingRootTaskGraphPlanBudgetAuthority
  const context: PlanContext = { client, xid, owner: { ...input.owner }, execution: { ...input.execution }, fingerprint: input.fingerprint,
    nodes, created: new Map(), pendingNodeKey: null, receiptClaimed: false, active: true }
  contexts.set(authority, context); clientContexts.set(client, context)
  return authority
}

export async function authorizePendingRootTaskGraphPlanChild(client: Queryable, authority: PendingRootTaskGraphPlanBudgetAuthority,
  input: Owner & Omit<PendingRootTaskGraphPlanNode, "snapshotNode"> & Readonly<{ goal: string; allowedActions: readonly string[] }>,
): Promise<ChildStepReservationPolicy | null> {
  const context = await currentContext(client, authority, input)
  const expected = context.nodes.get(input.key)
  if (context.receiptClaimed || !expected || context.pendingNodeKey || context.created.has(input.key)
    || expected.role !== input.role || expected.taskType !== input.taskType || expected.snapshotNode.goal !== input.goal || expected.status !== input.status) {
    revoke(authority, context); invalid()
  }
  const actualPolicy = taskGraphChildStepReservationPolicy(expected.snapshotNode.templateId,
    { role: input.role, taskType: input.taskType, allowedActions: input.allowedActions }, expected.snapshotNode)
  if (actualPolicy !== (expected.stepPolicy ?? null)
    || input.role === "scout" && input.taskType === "job_discovery" && input.allowedActions.includes("jobs.search")
      && actualPolicy !== CHILD_STEP_RESERVATION_POLICY) { revoke(authority, context); invalid() }
  context.pendingNodeKey = input.key
  return expected.stepPolicy ?? null
}

export async function recordPendingRootTaskGraphPlanChild(client: Queryable, authority: PendingRootTaskGraphPlanBudgetAuthority, key: string, taskId: string): Promise<void> {
  const context = contexts.get(authority)
  if (!context || !context.active || context.client !== client || context.pendingNodeKey !== key || !clean(taskId)
    || context.receiptClaimed || context.created.has(key) || [...context.created.values()].includes(taskId)
    || await transactionId(client) !== context.xid) { revoke(authority, context); invalid() }
  const expected = context.nodes.get(key)
  const result = await client.query(`SELECT task."id", task."sessionId", task."turnId", task."rootTaskId", task."parentTaskId",
      task."role", task."taskType", task."goal", task."status", task."allowedActions"
    FROM "sub_agent_tasks" AS task
    JOIN "agent_sessions" AS session ON session."id" = task."sessionId" AND session."userId" = $5
    JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId" AND turn."userId" = $5
    WHERE task."id" = $1 AND task."sessionId" = $2 AND task."turnId" = $3 AND task."rootTaskId" = $4
      AND task."parentTaskId" = $4 AND task."role" = $6 AND task."taskType" = $7 AND task."goal" = $8
      AND turn."rootTaskId" = $4 AND task."status" = 'queued'`,
  [taskId, context.owner.sessionId, context.owner.turnId, context.owner.rootTaskId, context.owner.userId,
    expected?.role, expected?.taskType, expected?.snapshotNode.goal])
  const created = row(result.rows[0])
  if (result.rows.length !== 1 || created?.id !== taskId || taskGraphChildStepReservationPolicy(expected?.snapshotNode.templateId ?? "", {
    role: String(created?.role), taskType: String(created?.taskType), allowedActions: Array.isArray(created?.allowedActions) ? created.allowedActions as string[] : [],
  }, expected?.snapshotNode) !== (expected?.stepPolicy ?? null)) { revoke(authority, context); invalid() }
  context.created.set(key, taskId); context.pendingNodeKey = null
}

export async function pendingRootTaskGraphPlanBudget(client: Queryable, authority: PendingRootTaskGraphPlanBudgetAuthority, owner: Owner): Promise<Readonly<{ childFirstSteps: number; waitableTargetRoots: number }>> {
  const context = await currentContext(client, authority, owner)
  if (context.pendingNodeKey ? context.created.size + 1 > context.nodes.size : context.created.size !== context.nodes.size) {
    revoke(authority, context); invalid()
  }
  const result = await client.query(`SELECT task."id", task."parentTaskId", task."role", task."taskType", task."goal", task."status"
    FROM "sub_agent_tasks" AS task JOIN "agent_sessions" AS session ON session."id" = task."sessionId" AND session."userId" = $4
    JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId" AND turn."userId" = $4
    WHERE task."sessionId" = $1 AND task."turnId" = $2 AND task."rootTaskId" = $3 AND task."id" <> $3
      AND turn."rootTaskId" = $3`, [owner.sessionId, owner.turnId, owner.rootTaskId, owner.userId])
  if (result.rows.length !== context.created.size) { revoke(authority, context); invalid() }
  for (const value of result.rows) {
    const child = row(value)
    if (!child || child.parentTaskId !== owner.rootTaskId) { revoke(authority, context); invalid() }
    const key = [...context.created].find(([, id]) => id === child.id)?.[0], expected = key ? context.nodes.get(key) : undefined
    if (!expected || expected.role !== child.role || expected.taskType !== child.taskType || expected.snapshotNode.goal !== child.goal
      || expected.status !== child.status) { revoke(authority, context); invalid() }
  }
  const item = await client.query(`SELECT "id" FROM "agent_items" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3`,
    [taskGraphItemId(owner.rootTaskId), owner.sessionId, owner.turnId])
  const events = await client.query(`SELECT "id" FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2
    AND "itemId" = $3 AND "taskId" = $4 AND "type" IN ('item.started', 'item.delta')
      AND "payload"->>'kind' IN ('proposal', 'native_command')`,
  [owner.sessionId, owner.turnId, taskGraphItemId(owner.rootTaskId), owner.rootTaskId])
  if (item.rows.length || events.rows.length) { revoke(authority, context); invalid() }
  const pendingSteps = [...context.nodes.values()].reduce((sum, node) => sum + (node.stepPolicy ? 2 : 1), 0)
    - (context.pendingNodeKey ? (context.nodes.get(context.pendingNodeKey)?.stepPolicy ? 2 : 1) : 0)
  return { childFirstSteps: pendingSteps,
    waitableTargetRoots: context.nodes.size }
}

export async function pendingRootTaskGraphChildStepBindings(client: Queryable, authority: PendingRootTaskGraphPlanBudgetAuthority, owner: Owner): Promise<readonly InitialChildStepReservationBinding[]> {
  const context = await currentContext(client, authority, owner)
  if (!context.receiptClaimed || context.created.size !== context.nodes.size || context.pendingNodeKey) invalid()
  return [...context.nodes.values()].filter(node => node.stepPolicy).map(node => ({
    taskId: context.created.get(node.key)!, nodeKey: node.key, policy: node.stepPolicy!,
  }))
}

export async function assertPendingRootTaskGraphPlanReceipt(client: Queryable, authority: PendingRootTaskGraphPlanBudgetAuthority,
  input: Readonly<{ owner: Owner; parentTaskId: string; stepId: string; idempotencyKey: string; expectedRevision: number; fingerprint: string; stateRevision: number; snapshot: TaskGraphSnapshot;
    receipt: Readonly<{ status: "accepted" | "duplicate"; revision: number; nodes: readonly { key: string; taskId: string; status: "queued" | "waiting" }[]; readyTaskIds: readonly string[] }> }>,
): Promise<void> {
  const context = contexts.get(authority)
  if (!context || context.receiptClaimed) { revoke(authority, context); invalid() }
  // Claim synchronously before the first await so concurrent receipt writers cannot both consume it.
  context.receiptClaimed = true
  try {
  if (input.parentTaskId !== input.owner.rootTaskId || input.stepId !== context.execution.stepId
    || input.idempotencyKey !== taskGraphProposalKey(input.owner.rootTaskId, 0)) invalid()
  await currentContext(client, authority, input.owner)
  if (context.pendingNodeKey || input.expectedRevision !== 0 || input.stateRevision !== 1 || input.fingerprint !== context.fingerprint
    || input.receipt.status !== "accepted" || input.receipt.revision !== 1 || context.created.size !== context.nodes.size) invalid()
  const snapshot = parseTaskGraphSnapshot(input.snapshot)
  if (snapshot.nodes.length !== context.nodes.size || input.receipt.nodes.length !== context.nodes.size) invalid()
  const ready: string[] = []
  for (const expected of context.nodes.values()) {
    const graphNode = snapshot.nodes.find(node => node.key === expected.key), receiptNode = input.receipt.nodes.find(node => node.key === expected.key)
    const taskId = context.created.get(expected.key)
    if (!graphNode || !receiptNode || !taskId || graphNode.taskId !== taskId
      || canonicalTaskGraphJson(stripTaskId(graphNode)) !== canonicalTaskGraphJson(expected.snapshotNode)
      || receiptNode.taskId !== taskId || receiptNode.status !== expected.status) invalid()
    if (expected.status === "queued") ready.push(taskId)
  }
  if ([...input.receipt.readyTaskIds].sort().join("\0") !== ready.sort().join("\0")) invalid()
  await pendingRootTaskGraphPlanBudget(client, authority, input.owner)
  const item = await client.query(`SELECT "id" FROM "agent_items" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3`,
    [taskGraphItemId(input.owner.rootTaskId), input.owner.sessionId, input.owner.turnId])
  const event = await client.query(`SELECT "id" FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2
    AND "itemId" = $3 AND "taskId" = $4 AND "type" IN ('item.started', 'item.delta')
      AND "payload"->>'kind' IN ('proposal', 'native_command')`, [input.owner.sessionId, input.owner.turnId,
    taskGraphItemId(input.owner.rootTaskId), input.owner.rootTaskId])
  if (item.rows.length || event.rows.length) invalid()
  } catch (error) {
    revoke(authority, context)
    throw error
  }
}

function stripTaskId(node: StoredTaskGraphNode): Omit<StoredTaskGraphNode, "taskId"> {
  const { taskId: _taskId, ...proposal } = node
  return proposal
}

export function closePendingRootTaskGraphPlanBudget(client: Queryable, authority: PendingRootTaskGraphPlanBudgetAuthority | undefined): void {
  if (!authority) return
  const context = contexts.get(authority)
  if (!context) return
  if (context.client !== client) { revoke(authority, context); invalid() }
  revoke(authority, context)
}
