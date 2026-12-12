import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'

import {
  useCurrentRunningRootSelection, currentRunningRootRowViews, currentRunningRootTargetRequestKey, observeCurrentRunningRootProjection,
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
function projectionFor(value = target) {
  return { activeTurnId: value.turn.id, activeTurn: { id: value.turn.id, sessionId, status: 'in_progress',
    revision: value.turn.revision, goal: value.turn.goal }, currentRunningRootTarget: value }
}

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

  it('accepts only one canonical running Root from the exact task lookup', () => {
    const resumedRoot = root({ hasResult: true })
    expect(parseCurrentRunningRootTaskResponse(target, { tasks: [root()] })).toEqual(root())
    expect(parseCurrentRunningRootTaskResponse(target, { tasks: [resumedRoot] })).toEqual(resumedRoot)
    for (const tasks of [[], [root(), root()], [root({ sessionId: 'foreign-session' })], [root({ status: 'waiting' })],
      [root({ status: 'completed', hasResult: true })], [root({ createdAt: 'not-a-time' })],
      [root({ updatedAt: '2026-10-27T11:57:59.000Z' })], [root({ hasResult: undefined })], [root({ hasResult: 'true' })]]) {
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

  it('rejects a regressed active Turn even when the off-page Root looks fresh', () => {
    const newerTurn = { ...turn, revision: 10, updatedAt: '2026-10-27T12:00:02.000Z' }
    const newerTarget = { turn: newerTurn, rootTaskId }
    const first = observeCurrentRunningRootProjection(sessionId, projectionFor(newerTarget), [], newerTarget,
      createCurrentRootWaitSelectionWatermark())
    const regressed = observeCurrentRunningRootProjection(sessionId, projectionFor(), [], target, first.watermark)

    expect(first.targetObserved).toBe(true)
    expect(regressed.targetObserved).toBe(false)
    expect(currentRunningRootRowViews(target, root({ updatedAt: '2026-10-27T12:00:05.000Z' }), [turn], [], [turn], [], regressed.watermark)).toBeNull()
  })

  it('remembers a later active Turn while the running target is absent', () => {
    const first = observeCurrentRunningRootProjection(sessionId, projectionFor(), [], target, createCurrentRootWaitSelectionWatermark())
    const later = { ...turn, id: 'turn-later', createdAt: '2026-10-27T12:01:00.000Z', updatedAt: '2026-10-27T12:01:01.000Z', revision: 1 }
    const absentTarget = observeCurrentRunningRootProjection(sessionId, {
      activeTurnId: later.id, activeTurn: { id: later.id, status: 'in_progress', revision: later.revision },
    }, [], null, first.watermark)
    const stale = observeCurrentRunningRootProjection(sessionId, projectionFor(), [], target, absentTarget.watermark)

    expect(absentTarget.watermark.latestStatus).toBe('__superseded__')
    expect(stale.targetObserved).toBe(false)
  })

  it('remembers terminal evidence before rejecting a late running projection', () => {
    const first = observeCurrentRunningRootProjection(sessionId, projectionFor(), [], target, createCurrentRootWaitSelectionWatermark())
    const terminal = { ...turn, status: 'completed', revision: 10, updatedAt: '2026-10-27T12:01:00.000Z', completedAt: '2026-10-27T12:01:00.000Z' }
    const cleared = observeCurrentRunningRootProjection(sessionId, { activeTurnId: null, activeTurn: null }, [terminal], null, first.watermark)
    const stale = observeCurrentRunningRootProjection(sessionId, projectionFor(), [], target, cleared.watermark)

    expect(cleared.watermark.latestRevision).toBe(10)
    expect(stale.targetObserved).toBe(false)
    expect(currentRunningRootRowViews(target, root(), [turn], [], [turn], [], stale.watermark)).toBeNull()
  })

  it('does not accept an active target with ambiguous session Turn rows', () => {
    const other = { ...turn, id: 'turn-other', createdAt: '2026-10-27T12:01:00.000Z' }
    const observed = observeCurrentRunningRootProjection(sessionId, projectionFor(), [turn, other], target,
      createCurrentRootWaitSelectionWatermark())
    expect(observed.targetObserved).toBe(false)
  })

  it('uses a newer matching running Root row while keeping Turn revision as the lifecycle fence', () => {
    const pageRoot = root({ updatedAt: '2026-10-27T12:00:03.000Z' })
    const displayRoot = root({ goal: 'Fresh running root', hasResult: true, updatedAt: '2026-10-27T12:00:04.000Z' })
    const rows = currentRunningRootRowViews(target, pageRoot, [turn], [pageRoot], [turn], [displayRoot])
    expect(rows?.selection.tasks).toEqual([displayRoot])
    expect(rows?.display.tasks).toEqual([displayRoot])
    expect(currentRunningRootTargetRequestKey(target, 7)).toContain('turn-current')
  })
})

it('keeps a pending exact GET across equivalent mounted projections and revokes it on revision and terminal changes', async () => {
  const ownerDocument = { nodeType: 9, addEventListener() {}, removeEventListener() {}, body: { nodeName: 'BODY' } }
  const container = { nodeType: 1, tagName: 'DIV', namespaceURI: 'http://www.w3.org/1999/xhtml', ownerDocument,
    addEventListener() {}, removeEventListener() {}, textContent: '' }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('window', { document: ownerDocument, HTMLIFrameElement: class {} })
  const get = vi.fn<typeof fetch>(() => new Promise<Response>(() => {}))
  vi.stubGlobal('fetch', get)
  const mounted = createRoot(container as unknown as HTMLElement)
  function Probe({ projection }: { projection: unknown }) {
    useCurrentRunningRootSelection({ sessionId, projection, pageTurns: [], pageTasks: [], turns: [], tasks: [],
      enabled: true, lifecycleRevision: 1 })
    return null
  }
  async function render(projection: unknown) {
    await act(async () => { mounted.render(createElement(Probe, { projection })) })
  }
  try {
    await render(projectionFor())
    expect(get).toHaveBeenCalledTimes(1)
    const signal = get.mock.calls[0]![1]!.signal!
    await render(projectionFor({ turn: { ...turn }, rootTaskId }))
    expect(get).toHaveBeenCalledTimes(1)
    expect(signal.aborted).toBe(false)
    await render(projectionFor({ turn: { ...turn, revision: turn.revision + 1 }, rootTaskId }))
    expect(signal.aborted).toBe(true)
    expect(get).toHaveBeenCalledTimes(2)
    await render({ activeTurnId: null, activeTurn: null })
    expect(get.mock.calls[1]![1]!.signal!.aborted).toBe(true)
    expect(get).toHaveBeenCalledTimes(2)
  } finally {
    await act(async () => { mounted.unmount() })
    vi.unstubAllGlobals()
  }
})
