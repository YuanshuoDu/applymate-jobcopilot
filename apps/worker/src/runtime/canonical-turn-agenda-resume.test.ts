import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE, OBJECTIVE_LOCATION_STEER_SCHEMA_VERSION } from "@jobcopilot/agent-protocol"

import { readCanonicalAgendaReceipt, validateCanonicalAgendaResumeFence } from "./canonical-turn-agenda-resume.js"
import { buildCognitiveActionAgenda } from "./turns/cognitive-action-agenda.js"
import { buildCognitiveAgendaStepReceipt } from "./turns/cognitive-agenda-progress-delta.js"
import { COGNITIVE_AGENDA_EVENT_TYPE, cognitiveAgendaReceiptIdempotencyKey } from "./turns/cognitive-agenda-receipt.js"
import type { TurnLease } from "./turns/lease.js"

const scope = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root", ownerId: "replacement", leaseVersion: 3, clientMessageId: "start" }
const lease: TurnLease = { ...scope, leaseStartedAt: new Date(0), leaseExpiresAt: new Date(60_000) }
const prior = { id: "step-a", taskId: scope.rootTaskId, ordinal: 3, attempt: 1, status: "completed",
  errorCode: null, inputThroughSequence: "10", consumedInputIds: ["initial"] }
const successor = { ...prior, id: "step-b", ordinal: 4, status: "streaming", inputThroughSequence: "14", consumedInputIds: ["steer-14"] }

function proofEvent(type: string, key: string, stepId: string, sequence: string, payload: unknown) {
  return { ...scope, taskId: scope.rootTaskId, actor: "orchestrator", id: key, type, sequence, correlationId: stepId, itemId: null,
    idempotencyKey: "turn:" + scope.turnId + ":event:" + key, payload }
}
function agendaFor(step: typeof prior, sequence: string, fence = step.inputThroughSequence) {
  const identity = { sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId, stepId: step.id }
  const context = { schemaVersion: "agent-harness.v2" as const, ...identity, inputThroughSequence: BigInt(fence),
    consumedInputIds: step.consumedInputIds, blocks: [], canonicalJson: "{}", taskGraphRevision: 3 }
  const payload = buildCognitiveAgendaStepReceipt({ scope: identity, rootTaskId: scope.rootTaskId, context,
    agenda: buildCognitiveActionAgenda(context), inputThroughSequence: context.inputThroughSequence,
    consumedInputIds: context.consumedInputIds })
  if (!payload) throw new Error("Unusable agenda fixture")
  return proofEvent(COGNITIVE_AGENDA_EVENT_TYPE, cognitiveAgendaReceiptIdempotencyKey(step.id)!, step.id, sequence, payload)
}
const previousAgenda = agendaFor(prior, "11")
const closed = proofEvent("step.completed", "step-completed:" + prior.id, prior.id, "12",
  { stepId: prior.id, status: "completed", toolCallCount: 1, taskId: scope.rootTaskId })
const started = { ...proofEvent("step.started", "step-started:" + successor.id, successor.id, "13",
  { stepId: successor.id, ordinal: successor.ordinal, taskId: scope.rootTaskId }),
  modelProfileSnapshot: { provider: "fixture", model: "fixture-model" } }
const consumed = { id: "steer-14", userId: scope.userId, sessionId: scope.sessionId, targetTurnId: scope.turnId,
  delivery: "steer", status: "consumed", consumedByStepId: successor.id, acceptedSequence: "14", clientMessageId: "steer-message",
  liveConsumption: true, acceptedUserMessage: true, acceptedPayload: {
    inputId: "steer-14", source: "user", delivery: "steer", clientMessageId: "steer-message", disposition: "steered",
  } }

type Row = Record<string, unknown>
function fixture(options: { steps?: readonly Row[]; events?: readonly Row[]; startedRows?: readonly Row[]; inputs?: readonly Row[]; ordinary?: boolean } = {}) {
  const queries = vi.fn(async (sql: string, _values?: readonly unknown[]) => {
    if (sql.includes('AS started')) return { rows: options.startedRows ?? [started] }
    if (sql.includes('AS "acceptedUserMessage"')) return { rows: options.inputs ?? [consumed] }
    throw new Error("Unexpected proof query")
  })
  const events = options.events ?? [previousAgenda, closed]
  return { queries,
    validate: () => validateCanonicalAgendaResumeFence({ client: { query: queries } as unknown as Pick<pg.PoolClient, "query">,
      receipt: readCanonicalAgendaReceipt(events, lease, scope.rootTaskId), steps: options.steps ?? [prior, successor], events,
      ordinaryObjective: options.ordinary === false ? undefined : scope }),
  }
}

describe("canonical agenda resume fencing", () => {
  it("reports a closed fence mismatch without changing the public rejection, even if the observer throws", async () => {
    const event = agendaFor(successor, "15", "15"), report = vi.fn(() => { throw new Error("private observation") })
    const input = { client: { query: vi.fn() } as unknown as Pick<pg.PoolClient, "query">,
      receipt: readCanonicalAgendaReceipt([event], lease, scope.rootTaskId), steps: [prior, successor], events: [event],
      ordinaryObjective: scope, onDiagnostic: report }
    await expect(validateCanonicalAgendaResumeFence(input)).rejects.toThrow("cognitive_agenda_resume_fence_invalid")
    expect(report).toHaveBeenCalledOnce()
    expect(report).toHaveBeenCalledWith("fence_mismatch")
  })

  it("identifies a missing consumed-input proof after the committed agenda and Step start", async () => {
    const report = vi.fn(), event = { ...agendaFor(successor, "15"), causationId: started.id }
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('AS started')) return { rows: [started] }
      if (sql.includes('AS "acceptedUserMessage"')) return { rows: [] }
      throw new Error("unexpected query")
    })
    await expect(validateCanonicalAgendaResumeFence({ client: { query } as unknown as Pick<pg.PoolClient, "query">,
      receipt: readCanonicalAgendaReceipt([event], lease, scope.rootTaskId), steps: [successor], events: [event],
      ordinaryObjective: scope, onDiagnostic: report })).rejects.toThrow("committed_agenda_resume_fence_invalid")
    expect(report).toHaveBeenCalledWith("consumed_inputs")
  })

  it("preserves same-Step handling and rejects drift without a recovery read", async () => {
    const current = fixture({ events: [previousAgenda, closed, agendaFor(successor, "15")], ordinary: false })
    await expect(current.validate()).resolves.toBe("current")
    expect(current.queries).not.toHaveBeenCalled()

    const drift = fixture({ events: [previousAgenda, closed, agendaFor(successor, "15", "15")] })
    await expect(drift.validate()).rejects.toThrow("cognitive_agenda_resume_fence_invalid")
    expect(drift.queries).not.toHaveBeenCalled()
  })

  it("uses only the exact committed predecessor, owned unadmitted successor, and accepted steer", async () => {
    const exact = fixture()
    const proof = await exact.validate()
    expect(proof).toMatchObject({ stepId: successor.id, ordinal: successor.ordinal, attempt: 1, startEventId: started.id,
      inputThroughSequence: 14n, consumedInputIds: successor.consumedInputIds, priorConsumedInputIds: prior.consumedInputIds })
    expect(proof !== "current" && "consumedInputIds" in proof && Object.isFrozen(proof) && Object.isFrozen(proof.consumedInputIds)).toBe(true)
    expect(exact.queries).toHaveBeenCalledTimes(2)
    const [stepProof, inputProof] = exact.queries.mock.calls
    expect(stepProof?.[0]).toContain('(other."taskId" IS NULL OR other."taskId" = $3)')
    expect(stepProof?.[0]).toContain('later."correlationId" = $4')
    expect(stepProof?.[0]).toContain('later."payload"->>\'stepId\' = $4')
    expect(stepProof?.[0]).toContain('item."stepId" = $4')
    expect(stepProof?.[0]).toContain('wait."stepId" = $4')
    expect(stepProof?.[0]).toContain('accepted."id" = later."causationId"')
    expect(stepProof?.[0]).toContain('starts_with(later."idempotencyKey", \'agent-objective-locations:\' || steer."clientMessageId" || \':\')')
    expect(stepProof?.[0]).toContain("IS NOT TRUE")
    expect(stepProof?.[1]).toEqual([scope.sessionId, scope.turnId, scope.rootTaskId, successor.id, 4, "14",
      '["steer-14"]', "12", started.idempotencyKey, 3, prior.id, OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE,
      OBJECTIVE_LOCATION_STEER_SCHEMA_VERSION, scope.userId, null, null, null, null])
    expect(inputProof?.[0]).toContain('accepted."idempotencyKey" = \'agent-command:\' || input."clientMessageId"')
    expect(inputProof?.[0]).toContain('message."content"->\'parts\' = input."content"')
    expect(inputProof?.[1]).toEqual([scope.sessionId, scope.turnId, scope.userId, successor.id, successor.consumedInputIds, 2])
  })

  it.each([
    { ordinary: false },
    { steps: [prior, { ...successor, taskId: "child" }] },
    { steps: [prior, successor, { ...successor, id: "step-c", ordinal: 5 }] },
    { steps: [prior, { ...prior, id: "other-a", attempt: 2 }, successor] },
    { steps: [prior, { ...successor, ordinal: prior.ordinal }] },
    { steps: [prior, { ...prior, id: "intervening-root", ordinal: 4 }, { ...successor, ordinal: 5 }] },
    { steps: [prior, { ...prior, id: "intervening-legacy", taskId: null, ordinal: 4 }, { ...successor, ordinal: 5 }] },
    { steps: [prior, { ...successor, attempt: 2 }] },
    { steps: [{ ...prior, inputThroughSequence: "9" }, successor] },
    { steps: [{ ...prior, status: "waiting_for_tool" }, successor] },
    { steps: [prior, { ...successor, consumedInputIds: ["steer-14", "steer-14"] }] },
    { events: [previousAgenda, { ...closed, userId: "foreign" }] },
    { events: [previousAgenda, closed, { ...closed, id: "duplicate-close", sequence: "13" }] },
    { events: [previousAgenda] },
  ])("rejects a foreign, ambiguous, or non-ordinary checkpoint without SQL proof", async options => {
    const rejected = fixture(options)
    await expect(rejected.validate()).rejects.toThrow("cognitive_agenda_resume_fence_invalid")
    expect(rejected.queries).not.toHaveBeenCalled()
  })

  it.each([
    { startedRows: [] },
    { startedRows: [started, { ...started, id: "duplicate" }] },
    { startedRows: [{ ...started, turnId: "foreign" }] },
    { startedRows: [{ ...started, modelProfileSnapshot: {} }] },
    { startedRows: [{ ...started, payload: { stepId: successor.id, ordinal: 3, taskId: scope.rootTaskId } }] },
    { inputs: [] },
    { inputs: [{ ...consumed, userId: "foreign" }] },
    { inputs: [{ ...consumed, consumedByStepId: prior.id }] },
    { inputs: [{ ...consumed, acceptedSequence: "15" }] },
    { inputs: [{ ...consumed, liveConsumption: false }] },
    { inputs: [{ ...consumed, acceptedUserMessage: false }] },
    { inputs: [{ ...consumed, acceptedPayload: { ...consumed.acceptedPayload, inputId: "mismatched-id" } }] },
    { inputs: [consumed, { ...consumed, id: "extra" }] },
  ])("rejects missing or inconsistent start or steer proof readback", async options => {
    await expect(fixture(options).validate()).rejects.toThrow("cognitive_agenda_resume_fence_invalid")
  })
})
