import { Buffer } from "node:buffer"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { ROOT_TASK_HISTORY_ELIGIBLE_SESSION_PAGE_SIZE } from "./root-task-history-eligible-session-page.js"
import { ROOT_TASK_HISTORY_ELIGIBLE_PAGE_SIZE } from "./root-task-history-eligible-window.js"
import type { RootTaskHistoryEligibleVerifierRawPageResult } from "./root-task-history-eligible-verifier-raw-page.js"
import type { RootTaskHistoryVerifiedCandidatePage } from "./root-task-history-eligible-verifier-candidate-page.js"
import type {
  RootTaskHistoryEligibleVerifierCandidateCursor as CandidateCursor,
  RootTaskHistoryEligibleVerifierProgress, RootTaskHistoryEligibleVerifierRawCursor,
  RootTaskHistoryEligibleVerifierRunCursor as RunCursor,
} from "./root-task-history-eligible-verifier-cursor.js"
import { parseRootTaskHistoryEligibleVerifierProgress } from "./root-task-history-eligible-verifier-cursor.js"
import type {
  RootTaskHistoryEligibleVerifierRunCursor as PageRunCursor,
  RootTaskHistoryEligibleVerifierScope,
} from "./root-task-history-eligible-verifier-page-codec.js"

type Scope = RootTaskHistoryEligibleVerifierScope
type CandidatePage = RootTaskHistoryVerifiedCandidatePage
type RunPage = Readonly<{ verifiedCount: number; hasMore: boolean; nextCursor: PageRunCursor | null }>
const RAW_PAGE_SIZE = ROOT_TASK_HISTORY_ELIGIBLE_SESSION_PAGE_SIZE
const DIRECTORY_PAGE_SIZE = ROOT_TASK_HISTORY_ELIGIBLE_PAGE_SIZE

function conflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history verifier phase could not be verified.")
}
function id(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !value.includes("\0")
    && Buffer.from(value, "utf8").toString("utf8") === value
}
function sameScope(value: Scope, scope: Scope): boolean {
  return value.userId === scope.userId && value.semanticsVersion === scope.semanticsVersion
    && value.sourceGeneration === scope.sourceGeneration
}
function timestamp(value: unknown): value is string {
  if (typeof value !== "string" || !/^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/.test(value)) return false
  const date = new Date(value)
  return Number.isFinite(date.getTime()) && date.toISOString() === value
}
function boundedPage(value: { verifiedCount: number; hasMore: boolean; nextCursor: unknown }): void {
  if (!Number.isInteger(value.verifiedCount) || value.verifiedCount < 0 || value.verifiedCount > DIRECTORY_PAGE_SIZE
    || typeof value.hasMore !== "boolean" || (value.hasMore && (value.verifiedCount !== DIRECTORY_PAGE_SIZE || value.nextCursor === null))
    || (!value.hasMore && value.nextCursor !== null)) throw conflict()
}
function checked(progress: RootTaskHistoryEligibleVerifierProgress): RootTaskHistoryEligibleVerifierProgress {
  return parseRootTaskHistoryEligibleVerifierProgress(progress)
}

/** Derives only the next raw key from one verified Session page. */
export function advanceRootTaskHistoryEligibleVerifierRawPhase(
  current: RootTaskHistoryEligibleVerifierProgress, scope: Scope, sessionId: string | null,
  page?: Extract<RootTaskHistoryEligibleVerifierRawPageResult, { status: "verified" }>,
): RootTaskHistoryEligibleVerifierProgress {
  if (current.phase !== "raw_to_candidate") throw conflict()
  const raw = current.rawCursor
  if (sessionId === null) {
    if (raw?.activeSessionId !== null && raw?.activeSessionId !== undefined || page !== undefined) throw conflict()
    return checked({ ...current, phase: "candidate_to_source" })
  }
  if (!id(sessionId) || !page) throw conflict()
  const continuing = raw?.activeSessionId !== null && raw?.activeSessionId !== undefined
  if (continuing ? sessionId !== raw!.activeSessionId
    : raw?.lastSessionId !== null && raw?.lastSessionId !== undefined
      && Buffer.compare(Buffer.from(sessionId), Buffer.from(raw.lastSessionId)) <= 0) throw conflict()
  const { scanned, matched, ineligible } = page.counts
  if (!Number.isInteger(scanned) || scanned < 0 || scanned > RAW_PAGE_SIZE
    || !Number.isInteger(matched) || matched < 0 || !Number.isInteger(ineligible) || ineligible < 0
    || matched + ineligible !== scanned) throw conflict()
  const cursor = page.nextCursor
  if (cursor && (cursor.userId !== scope.userId || cursor.sessionId !== sessionId || !id(cursor.turnId)
    || !timestamp(cursor.createdAt) || scanned !== RAW_PAGE_SIZE)) throw conflict()
  if (!cursor && scanned === RAW_PAGE_SIZE) throw conflict()
  const nextRaw: RootTaskHistoryEligibleVerifierRawCursor = cursor
    ? { lastSessionId: raw?.lastSessionId ?? null, activeSessionId: sessionId,
      activeTurnCreatedAt: cursor.createdAt, activeTurnId: cursor.turnId }
    : { lastSessionId: sessionId, activeSessionId: null, activeTurnCreatedAt: null, activeTurnId: null }
  return checked({ ...current, rawCursor: nextRaw })
}

/** Converts a verified directory page into the private bounded checkpoint cursor. */
export function advanceRootTaskHistoryEligibleVerifierCandidatePhase(
  current: RootTaskHistoryEligibleVerifierProgress, scope: Scope, page: CandidatePage,
): RootTaskHistoryEligibleVerifierProgress {
  if (current.phase !== "candidate_to_source") throw conflict()
  boundedPage(page)
  if (page.nextCursor && !sameScope(page.nextCursor, scope)) throw conflict()
  const candidateCursor: CandidateCursor | null = page.hasMore && page.nextCursor
    ? { scopeKey: page.nextCursor.scopeKey, xid8: page.nextCursor.xid8, turnId: page.nextCursor.turnId,
      terminalEventId: page.nextCursor.terminalEventId, witnessEventId: page.nextCursor.witnessEventId }
    : current.candidateCursor
  return checked({ ...current, phase: page.hasMore ? current.phase : "run_integrity", candidateCursor })
}

/** Converts a verified complete run sweep into its private checkpoint cursor or exhausted marker. */
export function advanceRootTaskHistoryEligibleVerifierRunPhase(
  current: RootTaskHistoryEligibleVerifierProgress, scope: Scope, page: RunPage,
): RootTaskHistoryEligibleVerifierProgress {
  if (current.phase !== "run_integrity") throw conflict()
  boundedPage(page)
  if (page.nextCursor && !sameScope(page.nextCursor, scope)) throw conflict()
  const nextCursor = page.hasMore && page.nextCursor
  const runCursor: RunCursor | null = nextCursor ? { scopeKey: nextCursor.scopeKey, sessionId: nextCursor.sessionId,
    newestXid8: nextCursor.xid8, newestTurnId: nextCursor.turnId, newestTerminalEventId: nextCursor.terminalEventId,
    newestWitnessEventId: nextCursor.witnessEventId } : current.runCursor
  return checked({ ...current, phase: page.hasMore ? current.phase : "scans_exhausted", runCursor })
}
