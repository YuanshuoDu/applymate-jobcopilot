import { describe, expect, it } from "vitest"
import { buildCognitiveActionAgenda } from "./cognitive-action-agenda.js"
import { buildCognitiveAgendaReceipt, cognitiveAgendaReceiptIdempotencyKey } from "./cognitive-agenda-receipt.js"
import type { StepContext } from "../context/step-context-builder.js"
import { toRepositoryJson, type TurnEngineEventInput } from "./turn-engine-types.js"
import { attachAgendaContextBinding, carryAgendaContextBinding, digestAgendaStepContext, hasAgendaContextBinding, inspectAgendaContextBinding } from "./turn-agenda-context-binding.js"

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

function agendaEvent(type: "cognitive.agenda" | "model.started" = "cognitive.agenda"): TurnEngineEventInput {
  const key = cognitiveAgendaReceiptIdempotencyKey(scope.stepId)
  if (!key) throw new Error("fixture agenda key should be valid")
  const owner = { kind: "turn" as const, ...scope, taskId: scope.rootTaskId, ownerId: "lease-owner", leaseVersion: 4,
    leaseExpiresAt: new Date("2026-12-01T10:00:00Z") }
  const payload = type === "cognitive.agenda"
    ? buildCognitiveAgendaReceipt({ sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId,
      stepId: scope.stepId, inputThroughSequence: context.inputThroughSequence, consumedInputIds: context.consumedInputIds,
      agenda: buildCognitiveActionAgenda(context) })
    : { taskId: scope.rootTaskId, provider: "fixture-provider", model: "fixture-model" }
  if (!payload) throw new Error("fixture agenda receipt should be valid")
  return { owner, id: `turn:${scope.turnId}:event:${type === "model.started" ? `model-started:${scope.stepId}` : key}:new-id`,
    itemId: null, type, correlationId: scope.stepId, causationId: type === "model.started" ? "agenda-event" : null,
    idempotencyKey: `turn:${scope.turnId}:event:${type === "model.started" ? `model-started:${scope.stepId}` : key}`, payload: toRepositoryJson(payload) }
}

describe("private agenda context binding", () => {
  it("attaches one scoped digest to the agenda and matching model start without serializing it", () => {
    const agenda = agendaEvent(), start = agendaEvent("model.started")
    attachAgendaContextBinding(agenda, scope, context)
    attachAgendaContextBinding(start, scope, context)
    const digest = digestAgendaStepContext(context, scope)!
    expect(inspectAgendaContextBinding(agenda)).toMatchObject({ scope, digest, ownerId: "lease-owner", leaseVersion: 4 })
    expect(inspectAgendaContextBinding(start)).toMatchObject({ scope, digest, ownerId: "lease-owner", leaseVersion: 4 })
    expect(JSON.stringify(agenda)).not.toContain(digest)
    expect(JSON.stringify(start)).not.toContain(digest)
  })

  it("carries the private binding only across an exact event clone", () => {
    const source = agendaEvent()
    attachAgendaContextBinding(source, scope, context)
    const target = { ...source, owner: { ...source.owner } }
    carryAgendaContextBinding(source, target)
    expect(hasAgendaContextBinding(target)).toBe(true)
    expect(inspectAgendaContextBinding(target)).toEqual(inspectAgendaContextBinding(source))
    expect(inspectAgendaContextBinding(JSON.parse(JSON.stringify(source)) as TurnEngineEventInput)).toBeNull()
    expect(() => carryAgendaContextBinding(source, { ...target, correlationId: "foreign-step" })).toThrow("agenda_context_binding_target_invalid")
  })

  it("rejects wrong scope, owner, event type, key, and context mutation", () => {
    const wrongScope = agendaEvent()
    expect(() => attachAgendaContextBinding(wrongScope, { ...scope, userId: "foreign" }, context)).toThrow("agenda_context_binding_invalid")
    const changedOwner = agendaEvent()
    const foreignOwnerEvent = { ...changedOwner, owner: { ...changedOwner.owner, ownerId: "foreign" } }
    attachAgendaContextBinding(foreignOwnerEvent, scope, context)
    expect(inspectAgendaContextBinding(foreignOwnerEvent)?.ownerId).toBe("foreign")
    attachAgendaContextBinding(changedOwner, scope, context)
    const clonedOwner = { ...changedOwner, owner: { ...changedOwner.owner, ownerId: "foreign" } }
    expect(() => carryAgendaContextBinding(changedOwner, clonedOwner)).toThrow("agenda_context_binding_target_invalid")
    const wrongStep = agendaEvent()
    expect(() => attachAgendaContextBinding({ ...wrongStep, correlationId: "foreign-step" }, scope, context)).toThrow("agenda_context_binding_invalid")
    const wrongKey = agendaEvent()
    expect(() => attachAgendaContextBinding({ ...wrongKey, idempotencyKey: "foreign-key" }, scope, context)).toThrow("agenda_context_binding_invalid")
    const changed = agendaEvent()
    attachAgendaContextBinding(changed, scope, context)
    expect(inspectAgendaContextBinding({ ...changed, payload: { ...(changed.payload as Record<string, unknown>), taskId: "foreign" } })).toBeNull()
  })
})
