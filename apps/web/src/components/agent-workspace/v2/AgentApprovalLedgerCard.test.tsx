import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ post: vi.fn(), hooks: null as null | Record<string, (...args: unknown[]) => unknown> }))
vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>()
  const hook = (name: 'useState' | 'useRef' | 'useEffect' | 'useCallback') => (...args: unknown[]) =>
    mocks.hooks ? mocks.hooks[name]!(...args) : Reflect.apply(actual[name], undefined, args)
  return { ...actual, useState: hook('useState'), useRef: hook('useRef'), useEffect: hook('useEffect'), useCallback: hook('useCallback') }
})
vi.mock('./approval-action', async importOriginal => ({ ...await importOriginal<Record<string, unknown>>(), postAgentApprovalDecision: mocks.post }))
vi.mock('@/lib/i18n', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/i18n')>()
  return { ...actual, useI18n: () => ({ t: (key: string) => actual.translate('en', key) }) }
})

import { I18nProvider, translate } from '@/lib/i18n'

import { AgentApprovalLedgerCard, isApprovalActionDisabled, notifyReviewedFillApproval } from './AgentApprovalLedgerCard'
import { createApprovalLedgerState, reduceApprovalLedger, selectApprovalLedgerProjection } from './approval-ledger-view'

const turns = [{
  id: 'turn-1', sessionId: 'session-1', source: 'automation', goal: 'hidden goal', status: 'waiting_for_approval', revision: 7,
  activeStepId: null, finalItemId: null, createdAt: '2026-09-15T00:00:00.000Z', updatedAt: '2026-09-15T00:00:00.000Z', completedAt: null,
}]

function cardProps(ledger: ReturnType<typeof selectApprovalLedgerProjection>) {
  return { ledger, sessionId: 'session-1', turns, onAccepted: () => undefined }
}

function ledger() {
  const requested = { schemaVersion: 'agent-harness.v2', id: 'request-1', sessionId: 'session-1', turnId: 'turn-1', itemId: null, taskId: null, type: 'approval.requested', actor: 'orchestrator', sequence: '1', payload: { approvalId: 'opaque-approval', action: 'submit_application', scopeHash: `sha256:${'a'.repeat(64)}`, revision: 2 } }
  const resolved = { schemaVersion: 'agent-harness.v2', id: 'resolve-1', sessionId: 'session-1', turnId: 'turn-1', itemId: null, taskId: null, type: 'approval.resolved', actor: 'user', sequence: '2', payload: { approvalId: 'opaque-approval', action: 'submit_application', scopeHash: `sha256:${'a'.repeat(64)}`, revision: 2 } }
  return selectApprovalLedgerProjection(reduceApprovalLedger(reduceApprovalLedger(createApprovalLedgerState('session-1'), requested), resolved))
}

describe('AgentApprovalLedgerCard', () => {
  afterEach(() => { mocks.hooks = null; vi.unstubAllGlobals(); vi.restoreAllMocks(); mocks.post.mockReset() })

  it.each(['resolved', 'duplicate'] as const)('refreshes only the current Session after a %s reviewed approval', disposition => {
    const events = new EventTarget()
    vi.stubGlobal('window', events)
    const handler = vi.fn()
    events.addEventListener('applymate:sessions-changed', handler)
    notifyReviewedFillApproval({ sessionId: 'session-1', ledgerSessionId: 'session-1',
      actionRef: { action: 'review_application', approvalId: 'reviewed-application-review:turn-1', turnId: 'turn-1', taskId: 'task-1' },
      decision: 'approved', result: { disposition } })
    expect(handler).toHaveBeenCalledOnce()
    const event = handler.mock.calls[0]![0] as CustomEvent
    expect(event.detail).toEqual({ sessionId: 'session-1' })
  })

  it('does not refresh for another action, rejection, failed response, or wrong identity', () => {
    const events = new EventTarget()
    vi.stubGlobal('window', events)
    const handler = vi.fn()
    events.addEventListener('applymate:sessions-changed', handler)
    const actionRef = { action: 'review_application', approvalId: 'reviewed-application-review:turn-1', turnId: 'turn-1', taskId: 'task-1' }
    const input = { sessionId: 'session-1', ledgerSessionId: 'session-1', actionRef, decision: 'approved' as const, result: { disposition: 'resolved' as const } }
    notifyReviewedFillApproval({ ...input, actionRef: { ...actionRef, action: 'submit_application' } })
    notifyReviewedFillApproval({ ...input, decision: 'rejected' })
    notifyReviewedFillApproval({ ...input, result: null })
    notifyReviewedFillApproval({ ...input, actionRef: { ...actionRef, approvalId: 'reviewed-application-review:other' } })
    notifyReviewedFillApproval({ ...input, actionRef: { ...actionRef, taskId: null } })
    notifyReviewedFillApproval({ ...input, ledgerSessionId: 'session-2' })
    expect(handler).not.toHaveBeenCalled()
  })

  it.each([{ disposition: 'resolved', runEffects: true }, { disposition: 'duplicate', runEffects: true }, { disposition: 'resolved', runEffects: false }] as const)('runs the current decision callback for $disposition', async ({ disposition, runEffects }) => {
    const events = new EventTarget()
    vi.stubGlobal('window', events)
    const listener = vi.fn(), accepted = vi.fn()
    events.addEventListener('applymate:sessions-changed', listener)
    let decision: ((action: { action: string; approvalId: string; turnId: string; taskId: string }, revision: number, decision: 'approved') => void) | undefined
    const effects: React.EffectCallback[] = []
    mocks.hooks = {
      useState: initial => [initial, vi.fn()], useRef: initial => ({ current: initial }),
      useEffect: effect => { effects.push(effect as React.EffectCallback) },
      useCallback: callback => { decision = callback as typeof decision; return callback },
    }
    mocks.post.mockResolvedValue({ disposition })
    AgentApprovalLedgerCard({ ...cardProps(ledger()), onAccepted: accepted })
    if (runEffects) effects.forEach(effect => effect())
    expect(decision).toBeTypeOf('function')
    decision!({ action: 'review_application', approvalId: 'reviewed-application-review:turn-1', turnId: 'turn-1', taskId: 'task-1' }, 7, 'approved')
    await vi.waitFor(() => expect(accepted).toHaveBeenCalledOnce())
    expect(listener).toHaveBeenCalledOnce()
    expect((listener.mock.calls[0]![0] as CustomEvent).detail).toEqual({ sessionId: 'session-1' })
  })

  it('refreshes the original Session but discards feedback after the selection or Session changes', async () => {
    const events = new EventTarget()
    vi.stubGlobal('window', events)
    const listener = vi.fn(), accepted = vi.fn()
    events.addEventListener('applymate:sessions-changed', listener)
    let resolve!: (value: { disposition: 'resolved' }) => void
    mocks.post.mockReturnValue(new Promise(done => { resolve = done }))
    let decision: ((action: { action: string; approvalId: string; turnId: string; taskId: string }, revision: number, decision: 'approved') => void) | undefined
    const refs: Array<{ current: unknown }> = []
    let index = 0
    const effects: React.EffectCallback[] = []
    mocks.hooks = {
      useState: initial => [initial, vi.fn()], useRef: initial => (refs[index++] ??= { current: initial }),
      useEffect: effect => { effects.push(effect as React.EffectCallback) },
      useCallback: callback => { decision = callback as typeof decision; return callback },
    }
    AgentApprovalLedgerCard({ ...cardProps(ledger()), onAccepted: accepted, selectionKey: 'before' })
    effects.forEach(effect => effect())
    decision!({ action: 'review_application', approvalId: 'reviewed-application-review:turn-1', turnId: 'turn-1', taskId: 'task-1' }, 7, 'approved')
    index = 0
    AgentApprovalLedgerCard({ ...cardProps(ledger()), onAccepted: accepted, selectionKey: 'after', sessionId: 'session-2' })
    resolve({ disposition: 'resolved' })
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledOnce())
    await Promise.resolve()
    expect(accepted).not.toHaveBeenCalled()
    expect(listener).toHaveBeenCalledOnce()
    expect((listener.mock.calls[0]![0] as CustomEvent).detail).toEqual({ sessionId: 'session-1' })
  })

  it.each(['resolved', 'duplicate'] as const)('refreshes after an SSE resolution precedes the %s HTTP response', async disposition => {
    const events = new EventTarget()
    vi.stubGlobal('window', events)
    const listener = vi.fn(), accepted = vi.fn(), feedback = vi.fn()
    events.addEventListener('applymate:sessions-changed', listener)
    let resolve!: (value: { disposition: typeof disposition }) => void
    mocks.post.mockReturnValue(new Promise(done => { resolve = done }))
    let decision: ((action: { action: string; approvalId: string; turnId: string; taskId: string }, revision: number, decision: 'approved') => void) | undefined
    const refs: Array<{ current: unknown }> = []
    let index = 0, stateIndex = 0
    mocks.hooks = {
      useState: initial => [initial, stateIndex++ % 2 === 1 ? feedback : vi.fn()],
      useRef: initial => (refs[index++] ??= { current: initial }), useEffect: () => undefined,
      useCallback: callback => { decision = callback as typeof decision; return callback },
    }
    const action = { action: 'review_application', approvalId: 'reviewed-application-review:turn-1', turnId: 'turn-1', taskId: 'task-1' }
    const before = { ...ledger(), pendingActions: [action] }
    AgentApprovalLedgerCard({ ...cardProps(before), onAccepted: accepted })
    decision!(action, 7, 'approved')
    expect(feedback).toHaveBeenCalledTimes(1)
    index = 0
    AgentApprovalLedgerCard({ ...cardProps({ ...before, pendingActions: [] }), onAccepted: accepted })
    resolve({ disposition })
    await vi.waitFor(() => expect(listener).toHaveBeenCalledOnce())
    expect((listener.mock.calls[0]![0] as CustomEvent).detail).toEqual({ sessionId: 'session-1' })
    expect(accepted).not.toHaveBeenCalled()
    expect(feedback).toHaveBeenCalledTimes(1)
  })

  it('does not notify or accept when the real decision handler rejects', async () => {
    const events = new EventTarget()
    vi.stubGlobal('window', events)
    const listener = vi.fn(), accepted = vi.fn(), feedback = vi.fn()
    events.addEventListener('applymate:sessions-changed', listener)
    mocks.post.mockRejectedValue(new Error('decision_failed'))
    let decision: ((action: { action: string; approvalId: string; turnId: string; taskId: string }, revision: number, decision: 'approved') => void) | undefined
    let stateIndex = 0
    const effects: React.EffectCallback[] = []
    mocks.hooks = {
      useState: initial => [initial, stateIndex++ === 1 ? feedback : vi.fn()], useRef: initial => ({ current: initial }),
      useEffect: effect => { effects.push(effect as React.EffectCallback) },
      useCallback: callback => { decision = callback as typeof decision; return callback },
    }
    AgentApprovalLedgerCard({ ...cardProps(ledger()), onAccepted: accepted })
    effects.forEach(effect => effect())
    decision!({ action: 'review_application', approvalId: 'reviewed-application-review:turn-1', turnId: 'turn-1', taskId: 'task-1' }, 7, 'approved')
    await vi.waitFor(() => expect(feedback).toHaveBeenCalledTimes(3))
    const update = feedback.mock.calls[2]![0] as (value: object) => unknown
    expect(update({})).toMatchObject({ 'reviewed-application-review:turn-1': 'failed' })
    expect(accepted).not.toHaveBeenCalled()
    expect(listener).not.toHaveBeenCalled()
  })

  it('refreshes the original Session after unmount while retaining the existing acceptance callback', async () => {
    const events = new EventTarget()
    vi.stubGlobal('window', events)
    const listener = vi.fn(), accepted = vi.fn()
    events.addEventListener('applymate:sessions-changed', listener)
    let resolve!: (value: { disposition: 'resolved' }) => void
    mocks.post.mockReturnValue(new Promise(done => { resolve = done }))
    let decision: ((action: { action: string; approvalId: string; turnId: string; taskId: string }, revision: number, decision: 'approved') => void) | undefined
    const effects: React.EffectCallback[] = []
    mocks.hooks = {
      useState: initial => [initial, vi.fn()], useRef: initial => ({ current: initial }),
      useEffect: effect => { effects.push(effect as React.EffectCallback) },
      useCallback: callback => { decision = callback as typeof decision; return callback },
    }
    AgentApprovalLedgerCard({ ...cardProps(ledger()), onAccepted: accepted })
    const cleanups = effects.map(effect => effect())
    decision!({ action: 'review_application', approvalId: 'reviewed-application-review:turn-1', turnId: 'turn-1', taskId: 'task-1' }, 7, 'approved')
    cleanups.forEach(cleanup => { if (cleanup) cleanup() })
    resolve({ disposition: 'resolved' })
    await vi.waitFor(() => expect(accepted).toHaveBeenCalledOnce())
    expect(listener).toHaveBeenCalledOnce()
    expect((listener.mock.calls[0]![0] as CustomEvent).detail).toEqual({ sessionId: 'session-1' })
  })

  it('renders translated safe status without receipt material or actions', () => {
    const html = renderToStaticMarkup(<I18nProvider><AgentApprovalLedgerCard {...cardProps(ledger())} /></I18nProvider>)
    expect(html).toContain('data-agent-approval-ledger="true"')
    expect(html).toContain(translate('en', 'agent.approvalLedger.title'))
    expect(html).toContain(translate('en', 'agent.approvalLedger.status.resolved'))
    expect(html).toContain('submit_application')
    expect(html).toContain('Revision: 2')
    expect(html).not.toContain('opaque-approval')
    expect(html).not.toContain('scopeHash')
    expect(html).not.toContain('<button')
  })

  it('stays hidden with no approval facts', () => {
    const html = renderToStaticMarkup(<I18nProvider><AgentApprovalLedgerCard {...cardProps(selectApprovalLedgerProjection(createApprovalLedgerState('session-1')))} /></I18nProvider>)
    expect(html).toBe('')
  })

  it('renders a translated cancellation status without controls', () => {
    const ledger = { sessionId: 'session-1', approvals: [{ status: 'cancelled' as const, action: 'submit_application' }], pending: [], pendingActions: [], currentPending: null, pendingCount: 0 }
    const html = renderToStaticMarkup(<I18nProvider><AgentApprovalLedgerCard {...cardProps(ledger)} /></I18nProvider>)
    expect(html).toContain(translate('en', 'agent.approvalLedger.status.cancelled'))
    expect(html).not.toContain('<button')
  })

  it('renders pending decision controls without exposing action references', () => {
    const requested = { schemaVersion: 'agent-harness.v2', id: 'request-1', sessionId: 'session-1', turnId: 'turn-1', itemId: null, taskId: null, type: 'approval.requested', actor: 'orchestrator', sequence: '1', payload: { approvalId: 'opaque-approval', action: 'submit_application', scopeHash: `sha256:${'a'.repeat(64)}`, revision: 2 } }
    const pending = selectApprovalLedgerProjection(reduceApprovalLedger(createApprovalLedgerState('session-1'), requested))
    const html = renderToStaticMarkup(<I18nProvider><AgentApprovalLedgerCard {...cardProps(pending)} /></I18nProvider>)
    expect(html.match(/<button/g)).toHaveLength(2)
    expect(html).not.toContain('disabled=""')
    expect(html).toContain(translate('en', 'agent.approvalLedger.approve'))
    expect(html).toContain(translate('en', 'agent.approvalLedger.reject'))
    expect(html).not.toContain('opaque-approval')
    expect(html).not.toContain('turn-1')
    expect(html).not.toContain('scopeHash')
  })

  it('disables decisions when the referenced Turn is unavailable', () => {
    const requested = { schemaVersion: 'agent-harness.v2', id: 'request-2', sessionId: 'session-1', turnId: 'missing-turn', itemId: null, taskId: null, type: 'approval.requested', actor: 'orchestrator', sequence: '1', payload: { approvalId: 'opaque-approval', action: 'submit_application' } }
    const pending = selectApprovalLedgerProjection(reduceApprovalLedger(createApprovalLedgerState('session-1'), requested))
    const html = renderToStaticMarkup(<I18nProvider><AgentApprovalLedgerCard {...cardProps(pending)} /></I18nProvider>)
    expect(html.match(/disabled=""/g)).toHaveLength(2)
    expect(html).toContain(translate('en', 'agent.approvalLedger.turnUnavailable'))
  })

  it('keeps every pending approval actionable, including the ninth request', () => {
    let state = createApprovalLedgerState('session-1')
    for (let index = 1; index <= 9; index += 1) {
      state = reduceApprovalLedger(state, { schemaVersion: 'agent-harness.v2', id: `request-${index}`, sessionId: 'session-1',
        turnId: 'turn-1', itemId: null, taskId: null, type: 'approval.requested', actor: 'orchestrator', sequence: String(index),
        payload: { approvalId: `opaque-approval-${index}`, action: `submit_application_${index}`, scopeHash: `sha256:${'a'.repeat(64)}`, revision: 2 } })
    }
    const pending = selectApprovalLedgerProjection(state)
    expect(pending.pendingCount).toBe(9)
    const html = renderToStaticMarkup(<I18nProvider><AgentApprovalLedgerCard {...cardProps(pending)} /></I18nProvider>)
    expect(html.match(/<button/g)).toHaveLength(18)
    expect(html).not.toContain('disabled=""')
    for (let index = 1; index <= 9; index += 1) expect(html).toContain(`submit_application_${index}`)
    expect(html).not.toContain('opaque-approval')
    expect(html).not.toContain('scopeHash')
  })

  it('keeps acknowledged commands fenced until authoritative state changes', () => {
    expect(isApprovalActionDisabled(false, false, 'accepted')).toBe(true)
    expect(isApprovalActionDisabled(false, false, 'duplicate')).toBe(true)
    expect(isApprovalActionDisabled(false, false, 'failed')).toBe(false)
  })
})
