import { describe, expect, it, vi } from 'vitest'
import { PERSONAL_USAGE_ACCOUNTING_SCHEMA_VERSION, readPersonalUsage } from './personal-usage'

const metric = (knownTotal: number, unknownCount = 0) => ({ knownTotal, unknownCount })
const accounting = (input: number, output: number, total: number) => ({
  schemaVersion: PERSONAL_USAGE_ACCOUNTING_SCHEMA_VERSION,
  inputTokens: metric(input), outputTokens: metric(output), totalTokens: metric(total),
})

describe('personal usage read model', () => {
  it('aggregates recorded legacy calls without merging identical model names across providers', async () => {
    const query = vi.fn().mockResolvedValue([
      { date: '2026-10-22', provider: 'openai', model: 'shared-name', calls: BigInt('2'), legacyCalls: BigInt('2'), inputTokens: BigInt('100'), outputTokens: BigInt('20') },
      { date: '2026-10-28', provider: 'openai', model: 'shared-name', calls: BigInt('1'), legacyCalls: BigInt('1'), inputTokens: BigInt('40'), outputTokens: BigInt('10') },
      { date: '2026-10-28', provider: 'other', model: 'shared-name', calls: BigInt('1'), legacyCalls: BigInt('1'), inputTokens: BigInt('3'), outputTokens: BigInt('0') },
    ])
    const result = await readPersonalUsage({ $queryRaw: query }, 'owner-1', 7, new Date('2026-10-28T12:34:56Z'))
    expect(result.summary).toEqual({ calls: 4, inputTokens: 143, outputTokens: 30, totalTokens: 173, usageAccounting: accounting(143, 30, 173) })
    expect(result.daily).toHaveLength(7)
    expect(result.daily[1]).toEqual({ date: '2026-10-23', calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, usageAccounting: accounting(0, 0, 0) })
    expect(result.daily[6]).toMatchObject({ date: '2026-10-28', calls: 2, inputTokens: 43, outputTokens: 10, totalTokens: 53 })
    expect(result.models).toEqual([
      { provider: 'openai', model: 'shared-name', calls: 3, inputTokens: 140, outputTokens: 30, totalTokens: 170, usageAccounting: accounting(140, 30, 170) },
      { provider: 'other', model: 'shared-name', calls: 1, inputTokens: 3, outputTokens: 0, totalTokens: 3, usageAccounting: accounting(3, 0, 3) },
    ])
  })

  it('uses UTC calendar days and keeps the owner, status, feature, and time-window filters in SQL', async () => {
    const query = vi.fn().mockResolvedValue([])
    const result = await readPersonalUsage({ $queryRaw: query }, 'owner-1', 7, new Date('2026-10-28T12:34:56Z'))
    const statement = query.mock.calls[0][0]
    expect(statement.text).toMatch(/user_id = \$1/)
    expect(statement.text).toMatch(/created_at >= \(\$2::timestamptz AT TIME ZONE 'UTC'\)/)
    expect(statement.text).toMatch(/created_at < \(\$3::timestamptz AT TIME ZONE 'UTC'\)/)
    expect(statement.text).toContain("feature_key <> 'providerTest'")
    expect(statement.text).toContain("status IN ('success', 'error')")
    expect(statement.text).toContain('usage_observation_schema_version IS NULL AND usage_observation IS NULL')
    expect(statement.values).toEqual(['owner-1', new Date('2026-10-22T00:00:00Z'), new Date('2026-10-28T12:34:56Z')])
    expect(result).toMatchObject({ days: 7, timezone: 'UTC', from: '2026-10-22T00:00:00.000Z', to: '2026-10-28T12:34:56.000Z' })
  })

  it('keeps partially observed dimensions unknown instead of using compatibility numbers', async () => {
    const query = vi.fn().mockImplementation((statement: { text: string }) => statement.text.includes('LIMIT') ? [{
      id: 'one', createdAt: '2026-10-28 11:00:00.000', date: '2026-10-28', provider: 'openai', model: 'model',
      inputTokens: 2, outputTokens: 0, estimatedCostUsd: 0, usageObservationSchemaVersion: 'agent-harness.v2.model-usage-observation.v1',
      usageObservation: { schemaVersion: 'agent-harness.v2.model-usage-observation.v1',
        inputTokens: { kind: 'known', value: 2 }, outputTokens: { kind: 'unknown', reason: 'provider_omitted' },
        cost: { kind: 'unknown', reason: 'provider_omitted' } }, usageObservationIsSqlNull: false,
    }] : [{ date: '2026-10-28', provider: 'openai', model: 'model', calls: BigInt('1'), legacyCalls: BigInt('0'), inputTokens: BigInt('0'), outputTokens: BigInt('0') }])
    const result = await readPersonalUsage({ $queryRaw: query }, 'owner-1', 7, new Date('2026-10-28T12:00:00Z'))
    expect(result.summary).toEqual({ calls: 1, inputTokens: 2, outputTokens: 0, totalTokens: 0,
      usageAccounting: { schemaVersion: PERSONAL_USAGE_ACCOUNTING_SCHEMA_VERSION,
        inputTokens: metric(2), outputTokens: metric(0, 1), totalTokens: metric(0, 1) } })
    const pageQuery = query.mock.calls[1][0]
    expect(pageQuery.text).toContain('usage_observation IS NULL AS "usageObservationIsSqlNull"')
    expect(pageQuery.text).toContain('ORDER BY created_at ASC, id COLLATE "C" ASC')
    expect(pageQuery.values).toContain('owner-1')
  })

  it('returns 30 zero-filled UTC days only when a successful read is empty', async () => {
    const result = await readPersonalUsage({ $queryRaw: vi.fn().mockResolvedValue([]) }, 'owner-1', 30, new Date('2026-03-01T00:00:00Z'))
    expect(result.from).toBe('2026-01-31T00:00:00.000Z')
    expect(result.daily).toHaveLength(30)
    expect(result.daily.at(-1)?.date).toBe('2026-03-01')
    expect(result.summary).toEqual({ calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, usageAccounting: accounting(0, 0, 0) })
    expect(result.models).toEqual([])
  })

  it('propagates storage failures and rejects unsafe totals or unexpected dates', async () => {
    await expect(readPersonalUsage({ $queryRaw: vi.fn().mockRejectedValue(new Error('database unavailable')) }, 'owner-1', 7))
      .rejects.toThrow('database unavailable')
    for (const row of [
      { date: '2026-10-28', calls: BigInt('1'), legacyCalls: BigInt('1'), inputTokens: BigInt('9007199254740992'), outputTokens: BigInt('0') },
      { date: '2026-10-21', calls: BigInt('1'), legacyCalls: BigInt('1'), inputTokens: BigInt('1'), outputTokens: BigInt('0') },
    ]) {
      await expect(readPersonalUsage({ $queryRaw: vi.fn().mockResolvedValue([{ ...row, provider: 'openai', model: 'model' }]) }, 'owner-1', 7, new Date('2026-10-28T12:00:00Z'))).rejects.toThrow()
    }
  })
})
