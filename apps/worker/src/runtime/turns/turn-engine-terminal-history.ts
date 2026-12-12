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
import { EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION } from "../context/root-task-history-origin.js"
import {
  prepareRootTaskHistoryEligibleTerminalMaintenance, type RootTaskHistoryEligibleTerminalMaintenanceResult,
  type RootTaskHistoryTerminalWitnessEvidence,
} from "../context/root-task-history-eligible-terminal-maintenance.js"
import {
  prepareExplicitObjectiveTerminalBuildRefresh, stageExplicitObjectiveTerminalBuildRefresh,
  type ExplicitObjectiveTerminalBuildRefresh,
} from "./explicit-objective-terminal-build-refresh.js"
import { TurnEngineError } from "./turn-engine-output.js"
import type { TurnEngineEvent } from "./turn-engine-types.js"

export type { RootTaskHistoryTerminalWitnessEvidence } from "../context/root-task-history-eligible-terminal-maintenance.js"

export type TerminalLocatorOptIn =
  | Readonly<{ persistTerminalLocator: true; persistEligibleCandidate?: true; maintainEligibleDirectory?: never;
      maintainExplicitObjectiveDirectory?: never; refreshExplicitObjectiveBuild?: never }>
  | Readonly<{ persistTerminalLocator: true; persistEligibleCandidate?: never; maintainEligibleDirectory: true;
      maintainExplicitObjectiveDirectory?: true; refreshExplicitObjectiveBuild?: true }>

type TerminalHistoryMaintenance =
  | Readonly<{ status: "dormant" }>
  | Readonly<{ status: "prepared"; maintain: () => Promise<RootTaskHistoryEligibleTerminalMaintenanceResult | void>
    maintainSuccessful?: () => Promise<RootTaskHistoryEligibleTerminalMaintenanceResult | void>
    maintainWithoutFreshWitness?: (evidence: RootTaskHistoryTerminalWitnessEvidence) => Promise<void> }>

function candidateConflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history candidate source could not be verified.")
}

function maintenanceRequested(options?: TerminalLocatorOptIn): boolean {
  const candidate = options?.persistEligibleCandidate === true
  const maintenance = options?.maintainEligibleDirectory === true
  const explicit = options?.maintainExplicitObjectiveDirectory
  const refresh = options?.refreshExplicitObjectiveBuild
  if ((candidate && maintenance) || (maintenance && options?.persistTerminalLocator !== true)
    || (refresh !== undefined && (refresh !== true || options?.maintainExplicitObjectiveDirectory !== true))
    || (explicit !== undefined && (explicit !== true || !maintenance))) throw candidateConflict()
  return maintenance
}

/** Captures the dormant admission before the terminal caller locks Session, Turn or Root rows. */
export async function prepareSuccessfulRootTerminalMaintenance(client: Pick<pg.PoolClient, "query">,
  owner: RootTaskHistoryChronologyOwner, lock: RootTaskHistoryChronologyLock,
  options?: TerminalLocatorOptIn, successfulTerminalCommit = false): Promise<TerminalHistoryMaintenance | undefined> {
  if (!maintenanceRequested(options)) return undefined
  const scope = Object.freeze({ userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId })
  const buildRefresh = successfulTerminalCommit && options?.refreshExplicitObjectiveBuild === true
    ? await prepareExplicitObjectiveTerminalBuildRefresh(client, scope, lock) : undefined
  const ordinary = await prepareRootTaskHistoryEligibleTerminalMaintenance(client, scope, lock)
  if (options?.maintainExplicitObjectiveDirectory !== true) return ordinary
  const explicit = await prepareRootTaskHistoryEligibleTerminalMaintenance(client, scope, lock,
    EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION)
  if (explicit.status === "dormant") return ordinary
  const maintain = async (successful: boolean) => {
    if (ordinary.status === "prepared") await ordinary.maintain()
    const result = await explicit.maintain()
    if (successful && buildRefresh) {
      await stageExplicitObjectiveTerminalBuildRefresh(client, scope, lock, buildRefresh, result)
    }
    return result
  }
  return Object.freeze({ status: "prepared",
    maintain: () => maintain(false),
    ...(buildRefresh ? { maintainSuccessful: () => maintain(true) } : {}),
    maintainWithoutFreshWitness: async (evidence: RootTaskHistoryTerminalWitnessEvidence) => { await explicit.maintain(evidence) },
  })
}

export async function persistSuccessfulRootTerminalHistory(
  client: pg.PoolClient,
  { userId, sessionId, turnId, rootTaskId }: RootTaskHistoryChronologyOwner,
  terminalEvent: Pick<TurnEngineEvent, "id" | "type"> | undefined,
  chronologyLock: RootTaskHistoryChronologyLock,
  committed: boolean,
  locatorOptions?: TerminalLocatorOptIn,
  terminalMaintenance?: TerminalHistoryMaintenance,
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
    if (terminalMaintenance.status === "prepared") {
      if (terminalMaintenance.maintainSuccessful) await terminalMaintenance.maintainSuccessful()
      else await terminalMaintenance.maintain()
    }
  }
  return true
}
