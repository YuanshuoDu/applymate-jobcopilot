import { describe, expect, it, vi } from "vitest"
import { inspectChildWaitSourceLifecycle } from "./child-resume-source-wait-inspection.js"

describe("inspectChildWaitSourceLifecycle", () => {
  it("rejects a missing live owner before reading source receipts", async () => {
    const client = { query: vi.fn() }
    const lease = {
      id: "child-task-1",
      userId: "user-1",
      sessionId: "session-1",
      turnId: "turn-1",
      rootTaskId: "root-1",
      ownerId: "",
      attemptCount: 1,
      leaseExpiresAt: new Date("2026-01-01T00:00:00.000Z"),
    }
    const wait = { targetTaskIds: ["target-task-1"] }

    await expect(inspectChildWaitSourceLifecycle(client as never, lease, wait, "source-step-1", {} as never))
      .rejects.toMatchObject({ code: "wait_scope_error" })
    expect(client.query).not.toHaveBeenCalled()
  })
})
