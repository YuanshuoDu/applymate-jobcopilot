import type pg from "pg"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "@jobcopilot/shared"
import { rootTaskHistoryCoverageSemanticsForOrigin } from "./root-task-history-origin.js"
import { parseRootTaskHistoryChronologyXid8, type RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import {
  readRootTaskHistoryEligibleCoverageCertificate, type RootTaskHistoryEligibleCoverageCertificate as Certificate,
} from "./root-task-history-eligible-coverage-certificate.js"
import {
  ROOT_TASK_HISTORY_ELIGIBLE_PAGE_SIZE, safeError, snapshotCertifiedWindowFacts, text, validateInput,
  type RootTaskHistoryEligibleInput, type RootTaskHistoryEligibleCertifiedWindowInput,
} from "./root-task-history-eligible-window-scope.js"
import {
  compareRootTaskHistoryEligibleCursors, isRootTaskHistoryEligibleSourceGeneration,
  rootTaskHistoryEligibleCursorOf, type RootTaskHistoryEligibleCandidate, type RootTaskHistoryEligibleCursor,
} from "./root-task-history-eligible-directory-generation.js"
export type { RootTaskHistoryEligibleCandidate, RootTaskHistoryEligibleCursor } from "./root-task-history-eligible-directory-generation.js"
export { ROOT_TASK_HISTORY_ELIGIBLE_PAGE_SIZE, rootTaskHistoryEligibleScopeKey } from "./root-task-history-eligible-window-scope.js"
export type { RootTaskHistoryEligibleScope, RootTaskHistoryEligibleInput, RootTaskHistoryEligibleCertifiedWindowInput } from "./root-task-history-eligible-window-scope.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
export const ROOT_TASK_HISTORY_ELIGIBLE_RAW_LANE_BUDGET = 128
export type RootTaskHistoryEligibleWork = Readonly<{
  candidateSeekCount: number; runContainmentSeekCount: number; skippedCurrentSessionRuns: number
}>
export type RootTaskHistoryEligiblePage = Readonly<{
  rows: readonly RootTaskHistoryEligibleCandidate[]; rawRowCount: number
  cursor: RootTaskHistoryEligibleCursor | null; work: RootTaskHistoryEligibleWork
}>

export type RootTaskHistoryEligibleSqlKind = "first" | "after" | "run"
export function rootTaskHistoryEligibleSql(kind: RootTaskHistoryEligibleSqlKind): string {
  if (kind === "run") return runSql()
  const cursor = kind === "after" ? `AND (candidate."terminalWitnessXid8", candidate."turnId" COLLATE "C",
      candidate."terminalEventId" COLLATE "C", candidate."terminalWitnessEventId" COLLATE "C")
      < ($5::xid8, $6::text COLLATE "C", $7::text COLLATE "C", $8::text COLLATE "C")`
    : 'AND candidate."terminalWitnessXid8" < $5::xid8'
  return `SELECT candidate."userId", candidate."semanticsVersion", candidate."sourceGeneration"::text AS "sourceGeneration",
      candidate."scopeKey", candidate."sessionId", candidate."turnId", candidate."rootTaskId",
      candidate."terminalEventId", candidate."terminalWitnessEventId",
      candidate."terminalWitnessXid8"::text AS "xid8", current_setting('server_encoding') AS "serverEncoding"
    FROM "agent_root_history_eligible_candidates" AS candidate
    WHERE candidate."userId" = $1 AND candidate."semanticsVersion" = $2
      AND candidate."sourceGeneration" = $3::bigint AND candidate."scopeKey" = $4 ${cursor}
    ORDER BY candidate."terminalWitnessXid8" DESC, candidate."turnId" COLLATE "C" DESC,
      candidate."terminalEventId" COLLATE "C" DESC, candidate."terminalWitnessEventId" COLLATE "C" DESC
    LIMIT 1`
}
function runSql(): string {
  return `WITH nearest AS MATERIALIZED (
      SELECT run.* FROM "agent_root_history_session_runs" AS run
      WHERE run."userId" = $1 AND run."semanticsVersion" = $2 AND run."sourceGeneration" = $3::bigint
        AND run."scopeKey" = $4 AND run."sessionId" = $5
        AND (run."newestXid8", run."newestTurnId" COLLATE "C", run."newestTerminalEventId" COLLATE "C",
          run."newestWitnessEventId" COLLATE "C") >= ($6::xid8, $7::text COLLATE "C", $8::text COLLATE "C", $9::text COLLATE "C")
      ORDER BY run."newestXid8" ASC, run."newestTurnId" COLLATE "C" ASC,
        run."newestTerminalEventId" COLLATE "C" ASC, run."newestWitnessEventId" COLLATE "C" ASC
      LIMIT 1
    )
    SELECT run."userId", run."semanticsVersion", run."sourceGeneration"::text AS "sourceGeneration",
      run."scopeKey", run."sessionId", run."isCertified",
      run."newestXid8"::text AS "newestXid8", run."newestTurnId", run."newestTerminalEventId", run."newestWitnessEventId",
      run."oldestXid8"::text AS "oldestXid8", run."oldestTurnId", run."oldestTerminalEventId", run."oldestWitnessEventId",
      run."newestCandidateId"::text AS "newestCandidateId", newest_endpoint."candidateId"::text AS "newestEndpointCandidateId",
      newest_endpoint."userId" AS "newestCandidateUserId", newest_endpoint."semanticsVersion" AS "newestCandidateSemanticsVersion",
      newest_endpoint."sourceGeneration"::text AS "newestCandidateSourceGeneration",
      newest_endpoint."scopeKey" AS "newestCandidateScopeKey", newest_endpoint."sessionId" AS "newestCandidateSessionId",
      newest_endpoint."terminalWitnessXid8" AS "newestCandidateXid8", newest_endpoint."turnId" AS "newestCandidateTurnId",
      newest_endpoint."terminalEventId" AS "newestCandidateTerminalEventId", newest_endpoint."terminalWitnessEventId" AS "newestCandidateWitnessEventId",
      run."oldestCandidateId"::text AS "oldestCandidateId", oldest_endpoint."candidateId"::text AS "oldestEndpointCandidateId",
      oldest_endpoint."userId" AS "oldestCandidateUserId", oldest_endpoint."semanticsVersion" AS "oldestCandidateSemanticsVersion",
      oldest_endpoint."sourceGeneration"::text AS "oldestCandidateSourceGeneration",
      oldest_endpoint."scopeKey" AS "oldestCandidateScopeKey", oldest_endpoint."sessionId" AS "oldestCandidateSessionId",
      oldest_endpoint."terminalWitnessXid8" AS "oldestCandidateXid8", oldest_endpoint."turnId" AS "oldestCandidateTurnId",
      oldest_endpoint."terminalEventId" AS "oldestCandidateTerminalEventId", oldest_endpoint."terminalWitnessEventId" AS "oldestCandidateWitnessEventId"
    FROM nearest AS run
    JOIN LATERAL (SELECT newest."candidateId"::text AS "candidateId", newest."userId", newest."semanticsVersion", newest."sourceGeneration",
        newest."scopeKey", newest."sessionId", newest."terminalWitnessXid8"::text AS "terminalWitnessXid8",
        newest."turnId", newest."terminalEventId", newest."terminalWitnessEventId"
      FROM "agent_root_history_eligible_candidates" AS newest
      WHERE newest."candidateId" = run."newestCandidateId" LIMIT 1) AS newest_endpoint ON TRUE
    JOIN LATERAL (SELECT oldest."candidateId"::text AS "candidateId", oldest."userId", oldest."semanticsVersion", oldest."sourceGeneration",
        oldest."scopeKey", oldest."sessionId", oldest."terminalWitnessXid8"::text AS "terminalWitnessXid8",
        oldest."turnId", oldest."terminalEventId", oldest."terminalWitnessEventId"
      FROM "agent_root_history_eligible_candidates" AS oldest
      WHERE oldest."candidateId" = run."oldestCandidateId" LIMIT 1) AS oldest_endpoint ON TRUE`
}

function rowCursor(row: Row, xidKey: string, turnKey: string, eventKey: string, witnessKey: string): RootTaskHistoryEligibleCursor | undefined {
  const value = { sourceGeneration: row.sourceGeneration, xid8: row[xidKey], turnId: row[turnKey], terminalEventId: row[eventKey], witnessEventId: row[witnessKey] }
  return isRootTaskHistoryEligibleSourceGeneration(value.sourceGeneration)
    && parseRootTaskHistoryChronologyXid8(value.xid8) !== undefined && text(value.turnId)
    && text(value.terminalEventId) && text(value.witnessEventId) ? value as RootTaskHistoryEligibleCursor : undefined
}

async function nextCandidate(client: Queryable, input: RootTaskHistoryEligibleInput, start: bigint,
  cursor: RootTaskHistoryEligibleCursor | undefined): Promise<RootTaskHistoryEligibleCandidate | undefined> {
  const values = cursor
    ? [input.userId, input.semanticsVersion, input.sourceGeneration, input.scopeKey,
      cursor.xid8, cursor.turnId, cursor.terminalEventId, cursor.witnessEventId]
    : [input.userId, input.semanticsVersion, input.sourceGeneration, input.scopeKey, start.toString()]
  const result = await client.query<Row>(rootTaskHistoryEligibleSql(cursor ? "after" : "first"), values)
  if (result.rows.length > 1) throw safeError()
  const row = result.rows[0]
  if (!row) return undefined
  const order = rowCursor(row, "xid8", "turnId", "terminalEventId", "terminalWitnessEventId")
  if (row.userId !== input.userId || row.semanticsVersion !== input.semanticsVersion
    || row.sourceGeneration !== input.sourceGeneration || row.scopeKey !== input.scopeKey
    || row.serverEncoding !== "UTF8" || !text(row.sessionId) || !text(row.rootTaskId) || !order || BigInt(order.xid8) >= start
    || (cursor && compareRootTaskHistoryEligibleCursors(order, cursor) >= 0)) throw safeError()
  return { userId: input.userId, sourceGeneration: input.sourceGeneration, sessionId: row.sessionId,
    turnId: order.turnId, rootTaskId: row.rootTaskId,
    terminalEventId: order.terminalEventId, witnessEventId: order.witnessEventId, xid8: order.xid8 }
}

async function containingRun(client: Queryable, input: RootTaskHistoryEligibleInput,
  candidate: RootTaskHistoryEligibleCandidate, coverage?: Certificate): Promise<Readonly<{ oldest: RootTaskHistoryEligibleCursor; newest: RootTaskHistoryEligibleCursor }>> {
  const tuple = rootTaskHistoryEligibleCursorOf(candidate)
  const result = await client.query<Row>(runSql(), [input.userId, input.semanticsVersion, input.sourceGeneration,
    input.scopeKey, candidate.sessionId,
    tuple.xid8, tuple.turnId, tuple.terminalEventId, tuple.witnessEventId])
  if (result.rows.length !== 1) throw safeError()
  const row = result.rows[0]!, oldest = rowCursor(row, "oldestXid8", "oldestTurnId", "oldestTerminalEventId", "oldestWitnessEventId")
  const newest = rowCursor(row, "newestXid8", "newestTurnId", "newestTerminalEventId", "newestWitnessEventId")
  const endpointMatches = (side: "oldest" | "newest", bound: RootTaskHistoryEligibleCursor | undefined) => {
    const stored = rowCursor(row, `${side}CandidateXid8`, `${side}CandidateTurnId`, `${side}CandidateTerminalEventId`, `${side}CandidateWitnessEventId`), id = row[`${side}CandidateId`]
    return typeof id === "string" && /^[1-9][0-9]{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n
      && row[`${side}CandidateSourceGeneration`] === input.sourceGeneration
      && row[`${side}EndpointCandidateId`] === id && !!bound && !!stored && row[`${side}CandidateUserId`] === input.userId
      && row[`${side}CandidateSemanticsVersion`] === input.semanticsVersion && row[`${side}CandidateScopeKey`] === input.scopeKey
      && row[`${side}CandidateSessionId`] === input.currentSessionId
      && compareRootTaskHistoryEligibleCursors(stored, bound) === 0
  }
  const covered = row.isCertified === false && coverage?.userId === input.userId
    && coverage.semanticsVersion === input.semanticsVersion && coverage.sourceGeneration === input.sourceGeneration
  if (row.userId !== input.userId || row.semanticsVersion !== input.semanticsVersion
    || row.sourceGeneration !== input.sourceGeneration || row.scopeKey !== input.scopeKey
    || row.sessionId !== input.currentSessionId || (row.isCertified !== true && !covered) || !oldest || !newest
    || !endpointMatches("oldest", oldest) || !endpointMatches("newest", newest)
    || compareRootTaskHistoryEligibleCursors(oldest, tuple) > 0
    || compareRootTaskHistoryEligibleCursors(tuple, newest) > 0) throw safeError()
  return { oldest, newest }
}

async function readPage(client: Queryable, input: RootTaskHistoryEligibleInput, limit: number,
  coverage?: Certificate): Promise<RootTaskHistoryEligiblePage> {
  if (input.semanticsVersion !== OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION) throw safeError()
  const start = validateInput(input, limit), rows: RootTaskHistoryEligibleCandidate[] = []
  let cursor = input.afterCursor, candidateSeekCount = 0, runContainmentSeekCount = 0, skippedCurrentSessionRuns = 0
  while (rows.length < limit) {
    if (candidateSeekCount >= 2 * limit + 2) throw safeError()
    const candidate = await nextCandidate(client, input, start, cursor)
    candidateSeekCount++
    if (!candidate) break
    const tuple = rootTaskHistoryEligibleCursorOf(candidate)
    if (candidate.sessionId === input.currentSessionId) {
      if (runContainmentSeekCount >= limit + 1) throw safeError()
      const run = await containingRun(client, input, candidate, coverage)
      runContainmentSeekCount++
      if (compareRootTaskHistoryEligibleCursors(run.oldest, tuple) > 0
        || (cursor && compareRootTaskHistoryEligibleCursors(run.oldest, cursor) >= 0)) throw safeError()
      cursor = run.oldest
      skippedCurrentSessionRuns++
      continue
    }
    rows.push(candidate)
    cursor = tuple
  }
  const full = rows.length === limit
  return { rows, rawRowCount: rows.length, cursor: full ? rootTaskHistoryEligibleCursorOf(rows[rows.length - 1]!) : null,
    work: { candidateSeekCount, runContainmentSeekCount, skippedCurrentSessionRuns } }
}

async function readWindow(client: Queryable, input: RootTaskHistoryEligibleInput, coverage?: Certificate): Promise<RootTaskHistoryEligiblePage> {
  validateInput(input, 1)
  const rows: RootTaskHistoryEligibleCandidate[] = []
  let cursor = input.afterCursor, candidateSeekCount = 0, runContainmentSeekCount = 0, skippedCurrentSessionRuns = 0, exhausted = false
  while (rows.length < ROOT_TASK_HISTORY_ELIGIBLE_RAW_LANE_BUDGET) {
    const limit = Math.min(ROOT_TASK_HISTORY_ELIGIBLE_PAGE_SIZE, ROOT_TASK_HISTORY_ELIGIBLE_RAW_LANE_BUDGET - rows.length)
    const page = await readPage(client, { ...input, ...(cursor ? { afterCursor: cursor } : {}) }, limit, coverage)
    rows.push(...page.rows)
    candidateSeekCount += page.work.candidateSeekCount
    runContainmentSeekCount += page.work.runContainmentSeekCount
    skippedCurrentSessionRuns += page.work.skippedCurrentSessionRuns
    if (page.rows.length < limit) { exhausted = true; break }
    cursor = page.cursor ?? undefined
  }
  return { rows, rawRowCount: rows.length, cursor: exhausted ? null : rows.length ? rootTaskHistoryEligibleCursorOf(rows[rows.length - 1]!) : null,
    work: { candidateSeekCount, runContainmentSeekCount, skippedCurrentSessionRuns } }
}

/** Reads one exact legacy page in the caller's consistent transaction. */
export async function readRootTaskHistoryEligiblePage(client: Queryable, input: RootTaskHistoryEligibleInput,
  limit = ROOT_TASK_HISTORY_ELIGIBLE_PAGE_SIZE): Promise<RootTaskHistoryEligiblePage> {
  return readPage(client, input, limit)
}

/** Reads at most the canonical two-page raw lane; accepted/graph caps remain downstream. */
export async function readRootTaskHistoryEligibleWindow(client: Queryable,
  input: RootTaskHistoryEligibleInput): Promise<RootTaskHistoryEligiblePage> {
  return readWindow(client, input)
}

const UNAVAILABLE = Object.freeze({ status: "unavailable" as const })
const CERTIFIED_WINDOW_SAVEPOINT = "root_task_history_eligible_certified_window"
const activeCertifiedReads = new WeakSet<Queryable>()
type CertifiedWindow = typeof UNAVAILABLE | Readonly<{
  status: "exact"; certificate: Certificate; window: RootTaskHistoryEligiblePage
}>

function sameProof(left: Certificate, right: Certificate): boolean {
  return left.userId === right.userId && left.semanticsVersion === right.semanticsVersion
    && left.sourceGeneration === right.sourceGeneration && left.producerRevision === right.producerRevision
    && left.verifierRevision === right.verifierRevision
}

/** Dormant owner-bound candidate window. The caller must retain its admitted chronology transaction. */
export async function readRootTaskHistoryEligibleCertifiedWindow(client: Queryable,
  input: RootTaskHistoryEligibleCertifiedWindowInput, lock: RootTaskHistoryChronologyLock): Promise<CertifiedWindow> {
  if (activeCertifiedReads.has(client)) return UNAVAILABLE
  let opened = false
  try {
    activeCertifiedReads.add(client)
    const facts = snapshotCertifiedWindowFacts(input)
    // Coverage 3 has no durable consent-epoch proof yet.
    if (rootTaskHistoryCoverageSemanticsForOrigin(facts.canonicalOrigin) !== OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION) return UNAVAILABLE
    const scope = { userId: facts.userId, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }
    const before = await readRootTaskHistoryEligibleCoverageCertificate(client, scope, lock)
    if (before.status !== "exact") return UNAVAILABLE
    const { certificate } = before
    if (certificate.userId !== scope.userId || certificate.semanticsVersion !== scope.semanticsVersion) return UNAVAILABLE
    const saved = await client.query(`SAVEPOINT ${CERTIFIED_WINDOW_SAVEPOINT}`)
    opened = true
    if (saved.command !== "SAVEPOINT") throw safeError()
    const window = await readWindow(client, { ...facts, semanticsVersion: certificate.semanticsVersion,
      sourceGeneration: certificate.sourceGeneration }, certificate)
    const after = await readRootTaskHistoryEligibleCoverageCertificate(client, scope, lock)
    if ((await client.query(`RELEASE SAVEPOINT ${CERTIFIED_WINDOW_SAVEPOINT}`)).command !== "RELEASE") throw safeError()
    return after.status === "exact" && sameProof(certificate, after.certificate)
      ? { status: "exact", certificate, window } : UNAVAILABLE
  } catch {
    if (opened) {
      try {
        await client.query(`ROLLBACK TO SAVEPOINT ${CERTIFIED_WINDOW_SAVEPOINT}`)
        await client.query(`RELEASE SAVEPOINT ${CERTIFIED_WINDOW_SAVEPOINT}`)
      } catch { /* The owning transaction controls recovery after a failed read. */ }
    }
    return UNAVAILABLE
  } finally { activeCertifiedReads.delete(client) }
}
