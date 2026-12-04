import { Buffer } from "node:buffer"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { parseRootTaskHistoryChronologyXid8 } from "./root-task-history-chronology-witness.js"
import {
  compareRootTaskHistoryEligibleCursors, isRootTaskHistoryEligibleSourceGeneration,
  type RootTaskHistoryEligibleCandidate, type RootTaskHistoryEligibleCursor,
} from "./root-task-history-eligible-directory-generation.js"
import { isEligibleHistoryIdentifier } from "./root-task-history-eligible-run-insert.js"

type Row = Record<string, unknown>
export type RootTaskHistoryEligibleVerifierScope = Readonly<{
  userId: string; semanticsVersion: number; sourceGeneration: string
}>
type Position = Omit<RootTaskHistoryEligibleCursor, "sourceGeneration">
export type RootTaskHistoryEligibleVerifierCandidateCursor = RootTaskHistoryEligibleVerifierScope
  & Position & Readonly<{ scopeKey: string }>
export type RootTaskHistoryEligibleVerifierRunCursor = RootTaskHistoryEligibleVerifierCandidateCursor & Readonly<{ sessionId: string }>
export type RootTaskHistoryEligibleVerifierCandidate = RootTaskHistoryEligibleCandidate
  & Readonly<{ candidateId: string; semanticsVersion: number; scopeKey: string }>
type RunEndpoint = Position & Readonly<{ candidateId: string }>
export type RootTaskHistoryEligibleVerifierRun = RootTaskHistoryEligibleVerifierScope & Readonly<{
  scopeKey: string; sessionId: string; oldest: RunEndpoint; newest: RunEndpoint
}>
export type RootTaskHistoryEligibleVerifierInput<Cursor> = RootTaskHistoryEligibleVerifierScope & Readonly<{ after?: Cursor }>

const SCOPE_FIELDS = ["userId", "semanticsVersion", "sourceGeneration"] as const
const ORDER_FIELDS = ["xid8", "turnId", "terminalEventId", "witnessEventId"] as const
const CANDIDATE_CURSOR_FIELDS = [...SCOPE_FIELDS, "scopeKey", ...ORDER_FIELDS]
const RUN_CURSOR_FIELDS = [...CANDIDATE_CURSOR_FIELDS, "sessionId"]
const CANDIDATE_ROW_FIELDS = [...RUN_CURSOR_FIELDS, "candidateId", "rootTaskId", "serverEncoding"]
const RUN_ROW_FIELDS = [...SCOPE_FIELDS, "scopeKey", "sessionId", "serverEncoding",
  "oldestXid8", "oldestTurnId", "oldestTerminalEventId", "oldestWitnessEventId", "oldestCandidateId",
  "newestXid8", "newestTurnId", "newestTerminalEventId", "newestWitnessEventId", "newestCandidateId"]

export function verifierPageConflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history verifier page could not be verified.")
}

function closedRecord(value: unknown, fields: readonly string[]): Row | undefined {
  if (value === null || typeof value !== "object") return undefined
  try {
    const prototype = Object.getPrototypeOf(value)
    if ((prototype !== Object.prototype && prototype !== null) || Reflect.ownKeys(value).length !== fields.length) return undefined
    const entries: [string, unknown][] = []
    for (const key of fields) {
      const field = Object.getOwnPropertyDescriptor(value, key)
      if (!field?.enumerable || !Object.hasOwn(field, "value")) return undefined
      entries.push([key, field.value])
    }
    return Object.fromEntries(entries)
  } catch { return undefined }
}

function identifier(value: unknown): value is string {
  return isEligibleHistoryIdentifier(value) && Buffer.from(value, "utf8").toString("utf8") === value
}

function position(xid8: unknown, turnId: unknown, terminalEventId: unknown, witnessEventId: unknown): Position {
  if (typeof xid8 !== "string" || parseRootTaskHistoryChronologyXid8(xid8) === undefined || !identifier(turnId)
    || !identifier(terminalEventId) || !identifier(witnessEventId) || terminalEventId === witnessEventId) throw verifierPageConflict()
  return { xid8, turnId, terminalEventId, witnessEventId }
}

function scopeKeyOf(row: Row, scope: RootTaskHistoryEligibleVerifierScope): string {
  if (row.userId !== scope.userId || row.semanticsVersion !== scope.semanticsVersion || row.sourceGeneration !== scope.sourceGeneration
    || typeof row.scopeKey !== "string" || !/^[0-9a-f]{64}$/.test(row.scopeKey)) throw verifierPageConflict()
  return row.scopeKey
}

function candidateIdOf(value: unknown): string {
  // A candidate identity has the same positive PostgreSQL bigint range as a generation.
  if (!isRootTaskHistoryEligibleSourceGeneration(value)) throw verifierPageConflict()
  return value
}

export function decodeVerifierPageInput<Cursor>(input: unknown,
  decodeCursor: (value: unknown, scope: RootTaskHistoryEligibleVerifierScope) => Cursor,
): Readonly<{ scope: RootTaskHistoryEligibleVerifierScope; after: Cursor | undefined }> {
  const row = closedRecord(input, [...SCOPE_FIELDS, "after"]) ?? closedRecord(input, SCOPE_FIELDS)
  if (!row || !identifier(row.userId) || row.semanticsVersion !== OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION
    || !isRootTaskHistoryEligibleSourceGeneration(row.sourceGeneration)) throw verifierPageConflict()
  const scope = Object.freeze({ userId: row.userId, semanticsVersion: row.semanticsVersion, sourceGeneration: row.sourceGeneration })
  return { scope, after: row.after === undefined ? undefined : decodeCursor(row.after, scope) }
}

export function decodeVerifierCandidateCursor(value: unknown,
  scope: RootTaskHistoryEligibleVerifierScope,
): RootTaskHistoryEligibleVerifierCandidateCursor {
  const row = closedRecord(value, CANDIDATE_CURSOR_FIELDS)
  if (!row) throw verifierPageConflict()
  return { ...scope, scopeKey: scopeKeyOf(row, scope), ...position(row.xid8, row.turnId, row.terminalEventId, row.witnessEventId) }
}

export function decodeVerifierRunCursor(value: unknown,
  scope: RootTaskHistoryEligibleVerifierScope,
): RootTaskHistoryEligibleVerifierRunCursor {
  const row = closedRecord(value, RUN_CURSOR_FIELDS)
  if (!row || !identifier(row.sessionId)) throw verifierPageConflict()
  return { ...scope, scopeKey: scopeKeyOf(row, scope), sessionId: row.sessionId,
    ...position(row.xid8, row.turnId, row.terminalEventId, row.witnessEventId) }
}

export function decodeVerifierCandidateRow(value: unknown,
  scope: RootTaskHistoryEligibleVerifierScope,
): RootTaskHistoryEligibleVerifierCandidate {
  const row = closedRecord(value, CANDIDATE_ROW_FIELDS)
  if (!row || row.serverEncoding !== "UTF8" || !identifier(row.sessionId) || !identifier(row.rootTaskId)) throw verifierPageConflict()
  return { ...scope, scopeKey: scopeKeyOf(row, scope), sessionId: row.sessionId, rootTaskId: row.rootTaskId,
    candidateId: candidateIdOf(row.candidateId), ...position(row.xid8, row.turnId, row.terminalEventId, row.witnessEventId) }
}

function endpoint(row: Row, side: "oldest" | "newest"): RunEndpoint {
  return { ...position(row[`${side}Xid8`], row[`${side}TurnId`], row[`${side}TerminalEventId`], row[`${side}WitnessEventId`]),
    candidateId: candidateIdOf(row[`${side}CandidateId`]) }
}

export function decodeVerifierRunRow(value: unknown, scope: RootTaskHistoryEligibleVerifierScope): RootTaskHistoryEligibleVerifierRun {
  const row = closedRecord(value, RUN_ROW_FIELDS)
  if (!row || row.serverEncoding !== "UTF8" || !identifier(row.sessionId)) throw verifierPageConflict()
  const scopeKey = scopeKeyOf(row, scope), oldest = endpoint(row, "oldest"), newest = endpoint(row, "newest")
  const order = compareRootTaskHistoryEligibleCursors(
    { ...oldest, sourceGeneration: scope.sourceGeneration }, { ...newest, sourceGeneration: scope.sourceGeneration },
  )
  if (order > 0 || (order === 0) !== (oldest.candidateId === newest.candidateId)) throw verifierPageConflict()
  return { ...scope, scopeKey, sessionId: row.sessionId, oldest, newest }
}
