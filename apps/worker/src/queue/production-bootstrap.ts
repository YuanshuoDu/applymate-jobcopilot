import type pg from "pg"

import type { AgentTreeManager } from "../runtime/subagents/manager.js"
import type {
  createSubagentQueue,
  startSubagentRecoveryScanner,
  SubagentExecutor,
  SubagentQueueLike,
} from "./subagent-queue.js"
import type {
  createTurnQueue,
  TurnExecutor,
} from "../runtime/turns/turn-queue.js"
import type { startTurnRecoveryScanner, TurnDispatchQueue } from "../runtime/turns/recovery-scanner.js"
import type { RootAbortControllerRegistry } from "../runtime/interrupt/registry.js"
import type { TerminalLocatorOptIn } from "../runtime/turns/turn-engine-terminal-history.js"
import type { RootTaskHistoryEligibleOwnerBuildDispatcherOptions } from "./root-task-history-eligible-owner-build-dispatcher.js"
import { TurnShutdownController } from "../runtime/turns/shutdown.js"
import { createPgDurableWaitPort } from "../runtime/subagents/durable-wait-store.js"
import { startDurableWaitResolver, type DurableWaitResolverOptions } from "../runtime/subagents/durable-wait-resolver.js"
import { createRootBudgetWaitHandoff } from "../runtime/subagents/root-budget-wait-handoff.js"
import { postgresRootBudgetWaitScanCapability, startRootBudgetWaitResolver } from "../runtime/subagents/root-budget-wait-resolver-scheduler.js"
import { rootChildSharedStepBudgetEnabled } from "../runtime/turns/turn-engine-root-step-reservations.js"

type LeasePool = Pick<pg.Pool, "connect">

/** Runtime resources owned by the Worker process for canonical execution. */
export interface CanonicalTurnRuntime {
  readonly execute: TurnExecutor
  readonly manager: AgentTreeManager
  /** Server-owned gates used to reject partial child-agent production wiring. */
  readonly childExecutionEnabled: boolean
  readonly coordinationEnabled: boolean
  /** Private native-store capability passed to terminal queue release only. */
  readonly terminalLocatorOptions?: Extract<TerminalLocatorOptIn, { readonly maintainEligibleDirectory: true }>
  close(): Promise<void>
}

type TurnConsumer = ReturnType<typeof createTurnQueue>
type TurnConsumerFactory = (options: Parameters<typeof createTurnQueue>[0]) => TurnConsumer
type TurnRecovery = ReturnType<typeof startTurnRecoveryScanner>
type TurnRecoveryFactory = (pool: LeasePool, queue: TurnDispatchQueue, ownerId?: string, intervalMs?: number) => TurnRecovery
type WaitResolver = ReturnType<typeof startDurableWaitResolver>
type WaitResolverFactory = (pool: LeasePool, options: DurableWaitResolverOptions) => WaitResolver
type SubagentConsumer = ReturnType<typeof createSubagentQueue>
type SubagentConsumerFactory = (options: Parameters<typeof createSubagentQueue>[0]) => SubagentConsumer
type SubagentRecovery = ReturnType<typeof startSubagentRecoveryScanner>
type SubagentRecoveryFactory = (pool: LeasePool, queue: SubagentQueueLike, manager: AgentTreeManager, intervalMs?: number) => SubagentRecovery

export interface ProductionBootstrapOptions {
  readonly pool: LeasePool
  readonly runtime: CanonicalTurnRuntime
  readonly ownerId?: string
  readonly turnRecoveryIntervalMs?: number
  readonly interrupts?: RootAbortControllerRegistry
  readonly turnQueueFactory?: TurnConsumerFactory
  readonly approvedFillTerminalAdmission?: Parameters<typeof createTurnQueue>[0]["approvedFillTerminalAdmission"]
  readonly turnRecoveryFactory?: TurnRecoveryFactory
  readonly waitResolverFactory?: WaitResolverFactory
  /** Optional dependency wait reconciliation; startup keeps this disabled by default. */
  readonly waitResolver?: DurableWaitResolverOptions
  readonly rootBudgetWaitResolverFactory?: typeof startRootBudgetWaitResolver
  /** Trusted process opt-in for the private owner-history queue. */
  readonly rootTaskHistoryOwnerBuild?: true | RootTaskHistoryEligibleOwnerBuildDispatcherOptions
  /** Child execution is intentionally opt-in until its production executor is bound. */
  readonly subagents?: {
    readonly execute: SubagentExecutor; readonly intervalMs?: number
    readonly queueFactory?: SubagentConsumerFactory; readonly recoveryFactory?: SubagentRecoveryFactory
    readonly queue?: SubagentQueueLike
  }
}

export interface ProductionWorkerBootstrap {
  readonly runtime: CanonicalTurnRuntime
  readonly turns: TurnConsumer
  readonly turnRecovery: TurnRecovery
  readonly waitResolver?: WaitResolver
  readonly subagents?: { readonly queue: SubagentConsumer; readonly recovery: SubagentRecovery }
  close(): Promise<void>
}

export interface ProductionAgentRuntimeStartupOptions {
  readonly pool: LeasePool
  readonly createRuntime: () => Promise<CanonicalTurnRuntime>
  readonly bootstrapOptions?: Omit<ProductionBootstrapOptions, "pool" | "runtime"> | ((runtime: CanonicalTurnRuntime) => Omit<ProductionBootstrapOptions, "pool" | "runtime">)
  /** Synchronously transfers cleanup ownership to the Worker's startup fence. */
  readonly onBootstrapReady?: (bootstrap: ProductionWorkerBootstrap) => void
  readonly startAgentRunWorker: () => void
}

/** Keep canonical bootstrap registration ahead of the production run router. */
export async function startProductionAgentRuntime(
  options: ProductionAgentRuntimeStartupOptions,
): Promise<ProductionWorkerBootstrap> {
  const runtime = await options.createRuntime()
  let bootstrap: ProductionWorkerBootstrap | undefined
  let cleanupTransferred = false
  try {
    const extra = typeof options.bootstrapOptions === "function"
      ? options.bootstrapOptions(runtime)
      : options.bootstrapOptions
    bootstrap = await createProductionWorkerBootstrap({ pool: options.pool, runtime, ...extra })
    options.onBootstrapReady?.(bootstrap)
    cleanupTransferred = options.onBootstrapReady !== undefined
    options.startAgentRunWorker()
    return bootstrap
  } catch (error: unknown) {
    if (bootstrap && !cleanupTransferred) await bootstrap.close().catch(() => undefined)
    throw error
  }
}

function assertCanonicalWiring(options: ProductionBootstrapOptions): void {
  if (options.runtime.childExecutionEnabled && !options.subagents) {
    throw new Error("canonical_child_execution_unconfigured")
  }
  if (options.runtime.coordinationEnabled && !options.waitResolver) {
    throw new Error("canonical_wait_resolver_unconfigured")
  }
}

/**
 * Assemble the same canonical consumers used by Worker startup. The runtime
 * factory is kept outside this module so tests can inject a deterministic
 * model/tool runtime without importing provider credentials.
 */
export async function createProductionWorkerBootstrap(
  options: ProductionBootstrapOptions,
): Promise<ProductionWorkerBootstrap> {
  let turnFactory = options.turnQueueFactory
  let recoveryFactory = options.turnRecoveryFactory
  let turns: TurnConsumer | null = null
  let turnRecovery: TurnRecovery | null = null
  let turnShutdown: TurnShutdownController | null = null
  let waitResolver: WaitResolver | null = null
  let rootBudgetWaitResolver: ReturnType<typeof startRootBudgetWaitResolver> | null = null
  let subagentConsumer: SubagentConsumer | null = null
  let subagentRecovery: SubagentRecovery | null = null
  let ownerHistoryBuild: { close(): Promise<void> } | undefined
  const closeOwned = async (reason: "worker_close" | "bootstrap_failure") => {
    const failures: Array<{ reason: unknown } | undefined> = []
    const close = async (index: number, operation?: () => Promise<void>): Promise<void> => {
      try { await operation?.() } catch (error: unknown) { failures[index] = { reason: error } }
    }
    const ownerHistoryClose = close(0, ownerHistoryBuild ? () => ownerHistoryBuild!.close() : undefined)
    await close(1, subagentConsumer ? async () => { await subagentConsumer!.worker.pause?.(true) } : undefined)
    await close(2, subagentRecovery ? () => subagentRecovery!.close() : undefined)
    await close(3, waitResolver ? () => waitResolver!.close() : undefined)
    await close(4, rootBudgetWaitResolver ? () => rootBudgetWaitResolver!.close() : undefined)
    const turnClose = close(5, turnShutdown ? () => turnShutdown!.shutdown(reason) : undefined)
    await Promise.all([ownerHistoryClose, turnClose])
    await close(6, turns ? () => options.runtime.manager.shutdown() : undefined)
    await close(7, subagentConsumer ? () => subagentConsumer!.close() : undefined)
    await close(8, () => options.runtime.close())
    const firstFailure = failures.find(failure => failure !== undefined)
    if (firstFailure) throw firstFailure.reason
  }
  try {
    assertCanonicalWiring(options)
    if (rootChildSharedStepBudgetEnabled()) {
      rootBudgetWaitResolver = (options.rootBudgetWaitResolverFactory ?? startRootBudgetWaitResolver)(options.pool, {
        enabled: true, capability: postgresRootBudgetWaitScanCapability,
        onReport: value => { if (value.errorCode && value.errorCode !== "root_budget_wait_scan_busy") console.warn("[root-budget-wait-resolver]", {
          status: value.status, errorCode: value.errorCode, scanned: value.scanned, resolved: value.resolved,
          dispatched: value.dispatched, failed: value.failed,
        }) },
      })
      if ((await rootBudgetWaitResolver.runNow()).status === "unavailable") {
        throw new Error("canonical_root_budget_wait_resolver_unavailable")
      }
    }
    if (!turnFactory) turnFactory = (await import("../runtime/turns/turn-queue.js")).createTurnQueue
    if (!recoveryFactory) recoveryFactory = (await import("../runtime/turns/recovery-scanner.js")).startTurnRecoveryScanner
    // Keep construction inside the cleanup boundary. Queue constructors can
    // allocate a BullMQ worker before throwing (for example on bad Redis
    // configuration), and the canonical runtime still owns its resources.
    turns = turnFactory({
      pool: options.pool,
      execute: options.runtime.execute,
      interrupts: options.interrupts,
      ...(options.approvedFillTerminalAdmission ? { approvedFillTerminalAdmission: options.approvedFillTerminalAdmission } : {}),
      terminalLocatorOptions: options.runtime.terminalLocatorOptions,
      waitHandoff: async input => {
        await createPgDurableWaitPort(options.pool).suspendAndRelease(input)
      },
      rootBudgetWaitHandoff: createRootBudgetWaitHandoff(options.pool),
    })
    // Build the shutdown fence before starting recovery. If scanner startup
    // fails, active turns still need to be aborted and released for restart.
    turnShutdown = new TurnShutdownController({
      pool: options.pool,
      active: turns.active,
      stopIntake: async () => { await turns?.worker.pause?.(true) },
      closeQueue: () => turns!.close(),
      closeScanner: async () => { await turnRecovery?.close() },
    })
    turnRecovery = recoveryFactory(options.pool, turns.queue, options.ownerId, options.turnRecoveryIntervalMs)
    if (options.waitResolver) {
      const resolverFactory = options.waitResolverFactory ?? startDurableWaitResolver
      waitResolver = resolverFactory(options.pool, options.waitResolver)
    }

    if (options.subagents) {
      const subagentModule = options.subagents.queueFactory && options.subagents.recoveryFactory
        ? null
        : await import("./subagent-queue.js")
      const subagentFactory = options.subagents.queueFactory ?? subagentModule!.createSubagentQueue
      const childQueue = subagentFactory({
        manager: options.runtime.manager,
        execute: options.subagents.execute,
        queue: options.subagents.queue,
      })
      subagentConsumer = childQueue
      const childRecoveryFactory = options.subagents.recoveryFactory ?? subagentModule!.startSubagentRecoveryScanner
      subagentRecovery = childRecoveryFactory(
        options.pool,
        childQueue.queue,
        options.runtime.manager,
        options.subagents.intervalMs,
      )
    }

    if (options.rootTaskHistoryOwnerBuild !== undefined) {
      const { startRootTaskHistoryEligibleOwnerBuild } = await import("./root-task-history-eligible-owner-build-dispatcher.js")
      ownerHistoryBuild = await startRootTaskHistoryEligibleOwnerBuild(options.pool, options.rootTaskHistoryOwnerBuild)
    }

    let closing: Promise<void> | undefined
    let closed = false
    return {
      runtime: options.runtime,
      turns,
      turnRecovery,
      ...(waitResolver ? { waitResolver } : {}),
      ...(subagentConsumer && subagentRecovery ? { subagents: { queue: subagentConsumer, recovery: subagentRecovery } } : {}),
      close() {
        if (closed) return Promise.resolve()
        return closing ??= closeOwned("worker_close").finally(() => { closed = true })
      },
    }
  } catch (error: unknown) {
    await closeOwned("bootstrap_failure").catch(() => undefined)
    throw error
  }
}
