import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import {
  assertRootTaskHistoryChronologyTransaction, parseRootTaskHistoryChronologyXid8, type RootTaskHistoryChronologyLock,
} from "./root-task-history-chronology-witness.js"
import { rootTaskHistoryEligibleScopeKey } from "./root-task-history-eligible-window-scope.js"
import { readRootTaskHistoryEligibleSource } from "./root-task-history-eligible-window-source.js"
import { withBoundCertifiedSourceLock } from "./root-task-history-certified-read-transaction.js"
import type { RootTaskHistoryFence, RootTaskHistoryFenceInput } from "./root-task-history-fence.js"
import { EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION, EXPLICIT_OBJECTIVE_HISTORY_ORIGIN } from "./root-task-history-origin.js"
import { readRootTaskHistorySourceCandidateRow } from "./root-task-history-source-candidate-projection.js"
import { validateRootTaskHistoryCandidate } from "./root-task-history-source-page.js"
import { terminalHistorySourcePreservesLocationScope } from "./root-task-history-terminal-location-evidence.js"
import type { ValidatedRootTaskHistoryOutcome } from "./root-task-history.js"

type Client = Pick<pg.PoolClient, "query">
type Outcome = ValidatedRootTaskHistoryOutcome
type Locator = { retainedSourceSessionId: string; retainedTerminalEventId: string }
type ReplayRead = Readonly<{ status: "exact" }> | Readonly<{ status: "unavailable" }>
const SAVEPOINT = "root_task_history_certified_replay_source"
const SEMANTICS = EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION

async function requireCommand(client: Client, sql: string, command: string): Promise<void> {
  const result = await client.query(sql).catch(() => undefined)
  if (result?.command !== command)
    throw new TurnEngineError("persistence_conflict", "Root task history replay transaction could not be verified.")
}

async function sourceMatches(client: Client, input: RootTaskHistoryFenceInput, fence: RootTaskHistoryFence,
  lock: RootTaskHistoryChronologyLock, scopeKey: string, outcome: Outcome): Promise<boolean> {
  const { userId, sessionId: currentSession, turnId: currentTurn } = input.lease
  const { sourceTurnId: turnId, sourceRootTaskId: rootTaskId, terminalWitnessEventId, terminalXid8, terminalSequence } = outcome
  if (outcome.sourceSessionDiffers !== true || turnId === currentTurn || rootTaskId === input.rootTaskId
    || !terminalWitnessEventId || parseRootTaskHistoryChronologyXid8(terminalXid8) === undefined) return false

  const result = await client.query<Locator>(`SELECT turn."sessionId" AS "retainedSourceSessionId", turn."terminalEventId" AS "retainedTerminalEventId"
    FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = $3
    WHERE turn."id" = $1 AND turn."rootTaskId" = $2 AND turn."userId" = $3 AND turn."sessionId" <> $4
      AND session."status" NOT IN ('aborted', 'archived') AND turn."status" IN ('completed', 'failed', 'interrupted')
      AND turn."terminalWitnessEventId" = $5 AND turn."terminalWitnessXid8" = $6::xid8 LIMIT 2`,
  [turnId, rootTaskId, userId, currentSession, terminalWitnessEventId, terminalXid8])
  const locator = result.rows[0]
  if (result.rows.length !== 1 || !locator?.retainedSourceSessionId || locator.retainedSourceSessionId === currentSession
    || !locator.retainedTerminalEventId) return false

  const { retainedSourceSessionId: sessionId, retainedTerminalEventId } = locator
  const proof = await readRootTaskHistoryEligibleSource(client, { userId, sessionId, turnId, rootTaskId }, lock, SEMANTICS)
  if (proof.status !== "proved") return false
  const source = proof.source
  if (source.userId !== userId || source.sessionId !== sessionId || source.turnId !== turnId || source.rootTaskId !== rootTaskId
    || source.terminalEventId !== retainedTerminalEventId || source.witnessEventId !== terminalWitnessEventId || source.xid8 !== terminalXid8
    || source.scopeKey !== scopeKey || source.semanticsVersion !== SEMANTICS) return false

  const row = await readRootTaskHistorySourceCandidateRow(client, source, currentTurn)
  const candidate = row && validateRootTaskHistoryCandidate(row, input, fence)
  return Boolean(row && candidate?.terminalSequence === terminalSequence
    && await terminalHistorySourcePreservesLocationScope(client, source, terminalSequence, row.input))
}

/** Rechecks only retained explicit sources in the authenticated Builder transaction. */
export async function revalidateRootTaskHistoryCertifiedReplay(client: pg.PoolClient,
  input: RootTaskHistoryFenceInput, fence: RootTaskHistoryFence, lock: RootTaskHistoryChronologyLock,
  outcomes: readonly Outcome[]): Promise<readonly Outcome[]> {
  if (input.crossSessionRootTaskHistoryEnabled !== true || input.explicitObjectiveHistoryEnabled !== true
    || fence.currentOrigin !== EXPLICIT_OBJECTIVE_HISTORY_ORIGIN || !outcomes.length) return []
  await assertRootTaskHistoryChronologyTransaction(client, input.lease.userId, lock)
  const scopeKey = rootTaskHistoryEligibleScopeKey({ objectiveDigest: fence.objectiveDigest, canonicalOrigin: fence.currentOrigin,
    scheduledCriteria: null, semanticsVersion: SEMANTICS })
  const eligible: Outcome[] = []
  for (const outcome of outcomes) {
    await requireCommand(client, `SAVEPOINT ${SAVEPOINT}`, "SAVEPOINT")
    let matches = false
    let sourceReadFailed = false
    let sourceReadError: unknown
    try {
      const read = await withBoundCertifiedSourceLock(client, async (): Promise<ReplayRead> => {
        try {
          const matched = await sourceMatches(client, input, fence, lock, scopeKey, outcome)
          return matched ? { status: "exact" } : { status: "unavailable" }
        } catch (error: unknown) {
          sourceReadFailed = true
          sourceReadError = error
          throw error
        }
      })
      matches = read.status === "read" && read.value.status === "exact"
    } catch (error: unknown) {
      if (!sourceReadFailed || error !== sourceReadError) throw error
      /* Preserve the prior per-source unreadable-evidence behavior. */
    }
    if (!matches) await requireCommand(client, `ROLLBACK TO SAVEPOINT ${SAVEPOINT}`, "ROLLBACK")
    await requireCommand(client, `RELEASE SAVEPOINT ${SAVEPOINT}`, "RELEASE")
    if (matches) eligible.push(outcome)
  }
  return eligible
}
