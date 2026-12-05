import type { PoolClient } from "pg"
import { describe, expect, it, vi } from "vitest"
import { claimCompletedFillExecutionWithClient, isCompletedFillExecutionGrantedWithClient, markCompletedFillExecutionStoppedWithClient, markCompletedFillExecutionUnknownWithClient,
  readCompletedFillExecutionForRecoveryWithClient,
  readCompletedFillDispatchStateWithClient,
  publishCompletedFillDispatchWithClient,
  transitionCompletedFillExecutionWithClient,
  type CompletedFillDispatchIdentity,
  type CompletedFillLedgerIdentity } from "./application-completed-fill-execution-ledger.js"

const identity: CompletedFillLedgerIdentity = {
  scope: { userId: "user", sessionId: "session", turnId: "fill", fillTurnId: "fill", applicationTaskId: "application",
    jobId: "job", approvalId: "approval", workerTaskId: "worker", executionId: "execution", constraintHash: "a".repeat(64) },
  ledgerId: "ledger", sourceTurnId: "source", artifactHash: "b".repeat(64), generation: 1,
  dispatchKey: "dispatch", queueLeaseHash: "c".repeat(64),
}
const dispatchIdentity: CompletedFillDispatchIdentity = {
  scope: { userId: "user", sessionId: "session", turnId: "fill", fillTurnId: "fill", applicationTaskId: "application",
    jobId: "job", approvalId: "approval", constraintHash: "a".repeat(64), workerTaskId: "apply-submit-" + "d".repeat(64) },
  ledgerId: "ledger", outboxId: "dispatch-outbox", sourceTurnId: "source", artifactHash: "b".repeat(64), generation: 1,
  dispatchKey: "dispatch", queueJobId: "apply-submit-" + "d".repeat(64), sourceOutboxId: "application-submit-outbox-" + "d".repeat(64),
  sourceIdempotencyKey: "application-submit:" + "d".repeat(64),
}
function client(result: { rowCount: number; rows: unknown[] } = { rowCount: 1, rows: [{ applied: true }] }) {
  const query = vi.fn(async () => result)
  return { query, client: { query } as unknown as Pick<PoolClient, "query"> }
}

describe("completed Fill execution ledger transaction primitives", () => {
  it("claims only the exact queued execution and published original queue delivery on the caller's client", async () => {
    const f = client()
    expect(await claimCompletedFillExecutionWithClient(f.client, identity)).toBe(true)
    expect(f.query).toHaveBeenCalledOnce()
    const [sql, values] = f.query.mock.calls[0] as unknown as [string, unknown[]]
    expect(sql).toContain("public.completed_fill_execution_claim_v1(")
    expect(values).toEqual(["ledger", 1, "user", "session", "fill", "source", "application", "job", "approval",
      "worker", "execution", "a".repeat(64), "b".repeat(64), "dispatch", "c".repeat(64)])
    expect(sql).not.toMatch(/\b(COMMIT|BEGIN|ROLLBACK)\b/i)
  })

  it.each([0, -1, 1.5, 2_147_483_648])("rejects invalid generation %s without a query", async generation => {
    const f = client()
    expect(await claimCompletedFillExecutionWithClient(f.client, { ...identity, generation })).toBe(false)
    expect(f.query).not.toHaveBeenCalled()
  })

  it.each([
    { ...identity, scope: { ...identity.scope, turnId: "foreign" } },
    { ...identity, scope: { ...identity.scope, userId: " user" } },
    { ...identity, artifactHash: "invalid" },
    { ...identity, queueLeaseHash: "invalid" },
    { ...identity, dispatchKey: "dispatch\n" },
  ])("rejects an incomplete, changed, or malformed scope without a query", async input => {
    const f = client()
    expect(await claimCompletedFillExecutionWithClient(f.client, input)).toBe(false)
    expect(f.query).not.toHaveBeenCalled()
  })

  it("does not report a claim when the exact durable row was not updated", async () => {
    const f = client({ rowCount: 0, rows: [] })
    expect(await claimCompletedFillExecutionWithClient(f.client, identity)).toBe(false)
  })

  it.each([{ applied: false }, { applied: "true" }, { other: true }])("requires an exact database boolean before reporting a claim", async row => {
    const f = client({ rowCount: 1, rows: [row] })
    expect(await claimCompletedFillExecutionWithClient(f.client, identity)).toBe(false)
  })

  it("records unknown only for the same claimed execution, lease and published generation", async () => {
    const f = client()
    expect(await markCompletedFillExecutionUnknownWithClient(f.client, identity)).toBe(true)
    const [sql, values] = f.query.mock.calls[0] as unknown as [string, unknown[]]
    expect(sql).toContain("public.completed_fill_execution_unknown_v1(")
    expect(values[14]).toBe(identity.queueLeaseHash)
  })

  it("propagates database failures for the owning transaction to roll back", async () => {
    const query = vi.fn().mockRejectedValue(new Error("synthetic database failure"))
    await expect(claimCompletedFillExecutionWithClient({ query } as never, identity)).rejects.toThrow("synthetic database failure")
  })

  it("binds Stop to the same exact execution, lease and reservation", async () => {
    const f = client()
    expect(await markCompletedFillExecutionStoppedWithClient(f.client, identity, "attempt", "fresh")).toBe(true)
    const [sql, values] = f.query.mock.calls[0] as unknown as [string, unknown[]]
    expect(sql).toContain("public.completed_fill_execution_stop_v1(")
    expect(values.slice(-2)).toEqual(["attempt", false])
    expect(values[14]).toBe(identity.queueLeaseHash)
    expect(sql).not.toMatch(/\b(COMMIT|BEGIN|ROLLBACK)\b/i)
  })

  it("rejects an invalid Stop reservation without querying", async () => {
    const f = client()
    expect(await markCompletedFillExecutionStoppedWithClient(f.client, identity, " attempt ", "fresh")).toBe(false)
    expect(f.query).not.toHaveBeenCalled()
  })

  it("requests an explicitly read-only Stop replay", async () => {
    const f = client()
    expect(await markCompletedFillExecutionStoppedWithClient(f.client, identity, "attempt", "replay")).toBe(true)
    const values = (f.query.mock.calls[0] as unknown as [string, unknown[]])[1]
    expect(values.slice(-2)).toEqual(["attempt", true])
  })

  it.each(["armed", "granted"] as const)("binds %s to the exact execution and reservation", async transition => {
    const f = client()
    expect(await transitionCompletedFillExecutionWithClient(f.client, identity, "attempt", transition)).toBe(true)
    const [sql, values] = f.query.mock.calls[0] as unknown as [string, unknown[]]
    expect(sql).toContain("public.completed_fill_execution_transition_v1(")
    expect(values.slice(-2)).toEqual(["attempt", transition])
    expect(sql).not.toMatch(/\b(COMMIT|BEGIN|ROLLBACK)\b/i)
  })

  it("reads the exact granted ledger state without granting or committing", async () => {
    const f = client()
    expect(await isCompletedFillExecutionGrantedWithClient(f.client, identity, "attempt")).toBe(true)
    const [sql, values] = f.query.mock.calls[0] as unknown as [string, unknown[]]
    expect(sql).toContain("public.completed_fill_execution_granted_v1(")
    expect(values.at(-1)).toBe("attempt")
    expect(sql).not.toMatch(/\b(UPDATE|INSERT|DELETE|COMMIT|BEGIN|ROLLBACK)\b/i)
  })

  it("returns only a bounded exact recovery observation without claiming authority", async () => {
    const row = { state: "claimed", executionId: "execution", attemptId: null, queueLeaseHash: "c".repeat(64),
      claimedAt: new Date("2026-01-01T00:00:00Z"), deadlineAt: new Date("2026-01-01T01:00:00Z") }
    const f = client({ rowCount: 1, rows: [row] })
    const { queueLeaseHash: _hash, scope: { executionId: _execution, ...scope }, ...other } = identity
    const result = await readCompletedFillExecutionForRecoveryWithClient(f.client, { ...other, scope })
    expect(result).toMatchObject({ state: "claimed", identity, attemptId: null, claimedAtMs: row.claimedAt.getTime(), deadlineAtMs: row.deadlineAt.getTime() })
    expect(Object.isFrozen(result)).toBe(true)
  })

  it("reads only the exact queued-generation and source publication state on the caller's client", async () => {
    const f = client({ rowCount: 1, rows: [{ executionState: "queued", dispatchState: "published", sourcePublished: true }] })
    await expect(readCompletedFillDispatchStateWithClient(f.client, dispatchIdentity)).resolves.toEqual({
      executionState: "queued", dispatchState: "published", sourcePublished: true,
    })
    const [sql, values] = f.query.mock.calls[0] as unknown as [string, unknown[]]
    expect(sql).toContain("completed_fill_execution_dispatch_state_v1")
    expect(values).toEqual(["ledger", 1, "user", "session", "fill", "source", "application", "job", "approval",
      dispatchIdentity.scope.workerTaskId, "a".repeat(64), "b".repeat(64), "dispatch-outbox", "dispatch",
      dispatchIdentity.sourceOutboxId, dispatchIdentity.sourceIdempotencyKey])
    expect(sql).not.toMatch(/\b(UPDATE|INSERT|DELETE|COMMIT|BEGIN|ROLLBACK)\b/i)
  })

  it.each([
    { rowCount: 0, rows: [] }, { rowCount: 1, rows: [{ executionState: "queued", dispatchState: "pending", sourcePublished: true }] },
    { rowCount: 1, rows: [{ executionState: "running", dispatchState: "pending", sourcePublished: false }] },
    { rowCount: 1, rows: [{ executionState: "queued", dispatchState: "pending", sourcePublished: false, extra: true }] },
  ])("fails closed for missing or inconsistent dispatch state", async result => {
    const f = client(result)
    expect(await readCompletedFillDispatchStateWithClient(f.client, dispatchIdentity)).toBeNull()
  })

  it.each([
    { sourceOutboxId: "foreign-outbox" },
    { sourceIdempotencyKey: "foreign-key" },
    { queueJobId: "apply-submit-" + "e".repeat(64) },
  ])("rejects a dispatch identity whose original source keys do not match the stable worker job", async changes => {
    const f = client()
    expect(await readCompletedFillDispatchStateWithClient(f.client, { ...dispatchIdentity, ...changes })).toBeNull()
    expect(f.query).not.toHaveBeenCalled()
  })

  it("atomically acknowledges the typed and source outboxes only on an exact database boolean", async () => {
    const f = client({ rowCount: 1, rows: [{ applied: true }] })
    expect(await publishCompletedFillDispatchWithClient(f.client, dispatchIdentity)).toBe(true)
    const [sql, values] = f.query.mock.calls[0] as unknown as [string, unknown[]]
    expect(sql).toContain("completed_fill_execution_publish_v2")
    expect(values.slice(-2)).toEqual([dispatchIdentity.sourceOutboxId, dispatchIdentity.sourceIdempotencyKey])
    expect(sql).not.toMatch(/\b(COMMIT|BEGIN|ROLLBACK)\b/i)
    for (const result of [{ rowCount: 0, rows: [] }, { rowCount: 1, rows: [{ applied: false }] },
      { rowCount: 1, rows: [{ applied: true, extra: true }] }]) {
      const failed = client(result)
      expect(await publishCompletedFillDispatchWithClient(failed.client, dispatchIdentity)).toBe(false)
    }
  })

  it.each([
    { state: "queued" }, { state: "armed", attemptId: null }, { queueLeaseHash: "bad" },
    { deadlineAt: new Date("2026-01-01T01:00:01Z") }, { extra: "unexpected" },
  ])("fails closed for malformed recovery data", async changes => {
    const row = { state: "claimed", executionId: "execution", attemptId: null, queueLeaseHash: "c".repeat(64),
      claimedAt: new Date("2026-01-01T00:00:00Z"), deadlineAt: new Date("2026-01-01T01:00:00Z"), ...changes }
    const f = client({ rowCount: 1, rows: [row] })
    const { queueLeaseHash: _hash, scope: { executionId: _execution, ...scope }, ...other } = identity
    expect(await readCompletedFillExecutionForRecoveryWithClient(f.client, { ...other, scope })).toBeNull()
  })
})
