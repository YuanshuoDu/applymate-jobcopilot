import { describe, expect, it } from 'vitest'
import {
  parseScheduledPipelineRecoveryReason,
  stateForSelectedAgentSession,
  type ScheduledPipelineRecoveryReason,
} from './scheduled-source-recovery'

describe('scheduled source recovery projection', () => {
  it('accepts only the fixed recovery reason', () => {
    expect(parseScheduledPipelineRecoveryReason('scheduled_pipeline_source_changed'))
      .toBe('scheduled_pipeline_source_changed')
    for (const value of [null, undefined, 'other', 'SCHEDULED_PIPELINE_SOURCE_CHANGED', { error: 'private' }]) {
      expect(parseScheduledPipelineRecoveryReason(value)).toBeNull()
    }
  })

  it('returns only state belonging to the selected Session', () => {
    const previous: { reason: ScheduledPipelineRecoveryReason | null } = {
      reason: 'scheduled_pipeline_source_changed',
    }
    const empty: { reason: ScheduledPipelineRecoveryReason | null } = { reason: null }
    expect(stateForSelectedAgentSession('session-b', 'session-a', previous, empty)).toBe(empty)
    expect(stateForSelectedAgentSession('session-a', 'session-a', previous, empty)).toBe(previous)
  })
})
