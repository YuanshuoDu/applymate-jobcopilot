import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { ObjectivePlanningPersonaFact } from './persona-objective-planning-controls'
import { personaObjectivePlanningMessage } from '@/lib/persona-objective-planning-messages'

vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ lang: 'en', t: (key: string) => key }) }))

import {
  ObjectivePlanningFactList, ObjectivePlanningFactRow, PersonaObjectivePlanningControls,
  createObjectivePlanningRequestFence, parseObjectivePlanningFacts, requestObjectivePlanningConsentChange,
} from './persona-objective-planning-controls'

const fact: ObjectivePlanningPersonaFact = {
  id: 'fact-1', key: 'notice_period', category: 'work', label: 'Notice period', value: 'One month',
  normalizedValue: 'one month', source: 'manual', allowedUses: ['discovery'],
  updatedAt: '2026-10-24T12:00:00.000Z', expiresAt: null,
}

describe('objective planning consent controls', () => {
  it('accepts only a well-formed current fact list with canonical values and versions', () => {
    expect(parseObjectivePlanningFacts({ facts: [fact] })).toEqual([fact])
    expect(parseObjectivePlanningFacts({ facts: [{ ...fact, updatedAt: 'not-a-date' }] })).toBeNull()
    expect(parseObjectivePlanningFacts({ facts: [{ ...fact, normalizedValue: 'different' }] })).toBeNull()
    expect(parseObjectivePlanningFacts({ facts: [fact, fact] })).toBeNull()
    expect(parseObjectivePlanningFacts({ facts: 'not a list' })).toBeNull()
  })

  it('defaults off unless objective_planning is explicitly present and keeps empty/error states distinct', () => {
    const optedOut = renderToStaticMarkup(<ObjectivePlanningFactRow fact={fact} lang="en" busy={false} onChange={vi.fn()} />)
    const optedIn = renderToStaticMarkup(<ObjectivePlanningFactRow fact={{ ...fact, allowedUses: ['discovery', 'objective_planning'] }} lang="en" busy={false} onChange={vi.fn()} />)
    expect(optedOut).toContain('Use this fact for objective planning')
    expect(optedOut).not.toContain('checked=""')
    expect(optedIn).toContain('checked=""')
    expect(renderToStaticMarkup(<ObjectivePlanningFactList facts={[]} loading={false} failed={false} busy={{}} lang="en" onChange={vi.fn()} />))
      .toContain('No current confirmed facts')
    expect(renderToStaticMarkup(<ObjectivePlanningFactList facts={[]} loading={false} failed busy={{}} lang="en" onChange={vi.fn()} />)).toBe('')
    const loading = renderToStaticMarkup(<PersonaObjectivePlanningControls refreshKey={0} />)
    expect(loading).toContain('aria-busy="true"')
    expect(loading).toContain('Loading current confirmed facts')
    expect(loading).toContain('sent to your configured AI model provider')
    expect(loading).toContain('An existing Session with no snapshot yet uses your then-current consent')
    expect(loading).toContain('Revoking affects only snapshots captured later')
  })

  it('sends only the exact fact/version CAS and trusts a matching server response', async () => {
    const updated = { ...fact, allowedUses: ['discovery', 'objective_planning'], updatedAt: '2026-10-24T12:00:00.001Z' }
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ fact: updated }))
    const refresh = vi.fn<() => Promise<void>>()
    const result = await requestObjectivePlanningConsentChange(fact, true, refresh, fetcher)
    expect(fetcher).toHaveBeenCalledWith('/api/me/persona/objective-planning', expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ factId: fact.id, key: fact.key, expectedValue: fact.value,
        expectedNormalizedValue: fact.normalizedValue, expectedUpdatedAt: fact.updatedAt, enabled: true }),
    }))
    const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)) as Record<string, unknown>
    expect(body).not.toHaveProperty('userId')
    expect(body).not.toHaveProperty('purpose')
    expect(result).toEqual({ kind: 'updated', fact: updated })
    expect(fact.allowedUses).toEqual(['discovery'])
    expect(refresh).not.toHaveBeenCalled()
  })

  it('refreshes conflict and missing-fact responses without claiming an optimistic grant', async () => {
    const refresh = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const stale = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error: 'persona_fact_stale' }, { status: 409 }))
    const missing = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error: 'persona_fact_not_found' }, { status: 404 }))
    expect(await requestObjectivePlanningConsentChange(fact, true, refresh, stale)).toEqual({ kind: 'stale' })
    expect(await requestObjectivePlanningConsentChange(fact, true, refresh, missing)).toEqual({ kind: 'stale' })
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(fact.allowedUses).toEqual(['discovery'])
  })

  it('keeps current consent visible and does not retry or refresh after capacity rejection', async () => {
    const refresh = vi.fn<() => Promise<void>>()
    const capacity = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({ error: 'objective_planning_capacity_exceeded' }, { status: 409 }),
    )
    expect(await requestObjectivePlanningConsentChange(fact, true, refresh, capacity)).toEqual({ kind: 'capacity_exceeded' })
    expect(capacity).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
    expect(fact.allowedUses).toEqual(['discovery'])
    const unchanged = renderToStaticMarkup(<ObjectivePlanningFactRow fact={fact} lang="en" busy={false} onChange={vi.fn()} />)
    expect(unchanged).not.toContain('checked=""')
  })

  it('treats a 503 as a generic failure and preserves the current consent state', async () => {
    const refresh = vi.fn<() => Promise<void>>()
    const unavailable = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({ error: 'objective_planning_capacity_unavailable' }, { status: 503 }),
    )
    expect(await requestObjectivePlanningConsentChange(fact, true, refresh, unavailable)).toEqual({ kind: 'failed' })
    expect(unavailable).toHaveBeenCalledOnce()
    expect(refresh).not.toHaveBeenCalled()
    expect(fact.allowedUses).toEqual(['discovery'])
    expect(personaObjectivePlanningMessage('en', 'saveFailed')).toBeTruthy()
  })

  it('does not report success for a malformed or mismatched response and fences stale reads', async () => {
    const wrong = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ fact: { ...fact, id: 'foreign', allowedUses: ['objective_planning'] } }))
    expect(await requestObjectivePlanningConsentChange(fact, true, vi.fn(), wrong)).toEqual({ kind: 'failed' })
    const fence = createObjectivePlanningRequestFence()
    const first = fence.begin(); const second = fence.begin()
    expect(fence.isCurrent(first)).toBe(false)
    expect(fence.isCurrent(second)).toBe(true)
    fence.invalidate()
    expect(fence.isCurrent(second)).toBe(false)
  })
})
