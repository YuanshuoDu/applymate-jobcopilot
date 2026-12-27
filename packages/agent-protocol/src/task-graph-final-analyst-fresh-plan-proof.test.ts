import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { parseTaskGraphFinalAnalystFreshPlanProofPositions, taskGraphFinalAnalystFreshPlanFactsInput,
  sameTaskGraphFinalAnalystFreshPlanContracts, taskGraphFinalAnalystFreshPlanProofInput } from "./task-graph-final-analyst-fresh-plan-proof.js"

const root = "root-1"
const digest = (value: string) => createHash("sha256").update(value).digest("hex")
const canonical = (value: unknown): string => Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
  : value && typeof value === "object" ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`
    : JSON.stringify(value)!
const digestObject = (value: unknown) => digest(canonical(value))
const coverage = (keys: string[]) => ({ schemaVersion: "agent-harness.v2.task-graph-verification.v1", role: "analyst",
  criteria: [{ id: "grouped", check: { kind: "findings_cover_each_scout_candidates_gte", dependencyNodeKeys: keys, minimumPercent: 50 } }] })
const scoutContract = { schemaVersion: "agent-harness.v2.task-graph-verification.v1", role: "scout",
  criteria: [{ id: "count", check: { kind: "candidate_count_gte", minimum: 4 } }] }
const node = (key: string, taskId: string, templateId: string, verification: unknown, dependsOn: string[], repairOf?: unknown) => ({
  key, taskId, templateId, goal: `${key} goal`, successCriteria: ["verified"], dependsOn, depth: 1,
  verificationDisposition: "typed", verification, ...(repairOf === undefined ? {} : { repairOf }),
})
const order = {
  originalNodeIndex: 2, repairNodeIndex: 3, replacementNodeIndex: 6,
  scoutRemap: [{ originalNodeIndex: 0, freshNodeIndex: 4 }, { originalNodeIndex: 1, freshNodeIndex: 5 }], admissionDigest: "a".repeat(64),
}

function fixture() {
  const oldKeys = ["scout-z", "scout-a"], freshKeys = ["fresh-z", "fresh-a"]
  const original = node("old-analyst", "old-analyst-task", "analyst", coverage(oldKeys), oldKeys)
  const repair = node("repair", "repair-task", "analyst", coverage(oldKeys), oldKeys,
    { graphRootTaskId: root, nodeKey: original.key, taskId: original.taskId, criterionIds: ["grouped"] })
  const replacement = node("fresh-analyst", "fresh-analyst-task", "analyst", coverage(freshKeys), freshKeys)
  const scouts = [node(oldKeys[0]!, "old-scout-z-task", "scout", scoutContract, []),
    node(oldKeys[1]!, "old-scout-a-task", "scout", scoutContract, []),
    node(freshKeys[0]!, "fresh-scout-z-task", "scout", scoutContract, []),
    node(freshKeys[1]!, "fresh-scout-a-task", "scout", scoutContract, [])]
  const graph = { nodes: [...scouts.slice(0, 2), original, repair, ...scouts.slice(2), replacement] }
  const reports = new Map<string, Record<string, unknown>>()
  const scoutRows = graph.nodes.filter(row => row.templateId === "scout")
  for (const row of scoutRows) {
    const report = { verifierVersion: "agent-harness.v2.task-graph-verifier.v1", status: "passed", reasonCode: "criteria_met",
      criteria: [{ criterionId: "count", status: "passed", reasonCode: "criteria_met" }], evidenceDigest: "b".repeat(64), resultDigest: "c".repeat(64) }
    reports.set(row.key, report)
    reports.set(row.taskId, report)
  }
  const bindingFor = (key: string) => {
    const dep = graph.nodes.find(row => row.key === key)!
    const depReport = reports.get(key)!
    return { nodeKey: key, taskId: dep.taskId, attemptCount: 1, nodeDigest: digestObject(dep),
      resultDigest: depReport.resultDigest, evidenceDigest: depReport.evidenceDigest, reportDigest: digestObject(depReport) }
  }
  const sortedBindings = (keys: string[]) => [...keys].sort().map(bindingFor)
  const failed = { verifierVersion: "agent-harness.v2.task-graph-verifier.v1", status: "failed", reasonCode: "criterion_not_met",
    criteria: [{ criterionId: "grouped", status: "failed", reasonCode: "criterion_not_met" }], evidenceDigest: "d".repeat(64), resultDigest: "e".repeat(64),
    dependencyBindings: sortedBindings(oldKeys) }
  const passedOld = { ...failed, status: "passed", reasonCode: "criteria_met",
    criteria: [{ criterionId: "grouped", status: "passed", reasonCode: "criteria_met" }], evidenceDigest: "f".repeat(64), resultDigest: "1".repeat(64) }
  const passedFresh = { ...passedOld, dependencyBindings: sortedBindings(freshKeys) }
  reports.set(original.taskId, failed)
  reports.set(repair.taskId, passedOld)
  reports.set(replacement.taskId, passedFresh)
  const receipt = { schemaVersion: "agent-harness.v2.task-graph-repair-receipt.v1", verifierVersion: "agent-harness.v2.task-graph-verifier.v1",
    graphRootTaskId: root, targetNodeKey: original.key, targetTaskId: original.taskId, criterionIds: ["grouped"],
    repairNodeKey: repair.key, repairTaskId: repair.taskId, evidenceDigest: passedOld.evidenceDigest }
  const tasks = graph.nodes.map(row => ({ id: row.taskId, attemptCount: 1, role: row.templateId, taskType: row.templateId === "scout" ? "job_discovery" : "job_analysis",
    status: row === original ? "failed" : "completed", failureReason: row === original ? "task_graph_verification_failed" : null,
    result: envelope(reports.get(row.taskId)!, row === repair ? receipt : undefined) }))
  return { graph, tasks, receipt }
}

function envelope(report: Record<string, unknown>, receipt?: Record<string, unknown>) {
  return { finalItemId: "final-task-item", finalText: "complete", status: "completed", stepCount: 1, toolCallCount: 1,
    structuredResult: { status: "completed" }, taskGraphVerificationReport: report, ...(receipt ? { taskGraphRepairReceipt: receipt } : {}) }
}

describe("private fresh-plan Analyst proof", () => {
  it("shares the complete authored-order contract remap with pre-execution admission", () => {
    const { graph } = fixture(), [oldZ, oldA, original, , freshZ, freshA, replacement] = graph.nodes
    expect(sameTaskGraphFinalAnalystFreshPlanContracts(original, replacement, [oldZ, oldA], [freshZ, freshA])).toBe(true)
    expect(sameTaskGraphFinalAnalystFreshPlanContracts(original, replacement, [oldA, oldZ], [freshA, freshZ])).toBe(false)
    const weakened = structuredClone(replacement)
    ;(weakened.verification as { criteria: Array<{ check: { minimumPercent: number } }> }).criteria[0]!.check.minimumPercent = 25
    expect(sameTaskGraphFinalAnalystFreshPlanContracts(original, weakened, [oldZ, oldA], [freshZ, freshA])).toBe(false)
    const mismatchedScout = structuredClone(freshA)
    ;(mismatchedScout.verification as { criteria: Array<{ check: { minimum: number } }> }).criteria[0]!.check.minimum = 3
    expect(sameTaskGraphFinalAnalystFreshPlanContracts(original, replacement, [oldZ, oldA], [freshZ, mismatchedScout])).toBe(false)
    expect(sameTaskGraphFinalAnalystFreshPlanContracts(original, replacement, [oldZ], [freshZ])).toBe(false)
  })

  it("revalidates authored remap order and lexically ordered bindings against current Scout facts", () => {
    const { graph, tasks } = fixture()
    const facts = taskGraphFinalAnalystFreshPlanFactsInput(root, graph, tasks, order, digest)
    expect(facts).toMatch(/^taskGraphFinalAnalystFreshPlanFacts:v1\0/)
    expect(taskGraphFinalAnalystFreshPlanFactsInput(root, graph, [...tasks].reverse(), order, digest)).toBe(facts)
    const wrongAttempt = structuredClone(tasks)
    const scoutTask = wrongAttempt.find(task => task.id === "fresh-scout-z-task")!
    scoutTask.attemptCount = 2
    expect(taskGraphFinalAnalystFreshPlanFactsInput(root, graph, wrongAttempt, order, digest)).toBeNull()
    const wrongDigest = structuredClone(tasks)
    const analystTask = wrongDigest.find(task => task.id === "fresh-analyst-task")!
    const report = analystTask.result.taskGraphVerificationReport as { dependencyBindings: Array<Record<string, unknown>> }
    report.dependencyBindings[1]!.nodeDigest = "9".repeat(64)
    expect(taskGraphFinalAnalystFreshPlanFactsInput(root, graph, wrongDigest, order, digest)).toBeNull()
    const stale = structuredClone(tasks)
    stale.find(task => task.id === "fresh-scout-z-task")!.status = "failed"
    expect(taskGraphFinalAnalystFreshPlanFactsInput(root, graph, stale, order, digest)).toBeNull()
  })

  it("accepts the exact failed original without optional bindings but rejects malformed bindings when present", () => {
    const { graph, tasks } = fixture()
    const original = tasks.find(task => task.id === "old-analyst-task")!
    delete (original.result.taskGraphVerificationReport as Record<string, unknown>).dependencyBindings
    expect(taskGraphFinalAnalystFreshPlanFactsInput(root, graph, tasks, order, digest)).toMatch(/^taskGraphFinalAnalystFreshPlanFacts:v1\0/)
    const malformed = structuredClone(tasks)
    const changed = malformed.find(task => task.id === "old-analyst-task")!
    ;(changed.result.taskGraphVerificationReport as Record<string, unknown>).dependencyBindings = []
    expect(taskGraphFinalAnalystFreshPlanFactsInput(root, graph, malformed, order, digest)).toBeNull()
  })

  it("rejects weakened or wrongly mapped contracts and unknown sidecar shapes", () => {
    const { graph, tasks } = fixture()
    const weak = structuredClone(graph)
    weak.nodes[6]!.verification = coverage(["fresh-z", "fresh-a"])
    ;(weak.nodes[6]!.verification as { criteria: Array<{ check: { minimumPercent: number } }> }).criteria[0]!.check.minimumPercent = 25
    expect(taskGraphFinalAnalystFreshPlanFactsInput(root, weak, tasks, order, digest)).toBeNull()
    expect(taskGraphFinalAnalystFreshPlanFactsInput(root, graph, tasks, { ...order, scoutRemap: [order.scoutRemap[0]!] }, digest)).toBeNull()
    expect(parseTaskGraphFinalAnalystFreshPlanProofPositions({ ...order, surprise: true })).toBeNull()
    expect(parseTaskGraphFinalAnalystFreshPlanProofPositions({ ...order, admissionDigest: "BAD" })).toBeNull()
  })

  it("binds private proof to final item, scope, revision and canonical selectors", () => {
    const input = { finalItemId: "final", graphRevision: 7, rootTaskId: root, userId: "owner", sessionId: "session", turnId: "turn",
      positions: order, factsDigest: "5".repeat(64) }
    const proof = taskGraphFinalAnalystFreshPlanProofInput(input)
    expect(proof).toMatch(/^taskGraphFinalAnalystFreshPlanProof:v1\0/)
    expect(taskGraphFinalAnalystFreshPlanProofInput({ ...input, turnId: "foreign" })).not.toBe(proof)
    expect(taskGraphFinalAnalystFreshPlanProofInput({ ...input, positions: { ...order, admissionDigest: "invalid" } })).toBeNull()
  })

})
