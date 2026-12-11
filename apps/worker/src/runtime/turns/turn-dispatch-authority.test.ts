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
import { describe, expect, it } from "vitest"

import { parseTurnJobPayload, type LeasePool, type TurnLease } from "./lease.js"
import {
  admitTurnDispatchAuthority,
  turnDispatchAuthorityVerifierFromEnv,
  verifyCurrentTurnLease,
} from "./turn-dispatch-authority.js"

const keys = generateKeyPairSync("ed25519")
const privateKey = keys.privateKey
const publicKeyPem = keys.publicKey.export({ type: "spki", format: "pem" }).toString()
const userId = "user_1"
const sessionId = "session_1"
const turnId = "turn_1"
const ownerId = `web:${turnId}`
const input = { intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, goal: "Find roles" }
const now = new Date("2026-12-11T00:00:00.000Z")

function token(overrides: Record<string, unknown> = {}): string {
  const claims = parseAgentTurnDispatchAuthority({
    schemaVersion: AGENT_TURN_DISPATCH_AUTHORITY_SCHEMA,
    issuer: AGENT_TURN_DISPATCH_AUTHORITY_ISSUER,
    audience: AGENT_TURN_DISPATCH_AUTHORITY_AUDIENCE,
    keyId: "web-ed25519-1", userId, sessionId, turnId, ownerId,
    inputDigest: agentTurnDispatchInputDigest(input), nonce: "A".repeat(43),
    issuedAtMs: now.getTime(), expiresAtMs: now.getTime() + 60_000,
    ...overrides,
  })
  if (!claims) throw new Error("invalid_test_claims")
  const bytes = Buffer.from(canonicalJson(claims), "utf8")
  return `${bytes.toString("base64url")}.${sign(null, bytes, privateKey).toString("base64url")}`
}

function identityPool(row: Record<string, unknown> = {
  turnId, sessionId, turnUserId: userId, sessionUserId: userId, source: "user",
  executionMode: "canonical_task_graph", input,
}) {
  const statements: string[] = []
  const client = {
    query: async (sql: string) => {
      statements.push(sql)
      return sql.includes('SELECT turn."id" AS "turnId"') ? { rows: [row], rowCount: 1 } : { rows: [], rowCount: 1 }
    },
    release() {},
  }
  return { pool: { connect: async () => client } as unknown as LeasePool, statements }
}

const lease: TurnLease = {
  turnId, sessionId, ownerId, userId, leaseVersion: 4,
  leaseStartedAt: new Date(now.getTime()), leaseExpiresAt: new Date(now.getTime() + 60_000),
}
const currentLeaseRow = {
  turnId, sessionId, turnUserId: userId, sessionUserId: userId, source: "user",
  executionMode: "canonical_task_graph", input, ownerId,
  leaseVersion: 4, leaseStartedAt: lease.leaseStartedAt, leaseExpiresAt: lease.leaseExpiresAt,
}

describe("Worker Web Turn authority verification", () => {
  it("loads only public Ed25519 verification keys and requires a key set when enabled", () => {
    expect(() => turnDispatchAuthorityVerifierFromEnv({ AGENT_TURN_OWNER_AUTHORITY_REQUIRED: "true" })).toThrow()
    const verifier = turnDispatchAuthorityVerifierFromEnv({
      AGENT_TURN_OWNER_AUTHORITY_REQUIRED: "true",
      AGENT_TURN_OWNER_AUTHORITY_PUBLIC_KEYS: JSON.stringify({ "web-ed25519-1": publicKeyPem }),
    })
    expect(verifier.required).toBe(true)
    expect(verifier.keys.get("web-ed25519-1")?.asymmetricKeyType).toBe("ed25519")
    expect(() => turnDispatchAuthorityVerifierFromEnv({
      AGENT_TURN_OWNER_AUTHORITY_REQUIRED: "true",
      AGENT_TURN_OWNER_AUTHORITY_PUBLIC_KEYS: JSON.stringify({
        "web-ed25519-1": privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      }),
    })).toThrow()
  })

  it("verifies the signature before reading the exact signed Session, Turn, source and input", async () => {
    const payload = parseTurnJobPayload({ turnId, sessionId, ownerId, webOwnerAuthority: token() })!
    const fake = identityPool()
    const verifier = turnDispatchAuthorityVerifierFromEnv({
      AGENT_TURN_OWNER_AUTHORITY_REQUIRED: "true",
      AGENT_TURN_OWNER_AUTHORITY_PUBLIC_KEYS: JSON.stringify({ "web-ed25519-1": publicKeyPem }),
    })
    await expect(admitTurnDispatchAuthority(fake.pool, payload, verifier, now)).resolves.toMatchObject({
      userId, sessionId, turnId, ownerId, inputDigest: agentTurnDispatchInputDigest(input),
    })
    expect(fake.statements.some(sql => sql.includes('JOIN "agent_sessions"'))).toBe(true)

    const bad = identityPool()
    const invalidPayload = { ...payload, ownerId: "web:other-turn" }
    await expect(admitTurnDispatchAuthority(bad.pool, invalidPayload, verifier, now)).rejects.toThrow()
    expect(bad.statements).toHaveLength(0)
  })

  it.each([
    ["changed owner", { turnId, sessionId, ownerId: "other-owner", webOwnerAuthority: token() }],
    ["changed session", { turnId, sessionId: "other-session", ownerId, webOwnerAuthority: token() }],
    ["changed Turn", { turnId: "other-turn", sessionId, ownerId, webOwnerAuthority: token() }],
    ["expired", { turnId, sessionId, ownerId, webOwnerAuthority: token({ issuedAtMs: now.getTime() - 60_000, expiresAtMs: now.getTime() }) }],
  ])("rejects %s before any lease work", async (_label, payload) => {
    const fake = identityPool()
    const verifier = turnDispatchAuthorityVerifierFromEnv({
      AGENT_TURN_OWNER_AUTHORITY_REQUIRED: "true",
      AGENT_TURN_OWNER_AUTHORITY_PUBLIC_KEYS: JSON.stringify({ "web-ed25519-1": publicKeyPem }),
    })
    await expect(admitTurnDispatchAuthority(fake.pool, payload as never, verifier, now)).rejects.toThrow()
    expect(fake.statements).toHaveLength(0)
  })

  it.each([
    ["foreign owner", { turnUserId: "other-user", sessionUserId: "other-user" }],
    ["non-user source", { source: "automation" }],
    ["legacy execution mode", { executionMode: "legacy_pipeline_adapter" }],
    ["changed input", { input: { ...input, goal: "Changed" } }],
    ["wrong intent", { input: { intent: { kind: "interactive_discovery_shortlist", version: 1 }, goal: "Find roles" } }],
  ])("rejects a durable Turn with %s", async (_label, change) => {
    const fake = identityPool({
      turnId, sessionId, turnUserId: userId, sessionUserId: userId, source: "user",
      executionMode: "canonical_task_graph", input, ...change,
    })
    const verifier = turnDispatchAuthorityVerifierFromEnv({
      AGENT_TURN_OWNER_AUTHORITY_REQUIRED: "true",
      AGENT_TURN_OWNER_AUTHORITY_PUBLIC_KEYS: JSON.stringify({ "web-ed25519-1": publicKeyPem }),
    })
    await expect(admitTurnDispatchAuthority(
      fake.pool, parseTurnJobPayload({ turnId, sessionId, ownerId, webOwnerAuthority: token() })!, verifier, now,
    )).rejects.toThrow()
  })

  it.each([
    { ...currentLeaseRow, leaseVersion: 3 },
    { ...currentLeaseRow, turnUserId: "other-user" },
    { ...currentLeaseRow, leaseExpiresAt: new Date(now.getTime()) },
  ])("requires the exact positive live database leaseVersion", async row => {
    const fake = identityPool(row)
    const claims = parseAgentTurnDispatchAuthority({
      schemaVersion: AGENT_TURN_DISPATCH_AUTHORITY_SCHEMA,
      issuer: AGENT_TURN_DISPATCH_AUTHORITY_ISSUER,
      audience: AGENT_TURN_DISPATCH_AUTHORITY_AUDIENCE,
      keyId: "web-ed25519-1", userId, sessionId, turnId, ownerId,
      inputDigest: agentTurnDispatchInputDigest(input), nonce: "A".repeat(43),
      issuedAtMs: now.getTime(), expiresAtMs: now.getTime() + 60_000,
    })!
    if (row.leaseVersion === 4 && row.turnUserId === userId && row.leaseExpiresAt instanceof Date && row.leaseExpiresAt > now) {
      await expect(verifyCurrentTurnLease(fake.pool, lease, claims, now)).resolves.toBeUndefined()
    } else await expect(verifyCurrentTurnLease(fake.pool, lease, claims, now)).rejects.toThrow()
  })
})
