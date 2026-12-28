import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT } from '@jobcopilot/shared'

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(), findFirst: vi.fn(), txFindMany: vi.fn(), findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn(), upsert: vi.fn(),
  transaction: vi.fn(), lock: vi.fn(), sourceFence: vi.fn(),
}))
vi.mock('@/lib/db', () => ({ db: {
  personaFact: { findMany: mocks.findMany, findFirst: mocks.findFirst, findUnique: mocks.findUnique, update: mocks.update, updateMany: mocks.updateMany, upsert: mocks.upsert },
  $transaction: mocks.transaction,
} }))
vi.mock('@/lib/agent/source-material-fence', () => ({ acquireSourceMaterialFence: mocks.sourceFence }))

import {
  confirmPersonaFacts, isPersonaAllowedUse, listConfirmedPersonaFacts, listDiscoveryPersonaFacts, listObjectivePlanningPersonaFacts,
  revokePersonaFact, setDiscoveryPersonaFactConsent, setObjectivePlanningPersonaFactConsent,
} from './persona-facts'

const version = new Date('2026-10-24T12:00:00.000Z')
function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 'fact-1', userId: 'user_1', key: 'notice_period', category: 'work', value: 'One month', normalizedValue: 'one month',
    source: 'manual', evidence: { label: 'Notice period' }, confidence: 1, status: 'confirmed',
    allowedUses: ['form_fill'], consentAt: version, expiresAt: null, revokedAt: null, updatedAt: version,
    ...overrides,
  }
}

describe('persona facts', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(version)
    mocks.findMany.mockReset().mockResolvedValue([]); mocks.findFirst.mockReset(); mocks.txFindMany.mockReset().mockResolvedValue([]); mocks.findUnique.mockReset()
    mocks.update.mockReset().mockResolvedValue({}); mocks.updateMany.mockReset().mockResolvedValue({ count: 1 })
    mocks.upsert.mockReset().mockResolvedValue({}); mocks.lock.mockReset().mockResolvedValue([])
    mocks.lock.mockImplementation((strings: TemplateStringsArray) => Promise.resolve(
      strings.join('').includes('clock_timestamp') ? [{ now: version }] : [{ lock_acquired: '' }]))
    mocks.sourceFence.mockReset().mockResolvedValue(undefined)
    mocks.transaction.mockReset().mockImplementation(async (callback: (tx: never) => unknown) => callback({
      $queryRaw: mocks.lock,
      personaFact: { findMany: mocks.txFindMany, findFirst: mocks.findFirst, findUnique: mocks.findUnique, update: mocks.update, updateMany: mocks.updateMany, upsert: mocks.upsert },
    } as never))
  })
  afterEach(() => vi.useRealTimers())

  it('keeps objective planning out of generic Persona retrieval purposes', () => {
    expect(isPersonaAllowedUse('form_fill')).toBe(true)
    expect(isPersonaAllowedUse('tailor')).toBe(true)
    expect(isPersonaAllowedUse('cover_letter')).toBe(true)
    expect(isPersonaAllowedUse('objective_planning')).toBe(false)
    expect(isPersonaAllowedUse('discovery')).toBe(false)
  })

  it('reads confirmed task facts using owner, purpose and lifetime constraints', async () => {
    await listConfirmedPersonaFacts('user_1', 'tailor')
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ userId: 'user_1', status: 'confirmed', revokedAt: null, allowedUses: { has: 'tailor' } }),
    }))
  })

  it('lists only current, confirmed, same-owner facts for the dedicated consent UI', async () => {
    mocks.findMany.mockResolvedValue([row()])
    const facts = await listDiscoveryPersonaFacts('user_1')
    expect(facts[0]).toMatchObject({ id: 'fact-1', label: 'Notice period', allowedUses: ['form_fill'] })
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ userId: 'user_1', status: 'confirmed', revokedAt: null,
        category: { not: 'planning_instruction' }, OR: expect.any(Array) }),
      orderBy: [{ key: 'asc' }, { id: 'asc' }],
    }))
    expect(mocks.findMany.mock.calls[0]?.[0].where).not.toHaveProperty('allowedUses')
  })

  it('keeps planning instructions out of generic retrieval and discovery consent', async () => {
    const planningInstruction = row({ id: 'instruction-1', key: 'objective_planning_instruction:uuid', category: 'planning_instruction',
      value: 'Prefer concise plans', normalizedValue: 'prefer concise plans', sourceRef: 'source-1', allowedUses: ['objective_planning'] })
    mocks.findMany.mockResolvedValue([row(), planningInstruction])
    const ordinary = await listConfirmedPersonaFacts('user_1')
    const discovery = await listDiscoveryPersonaFacts('user_1')
    expect(ordinary.map(fact => fact.key)).toEqual(['notice_period'])
    expect(discovery.map(fact => fact.id)).toEqual(['fact-1'])
    expect(mocks.findMany.mock.calls[1]?.[0].where.category).toEqual({ not: 'planning_instruction' })
    mocks.findFirst.mockResolvedValue(planningInstruction)
    const consent = await setDiscoveryPersonaFactConsent('user_1', {
      factId: 'instruction-1', key: planningInstruction.key, expectedValue: planningInstruction.value,
      expectedNormalizedValue: planningInstruction.normalizedValue, expectedUpdatedAt: version.toISOString(), enabled: true,
    })
    expect(consent).toEqual({ kind: 'not_found' })
    expect(mocks.updateMany).not.toHaveBeenCalled()
  })

  it('uses the same current-fact projection for objective-planning consent without granting it', async () => {
    mocks.txFindMany.mockResolvedValue([row()])
    const facts = await listObjectivePlanningPersonaFacts('user_1')
    expect(facts[0]?.allowedUses).toEqual(['form_fill'])
    expect(mocks.txFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ userId: 'user_1', status: 'confirmed', revokedAt: null,
        category: { not: 'planning_instruction' }, OR: [{ expiresAt: null }, { expiresAt: { gt: version } }] }),
    }))
  })

  it('uses the Worker database clock so app-ahead time does not hide or block revoking an active objective fact', async () => {
    const databaseNow = new Date(version.getTime() + 1), expiresAt = new Date(version.getTime() + 2)
    vi.setSystemTime(new Date(version.getTime() + 3))
    mocks.lock.mockImplementation((strings: TemplateStringsArray) => Promise.resolve(
      strings.join('').includes('clock_timestamp') ? [{ now: databaseNow }] : [{ lock_acquired: '' }]))
    const granted = row({ allowedUses: ['form_fill', 'objective_planning'], expiresAt })
    mocks.txFindMany.mockResolvedValueOnce([granted])
    const facts = await listObjectivePlanningPersonaFacts('user_1')
    expect(facts.map(fact => fact.id)).toEqual(['fact-1'])
    expect(mocks.txFindMany.mock.calls[0]?.[0].where.OR).toEqual([{ expiresAt: null }, { expiresAt: { gt: databaseNow } }])

    mocks.findFirst.mockResolvedValue(granted)
    const result = await setObjectivePlanningPersonaFactConsent('user_1', {
      factId: granted.id, key: granted.key, expectedValue: granted.value, expectedNormalizedValue: granted.normalizedValue,
      expectedUpdatedAt: granted.updatedAt.toISOString(), enabled: false,
    })
    expect(result.kind).toBe('updated')
    expect(mocks.updateMany.mock.calls.at(-1)?.[0].where).not.toHaveProperty('OR')
  })

  it('uses the Worker database clock for objective grant expiry checks when the app clock is ahead', async () => {
    const databaseNow = new Date(version.getTime() + 1), expiresAt = new Date(version.getTime() + 2)
    vi.setSystemTime(new Date(version.getTime() + 3))
    mocks.lock.mockImplementation((strings: TemplateStringsArray) => Promise.resolve(
      strings.join('').includes('clock_timestamp') ? [{ now: databaseNow }] : [{ lock_acquired: '' }]))
    mocks.findFirst.mockResolvedValue(row({ expiresAt, allowedUses: ['form_fill'] }))
    const result = await setObjectivePlanningPersonaFactConsent('user_1', {
      factId: 'fact-1', key: 'notice_period', expectedValue: 'One month', expectedNormalizedValue: 'one month',
      expectedUpdatedAt: version.toISOString(), enabled: true,
    })
    expect(result.kind).toBe('updated')
    expect(mocks.updateMany.mock.calls[0]?.[0].where.OR).toEqual([{ expiresAt: null }, { expiresAt: { gt: databaseNow } }])
  })

  it('sanitizes objective consent clock and list-query failures', async () => {
    const secret = new Error('private database details')
    mocks.txFindMany.mockRejectedValue(secret)
    await expect(listObjectivePlanningPersonaFacts('user_1')).rejects.toMatchObject({
      code: 'objective_planning_capacity_unavailable', status: 503,
    })
    mocks.txFindMany.mockReset().mockResolvedValue([])
    mocks.lock.mockImplementation((strings: TemplateStringsArray) => strings.join('').includes('clock_timestamp')
      ? Promise.reject(secret) : Promise.resolve([{ lock_acquired: '' }]))
    await expect(listObjectivePlanningPersonaFacts('user_1')).rejects.toMatchObject({
      code: 'objective_planning_capacity_unavailable', status: 503,
    })
    mocks.findFirst.mockResolvedValue(row({ allowedUses: ['form_fill'] }))
    let caught: unknown
    try { await setObjectivePlanningPersonaFactConsent('user_1', {
      factId: 'fact-1', key: 'notice_period', expectedValue: 'One month', expectedNormalizedValue: 'one month',
      expectedUpdatedAt: version.toISOString(), enabled: true,
    }) } catch (error) { caught = error }
    expect(caught).toMatchObject({ code: 'objective_planning_capacity_unavailable', status: 503 })
    expect(String(caught)).not.toContain('private database details')
  })

  it('keeps new facts default-off by leaving allowedUses to the existing database default', async () => {
    mocks.findUnique.mockResolvedValue(null)
    await confirmPersonaFacts('user_1', [{ key: 'target_location', label: 'Location', value: 'Dublin', category: 'preferences', confidence: 1, source: 'manual', updatedAt: '' }])
    expect(mocks.upsert.mock.calls[0]?.[0].create).not.toHaveProperty('allowedUses')
  })

  it('locks generic fact writes and preserves active same-value discovery consent', async () => {
    mocks.findUnique.mockResolvedValue(row({ allowedUses: ['form_fill', 'discovery', 'objective_planning'] }))
    await confirmPersonaFacts('user_1', [{ key: 'notice_period', label: 'Notice period', value: 'One month', category: 'work', confidence: 1, source: 'manual', updatedAt: '' }])
    const [query, userId] = mocks.lock.mock.calls[0] as [TemplateStringsArray, string]
    expect(query.join('?')).toContain("pg_advisory_xact_lock(hashtextextended('applymate:persona-facts:' || ?::text, 0))::text AS lock_acquired")
    expect(userId).toBe('user_1')
    expect(mocks.upsert.mock.calls[0]?.[0].update.allowedUses).toEqual(['form_fill', 'discovery', 'objective_planning'])
  })

  it('projects repeated same-key confirmation timestamps in sequential write order', async () => {
    const existing = row({ allowedUses: ['form_fill', 'objective_planning'] })
    mocks.txFindMany.mockReset().mockResolvedValueOnce([existing]).mockResolvedValueOnce([])
      .mockResolvedValueOnce([]).mockResolvedValueOnce([])
    mocks.findUnique.mockResolvedValueOnce(existing).mockResolvedValueOnce({ ...existing, updatedAt: new Date(version.getTime() + 1) })
    const field = { key: existing.key, label: 'Notice period', value: existing.value, category: existing.category,
      confidence: 1, source: 'manual', updatedAt: '' }

    await confirmPersonaFacts('user_1', [field, field])

    expect(mocks.upsert).toHaveBeenCalledTimes(2)
    expect(mocks.upsert.mock.calls.map(call => call[0].update.updatedAt)).toEqual([
      new Date(version.getTime() + 1), new Date(version.getTime() + 2),
    ])
  })

  it('takes the shared source fence before the persona lock in every writer transaction', async () => {
    mocks.findUnique.mockResolvedValue(null)
    mocks.findFirst.mockResolvedValue(row({ allowedUses: ['form_fill'] }))
    mocks.txFindMany.mockReset().mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([row()])

    await confirmPersonaFacts('user_1', [{ key: 'notice_period', label: 'Notice period', value: 'One month', category: 'work', confidence: 1, source: 'manual', updatedAt: '' }])
    await setDiscoveryPersonaFactConsent('user_1', {
      factId: 'fact-1', key: 'notice_period', expectedValue: 'One month', expectedNormalizedValue: 'one month',
      expectedUpdatedAt: version.toISOString(), enabled: true,
    })
    await setObjectivePlanningPersonaFactConsent('user_1', {
      factId: 'fact-1', key: 'notice_period', expectedValue: 'One month', expectedNormalizedValue: 'one month',
      expectedUpdatedAt: version.toISOString(), enabled: true,
    })
    await revokePersonaFact('user_1', 'notice_period')

    expect(mocks.sourceFence).toHaveBeenCalledTimes(4)
    expect(mocks.sourceFence.mock.calls.map((call) => call[1])).toEqual([['user_1'], ['user_1'], ['user_1'], ['user_1']])
    const advisoryLocks = mocks.lock.mock.calls.map((call, index) => ({ sql: call[0].join(''), order: mocks.lock.mock.invocationCallOrder[index]! }))
      .filter(call => call.sql.includes('pg_advisory_xact_lock'))
    expect(advisoryLocks).toHaveLength(4)
    for (let index = 0; index < 4; index += 1) {
      expect(mocks.sourceFence.mock.invocationCallOrder[index]!).toBeLessThan(advisoryLocks[index]!.order)
    }
    expect(mocks.upsert).toHaveBeenCalledTimes(1)
    expect(mocks.updateMany).toHaveBeenCalledTimes(3)
  })

  it('propagates a source-fence failure before persona locks or fact writes', async () => {
    const operations = [
      () => confirmPersonaFacts('user_1', [{ key: 'notice_period', label: 'Notice period', value: 'One month', category: 'work', confidence: 1, source: 'manual', updatedAt: '' }]),
      () => setDiscoveryPersonaFactConsent('user_1', {
        factId: 'fact-1', key: 'notice_period', expectedValue: 'One month', expectedNormalizedValue: 'one month',
        expectedUpdatedAt: version.toISOString(), enabled: true,
      }),
      () => setObjectivePlanningPersonaFactConsent('user_1', {
        factId: 'fact-1', key: 'notice_period', expectedValue: 'One month', expectedNormalizedValue: 'one month',
        expectedUpdatedAt: version.toISOString(), enabled: true,
      }),
      () => revokePersonaFact('user_1', 'notice_period'),
    ]

    for (const operation of operations) {
      const fenceError = new Error('fence unavailable')
      mocks.sourceFence.mockRejectedValueOnce(fenceError)
      await expect(operation()).rejects.toBe(fenceError)
    }

    expect(mocks.lock).not.toHaveBeenCalled()
    expect(mocks.upsert).not.toHaveBeenCalled()
    expect(mocks.update).not.toHaveBeenCalled()
    expect(mocks.updateMany).not.toHaveBeenCalled()
  })

  it('does not resurrect revoked discovery on a same-millisecond generic save and advances the version', async () => {
    mocks.findUnique.mockResolvedValue(row({ status: 'revoked', revokedAt: version, allowedUses: ['form_fill', 'discovery', 'objective_planning'] }))
    await confirmPersonaFacts('user_1', [{ key: 'notice_period', label: 'Notice period', value: 'One month', category: 'work', confidence: 1, source: 'manual', updatedAt: '' }])
    const update = mocks.upsert.mock.calls[0]?.[0].update
    expect(update.allowedUses).toEqual(['form_fill'])
    expect(update.updatedAt.getTime()).toBe(version.getTime() + 1)
  })

  it('does not preserve objective-planning consent when the existing fact has expired', async () => {
    mocks.findUnique.mockResolvedValue(row({ expiresAt: new Date(version.getTime() - 1), allowedUses: ['form_fill', 'objective_planning'] }))
    await confirmPersonaFacts('user_1', [{ key: 'notice_period', label: 'Notice period', value: 'One month', category: 'work', confidence: 1, source: 'manual', updatedAt: '' }])
    expect(mocks.upsert.mock.calls[0]?.[0].update.allowedUses).toEqual(['form_fill'])
  })

  it('does not carry consent onto a replacement value with the same normalized key', async () => {
    mocks.findUnique.mockResolvedValue(row({ value: 'one month', allowedUses: ['form_fill', 'discovery', 'objective_planning'] }))
    await confirmPersonaFacts('user_1', [{ key: 'notice_period', label: 'Notice period', value: 'One month', category: 'work', confidence: 1, source: 'manual', updatedAt: '' }])
    expect(mocks.upsert.mock.calls[0]?.[0].update.allowedUses).toEqual(['form_fill'])
  })

  it('CAS-grants only an exact current fact and preserves other purposes', async () => {
    mocks.findFirst.mockResolvedValue(row({ allowedUses: ['form_fill', 'tailor', 'discovery'] }))
    const result = await setObjectivePlanningPersonaFactConsent('user_1', {
      factId: 'fact-1', key: 'notice_period', expectedValue: 'One month', expectedNormalizedValue: 'one month',
      expectedUpdatedAt: version.toISOString(), enabled: true,
    })
    expect(result.kind).toBe('updated')
    if (result.kind === 'updated') expect(result.fact.allowedUses).toEqual(['form_fill', 'tailor', 'discovery', 'objective_planning'])
    expect(mocks.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 'fact-1', userId: 'user_1', value: 'One month', updatedAt: version }),
      data: { allowedUses: ['form_fill', 'tailor', 'discovery', 'objective_planning'], updatedAt: new Date(version.getTime() + 1) },
    }))
  })

  it('grants objective planning alone without implicitly granting discovery', async () => {
    mocks.findFirst.mockResolvedValue(row({ allowedUses: ['form_fill'] }))
    const result = await setObjectivePlanningPersonaFactConsent('user_1', {
      factId: 'fact-1', key: 'notice_period', expectedValue: 'One month', expectedNormalizedValue: 'one month',
      expectedUpdatedAt: version.toISOString(), enabled: true,
    })
    expect(result.kind).toBe('updated')
    if (result.kind === 'updated') expect(result.fact.allowedUses).toEqual(['form_fill', 'objective_planning'])
  })

  it('rejects a new objective grant that would exceed the shared fact limit without writing', async () => {
    mocks.findFirst.mockResolvedValue(row({ allowedUses: ['form_fill'] }))
    mocks.txFindMany.mockResolvedValue(Array.from({ length: 32 }, (_, index) => row({ id: `other-fact-${index}`, key: `key-${index}`,
      value: `value-${index}`, normalizedValue: `value-${index}`, allowedUses: ['objective_planning'] })))
    const result = await setObjectivePlanningPersonaFactConsent('user_1', {
      factId: 'fact-1', key: 'notice_period', expectedValue: 'One month', expectedNormalizedValue: 'one month',
      expectedUpdatedAt: version.toISOString(), enabled: true,
    })
    expect(result).toEqual({ kind: 'capacity_exceeded' })
    expect(mocks.updateMany).not.toHaveBeenCalled()
  })

  it('uses database time for objective expiry and application time for generic confirmation timestamps', async () => {
    const expiresAt = new Date(version.getTime() + 1), databaseNow = new Date(version.getTime() + 2)
    mocks.lock.mockImplementation((strings: TemplateStringsArray) => Promise.resolve(
      strings.join('').includes('clock_timestamp') ? [{ now: databaseNow }] : [{ lock_acquired: '' }]))
    mocks.txFindMany.mockReset().mockResolvedValueOnce([row({ expiresAt, allowedUses: ['form_fill', 'objective_planning'] })])
      .mockResolvedValueOnce([]).mockResolvedValueOnce([])
    mocks.findUnique.mockResolvedValue(row({ expiresAt, allowedUses: ['form_fill', 'objective_planning'] }))
    await confirmPersonaFacts('user_1', [{ key: 'notice_period', label: 'Notice period', value: 'One month', category: 'work', confidence: 1, source: 'manual', updatedAt: '' }])
    const update = mocks.upsert.mock.calls[0]?.[0].update
    expect(update.allowedUses).toEqual(['form_fill'])
    expect(update.updatedAt).toEqual(new Date(version.getTime() + 1))
    expect(update.consentAt).toEqual(version)
  })

  it.each([
    { appOffset: 0, databaseOffset: 2, expected: ['form_fill', 'discovery'] },
    { appOffset: 2, databaseOffset: 0, expected: ['form_fill', 'objective_planning'] },
  ])('keeps discovery and objective expiry checks on their respective clocks ($appOffset/$databaseOffset)', async ({ appOffset, databaseOffset, expected }) => {
    const applicationNow = new Date(version.getTime() + appOffset)
    vi.setSystemTime(applicationNow)
    const expiresAt = new Date(version.getTime() + 1), databaseNow = new Date(version.getTime() + databaseOffset)
    mocks.lock.mockImplementation((strings: TemplateStringsArray) => Promise.resolve(
      strings.join('').includes('clock_timestamp') ? [{ now: databaseNow }] : [{ lock_acquired: '' }]))
    const previous = row({ expiresAt, allowedUses: ['form_fill', 'discovery', 'objective_planning'] })
    const superseded = row({ id: 'superseded-fact', normalizedValue: 'old value', value: 'Old value' })
    mocks.txFindMany.mockReset().mockResolvedValueOnce([previous]).mockResolvedValueOnce([]).mockResolvedValueOnce([superseded])
    mocks.findUnique.mockResolvedValue(previous)
    await confirmPersonaFacts('user_1', [{ key: 'notice_period', label: 'Notice period', value: 'One month', category: 'work', confidence: 1, source: 'manual', updatedAt: '' }])
    const update = mocks.upsert.mock.calls[0]?.[0].update
    expect(update.allowedUses).toEqual(expected)
    expect(update.consentAt).toEqual(applicationNow)
    expect(update.updatedAt).toEqual(previous.updatedAt.getTime() >= applicationNow.getTime()
      ? new Date(previous.updatedAt.getTime() + 1) : applicationNow)
    expect(mocks.update.mock.calls[0]?.[0].data.updatedAt).toEqual(superseded.updatedAt.getTime() >= applicationNow.getTime()
      ? new Date(superseded.updatedAt.getTime() + 1) : applicationNow)
  })

  it('keeps an existing identical objective grant idempotent without reading capacity facts under overflow', async () => {
    const existing = row({ allowedUses: ['form_fill', 'objective_planning'] })
    mocks.findFirst.mockResolvedValue(existing)
    mocks.txFindMany.mockResolvedValue(Array.from({ length: OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT + 1 }, (_, index) => row({
      id: `overflow-fact-${index}`, key: `overflow-key-${index}`, value: `value-${index}`, normalizedValue: `value-${index}`,
      allowedUses: ['objective_planning'],
    })))

    const result = await setObjectivePlanningPersonaFactConsent('user_1', {
      factId: existing.id, key: existing.key, expectedValue: existing.value, expectedNormalizedValue: existing.normalizedValue,
      expectedUpdatedAt: existing.updatedAt.toISOString(), enabled: true,
    })

    expect(result).toMatchObject({ kind: 'updated', fact: { allowedUses: ['form_fill', 'objective_planning'] } })
    expect(mocks.txFindMany).not.toHaveBeenCalled()
    expect(mocks.updateMany).not.toHaveBeenCalled()
  })

  it('revokes objective-planning purpose independently while preserving discovery and other uses', async () => {
    mocks.findFirst.mockResolvedValue(row({ allowedUses: ['form_fill', 'discovery', 'objective_planning'] }))
    const result = await setObjectivePlanningPersonaFactConsent('user_1', {
      factId: 'fact-1', key: 'notice_period', expectedValue: 'One month', expectedNormalizedValue: 'one month',
      expectedUpdatedAt: version.toISOString(), enabled: false,
    })
    expect(result.kind).toBe('updated')
    if (result.kind === 'updated') expect(result.fact.allowedUses).toEqual(['form_fill', 'discovery'])
    expect(mocks.updateMany.mock.calls[0]?.[0].data).toEqual({
      allowedUses: ['form_fill', 'discovery'], updatedAt: new Date(version.getTime() + 1),
    })
  })

  it('purpose-only revoke removes discovery while preserving other allowed uses', async () => {
    mocks.findFirst.mockResolvedValue(row({ allowedUses: ['form_fill', 'tailor', 'discovery'] }))
    const result = await setDiscoveryPersonaFactConsent('user_1', {
      factId: 'fact-1', key: 'notice_period', expectedValue: 'One month', expectedNormalizedValue: 'one month',
      expectedUpdatedAt: version.toISOString(), enabled: false,
    })
    expect(result.kind).toBe('updated')
    if (result.kind === 'updated') expect(result.fact.allowedUses).toEqual(['form_fill', 'tailor'])
    expect(mocks.updateMany.mock.calls[0]?.[0].data).toEqual({
      allowedUses: ['form_fill', 'tailor'], updatedAt: new Date(version.getTime() + 1),
    })
  })

  it('rejects expired or revoked rows even when their value version matches', async () => {
    for (const changed of [
      { expiresAt: new Date(version.getTime() - 1) },
      { status: 'revoked', revokedAt: version },
    ]) {
      mocks.findFirst.mockResolvedValueOnce(row(changed))
      const result = await setObjectivePlanningPersonaFactConsent('user_1', {
        factId: 'fact-1', key: 'notice_period', expectedValue: 'One month', expectedNormalizedValue: 'one month',
        expectedUpdatedAt: version.toISOString(), enabled: true,
      })
      expect(result).toEqual({ kind: 'stale' })
    }
    expect(mocks.updateMany).not.toHaveBeenCalled()
  })

  it('rejects a stale grant after a same-millisecond revoke/version change', async () => {
    mocks.findFirst.mockResolvedValue(row({ updatedAt: new Date(version.getTime() + 1), allowedUses: ['form_fill'] }))
    const result = await setObjectivePlanningPersonaFactConsent('user_1', {
      factId: 'fact-1', key: 'notice_period', expectedValue: 'One month', expectedNormalizedValue: 'one month',
      expectedUpdatedAt: version.toISOString(), enabled: true,
    })
    expect(result).toEqual({ kind: 'stale' })
    expect(mocks.updateMany).not.toHaveBeenCalled()
  })

  it('returns not-found for a missing or foreign owner fact', async () => {
    mocks.findFirst.mockResolvedValue(null)
    const result = await setObjectivePlanningPersonaFactConsent('user_1', {
      factId: 'foreign-fact', key: 'notice_period', expectedValue: 'One month', expectedNormalizedValue: 'one month',
      expectedUpdatedAt: version.toISOString(), enabled: true,
    })
    expect(result).toEqual({ kind: 'not_found' })
    expect(mocks.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'foreign-fact', userId: 'user_1' } }))
  })

  it('full key revocation clears discovery, preserves the other-purpose audit, and advances version', async () => {
    mocks.txFindMany.mockResolvedValue([row({ allowedUses: ['form_fill', 'discovery', 'objective_planning'] })])
    await revokePersonaFact('user_1', 'notice_period')
    expect(mocks.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'revoked', allowedUses: ['form_fill'], updatedAt: new Date(version.getTime() + 1) }),
    }))
  })
})
