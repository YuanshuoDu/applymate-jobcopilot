import { Buffer } from "node:buffer"
import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { acquireRootTaskHistoryChronologyLock, type RootTaskHistoryChronologyLock,
  type RootTaskHistoryChronologyOwner } from "./root-task-history-chronology-witness.js"
import { readRootTaskHistoryEligibleSourceGenerationForUpdate } from "./root-task-history-eligible-generation.js"
import { isEligibleHistoryIdentifier } from "./root-task-history-eligible-run-insert.js"
import {
  EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION, EXPLICIT_OBJECTIVE_TURN_FILTER_VALUES,
  rootTaskHistoryExplicitObjectiveTurnPredicate, type RootTaskHistoryCoverageSemanticsVersion,
} from "./root-task-history-origin.js"

type Queryable = Pick<pg.PoolClient, "query">
type OwnerLock = Readonly<{ userId: string; lock: RootTaskHistoryChronologyLock }>
type Identity = RootTaskHistoryChronologyOwner
type Row = Record<string, unknown>
const MAX_PAGE_TURNS = 100
const MAX_GENERATION = 9223372036854775807n
const IDS = ["userId", "sessionId", "turnId", "rootTaskId"] as const
const EXPLICIT_REKEY_PAGE = `SELECT DISTINCT turn."userId"
  FROM jsonb_to_recordset($1::jsonb) AS page("userId" text, "sessionId" text, "turnId" text, "rootTaskId" text)
  JOIN "agent_turns" AS turn ON turn."userId"=page."userId" AND turn."sessionId"=page."sessionId"
    AND turn."id"=page."turnId" AND turn."rootTaskId"=page."rootTaskId"
  JOIN "agent_sessions" AS session ON session."id"=turn."sessionId" AND session."userId"=turn."userId"
  JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId" AND root."rootTaskId"=root."id"
    AND root."sessionId"=turn."sessionId" AND root."turnId"=turn."id"
  WHERE root."parentTaskId" IS NULL AND root."role"='orchestrator' AND root."taskType"='root'
    AND turn."status" IN ('completed', 'failed', 'interrupted') AND root."status"=turn."status"
    AND session."status" NOT IN ('aborted', 'archived')
    AND ${rootTaskHistoryExplicitObjectiveTurnPredicate("$2", "$3")}`

function conflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history rekey fence could not be verified.")
}

function capturePage(page: readonly Identity[]): Identity[] {
  if (page.length > MAX_PAGE_TURNS) throw conflict()
  return page.map(({ userId, sessionId, turnId, rootTaskId }) => {
    const identity = { userId, sessionId, turnId, rootTaskId }
    if (IDS.some(key => !isEligibleHistoryIdentifier(identity[key])
      || Buffer.from(identity[key], "utf8").toString("utf8") !== identity[key])) throw conflict()
    return identity
  })
}

async function explicitOwners(client: Queryable, page: readonly Identity[], owners: readonly string[]): Promise<Set<string>> {
  const result = await client.query<Row>(EXPLICIT_REKEY_PAGE, [JSON.stringify(page), ...EXPLICIT_OBJECTIVE_TURN_FILTER_VALUES])
  if (result.rowCount !== result.rows.length || result.rows.length > owners.length) throw conflict()
  const matching = new Set<string>()
  for (const { userId } of result.rows) {
    if (typeof userId !== "string" || !owners.includes(userId) || matching.has(userId)) throw conflict()
    matching.add(userId)
  }
  return matching
}

async function invalidateExisting(client: Queryable, { userId, lock }: OwnerLock,
  semanticsVersion: RootTaskHistoryCoverageSemanticsVersion): Promise<void> {
  const generation = await readRootTaskHistoryEligibleSourceGenerationForUpdate(client, { userId, semanticsVersion }, lock)
  if (generation.status === "absent") return
  const expected = BigInt(generation.generation) + 1n
  if (expected > MAX_GENERATION) throw conflict()
  const result = await client.query<Row>(`UPDATE "agent_root_history_eligible_source_generations"
    SET "generation"="generation"+1::bigint
    WHERE "userId"=$1 AND "semanticsVersion"=$2 AND "generation"=$3::bigint AND "generation"<$4::bigint
    RETURNING "userId","semanticsVersion","generation"::text AS "generation"`,
  [userId, semanticsVersion, generation.generation, MAX_GENERATION.toString()])
  const row = result.rows[0]
  if (result.rowCount !== 1 || result.rows.length !== 1 || row?.userId !== userId
    || row.semanticsVersion !== semanticsVersion || row.generation !== expected.toString()) throw conflict()
}

/** Fences the exact projection page under its bytewise owner and ascending coverage locks. */
export async function invalidateRootTaskHistoryEligibleRekeyFence(client: Queryable, pageInput: readonly Identity[]): Promise<void> {
  const page = capturePage(pageInput)
  if (!page.length) return
  const owners = [...new Set(page.map(({ userId }) => userId))]
    .sort((left, right) => Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")))
  const locks: OwnerLock[] = []
  for (const userId of owners) locks.push({ userId, lock: await acquireRootTaskHistoryChronologyLock(client, userId) })
  const explicit = await explicitOwners(client, page, owners)
  for (const owner of locks) {
    await invalidateExisting(client, owner, OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION)
    if (explicit.has(owner.userId)) await invalidateExisting(client, owner, EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION)
  }
}
