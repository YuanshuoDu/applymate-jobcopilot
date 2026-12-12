import { createCipheriv, createHash, randomBytes } from "node:crypto"
import { describe, expect, it } from "vitest"
import {
  MAX_ORPHAN_MODEL_OUTCOME_BYTES,
  OrphanModelOutcomeCodecError,
  openOrphanModelOutcome,
  sealOrphanModelOutcome,
  type OrphanModelOutcome,
  type OrphanModelOutcomeIdentity,
  type OrphanModelOutcomeKey,
  type OrphanModelStepResult,
  type SealedOrphanModelOutcome,
} from "./turn-orphan-model-outcome.js"

const identity: OrphanModelOutcomeIdentity = {
  userId: "user-a", sessionId: "session-a", turnId: "turn-a", rootTaskId: "root-a", stepId: "step-a", attempt: 2,
  modelStartedEventId: "event-model-started-a", leaseOwnerId: "worker-a", leaseVersion: 7, leaseStartedAt: "2026-12-05T10:00:00.000Z",
}
const key: OrphanModelOutcomeKey = { keyId: "test-key-v1", bytes: Buffer.alloc(32, 0x31) }
const canary = "PRIVATE_MODEL_BODY_CANARY"

function outcome(argumentsValue: unknown = { query: "Dublin", filters: { remote: true } }): OrphanModelOutcome {
  return {
    schemaVersion: "applymate.orphan-model-outcome.v1", kind: "completed", usage: { kind: "unknown", reason: "settlement_unobserved" },
      result: { text: canary, reasoningSummary: "private reasoning", toolCalls: [{ id: "call-a", name: "jobs.search", arguments: argumentsValue as OrphanModelStepResult["toolCalls"][number]["arguments"] }],
      provider: "provider-a", model: "model-a", finishReason: "tool_calls", continuation: { cursor: "private-cursor" } },
  }
}

function rejectedPlanOutcome(finishReason: "stop" | "tool_calls"): OrphanModelOutcome {
  return {
    schemaVersion: "applymate.orphan-model-outcome.v1", kind: "completed", usage: { kind: "unknown", reason: "settlement_unobserved" },
    result: { text: "", reasoningSummary: "", toolCalls: [], provider: "provider-a", model: "model-a", finishReason,
      continuation: null, planSchemaRejection: "invalid_arguments" },
  }
}

function codecError(action: () => unknown): string {
  try { action() } catch (error: unknown) {
    if (error instanceof OrphanModelOutcomeCodecError) return error.code
  }
  throw new Error("expected codec rejection")
}

function aad(identityValue: OrphanModelOutcomeIdentity, keyId: string, digest: string): Buffer {
  return Buffer.from(canonical({ domain: "applymate:orphan-model-outcome:aes-256-gcm:v1",
    schemaVersion: "applymate.orphan-model-outcome.sealed.v1", keyId, plaintextSha256: digest, identity: identityValue }), "utf8")
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)!
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`
}

function authenticatedRaw(raw: string): SealedOrphanModelOutcome {
  const nonce = randomBytes(12), plaintextSha256 = createHash("sha256").update(raw, "utf8").digest("hex")
  const cipher = createCipheriv("aes-256-gcm", key.bytes, nonce)
  cipher.setAAD(aad(identity, key.keyId, plaintextSha256))
  const ciphertext = Buffer.concat([cipher.update(raw, "utf8"), cipher.final()])
  return { schemaVersion: "applymate.orphan-model-outcome.sealed.v1", algorithm: "aes-256-gcm", keyId: key.keyId,
    nonce: nonce.toString("base64url"), tag: cipher.getAuthTag().toString("base64url"), ciphertext: ciphertext.toString("base64url"), plaintextSha256 }
}

describe("private orphan model outcome codec", () => {
  it("round-trips an encrypted result with explicitly unknown usage and no plaintext metadata", () => {
    const sealed = sealOrphanModelOutcome({ identity, outcome: outcome(), key })
    expect(JSON.stringify(sealed)).not.toContain(canary)
    expect(JSON.stringify(sealed)).not.toContain("private reasoning")
    expect(openOrphanModelOutcome({ identity, sealed, key })).toEqual(outcome())
  })

  it("accepts only the producer's tool-call completion shape for a rejected plan", () => {
    const produced = rejectedPlanOutcome("tool_calls")
    expect(openOrphanModelOutcome({ identity, sealed: sealOrphanModelOutcome({ identity, outcome: produced, key }), key }))
      .toEqual(produced)

    const impossible = rejectedPlanOutcome("stop")
    expect(codecError(() => sealOrphanModelOutcome({ identity, outcome: impossible, key })))
      .toBe("orphan_model_outcome_invalid")
    expect(codecError(() => openOrphanModelOutcome({ identity, sealed: authenticatedRaw(canonical(impossible)), key })))
      .toBe("orphan_model_outcome_unavailable")
  })

  it("preserves known zero usage distinctly from unknown usage", () => {
    const known: OrphanModelOutcome = { schemaVersion: "applymate.orphan-model-outcome.v1", kind: "failed",
      failureCode: "provider_error", usage: { kind: "known", inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 } }
    const sealed = sealOrphanModelOutcome({ identity, outcome: known, key })
    expect(openOrphanModelOutcome({ identity, sealed, key })).toEqual(known)
    expect(openOrphanModelOutcome({ identity, sealed: sealOrphanModelOutcome({ identity, outcome: outcome(), key }), key }).usage)
      .toEqual({ kind: "unknown", reason: "settlement_unobserved" })
  })

  it("canonicalizes object key order while generating a fresh nonce for repeated seals", () => {
    const first = sealOrphanModelOutcome({ identity, outcome: outcome({ z: 1, a: { y: true, x: "v" } }), key })
    const second = sealOrphanModelOutcome({ identity, outcome: outcome({ a: { x: "v", y: true }, z: 1 }), key })
    expect(first.plaintextSha256).toBe(second.plaintextSha256)
    expect(first.nonce).not.toBe(second.nonce)
    expect(first.ciphertext).not.toBe(second.ciphertext)
  })

  it("binds every owner, attempt, start-event and original lease field in authenticated data", () => {
    const sealed = sealOrphanModelOutcome({ identity, outcome: outcome(), key })
    const replacements: Partial<OrphanModelOutcomeIdentity>[] = [
      { userId: "user-b" }, { sessionId: "session-b" }, { turnId: "turn-b" }, { rootTaskId: "root-b" },
      { stepId: "step-b" }, { attempt: 3 }, { modelStartedEventId: "event-model-started-b" },
      { leaseOwnerId: "worker-b" }, { leaseVersion: 8 }, { leaseStartedAt: "2026-12-05T10:00:01.000Z" },
    ]
    for (const change of replacements) {
      expect(codecError(() => openOrphanModelOutcome({ identity: { ...identity, ...change }, sealed, key })))
        .toBe("orphan_model_outcome_unavailable")
    }
  })

  it("rejects wrong key ids, wrong key bytes and ciphertext, tag or digest tampering uniformly", () => {
    const sealed = sealOrphanModelOutcome({ identity, outcome: outcome(), key })
    const badCiphertext: SealedOrphanModelOutcome = { ...sealed, ciphertext: `${sealed.ciphertext[0] === "A" ? "B" : "A"}${sealed.ciphertext.slice(1)}` }
    const badTag: SealedOrphanModelOutcome = { ...sealed, tag: `${sealed.tag[0] === "A" ? "B" : "A"}${sealed.tag.slice(1)}` }
    const badDigest: SealedOrphanModelOutcome = { ...sealed, plaintextSha256: `${sealed.plaintextSha256[0] === "0" ? "1" : "0"}${sealed.plaintextSha256.slice(1)}` }
    const unsupported = { ...sealed, schemaVersion: "applymate.orphan-model-outcome.sealed.v2" } as unknown as SealedOrphanModelOutcome
    const cases: { sealed: SealedOrphanModelOutcome; key: OrphanModelOutcomeKey }[] = [
      { sealed, key: { ...key, keyId: "other-key-v1" } },
      { sealed, key: { ...key, bytes: Buffer.alloc(32, 0x32) } },
      { sealed: badCiphertext, key }, { sealed: badTag, key }, { sealed: badDigest, key }, { sealed: unsupported, key },
    ]
    for (const value of cases) expect(codecError(() => openOrphanModelOutcome({ identity, ...value })))
      .toBe("orphan_model_outcome_unavailable")
  })

  it("rejects authenticated but unknown payload fields and duplicate JSON keys", () => {
    const base = outcome()
    const extra = canonical({ ...base, surprise: canary })
    expect(codecError(() => openOrphanModelOutcome({ identity, sealed: authenticatedRaw(extra), key })))
      .toBe("orphan_model_outcome_unavailable")
    const duplicate = `{"kind":"failed","kind":"completed","schemaVersion":"applymate.orphan-model-outcome.v1","usage":{"kind":"unknown","reason":"settlement_unobserved"}}`
    expect(codecError(() => openOrphanModelOutcome({ identity, sealed: authenticatedRaw(duplicate), key })))
      .toBe("orphan_model_outcome_unavailable")
  })

  it("rejects oversized payloads before sealing", () => {
    const oversized = outcome()
    if (oversized.kind !== "completed") throw new Error("fixture outcome mismatch")
    const large = { ...oversized, result: { ...oversized.result, text: "x".repeat(MAX_ORPHAN_MODEL_OUTCOME_BYTES - 64), reasoningSummary: "y".repeat(128) } }
    expect(codecError(() => sealOrphanModelOutcome({ identity, outcome: large, key }))).toBe("orphan_model_outcome_too_large")
  })

  it("round-trips a canonical payload at exactly the 1 MiB limit", () => {
    const base = outcome()
    if (base.kind !== "completed") throw new Error("fixture outcome mismatch")
    const empty = { ...base, result: { ...base.result, text: "" } }
    const text = "x".repeat(MAX_ORPHAN_MODEL_OUTCOME_BYTES - Buffer.byteLength(canonical(empty), "utf8"))
    const exact = { ...empty, result: { ...empty.result, text } }
    expect(Buffer.byteLength(canonical(exact), "utf8")).toBe(MAX_ORPHAN_MODEL_OUTCOME_BYTES)
    const restored = openOrphanModelOutcome({ identity, sealed: sealOrphanModelOutcome({ identity, outcome: exact, key }), key })
    expect(restored.kind).toBe("completed")
    if (restored.kind === "completed") {
      expect(restored.result.text.length).toBe(text.length)
      expect(restored.result.text === text).toBe(true)
    }
  })

  it("rejects a payload that crosses 1 MiB only after canonical JSON escaping", () => {
    const base = outcome()
    if (base.kind !== "completed") throw new Error("fixture outcome mismatch")
    const empty = { ...base, result: { ...base.result, text: "" } }
    const baseBytes = Buffer.byteLength(canonical(empty), "utf8")
    const length = Math.floor((MAX_ORPHAN_MODEL_OUTCOME_BYTES - baseBytes) / 2) + 1
    const plainText = "x".repeat(length), escapedText = '"'.repeat(length)
    const plain = { ...empty, result: { ...empty.result, text: plainText } }
    const escaped = { ...empty, result: { ...empty.result, text: escapedText } }
    const plainBytes = Buffer.byteLength(canonical(plain), "utf8")
    const escapedBytes = Buffer.byteLength(canonical(escaped), "utf8")
    expect(Buffer.byteLength(plainText, "utf8")).toBe(Buffer.byteLength(escapedText, "utf8"))
    expect(plainBytes).toBeLessThanOrEqual(MAX_ORPHAN_MODEL_OUTCOME_BYTES)
    expect(escapedBytes).toBeGreaterThan(MAX_ORPHAN_MODEL_OUTCOME_BYTES)
    expect(codecError(() => sealOrphanModelOutcome({ identity, outcome: escaped, key })))
      .toBe("orphan_model_outcome_too_large")
  })

  it("rejects accessors without invoking them and rejects non-JSON object forms", () => {
    const accessor = outcome() as { schemaVersion: string; kind: string; usage: unknown; result: Record<string, unknown> }
    let reads = 0
    Object.defineProperty(accessor.result, "text", { enumerable: true, configurable: true, get: () => { reads += 1; return canary } })
    expect(codecError(() => sealOrphanModelOutcome({ identity, outcome: accessor as unknown as OrphanModelOutcome, key })))
      .toBe("orphan_model_outcome_invalid")
    expect(reads).toBe(0)
    const inherited = Object.assign(Object.create({ leaked: canary }) as object, { query: "Dublin" })
    expect(codecError(() => sealOrphanModelOutcome({ identity, outcome: outcome(inherited), key }))).toBe("orphan_model_outcome_invalid")
    const cycle: Record<string, unknown> = {}; cycle.self = cycle
    expect(codecError(() => sealOrphanModelOutcome({ identity, outcome: outcome(cycle), key }))).toBe("orphan_model_outcome_invalid")
    const symbolValue = { query: "Dublin", [Symbol("hidden")]: canary }
    expect(codecError(() => sealOrphanModelOutcome({ identity, outcome: outcome(symbolValue), key }))).toBe("orphan_model_outcome_invalid")
  })

  it("rejects accessors at the call and owner identity boundary without reading them", () => {
    let reads = 0
    const request: Record<string, unknown> = { identity, key }
    Object.defineProperty(request, "outcome", { enumerable: true, get: () => { reads += 1; return outcome() } })
    expect(codecError(() => sealOrphanModelOutcome(request as unknown as Parameters<typeof sealOrphanModelOutcome>[0])))
      .toBe("orphan_model_outcome_invalid")
    const badIdentity = { ...identity }
    Object.defineProperty(badIdentity, "userId", { enumerable: true, configurable: true, get: () => { reads += 1; return canary } })
    expect(codecError(() => sealOrphanModelOutcome({ identity: badIdentity as unknown as OrphanModelOutcomeIdentity, outcome: outcome(), key })))
      .toBe("orphan_model_outcome_invalid")
    expect(reads).toBe(0)
  })

  it("bounds nested JSON depth and node count", () => {
    const nested: Record<string, unknown> = {}
    let cursor = nested
    for (let index = 0; index < 35; index += 1) {
      const child: Record<string, unknown> = {}
      cursor.next = child
      cursor = child
    }
    cursor.leaf = true
    expect(codecError(() => sealOrphanModelOutcome({ identity, outcome: outcome(nested), key })))
      .toBe("orphan_model_outcome_invalid")
    expect(codecError(() => sealOrphanModelOutcome({ identity, outcome: outcome(Array.from({ length: 20_001 }, () => true)), key })))
      .toBe("orphan_model_outcome_invalid")
  })

  it("rejects an oversized sparse tool-call array before enumeration or element access", () => {
    const calls: unknown[] = new Array(1_000_000)
    let enumerations = 0, getterReads = 0
    Object.defineProperty(calls, "0", { enumerable: true, configurable: true, get: () => { getterReads += 1; return {} } })
    const guarded = new Proxy(calls, { ownKeys: target => { enumerations += 1; return Reflect.ownKeys(target) } })
    const base = outcome()
    if (base.kind !== "completed") throw new Error("fixture outcome mismatch")
    const oversized = { ...base, result: { ...base.result, toolCalls: guarded as unknown as OrphanModelStepResult["toolCalls"] } }
    expect(codecError(() => sealOrphanModelOutcome({ identity, outcome: oversized, key }))).toBe("orphan_model_outcome_invalid")
    expect(enumerations).toBe(0)
    expect(getterReads).toBe(0)
  })

  it("returns only a fixed safe error code for unavailable seals", () => {
    const sealed = sealOrphanModelOutcome({ identity, outcome: outcome(), key })
    const errorCode = codecError(() => openOrphanModelOutcome({ identity: { ...identity, userId: canary }, sealed, key }))
    expect(errorCode).toBe("orphan_model_outcome_unavailable")
    expect(errorCode).not.toContain(canary)
  })
})
