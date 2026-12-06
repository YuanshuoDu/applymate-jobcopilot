import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Prisma } from '@prisma/client'
import { MODEL_USAGE_OBSERVATION_SCHEMA_VERSION } from '@jobcopilot/agent-model'

const mocks = vi.hoisted(() => ({ transaction: vi.fn(), queryRaw: vi.fn(), executeRaw: vi.fn(), quotaFindMany: vi.fn(), options: null as unknown }))
vi.mock('@/lib/db', () => ({ db: { $transaction: mocks.transaction } }))
import { readAdminAiUsageReport, reconcileUsageCost } from './admin-api-usage-report-reader'

const since = new Date('2026-12-01T00:00:00.000Z')
const now = new Date('2026-12-06T12:00:00.000Z')
const day = new Date('2026-12-06T00:00:00.000Z')
const eventAt = new Date('2026-12-06T10:00:00.000Z')
const version = MODEL_USAGE_OBSERVATION_SCHEMA_VERSION

function legacyRow() {
  return { calls: 2, errors: 0, latencyTotal: 20, inputTokens: 10, outputTokens: 20, cost: 0.1, lastEventAt: new Date('2026-12-05T10:00:00.000Z') }
}

describe('admin AI usage report reader', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    const observed = {
      id: 'private-event-id', createdAt: eventAt, day, userId: 'private-user-id', provider: 'private-provider', model: 'private-model',
      featureKey: 'agent', runtime: 'worker', credentialSource: 'platform', inputTokens: 5, outputTokens: 0, estimatedCostUsd: 0,
      usageObservationSchemaVersion: version,
      usageObservation: { schemaVersion: version, inputTokens: { kind: 'known', value: 5 }, outputTokens: { kind: 'unknown', reason: 'usage_not_reported' }, cost: { kind: 'known', value: 0.05, source: 'adapter_estimate' } },
      usageObservationIsSqlNull: false, latencyMs: 10, status: 'error',
    }
    mocks.queryRaw.mockImplementation((template: TemplateStringsArray, ...values: unknown[]) => {
      const query = Prisma.sql(template, ...(values as never[]))
      if (query.text.includes('COUNT(*)::bigint AS count FROM ai_usage_events')) return [{ count: 1 }]
      if (query.text.includes('ORDER BY created_at ASC, id COLLATE')) return [observed]
      if (query.text.includes('GROUP BY provider, model, credential_source')) return [{ ...legacyRow(), provider: 'private-provider', model: 'private-model', credentialSource: 'platform' }]
      if (query.text.includes("GROUP BY DATE_TRUNC('day', created_at)")) return [{ ...legacyRow(), day }]
      if (query.text.includes('GROUP BY user_id, provider, model')) return [{ ...legacyRow(), userId: 'private-user-id', provider: 'private-provider', model: 'private-model', featureKey: 'agent', runtime: 'worker', credentialSource: 'platform' }]
      if (query.text.includes('GROUP BY user_id')) return [{ ...legacyRow(), userId: 'private-user-id' }]
      return []
    })
    mocks.executeRaw.mockResolvedValue(0)
    mocks.quotaFindMany.mockResolvedValue([])
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => unknown, options: unknown) => {
      mocks.options = options
      return callback({ $queryRaw: mocks.queryRaw, $executeRaw: mocks.executeRaw, apiQuota: { findMany: mocks.quotaFindMany } })
    })
  })

  it('combines legacy and partial groups in a read-only repeatable-read snapshot', async () => {
    const report = await readAdminAiUsageReport({ since, now, provider: 'private-provider', selectedUserId: 'private-user-id' })
    expect(mocks.options).toMatchObject({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 2_000, timeout: 15_000 })
    expect(mocks.executeRaw).toHaveBeenNthCalledWith(1, expect.anything())
    expect(report.summary).toMatchObject({ calls: 3, tokens: null, errors: 1 })
    expect(report.summary.costUsd).toBeCloseTo(0.15)
    expect(report.summary.accounting).toMatchObject({ totalTokens: { knownTotal: 30, unknownCount: 1 }, outputTokens: { knownTotal: 20, unknownCount: 1 } })
    expect(report.providers).toEqual([expect.objectContaining({ calls: 3, inputTokens: 15, outputTokens: null, errors: 1 })])
    expect(report.providers[0].cost).toBeCloseTo(0.15)
    expect(report.trend).toEqual([expect.objectContaining({ calls: 3, units: null,
      accounting: expect.objectContaining({ totalTokens: { knownTotal: 30, unknownCount: 1 } }) })])
    expect(report.trend[0].cost).toBeCloseTo(0.15)
    expect(report.users).toEqual([expect.objectContaining({ calls: 3, tokens: null })])
    expect(report.users[0].cost).toBeCloseTo(0.15)
    expect(report.userDetails).toEqual([expect.objectContaining({ calls: 3, tokens: null })])
    expect(report.hasUnknown).toBe(true)
    expect(JSON.stringify(report)).not.toContain('private-event-id')
    expect(JSON.stringify(report)).not.toContain('usage_not_reported')
  })

  it('uses the calls-based gamma bound with a strict dollar cap', () => {
    expect(reconcileUsageCost(0.025, 0.025 + 9.81e-15, 25_000, 25_000)).toBe(true)
    expect(reconcileUsageCost(1e12, 1e12, 1, 1)).toBe(true)
    expect(reconcileUsageCost(1e12, 1e12 + 0.001, 25_000, 25_000)).toBe(false)
    expect(reconcileUsageCost(0.1, Number.NaN, 25_000, 25_000)).toBe(false)
    expect(reconcileUsageCost(0.1, Number.POSITIVE_INFINITY, 25_000, 25_000)).toBe(false)
  })
})
