import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { restoreToolCallState } from "./persisted-tool-call-state.js"
import { projectQuestionSteeringRefreshHistory } from "./persisted-question-steering-refresh.js"

const identity = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1", stepId: "step-1", callId: "call-1", callItemId: "call-item-1", resultItemId: "result-item-1" }
const code = "steering_changed_before_question_wait"
const digest = createHash("sha256").update(JSON.stringify([identity.userId, identity.sessionId, identity.turnId,
  identity.taskId, identity.stepId, identity.callId]), "utf8").digest("hex")
const refreshBase = `turn:${identity.turnId}:event:question-steering-refresh:${digest}`
const refreshIds = {
  call: `agent-question-steering-refresh-call-${digest}`,
  callItem: `agent-question-steering-refresh-call-item-${digest}`,
  resultItem: `agent-question-steering-refresh-result-item-${digest}`,
  step: `agent-question-steering-refresh-step-${digest}`,
}
type Event = Record<string, unknown>

function event(input: Partial<Event> & Pick<Event, "id" | "sequence" | "type" | "idempotencyKey">): Event {
  return { userId: identity.userId, sessionId: identity.sessionId, turnId: identity.turnId, taskId: identity.taskId,
    actor: "orchestrator", itemId: null, correlationId: identity.stepId, causationId: null,
    eventItemType: null, eventItemStepId: null, eventItemTaskId: null, payload: null, ...input }
}

function history(): { items: Event[]; events: Event[] } {
  const call = event({ id: "event-call-start-item", sequence: "1", type: "item.started",
    itemId: identity.callItemId, correlationId: identity.stepId, causationId: "model-usage-event",
    eventItemType: "tool_call", eventItemStepId: identity.stepId, eventItemTaskId: identity.taskId,
    idempotencyKey: `turn:${identity.turnId}:event:item-started:${identity.callItemId}` })
  const started = event({ id: "event-call-start", sequence: "2", type: "tool_call.started", itemId: identity.callItemId,
    correlationId: identity.callId, causationId: call.id, eventItemType: "tool_call", eventItemStepId: identity.stepId,
    eventItemTaskId: identity.taskId, idempotencyKey: `turn:${identity.turnId}:event:tool-started:${identity.callId}` })
  const callCompletedItem = event({ id: "event-call-completed-item", sequence: "3", type: "item.completed",
    itemId: identity.callItemId, correlationId: identity.callItemId, causationId: started.id,
    eventItemType: "tool_call", eventItemStepId: identity.stepId, eventItemTaskId: identity.taskId,
    idempotencyKey: `turn:${identity.turnId}:event:tool-call-completed:${identity.callId}:${identity.callItemId}:1` })
  const completed = event({ id: "event-call-completed", sequence: "4", type: "tool_call.completed",
    itemId: identity.callItemId, correlationId: identity.callId, causationId: callCompletedItem.id,
    eventItemType: "tool_call", eventItemStepId: identity.stepId, eventItemTaskId: identity.taskId,
    idempotencyKey: `turn:${identity.turnId}:event:tool-finished:${identity.callId}`,
    payload: { toolCallId: identity.callId, toolName: "agent.ask_user", status: "completed", errorCode: null, taskId: identity.taskId } })
  const resultStarted = event({ id: "event-result-start-item", sequence: "5", type: "item.started",
    itemId: identity.resultItemId, correlationId: identity.stepId, causationId: completed.id,
    eventItemType: "tool_result", eventItemStepId: identity.stepId, eventItemTaskId: identity.taskId,
    idempotencyKey: `turn:${identity.turnId}:event:item-started:${identity.resultItemId}` })
  const resultCompleted = event({ id: "event-result-completed-item", sequence: "6", type: "item.completed",
    itemId: identity.resultItemId, correlationId: identity.resultItemId, causationId: resultStarted.id,
    eventItemType: "tool_result", eventItemStepId: identity.stepId, eventItemTaskId: identity.taskId,
    idempotencyKey: `turn:${identity.turnId}:event:tool-result-completed:${identity.callId}:${identity.resultItemId}:1` })
  const refresh = event({ id: refreshIds.call, sequence: "7", type: "tool_call.failed", itemId: identity.callItemId,
    correlationId: identity.callId, causationId: resultCompleted.id, eventItemType: "tool_call",
    eventItemStepId: identity.stepId, eventItemTaskId: identity.taskId, idempotencyKey: `${refreshBase}:call`,
    payload: { toolCallId: identity.callId, toolName: "agent.ask_user", status: "failed", errorCode: code, taskId: identity.taskId } })
  const refreshCallItem = event({ id: refreshIds.callItem, sequence: "8", type: "item.completed",
    itemId: identity.callItemId, correlationId: identity.callItemId, causationId: refresh.id,
    eventItemType: "tool_call", eventItemStepId: identity.stepId, eventItemTaskId: identity.taskId,
    idempotencyKey: `${refreshBase}:call-item` })
  const refreshResultItem = event({ id: refreshIds.resultItem, sequence: "9", type: "item.completed",
    itemId: identity.resultItemId, correlationId: identity.resultItemId, causationId: refreshCallItem.id,
    eventItemType: "tool_result", eventItemStepId: identity.stepId, eventItemTaskId: identity.taskId,
    idempotencyKey: `${refreshBase}:result-item` })
  const refreshStep = event({ id: refreshIds.step, sequence: "10", type: "step.completed", itemId: null,
    correlationId: identity.stepId, causationId: refreshResultItem.id, idempotencyKey: `${refreshBase}:step`,
    payload: { stepId: identity.stepId, status: "failed", errorCode: code, toolCallCount: 1, taskId: identity.taskId } })
  const items = [
    { id: identity.callItemId, stepId: identity.stepId, taskId: identity.taskId, type: "tool_call", status: "completed", revision: 2,
      content: { toolCallId: identity.callId, toolName: "agent.ask_user", toolVersion: "1", status: "failed", errorCode: code,
        input: { question: "Which region?", choices: [{ label: "Berlin", value: "berlin" }] } } },
    { id: identity.resultItemId, stepId: identity.stepId, taskId: identity.taskId, type: "tool_result", status: "completed", revision: 2,
      content: { toolCallId: identity.callId, output: null, errorCode: code } },
  ]
  return { items, events: [call, started, callCompletedItem, completed, resultStarted, resultCompleted, refresh, refreshCallItem, refreshResultItem, refreshStep] }
}

describe("persisted question steering refresh", () => {
  it("replays the complete append-only history as one failed superseded call, never as a pending ask_user", () => {
    const fixture = history()
    const projected = projectQuestionSteeringRefreshHistory(fixture.items, fixture.events)
    expect(projected).toHaveLength(fixture.events.length - 1)
    expect(projected).not.toContain(fixture.events[3])
    const restored = restoreToolCallState(fixture.items, fixture.events)
    expect(restored.pending).toEqual([])
    expect(restored.observations).toHaveLength(1)
    expect(restored.observations[0]?.content).toMatchObject({ toolCallId: identity.callId, toolName: "agent.ask_user", status: "failed", errorCode: code })
  })

  it.each([
    ["missing original completion", (events: Event[]) => events.splice(3, 1)],
    ["wrong refresh owner", (events: Event[]) => { events[6]!.userId = "foreign-user" }],
    ["wrong refresh causal parent", (events: Event[]) => { events[6]!.causationId = "unrelated-event" }],
    ["reordered completion sequence", (events: Event[]) => { events[3]!.sequence = "2" }],
    ["missing refresh step", (events: Event[]) => events.splice(9, 1)],
    ["duplicate original completion", (events: Event[]) => events.splice(4, 0, { ...events[3]! })],
  ])("fails closed for %s", (_label, mutate) => {
    const fixture = history()
    mutate(fixture.events)
    expect(() => restoreToolCallState(fixture.items, fixture.events)).toThrow("tool_result_replay_uncertain")
  })
})
