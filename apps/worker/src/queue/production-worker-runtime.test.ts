import type pg from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { CanonicalTurnRuntime } from "./production-bootstrap.js"
import type { CanonicalTurnRuntimeOptions } from "../runtime/canonical-turn-runtime.js"
import type { ProductionAgentFlags } from "../runtime/production-agent-flags.js"
import {
  startProductionWorkerRuntime,
  type ProductionWorkerRuntimeDependencies,
} from "./production-worker-runtime.js"

const waitCreateConfig = vi.hoisted(() => ({ resolve: vi.fn(), createPool: vi.fn(), assertPools: vi.fn() }))
vi.mock("../runtime/subagents/durable-wait-create-config.js", () => ({
  resolveDurableWaitCreateConfig: waitCreateConfig.resolve,
  createDurableWaitCreatePool: waitCreateConfig.createPool,
  assertDurableWaitCreatePools: waitCreateConfig.assertPools,
}))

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
    createCanonicalTurnRuntime: vi.fn(async () => runtime),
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
    resolvedDependencies,
    startProductionAgentRuntime,
    lifecycleOrder,
    handoffClose,
    get registeredOptions() { return registeredOptions },
  }
}

describe("production Worker runtime composition", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    waitCreateConfig.resolve.mockReturnValue(undefined)
    waitCreateConfig.assertPools.mockImplementation(async () => undefined)
  })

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

  it("keeps the capability pool out of ordinary startup when config is absent", async () => {
    const fixture = dependencies()
    const started = await startProductionWorkerRuntime({ pool: fixture.pool, workerId: "worker", productionFlags: {
      taskGraphPlanningEnabled: false, childExecutionEnabled: false, coordinationEnabled: false, consumeWaitOutcomes: false,
      canonicalAutomationEnabled: false, turnBoundaryCompactionEnabled: false,
    }, startAgentRunWorker: vi.fn() }, fixture.resolvedDependencies)
    expect(waitCreateConfig.createPool).not.toHaveBeenCalled()
    expect(vi.mocked(fixture.resolvedDependencies.createCanonicalTurnRuntime).mock.calls[0]?.[1]).not.toHaveProperty("durableWaitCreateCapability")
    await started.close()
  })

  it("validates and passes only the dedicated capability pool, then closes it after bootstrap", async () => {
    const fixture = dependencies(), key = new Uint8Array(32).fill(7)
    const capabilityPool = { connect: vi.fn(), end: vi.fn(async () => { fixture.lifecycleOrder.push("wait-capability:close") }) } as unknown as pg.Pool
    waitCreateConfig.resolve.mockReturnValue({ databaseUrl: "postgresql://test:test@localhost/test", key })
    waitCreateConfig.createPool.mockReturnValue(capabilityPool)
    const started = await startProductionWorkerRuntime({ pool: fixture.pool, workerId: "worker", productionFlags: {
      taskGraphPlanningEnabled: false, childExecutionEnabled: false, coordinationEnabled: false, consumeWaitOutcomes: false,
      canonicalAutomationEnabled: false, turnBoundaryCompactionEnabled: false,
    }, startAgentRunWorker: vi.fn() }, fixture.resolvedDependencies)
    expect(waitCreateConfig.assertPools).toHaveBeenCalledWith({ workerPool: fixture.pool, capabilityPool })
    expect(vi.mocked(fixture.resolvedDependencies.createCanonicalTurnRuntime).mock.calls[0]?.[1]).toHaveProperty("durableWaitCreateCapability", { pool: capabilityPool, key })
    await started.close()
    expect(fixture.lifecycleOrder.slice(-3)).toEqual(["handoff:close", "bootstrap:close", "wait-capability:close"])
    expect(capabilityPool.end).toHaveBeenCalledOnce()
    expect([...key].every(byte => byte === 0)).toBe(true)
  })

  it("fails startup and closes the capability pool when role/database identity cannot be proved", async () => {
    const fixture = dependencies(), key = new Uint8Array(32).fill(9)
    const capabilityPool = { connect: vi.fn(), end: vi.fn(async () => undefined) } as unknown as pg.Pool
    waitCreateConfig.resolve.mockReturnValue({ databaseUrl: "postgresql://test:test@localhost/test", key })
    waitCreateConfig.createPool.mockReturnValue(capabilityPool)
    waitCreateConfig.assertPools.mockRejectedValue(new Error("fixed identity failure"))
    await expect(startProductionWorkerRuntime({ pool: fixture.pool, workerId: "worker", productionFlags: {
      taskGraphPlanningEnabled: false, childExecutionEnabled: false, coordinationEnabled: false, consumeWaitOutcomes: false,
      canonicalAutomationEnabled: false, turnBoundaryCompactionEnabled: false,
    }, startAgentRunWorker: vi.fn() }, fixture.resolvedDependencies)).rejects.toThrow("fixed identity failure")
    expect(fixture.startProductionAgentRuntime).not.toHaveBeenCalled()
    expect(capabilityPool.end).toHaveBeenCalledOnce()
    expect([...key].every(byte => byte === 0)).toBe(true)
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
