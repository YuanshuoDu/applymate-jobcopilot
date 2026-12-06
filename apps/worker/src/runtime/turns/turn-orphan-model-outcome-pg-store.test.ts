import { readFile } from "node:fs/promises"
import { describe, expect, it, vi } from "vitest"
import { sealOrphanModelOutcome, type OrphanModelOutcomeIdentity, type OrphanModelOutcomeKey, type SealedOrphanModelOutcome } from "./turn-orphan-model-outcome.js"
import { createPgOrphanModelOutcomePrivateStore, OrphanModelOutcomePgStoreError, type OrphanModelOutcomeTransaction } from "./turn-orphan-model-outcome-pg-store.js"

const identity: OrphanModelOutcomeIdentity = {
  userId: "user-a", sessionId: "session-a", turnId: "turn-a", rootTaskId: "root-a", stepId: "step-a", attempt: 2,
  modelStartedEventId: "event-model-started-a", leaseOwnerId: "worker-a", leaseVersion: 7, leaseStartedAt: "2026-12-05T10:00:00.000Z",
}
const key: OrphanModelOutcomeKey = { keyId: "test-key-v1", bytes: Buffer.alloc(32, 0x31) }
const sealed = sealOrphanModelOutcome({ identity, key, outcome: {
  schemaVersion: "applymate.orphan-model-outcome.v1", kind: "failed", failureCode: "provider_error",
  usage: { kind: "unknown", reason: "provider_error" },
} })
const sealedJsonStringFields = ["schemaVersion", "algorithm", "keyId", "nonce", "tag", "ciphertext", "plaintextSha256"] as const
const store = createPgOrphanModelOutcomePrivateStore()

type Call = { sql: string; values?: unknown[] }
function clientWith(handler: (call: Call) => { rows: Record<string, unknown>[] }) {
  const calls: Call[] = []
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    const call = { sql, values }
    calls.push(call)
    const result = handler(call)
    return { rows: result.rows, rowCount: result.rows.length }
  })
  return { client: { query, release: vi.fn() } as unknown as OrphanModelOutcomeTransaction, calls, query }
}

function existingRow(identityValue: OrphanModelOutcomeIdentity = identity, sealedValue: SealedOrphanModelOutcome = sealed) {
  return { ...identityValue, sealedOutcome: sealedValue }
}

async function safeError(action: () => Promise<unknown>) {
  try { await action() } catch (error: unknown) {
    if (error instanceof OrphanModelOutcomePgStoreError) return { code: error.code, message: error.message }
  }
  return null
}

describe("private orphan model outcome PostgreSQL adapter", () => {
  it("inserts only the sealed envelope through the caller's query client", async () => {
    const fake = clientWith(call => call.sql.startsWith("INSERT INTO") ? { rows: [{ stepId: identity.stepId }] } : { rows: [] })
    const result = await store.persistInEffectCloseTransaction({ transaction: fake.client, identity, sealed })
    expect(result).toBe("inserted")
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0]?.sql).toContain('"sealedOutcome"')
    expect(fake.calls[0]?.sql).toContain("$11::JSONB")
    expect(fake.calls[0]?.values?.[10]).toBe(JSON.stringify(sealed))
    expect(fake.calls[0]?.values?.[10]).not.toContain("provider_error")
  })

  it("rejects a pool-like query object that is not a checked-out client", async () => {
    const fake = clientWith(() => ({ rows: [] }))
    const poolLike = { query: fake.query } as unknown as OrphanModelOutcomeTransaction
    expect(await safeError(() => store.persistInEffectCloseTransaction({ transaction: poolLike, identity, sealed })))
      .toEqual({ code: "orphan_model_outcome_store_invalid", message: "orphan_model_outcome_store_invalid" })
    expect(fake.calls).toHaveLength(0)
  })

  it("returns same only for the exact identity and complete sealed envelope", async () => {
    const fake = clientWith(call => call.sql.startsWith("INSERT INTO") ? { rows: [] } : { rows: [existingRow()] })
    expect(await store.persistInEffectCloseTransaction({ transaction: fake.client, identity, sealed })).toBe("same")
    expect(fake.calls[1]?.sql).toContain("FOR SHARE")

    const resealed = sealOrphanModelOutcome({ identity, key, outcome: {
      schemaVersion: "applymate.orphan-model-outcome.v1", kind: "failed", failureCode: "provider_error",
      usage: { kind: "unknown", reason: "provider_error" },
    } })
    expect(resealed.plaintextSha256).toBe(sealed.plaintextSha256)
    expect(resealed.nonce).not.toBe(sealed.nonce)
    const drift = clientWith(call => call.sql.startsWith("INSERT INTO") ? { rows: [] } : { rows: [existingRow()] })
    expect(await store.persistInEffectCloseTransaction({ transaction: drift.client, identity, sealed: resealed })).toBe("conflict")
  })

  it("does not overwrite a row whose owner, lineage, attempt, start, or lease differs", async () => {
    const mismatches: Partial<OrphanModelOutcomeIdentity>[] = [
      { userId: "other-user" }, { sessionId: "other-session" }, { turnId: "other-turn" }, { rootTaskId: "other-root" },
      { attempt: 3 }, { modelStartedEventId: "other-start" }, { leaseOwnerId: "other-worker" },
      { leaseVersion: 8 }, { leaseStartedAt: "2026-12-05T10:00:01.000Z" },
    ]
    for (const mismatch of mismatches) {
      const mismatched = { ...identity, ...mismatch }
      const fake = clientWith(call => call.sql.startsWith("INSERT INTO") ? { rows: [] } : { rows: [existingRow(mismatched)] })
      expect(await store.persistInEffectCloseTransaction({ transaction: fake.client, identity, sealed })).toBe("conflict")
      expect(fake.calls.every(call => !/^\s*UPDATE\b/i.test(call.sql))).toBe(true)
    }
  })

  it("locks by owner and Step, then verifies every identity field before returning ciphertext", async () => {
    const found = clientWith(() => ({ rows: [existingRow()] }))
    expect(await store.readInRecoveryTransaction({ transaction: found.client, identity })).toEqual(sealed)
    const call = found.calls[0]
    expect(call?.sql).toContain('FROM "agent_orphan_model_outcomes" WHERE "userId" = $1 AND "stepId" = $2 FOR SHARE')
    expect(call?.sql).toContain('"modelStartedEventId"')
    expect(call?.sql).toContain('"leaseStartedAt"')
    expect(call?.values).toEqual([identity.userId, identity.stepId])

    const driftedIdentities: Partial<OrphanModelOutcomeIdentity>[] = [
      { userId: "other-user" }, { sessionId: "other-session" }, { turnId: "other-turn" },
      { rootTaskId: "other-root" }, { stepId: "other-step" },
      { attempt: 3 }, { modelStartedEventId: "other-start" }, { leaseOwnerId: "other-worker" },
      { leaseVersion: 8 }, { leaseStartedAt: "2026-12-05T10:00:01.000Z" },
    ]
    for (const drift of driftedIdentities) {
      const mismatchedRow = clientWith(() => ({ rows: [existingRow({ ...identity, ...drift })] }))
      expect(await safeError(() => store.readInRecoveryTransaction({ transaction: mismatchedRow.client, identity })))
        .toEqual({ code: "orphan_model_outcome_store_unavailable", message: "orphan_model_outcome_store_unavailable" })
    }

    // RLS can hide another tenant's row; this result is indistinguishable from absence.
    // The later recovery caller must treat null as unavailable, never as replay authority.
    const ownerInvisible = clientWith(() => ({ rows: [] }))
    expect(await store.readInRecoveryTransaction({ transaction: ownerInvisible.client, identity })).toBeNull()
    expect(ownerInvisible.calls[0]?.values).toEqual([identity.userId, identity.stepId])
  })

  it("fails malformed rows and database errors with fixed messages", async () => {
    const malformed = clientWith(() => ({ rows: [{ sealedOutcome: { schemaVersion: "unknown" } }] }))
    expect(await safeError(() => store.readInRecoveryTransaction({ transaction: malformed.client, identity })))
      .toEqual({ code: "orphan_model_outcome_store_unavailable", message: "orphan_model_outcome_store_unavailable" })

    const broken = clientWith(() => { throw new Error("private result must not escape") })
    expect(await safeError(() => store.persistInEffectCloseTransaction({ transaction: broken.client, identity, sealed })))
      .toEqual({ code: "orphan_model_outcome_store_unavailable", message: "orphan_model_outcome_store_unavailable" })
  })

  it("rejects accessor and oversized sealed inputs before querying", async () => {
    let getterCalled = false
    const accessor = { ...sealed }
    Object.defineProperty(accessor, "ciphertext", { enumerable: true, get: () => { getterCalled = true; return sealed.ciphertext } })
    const fake = clientWith(() => ({ rows: [] }))
    expect(await safeError(() => store.persistInEffectCloseTransaction({ transaction: fake.client, identity, sealed: accessor as SealedOrphanModelOutcome })))
      .toEqual({ code: "orphan_model_outcome_store_invalid", message: "orphan_model_outcome_store_invalid" })
    expect(getterCalled).toBe(false)
    expect(fake.calls).toHaveLength(0)
    const oversized = { ...sealed, ciphertext: "A".repeat(1_398_103) }
    expect(await safeError(() => store.persistInEffectCloseTransaction({ transaction: fake.client, identity, sealed: oversized as SealedOrphanModelOutcome })))
      .toEqual({ code: "orphan_model_outcome_store_invalid", message: "orphan_model_outcome_store_invalid" })
    expect(fake.calls).toHaveLength(0)
  })

  it("closes JSONB CHECK nullability and rejects non-string envelope members", async () => {
    const migration = await readFile(new URL("../../../../web/prisma/migrations/20261205142000_add_agent_orphan_model_outcomes/migration.sql", import.meta.url), "utf8")
    const constraintMatch = migration.match(/CONSTRAINT "agent_orphan_model_outcomes_sealed_envelope_check" CHECK \(\(([\s\S]*?)\) IS TRUE\),/)
    if (!constraintMatch?.[1]) throw new Error("sealed outcome migration constraint is missing")
    const constraint = constraintMatch[1]
    expect(constraint).toContain("?& ARRAY[")
    expect(constraintMatch[0]).toContain(") IS TRUE")
    for (const field of sealedJsonStringFields) {
      expect(constraint).toContain(`jsonb_typeof("sealedOutcome"->'${field}') = 'string'`)
    }
    const nonEmptyValidators = [
      "'schemaVersion' = 'applymate.orphan-model-outcome.sealed.v1'",
      "'algorithm' = 'aes-256-gcm'",
      "octet_length(\"sealedOutcome\"->>'keyId') BETWEEN 1 AND 256",
      "->>'nonce' ~ '^[A-Za-z0-9_-]{16}$'",
      "->>'tag' ~ '^[A-Za-z0-9_-]{22}$'",
      "octet_length(\"sealedOutcome\"->>'ciphertext') BETWEEN 1 AND 1398102",
      "->>'plaintextSha256' ~ '^[0-9a-f]{64}$'",
      "btrim(\"sealedOutcome\"->>'keyId'",
      "translate(\"sealedOutcome\"->>'keyId'",
      "chr(12288) || chr(65279)",
      "right(\"sealedOutcome\"->>'tag', 1) ~ '^[AQgw]$'",
      "right(\"sealedOutcome\"->>'ciphertext', 1) ~ '^[AQgw]$'",
      "right(\"sealedOutcome\"->>'ciphertext', 1) ~ '^[AEIMQUYcgkosw048]$'",
    ]
    expect(nonEmptyValidators.every(validator => constraint.includes(validator))).toBe(true)

    const validEnvelope = JSON.parse(JSON.stringify(sealed)) as Record<string, unknown>
    const hasOnlyStringMembers = (candidate: Record<string, unknown>) =>
      sealedJsonStringFields.every(field => typeof candidate[field] === "string")
    expect(hasOnlyStringMembers(validEnvelope)).toBe(true)
    for (const field of ["nonce", "tag", "ciphertext"] as const) {
      const encoded = String(validEnvelope[field])
      expect(Buffer.from(encoded, "base64url").toString("base64url")).toBe(encoded)
    }
    expect(Buffer.from("AB", "base64url").toString("base64url")).not.toBe("AB")
    expect(Buffer.from("AAB", "base64url").toString("base64url")).not.toBe("AAB")
    const invalidJsonValues: readonly unknown[] = [null, 17, true, [], {}]
    for (const field of sealedJsonStringFields) {
      for (const invalidValue of invalidJsonValues) {
        const malformed = { ...validEnvelope, [field]: invalidValue }
        expect(hasOnlyStringMembers(malformed)).toBe(false)
      }
    }

    const fake = clientWith(() => ({ rows: [] }))
    const invalidKeyIds = [" key", "key ", "\tkey", "key\nid", "\u00a0key", "key\u2003"]
    for (const keyId of invalidKeyIds) {
      expect(await safeError(() => store.persistInEffectCloseTransaction({
        transaction: fake.client, identity, sealed: { ...sealed, keyId } as SealedOrphanModelOutcome,
      }))).toEqual({ code: "orphan_model_outcome_store_invalid", message: "orphan_model_outcome_store_invalid" })
    }
    for (const invalidBase64 of [
      { ...sealed, tag: `${sealed.tag.slice(0, -1)}B` },
      { ...sealed, ciphertext: "AB" },
      { ...sealed, ciphertext: "AAB" },
    ]) {
      expect(await safeError(() => store.persistInEffectCloseTransaction({
        transaction: fake.client, identity, sealed: invalidBase64 as SealedOrphanModelOutcome,
      }))).toEqual({ code: "orphan_model_outcome_store_invalid", message: "orphan_model_outcome_store_invalid" })
    }
    expect(fake.calls).toHaveLength(0)
  })

  it("declares owner isolation, cascaded deletion, immutable rows and minimal lock privileges", async () => {
    const migration = await readFile(new URL("../../../../web/prisma/migrations/20261205142000_add_agent_orphan_model_outcomes/migration.sql", import.meta.url), "utf8")
    const schema = await readFile(new URL("../../../../web/prisma/schema.prisma", import.meta.url), "utf8")
    const requiredMigrationFacts = [
      'FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE',
      'FOREIGN KEY ("sessionId", "userId") REFERENCES "agent_sessions"("id", "userId") ON DELETE CASCADE',
      'FOREIGN KEY ("turnId", "sessionId", "userId") REFERENCES "agent_turns"("id", "sessionId", "userId") ON DELETE CASCADE',
      'FOREIGN KEY ("rootTaskId", "turnId", "sessionId") REFERENCES "sub_agent_tasks"("id", "turnId", "sessionId") ON DELETE CASCADE',
      'FOREIGN KEY ("stepId", "turnId", "sessionId") REFERENCES "agent_steps"("id", "turnId", "sessionId") ON DELETE CASCADE',
      "ENABLE ROW LEVEL SECURITY", "current_setting('app.user_id', true)",
      'GRANT SELECT ON TABLE "agent_orphan_model_outcomes"',
      'GRANT UPDATE ("stepId") ON TABLE "agent_orphan_model_outcomes"',
      'WITH CHECK (false)', 'BEFORE UPDATE ON "agent_orphan_model_outcomes"',
    ]
    expect(requiredMigrationFacts.map(fact => migration.includes(fact))).toEqual(requiredMigrationFacts.map(() => true))
    expect(migration.includes('agent_orphan_model_outcomes_tenant_insert')).toBe(false)
    expect(migration.includes('GRANT INSERT')).toBe(false)
    expect(migration.includes("GRANT DELETE")).toBe(false)
    expect(migration.includes("BEFORE DELETE")).toBe(false)
    expect(migration.includes('"agent_outbox"')).toBe(false)
    expect(schema.includes('@@unique([id, turnId, sessionId], map: "sub_agent_tasks_id_turnId_sessionId_key")')).toBe(true)
    expect(schema.includes('model AgentOrphanModelOutcome')).toBe(true)
    expect(schema.includes('fields: [rootTaskId, turnId, sessionId], references: [id, turnId, sessionId]')).toBe(true)
  })
})
