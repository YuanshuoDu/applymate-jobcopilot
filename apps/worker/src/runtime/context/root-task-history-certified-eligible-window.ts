import type pg from "pg"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { assertRootTaskHistoryChronologyTransaction, type RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import { readRootTaskHistoryEligibleCoverageCertificate } from "./root-task-history-eligible-coverage-certificate.js"
import { readRootTaskHistoryEligibleCertifiedWindow, rootTaskHistoryEligibleScopeKey, sameRootTaskHistoryEligibleCoverageProof,
  ROOT_TASK_HISTORY_ELIGIBLE_RAW_LANE_BUDGET, type RootTaskHistoryEligiblePage, type RootTaskHistoryEligibleWork } from "./root-task-history-eligible-window.js"
import { readRootTaskHistoryFence, validateRootTaskHistoryFenceInput, type RootTaskHistoryFence, type RootTaskHistoryFenceInput } from "./root-task-history-fence.js"
import type { RootTaskHistorySessionAuthorization } from "./root-task-history-session-memory.js"
import { readRootTaskHistorySteerEvidence } from "./root-task-history-steer-evidence.js"
import { compareRootTaskHistoryEligibleCursors, rootTaskHistoryEligibleCursorOf } from "./root-task-history-eligible-directory-generation.js"
import { readRootTaskHistoryEligibleSource } from "./root-task-history-eligible-window-source.js"
import { readExactRootTaskHistorySource, type RootTaskHistoryCandidate } from "./root-task-history-source-store.js"

type Input = Readonly<{
  fenceInput: RootTaskHistoryFenceInput
  authorization: RootTaskHistorySessionAuthorization
  historyReadAllowed: boolean
}>
type Result = Readonly<{ status: "exact"; page: RootTaskHistoryEligiblePage }> | Readonly<{ status: "unavailable" }>
const UNAVAILABLE = Object.freeze({ status: "unavailable" as const })

/**
 * Private reader for the existing authorized history callback. The caller must pass
 * the authorization and decision from withRootTaskHistorySessionAuthorization on
 * this same client and keep the owner chronology lock until transaction end.
 * Returned coordinates are locators; callers must still verify source evidence.
 */
export async function readCertifiedRootTaskHistoryEligibleWindow(
  client: pg.PoolClient, input: Input, lock: RootTaskHistoryChronologyLock,
): Promise<Result> {
  try {
    const { fenceInput, authorization } = input
    validateRootTaskHistoryFenceInput(fenceInput)
    const { lease } = fenceInput
    if (input.historyReadAllowed !== true || fenceInput.crossSessionRootTaskHistoryEnabled !== true
      || authorization.userId !== lease.userId || authorization.sessionId !== lease.sessionId
      || authorization.consentEnabled !== true || !authorization.eventId || authorization.eventId.trim() !== authorization.eventId
      || !Number.isSafeInteger(authorization.consentVersion) || authorization.consentVersion < 0) return UNAVAILABLE
    await assertRootTaskHistoryChronologyTransaction(client, lease.userId, lock)
    const tenant = await client.query<{ userId: string | null }>(`SELECT current_setting('app.user_id', true) AS "userId"`)
    if (tenant.rows.length !== 1 || tenant.rows[0]?.userId !== lease.userId) return UNAVAILABLE
    const steer = await readRootTaskHistorySteerEvidence(client, { userId: lease.userId }, {
      sessionId: lease.sessionId, turnId: lease.turnId, stepId: fenceInput.stepId,
      lease: { ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, now: fenceInput.now },
    })
    if (steer.kind !== "no_accepted_steer") return UNAVAILABLE
    const fence = await readRootTaskHistoryFence(client, fenceInput)
    if (!fence?.currentStartWitness || !fence.currentOrigin) return UNAVAILABLE
    const scope = { semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, objectiveDigest: fence.objectiveDigest,
      canonicalOrigin: fence.currentOrigin, scheduledCriteria: fence.scheduledAutomationCriteria ?? null }
    const scopeKey = rootTaskHistoryEligibleScopeKey(scope)
    const certificateScope = { userId: lease.userId, semanticsVersion: scope.semanticsVersion }
    const initial = await readRootTaskHistoryEligibleCoverageCertificate(client, certificateScope, lock)
    if (initial.status !== "exact") return UNAVAILABLE
    const window = await readRootTaskHistoryEligibleCertifiedWindow(client, { userId: lease.userId,
      currentSessionId: lease.sessionId, currentStartXid8: fence.currentStartWitness.xid8,
      objectiveDigest: scope.objectiveDigest, canonicalOrigin: scope.canonicalOrigin,
      scheduledCriteria: scope.scheduledCriteria, scopeKey }, lock)
    if (window.status !== "exact" || !sameRootTaskHistoryEligibleCoverageProof(initial.certificate, window.certificate)) return UNAVAILABLE
    const final = await readRootTaskHistoryEligibleCoverageCertificate(client, certificateScope, lock)
    return final.status === "exact" && sameRootTaskHistoryEligibleCoverageProof(initial.certificate, final.certificate)
      ? { status: "exact", page: window.window } : UNAVAILABLE
  } catch {
    // The transaction owner must roll back if its client is no longer usable.
    return UNAVAILABLE
  }
}

type CandidateResult = Readonly<{ status: "exact"; candidates: readonly RootTaskHistoryCandidate[]; rawRowCount: number; work: RootTaskHistoryEligibleWork }>
  | typeof UNAVAILABLE
export function rootTaskHistoryCertifiedFenceIdentity(fence: RootTaskHistoryFence | undefined): Readonly<{ key: string; scopeKey: string }> | undefined {
  if (!fence?.currentStartWitness || !fence.currentOrigin) return undefined
  const scopeKey = rootTaskHistoryEligibleScopeKey({ semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION,
    objectiveDigest: fence.objectiveDigest, canonicalOrigin: fence.currentOrigin, scheduledCriteria: fence.scheduledAutomationCriteria ?? null })
  return { key: JSON.stringify([fence.currentStartSequence.toString(), fence.currentStartWitness.eventId, fence.currentStartWitness.xid8, scopeKey]), scopeKey }
}

/** v2 private source reader; the caller owns the authorized transaction and its recovery boundary. */
export async function readCertifiedRootTaskHistoryCandidates(client: pg.PoolClient, input: Input,
  lock: RootTaskHistoryChronologyLock): Promise<CandidateResult> {
  try {
    const { fenceInput, authorization } = input, { lease } = fenceInput
    if (input.historyReadAllowed !== true || fenceInput.crossSessionRootTaskHistoryEnabled !== true
      || authorization.userId !== lease.userId || authorization.sessionId !== lease.sessionId || authorization.consentEnabled !== true) return UNAVAILABLE
    const certificateScope = { userId: lease.userId, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }
    const initial = await readRootTaskHistoryEligibleCoverageCertificate(client, certificateScope, lock)
    if (initial.status !== "exact") return UNAVAILABLE
    const window = await readCertifiedRootTaskHistoryEligibleWindow(client, input, lock)
    if (window.status !== "exact") return UNAVAILABLE
    const fence = await readRootTaskHistoryFence(client, fenceInput), initialFence = rootTaskHistoryCertifiedFenceIdentity(fence)
    if (!fence || !initialFence) return UNAVAILABLE
    const { scopeKey } = initialFence, { page } = window
    if (page.rows.length > ROOT_TASK_HISTORY_ELIGIBLE_RAW_LANE_BUDGET || page.rawRowCount !== page.rows.length) return UNAVAILABLE
    const result: RootTaskHistoryCandidate[] = [], seen = new Set<string>()
    let previous: typeof page.rows[number] | undefined
    for (const tuple of page.rows) {
      const identity = JSON.stringify([tuple.turnId, tuple.rootTaskId])
      if (tuple.userId !== lease.userId || tuple.sessionId === lease.sessionId || tuple.sourceGeneration !== initial.certificate.sourceGeneration
        || seen.has(identity) || previous && compareRootTaskHistoryEligibleCursors(rootTaskHistoryEligibleCursorOf(previous), rootTaskHistoryEligibleCursorOf(tuple)) <= 0) return UNAVAILABLE
      seen.add(identity); previous = tuple
      const proof = await readRootTaskHistoryEligibleSource(client, { userId: lease.userId, sessionId: tuple.sessionId,
        turnId: tuple.turnId, rootTaskId: tuple.rootTaskId }, lock, certificateScope.semanticsVersion, { lockMode: "skip_locked" })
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
      if (result.length < 64) result.push(candidate)
    }
    const final = await readRootTaskHistoryEligibleCoverageCertificate(client, certificateScope, lock)
    const finalFence = await readRootTaskHistoryFence(client, fenceInput)
    if (final.status !== "exact" || !sameRootTaskHistoryEligibleCoverageProof(initial.certificate, final.certificate)
      || rootTaskHistoryCertifiedFenceIdentity(finalFence)?.key !== initialFence.key) return UNAVAILABLE
    return { status: "exact", candidates: result, rawRowCount: page.rawRowCount, work: page.work }
  } catch { return UNAVAILABLE }
}
