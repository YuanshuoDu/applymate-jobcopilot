import { Prisma } from '@prisma/client'
import {
  aggregateStoredAiUsageEvents,
  type AiUsageAggregate,
  type StoredAiUsageEvent,
} from './ai-usage-read-model'
import { quotaPeriodBounds, type QuotaPeriod } from './api-usage/quota-period'

export const ADMIN_USAGE_OBSERVATION_PAGE_SIZE = 250
export const ADMIN_USAGE_OBSERVATION_MAX_ROWS = 25_000

export type AdminUsageQuotaScope = {
  id: string
  category: string
  provider: string
  metric: string
  period: string
  resetDay: number
}

export type AdminUsageGroup = {
  usage: AiUsageAggregate
  errors: number
  latencyTotal: number
  lastEventAt: Date | null
}

export type AdminUsageAccounting = Pick<AiUsageAggregate, 'inputTokens' | 'outputTokens' | 'totalTokens' | 'cost'>

export type AdminUsageObservationAggregates = {
  summary: AdminUsageGroup
  providers: Map<string, AdminUsageGroup>
  days: Map<string, AdminUsageGroup>
  users: Map<string, AdminUsageGroup>
  details: Map<string, AdminUsageGroup>
  quotas: Map<string, AdminUsageGroup>
  scannedRows: number
}

type GroupKind = 'summary' | 'providers' | 'days' | 'users' | 'details' | 'quotas'
type Cursor = { createdAt: Date; id: string }
type UsageRow = StoredAiUsageEvent & {
  id: string
  createdAt: Date
  day: Date
  userId: string | null
  provider: string
  model: string
  featureKey: string
  runtime: string
  credentialSource: string
  latencyMs: number
  status: string
}
type PageGroup = { kind: GroupKind; key: string; rows: StoredAiUsageEvent[]; errors: number; latencyTotal: number; lastEventAt: Date | null }

export class AdminUsageReadUnavailableError extends Error {
  constructor() {
    super('Admin usage observations are unavailable')
    this.name = 'AdminUsageReadUnavailableError'
  }
}

const emptyUsage = (): AiUsageAggregate => aggregateStoredAiUsageEvents([])
const emptyGroup = (): AdminUsageGroup => ({ usage: emptyUsage(), errors: 0, latencyTotal: 0, lastEventAt: null })
export const adminUsageGroupKey = (...parts: string[]) => JSON.stringify(parts)

function safeAdd(a: number, b: number, integer = true): number {
  const sum = a + b
  if (!Number.isFinite(sum) || sum < 0 || (integer && !Number.isSafeInteger(sum))) throw new AdminUsageReadUnavailableError()
  return sum
}

function mergeUsage(a: AiUsageAggregate, b: AiUsageAggregate): AiUsageAggregate {
  const merge = (left: { knownTotal: number; unknownCount: number }, right: { knownTotal: number; unknownCount: number }, integer: boolean) => ({
    knownTotal: safeAdd(left.knownTotal, right.knownTotal, integer),
    unknownCount: safeAdd(left.unknownCount, right.unknownCount),
  })
  return {
    calls: safeAdd(a.calls, b.calls),
    inputTokens: merge(a.inputTokens, b.inputTokens, true),
    outputTokens: merge(a.outputTokens, b.outputTokens, true),
    totalTokens: merge(a.totalTokens, b.totalTokens, true),
    cost: merge(a.cost, b.cost, false),
  }
}

function finiteDate(value: unknown): Date {
  const date = value instanceof Date ? value : new Date(String(value))
  if (!Number.isFinite(date.getTime())) throw new AdminUsageReadUnavailableError()
  return date
}

export function adminUsageDayKey(value: Date): string { return value.toISOString().slice(0, 10) }

export function metricKnownValue(metric: { knownTotal: number; unknownCount: number }): number | null {
  return metric.unknownCount === 0 ? metric.knownTotal : null
}

export function legacyAdminUsageGroup(row: {
  calls: unknown; errors: unknown; latencyTotal: unknown; inputTokens: unknown; outputTokens: unknown;
  cost: unknown; lastEventAt: Date | string | null; invalidInputRows?: unknown; invalidOutputRows?: unknown;
  invalidCostRows?: unknown; invalidLatencyRows?: unknown;
}): AdminUsageGroup {
  const asNumber = (value: unknown, integer: boolean) => {
    const result = Number(value ?? 0)
    if (!Number.isFinite(result) || result < 0 || (integer && !Number.isSafeInteger(result))) throw new AdminUsageReadUnavailableError()
    return result
  }
  if ([row.invalidInputRows, row.invalidOutputRows, row.invalidCostRows, row.invalidLatencyRows].some(value => asNumber(value, true) > 0)) {
    throw new AdminUsageReadUnavailableError()
  }
  const inputTokens = asNumber(row.inputTokens, true)
  const outputTokens = asNumber(row.outputTokens, true)
  const usage = emptyUsage()
  usage.calls = asNumber(row.calls, true)
  usage.inputTokens.knownTotal = inputTokens
  usage.outputTokens.knownTotal = outputTokens
  usage.totalTokens.knownTotal = safeAdd(inputTokens, outputTokens)
  usage.cost.knownTotal = asNumber(row.cost, false)
  const lastEventAt = row.lastEventAt === null ? null : finiteDate(row.lastEventAt)
  return { usage, errors: asNumber(row.errors, true), latencyTotal: asNumber(row.latencyTotal, true), lastEventAt }
}

export function mergeAdminUsageGroups(left: AdminUsageGroup, right?: AdminUsageGroup | null): AdminUsageGroup {
  if (!right) return left
  return {
    usage: mergeUsage(left.usage, right.usage), errors: safeAdd(left.errors, right.errors),
    latencyTotal: safeAdd(left.latencyTotal, right.latencyTotal),
    lastEventAt: !left.lastEventAt || (right.lastEventAt && right.lastEventAt > left.lastEventAt)
      ? right.lastEventAt : left.lastEventAt,
  }
}

export function adminUsageAccounting(group: AdminUsageGroup): AdminUsageAccounting {
  return {
    inputTokens: group.usage.inputTokens, outputTokens: group.usage.outputTokens,
    totalTokens: group.usage.totalTokens, cost: group.usage.cost,
  }
}

function addToPage(groups: Map<string, PageGroup>, kind: GroupKind, key: string, row: UsageRow): void {
  const identity = `${kind}:${key}`
  const group = groups.get(identity) ?? { kind, key, rows: [], errors: 0, latencyTotal: 0, lastEventAt: null }
  group.rows.push(row)
  if (row.status === 'error') group.errors = safeAdd(group.errors, 1)
  group.latencyTotal = safeAdd(group.latencyTotal, row.latencyMs)
  if (!group.lastEventAt || row.createdAt > group.lastEventAt) group.lastEventAt = row.createdAt
  groups.set(identity, group)
}

export async function readAdminUsageObservations(
  tx: Prisma.TransactionClient,
  input: { since: Date; provider?: string; selectedUserId?: string; quotas: AdminUsageQuotaScope[]; now: Date },
): Promise<AdminUsageObservationAggregates> {
  try {
  const aiQuotaBounds = input.quotas.filter(q => q.category === 'ai').map(q => ({ q, ...quotaPeriodBounds(q.period as QuotaPeriod, q.resetDay, input.now) }))
  const earliest = aiQuotaBounds.reduce((start, q) => q.start < start ? q.start : start, input.since)
  const providerFilter = input.provider ? Prisma.sql`AND provider = ${input.provider}` : Prisma.empty
  const [countRow] = await tx.$queryRaw<Array<{ count: bigint | number }>>`
    SELECT COUNT(*)::bigint AS count FROM ai_usage_events
    WHERE created_at >= ${earliest} ${providerFilter} AND status IN ('success', 'error')
      AND (usage_observation_schema_version IS NOT NULL OR usage_observation IS NOT NULL)`
  const expectedRows = Number(countRow?.count ?? 0)
  if (!Number.isSafeInteger(expectedRows) || expectedRows < 0 || expectedRows > ADMIN_USAGE_OBSERVATION_MAX_ROWS) {
    throw new AdminUsageReadUnavailableError()
  }

  const maps: Record<Exclude<GroupKind, 'summary'>, Map<string, AdminUsageGroup>> = {
    providers: new Map(), days: new Map(), users: new Map(), details: new Map(), quotas: new Map(),
  }
  let summary = emptyGroup()
  let scannedRows = 0
  let cursor: Cursor | null = null
  while (scannedRows < expectedRows) {
    const cursorFilter: Prisma.Sql = cursor ? Prisma.sql`AND (created_at, id COLLATE "C") > (${cursor.createdAt}, ${cursor.id}::text COLLATE "C")` : Prisma.empty
    const rows: UsageRow[] = await tx.$queryRaw<UsageRow[]>`
      SELECT id, created_at AS "createdAt", DATE_TRUNC('day', created_at) AS day, user_id AS "userId",
        provider, model, feature_key AS "featureKey", runtime, credential_source AS "credentialSource",
        input_tokens AS "inputTokens", output_tokens AS "outputTokens", estimated_cost_usd AS "estimatedCostUsd",
        usage_observation_schema_version AS "usageObservationSchemaVersion", usage_observation AS "usageObservation",
        (usage_observation IS NULL) AS "usageObservationIsSqlNull", latency_ms AS "latencyMs", status
      FROM ai_usage_events
      WHERE created_at >= ${earliest} ${providerFilter} AND status IN ('success', 'error')
        AND (usage_observation_schema_version IS NOT NULL OR usage_observation IS NOT NULL)
        ${cursorFilter}
      ORDER BY created_at ASC, id COLLATE "C" ASC LIMIT ${ADMIN_USAGE_OBSERVATION_PAGE_SIZE}`
    if (!Array.isArray(rows) || !rows.length || scannedRows + rows.length > expectedRows) throw new AdminUsageReadUnavailableError()
    const pageGroups = new Map<string, PageGroup>()
    for (const raw of rows) {
      const createdAt = finiteDate(raw.createdAt)
      const day = finiteDate(raw.day)
      if (!raw.id || typeof raw.usageObservationIsSqlNull !== 'boolean' || !['success', 'error'].includes(raw.status)) {
        throw new AdminUsageReadUnavailableError()
      }
      const row = { ...raw, createdAt, day, usageObservationIsSqlNull: raw.usageObservationIsSqlNull }
      const tupleKey = adminUsageGroupKey(row.provider, row.model, row.credentialSource)
      if (createdAt >= input.since) {
        addToPage(pageGroups, 'summary', 'all', row)
        addToPage(pageGroups, 'providers', tupleKey, row)
        addToPage(pageGroups, 'days', adminUsageDayKey(day), row)
        if (row.userId !== null) addToPage(pageGroups, 'users', row.userId, row)
        if (input.selectedUserId && row.userId === input.selectedUserId) {
          addToPage(pageGroups, 'details', adminUsageGroupKey(row.userId, row.provider, row.model, row.featureKey, row.runtime, row.credentialSource), row)
        }
      }
      for (const quota of aiQuotaBounds) {
        if (row.provider === quota.q.provider && row.credentialSource === 'platform' && createdAt >= quota.start && createdAt < quota.end) {
          addToPage(pageGroups, 'quotas', quota.q.id, row)
        }
      }
    }
    for (const pageGroup of pageGroups.values()) {
      const delta = aggregateStoredAiUsageEvents(pageGroup.rows)
      const map = pageGroup.kind === 'summary' ? null : maps[pageGroup.kind]
      const previous = pageGroup.kind === 'summary' ? summary : map?.get(pageGroup.key) ?? emptyGroup()
      const merged = mergeAdminUsageGroups(previous, {
        usage: delta, errors: pageGroup.errors, latencyTotal: pageGroup.latencyTotal, lastEventAt: pageGroup.lastEventAt,
      })
      if (pageGroup.kind === 'summary') summary = merged
      else map?.set(pageGroup.key, merged)
    }
    const last: UsageRow = rows[rows.length - 1]
    const next: Cursor = { createdAt: finiteDate(last.createdAt), id: last.id }
    if (cursor && (next.createdAt < cursor.createdAt || (next.createdAt.getTime() === cursor.createdAt.getTime() && next.id <= cursor.id))) {
      throw new AdminUsageReadUnavailableError()
    }
    cursor = next
    scannedRows += rows.length
  }
  if (scannedRows !== expectedRows) throw new AdminUsageReadUnavailableError()
  return { summary, ...maps, scannedRows }
  } catch {
    throw new AdminUsageReadUnavailableError()
  }
}
