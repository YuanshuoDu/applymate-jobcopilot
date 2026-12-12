import type { TurnEngineResult } from "./turns/turn-engine-types.js"
import type { TurnExecutionResult } from "./turns/turn-queue.js"

/** Projects the canonical engine result into the queue handoff contract without dropping durable wait identity. */
export function canonicalTurnExecutionResult(result: Pick<TurnEngineResult, "status" | "errorCode" | "waitId" | "waitKind">): TurnExecutionResult {
  return { status: result.status, summary: result.errorCode, ...(result.waitId ? { waitId: result.waitId } : {}),
    ...(result.waitKind ? { waitKind: result.waitKind } : {}) }
}
