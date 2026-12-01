import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import type { ChildWorkerTask } from './ChildWorkerAttachView'
import { createCurrentRootWaitSelectionWatermark, deriveCurrentRootWaitSelection, type CurrentRootWaitSelectionWatermark } from './current-root-wait-selection'
import { createCurrentRootWaitReadFence, currentRootWaitTaskLookupUrl, useCurrentRootWaitTarget, type CurrentRootWaitReadLease, type CurrentRootWaitRows } from './current-root-wait-target'
import type { SupervisorTurnSummary } from './task-tree-projection'
import type { TimelineItem } from './timeline-reducer'
import type { SupervisorTreeLabels } from './task-tree-projection'

export interface CurrentRunningRootTarget {
  readonly turn: SupervisorTurnSummary
  readonly rootTaskId: string
}

export type CurrentRunningRootProjection =
  | { readonly kind: 'absent' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'ready'; readonly target: CurrentRunningRootTarget }

type RunningRootLookup = { readonly kind: 'missing' } | { readonly kind: 'invalid' }
  | { readonly kind: 'ready'; readonly task: ChildWorkerTask }

export function readCurrentRunningRootTarget(
  sessionId: string,
  projection: unknown,
  pageTurns: readonly SupervisorTurnSummary[],
): CurrentRunningRootProjection {
  if (!isRecord(projection) || !Object.hasOwn(projection, 'currentRunningRootTarget')) return { kind: 'absent' }
  if (Object.hasOwn(projection, 'currentRootWaitTarget')) return { kind: 'invalid' }
  const raw = projection.currentRunningRootTarget
  if (!isRecord(raw) || !safeId(raw.rootTaskId, 128) || !isRecord(raw.turn) || !isRecord(projection.activeTurn)) return { kind: 'invalid' }
  const turn = parseRunningTurn(raw.turn, sessionId)
  const active = projection.activeTurn
  if (!turn || projection.activeTurnId !== turn.id || active.id !== turn.id || active.status !== 'in_progress'
    || active.revision !== turn.revision || active.sessionId !== undefined && active.sessionId !== sessionId
    || active.goal !== undefined && active.goal !== turn.goal) return { kind: 'invalid' }
  const listed = pageTurns.filter(candidate => candidate.id === turn.id)
  if (listed.length > 1 || listed.some(candidate => candidate.sessionId !== sessionId || candidate.source !== 'user'
    || candidate.createdAt !== turn.createdAt || candidate.revision > turn.revision
    || candidate.revision === turn.revision && (candidate.status !== 'in_progress' || !canonicalTime(candidate.updatedAt))
    || candidate.revision < turn.revision && (!ACTIVE_TURN_STATUSES.has(candidate.status) || candidate.completedAt !== null))) return { kind: 'invalid' }
  return { kind: 'ready', target: { turn, rootTaskId: raw.rootTaskId } }
}

export function parseCurrentRunningRootTaskResponse(
  target: CurrentRunningRootTarget,
  value: unknown,
): ChildWorkerTask | null {
  const rows = isRecord(value) && Array.isArray(value.tasks) ? value.tasks : null
  return rows?.length === 1 ? parseRunningRootTask(target, rows[0]) : null
}

export function findCurrentRunningRootTask(
  target: CurrentRunningRootTarget,
  tasks: readonly ChildWorkerTask[],
): RunningRootLookup {
  const rows = tasks.filter(task => task.id === target.rootTaskId)
  if (!rows.length) return { kind: 'missing' }
  const task = rows.length === 1 ? parseRunningRootTask(target, rows[0]) : null
  return task ? { kind: 'ready', task } : { kind: 'invalid' }
}

export function currentRunningRootRowViews(
  target: CurrentRunningRootTarget,
  task: ChildWorkerTask,
  pageTurns: readonly SupervisorTurnSummary[],
  pageTasks: readonly ChildWorkerTask[],
  displayTurns: readonly SupervisorTurnSummary[],
  displayTasks: readonly ChildWorkerTask[],
  watermark?: CurrentRootWaitSelectionWatermark,
): { readonly selection: CurrentRootWaitRows; readonly display: CurrentRootWaitRows } | null {
  const pageTask = findCurrentRunningRootTask(target, pageTasks)
  if (pageTask.kind === 'invalid' || pageTask.kind === 'ready' && pageTask.task.id !== task.id) return null
  const turnRows = displayTurns.filter(row => row.id === target.turn.id)
  const taskRows = displayTasks.filter(row => row.id === target.rootTaskId)
  if (turnRows.length > 1 || taskRows.length > 1) return null
  const turn = freshestRunningTurn(target.turn, turnRows[0])
  const root = freshestRunningRoot(target, task, taskRows[0])
  if (!turn || !root || watermark && !observeRunningRootTask(root, watermark)) return null
  return {
    selection: {
      turns: replace(pageTurns, target.turn.id, turn),
      tasks: replace(pageTasks, target.rootTaskId, root),
    },
    display: { turns: replace(displayTurns, target.turn.id, turn), tasks: replace(displayTasks, target.rootTaskId, root) },
  }
}

export function currentRunningRootTargetRequestKey(target: CurrentRunningRootTarget, lifecycleRevision: number): string {
  return JSON.stringify([target.turn.sessionId, target.turn.id, target.turn.createdAt, target.turn.revision,
    target.turn.status, target.turn.updatedAt, target.rootTaskId, lifecycleRevision])
}

export function useCurrentRunningRootSelection(input: {
  readonly sessionId: string
  readonly projection: unknown
  readonly pageTurns: readonly SupervisorTurnSummary[]
  readonly pageTasks: readonly ChildWorkerTask[]
  readonly turns: readonly SupervisorTurnSummary[]
  readonly tasks: readonly ChildWorkerTask[]
  readonly lifecycleRevision: number
  readonly enabled: boolean
}): { readonly turns: readonly SupervisorTurnSummary[]; readonly tasks: readonly ChildWorkerTask[];
  readonly selection: string | null; readonly turnId: string | null } {
  const parsed = useMemo(() => readCurrentRunningRootTarget(input.sessionId, input.projection, input.pageTurns),
    [input.pageTurns, input.projection, input.sessionId])
  const target = parsed.kind === 'ready' ? parsed.target : null
  const pageTask = target ? findCurrentRunningRootTask(target, input.pageTasks) : { kind: 'invalid' as const }
  const needsLookup = input.enabled && target !== null && pageTask.kind === 'missing'
  const requestKey = needsLookup && target ? currentRunningRootTargetRequestKey(target, input.lifecycleRevision) : null
  const url = needsLookup && target ? currentRootWaitTaskLookupUrl(input.sessionId, target.rootTaskId) : null
  const fence = useRef(createCurrentRootWaitReadFence())
  const watermark = useRef(createCurrentRootWaitSelectionWatermark())
  const [lease, setLease] = useState<CurrentRootWaitReadLease | null>(null)
  const [read, setRead] = useState<{ readonly lease: CurrentRootWaitReadLease; readonly task: ChildWorkerTask | null } | null>(null)

  useLayoutEffect(() => {
    const active = fence.current.activate(input.enabled ? requestKey : null)
    setLease(active)
    setRead(null)
    return () => fence.current.revoke(active)
  }, [input.enabled, requestKey])

  useEffect(() => {
    if (!needsLookup || !target || !requestKey || !url || !lease || lease.key !== requestKey) return
    const controller = new AbortController()
    let current = true
    void fetch(url, { method: 'GET', credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
      headers: { accept: 'application/json' } }).then(async response => {
      const body: unknown = await response.json().catch(() => null)
      if (current && fence.current.isCurrent(lease)) {
        setRead({ lease, task: response.ok ? parseCurrentRunningRootTaskResponse(target, body) : null })
      }
    }).catch(() => { if (current && fence.current.isCurrent(lease)) setRead({ lease, task: null }) })
    return () => { current = false; controller.abort() }
  }, [lease, needsLookup, requestKey, target, url])

  const fetched = Boolean(lease && lease.key === requestKey && read?.lease.generation === lease.generation
    && fence.current.isCurrent(lease)) ? read?.task ?? null : null
  const root = pageTask.kind === 'ready' ? pageTask.task : fetched
  const observed = useMemo(() => {
    if (!target) return null
    const turn = deriveCurrentRootWaitSelection({ sessionId: input.sessionId, projection: input.projection,
      turns: replace(input.pageTurns, target.turn.id, target.turn), tasks: [], tree: [], watermark: watermark.current })
    const rows = input.enabled && root
      ? currentRunningRootRowViews(target, root, input.pageTurns, input.pageTasks, input.turns, input.tasks, turn.watermark) : null
    return { rows, watermark: turn.watermark }
  }, [input.enabled, input.lifecycleRevision, input.pageTasks, input.pageTurns, input.projection, input.sessionId, input.tasks, input.turns, root, target])
  useEffect(() => { if (observed) watermark.current = observed.watermark }, [observed])
  const rows = observed?.rows ?? null
  return { turns: rows?.display.turns ?? input.turns, tasks: rows?.display.tasks ?? input.tasks,
    selection: rows ? `task:${target!.rootTaskId}` : null, turnId: rows ? target!.turn.id : null }
}

export function useCurrentRootTargets(input: Parameters<typeof useCurrentRunningRootSelection>[0] & {
  readonly items: readonly TimelineItem[]; readonly labels: SupervisorTreeLabels
}) {
  const waiting = useCurrentRootWaitTarget(input)
  const running = useCurrentRunningRootSelection(input)
  return running.turnId ? running : { ...waiting, turnId: null }
}

function parseRunningTurn(value: Record<string, unknown>, sessionId: string): SupervisorTurnSummary | null {
  if (!safeId(sessionId) || !safeId(value.id) || value.sessionId !== sessionId || value.source !== 'user'
    || typeof value.goal !== 'string' || value.goal.length < 1 || value.goal.length > 4096 || value.goal.trim() !== value.goal
    || value.status !== 'in_progress' || !safeRevision(value.revision)
    || value.activeStepId !== null && !safeId(value.activeStepId) || value.finalItemId !== null && !safeId(value.finalItemId)
    || !canonicalTime(value.createdAt) || !canonicalTime(value.updatedAt) || time(value.updatedAt) < time(value.createdAt)
    || value.completedAt !== null) return null
  return { id: value.id, sessionId, source: 'user', goal: value.goal, status: 'in_progress', revision: value.revision,
    activeStepId: value.activeStepId as string | null, finalItemId: value.finalItemId as string | null,
    createdAt: value.createdAt, updatedAt: value.updatedAt, completedAt: null }
}

function parseRunningRootTask(target: CurrentRunningRootTarget, value: unknown): ChildWorkerTask | null {
  if (!isRecord(value) || value.id !== target.rootTaskId || value.sessionId !== target.turn.sessionId || value.turnId !== target.turn.id
    || value.rootTaskId !== target.rootTaskId || value.parentTaskId !== null || value.role !== 'orchestrator'
    || value.taskType !== 'root' || value.status !== 'running' || value.hasResult !== false
    || typeof value.goal !== 'string' || !value.goal.trim() || value.goal.length > 4096 || value.goal.trim() !== value.goal
    || !canonicalTime(value.createdAt) || !canonicalTime(value.updatedAt) || time(value.updatedAt) < time(value.createdAt)) return null
  const attemptCount = value.attemptCount
  if (attemptCount !== undefined && attemptCount !== null
    && (typeof attemptCount !== 'number' || !Number.isSafeInteger(attemptCount) || attemptCount < 1)) return null
  return { id: target.rootTaskId, sessionId: target.turn.sessionId, turnId: target.turn.id, rootTaskId: target.rootTaskId,
    parentTaskId: null, role: 'orchestrator', taskType: 'root', status: 'running', goal: value.goal, hasResult: false,
    createdAt: value.createdAt, updatedAt: value.updatedAt, ...(attemptCount !== undefined ? { attemptCount } : {}) }
}

function freshestRunningTurn(target: SupervisorTurnSummary, displayed?: SupervisorTurnSummary): SupervisorTurnSummary | null {
  if (!displayed) return target
  if (displayed.id === target.id && displayed.sessionId === target.sessionId && displayed.source === 'user'
    && displayed.createdAt === target.createdAt && Number.isSafeInteger(displayed.revision) && displayed.revision < target.revision
    && ACTIVE_TURN_STATUSES.has(displayed.status) && displayed.completedAt === null && canonicalTime(displayed.updatedAt)) return target
  const row = parseRunningTurn(displayed as unknown as Record<string, unknown>, target.sessionId)
  if (!row || row.id !== target.id || row.createdAt !== target.createdAt || row.revision > target.revision) return null
  if (row.revision < target.revision) return target
  return time(row.updatedAt) > time(target.updatedAt) ? row : target
}

function freshestRunningRoot(target: CurrentRunningRootTarget, current: ChildWorkerTask, displayed?: ChildWorkerTask): ChildWorkerTask | null {
  if (!displayed) return current
  if (!sameRootIdentity(current, displayed)) return null
  const displayedTime = time(displayed.updatedAt), currentTime = time(current.updatedAt)
  if (!Number.isFinite(displayedTime) || !Number.isFinite(currentTime)) return null
  if (displayedTime < currentTime) return current
  const row = parseRunningRootTask(target, displayed)
  return row && displayedTime >= currentTime ? row : null
}

function sameRootIdentity(left: ChildWorkerTask, right: ChildWorkerTask): boolean {
  return left.id === right.id && left.sessionId === right.sessionId && left.turnId === right.turnId
    && left.rootTaskId === right.rootTaskId && right.parentTaskId === null && right.role === 'orchestrator' && right.taskType === 'root'
}

function replace<T extends { readonly id: string }>(rows: readonly T[], id: string, value: T): T[] {
  return [...rows.filter(row => row.id !== id), value]
}

function observeRunningRootTask(task: ChildWorkerTask, watermark: CurrentRootWaitSelectionWatermark): boolean {
  const updatedAt = time(task.updatedAt), previous = watermark.rootTask
  if (!Number.isFinite(updatedAt) || watermark.rootTaskConflictAt !== null && updatedAt <= watermark.rootTaskConflictAt) return false
  if (previous && updatedAt < previous.updatedAt) return false
  if (previous && updatedAt === previous.updatedAt && (task.id !== previous.id || task.status !== previous.status)) {
    watermark.rootTaskConflictAt = updatedAt; watermark.rootTask = null; return false
  }
  if (previous && previous.id !== task.id) { watermark.rootTaskConflictAt = updatedAt; watermark.rootTask = null; return false }
  if (watermark.rootTaskConflictAt !== null && updatedAt > watermark.rootTaskConflictAt) watermark.rootTaskConflictAt = null
  watermark.rootTask = { id: task.id, updatedAt, status: task.status }
  return true
}
function safeId(value: unknown, maximum = 256): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum && value.trim() === value
    && !/[\u0000-\u001f\u007f]/.test(value)
}
function safeRevision(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 }
function canonicalTime(value: unknown): value is string { return typeof value === 'string' && Number.isFinite(time(value)) }
function time(value: unknown): number {
  if (typeof value !== 'string') return Number.NaN
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value ? parsed : Number.NaN
}
const ACTIVE_TURN_STATUSES = new Set(['queued', 'in_progress', 'waiting_for_dependency', 'waiting_for_approval', 'waiting_for_user'])
function isRecord(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === 'object' && !Array.isArray(value) }
