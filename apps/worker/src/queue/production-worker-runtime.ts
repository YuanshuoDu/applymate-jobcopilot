import type pg from "pg"

import type { CanonicalTurnRuntimeOptions } from "../runtime/canonical-turn-runtime.js"
import type { ProductionAgentFlags } from "../runtime/production-agent-flags.js"
import type { RootTaskHistoryEligibleOwnerBuildDispatcherOptions } from "./root-task-history-eligible-owner-build-dispatcher.js"
import type { ProductionChildRuntimeOptions } from "../runtime/subagents/production-child-runtime.js"
import { createPostBootstrapStartupFence } from "./post-bootstrap-startup.js"
import { startReviewedFillHandoffOutboxPublisher } from "./reviewed-fill-handoff-outbox.js"
import type { SubagentExecutor } from "./subagent-queue.js"
import type {
  ProductionAgentRuntimeStartupOptions,
  ProductionWorkerBootstrap,
} from "./production-bootstrap.js"

export type ProductionWorkerRuntimeDependencies = {
  readonly createOptionalProductionChildExecutor: (
    options: ProductionChildRuntimeOptions & { readonly enabled?: boolean },
  ) => SubagentExecutor | undefined
  readonly createCanonicalTurnRuntime: (
    pool: pg.Pool,
    options: CanonicalTurnRuntimeOptions,
  ) => ReturnType<typeof import("../runtime/canonical-turn-runtime.js").createCanonicalTurnRuntime>
  readonly createWorkerUsageAuthorizer: () => NonNullable<CanonicalTurnRuntimeOptions["authorizeUsage"]>
  readonly createCanonicalExecutionProjection: (
    pool: pg.Pool,
  ) => NonNullable<CanonicalTurnRuntimeOptions["executionProjection"]>
  readonly createCanonicalSessionProjection: (
    pool: pg.Pool,
  ) => NonNullable<CanonicalTurnRuntimeOptions["sessionProjection"]>
  readonly startProductionAgentRuntime: (
    options: ProductionAgentRuntimeStartupOptions,
  ) => Promise<ProductionWorkerBootstrap>
  readonly startReviewedFillHandoffOutboxPublisher?: typeof startReviewedFillHandoffOutboxPublisher
}

export type ProductionWorkerRuntimeInput = {
  readonly pool: pg.Pool
  readonly workerId: string
  readonly productionFlags: ProductionAgentFlags
  readonly rootTaskHistoryOwnerBuild?: true | RootTaskHistoryEligibleOwnerBuildDispatcherOptions
  readonly onBootstrapReady?: ProductionAgentRuntimeStartupOptions["onBootstrapReady"]
  readonly startAgentRunWorker: ProductionAgentRuntimeStartupOptions["startAgentRunWorker"]
}

type RootTaskHistoryOwnerBuildSelection = Readonly<{
  bootstrapOption: ProductionWorkerRuntimeInput["rootTaskHistoryOwnerBuild"]
  nativeExplicitHistoryBuild: boolean
}>

async function captureRootTaskHistoryOwnerBuild(input: ProductionWorkerRuntimeInput): Promise<RootTaskHistoryOwnerBuildSelection> {
  const option = input.rootTaskHistoryOwnerBuild
  if (option === undefined || option === true) return { bootstrapOption: option, nativeExplicitHistoryBuild: false }
  let prototype: object | null
  try { prototype = Object.getPrototypeOf(option) } catch { throw new TypeError("owner_history_nomination_resource_invalid") }
  if (prototype !== Object.prototype && prototype !== null) throw new TypeError("owner_history_nomination_resource_invalid")
  const keys = Reflect.ownKeys(option)
  const mode = Object.getOwnPropertyDescriptor(option, "mode")
  const expectedKeys = mode ? ["nominationPool", "mode"] : ["nominationPool"]
  if (keys.length !== expectedKeys.length || keys.some(key => typeof key !== "string" || !expectedKeys.includes(key))) {
    throw new TypeError("owner_history_nomination_resource_invalid")
  }
  const nominationPool = Object.getOwnPropertyDescriptor(option, "nominationPool")
  if (!nominationPool?.enumerable || !Object.hasOwn(nominationPool, "value")) {
    throw new TypeError("owner_history_nomination_resource_invalid")
  }
  const candidate = nominationPool.value
  if (!candidate || typeof candidate !== "object" || typeof (candidate as { connect?: unknown }).connect !== "function"
    || candidate === input.pool) throw new TypeError("owner_history_nomination_resource_invalid")
  if (!mode) return { bootstrapOption: Object.freeze({ nominationPool: candidate }) as RootTaskHistoryEligibleOwnerBuildDispatcherOptions,
    nativeExplicitHistoryBuild: false }
  const { ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE } = await import("./root-task-history-eligible-owner-build-job.js")
  if (!mode.enumerable || !Object.hasOwn(mode, "value") || mode.value !== ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE) {
    throw new TypeError("owner_history_nomination_resource_invalid")
  }
  if (input.productionFlags.crossSessionRootTaskHistoryEnabled !== true) {
    throw new TypeError("root_task_history_owner_build_v3_requires_cross_session_history")
  }
  return { bootstrapOption: Object.freeze({ nominationPool: candidate, mode: ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE }),
    nativeExplicitHistoryBuild: true }
}

/** Assemble the production runtime and bootstrap registrations shared by Worker startup and its composition fixtures. */
export async function startProductionWorkerRuntime(
  input: ProductionWorkerRuntimeInput,
  dependencies: ProductionWorkerRuntimeDependencies,
): Promise<ProductionWorkerBootstrap> {
  const { pool, productionFlags } = input
  const ownerBuild = await captureRootTaskHistoryOwnerBuild(input)
  const nativeExplicitHistoryBuild = ownerBuild.nativeExplicitHistoryBuild
  const waitResolver = productionFlags.consumeWaitOutcomes ? {} : undefined
  let childExecutor: SubagentExecutor | undefined

  const startPublisher = dependencies.startReviewedFillHandoffOutboxPublisher ?? startReviewedFillHandoffOutboxPublisher
  let started: ProductionWorkerBootstrap | undefined
  let managed: ProductionWorkerBootstrap | undefined
  const attachPublisher = (bootstrap: ProductionWorkerBootstrap): ProductionWorkerBootstrap => {
    if (managed) return managed
    const publisher = startPublisher(pool)
    const close = createPostBootstrapStartupFence(() => [() => publisher.close(), () => bootstrap.close()])
    managed = { ...bootstrap, close: close.close }
    input.onBootstrapReady?.(managed)
    return managed
  }

  try {
    started = await dependencies.startProductionAgentRuntime({
      pool,
      createRuntime: async () => {
        const runtime = await dependencies.createCanonicalTurnRuntime(pool, {
          workerId: input.workerId,
          authorizeUsage: dependencies.createWorkerUsageAuthorizer(),
          productionFlags,
          executionProjection: dependencies.createCanonicalExecutionProjection(pool),
          sessionProjection: dependencies.createCanonicalSessionProjection(pool),
          ...(nativeExplicitHistoryBuild ? {
            privateTerminalHistoryMaintenance: "certified-explicit",
            privateObjectiveHistoryBuildIntent: "explicit-v3",
          } : {}),
        })
        childExecutor = dependencies.createOptionalProductionChildExecutor({
          enabled: productionFlags.childExecutionEnabled,
          pool,
          subagentManager: () => runtime.manager,
        })
        return runtime
      },
      bootstrapOptions: () => ({
        ...(childExecutor ? { subagents: { execute: childExecutor } } : {}),
        ...(waitResolver ? { waitResolver } : {}),
        ...(ownerBuild.bootstrapOption !== undefined ? { rootTaskHistoryOwnerBuild: ownerBuild.bootstrapOption } : {}),
      }),
      onBootstrapReady: ready => { attachPublisher(ready) },
      startAgentRunWorker: input.startAgentRunWorker,
    })
    return managed ?? attachPublisher(started)
  } catch (error: unknown) {
    await (managed ?? started)?.close().catch(() => undefined)
    throw error
  }
}
