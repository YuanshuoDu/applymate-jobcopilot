import { Buffer } from "node:buffer"
import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { assertRootTaskHistoryChronologyTransaction, type RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import { readRootTaskHistoryEligibleSourceGeneration } from "./root-task-history-eligible-generation.js"
import { isEligibleHistoryIdentifier } from "./root-task-history-eligible-run-insert.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type Scope = Readonly<{ userId: string; semanticsVersion: number }>
export type RootTaskHistoryEligibleSessionCursor = Scope & Readonly<{ generation: string; sessionId: string }>
type Input = Scope & Readonly<{ after?: RootTaskHistoryEligibleSessionCursor }>
export type RootTaskHistoryEligibleSessionPage = Readonly<{
  sessions: readonly string[]; generation: string; nextCursor: RootTaskHistoryEligibleSessionCursor | null; done: boolean
}>

export const ROOT_TASK_HISTORY_ELIGIBLE_SESSION_PAGE_SIZE = 64
const MAX_GENERATION = 9223372036854775807n
const FIRST_PAGE_SQL = `SELECT session."id", session."userId", session."status" FROM "agent_sessions" AS session
  WHERE session."userId" = $1 AND session."status" NOT IN ('aborted', 'archived')
  ORDER BY session."id" COLLATE "C" ASC LIMIT ${ROOT_TASK_HISTORY_ELIGIBLE_SESSION_PAGE_SIZE}`
const NEXT_PAGE_SQL = `SELECT session."id", session."userId", session."status" FROM "agent_sessions" AS session
  WHERE session."userId" = $1 AND session."status" NOT IN ('aborted', 'archived')
    AND session."id" COLLATE "C" > $2::text COLLATE "C"
  ORDER BY session."id" COLLATE "C" ASC LIMIT ${ROOT_TASK_HISTORY_ELIGIBLE_SESSION_PAGE_SIZE}`

function conflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history Session page could not be verified.")
}
function identifier(value: unknown): value is string {
  return isEligibleHistoryIdentifier(value) && Buffer.from(value, "utf8").toString("utf8") === value
}
function generationValue(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= MAX_GENERATION
}
function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false
    const ownKeys = Reflect.ownKeys(value)
    return ownKeys.length === keys.length && keys.every(key => ownKeys.includes(key))
  } catch { return false }
}
function validInput(input: Input): Scope {
  try {
    const hasAfter = Reflect.ownKeys(input).includes("after")
    if (!exactKeys(input, hasAfter ? ["userId", "semanticsVersion", "after"] : ["userId", "semanticsVersion"])
      || !identifier(input.userId) || input.semanticsVersion !== OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION) throw conflict()
    if (input.after !== undefined && (!exactKeys(input.after, ["userId", "semanticsVersion", "generation", "sessionId"])
      || input.after.userId !== input.userId || input.after.semanticsVersion !== input.semanticsVersion
      || !generationValue(input.after.generation) || !identifier(input.after.sessionId))) throw conflict()
    return { userId: input.userId, semanticsVersion: input.semanticsVersion }
  } catch (error: unknown) {
    if (error instanceof TurnEngineError) throw error
    throw conflict()
  }
}
function cCompare(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"))
}
async function exactGeneration(client: Queryable, scope: Scope): Promise<string> {
  const result = await readRootTaskHistoryEligibleSourceGeneration(client, scope)
  if (!result || typeof result !== "object" || Array.isArray(result)
    || result.status !== "exact" || !generationValue(result.generation)) throw conflict()
  return result.generation
}
function readSessions(rows: unknown, rowCount: unknown, userId: string, after?: string): string[] {
  if (!Array.isArray(rows) || rows.length > ROOT_TASK_HISTORY_ELIGIBLE_SESSION_PAGE_SIZE || rowCount !== rows.length) throw conflict()
  const sessions: string[] = []
  let previous = after
  for (const candidate of rows) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) throw conflict()
    const row = candidate as Row, id = row.id, status = row.status
    if (row.userId !== userId || !identifier(id) || typeof status !== "string" || !status.trim()
      || status.includes("\0") || status === "aborted" || status === "archived"
      || (previous !== undefined && cCompare(id, previous) <= 0)) throw conflict()
    sessions.push(id)
    previous = id
  }
  return sessions
}

/** Reads one current-generation owner Session page through the caller's chronology-locked client. */
export async function readRootTaskHistoryEligibleSessionPage(client: Queryable, input: Input,
  lock: RootTaskHistoryChronologyLock): Promise<RootTaskHistoryEligibleSessionPage> {
  const scope = validInput(input)
  await assertRootTaskHistoryChronologyTransaction(client, scope.userId, lock)
  const generation = await exactGeneration(client, scope)
  if (input.after && input.after.generation !== generation) throw conflict()
  const query = input.after ? NEXT_PAGE_SQL : FIRST_PAGE_SQL
  const values = input.after ? [scope.userId, input.after.sessionId] : [scope.userId]
  const result = await client.query<Row>(query, values)
  const sessions = readSessions(result.rows, result.rowCount, scope.userId, input.after?.sessionId)
  if (await exactGeneration(client, scope) !== generation) throw conflict()
  const done = sessions.length < ROOT_TASK_HISTORY_ELIGIBLE_SESSION_PAGE_SIZE
  const lastSessionId = sessions.at(-1)
  const nextCursor = done || !lastSessionId ? null : { ...scope, generation, sessionId: lastSessionId }
  return { sessions, generation, nextCursor, done }
}
