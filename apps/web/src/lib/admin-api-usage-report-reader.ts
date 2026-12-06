import { Prisma } from '@prisma/client'
import { db } from '@/lib/db'
import { quotaPeriodBounds, type QuotaPeriod } from './api-usage/quota-period'
import {
  adminUsageAccounting, adminUsageDayKey, adminUsageGroupKey, legacyAdminUsageGroup,
  mergeAdminUsageGroups, metricKnownValue, readAdminUsageObservations,
  ADMIN_USAGE_OBSERVATION_PAGE_SIZE, type AdminUsageAccounting, type AdminUsageGroup,
} from './admin-api-usage-observation-reader'

type LegacyRow = { calls: bigint | number; errors: bigint | number; latencyTotal: bigint | number; inputTokens: bigint | number; outputTokens: bigint | number; cost: number; lastEventAt: Date | null; invalidInputRows: bigint | number; invalidOutputRows: bigint | number; invalidCostRows: bigint | number; invalidLatencyRows: bigint | number }
type ProviderRow = LegacyRow & { provider: string; model: string; credentialSource: string }
type DayRow = LegacyRow & { day: Date }
type UserRow = LegacyRow & { userId: string }
type DetailRow = UserRow & { provider: string; model: string; featureKey: string | null; runtime: string; credentialSource: string }
type QuotaMetric = { knownTotal: number; unknownCount: number }
type Quota = { id: string; category: string; provider: string; operation: string; metric: string; planName: string; period: string; limit: number; resetDay: number; version: number; enabled: boolean }

export type AdminAiProviderRow = {
  provider: string; model: string; credentialSource: string; calls: number; inputTokens: number | null;
  outputTokens: number | null; cost: number | null; errors: number; avgLatency: number; lastEventAt: Date | null;
  accounting: AdminUsageAccounting;
}
export type AdminAiTrendRow = { day: Date; category: 'ai'; calls: number; errors: number; units: number | null; cost: number | null; accounting: Pick<AdminUsageAccounting, 'totalTokens' | 'cost'> }
export type AdminAiUserRow = { userId: string; category: 'ai'; calls: number; jobs: 0; tokens: number | null; bytes: 0; cost: number | null; errors: number; avgLatency: number; lastEventAt: Date | null; accounting: Pick<AdminUsageAccounting, 'totalTokens' | 'cost'> }
export type AdminAiDetailRow = AdminAiUserRow & { provider: string; operationModel: string; featureKey: string | null; runtime: string; credentialSource: string }
export type AdminAiQuotaUsage = { calls: number; used: number | null; remaining: number | null; percent: number | null; periodStart: Date; periodEnd: Date; accounting: QuotaMetric }

export type AdminAiUsageReport = {
  providers: AdminAiProviderRow[]
  trend: AdminAiTrendRow[]
  users: AdminAiUserRow[]
  userDetails: AdminAiDetailRow[]
  quotas: Quota[]
  quotaUsage: Map<string, AdminAiQuotaUsage>
  summary: { calls: number; tokens: number | null; costUsd: number | null; errors: number; errorRate: number; accounting: AdminUsageAccounting }
  hasUnknown: boolean
}

const emptyLegacy = (): AdminUsageGroup => legacyAdminUsageGroup({ calls: 0, errors: 0, latencyTotal: 0, inputTokens: 0, outputTokens: 0, cost: 0, lastEventAt: null })
const metricFromGroup = (group: AdminUsageGroup, metric: string): QuotaMetric => metric === 'input_tokens' ? group.usage.inputTokens : metric === 'output_tokens' ? group.usage.outputTokens : metric === 'cost_usd' ? group.usage.cost : { knownTotal: group.usage.calls, unknownCount: 0 }

function zeroLegacy(lastEventAt: Date | null = null): LegacyRow {
  return { calls: 0, errors: 0, latencyTotal: 0, inputTokens: 0, outputTokens: 0, cost: 0, lastEventAt,
    invalidInputRows: 0, invalidOutputRows: 0, invalidCostRows: 0, invalidLatencyRows: 0 }
}

const MAX_FLOAT_AGGREGATION_TOLERANCE = 0.000001

export function reconcileUsageCost(a: number, b: number, calls: number, groupCount: number): boolean {
  if (![a, b].every(value => Number.isFinite(value) && value >= 0) || !Number.isSafeInteger(calls) || calls < 0 ||
    !Number.isSafeInteger(groupCount) || groupCount < 0) return false
  if (a === b) return true
  const operations = calls + groupCount + 2
  if (!Number.isSafeInteger(operations)) return false
  const product = operations * (Number.EPSILON / 2)
  if (!Number.isFinite(product) || product < 0 || product >= 1) return false
  const gamma = product / (1 - product)
  const bound = 2 * gamma * Math.max(a, b)
  return Number.isFinite(bound) && bound <= MAX_FLOAT_AGGREGATION_TOLERANCE && Math.abs(a - b) <= bound
}

function sameMetric(a: QuotaMetric, b: QuotaMetric, calls: number, groupCount: number, decimal = false): boolean {
  if (a.unknownCount !== b.unknownCount || !Number.isSafeInteger(a.unknownCount) || a.unknownCount < 0 ||
    !Number.isSafeInteger(b.unknownCount) || b.unknownCount < 0 || !Number.isFinite(a.knownTotal) || a.knownTotal < 0 ||
    !Number.isFinite(b.knownTotal) || b.knownTotal < 0) return false
  return decimal ? reconcileUsageCost(a.knownTotal, b.knownTotal, calls, groupCount) : a.knownTotal === b.knownTotal
}

function recentFirst<T extends { lastEventAt: Date | null }>(a: T, b: T): number {
  return (b.lastEventAt?.getTime() ?? 0) - (a.lastEventAt?.getTime() ?? 0)
}

function makeGroup(row: LegacyRow, observed?: AdminUsageGroup): AdminUsageGroup {
  return mergeAdminUsageGroups(legacyAdminUsageGroup(row), observed)
}

export async function readAdminAiUsageReport(input: { since: Date; provider?: string; selectedUserId?: string; now?: Date }): Promise<AdminAiUsageReport> {
  const now = input.now ?? new Date()
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`
    await tx.$executeRaw`SET LOCAL statement_timeout = '2000ms'`
    const providerFilter = input.provider ? Prisma.sql`AND provider = ${input.provider}` : Prisma.empty
    const legacy = Prisma.sql`AND usage_observation_schema_version IS NULL AND usage_observation IS NULL`
    const eventFilter = Prisma.sql`AND status IN ('success', 'error')`
    const quotas = await tx.apiQuota.findMany({ where: { enabled: true, ...(input.provider ? { provider: input.provider } : {}) }, orderBy: [{ category: 'asc' }, { provider: 'asc' }, { operation: 'asc' }] })
    const scopes = quotas.map(q => ({ id: q.id, category: q.category, provider: q.provider, metric: q.metric, period: q.period, resetDay: q.resetDay }))
    const [providerRows, dayRows, userRows, detailRows, observations] = await Promise.all([
      tx.$queryRaw<ProviderRow[]>`SELECT provider, model, credential_source AS "credentialSource", COUNT(*)::bigint calls,
        COUNT(*) FILTER (WHERE status='error')::bigint errors, COALESCE(SUM(latency_ms),0)::bigint AS "latencyTotal",
        COALESCE(SUM(input_tokens),0)::bigint AS "inputTokens", COALESCE(SUM(output_tokens),0)::bigint AS "outputTokens",
        COALESCE(SUM(estimated_cost_usd),0)::double precision cost, MAX(created_at) AS "lastEventAt",
        COUNT(*) FILTER (WHERE input_tokens IS NULL OR input_tokens < 0)::bigint AS "invalidInputRows",
        COUNT(*) FILTER (WHERE output_tokens IS NULL OR output_tokens < 0)::bigint AS "invalidOutputRows",
        COUNT(*) FILTER (WHERE estimated_cost_usd IS NULL OR estimated_cost_usd < 0 OR estimated_cost_usd::text IN ('NaN','Infinity','-Infinity'))::bigint AS "invalidCostRows",
        COUNT(*) FILTER (WHERE latency_ms IS NULL OR latency_ms < 0)::bigint AS "invalidLatencyRows"
        FROM ai_usage_events WHERE created_at >= ${input.since} ${providerFilter} ${eventFilter} ${legacy}
        GROUP BY provider, model, credential_source ORDER BY cost DESC, calls DESC`,
      tx.$queryRaw<DayRow[]>`SELECT DATE_TRUNC('day', created_at) AS day, COUNT(*)::bigint calls,
        COUNT(*) FILTER (WHERE status='error')::bigint errors, COALESCE(SUM(latency_ms),0)::bigint AS "latencyTotal",
        COALESCE(SUM(input_tokens),0)::bigint AS "inputTokens", COALESCE(SUM(output_tokens),0)::bigint AS "outputTokens",
        COALESCE(SUM(estimated_cost_usd),0)::double precision cost, MAX(created_at) AS "lastEventAt",
        COUNT(*) FILTER (WHERE input_tokens IS NULL OR input_tokens < 0)::bigint AS "invalidInputRows",
        COUNT(*) FILTER (WHERE output_tokens IS NULL OR output_tokens < 0)::bigint AS "invalidOutputRows",
        COUNT(*) FILTER (WHERE estimated_cost_usd IS NULL OR estimated_cost_usd < 0 OR estimated_cost_usd::text IN ('NaN','Infinity','-Infinity'))::bigint AS "invalidCostRows",
        COUNT(*) FILTER (WHERE latency_ms IS NULL OR latency_ms < 0)::bigint AS "invalidLatencyRows"
        FROM ai_usage_events WHERE created_at >= ${input.since} ${providerFilter} ${eventFilter} ${legacy}
        GROUP BY DATE_TRUNC('day', created_at) ORDER BY day`,
      tx.$queryRaw<UserRow[]>`SELECT user_id AS "userId", COUNT(*)::bigint calls,
        COUNT(*) FILTER (WHERE status='error')::bigint errors, COALESCE(SUM(latency_ms),0)::bigint AS "latencyTotal",
        COALESCE(SUM(input_tokens),0)::bigint AS "inputTokens", COALESCE(SUM(output_tokens),0)::bigint AS "outputTokens",
        COALESCE(SUM(estimated_cost_usd),0)::double precision cost, MAX(created_at) AS "lastEventAt",
        COUNT(*) FILTER (WHERE input_tokens IS NULL OR input_tokens < 0)::bigint AS "invalidInputRows",
        COUNT(*) FILTER (WHERE output_tokens IS NULL OR output_tokens < 0)::bigint AS "invalidOutputRows",
        COUNT(*) FILTER (WHERE estimated_cost_usd IS NULL OR estimated_cost_usd < 0 OR estimated_cost_usd::text IN ('NaN','Infinity','-Infinity'))::bigint AS "invalidCostRows",
        COUNT(*) FILTER (WHERE latency_ms IS NULL OR latency_ms < 0)::bigint AS "invalidLatencyRows"
        FROM ai_usage_events WHERE user_id IS NOT NULL AND created_at >= ${input.since} ${providerFilter} ${eventFilter} ${legacy}
        GROUP BY user_id ORDER BY "lastEventAt" DESC`,
      input.selectedUserId ? tx.$queryRaw<DetailRow[]>`SELECT user_id AS "userId", provider, model, feature_key AS "featureKey",
        runtime, credential_source AS "credentialSource", COUNT(*)::bigint calls,
        COUNT(*) FILTER (WHERE status='error')::bigint errors, COALESCE(SUM(latency_ms),0)::bigint AS "latencyTotal",
        COALESCE(SUM(input_tokens),0)::bigint AS "inputTokens", COALESCE(SUM(output_tokens),0)::bigint AS "outputTokens",
        COALESCE(SUM(estimated_cost_usd),0)::double precision cost, MAX(created_at) AS "lastEventAt",
        COUNT(*) FILTER (WHERE input_tokens IS NULL OR input_tokens < 0)::bigint AS "invalidInputRows",
        COUNT(*) FILTER (WHERE output_tokens IS NULL OR output_tokens < 0)::bigint AS "invalidOutputRows",
        COUNT(*) FILTER (WHERE estimated_cost_usd IS NULL OR estimated_cost_usd < 0 OR estimated_cost_usd::text IN ('NaN','Infinity','-Infinity'))::bigint AS "invalidCostRows",
        COUNT(*) FILTER (WHERE latency_ms IS NULL OR latency_ms < 0)::bigint AS "invalidLatencyRows"
        FROM ai_usage_events WHERE user_id = ${input.selectedUserId} AND created_at >= ${input.since} ${providerFilter} ${eventFilter} ${legacy}
        GROUP BY user_id, provider, model, feature_key, runtime, credential_source ORDER BY "lastEventAt" DESC` : Promise.resolve([] as DetailRow[]),
      readAdminUsageObservations(tx, { ...input, quotas: scopes, now }),
    ])

    const allProviderRows = [...providerRows]
    const providerKeys = new Set(providerRows.map(row => adminUsageGroupKey(row.provider, row.model, row.credentialSource)))
    for (const key of observations.providers.keys()) {
      if (providerKeys.has(key)) continue
      let parts: unknown
      try { parts = JSON.parse(key) } catch { throw new Error('Admin usage provider key is invalid') }
      if (!Array.isArray(parts) || parts.length !== 3 || parts.some(part => typeof part !== 'string')) throw new Error('Admin usage provider key is invalid')
      allProviderRows.push({ ...zeroLegacy(), provider: parts[0], model: parts[1], credentialSource: parts[2] })
    }
    const providers = allProviderRows.map(row => {
      const group = makeGroup(row, observations.providers.get(adminUsageGroupKey(row.provider, row.model, row.credentialSource)))
      return { provider: row.provider, model: row.model, credentialSource: row.credentialSource, calls: group.usage.calls,
        inputTokens: metricKnownValue(group.usage.inputTokens), outputTokens: metricKnownValue(group.usage.outputTokens), cost: metricKnownValue(group.usage.cost),
        errors: group.errors, avgLatency: group.usage.calls ? Math.round(group.latencyTotal / group.usage.calls) : 0,
        lastEventAt: group.lastEventAt, accounting: adminUsageAccounting(group), group }
    }).sort((a, b) => a.cost === null ? (b.cost === null ? b.calls - a.calls : 1)
      : b.cost === null ? -1 : b.cost - a.cost || b.calls - a.calls)
    let summaryGroup = emptyLegacy()
    for (const row of providers) summaryGroup = mergeAdminUsageGroups(summaryGroup, row.group)
    const reportObs = observations.summary
    const groupedObs = observations.providers.size ? [...observations.providers.values()].reduce(mergeAdminUsageGroups, emptyLegacy()) : emptyLegacy()
    const reconciliationGroups = Math.max(observations.providers.size, Math.ceil(observations.scannedRows / ADMIN_USAGE_OBSERVATION_PAGE_SIZE))
    if (groupedObs.usage.calls !== reportObs.usage.calls || !sameMetric(groupedObs.usage.inputTokens, reportObs.usage.inputTokens, reportObs.usage.calls, reconciliationGroups) ||
      !sameMetric(groupedObs.usage.outputTokens, reportObs.usage.outputTokens, reportObs.usage.calls, reconciliationGroups) || !sameMetric(groupedObs.usage.totalTokens, reportObs.usage.totalTokens, reportObs.usage.calls, reconciliationGroups) ||
      !sameMetric(groupedObs.usage.cost, reportObs.usage.cost, reportObs.usage.calls, reconciliationGroups, true)) throw new Error('Admin usage group reconciliation failed')
    const allDayRows = new Map(dayRows.map(row => [adminUsageDayKey(row.day), row]))
    for (const key of observations.days.keys()) {
      if (!allDayRows.has(key)) allDayRows.set(key, { ...zeroLegacy(), day: new Date(`${key}T00:00:00.000Z`) })
    }
    const trend = [...allDayRows.entries()].map(([key, row]) => {
      const group = makeGroup(row, observations.days.get(key))
      return { day: row.day, category: 'ai' as const, calls: group.usage.calls, errors: group.errors,
        units: metricKnownValue(group.usage.totalTokens), cost: metricKnownValue(group.usage.cost),
        accounting: { totalTokens: group.usage.totalTokens, cost: group.usage.cost } }
    })
    const allUserRows = new Map(userRows.map(row => [row.userId, row]))
    for (const key of observations.users.keys()) if (!allUserRows.has(key)) allUserRows.set(key, { ...zeroLegacy(), userId: key })
    const users = [...allUserRows.values()].map(row => {
      const group = makeGroup(row, observations.users.get(row.userId))
      return { userId: row.userId, category: 'ai' as const, calls: group.usage.calls, jobs: 0 as const, tokens: metricKnownValue(group.usage.totalTokens), bytes: 0 as const,
        cost: metricKnownValue(group.usage.cost), errors: group.errors, avgLatency: group.usage.calls ? Math.round(group.latencyTotal / group.usage.calls) : 0,
        lastEventAt: group.lastEventAt, accounting: { totalTokens: group.usage.totalTokens, cost: group.usage.cost } }
    }).sort(recentFirst)
    const allDetailRows = new Map(detailRows.map(row => [adminUsageGroupKey(row.userId, row.provider, row.model, row.featureKey ?? '', row.runtime, row.credentialSource), row]))
    for (const key of observations.details.keys()) {
      if (allDetailRows.has(key)) continue
      let parts: unknown
      try { parts = JSON.parse(key) } catch { throw new Error('Admin usage detail key is invalid') }
      if (!Array.isArray(parts) || parts.length !== 6 || parts.some(part => typeof part !== 'string')) throw new Error('Admin usage detail key is invalid')
      const [userId, provider, model, featureKey, runtime, credentialSource] = parts as string[]
      allDetailRows.set(key, { ...zeroLegacy(), userId, provider, model, featureKey, runtime, credentialSource })
    }
    const userDetails = [...allDetailRows.entries()].map(([key, row]) => {
      const group = makeGroup(row, observations.details.get(key))
      return { userId: row.userId, category: 'ai' as const, calls: group.usage.calls, jobs: 0 as const, tokens: metricKnownValue(group.usage.totalTokens), bytes: 0 as const,
        cost: metricKnownValue(group.usage.cost), errors: group.errors, avgLatency: group.usage.calls ? Math.round(group.latencyTotal / group.usage.calls) : 0,
        lastEventAt: group.lastEventAt, accounting: { totalTokens: group.usage.totalTokens, cost: group.usage.cost },
        provider: row.provider, operationModel: row.model, featureKey: row.featureKey, runtime: row.runtime, credentialSource: row.credentialSource }
    }).sort(recentFirst)
    const quotaUsage = new Map<string, AdminAiQuotaUsage>()
    for (const quota of quotas.filter(q => q.category === 'ai')) {
      const bounds = quotaPeriodBounds(quota.period as QuotaPeriod, quota.resetDay, now)
      const [legacyRow] = await tx.$queryRaw<LegacyRow[]>`SELECT COUNT(*) FILTER (WHERE usage_observation_schema_version IS NULL AND usage_observation IS NULL)::bigint calls,
        0::bigint errors, 0::bigint AS "latencyTotal",
        COALESCE(SUM(input_tokens) FILTER (WHERE usage_observation_schema_version IS NULL AND usage_observation IS NULL),0)::bigint AS "inputTokens",
        COALESCE(SUM(output_tokens) FILTER (WHERE usage_observation_schema_version IS NULL AND usage_observation IS NULL),0)::bigint AS "outputTokens",
        COALESCE(SUM(estimated_cost_usd) FILTER (WHERE usage_observation_schema_version IS NULL AND usage_observation IS NULL),0)::double precision cost,
        NULL::timestamptz AS "lastEventAt",
        COUNT(*) FILTER (WHERE usage_observation_schema_version IS NULL AND usage_observation IS NULL AND (input_tokens IS NULL OR input_tokens < 0))::bigint AS "invalidInputRows",
        COUNT(*) FILTER (WHERE usage_observation_schema_version IS NULL AND usage_observation IS NULL AND (output_tokens IS NULL OR output_tokens < 0))::bigint AS "invalidOutputRows",
        COUNT(*) FILTER (WHERE usage_observation_schema_version IS NULL AND usage_observation IS NULL AND (estimated_cost_usd IS NULL OR estimated_cost_usd < 0 OR estimated_cost_usd::text IN ('NaN','Infinity','-Infinity')))::bigint AS "invalidCostRows",
        COUNT(*) FILTER (WHERE usage_observation_schema_version IS NULL AND usage_observation IS NULL AND (latency_ms IS NULL OR latency_ms < 0))::bigint AS "invalidLatencyRows"
        FROM ai_usage_events WHERE provider = ${quota.provider} AND credential_source = 'platform' AND status IN ('success','error')
          AND created_at >= ${bounds.start} AND created_at < ${bounds.end}`
      const group = mergeAdminUsageGroups(makeGroup(legacyRow ?? zeroLegacy()), observations.quotas.get(quota.id))
      const accounting = metricFromGroup(group, quota.metric)
      const used = metricKnownValue(accounting)
      quotaUsage.set(quota.id, { calls: group.usage.calls, used, remaining: used === null ? null : Math.max(0, quota.limit - used),
        percent: used === null ? null : quota.limit ? Number((used / quota.limit * 100).toFixed(1)) : 0,
        periodStart: bounds.start, periodEnd: bounds.end, accounting })
    }
    const hasUnknown = [summaryGroup.usage.inputTokens, summaryGroup.usage.outputTokens, summaryGroup.usage.totalTokens, summaryGroup.usage.cost,
      ...[...quotaUsage.values()].map(q => q.accounting)].some(metric => metric.unknownCount > 0)
    return { providers: providers.map(({ group: _group, ...row }) => row), trend, users, userDetails, quotas, quotaUsage,
      summary: { calls: summaryGroup.usage.calls, tokens: metricKnownValue(summaryGroup.usage.totalTokens), costUsd: metricKnownValue(summaryGroup.usage.cost),
        errors: summaryGroup.errors, errorRate: summaryGroup.usage.calls ? Number((summaryGroup.errors / summaryGroup.usage.calls * 100).toFixed(1)) : 0,
        accounting: adminUsageAccounting(summaryGroup) }, hasUnknown }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 2_000, timeout: 15_000 })
}
