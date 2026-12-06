import { NextRequest, NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { isAdminResponse, requireAdmin } from '@/lib/admin/authorization'
import { db } from '@/lib/db'
import {
  AiUsageReadModelError,
  projectStoredAiUsageEvent,
  type UsageMetricAggregate,
} from '@/lib/ai-usage-read-model'

type LegacyUsageMetrics = { calls: number; errors: number; knowncosttotal: number; unknowncostcount: number; latencytotal: number; latencycount: number }
type LegacyTrendRow = LegacyUsageMetrics & { day: Date }
type LegacyProviderRow = LegacyUsageMetrics & { provider: string; model: string }
type ObservationRow = {
  id: string; created_at: Date; day: Date; provider: string; model: string; status: string
  input_tokens: number; output_tokens: number; estimated_cost_usd: number; usage_observation_schema_version: string | null
  usage_observation: unknown; usage_observation_is_sql_null: boolean; latency_ms: number | null
}
type UsageBucket = { day: Date; calls: number; errors: number; cost: UsageMetricAggregate; latencyTotal: number; latencyCount: number; provider?: string; model?: string }
type Cursor = { createdAt: Date; id: string }
const OBSERVATION_PAGE_SIZE = 500
const OBSERVATION_ACCOUNTING = 'usage-observation.v1'
const NO_DAY = new Date(0)
const LEGACY_TREND_SQL = `
  SELECT DATE_TRUNC('day', created_at) AS day,
    COUNT(*)::int AS calls,
    COUNT(*) FILTER (WHERE status = 'error')::int AS errors,
    COALESCE(SUM(estimated_cost_usd) FILTER (
      WHERE estimated_cost_usd >= 0
        AND estimated_cost_usd::text NOT IN ('NaN', 'Infinity', '-Infinity')
    ), 0)::float8 AS knowncosttotal,
    COUNT(*) FILTER (
      WHERE estimated_cost_usd < 0
        OR estimated_cost_usd::text IN ('NaN', 'Infinity', '-Infinity')
    )::int AS unknowncostcount,
    COALESCE(SUM(latency_ms), 0)::float8 AS latencytotal,
    COUNT(latency_ms)::int AS latencycount
  FROM ai_usage_events
  WHERE created_at >= $1 AND status IN ('success', 'error')
    AND usage_observation_schema_version IS NULL AND usage_observation IS NULL
  GROUP BY DATE_TRUNC('day', created_at) ORDER BY day ASC
`
const LEGACY_PROVIDER_SQL = `
  SELECT provider, model,
    COUNT(*)::int AS calls,
    COUNT(*) FILTER (WHERE status = 'error')::int AS errors,
    COALESCE(SUM(estimated_cost_usd) FILTER (
      WHERE estimated_cost_usd >= 0
        AND estimated_cost_usd::text NOT IN ('NaN', 'Infinity', '-Infinity')
    ), 0)::float8 AS knowncosttotal,
    COUNT(*) FILTER (
      WHERE estimated_cost_usd < 0
        OR estimated_cost_usd::text IN ('NaN', 'Infinity', '-Infinity')
    )::int AS unknowncostcount,
    COALESCE(SUM(latency_ms), 0)::float8 AS latencytotal,
    COUNT(latency_ms)::int AS latencycount
  FROM ai_usage_events
  WHERE created_at >= $1 AND status IN ('success', 'error')
    AND usage_observation_schema_version IS NULL AND usage_observation IS NULL
  GROUP BY provider, model ORDER BY knowncosttotal DESC, calls DESC
`
const OBSERVATION_PAGE_SQL = `
  SELECT id, created_at, DATE_TRUNC('day', created_at) AS day,
    provider, model, status, input_tokens, output_tokens, estimated_cost_usd,
    usage_observation_schema_version, usage_observation,
    usage_observation IS NULL AS usage_observation_is_sql_null, latency_ms
  FROM ai_usage_events
  WHERE created_at >= $1 AND status IN ('success', 'error')
    AND (usage_observation_schema_version IS NOT NULL OR usage_observation IS NOT NULL)
    AND (created_at, id) > ($2, $3)
  ORDER BY created_at ASC, id ASC
  LIMIT $4
`
const FIRST_OBSERVATION_PAGE_SQL = `
  SELECT id, created_at, DATE_TRUNC('day', created_at) AS day,
    provider, model, status, input_tokens, output_tokens, estimated_cost_usd,
    usage_observation_schema_version, usage_observation,
    usage_observation IS NULL AS usage_observation_is_sql_null, latency_ms
  FROM ai_usage_events
  WHERE created_at >= $1 AND status IN ('success', 'error')
    AND (usage_observation_schema_version IS NOT NULL OR usage_observation IS NOT NULL)
  ORDER BY created_at ASC, id ASC
  LIMIT $2
`

function emptyCost(): UsageMetricAggregate {
  return { knownTotal: 0, unknownCount: 0 }
}

function addFinite(left: number, right: number, allowNegative = false): number {
  const value = left + right
  if (!Number.isFinite(value) || (!allowNegative && value < 0)) throw new AiUsageReadModelError()
  return value
}

function addCount(left: number, right: number): number {
  const value = left + right
  if (!Number.isSafeInteger(value) || value < 0) throw new AiUsageReadModelError()
  return value
}

function emptyBucket(day: Date, provider?: string, model?: string): UsageBucket {
  return { day, calls: 0, errors: 0, cost: emptyCost(), latencyTotal: 0, latencyCount: 0, provider, model }
}

function dayKey(day: Date): string {
  if (!(day instanceof Date) || !Number.isFinite(day.getTime())) throw new AiUsageReadModelError()
  return day.toISOString()
}

function getTrendBucket(buckets: Map<string, UsageBucket>, day: Date): UsageBucket {
  const key = dayKey(day)
  let bucket = buckets.get(key)
  if (!bucket) {
    bucket = emptyBucket(day)
    buckets.set(key, bucket)
  }
  return bucket
}

function getProviderBucket(buckets: Map<string, UsageBucket>, provider: string, model: string, day = NO_DAY): UsageBucket {
  const key = JSON.stringify([provider, model])
  let bucket = buckets.get(key)
  if (!bucket) {
    bucket = emptyBucket(day, provider, model)
    buckets.set(key, bucket)
  }
  return bucket
}

function mergeCost(target: UsageMetricAggregate, knownTotal: number, unknownCount: number): void {
  target.knownTotal = addFinite(target.knownTotal, Number(knownTotal))
  target.unknownCount = addCount(target.unknownCount, Number(unknownCount))
}

function mergeLegacy(bucket: UsageBucket, row: LegacyUsageMetrics): void {
  bucket.calls = addCount(bucket.calls, Number(row.calls))
  bucket.errors = addCount(bucket.errors, Number(row.errors))
  mergeCost(bucket.cost, Number(row.knowncosttotal), Number(row.unknowncostcount))
  bucket.latencyTotal = addFinite(bucket.latencyTotal, Number(row.latencytotal), true)
  bucket.latencyCount = addCount(bucket.latencyCount, Number(row.latencycount))
}

function mergeObservation(bucket: UsageBucket, row: ObservationRow): void {
  bucket.calls = addCount(bucket.calls, 1)
  if (row.status === 'error') bucket.errors = addCount(bucket.errors, 1)
  const projected = projectStoredAiUsageEvent({
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    estimatedCostUsd: row.estimated_cost_usd,
    usageObservationSchemaVersion: row.usage_observation_schema_version,
    usageObservation: row.usage_observation,
    usageObservationIsSqlNull: row.usage_observation_is_sql_null,
  })
  if (projected.cost.kind === 'known') mergeCost(bucket.cost, projected.cost.value, 0)
  else mergeCost(bucket.cost, 0, 1)
  if (row.latency_ms !== null) {
    bucket.latencyTotal = addFinite(bucket.latencyTotal, Number(row.latency_ms), true)
    bucket.latencyCount = addCount(bucket.latencyCount, 1)
  }
}

function publicTrendBucket(bucket: UsageBucket) {
  return {
    day: bucket.day,
    calls: bucket.calls,
    errors: bucket.errors,
    cost: bucket.cost.unknownCount === 0 ? bucket.cost.knownTotal : null,
    costObservation: bucket.cost,
    avgLatency: bucket.latencyCount ? Math.round(bucket.latencyTotal / bucket.latencyCount) : 0,
  }
}

function publicProviderBucket(bucket: UsageBucket) {
  const { day: _day, ...publicValues } = publicTrendBucket(bucket)
  return { provider: bucket.provider, model: bucket.model, ...publicValues }
}

function legacyCostRow<T extends { cost: number | null; costObservation: UsageMetricAggregate }>(row: T): Omit<T, 'costObservation'> {
  if (row.cost === null || row.costObservation.unknownCount !== 0) throw new AiUsageReadModelError()
  const { costObservation: _costObservation, ...legacy } = row
  return legacy
}

export async function GET(request: NextRequest) {
  const actor = await requireAdmin('ai_budget.read', request)
  if (isAdminResponse(actor)) return actor
  const accountingValues = request.nextUrl.searchParams.getAll('accounting')
  const observationAccounting = accountingValues.length === 1 && accountingValues[0] === OBSERVATION_ACCOUNTING
  if (accountingValues.length > 0 && !observationAccounting) return NextResponse.json({ error: 'Unsupported accounting mode', code: 'unsupported_accounting_mode' }, { status: 400, headers: { 'Cache-Control': 'no-store', 'x-request-id': actor.requestId } })
  const days = Math.min(Math.max(Number(request.nextUrl.searchParams.get('days') ?? '30') || 30, 1), 365)
  const since = new Date(Date.now() - days * 86_400_000)
  const result = await db.$transaction(async tx => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY')
    const legacyTrend = await tx.$queryRawUnsafe<LegacyTrendRow[]>(LEGACY_TREND_SQL, since)
    const legacyProviders = await tx.$queryRawUnsafe<LegacyProviderRow[]>(LEGACY_PROVIDER_SQL, since)
    const trendBuckets = new Map<string, UsageBucket>()
    const providerBuckets = new Map<string, UsageBucket>()
    for (const row of legacyTrend) mergeLegacy(getTrendBucket(trendBuckets, row.day), row)
    for (const row of legacyProviders) mergeLegacy(getProviderBucket(providerBuckets, row.provider, row.model), row)

    let cursor: Cursor | null = null
    while (true) {
      const rows: ObservationRow[] = cursor
        ? await tx.$queryRawUnsafe<ObservationRow[]>(OBSERVATION_PAGE_SQL, since, cursor.createdAt, cursor.id, OBSERVATION_PAGE_SIZE)
        : await tx.$queryRawUnsafe<ObservationRow[]>(FIRST_OBSERVATION_PAGE_SQL, since, OBSERVATION_PAGE_SIZE)
      for (const row of rows) {
        mergeObservation(getTrendBucket(trendBuckets, row.day), row)
        mergeObservation(getProviderBucket(providerBuckets, row.provider, row.model, row.day), row)
      }
      if (rows.length < OBSERVATION_PAGE_SIZE) break
      const last: ObservationRow = rows[rows.length - 1]
      cursor = { createdAt: last.created_at, id: last.id }
    }

    const trend = [...trendBuckets.values()].sort((a, b) => a.day.getTime() - b.day.getTime())
    const providers = [...providerBuckets.values()].sort((a, b) =>
      b.cost.knownTotal - a.cost.knownTotal || b.calls - a.calls ||
      String(a.provider).localeCompare(String(b.provider)) || String(a.model).localeCompare(String(b.model)))
    const calls = trend.reduce((sum, row) => addCount(sum, row.calls), 0)
    const errors = trend.reduce((sum, row) => addCount(sum, row.errors), 0)
    const cost = trend.reduce((sum, row) => {
      sum.knownTotal = addFinite(sum.knownTotal, row.cost.knownTotal)
      sum.unknownCount = addCount(sum.unknownCount, row.cost.unknownCount)
      return sum
    }, emptyCost())
    return {
      calls,
      errors,
      cost,
      trend: trend.map(publicTrendBucket),
      providers: providers.map(publicProviderBucket),
    }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 30_000, maxWait: 5_000 })

  const headers = { 'Cache-Control': 'no-store', 'x-request-id': actor.requestId }
  if (!observationAccounting && result.cost.unknownCount > 0) return NextResponse.json({ error: 'AI usage cost unavailable', code: 'ai_usage_cost_unavailable' }, { status: 503, headers })
  const summary = { calls: result.calls, errors: result.errors, errorRate: result.calls ? Number((result.errors / result.calls * 100).toFixed(1)) : 0 }
  const exactCost = Number(result.cost.knownTotal.toFixed(6))
  const response = observationAccounting ? {
    days, accountingVersion: OBSERVATION_ACCOUNTING,
    summary: { ...summary, costUsd: result.cost.unknownCount === 0 ? result.cost.knownTotal : null, costObservation: result.cost },
    trend: result.trend, providers: result.providers,
  } : {
    days, summary: { ...summary, costUsd: exactCost },
    trend: result.trend.map(legacyCostRow), providers: result.providers.map(legacyCostRow),
  }
  return NextResponse.json(response, { headers })
}
