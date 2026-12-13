import { createHash } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, type TaskGraphVerificationCheck, type TaskGraphVerificationContract } from "../planning/task-graph-verification.js"
import { TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION, TASK_GRAPH_VERIFIER_VERSION } from "./task-graph-command-port.js"
import { TASK_GRAPH_TEMPLATES } from "./task-graph-templates.js"
import { ROLE_RESULT_SCHEMA, validateRoleResult } from "./role-results.js"
import { canonicalTaskGraphJson, parseTaskGraphSnapshot, type StoredTaskGraphNode, type TaskGraphSnapshot } from "./task-graph-snapshot.js"
import { readScheduledDraftAnalystProof, hasScheduledDraftMembershipRequirement, type ScheduledDraftAnalystRepairProof } from "./scheduled-draft-candidate-analyst-proof.js"
import type { GraphIdentityScope } from "./task-graph-pg-state.js"

const mocks = vi.hoisted(() => ({ evaluate: vi.fn(), scouts: vi.fn(), nodeEvidence: vi.fn(), resultDigest: vi.fn(), materialDigests: vi.fn() }))
vi.mock("../planning/task-graph-verification.js", async importOriginal => ({
  ...await importOriginal<typeof import("../planning/task-graph-verification.js")>(), evaluateTaskGraphVerification: mocks.evaluate,
}))
vi.mock("./task-graph-pg-completed-dependency-verification.js", () => ({ verifyCompletedScoutDependencies: mocks.scouts }))
vi.mock("./task-graph-pg-verification.js", async importOriginal => ({
  ...await importOriginal<typeof import("./task-graph-pg-verification.js")>(),
  verifyCompletedTaskGraphNodeEvidence: mocks.nodeEvidence, taskGraphResultDigest: mocks.resultDigest,
}))
vi.mock("./scheduled-draft-job-material.js", async importOriginal => ({
  ...await importOriginal<typeof import("./scheduled-draft-job-material.js")>(), readScheduledDraftJobMaterialDigests: mocks.materialDigests,
}))

const scope: GraphIdentityScope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1" }
const jobId = "f47ac10b-58cc-4372-a567-0e02b2c3d479", resultDigest = "a".repeat(64), evidenceDigest = "b".repeat(64)
const contract = (check: TaskGraphVerificationCheck): TaskGraphVerificationContract => ({
  schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst", criteria: [{ id: "eligibility", check }],
})
const verification = contract({ kind: "findings_from_scout_dependency", dependencyNodeKey: "scout" })
const relation = { graphRootTaskId: scope.rootTaskId, nodeKey: "analyst-origin", taskId: "analyst-origin-task", criterionIds: ["eligibility"] }
const scoutBinding = { nodeKey: "scout", taskId: "scout-task", attemptCount: 1, nodeDigest: "c".repeat(64), resultDigest: "d".repeat(64),
  evidenceDigest: "e".repeat(64), reportDigest: "f".repeat(64) }
const passedReport = { verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "passed", reasonCode: "criteria_met",
  criteria: [{ criterionId: "eligibility", status: "passed", reasonCode: "criteria_met" }], evidenceDigest, resultDigest, dependencyBindings: [scoutBinding] }
const repairReceipt = { schemaVersion: TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION, graphRootTaskId: scope.rootTaskId,
  targetNodeKey: relation.nodeKey, targetTaskId: relation.taskId, criterionIds: [...relation.criterionIds],
  repairNodeKey: "analyst-repair", repairTaskId: "analyst-repair-task", verifierVersion: TASK_GRAPH_VERIFIER_VERSION, evidenceDigest }
const repairOption: ScheduledDraftAnalystRepairProof = { repairOf: relation, receipt: repairReceipt }

function fixture(options: { repaired?: boolean; missingReceipt?: boolean; wrongLineage?: boolean } = {}) {
  const result = validateRoleResult({ schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst", status: "completed",
    findings: [{ jobId, score: 9, evidenceIds: [`read:job:${jobId}`] }],
    evidence: [{ id: `read:job:${jobId}`, kind: "job", ref: jobId, source: "manual" }], summary: "Verified role fit." }, "analyst")
  const receipt = options.wrongLineage ? { ...repairReceipt, targetTaskId: "foreign-task" } : repairReceipt
  const envelope: Record<string, unknown> = { finalItemId: "final-item", finalText: "complete", status: "completed", stepCount: 1,
    toolCallCount: 1, structuredResult: result, taskGraphVerificationReport: passedReport, ...(options.repaired ? { taskGraphRepairReceipt: receipt } : {}) }
  if (options.missingReceipt) delete envelope.taskGraphRepairReceipt
  const analystNode = { key: "analyst-repair", taskId: "analyst-repair-task", templateId: "analyst", goal: "Analyze verified roles",
    successCriteria: ["Match evidence"], dependsOn: ["scout"], depth: 3, verificationDisposition: "typed", verification,
    ...(options.repaired ? { repairOf: relation } : {}) }
  const nodes = [
    { key: "scout", taskId: "scout-task", templateId: "scout", goal: "Find roles", successCriteria: ["One role"], dependsOn: [], depth: 1,
      verificationDisposition: "typed", verification: { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout",
        criteria: [{ id: "count", check: { kind: "candidate_count_gte", minimum: 1 } }] } },
    ...(options.repaired ? [{ key: relation.nodeKey, taskId: relation.taskId, templateId: "analyst", goal: "Original attempt",
      successCriteria: ["Match evidence"], dependsOn: ["scout"], depth: 2, verificationDisposition: "typed", verification }] : []),
    analystNode,
  ]
  const snapshot = parseTaskGraphSnapshot({ schemaVersion: "agent-harness.v2.task-graph", nodes })
  const node = snapshot.nodes.find(item => item.key === analystNode.key)!
  const row = { id: node.taskId, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId, parentTaskId: scope.parentTaskId,
    turnRootTaskId: scope.rootTaskId, userId: scope.userId, attemptCount: 1, status: "completed", role: "analyst",
    taskType: TASK_GRAPH_TEMPLATES.analyst.taskType, failureReason: null, expectedOutputSchema: TASK_GRAPH_TEMPLATES.analyst.expectedOutputSchema,
    allowedActions: TASK_GRAPH_TEMPLATES.analyst.allowedActions, result: envelope }
  const client = { query: vi.fn(async () => ({ rows: [row], rowCount: 1 })) }
  return { client, snapshot, node, envelope, result }
}
function receiptDigest(value: unknown): string { return createHash("sha256").update(canonicalTaskGraphJson(value)).digest("hex") }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.scouts.mockResolvedValue({ bindings: [scoutBinding], projections: [] })
  mocks.nodeEvidence.mockResolvedValue({ projection: { role: "analyst" }, report: { evidenceDigest, resultDigest } })
  mocks.evaluate.mockReturnValue({ status: "passed", reasonCode: "criteria_met",
    criteria: [{ criterionId: "eligibility", status: "passed", reasonCode: "criteria_met" }] })
  mocks.resultDigest.mockReturnValue(resultDigest)
  mocks.materialDigests.mockResolvedValue(new Map([[jobId, `sha256:${"9".repeat(64)}`]]))
})

describe("scheduled draft Analyst membership proof", () => {
  it("qualifies existing scalar and explicit union membership checks", () => {
    expect(hasScheduledDraftMembershipRequirement(contract({ kind: "findings_from_scout_dependency", dependencyNodeKey: "scout" }))).toBe(true)
    expect(hasScheduledDraftMembershipRequirement(contract({ kind: "findings_from_scout_union", dependencyNodeKeys: ["scout-a", "scout-b"] }))).toBe(true)
  })

  it("does not qualify coverage or count checks without a membership criterion", () => {
    expect(hasScheduledDraftMembershipRequirement(contract({ kind: "findings_cover_scout_candidates_gte", dependencyNodeKey: "scout", minimumPercent: 100 }))).toBe(false)
    expect(hasScheduledDraftMembershipRequirement(contract({ kind: "findings_cover_scout_candidate_union_gte", dependencyNodeKeys: ["scout-a", "scout-b"], minimumPercent: 100 }))).toBe(false)
    expect(hasScheduledDraftMembershipRequirement(contract({ kind: "finding_count_gte", minimum: 1 }))).toBe(false)
    expect(hasScheduledDraftMembershipRequirement(undefined)).toBe(false)
  })

  it("accepts and binds the exact eight-field repair envelope only with the matching typed receipt", async () => {
    const current = fixture({ repaired: true })
    const proof = await readScheduledDraftAnalystProof(current.client as never, scope, current.snapshot, current.node, repairOption)
    expect(proof?.result.findings).toEqual(current.result.findings)
    expect(proof?.binding.repairReceiptDigest).toBe(receiptDigest(repairReceipt))
  })

  it.each(["missing receipt", "wrong target lineage"] as const)("rejects a repaired envelope with %s", async failure => {
    const current = fixture({ repaired: true, missingReceipt: failure === "missing receipt", wrongLineage: failure === "wrong target lineage" })
    await expect(readScheduledDraftAnalystProof(current.client as never, scope, current.snapshot, current.node, repairOption)).resolves.toBeNull()
  })

  it("rejects a valid database receipt that differs from the caller-verified receipt", async () => {
    const current = fixture({ repaired: true })
    const stale = { ...repairOption, receipt: { ...repairReceipt, evidenceDigest: "9".repeat(64) } }
    await expect(readScheduledDraftAnalystProof(current.client as never, scope, current.snapshot, current.node, stale)).resolves.toBeNull()
  })

  it("keeps the original seven-field scheduled envelope strict and rejects repair fields without an option", async () => {
    const ordinary = fixture()
    const proof = await readScheduledDraftAnalystProof(ordinary.client as never, scope, ordinary.snapshot, ordinary.node)
    expect(proof?.binding).not.toHaveProperty("repairReceiptDigest")
    const repaired = fixture({ repaired: true })
    await expect(readScheduledDraftAnalystProof(repaired.client as never, scope, repaired.snapshot, repaired.node)).resolves.toBeNull()
  })
})
