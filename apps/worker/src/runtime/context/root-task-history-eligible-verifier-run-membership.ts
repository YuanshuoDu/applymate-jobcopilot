import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { compareRootTaskHistoryEligibleCursors, type RootTaskHistoryEligibleCursor } from "./root-task-history-eligible-directory-generation.js"
import {
  decodeVerifierCandidateRow, decodeVerifierRunRow, type RootTaskHistoryEligibleVerifierCandidate,
  type RootTaskHistoryEligibleVerifierCandidateCursor, type RootTaskHistoryEligibleVerifierRun,
  type RootTaskHistoryEligibleVerifierRunCursor, verifierPageConflict,
} from "./root-task-history-eligible-verifier-page-codec.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type Candidate = RootTaskHistoryEligibleVerifierCandidate
type Cursor = RootTaskHistoryEligibleVerifierCandidateCursor
type Run = RootTaskHistoryEligibleVerifierRun
type RunCursor = RootTaskHistoryEligibleVerifierRunCursor
type Position = Omit<RootTaskHistoryEligibleCursor, "sourceGeneration">
type Endpoint = Run["oldest"]
type VerificationFailure =
  | "unavailable" | "prior_candidate_invalid" | "source_ineligible" | "source_incompatible" | "source_mismatch"
  | "run_invalid" | "endpoint_invalid" | "interval_discontinuity" | "generation_changed"

export class RootTaskHistoryCandidateVerificationError extends TurnEngineError {
  constructor(reason: VerificationFailure) {
    super("persistence_conflict", `root_task_history_candidate_verification_${reason}`)
  }
}

const CANDIDATE_SELECT = `SELECT candidate."userId", candidate."semanticsVersion", candidate."sourceGeneration"::text AS "sourceGeneration",
    candidate."scopeKey", candidate."sessionId", candidate."rootTaskId", candidate."candidateId"::text AS "candidateId",
    candidate."terminalWitnessXid8"::text AS "xid8", candidate."turnId", candidate."terminalEventId",
    candidate."terminalWitnessEventId" AS "witnessEventId", current_setting('server_encoding') AS "serverEncoding"
  FROM "agent_root_history_eligible_candidates" AS candidate WHERE candidate."userId" = $1 AND candidate."semanticsVersion" = $2
    AND candidate."sourceGeneration" = $3::bigint AND candidate."scopeKey" = $4::varchar`
const PRIOR_CANDIDATE = `${CANDIDATE_SELECT}
    AND (candidate."terminalWitnessXid8", candidate."turnId" COLLATE "C", candidate."terminalEventId" COLLATE "C",
      candidate."terminalWitnessEventId" COLLATE "C") = ($5::xid8, $6::text COLLATE "C", $7::text COLLATE "C", $8::text COLLATE "C")
  LIMIT 2`
const ENDPOINT_CANDIDATES = `${CANDIDATE_SELECT}
    AND candidate."sessionId" = $5::text AND candidate."candidateId" = ANY($6::bigint[])
  LIMIT 3`
const RUN_SELECT = `SELECT run."userId", run."semanticsVersion", run."sourceGeneration"::text AS "sourceGeneration",
    run."scopeKey", run."sessionId", current_setting('server_encoding') AS "serverEncoding",
    run."oldestXid8"::text AS "oldestXid8", run."oldestTurnId", run."oldestTerminalEventId", run."oldestWitnessEventId",
    run."oldestCandidateId"::text AS "oldestCandidateId", run."newestXid8"::text AS "newestXid8", run."newestTurnId",
    run."newestTerminalEventId", run."newestWitnessEventId", run."newestCandidateId"::text AS "newestCandidateId"
  FROM "agent_root_history_session_runs" AS run WHERE run."userId" = $1 AND run."semanticsVersion" = $2
    AND run."sourceGeneration" = $3::bigint AND run."scopeKey" = $4::varchar AND run."sessionId" = $5::text`
const NEWEST_POSITION = `(run."newestXid8", run."newestTurnId" COLLATE "C", run."newestTerminalEventId" COLLATE "C",
      run."newestWitnessEventId" COLLATE "C")`
const POSITION_PARAMETERS = `($6::xid8, $7::text COLLATE "C", $8::text COLLATE "C", $9::text COLLATE "C")`
const PRIOR_RUN = `${RUN_SELECT}
    AND ${NEWEST_POSITION} = ${POSITION_PARAMETERS}
  LIMIT 2`
const NEAREST_RUN = `${RUN_SELECT}
    AND ${NEWEST_POSITION} >= ${POSITION_PARAMETERS}
  ORDER BY run."newestXid8" ASC, run."newestTurnId" COLLATE "C" ASC, run."newestTerminalEventId" COLLATE "C" ASC,
    run."newestWitnessEventId" COLLATE "C" ASC LIMIT 2`

function scopeValues(cursor: Pick<RunCursor, "userId" | "semanticsVersion" | "sourceGeneration" | "scopeKey">): readonly (string | number)[] {
  return [cursor.userId, cursor.semanticsVersion, cursor.sourceGeneration, cursor.scopeKey]
}

function orderValues(position: Position): readonly string[] {
  return [position.xid8, position.turnId, position.terminalEventId, position.witnessEventId]
}

function compare(sourceGeneration: string, left: Position, right: Position): number {
  return compareRootTaskHistoryEligibleCursors({ ...left, sourceGeneration }, { ...right, sourceGeneration })
}

function samePosition(left: Position, right: Position): boolean {
  return left.xid8 === right.xid8 && left.turnId === right.turnId
    && left.terminalEventId === right.terminalEventId && left.witnessEventId === right.witnessEventId
}

export function matchesVerifierRunEndpoint(candidate: Candidate, endpoint: Endpoint): boolean {
  return candidate.candidateId === endpoint.candidateId && samePosition(candidate, endpoint)
}

export function sameVerifierRun(left: Run, right: Run): boolean {
  return left.userId === right.userId && left.semanticsVersion === right.semanticsVersion
    && left.sourceGeneration === right.sourceGeneration && left.scopeKey === right.scopeKey && left.sessionId === right.sessionId
    && left.oldest.candidateId === right.oldest.candidateId && samePosition(left.oldest, right.oldest)
    && left.newest.candidateId === right.newest.candidateId && samePosition(left.newest, right.newest)
}

/** The caller holds the current owner chronology transaction. */
export async function readRootTaskHistoryVerifierPriorCandidate(client: Queryable, after: Cursor): Promise<Candidate> {
  const result = await client.query<Row>(PRIOR_CANDIDATE, [...scopeValues(after), ...orderValues(after)])
  if (result.rowCount !== 1 || result.rows.length !== 1) throw new RootTaskHistoryCandidateVerificationError("prior_candidate_invalid")
  const candidate = decodeVerifierCandidateRow(result.rows[0], after)
  if (candidate.scopeKey !== after.scopeKey || !samePosition(candidate, after)) {
    throw new RootTaskHistoryCandidateVerificationError("prior_candidate_invalid")
  }
  return candidate
}

/** Re-reads the exact newest natural key in the caller's owner chronology transaction. */
export async function readRootTaskHistoryVerifierPriorRun(client: Queryable, after: RunCursor): Promise<Run> {
  const result = await client.query<Row>(PRIOR_RUN, [...scopeValues(after), after.sessionId, ...orderValues(after)])
  if (result.rowCount !== 1 || result.rows.length !== 1) throw verifierPageConflict()
  const run = decodeVerifierRunRow(result.rows[0], after)
  if (run.scopeKey !== after.scopeKey || run.sessionId !== after.sessionId || !samePosition(run.newest, after)) {
    throw verifierPageConflict()
  }
  return run
}

/** Verifies the linked candidates of an admitted run in the caller's owner chronology transaction. */
export async function verifyRootTaskHistoryVerifierRunEndpoints(client: Queryable, run: Run, candidate?: Candidate): Promise<void> {
  const endpoints = new Map([run.oldest, run.newest].map(endpoint => [endpoint.candidateId, endpoint]))
  const result = await client.query<Row>(ENDPOINT_CANDIDATES, [...scopeValues(run), run.sessionId, [...endpoints.keys()]])
  if (result.rowCount !== endpoints.size || result.rows.length !== endpoints.size) {
    throw new RootTaskHistoryCandidateVerificationError("endpoint_invalid")
  }
  for (const value of result.rows) {
    const row = decodeVerifierCandidateRow(value, run), endpoint = endpoints.get(row.candidateId)
    if (!endpoint || row.scopeKey !== run.scopeKey || row.sessionId !== run.sessionId
      || !matchesVerifierRunEndpoint(row, endpoint)
      || (candidate && row.candidateId === candidate.candidateId && row.rootTaskId !== candidate.rootTaskId)) {
      throw new RootTaskHistoryCandidateVerificationError("endpoint_invalid")
    }
    endpoints.delete(row.candidateId)
  }
}

/** Proves the nearest contained run within an already verified owner chronology transaction. */
export async function readRootTaskHistoryVerifierContainingRun(client: Queryable, candidate: Candidate): Promise<Run> {
  const result = await client.query<Row>(NEAREST_RUN, [...scopeValues(candidate), candidate.sessionId, ...orderValues(candidate)])
  if (result.rowCount !== result.rows.length || result.rows.length < 1 || result.rows.length > 2) {
    throw new RootTaskHistoryCandidateVerificationError("run_invalid")
  }
  const runs = Array.from(result.rows, row => decodeVerifierRunRow(row, candidate)), [nearest, next] = runs
  if (!nearest || runs.some(run => run.scopeKey !== candidate.scopeKey || run.sessionId !== candidate.sessionId)) {
    throw new RootTaskHistoryCandidateVerificationError("run_invalid")
  }
  const fromOldest = compare(candidate.sourceGeneration, candidate, nearest.oldest)
  const fromNewest = compare(candidate.sourceGeneration, candidate, nearest.newest)
  if (fromOldest < 0 || fromNewest > 0
    || (fromOldest === 0) !== (candidate.candidateId === nearest.oldest.candidateId)
    || (fromNewest === 0) !== (candidate.candidateId === nearest.newest.candidateId)
    || (next && compare(candidate.sourceGeneration, next.oldest, nearest.newest) <= 0)) {
    throw new RootTaskHistoryCandidateVerificationError("run_invalid")
  }
  await verifyRootTaskHistoryVerifierRunEndpoints(client, nearest, candidate)
  return nearest
}
