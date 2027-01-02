import { describe, expect, it } from 'vitest'

import { AgentInputCommandSchema } from './input.js'
import { validate } from './validation.js'
import { schemaVersion } from './version.js'
import {
  OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
  REVIEWED_APPLICATION_REVIEW_INTENT,
  SELECTED_JOB_BATCH_PREPARATION_INTENT,
  TurnIntentSchema,
} from './turn-intent.js'

describe('closed Turn intents', () => {
  it('adds the server-owned batch marker without changing existing intents', () => {
    expect(validate(TurnIntentSchema, SELECTED_JOB_BATCH_PREPARATION_INTENT)).toBe(true)
    expect(validate(TurnIntentSchema, OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT)).toBe(true)
    expect(validate(TurnIntentSchema, { kind: 'interactive_discovery_shortlist', version: 1 })).toBe(true)
    for (const intent of [
      { kind: 'unknown', version: 1 },
      { kind: 'interactive_discovery_shortlist', version: 2 },
      { kind: 'objective_task_graph_execution', version: 2 },
      { ...OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, clientControlled: true },
      { ...SELECTED_JOB_BATCH_PREPARATION_INTENT, sourceTurnId: 'turn-1' },
      { kind: 'selected_job_batch_preparation', version: 2 },
    ]) expect(validate(TurnIntentSchema, intent)).toBe(false)
  })

  it('accepts only the closed server marker and exact source and Job selectors', () => {
    const intent = { ...REVIEWED_APPLICATION_REVIEW_INTENT, sourceTurnId: 'source-turn', jobId: 'job-1' }
    expect(validate(TurnIntentSchema, intent)).toBe(true)
    for (const invalid of [
      REVIEWED_APPLICATION_REVIEW_INTENT,
      { ...intent, approvalId: 'approval-1' },
      { ...intent, version: 2 },
      { ...intent, sourceTurnId: ' source-turn' },
      { ...intent, sourceTurnId: 'source-turn\n' },
      { ...intent, jobId: '' },
      { ...intent, jobId: 'x'.repeat(257) },
      { ...intent, jobId: 1 },
    ]) expect(validate(TurnIntentSchema, invalid)).toBe(false)
  })

  it('keeps the reviewed intent out of the client input command', () => {
    const command = {
      schemaVersion, clientMessageId: 'message-1', sessionId: 'session-1',
      expectedTurnId: null, delivery: 'follow_up', content: [{ type: 'text', text: 'Read my draft' }],
    }
    const intent = { ...REVIEWED_APPLICATION_REVIEW_INTENT, sourceTurnId: 'source-turn', jobId: 'job-1' }
    expect(validate(AgentInputCommandSchema, command)).toBe(true)
    expect(validate(AgentInputCommandSchema, { ...command, intent })).toBe(false)
  })
})
