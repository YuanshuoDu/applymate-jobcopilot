import { Buffer } from "node:buffer"
import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { assertRootTaskHistoryChronologyTransaction, type RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import { readRootTaskHistoryEligibleCoverageCheckpoint } from "./root-task-history-eligible-coverage-checkpoint.js"
import { readRootTaskHistoryEligibleSourceGeneration } from "./root-task-history-eligible-generation.js"
import { isEligibleHistoryIdentifier } from "./root-task-history-eligible-run-insert.js"
import {
  parseRootTaskHistoryEligibleVerifierProgress, rootTaskHistoryEligibleVerifierProgressAdvances,
  rootTaskHistoryEligibleVerifierProgressColumns, rootTaskHistoryEligibleVerifierProgressFromColumns,
  sameRootTaskHistoryEligibleVerifierProgress, type RootTaskHistoryEligibleVerifierProgress,
} from "./root-task-history-eligible-verifier-cursor.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type Scope = Readonly<{ userId: string; semanticsVersion: number }>
export type RootTaskHistoryEligibleVerifierCheckpoint = Scope & RootTaskHistoryEligibleVerifierProgress & Readonly<{
  sourceGeneration: string; producerRevision: string; revision: string
}>
type Boundary = Readonly<{ sourceGeneration: string; producerRevision: string }>
type Authority = Readonly<{ status: "ready"; boundary: Boundary }> | Readonly<{ status: "unavailable" }>

const MAX_INT8 = 9223372036854775807n
const SAVEPOINT = "root_history_eligible_verifier_checkpoint"
const COLUMNS = `"phase", "rawLastSessionId", "rawActiveSessionId",
  to_char("rawActiveTurnCreatedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "rawActiveTurnCreatedAt", "rawActiveTurnId",
  "candidateScopeKey", "candidateXid8"::text AS "candidateXid8", "candidateTurnId", "candidateTerminalEventId",
  "candidateWitnessEventId", "runScopeKey", "runSessionId", "runNewestXid8"::text AS "runNewestXid8",
  "runNewestTurnId", "runNewestTerminalEventId", "runNewestWitnessEventId"`
const SELECT_ROW = `SELECT "userId", "semanticsVersion", "sourceGeneration"::text AS "sourceGeneration",
  "producerRevision"::text AS "producerRevision", "revision"::text AS "revision", ${COLUMNS}
  FROM "agent_root_history_eligible_verifier_checkpoints" WHERE "userId"=$1 AND "semanticsVersion"=$2`
const CANDIDATE_ORDER = `SELECT (($1::varchar(64) COLLATE "C") < ($6::varchar(64) COLLATE "C") OR
  (($1::varchar(64) COLLATE "C") = ($6::varchar(64) COLLATE "C") AND
    ROW($2::xid8,$3::text COLLATE "C",$4::text COLLATE "C",$5::text COLLATE "C") >
      ROW($7::xid8,$8::text COLLATE "C",$9::text COLLATE "C",$10::text COLLATE "C"))) AS "advances"`
const RUN_ORDER = `SELECT ROW($1::varchar(64) COLLATE "C",$2::text,$3::xid8,$4::text COLLATE "C",$5::text COLLATE "C",$6::text COLLATE "C") <
  ROW($7::varchar(64) COLLATE "C",$8::text,$9::xid8,$10::text COLLATE "C",$11::text COLLATE "C",$12::text COLLATE "C") AS "advances"`
const STATE_NAMES = ["phase", "rawLastSessionId", "rawActiveSessionId", "rawActiveTurnCreatedAt", "rawActiveTurnId",
  "candidateScopeKey", "candidateXid8", "candidateTurnId", "candidateTerminalEventId", "candidateWitnessEventId",
  "runScopeKey", "runSessionId", "runNewestXid8", "runNewestTurnId", "runNewestTerminalEventId", "runNewestWitnessEventId"]

function conflict(): TurnEngineError { return new TurnEngineError("persistence_conflict", "Root task history verifier checkpoint could not be verified.") }
function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  try { const own = value && typeof value === "object" && !Array.isArray(value) ? Reflect.ownKeys(value) : []
    return own.length === keys.length && keys.every(key => own.includes(key)) } catch { return false }
}
function int8(value: unknown): value is string {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,18}$/.test(value)) return false
  try { return BigInt(value) <= MAX_INT8 } catch { return false }
}
function owner(input: Scope): Scope {
  if (!exact(input, ["userId", "semanticsVersion"]) || !isEligibleHistoryIdentifier(input.userId)
    || Buffer.from(input.userId, "utf8").toString("utf8") !== input.userId
    || input.semanticsVersion !== OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION) throw conflict()
  return { userId: input.userId, semanticsVersion: input.semanticsVersion }
}
function initial(): RootTaskHistoryEligibleVerifierProgress {
  return { phase: "raw_to_candidate", rawCursor: null, candidateCursor: null, runCursor: null }
}
function checkpoint(value: unknown, expected: Scope): RootTaskHistoryEligibleVerifierCheckpoint {
  const keys = ["userId", "semanticsVersion", "sourceGeneration", "producerRevision", "revision", "phase", "rawCursor", "candidateCursor", "runCursor"]
  if (!exact(value, keys) || value.userId !== expected.userId || value.semanticsVersion !== expected.semanticsVersion
    || !int8(value.sourceGeneration) || !int8(value.producerRevision) || !int8(value.revision)) throw conflict()
  return { ...expected, sourceGeneration: value.sourceGeneration, producerRevision: value.producerRevision,
    revision: value.revision, ...parseRootTaskHistoryEligibleVerifierProgress({ phase: value.phase,
      rawCursor: value.rawCursor, candidateCursor: value.candidateCursor, runCursor: value.runCursor }) }
}
function sameCheckpoint(a: RootTaskHistoryEligibleVerifierCheckpoint, b: RootTaskHistoryEligibleVerifierCheckpoint): boolean {
  return a.userId === b.userId && a.semanticsVersion === b.semanticsVersion && a.sourceGeneration === b.sourceGeneration
    && a.producerRevision === b.producerRevision && a.revision === b.revision && sameRootTaskHistoryEligibleVerifierProgress(a, b)
}
async function authority(client: Queryable, scope: Scope, lock: RootTaskHistoryChronologyLock): Promise<Authority> {
  await assertRootTaskHistoryChronologyTransaction(client, scope.userId, lock)
  const generation = await readRootTaskHistoryEligibleSourceGeneration(client, scope)
  if (generation.status !== "exact") return { status: "unavailable" }
  const coverage = await readRootTaskHistoryEligibleCoverageCheckpoint(client, scope, lock)
  if (coverage.status !== "exact" || coverage.checkpoint.phase !== "raw_scan_exhausted") return { status: "unavailable" }
  if (!int8(coverage.checkpoint.sourceGeneration) || !int8(coverage.checkpoint.revision)
    || coverage.checkpoint.sourceGeneration !== generation.generation) throw conflict()
  return { status: "ready", boundary: { sourceGeneration: coverage.checkpoint.sourceGeneration,
    producerRevision: coverage.checkpoint.revision } }
}
function rowCheckpoint(row: Row, scope: Scope): RootTaskHistoryEligibleVerifierCheckpoint {
  const keys = ["userId", "semanticsVersion", "sourceGeneration", "producerRevision", "revision", ...STATE_NAMES]
  if (!exact(row, keys) || row.userId !== scope.userId || row.semanticsVersion !== scope.semanticsVersion
    || !int8(row.sourceGeneration) || !int8(row.producerRevision) || !int8(row.revision)) throw conflict()
  return { ...scope, sourceGeneration: row.sourceGeneration, producerRevision: row.producerRevision,
    revision: row.revision, ...rootTaskHistoryEligibleVerifierProgressFromColumns(row) }
}
async function stored(client: Queryable, scope: Scope, lockMode: "FOR SHARE" | "FOR UPDATE"): Promise<RootTaskHistoryEligibleVerifierCheckpoint | null> {
  const result = await client.query<Row>(`${SELECT_ROW} ${lockMode}`, [scope.userId, scope.semanticsVersion])
  if (result.rowCount !== result.rows.length || result.rows.length > 1) throw conflict()
  return result.rows[0] ? rowCheckpoint(result.rows[0], scope) : null
}
function progressWhere(start: number): string {
  return STATE_NAMES.map((name, i) => `"${name}" IS NOT DISTINCT FROM $${start + i}${name.endsWith("CreatedAt") ? "::timestamp(3)" : ["candidateXid8", "runNewestXid8"].includes(name) ? "::xid8" : ""}`).join(" AND ")
}
function assignments(start: number): string {
  return STATE_NAMES.map((name, i) => `"${name}"=$${start + i}${name.endsWith("CreatedAt") ? "::timestamp(3)" : ["candidateXid8", "runNewestXid8"].includes(name) ? "::xid8" : ""}`).join(",")
}
function columns(progress: RootTaskHistoryEligibleVerifierProgress): unknown[] {
  return rootTaskHistoryEligibleVerifierProgressColumns(progress)
}
async function assertCursorOrder(client: Queryable, current: RootTaskHistoryEligibleVerifierProgress,
  next: RootTaskHistoryEligibleVerifierProgress): Promise<void> {
  const c = current.candidateCursor, nextC = next.candidateCursor
  const r = current.runCursor, nextR = next.runCursor
  const sql = current.phase === "candidate_to_source" && c && nextC ? CANDIDATE_ORDER
    : current.phase === "run_integrity" && r && nextR ? RUN_ORDER : null
  if (!sql) return
  const left = c && nextC && sql === CANDIDATE_ORDER
    ? [c.scopeKey, c.xid8, c.turnId, c.terminalEventId, c.witnessEventId]
    : r && nextR ? [r.scopeKey, r.sessionId, r.newestXid8, r.newestTurnId, r.newestTerminalEventId, r.newestWitnessEventId] : []
  const right = c && nextC && sql === CANDIDATE_ORDER
    ? [nextC.scopeKey, nextC.xid8, nextC.turnId, nextC.terminalEventId, nextC.witnessEventId]
    : r && nextR ? [nextR.scopeKey, nextR.sessionId, nextR.newestXid8, nextR.newestTurnId, nextR.newestTerminalEventId, nextR.newestWitnessEventId] : []
  const result = await client.query<Row>(sql, [...left, ...right])
  if (result.rowCount !== 1 || result.rows.length !== 1 || result.rows[0]?.advances !== true) throw conflict()
}
async function readyBoundary(client: Queryable, scope: Scope, lock: RootTaskHistoryChronologyLock): Promise<Boundary | null> {
  const result = await authority(client, scope, lock)
  return result.status === "ready" ? result.boundary : null
}
function matchesBoundary(current: RootTaskHistoryEligibleVerifierCheckpoint, boundary: Boundary): boolean {
  return current.sourceGeneration === boundary.sourceGeneration && current.producerRevision === boundary.producerRevision
}

/** Reads only a private verifier checkpoint from the caller's exact owner transaction. */
export async function readRootTaskHistoryEligibleVerifierCheckpoint(client: Queryable, ownerInput: Scope,
  lock: RootTaskHistoryChronologyLock) {
  const scope = owner(ownerInput), boundary = await readyBoundary(client, scope, lock)
  if (!boundary) return { status: "unavailable" as const }
  const current = await stored(client, scope, "FOR SHARE")
  if (!current) return { status: "absent" as const, ...boundary }
  if (!matchesBoundary(current, boundary)) throw conflict()
  return { status: "exact" as const, checkpoint: current }
}

/** Initializes only from the current exhausted C7 proof; a generation restart never accepts a cursor. */
export async function beginOrResumeRootTaskHistoryEligibleVerifierCheckpoint(client: Queryable,
  ownerInput: Scope, lock: RootTaskHistoryChronologyLock) {
  const scope = owner(ownerInput)
  await assertRootTaskHistoryChronologyTransaction(client, scope.userId, lock)
  const boundary = await readyBoundary(client, scope, lock)
  if (!boundary) return { status: "unavailable" as const }
  const current = await stored(client, scope, "FOR UPDATE")
  if (!current) return insertInitial(client, scope, boundary, lock)
  if (current.sourceGeneration === boundary.sourceGeneration) {
    if (current.producerRevision !== boundary.producerRevision) throw conflict()
    return { status: "exact" as const, replayed: true, checkpoint: current }
  }
  if (BigInt(current.sourceGeneration) > BigInt(boundary.sourceGeneration) || BigInt(current.revision) >= MAX_INT8) throw conflict()
  return restart(client, scope, current, boundary, lock)
}

async function insertInitial(client: Queryable, scope: Scope, boundary: Boundary, lock: RootTaskHistoryChronologyLock) {
  await client.query(`SAVEPOINT ${SAVEPOINT}`)
  try {
    const values = [scope.userId, scope.semanticsVersion, boundary.sourceGeneration, boundary.producerRevision,
      ...columns(initial())]
    const result = await client.query(`INSERT INTO "agent_root_history_eligible_verifier_checkpoints"
      ("userId","semanticsVersion","sourceGeneration","producerRevision","revision",${STATE_NAMES.map(n => `"${n}"`).join(",")})
      VALUES ($1,$2,$3::bigint,$4::bigint,1,${STATE_NAMES.map((_, i) => `$${i + 5}${["rawActiveTurnCreatedAt"].includes(STATE_NAMES[i]!) ? "::timestamp(3)" : ["candidateXid8", "runNewestXid8"].includes(STATE_NAMES[i]!) ? "::xid8" : ""}`).join(",")}) RETURNING 1`, values)
    if (result.rowCount !== 1 || result.rows.length !== 1) throw conflict()
    await assertBoundaryStillCurrent(client, scope, boundary, lock)
    const created = await stored(client, scope, "FOR SHARE")
    if (!created || !matchesBoundary(created, boundary) || created.revision !== "1" || !sameRootTaskHistoryEligibleVerifierProgress(created, initial())) throw conflict()
    await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
    return { status: "exact" as const, replayed: false, checkpoint: created }
  } catch (error: unknown) { await rollback(client); throw error }
}
async function restart(client: Queryable, scope: Scope, old: RootTaskHistoryEligibleVerifierCheckpoint,
  boundary: Boundary, lock: RootTaskHistoryChronologyLock) {
  await client.query(`SAVEPOINT ${SAVEPOINT}`)
  try {
    const next = initial()
    const result = await client.query(`UPDATE "agent_root_history_eligible_verifier_checkpoints" SET
      "sourceGeneration"=$1::bigint,"producerRevision"=$2::bigint,"revision"="revision"+1,${assignments(3)}
      WHERE "userId"=$19 AND "semanticsVersion"=$20 AND "sourceGeneration"=$21::bigint AND "producerRevision"=$22::bigint
        AND "revision"=$23::bigint AND ${progressWhere(24)} AND "revision"<$40::bigint RETURNING 1`,
    [boundary.sourceGeneration, boundary.producerRevision, ...columns(next), scope.userId, scope.semanticsVersion,
      old.sourceGeneration, old.producerRevision, old.revision, ...columns(old), MAX_INT8.toString()])
    if (result.rowCount !== 1 || result.rows.length !== 1) throw conflict()
    await assertBoundaryStillCurrent(client, scope, boundary, lock)
    const restarted = await stored(client, scope, "FOR SHARE")
    if (!restarted || restarted.sourceGeneration !== boundary.sourceGeneration || restarted.producerRevision !== boundary.producerRevision
      || restarted.revision !== (BigInt(old.revision) + 1n).toString() || !sameRootTaskHistoryEligibleVerifierProgress(restarted, next)) throw conflict()
    await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
    return { status: "exact" as const, replayed: false, checkpoint: restarted }
  } catch (error: unknown) { await rollback(client); throw error }
}
async function assertBoundaryStillCurrent(client: Queryable, scope: Scope, expected: Boundary, lock: RootTaskHistoryChronologyLock) {
  const actual = await readyBoundary(client, scope, lock)
  if (!actual || actual.sourceGeneration !== expected.sourceGeneration || actual.producerRevision !== expected.producerRevision) throw conflict()
}
async function rollback(client: Queryable): Promise<void> {
  await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`)
  await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
}

/** Advances one verifier page only from its exact immutable expected checkpoint and current producer boundary. */
export async function compareAndSetRootTaskHistoryEligibleVerifierCheckpoint(client: Queryable, ownerInput: Scope,
  expectedInput: RootTaskHistoryEligibleVerifierCheckpoint, nextInput: RootTaskHistoryEligibleVerifierProgress,
  lock: RootTaskHistoryChronologyLock) {
  const scope = owner(ownerInput), expected = checkpoint(expectedInput, scope), next = parseRootTaskHistoryEligibleVerifierProgress(nextInput)
  await assertRootTaskHistoryChronologyTransaction(client, scope.userId, lock)
  const boundary = await readyBoundary(client, scope, lock)
  if (!boundary || !matchesBoundary(expected, boundary)) throw conflict()
  await client.query(`SAVEPOINT ${SAVEPOINT}`)
  try {
    const current = await stored(client, scope, "FOR UPDATE")
    if (!current) throw conflict()
    if (sameRootTaskHistoryEligibleVerifierProgress(current, next)
      && rootTaskHistoryEligibleVerifierProgressAdvances(expected, next)
      && current.revision === (BigInt(expected.revision) + 1n).toString()
      && matchesBoundary(current, boundary)) {
      await assertCursorOrder(client, expected, next)
      await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
      return { status: "exact" as const, replayed: true, checkpoint: current }
    }
    if (!sameCheckpoint(current, expected) || !rootTaskHistoryEligibleVerifierProgressAdvances(current, next)
      || BigInt(current.revision) >= MAX_INT8) throw conflict()
    await assertCursorOrder(client, current, next)
    const result = await client.query(`UPDATE "agent_root_history_eligible_verifier_checkpoints" SET ${assignments(6)},
      "revision"="revision"+1 WHERE "userId"=$1 AND "semanticsVersion"=$2 AND "sourceGeneration"=$3::bigint
        AND "producerRevision"=$4::bigint AND "revision"=$5::bigint AND ${progressWhere(22)}
        AND "revision"<$38::bigint RETURNING 1`, [scope.userId, scope.semanticsVersion,
      expected.sourceGeneration, expected.producerRevision, expected.revision, ...columns(next), ...columns(expected), MAX_INT8.toString()])
    if (result.rowCount !== 1 || result.rows.length !== 1) throw conflict()
    await assertBoundaryStillCurrent(client, scope, boundary, lock)
    const saved = await stored(client, scope, "FOR SHARE")
    if (!saved || saved.sourceGeneration !== boundary.sourceGeneration || saved.producerRevision !== boundary.producerRevision
      || saved.revision !== (BigInt(expected.revision) + 1n).toString() || !sameRootTaskHistoryEligibleVerifierProgress(saved, next)) throw conflict()
    await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
    return { status: "exact" as const, replayed: false, checkpoint: saved }
  } catch (error: unknown) { await rollback(client); throw error }
}
