'use client'

import React, { useEffect, useState } from 'react'
import { fetchWithTimeout } from '@/lib/hooks'
import { useI18n } from '@/lib/i18n'

type CostObservation = { knownTotal: number; unknownCount: number }
type TrendRow = { day: string; calls: number; errors: number; cost: number | null; costObservation: CostObservation; avgLatency: number }
type ProviderRow = { provider: string; model: string; calls: number; errors: number; cost: number | null; costObservation: CostObservation; avgLatency: number }
type Usage = {
  days: number
  accountingVersion: 'usage-observation.v1'
  summary: { calls: number; errors: number; errorRate: number; costUsd: number | null; costObservation: CostObservation }
  trend: TrendRow[]
  providers: ProviderRow[]
}
type Translator = (key: string) => string
type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  try {
    const prototype = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === null
  } catch {
    return false
  }
}

function safeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function finiteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function safeLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value)
}

function parseCostObservation(value: unknown): CostObservation | null {
  if (!isRecord(value) || !finiteNonNegative(value.knownTotal) || !safeCount(value.unknownCount)) return null
  return { knownTotal: value.knownTotal, unknownCount: value.unknownCount }
}

function costMatches(value: unknown, observation: CostObservation): value is number | null {
  return observation.unknownCount > 0
    ? value === null
    : finiteNonNegative(value) && value === observation.knownTotal
}

function parseTrendRow(value: unknown): TrendRow | null {
  if (!isRecord(value) || typeof value.day !== 'string') return null
  const date = new Date(value.day)
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value.day) return null
  if (!safeCount(value.calls) || !safeCount(value.errors) || value.errors > value.calls || !safeCount(value.avgLatency)) return null
  const costObservation = parseCostObservation(value.costObservation)
  if (!costObservation || costObservation.unknownCount > value.calls || !costMatches(value.cost, costObservation)) return null
  if (value.calls === 0 && (costObservation.knownTotal !== 0 || value.avgLatency !== 0)) return null
  return { day: value.day, calls: value.calls, errors: value.errors, cost: value.cost, costObservation, avgLatency: value.avgLatency }
}

function parseProviderRow(value: unknown): ProviderRow | null {
  if (!isRecord(value) || !safeLabel(value.provider) || !safeLabel(value.model)) return null
  if (!safeCount(value.calls) || !safeCount(value.errors) || value.errors > value.calls || !safeCount(value.avgLatency)) return null
  const costObservation = parseCostObservation(value.costObservation)
  if (!costObservation || costObservation.unknownCount > value.calls || !costMatches(value.cost, costObservation)) return null
  if (value.calls === 0 && (costObservation.knownTotal !== 0 || value.avgLatency !== 0)) return null
  return { provider: value.provider, model: value.model, calls: value.calls, errors: value.errors, cost: value.cost, costObservation, avgLatency: value.avgLatency }
}

function parseSummary(value: unknown): Usage['summary'] | null {
  if (!isRecord(value) || !safeCount(value.calls) || !safeCount(value.errors) || value.errors > value.calls) return null
  if (!finiteNonNegative(value.errorRate) || value.errorRate > 100) return null
  const expectedRate = value.calls ? Number((value.errors / value.calls * 100).toFixed(1)) : 0
  if (value.errorRate !== expectedRate) return null
  const costObservation = parseCostObservation(value.costObservation)
  if (!costObservation || costObservation.unknownCount > value.calls || !costMatches(value.costUsd, costObservation)) return null
  if (value.calls === 0 && costObservation.knownTotal !== 0) return null
  return { calls: value.calls, errors: value.errors, errorRate: value.errorRate, costUsd: value.costUsd, costObservation }
}

function countTotal(rows: readonly { calls: number }[]): number | null {
  const total = rows.reduce((sum, row) => sum + row.calls, 0)
  return Number.isSafeInteger(total) ? total : null
}

function errorsTotal(rows: readonly { errors: number }[]): number | null {
  const total = rows.reduce((sum, row) => sum + row.errors, 0)
  return Number.isSafeInteger(total) ? total : null
}

const MAX_FLOAT_AGGREGATION_TOLERANCE = 0.000001 // USD absolute cap for cross-group roundoff.

function observationsMatch(rows: readonly { costObservation: CostObservation }[], expected: CostObservation, calls: number, groupCount: number): boolean {
  const unknownCount = rows.reduce((sum, row) => sum + row.costObservation.unknownCount, 0)
  const knownTotal = rows.reduce((sum, row) => sum + row.costObservation.knownTotal, 0)
  if (!safeCount(calls) || !safeCount(groupCount) || !safeCount(expected.unknownCount) || !finiteNonNegative(expected.knownTotal)) return false
  if (!Number.isSafeInteger(unknownCount) || unknownCount !== expected.unknownCount || !finiteNonNegative(knownTotal)) return false
  if (knownTotal === expected.knownTotal) return true
  // Calls bound raw cost additions; groupCount bounds reduction operations in each path.
  const operations = calls + groupCount + 2
  if (!Number.isSafeInteger(operations)) return false
  const unitRoundoff = Number.EPSILON / 2
  const product = operations * unitRoundoff
  if (!Number.isFinite(product) || product < 0 || product >= 1) return false
  const gamma = product / (1 - product)
  const scale = Math.max(Math.abs(knownTotal), Math.abs(expected.knownTotal))
  const absoluteBound = 2 * gamma * scale // Compare two bounded IEEE-754 summation paths.
  const difference = Math.abs(knownTotal - expected.knownTotal)
  return Number.isFinite(absoluteBound) && Number.isFinite(difference) &&
    difference <= Math.min(absoluteBound, MAX_FLOAT_AGGREGATION_TOLERANCE)
}

export function parseUsageAccountingResponse(value: unknown): Usage | null {
  try {
    if (!isRecord(value) || value.accountingVersion !== 'usage-observation.v1' || !safeCount(value.days) || value.days < 1 || value.days > 365) return null
    if (!Array.isArray(value.trend) || value.trend.length > value.days + 1 || !Array.isArray(value.providers)) return null
    const summary = parseSummary(value.summary)
    const trend = value.trend.map((row: unknown) => parseTrendRow(row))
    const providers = value.providers.map((row: unknown) => parseProviderRow(row))
    if (!summary || trend.some(row => row === null) || providers.some(row => row === null)) return null
    const validTrend = trend as TrendRow[]
    const validProviders = providers as ProviderRow[]
    if (countTotal(validTrend) !== summary.calls || countTotal(validProviders) !== summary.calls) return null
    if (errorsTotal(validTrend) !== summary.errors || errorsTotal(validProviders) !== summary.errors) return null
    const groupCount = Math.max(validTrend.length, validProviders.length)
    if (!observationsMatch(validTrend, summary.costObservation, summary.calls, groupCount) ||
      !observationsMatch(validProviders, summary.costObservation, summary.calls, groupCount)) return null
    if (validTrend.some((row, index) => index > 0 && validTrend[index - 1].day >= row.day)) return null
    const providerKeys = new Set(validProviders.map(row => JSON.stringify([row.provider, row.model])))
    if (providerKeys.size !== validProviders.length) return null
    return { days: value.days, accountingVersion: 'usage-observation.v1', summary, trend: validTrend, providers: validProviders }
  } catch {
    return null
  }
}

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
      const payload: unknown = await response.json().catch(() => null)
      if (!response.ok) throw new Error(isRecord(payload) && typeof payload.error === 'string' ? payload.error : t('aiUsage.loadFailed'))
      const parsed = parseUsageAccountingResponse(payload)
      if (!parsed) throw new Error(t('aiUsage.loadFailed'))
      return parsed
    }).then(payload => { if (active) setUsage(payload) }).catch(loadError => { if (active) setError(loadError instanceof Error ? loadError.message : t('aiUsage.loadFailed')) })
    return () => { active = false }
  }, [])
  if (!usage) return <section className="admin-ai-config"><p role="status">{error || t('aiUsage.loading')}</p></section>
  return <AdminAiUsageTrendsContent usage={usage} t={t} />
}
