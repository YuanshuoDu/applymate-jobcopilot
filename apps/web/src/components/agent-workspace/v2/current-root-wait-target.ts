import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import type { ChildWorkerTask } from './ChildWorkerAttachView'
import { projectSupervisorTree, type SupervisorTaskSummary, type SupervisorTreeLabels, type SupervisorTurnSummary } from './task-tree-projection'
import { createCurrentRootWaitSelectionWatermark, deriveCurrentRootWaitSelection } from './current-root-wait-selection'
import type { TimelineItem } from './timeline-reducer'
import type { TaskTreeNode } from './types'

export interface CurrentRootWaitTarget {
  readonly turn: SupervisorTurnSummary
  readonly rootTaskId: string
}

export type CurrentRootWaitTargetProjection =
  | { readonly kind: 'absent' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'ready'; readonly target: CurrentRootWaitTarget }

export interface CurrentRootWaitRows {
  readonly turns: readonly SupervisorTurnSummary[]
  readonly tasks: readonly ChildWorkerTask[]
}

export interface CurrentRootWaitRowViews {
  readonly selection: CurrentRootWaitRows
  readonly display: CurrentRootWaitRows
}

export interface CurrentRootWaitReadLease {
  readonly key: string
  readonly generation: number
}

export function createCurrentRootWaitReadFence() {
  let generation = 0
  return {
    activate(key: string | null): CurrentRootWaitReadLease | null {
      generation += 1
      return key ? { key, generation } : null
    },
    isCurrent(lease: CurrentRootWaitReadLease): boolean { return lease.generation === generation },
    revoke(lease: CurrentRootWaitReadLease | null): void {
      if (lease && lease.generation === generation) generation += 1
    },
  }
}

export function readCurrentRootWaitTarget(
  sessionId: string,
  projection: unknown,
  turns: readonly SupervisorTurnSummary[],
): CurrentRootWaitTargetProjection {
  if (!isRecord(projection) || !Object.hasOwn(projection, 'currentRootWaitTarget')) return { kind: 'absent' }
  const raw = projection.currentRootWaitTarget
  if (!isRecord(raw) || !safeId(raw.rootTaskId) || !isRecord(raw.turn) || !isRecord(projection.activeTurn)) return { kind: 'invalid' }
  const turn = parseTargetTurn(raw.turn, sessionId)
  const active = projection.activeTurn
  const listed = turns.filter(candidate => candidate.id === turn?.id)
  if (!turn || projection.activeTurnId !== turn.id || active.id !== turn.id || active.status !== turn.status
    || active.revision !== turn.revision || active.sessionId !== undefined && active.sessionId !== sessionId
    || listed.length > 1 || listed.some(candidate => !sameTurnIdentity(candidate, turn))) return { kind: 'invalid' }
  return { kind: 'ready', target: { turn, rootTaskId: raw.rootTaskId } }
}

export function parseCurrentRootWaitTaskResponse(
  target: CurrentRootWaitTarget,
  value: unknown,
): ChildWorkerTask | null {
  const tasks = isRecord(value) && Array.isArray(value.tasks) ? value.tasks : null
  const row = tasks?.length === 1 && isRecord(tasks[0]) ? tasks[0] : null
  if (!row || row.id !== target.rootTaskId || row.sessionId !== target.turn.sessionId || row.turnId !== target.turn.id
    || row.rootTaskId !== target.rootTaskId || row.parentTaskId !== null || row.role !== 'orchestrator' || row.taskType !== 'root'
    || row.status !== 'waiting' || typeof row.hasResult !== 'boolean' || typeof row.goal !== 'string'
    || parseCanonicalTime(row.updatedAt) === null) return null
  return row as unknown as ChildWorkerTask
}

export function mergeCurrentRootWaitRows(
  target: CurrentRootWaitTarget,
  rootTask: ChildWorkerTask,
  turns: readonly SupervisorTurnSummary[],
  tasks: readonly ChildWorkerTask[],
): CurrentRootWaitRows | null {
  const turnMatches = turns.filter(turn => turn.id === target.turn.id)
  const taskMatches = tasks.filter(task => task.id === target.rootTaskId)
  if (turnMatches.length > 1 || turnMatches.some(turn => !sameTurnLineage(turn, target.turn))
    || taskMatches.length > 1 || taskMatches.some(task => !sameRootIdentity(task, rootTask))) return null
  return {
    turns: [...turns.filter(turn => turn.id !== target.turn.id), target.turn],
    tasks: [...tasks.filter(task => task.id !== target.rootTaskId), rootTask],
  }
}

export function replaceCurrentRootWaitRows(
  target: CurrentRootWaitTarget,
  rootTask: ChildWorkerTask,
  turns: readonly SupervisorTurnSummary[],
  tasks: readonly ChildWorkerTask[],
): CurrentRootWaitRows {
  return {
    turns: [...turns.filter(turn => turn.id !== target.turn.id), target.turn],
    tasks: [...tasks.filter(task => task.id !== target.rootTaskId), rootTask],
  }
}

export function currentRootWaitRowViews(
  target: CurrentRootWaitTarget,
  rootTask: ChildWorkerTask,
  pageTurns: readonly SupervisorTurnSummary[],
  pageTasks: readonly ChildWorkerTask[],
  displayTurns: readonly SupervisorTurnSummary[],
  displayTasks: readonly ChildWorkerTask[],
): CurrentRootWaitRowViews | null {
  const selection = mergeCurrentRootWaitRows(target, rootTask, pageTurns, pageTasks)
  return selection ? { selection, display: replaceCurrentRootWaitRows(target, rootTask, displayTurns, displayTasks) } : null
}

export function currentRootWaitTaskLookupUrl(sessionId: string, rootTaskId: string): string {
  return `/api/agent/sessions/${encodeURIComponent(sessionId)}/tasks?taskId=${encodeURIComponent(rootTaskId)}`
}

export function currentRootWaitTargetRequestKey(target: CurrentRootWaitTarget, lifecycleRevision: number): string {
  const turn = target.turn
  return JSON.stringify([turn.sessionId, turn.id, turn.source, turn.goal, turn.status, turn.revision,
    turn.activeStepId, turn.finalItemId, turn.createdAt, turn.updatedAt, turn.completedAt, target.rootTaskId, lifecycleRevision])
}

export function useCurrentRootWaitTarget(input: {
  readonly sessionId: string
  readonly projection: unknown
  readonly pageTurns: readonly SupervisorTurnSummary[]
  readonly pageTasks: readonly ChildWorkerTask[]
  readonly turns: readonly SupervisorTurnSummary[]
  readonly tasks: readonly ChildWorkerTask[]
  readonly items: readonly TimelineItem[]
  readonly labels: SupervisorTreeLabels
  readonly lifecycleRevision: number
  readonly enabled: boolean
}): { readonly turns: readonly SupervisorTurnSummary[];
  readonly tasks: readonly ChildWorkerTask[]; readonly nodes: readonly TaskTreeNode[]; readonly selection: string | null } {
  const parsed = useMemo(() => readCurrentRootWaitTarget(input.sessionId, input.projection, input.pageTurns),
    [input.projection, input.sessionId, input.pageTurns])
  const target = parsed.kind === 'ready' ? parsed.target : null
  const requestKey = target ? currentRootWaitTargetRequestKey(target, input.lifecycleRevision) : null
  const url = target ? currentRootWaitTaskLookupUrl(input.sessionId, target.rootTaskId) : null
  const fence = useRef(createCurrentRootWaitReadFence())
  const [lease, setLease] = useState<CurrentRootWaitReadLease | null>(null)
  const [read, setRead] = useState<{ readonly lease: CurrentRootWaitReadLease; readonly task: ChildWorkerTask | null } | null>(null)

  useLayoutEffect(() => {
    const active = fence.current.activate(input.enabled ? requestKey : null)
    setLease(active)
    setRead(null)
    return () => fence.current.revoke(active)
  }, [input.enabled, requestKey])

  useEffect(() => {
    if (!input.enabled || !target || !requestKey || !url || !lease || lease.key !== requestKey) return
    const controller = new AbortController()
    let current = true
    setRead({ lease, task: null })
    void fetch(url, { signal: controller.signal, cache: 'no-store' }).then(async response => {
      const body: unknown = await response.json().catch(() => null)
      if (!current || !fence.current.isCurrent(lease)) return
      setRead({ lease, task: response.ok ? parseCurrentRootWaitTaskResponse(target, body) : null })
    }).catch(() => { if (current && fence.current.isCurrent(lease)) setRead({ lease, task: null }) })
    return () => { current = false; controller.abort() }
  }, [input.enabled, lease, requestKey, target, url])

  const task = input.enabled && lease && lease.key === requestKey && read?.lease.generation === lease.generation
    && fence.current.isCurrent(lease) ? read.task : null
  const rows = parsed.kind === 'ready' && target && task
    ? currentRootWaitRowViews(target, task, input.pageTurns, input.pageTasks, input.turns, input.tasks) : null
  const displayRows = rows?.display ?? null
  const turns = displayRows?.turns ?? input.turns, tasks = displayRows?.tasks ?? input.tasks
  const nodes = useMemo(() => projectSupervisorTree({ turns, items: input.items, tasks, expectedSessionId: input.sessionId, labels: input.labels }),
    [input.items, input.labels.step, input.labels.task, input.labels.tool, input.sessionId, tasks, turns])
  const suppressFallback = parsed.kind === 'invalid' || parsed.kind === 'ready' && rows === null
  const watermark = useRef(createCurrentRootWaitSelectionWatermark())
  const selectionTurns = rows?.selection.turns ?? input.pageTurns, selectionTasks = rows?.selection.tasks ?? input.pageTasks
  const selection = useMemo(() => input.enabled && !suppressFallback ? deriveCurrentRootWaitSelection({ sessionId: input.sessionId,
    projection: input.projection, turns: selectionTurns, tasks: selectionTasks, tree: nodes, watermark: watermark.current }) : null,
  [input.enabled, input.projection, input.sessionId, nodes, selectionTurns, selectionTasks, suppressFallback])
  useEffect(() => { if (selection) watermark.current = selection.watermark }, [selection])
  return { turns, tasks, nodes, selection: selection?.nodeId ?? null }
}

function parseTargetTurn(value: Record<string, unknown>, sessionId: string): SupervisorTurnSummary | null {
  if (!safeId(sessionId) || !safeId(value.id) || value.sessionId !== sessionId || !safeId(value.source)
    || typeof value.goal !== 'string' || value.status !== 'waiting_for_dependency' || !safeRevision(value.revision)
    || value.activeStepId !== null && !safeId(value.activeStepId) || value.finalItemId !== null && !safeId(value.finalItemId)
    || parseCanonicalTime(value.createdAt) === null || parseCanonicalTime(value.updatedAt) === null || value.completedAt !== null) return null
  return value as unknown as SupervisorTurnSummary
}

function sameTurnIdentity(left: SupervisorTurnSummary, right: SupervisorTurnSummary): boolean {
  return left.sessionId === right.sessionId && left.status === right.status && left.revision === right.revision
    && left.createdAt === right.createdAt
}

function sameTurnLineage(left: SupervisorTurnSummary, right: SupervisorTurnSummary): boolean {
  return left.sessionId === right.sessionId && left.createdAt === right.createdAt && left.source === right.source
}

function sameRootIdentity(left: SupervisorTaskSummary, right: SupervisorTaskSummary): boolean {
  return left.sessionId === right.sessionId && left.turnId === right.turnId && left.rootTaskId === right.rootTaskId
    && left.parentTaskId === right.parentTaskId && left.role === right.role && left.taskType === right.taskType
}

function parseCanonicalTime(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value ? timestamp : null
}

function safeId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value && value.length <= 256
    && !/[\u0000-\u001f\u007f]/.test(value)
}

function safeRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
