import type pg from "pg"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { assertRootTaskHistoryChronologyTransaction, type RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import { readRootTaskHistoryEligibleCoverageCertificate, type RootTaskHistoryEligibleCoverageCertificate } from "./root-task-history-eligible-coverage-certificate.js"
import { readRootTaskHistoryEligibleCertifiedWindow, rootTaskHistoryEligibleScopeKey, type RootTaskHistoryEligiblePage } from "./root-task-history-eligible-window.js"
import { readRootTaskHistoryFence, validateRootTaskHistoryFenceInput, type RootTaskHistoryFenceInput } from "./root-task-history-fence.js"
import type { RootTaskHistorySessionAuthorization } from "./root-task-history-session-memory.js"
import { readRootTaskHistorySteerEvidence } from "./root-task-history-steer-evidence.js"

type Input = Readonly<{
  fenceInput: RootTaskHistoryFenceInput
  authorization: RootTaskHistorySessionAuthorization
  historyReadAllowed: boolean
}>
type Result = Readonly<{ status: "exact"; page: RootTaskHistoryEligiblePage }> | Readonly<{ status: "unavailable" }>
const UNAVAILABLE: Result = Object.freeze({ status: "unavailable" })

function sameCertificate(a: RootTaskHistoryEligibleCoverageCertificate, b: RootTaskHistoryEligibleCoverageCertificate): boolean {
  return a.userId === b.userId && a.semanticsVersion === b.semanticsVersion && a.sourceGeneration === b.sourceGeneration
    && a.producerRevision === b.producerRevision && a.verifierRevision === b.verifierRevision
}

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
    if (window.status !== "exact" || !sameCertificate(initial.certificate, window.certificate)) return UNAVAILABLE
    const final = await readRootTaskHistoryEligibleCoverageCertificate(client, certificateScope, lock)
    return final.status === "exact" && sameCertificate(initial.certificate, final.certificate)
      ? { status: "exact", page: window.window } : UNAVAILABLE
  } catch {
    // The transaction owner must roll back if its client is no longer usable.
    return UNAVAILABLE
  }
}
