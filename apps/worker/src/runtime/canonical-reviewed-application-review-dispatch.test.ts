import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, REVIEWED_APPLICATION_REVIEW_INTENT, SELECTED_JOB_BATCH_PREPARATION_INTENT,
} from "@jobcopilot/agent-protocol"
import type pg from "pg"
import type { CanonicalTurnState } from "./canonical-turn-state.js"
import type { prepareCanonicalTurnSetup } from "./canonical-turn-runtime-turn-setup.js"
import type { AgentTreeManager } from "./subagents/manager.js"
import type { RootTaskStore } from "./subagents/root-task-store.js"
import type { TurnLease } from "./turns/lease.js"
import { resolveProductionAgentFlags } from "./production-agent-flags.js"

const review = vi.hoisted(() => ({ run: vi.fn() }))
vi.mock("./canonical-reviewed-application-review-turn.js", () => ({ runCanonicalReviewedApplicationReviewTurn: review.run }))
const approvedFill = vi.hoisted(() => ({ readClaim: vi.fn(), prepare: vi.fn() }))
vi.mock("./turns/approved-fill-terminal-claim.js", () => ({ getApprovedFillTerminalClaim: approvedFill.readClaim }))
vi.mock("./canonical-approved-application-submit-resume.js", () => ({ prepareApprovedApplicationFillTerminal: approvedFill.prepare }))
const settledFill = vi.hoisted(() => ({ prepare: vi.fn() }))
vi.mock("./canonical-approved-application-submit-settled-resume.js", () => ({ prepareCanonicalApprovedApplicationSubmitSettledResume: settledFill.prepare }))

import { prepareCanonicalTurnWithReview } from "./canonical-reviewed-application-review-dispatch.js"

const now = new Date("2026-11-21T10:00:00Z")
const lease: TurnLease = {
  turnId: "turn-review", sessionId: "session-review", userId: "user-review", ownerId: "worker-review", leaseVersion: 3,
  leaseStartedAt: now, leaseExpiresAt: new Date("2026-11-21T10:01:00Z"),
}
const intent = { ...REVIEWED_APPLICATION_REVIEW_INTENT, sourceTurnId: "source-turn", jobId: "job-review" }
const goal = "Review application materials"
const turnInput = { intent, goal, clientMessageId: "review-command", content: [{ type: "text", text: "Review these materials" }] }
const waitId = "reviewed-application-review:turn-review"
const pending = { status: "waiting_for_approval", stepCount: 0, toolCallCount: 0, waitId } as const

describe("canonical reviewed application review dispatch", () => {
  beforeEach(() => {
    review.run.mockReset().mockResolvedValue(pending)
    approvedFill.readClaim.mockReset()
    approvedFill.prepare.mockReset()
    settledFill.prepare.mockReset()
  })

  it("routes the exact private Fill claim through owned read-only restoration and the terminal writer", async () => {
    const f = fixture({ intent: undefined })
    const proof = Object.freeze({ rootTaskId: f.state.rootTaskId })
    const commit = vi.fn(async () => ({ status: "completed", finalItemId: "final-fill", events: [] }))
    approvedFill.readClaim.mockImplementation(current => current === lease ? proof : undefined)
    approvedFill.prepare.mockResolvedValue({ commit })
    const stateLoader = vi.fn()

    await expect(prepareCanonicalTurnWithReview({ ...f.input, options: { ...f.input.options, stateLoader } }, f.load, f.prepare))
      .resolves.toMatchObject({ earlyResult: { status: "completed" } })

    expect(f.load).toHaveBeenCalledExactlyOnceWith(f.input.pool, lease, now, { consumeWaitOutcomes: false, durableWaitControlReader: expect.any(Object) })
    const request = approvedFill.prepare.mock.calls[0]?.[0]
    expect(request.lease).toBe(lease)
    expect(request.proof).toBe(proof)
    expect(request.state).toBe(f.state)
    expect(commit).toHaveBeenCalledOnce()
    expect(stateLoader).not.toHaveBeenCalled()
    expect(f.prepare).not.toHaveBeenCalled()
    expect(f.rootTasks.ensure).not.toHaveBeenCalled()
    expect(review.run).not.toHaveBeenCalled()
  })

  it("propagates terminal proof drift on the private claim before ordinary setup", async () => {
    const f = fixture({ intent: undefined })
    approvedFill.readClaim.mockReturnValueOnce({ rootTaskId: f.state.rootTaskId })
    const error = new Error("approved_application_fill_resume_unverified")
    approvedFill.prepare.mockResolvedValue({ commit: vi.fn().mockRejectedValue(error) })
    await expect(f.execute()).rejects.toBe(error)
    expect(f.prepare).not.toHaveBeenCalled()
    expect(f.rootTasks.ensure).not.toHaveBeenCalled()
    expect(review.run).not.toHaveBeenCalled()
    expect(f.finishOrder).toEqual([])
  })

  it("routes only a schema-versioned settled proof through the settled-only caller", async () => {
    const f = fixture({ intent: undefined })
    const proof = Object.freeze({ schemaVersion: "agent-harness.v2.approved-fill-settled-terminal-proof.v1", rootTaskId: f.state.rootTaskId })
    const commit = vi.fn(async () => ({ status: "completed", finalItemId: "final-submitted", events: [] }))
    approvedFill.readClaim.mockImplementation(current => current === lease ? proof : undefined)
    settledFill.prepare.mockResolvedValue({ commit })
    await expect(f.execute()).resolves.toMatchObject({ earlyResult: { status: "completed" } })
    expect(settledFill.prepare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ lease, proof, state: f.state }))
    expect(approvedFill.prepare).not.toHaveBeenCalled()
    expect(f.prepare).not.toHaveBeenCalled()
  })

  it("parks the exact Root and projects only its stable approval Wait", async () => {
    const f = fixture()
    await expect(f.execute()).resolves.toMatchObject({ earlyResult: { status: "waiting_for_approval", summary: undefined, waitId } })
    expect(f.load).toHaveBeenCalledExactlyOnceWith(f.input.pool, lease, now, {
      consumeWaitOutcomes: true, durableWaitControlReader: expect.any(Object),
    })
    expect(f.rootTasks.ensure).toHaveBeenCalledWith(expect.objectContaining({ lease, goal, allowedActions: [] }))
    expect(review.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      lease, rootTaskId: "root-review", intent, rootInputId: "review-input", rootContextInputId: "review-input",
    }))
    expect(f.rootTasks.finish).toHaveBeenCalledExactlyOnceWith({
      lease, rootTaskId: "root-review", now, result: pending,
    })
    expect(f.finishOrder).toEqual(["root", "execution", "session"])
    expect(f.prepare).not.toHaveBeenCalled()
  })

  it("uses the reclaimed lease with the same Root and input on resumed execution", async () => {
    const f = fixture()
    await f.execute()
    const resumed = { ...lease, ownerId: "restarted-worker", leaseVersion: lease.leaseVersion + 1 }
    review.run.mockResolvedValueOnce({ status: "completed", finalItemId: "final-review", stepCount: 1, toolCallCount: 0 })
    await expect(f.execute(resumed)).resolves.toMatchObject({ earlyResult: { status: "completed" } })
    expect(review.run).toHaveBeenLastCalledWith(expect.objectContaining({
      lease: resumed, rootTaskId: "root-review", rootInputId: "review-input", intent,
    }))
    expect(f.rootTasks.finish).toHaveBeenLastCalledWith(expect.objectContaining({ lease: resumed, rootTaskId: "root-review",
      result: { status: "completed", finalItemId: "final-review", stepCount: 1, toolCallCount: 0 },
    }))
    expect(f.prepare).not.toHaveBeenCalled()
  })

  it.each<Partial<CanonicalTurnState>>([
    { executionMode: undefined },
    { source: "automation" },
    { scope: { userId: "other-user" } },
    { turnInput: { ...turnInput, reviewedApplicationMaterialSource: { sourceTurnId: "other-turn" } } },
  ])("rejects mismatched review scope before Root or generic setup", async overrides => {
    const f = fixture(overrides)
    await expect(f.execute()).resolves.toMatchObject({ earlyResult: {
      status: "failed", summary: "reviewed_application_review_scope_invalid",
    } })
    expect(f.rootTasks.ensure).not.toHaveBeenCalled()
    expect(review.run).not.toHaveBeenCalled()
    expect(f.prepare).not.toHaveBeenCalled()
  })

  it("settles an owned request whose original input is missing without issuing", async () => {
    const f = fixture({ rootInputId: undefined })
    await expect(f.execute()).resolves.toMatchObject({ earlyResult: { status: "failed", summary: "reviewed_application_root_input_missing" } })
    expect(f.rootTasks.ensure).toHaveBeenCalledWith(expect.objectContaining({ allowedActions: [] }))
    expect(review.run).not.toHaveBeenCalled()
    expect(f.prepare).not.toHaveBeenCalled()
  })

  it("settles the typed request without tools if the production planning gate is closed", async () => {
    const f = fixture()
    await expect(prepareCanonicalTurnWithReview({ ...f.input, options: { ...f.input.options, productionFlags: undefined } },
      f.load, f.prepare)).resolves.toMatchObject({ earlyResult: { status: "failed", summary: "reviewed_application_review_runtime_unavailable" } })
    expect(review.run).not.toHaveBeenCalled()
    expect(f.prepare).not.toHaveBeenCalled()
  })

  it("rejects a rebound Root with an unexpected identity", async () => {
    const f = fixture({ rootTaskId: "different-root" })
    await expect(f.execute()).rejects.toThrow("reviewed_application_root_scope_invalid")
    expect(review.run).not.toHaveBeenCalled()
    expect(f.executionProjection.start).not.toHaveBeenCalled()
  })

  it.each([
    { intent: undefined, turnInput: undefined },
    { intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT },
    { intent: SELECTED_JOB_BATCH_PREPARATION_INTENT },
    { intent: undefined, turnInput: { reviewedApplicationMaterialSource: { sourceTurnId: "source-turn" } } },
  ])("passes other Turn kinds to normal setup with a single leased state read", async overrides => {
    const f = fixture(overrides)
    await expect(f.execute()).resolves.toMatchObject({ earlyResult: { status: "completed" } })
    expect(f.load).toHaveBeenCalledOnce()
    expect(f.prepare).toHaveBeenCalledOnce()
    expect(f.loadedBySetup).toEqual([f.state])
    expect(review.run).not.toHaveBeenCalled()
    expect(f.rootTasks.ensure).not.toHaveBeenCalled()
    expect(approvedFill.prepare).not.toHaveBeenCalled()
  })
})

function fixture(overrides: Partial<CanonicalTurnState> = {}) {
  const state: CanonicalTurnState = {
    scope: { userId: lease.userId }, source: "user", executionMode: "canonical_task_graph", turnInput, intent, goal, rootInputId: "review-input",
    rootTaskId: "root-review", modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {},
    snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] },
    ...overrides,
  }
  const load = vi.fn(async () => state)
  const finishOrder: string[] = []
  const rootTasks = {
    ensure: vi.fn(async () => ({ id: "root-review", attemptCount: 1 }) as Awaited<ReturnType<RootTaskStore["ensure"]>>),
    checkCompletion: vi.fn(),
    finish: vi.fn(async () => { finishOrder.push("root") }),
  }
  const executionProjection = { start: vi.fn(async () => undefined), finish: vi.fn(async () => { finishOrder.push("execution") }) }
  const sessionProjection = { start: vi.fn(async () => undefined), finish: vi.fn(async () => { finishOrder.push("session") }) }
  const loadedBySetup: CanonicalTurnState[] = []
  const prepare = vi.fn(async (input: Parameters<typeof prepareCanonicalTurnSetup>[0]) => {
    loadedBySetup.push(await input.options.stateLoader!(input.pool, input.lease, now))
    return { earlyResult: { status: "completed" as const } }
  })
  const input = {
    pool: { connect: vi.fn() } as unknown as pg.Pool, manager: {} as AgentTreeManager,
    lease, signal: new AbortController().signal, now: () => now,
    rootTasks, executionProjection, sessionProjection, coordinationEnabled: true, childExecutionEnabled: true, consumeWaitOutcomes: true,
    options: { workerId: lease.ownerId, productionFlags: resolveProductionAgentFlags({
      ENABLE_AGENT_TASK_GRAPH_PLANNING: "1", ENABLE_AGENT_CHILD_EXECUTION: "1", ENABLE_AGENT_WAIT_RESOLVER: "1",
    }), taskGraphCommandPort: { appendAndSchedule: vi.fn(), readCurrent: vi.fn() } },
  }
  const execute = (activeLease = lease) => prepareCanonicalTurnWithReview({ ...input, lease: activeLease }, load, prepare)
  return { state, input, load, prepare, loadedBySetup, rootTasks, executionProjection, finishOrder, execute }
}
