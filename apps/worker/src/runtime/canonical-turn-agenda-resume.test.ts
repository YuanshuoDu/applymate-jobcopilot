import type pg from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE, OBJECTIVE_LOCATION_STEER_SCHEMA_VERSION } from "@jobcopilot/agent-protocol"

import { readCanonicalAgendaReceipt, validateCanonicalAgendaResumeFence } from "./canonical-turn-agenda-resume.js"
import { buildCognitiveActionAgenda } from "./turns/cognitive-action-agenda.js"
import { buildCognitiveAgendaStepReceipt } from "./turns/cognitive-agenda-progress-delta.js"
import { COGNITIVE_AGENDA_EVENT_TYPE, cognitiveAgendaReceiptIdempotencyKey } from "./turns/cognitive-agenda-receipt.js"
import { rootBudgetWaitCandidateStepId } from "./subagents/root-budget-wait-protocol.js"
import type { TurnLease } from "./turns/lease.js"

const rootWaitProof = vi.hoisted(() => ({ validate: vi.fn() }))
vi.mock("./canonical-root-budget-wait-agenda-resume.js", () => ({
  reportCanonicalRootBudgetWaitResumeGateStage: vi.fn(),
  reportCanonicalRootBudgetWaitResumeFailure: vi.fn(),
  validatesCanonicalRootBudgetWaitAgendaResume: rootWaitProof.validate,
}))

const scope = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root" }
const lease: TurnLease = { ...scope, ownerId: "replacement", leaseVersion: 3, leaseStartedAt: new Date(0), leaseExpiresAt: new Date(60_000) }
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
const started = proofEvent("step.started", "step-started:" + successor.id, successor.id, "13",
  { stepId: successor.id, ordinal: successor.ordinal, taskId: scope.rootTaskId })
const consumed = { id: "steer-14", userId: scope.userId, sessionId: scope.sessionId, targetTurnId: scope.turnId,
  delivery: "steer", status: "consumed", consumedByStepId: successor.id, acceptedSequence: "14", clientMessageId: "steer-message",
  liveConsumption: true, acceptedUserMessage: true, acceptedPayload: {
    inputId: "steer-14", source: "user", delivery: "steer", clientMessageId: "steer-message", disposition: "steered",
  } }

type Row = Record<string, unknown>
function fixture(options: { steps?: readonly Row[]; events?: readonly Row[]; startedRows?: readonly Row[]; inputs?: readonly Row[];
  ordinary?: boolean; rootBudgetWaitScope?: boolean; rootWaitResume?: boolean } = {}) {
  const queries = vi.fn(async (sql: string, _values?: readonly unknown[]) => {
    if (sql.includes('AS started')) return { rows: options.startedRows ?? [started] }
    if (sql.includes('AS "acceptedUserMessage"')) return { rows: options.inputs ?? [consumed] }
    throw new Error("Unexpected proof query")
  })
  const events = options.events ?? [previousAgenda, closed]
  return { queries,
    validate: () => validateCanonicalAgendaResumeFence({ client: { query: queries } as unknown as Pick<pg.PoolClient, "query">,
      receipt: readCanonicalAgendaReceipt(events, lease, scope.rootTaskId), steps: options.steps ?? [prior, successor], events,
      ordinaryObjective: options.ordinary === false ? undefined : scope,
      rootBudgetWaitScope: options.rootBudgetWaitScope === true || options.rootBudgetWaitScope === undefined && options.ordinary !== false ? scope : undefined,
      rootBudgetWaitResume: options.rootWaitResume ? { lease, now: new Date(30_000) } : undefined }),
  }
}

describe("canonical agenda resume fencing", () => {
  beforeEach(() => rootWaitProof.validate.mockReset().mockResolvedValue(false))

  it("preserves same-Step handling and rejects drift without a recovery read", async () => {
    const current = fixture({ events: [previousAgenda, closed, agendaFor(successor, "15")], ordinary: false })
    await expect(current.validate()).resolves.toBe("current")
    expect(current.queries).not.toHaveBeenCalled()
    // The existing classification is not the separately fenced same-Step authorization.
    const alreadyStarted = fixture({ events: [previousAgenda, closed, agendaFor(successor, "15"),
      proofEvent("model.started", `model-started:${successor.id}`, successor.id, "16", {})] })
    await expect(alreadyStarted.validate()).resolves.toBe("current")
    expect(alreadyStarted.queries).not.toHaveBeenCalled()

    const drift = fixture({ events: [previousAgenda, closed, agendaFor(successor, "15", "15")] })
    await expect(drift.validate()).rejects.toThrow("cognitive_agenda_resume_fence_invalid")
    expect(drift.queries).not.toHaveBeenCalled()
  })

  it("uses only the exact committed predecessor, owned unadmitted successor, and accepted steer", async () => {
    const exact = fixture()
    await expect(exact.validate()).resolves.toBe("historical")
    expect(exact.queries).toHaveBeenCalledTimes(2)
    const [stepProof, inputProof] = exact.queries.mock.calls
    expect(stepProof?.[0]).toContain('(other."taskId" IS NULL OR other."taskId" = $3)')
    expect(stepProof?.[0]).toContain('(other."ordinal" >= $10 OR other."status" = \'streaming\')')
    expect(stepProof?.[0]).toContain('other."sessionId" = $1 AND other."turnId" = $2')
    expect(stepProof?.[0]).toContain('other."id" NOT IN ($4, $11)')
    expect(stepProof?.[0]).toContain('later."correlationId" = $4')
    expect(stepProof?.[0]).toContain('later."payload"->>\'stepId\' = $4')
    expect(stepProof?.[0]).toContain('later."payload"->\'payload\'->>\'stepId\' = $4')
    expect(stepProof?.[0]).toContain('later."idempotencyKey" = \'turn:\' || $2 || \':event:model-started:\' || $4')
    expect(stepProof?.[0]).toContain('item."stepId" = $4')
    expect(stepProof?.[0]).toContain('wait."stepId" = $4')
    expect(stepProof?.[0]).toContain('accepted."id" = later."causationId"')
    expect(stepProof?.[0]).toContain('starts_with(later."idempotencyKey", \'agent-objective-locations:\' || steer."clientMessageId" || \':\')')
    expect(stepProof?.[0]).toContain("IS NOT TRUE")
    expect(stepProof?.[1]).toEqual([scope.sessionId, scope.turnId, scope.rootTaskId, successor.id, 4, "14",
      '["steer-14"]', "12", started.idempotencyKey, 3, prior.id, OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE,
      OBJECTIVE_LOCATION_STEER_SCHEMA_VERSION, scope.userId])
    expect(inputProof?.[0]).toContain('accepted."idempotencyKey" = \'agent-command:\' || input."clientMessageId"')
    expect(inputProof?.[0]).toContain('message."content"->\'parts\' = input."content"')
    expect(inputProof?.[1]).toEqual([scope.sessionId, scope.turnId, scope.userId, successor.id, successor.consumedInputIds, 2])
  })

  it("admits only the separately validated server Root Wait history when explicitly enabled", async () => {
    const waitStep = { ...prior, id: "wait-step", ordinal: prior.ordinal + 1, status: "waiting_for_dependency" }
    const waitResume = fixture({ steps: [prior, waitStep], rootWaitResume: true })
    rootWaitProof.validate.mockResolvedValueOnce(true)
    await expect(waitResume.validate()).resolves.toBe("historical")
    expect(rootWaitProof.validate).toHaveBeenCalledWith(expect.objectContaining({ lease, scope, steps: [prior, waitStep], now: new Date(30_000) }))

    await expect(fixture({ steps: [prior, waitStep] }).validate()).rejects.toThrow("cognitive_agenda_resume_fence_invalid")
    expect(rootWaitProof.validate).toHaveBeenCalledTimes(1)
  })

  it("selects the exact last-three-Step candidate frame for revalidation", async () => {
    const waitStep = { ...prior, id: "wait-step", ordinal: prior.ordinal + 1, status: "waiting_for_dependency" }
    const candidate = { ...prior, id: rootBudgetWaitCandidateStepId("wait-1")!, ordinal: prior.ordinal + 2, status: "queued" }
    const restarted = fixture({ steps: [prior, waitStep, candidate], rootWaitResume: true, ordinary: false, rootBudgetWaitScope: true })
    rootWaitProof.validate.mockResolvedValueOnce(true)
    await expect(restarted.validate()).resolves.toBe("historical")
    expect(rootWaitProof.validate).toHaveBeenCalledWith(expect.objectContaining({ lease, scope, steps: [prior, waitStep, candidate], candidatePhase: true }))

    const started = fixture({ steps: [prior, waitStep, { ...candidate, status: "streaming" }], rootWaitResume: true,
      ordinary: false, rootBudgetWaitScope: true })
    await expect(started.validate()).rejects.toThrow("cognitive_agenda_resume_fence_invalid")
    expect(rootWaitProof.validate).toHaveBeenCalledWith(expect.objectContaining({ candidatePhase: true }))
    expect(rootWaitProof.validate).toHaveBeenCalledTimes(2)
  })

  it("rejects extra Root Steps around a candidate without treating the frame as an initial Wait", async () => {
    const waitStep = { ...prior, id: "wait-step", ordinal: prior.ordinal + 1, status: "waiting_for_dependency" }
    const candidate = { ...prior, id: rootBudgetWaitCandidateStepId("wait-1")!, ordinal: prior.ordinal + 2, status: "queued" }
    const extraAfter = { ...prior, id: "extra-root-step", ordinal: prior.ordinal + 3, status: "queued" }
    await expect(fixture({ steps: [prior, waitStep, candidate, extraAfter], rootWaitResume: true, ordinary: false,
      rootBudgetWaitScope: true }).validate()).rejects.toThrow("cognitive_agenda_resume_fence_invalid")
    expect(rootWaitProof.validate).not.toHaveBeenCalled()
  })

  it("uses a generic root Wait scope without granting ordinary steer recovery", async () => {
    const waitStep = { ...prior, id: "wait-step", ordinal: prior.ordinal + 1, status: "waiting_for_dependency" }
    const genericWait = fixture({ steps: [prior, waitStep], ordinary: false, rootBudgetWaitScope: true, rootWaitResume: true })
    rootWaitProof.validate.mockResolvedValueOnce(true)
    await expect(genericWait.validate()).resolves.toBe("historical")
    expect(rootWaitProof.validate).toHaveBeenCalledWith(expect.objectContaining({ lease, scope, steps: [prior, waitStep] }))
    expect(genericWait.queries).not.toHaveBeenCalled()

    const genericSteer = fixture({ ordinary: false, rootBudgetWaitScope: true })
    await expect(genericSteer.validate()).rejects.toThrow("cognitive_agenda_resume_fence_invalid")
    expect(genericSteer.queries).not.toHaveBeenCalled()
  })

  it.each([scope.rootTaskId, null])("rejects an older streaming Root Step for task %s", async taskId => {
    const stale = { ...prior, id: "stale-root-step", ordinal: 1, taskId, status: "streaming" }
    const observed = fixture({ steps: [stale, prior, successor] })
    await expect(observed.validate()).rejects.toThrow("cognitive_agenda_resume_fence_invalid")
    expect(observed.queries).not.toHaveBeenCalled()
  })

  it("retains historical recovery with completed older Steps or an unrelated child Step", async () => {
    for (const older of [{ ...prior, id: "older-done", ordinal: 1 },
      { ...prior, id: "child-step", taskId: "child", ordinal: 1, status: "streaming" }]) {
      await expect(fixture({ steps: [older, prior, successor] }).validate()).resolves.toBe("historical")
    }
  })

  it("rejects a same-Turn successor model start but ignores an unrelated Turn", async () => {
    const model = proofEvent("model.started", `model-started:${successor.id}`, successor.id, "15",
      { taskId: scope.rootTaskId, provider: "fixture", model: "fixture" })
    const denied = fixture({ events: [previousAgenda, closed, model] })
    await expect(denied.validate()).rejects.toThrow("cognitive_agenda_resume_fence_invalid")
    expect(denied.queries).not.toHaveBeenCalled()
    for (const unrelated of [{ ...model, turnId: "different-turn" }, { ...model, sessionId: "different-session" }]) {
      await expect(fixture({ events: [previousAgenda, closed, unrelated] }).validate()).resolves.toBe("historical")
    }
    await expect(fixture({ events: [previousAgenda, closed, { ...model, correlationId: prior.id,
      idempotencyKey: `turn:${scope.turnId}:event:model-started:${prior.id}` }] }).validate()).resolves.toBe("historical")
  })

  it.each(["key", "nested"] as const)("rejects a conflicting same-Turn model start identified only by %s", async form => {
    const model = { ...proofEvent("model.started", "unrelated", "different-step", "15", {}), taskId: "foreign-task",
      ...(form === "key" ? { idempotencyKey: `turn:${scope.turnId}:event:model-started:${successor.id}` }
        : { payload: { payload: { stepId: successor.id } } }) }
    await expect(fixture({ events: [previousAgenda, closed, model] }).validate()).rejects.toThrow("cognitive_agenda_resume_fence_invalid")
  })

  it("rejects when the scoped successor query finds no eligible row", async () => {
    await expect(fixture({ startedRows: [] }).validate()).rejects.toThrow("cognitive_agenda_resume_fence_invalid")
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
