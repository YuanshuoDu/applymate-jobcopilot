import { Prisma } from '@prisma/client'
import { aggregateStoredAiUsageEvents, type StoredAiUsageEvent } from '@/lib/ai-usage-read-model'
import { db } from '@/lib/db'

const OBSERVATION_PAGE_SIZE = 500
const OBSERVATION_ROW_LIMIT = 25_000
const TRANSACTION_MAX_WAIT_MS = 5_000
const TRANSACTION_TIMEOUT_MS = 15_000

export type AiCostObservation =
  | { state: 'complete' }
  | { state: 'partial'; unknownCount: number }
  | { state: 'unavailable' }

export type AiUsageSnapshot = {
  available: boolean
  calls: number
  errors: number
  estimatedCostUsd: number | null
  avgLatencyMs: number
  costObservation: AiCostObservation
}

type CostSummaryRow = {
  legacyKnownCost: number
  legacyUnknownCount: bigint | number
  nonLegacyCount: bigint | number
}

type ObservationRow = StoredAiUsageEvent & {
  id: string
  createdAt: Date
}

type Cursor = Pick<ObservationRow, 'id' | 'createdAt'>

function safeCount(value: bigint | number): number {
  const count = typeof value === 'bigint' ? Number(value) : value
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid AI usage count')
  return count
}

function costSummaryQuery(tx: Prisma.TransactionClient, since: Date, until: Date) {
  return tx.$queryRaw<CostSummaryRow[]>`
    SELECT
      COALESCE(SUM(estimated_cost_usd) FILTER (
        WHERE usage_observation_schema_version IS NULL
          AND usage_observation IS NULL
          AND estimated_cost_usd >= 0
          AND estimated_cost_usd::text NOT IN ('NaN', 'Infinity', '-Infinity')
      ), 0)::float8 AS "legacyKnownCost",
      COUNT(*) FILTER (
        WHERE usage_observation_schema_version IS NULL
          AND usage_observation IS NULL
          AND (estimated_cost_usd IS NULL OR estimated_cost_usd < 0
            OR estimated_cost_usd::text IN ('NaN', 'Infinity', '-Infinity'))
      ) AS "legacyUnknownCount",
      COUNT(*) FILTER (
        WHERE NOT (usage_observation_schema_version IS NULL AND usage_observation IS NULL)
      ) AS "nonLegacyCount"
    FROM ai_usage_events
    WHERE created_at >= ${since} AND created_at <= ${until}
  `
}

function observationPageQuery(tx: Prisma.TransactionClient, since: Date, until: Date, cursor?: Cursor) {
  const after = cursor
    ? Prisma.sql`AND (created_at, id COLLATE "C") > (${cursor.createdAt}, ${cursor.id} COLLATE "C")`
    : Prisma.empty
  return tx.$queryRaw<ObservationRow[]>(Prisma.sql`
    SELECT id, created_at AS "createdAt",
      input_tokens AS "inputTokens", output_tokens AS "outputTokens",
      estimated_cost_usd AS "estimatedCostUsd",
      usage_observation_schema_version AS "usageObservationSchemaVersion",
      usage_observation AS "usageObservation",
      usage_observation IS NULL AS "usageObservationIsSqlNull"
    FROM ai_usage_events
    WHERE created_at >= ${since} AND created_at <= ${until}
      AND NOT (usage_observation_schema_version IS NULL AND usage_observation IS NULL)
      ${after}
    ORDER BY created_at ASC, id COLLATE "C" ASC
    LIMIT ${OBSERVATION_PAGE_SIZE}
  `)
}

function addKnownCost(total: number, addition: number): number {
  const result = total + addition
  if (!Number.isFinite(result) || result < 0) throw new Error('Invalid AI cost total')
  return result
}

function unavailableAiUsage(): AiUsageSnapshot {
  return {
    available: false,
    calls: 0,
    errors: 0,
    estimatedCostUsd: null,
    avgLatencyMs: 0,
    costObservation: { state: 'unavailable' },
  }
}

export async function readAdminAiUsageSnapshot(since: Date, until = new Date()): Promise<AiUsageSnapshot> {
  try {
    return await db.$transaction(async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`
      const [usage, errors, summaryRows] = await Promise.all([
        tx.aiUsageEvent.aggregate({
          where: { createdAt: { gte: since, lte: until } },
          _count: { id: true },
          _avg: { latencyMs: true },
        }),
        tx.aiUsageEvent.count({ where: { createdAt: { gte: since, lte: until }, status: 'error' } }),
        costSummaryQuery(tx, since, until),
      ])
      const summary = summaryRows[0]
      if (!summary || summaryRows.length !== 1) throw new Error('Missing AI usage summary')

      const calls = safeCount(usage._count.id)
      const errorCount = safeCount(errors)
      const nonLegacyCount = safeCount(summary.nonLegacyCount)
      const legacyUnknownCount = safeCount(summary.legacyUnknownCount)
      const avgLatencyMs = Math.round(usage._avg.latencyMs ?? 0)
      let knownCost = summary.legacyKnownCost
      if (!Number.isFinite(knownCost) || knownCost < 0) throw new Error('Invalid legacy AI cost')

      if (nonLegacyCount > OBSERVATION_ROW_LIMIT) {
        return { available: true, calls, errors: errorCount, estimatedCostUsd: null, avgLatencyMs, costObservation: { state: 'unavailable' } }
      }

      let unknownCount = legacyUnknownCount
      let observedCount = 0
      let cursor: Cursor | undefined
      while (observedCount < nonLegacyCount) {
        const rows = await observationPageQuery(tx, since, until, cursor)
        if (rows.length === 0 || rows.length > OBSERVATION_PAGE_SIZE) throw new Error('AI usage page count mismatch')
        const page = aggregateStoredAiUsageEvents(rows)
        knownCost = addKnownCost(knownCost, page.cost.knownTotal)
        unknownCount = safeCount(unknownCount + page.cost.unknownCount)
        observedCount += rows.length
        cursor = rows[rows.length - 1]
      }
      if (observedCount !== nonLegacyCount) throw new Error('AI usage page count mismatch')

      if (unknownCount > 0) {
        return { available: true, calls, errors: errorCount, estimatedCostUsd: null, avgLatencyMs, costObservation: { state: 'partial', unknownCount } }
      }
      return {
        available: true,
        calls,
        errors: errorCount,
        estimatedCostUsd: Number(knownCost.toFixed(6)),
        avgLatencyMs,
        costObservation: { state: 'complete' },
      }
    }, {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      maxWait: TRANSACTION_MAX_WAIT_MS,
      timeout: TRANSACTION_TIMEOUT_MS,
    })
  } catch {
    return unavailableAiUsage()
  }
}
