'use client'

import React, { useEffect, useState } from 'react'
import { ISO_3166_1_ALPHA_2_CODES } from '@jobcopilot/shared/objective-sponsorship-target-country'
import type { AgentComposerMode } from './agent-composer-task-mode'

export type TaskSponsorshipCountrySelection = Readonly<{ scopeKey: string; countryCode: string }>

export function taskSponsorshipCountryScopeKey(input: {
  accountScope: string | null
  selectedSessionId: string | null
  composerMode: AgentComposerMode
  enabled: boolean
}): string {
  return JSON.stringify([input.accountScope, input.selectedSessionId, input.composerMode, input.enabled])
}

export function taskSponsorshipCountrySelectionForScope(
  selection: TaskSponsorshipCountrySelection,
  scopeKey: string,
): TaskSponsorshipCountrySelection {
  return selection.scopeKey === scopeKey ? selection : { scopeKey, countryCode: '' }
}

export function useAgentTaskSponsorshipCountry(input: {
  snapshot: Readonly<{ kind: 'ready'; accountScope: string }> | Readonly<{ kind: 'loading' }>
    | Readonly<{ kind: 'unavailable'; reason: string }>
  selectedSessionId: string | null
  composerMode: AgentComposerMode
  enabled: boolean
}) {
  const accountScope = input.snapshot.kind === 'ready' ? input.snapshot.accountScope : null
  const scopeKey = taskSponsorshipCountryScopeKey({ accountScope, selectedSessionId: input.selectedSessionId,
    composerMode: input.composerMode, enabled: input.enabled })
  const [selection, setSelection] = useState<TaskSponsorshipCountrySelection>(() => ({ scopeKey, countryCode: '' }))
  const current = taskSponsorshipCountrySelectionForScope(selection, scopeKey)
  useEffect(() => { setSelection(previous => taskSponsorshipCountrySelectionForScope(previous, scopeKey)) }, [scopeKey])

  return {
    enabled: input.enabled,
    countryCode: current.countryCode,
    setCountryCode: (countryCode: string) => setSelection(previous => ({
      ...taskSponsorshipCountrySelectionForScope(previous, scopeKey), countryCode,
    })),
    clear: () => setSelection(previous => previous.scopeKey === scopeKey ? { ...previous, countryCode: '' } : previous),
  }
}

const countryNames = new Intl.DisplayNames(['en'], { type: 'region' })
function countryDisplayName(code: string): string { return countryNames.of(code) ?? code }

export function AgentTaskSponsorshipCountry(props: {
  id: string
  testId: string
  value: string
  disabled?: boolean
  onChange: (countryCode: string) => void
}) {
  return (
    <div style={{ display: 'grid', gap: 4 }}>
      <label htmlFor={props.id}>Sponsorship target country (optional)</label>
      <p style={{ margin: 0 }}>The country you select applies to this task only.</p>
      <select id={props.id} data-testid={props.testId} aria-label="Sponsorship target country (optional)"
        value={props.value} disabled={props.disabled}
        onChange={event => props.onChange(event.target.value)}
        style={{ width: '100%', boxSizing: 'border-box', border: '1px solid var(--border)', borderRadius: 7, padding: 8, color: 'var(--text)', background: 'var(--bg)', font: 'inherit' }}>
        <option value="">No target country selected</option>
        {ISO_3166_1_ALPHA_2_CODES.map(code => (
          <option key={code} value={code}>{countryDisplayName(code)} ({code})</option>
        ))}
      </select>
    </div>
  )
}
