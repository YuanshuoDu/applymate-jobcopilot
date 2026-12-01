import { Prisma } from "@prisma/client"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, ROOT_TASK_HISTORY_CHRONOLOGY_LOCK_NAMESPACE } from "@jobcopilot/shared"

const MAX_BIGINT = BigInt("9223372036854775807")
const MAX_XID8 = BigInt("18446744073709551615")
const TX = Symbol("root-task-history-session-exit-transaction")
const CONSUMED_FENCES = new WeakSet<object>()
type SessionRow = Readonly<{ id: string; userId: string; status: string; source: string }>
type GenerationRow = Readonly<{ generation: unknown }>
type TransactionRow = Readonly<{ transaction_id?: unknown }>
type LockRow = Readonly<{ lock_acquired?: unknown }>
export type RootTaskHistorySessionExitFence = Readonly<SessionRow & {
  generation: bigint | null
  semanticsVersion: number
  transactionId: string | null
  readonly [TX]: Prisma.TransactionClient
}>

function conflict(): Error { return new Error("root_task_history_session_invalidation_conflict") }
function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value && !value.includes("\0")
}
function generationValue(value: unknown): bigint {
  if (typeof value !== "bigint" || value < BigInt(1) || value > MAX_BIGINT) throw conflict()
  return value
}
function parseTransactionId(rows: unknown): string {
  if (!Array.isArray(rows) || rows.length !== 1) throw conflict()
  const row: unknown = rows[0]
  if (!row || typeof row !== "object" || Array.isArray(row)) throw conflict()
  const value = (row as TransactionRow).transaction_id
  if (typeof value !== "string" || !/^[1-9][0-9]{0,19}$/.test(value) || BigInt(value) > MAX_XID8) throw conflict()
  return value
}
function verifyLockResult(rows: unknown): void {
  if (!Array.isArray(rows) || rows.length !== 1) throw conflict()
  const row: unknown = rows[0]
  if (!row || typeof row !== "object" || Array.isArray(row) || typeof (row as LockRow).lock_acquired !== "string") throw conflict()
}
async function currentTransactionId(tx: Prisma.TransactionClient): Promise<string> {
  return parseTransactionId(await tx.$queryRaw<unknown[]>(Prisma.sql`SELECT pg_current_xact_id()::text AS transaction_id`))
}

/** Locks the exact owner generation and Session on the same transaction, in chronology order. */
export async function lockRootTaskHistorySessionExit(tx: Prisma.TransactionClient, scope: {
  userId: string; sessionId: string
}): Promise<RootTaskHistorySessionExitFence | null> {
  if (!nonEmpty(scope.userId) || !nonEmpty(scope.sessionId)) throw conflict()
  const lockRows = await tx.$queryRaw<unknown[]>(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(
    ${ROOT_TASK_HISTORY_CHRONOLOGY_LOCK_NAMESPACE}::text || ${scope.userId}::text, 0))::text AS lock_acquired`)
  verifyLockResult(lockRows)
  const generations = await tx.$queryRaw<GenerationRow[]>(Prisma.sql`
    SELECT "generation" FROM "agent_root_history_eligible_source_generations"
    WHERE "userId" = ${scope.userId} AND "semanticsVersion" = ${OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION}
    FOR UPDATE
  `)
  if (generations.length > 1) throw conflict()
  const generation = generations.length === 1 ? generationValue(generations[0]?.generation) : null
  const sessions = await tx.$queryRaw<SessionRow[]>(Prisma.sql`
    SELECT "id", "userId", "status", "source" FROM "agent_sessions"
    WHERE "id" = ${scope.sessionId} AND "userId" = ${scope.userId}
    FOR UPDATE
  `)
  if (sessions.length === 0) return null
  const session = sessions[0]
  if (sessions.length !== 1 || !session || session.id !== scope.sessionId || session.userId !== scope.userId
    || !nonEmpty(session.status) || !nonEmpty(session.source)) throw conflict()
  const eligible = generation !== null && session.status !== "aborted" && session.status !== "archived"
  const transactionId = eligible ? await currentTransactionId(tx) : null
  return Object.freeze({ ...session, generation, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, transactionId, [TX]: tx })
}

/** Bumps only after one successful eligible source mutation; absence never initializes a generation. */
export async function advanceRootTaskHistorySessionExitGeneration(
  tx: Prisma.TransactionClient,
  fence: RootTaskHistorySessionExitFence,
  mutationCount: number,
): Promise<void> {
  if (fence[TX] !== tx || CONSUMED_FENCES.has(fence) || !Number.isSafeInteger(mutationCount) || mutationCount < 0 || mutationCount > 1) throw conflict()
  CONSUMED_FENCES.add(fence)
  if (mutationCount === 0 || fence.status === "aborted" || fence.status === "archived" || fence.generation === null) return
  if (fence.generation >= MAX_BIGINT) throw conflict()
  if (!fence.transactionId || await currentTransactionId(tx) !== fence.transactionId) throw conflict()
  const changed = await tx.$executeRaw(Prisma.sql`
    UPDATE "agent_root_history_eligible_source_generations"
    SET "generation" = "generation" + 1
    WHERE "userId" = ${fence.userId} AND "semanticsVersion" = ${fence.semanticsVersion}
      AND "generation" = ${fence.generation}
  `)
  if (changed !== 1) throw conflict()
}
