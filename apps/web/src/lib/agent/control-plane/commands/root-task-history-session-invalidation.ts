import { Prisma } from "@prisma/client"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, ROOT_TASK_HISTORY_CHRONOLOGY_LOCK_NAMESPACE } from "@jobcopilot/shared"

// Coverage 3 is the separately certified explicit Objective domain.
const EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION = 3
const COVERED_SEMANTICS_VERSIONS = [
  OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION,
] as const
const MAX_BIGINT = BigInt("9223372036854775807")
const MAX_XID8 = BigInt("18446744073709551615")
const TX = Symbol("root-task-history-session-exit-transaction")
const CONSUMED_FENCES = new WeakSet<object>()
type SessionRow = Readonly<{ id: string; userId: string; status: string; source: string }>
type GenerationRow = Readonly<{ userId?: unknown; semanticsVersion?: unknown; generation?: unknown }>
type LockedGeneration = Readonly<{ semanticsVersion: (typeof COVERED_SEMANTICS_VERSIONS)[number]; generation: bigint }>
type TransactionRow = Readonly<{ transaction_id?: unknown }>
type LockRow = Readonly<{ lock_acquired?: unknown }>
export type RootTaskHistorySessionExitFence = Readonly<SessionRow & {
  generations: readonly LockedGeneration[]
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
function parseLockedGenerations(rows: unknown, userId: string): readonly LockedGeneration[] {
  if (!Array.isArray(rows) || rows.length > COVERED_SEMANTICS_VERSIONS.length) throw conflict()
  const generations: LockedGeneration[] = []
  let previousVersion = 0
  for (const entry of rows) {
    const row: unknown = entry
    if (!row || typeof row !== "object" || Array.isArray(row)) throw conflict()
    const { userId: owner, semanticsVersion, generation } = row as GenerationRow
    if (owner !== userId || (semanticsVersion !== OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION
      && semanticsVersion !== EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION)
      || semanticsVersion <= previousVersion) throw conflict()
    generations.push(Object.freeze({ semanticsVersion, generation: generationValue(generation) }))
    previousVersion = semanticsVersion
  }
  return Object.freeze(generations)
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

/** Locks the owner, existing coverage generations in domain order, and the exact Session. */
export async function lockRootTaskHistorySessionExit(tx: Prisma.TransactionClient, scope: {
  userId: string; sessionId: string
}): Promise<RootTaskHistorySessionExitFence | null> {
  if (!nonEmpty(scope.userId) || !nonEmpty(scope.sessionId)) throw conflict()
  const lockRows = await tx.$queryRaw<unknown[]>(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(
    ${ROOT_TASK_HISTORY_CHRONOLOGY_LOCK_NAMESPACE}::text || ${scope.userId}::text, 0))::text AS lock_acquired`)
  verifyLockResult(lockRows)
  const rows = await tx.$queryRaw<unknown[]>(Prisma.sql`
    SELECT "userId", "semanticsVersion", "generation" FROM "agent_root_history_eligible_source_generations"
    WHERE "userId" = ${scope.userId} AND "semanticsVersion" IN (${Prisma.join(COVERED_SEMANTICS_VERSIONS)})
    ORDER BY "semanticsVersion" ASC
    FOR UPDATE
  `)
  const generations = parseLockedGenerations(rows, scope.userId)
  const sessions = await tx.$queryRaw<SessionRow[]>(Prisma.sql`
    SELECT "id", "userId", "status", "source" FROM "agent_sessions"
    WHERE "id" = ${scope.sessionId} AND "userId" = ${scope.userId}
    FOR UPDATE
  `)
  if (sessions.length === 0) return null
  const session = sessions[0]
  if (sessions.length !== 1 || !session || session.id !== scope.sessionId || session.userId !== scope.userId
    || !nonEmpty(session.status) || !nonEmpty(session.source)) throw conflict()
  const eligible = generations.length > 0 && session.status !== "aborted" && session.status !== "archived"
  const transactionId = eligible ? await currentTransactionId(tx) : null
  return Object.freeze({ ...session, generations, transactionId, [TX]: tx })
}

/** Advances each locked domain after one successful eligible source mutation. */
export async function advanceRootTaskHistorySessionExitGeneration(
  tx: Prisma.TransactionClient,
  fence: RootTaskHistorySessionExitFence,
  mutationCount: number,
): Promise<void> {
  if (fence?.[TX] !== tx || CONSUMED_FENCES.has(fence) || !Number.isSafeInteger(mutationCount) || mutationCount < 0 || mutationCount > 1) throw conflict()
  CONSUMED_FENCES.add(fence)
  if (mutationCount === 0 || fence.status === "aborted" || fence.status === "archived" || fence.generations.length === 0) return
  if (fence.generations.some(({ generation }) => generation >= MAX_BIGINT)) throw conflict()
  if (!fence.transactionId || await currentTransactionId(tx) !== fence.transactionId) throw conflict()
  for (const { semanticsVersion, generation } of fence.generations) {
    const changed = await tx.$executeRaw(Prisma.sql`
      UPDATE "agent_root_history_eligible_source_generations"
      SET "generation" = "generation" + 1
      WHERE "userId" = ${fence.userId} AND "semanticsVersion" = ${semanticsVersion}
        AND "generation" = ${generation}
    `)
    if (changed !== 1) throw conflict()
  }
}
