import { APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_SCHEMA, applicationFillTerminalOnlyReceiptIdentity,
  type ApplicationFillTerminalOnlyReceipt } from "@jobcopilot/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { newSubmitQueueWriteError, OriginalFillCompletionAdmissionError, SUBMIT_NOT_READY } from "@/lib/auto-apply-submit-transaction"

const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(), updateMany: vi.fn(), findReceipt: vi.fn(), acquireFence: vi.fn(), lockMaterial: vi.fn(), findTurn: vi.fn(),
}))
vi.mock("@/lib/db", () => ({ db: {
  applicationTask: { findFirst: mocks.findFirst },
  $transaction: (work: (tx: object) => unknown) => work({
    applicationTask: { updateMany: mocks.updateMany }, agentOutbox: { findUnique: mocks.findReceipt },
    agentTurn: { findFirst: mocks.findTurn },
  }),
} }))
vi.mock("../source-material-fence", () => ({ acquireSourceMaterialFence: mocks.acquireFence }))
vi.mock("../approval/reviewed-submit-material", () => ({ lockAndReadReviewedSubmitMaterial: mocks.lockMaterial }))

import { captureSubmitQueueRetryAttempt, markSubmitQueueRetry } from "./submit-queue-retry"

const input = { applicationTaskId: "task_1", userId: "user_1", sessionId: "session_1", jobId: "job_1", fillTurnId: "fill_turn_1" }
const attempt = { ...input, workerTaskId: "worker_1" }
const approvalId = "application-fill:task_1:fill_turn_1", receiptNonce = "synthetic-explicit-nonce"
const constraintHash = "a".repeat(64)
const completion: ApplicationFillTerminalOnlyReceipt = {
  ...input, approvalId, constraintHash, schemaVersion: APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_SCHEMA,
  rootTaskId: "root_1", fillerTaskId: "filler_1", fillerAttemptCount: 1, priorLeaseVersion: 1,
  approvedTurnRevision: 7, decisionEventId: "decision", wakeEventId: "wake", wakeOutboxId: "wake-outbox",
  dispatchId: "dispatch", dispatchGeneration: 3,
}
const acknowledged = { ...applicationFillTerminalOnlyReceiptIdentity(completion), payload: completion,
  publishedAt: new Date("2026-11-22T10:00:00Z"), attemptCount: 1, lastError: null }
const pending = { ...acknowledged, publishedAt: null, attemptCount: 0 }

function failure(cause = new Error("queue unavailable")) {
  return { cause, message: cause.message, approvalId, receiptNonce }
}

describe("submit queue retry fence", () => {
  beforeEach(() => {
    mocks.findFirst.mockReset()
    mocks.updateMany.mockReset().mockResolvedValue({ count: 1 })
    mocks.findReceipt.mockReset().mockResolvedValue(null)
    mocks.acquireFence.mockReset().mockResolvedValue(undefined)
    mocks.lockMaterial.mockReset().mockResolvedValue({ mode: "reviewed", scopeHash: constraintHash })
    mocks.findTurn.mockReset().mockResolvedValue({ id: input.fillTurnId })
  })

  it("captures the exact approved Fill Turn and original worker attempt", async () => {
    mocks.findFirst.mockResolvedValueOnce({ workerTaskId: "worker_1" })

    await expect(captureSubmitQueueRetryAttempt(input)).resolves.toEqual({ ...input, workerTaskId: "worker_1" })
    expect(mocks.findFirst).toHaveBeenCalledWith({
      where: {
        id: "task_1", userId: "user_1", sessionId: "session_1", jobId: "job_1", fillTurnId: "fill_turn_1",
        fillTurnSessionId: "session_1", fillTurnUserId: "user_1", status: "waiting_for_authorization", checkpoint: "form_filled",
      },
      select: { workerTaskId: true },
    })
  })

  it("does not capture an already queued or changed attempt", async () => {
    mocks.findFirst.mockResolvedValueOnce(null)

    await expect(captureSubmitQueueRetryAttempt(input)).resolves.toBeNull()
  })

  it("marks queue_retry only against the captured Fill Turn and worker attempt", async () => {
    await markSubmitQueueRetry(attempt, failure())

    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: {
        id: "task_1", userId: "user_1", sessionId: "session_1", jobId: "job_1", fillTurnId: "fill_turn_1",
        fillTurnSessionId: "session_1", fillTurnUserId: "user_1", workerTaskId: "worker_1",
        status: "waiting_for_authorization", checkpoint: "form_filled",
      },
      data: { status: "waiting_for_authorization", checkpoint: "queue_retry", error: "queue unavailable" },
    })
  })

  it("keeps the original Fill checkpoint when a completion receipt appeared before the retry note", async () => {
    mocks.findReceipt.mockResolvedValueOnce(pending)
    await markSubmitQueueRetry(attempt, failure())
    expect(mocks.acquireFence).toHaveBeenCalledWith(expect.anything(), [input.userId])
    expect(mocks.acquireFence.mock.invocationCallOrder[0]).toBeLessThan(mocks.findReceipt.mock.invocationCallOrder[0]!)
    expect(mocks.findReceipt).toHaveBeenCalledExactlyOnceWith({
      where: { idempotencyKey: "reviewed-fill-terminal-only:fill_turn_1" }, select: { id: true },
    })
    expect(mocks.updateMany).not.toHaveBeenCalled()
  })

  it("does not mistake the original deferral for a queue failure after the Fill commits", async () => {
    const deferral = new OriginalFillCompletionAdmissionError("conflict", SUBMIT_NOT_READY)
    mocks.findReceipt.mockResolvedValue(acknowledged)
    await markSubmitQueueRetry(attempt, failure(deferral))
    expect(mocks.findReceipt).not.toHaveBeenCalled()
    expect(mocks.updateMany).not.toHaveBeenCalled()
  })

  it("only notes a genuine write failure after exactly re-proving the completed original attempt", async () => {
    const cause = newSubmitQueueWriteError(completion)
    mocks.findReceipt.mockResolvedValue(acknowledged)
    await markSubmitQueueRetry(attempt, failure(cause))

    expect(mocks.lockMaterial).toHaveBeenCalledExactlyOnceWith(expect.anything(), { ...input, approvalId, receiptNonce })
    expect(mocks.lockMaterial.mock.invocationCallOrder[0]).toBeLessThan(mocks.findReceipt.mock.invocationCallOrder[0]!)
    expect(mocks.findTurn).toHaveBeenCalledExactlyOnceWith({
      where: { id: input.fillTurnId, sessionId: input.sessionId, userId: input.userId, rootTaskId: completion.rootTaskId, status: "completed" },
      select: { id: true },
    })
    expect(mocks.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        id: input.applicationTaskId, userId: input.userId, sessionId: input.sessionId, jobId: input.jobId, fillTurnId: input.fillTurnId,
        fillTurnSessionId: input.sessionId, fillTurnUserId: input.userId, workerTaskId: attempt.workerTaskId,
        status: "waiting_for_authorization", checkpoint: "form_filled",
      },
      data: { status: "waiting_for_authorization", checkpoint: "queue_retry", error: cause.message },
    })
  })

  it.each([
    ["missing", null],
    ["pending", pending],
    ["another owner", { ...acknowledged, payload: { ...completion, userId: "other_owner" } }],
    ["another dispatch", { ...acknowledged, payload: { ...completion, dispatchId: "other_dispatch" } }],
    ["ambiguous acknowledgement", { ...acknowledged, attemptCount: 2 }],
  ])("keeps the checkpoint when the exact write-failure receipt is %s", async (_label, row) => {
    mocks.findReceipt.mockResolvedValue(row)
    await markSubmitQueueRetry(attempt, failure(newSubmitQueueWriteError(completion)))
    expect(mocks.updateMany).not.toHaveBeenCalled()
  })

  it("does not note a retry after the approved material changes", async () => {
    mocks.lockMaterial.mockResolvedValue({ mode: "reviewed", scopeHash: "b".repeat(64) })
    mocks.findReceipt.mockResolvedValue(acknowledged)
    await markSubmitQueueRetry(attempt, failure(newSubmitQueueWriteError(completion)))
    expect(mocks.findReceipt).not.toHaveBeenCalled()
    expect(mocks.updateMany).not.toHaveBeenCalled()
  })

  it("does not copy a message with the same text into the private lane", async () => {
    mocks.findReceipt.mockResolvedValue(acknowledged)
    const typed = newSubmitQueueWriteError(completion)
    await markSubmitQueueRetry(attempt, failure(new Error(typed.message)))
    expect(mocks.lockMaterial).not.toHaveBeenCalled()
    expect(mocks.updateMany).not.toHaveBeenCalled()
  })
})
