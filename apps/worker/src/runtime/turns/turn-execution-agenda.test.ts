import { describe, expect, it, vi } from "vitest"
import { canonicalJson } from "@jobcopilot/shared"
import type { StepContext } from "../context/step-context-builder.js"
import type { TurnExecutionEventWriter } from "./turn-execution-events.js"
import type { CommittedAgendaResume } from "./turn-committed-agenda-resume.js"
import { persistTurnExecutionAgenda } from "./turn-execution-agenda.js"

const identity = { kind: "turn" as const, userId: "user", sessionId: "session", turnId: "turn", taskId: "root", rootTaskId: "root",
  ownerId: "worker", leaseVersion: 1, leaseExpiresAt: new Date("2030-01-01T00:00:00.000Z") }
const context: StepContext = { schemaVersion: "agent-harness.v2", sessionId: "session", turnId: "turn", stepId: "step",
  inputThroughSequence: 4n, consumedInputIds: ["input"], blocks: [], canonicalJson: "{}" }

function fixture() {
  const append = vi.fn(async () => "agenda-event")
  const bindAgendaStepContext = vi.fn()
  const writer = { append, bindAgendaStepContext } as unknown as TurnExecutionEventWriter
  return { append, bindAgendaStepContext, writer, input: { identity, stepId: "step", ordinal: 1, rootTaskId: "root",
    context, agendaContext: context, freshSteering: false, acceptedInput: false, inputThroughSequence: 4n,
    consumedInputIds: ["input"], contextBindingRequired: true, writer } }
}

describe("persistTurnExecutionAgenda", () => {
  it("binds the exact context before appending the agenda receipt", async () => {
    const state = fixture()
    const result = await persistTurnExecutionAgenda(state.input)
    expect(state.bindAgendaStepContext).toHaveBeenCalledWith(context, true)
    expect(state.append).toHaveBeenCalledOnce()
    expect(result.agendaEventId).toBe("agenda-event")
    expect(result.requestContext).toBe(context)
  })

  it("reuses the exact committed event without appending a replacement", async () => {
    const first = fixture(), built = await persistTurnExecutionAgenda(first.input)
    const state = fixture()
    const committed: CommittedAgendaResume = { eventId: "saved-agenda", startEventId: "start", sequence: 2n,
      receiptJson: canonicalJson(built.receipt) }
    const result = await persistTurnExecutionAgenda({ ...state.input, committed })
    expect(result.agendaEventId).toBe("saved-agenda")
    expect(state.append).not.toHaveBeenCalled()
  })

  it("rejects input drift before binding or writing a stale agenda", async () => {
    const first = fixture(), built = await persistTurnExecutionAgenda(first.input)
    const state = fixture(), committed: CommittedAgendaResume = { eventId: "saved-agenda", startEventId: "start",
      sequence: 2n, receiptJson: canonicalJson(built.receipt) }
    const changed = { ...context, consumedInputIds: ["different-input"] }
    await expect(persistTurnExecutionAgenda({ ...state.input, committed, context: changed, agendaContext: changed,
      consumedInputIds: ["different-input"] })).rejects.toThrow("Committed agenda no longer matches")
    expect(state.bindAgendaStepContext).not.toHaveBeenCalled()
    expect(state.append).not.toHaveBeenCalled()
  })
})
