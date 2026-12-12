import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import type { AgentSessionControlStatus } from './AgentSessionPauseResumeControl'
import type { ChildWorkerTask } from './ChildWorkerAttachView'
import { useCurrentRootTargets } from './current-running-root-selection'
import {
  createCurrentRootWaitReadFence, currentRootWaitTaskLookupUrl, currentRootWaitTargetRequestKey,
  type CurrentRootWaitReadLease,
} from './current-root-wait-target'
import type { SupervisorTurnSummary } from './task-tree-projection'
import type { TimelineItem } from './timeline-reducer'

const ACTIVE_TURNS = new Set(['queued', 'in_progress', 'waiting_for_dependency', 'waiting_for_approval', 'waiting_for_user'])

type PausedObjectiveRoot = Readonly<{
  turn: SupervisorTurnSummary
  rootTaskId: string
  rootUpdatedAt: string
}>
type RootReadScope = Readonly<{
  sessionId: string
  turnId: string
  rootTaskId: string
  rootUpdatedAt: string
}>
type Input = Parameters<typeof useCurrentRootTargets>[0] & {
  readonly controlStatus?: AgentSessionControlStatus | null
  readonly refreshTurns: () => void
}

export function readPausedObjectiveRoot(
  sessionId: string, value: unknown, controlStatus: AgentSessionControlStatus | null | undefined,
  turns: readonly SupervisorTurnSummary[],
): PausedObjectiveRoot | null {
  if (controlStatus !== 'paused' || !safeId(sessionId) || !record(value)
    || Object.hasOwn(value, 'currentRootWaitTarget') || Object.hasOwn(value, 'currentRunningRootTarget')) return null
  const target = value.currentPausedRootTarget, active = value.activeTurn
  if (!record(target) || Object.keys(target).length !== 7 || !record(active)
    || target.sessionId !== sessionId || !safeId(target.turnId) || !safeId(target.rootTaskId, 128)
    || value.activeTurnId !== target.turnId || active.id !== target.turnId || active.status !== 'queued'
    || active.sessionId !== undefined && active.sessionId !== sessionId
    || !safeRevision(target.turnRevision) || active.revision !== target.turnRevision || !displayGoal(active.goal)
    || !canonicalTime(target.createdAt) || !canonicalTime(target.updatedAt) || target.updatedAt < target.createdAt
    || !canonicalTime(target.rootUpdatedAt)) return null

  const listed = turns.filter(row => row.id === target.turnId)
  if (listed.length > 1 || turns.some(row => row.id !== target.turnId && row.sessionId === sessionId && ACTIVE_TURNS.has(row.status))) return null
  const prior = listed[0]
  if (prior && (prior.sessionId !== sessionId || prior.source !== 'user' || prior.createdAt !== target.createdAt
    || !safeRevision(prior.revision) || prior.revision > target.turnRevision || !ACTIVE_TURNS.has(prior.status)
    || prior.revision === target.turnRevision && (prior.status !== 'queued' || prior.goal !== active.goal)
    || prior.completedAt !== null || !canonicalTime(prior.updatedAt) || prior.updatedAt > target.updatedAt)) return null

  return {
    turn: {
      id: target.turnId, sessionId, source: 'user', status: 'queued', revision: target.turnRevision,
      goal: active.goal, activeStepId: prior?.revision === target.turnRevision && safeId(prior.activeStepId) ? prior.activeStepId : null,
      finalItemId: null,
      createdAt: target.createdAt, updatedAt: target.updatedAt, completedAt: null,
    },
    rootTaskId: target.rootTaskId, rootUpdatedAt: target.rootUpdatedAt,
  }
}

export function parsePausedRootTaskResponse(scope: RootReadScope, value: unknown): ChildWorkerTask | null {
  const tasks = record(value) && Array.isArray(value.tasks) ? value.tasks : null
  const row: unknown = tasks?.length === 1 ? tasks[0] : null
  if (!record(row) || row.id !== scope.rootTaskId || row.rootTaskId !== scope.rootTaskId
    || row.sessionId !== scope.sessionId || row.turnId !== scope.turnId || row.parentTaskId !== null
    || row.role !== 'orchestrator' || row.taskType !== 'root' || row.status !== 'queued'
    || typeof row.hasResult !== 'boolean' || !displayGoal(row.goal) || row.updatedAt !== scope.rootUpdatedAt
    || !canonicalTime(row.updatedAt) || !canonicalTime(row.createdAt) || row.createdAt > row.updatedAt) return null
  return {
    id: scope.rootTaskId, rootTaskId: scope.rootTaskId, sessionId: scope.sessionId, turnId: scope.turnId,
    parentTaskId: null, role: 'orchestrator', taskType: 'root', status: 'queued', hasResult: row.hasResult,
    goal: row.goal, createdAt: row.createdAt, updatedAt: row.updatedAt,
  }
}

export function shouldReadPausedRootTask(
  scope: RootReadScope | null, listed: readonly ChildWorkerTask[], visible: ChildWorkerTask | null,
): boolean {
  if (!scope) return false
  if (listed.length === 0) return true
  if (listed.length !== 1 || visible) return false
  const row = listed[0]
  return row.id === scope.rootTaskId && row.rootTaskId === scope.rootTaskId
    && row.sessionId === scope.sessionId && row.turnId === scope.turnId && row.parentTaskId === null
    && row.role === 'orchestrator' && row.taskType === 'root'
    && canonicalTime(row.updatedAt) && canonicalTime(scope.rootUpdatedAt)
    && Date.parse(row.updatedAt) < Date.parse(scope.rootUpdatedAt)
}

export async function fetchPausedObjectiveRootTask(
  scope: RootReadScope, signal: AbortSignal, fetcher: typeof fetch = fetch,
): Promise<ChildWorkerTask | null> {
  const response = await fetcher(currentRootWaitTaskLookupUrl(scope.sessionId, scope.rootTaskId), {
    method: 'GET', credentials: 'same-origin', cache: 'no-store', signal, headers: { accept: 'application/json' },
  })
  if (!response.ok || signal.aborted) return null
  const body: unknown = await response.json().catch(() => null)
  return signal.aborted ? null : parsePausedRootTaskResponse(scope, body)
}

export function pausedObjectivePlanItems(items: readonly TimelineItem[], paused: PausedObjectiveRoot | null): readonly TimelineItem[] {
  return paused ? items.filter(item => item.type !== 'task_graph' || item.turnId !== paused.turn.id
    || item.sessionId === paused.turn.sessionId && item.taskId === paused.rootTaskId) : items
}

export function useSupervisorRootTargets(input: Input) {
  const ordinary = useCurrentRootTargets(input)
  const { target, task } = usePausedRoot(input)
  const paused = task ? target : null
  const planItems = useMemo(() => pausedObjectivePlanItems(input.items, paused), [input.items, paused])
  if (!target || !task) return { ...ordinary, paused: null, planItems }
  return {
    paused: target, planItems,
    turns: [...input.turns.filter(row => row.id !== target.turn.id), target.turn],
    tasks: [...input.tasks.filter(row => row.id !== target.rootTaskId), task],
    turnId: target.turn.id, selection: 'task:' + target.rootTaskId,
  }
}

function usePausedRoot(input: Input) {
  const { controlStatus, enabled, lifecycleRevision, projection, refreshTurns, sessionId, tasks, turns } = input
  const projected = useMemo(() => readPausedObjectiveRoot(sessionId, projection, controlStatus, turns),
    [controlStatus, projection, sessionId, turns])
  const refreshedPause = useRef(false)
  useEffect(() => {
    if (controlStatus !== 'paused') {
      refreshedPause.current = false
    } else if (projection && !projected && !refreshedPause.current) {
      // The separate Session status can settle before the retained turns response sees Pause.
      refreshedPause.current = true
      refreshTurns()
    }
  }, [controlStatus, projected, projection, refreshTurns])
  const target = enabled ? projected : null
  const turnId = target?.turn.id, rootTaskId = target?.rootTaskId, rootUpdatedAt = target?.rootUpdatedAt
  const scope = useMemo(() => turnId && rootTaskId && rootUpdatedAt ? { sessionId, turnId, rootTaskId, rootUpdatedAt } : null,
    [sessionId, turnId, rootTaskId, rootUpdatedAt])
  const listed = scope ? tasks.filter(row => row.id === scope.rootTaskId || row.turnId === scope.turnId
    && (row.parentTaskId === null || row.id === row.rootTaskId)) : []
  const visible = scope ? parsePausedRootTaskResponse(scope, { tasks: listed }) : null
  const shouldRead = shouldReadPausedRootTask(scope, listed, visible)
  const requestKey = target && shouldRead
    ? JSON.stringify([currentRootWaitTargetRequestKey(target, lifecycleRevision), target.rootUpdatedAt])
    : null
  const fence = useRef(createCurrentRootWaitReadFence())
  const [lease, setLease] = useState<CurrentRootWaitReadLease | null>(null)
  const [result, setResult] = useState<{ lease: CurrentRootWaitReadLease; task: ChildWorkerTask | null } | null>(null)

  useLayoutEffect(() => {
    const current = fence.current.activate(requestKey)
    setLease(current)
    setResult(null)
    return () => fence.current.revoke(current)
  }, [requestKey])

  useEffect(() => {
    if (!scope || !lease || lease.key !== requestKey || !fence.current.isCurrent(lease)) return
    const controller = new AbortController()
    void fetchPausedObjectiveRootTask(scope, controller.signal).then(task => {
      if (!controller.signal.aborted && fence.current.isCurrent(lease)) setResult({ lease, task })
    }).catch(() => undefined)
    return () => controller.abort()
  }, [lease, requestKey, scope])

  const readTask = result && lease && result.lease === lease && lease.key === requestKey
    && fence.current.isCurrent(lease) ? result.task : null
  return { target, task: requestKey ? readTask : visible }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function safeId(value: unknown, max = 256): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max
    && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)
}

function safeRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647
}

function displayGoal(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 && value.trim() === value
}

function canonicalTime(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
}
