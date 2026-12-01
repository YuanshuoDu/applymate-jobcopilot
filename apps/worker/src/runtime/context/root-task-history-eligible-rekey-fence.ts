import { Buffer } from "node:buffer"
import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { acquireRootTaskHistoryChronologyLock, type RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import { bumpRootTaskHistoryEligibleSourceGeneration, readRootTaskHistoryEligibleSourceGeneration } from "./root-task-history-eligible-generation.js"
import { isEligibleHistoryIdentifier } from "./root-task-history-eligible-run-insert.js"

type Queryable = Pick<pg.PoolClient, "query">
type OwnerLock = Readonly<{ userId: string; lock: RootTaskHistoryChronologyLock }>
const MAX_PAGE_OWNERS = 100

function conflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history rekey fence could not be verified.")
}

function bytewiseOwners(userIds: readonly string[]): string[] {
  if (userIds.length > MAX_PAGE_OWNERS) throw conflict()
  const owners = [...new Set(userIds)]
  for (const userId of owners) {
    if (!isEligibleHistoryIdentifier(userId) || Buffer.from(userId, "utf8").toString("utf8") !== userId) throw conflict()
  }
  return owners.sort((left, right) => Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")))
}

/** Locks every page owner first; absent generations remain absent but are ordered against build startup. */
export async function invalidateRootTaskHistoryEligibleRekeyFence(client: Queryable, userIds: readonly string[]): Promise<void> {
  const owners = bytewiseOwners(userIds), locks: OwnerLock[] = []
  for (const userId of owners) locks.push({ userId, lock: await acquireRootTaskHistoryChronologyLock(client, userId) })
  for (const { userId, lock } of locks) {
    const scope = { userId, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }
    const generation = await readRootTaskHistoryEligibleSourceGeneration(client, scope)
    if (generation.status === "exact") await bumpRootTaskHistoryEligibleSourceGeneration(client, scope, lock)
  }
}
