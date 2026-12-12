import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { pageFromSearch } from '@/components/layout/page-routing'
import { settingsTabFromHref } from '@/components/pages/settings-view-model'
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

function renderRetry(selected: SupervisorTurnSummary | null, sessionId = 'session/one'): string {
  return renderToStaticMarkup(
    <I18nProvider><AgentTurnRetryControl sessionId={sessionId} turn={selected} onAccepted={vi.fn()} /></I18nProvider>,
  )
}

afterEach(() => {
  fetchMock.mockReset()
  vi.unstubAllGlobals()
})

describe('AgentTurnRetryControl', () => {
  it('renders only for terminal selected root turns', () => {
    expect(renderRetry(turn())).toContain(`data-agent-turn-retry="true"`)
    for (const status of ['interrupted', 'cancelled']) expect(renderRetry(turn({ status }))).toContain(translate('en', 'agent.retry'))
    for (const status of ['queued', 'running', 'completed', 'waiting_for_user']) expect(renderRetry(turn({ status }))).toBe('')
    expect(renderRetry(null)).toBe('')
  })

  it('keeps the retry action available for a retryable turn', () => {
    const html = renderRetry(turn())
    expect(html).toContain(translate('en', 'agent.retry'))
    expect(html).not.toContain('disabled=""')
    expect(html).not.toContain('data-agent-turn-retry-paused')
    expect(html).not.toContain('tab=apiKeys')
  })

  it.each([
    ['en', 'The model may have run, but its result and usage are unknown. Starting a new attempt may repeat earlier work.'],
    ['zh', '模型可能已经运行，但结果和用量未知。开始新尝试可能会重复此前的工作。'],
  ] as const)('shows unknown result and usage guidance in %s without starting an attempt', (lang, message) => {
    vi.stubGlobal('window', {})
    vi.stubGlobal('localStorage', { getItem: () => lang })
    vi.stubGlobal('fetch', fetchMock)
    const html = renderRetry(turn({ providerResultUnknown: true }))

    expect(html).toContain(message)
    expect(html).toContain(translate(lang, 'agent.retry'))
    expect(html).not.toMatch(/0 tokens|\$0\.00/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not show unknown result guidance for a different Session or nonterminal Turn', () => {
    const unknown = turn({ providerResultUnknown: true })
    expect(renderRetry(unknown, 'another-session')).not.toContain('result and usage are unknown')
    expect(renderRetry(turn({ status: 'interrupted', providerResultUnknown: true }))).not.toContain('result and usage are unknown')
    expect(renderRetry(turn({ completedAt: null, providerResultUnknown: true }))).not.toContain('result and usage are unknown')
  })

  it.each([
    ['en', 'settings_changed', 'The Agent’s model settings changed.', 'Start a new attempt', 'A new attempt may repeat earlier work.'],
    ['en', 'settings_unconfirmed', 'The Agent couldn’t confirm its model settings.', 'Start a new attempt', 'A new attempt may repeat earlier work.'],
    ['zh', 'settings_changed', 'Agent 的模型设置已更改。', '开始新尝试', '新尝试可能重新执行此前的工作。'],
    ['zh', 'settings_unconfirmed', 'Agent 未能确认模型设置。', '开始新尝试', '新尝试可能重新执行此前的工作。'],
  ] as const)('guides a reloaded failed Turn in %s for %s', (lang, reason, message, action, replayHint) => {
    vi.stubGlobal('window', {})
    vi.stubGlobal('localStorage', { getItem: () => lang })
    vi.stubGlobal('fetch', fetchMock)
    const reloaded = JSON.parse(JSON.stringify(turn({ modelSettingsRecovery: reason }))) as SupervisorTurnSummary
    const html = renderRetry(reloaded)

    expect(html).toContain(message)
    expect(html).toContain(`>${action}</button>`)
    expect(html).toContain(replayHint)
    expect(html).toContain('Agent automation')
    const href = html.match(/href="([^"]+)"/)?.[1]?.replaceAll('&amp;', '&')
    expect(href).toBe('/?page=settings&tab=apiKeys')
    const destination = new URL(href ?? '', 'https://applymate.invalid')
    expect(pageFromSearch(destination.search)).toBe('settings')
    expect(settingsTabFromHref(destination.href)).toBe('apiKeys')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('only guides the selected failed Turn in the current Session', () => {
    const failed = turn({ modelSettingsRecovery: 'settings_changed' })
    expect(renderRetry(failed)).toContain('Start a new attempt')
    expect(renderRetry(turn({ id: 'ordinary-turn' }))).not.toContain('tab=apiKeys')
    expect(renderRetry(failed, 'another-session')).not.toContain('tab=apiKeys')
    expect(renderRetry({ ...failed, status: 'interrupted' })).not.toContain('tab=apiKeys')
    expect(renderRetry({ ...failed, status: 'in_progress' })).toBe('')
    expect(renderRetry({ ...failed, status: 'completed' })).toBe('')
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
