import { Buffer } from "node:buffer"
import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { isRootTaskHistoryCoverageSemanticsVersion } from "./root-task-history-origin.js"
import {
  assertRootTaskHistoryChronologyTransaction, parseRootTaskHistoryChronologyXid8,
  type RootTaskHistoryChronologyLock,
} from "./root-task-history-chronology-witness.js"
import {
  assertRootTaskHistoryChronologyBackfillPageInput, readOwnedRootTaskHistoryChronologyTurnPage,
  type RootTaskHistoryChronologyBackfillCursor, type RootTaskHistoryChronologyBackfillTurn,
} from "./root-task-history-chronology-locator-backfill.js"
import { ROOT_TASK_HISTORY_ELIGIBLE_SESSION_PAGE_SIZE } from "./root-task-history-eligible-session-page.js"
import { readRootTaskHistoryEligibleSourceGeneration } from "./root-task-history-eligible-generation.js"
import { isRootTaskHistoryEligibleSourceGeneration } from "./root-task-history-eligible-directory-generation.js"
import { isEligibleHistoryIdentifier } from "./root-task-history-eligible-run-insert.js"
import {
  readRootTaskHistoryEligibleSource, type RootTaskHistoryEligibleSourceIncompatibility,
  type RootTaskHistoryEligibleSourceTuple,
} from "./root-task-history-eligible-window-source.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
export type RootTaskHistoryEligibleVerifierRawPageInput = Readonly<{
  userId: string; sessionId: string; sourceGeneration: string; limit: number
  after?: RootTaskHistoryChronologyBackfillCursor
}>
type Input = RootTaskHistoryEligibleVerifierRawPageInput
type Counts = Readonly<{ scanned: number; matched: number; ineligible: number }>
export type RootTaskHistoryEligibleVerifierRawPageFailure = RootTaskHistoryEligibleSourceIncompatibility
  | "generation_unavailable" | "generation_mismatch" | "raw_page_invalid" | "locator_mismatch"
  | "candidate_missing" | "candidate_ambiguous" | "candidate_mismatch"
export type RootTaskHistoryEligibleVerifierRawPageResult =
  | Readonly<{ status: "verified"; nextCursor: RootTaskHistoryChronologyBackfillCursor | null; counts: Counts }>
  | Readonly<{ status: "incompatible"; reason: RootTaskHistoryEligibleVerifierRawPageFailure }>

const MAX_PAGE_SIZE = ROOT_TASK_HISTORY_ELIGIBLE_SESSION_PAGE_SIZE
const CANDIDATE_BY_SOURCE_SQL = `SELECT candidate."candidateId"::text AS "candidateId", candidate."userId",
    candidate."semanticsVersion", candidate."sourceGeneration"::text AS "sourceGeneration", candidate."scopeKey",
    candidate."sessionId", candidate."rootTaskId", candidate."turnId", candidate."terminalEventId",
    candidate."terminalWitnessEventId", candidate."terminalWitnessXid8"::text AS "xid8"
  FROM "agent_root_history_eligible_candidates" AS candidate
  WHERE candidate."userId" = $1 AND candidate."semanticsVersion" = $2 AND candidate."sourceGeneration" = $3::bigint
    AND candidate."scopeKey" = $4 AND candidate."sessionId" = $5 AND candidate."terminalWitnessXid8" = $6::xid8
    AND candidate."turnId" COLLATE "C" = $7::text COLLATE "C"
    AND candidate."terminalEventId" COLLATE "C" = $8::text COLLATE "C"
    AND candidate."terminalWitnessEventId" COLLATE "C" = $9::text COLLATE "C"
  LIMIT 2 FOR SHARE`

function conflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history verifier page could not be verified.")
}
function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false
    const ownKeys = Reflect.ownKeys(value)
    return ownKeys.length === keys.length && keys.every(key => ownKeys.includes(key))
  } catch { return false }
}
function identifier(value: unknown): value is string {
  return isEligibleHistoryIdentifier(value) && Buffer.from(value, "utf8").toString("utf8") === value
}
function compareTurnKey(left: Readonly<{ createdAt: string; turnId: string }>,
  right: Readonly<{ createdAt: string; turnId: string }>): number {
  return left.createdAt !== right.createdAt ? left.createdAt < right.createdAt ? -1 : 1
    : Buffer.compare(Buffer.from(left.turnId, "utf8"), Buffer.from(right.turnId, "utf8"))
}
function validInput(input: Input): boolean {
  try {
    const hasAfter = Reflect.ownKeys(input).includes("after")
    if (!exactKeys(input, hasAfter ? ["userId", "sessionId", "sourceGeneration", "limit", "after"]
      : ["userId", "sessionId", "sourceGeneration", "limit"])
      || !identifier(input.userId) || !identifier(input.sessionId)
      || !isRootTaskHistoryEligibleSourceGeneration(input.sourceGeneration)
      || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > MAX_PAGE_SIZE
      || (hasAfter && (!input.after || !exactKeys(input.after, ["createdAt", "turnId", "userId", "sessionId"])))) return false
    assertRootTaskHistoryChronologyBackfillPageInput({ userId: input.userId, sessionId: input.sessionId,
      limit: input.limit, ...(input.after ? { after: input.after } : {}) })
    return true
  } catch { return false }
}
function snapshotInput(input: Input): Input | undefined {
  try {
    const hasAfter = Reflect.ownKeys(input).includes("after")
    if (!exactKeys(input, hasAfter ? ["userId", "sessionId", "sourceGeneration", "limit", "after"]
      : ["userId", "sessionId", "sourceGeneration", "limit"])
      || (hasAfter && (!input.after || !exactKeys(input.after, ["createdAt", "turnId", "userId", "sessionId"])))) return undefined
    const after = hasAfter && input.after ? Object.freeze({ userId: input.after.userId, sessionId: input.after.sessionId,
      createdAt: input.after.createdAt, turnId: input.after.turnId }) : undefined
    const snapshot = Object.freeze({ userId: input.userId, sessionId: input.sessionId,
      sourceGeneration: input.sourceGeneration, limit: input.limit, ...(after ? { after } : {}) })
    return validInput(snapshot) ? snapshot : undefined
  } catch { return undefined }
}
function validRawTurn(row: RootTaskHistoryChronologyBackfillTurn): boolean {
  return exactKeys(row, ["turnId", "status", "rootTaskId", "hasLocator", "createdAt"])
    && identifier(row.turnId) && typeof row.status === "string" && !!row.status.trim() && !row.status.includes("\0")
    && (row.rootTaskId === null || identifier(row.rootTaskId)) && typeof row.hasLocator === "boolean"
    && typeof row.createdAt === "string" && /^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/.test(row.createdAt)
    && Number.isFinite(new Date(row.createdAt).getTime()) && new Date(row.createdAt).toISOString() === row.createdAt
}
function validCursor(value: unknown, input: Input, tail: RootTaskHistoryChronologyBackfillTurn): value is RootTaskHistoryChronologyBackfillCursor {
  return exactKeys(value, ["createdAt", "turnId", "userId", "sessionId"])
    && value.userId === input.userId && value.sessionId === input.sessionId
    && value.createdAt === tail.createdAt && value.turnId === tail.turnId
}
function validRawPage(page: unknown, input: Input): page is Readonly<{
  rows: readonly RootTaskHistoryChronologyBackfillTurn[]; nextCursor: RootTaskHistoryChronologyBackfillCursor | null
}> {
  try {
    if (!exactKeys(page, ["rows", "nextCursor"]) || !Array.isArray(page.rows) || page.rows.length > input.limit) return false
    let previous: Readonly<{ createdAt: string; turnId: string }> | undefined = input.after
    const seen = new Set<string>()
    for (const row of page.rows) {
      if (!validRawTurn(row) || seen.has(row.turnId) || (previous && compareTurnKey(previous, row) >= 0)) return false
      seen.add(row.turnId)
      previous = row
    }
    if (page.rows.length < input.limit) return page.nextCursor === null
    const tail = page.rows.at(-1)
    return !!tail && validCursor(page.nextCursor, input, tail)
  } catch { return false }
}
function sourceMatches(source: RootTaskHistoryEligibleSourceTuple, input: Input,
  row: RootTaskHistoryChronologyBackfillTurn, semanticsVersion: number): boolean {
  return exactKeys(source, ["userId", "sessionId", "turnId", "rootTaskId", "terminalEventId", "witnessEventId",
    "xid8", "semanticsVersion", "scopeKey"])
    && source.userId === input.userId && source.sessionId === input.sessionId && source.turnId === row.turnId
    && source.rootTaskId === row.rootTaskId && source.semanticsVersion === semanticsVersion
    && identifier(source.terminalEventId) && identifier(source.witnessEventId)
    && parseRootTaskHistoryChronologyXid8(source.xid8) !== undefined
    && typeof source.scopeKey === "string" && /^[0-9a-f]{64}$/.test(source.scopeKey)
}
function candidateMatches(row: Row, source: RootTaskHistoryEligibleSourceTuple, generation: string): boolean {
  if (!exactKeys(row, ["candidateId", "userId", "semanticsVersion", "sourceGeneration", "scopeKey", "sessionId",
    "rootTaskId", "turnId", "terminalEventId", "terminalWitnessEventId", "xid8"])) return false
  const id = row.candidateId
  return typeof id === "string" && /^[1-9][0-9]{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n
    && row.userId === source.userId && row.semanticsVersion === source.semanticsVersion
    && row.sourceGeneration === generation && row.scopeKey === source.scopeKey && row.sessionId === source.sessionId
    && row.rootTaskId === source.rootTaskId && row.turnId === source.turnId && row.terminalEventId === source.terminalEventId
    && row.terminalWitnessEventId === source.witnessEventId && row.xid8 === source.xid8
    && parseRootTaskHistoryChronologyXid8(row.xid8) !== undefined
}
async function currentGeneration(client: Queryable, userId: string, semanticsVersion: number): Promise<string | undefined> {
  const result = await readRootTaskHistoryEligibleSourceGeneration(client,
    { userId, semanticsVersion })
  if (!result || typeof result !== "object" || Array.isArray(result)) throw conflict()
  if (result.status === "absent") return undefined
  if (result.status !== "exact" || !isRootTaskHistoryEligibleSourceGeneration(result.generation)) throw conflict()
  return result.generation
}
function incompatible(reason: RootTaskHistoryEligibleVerifierRawPageFailure): RootTaskHistoryEligibleVerifierRawPageResult {
  return { status: "incompatible", reason }
}

/** Proves one immutable owned raw Turn page against exact current-generation source candidates. */
export async function verifyRootTaskHistoryEligibleVerifierRawPage(client: Queryable, input: Input,
  lock: RootTaskHistoryChronologyLock, semanticsVersion: number = OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION): Promise<RootTaskHistoryEligibleVerifierRawPageResult> {
  const scope = snapshotInput(input)
  if (!scope || !isRootTaskHistoryCoverageSemanticsVersion(semanticsVersion)) throw conflict()
  await assertRootTaskHistoryChronologyTransaction(client, scope.userId, lock)
  const generation = await currentGeneration(client, scope.userId, semanticsVersion)
  if (!generation) return incompatible("generation_unavailable")
  if (generation !== scope.sourceGeneration) return incompatible("generation_mismatch")

  const pageInput = Object.freeze({ userId: scope.userId, sessionId: scope.sessionId, limit: scope.limit,
    ...(scope.after ? { after: scope.after } : {}) })
  const page = await readOwnedRootTaskHistoryChronologyTurnPage(client, pageInput, semanticsVersion)
  if (!validRawPage(page, scope)) return incompatible("raw_page_invalid")
  const counts = { scanned: page.rows.length, matched: 0, ineligible: 0 }
  for (const row of page.rows) {
    const terminal = row.status === "completed" || row.status === "failed" || row.status === "interrupted"
    if (!terminal) {
      if (row.hasLocator) return incompatible("locator_mismatch")
      counts.ineligible++
      continue
    }
    if (!identifier(row.rootTaskId)) {
      if (row.hasLocator) return incompatible("locator_mismatch")
      counts.ineligible++
      continue
    }
    const owner = Object.freeze({ userId: scope.userId, sessionId: scope.sessionId, turnId: row.turnId, rootTaskId: row.rootTaskId })
    const proof = await readRootTaskHistoryEligibleSource(client, owner, lock, semanticsVersion)
    if (proof.status === "ineligible") { counts.ineligible++; continue }
    if (proof.status === "incompatible") return incompatible(proof.reason)
    if (!sourceMatches(proof.source, scope, row, semanticsVersion)) return incompatible("invalid_scope")
    if (!row.hasLocator) return incompatible("locator_mismatch")

    const source = proof.source
    const candidate = await client.query<Row>(CANDIDATE_BY_SOURCE_SQL, [source.userId, source.semanticsVersion,
      scope.sourceGeneration, source.scopeKey, source.sessionId, source.xid8, source.turnId,
      source.terminalEventId, source.witnessEventId])
    if (!Array.isArray(candidate.rows)) return incompatible("candidate_mismatch")
    if (candidate.rows.length > 1) return incompatible("candidate_ambiguous")
    if (candidate.rowCount !== candidate.rows.length) return incompatible("candidate_mismatch")
    if (candidate.rows.length === 0) return incompatible("candidate_missing")
    if (!candidateMatches(candidate.rows[0]!, source, scope.sourceGeneration)) return incompatible("candidate_mismatch")
    counts.matched++
  }
  if (await currentGeneration(client, scope.userId, semanticsVersion) !== generation) return incompatible("generation_mismatch")
  return { status: "verified", nextCursor: page.nextCursor, counts }
}
