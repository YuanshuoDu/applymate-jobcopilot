'use client'

import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { useI18n, type Lang } from '@/lib/i18n'
import { isObjectivePlanningFactEnabled, personaObjectivePlanningMessage } from '@/lib/persona-objective-planning-messages'

export type ObjectivePlanningPersonaFact = {
  id: string; key: string; category: string; label: string; value: string; normalizedValue: string
  source: string; allowedUses: string[]; updatedAt: string; expiresAt: string | null
}
type ConsentChange = { kind: 'updated'; fact: ObjectivePlanningPersonaFact } | { kind: 'stale' } |
  { kind: 'capacity_exceeded' } |
  { kind: 'stale_refresh_failed' } | { kind: 'stale_refresh_superseded' } | { kind: 'failed' }
type LoadResult = 'loaded' | 'failed' | 'superseded'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}

export function isObjectivePlanningPersonaFact(value: unknown): value is ObjectivePlanningPersonaFact {
  if (!isRecord(value)) return false
  const strings = ['id', 'key', 'category', 'label', 'value', 'normalizedValue', 'source'] as const
  if (!strings.every(key => typeof value[key] === 'string' && value[key].length > 0) ||
    !Array.isArray(value.allowedUses) || !value.allowedUses.every(use => typeof use === 'string') ||
    !isIsoDate(value.updatedAt) || !(value.expiresAt === null || isIsoDate(value.expiresAt))) return false
  return value.normalizedValue === (value.value as string).trim().toLowerCase()
}

export function parseObjectivePlanningFacts(payload: unknown): ObjectivePlanningPersonaFact[] | null {
  if (!isRecord(payload) || !Array.isArray(payload.facts) || !payload.facts.every(isObjectivePlanningPersonaFact)) return null
  const facts = payload.facts as ObjectivePlanningPersonaFact[]
  return new Set(facts.map(fact => fact.id)).size === facts.length ? facts : null
}

export function createObjectivePlanningRequestFence() {
  let latest = 0
  return { begin: () => ++latest, invalidate: () => { latest += 1 }, isCurrent: (request: number) => request === latest }
}

export async function requestObjectivePlanningConsentChange(
  fact: ObjectivePlanningPersonaFact, enabled: boolean, refresh: () => Promise<LoadResult | void>, fetcher: typeof fetch = fetch,
): Promise<ConsentChange> {
  try {
    const response = await fetcher('/api/me/persona/objective-planning', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ factId: fact.id, key: fact.key, expectedValue: fact.value,
        expectedNormalizedValue: fact.normalizedValue, expectedUpdatedAt: fact.updatedAt, enabled }),
    })
    if (response.status === 409) {
      const payload: unknown = await response.json().catch(() => null)
      if (isRecord(payload) && payload.error === 'objective_planning_capacity_exceeded') {
        return { kind: 'capacity_exceeded' }
      }
    }
    if (response.status === 409 || response.status === 404) {
      try {
        const result = await refresh()
        if (result === 'failed') return { kind: 'stale_refresh_failed' }
        if (result === 'superseded') return { kind: 'stale_refresh_superseded' }
      } catch { return { kind: 'stale_refresh_failed' } }
      return { kind: 'stale' }
    }
    if (!response.ok) return { kind: 'failed' }
    const payload: unknown = await response.json().catch(() => null)
    if (!isRecord(payload) || !isObjectivePlanningPersonaFact(payload.fact) || payload.fact.id !== fact.id ||
      isObjectivePlanningFactEnabled(payload.fact.allowedUses) !== enabled) return { kind: 'failed' }
    return { kind: 'updated', fact: payload.fact }
  } catch { return { kind: 'failed' } }
}

export function ObjectivePlanningFactRow({ fact, lang, busy, onChange }: {
  fact: ObjectivePlanningPersonaFact; lang: Lang; busy: boolean; onChange: (enabled: boolean) => void
}) {
  const enabled = isObjectivePlanningFactEnabled(fact.allowedUses)
  return <label style={factStyle}>
    <input aria-label={`${personaObjectivePlanningMessage(lang, 'useFact')}: ${fact.label}`} type="checkbox" checked={enabled} disabled={busy} onChange={event => onChange(event.currentTarget.checked)} />
    <span style={{ display: 'grid', gap: 2 }}><strong>{fact.label}</strong><small>{fact.value}</small><small>{personaObjectivePlanningMessage(lang, enabled ? 'enabled' : 'disabled')}</small></span>
  </label>
}

export function ObjectivePlanningFactList({ facts, loading, failed, busy, lang, onChange }: {
  facts: ObjectivePlanningPersonaFact[]; loading: boolean; failed: boolean; busy: Record<string, boolean>; lang: Lang
  onChange: (fact: ObjectivePlanningPersonaFact, enabled: boolean) => void
}) {
  if (loading || failed) return null
  if (facts.length === 0) return <small>{personaObjectivePlanningMessage(lang, 'empty')}</small>
  return <>{facts.map(fact => <ObjectivePlanningFactRow key={fact.id} fact={fact} lang={lang} busy={Boolean(busy[fact.id])} onChange={enabled => onChange(fact, enabled)} />)}</>
}

export function PersonaObjectivePlanningControls({ refreshKey }: { refreshKey: number }) {
  const { lang } = useI18n()
  const fence = useMemo(() => createObjectivePlanningRequestFence(), [])
  const [facts, setFacts] = useState<ObjectivePlanningPersonaFact[]>([])
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<Record<string, boolean>>({})

  const load = useCallback(async (): Promise<LoadResult> => {
    const request = fence.begin()
    setLoading(true); setFailed(false); setError('')
    try {
      const response = await fetch('/api/me/persona/objective-planning')
      const payload: unknown = await response.json().catch(() => null)
      const next = response.ok ? parseObjectivePlanningFacts(payload) : null
      if (!next) throw new Error('load')
      if (!fence.isCurrent(request)) return 'superseded'
      setFacts(next)
      return 'loaded'
    } catch {
      if (!fence.isCurrent(request)) return 'superseded'
      setFacts([]); setFailed(true); setError(personaObjectivePlanningMessage(lang, 'loadFailed'))
      return 'failed'
    } finally { if (fence.isCurrent(request)) setLoading(false) }
  }, [fence, lang])

  useEffect(() => { void load() }, [load, refreshKey])

  async function changeConsent(fact: ObjectivePlanningPersonaFact, enabled: boolean) {
    setBusy(current => ({ ...current, [fact.id]: true }))
    const result = await requestObjectivePlanningConsentChange(fact, enabled, load)
    if (result.kind === 'updated') {
      fence.invalidate()
      setFacts(current => current.map(item => item.id === fact.id ? result.fact : item))
    } else if (result.kind === 'stale') setError(personaObjectivePlanningMessage(lang, 'stale'))
    else if (result.kind === 'capacity_exceeded') setError(personaObjectivePlanningMessage(lang, 'capacityExceeded'))
    else if (result.kind === 'stale_refresh_failed') setError(personaObjectivePlanningMessage(lang, 'loadFailed'))
    else if (result.kind === 'stale_refresh_superseded') { /* A newer read owns the visible state. */ }
    else setError(personaObjectivePlanningMessage(lang, 'saveFailed'))
    setBusy(current => ({ ...current, [fact.id]: false }))
  }

  return <section data-persona-objective-planning-consent="true" aria-busy={loading} style={boxStyle}>
    <div style={titleStyle}>{personaObjectivePlanningMessage(lang, 'title')}</div>
    <p style={disclosureStyle}>{personaObjectivePlanningMessage(lang, 'disclosure')}</p>
    {loading ? <small role="status" aria-live="polite">{personaObjectivePlanningMessage(lang, 'loading')}</small>
      : <ObjectivePlanningFactList facts={facts} loading={loading} failed={failed} busy={busy} lang={lang}
        onChange={(fact, enabled) => void changeConsent(fact, enabled)} />}
    {error && <p role="alert" style={errorStyle}>{error}</p>}
  </section>
}

const boxStyle = { padding: 9, margin: '10px 0 12px', border: '1px solid var(--border)', borderRadius: 8, background: 'var(--bg)' }
const titleStyle = { fontSize: 10, color: 'var(--text-muted)', fontWeight: 700, letterSpacing: '.06em', textTransform: 'uppercase' as const, margin: '10px 0 6px' }
const disclosureStyle = { margin: '4px 0 8px', color: 'var(--text-muted)', fontSize: 10, lineHeight: 1.5 }
const factStyle = { display: 'flex', alignItems: 'start', gap: 8, padding: '7px 0', borderTop: '1px solid var(--border)', fontSize: 11 }
const errorStyle = { color: '#b42318', fontSize: 11, margin: '6px 0' }
