import { createHash } from "node:crypto"
import { describe, expect, it, vi } from "vitest"
import { completedFillDispatchKeys, completedFillQueueClaimIdentities, stageCompletedFillDispatchWithClient } from "./application-completed-fill-outbox.js"

const workerTaskId = `apply-submit-${createHash("sha256").update(JSON.stringify(["application", "fill", "approval"])).digest("hex")}`
const scope = { userId: "user", sessionId: "session", fillTurnId: "fill", sourceTurnId: "source", applicationTaskId: "application",
  jobId: "job", approvalId: "approval", constraintHash: "a".repeat(64), artifactHash: "b".repeat(64), workerTaskId }

describe("completed Fill typed dispatch identity", () => {
  it("keeps the original queue job and generates deterministic private generation keys", () => {
    const result = completedFillDispatchKeys(scope, 1)
    expect(result).toEqual(completedFillDispatchKeys({ ...scope }, 1))
    expect(result?.queueJobId).toBe(workerTaskId)
    expect(result?.ledgerId).toMatch(/^completed-fill-execution-[a-f0-9]{64}$/)
    expect(result?.outboxId).toMatch(/^completed-fill-outbox-[a-f0-9]{64}$/)
    expect(result?.dispatchKey).toMatch(/^completed-fill:v1:[a-f0-9]{64}$/)
    expect(result?.sourceOutboxId).toBe(`application-submit-outbox-${workerTaskId.slice("apply-submit-".length)}`)
    expect(result?.sourceIdempotencyKey).toBe(`application-submit:${workerTaskId.slice("apply-submit-".length)}`)
    expect(Object.isFrozen(result)).toBe(true)
  })

  it("separates generation, owner, source and material while keeping the original job identity", () => {
    const original = completedFillDispatchKeys(scope, 1)!
    for (const changed of [completedFillDispatchKeys(scope, 2), completedFillDispatchKeys({ ...scope, userId: "other" }, 1),
      completedFillDispatchKeys({ ...scope, sourceTurnId: "other" }, 1), completedFillDispatchKeys({ ...scope, artifactHash: "c".repeat(64) }, 1)]) {
      expect(changed?.ledgerId).not.toBe(original.ledgerId)
      expect(changed?.dispatchKey).not.toBe(original.dispatchKey)
      expect(changed?.queueJobId).toBe(original.queueJobId)
    }
  })

  it("binds a fixed generation to only a hash of the current Bull lock token", () => {
    const submissionScope = { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.fillTurnId,
      fillTurnId: scope.fillTurnId, applicationTaskId: scope.applicationTaskId, jobId: scope.jobId,
      approvalId: scope.approvalId, constraintHash: scope.constraintHash, workerTaskId, executionId: "execution" }
    const result = completedFillQueueClaimIdentities(submissionScope, scope.sourceTurnId, scope.artifactHash, "bull-lock-token")
    const changed = completedFillQueueClaimIdentities(submissionScope, scope.sourceTurnId, scope.artifactHash, "another-lock-token")
    expect(result?.ledger.generation).toBe(1)
    expect(result?.dispatch.queueJobId).toBe(workerTaskId)
    expect(result?.ledger.queueLeaseHash).toMatch(/^[a-f0-9]{64}$/)
    expect(result?.ledger.queueLeaseHash).not.toBe(changed?.ledger.queueLeaseHash)
    expect(JSON.stringify(result)).not.toContain("bull-lock-token")
    expect(result?.dispatch.scope).not.toHaveProperty("executionId")
  })

  it.each([undefined, "", "0", " bull-token", "bull-token\n", "x".repeat(257)])(
    "rejects an absent or malformed queue lock token %#", token => {
      const submissionScope = { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.fillTurnId,
        fillTurnId: scope.fillTurnId, applicationTaskId: scope.applicationTaskId, jobId: scope.jobId,
        approvalId: scope.approvalId, constraintHash: scope.constraintHash, workerTaskId, executionId: "execution" }
      expect(completedFillQueueClaimIdentities(submissionScope, scope.sourceTurnId, scope.artifactHash, token)).toBeNull()
    },
  )

  it.each([0, -1, 1.1, 2_147_483_648])("rejects invalid generation %s", generation => {
    expect(completedFillDispatchKeys(scope, generation)).toBeNull()
  })

  it.each([
    { ...scope, workerTaskId: "other" }, { ...scope, sourceTurnId: scope.fillTurnId }, { ...scope, userId: " user" },
    { ...scope, artifactHash: "invalid" }, { ...scope, constraintHash: "invalid" }, { ...scope, sessionId: "bad\n" },
  ])("rejects a changed or malformed identity", value => {
    expect(completedFillDispatchKeys(value, 1)).toBeNull()
  })

  it("stages only exact opaque identity on the caller's client without committing or enqueueing", async () => {
    const query = vi.fn().mockResolvedValue({ rowCount: 1, rows: [{ applied: true }] })
    const keys = await stageCompletedFillDispatchWithClient({ query } as never, scope, 1)
    expect(keys).toEqual(completedFillDispatchKeys(scope, 1))
    const [sql, values] = query.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain("public.completed_fill_execution_stage_v1(")
    expect(sql).not.toMatch(/\b(COMMIT|BEGIN|ROLLBACK)\b/i)
    expect(values).toEqual([keys!.ledgerId, 1, scope.userId, scope.sessionId, scope.fillTurnId, scope.sourceTurnId,
      scope.applicationTaskId, scope.jobId, scope.approvalId, scope.workerTaskId, scope.constraintHash,
      scope.artifactHash, keys!.outboxId, keys!.dispatchKey])
  })

  it("does not report staging without an exact database confirmation", async () => {
    const query = vi.fn().mockResolvedValue({ rowCount: 1, rows: [{ applied: false }] })
    expect(await stageCompletedFillDispatchWithClient({ query } as never, scope, 1)).toBeNull()
    query.mockRejectedValueOnce(new Error("synthetic database failure"))
    await expect(stageCompletedFillDispatchWithClient({ query } as never, scope, 1)).rejects.toThrow("synthetic database failure")
  })

  it("takes one identity snapshot before deriving keys and issuing the query", async () => {
    let reads = 0
    const changed = { ...scope, get userId() { return ++reads === 1 ? "user" : "other" } }
    const query = vi.fn().mockResolvedValue({ rowCount: 1, rows: [{ applied: true }] })
    expect(await stageCompletedFillDispatchWithClient({ query } as never, changed, 1)).toEqual(completedFillDispatchKeys(scope, 1))
    expect(reads).toBe(1)
    expect((query.mock.calls[0] as unknown as [string, unknown[]])[1][2]).toBe("user")
  })
})
