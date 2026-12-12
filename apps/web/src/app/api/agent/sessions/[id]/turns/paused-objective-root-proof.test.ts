import { describe, expect, it, vi } from "vitest"
import type { Prisma } from "@prisma/client"

import { readPausedObjectiveRootProof } from "./paused-objective-root-proof"

const userId = "user_1", sessionId = "session_1", turnId = "turn_1", rootTaskId = "root_1"
const createdAt = new Date("2026-08-31T01:07:00.000Z"), updatedAt = new Date("2026-08-31T01:07:01.000Z")

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: turnId, sessionId, source: "user", executionMode: "canonical_task_graph", status: "queued", revision: 7,
    input: { goal: "Original objective", intent: { kind: "objective_task_graph_execution", version: 1 } },
    rootTaskId, createdAt, updatedAt, completedAt: null, steps: [], items: [], ...overrides,
  }
}

function event(overrides: Record<string, unknown> = {}) {
  return {
    type: "session.paused", turnId, taskId: rootTaskId, actor: "orchestrator", itemId: null,
    correlationId: turnId, causationId: "private-pause-receipt",
    payload: { pauseRequestEventId: "private-pause-receipt", turnId }, ...overrides,
  }
}

function proofClient(value: unknown = { events: [event()], tasks: [{ id: rootTaskId, updatedAt }] }) {
  const findFirst = vi.fn().mockResolvedValue(value)
  return { client: { agentSession: { findFirst } } as unknown as Prisma.TransactionClient, findFirst }
}

describe("paused Objective Root proof", () => {
  it("reads the exact owned paused Session and original queued Root through the caller transaction", async () => {
    const { client, findFirst } = proofClient()
    await expect(readPausedObjectiveRootProof(client, userId, sessionId, row())).resolves.toEqual({
      sessionId, turnId, rootTaskId, turnRevision: 7, createdAt: createdAt.toISOString(),
      updatedAt: updatedAt.toISOString(), rootUpdatedAt: updatedAt.toISOString(),
    })
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: sessionId, userId, status: "paused" },
      select: {
        events: { where: { type: { in: ["session.pause_requested", "session.pause_blocked", "session.paused", "session.resume_requested", "session.resumed"] } },
          orderBy: { sequence: "desc" }, take: 1,
          select: { type: true, turnId: true, taskId: true, actor: true, itemId: true, correlationId: true, causationId: true, payload: true } },
        tasks: { where: { id: rootTaskId, rootTaskId, sessionId, turnId, parentTaskId: null, role: "orchestrator", taskType: "root",
          status: "queued", completedAt: null, interruptRequestedAt: null }, take: 1, select: { id: true, updatedAt: true } },
      },
    })
  })

  it.each([
    ["foreign owner", null], ["missing event", { events: [], tasks: [{ id: rootTaskId, updatedAt }] }],
    ["missing Root", { events: [event()], tasks: [] }], ["wrong event", { events: [event({ type: "session.resumed" })], tasks: [{ id: rootTaskId, updatedAt }] }],
    ["wrong Turn", { events: [event({ turnId: "foreign_turn" })], tasks: [{ id: rootTaskId, updatedAt }] }],
    ["wrong Root", { events: [event({ taskId: "foreign_root" })], tasks: [{ id: rootTaskId, updatedAt }] }],
    ["wrong actor", { events: [event({ actor: "user" })], tasks: [{ id: rootTaskId, updatedAt }] }],
    ["wrong correlation", { events: [event({ correlationId: "foreign_turn" })], tasks: [{ id: rootTaskId, updatedAt }] }],
    ["bad causation", { events: [event({ causationId: null })], tasks: [{ id: rootTaskId, updatedAt }] }],
    ["extra payload", { events: [event({ payload: { ...event().payload, private: true } })], tasks: [{ id: rootTaskId, updatedAt }] }],
  ])("fails closed for %s evidence", async (_label, evidence) => {
    const { client } = proofClient(evidence)
    await expect(readPausedObjectiveRootProof(client, userId, sessionId, row())).resolves.toBeUndefined()
  })

  it.each([
    ["no Turn", null], ["foreign source", row({ source: "automation" })], ["legacy mode", row({ executionMode: "legacy" })],
    ["not queued", row({ status: "in_progress" })], ["completed", row({ completedAt: updatedAt })],
    ["missing Root", row({ rootTaskId: null })], ["malformed intent", row({ input: { goal: "Original objective", intent: { kind: "objective_task_graph_execution", version: 2 } } })],
    ["blank goal", row({ input: { goal: " ", intent: { kind: "objective_task_graph_execution", version: 1 } } })],
  ])("does not query for an ineligible %s", async (_label, turn) => {
    const { client, findFirst } = proofClient()
    await expect(readPausedObjectiveRootProof(client, userId, sessionId, turn as never)).resolves.toBeUndefined()
    expect(findFirst).not.toHaveBeenCalled()
  })
})
