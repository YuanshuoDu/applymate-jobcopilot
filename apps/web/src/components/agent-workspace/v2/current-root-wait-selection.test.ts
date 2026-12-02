import { describe, expect, it } from 'vitest'

import { createCurrentRootWaitSelectionWatermark, deriveCurrentRootWaitSelection, resolveSupervisorSelection } from './current-root-wait-selection'
import type { SupervisorTaskSummary, SupervisorTurnSummary } from './task-tree-projection'
import type { TaskTreeNode } from './types'

const sessionId = 'session-current'
const turnId = 'turn-current'
const rootId = 'root-current'
const createdAt = '2026-10-27T11:58:00.000Z'
const turn: SupervisorTurnSummary = {
  id: turnId, sessionId, source: 'user', goal: 'Find roles', status: 'waiting_for_dependency', revision: 12,
  activeStepId: null, finalItemId: null, createdAt, updatedAt: createdAt, completedAt: null,
}
const root: SupervisorTaskSummary = {
  id: rootId, sessionId, turnId, rootTaskId: rootId, parentTaskId: null,
  role: 'orchestrator', taskType: 'root', status: 'waiting', goal: 'Find roles', hasResult: false, updatedAt: '2026-10-27T11:59:00.000Z',
}
const child: SupervisorTaskSummary = {
  id: 'child-current', sessionId, turnId, rootTaskId: rootId, parentTaskId: rootId,
  role: 'scout', taskType: 'job_discovery', status: 'waiting', goal: 'Search roles', hasResult: false,
}
const tree: TaskTreeNode[] = [{ id: `turn:${turnId}`, kind: 'turn', label: turn.goal, status: turn.status, children: [
  { id: `task:${rootId}`, kind: 'task', label: root.goal, status: root.status, children: [
    { id: `task:${child.id}`, kind: 'task', label: child.goal, status: child.status },
  ] },
] }]
const projection = { activeTurnId: turnId, activeTurn: { id: turnId, status: turn.status, revision: turn.revision } }

function derive(overrides: {
  session?: string
  active?: unknown
  turns?: readonly SupervisorTurnSummary[]
  tasks?: readonly SupervisorTaskSummary[]
  tree?: readonly TaskTreeNode[]
  watermark?: ReturnType<typeof createCurrentRootWaitSelectionWatermark>
} = {}) {
  return deriveCurrentRootWaitSelection({
    sessionId: overrides.session ?? sessionId,
    projection: overrides.active === undefined ? projection : overrides.active,
    turns: overrides.turns ?? [turn],
    tasks: overrides.tasks ?? [root, child],
    tree: overrides.tree ?? tree,
    watermark: overrides.watermark ?? createCurrentRootWaitSelectionWatermark(),
  })
}

function select(overrides: Parameters<typeof derive>[0] = {}) { return derive(overrides).nodeId }

describe('current Root wait selection', () => {
  it.each([false, true])('selects the exact current waiting Root (hasResult=%s)', hasResult => {
    expect(select({ tasks: [{ ...root, hasResult }, child] })).toBe(`task:${rootId}`)
  })

  it.each([undefined, null, 'true'])('rejects a waiting Root with malformed or absent result presence: %j', hasResult => {
    const task = { ...root, hasResult } as unknown as SupervisorTaskSummary
    expect(select({ tasks: [task, child] })).toBeNull()
  })

  it.each([
    { activeTurnId: 'turn-other', activeTurn: { id: turnId, status: turn.status, revision: 12 } },
    { activeTurnId: turnId, activeTurn: { id: turnId, sessionId: 'session-foreign', status: turn.status, revision: 12 } },
    { activeTurnId: turnId, activeTurn: { id: turnId, status: 'in_progress', revision: 12 } },
    { activeTurnId: turnId, activeTurn: { id: turnId, status: turn.status, revision: 1.5 } },
    null,
  ])('does not select from a missing, foreign, stale, or malformed active projection: %j', active => {
    expect(select({ active })).toBeNull()
  })

  it('requires one exact first-page Turn row and canonical creation time', () => {
    expect(select({ turns: [] })).toBeNull()
    expect(select({ turns: [{ ...turn, createdAt: '' }] })).toBeNull()
    expect(select({ turns: [turn, turn] })).toBeNull()
    expect(select({ turns: [{ ...turn, sessionId: 'session-foreign' }] })).toBeNull()
    expect(select({ turns: [{ ...turn, revision: 11 }] })).toBeNull()
    expect(select({ turns: [turn, { ...turn, id: 'turn-other', status: 'in_progress' }] })).toBeNull()
  })

  const nonCanonicalRootRows: SupervisorTaskSummary[] = [
    { ...root, status: 'running' },
    { ...root, status: 'completed', hasResult: true },
    { ...root, role: 'scout' },
    { ...root, taskType: 'scout' },
    { ...root, parentTaskId: 'other-parent' },
    { ...root, rootTaskId: 'different-root' },
    { ...root, sessionId: 'session-foreign' },
    child,
  ]
  it.each(nonCanonicalRootRows)('does not select when the only Root row is not an exact current waiting orchestrator: %j', task => {
    expect(select({ tasks: [task] })).toBeNull()
  })

  it('rejects duplicate Roots, a foreign same-Turn task, and a Root missing from the visible tree', () => {
    expect(select({ tasks: [root, { ...root, id: 'root-duplicate', rootTaskId: 'root-duplicate' }] })).toBeNull()
    expect(select({ tasks: [root, { ...child, sessionId: 'session-foreign' }] })).toBeNull()
    expect(select({ tree: [] })).toBeNull()
    expect(select({ session: 'session-next' })).toBeNull()
  })

  it('keeps the watermark pure and rejects an older waiting revision after a newer Turn revision', () => {
    const initial = createCurrentRootWaitSelectionWatermark()
    const first = derive({ watermark: initial })
    expect(first.nodeId).toBe(`task:${rootId}`)
    expect(initial.latestTurnId).toBeUndefined()
    const advanced = { ...turn, revision: 13, status: 'in_progress' }
    const second = derive({ watermark: first.watermark, turns: [advanced], tasks: [{ ...root, status: 'running', updatedAt: '2026-10-27T12:00:00.000Z' }],
      active: { activeTurnId: turnId, activeTurn: { id: turnId, status: advanced.status, revision: advanced.revision } } })
    expect(second.nodeId).toBeNull()
    expect(derive({ watermark: second.watermark }).nodeId).toBeNull()
  })

  it('does not let an unversioned empty or partial projection poison a later exact waiting read', () => {
    const first = derive()
    const emptyProjection = { activeTurnId: null, activeTurn: null }
    const transient = derive({ watermark: first.watermark, active: emptyProjection })
    expect(transient.nodeId).toBeNull()
    expect(transient.watermark).toEqual(first.watermark)
    const partial = derive({ watermark: transient.watermark, active: emptyProjection, turns: [] })
    expect(partial.nodeId).toBeNull()
    expect(partial.watermark).toEqual(first.watermark)
    expect(derive({ watermark: partial.watermark }).nodeId).toBe(`task:${rootId}`)
  })

  it('uses an exact terminal Turn row to block a late stale waiting projection', () => {
    const first = derive()
    const terminal: SupervisorTurnSummary = { ...turn, status: 'completed', revision: turn.revision + 1 }
    const inactive = derive({ watermark: first.watermark, active: { activeTurnId: null, activeTurn: null }, turns: [terminal], tasks: [] })
    expect(inactive.nodeId).toBeNull()
    expect(inactive.watermark).toMatchObject({ latestTurnId: turnId, latestRevision: terminal.revision, latestStatus: 'completed' })
    expect(derive({ watermark: inactive.watermark }).nodeId).toBeNull()

    const foreignTerminal = { ...terminal, sessionId: 'session-foreign' }
    const untrusted = derive({ watermark: first.watermark, active: { activeTurnId: null, activeTurn: null }, turns: [foreignTerminal], tasks: [] })
    expect(untrusted.watermark).toEqual(first.watermark)
    expect(derive({ watermark: untrusted.watermark }).nodeId).toBe(`task:${rootId}`)
  })

  it('rejects stale Root task rows whose durable update time goes backwards', () => {
    const first = derive({ tasks: [{ ...root, updatedAt: '2026-10-27T12:00:00.000Z' }] })
    expect(first.nodeId).toBe(`task:${rootId}`)
    expect(derive({ watermark: first.watermark }).nodeId).toBeNull()
  })

  it('orders different Turns by exact server creation time and declines equal-time ambiguity', () => {
    const first = derive()
    const nextTurn: SupervisorTurnSummary = { ...turn, id: 'turn-newer', revision: 1, status: 'in_progress', createdAt: '2026-10-27T12:00:00.000Z' }
    const next = derive({ watermark: first.watermark, turns: [nextTurn], tasks: [], tree: [],
      active: { activeTurnId: nextTurn.id, activeTurn: { id: nextTurn.id, status: nextTurn.status, revision: nextTurn.revision } } })
    expect(next.nodeId).toBeNull()
    expect(derive({ watermark: next.watermark }).nodeId).toBeNull()
    const old = derive({ watermark: next.watermark, turns: [turn] })
    expect(old.nodeId).toBeNull()

    const tied: SupervisorTurnSummary = { ...turn, id: 'turn-tied', status: 'in_progress', createdAt }
    const ambiguous = derive({ turns: [tied], tasks: [], tree: [], watermark: first.watermark,
      active: { activeTurnId: tied.id, activeTurn: { id: tied.id, status: tied.status, revision: tied.revision } } })
    expect(ambiguous.nodeId).toBeNull()
    expect(derive({ watermark: ambiguous.watermark }).nodeId).toBeNull()
    const later: SupervisorTurnSummary = { ...turn, id: 'turn-later', status: 'in_progress', createdAt: '2026-10-27T12:01:00.000Z' }
    expect(derive({ turns: [later], tasks: [], tree: [], watermark: ambiguous.watermark,
      active: { activeTurnId: later.id, activeTurn: { id: later.id, status: later.status, revision: later.revision } } }).watermark.latestTurnId).toBe(later.id)
  })

  it('continues restoring after more than 128 newer Turns in one mounted session', () => {
    let watermark = createCurrentRootWaitSelectionWatermark()
    let timestamp = Date.parse(createdAt)
    for (let index = 0; index < 160; index += 1) {
      timestamp += 1000
      const current: SupervisorTurnSummary = { ...turn, id: `turn-${index}`, revision: 1, status: 'in_progress', createdAt: new Date(timestamp).toISOString() }
      watermark = derive({ watermark, turns: [current], tasks: [], tree: [],
        active: { activeTurnId: current.id, activeTurn: { id: current.id, status: current.status, revision: current.revision } } }).watermark
    }
    expect(watermark.latestTurnId).toBe('turn-159')
    expect(derive({ watermark }).nodeId).toBeNull()
  })

  it('does not restore a same-time conflicting Root task projection until task state advances', () => {
    const first = derive()
    const conflict = derive({ watermark: first.watermark, tasks: [{ ...root, status: 'running' }] })
    expect(conflict.nodeId).toBeNull()
    expect(derive({ watermark: conflict.watermark }).nodeId).toBeNull()
    const advancedRoot = { ...root, updatedAt: '2026-10-27T12:00:00.000Z' }
    expect(derive({ watermark: conflict.watermark, tasks: [advancedRoot] }).nodeId).toBe(`task:${rootId}`)
  })

  it('keeps manual task lookup tied to the selected node', () => {
    const selected = resolveSupervisorSelection(`task:${child.id}`, null, tree, [child], [turn], [])
    expect(selected.selectedNode?.id).toBe(`task:${child.id}`)
    expect(selected.selectedWorker?.id).toBe(child.id)
  })
})
