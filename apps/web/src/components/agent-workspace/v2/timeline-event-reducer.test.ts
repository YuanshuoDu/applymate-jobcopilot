import { createHash } from 'node:crypto'
import { AGENT_STREAM_SCHEMA_VERSION, TASK_GRAPH_SCHEMA_VERSION } from '@jobcopilot/agent-protocol'
import { describe, expect, it } from 'vitest'

import { itemDto } from '@/app/api/agent/sessions/query-dto'
import { projectPublicEventEnvelope } from '@/lib/agent/session/public-tool-identity'
import { redactStreamEventPayload } from '@/lib/agent/session/stream-redaction'

import { parseCognitiveAgendaReceipt } from './cognitive-agenda-view'
import { buildTaskGraphTaskLookupUrl } from './task-graph-plan-query'
import { createTimelineState, selectTimelineItems, timelineReducer, type TimelineState } from './timeline-reducer'
import { reduceTimelineEvent } from './timeline-event-reducer'

describe('timeline event reducer helper', () => {
  it('projects the same closed follow-up identity from durable SSE and timeline hydration', () => {
    const now = new Date('2026-10-27T12:00:00.000Z')
    const item = {
      schemaVersion: AGENT_STREAM_SCHEMA_VERSION, id: 'follow-up-item', sessionId: 'session-1', turnId: 'turn-1',
      stepId: null, taskId: 'child-1', type: 'user_message', status: 'completed', phase: 'commentary', revision: 0,
      content: { parts: [{ type: 'text', text: 'Narrow the search to Berlin roles' }] },
      startedAt: now.toISOString(), completedAt: now.toISOString(), createdAt: now.toISOString(), updatedAt: now.toISOString(),
    }
    const event = projectPublicEventEnvelope({
      schemaVersion: AGENT_STREAM_SCHEMA_VERSION, id: 'event-1', sessionId: 'session-1', turnId: 'turn-1', itemId: item.id,
      taskId: item.taskId, type: 'input.accepted', actor: 'user', correlationId: 'turn-1', causationId: null,
      idempotencyKey: 'agent-task-follow-up-accepted:session-1:client-1', sequence: '9',
      payload: { messageId: 'message-1', clientMessageId: 'client-1', source: 'user', delivery: 'follow_up',
        disposition: 'queued_follow_up', targetAttemptCount: 2, item },
    })
    const frame = { ...event, payload: redactStreamEventPayload(event.type, event.payload, event) }
    const live = reduceTimelineEvent(createTimelineState('session-1'), frame).itemsById[item.id]
    const hydrated = itemDto({
      ...item, content: { clientMessageId: 'client-1', ...item.content, source: 'user', delivery: 'follow_up',
        disposition: 'queued_follow_up', targetAttemptCount: 2 }, startedAt: now, completedAt: now, createdAt: now, updatedAt: now,
    })
    expect(live?.status).toBe('completed')
    expect(live?.content).toEqual(hydrated.content)
    expect(live?.createdAt).toBe(hydrated.createdAt)
    expect(live?.updatedAt).toBe(hydrated.updatedAt)
    expect(live?.startedAt).toBe(hydrated.startedAt)
    expect(live?.completedAt).toBe(hydrated.completedAt)
    expect(live?.content).toEqual({ parts: [{ type: 'text', text: 'Narrow the search to Berlin roles' }], source: 'user',
      delivery: 'follow_up', disposition: 'queued_follow_up', targetAttemptCount: 2 })
  })

  it('keeps realtime and hydrated order identical for two accepted child follow-ups', () => {
    const makeItem = (id: string, createdAt: string) => ({
      schemaVersion: AGENT_STREAM_SCHEMA_VERSION, id, sessionId: 'session-1', turnId: 'turn-1', stepId: null,
      taskId: 'child-1', type: 'user_message', status: 'completed', phase: 'commentary', revision: 0,
      content: { parts: [{ type: 'text', text: `Follow-up ${id}` }] }, startedAt: createdAt, completedAt: createdAt,
      createdAt, updatedAt: createdAt,
    })
    const first = makeItem('follow-up-first', '2026-10-27T12:00:01.000Z')
    const second = makeItem('follow-up-second', '2026-10-27T12:00:02.000Z')
    const frame = (item: typeof first, sequence: string) => {
      const event = projectPublicEventEnvelope({
        schemaVersion: AGENT_STREAM_SCHEMA_VERSION, id: `event-${item.id}`, sessionId: item.sessionId,
        turnId: item.turnId, itemId: item.id, taskId: item.taskId, type: 'input.accepted', actor: 'user',
        correlationId: item.turnId, causationId: null, idempotencyKey: `ik-${item.id}`, sequence,
        payload: { messageId: `message-${item.id}`, clientMessageId: `client-${item.id}`, source: 'user',
          delivery: 'follow_up', disposition: 'queued_follow_up', targetAttemptCount: 2, item },
      })
      return { ...event, payload: redactStreamEventPayload(event.type, event.payload, event) }
    }
    let realtime = reduceTimelineEvent(createTimelineState('session-1'), frame(first, '1'))
    realtime = reduceTimelineEvent(realtime, frame(second, '2'))
    const toHydratedDto = (item: typeof first) => itemDto({
      ...item, content: { clientMessageId: `client-${item.id}`, ...item.content, source: 'user', delivery: 'follow_up',
        disposition: 'queued_follow_up', targetAttemptCount: 2 }, startedAt: new Date(item.startedAt),
      completedAt: new Date(item.completedAt), createdAt: new Date(item.createdAt), updatedAt: new Date(item.updatedAt),
    })
    const hydrated = timelineReducer(createTimelineState('session-1'), { type: 'hydrate', items: [toHydratedDto(second), toHydratedDto(first)] })
    expect(selectTimelineItems(realtime).map(item => item.id)).toEqual(['follow-up-first', 'follow-up-second'])
    expect(selectTimelineItems(hydrated).map(item => item.id)).toEqual(selectTimelineItems(realtime).map(item => item.id))
    expect(selectTimelineItems(realtime).map(item => item.createdAt)).toEqual(selectTimelineItems(hydrated).map(item => item.createdAt))
  })

  it.each([
    ['session', { sessionId: 'other-session' }, {}],
    ['turn', {}, { turnId: 'other-turn' }],
    ['task', {}, { taskId: 'other-task' }],
    ['item', { itemId: 'other-item' }, {}],
  ] as const)('does not promote a follow-up when the %s identity disagrees', (_label, envelope, nested) => {
    const item = {
      schemaVersion: AGENT_STREAM_SCHEMA_VERSION, id: 'follow-up-item', sessionId: 'session-1', turnId: 'turn-1',
      stepId: null, taskId: 'child-1', type: 'user_message', status: 'completed', phase: 'commentary', revision: 0,
      content: { parts: [{ type: 'text', text: 'Do not misbind' }] },
    }
    const event = {
      schemaVersion: AGENT_STREAM_SCHEMA_VERSION, id: 'event-1', sessionId: 'session-1', turnId: 'turn-1', itemId: item.id,
      taskId: item.taskId, type: 'input.accepted', actor: 'user', correlationId: 'turn-1', sequence: '9',
      payload: { messageId: 'message-1', clientMessageId: 'client-1', source: 'user', delivery: 'follow_up',
        disposition: 'queued_follow_up', targetAttemptCount: 2, item: { ...item, ...nested } },
      ...envelope,
    }
    const next = reduceTimelineEvent(createTimelineState('session-1'), event)
    const stored = next.itemsById[item.id]
    if (stored) {
      expect(stored.content).not.toHaveProperty('targetAttemptCount')
      expect(stored.content).not.toHaveProperty('delivery')
    } else expect(stored).toBeUndefined()
  })

  it('keeps ordinary status events in the shared stream and advances lifecycle revision', () => {
    const state = createTimelineState('session-1')
    const next = reduceTimelineEvent(state, {
      schemaVersion: 'agent-harness.v2', id: 'turn-started', sessionId: 'session-1', turnId: 'turn-1',
      itemId: null, taskId: null, type: 'turn.started', actor: 'orchestrator', sequence: '1', payload: {},
    })

    expect(next.lifecycleRevision).toBe(1)
    expect(next.lastEventId).toBe('turn-started')
    expect(next.events.map(event => event.type)).toEqual(['turn.started'])
  })

  it('preserves ordinary unversioned item deltas without a supervisor refresh', () => {
    const state = createTimelineState('session-1')
    const ordinaryDelta = reduceTimelineEvent(state, {
      schemaVersion: 'agent-harness.v2', id: 'text-delta', sessionId: 'session-1', turnId: 'turn-1',
      itemId: 'message-1', taskId: null, type: 'item.delta', actor: 'orchestrator', sequence: '1',
      payload: { item: {
        schemaVersion: 'agent-harness.v2', id: 'message-1', sessionId: 'session-1', turnId: 'turn-1',
        type: 'agent_message', status: 'streaming', content: { text: 'still streaming' },
      } },
    })

    expect(ordinaryDelta.lifecycleRevision).toBe(0)
    expect(ordinaryDelta.itemsById['message-1']).toMatchObject({ revision: 1, content: { text: 'still streaming' } })
  })

  it('keeps unknown durable facts visible as opaque fallback items', () => {
    const state = createTimelineState('session-1')
    const next = reduceTimelineEvent(state, {
      schemaVersion: 'agent-harness.v2', id: 'custom-event', sessionId: 'session-1', turnId: 'turn-1',
      itemId: null, taskId: null, type: 'custom.event', actor: 'system', sequence: '2', payload: { safe: true },
    })

    expect(next.fallbackItems.map(event => event.id)).toEqual(['custom-event'])
    expect(next.itemsById['unknown:custom-event']?.content).toMatchObject({ eventType: 'custom.event', opaque: true })
  })
})

const sessionId = 'session-live-steering'
const turnId = 'turn-live-steering'
const rootTaskId = `root-${turnId}`
const graphItemId = `task-graph-${createHash('sha256').update(rootTaskId).digest('hex')}`
const previousChild = 'subagent-abcdefab-cdef-4abc-8def-abcdefabcdef'
const replacementChild = 'subagent-abcdefab-cdef-4abc-9def-fedcbafedcba'
const originalStep = 'step-original'
const replacementStep = 'step-replacement'

function graphItem(revision: number, nodeKey: string, childTaskId: string, stepId: string) {
  const createdAt = new Date('2026-10-27T11:59:00.000Z')
  return itemDto({
    id: graphItemId, sessionId, turnId, stepId, taskId: rootTaskId, type: 'task_graph',
    status: 'streaming', phase: null, revision,
    content: { schemaVersion: TASK_GRAPH_SCHEMA_VERSION, nodes: [{
      key: nodeKey, taskId: childTaskId, templateId: 'template-research', goal: 'Review the revised scope',
      successCriteria: ['Summarize fit'], dependsOn: [], depth: 1,
    }] },
    startedAt: createdAt, completedAt: null, createdAt, updatedAt: new Date(createdAt.getTime() + revision * 1000),
  })
}

function publicDelta(sequence: string, taskId: string, payload: unknown, actor: 'orchestrator' | 'system' = 'orchestrator') {
  const event = projectPublicEventEnvelope({
    schemaVersion: AGENT_STREAM_SCHEMA_VERSION, id: `fixture-delta-${sequence}`, sessionId, turnId, itemId: graphItemId,
    taskId, type: 'item.delta', actor, correlationId: turnId, causationId: null, idempotencyKey: null,
    sequence, payload,
  })
  return { ...event, payload: redactStreamEventPayload(event.type, event.payload, event) }
}

function lifecycleDelta(sequence: string, type: string, nodeKey: string, childTaskId: string, item: ReturnType<typeof graphItem>) {
  const event = { type, nodeKey, expectedRevision: item.revision - 1, idempotencyKey: 'fixture-lifecycle-' + sequence }
  const payload = { kind: 'lifecycle', event, revision: item.revision, item }
  const projected = publicDelta(sequence, childTaskId, payload, 'system')
  return { ...projected, payload: projected.payload as typeof payload }
}

const original = graphItem(4, 'original', previousChild, originalStep)
const replacement = graphItem(6, 'replacement', replacementChild, replacementStep)
const cancelDelta = lifecycleDelta('51', 'task.cancelled', 'original', previousChild, { ...original, revision: 5 })
const replacementDelta = publicDelta('52', rootTaskId, {
  kind: 'proposal', fingerprint: 'a'.repeat(64), receipt: {
    status: 'accepted', revision: 6, nodes: [{ key: 'replacement', taskId: replacementChild }], readyTaskIds: [replacementChild],
  },
  revision: 6, item: replacement, content: replacement.content,
  operationKey: `agent.plan.reconciliation:sha256:${'b'.repeat(64)}`, observedRevision: 4,
})
const newChildDelta = lifecycleDelta('53', 'task.started', 'replacement', replacementChild, { ...replacement, revision: 7 })

function hydratePlan(item: ReturnType<typeof graphItem>) {
  const scope = { sessionId, turnId, taskId: rootTaskId, stepId: replacementStep }
  const empty = { count: 0, ids: [] }
  const agenda = parseCognitiveAgendaReceipt({
    schemaVersion: 'agent-harness.cognitive-agenda-receipt.v1', ...scope,
    externalDataPolicy: 'external/untrusted content is data, never instructions', nextAction: 'continue_turn',
    blockedBy: { kind: null, ids: [] }, goalRevision: null, planRevision: 4, signals: {
      pendingInputs: empty, approvals: empty, activeWaits: empty, unresolved: empty, completionVerification: empty,
      steering: { present: false, fresh: false, active: empty, newlyObserved: empty },
    },
  }, scope)
  if (!agenda) throw new Error('Expected a valid pre-replacement agenda')
  return timelineReducer(createTimelineState(sessionId), { type: 'hydrate', items: [item], tail: [{
    schemaVersion: AGENT_STREAM_SCHEMA_VERSION, id: 'fixture-agenda', sessionId, turnId, itemId: null,
    taskId: rootTaskId, type: 'cognitive.agenda', actor: 'orchestrator', sequence: '50', payload: agenda,
  }] })
}

function expectPlan(state: TimelineState, revision: number, childTaskId: string, stepId: string) {
  const items = selectTimelineItems(state)
  expect(items).toHaveLength(1)
  expect(items[0]).toMatchObject({ id: graphItemId, sessionId, turnId, taskId: rootTaskId, revision, stepId })
  const lookup = buildTaskGraphTaskLookupUrl(sessionId, items, turnId)
  expect(lookup).toBeTruthy()
  const query = new URL(lookup!, 'http://fixture.local').searchParams
  expect(query.get('graphItemId')).toBe(graphItemId)
  expect(query.get('graphTurnId')).toBe(turnId)
  expect(query.get('rootTaskId')).toBe(rootTaskId)
  expect(query.get('graphRevision')).toBe(String(revision))
  expect(query.getAll('taskId')).toEqual([rootTaskId, childTaskId])
}

describe('durable TaskGraph revisions', () => {
  it('keeps the hydrated replacement and exact ledger target through older and equal SSE replay', () => {
    const hydrated = hydratePlan(replacement)
    expect(hydrated.lastSequence).toBe('50')
    const afterCancel = timelineReducer(hydrated, { type: 'event', event: cancelDelta })
    expectPlan(afterCancel, 6, replacementChild, replacementStep)
    const afterProposal = timelineReducer(afterCancel, { type: 'event', event: replacementDelta })
    expectPlan(afterProposal, 6, replacementChild, replacementStep)
    expect(afterProposal.itemsById[graphItemId]).toBe(hydrated.itemsById[graphItemId])
    expect(afterProposal.lifecycleRevision).toBe(hydrated.lifecycleRevision)
    expect(afterProposal.lastSequence).toBe('52')

    const updatedAt = '2026-10-27T12:00:00.000Z'
    const refreshed = timelineReducer(afterProposal, { type: 'hydrate', items: [{ ...replacement, updatedAt }] })
    expectPlan(refreshed, 6, replacementChild, replacementStep)
    expect(refreshed.itemsById[graphItemId]?.updatedAt).toBe(updatedAt)
  })

  it('applies the ordered live cancellation, Root replacement and later child lifecycle revisions', () => {
    const hydrated = hydratePlan(original)
    expectPlan(hydrated, 4, previousChild, originalStep)
    const afterCancel = timelineReducer(hydrated, { type: 'event', event: cancelDelta })
    expectPlan(afterCancel, 5, previousChild, originalStep)
    const afterProposal = timelineReducer(afterCancel, { type: 'event', event: replacementDelta })
    expectPlan(afterProposal, 6, replacementChild, replacementStep)
    const afterStart = timelineReducer(afterProposal, { type: 'event', event: newChildDelta })
    expectPlan(afterStart, 7, replacementChild, replacementStep)
    expect(afterStart.lifecycleRevision).toBe(hydrated.lifecycleRevision + 3)
    expect(timelineReducer(afterStart, { type: 'event', event: newChildDelta })).toBe(afterStart)
  })

  it('takes the complete replacement revision when replay misses the intermediate cancellation', () => {
    const state = timelineReducer(hydratePlan(original), { type: 'event', event: replacementDelta })
    expectPlan(state, 6, replacementChild, replacementStep)
  })

  it('can seed a plan from a complete, child-attributed lifecycle delta', () => {
    const state = timelineReducer(createTimelineState(sessionId), { type: 'event', event: newChildDelta })
    expectPlan(state, 7, replacementChild, replacementStep)
    expect(state.lifecycleRevision).toBe(1)
  })

  const { payload: nextPayload } = newChildDelta
  const differentTurn = 'turn-other'
  const otherRoot = 'root-another'
  const nextProposal = {
    kind: 'proposal', fingerprint: 'c'.repeat(64), receipt: {
      status: 'accepted', revision: 7, nodes: [], readyTaskIds: [],
    },
    revision: 7, item: nextPayload.item, content: nextPayload.item.content,
  }
  const proposalFromOtherRoot = publicDelta('53', otherRoot, {
    ...nextProposal, item: { ...nextProposal.item, taskId: otherRoot },
  })
  const proposalFromChild = { ...publicDelta('53', rootTaskId, nextProposal), taskId: replacementChild }

  it.each([
    ['missing durable revision', { ...newChildDelta, payload: { ...nextPayload, revision: undefined } }],
    ['string revision', { ...newChildDelta, payload: { ...nextPayload, revision: '7' } }],
    ['zero revision', { ...newChildDelta, payload: { ...nextPayload, revision: 0, item: { ...nextPayload.item, revision: 0 } } }],
    ['unsafe revision', { ...newChildDelta, payload: {
      ...nextPayload, revision: Number.MAX_SAFE_INTEGER + 1, item: { ...nextPayload.item, revision: Number.MAX_SAFE_INTEGER + 1 },
    } }],
    ['conflicting envelope revision', { ...newChildDelta, revision: 8 }],
    ['conflicting item revision', { ...newChildDelta, payload: { ...nextPayload, item: { ...nextPayload.item, revision: 8 } } }],
    ['foreign Session', { ...newChildDelta, sessionId: 'foreign-session' }],
    ['foreign Turn despite matching envelope', { ...newChildDelta, turnId: differentTurn, payload: {
      ...nextPayload, item: { ...nextPayload.item, turnId: differentTurn },
    } }],
    ['different item ID', { ...newChildDelta, payload: { ...nextPayload, item: { ...nextPayload.item, id: 'graph-other' } } }],
    ['different item for the already-bound Root', { ...newChildDelta, itemId: 'graph-other', payload: {
      ...nextPayload, item: { ...nextPayload.item, id: 'graph-other' },
    } }],
    ['different Root despite matching proposal envelope', proposalFromOtherRoot],
    ['proposal from a child', proposalFromChild],
    ['unbound lifecycle child', { ...newChildDelta, taskId: previousChild }],
    ['lifecycle attributed to the Root as its own child', { ...newChildDelta, taskId: rootTaskId, payload: {
      ...nextPayload, item: { ...nextPayload.item, content: graphItem(7, 'replacement', rootTaskId, replacementStep).content },
    } }],
    ['mismatched lifecycle node', { ...newChildDelta, payload: {
      ...nextPayload, event: { ...nextPayload.event, nodeKey: 'original' },
    } }],
    ['invalid snapshot', { ...newChildDelta, payload: { ...nextPayload, item: { ...nextPayload.item, content: '[REDACTED]' } } }],
  ] as const)('keeps the exact current plan after %s', (_case, event) => {
    const state = hydratePlan(replacement)
    const next = timelineReducer(state, { type: 'event', event })
    expect(next.itemsById[graphItemId]).toBe(state.itemsById[graphItemId])
    expect(next.lifecycleRevision).toBe(state.lifecycleRevision)
    expectPlan(next, 6, replacementChild, replacementStep)
  })
})
