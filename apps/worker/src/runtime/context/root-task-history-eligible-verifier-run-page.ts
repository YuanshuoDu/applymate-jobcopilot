import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { assertRootTaskHistoryChronologyTransaction, type RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import { compareRootTaskHistoryEligibleCursors } from "./root-task-history-eligible-directory-generation.js"
import { readRootTaskHistoryEligibleSourceGeneration } from "./root-task-history-eligible-generation.js"
import {
  decodeVerifierPageInput, decodeVerifierRunCursor, type RootTaskHistoryEligibleVerifierInput,
  type RootTaskHistoryEligibleVerifierRunCursor,
} from "./root-task-history-eligible-verifier-page-codec.js"
import { readRootTaskHistoryEligibleVerifierRunPage } from "./root-task-history-eligible-verifier-pages.js"
import {
  readRootTaskHistoryVerifierPriorRun, verifyRootTaskHistoryVerifierRunEndpoints,
} from "./root-task-history-eligible-verifier-run-membership.js"

type Queryable = Pick<pg.PoolClient, "query">
type Cursor = RootTaskHistoryEligibleVerifierRunCursor
export type RootTaskHistoryVerifiedRunPage = Readonly<{
  verifiedCount: number; hasMore: boolean; nextCursor: Cursor | null
}>

export class RootTaskHistoryRunVerificationIntegrityError extends TurnEngineError {
  constructor() {
    super("persistence_conflict", "root_task_history_run_verification_integrity_conflict")
  }
}

const TRANSIENT_SQLSTATES = new Set(["40001", "40P01", "55P03", "57014"])

/** Proves one ordered run page inside the caller's owner chronology transaction. */
export async function verifyRootTaskHistoryEligibleRunPage(client: Queryable,
  input: RootTaskHistoryEligibleVerifierInput<Cursor>, lock: RootTaskHistoryChronologyLock, limit?: number,
): Promise<RootTaskHistoryVerifiedRunPage> {
  try {
    const { scope, after } = decodeVerifierPageInput(input, decodeVerifierRunCursor)
    const page = await readRootTaskHistoryEligibleVerifierRunPage(client, { ...scope, after }, lock, limit)
    let previous = after && await readRootTaskHistoryVerifierPriorRun(client, after)
    if (previous) await verifyRootTaskHistoryVerifierRunEndpoints(client, previous)
    for (const run of page.rows) {
      if (previous && previous.scopeKey === run.scopeKey && previous.sessionId === run.sessionId
        && compareRootTaskHistoryEligibleCursors(
          { ...previous.newest, sourceGeneration: previous.sourceGeneration }, { ...run.oldest, sourceGeneration: run.sourceGeneration },
        ) >= 0) {
        throw new RootTaskHistoryRunVerificationIntegrityError()
      }
      await verifyRootTaskHistoryVerifierRunEndpoints(client, run)
      previous = run
    }
    await assertRootTaskHistoryChronologyTransaction(client, scope.userId, lock)
    const generation = await readRootTaskHistoryEligibleSourceGeneration(client, scope)
    if (generation.status !== "exact" || generation.generation !== scope.sourceGeneration) {
      throw new RootTaskHistoryRunVerificationIntegrityError()
    }
    return Object.freeze({
      verifiedCount: page.rows.length, hasMore: page.hasMore, nextCursor: page.nextCursor && Object.freeze(page.nextCursor),
    })
  } catch (error) {
    if (error instanceof RootTaskHistoryRunVerificationIntegrityError) throw error
    if (error instanceof TurnEngineError && error.code === "persistence_conflict") {
      throw new RootTaskHistoryRunVerificationIntegrityError()
    }
    const code = error instanceof Error && "code" in error ? error.code : undefined
    if (typeof code === "string" && TRANSIENT_SQLSTATES.has(code)) {
      throw Object.assign(new Error("root_task_history_run_verification_sql_transient"), { code })
    }
    throw new TurnEngineError("persistence_conflict", "root_task_history_run_verification_unavailable")
  }
}
