import { db } from '@/lib/db'
import { acquireSourceMaterialFence } from '@/lib/agent/source-material-fence'
import { Prisma } from '@prisma/client'
import { randomUUID } from 'node:crypto'
import type { PersonaField } from '@/lib/persona'
import { parseObjectivePlanningInstructionBinding } from '@/lib/agent/session/objective-planning-instruction-source-binding'
import { checkObjectivePlanningPersonaCapacity, checkObjectivePlanningPersonaFactConfirmCapacity, ObjectivePlanningPersonaCapacityError,
  readCurrentObjectivePlanningPersonaFacts, readObjectivePlanningPersonaDatabaseNow } from './objective-planning-persona-capacity'

export type PersonaAllowedUse = 'form_fill' | 'tailor' | 'cover_letter'
type PersonaConsentPurpose = 'discovery' | 'objective_planning'
export type DiscoveryPersonaFact = {
  id: string
  key: string
  category: string
  label: string
  value: string
  normalizedValue: string
  source: string
  allowedUses: string[]
  updatedAt: string
  expiresAt: string | null
}
export type DiscoveryPersonaFactConsentInput = {
  factId: string; key: string; expectedValue: string; expectedNormalizedValue: string
  expectedUpdatedAt: string; enabled: boolean
}
export type DiscoveryPersonaFactConsentResult =
  | { kind: 'updated'; fact: DiscoveryPersonaFact }
  | { kind: 'stale' }
  | { kind: 'not_found' }
export type ObjectivePlanningPersonaFact = DiscoveryPersonaFact
export type ObjectivePlanningPersonaFactConsentInput = DiscoveryPersonaFactConsentInput
export type ObjectivePlanningPersonaFactConsentResult = DiscoveryPersonaFactConsentResult | { kind: 'capacity_exceeded' }
type FactTransaction = Prisma.TransactionClient
export const OBJECTIVE_PLANNING_INSTRUCTION_CATEGORY = 'planning_instruction'
export const OBJECTIVE_PLANNING_INSTRUCTION_KEY_PREFIX = 'objective_planning_instruction:'
export type ObjectivePlanningInstructionFact = {
  id: string; userId: string; key: string; category: string; value: string; normalizedValue: string; source: string
  sourceRef: string | null; evidence: unknown; allowedUses: string[]; status: string; revokedAt: Date | null; expiresAt: Date | null
  consentAt: Date | null; createdAt: Date; updatedAt: Date
}
export function newObjectivePlanningInstructionKey(): string { return OBJECTIVE_PLANNING_INSTRUCTION_KEY_PREFIX + randomUUID() }
export function isObjectivePlanningInstructionFact(row: ObjectivePlanningInstructionFact): boolean {
  return row.category === OBJECTIVE_PLANNING_INSTRUCTION_CATEGORY && row.source === 'manual'
    && new RegExp('^' + OBJECTIVE_PLANNING_INSTRUCTION_KEY_PREFIX + '[0-9a-f-]{36}$', 'iu').test(row.key)
    && Array.isArray(row.allowedUses) && row.allowedUses.every(use => use === 'objective_planning')
    && parseObjectivePlanningInstructionBinding(row.evidence, row.sourceRef) !== null
}
export function isPersonaAllowedUse(value: string | null): value is PersonaAllowedUse {
  return value === 'form_fill' || value === 'tailor' || value === 'cover_letter'
}
export function normalizePersonaFactValue(value: string) { return value.trim().toLowerCase() }
export function nextPersonaFactVersion(previous: Date | null, now = new Date()): Date {
  return previous && previous.getTime() >= now.getTime() ? new Date(previous.getTime() + 1) : now
}
export async function lockPersonaFacts(tx: FactTransaction, userId: string) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended('applymate:persona-facts:' || ${userId}::text, 0))::text AS lock_acquired`
}

function toField(fact: {
  key: string; category: string; value: string; confidence: number; source: string; updatedAt: Date; consentAt: Date | null; evidence: unknown
}): PersonaField {
  const evidence = fact.evidence && typeof fact.evidence === 'object' ? fact.evidence as { label?: unknown } : null
  return {
    key: fact.key, category: fact.category, value: fact.value, confidence: fact.confidence,
    source: fact.source, label: typeof evidence?.label === 'string' ? evidence.label : fact.key,
    updatedAt: fact.updatedAt.toISOString(), consentAt: fact.consentAt?.toISOString(),
  }
}
function toDiscoveryFact(fact: {
  id: string; key: string; category: string; value: string; normalizedValue: string; source: string
  evidence: unknown; allowedUses: string[]; updatedAt: Date; expiresAt: Date | null
}): DiscoveryPersonaFact {
  const evidence = fact.evidence && typeof fact.evidence === 'object' ? fact.evidence as { label?: unknown } : null
  return {
    id: fact.id, key: fact.key, category: fact.category,
    label: typeof evidence?.label === 'string' ? evidence.label : fact.key,
    value: fact.value, normalizedValue: fact.normalizedValue, source: fact.source,
    allowedUses: [...fact.allowedUses], updatedAt: fact.updatedAt.toISOString(),
    expiresAt: fact.expiresAt?.toISOString() ?? null,
  }
}
/** Fast exact-lookup source: confirmed, unexpired and non-revoked facts only. */
export async function listConfirmedPersonaFacts(userId: string, allowedUse?: PersonaAllowedUse, client: typeof db = db): Promise<PersonaField[]> {
  const now = new Date()
  const facts = await client.personaFact.findMany({
    where: {
      userId, status: 'confirmed', revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      category: { not: OBJECTIVE_PLANNING_INSTRUCTION_CATEGORY },
      ...(allowedUse ? { allowedUses: { has: allowedUse } } : {}),
    },
    orderBy: { updatedAt: 'desc' },
  })
  return facts.filter(fact => fact.category !== OBJECTIVE_PLANNING_INSTRUCTION_CATEGORY).map(toField)
}
/** Consent UI source; never merges legacy profile fields or non-current facts. */
export async function listDiscoveryPersonaFacts(userId: string, client: typeof db = db): Promise<DiscoveryPersonaFact[]> {
  const facts = await client.personaFact.findMany({
    where: { userId, status: 'confirmed', revokedAt: null, category: { not: OBJECTIVE_PLANNING_INSTRUCTION_CATEGORY },
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
    orderBy: [{ key: 'asc' }, { id: 'asc' }],
    select: { id: true, key: true, category: true, value: true, normalizedValue: true, source: true, evidence: true, allowedUses: true, updatedAt: true, expiresAt: true },
  })
  return facts.filter(fact => fact.category !== OBJECTIVE_PLANNING_INSTRUCTION_CATEGORY).map(toDiscoveryFact)
}
export async function listObjectivePlanningPersonaFacts(
  userId: string, client: typeof db = db,
): Promise<ObjectivePlanningPersonaFact[]> {
  return client.$transaction(async tx => {
    const facts = await readCurrentObjectivePlanningPersonaFacts(tx, userId)
    if (!facts) throw new ObjectivePlanningPersonaCapacityError('objective_planning_capacity_unavailable', 503)
    return facts.map(toDiscoveryFact)
  })
}

export async function confirmPersonaFacts(userId: string, fields: PersonaField[], client: typeof db = db): Promise<PersonaField[]> {
  await client.$transaction(async tx => {
    await acquireSourceMaterialFence(tx, [userId])
    await lockPersonaFacts(tx, userId)
    const plannedWriteTimes = fields.map(() => new Date())
    const capacity = await checkObjectivePlanningPersonaFactConfirmCapacity(tx, userId, fields, plannedWriteTimes)
    if (capacity.kind === 'capacity_exceeded') throw new ObjectivePlanningPersonaCapacityError('objective_planning_capacity_exceeded', 409)
    if (capacity.kind === 'stale' || capacity.kind === 'unavailable') throw new ObjectivePlanningPersonaCapacityError('objective_planning_capacity_unavailable', 503)
    for (const [index, field] of fields.entries()) {
      const normalizedValue = normalizePersonaFactValue(field.value)
      const applicationNow = plannedWriteTimes[index]!, objectivePlanningNow = capacity.now ?? applicationNow
      const superseded = await tx.personaFact.findMany({
        where: { userId, key: field.key, status: 'confirmed', normalizedValue: { not: normalizedValue } },
        select: { id: true, updatedAt: true },
      })
      for (const old of superseded) await tx.personaFact.update({
        where: { id: old.id }, data: { status: 'superseded', updatedAt: nextPersonaFactVersion(old.updatedAt, applicationNow) },
      })

      const where = { userId_key_normalizedValue: { userId, key: field.key, normalizedValue } }
      const previous = await tx.personaFact.findUnique({
        where, select: { value: true, normalizedValue: true, status: true, revokedAt: true, expiresAt: true, allowedUses: true, updatedAt: true },
      })
      const previousMatches = previous?.status === 'confirmed' && previous.revokedAt === null &&
        previous.value === field.value.trim() && previous.normalizedValue === normalizedValue
      const allowedUses = previous ? previous.allowedUses.filter(use =>
        (use !== 'discovery' || previousMatches && (!previous.expiresAt || previous.expiresAt > applicationNow)) &&
        (use !== 'objective_planning' || previousMatches && (!previous.expiresAt || previous.expiresAt > objectivePlanningNow))) : undefined
      await tx.personaFact.upsert({
        where,
        update: {
          category: field.category, value: field.value.trim(), source: field.source || 'manual',
          evidence: { label: field.label }, confidence: Number.isFinite(field.confidence) ? field.confidence : 1,
          status: 'confirmed', consentAt: applicationNow, revokedAt: null,
          allowedUses, updatedAt: nextPersonaFactVersion(previous?.updatedAt ?? null, applicationNow),
        },
        create: {
          userId, key: field.key, category: field.category, value: field.value.trim(), normalizedValue,
          source: field.source || 'manual', evidence: { label: field.label },
          confidence: Number.isFinite(field.confidence) ? field.confidence : 1,
          status: 'confirmed', consentAt: applicationNow,
        },
      })
    }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
  return listConfirmedPersonaFacts(userId, undefined, client)
}

function setPersonaFactConsent(userId: string, input: DiscoveryPersonaFactConsentInput, purpose: 'discovery', client?: typeof db): Promise<DiscoveryPersonaFactConsentResult>
function setPersonaFactConsent(userId: string, input: DiscoveryPersonaFactConsentInput, purpose: 'objective_planning', client?: typeof db): Promise<ObjectivePlanningPersonaFactConsentResult>
async function setPersonaFactConsent(
  userId: string, input: DiscoveryPersonaFactConsentInput, purpose: PersonaConsentPurpose, client: typeof db = db,
): Promise<DiscoveryPersonaFactConsentResult | ObjectivePlanningPersonaFactConsentResult> {
  return client.$transaction(async tx => {
    await acquireSourceMaterialFence(tx, [userId])
    await lockPersonaFacts(tx, userId)
    const row = await tx.personaFact.findFirst({
      where: { id: input.factId, userId },
      select: { id: true, key: true, category: true, value: true, normalizedValue: true, source: true, evidence: true, allowedUses: true, updatedAt: true, expiresAt: true, status: true, revokedAt: true },
    })
    if (!row || row.category === OBJECTIVE_PLANNING_INSTRUCTION_CATEGORY) return { kind: 'not_found' }
    const databaseNow = purpose === 'objective_planning' && input.enabled
      ? await readObjectivePlanningPersonaDatabaseNow(tx) : null
    if (purpose === 'objective_planning' && input.enabled && !databaseNow) {
      throw new ObjectivePlanningPersonaCapacityError('objective_planning_capacity_unavailable', 503)
    }
    const now = databaseNow ?? new Date()
    const expectedVersion = new Date(input.expectedUpdatedAt)
    const active = row.status === 'confirmed' && row.revokedAt === null && (!row.expiresAt || row.expiresAt > now)
    if (!Number.isFinite(expectedVersion.getTime()) || expectedVersion.toISOString() !== input.expectedUpdatedAt ||
      row.key !== input.key || row.value !== input.expectedValue || row.normalizedValue !== input.expectedNormalizedValue ||
      row.status !== 'confirmed' || row.revokedAt !== null || normalizePersonaFactValue(row.value) !== row.normalizedValue ||
      row.updatedAt.toISOString() !== input.expectedUpdatedAt ||
      (!active && !(purpose === 'objective_planning' && !input.enabled))) {
      return { kind: 'stale' }
    }
    const allowedUses = input.enabled
      ? [...new Set([...row.allowedUses, purpose])]
      : row.allowedUses.filter(use => use !== purpose)
    if (allowedUses.length === row.allowedUses.length && allowedUses.every((use, index) => use === row.allowedUses[index])) {
      return { kind: 'updated', fact: toDiscoveryFact(row) }
    }
    const updatedAt = nextPersonaFactVersion(row.updatedAt, now)
    if (purpose === 'objective_planning' && input.enabled && !row.allowedUses.includes(purpose)) {
      const capacity = await checkObjectivePlanningPersonaCapacity(tx, userId, [{ before: null, after: {
        ...row, userId, allowedUses, updatedAt,
      } }], now)
      if (capacity.kind === 'capacity_exceeded') return { kind: 'capacity_exceeded' }
      if (capacity.kind === 'stale') return { kind: 'stale' }
      if (capacity.kind === 'unavailable') throw new ObjectivePlanningPersonaCapacityError('objective_planning_capacity_unavailable', 503)
    }
    const result = await tx.personaFact.updateMany({
      where: {
        id: input.factId, userId, key: input.key, value: input.expectedValue,
        normalizedValue: input.expectedNormalizedValue, updatedAt: row.updatedAt,
        status: 'confirmed', revokedAt: null,
        ...(purpose === 'objective_planning' && !input.enabled ? {} : { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }),
      },
      data: { allowedUses, updatedAt },
    })
    if (result.count !== 1) return { kind: 'stale' }
    return { kind: 'updated', fact: toDiscoveryFact({ ...row, allowedUses, updatedAt }) }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}

export function setDiscoveryPersonaFactConsent(
  userId: string, input: DiscoveryPersonaFactConsentInput, client: typeof db = db,
) {
  return setPersonaFactConsent(userId, input, 'discovery', client)
}
export function setObjectivePlanningPersonaFactConsent(
  userId: string, input: ObjectivePlanningPersonaFactConsentInput, client: typeof db = db,
): Promise<ObjectivePlanningPersonaFactConsentResult> {
  return setPersonaFactConsent(userId, input, 'objective_planning', client)
}

export async function revokePersonaFact(userId: string, key: string, client: typeof db = db) {
  await client.$transaction(async tx => {
    await acquireSourceMaterialFence(tx, [userId])
    await lockPersonaFacts(tx, userId)
    const now = new Date()
    const rows = await tx.personaFact.findMany({
      where: { userId, key, status: 'confirmed' }, select: { id: true, updatedAt: true, allowedUses: true },
    })
    for (const row of rows) await tx.personaFact.updateMany({
      where: { id: row.id, userId, key, status: 'confirmed', updatedAt: row.updatedAt },
      data: {
        status: 'revoked', revokedAt: now,
        allowedUses: row.allowedUses.filter(use => use !== 'discovery' && use !== 'objective_planning'),
        updatedAt: nextPersonaFactVersion(row.updatedAt, now),
      },
    })
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}
