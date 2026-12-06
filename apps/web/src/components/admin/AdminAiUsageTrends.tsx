'use client'

import React, { useEffect, useState } from 'react'
import { fetchWithTimeout } from '@/lib/hooks'
import { useI18n } from '@/lib/i18n'

type CostObservation = { knownTotal: number; unknownCount: number }
type TrendRow = { day: string; calls: number; errors: number; cost: number | null; costObservation: CostObservation; avgLatency: number }
type ProviderRow = { provider: string; model: string; calls: number; errors: number; cost: number | null; costObservation: CostObservation; avgLatency: number }
type Usage = {
  accountingVersion: 'usage-observation.v1'
  summary: { calls: number; errors: number; errorRate: number; costUsd: number | null; costObservation: CostObservation }
  trend: TrendRow[]
  providers: ProviderRow[]
}
type Translator = (key: string) => string

function formatCost(cost: CostObservation, t: Translator): string {
  const known = '$' + cost.knownTotal.toFixed(4)
  if (cost.unknownCount === 0) return known
  return t('aiUsage.costKnownSubtotal') + ': ' + known + ' · ' +
    cost.unknownCount + ' ' + t('aiUsage.costUnknownRows')
}

export function AdminAiUsageTrendsContent({ usage, t }: { usage: Usage; t: Translator }) {
  const maxCalls = Math.max(...usage.trend.map(item => item.calls), 1)
  return <section className="admin-ai-config">
    <div className="admin-controls-title"><div><h2>{t('aiUsage.title')}</h2><p>{t('aiUsage.description')}</p></div></div>
    <div className="admin-metric-grid">
      <div className="admin-metric"><span>{t('aiUsage.calls')}</span><strong>{usage.summary.calls}</strong></div>
      <div className="admin-metric"><span>{t('aiUsage.estimatedCost')}</span><strong>{formatCost(usage.summary.costObservation, t)}</strong></div>
      <div className="admin-metric"><span>{t('aiUsage.errorRate')}</span><strong>{usage.summary.errorRate}%</strong></div>
    </div>
    <div className="admin-trend-grid">
      {usage.trend.length === 0 ? <p>{t('aiUsage.empty')}</p> : usage.trend.map(item =>
        <div className="admin-trend-row" key={item.day}>
          <strong>{new Date(item.day).toLocaleDateString()}</strong>
          <span className="admin-trend-bar"><i style={{ width: Math.max(3, item.calls / maxCalls * 100) + '%' }} /></span>
          <span>{item.calls} {t('aiUsage.calls')} · {item.avgLatency}ms · {formatCost(item.costObservation, t)}</span>
        </div>)}
    </div>
    <div className="admin-table-wrap" style={{ marginTop: 18 }}>
      <table className="admin-table">
        <thead><tr><th>{t('aiUsage.providerModel')}</th><th>{t('aiUsage.calls')}</th><th>{t('aiUsage.errors')}</th><th>{t('aiUsage.cost')}</th><th>{t('aiUsage.latency')}</th></tr></thead>
        <tbody>{usage.providers.map(item =>
          <tr key={item.provider + ':' + item.model}>
            <td>{item.provider} · {item.model}</td>
            <td>{item.calls}</td>
            <td>{item.errors}</td>
            <td>{formatCost(item.costObservation, t)}</td>
            <td>{item.avgLatency}ms</td>
          </tr>)}
        </tbody>
      </table>
    </div>
  </section>
}

export function AdminAiUsageTrends() {
  const { t } = useI18n()
  const [usage, setUsage] = useState<Usage | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    void fetchWithTimeout('/api/admin/v1/ai/usage?days=30&accounting=usage-observation.v1', { cache: 'no-store' }).then(async response => {
      const payload = await response.json().catch(() => null) as Usage | { error?: string } | null
      if (!response.ok) throw new Error(payload && 'error' in payload ? payload.error ?? t('aiUsage.loadFailed') : t('aiUsage.loadFailed'))
      if (!payload || !('accountingVersion' in payload) || payload.accountingVersion !== 'usage-observation.v1') throw new Error(t('aiUsage.loadFailed'))
      return payload
    }).then(payload => { if (active) setUsage(payload) }).catch(loadError => { if (active) setError(loadError instanceof Error ? loadError.message : t('aiUsage.loadFailed')) })
    return () => { active = false }
  }, [])
  if (!usage) return <section className="admin-ai-config"><p role="status">{error || t('aiUsage.loading')}</p></section>
  return <AdminAiUsageTrendsContent usage={usage} t={t} />
}
