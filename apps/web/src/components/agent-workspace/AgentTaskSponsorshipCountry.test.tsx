import React from 'react'
import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  AgentTaskSponsorshipCountry,
  taskSponsorshipCountryScopeKey,
  taskSponsorshipCountrySelectionForScope,
} from './AgentTaskSponsorshipCountry'

describe('AgentTaskSponsorshipCountry', () => {
  it('uses the shared country list and keeps account scope out of the rendered control', () => {
    const html = renderToString(<AgentTaskSponsorshipCountry id="task-country" testId="task-country-select"
      value="IE" onChange={() => undefined} />)
    const defaultHtml = renderToString(<AgentTaskSponsorshipCountry id="task-country" testId="task-country-select"
      value="" onChange={() => undefined} />)
    const visibleHtml = html.replaceAll('<!-- -->', '')
    expect(html).toContain('Sponsorship target country (optional)')
    expect(html).toContain('The country you select applies to this task only.')
    expect(html).toContain('for="task-country"')
    expect(html).toContain('<select id="task-country" data-testid="task-country-select"')
    expect(html).toContain('No target country selected')
    expect(html).toMatch(/<option value="IE" selected(?:="")?>Ireland/)
    expect(visibleHtml).toContain('Ireland (IE)')
    expect(html).not.toContain('accountScope')
    expect(defaultHtml).toContain('value=""')
    expect(defaultHtml).toContain('No target country selected')
  })

  it('clears selection when mode, account, Session, or eligibility changes', () => {
    const task = { accountScope: 'scope-a', selectedSessionId: 'session-a', composerMode: 'task' as const, enabled: true }
    const scope = taskSponsorshipCountryScopeKey(task)
    const selected = { scopeKey: scope, countryCode: 'IE' }
    expect(taskSponsorshipCountrySelectionForScope(selected, scope)).toEqual(selected)
    for (const changed of [
      { ...task, accountScope: 'scope-b' },
      { ...task, selectedSessionId: 'session-b' },
      { ...task, composerMode: 'chat' as const },
      { ...task, enabled: false },
    ]) {
      expect(taskSponsorshipCountrySelectionForScope(selected, taskSponsorshipCountryScopeKey(changed)))
        .toMatchObject({ countryCode: '' })
    }
  })
})
