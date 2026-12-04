import { describe, expect, it, vi } from "vitest"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, ROOT_TASK_HISTORY_CHRONOLOGY_LOCK_NAMESPACE } from "@jobcopilot/shared"
import type { Prisma } from "@prisma/client"
import { advanceRootTaskHistorySessionExitGeneration, lockRootTaskHistorySessionExit } from "./root-task-history-session-invalidation"

type Session = { id: string; userId: string; status: string; source: string }
function makeTransaction(options: { generation?: bigint | null; session?: Session | null; updateCount?: number; transactionIds?: unknown[]; lockResult?: unknown }) {
  const order: string[] = []
  let generation = options.generation ?? null
  const transactionIds = [...(options.transactionIds ?? ["17", "17"])]
  const tx = {
    $queryRaw: vi.fn(async (query: unknown) => {
      const sql = ((query as { strings?: readonly string[] }).strings ?? []).join(" ")
      if (sql.includes("pg_advisory_xact_lock")) { order.push("owner-lock"); return options.lockResult ?? [{ lock_acquired: "" }] }
      if (sql.includes("pg_current_xact_id()::text AS transaction_id")) {
        order.push(transactionIds.length === 2 ? "transaction-id-capture" : "transaction-id-verify")
        return [{ transaction_id: transactionIds.shift() }]
      }
      if (sql.includes('"agent_root_history_eligible_source_generations"')) {
        order.push("generation-lock")
        return generation === null ? [] : [{ generation }]
      }
      if (sql.includes('FROM "agent_sessions"')) { order.push("session-lock"); return options.session ? [options.session] : [] }
      throw new Error("unexpected_history_invalidation_query")
    }),
    $executeRaw: vi.fn(async (query: unknown) => {
      const sql = ((query as { strings?: readonly string[] }).strings ?? []).join(" ")
      if (!sql.includes('UPDATE "agent_root_history_eligible_source_generations"')) throw new Error("unexpected_history_invalidation_write")
      order.push("generation-bump")
      if (options.updateCount !== undefined) return options.updateCount
      generation = (generation ?? BigInt(0)) + BigInt(1)
      return 1
    }),
  }
  return { tx: tx as unknown as Prisma.TransactionClient, raw: tx, order, generation: () => generation }
}
const scope = { userId: "owner-1", sessionId: "session-1" }
const activeSession = { id: scope.sessionId, userId: scope.userId, status: "running", source: "user" }
function values(query: unknown): readonly unknown[] { return (query as { values?: readonly unknown[] }).values ?? [] }

describe("Root history Session exit invalidation", () => {
  it("locks the shared owner key, generation, and exact Session before one post-mutation CAS bump", async () => {
    const fake = makeTransaction({ generation: BigInt(7), session: activeSession })
    const fence = await lockRootTaskHistorySessionExit(fake.tx, scope)
    expect(fence).not.toBeNull()
    await advanceRootTaskHistorySessionExitGeneration(fake.tx, fence!, 1)
    expect(fake.order).toEqual(["owner-lock", "generation-lock", "session-lock", "transaction-id-capture", "transaction-id-verify", "generation-bump"])
    expect(((fake.raw.$queryRaw.mock.calls[0]?.[0] as { strings?: readonly string[] }).strings ?? []).join(" "))
      .toContain("pg_advisory_xact_lock(hashtextextended(")
    expect(((fake.raw.$queryRaw.mock.calls[0]?.[0] as { strings?: readonly string[] }).strings ?? []).join(" "))
      .toContain("::text AS lock_acquired")
    expect(values(fake.raw.$queryRaw.mock.calls[0]?.[0])).toEqual([ROOT_TASK_HISTORY_CHRONOLOGY_LOCK_NAMESPACE, scope.userId])
    expect(values(fake.raw.$queryRaw.mock.calls[1]?.[0])).toEqual([scope.userId, OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION])
    expect(values(fake.raw.$queryRaw.mock.calls[2]?.[0])).toEqual([scope.sessionId, scope.userId])
    expect(values(fake.raw.$executeRaw.mock.calls[0]?.[0])).toEqual([scope.userId, OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, BigInt(7)])
    expect(fake.generation()).toBe(BigInt(8))
    await expect(advanceRootTaskHistorySessionExitGeneration(fake.tx, fence!, 1)).rejects.toThrow("root_task_history_session_invalidation_conflict")
    expect(fake.raw.$executeRaw).toHaveBeenCalledTimes(1)
  })

  it("does not initialize an absent generation or bump an excluded Session", async () => {
    const absent = makeTransaction({ session: activeSession })
    const absentFence = await lockRootTaskHistorySessionExit(absent.tx, scope)
    await advanceRootTaskHistorySessionExitGeneration(absent.tx, absentFence!, 1)
    expect(absent.raw.$executeRaw).not.toHaveBeenCalled()
    expect(absent.generation()).toBeNull()

    const lostMutation = makeTransaction({ generation: BigInt(8), session: activeSession })
    const lostMutationFence = await lockRootTaskHistorySessionExit(lostMutation.tx, scope)
    await advanceRootTaskHistorySessionExitGeneration(lostMutation.tx, lostMutationFence!, 0)
    expect(lostMutation.raw.$executeRaw).not.toHaveBeenCalled()

    for (const status of ["aborted", "archived"]) {
      const excluded = makeTransaction({ generation: BigInt(9), session: { ...activeSession, status } })
      const fence = await lockRootTaskHistorySessionExit(excluded.tx, scope)
      await advanceRootTaskHistorySessionExitGeneration(excluded.tx, fence!, 1)
      expect(excluded.raw.$executeRaw).not.toHaveBeenCalled()
      expect(excluded.generation()).toBe(BigInt(9))
    }
  })

  it("does not bump for a missing or foreign Session and rejects a different transaction", async () => {
    const missing = makeTransaction({ generation: BigInt(4), session: null })
    expect(await lockRootTaskHistorySessionExit(missing.tx, scope)).toBeNull()
    expect(missing.raw.$executeRaw).not.toHaveBeenCalled()

    const owner = makeTransaction({ generation: BigInt(4), session: activeSession })
    const other = makeTransaction({ generation: BigInt(4), session: activeSession })
    const fence = await lockRootTaskHistorySessionExit(owner.tx, scope)
    await expect(advanceRootTaskHistorySessionExitGeneration(other.tx, fence!, 1)).rejects.toThrow("root_task_history_session_invalidation_conflict")
    expect(other.raw.$executeRaw).not.toHaveBeenCalled()
  })

  it("fails closed on malformed generation or a lost compare-and-set", async () => {
    const missingLock = makeTransaction({ session: activeSession, lockResult: [] })
    await expect(lockRootTaskHistorySessionExit(missingLock.tx, scope)).rejects.toThrow("root_task_history_session_invalidation_conflict")
    expect(missingLock.order).toEqual(["owner-lock"])

    const malformed = makeTransaction({ generation: BigInt(0), session: activeSession })
    await expect(lockRootTaskHistorySessionExit(malformed.tx, scope)).rejects.toThrow("root_task_history_session_invalidation_conflict")
    expect(malformed.order).toEqual(["owner-lock", "generation-lock"])

    const lost = makeTransaction({ generation: BigInt(12), session: activeSession, updateCount: 0 })
    const fence = await lockRootTaskHistorySessionExit(lost.tx, scope)
    await expect(advanceRootTaskHistorySessionExitGeneration(lost.tx, fence!, 1)).rejects.toThrow("root_task_history_session_invalidation_conflict")

    const changedTransaction = makeTransaction({ generation: BigInt(12), session: activeSession, transactionIds: ["17", "18"] })
    const changedFence = await lockRootTaskHistorySessionExit(changedTransaction.tx, scope)
    await expect(advanceRootTaskHistorySessionExitGeneration(changedTransaction.tx, changedFence!, 1))
      .rejects.toThrow("root_task_history_session_invalidation_conflict")
    expect(changedTransaction.raw.$executeRaw).not.toHaveBeenCalled()
  })
})
