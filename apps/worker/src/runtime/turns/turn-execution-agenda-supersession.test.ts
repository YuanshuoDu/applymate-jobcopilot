import { describe, expect, it, vi } from "vitest"
import { appendAgendaSuccessorStart } from "./turn-execution-agenda-supersession.js"
import type { TurnEngineEventInput } from "./turn-engine-types.js"

const owner = { kind: "turn" as const, userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root",
  taskId: "root", ownerId: "lease", leaseVersion: 2, leaseExpiresAt: new Date("2026-09-10T00:01:00Z") }
const retirement = { stepId: "step-b", eventId: "retired-b", agendaEventId: "agenda-b" }

describe("post-supersession Step start", () => {
  it("uses the actual physical ordinal and exact retired Step cause in the existing event contract", async () => {
    const append = vi.fn(async (input: TurnEngineEventInput) => ({ id: input.id }))
    const started = await appendAgendaSuccessorStart({ owner, stepId: "step-c", ordinal: 6, retirement, append })
    expect(started).toEqual({ stepId: "step-c", startEventId: expect.any(String), retirement })
    expect(append).toHaveBeenCalledExactlyOnceWith({ owner, id: started.startEventId, type: "step.started", itemId: null,
      correlationId: "step-c", causationId: "retired-b", idempotencyKey: "turn:turn:event:step-started:step-c",
      payload: { stepId: "step-c", ordinal: 6, taskId: owner.rootTaskId } })
  })

  it("rejects a conflicting stored start identity so the allocating transaction can roll back", async () => {
    await expect(appendAgendaSuccessorStart({ owner, stepId: "step-c", ordinal: 6, retirement, append: async () => ({ id: "others-start" }) }))
      .rejects.toMatchObject({ code: "persistence_conflict" })
  })
})
