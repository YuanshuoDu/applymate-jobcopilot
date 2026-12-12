import type pg from "pg"
import { assertRootTaskHistoryChronologyTransaction, type RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import { compareRootTaskHistoryEligibleCursors, type RootTaskHistoryEligibleCursor } from "./root-task-history-eligible-directory-generation.js"
import { readRootTaskHistoryEligibleSourceGeneration } from "./root-task-history-eligible-generation.js"
import { ROOT_TASK_HISTORY_ELIGIBLE_PAGE_SIZE } from "./root-task-history-eligible-window.js"
import {
  decodeVerifierCandidateCursor, decodeVerifierCandidateRow, decodeVerifierPageInput, decodeVerifierRunCursor, decodeVerifierRunRow,
  verifierPageConflict, type RootTaskHistoryEligibleVerifierCandidate, type RootTaskHistoryEligibleVerifierCandidateCursor,
  type RootTaskHistoryEligibleVerifierInput, type RootTaskHistoryEligibleVerifierRun, type RootTaskHistoryEligibleVerifierRunCursor,
  type RootTaskHistoryEligibleVerifierScope,
} from "./root-task-history-eligible-verifier-page-codec.js"

export type {
  RootTaskHistoryEligibleVerifierCandidate, RootTaskHistoryEligibleVerifierCandidateCursor, RootTaskHistoryEligibleVerifierInput,
  RootTaskHistoryEligibleVerifierRun, RootTaskHistoryEligibleVerifierRunCursor, RootTaskHistoryEligibleVerifierScope,
} from "./root-task-history-eligible-verifier-page-codec.js"

type Queryable = Pick<pg.PoolClient, "query">
type Candidate = RootTaskHistoryEligibleVerifierCandidate
type CandidateCursor = RootTaskHistoryEligibleVerifierCandidateCursor
type Run = RootTaskHistoryEligibleVerifierRun
type RunCursor = RootTaskHistoryEligibleVerifierRunCursor
type Scope = RootTaskHistoryEligibleVerifierScope
export type RootTaskHistoryEligibleVerifierPage<Row, Cursor> = Readonly<{
  rows: readonly Row[]; nextCursor: Cursor | null; hasMore: boolean
}>

const CANDIDATE_SELECT = `SELECT candidate."userId", candidate."semanticsVersion", candidate."sourceGeneration"::text AS "sourceGeneration",
    candidate."scopeKey", candidate."sessionId", candidate."rootTaskId", candidate."candidateId"::text AS "candidateId",
    candidate."terminalWitnessXid8"::text AS "xid8", candidate."turnId", candidate."terminalEventId",
    candidate."terminalWitnessEventId" AS "witnessEventId", current_setting('server_encoding') AS "serverEncoding"
  FROM "agent_root_history_eligible_candidates" AS candidate WHERE candidate."userId" = $1 AND candidate."semanticsVersion" = $2
    AND candidate."sourceGeneration" = $3::bigint`
const CANDIDATE_ORDER = `ORDER BY candidate."scopeKey" ASC, candidate."terminalWitnessXid8" DESC, candidate."turnId" COLLATE "C" DESC,
    candidate."terminalEventId" COLLATE "C" DESC, candidate."terminalWitnessEventId" COLLATE "C" DESC`
const FIRST_CANDIDATES = `${CANDIDATE_SELECT} ${CANDIDATE_ORDER} LIMIT $4::integer`
const SAME_SCOPE_CANDIDATES = `${CANDIDATE_SELECT} AND candidate."scopeKey" = $4::varchar
    AND (candidate."terminalWitnessXid8", candidate."turnId" COLLATE "C", candidate."terminalEventId" COLLATE "C",
      candidate."terminalWitnessEventId" COLLATE "C") < ($5::xid8, $6::text COLLATE "C", $7::text COLLATE "C", $8::text COLLATE "C")
  ${CANDIDATE_ORDER} LIMIT $9::integer`
const LATER_SCOPE_CANDIDATES = `${CANDIDATE_SELECT} AND candidate."scopeKey" > $4::varchar ${CANDIDATE_ORDER} LIMIT $5::integer`

const RUN_SELECT = `SELECT run."userId", run."semanticsVersion", run."sourceGeneration"::text AS "sourceGeneration",
    run."scopeKey", run."sessionId", current_setting('server_encoding') AS "serverEncoding",
    run."oldestXid8"::text AS "oldestXid8", run."oldestTurnId", run."oldestTerminalEventId", run."oldestWitnessEventId",
    run."oldestCandidateId"::text AS "oldestCandidateId", run."newestXid8"::text AS "newestXid8", run."newestTurnId",
    run."newestTerminalEventId", run."newestWitnessEventId", run."newestCandidateId"::text AS "newestCandidateId"
  FROM "agent_root_history_session_runs" AS run WHERE run."userId" = $1 AND run."semanticsVersion" = $2
    AND run."sourceGeneration" = $3::bigint`
const RUN_ORDER = `ORDER BY run."scopeKey" ASC, run."sessionId" ASC, run."newestXid8" ASC, run."newestTurnId" COLLATE "C" ASC,
    run."newestTerminalEventId" COLLATE "C" ASC, run."newestWitnessEventId" COLLATE "C" ASC`
const FIRST_RUNS = `${RUN_SELECT} ${RUN_ORDER} LIMIT $4::integer`
const LATER_RUNS = `${RUN_SELECT} AND (run."scopeKey", run."sessionId", run."newestXid8", run."newestTurnId" COLLATE "C",
      run."newestTerminalEventId" COLLATE "C", run."newestWitnessEventId" COLLATE "C")
    > ($4::varchar, $5::text, $6::xid8, $7::text COLLATE "C", $8::text COLLATE "C", $9::text COLLATE "C")
  ${RUN_ORDER} LIMIT $10::integer`

function pageSize(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1 || limit > ROOT_TASK_HISTORY_ELIGIBLE_PAGE_SIZE) throw verifierPageConflict()
  return limit + 1
}

function scopeValues(scope: Scope): readonly (string | number)[] {
  return [scope.userId, scope.semanticsVersion, scope.sourceGeneration]
}

function orderValues(key: Pick<RootTaskHistoryEligibleCursor, "xid8" | "turnId" | "terminalEventId" | "witnessEventId">): readonly string[] {
  return [key.xid8, key.turnId, key.terminalEventId, key.witnessEventId]
}

async function assertCurrentScope(client: Queryable, scope: Scope, lock: RootTaskHistoryChronologyLock): Promise<void> {
  await assertRootTaskHistoryChronologyTransaction(client, scope.userId, lock)
  const generation = await readRootTaskHistoryEligibleSourceGeneration(client, scope)
  if (generation.status !== "exact" || generation.generation !== scope.sourceGeneration) throw verifierPageConflict()
}

async function boundedRows<Row>(client: Queryable, sql: string, values: readonly (string | number)[], maximum: number,
  scope: Scope, decode: (value: unknown, scope: Scope) => Row,
): Promise<Row[]> {
  const result = await client.query<Record<string, unknown>>(sql, [...values, maximum])
  if (!Array.isArray(result.rows) || result.rowCount !== result.rows.length || result.rows.length > maximum) throw verifierPageConflict()
  return Array.from(result.rows, row => decode(row, scope))
}

function page<Row, Cursor>(rows: Row[], limit: number, cursorOf: (row: Row) => Cursor): RootTaskHistoryEligibleVerifierPage<Row, Cursor> {
  const hasMore = rows.length > limit
  return { rows: rows.slice(0, limit), nextCursor: hasMore ? cursorOf(rows[limit - 1]!) : null, hasMore }
}

function candidateCursor(row: Candidate): CandidateCursor {
  const { candidateId: _candidateId, sessionId: _sessionId, rootTaskId: _rootTaskId, ...cursor } = row
  return cursor
}

function runCursor(row: Run): RunCursor {
  const { oldest: _oldest, newest, ...prefix } = row
  const { candidateId: _candidateId, ...order } = newest
  return { ...prefix, ...order }
}

function validateCandidateOrder(rows: readonly Candidate[], after?: CandidateCursor): void {
  let previous = after
  const ids = new Set<string>()
  for (const row of rows) {
    // scopeKey is fixed-width ASCII hex under the column's C collation.
    if (ids.has(row.candidateId) || (previous && (row.scopeKey < previous.scopeKey
      || (row.scopeKey === previous.scopeKey && compareRootTaskHistoryEligibleCursors(row, previous) >= 0)))) throw verifierPageConflict()
    previous = row
    ids.add(row.candidateId)
  }
}

function validateRunOrder(rows: readonly Run[], after?: RunCursor): void {
  let previous = after, prefix = after && JSON.stringify([after.scopeKey, after.sessionId])
  const visited = new Set(prefix ? [prefix] : []), oldestKeys = new Set<string>()
  for (const row of rows) {
    const current = runCursor(row), currentPrefix = JSON.stringify([row.scopeKey, row.sessionId])
    const oldestKey = JSON.stringify([row.scopeKey, row.sessionId, ...orderValues(row.oldest)])
    if (oldestKeys.has(oldestKey) || (previous && current.scopeKey < previous.scopeKey)) throw verifierPageConflict()
    if (previous && currentPrefix === prefix) {
      if (compareRootTaskHistoryEligibleCursors(current, previous) <= 0) throw verifierPageConflict()
    } else {
      // Session prefix order belongs to the lookup index's database collation.
      if (visited.has(currentPrefix)) throw verifierPageConflict()
      visited.add(currentPrefix)
    }
    oldestKeys.add(oldestKey)
    previous = current
    prefix = currentPrefix
  }
}

/** Directory evidence only. The caller verifies each captured candidate against its source. */
export async function readRootTaskHistoryEligibleVerifierCandidatePage(client: Queryable,
  input: RootTaskHistoryEligibleVerifierInput<CandidateCursor>, lock: RootTaskHistoryChronologyLock,
  limit = ROOT_TASK_HISTORY_ELIGIBLE_PAGE_SIZE,
): Promise<RootTaskHistoryEligibleVerifierPage<Candidate, CandidateCursor>> {
  const { scope, after } = decodeVerifierPageInput(input, decodeVerifierCandidateCursor)
  const maximum = pageSize(limit), values = scopeValues(scope)
  await assertCurrentScope(client, scope, lock)
  const rows = await boundedRows(client, after ? SAME_SCOPE_CANDIDATES : FIRST_CANDIDATES,
    after ? [...values, after.scopeKey, ...orderValues(after)] : values, maximum, scope, decodeVerifierCandidateRow)
  if (after) {
    if (rows.some(row => row.scopeKey !== after.scopeKey)) throw verifierPageConflict()
    const remaining = maximum - rows.length
    if (remaining > 0) {
      const later = await boundedRows(client, LATER_SCOPE_CANDIDATES, [...values, after.scopeKey],
        remaining, scope, decodeVerifierCandidateRow)
      if (later.some(row => row.scopeKey <= after.scopeKey)) throw verifierPageConflict()
      rows.push(...later)
    }
  }
  validateCandidateOrder(rows, after)
  await assertCurrentScope(client, scope, lock)
  return page(rows, limit, candidateCursor)
}

/** The independent run sweep sees every run. Exact endpoint and coverage proofs belong to its caller. */
export async function readRootTaskHistoryEligibleVerifierRunPage(client: Queryable,
  input: RootTaskHistoryEligibleVerifierInput<RunCursor>, lock: RootTaskHistoryChronologyLock,
  limit = ROOT_TASK_HISTORY_ELIGIBLE_PAGE_SIZE,
): Promise<RootTaskHistoryEligibleVerifierPage<Run, RunCursor>> {
  const { scope, after } = decodeVerifierPageInput(input, decodeVerifierRunCursor)
  const maximum = pageSize(limit), values = scopeValues(scope)
  await assertCurrentScope(client, scope, lock)
  const rows = await boundedRows(client, after ? LATER_RUNS : FIRST_RUNS,
    after ? [...values, after.scopeKey, after.sessionId, ...orderValues(after)] : values, maximum, scope, decodeVerifierRunRow)
  // The index permits duplicate newest tuples because the primary key identifies oldest.
  validateRunOrder(rows, after)
  await assertCurrentScope(client, scope, lock)
  return page(rows, limit, runCursor)
}
