import { afterEach, describe, expect, it, vi } from "vitest"
import { ROOT_CHILD_STEP_BUDGET_ENABLED_ENV } from "./turn-engine-root-step-reservations.js"

const trace = vi.hoisted(() => ({
  order: [] as string[], receipt: { schemaVersion: "test-agenda" }, context: {} as Record<string, unknown>,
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
    append: (...args: unknown[]) => Promise<string> }; contextBindingRequired: boolean }) => {
    trace.order.push("agenda.persist")
    input.writer.bindAgendaStepContext(trace.context, input.contextBindingRequired)
    const agendaEventId = await input.writer.append("cognitive.agenda", "step-1", null, trace.receipt, "agenda-key")
    return { agendaEventId, goalChanged: false, contextBindingRequired: input.contextBindingRequired,
      receipt: trace.receipt, requestContext: trace.context }
  }),
}))

import { resolveTurnExecutionAgenda, runRootBudgetWakeModelStep, startRootBudgetLoopStep } from "./turn-execution-root-budget-wait.js"

afterEach(() => vi.unstubAllEnvs())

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

})
