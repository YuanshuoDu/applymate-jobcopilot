import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SessionProvider } from 'next-auth/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  calls: [] as Array<{ url: string; enabled: boolean }>,
  responses: new Map<string, unknown>(),
}))

vi.mock('@/lib/hooks', () => ({
  useApi: (url: string, options: { enabled?: boolean } = {}) => {
    api.calls.push({ url, enabled: options.enabled !== false })
    return api.responses.get(url) ?? { data: null, loading: options.enabled !== false, error: null, refetch: () => undefined }
  },
}))

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: null, status: 'unauthenticated' }),
  SessionProvider: ({ children }: { children?: React.ReactNode }) => children ?? null,
}))

import { AgentSupervisorPlanView, shouldRefetchSelectedPlan, supervisorPlanSelectionControls } from './AgentSupervisorPlanView'
import type { TimelineItem } from './timeline-reducer'
import type { SupervisorTaskSummary, SupervisorTurnSummary } from './task-tree-projection'
import type { TaskTreeNode } from './types'
import { TaskTreePanel } from './TaskTreePanel'
import { buildTaskGraphTaskLookupUrl, readTaskGraphLookup, selectedTaskGraphIdentity } from './task-graph-plan-query'
import { buildObjectiveTailorProgressUrl, type ObjectiveTailorProgressIdentity } from './ObjectiveTailorProgress'

function graph(turnId: string, rootTaskId: string, childTaskId: string, graphItemId: string, revision: number, template = 'scout'): TimelineItem {
  const now = '2026-10-01T12:00:00.000Z'
  return {
    schemaVersion: 'agent-harness.v2', id: graphItemId, sessionId: 'session-1', turnId, stepId: null, taskId: rootTaskId,
    type: 'task_graph', status: 'streaming', phase: 'commentary', revision,
    content: { schemaVersion: 'agent-harness.v2.task-graph', nodes: [
      { key: template, templateId: template, goal: template === 'writer' ? 'Prepare the cover letter' : `Find ${turnId}`,
        successCriteria: [template === 'writer' ? 'Save the draft' : 'Find candidates'], dependsOn: [], depth: 1, taskId: childTaskId },
    ] }, startedAt: null, completedAt: null, createdAt: now, updatedAt: now, source: 'replay', sequence: null,
  }
}

function graphWithChildren(turnId: string, rootTaskId: string, childTaskIds: readonly string[], graphItemId: string, revision: number): TimelineItem {
  const now = '2026-10-01T12:00:00.000Z'
  return {
    schemaVersion: 'agent-harness.v2', id: graphItemId, sessionId: 'session-1', turnId, stepId: null, taskId: rootTaskId,
    type: 'task_graph', status: 'streaming', phase: 'commentary', revision,
    content: { schemaVersion: 'agent-harness.v2.task-graph', nodes: childTaskIds.map((childTaskId, index) => ({
      key: `scout-${index + 1}`, templateId: 'scout', goal: `Find ${turnId}`, successCriteria: ['Find candidates'],
      dependsOn: [], depth: 1, taskId: childTaskId,
    })) },
    startedAt: null, completedAt: null, createdAt: now, updatedAt: now, source: 'replay', sequence: null,
  }
}

function objectiveTailorGraph(turnId: string, rootTaskId: string, graphItemId: string, revision: number): TimelineItem {
  return {
    ...graph(turnId, rootTaskId, 'scout-current', graphItemId, revision),
    content: { objectiveTailorProgressHint: {
      schemaVersion: 'agent-harness.v2.objective-tailor-progress-hint.v1', sourceNodeCount: 7, slotCount: 8,
    } },
  }
}

function objectiveTailorProgress(identity: ObjectiveTailorProgressIdentity) {
  return {
    progress: {
      schemaVersion: 'agent-harness.v2.objective-tailor-progress.v1', identity,
      sources: Array.from({ length: 7 }, (_, index) => ({
        ordinal: index + 1, role: index < 3 ? 'scout' : 'analyst', status: index === 0 ? 'completed' : 'pending',
      })),
      slots: Array.from({ length: 8 }, (_, index) => ({ ordinal: index + 1, phase: index === 0 ? 'completed' : 'awaiting_draft' })),
    },
  }
}

function turn(id: string): SupervisorTurnSummary {
  return { id, sessionId: 'session-1', source: 'message', goal: `Goal ${id}`, status: 'failed', revision: 3, activeStepId: null,
    finalItemId: null, createdAt: '2026-10-01T12:00:00.000Z', updatedAt: '2026-10-01T12:00:00.000Z', completedAt: null }
}

function task(id: string, turnId: string, rootTaskId: string, status: string, goal: string): SupervisorTaskSummary {
  return { id, sessionId: 'session-1', turnId, rootTaskId, role: id === rootTaskId ? 'orchestrator' : 'scout',
    taskType: id === rootTaskId ? 'root' : 'scout', status, goal, hasResult: status === 'completed' || status === 'failed' }
}

function writerTask(id: string, turnId: string, rootTaskId: string, version: number): SupervisorTaskSummary {
  return { ...task(id, turnId, rootTaskId, 'completed', 'Saved draft'), role: 'writer', taskType: 'cover_letter_draft',
    artifactRef: { artifactId: 'draft-' + id, version, contentHash: 'sha256:' + 'a'.repeat(64), sourceDigest: 'sha256:' + 'b'.repeat(64) } }
}

function ledger(turnId: string, graphItemId: string, rootTaskId: string, revision: number, goal: string, status: 'completed' | 'failed') {
  const graphIdentity = { sessionId: 'session-1', graphItemId, turnId, rootTaskId, revision }
  return {
    identity: graphIdentity,
    projection: {
      schemaVersion: 'agent-harness.v2.plan-ledger', sessionId: 'session-1', revision, goal,
      nodes: [{ key: 'scout', goal: `Find ${turnId}`, status, resultAvailable: true, evidencePreview: null,
        readiness: 'terminal', dependencies: [] }],
    },
    verificationSummary: { schemaVersion: 1, nodes: [{ status, checks: [{ kind: 'candidate_count_gte', minimum: 1, status }],
      totalCount: 1, passedCount: status === 'completed' ? 1 : 0, failedCount: status === 'failed' ? 1 : 0, unverifiedCount: 0 }] },
  }
}

const oldGraph = graph('turn-old', 'root-old', 'scout-old', 'graph-old', 4)
const currentGraph = graph('turn-current', 'root-current', 'scout-current', 'graph-current', 2)
const currentPlan = { turnId: 'turn-current', lookup: readTaskGraphLookup(currentGraph)! }
const items = [oldGraph, currentGraph]
const turns = [turn('turn-old'), turn('turn-current')]
const tasks = [task('scout-old', 'turn-old', 'root-old', 'failed', 'Old failure'), task('scout-current', 'turn-current', 'root-current', 'completed', 'Current result')]
const oldLedger = ledger('turn-old', 'graph-old', 'root-old', 4, 'HISTORICAL_PLAN_MARKER', 'failed')
const currentLedger = ledger('turn-current', 'graph-current', 'root-current', 2, 'CURRENT_PLAN_MARKER', 'completed')
const oldTurnNode: TaskTreeNode = { id: 'turn:turn-old', kind: 'turn', label: 'Goal turn-old', status: 'failed' }

function view(selectedNodeId?: string, selectedNode?: TaskTreeNode, visibleItems: TimelineItem[] = items,
  visibleTasks: SupervisorTaskSummary[] = tasks, visibleTurns: SupervisorTurnSummary[] = turns, activeTurnProjection?: unknown) {
  return <AgentSupervisorPlanView sessionId="session-1" items={visibleItems} turns={visibleTurns} tasks={visibleTasks} selectedNodeId={selectedNodeId}
    selectedNode={selectedNode} currentPlan={currentPlan} activeTurnProjection={activeTurnProjection} lifecycleRevision={7} onReturnToCurrent={() => undefined} />
}

describe('AgentSupervisorPlanView', () => {
  beforeEach(() => {
    api.calls = []
    api.responses.clear()
    api.responses.set(currentPlan.lookup.url, { data: { tasks: tasks.slice(1), planLedger: currentLedger }, loading: false, error: null, refetch: () => undefined })
  })

  it('renders the exact historical failed plan and verification under a selected-Turn context', () => {
    const url = buildTaskGraphTaskLookupUrl('session-1', items, 'turn-old')!
    api.responses.set(url, { data: { tasks: tasks.filter(row => row.turnId === 'turn-old'), planLedger: oldLedger }, loading: false, error: null, refetch: () => undefined })

    const html = renderToStaticMarkup(view(oldTurnNode.id, oldTurnNode))
    expect(url).toContain('graphItemId=graph-old')
    expect(url).toContain('graphTurnId=turn-old')
    expect(html).toContain('Plan for selected turn')
    expect(html).toContain('Goal turn-old')
    expect(html).toContain('HISTORICAL_PLAN_MARKER')
    expect(html).toContain('Verification: Failed')
    expect(html).toContain('Return to current plan')
    expect(html).not.toContain('CURRENT_PLAN_MARKER')
    expect(api.calls).toContainEqual({ url, enabled: true })
  })

  it('shows only the historical plan draft on explicit selection and clears it on return to the current Objective', () => {
    const oldPreparation = graph('turn-old', 'root-old', 'writer-old', 'graph-old', 4, 'writer')
    const snapshots = [oldPreparation, currentGraph]
    const historyUrl = buildTaskGraphTaskLookupUrl('session-1', snapshots, 'turn-old')!
    const draft = writerTask('writer-old', 'turn-old', 'root-old', 7)
    const savedPlan = ledger('turn-old', 'graph-old', 'root-old', 4, 'HISTORICAL_PLAN_MARKER', 'completed')
    const historicalLedger = { ...savedPlan, projection: { ...savedPlan.projection,
      nodes: [{ ...savedPlan.projection.nodes[0], key: 'writer' }] } }
    api.responses.set(historyUrl, { data: { tasks: [
      draft,
      writerTask('writer-old', 'turn-current', 'root-current', 11),
      writerTask('unreferenced-writer', 'turn-old', 'root-old', 12),
    ], planLedger: historicalLedger },
      loading: false, error: null, refetch: () => undefined })
    const preparation = { ...turns[0]!, source: 'user', status: 'completed', selectedJobId: 'saved-job' }
    const visibleTurns = [preparation, turns[1]!, { ...preparation }]
    let selected: Parameters<typeof supervisorPlanSelectionControls>[0] = null
    const navigation = () => supervisorPlanSelectionControls(selected, 'session-1', value => { selected = value })
    const panel = () => renderToStaticMarkup(view(navigation().selectedId, selected ? oldTurnNode : undefined, snapshots, tasks, visibleTurns))
    expect(panel()).not.toContain('data-selected-job-draft')
    navigation().onSelect(oldTurnNode.id)
    const historical = panel()
    expect(historical).toContain('HISTORICAL_PLAN_MARKER')
    expect(historical).toContain('data-draft-version="7"')
    expect(historical).not.toContain('data-draft-version="11"')
    expect(historical).not.toContain('data-draft-version="12"')
    expect(historical).not.toContain('CURRENT_PLAN_MARKER')

    navigation().onReturnToCurrent()
    const current = panel()
    expect(current).toContain('CURRENT_PLAN_MARKER')
    expect(current).not.toContain('HISTORICAL_PLAN_MARKER')
    expect(current).not.toContain('data-selected-job-draft')
    expect(api.calls).toContainEqual({ url: historyUrl, enabled: true })
    expect(api.calls).toContainEqual({ url: currentPlan.lookup.url, enabled: true })
  })

  it('keeps the selected-plan query available for the maximum persisted graph', () => {
    const childTaskIds = Array.from({ length: 11 }, (_, index) => `old-scout-${index + 1}`)
    const oldGraph = graphWithChildren('turn-old', 'root-old', childTaskIds, 'graph-old', 4)
    const visibleItems = [oldGraph, currentGraph]
    const visibleTasks = [...tasks, ...childTaskIds.map(id => task(id, 'turn-old', 'root-old', 'completed', `Old result ${id}`))]
    const url = buildTaskGraphTaskLookupUrl('session-1', visibleItems, 'turn-old')!
    const html = renderToStaticMarkup(view(oldTurnNode.id, oldTurnNode, visibleItems, visibleTasks))

    expect(new URLSearchParams(url.split('?')[1]).getAll('taskId')).toEqual(['root-old', ...childTaskIds])
    expect(html).toContain('Loading selected plan…')
    expect(html).not.toContain('This selected plan is unavailable.')
    expect(api.calls).toContainEqual({ url, enabled: true })
  })

  it('passes the preparation capability only alongside the exact current verified shortlist', () => {
    const identity = selectedTaskGraphIdentity(items, 'session-1', 'turn-current')!
    const shortlist = { identity, result: { schemaVersion: 1, status: 'completed', items: [
      { jobId: 'job-one', score: 9, evidenceIds: ['read:job:job-one'] },
      { jobId: 'job-two', score: 8, evidenceIds: ['read:job:job-two'] },
    ], failures: [] } }
    api.responses.set(currentPlan.lookup.url, { data: { tasks: tasks.slice(1), planLedger: currentLedger, discoveryShortlist: shortlist },
      loading: false, error: null, refetch: () => undefined })
    const html = renderToStaticMarkup(<AgentSupervisorPlanView sessionId="session-1" items={items} turns={turns} tasks={tasks}
      currentPlan={currentPlan} lifecycleRevision={7}
      onPrepareBatch={async () => ({ turnId: 'batch-turn-started', disposition: 'started' })} onReturnToCurrent={() => undefined} />)

    expect(html).toContain('data-verified-shortlist-controls="true"')
    expect(html).toContain('job-one')
    expect(html).toContain('job-two')
  })

  it('keeps the current plan and historical navigation visible with exact batch progress', () => {
    const batchTurn = { ...turn('turn-current'), status: 'in_progress', selectedJobBatchPreparation: true as const }
    const projection = { activeTurnId: 'turn-current', activeTurn: {
      id: 'turn-current', status: 'in_progress', revision: 3, selectedJobBatchPreparation: true,
    } }
    const current = renderToStaticMarkup(view(undefined, undefined, items, tasks, [turn('turn-old'), batchTurn], projection))
    expect(current).toContain('CURRENT_PLAN_MARKER')
    expect(current).toContain('Loading selected job progress…')

    const historical = renderToStaticMarkup(view(oldTurnNode.id, oldTurnNode, items, tasks, [
      { ...turn('turn-old'), selectedJobBatchPreparation: true as const }, turn('turn-current'),
    ]))
    expect(historical).toContain('Return to current plan')
    expect(historical).toContain('Loading selected job progress…')
  })

  it('wires the V2 progress hint to the exact active Objective Tailor graph identity', () => {
    const tailor = objectiveTailorGraph('turn-current', 'root-tailor', 'graph-tailor', 27)
    const visibleItems = [oldGraph, tailor]
    const identity = { sessionId: 'session-1', turnId: 'turn-current', graphItemId: 'graph-tailor', rootTaskId: 'root-tailor', revision: 27 }
    const url = buildObjectiveTailorProgressUrl(identity)
    api.responses.set(url, { data: objectiveTailorProgress(identity), loading: false, error: null, refetch: () => undefined })
    const html = renderToStaticMarkup(<SessionProvider session={{
      user: { id: 'user-1', name: 'Fixture User', email: 'fixture@example.invalid', image: null, plan: 'free' },
      expires: '2099-01-01T00:00:00.000Z',
    }}>
      {view(undefined, undefined, visibleItems, tasks, turns, {
        activeTurnId: 'turn-current', activeTurn: { id: 'turn-current', status: 'in_progress' },
      })}
    </SessionProvider>)

    expect(html).toContain('Objective tailoring progress')
    expect(html).toContain('Scout 1: Completed')
    expect(html).toContain('Slot 1: Review complete')
    expect(html).not.toContain('root-tailor')
    expect(api.calls).toContainEqual({ url, enabled: true })
  })

  it('reads the active batch once after an exact owned Turn replay and rejects conflicting bindings', () => {
    const olderBatch = { ...turn('turn-old'), selectedJobBatchPreparation: true as const }
    const activeBatch = { ...turn('turn-current'), status: 'in_progress', selectedJobBatchPreparation: true as const }
    const projection = { activeTurnId: activeBatch.id, activeTurn: {
      id: activeBatch.id, sessionId: activeBatch.sessionId, status: activeBatch.status,
      revision: activeBatch.revision, selectedJobBatchPreparation: true,
    } }
    const batchUrl = '/api/agent/sessions/session-1/selected-job-batches/turn-current'
    api.responses.set(batchUrl, { data: {
      sessionId: 'session-1', turnId: 'turn-current',
      source: { sessionId: 'session-1', sourceTurnId: 'source-turn', rootTaskId: 'source-root', graphItemId: 'source-item', graphRevision: 1 },
      graph: { itemId: 'graph-current', rootTaskId: 'root-current', revision: 2 }, status: 'pending',
      jobs: [{ slotId: 'slot-current', jobId: 'job-current', company: 'Current batch fixture', role: 'Analyst', status: 'pending',
        writer: { status: 'pending' }, reviewer: { status: 'pending' } }],
    }, loading: false, error: null, refetch: () => undefined })
    const batchReads = () => api.calls.filter(call => call.enabled && call.url.includes('/selected-job-batches/'))

    const current = renderToStaticMarkup(view(undefined, undefined, items, tasks, [olderBatch, activeBatch, { ...activeBatch }], projection))
    expect(current).toContain('CURRENT_PLAN_MARKER')
    expect(current).toContain('Current batch fixture · Analyst')
    expect(batchReads()).toEqual([{ url: batchUrl, enabled: true }])

    const foreign = { ...activeBatch, sessionId: 'other-session' }
    for (const [rows, activeProjection] of [
      [[olderBatch, activeBatch, { ...activeBatch, revision: activeBatch.revision + 1 }], projection],
      [[olderBatch, foreign], { ...projection, activeTurn: { ...projection.activeTurn, sessionId: foreign.sessionId } }],
    ] as const) {
      api.calls = []
      const unavailable = renderToStaticMarkup(view(undefined, undefined, items, tasks, [...rows], activeProjection))
      expect(unavailable).toContain('CURRENT_PLAN_MARKER')
      expect(unavailable).not.toContain('Current batch fixture · Analyst')
      expect(batchReads()).toEqual([])
    }
  })

  it('suppresses stale session, Turn, graph, or revision responses instead of showing another plan', () => {
    const url = buildTaskGraphTaskLookupUrl('session-1', items, 'turn-old')!
    const identity = selectedTaskGraphIdentity(items, 'session-1', 'turn-old')!
    const mismatches = [
      { ...oldLedger, identity: { ...identity, sessionId: 'session-other' } },
      { ...oldLedger, identity: { ...identity, turnId: 'turn-current' } },
      { ...oldLedger, identity: { ...identity, graphItemId: 'graph-current' } },
      { ...oldLedger, identity: { ...identity, rootTaskId: 'root-current' } },
      { ...oldLedger, identity: { ...identity, revision: 3 } },
    ]
    for (const planLedger of mismatches) {
      api.responses.clear()
      api.responses.set(url, { data: { tasks: [writerTask('scout-old', 'turn-old', 'root-old', 7)], planLedger },
        loading: false, error: null, refetch: () => undefined })
      const html = renderToStaticMarkup(view(oldTurnNode.id, oldTurnNode))
      expect(html).toContain('This selected plan is unavailable.')
      expect(html).not.toContain('HISTORICAL_PLAN_MARKER')
      expect(html).not.toContain('CURRENT_PLAN_MARKER')
      expect(html).not.toContain('data-agent-task-graph-verification=')
      expect(html).not.toContain('data-selected-job-draft')
    }
  })

  it('keeps a dangling explicit selection unavailable and preserves default-current rendering only with no selection', () => {
    const invalid = renderToStaticMarkup(view('task:missing', undefined))
    expect(invalid).toContain('data-plan-inspection-state="unavailable"')
    expect(invalid).toContain('This selected plan is unavailable.')
    expect(invalid).not.toContain('CURRENT_PLAN_MARKER')
    expect(api.calls).toContainEqual({ url: '', enabled: false })
    expect(api.calls.filter(call => call.enabled)).toEqual([{ url: buildTaskGraphTaskLookupUrl('session-1', items, 'turn-current'), enabled: true }])

    api.calls = []
    const current = renderToStaticMarkup(view())
    expect(current).toContain('CURRENT_PLAN_MARKER')
    expect(current).not.toContain('data-agent-plan-inspection=')
    expect(api.calls.some(call => call.url.includes('/selected-job-batches/'))).toBe(false)
    expect(api.calls).toContainEqual({ url: '', enabled: false })

    api.calls = []
    const malformedMarker = renderToStaticMarkup(view(undefined, undefined, items, tasks, turns, {
      activeTurnId: 'turn-current', activeTurn: { id: 'turn-current', status: 'in_progress', revision: 3, selectedJobBatchPreparation: 'true' },
    }))
    expect(malformedMarker).toContain('CURRENT_PLAN_MARKER')
    expect(api.calls.some(call => call.url.includes('/selected-job-batches/'))).toBe(false)
  })

  it('shows a batch only when its exact historical Turn is inspected and marked', () => {
    const batchTurn = { ...turn('turn-old'), selectedJobBatchPreparation: true as const }
    const batchUrl = '/api/agent/sessions/session-1/selected-job-batches/turn-old'
    api.responses.set(batchUrl, { data: {
      sessionId: 'session-1', turnId: 'turn-old',
      source: { sessionId: 'session-1', sourceTurnId: 'source-old', rootTaskId: 'source-root', graphItemId: 'source-graph', graphRevision: 2 },
      graph: { itemId: 'graph-old', rootTaskId: 'root-old', revision: 4 }, status: 'pending',
      jobs: [
        { slotId: 'slot-1', jobId: 'job-1', company: 'Historic One', role: 'Engineer', status: 'pending', writer: { status: 'pending' }, reviewer: { status: 'pending' } },
        { slotId: 'slot-2', jobId: 'job-2', company: 'Historic Two', role: 'Analyst', status: 'pending', writer: { status: 'pending' }, reviewer: { status: 'pending' } },
      ],
    }, loading: false, error: null, refetch: () => undefined })
    const html = renderToStaticMarkup(view(oldTurnNode.id, oldTurnNode, items, tasks, [batchTurn, turns[1]!]))

    expect(html).toContain('Historic One · Engineer')
    expect(api.calls).toContainEqual({ url: batchUrl, enabled: true })
  })

  it('does not carry an older batch into the current plan when a newer ordinary Turn is active', () => {
    const olderBatch = { ...turn('turn-old'), selectedJobBatchPreparation: true as const, createdAt: '2026-09-30T12:00:00.000Z' }
    const currentOrdinary = { ...turn('turn-current'), status: 'in_progress', createdAt: '2026-10-01T12:00:00.000Z' }
    const projection = { activeTurnId: 'turn-current', activeTurn: { id: 'turn-current', status: 'in_progress', revision: 3 } }
    const html = renderToStaticMarkup(view(undefined, undefined, items, tasks, [olderBatch, currentOrdinary], projection))

    expect(html).toContain('CURRENT_PLAN_MARKER')
    expect(html).not.toContain('Selected jobs progress')
    expect(api.calls.some(call => call.url.includes('/selected-job-batches/'))).toBe(false)
  })

  it('falls back to the latest known Turn only when that Turn is itself a batch', () => {
    const olderBatch = { ...turn('turn-old'), selectedJobBatchPreparation: true as const }
    const latestOrdinary = turn('turn-current')
    const noActiveTurn = { activeTurnId: null, activeTurn: null }
    const hidden = renderToStaticMarkup(view(undefined, undefined, items, tasks, [olderBatch, latestOrdinary], noActiveTurn))
    expect(hidden).not.toContain('Selected jobs progress')
    expect(api.calls.some(call => call.url.includes('/selected-job-batches/'))).toBe(false)

    const latestBatch = { ...latestOrdinary, selectedJobBatchPreparation: true as const }
    const shown = renderToStaticMarkup(view(undefined, undefined, items, tasks, [olderBatch, latestBatch], noActiveTurn))
    expect(api.calls.some(call => call.url === '/api/agent/sessions/session-1/selected-job-batches/turn-current')).toBe(true)
  })

  it('does not render a cached response until its exact graph identity is current', () => {
    const url = buildTaskGraphTaskLookupUrl('session-1', items, 'turn-old')!
    api.responses.set(url, { data: { tasks: [], planLedger: currentLedger }, loading: true, error: null, refetch: () => undefined })
    const html = renderToStaticMarkup(view(oldTurnNode.id, oldTurnNode))
    expect(html).toContain('Loading selected plan…')
    expect(html).not.toContain('CURRENT_PLAN_MARKER')
    expect(html).not.toContain('HISTORICAL_PLAN_MARKER')
  })

  it('refreshes the same historical query identity when lifecycle changes', () => {
    const url = buildTaskGraphTaskLookupUrl('session-1', items, 'turn-old')!
    const identity = selectedTaskGraphIdentity(items, 'session-1', 'turn-old')!
    expect(selectedTaskGraphIdentity(items, 'session-1', 'turn-old')).toEqual(identity)
    expect(shouldRefetchSelectedPlan(7, 8, 'selected', url)).toBe(true)
    expect(shouldRefetchSelectedPlan(7, 7, 'selected', url)).toBe(false)
    expect(shouldRefetchSelectedPlan(7, 8, 'current', url)).toBe(false)
    expect(shouldRefetchSelectedPlan(7, 8, 'selected', null)).toBe(false)
    expect(shouldRefetchSelectedPlan(-1, 8, 'selected', url)).toBe(false)
  })

  it('wires return-to-current through the controlled tree selection', () => {
    const updates: Array<{ sessionId: string; id: string } | null> = []
    const selected = supervisorPlanSelectionControls({ sessionId: 'session-1', id: oldTurnNode.id }, 'session-1', value => updates.push(value))
    expect(selected.selectedId).toBe(oldTurnNode.id)
    selected.onReturnToCurrent()
    expect(updates).toEqual([null])
    const cleared = supervisorPlanSelectionControls(updates[0] ?? null, 'session-1', value => updates.push(value))
    const node: TaskTreeNode = { id: oldTurnNode.id, kind: 'turn', label: oldTurnNode.label, status: oldTurnNode.status }
    const html = renderToStaticMarkup(<TaskTreePanel nodes={[node]} selectedId={cleared.selectedId} showHeading={false} onSelect={cleared.onSelect} />)
    expect(cleared.selectedId).toBeUndefined()
    expect(html).not.toContain('aria-current="true"')
  })
})
