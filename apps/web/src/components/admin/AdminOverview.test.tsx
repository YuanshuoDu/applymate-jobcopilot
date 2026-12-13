import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { translate } from '@/lib/i18n'

const mocks = vi.hoisted(() => ({ useApi: vi.fn() }))

vi.mock('@/lib/hooks', () => ({ useApi: mocks.useApi }))
vi.mock('lucide-react', () => ({ AlertTriangle: () => null, CalendarDays: () => null, ShieldCheck: () => null }))

import { AdminOverview } from './AdminOverview'

describe('AdminOverview', () => {
  beforeEach(() => {
    vi.stubGlobal('React', React)
    mocks.useApi.mockClear()
    mocks.useApi.mockImplementation((url: string) => {
      if (url.endsWith('/platform')) return {
        data: {
          integrations: {
            ai: { providers: { minimax: true, openai: false } },
            discovery: { adzuna: true, rapidapi: false },
            oauth: { google: true, github: false },
            messaging: { resend: true },
            infrastructure: { database: true, redis: false, workerControl: true },
          },
          readiness: {
            candidateSettings: {
              migrations: { state: 'missing', missing: ['20260807110000_add_user_preferences_admin_permission'] },
              superAdminPermission: 'missing',
              currentActorPermission: 'missing',
            },
            workerControl: { state: 'missing', urlConfigured: false, secretConfigured: false, redisConfigured: false },
          },
        },
        loading: false,
        error: null,
      }
      if (url.endsWith('/queues')) return { data: { queues: [] }, loading: false, error: null }
      return {
        data: {
          overall: { total: 1, successRate: 100, avgDurationMs: 10, captchaRate: 0, last24h: { count: 1, successRate: 100 } },
          ai: { available: true, calls: 0, errors: 0, errorRate: 0, estimatedCostUsd: 0, avgLatencyMs: 0, costObservation: { state: 'complete' } },
          platform: { registeredUsers: 1, registrationsLast7d: 1, plans: { free: 1 }, sources: { employers: 1, jobs: 1 }, overdueSupportCases: 0 },
        },
        loading: false,
        error: null,
      }
    })
  })

  it('shows platform integration health in the operational overview', () => {
    const html = renderToStaticMarkup(React.createElement(AdminOverview, { permissions: ['observability.read', 'queues.read'] }))

    expect(html).toContain('Platform integrations')
    expect(html).toContain('MiniMax')
    expect(html).toContain('Worker control')
    expect(html).toContain('Deployment readiness')
    expect(html).toContain('Settings migrations: Missing')
    expect(html).toContain('Current admin: Missing')
    expect(html).toContain('Worker controls need: URL and shared secret')
    expect(html).toContain('Ready')
    expect(html).toContain('Missing')
    expect(html).toContain('$0.0000')
    expect(mocks.useApi).toHaveBeenCalledWith('/api/admin/v1/observability?includeAiCostObservation=1&days=30', { cache: false })
    expect(mocks.useApi).toHaveBeenCalledWith('/api/admin/v1/queues', { enabled: true })
    expect(html).toContain('aria-label="Days"')
    expect(html).toContain('30 days')
    expect(html).toContain('>30 days</small>')
  })

  it('uses the existing localized range and day labels', () => {
    expect(translate('en', 'apiUsage.range')).toBe('Days')
    expect(translate('en', 'apiUsage.days')).toBe('days')
    expect(translate('zh', 'apiUsage.range')).toBe('天数')
    expect(translate('zh', 'apiUsage.days')).toBe('天')
  })

  it.each([
    ['partial', 'Cost total is incomplete'],
    ['unavailable', 'Cost total unavailable'],
  ] as const)('renders %s AI cost as unknown instead of zero', (state, expectedDetail) => {
    mocks.useApi.mockImplementationOnce(() => ({
      data: {
        overall: { total: 1, successRate: 100, avgDurationMs: 10, captchaRate: 0, last24h: { count: 1, successRate: 100 } },
        ai: { available: true, calls: 2, errors: 0, errorRate: 0, estimatedCostUsd: null, avgLatencyMs: 10, costObservation: state === 'partial' ? { state, unknownCount: 1 } : { state } },
        platform: { registeredUsers: 1, registrationsLast7d: 1, plans: { free: 1 }, sources: { employers: 1, jobs: 1 }, overdueSupportCases: 0 },
      },
      loading: false,
      error: null,
    }))
    const html = renderToStaticMarkup(React.createElement(AdminOverview, { permissions: ['observability.read'] }))

    expect(html).toContain(expectedDetail)
    expect(html).toContain('>—</strong>')
    expect(html).not.toContain('$0.0000')
  })

  it('does not request queue data for roles without queues.read', () => {
    const html = renderToStaticMarkup(React.createElement(AdminOverview, { permissions: ['observability.read'] }))

    expect(mocks.useApi).toHaveBeenCalledWith('/api/admin/v1/queues', { enabled: false })
    expect(html).toContain('Not available for this role')
  })
})
