import { describe, expect, it, vi } from "vitest"
import { OBJECTIVE_VERIFIED_SHORTLIST_SCHEMA, TASK_GRAPH_SCHEMA_VERSION } from "@jobcopilot/agent-protocol"
import { hashContent } from "@jobcopilot/shared"

import { canonicalTaskGraphItemId } from "./final-task-graph-source-detail"
import { readCompletedObjectiveShortlist, readCompletedObjectiveShortlistForWorkbench } from "./objective-verified-shortlist-source"

const userId = "owner-1", sessionId = "session-1", sourceTurnId = "turn-1", rootTaskId = "root-1"
const source = { sessionId, sourceTurnId, rootTaskId, graphItemId: canonicalTaskGraphItemId(rootTaskId), graphRevision: 7 }
const terminalEventId = "turn:turn-1:event:turn-completed", finalItemId = "final-item-1", finalContent = { text: "Final" }
const graphContent = { schemaVersion: TASK_GRAPH_SCHEMA_VERSION, nodes: [
  { key: "scout", templateId: "scout", goal: "Find", successCriteria: ["Verify"], taskId: "child-1", dependsOn: [], depth: 1 },
  { key: "analyst", templateId: "analyst", goal: "Rank", successCriteria: ["Compare"], taskId: "child-2", dependsOn: ["scout"], depth: 1 },
] }
const evidence = graphContent.nodes.map(node => ({
  id: node.taskId, attemptCount: 1, role: node.templateId, taskType: node.templateId,
  status: "completed", failureReason: null, result: { proof: "PRIVATE_CHILD_PROOF" }, allowedActions: ["jobs.get"], expectedOutputSchema: { role: node.templateId },
}))
const rows = evidence.map(task => ({ ...task, sessionId, turnId: sourceTurnId, rootTaskId, parentTaskId: rootTaskId,
}))
const jobs = ["job-1", "job-2"].map((id, index) => ({
  id, company: index === 0 ? "Aster Labs" : "Beacon Labs", role: index === 0 ? "Systems Engineer" : "Data Analyst",
  location: index === 0 ? "Dublin" : null, url: null, source: null,
  salary: null, description: "PRIVATE_JOB_SOURCE", keywords: null,
}))
const row = { terminalEventId, finalItemId, finalContent, graphContent, payload: {
  schemaVersion: OBJECTIVE_VERIFIED_SHORTLIST_SCHEMA,
  authority: { userId, source, terminalEventId, finalItemId, finalEvidenceDigest: hashContent(finalContent).slice(7),
    graphDigest: hashContent({ snapshot: graphContent, evidence }).slice(7) },
  candidates: jobs.map(({ id }, index) => ({ jobId: id, score: 9 - index, materialDigest: hashContent(jobs[index]),
    analyst: { nodeKey: "analyst", taskId: "child-2", attemptCount: 1, proofDigest: "f".repeat(64) } })),
} }

function fixture() {
  const $queryRaw = vi.fn().mockResolvedValue([row])
  const subAgentTask = { findMany: vi.fn().mockResolvedValue(rows) }
  const job = { findMany: vi.fn().mockResolvedValue(jobs) }
  return { $queryRaw, subAgentTask, job, client: { $queryRaw, subAgentTask, job } as unknown as Parameters<typeof readCompletedObjectiveShortlist>[0] }
}

describe("Web completed Objective shortlist source", () => {
  it("derives only the safe owned shortlist from independently scoped durable fields", async () => {
    const f = fixture()
    await expect(readCompletedObjectiveShortlist(f.client, userId, source)).resolves.toEqual({
      schemaVersion: 1, status: "completed", failures: [], items: [
        { jobId: "job-1", score: 9, evidenceIds: ["read:job:job-1"] },
        { jobId: "job-2", score: 8, evidenceIds: ["read:job:job-2"] },
      ],
    })
    const [parts, ...params] = f.$queryRaw.mock.calls[0]!
    expect(parts.join("?")).toContain('receipt."causationId" = terminal."id"')
    expect(parts.join("?")).toContain('graph."revision"')
    expect(params).toEqual(expect.arrayContaining([userId, sessionId, sourceTurnId, rootTaskId, source.graphItemId, 7]))
    expect(f.job.findMany.mock.calls[0]?.[0].where).toEqual({ userId, id: { in: ["job-1", "job-2"] } })
  })

  it("projects only Job labels from the same material-verified rows, in shortlist order", async () => {
    const f = fixture()
    f.job.findMany.mockResolvedValueOnce([...jobs].reverse())
    await expect(readCompletedObjectiveShortlistForWorkbench(f.client, userId, source)).resolves.toEqual({
      result: { schemaVersion: 1, status: "completed", failures: [], items: [
        { jobId: "job-1", score: 9, evidenceIds: ["read:job:job-1"] },
        { jobId: "job-2", score: 8, evidenceIds: ["read:job:job-2"] },
      ] },
      jobLabels: [
        { jobId: "job-1", role: "Systems Engineer", company: "Aster Labs", location: "Dublin" },
        { jobId: "job-2", role: "Data Analyst", company: "Beacon Labs" },
      ],
    })
    expect(f.job.findMany).toHaveBeenCalledExactlyOnceWith({
      where: { userId, id: { in: ["job-1", "job-2"] } },
      select: { id: true, company: true, role: true, location: true, url: true, source: true,
        salary: true, description: true, keywords: true },
    })
  })

  it("keeps the existing verified options when a material-verified label contains unsafe text", async () => {
    const f = fixture()
    const [first, second] = jobs
    const unsafe = { ...first, company: "contact@example.invalid" }
    f.job.findMany.mockResolvedValue([unsafe, second])
    f.$queryRaw.mockResolvedValue([{ ...row, payload: { ...row.payload, candidates: [
      { ...row.payload.candidates[0], materialDigest: hashContent(unsafe) }, row.payload.candidates[1],
    ] } }])

    const view = await readCompletedObjectiveShortlistForWorkbench(f.client, userId, source)
    const selection = await readCompletedObjectiveShortlist(f.client, userId, source)
    expect(selection?.items.map(item => item.jobId)).toEqual(["job-1", "job-2"])
    expect(view).toEqual({ result: selection })
  })

  it("can recheck an attested location-aware source without changing the Workbench parser", async () => {
    const f = fixture()
    const pinned = { ...graphContent, rootSuccessCriteria: ["Review local matches"], nodes: [
      { ...graphContent.nodes[0], verification: { version: 2, role: "scout",
        criteria: [{ check: { kind: "candidate_location_in", locations: ["Dublin"] } }] } },
      graphContent.nodes[1],
    ] }
    f.$queryRaw.mockResolvedValueOnce([{ ...row, graphContent: pinned, payload: { ...row.payload, authority: {
      ...row.payload.authority, graphDigest: hashContent({ snapshot: pinned, evidence }).slice(7),
    } } }])
    await expect(readCompletedObjectiveShortlist(f.client, userId, source)).resolves.toMatchObject({ status: "completed" })
  })

  it("denies missing terminal, foreign owner, stale graph, and changed child evidence", async () => {
    const f = fixture()
    f.$queryRaw.mockResolvedValueOnce([])
    await expect(readCompletedObjectiveShortlist(f.client, userId, source)).resolves.toBeNull()
    await expect(readCompletedObjectiveShortlist(f.client, "other-owner", source)).resolves.toBeNull()
    await expect(readCompletedObjectiveShortlist(f.client, userId, { ...source, graphRevision: 6 })).resolves.toBeNull()
    f.subAgentTask.findMany.mockResolvedValueOnce([rows[0], { ...rows[1], result: { proof: "changed" } }])
    await expect(readCompletedObjectiveShortlist(f.client, userId, source)).resolves.toBeNull()
    expect(f.job.findMany).not.toHaveBeenCalled()
  })

  it("denies missing and changed owned Job material", async () => {
    const f = fixture()
    f.job.findMany.mockResolvedValueOnce(jobs.slice(1))
    await expect(readCompletedObjectiveShortlist(f.client, userId, source)).resolves.toBeNull()
    f.job.findMany.mockResolvedValueOnce([jobs[0], { ...jobs[1], description: "changed" }])
    await expect(readCompletedObjectiveShortlist(f.client, userId, source)).resolves.toBeNull()
    f.job.findMany.mockResolvedValueOnce([jobs[0], { ...jobs[1], location: "Cork" }])
    await expect(readCompletedObjectiveShortlistForWorkbench(f.client, userId, source)).resolves.toBeNull()
    await expect(readCompletedObjectiveShortlistForWorkbench(f.client, "other-owner", source)).resolves.toBeNull()
  })
})
