import { beforeEach, describe, expect, it, vi } from "vitest"
import { hashContent } from "@jobcopilot/shared"

import { TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION } from "./task-graph-command-port.js"
import { TASK_GRAPH_FINAL_SUMMARY_BINDING } from "./task-graph-final-summary-binding.js"
import { taskGraphItemId } from "./task-graph-snapshot.js"
import type { AtomicTurnCompletionInput } from "../turns/turn-engine-types.js"
import { buildCompletedObjectiveShortlist, lockCurrentObjectiveShortlistJobMaterial, readCompletedObjectiveShortlist } from "./objective-verified-shortlist-proof.js"

const mocks = vi.hoisted(() => ({ graph: vi.fn(), analyst: vi.fn(), job: vi.fn(), scheduledMaterial: vi.fn() }))
vi.mock("./task-graph-pg-state.js", () => ({ loadTaskGraph: mocks.graph }))
vi.mock("./scheduled-draft-candidate-analyst-proof.js", () => ({ hasScheduledDraftMembershipRequirement: () => true, readScheduledDraftAnalystProof: mocks.analyst }))
vi.mock("./scheduled-draft-job-material.js", () => ({ scheduledDraftJobMaterialDigest: mocks.scheduledMaterial }))
vi.mock("../tools/read-data-source.js", () => ({ createPostgresReadToolDataSource: () => ({ getJob: mocks.job }) }))

const owner = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1" }
const source = { sessionId: owner.sessionId, sourceTurnId: owner.turnId, rootTaskId: owner.rootTaskId,
  graphItemId: taskGraphItemId(owner.rootTaskId), graphRevision: 7 }
const terminalEventId = "turn:turn-1:event:turn-completed"
const finalItemId = "final-item-1"
const nodes = ["scout", "analyst", "scout", "analyst"].map((role, index) => ({
  key: role + "-" + index, taskId: "task-" + index, templateId: role,
  verificationDisposition: "typed", verification: { role }, dependsOn: role === "scout" ? [] : ["scout-" + (index - 1)],
}))
const finalContent = { text: "Objective complete", taskGraphSources: {
  schemaVersion: "agent-harness.v2.task-graph-sources.v1", graphRevision: source.graphRevision,
  sources: nodes.map((node, nodeIndex) => ({ nodeIndex, role: node.templateId, taskStatus: "completed", resultState: "valid", roleResultStatus: "completed" })),
} }
const terminal = {
  finalItemId, finalContent,
  [TASK_GRAPH_FINAL_SUMMARY_BINDING]: { graphItemId: source.graphItemId, rootTaskId: source.rootTaskId, graphRevision: source.graphRevision,
    members: nodes.map((node, nodeIndex) => ({ nodeIndex, nodeKey: node.key, taskId: node.taskId, role: node.templateId,
      kind: "business", taskStatus: "completed" })) },
} as unknown as AtomicTurnCompletionInput

function graph() {
  const snapshot = { nodes }
  const tasks = new Map(nodes.map(node => [node.taskId, { id: node.taskId, role: node.templateId, taskType: node.templateId,
    attemptCount: 1, status: "completed", failureReason: null, allowedActions: ["jobs.get"],
    expectedOutputSchema: { role: node.templateId }, result: { completed: true } }]))
  return { rootTaskId: owner.rootTaskId, item: { id: source.graphItemId, revision: source.graphRevision, content: snapshot },
    snapshot, tasks, state: { revision: source.graphRevision, nodes: nodes.map(node => ({ ...node, status: "completed" })) },
    discoveryTurnEligibility: "ordinary" }
}

function job(id: string) {
  return { id, company: "Synthetic company", role: "Engineer", location: "Dublin", url: null, source: null,
    salary: null, description: "Synthetic description", keywords: null, status: "saved", score: null }
}

function jobIdAt(index: number): string { return "2a64d763-db52-4674-8cf1-00000000000" + index }

function analystProof(index: number, jobId = jobIdAt(index), score = 10 - index) {
  const node = nodes[index]!
  return { result: { findings: [{ jobId, score, evidenceIds: ["read:job:" + jobId] }] },
    binding: { nodeKey: node.key, taskId: node.taskId, attemptCount: 1, scouts: [{ taskId: nodes[index - 1]!.taskId }] },
    materialDigests: new Map([[jobId, "observed:" + jobId]]) }
}

function fixture() {
  const query = vi.fn()
  return { query, client: { query } as unknown as Parameters<typeof buildCompletedObjectiveShortlist>[0] }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.graph.mockResolvedValue(graph())
  mocks.analyst.mockImplementation(async (_client, _scope, _snapshot, node) => analystProof(nodes.findIndex(candidate => candidate.key === node.key)))
  mocks.job.mockImplementation(async (_userId, id) => job(id))
  mocks.scheduledMaterial.mockImplementation(row => "observed:" + row.id)
})

describe("completed Objective shortlist proof", () => {
  it("binds two independent Analyst proof results and restores the same receipt from an exact completed source", async () => {
    const { client, query } = fixture()
    const receipt = await buildCompletedObjectiveShortlist(client, owner, terminal, terminalEventId)
    const { status: _status, score: _score, ...jobMaterial } = job(jobIdAt(1))
    expect(receipt?.authority).toMatchObject({ userId: owner.userId, source, terminalEventId, finalItemId })
    expect(receipt?.candidates).toMatchObject([
      { jobId: jobIdAt(1), score: 9, materialDigest: hashContent(jobMaterial), analyst: { taskId: "task-1" } },
      { jobId: jobIdAt(3), score: 7, analyst: { taskId: "task-3" } },
    ])
    query.mockResolvedValue({ rows: [{ terminalEventId, finalItemId, finalContent, payload: receipt }] })
    await expect(readCompletedObjectiveShortlist(client, owner.userId, source)).resolves.toEqual(receipt)
    const [sql, parameters] = query.mock.calls[0]!
    expect(sql).toContain('receipt."causationId" = terminal."id"')
    expect(sql).toContain('completed."payload" = jsonb_build_object')
    expect(parameters.slice(0, 4)).toEqual([owner.turnId, owner.sessionId, owner.userId, owner.rootTaskId])
    expect(mocks.graph.mock.calls.every(([, scope, lock]) => scope.userId === owner.userId && lock === false)).toBe(true)
  })

  it("rejects a changed locked digest after the receipt and first current material read both pass", async () => {
    const { client, query } = fixture()
    const receipt = await buildCompletedObjectiveShortlist(client, owner, terminal, terminalEventId)
    if (!receipt) throw new Error("expected valid Objective shortlist")
    query.mockResolvedValueOnce({ rows: [{ terminalEventId, finalItemId, finalContent, payload: receipt }] })
    await expect(readCompletedObjectiveShortlist(client, owner.userId, source)).resolves.toEqual(receipt)

    const material = receipt.candidates.map(({ jobId }) => {
      const { status: _status, score: _score, ...fields } = job(jobId)
      return fields
    })
    query.mockResolvedValueOnce({ rows: [material[0], { ...material[1], description: "edited after first read" }] })
    await expect(lockCurrentObjectiveShortlistJobMaterial(client, owner.userId, receipt.candidates)).resolves.toBe(false)
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining("FOR SHARE SKIP LOCKED"),
      [owner.userId, receipt.candidates.map(({ jobId }) => jobId)])
  })

  it("denies stale graph, changed terminal evidence, and changed raw Job material", async () => {
    const { client, query } = fixture()
    const payload = await buildCompletedObjectiveShortlist(client, owner, terminal, terminalEventId)
    const row = { terminalEventId, finalItemId, finalContent, payload }
    query.mockResolvedValueOnce({ rows: [{ ...row, finalContent: { text: "drift" } }] })
    await expect(readCompletedObjectiveShortlist(client, owner.userId, source)).resolves.toBeNull()
    query.mockResolvedValue({ rows: [row] })
    await expect(readCompletedObjectiveShortlist(client, owner.userId, { ...source, graphRevision: 6 })).resolves.toBeNull()
    mocks.job.mockImplementation(async (_owner, id) => ({ ...job(id), description: "changed current source" }))
    await expect(readCompletedObjectiveShortlist(client, owner.userId, source)).resolves.toBeNull()
  })

  it("excludes missing Analyst evidence and rejects conflicting duplicate Job authority", async () => {
    const { client } = fixture()
    mocks.analyst.mockResolvedValueOnce(null)
    await expect(buildCompletedObjectiveShortlist(client, owner, terminal, terminalEventId)).resolves.toBeNull()
    mocks.analyst.mockImplementation(async (_client, _scope, _snapshot, node) => analystProof(nodes.findIndex(candidate => candidate.key === node.key), jobIdAt(1)))
    await expect(buildCompletedObjectiveShortlist(client, owner, terminal, terminalEventId)).resolves.toBeNull()
    expect(mocks.job).not.toHaveBeenCalled()
  })


  it("uses the committed effective Analysts and retains two candidates with an unrelated historical failure", async () => {
    const { client } = fixture()
    const value = graph()
    const old = { ...nodes[0]!, key: "scout-old", taskId: "task-old" }
    const snapshot = { nodes: [...nodes, old] }
    value.tasks.set(old.taskId, { ...value.tasks.get("task-0")!, id: old.taskId, status: "failed", failureReason: null })
    mocks.graph.mockResolvedValueOnce({ ...value, snapshot, item: { ...value.item, content: snapshot },
      state: { ...value.state, nodes: [...value.state.nodes, { ...old, status: "failed" }] } })
    const binding = terminal[TASK_GRAPH_FINAL_SUMMARY_BINDING]!
    const terminalAfterReplan = {
      ...terminal,
      finalContent: { ...finalContent, taskGraphSources: {
        ...finalContent.taskGraphSources, schemaVersion: "agent-harness.v2.task-graph-sources.v2", historicalNodeIndices: [4],
      } },
      [TASK_GRAPH_FINAL_SUMMARY_BINDING]: { ...binding, members: [...binding.members!, { kind: "historical", nodeIndex: 4,
        nodeKey: old.key, taskId: old.taskId, role: "scout", templateId: "scout", taskType: "scout", taskStatus: "failed" }] },
    } as AtomicTurnCompletionInput
    await expect(buildCompletedObjectiveShortlist(client, owner, terminalAfterReplan, terminalEventId)).resolves.toMatchObject({
      candidates: [{ jobId: jobIdAt(1) }, { jobId: jobIdAt(3) }],
    })
    expect(mocks.analyst).toHaveBeenCalledTimes(2)
  })


  it("uses a repaired Analyst only when its resolved target and current receipt agree", async () => {
    const { client } = fixture(), value = graph()
    const old = { ...nodes[3]!, key: "analyst-old", taskId: "task-old" }
    const repairOf = { graphRootTaskId: owner.rootTaskId, nodeKey: old.key, taskId: old.taskId, criterionIds: ["membership"] }
    const repairNode = { ...nodes[3]!, repairOf, verification: { role: "analyst", criteria: [{ id: "membership" }] } }
    const ordered = [...nodes.slice(0, 3), old, repairNode], snapshot = { nodes: ordered }
    const report = { verifierVersion: "agent-harness.v2.task-graph-verifier.v1", status: "passed", reasonCode: "criteria_met",
      criteria: [{ criterionId: "membership", status: "passed", reasonCode: "criteria_met" }],
      evidenceDigest: "a".repeat(64), resultDigest: "b".repeat(64) }
    const receipt = { schemaVersion: TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION, verifierVersion: report.verifierVersion,
      graphRootTaskId: owner.rootTaskId, targetNodeKey: old.key, targetTaskId: old.taskId, criterionIds: ["membership"],
      repairNodeKey: repairNode.key, repairTaskId: repairNode.taskId, evidenceDigest: report.evidenceDigest }
    const repairTask = value.tasks.get(repairNode.taskId)!
    value.tasks.set(old.taskId, { ...repairTask, id: old.taskId, status: "failed" })
    value.tasks.set(repairNode.taskId, { ...repairTask, result: Object.assign(repairTask.result, {
      taskGraphVerificationReport: report, taskGraphRepairReceipt: receipt,
    }) })
    const repairedGraph = { ...value, snapshot, item: { ...value.item, content: snapshot },
      state: { ...value.state, repairSatisfiedNodeKeys: [old.key],
        nodes: ordered.map(node => ({ ...node, status: value.tasks.get(node.taskId)!.status })) } }
    mocks.graph.mockResolvedValue(repairedGraph)
    const binding = terminal[TASK_GRAPH_FINAL_SUMMARY_BINDING]!
    const repairedTerminal = {
      ...terminal,
      finalContent: { ...finalContent, taskGraphSources: {
        ...finalContent.taskGraphSources, sources: finalContent.taskGraphSources.sources.map(row => row.nodeIndex === 3 ? { ...row, nodeIndex: 4 } : row),
      } },
      [TASK_GRAPH_FINAL_SUMMARY_BINDING]: { ...binding, members: [
        ...binding.members!.slice(0, 3), { kind: "historical", nodeIndex: 3, nodeKey: old.key, taskId: old.taskId, role: "analyst",
          templateId: "analyst", taskType: "analysis", taskStatus: "failed" }, { ...binding.members![3]!, nodeIndex: 4 },
      ] },
    } as AtomicTurnCompletionInput
    await expect(buildCompletedObjectiveShortlist(client, owner, repairedTerminal, terminalEventId)).resolves.toMatchObject({
      candidates: [{ jobId: jobIdAt(1) }, { jobId: jobIdAt(3) }],
    })
    expect(mocks.analyst).toHaveBeenLastCalledWith(expect.anything(), owner, snapshot, repairNode, { repairOf, receipt })
    mocks.graph.mockResolvedValueOnce({ ...repairedGraph, state: { ...repairedGraph.state, repairSatisfiedNodeKeys: [] } })
    await expect(buildCompletedObjectiveShortlist(client, owner, repairedTerminal, terminalEventId)).resolves.toBeNull()
  })

  it("preserves a connector failure swallowed by a lower evidence reader", async () => {
    const { query, client } = fixture(), failure = new Error("test query failure")
    query.mockRejectedValueOnce(failure)
    mocks.analyst.mockImplementationOnce(async observed => {
      await observed.query("test proof query").catch(() => undefined)
      return null
    })
    await expect(buildCompletedObjectiveShortlist(client, owner, terminal, terminalEventId)).rejects.toBe(failure)
  })
})
