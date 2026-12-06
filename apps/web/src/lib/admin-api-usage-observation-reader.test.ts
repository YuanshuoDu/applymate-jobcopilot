import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Prisma } from '@prisma/client'
import { MODEL_USAGE_OBSERVATION_SCHEMA_VERSION } from '@jobcopilot/agent-model'
import {
  ADMIN_USAGE_OBSERVATION_MAX_ROWS,
  ADMIN_USAGE_OBSERVATION_PAGE_SIZE,
  AdminUsageReadUnavailableError,
  legacyAdminUsageGroup,
  readAdminUsageObservations,
} from './admin-api-usage-observation-reader'

const now = new Date('2026-12-06T12:00:00.000Z')
const version = MODEL_USAGE_OBSERVATION_SCHEMA_VERSION

function row(id: string, patch: Record<string, unknown> = {}) {
  return {
    id, createdAt: new Date('2026-12-06T10:00:00.000Z'), day: new Date('2026-12-06T00:00:00.000Z'),
    userId: 'private-user', provider: 'private-provider', model: 'private-model', featureKey: 'agent',
    runtime: 'worker', credentialSource: 'platform', inputTokens: 1, outputTokens: 2, estimatedCostUsd: 0.25,
    usageObservationSchemaVersion: version,
    usageObservation: {
      schemaVersion: version,
      inputTokens: { kind: 'known', value: 1 }, outputTokens: { kind: 'known', value: 2 },
      cost: { kind: 'known', value: 0.25, source: 'adapter_estimate' },
    },
    usageObservationIsSqlNull: false, latencyMs: 5, status: 'success', ...patch,
  }
}

function fakeTx(responses: unknown[]) {
  const statements: Array<{ text: string; values: unknown[] }> = []
  const query = vi.fn(async (template: TemplateStringsArray, ...values: unknown[]) => {
    const built = Prisma.sql(template, ...(values as never[]))
    statements.push({ text: built.text, values: built.values })
    const next = responses.shift()
    if (next instanceof Error) throw next
    return next
  })
  return { tx: { $queryRaw: query } as unknown as Prisma.TransactionClient, query, statements }
}

describe('admin API usage observation reader', () => {
  beforeEach(() => vi.restoreAllMocks())

  it('walks tied timestamps with a stable C-collated keyset and aggregates only bounded pages', async () => {
    const first = Array.from({ length: ADMIN_USAGE_OBSERVATION_PAGE_SIZE }, (_, index) => row(`event-${String(index).padStart(3, '0')}`))
    const last = row('event-250', { status: 'error', usageObservation: null, usageObservationIsSqlNull: false })
    const { tx, statements } = fakeTx([[{ count: 251 }], first, [last]])
    const result = await readAdminUsageObservations(tx, {
      since: new Date('2026-12-01T00:00:00.000Z'), provider: 'private-provider', selectedUserId: 'private-user',
      now, quotas: [{ id: 'quota-1', category: 'ai', provider: 'private-provider', metric: 'cost_usd', period: 'week', resetDay: 1 }],
    })

    expect(result.scannedRows).toBe(251)
    expect(result.summary.usage).toMatchObject({ calls: 251, inputTokens: { knownTotal: 250, unknownCount: 1 }, outputTokens: { knownTotal: 500, unknownCount: 1 }, totalTokens: { knownTotal: 750, unknownCount: 1 }, cost: { knownTotal: 62.5, unknownCount: 1 } })
    expect(result.summary.errors).toBe(1)
    expect(result.providers.get(JSON.stringify(['private-provider', 'private-model', 'platform']))?.usage.calls).toBe(251)
    expect(result.users.get('private-user')?.usage.calls).toBe(251)
    expect(result.details.get(JSON.stringify(['private-user', 'private-provider', 'private-model', 'agent', 'worker', 'platform']))?.usage.calls).toBe(251)
    expect(result.quotas.get('quota-1')?.usage.calls).toBe(251)
    expect(statements[0].text).toContain('(usage_observation_schema_version IS NOT NULL OR usage_observation IS NOT NULL)')
    expect(statements[1].text).toContain('(usage_observation IS NULL) AS "usageObservationIsSqlNull"')
    expect(statements[1].text).toContain('ORDER BY created_at ASC, id COLLATE "C" ASC')
    expect(statements[2].text).toContain('(created_at, id COLLATE "C") >')
    expect(statements[1].values).toContain(ADMIN_USAGE_OBSERVATION_PAGE_SIZE)
  })

  it('refuses a row count beyond the bounded scan cap before loading page data', async () => {
    const { tx, query } = fakeTx([[{ count: ADMIN_USAGE_OBSERVATION_MAX_ROWS + 1 }]])
    await expect(readAdminUsageObservations(tx, { since: now, now, quotas: [] })).rejects.toBeInstanceOf(AdminUsageReadUnavailableError)
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('rejects pagination that cannot reconcile to the same snapshot count', async () => {
    const { tx } = fakeTx([[{ count: 2 }], [row('event-1')], []])
    await expect(readAdminUsageObservations(tx, { since: now, now, quotas: [] })).rejects.toBeInstanceOf(AdminUsageReadUnavailableError)
  })

  it('fails closed on database/page errors without returning partial aggregates', async () => {
    const { tx } = fakeTx([[{ count: 1 }], new Error('private database detail')])
    await expect(readAdminUsageObservations(tx, { since: now, now, quotas: [] }))
      .rejects.toThrow('Admin usage observations are unavailable')
  })

  it('fails closed when a legacy row-level invalid count would be hidden by an aggregate sum', () => {
    expect(() => legacyAdminUsageGroup({ calls: 2, errors: 0, latencyTotal: 1, inputTokens: 0, outputTokens: 0, cost: 0.1, lastEventAt: null,
      invalidInputRows: 1, invalidOutputRows: 1, invalidCostRows: 1 })).toThrow(AdminUsageReadUnavailableError)
  })
})
