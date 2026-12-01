import { Buffer } from "node:buffer"
import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { parseRootTaskHistoryChronologyXid8 } from "./root-task-history-chronology-witness.js"
import type { RootTaskHistoryEligibleCandidate, RootTaskHistoryEligibleCursor } from "./root-task-history-eligible-window.js"
import { isRootTaskHistoryEligibleSourceGeneration } from "./root-task-history-eligible-directory-generation.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type Candidate = RootTaskHistoryEligibleCandidate & Readonly<{ semanticsVersion: number; scopeKey: string }>
type Endpoint = RootTaskHistoryEligibleCursor & Readonly<{ candidateId: string }>
type StoredCandidate = Candidate & Endpoint
type Run = Readonly<{ sessionId: string; sourceGeneration: string; oldest: Endpoint; newest: Endpoint }>
type Neighbor = Readonly<{ candidate: StoredCandidate; run: Run }>
type Seek = "=" | "<" | ">"
type KeyColumns = readonly [string, string, string, string]

const CANDIDATES = '"agent_root_history_eligible_candidates"'
const RUNS = '"agent_root_history_session_runs"'
const CANDIDATE_KEY = ["terminalWitnessXid8", "turnId", "terminalEventId", "terminalWitnessEventId"] as const
const OLDEST_KEY = ["oldestXid8", "oldestTurnId", "oldestTerminalEventId", "oldestWitnessEventId"] as const
const NEWEST_KEY = ["newestXid8", "newestTurnId", "newestTerminalEventId", "newestWitnessEventId"] as const
const SAVEPOINT = "root_task_history_eligible_insert"

function conflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history eligible candidate or Session run could not be verified.")
}
export function isEligibleHistoryIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value
    && !value.includes("\0") && Buffer.byteLength(value, "utf8") <= 256
}
function validCandidateId(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n
}
function compare(left: RootTaskHistoryEligibleCursor, right: RootTaskHistoryEligibleCursor): number {
  const xid8 = BigInt(left.xid8), other = BigInt(right.xid8)
  if (xid8 !== other) return xid8 < other ? -1 : 1
  for (const key of ["turnId", "terminalEventId", "witnessEventId"] as const) {
    const order = Buffer.compare(Buffer.from(left[key], "utf8"), Buffer.from(right[key], "utf8"))
    if (order !== 0) return order
  }
  return 0
}

const scopeWhere = (alias: string) => `${alias}."userId" = $1 AND ${alias}."semanticsVersion" = $2 AND ${alias}."sourceGeneration" = $3::bigint AND ${alias}."scopeKey" = $4`
const scopeValues = (candidate: Candidate) => [candidate.userId, candidate.semanticsVersion, candidate.sourceGeneration, candidate.scopeKey]
const keyValues = (key: RootTaskHistoryEligibleCursor) => [key.xid8, key.turnId, key.terminalEventId, key.witnessEventId]
const columns = (alias: string, key: readonly string[]) => key.map((name, index) => `${alias}."${name}"${index === 0 ? "" : ' COLLATE "C"'}`)
const params = (first: number) => [`$${first}::xid8`, ...[first + 1, first + 2, first + 3].map(index => `$${index}::text COLLATE "C"`)]
const inScope = (row: Row, candidate: Candidate) => row.userId === candidate.userId
  && row.semanticsVersion === candidate.semanticsVersion && row.sourceGeneration === candidate.sourceGeneration
  && row.scopeKey === candidate.scopeKey

function endpoint(row: Row, [xidKey, turnKey, eventKey, witnessKey]: KeyColumns, idKey: string): Endpoint {
  const xid8 = row[xidKey], turnId = row[turnKey], terminalEventId = row[eventKey]
  const witnessEventId = row[witnessKey], candidateId = row[idKey], sourceGeneration = row.sourceGeneration
  if (!isRootTaskHistoryEligibleSourceGeneration(sourceGeneration) || typeof xid8 !== "string"
    || parseRootTaskHistoryChronologyXid8(xid8) === undefined || !isEligibleHistoryIdentifier(turnId)
    || !isEligibleHistoryIdentifier(terminalEventId) || !isEligibleHistoryIdentifier(witnessEventId) || !validCandidateId(candidateId)) throw conflict()
  return { sourceGeneration, xid8, turnId, terminalEventId, witnessEventId, candidateId }
}

async function seekCandidate(client: Queryable, target: Candidate, relation: Seek): Promise<StoredCandidate | undefined> {
  const key = columns("candidate", CANDIDATE_KEY)
  const direction = relation === "<" ? "DESC" : "ASC"
  const result = await client.query<Row>(`SELECT candidate."candidateId"::text AS "candidateId", candidate."userId",
      candidate."semanticsVersion", candidate."sourceGeneration"::text AS "sourceGeneration", candidate."scopeKey",
      candidate."sessionId", candidate."rootTaskId", candidate."turnId",
      candidate."terminalEventId", candidate."terminalWitnessEventId", candidate."terminalWitnessXid8"::text AS "terminalWitnessXid8"
    FROM ${CANDIDATES} AS candidate WHERE ${scopeWhere("candidate")}
      AND (${key.join(", ")}) ${relation} (${params(5).join(", ")})
    ORDER BY ${key.map(column => `${column} ${direction}`).join(", ")} LIMIT ${relation === "=" ? 2 : 1}`,
  [...scopeValues(target), ...keyValues(target)])
  if (result.rows.length > 1) throw conflict()
  const row = result.rows[0]
  if (!row) return undefined
  const order = endpoint(row, CANDIDATE_KEY, "candidateId")
  if (!inScope(row, target) || !isEligibleHistoryIdentifier(row.sessionId) || !isEligibleHistoryIdentifier(row.rootTaskId)
    || Math.sign(compare(order, target)) !== { "=": 0, "<": -1, ">": 1 }[relation]) throw conflict()
  return { ...order, userId: target.userId, sourceGeneration: target.sourceGeneration,
    scopeKey: target.scopeKey, semanticsVersion: target.semanticsVersion,
    sessionId: row.sessionId, rootTaskId: row.rootTaskId }
}

function endpointMatches(kind: "oldest" | "newest", key: readonly string[]): string {
  // Bind the primary key before comparing the endpoint's scope and tuple.
  return `EXISTS (
    SELECT 1 FROM (
      SELECT "userId", "semanticsVersion", "sourceGeneration", "scopeKey", "sessionId",
        "terminalWitnessXid8", "turnId", "terminalEventId", "terminalWitnessEventId"
      FROM ${CANDIDATES}
      WHERE "candidateId" = run."${kind}CandidateId"
      LIMIT 1
    ) AS endpoint
    WHERE endpoint."userId" = run."userId" AND endpoint."semanticsVersion" = run."semanticsVersion"
      AND endpoint."sourceGeneration" = run."sourceGeneration"
      AND endpoint."scopeKey" = run."scopeKey" AND endpoint."sessionId" = run."sessionId"
      AND (${columns("endpoint", CANDIDATE_KEY).join(", ")}) = (${columns("run", key).join(", ")})
  )`
}
const NEWEST_ORDER = columns("run", NEWEST_KEY)
const CONTAINING_RUN = `WITH nearest AS MATERIALIZED (
    SELECT run.* FROM ${RUNS} AS run WHERE ${scopeWhere("run")} AND run."sessionId" = $5
      AND (${NEWEST_ORDER.join(", ")}) >= (${params(6).join(", ")})
    ORDER BY ${NEWEST_ORDER.map(column => `${column} ASC`).join(", ")} LIMIT 2 FOR UPDATE
  )
  SELECT run."userId", run."semanticsVersion", run."sourceGeneration"::text AS "sourceGeneration",
    run."scopeKey", run."sessionId", run."isCertified",
    run."oldestXid8"::text AS "oldestXid8", run."oldestTurnId", run."oldestTerminalEventId", run."oldestWitnessEventId",
    run."newestXid8"::text AS "newestXid8", run."newestTurnId", run."newestTerminalEventId", run."newestWitnessEventId",
    run."oldestCandidateId"::text AS "oldestCandidateId", run."newestCandidateId"::text AS "newestCandidateId",
    ${endpointMatches("oldest", OLDEST_KEY)} AS "oldestMatches", ${endpointMatches("newest", NEWEST_KEY)} AS "newestMatches"
  FROM nearest AS run ORDER BY ${NEWEST_ORDER.map(column => `${column} ASC`).join(", ")}`

async function containingRun(client: Queryable, candidate: Candidate): Promise<Run | undefined> {
  const result = await client.query<Row>(CONTAINING_RUN, [...scopeValues(candidate), candidate.sessionId, ...keyValues(candidate)])
  if (result.rows.length > 2) throw conflict()
  const row = result.rows[0]
  if (!row) return undefined
  const oldest = endpoint(row, OLDEST_KEY, "oldestCandidateId"), newest = endpoint(row, NEWEST_KEY, "newestCandidateId")
  if (!inScope(row, candidate) || row.sessionId !== candidate.sessionId || row.oldestMatches !== true || row.newestMatches !== true
    || compare(oldest, newest) > 0 || compare(newest, candidate) < 0) throw conflict()
  const next = result.rows[1]
  if (next && compare(endpoint(next, OLDEST_KEY, "oldestCandidateId"), newest) <= 0) throw conflict()
  if (compare(oldest, candidate) > 0) return undefined
  if (row.isCertified !== false) throw conflict()
  return { sessionId: candidate.sessionId, sourceGeneration: candidate.sourceGeneration, oldest, newest }
}
async function withRun(client: Queryable, candidate: StoredCandidate | undefined): Promise<Neighbor | undefined> {
  if (!candidate) return undefined
  const run = await containingRun(client, candidate)
  if (!run || (compare(candidate, run.oldest) === 0 && candidate.candidateId !== run.oldest.candidateId)
    || (compare(candidate, run.newest) === 0 && candidate.candidateId !== run.newest.candidateId)) throw conflict()
  return { candidate, run }
}
function sameRun(left: Run, right: Run): boolean {
  return left.sessionId === right.sessionId && left.sourceGeneration === right.sourceGeneration
    && left.oldest.candidateId === right.oldest.candidateId
    && left.newest.candidateId === right.newest.candidateId
}
function assertAdjacent(older: Neighbor | undefined, newer: Neighbor | undefined): void {
  if (older && newer && older.candidate.sessionId === newer.candidate.sessionId) {
    if (!sameRun(older.run, newer.run)) throw conflict()
  } else if ((older && older.candidate.candidateId !== older.run.newest.candidateId)
    || (newer && newer.candidate.candidateId !== newer.run.oldest.candidateId)) throw conflict()
}

async function insertCandidate(client: Queryable, candidate: Candidate): Promise<Endpoint> {
  const result = await client.query<{ candidateId: string }>(`INSERT INTO ${CANDIDATES}
    ("userId", "semanticsVersion", "sourceGeneration", "scopeKey", "sessionId", "rootTaskId", "terminalWitnessXid8", "turnId", "terminalEventId", "terminalWitnessEventId")
    VALUES ($1, $2, $3::bigint, $4, $5, $6, $7::xid8, $8, $9, $10) RETURNING "candidateId"::text AS "candidateId"`,
  [...scopeValues(candidate), candidate.sessionId, candidate.rootTaskId, ...keyValues(candidate)])
  const id = result.rows[0]?.candidateId
  if (result.rowCount !== 1 || result.rows.length !== 1 || !validCandidateId(id)) throw conflict()
  return { ...candidate, candidateId: id }
}

const RUN_ENDPOINT_COLUMNS = [...OLDEST_KEY, ...NEWEST_KEY, "oldestCandidateId", "newestCandidateId"].map(name => `"${name}"`).join(", ")
const RUN_ENDPOINT_PARAMS = [...params(6), ...params(10), "$14::bigint", "$15::bigint"].join(", ")
async function writeRun(client: Queryable, scope: Candidate, run: Run, previous?: Run): Promise<void> {
  const values = [...scopeValues(scope), run.sessionId, ...keyValues(run.oldest), ...keyValues(run.newest),
    run.oldest.candidateId, run.newest.candidateId]
  const result = previous
    ? await client.query(`UPDATE ${RUNS} AS run SET (${RUN_ENDPOINT_COLUMNS}) = (${RUN_ENDPOINT_PARAMS})
      WHERE ${scopeWhere("run")} AND run."sessionId" = $5 AND run."isCertified" = FALSE
        AND (${columns("run", OLDEST_KEY).join(", ")}) = (${params(16).join(", ")})
        AND run."oldestCandidateId" = $20::bigint AND run."newestCandidateId" = $21::bigint`,
    [...values, ...keyValues(previous.oldest), previous.oldest.candidateId, previous.newest.candidateId])
    : await client.query(`INSERT INTO ${RUNS}
      ("userId", "semanticsVersion", "sourceGeneration", "scopeKey", "sessionId", ${RUN_ENDPOINT_COLUMNS}, "isCertified")
      VALUES ($1, $2, $3::bigint, $4, $5, ${RUN_ENDPOINT_PARAMS}, FALSE)`, values)
  if (result.rowCount !== 1) throw conflict()
}

async function updateRuns(client: Queryable, candidate: Candidate, endpoint: Endpoint,
  older: Neighbor | undefined, newer: Neighbor | undefined): Promise<void> {
  const { sessionId } = candidate
  const olderRun = older?.run.sessionId === sessionId ? older.run : undefined
  const newerRun = newer?.run.sessionId === sessionId ? newer.run : undefined
  if (olderRun && newerRun) return

  const adjacent = olderRun ?? newerRun
  if (adjacent) {
    await writeRun(client, candidate, { sessionId, sourceGeneration: candidate.sourceGeneration,
      oldest: olderRun?.oldest ?? endpoint, newest: newerRun?.newest ?? endpoint }, adjacent)
    return
  }
  if (older && newer && sameRun(older.run, newer.run)) {
    await writeRun(client, candidate, { ...older.run, newest: older.candidate }, older.run)
    await writeRun(client, candidate, { ...newer.run, oldest: newer.candidate })
  }
  await writeRun(client, candidate, { sessionId, sourceGeneration: candidate.sourceGeneration, oldest: endpoint, newest: endpoint })
}

/** Maintains the neighboring runs for a candidate already proved under the caller's owner chronology lock. */
export async function insertRootTaskHistoryEligibleRunCandidate(client: Queryable, candidate: Candidate): Promise<"inserted" | "exact"> {
  if (!isRootTaskHistoryEligibleSourceGeneration(candidate.sourceGeneration)) throw conflict()
  const exact = await seekCandidate(client, candidate, "=")
  const older = await withRun(client, await seekCandidate(client, candidate, "<"))
  const newer = await withRun(client, await seekCandidate(client, candidate, ">"))
  if (exact) {
    if (exact.sessionId !== candidate.sessionId || exact.rootTaskId !== candidate.rootTaskId) throw conflict()
    const existing = await withRun(client, exact)
    assertAdjacent(older, existing)
    assertAdjacent(existing, newer)
    return "exact"
  }

  assertAdjacent(older, newer)
  const inside = older?.run.sessionId === candidate.sessionId && newer?.run.sessionId === candidate.sessionId
  if (!inside && await containingRun(client, candidate)) throw conflict()
  if (!older && !newer) {
    const stale = await client.query(`SELECT 1 FROM ${RUNS} AS run WHERE ${scopeWhere("run")} LIMIT 1`, scopeValues(candidate))
    if (stale.rows.length) throw conflict()
  }

  await client.query(`SAVEPOINT ${SAVEPOINT}`)
  try {
    const inserted = await insertCandidate(client, candidate)
    await updateRuns(client, candidate, inserted, older, newer)
    await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
    return "inserted"
  } catch (error: unknown) {
    await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`)
    await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
    throw error
  }
}
