import { describe, expect, it } from 'vitest'
import { parseAdminApiUsagePayload } from './admin-api-usage-contract'

type Dict = Record<string, unknown>
const dict = (value: unknown) => value as Dict

function common(): Dict {
  return { generatedAt: '2026-12-06T12:00:00.000Z', days: 30, provider: null, selectedUserId: null,
    catalog: { job: [], ai: [], external: [] }, job: { summary: { calls: 0, jobs: 0, errors: 0, errorRate: 0 }, providers: [] },
    ai: { summary: { calls: 0, tokens: 0, costUsd: 0, errors: 0, errorRate: 0 }, providers: [] },
    external: { summary: { calls: 0, errors: 0, errorRate: 0, dataBytes: 0, costUsd: 0, currency: null, costKnown: true }, providers: [] },
    users: [], userDetails: [], quotas: [], trend: [], optimization: { cacheHits: 0, singleflightHits: 0, providerSkips: 0,
      shadowJobs: 0, shadowNetNewJobs: 0, shadowValidApplyUrls: 0, shadowCompleteDescriptions: 0 } }
}

function partialV1() {
  const payload = common()
  payload.accounting = { schemaVersion: 'usage-observation.v1' }
  const ai = dict(payload.ai)
  ai.summary = { calls: 2, tokens: null, costUsd: null, errors: 0, errorRate: 0,
    accounting: { inputTokens: { knownTotal: 5, unknownCount: 1 }, outputTokens: { knownTotal: 0, unknownCount: 1 },
      totalTokens: { knownTotal: 5, unknownCount: 1 }, cost: { knownTotal: 0.05, unknownCount: 1 } } }
  ai.providers = [{ provider: 'model-a', model: 'model-a-v1', credentialSource: 'platform', calls: 2, inputTokens: null,
    outputTokens: null, cost: null, errors: 0, avgLatency: 5, lastEventAt: '2026-12-06T11:00:00.000Z',
    accounting: { inputTokens: { knownTotal: 5, unknownCount: 1 }, outputTokens: { knownTotal: 0, unknownCount: 1 },
      totalTokens: { knownTotal: 5, unknownCount: 1 }, cost: { knownTotal: 0.05, unknownCount: 1 } } }]
  payload.trend = [{ day: '2026-12-06T00:00:00.000Z', category: 'ai', calls: 2, errors: 0, units: null, cost: null,
    accounting: { totalTokens: { knownTotal: 5, unknownCount: 1 }, cost: { knownTotal: 0.05, unknownCount: 1 } } }]
  payload.quotas = [{ id: 'ai-cost', category: 'ai', provider: 'model-a', operation: '*', metric: 'cost_usd', planName: 'Platform',
    period: 'month', limit: 10, resetDay: 1, version: 1, calls: 2, used: null, remaining: null, percent: null,
    periodStart: '2026-12-01T00:00:00.000Z', periodEnd: '2027-01-01T00:00:00.000Z', accounting: { knownTotal: 0.05, unknownCount: 1 } }]
  return payload
}

describe('admin API usage accounting protocol', () => {
  it('keeps a legacy known zero distinct and accepted', () => {
    const parsed = parseAdminApiUsagePayload(common())
    expect(parsed?.accountingVersion).toBe('legacy')
    expect(parsed?.ai.summary.accounting.totalTokens).toEqual({ knownTotal: 0, unknownCount: 0 })
  })

  it('accepts explicit partial dimensions and null quota headroom', () => {
    const parsed = parseAdminApiUsagePayload(partialV1())
    expect(parsed?.accountingVersion).toBe('usage-observation.v1')
    expect(parsed?.ai.summary.accounting.totalTokens).toEqual({ knownTotal: 5, unknownCount: 1 })
    expect(parsed?.quotas[0]).toMatchObject({ used: null, remaining: null, percent: null, accounting: { knownTotal: 0.05, unknownCount: 1 } })
  })

  it('rejects unknown values represented as numeric zero or malformed accounting', () => {
    const numericFallback = partialV1()
    dict(dict(numericFallback.ai).summary).tokens = 0
    expect(parseAdminApiUsagePayload(numericFallback)).toBeNull()
    const malformed = partialV1()
    dict(dict(dict(malformed.ai).summary).accounting).cost = { knownTotal: 0.05, unknownCount: 1, reason: 'not-allowed' }
    expect(parseAdminApiUsagePayload(malformed)).toBeNull()
  })

  it('rejects unknown quota remaining values and unsupported or mixed versions', () => {
    const guessedQuota = partialV1()
    const guessedQuotaRows = Array.isArray(guessedQuota.quotas) ? guessedQuota.quotas : []
    dict(guessedQuotaRows[0]).remaining = 9.95
    expect(parseAdminApiUsagePayload(guessedQuota)).toBeNull()
    const unknownVersion = partialV1()
    dict(unknownVersion.accounting).schemaVersion = 'usage-observation.v2'
    expect(parseAdminApiUsagePayload(unknownVersion)).toBeNull()
    const mixed = partialV1()
    const mixedProviders = dict(mixed.ai).providers as unknown[]
    delete dict(mixedProviders[0]).accounting
    expect(parseAdminApiUsagePayload(mixed)).toBeNull()
  })

  it('rejects v1 accounting fields mixed into a legacy envelope', () => {
    const mixed = common()
    const ai = dict(mixed.ai)
    ai.providers = [{ provider: 'model-a', model: 'model-a-v1', credentialSource: 'platform', calls: 0, inputTokens: 0,
      outputTokens: 0, cost: 0, errors: 0, avgLatency: 0, lastEventAt: null, accounting: emptyV1Accounting() }]
    expect(parseAdminApiUsagePayload(mixed)).toBeNull()
  })

  it('rejects provider-to-summary aggregation drift', () => {
    const mismatched = partialV1()
    const ai = dict(mismatched.ai), providers = ai.providers as unknown[]
    const accounting = dict(dict(providers[0]).accounting)
    dict(accounting.totalTokens).knownTotal = 6
    expect(parseAdminApiUsagePayload(mismatched)).toBeNull()
  })

  it('rejects per-scope unknown counts above calls across trend, users, details, and quota', () => {
    const trend = partialV1()
    const trendRow = (trend.trend as unknown[])[0]
    dict(dict(trendRow).accounting).cost = { knownTotal: 0.05, unknownCount: 3 }
    expect(parseAdminApiUsagePayload(trend)).toBeNull()

    const user = partialV1()
    user.users = [{ userId: 'owner', category: 'ai', calls: 1, jobs: 0, tokens: null, bytes: 0, cost: null, errors: 0, avgLatency: 1, lastEventAt: null,
      accounting: { totalTokens: { knownTotal: 5, unknownCount: 1 }, cost: { knownTotal: 0.05, unknownCount: 2 } } }]
    expect(parseAdminApiUsagePayload(user)).toBeNull()

    const detail = partialV1()
    detail.userDetails = [{ userId: 'owner', category: 'ai', calls: 1, jobs: 0, tokens: null, bytes: 0, cost: null, errors: 0, avgLatency: 1, lastEventAt: null,
      accounting: { totalTokens: { knownTotal: 5, unknownCount: 1 }, cost: { knownTotal: 0.05, unknownCount: 2 } },
      provider: 'model-a', operationModel: 'model-a-v1', featureKey: null, runtime: 'web', credentialSource: 'platform' }]
    expect(parseAdminApiUsagePayload(detail)).toBeNull()

    const quota = partialV1()
    dict((quota.quotas as unknown[])[0]).calls = 0
    expect(parseAdminApiUsagePayload(quota)).toBeNull()
  })

  it('accepts one call with one unknown on each of two days and rejects two unknowns in a one-call day', () => {
    const payload = common()
    payload.accounting = { schemaVersion: 'usage-observation.v1' }
    dict(payload.ai).summary = { calls: 2, tokens: 0, costUsd: null, errors: 0, errorRate: 0,
      accounting: { inputTokens: { knownTotal: 0, unknownCount: 0 }, outputTokens: { knownTotal: 0, unknownCount: 0 },
        totalTokens: { knownTotal: 0, unknownCount: 0 }, cost: { knownTotal: 0, unknownCount: 2 } } }
    dict(payload.ai).providers = [{ provider: 'model-a', model: 'model-a-v1', credentialSource: 'platform', calls: 2,
      inputTokens: 0, outputTokens: 0, cost: null, errors: 0, avgLatency: 1, lastEventAt: null,
      accounting: { inputTokens: { knownTotal: 0, unknownCount: 0 }, outputTokens: { knownTotal: 0, unknownCount: 0 },
        totalTokens: { knownTotal: 0, unknownCount: 0 }, cost: { knownTotal: 0, unknownCount: 2 } } }]
    payload.trend = [
      { day: '2026-12-05T00:00:00.000Z', category: 'ai', calls: 1, errors: 0, units: 0, cost: null,
        accounting: { totalTokens: { knownTotal: 0, unknownCount: 0 }, cost: { knownTotal: 0, unknownCount: 1 } } },
      { day: '2026-12-06T00:00:00.000Z', category: 'ai', calls: 1, errors: 0, units: 0, cost: null,
        accounting: { totalTokens: { knownTotal: 0, unknownCount: 0 }, cost: { knownTotal: 0, unknownCount: 1 } } },
    ]
    expect(parseAdminApiUsagePayload(payload)).not.toBeNull()
    dict(dict((payload.trend as unknown[])[0]).accounting).cost = { knownTotal: 0, unknownCount: 2 }
    expect(parseAdminApiUsagePayload(payload)).toBeNull()
  })

  it('accepts bounded dual-path provider sums and exact huge totals while rejecting large drift', () => {
    const calls = 100_000, callsPerProvider = calls / 2, costPerCall = 0.000001
    let summaryCost = 0
    const providerCosts = [0, 0]
    for (let index = 0; index < calls; index++) {
      summaryCost += costPerCall
      providerCosts[index < callsPerProvider ? 0 : 1] += costPerCall
    }
    const smallGroups = knownCostPayload(summaryCost, calls)
    const providerRows = providerCosts.map((cost, index) => ({ provider: `provider-${index}`, model: 'small', credentialSource: 'platform',
      calls: callsPerProvider, inputTokens: 0, outputTokens: 0, cost, errors: 0, avgLatency: 0, lastEventAt: null,
      accounting: emptyV1AccountingWithCost(cost) }))
    expect(providerRows.map(row => row.calls)).toEqual([50_000, 50_000])
    expect(providerCosts[0] + providerCosts[1]).not.toBe(summaryCost)
    dict(smallGroups.ai).providers = providerRows
    expect(parseAdminApiUsagePayload(smallGroups)).not.toBeNull()

    expect(parseAdminApiUsagePayload(knownCostPayload(1e300, 1))).not.toBeNull()
    const inconsistent = knownCostPayload(1e12, 1)
    const provider = dict((dict(inconsistent.ai).providers as unknown[])[0])
    provider.cost = 1e12 + 0.001
    dict(provider.accounting).cost = { knownTotal: 1e12 + 0.001, unknownCount: 0 }
    expect(parseAdminApiUsagePayload(inconsistent)).toBeNull()
  })
  it('accepts 20,000-row provider and summary sums under the capped absolute tolerance', () => {
    const calls = 20_000, providerCosts = [0, 0]
    let summaryCost = 0
    for (let index = 0; index < calls; index++) {
      const cost = index % 2 === 0 ? 10.01 : 25.01
      summaryCost += cost
      providerCosts[index % 2] += cost
    }
    const payload = knownCostPayload(summaryCost, calls)
    dict(payload.ai).providers = providerCosts.map((cost, index) => ({ provider: 'provider-' + index, model: 'synthetic', credentialSource: 'platform',
      calls: calls / 2, inputTokens: 0, outputTokens: 0, cost, errors: 0, avgLatency: 1, lastEventAt: null,
      accounting: emptyV1AccountingWithCost(cost) }))
    const drift = Math.abs(providerCosts[0] + providerCosts[1] - summaryCost)
    expect(drift).toBeGreaterThan(0)
    expect(drift).toBeLessThanOrEqual(0.000001)
    expect(parseAdminApiUsagePayload(payload)).not.toBeNull()

    const overCap = JSON.parse(JSON.stringify(payload)) as Dict
    const summary = dict(dict(overCap.ai).summary)
    const costMetric = dict(dict(summary.accounting).cost)
    const inconsistentCost = Number(costMetric.knownTotal) + 0.0000011
    costMetric.knownTotal = inconsistentCost
    summary.costUsd = inconsistentCost
    expect(parseAdminApiUsagePayload(overCap)).toBeNull()
  })
})

function emptyV1Accounting() {
  return { inputTokens: { knownTotal: 0, unknownCount: 0 }, outputTokens: { knownTotal: 0, unknownCount: 0 },
    totalTokens: { knownTotal: 0, unknownCount: 0 }, cost: { knownTotal: 0, unknownCount: 0 } }
}

function emptyV1AccountingWithCost(cost: number) {
  return { inputTokens: { knownTotal: 0, unknownCount: 0 }, outputTokens: { knownTotal: 0, unknownCount: 0 },
    totalTokens: { knownTotal: 0, unknownCount: 0 }, cost: { knownTotal: cost, unknownCount: 0 } }
}

function knownCostPayload(cost: number, calls: number): Dict {
  const payload = common()
  payload.accounting = { schemaVersion: 'usage-observation.v1' }
  const accounting = emptyV1AccountingWithCost(cost)
  dict(payload.ai).summary = { calls, tokens: 0, costUsd: cost, errors: 0, errorRate: 0, accounting }
  dict(payload.ai).providers = [{ provider: 'model-a', model: 'model-a-v1', credentialSource: 'platform', calls,
    inputTokens: 0, outputTokens: 0, cost, errors: 0, avgLatency: 0, lastEventAt: null, accounting }]
  payload.trend = [{ day: '2026-12-06T00:00:00.000Z', category: 'ai', calls, errors: 0, units: 0, cost,
    accounting: { totalTokens: { knownTotal: 0, unknownCount: 0 }, cost: { knownTotal: cost, unknownCount: 0 } } }]
  return payload
}
