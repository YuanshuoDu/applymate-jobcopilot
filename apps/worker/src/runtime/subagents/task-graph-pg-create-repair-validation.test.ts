import { describe, expect, it, vi } from "vitest"
import type { TaskGraphNodeProposal, TaskGraphState } from "../planning/task-graph.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, TASK_GRAPH_VERIFICATION_SCHEMA_VERSION_V2 } from "../planning/task-graph-verification.js"
import type { TaskGraphScheduleInput } from "./task-graph-command-port.js"
import type { Queryable } from "./pg-store-persistence.js"
import { taskGraphSnapshot } from "./task-graph-snapshot.js"
import { TASK_GRAPH_VERIFIER_VERSION } from "./task-graph-pg-verification.js"
import { validateTaskGraphRepairTargets } from "./task-graph-pg-create-repair-validation.js"

const scope = {
  userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
  stepId: "step-1", turnLeaseOwner: "turn-owner", turnLeaseVersion: 1, parentLeaseOwner: "parent-owner", parentAttemptCount: 1,
} as const
const verification = {
  schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst",
  criteria: [{ id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } }],
} as const
const relation = { graphRootTaskId: "root-1", nodeKey: "target", taskId: "target-task", criterionIds: ["finding-count"] }
const current: TaskGraphState = {
  revision: 1,
  appliedEvents: [],
  nodes: [{ key: "target", templateId: "analyst", goal: "Analyze findings", successCriteria: ["Find a result"], dependsOn: [],
    depth: 1, status: "failed", taskId: "target-task", verificationDisposition: "typed", verification }],
}
const taskIds = new Map([["target", "target-task"]])
const snapshot = taskGraphSnapshot(current, taskIds)
const input: TaskGraphScheduleInput = {
  scope,
  proposal: { expectedRevision: 1, nodes: [{ key: "repair", templateId: "analyst", goal: "Repair the finding",
    successCriteria: ["Resolve the finding"], dependsOn: [], verification, repairOf: relation }] },
  templates: { analyst: { role: "analyst", taskType: "analysis", allowedActions: [] } },
}
const failedResult = { taskGraphVerificationReport: {
  verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "failed", reasonCode: "criterion_not_met",
  criteria: [{ criterionId: "finding-count", status: "failed", reasonCode: "criterion_not_met" }],
  evidenceDigest: "a".repeat(64), resultDigest: "e".repeat(64),
} }
const failedTargetRow = {
  id: "target-task", status: "failed", role: "analyst", failureReason: "task_graph_verification_failed", result: failedResult,
  rootTaskId: scope.rootTaskId, parentTaskId: scope.parentTaskId, sessionId: scope.sessionId, turnId: scope.turnId,
}

function clientWithSnapshot(storedSnapshot: unknown = snapshot, targetRow: unknown = failedTargetRow) {
  const query = vi.fn(async (sql: string, _values?: unknown[]) => sql.includes('SELECT item."content"')
    ? { rows: [{ content: storedSnapshot }], rowCount: 1 }
    : { rows: [targetRow], rowCount: 1 })
  return { client: { query } as unknown as Queryable, query }
}

const locationVerification = {
  schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION_V2, role: "scout",
  criteria: [
    { id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 2 } },
    { id: "candidate-location", check: { kind: "candidate_location_in", locations: ["Dublin"] } },
  ],
} as const
const locationCurrent: TaskGraphState = {
  revision: 1, appliedEvents: [], nodes: [{ key: "target", templateId: "scout", goal: "Find Dublin roles", successCriteria: ["Find roles"],
    dependsOn: [], depth: 1, status: "failed", taskId: "target-task", verificationDisposition: "typed", verification: locationVerification }],
}
const locationSnapshot = taskGraphSnapshot(locationCurrent, taskIds)
const locationTemplate = { scout: { role: "scout", taskType: "job_discovery", allowedActions: ["jobs.search"] } }
type LocationCriterion = NonNullable<TaskGraphNodeProposal["verification"]>["criteria"][number]
const locationProposal = (criterionIds: string[], criteria: readonly LocationCriterion[] = locationVerification.criteria): TaskGraphScheduleInput => ({
  scope, proposal: { expectedRevision: 1, nodes: [{ key: "repair", templateId: "scout", goal: "Repair the Scout", successCriteria: ["Find roles"], dependsOn: [],
    verification: { ...locationVerification, criteria }, repairOf: { ...relation, criterionIds } }] }, templates: locationTemplate,
})
function locationTargetRow(locationStatus: "passed" | "failed" | "unverified"): Record<string, unknown> {
  const criteria = [
    { criterionId: "candidate-count", status: locationStatus === "unverified" ? "unverified" : "failed",
      reasonCode: locationStatus === "unverified" ? "canonical_evidence_missing" : "criterion_not_met" },
    { criterionId: "candidate-location", status: locationStatus, reasonCode: locationStatus === "passed" ? "criteria_met"
      : locationStatus === "failed" ? "criterion_not_met" : "canonical_evidence_missing" },
  ]
  const unverified = locationStatus === "unverified"
  return { ...failedTargetRow, role: "scout", failureReason: unverified ? "task_graph_verification_unverified" : "task_graph_verification_failed",
    result: { taskGraphVerificationReport: {
      verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: unverified ? "unverified" : "failed",
      reasonCode: unverified ? "canonical_evidence_missing" : "criterion_not_met", criteria,
      evidenceDigest: unverified ? null : "a".repeat(64), resultDigest: unverified ? null : "e".repeat(64),
    } } }
}

describe("validateTaskGraphRepairTargets", () => {
  it("accepts a repair only after matching the persisted snapshot and failed typed target proof", async () => {
    const { client, query } = clientWithSnapshot()

    await expect(validateTaskGraphRepairTargets(client, input, current, taskIds)).resolves.toBeUndefined()
    expect(query).toHaveBeenCalledTimes(2)
    expect(query.mock.calls[1]?.[1]).toEqual(["target-task", scope.sessionId, scope.turnId, scope.rootTaskId, scope.parentTaskId, scope.userId])
  })

  it("rejects a stale persisted snapshot before reading the target row", async () => {
    const { client, query } = clientWithSnapshot({ schemaVersion: snapshot.schemaVersion, nodes: [] })

    await expect(validateTaskGraphRepairTargets(client, input, current, taskIds)).rejects.toThrow("task_graph_repair_snapshot_invalid")
    expect(query).toHaveBeenCalledTimes(1)
  })

  it("allows a passed location guard beside a failed count repair but requires failed location to be related", async () => {
    const countRepair = locationProposal(["candidate-count"])
    const passedGuard = clientWithSnapshot(locationSnapshot, locationTargetRow("passed"))
    await expect(validateTaskGraphRepairTargets(passedGuard.client, countRepair, locationCurrent, taskIds)).resolves.toBeUndefined()

    const failedGuard = clientWithSnapshot(locationSnapshot, locationTargetRow("failed"))
    await expect(validateTaskGraphRepairTargets(failedGuard.client, countRepair, locationCurrent, taskIds))
      .rejects.toThrow("task_graph_repair_target_unresolved")

    const unverifiedGuard = clientWithSnapshot(locationSnapshot, locationTargetRow("unverified"))
    await expect(validateTaskGraphRepairTargets(unverifiedGuard.client, countRepair, locationCurrent, taskIds))
      .rejects.toThrow("task_graph_repair_target_unresolved")

    const mixedRepair = locationProposal(["candidate-count", "candidate-location"])
    const mixedFailure = clientWithSnapshot(locationSnapshot, locationTargetRow("failed"))
    await expect(validateTaskGraphRepairTargets(mixedFailure.client, mixedRepair, locationCurrent, taskIds)).resolves.toBeUndefined()

    const locationOnly = locationProposal(["candidate-location"], [locationVerification.criteria[1]!])
    const locationFailure = clientWithSnapshot(locationSnapshot, locationTargetRow("failed"))
    await expect(validateTaskGraphRepairTargets(locationFailure.client, locationOnly, locationCurrent, taskIds)).resolves.toBeUndefined()

    const locationUnverifiedRepair = locationProposal(["candidate-count", "candidate-location"])
    const locationUnverified = clientWithSnapshot(locationSnapshot, locationTargetRow("unverified"))
    await expect(validateTaskGraphRepairTargets(locationUnverified.client, locationUnverifiedRepair, locationCurrent, taskIds)).resolves.toBeUndefined()
  })

  it("rejects proposals that claim the same original criterion through different repair targets", async () => {
    const firstRepairOf = { ...relation }
    const repairNode = (key: string, taskId: string, repairOf: typeof firstRepairOf, status: "failed" | "running", depth: number) => ({
      key, taskId, templateId: "analyst", goal: "Repair findings", successCriteria: ["Find a result"], dependsOn: [], depth, status,
      verificationDisposition: "typed" as const, verification, repairOf,
    })
    const state: TaskGraphState = { revision: 2, appliedEvents: [], nodes: [current.nodes[0]!,
      repairNode("repair-1", "repair-task-1", firstRepairOf, "failed", 1)] }
    const ids = new Map([["target", "target-task"], ["repair-1", "repair-task-1"]])
    const stored = taskGraphSnapshot(state, ids)
    const nestedRelation = { ...relation, nodeKey: "repair-1", taskId: "repair-task-1" }
    const both = { ...input, proposal: { expectedRevision: 2, nodes: [
      { ...input.proposal.nodes[0]!, key: "repair-direct" },
      { ...input.proposal.nodes[0]!, key: "repair-nested", repairOf: nestedRelation },
    ] } }
    const { client, query } = clientWithSnapshot(stored)
    await expect(validateTaskGraphRepairTargets(client, both, state, ids)).rejects.toMatchObject({ code: "task_graph_repair_conflict" })
    expect(query).toHaveBeenCalledTimes(1)
  })

  it("rejects switching back to the original target while a nested repair for that criterion is active", async () => {
    const firstRepairOf = { ...relation }
    const nestedRelation = { ...relation, nodeKey: "repair-1", taskId: "repair-task-1" }
    const repairNode = (key: string, taskId: string, repairOf: typeof firstRepairOf, status: "failed" | "running", depth: number) => ({
      key, taskId, templateId: "analyst", goal: "Repair findings", successCriteria: ["Find a result"], dependsOn: [], depth, status,
      verificationDisposition: "typed" as const, verification, repairOf,
    })
    const state: TaskGraphState = { revision: 3, appliedEvents: [], nodes: [current.nodes[0]!,
      repairNode("repair-1", "repair-task-1", firstRepairOf, "failed", 1),
      repairNode("repair-2", "repair-task-2", nestedRelation, "running", 1)] }
    const ids = new Map([["target", "target-task"], ["repair-1", "repair-task-1"], ["repair-2", "repair-task-2"]])
    const { client, query } = clientWithSnapshot(taskGraphSnapshot(state, ids))
    const switchedTarget = { ...input, proposal: { expectedRevision: 3, nodes: [{ ...input.proposal.nodes[0]!, key: "repair-after-switch" }] } }
    await expect(validateTaskGraphRepairTargets(client, switchedTarget, state, ids))
      .rejects.toMatchObject({ code: "task_graph_repair_conflict" })
    expect(query).toHaveBeenCalledTimes(1)
  })

  it("keeps partial repairs available while exhausted criteria and grouped retries stay blocked", async () => {
    const rootRepair = { graphRootTaskId: scope.rootTaskId, nodeKey: "target", taskId: "target-task", criterionIds: ["candidate-count"] }
    const nestedRepair = { ...rootRepair, nodeKey: "repair-1", taskId: "repair-task-1" }
    const candidateTarget = { ...rootRepair, nodeKey: "repair-2", taskId: "repair-task-2" }
    const repairNode = (key: string, taskId: string, repairOf: typeof rootRepair) => ({ key, taskId, templateId: "scout",
      goal: "Find candidates", successCriteria: ["Find roles"], dependsOn: [], depth: 1, status: "failed" as const,
      verificationDisposition: "typed" as const, verification: locationVerification, repairOf })
    const state: TaskGraphState = { revision: 3, appliedEvents: [], nodes: [locationCurrent.nodes[0]!,
      repairNode("repair-1", "repair-task-1", rootRepair), repairNode("repair-2", "repair-task-2", nestedRepair)] }
    const ids = new Map([["target", "target-task"], ["repair-1", "repair-task-1"], ["repair-2", "repair-task-2"]])
    const stored = taskGraphSnapshot(state, ids)
    const priorResultRow = locationTargetRow("failed").result as Record<string, unknown>
    const priorResult = { taskGraphVerificationReport: priorResultRow.taskGraphVerificationReport }
    const clientFor = (targetProof: "passed" | "failed") => {
      const target = { ...locationTargetRow(targetProof), id: "repair-task-2", ...scope }
      const attempts = ["repair-task-1", "repair-task-2"].map(id => ({ id, status: "failed", result: priorResult, context: {} }))
      const query = vi.fn(async (sql: string) => sql.includes('SELECT item."content"')
        ? { rows: [{ content: stored }], rowCount: 1 }
        : sql.includes("ANY($1::text[])") ? { rows: attempts, rowCount: attempts.length } : { rows: [target], rowCount: 1 })
      return { client: { query } as unknown as Queryable, query }
    }
    const proposal = (criterionIds: string[], verificationValue: TaskGraphNodeProposal["verification"]): TaskGraphScheduleInput => ({
      scope, proposal: { expectedRevision: 3, nodes: [{ key: "repair-next", templateId: "scout", goal: "Continue with the remaining criterion",
        successCriteria: ["Find roles"], dependsOn: [], verification: verificationValue,
        repairOf: { ...candidateTarget, criterionIds } }] }, templates: locationTemplate,
    })
    const locationOnly = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION_V2, role: "scout" as const,
      criteria: [locationVerification.criteria[1]!] }
    const { client: untouchedLocationClient } = clientFor("failed")
    await expect(validateTaskGraphRepairTargets(untouchedLocationClient, proposal(["candidate-location"], locationOnly), state, ids))
      .resolves.toBeUndefined()

    const countPlusGuard = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION_V2, role: "scout" as const,
      criteria: locationVerification.criteria }
    const { client: exhaustedCountClient } = clientFor("passed")
    await expect(validateTaskGraphRepairTargets(exhaustedCountClient, proposal(["candidate-count"], countPlusGuard), state, ids))
      .rejects.toMatchObject({ code: "task_graph_repair_retry_exhausted" })

    const { client: groupedClient } = clientFor("failed")
    await expect(validateTaskGraphRepairTargets(groupedClient, proposal(["candidate-count", "candidate-location"], countPlusGuard), state, ids))
      .rejects.toMatchObject({ code: "task_graph_repair_retry_exhausted" })
  })
})
