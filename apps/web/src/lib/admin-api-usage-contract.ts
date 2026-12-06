export type UsageMetricTotal = { knownTotal: number; unknownCount: number }
export type AiAccounting = { inputTokens: UsageMetricTotal; outputTokens: UsageMetricTotal; totalTokens: UsageMetricTotal; cost: UsageMetricTotal }
export type SimpleAiAccounting = { totalTokens: UsageMetricTotal; cost: UsageMetricTotal }
export type AdminApiUsagePayload = {
  accountingVersion: 'legacy' | 'usage-observation.v1'
  generatedAt: string; days: number; provider: string | null; selectedUserId: string | null
  catalog: { job: ProviderOption[]; ai: ProviderOption[]; external: ProviderOption[] }
  job: { summary: Summary; providers: JobProvider[] }
  ai: { summary: Summary & { tokens: number | null; costUsd: number | null; accounting: AiAccounting }; providers: AiProvider[] }
  external: { summary: Summary & { dataBytes: number; costUsd: number; currency: string | null; costKnown: boolean }; providers: ExternalProvider[] }
  users: UserSummary[]; userDetails: UserDetail[]; quotas: Quota[]; trend: TrendRow[]
  optimization?: { cacheHits: number; singleflightHits: number; providerSkips: number; shadowJobs: number; shadowNetNewJobs: number; shadowValidApplyUrls: number; shadowCompleteDescriptions: number }
}
export type Summary = { calls: number; errors: number; errorRate: number; jobs?: number }
export type ProviderOption = { key: string; label: string }
export type JobProvider = { key: string; label: string; access: string; maxJobsPerResponse?: number; fullJobData?: boolean; calls: number; jobs: number; errors: number; avgLatency: number; lastEventAt: string | null; operations: Array<{ operation: string; credentialSource: string; calls: number; jobs: number; errors: number }> }
export type AiProvider = { provider: string; model: string; credentialSource: string; calls: number; inputTokens: number | null; outputTokens: number | null; cost: number | null; errors: number; avgLatency: number; lastEventAt: string | null; accounting: AiAccounting }
export type UserSummary = { userId: string; category: 'job' | 'ai' | 'external'; calls: number; jobs: number; tokens: number | null; bytes: number; cost: number | null; errors: number; avgLatency: number; lastEventAt: string | null; accounting?: SimpleAiAccounting }
export type UserDetail = UserSummary & { provider: string; operationModel: string; featureKey: string | null; runtime: string; credentialSource: string }
export type ExternalMetric = { name: string; value: number; unit: 'requests' | 'cu_seconds' | 'bytes' | 'branch_months'; estimatedCostUsd: number | null }
export type ExternalProvider = { key: string; label: string; category: string; access: string; billing: string; telemetry: string; calls: number; inputBytes: number; outputBytes: number; cost: number; costKnown?: boolean; currency: string | null; errors: number; avgLatency: number; lastEventAt: string | null; source: string; period: string | null; sampledAt: string | null; alertThresholdUsd: number | null; maxBudgetUsd: number | null; alertTriggered: boolean; metrics?: ExternalMetric[]; operations: Array<{ operation: string; credentialSource: string; calls: number; inputBytes: number; outputBytes: number; cost: number; errors: number }> }
export type Quota = { id: string; category: string; provider: string; operation: string; metric: string; planName: string; period: string; limit: number; resetDay: number; version: number; used: number | null; remaining: number | null; percent: number | null; periodStart: string; periodEnd: string; calls?: number; accounting?: UsageMetricTotal }
export type TrendRow = { day: string; category: string; calls: number; errors: number; units: number | null; cost: number | null; accounting?: SimpleAiAccounting }

type Dict = Record<string, unknown>
const isDict = (value: unknown): value is Dict => !!value && typeof value === 'object' && !Array.isArray(value)
const isText = (value: unknown): value is string => typeof value === 'string'
const isNullableText = (value: unknown): value is string | null => value === null || isText(value)
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const isCount = (value: unknown): value is number => isFiniteNumber(value) && Number.isSafeInteger(value) && value >= 0
const MAX_FLOAT_AGGREGATION_TOLERANCE = 0.000001
function aggregateCostMatches(a: number, b: number, calls: number, groups: number): boolean {
  if (![a, b].every(value => Number.isFinite(value) && value >= 0) || !isCount(calls) || !isCount(groups)) return false
  if (a === b) return true; const operations = calls + groups + 2, product = operations * (Number.EPSILON / 2)
  if (!Number.isSafeInteger(operations) || !Number.isFinite(product) || product < 0 || product >= 1) return false
  const gamma = product / (1 - product), bound = 2 * gamma * Math.max(a, b)
  return Number.isFinite(bound) && bound <= MAX_FLOAT_AGGREGATION_TOLERANCE && Math.abs(a - b) <= bound
}

function parseMetric(value: unknown): UsageMetricTotal | null {
  if (!isDict(value) || !isFiniteNumber(value.knownTotal) || value.knownTotal < 0 || !isCount(value.unknownCount) || Object.keys(value).sort().join(',') !== 'knownTotal,unknownCount') return null
  return { knownTotal: value.knownTotal, unknownCount: value.unknownCount }
}

function parseAiAccounting(value: unknown): AiAccounting | null {
  if (!isDict(value) || Object.keys(value).sort().join(',') !== 'cost,inputTokens,outputTokens,totalTokens') return null
  const inputTokens = parseMetric(value.inputTokens), outputTokens = parseMetric(value.outputTokens)
  const totalTokens = parseMetric(value.totalTokens), cost = parseMetric(value.cost)
  if (!inputTokens || !outputTokens || !totalTokens || !cost) return null
  return [inputTokens, outputTokens, totalTokens].every(metric => Number.isSafeInteger(metric.knownTotal)) ? { inputTokens, outputTokens, totalTokens, cost } : null
}

function parseSimpleAccounting(value: unknown): SimpleAiAccounting | null {
  if (!isDict(value) || Object.keys(value).sort().join(',') !== 'cost,totalTokens') return null
  const totalTokens = parseMetric(value.totalTokens), cost = parseMetric(value.cost)
  return totalTokens && Number.isSafeInteger(totalTokens.knownTotal) && cost ? { totalTokens, cost } : null
}

const metricNumberMatches = (value: unknown, metric: UsageMetricTotal): boolean => metric.unknownCount ? value === null : isFiniteNumber(value) && value === metric.knownTotal

const validSummary = (value: unknown): value is Summary & Dict => isDict(value) && isCount(value.calls) && isCount(value.errors) && isFiniteNumber(value.errorRate) && value.errorRate >= 0 && value.errorRate <= 100

const validProvider = (row: unknown): row is AiProvider =>
  isDict(row) && isText(row.provider) && isText(row.model) && isText(row.credentialSource) && isCount(row.calls) &&
    (row.inputTokens === null || isCount(row.inputTokens)) && (row.outputTokens === null || isCount(row.outputTokens)) &&
    (row.cost === null || (isFiniteNumber(row.cost) && row.cost >= 0)) && isCount(row.errors) && row.errors <= row.calls && isFiniteNumber(row.avgLatency) && isNullableText(row.lastEventAt)

function validateV1(payload: Dict): AdminApiUsagePayload | null {
  const accounting = payload.accounting
  if (!isDict(accounting) || Object.keys(accounting).sort().join(',') !== 'schemaVersion' || accounting.schemaVersion !== 'usage-observation.v1') return null
  const ai = payload.ai, aiSummary = isDict(ai) ? ai.summary : null, providers = isDict(ai) ? ai.providers : null
  if (!validSummary(aiSummary) || !Array.isArray(providers) || !providers.every(validProvider)) return null
  const summaryAccounting = parseAiAccounting(aiSummary.accounting)
  if (!summaryAccounting || aiSummary.errors > aiSummary.calls || !metricNumberMatches(aiSummary.tokens, summaryAccounting.totalTokens) || !metricNumberMatches(aiSummary.costUsd, summaryAccounting.cost)) return null
  const summaryMetrics = [summaryAccounting.inputTokens, summaryAccounting.outputTokens, summaryAccounting.totalTokens, summaryAccounting.cost]
  if (summaryMetrics.some(metric => metric.unknownCount > aiSummary.calls) || (aiSummary.calls === 0 && summaryMetrics.some(metric => metric.knownTotal !== 0 || metric.unknownCount !== 0)) ||
    (summaryAccounting.totalTokens.unknownCount === 0 && (summaryAccounting.inputTokens.unknownCount > 0 || summaryAccounting.outputTokens.unknownCount > 0))) return null
  const providerAccounting = providers.map(row => parseAiAccounting(row.accounting))
  if (providerAccounting.some(row => !row)) return null
  const parsedProviders = providers.map((row, index) => ({ ...row, accounting: providerAccounting[index]! }))
  for (let index = 0; index < providers.length; index++) {
    const row = providers[index], metrics = providerAccounting[index]!
    const unknownCounts = [metrics.inputTokens, metrics.outputTokens, metrics.totalTokens, metrics.cost].map(metric => metric.unknownCount)
    if (!metricNumberMatches(row.inputTokens, metrics.inputTokens) || !metricNumberMatches(row.outputTokens, metrics.outputTokens) || !metricNumberMatches(row.cost, metrics.cost) ||
      unknownCounts.some(count => count > row.calls) || (metrics.totalTokens.unknownCount === 0 && (metrics.inputTokens.unknownCount > 0 || metrics.outputTokens.unknownCount > 0)) ||
      (metrics.inputTokens.unknownCount === 0 && metrics.outputTokens.unknownCount === 0 && (metrics.totalTokens.unknownCount !== 0 || metrics.totalTokens.knownTotal !== metrics.inputTokens.knownTotal + metrics.outputTokens.knownTotal))) return null
  }
  const sum = (pick: (row: AiAccounting) => UsageMetricTotal): UsageMetricTotal => providerAccounting.reduce((total, row) => ({ knownTotal: total.knownTotal + pick(row!).knownTotal, unknownCount: total.unknownCount + pick(row!).unknownCount }), { knownTotal: 0, unknownCount: 0 })
  for (const dimension of ['inputTokens', 'outputTokens', 'totalTokens', 'cost'] as const) {
    const aggregate = sum(row => row[dimension]), expected = summaryAccounting[dimension]
    if (!isCount(aggregate.unknownCount) || !isFiniteNumber(aggregate.knownTotal) ||
      aggregate.unknownCount !== expected.unknownCount || (dimension === 'cost'
        ? !aggregateCostMatches(aggregate.knownTotal, expected.knownTotal, aiSummary.calls, providers.length)
        : aggregate.knownTotal !== expected.knownTotal)) return null
  }
  if (providers.reduce((total, row) => total + row.calls, 0) !== aiSummary.calls || providers.reduce((total, row) => total + row.errors, 0) !== aiSummary.errors ||
    aiSummary.errorRate !== (aiSummary.calls ? Number((aiSummary.errors / aiSummary.calls * 100).toFixed(1)) : 0)) return null

  if (!Array.isArray(payload.trend) || !Array.isArray(payload.users) || !Array.isArray(payload.userDetails) || !Array.isArray(payload.quotas)) return null
  const trend = payload.trend.map(row => {
    if (!isDict(row) || !isText(row.category) || row.category !== 'ai') return row
    const metrics = parseSimpleAccounting(row.accounting)
    return metrics && isCount(row.calls) && isCount(row.errors) && row.errors <= row.calls && metrics.totalTokens.unknownCount <= row.calls && metrics.cost.unknownCount <= row.calls &&
      (row.calls > 0 || (metrics.totalTokens.knownTotal === 0 && metrics.cost.knownTotal === 0 && metrics.totalTokens.unknownCount === 0 && metrics.cost.unknownCount === 0)) &&
      metricNumberMatches(row.units, metrics.totalTokens) && metricNumberMatches(row.cost, metrics.cost) ? { ...row, accounting: metrics } : null
  })
  if (trend.some(row => row === null)) return null
  const aiTrend = trend.filter((row): row is Dict => isDict(row) && row.category === 'ai')
  for (const [dimension, field] of [['totalTokens', 'units'], ['cost', 'cost']] as const) {
    const entries = aiTrend.map(row => row.accounting as SimpleAiAccounting)
    const metric = entries.reduce((total, row) => ({ knownTotal: total.knownTotal + row[dimension].knownTotal, unknownCount: total.unknownCount + row[dimension].unknownCount }), { knownTotal: 0, unknownCount: 0 })
    if (!isCount(metric.unknownCount) || !isFiniteNumber(metric.knownTotal) || metric.unknownCount !== summaryAccounting[dimension].unknownCount ||
      (dimension === 'cost' ? !aggregateCostMatches(metric.knownTotal, summaryAccounting[dimension].knownTotal, aiSummary.calls, aiTrend.length)
        : metric.knownTotal !== summaryAccounting[dimension].knownTotal)) return null
    if (field === 'units' && (aiTrend.reduce((total, row) => total + Number(row.calls), 0) !== aiSummary.calls || aiTrend.reduce((total, row) => total + Number(row.errors), 0) !== aiSummary.errors)) return null
  }
  const users = payload.users.map(row => parseUserRow(row, true))
  const userDetails = payload.userDetails.map(row => parseUserDetail(row, true))
  if (users.some(row => !row) || userDetails.some(row => !row)) return null
  const quotas = payload.quotas.map(row => parseQuota(row, true))
  if (quotas.some(row => !row)) return null
  return normalizeCommon(payload, { aiSummary: { ...aiSummary, accounting: summaryAccounting }, providers: parsedProviders, trend, users, userDetails, quotas, version: 'usage-observation.v1' })
}

function parseUserRow(value: unknown, v1: boolean): UserSummary | null {
  if (!isDict(value) || !isText(value.userId) || !['job', 'ai', 'external'].includes(String(value.category)) || !isCount(value.calls) ||
    !isCount(value.jobs) || !(value.tokens === null || isCount(value.tokens)) || !isCount(value.bytes) ||
    !(value.cost === null || (isFiniteNumber(value.cost) && value.cost >= 0)) || !isCount(value.errors) || value.errors > value.calls || !isFiniteNumber(value.avgLatency) || !isNullableText(value.lastEventAt)) return null
  let accounting: SimpleAiAccounting | undefined
  if (value.category === 'ai') {
    if (v1) {
      accounting = parseSimpleAccounting(value.accounting) ?? undefined
      if (!accounting || accounting.totalTokens.unknownCount > value.calls || accounting.cost.unknownCount > value.calls ||
        !metricNumberMatches(value.tokens, accounting.totalTokens) || !metricNumberMatches(value.cost, accounting.cost)) return null
    } else {
      if (value.accounting !== undefined || !isCount(value.tokens) || !isFiniteNumber(value.cost)) return null
      accounting = { totalTokens: { knownTotal: value.tokens, unknownCount: 0 }, cost: { knownTotal: value.cost, unknownCount: 0 } }
    }
  } else if (value.accounting !== undefined || !isCount(value.tokens) || !isFiniteNumber(value.cost)) return null
  return { ...value, accounting } as UserSummary
}

function parseUserDetail(value: unknown, v1: boolean): UserDetail | null {
  const row = parseUserRow(value, v1)
  if (!row || !isDict(value) || !isText(value.provider) || !isText(value.operationModel) ||
    !(value.featureKey === null || isText(value.featureKey)) || !isText(value.runtime) || !isText(value.credentialSource)) return null
  return { ...row, provider: value.provider, operationModel: value.operationModel, featureKey: value.featureKey, runtime: value.runtime, credentialSource: value.credentialSource }
}

function parseQuota(value: unknown, v1: boolean): Quota | null {
  if (!isDict(value) || !isText(value.id) || !isText(value.category) || !isText(value.provider) || !isText(value.operation) || !isText(value.metric) ||
    !isText(value.planName) || !isText(value.period) || !isFiniteNumber(value.limit) || value.limit < 0 || !isCount(value.resetDay) || !isCount(value.version) ||
    !(value.used === null || (isFiniteNumber(value.used) && value.used >= 0)) || !(value.remaining === null || (isFiniteNumber(value.remaining) && value.remaining >= 0)) ||
    !(value.percent === null || (isFiniteNumber(value.percent) && value.percent >= 0)) || !isText(value.periodStart) || !isText(value.periodEnd)) return null
  let accounting: UsageMetricTotal | undefined
  if (value.category === 'ai') {
    if (v1) {
      accounting = parseMetric(value.accounting) ?? undefined
      if (!isCount(value.calls) || !accounting || accounting.unknownCount > value.calls || (value.calls === 0 && accounting.knownTotal !== 0)) return null
      if (accounting.unknownCount > 0) {
        if (!accounting || value.used !== null || value.remaining !== null || value.percent !== null) return null
      } else if (value.used !== accounting.knownTotal || value.remaining === null || value.percent === null ||
        value.remaining !== Math.max(0, value.limit - value.used) || value.percent !== (value.limit ? Number((value.used / value.limit * 100).toFixed(1)) : 0)) return null
    } else {
      if (value.calls !== undefined || value.accounting !== undefined || !isFiniteNumber(value.used) || !isFiniteNumber(value.remaining) || !isFiniteNumber(value.percent)) return null
      accounting = { knownTotal: value.used, unknownCount: 0 }
    }
  } else if (value.calls !== undefined || value.accounting !== undefined || !isFiniteNumber(value.used) || !isFiniteNumber(value.remaining) || !isFiniteNumber(value.percent)) return null
  return { ...value, accounting } as Quota
}

function normalizeCommon(payload: Dict, ai: { aiSummary: Dict; providers: unknown[]; trend: unknown[]; users: Array<UserSummary | null>; userDetails: Array<UserDetail | null>; quotas: Array<Quota | null>; version: AdminApiUsagePayload['accountingVersion'] }): AdminApiUsagePayload | null {
  const catalog = isDict(payload.catalog) ? payload.catalog : null
  const job = isDict(payload.job) ? payload.job : null
  const external = isDict(payload.external) ? payload.external : null
  if (!isText(payload.generatedAt) || !Number.isFinite(Date.parse(payload.generatedAt)) || !isCount(payload.days) || payload.days < 1 || payload.days > 365 ||
    !isNullableText(payload.provider) || !isNullableText(payload.selectedUserId) || !catalog || !Array.isArray(catalog.job) || !Array.isArray(catalog.ai) || !Array.isArray(catalog.external) ||
    !job || !validSummary(job.summary) || !Array.isArray(job.providers) || !job.providers.every(validJobProvider) || !external || !validSummary(external.summary)) return null
  if (![...catalog.job, ...catalog.ai, ...catalog.external].every(row => isDict(row) && isText(row.key) && isText(row.label))) return null
  const externalSummary = external.summary as Dict, externalRows = external.providers
  if (!Array.isArray(externalRows) || !isFiniteNumber(externalSummary.dataBytes) || !isFiniteNumber(externalSummary.costUsd) ||
    !isNullableText(externalSummary.currency) || typeof externalSummary.costKnown !== 'boolean' || !externalRows.every(validExternalProvider)) return null
  if (!Array.isArray(ai.providers) || !ai.providers.every(validProvider) || ai.users.some(row => row === null) || ai.userDetails.some(row => row === null) || ai.quotas.some(row => row === null)) return null
  const legacyView = ai.version === 'legacy'
  if (!Array.isArray(ai.trend) || !ai.trend.every(validTrendRow) || !isCount((payload.optimization as Dict | undefined)?.cacheHits ?? 0)) return null
  const result = { ...payload, ...(!legacyView ? { accounting: { schemaVersion: 'usage-observation.v1' } } : {}), accountingVersion: ai.version,
    ai: { summary: ai.aiSummary, providers: ai.providers }, trend: ai.trend, users: ai.users, userDetails: ai.userDetails, quotas: ai.quotas } as unknown as AdminApiUsagePayload
  return result
}

function validJobProvider(row: unknown): row is JobProvider {
  return isDict(row) && isText(row.key) && isText(row.label) && isText(row.access) && isCount(row.calls) && isCount(row.jobs) &&
    isCount(row.errors) && isFiniteNumber(row.avgLatency) && isNullableText(row.lastEventAt) && Array.isArray(row.operations) &&
    (row.maxJobsPerResponse === undefined || isCount(row.maxJobsPerResponse)) && (row.fullJobData === undefined || typeof row.fullJobData === 'boolean') &&
    row.operations.every(item => isDict(item) && isText(item.operation) && isText(item.credentialSource) && isCount(item.calls) && isCount(item.jobs) && isCount(item.errors))
}

function validExternalProvider(row: unknown): row is ExternalProvider {
  return isDict(row) && isText(row.key) && isText(row.label) && isText(row.category) && isText(row.access) && isText(row.billing) && isText(row.telemetry) &&
    isCount(row.calls) && isFiniteNumber(row.inputBytes) && isFiniteNumber(row.outputBytes) && isFiniteNumber(row.cost) && isNullableText(row.currency) &&
    isCount(row.errors) && isFiniteNumber(row.avgLatency) && isNullableText(row.lastEventAt) && isText(row.source) && isNullableText(row.period) &&
    isNullableText(row.sampledAt) && (row.alertThresholdUsd === null || isFiniteNumber(row.alertThresholdUsd)) &&
    (row.maxBudgetUsd === null || isFiniteNumber(row.maxBudgetUsd)) && typeof row.alertTriggered === 'boolean' && Array.isArray(row.operations) &&
    (row.metrics === undefined || (Array.isArray(row.metrics) && row.metrics.every(metric => isDict(metric) && isText(metric.name) && isFiniteNumber(metric.value) &&
      ['requests', 'cu_seconds', 'bytes', 'branch_months'].includes(String(metric.unit)) && (metric.estimatedCostUsd === null || isFiniteNumber(metric.estimatedCostUsd))))) &&
    row.operations.every(item => isDict(item) && isText(item.operation) && isText(item.credentialSource) && isCount(item.calls) && isFiniteNumber(item.inputBytes) &&
      isFiniteNumber(item.outputBytes) && isFiniteNumber(item.cost) && isCount(item.errors))
}

function validTrendRow(value: unknown): boolean {
  if (!isDict(value) || !isText(value.day) || !Number.isFinite(Date.parse(value.day)) || !isText(value.category) || !isCount(value.calls) || !isCount(value.errors) ||
    !(value.units === null || isFiniteNumber(value.units)) || !(value.cost === null || isFiniteNumber(value.cost))) return false
  return value.category === 'ai' ? parseSimpleAccounting(value.accounting) !== null : value.accounting === undefined
}

function parseLegacy(payload: Dict): AdminApiUsagePayload | null {
  const ai = payload.ai, summary = isDict(ai) ? ai.summary : null, providers = isDict(ai) ? ai.providers : null
  if (!validSummary(summary) || summary.accounting !== undefined || !isFiniteNumber(summary.tokens) || summary.tokens < 0 ||
    !isFiniteNumber(summary.costUsd) || summary.costUsd < 0 || !Array.isArray(providers)) return null
  const aiProviders = providers.map(row => {
    if (!validProvider(row) || row.accounting !== undefined || !isCount(row.inputTokens) || !isCount(row.outputTokens) || !isFiniteNumber(row.cost)) return null
    const accounting: AiAccounting = { inputTokens: { knownTotal: row.inputTokens, unknownCount: 0 }, outputTokens: { knownTotal: row.outputTokens, unknownCount: 0 },
      totalTokens: { knownTotal: row.inputTokens + row.outputTokens, unknownCount: 0 }, cost: { knownTotal: row.cost, unknownCount: 0 } }
    return { ...row, accounting }
  })
  if (aiProviders.some(row => !row)) return null
  const sumTokens = aiProviders.reduce((total, row) => total + row!.accounting.totalTokens.knownTotal, 0)
  if (sumTokens !== summary.tokens) return null
  const sumCost = aiProviders.reduce((total, row) => total + row!.accounting.cost.knownTotal, 0)
  if (Number(sumCost.toFixed(6)) !== summary.costUsd || summary.errorRate !== (summary.calls ? Number((summary.errors / summary.calls * 100).toFixed(1)) : 0)) return null
  const aiTrend = Array.isArray(payload.trend) ? payload.trend.map(row => {
    if (!isDict(row) || row.category !== 'ai') return row
    if (row.accounting !== undefined || !isCount(row.units) || !isFiniteNumber(row.cost) || row.cost < 0) return null
    return { ...row, accounting: { totalTokens: { knownTotal: row.units, unknownCount: 0 }, cost: { knownTotal: row.cost, unknownCount: 0 } } }
  }) : null
  if (!aiTrend || aiTrend.some(row => row === null)) return null
  const users = Array.isArray(payload.users) ? payload.users.map(row => parseUserRow(row, false)) : null
  const userDetails = Array.isArray(payload.userDetails) ? payload.userDetails.map(row => parseUserDetail(row, false)) : null
  const quotas = Array.isArray(payload.quotas) ? payload.quotas.map(row => parseQuota(row, false)) : null
  if (!users || !userDetails || !quotas || users.some(row => !row) || userDetails.some(row => !row) || quotas.some(row => !row)) return null
  return normalizeCommon(payload, { aiSummary: { ...summary, accounting: { inputTokens: aiProviders.reduce((a, r) => a + r!.accounting.inputTokens.knownTotal, 0), unknownCount: 0,
    outputTokens: aiProviders.reduce((a, r) => a + r!.accounting.outputTokens.knownTotal, 0), totalTokens: { knownTotal: summary.tokens, unknownCount: 0 }, cost: { knownTotal: summary.costUsd, unknownCount: 0 } } },
    providers: aiProviders as AiProvider[], trend: aiTrend, users, userDetails, quotas, version: 'legacy' })
}

export function parseAdminApiUsagePayload(value: unknown): AdminApiUsagePayload | null {
  if (!isDict(value)) return null
  return value.accounting === undefined ? parseLegacy(value) : validateV1(value)
}
