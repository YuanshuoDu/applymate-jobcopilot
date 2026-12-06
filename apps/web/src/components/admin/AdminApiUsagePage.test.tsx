import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ lang: 'en', t: (key: string) => ({
  'apiUsage.title': 'API usage', 'apiUsage.subtitle': 'Live usage', 'apiUsage.privacyTitle': 'Privacy.', 'apiUsage.privacy': 'Runtime metadata only.',
  'apiUsage.loadError': 'Could not load API usage.',
}[key] ?? key) }) }))

import { AdminApiUsageLoadState, AdminApiUsagePage, loadAdminApiUsage, QuotaCard } from './AdminApiUsagePage'
import { adminApiUsageCopy } from './admin-api-usage-copy'

afterEach(() => vi.unstubAllGlobals())

describe('AdminApiUsagePage', () => {
  it('shows loading without rendering placeholder usage or quota values', () => {
    const html = renderToStaticMarkup(<AdminApiUsagePage canUpdateAi={false} canUpdateJob={false} />)
    expect(html).toContain('API usage')
    expect(html).toContain('role="status"')
    expect(html).toContain('Loading usage')
    expect(html).not.toContain('admin-metric')
    expect(html).not.toContain('All calls fully metered')
    expect(html).not.toContain('$0.0000')
  })

  it('hides usage values after a 503 partial-usage response', async () => {
    const copy = adminApiUsageCopy('en')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({ code: 'usage_accounting_unavailable' }) } as Response))
    const result = await loadAdminApiUsage('/api/admin/v1/api-usage', copy, 'Could not load API usage.')
    const html = renderToStaticMarkup(<AdminApiUsageLoadState loading={false} error={result.error} copy={copy} />)
    expect(result.data).toBeNull()
    expect(result.error).toBe(copy.unavailable)
    expect(html).toContain('role="alert"')
    expect(html).toContain(copy.unavailable)
    expectNoUsageNumbers(html, copy)
  })

  it('hides usage values when a contradictory response fails the strict parser', async () => {
    const copy = adminApiUsageCopy('en')
    const response = validZeroV1()
    const ai = response.ai as { summary: Record<string, unknown> }
    ai.summary.tokens = 99
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => response } as Response))
    const result = await loadAdminApiUsage('/api/admin/v1/api-usage', copy, 'Could not load API usage.')
    const html = renderToStaticMarkup(<AdminApiUsageLoadState loading={false} error={result.error} copy={copy} />)
    expect(result.data).toBeNull()
    expect(result.error).toBe(copy.invalidResponse)
    expect(html).toContain(copy.invalidResponse)
    expectNoUsageNumbers(html, copy)
  })

  it('hides usage values after a network error without exposing the exception', async () => {
    const copy = adminApiUsageCopy('en')
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('private network details')))
    const result = await loadAdminApiUsage('/api/admin/v1/api-usage', copy, 'Could not load API usage.')
    const html = renderToStaticMarkup(<AdminApiUsageLoadState loading={false} error={result.error} copy={copy} />)
    expect(result.data).toBeNull()
    expect(result.error).toBe(copy.unavailable)
    expect(html).not.toContain('private network details')
    expectNoUsageNumbers(html, copy)
  })

  it('does not render a quota bar or remaining value while AI usage is incomplete', () => {
    const copy = adminApiUsageCopy('en')
    const html = renderToStaticMarkup(<QuotaCard quota={{ id: 'q', category: 'ai', provider: 'model-a', operation: '*', metric: 'cost_usd',
      planName: 'Platform', period: 'month', limit: 10, resetDay: 1, version: 1, used: null, remaining: null, percent: null,
      periodStart: '2026-12-01T00:00:00.000Z', periodEnd: '2027-01-01T00:00:00.000Z', accounting: { knownTotal: 0.05, unknownCount: 1 } }}
      editable={false} onSave={async () => undefined} t={key => key} copy={copy} />)
    expect(html).toContain(copy.knownTotal('0.05'))
    expect(html).toContain(copy.remainingUnavailable)
    expect(html).not.toContain('api-quota-progress')
    expect(html).not.toContain('9.95')
  })
})

function expectNoUsageNumbers(html: string, copy: ReturnType<typeof adminApiUsageCopy>) {
  expect(html).not.toContain('admin-metric')
  expect(html).not.toContain('api-quota-progress')
  expect(html).not.toContain(copy.allMetered)
  expect(html).not.toContain('Known total')
  expect(html).not.toContain('Known cost')
  expect(html).not.toContain('$0.0000')
  expect(html).not.toContain('Remaining quota')
}

function validZeroV1(): Record<string, unknown> {
  const metric = { knownTotal: 0, unknownCount: 0 }
  return {
    accounting: { schemaVersion: 'usage-observation.v1' }, generatedAt: '2026-12-06T12:00:00.000Z', days: 30, provider: null, selectedUserId: null,
    catalog: { job: [], ai: [], external: [] }, job: { summary: { calls: 0, errors: 0, errorRate: 0 }, providers: [] },
    ai: { summary: { calls: 0, tokens: 0, costUsd: 0, errors: 0, errorRate: 0,
      accounting: { inputTokens: metric, outputTokens: metric, totalTokens: metric, cost: metric } }, providers: [] },
    external: { summary: { calls: 0, errors: 0, errorRate: 0, dataBytes: 0, costUsd: 0, currency: null, costKnown: true }, providers: [] },
    users: [], userDetails: [], quotas: [], trend: [],
  }
}
