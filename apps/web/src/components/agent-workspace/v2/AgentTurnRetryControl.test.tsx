import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { I18nProvider, translate } from '@/lib/i18n'

import {
  AgentTurnRetryControl,
  agentTurnRetryConflictText,
  agentTurnRetryFeedbackSelectionKey,
  createAgentTurnRetryMessageId,
  isCurrentAgentTurnRetryRequest,
  isRetryableRootTurn,
  postAgentTurnRetry,
  settleAgentTurnRetryOutcome,
  type AgentTurnRetryRequest,
} from './AgentTurnRetryControl'
import type { SupervisorTurnSummary } from './task-tree-projection'

const fetchMock = vi.fn<typeof fetch>()

const turn = (overrides: Partial<SupervisorTurnSummary> = {}): SupervisorTurnSummary => ({
  id: 'turn-failed', sessionId: 'session/one', source: 'message', goal: 'Find roles', status: 'failed', revision: 9,
  activeStepId: null, finalItemId: null, createdAt: '2026-09-07T10:00:00.000Z', updatedAt: '2026-09-07T10:01:00.000Z', completedAt: '2026-09-07T10:01:00.000Z', ...overrides,
})

function response(body: unknown, status = 202): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

afterEach(() => fetchMock.mockReset())

describe('AgentTurnRetryControl', () => {
  it('renders only for terminal selected root turns', () => {
    const render = (selected: SupervisorTurnSummary | null) => renderToStaticMarkup(
      <I18nProvider><AgentTurnRetryControl sessionId="session/one" turn={selected} onAccepted={vi.fn()} /></I18nProvider>,
    )

    expect(render(turn())).toContain(`data-agent-turn-retry="true"`)
    for (const status of ['interrupted', 'cancelled']) expect(render(turn({ status }))).toContain(translate('en', 'agent.retry'))
    for (const status of ['queued', 'running', 'completed', 'waiting_for_user']) expect(render(turn({ status }))).toBe('')
    expect(render(null)).toBe('')
  })

  it('keeps the retry action available for a retryable turn', () => {
    const html = renderToStaticMarkup(
      <I18nProvider><AgentTurnRetryControl sessionId="session/one" turn={turn()} onAccepted={vi.fn()} /></I18nProvider>,
    )
    expect(html).toContain(translate('en', 'agent.retry'))
    expect(html).not.toContain('disabled=""')
    expect(html).not.toContain('data-agent-turn-retry-paused')
  })

  it('posts encoded ids, JSON content, click revision, and matching idempotency key', async () => {
    fetchMock.mockResolvedValue(response({ inputId: 'input-1', turnId: 'turn-new', disposition: 'started', sequence: '12' }))
    const request: AgentTurnRetryRequest = {
      sessionId: 'session/one', turnId: 'turn/failed', expectedRevision: 9, clientMessageId: 'retry-message-1',
    }

    await expect(postAgentTurnRetry(request, fetchMock)).resolves.toMatchObject({ disposition: 'started' })
    expect(fetchMock).toHaveBeenCalledWith('/api/agent/sessions/session%2Fone/turns/turn%2Ffailed/retry', expect.objectContaining({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'retry-message-1' },
      body: JSON.stringify({ clientMessageId: 'retry-message-1', expectedRevision: 9 }),
    }))
  })

  it('accepts duplicate results and creates unique fallback-safe client ids', async () => {
    fetchMock.mockResolvedValue(response({ inputId: 'input-1', turnId: 'turn-new', disposition: 'duplicate', sequence: '12' }, 200))
    await expect(postAgentTurnRetry({ sessionId: 's', turnId: 't', expectedRevision: 1, clientMessageId: createAgentTurnRetryMessageId() }, fetchMock)).resolves.toMatchObject({ disposition: 'duplicate' })
    expect(createAgentTurnRetryMessageId()).not.toBe(createAgentTurnRetryMessageId())
  })

  it('rejects non-2xx and malformed responses without exposing a server message', async () => {
    fetchMock.mockResolvedValueOnce(response({ error: { message: 'opaque server detail' } }, 409))
    await expect(postAgentTurnRetry({ sessionId: 's', turnId: 't', expectedRevision: 1, clientMessageId: 'retry-message-2' }, fetchMock)).rejects.toThrow('status 409')
    fetchMock.mockResolvedValueOnce(response({ disposition: 'started' }))
    await expect(postAgentTurnRetry({ sessionId: 's', turnId: 't', expectedRevision: 1, clientMessageId: 'retry-message-3' }, fetchMock)).rejects.toThrow('invalid response')
  })

  it('refreshes once when another client has already scheduled the retry', async () => {
    let active = false
    const overlappingFetch = vi.fn<typeof fetch>().mockImplementation(async () => {
      if (!active) {
        active = true
        return response({ inputId: 'input-b', turnId: 'turn-b', disposition: 'started', sequence: '2' })
      }
      return response({ error: { code: 'retry_active_conflict', details: { turnId: 'server-only-turn' } } }, 409)
    })
    const request = (clientMessageId: string): AgentTurnRetryRequest => ({
      sessionId: 'session/one', turnId: 'turn-failed', expectedRevision: 9, clientMessageId,
    })

    await expect(postAgentTurnRetry(request('retry-tab-b'), overlappingFetch)).resolves.toMatchObject({ disposition: 'started' })
    let staleError: unknown
    try {
      await postAgentTurnRetry(request('retry-tab-a'), overlappingFetch)
    } catch (error: unknown) {
      staleError = error
    }

    const refresh = vi.fn()
    const feedback = settleAgentTurnRetryOutcome({ kind: 'rejected', error: staleError }, () => true, refresh)
    expect(feedback).toBe('active_conflict')
    expect(overlappingFetch).toHaveBeenCalledTimes(2)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(String(staleError)).not.toContain('server-only-turn')
    expect(agentTurnRetryConflictText('active_conflict', 'en')).toBe('Another task is already running. Refreshing the current task list.')
    expect(agentTurnRetryConflictText('active_conflict', 'zh')).toBe('已有另一个任务正在运行。正在刷新当前任务列表。')
  })

  it('localizes a changed retry target and refreshes the accepted state', async () => {
    fetchMock.mockResolvedValueOnce(response({ error: { code: 'retry_target_changed', details: { actualRevision: 10 } } }, 409))
    let error: unknown
    try {
      await postAgentTurnRetry({ sessionId: 's', turnId: 't', expectedRevision: 9, clientMessageId: 'retry-stale' }, fetchMock)
    } catch (caught: unknown) {
      error = caught
    }
    const refresh = vi.fn()
    expect(settleAgentTurnRetryOutcome({ kind: 'rejected', error }, () => true, refresh)).toBe('target_changed')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(agentTurnRetryConflictText('target_changed', 'en')).toContain('This task changed')
    expect(agentTurnRetryConflictText('target_changed', 'zh')).toContain('任务已发生变化')

    const acceptedRefresh = vi.fn()
    expect(settleAgentTurnRetryOutcome({ kind: 'accepted' }, () => true, acceptedRefresh)).toBe('accepted')
    expect(acceptedRefresh).toHaveBeenCalledTimes(1)
  })

  it('keeps unknown, malformed, and non-409 errors generic without refreshing', async () => {
    const refresh = vi.fn()
    for (const [body, status] of [
      [{ error: { code: 'retry_other_conflict' } }, 409],
      [{ error: { code: 'retry_active_conflict' } }, 503],
      [null, 409],
    ] as const) {
      fetchMock.mockResolvedValueOnce(response(body, status))
      let error: unknown
      try {
        await postAgentTurnRetry({ sessionId: 's', turnId: 't', expectedRevision: 1, clientMessageId: `retry-${status}` }, fetchMock)
      } catch (caught: unknown) {
        error = caught
      }
      expect(settleAgentTurnRetryOutcome({ kind: 'rejected', error }, () => true, refresh)).toBe('failed')
    }
    expect(refresh).not.toHaveBeenCalled()
  })

  it('drops late outcomes after selection changes but retains feedback identity across same-Turn refresh', async () => {
    fetchMock.mockResolvedValueOnce(response({ error: { code: 'retry_active_conflict' } }, 409))
    let error: unknown
    try {
      await postAgentTurnRetry({ sessionId: 's', turnId: 't', expectedRevision: 9, clientMessageId: 'retry-late' }, fetchMock)
    } catch (caught: unknown) {
      error = caught
    }
    const refresh = vi.fn()
    expect(settleAgentTurnRetryOutcome({ kind: 'rejected', error }, () => false, refresh)).toBeNull()
    expect(refresh).not.toHaveBeenCalled()
    expect(agentTurnRetryFeedbackSelectionKey('session/one', turn({ revision: 9 })))
      .toBe(agentTurnRetryFeedbackSelectionKey('session/one', turn({ revision: 10 })))
    expect(agentTurnRetryFeedbackSelectionKey('session/one', turn()))
      .not.toBe(agentTurnRetryFeedbackSelectionKey('session/one', turn({ id: 'turn-other' })))
    expect(agentTurnRetryFeedbackSelectionKey('session/one', turn()))
      .not.toBe(agentTurnRetryFeedbackSelectionKey('session/one', turn({ status: 'interrupted' })))
  })

  it('discards late responses after session or same-session selection changes', () => {
    expect(isCurrentAgentTurnRetryRequest(2, 1, 'session-a:turn-1:4:failed', 'session-a:turn-1:4:failed')).toBe(false)
    expect(isCurrentAgentTurnRetryRequest(3, 3, 'session-a:turn-2:1:failed', 'session-a:turn-1:4:failed')).toBe(false)
    expect(isCurrentAgentTurnRetryRequest(4, 4, 'session-a:turn-1:4:failed', 'session-a:turn-1:4:failed')).toBe(true)
  })

  it('keeps retry eligibility exact to the terminal statuses', () => {
    expect(isRetryableRootTurn(turn({ status: 'failed' }))).toBe(true)
    expect(isRetryableRootTurn(turn({ status: 'interrupted' }))).toBe(true)
    expect(isRetryableRootTurn(turn({ status: 'cancelled' }))).toBe(true)
    expect(isRetryableRootTurn(turn({ status: 'error' }))).toBe(false)
  })
})
