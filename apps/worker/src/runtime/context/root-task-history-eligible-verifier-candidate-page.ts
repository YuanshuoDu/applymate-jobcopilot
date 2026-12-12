import type pg from "pg"
import { assertRootTaskHistoryChronologyTransaction, type RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import { readRootTaskHistoryEligibleSourceGeneration } from "./root-task-history-eligible-generation.js"
import {
  decodeVerifierCandidateCursor, decodeVerifierPageInput, type RootTaskHistoryEligibleVerifierCandidate,
  type RootTaskHistoryEligibleVerifierCandidateCursor, type RootTaskHistoryEligibleVerifierInput,
  type RootTaskHistoryEligibleVerifierRun,
} from "./root-task-history-eligible-verifier-page-codec.js"
import { readRootTaskHistoryEligibleVerifierCandidatePage } from "./root-task-history-eligible-verifier-pages.js"
import {
  matchesVerifierRunEndpoint, readRootTaskHistoryVerifierContainingRun, readRootTaskHistoryVerifierPriorCandidate,
  RootTaskHistoryCandidateVerificationError, sameVerifierRun,
} from "./root-task-history-eligible-verifier-run-membership.js"
import { readRootTaskHistoryEligibleSource, type RootTaskHistoryEligibleSourceTuple } from "./root-task-history-eligible-window-source.js"

type Queryable = Pick<pg.PoolClient, "query">
type Candidate = RootTaskHistoryEligibleVerifierCandidate
type Cursor = RootTaskHistoryEligibleVerifierCandidateCursor
type VerifiedCandidate = Readonly<{ candidate: Candidate; run: RootTaskHistoryEligibleVerifierRun }>
export type RootTaskHistoryVerifiedCandidatePage = Readonly<{
  verifiedCount: number; hasMore: boolean; nextCursor: Cursor | null
}>

const SOURCE_IDENTITY = ["userId", "semanticsVersion", "scopeKey", "sessionId", "turnId", "rootTaskId",
  "terminalEventId", "witnessEventId", "xid8"] as const satisfies readonly (keyof RootTaskHistoryEligibleSourceTuple)[]

async function verifyCandidate(client: Queryable, candidate: Candidate,
  lock: RootTaskHistoryChronologyLock,
): Promise<VerifiedCandidate> {
  const { userId, sessionId, turnId, rootTaskId } = candidate
  const proof = await readRootTaskHistoryEligibleSource(client, { userId, sessionId, turnId, rootTaskId }, lock, candidate.semanticsVersion)
  if (proof.status === "ineligible") throw new RootTaskHistoryCandidateVerificationError("source_ineligible")
  if (proof.status === "incompatible") throw new RootTaskHistoryCandidateVerificationError("source_incompatible")
  if (SOURCE_IDENTITY.some(key => proof.source[key] !== candidate[key])) {
    throw new RootTaskHistoryCandidateVerificationError("source_mismatch")
  }
  return { candidate, run: await readRootTaskHistoryVerifierContainingRun(client, candidate) }
}

function verifyAdjacency(previous: VerifiedCandidate | undefined, current: VerifiedCandidate): void {
  if (previous && previous.candidate.scopeKey === current.candidate.scopeKey
    && previous.candidate.sessionId === current.candidate.sessionId) {
    if (!sameVerifierRun(previous.run, current.run)) throw new RootTaskHistoryCandidateVerificationError("interval_discontinuity")
    return
  }
  if ((previous && !matchesVerifierRunEndpoint(previous.candidate, previous.run.oldest))
    || !matchesVerifierRunEndpoint(current.candidate, current.run.newest)) {
    throw new RootTaskHistoryCandidateVerificationError("interval_discontinuity")
  }
}

/** Proves source and interval membership for one ordered page inside the caller's owner transaction. */
export async function verifyRootTaskHistoryEligibleCandidatePage(client: Queryable,
  input: RootTaskHistoryEligibleVerifierInput<Cursor>, lock: RootTaskHistoryChronologyLock, limit?: number,
): Promise<RootTaskHistoryVerifiedCandidatePage> {
  try {
    const { scope, after } = decodeVerifierPageInput(input, decodeVerifierCandidateCursor)
    const page = await readRootTaskHistoryEligibleVerifierCandidatePage(client, { ...scope, after }, lock, limit)
    const prior = after && await readRootTaskHistoryVerifierPriorCandidate(client, after)
    if (prior && page.rows.some(candidate => candidate.candidateId === prior.candidateId)) {
      throw new RootTaskHistoryCandidateVerificationError("prior_candidate_invalid")
    }

    let previous = prior ? await verifyCandidate(client, prior, lock) : undefined
    for (const candidate of page.rows) {
      const current = await verifyCandidate(client, candidate, lock)
      verifyAdjacency(previous, current)
      previous = current
    }
    // A nonexhausted page leaves its trailing boundary for the next page's re-read anchor.
    if (!page.hasMore && previous && !matchesVerifierRunEndpoint(previous.candidate, previous.run.oldest)) {
      throw new RootTaskHistoryCandidateVerificationError("interval_discontinuity")
    }

    await assertRootTaskHistoryChronologyTransaction(client, scope.userId, lock)
    const generation = await readRootTaskHistoryEligibleSourceGeneration(client, scope)
    if (generation.status !== "exact" || generation.generation !== scope.sourceGeneration) {
      throw new RootTaskHistoryCandidateVerificationError("generation_changed")
    }
    return { verifiedCount: page.rows.length, hasMore: page.hasMore, nextCursor: page.nextCursor }
  } catch (error) {
    if (error instanceof RootTaskHistoryCandidateVerificationError) throw error
    throw new RootTaskHistoryCandidateVerificationError("unavailable")
  }
}
