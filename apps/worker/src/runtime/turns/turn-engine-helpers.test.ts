import { describe, expect, it, vi } from "vitest"

import { assertPreAgendaContext, isTurnLeaseLoss, reopenPreAgendaStep, resolveCommittedAgendaReceipt, resumedBudgetLimits, turnErrorCode } from "./turn-engine-helpers.js"
import { buildCognitiveActionAgenda } from "./cognitive-action-agenda.js"
import { buildCognitiveAgendaStepReceipt } from "./cognitive-agenda-progress-delta.js"
import { canonicalJson } from "@jobcopilot/shared"
import type { TurnExecutionOptions } from "./turn-execution-types.js"
import type { PreAgendaStepResume } from "./turn-committed-agenda-resume.js"
import type { StepContext } from "../context/step-context-builder.js"

describe("TurnEngine helpers", () => {
  it("normalizes typed and unknown errors", () => {
    expect(turnErrorCode({ code: "budget_exhausted" })).toBe("budget_exhausted")
    expect(turnErrorCode(new Error("unknown"))).toBe("turn_execution_failed")
  })

  it("recognizes lease loss through the typed error or abort signal", () => {
    const controller = new AbortController()
    expect(isTurnLeaseLoss(new Error("no"), controller.signal)).toBe(false)
    controller.abort()
    expect(isTurnLeaseLoss(new Error("no"), controller.signal)).toBe(true)
  })

  it("subtracts durable tool calls from the resumed tool budget", () => {
    const resume = { nextOrdinal: 1, stepCount: 1, toolCallCount: 2, inputThroughSequence: 1n, consumedInputIds: [], usage: { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 } }
    expect(resumedBudgetLimits({ maxToolCalls: 5 }, resume)).toEqual({ maxToolCalls: 3 })
    expect(resumedBudgetLimits({ maxToolCalls: 2 }, resume)).toEqual({ maxToolCalls: 0 })
  })
})

describe("pre-agenda Step forwarding", () => {
  // These mocks exercise forwarding only; the Store owns the non-forgeable transactional proof.
  const proof = { stepId: "step", ordinal: 2, attempt: 1, inputThroughSequence: 4n, consumedInputIds: ["input"],
    priorConsumedInputIds: [], startEventId: "start", committedAgenda: { eventId: "agenda", startEventId: "start", sequence: 2n, receiptJson: "{}" } } as unknown as PreAgendaStepResume
  const identity = { kind: "turn", userId: "user", sessionId: "session", turnId: "turn", taskId: "root", rootTaskId: "root" }
  const resume = { nextOrdinal: 3, stepCount: 3, toolCallCount: 0, inputThroughSequence: 4n, consumedInputIds: ["input"],
    preAgendaStep: proof, usage: { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 } }
  function fixture(patch: Record<string, unknown> = {}) {
    const startStep = vi.fn(async () => ({ id: proof.stepId, ordinal: proof.ordinal }))
    const options = { identity, scope: { userId: "user" }, resume, model: { profile: { provider: "fixture", model: "model" } },
      store: { startStep }, ...patch } as unknown as TurnExecutionOptions
    return { options, startStep }
  }
  it("forwards the exact proof and original input fence to the Store", async () => {
    const { options, startStep } = fixture()
    const result = await reopenPreAgendaStep(options, new AbortController().signal, () => new Date(0))
    expect(result).toEqual({ proof, step: { id: "step", ordinal: 2 } })
    expect(startStep).toHaveBeenCalledWith(expect.objectContaining({ preAgendaStep: proof, stepId: "step", ordinal: 2,
      inputThroughSequence: 4n, consumedInputIds: ["input"] }))
  })
  it("leaves ordinary execution untouched without a proof and rejects an aborted recovery", async () => {
    const ordinary = fixture({ resume: { ...resume, preAgendaStep: undefined } })
    await expect(reopenPreAgendaStep(ordinary.options, new AbortController().signal, () => new Date(0))).resolves.toBeUndefined()
    expect(ordinary.startStep).not.toHaveBeenCalled()
    const stopped = fixture(), controller = new AbortController()
    controller.abort()
    await expect(reopenPreAgendaStep(stopped.options, controller.signal, () => new Date(0))).rejects.toThrow()
    expect(stopped.startStep).not.toHaveBeenCalled()
  })
  it.each([
    { resume: { ...resume, inputThroughSequence: 5n } }, { resume: { ...resume, consumedInputIds: [] } },
    { resume: { ...resume, nextOrdinal: 2 } }, { scope: { userId: "foreign" } },
    { identity: { ...identity, taskId: "foreign" } }, { recoveredFinalCandidate: "candidate" }, { toolCallRecovery: [{}] },
    { childWaitClaimRecovery: {} }, { childWaitOrphanRecovery: {} },
    { resume: { ...resume, preAgendaStep: { ...proof, committedAgenda: undefined } } },
  ])("rejects drift or other recovery work before calling the Store", async patch => {
    const { options, startStep } = fixture(patch)
    await expect(reopenPreAgendaStep(options, new AbortController().signal, () => new Date(0))).rejects.toThrow("Pre-agenda Step recovery is inconsistent")
    expect(startStep).not.toHaveBeenCalled()
  })
  it("rejects a Store response for another Step and propagates proof denial", async () => {
    const { options, startStep } = fixture()
    startStep.mockResolvedValueOnce({ id: "wrong", ordinal: 2 }).mockRejectedValueOnce(new Error("denied"))
    await expect(reopenPreAgendaStep(options, new AbortController().signal, () => new Date(0))).rejects.toThrow("Pre-agenda Step was replaced")
    await expect(reopenPreAgendaStep(options, new AbortController().signal, () => new Date(0))).rejects.toThrow("denied")
  })
  it("rejects a changed context, including a newer steer, while preserving the original checkpoint", () => {
    const value: StepContext = { schemaVersion: "agent-harness.v2", sessionId: "session", turnId: "turn", stepId: "step",
      inputThroughSequence: 4n, consumedInputIds: ["input"], blocks: [], canonicalJson: "{}" }
    expect(() => assertPreAgendaContext(value, proof, identity as never)).not.toThrow()
    for (const patch of [{ sessionId: "foreign" }, { turnId: "foreign" }, { stepId: "other" },
      { inputThroughSequence: 5n }, { consumedInputIds: ["input", "new-steer"] }]) {
      expect(() => assertPreAgendaContext({ ...value, ...patch }, proof, identity as never)).toThrow("Pre-agenda Step context changed")
    }
  })
  it("resolves an exact committed receipt and fails closed on drift", () => {
    const context: StepContext = { schemaVersion: "agent-harness.v2", sessionId: "session", turnId: "turn", stepId: "step",
      inputThroughSequence: 4n, consumedInputIds: ["input"], blocks: [], canonicalJson: "{}" }
    const input = { scope: { sessionId: "session", turnId: "turn", taskId: "root", stepId: "step" }, rootTaskId: "root",
      agenda: buildCognitiveActionAgenda(context), context, inputThroughSequence: 4n, consumedInputIds: ["input"] }
    const receipt = buildCognitiveAgendaStepReceipt(input)!
    const committed = { eventId: "agenda", startEventId: "start", sequence: 2n, receiptJson: canonicalJson(receipt) }
    expect(resolveCommittedAgendaReceipt(undefined, input)).toEqual(receipt)
    expect(resolveCommittedAgendaReceipt(committed, input)).toEqual(receipt)
    expect(() => resolveCommittedAgendaReceipt(committed, { ...input, consumedInputIds: [] })).toThrow("Committed agenda no longer matches")
    expect(resolveCommittedAgendaReceipt(undefined, { ...input, inputThroughSequence: -1n })).toBeNull()
  })
})
