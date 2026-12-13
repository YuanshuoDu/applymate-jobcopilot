import { describe, expect, it, vi } from 'vitest'
import { Prisma } from '@prisma/client'
import { readPersonalUsageObservationGroups, type UsageQueryClient } from './personal-usage-observation-reader'

const version = 'agent-harness.v2.model-usage-observation.v1'
const from = new Date('2026-10-22T00:00:00.000Z')
const to = new Date('2026-10-29T00:00:00.000Z')
const group = { date: '2026-10-28', provider: 'provider', model: 'model', expectedRows: 251 }

function observedRow(index: number) {
  return {
    id: `event-${String(index).padStart(3, '0')}`,
    createdAt: '2026-10-28 11:00:00.000', date: group.date, provider: group.provider, model: group.model,
    inputTokens: 1, outputTokens: 0, estimatedCostUsd: 99.5, usageObservationSchemaVersion: version,
    usageObservation: { schemaVersion: version, inputTokens: { kind: 'known', value: 1 },
      outputTokens: { kind: 'unknown', reason: 'provider_omitted' }, cost: { kind: 'unknown', reason: 'provider_omitted' } },
    usageObservationIsSqlNull: false,
  }
}

function mockReader(responses: unknown[]) {
  const statements: Prisma.Sql[] = []
  const client: UsageQueryClient = { $queryRaw: async <T,>(statement: Prisma.Sql): Promise<T> => {
    statements.push(statement)
    return (responses.shift() ?? []) as unknown as T
  } }
  return { client, statements }
}

describe('owner usage observation keyset reader', () => {
  it('uses the stable timestamp/id key across a page boundary with tied timestamps', async () => {
    const mock = mockReader([Array.from({ length: 250 }, (_, index) => observedRow(index)), [observedRow(250)], []])
    const result = await readPersonalUsageObservationGroups(mock.client, 'owner-1', from, to, [group])
    const aggregate = result.get(JSON.stringify([group.date, group.provider, group.model]))
    expect(aggregate).toMatchObject({ calls: 251, inputTokens: { knownTotal: 251, unknownCount: 0 },
      outputTokens: { knownTotal: 0, unknownCount: 251 }, totalTokens: { knownTotal: 0, unknownCount: 251 },
      cost: { knownTotal: 0, unknownCount: 251 } })
    expect(mock.statements).toHaveLength(2)
    expect(mock.statements[0].text).toContain('usage_observation IS NULL AS "usageObservationIsSqlNull"')
    expect(mock.statements[0].text).toContain('WHERE user_id = $1')
    expect(mock.statements[0].text).toContain("status IN ('success', 'error')")
    expect(mock.statements[0].text).toContain("feature_key <> 'providerTest'")
    expect(mock.statements[0].text).toContain('ORDER BY created_at ASC, id COLLATE "C" ASC')
    expect(mock.statements[1].text).toContain('(created_at, id COLLATE "C") >')
    expect(mock.statements[1].values).toContain('event-249')
    expect(mock.statements.every(statement => statement.values.includes('owner-1'))).toBe(true)
  })

  it('merges finite fractional observation costs without using numeric placeholders', async () => {
    const base = observedRow(0)
    const fractional = { ...base, usageObservation: { ...base.usageObservation,
      cost: { kind: 'known', value: 0.25, source: 'adapter_estimate' } } }
    const partial = { ...observedRow(1), estimatedCostUsd: 0.75 }
    const result = await readPersonalUsageObservationGroups(mockReader([[fractional, partial], []]).client, 'owner-1', from, to,
      [{ ...group, expectedRows: 2 }])
    expect(result.get(JSON.stringify([group.date, group.provider, group.model]))?.cost)
      .toEqual({ knownTotal: 0.25, unknownCount: 1 })
  })

  it('rejects fractional cost overflow across keyset pages', async () => {
    const base = observedRow(0)
    const maxCost = { ...base, usageObservation: { ...base.usageObservation,
      cost: { kind: 'known', value: Number.MAX_VALUE, source: 'adapter_estimate' } } }
    const nextMaxCost = { ...maxCost, id: 'event-250', createdAt: '2026-10-28 11:00:01.000' }
    const firstPage = [maxCost, ...Array.from({ length: 249 }, (_, index) => observedRow(index + 1))]
    await expect(readPersonalUsageObservationGroups(mockReader([firstPage, [nextMaxCost]]).client, 'owner-1', from, to,
      [group])).rejects.toThrow('Invalid usage aggregate')
  })

  it('does not confuse JSON null with SQL NULL and fails page-count mismatches closed', async () => {
    const jsonNull = { ...observedRow(0), usageObservationSchemaVersion: null, usageObservation: null, usageObservationIsSqlNull: false }
    const result = await readPersonalUsageObservationGroups(mockReader([[jsonNull], []]).client, 'owner-1', from, to,
      [{ ...group, expectedRows: 1 }])
    expect(result.get(JSON.stringify([group.date, group.provider, group.model]))).toMatchObject({
      inputTokens: { knownTotal: 0, unknownCount: 1 }, outputTokens: { knownTotal: 0, unknownCount: 1 },
    })

    await expect(readPersonalUsageObservationGroups(mockReader([[]]).client, 'owner-1', from, to,
      [{ ...group, expectedRows: 1 }])).rejects.toThrow('Usage rows changed during read')
  })

  it('does not scan pages when the aggregate proves no observed rows exist', async () => {
    const query = vi.fn()
    const client: UsageQueryClient = { $queryRaw: async <T,>(statement: Prisma.Sql): Promise<T> => {
      query(statement)
      return [] as unknown as T
    } }
    const result = await readPersonalUsageObservationGroups(client, 'owner-1', from, to,
      [{ ...group, expectedRows: 0 }])
    expect(result.size).toBe(0)
    expect(query).not.toHaveBeenCalled()
  })
})
