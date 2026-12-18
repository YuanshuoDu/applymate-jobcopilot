const PROOF_TTL_MS = 30_000
const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const ROLE_PATTERN = /^[A-Za-z_][A-Za-z0-9_$-]{0,62}$/
const TX_ID_PATTERN = /^[0-9]{1,20}$/
const OUTBOX_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/

export type TenantDatabaseIdentity = Readonly<{
  backendPid: number
  transactionId: string
  databaseName: string
  sessionUser: string
  activeRole: string
}>

export type SignedTenantContextProof = Readonly<{ payload: string; signature: string }>

type ReviewedFillOwnerLookupSigningConfiguration = Readonly<{ keyId: string; keyHex: string; subtle: SubtleCrypto }>

function privateEnvironment(name: string): string {
  const runtime = globalThis as typeof globalThis & { process?: { env?: Record<string, string | undefined> } }
  return runtime.process?.env?.[name] ?? ""
}

function bytesFromHex(value: string): Uint8Array {
  const bytes = new Uint8Array(value.length / 2)
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16)
  }
  return bytes
}

function bytesToHex(value: ArrayBuffer): string {
  return Array.from(new Uint8Array(value), byte => byte.toString(16).padStart(2, "0")).join("")
}

function toArrayBuffer(value: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(value.byteLength)
  new Uint8Array(buffer).set(value)
  return buffer
}

function validDatabaseIdentity(value: TenantDatabaseIdentity): boolean {
  return Number.isSafeInteger(value.backendPid) && value.backendPid > 0
    && TX_ID_PATTERN.test(value.transactionId)
    && /^[A-Za-z0-9_][A-Za-z0-9_$-]{0,62}$/.test(value.databaseName)
    && ROLE_PATTERN.test(value.sessionUser) && ROLE_PATTERN.test(value.activeRole)
}

export async function createTenantContextProof(
  userId: string,
  authVersion: number,
  identity: TenantDatabaseIdentity,
  issuedAtMs = Date.now(),
): Promise<SignedTenantContextProof | null> {
  const keyId = privateEnvironment("RLS_TENANT_CONTEXT_KEY_ID")
  const keyHex = privateEnvironment("RLS_TENANT_CONTEXT_SIGNING_KEY")
  const subtle = globalThis.crypto?.subtle
  if (!USER_ID_PATTERN.test(userId) || !Number.isSafeInteger(authVersion) || authVersion < 0 || !validDatabaseIdentity(identity)
    || !KEY_ID_PATTERN.test(keyId) || !/^[a-f0-9]{64}$/.test(keyHex)
    || !Number.isSafeInteger(issuedAtMs) || !subtle || typeof globalThis.crypto.getRandomValues !== "function") return null

  const nonceBytes = globalThis.crypto.getRandomValues(new Uint8Array(16))
  const nonce = Array.from(nonceBytes, byte => byte.toString(16).padStart(2, "0")).join("")
  const expiresAtMs = issuedAtMs + PROOF_TTL_MS
  const payload = [
    "applymate.tenant-context.v1", keyId, userId, String(authVersion), identity.sessionUser,
    identity.activeRole, identity.databaseName, String(identity.backendPid), identity.transactionId,
    String(issuedAtMs), String(expiresAtMs), nonce,
  ].join("|")

  try {
    const key = await subtle.importKey("raw", toArrayBuffer(bytesFromHex(keyHex)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
    const signature = await subtle.sign("HMAC", key, toArrayBuffer(new TextEncoder().encode(payload)))
    return { payload, signature: bytesToHex(signature) }
  } catch {
    return null
  }
}

/** Signs only a persisted outbox key for the internal owner resolver; no tenant claim comes from the caller. */
export async function createReviewedFillOwnerLookupProof(
  outboxId: string,
  identity: TenantDatabaseIdentity,
  issuedAtMs = Date.now(),
): Promise<SignedTenantContextProof | null> {
  const signing = reviewedFillOwnerLookupSigningConfiguration()
  if (!OUTBOX_ID_PATTERN.test(outboxId) || !validDatabaseIdentity(identity)
    || identity.activeRole !== "applymate_candidate" || !signing
    || !Number.isSafeInteger(issuedAtMs) || issuedAtMs < 0) return null
  const { keyId, keyHex, subtle } = signing
  const nonceBytes = globalThis.crypto.getRandomValues(new Uint8Array(16))
  const nonce = Array.from(nonceBytes, byte => byte.toString(16).padStart(2, "0")).join("")
  const expiresAtMs = issuedAtMs + PROOF_TTL_MS
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs > 9_999_999_999_999) return null
  const payload = [
    "applymate.reviewed-fill-owner-lookup.v1", keyId, outboxId, identity.sessionUser, identity.activeRole,
    identity.databaseName, String(identity.backendPid), identity.transactionId, String(issuedAtMs), String(expiresAtMs), nonce,
  ].join("|")
  try {
    const key = await subtle.importKey("raw", toArrayBuffer(bytesFromHex(keyHex)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
    const signature = await subtle.sign("HMAC", key, toArrayBuffer(new TextEncoder().encode(payload)))
    return { payload, signature: bytesToHex(signature) }
  } catch {
    return null
  }
}

/** A non-secret preflight so owner lookup can fail before opening a database transaction. */
export function reviewedFillOwnerLookupProofConfigured(): boolean {
  return reviewedFillOwnerLookupSigningConfiguration() !== null
}

function reviewedFillOwnerLookupSigningConfiguration(): ReviewedFillOwnerLookupSigningConfiguration | null {
  const keyId = privateEnvironment("RLS_TENANT_CONTEXT_KEY_ID")
  const keyHex = privateEnvironment("RLS_TENANT_CONTEXT_SIGNING_KEY")
  const subtle = globalThis.crypto?.subtle
  return KEY_ID_PATTERN.test(keyId) && /^[a-f0-9]{64}$/.test(keyHex) && subtle
    && typeof globalThis.crypto.getRandomValues === "function" ? { keyId, keyHex, subtle } : null
}
