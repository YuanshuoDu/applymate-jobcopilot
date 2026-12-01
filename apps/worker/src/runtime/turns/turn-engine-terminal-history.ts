import type pg from "pg"
import { lockLinkedRootTerminalGraph } from "../context/root-task-history-chronology-locator.js"
import { insertRootTaskHistoryEligibleCandidate } from "../context/root-task-history-eligible-window-insert.js"
import {
  appendRootTaskHistoryChronologyWitness,
  readRootTaskHistoryChronologyWitness,
  type RootTaskHistoryChronologyLock,
  type RootTaskHistoryChronologyOwner,
  type RootTaskHistoryChronologyWitnessInput,
} from "../context/root-task-history-chronology-witness.js"
import { updateRootObjectiveHistoryProjection } from "../context/objective-history-projection.js"
import { TurnEngineError } from "./turn-engine-output.js"
import type { TurnEngineEvent } from "./turn-engine-types.js"

export type TerminalLocatorOptIn = Readonly<{ persistTerminalLocator: true; persistEligibleCandidate?: true }>

function candidateConflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history candidate source could not be verified.")
}

export async function persistSuccessfulRootTerminalHistory(
  client: pg.PoolClient,
  { userId, sessionId, turnId, rootTaskId }: RootTaskHistoryChronologyOwner,
  terminalEvent: Pick<TurnEngineEvent, "id" | "type"> | undefined,
  chronologyLock: RootTaskHistoryChronologyLock,
  committed: boolean,
  locatorOptions?: TerminalLocatorOptIn,
): Promise<boolean> {
  if (!terminalEvent || terminalEvent.type !== "turn.completed") return false
  const scope = { userId, sessionId, turnId, rootTaskId }
  if (!await updateRootObjectiveHistoryProjection(client, scope, { terminalEventId: terminalEvent.id })) return false

  const chronologyInput: RootTaskHistoryChronologyWitnessInput = {
    ...scope, boundary: "root_terminal", boundaryEventId: terminalEvent.id,
  }
  if (committed) {
    await readRootTaskHistoryChronologyWitness(client, chronologyInput)
    return true
  }

  const graphLocked = locatorOptions?.persistTerminalLocator === true
    && await lockLinkedRootTerminalGraph(client, { ...scope, status: "completed" })
  // Preserve the fresh-commit conflict if a witness already exists.
  const locator = graphLocked && !await readRootTaskHistoryChronologyWitness(client, chronologyInput) ? locatorOptions : undefined
  await appendRootTaskHistoryChronologyWitness(client, chronologyInput, chronologyLock, locator)
  if (locatorOptions?.persistEligibleCandidate === true) {
    const candidate = await insertRootTaskHistoryEligibleCandidate(client, scope, chronologyLock)
    switch (candidate.status) {
      case "inserted":
      case "exact":
      case "ineligible":
        break
      case "incompatible":
      default:
        throw candidateConflict()
    }
  }
  return true
}
