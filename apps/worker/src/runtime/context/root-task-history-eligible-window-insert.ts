import type pg from "pg"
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

/** Projects one ordinary historical position inside the caller's owner-chronology-locked transaction. */
export async function insertRootTaskHistoryEligibleCandidate(client: Queryable, owner: RootTaskHistoryChronologyOwner,
  lock: RootTaskHistoryChronologyLock, expectedSourceGeneration?: string): Promise<InsertResult> {
  if (expectedSourceGeneration !== undefined && !isRootTaskHistoryEligibleSourceGeneration(expectedSourceGeneration)) {
    return { status: "incompatible", reason: "generation_mismatch" }
  }
  const proof = await readRootTaskHistoryEligibleSource(client, owner, lock)
  if (proof.status !== "proved") return proof

  const generation = await readRootTaskHistoryEligibleSourceGeneration(client, { userId: proof.source.userId,
    semanticsVersion: proof.source.semanticsVersion })
  if (generation.status === "absent") return { status: "incompatible", reason: "generation_unavailable" }
  if (expectedSourceGeneration !== undefined && expectedSourceGeneration !== generation.generation) {
    return { status: "incompatible", reason: "generation_mismatch" }
  }
  const candidate = { ...proof.source, sourceGeneration: generation.generation }
  return { status: await insertRootTaskHistoryEligibleRunCandidate(client, candidate) }
}
