import { Buffer } from "node:buffer"
import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "@jobcopilot/shared"
import { isValidRootObjectiveHistoryTerminalReceipt } from "./objective-history-projection.js"
import {
  EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION, EXPLICIT_OBJECTIVE_TURN_FILTER_VALUES,
  isRootTaskHistoryCoverageSemanticsVersion, rootTaskHistoryExplicitObjectiveTurnPredicate,
} from "./root-task-history-origin.js"
import { lockRootTerminalChronologyLocator, sealRootTerminalChronologyLocator } from "./root-task-history-chronology-locator.js"
import { assertRootTaskHistoryChronologyTransaction, readVerifiedRootTerminalChronologyReceipt,
  type RootTaskHistoryChronologyLock, type RootTerminalChronologyScope } from "./root-task-history-chronology-witness.js"

const MAX_PAGE_SIZE = 64
const MAX_IDENTIFIER_BYTES = 256
const SAVEPOINT = "root_terminal_chronology_locator_page"
const EXPLICIT_OBJECTIVE_FILTER = `AND ${rootTaskHistoryExplicitObjectiveTurnPredicate("$6", "$7")}
    `
type Queryable = Pick<pg.PoolClient, "query">
export type RootTaskHistoryChronologyBackfillScope = Readonly<{ userId: string; sessionId: string }>
type TurnKey = Readonly<{ createdAt: string; turnId: string }>
export type RootTaskHistoryChronologyBackfillCursor = TurnKey & RootTaskHistoryChronologyBackfillScope
export type RootTaskHistoryChronologyBackfillPageInput = RootTaskHistoryChronologyBackfillScope & Readonly<{
  limit: number; after?: RootTaskHistoryChronologyBackfillCursor
}>
export type RootTaskHistoryChronologyBackfillTurn = TurnKey & Readonly<{ status: string; rootTaskId: string | null; hasLocator: boolean }>
export type RootTaskHistoryChronologyBackfillTurnPage = Readonly<{
  rows: readonly RootTaskHistoryChronologyBackfillTurn[]; nextCursor: RootTaskHistoryChronologyBackfillCursor | null
}>
type SessionScope = RootTaskHistoryChronologyBackfillScope
type Cursor = RootTaskHistoryChronologyBackfillCursor
type Input = RootTaskHistoryChronologyBackfillPageInput
type RawTurn = RootTaskHistoryChronologyBackfillTurn
type Classification = "written" | "exact" | "legacyAbsent" | "ineligible"
type PageResult = Readonly<{ scanned: number; nextCursor: Cursor | null }> & Readonly<Record<Classification, number>>

function conflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root terminal chronology backfill could not be verified.")
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_IDENTIFIER_BYTES && value.trim() === value
    && !value.includes("\0") && Buffer.byteLength(value, "utf8") <= MAX_IDENTIFIER_BYTES
}

function validKey(key: TurnKey | undefined): boolean {
  if (!key || !identifier(key.turnId) || typeof key.createdAt !== "string"
    || !/^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/.test(key.createdAt)) return false
  const date = new Date(key.createdAt)
  return Number.isFinite(date.getTime()) && date.toISOString() === key.createdAt
}

function advanced(previous: TurnKey | undefined, row: TurnKey): boolean {
  return previous === undefined || row.createdAt > previous.createdAt || (row.createdAt === previous.createdAt
    && Buffer.compare(Buffer.from(row.turnId), Buffer.from(previous.turnId)) > 0)
}

export function assertRootTaskHistoryChronologyBackfillPageInput(input: Input): void {
  if (!identifier(input.userId) || !identifier(input.sessionId) || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > MAX_PAGE_SIZE
    || (input.after !== undefined && (!validKey(input.after) || input.after.userId !== input.userId || input.after.sessionId !== input.sessionId))) throw conflict()
}

/** Locks the exact owned Session and raw immutable Turn keyset shared by both private backfills. */
export async function readOwnedRootTaskHistoryChronologyTurnPage(client: Queryable, input: Input,
  semanticsVersion: number = OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION): Promise<RootTaskHistoryChronologyBackfillTurnPage> {
  if (!isRootTaskHistoryCoverageSemanticsVersion(semanticsVersion)) throw conflict()
  assertRootTaskHistoryChronologyBackfillPageInput(input)
  const { userId, sessionId, after, limit } = input
  const explicit = semanticsVersion === EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
  const session = await client.query<{ id: string }>(`SELECT "id" FROM "agent_sessions"
    WHERE "id" = $1 AND "userId" = $2 AND "status" NOT IN ('aborted', 'archived') FOR UPDATE`, [sessionId, userId])
  if (session.rows.length !== 1 || session.rows[0]?.id !== sessionId) throw conflict()
  const page = await client.query<RawTurn>(`SELECT turn."id" AS "turnId", turn."status", turn."rootTaskId",
      to_char(turn."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
      num_nonnulls(turn."terminalEventId", turn."terminalWitnessEventId", turn."terminalWitnessXid8") > 0 AS "hasLocator"
    FROM "agent_turns" AS turn WHERE turn."sessionId" = $1 AND turn."userId" = $2
      AND ($3::timestamp IS NULL OR (turn."createdAt", turn."id" COLLATE "C") > ($3::timestamp, $4::text COLLATE "C"))
    ${explicit ? EXPLICIT_OBJECTIVE_FILTER : ""}ORDER BY turn."createdAt" ASC, turn."id" COLLATE "C" ASC LIMIT $5 FOR UPDATE OF turn`,
  [sessionId, userId, after?.createdAt ?? null, after?.turnId ?? null, limit, ...(explicit ? EXPLICIT_OBJECTIVE_TURN_FILTER_VALUES : [])])
  if (!Array.isArray(page.rows) || page.rows.length > limit) throw conflict()
  let tail: TurnKey | undefined = after
  const seen = new Set(after ? [after.turnId] : [])
  for (const row of page.rows) {
    if (!validKey(row) || !advanced(tail, row) || seen.has(row.turnId) || typeof row.hasLocator !== "boolean") throw conflict()
    tail = { turnId: row.turnId, createdAt: row.createdAt }
    seen.add(row.turnId)
  }
  const nextCursor = page.rows.length === limit && tail ? { ...tail, userId, sessionId } : null
  return { rows: page.rows, nextCursor }
}

function ineligible(row: RawTurn, result: "legacyAbsent" | "ineligible"): Classification {
  if (row.hasLocator) throw conflict()
  return result
}

async function classifyTurn(client: Queryable, input: SessionScope, row: RawTurn): Promise<Classification> {
  const { status, turnId, rootTaskId } = row
  if ((status !== "completed" && status !== "failed" && status !== "interrupted") || !identifier(rootTaskId)) {
    return ineligible(row, "ineligible")
  }
  const scope = { userId: input.userId, sessionId: input.sessionId, turnId, rootTaskId, status } satisfies RootTerminalChronologyScope
  if (!await lockRootTerminalChronologyLocator(client, scope)) return ineligible(row, "ineligible")

  const events = await client.query<{ id: string; type: string }>(`SELECT "id", "type" FROM "agent_events"
    WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3
      AND "type" IN ('turn.completed', 'turn.failed', 'turn.interrupted')
    ORDER BY "sequence" DESC LIMIT 2`, [scope.sessionId, turnId, rootTaskId])
  if (!events.rows.length) return ineligible(row, "ineligible")
  const terminal = events.rows[0]
  if (events.rows.length !== 1 || !terminal || terminal.type !== `turn.${status}`
    || !await isValidRootObjectiveHistoryTerminalReceipt(client, scope, terminal.id)) throw conflict()
  const receipt = await readVerifiedRootTerminalChronologyReceipt(client, scope, terminal.id)
  if (!receipt) return ineligible(row, "legacyAbsent")
  const sealed = await sealRootTerminalChronologyLocator(client, receipt, true)
  if (sealed === "conflict") throw conflict()
  return sealed
}

/** Processes one raw page inside the supplied chronology-locked tenant transaction. */
export async function backfillRootTerminalChronologyLocatorPage(client: Queryable, input: Input,
  lock: RootTaskHistoryChronologyLock): Promise<PageResult> {
  const { userId } = input
  assertRootTaskHistoryChronologyBackfillPageInput(input)
  await assertRootTaskHistoryChronologyTransaction(client, userId, lock)
  await client.query(`SAVEPOINT ${SAVEPOINT}`)
  try {
    const page = await readOwnedRootTaskHistoryChronologyTurnPage(client, input)
    const counts = { written: 0, exact: 0, legacyAbsent: 0, ineligible: 0 }
    for (const row of page.rows) {
      const result = await classifyTurn(client, input, row)
      counts[result]++
    }
    await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
    return { scanned: page.rows.length, nextCursor: page.nextCursor, ...counts }
  } catch (error: unknown) {
    await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`)
    await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
    throw error
  }
}
