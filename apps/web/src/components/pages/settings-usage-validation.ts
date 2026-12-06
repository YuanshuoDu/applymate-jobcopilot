import type { PersonalUsage, PersonalUsageDays, UsageAccounting, UsageTotals } from '@/lib/personal-usage'

export interface PersonalActivity { id: string; text: string; createdAt: string }
export interface PersonalActivityResponse { ownerId: string; items: PersonalActivity[] }

const DAY_MS = 86_400_000
const ACCOUNTING_SCHEMA_VERSION = 'agent-harness.v2.personal-usage-accounting.v1'
type UsageMetricAggregate = { knownTotal: number; unknownCount: number }
type UsageDimension = 'inputTokens' | 'outputTokens' | 'totalTokens'

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function dateOnly(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const time = Date.parse(`${value}T00:00:00.000Z`)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value
}

function instant(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false
  return dateOnly(value.slice(0, 10)) && Number(value.slice(11, 13)) < 24 && Number.isFinite(Date.parse(value))
}

type CompatibleUsageTotals = Omit<UsageTotals, 'usageAccounting'> & { usageAccounting?: UsageAccounting }
type CompatiblePersonalUsage = Omit<PersonalUsage, 'summary' | 'daily' | 'models'> & {
  summary: CompatibleUsageTotals
  daily: Array<CompatibleUsageTotals & { date: string }>
  models: Array<CompatibleUsageTotals & { provider: string; model: string }>
}

function totals(value: unknown): value is CompatibleUsageTotals {
  if (!object(value)) return false
  const { calls, inputTokens, outputTokens, totalTokens } = value
  return [calls, inputTokens, outputTokens, totalTokens].every(item => typeof item === 'number' && Number.isSafeInteger(item) && item >= 0)
}

function exactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).sort().join(',') === [...keys].sort().join(',')
}

function usageMetric(value: unknown): value is UsageMetricAggregate {
  if (!object(value) || !exactKeys(value, ['knownTotal', 'unknownCount'])) return false
  return [value.knownTotal, value.unknownCount].every(item => typeof item === 'number' && Number.isSafeInteger(item) && item >= 0)
}

function usageAccounting(value: unknown, calls: number): value is UsageAccounting {
  if (!object(value) || !exactKeys(value, ['schemaVersion', 'inputTokens', 'outputTokens', 'totalTokens'])
    || value.schemaVersion !== ACCOUNTING_SCHEMA_VERSION
    || !usageMetric(value.inputTokens) || !usageMetric(value.outputTokens) || !usageMetric(value.totalTokens)) return false
  const input = value.inputTokens, output = value.outputTokens, total = value.totalTokens
  if (input.unknownCount > calls || output.unknownCount > calls || total.unknownCount > calls) return false
  const maxUnknown = Math.max(input.unknownCount, output.unknownCount)
  const maxPossibleUnknown = Math.min(calls, input.unknownCount + output.unknownCount)
  const dimensionKnown = input.knownTotal + output.knownTotal
  if (!Number.isSafeInteger(maxPossibleUnknown) || !Number.isSafeInteger(dimensionKnown)
    || total.unknownCount < maxUnknown || total.unknownCount > maxPossibleUnknown || total.knownTotal > dimensionKnown) return false
  if ((calls === 0 && (input.knownTotal !== 0 || output.knownTotal !== 0 || total.knownTotal !== 0))
    || (total.unknownCount === 0 && total.knownTotal !== dimensionKnown)) return false
  return true
}

function hasAccounting(value: unknown): boolean {
  return object(value) && Object.prototype.hasOwnProperty.call(value, 'usageAccounting')
}

function validTotals(value: unknown, withAccounting: boolean): value is CompatibleUsageTotals {
  if (!totals(value) || typeof value.inputTokens !== 'number' || typeof value.outputTokens !== 'number'
    || typeof value.totalTokens !== 'number') return false
  if (withAccounting) return usageAccounting(value.usageAccounting, value.calls)
    && value.inputTokens === value.usageAccounting.inputTokens.knownTotal
    && value.outputTokens === value.usageAccounting.outputTokens.knownTotal
    && value.totalTokens === value.usageAccounting.totalTokens.knownTotal
  const legacyTotal = value.inputTokens + value.outputTokens
  return !hasAccounting(value) && Number.isSafeInteger(legacyTotal) && value.totalTokens === legacyTotal
}

function matchesSummary(rows: CompatibleUsageTotals[], summary: CompatibleUsageTotals, withAccounting: boolean): boolean {
  const sum = rows.reduce((result, row) => ({
    calls: result.calls + row.calls,
    inputTokens: result.inputTokens + row.inputTokens,
    outputTokens: result.outputTokens + row.outputTokens,
    totalTokens: result.totalTokens + row.totalTokens,
  }), { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 })
  if (!totals(sum) || sum.calls !== summary.calls || sum.inputTokens !== summary.inputTokens
    || sum.outputTokens !== summary.outputTokens || sum.totalTokens !== summary.totalTokens) return false
  if (!withAccounting) return true
  const expected = summary.usageAccounting
  if (!expected) return false
  const aggregate = (key: UsageDimension) => rows.reduce((result, row) => {
    const metric = row.usageAccounting?.[key]
    if (!result || !metric) return null
    const knownTotal = result.knownTotal + metric.knownTotal
    const unknownCount = result.unknownCount + metric.unknownCount
    if (!Number.isSafeInteger(knownTotal) || !Number.isSafeInteger(unknownCount)) return null
    return { knownTotal, unknownCount }
  }, { knownTotal: 0, unknownCount: 0 } as UsageMetricAggregate | null)
  return (['inputTokens', 'outputTokens', 'totalTokens'] as const).every(key => {
    const result = aggregate(key), expectedMetric = expected[key]
    return result !== null && result.knownTotal === expectedMetric.knownTotal && result.unknownCount === expectedMetric.unknownCount
  })
}

/** Treat malformed or inconsistent telemetry as unavailable, never as zero. */
export function validPersonalUsage(value: unknown, days: PersonalUsageDays, ownerId: string): value is CompatiblePersonalUsage & { ownerId: string } {
  if (!object(value) || value.ownerId !== ownerId || value.days !== days || value.timezone !== 'UTC' || !instant(value.from) || !instant(value.to)
    || !totals(value.summary) || !Array.isArray(value.daily) || value.daily.length !== days || !Array.isArray(value.models)) return false

  const totalRows: unknown[] = [value.summary, ...value.daily, ...value.models]
  const accountingPresent = totalRows.map(hasAccounting)
  if (accountingPresent.some(Boolean) && !accountingPresent.every(Boolean)) return false
  const withAccounting = accountingPresent.every(Boolean)
  if (!validTotals(value.summary, withAccounting)) return false

  const from = Date.parse(value.from), to = Date.parse(value.to)
  const today = new Date(to)
  const todayStart = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())
  if (from !== todayStart - (days - 1) * DAY_MS || from >= to) return false

  const daily: CompatibleUsageTotals[] = []
  for (let index = 0; index < value.daily.length; index++) {
    const item: unknown = value.daily[index]
    const expected = new Date(from + index * DAY_MS).toISOString().slice(0, 10)
    if (!object(item) || !dateOnly(item.date) || item.date !== expected || !validTotals(item, withAccounting)) return false
    daily.push(item)
  }
  const models: CompatibleUsageTotals[] = []
  const modelKeys = new Set<string>()
  for (const item of value.models as unknown[]) {
    if (!object(item) || typeof item.provider !== 'string' || !item.provider.trim()
      || typeof item.model !== 'string' || !item.model.trim()) return false
    const provider = item.provider, model = item.model
    if (!validTotals(item, withAccounting)) return false
    const key = JSON.stringify([provider, model])
    if (modelKeys.has(key)) return false
    modelKeys.add(key)
    models.push(item)
  }
  return matchesSummary(daily, value.summary, withAccounting) && matchesSummary(models, value.summary, withAccounting)
}

/** Old numeric-only payloads remain readable only while partial-observation writers stay disabled. */
export function displayUsageAccounting(value: CompatibleUsageTotals): UsageAccounting {
  return value.usageAccounting ?? {
    schemaVersion: ACCOUNTING_SCHEMA_VERSION,
    inputTokens: { knownTotal: value.inputTokens, unknownCount: 0 },
    outputTokens: { knownTotal: value.outputTokens, unknownCount: 0 },
    totalTokens: { knownTotal: value.totalTokens, unknownCount: 0 },
  }
}

export function validPersonalActivity(value: unknown, ownerId: string): value is PersonalActivityResponse {
  if (!object(value) || value.ownerId !== ownerId || !Array.isArray(value.items) || value.items.length > 12) return false
  const ids = new Set<string>()
  return value.items.every((item: unknown) => {
    if (!object(item) || typeof item.id !== 'string' || !item.id.trim() || ids.has(item.id)
      || typeof item.text !== 'string' || !instant(item.createdAt)) return false
    ids.add(item.id)
    return true
  })
}
