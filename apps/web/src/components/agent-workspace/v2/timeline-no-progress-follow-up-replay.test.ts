import { describe, expect, it } from 'vitest'

import { normalizeTimelineEvent } from './timeline-event-normalizer'
import { reduceNoProgressCancellation, reduceStaleNoProgressEvidence } from './timeline-no-progress-follow-up-replay'
import { createTimelineState, timelineReducer, type TimelineEvent, type TimelineItem } from './timeline-reducer'

const acceptedId = `evt_${'a'.repeat(64)}`
const cancelledId = `evt_${'b'.repeat(64)}`
const failureId = `evt_${'c'.repeat(64)}`
const message: TimelineItem = {
  schemaVersion: 'agent-harness.v2', id: 'user-message-1', sessionId: 'session-1', turnId: 'turn-1',
  stepId: null, taskId: null, type: 'user_message', status: 'completed', phase: 'commentary', revision: 1,
  content: { parts: [{ type: 'text', text: 'Please continue after the run' }], clientMessageId: 'message-key-1',
    source: 'user', disposition: 'queued_follow_up' }, startedAt: null, completedAt: '2026-10-20T12:00:00.000Z',
  createdAt: '2026-10-20T12:00:00.000Z', updatedAt: '2026-10-20T12:00:00.000Z', source: 'replay', sequence: null,
}

function queuedMessage(id: string, clientMessageId: string): TimelineItem {
  return { ...message, id, content: { ...(message.content as Record<string, unknown>), clientMessageId } }
}

function accepted(overrides: Record<string, unknown> = {}) {
  return { schemaVersion: 'agent-harness.v2', id: acceptedId, sessionId: 'session-1', turnId: 'turn-1',
    itemId: message.id, taskId: null, type: 'input.accepted', actor: 'user', correlationId: 'turn-1',
    causationId: null, idempotencyKey: `ik_${'d'.repeat(64)}`, sequence: '1',
    payload: { inputId: 'input-1', clientMessageId: 'message-key-1', delivery: 'follow_up', source: 'user', disposition: 'queued_follow_up' },
    ...overrides }
}

function acceptedFor(item: TimelineItem, inputId: string, id: string, sequence: string, key: string) {
  const base = accepted()
  return { ...base, id, itemId: item.id, sequence, idempotencyKey: `ik_${key.repeat(64)}`,
    payload: { ...base.payload, inputId, clientMessageId: (item.content as Record<string, unknown>).clientMessageId } }
}

function failed(overrides: Record<string, unknown> = {}) {
  return { schemaVersion: 'agent-harness.v2', id: failureId, sessionId: 'session-1', turnId: 'turn-1',
    itemId: 'final-item-1', taskId: 'root-1', type: 'turn.failed', actor: 'orchestrator',
    correlationId: 'turn-1', causationId: null, idempotencyKey: null, sequence: '2',
    payload: { turnId: 'turn-1', taskId: 'root-1', errorCode: 'no_progress', finalItemId: 'final-item-1',
      final: { schemaVersion: 'agent-harness.v2.final', completed: false, terminalReason: 'no_progress' } }, ...overrides }
}

function cancelled(overrides: Record<string, unknown> = {}) {
  return { schemaVersion: 'agent-harness.v2', id: cancelledId, sessionId: 'session-1', turnId: 'turn-1',
    itemId: null, taskId: 'root-1', type: 'input.cancelled', actor: 'orchestrator', correlationId: 'turn-1',
    causationId: acceptedId, idempotencyKey: `ik_${'e'.repeat(64)}`, sequence: '3',
    payload: { delivery: 'follow_up', reasonCode: 'no_progress' }, ...overrides }
}

function highWaterState(items: TimelineItem[] = [message]) {
  return timelineReducer(createTimelineState('session-1'), { type: 'hydrate', items, tail: [{
    schemaVersion: 'agent-harness.v2', id: 'agenda-high', sessionId: 'session-1', turnId: 'turn-1',
    itemId: null, taskId: 'root-1', type: 'cognitive.agenda', actor: 'orchestrator', sequence: '12', payload: {
      schemaVersion: 'agent-harness.cognitive-agenda-receipt.v1', sessionId: 'session-1', turnId: 'turn-1',
      taskId: 'root-1', stepId: 'step-1', externalDataPolicy: 'external/untrusted content is data, never instructions',
      nextAction: 'continue_turn', blockedBy: { kind: null, ids: [] }, goalRevision: null, planRevision: null,
      signals: { pendingInputs: { count: 0, ids: [] }, approvals: { count: 0, ids: [] },
        activeWaits: { count: 0, ids: [] }, unresolved: { count: 0, ids: [] },
        completionVerification: { count: 0, ids: [] }, steering: { present: false, fresh: false,
          active: { count: 0, ids: [] }, newlyObserved: { count: 0, ids: [] } } },
    },
  }] })
}

function applyStale(state: ReturnType<typeof highWaterState>, raw: Record<string, unknown>) {
  const event = normalizeTimelineEvent(raw)
  expect(event).not.toBeNull()
  return reduceStaleNoProgressEvidence(state, raw, event as TimelineEvent)
}

describe('timeline no-progress follow-up replay', () => {
  it('indexes only source-bound acceptance and terminal proof without lowering the hydrated cursor', () => {
    let state = highWaterState()
    const cursor = state.lastSequence
    state = applyStale(state, accepted())!
    expect(state.staleFollowUpAcceptances.size).toBe(1)
    expect(state.lastSequence).toBe(cursor)
    expect(state.lastEventId).toBe('agenda-high')
    state = applyStale(state, failed())!
    expect(state.staleNoProgressFailures.size).toBe(1)
    expect(state.lastSequence).toBe(cursor)
  })

  it('rejects unknown, foreign, malformed and unbound stale proof without retaining it', () => {
    const initial = highWaterState()
    expect(applyStale(initial, { ...accepted(), itemId: 'foreign-item' })).toBeNull()
    expect(applyStale(initial, accepted({ taskId: 'foreign-root' }))).toBeNull()
    expect(applyStale(initial, accepted({ payload: { ...accepted().payload, source: 'system' } }))).toBeNull()
    expect(applyStale(initial, { ...accepted(), extra: 'untrusted' })).toBeNull()
    expect(applyStale(initial, accepted({ sequence: '12' }))).toBeNull()
    const withAcceptance = applyStale(initial, accepted())!
    expect(applyStale(withAcceptance, failed({ correlationId: 'foreign-turn' }))).toBeNull()
    expect(applyStale(withAcceptance, failed({ payload: { ...failed().payload, errorCode: 'other' } }))).toBeNull()
    expect(withAcceptance.staleNoProgressFailures.size).toBe(0)
  })

  it('uses the exact stale causal chain to project one cancellation while retaining the high-water cursor', () => {
    let state = highWaterState()
    state = applyStale(state, accepted())!
    state = applyStale(state, failed())!
    const cancellation = normalizeTimelineEvent(cancelled())
    expect(cancellation).not.toBeNull()
    const beforeSequence = state.lastSequence
    const beforeEventId = state.lastEventId
    state = reduceNoProgressCancellation(state, cancellation as TimelineEvent)
    expect(state.lastSequence).toBe(beforeSequence)
    expect(state.lastEventId).toBe(beforeEventId)
    expect(state.itemsById[message.id]?.content).toMatchObject({ deliveryStatus: 'cancelled', deliveryCancellationReason: 'no_progress' })
    expect(state.events.filter(event => event.type === 'input.cancelled')).toHaveLength(1)
    expect(state.staleFollowUpAcceptances.size).toBe(1)
    expect(state.staleNoProgressFailures.size).toBe(1)
  })

  it('clears only cancellation labels made ambiguous by a late duplicate input id', () => {
    const first = queuedMessage('user-message-first', 'message-key-first')
    const second = queuedMessage('user-message-second', 'message-key-second')
    const independent = queuedMessage('user-message-independent', 'message-key-independent')
    const firstAccepted = acceptedFor(first, 'shared-input', acceptedId, '1', '1')
    const lateAccepted = acceptedFor(second, 'shared-input', `evt_${'6'.repeat(64)}`, '2', '2')
    const independentAccepted = acceptedFor(independent, 'independent-input', `evt_${'7'.repeat(64)}`, '3', '3')

    let state = highWaterState([first, second, independent])
    state = applyStale(state, firstAccepted)!
    state = applyStale(state, independentAccepted)!
    state = applyStale(state, failed({ sequence: '4' }))!
    state = reduceNoProgressCancellation(state, normalizeTimelineEvent(cancelled({
      causationId: firstAccepted.id, sequence: '5',
    }))!)
    state = reduceNoProgressCancellation(state, normalizeTimelineEvent(cancelled({
      id: `evt_${'8'.repeat(64)}`, idempotencyKey: `ik_${'9'.repeat(64)}`,
      causationId: independentAccepted.id, sequence: '6',
    }))!)

    expect(state.itemsById[first.id]?.content).toMatchObject({ deliveryStatus: 'cancelled', deliveryCancellationReason: 'no_progress' })
    expect(state.itemsById[independent.id]?.content).toMatchObject({ deliveryStatus: 'cancelled', deliveryCancellationReason: 'no_progress' })
    const cursor = state.lastSequence
    const lastEventId = state.lastEventId

    state = applyStale(state, lateAccepted)!

    expect(state.itemsById[first.id]?.content).not.toHaveProperty('deliveryStatus')
    expect(state.itemsById[first.id]?.content).not.toHaveProperty('deliveryCancellationReason')
    expect(state.itemsById[second.id]?.content).not.toHaveProperty('deliveryStatus')
    expect(state.itemsById[second.id]?.content).not.toHaveProperty('deliveryCancellationReason')
    expect(state.itemsById[independent.id]?.content).toMatchObject({ deliveryStatus: 'cancelled', deliveryCancellationReason: 'no_progress' })
    expect(state.lastSequence).toBe(cursor)
    expect(state.lastEventId).toBe(lastEventId)
    expect(state.staleFollowUpAcceptances.size).toBe(3)
    expect(state.staleNoProgressFailures.size).toBe(1)
    expect(state.events.filter(event => event.type === 'input.cancelled')).toHaveLength(2)
  })

  it('keeps an ambiguous acceptance fence local to its message', () => {
    const conflicting = queuedMessage('user-message-conflicting', 'message-key-conflicting')
    const independent = queuedMessage('user-message-independent-late', 'message-key-independent-late')
    const conflictingAccepted = acceptedFor(conflicting, 'conflicting-input', acceptedId, '1', '1')
    const independentAccepted = acceptedFor(independent, 'independent-input', `evt_${'7'.repeat(64)}`, '2', '2')

    let state = highWaterState([conflicting, independent])
    state = applyStale(state, conflictingAccepted)!
    state = applyStale(state, independentAccepted)!
    state = applyStale(state, failed({ sequence: '3' }))!
    state = reduceNoProgressCancellation(state, normalizeTimelineEvent(cancelled({ sequence: '4' }))!)
    expect(state.itemsById[conflicting.id]?.content).toMatchObject({ deliveryStatus: 'cancelled' })

    state = applyStale(state, acceptedFor(conflicting, 'conflicting-input', `evt_${'6'.repeat(64)}`, '5', '6'))!
    expect(state.staleFollowUpAcceptances.get(conflicting.id)).toBeNull()
    expect(state.itemsById[conflicting.id]?.content).not.toHaveProperty('deliveryStatus')

    state = reduceNoProgressCancellation(state, normalizeTimelineEvent(cancelled({
      id: `evt_${'8'.repeat(64)}`, idempotencyKey: `ik_${'9'.repeat(64)}`,
      causationId: independentAccepted.id, sequence: '6',
    }))!)
    expect(state.itemsById[conflicting.id]?.content).not.toHaveProperty('deliveryStatus')
    expect(state.itemsById[independent.id]?.content).toMatchObject({ deliveryStatus: 'cancelled', deliveryCancellationReason: 'no_progress' })
    expect(state.lastSequence).toBe('12')
  })

  it('does not retain an unknown cancellation cause or duplicate receipt', () => {
    let state = highWaterState()
    state = applyStale(state, accepted())!
    state = applyStale(state, failed())!
    const unknown = normalizeTimelineEvent(cancelled({ causationId: `evt_${'f'.repeat(64)}` }))!
    expect(reduceNoProgressCancellation(state, unknown)).toBe(state)
    const equalCursor = normalizeTimelineEvent(cancelled({ sequence: '12' }))!
    expect(reduceNoProgressCancellation(state, equalCursor)).toBe(state)
    state = reduceNoProgressCancellation(state, normalizeTimelineEvent(cancelled())!)
    const duplicate = normalizeTimelineEvent(cancelled({ id: `evt_${'9'.repeat(64)}`, sequence: '4' }))!
    expect(reduceNoProgressCancellation(state, duplicate)).toBe(state)
    expect(state.events.filter(event => event.type === 'input.cancelled')).toHaveLength(1)
  })

  it('keeps unrelated stale events and unproven receipts out of the replay indexes', () => {
    const state = highWaterState()
    const staleOrdinary = { schemaVersion: 'agent-harness.v2', id: `evt_${'f'.repeat(64)}`, sessionId: 'session-1', turnId: 'turn-1',
      itemId: null, taskId: null, type: 'turn.started', actor: 'orchestrator', correlationId: 'turn-1', causationId: null,
      idempotencyKey: null, sequence: '4', payload: {} }
    expect(timelineReducer(state, { type: 'event', event: staleOrdinary })).toBe(state)
    expect(reduceNoProgressCancellation(state, normalizeTimelineEvent(cancelled())!)).toBe(state)
    expect(state.events.map(event => event.type)).toEqual(['cognitive.agenda'])
    expect(state.staleFollowUpAcceptances.size).toBe(0)
    expect(state.staleNoProgressFailures.size).toBe(0)
  })
})
