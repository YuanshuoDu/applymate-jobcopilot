import { describe, expect, it, vi } from "vitest"
import { redactSensitiveText } from "@jobcopilot/shared"

vi.mock("@/lib/agent/control-plane/commands/transaction", () => ({ commandEventKey: (value: string) => `agent-command:${value}` }))

import { readObjectivePlanningInstructionSource } from "./objective-planning-instruction-source"

const inputId = "123e4567-e89b-42d3-a456-426614174000", clientMessageId = "client-message-1"
const content = [{ type: "text", text: "Prefer concise plans" }], createdAt = new Date("2026-10-24T12:00:00.000Z")
const input = { id: inputId, sessionId: "session-1", userId: "owner-1", targetTurnId: "turn-1", clientMessageId,
  delivery: "steer", status: "accepted", content, acceptedSequence: BigInt(9), cancelledAt: null, createdAt }
const turn = { id: "turn-1", sessionId: "session-1", userId: "owner-1", source: "user", executionMode: "canonical_task_graph" }
const item = { id: "message-item-1", sessionId: "session-1", turnId: "turn-1", taskId: null, stepId: null,
  type: "user_message", status: "completed", phase: "commentary", revision: 0,
  content: { clientMessageId, source: "user", disposition: "steered", parts: content } }
const event = { id: "event-1", sessionId: "session-1", turnId: "turn-1", itemId: item.id, taskId: null,
  type: "input.accepted", actor: "user", correlationId: "turn-1", causationId: null, idempotencyKey: `agent-command:${clientMessageId}`,
  sequence: BigInt(9), payload: { clientMessageId: redactSensitiveText(clientMessageId), delivery: "steer", disposition: "steered",
    inputId: redactSensitiveText(inputId), source: "user" } }

function client(overrides: { input?: unknown[]; turns?: unknown[]; events?: unknown[]; items?: unknown[] } = {}) {
  return {
    $queryRaw: vi.fn().mockResolvedValue([{ id: inputId }]),
    agentInput: { findMany: vi.fn().mockResolvedValue(overrides.input ?? [input]) },
    agentTurn: { findMany: vi.fn().mockResolvedValue(overrides.turns ?? [turn]) },
    agentEvent: { findMany: vi.fn().mockResolvedValue(overrides.events ?? [event]) },
    agentItem: { findMany: vi.fn().mockResolvedValue(overrides.items ?? [item]) },
  }
}

describe("objective planning instruction accepted-source proof", () => {
  it("returns only the exact owner-bound, accepted steer text and locks it for a new save", async () => {
    const tx = client()
    await expect(readObjectivePlanningInstructionSource(tx as never, "owner-1", "session-1", inputId)).resolves.toEqual({
      inputId, sourceSessionId: "session-1", turnId: "turn-1", delivery: "steer", text: "Prefer concise plans",
      acceptedSequence: "9", createdAt: createdAt.toISOString(),
    })
    expect(tx.agentInput.findMany).toHaveBeenCalledTimes(2)
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["foreign owner Turn", [input], [{ ...turn, userId: "foreign-owner" }], [event], [item]],
    ["wrong event actor", [input], [turn], [{ ...event, actor: "assistant" }], [item]],
    ["wrong event-to-item identity", [input], [turn], [event], [{ ...item, id: "other-item" }]],
    ["extra accepted-event identity", [input], [turn], [event, { ...event, id: "duplicate-event" }], [item]],
    ["attachment-bearing input", [{ ...input, content: [{ type: "text", text: "Use this" }, { type: "attachment", id: "file-1" }] }],
      [turn], [event], [{ ...item, content: { ...item.content, parts: [{ type: "text", text: "Use this" }, { type: "attachment", id: "file-1" }] } }]],
  ] as const)("rejects %s instead of trusting a matching text projection", async (_label, inputs, turns, events, items) => {
    const tx = client({ input: [...inputs], turns: [...turns], events: [...events], items: [...items] })
    await expect(readObjectivePlanningInstructionSource(tx as never, "owner-1", "session-1", inputId)).resolves.toBeNull()
  })

  it("allows an exact previously accepted cancelled input only in historical reads", async () => {
    const cancelled = { ...input, status: "cancelled", cancelledAt: new Date("2026-10-24T12:01:00.000Z") }
    const current = client({ input: [cancelled] })
    await expect(readObjectivePlanningInstructionSource(current as never, "owner-1", "session-1", inputId)).resolves.toBeNull()
    const historical = client({ input: [cancelled] })
    await expect(readObjectivePlanningInstructionSource(historical as never, "owner-1", null, inputId, true)).resolves.toMatchObject({
      inputId, turnId: "turn-1", text: "Prefer concise plans",
    })
    expect(historical.$queryRaw).not.toHaveBeenCalled()
  })
})
