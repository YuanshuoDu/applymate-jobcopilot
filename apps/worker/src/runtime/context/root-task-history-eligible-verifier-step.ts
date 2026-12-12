import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import {
  assertRootTaskHistoryChronologyTransaction, type RootTaskHistoryChronologyLock,
} from "./root-task-history-chronology-witness.js"
import {
  beginOrResumeRootTaskHistoryEligibleVerifierCheckpoint, compareAndSetRootTaskHistoryEligibleVerifierCheckpoint,
  type RootTaskHistoryEligibleVerifierCheckpoint,
} from "./root-task-history-eligible-verifier-checkpoint.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { isRootTaskHistoryCoverageSemanticsVersion } from "./root-task-history-origin.js"
import {
  advanceRootTaskHistoryEligibleVerifierCandidatePhase, advanceRootTaskHistoryEligibleVerifierRawPhase,
  advanceRootTaskHistoryEligibleVerifierRunPhase,
} from "./root-task-history-eligible-verifier-phase.js"
import { ROOT_TASK_HISTORY_ELIGIBLE_SESSION_PAGE_SIZE, readRootTaskHistoryEligibleSessionPage } from "./root-task-history-eligible-session-page.js"
import { verifyRootTaskHistoryEligibleVerifierRawPage, type RootTaskHistoryEligibleVerifierRawPageFailure } from "./root-task-history-eligible-verifier-raw-page.js"
import { verifyRootTaskHistoryEligibleCandidatePage } from "./root-task-history-eligible-verifier-candidate-page.js"
import { verifyRootTaskHistoryEligibleRunPage } from "./root-task-history-eligible-verifier-run-page.js"
import type {
  RootTaskHistoryEligibleVerifierRunCursor, RootTaskHistoryEligibleVerifierScope,
} from "./root-task-history-eligible-verifier-page-codec.js"
import type { RootTaskHistoryEligibleVerifierProgress } from "./root-task-history-eligible-verifier-cursor.js"

type Queryable = Pick<pg.PoolClient, "query">
type Scope = RootTaskHistoryEligibleVerifierScope
type Progress = RootTaskHistoryEligibleVerifierProgress
type Outcome = Readonly<{ status: "unavailable" }>
  | Readonly<{ status: "incompatible"; phase: "raw_to_candidate"; reason: RootTaskHistoryEligibleVerifierRawPageFailure }>
  | Readonly<{ status: "advanced" | "phase_advanced" | "scans_exhausted"; phase: Progress["phase"]; verifiedCount: number }>
const SAVEPOINT = "root_history_eligible_verifier_step"
const RAW_LIMIT = ROOT_TASK_HISTORY_ELIGIBLE_SESSION_PAGE_SIZE

class RawPageIncompatible extends Error {
  constructor(readonly reason: RootTaskHistoryEligibleVerifierRawPageFailure) { super("raw_page_incompatible") }
}
function conflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history verifier step could not be verified.")
}
function scopeOf(checkpoint: RootTaskHistoryEligibleVerifierCheckpoint): Scope {
  return { userId: checkpoint.userId, semanticsVersion: checkpoint.semanticsVersion, sourceGeneration: checkpoint.sourceGeneration }
}
function ownerOf(scope: Scope) { return { userId: scope.userId, semanticsVersion: scope.semanticsVersion } }
function sessionPageMatches(page: Awaited<ReturnType<typeof readRootTaskHistoryEligibleSessionPage>>,
  checkpoint: RootTaskHistoryEligibleVerifierCheckpoint): boolean {
  if (!Array.isArray(page.sessions) || page.sessions.length > RAW_LIMIT || page.generation !== checkpoint.sourceGeneration
    || page.done !== (page.sessions.length < RAW_LIMIT)) return false
  if (page.done) return page.nextCursor === null
  const tail = page.sessions.at(-1)
  return !!tail && page.nextCursor?.userId === checkpoint.userId
    && page.nextCursor.semanticsVersion === checkpoint.semanticsVersion
    && page.nextCursor.generation === checkpoint.sourceGeneration && page.nextCursor.sessionId === tail
}
function nextOutcome(current: Progress, next: Progress, verifiedCount: number): Outcome {
  const status = next.phase === "scans_exhausted" ? "scans_exhausted"
    : next.phase !== current.phase ? "phase_advanced" : "advanced"
  return { status, phase: next.phase, verifiedCount }
}
function candidateInput(scope: Scope, cursor: RootTaskHistoryEligibleVerifierCheckpoint["candidateCursor"]) {
  return cursor ? { ...scope, after: { ...scope, ...cursor } } : scope
}
function runInput(scope: Scope, cursor: RootTaskHistoryEligibleVerifierCheckpoint["runCursor"]) {
  const after: RootTaskHistoryEligibleVerifierRunCursor | undefined = cursor ? {
    ...scope, scopeKey: cursor.scopeKey, sessionId: cursor.sessionId, xid8: cursor.newestXid8,
    turnId: cursor.newestTurnId, terminalEventId: cursor.newestTerminalEventId,
    witnessEventId: cursor.newestWitnessEventId,
  } : undefined
  return after ? { ...scope, after } : scope
}
/** Commits at most one independently verified page in the caller's exact owner transaction. */
export async function runRootTaskHistoryEligibleVerifierStep(client: Queryable, userId: string,
  lock: RootTaskHistoryChronologyLock, semanticsVersion: number = OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION): Promise<Outcome> {
  if (!isRootTaskHistoryCoverageSemanticsVersion(semanticsVersion)) throw conflict()
  await assertRootTaskHistoryChronologyTransaction(client, userId, lock)
  await client.query(`SAVEPOINT ${SAVEPOINT}`)
  try {
    const owner = { userId, semanticsVersion }
    const started = await beginOrResumeRootTaskHistoryEligibleVerifierCheckpoint(client, owner, lock)
    if (started.status === "unavailable") {
      await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
      return { status: "unavailable" }
    }
    const checkpoint = started.checkpoint
    if (checkpoint.userId !== userId || checkpoint.semanticsVersion !== owner.semanticsVersion) throw conflict()
    const scope = scopeOf(checkpoint), current: Progress = {
      phase: checkpoint.phase, rawCursor: checkpoint.rawCursor,
      candidateCursor: checkpoint.candidateCursor, runCursor: checkpoint.runCursor,
    }
    if (current.phase === "scans_exhausted") {
      await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
      return { status: "scans_exhausted", phase: current.phase, verifiedCount: 0 }
    }

    let next: Progress, verifiedCount = 0
    if (current.phase === "raw_to_candidate") {
      let sessionId = current.rawCursor?.activeSessionId ?? null
      if (!sessionId) {
        const lastSessionId = current.rawCursor?.lastSessionId ?? null
        const after = lastSessionId ? { ...owner, generation: scope.sourceGeneration, sessionId: lastSessionId } : undefined
        const sessionInput = after ? { ...owner, after } : owner
        const sessions = await readRootTaskHistoryEligibleSessionPage(client, sessionInput, lock)
        if (!sessionPageMatches(sessions, checkpoint)) throw conflict()
        sessionId = sessions.sessions[0] ?? null
        if (sessionId === null) {
          next = advanceRootTaskHistoryEligibleVerifierRawPhase(current, scope, null)
          const saved = await compareAndSetRootTaskHistoryEligibleVerifierCheckpoint(client, owner, checkpoint, next, lock)
          if (saved.status !== "exact") throw conflict()
          await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
          return nextOutcome(current, next, 0)
        }
      }
      const active = current.rawCursor?.activeSessionId === sessionId ? current.rawCursor : null
      const after = active?.activeTurnCreatedAt && active.activeTurnId ? {
        userId, sessionId, createdAt: active.activeTurnCreatedAt, turnId: active.activeTurnId,
      } : undefined
      const page = await verifyRootTaskHistoryEligibleVerifierRawPage(client,
        { userId, sessionId, sourceGeneration: scope.sourceGeneration, limit: RAW_LIMIT, ...(after ? { after } : {}) }, lock, semanticsVersion)
      if (page.status === "incompatible") throw new RawPageIncompatible(page.reason)
      next = advanceRootTaskHistoryEligibleVerifierRawPhase(current, scope, sessionId, page)
      verifiedCount = page.counts.scanned
    } else if (current.phase === "candidate_to_source") {
      const page = await verifyRootTaskHistoryEligibleCandidatePage(client,
        candidateInput(scope, current.candidateCursor), lock)
      next = advanceRootTaskHistoryEligibleVerifierCandidatePhase(current, scope, page)
      verifiedCount = page.verifiedCount
    } else {
      const page = await verifyRootTaskHistoryEligibleRunPage(client, runInput(scope, current.runCursor), lock)
      next = advanceRootTaskHistoryEligibleVerifierRunPhase(current, scope, page)
      verifiedCount = page.verifiedCount
    }
    const saved = await compareAndSetRootTaskHistoryEligibleVerifierCheckpoint(client, owner, checkpoint, next, lock)
    if (saved.status !== "exact") throw conflict()
    await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
    return nextOutcome(current, next, verifiedCount)
  } catch (error: unknown) {
    await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`)
    await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
    if (error instanceof RawPageIncompatible) return { status: "incompatible", phase: "raw_to_candidate", reason: error.reason }
    throw error
  }
}
