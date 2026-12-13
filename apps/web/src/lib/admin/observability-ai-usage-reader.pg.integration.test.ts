import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { PrismaClient } from '@prisma/client'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MODEL_USAGE_OBSERVATION_SCHEMA_VERSION } from '@jobcopilot/agent-model'
import { readAdminAiUsageSnapshot } from './observability-ai-usage-reader'

const EXPECTED_DATABASE_URL = 'postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci'
const fixtureRuntime = 'unknown'

const collectionGuard = {
  ci: process.env.CI === 'true',
  databaseUrlExact: process.env.DATABASE_URL === EXPECTED_DATABASE_URL,
  pgTestUrlExact: process.env.AGENT_RUNTIME_PG_TEST_URL === EXPECTED_DATABASE_URL,
  disposable: process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE === 'true',
  required: process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === 'true',
}

function disposableDatabaseUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!value) {
    if (collectionGuard.required) throw new Error('Admin observability PostgreSQL tests require the dedicated disposable URL')
    return null
  }
  if (!collectionGuard.ci || !collectionGuard.disposable || !collectionGuard.pgTestUrlExact || !collectionGuard.databaseUrlExact
    || value !== EXPECTED_DATABASE_URL) {
    throw new Error('Admin observability PostgreSQL tests require the exact loopback disposable CI database')
  }
  return value
}

const databaseUrl = disposableDatabaseUrl()
const describeWithPostgres = databaseUrl ? describe : describe.skip
const describeMode = databaseUrl ? 'active' : 'skip'
const collectionGuardSuffix = collectionGuard.ci && collectionGuard.required
  ? ` [admin-observability-collection-guard:ci=${collectionGuard.ci},databaseUrlExact=${collectionGuard.databaseUrlExact},pgTestUrlExact=${collectionGuard.pgTestUrlExact},disposable=${collectionGuard.disposable},required=${collectionGuard.required},databaseUrlPresent=${Boolean(databaseUrl)},describeMode=${describeMode}]`
  : ''
const suffix = randomUUID().replaceAll('-', '')
const idPrefix = `observability-cost-${suffix}-`
const expectedFixtureRows = 1 + 1 + 2 + 3 + 501 + 25_001 + 1
// The reader is intentionally global; random historical windows isolate each witness from other suites.
const randomOffsetSeconds = Number.parseInt(suffix.slice(0, 8), 16) % 315_360_000
const baseTime = Date.UTC(2001, 0, 1) + randomOffsetSeconds * 1000
const times = {
  legacyZero: new Date(baseTime),
  jsonNull: new Date(baseTime + 60_000),
  signCancellation: new Date(baseTime + 120_000),
  nonFinite: new Date(baseTime + 180_000),
  paged: new Date(baseTime + 240_000),
  overCap: new Date(baseTime + 300_000),
  recentKnown: new Date(baseTime + 360_000),
}
const ids = {
  legacyZero: `${idPrefix}legacy-zero`,
  jsonNull: `${idPrefix}json-null`,
  signPositive: `${idPrefix}sign-positive`,
  signNegative: `${idPrefix}sign-negative`,
  nonFiniteNan: `${idPrefix}nan`,
  nonFinitePositiveInfinity: `${idPrefix}positive-infinity`,
  nonFiniteNegativeInfinity: `${idPrefix}negative-infinity`,
  pagePrefix: `${idPrefix}page-`,
  capPrefix: `${idPrefix}cap-`,
  recentKnown: `${idPrefix}recent-known`,
}
const observationVersion = MODEL_USAGE_OBSERVATION_SCHEMA_VERSION
let fixtureDb: PrismaClient | undefined
let fixtureSeeded = false
let fixtureConnected = false
let fixturePrefixClaimed = false
let fixtureFinalized = false
type FixtureStage = 'client_init' | 'connect' | 'verify_prefix_unowned' | 'seed_legacy_zero' | 'seed_json_null' | 'seed_sign_cancellation' | 'seed_nonfinite' | 'seed_keyset_page' | 'seed_row_cap' | 'seed_recent_known' | 'cleanup_delete' | 'cleanup_disconnect'
type FixtureFailure = { stage: FixtureStage | 'before_all'; category: string }
let fixtureFailure: FixtureFailure | undefined

const DATABASE_ERROR_CATEGORIES: Record<string, string> = {
  '22003': 'numeric_out_of_range',
  '22P02': 'invalid_text_representation',
  '23502': 'not_null_violation',
  '23503': 'foreign_key_violation',
  '23505': 'unique_violation',
  '25006': 'read_only_violation',
  '40001': 'serialization_failure',
  '42501': 'insufficient_privilege',
  '42P01': 'undefined_table',
  '42703': 'undefined_column',
  '42883': 'undefined_function',
  '53300': 'too_many_connections',
  '57014': 'query_cancelled',
  P1001: 'connection_unreachable',
  P1002: 'connection_timeout',
  P1017: 'connection_closed',
  P2010: 'raw_query_failed',
  P2021: 'missing_table',
  P2022: 'missing_column',
  P2023: 'data_conversion',
}

function safeDatabaseErrorCategory(error: unknown): string {
  if (error === null || typeof error !== 'object') return 'other'
  const record = error as Record<string, unknown>
  const meta = record.meta !== null && typeof record.meta === 'object' ? record.meta as Record<string, unknown> : null
  for (const candidate of [meta?.code, record.code]) {
    if (typeof candidate === 'string' && DATABASE_ERROR_CATEGORIES[candidate]) return DATABASE_ERROR_CATEGORIES[candidate]!
  }
  return 'other'
}

async function captureFixtureSetup(operation: () => Promise<void>): Promise<FixtureFailure | undefined> {
  try {
    await operation()
    return undefined
  } catch (error) {
    return { stage: 'before_all', category: safeDatabaseErrorCategory(error) }
  }
}

async function runFixtureStage(stage: FixtureStage, operation: () => Promise<unknown>): Promise<void> {
  try {
    await operation()
  } catch (error) {
    const category = safeDatabaseErrorCategory(error)
    fixtureFailure ??= { stage, category }
    throw new Error(`ADMIN_OBSERVABILITY_PG_FIXTURE:${stage}:${category}`)
  }
}

function assertFixtureReady(): void {
  if (databaseUrl && fixtureDb && fixtureConnected && fixtureSeeded && !fixtureFailure) return
  const failure = fixtureFailure ?? { stage: 'before_all', category: 'other' }
  throw new Error(`ADMIN_OBSERVABILITY_PG_FIXTURE:${failure.stage}:${failure.category}`)
}

async function cleanupFixtureRows(): Promise<void> {
  if (!fixtureDb || !fixtureConnected || !fixturePrefixClaimed) return
  await runFixtureStage('cleanup_delete', async () => {
    const deleted = await fixtureDb!.$executeRaw`DELETE FROM public.ai_usage_events WHERE id LIKE ${`${idPrefix}%`}`
    if (fixtureSeeded) expect(deleted).toBe(expectedFixtureRows)
  })
  fixturePrefixClaimed = false
}

async function finalizeFixture(): Promise<void> {
  if (!fixtureDb || fixtureFinalized) return
  let failure: unknown
  try {
    await cleanupFixtureRows()
  } catch (error) {
    failure = error
  }
  try {
    await runFixtureStage('cleanup_disconnect', async () => {
      await fixtureDb!.$disconnect()
      fixtureConnected = false
    })
  } catch (error) {
    failure ??= error
  }
  fixtureFinalized = true
  if (failure) throw failure
}

describe('admin observability fixture setup error handling', () => {
  it('keeps a successful beforeAll setup ready', async () => {
    await expect(captureFixtureSetup(async () => {})).resolves.toBeUndefined()
    const migration = readFileSync(new URL('../../../prisma/migrations/20260826143000_add_api_usage_runtime/migration.sql', import.meta.url), 'utf8')
    const runtimeConstraint = migration.match(/ADD CONSTRAINT "ai_usage_events_runtime_check"\s+CHECK \("runtime" IN \(([^)]+)\)\)/)
    expect(runtimeConstraint).not.toBeNull()
    const allowedRuntimes = Array.from(runtimeConstraint?.[1]?.matchAll(/'([^']+)'/g) ?? [], match => match[1])
    expect(allowedRuntimes).toContain(fixtureRuntime)
  })

  it('classifies a failed beforeAll setup without exposing its message', async () => {
    const error = Object.assign(new Error('synthetic fixture failure detail'), { code: 'P1001' })
    const failure = await captureFixtureSetup(async () => { throw error })
    expect(failure).toEqual({ stage: 'before_all', category: 'connection_unreachable' })
    expect(JSON.stringify(failure)).not.toContain('synthetic fixture failure detail')
  })
})

function rangeAt(timestamp: Date) {
  return { since: new Date(timestamp.getTime() - 1_000), until: new Date(timestamp.getTime() + 1_000) }
}

async function insertLegacy(id: string, cost: number, createdAt: Date) {
  await fixtureDb!.$executeRaw`
    INSERT INTO public.ai_usage_events
      (id, feature_key, provider, model, credential_source, runtime, input_tokens, output_tokens,
       estimated_cost_usd, usage_observation_schema_version, usage_observation, latency_ms, status, created_at)
    VALUES (${id}, 'observability_reader_fixture', 'fixture', 'fixture', 'platform', ${fixtureRuntime}, 0, 0,
      ${cost}, NULL, NULL, 1, 'success', ${createdAt})
  `
}

async function insertKnownObservation(id: string, cost: number, createdAt: Date) {
  await fixtureDb!.$executeRaw`
    INSERT INTO public.ai_usage_events
      (id, feature_key, provider, model, credential_source, runtime, input_tokens, output_tokens,
       estimated_cost_usd, usage_observation_schema_version, usage_observation, latency_ms, status, created_at)
    VALUES (${id}, 'observability_reader_fixture', 'fixture', 'fixture', 'platform', ${fixtureRuntime}, 0, 0,
      ${cost}, ${observationVersion}, jsonb_build_object(
        'schemaVersion', ${observationVersion},
        'inputTokens', jsonb_build_object('kind', 'known', 'value', 0),
        'outputTokens', jsonb_build_object('kind', 'known', 'value', 0),
        'cost', jsonb_build_object('kind', 'known', 'value', ${cost}, 'source', 'adapter_estimate')
      ), 1, 'success', ${createdAt})
  `
}

describeWithPostgres(`admin AI usage reader on protected disposable PostgreSQL${collectionGuardSuffix}`, () => {
  beforeAll(async () => {
    const fallbackFailure = await captureFixtureSetup(async () => {
      await runFixtureStage('client_init', async () => {
        fixtureDb = new PrismaClient({ datasources: { db: { url: databaseUrl! } } })
      })
      await runFixtureStage('connect', async () => {
        await fixtureDb!.$connect()
        fixtureConnected = true
      })
      await runFixtureStage('verify_prefix_unowned', async () => {
        const rows = await fixtureDb!.$queryRaw<Array<{ count: bigint | number }>>`
          SELECT COUNT(*) AS count FROM public.ai_usage_events WHERE id LIKE ${`${idPrefix}%`}
        `
        if (rows.length !== 1 || rows[0]!.count.toString() !== '0') throw new Error('Fixture prefix is not unowned')
        fixturePrefixClaimed = true
      })
      await runFixtureStage('seed_legacy_zero', async () => insertLegacy(ids.legacyZero, 0, times.legacyZero))
      await runFixtureStage('seed_json_null', async () => fixtureDb!.$executeRaw`
      INSERT INTO public.ai_usage_events
        (id, feature_key, provider, model, credential_source, runtime, input_tokens, output_tokens,
         estimated_cost_usd, usage_observation_schema_version, usage_observation, latency_ms, status, created_at)
      VALUES (${ids.jsonNull}, 'observability_reader_fixture', 'fixture', 'fixture', 'platform', ${fixtureRuntime}, 0, 0,
        987.654, ${observationVersion}, 'null'::jsonb, 1, 'success', ${times.jsonNull})
      `)
      await runFixtureStage('seed_sign_cancellation', async () => {
        await insertLegacy(ids.signPositive, 1, times.signCancellation)
        await insertLegacy(ids.signNegative, -1, times.signCancellation)
      })
      await runFixtureStage('seed_nonfinite', async () => fixtureDb!.$executeRaw`
      INSERT INTO public.ai_usage_events
        (id, feature_key, provider, model, credential_source, runtime, input_tokens, output_tokens,
         estimated_cost_usd, usage_observation_schema_version, usage_observation, latency_ms, status, created_at)
      VALUES
        (${ids.nonFiniteNan}, 'observability_reader_fixture', 'fixture', 'fixture', 'platform', ${fixtureRuntime}, 0, 0,
          'NaN'::double precision, NULL, NULL, 1, 'success', ${times.nonFinite}),
        (${ids.nonFinitePositiveInfinity}, 'observability_reader_fixture', 'fixture', 'fixture', 'platform', ${fixtureRuntime}, 0, 0,
          'Infinity'::double precision, NULL, NULL, 1, 'success', ${times.nonFinite}),
        (${ids.nonFiniteNegativeInfinity}, 'observability_reader_fixture', 'fixture', 'fixture', 'platform', ${fixtureRuntime}, 0, 0,
          '-Infinity'::double precision, NULL, NULL, 1, 'success', ${times.nonFinite})
      `)
      await runFixtureStage('seed_keyset_page', async () => fixtureDb!.$executeRaw`
      INSERT INTO public.ai_usage_events
        (id, user_id, feature_key, provider, model, credential_source, runtime, input_tokens, output_tokens,
         estimated_cost_usd, usage_observation_schema_version, usage_observation, latency_ms, status, created_at)
      SELECT ${ids.pagePrefix} || lpad(ordinal::text, 5, '0'), NULL, 'observability_reader_fixture', 'fixture', 'fixture',
        'platform', ${fixtureRuntime}, 0, 0, 123.456, ${observationVersion},
        jsonb_build_object(
          'schemaVersion', ${observationVersion},
          'inputTokens', jsonb_build_object('kind', 'known', 'value', 0),
          'outputTokens', jsonb_build_object('kind', 'known', 'value', 0),
          'cost', jsonb_build_object('kind', 'known', 'value', 0.0001, 'source', 'adapter_estimate')
        ),
        1, 'success', ${times.paged}
      FROM generate_series(1, 501) AS series(ordinal)
      `)
      await runFixtureStage('seed_row_cap', async () => fixtureDb!.$executeRaw`
      INSERT INTO public.ai_usage_events
        (id, user_id, feature_key, provider, model, credential_source, runtime, input_tokens, output_tokens,
         estimated_cost_usd, usage_observation_schema_version, usage_observation, latency_ms, status, created_at)
      SELECT ${ids.capPrefix} || lpad(ordinal::text, 5, '0'), NULL, 'observability_reader_fixture', 'fixture', 'fixture',
        'platform', ${fixtureRuntime}, 0, 0, 99.99, ${observationVersion}, 'null'::jsonb, 1, 'success', ${times.overCap}
      FROM generate_series(1, 25001) AS series(ordinal)
      `)
      await runFixtureStage('seed_recent_known', async () => insertKnownObservation(ids.recentKnown, 0.125, times.recentKnown))
      fixtureSeeded = true
    })
    fixtureFailure ??= fallbackFailure
  }, 30_000)

  afterAll(async () => finalizeFixture())

  it('preserves a real legacy zero as a complete known total', async () => {
    assertFixtureReady()
    const { since, until } = rangeAt(times.legacyZero)
    const snapshot = await readAdminAiUsageSnapshot(since, until)
    expect(snapshot).toMatchObject({ calls: 1, estimatedCostUsd: 0, costObservation: { state: 'complete' } })
  })

  it('treats a real JSONB null as unknown despite a nonzero compatibility cost', async () => {
    assertFixtureReady()
    const { since, until } = rangeAt(times.jsonNull)
    const snapshot = await readAdminAiUsageSnapshot(since, until)
    expect(snapshot).toMatchObject({ estimatedCostUsd: null, costObservation: { state: 'partial', unknownCount: 1 } })
  })

  it('does not let positive and negative legacy costs cancel into a known zero', async () => {
    assertFixtureReady()
    const { since, until } = rangeAt(times.signCancellation)
    const snapshot = await readAdminAiUsageSnapshot(since, until)
    expect(snapshot).toMatchObject({ estimatedCostUsd: null, costObservation: { state: 'partial', unknownCount: 1 } })
  })

  it('counts PostgreSQL NaN and infinities as unknown legacy costs', async () => {
    assertFixtureReady()
    const { since, until } = rangeAt(times.nonFinite)
    const snapshot = await readAdminAiUsageSnapshot(since, until)
    expect(snapshot).toMatchObject({ estimatedCostUsd: null, costObservation: { state: 'partial', unknownCount: 3 } })
  })

  it('reconciles tied real rows across the 500-row keyset boundary', async () => {
    assertFixtureReady()
    const { since, until } = rangeAt(times.paged)
    const snapshot = await readAdminAiUsageSnapshot(since, until)
    expect(snapshot).toMatchObject({ calls: 501, estimatedCostUsd: 0.0501, costObservation: { state: 'complete' } })
  })

  it('returns unavailable without a subtotal above the real non-legacy row cap', async () => {
    assertFixtureReady()
    try {
      const { since, until } = rangeAt(times.overCap)
      const snapshot = await readAdminAiUsageSnapshot(since, until)
      expect(snapshot).toMatchObject({ estimatedCostUsd: null, costObservation: { state: 'unavailable' } })

      const recentSince = new Date(times.overCap.getTime() + 1_000)
      const recentUntil = new Date(recentSince.getTime() + 7 * 24 * 60 * 60_000)
      expect(times.recentKnown.getTime()).toBeGreaterThan(recentSince.getTime())
      expect(times.recentKnown.getTime()).toBeLessThan(recentUntil.getTime())
      const recentSnapshot = await readAdminAiUsageSnapshot(recentSince, recentUntil)
      expect(recentSnapshot).toMatchObject({ calls: 1, estimatedCostUsd: 0.125, costObservation: { state: 'complete' } })
    } finally {
      await finalizeFixture()
    }
  })
})
