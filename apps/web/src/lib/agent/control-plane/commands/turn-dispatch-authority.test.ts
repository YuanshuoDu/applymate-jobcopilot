import { generateKeyPairSync, verify } from "node:crypto"

import { agentTurnDispatchInputDigest, canonicalJson } from "@jobcopilot/shared"
import { afterEach, describe, expect, it, vi } from "vitest"

import { persistObjectiveStartDispatchAuthority } from "./turn-dispatch-authority"
import type { CommandTransaction } from "./transaction"

const envKeys = [
  "AGENT_TURN_OWNER_AUTHORITY_REQUIRED",
  "AGENT_TURN_OWNER_AUTHORITY_KEY_ID",
  "AGENT_TURN_OWNER_AUTHORITY_PRIVATE_KEY",
] as const
const priorEnv = new Map(envKeys.map((key) => [key, process.env[key]]))
const pair = generateKeyPairSync("ed25519")
const privatePem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
type OutboxUpdate = {
  where: { topic: string; aggregateId: string; idempotencyKey: string; publishedAt: null }
  data: { payload: Record<string, unknown> }
}

afterEach(() => {
  for (const key of envKeys) {
    const value = priorEnv.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

function parseToken(token: string): { claims: Record<string, unknown>; signature: Buffer } {
  const [payload, signature] = token.split(".")
  if (!payload || !signature) throw new Error("malformed_test_token")
  return { claims: JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>, signature: Buffer.from(signature, "base64url") }
}

describe("Web Objective Turn dispatch authority", () => {
  it("persists the signature only in the matching Objective dispatch outbox in the same transaction", async () => {
    process.env.AGENT_TURN_OWNER_AUTHORITY_REQUIRED = "true"
    process.env.AGENT_TURN_OWNER_AUTHORITY_KEY_ID = "web-ed25519-1"
    process.env.AGENT_TURN_OWNER_AUTHORITY_PRIVATE_KEY = privatePem
    const input = { goal: "Find Dublin roles", intent: { kind: "objective_task_graph_execution", version: 1 } }
    const findFirst = vi.fn(async () => ({
      id: "turn-1", sessionId: "session-1", userId: "user-1", source: "user",
      executionMode: "canonical_task_graph", input,
    }))
    const updateMany = vi.fn(async (_input: OutboxUpdate) => ({ count: 1 }))
    const tx = { agentTurn: { findFirst }, agentOutbox: { updateMany } } as unknown as CommandTransaction

    await persistObjectiveStartDispatchAuthority(tx, { userId: "user-1", sessionId: "session-1", turnId: "turn-1" })

    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "turn-1", userId: "user-1", sessionId: "session-1" }) }))
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ topic: "agent.turn.dispatch", aggregateId: "session-1", idempotencyKey: "turn-dispatch:turn-1" }),
      data: { payload: expect.objectContaining({ turnId: "turn-1", sessionId: "session-1", ownerId: "web:turn-1" }) },
    }))
    const payload = updateMany.mock.calls[0]?.[0]?.data.payload as Record<string, unknown>
    const token = payload.webOwnerAuthority
    expect(typeof token).toBe("string")
    const { claims, signature } = parseToken(token as string)
    expect(verify(null, Buffer.from(canonicalJson(claims)), pair.publicKey, signature)).toBe(true)
    expect(claims).toMatchObject({
      userId: "user-1", sessionId: "session-1", turnId: "turn-1",
      ownerId: "web:turn-1", keyId: "web-ed25519-1",
    })
    expect(claims.inputDigest).toBe(agentTurnDispatchInputDigest(input))
    expect(claims).not.toHaveProperty("content")
    expect(claims).not.toHaveProperty("input")
    expect(claims).not.toHaveProperty("privateKey")
    expect(payload).not.toHaveProperty("content")
    expect(payload).not.toHaveProperty("input")
    expect(payload).not.toHaveProperty("privateKey")
  })

  it("does not write an unsigned grant when required mode has no private key", async () => {
    process.env.AGENT_TURN_OWNER_AUTHORITY_REQUIRED = "true"
    delete process.env.AGENT_TURN_OWNER_AUTHORITY_PRIVATE_KEY
    const findFirst = vi.fn()
    const updateMany = vi.fn()
    const tx = { agentTurn: { findFirst }, agentOutbox: { updateMany } } as unknown as CommandTransaction

    await expect(persistObjectiveStartDispatchAuthority(tx, { userId: "user-1", sessionId: "session-1", turnId: "turn-1" }))
      .rejects.toMatchObject({ name: "TurnDispatchAuthorityUnavailableError" })
    expect(findFirst).not.toHaveBeenCalled()
    expect(updateMany).not.toHaveBeenCalled()
  })
})
