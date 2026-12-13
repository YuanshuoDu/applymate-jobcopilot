import { afterEach, describe, expect, it, vi } from "vitest"
import { ROOT_CHILD_STEP_BUDGET_ENABLED_ENV } from "./turn-engine-root-step-reservations.js"
import { buildCognitiveActionAgenda } from "./cognitive-action-agenda.js"
import { buildCognitiveAgendaStepReceipt } from "./cognitive-agenda-progress-delta.js"
import type { PreAgendaStepResume, CommittedAgendaResume } from "./turn-committed-agenda-resume.js"
import type { RetiredAgendaResume } from "./turn-retired-agenda-resume.js"
import type { StepContext } from "../context/step-context-builder.js"

const trace = vi.hoisted(() => ({
  order: [] as string[], receipt: { schemaVersion: "test-agenda" }, context: {} as Record<string, unknown>,
  agendaInput: null as { committed: unknown; reusePreviousReceipt: unknown; retiredPrior: unknown;
    objectiveProgressGoalRevision: (() => string | undefined) | undefined; contextBindingRequired: boolean } | null,
  modelInput: null as unknown, output: { text: "done", reasoningSummary: "", toolCalls: [], provider: "mock", model: "mock",
    finishReason: "stop", usage: null, continuation: null },
}))

vi.mock("./turn-execution-model-step.js", () => ({
  prepareTurnExecutionModelRequest: vi.fn(async () => {
    trace.order.push("request.prepare")
    return { request: { provider: "mock", model: "mock", metadata: { stepId: "step-1" } }, bindingMap: null }
  }),
  runTurnExecutionModelStep: vi.fn(async (input: { onUsageAccepted: (output: typeof trace.output) => void }) => {
    trace.order.push("model.invoke"); trace.modelInput = input; input.onUsageAccepted(trace.output); return trace.output
  }),
}))

vi.mock("./turn-execution-agenda.js", () => ({
  persistTurnExecutionAgenda: vi.fn(async (input: { writer: { bindAgendaStepContext: (context: unknown, enabled: boolean) => void
    append: (...args: unknown[]) => Promise<string> }; contextBindingRequired: boolean; committed?: unknown; reusePreviousReceipt?: unknown
    retiredPrior?: unknown; objectiveProgressGoalRevision?: () => string | undefined }) => {
    trace.order.push("agenda.persist")
    trace.agendaInput = { committed: input.committed, reusePreviousReceipt: input.reusePreviousReceipt, retiredPrior: input.retiredPrior,
      objectiveProgressGoalRevision: input.objectiveProgressGoalRevision, contextBindingRequired: input.contextBindingRequired }
    input.writer.bindAgendaStepContext(trace.context, input.contextBindingRequired)
    const agendaEventId = await input.writer.append("cognitive.agenda", "step-1", null, trace.receipt, "agenda-key")
    return { agendaEventId, goalChanged: false, contextBindingRequired: input.contextBindingRequired,
      receipt: trace.receipt, requestContext: trace.context }
  }),
}))

import { resolveTurnExecutionAgenda, runRootBudgetWakeModelStep, selectRootBudgetStep, startOrResumeRootBudgetStep, startRootBudgetLoopStep } from "./turn-execution-root-budget-wait.js"

afterEach(() => vi.unstubAllEnvs())
function agendaContext(stepId: string): StepContext {
  return { schemaVersion: "agent-harness.v2", sessionId: "session-1", turnId: "turn-1", stepId,
    inputThroughSequence: 0n, consumedInputIds: [], canonicalJson: "{}", blocks: [] }
}
function receiptFor(stepId: string) {
  const context = agendaContext(stepId), receipt = buildCognitiveAgendaStepReceipt({
    scope: { sessionId: context.sessionId, turnId: context.turnId, taskId: "root-1", stepId }, rootTaskId: "root-1",
    agenda: buildCognitiveActionAgenda(context), context, objectiveProgressGoalRevision: () => "a".repeat(64),
    inputThroughSequence: context.inputThroughSequence, consumedInputIds: context.consumedInputIds,
  })
  if (!receipt) throw new Error("fixture agenda receipt should be valid")
  return receipt
}
function capturedAgendaInput() {
  const input = trace.agendaInput
  if (!input) throw new Error("agenda input was not captured")
  return input
}

describe("Root budget loop Step seam", () => {
  it("leaves feature-off and non-Root execution on the legacy Step path", async () => {
    const writer = { currentCausationId: () => null, append: vi.fn() }
    const options = { identity: { kind: "turn", taskId: "root-1", rootTaskId: "root-1" }, store: {} }
    await expect(startRootBudgetLoopStep(options as never, writer as never, {} as never)).resolves.toBeNull()
    vi.stubEnv(ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, "true")
    const child = { ...options, identity: { kind: "task", taskId: "child-1", rootTaskId: "root-1" } }
    await expect(startRootBudgetLoopStep(child as never, writer as never, {} as never)).resolves.toBeNull()
    expect(writer.append).not.toHaveBeenCalled()
  })

  it("fails closed if the shared-budget gate is on without a Root store seam", async () => {
    vi.stubEnv(ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, "true")
    const options = { identity: { kind: "turn", taskId: "root-1", rootTaskId: "root-1" }, store: {} }
    await expect(startRootBudgetLoopStep(options as never, { currentCausationId: () => null } as never, {} as never))
      .rejects.toThrow("root_budget_terminal_store_unavailable")
  })

  it("performs one terminal-evidence recheck when the child finishes before Wait admission", async () => {
    vi.stubEnv(ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, "true")
    let childTerminal = false, releaseAdmission!: () => void, admissionReached!: () => void
    const admissionBarrier = new Promise<void>(resolve => { releaseAdmission = resolve })
    const admissionEntered = new Promise<void>(resolve => { admissionReached = resolve })
    const startRootTerminalEvaluation = vi.fn(async () => childTerminal
      ? { kind: "started" as const, step: { id: "root-terminal:step:2", ordinal: 2 }, projection: {},
        startedEventId: "terminal-start-event", startedCausationId: "terminal-cause", remainingTurnSteps: 1 }
      : { kind: "not_applicable" as const })
    const startRootStepOrWait = vi.fn(async () => {
      admissionReached()
      await admissionBarrier
      return { kind: "terminal_recheck_required" as const }
    })
    const options = { identity: { kind: "turn", taskId: "root-1", rootTaskId: "root-1" },
      store: { startRootTerminalEvaluation, startRootStepOrWait } }
    const writer = { currentCausationId: () => "cause-before-terminal", seedCausationId: vi.fn(), append: vi.fn() }

    const admission = startRootBudgetLoopStep(options as never, writer as never, {} as never)
    await admissionEntered
    expect(startRootTerminalEvaluation).toHaveBeenCalledOnce()
    childTerminal = true
    releaseAdmission()
    await expect(admission).resolves.toMatchObject({
      kind: "terminal_evaluation", step: { id: "root-terminal:step:2", ordinal: 2 }, startedCausationId: "terminal-cause",
    })
    expect(startRootTerminalEvaluation).toHaveBeenCalledTimes(2)
    expect(startRootStepOrWait).toHaveBeenCalledOnce()
    expect(writer.seedCausationId).toHaveBeenCalledOnce()
    expect(writer.append).toHaveBeenCalledOnce()
  })

  it("keeps child-pending failure when the bounded terminal recheck finds no eligible evaluation", async () => {
    vi.stubEnv(ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, "true")
    const startRootTerminalEvaluation = vi.fn(async () => ({ kind: "not_applicable" as const }))
    const startRootStepOrWait = vi.fn(async () => ({ kind: "terminal_recheck_required" as const }))
    const options = { identity: { kind: "turn", taskId: "root-1", rootTaskId: "root-1" },
      store: { startRootTerminalEvaluation, startRootStepOrWait } }

    await expect(startRootBudgetLoopStep(options as never, { currentCausationId: () => null } as never, {} as never))
      .rejects.toMatchObject({ code: "business_precondition_failed", message: "child_tasks_pending" })
    expect(startRootTerminalEvaluation).toHaveBeenCalledTimes(2)
  })

  it("maps a non-full-budget handoff back to the existing child-pending failure", async () => {
    vi.stubEnv(ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, "true")
    const options = { identity: { kind: "turn", taskId: "root-1", rootTaskId: "root-1" },
      store: { startRootTerminalEvaluation: vi.fn(async () => ({ kind: "not_applicable" as const })),
        startRootStepOrWait: vi.fn(async () => { throw new Error("root_budget_wait_child_pending") }) } }

    await expect(startRootBudgetLoopStep(options as never, { currentCausationId: () => null } as never, {} as never))
      .rejects.toMatchObject({ code: "business_precondition_failed", message: "child_tasks_pending" })
  })

  it("rejects a renewal before creating a queued Root wake candidate", async () => {
    vi.stubEnv(ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, "true")
    const order: string[] = [], identity = { kind: "turn", userId: "user-1", sessionId: "session-1", turnId: "turn-1",
      taskId: "root-1", rootTaskId: "root-1", ownerId: "worker-1", leaseVersion: 1 }
    const startRootTerminalEvaluation = vi.fn(async (input: { locationRenewal?: true }) => {
      order.push("terminal-read")
      expect(input.locationRenewal).toBe(true)
      return { kind: "not_applicable" as const }
    })
    const startRootStepOrWait = vi.fn(async () => { order.push("wake-read"); return { kind: "wake_candidate_required" as const, waitId: "wait-1" } })
    const startRootBudgetWakeCandidate = vi.fn(async () => { order.push("candidate-write"); throw new Error("must not create candidate") })
    const options = { identity, store: { startRootTerminalEvaluation, startRootStepOrWait, startRootBudgetWakeCandidate } }
    const intent = { stepId: "step-1", ordinal: 1, attempt: 1, inputThroughSequence: 0n, consumedInputIds: [],
      modelProfileSnapshot: {}, now: new Date("2026-01-01T00:00:00.000Z") }

    await expect(startRootBudgetLoopStep(options as never, { currentCausationId: () => null } as never, intent, true))
      .rejects.toMatchObject({ code: "persistence_conflict" })

    expect(order).toEqual(["terminal-read", "wake-read"])
    expect(startRootTerminalEvaluation).toHaveBeenCalledOnce()
    expect(startRootStepOrWait).toHaveBeenCalledOnce()
    expect(startRootBudgetWakeCandidate).not.toHaveBeenCalled()
  })

  it("keeps the normal no-renewal root step path unchanged", async () => {
    vi.stubEnv(ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, "true")
    const startRootTerminalEvaluation = vi.fn(async (input: { locationRenewal?: true }) => {
      expect(input.locationRenewal).toBeUndefined()
      return { kind: "not_applicable" as const }
    })
    const step = { id: "turn:turn-1:step:1", ordinal: 1 }
    const startRootStepOrWait = vi.fn(async () => ({ kind: "started" as const, step, remainingTurnSteps: 2 }))
    const options = { identity: { kind: "turn", taskId: "root-1", rootTaskId: "root-1" }, store: { startRootTerminalEvaluation, startRootStepOrWait } }

    await expect(startRootBudgetLoopStep(options as never, { currentCausationId: () => null } as never,
      { stepId: step.id, ordinal: 1, attempt: 1, inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: {}, now: new Date() }))
      .resolves.toMatchObject({ kind: "started", step })

    expect(startRootTerminalEvaluation).toHaveBeenCalledOnce()
    expect(Object.hasOwn(startRootTerminalEvaluation.mock.calls[0]?.[0] ?? {}, "locationRenewal")).toBe(false)
    expect(startRootStepOrWait).toHaveBeenCalledOnce()
  })

  it("binds the candidate before replaying start, persists its agenda before model admission", async () => {
    trace.order.length = 0
    const identity = { kind: "turn", userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1", rootTaskId: "root-1", ownerId: "worker-1", leaseVersion: 1,
      leaseStartedAt: new Date("2026-01-01T00:00:00.000Z"), leaseExpiresAt: new Date("2026-01-01T00:01:00.000Z") } as const
    const context = { schemaVersion: "agent-harness.v2", sessionId: identity.sessionId, turnId: identity.turnId, stepId: "step-1",
      inputThroughSequence: 0n, blocks: [] }
    trace.context = context
    const writer = {
      seedCausationId: vi.fn(() => { trace.order.push("step.cause") }),
      append: vi.fn(async (type: string) => {
        trace.order.push(type === "step.started" ? "step.started" : "agenda.event")
        return type === "step.started" ? "start-event" : "agenda-event"
      }),
      bindAgendaStepContext: vi.fn(() => { trace.order.push("agenda.bind") }),
    }
    const options = { identity, store: { bindRootBudgetWakeCandidate: vi.fn(async () => {
      trace.order.push("candidate.bind")
      return { step: { id: "step-1" }, waitId: "wait-1", preparedRequest: { provider: "mock", model: "mock", metadata: { stepId: "step-1" } } }
    }) } }
    const result = await runRootBudgetWakeModelStep({
      options: options as never, writer: writer as never, step: { id: "step-1", ordinal: 1 },
      wakeCandidate: { waitId: "wait-1", stepStartedCausationId: "wait-event" } as never,
      agenda: { input: { contextBindingRequired: true }, receipt: trace.receipt, requestContext: context, goalChanged: false } as never,
      snapshot: {} as never, signal: new AbortController().signal, freshSteering: false, reserveModel: () => {
        trace.order.push("budget.reserve"); return { settle: vi.fn() } as never
      }, classifyRootPlanSchemaRejection: true, now: new Date("2026-01-01T00:00:00.000Z"), onUsageAccepted: vi.fn(),
    })
    expect(trace.order).toEqual(["request.prepare", "candidate.bind", "step.cause", "step.started", "agenda.persist", "agenda.bind", "agenda.event", "budget.reserve", "model.invoke"])
    expect(trace.modelInput).toMatchObject({ agendaEventId: "agenda-event", contextBindingRequired: true,
      contextDigest: expect.stringMatching(/^[0-9a-f]{64}$/) })
    expect(result.output).toBe(trace.output)
    expect(result.agenda.agendaEventId).toBe("agenda-event")
  })
  it("requires context binding for a Root wait wake agenda", async () => {
    const identity = { kind: "turn", userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1", rootTaskId: "root-1" }
    const context = { schemaVersion: "agent-harness.v2", sessionId: identity.sessionId, turnId: identity.turnId, stepId: "step-1",
      inputThroughSequence: 0n, consumedInputIds: [], blocks: [], canonicalJson: "{}" }
    const result = await resolveTurnExecutionAgenda({ options: { identity, contextBuilder: {}, ordinaryObjectiveContextBinding: false } as never,
      writer: {} as never, step: { id: "step-1", ordinal: 1 } as never, context: context as never, agendaContext: context as never,
      freshSteering: false, acceptedInput: false, inputThroughSequence: 0n, consumedInputIds: [], rootBudgetWake: true })
    expect(result.wakeAgenda?.input.contextBindingRequired).toBe(true)
    expect(result.persistedAgenda).toBeUndefined()
  })

  it("reuses the proof and Step returned by pre-agenda recovery", async () => {
    trace.agendaInput = null
    const identity = { kind: "turn", userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1", rootTaskId: "root-1" }
    const priorReceipt = receiptFor("prior-step"), committedAgenda: CommittedAgendaResume = {
      eventId: "agenda-event", startEventId: "start-event", sequence: 2n, receiptJson: JSON.stringify(priorReceipt),
    }
    const proof: PreAgendaStepResume = { stepId: "step-1", ordinal: 0, attempt: 1, inputThroughSequence: 0n,
      consumedInputIds: [], priorConsumedInputIds: [], startEventId: "start-event", committedAgenda, previousReceipt: priorReceipt }
    const step = { id: proof.stepId, ordinal: proof.ordinal }, context = agendaContext(step.id)
    const objectiveProgressGoalRevision = () => "b".repeat(64)
    await resolveTurnExecutionAgenda({ options: { identity, contextBuilder: { build: async () => context, objectiveProgressGoalRevision }, store: {} } as never,
      writer: { bindAgendaStepContext: vi.fn(), append: vi.fn(async () => "agenda-event") } as never, step, context, agendaContext: context,
      freshSteering: false, acceptedInput: false, reuse: { proof, step }, inputThroughSequence: 0n, consumedInputIds: [], rootBudgetWake: false })
    expect(capturedAgendaInput()).toMatchObject({ committed: committedAgenda, reusePreviousReceipt: priorReceipt, contextBindingRequired: true })
    expect(capturedAgendaInput().objectiveProgressGoalRevision).toBe(objectiveProgressGoalRevision)
  })

  it("restores a retired successor's exact prior agenda receipt", async () => {
    trace.agendaInput = null
    const identity = { kind: "turn", userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1", rootTaskId: "root-1" }
    const previousReceipt = receiptFor("retired-step"), successorContext = agendaContext("step-1")
    const retiredProof: RetiredAgendaResume = { stepId: "retired-step", closeId: "close-event", nextOrdinal: 1,
      successor: { stepId: "step-1", ordinal: 1, inputThroughSequence: 0n, consumedInputIds: [], startEventId: "start-event",
        priorConsumedInputIds: [], previousReceiptJson: JSON.stringify(previousReceipt),
        committedAgenda: { eventId: "successor-agenda", startEventId: "start-event", sequence: 3n, receiptJson: "{}" } } }
    await resolveTurnExecutionAgenda({ options: { identity, contextBuilder: { build: async () => successorContext }, store: {} } as never,
      writer: { bindAgendaStepContext: vi.fn(), append: vi.fn(async () => "agenda-event") } as never,
      step: { id: "step-1", ordinal: 1 }, context: successorContext, agendaContext: successorContext,
      freshSteering: false, acceptedInput: false, retiredProof, inputThroughSequence: 0n, consumedInputIds: [], rootBudgetWake: false })
    expect(capturedAgendaInput().retiredPrior).toEqual(previousReceipt)
    expect(capturedAgendaInput().contextBindingRequired).toBe(true)
  })

  it.each(["4", -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, null])(
    "omits an invalid Step budget value without changing the Root Step selection (%s)", async remainingTurnSteps => {
      const step = Object.assign({ id: "step-1", ordinal: 1 }, { remainingTurnSteps })
      const options = { identity: { kind: "turn", taskId: "root-1", rootTaskId: "root-1" }, store: { startStep: vi.fn(async () => step) } }
      const selected = await selectRootBudgetStep(options as never, null, {} as never)
      expect(selected.kind).toBe("step")
      if (selected.kind === "step") expect(selected.remainingTurnSteps).toBeUndefined()
    })

  it.each([0, Number.MAX_SAFE_INTEGER])("preserves a safe Root budget boundary (%s)", async remainingTurnSteps => {
    const step = Object.assign({ id: "step-1", ordinal: 1 }, { remainingTurnSteps })
    const options = { identity: { kind: "turn", taskId: "root-1", rootTaskId: "root-1" }, store: {} }
    const selected = await selectRootBudgetStep(options as never, { kind: "started", step, remainingTurnSteps }, {} as never)
    expect(selected).toMatchObject({ kind: "step", step, remainingTurnSteps })
    const recovered = await startOrResumeRootBudgetStep({ options: options as never, writer: {} as never, intent: {} as never,
      replayScheduled: false, reuseStep: step })
    expect(recovered).toMatchObject({ kind: "step", step, remainingTurnSteps })
  })

  it("validates dynamic budget data on an already recovered Step", async () => {
    const reuseStep = Object.assign({ id: "step-1", ordinal: 1 }, { remainingTurnSteps: "4" })
    const selected = await startOrResumeRootBudgetStep({ options: { identity: { kind: "turn", taskId: "root-1", rootTaskId: "root-1" }, store: {} } as never,
      writer: {} as never, intent: {} as never, replayScheduled: false, reuseStep })
    expect(selected).toEqual({ kind: "step", step: reuseStep, remainingTurnSteps: undefined })
  })
})
