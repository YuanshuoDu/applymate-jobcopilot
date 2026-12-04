import type pg from "pg"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "@jobcopilot/shared"
import { EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION, rootTaskHistoryCoverageSemanticsForOrigin } from "./root-task-history-origin.js"
import { readRootTaskHistoryExplicitConsentGeneration } from "./root-task-history-explicit-consent-generation.js"
import { rootTaskHistoryEligibleSql } from "./root-task-history-eligible-window-sql.js"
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

export { rootTaskHistoryEligibleSql, type RootTaskHistoryEligibleSqlKind } from "./root-task-history-eligible-window-sql.js"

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
  if (result.rows.length > 1 || (input.semanticsVersion === EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
    && result.rowCount !== result.rows.length)) throw safeError()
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
  const result = await client.query<Row>(rootTaskHistoryEligibleSql("run"), [input.userId, input.semanticsVersion, input.sourceGeneration,
    input.scopeKey, candidate.sessionId,
    tuple.xid8, tuple.turnId, tuple.terminalEventId, tuple.witnessEventId])
  if (result.rows.length !== 1 || (input.semanticsVersion === EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
    && result.rowCount !== 1)) throw safeError()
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
  if (input.semanticsVersion !== OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION && (!coverage
    || coverage.userId !== input.userId || coverage.semanticsVersion !== input.semanticsVersion
    || coverage.sourceGeneration !== input.sourceGeneration)) throw safeError()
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

export function sameRootTaskHistoryEligibleCoverageProof(left: Certificate, right: Certificate): boolean {
  return left.userId === right.userId && left.semanticsVersion === right.semanticsVersion
    && left.sourceGeneration === right.sourceGeneration && left.producerRevision === right.producerRevision
    && left.verifierRevision === right.verifierRevision
}

/** The epoch is supplied only by the canonical snapshot callback. The persisted stamp supplies the generation. */
export async function readRootTaskHistoryBoundWindowCertificate(client: Queryable, scope: Readonly<{ userId: string; semanticsVersion: number }>,
  lock: RootTaskHistoryChronologyLock, explicitConsentVersion?: number): Promise<Certificate | undefined> {
  const explicit = scope.semanticsVersion === EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
  if (explicit !== (explicitConsentVersion !== undefined)
    || (!explicit && scope.semanticsVersion !== OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION)) return
  let stampedGeneration: string | undefined
  if (explicitConsentVersion !== undefined) {
    if (!Number.isInteger(explicitConsentVersion) || explicitConsentVersion < 0 || explicitConsentVersion > 2_147_483_647) return
    const stamp = await readRootTaskHistoryExplicitConsentGeneration(client, scope.userId, explicitConsentVersion, lock)
    if (stamp?.status !== "exact" || stamp.consentVersion !== explicitConsentVersion
      || !isRootTaskHistoryEligibleSourceGeneration(stamp.sourceGeneration)) return
    stampedGeneration = stamp.sourceGeneration
  }
  const proof = await readRootTaskHistoryEligibleCoverageCertificate(client, scope, lock)
  if (proof.status === "exact" && proof.certificate.userId === scope.userId
    && proof.certificate.semanticsVersion === scope.semanticsVersion
    && (stampedGeneration === undefined || proof.certificate.sourceGeneration === stampedGeneration)) return proof.certificate
}

/** Owner-bound candidate window within the admitted chronology transaction. */
export async function readRootTaskHistoryEligibleCertifiedWindow(client: Queryable,
  input: RootTaskHistoryEligibleCertifiedWindowInput, lock: RootTaskHistoryChronologyLock, explicitConsentVersion?: number): Promise<CertifiedWindow> {
  if (activeCertifiedReads.has(client)) return UNAVAILABLE
  let opened = false
  try {
    activeCertifiedReads.add(client)
    const facts = snapshotCertifiedWindowFacts(input)
    const semanticsVersion = rootTaskHistoryCoverageSemanticsForOrigin(facts.canonicalOrigin)
    if (semanticsVersion === undefined) return UNAVAILABLE
    const explicit = semanticsVersion === EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
    if (explicit !== (explicitConsentVersion !== undefined)) return UNAVAILABLE
    const scope = { userId: facts.userId, semanticsVersion }
    let certificate = explicit ? undefined : await readRootTaskHistoryBoundWindowCertificate(client, scope, lock)
    if (!explicit && !certificate) return UNAVAILABLE
    const saved = await client.query(`SAVEPOINT ${CERTIFIED_WINDOW_SAVEPOINT}`)
    opened = true
    if (saved.command !== "SAVEPOINT") throw safeError()
    certificate ??= await readRootTaskHistoryBoundWindowCertificate(client, scope, lock, explicitConsentVersion)
    const window = certificate && await readWindow(client, { ...facts, semanticsVersion, sourceGeneration: certificate.sourceGeneration }, certificate)
    const after = window && await readRootTaskHistoryBoundWindowCertificate(client, scope, lock, explicitConsentVersion)
    if ((await client.query(`RELEASE SAVEPOINT ${CERTIFIED_WINDOW_SAVEPOINT}`)).command !== "RELEASE") throw safeError()
    return certificate && window && after && sameRootTaskHistoryEligibleCoverageProof(certificate, after)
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
