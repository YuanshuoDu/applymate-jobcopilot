import type { Prisma } from '@prisma/client'
import { describe, expect, it, vi } from 'vitest'
import {
  AdminAiUsageTrendWorkLimitError,
  readAdminAiUsageTrendObservations,
  type AdminAiUsageTrendObservationRow,
} from './admin-ai-usage-trend-observations'

const since = new Date('2026-01-01T00:00:00.000Z')
const createdAt = new Date('2026-06-01T00:00:00.000Z')

function observation(index: number): AdminAiUsageTrendObservationRow {
  return {
    id: `row-${String(index).padStart(6, '0')}`,
    created_at: createdAt,
    day: createdAt,
    provider: 'synthetic',
    model: 'synthetic-model',
    status: 'success',
    input_tokens: 1,
    output_tokens: 1,
    estimated_cost_usd: 0,
    usage_observation_schema_version: 'agent-harness.v2.model-usage-observation.v1',
    usage_observation: {},
    usage_observation_is_sql_null: false,
    latency_ms: 1,
  }
}

function queryClient(count: number) {
  const rows = Array.from({ length: count }, (_, index) => observation(index))
  const calls: Array<{ sql: string; values: unknown[]; returned: number }> = []
  const queryRaw = vi.fn(async (sql: string, ...values: unknown[]) => {
    const hasCursor = sql.includes('(created_at, id) > ($2, $3)')
    const cursorCreatedAt = hasCursor ? values[1] as Date : null
    const cursorId = hasCursor ? String(values[2]) : ''
    const limit = Number(values[values.length - 1])
    const page = rows.filter(row => row.created_at >= since && (!hasCursor
      || row.created_at.getTime() > cursorCreatedAt!.getTime()
      || (row.created_at.getTime() === cursorCreatedAt!.getTime() && row.id > cursorId))).slice(0, limit)
    calls.push({ sql, values, returned: page.length })
    return page
  })
  return {
    tx: { $queryRawUnsafe: queryRaw } as unknown as Pick<Prisma.TransactionClient, '$queryRawUnsafe'>,
    calls,
    get returned() { return calls.reduce((sum, call) => sum + call.returned, 0) },
  }
}

describe('readAdminAiUsageTrendObservations', () => {
  it('reads an exact 25,000-row interval and probes with one final overflow row', async () => {
    const fixture = queryClient(25_000)
    let consumed = 0

    const count = await readAdminAiUsageTrendObservations(fixture.tx, since, () => { consumed += 1 })

    expect(count).toBe(25_000)
    expect(consumed).toBe(25_000)
    expect(fixture.returned).toBe(25_000)
    expect(fixture.calls).toHaveLength(51)
    expect(fixture.calls.at(-1)?.values.at(-1)).toBe(1)
    expect(fixture.calls.every(call => call.sql.includes('ORDER BY created_at ASC, id ASC') && !call.sql.includes('OFFSET'))).toBe(true)
    expect(fixture.calls.every(call => Number(call.values.at(-1)) <= 500)).toBe(true)
  })

  it('fails closed after reading only one overflow witness without consuming or returning partial rows', async () => {
    const fixture = queryClient(25_100)
    let consumed = 0

    await expect(readAdminAiUsageTrendObservations(fixture.tx, since, () => { consumed += 1 }))
      .rejects.toBeInstanceOf(AdminAiUsageTrendWorkLimitError)

    expect(consumed).toBe(25_000)
    expect(fixture.returned).toBe(25_001)
    expect(fixture.calls).toHaveLength(51)
    expect(fixture.calls.at(-1)?.returned).toBe(1)
    expect(fixture.calls.at(-1)?.values.at(-1)).toBe(1)
  })
})
