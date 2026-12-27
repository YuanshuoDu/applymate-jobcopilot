import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ lang: 'en', t: (key: string) => key }) }))

import { PersonaPanel } from './PersonaPanel'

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
    expect(html).toContain('may be sent to your configured AI model provider')
    expect(html).toContain('stored in an Objective Session and its event history')
    expect(html).toContain('An existing Session with no snapshot yet uses your then-current consent')
    expect(html).toContain('Revoking affects only snapshots captured later')
    expect(html).toContain('does not authorize applications, submissions, or other agent actions')
    expect(html).toContain('data-persona-discovery-consent="true"')
  })
})
