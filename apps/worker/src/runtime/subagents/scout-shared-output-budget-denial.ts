import { parseDiscoveryAttemptSidecar } from "./child-discovery-attempt.js"
import { parseDiscoveryRecovery } from "./task-graph-discovery-recovery-contract.js"
import type { StoredTaskGraphNode } from "./task-graph-snapshot.js"

export const SCOUT_SHARED_OUTPUT_BUDGET_DENIAL = "output_budget_exhausted"
const FAILED_SCOUT_RESULT_FIELDS = ["status", "stepCount", "toolCallCount", "finalItemId", "discoveryAttempt", "discoveryRecovery"]

export function isOrdinaryBudgetScoutNode(node: StoredTaskGraphNode): boolean {
  const registered = node.registeredScoutEnvelope
  return node.templateId === "scout" && node.verificationDisposition === "typed" && node.verification?.role === "scout"
    && !node.repairOf && !node.nativeDelegation
    && registered?.role === "scout" && registered.taskType === "job_discovery"
    && registered.allowedActions.includes("jobs.discover") && !registered.allowedActions.includes("scout.delegate")
}

function object(value: unknown): Record<string, unknown> | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return null } })() : value
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  try {
    const prototype = Object.getPrototypeOf(parsed), descriptors = Object.getOwnPropertyDescriptors(parsed)
    return (prototype === Object.prototype || prototype === null) && Reflect.ownKeys(parsed).every(key => typeof key === "string"
      && descriptors[key]?.enumerable && "value" in descriptors[key]!) ? parsed as Record<string, unknown> : null
  } catch { return null }
}

/** Match the server's failed ChildExecutor envelope before or after adding its graph report. */
export function isSharedOutputBudgetDeniedScoutResult(value: unknown, attemptCount: number, stored: boolean): boolean {
  const row = object(value)
  if (!row || row.status !== "failed" || !Number.isSafeInteger(row.stepCount) || Number(row.stepCount) < 0
    || !Number.isSafeInteger(row.toolCallCount) || Number(row.toolCallCount) < 0
    || row.finalItemId !== null && (typeof row.finalItemId !== "string" || !row.finalItemId.trim())
    || Object.hasOwn(row, "taskGraphVerificationReport") !== stored
    || Object.keys(row).some(key => key !== "taskGraphVerificationReport" && !FAILED_SCOUT_RESULT_FIELDS.includes(key))) return false
  return (!Object.hasOwn(row, "discoveryAttempt") || parseDiscoveryAttemptSidecar(row.discoveryAttempt, attemptCount) !== null)
    && (!Object.hasOwn(row, "discoveryRecovery") || parseDiscoveryRecovery(row.discoveryRecovery)?.attemptCount === attemptCount)
}
