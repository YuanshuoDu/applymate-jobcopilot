import { Buffer } from "node:buffer"
import { describe, expect, it } from "vitest"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION } from "./task-graph-command-port.js"
import { materializeTaskGraphDependencyContext } from "./task-graph-dependency-context-projection.js"
import type { ScopedDependencyResult } from "./task-graph-dependency-context.js"
import { taskGraphResultDigest, TASK_GRAPH_VERIFIER_VERSION } from "./task-graph-pg-verification.js"
import { ROLE_RESULT_SCHEMA } from "./role-results.js"

const scope = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root", parentTaskId: "root" }
const verification = {
  schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst",
  criteria: [{ id: "membership", check: { kind: "findings_from_scout_dependency", dependencyNodeKey: "scout" } }],
} as const
const options = { verifiedObjectiveTailorAnalystKeys: ["analyst"] }
function bytes(value: unknown): number { return Buffer.byteLength(JSON.stringify(value), "utf8") }

function source(structuredBytes = 8098) {
  const roleResult = { schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst", status: "completed", summary: "",
    findings: [{ jobId: "job-1", score: 8, evidenceIds: ["read:job:job-1"] }],
    evidence: [{ id: "read:job:job-1", kind: "job", ref: "job-1", source: "greenhouse" }] }
  roleResult.summary = "x".repeat(structuredBytes - bytes(roleResult))
  const report = { verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "passed", reasonCode: "criteria_met",
    criteria: [{ criterionId: "membership", status: "passed", reasonCode: "criteria_met" }],
    evidenceDigest: "a".repeat(64), resultDigest: taskGraphResultDigest(roleResult),
    dependencyBindings: [{ nodeKey: "scout", taskId: "scout-task", attemptCount: 1,
      nodeDigest: "b".repeat(64), evidenceDigest: "c".repeat(64), resultDigest: "d".repeat(64), reportDigest: "e".repeat(64) }] }
  const envelope = { finalItemId: "final", finalText: JSON.stringify(roleResult), status: "completed",
    stepCount: 2, toolCallCount: 1, structuredResult: roleResult, taskGraphVerificationReport: report }
  const dependency = { ...scope, key: "analyst", taskId: "analyst-task", status: "completed", role: "analyst",
    expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst" }, verificationDisposition: "typed",
    verification, result: envelope } satisfies ScopedDependencyResult
  return { dependency, envelope, roleResult, report }
}

function project(dependency: ScopedDependencyResult) {
  return materializeTaskGraphDependencyContext({}, scope, [dependency.key], [dependency], options)
}

describe("Objective Tailor Writer dependency source budget", () => {
  it("uses the original verified source to produce the same projection as its display-free representation", () => {
    const { dependency, envelope, roleResult, report } = source()
    const original = JSON.stringify(envelope)
    expect(Buffer.byteLength(envelope.finalText, "utf8")).toBe(8098)
    expect(bytes(roleResult)).toBe(8098)
    expect(bytes(envelope)).toBeGreaterThan(16 * 1024)
    const received = project(dependency)
    expect(received).toEqual(materializeTaskGraphDependencyContext({}, scope, ["analyst"],
      [{ ...dependency, result: { ...envelope, finalText: "" } }]))
    expect(received).toMatchObject({ taskGraphDependencyResults: { items: [
      { dependencyKey: "analyst", role: "analyst", verification: { resultDigest: report.resultDigest, evidenceDigest: report.evidenceDigest },
        result: { status: "completed", findings: [{ jobId: "job-1", score: 8, evidenceKinds: ["job"] }] } },
    ] } })
    expect(JSON.stringify(received)).not.toContain(roleResult.summary)
    expect(JSON.stringify(envelope)).toBe(original)
  })

  it("counts escaped display bytes exactly and still enforces the effective 16 KiB boundary", () => {
    const { dependency, envelope } = source()
    const metadata = "i".repeat(16 * 1024 - bytes({ ...envelope, finalItemId: "", finalText: "" }))
    expect(bytes({ ...envelope, finalItemId: metadata, finalText: "" })).toBe(16 * 1024)
    expect(bytes(envelope.finalText) - 2).toBeGreaterThan(Buffer.byteLength(envelope.finalText, "utf8"))
    expect(() => project({ ...dependency, result: { ...envelope, finalItemId: metadata } })).not.toThrow()
    expect(() => project({ ...dependency, result: { ...envelope, finalItemId: metadata + "i" } }))
      .toThrow("task_graph_dependency_source_too_large")
  })

  it("keeps the existing raw limit for unselected sources, legacy results, and JSON string envelopes", () => {
    const { dependency, envelope } = source()
    expect(() => materializeTaskGraphDependencyContext({}, scope, ["analyst"], [dependency]))
      .toThrow("task_graph_dependency_source_too_large")
    expect(() => project({ ...dependency, key: "other-analyst" })).toThrow("task_graph_dependency_source_too_large")
    expect(() => project({ ...dependency, verificationDisposition: "legacy_unverified" }))
      .toThrow("task_graph_dependency_source_too_large")
    expect(() => project({ ...dependency, result: JSON.stringify(envelope) }))
      .toThrow("task_graph_dependency_source_too_large")
  })

  it("rejects other roles and repair composites on the verified size option", () => {
    const { dependency } = source()
    expect(() => project({ ...dependency, role: "scout", expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" } }))
      .toThrow("task_graph_dependency_source_too_large")
    expect(() => project({ ...dependency, repairComposite: true })).toThrow("task_graph_dependency_source_too_large")
  })

  it("requires typed evidence for the selected key even below the legacy limit", () => {
    const { dependency, envelope } = source(1024)
    const { taskGraphVerificationReport: _report, ...legacyEnvelope } = envelope
    const legacy = { ...dependency, verificationDisposition: "legacy_unverified", result: legacyEnvelope } as const
    expect(() => materializeTaskGraphDependencyContext({}, scope, [legacy.key], [legacy])).not.toThrow()
    expect(() => project(legacy)).toThrow("task_graph_dependency_result_contract_invalid")
    expect(() => project({ ...dependency, result: JSON.stringify(envelope) })).not.toThrow()
  })

  it("enforces finalText and rebound structuredResult byte limits independently", () => {
    const largeDisplay = source()
    expect(() => project({ ...largeDisplay.dependency, result: { ...largeDisplay.envelope, finalText: "x".repeat(8193) } }))
      .toThrow("task_graph_dependency_source_too_large")
    const largeResult = source(8193)
    expect(() => project({ ...largeResult.dependency, result: { ...largeResult.envelope, finalText: "short" } }))
      .toThrow("task_graph_dependency_source_too_large")
  })

  it("denies corrupt proof digests, extra envelope fields, and a different owner", () => {
    const { dependency, envelope, report } = source()
    expect(() => project({ ...dependency, result: { ...envelope, taskGraphVerificationReport: { ...report, resultDigest: "0".repeat(64) } } }))
      .toThrow("task_graph_dependency_result_invalid")
    expect(() => project({ ...dependency, result: { ...envelope, extra: true } })).toThrow("task_graph_dependency_result_invalid")
    const hiddenDisplay = Object.defineProperty({ ...envelope }, "finalText", { enumerable: false })
    expect(() => project({ ...dependency, result: hiddenDisplay })).toThrow("task_graph_dependency_result_invalid")
    expect(() => project({ ...dependency, userId: "other-owner" })).toThrow("task_graph_dependency_scope_mismatch")
  })

  it("requires the same exact repair receipt when the selected Analyst was repaired", () => {
    const { dependency, envelope, report } = source()
    const repairOf = { graphRootTaskId: scope.rootTaskId, nodeKey: "original", taskId: "original-task", criterionIds: ["membership"] }
    const receipt = { schemaVersion: TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION, verifierVersion: TASK_GRAPH_VERIFIER_VERSION,
      graphRootTaskId: scope.rootTaskId, targetNodeKey: repairOf.nodeKey, targetTaskId: repairOf.taskId, repairNodeKey: dependency.key,
      repairTaskId: dependency.taskId, criterionIds: repairOf.criterionIds, evidenceDigest: report.evidenceDigest }
    expect(() => project({ ...dependency, repairOf, result: { ...envelope, taskGraphRepairReceipt: receipt } })).not.toThrow()
    expect(() => project({ ...dependency, repairOf, result: { ...envelope, taskGraphRepairReceipt: { ...receipt, targetTaskId: "wrong-task" } } }))
      .toThrow("task_graph_dependency_result_invalid")
  })
})
