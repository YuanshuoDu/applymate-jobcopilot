import { createPublicKey, verify, type KeyObject } from "node:crypto"
import type { Prisma } from "@prisma/client"

import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import {
  agentTurnDispatchInputDigest,
  canonicalJson,
  parseAgentTurnDispatchAuthority,
  type AgentTurnDispatchAuthority,
} from "@jobcopilot/shared"

export const EXPIRED_TURN_DISPATCH_STATUS = "expired_outcome_unconfirmed" as const
type StatusEnvironment = Partial<Pick<NodeJS.ProcessEnv,
  "AGENT_TURN_OWNER_AUTHORITY_STATUS_ENABLED" | "AGENT_TURN_OWNER_AUTHORITY_PUBLIC_KEYS">>
type TurnStatusRow = Readonly<{
  id: string
  sessionId: string
  userId: string
  source: string
  executionMode: string | null
  status: string
  input: unknown
}>

type DispatchRow = Readonly<{
  idempotencyKey: string
  topic: string
  aggregateId: string
  payload: unknown
}>

type RecordValue = Record<string, unknown>

function record(value: unknown): RecordValue | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as RecordValue : null
}

function readPublicKeys(raw: string | undefined): ReadonlyMap<string, KeyObject> | null {
  if (!raw?.trim()) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    const rows = record(parsed)
    if (!rows || Object.keys(rows).length < 1 || Object.keys(rows).length > 8) return null
    const keys = new Map<string, KeyObject>()
    for (const [keyId, encoded] of Object.entries(rows)) {
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(keyId) || typeof encoded !== "string") return null
      const pem = encoded.replace(/\\n/g, "\n")
      if (pem.length > 4096 || !pem.startsWith("-----BEGIN PUBLIC KEY-----") || pem.includes("PRIVATE KEY")) return null
      const key = createPublicKey(pem)
      if (key.asymmetricKeyType !== "ed25519") return null
      keys.set(keyId, key)
    }
    return keys
  } catch {
    return null
  }
}

function verifyGrant(value: unknown, keys: ReadonlyMap<string, KeyObject>): AgentTurnDispatchAuthority | null {
  if (typeof value !== "string" || value.length > 8192) return null
  const [claimsPart, signaturePart, extra] = value.split(".")
  if (!claimsPart || !signaturePart || extra !== undefined) return null
  try {
    const bytes = Buffer.from(claimsPart, "base64url")
    const signature = Buffer.from(signaturePart, "base64url")
    if (bytes.toString("base64url") !== claimsPart || signature.toString("base64url") !== signaturePart || signature.length !== 64) return null
    const json = bytes.toString("utf8")
    const claims = parseAgentTurnDispatchAuthority(JSON.parse(json) as unknown)
    if (!claims || canonicalJson(claims) !== json) return null
    const key = keys.get(claims.keyId)
    return key && verify(null, bytes, key, signature) ? claims : null
  } catch {
    return null
  }
}

function objectiveInput(value: unknown): boolean {
  const input = record(value)
  if (!input) return false
  try { return canonicalJson(input.intent) === canonicalJson(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT) }
  catch { return false }
}

function scopeMatches(claims: AgentTurnDispatchAuthority, input: {
  userId: string
  sessionId: string
  turn: TurnStatusRow
}): boolean {
  const { turn } = input
  return turn.userId === input.userId && turn.sessionId === input.sessionId && turn.source === "user"
    && turn.executionMode === "canonical_task_graph" && turn.status === "queued" && objectiveInput(turn.input)
    && claims.userId === input.userId && claims.sessionId === input.sessionId && claims.turnId === turn.id
    && claims.ownerId === `web:${turn.id}` && claims.inputDigest === agentTurnDispatchInputDigest(turn.input)
}

/** Projects only verified expiry information. It never grants execution or recovery authority. */
export async function readExpiredTurnDispatchStatus(input: {
  tx: Prisma.TransactionClient
  userId: string
  sessionId: string
  turn: TurnStatusRow
  nowMs?: number
  env?: StatusEnvironment
}): Promise<typeof EXPIRED_TURN_DISPATCH_STATUS | null> {
  const env = input.env ?? process.env
  const nowMs = input.nowMs ?? Date.now()
  if (env.AGENT_TURN_OWNER_AUTHORITY_STATUS_ENABLED !== "true" || !Number.isSafeInteger(nowMs)
    || input.turn.status !== "queued" || input.turn.id.trim() !== input.turn.id
    || input.turn.userId !== input.userId || input.turn.sessionId !== input.sessionId) return null
  const keys = readPublicKeys(env.AGENT_TURN_OWNER_AUTHORITY_PUBLIC_KEYS)
  if (!keys) return null

  let dispatch: DispatchRow | null
  try {
    dispatch = await input.tx.agentOutbox.findUnique({
      where: { idempotencyKey: `turn-dispatch:${input.turn.id}` },
      select: { idempotencyKey: true, topic: true, aggregateId: true, payload: true },
    })
  } catch {
    return null
  }
  if (!dispatch || dispatch.idempotencyKey !== `turn-dispatch:${input.turn.id}`
    || dispatch.topic !== "agent.turn.dispatch" || dispatch.aggregateId !== input.sessionId) return null
  const payload = record(dispatch.payload)
  if (!payload || payload.turnId !== input.turn.id || payload.sessionId !== input.sessionId
    || payload.ownerId !== `web:${input.turn.id}`) return null
  const token = payload.webOwnerAuthority
  const claims = verifyGrant(token, keys)
  if (!claims || claims.expiresAtMs > nowMs || claims.turnId !== payload.turnId
    || claims.sessionId !== payload.sessionId || claims.ownerId !== payload.ownerId) return null
  try {
    if (!scopeMatches(claims, input)) return null
  } catch {
    return null
  }
  return EXPIRED_TURN_DISPATCH_STATUS
}
