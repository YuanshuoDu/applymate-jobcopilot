import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AdminAiUsageTrendsContent } from './AdminAiUsageTrends'

const usage = {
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
