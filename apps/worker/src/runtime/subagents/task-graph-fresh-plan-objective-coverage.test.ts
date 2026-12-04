import { beforeEach, describe, expect, it, vi } from "vitest"
import { TASK_GRAPH_VERIFIER_VERSION } from "./task-graph-command-port.js"
import { TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION, type TaskGraphScheduleInput } from "./task-graph-command-port.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { parseTaskGraphSnapshot, TASK_GRAPH_SNAPSHOT_VERSION, taskGraphItemId, type TaskGraphSnapshot } from "./task-graph-snapshot.js"
import { steeringReconciliationIdempotencyKey, type PreparedSteeringReconciliation } from "./steering-reconciliation-contract.js"
import { evaluateTaskGraphFreshPlanObjectiveCoverage, retainedSourceReference } from "./task-graph-fresh-plan-objective-coverage.js"
import type { LoadedGraph } from "./task-graph-pg-state.js"

const mocks = vi.hoisted(() => ({
  readState: vi.fn(), assertCall: vi.fn(), loadGraph: vi.fn(), verifyScouts: vi.fn(), reverifyFailure: vi.fn(), verifyRepair: vi.fn(),
  proveRepair: vi.fn(),
}))
vi.mock("./steering-reconciliation-read.js", () => ({ readSteeringReconciliationState: mocks.readState }))
vi.mock("./steering-reconciliation-history.js", () => ({ assertSteeringReconciliationCall: mocks.assertCall }))
vi.mock("./task-graph-pg-state.js", () => ({ loadTaskGraph: mocks.loadGraph }))
vi.mock("./task-graph-pg-completed-dependency-verification.js", () => ({ verifyCompletedScoutDependencies: mocks.verifyScouts }))
vi.mock("./task-graph-pg-verification.js", () => ({
  reverifyFailedTaskGraphNodeEvidence: mocks.reverifyFailure, verifyCompletedTaskGraphNodeEvidence: mocks.verifyRepair,
}))
vi.mock("./task-graph-analyst-coverage-repair.js", () => ({ proveAnalystCoverageRepair: mocks.proveRepair }))

type Row = Record<string, unknown>
const scope = {
  userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
  stepId: "step-1", turnLeaseOwner: "turn-lease", turnLeaseVersion: 3, parentLeaseOwner: "root-lease", parentAttemptCount: 2,
}
const acceptedSequence = 7n
function scoutContract(id: string) {
  return { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout" as const,
    criteria: [{ id, check: { kind: "candidate_count_gte" as const, minimum: 4 } }] }
}
const oldKeys = ["old-scout-a", "old-scout-b"]
const freshKeys = ["fresh-scout-a", "fresh-scout-b"]
const oldSourceCheck = { id: "source-coverage", check: { kind: "findings_cover_each_scout_candidates_gte" as const,
  dependencyNodeKeys: oldKeys, minimumPercent: 25 } }
const findingCheck = { id: "finding-count", check: { kind: "finding_count_gte" as const, minimum: 1 } }
const oldAnalystContract = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst" as const,
  criteria: [oldSourceCheck, findingCheck] }
const repairContract = { ...oldAnalystContract, criteria: [oldSourceCheck] }
const freshAnalystContract = { ...oldAnalystContract, criteria: [
  { ...oldSourceCheck, check: { ...oldSourceCheck.check, dependencyNodeKeys: freshKeys } }, findingCheck,
] }
const requirements = { status: "valid" as const, requirements: [
  { id: "candidate-count", kind: "candidate_count_gte" as const, minimum: 4 },
  { id: "finding-count", kind: "finding_count_gte" as const, minimum: 1 },
] }
const templates = {
  scout: { role: "scout", taskType: "job_discovery", allowedActions: ["jobs.search"] },
  analyst: { role: "analyst", taskType: "job_analysis", allowedActions: [] },
}

function node(key: string, templateId: "scout" | "analyst" | "prepare", taskId: string,
  dependsOn: string[], verification?: unknown, repairOf?: Row) {
  return { key, taskId, templateId, goal: `Goal ${key}`, successCriteria: [`Verify ${key}`], dependsOn,
    depth: dependsOn.length ? Math.max(2, dependsOn.length) : 1,
    verificationDisposition: verification ? "typed" : "specialized",
    ...(verification ? { verification } : {}), ...(repairOf ? { repairOf } : {}) }
}
function snapshot(extraRetained = false): TaskGraphSnapshot {
  const sourceNodes = [
    node(oldKeys[0]!, "scout", "old-scout-a-task", [], scoutContract("candidate-count")),
    node(oldKeys[1]!, "scout", "old-scout-b-task", [], scoutContract("other-count")),
    node("old-analyst", "analyst", "old-analyst-task", oldKeys, oldAnalystContract),
    node("old-repair", "analyst", "old-repair-task", oldKeys, repairContract,
      { graphRootTaskId: scope.rootTaskId, nodeKey: "old-analyst", taskId: "old-analyst-task", criterionIds: ["source-coverage"] }),
    ...(extraRetained ? [node("retained-node", "prepare", "retained-node-task", [oldKeys[0]!])] : []),
  ]
  return parseTaskGraphSnapshot({ schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: sourceNodes })
}
function previewSnapshot(old: TaskGraphSnapshot, extra = false, weakContract = false): TaskGraphSnapshot {
  const analystContract = weakContract ? { ...freshAnalystContract, criteria: [
    { ...freshAnalystContract.criteria[0]!, check: { ...freshAnalystContract.criteria[0]!.check, minimumPercent: 24 } },
    findingCheck,
  ] } : freshAnalystContract
  return parseTaskGraphSnapshot({ schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [
    ...old.nodes,
    node(freshKeys[0]!, "scout", "preview-fresh-scout-a", [], scoutContract("candidate-count")),
    node(freshKeys[1]!, "scout", "preview-fresh-scout-b", [], scoutContract("other-count")),
    node("fresh-analyst", "analyst", "preview-fresh-analyst", freshKeys, analystContract),
    ...(extra ? [node("unmapped-extra", "prepare", "preview-unmapped-extra", [])] : []),
  ] })
}
function publicReport(status: "failed" | "passed") {
  const failed = status === "failed"
  return { verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status,
    reasonCode: failed ? "criterion_not_met" : "criteria_met",
    criteria: failed
      ? [{ criterionId: "source-coverage", status: "failed", reasonCode: "criterion_not_met" },
        { criterionId: "finding-count", status: "passed", reasonCode: "criteria_met" }]
      : [{ criterionId: "source-coverage", status: "passed", reasonCode: "criteria_met" }],
    evidenceDigest: (failed ? "1" : "2").repeat(64), resultDigest: (failed ? "3" : "4").repeat(64),
  }
}
const scoutBindings = oldKeys.map((key, index) => ({ nodeKey: key, taskId: `${key}-task`, attemptCount: 1,
  nodeDigest: String(index + 1).repeat(64), resultDigest: String(index + 3).repeat(64),
  evidenceDigest: String(index + 5).repeat(64), reportDigest: String(index + 7).repeat(64) }))
function storedReport(status: "failed" | "passed") {
  return { ...publicReport(status), ...(status === "passed" ? { dependencyBindings: scoutBindings } : {}) }
}
function bOnlyDelta() {
  const report = publicReport("failed")
  return { verified: false, report: { ...report, criteria: report.criteria.slice(0, 1),
    resultDigest: publicReport("passed").resultDigest } }
}
function loadedGraph(old: TaskGraphSnapshot, extraRetained: boolean): LoadedGraph {
  const tasks = new Map<string, LoadedGraph["tasks"] extends ReadonlyMap<string, infer T> ? T : never>()
  for (const scoutKey of oldKeys) tasks.set(`${scoutKey}-task`, { id: `${scoutKey}-task`, status: "completed", role: "scout",
    taskType: "job_discovery", failureReason: null, attemptCount: 1, result: { status: "completed", structuredResult: { role: "scout" } } } as never)
  tasks.set("old-analyst-task", { id: "old-analyst-task", status: "failed", role: "analyst", taskType: "job_analysis",
    failureReason: "task_graph_verification_failed", attemptCount: 1,
    result: { status: "completed", structuredResult: { role: "analyst", findings: [] }, taskGraphVerificationReport: storedReport("failed") } } as never)
  tasks.set("old-repair-task", { id: "old-repair-task", status: "completed", role: "analyst", taskType: "job_analysis",
    failureReason: null, attemptCount: 1,
    result: { status: "completed", structuredResult: { role: "analyst", findings: [] }, taskGraphVerificationReport: storedReport("passed"),
      taskGraphRepairReceipt: { schemaVersion: TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION, graphRootTaskId: scope.rootTaskId,
        targetNodeKey: "old-analyst", targetTaskId: "old-analyst-task", criterionIds: ["source-coverage"],
        repairNodeKey: "old-repair", repairTaskId: "old-repair-task", verifierVersion: TASK_GRAPH_VERIFIER_VERSION,
        evidenceDigest: publicReport("passed").evidenceDigest } } } as never)
  if (extraRetained) {
    tasks.set("retained-node-task", { id: "retained-node-task", status: "queued", role: "prepare", taskType: "prepare",
      failureReason: null, attemptCount: 0, result: null } as never)
  }
  const sourceInputCheckpointByNodeKey = new Map(old.nodes.map(node => [node.key, { inputThroughSequence: 4n }] as const))
  return { rootTaskId: scope.rootTaskId, snapshot: old, item: { id: taskGraphItemId(scope.rootTaskId), revision: 5, content: old, createdAt: new Date(0) },
    state: { revision: 5 } as never, tasks, discoveryTurnEligibility: "ordinary", currentInputCheckpoint: { inputThroughSequence: 10n },
    sourceInputCheckpointByNodeKey }
}
function fixture(options: { extraRetained?: boolean; extraProposal?: boolean; weakContract?: boolean } = {}) {
  const old = snapshot(options.extraRetained), preview = previewSnapshot(old, options.extraProposal, options.weakContract)
  const proposalNodes = preview.nodes.filter(value => freshKeys.includes(value.key) || value.key === "fresh-analyst"
    || options.extraProposal && value.key === "unmapped-extra")
  const proposal = { expectedRevision: 5, nodes: proposalNodes.map(({ depth: _depth, taskId: _taskId, verificationDisposition: _disposition, ...value }) => value) }
  const input = { scope, proposal, templates, verificationRequirements: requirements } as TaskGraphScheduleInput
  const nodes = preview.nodes.map(value => ({ key: value.key, taskId: value.taskId, templateId: value.templateId,
    dependsOn: value.dependsOn, verification: value.verification, verificationDisposition: value.verificationDisposition,
    ...(value.repairOf ? { repairOf: value.repairOf } : {}) }))
  const reconciliation = { originalInputId: "root-input", currentRevision: 5, decisionStepId: scope.stepId,
    decisionStepOrdinal: 1, decisionStepAttempt: 1, decisionInputThroughSequence: 10n, agendaPlanRevision: 5,
    lastReconciledInputThroughSequence: 4n, unresolvedInputs: [{ id: "steer-input", acceptedSequence, status: "consumed",
      consumedByStepId: scope.stepId, consumingOrdinal: 1 }] }
  const receipt = { schemaVersion: "agent-harness.v2.plan-reconciliation.v1", sessionId: scope.sessionId, turnId: scope.turnId,
    rootTaskId: scope.rootTaskId, stepId: scope.stepId, decision: "revise", observedRevision: 5, resultingRevision: 6,
    steerInputIds: ["steer-input"], inputCheckpoint: { throughSequence: "10" } } as const
  const prepared = { scope, callId: "plan-call", decision: "revise" as const, expectedRevision: 5, resultingRevision: 6,
    steerInputIds: ["steer-input"], inputThroughSequence: 10n,
    idempotencyKey: steeringReconciliationIdempotencyKey(scope, "plan-call")!, receipt } satisfies PreparedSteeringReconciliation
  const loaded = loadedGraph(old, options.extraRetained ?? false)
  mocks.readState.mockResolvedValue(reconciliation)
  mocks.assertCall.mockResolvedValue(9n)
  mocks.loadGraph.mockResolvedValue(loaded)
  mocks.verifyScouts.mockResolvedValue({ projections: new Map(), bindings: scoutBindings, jobDescriptionWitnesses: new Map() })
  mocks.reverifyFailure.mockResolvedValue({ verified: false, report: publicReport("failed") })
  mocks.verifyRepair.mockResolvedValue({ verified: true, report: publicReport("passed") })
  return { input, nodes, prepared, preview, loaded, reconciliation }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.proveRepair.mockReset()
})

describe("fresh plan objective coverage after an exact consumed steer", () => {
  it("keeps all requirements using one fully rebound fresh Scout→Analyst group", async () => {
    const value = fixture()
    const result = await evaluateTaskGraphFreshPlanObjectiveCoverage({ client: {} as never, input: value.input, nodes: value.nodes,
      provenance: { currentInputCheckpoint: { inputThroughSequence: 10n } }, prepared: value.prepared, snapshot: value.preview })
    expect(result).toEqual({ status: "covered" })
    expect(mocks.assertCall).toHaveBeenCalledOnce()
    expect(mocks.verifyScouts).toHaveBeenCalledOnce()
    expect(mocks.reverifyFailure).toHaveBeenCalledOnce()
    expect(mocks.verifyRepair).toHaveBeenCalledOnce()
    expect(mocks.proveRepair).not.toHaveBeenCalled()
  })

  it("keeps candidate count when the independently verified historical repair covered only the missing group", async () => {
    const value = fixture(), delta = bOnlyDelta(), client = {} as never
    mocks.verifyRepair.mockResolvedValue(delta)
    mocks.proveRepair.mockResolvedValue({ current: false, inputThroughSequence: 4n,
      evidence: { verified: true, report: publicReport("passed") } })
    await expect(evaluateTaskGraphFreshPlanObjectiveCoverage({ client, input: value.input, nodes: value.nodes,
      provenance: { currentInputCheckpoint: { inputThroughSequence: 10n } }, prepared: value.prepared, snapshot: value.preview }))
      .resolves.toEqual({ status: "covered" })
    expect(mocks.proveRepair).toHaveBeenCalledExactlyOnceWith(client, {
      phase: "readback", scope, graph: value.loaded, node: value.loaded.snapshot!.nodes[3], attemptCount: 1, delta,
      scouts: { projections: new Map(), bindings: scoutBindings, jobDescriptionWitnesses: new Map() },
    })
  })

  it.each([
    ["unavailable", undefined],
    ["still current", { current: true, inputThroughSequence: 4n, evidence: { verified: true, report: publicReport("passed") } }],
    ["wrong prior input", { current: false, inputThroughSequence: 5n, evidence: { verified: true, report: publicReport("passed") } }],
    ["changed proof", { current: false, inputThroughSequence: 4n,
      evidence: { verified: true, report: { ...publicReport("passed"), evidenceDigest: "a".repeat(64) } } }],
  ])("rejects a historical delta with %s recomputation", async (_case, proof) => {
    const value = fixture()
    mocks.verifyRepair.mockResolvedValue(bOnlyDelta())
    mocks.proveRepair.mockResolvedValue(proof)
    await expect(evaluateTaskGraphFreshPlanObjectiveCoverage({ client: {} as never, input: value.input, nodes: value.nodes,
      provenance: { currentInputCheckpoint: { inputThroughSequence: 10n } }, prepared: value.prepared, snapshot: value.preview }))
      .rejects.toMatchObject({ code: "task_graph_fresh_plan_objective_coverage_unavailable" })
  })

  it("does not run historical proof reads without a server-prepared reconciliation", async () => {
    const value = fixture()
    await expect(evaluateTaskGraphFreshPlanObjectiveCoverage({ client: {} as never, input: value.input, nodes: value.nodes,
      provenance: { currentInputCheckpoint: { inputThroughSequence: 10n } }, snapshot: value.preview })).resolves.toBeNull()
    expect(mocks.readState).not.toHaveBeenCalled()
    expect(mocks.loadGraph).not.toHaveBeenCalled()
  })

  it("rejects a receipt whose checkpoint differs from the prepared current cursor", async () => {
    const value = fixture()
    const prepared = { ...value.prepared, receipt: { ...value.prepared.receipt, inputCheckpoint: { throughSequence: "9" } } }
    await expect(evaluateTaskGraphFreshPlanObjectiveCoverage({ client: {} as never, input: value.input, nodes: value.nodes,
      provenance: { currentInputCheckpoint: { inputThroughSequence: 10n } }, prepared, snapshot: value.preview }))
      .rejects.toMatchObject({ code: "task_graph_fresh_plan_objective_coverage_unavailable" })
    expect(mocks.assertCall).not.toHaveBeenCalled()
  })

  it("keeps the original denial when the plan includes an unmapped node", async () => {
    const value = fixture({ extraProposal: true })
    await expect(evaluateTaskGraphFreshPlanObjectiveCoverage({ client: {} as never, input: value.input, nodes: value.nodes,
      provenance: { currentInputCheckpoint: { inputThroughSequence: 10n } }, prepared: value.prepared, snapshot: value.preview })).resolves.toBeNull()
    expect(mocks.readState).not.toHaveBeenCalled()
  })

  it("keeps the original denial when the fresh Analyst weakens the old coverage percentage", async () => {
    const value = fixture({ weakContract: true })
    await expect(evaluateTaskGraphFreshPlanObjectiveCoverage({ client: {} as never, input: value.input, nodes: value.nodes,
      provenance: { currentInputCheckpoint: { inputThroughSequence: 10n } }, prepared: value.prepared, snapshot: value.preview })).resolves.toBeNull()
    expect(mocks.loadGraph).toHaveBeenCalledOnce()
    expect(mocks.verifyScouts).not.toHaveBeenCalled()
  })

  it("fails closed when another retained node depends on an excluded old Scout", async () => {
    const value = fixture({ extraRetained: true })
    await expect(evaluateTaskGraphFreshPlanObjectiveCoverage({ client: {} as never, input: value.input, nodes: value.nodes,
      provenance: { currentInputCheckpoint: { inputThroughSequence: 10n } }, prepared: value.prepared, snapshot: value.preview }))
      .rejects.toMatchObject({ code: "task_graph_fresh_plan_objective_coverage_unavailable" })
    expect(mocks.verifyRepair).toHaveBeenCalledOnce()
  })

  it("detects a transitive retained path to an excluded old Scout", () => {
    const graph = { nodes: [
      { key: "retained-parent", dependsOn: [oldKeys[0]!] },
      { key: "retained-child", dependsOn: ["retained-parent"] },
    ] } as unknown as TaskGraphSnapshot
    expect(retainedSourceReference(graph, new Set(oldKeys), new Set())).toBe(true)
    expect(retainedSourceReference({ nodes: [] } as unknown as TaskGraphSnapshot, new Set(oldKeys), new Set())).toBe(false)
  })

  it("fails closed when the persisted repair dependency bindings differ from reverified Scouts", async () => {
    const value = fixture()
    const repair = value.loaded.tasks.get("old-repair-task")!
    const result = repair.result as Row
    result.taskGraphVerificationReport = { ...storedReport("passed"), dependencyBindings: scoutBindings.map(binding =>
      binding.nodeKey === oldKeys[0] ? { ...binding, taskId: "other-task" } : binding) }
    await expect(evaluateTaskGraphFreshPlanObjectiveCoverage({ client: {} as never, input: value.input, nodes: value.nodes,
      provenance: { currentInputCheckpoint: { inputThroughSequence: 10n } }, prepared: value.prepared, snapshot: value.preview }))
      .rejects.toMatchObject({ code: "task_graph_fresh_plan_objective_coverage_unavailable" })
  })
})
