import { Prisma } from '@prisma/client'
import { MODEL_USAGE_OBSERVATION_SCHEMA_VERSION } from '@jobcopilot/agent-model'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  executeRaw: vi.fn(),
  aggregate: vi.fn(),
  count: vi.fn(),
  queryRaw: vi.fn(),
}))

vi.mock('@/lib/db', () => ({ db: { $transaction: mocks.transaction } }))

import { readAdminAiUsageSnapshot } from './observability-ai-usage-reader'

const since = new Date('2026-12-05T00:00:00.000Z')
const until = new Date('2026-12-06T00:00:00.000Z')
const observationVersion = MODEL_USAGE_OBSERVATION_SCHEMA_VERSION

function row(id: string, cost: unknown, compatibilityCost = 0) {
  return {
    id,
    createdAt: new Date('2026-12-05T12:00:00.000Z'),
    inputTokens: 0,
    outputTokens: 0,
    estimatedCostUsd: compatibilityCost,
    usageObservationSchemaVersion: observationVersion,
    usageObservationIsSqlNull: false,
    usageObservation: {
      schemaVersion: observationVersion,
      inputTokens: { kind: 'known', value: 0 },
      outputTokens: { kind: 'known', value: 0 },
      cost,
    },
  }
}

function sqlText(call: readonly unknown[]): string {
  const first = call[0]
  if (Array.isArray(first)) return first.map(String).join('?')
  if (first && typeof first === 'object' && 'text' in first && typeof first.text === 'string') return first.text
  return ''
}

function mockSummary(overrides: Partial<{ legacyKnownCost: number; legacyUnknownCount: bigint | number; nonLegacyCount: bigint | number }> = {}) {
  mocks.queryRaw.mockResolvedValueOnce([{
    legacyKnownCost: 0,
    legacyUnknownCount: BigInt(0),
    nonLegacyCount: BigInt(0),
    ...overrides,
  }])
}

describe('admin observability AI usage reader', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    const tx = {
      $executeRaw: mocks.executeRaw,
      $queryRaw: mocks.queryRaw,
      aiUsageEvent: { aggregate: mocks.aggregate, count: mocks.count },
    }
    mocks.transaction.mockImplementation(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx))
    mocks.aggregate.mockResolvedValue({ _count: { id: 2 }, _avg: { latencyMs: 42 } })
    mocks.count.mockResolvedValue(1)
    mocks.executeRaw.mockResolvedValue(0)
  })

  it('preserves legacy values and known zero using one read-only repeatable-read snapshot', async () => {
    mockSummary({ legacyKnownCost: 0.25 })

    await expect(readAdminAiUsageSnapshot(since, until)).resolves.toMatchObject({
      available: true,
      calls: 2,
      errors: 1,
      estimatedCostUsd: 0.25,
      avgLatencyMs: 42,
      costObservation: { state: 'complete' },
    })
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      maxWait: 5_000,
      timeout: 15_000,
    }))
    expect(mocks.executeRaw).toHaveBeenCalledTimes(1)
    expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(mocks.aggregate.mock.invocationCallOrder[0])
    expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(mocks.queryRaw.mock.invocationCallOrder[0])
    expect(sqlText(mocks.queryRaw.mock.calls[0])).toContain('usage_observation_schema_version IS NULL')
    expect(sqlText(mocks.queryRaw.mock.calls[0])).toContain('usage_observation IS NULL')
    expect(mocks.queryRaw).toHaveBeenCalledTimes(1)
  })

  it('treats a successful empty AI usage window as a known zero', async () => {
    mockSummary()
    mocks.aggregate.mockResolvedValue({ _count: { id: 0 }, _avg: { latencyMs: null } })
    mocks.count.mockResolvedValue(0)

    await expect(readAdminAiUsageSnapshot(since, until)).resolves.toMatchObject({
      available: true,
      calls: 0,
      errors: 0,
      estimatedCostUsd: 0,
      costObservation: { state: 'complete' },
    })
  })

  it('uses the parsed v1 cost and ignores compatibility placeholders', async () => {
    mockSummary({ legacyKnownCost: 0.1, nonLegacyCount: BigInt(1) })
    mocks.queryRaw.mockResolvedValueOnce([row('private-row-id', { kind: 'known', value: 0, source: 'adapter_estimate' }, 99)])

    const snapshot = await readAdminAiUsageSnapshot(since, until)
    expect(snapshot.estimatedCostUsd).toBe(0.1)
    expect(snapshot.costObservation).toEqual({ state: 'complete' })
    expect(JSON.stringify(snapshot)).not.toContain('private-row-id')
  })

  it('marks a fully read window partial when a valid v1 observation contains unknown cost', async () => {
    mockSummary({ nonLegacyCount: BigInt(1) })
    mocks.queryRaw.mockResolvedValueOnce([row('private-row-id', { kind: 'unknown', reason: 'settlement_unobserved' }, 500)])

    const snapshot = await readAdminAiUsageSnapshot(since, until)
    expect(snapshot).toMatchObject({ available: true, estimatedCostUsd: null, costObservation: { state: 'partial', unknownCount: 1 } })
    expect(JSON.stringify(snapshot)).not.toContain('settlement_unobserved')
    expect(JSON.stringify(snapshot)).not.toContain('private-row-id')
  })

  it.each([
    ['JSON null with a non-null SQL marker', { usageObservation: null, usageObservationIsSqlNull: false }],
    ['payload without its version marker', { usageObservationSchemaVersion: null }],
    ['unsupported version', { usageObservationSchemaVersion: 'future-version' }],
  ])('does not use compatibility cost for %s', async (_label, overrides) => {
    mockSummary({ nonLegacyCount: BigInt(1) })
    mocks.queryRaw.mockResolvedValueOnce([{
      ...row('private-row-id', { kind: 'known', value: 0.5, source: 'adapter_estimate' }, 77),
      ...overrides,
    }])

    await expect(readAdminAiUsageSnapshot(since, until)).resolves.toMatchObject({
      estimatedCostUsd: null,
      costObservation: { state: 'partial', unknownCount: 1 },
    })
  })

  it('treats invalid legacy costs as partial while preserving the SQL NULL legacy boundary', async () => {
    mockSummary({ legacyKnownCost: 0, legacyUnknownCount: BigInt(1) })

    await expect(readAdminAiUsageSnapshot(since, until)).resolves.toMatchObject({
      estimatedCostUsd: null,
      costObservation: { state: 'partial', unknownCount: 1 },
    })
    const query = sqlText(mocks.queryRaw.mock.calls[0])
    expect(query).toContain('estimated_cost_usd >= 0')
    expect(query).toContain('estimated_cost_usd < 0')
    expect(query).toContain("estimated_cost_usd::text IN ('NaN', 'Infinity', '-Infinity')")
  })

  it('returns unavailable without a subtotal when the non-legacy row cap is exceeded', async () => {
    mockSummary({ legacyKnownCost: 12, nonLegacyCount: BigInt(25_001) })

    await expect(readAdminAiUsageSnapshot(since, until)).resolves.toMatchObject({
      available: true,
      estimatedCostUsd: null,
      costObservation: { state: 'unavailable' },
    })
    expect(mocks.queryRaw).toHaveBeenCalledTimes(1)
  })

  it('keyset-pages ties by createdAt and C-collated id and reconciles the full row count', async () => {
    mockSummary({ nonLegacyCount: BigInt(501) })
    const timestamp = new Date('2026-12-05T12:00:00.000Z')
    const firstPage = Array.from({ length: 500 }, (_, index) => ({
      ...row(`id-${String(index).padStart(3, '0')}`, { kind: 'known', value: 0, source: 'adapter_estimate' }),
      createdAt: timestamp,
    }))
    mocks.queryRaw.mockResolvedValueOnce(firstPage).mockResolvedValueOnce([{
      ...row('id-500', { kind: 'known', value: 0, source: 'adapter_estimate' }),
      createdAt: timestamp,
    }])

    await expect(readAdminAiUsageSnapshot(since, until)).resolves.toMatchObject({
      estimatedCostUsd: 0,
      costObservation: { state: 'complete' },
    })
    expect(mocks.queryRaw).toHaveBeenCalledTimes(3)
    const secondPage = sqlText(mocks.queryRaw.mock.calls[2])
    expect(secondPage).toContain('(created_at, id COLLATE "C") >')
    expect(secondPage).toContain('ORDER BY created_at ASC, id COLLATE "C" ASC')
    expect(secondPage).not.toContain('OFFSET')
  })

  it('returns unavailable when page counts do not reconcile or the database read fails', async () => {
    mockSummary({ nonLegacyCount: BigInt(2) })
    mocks.queryRaw.mockResolvedValueOnce([row('id-1', { kind: 'known', value: 0, source: 'adapter_estimate' })])
      .mockResolvedValueOnce([])
    await expect(readAdminAiUsageSnapshot(since, until)).resolves.toMatchObject({
      estimatedCostUsd: null,
      costObservation: { state: 'unavailable' },
    })

    vi.clearAllMocks()
    const tx = { $executeRaw: mocks.executeRaw, $queryRaw: mocks.queryRaw, aiUsageEvent: { aggregate: mocks.aggregate, count: mocks.count } }
    mocks.transaction.mockImplementation(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx))
    mocks.executeRaw.mockResolvedValue(0)
    mocks.aggregate.mockResolvedValue({ _count: { id: 0 }, _avg: { latencyMs: null } })
    mocks.count.mockResolvedValue(0)
    mocks.queryRaw.mockRejectedValue(new Error('database unavailable'))
    await expect(readAdminAiUsageSnapshot(since, until)).resolves.toMatchObject({
      available: false,
      calls: 0,
      errors: 0,
      estimatedCostUsd: null,
      costObservation: { state: 'unavailable' },
    })
  })
})
