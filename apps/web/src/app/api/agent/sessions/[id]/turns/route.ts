import { NextRequest } from "next/server"
import { Prisma } from "@prisma/client"

import { schemaVersion, TurnIntentSchema, validate } from "@jobcopilot/agent-protocol"

import { db } from "@/lib/db"
import { isErrorResponse, ok, requireAuth } from "@/lib/api-helpers"
import { objectiveLocationVerificationEnabled } from "@/lib/agent/control-plane/commands/types"
import { readActiveTurnLocationScope, type ActiveTurnLocationScopeProjection } from "@/lib/agent/session/active-turn-location-scope"
import { readProviderResultUnknownTurnIds } from "../../provider-result-unknown-turn-proof"

import {
  afterCursor,
  pageResult,
  parsePageRequest,
  sessionNotFound,
} from "../../query-helpers"
import { turnDto, type TurnQueryRow } from "../../query-dto"

interface RouteContext {
  params: Promise<{ id: string }>
}

const ACTIVE_STATUSES = ["queued", "in_progress", "waiting_for_dependency", "waiting_for_approval", "waiting_for_user"] as const
const MAX_ROOT_TASK_ID_LENGTH = 128
const MODEL_SETTINGS_RECOVERY_TAGS = new Map<string, "settings_changed" | "settings_unconfirmed">([
  ["model_settings_version_conflict", "settings_changed"],
  ["usage_model_settings_unconfirmed", "settings_unconfirmed"],
])
const UNKNOWN_RESULT_FAILURE_REASON = "provider_result_unknown"
const ORDINARY_OBJECTIVE_INPUT_KEYS = new Set(["goal", "content", "clientMessageId", "intent", "verificationRequirements"])

const TURN_SELECT = {
  id: true, sessionId: true, source: true, executionMode: true, status: true, revision: true, input: true, rootTaskId: true,
  error: true, leaseVersion: true,
  createdAt: true, updatedAt: true, completedAt: true,
  steps: {
    where: { status: { in: [...ACTIVE_STATUSES] } }, orderBy: [{ ordinal: "desc" }, { attempt: "desc" }], take: 1,
    select: { id: true },
  },
  items: {
    where: { type: "agent_message", phase: "final_answer", status: "completed" },
    orderBy: { createdAt: "desc" }, take: 1, select: { id: true },
  },
} satisfies Prisma.AgentTurnSelect

type TurnWithRootQueryRow = TurnQueryRow & Readonly<{ executionMode: string | null; rootTaskId: string | null; error: string | null; leaseVersion: number }>

type UnknownRootRow = Readonly<{ id: string; sessionId: string; turnId: string | null; rootTaskId: string | null;
  failureReason: string | null; status: string; completedAt: Date | null; closedAt: Date | null; leaseOwner: string | null;
  leaseExpiresAt: Date | null; nextAttemptAt: Date | null; attemptCount: number; result: unknown }>

function exactUnknownRoot(root: UnknownRootRow | undefined, row: TurnWithRootQueryRow): boolean {
  if (!root || root.id !== row.rootTaskId || root.sessionId !== row.sessionId || root.turnId !== row.id || root.rootTaskId !== root.id
    || root.status !== "failed" || !root.completedAt || root.closedAt !== null || root.leaseOwner !== null
    || root.leaseExpiresAt !== null || root.nextAttemptAt !== null || root.failureReason !== UNKNOWN_RESULT_FAILURE_REASON || root.attemptCount !== 1) return false
  const result = root.result && typeof root.result === "object" && !Array.isArray(root.result) ? root.result as Record<string, unknown> : null
  return Boolean(result && Object.keys(result).sort().join("\0") === ["errorCode", "status"].sort().join("\0")
    && result.status === "failed" && result.errorCode === UNKNOWN_RESULT_FAILURE_REASON)
}

function hasObjectiveTaskGraphIntent(value: unknown): boolean {
  const input = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
  const intent = input?.intent
  return validate(TurnIntentSchema, intent) && !!intent && typeof intent === "object" && !Array.isArray(intent)
    && "kind" in intent && intent.kind === "objective_task_graph_execution"
}

function isOrdinaryObjectiveInput(value: unknown): boolean {
  const input = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
  return Boolean(input && Object.keys(input).every(key => ORDINARY_OBJECTIVE_INPUT_KEYS.has(key))
    && typeof input.goal === "string" && Boolean(input.goal.trim())
    && typeof input.clientMessageId === "string" && Boolean(input.clientMessageId.trim())
    && Array.isArray(input.content) && input.content.length > 0 && hasObjectiveTaskGraphIntent(input))
}

function activeTurnProjection(row: TurnWithRootQueryRow | null, locationScope: ActiveTurnLocationScopeProjection | null) {
  if (!row) return null
  const input = row.input && typeof row.input === "object" && !Array.isArray(row.input)
    ? row.input as Record<string, unknown>
    : null
  const hasCanonicalGoal = typeof input?.goal === "string" && Boolean(input.goal.trim())
  const projected = turnDto(row)
  return {
    id: projected.id,
    status: projected.status,
    revision: projected.revision,
    ...(projected.selectedJobBatchPreparation ? { selectedJobBatchPreparation: true as const } : {}),
    ...(hasCanonicalGoal ? { goal: projected.goal } : {}),
    ...(objectiveLocationVerificationEnabled() && row.source === "user" && row.executionMode === "canonical_task_graph"
      && typeof row.rootTaskId === "string" && Boolean(row.rootTaskId.trim()) && hasObjectiveTaskGraphIntent(row.input)
      && (row.status === "in_progress" || row.status === "waiting_for_dependency") ? { canSteerLocation: true as const } : {}),
    ...(locationScope ? { locationScope } : {}),
  }
}

function currentRootWaitTarget(row: TurnWithRootQueryRow | null) {
  const rootTaskId = row?.rootTaskId
  if (row?.status !== "waiting_for_dependency" || typeof rootTaskId !== "string"
    || rootTaskId.length < 1 || rootTaskId.length > MAX_ROOT_TASK_ID_LENGTH || rootTaskId.trim() !== rootTaskId) return undefined
  return { turn: turnDto(row), rootTaskId }
}

function currentObjectiveRootTarget(row: TurnWithRootQueryRow | null, status: "in_progress" | "queued") {
  const rootTaskId = row?.rootTaskId
  if (row?.status !== status || row.source !== "user" || row.executionMode !== "canonical_task_graph"
    || typeof rootTaskId !== "string" || rootTaskId.length < 1 || rootTaskId.length > MAX_ROOT_TASK_ID_LENGTH
    || rootTaskId.trim() !== rootTaskId || /[\u0000-\u001f\u007f]/.test(rootTaskId) || row.completedAt !== null
    || !hasObjectiveTaskGraphIntent(row.input)) return undefined
  const input = row.input && typeof row.input === "object" && !Array.isArray(row.input) ? row.input as Record<string, unknown> : null
  if (typeof input?.goal !== "string" || !input.goal.trim()) return undefined
  return { turn: turnDto(row), rootTaskId }
}

const SESSION_CONTROL_EVENTS = ["session.pause_requested", "session.pause_blocked", "session.paused",
  "session.resume_requested", "session.resumed"]

async function readPausedObjectiveRoot(
  tx: Prisma.TransactionClient, userId: string, sessionId: string, row: TurnWithRootQueryRow | null,
) {
  const target = currentObjectiveRootTarget(row, "queued")
  if (!target || target.turn.sessionId !== sessionId || !boundedControlId(sessionId) || !boundedControlId(target.turn.id)
    || !Number.isSafeInteger(target.turn.revision) || target.turn.revision < 0
    || !target.turn.goal.trim() || target.turn.goal !== target.turn.goal.trim() || target.turn.goal.length > 4096) return undefined

  const session = await tx.agentSession.findFirst({
    where: { id: sessionId, userId, status: "paused" },
    select: {
      events: {
        where: { type: { in: SESSION_CONTROL_EVENTS } }, orderBy: { sequence: "desc" }, take: 1,
        select: { type: true, turnId: true, taskId: true, actor: true, itemId: true, correlationId: true, causationId: true, payload: true },
      },
      tasks: {
        where: { id: target.rootTaskId, rootTaskId: target.rootTaskId, sessionId, turnId: target.turn.id,
          parentTaskId: null, role: "orchestrator", taskType: "root", status: "queued", completedAt: null, interruptRequestedAt: null },
        take: 1, select: { id: true, updatedAt: true },
      },
    },
  })
  // The coordinator commits the exact settled event together with the Session's paused status.
  if (session?.events.length !== 1 || session.tasks.length !== 1) return undefined
  const pause = session.events[0], root = session.tasks[0]
  if (!root || root.id !== target.rootTaskId) return undefined
  if (pause?.type !== "session.paused" || pause.turnId !== target.turn.id || pause.taskId !== target.rootTaskId
    || pause.actor !== "orchestrator" || pause.itemId !== null || pause.correlationId !== target.turn.id
    || !boundedControlId(pause.causationId)) return undefined
  const payload = pause.payload
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || Object.keys(payload).length !== 2
    || payload.pauseRequestEventId !== pause.causationId || payload.turnId !== target.turn.id) return undefined

  return {
    sessionId, turnId: target.turn.id, rootTaskId: target.rootTaskId, turnRevision: target.turn.revision,
    createdAt: target.turn.createdAt, updatedAt: target.turn.updatedAt, rootUpdatedAt: root.updatedAt.toISOString(),
  }
}

function boundedControlId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256
    && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)
}

function terminalFailureRootId(row: TurnWithRootQueryRow): string | null {
  return row.status === "failed" && row.completedAt ? row.rootTaskId : null
}

async function projectTurnPage(tx: Prisma.TransactionClient, rows: TurnWithRootQueryRow[], sessionId: string, userId: string) {
  const rootIds = [...new Set(rows.map(terminalFailureRootId).filter((id): id is string => Boolean(id)))]
  if (!rootIds.length) return rows.map(turnDto)
  const roots = await tx.subAgentTask.findMany({
    where: {
      id: { in: rootIds }, sessionId, session: { userId },
      role: "orchestrator", taskType: "root", parentTaskId: null, status: "failed",
      completedAt: { not: null }, closedAt: null, leaseOwner: null, leaseExpiresAt: null, nextAttemptAt: null,
      failureReason: { in: [...MODEL_SETTINGS_RECOVERY_TAGS.keys(), UNKNOWN_RESULT_FAILURE_REASON] },
    },
    select: { id: true, sessionId: true, turnId: true, rootTaskId: true, failureReason: true, status: true,
      completedAt: true, closedAt: true, leaseOwner: true, leaseExpiresAt: true, nextAttemptAt: true, attemptCount: true, result: true },
  })
  const rootsById = new Map(roots.map(root => [root.id, root]))
  const unknownTargets = rows.flatMap(row => {
    const rootId = terminalFailureRootId(row)
    const root = rootId ? rootsById.get(rootId) : undefined
    if (!root || row.error !== UNKNOWN_RESULT_FAILURE_REASON || !Number.isSafeInteger(row.leaseVersion) || row.leaseVersion < 1
      || !exactUnknownRoot(root as UnknownRootRow | undefined, row) || row.source !== "user"
      || row.executionMode !== "canonical_task_graph" || !isOrdinaryObjectiveInput(row.input)) return []
    return [{ row, root }]
  })
  const verifiedTurnIds = unknownTargets.length ? await readProviderResultUnknownTurnIds(tx, {
    userId, sessionId, targets: unknownTargets.map(({ row, root }) => ({ turnId: row.id, rootTaskId: root.id, leaseVersion: row.leaseVersion })),
  }) : new Set<string>()
  return rows.map(row => {
    const projected = turnDto(row)
    const rootId = terminalFailureRootId(row)
    const root = rootId ? rootsById.get(rootId) : undefined
    if (!root || root.sessionId !== row.sessionId || root.turnId !== row.id || root.rootTaskId !== rootId
      || root.status !== "failed" || !root.completedAt || root.closedAt !== null || root.leaseOwner !== null
      || root.leaseExpiresAt !== null || root.nextAttemptAt !== null) return projected
    if (row.error === UNKNOWN_RESULT_FAILURE_REASON && exactUnknownRoot(root as UnknownRootRow | undefined, row)
      && verifiedTurnIds.has(row.id)) {
      return turnDto({ ...row, providerResultUnknown: true })
    }
    const modelSettingsRecovery = MODEL_SETTINGS_RECOVERY_TAGS.get(root.failureReason ?? "")
    return modelSettingsRecovery ? { ...projected, modelSettingsRecovery } : projected
  })
}

export async function GET(request: NextRequest, context: RouteContext) {
  const auth = await requireAuth(request)
  if (isErrorResponse(auth)) return auth
  const { id: sessionId } = await context.params
  const page = parsePageRequest(request, "turns", sessionId)
  if (page instanceof Response) return page

  const session = await db.agentSession.findFirst({ where: { id: sessionId, userId: auth.userId }, select: { id: true } })
  if (!session) return sessionNotFound()

  const [snapshot, queuedInputCount] = await Promise.all([
    db.$transaction(async tx => {
      const rows = await tx.agentTurn.findMany({
        where: { sessionId, userId: auth.userId, ...afterCursor(page.cursor) },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: page.limit + 1,
        select: TURN_SELECT,
      })
      const result = pageResult(rows, page, "turns", sessionId)
      const turns = await projectTurnPage(tx, result.rows, sessionId, auth.userId)
      const activeTurn = await tx.agentTurn.findFirst({
        where: { sessionId, userId: auth.userId, status: { in: [...ACTIVE_STATUSES] } },
        orderBy: { createdAt: "asc" }, select: TURN_SELECT,
      })
      const activeRow = activeTurn as TurnWithRootQueryRow | null
      const canProjectLocationScope = objectiveLocationVerificationEnabled() && activeRow?.source === "user"
        && activeRow.executionMode === "canonical_task_graph" && typeof activeRow.rootTaskId === "string"
        && Boolean(activeRow.rootTaskId.trim()) && hasObjectiveTaskGraphIntent(activeRow.input)
        && (activeRow.status === "in_progress" || activeRow.status === "waiting_for_dependency")
      const locationScope = canProjectLocationScope ? await readActiveTurnLocationScope(tx, {
        userId: auth.userId, sessionId, turnId: activeRow.id, rootTaskId: activeRow.rootTaskId,
      }) : null
      const pausedRoot = await readPausedObjectiveRoot(tx, auth.userId, sessionId, activeRow)
      return { turns, page: result.page, activeRow, locationScope, pausedRoot }
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }),
    db.agentInput.count({ where: { sessionId, userId: auth.userId, status: "accepted", delivery: "follow_up" } }),
  ])
  const activeProjection = activeTurnProjection(snapshot.activeRow, snapshot.locationScope)
  const currentRootWait = currentRootWaitTarget(snapshot.activeRow)
  const currentRunningRoot = currentObjectiveRootTarget(snapshot.activeRow, "in_progress")
  return ok({
    schemaVersion,
    turns: snapshot.turns,
    page: snapshot.page,
    projection: {
      activeTurnId: activeProjection?.id ?? null,
      activeTurn: activeProjection,
      ...(currentRootWait ? { currentRootWaitTarget: currentRootWait } : {}),
      ...(currentRunningRoot ? { currentRunningRootTarget: currentRunningRoot } : {}),
      ...(snapshot.pausedRoot ? { currentPausedRootTarget: snapshot.pausedRoot } : {}),
      queuedInputCount,
    },
  })
}
