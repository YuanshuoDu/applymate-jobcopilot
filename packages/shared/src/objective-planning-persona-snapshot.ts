import { createHash } from "node:crypto"
import { canonicalJson } from "./canonical-json.js"
import {
  DISCOVERY_PERSONA_BYTE_LIMIT,
  DISCOVERY_PERSONA_FACT_LIMIT,
  normalizeDiscoveryPersonaValue,
  utf8ByteLength,
} from "./discovery-persona-projection.js"
import { parseObjectivePlanningInstructionBinding } from "./objective-planning-instruction-binding.js"
import { createObjectivePlanningPersonaInstructionOrigins, parseObjectivePlanningPersonaInstructionOrigins,
  type ObjectivePlanningPersonaInstructionOrigin, type ObjectivePlanningPersonaInstructionOrigins } from "./objective-planning-persona-origin.js"

export const OBJECTIVE_PLANNING_PERSONA_EVENT_SCHEMA = "applymate.objective-planning-persona.v1" as const
export const OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_V2_SCHEMA = "applymate.objective-planning-persona-snapshot.v2" as const
export const OBJECTIVE_PLANNING_PERSONA_PROJECTION_SCHEMA = "applymate.objective-planning-persona-projection.v1" as const
export const OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT = DISCOVERY_PERSONA_FACT_LIMIT
export const OBJECTIVE_PLANNING_PERSONA_BYTE_LIMIT = DISCOVERY_PERSONA_BYTE_LIMIT
export const OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT = "agent.plan.objective_planning_persona_snapshot" as const
export const OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT = "agent.plan.objective_planning_persona_overflow" as const

export type ObjectivePlanningPersonaFactRow = Readonly<{
  id: unknown; key: unknown; category: unknown; value: unknown; normalizedValue: unknown
  source: unknown; sourceRef?: unknown; evidence: unknown; updatedAt: unknown
}>
export type ObjectivePlanningPersonaFact = Readonly<{
  factId: string; key: string; label: string; category: string; source: string
  value: string; normalizedValue: string; updatedAt: string
}>
export type ObjectivePlanningPersonaProjection = Readonly<{
  schemaVersion: typeof OBJECTIVE_PLANNING_PERSONA_PROJECTION_SCHEMA
  purpose: "objective_planning"; facts: readonly ObjectivePlanningPersonaFact[]
}>
export type ObjectivePlanningPersonaSnapshotV1Payload = Readonly<{
  schemaVersion: typeof OBJECTIVE_PLANNING_PERSONA_EVENT_SCHEMA; status: "accepted"; purpose: "objective_planning"
  factCount: number; canonicalUtf8Bytes: number; digest: string; projection: ObjectivePlanningPersonaProjection
}>
export type ObjectivePlanningPersonaSnapshotV2Payload = Readonly<{
  schemaVersion: typeof OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_V2_SCHEMA; status: "accepted"; purpose: "objective_planning"
  factCount: number; canonicalUtf8Bytes: number; digest: string; projection: ObjectivePlanningPersonaProjection
  instructionOrigins: ObjectivePlanningPersonaInstructionOrigins
}>
export type ObjectivePlanningPersonaSnapshotPayload = ObjectivePlanningPersonaSnapshotV1Payload | ObjectivePlanningPersonaSnapshotV2Payload
export type ObjectivePlanningPersonaOverflowPayload = Readonly<{
  schemaVersion: typeof OBJECTIVE_PLANNING_PERSONA_EVENT_SCHEMA; status: "overflow"; purpose: "objective_planning"
  reason: "fact_limit" | "byte_limit"; observedFactCount: number; factLimit: number; byteLimit: number
  canonicalUtf8Bytes: number | null
}>
export type ObjectivePlanningPersonaProjectionResult =
  | { readonly kind: "accepted"; readonly payload: ObjectivePlanningPersonaSnapshotPayload }
  | { readonly kind: "overflow"; readonly payload: ObjectivePlanningPersonaOverflowPayload }
export type ObjectivePlanningPersonaFactsProjectionResult =
  | { readonly kind: "accepted"; readonly payload: ObjectivePlanningPersonaSnapshotV1Payload }
  | { readonly kind: "overflow"; readonly payload: ObjectivePlanningPersonaOverflowPayload }

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : null
}
function exactData(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return null
    const ownKeys = Reflect.ownKeys(value)
    if (ownKeys.length !== keys.length || ownKeys.some(key => typeof key !== "string" || !keys.includes(key))) return null
    const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const key of keys) { const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return null
      output[key] = descriptor.value }
    return output
  } catch { return null }
}
function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).sort().join(",") === [...keys].sort().join(",")
}
function text(value: unknown): value is string { return typeof value === "string" && value.trim().length > 0 }
function iso(value: unknown): string | null {
  const date = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : null
}
function compare(left: ObjectivePlanningPersonaFact, right: ObjectivePlanningPersonaFact): number {
  return left.key < right.key ? -1 : left.key > right.key ? 1
    : left.normalizedValue < right.normalizedValue ? -1 : left.normalizedValue > right.normalizedValue ? 1
      : left.factId < right.factId ? -1 : left.factId > right.factId ? 1 : 0
}
export function canonicalObjectivePlanningPersonaProjection(projection: ObjectivePlanningPersonaProjection): string {
  return canonicalJson({ schemaVersion: projection.schemaVersion, purpose: projection.purpose,
    facts: [...projection.facts].sort(compare) })
}

export function projectObjectivePlanningPersonaFacts(rows: readonly ObjectivePlanningPersonaFactRow[]): ObjectivePlanningPersonaFactsProjectionResult {
  if (rows.length > OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT) return { kind: "overflow", payload: {
    schemaVersion: OBJECTIVE_PLANNING_PERSONA_EVENT_SCHEMA, status: "overflow", purpose: "objective_planning",
    reason: "fact_limit", observedFactCount: rows.length, factLimit: OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT,
    byteLimit: OBJECTIVE_PLANNING_PERSONA_BYTE_LIMIT, canonicalUtf8Bytes: null,
  } }
  const facts: ObjectivePlanningPersonaFact[] = rows.map(row => {
    const updatedAt = iso(row.updatedAt), evidence = record(row.evidence)
    if (!text(row.id) || !text(row.key) || !text(row.category) || !text(row.value) || !text(row.normalizedValue)
      || row.normalizedValue !== normalizeDiscoveryPersonaValue(row.value) || !text(row.source) || updatedAt === null) {
      throw new TypeError("Confirmed objective-planning fact is malformed")
    }
    return { factId: row.id, key: row.key,
      label: typeof evidence?.label === "string" && text(evidence.label) ? evidence.label : row.key,
      category: row.category, source: row.source, value: row.value, normalizedValue: row.normalizedValue, updatedAt }
  }).sort(compare)
  if (new Set(facts.map(fact => fact.factId)).size !== facts.length
    || new Set(facts.map(fact => fact.key + "\u0000" + fact.normalizedValue)).size !== facts.length) {
    throw new TypeError("Confirmed objective-planning facts are not unique")
  }
  const projection: ObjectivePlanningPersonaProjection = {
    schemaVersion: OBJECTIVE_PLANNING_PERSONA_PROJECTION_SCHEMA, purpose: "objective_planning", facts,
  }
  const canonical = canonicalObjectivePlanningPersonaProjection(projection), bytes = utf8ByteLength(canonical)
  if (bytes > OBJECTIVE_PLANNING_PERSONA_BYTE_LIMIT) return { kind: "overflow", payload: {
    schemaVersion: OBJECTIVE_PLANNING_PERSONA_EVENT_SCHEMA, status: "overflow", purpose: "objective_planning",
    reason: "byte_limit", observedFactCount: facts.length, factLimit: OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT,
    byteLimit: OBJECTIVE_PLANNING_PERSONA_BYTE_LIMIT, canonicalUtf8Bytes: bytes,
  } }
  return { kind: "accepted", payload: { schemaVersion: OBJECTIVE_PLANNING_PERSONA_EVENT_SCHEMA,
    status: "accepted", purpose: "objective_planning", factCount: facts.length, canonicalUtf8Bytes: bytes,
    digest: createHash("sha256").update(canonical, "utf8").digest("hex"), projection } }
}

/** Adds a private, independently digested origin envelope while leaving the model projection unchanged. */
export function projectObjectivePlanningPersonaSnapshot(rows: readonly ObjectivePlanningPersonaFactRow[]): ObjectivePlanningPersonaProjectionResult {
  const projected = projectObjectivePlanningPersonaFacts(rows)
  if (projected.kind === "overflow") return projected
  const instructionFacts = projected.payload.projection.facts.filter(fact => fact.category === "planning_instruction")
  const byId = new Map(rows.map(row => [row.id, row])), origins: ObjectivePlanningPersonaInstructionOrigin[] = []
  const seenSelectors = new Set<string>()
  for (const fact of instructionFacts) {
    const row = byId.get(fact.factId)
    const binding = row && parseObjectivePlanningInstructionBinding(row.evidence, typeof row.sourceRef === "string" ? row.sourceRef : null)
    if (!binding) throw new TypeError("Confirmed planning instruction source binding is malformed")
    const selectorKey = `${binding.selector.sourceKind}:${binding.selector.sourceId}`
    if (seenSelectors.has(selectorKey)) throw new TypeError("Planning instruction source binding is duplicated")
    seenSelectors.add(selectorKey)
    origins.push({ factId: fact.factId, selector: binding.selector, sourceSessionId: binding.sourceSessionId,
      sourceTurnId: binding.sourceTurnId, delivery: binding.delivery, acceptedSequence: binding.acceptedSequence,
      ...(binding.sourceTaskId ? { sourceTaskId: binding.sourceTaskId, sourceAttempt: binding.sourceAttempt } : {}) })
  }
  if (origins.length !== instructionFacts.length) throw new TypeError("Planning instruction origin set is incomplete")
  const base = projected.payload
  return { kind: "accepted", payload: { schemaVersion: OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_V2_SCHEMA, status: "accepted",
    purpose: "objective_planning", factCount: base.factCount, canonicalUtf8Bytes: base.canonicalUtf8Bytes, digest: base.digest,
    projection: base.projection, instructionOrigins: createObjectivePlanningPersonaInstructionOrigins(origins) } }
}

export function parseObjectivePlanningPersonaSnapshotPayload(value: unknown): ObjectivePlanningPersonaSnapshotPayload | null {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null
    const descriptor = Object.getOwnPropertyDescriptor(value, "schemaVersion")
    if (descriptor && !Object.hasOwn(descriptor, "value")) return null
    return descriptor?.value === OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_V2_SCHEMA ? parseV2Snapshot(value) : parseV1Snapshot(value)
  } catch { return null }
}

function parseV1Snapshot(value: unknown): ObjectivePlanningPersonaSnapshotV1Payload | null {
  const payload = record(value), row = payload ? record(payload.projection) : null
  if (!payload || !exact(payload, ["schemaVersion", "status", "purpose", "factCount", "canonicalUtf8Bytes", "digest", "projection"])
    || payload.schemaVersion !== OBJECTIVE_PLANNING_PERSONA_EVENT_SCHEMA || payload.status !== "accepted" || payload.purpose !== "objective_planning"
    || !Number.isSafeInteger(payload.factCount) || Number(payload.factCount) < 0 || Number(payload.factCount) > OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT
    || !Number.isSafeInteger(payload.canonicalUtf8Bytes) || Number(payload.canonicalUtf8Bytes) < 0
    || Number(payload.canonicalUtf8Bytes) > OBJECTIVE_PLANNING_PERSONA_BYTE_LIMIT
    || typeof payload.digest !== "string" || !/^[a-f0-9]{64}$/.test(payload.digest) || !row
    || !exact(row, ["schemaVersion", "purpose", "facts"]) || row.schemaVersion !== OBJECTIVE_PLANNING_PERSONA_PROJECTION_SCHEMA
    || row.purpose !== "objective_planning" || !Array.isArray(row.facts) || row.facts.length > OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT) return null
  const facts: ObjectivePlanningPersonaFact[] = []
  for (const raw of row.facts) {
    const fact = record(raw)
    if (!fact || !exact(fact, ["factId", "key", "label", "category", "source", "value", "normalizedValue", "updatedAt"])) return null
    const updatedAt = iso(fact.updatedAt)
    if (!text(fact.factId) || !text(fact.key) || !text(fact.label) || !text(fact.category) || !text(fact.source)
      || !text(fact.value) || !text(fact.normalizedValue) || fact.normalizedValue !== normalizeDiscoveryPersonaValue(fact.value)
      || updatedAt === null || updatedAt !== fact.updatedAt) return null
    facts.push({ factId: fact.factId, key: fact.key, label: fact.label, category: fact.category, source: fact.source,
      value: fact.value, normalizedValue: fact.normalizedValue, updatedAt })
  }
  if (facts.length !== payload.factCount || new Set(facts.map(fact => fact.factId)).size !== facts.length
    || new Set(facts.map(fact => fact.key + "\u0000" + fact.normalizedValue)).size !== facts.length
    || facts.some((fact, index) => index > 0 && compare(facts[index - 1]!, fact) >= 0)) return null
  const projection: ObjectivePlanningPersonaProjection = { schemaVersion: OBJECTIVE_PLANNING_PERSONA_PROJECTION_SCHEMA,
    purpose: "objective_planning", facts }
  const canonical = canonicalObjectivePlanningPersonaProjection(projection)
  if (utf8ByteLength(canonical) !== payload.canonicalUtf8Bytes
    || createHash("sha256").update(canonical, "utf8").digest("hex") !== payload.digest) return null
  return { schemaVersion: OBJECTIVE_PLANNING_PERSONA_EVENT_SCHEMA, status: "accepted", purpose: "objective_planning",
    factCount: facts.length, canonicalUtf8Bytes: Number(payload.canonicalUtf8Bytes), digest: payload.digest, projection }
}

function safeProjection(value: unknown): ObjectivePlanningPersonaProjection | null {
  const row = exactData(value, ["schemaVersion", "purpose", "facts"])
  if (!row || !Array.isArray(row.facts) || Object.getPrototypeOf(row.facts) !== Array.prototype) return null
  const facts: Record<string, unknown>[] = []
  try {
    if (Reflect.ownKeys(row.facts).length !== row.facts.length + 1) return null
    for (let index = 0; index < row.facts.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(row.facts, String(index))
      const fact = descriptor?.enumerable && Object.hasOwn(descriptor, "value")
        ? exactData(descriptor.value, ["factId", "key", "label", "category", "source", "value", "normalizedValue", "updatedAt"]) : null
      if (!fact) return null
      facts.push(fact)
    }
  } catch { return null }
  return { schemaVersion: row.schemaVersion as typeof OBJECTIVE_PLANNING_PERSONA_PROJECTION_SCHEMA,
    purpose: row.purpose as "objective_planning", facts: facts as unknown as ObjectivePlanningPersonaFact[] }
}

function parseV2Snapshot(value: unknown): ObjectivePlanningPersonaSnapshotV2Payload | null {
  const payload = exactData(value, ["schemaVersion", "status", "purpose", "factCount", "canonicalUtf8Bytes", "digest", "projection", "instructionOrigins"])
  if (!payload || payload.schemaVersion !== OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_V2_SCHEMA
    || payload.status !== "accepted" || payload.purpose !== "objective_planning"
    || !Number.isSafeInteger(payload.factCount) || !Number.isSafeInteger(payload.canonicalUtf8Bytes)
    || typeof payload.digest !== "string" || !/^[a-f0-9]{64}$/u.test(payload.digest)) return null
  const projection = safeProjection(payload.projection)
  const base = projection && parseV1Snapshot({ schemaVersion: OBJECTIVE_PLANNING_PERSONA_EVENT_SCHEMA, status: "accepted",
    purpose: "objective_planning", factCount: payload.factCount, canonicalUtf8Bytes: payload.canonicalUtf8Bytes,
    digest: payload.digest, projection })
  if (!base) return null
  const instructionFacts = base.projection.facts.filter(fact => fact.category === "planning_instruction")
  const instructionOrigins = parseObjectivePlanningPersonaInstructionOrigins(payload.instructionOrigins,
    instructionFacts.map(fact => fact.factId))
  if (!instructionOrigins) return null
  return { schemaVersion: OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_V2_SCHEMA, status: "accepted", purpose: "objective_planning",
    factCount: base.factCount, canonicalUtf8Bytes: base.canonicalUtf8Bytes, digest: base.digest, projection: base.projection,
    instructionOrigins }
}

export function parseObjectivePlanningPersonaOverflowPayload(value: unknown): ObjectivePlanningPersonaOverflowPayload | null {
  const payload = record(value)
  if (!payload || !exact(payload, ["schemaVersion", "status", "purpose", "reason", "observedFactCount", "factLimit", "byteLimit", "canonicalUtf8Bytes"])
    || payload.schemaVersion !== OBJECTIVE_PLANNING_PERSONA_EVENT_SCHEMA || payload.status !== "overflow" || payload.purpose !== "objective_planning"
    || (payload.reason !== "fact_limit" && payload.reason !== "byte_limit")
    || !Number.isSafeInteger(payload.observedFactCount) || Number(payload.observedFactCount) < 0
    || payload.factLimit !== OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT || payload.byteLimit !== OBJECTIVE_PLANNING_PERSONA_BYTE_LIMIT) return null
  if (payload.reason === "fact_limit" && (Number(payload.observedFactCount) !== OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT + 1
    || payload.canonicalUtf8Bytes !== null)) return null
  if (payload.reason === "byte_limit" && (Number(payload.observedFactCount) > OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT
    || !Number.isSafeInteger(payload.canonicalUtf8Bytes) || Number(payload.canonicalUtf8Bytes) <= OBJECTIVE_PLANNING_PERSONA_BYTE_LIMIT)) return null
  return payload as ObjectivePlanningPersonaOverflowPayload
}
