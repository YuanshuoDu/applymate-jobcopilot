import { describe, expect, it, vi } from "vitest"

import type { AtomicTurnCompletionInput } from "./turn-engine-types.js"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { terminalEvents, terminalObjectiveShortlistEvent } from "./turn-engine-terminal-events.js"

const { build } = vi.hoisted(() => ({ build: vi.fn() }))
vi.mock("../subagents/objective-verified-shortlist-proof.js", () => ({ buildCompletedObjectiveShortlist: build }))

const owner: TurnExecutionOwnerFence = {
  kind: "turn", userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1",
  rootTaskId: "root-1", ownerId: "worker-1", leaseVersion: 1, leaseExpiresAt: new Date(1),
}
const input: AtomicTurnCompletionInput & { owner: TurnExecutionOwnerFence } = {
  owner, finalItemId: "item-1", stepId: "step-1", stepCount: 1, toolCallCount: 2,
  finalContent: { text: "Objective complete" },
  usage: { inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0 },
}
const terminalId = "turn:turn-1:event:turn-completed"
const turn = { source: "user", executionMode: "canonical_task_graph", input: { intent: { kind: "objective_task_graph_execution", version: 1 } } }
const client = { query: vi.fn() } as unknown as Parameters<typeof terminalObjectiveShortlistEvent>[0]

describe("terminal event construction", () => {
  it("preserves the canonical public event keys, order, and completion payload", () => {
    const events = terminalEvents(input, "saved-step-event")
    expect(events.map(event => [event.type, event.idempotencyKey])).toEqual([
      ["item.started", "turn:turn-1:event:item-started:item-1"],
      ["item.completed", "turn:turn-1:event:final-completed:item-1:1"],
      ["turn.completed", terminalId],
    ])
    expect(events[0]?.causationId).toBe("saved-step-event")
    expect(events[2]?.payload).toEqual({ turnId: owner.turnId, taskId: owner.taskId, finalItemId: input.finalItemId, usage: input.usage })
  })

  it("links only an exact ordinary Objective receipt to the already saved terminal event", async () => {
    build.mockClear().mockResolvedValueOnce({ authority: { source: { graphItemId: "graph-1" } } })
    await expect(terminalObjectiveShortlistEvent(client, input, { ...turn, input: { intent: {
      kind: "interactive_discovery_shortlist", version: 1,
    } } }, terminalId)).resolves.toBeNull()
    await expect(terminalObjectiveShortlistEvent(client, input, { ...turn, input: { ...turn.input, automationRunMode: "scheduled" } },
      terminalId)).resolves.toBeNull()
    await expect(terminalObjectiveShortlistEvent(client, input, turn, terminalId)).resolves.toMatchObject({
      type: "agent.plan.objective_verified_shortlist", id: "turn:turn-1:event:objective-verified-shortlist",
      itemId: input.finalItemId, correlationId: "graph-1", causationId: terminalId,
    })
    expect(build).toHaveBeenCalledOnce()
  })
})
