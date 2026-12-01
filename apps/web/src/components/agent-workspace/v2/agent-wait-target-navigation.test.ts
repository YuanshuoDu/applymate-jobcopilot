import { describe, expect, it, vi } from 'vitest'

import {
  createWaitTargetReadFence, findWaitTargetTask, mergeWaitTargetTask, parseWaitTargetTaskResponse,
  readWaitTargetTask, shouldRetainManualWaitTarget,
} from './agent-wait-target-navigation'
import type { ChildWorkerTask } from './ChildWorkerAttachView'

const parent: ChildWorkerTask = {
  id: 'root-1', sessionId: 'session-1', turnId: 'turn-1', rootTaskId: 'root-1', parentTaskId: null,
  role: 'orchestrator', taskType: 'root', status: 'waiting', goal: 'Find roles', hasResult: false,
}
const target: ChildWorkerTask = {
  id: 'target-1', sessionId: 'session-1', turnId: 'turn-1', rootTaskId: 'root-1', parentTaskId: 'root-1',
  role: 'analyst', taskType: 'job_analysis', status: 'queued', goal: 'Inspect the awaited job', hasResult: false,
  attemptCount: 1, failureReason: null, createdAt: '2026-10-27T11:58:00.000Z', updatedAt: '2026-10-27T11:58:00.000Z',
}
const dto = (overrides: Record<string, unknown> = {}) => ({
  id: target.id, sessionId: target.sessionId, turnId: target.turnId, rootTaskId: target.rootTaskId,
  parentTaskId: target.parentTaskId, role: target.role, taskType: target.taskType, status: target.status,
  goal: target.goal, hasResult: false, attemptCount: 1, failureReason: null,
  createdAt: target.createdAt, updatedAt: target.updatedAt, privateResult: 'must not be copied', ...overrides,
})
const allowed = ['target-1']

describe('wait target navigation', () => {
  it('uses the exact session-scoped task lookup without history pagination', async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => ({
      ok: true, json: async () => ({ tasks: [dto()] }),
    } as Response))
    const fetcher = fetchMock as typeof fetch
    const result = await readWaitTargetTask('session-1', parent, 'target-1', allowed, new AbortController().signal, fetcher)
    expect(fetchMock).toHaveBeenCalledWith('/api/agent/sessions/session-1/tasks?taskId=target-1', expect.objectContaining({
      method: 'GET', cache: 'no-store', credentials: 'same-origin',
    }))
    expect(result).toMatchObject({ id: 'target-1', parentTaskId: 'root-1', status: 'queued' })
    expect(result).not.toHaveProperty('privateResult')
  })

  it('accepts one exact current target and rejects missing, duplicate, malformed, or foreign lineage', () => {
    expect(parseWaitTargetTaskResponse('session-1', parent, 'target-1', allowed, { tasks: [dto()] })?.id).toBe('target-1')
    for (const body of [
      { tasks: [] }, { tasks: [dto(), dto()] }, { tasks: [dto({ turnId: 'turn-other' })] },
      { tasks: [dto({ rootTaskId: 'root-other' })] }, { tasks: [dto({ parentTaskId: 'parent-other' })] },
      { tasks: [dto({ sessionId: 'session-other' })] }, { tasks: [dto({ updatedAt: 'not-a-time' })] },
      { tasks: [dto({ hasResult: 'false' })] },
    ]) expect(parseWaitTargetTaskResponse('session-1', parent, 'target-1', allowed, body)).toBeNull()
    expect(parseWaitTargetTaskResponse('session-1', parent, 'foreign-target', allowed, { tasks: [dto()] })).toBeNull()
  })

  it('selects one already loaded same-parent row and rejects duplicate or unbound rows', () => {
    expect(findWaitTargetTask('session-1', parent, 'target-1', allowed, [target])).toEqual({ kind: 'ready', task: target })
    expect(findWaitTargetTask('session-1', parent, 'target-1', allowed, [])).toEqual({ kind: 'missing' })
    expect(findWaitTargetTask('session-1', parent, 'target-1', allowed, [target, target]).kind).toBe('invalid')
    expect(findWaitTargetTask('session-1', parent, 'target-1', allowed, [{ ...target, turnId: 'turn-other' }]).kind).toBe('invalid')
  })

  it('merges at most one exact target row into the display list', () => {
    expect(mergeWaitTargetTask([], target)).toEqual([target])
    expect(mergeWaitTargetTask([target], target)).toEqual([target])
    expect(mergeWaitTargetTask([target, target], target)).toBeNull()
    expect(mergeWaitTargetTask([{ ...target, parentTaskId: 'foreign-parent' }], target)).toBeNull()
  })

  it('prefers the canonical in-page task over a stale cached row for display and selection', () => {
    const cached = { ...target, status: 'running', hasResult: false }
    const canonical = { ...target, status: 'completed', hasResult: true, updatedAt: '2026-10-27T11:59:00.000Z' }
    const merged = mergeWaitTargetTask([canonical], cached)
    expect(merged).toEqual([canonical])
    expect(findWaitTargetTask('session-1', parent, 'target-1', allowed, merged ?? [])).toEqual({ kind: 'ready', task: canonical })
  })

  it('keeps the fetched row while its task remains the manual selection after its wait card mounts', () => {
    expect(shouldRetainManualWaitTarget(target, 'task:target-1')).toBe(true)
    expect(shouldRetainManualWaitTarget(target, 'task:other')).toBe(false)
    expect(shouldRetainManualWaitTarget(target, undefined)).toBe(false)
  })

  it('ignores a delayed response after its read lease is cancelled', async () => {
    let finish!: (response: Response) => void
    const fetcher = vi.fn(() => new Promise<Response>(resolve => { finish = resolve }))
    const fence = createWaitTargetReadFence()
    const lease = fence.begin('session-1/root-1/target-1')
    const pending = readWaitTargetTask('session-1', parent, 'target-1', allowed, new AbortController().signal, fetcher)
    fence.cancel()
    finish({ ok: true, json: async () => ({ tasks: [dto()] }) } as Response)
    const lateTask = await pending
    expect(fence.isCurrent(lease) ? lateTask : null).toBeNull()
    expect(fence.isCurrent(lease)).toBe(false)
  })
})
