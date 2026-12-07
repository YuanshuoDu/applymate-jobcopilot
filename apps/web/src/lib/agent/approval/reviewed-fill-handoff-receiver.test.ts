import { afterEach, describe, expect, it, vi } from "vitest"
import type { PrismaClient } from "@prisma/client"
import { buildReviewedFillHandoffOutboxData } from "@jobcopilot/shared"

import { receiveReviewedFillHandoff, resolveReviewedFillHandoffOwner, ReviewedFillHandoffNotFoundError } from "./reviewed-fill-handoff-receiver"

const stored = {
  id: "handoff-row",
  ...buildReviewedFillHandoffOutboxData({
    userId: "user-1", sessionId: "session-1", applicationTaskId: "task-1",
    approvalId: "reviewed-application-review:review-turn", predecessorTurnId: "review-turn",
  })!,
  publishedAt: null,
}

function fixture(row: unknown = stored) {
  const findUnique = vi.fn(async () => row)
  const db = { agentOutbox: { findUnique } } as unknown as Pick<PrismaClient, "agentOutbox">
  const dispatch = vi.fn(async () => "queued" as const)
  return { db, findUnique, dispatch }
}

describe("reviewed fill receiver", () => {
  afterEach(() => vi.unstubAllEnvs())

  it("uses only the exact persisted closed outbox row for dispatch", async () => {
    const f = fixture()
    await expect(receiveReviewedFillHandoff(f.db, stored.id, f.dispatch)).resolves.toBe("queued")
    const { publishedAt: _publishedAt, ...row } = stored
    expect(f.findUnique).toHaveBeenCalledWith({ where: { id: stored.id }, select: {
      id: true, topic: true, aggregateId: true, idempotencyKey: true, payload: true, publishedAt: true,
    } })
    expect(f.dispatch).toHaveBeenCalledWith({ row, published: false })
  })

  it.each([null, { ...stored, id: "other-row" }, { ...stored, topic: "agent.events" }])("rejects a missing or unrelated row", async row => {
    const f = fixture(row)
    await expect(receiveReviewedFillHandoff(f.db, stored.id, f.dispatch)).rejects.toBeInstanceOf(ReviewedFillHandoffNotFoundError)
    expect(f.dispatch).not.toHaveBeenCalled()
  })

  it.each([
    { ...stored, aggregateId: "foreign-session" },
    { ...stored, idempotencyKey: "foreign-key" },
    { ...stored, payload: { ...stored.payload, sourceTurnId: "caller-input" } },
  ])("returns a terminal acknowledgement for invalid durable handoff data", async row => {
    const f = fixture(row)
    await expect(receiveReviewedFillHandoff(f.db, stored.id, f.dispatch)).resolves.toBe("terminal")
    expect(f.dispatch).not.toHaveBeenCalled()
  })

  it("reports the existing publisher receipt to the scoped dispatcher", async () => {
    const f = fixture({ ...stored, publishedAt: new Date("2026-11-24T00:00:00Z") })
    const acknowledge = vi.fn(async () => "duplicate" as const)
    await expect(receiveReviewedFillHandoff(f.db, stored.id, acknowledge)).resolves.toBe("duplicate")
    expect(acknowledge).toHaveBeenCalledWith(expect.objectContaining({ published: true }))
  })

  it("propagates temporary failures for a later delivery", async () => {
    const f = fixture()
    const transient = new Error("temporary fixture failure")
    f.dispatch.mockRejectedValueOnce(transient)
    await expect(receiveReviewedFillHandoff(f.db, stored.id, f.dispatch)).rejects.toBe(transient)
  })

  it("resolves only the database-returned owner with a transaction-bound proof that carries no user claim", async () => {
    vi.stubEnv("RLS_CANDIDATE_ROLE", "applymate_candidate")
    vi.stubEnv("RLS_TENANT_CONTEXT_KEY_ID", "run-key")
    vi.stubEnv("RLS_TENANT_CONTEXT_SIGNING_KEY", "ab".repeat(32))
    const tx = {
      $executeRawUnsafe: vi.fn(async () => 1),
      $executeRaw: vi.fn(async (_query?: unknown, _value?: unknown) => 1),
      $queryRaw: vi.fn(async (..._args: unknown[]) => [
        { backend_pid: 4312, transaction_id: "92751", database_name: "applymate_agent_brain_ci", session_user: "applymate_full_loop_web", active_role: "applymate_candidate" },
      ]),
    }
    tx.$queryRaw.mockResolvedValueOnce([
      { backend_pid: 4312, transaction_id: "92751", database_name: "applymate_agent_brain_ci", session_user: "applymate_full_loop_web", active_role: "applymate_candidate" },
    ] as never).mockResolvedValueOnce([{ user_id: "user-1", auth_version: 4 }] as never)
    const db = { $transaction: vi.fn(async (work: (client: typeof tx) => Promise<unknown>) => work(tx)) }

    await expect(resolveReviewedFillHandoffOwner(db as never, stored.id)).resolves.toEqual({ userId: "user-1", authVersion: 4 })
    expect(tx.$executeRawUnsafe).toHaveBeenCalledExactlyOnceWith('SET LOCAL ROLE "applymate_candidate"')
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2)
    expect(String(tx.$queryRaw.mock.calls[1]?.[0])).toContain("resolve_reviewed_fill_handoff_owner")
    expect(tx.$queryRaw.mock.calls[1]?.[1]).toBe(stored.id)
    const signedPayload = tx.$executeRaw.mock.calls[0]?.[1]
    expect(signedPayload).toContain(stored.id)
    expect(signedPayload).not.toContain("user-1")
  })

  it.each([
    { rows: [] },
    { rows: [{ user_id: "user-1", auth_version: -1 }] },
    { rows: [{ user_id: "other|owner", auth_version: 1 }] },
    { rows: [{ user_id: "user-1", auth_version: 1 }, { user_id: "user-1", auth_version: 1 }] },
  ])("fails closed for missing, ambiguous or malformed owner readback", async ({ rows }) => {
    vi.stubEnv("RLS_CANDIDATE_ROLE", "applymate_candidate")
    vi.stubEnv("RLS_TENANT_CONTEXT_KEY_ID", "run-key")
    vi.stubEnv("RLS_TENANT_CONTEXT_SIGNING_KEY", "ab".repeat(32))
    const tx = {
      $executeRawUnsafe: vi.fn(async () => 1), $executeRaw: vi.fn(async () => 1),
      $queryRaw: vi.fn(async (..._args: unknown[]) => [])
        .mockResolvedValueOnce([
        { backend_pid: 4312, transaction_id: "92751", database_name: "applymate_agent_brain_ci", session_user: "applymate_full_loop_web", active_role: "applymate_candidate" },
      ] as never).mockResolvedValueOnce(rows as never),
    }
    const db = { $transaction: vi.fn(async (work: (client: typeof tx) => Promise<unknown>) => work(tx)) }
    await expect(resolveReviewedFillHandoffOwner(db as never, stored.id)).resolves.toBeNull()
  })

  it("never falls back to caller identity when signing or candidate-role setup is unavailable", async () => {
    const db = { $transaction: vi.fn(async () => { throw new Error("must not run") }) }
    vi.stubEnv("RLS_CANDIDATE_ROLE", "applymate_candidate")
    await expect(resolveReviewedFillHandoffOwner(db as never, stored.id)).resolves.toBeNull()
    expect(db.$transaction).not.toHaveBeenCalled()
    vi.stubEnv("RLS_TENANT_CONTEXT_KEY_ID", "run-key")
    vi.stubEnv("RLS_TENANT_CONTEXT_SIGNING_KEY", "ab".repeat(32))
    vi.stubEnv("RLS_CANDIDATE_ROLE", "other_candidate")
    await expect(resolveReviewedFillHandoffOwner(db as never, stored.id)).resolves.toBeNull()
    expect(db.$transaction).not.toHaveBeenCalled()
  })
})
