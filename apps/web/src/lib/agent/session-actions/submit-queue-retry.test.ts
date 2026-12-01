import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ findFirst: vi.fn(), updateMany: vi.fn() }))
vi.mock("@/lib/db", () => ({ db: { applicationTask: { findFirst: mocks.findFirst, updateMany: mocks.updateMany } } }))

import { captureSubmitQueueRetryAttempt, markSubmitQueueRetry } from "./submit-queue-retry"

const input = { applicationTaskId: "task_1", userId: "user_1", sessionId: "session_1", jobId: "job_1", fillTurnId: "fill_turn_1" }

describe("submit queue retry fence", () => {
  beforeEach(() => {
    mocks.findFirst.mockReset()
    mocks.updateMany.mockReset().mockResolvedValue({ count: 1 })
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
    await markSubmitQueueRetry({ ...input, workerTaskId: "worker_1" }, "queue unavailable")

    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: {
        id: "task_1", userId: "user_1", sessionId: "session_1", jobId: "job_1", fillTurnId: "fill_turn_1",
        fillTurnSessionId: "session_1", fillTurnUserId: "user_1", workerTaskId: "worker_1",
        status: "waiting_for_authorization", checkpoint: "form_filled",
      },
      data: { status: "waiting_for_authorization", checkpoint: "queue_retry", error: "queue unavailable" },
    })
  })
})
