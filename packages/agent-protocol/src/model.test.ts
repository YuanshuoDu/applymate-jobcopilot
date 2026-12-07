import { describe, expect, it } from 'vitest'
import { validate } from './validation.js'
import { ModelRequestSchema, ModelResponseSchema, ModelUsageObservationSchema, MODEL_USAGE_OBSERVATION_SCHEMA_VERSION } from './model.js'

const request = {
  schemaVersion: 'agent-harness.v2',
  provider: 'openai-compatible',
  model: 'applymate-model',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Find jobs' }] }],
  tools: [],
  capabilities: { nativeTools: true, structuredOutput: true, streaming: true, continuationCursor: false },
}

describe('provider-neutral model protocol', () => {
  it('accepts a model request and a tool-call response', () => {
    expect(validate(ModelRequestSchema, request)).toBe(true)
    expect(validate(ModelResponseSchema, {
      schemaVersion: 'agent-harness.v2', provider: request.provider, model: request.model,
      finishReason: 'tool_calls', toolCalls: [{ id: 'call-1', name: 'jobs.search', arguments: { query: 'backend' } }],
      usage: { inputTokens: 10, outputTokens: 5, estimatedCostUsd: 0.001 }, continuationCursor: null,
    })).toBe(true)
  })

  it('accepts correlated assistant tool-use and tool-result messages', () => {
    expect(validate(ModelRequestSchema, {
      ...request,
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call-1', name: 'jobs.search', input: { query: 'Dublin' } }] },
        { role: 'tool', content: [{ type: 'tool_result', toolUseId: 'call-1', content: '{"jobs":2}' }] },
      ],
    })).toBe(true)
  })

  it('rejects empty model messages and unsupported finish reasons', () => {
    expect(validate(ModelRequestSchema, { ...request, messages: [] })).toBe(false)
    expect(validate(ModelResponseSchema, {
      schemaVersion: 'agent-harness.v2', provider: request.provider, model: request.model,
      finishReason: 'unknown', toolCalls: [], usage: null, continuationCursor: null,
    })).toBe(false)
  })

  it('accepts a token-only observation without inventing a numeric usage tuple', () => {
    expect(validate(ModelUsageObservationSchema, {
      schemaVersion: MODEL_USAGE_OBSERVATION_SCHEMA_VERSION,
      inputTokens: { kind: 'known', value: 10 },
      outputTokens: { kind: 'known', value: 5 },
      cost: { kind: 'unknown', reason: 'provider_omitted' },
    })).toBe(true)
  })

  it('keeps observations outside the public response and rejects duplicate usage representations', () => {
    const legacyResponse = {
      schemaVersion: 'agent-harness.v2', provider: request.provider, model: request.model,
      finishReason: 'stop', text: 'done', toolCalls: [],
      usage: { inputTokens: 10, outputTokens: 5, estimatedCostUsd: 0.1 }, continuationCursor: null,
    }
    const partialObservation = {
      schemaVersion: MODEL_USAGE_OBSERVATION_SCHEMA_VERSION,
      inputTokens: { kind: 'known', value: 10 },
      outputTokens: { kind: 'known', value: 5 },
      cost: { kind: 'unknown', reason: 'provider_omitted' },
    }
    const conflictingObservation = {
      schemaVersion: MODEL_USAGE_OBSERVATION_SCHEMA_VERSION,
      inputTokens: { kind: 'known', value: 11 },
      outputTokens: { kind: 'known', value: 5 },
      cost: { kind: 'known', value: 0.1, source: 'adapter_estimate' },
    }
    expect(validate(ModelResponseSchema, legacyResponse)).toBe(true)
    expect(validate(ModelResponseSchema, { ...legacyResponse, usageObservation: partialObservation })).toBe(false)
    expect(validate(ModelResponseSchema, { ...legacyResponse, usageObservation: conflictingObservation })).toBe(false)
  })

  it.each([
    { label: 'unknown version', edit: (value: Record<string, unknown>) => ({ ...value, schemaVersion: 'future' }) },
    { label: 'extra field', edit: (value: Record<string, unknown>) => ({ ...value, extra: true }) },
    { label: 'unsafe token count', edit: (value: Record<string, unknown>) => ({ ...value, inputTokens: { kind: 'known', value: Number.MAX_SAFE_INTEGER + 1 } }) },
    { label: 'negative token count', edit: (value: Record<string, unknown>) => ({ ...value, outputTokens: { kind: 'known', value: -1 } }) },
    { label: 'wrong cost source', edit: (value: Record<string, unknown>) => ({ ...value, cost: { kind: 'known', value: 0, source: 'provider_reported' } }) },
    { label: 'non-finite cost', edit: (value: Record<string, unknown>) => ({ ...value, cost: { kind: 'known', value: Number.POSITIVE_INFINITY, source: 'adapter_estimate' } }) },
  ])('rejects a closed observation with $label', ({ edit }) => {
    const observation = {
      schemaVersion: MODEL_USAGE_OBSERVATION_SCHEMA_VERSION,
      inputTokens: { kind: 'known', value: 1 },
      outputTokens: { kind: 'known', value: 2 },
      cost: { kind: 'unknown', reason: 'provider_omitted' },
    }
    expect(validate(ModelUsageObservationSchema, edit(observation))).toBe(false)
  })
})
