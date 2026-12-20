import { describe, expect, it } from "vitest"

import {
  AGENT_TURN_DISPATCH_AUTHORITY_AUDIENCE,
  AGENT_TURN_DISPATCH_AUTHORITY_ISSUER,
  AGENT_TURN_DISPATCH_AUTHORITY_SCHEMA,
  agentTurnDispatchInputDigest,
  parseAgentTurnDispatchAuthority,
} from "./agent-turn-dispatch-authority.js"

const valid = {
  schemaVersion: AGENT_TURN_DISPATCH_AUTHORITY_SCHEMA,
  issuer: AGENT_TURN_DISPATCH_AUTHORITY_ISSUER,
  audience: AGENT_TURN_DISPATCH_AUTHORITY_AUDIENCE,
  keyId: "web-ed25519-1",
  userId: "user-1",
  sessionId: "session-1",
  turnId: "turn-1",
  ownerId: "web:turn-1",
  inputDigest: `sha256:${"a".repeat(64)}`,
  nonce: "A".repeat(43),
  issuedAtMs: 100,
  expiresAtMs: 200,
}

describe("Agent Turn dispatch authority schema", () => {
  it("parses the exact Web issuer, Worker audience, and Turn-bound claims", () => {
    expect(parseAgentTurnDispatchAuthority(valid)).toEqual(valid)
  })

  it.each([
    { ...valid, ownerId: "web:other-turn" },
    { ...valid, inputDigest: "sha256:bad" },
    { ...valid, nonce: "guessable" },
    { ...valid, expiresAtMs: valid.issuedAtMs },
    { ...valid, expiresAtMs: valid.issuedAtMs + 15 * 60_000 + 1 },
    { ...valid, issuer: "worker" },
    { ...valid, unexpected: "field" },
  ])("rejects malformed or widened claims %#", (claims) => {
    expect(parseAgentTurnDispatchAuthority(claims)).toBeNull()
  })

  it("hashes canonical JSON so object key order does not change the bound input", () => {
    expect(agentTurnDispatchInputDigest({ goal: "Find roles", content: [{ type: "text", text: "Dublin" }] }))
      .toBe(agentTurnDispatchInputDigest({ content: [{ text: "Dublin", type: "text" }], goal: "Find roles" }))
    expect(agentTurnDispatchInputDigest({ goal: "Find roles" })).not.toBe(agentTurnDispatchInputDigest({ goal: "Other roles" }))
  })
})
