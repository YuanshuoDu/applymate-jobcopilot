import { Buffer } from "node:buffer"
import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import {
  assertRootTaskHistoryChronologyTransaction, type RootTaskHistoryChronologyLock,
} from "./root-task-history-chronology-witness.js"
import { isEligibleHistoryIdentifier } from "./root-task-history-eligible-run-insert.js"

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
    || semanticsVersion !== OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION) throw conflict()
  return [userId, semanticsVersion]
}
function exactGeneration(row: Row, [userId, semanticsVersion]: ScopeValues): ExactGeneration {
  const generation = row.generation
  if (row.userId !== userId || row.semanticsVersion !== semanticsVersion
    || typeof generation !== "string" || !/^[1-9][0-9]{0,18}$/.test(generation)
    || BigInt(generation) > MAX_GENERATION) throw conflict()
  return { status: "exact", generation }
}

/** Reads the current-semantics generation through the client's existing snapshot. */
export async function readRootTaskHistoryEligibleSourceGeneration(client: Queryable, scope: Scope): Promise<GenerationRead> {
  const values = scopeValues(scope)
  const result = await client.query<Row>(`SELECT "userId", "semanticsVersion", "generation"::text AS "generation"
    FROM "agent_root_history_eligible_source_generations" WHERE "userId" = $1 AND "semanticsVersion" = $2`, values)
  if (result.rowCount !== result.rows.length || result.rows.length > 1) throw conflict()
  const row = result.rows[0]
  return row ? exactGeneration(row, values) : { status: "absent" }
}

/** Runs after owner chronology admission and before the caller locks any Session, Turn or Root rows. */
export async function bumpRootTaskHistoryEligibleSourceGeneration(client: Queryable, scope: Scope,
  lock: RootTaskHistoryChronologyLock): Promise<ExactGeneration> {
  const values = scopeValues(scope)
  await assertRootTaskHistoryChronologyTransaction(client, values[0], lock)
  const result = await client.query<Row>(`INSERT INTO "agent_root_history_eligible_source_generations" AS existing
      ("userId", "semanticsVersion", "generation") VALUES ($1, $2, 1::bigint)
    ON CONFLICT ("userId", "semanticsVersion") DO UPDATE SET "generation" = existing."generation" + 1::bigint
    WHERE existing."generation" > 0 AND existing."generation" < ${MAX_GENERATION}::bigint
    RETURNING "userId", "semanticsVersion", "generation"::text AS "generation"`, values)
  if (result.rowCount !== 1 || result.rows.length !== 1 || !result.rows[0]) throw conflict()
  return exactGeneration(result.rows[0], values)
}
