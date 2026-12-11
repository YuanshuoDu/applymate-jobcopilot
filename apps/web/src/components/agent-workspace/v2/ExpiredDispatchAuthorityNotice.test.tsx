import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { I18nProvider, translate } from '@/lib/i18n'

import { ExpiredDispatchAuthorityNotice, hasExpiredDispatchAuthorityNotice } from './ExpiredDispatchAuthorityNotice'

const response = {
  schemaVersion: 'agent-harness.v2',
  projection: {
    activeTurnId: 'turn_1',
    activeTurn: { id: 'turn_1', sessionId: 'session_1', status: 'queued', dispatchAuthorityStatus: 'expired_outcome_unconfirmed' },
  },
}

describe('ExpiredDispatchAuthorityNotice', () => {
  it('accepts only the exact active queued Turn projection for this Session', () => {
    expect(hasExpiredDispatchAuthorityNotice(response, 'session_1')).toBe(true)
    expect(hasExpiredDispatchAuthorityNotice(response, 'session_2')).toBe(false)
    expect(hasExpiredDispatchAuthorityNotice({ ...response, projection: { ...response.projection, activeTurnId: 'other' } }, 'session_1')).toBe(false)
    expect(hasExpiredDispatchAuthorityNotice({ ...response, projection: { ...response.projection, activeTurn: { ...response.projection.activeTurn, status: 'in_progress' } } }, 'session_1')).toBe(false)
    expect(hasExpiredDispatchAuthorityNotice({ ...response, projection: { ...response.projection, activeTurn: { ...response.projection.activeTurn, dispatchAuthorityStatus: 'not_started' } } }, 'session_1')).toBe(false)
  })

  it('shows fixed English copy without a retry or reauthorization action', () => {
    const html = renderToStaticMarkup(<I18nProvider><ExpiredDispatchAuthorityNotice sessionId="session_1" response={response} /></I18nProvider>)
    expect(html).toContain(translate('en', 'agent.expiredDispatchAuthorityOutcomeUnconfirmed'))
    expect(html).not.toMatch(/<button|<a\b|retry|reauthor/i)
    expect(html).not.toContain('turn_1')
  })

  it('has the approved English and Chinese fixed copy', () => {
    expect(translate('en', 'agent.expiredDispatchAuthorityOutcomeUnconfirmed'))
      .toBe('Authorization has expired; execution status needs confirmation.')
    expect(translate('zh', 'agent.expiredDispatchAuthorityOutcomeUnconfirmed'))
      .toBe('授权已过期，执行状态需要确认。')
  })

  it('renders nothing when the status is absent or not bound to the Session', () => {
    const noStatus = { ...response, projection: { ...response.projection, activeTurn: { ...response.projection.activeTurn, dispatchAuthorityStatus: undefined } } }
    const otherSession = { ...response, projection: { ...response.projection, activeTurn: { ...response.projection.activeTurn, sessionId: 'session_2' } } }
    expect(renderToStaticMarkup(<I18nProvider><ExpiredDispatchAuthorityNotice sessionId="session_1" response={noStatus} /></I18nProvider>)).toBe('')
    expect(renderToStaticMarkup(<I18nProvider><ExpiredDispatchAuthorityNotice sessionId="session_1" response={otherSession} /></I18nProvider>)).toBe('')
  })
})
