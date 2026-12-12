import type { SupervisorTaskSummary, SupervisorTurnSummary } from './task-tree-projection'

export interface TaskTreeAttemptMetadata {
  readonly role: string
  readonly attemptCount: number
}

export const ACTIVE_TURN_STATUSES: ReadonlySet<string> = new Set(['queued', 'in_progress', 'waiting_for_dependency', 'waiting_for_approval', 'waiting_for_user'])
export const ACTIVE_TASK_STATUSES: ReadonlySet<string> = new Set(['queued', 'running', 'retrying', 'waiting', 'waiting_for_user'])
// Keep this display-only allowlist aligned with Worker role-policy.ts; unknown roles stay hidden.
const CANONICAL_TASK_ROLES: ReadonlySet<string> = new Set(['scout', 'analyst', 'prepare', 'writer', 'reviewer', 'auditor', 'executor', 'application_filler'])

/** Projects durable task metadata only when the child is bound to the exact active tree. */
export function projectTaskAttemptMetadata(
  task: SupervisorTaskSummary,
  tasks: readonly SupervisorTaskSummary[],
  turns: readonly SupervisorTurnSummary[],
  expectedSessionId?: string,
): TaskTreeAttemptMetadata | null {
  if (!expectedSessionId || task.sessionId !== expectedSessionId || !safeId(task.id)
    || !safeId(task.turnId) || !safeId(task.rootTaskId) || !safeId(task.parentTaskId)
    || task.id === task.rootTaskId || task.id === task.parentTaskId || task.role === 'orchestrator' || task.taskType === 'root'
    || !CANONICAL_TASK_ROLES.has(task.role)
    || !Number.isSafeInteger(task.attemptCount) || Number(task.attemptCount) < 1) return null

  const taskRows = tasks.filter(row => row.id === task.id)
  const matchingTurns = turns.filter(turn => turn.id === task.turnId)
  const roots = tasks.filter(row => row.id === task.rootTaskId)
  const parents = tasks.filter(row => row.id === task.parentTaskId)
  const turn = matchingTurns[0], root = roots[0], parent = parents[0]
  if (taskRows.length !== 1 || matchingTurns.length !== 1 || !turn || turn.sessionId !== expectedSessionId
    || turn.completedAt !== null || !ACTIVE_TURN_STATUSES.has(turn.status)
    || roots.length !== 1 || !root || root.sessionId !== expectedSessionId || root.turnId !== task.turnId
    || root.rootTaskId !== root.id || root.parentTaskId !== null || root.role !== 'orchestrator'
    || root.taskType !== 'root' || !ACTIVE_TASK_STATUSES.has(root.status)
    || parents.length !== 1 || !parent || parent.sessionId !== expectedSessionId || parent.turnId !== task.turnId
    || parent.rootTaskId !== root.id || parent.id === task.id || !hasRootLineage(task, tasks, root.id)) return null

  return { role: task.role, attemptCount: Number(task.attemptCount) }
}

function hasRootLineage(task: SupervisorTaskSummary, tasks: readonly SupervisorTaskSummary[], rootId: string): boolean {
  const seen = new Set([task.id])
  let parentId = task.parentTaskId
  while (parentId !== rootId) {
    if (!safeId(parentId) || seen.has(parentId)) return false
    seen.add(parentId)
    const parents = tasks.filter(row => row.id === parentId)
    const parent = parents[0]
    if (parents.length !== 1 || !parent || parent.sessionId !== task.sessionId || parent.turnId !== task.turnId
      || parent.rootTaskId !== rootId || parent.parentTaskId === null || parent.parentTaskId === undefined
      || parent.role === 'orchestrator' || parent.taskType === 'root') return false
    parentId = parent.parentTaskId
  }
  return true
}

function safeId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value
    && !/[\u0000-\u001f\u007f]/.test(value)
}
