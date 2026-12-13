import { flattenTaskTree } from './TaskTreePanel'
import type { ChildWorkerTask } from './ChildWorkerAttachView'
import type { SupervisorTaskSummary, SupervisorTurnSummary } from './task-tree-projection'
import type { TimelineItem } from './timeline-reducer'
import type { TaskTreeNode } from './types'

const MAX_TURN_REVISION = 2_147_483_647
const ACTIVE_TURN_STATUSES = new Set(['queued', 'in_progress', 'waiting_for_dependency', 'waiting_for_approval', 'waiting_for_user'])
const TERMINAL_TURN_STATUSES = new Set(['completed', 'failed', 'interrupted', 'cancelled'])

export interface CurrentRootWaitSelectionWatermark {
  latestTurnId: string | null | undefined
  latestCreatedAt: number
  latestRevision: number
  latestStatus: string | null
  rootTask: { id: string; updatedAt: number; status: string } | null
  rootTaskConflictAt: number | null
}

export function createCurrentRootWaitSelectionWatermark(): CurrentRootWaitSelectionWatermark {
  return {
    latestTurnId: undefined, latestCreatedAt: -1, latestRevision: -1, latestStatus: null,
    rootTask: null, rootTaskConflictAt: null,
  }
}

export function deriveCurrentRootWaitSelection(input: {
  readonly sessionId: string
  readonly projection: unknown
  readonly turns: readonly SupervisorTurnSummary[]
  readonly tasks: readonly SupervisorTaskSummary[]
  readonly tree: readonly TaskTreeNode[]
  readonly watermark: CurrentRootWaitSelectionWatermark
}): { readonly nodeId: string | null; readonly watermark: CurrentRootWaitSelectionWatermark } {
  const watermark = copyWatermark(input.watermark)
  const nodeId = currentRootWaitSelectionId({ ...input, watermark })
  return { nodeId, watermark }
}

function currentRootWaitSelectionId(input: {
  readonly sessionId: string
  readonly projection: unknown
  readonly turns: readonly SupervisorTurnSummary[]
  readonly tasks: readonly SupervisorTaskSummary[]
  readonly tree: readonly TaskTreeNode[]
  readonly watermark: CurrentRootWaitSelectionWatermark
}): string | null {
  const { sessionId, projection, turns, tasks, tree, watermark } = input
  const rootTurn = rootWaitTurn(sessionId, projection, turns, watermark)
  if (!rootTurn) return null
  const scopedTasks = tasks.filter(task => task.turnId === rootTurn.id)
  if (scopedTasks.some(task => task.sessionId !== sessionId)) return null
  const roots = scopedTasks.filter(task => task.parentTaskId === null || task.id === task.rootTaskId)
  if (roots.length !== 1) return null
  const root = roots[0]
  if (!root || !safeId(root.id) || root.id !== root.rootTaskId || root.parentTaskId !== null
    || root.sessionId !== sessionId || root.turnId !== rootTurn.id || root.role !== 'orchestrator'
    || root.taskType !== 'root' || typeof root.hasResult !== 'boolean' || !observeRootTask(root, watermark) || root.status !== 'waiting') return null
  const nodeId = `task:${root.id}`
  return flattenTaskTree(tree).some(node => node.kind === 'task' && node.id === nodeId) ? nodeId : null
}

function copyWatermark(value: CurrentRootWaitSelectionWatermark): CurrentRootWaitSelectionWatermark {
  return { ...value, rootTask: value.rootTask ? { ...value.rootTask } : null }
}

export function resolveSupervisorSelection(
  manualSelectedId: string | undefined,
  restoredRootWaitId: string | null,
  tree: readonly TaskTreeNode[],
  tasks: readonly ChildWorkerTask[],
  turns: readonly SupervisorTurnSummary[],
  items: readonly TimelineItem[],
) {
  const displaySelectedId = manualSelectedId ?? restoredRootWaitId ?? undefined
  const selectedNode = flattenTaskTree(tree).find(node => node.id === displaySelectedId)
  const selectedWorker = selectedWorkerForNode(selectedNode, tasks)
  const selectedTurn = selectedNode?.kind === 'turn' && selectedNode.id.startsWith('turn:')
    ? turns.find(turn => `turn:${turn.id}` === selectedNode.id) ?? null
    : null
  const selectedItem = selectedNode?.itemId ? items.find(item => item.id === selectedNode.itemId) : undefined
  return {
    manualSelectedId,
    manualSelectedNode: manualSelectedId ? selectedNode : undefined,
    displaySelectedId,
    selectedNode,
    selectedWorker,
    selectedTurn,
    selectedItem,
  }
}

export function selectedWorkerForNode(selectedNode: TaskTreeNode | undefined, tasks: readonly ChildWorkerTask[]): ChildWorkerTask | null {
  return selectedNode?.kind === 'task' ? tasks.find(task => `task:${task.id}` === selectedNode.id) ?? null : null
}

function rootWaitTurn(sessionId: string, value: unknown, turns: readonly SupervisorTurnSummary[], watermark: CurrentRootWaitSelectionWatermark) {
  if (!safeId(sessionId) || !isRecord(value)) return null
  if (value.activeTurnId === null && value.activeTurn === null) {
    observeTerminalTurn(sessionId, turns, watermark)
    return null
  }
  if (!safeId(value.activeTurnId) || !isRecord(value.activeTurn)) return null
  const id = value.activeTurnId
  const active = value.activeTurn
  const listed = turns.filter(turn => turn.id === id)
  if (listed.length !== 1) return null
  const row = listed[0]
  const createdAt = row ? parseCanonicalTime(row.createdAt) : null
  if (!row || createdAt === null || row.sessionId !== sessionId || active.id !== id || typeof active.status !== 'string'
    || typeof active.revision !== 'number'
    || active.sessionId !== undefined && active.sessionId !== sessionId || active.status !== row.status
    || active.revision !== row.revision || !ACTIVE_TURN_STATUSES.has(row.status) || !safeRevision(active.revision)) return null
  const activeRows = turns.filter(turn => turn.sessionId === sessionId && ACTIVE_TURN_STATUSES.has(turn.status))
  if (activeRows.length > 1 || activeRows.some(turn => turn.id !== id)) return null
  if (!observeActiveTurn(id, createdAt, active.revision, active.status, watermark)) return null
  return active.status === 'waiting_for_dependency' ? { id } : null
}

function observeTerminalTurn(sessionId: string, turns: readonly SupervisorTurnSummary[], watermark: CurrentRootWaitSelectionWatermark): void {
  if (!watermark.latestTurnId) return
  const matches = turns.filter(turn => turn.id === watermark.latestTurnId)
  const turn = matches[0]
  if (matches.length !== 1 || !turn || turn.sessionId !== sessionId
    || parseCanonicalTime(turn.createdAt) !== watermark.latestCreatedAt
    || !TERMINAL_TURN_STATUSES.has(turn.status) || !safeRevision(turn.revision)
    || turn.revision < watermark.latestRevision) return
  if (turn.revision === watermark.latestRevision && watermark.latestStatus !== turn.status) {
    watermark.latestStatus = '__terminal_conflict__'
    watermark.rootTask = null
    watermark.rootTaskConflictAt = null
    return
  }
  watermark.latestRevision = turn.revision
  watermark.latestStatus = turn.status
  watermark.rootTask = null
  watermark.rootTaskConflictAt = null
}

function observeActiveTurn(id: string, createdAt: number, revision: number, status: string, watermark: CurrentRootWaitSelectionWatermark): boolean {
  if (watermark.latestTurnId === id) {
    if (createdAt !== watermark.latestCreatedAt || revision < watermark.latestRevision) return false
    if (revision === watermark.latestRevision && watermark.latestStatus !== null && status !== watermark.latestStatus) {
      watermark.latestStatus = '__conflicted__'
      watermark.rootTask = null
      watermark.rootTaskConflictAt = null
      return false
    }
    if (revision === watermark.latestRevision && watermark.latestStatus?.startsWith('__')) return false
    if (revision > watermark.latestRevision) {
      watermark.rootTask = null
      watermark.rootTaskConflictAt = null
    }
    watermark.latestRevision = revision
    watermark.latestStatus = status
    return true
  }
  if (createdAt <= watermark.latestCreatedAt) {
    if (createdAt === watermark.latestCreatedAt) {
      watermark.latestTurnId = null
      watermark.latestRevision = -1
      watermark.latestStatus = '__ambiguous__'
      watermark.rootTask = null
      watermark.rootTaskConflictAt = null
    }
    return false
  }
  watermark.latestTurnId = id
  watermark.latestCreatedAt = createdAt
  watermark.latestRevision = revision
  watermark.latestStatus = status
  watermark.rootTask = null
  watermark.rootTaskConflictAt = null
  return true
}

function observeRootTask(root: SupervisorTaskSummary, watermark: CurrentRootWaitSelectionWatermark): boolean {
  const updatedAt = typeof root.updatedAt === 'string' ? parseCanonicalTime(root.updatedAt) : null
  if (updatedAt === null || watermark.rootTaskConflictAt !== null && updatedAt <= watermark.rootTaskConflictAt) return false
  const previous = watermark.rootTask
  if (previous && updatedAt < previous.updatedAt) return false
  if (previous && updatedAt === previous.updatedAt && (root.id !== previous.id || root.status !== previous.status)) {
    watermark.rootTaskConflictAt = updatedAt
    watermark.rootTask = null
    return false
  }
  if (previous && previous.id !== root.id) {
    watermark.rootTaskConflictAt = updatedAt
    watermark.rootTask = null
    return false
  }
  if (watermark.rootTaskConflictAt !== null && updatedAt > watermark.rootTaskConflictAt) watermark.rootTaskConflictAt = null
  watermark.rootTask = { id: root.id, updatedAt, status: root.status }
  return true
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
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_TURN_REVISION
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
