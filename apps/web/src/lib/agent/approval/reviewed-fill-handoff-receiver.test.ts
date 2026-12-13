import { describe, expect, it, vi } from "vitest"
import type { PrismaClient } from "@prisma/client"
import { buildReviewedFillHandoffOutboxData } from "@jobcopilot/shared"

import { receiveReviewedFillHandoff, ReviewedFillHandoffNotFoundError } from "./reviewed-fill-handoff-receiver"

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
    { ...stored, publishedAt: "not-a-date" },
    { ...stored, publishedAt: new Date("invalid") },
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
})
