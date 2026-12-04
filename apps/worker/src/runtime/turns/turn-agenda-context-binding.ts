import { createHash } from "node:crypto"
import { Buffer } from "node:buffer"
import { canonicalJson } from "@jobcopilot/shared"
import type { StepContext } from "../context/step-context-builder.js"

type ContextScope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string; stepId: string }>
const DOMAIN = "applymate:ordinary-objective-step-context:v1\0"
const MAX_CONTEXT_BYTES = 8 * 1024 * 1024

/** A digest is evidence of equality only; it is not an execution capability. */
export function digestAgendaStepContext(context: StepContext, scope: ContextScope): string | null {
  if (context.schemaVersion !== "agent-harness.v2" || context.sessionId !== scope.sessionId || context.turnId !== scope.turnId
    || context.stepId !== scope.stepId || !scope.userId || !scope.sessionId || !scope.turnId || !scope.rootTaskId || !scope.stepId
    || typeof context.inputThroughSequence !== "bigint" || context.inputThroughSequence < 0n) return null
  try {
    const serialized = canonicalJson({ scope, context: { ...context, inputThroughSequence: context.inputThroughSequence.toString() } })
    if (Buffer.byteLength(serialized, "utf8") > MAX_CONTEXT_BYTES) return null
    return createHash("sha256").update(DOMAIN, "utf8").update(serialized, "utf8").digest("hex")
  } catch { return null }
}
