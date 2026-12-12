import { describe, expect, it } from 'vitest'

import {
  createCurrentRootWaitReadFence,
  currentRootWaitTargetRequestKey,
  currentRootWaitRowViews,
  currentRootWaitTaskLookupUrl,
  mergeCurrentRootWaitRows,
  parseCurrentRootWaitTaskResponse,
  readCurrentRootWaitTarget,
} from './current-root-wait-target'
import type { ChildWorkerTask } from './ChildWorkerAttachView'
import type { SupervisorTurnSummary } from './task-tree-projection'
import { createCurrentRootWaitSelectionWatermark, deriveCurrentRootWaitSelection } from './current-root-wait-selection'
import type { TaskTreeNode } from './types'

const sessionId = 'session-long-lived'
const turnId = 'current-turn'
const rootTaskId = 'current-root'
const createdAt = '2026-10-27T11:58:00.000Z'
const updatedAt = '2026-10-27T11:59:00.000Z'
const turn: SupervisorTurnSummary = {
  id: turnId, sessionId, source: 'user', goal: 'Find current roles', status: 'waiting_for_dependency', revision: 9,
  activeStepId: null, finalItemId: null, createdAt, updatedAt, completedAt: null,
}
const target = { turn, rootTaskId }
const projection = {
  activeTurnId: turnId,
  activeTurn: { id: turnId, status: turn.status, revision: turn.revision },
  currentRootWaitTarget: target,
}
const rootTask: ChildWorkerTask = {
  id: rootTaskId, sessionId, turnId, rootTaskId, parentTaskId: null, role: 'orchestrator', taskType: 'root',
  status: 'waiting', goal: turn.goal, hasResult: false, createdAt, updatedAt, attemptCount: 2,
}

describe('current Root wait target', () => {
  it('accepts the exact active wait even when historical Turn pages omit it', () => {
    expect(readCurrentRootWaitTarget(sessionId, projection, [])).toEqual({ kind: 'ready', target })
    expect(readCurrentRootWaitTarget(sessionId, projection, [turn])).toEqual({ kind: 'ready', target })
    expect(readCurrentRootWaitTarget(sessionId, {}, [])).toEqual({ kind: 'absent' })
  })

  it.each([
    ['foreign session', 'session-foreign', projection],
    ['different active Turn', sessionId, { ...projection, activeTurnId: 'other-turn' }],
    ['wrong active status', sessionId, { ...projection, activeTurn: { ...projection.activeTurn, status: 'in_progress' } }],
    ['wrong active revision', sessionId, { ...projection, activeTurn: { ...projection.activeTurn, revision: 8 } }],
    ['wrong creation timestamp', sessionId, { ...projection, currentRootWaitTarget: { ...target, turn: { ...turn, createdAt: '2026-10-27' } } }],
    ['conflicting listed Turn', sessionId, projection],
  ])('rejects %s target identity', (_label, owner, value) => {
    const listed = _label === 'conflicting listed Turn' ? [{ ...turn, revision: turn.revision - 1 }] : []
    expect(readCurrentRootWaitTarget(owner, value, listed)).toEqual({ kind: 'invalid' })
  })

  it.each([false, true])('reads and merges the exact waiting Root and its Turn (hasResult=%s)', hasResult => {
    const parsed = readCurrentRootWaitTarget(sessionId, projection, [])
    if (parsed.kind !== 'ready') throw new Error('expected current Root wait target')
    const row = { ...rootTask, hasResult }
    const root = parseCurrentRootWaitTaskResponse(parsed.target, { tasks: [row] })
    expect(root).toEqual(row)
    expect(mergeCurrentRootWaitRows(parsed.target, root!, [], [])).toEqual({ turns: [turn], tasks: [row] })
    expect(currentRootWaitTaskLookupUrl(sessionId, rootTaskId)).toBe(
      `/api/agent/sessions/${sessionId}/tasks?taskId=${rootTaskId}`,
    )
    expect(currentRootWaitTargetRequestKey(parsed.target, 4)).not.toBe(currentRootWaitTargetRequestKey(parsed.target, 5))
  })

  it('uses first-page plus targeted rows for selection and replaces stale paged history for display', () => {
    const earlierTurn: SupervisorTurnSummary = { ...turn, id: 'older-active-turn', createdAt: '2026-10-27T11:00:00.000Z' }
    const staleCurrentTurn = { ...turn, status: 'in_progress', revision: turn.revision - 1 }
    const staleRoot = { ...rootTask, status: 'running', updatedAt: createdAt }
    const views = currentRootWaitRowViews(target, rootTask, [], [], [earlierTurn, staleCurrentTurn], [staleRoot])
    expect(views?.selection.turns).toEqual([turn])
    expect(views?.selection.tasks).toEqual([rootTask])
    expect(views?.display.turns).toEqual([earlierTurn, turn])
    expect(views?.display.tasks).toEqual([rootTask])

    const tree: TaskTreeNode[] = [{ id: `turn:${turnId}`, kind: 'turn', label: turn.goal, status: turn.status, children: [
      { id: `task:${rootTaskId}`, kind: 'task', label: rootTask.goal, status: rootTask.status },
    ] }]
    expect(deriveCurrentRootWaitSelection({ sessionId, projection, turns: views!.selection.turns, tasks: views!.selection.tasks,
      tree, watermark: createCurrentRootWaitSelectionWatermark() }).nodeId).toBe(`task:${rootTaskId}`)
  })

  it('revokes an old same-key response across disable, enable, and target changes', () => {
    const fence = createCurrentRootWaitReadFence()
    const first = fence.activate('A')!
    const disabled = fence.activate(null)
    const reenabled = fence.activate('A')!
    const other = fence.activate('B')!
    const returnedToA = fence.activate('A')!
    expect(disabled).toBeNull()
    expect(reenabled.generation).not.toBe(first.generation)
    expect(returnedToA.generation).not.toBe(first.generation)
    expect(fence.isCurrent(first)).toBe(false)
    expect(fence.isCurrent(other)).toBe(false)
    expect(fence.isCurrent(returnedToA)).toBe(true)
  })

  it.each([
    { ...rootTask, sessionId: 'session-foreign' },
    { ...rootTask, turnId: 'other-turn' },
    { ...rootTask, rootTaskId: 'other-root' },
    { ...rootTask, parentTaskId: 'other-parent' },
    { ...rootTask, role: 'scout' },
    { ...rootTask, taskType: 'job_discovery' },
    { ...rootTask, status: 'running' },
    { ...rootTask, status: 'completed', hasResult: true },
    { ...rootTask, hasResult: undefined },
    { ...rootTask, hasResult: 'true' },
    { ...rootTask, updatedAt: 'not-a-time' },
  ])('rejects a mismatched or stale exact task row', row => {
    expect(parseCurrentRootWaitTaskResponse(target, { tasks: [row] })).toBeNull()
  })

  it('rejects missing, duplicate, or conflicting targeted rows', () => {
    expect(parseCurrentRootWaitTaskResponse(target, { tasks: [] })).toBeNull()
    expect(parseCurrentRootWaitTaskResponse(target, { tasks: [rootTask, rootTask] })).toBeNull()
    expect(mergeCurrentRootWaitRows(target, rootTask, [{ ...turn, sessionId: 'foreign-session' }], [])).toBeNull()
    expect(mergeCurrentRootWaitRows(target, rootTask, [], [{ ...rootTask, turnId: 'other-turn' }])).toBeNull()
    expect(mergeCurrentRootWaitRows(target, rootTask, [turn, turn], [])).toBeNull()
    expect(mergeCurrentRootWaitRows(target, rootTask, [], [rootTask, rootTask])).toBeNull()
  })
})
