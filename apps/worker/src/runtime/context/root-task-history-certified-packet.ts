import type pg from "pg"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import type { RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import { readCertifiedRootTaskHistoryCandidates } from "./root-task-history-certified-candidates.js"
import { readRootTaskHistoryEligibleCoverageCertificate, type RootTaskHistoryEligibleCoverageCertificate } from "./root-task-history-eligible-coverage-certificate.js"
import { rootTaskHistoryEligibleScopeKey } from "./root-task-history-eligible-window.js"
import { readRootTaskHistoryFence, type RootTaskHistoryFence } from "./root-task-history-fence.js"
import type { RootTaskHistoryCandidate } from "./root-task-history-source-store.js"
import { projectRootTaskHistory, type ValidatedRootTaskHistoryOutcome } from "./root-task-history.js"
import type { ContextSeedBlock } from "./step-context-builder.js"

type Input = Parameters<typeof readCertifiedRootTaskHistoryCandidates>[1]
type Result = Readonly<{ status: "exact"; outcomes: readonly ValidatedRootTaskHistoryOutcome[]; packet: ContextSeedBlock | null }>
  | Readonly<{ status: "unavailable" }>
const UNAVAILABLE: Result = Object.freeze({ status: "unavailable" })
const GRAPH_LOAD_LIMIT = 8
function sameCertificate(a: RootTaskHistoryEligibleCoverageCertificate, b: RootTaskHistoryEligibleCoverageCertificate): boolean {
  return a.userId === b.userId && a.semanticsVersion === b.semanticsVersion && a.sourceGeneration === b.sourceGeneration
    && a.producerRevision === b.producerRevision && a.verifierRevision === b.verifierRevision
}
function fenceIdentity(fence: RootTaskHistoryFence | undefined): string | undefined {
  if (!fence?.currentStartWitness || !fence.currentOrigin) return undefined
  const scopeKey = rootTaskHistoryEligibleScopeKey({ semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION,
    objectiveDigest: fence.objectiveDigest, canonicalOrigin: fence.currentOrigin, scheduledCriteria: fence.scheduledAutomationCriteria ?? null })
  return JSON.stringify([fence.currentStartSequence.toString(), fence.currentStartWitness.eventId, fence.currentStartWitness.xid8, scopeKey])
}

/** Private composition: the caller supplies the existing same-transaction authorized lane and its graph loader. */
export async function readCertifiedRootTaskHistoryPacket(
  client: pg.PoolClient, input: Input, lock: RootTaskHistoryChronologyLock,
  loadOutcome: (source: RootTaskHistoryCandidate) => Promise<ValidatedRootTaskHistoryOutcome | undefined>,
): Promise<Result> {
  try {
    const { fenceInput, authorization } = input, { lease } = fenceInput
    if (input.historyReadAllowed !== true || fenceInput.crossSessionRootTaskHistoryEnabled !== true
      || authorization.userId !== lease.userId || authorization.sessionId !== lease.sessionId || authorization.consentEnabled !== true) return UNAVAILABLE
    const scope = { userId: lease.userId, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }
    const initial = await readRootTaskHistoryEligibleCoverageCertificate(client, scope, lock)
    if (initial.status !== "exact") return UNAVAILABLE
    const fence = fenceIdentity(await readRootTaskHistoryFence(client, fenceInput))
    if (!fence) return UNAVAILABLE
    const certified = await readCertifiedRootTaskHistoryCandidates(client, input, lock)
    if (certified.status !== "exact") return UNAVAILABLE
    const outcomes: ValidatedRootTaskHistoryOutcome[] = []
    for (const source of certified.candidates.slice(0, GRAPH_LOAD_LIMIT)) {
      if (source.sessionId === lease.sessionId) return UNAVAILABLE
      const outcome = await loadOutcome(source)
      if (!outcome || outcome.sourceSessionDiffers !== true || outcome.sourceTurnId !== source.turnId
        || outcome.sourceRootTaskId !== source.rootTaskId || outcome.terminalSequence !== source.terminalSequence
        || outcome.terminalXid8 !== source.terminalXid8 || outcome.terminalWitnessEventId !== source.terminalWitnessEventId) return UNAVAILABLE
      outcomes.push(outcome)
    }
    const packet = outcomes.length ? projectRootTaskHistory(outcomes, true) : null
    if (outcomes.length && !packet) return UNAVAILABLE
    const final = await readRootTaskHistoryEligibleCoverageCertificate(client, scope, lock)
    const finalFence = fenceIdentity(await readRootTaskHistoryFence(client, fenceInput))
    if (final.status !== "exact" || !sameCertificate(initial.certificate, final.certificate) || finalFence !== fence) return UNAVAILABLE
    return { status: "exact", outcomes, packet: packet ?? null }
  } catch {
    // The transaction owner must roll back if a database error invalidated its client.
    return UNAVAILABLE
  }
}
