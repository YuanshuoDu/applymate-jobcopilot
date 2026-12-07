import { afterEach, describe, expect, it, vi } from "vitest"

import { createReviewedFillOwnerLookupProof, createTenantContextProof, reviewedFillOwnerLookupProofConfigured } from "./tenant-context-proof"

const identity = {
  backendPid: 4312,
  transactionId: "92751",
  databaseName: "applymate_agent_brain_ci",
  sessionUser: "applymate_full_loop_web",
  activeRole: "applymate_candidate",
}

describe("tenant context proof", () => {
  afterEach(() => vi.unstubAllEnvs())

  it("fails closed when the private proof key is absent or malformed", async () => {
    vi.stubEnv("RLS_TENANT_CONTEXT_KEY_ID", "run-key")
    vi.stubEnv("RLS_TENANT_CONTEXT_SIGNING_KEY", "")
    await expect(createTenantContextProof("owner-a", 1, identity)).resolves.toBeNull()
    vi.stubEnv("RLS_TENANT_CONTEXT_SIGNING_KEY", "00")
    await expect(createTenantContextProof("owner-a", 1, identity)).resolves.toBeNull()
  })

  it("preflights the private owner-lookup signing configuration without exposing it", () => {
    vi.stubEnv("RLS_TENANT_CONTEXT_KEY_ID", "run-key")
    vi.stubEnv("RLS_TENANT_CONTEXT_SIGNING_KEY", "")
    expect(reviewedFillOwnerLookupProofConfigured()).toBe(false)
    vi.stubEnv("RLS_TENANT_CONTEXT_SIGNING_KEY", "ab".repeat(32))
    expect(reviewedFillOwnerLookupProofConfigured()).toBe(true)
    vi.stubEnv("RLS_TENANT_CONTEXT_KEY_ID", "not safe")
    expect(reviewedFillOwnerLookupProofConfigured()).toBe(false)
  })

  it("signs a closed assertion bound to the exact database transaction identity", async () => {
    vi.stubEnv("RLS_TENANT_CONTEXT_KEY_ID", "run-key")
    vi.stubEnv("RLS_TENANT_CONTEXT_SIGNING_KEY", "ab".repeat(32))
    const proof = await createTenantContextProof("owner-a", 7, identity, 1_800_000_000_000)
    expect(proof).not.toBeNull()
    const claims = proof!.payload.split("|")
    expect(claims).toHaveLength(12)
    expect(claims.slice(0, 11)).toEqual([
      "applymate.tenant-context.v1", "run-key", "owner-a", "7", identity.sessionUser,
      identity.activeRole, identity.databaseName, "4312", "92751", "1800000000000", "1800000030000",
    ])
    expect(claims[11]).toMatch(/^[a-f0-9]{32}$/)
    expect(proof!.signature).toMatch(/^[a-f0-9]{64}$/)
  })

  it("rejects malformed or incomplete database identity before signing", async () => {
    vi.stubEnv("RLS_TENANT_CONTEXT_KEY_ID", "run-key")
    vi.stubEnv("RLS_TENANT_CONTEXT_SIGNING_KEY", "ab".repeat(32))
    await expect(createTenantContextProof("owner-a", 1, { ...identity, backendPid: 0 })).resolves.toBeNull()
    await expect(createTenantContextProof("owner-a", 1, { ...identity, activeRole: "applymate_candidate|other" })).resolves.toBeNull()
    await expect(createTenantContextProof("owner-a", 1, { ...identity, transactionId: "not-an-xid" })).resolves.toBeNull()
    await expect(createTenantContextProof("owner-a", -1, identity)).resolves.toBeNull()
  })

  it("signs only an exact owner-lookup outbox ID and transaction, without a user claim", async () => {
    vi.stubEnv("RLS_TENANT_CONTEXT_KEY_ID", "run-key")
    vi.stubEnv("RLS_TENANT_CONTEXT_SIGNING_KEY", "ab".repeat(32))
    const proof = await createReviewedFillOwnerLookupProof("handoff-row", identity, 1_800_000_000_000)
    expect(proof).not.toBeNull()
    const claims = proof!.payload.split("|")
    expect(claims).toHaveLength(11)
    expect(claims.slice(0, 10)).toEqual([
      "applymate.reviewed-fill-owner-lookup.v1", "run-key", "handoff-row", identity.sessionUser,
      identity.activeRole, identity.databaseName, "4312", "92751", "1800000000000", "1800000030000",
    ])
    expect(claims[10]).toMatch(/^[a-f0-9]{32}$/)
    expect(proof!.signature).toMatch(/^[a-f0-9]{64}$/)
    expect(proof!.payload).not.toContain("owner-a")
  })

  it("rejects malformed IDs and non-candidate transaction identities before signing", async () => {
    vi.stubEnv("RLS_TENANT_CONTEXT_KEY_ID", "run-key")
    vi.stubEnv("RLS_TENANT_CONTEXT_SIGNING_KEY", "ab".repeat(32))
    await expect(createReviewedFillOwnerLookupProof("foreign id", identity)).resolves.toBeNull()
    await expect(createReviewedFillOwnerLookupProof("handoff-row", { ...identity, activeRole: "applymate_web" })).resolves.toBeNull()
    await expect(createReviewedFillOwnerLookupProof("handoff-row", { ...identity, backendPid: 0 })).resolves.toBeNull()
    await expect(createReviewedFillOwnerLookupProof("handoff-row", identity, Number.MAX_SAFE_INTEGER)).resolves.toBeNull()
  })
})
