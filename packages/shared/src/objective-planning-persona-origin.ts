import { createHash } from "node:crypto"
import { canonicalJson } from "./canonical-json.js"
import { DISCOVERY_PERSONA_FACT_LIMIT, utf8ByteLength } from "./discovery-persona-projection.js"
import type { ObjectivePlanningInstructionSelector } from "./objective-planning-instruction-binding.js"

export const OBJECTIVE_PLANNING_PERSONA_ORIGIN_SCHEMA = "applymate.objective-planning-persona-origins.v1" as const
export const OBJECTIVE_PLANNING_PERSONA_ORIGIN_BYTE_LIMIT = 24 * 1024
export type ObjectivePlanningPersonaInstructionOrigin = Readonly<{
  factId: string; selector: ObjectivePlanningInstructionSelector; sourceSessionId: string; sourceTurnId: string
  delivery: "steer" | "follow_up" | null; acceptedSequence: string | null; sourceTaskId?: string; sourceAttempt?: number
}>
export type ObjectivePlanningPersonaInstructionOrigins = Readonly<{
  schemaVersion: typeof OBJECTIVE_PLANNING_PERSONA_ORIGIN_SCHEMA; instructionCount: number
  canonicalUtf8Bytes: number; digest: string; entries: readonly ObjectivePlanningPersonaInstructionOrigin[]
}>

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
function exactData(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return null
    const ownKeys = Reflect.ownKeys(value)
    if (ownKeys.length !== keys.length || ownKeys.some(key => typeof key !== "string" || !keys.includes(key))) return null
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const key of keys) { const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return null
      result[key] = descriptor.value }
    return result
  } catch { return null }
}
function exactArray(value: unknown): readonly unknown[] | null {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || Reflect.ownKeys(value).length !== value.length + 1) return null
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return null
    }
    return value
  } catch { return null }
}
function validId(value: unknown): value is string { return typeof value === "string" && !!value.trim() && value.length <= 128 && value.trim() === value }
function normalizeOrigin(value: unknown): ObjectivePlanningPersonaInstructionOrigin | null {
  const baseKeys = ["factId", "selector", "sourceSessionId", "sourceTurnId", "delivery", "acceptedSequence"]
  const extraKeys = [...baseKeys, "sourceTaskId", "sourceAttempt"]
  const row = exactData(value, baseKeys) ?? exactData(value, extraKeys), selector = row && exactData(row.selector, ["sourceKind", "sourceId"])
  if (!row || !selector || !validId(row.factId) || !validId(row.sourceSessionId) || !validId(row.sourceTurnId)
    || (selector.sourceKind !== "agent_input" && selector.sourceKind !== "task_mailbox")
    || typeof selector.sourceId !== "string" || !UUID.test(selector.sourceId)
    || (row.delivery !== null && row.delivery !== "steer" && row.delivery !== "follow_up")
    || (row.acceptedSequence !== null && (typeof row.acceptedSequence !== "string" || !/^[1-9][0-9]{0,39}$/u.test(row.acceptedSequence)))
    || (row.delivery === null) !== (row.acceptedSequence === null)) return null
  if (selector.sourceKind === "task_mailbox") {
    if (!Object.hasOwn(row, "sourceTaskId") || row.delivery !== "follow_up" || !validId(row.sourceTaskId)
      || !Number.isSafeInteger(row.sourceAttempt) || Number(row.sourceAttempt) < 1) return null
    return { factId: row.factId, selector: { sourceKind: "task_mailbox", sourceId: selector.sourceId },
      sourceSessionId: row.sourceSessionId, sourceTurnId: row.sourceTurnId, delivery: "follow_up",
      acceptedSequence: row.acceptedSequence as string, sourceTaskId: row.sourceTaskId, sourceAttempt: Number(row.sourceAttempt) }
  }
  if (Object.hasOwn(row, "sourceTaskId") || Object.hasOwn(row, "sourceAttempt")) return null
  return { factId: row.factId, selector: { sourceKind: "agent_input", sourceId: selector.sourceId },
    sourceSessionId: row.sourceSessionId, sourceTurnId: row.sourceTurnId,
    delivery: row.delivery as "steer" | "follow_up" | null, acceptedSequence: row.acceptedSequence as string | null }
}
export function canonicalObjectivePlanningPersonaInstructionOrigins(origins: readonly ObjectivePlanningPersonaInstructionOrigin[]): string {
  return canonicalJson({ schemaVersion: OBJECTIVE_PLANNING_PERSONA_ORIGIN_SCHEMA, entries: origins })
}
export function createObjectivePlanningPersonaInstructionOrigins(entries: readonly ObjectivePlanningPersonaInstructionOrigin[]): ObjectivePlanningPersonaInstructionOrigins {
  const normalized = entries.map(normalizeOrigin)
  if (normalized.length > DISCOVERY_PERSONA_FACT_LIMIT || normalized.some(value => value === null)) throw new TypeError("Invalid instruction origin set")
  const origins = (normalized as ObjectivePlanningPersonaInstructionOrigin[]).sort((a, b) => a.factId < b.factId ? -1 : a.factId > b.factId ? 1 : 0)
  if (new Set(origins.map(origin => origin.factId)).size !== origins.length
    || new Set(origins.map(origin => `${origin.selector.sourceKind}:${origin.selector.sourceId}`)).size !== origins.length) {
    throw new TypeError("Duplicate instruction origin")
  }
  const canonical = canonicalObjectivePlanningPersonaInstructionOrigins(origins), bytes = utf8ByteLength(canonical)
  if (bytes > OBJECTIVE_PLANNING_PERSONA_ORIGIN_BYTE_LIMIT) throw new TypeError("Instruction origin envelope exceeds its limit")
  return { schemaVersion: OBJECTIVE_PLANNING_PERSONA_ORIGIN_SCHEMA, instructionCount: origins.length, canonicalUtf8Bytes: bytes,
    digest: createHash("sha256").update(canonical, "utf8").digest("hex"), entries: origins }
}
export function parseObjectivePlanningPersonaInstructionOrigins(value: unknown, instructionFactIds: readonly string[]): ObjectivePlanningPersonaInstructionOrigins | null {
  const envelope = exactData(value, ["schemaVersion", "instructionCount", "canonicalUtf8Bytes", "digest", "entries"])
  const rawEntries = envelope && exactArray(envelope.entries)
  if (!envelope || envelope.schemaVersion !== OBJECTIVE_PLANNING_PERSONA_ORIGIN_SCHEMA
    || !Number.isSafeInteger(envelope.instructionCount) || Number(envelope.instructionCount) < 0
    || Number(envelope.instructionCount) > DISCOVERY_PERSONA_FACT_LIMIT || !Number.isSafeInteger(envelope.canonicalUtf8Bytes)
    || Number(envelope.canonicalUtf8Bytes) < 0 || Number(envelope.canonicalUtf8Bytes) > OBJECTIVE_PLANNING_PERSONA_ORIGIN_BYTE_LIMIT
    || typeof envelope.digest !== "string" || !/^[a-f0-9]{64}$/u.test(envelope.digest) || !rawEntries) return null
  const entries = rawEntries.map(normalizeOrigin)
  if (entries.some(value => value === null) || entries.length !== Number(envelope.instructionCount)
    || entries.length !== instructionFactIds.length || entries.some((entry, index) => !entry || (index > 0 && entries[index - 1]!.factId >= entry.factId))) return null
  const origins = entries as ObjectivePlanningPersonaInstructionOrigin[]
  if (new Set(origins.map(origin => origin.factId)).size !== origins.length
    || new Set(origins.map(origin => `${origin.selector.sourceKind}:${origin.selector.sourceId}`)).size !== origins.length
    || [...instructionFactIds].sort().some((factId, index) => origins[index]?.factId !== factId)) return null
  const canonical = canonicalObjectivePlanningPersonaInstructionOrigins(origins)
  if (utf8ByteLength(canonical) !== envelope.canonicalUtf8Bytes
    || createHash("sha256").update(canonical, "utf8").digest("hex") !== envelope.digest) return null
  return { schemaVersion: OBJECTIVE_PLANNING_PERSONA_ORIGIN_SCHEMA, instructionCount: origins.length,
    canonicalUtf8Bytes: Number(envelope.canonicalUtf8Bytes), digest: envelope.digest, entries: origins }
}
