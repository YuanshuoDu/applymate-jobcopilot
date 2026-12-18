import { Prisma } from '@prisma/client'
import type { AiUsageAggregate, UsageMetricAggregate } from './ai-usage-read-model'
import { readPersonalUsageObservationGroups, usageObservationGroupKey, type UsageQueryClient } from './personal-usage-observation-reader'

export type PersonalUsageDays = 7 | 30
export const PERSONAL_USAGE_ACCOUNTING_SCHEMA_VERSION = 'agent-harness.v2.personal-usage-accounting.v1'
export type UsageAccounting = Pick<AiUsageAggregate, 'inputTokens' | 'outputTokens' | 'totalTokens'> & {
  schemaVersion: typeof PERSONAL_USAGE_ACCOUNTING_SCHEMA_VERSION
}
export type UsageTotals = {
  calls: number
  /** Known total only; unknown observations are counted in usageAccounting. */
  inputTokens: number
  /** Known total only; unknown observations are counted in usageAccounting. */
  outputTokens: number
  /** Known per-call input+output total; incomplete calls are counted separately. */
  totalTokens: number
  usageAccounting: UsageAccounting
}
export type PersonalUsage = {
  days: PersonalUsageDays
  timezone: 'UTC'
  from: string
  to: string
  summary: UsageTotals
  daily: Array<UsageTotals & { date: string }>
  models: Array<UsageTotals & { provider: string; model: string }>
}

type UsageAggregateRow = {
  date: string
  provider: string
  model: string
  calls: number | bigint
  legacyCalls: number | bigint
  inputTokens: number | bigint
  outputTokens: number | bigint
}
type UsageGroup = { date: string; provider: string; model: string; expectedRows: number; totals: UsageTotals }
const DAY_MS = 86_400_000
const LEGACY_ROW = 'usage_observation_schema_version IS NULL AND usage_observation IS NULL'

function emptyMetric(): UsageMetricAggregate { return { knownTotal: 0, unknownCount: 0 } }
function emptyTotals(): UsageTotals {
  return { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0,
    usageAccounting: { schemaVersion: PERSONAL_USAGE_ACCOUNTING_SCHEMA_VERSION,
      inputTokens: emptyMetric(), outputTokens: emptyMetric(), totalTokens: emptyMetric() } }
}
function count(value: number | bigint): number {
  const result = Number(value)
  if (!Number.isSafeInteger(result) || result < 0) throw new Error('Invalid usage total')
  return result
}
function checkedAdd(left: number, right: number): number {
  const result = left + right
  if (!Number.isSafeInteger(result) || result < 0) throw new Error('Invalid usage total')
  return result
}
function mergeMetric(target: UsageMetricAggregate, value: UsageMetricAggregate): void {
  target.knownTotal = checkedAdd(target.knownTotal, value.knownTotal)
  target.unknownCount = checkedAdd(target.unknownCount, value.unknownCount)
}
function mergeTotals(target: UsageTotals, value: UsageTotals): void {
  target.calls = checkedAdd(target.calls, value.calls)
  mergeMetric(target.usageAccounting.inputTokens, value.usageAccounting.inputTokens)
  mergeMetric(target.usageAccounting.outputTokens, value.usageAccounting.outputTokens)
  mergeMetric(target.usageAccounting.totalTokens, value.usageAccounting.totalTokens)
  target.inputTokens = target.usageAccounting.inputTokens.knownTotal
  target.outputTokens = target.usageAccounting.outputTokens.knownTotal
  target.totalTokens = target.usageAccounting.totalTokens.knownTotal
}
function legacyGroup(row: UsageAggregateRow): UsageGroup {
  const calls = count(row.calls), legacyCalls = count(row.legacyCalls)
  if (legacyCalls > calls) throw new Error('Invalid usage aggregate')
  const inputTokens = count(row.inputTokens), outputTokens = count(row.outputTokens)
  const totalTokens = checkedAdd(inputTokens, outputTokens)
  return {
    date: row.date, provider: row.provider, model: row.model, expectedRows: calls - legacyCalls,
    totals: {
      calls, inputTokens, outputTokens, totalTokens,
      usageAccounting: {
        schemaVersion: PERSONAL_USAGE_ACCOUNTING_SCHEMA_VERSION,
        inputTokens: { knownTotal: inputTokens, unknownCount: 0 },
        outputTokens: { knownTotal: outputTokens, unknownCount: 0 },
        totalTokens: { knownTotal: totalTokens, unknownCount: 0 },
      },
    },
  }
}

/** Read in one Repeatable Read transaction so aggregates and owner-scoped keyset pages share a snapshot. */
export async function readPersonalUsage(
  client: UsageQueryClient,
  userId: string,
  days: PersonalUsageDays,
  now = new Date(),
): Promise<PersonalUsage> {
  const to = new Date(now)
  const from = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate()) - (days - 1) * DAY_MS)
  const rows = await client.$queryRaw<UsageAggregateRow[]>(Prisma.sql`
    SELECT TO_CHAR(created_at, 'YYYY-MM-DD') AS date, provider, model,
      COUNT(*) AS calls,
      COUNT(*) FILTER (WHERE ${Prisma.raw(LEGACY_ROW)}) AS "legacyCalls",
      COALESCE(SUM(input_tokens) FILTER (WHERE ${Prisma.raw(LEGACY_ROW)}), 0) AS "inputTokens",
      COALESCE(SUM(output_tokens) FILTER (WHERE ${Prisma.raw(LEGACY_ROW)}), 0) AS "outputTokens"
    FROM ai_usage_events
    WHERE user_id = ${userId}
      AND created_at >= (${from}::timestamptz AT TIME ZONE 'UTC')
      AND created_at < (${to}::timestamptz AT TIME ZONE 'UTC')
      AND status IN ('success', 'error')
      AND feature_key <> 'providerTest'
    GROUP BY TO_CHAR(created_at, 'YYYY-MM-DD'), provider, model
    ORDER BY date ASC, provider ASC, model ASC
  `)
  const groups = new Map<string, UsageGroup>()
  for (const row of rows) {
    const group = legacyGroup(row)
    const key = usageObservationGroupKey(group.date, group.provider, group.model)
    if (groups.has(key)) throw new Error('Duplicate usage aggregate group')
    groups.set(key, group)
  }
  const observed = await readPersonalUsageObservationGroups(client, userId, from, to,
    [...groups.values()].map(({ date, provider, model, expectedRows }) => ({ date, provider, model, expectedRows })))
  for (const [key, aggregate] of observed) {
    const group = groups.get(key)
    if (!group || group.expectedRows !== aggregate.calls) throw new Error('Usage rows changed during read')
    mergeMetric(group.totals.usageAccounting.inputTokens, aggregate.inputTokens)
    mergeMetric(group.totals.usageAccounting.outputTokens, aggregate.outputTokens)
    mergeMetric(group.totals.usageAccounting.totalTokens, aggregate.totalTokens)
    group.totals.inputTokens = group.totals.usageAccounting.inputTokens.knownTotal
    group.totals.outputTokens = group.totals.usageAccounting.outputTokens.knownTotal
    group.totals.totalTokens = group.totals.usageAccounting.totalTokens.knownTotal
  }

  const daily = Array.from({ length: days }, (_, index) => ({
    date: new Date(from.getTime() + index * DAY_MS).toISOString().slice(0, 10), ...emptyTotals(),
  }))
  const byDate = new Map(daily.map(day => [day.date, day]))
  const models = new Map<string, PersonalUsage['models'][number]>()
  const summary = emptyTotals()
  for (const group of groups.values()) {
    const day = byDate.get(group.date)
    if (!day) throw new Error('Usage date outside requested window')
    const key = JSON.stringify([group.provider, group.model])
    const model = models.get(key) ?? { provider: group.provider, model: group.model, ...emptyTotals() }
    mergeTotals(day, group.totals)
    mergeTotals(model, group.totals)
    mergeTotals(summary, group.totals)
    models.set(key, model)
  }
  return {
    days, timezone: 'UTC', from: from.toISOString(), to: to.toISOString(), summary, daily,
    models: [...models.values()].sort((a, b) => b.calls - a.calls || b.totalTokens - a.totalTokens
      || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model)),
  }
}
