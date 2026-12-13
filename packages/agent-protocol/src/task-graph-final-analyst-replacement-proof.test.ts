import { describe, expect, it } from "vitest"
import { taskGraphFinalAnalystReplacementFactsInput, taskGraphFinalAnalystReplacementProofInput } from "./task-graph-final-analyst-replacement-proof.js"

const positions = { originalNodeIndex: 2, repairNodeIndex: 3, replacementNodeIndex: 4 }
const slots = ["scout-a", "scout-b", "original", "repair", "current"]
const rootTaskId = "owner-root"
const node = (key: string, index: number) => ({
  key, taskId: key + "-task", templateId: index < 2 ? "scout" : "analyst", verificationDisposition: "typed",
  verification: { role: index < 2 ? "scout" : "analyst" }, dependsOn: index < 2 ? [] : slots.slice(0, 2),
  ...(key === "repair" ? { repairOf: { graphRootTaskId: rootTaskId, nodeKey: "original", taskId: "original-task" } } : {}),
})
const graph = { nodes: slots.map(node) }
const evidenceDigest = "0".repeat(64), resultDigest = "1".repeat(64)
const rows = graph.nodes.map((item, index) => {
  const failed = index === 2
  const result = { status: "completed", taskGraphVerificationReport: { status: failed ? "failed" : "passed", evidenceDigest, resultDigest },
    ...(index === 3 ? { taskGraphRepairReceipt: { targetTaskId: "original-task", repairTaskId: "repair-task", graphRootTaskId: rootTaskId, evidenceDigest } } : {}) }
  return { id: item.taskId, attemptCount: 1, role: item.templateId, taskType: index < 2 ? "job_discovery" : "job_analysis",
    status: failed ? "failed" : "completed", failureReason: failed ? "task_graph_verification_failed" : null, result }
})

describe("private final Analyst replacement proof", () => {
  it("binds the historic pair, current result and both exact Scout attempts independent of row order", () => {
    const facts = (values: readonly unknown[]) => taskGraphFinalAnalystReplacementFactsInput(rootTaskId, graph, values, positions)
    const original = facts(rows)
    expect(original).toMatch(/^taskGraphFinalAnalystReplacementFacts:v1\0/)
    expect(facts([...rows].reverse())).toBe(original)
    expect(facts(rows.map((row, index) => index === 1 ? { ...row, attemptCount: 2 } : row))).not.toBe(original)
    expect(facts(rows.filter(row => row.id !== "repair-task"))).toBeNull()
    expect(facts(rows.map((row, index) => index === 2 ? { ...row, status: "completed" } : row))).toBeNull()
  })

  it("separates final item, scope, revision and memberships in the proof preimage", () => {
    const input = { finalItemId: "answer", rootTaskId, graphRevision: 7, userId: "owner", sessionId: "session", turnId: "turn",
      positions, factsDigest: "4".repeat(64) }
    const expected = taskGraphFinalAnalystReplacementProofInput(input)
    expect(expected).toMatch(/^taskGraphFinalAnalystReplacementProof:v1\0/)
    expect(taskGraphFinalAnalystReplacementProofInput({ ...input, userId: "other-owner" })).not.toBe(expected)
    expect(taskGraphFinalAnalystReplacementProofInput({ ...input, graphRevision: 8 })).not.toBe(expected)
    expect(taskGraphFinalAnalystReplacementProofInput({ ...input, positions: { ...positions, repairNodeIndex: 2 } })).toBeNull()
  })
})
