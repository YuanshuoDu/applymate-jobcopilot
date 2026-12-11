import { createPrivateKey, randomBytes, sign, type KeyObject } from "node:crypto"

import { Prisma } from "@prisma/client"
import {
  AGENT_TURN_DISPATCH_AUTHORITY_AUDIENCE,
  AGENT_TURN_DISPATCH_AUTHORITY_ISSUER,
  AGENT_TURN_DISPATCH_AUTHORITY_MAX_TTL_MS,
  AGENT_TURN_DISPATCH_AUTHORITY_SCHEMA,
  agentTurnDispatchInputDigest,
  canonicalJson,
  parseAgentTurnDispatchAuthority,
} from "@jobcopilot/shared"

import { TURN_DISPATCH_TOPIC, turnDispatchKey, type CommandTransaction } from "./transaction"

export class TurnDispatchAuthorityUnavailableError extends Error {
  constructor() {
    super("Objective Turn dispatch authority is unavailable")
    this.name = "TurnDispatchAuthorityUnavailableError"
  }
}

type SigningConfig = Readonly<{ keyId: string; privateKey: KeyObject }>
type TurnRow = Readonly<{
  id: string
  sessionId: string
  userId: string
  source: string
  executionMode: string | null
  input: unknown
}>

function requiredMode(): boolean {
  return process.env.AGENT_TURN_OWNER_AUTHORITY_REQUIRED === "true"
}

function signingConfig(): SigningConfig {
  const keyId = process.env.AGENT_TURN_OWNER_AUTHORITY_KEY_ID?.trim()
  const pem = process.env.AGENT_TURN_OWNER_AUTHORITY_PRIVATE_KEY?.replace(/\\n/g, "\n")
  if (!keyId || !/^[A-Za-z0-9._-]{1,64}$/.test(keyId) || !pem) throw new TurnDispatchAuthorityUnavailableError()
  try {
    const privateKey = createPrivateKey(pem)
    if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("unsupported_signing_key")
    return { keyId, privateKey }
  } catch {
    throw new TurnDispatchAuthorityUnavailableError()
  }
}

function signAgentTurnDispatchAuthority(input: {
  keyId: string
  privateKey: KeyObject
  userId: string
  sessionId: string
  turnId: string
  input: unknown
  nowMs?: number
}): string {
  const issuedAtMs = input.nowMs ?? Date.now()
  const claims = parseAgentTurnDispatchAuthority({
    schemaVersion: AGENT_TURN_DISPATCH_AUTHORITY_SCHEMA,
    issuer: AGENT_TURN_DISPATCH_AUTHORITY_ISSUER,
    audience: AGENT_TURN_DISPATCH_AUTHORITY_AUDIENCE,
    keyId: input.keyId,
    userId: input.userId,
    sessionId: input.sessionId,
    turnId: input.turnId,
    ownerId: `web:${input.turnId}`,
    inputDigest: agentTurnDispatchInputDigest(input.input),
    nonce: randomBytes(32).toString("base64url"),
    issuedAtMs,
    expiresAtMs: issuedAtMs + AGENT_TURN_DISPATCH_AUTHORITY_MAX_TTL_MS,
  })
  if (!claims) throw new TurnDispatchAuthorityUnavailableError()
  const bytes = Buffer.from(canonicalJson(claims), "utf8")
  return `${bytes.toString("base64url")}.${sign(null, bytes, input.privateKey).toString("base64url")}`
}

function turnForObjectiveAuthority(tx: CommandTransaction, input: {
  userId: string
  sessionId: string
  turnId: string
}): Promise<TurnRow | null> {
  return tx.agentTurn.findFirst({
    where: {
      id: input.turnId,
      sessionId: input.sessionId,
      userId: input.userId,
      source: "user",
      executionMode: "canonical_task_graph",
    },
    select: { id: true, sessionId: true, userId: true, source: true, executionMode: true, input: true },
  }) as Promise<TurnRow | null>
}

/** Adds an authenticated Web signature to this newly created Objective outbox row in the same transaction. */
export async function persistObjectiveStartDispatchAuthority(tx: CommandTransaction, input: {
  userId: string
  sessionId: string
  turnId: string
}): Promise<void> {
  if (!requiredMode()) return
  const config = signingConfig()
  const turn = await turnForObjectiveAuthority(tx, input)
  if (!turn || turn.input === null || turn.userId !== input.userId || turn.sessionId !== input.sessionId
    || turn.source !== "user" || turn.executionMode !== "canonical_task_graph") {
    throw new TurnDispatchAuthorityUnavailableError()
  }
  const token = signAgentTurnDispatchAuthority({ ...config, ...input, input: turn.input })
  const stored = await tx.agentOutbox.updateMany({
    where: {
      topic: TURN_DISPATCH_TOPIC,
      aggregateId: input.sessionId,
      idempotencyKey: turnDispatchKey(input.turnId),
      publishedAt: null,
    },
    data: {
      payload: {
        turnId: input.turnId,
        sessionId: input.sessionId,
        ownerId: `web:${input.turnId}`,
        webOwnerAuthority: token,
      } as Prisma.InputJsonValue,
    },
  })
  if (stored.count !== 1) throw new TurnDispatchAuthorityUnavailableError()
}
