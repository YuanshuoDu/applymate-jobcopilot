import type { PoolClient } from "pg"
import { describe, expect, it, vi } from "vitest"
import { claimCompletedFillExecutionWithClient, markCompletedFillExecutionUnknownWithClient,
  type CompletedFillLedgerIdentity } from "./application-completed-fill-execution-ledger.js"

const identity: CompletedFillLedgerIdentity = {
  scope: { userId: "user", sessionId: "session", turnId: "fill", fillTurnId: "fill", applicationTaskId: "application",
    jobId: "job", approvalId: "approval", workerTaskId: "worker", executionId: "execution", constraintHash: "a".repeat(64) },
  ledgerId: "ledger", sourceTurnId: "source", artifactHash: "b".repeat(64), generation: 1,
  dispatchKey: "dispatch", queueLeaseHash: "c".repeat(64),
}
function client(result: { rowCount: number; rows: unknown[] } = { rowCount: 1, rows: [{ id: "ledger" }] }) {
  const query = vi.fn(async () => result)
  return { query, client: { query } as unknown as Pick<PoolClient, "query"> }
}

describe("completed Fill execution ledger transaction primitives", () => {
  it("claims only the exact queued execution and published original queue delivery on the caller's client", async () => {
    const f = client()
    expect(await claimCompletedFillExecutionWithClient(f.client, identity)).toBe(true)
    expect(f.query).toHaveBeenCalledOnce()
    const [sql, values] = f.query.mock.calls[0] as unknown as [string, unknown[]]
    for (const field of ["version", "generation", "userId", "sessionId", "fillTurnId", "sourceTurnId", "applicationTaskId",
      "jobId", "approvalId", "workerTaskId", "constraintHash", "artifactHash", "dispatchKey", "queueJobId"]) {
      expect(sql).toContain(`"${field}"`)
    }
    expect(sql).toContain("execution.\"state\" = 'queued'")
    expect(sql).toContain("dispatch.\"state\" = 'published'")
    expect(sql).toContain("INTERVAL '60 minutes'")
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

  it("records unknown only for the same claimed execution, lease and published generation", async () => {
    const f = client()
    expect(await markCompletedFillExecutionUnknownWithClient(f.client, identity)).toBe(true)
    const [sql, values] = f.query.mock.calls[0] as unknown as [string, unknown[]]
    expect(sql).toContain("execution.\"state\" IN ('claimed', 'armed', 'granted')")
    expect(sql).toContain('execution."executionId" = $11')
    expect(sql).toContain('execution."queueLeaseHash" = $15')
    expect(sql).toContain("dispatch.\"state\" = 'published'")
    expect(values[14]).toBe(identity.queueLeaseHash)
  })

  it("propagates database failures for the owning transaction to roll back", async () => {
    const query = vi.fn().mockRejectedValue(new Error("synthetic database failure"))
    await expect(claimCompletedFillExecutionWithClient({ query } as never, identity)).rejects.toThrow("synthetic database failure")
  })
})
