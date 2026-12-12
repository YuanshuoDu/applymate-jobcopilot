import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import type { RootTaskHistoryChronologyOwner } from "./root-task-history-chronology-witness.js"
import type { RootTaskHistoryEligibleSourceTuple } from "./root-task-history-eligible-window-source.js"
import { readRootTaskHistoryVerifierContainingRun, readRootTaskHistoryVerifierPriorCandidate } from "./root-task-history-eligible-verifier-run-membership.js"
import { EXPLICIT_OBJECTIVE_TURN_FILTER_VALUES, rootTaskHistoryExplicitObjectiveTurnPredicate } from "./root-task-history-origin.js"

type Client = Pick<pg.PoolClient, "query">
type Candidate = RootTaskHistoryEligibleSourceTuple & Readonly<{ sourceGeneration: string }>
const RELEVANCE = `SELECT (session."status" NOT IN ('aborted', 'archived')
    AND ${rootTaskHistoryExplicitObjectiveTurnPredicate("$5", "$6")}) IS TRUE AS "relevant"
  FROM "agent_turns" AS turn
  JOIN "agent_sessions" AS session ON session."id"=turn."sessionId" AND session."userId"=turn."userId"
  WHERE turn."userId"=$1 AND turn."sessionId"=$2 AND turn."id"=$3 AND turn."rootTaskId"=$4
    AND turn."status" IN ('completed', 'failed', 'interrupted') LIMIT 2`

function conflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Explicit Objective terminal history could not be verified.")
}

/** Separates a missing source proof from an irrelevant terminal in the caller's locked transaction. */
export async function isRelevantExplicitObjectiveTerminal(client: Client, owner: RootTaskHistoryChronologyOwner): Promise<boolean> {
  const result = await client.query<{ relevant: boolean }>(RELEVANCE,
    [owner.userId, owner.sessionId, owner.turnId, owner.rootTaskId, ...EXPLICIT_OBJECTIVE_TURN_FILTER_VALUES])
  const relevant = result.rows[0]?.relevant
  if (result.rowCount !== 1 || result.rows.length !== 1 || typeof relevant !== "boolean") throw conflict()
  return relevant
}

/** Reuses C8's exact natural-key, containing-run and endpoint checks after the incremental write. */
export async function verifyExplicitObjectiveTerminalMembership(client: Client, candidate: Candidate): Promise<void> {
  const stored = await readRootTaskHistoryVerifierPriorCandidate(client, candidate)
  if (stored.sessionId !== candidate.sessionId || stored.rootTaskId !== candidate.rootTaskId) throw conflict()
  await readRootTaskHistoryVerifierContainingRun(client, stored)
}
