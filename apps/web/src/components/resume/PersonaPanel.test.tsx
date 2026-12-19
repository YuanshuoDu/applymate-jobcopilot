import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ lang: 'en', t: (key: string) => key }) }))

import { PersonaPanel, personaFieldsSaveError } from './PersonaPanel'
import { personaObjectivePlanningMessage } from '@/lib/persona-objective-planning-messages'
import type { Lang } from '@/lib/i18n'

describe('PersonaPanel discovery consent', () => {
  it('shows the existing sharing disclosure and current-selection estimate context', () => {
    const html = renderToStaticMarkup(<PersonaPanel isDefault onEditResume={vi.fn()} onUseAsProfile={vi.fn()} />)
    expect(html).toContain('Discovery preferences')
    expect(html).toContain('sent to your configured AI model')
    expect(html).toContain('may reuse an existing Session')
    expect(html).toContain('does not authorize applications or other actions')
    expect(html).toContain('Estimate for the currently selected facts if a new discovery snapshot is created')
    expect(html).toContain('does not describe an existing Session snapshot')
  })

  it('mounts a separate objective planning preference with an independent purpose disclosure', () => {
    const html = renderToStaticMarkup(<PersonaPanel isDefault onEditResume={vi.fn()} onUseAsProfile={vi.fn()} />)
    expect(html).toContain('data-persona-objective-planning-consent="true"')
    expect(html).toContain('Objective planning preferences')
    expect(html).toContain('stored in an Objective Session and its event history')
    expect(html).toContain('first eligible Objective planning step')
    expect(html).toContain('may be sent to your configured AI model provider')
    expect(html).toContain('An existing Session with no snapshot yet uses your then-current consent')
    expect(html).toContain('keeps the same snapshot')
    expect(html).toContain('Revoking affects only snapshots captured later')
    expect(html).toContain('does not authorize applications, submissions, or other agent actions')
    expect(html).toContain('data-persona-discovery-consent="true"')
  })

  it.each<Lang>(['en', 'de', 'fr', 'es', 'nl', 'zh'])('maps Objective capacity errors to a localized recovery action in %s', lang => {
    expect(personaFieldsSaveError({ error: 'objective_planning_capacity_exceeded' }, lang, 'save failed'))
      .toBe(personaObjectivePlanningMessage(lang, 'capacityExceeded'))
    expect(personaFieldsSaveError({ error: 'objective_planning_capacity_unavailable' }, lang, 'save failed'))
      .toBe('save failed')
    expect(personaFieldsSaveError({ error: 'other_error' }, lang, 'save failed')).toBe('other_error')
    expect(personaFieldsSaveError(null, lang, 'save failed')).toBe('save failed')
  })
})
