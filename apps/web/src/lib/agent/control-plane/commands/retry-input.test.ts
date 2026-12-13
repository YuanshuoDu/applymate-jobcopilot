import { afterEach, describe, expect, it, vi } from 'vitest'
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, REVIEWED_APPLICATION_REVIEW_INTENT } from '@jobcopilot/agent-protocol'

import { isRetryableTurnStatus, parsePersistedRetryContent, persistedRetryHasExactSponsorshipCountry } from './retry-input'
import { RETRY_LINEAGE_SCHEMA_VERSION } from './retry-lineage'
import { OBJECTIVE_LOCATION_REQUIREMENTS_SCHEMA_VERSION } from './types'

afterEach(() => vi.unstubAllEnvs())

describe('persisted retry input', () => {
  it('refuses to replay a private reviewed-application request as an ordinary retry', () => {
    const base = { goal: 'Review a selected job', content: [{ type: 'text', text: 'Review a selected job' }] }
    const intent = { ...REVIEWED_APPLICATION_REVIEW_INTENT, sourceTurnId: 'source-turn', jobId: 'job-1' }
    for (const candidate of [intent, { ...intent, extra: true }, { ...intent, sourceTurnId: '' }]) {
      expect(() => parsePersistedRetryContent('review-turn', { ...base, intent: candidate })).toThrow()
    }
    expect(parsePersistedRetryContent('ordinary-turn', { ...base, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }))
      .toMatchObject({ intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT })
  })

  it('preserves bounded text and attachment parts from retryable turns', () => {
    const result = parsePersistedRetryContent('turn-1', {
      goal: 'Retry the application', clientMessageId: 'message-1',
      content: [
        { type: 'text', text: 'Please retry' },
        { type: 'attachment_ref', attachmentId: 'attachment-1', mediaType: 'application/pdf' },
      ],
    })

    expect(result).toEqual({
      goal: 'Retry the application',
      content: [
        { type: 'text', text: 'Please retry' },
        { type: 'attachment_ref', attachmentId: 'attachment-1', mediaType: 'application/pdf' },
      ],
    })
    expect(isRetryableTurnStatus('failed')).toBe(true)
    expect(isRetryableTurnStatus('completed')).toBe(false)
  })

  it('preserves the typed selected-job context when retrying a failed preparation Turn', () => {
    const result = parsePersistedRetryContent('turn-2', {
      goal: 'Prepare a cover letter draft for the selected job',
      clientMessageId: 'message-2',
      content: [{ type: 'text', text: 'Prepare a cover letter draft for the selected job.' }],
      selectedJobPreparation: { jobId: 'job_1' },
    })

    expect(result).toEqual({
      goal: 'Prepare a cover letter draft for the selected job',
      content: [{ type: 'text', text: 'Prepare a cover letter draft for the selected job.' }],
      selectedJobPreparation: { jobId: 'job_1' },
    })
  })

  it('preserves the exact versioned interactive-discovery intent on retry', () => {
    const result = parsePersistedRetryContent('turn-3', {
      goal: 'Discover and shortlist relevant jobs using my saved job-search preferences.',
      clientMessageId: 'message-3',
      content: [{ type: 'text', text: 'Discover and shortlist relevant jobs using my saved job-search preferences.' }],
      intent: { kind: 'interactive_discovery_shortlist', version: 1 },
    })

    expect(result).toEqual({
      goal: 'Discover and shortlist relevant jobs using my saved job-search preferences.',
      content: [{ type: 'text', text: 'Discover and shortlist relevant jobs using my saved job-search preferences.' }],
      intent: { kind: 'interactive_discovery_shortlist', version: 1 },
    })
  })

  it('preserves the explicit sponsorship target country only on Objective retries', () => {
    const sponsorshipTargetCountry = {
      schemaVersion: 'agent-harness.v2.objective-sponsorship-target-country.v1',
      countryCode: 'IE',
    } as const
    const base = {
      goal: 'Retry sponsorship search',
      content: [{ type: 'text', text: 'Retry sponsorship search' }],
      intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
    }

    expect(parsePersistedRetryContent('turn-country', { ...base, sponsorshipTargetCountry }))
      .toMatchObject({ sponsorshipTargetCountry })
    expect(parsePersistedRetryContent('turn-country-legacy', { goal: base.goal, content: base.content }))
      .not.toHaveProperty('sponsorshipTargetCountry')
    for (const invalid of [
      { ...sponsorshipTargetCountry, countryCode: 'XK' },
      { ...sponsorshipTargetCountry, schemaVersion: 'agent-harness.v2.objective-sponsorship-target-country.v2' },
      { ...sponsorshipTargetCountry, extra: true },
    ]) {
      expect(() => parsePersistedRetryContent('turn-country-invalid', { ...base, sponsorshipTargetCountry: invalid })).toThrow()
    }
    expect(() => parsePersistedRetryContent('turn-country-wrong-intent', {
      goal: 'Retry discovery',
      content: [{ type: 'text', text: 'Retry discovery' }],
      intent: { kind: 'interactive_discovery_shortlist', version: 1 },
      sponsorshipTargetCountry,
    })).toThrow()
  })

  it('matches a retry country only to the same canonical Objective predecessor input', () => {
    const ireland = { schemaVersion: 'agent-harness.v2.objective-sponsorship-target-country.v1', countryCode: 'IE' } as const
    const base = {
      goal: 'Retry sponsorship search',
      content: [{ type: 'text', text: 'Retry sponsorship search' }],
      intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
      sponsorshipTargetCountry: ireland,
    }

    expect(persistedRetryHasExactSponsorshipCountry('turn-country', base, ireland)).toBe(true)
    expect(persistedRetryHasExactSponsorshipCountry('turn-country-different', {
      ...base, sponsorshipTargetCountry: { ...ireland, countryCode: 'US' },
    }, ireland)).toBe(false)
    expect(persistedRetryHasExactSponsorshipCountry('turn-country-legacy', {
      goal: base.goal, content: base.content, intent: base.intent,
    }, ireland)).toBe(false)
    expect(persistedRetryHasExactSponsorshipCountry('turn-country-invalid', {
      ...base, sponsorshipTargetCountry: { ...ireland, extra: true },
    }, ireland)).toBe(false)
  })

  it('preserves the objective intent and valid verification requirements on retry', () => {
    const verificationRequirements = {
      schemaVersion: 'agent-harness.v2.objective-requirements.v1',
      requirements: [{ id: 'candidate-count', check: { kind: 'candidate_count_gte', minimum: 3 } }],
    } as const
    const result = parsePersistedRetryContent('turn-objective', {
      goal: 'Plan and execute the objective',
      content: [{ type: 'text', text: 'Plan and execute the objective' }],
      intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
      verificationRequirements,
    })

    expect(result).toEqual({
      goal: 'Plan and execute the objective',
      content: [{ type: 'text', text: 'Plan and execute the objective' }],
      intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
      verificationRequirements,
    })
  })

  it('rejects location verification requirements when the capability gate is off', () => {
    vi.stubEnv('AGENT_OBJECTIVE_LOCATION_VERIFICATION_ENABLED', '0')
    const verificationRequirements = {
      schemaVersion: OBJECTIVE_LOCATION_REQUIREMENTS_SCHEMA_VERSION,
      requirements: [{ id: 'candidate-location', check: { kind: 'candidate_location_in', locations: ['dublin'] } }],
    } as const

    expect(() => parsePersistedRetryContent('turn-location-disabled', {
      goal: 'Retry the location-aware objective',
      content: [{ type: 'text', text: 'Retry the location-aware objective' }],
      verificationRequirements,
    })).toThrow()
  })

  it('preserves valid location verification requirements when the capability gate is on', () => {
    vi.stubEnv('AGENT_OBJECTIVE_LOCATION_VERIFICATION_ENABLED', '1')
    const verificationRequirements = {
      schemaVersion: OBJECTIVE_LOCATION_REQUIREMENTS_SCHEMA_VERSION,
      requirements: [{ id: 'candidate-location', check: { kind: 'candidate_location_in', locations: ['dublin'] } }],
    } as const

    expect(parsePersistedRetryContent('turn-location-enabled', {
      goal: 'Retry the location-aware objective',
      content: [{ type: 'text', text: 'Retry the location-aware objective' }],
      verificationRequirements,
    })).toMatchObject({ verificationRequirements })
  })

  it('preserves count-only v1 requirements when the location capability gate is off', () => {
    vi.stubEnv('AGENT_OBJECTIVE_LOCATION_VERIFICATION_ENABLED', '0')
    const verificationRequirements = {
      schemaVersion: 'agent-harness.v2.objective-requirements.v1',
      requirements: [{ id: 'candidate-count', check: { kind: 'candidate_count_gte', minimum: 3 } }],
    } as const

    expect(parsePersistedRetryContent('turn-count-only-disabled', {
      goal: 'Retry the count-only objective',
      content: [{ type: 'text', text: 'Retry the count-only objective' }],
      verificationRequirements,
    })).toMatchObject({ verificationRequirements })
  })

  it('preserves the null verification-requirements sentinel and rejects malformed persisted requirements', () => {
    const base = { goal: 'Retry objective', content: [{ type: 'text', text: 'Retry objective' }] }
    expect(parsePersistedRetryContent('turn-null', { ...base, verificationRequirements: null }))
      .toMatchObject({ verificationRequirements: null })
    expect(() => parsePersistedRetryContent('turn-invalid', {
      ...base, verificationRequirements: { schemaVersion: 'unsupported', requirements: [] },
    })).toThrow()
  })

  it('rejects unknown persisted keys, empty text, and unsupported content parts', () => {
    expect(() => parsePersistedRetryContent('turn-1', {
      goal: 'Retry', content: [{ type: 'text', text: 'Retry' }], unexpected: true,
    })).toThrow()
    expect(() => parsePersistedRetryContent('turn-1', {
      goal: 'Retry', content: [{ type: 'text', text: 'Retry', secret: 'unexpected' }],
    })).toThrow()
    expect(() => parsePersistedRetryContent('turn-1', {
      goal: 'Retry', content: [{ type: 'text', text: '' }],
    })).toThrow()
    expect(() => parsePersistedRetryContent('turn-1', {
      goal: 'Retry', content: [{ type: 'image', url: 'https://example.test/image' }],
    })).toThrow()
  })

  it('validates but does not copy a prior private retry receipt into the next retry', () => {
    const base = { goal: 'Retry the same objective', content: [{ type: 'text', text: 'Retry the same objective' }] }
    const receipt = { schemaVersion: RETRY_LINEAGE_SCHEMA_VERSION, predecessorTurnId: 'turn-before', acceptedInputId: 'input-before', acceptedSequence: '18' }
    expect(parsePersistedRetryContent('turn-retry', { ...base, retryLineage: receipt })).toEqual(base)
    for (const retryLineage of [
      { ...receipt, acceptedSequence: '0' }, { ...receipt, extra: true }, { ...receipt, acceptedInputId: '' },
    ]) expect(() => parsePersistedRetryContent('turn-retry', { ...base, retryLineage })).toThrow()
  })

  it('rejects unknown fields and invalid values in persisted retry intent', () => {
    const base = { goal: 'Retry discovery', content: [{ type: 'text', text: 'Retry discovery' }] }
    expect(() => parsePersistedRetryContent('turn-recovery', {
      ...base,
      materialDriftRecovery: { schemaVersion: 'agent-harness.v2.material-drift-recovery.v1' },
    })).toThrow()
    for (const intent of [
      { kind: 'interactive_discovery_shortlist', version: 1, extra: true },
      { kind: 'other', version: 1 },
      { kind: 'interactive_discovery_shortlist', version: 2 },
      { kind: 'objective_task_graph_execution', version: 1, extra: true },
      { kind: 'objective_task_graph_execution', version: 2 },
      { kind: 'objective_task_graph_execution', version: 1, materialDriftRecovery: { schemaVersion: 'agent-harness.v2.material-drift-recovery.v1' } },
    ]) {
      expect(() => parsePersistedRetryContent('turn-4', { ...base, intent })).toThrow()
    }
  })
})
