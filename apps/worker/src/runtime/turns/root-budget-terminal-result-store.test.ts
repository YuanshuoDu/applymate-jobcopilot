import { beforeEach, describe, expect, it, vi } from "vitest"
import type { HarnessModelRequest } from "@jobcopilot/agent-model"
import type pg from "pg"
import type { StepContext } from "../context/step-context-builder.js"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import type { RootBudgetWaitTransactionCapability } from "../subagents/root-budget-wait-consumer.js"

const mocks = vi.hoisted(() => ({
  withTransaction: vi.fn(), bindLease: vi.fn(), featureEnabled: vi.fn(), assertCause: vi.fn(), enforce: vi.fn(), append: vi.fn(),
  assertInputs: vi.fn(), readAgenda: vi.fn(), readBinding: vi.fn(), readLifecycle: vi.fn(), readModels: vi.fn(), readStep: vi.fn(),
  readState: vi.fn(), expectedAnchor: vi.fn(), started: vi.fn(), toStep: vi.fn(), writeBinding: vi.fn(),
}))

vi.mock("../subagents/root-budget-wait-consumer.js", () => ({
  withRootBudgetWaitConsumerTransaction: mocks.withTransaction, bindRootBudgetWaitConsumerLease: mocks.bindLease,
}))
vi.mock("./root-budget-wait-event-fence.js", () => ({ assertRootBudgetWaitCause: mocks.assertCause }))
vi.mock("./turn-engine-root-budget.js", () => ({ enforceRootReservedStepAndUsageBudgets: mocks.enforce }))
vi.mock("./turn-engine-root-step-reservations.js", () => ({ rootChildSharedStepBudgetEnabled: mocks.featureEnabled }))
vi.mock("./turn-engine-event-batch.js", () => ({ appendTurnEngineEventBatch: mocks.append }))
vi.mock("./root-budget-terminal-result-store-support.js", () => ({
  assertRootTerminalInputFence: mocks.assertInputs, readRootTerminalAgendaReceipt: mocks.readAgenda,
  readRootTerminalBindingReceipt: mocks.readBinding, readRootTerminalLifecycleEvents: mocks.readLifecycle,
  readRootTerminalModelEvents: mocks.readModels, readRootTerminalStep: mocks.readStep, readRootTerminalState: mocks.readState,
  rootTerminalExpectedAnchor: mocks.expectedAnchor, rootTerminalStartedReceipt: mocks.started, rootTerminalStep: mocks.toStep,
  writeRootTerminalBindingReceipt: mocks.writeBinding,
}))

import { canonicalJson } from "../context/context-compaction-canonical.js"
import { ROOT_TERMINAL_RESULTS_CONTEXT_SCHEMA, rootTerminalResultsContextBlock,
  rootTerminalResultsProjectionDigest } from "./root-budget-terminal-result-model-request.js"
import { appendRootTerminalEvaluationModelStarted, bindRootTerminalEvaluation, startRootTerminalEvaluation } from "./root-budget-terminal-result-store.js"
import type { RootAllTerminalResultProjection } from "./turn-engine-root-terminal-result-projection.js"

const owner: TurnExecutionOwnerFence = { kind: "turn", userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1",
  rootTaskId: "root-1", ownerId: "worker-1", leaseVersion: 3, leaseExpiresAt: new Date("2026-12-07T10:05:00Z") }
const stepId = "root-budget-evaluate:abc123", agendaId = "agenda-event-1", bindingId = "binding-event-1"
const anchor = { stepId: "previous-step", stepOrdinal: 3, receiptEventId: "previous-start" }
const projection: RootAllTerminalResultProjection = { schemaVersion: "agent-harness.v2.root-terminal-results.v1", graphRevision: 7,
  nodes: [{ slot: 0, key: "writer", status: "failed", failureCode: "child_failed" }] }
const profile = { provider: "fixture", model: "model-1" }
const now = new Date("2026-12-07T10:03:00Z")
const stepRow = { id: stepId, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId, attempt: 1,
  ordinal: 4, status: "streaming", inputThroughSequence: "5", consumedInputIds: [], modelProfileSnapshot: profile }
const startedRow = { id: "started-event-1", sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId, itemId: null,
  type: "step.started", actor: "orchestrator", correlationId: stepId, causationId: "turn-started", idempotencyKey: `turn:${owner.turnId}:event:step-started:${stepId}`,
  payload: { stepId, ordinal: 4, taskId: owner.rootTaskId } }
const reservations = { rootContinuationPhase: "all_terminal_consumed", rootContinuations: 0, rootContinuationStepId: stepId,
  rootTerminalResults: projection, continuationAnchor: anchor, rootRemaining: 3 }
const block = rootTerminalResultsContextBlock({ stepId, projectionDigest: rootTerminalResultsProjectionDigest(projection)!, projection })!
const message = `[harness context layer=tool_observation trust=UNTRUSTED_DATA source=root_terminal_results]\n${canonicalJson({
  schemaVersion: ROOT_TERMINAL_RESULTS_CONTEXT_SCHEMA, stepId, projectionDigest: rootTerminalResultsProjectionDigest(projection), projection,
})}`
const context = { schemaVersion: "agent-harness.v2" as const, sessionId: owner.sessionId, turnId: owner.turnId, stepId,
  inputThroughSequence: 5n, consumedInputIds: [], blocks: [block], canonicalJson: "{}" } as StepContext
function makeRequest(): HarnessModelRequest {
  return { schemaVersion: "agent-harness.v2", provider: "fixture", model: "model-1", messages: [{ role: "user", content: [{ type: "text", text: message }] }],
    tools: [], capabilities: { streaming: true, nativeTools: true, structuredOutput: false }, signal: new AbortController().signal,
    metadata: { sessionId: owner.sessionId, turnId: owner.turnId, stepId, taskId: owner.rootTaskId } } as unknown as HarnessModelRequest
}
const pool = { connect: vi.fn() } as unknown as RootBudgetWaitPool

import type { RootBudgetWaitPool } from "../subagents/root-budget-wait-db.js"

function setup() {
  const query = vi.fn()
  const client = { query } as unknown as pg.PoolClient
  const transaction = {} as RootBudgetWaitTransactionCapability
  mocks.withTransaction.mockImplementation(async (input: { work: (context: { transaction: RootBudgetWaitTransactionCapability; client: pg.PoolClient }) => Promise<unknown> }) =>
    input.work({ transaction, client }))
  mocks.bindLease.mockResolvedValue({ now, lease: {}, turn: {} })
  mocks.featureEnabled.mockReturnValue(true)
  mocks.assertCause.mockResolvedValue(undefined)
  mocks.enforce.mockResolvedValue(3)
  mocks.append.mockResolvedValue([{ id: "model-start-event-1" }])
  mocks.assertInputs.mockResolvedValue(undefined)
  mocks.readAgenda.mockResolvedValue({ id: agendaId })
  mocks.readBinding.mockImplementation(async () => mocks.writeBinding.mock.calls.length ? bindingId : null)
  mocks.readLifecycle.mockResolvedValue([startedRow])
  mocks.readModels.mockResolvedValue([])
  mocks.readStep.mockResolvedValue(stepRow)
  mocks.readState.mockResolvedValue({ reservations, projection })
  mocks.expectedAnchor.mockReturnValue(anchor)
  mocks.started.mockReturnValue(startedRow)
  mocks.toStep.mockReturnValue({ id: stepId, ordinal: 4 })
  mocks.writeBinding.mockImplementation(async () => bindingId)
  return { client, query }
}

async function bind() {
  return bindRootTerminalEvaluation(pool, { owner, stepId, context, preparedRequest: makeRequest() })
}
function modelStarted(binding: Awaited<ReturnType<typeof bind>>, request = binding.preparedRequest) {
  return { owner, requestProof: binding.requestProof, request, event: { id: "model-started-event-key", itemId: null,
    type: "model.started", correlationId: stepId, causationId: agendaId, idempotencyKey: `turn:${owner.turnId}:event:model-started:${stepId}`,
    payload: { taskId: owner.rootTaskId, provider: request.provider, model: request.model } } }
}

describe("Root terminal evaluation model-start gate", () => {
  beforeEach(() => { vi.clearAllMocks(); setup() })

  it("accepts only the exact frozen request returned by binding and only once", async () => {
    const binding = await bind()
    expect(Object.isFrozen(binding.preparedRequest)).toBe(true)
    expect(await appendRootTerminalEvaluationModelStarted(pool, modelStarted(binding))).toEqual({ id: "model-start-event-1" })
    expect(mocks.append).toHaveBeenCalledTimes(1)
    await expect(appendRootTerminalEvaluationModelStarted(pool, modelStarted(binding))).rejects.toThrow("root_budget_terminal_binding_proof_invalid")
    expect(mocks.append).toHaveBeenCalledTimes(1)
  })

  it("rejects a different request object even when its content is identical", async () => {
    const binding = await bind(), different = { ...binding.preparedRequest }
    await expect(appendRootTerminalEvaluationModelStarted(pool, modelStarted(binding, different))).rejects.toThrow("root_budget_terminal_model_start_identity_invalid")
    expect(mocks.append).not.toHaveBeenCalled()
  })

  it("lets the session pause fence win before appending model.started", async () => {
    const binding = await bind()
    mocks.bindLease.mockRejectedValueOnce(new Error("session_pause_fence"))
    await expect(appendRootTerminalEvaluationModelStarted(pool, modelStarted(binding))).rejects.toThrow("session_pause_fence")
    expect(mocks.append).not.toHaveBeenCalled()
  })

  it("fails as unknown result when a prior model.started exists", async () => {
    const binding = await bind()
    mocks.readModels.mockResolvedValueOnce([{ id: "prior-model-start", type: "model.started" }])
    await expect(appendRootTerminalEvaluationModelStarted(pool, modelStarted(binding))).rejects.toThrow("root_budget_terminal_unknown_result")
    expect(mocks.append).not.toHaveBeenCalled()
  })

  it("creates the reserved evaluation Step once from the locked all-terminal reservation", async () => {
    const { query } = setup()
    mocks.readState.mockResolvedValue({ reservations: { ...reservations, rootContinuationPhase: "all_terminal_evaluation", rootContinuations: 1 }, projection })
    mocks.readStep.mockResolvedValue(undefined)
    mocks.readLifecycle.mockResolvedValue([])
    mocks.enforce.mockResolvedValue(2)
    query.mockImplementation(async (sql: string) => {
      if (sql.includes("COALESCE(MAX")) return { rows: [{ ordinal: 4 }] }
      if (sql.includes('INSERT INTO "agent_steps"')) return { rows: [{ id: stepId, sessionId: owner.sessionId, turnId: owner.turnId,
        taskId: owner.rootTaskId, attempt: 1, ordinal: 4 }], rowCount: 1 }
      throw new Error("unexpected SQL")
    })
    const result = await startRootTerminalEvaluation(pool, { owner, inputThroughSequence: 5n, consumedInputIds: [],
      modelProfileSnapshot: profile, now, causationId: "turn-started" })
    expect(result).toMatchObject({ kind: "started", step: { id: stepId, ordinal: 4 }, projection, startedEventId: "model-start-event-1",
      startedCausationId: "turn-started", remainingTurnSteps: 2 })
    expect(query).toHaveBeenCalledTimes(2)
    expect(mocks.append).toHaveBeenCalledTimes(1)
    expect(mocks.enforce).toHaveBeenCalledWith(expect.anything(), owner, { kind: "all_terminal_evaluation", stepId })
  })

  it.each(["all_terminal_evaluation", "all_terminal_consumed"] as const)(
    "rejects location renewal before writes for %s reservations", async rootContinuationPhase => {
      const { query } = setup()
      mocks.readState.mockResolvedValue({ reservations: { ...reservations, rootContinuationPhase,
        rootContinuations: rootContinuationPhase === "all_terminal_evaluation" ? 1 : 0 }, projection })

      await expect(startRootTerminalEvaluation(pool, { owner, inputThroughSequence: 5n, consumedInputIds: [],
        modelProfileSnapshot: profile, now, causationId: "turn-started", locationRenewal: true }))
        .rejects.toMatchObject({ code: "persistence_conflict" })

      expect(mocks.bindLease).toHaveBeenCalledOnce()
      expect(mocks.readState).toHaveBeenCalledOnce()
      expect(mocks.readStep).not.toHaveBeenCalled()
      expect(mocks.assertCause).not.toHaveBeenCalled()
      expect(mocks.enforce).not.toHaveBeenCalled()
      expect(query).not.toHaveBeenCalled()
      expect(mocks.append).not.toHaveBeenCalled()
      expect(mocks.writeBinding).not.toHaveBeenCalled()
    })

  it("keeps renewal on the ordinary path when there is no terminal reservation", async () => {
    const { query } = setup()
    mocks.readState.mockResolvedValue({ reservations: { ...reservations, rootContinuationPhase: "none",
      rootContinuationStepId: null, rootTerminalResults: null }, projection })

    await expect(startRootTerminalEvaluation(pool, { owner, inputThroughSequence: 5n, consumedInputIds: [],
      modelProfileSnapshot: profile, now, causationId: "turn-started", locationRenewal: true }))
      .resolves.toEqual({ kind: "not_applicable" })

    expect(mocks.bindLease).toHaveBeenCalledOnce()
    expect(mocks.readState).toHaveBeenCalledOnce()
    expect(mocks.enforce).not.toHaveBeenCalled()
    expect(query).not.toHaveBeenCalled()
    expect(mocks.append).not.toHaveBeenCalled()
  })
})
