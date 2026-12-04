import type pg from "pg"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import type { RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import { readCertifiedRootTaskHistoryEligibleWindow } from "./root-task-history-certified-eligible-window.js"
import { readRootTaskHistoryEligibleCoverageCertificate, type RootTaskHistoryEligibleCoverageCertificate } from "./root-task-history-eligible-coverage-certificate.js"
import { compareRootTaskHistoryEligibleCursors, rootTaskHistoryEligibleCursorOf } from "./root-task-history-eligible-directory-generation.js"
import { ROOT_TASK_HISTORY_ELIGIBLE_RAW_LANE_BUDGET, rootTaskHistoryEligibleScopeKey, type RootTaskHistoryEligibleWork } from "./root-task-history-eligible-window.js"
import { readRootTaskHistoryEligibleSource } from "./root-task-history-eligible-window-source.js"
import { readRootTaskHistoryFence, type RootTaskHistoryFence } from "./root-task-history-fence.js"
import { readExactRootTaskHistorySource, type RootTaskHistoryCandidate } from "./root-task-history-source-store.js"

type Input = Parameters<typeof readCertifiedRootTaskHistoryEligibleWindow>[1]
type Result = Readonly<{ status: "exact"; candidates: readonly RootTaskHistoryCandidate[]; rawRowCount: number; work: RootTaskHistoryEligibleWork }>
  | Readonly<{ status: "unavailable" }>
const UNAVAILABLE: Result = Object.freeze({ status: "unavailable" })
const ACCEPTED_LIMIT = 64
function sameCertificate(a: RootTaskHistoryEligibleCoverageCertificate, b: RootTaskHistoryEligibleCoverageCertificate): boolean {
  return a.userId === b.userId && a.semanticsVersion === b.semanticsVersion && a.sourceGeneration === b.sourceGeneration
    && a.producerRevision === b.producerRevision && a.verifierRevision === b.verifierRevision
}
function fenceIdentity(fence: RootTaskHistoryFence | undefined): Readonly<{ key: string; scopeKey: string }> | undefined {
  if (!fence?.currentStartWitness || !fence.currentOrigin) return undefined
  const scopeKey = rootTaskHistoryEligibleScopeKey({ semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION,
    objectiveDigest: fence.objectiveDigest, canonicalOrigin: fence.currentOrigin, scheduledCriteria: fence.scheduledAutomationCriteria ?? null })
  return { key: JSON.stringify([fence.currentStartSequence.toString(), fence.currentStartWitness.eventId, fence.currentStartWitness.xid8, scopeKey]), scopeKey }
}

/** Only the existing same-client authorized callback may invoke this private source reader. */
export async function readCertifiedRootTaskHistoryCandidates(
  client: pg.PoolClient, input: Input, lock: RootTaskHistoryChronologyLock,
): Promise<Result> {
  try {
    const { fenceInput, authorization } = input, { lease } = fenceInput
    if (input.historyReadAllowed !== true || fenceInput.crossSessionRootTaskHistoryEnabled !== true
      || authorization.userId !== lease.userId || authorization.sessionId !== lease.sessionId || authorization.consentEnabled !== true) return UNAVAILABLE
    const certificateScope = { userId: lease.userId, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }
    const initial = await readRootTaskHistoryEligibleCoverageCertificate(client, certificateScope, lock)
    if (initial.status !== "exact") return UNAVAILABLE
    const window = await readCertifiedRootTaskHistoryEligibleWindow(client, input, lock)
    if (window.status !== "exact") return UNAVAILABLE
    const fence = await readRootTaskHistoryFence(client, fenceInput), initialFence = fenceIdentity(fence)
    if (!fence || !initialFence) return UNAVAILABLE
    const { scopeKey } = initialFence
    const { page } = window
    if (page.rows.length > ROOT_TASK_HISTORY_ELIGIBLE_RAW_LANE_BUDGET || page.rawRowCount !== page.rows.length) return UNAVAILABLE
    const result: RootTaskHistoryCandidate[] = [], seen = new Set<string>()
    let previous: typeof page.rows[number] | undefined
    for (const tuple of page.rows) {
      const identity = JSON.stringify([tuple.turnId, tuple.rootTaskId])
      if (tuple.userId !== lease.userId || tuple.sessionId === lease.sessionId || tuple.sourceGeneration !== initial.certificate.sourceGeneration
        || seen.has(identity) || previous && compareRootTaskHistoryEligibleCursors(rootTaskHistoryEligibleCursorOf(previous), rootTaskHistoryEligibleCursorOf(tuple)) <= 0) return UNAVAILABLE
      seen.add(identity); previous = tuple
      const proof = await readRootTaskHistoryEligibleSource(client, { userId: lease.userId, sessionId: tuple.sessionId,
        turnId: tuple.turnId, rootTaskId: tuple.rootTaskId }, lock, { lockMode: "skip_locked" })
      if (proof.status !== "proved") return UNAVAILABLE
      const source = proof.source
      if (source.userId !== tuple.userId || source.sessionId !== tuple.sessionId || source.turnId !== tuple.turnId
        || source.rootTaskId !== tuple.rootTaskId || source.terminalEventId !== tuple.terminalEventId
        || source.witnessEventId !== tuple.witnessEventId || source.xid8 !== tuple.xid8
        || source.semanticsVersion !== certificateScope.semanticsVersion || source.scopeKey !== scopeKey) return UNAVAILABLE
      const candidate = await readExactRootTaskHistorySource(client, fenceInput, fence, tuple)
      if (!candidate || candidate.sessionId !== tuple.sessionId || candidate.turnId !== tuple.turnId
        || candidate.rootTaskId !== tuple.rootTaskId || candidate.terminalEventId !== tuple.terminalEventId
        || candidate.terminalWitnessEventId !== tuple.witnessEventId || candidate.terminalXid8 !== tuple.xid8) return UNAVAILABLE
      if (result.length < ACCEPTED_LIMIT) result.push(candidate)
    }
    const final = await readRootTaskHistoryEligibleCoverageCertificate(client, certificateScope, lock)
    const finalFence = await readRootTaskHistoryFence(client, fenceInput)
    if (final.status !== "exact" || !sameCertificate(initial.certificate, final.certificate)
      || fenceIdentity(finalFence)?.key !== initialFence.key) return UNAVAILABLE
    return { status: "exact", candidates: result, rawRowCount: page.rawRowCount, work: page.work }
  } catch {
    // The transaction owner must roll back if a database error invalidated its client.
    return UNAVAILABLE
  }
}
