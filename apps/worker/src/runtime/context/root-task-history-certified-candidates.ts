import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import type { RootTaskHistoryObjectiveSnapshotIdentity } from "./root-task-history-objective-snapshot-codec.js"
import type { ValidatedRootTaskHistoryOutcome } from "./root-task-history.js"
import { EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION, rootTaskHistoryCoverageSemanticsForOrigin } from "./root-task-history-origin.js"
import {
  assertRootTaskHistoryChronologyTransaction, parseRootTaskHistoryChronologyXid8, type RootTaskHistoryChronologyLock,
} from "./root-task-history-chronology-witness.js"
import type { RootTaskHistoryEligibleCoverageCertificate } from "./root-task-history-eligible-coverage-certificate.js"
import {
  compareRootTaskHistoryEligibleCursors, isRootTaskHistoryEligibleCursor, isRootTaskHistoryEligibleSourceGeneration,
  rootTaskHistoryEligibleCursorOf, type RootTaskHistoryEligibleCursor,
} from "./root-task-history-eligible-directory-generation.js"
import {
  readRootTaskHistoryBoundWindowCertificate, readRootTaskHistoryEligibleCertifiedWindow, ROOT_TASK_HISTORY_ELIGIBLE_RAW_LANE_BUDGET,
  rootTaskHistoryEligibleScopeKey, sameRootTaskHistoryEligibleCoverageProof,
} from "./root-task-history-eligible-window.js"
import { text } from "./root-task-history-eligible-window-scope.js"
import { readRootTaskHistoryEligibleSource } from "./root-task-history-eligible-window-source.js"
import { terminalHistorySourcePreservesLocationScope } from "./root-task-history-terminal-location-evidence.js"
import { readRootTaskHistoryFence, validateRootTaskHistoryFenceInput,
  type RootTaskHistoryFence, type RootTaskHistoryFenceInput } from "./root-task-history-fence.js"
import { withCertifiedRootTaskHistoryReadTransaction } from "./root-task-history-certified-read-transaction.js"
import type { RootTaskHistoryCandidate } from "./root-task-history-source-page.js"
import { mergeRootTaskHistoryChronologyLanes, readExactRootTaskHistorySourceWithInput, readRootTaskHistoryCandidates, readRootTaskHistorySameSessionChronologyLane,
} from "./root-task-history-source-store.js"
type Certificate = RootTaskHistoryEligibleCoverageCertificate
type Candidate = RootTaskHistoryCandidate
type Outcome = ValidatedRootTaskHistoryOutcome
export const ROOT_TASK_HISTORY_CERTIFIED_READER_VERSION = 1
export type RootTaskHistoryCertifiedSnapshotMode = true | "certified-explicit"
// The accepted quota matches the canonical source scan, independently of the raw window size.
const ACCEPTED_LIMIT = 64
function certifiedScope(fence: RootTaskHistoryFence, allowExplicit: boolean) {
  const { currentOrigin: canonicalOrigin, currentStartWitness: start } = fence
  if (!canonicalOrigin || !start || !text(start.eventId) || parseRootTaskHistoryChronologyXid8(start.xid8) === undefined) return undefined
  const semanticsVersion = rootTaskHistoryCoverageSemanticsForOrigin(canonicalOrigin)
  if (semanticsVersion === undefined || (!allowExplicit && semanticsVersion === EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION)) return
  const scope = { objectiveDigest: fence.objectiveDigest, canonicalOrigin, semanticsVersion,
    scheduledCriteria: fence.scheduledAutomationCriteria ?? null }
  try { return { ...scope, start, startSequence: fence.currentStartSequence, scopeKey: rootTaskHistoryEligibleScopeKey(scope) } }
  catch { return undefined }
}
type CertifiedScope = NonNullable<ReturnType<typeof certifiedScope>>
/** Hydrates only certified prior Sessions under the supplied, already admitted current Root fence. */
async function readCrossSession(client: pg.PoolClient, input: RootTaskHistoryFenceInput, fence: RootTaskHistoryFence,
  scope: CertifiedScope, lock: RootTaskHistoryChronologyLock, explicitConsentVersion?: number):
  Promise<{ certificate: Certificate; candidates: Candidate[] } | undefined> {
  const { userId, sessionId: currentSessionId, turnId: currentTurnId } = input.lease
  const { objectiveDigest, canonicalOrigin, scheduledCriteria, scopeKey, semanticsVersion, start: { xid8: currentStartXid8 } } = scope
  const start = BigInt(currentStartXid8)
  const before = await readRootTaskHistoryEligibleCertifiedWindow(client,
    { objectiveDigest, canonicalOrigin, scheduledCriteria, userId, currentSessionId, currentStartXid8, scopeKey }, lock, explicitConsentVersion)
  if (before.status !== "exact") return undefined
  const { certificate, window } = before
  if (certificate.userId !== userId || certificate.semanticsVersion !== semanticsVersion
    || !isRootTaskHistoryEligibleSourceGeneration(certificate.sourceGeneration)
    || window.rawRowCount !== window.rows.length || window.rawRowCount > ROOT_TASK_HISTORY_ELIGIBLE_RAW_LANE_BUDGET) return undefined
  const accepted = new Set<string>(), candidates: Candidate[] = []
  let previous: RootTaskHistoryEligibleCursor | undefined
  for (const tuple of window.rows) {
    const order = rootTaskHistoryEligibleCursorOf(tuple)
    if (tuple.userId !== userId || !text(tuple.sessionId) || tuple.sessionId === currentSessionId
      || tuple.turnId === currentTurnId || !text(tuple.rootTaskId)
      || !isRootTaskHistoryEligibleCursor(order, start, certificate.sourceGeneration)
      || (previous && compareRootTaskHistoryEligibleCursors(order, previous) >= 0)) return undefined
    previous = order
    const proof = await readRootTaskHistoryEligibleSource(client,
      { userId, sessionId: tuple.sessionId, turnId: tuple.turnId, rootTaskId: tuple.rootTaskId }, lock, semanticsVersion, { lockMode: "skip_locked" })
    if (proof.status !== "proved") return undefined
    const source = proof.source
    if (source.userId !== userId || source.sessionId !== tuple.sessionId || source.turnId !== tuple.turnId
      || source.rootTaskId !== tuple.rootTaskId || source.terminalEventId !== tuple.terminalEventId
      || source.witnessEventId !== tuple.witnessEventId || source.xid8 !== tuple.xid8
      || source.semanticsVersion !== semanticsVersion || source.scopeKey !== scopeKey) return undefined
    const exact = await readExactRootTaskHistorySourceWithInput(client, input, fence, tuple)
    if (!exact) return
    const { candidate, sourceInput } = exact
    const key = JSON.stringify([candidate.turnId, candidate.rootTaskId])
    if (accepted.has(key)) return
    // Keep counting verified directory rows even when their source scope makes them unusable.
    accepted.add(key)
    if (explicitConsentVersion === undefined
      || await terminalHistorySourcePreservesLocationScope(client, source, candidate.terminalSequence, sourceInput)) candidates.push(candidate)
  }
  const cross = { certificate, candidates: candidates.slice(0, ACCEPTED_LIMIT) }
  if (explicitConsentVersion !== undefined) return window.cursor && accepted.size < ACCEPTED_LIMIT ? undefined : cross
  const after = await readRootTaskHistoryBoundWindowCertificate(client, { userId, semanticsVersion }, lock)
  return after && sameRootTaskHistoryEligibleCoverageProof(certificate, after) ? cross : undefined
}
const SAVEPOINT = "root_task_history_certified_candidates"
const activeCertifiedCandidateReads = new WeakSet<pg.PoolClient>()
const UNAVAILABLE = Object.freeze({ status: "unavailable" as const })
const PREPARE_UNAVAILABLE = Object.freeze({ outcomes: Object.freeze([]), ordered: async () => Object.freeze([]), load: async () => undefined })
type CandidateProof = Readonly<{ certificate: Certificate; candidates: readonly Candidate[]; outcomes?: readonly Outcome[] }>
type LocalLane = Awaited<ReturnType<typeof readRootTaskHistorySameSessionChronologyLane>>
type CandidateBoundary = Readonly<{ scope: CertifiedScope; orderLocal: (xid8: string) => Promise<LocalLane>; consentVersion?: number }>
function transactionFailure(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history candidate transaction could not be verified.")
}
async function requireSavepointCommand(client: pg.PoolClient, sql: string, command: string): Promise<void> {
  const result = await client.query(sql).catch(() => undefined)
  if (result?.command !== command) throw transactionFailure()
}

async function readProof(client: pg.PoolClient, input: RootTaskHistoryFenceInput, lock: RootTaskHistoryChronologyLock,
  expected?: CandidateBoundary, hydrate?: Hydrate): Promise<CandidateProof | undefined> {
  if (input.crossSessionRootTaskHistoryEnabled !== true || activeCertifiedCandidateReads.has(client)) return undefined
  activeCertifiedCandidateReads.add(client)
  try {
    const consentVersion = expected?.consentVersion
    const admitted = { ...input, lease: { ...input.lease }, searchFootprintReadAllowed: false,
      explicitObjectiveHistoryEnabled: consentVersion === undefined ? undefined : true as const }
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
      const scope = fence && certifiedScope(fence, consentVersion !== undefined)
      if (fence && scope && (!expected || (scope.scopeKey === expected.scope.scopeKey
        && scope.startSequence === expected.scope.startSequence
        && scope.start.eventId === expected.scope.start.eventId && scope.start.xid8 === expected.scope.start.xid8))) {
        const local = expected ? await expected.orderLocal(scope.start.xid8) : await readRootTaskHistorySameSessionChronologyLane(
          client, admitted, await readRootTaskHistoryCandidates(client, { ...admitted, crossSessionRootTaskHistoryEnabled: false }, fence),
          BigInt(scope.start.xid8))
        const cross = local.unverified ? undefined : await readCrossSession(client, admitted, fence, scope, lock, consentVersion)
        if (cross) {
          const candidates = mergeRootTaskHistoryChronologyLanes(local.candidates, cross.candidates)
          if (consentVersion === undefined) proof = { certificate: cross.certificate, candidates }
          else {
            const outcomes = await hydrate?.(client, admitted, candidates, true)
            const after = outcomes && await readRootTaskHistoryBoundWindowCertificate(client,
              { userId: admitted.lease.userId, semanticsVersion: scope.semanticsVersion }, lock, consentVersion)
            if (outcomes && after && sameRootTaskHistoryEligibleCoverageProof(cross.certificate, after))
              proof = { certificate: cross.certificate, candidates, outcomes }
          }
        }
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
  if (input.crossSessionRootTaskHistoryEnabled !== true) return UNAVAILABLE
  return withCertifiedRootTaskHistoryReadTransaction(client, async () => {
    const proof = await readProof(client, input, lock)
    return proof ? { status: "exact" as const, candidates: proof.candidates } : UNAVAILABLE
  })
}

type Hydrate = (client: pg.PoolClient, input: RootTaskHistoryFenceInput, sources: readonly Candidate[],
  requireGraphEvidence?: true) => Promise<readonly Outcome[] | undefined>

export type RootTaskHistoryCertifiedObjectiveReader = Readonly<{
  version: typeof ROOT_TASK_HISTORY_CERTIFIED_READER_VERSION
  readonly explicitObjective?: true
  prepare(client: pg.PoolClient, input: RootTaskHistoryFenceInput): Promise<Readonly<{
    outcomes: readonly Outcome[]
    ordered(fence: RootTaskHistoryFence): Promise<readonly Outcome[] | undefined>
    load(sameClient: Pick<pg.PoolClient, "query">, identity: RootTaskHistoryObjectiveSnapshotIdentity,
      fence: RootTaskHistoryFence, lock: RootTaskHistoryChronologyLock): Promise<readonly Outcome[] | undefined>
  }>>
}>

/** Creates a private snapshot reader that keeps the local lane on its original bounded scan. */
export function createRootTaskHistoryCertifiedObjectiveReader(hydrate: Hydrate,
  assertTenant: (client: pg.PoolClient, userId: string) => Promise<void>,
  mode: RootTaskHistoryCertifiedSnapshotMode = true): RootTaskHistoryCertifiedObjectiveReader {
  const explicit = mode === "certified-explicit"
  return Object.freeze({
    version: ROOT_TASK_HISTORY_CERTIFIED_READER_VERSION,
    ...(explicit ? { explicitObjective: true as const } : {}),
    async prepare(client, input) {
      const localInput = { ...input, crossSessionRootTaskHistoryEnabled: false }
      validateRootTaskHistoryFenceInput(localInput)
      const prepared = await withCertifiedRootTaskHistoryReadTransaction(client, async () => {
        await assertTenant(client, input.lease.userId)
        const localFence = await readRootTaskHistoryFence(client, localInput)
        if (!localFence) return { status: "exact" as const, localFence: undefined, candidates: [], outcomes: [] }
        const candidates = await readRootTaskHistoryCandidates(client, localInput, localFence)
        const outcomes = await hydrate(client, localInput, candidates)
        return outcomes ? { status: "exact" as const, localFence, candidates, outcomes } : UNAVAILABLE
      })
      if (prepared.status !== "exact") return PREPARE_UNAVAILABLE
      const { localFence, candidates, outcomes } = prepared
      const matchesLocalFence = (fence: RootTaskHistoryFence) => localFence?.objectiveDigest === fence.objectiveDigest
        && localFence.currentStartSequence === fence.currentStartSequence
      function orderLocal(xid8: string): Promise<LocalLane> {
        return readRootTaskHistorySameSessionChronologyLane(client, localInput, candidates, BigInt(xid8))
      }
      return {
        outcomes,
        async ordered(fence) {
          const xid8 = fence.currentStartWitness?.xid8
          if (!matchesLocalFence(fence) || !xid8 || parseRootTaskHistoryChronologyXid8(xid8) === undefined) return undefined
          const result = await withCertifiedRootTaskHistoryReadTransaction(client, async () => {
            const lane = await orderLocal(xid8)
            if (lane.unverified) return UNAVAILABLE
            const ordered = outcomes.flatMap(outcome => {
            const source = lane.candidates.find(candidate => candidate.turnId === outcome.sourceTurnId
              && candidate.rootTaskId === outcome.sourceRootTaskId && candidate.terminalSequence === outcome.terminalSequence)
            return source ? [{ ...outcome, sourceSessionDiffers: false,
              terminalXid8: source.terminalXid8, terminalWitnessEventId: source.terminalWitnessEventId }] : []
            })
            return { status: "exact" as const, ordered }
          })
          return result.status === "exact" ? result.ordered : undefined
        },
        async load(sameClient, identity, fence, lock) {
          const scope = certifiedScope(fence, explicit)
          if (!scope || !matchesLocalFence(fence) || sameClient !== client
            || identity.userId !== input.lease.userId || identity.sessionId !== input.lease.sessionId
            || identity.objectiveDigest !== scope.objectiveDigest || identity.canonicalOrigin !== scope.canonicalOrigin
            || identity.startWitnessEventId !== scope.start.eventId || identity.startWitnessXid8 !== scope.start.xid8) return undefined
          // The pinned certificate and source proof remain covered by the same chronology lock through snapshot append.
          const consentVersion = scope.semanticsVersion === EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
            ? identity.consentVersion : undefined
          const crossInput = { ...input, crossSessionRootTaskHistoryEnabled: true,
            ...(consentVersion === undefined ? {} : { explicitObjectiveHistoryEnabled: true as const }) }
          const result = await withCertifiedRootTaskHistoryReadTransaction(client, async () => {
            const proof = await readProof(client, crossInput, lock, { scope, orderLocal, consentVersion }, hydrate)
            if (!proof || proof.certificate.userId !== identity.userId) return UNAVAILABLE
            const hydrated = proof.outcomes ?? await hydrate(client, crossInput, proof.candidates, true)
            const after = hydrated && await readRootTaskHistoryBoundWindowCertificate(client,
              { userId: identity.userId, semanticsVersion: scope.semanticsVersion }, lock, consentVersion)
            const finalFence = after && await readRootTaskHistoryFence(client, crossInput)
            const finalScope = finalFence && certifiedScope(finalFence, explicit)
            return hydrated && after && sameRootTaskHistoryEligibleCoverageProof(proof.certificate, after)
              && finalScope?.scopeKey === scope.scopeKey && finalScope.startSequence === scope.startSequence && finalScope.start.eventId === scope.start.eventId
              && finalScope.start.xid8 === scope.start.xid8
              ? { status: "exact" as const, outcomes: hydrated.filter(outcome => outcome.sourceSessionDiffers === true) } : UNAVAILABLE
          })
          return result.status === "exact" ? result.outcomes : undefined
        },
      }
    },
  })
}
