import { describe, expect, it } from "vitest"
import type { StepContext } from "../context/step-context-builder.js"
import { digestAgendaStepContext } from "./turn-agenda-context-binding.js"

const scope = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root", stepId: "step" }
const context: StepContext = { schemaVersion: "agent-harness.v2", sessionId: scope.sessionId, turnId: scope.turnId, stepId: scope.stepId, inputThroughSequence: 4n,
  consumedInputIds: ["input"], blocks: [{ id: "goal", layer: "goal", role: "data", trust: "external_untrusted", source: "turn_goal", content: "Find roles" }],
  taskGraphRevision: 7, canonicalJson: "{}" }

describe("ordinary Objective Step context digest", () => {
  it("is stable and binds all context fields, including fields outside canonicalJson", () => {
    const digest = digestAgendaStepContext(context, scope)
    expect(digest).toMatch(/^[a-f0-9]{64}$/)
    expect(digestAgendaStepContext({ ...context }, scope)).toBe(digest)
    expect(digestAgendaStepContext({ ...context, blocks: [{ ...context.blocks[0]!, content: "Changed" }] }, scope)).not.toBe(digest)
    expect(digestAgendaStepContext({ ...context, taskGraphRevision: 8 }, scope)).not.toBe(digest)
    expect(digestAgendaStepContext({ ...context, planningClarifications: [] }, scope)).not.toBe(digest)
    expect(digestAgendaStepContext({ ...context, canonicalJson: "changed" }, scope)).not.toBe(digest)
    expect(digestAgendaStepContext(context, { ...scope, userId: "foreign" })).not.toBe(digest)
    expect(digestAgendaStepContext(context, { ...scope, rootTaskId: "foreign" })).not.toBe(digest)
  })

  it("rejects scope changes and unrepresentable or negative cursor values", () => {
    expect(digestAgendaStepContext(context, { ...scope, sessionId: "foreign" })).toBeNull()
    expect(digestAgendaStepContext(context, { ...scope, turnId: "foreign" })).toBeNull()
    expect(digestAgendaStepContext(context, { ...scope, stepId: "foreign" })).toBeNull()
    expect(digestAgendaStepContext({ ...context, inputThroughSequence: -1n }, scope)).toBeNull()
    expect(digestAgendaStepContext({ ...context, taskGraphRevision: Number.NaN }, scope)).toBeNull()
  })
})
