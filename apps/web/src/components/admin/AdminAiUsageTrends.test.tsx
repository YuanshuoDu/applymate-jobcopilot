import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AdminAiUsageTrendsContent, parseUsageAccountingResponse } from './AdminAiUsageTrends'

const usage = {
  days: 30,
  accountingVersion: 'usage-observation.v1' as const,
  summary: {
    calls: 3,
    errors: 1,
    errorRate: 33.3,
    costUsd: null,
    costObservation: { knownTotal: 0.015, unknownCount: 2 },
  },
  trend: [{
    day: '2026-11-12T00:00:00.000Z',
    calls: 3,
    errors: 1,
    cost: null,
    costObservation: { knownTotal: 0.015, unknownCount: 2 },
    avgLatency: 80,
  }],
  providers: [{
    provider: 'minimax',
    model: 'MiniMax-M3',
    calls: 3,
    errors: 1,
    cost: null,
    costObservation: { knownTotal: 0.015, unknownCount: 2 },
    avgLatency: 80,
  }],
}

function largeGroupedReport(providerDelta: number) {
  const trend = Array.from({ length: 100 }, (_, index) => {
    const day = new Date(Date.UTC(2026, 7, 6 + index)).toISOString()
    return { day, calls: 1_000, errors: 0, cost: 600, costObservation: { knownTotal: 600, unknownCount: 0 }, avgLatency: 80 }
  })
  const providerCost = 60_000 + providerDelta
  return {
    days: 100,
    accountingVersion: 'usage-observation.v1',
    summary: { calls: 100_000, errors: 0, errorRate: 0, costUsd: 60_000, costObservation: { knownTotal: 60_000, unknownCount: 0 } },
    trend,
    providers: [{ provider: 'one-provider', model: 'one-model', calls: 100_000, errors: 0,
      cost: providerCost, costObservation: { knownTotal: providerCost, unknownCount: 0 }, avgLatency: 80 }],
  }
}

describe('parseUsageAccountingResponse', () => {
  it('accepts a structurally complete partial response with an explicitly unknown zero subtotal', () => {
    const allUnknown = {
      ...usage,
      summary: { ...usage.summary, costUsd: null, costObservation: { knownTotal: 0, unknownCount: 2 } },
      trend: usage.trend.map(row => ({ ...row, cost: null, costObservation: { knownTotal: 0, unknownCount: 2 } })),
      providers: usage.providers.map(row => ({ ...row, cost: null, costObservation: { knownTotal: 0, unknownCount: 2 } })),
    }

    expect(parseUsageAccountingResponse(allUnknown)).toMatchObject({
      summary: { costUsd: null, costObservation: { knownTotal: 0, unknownCount: 2 } },
    })
  })

  it('accepts normal cross-group float addition within the bounded tolerance', () => {
    const rounded = {
      days: 30,
      accountingVersion: 'usage-observation.v1',
      summary: { calls: 3, errors: 1, errorRate: 33.3, costUsd: 0.3, costObservation: { knownTotal: 0.3, unknownCount: 0 } },
      trend: [{ day: usage.trend[0].day, calls: 3, errors: 1, cost: 0.3, costObservation: { knownTotal: 0.3, unknownCount: 0 }, avgLatency: 80 }],
      providers: [
        { provider: 'provider-a', model: 'model-a', calls: 2, errors: 1, cost: 0.1, costObservation: { knownTotal: 0.1, unknownCount: 0 }, avgLatency: 80 },
        { provider: 'provider-b', model: 'model-b', calls: 1, errors: 0, cost: 0.2, costObservation: { knownTotal: 0.2, unknownCount: 0 }, avgLatency: 80 },
      ],
    }

    expect(parseUsageAccountingResponse(rounded)).not.toBeNull()
    expect(parseUsageAccountingResponse({ ...rounded, providers: rounded.providers.map(row => ({ ...row, costObservation: { ...row.costObservation, knownTotal: row.provider === 'provider-a' ? 0.11 : 0.2 }, cost: row.provider === 'provider-a' ? 0.11 : 0.2 })) })).toBeNull()
  })

  it('uses the raw call count for a bounded 100k-term allowance, accepts exact huge sums, and fails closed above the cap', () => {
    let total = 0
    let providerA = 0
    let providerB = 0
    for (let index = 0; index < 100_000; index += 1) {
      total += 0.0001
      if (index < 50_000) providerA += 0.0001
      else providerB += 0.0001
    }
    const makeGroup = (provider: string, cost: number) => ({
      provider, model: 'model', calls: 50_000, errors: 0, cost,
      costObservation: { knownTotal: cost, unknownCount: 0 }, avgLatency: 80,
    })
    const manyTerms = {
      days: 30,
      accountingVersion: 'usage-observation.v1',
      summary: { calls: 100_000, errors: 0, errorRate: 0, costUsd: total, costObservation: { knownTotal: total, unknownCount: 0 } },
      trend: [{ day: usage.trend[0].day, calls: 100_000, errors: 0, cost: total, costObservation: { knownTotal: total, unknownCount: 0 }, avgLatency: 80 }],
      providers: [makeGroup('provider-a', providerA), makeGroup('provider-b', providerB)],
    }
    const groupedDelta = Math.abs(total - (providerA + providerB))
    expect(groupedDelta).toBeGreaterThan(1e-11)
    expect(groupedDelta).toBeLessThan(2e-11)
    expect(parseUsageAccountingResponse(manyTerms)).not.toBeNull()

    const exactHuge = {
      ...manyTerms,
      summary: { ...manyTerms.summary, costUsd: 1e12, costObservation: { knownTotal: 1e12, unknownCount: 0 } },
      trend: manyTerms.trend.map(row => ({ ...row, cost: 1e12, costObservation: { knownTotal: 1e12, unknownCount: 0 } })),
      providers: [makeGroup('provider-a', 5e11), makeGroup('provider-b', 5e11)],
    }
    expect(parseUsageAccountingResponse(exactHuge)).not.toBeNull()

    const mismatchAboveAbsoluteCap = {
      ...exactHuge,
      providers: [makeGroup('provider-a', 5e11), makeGroup('provider-b', 5e11 + 0.01)],
    }
    expect(parseUsageAccountingResponse(mismatchAboveAbsoluteCap)).toBeNull()
  })

  it('caps route-scale float tolerance at one microdollar for either rounding direction', () => {
    const operations = 100_000 + 100 + 2
    const product = operations * (Number.EPSILON / 2)
    const theoreticalBound = 2 * (product / (1 - product)) * 60_000
    expect(theoreticalBound).toBeGreaterThan(0.000001)
    for (const delta of [0.0000009, -0.0000009]) {
      expect(parseUsageAccountingResponse(largeGroupedReport(delta))).not.toBeNull()
    }
    for (const delta of [0.0000011, -0.0000011]) {
      expect(parseUsageAccountingResponse(largeGroupedReport(delta))).toBeNull()
    }
  })

  it('rejects duplicate trend days and provider/model keys after aggregate totals reconcile', () => {
    const summary = {
      calls: 6, errors: 2, errorRate: 33.3, costUsd: null,
      costObservation: { knownTotal: 0.03, unknownCount: 4 },
    }
    const duplicateDay = {
      ...usage,
      summary,
      trend: [usage.trend[0], { ...usage.trend[0], calls: 3, errors: 1 }],
      providers: [{ ...usage.providers[0], calls: 6, errors: 2, costObservation: summary.costObservation }],
    }
    const duplicateProvider = {
      ...usage,
      summary,
      trend: [{ ...usage.trend[0], calls: 6, errors: 2, costObservation: summary.costObservation }],
      providers: [usage.providers[0], { ...usage.providers[0] }],
    }

    expect(parseUsageAccountingResponse(duplicateDay)).toBeNull()
    expect(parseUsageAccountingResponse(duplicateProvider)).toBeNull()
  })

  it('rejects missing evidence and inconsistent cost, counts, dates, and finite-number constraints', () => {
    const missing = { ...usage, summary: { ...usage.summary, costObservation: undefined } }
    const costMismatch = { ...usage, trend: usage.trend.map(row => ({ ...row, cost: 0 })) }
    const zeroCostContradiction = { ...usage, summary: { ...usage.summary, costUsd: 0, costObservation: { knownTotal: 0, unknownCount: 2 } } }
    const nullCostKnownZero = {
      ...usage,
      summary: { ...usage.summary, costUsd: null, costObservation: { knownTotal: 0, unknownCount: 0 } },
      trend: usage.trend.map(row => ({ ...row, cost: null, costObservation: { knownTotal: 0, unknownCount: 0 } })),
      providers: usage.providers.map(row => ({ ...row, cost: null, costObservation: { knownTotal: 0, unknownCount: 0 } })),
    }
    const invalidKnown = { ...usage, summary: { ...usage.summary, costObservation: { knownTotal: Number.NaN, unknownCount: 0 } } }
    const unsafeCount = { ...usage, summary: { ...usage.summary, calls: Number.MAX_SAFE_INTEGER + 1 } }
    const invalidDate = { ...usage, trend: usage.trend.map(row => ({ ...row, day: 'not-a-date' })) }
    const invalidVersion = { ...usage, accountingVersion: 'usage-observation.v2' }
    const invalidLabel = { ...usage, providers: usage.providers.map(row => ({ ...row, provider: { injected: true } })) }
    const negativeLatency = { ...usage, trend: usage.trend.map(row => ({ ...row, avgLatency: -1 })) }
    const unknownSummaryCountExceedsCalls = { ...usage, summary: { ...usage.summary, costUsd: null, costObservation: { knownTotal: 0.015, unknownCount: 4 } } }
    const unknownGroupCountExceedsCalls = { ...usage, providers: usage.providers.map(row => ({ ...row, cost: null, costObservation: { knownTotal: 0.015, unknownCount: 4 } })) }
    const costWithoutCalls = {
      ...usage,
      summary: { calls: 0, errors: 0, errorRate: 0, costUsd: 0.015, costObservation: { knownTotal: 0.015, unknownCount: 0 } },
      trend: usage.trend.map(row => ({ ...row, calls: 0, errors: 0, cost: 0.015, costObservation: { knownTotal: 0.015, unknownCount: 0 }, avgLatency: 0 })),
      providers: usage.providers.map(row => ({ ...row, calls: 0, errors: 0, cost: 0.015, costObservation: { knownTotal: 0.015, unknownCount: 0 }, avgLatency: 0 })),
    }

    for (const candidate of [missing, costMismatch, zeroCostContradiction, nullCostKnownZero, invalidKnown, unsafeCount, invalidDate, invalidVersion, invalidLabel, negativeLatency, unknownSummaryCountExceedsCalls, unknownGroupCountExceedsCalls, costWithoutCalls]) {
      expect(parseUsageAccountingResponse(candidate)).toBeNull()
    }
  })
})

describe('AdminAiUsageTrends', () => {
  it('shows the known subtotal alongside unknown rows in English', () => {
    const t = (key: string) => ({
      'aiUsage.title': 'AI cost and reliability trends',
      'aiUsage.description': 'Last 30 days',
      'aiUsage.calls': 'Calls',
      'aiUsage.estimatedCost': 'Estimated cost',
      'aiUsage.errorRate': 'Error rate',
      'aiUsage.empty': 'No AI calls recorded yet.',
      'aiUsage.providerModel': 'Provider / model',
      'aiUsage.errors': 'Errors',
      'aiUsage.cost': 'Cost',
      'aiUsage.latency': 'Latency',
      'aiUsage.costKnownSubtotal': 'Known subtotal',
      'aiUsage.costUnknownRows': 'rows with unknown cost',
    }[key] ?? key)

    const html = renderToStaticMarkup(React.createElement(AdminAiUsageTrendsContent, { usage, t }))

    expect(html.match(/Known subtotal: \$0\.0150 · 2 rows with unknown cost/g)).toHaveLength(3)
    expect(html).not.toContain('>$0.0000<')
  })

  it('labels zero known subtotal and unknown rows without presenting it as the total', () => {
    const allUnknown = {
      ...usage,
      summary: { ...usage.summary, costObservation: { knownTotal: 0, unknownCount: 2 } },
      trend: usage.trend.map(row => ({ ...row, costObservation: { knownTotal: 0, unknownCount: 2 } })),
      providers: usage.providers.map(row => ({ ...row, costObservation: { knownTotal: 0, unknownCount: 2 } })),
    }
    const t = (key: string) => ({
      'aiUsage.title': 'AI cost and reliability trends',
      'aiUsage.description': 'Last 30 days',
      'aiUsage.calls': 'Calls',
      'aiUsage.estimatedCost': 'Estimated cost',
      'aiUsage.errorRate': 'Error rate',
      'aiUsage.empty': 'No AI calls recorded yet.',
      'aiUsage.providerModel': 'Provider / model',
      'aiUsage.errors': 'Errors',
      'aiUsage.cost': 'Cost',
      'aiUsage.latency': 'Latency',
      'aiUsage.costKnownSubtotal': 'Known subtotal',
      'aiUsage.costUnknownRows': 'rows with unknown cost',
    }[key] ?? key)

    const html = renderToStaticMarkup(React.createElement(AdminAiUsageTrendsContent, { usage: allUnknown, t }))

    expect(html.match(/Known subtotal: \$0\.0000 · 2 rows with unknown cost/g)).toHaveLength(3)
    expect(html).not.toContain('>$0.0000<')
  })
  it('keeps exact legacy zero localized without an unknown label', () => {
    const exactUsage = {
      ...usage,
      summary: { ...usage.summary, costUsd: 0, costObservation: { knownTotal: 0, unknownCount: 0 } },
      trend: usage.trend.map(row => ({ ...row, cost: 0, costObservation: { knownTotal: 0, unknownCount: 0 } })),
      providers: usage.providers.map(row => ({ ...row, cost: 0, costObservation: { knownTotal: 0, unknownCount: 0 } })),
    }
    const t = (key: string) => ({
      'aiUsage.title': 'AI 成本与可靠性趋势',
      'aiUsage.description': '过去 30 天',
      'aiUsage.calls': '调用次数',
      'aiUsage.estimatedCost': '预计成本',
      'aiUsage.errorRate': '错误率',
      'aiUsage.empty': '暂无 AI 调用记录。',
      'aiUsage.providerModel': '服务商 / 模型',
      'aiUsage.errors': '错误',
      'aiUsage.cost': '成本',
      'aiUsage.latency': '延迟',
      'aiUsage.costKnownSubtotal': '已知成本小计',
      'aiUsage.costUnknownRows': '条成本未知记录',
    }[key] ?? key)

    const html = renderToStaticMarkup(React.createElement(AdminAiUsageTrendsContent, { usage: exactUsage, t }))

    expect(html.match(/\$0\.0000/g)).toHaveLength(3)
    expect(html).not.toContain('成本未知记录')
    expect(html).toContain('AI 成本与可靠性趋势')
  })
})
