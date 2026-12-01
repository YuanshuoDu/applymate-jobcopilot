import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import type { RootTaskHistoryObjectiveSnapshotIdentity } from "./root-task-history-objective-snapshot-codec.js"
import type { ValidatedRootTaskHistoryOutcome } from "./root-task-history.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import {
  assertRootTaskHistoryChronologyTransaction, parseRootTaskHistoryChronologyXid8, type RootTaskHistoryChronologyLock,
} from "./root-task-history-chronology-witness.js"
import {
  readRootTaskHistoryEligibleCoverageCertificate, type RootTaskHistoryEligibleCoverageCertificate,
} from "./root-task-history-eligible-coverage-certificate.js"
import {
  compareRootTaskHistoryEligibleCursors, isRootTaskHistoryEligibleCursor, isRootTaskHistoryEligibleSourceGeneration,
  rootTaskHistoryEligibleCursorOf, type RootTaskHistoryEligibleCursor,
} from "./root-task-history-eligible-directory-generation.js"
import {
  readRootTaskHistoryEligibleCertifiedWindow, ROOT_TASK_HISTORY_ELIGIBLE_RAW_LANE_BUDGET, rootTaskHistoryEligibleScopeKey,
} from "./root-task-history-eligible-window.js"
import { text } from "./root-task-history-eligible-window-scope.js"
import { readRootTaskHistoryEligibleSource } from "./root-task-history-eligible-window-source.js"
import { readRootTaskHistoryFence, validateRootTaskHistoryFenceInput,
  type RootTaskHistoryFence, type RootTaskHistoryFenceInput } from "./root-task-history-fence.js"
import { readRootTaskHistorySourceCandidateRow } from "./root-task-history-source-candidate-projection.js"
import { validateRootTaskHistoryCandidate, type RootTaskHistoryCandidate } from "./root-task-history-source-page.js"
import { mergeRootTaskHistoryChronologyLanes, readRootTaskHistoryCandidates, readRootTaskHistorySameSessionChronologyLane,
} from "./root-task-history-source-store.js"

type Certificate = RootTaskHistoryEligibleCoverageCertificate
type Candidate = RootTaskHistoryCandidate
type Outcome = ValidatedRootTaskHistoryOutcome

export const ROOT_TASK_HISTORY_CERTIFIED_READER_VERSION = 1

// The accepted quota matches the canonical source scan, independently of the raw window size.
const ACCEPTED_LIMIT = 64

function sameCertificate(before: Certificate, after: Certificate): boolean {
  return before.userId === after.userId && before.semanticsVersion === after.semanticsVersion
    && before.sourceGeneration === after.sourceGeneration && before.producerRevision === after.producerRevision
    && before.verifierRevision === after.verifierRevision
}

function certifiedScope(fence: RootTaskHistoryFence) {
  const { currentOrigin: canonicalOrigin, currentStartWitness: start } = fence
  if (!canonicalOrigin || !start || !text(start.eventId) || parseRootTaskHistoryChronologyXid8(start.xid8) === undefined) return undefined
  const scope = { objectiveDigest: fence.objectiveDigest, canonicalOrigin,
    scheduledCriteria: fence.scheduledAutomationCriteria ?? null }
  try {
    return { ...scope, start, scopeKey: rootTaskHistoryEligibleScopeKey({ ...scope, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }) }
  } catch { return undefined }
}
type CertifiedScope = NonNullable<ReturnType<typeof certifiedScope>>

/** Hydrates only certified prior Sessions under the supplied, already admitted current Root fence. */
async function readCrossSession(client: pg.PoolClient, input: RootTaskHistoryFenceInput, fence: RootTaskHistoryFence,
  scope: CertifiedScope, lock: RootTaskHistoryChronologyLock): Promise<{ certificate: Certificate; candidates: Candidate[] } | undefined> {
  const { userId, sessionId: currentSessionId, turnId: currentTurnId } = input.lease
  const { objectiveDigest, canonicalOrigin, scheduledCriteria, scopeKey, start: { xid8: currentStartXid8 } } = scope
  const start = BigInt(currentStartXid8)
  const semanticsVersion = OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION
  const before = await readRootTaskHistoryEligibleCertifiedWindow(client,
    { objectiveDigest, canonicalOrigin, scheduledCriteria, userId, currentSessionId, currentStartXid8, scopeKey }, lock)
  if (before.status !== "exact") return undefined
  const { certificate, window } = before
  if (certificate.userId !== userId || certificate.semanticsVersion !== semanticsVersion
    || !isRootTaskHistoryEligibleSourceGeneration(certificate.sourceGeneration)
    || window.rawRowCount !== window.rows.length || window.rawRowCount > ROOT_TASK_HISTORY_ELIGIBLE_RAW_LANE_BUDGET) return undefined

  const accepted = new Map<string, Candidate>()
  let previous: RootTaskHistoryEligibleCursor | undefined
  for (const tuple of window.rows) {
    const order = rootTaskHistoryEligibleCursorOf(tuple)
    if (tuple.userId !== userId || !text(tuple.sessionId) || tuple.sessionId === currentSessionId
      || tuple.turnId === currentTurnId || !text(tuple.rootTaskId)
      || !isRootTaskHistoryEligibleCursor(order, start, certificate.sourceGeneration)
      || (previous && compareRootTaskHistoryEligibleCursors(order, previous) >= 0)) return undefined
    previous = order

    const proof = await readRootTaskHistoryEligibleSource(client,
      { userId, sessionId: tuple.sessionId, turnId: tuple.turnId, rootTaskId: tuple.rootTaskId }, lock)
    if (proof.status !== "proved") return undefined
    const source = proof.source
    if (source.userId !== userId || source.sessionId !== tuple.sessionId || source.turnId !== tuple.turnId
      || source.rootTaskId !== tuple.rootTaskId || source.terminalEventId !== tuple.terminalEventId
      || source.witnessEventId !== tuple.witnessEventId || source.xid8 !== tuple.xid8
      || source.semanticsVersion !== semanticsVersion || source.scopeKey !== scopeKey) return undefined

    const row = await readRootTaskHistorySourceCandidateRow(client, source, currentTurnId)
    const candidate = row && validateRootTaskHistoryCandidate(row, input, fence)
    if (!candidate) continue
    const key = JSON.stringify([candidate.turnId, candidate.rootTaskId])
    if (!accepted.has(key)) accepted.set(key, candidate)
    if (accepted.size === ACCEPTED_LIMIT) break
  }
  const after = await readRootTaskHistoryEligibleCoverageCertificate(client, { userId, semanticsVersion }, lock)
  return after.status === "exact" && sameCertificate(certificate, after.certificate)
    ? { certificate, candidates: [...accepted.values()] } : undefined
}

const SAVEPOINT = "root_task_history_certified_candidates"
const activeCertifiedCandidateReads = new WeakSet<pg.PoolClient>()
const UNAVAILABLE = Object.freeze({ status: "unavailable" as const })
type CandidateProof = Readonly<{ certificate: Certificate; candidates: readonly Candidate[] }>
type LocalLane = Awaited<ReturnType<typeof readRootTaskHistorySameSessionChronologyLane>>
type CandidateBoundary = Readonly<{ scope: CertifiedScope; orderLocal: (xid8: string) => Promise<LocalLane> }>

function transactionFailure(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history candidate transaction could not be verified.")
}

async function requireSavepointCommand(client: pg.PoolClient, sql: string, command: string): Promise<void> {
  const result = await client.query(sql).catch(() => undefined)
  if (result?.command !== command) throw transactionFailure()
}

async function readProof(client: pg.PoolClient, input: RootTaskHistoryFenceInput, lock: RootTaskHistoryChronologyLock,
  expected?: CandidateBoundary): Promise<CandidateProof | undefined> {
  if (input.crossSessionRootTaskHistoryEnabled !== true || activeCertifiedCandidateReads.has(client)) return undefined
  activeCertifiedCandidateReads.add(client)
  try {
    const admitted = { ...input, lease: { ...input.lease }, searchFootprintReadAllowed: false }
    try { validateRootTaskHistoryFenceInput(admitted) } catch { return undefined }
    try { await assertRootTaskHistoryChronologyTransaction(client, admitted.lease.userId, lock) }
    catch (error: unknown) {
      if (error instanceof TurnEngineError && error.code === "persistence_conflict") return undefined
      throw error
    }

    await requireSavepointCommand(client, `SAVEPOINT ${SAVEPOINT}`, "SAVEPOINT")
    let proof: CandidateProof | undefined
    try {
      const fence = await readRootTaskHistoryFence(client, admitted)
      const scope = fence && certifiedScope(fence)
      if (fence && scope && (!expected || (scope.scopeKey === expected.scope.scopeKey
        && scope.start.eventId === expected.scope.start.eventId && scope.start.xid8 === expected.scope.start.xid8))) {
        const local = expected ? await expected.orderLocal(scope.start.xid8) : await readRootTaskHistorySameSessionChronologyLane(
          client, admitted, await readRootTaskHistoryCandidates(client, { ...admitted, crossSessionRootTaskHistoryEnabled: false }, fence),
          BigInt(scope.start.xid8))
        const cross = local.unverified ? undefined : await readCrossSession(client, admitted, fence, scope, lock)
        if (cross) proof = { certificate: cross.certificate, candidates: mergeRootTaskHistoryChronologyLanes(local.candidates, cross.candidates) }
      }
    } catch { /* The owning transaction may continue only after confirmed savepoint recovery. */ }

    if (!proof) await requireSavepointCommand(client, `ROLLBACK TO SAVEPOINT ${SAVEPOINT}`, "ROLLBACK")
    await requireSavepointCommand(client, `RELEASE SAVEPOINT ${SAVEPOINT}`, "RELEASE")
    return proof
  } finally { activeCertifiedCandidateReads.delete(client) }
}

/** Private candidate source, requiring the caller to hold this owner's chronology lock on this client. */
export async function readRootTaskHistoryCertifiedCandidates(client: pg.PoolClient, input: RootTaskHistoryFenceInput,
  lock: RootTaskHistoryChronologyLock): Promise<typeof UNAVAILABLE | Readonly<{ status: "exact"; candidates: readonly Candidate[] }>> {
  const proof = await readProof(client, input, lock)
  return proof ? { status: "exact", candidates: proof.candidates } : UNAVAILABLE
}

type Hydrate = (client: pg.PoolClient, input: RootTaskHistoryFenceInput, sources: readonly Candidate[],
  requireGraphEvidence?: true) => Promise<readonly Outcome[] | undefined>

export type RootTaskHistoryCertifiedObjectiveReader = Readonly<{
  version: typeof ROOT_TASK_HISTORY_CERTIFIED_READER_VERSION
  prepare(client: pg.PoolClient, input: RootTaskHistoryFenceInput): Promise<Readonly<{
    outcomes: readonly Outcome[]
    ordered(fence: RootTaskHistoryFence): Promise<readonly Outcome[] | undefined>
    load(sameClient: Pick<pg.PoolClient, "query">, identity: RootTaskHistoryObjectiveSnapshotIdentity,
      fence: RootTaskHistoryFence, lock: RootTaskHistoryChronologyLock): Promise<readonly Outcome[] | undefined>
  }>>
}>

/** Creates a private snapshot reader that keeps the local lane on its original bounded scan. */
export function createRootTaskHistoryCertifiedObjectiveReader(hydrate: Hydrate,
  assertTenant: (client: pg.PoolClient, userId: string) => Promise<void>): RootTaskHistoryCertifiedObjectiveReader {
  return Object.freeze({
    version: ROOT_TASK_HISTORY_CERTIFIED_READER_VERSION,
    async prepare(client, input) {
      const localInput = { ...input, crossSessionRootTaskHistoryEnabled: false }
      validateRootTaskHistoryFenceInput(localInput)
      await assertTenant(client, input.lease.userId)
      const localFence = await readRootTaskHistoryFence(client, localInput)
      const candidates = localFence ? await readRootTaskHistoryCandidates(client, localInput, localFence) : []
      const outcomes = await hydrate(client, localInput, candidates) ?? []
      const matchesLocalFence = (fence: RootTaskHistoryFence) => localFence?.objectiveDigest === fence.objectiveDigest
        && localFence.currentStartSequence === fence.currentStartSequence
      let ordered: { xid8: string; lane: Promise<LocalLane> } | undefined
      function orderLocal(xid8: string): Promise<LocalLane> {
        if (ordered?.xid8 !== xid8) ordered = { xid8,
          lane: readRootTaskHistorySameSessionChronologyLane(client, localInput, candidates, BigInt(xid8)) }
        return ordered.lane
      }
      return {
        outcomes,
        async ordered(fence) {
          const xid8 = fence.currentStartWitness?.xid8
          if (!matchesLocalFence(fence) || !xid8 || parseRootTaskHistoryChronologyXid8(xid8) === undefined) return undefined
          const lane = await orderLocal(xid8)
          if (lane.unverified) return undefined
          return outcomes.flatMap(outcome => {
            const source = lane.candidates.find(candidate => candidate.turnId === outcome.sourceTurnId
              && candidate.rootTaskId === outcome.sourceRootTaskId && candidate.terminalSequence === outcome.terminalSequence)
            return source ? [{ ...outcome, sourceSessionDiffers: false,
              terminalXid8: source.terminalXid8, terminalWitnessEventId: source.terminalWitnessEventId }] : []
          })
        },
        async load(sameClient, identity, fence, lock) {
          const scope = certifiedScope(fence)
          if (!scope || !matchesLocalFence(fence) || sameClient !== client
            || identity.userId !== input.lease.userId || identity.sessionId !== input.lease.sessionId
            || identity.objectiveDigest !== scope.objectiveDigest || identity.canonicalOrigin !== scope.canonicalOrigin
            || identity.startWitnessEventId !== scope.start.eventId || identity.startWitnessXid8 !== scope.start.xid8) return undefined
          const crossInput = { ...input, crossSessionRootTaskHistoryEnabled: true }
          // The pinned certificate and source proof remain covered by the same chronology lock through snapshot append.
          const proof = await readProof(client, crossInput, lock, { scope, orderLocal })
          if (!proof || proof.certificate.userId !== identity.userId) return undefined
          const hydrated = await hydrate(client, crossInput, proof.candidates, true)
          return hydrated?.filter(outcome => outcome.sourceSessionDiffers === true)
        },
      }
    },
  })
}
