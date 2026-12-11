import { hashContent } from "./canonical-json.js"

export const AGENT_TURN_DISPATCH_AUTHORITY_SCHEMA = "applymate.web-turn-dispatch-authority.v1" as const
export const AGENT_TURN_DISPATCH_AUTHORITY_ISSUER = "applymate-web" as const
export const AGENT_TURN_DISPATCH_AUTHORITY_AUDIENCE = "applymate-worker" as const
export const AGENT_TURN_DISPATCH_AUTHORITY_MAX_TTL_MS = 15 * 60_000

export type AgentTurnDispatchAuthority = Readonly<{
  schemaVersion: typeof AGENT_TURN_DISPATCH_AUTHORITY_SCHEMA
  issuer: typeof AGENT_TURN_DISPATCH_AUTHORITY_ISSUER
  audience: typeof AGENT_TURN_DISPATCH_AUTHORITY_AUDIENCE
  keyId: string
  userId: string
  sessionId: string
  turnId: string
  ownerId: string
  inputDigest: string
  nonce: string
  issuedAtMs: number
  expiresAtMs: number
}>

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function safeId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value
}

export function parseAgentTurnDispatchAuthority(value: unknown): AgentTurnDispatchAuthority | null {
  const row = object(value)
  if (!row) return null
  const keys = Object.keys(row).sort().join(",")
  if (keys !== "audience,expiresAtMs,inputDigest,issuedAtMs,issuer,keyId,nonce,ownerId,schemaVersion,sessionId,turnId,userId") return null
  if (row.schemaVersion !== AGENT_TURN_DISPATCH_AUTHORITY_SCHEMA
    || row.issuer !== AGENT_TURN_DISPATCH_AUTHORITY_ISSUER
    || row.audience !== AGENT_TURN_DISPATCH_AUTHORITY_AUDIENCE
    || !safeId(row.keyId) || !safeId(row.userId) || !safeId(row.sessionId) || !safeId(row.turnId)
    || row.ownerId !== `web:${row.turnId}`
    || typeof row.inputDigest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(row.inputDigest)
    || typeof row.nonce !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(row.nonce)
    || !Number.isSafeInteger(row.issuedAtMs) || !Number.isSafeInteger(row.expiresAtMs)) return null
  const issuedAtMs = row.issuedAtMs as number
  const expiresAtMs = row.expiresAtMs as number
  if (expiresAtMs <= issuedAtMs || expiresAtMs - issuedAtMs > AGENT_TURN_DISPATCH_AUTHORITY_MAX_TTL_MS) return null
  return row as unknown as AgentTurnDispatchAuthority
}

export function agentTurnDispatchInputDigest(input: unknown): string {
  return hashContent(input)
}
