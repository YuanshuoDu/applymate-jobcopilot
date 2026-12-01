import { Buffer } from "node:buffer"
import type pg from "pg"
import { parseRootTaskHistoryChronologyXid8 } from "./root-task-history-chronology-witness.js"
import {
  rootTaskHistoryEligibleScopeKey,
  type RootTaskHistoryEligibleCandidate,
  type RootTaskHistoryEligibleScope,
} from "./root-task-history-eligible-window.js"
import { isRootTaskHistoryEligibleSourceGeneration } from "./root-task-history-eligible-directory-generation.js"

type Row = Record<string, unknown>
const MAX_IDENTIFIER_BYTES = 256

export type RootTaskHistoryWitnessHorizonInput = RootTaskHistoryEligibleScope & Readonly<{
  userId: string
  sourceGeneration: string
  scopeKey: string
  currentStartXid8: string
  candidate: RootTaskHistoryEligibleCandidate
}>

export type RootTaskHistoryWitnessHorizonResult =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "unique"; candidate: RootTaskHistoryEligibleCandidate }>
  | Readonly<{ kind: "ambiguous" }>
  | Readonly<{ kind: "stale" }>
  | Readonly<{ kind: "unavailable" }>

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value
    && !value.includes("\0") && Buffer.byteLength(value, "utf8") <= MAX_IDENTIFIER_BYTES
}

function validInput(input: RootTaskHistoryWitnessHorizonInput): boolean {
  try {
    if (!input || typeof input !== "object") return false
    const cutoff = parseRootTaskHistoryChronologyXid8(input.currentStartXid8)
    const candidate = input.candidate
    if (!text(input.userId) || !isRootTaskHistoryEligibleSourceGeneration(input.sourceGeneration) || !cutoff
      || !candidate || candidate.userId !== input.userId || candidate.sourceGeneration !== input.sourceGeneration
      || !text(candidate.sessionId) || !text(candidate.turnId) || !text(candidate.rootTaskId)
      || !text(candidate.terminalEventId) || !text(candidate.witnessEventId)
      || !parseRootTaskHistoryChronologyXid8(candidate.xid8)
      || BigInt(candidate.xid8) >= cutoff) return false
    return rootTaskHistoryEligibleScopeKey(input) === input.scopeKey
  } catch { return false }
}

function probeSql(): string {
  return `SELECT candidate."userId", candidate."semanticsVersion", candidate."sourceGeneration"::text AS "sourceGeneration",
      candidate."scopeKey", candidate."sessionId",
      candidate."turnId", candidate."rootTaskId", candidate."terminalEventId",
      candidate."terminalWitnessEventId" AS "witnessEventId",
      candidate."terminalWitnessXid8"::text AS "xid8", current_setting('server_encoding') AS "serverEncoding"
    FROM "agent_root_history_eligible_candidates" AS candidate
    WHERE candidate."userId" = $1 AND candidate."semanticsVersion" = $2 AND candidate."sourceGeneration" = $3::bigint
      AND candidate."scopeKey" = $4 AND candidate."terminalEventId" = $5 AND candidate."terminalWitnessXid8" < $6::xid8
    LIMIT 2`
}

function parsedCandidate(value: unknown, input: RootTaskHistoryWitnessHorizonInput): RootTaskHistoryEligibleCandidate | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const row = value as Row
  if (row.userId !== input.userId || row.semanticsVersion !== input.semanticsVersion
    || row.sourceGeneration !== input.sourceGeneration || row.scopeKey !== input.scopeKey
    || row.serverEncoding !== "UTF8" || !text(row.sessionId) || !text(row.turnId) || !text(row.rootTaskId)
    || !text(row.terminalEventId) || !text(row.witnessEventId) || !text(row.xid8)
    || !parseRootTaskHistoryChronologyXid8(row.xid8)
    || BigInt(row.xid8) >= BigInt(input.currentStartXid8)) return undefined
  return { userId: input.userId, sourceGeneration: input.sourceGeneration, sessionId: row.sessionId,
    turnId: row.turnId, rootTaskId: row.rootTaskId,
    terminalEventId: row.terminalEventId, witnessEventId: row.witnessEventId, xid8: row.xid8 }
}

function sameCandidate(left: RootTaskHistoryEligibleCandidate, right: RootTaskHistoryEligibleCandidate): boolean {
  return left.userId === right.userId && left.sourceGeneration === right.sourceGeneration
    && left.sessionId === right.sessionId && left.turnId === right.turnId
    && left.rootTaskId === right.rootTaskId && left.terminalEventId === right.terminalEventId
    && left.witnessEventId === right.witnessEventId && left.xid8 === right.xid8
}

/** Proves witness multiplicity on the same client/snapshot as the scoped candidate read. */
export async function readRootTaskHistoryEligibleWitnessHorizon(client: pg.PoolClient,
  input: RootTaskHistoryWitnessHorizonInput): Promise<RootTaskHistoryWitnessHorizonResult> {
  if (!validInput(input)) return { kind: "stale" }
  let rows: readonly Row[]
  try {
    const result = await client.query<Row>(probeSql(), [input.userId, input.semanticsVersion, input.sourceGeneration,
      input.scopeKey, input.candidate.terminalEventId, input.currentStartXid8])
    if (!result || !Array.isArray(result.rows)) return { kind: "stale" }
    rows = result.rows
  } catch { return { kind: "unavailable" } }
  if (rows.length === 0) return { kind: "none" }
  if (rows.length >= 2) return { kind: "ambiguous" }
  const candidate = parsedCandidate(rows[0]!, input)
  return candidate && sameCandidate(candidate, input.candidate)
    ? { kind: "unique", candidate } : { kind: "stale" }
}
