import { describe, expect, it, vi } from "vitest"

import type { TurnLease } from "../runtime/turns/lease.js"

type PlanGateLease = Pick<TurnLease, "userId" | "sessionId" | "turnId" | "ownerId" | "leaseVersion">
type PlanGateOwner = PlanGateLease & { kind: "turn"; taskId: string; rootTaskId: string }
type PlanGateStart = { owner: PlanGateOwner; ordinal: number }
type PlanGateStore = {
  startStep(input: PlanGateStart): Promise<{ id: string }>
  updateItem(input: { owner: PlanGateOwner; status: string; content: unknown }): Promise<unknown>
  appendEvent(input: { owner: PlanGateOwner; type: string; correlationId: string; payload: unknown }): Promise<unknown>
}
type PlanGateState = { source: string; turnInput: unknown; resume?: unknown }
type PlanGateLoad = (pool: unknown, scopedLease: PlanGateLease) => Promise<PlanGateState>
type PlanGateChild = { lease: { userId: string; sessionId: string; turnId: string; role: string; taskType: string; id: string;
  rootTaskId: string; parentTaskId: string; attemptCount: number; signal: AbortSignal } }
type PlanGateOptions = { stateLoader: PlanGateLoad; turnEngineStoreFactory?: () => PlanGateStore }
type PlanGateRuntime = { execute(input: { lease: PlanGateLease; signal: AbortSignal }): Promise<unknown> }
type PlanGateSupport = {
  reviewedMultipartOriginalPlanGate(userId: string, report: (line: string) => void): {
    armFromCommands(commands: string[]): boolean
    wrapFiller<R>(execute: (input: PlanGateChild) => Promise<R>): (input: PlanGateChild) => Promise<R>
    wrapRuntimeFactory(create: (pool: unknown, options: PlanGateOptions) => Promise<PlanGateRuntime>,
      createStore: () => PlanGateStore): (pool: unknown, options: PlanGateOptions) => Promise<PlanGateRuntime>
  }
}

const { reviewedMultipartOriginalPlanGate } = await vi.importActual<PlanGateSupport>("./application-task-full-loop.multipart-original-plan-gate.mjs")

const planGateScope = { userId: "full-loop-user-isolated-multipart", sessionId: "full-loop-reviewed-session-isolated-multipart",
  approvalId: "fixture-review-approval", sourceTurnId: "fixture-source-turn" }
const planGateLease = { userId: planGateScope.userId, sessionId: planGateScope.sessionId, turnId: "fixture-turn",
  ownerId: "original-lease", leaseVersion: 1 }
const planGateOwner: PlanGateOwner = { ...planGateLease, kind: "turn", taskId: "fixture-root", rootTaskId: "fixture-root" }
const originalPlanInput = {
  clientMessageId: "agent-reviewed-fill:" + planGateScope.approvalId,
  reviewedApplicationMaterialSource: { schemaVersion: "agent-harness.v2.selected-job-reviewed-fill-source.v1",
    sourceTurnId: planGateScope.sourceTurnId },
}
const planReceipt = { toolCallId: "full-loop-plan", output: { readyTaskIds: ["fixture-fill-task"] }, errorCode: null }
const planStepClosed = { owner: planGateOwner, type: "step.completed", correlationId: "fixture-first-step",
  payload: { stepId: "fixture-first-step", status: "completed", toolCallCount: 1 } }

async function planGateFixture(run: (store: PlanGateStore) => Promise<unknown>, store: PlanGateStore,
  loadState: PlanGateLoad = async () => ({ source: "user", turnInput: originalPlanInput })) {
  const report = vi.fn()
  const gate = reviewedMultipartOriginalPlanGate(planGateScope.userId, report)
  const runtime = await gate.wrapRuntimeFactory(async (pool, options) => ({
    execute: async ({ lease }) => {
      await options.stateLoader(pool, lease)
      return run(options.turnEngineStoreFactory!())
    },
  }), () => store)("pool", { stateLoader: loadState })
  const arm = (value: unknown) => gate.armFromCommands(["arm-reviewed-multipart-original-plan " + JSON.stringify(value)])
  const child: PlanGateChild = { lease: { role: "application_filler", taskType: "application_fill_for_review", id: "fixture-fill-task",
    userId: planGateLease.userId, sessionId: planGateLease.sessionId, turnId: planGateLease.turnId, rootTaskId: planGateOwner.rootTaskId,
    parentTaskId: planGateOwner.rootTaskId, attemptCount: 1, signal: new AbortController().signal } }
  return { arm, gate, runtime, child, report }
}

function planGateStore() {
  return {
    startStep: vi.fn<PlanGateStore["startStep"]>(async () => ({ id: "fixture-first-step" })),
    updateItem: vi.fn<PlanGateStore["updateItem"]>(async () => null),
    appendEvent: vi.fn<PlanGateStore["appendEvent"]>(async () => ({ id: "fixture-step-closed" })),
  }
}

function planGateSignal() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

describe("original multipart Fill scheduling", () => {
  it("waits for the real store to acknowledge the Plan Step before allowing only its filler and aborts the next Step", async () => {
    const store = planGateStore()
    const enteringClose = planGateSignal(), finishClose = planGateSignal()
    store.appendEvent.mockImplementationOnce(async () => { enteringClose.release(); await finishClose.promise; return {} })
    const { arm, gate, runtime, child, report } = await planGateFixture(async wrapped => {
      await wrapped.startStep({ owner: planGateOwner, ordinal: 0 })
      await wrapped.updateItem({ owner: planGateOwner, status: "completed", content: planReceipt })
      await wrapped.appendEvent(planStepClosed)
      return wrapped.startStep({ owner: planGateOwner, ordinal: 1 })
    }, store)
    const abort = new AbortController(), stopped = new Error("old lease stopped")
    const fill = vi.fn(async (_input: PlanGateChild) => "filled")
    expect(arm({ ...planGateScope, userId: "foreign" })).toBe(false)
    expect(arm(planGateScope)).toBe(true)
    const running = runtime.execute({ lease: planGateLease, signal: abort.signal })
    const joined = expect(running).rejects.toBe(stopped)
    try {
      await enteringClose.promise
      const exactChild = gate.wrapFiller(fill)(child)
      const wrongChild = expect(gate.wrapFiller(fill)({ lease: { ...child.lease, id: "another-filler" } }))
        .rejects.toThrow("reviewed_multipart_original_filler_not_exact")
      expect(fill).not.toHaveBeenCalled()
      expect(report).not.toHaveBeenCalledWith("REVIEWED_MULTIPART_ORIGINAL_PLAN_HELD")
      finishClose.release()
      await expect(exactChild).resolves.toBe("filled")
      await wrongChild
      expect(fill).toHaveBeenCalledExactlyOnceWith(child)
      expect(store.startStep).toHaveBeenCalledExactlyOnceWith({ owner: planGateOwner, ordinal: 0 })
      expect(report.mock.calls).toEqual([["REVIEWED_MULTIPART_ORIGINAL_PLAN_ARMED"], ["REVIEWED_MULTIPART_ORIGINAL_PLAN_HELD"]])
    } finally {
      finishClose.release()
      abort.abort(stopped)
      await joined
    }
    expect(report).toHaveBeenLastCalledWith("REVIEWED_MULTIPART_ORIGINAL_PLAN_STOPPED")
    expect(store.startStep).toHaveBeenCalledTimes(1)
  })

  it("rejects step closure without the committed one-child plan and preserves the exact original Step", async () => {
    const store = planGateStore()
    const { arm, runtime, report } = await planGateFixture(async wrapped => {
      await wrapped.startStep({ owner: planGateOwner, ordinal: 0 })
      await wrapped.appendEvent(planStepClosed)
      return wrapped.startStep({ owner: planGateOwner, ordinal: 1 })
    }, store)
    expect(arm(planGateScope)).toBe(true)
    await expect(runtime.execute({ lease: planGateLease, signal: new AbortController().signal }))
      .rejects.toThrow("reviewed_multipart_original_plan_not_exact")
    expect(store.startStep).toHaveBeenCalledTimes(1)
    expect(report.mock.calls).toEqual([["REVIEWED_MULTIPART_ORIGINAL_PLAN_ARMED"]])
  })

  it("rejects a later lease for the armed handoff and delegates the unarmed replacement process", async () => {
    const store = planGateStore()
    const laterLease = { ...planGateLease, leaseVersion: 2, ownerId: "renewed-by-approval" }
    const start = { owner: { ...planGateOwner, ...laterLease }, ordinal: 1 }
    const run = (wrapped: PlanGateStore) => wrapped.startStep(start)
    const original = await planGateFixture(run, store)
    expect(original.arm(planGateScope)).toBe(true)
    await expect(original.runtime.execute({ lease: laterLease, signal: new AbortController().signal }))
      .rejects.toThrow("reviewed_multipart_original_fill_not_exact")
    expect(store.startStep).not.toHaveBeenCalled()
    const replacement = await planGateFixture(run, store)
    await expect(replacement.runtime.execute({ lease: laterLease, signal: new AbortController().signal }))
      .resolves.toEqual({ id: "fixture-first-step" })
    expect(store.startStep).toHaveBeenCalledExactlyOnceWith(start)
    expect(replacement.report).not.toHaveBeenCalled()
  })
})
