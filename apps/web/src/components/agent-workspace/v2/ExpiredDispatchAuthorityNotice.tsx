'use client'

import React from 'react'

import { useI18n } from '@/lib/i18n'

const STATUS = 'expired_outcome_unconfirmed'

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

export function hasExpiredDispatchAuthorityNotice(response: unknown, sessionId: string): boolean {
  const root = record(response)
  const projection = record(root?.projection)
  const active = record(projection?.activeTurn)
  return root?.schemaVersion === 'agent-harness.v2' && typeof projection?.activeTurnId === 'string'
    && active?.id === projection.activeTurnId && active.sessionId === sessionId && active.status === 'queued'
    && active.dispatchAuthorityStatus === STATUS
}

export function ExpiredDispatchAuthorityNotice(props: { readonly sessionId: string; readonly response: unknown }) {
  const { t } = useI18n()
  if (!hasExpiredDispatchAuthorityNotice(props.response, props.sessionId)) return null
  return <p role="status" aria-live="polite" data-expired-dispatch-authority-status="true"
    style={{ margin: 0, padding: '7px 9px', border: '1px solid var(--border)', borderRadius: 7,
      color: 'var(--text-muted)', fontSize: 11, lineHeight: 1.4 }}>
    {t('agent.expiredDispatchAuthorityOutcomeUnconfirmed')}
  </p>
}
