import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { assertRootTaskHistoryChronologyTransaction, type RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { isRootTaskHistoryCoverageSemanticsVersion } from "./root-task-history-origin.js"
import {
  assertRootTaskHistoryChronologyBackfillPageInput, readOwnedRootTaskHistoryChronologyTurnPage,
  type RootTaskHistoryChronologyBackfillCursor, type RootTaskHistoryChronologyBackfillScope,
} from "./root-task-history-chronology-locator-backfill.js"
import { insertRootTaskHistoryEligibleCandidate } from "./root-task-history-eligible-window-insert.js"
import { readRootTaskHistoryEligibleSourceGeneration } from "./root-task-history-eligible-generation.js"
import { isRootTaskHistoryEligibleSourceGeneration } from "./root-task-history-eligible-directory-generation.js"

type Queryable = Pick<pg.PoolClient, "query">
type Input = RootTaskHistoryChronologyBackfillScope & Readonly<{
  limit: number; sourceGeneration: string; after?: RootTaskHistoryChronologyBackfillCursor
}>
type PageResult = Readonly<{
  scanned: number; inserted: number; exact: number; ineligible: number
  nextCursor: RootTaskHistoryChronologyBackfillCursor | null
}>
const SAVEPOINT = "root_task_history_eligible_window_backfill_page"

function conflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history candidate page could not be verified.")
}
function terminalStatus(value: string): boolean {
  return value === "completed" || value === "failed" || value === "interrupted"
}
async function assertGeneration(client: Queryable, input: Input, semanticsVersion: number): Promise<void> {
  const found = await readRootTaskHistoryEligibleSourceGeneration(client,
    { userId: input.userId, semanticsVersion })
  if (!isRootTaskHistoryEligibleSourceGeneration(input.sourceGeneration) || found.status !== "exact"
    || found.generation !== input.sourceGeneration) throw conflict()
}

/** Indexes one raw immutable Turn page; the caller owns the transaction and chronology lock. */
export async function backfillRootTaskHistoryEligibleWindowPage(client: Queryable, input: Input,
  lock: RootTaskHistoryChronologyLock, semanticsVersion: number = OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION): Promise<PageResult> {
  if (!isRootTaskHistoryCoverageSemanticsVersion(semanticsVersion)) throw conflict()
  assertRootTaskHistoryChronologyBackfillPageInput(input)
  await assertRootTaskHistoryChronologyTransaction(client, input.userId, lock)
  await client.query(`SAVEPOINT ${SAVEPOINT}`)
  try {
    await assertGeneration(client, input, semanticsVersion)
    const page = await readOwnedRootTaskHistoryChronologyTurnPage(client, input, semanticsVersion)
    const counts = { inserted: 0, exact: 0, ineligible: 0 }
    for (const row of page.rows) {
      if (typeof row.status !== "string" || !row.status || row.status.includes("\0")
        || (row.rootTaskId !== null && typeof row.rootTaskId !== "string")) throw conflict()
      if (!terminalStatus(row.status) || row.rootTaskId === null) {
        if (row.hasLocator) throw conflict()
        counts.ineligible++
        continue
      }
      const disposition = await insertRootTaskHistoryEligibleCandidate(client, {
        userId: input.userId, sessionId: input.sessionId, turnId: row.turnId, rootTaskId: row.rootTaskId,
      }, lock, input.sourceGeneration, semanticsVersion)
      switch (disposition.status) {
        case "incompatible": throw conflict()
        case "ineligible": counts.ineligible++; break
        case "inserted":
        case "exact":
          if (!row.hasLocator) throw conflict()
          counts[disposition.status]++
          break
        default: throw conflict()
      }
    }
    await assertGeneration(client, input, semanticsVersion)
    await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
    return { scanned: page.rows.length, nextCursor: page.nextCursor, ...counts }
  } catch (error: unknown) {
    await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`)
    await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
    throw error
  }
}
