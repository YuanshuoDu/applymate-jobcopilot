import { generateKeyPairSync, sign } from "node:crypto"
import type { Prisma } from "@prisma/client"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import {
  AGENT_TURN_DISPATCH_AUTHORITY_AUDIENCE, AGENT_TURN_DISPATCH_AUTHORITY_ISSUER, AGENT_TURN_DISPATCH_AUTHORITY_SCHEMA,
  agentTurnDispatchInputDigest, canonicalJson,
} from "@jobcopilot/shared"
import { describe, expect, it, vi } from "vitest"

import { EXPIRED_TURN_DISPATCH_STATUS, readExpiredTurnDispatchStatus } from "./expired-turn-dispatch-status"

const NOW = Date.parse("2026-12-11T00:00:00.000Z")
const input = { goal: "Find roles", content: [{ type: "text", text: "Private objective" }], intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }
const turn = {
  id: "turn_1", sessionId: "session_1", userId: "user_1", source: "user", executionMode: "canonical_task_graph",
  status: "queued", input,
}
const keys = generateKeyPairSync("ed25519")
const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString()
type StatusEnvironment = Partial<Pick<NodeJS.ProcessEnv,
  "AGENT_TURN_OWNER_AUTHORITY_STATUS_ENABLED" | "AGENT_TURN_OWNER_AUTHORITY_PUBLIC_KEYS">>
const env: StatusEnvironment = {
  AGENT_TURN_OWNER_AUTHORITY_STATUS_ENABLED: "true",
  AGENT_TURN_OWNER_AUTHORITY_PUBLIC_KEYS: JSON.stringify({ "status-test-key": publicKey }),
}

function token(claimOverrides: Record<string, unknown> = {}, options: { keyId?: string; corrupt?: boolean } = {}): string {
  const claims = {
    schemaVersion: AGENT_TURN_DISPATCH_AUTHORITY_SCHEMA,
    issuer: AGENT_TURN_DISPATCH_AUTHORITY_ISSUER,
    audience: AGENT_TURN_DISPATCH_AUTHORITY_AUDIENCE,
    keyId: options.keyId ?? "status-test-key",
    userId: turn.userId, sessionId: turn.sessionId, turnId: turn.id, ownerId: `web:${turn.id}`,
    inputDigest: agentTurnDispatchInputDigest(input), nonce: Buffer.alloc(32, 7).toString("base64url"),
    issuedAtMs: NOW - 20_000, expiresAtMs: NOW - 1,
    ...claimOverrides,
  }
  const bytes = Buffer.from(canonicalJson(claims), "utf8")
  const signature = sign(null, bytes, keys.privateKey)
  if (options.corrupt) signature[0] = signature[0]! ^ 1
  return `${bytes.toString("base64url")}.${signature.toString("base64url")}`
}

function outbox(
  grant: unknown,
  overrides: Record<string, unknown> = {},
  payloadOverrides: Record<string, unknown> = {},
) {
  return {
    idempotencyKey: `turn-dispatch:${turn.id}`, topic: "agent.turn.dispatch", aggregateId: turn.sessionId,
    payload: { turnId: turn.id, sessionId: turn.sessionId, ownerId: `web:${turn.id}`, webOwnerAuthority: grant, ...payloadOverrides },
    ...overrides,
  }
}

function read(options: {
  row?: unknown
  currentTurn?: typeof turn
  userId?: string
  sessionId?: string
  readEnv?: StatusEnvironment
  readFailure?: boolean
} = {}) {
  const row = options.row === undefined ? outbox(token()) : options.row
  const findUnique = options.readFailure
    ? vi.fn().mockRejectedValue(new Error("unavailable"))
    : vi.fn().mockResolvedValue(row)
  return {
    result: readExpiredTurnDispatchStatus({
      tx: { agentOutbox: { findUnique } } as unknown as Prisma.TransactionClient,
      userId: options.userId ?? "user_1", sessionId: options.sessionId ?? "session_1",
      turn: options.currentTurn ?? turn, env: options.readEnv ?? env, nowMs: NOW,
    }),
    findUnique,
  }
}

describe("readExpiredTurnDispatchStatus", () => {
  it("returns only the fixed informational enum for the exact valid expired grant", async () => {
    const { result, findUnique } = read()
    await expect(result).resolves.toBe(EXPIRED_TURN_DISPATCH_STATUS)
    expect(findUnique).toHaveBeenCalledWith({
      where: { idempotencyKey: "turn-dispatch:turn_1" },
      select: { idempotencyKey: true, topic: true, aggregateId: true, payload: true },
    })
  })

  it.each([
    ["foreign authenticated user", { userId: "user_2" }],
    ["foreign session", { sessionId: "session_2" }],
    ["foreign Turn", { currentTurn: { ...turn, id: "turn_2" } }],
    ["foreign Turn user", { currentTurn: { ...turn, userId: "user_2" } }],
    ["foreign Turn session", { currentTurn: { ...turn, sessionId: "session_2" } }],
    ["non-user source", { currentTurn: { ...turn, source: "scheduled" } }],
    ["unsupported execution mode", { currentTurn: { ...turn, executionMode: "legacy" } }],
    ["non-current Turn status", { currentTurn: { ...turn, status: "in_progress" } }],
  ] as const)("fails closed for %s", async (_label, options) => {
    const { result } = read(options)
    await expect(result).resolves.toBeNull()
  })

  it.each([
    ["wrong signed user", token({ userId: "user_2" })],
    ["wrong signed session", token({ sessionId: "session_2" })],
    ["wrong signed Turn", token({ turnId: "turn_2", ownerId: "web:turn_2" })],
    ["wrong signed owner", token({ ownerId: "web:other" })],
    ["wrong signed input digest", token({ inputDigest: "sha256:" + "0".repeat(64) })],
    ["wrong signed source contract", token({ schemaVersion: "unknown" })],
  ])("fails closed for %s", async (_label, grant) => {
    const { result } = read({ row: outbox(grant) })
    await expect(result).resolves.toBeNull()
  })

  it.each([
    ["missing payload Turn ID", { turnId: undefined }],
    ["wrong payload Turn ID", { turnId: "turn_2" }],
    ["missing payload Session ID", { sessionId: undefined }],
    ["wrong payload Session ID", { sessionId: "session_2" }],
    ["missing payload owner ID", { ownerId: undefined }],
    ["wrong payload owner ID", { ownerId: "web:other" }],
  ])("fails closed for %s", async (_label, payload) => {
    const { result } = read({ row: outbox(token(), {}, payload) })
    await expect(result).resolves.toBeNull()
  })

  it("does not project unexpired, unknown-key, or corrupted-signature grants", async () => {
    const unexpired = token({ expiresAtMs: NOW + 1000 })
    const unknownKey = token({}, { keyId: "unknown-key" })
    const corrupt = token({}, { corrupt: true })
    for (const grant of [unexpired, unknownKey, corrupt]) {
      const { result } = read({ row: outbox(grant) })
      await expect(result).resolves.toBeNull()
    }
  })

  it.each([
    ["missing key set", {}],
    ["disabled status gate", { ...env, AGENT_TURN_OWNER_AUTHORITY_STATUS_ENABLED: "false" }],
  ])("omits the status with %s", async (_label, readEnv) => {
    const { result, findUnique } = read({ readEnv })
    await expect(result).resolves.toBeNull()
    expect(findUnique).not.toHaveBeenCalled()
  })

  it.each([
    ["absent outbox", null],
    ["wrong topic", outbox(token(), { topic: "other.topic" })],
    ["wrong session aggregate", outbox(token(), { aggregateId: "foreign-session" })],
    ["wrong idempotency key", outbox(token(), { idempotencyKey: "other-key" })],
    ["malformed payload", outbox(null)],
  ])("omits the status for %s", async (_label, row) => {
    const { result } = read({ row })
    await expect(result).resolves.toBeNull()
  })

  it("fails closed when the optional grant read is unavailable", async () => {
    const { result } = read({ readFailure: true })
    await expect(result).resolves.toBeNull()
  })
})
