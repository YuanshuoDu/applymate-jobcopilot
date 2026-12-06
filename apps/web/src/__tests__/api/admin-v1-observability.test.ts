import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ requireAdmin: vi.fn(), snapshot: vi.fn(), audit: vi.fn(), queue: vi.fn() }))

vi.mock('@/lib/admin/authorization', () => ({
  requireAdmin: mocks.requireAdmin,
  isAdminResponse: (value: unknown) => value instanceof Response,
}))
vi.mock('@/lib/admin/observability', () => ({ getObservabilitySnapshot: mocks.snapshot }))
vi.mock('@/lib/admin/audit', () => ({ writeAdminAudit: mocks.audit }))
vi.mock('@/lib/admin/queue-slo', () => ({ getQueueSloSnapshot: mocks.queue }))

describe('GET /api/admin/v1/observability', () => {
  beforeEach(() => {
    vi.resetModules()
    mocks.requireAdmin.mockReset()
    mocks.snapshot.mockReset()
    mocks.audit.mockReset()
    mocks.queue.mockReset()
    mocks.requireAdmin.mockResolvedValue({ userId: 'admin-1', roleKey: 'operations', requestId: 'request-1', permissions: ['observability.read'] })
    mocks.snapshot.mockResolvedValue({
      overall: { total: 3 },
      byAts: [],
      ai: { available: true, calls: 2, errors: 0, errorRate: 0, estimatedCostUsd: 0, avgLatencyMs: 4, costObservation: { state: 'complete' } },
    })
    mocks.queue.mockResolvedValue({ available: false, waiting: 0, active: 0, failed: 0, stuck: 0, deadLetter: 0 })
  })

  it('requires observability.read before reading aggregates', async () => {
    mocks.requireAdmin.mockResolvedValue(new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }))
    const { GET } = await import('@/app/api/admin/v1/observability/route')
    const response = await GET(new Request('http://localhost/api/admin/v1/observability') as never)
    expect(response.status).toBe(403)
    expect(mocks.snapshot).not.toHaveBeenCalled()
  })

  it('returns no-store aggregates only for an authorized actor', async () => {
    const { GET } = await import('@/app/api/admin/v1/observability/route')
    const response = await GET(new Request('http://localhost/api/admin/v1/observability') as never)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({
      overall: { total: 3 },
      byAts: [],
      ai: { available: true, calls: 2, errors: 0, errorRate: 0, estimatedCostUsd: 0, avgLatencyMs: 4 },
      queue: { available: false, waiting: 0, active: 0, failed: 0, stuck: 0, deadLetter: 0 },
    })
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'observability.viewed', actorUserId: 'admin-1' }))
  })

  it('returns an explicit 503 for incomplete cost to legacy clients', async () => {
    mocks.snapshot.mockResolvedValue({
      overall: { total: 3 },
      byAts: [],
      ai: { available: true, calls: 2, errors: 0, errorRate: 0, estimatedCostUsd: null, avgLatencyMs: 4, costObservation: { state: 'partial', unknownCount: 1 } },
    })
    const { GET } = await import('@/app/api/admin/v1/observability/route')
    const response = await GET(new Request('http://localhost/api/admin/v1/observability') as never)
    expect(response.status).toBe(503)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({ error: 'AI cost observation is unavailable', code: 'ai_cost_observation_unavailable', state: 'partial' })
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'observability.viewed' }))
  })

  it('returns nullable cost state only to the explicit observation-aware caller', async () => {
    mocks.snapshot.mockResolvedValue({
      overall: { total: 3 },
      byAts: [],
      ai: { available: true, calls: 2, errors: 1, errorRate: 50, estimatedCostUsd: null, avgLatencyMs: 4, costObservation: { state: 'partial', unknownCount: 1 } },
    })
    const { GET } = await import('@/app/api/admin/v1/observability/route')
    const response = await GET(new Request('http://localhost/api/admin/v1/observability?includeAiCostObservation=1') as never)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toMatchObject({
      accountingVersion: 'ai-cost-observation.v1',
      ai: { estimatedCostUsd: null, costObservation: { state: 'partial', unknownCount: 1 } },
    })
  })

  it('rejects repeated or unsupported observation opt-ins after authorization', async () => {
    const { GET } = await import('@/app/api/admin/v1/observability/route')
    for (const query of ['?includeAiCostObservation=true', '?includeAiCostObservation=1&includeAiCostObservation=1']) {
      const response = await GET(new Request(`http://localhost/api/admin/v1/observability${query}`) as never)
      expect(response.status).toBe(400)
    }
    expect(mocks.requireAdmin).toHaveBeenCalledTimes(2)
    expect(mocks.snapshot).not.toHaveBeenCalled()
  })
})
