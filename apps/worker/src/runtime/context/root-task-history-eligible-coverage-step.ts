import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { isRootTaskHistoryCoverageSemanticsVersion } from "./root-task-history-origin.js"
import { assertRootTaskHistoryChronologyTransaction, type RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import { beginOrResumeRootTaskHistoryEligibleCoverageCheckpoint, compareAndSetRootTaskHistoryEligibleCoverageCheckpoint,
  type RootTaskHistoryEligibleCoverageCheckpoint, type RootTaskHistoryEligibleCoverageProgress } from "./root-task-history-eligible-coverage-checkpoint.js"
import { readRootTaskHistoryEligibleSessionPage, ROOT_TASK_HISTORY_ELIGIBLE_SESSION_PAGE_SIZE } from "./root-task-history-eligible-session-page.js"
import { readOwnedRootTaskHistoryChronologyTurnPage } from "./root-task-history-chronology-locator-backfill.js"
import { backfillRootTaskHistoryEligibleWindowPage } from "./root-task-history-eligible-window-backfill.js"

type Queryable = Pick<pg.PoolClient, "query">
type Cursor = Readonly<{ userId: string; sessionId: string; createdAt: string; turnId: string }>
type Counts = Readonly<{ scanned: number; inserted: number; exact: number; ineligible: number }>
type StepResult = Readonly<{ status: "advanced" | "raw_scan_exhausted" | "already_exhausted" } & Counts>
const SAVEPOINT = "root_task_history_eligible_coverage_step"
const TURN_PAGE_SIZE = ROOT_TASK_HISTORY_ELIGIBLE_SESSION_PAGE_SIZE

function conflict(): TurnEngineError { return new TurnEngineError("persistence_conflict", "Root task history coverage step could not be verified.") }
function sameCursor(left: Cursor | null, right: Cursor | null): boolean {
  if (left === null || right === null) return left === right
  return left.userId === right.userId && left.sessionId === right.sessionId
    && left.createdAt === right.createdAt && left.turnId === right.turnId
}
function sessionPageMatches(page: Awaited<ReturnType<typeof readRootTaskHistoryEligibleSessionPage>>,
  checkpoint: RootTaskHistoryEligibleCoverageCheckpoint): boolean {
  const { sessions, generation, nextCursor, done } = page
  if (!Array.isArray(sessions) || sessions.length > ROOT_TASK_HISTORY_ELIGIBLE_SESSION_PAGE_SIZE
    || generation !== checkpoint.sourceGeneration || done !== (sessions.length < ROOT_TASK_HISTORY_ELIGIBLE_SESSION_PAGE_SIZE)) return false
  if (done) return nextCursor === null
  const tail = sessions.at(-1)
  return tail !== undefined && nextCursor?.userId === checkpoint.userId
    && nextCursor.semanticsVersion === checkpoint.semanticsVersion && nextCursor.generation === generation
    && nextCursor.sessionId === tail
}
function candidateCounts(value: unknown, scanned: number): value is Counts {
  if (!value || typeof value !== "object") return false
  const row = value as Record<string, unknown>
  return Number.isInteger(scanned) && scanned >= 0 && scanned <= TURN_PAGE_SIZE
    && row.scanned === scanned && [row.inserted, row.exact, row.ineligible].every(item => Number.isInteger(item) && Number(item) >= 0)
    && Number(row.inserted) + Number(row.exact) + Number(row.ineligible) === scanned
}
function nextProgress(checkpoint: RootTaskHistoryEligibleCoverageCheckpoint, sessionId: string,
  scanned: number, cursor: Cursor | null): RootTaskHistoryEligibleCoverageProgress {
  if (scanned < TURN_PAGE_SIZE) return { phase: "session_scan", lastExhaustedSessionId: sessionId, activeSession: null }
  if (!cursor || cursor.userId !== checkpoint.userId || cursor.sessionId !== sessionId) throw conflict()
  return { phase: "session_scan", lastExhaustedSessionId: checkpoint.lastExhaustedSessionId,
    activeSession: { sessionId, lastTurnKey: { createdAt: cursor.createdAt, turnId: cursor.turnId } } }
}

/** Commits one bounded owner Session/page unit only inside the caller's locked tenant transaction. */
export async function runRootTaskHistoryEligibleCoverageStep(client: Queryable, userId: string,
  lock: RootTaskHistoryChronologyLock, semanticsVersion: number = OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION): Promise<StepResult> {
  if (!isRootTaskHistoryCoverageSemanticsVersion(semanticsVersion)) throw conflict()
  await assertRootTaskHistoryChronologyTransaction(client, userId, lock)
  await client.query(`SAVEPOINT ${SAVEPOINT}`)
  try {
    const owner = { userId, semanticsVersion }
    const started = await beginOrResumeRootTaskHistoryEligibleCoverageCheckpoint(client, owner, lock)
    const checkpoint = started.checkpoint
    if (checkpoint.userId !== userId || checkpoint.semanticsVersion !== owner.semanticsVersion) throw conflict()
    if (checkpoint.phase === "raw_scan_exhausted") {
      await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
      return { status: "already_exhausted", scanned: 0, inserted: 0, exact: 0, ineligible: 0 }
    }

    let active = checkpoint.activeSession
    if (!active) {
      const after = checkpoint.lastExhaustedSessionId === null ? undefined : Object.freeze({ ...owner,
        generation: checkpoint.sourceGeneration, sessionId: checkpoint.lastExhaustedSessionId })
      const input = after ? Object.freeze({ ...owner, after }) : owner
      const sessions = await readRootTaskHistoryEligibleSessionPage(client, input, lock)
      if (!sessionPageMatches(sessions, checkpoint)) throw conflict()
      if (sessions.sessions.length === 0) {
        const next = { phase: "raw_scan_exhausted" as const, lastExhaustedSessionId: checkpoint.lastExhaustedSessionId, activeSession: null }
        const saved = await compareAndSetRootTaskHistoryEligibleCoverageCheckpoint(client,
          { ...owner, sourceGeneration: checkpoint.sourceGeneration, expected: checkpoint, next }, lock)
        if (saved.status !== "exact") throw conflict()
        await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
        return { status: "raw_scan_exhausted", scanned: 0, inserted: 0, exact: 0, ineligible: 0 }
      }
      active = { sessionId: sessions.sessions[0]!, lastTurnKey: null }
    }

    const after: Cursor | undefined = active.lastTurnKey ? Object.freeze({ userId, sessionId: active.sessionId,
      ...active.lastTurnKey }) : undefined
    const pageInput = Object.freeze({ userId, sessionId: active.sessionId, limit: TURN_PAGE_SIZE,
      sourceGeneration: checkpoint.sourceGeneration, ...(after ? { after } : {}) })
    const prefix = await readOwnedRootTaskHistoryChronologyTurnPage(client, pageInput, semanticsVersion)
    const page = await backfillRootTaskHistoryEligibleWindowPage(client, pageInput, lock, semanticsVersion)
    const scanned = prefix.rows.length
    const cursor = page.nextCursor as Cursor | null
    if (scanned > TURN_PAGE_SIZE || !candidateCounts(page, scanned) || !sameCursor(prefix.nextCursor, cursor)) throw conflict()
    if (scanned === TURN_PAGE_SIZE) {
      const tail = prefix.rows.at(-1)
      if (!tail || cursor?.createdAt !== tail.createdAt || cursor.turnId !== tail.turnId) throw conflict()
    } else if (cursor !== null) throw conflict()
    const next = nextProgress(checkpoint, active.sessionId, scanned, cursor)
    const saved = await compareAndSetRootTaskHistoryEligibleCoverageCheckpoint(client,
      { ...owner, sourceGeneration: checkpoint.sourceGeneration, expected: checkpoint, next }, lock)
    if (saved.status !== "exact") throw conflict()
    await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
    return { status: "advanced", scanned, inserted: page.inserted, exact: page.exact, ineligible: page.ineligible }
  } catch (error: unknown) {
    await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`)
    await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
    throw error
  }
}
