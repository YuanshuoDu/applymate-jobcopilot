import { Buffer } from "node:buffer"
import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION, isRootTaskHistoryCoverageSemanticsVersion } from "./root-task-history-origin.js"
import {
  assertRootTaskHistoryChronologyTransaction, parseRootTaskHistoryChronologyXid8, type RootTaskHistoryChronologyLock,
} from "./root-task-history-chronology-witness.js"
import { isEligibleHistoryIdentifier } from "./root-task-history-eligible-run-insert.js"
import { isRootTaskHistoryEligibleSourceGeneration } from "./root-task-history-eligible-directory-generation.js"

type Queryable = Pick<pg.PoolClient, "query">
type Scope = Readonly<{ userId: string; semanticsVersion: number }>
type ScopeValues = [userId: string, semanticsVersion: number]
type ExactGeneration = Readonly<{ status: "exact"; generation: string }>
type GenerationRead = Readonly<{ status: "absent" }> | ExactGeneration
type Row = Record<string, unknown>

const MAX_GENERATION = 9223372036854775807n

function conflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history source generation could not be verified.")
}
function scopeValues(scope: Scope): ScopeValues {
  const userId = scope?.userId, semanticsVersion = scope?.semanticsVersion
  if (!isEligibleHistoryIdentifier(userId) || Buffer.from(userId, "utf8").toString("utf8") !== userId
    || !isRootTaskHistoryCoverageSemanticsVersion(semanticsVersion)) throw conflict()
  return [userId, semanticsVersion]
}
function exactGeneration(row: Row, [userId, semanticsVersion]: ScopeValues): ExactGeneration {
  const generation = row.generation
  if (row.userId !== userId || row.semanticsVersion !== semanticsVersion
    || !isRootTaskHistoryEligibleSourceGeneration(generation)
    || (semanticsVersion === EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
      && (!Number.isInteger(row.consentVersion) || typeof row.consentVersion !== "number" || row.consentVersion < 0))) throw conflict()
  return { status: "exact", generation }
}

/** Reads the current-semantics generation through the client's existing snapshot. */
export async function readRootTaskHistoryEligibleSourceGeneration(client: Queryable, scope: Scope): Promise<GenerationRead> {
  return readGeneration(client, scope, false)
}

/** Locks only an existing owner generation row after the branded chronology fence. */
export async function readRootTaskHistoryEligibleSourceGenerationForUpdate(client: Queryable, scope: Scope,
  lock: RootTaskHistoryChronologyLock): Promise<GenerationRead> {
  const values = scopeValues(scope)
  const ownerId = values[0], semanticsVersion = values[1]
  const lockOwnerId = lock?.userId, lockXid8 = lock?.xid8
  if (!lock || lockOwnerId !== ownerId || parseRootTaskHistoryChronologyXid8(lockXid8) === undefined) throw conflict()
  const snapshot = Object.freeze({ userId: ownerId, semanticsVersion })
  await assertRootTaskHistoryChronologyTransaction(client, ownerId, lock)
  if (lock.userId !== lockOwnerId || lock.xid8 !== lockXid8) throw conflict()
  return readGeneration(client, snapshot, true)
}

async function readGeneration(client: Queryable, scope: Scope, forUpdate: boolean): Promise<GenerationRead> {
  const values = scopeValues(scope)
  const consentColumn = values[1] === EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION ? ', "consentVersion"' : ""
  const result = await client.query<Row>(`SELECT "userId", "semanticsVersion", "generation"::text AS "generation"${consentColumn}
    FROM "agent_root_history_eligible_source_generations" WHERE "userId" = $1 AND "semanticsVersion" = $2${forUpdate ? " FOR UPDATE" : ""}`, values)
  if (result.rowCount !== result.rows.length || result.rows.length > 1) throw conflict()
  const row = result.rows[0]
  return row ? exactGeneration(row, values) : { status: "absent" }
}

/** Runs after owner chronology admission and before the caller locks any Session, Turn or Root rows. */
export async function bumpRootTaskHistoryEligibleSourceGeneration(client: Queryable, scope: Scope,
  lock: RootTaskHistoryChronologyLock): Promise<ExactGeneration> {
  const values = scopeValues(scope)
  await assertRootTaskHistoryChronologyTransaction(client, values[0], lock)
  if (values[1] === EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION) {
    const updated = await client.query<Row>(`UPDATE "agent_root_history_eligible_source_generations" AS existing
      SET "generation" = existing."generation" + 1::bigint
      WHERE existing."userId" = $1 AND existing."semanticsVersion" = $2 AND existing."generation" > 0
        AND existing."generation" < ${MAX_GENERATION}::bigint AND existing."consentVersion" IS NOT NULL
        AND existing."consentVersion" >= 0
      RETURNING existing."userId", existing."semanticsVersion", existing."generation"::text AS "generation",
        existing."consentVersion"`, values)
    if (updated.rowCount !== 1 || updated.rows.length !== 1 || !updated.rows[0]) throw conflict()
    return exactGeneration(updated.rows[0], values)
  }
  const result = await client.query<Row>(`INSERT INTO "agent_root_history_eligible_source_generations" AS existing
      ("userId", "semanticsVersion", "generation") VALUES ($1, $2, 1::bigint)
    ON CONFLICT ("userId", "semanticsVersion") DO UPDATE SET "generation" = existing."generation" + 1::bigint
    WHERE existing."generation" > 0 AND existing."generation" < ${MAX_GENERATION}::bigint
    RETURNING "userId", "semanticsVersion", "generation"::text AS "generation"`, values)
  if (result.rowCount !== 1 || result.rows.length !== 1 || !result.rows[0]) throw conflict()
  return exactGeneration(result.rows[0], values)
}
