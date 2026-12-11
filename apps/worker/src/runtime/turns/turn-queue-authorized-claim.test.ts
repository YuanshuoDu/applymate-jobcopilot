import { generateKeyPairSync, sign } from "node:crypto"

import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import {
  AGENT_TURN_DISPATCH_AUTHORITY_AUDIENCE,
  AGENT_TURN_DISPATCH_AUTHORITY_ISSUER,
  AGENT_TURN_DISPATCH_AUTHORITY_SCHEMA,
  agentTurnDispatchInputDigest,
  canonicalJson,
  parseAgentTurnDispatchAuthority,
} from "@jobcopilot/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"

const leaseMocks = vi.hoisted(() => ({ claim: vi.fn(), release: vi.fn() }))
vi.mock("./lease.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./lease.js")>()
  return { ...actual, claimTurnLeaseForDispatch: leaseMocks.claim, releaseTurnLease: leaseMocks.release }
})

import { claimAuthorizedTurnJob } from "./turn-queue-authorized-claim.js"
import { TurnLeaseError, type LeasePool, type TurnJobPayload, type TurnLease } from "./lease.js"
import { turnDispatchAuthorityVerifierFromEnv } from "./turn-dispatch-authority.js"

const keys = generateKeyPairSync("ed25519")
const publicKeyPem = keys.publicKey.export({ type: "spki", format: "pem" }).toString()
const userId = "user_1"
const sessionId = "session_1"
const turnId = "turn_1"
const ownerId = `web:${turnId}`
const input = { intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, goal: "Find roles" }
const now = new Date("2026-12-11T00:00:00.000Z")
const lease: TurnLease = {
  turnId, sessionId, ownerId, userId, leaseVersion: 4,
  leaseStartedAt: new Date(now.getTime()), leaseExpiresAt: new Date(now.getTime() + 60_000),
}
const leaseRow = {
  turnId, sessionId, turnUserId: userId, sessionUserId: userId, source: "user",
  executionMode: "canonical_task_graph", input, ownerId, leaseVersion: 4,
  leaseStartedAt: lease.leaseStartedAt, leaseExpiresAt: lease.leaseExpiresAt,
}

function signedToken(timing: { issuedAtMs?: number; expiresAtMs?: number } = {}): string {
  const claims = parseAgentTurnDispatchAuthority({
    schemaVersion: AGENT_TURN_DISPATCH_AUTHORITY_SCHEMA,
    issuer: AGENT_TURN_DISPATCH_AUTHORITY_ISSUER,
    audience: AGENT_TURN_DISPATCH_AUTHORITY_AUDIENCE,
    keyId: "web-ed25519-1", userId, sessionId, turnId, ownerId,
    inputDigest: agentTurnDispatchInputDigest(input), nonce: "B".repeat(43),
    issuedAtMs: timing.issuedAtMs ?? now.getTime(), expiresAtMs: timing.expiresAtMs ?? now.getTime() + 60_000,
  })!
  const bytes = Buffer.from(canonicalJson(claims), "utf8")
  return `${bytes.toString("base64url")}.${sign(null, bytes, keys.privateKey).toString("base64url")}`
}

function fakePool(currentLease = leaseRow) {
  const statements: Array<{ sql: string; params?: unknown[] }> = []
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      statements.push({ sql, params })
      if (sql.includes('turn."leaseOwnerId" AS "ownerId"')) return { rows: [currentLease], rowCount: 1 }
      if (sql.includes('turn."source"')) return { rows: [{
        turnId, sessionId, turnUserId: userId, sessionUserId: userId, source: "user",
        executionMode: "canonical_task_graph", input,
      }], rowCount: 1 }
      return { rows: [], rowCount: 1 }
    },
    release: vi.fn(),
  }
  return { pool: { connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool, statements }
}

const verifier = turnDispatchAuthorityVerifierFromEnv({
  AGENT_TURN_OWNER_AUTHORITY_REQUIRED: "true",
  AGENT_TURN_OWNER_AUTHORITY_PUBLIC_KEYS: JSON.stringify({ "web-ed25519-1": publicKeyPem }),
})

beforeEach(() => {
  leaseMocks.claim.mockReset().mockResolvedValue(lease)
  leaseMocks.release.mockReset().mockResolvedValue(true)
})

describe("authorized Turn lease claim", () => {
  it("rejects an unsigned required-mode dispatch before lease claim or execution handoff", async () => {
    const fake = fakePool()
    const payload: TurnJobPayload = { turnId, sessionId, ownerId }
    const result = await claimAuthorizedTurnJob({
      pool: fake.pool, payload, dispatchGeneration: 0, attemptsMade: 0, now: () => now, leaseMs: 60_000, verifier,
    })
    expect(result).toEqual({ status: "dead_lettered", reasonCode: "schema_invalid_payload" })
    expect(leaseMocks.claim).not.toHaveBeenCalled()
    expect(fake.statements.some(({ sql }) => sql.includes('SELECT turn."id" AS "turnId"'))).toBe(false)
    const event = fake.statements.find(({ sql }) => sql.includes('INSERT INTO "agent_outbox"'))?.params?.[4]
    expect(JSON.stringify(event)).not.toContain("webOwnerAuthority")
  })

  it("dead-letters an expired grant without claiming or extending its authorization", async () => {
    const fake = fakePool()
    const payload: TurnJobPayload = {
      turnId, sessionId, ownerId,
      webOwnerAuthority: signedToken({ issuedAtMs: now.getTime() - 60_000, expiresAtMs: now.getTime() }),
    }
    const result = await claimAuthorizedTurnJob({
      pool: fake.pool, payload, dispatchGeneration: 0, attemptsMade: 0, now: () => now, leaseMs: 60_000, verifier,
    })
    expect(result).toEqual({ status: "dead_lettered", reasonCode: "schema_invalid_payload" })
    expect(leaseMocks.claim).not.toHaveBeenCalled()
    expect(fake.statements.some(({ sql }) => sql.includes('turn."source"'))).toBe(false)
  })

  it("verifies Web proof, claims once and checks the exact current leaseVersion before returning", async () => {
    const fake = fakePool()
    const payload: TurnJobPayload = { turnId, sessionId, ownerId, webOwnerAuthority: signedToken() }
    const result = await claimAuthorizedTurnJob({
      pool: fake.pool, payload, dispatchGeneration: 0, attemptsMade: 0, now: () => now, leaseMs: 60_000, verifier,
    })
    expect(result).toBe(lease)
    expect(leaseMocks.claim).toHaveBeenCalledWith(fake.pool, payload, 0, now, 60_000)
    expect(fake.statements.some(({ sql, params }) => sql.includes('"leaseVersion" = $5') && params?.[4] === 4)).toBe(true)
    expect(leaseMocks.release).not.toHaveBeenCalled()
  })

  it("fails closed and releases its claim if the current database lease changed", async () => {
    const fake = fakePool({ ...leaseRow, leaseVersion: 5 })
    const payload: TurnJobPayload = { turnId, sessionId, ownerId, webOwnerAuthority: signedToken() }
    const result = await claimAuthorizedTurnJob({
      pool: fake.pool, payload, dispatchGeneration: 0, attemptsMade: 0, now: () => now, leaseMs: 60_000, verifier,
    })
    expect(result).toEqual({ status: "dead_lettered", reasonCode: "schema_invalid_payload" })
    expect(leaseMocks.claim).toHaveBeenCalledOnce()
    expect(leaseMocks.release).toHaveBeenCalledWith(fake.pool, lease, "failed", now)
  })

  it("keeps replayed same-Turn grants behind the single conditional lease claim", async () => {
    const fake = fakePool()
    const payload: TurnJobPayload = { turnId, sessionId, ownerId, webOwnerAuthority: signedToken() }
    leaseMocks.claim.mockResolvedValueOnce(lease).mockRejectedValueOnce(
      new TurnLeaseError("lease_not_available", "Turn is no longer available for execution"),
    )
    const results = await Promise.allSettled([1, 2].map(() => claimAuthorizedTurnJob({
      pool: fake.pool, payload, dispatchGeneration: 0, attemptsMade: 0, now: () => now, leaseMs: 60_000, verifier,
    })))
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1)
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1)
    expect(leaseMocks.claim).toHaveBeenCalledTimes(2)
  })
})
