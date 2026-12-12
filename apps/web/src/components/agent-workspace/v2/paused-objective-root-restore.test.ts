import { describe, expect, it, vi } from 'vitest'

import { fetchPausedObjectiveRootTask, parsePausedRootTaskResponse, pausedObjectivePlanItems, readPausedObjectiveRoot,
  shouldReadPausedRootTask } from './paused-objective-root-restore'
import type { SupervisorTurnSummary } from './task-tree-projection'
import type { TimelineItem } from './timeline-reducer'

const sessionId = 'session-1'
const rootScope = { sessionId, turnId: 'original-turn', rootTaskId: 'original-root', rootUpdatedAt: '2026-10-27T12:05:00.000Z' }
const target = { ...rootScope, turnRevision: 7, createdAt: '2026-10-27T12:00:00.000Z', updatedAt: '2026-10-27T12:05:00.000Z' }
const active = { id: rootScope.turnId, status: 'queued', revision: 7, goal: 'Find current roles' }
const projection = { activeTurnId: active.id, activeTurn: active, currentPausedRootTarget: target }
const turn: SupervisorTurnSummary = {
  id: active.id, sessionId, source: 'user', status: 'queued', revision: 7, goal: active.goal,
  activeStepId: null, finalItemId: null, completedAt: null, createdAt: target.createdAt, updatedAt: target.updatedAt,
}
const root = {
  id: rootScope.rootTaskId, rootTaskId: rootScope.rootTaskId, sessionId, turnId: rootScope.turnId, parentTaskId: null,
  role: 'orchestrator', taskType: 'root', status: 'queued', hasResult: false, goal: active.goal,
  createdAt: target.createdAt, updatedAt: rootScope.rootUpdatedAt,
}

describe('paused Objective Root restoration', () => {
  it('uses the owner projection for the off-page original Turn', () => {
    const historical = { ...turn, id: 'old-turn', status: 'completed', createdAt: '2026-10-01T10:00:00.000Z' }
    expect(readPausedObjectiveRoot(sessionId, projection, 'paused', [historical])).toEqual({
      turn, rootTaskId: rootScope.rootTaskId, rootUpdatedAt: rootScope.rootUpdatedAt,
    })
  })

  it.each([undefined, null, 'pausing', 'resuming', 'running'] as const)('has no paused restore in control state %s', status => {
    expect(readPausedObjectiveRoot(sessionId, projection, status, [])).toBeNull()
  })

  it.each([
    { activeTurnId: 'other-turn' }, { activeTurn: { ...active, revision: 8 } },
    { activeTurn: { ...active, status: 'in_progress' } }, { activeTurn: { ...active, sessionId: 'foreign' } },
    { currentRootWaitTarget: {} }, { currentRunningRootTarget: {} },
    { currentPausedRootTarget: { ...target, sessionId: 'foreign' } },
    { currentPausedRootTarget: { ...target, rootUpdatedAt: 'unknown' } },
    { currentPausedRootTarget: { ...target, proof: 'private' } },
  ])('rejects invalid projection %j', overrides => {
    expect(readPausedObjectiveRoot(sessionId, { ...projection, ...overrides }, 'paused', [])).toBeNull()
  })

  it.each([
    [{ ...turn, revision: 8 }], [{ ...turn, status: 'completed' }], [{ ...turn, sessionId: 'foreign' }],
    [turn, turn], [turn, { ...turn, id: 'other-active-turn' }], [{ ...turn, updatedAt: '2026-10-27T13:00:00.000Z' }],
  ].map(rows => ({ rows })))('does not replace conflicting or fresher listed Turns %j', ({ rows }) => {
    expect(readPausedObjectiveRoot(sessionId, projection, 'paused', rows)).toBeNull()
  })

  it('accepts one exact queued Root at the projected version and drops unrecognized data', () => {
    expect(parsePausedRootTaskResponse(rootScope, { tasks: [{ ...root, privateDetail: 'never expose' }] })).toEqual(root)
    expect(parsePausedRootTaskResponse(rootScope, { tasks: [{ ...root, hasResult: true, result: 'private' }] })).toEqual({ ...root, hasResult: true })
    expect(parsePausedRootTaskResponse(rootScope, { tasks: [root, root] })).toBeNull()
    expect(parsePausedRootTaskResponse(rootScope, { tasks: [] })).toBeNull()
  })

  it.each([
    { id: 'other-root' }, { rootTaskId: 'other-root' }, { sessionId: 'foreign' }, { turnId: 'other-turn' },
    { parentTaskId: 'parent' }, { role: 'scout' }, { taskType: 'child' }, { status: 'running' },
    { updatedAt: '2026-10-27T12:04:59.000Z' }, { updatedAt: '2026-10-27T12:05:01.000Z' },
  ])('rejects a mismatched Root response %j', overrides => {
    expect(parsePausedRootTaskResponse(rootScope, { tasks: [{ ...root, ...overrides }] })).toBeNull()
  })

  it('re-reads only an older row for the exact same Root identity', () => {
    const staleAt = '2026-10-27T12:04:59.000Z'
    const staleScope = { ...rootScope, rootUpdatedAt: staleAt }
    const stale = parsePausedRootTaskResponse(staleScope, { tasks: [{ ...root, updatedAt: staleAt }] })
    const visible = parsePausedRootTaskResponse(rootScope, { tasks: [root] })
    expect(stale).not.toBeNull()
    expect(visible).not.toBeNull()
    if (!stale || !visible) throw new Error('test fixture must produce exact Root rows')
    const cachedBeforePause = { ...stale, status: 'running' }
    expect(shouldReadPausedRootTask(rootScope, [], null)).toBe(true)
    expect(shouldReadPausedRootTask(rootScope, [cachedBeforePause], null)).toBe(true)
    expect(shouldReadPausedRootTask(rootScope, [visible], visible)).toBe(false)
    expect(shouldReadPausedRootTask(rootScope, [stale, stale], null)).toBe(false)
    expect(shouldReadPausedRootTask(null, [], null)).toBe(false)
  })

  it.each([
    { id: 'foreign-root' }, { rootTaskId: 'foreign-root' }, { sessionId: 'foreign-session' },
    { turnId: 'foreign-turn' }, { parentTaskId: 'parent' }, { role: 'scout' }, { taskType: 'child' },
    { updatedAt: 'unknown' }, { updatedAt: rootScope.rootUpdatedAt },
    { updatedAt: '2026-10-27T12:05:01.000Z' },
  ])('does not re-read a conflicting or non-stale row %j', overrides => {
    const staleAt = '2026-10-27T12:04:59.000Z'
    const staleScope = { ...rootScope, rootUpdatedAt: staleAt }
    const stale = parsePausedRootTaskResponse(staleScope, { tasks: [{ ...root, updatedAt: staleAt }] })
    expect(stale).not.toBeNull()
    if (!stale) throw new Error('test fixture must produce an exact Root row')
    expect(shouldReadPausedRootTask(rootScope, [{ ...stale, status: 'running', ...overrides }], null)).toBe(false)
  })

  it('uses one exact read and discards a late response after cancellation even if fetch resolves', async () => {
    const signal = new AbortController()
    let respond!: (response: Response) => void
    const fetcher = vi.fn<typeof fetch>().mockImplementation(() => new Promise(resolve => { respond = resolve }))
    const pending = fetchPausedObjectiveRootTask(rootScope, signal.signal, fetcher)
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('/api/agent/sessions/session-1/tasks?taskId=original-root', {
      method: 'GET', cache: 'no-store', credentials: 'same-origin', signal: signal.signal, headers: { accept: 'application/json' },
    })
    signal.abort()
    respond(Response.json({ tasks: [root] }))
    await expect(pending).resolves.toBeNull()
    expect(readPausedObjectiveRoot(sessionId, projection, 'resuming', [])).toBeNull()
  })

  it('retains the exact paused plan and unrelated history, excluding a mismatched Root in the same Turn', () => {
    function graph(id: string, turnId: string, taskId: string): TimelineItem {
      return {
        schemaVersion: 'agent-harness.v2', id, sessionId, turnId, taskId, stepId: null, type: 'task_graph',
        status: 'completed', phase: 'commentary', revision: 4, content: {}, startedAt: null, completedAt: null,
        createdAt: target.createdAt, updatedAt: target.updatedAt, source: 'replay', sequence: null,
      }
    }
    const items = [graph('history', 'old-turn', 'old-root'), graph('wrong', active.id, 'wrong-root'), graph('current', active.id, root.id)]
    const paused = readPausedObjectiveRoot(sessionId, projection, 'paused', [])
    expect(pausedObjectivePlanItems(items, paused).map(item => item.id)).toEqual(['history', 'current'])
    expect(pausedObjectivePlanItems(items, null)).toBe(items)
  })
})
