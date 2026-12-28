import { describe, expect, it } from "vitest"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import type { RepairRepetitionPrior } from "../subagents/task-graph-repair-restart.js"
import type { CanonicalTurnState } from "../canonical-turn-state.js"
import { bindRepairRepetitionPrior, readRepairRepetitionTextItemEvents, takeRepairRepetitionPrior, uniqueRepairRepetitionEvent, validRepairRepetitionEventSet } from "./task-graph-repair-repetition-resume.js"

const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" }
function itemEvents(kind: "reasoning_summary" | "agent_message", startSequence: number, itemId: string) {
  const prefix = kind === "reasoning_summary" ? "reasoning" : "commentary"
  const event = (sequence: number, type: string, key: string, correlationId: string, causationId: string | null) => ({
    id: `${kind}-${sequence}`, sequence: String(sequence), type, actor: "orchestrator", ...scope, taskId: scope.rootTaskId,
    itemId, correlationId, causationId, idempotencyKey: `turn:${scope.turnId}:event:${key}`,
    eventItemType: kind, eventItemStepId: "step-1", eventItemTaskId: scope.rootTaskId, payload: null,
  })
  const started = event(startSequence, "item.started", `item-started:${itemId}`, "step-1", "usage")
  const delta = event(startSequence + 1, "item.delta", `${prefix}-delta:${itemId}:1`, itemId, started.id)
  const completed = event(startSequence + 2, "item.completed", `${prefix}-completed:${itemId}:2`, itemId, delta.id)
  return [started, delta, completed]
}
function state(): CanonicalTurnState {
  return {
    scope: { userId: scope.userId }, source: "user", ordinaryObjectiveContextBinding: true,
    intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, rootTaskId: scope.rootTaskId, pendingToolCalls: [],
    resume: { nextOrdinal: 1, inputThroughSequence: 9n } as never,
  } as unknown as CanonicalTurnState
}

describe("repair repetition recovery state", () => {
  it("accepts only zero or one ordered complete reasoning and commentary writer chain", () => {
    const reasoning = itemEvents("reasoning_summary", 4, "reasoning-item")
    const commentary = itemEvents("agent_message", 7, "commentary-item")
    const ordered = [...reasoning, ...commentary]
    expect(readRepairRepetitionTextItemEvents(ordered, scope, "step-1", new Set())).toEqual(ordered)
    expect(readRepairRepetitionTextItemEvents([], scope, "step-1", new Set())).toEqual([])
    expect(readRepairRepetitionTextItemEvents([...commentary, ...reasoning], scope, "step-1", new Set())).toEqual(ordered)
    const reversedChronology = [...itemEvents("agent_message", 4, "commentary-first"), ...itemEvents("reasoning_summary", 7, "reasoning-last")]
    expect(readRepairRepetitionTextItemEvents(reversedChronology, scope, "step-1", new Set())).toBeUndefined()
    expect(readRepairRepetitionTextItemEvents([...ordered, ...itemEvents("reasoning_summary", 10, "reasoning-extra")], scope, "step-1", new Set())).toBeUndefined()
    expect(readRepairRepetitionTextItemEvents(reasoning.map((row, index) => index === 1 ? { ...row, idempotencyKey: "wrong" } : row), scope, "step-1", new Set())).toBeUndefined()
    expect(readRepairRepetitionTextItemEvents(reasoning.map((row, index) => index === 1 ? { ...row, causationId: "wrong" } : row), scope, "step-1", new Set())).toBeUndefined()
  })

  it("uses semantic event identity and rejects ambiguous event sets", () => {
    const callStarted = { id: "call-start", sequence: "1", type: "item.started", actor: "orchestrator", ...scope,
      taskId: scope.rootTaskId, itemId: "call-item", correlationId: "step-1", idempotencyKey: "call-key" }
    const resultStarted = { ...callStarted, id: "result-start", sequence: "2", itemId: "result-item" }
    const rows = [callStarted, resultStarted]
    expect(uniqueRepairRepetitionEvent(rows, scope, "item.started", "step-1", "call-item")).toBe(callStarted)
    expect(uniqueRepairRepetitionEvent([...rows, { ...callStarted, id: "duplicate", sequence: "3" }], scope, "item.started", "step-1", "call-item")).toBeUndefined()
    expect(validRepairRepetitionEventSet(rows, scope)).toBe(true)
    expect(validRepairRepetitionEventSet([...rows, { ...callStarted, id: "duplicate", sequence: "1" }], scope)).toBe(false)
  })

  it("binds an opaque prior to one exact eligible canonical state and consumes it once", () => {
    const prior = Object.freeze({}) as RepairRepetitionPrior
    const loaded = state()
    bindRepairRepetitionPrior(loaded, scope, prior)
    expect(takeRepairRepetitionPrior(loaded)).toBe(prior)
    expect(takeRepairRepetitionPrior(loaded)).toBeUndefined()
    expect(loaded).not.toHaveProperty("repairRepetitionPrior")
  })

  it.each([
    ["foreign owner", { ...scope, userId: "other" }, { source: "user" }],
    ["foreign Root", { ...scope, rootTaskId: "other" }, { source: "user" }],
    ["automation", scope, { source: "automation" }],
    ["pending tool", scope, { pendingToolCalls: [{}] }],
    ["batch intent", scope, { intent: { kind: "selected_job_batch_preparation", version: 1 } }],
  ] as const)("does not bind %s state", (_name, boundScope, change) => {
    const loaded = { ...state(), ...change } as CanonicalTurnState
    bindRepairRepetitionPrior(loaded, boundScope, Object.freeze({}) as RepairRepetitionPrior)
    expect(takeRepairRepetitionPrior(loaded)).toBeUndefined()
  })
})
