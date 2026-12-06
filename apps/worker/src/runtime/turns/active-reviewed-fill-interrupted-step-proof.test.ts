import { describe, expect, it, vi } from "vitest"
import type { PoolClient } from "pg"
import type { ApprovedFillSettledTerminalProof } from "./approved-fill-settled-terminal-proof.js"
import type { ActiveReviewedFillReclaimRecord } from "./active-reviewed-fill-reclaim-receipt.js"
import { readActiveReviewedFillInterruptedStepProof } from "./active-reviewed-fill-interrupted-step-proof.js"
import type { TurnLease } from "./lease.js"

const lease: TurnLease = { turnId: "turn-1", sessionId: "session-1", userId: "user-1", ownerId: "owner-1", leaseVersion: 4,
  leaseStartedAt: new Date("2030-01-01T00:00:00.000Z"), leaseExpiresAt: new Date("2030-01-01T00:01:00.000Z") }
const receipt = { userId: lease.userId, sessionId: lease.sessionId, fillTurnId: lease.turnId, rootTaskId: "root-1", applicationTaskId: "app-1",
  jobId: "job-1", workerTaskId: "worker-task-1", approvalId: "approval-1", constraintHash: "a".repeat(64), consumedAt: "2030-01-01T00:00:10.000Z",
  reservationId: "reservation-1", artifactHash: "b".repeat(64), executionId: "execution-1", startEventId: "start-1", rootAttemptCount: 1,
} as const
const reclaim = { outboxId: "reclaim-1", idempotencyKey: "reclaim-key", receipt } as unknown as ActiveReviewedFillReclaimRecord
const settled = { schemaVersion: "agent-harness.v2.approved-fill-settled-terminal-proof.v1" as const, ...receipt,
  turnOwnerId: lease.ownerId, turnLeaseVersion: lease.leaseVersion, turnLeaseStartedAt: lease.leaseStartedAt.toISOString(),
  turnLeaseExpiresAt: lease.leaseExpiresAt.toISOString(), fillerTaskId: "filler-1", fillerAttemptCount: 1, sourceTurnId: "source-1",
  sourceGraphRevision: 1, sourceRootTaskId: "source-root-1", writerTaskId: "writer-1", reviewerTaskId: "reviewer-1", reviewerToolCallId: "review-1",
  reviewHash: "review", reviewedArtifactId: "artifact-1", reviewedArtifactVersion: 1, reviewedContentHash: "content", sourceDigest: "source",
  approvalRevision: 1, approvalScopeHash: receipt.constraintHash, approvalConsumedAt: receipt.consumedAt, materialHash: "material", answersHash: "answers",
  outboxId: "submit-outbox-1", submissionAttemptId: receipt.reservationId, outboxPublishedAt: "2030-01-01T00:00:20.000Z", queuedEventId: "queued-1",
  startedEventId: receipt.startEventId,
  settledEventId: "settled-1", terminalEventId: "terminal-1", terminalState: "completed" as const, attemptsMade: 1, attempts: 1, submittedResponsePresent: true as const,
} as unknown as ApprovedFillSettledTerminalProof

describe("active reviewed Fill interrupted Step proof", () => {
  it("fails closed before reading the database when the settled approval identity drifts", async () => {
    const client = { query: vi.fn() } as unknown as PoolClient
    const stages: string[] = []
    await expect(readActiveReviewedFillInterruptedStepProof(client, { lease, reclaim, settled: { ...settled, approvalId: "foreign" } },
      stage => stages.push(stage))).resolves.toBeNull()
    expect(stages).toEqual(["identity"])
    expect(client.query).not.toHaveBeenCalled()
  })

  it("fails closed when the exact leased Turn/Root is no longer live", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 })
    const client = { query } as unknown as PoolClient
    const stages: string[] = []
    await expect(readActiveReviewedFillInterruptedStepProof(client, { lease, reclaim, settled }, stage => stages.push(stage))).resolves.toBeNull()
    expect(stages).toEqual(["owner_scope"])
    expect(query).toHaveBeenCalledOnce()
  })

  it("keeps proof diagnostics fixed and non-authoritative", async () => {
    const client = { query: vi.fn() } as unknown as PoolClient
    const observe = vi.fn(() => { throw new Error("must not escape") })
    await expect(readActiveReviewedFillInterruptedStepProof(client, { lease, reclaim, settled: { ...settled, approvalId: "foreign" } }, observe))
      .resolves.toBeNull()
    expect(observe).toHaveBeenCalledExactlyOnceWith("identity")
    expect(client.query).not.toHaveBeenCalled()
  })
})
