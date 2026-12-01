import type pg from "pg"
import { describe, expect, it, vi } from "vitest"

import type { CanonicalTurnRuntime, ProductionWorkerBootstrap } from "./production-bootstrap.js"
import type { CanonicalTurnRuntimeOptions } from "../runtime/canonical-turn-runtime.js"
import type { ProductionAgentFlags } from "../runtime/production-agent-flags.js"
import {
  startProductionWorkerRuntime,
  type ProductionWorkerRuntimeDependencies,
} from "./production-worker-runtime.js"

function dependencies() {
  const pool = {} as pg.Pool
  const childExecutor = vi.fn()
  const manager = { spawnFromLease: vi.fn() }
  const runtime = { manager } as unknown as CanonicalTurnRuntime
  const bootstrapClose = vi.fn(async () => undefined)
  const bootstrap = { runtime, close: bootstrapClose } as unknown as ProductionWorkerBootstrap
  const publisherClose = vi.fn(async () => undefined)
  const startPublisher = vi.fn((_pool: pg.Pool) => ({ close: publisherClose }))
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
    startReviewedFillHandoffOutboxPublisher: startPublisher,
  }

  return {
    pool,
    manager,
    runtime,
    childExecutor,
    bootstrap,
    bootstrapClose,
    publisherClose,
    startPublisher,
    authorization,
    executionProjection,
    sessionProjection,
    createOptionalProductionChildExecutor,
    resolvedDependencies,
    startProductionAgentRuntime,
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
    const onBootstrapReady = vi.fn()
    const startAgentRunWorker = vi.fn()

    const handle = await startProductionWorkerRuntime({
      pool: fixture.pool,
      workerId,
      productionFlags: flags,
      onBootstrapReady,
      startAgentRunWorker,
    }, fixture.resolvedDependencies)
    expect(handle.runtime).toBe(fixture.runtime)
    expect(onBootstrapReady).toHaveBeenCalledExactlyOnceWith(handle)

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
    expect(startupOptions?.startAgentRunWorker).toBe(startAgentRunWorker)
    expect(fixture.startPublisher).toHaveBeenCalledExactlyOnceWith(fixture.pool)
    expect(startAgentRunWorker).toHaveBeenCalledOnce()
    expect(fixture.startPublisher.mock.invocationCallOrder[0]).toBeLessThan(onBootstrapReady.mock.invocationCallOrder[0]!)
    expect(onBootstrapReady.mock.invocationCallOrder[0]).toBeLessThan(startAgentRunWorker.mock.invocationCallOrder[0]!)
    const closed = handle.close()
    expect(handle.close()).toBe(closed)
    await closed
    expect(fixture.publisherClose).toHaveBeenCalledOnce()
    expect(fixture.bootstrapClose).toHaveBeenCalledOnce()
    expect(fixture.publisherClose.mock.invocationCallOrder[0]).toBeLessThan(fixture.bootstrapClose.mock.invocationCallOrder[0]!)
  })

  it("closes the publisher ahead of the bootstrap when run-router startup fails after transfer", async () => {
    const flags: ProductionAgentFlags = {
      taskGraphPlanningEnabled: true,
      childExecutionEnabled: true,
      coordinationEnabled: true,
      consumeWaitOutcomes: true,
      canonicalAutomationEnabled: true,
      turnBoundaryCompactionEnabled: false,
    }
    const fixture = dependencies()
    const failure = new Error("Run router startup failed")
    fixture.publisherClose.mockRejectedValueOnce(new Error("Publisher close failed"))
    const onBootstrapReady = vi.fn<(handle: ProductionWorkerBootstrap) => void>()
    await expect(startProductionWorkerRuntime({
      pool: fixture.pool,
      workerId: "worker_failed_fixture",
      productionFlags: flags,
      onBootstrapReady,
      startAgentRunWorker: () => { throw failure },
    }, fixture.resolvedDependencies)).rejects.toBe(failure)
    const handle = onBootstrapReady.mock.calls[0]?.[0]
    await expect(handle?.close()).rejects.toThrow("Publisher close failed")
    expect(fixture.startPublisher).toHaveBeenCalledOnce()
    expect(fixture.publisherClose).toHaveBeenCalledOnce()
    expect(fixture.bootstrapClose).toHaveBeenCalledOnce()
    expect(fixture.publisherClose.mock.invocationCallOrder[0]).toBeLessThan(fixture.bootstrapClose.mock.invocationCallOrder[0]!)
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

    const handle = await startProductionWorkerRuntime({
      pool: fixture.pool,
      workerId: "worker_disabled_fixture",
      productionFlags: flags,
      startAgentRunWorker: vi.fn(),
    }, fixture.resolvedDependencies)

    await handle.close()
    expect(fixture.registeredOptions).toEqual({})
    expect(fixture.resolvedDependencies.createCanonicalTurnRuntime).toHaveBeenCalledWith(
      fixture.pool,
      expect.objectContaining({ productionFlags: flags }),
    )
  })
})
