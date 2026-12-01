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
import {
  prepareRootTaskHistoryEligibleTerminalMaintenance, type RootTaskHistoryEligibleTerminalPreparation,
} from "../context/root-task-history-eligible-terminal-maintenance.js"
import { TurnEngineError } from "./turn-engine-output.js"
import type { TurnEngineEvent } from "./turn-engine-types.js"

export type TerminalLocatorOptIn =
  | Readonly<{ persistTerminalLocator: true; persistEligibleCandidate?: true; maintainEligibleDirectory?: never }>
  | Readonly<{ persistTerminalLocator: true; persistEligibleCandidate?: never; maintainEligibleDirectory: true }>

function candidateConflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history candidate source could not be verified.")
}

function maintenanceRequested(options?: TerminalLocatorOptIn): boolean {
  const candidate = options?.persistEligibleCandidate === true
  const maintenance = options?.maintainEligibleDirectory === true
  if ((candidate && maintenance) || (maintenance && options?.persistTerminalLocator !== true)) throw candidateConflict()
  return maintenance
}

/** Captures the dormant admission before the terminal caller locks Session, Turn or Root rows. */
export async function prepareSuccessfulRootTerminalMaintenance(client: Pick<pg.PoolClient, "query">,
  owner: RootTaskHistoryChronologyOwner, lock: RootTaskHistoryChronologyLock,
  options?: TerminalLocatorOptIn): Promise<RootTaskHistoryEligibleTerminalPreparation | undefined> {
  if (!maintenanceRequested(options)) return undefined
  const scope = Object.freeze({ userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId })
  return prepareRootTaskHistoryEligibleTerminalMaintenance(client, scope, lock)
}

export async function persistSuccessfulRootTerminalHistory(
  client: pg.PoolClient,
  { userId, sessionId, turnId, rootTaskId }: RootTaskHistoryChronologyOwner,
  terminalEvent: Pick<TurnEngineEvent, "id" | "type"> | undefined,
  chronologyLock: RootTaskHistoryChronologyLock,
  committed: boolean,
  locatorOptions?: TerminalLocatorOptIn,
  terminalMaintenance?: RootTaskHistoryEligibleTerminalPreparation,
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
  if (maintenanceRequested(locatorOptions)) {
    if (!terminalMaintenance) throw candidateConflict()
    if (terminalMaintenance.status === "prepared") await terminalMaintenance.maintain()
  }
  return true
}
