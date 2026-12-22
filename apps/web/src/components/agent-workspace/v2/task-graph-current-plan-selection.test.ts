import { describe, expect, it } from 'vitest'

import { selectCurrentTaskGraph } from './task-graph-current-plan-selection'
import type { SupervisorTurnSummary } from './task-tree-projection'
import { createTimelineState, selectTimelineItems, timelineReducer, type TimelineItem } from './timeline-reducer'

const sessionId = 'owned-session', priorId = 'prior-material-turn', objectiveId = 'current-objective-turn'
const priorTime = '2026-10-01T10:00:00.000Z', objectiveTime = '2026-10-01T11:00:00.000Z'
const streamSchema = 'agent-harness.v2'

function turn(id: string, createdAt: string, overrides: Partial<SupervisorTurnSummary> = {}): SupervisorTurnSummary {
  return { id, sessionId, source: 'user', goal: id, status: 'completed', revision: 3, activeStepId: null,
    finalItemId: null, createdAt, updatedAt: createdAt, completedAt: createdAt, ...overrides }
}

function graph(turnId: string, revision: number, overrides: Partial<TimelineItem> = {}): TimelineItem {
  return { schemaVersion: streamSchema, id: 'graph-' + turnId, sessionId, turnId, stepId: 'plan-step', taskId: 'root-' + turnId,
    type: 'task_graph', status: 'streaming', phase: null, revision, createdAt: priorTime, updatedAt: objectiveTime,
    startedAt: priorTime, completedAt: null, source: 'replay', sequence: null,
    content: { schemaVersion: 'agent-harness.v2.task-graph', nodes: [{ key: 'scout', taskId: 'child-' + turnId, templateId: 'scout',
      goal: 'Find roles', successCriteria: ['Verify results'], dependsOn: [], depth: 1 }] }, ...overrides }
}

function message(turnId: string, sequence: string | null, createdAt = priorTime, overrides: Partial<TimelineItem> = {}): TimelineItem {
  return { ...graph(turnId, 1), id: 'message-' + turnId, stepId: null, taskId: null, type: 'user_message', status: 'completed',
    content: { parts: [{ type: 'text', text: 'Prepare a cover letter draft for the selected job.' }] }, sequence, createdAt, ...overrides }
}

function accept(turnId: string, sequence: string, disposition = 'started', delivery = disposition === 'started' ? 'follow_up' : 'steer', receiptSuffix = '') {
  return { schemaVersion: streamSchema, sessionId, turnId, id: 'acceptance-' + sequence, itemId: 'message-' + turnId + receiptSuffix, taskId: null,
    type: 'input.accepted', actor: 'user', sequence, payload: { clientMessageId: 'request-' + turnId + receiptSuffix, inputId: 'input-' + turnId + receiptSuffix,
      source: 'user', disposition, delivery } }
}

const ownPrior = turn(priorId, priorTime, { selectedJobId: 'saved-job' })
const objective = turn(objectiveId, objectiveTime)
const priorGraph = graph(priorId, 200, { updatedAt: '2026-10-09T12:00:00.000Z' })
const currentGraph = graph(objectiveId, 6)
const active = (id = objectiveId) => ({ activeTurnId: id, activeTurn: { id, sessionId, status: 'in_progress', revision: 4, canSteerLocation: true } })
function runningRootProjection(id = objectiveId, targetSessionId = sessionId, activeId = id) {
  const running = turn(id, objectiveTime, { sessionId: targetSessionId, status: 'in_progress', revision: 4, completedAt: null })
  return { activeTurnId: activeId, activeTurn: { id: activeId, sessionId: targetSessionId, status: 'in_progress', revision: 4,
    canSteerLocation: false }, currentRunningRootTarget: { turn: running, rootTaskId: 'root-' + id } }
}
const input = { sessionId, turns: [ownPrior, objective], items: [priorGraph, currentGraph], activeTurnProjection: undefined, acceptedPreparation: null }

describe('current plan from the owned Turn order', () => {
  it.each(['in_progress', 'completed'])('chooses the verified newer Objective while it is %s', status => {
    const result = selectCurrentTaskGraph({ ...input, turns: [{ ...objective, status }, ownPrior],
      items: [...input.items, message(priorId, '99')],
      activeTurnProjection: status === 'in_progress' ? active() : { activeTurnId: null, activeTurn: null } })
    expect(result?.lookup?.identity).toEqual({ sessionId, turnId: objectiveId, rootTaskId: currentGraph.taskId, graphItemId: currentGraph.id, revision: 6 })
    expect(new URL(result!.lookup!.url, 'http://fixture.invalid').searchParams.get('graphTurnId')).toBe(objectiveId)
  })

  it('lets an owned native active Objective identify an off-page graph without a preparation ACK', () => {
    const result = selectCurrentTaskGraph({ ...input, turns: [ownPrior], activeTurnProjection: active() })
    expect(result?.lookup?.identity.turnId).toBe(objectiveId)
    expect(selectCurrentTaskGraph({ ...input, turns: [ownPrior], activeTurnProjection: {
      ...active(), activeTurn: { ...active().activeTurn, sessionId: 'other-session' },
    } })).toBeNull()
  })

  it('waits for the exact active Objective Root while its graph is absent and location steering is unavailable', () => {
    const projection = runningRootProjection()
    const runningTurn = projection.currentRunningRootTarget.turn
    expect(selectCurrentTaskGraph({ ...input, turns: [ownPrior, runningTurn], items: [priorGraph], activeTurnProjection: projection }))
      .toEqual({ turnId: objectiveId, lookup: null })
  })

  it('does not read a running graph whose Root differs from the authenticated current target', () => {
    const projection = runningRootProjection()
    const runningTurn = projection.currentRunningRootTarget.turn
    expect(selectCurrentTaskGraph({ ...input, turns: [ownPrior, runningTurn], items: [priorGraph, currentGraph], activeTurnProjection: projection })
      ?.lookup?.identity.rootTaskId).toBe(projection.currentRunningRootTarget.rootTaskId)
    expect(selectCurrentTaskGraph({ ...input, turns: [ownPrior, runningTurn],
      items: [priorGraph, graph(objectiveId, 6, { taskId: 'other-root' })], activeTurnProjection: projection }))
      .toEqual({ turnId: objectiveId, lookup: null })
    expect(selectCurrentTaskGraph({ ...input, turns: [ownPrior, runningTurn],
      items: [priorGraph, graph(objectiveId, 5, { taskId: 'other-root' }), currentGraph], activeTurnProjection: projection }))
      .toEqual({ turnId: objectiveId, lookup: null })
  })

  it.each(['accepted event without the message item', 'accepted event merged into a hydrated message'] as const)
    ('waits for a completed newer user Turn with one exact %s when its graph is absent', kind => {
    const hydratedItems = kind === 'accepted event without the message item' ? [priorGraph]
      : [priorGraph, message(objectiveId, null, objectiveTime)]
    const state = timelineReducer(timelineReducer(createTimelineState(sessionId), { type: 'hydrate', items: hydratedItems }),
      { type: 'event', event: accept(objectiveId, '40') })
    const startedItems = selectTimelineItems(state)
    if (kind === 'accepted event merged into a hydrated message') {
      expect(startedItems.find(item => item.turnId === objectiveId)).toMatchObject({ type: 'user_message', source: 'durable', sequence: '40',
        content: { clientMessageId: 'request-' + objectiveId, delivery: 'follow_up', disposition: 'started', inputId: 'input-' + objectiveId, source: 'user' } })
    }
    expect(selectCurrentTaskGraph({ ...input, turns: [ownPrior, objective], items: startedItems }))
      .toEqual({ turnId: objectiveId, lookup: null })
  })

  it('does not use ambiguous started receipts to replace the current graph', () => {
    const textTurn = turn('ambiguous-start-turn', objectiveTime)
    let state = timelineReducer(createTimelineState(sessionId), { type: 'hydrate', items: [priorGraph] })
    state = timelineReducer(state, { type: 'event', event: accept(textTurn.id, '50', 'started', 'follow_up', '-first') })
    state = timelineReducer(state, { type: 'event', event: accept(textTurn.id, '51', 'started', 'follow_up', '-second') })
    const items = selectTimelineItems(state)
    expect(items.filter(item => item.type === 'unknown' && item.turnId === textTurn.id)).toHaveLength(2)
    expect(selectCurrentTaskGraph({ ...input, turns: [ownPrior, textTurn], items })?.lookup?.identity.turnId)
      .toBe(priorId)
  })

  it.each(['foreign target session', 'target conflicts with active Turn'] as const)('fails closed for a %s', conflict => {
    const projection = conflict === 'foreign target session'
      ? runningRootProjection(objectiveId, 'other-session')
      : runningRootProjection(objectiveId, sessionId, 'different-active-turn')
    expect(selectCurrentTaskGraph({ ...input, turns: [ownPrior, objective], items: [priorGraph], activeTurnProjection: projection }))
      .toBeNull()
  })

  it.each(['text-only Turn', 'started steer input', 'steer acceptance'] as const)('does not let a %s replace the current graph', kind => {
    const textTurn = turn('text-only-turn', objectiveTime)
    const hydrated = timelineReducer(createTimelineState(sessionId), { type: 'hydrate', items: [priorGraph] })
    const items = kind === 'text-only Turn'
      ? timelineReducer(hydrated, { type: 'hydrate', items: [message(textTurn.id, null, objectiveTime)] })
      : timelineReducer(hydrated, { type: 'event', event: accept(textTurn.id, '50', kind === 'started steer input' ? 'started' : 'steered', 'steer') })
    expect(selectCurrentTaskGraph({ ...input, turns: [ownPrior, textTurn], items: selectTimelineItems(items) })?.lookup?.identity.turnId)
      .toBe(priorId)
  })

  it('keeps the newer Objective when the same owned Turn page is replayed', () => {
    const sameRevision = { ...currentGraph, revision: priorGraph.revision }
    const repeated = { ...input, items: [priorGraph, sameRevision],
      turns: [ownPrior, objective, { ...ownPrior }, { ...objective }] }
    expect(selectCurrentTaskGraph(repeated)?.lookup?.identity).toMatchObject({
      turnId: objectiveId, graphItemId: sameRevision.id, revision: priorGraph.revision,
    })
    expect(selectCurrentTaskGraph({ ...repeated, turns: [...repeated.turns, { ...ownPrior, createdAt: objectiveTime }] })).toBeNull()
  })

  it('uses the exact started input after replay when a retained older ACK is off-page', () => {
    const hydrated = timelineReducer(createTimelineState(sessionId), { type: 'hydrate', items: input.items })
    const resumed = timelineReducer(hydrated, { type: 'event', event: accept(objectiveId, '40') })
    const result = selectCurrentTaskGraph({ ...input, items: selectTimelineItems(resumed), turns: [objective],
      acceptedPreparation: { sessionId, turnId: priorId, sequence: '10' } })
    expect(result?.lookup?.identity.turnId).toBe(objectiveId)
  })

  it('uses a scoped restored message without a sequence to prove the ACK Turn predates the later completed Turn', () => {
    const ack = { sessionId, turnId: priorId, sequence: '10' }
    const result = selectCurrentTaskGraph({ ...input, items: [...input.items, message(priorId, null)],
      turns: [objective], acceptedPreparation: ack })
    expect(result?.lookup?.identity.turnId).toBe(objectiveId)
    expect(selectCurrentTaskGraph({ ...input, items: [...input.items, message(priorId, null, '1970-01-01T00:00:00.000Z')],
      turns: [objective], acceptedPreparation: ack })).toEqual({ turnId: priorId, lookup: null })
  })

  it('prefers the exact start sequence when durable Turn dates tie', () => {
    const hydrated = timelineReducer(createTimelineState(sessionId), { type: 'hydrate', items: input.items })
    const acceptedObjective = timelineReducer(hydrated, { type: 'event', event: accept(objectiveId, '40') })
    const result = selectCurrentTaskGraph({ ...input, items: selectTimelineItems(acceptedObjective),
      turns: [{ ...ownPrior, status: 'in_progress' }, { ...objective, createdAt: priorTime }],
      activeTurnProjection: active(priorId), acceptedPreparation: { sessionId, turnId: priorId, sequence: '10' } })
    expect(result?.lookup?.identity.turnId).toBe(objectiveId)
  })

  it('holds a new exact off-page preparation for its own graph, even after an old Turn gets a later steer', () => {
    const preparation = { sessionId, turnId: 'new-preparation', sequence: '50' }
    const replay = timelineReducer(createTimelineState(sessionId), { type: 'hydrate', items: [currentGraph, message(objectiveId, '40', objectiveTime)] })
    const lateSteer = timelineReducer(replay, { type: 'event', event: accept(objectiveId, '60', 'steered') })
    const selected = { ...input, items: selectTimelineItems(replay), turns: [objective], activeTurnProjection: active(), acceptedPreparation: preparation }
    expect(selectCurrentTaskGraph(selected)).toEqual({ turnId: preparation.turnId, lookup: null })
    expect(selectCurrentTaskGraph({ ...selected, items: selectTimelineItems(lateSteer) })).toEqual({ turnId: preparation.turnId, lookup: null })
    const graphReady = selectCurrentTaskGraph({ ...selected, items: [...selected.items, graph(preparation.turnId, 1)] })
    expect(graphReady?.lookup?.identity.turnId).toBe(preparation.turnId)
  })

  it('does not open an unordered older ACK graph or use a foreign ACK', () => {
    const ack = { sessionId, turnId: priorId, sequence: '10' }
    expect(selectCurrentTaskGraph({ ...input, turns: [objective], acceptedPreparation: ack }))
      .toEqual({ turnId: priorId, lookup: null })
    expect(selectCurrentTaskGraph({ ...input, acceptedPreparation: { ...ack, sessionId: 'foreign-session' } })?.lookup?.identity.turnId)
      .toBe(objectiveId)
  })

  it('ignores a later text match but holds the plan for an owned newer preparation start', () => {
    const next = turn('next-turn', '2026-10-01T12:00:00.000Z', { status: 'in_progress' })
    const data = { ...input, items: [...input.items, message(next.id, '90')], turns: [...input.turns, next] }
    expect(selectCurrentTaskGraph(data)?.lookup?.identity.turnId).toBe(objectiveId)
    expect(selectCurrentTaskGraph({ ...data, turns: [...input.turns, { ...next, selectedJobId: 'next-job' }] }))
      .toEqual({ turnId: next.id, lookup: null })
  })

  it.each([
    { name: 'malformed', graph: { ...currentGraph, content: null } },
    { name: 'invalid root', graph: { ...currentGraph, taskId: null } },
    { name: 'duplicate item ID', graph: { ...currentGraph, id: priorGraph.id } },
  ])('does not fall back to another Turn for a $name current graph', ({ graph: unusable }) => {
    expect(selectCurrentTaskGraph({ ...input, items: [priorGraph, unusable] })).toEqual({ turnId: objectiveId, lookup: null })
  })

  it('rejects same-Turn duplicates and keeps foreign snapshots out of the selected graph', () => {
    expect(selectCurrentTaskGraph({ ...input, items: [...input.items, { ...currentGraph, id: 'conflicting-graph' }] }))
      .toEqual({ turnId: objectiveId, lookup: null })
    const foreign = graph('foreign-turn', 500, { sessionId: 'other-session' })
    expect(selectCurrentTaskGraph({ ...input, items: [...input.items, foreign] })?.lookup?.identity.turnId).toBe(objectiveId)
  })
})
