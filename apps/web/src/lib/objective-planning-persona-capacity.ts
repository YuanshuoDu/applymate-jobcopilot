import type { Prisma } from "@prisma/client"
import {
  canonicalJson, normalizeDiscoveryPersonaValue, OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT,
  projectObjectivePlanningPersonaFacts, type ObjectivePlanningPersonaFact, type ObjectivePlanningPersonaFactRow,
  type ObjectivePlanningPersonaProjectionResult, utf8ByteLength,
} from "@jobcopilot/shared"

type Client = Prisma.TransactionClient
export type ObjectivePlanningCapacityFact = Omit<ObjectivePlanningPersonaFactRow,
  "id" | "key" | "category" | "value" | "normalizedValue" | "source" | "updatedAt"> & Readonly<{
  id: string; key: string; category: string; value: string; normalizedValue: string; source: string; updatedAt: Date
  userId: string; allowedUses: string[]; status: string; revokedAt: Date | null; expiresAt: Date | null
}>
export type ObjectivePlanningPersonaCapacityState = Readonly<{
  kind: "ready"; userId: string; now: Date; rows: readonly ObjectivePlanningCapacityFact[]
  exactRows?: readonly ObjectivePlanningCapacityFact[]
}> | Readonly<{ kind: "unavailable" }>
export type ObjectivePlanningPersonaCapacityChange = Readonly<{
  before: ObjectivePlanningCapacityFact | null; after: ObjectivePlanningCapacityFact | null
}>
export type ObjectivePlanningPersonaCapacityResult = Readonly<{ kind: "within_limit" }>
  | Readonly<{ kind: "capacity_exceeded"; reason: "fact_limit" | "byte_limit" }>
  | Readonly<{ kind: "stale" }> | Readonly<{ kind: "unavailable" }>
export type ObjectivePlanningPersonaFactConfirmCapacityResult = ObjectivePlanningPersonaCapacityResult & Readonly<{ now: Date | null }>

export class ObjectivePlanningPersonaCapacityError extends Error {
  constructor(readonly code: "objective_planning_capacity_exceeded" | "objective_planning_capacity_unavailable", readonly status: 409 | 503) {
    super(code); this.name = "ObjectivePlanningPersonaCapacityError"
  }
}

function factRow(fact: ObjectivePlanningCapacityFact): ObjectivePlanningPersonaFactRow { return fact }
function projectedFact(fact: ObjectivePlanningCapacityFact): ObjectivePlanningPersonaFact | null {
  const { id, key, category, value, normalizedValue, source, updatedAt, evidence } = fact
  if ([id, key, category, value, normalizedValue, source].some(value => typeof value !== "string" || !value.trim())
    || normalizedValue !== normalizeDiscoveryPersonaValue(value as string)) return null
  const date = updatedAt instanceof Date ? updatedAt : typeof updatedAt === "string" ? new Date(updatedAt) : null
  if (!date || !Number.isFinite(date.getTime())) return null
  const record = evidence && typeof evidence === "object" && !Array.isArray(evidence) ? evidence as Record<string, unknown> : null
  const label = typeof record?.label === "string" && record.label.trim() ? record.label : key as string
  return { factId: id as string, key: key as string, label, category: category as string, source: source as string,
    value: value as string, normalizedValue: normalizedValue as string, updatedAt: date.toISOString() }
}
function eligible(fact: ObjectivePlanningCapacityFact, userId: string, now: Date): boolean {
  return fact.userId === userId && fact.status === "confirmed" && fact.revokedAt === null
    && (!fact.expiresAt || fact.expiresAt > now) && Array.isArray(fact.allowedUses)
    && fact.allowedUses.includes("objective_planning")
}
function projectionItemBytes(fact: ObjectivePlanningCapacityFact): number | null {
  try {
    const item = projectedFact(fact)
    return item ? utf8ByteLength(canonicalJson(item)) : null
  } catch { return null }
}
function sameProjection(left: ObjectivePlanningCapacityFact, right: ObjectivePlanningCapacityFact): boolean {
  try {
    const first = projectObjectivePlanningPersonaFacts([factRow(left)]), second = projectObjectivePlanningPersonaFacts([factRow(right)])
    if (first.kind === "accepted" && second.kind === "accepted") return first.payload.digest === second.payload.digest
    if (first.kind !== "overflow" || second.kind !== "overflow" || first.payload.reason !== "byte_limit" || second.payload.reason !== "byte_limit") return false
    const firstFact = projectedFact(left), secondFact = projectedFact(right)
    return firstFact !== null && secondFact !== null && canonicalJson(firstFact) === canonicalJson(secondFact)
  } catch { return false }
}
export async function readObjectivePlanningPersonaCapacityState(
  tx: Client, userId: string, databaseNow?: Date,
): Promise<ObjectivePlanningPersonaCapacityState> {
  const now = databaseNow ?? await readObjectivePlanningPersonaDatabaseNow(tx)
  if (!now) return { kind: "unavailable" }
  let rows: ObjectivePlanningCapacityFact[]
  try { rows = await tx.personaFact.findMany({ where: { userId, status: "confirmed", revokedAt: null,
    OR: [{ expiresAt: null }, { expiresAt: { gt: now } }], allowedUses: { has: "objective_planning" } },
    orderBy: [{ key: "asc" }, { normalizedValue: "asc" }, { id: "asc" }], take: OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT + 1,
    select: { id: true, userId: true, key: true, category: true, value: true, normalizedValue: true, source: true,
      evidence: true, updatedAt: true, allowedUses: true, status: true, revokedAt: true, expiresAt: true } }) as unknown as ObjectivePlanningCapacityFact[] }
  catch { return { kind: "unavailable" } }
  if (rows.some(row => !eligible(row, userId, now))) return { kind: "unavailable" }
  try { projectObjectivePlanningPersonaFacts(rows.map(factRow)) } catch { return { kind: "unavailable" } }
  return { kind: "ready", userId, now, rows }
}

export async function readObjectivePlanningPersonaDatabaseNow(tx: Client): Promise<Date | null> {
  let clock: { now: unknown }[]
  try { clock = await tx.$queryRaw<{ now: unknown }[]>`SELECT clock_timestamp() AS "now"` }
  catch { return null }
  const now = clock.length === 1 ? clock[0]?.now : null
  return now instanceof Date && Number.isFinite(now.getTime()) ? now : null
}

export async function readCurrentObjectivePlanningPersonaFacts(tx: Client, userId: string): Promise<ObjectivePlanningCapacityFact[] | null> {
  const now = await readObjectivePlanningPersonaDatabaseNow(tx)
  if (!now) return null
  try { return await tx.personaFact.findMany({ where: { userId, status: "confirmed", revokedAt: null,
    category: { not: "planning_instruction" }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
    orderBy: [{ key: "asc" }, { id: "asc" }], select: { id: true, userId: true, key: true, category: true,
      value: true, normalizedValue: true, source: true, evidence: true, allowedUses: true, updatedAt: true, expiresAt: true,
      status: true, revokedAt: true } }) as ObjectivePlanningCapacityFact[] }
  catch { return null }
}

function overLimitReduction(state: ObjectivePlanningPersonaCapacityState, changes: readonly ObjectivePlanningPersonaCapacityChange[]): boolean {
  if (state.kind !== "ready" || state.rows.length !== OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT + 1) return false
  const loadedCount = new Set([...state.rows, ...(state.exactRows ?? [])].map(row => row.id)).size
  let countDelta = 0, byteDelta = 0
  for (const change of changes) {
    const before = change.before ? projectionItemBytes(change.before) : 0
    const after = change.after ? projectionItemBytes(change.after) : 0
    if (before === null || after === null) return false
    countDelta += Number(Boolean(change.after)) - Number(Boolean(change.before))
    byteDelta += after - before
  }
  // The canonical projection has one fixed envelope and one comma per adjacent pair.
  // If every known row is removed, an empty result saves one fewer comma than the count delta.
  const separatorDelta = countDelta < 0 && loadedCount + countDelta <= 0 ? countDelta + 1 : countDelta
  byteDelta += separatorDelta
  return countDelta <= 0 && byteDelta <= 0
}

export function evaluateObjectivePlanningPersonaCapacity(
  state: ObjectivePlanningPersonaCapacityState, changes: readonly ObjectivePlanningPersonaCapacityChange[],
): ObjectivePlanningPersonaCapacityResult {
  if (state.kind !== "ready") return { kind: "unavailable" }
  if (!changes.length) return { kind: "within_limit" }
  const changedIds = changes.map(change => change.before?.id ?? change.after?.id)
  if (changedIds.some(id => typeof id !== "string") || new Set(changedIds).size !== changedIds.length
    || changes.some(({ before, after }) => before && after && before.id !== after.id)) return { kind: "unavailable" }
  const current = new Map([...state.rows, ...(state.exactRows ?? [])].map(row => [row.id as string, row]))
  for (const { before, after } of changes) {
    if (before) {
      if (!eligible(before, state.userId, state.now)) return { kind: "stale" }
      const actual = current.get(before.id as string)
      if (!actual || !sameProjection(actual, before)) return { kind: "stale" }
      current.delete(before.id as string)
    }
    if (after) {
      if (!eligible(after, state.userId, state.now) || current.has(after.id as string)) return { kind: "stale" }
      current.set(after.id as string, after)
    }
  }
  const baseline = projectObjectivePlanningPersonaFacts(state.rows.map(factRow))
  if (baseline.kind === "overflow" && baseline.payload.reason === "fact_limit") {
    return overLimitReduction(state, changes) ? { kind: "within_limit" } : { kind: "capacity_exceeded", reason: "fact_limit" }
  }
  let next: ObjectivePlanningPersonaProjectionResult
  try { next = projectObjectivePlanningPersonaFacts([...current.values()].map(factRow)) }
  catch { return { kind: "unavailable" } }
  if (next.kind === "accepted") return { kind: "within_limit" }
  if (baseline.kind === "overflow" && baseline.payload.reason === "byte_limit" && next.payload.reason === "byte_limit"
    && next.payload.canonicalUtf8Bytes !== null && baseline.payload.canonicalUtf8Bytes !== null
    && next.payload.canonicalUtf8Bytes <= baseline.payload.canonicalUtf8Bytes) return { kind: "within_limit" }
  return { kind: "capacity_exceeded", reason: next.payload.reason }
}

export async function checkObjectivePlanningPersonaCapacity(
  tx: Client, userId: string, changes: readonly ObjectivePlanningPersonaCapacityChange[], databaseNow?: Date,
): Promise<ObjectivePlanningPersonaCapacityResult> {
  if (!changes.length) return { kind: "within_limit" }
  const state = await readObjectivePlanningPersonaCapacityState(tx, userId, databaseNow)
  if (state.kind !== "ready" || state.rows.length <= OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT) return evaluateObjectivePlanningPersonaCapacity(state, changes)
  const missingIds = [...new Set(changes.flatMap(change => change.before?.id ? [change.before.id] : []))]
    .filter(id => !state.rows.some(row => row.id === id))
  if (!missingIds.length) return evaluateObjectivePlanningPersonaCapacity(state, changes)
  let exactRows: ObjectivePlanningCapacityFact[]
  try { exactRows = await tx.personaFact.findMany({ where: { userId, id: { in: missingIds }, status: "confirmed", revokedAt: null,
    OR: [{ expiresAt: null }, { expiresAt: { gt: state.now } }], allowedUses: { has: "objective_planning" } },
    select: { id: true, userId: true, key: true, category: true, value: true, normalizedValue: true, source: true,
      evidence: true, updatedAt: true, allowedUses: true, status: true, revokedAt: true, expiresAt: true } }) as unknown as ObjectivePlanningCapacityFact[] }
  catch { return { kind: "unavailable" } }
  if (exactRows.some(row => !eligible(row, userId, state.now) || !missingIds.includes(row.id as string))
    || new Set(exactRows.map(row => row.id)).size !== exactRows.length) return { kind: "unavailable" }
  const bound = { ...state, exactRows }
  return evaluateObjectivePlanningPersonaCapacity(bound, changes)
}

type ConfirmField = Readonly<{ key: string; category: string; label: string; value: string; source?: string }>
const MAX_CONFIRM_ROWS = 256

export async function checkObjectivePlanningPersonaFactConfirmCapacity(
  tx: Client, userId: string, fields: readonly ConfirmField[], plannedWriteTimes?: readonly Date[],
): Promise<ObjectivePlanningPersonaFactConfirmCapacityResult> {
  if (plannedWriteTimes && (plannedWriteTimes.length !== fields.length
    || plannedWriteTimes.some(writeTime => !(writeTime instanceof Date) || !Number.isFinite(writeTime.getTime())))) {
    return { kind: "unavailable", now: null }
  }
  const keys = [...new Set(fields.map(field => field.key))]
  if (!keys.length) return { kind: "within_limit", now: null }
  let possible: ObjectivePlanningCapacityFact[]
  try { possible = await tx.personaFact.findMany({ where: { userId, key: { in: keys }, status: "confirmed", revokedAt: null,
    allowedUses: { has: "objective_planning" } }, orderBy: [{ key: "asc" }, { normalizedValue: "asc" }, { id: "asc" }],
    take: MAX_CONFIRM_ROWS + 1, select: { id: true, userId: true, key: true, category: true, value: true,
      normalizedValue: true, source: true, evidence: true, updatedAt: true, allowedUses: true,
      status: true, revokedAt: true, expiresAt: true } }) as unknown as ObjectivePlanningCapacityFact[] }
  catch { return { kind: "unavailable", now: null } }
  if (!possible.length) return { kind: "within_limit", now: null }
  if (possible.length > MAX_CONFIRM_ROWS) return { kind: "unavailable", now: null }
  const state = await readObjectivePlanningPersonaCapacityState(tx, userId)
  if (state.kind !== "ready") return { kind: "unavailable", now: null }
  const selected = possible.filter(fact => eligible(fact, userId, state.now))
  if (!selected.length) return { kind: "within_limit", now: state.now }
  const grouped = new Map<string, { field: ConfirmField; index: number }[]>()
  for (const [index, field] of fields.entries()) grouped.set(field.key, [...(grouped.get(field.key) ?? []), { field, index }])
  const changes: ObjectivePlanningPersonaCapacityChange[] = []
  for (const [key, indexedValues] of grouped) {
    const values = indexedValues.map(({ field }) => field)
    const sameValue = values.every(field => field.value.trim() === values[0]?.value.trim())
    const desired = values[values.length - 1]
    const preserve = sameValue ? selected.find(fact => fact.key === key && fact.value === desired?.value.trim()
      && fact.normalizedValue === normalizeDiscoveryPersonaValue(desired?.value ?? "")) : undefined
    let updatedAt: Date | null = preserve?.updatedAt instanceof Date ? preserve.updatedAt : null
    if (preserve) for (const { index } of indexedValues) {
      const writeTime = plannedWriteTimes?.[index] ?? state.now
      updatedAt = updatedAt && updatedAt.getTime() >= writeTime.getTime()
        ? new Date(updatedAt.getTime() + 1) : writeTime
    }
    for (const before of selected.filter(fact => fact.key === key)) {
      const after = before.id === preserve?.id && desired && updatedAt ? { ...before, category: desired.category,
        value: desired.value.trim(), normalizedValue: normalizeDiscoveryPersonaValue(desired.value),
        source: desired.source || "manual", evidence: { label: desired.label }, updatedAt } : null
      changes.push({ before, after })
    }
  }
  return { ...evaluateObjectivePlanningPersonaCapacity({ ...state, exactRows: selected }, changes), now: state.now }
}
