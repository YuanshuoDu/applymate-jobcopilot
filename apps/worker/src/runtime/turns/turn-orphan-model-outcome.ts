import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto"
import type { ModelStepResult } from "./turn-engine-model.js"

export const ORPHAN_MODEL_OUTCOME_VERSION = "applymate.orphan-model-outcome.v1" as const
export const SEALED_ORPHAN_MODEL_OUTCOME_VERSION = "applymate.orphan-model-outcome.sealed.v1" as const
export const MAX_ORPHAN_MODEL_OUTCOME_BYTES = 1024 * 1024
const MAX_JSON_DEPTH = 32
const MAX_JSON_NODES = 20_000
const AAD_DOMAIN = "applymate:orphan-model-outcome:aes-256-gcm:v1"
const UNKNOWN_USAGE_REASONS = ["provider_omitted", "provider_error", "transport_lost", "settlement_unobserved"] as const
const FAILURE_CODES = ["provider_error", "invalid_output", "request_interrupted", "model_unavailable"] as const

type JsonValue = null | boolean | number | string | JsonValue[] | { readonly [key: string]: JsonValue }
export type OrphanModelOutcomeIdentity = Readonly<{
  userId: string; sessionId: string; turnId: string; rootTaskId: string; stepId: string; attempt: number
  modelStartedEventId: string; leaseOwnerId: string; leaseVersion: number; leaseStartedAt: string
}>
export type OrphanModelOutcomeKey = Readonly<{ keyId: string; bytes: Uint8Array }>
export type OrphanModelUsage =
  | Readonly<{ kind: "known"; inputTokens: number; outputTokens: number; estimatedCostUsd: number }>
  | Readonly<{ kind: "unknown"; reason: typeof UNKNOWN_USAGE_REASONS[number] }>
export type OrphanModelStepResult = Omit<ModelStepResult, "usage"> & Readonly<{
  toolCalls: readonly Readonly<{ id: string; name: string; arguments: JsonValue }>[]
}>
export type OrphanModelOutcome =
  | Readonly<{ schemaVersion: typeof ORPHAN_MODEL_OUTCOME_VERSION; kind: "completed"; result: OrphanModelStepResult; usage: OrphanModelUsage }>
  | Readonly<{ schemaVersion: typeof ORPHAN_MODEL_OUTCOME_VERSION; kind: "failed"; failureCode: typeof FAILURE_CODES[number]; usage: OrphanModelUsage }>
export type SealedOrphanModelOutcome = Readonly<{
  schemaVersion: typeof SEALED_ORPHAN_MODEL_OUTCOME_VERSION; algorithm: "aes-256-gcm"; keyId: string
  nonce: string; tag: string; ciphertext: string; plaintextSha256: string
}>
/** Future adapters store only ciphertext; caller retains ownership of both transactions. */
export interface OrphanModelOutcomePrivateStore<Transaction> {
  /** Called in the same DB transaction as effect closure; "same" requires identity, key id and digest equality. */
  persistInEffectCloseTransaction(input: {
    transaction: Transaction; identity: OrphanModelOutcomeIdentity; sealed: SealedOrphanModelOutcome
  }): Promise<"inserted" | "same" | "conflict">
  /** Called on the recovery transaction after its exact owner/Step locks are held. */
  readInRecoveryTransaction(input: {
    transaction: Transaction; identity: OrphanModelOutcomeIdentity
  }): Promise<SealedOrphanModelOutcome | null>
}

export class OrphanModelOutcomeCodecError extends Error {
  constructor(readonly code: "orphan_model_outcome_invalid" | "orphan_model_outcome_too_large" | "orphan_model_outcome_unavailable") {
    super(code); this.name = "OrphanModelOutcomeCodecError"
  }
}

/** Produces only an authenticated ciphertext record; key material is supplied by the caller. */
export function sealOrphanModelOutcome(input: {
  identity: OrphanModelOutcomeIdentity; outcome: OrphanModelOutcome; key: OrphanModelOutcomeKey
}): SealedOrphanModelOutcome {
  try {
    if (!exactRecord(input, ["identity", "outcome", "key"])) throw new Error()
    const identity = parseIdentity(input.identity), key = parseKey(input.key), outcome = parseOutcome(input.outcome)
    const plaintext = Buffer.from(canonicalJson(outcome), "utf8")
    if (plaintext.byteLength > MAX_ORPHAN_MODEL_OUTCOME_BYTES) throw new OrphanModelOutcomeCodecError("orphan_model_outcome_too_large")
    const plaintextSha256 = sha256(plaintext), nonce = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", key.bytes, nonce)
    cipher.setAAD(additionalData(identity, key.keyId, plaintextSha256))
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
    return { schemaVersion: SEALED_ORPHAN_MODEL_OUTCOME_VERSION, algorithm: "aes-256-gcm", keyId: key.keyId,
      nonce: nonce.toString("base64url"), tag: cipher.getAuthTag().toString("base64url"),
      ciphertext: ciphertext.toString("base64url"), plaintextSha256 }
  } catch (error: unknown) {
    if (error instanceof OrphanModelOutcomeCodecError) throw error
    throw new OrphanModelOutcomeCodecError("orphan_model_outcome_invalid")
  }
}

/** Opens a private row only when its locked identity and resolved key match the seal. */
export function openOrphanModelOutcome(input: {
  identity: OrphanModelOutcomeIdentity; sealed: SealedOrphanModelOutcome; key: OrphanModelOutcomeKey
}): OrphanModelOutcome {
  try {
    if (!exactRecord(input, ["identity", "sealed", "key"])) throw new Error()
    const identity = parseIdentity(input.identity), key = parseKey(input.key), sealed = parseSealed(input.sealed)
    if (sealed.keyId !== key.keyId) throw new Error()
    const decipher = createDecipheriv("aes-256-gcm", key.bytes, decodeBase64Url(sealed.nonce, 12)!)
    decipher.setAAD(additionalData(identity, key.keyId, sealed.plaintextSha256))
    decipher.setAuthTag(decodeBase64Url(sealed.tag, 16)!)
    const plaintext = Buffer.concat([decipher.update(decodeBase64Url(sealed.ciphertext, MAX_ORPHAN_MODEL_OUTCOME_BYTES)!), decipher.final()])
    if (plaintext.byteLength > MAX_ORPHAN_MODEL_OUTCOME_BYTES || sha256(plaintext) !== sealed.plaintextSha256) throw new Error()
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(plaintext)
    const outcome = parseOutcome(JSON.parse(raw) as unknown)
    if (canonicalJson(outcome) !== raw) throw new Error()
    return outcome
  } catch {
    throw new OrphanModelOutcomeCodecError("orphan_model_outcome_unavailable")
  }
}

function parseIdentity(value: unknown): OrphanModelOutcomeIdentity {
  const keys = ["userId", "sessionId", "turnId", "rootTaskId", "stepId", "attempt", "modelStartedEventId", "leaseOwnerId", "leaseVersion", "leaseStartedAt"]
  if (!exactRecord(value, keys) || keys.some(key => key !== "attempt" && key !== "leaseVersion" && !safeIdentifier(value[key]))) throw new Error()
  if (!isPositiveInteger(value.attempt) || !isNonNegativeInteger(value.leaseVersion)) throw new Error()
  return value as unknown as OrphanModelOutcomeIdentity
}

function parseKey(value: unknown): OrphanModelOutcomeKey {
  if (!exactRecord(value, ["keyId", "bytes"]) || !safeIdentifier(value.keyId)
    || !(value.bytes instanceof Uint8Array) || value.bytes.byteLength !== 32) throw new Error()
  return value as unknown as OrphanModelOutcomeKey
}

function parseSealed(value: unknown): SealedOrphanModelOutcome {
  const keys = ["schemaVersion", "algorithm", "keyId", "nonce", "tag", "ciphertext", "plaintextSha256"]
  if (!exactRecord(value, keys) || value.schemaVersion !== SEALED_ORPHAN_MODEL_OUTCOME_VERSION || value.algorithm !== "aes-256-gcm"
    || !safeIdentifier(value.keyId) || typeof value.plaintextSha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.plaintextSha256)) throw new Error()
  const ciphertext = decodeBase64Url(value.ciphertext, MAX_ORPHAN_MODEL_OUTCOME_BYTES)
  if (decodeBase64Url(value.nonce, 12)?.byteLength !== 12 || decodeBase64Url(value.tag, 16)?.byteLength !== 16
    || !ciphertext || ciphertext.byteLength === 0) throw new Error()
  return value as unknown as SealedOrphanModelOutcome
}

function parseOutcome(value: unknown): OrphanModelOutcome {
  if (!exactRecord(value, ["schemaVersion", "kind", "usage"], ["result", "failureCode"])
    || value.schemaVersion !== ORPHAN_MODEL_OUTCOME_VERSION || !validUsage(value.usage)) throw new Error()
  if (value.kind === "completed") {
    if (!Object.hasOwn(value, "result") || Object.hasOwn(value, "failureCode") || !validResult(value.result)) throw new Error()
  } else if (value.kind === "failed") {
    if (Object.hasOwn(value, "result") || !oneOf(FAILURE_CODES, value.failureCode)) throw new Error()
  } else throw new Error()
  const jsonBudget = { nodes: 0, bytes: 0, tooLarge: false }
  if (!isJsonValue(value, new Set(), 0, jsonBudget)) {
    if (jsonBudget.tooLarge) throw new OrphanModelOutcomeCodecError("orphan_model_outcome_too_large")
    throw new Error()
  }
  return value as unknown as OrphanModelOutcome
}

function validResult(value: unknown): value is OrphanModelStepResult {
  const required = ["text", "reasoningSummary", "toolCalls", "provider", "model", "finishReason", "continuation"]
  if (!exactRecord(value, required, ["planSchemaRejection"]) || !isString(value.text, MAX_ORPHAN_MODEL_OUTCOME_BYTES)
    || !isString(value.reasoningSummary, MAX_ORPHAN_MODEL_OUTCOME_BYTES) || !safeIdentifier(value.provider) || !safeIdentifier(value.model)
    || (value.finishReason !== "stop" && value.finishReason !== "tool_calls") || !safeArray(value.toolCalls, 128)
    || !validContinuation(value.continuation)) return false
  const ids = new Set<string>()
  for (const call of value.toolCalls) {
    if (!exactRecord(call, ["id", "name", "arguments"]) || !safeIdentifier(call.id) || !safeIdentifier(call.name) || ids.has(call.id)) return false
    ids.add(call.id)
  }
  const rejected = value.planSchemaRejection === "invalid_arguments"
  if (Object.hasOwn(value, "planSchemaRejection") && !rejected) return false
  if (value.finishReason === "stop" && value.toolCalls.length > 0) return false
  if (value.finishReason === "tool_calls" && value.toolCalls.length === 0 && !rejected) return false
  if (!rejected) return true
  return value.finishReason === "tool_calls" && value.text === "" && value.reasoningSummary === ""
    && value.toolCalls.length === 0 && value.continuation === null
}

function validContinuation(value: unknown): boolean {
  if (value === null) return true
  const keys = ["cursor", "providerResponseId", "providerConversationId"]
  if (!exactRecord(value, [], keys) || Reflect.ownKeys(value).length === 0) return false
  return Reflect.ownKeys(value).every(key => typeof key === "string" && isString(value[key], 8192))
}

function validUsage(value: unknown): value is OrphanModelUsage {
  if (!exactRecord(value, ["kind"], ["inputTokens", "outputTokens", "estimatedCostUsd", "reason"])) return false
  if (value.kind === "unknown") return exactRecord(value, ["kind", "reason"]) && oneOf(UNKNOWN_USAGE_REASONS, value.reason)
  return value.kind === "known" && exactRecord(value, ["kind", "inputTokens", "outputTokens", "estimatedCostUsd"])
    && isNonNegativeInteger(value.inputTokens) && isNonNegativeInteger(value.outputTokens)
    && typeof value.estimatedCostUsd === "number" && Number.isFinite(value.estimatedCostUsd) && value.estimatedCostUsd >= 0 && !Object.is(value.estimatedCostUsd, -0)
}

function isJsonValue(value: unknown, active = new Set<object>(), depth = 0, budget = { nodes: 0, bytes: 0, tooLarge: false }): value is JsonValue {
  if (++budget.nodes > MAX_JSON_NODES) return false
  if (typeof value === "string") {
    budget.bytes += Buffer.byteLength(value, "utf8")
    if (budget.bytes > MAX_ORPHAN_MODEL_OUTCOME_BYTES) budget.tooLarge = true
    return !budget.tooLarge
  }
  if (value === null || typeof value === "boolean") return true
  if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0)
  if (typeof value !== "object" || depth > MAX_JSON_DEPTH || active.has(value)) return false
  active.add(value)
  try {
    if (Array.isArray(value)) return safeArray(value) && value.every(item => isJsonValue(item, active, depth + 1, budget))
    const keys = Reflect.ownKeys(value)
    if (!exactRecord(value, [], keys.filter((key): key is string => typeof key === "string"))) return false
    return keys.every(key => {
      if (typeof key !== "string") return false
      budget.bytes += Buffer.byteLength(key, "utf8")
      if (budget.bytes > MAX_ORPHAN_MODEL_OUTCOME_BYTES) { budget.tooLarge = true; return false }
      return isJsonValue(value[key], active, depth + 1, budget)
    })
  } catch { return false } finally { active.delete(value) }
}

function exactRecord(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  const keys = Reflect.ownKeys(value)
  if (keys.some(key => typeof key !== "string") || required.some(key => !Object.hasOwn(value, key))) return false
  return keys.every(key => {
    if (typeof key !== "string" || !required.includes(key) && !optional.includes(key)) return false
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return descriptor?.enumerable === true && "value" in descriptor
  })
}

function safeArray(value: unknown, maxLength = MAX_JSON_NODES): value is unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > maxLength) return false
  const keys = Reflect.ownKeys(value)
  if (keys.length !== value.length + 1 || keys.some(key => typeof key !== "string")) return false
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
    if (!descriptor?.enumerable || !("value" in descriptor)) return false
  }
  return true
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string" || typeof value === "number") return JSON.stringify(value)!
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`
  throw new Error()
}

function additionalData(identity: OrphanModelOutcomeIdentity, keyId: string, digest: string): Buffer {
  return Buffer.from(canonicalJson({ domain: AAD_DOMAIN, schemaVersion: SEALED_ORPHAN_MODEL_OUTCOME_VERSION,
    keyId, plaintextSha256: digest, identity }), "utf8")
}

function decodeBase64Url(value: unknown, maxBytes: number): Buffer | null {
  if (typeof value !== "string" || value.length > Math.ceil(maxBytes * 4 / 3) + 4 || !/^[A-Za-z0-9_-]*$/.test(value)) return null
  const bytes = Buffer.from(value, "base64url")
  return bytes.byteLength <= maxBytes && bytes.toString("base64url") === value ? bytes : null
}

function sha256(value: Uint8Array): string { return createHash("sha256").update(value).digest("hex") }
function safeIdentifier(value: unknown): value is string { return isString(value, 256) && value.length > 0 && value.trim() === value && !/[\u0000-\u001f]/.test(value) }
function isString(value: unknown, maxBytes: number): value is string { return typeof value === "string" && Buffer.byteLength(value, "utf8") <= maxBytes }
function isPositiveInteger(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) > 0 }
function isNonNegativeInteger(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) >= 0 }
function oneOf<const T extends readonly string[]>(values: T, value: unknown): value is T[number] { return typeof value === "string" && values.includes(value) }
