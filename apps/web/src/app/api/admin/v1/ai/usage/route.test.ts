import { NextRequest, NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { MODEL_USAGE_OBSERVATION_SCHEMA_VERSION } from '@jobcopilot/agent-model'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseUsageAccountingResponse } from '@/components/admin/AdminAiUsageTrends'

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  queryRaw: vi.fn(),
  executeRaw: vi.fn(),
  transaction: vi.fn(),
}))
vi.mock('@/lib/admin/authorization', () => ({
  requireAdmin: mocks.requireAdmin,
  isAdminResponse: (value: unknown) => value instanceof NextResponse,
}))
vi.mock('@/lib/db', () => ({ db: { $transaction: mocks.transaction } }))
import { GET } from './route'

type TransactionCallback = (tx: Prisma.TransactionClient) => Promise<unknown>
type ObservationRow = {
  id: string
  created_at: Date
  day: Date
  provider: string
  model: string
  status: string
  input_tokens: number
  output_tokens: number
  estimated_cost_usd: number
  usage_observation_schema_version: string | null
  usage_observation: unknown
  usage_observation_is_sql_null: boolean
  latency_ms: number | null
}

const version = MODEL_USAGE_OBSERVATION_SCHEMA_VERSION
const observationPayload = {
  schemaVersion: version,
  inputTokens: { kind: 'known', value: 2 },
  outputTokens: { kind: 'known', value: 3 },
  cost: { kind: 'known', value: 0.01, source: 'adapter_estimate' },
}
const createdAt = new Date('2026-11-12T08:30:00.000Z')

function observation(id: string, overrides: Partial<ObservationRow> = {}): ObservationRow {
  return {
    id,
    created_at: createdAt,
    day: new Date('2026-11-12T00:00:00.000Z'),
    provider: 'minimax',
    model: 'MiniMax-M3',
    status: 'success',
    input_tokens: 2,
    output_tokens: 3,
    estimated_cost_usd: 0.01,
    usage_observation_schema_version: version,
    usage_observation: observationPayload,
    usage_observation_is_sql_null: false,
    latency_ms: 80,
    ...overrides,
  }
}

function queryCalls(): unknown[][] {
  return mocks.queryRaw.mock.calls as unknown[][]
}

function queryText(call: unknown[]): string {
  return String(call[0])
}

function installObservationPages(rows: ObservationRow[]) {
  let totalReturned = 0
  let observationQueries = 0
  mocks.queryRaw.mockImplementation(async (...call: unknown[]) => {
    const sql = String(call[0])
    if (sql.includes("GROUP BY DATE_TRUNC('day', created_at)")) return []
    if (sql.includes('GROUP BY provider, model')) return []
    const values = call.slice(1)
    const since = values[0] as Date
    const hasCursor = sql.includes('(created_at, id) > ($2, $3)')
    const cursorDate = hasCursor ? values[1] as Date : null
    const cursorId = hasCursor ? String(values[2]) : ''
    const limit = Number(values[values.length - 1])
    const page = rows.filter(row => row.created_at >= since && (!hasCursor
      || row.created_at.getTime() > cursorDate!.getTime()
      || (row.created_at.getTime() === cursorDate!.getTime() && row.id > cursorId))).slice(0, limit)
    totalReturned += page.length
    observationQueries += 1
    return page
  })
  return {
    get totalReturned() { return totalReturned },
    get observationQueries() { return observationQueries },
  }
}

describe('GET /api/admin/v1/ai/usage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-13T12:00:00.000Z'))
    mocks.requireAdmin.mockResolvedValue({
      userId: 'admin-1',
      permissions: ['ai_budget.read'],
      roleKey: 'ops',
      requestId: 'req-1',
    })
    mocks.executeRaw.mockResolvedValue(0)
    const tx = {
      $queryRawUnsafe: mocks.queryRaw,
      $executeRawUnsafe: mocks.executeRaw,
    } as unknown as Prisma.TransactionClient
    mocks.transaction.mockImplementation(async (callback, _options) =>
      (callback as TransactionCallback)(tx))
  })

  afterEach(() => { vi.useRealTimers(); mocks.queryRaw.mockReset() })

  it('preserves legacy values and excludes pending rows under the original admin filter', async () => {
    mocks.queryRaw
      .mockResolvedValueOnce([{
        day: new Date('2026-11-12T00:00:00Z'),
        calls: 2, errors: 1, knowncosttotal: 0.03, unknowncostcount: 0,
        latencytotal: 160, latencycount: 2,
      }])
      .mockResolvedValueOnce([{
        provider: 'minimax', model: 'MiniMax-M3',
        calls: 2, errors: 1, knowncosttotal: 0.03, unknowncostcount: 0,
        latencytotal: 160, latencycount: 2,
      }])
      .mockResolvedValueOnce([])

    const response = await GET(new NextRequest('http://localhost/api/admin/v1/ai/usage?days=7'))
    const payload = await response.json()

    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(response.headers.get('x-request-id')).toBe('req-1')
    expect(payload.summary).toEqual({ calls: 2, errors: 1, errorRate: 50, costUsd: 0.03 })
    expect(payload.trend[0]).toEqual({
      day: '2026-11-12T00:00:00.000Z', calls: 2, errors: 1, cost: 0.03, avgLatency: 80,
    })
    expect(payload.providers[0]).toEqual({
      provider: 'minimax', model: 'MiniMax-M3', calls: 2, errors: 1, cost: 0.03, avgLatency: 80,
    })
    expect(mocks.requireAdmin).toHaveBeenCalledWith('ai_budget.read', expect.any(NextRequest))

    const calls = queryCalls()
    expect(calls).toHaveLength(3)
    expect(queryText(calls[0])).toContain('usage_observation_schema_version IS NULL AND usage_observation IS NULL')
    expect(queryText(calls[0])).toContain("estimated_cost_usd::text NOT IN ('NaN', 'Infinity', '-Infinity')")
    expect(queryText(calls[0])).toContain("status IN ('success', 'error')")
    expect(queryText(calls[0])).toContain('created_at >= $1')
    expect(calls[0].slice(1)).toEqual([new Date('2026-11-06T12:00:00.000Z')])
    expect(queryText(calls[1])).toContain('GROUP BY provider, model')
    expect(queryText(calls[2])).toContain('usage_observation_schema_version, usage_observation')
    expect(queryText(calls[2])).toContain('usage_observation IS NULL AS usage_observation_is_sql_null')
    expect(queryText(calls[2])).toContain('ORDER BY created_at ASC, id ASC')
    expect(queryText(calls[2])).toContain('LIMIT $2')
    expect(calls[2].slice(1)).toEqual([new Date('2026-11-06T12:00:00.000Z'), 500])

    expect(mocks.executeRaw.mock.calls[0][0]).toBe('SET TRANSACTION READ ONLY')
    const options = mocks.transaction.mock.calls[0][1] as Record<string, unknown>
    expect(options.isolationLevel).toBe(Prisma.TransactionIsolationLevel.RepeatableRead)
    expect(options.timeout).toBe(30_000)
  })

  it('retains a historical legacy zero as known zero', async () => {
    mocks.queryRaw
      .mockResolvedValueOnce([{
        day: new Date('2026-11-12T00:00:00Z'),
        calls: 1, errors: 0, knowncosttotal: 0, unknowncostcount: 0,
        latencytotal: 20, latencycount: 1,
      }])
      .mockResolvedValueOnce([{
        provider: 'legacy', model: 'zero',
        calls: 1, errors: 0, knowncosttotal: 0, unknowncostcount: 0,
        latencytotal: 20, latencycount: 1,
      }])
      .mockResolvedValueOnce([])

    const response = await GET(new NextRequest('http://localhost/api/admin/v1/ai/usage'))
    const payload = await response.json()

    expect(payload.summary).toEqual({ calls: 1, errors: 0, errorRate: 0, costUsd: 0 })
    expect(payload.trend[0].cost).toBe(0)
    expect(payload.providers[0].cost).toBe(0)
  })

  it('retains a valid observed zero as known zero', async () => {
    mocks.queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([observation('observed-zero', {
        usage_observation: { ...observationPayload, cost: { kind: 'known', value: 0, source: 'adapter_estimate' } },
        estimated_cost_usd: 0,
      })])

    const response = await GET(new NextRequest('http://localhost/api/admin/v1/ai/usage?accounting=usage-observation.v1'))
    const payload = await response.json()

    expect(payload.accountingVersion).toBe('usage-observation.v1')
    expect(payload.summary.costUsd).toBe(payload.summary.costObservation.knownTotal)
    expect(payload.summary.costObservation).toEqual({ knownTotal: 0, unknownCount: 0 })
    expect(payload.trend[0].cost).toBe(0)
    expect(payload.providers[0].cost).toBe(0)
  })

  it('keeps summary, daily, and provider unknown-cost counts reconciled across legacy and observed rows', async () => {
    const firstDay = new Date('2026-11-12T00:00:00.000Z')
    const secondDay = new Date('2026-11-13T00:00:00.000Z')
    mocks.queryRaw
      .mockResolvedValueOnce([
        { day: firstDay, calls: 2, errors: 1, knowncosttotal: 0.1, unknowncostcount: 1, latencytotal: 20, latencycount: 2 },
        { day: secondDay, calls: 1, errors: 0, knowncosttotal: 0.05, unknowncostcount: 0, latencytotal: 10, latencycount: 1 },
      ])
      .mockResolvedValueOnce([
        { provider: 'provider-a', model: 'model-a', calls: 2, errors: 1, knowncosttotal: 0.1, unknowncostcount: 1, latencytotal: 20, latencycount: 2 },
        { provider: 'provider-b', model: 'model-b', calls: 1, errors: 0, knowncosttotal: 0.05, unknowncostcount: 0, latencytotal: 10, latencycount: 1 },
      ])
      .mockResolvedValueOnce([
        observation('observed-known', {
          provider: 'provider-a', model: 'model-a', day: firstDay,
          usage_observation: { ...observationPayload, cost: { kind: 'known', value: 0.2, source: 'adapter_estimate' } },
          estimated_cost_usd: 0.2,
        }),
        observation('observed-unknown', {
          provider: 'provider-b', model: 'model-b', day: secondDay,
          usage_observation: { ...observationPayload, cost: { kind: 'unknown' } },
          estimated_cost_usd: 100,
        }),
      ])

    const response = await GET(new NextRequest('http://localhost/api/admin/v1/ai/usage?accounting=usage-observation.v1'))
    const payload = await response.json()
    const sumUnknown = (rows: Array<{ costObservation: { unknownCount: number } }>) =>
      rows.reduce((sum, row) => sum + row.costObservation.unknownCount, 0)

    expect(payload.summary.calls).toBe(5)
    expect(payload.accountingVersion).toBe('usage-observation.v1')
    expect(payload.summary.costObservation.knownTotal).toBeCloseTo(0.35, 12)
    expect(payload.summary.costObservation.unknownCount).toBe(2)
    expect(payload.summary.costObservation.unknownCount).toBe(sumUnknown(payload.trend))
    expect(payload.summary.costObservation.unknownCount).toBe(sumUnknown(payload.providers))
    expect(payload.trend.map((row: { calls: number }) => row.calls).reduce((a: number, b: number) => a + b, 0)).toBe(payload.summary.calls)
    expect(payload.providers.map((row: { calls: number }) => row.calls).reduce((a: number, b: number) => a + b, 0)).toBe(payload.summary.calls)
    expect(payload.trend[0].costObservation.knownTotal).toBeCloseTo(0.3, 12)
    expect(payload.trend[0].costObservation.unknownCount).toBe(1)
    expect(payload.trend[1].costObservation).toEqual({ knownTotal: 0.05, unknownCount: 1 })
    expect(payload.providers[0].costObservation.knownTotal).toBeCloseTo(0.3, 12)
    expect(payload.providers[0].costObservation.unknownCount).toBe(1)
    expect(payload.providers[1].costObservation).toEqual({ knownTotal: 0.05, unknownCount: 1 })
  })

  it('passes a 100,000-call route report through the dashboard parser within capped rounding tolerance', async () => {
    const days = Array.from({ length: 100 }, (_, index) => ({
      day: new Date(Date.UTC(2026, 7, 6 + index)), calls: 1_000, errors: 0,
      knowncosttotal: 600, unknowncostcount: 0, latencytotal: 80_000, latencycount: 1_000,
    }))
    mocks.queryRaw
      .mockResolvedValueOnce(days)
      .mockResolvedValueOnce([{
        provider: 'one-provider', model: 'one-model', calls: 100_000, errors: 0,
        knowncosttotal: 60_000.0000009, unknowncostcount: 0, latencytotal: 8_000_000, latencycount: 100_000,
      }])
      .mockResolvedValueOnce([])

    const response = await GET(new NextRequest('http://localhost/api/admin/v1/ai/usage?days=100&accounting=usage-observation.v1'))
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(parseUsageAccountingResponse(payload)).not.toBeNull()
    expect(payload.summary.costObservation.knownTotal).toBe(60_000)
    expect(payload.providers[0].costObservation.knownTotal).toBe(60_000.0000009)
  })

  it('returns a non-cacheable work-limit failure without partial totals after one overflow witness', async () => {
    const rows = Array.from({ length: 25_100 }, (_, index) =>
      observation('overflow-' + String(index).padStart(6, '0')))
    const reads = installObservationPages(rows)

    const response = await GET(new NextRequest('http://localhost/api/admin/v1/ai/usage?accounting=usage-observation.v1'))
    const payload = await response.json()

    expect(response.status).toBe(503)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(payload).toEqual({
      error: 'AI usage observation window exceeds the read limit',
      code: 'ai_usage_observation_work_limit_exceeded',
    })
    expect(JSON.stringify(payload)).not.toContain('knownTotal')
    expect(reads.totalReturned).toBe(25_001)
    expect(reads.observationQueries).toBe(51)
    const pages = queryCalls().filter(call => queryText(call).includes('usage_observation_schema_version, usage_observation'))
    expect(Number(pages.at(-1)?.at(-1))).toBe(1)
  })

  it('keyset-pages observations with a stable repeated-timestamp cursor and never falls back to placeholders', async () => {
    const firstPage = Array.from({ length: 500 }, (_, index) =>
      observation('row-' + String(index).padStart(3, '0')))
    const invalid = observation('private-row-id', {
      usage_observation: { ...observationPayload, schemaVersion: 'future-version', reason: 'private-reason' },
      estimated_cost_usd: 77,
    })
    mocks.queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce([invalid])

    const response = await GET(new NextRequest('http://localhost/api/admin/v1/ai/usage?days=30&accounting=usage-observation.v1'))
    const payload = await response.json()

    expect(payload.summary.calls).toBe(501)
    expect(payload.accountingVersion).toBe('usage-observation.v1')
    expect(payload.summary.costUsd).toBeNull()
    expect(payload.summary.costObservation.knownTotal).toBeCloseTo(5, 12)
    expect(payload.summary.costObservation.unknownCount).toBe(1)
    expect(payload.trend[0].cost).toBeNull()
    expect(payload.trend[0].costObservation.knownTotal).toBeCloseTo(5, 12)
    expect(payload.trend[0].costObservation.unknownCount).toBe(1)
    expect(payload.providers[0].cost).toBeNull()
    expect(payload.providers[0].costObservation.knownTotal).toBeCloseTo(5, 12)
    expect(payload.providers[0].costObservation.unknownCount).toBe(1)
    const serialized = JSON.stringify(payload)
    expect(serialized).not.toContain('private-row-id')
    expect(serialized).not.toContain('private-reason')

    const calls = queryCalls()
    expect(calls).toHaveLength(4)
    expect(queryText(calls[2])).toContain('LIMIT $2')
    expect(queryText(calls[3])).toContain('(created_at, id) > ($2, $3)')
    expect(queryText(calls[3])).toContain('ORDER BY created_at ASC, id ASC')
    expect(queryText(calls[3])).toContain('LIMIT $4')
    expect(queryText(calls[3])).not.toContain('OFFSET')
    expect(calls[3].slice(1)).toEqual([
      new Date('2026-10-14T12:00:00.000Z'), createdAt, 'row-499', 500,
    ])
  })

  it('fails closed for JSON null, marker/payload mismatch, missing payload, and unsupported versions', async () => {
    mocks.queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        observation('json-null', {
          usage_observation_schema_version: null,
          usage_observation: null,
          usage_observation_is_sql_null: false,
          estimated_cost_usd: 11,
        }),
        observation('mismatch', {
          usage_observation: { ...observationPayload, schemaVersion: 'future-version' },
          estimated_cost_usd: 22,
        }),
        observation('missing-payload', {
          usage_observation: null,
          usage_observation_is_sql_null: true,
          estimated_cost_usd: 33,
        }),
        observation('unsupported-marker', {
          usage_observation_schema_version: 'future-version',
          estimated_cost_usd: 44,
        }),
      ])

    const response = await GET(new NextRequest('http://localhost/api/admin/v1/ai/usage?accounting=usage-observation.v1'))
    const payload = await response.json()

    expect(payload.summary.calls).toBe(4)
    expect(payload.accountingVersion).toBe('usage-observation.v1')
    expect(payload.summary.costUsd).toBeNull()
    expect(payload.summary.costObservation).toEqual({ knownTotal: 0, unknownCount: 4 })
    expect(payload.providers[0].costObservation).toEqual({ knownTotal: 0, unknownCount: 4 })
    const serialized = JSON.stringify(payload)
    expect(serialized).not.toContain('json-null')
    expect(serialized).not.toContain('future-version')
  })

  it('returns the admin denial before opening a database snapshot', async () => {
    mocks.requireAdmin.mockResolvedValue(NextResponse.json({ error: 'forbidden' }, { status: 403 }))

    const response = await GET(new NextRequest('http://localhost/api/admin/v1/ai/usage'))

    expect(response.status).toBe(403)
    expect(mocks.transaction).not.toHaveBeenCalled()
  })

  it('returns structured unavailable for legacy clients when any cost is unknown', async () => {
    mocks.queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([observation('unknown-cost', {
        usage_observation: { ...observationPayload, cost: { kind: 'unknown' } },
        estimated_cost_usd: 100,
      })])

    const response = await GET(new NextRequest('http://localhost/api/admin/v1/ai/usage'))
    const payload = await response.json()

    expect(response.status).toBe(503)
    expect(response.headers.get('x-request-id')).toBe('req-1')
    expect(payload).toEqual({ error: 'AI usage cost unavailable', code: 'ai_usage_cost_unavailable' })
    expect(JSON.stringify(payload)).not.toContain('knownTotal')
  })

  it('rejects unsupported or repeated accounting options before opening a snapshot', async () => {
    const unsupported = await GET(new NextRequest('http://localhost/api/admin/v1/ai/usage?accounting=future'))
    expect(unsupported.status).toBe(400)
    expect(await unsupported.json()).toEqual({ error: 'Unsupported accounting mode', code: 'unsupported_accounting_mode' })
    const repeated = await GET(new NextRequest('http://localhost/api/admin/v1/ai/usage?accounting=usage-observation.v1&accounting=usage-observation.v1'))
    expect(repeated.status).toBe(400)
    expect(mocks.requireAdmin).toHaveBeenCalledTimes(2)
    expect(mocks.transaction).not.toHaveBeenCalled()
  })
})
