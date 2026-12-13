import { Prisma } from '@prisma/client'
import {
  aggregateStoredAiUsageEvents,
  type AiUsageAggregate,
  type StoredAiUsageEvent,
  type UsageMetricAggregate,
} from './ai-usage-read-model'

export type UsageObservationGroup = { date: string; provider: string; model: string; expectedRows: number }
export type UsageObservationCursor = { createdAt: string; id: string }
export type UsageQueryClient = { $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T> }
type ObservationRow = StoredAiUsageEvent & UsageObservationCursor & { date: string; provider: string; model: string }
const PAGE_SIZE = 250
const LEGACY_ROW = 'usage_observation_schema_version IS NULL AND usage_observation IS NULL'

export function usageObservationGroupKey(date: string, provider: string, model: string): string {
  return JSON.stringify([date, provider, model])
}

function emptyAggregate(): AiUsageAggregate {
  const metric = (): UsageMetricAggregate => ({ knownTotal: 0, unknownCount: 0 })
  return { calls: 0, inputTokens: metric(), outputTokens: metric(), totalTokens: metric(), cost: metric() }
}

function addCount(left: number, right: number): number {
  const value = left + right
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid usage aggregate')
  return value
}

function addKnownTotal(left: number, right: number, integer: boolean): number {
  const value = left + right
  if (!Number.isFinite(value) || value < 0 || (integer && !Number.isSafeInteger(value))) {
    throw new Error('Invalid usage aggregate')
  }
  return value
}

function mergeMetric(target: UsageMetricAggregate, value: UsageMetricAggregate, integer: boolean): void {
  target.knownTotal = addKnownTotal(target.knownTotal, value.knownTotal, integer)
  target.unknownCount = addCount(target.unknownCount, value.unknownCount)
}

function mergeAggregate(target: AiUsageAggregate, value: AiUsageAggregate): void {
  target.calls = addCount(target.calls, value.calls)
  mergeMetric(target.inputTokens, value.inputTokens, true)
  mergeMetric(target.outputTokens, value.outputTokens, true)
  mergeMetric(target.totalTokens, value.totalTokens, true)
  mergeMetric(target.cost, value.cost, false)
}

function cursorAfter(left: UsageObservationCursor, right: UsageObservationCursor): boolean {
  return left.createdAt > right.createdAt || (left.createdAt === right.createdAt && left.id > right.id)
}

function validTimestamp(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/.test(value)
}

function validId(value: string): boolean {
  return value.length > 0 && /^[\x20-\x7e]+$/.test(value)
}

async function page(
  client: UsageQueryClient,
  userId: string,
  from: Date,
  to: Date,
  cursor: UsageObservationCursor | null,
): Promise<ObservationRow[]> {
  const after = cursor === null ? Prisma.empty : Prisma.sql`
    AND (created_at, id COLLATE "C") > (${cursor.createdAt}::timestamp, ${cursor.id}::text COLLATE "C")
  `
  return client.$queryRaw<ObservationRow[]>(Prisma.sql`
    SELECT id, TO_CHAR(created_at, 'YYYY-MM-DD') AS date,
      TO_CHAR(created_at, 'YYYY-MM-DD HH24:MI:SS.MS') AS "createdAt",
      provider, model, input_tokens AS "inputTokens", output_tokens AS "outputTokens",
      estimated_cost_usd AS "estimatedCostUsd",
      usage_observation_schema_version AS "usageObservationSchemaVersion",
      usage_observation AS "usageObservation",
      usage_observation IS NULL AS "usageObservationIsSqlNull"
    FROM ai_usage_events
    WHERE user_id = ${userId}
      AND created_at >= (${from}::timestamptz AT TIME ZONE 'UTC')
      AND created_at < (${to}::timestamptz AT TIME ZONE 'UTC')
      AND status IN ('success', 'error')
      AND feature_key <> 'providerTest'
      AND NOT (${Prisma.raw(LEGACY_ROW)})
      ${after}
    ORDER BY created_at ASC, id COLLATE "C" ASC
    LIMIT ${PAGE_SIZE}
  `)
}

/** Reads only bounded owner-scoped pages on the caller's aggregate snapshot. */
export async function readPersonalUsageObservationGroups(
  client: UsageQueryClient,
  userId: string,
  from: Date,
  to: Date,
  expectedGroups: UsageObservationGroup[],
): Promise<Map<string, AiUsageAggregate>> {
  const expected = new Map<string, number>()
  const result = new Map<string, AiUsageAggregate>()
  for (const group of expectedGroups) {
    if (!Number.isSafeInteger(group.expectedRows) || group.expectedRows < 0) throw new Error('Invalid usage group count')
    const key = usageObservationGroupKey(group.date, group.provider, group.model)
    if (expected.has(key)) throw new Error('Duplicate usage group')
    expected.set(key, group.expectedRows)
    if (group.expectedRows > 0) result.set(key, emptyAggregate())
  }
  if (result.size === 0) return result

  let cursor: UsageObservationCursor | null = null
  while (true) {
    const rows = await page(client, userId, from, to, cursor)
    if (rows.length > PAGE_SIZE) throw new Error('Invalid usage page')
    if (rows.length === 0) break
    const grouped = new Map<string, ObservationRow[]>()
    for (const row of rows) {
      const current = { createdAt: row.createdAt, id: row.id }
      if (!validTimestamp(current.createdAt) || !validId(current.id) || (cursor && !cursorAfter(current, cursor))) {
        throw new Error('Invalid usage cursor')
      }
      cursor = current
      const key = usageObservationGroupKey(row.date, row.provider, row.model)
      if (!result.has(key)) throw new Error('Usage rows changed during read')
      const group = grouped.get(key) ?? []
      group.push(row)
      grouped.set(key, group)
    }
    for (const [key, group] of grouped) {
      const aggregate = result.get(key)
      if (!aggregate) throw new Error('Usage rows changed during read')
      mergeAggregate(aggregate, aggregateStoredAiUsageEvents(group))
    }
    if (rows.length < PAGE_SIZE) break
  }

  for (const [key, count] of expected) {
    if ((result.get(key)?.calls ?? 0) !== count) throw new Error('Usage rows changed during read')
  }
  return result
}
