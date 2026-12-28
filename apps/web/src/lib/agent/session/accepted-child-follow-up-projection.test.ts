import { describe, expect, it } from 'vitest'
import { AGENT_STREAM_SCHEMA_VERSION } from '@jobcopilot/agent-protocol'
import { isRejectedChildFollowUpCandidate, projectAcceptedChildFollowUp, type AcceptedChildFollowUpIdentity } from './accepted-child-follow-up-projection'

const identity: AcceptedChildFollowUpIdentity = {
  sessionId: 'session-follow-up', turnId: 'turn-follow-up', itemId: 'item-follow-up', taskId: 'child-follow-up',
  actor: 'user', correlationId: 'turn-follow-up',
}

function payload(text = 'Focus on backend roles') {
  return {
    messageId: 'private-message-id', clientMessageId: 'private-client-id', source: 'user', delivery: 'follow_up',
    disposition: 'queued_follow_up', targetAttemptCount: 2,
    item: {
      schemaVersion: AGENT_STREAM_SCHEMA_VERSION, id: identity.itemId, sessionId: identity.sessionId, turnId: identity.turnId,
      stepId: null, taskId: identity.taskId, type: 'user_message', status: 'completed', phase: 'commentary', revision: 0,
      content: { parts: [{ type: 'text', text }] }, startedAt: '2026-10-27T12:00:00.000Z',
      completedAt: '2026-10-27T12:00:00.000Z', createdAt: '2026-10-27T12:00:00.000Z', updatedAt: '2026-10-27T12:00:00.000Z',
    },
  }
}

describe('accepted child follow-up projection', () => {
  it('closes task-bound accepted child items regardless of optional markers and keeps root events separate', () => {
    expect(isRejectedChildFollowUpCandidate('input.accepted', payload(), identity)).toBe(true)
    expect(isRejectedChildFollowUpCandidate('input.accepted', { privateExtra: 'x' }, identity)).toBe(true)
    expect(isRejectedChildFollowUpCandidate('input.accepted', { item: { type: 'user_message', taskId: identity.taskId }, targetAttemptCount: 'invalid' }, identity)).toBe(true)
    const rootPayload = { inputId: 'root-input', clientMessageId: 'root-client', delivery: 'follow_up', source: 'user', disposition: 'queued_follow_up' }
    const rootIdentity = { ...identity, taskId: null }
    expect(isRejectedChildFollowUpCandidate('input.accepted', rootPayload, rootIdentity)).toBe(false)
    expect(isRejectedChildFollowUpCandidate('item.delta', payload(), identity)).toBe(false)
  })

  it('projects only the closed user follow-up and redacts its text', () => {
    const result = projectAcceptedChildFollowUp('input.accepted', payload('Contact private@example.com. Bearer very-secret-token'), identity)
    expect(result).toMatchObject({ source: 'user', delivery: 'follow_up', disposition: 'queued_follow_up', targetAttemptCount: 2,
      item: { id: identity.itemId, sessionId: identity.sessionId, turnId: identity.turnId, taskId: identity.taskId,
        type: 'user_message', startedAt: '2026-10-27T12:00:00.000Z', completedAt: '2026-10-27T12:00:00.000Z',
        createdAt: '2026-10-27T12:00:00.000Z', updatedAt: '2026-10-27T12:00:00.000Z', content: { parts: [{ type: 'text' }] } } })
    expect(JSON.stringify(result)).not.toContain('private-message-id')
    expect(JSON.stringify(result)).not.toContain('private-client-id')
    expect(JSON.stringify(result)).not.toContain('private@example.com')
    expect(JSON.stringify(result)).not.toContain('very-secret-token')
  })

  it.each([
    ['startedAt', { startedAt: null }],
    ['completedAt', { completedAt: null }],
  ])('preserves nullable %s from the V2 item contract', (_field, timeOverride) => {
    const source = payload()
    const result = projectAcceptedChildFollowUp('input.accepted', { ...source, item: { ...source.item, ...timeOverride } }, identity)
    expect(result).not.toBeNull()
    expect(result?.item).toHaveProperty(_field, null)
  })

  it.each([
    ['wrong event type', 'item.delta', identity, payload()],
    ['wrong actor', 'input.accepted', { ...identity, actor: 'system' }, payload()],
    ['wrong correlation', 'input.accepted', { ...identity, correlationId: 'other-turn' }, payload()],
    ['wrong session', 'input.accepted', { ...identity, sessionId: 'other-session' }, payload()],
    ['wrong turn', 'input.accepted', { ...identity, turnId: 'other-turn' }, payload()],
    ['wrong task', 'input.accepted', { ...identity, taskId: 'other-task' }, payload()],
    ['wrong item', 'input.accepted', { ...identity, itemId: 'other-item' }, payload()],
    ['extra payload key', 'input.accepted', identity, { ...payload(), secret: 'private' }],
    ['blank client message id', 'input.accepted', identity, { ...payload(), clientMessageId: '  ' }],
    ['blank message id', 'input.accepted', identity, { ...payload(), messageId: '  ' }],
    ['invalid attempt', 'input.accepted', identity, { ...payload(), targetAttemptCount: 0 }],
    ['extra nested content', 'input.accepted', identity, { ...payload(), item: { ...payload().item, extra: 'private' } }],
    ['malformed timestamp', 'input.accepted', identity, { ...payload(), item: { ...payload().item, createdAt: 'not-a-date' } }],
    ['malformed nullable timestamp', 'input.accepted', identity, { ...payload(), item: { ...payload().item, startedAt: 'not-a-date' } }],
  ])('fails closed for %s', (_label, eventType, selectedIdentity, selectedPayload) => {
    expect(projectAcceptedChildFollowUp(eventType, selectedPayload, selectedIdentity)).toBeNull()
  })
})
