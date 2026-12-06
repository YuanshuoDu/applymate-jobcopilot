import { randomUUID } from 'node:crypto'
import { Prisma, PrismaClient } from '@prisma/client'
import { NextRequest, NextResponse } from 'next/server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MODEL_USAGE_OBSERVATION_SCHEMA_VERSION } from '@jobcopilot/agent-model'
import { parseAdminApiUsagePayload } from '@/lib/admin-api-usage-contract'

const auth = vi.hoisted(() => ({ requireAdmin: vi.fn(), db: null as unknown }))
vi.mock('@/lib/admin/authorization', () => ({ requireAdmin: auth.requireAdmin, isAdminResponse: (value: unknown) => value instanceof NextResponse }))
vi.mock('@/lib/db', () => ({ db: auth.db }))

let afterObservationCount: (() => Promise<void>) | null = null

function instrumentTransaction(tx: Prisma.TransactionClient): Prisma.TransactionClient {
  return new Proxy(tx, { get(target, property) {
    if (property === '$queryRaw') return async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = Prisma.sql(strings, ...(values as never[]))
      const result = await target.$queryRaw(strings, ...values)
      if (sql.text.includes('COUNT(*)::bigint AS count FROM ai_usage_events')) await afterObservationCount?.()
      return result
    }
    const value = Reflect.get(target, property, target)
    return typeof value === 'function' ? value.bind(target) : value
  } })
}

function instrumentTransactions(client: PrismaClient): PrismaClient {
  return new Proxy(client, { get(target, property) {
    if (property === '$transaction') return (callback: (tx: Prisma.TransactionClient) => Promise<unknown>,
      options?: { maxWait?: number; timeout?: number; isolationLevel?: Prisma.TransactionIsolationLevel }) =>
      target.$transaction(tx => callback(instrumentTransaction(tx)), options)
    const value = Reflect.get(target, property, target)
    return typeof value === 'function' ? value.bind(target) : value
  } })
}

function disposableUrl(): string | null {
  const value = process.env.ADMIN_API_USAGE_PG_TEST_URL
  if (!value) {
    if (process.env.ADMIN_API_USAGE_PG_TEST_REQUIRED === 'true') throw new Error('A disposable admin-usage PostgreSQL database is required')
    return null
  }
  const url = new URL(value)
  if (process.env.CI !== 'true' || process.env.ADMIN_API_USAGE_PG_TEST_DISPOSABLE !== 'true' || process.env.DATABASE_URL !== value ||
    url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' || url.port !== '5432' ||
    url.username !== 'postgres' || url.password !== 'postgres' || url.pathname !== '/admin_api_usage_disposable' || url.search || url.hash) {
    throw new Error('Only the designated disposable admin-usage PostgreSQL URL is allowed')
  }
  return value
}

const databaseUrl = disposableUrl()
const describePg = databaseUrl ? describe : describe.skip
const suffix = randomUUID().replaceAll('-', '')
const provider = `admin-fixture-${suffix}`
const otherProvider = `admin-other-${suffix}`
const nanProvider = `admin-nan-${suffix}`
const infinityProvider = `admin-infinity-${suffix}`
const quotaId = `admin-quota-${suffix}`
const userA = `admin-owner-a-${suffix}`
const userB = `admin-owner-b-${suffix}`
const pagePrefix = `admin-page-${suffix}-`
const eventIds = [`admin-known-${suffix}`, `admin-json-null-${suffix}`, `admin-legacy-${suffix}`, `admin-outside-${suffix}`, `admin-other-provider-${suffix}`,
  `admin-negative-input-${suffix}`, `admin-positive-input-${suffix}`, `admin-negative-output-${suffix}`, `admin-positive-output-${suffix}`,
  `admin-nan-cost-${suffix}`, `admin-infinity-cost-${suffix}`, `admin-negative-infinity-cost-${suffix}`]
let fixture: PrismaClient | undefined
let runtimeDb: PrismaClient | undefined
let handler: typeof import('./route').GET
let quotaCreated = false
let usersCreated = false

describePg('admin usage route against disposable PostgreSQL', () => {
  beforeAll(async () => {
    fixture = new PrismaClient({ datasources: { db: { url: databaseUrl! } } })
    await fixture.$connect()
    await fixture.user.createMany({ data: [
      { id: userA, email: `${userA}@fixture.invalid`, onboardingGoals: [] },
      { id: userB, email: `${userB}@fixture.invalid`, onboardingGoals: [] },
    ] })
    usersCreated = true
    await fixture.apiQuota.create({ data: { id: quotaId, category: 'ai', provider, operation: '*', metric: 'cost_usd', planName: 'Fixture', period: 'month', limit: 10, resetDay: 1 } })
    quotaCreated = true
    const now = new Date()
    const version = MODEL_USAGE_OBSERVATION_SCHEMA_VERSION
    const partial = JSON.stringify({ schemaVersion: version, inputTokens: { kind: 'known', value: 7 },
      outputTokens: { kind: 'unknown', reason: 'provider_omitted' }, cost: { kind: 'unknown', reason: 'provider_omitted' } })
    await fixture.$executeRaw`INSERT INTO ai_usage_events (id, user_id, feature_key, provider, model, input_tokens, output_tokens,
      estimated_cost_usd, latency_ms, status, error_code, credential_source, runtime, created_at, usage_observation_schema_version, usage_observation)
      VALUES (${eventIds[0]}, ${userA}, 'fixture', ${provider}, 'fixture-model', 7, 0, 0, 1, 'success', NULL, 'platform', 'web', ${now}, ${version}, ${partial}::jsonb)`
    await fixture.$executeRaw`INSERT INTO ai_usage_events (id, user_id, feature_key, provider, model, input_tokens, output_tokens,
      estimated_cost_usd, latency_ms, status, error_code, credential_source, runtime, created_at, usage_observation_schema_version, usage_observation)
      VALUES (${eventIds[1]}, ${userA}, 'fixture', ${provider}, 'fixture-model', 0, 0, 0, 1, 'success', NULL, 'platform', 'web', ${now}, ${version}, 'null'::jsonb)`
    await fixture.$executeRaw`INSERT INTO ai_usage_events (id, user_id, feature_key, provider, model, input_tokens, output_tokens,
      estimated_cost_usd, latency_ms, status, error_code, credential_source, runtime, created_at)
      VALUES (${eventIds[2]}, ${userB}, 'fixture', ${provider}, 'fixture-model', 13, 7, 0.02, 1, 'success', NULL, 'platform', 'web', ${now})`
    await fixture.$executeRaw`INSERT INTO ai_usage_events (id, user_id, feature_key, provider, model, input_tokens, output_tokens,
      estimated_cost_usd, latency_ms, status, error_code, credential_source, runtime, created_at)
      VALUES (${eventIds[3]}, ${userA}, 'fixture', ${provider}, 'fixture-model', 900, 900, 9, 1, 'success', NULL, 'platform', 'web', ${new Date(now.getTime() - 400 * 86_400_000)})`
    await fixture.$executeRaw`INSERT INTO ai_usage_events (id, user_id, feature_key, provider, model, input_tokens, output_tokens,
      estimated_cost_usd, latency_ms, status, error_code, credential_source, runtime, created_at, usage_observation_schema_version, usage_observation)
      VALUES (${eventIds[4]}, ${userA}, 'fixture', ${otherProvider}, 'fixture-model', 999, 999, 9, 1, 'success', NULL, 'platform', 'web', ${now}, ${version}, ${partial}::jsonb)`
    await fixture.$executeRaw`INSERT INTO ai_usage_events (id, user_id, feature_key, provider, model, input_tokens, output_tokens,
      estimated_cost_usd, latency_ms, status, error_code, credential_source, runtime, created_at, usage_observation_schema_version, usage_observation)
      SELECT ${pagePrefix} || lpad(seq::text, 3, '0'), ${userA}, 'fixture', ${provider}, 'fixture-model', 1, 1, 0, 1,
        'success', NULL, 'platform', 'web', ${now}, ${version},
        jsonb_build_object('schemaVersion', ${version}, 'inputTokens', jsonb_build_object('kind', 'known', 'value', 1),
          'outputTokens', jsonb_build_object('kind', 'known', 'value', 1), 'cost', jsonb_build_object('kind', 'known', 'value', 0, 'source', 'adapter_estimate'))
      FROM generate_series(1, 251) AS seq`

    runtimeDb = new PrismaClient({ datasources: { db: { url: databaseUrl! } } })
    await runtimeDb.$connect()
    auth.db = instrumentTransactions(runtimeDb)
    handler = (await import('./route')).GET
    auth.requireAdmin.mockResolvedValue({ userId: 'fixture-admin', permissions: ['observability.read'], roleKey: 'ops', requestId: 'pg-fixture' })
  }, 30_000)

  afterAll(async () => {
    try {
      if (runtimeDb) await runtimeDb.$disconnect()
      if (fixture) {
        await fixture.aiUsageEvent.deleteMany({ where: { OR: [{ id: { in: eventIds } }, { id: { startsWith: pagePrefix } }] } })
        if (quotaCreated) await fixture.apiQuota.deleteMany({ where: { id: quotaId } })
        if (usersCreated) await fixture.user.deleteMany({ where: { id: { in: [userA, userB] } } })
        await fixture.$disconnect()
      }
    } finally {
      auth.db = null
    }
  }, 30_000)

  it('reports partial and JSON-null observations as unknown without quota headroom', async () => {
    const query = `provider=${provider}&days=30&userId=${userA}`
    const legacy = await handler(new NextRequest(`http://localhost/api/admin/v1/api-usage?${query}`))
    expect(legacy.status).toBe(503)
    const unavailable = await legacy.json()
    expect(unavailable).toMatchObject({ code: 'usage_accounting_unavailable' })
    expect(unavailable.ai).toBeUndefined()

    let signalCount!: () => void
    let resumeRead!: () => void
    const countReached = new Promise<void>(resolve => { signalCount = resolve })
    const resume = new Promise<void>(resolve => { resumeRead = resolve })
    afterObservationCount = async () => { signalCount(); await resume }
    const responsePending = handler(new NextRequest(`http://localhost/api/admin/v1/api-usage?${query}&accounting=usage-observation.v1`))
    let response: Response
    try {
      await Promise.race([countReached, new Promise<void>((_, reject) => setTimeout(() => reject(new Error('Observation scan barrier was not reached')), 5_000))])
      const changed = JSON.stringify({ schemaVersion: MODEL_USAGE_OBSERVATION_SCHEMA_VERSION, inputTokens: { kind: 'unknown', reason: 'usage_not_reported' },
        outputTokens: { kind: 'unknown', reason: 'usage_not_reported' }, cost: { kind: 'unknown', reason: 'usage_not_reported' } })
      const targetId = `${pagePrefix}251`
      await fixture!.$executeRaw`UPDATE ai_usage_events SET usage_observation = ${changed}::jsonb WHERE id = ${targetId}`
      resumeRead()
      afterObservationCount = null
      response = await responsePending
    } finally { resumeRead(); afterObservationCount = null }
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    const body = await response.json()
    expect(body.ai.summary).toMatchObject({ calls: 254, tokens: null, costUsd: null,
      accounting: { inputTokens: { knownTotal: 271, unknownCount: 1 }, outputTokens: { knownTotal: 258, unknownCount: 2 },
        totalTokens: { knownTotal: 522, unknownCount: 2 }, cost: { knownTotal: 0.02, unknownCount: 2 } } })
    expect(body.ai.providers).toHaveLength(1)
    expect(body.trend.filter((row: { category: string }) => row.category === 'ai')).toEqual([expect.objectContaining({ calls: 254 })])
    expect(body.users).toHaveLength(2)
    expect(body.userDetails).toEqual([expect.objectContaining({ userId: userA, calls: 253 })])
    expect(body.quotas).toEqual([expect.objectContaining({ id: quotaId, calls: 254, used: null, remaining: null, percent: null, accounting: { knownTotal: 0.02, unknownCount: 2 } })])
    expect(JSON.stringify(body)).not.toContain(eventIds[0])
    expect(JSON.stringify(body)).not.toContain(eventIds[1])
    expect(JSON.stringify(body)).not.toContain('provider_omitted')
    expect(parseAdminApiUsagePayload(body)?.accountingVersion).toBe('usage-observation.v1')

    const otherOwnerResponse = await handler(new NextRequest(`http://localhost/api/admin/v1/api-usage?provider=${provider}&days=30&userId=${userB}&accounting=usage-observation.v1`))
    const otherOwnerBody = await otherOwnerResponse.json()
    expect(otherOwnerBody.selectedUserId).toBe(userB)
    expect(otherOwnerBody.userDetails).toEqual([expect.objectContaining({ userId: userB, calls: 1, tokens: 20 })])
    expect(otherOwnerBody.userDetails).not.toEqual(expect.arrayContaining([expect.objectContaining({ userId: userA })]))
  })

  it('fails closed on row-level negative tokens and cost and on non-finite legacy costs', async () => {
    const now = new Date()
    const insertLegacy = async (id: string, rowProvider: string, input: number, output: number, cost: string) => {
      await fixture!.$executeRaw`INSERT INTO ai_usage_events (id, user_id, feature_key, provider, model, input_tokens, output_tokens,
        estimated_cost_usd, latency_ms, status, error_code, credential_source, runtime, created_at)
        VALUES (${id}, ${userA}, 'fixture', ${rowProvider}, 'invalid-legacy', ${input}, ${output}, ${cost}::double precision,
          1, 'success', NULL, 'platform', 'web', ${now})`
    }
    await insertLegacy(eventIds[5], provider, -2, 0, '0.25')
    await insertLegacy(eventIds[6], provider, 2, 0, '0.25')
    await insertLegacy(eventIds[7], provider, 0, -3, '-0.05')
    await insertLegacy(eventIds[8], provider, 0, 3, '0.05')
    const negativeResponse = await handler(new NextRequest(`http://localhost/api/admin/v1/api-usage?provider=${provider}&days=30&accounting=usage-observation.v1`))
    expect(negativeResponse.status).toBe(503)
    expect((await negativeResponse.json()).ai).toBeUndefined()

    await insertLegacy(eventIds[9], nanProvider, 0, 0, 'NaN')
    const nanResponse = await handler(new NextRequest(`http://localhost/api/admin/v1/api-usage?provider=${nanProvider}&days=30&accounting=usage-observation.v1`))
    expect(nanResponse.status).toBe(503)
    await insertLegacy(eventIds[10], infinityProvider, 0, 0, 'Infinity')
    const infinityResponse = await handler(new NextRequest(`http://localhost/api/admin/v1/api-usage?provider=${infinityProvider}&days=30&accounting=usage-observation.v1`))
    expect(infinityResponse.status).toBe(503)
    await insertLegacy(eventIds[11], infinityProvider, 0, 0, '-Infinity')
    const negativeInfinityResponse = await handler(new NextRequest(`http://localhost/api/admin/v1/api-usage?provider=${infinityProvider}&days=30&accounting=usage-observation.v1`))
    expect(negativeInfinityResponse.status).toBe(503)
  })
})
