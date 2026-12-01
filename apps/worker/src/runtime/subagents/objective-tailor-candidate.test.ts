import { createHash } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { canonicalTaskGraphJson, taskGraphItemId, parseTaskGraphSnapshot, taskGraphState } from "./task-graph-snapshot.js"
import { scheduledDraftJobMaterialDigest } from "./scheduled-draft-job-material.js"
import { TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION, TASK_GRAPH_VERIFIER_VERSION } from "./task-graph-command-port.js"
import { taskGraphResultDigest } from "./task-graph-pg-verification.js"
import { ROLE_RESULT_SCHEMA, validateRoleResult } from "./role-results.js"
import type { ScheduledDraftAnalystProof } from "./scheduled-draft-candidate-analyst-proof.js"
import { buildObjectiveTailorCandidateCatalog, resolveObjectiveTailorCandidate, revalidateObjectiveTailorCandidateWitness } from "./objective-tailor-candidate.js"
import { bindObjectiveTailorCandidateWitness } from "./objective-tailor-witness.js"
import { objectiveTailorNodeKeysForCandidate } from "./objective-task-graph-child-authority.js"
import type { GraphIdentityScope, LoadedGraph } from "./task-graph-pg-state.js"
import type { JobRecord } from "../tools/read-tools.js"

const mocks = vi.hoisted(() => ({ proof: vi.fn(), digest: vi.fn() }))
vi.mock("./scheduled-draft-candidate-analyst-proof.js", async importOriginal => ({
  ...await importOriginal<typeof import("./scheduled-draft-candidate-analyst-proof.js")>(), readScheduledDraftAnalystProof: mocks.proof,
}))
vi.mock("./scheduled-draft-job-material.js", () => ({ scheduledDraftJobMaterialDigest: mocks.digest }))

const scope: GraphIdentityScope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1" }
const jobId = "f47ac10b-58cc-4372-a567-0e02b2c3d479", material = `sha256:${"d".repeat(64)}`
const digest = "a".repeat(64)
const verification = (role: "scout" | "analyst") => ({ schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role,
  criteria: [{ id: "proof", check: role === "scout" ? { kind: "candidate_count_gte", minimum: 1 }
    : { kind: "findings_from_scout_dependency", dependencyNodeKey: "scout-node" } }] })

function graph(): LoadedGraph {
  const snapshot = parseTaskGraphSnapshot({ schemaVersion: "agent-harness.v2.task-graph", nodes: [
    { key: "scout-node", taskId: "scout-task", templateId: "scout", goal: "Find candidate", successCriteria: ["One candidate"], dependsOn: [], depth: 1, verificationDisposition: "typed", verification: verification("scout") },
    { key: "analyst-node", taskId: "analyst-task", templateId: "analyst", goal: "Analyze candidate", successCriteria: ["Verify candidate"], dependsOn: ["scout-node"], depth: 2, verificationDisposition: "typed", verification: verification("analyst") },
  ] })
  const statuses = new Map(snapshot.nodes.map(node => [node.taskId, { status: "completed" as const, failureReason: null }]))
  const tasks = new Map(snapshot.nodes.map(node => [node.taskId, { id: node.taskId, status: "completed" as const,
    role: node.templateId, taskType: node.templateId, failureReason: null, result: null }]))
  return { rootTaskId: scope.rootTaskId, item: { id: taskGraphItemId(scope.rootTaskId), revision: 4, content: snapshot, createdAt: new Date(0) },
    snapshot, state: taskGraphState(snapshot, 4, statuses, []), tasks, discoveryTurnEligibility: "ordinary" }
}
function proof(findings: readonly Readonly<{ jobId: string; score: number }>[], key = "analyst-node", materialDigest: string | null = material) {
  const binding: ScheduledDraftAnalystProof["binding"] = { nodeKey: key, taskId: `${key}-task`, attemptCount: 1, resultDigest: digest,
    evidenceDigest: "b".repeat(64), reportDigest: "c".repeat(64), scouts: [] }
  const digests = materialDigest ? new Map(findings.map(item => [item.jobId, materialDigest])) : new Map()
  return { result: { findings } as never, materialDigests: digests, binding }
}
function job(id = jobId): JobRecord { return { id, company: "Acme", role: "Software Engineer", location: null, status: "saved",
  score: 8, url: "https://example.test/job", source: "manual", salary: null, description: "Role details", keywords: null } }
function uuid(index: number): string { return `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}` }
function clientWithJobs(overrides: ReadonlyMap<string, JobRecord | null> = new Map()) {
  return { query: vi.fn(async (_sql: string, values?: readonly unknown[]) => {
    const ids = Array.isArray(values?.[1]) ? values[1].filter((value): value is string => typeof value === "string") : []
    const rows = ids.flatMap(id => { const current = overrides.has(id) ? overrides.get(id) : job(id); return current ? [current] : [] })
    return { rows, rowCount: rows.length }
  }) }
}
function setup(findings: readonly Readonly<{ jobId: string; score: number }>[]) {
  const loaded = graph(), client = clientWithJobs()
  mocks.proof.mockResolvedValue(proof(findings))
  mocks.digest.mockReturnValue(material)
  return { loaded, client }
}
function repairedAnalystFixture(wrongLineage = false) {
  const original = graph(), scout = original.snapshot!.nodes[0]!, analyst = original.snapshot!.nodes[1]!
  const relation = { graphRootTaskId: scope.rootTaskId, nodeKey: "analyst-origin", taskId: "analyst-origin-task", criterionIds: ["proof"] }
  const originalResult = validateRoleResult({ schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst", status: "completed", findings: [], evidence: [], summary: "Original attempt." }, "analyst")
  const repairedResult = validateRoleResult({ schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst", status: "completed",
    findings: [{ jobId, score: 9, evidenceIds: [`read:job:${jobId}`] }], evidence: [{ id: `read:job:${jobId}`, kind: "job", ref: jobId, source: "manual" }], summary: "Repaired analysis." }, "analyst")
  const report = (result: typeof originalResult, status: "failed" | "passed") => ({ verifierVersion: TASK_GRAPH_VERIFIER_VERSION,
    status, reasonCode: status === "failed" ? "criterion_not_met" : "criteria_met",
    criteria: [{ criterionId: "proof", status, reasonCode: status === "failed" ? "criterion_not_met" : "criteria_met" }],
    evidenceDigest: status === "failed" ? "e".repeat(64) : "f".repeat(64), resultDigest: taskGraphResultDigest(result) })
  const failedReport = report(originalResult, "failed"), passedReport = report(repairedResult, "passed")
  const receipt = { schemaVersion: TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION, graphRootTaskId: scope.rootTaskId,
    targetNodeKey: relation.nodeKey, targetTaskId: wrongLineage ? "foreign-origin-task" : relation.taskId, criterionIds: ["proof"],
    repairNodeKey: "analyst-repair", repairTaskId: "analyst-repair-task", verifierVersion: TASK_GRAPH_VERIFIER_VERSION,
    evidenceDigest: passedReport.evidenceDigest }
  const envelope = (structuredResult: unknown, taskGraphVerificationReport: unknown, taskGraphRepairReceipt?: unknown) => ({
    finalItemId: "final-item", finalText: "completed", status: "completed", stepCount: 1, toolCallCount: 1, structuredResult,
    taskGraphVerificationReport, ...(taskGraphRepairReceipt ? { taskGraphRepairReceipt } : {}),
  })
  const snapshot = parseTaskGraphSnapshot({ schemaVersion: "agent-harness.v2.task-graph", nodes: [scout,
    { ...analyst, key: "analyst-origin", taskId: "analyst-origin-task", goal: "Original analysis" },
    { ...analyst, key: "analyst-repair", taskId: "analyst-repair-task", goal: "Repair analysis", repairOf: relation },
  ] })
  const originResult = envelope(originalResult, failedReport), repairResult = envelope(repairedResult, passedReport, receipt)
  const statuses = new Map(snapshot.nodes.map(node => [node.taskId, { status: node.key === "analyst-origin" ? "failed" as const : "completed" as const,
    failureReason: node.key === "analyst-origin" ? "task_graph_verification_failed" : null }]))
  const tasks = new Map(snapshot.nodes.map(node => [node.taskId, { id: node.taskId, status: statuses.get(node.taskId)!.status,
    role: node.templateId, taskType: node.templateId, failureReason: statuses.get(node.taskId)!.failureReason,
    result: node.key === "analyst-origin" ? originResult : node.key === "analyst-repair" ? repairResult : null }]))
  const loaded: LoadedGraph = { ...original, item: { ...original.item!, content: snapshot }, snapshot, tasks,
    state: taskGraphState(snapshot, 4, statuses, []) }
  const client = clientWithJobs()
  mocks.digest.mockReturnValue(material)
  return { loaded, client, repairResult }
}
beforeEach(() => { vi.clearAllMocks() })

describe("ordinary Objective tailor candidate admission", () => {
  it("projects only bounded public fields and resolves an opaque current candidate on the same client", async () => {
    const { loaded, client } = setup([{ jobId, score: 8.5 }])
    const catalog = await buildObjectiveTailorCandidateCatalog(client as never, scope, loaded)
    expect(catalog).toMatchObject({ schemaVersion: "agent-harness.v2.objective-tailor-candidate-catalog.v1", graphRevision: 4 })
    expect(catalog?.candidates).toHaveLength(1)
    expect(catalog?.candidates[0]).toMatchObject({ title: "Software Engineer", company: "Acme", score: 8.5 })
    expect(JSON.stringify(catalog?.candidates)).not.toContain(jobId)
    expect(client.query).toHaveBeenCalledTimes(1)
    const [sql, values] = client.query.mock.calls[0]!
    expect(sql).toContain('FROM "Job" WHERE "userId" = $1 AND "id" = ANY($2::text[])')
    expect(values).toEqual([scope.userId, [jobId]])
    const selection = await resolveObjectiveTailorCandidate(client as never, scope, loaded, 4, catalog!.candidates[0]!.candidateRef)
    expect(selection).toMatchObject({ candidate: { jobId, score: 8.5, materialDigest: material }, sourceAnalystKeys: ["analyst-node"] })
    expect(await resolveObjectiveTailorCandidate(client as never, scope, loaded, 3, catalog!.candidates[0]!.candidateRef)).toBeUndefined()
    expect(await resolveObjectiveTailorCandidate(client as never, scope, loaded, 4, "otc1_unknown")).toBeUndefined()
  })

  it("admits a typed repaired Analyst only with its exact verified receipt binding", async () => {
    const { loaded, client, repairResult } = repairedAnalystFixture(), receipt = repairResult.taskGraphRepairReceipt as Record<string, unknown>
    const receiptDigest = createHash("sha256").update(canonicalTaskGraphJson(receipt)).digest("hex")
    mocks.proof.mockImplementation(async (_client: unknown, _scope: unknown, _snapshot: unknown, node: { key: string },
      repair?: { repairOf: Record<string, unknown>; receipt: Record<string, unknown> }) => {
      expect(repair).toMatchObject({ repairOf: { graphRootTaskId: scope.rootTaskId, nodeKey: "analyst-origin", taskId: "analyst-origin-task" }, receipt })
      const base = proof([{ jobId, score: 9 }], node.key)
      return { ...base, binding: { ...base.binding, repairReceiptDigest: receiptDigest } }
    })
    const catalog = await buildObjectiveTailorCandidateCatalog(client as never, scope, loaded)
    expect(catalog?.candidates).toHaveLength(1)
    const selection = await resolveObjectiveTailorCandidate(client as never, scope, loaded, 4, catalog!.candidates[0]!.candidateRef)
    expect(selection?.sourceAnalystKeys).toEqual(["analyst-repair"])
    expect(selection?.analystProofDigest).toBe(createHash("sha256").update(canonicalTaskGraphJson({
      ...proof([{ jobId, score: 9 }], "analyst-repair").binding, repairReceiptDigest: receiptDigest,
    })).digest("hex"))
  })

  it("rejects a repaired Analyst receipt bound to a different originating task", async () => {
    const { loaded, client } = repairedAnalystFixture(true)
    expect(await buildObjectiveTailorCandidateCatalog(client as never, scope, loaded)).toBeUndefined()
    expect(mocks.proof).not.toHaveBeenCalled()
  })

  it.each(["scheduled", "unknown"] as const)("fails closed when graph provenance is %s", async eligibility => {
    const { loaded, client } = setup([{ jobId, score: 8 }])
    const result = await buildObjectiveTailorCandidateCatalog(client as never, scope, { ...loaded, discoveryTurnEligibility: eligibility })
    expect(result).toBeUndefined()
    expect(mocks.proof).not.toHaveBeenCalled()
  })

  it("does not expose candidates while any pre-pair graph task is active", async () => {
    const { loaded, client } = setup([{ jobId, score: 8 }])
    const tasks = new Map(loaded.tasks).set("scout-task", { ...loaded.tasks.get("scout-task")!, status: "running" as const })
    const statuses = new Map(loaded.snapshot!.nodes.map(node => [node.taskId, {
      status: (node.taskId === "scout-task" ? "running" : "completed") as "running" | "completed", failureReason: null,
    }]))
    expect(await buildObjectiveTailorCandidateCatalog(client as never, scope, { ...loaded, tasks,
      state: taskGraphState(loaded.snapshot!, 4, statuses, []) })).toBeUndefined()
    expect(mocks.proof).not.toHaveBeenCalled()
  })

  it("ignores verified Analysts without the required Scout-membership evidence", async () => {
    const { loaded, client } = setup([{ jobId, score: 8 }])
    const unrelated = { key: "analyst-unrelated", taskId: "analyst-unrelated-task", templateId: "analyst", goal: "Count findings",
      successCriteria: ["One finding"], dependsOn: [], depth: 1, verificationDisposition: "typed",
      verification: { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst",
        criteria: [{ id: "count", check: { kind: "finding_count_gte", minimum: 1 } }] } }
    const snapshot = parseTaskGraphSnapshot({ ...loaded.snapshot, nodes: [...loaded.snapshot!.nodes, unrelated] })
    const statuses = new Map(snapshot.nodes.map(node => [node.taskId, { status: "completed" as const, failureReason: null }]))
    const tasks = new Map(loaded.tasks).set("analyst-unrelated-task", { id: "analyst-unrelated-task", status: "completed" as const,
      role: "analyst", taskType: "analyst", failureReason: null, result: null })
    const catalog = await buildObjectiveTailorCandidateCatalog(client as never, scope, { ...loaded,
      item: { ...loaded.item!, content: snapshot }, snapshot, state: taskGraphState(snapshot, 4, statuses, []), tasks })
    expect(catalog?.candidates).toHaveLength(1)
    expect(mocks.proof).toHaveBeenCalledTimes(1)
    expect(mocks.proof.mock.calls[0]?.[3]).toMatchObject({ key: "analyst-node" })
  })

  it("rejects a graph whose revision, item identity, task status, or node map is not exact", async () => {
    const { loaded, client } = setup([{ jobId, score: 8 }])
    expect(await buildObjectiveTailorCandidateCatalog(client as never, scope, { ...loaded, item: { ...loaded.item!, revision: 5 } })).toBeUndefined()
    expect(await buildObjectiveTailorCandidateCatalog(client as never, scope, { ...loaded, item: { ...loaded.item!, id: "foreign" } })).toBeUndefined()
    const task = loaded.tasks.get("analyst-task")!
    const wrongTasks = new Map(loaded.tasks).set("analyst-task", { ...task, status: "failed" as const })
    expect(await buildObjectiveTailorCandidateCatalog(client as never, scope, { ...loaded, tasks: wrongTasks })).toBeUndefined()
    expect(await buildObjectiveTailorCandidateCatalog(client as never, { ...scope, parentTaskId: "other-root" }, loaded)).toBeUndefined()
  })

  it("uses the current occurrence when a later graph position has stale or missing material", async () => {
    const twoAnalysts = graph()
    const secondNode = { ...twoAnalysts.snapshot!.nodes[1]!, key: "analyst-two", taskId: "analyst-two-task" }
    const snapshot = parseTaskGraphSnapshot({ ...twoAnalysts.snapshot, nodes: [...twoAnalysts.snapshot!.nodes, secondNode] })
    const states = new Map(snapshot.nodes.map(node => [node.taskId, { status: "completed" as const, failureReason: null }]))
    const tasks = new Map(snapshot.nodes.map(node => [node.taskId, { id: node.taskId, status: "completed" as const,
      role: node.templateId, taskType: node.templateId, failureReason: null, result: null }]))
    const loaded = { ...twoAnalysts, snapshot, item: { ...twoAnalysts.item!, content: snapshot }, state: taskGraphState(snapshot, 4, states, []), tasks }
    const staleMaterial = `sha256:${"e".repeat(64)}`
    mocks.proof.mockImplementation(async (_client: unknown, _scope: unknown, _snapshot: unknown, node: { key: string }) =>
      proof([{ jobId, score: node.key === "analyst-two" ? 10 : 8 }], node.key, node.key === "analyst-two" ? staleMaterial : material))
    mocks.digest.mockReturnValue(material)
    const staleLater = await buildObjectiveTailorCandidateCatalog(clientWithJobs() as never, scope, loaded)
    expect(staleLater?.candidates).toMatchObject([{ score: 8 }])
    const staleLatest = { ...loaded, snapshot, item: { ...loaded.item!, content: snapshot },
      state: taskGraphState(snapshot, 4, states, []), tasks }
    mocks.proof.mockImplementation(async (_client: unknown, _scope: unknown, _snapshot: unknown, node: { key: string }) =>
      proof([{ jobId, score: 7 }], node.key, node.key === "analyst-two" ? `sha256:${"e".repeat(64)}` : material))
    const olderCurrent = await buildObjectiveTailorCandidateCatalog(clientWithJobs() as never, scope, staleLatest)
    expect(olderCurrent?.candidates).toMatchObject([{ score: 7 }])
    mocks.proof.mockImplementation(async (_client: unknown, _scope: unknown, _snapshot: unknown, node: { key: string }) =>
      proof([{ jobId, score: 7 }], node.key, node.key === "analyst-two" ? null : material))
    const missingLaterReceipt = await buildObjectiveTailorCandidateCatalog(clientWithJobs() as never, scope, staleLatest)
    expect(missingLaterReceipt?.candidates).toMatchObject([{ score: 7 }])
    mocks.proof.mockImplementation(async (_client: unknown, _scope: unknown, _snapshot: unknown, node: { key: string }) =>
      proof(node.key === "analyst-two" ? [{ jobId, score: 7 }, { jobId, score: 8 }] : [{ jobId, score: 8 }], node.key))
    const sameAttemptConflict = await buildObjectiveTailorCandidateCatalog(clientWithJobs() as never, scope, staleLatest)
    expect(sameAttemptConflict?.candidates).toEqual([])
    const one = setup([{ jobId, score: 8 }])
    mocks.digest.mockReturnValue(staleMaterial)
    const stale = await buildObjectiveTailorCandidateCatalog(one.client as never, scope, one.loaded)
    expect(stale?.candidates).toEqual([])
  })

  it("filters all bounded findings against current material before applying the eight-candidate cap", async () => {
    const findings = Array.from({ length: 9 }, (_, index) => ({ jobId: uuid(index + 1), score: 10 - index }))
    const { loaded, client } = setup(findings), staleMaterial = `sha256:${"e".repeat(64)}`
    const sourceProof = proof(findings)
    mocks.proof.mockResolvedValue({ ...sourceProof, materialDigests: new Map(findings.map((item, index) =>
      [item.jobId, index === 8 ? material : staleMaterial])) })
    mocks.digest.mockReturnValue(material)
    const catalog = await buildObjectiveTailorCandidateCatalog(client as never, scope, loaded)
    expect(catalog?.candidates).toMatchObject([{ score: 2 }])
    expect(client.query).toHaveBeenCalledTimes(1)
    expect(client.query.mock.calls[0]?.[1]?.[1]).toHaveLength(9)
  })

  it("keeps equal-score ordering stable across Analyst finding order", async () => {
    const ids = [uuid(3), uuid(1), uuid(2)], loaded = graph()
    const clientOne = clientWithJobs(), clientTwo = clientWithJobs()
    mocks.digest.mockReturnValue(material)
    mocks.proof.mockResolvedValue(proof(ids.map(jobId => ({ jobId, score: 8 }))))
    const first = await buildObjectiveTailorCandidateCatalog(clientOne as never, scope, loaded)
    mocks.proof.mockResolvedValue(proof([...ids].reverse().map(jobId => ({ jobId, score: 8 }))))
    const second = await buildObjectiveTailorCandidateCatalog(clientTwo as never, scope, loaded)
    expect(first?.candidates.map(candidate => candidate.candidateRef)).toEqual(second?.candidates.map(candidate => candidate.candidateRef))
  })

  it("reads current material in bounded owner-scoped batches", async () => {
    const findings = Array.from({ length: 130 }, (_, index) => ({ jobId: uuid(index + 1), score: 8 }))
    const { loaded, client } = setup(findings)
    const catalog = await buildObjectiveTailorCandidateCatalog(client as never, scope, loaded)
    expect(catalog?.candidates).toHaveLength(8)
    expect(client.query).toHaveBeenCalledTimes(3)
    for (const [sql, values] of client.query.mock.calls) {
      expect(sql).toContain('"userId" = $1')
      expect(sql).toContain('"id" = ANY($2::text[])')
      expect(values?.[0]).toBe(scope.userId)
      expect((values?.[1] as string[]).length).toBeLessThanOrEqual(64)
    }
  })

  it("surfaces current Job read failures so the caller can retry", async () => {
    const { loaded, client } = setup([{ jobId, score: 8 }]), readFailure = new Error()
    client.query.mockRejectedValueOnce(readFailure)
    await expect(buildObjectiveTailorCandidateCatalog(client as never, scope, loaded)).rejects.toBe(readFailure)
  })

  it("fails closed when the owner-scoped current Job query returns an unexpected row", async () => {
    const { loaded, client } = setup([{ jobId, score: 8 }])
    client.query.mockResolvedValueOnce({ rows: [job(uuid(500))], rowCount: 1 })
    expect(await buildObjectiveTailorCandidateCatalog(client as never, scope, loaded)).toBeUndefined()
  })

  it("revalidates the accepted proof after Root lease release from the current graph and source", async () => {
    const initial = setup([{ jobId, score: 8 }, { jobId: uuid(20), score: 7 }])
    const catalog = await buildObjectiveTailorCandidateCatalog(initial.client as never, scope, initial.loaded)
    const selection = await resolveObjectiveTailorCandidate(initial.client as never, scope, initial.loaded, 4, catalog!.candidates[0]!.candidateRef)
    const keys = objectiveTailorNodeKeysForCandidate(selection!.candidateRef)!
    const witness = bindObjectiveTailorCandidateWitness(selection!, { ...keys, admittedRevision: 5 })!
    const original = initial.loaded.snapshot!
    const snapshot = parseTaskGraphSnapshot({ ...original, nodes: [...original.nodes,
      { key: witness.writerNodeKey, taskId: "writer-task", templateId: "cover_letter_writer", goal: "Tailor current candidate",
        successCriteria: ["Use verified evidence"], dependsOn: [...witness.sourceAnalystKeys], depth: 3 },
      { key: witness.reviewerNodeKey, taskId: "reviewer-task", templateId: "cover_letter_reviewer", goal: "Review tailored draft",
        successCriteria: ["Check source fidelity"], dependsOn: [witness.writerNodeKey], depth: 4 },
    ] })
    const statuses = new Map(snapshot.nodes.map(node => [node.taskId, {
      status: (node.taskId === "reviewer-task" ? "queued" : "completed") as "queued" | "completed", failureReason: null,
    }]))
    const tasks = new Map([...initial.loaded.tasks, ["writer-task", { id: "writer-task", role: "writer", status: "completed" as const, failureReason: null, result: null }],
      ["reviewer-task", { id: "reviewer-task", role: "reviewer", status: "queued" as const, failureReason: null, result: null }]])
    const current: LoadedGraph = { ...initial.loaded, item: { ...initial.loaded.item!, revision: 5, content: snapshot }, snapshot,
      state: taskGraphState(snapshot, 5, statuses, []), tasks }
    initial.client.query.mockClear()
    expect(await revalidateObjectiveTailorCandidateWitness(initial.client as never, scope, current, witness)).toMatchObject({ candidateRef: witness.candidateRef })
    expect(initial.client.query).toHaveBeenCalledTimes(1)
    expect(initial.client.query.mock.calls[0]?.[1]?.[1]).toEqual([jobId])
    const suffixSnapshot = parseTaskGraphSnapshot({ ...snapshot, nodes: [...snapshot.nodes,
      { key: "later-scout", taskId: "later-scout-task", templateId: "scout", goal: "Explore another branch",
        successCriteria: ["Report findings"], dependsOn: [], depth: 1 },
    ] })
    const suffixTasks = new Map(tasks).set("later-scout-task", { id: "later-scout-task", role: "scout", status: "queued" as const, failureReason: null, result: null })
    const suffixStatuses = new Map(suffixSnapshot.nodes.map(node => [node.taskId, {
      status: (node.taskId === "later-scout-task" ? "queued" : node.taskId === "reviewer-task" ? "queued" : "completed") as "queued" | "completed", failureReason: null,
    }]))
    const withUnrelatedAppend: LoadedGraph = { ...current, item: { ...current.item!, revision: 6, content: suffixSnapshot }, snapshot: suffixSnapshot,
      state: taskGraphState(suffixSnapshot, 6, suffixStatuses, []), tasks: suffixTasks }
    expect(await revalidateObjectiveTailorCandidateWitness(initial.client as never, scope, withUnrelatedAppend, witness))
      .toMatchObject({ candidateRef: witness.candidateRef })
    const sourceChanged = parseTaskGraphSnapshot({ ...snapshot, nodes: snapshot.nodes.map(node =>
      node.key === "analyst-node" ? { ...node, goal: "Changed source analysis" } : node) })
    const changedSource: LoadedGraph = { ...current, item: { ...current.item!, content: sourceChanged }, snapshot: sourceChanged,
      state: taskGraphState(sourceChanged, 5, statuses, []) }
    expect(await revalidateObjectiveTailorCandidateWitness(initial.client as never, scope, changedSource, witness)).toBeUndefined()
    const staleMaterial = `sha256:${"e".repeat(64)}`
    mocks.digest.mockReturnValue(staleMaterial)
    expect(await revalidateObjectiveTailorCandidateWitness(initial.client as never, scope, current, witness)).toBeUndefined()
    mocks.digest.mockReturnValue(material)
    const wrongPair = { ...current, snapshot: parseTaskGraphSnapshot({ ...snapshot, nodes: snapshot.nodes.map(node =>
      node.key === witness.reviewerNodeKey ? { ...node, dependsOn: ["scout-node"] } : node) }) }
    expect(await revalidateObjectiveTailorCandidateWitness(initial.client as never, scope, wrongPair, witness)).toBeUndefined()
  })
})
