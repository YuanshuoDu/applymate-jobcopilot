import { randomUUID } from "node:crypto"
import { enforceRootChildStepCreationBudget } from "../turns/turn-engine-root-budget.js"
import { readRootStepReservations, rootChildSharedStepBudgetEnabled } from "../turns/turn-engine-root-step-reservations.js"
import { authorizePendingRootTaskGraphPlanChild, recordPendingRootTaskGraphPlanChild,
  type PendingRootTaskGraphPlanBudgetAuthority } from "../turns/root-task-graph-pending-plan-budget.js"

import { isTerminalSubagentStatus, SubagentLimitError, type SubagentPolicy, type SubagentTaskRecord, type SubagentTaskSpec } from "./types.js"
import { actionList, asObject, INSERT_TASK, json, rowToTask, SELECT_TASK, type Queryable } from "./pg-store-persistence.js"
import { assertSessionWorkAdmission } from "../session-gate.js"
import { assertNoUnresolvedSteering } from "./steering-reconciliation-ledger.js"
import { STEERING_RECONCILIATION_BLOCKER, type SteeringReconciliationScope } from "./steering-reconciliation-contract.js"
import { readSteeringReconciliationStateForTerminal } from "./steering-reconciliation-read.js"
import type { SessionTerminalAdmission } from "../session-gate.js"
import { filterNestedScoutProtectedActions, hasNestedScoutPrivateContext, hasNestedScoutProtectedActions,
  isNestedScoutCreationAuthorityValid, type NestedScoutCreationAuthority } from "./nested-scout-creation-authority.js"
import { admitOwnedObjectiveTaskGraphChild } from "./objective-task-graph-child-authority.js"
import type { GraphScope } from "./task-graph-pg-state.js"

export async function readSubagentTask(client: Queryable, taskId: string, sessionId: string): Promise<SubagentTaskRecord> {
  const result = await client.query(SELECT_TASK, [taskId, sessionId])
  if (!result.rows[0]) throw new Error("Subagent task disappeared")
  return rowToTask(result.rows[0] as Record<string, unknown>)
}

export async function lockSubagentSession(client: Queryable, input: { sessionId: string; userId: string }): Promise<void> {
  const session = await client.query(`SELECT "id", "status" FROM "agent_sessions" WHERE "id" = $1 AND "userId" = $2 FOR UPDATE`, [input.sessionId, input.userId])
  const sessionStatus = String(session.rows[0]?.status ?? "")
  if (!session.rows[0] || sessionStatus === "aborted" || sessionStatus === "archived") throw new Error("Session is unavailable")
}

export class SubagentTurnUnavailableError extends Error {
  constructor() {
    super("Subagent Turn is unavailable")
    this.name = "SubagentTurnUnavailableError"
  }
}

export async function lockSubagentTurn(client: Queryable, input: { sessionId: string; userId: string; turnId: string }): Promise<void> {
  const turn = await client.query(`SELECT "id" FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3
    AND "status" NOT IN ('completed', 'failed', 'interrupted', 'cancelled') FOR UPDATE`, [input.turnId, input.sessionId, input.userId])
  if (!turn.rows[0]) throw new SubagentTurnUnavailableError()
}

export async function lockSubagentTurnForWork(client: Queryable, input: { sessionId: string; userId: string; turnId: string }): Promise<void> {
  await lockSubagentTurn(client, input)
  await assertSessionWorkAdmission(client, input)
}

function planningRootHasPlan(allowedActions: unknown): boolean {
  let actions = allowedActions
  if (typeof actions === "string") { try { actions = JSON.parse(actions) as unknown } catch { throw new Error("steering_reconciliation_root_policy_invalid") } }
  if (!Array.isArray(actions) || actions.some(action => typeof action !== "string")) throw new Error("steering_reconciliation_root_policy_invalid")
  return actions.includes("agent.plan")
}

export async function assertPlanningRootHasNoUnresolvedSteering(client: Queryable, allowedActions: unknown, scope: SteeringReconciliationScope): Promise<void> {
  if (planningRootHasPlan(allowedActions)) await assertNoUnresolvedSteering(client, scope)
}

export async function assertTerminalPlanningRootHasNoUnresolvedSteering(client: Queryable, allowedActions: unknown, scope: SteeringReconciliationScope, admission: SessionTerminalAdmission): Promise<void> {
  if (!planningRootHasPlan(allowedActions)) return
  const state = await readSteeringReconciliationStateForTerminal(client, scope, admission)
  if (state.unresolvedInputs.length) throw new Error(STEERING_RECONCILIATION_BLOCKER)
}

export async function createSubagentTask(
  client: Queryable,
  input: SubagentTaskSpec & { policy: SubagentPolicy },
  sessionLocked = false,
  options: { preserveEmptyAllowedActions?: boolean; taskGraphChildDeadline?: boolean; nestedScoutAuthority?: NestedScoutCreationAuthority;
    objectiveTaskGraphChildAuthority?: GraphScope; nativeRootWaitWakeReservation?: boolean;
    pendingPlanBudgetAuthority?: PendingRootTaskGraphPlanBudgetAuthority; pendingPlanNodeKey?: string;
    pendingPlanNodeStatus?: "queued" | "waiting" } = {},
): Promise<SubagentTaskRecord> {
  if (options.nestedScoutAuthority !== undefined && options.nestedScoutAuthority !== "parent_template" && options.nestedScoutAuthority !== "child_execution") {
    throw new Error("nested_scout_creation_authority_invalid")
  }
  if (options.nestedScoutAuthority === undefined && hasNestedScoutPrivateContext(input.context)) {
    throw new Error("nested_scout_creation_authority_unavailable")
  }
  if (options.nestedScoutAuthority === undefined && input.parentTaskId
    && hasNestedScoutProtectedActions(input.allowedActions)) {
    throw new Error("nested_scout_creation_authority_unavailable")
  }
  if (!sessionLocked) await lockSubagentSession(client, input)
  if (input.turnId) await lockSubagentTurnForWork(client, { sessionId: input.sessionId, userId: input.userId, turnId: input.turnId })
  else if (input.parentTaskId) throw new Error("Subagent child requires an owning Turn")
  const binding = input.parentTaskId
    ? await client.query(`SELECT "rootTaskId", "turnId" FROM "sub_agent_tasks" WHERE "id" = $1 AND "sessionId" = $2`, [input.parentTaskId, input.sessionId])
    : { rows: [] }
  if (input.parentTaskId && !binding.rows[0]) throw new Error("Parent task is unavailable")
  const boundParent = binding.rows[0] as Record<string, unknown> | undefined
  if (input.parentTaskId && (!boundParent || boundParent.turnId !== input.turnId || typeof boundParent.rootTaskId !== "string")) throw new Error("Parent task Turn binding is invalid")
  if (boundParent) {
    const root = await client.query(`SELECT root."id", root."turnId", root."status", root."interruptRequestedAt"
      FROM "sub_agent_tasks" AS root WHERE root."id" = $1 AND root."sessionId" = $2 FOR UPDATE`, [boundParent.rootTaskId, input.sessionId])
    const rootRow = root.rows[0] as Record<string, unknown> | undefined
    if (!rootRow || rootRow.turnId !== input.turnId || rootRow.interruptRequestedAt != null
      || isTerminalSubagentStatus(String(rootRow.status))) throw new Error("Root task is unavailable")
  }
  const parent = input.parentTaskId
    ? await client.query(`SELECT "id", "rootTaskId", "parentTaskId", "path", "depth", "role", "taskType", "status", "allowedActions",
        "context", "expectedOutputSchema", "modelProfileSnapshot", "budgetSnapshot", "toolPolicySnapshot"
         FROM "sub_agent_tasks" WHERE "id" = $1 AND "sessionId" = $2 FOR UPDATE`, [input.parentTaskId, input.sessionId])
    : { rows: [] }
  if (input.parentTaskId && (!parent.rows[0] || parent.rows[0].rootTaskId !== boundParent?.rootTaskId)) throw new Error("Parent task changed during child spawn")
  const parentRow = parent.rows[0] as Record<string, unknown> | undefined
  if (parentRow && isTerminalSubagentStatus(String(parentRow.status))) throw new Error("Parent task is terminal")
  const depth = parentRow ? Number(parentRow.depth) + 1 : 0
  if (depth > input.policy.maxDepth) throw new SubagentLimitError("depth", "Subagent depth limit reached")
  if (input.parentTaskId) {
    const children = await client.query(`SELECT COUNT(*)::int AS "count" FROM "sub_agent_tasks"
      WHERE "sessionId" = $1 AND "parentTaskId" = $2
        AND "status" NOT IN ('completed', 'failed', 'interrupted', 'cancelled', 'closed')`, [input.sessionId, input.parentTaskId])
    if (Number(children.rows[0]?.count ?? 0) >= input.policy.maxFanOut) throw new SubagentLimitError("fan_out", "Subagent fan-out limit reached")
  }
  const id = `subagent-${randomUUID()}`
  const rootTaskId = parentRow ? String(parentRow.rootTaskId ?? input.parentTaskId) : id
  if (options.nativeRootWaitWakeReservation === true && (!parentRow || parentRow.id !== rootTaskId
    || input.parentTaskId !== rootTaskId || parentRow.parentTaskId != null
    || parentRow.role !== "orchestrator" || parentRow.taskType !== "root")) {
    throw new Error("root_step_budget_native_scope_invalid")
  }
  const rootOwner = { kind: "turn" as const, userId: input.userId, sessionId: input.sessionId, turnId: input.turnId!,
    taskId: rootTaskId, rootTaskId }
  let pendingPlanStepReservation = 1
  if (!options.pendingPlanBudgetAuthority && parentRow?.id === rootTaskId && rootChildSharedStepBudgetEnabled()
    && input.role === "scout" && input.taskType === "job_discovery") {
    throw new Error("root_child_step_reservation_contract_unsupported")
  }
  if (options.pendingPlanBudgetAuthority) {
    if (!parentRow || parentRow.id !== rootTaskId || !options.pendingPlanNodeKey || !options.pendingPlanNodeStatus) {
      throw new Error("root_step_budget_pending_plan_scope_invalid")
    }
    const policy = await authorizePendingRootTaskGraphPlanChild(client, options.pendingPlanBudgetAuthority, {
      ...rootOwner, key: options.pendingPlanNodeKey, role: input.role, taskType: input.taskType, goal: input.goal,
      status: options.pendingPlanNodeStatus, allowedActions: actionList(input.allowedActions),
    })
    pendingPlanStepReservation = policy ? 2 : 1
  } else if (parentRow?.id === rootTaskId && rootChildSharedStepBudgetEnabled()
    && options.nativeRootWaitWakeReservation !== true) {
    const reservations = await readRootStepReservations(client, rootOwner)
    if (!reservations.continuationAnchor) throw new Error("root_step_budget_task_graph_anchor_required")
  }
  if (parentRow && input.turnId) await enforceRootChildStepCreationBudget(client, {
    kind: "turn", userId: input.userId, sessionId: input.sessionId, turnId: input.turnId,
    taskId: rootTaskId, rootTaskId,
  }, options.nativeRootWaitWakeReservation === true ? 2 : 0, parentRow.id === rootTaskId ? 1 : 0,
  options.pendingPlanBudgetAuthority, pendingPlanStepReservation as 1 | 2)
  const path = parentRow ? `${String(parentRow.path).replace(/\/$/, "")}/${id}` : `/${id}`
  // Tree step limits are shared through AgentTreeBudgetReservation; copying
  // the parent snapshot here would create a second spendable allowance.
  const budget = { subagentPolicy: input.policy }
  const toolPolicy = parentRow ? asObject(parentRow.toolPolicySnapshot) : asObject(input.toolPolicySnapshot)
  const inheritedModel = parentRow?.modelProfileSnapshot
  const modelProfile = parentRow ? (inheritedModel ?? input.modelProfileSnapshot ?? {}) : (input.modelProfileSnapshot ?? {})
  const parentActions = parentRow ? actionList(parentRow.allowedActions) : []
  const requestedActions = actionList(input.allowedActions)
  const exceedsParent = Boolean(parentRow && requestedActions.some(action => !parentActions.includes(action)))
  const objectiveChildAuthority = exceedsParent
    && await admitOwnedObjectiveTaskGraphChild(client, input, options.objectiveTaskGraphChildAuthority)
  if (exceedsParent && !objectiveChildAuthority) {
    throw new Error("Child allowed actions exceed parent policy")
  }
  const allowedActions = parentRow && requestedActions.length === 0 && !options.preserveEmptyAllowedActions
    ? filterNestedScoutProtectedActions(parentActions) : requestedActions
  if (options.nestedScoutAuthority !== undefined) {
    const validRoot = Boolean(parentRow && parentRow.id === rootTaskId && parentRow.parentTaskId == null
      && Number(parentRow.depth) === 0 && parentRow.role === "orchestrator" && parentRow.taskType === "root")
    const validParent = options.nestedScoutAuthority === "parent_template" ? validRoot : Boolean(parentRow && isNestedScoutCreationAuthorityValid("parent_template", {
      role: parentRow.role, taskType: parentRow.taskType, depth: Number(parentRow.depth), parentTaskId: parentRow.parentTaskId,
      rootTaskId: parentRow.rootTaskId, expectedOutputSchema: parentRow.expectedOutputSchema,
      context: parentRow.context, allowedActions: parentRow.allowedActions,
    }))
    if (!validParent || !isNestedScoutCreationAuthorityValid(options.nestedScoutAuthority, {
      role: input.role, taskType: input.taskType, depth, parentTaskId: input.parentTaskId ?? null,
      rootTaskId, expectedOutputSchema: input.expectedOutputSchema, context: input.context, allowedActions,
    })) throw new Error("nested_scout_creation_authority_invalid")
  }
  if (options.nestedScoutAuthority === "child_execution") {
    const lifetime = await client.query<{ count: unknown }>(`SELECT COUNT(*)::int AS "count" FROM "sub_agent_tasks"
      WHERE "sessionId" = $1 AND "parentTaskId" = $2`, [input.sessionId, input.parentTaskId])
    const total = Number(lifetime.rows[0]?.count)
    const limit = Math.min(2, input.policy.maxFanOut)
    if (!Number.isSafeInteger(total) || total < 0 || !Number.isSafeInteger(limit) || limit < 1 || total >= limit) {
      throw new SubagentLimitError("fan_out", "Nested Scout child limit reached")
    }
  }
  const result = await client.query(`${INSERT_TASK} RETURNING "id"`, [
    id, input.sessionId, input.turnId ?? null, rootTaskId, input.parentTaskId ?? null, path, depth,
    input.role, input.taskType, input.goal, json(input.constraints, []), json(input.successCriteria, []),
    json(allowedActions, []), json(input.context, {}), json(input.expectedOutputSchema, {}),
    json(modelProfile, {}, "model_profile"), json(toolPolicy, {}, "tool_policy"), json(budget, {}, "budget"), input.policy.maxAttempts,
    options.taskGraphChildDeadline === true,
  ])
  if (!result.rows[0]?.id) throw new Error("Subagent task insert failed")
  const created = await readSubagentTask(client, String(result.rows[0].id), input.sessionId)
  if (options.pendingPlanBudgetAuthority) await recordPendingRootTaskGraphPlanChild(client,
    options.pendingPlanBudgetAuthority, options.pendingPlanNodeKey!, created.id)
  return created
}
/** Called only by fallback store dispatch wrappers after their Session and Turn locks. */
export async function assertFallbackPlannerRootCanDispatch(client: Queryable, input: Pick<SubagentTaskSpec, "userId" | "sessionId" | "turnId" | "parentTaskId">): Promise<void> {
  if (!input.parentTaskId || !input.turnId) return
  const result = await client.query<{ allowedActions: unknown; rootLeaseOwner: unknown; rootAttemptCount: unknown; turnLeaseOwner: unknown; turnLeaseVersion: unknown }>(
    `SELECT root."allowedActions", root."leaseOwner" AS "rootLeaseOwner", root."attemptCount" AS "rootAttemptCount",
        turn."leaseOwnerId" AS "turnLeaseOwner", turn."leaseVersion" AS "turnLeaseVersion"
      FROM "sub_agent_tasks" AS root JOIN "agent_turns" AS turn ON turn."id" = root."turnId" AND turn."sessionId" = root."sessionId"
      JOIN "agent_sessions" AS session ON session."id" = root."sessionId"
      WHERE root."id" = $1 AND root."sessionId" = $2 AND root."turnId" = $3 AND root."rootTaskId" = root."id"
        AND root."parentTaskId" IS NULL AND turn."rootTaskId" = root."id" AND turn."status" = 'in_progress'
        AND session."userId" = $4 AND turn."userId" = $4 FOR UPDATE OF root`,
    [input.parentTaskId, input.sessionId, input.turnId, input.userId],
  )
  const root = result.rows[0]
  if (!root) return
  const scopeFields = {
    userId: input.userId, sessionId: input.sessionId, turnId: input.turnId,
    rootTaskId: input.parentTaskId, parentTaskId: input.parentTaskId,
  }
  let actions = root.allowedActions
  if (typeof actions === "string") { try { actions = JSON.parse(actions) as unknown } catch { throw new Error("steering_reconciliation_root_policy_invalid") } }
  if (!Array.isArray(actions) || actions.some(action => typeof action !== "string")) throw new Error("steering_reconciliation_root_policy_invalid")
  if (!actions.includes("agent.plan")) return
  if (typeof root.rootLeaseOwner !== "string" || !root.rootLeaseOwner.trim() || typeof root.turnLeaseOwner !== "string" || !root.turnLeaseOwner.trim()
    || !Number.isSafeInteger(root.rootAttemptCount) || Number(root.rootAttemptCount) < 1
    || !Number.isSafeInteger(root.turnLeaseVersion) || Number(root.turnLeaseVersion) < 1) throw new Error("steering_reconciliation_root_scope_invalid")
  await assertPlanningRootHasNoUnresolvedSteering(client, actions, {
    ...scopeFields,
    turnLeaseOwner: root.turnLeaseOwner, turnLeaseVersion: Number(root.turnLeaseVersion),
    parentLeaseOwner: root.rootLeaseOwner, parentAttemptCount: Number(root.rootAttemptCount),
  })
}
export async function assertPlanningRootCanFinish(client: Queryable, input: {
  userId: string; sessionId: string; turnId: string; ownerId: string; leaseVersion: number
}, rootTaskId: string): Promise<void> {
  const result = await client.query<{ allowedActions: unknown; leaseOwner: unknown; attemptCount: unknown }>(
    `SELECT "allowedActions", "leaseOwner", "attemptCount" FROM "sub_agent_tasks"
      WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $1
        AND "status" = 'running' AND "leaseOwner" = $4 AND "attemptCount" = 1 FOR UPDATE`,
    [rootTaskId, input.sessionId, input.turnId, input.ownerId],
  )
  const root = result.rows[0]
  if (!root) throw new Error("root_task_fenced")
  await assertPlanningRootHasNoUnresolvedSteering(client, root.allowedActions, {
    userId: input.userId, sessionId: input.sessionId, turnId: input.turnId, rootTaskId, parentTaskId: rootTaskId,
    turnLeaseOwner: input.ownerId, turnLeaseVersion: input.leaseVersion,
    parentLeaseOwner: String(root.leaseOwner), parentAttemptCount: Number(root.attemptCount),
  })
}
