import { beforeEach, describe, expect, it, vi } from "vitest"
import { generateKeyPairSync } from "node:crypto"
import type { Pool, PoolClient } from "pg"
import type { RootTaskHistoryChronologyLock } from "../context/root-task-history-chronology-witness.js"
import { settledApprovedFillTerminalAdmissionData } from "./settled-approved-fill-terminal-admission.js"
import { consumeActiveReviewedFillTerminal } from "./active-reviewed-fill-terminal-consumer.js"

const mocks = vi.hoisted(() => ({ claim: vi.fn(), inspect: vi.fn(), accounting: vi.fn(), writer: vi.fn(), interruptedProof: vi.fn(), interruptedWriter: vi.fn() }))
vi.mock("./active-reviewed-fill-terminal-claim.js", () => ({ withActiveReviewedFillTerminalClaim: mocks.claim,
  inspectActiveReviewedFillTerminalTransactionProof: mocks.inspect }))
vi.mock("../../queue/settled-approved-fill-resume-claim.js", () => ({ readSettledApprovedFillAccounting: mocks.accounting }))
vi.mock("./turn-engine-terminal-commit.js", () => ({ commitSettledApprovedFillTerminalInTransaction: mocks.writer }))
vi.mock("./active-reviewed-fill-interrupted-step-proof.js", () => ({ readActiveReviewedFillInterruptedStepProof: mocks.interruptedProof }))
vi.mock("./active-reviewed-fill-interrupted-terminal.js", () => ({ commitActiveReviewedFillInterruptedTerminalInTransaction: mocks.interruptedWriter }))

const lease = { turnId: "fill-turn-1", sessionId: "session-1", userId: "user-1", ownerId: "worker-1", leaseVersion: 4,
  leaseStartedAt: new Date("2026-12-01T10:00:00.000Z"), leaseExpiresAt: new Date("2026-12-01T10:01:00.000Z") }
const proof = { schemaVersion: "agent-harness.v2.approved-fill-settled-terminal-proof.v1" as const,
  userId: lease.userId, sessionId: lease.sessionId, fillTurnId: lease.turnId, rootTaskId: "root-1",
  turnOwnerId: lease.ownerId, turnLeaseVersion: lease.leaseVersion, turnLeaseStartedAt: lease.leaseStartedAt.toISOString(),
  turnLeaseExpiresAt: lease.leaseExpiresAt.toISOString(), rootAttemptCount: 1, submittedResponsePresent: true as const,
  applicationTaskId: "application-1", jobId: "job-1", fillerTaskId: "filler-1", fillerAttemptCount: 1,
  sourceTurnId: "source-turn-1", sourceGraphRevision: 3, sourceRootTaskId: "source-root-1", writerTaskId: "writer-1",
  reviewerTaskId: "reviewer-1", reviewerToolCallId: "review-call-1", reviewHash: `sha256:${"a".repeat(64)}`,
  reviewedArtifactId: "artifact-1", reviewedArtifactVersion: 2, reviewedContentHash: `sha256:${"b".repeat(64)}`,
  sourceDigest: `sha256:${"c".repeat(64)}`, artifactHash: "d".repeat(64), approvalId: "approval-1", approvalRevision: 5,
  approvalScopeHash: "e".repeat(64), approvalConsumedAt: "2026-12-01T10:00:10.000Z", materialHash: "f".repeat(64),
  answersHash: "0".repeat(64), workerTaskId: "worker-task-1", outboxId: "outbox-1", outboxPublishedAt: "2026-12-01T10:00:11.000Z",
  queuedEventId: "queued-1", submissionAttemptId: "attempt-1", executionId: "execution-1", startedEventId: "started-1",
  settledEventId: "settled-1", terminalEventId: "terminal-1", terminalState: "completed" as const, attemptsMade: 1, attempts: 2 }
const approvals = Object.freeze({ inspectSubmissionInTransaction: vi.fn() })
const client = {} as PoolClient
const queriedClient = { query: vi.fn() } as unknown as PoolClient
const lock = { userId: lease.userId, xid8: "123" } as unknown as RootTaskHistoryChronologyLock
const capability = Object.freeze({})
const scope = { lease, proof, reclaim: { receipt: { rootTaskId: "root-1" } }, link: { dispatchGeneration: 2 }, approvals }
const accounting = { nextOrdinal: 5, inputThroughSequence: 11n, stepCount: 4, toolCallCount: 3,
  usage: { inputTokens: 25, outputTokens: 12, estimatedCostUsd: 0.125 } }
const request = { pool: {} as Pool, payload: { sessionId: lease.sessionId, turnId: lease.turnId, ownerId: lease.ownerId },
  jobId: "turn-2", now: lease.leaseStartedAt, leaseMs: 60_000 }
const completion = { status: "completed" as const, finalItemId: "final-1", events: [] }

describe("private active reviewed Fill terminal consumer", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.inspect.mockImplementation((token, actual, actualLock) => token === capability && (actual === client || actual === queriedClient) && actualLock === lock ? scope : undefined)
    mocks.accounting.mockResolvedValue(accounting)
    mocks.writer.mockResolvedValue(completion)
    mocks.interruptedProof.mockResolvedValue(null)
    mocks.interruptedWriter.mockResolvedValue({ status: "interrupted", stepId: "step-1", receiptId: "pending-1" })
    mocks.claim.mockImplementation(async (_input, callback) => callback(client, lock, capability))
  })
  it("uses one transaction, owner-bound approvals, and the original persisted counters in the real descriptor", async () => {
    await expect(consumeActiveReviewedFillTerminal(request)).resolves.toBe(completion)
    expect(mocks.claim).toHaveBeenCalledWith(request, expect.any(Function))
    expect(mocks.accounting).toHaveBeenCalledWith(client, { userId: lease.userId, sessionId: lease.sessionId,
      fillTurnId: lease.turnId, rootTaskId: "root-1" })
    expect(mocks.writer).toHaveBeenCalledTimes(1)
    const [transaction, terminal, descriptor] = mocks.writer.mock.calls[0]!
    const data = settledApprovedFillTerminalAdmissionData(descriptor)
    expect(transaction).toEqual({ client, chronologyLock: lock })
    expect(data).toMatchObject({ rootTaskId: "root-1", ordinal: 5, inputThroughSequence: 11n,
      stepCount: 4, toolCallCount: 3, usage: accounting.usage })
    expect(terminal).toMatchObject({ stepCount: 5, toolCallCount: 3, usage: accounting.usage, now: lease.leaseStartedAt,
      owner: { kind: "turn", userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId: "root-1" } })
    expect(mocks.inspect).toHaveBeenCalledWith(capability, client, lock)
  })
  it("routes an exact active streaming Step to the private interruption writer before normal accounting", async () => {
    const interrupted = { stepId: "step-1", stepOrdinal: 1, stepAttempt: 1 }
    const stages: string[] = []
    mocks.interruptedProof.mockResolvedValueOnce(interrupted)
    mocks.claim.mockImplementationOnce(async (_input, callback) => callback(queriedClient, lock, capability))
    await expect(consumeActiveReviewedFillTerminal({ ...request, onStage: stage => { stages.push(stage) } }))
      .resolves.toEqual({ status: "interrupted", stepId: "step-1", receiptId: "pending-1" })
    expect(stages).toEqual(["interrupted_step_proof", "interrupted_terminal_write"])
    expect(mocks.interruptedProof).toHaveBeenCalledWith(queriedClient, { lease, reclaim: scope.reclaim, settled: proof }, expect.any(Function))
    expect(mocks.interruptedWriter).toHaveBeenCalledWith({ client: queriedClient, chronologyLock: lock, capability })
    expect(mocks.accounting).not.toHaveBeenCalled()
    expect(mocks.writer).not.toHaveBeenCalled()
  })
  it("retains the fixed interrupted-proof gate when legacy accounting rejects the streaming Step", async () => {
    const stages: string[] = []
    mocks.claim.mockImplementationOnce(async (_input, callback) => callback(queriedClient, lock, capability))
    mocks.interruptedProof.mockImplementationOnce(async (_client, _input, observe) => {
      observe?.("step_origin")
      return null
    })
    mocks.accounting.mockResolvedValueOnce(null)
    await expect(consumeActiveReviewedFillTerminal({ ...request, onStage: stage => { stages.push(stage) } })).rejects.toThrow()
    expect(stages).toEqual(["interrupted_step_proof", "settled_accounting", "settled_accounting_after_interrupted_proof_step_origin"])
    expect(mocks.writer).not.toHaveBeenCalled()
  })
  it("passes a private signer only through the transaction claim", async () => {
    const signer = { keyId: "test-key", privateKey: generateKeyPairSync("ed25519").privateKey }
    mocks.interruptedProof.mockResolvedValueOnce({ stepId: "step-1" })
    mocks.claim.mockImplementationOnce(async (_input, callback) => callback(queriedClient, lock, capability))
    await consumeActiveReviewedFillTerminal({ ...request, accountingSigner: signer })
    expect(mocks.claim).toHaveBeenCalledWith({ ...request, accountingSigner: signer }, expect.any(Function))
    expect(mocks.interruptedWriter).toHaveBeenCalledWith({ client: queriedClient, chronologyLock: lock, capability })
  })
  it("never reaches the writer when the capability or accounting is unavailable", async () => {
    mocks.inspect.mockReturnValueOnce(undefined)
    await expect(consumeActiveReviewedFillTerminal(request)).rejects.toThrow()
    expect(mocks.accounting).not.toHaveBeenCalled()
    mocks.accounting.mockResolvedValueOnce(null)
    await expect(consumeActiveReviewedFillTerminal(request)).rejects.toThrow()
    expect(mocks.writer).not.toHaveBeenCalled()
  })
  it("propagates accounting corruption or database failure for transaction rollback", async () => {
    const error = new Error("accounting failure")
    mocks.accounting.mockRejectedValueOnce(error)
    await expect(consumeActiveReviewedFillTerminal(request)).rejects.toBe(error)
    expect(mocks.writer).not.toHaveBeenCalled()
  })
  it("propagates a terminal writer failure instead of reporting completion", async () => {
    const error = new Error("terminal write failed")
    mocks.writer.mockRejectedValueOnce(error)
    await expect(consumeActiveReviewedFillTerminal(request)).rejects.toBe(error)
    expect(mocks.writer).toHaveBeenCalledTimes(1)
  })
  it("rejects a proof that drifts before the active admission binds", async () => {
    mocks.inspect.mockReturnValueOnce(scope).mockReturnValueOnce({ ...scope, proof: { ...proof, jobId: "other" } })
    await expect(consumeActiveReviewedFillTerminal(request)).rejects.toThrow()
    expect(mocks.writer).not.toHaveBeenCalled()
  })
  it("preserves claim denial and propagates an unconfirmed commit without claiming success", async () => {
    mocks.claim.mockResolvedValueOnce(null)
    await expect(consumeActiveReviewedFillTerminal(request)).resolves.toBeNull()
    expect(mocks.writer).not.toHaveBeenCalled()
    const error = new Error("commit acknowledgement unavailable")
    mocks.claim.mockImplementationOnce(async (_input, callback) => { await callback(client, lock, capability); throw error })
    await expect(consumeActiveReviewedFillTerminal(request)).rejects.toBe(error)
  })
  it("binds the deterministic step identity to the claim generation", async () => {
    await consumeActiveReviewedFillTerminal(request)
    const first = mocks.writer.mock.calls[0]![1].stepId
    await consumeActiveReviewedFillTerminal(request)
    expect(mocks.writer.mock.calls[1]![1].stepId).toBe(first)
    mocks.inspect.mockReturnValue({ ...scope, link: { dispatchGeneration: 3 } })
    await consumeActiveReviewedFillTerminal(request)
    expect(mocks.writer.mock.calls[2]![1].stepId).not.toBe(first)
  })
})
