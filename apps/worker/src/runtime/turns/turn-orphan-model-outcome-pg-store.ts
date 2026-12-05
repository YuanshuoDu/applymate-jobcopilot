import { Buffer } from "node:buffer"
import type { PoolClient } from "pg"
import {
  MAX_ORPHAN_MODEL_OUTCOME_BYTES,
  SEALED_ORPHAN_MODEL_OUTCOME_VERSION,
  type OrphanModelOutcomeIdentity,
  type OrphanModelOutcomePrivateStore,
  type SealedOrphanModelOutcome,
} from "./turn-orphan-model-outcome.js"

export type OrphanModelOutcomeTransaction = PoolClient
type IdentityRow = Record<string, unknown>
const IDENTITY_KEYS = ["userId", "sessionId", "turnId", "rootTaskId", "stepId", "attempt", "modelStartedEventId", "leaseOwnerId", "leaseVersion", "leaseStartedAt"] as const
const SEALED_KEYS = ["schemaVersion", "algorithm", "keyId", "nonce", "tag", "ciphertext", "plaintextSha256"] as const
const MAX_CIPHERTEXT_BASE64URL_CHARS = Math.ceil(MAX_ORPHAN_MODEL_OUTCOME_BYTES * 4 / 3)

export class OrphanModelOutcomePgStoreError extends Error {
  constructor(readonly code: "orphan_model_outcome_store_invalid" | "orphan_model_outcome_store_unavailable") {
    super(code); this.name = "OrphanModelOutcomePgStoreError"
  }
}

/** Uses only the supplied transaction client; its caller owns close, commit, and acknowledgement. */
export function createPgOrphanModelOutcomePrivateStore(): OrphanModelOutcomePrivateStore<OrphanModelOutcomeTransaction> {
  return {
    persistInEffectCloseTransaction: persistInEffectCloseTransaction,
    readInRecoveryTransaction: readInRecoveryTransaction,
  }
}

async function persistInEffectCloseTransaction(input: {
  transaction: OrphanModelOutcomeTransaction; identity: OrphanModelOutcomeIdentity; sealed: SealedOrphanModelOutcome
}): Promise<"inserted" | "same" | "conflict"> {
  const parsed = parseStoreInput(input)
  try {
    const inserted = await parsed.transaction.query(`INSERT INTO "agent_orphan_model_outcomes" (
      "userId", "sessionId", "turnId", "rootTaskId", "stepId", "attempt", "modelStartedEventId",
      "leaseOwnerId", "leaseVersion", "leaseStartedAt", "sealedOutcome"
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::JSONB)
    ON CONFLICT ("stepId") DO NOTHING RETURNING "stepId"`, [...identityValues(parsed.identity), JSON.stringify(parsed.sealed)])
    if (inserted.rows.length === 1) return "inserted"
    if (inserted.rows.length > 1) throw unavailable()

    const existing = await parsed.transaction.query(`SELECT ${IDENTITY_KEYS.map(key => `"${key}"`).join(", ")}, "sealedOutcome"
      FROM "agent_orphan_model_outcomes" WHERE "stepId" = $1 FOR SHARE`, [parsed.identity.stepId])
    if (existing.rows.length !== 1) return "conflict"
    let row: IdentityRow
    let oldSealed: SealedOrphanModelOutcome
    try {
      row = exactRecord(existing.rows[0], [...IDENTITY_KEYS, "sealedOutcome"])
      oldSealed = copySealed(row.sealedOutcome)
    } catch { return "conflict" }
    return sameIdentity(row, parsed.identity) && sameSealed(oldSealed, parsed.sealed) ? "same" : "conflict"
  } catch (error: unknown) {
    if (error instanceof OrphanModelOutcomePgStoreError && error.code === "orphan_model_outcome_store_unavailable") throw error
    throw unavailable()
  }
}

async function readInRecoveryTransaction(input: {
  transaction: OrphanModelOutcomeTransaction; identity: OrphanModelOutcomeIdentity
}): Promise<SealedOrphanModelOutcome | null> {
  const parsed = parseReadInput(input)
  try {
    const result = await parsed.transaction.query(`SELECT ${IDENTITY_KEYS.map(key => `"${key}"`).join(", ")}, "sealedOutcome"
      FROM "agent_orphan_model_outcomes" WHERE "userId" = $1 AND "stepId" = $2 FOR SHARE`,
    [parsed.identity.userId, parsed.identity.stepId])
    if (result.rows.length === 0) return null
    if (result.rows.length !== 1) throw unavailable()
    const row = exactRecord(result.rows[0], [...IDENTITY_KEYS, "sealedOutcome"])
    const storedIdentity: IdentityRow = Object.create(null) as IdentityRow
    for (const key of IDENTITY_KEYS) storedIdentity[key] = row[key]
    copyIdentity(storedIdentity)
    if (!sameIdentity(storedIdentity, parsed.identity)) throw unavailable()
    return copySealed(row.sealedOutcome)
  } catch (error: unknown) {
    if (error instanceof OrphanModelOutcomePgStoreError && error.code === "orphan_model_outcome_store_unavailable") throw error
    throw unavailable()
  }
}

function parseStoreInput(value: unknown): { transaction: OrphanModelOutcomeTransaction; identity: OrphanModelOutcomeIdentity; sealed: SealedOrphanModelOutcome } {
  const input = exactRecord(value, ["transaction", "identity", "sealed"])
  const transaction = input.transaction
  if (!isPoolClient(transaction)) throw invalid()
  return {
    transaction: transaction as OrphanModelOutcomeTransaction,
    identity: copyIdentity(input.identity), sealed: copySealed(input.sealed),
  }
}

function parseReadInput(value: unknown): { transaction: OrphanModelOutcomeTransaction; identity: OrphanModelOutcomeIdentity } {
  const input = exactRecord(value, ["transaction", "identity"])
  const transaction = input.transaction
  if (!isPoolClient(transaction)) throw invalid()
  return { transaction: transaction as OrphanModelOutcomeTransaction, identity: copyIdentity(input.identity) }
}

function copyIdentity(value: unknown): OrphanModelOutcomeIdentity {
  const raw = exactRecord(value, [...IDENTITY_KEYS])
  for (const key of IDENTITY_KEYS) {
    if (key === "attempt" || key === "leaseVersion") continue
    if (!isSafeString(raw[key], key === "leaseStartedAt" ? 64 : 256)) throw invalid()
  }
  if (!Number.isSafeInteger(raw.attempt) || Number(raw.attempt) < 1
    || !Number.isSafeInteger(raw.leaseVersion) || Number(raw.leaseVersion) < 0) throw invalid()
  return Object.freeze({ ...raw }) as unknown as OrphanModelOutcomeIdentity
}

function copySealed(value: unknown): SealedOrphanModelOutcome {
  const raw = exactRecord(value, [...SEALED_KEYS])
  if (raw.schemaVersion !== SEALED_ORPHAN_MODEL_OUTCOME_VERSION || raw.algorithm !== "aes-256-gcm"
    || !isSafeString(raw.keyId, 256) || typeof raw.nonce !== "string" || !/^[A-Za-z0-9_-]{16}$/.test(raw.nonce)
    || typeof raw.tag !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(raw.tag)
    || typeof raw.ciphertext !== "string" || raw.ciphertext.length < 1 || raw.ciphertext.length > MAX_CIPHERTEXT_BASE64URL_CHARS
    || !/^[A-Za-z0-9_-]+$/.test(raw.ciphertext) || raw.ciphertext.length % 4 === 1
    || typeof raw.plaintextSha256 !== "string" || !/^[0-9a-f]{64}$/.test(raw.plaintextSha256)) throw invalid()
  const nonce = Buffer.from(raw.nonce, "base64url")
  const tag = Buffer.from(raw.tag, "base64url")
  const ciphertext = Buffer.from(raw.ciphertext, "base64url")
  if (nonce.byteLength !== 12 || nonce.toString("base64url") !== raw.nonce
    || tag.byteLength !== 16 || tag.toString("base64url") !== raw.tag
    || ciphertext.byteLength === 0 || ciphertext.byteLength > MAX_ORPHAN_MODEL_OUTCOME_BYTES
    || ciphertext.toString("base64url") !== raw.ciphertext) throw invalid()
  return Object.freeze({ ...raw }) as unknown as SealedOrphanModelOutcome
}

function exactRecord(value: unknown, keys: readonly string[]): IdentityRow {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid()
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) throw invalid()
    const ownKeys = Reflect.ownKeys(value)
    if (ownKeys.length !== keys.length || ownKeys.some(key => typeof key !== "string" || !keys.includes(key))) throw invalid()
    const output: IdentityRow = Object.create(null) as IdentityRow
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor?.enumerable || !("value" in descriptor)) throw invalid()
      output[key] = descriptor.value
    }
    return output
  } catch (error: unknown) {
    if (error instanceof OrphanModelOutcomePgStoreError) throw error
    throw invalid()
  }
}

function sameIdentity(row: IdentityRow, identity: OrphanModelOutcomeIdentity): boolean {
  return IDENTITY_KEYS.every(key => row[key] === identity[key])
}

function sameSealed(left: SealedOrphanModelOutcome, right: SealedOrphanModelOutcome): boolean {
  return SEALED_KEYS.every(key => left[key] === right[key])
}

function isPoolClient(value: unknown): value is PoolClient {
  return Boolean(value && typeof value === "object"
    && typeof (value as { query?: unknown }).query === "function"
    && typeof (value as { release?: unknown }).release === "function")
}

function identityValues(identity: OrphanModelOutcomeIdentity): unknown[] {
  return [...IDENTITY_KEYS.map(key => identity[key])]
}

function isSafeString(value: unknown, maxBytes: number): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value
    && Buffer.byteLength(value, "utf8") <= maxBytes && !/[\u0000-\u001f]/.test(value)
}

function invalid(): OrphanModelOutcomePgStoreError { return new OrphanModelOutcomePgStoreError("orphan_model_outcome_store_invalid") }
function unavailable(): OrphanModelOutcomePgStoreError { return new OrphanModelOutcomePgStoreError("orphan_model_outcome_store_unavailable") }
