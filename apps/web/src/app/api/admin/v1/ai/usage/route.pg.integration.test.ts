import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'
import { Prisma, PrismaClient } from '@prisma/client'
import { MODEL_USAGE_OBSERVATION_SCHEMA_VERSION } from '@jobcopilot/agent-model'

const testHarness = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  interceptTransaction: false,
  transactionOptions: null as unknown,
  transactionCommands: [] as string[],
  barrierHit: false,
  onFirstLegacySelect: null as null | (() => void),
  waitForRelease: null as null | (() => Promise<void>),
}))

vi.mock('@/lib/admin/authorization', () => ({
  requireAdmin: testHarness.requireAdmin,
  isAdminResponse: (value: unknown) => value instanceof NextResponse,
}))

vi.mock('@/lib/db', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/db')>()
  const db = new Proxy(actual.db, {
    get(target, property, receiver) {
      if (property === '$transaction') {
        const delegate = Reflect.get(target, property, receiver)
        return (callback: unknown, options?: unknown) => {
          if (!testHarness.interceptTransaction || typeof callback !== 'function') {
            return Reflect.apply(delegate, target, [callback, options])
          }
          testHarness.transactionOptions = options
          testHarness.transactionCommands = []
          testHarness.barrierHit = false
          return Reflect.apply(delegate, target, [async (tx: object) => {
            const instrumented = new Proxy(tx, {
              get(txTarget, txProperty, txReceiver) {
                const method = Reflect.get(txTarget, txProperty, txReceiver) as unknown
                if (txProperty === '$executeRawUnsafe' && typeof method === 'function') {
                  return (...args: unknown[]) => {
                    const statement = typeof args[0] === 'string' ? args[0].trim() : ''
                    testHarness.transactionCommands.push(statement)
                    return Reflect.apply(method, txTarget, args)
                  }
                }
                if (txProperty === '$queryRawUnsafe' && typeof method === 'function') {
                  return async (...args: unknown[]) => {
                    const result = await Reflect.apply(method, txTarget, args)
                    const statement = typeof args[0] === 'string' ? args[0] : ''
                    if (!testHarness.barrierHit && statement.includes('GROUP BY DATE_TRUNC')) {
                      testHarness.barrierHit = true
                      testHarness.onFirstLegacySelect?.()
                      await testHarness.waitForRelease?.()
                    }
                    return result
                  }
                }
                return typeof method === 'function' ? method.bind(txTarget) : method
              },
            })
            return (callback as (transaction: unknown) => unknown)(instrumented)
          }, options])
        }
      }
      const value = Reflect.get(target, property, receiver) as unknown
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return { ...actual, db }
})

import { db } from '@/lib/db'
import { GET } from './route'

const expectedUrl = 'postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci'

function resolveDisposableUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!value) {
    if (process.env.CI === 'true' || process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === 'true') {
      throw new Error('Required admin usage PostgreSQL test service is unavailable')
    }
    return null
  }
  if (process.env.CI !== 'true' || process.env.AGENT_RUNTIME_PG_TEST_REQUIRED !== 'true' ||
    process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== 'true' || value !== expectedUrl ||
    process.env.DATABASE_URL !== expectedUrl) {
    throw new Error('Admin usage PostgreSQL test database guard failed')
  }
  return value
}

const databaseUrl = resolveDisposableUrl()
const describePg = databaseUrl ? describe : describe.skip
const fixturePrefix = `usage-route-pg-${randomUUID()}-`
const version = MODEL_USAGE_OBSERVATION_SCHEMA_VERSION
const knownZeroObservation = {
  schemaVersion: version,
  inputTokens: { kind: 'known', value: 2 },
  outputTokens: { kind: 'known', value: 3 },
  cost: { kind: 'known', value: 0, source: 'adapter_estimate' },
}
const pageObservation = {
  ...knownZeroObservation,
  cost: { kind: 'known', value: 0.0001, source: 'adapter_estimate' },
}

type UsageSeed = {
  id: string
  provider: string
  model: string
  estimatedCostUsd: number
  usageObservationSchemaVersion: string | null
  usageObservationIsSqlNull: boolean
  usageObservation: unknown
}

async function insertUsage(seed: UsageSeed): Promise<void> {
  const observationJson = seed.usageObservationIsSqlNull ? null : JSON.stringify(seed.usageObservation)
  await db.$executeRaw`
    INSERT INTO ai_usage_events
      (id, feature_key, provider, model, input_tokens, output_tokens, estimated_cost_usd,
       usage_observation_schema_version, usage_observation, latency_ms, status)
    VALUES (${seed.id}, 'agent', ${seed.provider}, ${seed.model}, 2, 3, ${seed.estimatedCostUsd},
      ${seed.usageObservationSchemaVersion}, ${observationJson}::jsonb, 25, 'success')
  `
}

async function insertPageRows(count: number, prefix: string): Promise<void> {
  const payload = JSON.stringify(pageObservation)
  await db.$executeRaw`
    INSERT INTO ai_usage_events
      (id, feature_key, provider, model, input_tokens, output_tokens, estimated_cost_usd,
       usage_observation_schema_version, usage_observation, latency_ms, status)
    SELECT ${prefix} || LPAD(n::text, 5, '0'), 'agent', 'same-time-provider', 'same-time-model',
      2, 3, 0, ${version}, ${payload}::jsonb, 1, 'success'
    FROM generate_series(1, ${count}) AS generated(n)
  `
}

function request(accounting = ''): NextRequest {
  const suffix = accounting ? `&accounting=${accounting}` : ''
  return new NextRequest(`http://localhost/api/admin/v1/ai/usage?days=365${suffix}`)
}

describePg('GET /api/admin/v1/ai/usage on disposable PostgreSQL', () => {
  let writer: PrismaClient | null = null
  let connected = false

  beforeAll(async () => {
    if (!databaseUrl) return
    await db.$connect()
    connected = true
    writer = new PrismaClient({ datasources: { db: { url: databaseUrl } } })
    await writer.$connect()
  }, 30_000)

  beforeEach(async () => {
    testHarness.requireAdmin.mockReset()
    testHarness.requireAdmin.mockResolvedValue({
      userId: 'pg-admin-witness',
      permissions: ['ai_budget.read'],
      roleKey: 'ops',
      requestId: 'admin-usage-pg-witness',
    })
    testHarness.interceptTransaction = false
    testHarness.transactionOptions = null
    testHarness.transactionCommands = []
    testHarness.barrierHit = false
    testHarness.onFirstLegacySelect = null
    testHarness.waitForRelease = null
    if (databaseUrl) await db.$executeRaw`DELETE FROM ai_usage_events WHERE id LIKE ${fixturePrefix + '%'} `
  })

  afterAll(async () => {
    if (connected) await db.$executeRaw`DELETE FROM ai_usage_events WHERE id LIKE ${fixturePrefix + '%'} `
    if (writer) await writer.$disconnect()
    if (connected) await db.$disconnect()
  })

  it('preserves dual-SQL-NULL legacy known zero and the exact v1 response shape', async () => {
    const id = fixturePrefix + 'legacy-zero'
    await insertUsage({
      id,
      provider: 'legacy-zero-provider',
      model: 'legacy-zero-model',
      estimatedCostUsd: 0,
      usageObservationSchemaVersion: null,
      usageObservationIsSqlNull: true,
      usageObservation: null,
    })
    const flags = await db.$queryRaw<Array<{ version_is_sql_null: boolean; observation_is_sql_null: boolean }>>`
      SELECT usage_observation_schema_version IS NULL AS version_is_sql_null,
        usage_observation IS NULL AS observation_is_sql_null
      FROM ai_usage_events WHERE id = ${id}
    `
    expect(flags[0]).toEqual({ version_is_sql_null: true, observation_is_sql_null: true })

    const response = await GET(request())
    const payload = await response.json()
    expect(response.status).toBe(200)
    expect(Object.keys(payload).sort()).toEqual(['days', 'providers', 'summary', 'trend'])
    expect(Object.keys(payload.summary).sort()).toEqual(['calls', 'costUsd', 'errorRate', 'errors'])
    expect(payload.summary).toEqual({ calls: 1, errors: 0, errorRate: 0, costUsd: 0 })
    expect(payload.trend).toHaveLength(1)
    expect(payload.trend[0]).toMatchObject({ calls: 1, errors: 0, cost: 0, avgLatency: 25 })
    expect(Object.keys(payload.trend[0]).sort()).toEqual(['avgLatency', 'calls', 'cost', 'day', 'errors'])
    expect(payload.providers).toEqual([{
      provider: 'legacy-zero-provider', model: 'legacy-zero-model', calls: 1,
      errors: 0, cost: 0, avgLatency: 25,
    }])
    expect(payload).not.toHaveProperty('accountingVersion')
    expect(payload.summary).not.toHaveProperty('costObservation')
    expect(testHarness.requireAdmin).toHaveBeenCalledWith('ai_budget.read', expect.any(NextRequest))
  }, 30_000)

  it('returns legacy 503 and opted-in unknown accounting for partial sentinel and JSON-null rows', async () => {
    const sentinel = 9876.54321
    await insertUsage({
      id: fixturePrefix + 'partial', provider: 'partial-provider', model: 'partial-model',
      estimatedCostUsd: sentinel, usageObservationSchemaVersion: version, usageObservationIsSqlNull: false,
      usageObservation: {
        ...knownZeroObservation,
        cost: { kind: 'unknown', reason: 'provider_omitted' },
      },
    })
    await insertUsage({
      id: fixturePrefix + 'json-null', provider: 'partial-provider', model: 'partial-model',
      estimatedCostUsd: sentinel, usageObservationSchemaVersion: null, usageObservationIsSqlNull: false,
      usageObservation: null,
    })
    const flags = await db.$queryRaw<Array<{ observation_is_sql_null: boolean; json_type: string | null }>>`
      SELECT usage_observation IS NULL AS observation_is_sql_null, jsonb_typeof(usage_observation) AS json_type
      FROM ai_usage_events WHERE id LIKE ${fixturePrefix + '%'} ORDER BY id
    `
    expect(flags).toEqual([
      { observation_is_sql_null: false, json_type: 'null' },
      { observation_is_sql_null: false, json_type: 'object' },
    ])
    const sentinelReadback = await db.$queryRaw<Array<{ has_sentinel: boolean }>>`
      SELECT estimated_cost_usd = ${sentinel} AS has_sentinel
      FROM ai_usage_events WHERE id LIKE ${fixturePrefix + '%'} ORDER BY id
    `
    expect(sentinelReadback).toEqual([{ has_sentinel: true }, { has_sentinel: true }])

    const legacy = await GET(request())
    expect(legacy.status).toBe(503)
    expect(await legacy.json()).toEqual({ error: 'AI usage cost unavailable', code: 'ai_usage_cost_unavailable' })

    const response = await GET(request('usage-observation.v1'))
    const payload = await response.json()
    expect(response.status).toBe(200)
    expect(payload.accountingVersion).toBe('usage-observation.v1')
    expect(payload.summary.costUsd === null).toBe(true)
    expect(payload.summary.costObservation).toEqual({ knownTotal: 0, unknownCount: 2 })
    expect(payload.trend[0].cost === null).toBe(true)
    expect(payload.providers[0].cost === null).toBe(true)
    expect(payload.trend[0].costObservation).toEqual({ knownTotal: 0, unknownCount: 2 })
    expect(payload.providers[0].costObservation).toEqual({ knownTotal: 0, unknownCount: 2 })
    const serialized = JSON.stringify(payload)
    expect(serialized.includes(fixturePrefix)).toBe(false)
    expect(serialized.includes('provider_omitted')).toBe(false)
    expect(serialized.includes(String(sentinel))).toBe(false)
  }, 30_000)

  it('keyset-pages more than 500 observations sharing one timestamp exactly once', async () => {
    const count = 1003
    await insertPageRows(count, fixturePrefix)
    const timestampReadback = await db.$queryRaw<Array<{ row_count: number; distinct_timestamps: number }>>`
      SELECT COUNT(*)::int AS row_count, COUNT(DISTINCT created_at)::int AS distinct_timestamps
      FROM ai_usage_events WHERE id LIKE ${fixturePrefix + '%'}
    `
    expect(timestampReadback).toEqual([{ row_count: count, distinct_timestamps: 1 }])

    const response = await GET(request('usage-observation.v1'))
    const payload = await response.json()
    expect(response.status).toBe(200)
    expect(payload.summary.calls).toBe(count)
    expect(payload.summary.costObservation.unknownCount).toBe(0)
    expect(payload.summary.costObservation.knownTotal).toBeCloseTo(count * 0.0001, 10)
    expect(payload.trend).toHaveLength(1)
    expect(payload.trend[0].calls).toBe(count)
    expect(payload.trend[0].costObservation.knownTotal).toBeCloseTo(count * 0.0001, 10)
    expect(payload.providers).toHaveLength(1)
    expect(payload.providers[0]).toMatchObject({
      provider: 'same-time-provider', model: 'same-time-model', calls: count,
      costObservation: { unknownCount: 0 },
    })
    expect(payload.providers[0].costObservation.knownTotal).toBeCloseTo(count * 0.0001, 10)
  }, 30_000)

  it('retains the read-only RepeatableRead snapshot across a concurrent observation update', async () => {
    const id = fixturePrefix + 'snapshot'
    const before = {
      ...knownZeroObservation,
      cost: { kind: 'known', value: 0.2, source: 'adapter_estimate' },
    }
    const after = {
      ...knownZeroObservation,
      cost: { kind: 'known', value: 0.8, source: 'adapter_estimate' },
    }
    await insertUsage({
      id, provider: 'snapshot-before-provider', model: 'snapshot-model',
      estimatedCostUsd: 99, usageObservationSchemaVersion: version,
      usageObservationIsSqlNull: false, usageObservation: before,
    })

    let reached!: () => void
    const firstSelect = new Promise<void>(resolve => { reached = resolve })
    let release!: () => void
    const releaseSelect = new Promise<void>(resolve => { release = resolve })
    testHarness.interceptTransaction = true
    testHarness.onFirstLegacySelect = reached
    testHarness.waitForRelease = () => releaseSelect

    const routeResponse = GET(request('usage-observation.v1'))
    try {
      await Promise.race([
        firstSelect,
        routeResponse.then(() => { throw new Error('Route finished before its first legacy SELECT barrier') }),
      ])
      await writer!.$executeRaw`
        UPDATE ai_usage_events
        SET provider = 'snapshot-after-provider', usage_observation = ${JSON.stringify(after)}::jsonb,
          estimated_cost_usd = 99
        WHERE id = ${id}
      `
    } finally {
      release()
    }

    const response = await routeResponse
    const payload = await response.json()
    expect(response.status).toBe(200)
    expect(testHarness.barrierHit).toBe(true)
    expect(testHarness.transactionOptions).toMatchObject({
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    })
    expect(testHarness.transactionCommands).toContain('SET TRANSACTION READ ONLY')
    expect(payload.summary.costObservation).toEqual({ knownTotal: 0.2, unknownCount: 0 })
    expect(payload.providers).toHaveLength(1)
    expect(payload.providers[0].provider).toBe('snapshot-before-provider')
    expect(payload.providers[0].costObservation.knownTotal).toBe(0.2)
    expect(payload.providers.some((row: { provider: string }) => row.provider === 'snapshot-after-provider')).toBe(false)
    testHarness.interceptTransaction = false
  }, 30_000)
})
