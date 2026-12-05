import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'

import type { ChildWorkerTask } from './ChildWorkerAttachView'
import { resolveSupervisorSelection } from './current-root-wait-selection'
import { projectSupervisorTree, type SupervisorTreeLabels, type SupervisorTurnSummary } from './task-tree-projection'
import type { TimelineItem } from './timeline-reducer'

export type WaitTargetOpenResult = 'selected' | 'unavailable' | 'stale'
type WaitTargetParent = Pick<ChildWorkerTask, 'id' | 'sessionId' | 'turnId' | 'rootTaskId'>
type WaitTargetReadLease = Readonly<{ generation: number; key: string }>

export function createWaitTargetReadFence() {
  let generation = 0
  return {
    begin(key: string): WaitTargetReadLease { generation += 1; return { generation, key } },
    isCurrent(lease: WaitTargetReadLease): boolean { return generation === lease.generation },
    cancel(): void { generation += 1 },
  }
}

export function parseWaitTargetTaskResponse(
  sessionId: string,
  parent: WaitTargetParent,
  targetId: string,
  allowedTargetIds: readonly string[],
  value: unknown,
): ChildWorkerTask | null {
  if (!validLineage(sessionId, parent) || !safeId(targetId) || !validTargetIds(allowedTargetIds)
    || allowedTargetIds.filter(id => id === targetId).length !== 1 || !record(value) || !Array.isArray(value.tasks)
    || value.tasks.length !== 1 || !record(value.tasks[0])) return null
  const row = value.tasks[0]
  if (row.id !== targetId || !matchesLineage(row, sessionId, parent) || !safeLabel(row.role) || !safeLabel(row.taskType)
    || !safeStatus(row.status) || typeof row.goal !== 'string' || row.goal.length > 4096 || typeof row.hasResult !== 'boolean'
    || !canonicalTime(row.createdAt) || !canonicalTime(row.updatedAt) || !validAttempt(row.attemptCount)
    || row.failureReason !== null && typeof row.failureReason !== 'string') return null
  const artifactRef = parseArtifactRef(row.artifactRef)
  if (Object.hasOwn(row, 'artifactRef') && !artifactRef) return null
  return {
    id: targetId, sessionId, turnId: parent.turnId, rootTaskId: parent.rootTaskId, parentTaskId: parent.id,
    role: row.role, taskType: row.taskType, status: row.status, goal: row.goal, hasResult: row.hasResult,
    attemptCount: row.attemptCount as number | null, failureReason: row.failureReason as string | null,
    createdAt: row.createdAt, updatedAt: row.updatedAt, ...(artifactRef ? { artifactRef } : {}),
  }
}

export async function readWaitTargetTask(
  sessionId: string,
  parent: WaitTargetParent,
  targetId: string,
  allowedTargetIds: readonly string[],
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<ChildWorkerTask | null> {
  if (!validLineage(sessionId, parent) || !safeId(targetId) || !validTargetIds(allowedTargetIds)
    || allowedTargetIds.filter(id => id === targetId).length !== 1) return null
  const response = await fetcher(`/api/agent/sessions/${encodeURIComponent(sessionId)}/tasks?taskId=${encodeURIComponent(targetId)}`, {
    method: 'GET', credentials: 'same-origin', cache: 'no-store', signal, headers: { accept: 'application/json' },
  })
  if (!response.ok) return null
  const body: unknown = await response.json().catch(() => null)
  return parseWaitTargetTaskResponse(sessionId, parent, targetId, allowedTargetIds, body)
}

export function findWaitTargetTask(
  sessionId: string,
  parent: WaitTargetParent,
  targetId: string,
  allowedTargetIds: readonly string[],
  tasks: readonly ChildWorkerTask[],
): { readonly kind: 'missing' } | { readonly kind: 'invalid' } | { readonly kind: 'ready'; readonly task: ChildWorkerTask } {
  if (!validLineage(sessionId, parent) || !safeId(targetId) || !validTargetIds(allowedTargetIds)
    || allowedTargetIds.filter(id => id === targetId).length !== 1) return { kind: 'invalid' }
  const matches = tasks.filter(task => task.id === targetId)
  if (!matches.length) return { kind: 'missing' }
  return matches.length === 1 && matchesLineage(matches[0], sessionId, parent)
    ? { kind: 'ready', task: matches[0] } : { kind: 'invalid' }
}

export function mergeWaitTargetTask(tasks: readonly ChildWorkerTask[], task: ChildWorkerTask): ChildWorkerTask[] | null {
  const matches = tasks.filter(candidate => candidate.id === task.id)
  if (matches.length > 1 || matches.some(candidate => !sameLineage(candidate, task))) return null
  return matches.length === 1 ? [...tasks] : [...tasks, task]
}

export function shouldRetainManualWaitTarget(task: ChildWorkerTask, selectedTaskId?: string): boolean {
  return selectedTaskId === `task:${task.id}`
}

export function useAgentWaitTargetNavigation(input: {
  readonly sessionId: string
  readonly lifecycleRevision: number
  readonly selectedTaskId?: string
  readonly tasks: readonly ChildWorkerTask[]
  readonly turns: readonly SupervisorTurnSummary[]
  readonly rootSelection: string | null
  readonly items: readonly TimelineItem[]
  readonly labels: SupervisorTreeLabels
  readonly onSelectNode: (id: string) => void
  readonly onReturnToCurrent: () => void
}) {
  const [targetTask, setTargetTask] = useState<ChildWorkerTask | null>(null)
  const fence = useRef(createWaitTargetReadFence())
  const controller = useRef<AbortController | null>(null)
  const latest = useRef(input)
  const tasks = useMemo(() => targetTask ? mergeWaitTargetTask(input.tasks, targetTask) ?? input.tasks : input.tasks,
    [input.tasks, targetTask])
  const nodes = useMemo(() => projectSupervisorTree({ turns: input.turns, items: input.items, tasks,
    expectedSessionId: input.sessionId, labels: input.labels }),
  [input.items, input.labels.step, input.labels.task, input.labels.tool, input.sessionId, tasks, input.turns])
  const selection = resolveSupervisorSelection(input.selectedTaskId, input.rootSelection, nodes, tasks, input.turns, input.items)
  const lifecycleKey = JSON.stringify([input.sessionId, input.lifecycleRevision])
  const selectionKey = JSON.stringify([lifecycleKey, input.selectedTaskId ?? null, parentKey(selection.selectedWorker)])
  const latestParent = useRef(selection.selectedWorker)
  const previousLifecycle = useRef(lifecycleKey)
  const previousSelection = useRef(selectionKey)
  const waitScope = useRef<{ parentKey: string; stateKey: string } | null>(null)
  const cancelPending = useCallback(() => {
    fence.current.cancel()
    controller.current?.abort()
    controller.current = null
  }, [])
  useLayoutEffect(() => { latest.current = input; latestParent.current = selection.selectedWorker })
  useLayoutEffect(() => () => cancelPending(), [cancelPending])
  useLayoutEffect(() => {
    if (previousLifecycle.current !== lifecycleKey) {
      previousLifecycle.current = lifecycleKey
      cancelPending()
      setTargetTask(null)
      waitScope.current = null
    }
    if (previousSelection.current !== selectionKey) {
      previousSelection.current = selectionKey
      cancelPending()
    }
  }, [cancelPending, lifecycleKey, selectionKey])

  const observeWaitScope = useCallback((parent: ChildWorkerTask, targetIds: readonly string[], stateKey: string) => {
    const next = { parentKey: parentKey(parent), stateKey: JSON.stringify([input.sessionId, input.lifecycleRevision, stateKey, targetIds]) }
    const prior = waitScope.current
    waitScope.current = next
    if (prior && (prior.parentKey !== next.parentKey || prior.stateKey !== next.stateKey)) {
      cancelPending()
      if (prior.parentKey === next.parentKey && targetTask && !targetIds.includes(targetTask.id)
        && !shouldRetainManualWaitTarget(targetTask, latest.current.selectedTaskId)) setTargetTask(null)
    }
  }, [cancelPending, input.lifecycleRevision, input.sessionId, targetTask])

  const openTarget = useCallback(async (parent: ChildWorkerTask, targetId: string, allowedTargetIds: readonly string[]): Promise<WaitTargetOpenResult> => {
    const current = latest.current
    if (parentKey(latestParent.current) !== parentKey(parent)) return 'stale'
    const lookupTasks = targetTask ? mergeWaitTargetTask(current.tasks, targetTask) : [...current.tasks]
    if (!lookupTasks) return 'unavailable'
    const existing = findWaitTargetTask(current.sessionId, parent, targetId, allowedTargetIds, lookupTasks)
    if (existing.kind === 'ready') { cancelPending(); current.onSelectNode(`task:${targetId}`); return 'selected' }
    if (existing.kind === 'invalid') return 'unavailable'
    cancelPending()
    const key = JSON.stringify([current.sessionId, current.lifecycleRevision, parentKey(parent), targetId, allowedTargetIds])
    const lease = fence.current.begin(key)
    const request = new AbortController()
    controller.current = request
    try {
      const task = await readWaitTargetTask(current.sessionId, parent, targetId, allowedTargetIds, request.signal)
      if (!fence.current.isCurrent(lease)) return 'stale'
      if (!task) return 'unavailable'
      const now = latest.current
      if (now.sessionId !== current.sessionId || now.lifecycleRevision !== current.lifecycleRevision
        || parentKey(latestParent.current) !== parentKey(parent)) return 'stale'
      const merged = mergeWaitTargetTask(now.tasks, task)
      if (!merged) return 'unavailable'
      controller.current = null
      setTargetTask(task)
      now.onSelectNode(`task:${targetId}`)
      return 'selected'
    } catch {
      return fence.current.isCurrent(lease) ? 'unavailable' : 'stale'
    } finally {
      if (controller.current === request) controller.current = null
    }
  }, [cancelPending, targetTask])

  const selectNode = useCallback((id: string) => {
    cancelPending()
    if (!targetTask || !shouldRetainManualWaitTarget(targetTask, id)) setTargetTask(null)
    latest.current.onSelectNode(id)
  }, [cancelPending, targetTask])
  const returnToCurrent = useCallback(() => {
    cancelPending()
    setTargetTask(null)
    latest.current.onReturnToCurrent()
  }, [cancelPending])
  return { tasks, nodes, selection, openTarget, observeWaitScope, cancelPending, selectNode, returnToCurrent }
}

function validLineage(sessionId: string, parent: WaitTargetParent): boolean {
  return safeId(sessionId) && parent.sessionId === sessionId && safeId(parent.id) && safeId(parent.turnId)
    && safeId(parent.rootTaskId)
}

function matchesLineage(value: unknown, sessionId: string, parent: WaitTargetParent): boolean {
  if (!record(value)) return false
  return value.sessionId === sessionId && value.turnId === parent.turnId
    && value.rootTaskId === parent.rootTaskId && value.parentTaskId === parent.id
}

function sameLineage(left: ChildWorkerTask, right: ChildWorkerTask): boolean {
  return left.sessionId === right.sessionId && left.turnId === right.turnId && left.rootTaskId === right.rootTaskId
    && left.parentTaskId === right.parentTaskId
}

function parentKey(parent: WaitTargetParent | null): string { return parent ? JSON.stringify([parent.id, parent.sessionId, parent.turnId, parent.rootTaskId]) : '' }

function validTargetIds(value: readonly string[]): boolean { return value.length > 0 && value.length <= 8 && value.every(safeId) && new Set(value).size === value.length }

function safeId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value
    && !/[\u0000-\u001f\u007f]/.test(value)
}

function safeLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    && /^[A-Za-z][A-Za-z0-9 _/-]*$/.test(value)
}

function safeStatus(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value)
}

function validAttempt(value: unknown): boolean {
  return value === null || typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function canonicalTime(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value
}

function parseArtifactRef(value: unknown): ChildWorkerTask['artifactRef'] | null {
  if (!record(value)) return null
  const ref = value
  if (!safeId(ref.artifactId) || typeof ref.version !== 'number' || !Number.isSafeInteger(ref.version) || ref.version < 1
    || typeof ref.contentHash !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(ref.contentHash)
    || typeof ref.sourceDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(ref.sourceDigest)) return null
  return { artifactId: ref.artifactId, version: ref.version, contentHash: ref.contentHash, sourceDigest: ref.sourceDigest }
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
