import { describe, expect, it } from 'vitest'

import {
  currentRunningRootRowViews, currentRunningRootTargetRequestKey, findCurrentRunningRootTask,
  parseCurrentRunningRootTaskResponse, readCurrentRunningRootTarget,
} from './current-running-root-selection'
import type { ChildWorkerTask } from './ChildWorkerAttachView'
import { createCurrentRootWaitSelectionWatermark, deriveCurrentRootWaitSelection } from './current-root-wait-selection'
import type { SupervisorTurnSummary } from './task-tree-projection'

const sessionId = 'session-current'
const rootTaskId = 'root-current'
const turn: SupervisorTurnSummary = {
  id: 'turn-current', sessionId, source: 'user', goal: 'Find current roles', status: 'in_progress', revision: 9,
  activeStepId: 'step-current', finalItemId: null, createdAt: '2026-10-27T11:58:00.000Z',
  updatedAt: '2026-10-27T12:00:00.000Z', completedAt: null,
}
const target = { turn, rootTaskId }
const active = { id: turn.id, sessionId, status: 'in_progress', revision: turn.revision, goal: turn.goal }

function root(overrides: Record<string, unknown> = {}): ChildWorkerTask {
  return {
    id: rootTaskId, sessionId, turnId: turn.id, rootTaskId, parentTaskId: null, role: 'orchestrator', taskType: 'root',
    status: 'running', goal: 'Find current roles', hasResult: false, attemptCount: 2,
    createdAt: '2026-10-27T11:58:01.000Z', updatedAt: '2026-10-27T12:00:01.000Z', ...overrides,
  }
}

describe('current running Root projection', () => {
  it('accepts only the exact active user Objective target and strips untrusted extras', () => {
    const projection = {
      activeTurnId: turn.id, activeTurn: active,
      currentRunningRootTarget: { turn: { ...turn, privateQuestion: 'PRIVATE_QUESTION' }, rootTaskId,
        proof: 'PRIVATE_PROOF', modelOutput: 'PRIVATE_MODEL_OUTPUT' },
    }
    const parsed = readCurrentRunningRootTarget(sessionId, projection, [])
    expect(parsed).toEqual({ kind: 'ready', target })
    expect(JSON.stringify(parsed)).not.toMatch(/PRIVATE_QUESTION|PRIVATE_PROOF|PRIVATE_MODEL_OUTPUT/)
  })

  it.each([
    { projection: { activeTurnId: turn.id, activeTurn: { ...active, revision: 8 } }, pageTurns: [] },
    { projection: { activeTurnId: 'foreign-turn', activeTurn: active }, pageTurns: [] },
    { projection: { activeTurnId: turn.id, activeTurn: { ...active, sessionId: 'foreign-session' } }, pageTurns: [] },
    { projection: { activeTurnId: turn.id, activeTurn: { ...active, status: 'completed' } }, pageTurns: [] },
    { projection: { activeTurnId: turn.id, activeTurn: active, currentRootWaitTarget: {} }, pageTurns: [] },
    { projection: { activeTurnId: turn.id, activeTurn: active }, pageTurns: [{ ...turn, revision: 10 }] },
    { projection: { activeTurnId: turn.id, activeTurn: active }, pageTurns: [{ ...turn, status: 'completed', completedAt: turn.updatedAt }] },
    { projection: { activeTurnId: turn.id, activeTurn: active }, pageTurns: [turn, turn] },
  ])('fails closed for stale, mixed, duplicate, or foreign state: %j', ({ projection, pageTurns }) => {
    expect(readCurrentRunningRootTarget(sessionId, { ...projection, currentRunningRootTarget: { turn, rootTaskId } }, pageTurns as SupervisorTurnSummary[]))
      .toEqual({ kind: 'invalid' })
  })

  it('accepts an older active page Turn but uses the current projected revision', () => {
    const old = { ...turn, status: 'waiting_for_user', revision: 8, updatedAt: '2026-10-27T11:59:00.000Z' }
    expect(readCurrentRunningRootTarget(sessionId, {
      activeTurnId: turn.id, activeTurn: active, currentRunningRootTarget: { turn, rootTaskId },
    }, [old])).toEqual({ kind: 'ready', target })
    const rows = currentRunningRootRowViews(target, root(), [old], [], [old], [root()])
    expect(rows?.selection.turns).toEqual([turn])
    expect(rows?.display.turns).toEqual([turn])
  })

  it('uses a current page task without requiring a lookup and rejects duplicates or wrong lineage', () => {
    expect(findCurrentRunningRootTask(target, [root()])).toEqual({ kind: 'ready', task: root() })
    expect(findCurrentRunningRootTask(target, [])).toEqual({ kind: 'missing' })
    expect(findCurrentRunningRootTask(target, [root(), root()])).toEqual({ kind: 'invalid' })
    expect(findCurrentRunningRootTask(target, [root({ turnId: 'another-turn' })])).toEqual({ kind: 'invalid' })
    expect(findCurrentRunningRootTask(target, [root({ status: 'completed', hasResult: true })])).toEqual({ kind: 'invalid' })
  })

  it('accepts only one canonical running Root from the exact task lookup', () => {
    expect(parseCurrentRunningRootTaskResponse(target, { tasks: [root()] })).toEqual(root())
    for (const tasks of [[], [root(), root()], [root({ sessionId: 'foreign-session' })], [root({ status: 'waiting' })],
      [root({ createdAt: 'not-a-time' })], [root({ updatedAt: '2026-10-27T11:57:59.000Z' })], [root({ hasResult: true })]]) {
      expect(parseCurrentRunningRootTaskResponse(target, { tasks })).toBeNull()
    }
  })

  it('does not replace a fresher terminal Root or newer Turn from display history', () => {
    expect(currentRunningRootRowViews(target, root(), [turn], [], [turn], [root({ status: 'completed', hasResult: true,
      updatedAt: '2026-10-27T12:01:00.000Z' })])).toBeNull()
    expect(currentRunningRootRowViews(target, root(), [turn], [], [{ ...turn, revision: 10 }], [root()])).toBeNull()
  })

  it('keeps the active Turn and running Root watermarks monotonic without comparing their timestamps', () => {
    const projection = { activeTurnId: turn.id, activeTurn: { id: turn.id, status: 'in_progress', revision: turn.revision } }
    const observed = deriveCurrentRootWaitSelection({ sessionId, projection, turns: [turn], tasks: [], tree: [],
      watermark: createCurrentRootWaitSelectionWatermark() })
    const earlierRoot = root({ updatedAt: '2026-10-27T11:59:59.000Z' })
    const rows = currentRunningRootRowViews(target, earlierRoot, [turn], [], [turn], [], observed.watermark)

    expect(rows?.selection.tasks).toEqual([earlierRoot])
    expect(observed.watermark.latestTurnId).toBe(turn.id)
    expect(observed.watermark.latestRevision).toBe(turn.revision)
    expect(observed.watermark.rootTask).toEqual({ id: rootTaskId, updatedAt: Date.parse(earlierRoot.updatedAt ?? ''), status: 'running' })
    expect(currentRunningRootRowViews(target, root({ updatedAt: '2026-10-27T11:59:58.000Z' }), [turn], [], [turn], [], observed.watermark)).toBeNull()
  })

  it('uses a newer matching running Root row while keeping Turn revision as the lifecycle fence', () => {
    const pageRoot = root({ updatedAt: '2026-10-27T12:00:03.000Z' })
    const displayRoot = root({ goal: 'Fresh running root', updatedAt: '2026-10-27T12:00:04.000Z' })
    const rows = currentRunningRootRowViews(target, pageRoot, [turn], [pageRoot], [turn], [displayRoot])
    expect(rows?.selection.tasks).toEqual([displayRoot])
    expect(rows?.display.tasks).toEqual([displayRoot])
    expect(currentRunningRootTargetRequestKey(target, 7)).toContain('turn-current')
  })
})
