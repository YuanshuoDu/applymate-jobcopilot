import { NextRequest, NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ requireAdmin: vi.fn(), queryRaw: vi.fn(), aiReport: vi.fn() }))
vi.mock('@/lib/admin/authorization', () => ({ requireAdmin: mocks.requireAdmin, isAdminResponse: (value: unknown) => value instanceof NextResponse }))
vi.mock('@/lib/db', () => ({ db: { $queryRaw: mocks.queryRaw } }))
vi.mock('@/lib/admin-api-usage-report-reader', () => ({ readAdminAiUsageReport: mocks.aiReport }))
import { GET } from './route'
import { parseAdminApiUsagePayload } from '@/lib/admin-api-usage-contract'

const knownAccounting = { inputTokens: { knownTotal: 100, unknownCount: 0 }, outputTokens: { knownTotal: 20, unknownCount: 0 },
  totalTokens: { knownTotal: 120, unknownCount: 0 }, cost: { knownTotal: 0.001, unknownCount: 0 } }
function report(hasUnknown = false): Record<string, unknown> {
  const provider = { provider: 'minimax', model: 'MiniMax-M3', credentialSource: 'platform', calls: 2, inputTokens: 100, outputTokens: 20,
    cost: 0.001, errors: 0, avgLatency: 50, lastEventAt: new Date('2026-12-06T11:00:00Z'), accounting: knownAccounting }
  return { providers: [provider], trend: [{ day: new Date('2026-12-06T00:00:00Z'), category: 'ai', calls: 2, errors: 0, units: 120, cost: 0.001,
    accounting: { totalTokens: knownAccounting.totalTokens, cost: knownAccounting.cost } }], users: [], userDetails: [], quotas: [], quotaUsage: new Map(),
    summary: { calls: 2, tokens: 120, costUsd: 0.001, errors: 0, errorRate: 0, accounting: knownAccounting }, hasUnknown }
}

describe('GET /api/admin/v1/api-usage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.requireAdmin.mockResolvedValue({ userId: 'admin-1', permissions: ['observability.read'], roleKey: 'ops', requestId: 'req-1' })
    mocks.aiReport.mockResolvedValue(report())
    mocks.queryRaw.mockImplementation((strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = Prisma.sql(strings, ...(values as never[])).text
      if (sql.includes('FROM job_api_usage_events') && sql.includes('GROUP BY provider, operation')) return [{ provider: 'cleanjobdata', operation: 'list', credentialSource: 'platform', calls: 4, jobs: 40, errors: 1, avgLatency: 120, lastEventAt: new Date('2026-12-06T10:00:00Z') }]
      if (sql.includes('FROM external_api_usage_events') && sql.includes('GROUP BY provider, operation')) return [{ provider: 'resend', operation: 'contact_email', credentialSource: 'platform', calls: 1, inputBytes: 10, outputBytes: 20, cost: 0, errors: 0, avgLatency: 10, lastEventAt: new Date('2026-12-06T09:00:00Z') }]
      return []
    })
  })

  it('preserves the known legacy response shape and admin filters', async () => {
    const response = await GET(new NextRequest('http://localhost/api/admin/v1/api-usage?days=7&provider=minimax&userId=user-1'))
    const payload = await response.json()
    expect(response.status).toBe(200)
    expect(payload.days).toBe(7)
    expect(payload.ai.summary).toMatchObject({ calls: 2, tokens: 120, costUsd: 0.001 })
    expect(payload.accounting).toBeUndefined()
    expect(payload.ai.providers[0]).not.toHaveProperty('accounting')
    expect(mocks.requireAdmin).toHaveBeenCalledWith('observability.read', expect.any(NextRequest))
    expect(mocks.aiReport).toHaveBeenCalledWith(expect.objectContaining({ provider: 'minimax', selectedUserId: 'user-1', since: expect.any(Date), now: expect.any(Date) }))
    expect(JSON.stringify(payload)).not.toContain('apiKey')
  })

  it('returns a closed v1 projection with known subtotals and no quota headroom for unknown use', async () => {
    const partial = report(true)
    const providers = partial.providers as Array<Record<string, unknown>>
    const accounting = { inputTokens: { knownTotal: 5, unknownCount: 1 }, outputTokens: { knownTotal: 0, unknownCount: 1 },
      totalTokens: { knownTotal: 5, unknownCount: 1 }, cost: { knownTotal: 0.05, unknownCount: 1 } }
    partial.providers = [{ ...providers[0], calls: 2, inputTokens: null, outputTokens: null, cost: null, accounting }]
    partial.trend = [{ day: new Date('2026-12-06T00:00:00Z'), category: 'ai', calls: 2, errors: 0, units: null, cost: null,
      accounting: { totalTokens: accounting.totalTokens, cost: accounting.cost } }]
    partial.summary = { calls: 2, tokens: null, costUsd: null, errors: 0, errorRate: 0, accounting }
    const aiQuota = { id: 'ai-cost', category: 'ai', provider: 'minimax', operation: '*', metric: 'cost_usd', planName: 'Platform', period: 'month', limit: 10, resetDay: 1, version: 1 }
    partial.quotas = [aiQuota]
    partial.quotaUsage = new Map([['ai-cost', { calls: 2, used: null, remaining: null, percent: null, periodStart: new Date('2026-12-01T00:00:00Z'),
      periodEnd: new Date('2027-01-01T00:00:00Z'), accounting: { knownTotal: 0.05, unknownCount: 1 } }]])
    mocks.aiReport.mockResolvedValue(partial)

    const response = await GET(new NextRequest('http://localhost/api/admin/v1/api-usage?accounting=usage-observation.v1'))
    const payload = await response.json()
    expect(response.status).toBe(200)
    expect(payload.accounting).toEqual({ schemaVersion: 'usage-observation.v1' })
    expect(payload.ai.summary).toMatchObject({ tokens: null, costUsd: null, accounting: { totalTokens: { knownTotal: 5, unknownCount: 1 }, cost: { knownTotal: 0.05, unknownCount: 1 } } })
    expect(payload.quotas[0]).toMatchObject({ calls: 2, used: null, remaining: null, percent: null, accounting: { knownTotal: 0.05, unknownCount: 1 } })
    expect(parseAdminApiUsagePayload(payload)?.accountingVersion).toBe('usage-observation.v1')
    expect(JSON.stringify(payload)).not.toMatch(/usageObservation|reason|rawValue|eventId/i)
  })

  it('fails closed for the default legacy contract when any AI dimension is unknown', async () => {
    mocks.aiReport.mockResolvedValue(report(true))
    const response = await GET(new NextRequest('http://localhost/api/admin/v1/api-usage'))
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: 'usage_accounting_unavailable' })
    expect(mocks.queryRaw).not.toHaveBeenCalled()
  })

  it('rejects unknown accounting versions and unauthenticated callers before reading usage', async () => {
    const unsupported = await GET(new NextRequest('http://localhost/api/admin/v1/api-usage?accounting=usage-observation.v2'))
    expect(unsupported.status).toBe(400)
    expect(mocks.aiReport).not.toHaveBeenCalled()
    mocks.requireAdmin.mockResolvedValueOnce(NextResponse.json({ error: 'Forbidden' }, { status: 403 }))
    const forbidden = await GET(new NextRequest('http://localhost/api/admin/v1/api-usage?accounting=usage-observation.v1'))
    expect(forbidden.status).toBe(403)
    expect(mocks.aiReport).not.toHaveBeenCalled()
  })
})
