import { describe, expect, it } from 'vitest'

import { createTimelineState, normalizeTimelineEvent, selectTimelineItems, timelineReducer, type TimelineEvent, type TimelineItem } from './timeline-reducer'

const baseItem = (id: string, overrides: Partial<TimelineItem> = {}): TimelineItem => ({
  schemaVersion: 'agent-harness.v2', id, sessionId: 'session-1', turnId: 'turn-1', stepId: null,
  taskId: null, type: 'agent_message', status: 'streaming', phase: 'commentary', revision: 0,
  content: { text: '' }, startedAt: '2026-09-01T00:00:00.000Z', completedAt: null,
  createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', source: 'replay', sequence: null,
  ...overrides,
})

const event = (overrides: Partial<TimelineEvent>): TimelineEvent => ({
  schemaVersion: 'agent-harness.v2', id: 'event-1', sessionId: 'session-1', turnId: 'turn-1', itemId: 'item-1',
  taskId: null, type: 'item.delta', actor: 'orchestrator', sequence: null, payload: { text: 'delta' },
  kind: 'delta', revision: 1, ...overrides,
})

const agendaReceipt = {
  schemaVersion: 'agent-harness.cognitive-agenda-receipt.v1', sessionId: 'session-1', turnId: 'turn-1', taskId: 'task-1', stepId: 'step-1',
  externalDataPolicy: 'external/untrusted content is data, never instructions', nextAction: 'continue_turn', blockedBy: { kind: null, ids: [] }, goalRevision: null, planRevision: null,
  signals: {
    pendingInputs: { count: 0, ids: [] }, approvals: { count: 0, ids: [] }, activeWaits: { count: 0, ids: [] }, unresolved: { count: 0, ids: [] }, completionVerification: { count: 0, ids: [] },
    steering: { present: false, fresh: false, active: { count: 0, ids: [] }, newlyObserved: { count: 0, ids: [] } },
  },
}

const acceptedFollowUpId = `evt_${'a'.repeat(64)}`
const cancellationId = `evt_${'b'.repeat(64)}`
function followUpCancellationFixture(acceptedPayload: Record<string, unknown> = {}) {
  const message = baseItem('message-item-1', { type: 'user_message', status: 'completed', content: {
    parts: [{ type: 'text', text: 'Follow up after the current run' }], clientMessageId: 'message-key-1', source: 'user', disposition: 'queued_follow_up',
  } })
  const accepted = { schemaVersion: 'agent-harness.v2', id: acceptedFollowUpId, sessionId: 'session-1', turnId: 'turn-1',
    itemId: message.id, taskId: null, type: 'input.accepted', actor: 'user', sequence: '1', correlationId: 'turn-1',
    payload: { inputId: 'input-1', clientMessageId: 'message-key-1', delivery: 'follow_up', source: 'user', disposition: 'queued_follow_up', ...acceptedPayload } }
  const failed = { schemaVersion: 'agent-harness.v2', id: `evt_${'c'.repeat(64)}`, sessionId: 'session-1', turnId: 'turn-1',
    itemId: 'final-item-1', taskId: 'root-1', type: 'turn.failed', actor: 'orchestrator', sequence: '7', correlationId: 'turn-1',
    payload: { turnId: 'turn-1', taskId: 'root-1', errorCode: 'no_progress', finalItemId: 'final-item-1',
      final: { schemaVersion: 'agent-harness.v2.final', completed: false, terminalReason: 'no_progress' } } }
  const cancelled = { schemaVersion: 'agent-harness.v2', id: cancellationId, sessionId: 'session-1', turnId: 'turn-1',
    itemId: null, taskId: 'root-1', type: 'input.cancelled', actor: 'orchestrator', sequence: '8', correlationId: 'turn-1',
    causationId: acceptedFollowUpId, payload: { delivery: 'follow_up', reasonCode: 'no_progress' } }
  let state = timelineReducer(createTimelineState('session-1'), { type: 'hydrate', items: [message] })
  state = timelineReducer(state, { type: 'event', event: accepted })
  state = timelineReducer(state, { type: 'event', event: failed })
  return { state, message, accepted, failed, cancelled }
}

describe('timeline reducer', () => {
  it('projects the same message after cold hydration/replay and reconnect after acceptance', () => {
    const seed = followUpCancellationFixture()
    const cold = timelineReducer(seed.state, { type: 'event', event: normalizeTimelineEvent(seed.cancelled) })
    const message = cold.itemsById[seed.message.id]!
    expect(message.status).toBe('completed')
    expect(message.content).toMatchObject({ deliveryStatus: 'cancelled', deliveryCancellationReason: 'no_progress',
      clientMessageId: 'message-key-1', parts: [{ text: 'Follow up after the current run' }] })

    const duplicate = timelineReducer(cold, { type: 'event', event: normalizeTimelineEvent({ ...seed.cancelled,
      id: `evt_${'c'.repeat(64)}`, sequence: '9' }) })
    expect(duplicate.itemsById[seed.message.id]?.content).toEqual(message.content)

    const malformed = timelineReducer(seed.state, { type: 'event', event: normalizeTimelineEvent({ ...seed.cancelled,
      causationId: 'raw-private-event-id' }) })
    expect(malformed.itemsById[seed.message.id]?.content).not.toHaveProperty('deliveryStatus')
  })

  it.each([
    { label: 'foreign cause', patch: { causationId: `evt_${'d'.repeat(64)}` } },
    { label: 'wrong turn', patch: { turnId: 'turn-foreign', correlationId: 'turn-foreign' } },
    { label: 'wrong root', patch: { taskId: 'root-foreign' } },
    { label: 'wrong actor', patch: { actor: 'user' } },
    { label: 'bound item', patch: { itemId: 'message-item-1' } },
    { label: 'unknown event version', patch: { type: 'input.cancelled.v9' } },
    { label: 'wrong reason', patch: { payload: { delivery: 'follow_up', reasonCode: 'interrupt' } } },
    { label: 'extra payload data', patch: { payload: { delivery: 'follow_up', reasonCode: 'no_progress', text: 'private' } } },
  ])('does not mark a follow-up for $label', ({ patch }) => {
    const seed = followUpCancellationFixture()
    const state = timelineReducer(seed.state, { type: 'event', event: { ...seed.cancelled, ...patch, sequence: '9' } })
    expect(state.itemsById[seed.message.id]?.status).toBe('completed')
    expect(state.itemsById[seed.message.id]?.content).not.toHaveProperty('deliveryStatus')
  })

  it('requires the accepted event and user message to agree on the queued follow-up identity', () => {
    const seed = followUpCancellationFixture({ source: 'system' })
    const state = timelineReducer(seed.state, { type: 'event', event: normalizeTimelineEvent({ ...seed.cancelled, sequence: '9' }) })
    expect(state.itemsById[seed.message.id]?.content).not.toHaveProperty('deliveryStatus')
  })

  it('hydrates the durable snapshot and merges transient tail into one indexed projection', () => {
    const state = timelineReducer(createTimelineState('session-1'), {
      type: 'hydrate', items: [baseItem('item-1')], deltas: [event({ payload: { text: 'working' }, revision: 1 })],
    })

    expect(selectTimelineItems(state)).toHaveLength(1)
    expect(state.itemsById['item-1'].content).toEqual({ text: 'working' })
    expect(state.itemsById['item-1'].source).toBe('transient')
  })

  it('maintains canonical event indexes and clears transient state on authoritative completion', () => {
    let state = timelineReducer(createTimelineState('session-1'), {
      type: 'delta', delta: event({ id: 'delta-1', sequence: '1', payload: { text: 'working', toolCallId: 'tool-1' } }),
    })

    expect(state.events).toHaveLength(1)
    expect(state.byId.get('delta-1')).toMatchObject({ id: 'delta-1' })
    expect(state.byTurnId.get('turn-1')?.map(item => item.id)).toEqual(['delta-1'])
    expect(state.byToolCallId.get('tool-1')?.map(item => item.id)).toEqual(['delta-1'])
    expect(state.lastEventId).toBe('delta-1')
    expect(state.transientItems.has('item-1')).toBe(true)

    state = timelineReducer(state, {
      type: 'event', event: event({
        id: 'completed-1', type: 'item.completed', kind: undefined, sequence: '2',
        payload: baseItem('item-1', { status: 'completed', revision: 2, content: { text: 'done' }, source: 'durable' }),
      }),
    })

    expect(state.events.map(item => item.id)).toEqual(['delta-1', 'completed-1'])
    expect(state.transientItems.has('item-1')).toBe(false)
  })

  it('applies a durable item.delta event delivered through the event path', () => {
    let state = timelineReducer(createTimelineState('session-1'), { type: 'replay', items: [baseItem('item-1')] })
    state = timelineReducer(state, { type: 'event', event: event({ kind: undefined, revision: undefined, payload: { itemId: 'item-1', status: 'streaming', content: { text: 'durable delta' } } }) })
    expect(state.itemsById['item-1']).toMatchObject({ revision: 1, content: { text: 'durable delta' } })
    expect(state.processedEventIds['event-1']).toBe(true)
  })

  it('replaces transient content with a completed authoritative item and ignores duplicates/out-of-order regressions', () => {
    let state = timelineReducer(createTimelineState('session-1'), { type: 'replay', items: [baseItem('item-1', { revision: 2 })] })
    state = timelineReducer(state, { type: 'delta', delta: event({ id: 'delta-1', revision: 3, payload: { text: 'partial' } }) })
    const completed = baseItem('item-1', { status: 'completed', revision: 4, content: { text: 'authoritative' }, source: 'durable', sequence: '8', completedAt: '2026-09-01T00:00:01.000Z', updatedAt: '2026-09-01T00:00:01.000Z' })
    state = timelineReducer(state, { type: 'event', event: event({ id: 'event-completed', type: 'item.completed', kind: undefined, revision: undefined, sequence: '8', payload: completed }) })
    state = timelineReducer(state, { type: 'event', event: event({ id: 'event-started-late', type: 'item.started', kind: undefined, sequence: '7', payload: { text: 'old' } }) })
    state = timelineReducer(state, { type: 'event', event: event({ id: 'event-completed', type: 'item.completed', kind: undefined, sequence: '8', payload: completed }) })

    expect(selectTimelineItems(state)).toHaveLength(1)
    expect(state.itemsById['item-1']).toMatchObject({ status: 'completed', content: { text: 'authoritative' }, revision: 4 })
    expect(state.lastSequence).toBe('8')
  })

  it('does not let a stale reconnect snapshot regress newer live evidence', () => {
    let state = timelineReducer(createTimelineState('session-1'), {
      type: 'replay', items: [baseItem('item-1', { revision: 1, sequence: '7', content: { text: 'working' } })],
    })
    const completed = baseItem('item-1', {
      status: 'completed', revision: 2, sequence: '8', content: { text: 'done' },
      completedAt: '2026-09-01T00:00:01.000Z', updatedAt: '2026-09-01T00:00:01.000Z',
    })
    state = timelineReducer(state, { type: 'hydrate', items: [completed] })
    state = timelineReducer(state, {
      type: 'hydrate', items: [baseItem('item-1', { revision: 1, sequence: '7', content: { text: 'working' } })],
    })

    expect(state.itemsById['item-1']).toMatchObject({ status: 'completed', revision: 2, sequence: '8', content: { text: 'done' } })
  })

  it('keeps reconnect non-terminal and safely materializes unknown items', () => {
    let state = timelineReducer(createTimelineState('session-1'), { type: 'connected' })
    state = timelineReducer(state, { type: 'disconnected' })
    state = timelineReducer(state, { type: 'event', event: event({ id: 'future-1', itemId: 'future-item', type: 'future.item.v3', sequence: '12', kind: undefined, payload: { value: 1 } }) })

    expect(state.connection).toBe('reconnecting')
    expect(state.itemsById['future-item']).toMatchObject({ type: 'unknown', status: 'started', source: 'unknown' })
    expect(state.itemsById['future-item'].content).toMatchObject({ eventType: 'future.item.v3', opaque: true })
    expect(state.fallbackItems.map(item => item.id)).toEqual(['future-1'])
  })

  it('treats a valid cognitive agenda as a known no-item event without lifecycle refresh', () => {
    const state = timelineReducer(createTimelineState('session-1'), {
      type: 'event', event: event({ id: 'agenda-1', type: 'cognitive.agenda', itemId: null, taskId: 'task-1', sequence: '9', kind: undefined, payload: agendaReceipt }),
    })

    expect(state.cognitiveAgenda.latest?.nextAction).toBe('continue_turn')
    expect(state.events.map(item => item.id)).toEqual(['agenda-1'])
    expect(state.fallbackItems).toEqual([])
    expect(selectTimelineItems(state)).toEqual([])
    expect(state.lifecycleRevision).toBe(0)
  })

  it('refreshes supervisor data for authoritative child task lifecycle events only', () => {
    const lifecycleTypes = ['task.started', 'task.completed', 'task.interrupted', 'task.failed']
    let state = createTimelineState('session-1')
    for (const [index, type] of lifecycleTypes.entries()) {
      state = timelineReducer(state, {
        type: 'event', event: event({ id: `task-lifecycle-${index}`, type, itemId: null, taskId: 'task-child', sequence: String(index + 1), kind: undefined, payload: { taskId: 'task-child' } }),
      })
    }
    expect(state.lifecycleRevision).toBe(lifecycleTypes.length)
    expect(state.fallbackItems).toEqual([])

    for (const [index, type] of ['task.no_progress', 'task.budget_exhausted'].entries()) {
      state = timelineReducer(state, {
        type: 'event', event: event({ id: `task-diagnostic-${index}`, type, itemId: null, taskId: 'task-child', sequence: String(index + 5), kind: undefined }),
      })
    }
    expect(state.lifecycleRevision).toBe(lifecycleTypes.length)
    expect(state.fallbackItems.map(item => item.id)).toEqual(['task-diagnostic-0', 'task-diagnostic-1'])

    state = timelineReducer(state, {
      type: 'event', event: event({ id: 'task-lifecycle-missing-id', type: 'task.completed', itemId: null, taskId: null, sequence: '7', kind: undefined }),
    })
    expect(state.lifecycleRevision).toBe(lifecycleTypes.length)
    expect(state.fallbackItems.map(item => item.id)).toEqual(['task-diagnostic-0', 'task-diagnostic-1'])
  })

  it('ignores retired plan projection events without adding them to timeline state', () => {
    const state = createTimelineState('session-1')
    const next = timelineReducer(state, { type: 'event', event: {
      schemaVersion: 'agent-harness.v2', id: 'plan-command-1', sessionId: 'session-1', turnId: 'turn-1', itemId: null, taskId: 'task-1',
      type: 'plan.command', actor: 'orchestrator', sequence: '12', payload: { private: 'not projected' },
    } })

    expect(next).not.toBe(state)
    expect(next.lastEventId).toBe('plan-command-1')
    expect(next.lastSequence).toBe('12')
    expect(next.events).toEqual([])
    expect(next.fallbackItems).toEqual([])
    expect(timelineReducer(next, { type: 'event', event: {
      schemaVersion: 'agent-harness.v2', id: 'older-event', sessionId: 'session-1', turnId: 'turn-1', itemId: null, taskId: null,
      type: 'turn.started', actor: 'orchestrator', sequence: '11', payload: {},
    } })).toBe(next)
  })

  it('folds approval facts as lifecycle events without exposing receipt payloads', () => {
    const requested = {
      schemaVersion: 'agent-harness.v2', id: 'approval-requested', sessionId: 'session-1', turnId: 'turn-1', itemId: null, taskId: null,
      type: 'approval.requested', actor: 'orchestrator', sequence: '14', payload: { approvalId: 'approval-1', action: 'submit_application', scopeHash: `sha256:${'a'.repeat(64)}`, revision: 2 },
    }
    const resolved = {
      schemaVersion: 'agent-harness.v2', id: 'approval-resolved', sessionId: 'session-1', turnId: 'turn-1', itemId: null, taskId: null,
      type: 'approval.resolved', actor: 'user', sequence: '15', payload: { approvalId: 'approval-1', action: 'submit_application', scopeHash: `sha256:${'a'.repeat(64)}`, revision: 2 },
    }
    let state = timelineReducer(createTimelineState('session-1'), { type: 'event', event: requested })
    state = timelineReducer(state, { type: 'event', event: resolved })

    expect(state.approvalLedger.projection.approvals).toEqual([{ status: 'resolved', action: 'submit_application', revision: 2 }])
    expect(state.lifecycleRevision).toBe(2)
    expect(state.itemIds).toEqual([])
    expect(JSON.stringify(state.approvalLedger)).not.toContain('scopeHash')
    expect(timelineReducer(state, { type: 'event', event: { ...requested, id: 'approval-duplicate', sequence: '16' } })).toBe(state)
    expect(timelineReducer(state, { type: 'event', event: { ...requested, id: 'approval-malformed', sequence: '17', payload: { ...requested.payload, body: 'raw secret' } } })).toBe(state)
  })

  it('keeps interrupt cancellation as a distinct approval lifecycle status', () => {
    const requested = {
      schemaVersion: 'agent-harness.v2', id: 'cancel-requested', sessionId: 'session-1', turnId: 'turn-1', itemId: null, taskId: null,
      type: 'approval.requested', actor: 'orchestrator', sequence: '18', payload: { approvalId: 'approval-cancelled', action: 'submit_application', scopeHash: `sha256:${'b'.repeat(64)}`, revision: 3 },
    }
    const cancelled = {
      schemaVersion: 'agent-harness.v2', id: 'cancel-resolved', sessionId: 'session-1', turnId: 'turn-1', itemId: 'wait-item-cancelled', taskId: null,
      type: 'approval.resolved', actor: 'system', sequence: '19', payload: {
        waitKind: 'approval', waitId: 'approval-cancelled', itemId: 'wait-item-cancelled', turnId: 'turn-1', toolCallId: 'call-cancelled', outcome: 'cancelled', reason: 'interrupt',
      },
    }
    let state = timelineReducer(createTimelineState('session-1'), { type: 'event', event: requested })
    state = timelineReducer(state, { type: 'event', event: cancelled })

    expect(state.approvalLedger.projection.approvals).toEqual([{ status: 'cancelled', action: 'submit_application', revision: 3 }])
    expect(state.lifecycleRevision).toBe(2)
    expect(state.itemIds).toEqual([])
  })

  it('clears the approval ledger through the normalized live timeline event path', () => {
    const requested = {
      schemaVersion: 'agent-harness.v2', id: 'approval-live-requested', sessionId: 'session-1', turnId: 'turn-1', itemId: null, taskId: null,
      type: 'approval.requested', actor: 'orchestrator', sequence: '1', payload: { approvalId: 'approval-live', action: 'submit_application', revision: 1 },
    }
    const pending = timelineReducer(createTimelineState('session-1'), { type: 'event', event: normalizeTimelineEvent(requested) })
    expect(pending.approvalLedger.projection.pendingCount).toBe(1)
    const resolved = normalizeTimelineEvent({ ...requested, id: 'approval-live-resolved', type: 'approval.resolved', actor: 'user', sequence: '2', payload: { approvalId: 'approval-live', revision: 2 } })
    expect(timelineReducer(pending, { type: 'event', event: { ...resolved, unknown: undefined } })).toBe(pending)
    const settled = timelineReducer(pending, { type: 'event', event: resolved })
    expect(settled.approvalLedger.projection).toMatchObject({ pendingCount: 0, pendingActions: [], approvals: [{ status: 'resolved' }] })
    expect(settled.lifecycleRevision).toBe(2)
  })

  it('maps authoritative question answers to completed without allowing terminal regression', () => {
    const question = {
      schemaVersion: 'agent-harness.v2', id: 'question-item', sessionId: 'session-1', turnId: 'turn-1', stepId: null, taskId: null,
      type: 'question', status: 'started', phase: 'commentary', revision: 0, content: {
        waitKind: 'question', questionId: 'question-1', stage: 'profile', question: 'Choose?', options: [{ value: 'yes', label: 'Yes' }], answerAvailable: false, pending: true,
      }, startedAt: null, completedAt: null, createdAt: '2026-09-15T00:00:00.000Z', updatedAt: '2026-09-15T00:00:00.000Z',
    }
    const answered = {
      schemaVersion: 'agent-harness.v2', id: 'question-answered', sessionId: 'session-1', turnId: 'turn-1', itemId: 'question-item', taskId: null,
      type: 'question.answered', actor: 'user', sequence: '2', correlationId: 'question-1', causationId: 'question-item', idempotencyKey: 'answer-1',
      payload: { waitKind: 'question', waitId: 'question-1', itemId: 'question-item', turnId: 'turn-1', toolCallId: null, status: 'answered', nextTurnRevision: 3, answerAvailable: true },
    }
    let state = timelineReducer(createTimelineState('session-1'), { type: 'hydrate', items: [question] })
    state = timelineReducer(state, { type: 'event', event: answered })
    expect(state.itemsById['question-item']).toMatchObject({ status: 'completed', content: { answerAvailable: true, pending: false } })
    expect(state.itemsById['question-item']?.content).not.toHaveProperty('answer')
    expect(state.lifecycleRevision).toBe(1)
    const regressed = { ...answered, id: 'question-cancelled-late', type: 'question.cancelled', actor: 'system', sequence: '3', payload: { waitKind: 'question', waitId: 'question-1', itemId: 'question-item', toolCallId: null, outcome: 'cancelled', reason: 'interrupt' } }
    expect(timelineReducer(state, { type: 'event', event: regressed })).toBe(state)
  })

  it.each(['question.answered', 'question.cancelled'])('applies normalized %s to live and later hydrated questions', type => {
    const question = baseItem('normalized-question', { type: 'question', status: 'started', content: {
      waitKind: 'question', questionId: 'question-normalized', stage: 'profile', question: 'Choose?', options: [], pending: true, answerAvailable: false,
    } })
    const answered = type === 'question.answered'
    const normalized = normalizeTimelineEvent({
      schemaVersion: 'agent-harness.v2', id: 'normalized-terminal', sessionId: 'session-1', turnId: 'turn-1',
      itemId: question.id, taskId: null, type, actor: answered ? 'user' : 'system', sequence: '2',
      payload: answered
        ? { waitKind: 'question', waitId: 'question-normalized', itemId: question.id, turnId: 'turn-1', toolCallId: null, status: 'answered', nextTurnRevision: 3, answerAvailable: true }
        : { waitKind: 'question', waitId: 'question-normalized', itemId: question.id, toolCallId: null, outcome: 'cancelled', reason: 'interrupt' },
    })
    const initial = timelineReducer(createTimelineState('session-1'), { type: 'hydrate', items: [question] })
    expect(timelineReducer(initial, { type: 'event', event: { ...normalized, unknown: undefined } })).toBe(initial)
    const live = timelineReducer(initial, { type: 'event', event: normalized })
    const late = timelineReducer(timelineReducer(createTimelineState('session-1'), { type: 'event', event: normalized }), { type: 'hydrate', items: [question] })
    for (const state of [live, late]) {
      expect(state.itemsById[question.id]).toMatchObject({ status: answered ? 'completed' : 'interrupted', content: { pending: false, answerAvailable: answered } })
      expect(state.itemsById[question.id].content).not.toHaveProperty('answer')
      expect(state.lifecycleRevision).toBe(1)
      expect(timelineReducer(state, { type: 'replay', items: [question] }).itemsById[question.id].status)
        .toBe(answered ? 'completed' : 'interrupted')
    }
  })

  it('maps interrupt question cancellation to interrupted and rejects a later answer', () => {
    const question = {
      schemaVersion: 'agent-harness.v2', id: 'question-item-2', sessionId: 'session-1', turnId: 'turn-1', stepId: null, taskId: null,
      type: 'question', status: 'started', phase: 'commentary', revision: 0, content: { waitKind: 'question', questionId: 'question-2', stage: 'profile', question: 'Choose?', options: [], answerAvailable: false, pending: true },
      startedAt: null, completedAt: null, createdAt: '2026-09-15T00:00:00.000Z', updatedAt: '2026-09-15T00:00:00.000Z',
    }
    const cancelled = {
      schemaVersion: 'agent-harness.v2', id: 'question-cancelled', sessionId: 'session-1', turnId: 'turn-1', itemId: 'question-item-2', taskId: null,
      type: 'question.cancelled', actor: 'system', sequence: '4', payload: { waitKind: 'question', waitId: 'question-2', itemId: 'question-item-2', toolCallId: null, outcome: 'cancelled', reason: 'interrupt' },
    }
    let state = timelineReducer(createTimelineState('session-1'), { type: 'hydrate', items: [question] })
    state = timelineReducer(state, { type: 'event', event: cancelled })
    expect(state.itemsById['question-item-2']).toMatchObject({ status: 'interrupted', content: { cancelled: true, cancellationReason: 'interrupt', pending: false } })
    const lateAnswer = {
      schemaVersion: 'agent-harness.v2', id: 'question-answered-late', sessionId: 'session-1', turnId: 'turn-1', itemId: 'question-item-2', taskId: null,
      type: 'question.answered', actor: 'user', sequence: '5', payload: { waitKind: 'question', waitId: 'question-2', itemId: 'question-item-2', turnId: 'turn-1', toolCallId: null, status: 'answered', nextTurnRevision: 4, answerAvailable: true },
    }
    expect(timelineReducer(state, { type: 'event', event: lateAnswer })).toBe(state)
  })

  it('records an ID-only question start without materializing an unknown item', () => {
    const stub = {
      schemaVersion: 'agent-harness.v2', id: 'question-started', sessionId: 'session-1', turnId: 'turn-1',
      itemId: 'question-item', taskId: null, type: 'item.started', actor: 'orchestrator', sequence: '20',
      payload: { itemId: 'question-item', waitKind: 'question', questionId: 'question-1', toolCallId: null },
    }

    const state = timelineReducer(createTimelineState('session-1'), { type: 'event', event: stub })

    expect(state.events.map(entry => entry.id)).toEqual(['question-started'])
    expect(state.itemIds).toEqual([])
    expect(state.fallbackItems).toEqual([])
  })

  it('does not apply a terminal fact to a newer canonical question snapshot', () => {
    const terminal = {
      schemaVersion: 'agent-harness.v2', id: 'question-answered', sessionId: 'session-1', turnId: 'turn-1',
      itemId: 'question-item', taskId: null, type: 'question.answered', actor: 'user', sequence: '19',
      payload: {
        waitKind: 'question', waitId: 'question-1', itemId: 'question-item', turnId: 'turn-1', toolCallId: null,
        status: 'answered', nextTurnRevision: 1, answerAvailable: true,
      },
    }
    const question = {
      schemaVersion: 'agent-harness.v2', id: 'question-item', sessionId: 'session-1', turnId: 'turn-1', stepId: null, taskId: null,
      type: 'question', status: 'started', phase: 'commentary', revision: 0, sequence: '20', content: {
        waitKind: 'question', questionId: 'question-1', stage: 'profile', question: 'Choose?', options: [{ value: 'yes', label: 'Yes' }],
        answerAvailable: false, pending: true,
      }, startedAt: null, completedAt: null, createdAt: '2026-09-15T00:00:00.000Z', updatedAt: '2026-09-15T00:00:00.000Z',
    }

    let state = timelineReducer(createTimelineState('session-1'), { type: 'event', event: terminal })
    state = timelineReducer(state, { type: 'hydrate', items: [question] })

    expect(state.itemsById['question-item']).toMatchObject({ status: 'started', content: { pending: true, answerAvailable: false } })
  })

  it('keeps canonical root and child agenda projections isolated', () => {
    const childReceipt = { ...agendaReceipt, taskId: 'task-child', nextAction: 'await_children' }
    let state = timelineReducer(createTimelineState('session-1'), {
      type: 'event', event: event({ id: 'agenda-root', type: 'cognitive.agenda', itemId: null, taskId: 'task-1', sequence: '9', kind: undefined, payload: agendaReceipt }),
    })
    state = timelineReducer(state, {
      type: 'event', event: event({ id: 'agenda-child', type: 'cognitive.agenda', itemId: null, taskId: 'task-child', sequence: '10', kind: undefined, payload: childReceipt }),
    })

    expect(state.cognitiveAgenda.latest?.taskId).toBe('task-child')
    expect(state.cognitiveAgenda.scoped.map(entry => entry.taskId)).toEqual(['task-child', 'task-1'])
    expect(state.lifecycleRevision).toBe(0)
    expect(selectTimelineItems(state)).toEqual([])
  })

  it('folds durable steering markers as known non-lifecycle events without rendering items', () => {
    const markerPayload = (kind: 'observed' | 'applied') => ({
      schemaVersion: 'agent-harness.steering-marker.v1', kind, status: kind, sessionId: 'session-1', turnId: 'turn-1',
      taskId: 'task-1', stepId: 'step-1', inputId: 'input-1', idempotencyKey: 'steering-marker:session-1:turn-1:input-1',
      obligationId: 'obligation-1', goalRevision: 1, planRevision: 1, acceptedSequence: '1',
    })
    const marker = (id: string, sequence: string, kind: 'observed' | 'applied') => ({
      schemaVersion: 'agent-harness.v2', id, sessionId: 'session-1', turnId: 'turn-1', itemId: null, taskId: 'task-1',
      type: 'agent.steering.marker', actor: 'system', sequence, payload: markerPayload(kind),
    })

    let state = timelineReducer(createTimelineState('session-1'), { type: 'event', event: marker('marker-observed', '1', 'observed') })
    state = timelineReducer(state, { type: 'event', event: marker('marker-applied', '2', 'applied') })

    expect(state.steeringMarkers).toMatchObject({ observedCount: 1, appliedCount: 1, activeCount: 0 })
    expect(state.events.map(item => item.id)).toEqual(['marker-observed', 'marker-applied'])
    expect(state.fallbackItems).toEqual([])
    expect(selectTimelineItems(state)).toEqual([])
    expect(state.lifecycleRevision).toBe(0)
  })

  it('does not change state when a marker conflicts or arrives from another session', () => {
    const observed = {
      schemaVersion: 'agent-harness.v2', id: 'marker-observed', sessionId: 'session-1', turnId: 'turn-1', itemId: null, taskId: 'task-1',
      type: 'agent.steering.marker', actor: 'system', sequence: '1', payload: {
        schemaVersion: 'agent-harness.steering-marker.v1', kind: 'observed', status: 'observed', sessionId: 'session-1', turnId: 'turn-1',
        taskId: 'task-1', stepId: 'step-1', inputId: 'input-1', idempotencyKey: 'steering-marker:session-1:turn-1:input-1', obligationId: null,
        goalRevision: 1, planRevision: null, acceptedSequence: '1',
      },
    }
    const state = timelineReducer(createTimelineState('session-1'), { type: 'event', event: observed })
    const conflict = timelineReducer(state, { type: 'event', event: { ...observed, id: 'marker-conflict', sequence: '2', payload: { ...observed.payload, goalRevision: 2 } } })
    const foreign = timelineReducer(state, { type: 'event', event: { ...observed, id: 'marker-foreign', sessionId: 'session-2', payload: { ...observed.payload, sessionId: 'session-2', idempotencyKey: 'steering-marker:session-2:turn-1:input-1' } } })
    expect(conflict).toBe(state)
    expect(foreign).toBe(state)
  })

  it('produces the same state for replay and live delivery across deterministic event logs', () => {
    const items = [baseItem('item-1')]
    const logs: TimelineEvent[][] = [
      [],
      [event({ id: 'started-1', type: 'item.started', kind: undefined, sequence: '1', payload: { item: baseItem('item-1', { status: 'started' }) } })],
      [
        event({ id: 'delta-1', revision: 1, sequence: '3', payload: { text: 'hello' } }),
        event({ id: 'completed-1', type: 'item.completed', kind: undefined, sequence: '4', payload: baseItem('item-1', { status: 'completed', revision: 1, content: { text: 'hello' }, source: 'durable' }) }),
      ],
      [event({ id: 'unknown-1', type: 'future.item.v3', itemId: null, sequence: '5', kind: undefined, payload: { value: 1 } })],
    ]

    for (const events of logs) {
      const replay = timelineReducer(createTimelineState('session-1'), { type: 'hydrate', items, tail: events })
      let live = timelineReducer(createTimelineState('session-1'), { type: 'replay', items })
      for (const current of events) {
        live = timelineReducer(live, current.kind ? { type: 'delta', delta: current } : { type: 'event', event: current })
      }
      expect(live).toEqual(replay)
    }
  })

  it('replaces a snapshot and requests recovery when a delta has a revision gap', () => {
    let state = timelineReducer(createTimelineState('session-1'), { type: 'replay', items: [baseItem('item-1', { revision: 1, content: { text: 'old', stale: true } })] })
    state = timelineReducer(state, { type: 'delta', delta: event({ id: 'delta-gap', revision: 3, baseRevision: 2, payload: { content: { text: 'gap' } } }) })
    expect(state.snapshotRequired).toBe(true)
    expect(state.itemsById['item-1'].content).toEqual({ text: 'old', stale: true })

    state = timelineReducer(state, { type: 'delta', delta: event({ id: 'snapshot-2', kind: 'snapshot', revision: 2, baseRevision: 0, payload: { content: { text: 'fresh' } } }) })
    expect(state.snapshotRequired).toBe(false)
    expect(state.itemsById['item-1'].content).toEqual({ text: 'fresh' })
  })
})
