import { createPublicKey, verify, type KeyObject } from "node:crypto"

import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import {
  AGENT_TURN_DISPATCH_AUTHORITY_MAX_TTL_MS,
  agentTurnDispatchInputDigest,
  canonicalJson,
  parseAgentTurnDispatchAuthority,
  type AgentTurnDispatchAuthority,
} from "@jobcopilot/shared"

import type { LeasePool, TurnJobPayload, TurnLease } from "./lease.js"

export class TurnDispatchAuthorityError extends Error {
  constructor() {
    super("Turn dispatch authority could not be verified")
    this.name = "TurnDispatchAuthorityError"
  }
}

export type TurnDispatchAuthorityVerifier = Readonly<{
  required: boolean
  keys: ReadonlyMap<string, KeyObject>
}>

type IdentityRow = Readonly<{
  turnId: string
  sessionId: string
  turnUserId: string
  sessionUserId: string
  source: string
  executionMode: string | null
  input: unknown
}>
type CurrentLeaseRow = Readonly<{
  turnId: string
  sessionId: string
  turnUserId: string
  sessionUserId: string
  source: string
  executionMode: string | null
  input: unknown
  ownerId: string
  leaseVersion: number
  leaseStartedAt: Date | string
  leaseExpiresAt: Date | string
}>

function safeRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function readPublicKeys(raw: string): ReadonlyMap<string, KeyObject> {
  let value: unknown
  try { value = JSON.parse(raw) } catch { throw new TurnDispatchAuthorityError() }
  const row = safeRecord(value)
  if (!row || Object.keys(row).length === 0 || Object.keys(row).length > 8) throw new TurnDispatchAuthorityError()
  const keys = new Map<string, KeyObject>()
  for (const [keyId, encoded] of Object.entries(row)) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(keyId) || typeof encoded !== "string") throw new TurnDispatchAuthorityError()
    const pem = encoded.replace(/\\n/g, "\n")
    if (!pem.startsWith("-----BEGIN PUBLIC KEY-----") || pem.includes("PRIVATE KEY")) throw new TurnDispatchAuthorityError()
    try {
      const key = createPublicKey(pem)
      if (key.asymmetricKeyType !== "ed25519") throw new Error("unsupported_key")
      keys.set(keyId, key)
    } catch { throw new TurnDispatchAuthorityError() }
  }
  return keys
}

export function turnDispatchAuthorityVerifierFromEnv(env: NodeJS.ProcessEnv): TurnDispatchAuthorityVerifier {
  const required = env.AGENT_TURN_OWNER_AUTHORITY_REQUIRED === "true"
  const raw = env.AGENT_TURN_OWNER_AUTHORITY_PUBLIC_KEYS?.trim()
  if (!raw) {
    if (required) throw new TurnDispatchAuthorityError()
    return { required, keys: new Map() }
  }
  return { required, keys: readPublicKeys(raw) }
}

function decodeToken(value: string): { claims: AgentTurnDispatchAuthority; bytes: Buffer; signature: Buffer } {
  const pieces = value.split(".")
  if (pieces.length !== 2 || !pieces[0] || !pieces[1]) throw new TurnDispatchAuthorityError()
  try {
    const bytes = Buffer.from(pieces[0], "base64url")
    const signature = Buffer.from(pieces[1], "base64url")
    if (bytes.toString("base64url") !== pieces[0] || signature.toString("base64url") !== pieces[1] || signature.length !== 64) {
      throw new TurnDispatchAuthorityError()
    }
    const parsed: unknown = JSON.parse(bytes.toString("utf8"))
    const claims = parseAgentTurnDispatchAuthority(parsed)
    if (!claims || canonicalJson(claims) !== bytes.toString("utf8")) throw new TurnDispatchAuthorityError()
    return { claims, bytes, signature }
  } catch (error) {
    if (error instanceof TurnDispatchAuthorityError) throw error
    throw new TurnDispatchAuthorityError()
  }
}

function validObjectiveInput(value: unknown): boolean {
  const input = safeRecord(value)
  try { return Boolean(input && canonicalJson(input.intent) === canonicalJson(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT)) }
  catch { return false }
}

async function readExactTurn(pool: LeasePool, claims: AgentTurnDispatchAuthority): Promise<IdentityRow> {
  const client = await pool.connect()
  try {
    await client.query("BEGIN READ ONLY")
    // The tenant context comes only from a successfully verified Web signature.
    await client.query("SELECT set_config('app.user_id', $1, true)", [claims.userId])
    const result = await client.query<IdentityRow>(
      `SELECT turn."id" AS "turnId", turn."sessionId", turn."userId" AS "turnUserId",
              session."userId" AS "sessionUserId", turn."source", turn."executionMode", turn."input"
       FROM "agent_turns" AS turn
       JOIN "agent_sessions" AS session
         ON session."id" = turn."sessionId" AND session."userId" = turn."userId"
       WHERE turn."id" = $1 AND turn."sessionId" = $2`,
      [claims.turnId, claims.sessionId],
    )
    if (result.rowCount !== 1 || result.rows.length !== 1) throw new TurnDispatchAuthorityError()
    await client.query("COMMIT")
    return result.rows[0]!
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined)
    if (error instanceof TurnDispatchAuthorityError) throw error
    throw new TurnDispatchAuthorityError()
  } finally {
    client.release()
  }
}

export async function admitTurnDispatchAuthority(
  pool: LeasePool,
  payload: TurnJobPayload,
  verifier: TurnDispatchAuthorityVerifier,
  now = new Date(),
): Promise<AgentTurnDispatchAuthority | null> {
  const token = payload.webOwnerAuthority
  if (!token) {
    if (verifier.required) throw new TurnDispatchAuthorityError()
    return null
  }
  const decoded = decodeToken(token)
  const key = verifier.keys.get(decoded.claims.keyId)
  if (!key || !verify(null, decoded.bytes, key, decoded.signature)) throw new TurnDispatchAuthorityError()
  const claims = decoded.claims
  if (!Number.isFinite(now.getTime()) || claims.expiresAtMs <= now.getTime() || claims.issuedAtMs > now.getTime() + 30_000
    || claims.expiresAtMs - claims.issuedAtMs > AGENT_TURN_DISPATCH_AUTHORITY_MAX_TTL_MS
    || claims.turnId !== payload.turnId || claims.sessionId !== payload.sessionId || claims.ownerId !== payload.ownerId) {
    throw new TurnDispatchAuthorityError()
  }
  const turn = await readExactTurn(pool, claims)
  if (turn.turnId !== claims.turnId || turn.sessionId !== claims.sessionId || turn.turnUserId !== claims.userId
    || turn.sessionUserId !== claims.userId || turn.source !== "user" || turn.executionMode !== "canonical_task_graph"
    || !validObjectiveInput(turn.input) || agentTurnDispatchInputDigest(turn.input) !== claims.inputDigest) {
    throw new TurnDispatchAuthorityError()
  }
  return claims
}

export function turnLeaseMatchesDispatchAuthority(lease: TurnLease, claims: AgentTurnDispatchAuthority, now: Date): boolean {
  return lease.userId === claims.userId && lease.sessionId === claims.sessionId && lease.turnId === claims.turnId
    && lease.ownerId === claims.ownerId && Number.isSafeInteger(lease.leaseVersion) && lease.leaseVersion > 0
    && lease.leaseExpiresAt instanceof Date && Number.isFinite(lease.leaseExpiresAt.getTime()) && lease.leaseExpiresAt > now
}

/** Confirms the claim's leaseVersion is still the exact live database lease before execution. */
export async function verifyCurrentTurnLease(
  pool: LeasePool,
  lease: TurnLease,
  claims: AgentTurnDispatchAuthority,
  now: Date,
): Promise<void> {
  if (!turnLeaseMatchesDispatchAuthority(lease, claims, now)) throw new TurnDispatchAuthorityError()
  const client = await pool.connect()
  try {
    await client.query("BEGIN READ ONLY")
    await client.query("SELECT set_config('app.user_id', $1, true)", [claims.userId])
    const result = await client.query<CurrentLeaseRow>(
      `SELECT turn."id" AS "turnId", turn."sessionId", turn."userId" AS "turnUserId",
              session."userId" AS "sessionUserId", turn."source", turn."executionMode", turn."input",
              turn."leaseOwnerId" AS "ownerId",
              turn."leaseVersion", turn."leaseStartedAt", turn."leaseExpiresAt"
       FROM "agent_turns" AS turn
       JOIN "agent_sessions" AS session
         ON session."id" = turn."sessionId" AND session."userId" = turn."userId"
       WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3
         AND turn."leaseOwnerId" = $4 AND turn."leaseVersion" = $5
         AND turn."leaseStartedAt" = $6 AND turn."leaseExpiresAt" = $7
         AND turn."leaseExpiresAt" > $8 AND turn."status" = 'in_progress'`,
      [claims.turnId, claims.sessionId, claims.userId, lease.ownerId, lease.leaseVersion,
        lease.leaseStartedAt, lease.leaseExpiresAt, now],
    )
    if (result.rowCount !== 1 || result.rows.length !== 1) throw new TurnDispatchAuthorityError()
    const row = result.rows[0]!
    const startedAt = row.leaseStartedAt instanceof Date ? row.leaseStartedAt : new Date(row.leaseStartedAt)
    const expiresAt = row.leaseExpiresAt instanceof Date ? row.leaseExpiresAt : new Date(row.leaseExpiresAt)
    if (row.turnId !== claims.turnId || row.sessionId !== claims.sessionId || row.turnUserId !== claims.userId
      || row.sessionUserId !== claims.userId || row.source !== "user" || row.executionMode !== "canonical_task_graph"
      || !validObjectiveInput(row.input) || agentTurnDispatchInputDigest(row.input) !== claims.inputDigest
      || row.ownerId !== claims.ownerId || row.leaseVersion !== lease.leaseVersion
      || startedAt.getTime() !== lease.leaseStartedAt.getTime() || expiresAt.getTime() !== lease.leaseExpiresAt.getTime()) {
      throw new TurnDispatchAuthorityError()
    }
    await client.query("COMMIT")
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined)
    if (error instanceof TurnDispatchAuthorityError) throw error
    throw new TurnDispatchAuthorityError()
  } finally {
    client.release()
  }
}
