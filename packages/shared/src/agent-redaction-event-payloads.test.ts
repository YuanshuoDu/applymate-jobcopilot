import { describe, expect, it } from "vitest"
import { redactAgentEvent } from "./agent-redaction"

import { validRootAcceptedInputPayload, validatedPayloadFields, type AgentEventPayloadGuards } from "./agent-redaction-event-payloads"
import type { AgentEventRoutingContext } from "./agent-event-routing"

const guards: AgentEventPayloadGuards = {
  record: (value): Record<string, unknown> | null => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null,
  opaqueId: (value): value is string => typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value,
  nullableId: (value): value is string | null => value === null || typeof value === "string" && value.length > 0 && value.trim() === value,
  validTimestamp: (value): value is string => typeof value === "string" && Number.isFinite(Date.parse(value)),
  jsonValue: (value): value is import("@jobcopilot/agent-protocol").RepositoryJsonValue => value !== undefined,
  isNestedAgentItem: () => true,
}

const inputId = "12345678-1234-4abc-8abc-123456789012"
const turnId = "23456789-2345-4bcd-9bcd-234567890123"
const route: AgentEventRoutingContext = {
  sessionId: "34567890-3456-4cde-acde-345678901234", turnId, itemId: "45678901-4567-4def-8def-456789012345",
  taskId: null, actor: "user", correlationId: turnId, causationId: null, outboxTopic: "agent.session.event",
}
const payload = {
  inputId, clientMessageId: "caller-415-555-0100@example.test", delivery: "steer", source: "user", disposition: "steered",
}

describe("accepted input redaction contracts", () => {
  it("authorizes only the server input UUID for an exact root accepted event", () => {
    expect(validRootAcceptedInputPayload("input.accepted", payload, route, guards)).toBe(true)
    expect(validatedPayloadFields("input.accepted", payload, route, guards)).toEqual(["inputId"])
    expect(validRootAcceptedInputPayload("input.accepted", { ...payload, source: "automation" }, { ...route, actor: "system" }, guards)).toBe(true)
  })

  it("rejects malformed or non-root envelopes without preserving any input identity", () => {
    const cases: Array<{ payload: unknown; route: AgentEventRoutingContext }> = [
      { payload: { ...payload, extra: true }, route },
      { payload: { ...payload, inputId: "[REDACTED_PHONE]" }, route },
      { payload, route: { ...route, taskId: "task_1" } },
      { payload, route: { ...route, itemId: null } },
      { payload, route: { ...route, causationId: "event_1" } },
      { payload, route: { ...route, actor: "system" } },
      { payload: { ...payload, source: "automation" }, route },
      { payload: { ...payload, disposition: "unknown" }, route },
    ]
    for (const entry of cases) {
      expect(validRootAcceptedInputPayload("input.accepted", entry.payload, entry.route, guards)).toBe(false)
      const row = guards.record(entry.payload)
      expect(row && validatedPayloadFields("input.accepted", row, entry.route, guards)).toBeNull()
    }
    expect(validRootAcceptedInputPayload("task.updated", payload, route, guards)).toBe(false)
  })

  it("keeps the separate task-message input contract distinct", () => {
    const taskRoute = { ...route, taskId: "task_1" }
    const taskPayload = { messageId: "56789012-5678-4abc-8abc-567890123456", clientMessageId: "client_1", delivery: "follow_up", source: "user",
      disposition: "queued_follow_up", targetAttemptCount: 2, item: {} }
    expect(validRootAcceptedInputPayload("input.accepted", taskPayload, taskRoute, guards)).toBe(false)
    expect(validatedPayloadFields("input.accepted", taskPayload, taskRoute, guards)).toEqual(["messageId"])
  })
})

describe("approval cancellation redaction contracts", () => {
  const approvalId = "approval_1"
  const itemId = `agent-wait:approval:${approvalId}`
  const cancellationRoute: AgentEventRoutingContext = {
    ...route,
    itemId,
    taskId: null,
    actor: "system",
    correlationId: approvalId,
    causationId: "interrupt_1",
    outboxTopic: "agent.session.event",
  }
  const cancellation = {
    waitKind: "approval",
    waitId: approvalId,
    itemId,
    turnId,
    toolCallId: null,
    outcome: "cancelled",
    reason: "interrupt",
  }

  it("preserves canonical cancellation IDs for null and task-bound routes", () => {
    for (const taskId of [null, "task_1"]) {
      expect(validatedPayloadFields("approval.resolved", cancellation, { ...cancellationRoute, taskId }, guards))
        .toEqual(["waitId", "itemId", "turnId", "toolCallId"])
    }
  })

  it("rejects malformed, extra, and route-mismatched cancellation fields", () => {
    const cases: Array<{ payload: Record<string, unknown>; route: AgentEventRoutingContext }> = [
      { payload: { ...cancellation, extra: true }, route: cancellationRoute },
      { payload: { ...cancellation, turnId: "foreign_turn" }, route: cancellationRoute },
      { payload: { ...cancellation, itemId: "agent-wait:approval:foreign_approval" }, route: cancellationRoute },
      { payload: { ...cancellation, outcome: "rejected" }, route: cancellationRoute },
      { payload: { ...cancellation, reason: "user" }, route: cancellationRoute },
      { payload: cancellation, route: { ...cancellationRoute, turnId: "foreign_turn" } },
      { payload: cancellation, route: { ...cancellationRoute, itemId: "agent-wait:approval:foreign_approval" } },
      { payload: cancellation, route: { ...cancellationRoute, correlationId: "foreign_approval" } },
      { payload: cancellation, route: { ...cancellationRoute, causationId: null } },
      { payload: cancellation, route: { ...cancellationRoute, actor: "user" } },
      { payload: cancellation, route: { ...cancellationRoute, outboxTopic: "agent.turn.wakeup" } },
      { payload: cancellation, route: { ...cancellationRoute, taskId: "" } },
    ]

    for (const entry of cases) {
      expect(validatedPayloadFields("approval.resolved", entry.payload, entry.route, guards)).toBeNull()
    }
    expect(validatedPayloadFields("task.updated", cancellation, cancellationRoute, guards)).toBeNull()
  })
})

describe("approval resolution availability redaction contract", () => {
  const approvalId = "approval_1"
  const itemId = `agent-wait:approval:${approvalId}`
  const approvalRoute: AgentEventRoutingContext = {
    ...route, itemId, taskId: null, actor: "user", correlationId: approvalId, causationId: itemId,
  }
  const resolved = {
    waitKind: "approval", waitId: approvalId, itemId, turnId, toolCallId: "call_1",
    status: "approved", nextTurnRevision: 5, answerAvailable: false,
  }

  it.each([null, "task_1"] as const)("preserves the false availability bit only on a canonical resolution with task lineage %s", taskId => {
    expect(validatedPayloadFields("approval.resolved", resolved, { ...approvalRoute, taskId }, guards))
      .toEqual(["sessionId", "waitId", "itemId", "turnId", "toolCallId", "answerAvailable"])
  })

  it("does not preserve the availability bit on malformed, extra, or misrouted payloads", () => {
    const cases: Array<{ payload: Record<string, unknown>; route: AgentEventRoutingContext }> = [
      { payload: { ...resolved, answerAvailable: true }, route: approvalRoute },
      { payload: { ...resolved, answerAvailable: "[REDACTED]" }, route: approvalRoute },
      { payload: { ...resolved, answerAvailable: null }, route: approvalRoute },
      { payload: { ...resolved, answer: "candidate@example.test" }, route: approvalRoute },
      { payload: { ...resolved, unexpected: "private" }, route: approvalRoute },
      { payload: { ...resolved, turnId: "foreign_turn" }, route: approvalRoute },
      { payload: resolved, route: { ...approvalRoute, correlationId: "foreign_approval" } },
    ]

    for (const entry of cases) {
      const fields = validatedPayloadFields("approval.resolved", entry.payload, entry.route, guards)
      expect(fields?.includes("answerAvailable") ?? false).toBe(false)
    }
  })
})

describe("reviewed approval wakeup availability redaction contract", () => {
  const reviewTurnId = "reviewed_turn_1"
  const waitId = `reviewed-application-review:${reviewTurnId}`
  const itemId = `agent-wait:approval:${waitId}`
  const toolCallId = `review_application:${reviewTurnId}`
  const wakeupPayload = {
    waitKind: "approval", waitId, itemId, turnId: reviewTurnId, toolCallId,
    status: "approved", nextTurnRevision: 7, answerAvailable: false,
  }
  const wakeupRoute: AgentEventRoutingContext = {
    ...route, turnId: reviewTurnId, itemId, taskId: null, actor: "user", correlationId: reviewTurnId,
    causationId: "approval_resolved_event_1", outboxTopic: "agent.turn.wakeup",
  }
  const redactWakeup = (payload: Record<string, unknown>, routing = wakeupRoute) =>
    redactAgentEvent({ type: "turn.wakeup", body: "", data: payload, routing }).data as Record<string, unknown>

  it.each(["approved", "rejected"] as const)("preserves only the closed same-Turn reviewed false bit for %s", status => {
    const safe = redactWakeup({ ...wakeupPayload, status })
    expect(safe.answerAvailable).toBe(false)
  })

  it("keeps availability redacted for other identities, routes, shapes, and answer data", () => {
    const ordinaryWaitId = "ordinary_approval"
    const ordinaryItemId = `agent-wait:approval:${ordinaryWaitId}`
    const cases: Array<{ payload: Record<string, unknown>; routing?: AgentEventRoutingContext }> = [
      { payload: { ...wakeupPayload, answerAvailable: true } },
      { payload: { ...wakeupPayload, answerAvailable: "[REDACTED]" } },
      { payload: { ...wakeupPayload, extra: true } },
      { payload: { ...wakeupPayload, toolCallId: "review_application:foreign_turn" } },
      { payload: { ...wakeupPayload, status: "cancelled" } },
      { payload: { ...wakeupPayload, nextTurnRevision: 0 } },
      { payload: { ...wakeupPayload, waitId: ordinaryWaitId, itemId: ordinaryItemId, toolCallId: "ordinary_call" },
        routing: { ...wakeupRoute, itemId: ordinaryItemId } },
      { payload: wakeupPayload, routing: { ...wakeupRoute, turnId: "foreign_turn" } },
      { payload: wakeupPayload, routing: { ...wakeupRoute, correlationId: "foreign_turn" } },
      { payload: wakeupPayload, routing: { ...wakeupRoute, itemId: "foreign_item" } },
      { payload: wakeupPayload, routing: { ...wakeupRoute, causationId: null } },
      { payload: wakeupPayload, routing: { ...wakeupRoute, actor: "system" } },
      { payload: wakeupPayload, routing: { ...wakeupRoute, outboxTopic: "agent.session.event" } },
      { payload: wakeupPayload, routing: { ...wakeupRoute, taskId: "task_1" } },
    ]
    for (const entry of cases) expect(redactWakeup(entry.payload, entry.routing).answerAvailable).toBe("[REDACTED]")

    const missing = redactWakeup({ ...wakeupPayload, answerAvailable: undefined })
    expect(missing).not.toHaveProperty("answerAvailable")
    const privateData = redactWakeup({ ...wakeupPayload, answer: "private answer", rawText: "private source" })
    expect(privateData.answerAvailable).toBe("[REDACTED]")
    expect(privateData.answer).toBe("[REDACTED]")
    expect(privateData.rawText).toBe("[REDACTED]")
  })
})

describe("question cancellation redaction contracts", () => {
  const questionId = "question_1"
  const itemId = `agent-wait:question:${questionId}`
  const questionRoute: AgentEventRoutingContext = {
    ...route,
    itemId,
    taskId: null,
    actor: "system",
    correlationId: questionId,
    causationId: "interrupt_1",
    outboxTopic: "agent.session.event",
  }
  const cancellation = {
    waitKind: "question",
    waitId: questionId,
    itemId,
    toolCallId: null,
    outcome: "cancelled",
    reason: "interrupt",
  }

  it("preserves only canonical question cancellation identifiers", () => {
    expect(validatedPayloadFields("question.cancelled", cancellation, questionRoute, guards))
      .toEqual(["waitId", "itemId", "toolCallId"])
  })

  it("rejects extra, malformed, and route-mismatched question cancellation fields", () => {
    const cases: Array<{ payload: Record<string, unknown>; route: AgentEventRoutingContext }> = [
      { payload: { ...cancellation, turnId }, route: questionRoute },
      { payload: { ...cancellation, question: "private question" }, route: questionRoute },
      { payload: { ...cancellation, options: ["private option"] }, route: questionRoute },
      { payload: { ...cancellation, answer: "private answer" }, route: questionRoute },
      { payload: { ...cancellation, itemId: "agent-wait:question:foreign_question" }, route: questionRoute },
      { payload: { ...cancellation, outcome: "answered" }, route: questionRoute },
      { payload: cancellation, route: { ...questionRoute, taskId: "task_1" } },
      { payload: cancellation, route: { ...questionRoute, correlationId: "foreign_question" } },
      { payload: cancellation, route: { ...questionRoute, actor: "user" } },
      { payload: cancellation, route: { ...questionRoute, causationId: null } },
      { payload: cancellation, route: { ...questionRoute, outboxTopic: "agent.turn.wakeup" } },
    ]

    for (const entry of cases) {
      expect(validatedPayloadFields("question.cancelled", entry.payload, entry.route, guards)).toBeNull()
    }
  })
})
