import { describe, expect, it } from "vitest"
import { DISCOVERY_ATTEMPT_HEALTH_SCHEMA_VERSION } from "./child-discovery-attempt.js"
import { DISCOVERY_RECOVERY_SCHEMA_VERSION } from "./task-graph-discovery-recovery-contract.js"
import type { StoredTaskGraphNode } from "./task-graph-snapshot.js"
import {
  isOrdinaryBudgetScoutNode,
  isSharedOutputBudgetDeniedScoutResult,
  SCOUT_SHARED_OUTPUT_BUDGET_DENIAL,
} from "./scout-shared-output-budget-denial.js"

function node(overrides: Record<string, unknown> = {}): StoredTaskGraphNode {
  return {
    key: "ordinary-scout", taskId: "task-1", templateId: "scout", goal: "Find jobs", successCriteria: ["Find matches"],
    dependsOn: [], depth: 1, verificationDisposition: "typed", verification: { role: "scout" },
    registeredScoutEnvelope: { role: "scout", taskType: "job_discovery", allowedActions: ["jobs.discover"] },
    ...overrides,
  } as unknown as StoredTaskGraphNode
}

function result(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { status: "failed", stepCount: 1, toolCallCount: 1, finalItemId: "item-1", ...overrides }
}

const attemptSidecar = (attemptCount = 2) => ({
  attemptCount,
  health: {
    schemaVersion: DISCOVERY_ATTEMPT_HEALTH_SCHEMA_VERSION,
    attemptedCalls: 1, completedCalls: 0, failedCalls: 1, unresolvedCalls: 0,
    candidateCount: null, providerFailures: null, materializationFailures: null, hasMore: null,
  },
})

describe("shared Scout output budget denial contract", () => {
  it("keeps the persisted failure reason stable", () => {
    expect(SCOUT_SHARED_OUTPUT_BUDGET_DENIAL).toBe("output_budget_exhausted")
  })

  it("accepts only an ordinary typed Scout discovery node", () => {
    expect(isOrdinaryBudgetScoutNode(node())).toBe(true)
    expect(isOrdinaryBudgetScoutNode(node({ templateId: "analyst" }))).toBe(false)
    expect(isOrdinaryBudgetScoutNode(node({ verificationDisposition: "legacy" }))).toBe(false)
    expect(isOrdinaryBudgetScoutNode(node({ verification: { role: "analyst" } }))).toBe(false)
    expect(isOrdinaryBudgetScoutNode(node({ repairOf: { nodeKey: "prior" } }))).toBe(false)
    expect(isOrdinaryBudgetScoutNode(node({ nativeDelegation: { role: "scout" } }))).toBe(false)
    expect(isOrdinaryBudgetScoutNode(node({ registeredScoutEnvelope: { role: "analyst", taskType: "job_discovery", allowedActions: ["jobs.discover"] } }))).toBe(false)
    expect(isOrdinaryBudgetScoutNode(node({ registeredScoutEnvelope: { role: "scout", taskType: "job_analysis", allowedActions: ["jobs.discover"] } }))).toBe(false)
    expect(isOrdinaryBudgetScoutNode(node({ registeredScoutEnvelope: { role: "scout", taskType: "job_discovery", allowedActions: ["jobs.discover", "scout.delegate"] } }))).toBe(false)
    expect(isOrdinaryBudgetScoutNode(node({ registeredScoutEnvelope: { role: "scout", taskType: "job_discovery", allowedActions: ["scout.delegate"] } }))).toBe(false)
  })

  it("preserves the exact before and after graph-report envelopes", () => {
    expect(isSharedOutputBudgetDeniedScoutResult(result(), 2, false)).toBe(true)
    expect(isSharedOutputBudgetDeniedScoutResult(JSON.stringify(result()), 2, false)).toBe(true)
    expect(isSharedOutputBudgetDeniedScoutResult(result({ taskGraphVerificationReport: {} }), 2, true)).toBe(true)
    expect(isSharedOutputBudgetDeniedScoutResult(result(), 2, true)).toBe(false)
    expect(isSharedOutputBudgetDeniedScoutResult(result({ taskGraphVerificationReport: {} }), 2, false)).toBe(false)
    expect(isSharedOutputBudgetDeniedScoutResult(result({ unexpected: true }), 2, false)).toBe(false)
  })

  it("rejects malformed failure counters and accessor-backed envelopes", () => {
    expect(isSharedOutputBudgetDeniedScoutResult(result({ stepCount: -1 }), 2, false)).toBe(false)
    expect(isSharedOutputBudgetDeniedScoutResult(result({ toolCallCount: Number.NaN }), 2, false)).toBe(false)
    expect(isSharedOutputBudgetDeniedScoutResult(result({ finalItemId: " " }), 2, false)).toBe(false)
    const accessor = result()
    Object.defineProperty(accessor, "taskGraphVerificationReport", { enumerable: true, get: () => ({}) })
    expect(isSharedOutputBudgetDeniedScoutResult(accessor, 2, true)).toBe(false)
  })

  it("requires exact current-attempt discovery sidecars", () => {
    const withAttempt = result({ discoveryAttempt: attemptSidecar() })
    expect(isSharedOutputBudgetDeniedScoutResult(withAttempt, 2, false)).toBe(true)
    expect(isSharedOutputBudgetDeniedScoutResult(withAttempt, 3, false)).toBe(false)
    expect(isSharedOutputBudgetDeniedScoutResult(result({ discoveryAttempt: { ...attemptSidecar(), extra: true } }), 2, false)).toBe(false)
    const recovery = { schemaVersion: DISCOVERY_RECOVERY_SCHEMA_VERSION, attemptCount: 2, jobIds: ["c" + "a".repeat(24)], truncated: false }
    expect(isSharedOutputBudgetDeniedScoutResult(result({ discoveryRecovery: recovery }), 2, false)).toBe(true)
    expect(isSharedOutputBudgetDeniedScoutResult(result({ discoveryRecovery: { ...recovery, attemptCount: 1 } }), 2, false)).toBe(false)
    expect(isSharedOutputBudgetDeniedScoutResult(result({ discoveryRecovery: { ...recovery, extra: true } }), 2, false)).toBe(false)
  })
})
