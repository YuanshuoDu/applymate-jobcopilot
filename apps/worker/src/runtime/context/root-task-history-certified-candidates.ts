import type pg from "pg"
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

// The accepted quota matches the canonical source scan, independently of the raw window size.
const ACCEPTED_LIMIT = 64

function sameCertificate(before: Certificate, after: Certificate): boolean {
  return before.userId === after.userId && before.semanticsVersion === after.semanticsVersion
    && before.sourceGeneration === after.sourceGeneration && before.producerRevision === after.producerRevision
    && before.verifierRevision === after.verifierRevision
}

/** Hydrates only certified prior Sessions under the supplied, already admitted current Root fence. */
async function readRootTaskHistoryCertifiedCrossSessionCandidates(client: pg.PoolClient,
  input: RootTaskHistoryFenceInput, fence: RootTaskHistoryFence,
  lock: RootTaskHistoryChronologyLock): Promise<RootTaskHistoryCandidate[] | undefined> {
  const { userId, sessionId: currentSessionId, turnId: currentTurnId } = input.lease
  const currentStartXid8 = fence.currentStartWitness?.xid8
  const start = parseRootTaskHistoryChronologyXid8(currentStartXid8)
  const canonicalOrigin = fence.currentOrigin
  if (input.crossSessionRootTaskHistoryEnabled !== true || !canonicalOrigin || !currentStartXid8 || start === undefined) return undefined

  const semanticsVersion = OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION
  const scope = { objectiveDigest: fence.objectiveDigest, canonicalOrigin,
    scheduledCriteria: fence.scheduledAutomationCriteria ?? null }
  const scopeKey = rootTaskHistoryEligibleScopeKey({ ...scope, semanticsVersion })
  const before = await readRootTaskHistoryEligibleCertifiedWindow(client,
    { ...scope, userId, currentSessionId, currentStartXid8, scopeKey }, lock)
  if (before.status !== "exact") return undefined
  const { certificate, window } = before
  if (certificate.userId !== userId || certificate.semanticsVersion !== semanticsVersion
    || !isRootTaskHistoryEligibleSourceGeneration(certificate.sourceGeneration)
    || window.rawRowCount !== window.rows.length || window.rawRowCount > ROOT_TASK_HISTORY_ELIGIBLE_RAW_LANE_BUDGET) return undefined

  const accepted = new Map<string, RootTaskHistoryCandidate>()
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
    ? [...accepted.values()] : undefined
}

const CERTIFIED_CANDIDATES_SAVEPOINT = "root_task_history_certified_candidates"
const activeCertifiedCandidateReads = new WeakSet<pg.PoolClient>()
const UNAVAILABLE = Object.freeze({ status: "unavailable" as const })
type CertifiedCandidates = typeof UNAVAILABLE | Readonly<{ status: "exact"; candidates: readonly RootTaskHistoryCandidate[] }>

function certifiedSourcesUnavailable(): Error { return new Error("root_task_history_certified_sources_unavailable") }

/** Private candidate source, requiring the caller to hold this owner's chronology lock on this client. */
export async function readRootTaskHistoryCertifiedCandidates(client: pg.PoolClient, input: RootTaskHistoryFenceInput,
  lock: RootTaskHistoryChronologyLock): Promise<CertifiedCandidates> {
  if (input.crossSessionRootTaskHistoryEnabled !== true || activeCertifiedCandidateReads.has(client)) return UNAVAILABLE
  activeCertifiedCandidateReads.add(client)
  let opened = false
  try {
    const admitted = { ...input, lease: { ...input.lease }, searchFootprintReadAllowed: false }
    validateRootTaskHistoryFenceInput(admitted)
    await assertRootTaskHistoryChronologyTransaction(client, admitted.lease.userId, lock)
    const saved = await client.query(`SAVEPOINT ${CERTIFIED_CANDIDATES_SAVEPOINT}`)
    opened = true
    if (saved.command !== "SAVEPOINT") throw certifiedSourcesUnavailable()
    const fence = await readRootTaskHistoryFence(client, admitted)
    const startXid8 = parseRootTaskHistoryChronologyXid8(fence?.currentStartWitness?.xid8)
    if (!fence?.currentOrigin || startXid8 === undefined) throw certifiedSourcesUnavailable()

    const sameSession = await readRootTaskHistoryCandidates(client, { ...admitted, crossSessionRootTaskHistoryEnabled: false }, fence)
    const local = await readRootTaskHistorySameSessionChronologyLane(client, admitted, sameSession, startXid8)
    if (local.unverified) throw certifiedSourcesUnavailable()
    const crossSession = await readRootTaskHistoryCertifiedCrossSessionCandidates(client, admitted, fence, lock)
    if (!crossSession) throw certifiedSourcesUnavailable()

    const candidates = mergeRootTaskHistoryChronologyLanes(local.candidates, crossSession)
    if ((await client.query(`RELEASE SAVEPOINT ${CERTIFIED_CANDIDATES_SAVEPOINT}`)).command !== "RELEASE") {
      throw certifiedSourcesUnavailable()
    }
    return { status: "exact", candidates }
  } catch {
    if (opened) {
      try {
        await client.query(`ROLLBACK TO SAVEPOINT ${CERTIFIED_CANDIDATES_SAVEPOINT}`)
        await client.query(`RELEASE SAVEPOINT ${CERTIFIED_CANDIDATES_SAVEPOINT}`)
      } catch { /* The owning transaction controls recovery after a failed read. */ }
    }
    return UNAVAILABLE
  } finally { activeCertifiedCandidateReads.delete(client) }
}
