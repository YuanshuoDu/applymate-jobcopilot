import { Buffer } from "node:buffer"
import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { assertRootTaskHistoryChronologyTransaction, type RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import { isEligibleHistoryIdentifier } from "./root-task-history-eligible-run-insert.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type Scope = Readonly<{ userId: string; semanticsVersion: number }>
export type RootTaskHistoryEligibleCoverageTurnKey = Readonly<{ createdAt: string; turnId: string }>
export type RootTaskHistoryEligibleCoverageProgress = Readonly<{
  phase: "session_scan" | "raw_scan_exhausted"
  lastExhaustedSessionId: string | null
  activeSession: Readonly<{ sessionId: string; lastTurnKey: RootTaskHistoryEligibleCoverageTurnKey | null }> | null
}>
export type RootTaskHistoryEligibleCoverageCheckpoint = Scope & RootTaskHistoryEligibleCoverageProgress & Readonly<{
  sourceGeneration: string; revision: string
}>
type AdvanceInput = Scope & Readonly<{
  sourceGeneration: string; expected: RootTaskHistoryEligibleCoverageCheckpoint | null
  next: RootTaskHistoryEligibleCoverageProgress
}>
type Generation = Readonly<{ status: "exact"; generation: string }>

const MAX_INT8 = 9223372036854775807n
const SAVEPOINT = "root_history_eligible_coverage_checkpoint"
const SELECT_CHECKPOINT = `SELECT "userId", "semanticsVersion", "sourceGeneration"::text AS "sourceGeneration",
  "revision"::text AS "revision", "phase", "lastExhaustedSessionId", "activeSessionId",
  to_char("activeTurnCreatedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "activeTurnCreatedAt", "activeTurnId"
  FROM "agent_root_history_eligible_coverage_checkpoints" WHERE "userId"=$1 AND "semanticsVersion"=$2`

function conflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history coverage checkpoint could not be verified.")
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
function int8(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= MAX_INT8
}
function timestamp(value: unknown): value is string {
  if (typeof value !== "string" || !/^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/.test(value)) return false
  const date = new Date(value)
  return Number.isFinite(date.getTime()) && date.toISOString() === value
}
function scope(input: Scope): Scope {
  if (!exactKeys(input, ["userId", "semanticsVersion"]) || !identifier(input.userId)
    || input.semanticsVersion !== OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION) throw conflict()
  return { userId: input.userId, semanticsVersion: input.semanticsVersion }
}
function turnKey(value: unknown): RootTaskHistoryEligibleCoverageTurnKey | null {
  if (value === null) return null
  if (!exactKeys(value, ["createdAt", "turnId"]) || !timestamp(value.createdAt) || !identifier(value.turnId)) throw conflict()
  return { createdAt: value.createdAt, turnId: value.turnId }
}
function progress(value: unknown): RootTaskHistoryEligibleCoverageProgress {
  if (!exactKeys(value, ["phase", "lastExhaustedSessionId", "activeSession"])
    || (value.phase !== "session_scan" && value.phase !== "raw_scan_exhausted")
    || (value.lastExhaustedSessionId !== null && !identifier(value.lastExhaustedSessionId))) throw conflict()
  let activeSession: RootTaskHistoryEligibleCoverageProgress["activeSession"] = null
  if (value.activeSession !== null) {
    if (!exactKeys(value.activeSession, ["sessionId", "lastTurnKey"]) || !identifier(value.activeSession.sessionId)) throw conflict()
    activeSession = { sessionId: value.activeSession.sessionId, lastTurnKey: turnKey(value.activeSession.lastTurnKey) }
  }
  if ((value.phase === "raw_scan_exhausted" && activeSession !== null)
    || (activeSession && value.lastExhaustedSessionId !== null
      && Buffer.compare(Buffer.from(activeSession.sessionId), Buffer.from(value.lastExhaustedSessionId)) <= 0)) throw conflict()
  return { phase: value.phase, lastExhaustedSessionId: value.lastExhaustedSessionId, activeSession }
}
function checkpoint(value: unknown, expectedScope: Scope): RootTaskHistoryEligibleCoverageCheckpoint {
  if (!exactKeys(value, ["userId", "semanticsVersion", "sourceGeneration", "revision", "phase", "lastExhaustedSessionId", "activeSession"])
    || value.userId !== expectedScope.userId || value.semanticsVersion !== expectedScope.semanticsVersion
    || !int8(value.sourceGeneration) || !int8(value.revision)) throw conflict()
  return { ...expectedScope, sourceGeneration: value.sourceGeneration, revision: value.revision, ...progress({
    phase: value.phase, lastExhaustedSessionId: value.lastExhaustedSessionId, activeSession: value.activeSession,
  }) }
}
function sameProgress(left: RootTaskHistoryEligibleCoverageProgress, right: RootTaskHistoryEligibleCoverageProgress): boolean {
  return left.phase === right.phase && left.lastExhaustedSessionId === right.lastExhaustedSessionId
    && left.activeSession?.sessionId === right.activeSession?.sessionId
    && left.activeSession?.lastTurnKey?.createdAt === right.activeSession?.lastTurnKey?.createdAt
    && left.activeSession?.lastTurnKey?.turnId === right.activeSession?.lastTurnKey?.turnId
    && (left.activeSession === null) === (right.activeSession === null)
    && (left.activeSession?.lastTurnKey === null || left.activeSession?.lastTurnKey === undefined)
      === (right.activeSession?.lastTurnKey === null || right.activeSession?.lastTurnKey === undefined)
}
function initial(value: RootTaskHistoryEligibleCoverageProgress): boolean {
  return value.phase === "session_scan" && value.lastExhaustedSessionId === null && value.activeSession === null
}
function turnOrder(left: RootTaskHistoryEligibleCoverageTurnKey, right: RootTaskHistoryEligibleCoverageTurnKey): number {
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1
  return Buffer.compare(Buffer.from(left.turnId), Buffer.from(right.turnId))
}
function advances(current: RootTaskHistoryEligibleCoverageCheckpoint, next: RootTaskHistoryEligibleCoverageProgress): boolean {
  if (current.phase !== "session_scan") return false
  if (next.phase === "raw_scan_exhausted") return current.activeSession === null
    && next.lastExhaustedSessionId === current.lastExhaustedSessionId
  if (current.activeSession === null) {
    const last = current.lastExhaustedSessionId, nextLast = next.lastExhaustedSessionId
    if (next.activeSession === null) return nextLast !== null && (last === null || Buffer.compare(Buffer.from(nextLast), Buffer.from(last)) > 0)
    return nextLast === last && (last === null || Buffer.compare(Buffer.from(next.activeSession.sessionId), Buffer.from(last)) > 0)
  }
  if (next.activeSession === null) return next.lastExhaustedSessionId === current.activeSession.sessionId
  if (next.lastExhaustedSessionId !== current.lastExhaustedSessionId) return false
  if (next.activeSession.sessionId !== current.activeSession.sessionId || next.activeSession.lastTurnKey === null) return false
  return current.activeSession.lastTurnKey === null || turnOrder(current.activeSession.lastTurnKey, next.activeSession.lastTurnKey) < 0
}
function rowProgress(row: Row): RootTaskHistoryEligibleCoverageProgress {
  const activeSessionId = row.activeSessionId, createdAt = row.activeTurnCreatedAt, turnId = row.activeTurnId
  if ((createdAt === null) !== (turnId === null) || (activeSessionId === null && createdAt !== null)) throw conflict()
  return progress({ phase: row.phase, lastExhaustedSessionId: row.lastExhaustedSessionId,
    activeSession: activeSessionId === null ? null : { sessionId: activeSessionId,
      lastTurnKey: createdAt === null ? null : { createdAt, turnId } } })
}
async function generationForUpdate(client: Queryable, owner: Scope): Promise<Generation> {
  const result = await client.query<Row>(`SELECT "userId", "semanticsVersion", "generation"::text AS "generation"
    FROM "agent_root_history_eligible_source_generations" WHERE "userId"=$1 AND "semanticsVersion"=$2 FOR SHARE`,
  [owner.userId, owner.semanticsVersion])
  if (result.rowCount !== result.rows.length || result.rows.length !== 1) throw conflict()
  const row = result.rows[0]
  if (row?.userId !== owner.userId || row.semanticsVersion !== owner.semanticsVersion || !int8(row.generation)) throw conflict()
  return { status: "exact", generation: row.generation }
}
async function stored(client: Queryable, owner: Scope, generation: string | undefined, lock: "FOR SHARE" | "FOR UPDATE"): Promise<RootTaskHistoryEligibleCoverageCheckpoint | null> {
  const result = await client.query<Row>(`${SELECT_CHECKPOINT} ${lock}`, [owner.userId, owner.semanticsVersion])
  if (result.rowCount !== result.rows.length || result.rows.length > 1) throw conflict()
  const row = result.rows[0]
  if (!row) return null
  const parsed = checkpoint({ userId: row.userId, semanticsVersion: row.semanticsVersion, sourceGeneration: row.sourceGeneration,
    revision: row.revision, ...rowProgress(row) }, owner)
  if (generation !== undefined && parsed.sourceGeneration !== generation) throw conflict()
  return parsed
}

/** Reads only private checkpoint metadata through the caller's exact owner transaction. */
export async function readRootTaskHistoryEligibleCoverageCheckpoint(client: Queryable, ownerInput: Scope,
  lock: RootTaskHistoryChronologyLock) {
  const owner = scope(ownerInput)
  await assertRootTaskHistoryChronologyTransaction(client, owner.userId, lock)
  const { generation } = await generationForUpdate(client, owner)
  const current = await stored(client, owner, generation, "FOR SHARE")
  return current ? { status: "exact" as const, checkpoint: current } : { status: "absent" as const, sourceGeneration: generation }
}

/** Starts from the database generation, resetting stale progress without accepting caller cursors. */
export async function beginOrResumeRootTaskHistoryEligibleCoverageCheckpoint(client: Queryable, ownerInput: Scope,
  lock: RootTaskHistoryChronologyLock) {
  const owner = scope(ownerInput)
  await assertRootTaskHistoryChronologyTransaction(client, owner.userId, lock)
  const { generation } = await generationForUpdate(client, owner)
  const current = await stored(client, owner, undefined, "FOR UPDATE")
  if (!current) return compareAndSetRootTaskHistoryEligibleCoverageCheckpoint(client,
    { ...owner, sourceGeneration: generation, expected: null,
      next: { phase: "session_scan", lastExhaustedSessionId: null, activeSession: null } }, lock)
  if (current.sourceGeneration === generation) return { status: "exact" as const, replayed: true, checkpoint: current }
  if (BigInt(current.sourceGeneration) > BigInt(generation) || BigInt(current.revision) >= MAX_INT8) throw conflict()
  await client.query(`SAVEPOINT root_history_eligible_coverage_restart`)
  try {
    const active = current.activeSession
    const updated = await client.query(`UPDATE "agent_root_history_eligible_coverage_checkpoints" SET "sourceGeneration"=$1::bigint,
      "revision"="revision"+1,"phase"='session_scan',"lastExhaustedSessionId"=NULL,"activeSessionId"=NULL,
      "activeTurnCreatedAt"=NULL,"activeTurnId"=NULL WHERE "userId"=$2 AND "semanticsVersion"=$3
        AND "sourceGeneration"=$4::bigint AND "revision"=$5::bigint AND "phase"=$6
        AND "lastExhaustedSessionId" IS NOT DISTINCT FROM $7 AND "activeSessionId" IS NOT DISTINCT FROM $8
        AND "activeTurnCreatedAt" IS NOT DISTINCT FROM $9::timestamp(3) AND "activeTurnId" IS NOT DISTINCT FROM $10
        AND "revision" < $11::bigint RETURNING "userId"`,
    [generation, owner.userId, owner.semanticsVersion, current.sourceGeneration, current.revision, current.phase,
      current.lastExhaustedSessionId, active?.sessionId ?? null, active?.lastTurnKey?.createdAt ?? null,
      active?.lastTurnKey?.turnId ?? null, MAX_INT8.toString()])
    if (updated.rowCount !== 1 || updated.rows.length !== 1 || (await generationForUpdate(client, owner)).generation !== generation) throw conflict()
    const restarted = await stored(client, owner, generation, "FOR SHARE")
    if (!restarted || restarted.revision !== (BigInt(current.revision) + 1n).toString()
      || restarted.phase !== "session_scan" || restarted.lastExhaustedSessionId !== null || restarted.activeSession !== null) throw conflict()
    await client.query(`RELEASE SAVEPOINT root_history_eligible_coverage_restart`)
    return { status: "exact" as const, replayed: false, checkpoint: restarted }
  } catch (error: unknown) {
    await client.query(`ROLLBACK TO SAVEPOINT root_history_eligible_coverage_restart`)
    await client.query(`RELEASE SAVEPOINT root_history_eligible_coverage_restart`)
    throw error
  }
}

/** Dormant storage-only CAS; page completion must be verified by the later trusted coordinator. */
export async function compareAndSetRootTaskHistoryEligibleCoverageCheckpoint(client: Queryable, input: AdvanceInput,
  lock: RootTaskHistoryChronologyLock) {
  const owner = scope({ userId: input.userId, semanticsVersion: input.semanticsVersion })
  if (!exactKeys(input, ["userId", "semanticsVersion", "sourceGeneration", "expected", "next"]) || !int8(input.sourceGeneration)) throw conflict()
  const next = progress(input.next)
  const expected = input.expected === null ? null : checkpoint(input.expected, owner)
  if (expected && expected.sourceGeneration !== input.sourceGeneration) throw conflict()
  await assertRootTaskHistoryChronologyTransaction(client, owner.userId, lock)
  await client.query(`SAVEPOINT ${SAVEPOINT}`)
  try {
    const { generation } = await generationForUpdate(client, owner)
    if (generation !== input.sourceGeneration) throw conflict()
    const current = await stored(client, owner, generation, "FOR UPDATE")
    if (current && sameProgress(current, next)) {
      await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
      return { status: "exact" as const, replayed: true, checkpoint: current }
    }
    if (expected === null) {
      if (current || !initial(next)) throw conflict()
      const active = next.activeSession
      const inserted = await client.query(`INSERT INTO "agent_root_history_eligible_coverage_checkpoints"
        ("userId","semanticsVersion","sourceGeneration","revision","phase","lastExhaustedSessionId","activeSessionId","activeTurnCreatedAt","activeTurnId")
        VALUES ($1,$2,$3::bigint,1,$4,$5,$6,$7::timestamp(3),$8) RETURNING "userId"`,
      [owner.userId, owner.semanticsVersion, generation, next.phase, next.lastExhaustedSessionId, active?.sessionId ?? null,
        active?.lastTurnKey?.createdAt ?? null, active?.lastTurnKey?.turnId ?? null])
      if (inserted.rowCount !== 1 || inserted.rows.length !== 1) throw conflict()
    } else {
      if (!current || !sameProgress(current, expected) || current.revision !== expected.revision || !advances(current, next)
        || BigInt(current.revision) >= MAX_INT8) throw conflict()
      const active = next.activeSession
      const oldActive = current.activeSession
      const updated = await client.query(`UPDATE "agent_root_history_eligible_coverage_checkpoints" SET "phase"=$1,
        "lastExhaustedSessionId"=$2,"activeSessionId"=$3,"activeTurnCreatedAt"=$4::timestamp(3),"activeTurnId"=$5,
        "revision"="revision"+1 WHERE "userId"=$6 AND "semanticsVersion"=$7 AND "sourceGeneration"=$8::bigint
          AND "phase"=$9 AND "revision"=$10::bigint AND "lastExhaustedSessionId" IS NOT DISTINCT FROM $11
          AND "activeSessionId" IS NOT DISTINCT FROM $12 AND "activeTurnCreatedAt" IS NOT DISTINCT FROM $13::timestamp(3)
          AND "activeTurnId" IS NOT DISTINCT FROM $14 AND "revision" < $15::bigint RETURNING "userId"`,
      [next.phase, next.lastExhaustedSessionId, active?.sessionId ?? null, active?.lastTurnKey?.createdAt ?? null,
        active?.lastTurnKey?.turnId ?? null, owner.userId, owner.semanticsVersion, generation, current.phase, current.revision,
        current.lastExhaustedSessionId, oldActive?.sessionId ?? null, oldActive?.lastTurnKey?.createdAt ?? null,
        oldActive?.lastTurnKey?.turnId ?? null, MAX_INT8.toString()])
      if (updated.rowCount !== 1 || updated.rows.length !== 1) throw conflict()
    }
    if ((await generationForUpdate(client, owner)).generation !== generation) throw conflict()
    const saved = await stored(client, owner, generation, "FOR SHARE")
    const expectedRevision = expected === null ? "1" : (BigInt(expected.revision) + 1n).toString()
    if (!saved || saved.revision !== expectedRevision || !sameProgress(saved, next)) throw conflict()
    await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
    return { status: "exact" as const, replayed: false, checkpoint: saved }
  } catch (error: unknown) {
    await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`)
    await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
    throw error
  }
}
