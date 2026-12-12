import type pg from "pg"
import { describe, expect, it, vi } from "vitest"

import type { CanonicalTurnRuntime } from "./production-bootstrap.js"
import type { CanonicalTurnRuntimeOptions } from "../runtime/canonical-turn-runtime.js"
import type { ProductionAgentFlags } from "../runtime/production-agent-flags.js"
import { ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE } from "./root-task-history-eligible-owner-build-job.js"
import {
  startProductionWorkerRuntime,
  type ProductionWorkerRuntimeDependencies,
  type ProductionWorkerRuntimeInput,
} from "./production-worker-runtime.js"

function dependencies() {
  const pool = {} as pg.Pool
  const childExecutor = vi.fn()
  const manager = { spawnFromLease: vi.fn() }
  const runtime = { manager } as unknown as CanonicalTurnRuntime
  const lifecycleOrder: string[] = []
  const bootstrap = { runtime, close: vi.fn(async () => { lifecycleOrder.push("bootstrap:close") }) } as never
  const handoffClose = vi.fn(async () => { lifecycleOrder.push("handoff:close") })
  const authorization = vi.fn() as unknown as NonNullable<CanonicalTurnRuntimeOptions["authorizeUsage"]>
  const executionProjection = {} as NonNullable<CanonicalTurnRuntimeOptions["executionProjection"]>
  const sessionProjection = {} as NonNullable<CanonicalTurnRuntimeOptions["sessionProjection"]>
  const createOptionalProductionChildExecutor = vi.fn((options: Parameters<ProductionWorkerRuntimeDependencies["createOptionalProductionChildExecutor"]>[0]) =>
    options.enabled ? childExecutor : undefined)
  const createCanonicalTurnRuntime = vi.fn(async (_pool: pg.Pool, _options: CanonicalTurnRuntimeOptions) => runtime)
  let registeredOptions: unknown
  const startProductionAgentRuntime = vi.fn(async (options: Parameters<ProductionWorkerRuntimeDependencies["startProductionAgentRuntime"]>[0]) => {
    const createdRuntime = await options.createRuntime()
    registeredOptions = typeof options.bootstrapOptions === "function"
      ? options.bootstrapOptions(createdRuntime)
      : options.bootstrapOptions
    options.onBootstrapReady?.(bootstrap)
    options.startAgentRunWorker()
    return bootstrap
  })

  const resolvedDependencies: ProductionWorkerRuntimeDependencies = {
    createOptionalProductionChildExecutor,
    createCanonicalTurnRuntime,
    createWorkerUsageAuthorizer: vi.fn(() => authorization),
    createCanonicalExecutionProjection: vi.fn(() => executionProjection),
    createCanonicalSessionProjection: vi.fn(() => sessionProjection),
    startProductionAgentRuntime,
    startReviewedFillHandoffOutboxPublisher: vi.fn(() => {
      lifecycleOrder.push("handoff:start")
      return { close: handoffClose }
    }),
  }

  return {
    pool,
    manager,
    runtime,
    childExecutor,
    bootstrap,
    authorization,
    executionProjection,
    sessionProjection,
    createOptionalProductionChildExecutor,
    createCanonicalTurnRuntime,
    resolvedDependencies,
    startProductionAgentRuntime,
    lifecycleOrder,
    handoffClose,
    get registeredOptions() { return registeredOptions },
  }
}

describe("production Worker runtime composition", () => {
  it("passes canonical runtime inputs and registers enabled child and wait consumers before the run router", async () => {
    const flags: ProductionAgentFlags = {
      taskGraphPlanningEnabled: true,
      childExecutionEnabled: true,
      coordinationEnabled: true,
      consumeWaitOutcomes: true,
      canonicalAutomationEnabled: true,
      turnBoundaryCompactionEnabled: false,
    }
    const fixture = dependencies()
    const workerId = "worker_fixture"
    const onBootstrapReady = vi.fn(() => { fixture.lifecycleOrder.push("ready") })
    const startAgentRunWorker = vi.fn(() => { fixture.lifecycleOrder.push("router") })

    const started = await startProductionWorkerRuntime({
      pool: fixture.pool,
      workerId,
      productionFlags: flags,
      onBootstrapReady,
      startAgentRunWorker,
    }, fixture.resolvedDependencies)

    expect(fixture.createOptionalProductionChildExecutor).toHaveBeenCalledWith(expect.objectContaining({
      enabled: true, pool: fixture.pool, subagentManager: expect.any(Function),
    }))
    const childOptions = fixture.createOptionalProductionChildExecutor.mock.calls[0]?.[0]
    expect(childOptions?.subagentManager?.()).toBe(fixture.manager)
    expect(fixture.resolvedDependencies.createWorkerUsageAuthorizer).toHaveBeenCalledOnce()
    expect(fixture.resolvedDependencies.createCanonicalExecutionProjection).toHaveBeenCalledWith(fixture.pool)
    expect(fixture.resolvedDependencies.createCanonicalSessionProjection).toHaveBeenCalledWith(fixture.pool)
    expect(fixture.resolvedDependencies.createCanonicalTurnRuntime).toHaveBeenCalledWith(fixture.pool, {
      workerId,
      authorizeUsage: fixture.authorization,
      productionFlags: flags,
      executionProjection: fixture.executionProjection,
      sessionProjection: fixture.sessionProjection,
    })
    expect(fixture.registeredOptions).toEqual({
      subagents: { execute: fixture.childExecutor },
      waitResolver: {},
    })
    const startupOptions = fixture.startProductionAgentRuntime.mock.calls[0]?.[0]
    expect(startupOptions?.onBootstrapReady).toEqual(expect.any(Function))
    expect(startupOptions?.startAgentRunWorker).toBe(startAgentRunWorker)
    expect(started.runtime).toBe(fixture.runtime)
    expect(onBootstrapReady).toHaveBeenCalledWith(started)
    expect(startAgentRunWorker).toHaveBeenCalledOnce()
    expect(fixture.lifecycleOrder).toEqual(["handoff:start", "ready", "router"])
    await started.close()
    expect(fixture.lifecycleOrder).toEqual(["handoff:start", "ready", "router", "handoff:close", "bootstrap:close"])
  })

  it("passes the private owner build opt-in to bootstrap without changing canonical flags", async () => {
    const flags: ProductionAgentFlags = {
      taskGraphPlanningEnabled: false,
      childExecutionEnabled: false,
      coordinationEnabled: false,
      consumeWaitOutcomes: false,
      canonicalAutomationEnabled: false,
      turnBoundaryCompactionEnabled: false,
    }
    const fixture = dependencies()
    const rootTaskHistoryOwnerBuild = { nominationPool: { connect: vi.fn() } }
    await startProductionWorkerRuntime({
      pool: fixture.pool, workerId: "worker_owner_build_fixture", productionFlags: flags,
      startAgentRunWorker: vi.fn(), rootTaskHistoryOwnerBuild,
    }, fixture.resolvedDependencies)

    expect(fixture.registeredOptions).toEqual({ rootTaskHistoryOwnerBuild })
    expect(fixture.resolvedDependencies.createCanonicalTurnRuntime).toHaveBeenCalledWith(
      fixture.pool, expect.objectContaining({ productionFlags: flags }),
    )
    const runtimeOptions = fixture.createCanonicalTurnRuntime.mock.calls[0]?.[1]
    expect(runtimeOptions).not.toHaveProperty("privateTerminalHistoryMaintenance")
    expect(runtimeOptions).not.toHaveProperty("privateObjectiveHistoryBuildIntent")
  })

  it("composes the private native v3 producer, certified reader, and dispatcher as one selection", async () => {
    const flags: ProductionAgentFlags = {
      taskGraphPlanningEnabled: true,
      childExecutionEnabled: false,
      coordinationEnabled: false,
      consumeWaitOutcomes: false,
      canonicalAutomationEnabled: false,
      turnBoundaryCompactionEnabled: false,
      crossSessionRootTaskHistoryEnabled: true,
    }
    const fixture = dependencies()
    const nominationPool = { connect: vi.fn() }
    const rootTaskHistoryOwnerBuild = {
      nominationPool,
      mode: ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE,
    } as const
    const changedNominationPool = { connect: vi.fn() }
    fixture.createCanonicalTurnRuntime.mockImplementationOnce(async () => {
      Reflect.deleteProperty(rootTaskHistoryOwnerBuild, "mode")
      Reflect.set(rootTaskHistoryOwnerBuild, "nominationPool", changedNominationPool)
      return fixture.runtime
    })

    const started = await startProductionWorkerRuntime({
      pool: fixture.pool, workerId: "worker_owner_build_v3_fixture", productionFlags: flags,
      startAgentRunWorker: vi.fn(), rootTaskHistoryOwnerBuild,
    }, fixture.resolvedDependencies)

    expect(fixture.resolvedDependencies.createCanonicalTurnRuntime).toHaveBeenCalledWith(fixture.pool, {
      workerId: "worker_owner_build_v3_fixture",
      authorizeUsage: fixture.authorization,
      productionFlags: flags,
      executionProjection: fixture.executionProjection,
      sessionProjection: fixture.sessionProjection,
      privateTerminalHistoryMaintenance: "certified-explicit",
      privateObjectiveHistoryBuildIntent: "explicit-v3",
    })
    expect(fixture.registeredOptions).toEqual({ rootTaskHistoryOwnerBuild: {
      nominationPool, mode: ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE,
    } })
    expect(fixture.resolvedDependencies.startReviewedFillHandoffOutboxPublisher).toHaveBeenCalledOnce()
    expect(fixture.resolvedDependencies.startReviewedFillHandoffOutboxPublisher).toHaveBeenCalledWith(fixture.pool)
    await started.close()
    expect(fixture.lifecycleOrder).toEqual(["handoff:start", "handoff:close", "bootstrap:close"])
  })

  it.each([false, undefined])("rejects native v3 without cross-session history before runtime allocation (%s)", async enabled => {
    const fixture = dependencies()
    const flags: ProductionAgentFlags = {
      taskGraphPlanningEnabled: false,
      childExecutionEnabled: false,
      coordinationEnabled: false,
      consumeWaitOutcomes: false,
      canonicalAutomationEnabled: false,
      turnBoundaryCompactionEnabled: false,
      ...(enabled === undefined ? {} : { crossSessionRootTaskHistoryEnabled: enabled }),
    }
    const rootTaskHistoryOwnerBuild = {
      nominationPool: { connect: vi.fn() }, mode: ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE,
    } as const

    await expect(startProductionWorkerRuntime({
      pool: fixture.pool, workerId: "worker_owner_build_v3_disabled", productionFlags: flags,
      startAgentRunWorker: vi.fn(), rootTaskHistoryOwnerBuild,
    }, fixture.resolvedDependencies)).rejects.toThrow("root_task_history_owner_build_v3_requires_cross_session_history")

    expect(fixture.startProductionAgentRuntime).not.toHaveBeenCalled()
    expect(fixture.resolvedDependencies.createCanonicalTurnRuntime).not.toHaveBeenCalled()
    expect(fixture.resolvedDependencies.createWorkerUsageAuthorizer).not.toHaveBeenCalled()
    expect(fixture.createOptionalProductionChildExecutor).not.toHaveBeenCalled()
  })

  it.each([
    { name: "unknown mode", option: (_pool: pg.Pool): unknown => ({ nominationPool: { connect: vi.fn() }, mode: "native-v4" }) },
    { name: "missing nomination pool", option: (_pool: pg.Pool): unknown => ({ mode: ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE }) },
    { name: "extra v3 capability", option: (_pool: pg.Pool): unknown => ({ nominationPool: { connect: vi.fn() }, mode: ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE, userId: "untrusted" }) },
    { name: "shared tenant pool", option: (pool: pg.Pool): unknown => ({ nominationPool: pool, mode: ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE }) },
  ])("rejects $name before runtime allocation", async ({ option }) => {
    const fixture = dependencies()
    const flags: ProductionAgentFlags = {
      taskGraphPlanningEnabled: false,
      childExecutionEnabled: false,
      coordinationEnabled: false,
      consumeWaitOutcomes: false,
      canonicalAutomationEnabled: false,
      turnBoundaryCompactionEnabled: false,
      crossSessionRootTaskHistoryEnabled: true,
    }
    const rootTaskHistoryOwnerBuild = option(fixture.pool) as ProductionWorkerRuntimeInput["rootTaskHistoryOwnerBuild"]

    await expect(startProductionWorkerRuntime({
      pool: fixture.pool, workerId: "worker_owner_build_v3_invalid", productionFlags: flags,
      startAgentRunWorker: vi.fn(), rootTaskHistoryOwnerBuild,
    }, fixture.resolvedDependencies)).rejects.toThrow("owner_history_nomination_resource_invalid")

    expect(fixture.startProductionAgentRuntime).not.toHaveBeenCalled()
    expect(fixture.resolvedDependencies.createCanonicalTurnRuntime).not.toHaveBeenCalled()
    expect(fixture.createOptionalProductionChildExecutor).not.toHaveBeenCalled()
  })

  it("forwards the existing consumer-only owner build opt-in unchanged", async () => {
    const flags: ProductionAgentFlags = {
      taskGraphPlanningEnabled: false,
      childExecutionEnabled: false,
      coordinationEnabled: false,
      consumeWaitOutcomes: false,
      canonicalAutomationEnabled: false,
      turnBoundaryCompactionEnabled: false,
    }
    const fixture = dependencies()
    await startProductionWorkerRuntime({
      pool: fixture.pool, workerId: "worker_owner_build_consumer_fixture", productionFlags: flags,
      startAgentRunWorker: vi.fn(), rootTaskHistoryOwnerBuild: true,
    }, fixture.resolvedDependencies)
    expect(fixture.registeredOptions).toEqual({ rootTaskHistoryOwnerBuild: true })
    const runtimeOptions = fixture.createCanonicalTurnRuntime.mock.calls[0]?.[1]
    expect(runtimeOptions).not.toHaveProperty("privateTerminalHistoryMaintenance")
    expect(runtimeOptions).not.toHaveProperty("privateObjectiveHistoryBuildIntent")
  })

  it("omits disabled child and wait consumers while preserving the resolved flags", async () => {
    const flags: ProductionAgentFlags = {
      taskGraphPlanningEnabled: false,
      childExecutionEnabled: false,
      coordinationEnabled: false,
      consumeWaitOutcomes: false,
      canonicalAutomationEnabled: false,
      turnBoundaryCompactionEnabled: false,
    }
    const fixture = dependencies()

    await startProductionWorkerRuntime({
      pool: fixture.pool,
      workerId: "worker_disabled_fixture",
      productionFlags: flags,
      startAgentRunWorker: vi.fn(),
    }, fixture.resolvedDependencies)

    expect(fixture.registeredOptions).toEqual({})
    expect(fixture.resolvedDependencies.startReviewedFillHandoffOutboxPublisher).toHaveBeenCalledOnce()
    expect(fixture.resolvedDependencies.createCanonicalTurnRuntime).toHaveBeenCalledWith(
      fixture.pool,
      expect.objectContaining({ productionFlags: flags }),
    )
  })
  it("joins the publisher before closing bootstrap and closes once for concurrent callers", async () => {
    const fixture = dependencies()
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    fixture.handoffClose.mockImplementation(async () => { fixture.lifecycleOrder.push("handoff:close"); await pending })
    const flags: ProductionAgentFlags = { taskGraphPlanningEnabled: false, childExecutionEnabled: false,
      coordinationEnabled: false, consumeWaitOutcomes: false, canonicalAutomationEnabled: false, turnBoundaryCompactionEnabled: false }
    const started = await startProductionWorkerRuntime({ pool: fixture.pool, workerId: "worker", productionFlags: flags,
      startAgentRunWorker: vi.fn() }, fixture.resolvedDependencies)
    const first = started.close(), second = started.close()
    expect(first).toBe(second)
    await Promise.resolve()
    expect(fixture.lifecycleOrder).toEqual(["handoff:start", "handoff:close"])
    release()
    await Promise.all([first, second])
    expect(fixture.lifecycleOrder).toEqual(["handoff:start", "handoff:close", "bootstrap:close"])
    expect(fixture.handoffClose).toHaveBeenCalledOnce()
  })

  it("closes bootstrap even when publisher close fails", async () => {
    const fixture = dependencies(), failure = new Error("publisher close failure")
    fixture.handoffClose.mockImplementation(async () => { fixture.lifecycleOrder.push("handoff:close"); throw failure })
    const flags: ProductionAgentFlags = { taskGraphPlanningEnabled: false, childExecutionEnabled: false,
      coordinationEnabled: false, consumeWaitOutcomes: false, canonicalAutomationEnabled: false, turnBoundaryCompactionEnabled: false }
    const started = await startProductionWorkerRuntime({ pool: fixture.pool, workerId: "worker", productionFlags: flags,
      startAgentRunWorker: vi.fn() }, fixture.resolvedDependencies)
    await expect(started.close()).rejects.toBe(failure)
    await expect(started.close()).rejects.toBe(failure)
    expect(fixture.lifecycleOrder).toEqual(["handoff:start", "handoff:close", "bootstrap:close"])
    expect(fixture.handoffClose).toHaveBeenCalledOnce()
  })

  it.each(["ready", "router"] as const)("closes started resources if %s fails", async stage => {
    const fixture = dependencies(), failure = new Error("startup failure")
    const flags: ProductionAgentFlags = { taskGraphPlanningEnabled: false, childExecutionEnabled: false,
      coordinationEnabled: false, consumeWaitOutcomes: false, canonicalAutomationEnabled: false, turnBoundaryCompactionEnabled: false }
    await expect(startProductionWorkerRuntime({ pool: fixture.pool, workerId: "worker", productionFlags: flags,
      onBootstrapReady: () => { if (stage === "ready") throw failure },
      startAgentRunWorker: () => { if (stage === "router") throw failure },
    }, fixture.resolvedDependencies)).rejects.toBe(failure)
    expect(fixture.lifecycleOrder).toEqual(["handoff:start", "handoff:close", "bootstrap:close"])
    expect(fixture.handoffClose).toHaveBeenCalledOnce()
  })

})
