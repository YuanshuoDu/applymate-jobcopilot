import type pg from "pg"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "@jobcopilot/shared"
import { isRootTaskHistoryCoverageSemanticsVersion } from "./root-task-history-origin.js"
import {
  type RootTaskHistoryChronologyLock, type RootTaskHistoryChronologyOwner,
} from "./root-task-history-chronology-witness.js"
import { insertRootTaskHistoryEligibleRunCandidate } from "./root-task-history-eligible-run-insert.js"
import {
  readRootTaskHistoryEligibleSource, type RootTaskHistoryEligibleSourceIncompatibility,
} from "./root-task-history-eligible-window-source.js"
import { readRootTaskHistoryEligibleSourceGeneration } from "./root-task-history-eligible-generation.js"
import { isRootTaskHistoryEligibleSourceGeneration } from "./root-task-history-eligible-directory-generation.js"

type Queryable = Pick<pg.PoolClient, "query">
type Incompatibility = RootTaskHistoryEligibleSourceIncompatibility | "generation_unavailable" | "generation_mismatch"
type InsertResult =
  | { status: "inserted" | "exact" | "ineligible" }
  | { status: "incompatible"; reason: Incompatibility }

/** Projects one exact historical position inside the caller's owner-chronology-locked transaction. */
export async function insertRootTaskHistoryEligibleCandidate(client: Queryable, owner: RootTaskHistoryChronologyOwner,
  lock: RootTaskHistoryChronologyLock, expectedSourceGeneration?: string,
  semanticsVersion: number = OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION): Promise<InsertResult> {
  if (!isRootTaskHistoryCoverageSemanticsVersion(semanticsVersion)) return { status: "incompatible", reason: "invalid_scope" }
  if ((expectedSourceGeneration !== undefined || semanticsVersion !== OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION)
    && !isRootTaskHistoryEligibleSourceGeneration(expectedSourceGeneration)) return { status: "incompatible", reason: "generation_mismatch" }
  const proof = await readRootTaskHistoryEligibleSource(client, owner, lock, semanticsVersion)
  if (proof.status !== "proved") return proof
  if (proof.source.userId !== owner.userId || proof.source.semanticsVersion !== semanticsVersion) {
    return { status: "incompatible", reason: "invalid_scope" }
  }

  const generation = await readRootTaskHistoryEligibleSourceGeneration(client, { userId: proof.source.userId,
    semanticsVersion: proof.source.semanticsVersion })
  if (generation.status === "absent") return { status: "incompatible", reason: "generation_unavailable" }
  if (expectedSourceGeneration !== undefined && expectedSourceGeneration !== generation.generation) {
    return { status: "incompatible", reason: "generation_mismatch" }
  }
  const candidate = { ...proof.source, sourceGeneration: generation.generation }
  return { status: await insertRootTaskHistoryEligibleRunCandidate(client, candidate) }
}
