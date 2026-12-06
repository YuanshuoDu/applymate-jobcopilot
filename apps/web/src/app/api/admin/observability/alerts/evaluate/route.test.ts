import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  snapshot: vi.fn(),
  queue: vi.fn(),
  findRules: vi.fn(),
  upsertRule: vi.fn(),
  findEvent: vi.fn(),
  createEvent: vi.fn(),
  updateEvent: vi.fn(),
  updateRule: vi.fn(),
  createIncident: vi.fn(),
  audit: vi.fn(),
  notify: vi.fn(),
}))

vi.mock('@/lib/admin/observability', () => ({ getObservabilitySnapshot: mocks.snapshot }))
vi.mock('@/lib/admin/queue-slo', () => ({ getQueueSloSnapshot: mocks.queue }))
vi.mock('@/lib/admin/audit', () => ({ writeAdminAudit: mocks.audit }))
vi.mock('@/lib/admin/admin-notifications', () => ({ notifyAdministrators: mocks.notify }))
vi.mock('@/lib/admin/redis-usage', () => ({
  readRedisUsage: vi.fn(),
  redisCostAlertThreshold: () => null,
  redisUsageConfig: () => ({}),
}))
vi.mock('@/lib/admin/neon-usage', () => ({
  readNeonUsage: vi.fn(),
  neonCostAlertThreshold: () => null,
}))
vi.mock('@/lib/admin/azure-key-vault-usage', () => ({
  readAzureKeyVaultUsage: vi.fn(),
  azureKeyVaultCostAlert: () => null,
  azureKeyVaultUsageConfig: () => null,
}))
vi.mock('@/lib/db', () => ({
  db: {
    adminAlertRule: { findMany: mocks.findRules, upsert: mocks.upsertRule, update: mocks.updateRule },
    adminAlertEvent: { findFirst: mocks.findEvent, create: mocks.createEvent, update: mocks.updateEvent },
    adminIncident: { create: mocks.createIncident },
  },
}))

import { GET } from './route'

function alertRule(metric: string, operator: string, threshold = 1) {
  return { id: 'rule-id', key: metric === 'ai_cost_usd' ? 'ai.cost' : 'ops.success', name: 'Alert', metric, operator, threshold, windowMin: 5, severity: 'high', enabled: true }
}

function snapshot(costState: 'complete' | 'partial' | 'unavailable', estimatedCostUsd: number | null) {
  return {
    overall: { successRate: 25, captchaRate: 0, avgDurationMs: 20 },
    ai: {
      errorRate: 0,
      estimatedCostUsd,
      costObservation: costState === 'partial' ? { state: costState, unknownCount: 1 } : { state: costState },
    },
  }
}

function request(authorized = true) {
  return new NextRequest('http://localhost/api/admin/observability/alerts/evaluate', {
    headers: authorized ? { authorization: 'Bearer test-secret' } : {},
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('CRON_SECRET', 'test-secret')
  mocks.findRules.mockResolvedValue([])
  mocks.upsertRule.mockResolvedValue(null)
  mocks.findEvent.mockResolvedValue(null)
  mocks.createEvent.mockResolvedValue({ id: 'event-id' })
  mocks.updateEvent.mockResolvedValue({})
  mocks.updateRule.mockResolvedValue({})
  mocks.createIncident.mockResolvedValue({ id: 'incident-id' })
  mocks.audit.mockResolvedValue(undefined)
  mocks.notify.mockResolvedValue(undefined)
  mocks.queue.mockResolvedValue({ available: true, stuck: 0, failed: 0, deadLetter: 0 })
  mocks.snapshot.mockResolvedValue(snapshot('complete', 0))
})

afterEach(() => vi.unstubAllEnvs())

describe('admin observability alert evaluation', () => {
  it.each([
    ['partial', 'gt'],
    ['partial', 'gte'],
    ['partial', 'lt'],
    ['partial', 'lte'],
    ['unavailable', 'gt'],
    ['unavailable', 'gte'],
    ['unavailable', 'lt'],
    ['unavailable', 'lte'],
  ] as const)('reports %s cost as unavailable and skips %s without alert side effects', async (state, operator) => {
    mocks.findRules.mockResolvedValue([alertRule('ai_cost_usd', operator, 1)])
    // A stale numeric compatibility value must not override an incomplete observation.
    mocks.snapshot.mockResolvedValue(snapshot(state, 0))

    const response = await GET(request())

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      checked: 1,
      fired: [],
      unavailable: [{ key: 'ai.cost', state }],
    })
    expect(mocks.findEvent).not.toHaveBeenCalled()
    expect(mocks.createEvent).not.toHaveBeenCalled()
    expect(mocks.createIncident).not.toHaveBeenCalled()
    expect(mocks.notify).not.toHaveBeenCalled()
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'observability.alerts_evaluated',
      after: { checked: 1, fired: [], unavailable: [{ key: 'ai.cost', state }] },
    }))
  })

  it.each([
    ['gt', false],
    ['gte', true],
    ['lt', false],
    ['lte', true],
  ] as const)('evaluates a complete known-zero cost with %s', async (operator, expectedToFire) => {
    mocks.findRules.mockResolvedValue([alertRule('ai_cost_usd', operator, 0)])

    const response = await GET(request())

    await expect(response.json()).resolves.toMatchObject({ fired: expectedToFire ? ['ai.cost'] : [], unavailable: [] })
    if (expectedToFire) {
      expect(mocks.createEvent).toHaveBeenCalledWith({ data: expect.objectContaining({ metric: 'ai_cost_usd', value: 0 }) })
      expect(mocks.createIncident).toHaveBeenCalledTimes(1)
    } else {
      expect(mocks.createEvent).not.toHaveBeenCalled()
      expect(mocks.createIncident).not.toHaveBeenCalled()
    }
  })

  it('keeps non-cost metrics evaluable while AI cost is unknown', async () => {
    mocks.findRules.mockResolvedValue([alertRule('success_rate', 'lt', 50)])
    mocks.snapshot.mockResolvedValue(snapshot('partial', null))

    const response = await GET(request())

    await expect(response.json()).resolves.toMatchObject({ fired: ['ops.success'], unavailable: [] })
    expect(mocks.createEvent).toHaveBeenCalledWith({ data: expect.objectContaining({ metric: 'success_rate', value: 25 }) })
  })

  it('rejects missing cron authorization before reading rules or snapshots', async () => {
    const response = await GET(request(false))

    expect(response.status).toBe(401)
    expect(mocks.findRules).not.toHaveBeenCalled()
    expect(mocks.snapshot).not.toHaveBeenCalled()
  })
})
