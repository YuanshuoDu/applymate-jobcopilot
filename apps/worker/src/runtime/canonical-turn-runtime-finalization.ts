import type { CanonicalExecutionProjection } from "./canonical-execution-projection.js"
import type { CanonicalSessionProjection } from "./canonical-session-projection.js"
import { terminalInteractiveDiscoveryShortlist, type InteractiveDiscoveryShortlistProjection } from "./interactive-discovery-contract.js"
import type { RootTaskStore } from "./subagents/root-task-store.js"
import type { TurnLease } from "./turns/lease.js"
import type { TurnEngine } from "./turns/turn-engine.js"
import type { TurnExecutionResult } from "./turns/turn-queue.js"
import { canonicalTurnExecutionResult } from "./canonical-turn-runtime-result.js"

export async function runAndFinalizeCanonicalTurn(input: {
  engine: Pick<TurnEngine, "run">
  rootTasks: Pick<RootTaskStore, "finish">
  executionProjection: Pick<CanonicalExecutionProjection, "finish">
  sessionProjection: Pick<CanonicalSessionProjection, "finish">
  lease: TurnLease
  rootTaskId: string
  atomicNoProgressCommitted: () => boolean
  ordinaryObjectiveContextBinding: boolean
  webOwnsExecution: () => boolean
  now: () => Date
  discovery: {
    enabled: boolean
    accepted?: InteractiveDiscoveryShortlistProjection
    failureCode: "discovery_runtime_unavailable" | "discovery_runtime_failed"
  }
}) {
  const result = await input.engine.run()
  const discoveryShortlist = input.discovery.enabled
    ? terminalInteractiveDiscoveryShortlist(result.status, input.discovery.accepted, input.discovery.failureCode)
    : undefined
  if (!input.atomicNoProgressCommitted() && !(input.ordinaryObjectiveContextBinding && result.errorCode === "provider_result_unknown")) {
    await input.rootTasks.finish({ lease: input.lease, rootTaskId: input.rootTaskId, result,
      ...(discoveryShortlist ? { metadata: { interactiveDiscoveryShortlist: discoveryShortlist } } : {}), now: input.now() })
  }
  if (!input.webOwnsExecution()) await input.executionProjection.finish({ userId: input.lease.userId, sessionId: input.lease.sessionId, turnId: input.lease.turnId, result })
  await input.sessionProjection.finish({ userId: input.lease.userId, sessionId: input.lease.sessionId, turnId: input.lease.turnId, result })
  return canonicalTurnExecutionResult(result)
}
