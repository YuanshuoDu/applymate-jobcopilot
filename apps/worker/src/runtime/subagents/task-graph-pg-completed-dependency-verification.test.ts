import { beforeEach, describe, expect, it, vi } from "vitest"
import type pg from "pg"
import * as verification from "./task-graph-pg-verification.js"
import { isValidScoutTaskEnvelope, verifyCompletedScoutDependencies } from "./task-graph-pg-completed-dependency-verification.js"
import { parseTaskGraphSnapshot, type TaskGraphSnapshot } from "./task-graph-snapshot.js"
import { TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, taskGraphVerificationDependencyNodeKeys, type TaskGraphVerificationEvaluation, type TaskGraphVerificationEvidenceProjection } from "../planning/task-graph-verification.js"
import { validateTaskGraphVerificationDependencySelectors } from "../planning/task-graph-verification-cross-node.js"
import type { GraphIdentityScope } from "./task-graph-pg-state.js"
import type { TaskGraphVerificationReport } from "./task-graph-verification-report.js"
import { TASK_GRAPH_TEMPLATES } from "./task-graph-templates.js"
import { ROLE_RESULT_SCHEMA } from "./role-results.js"
import { parseStoredTaskGraphVerificationReport } from "./task-graph-verification-report.js"

vi.mock("./task-graph-pg-verification.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./task-graph-pg-verification.js")>()
  return { ...actual, verifyCompletedTaskGraphNodeEvidence: vi.fn() }
})
beforeEach(() => vi.mocked(verification.verifyCompletedTaskGraphNodeEvidence).mockReset())

const scope: GraphIdentityScope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1" }
const customScoutEnvelope = {
  role: "scout", taskType: "research", expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" }, allowedActions: ["jobs.search"],
} as const
const sourceVerification = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout", criteria: [{ id: "candidates", check: { kind: "candidate_count_gte", minimum: 1 } }] } as const
const analystVerification = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst", criteria: [{ id: "membership", check: { kind: "findings_from_scout_dependency", dependencyNodeKey: "scout" } }] } as const
function graph(overrides: { source?: Record<string, unknown>; analyst?: Record<string, unknown>; sourceTask?: Record<string, unknown>; sourceResult?: unknown } = {}): { snapshot: TaskGraphSnapshot; analyst: TaskGraphSnapshot["nodes"][number]; task: Record<string, unknown> } {
  const source = { key: "scout", taskId: "scout-task", templateId: "scout", goal: "Find jobs", successCriteria: ["Find jobs"], dependsOn: [], depth: 1, verificationDisposition: "typed", verification: sourceVerification, ...overrides.source }
  const analyst = { key: "analyst", taskId: "analyst-task", templateId: "analyst", goal: "Analyze jobs", successCriteria: ["Analyze jobs"], dependsOn: ["scout"], depth: 2, verificationDisposition: "typed", verification: analystVerification, ...overrides.analyst }
  const structuredResult = { schemaVersion: "agent-harness.v2.subagent.result", role: "scout", status: "completed", candidates: [{ jobId: "job-1", source: "greenhouse", url: null, evidenceIds: ["job-evidence"] }], evidence: [{ id: "job-evidence", kind: "job", ref: "job-1", source: "greenhouse" }], summary: "Found one" }
  const report = { verifierVersion: "agent-harness.v2.task-graph-verifier.v1", status: "passed", reasonCode: "criteria_met", criteria: [{ criterionId: "candidates", status: "passed", reasonCode: "criteria_met" }], evidenceDigest: "a".repeat(64), resultDigest: "b".repeat(64) }
  const task = { id: "scout-task", userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId, parentTaskId: scope.parentTaskId, turnRootTaskId: scope.rootTaskId, attemptCount: 2, status: "completed", role: "scout", taskType: "job_discovery", failureReason: null, expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" }, allowedActions: TASK_GRAPH_TEMPLATES.scout.allowedActions, result: overrides.sourceResult ?? { status: "completed", structuredResult, taskGraphVerificationReport: report }, ...overrides.sourceTask }
  const snapshot = { schemaVersion: "agent-harness.v2.task-graph", nodes: [source, analyst] } as TaskGraphSnapshot
  return { snapshot, analyst: snapshot.nodes[1]!, task }
}

describe("verifyCompletedScoutDependencies", () => {
  it("exposes the same task-envelope fence for repair receipt revalidation", () => {
    const value = graph()
    const source = value.snapshot.nodes[0]!
    expect(isValidScoutTaskEnvelope(source, value.task.taskType, value.task.expectedOutputSchema, value.task.allowedActions)).toBe(true)
    expect(isValidScoutTaskEnvelope(source, "other", value.task.expectedOutputSchema, value.task.allowedActions)).toBe(false)
    expect(isValidScoutTaskEnvelope(source, value.task.taskType, value.task.expectedOutputSchema, ["agent.plan"])).toBe(false)
    expect(isValidScoutTaskEnvelope(source, value.task.taskType, { schemaVersion: "wrong", role: "scout" }, value.task.allowedActions)).toBe(false)
  })

  it("accepts a declared custom Scout envelope when the completed task and recomputed report match it", async () => {
    const value = graph({
      source: { registeredScoutEnvelope: customScoutEnvelope },
      sourceTask: {
        taskType: customScoutEnvelope.taskType,
        expectedOutputSchema: JSON.stringify(customScoutEnvelope.expectedOutputSchema),
        allowedActions: customScoutEnvelope.allowedActions,
      },
    })
    const query = vi.fn(async () => ({ rows: [value.task], rowCount: 1 }))
    const projection: TaskGraphVerificationEvidenceProjection = { schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, role: "scout", candidates: [{ jobId: "job-1", evidenceIds: ["job-evidence"] }], evidenceIds: ["job-evidence"] }
    const report: TaskGraphVerificationReport = { verifierVersion: "agent-harness.v2.task-graph-verifier.v1", status: "passed", reasonCode: "criteria_met", criteria: [{ criterionId: "candidates", status: "passed", reasonCode: "criteria_met" }], evidenceDigest: "a".repeat(64), resultDigest: "b".repeat(64) }
    const evaluation: TaskGraphVerificationEvaluation = { status: "passed", reasonCode: "criteria_met", criteria: [{ criterionId: "candidates", status: "passed", reasonCode: "criteria_met" }] }
    vi.mocked(verification.verifyCompletedTaskGraphNodeEvidence).mockResolvedValue({ verified: true, report, evaluation, projection, structuredResult: value.task.result })

    const proof = await verifyCompletedScoutDependencies({ query } as unknown as Pick<pg.PoolClient, "query">, scope, value.snapshot, value.analyst)

    expect(proof?.projections.get("scout")).toEqual(projection)
    expect(proof?.bindings).toHaveLength(1)
    expect(verification.verifyCompletedTaskGraphNodeEvidence).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      scope: { ...scope, taskId: "scout-task", attemptCount: 2 },
      node: expect.objectContaining({ registeredScoutEnvelope: customScoutEnvelope }),
    }))
    expect(query).toHaveBeenCalledOnce()
  })

  it.each([
    ["task type", { taskType: "job_discovery" }],
    ["allowed actions", { allowedActions: ["jobs.search", "jobs.get"] }],
    ["output schema", { expectedOutputSchema: { schemaVersion: "other", role: "scout" } }],
  ])("rejects a custom Scout whose persisted %s differs from its registered envelope", async (_name, taskMutation) => {
    const value = graph({
      source: { registeredScoutEnvelope: customScoutEnvelope },
      sourceTask: { taskType: "research", expectedOutputSchema: customScoutEnvelope.expectedOutputSchema,
        allowedActions: customScoutEnvelope.allowedActions, ...taskMutation },
    })
    const query = vi.fn(async () => ({ rows: [value.task], rowCount: 1 }))

    await expect(verifyCompletedScoutDependencies({ query } as unknown as Pick<pg.PoolClient, "query">, scope, value.snapshot, value.analyst)).resolves.toBeNull()
    expect(verification.verifyCompletedTaskGraphNodeEvidence).not.toHaveBeenCalled()
  })

  it("fails closed for an unbound custom Scout with inherited grants and for a malformed registered envelope", async () => {
    const unbound = graph({ sourceTask: { taskType: "research", allowedActions: ["agent.plan"] } })
    const unboundQuery = vi.fn(async () => ({ rows: [unbound.task], rowCount: 1 }))
    await expect(verifyCompletedScoutDependencies({ query: unboundQuery } as unknown as Pick<pg.PoolClient, "query">, scope, unbound.snapshot, unbound.analyst)).resolves.toBeNull()
    expect(unboundQuery).toHaveBeenCalledOnce()
    expect(verification.verifyCompletedTaskGraphNodeEvidence).not.toHaveBeenCalled()

    const malformed = graph({ source: { registeredScoutEnvelope: { ...customScoutEnvelope, unexpected: true } } })
    const malformedQuery = vi.fn(async () => ({ rows: [malformed.task], rowCount: 1 }))
    await expect(verifyCompletedScoutDependencies({ query: malformedQuery } as unknown as Pick<pg.PoolClient, "query">, scope, malformed.snapshot, malformed.analyst)).resolves.toBeNull()
    expect(malformedQuery).not.toHaveBeenCalled()
  })

  it("does not let an empty-action registered Scout fall back to a built-in envelope when the row inherited those grants", async () => {
    const emptyActionTemplate = {
      ...customScoutEnvelope, taskType: TASK_GRAPH_TEMPLATES.scout.taskType, allowedActions: [],
    }
    const value = graph({
      source: { registeredScoutEnvelope: emptyActionTemplate },
      sourceTask: { taskType: TASK_GRAPH_TEMPLATES.scout.taskType, allowedActions: TASK_GRAPH_TEMPLATES.scout.allowedActions },
    })
    const query = vi.fn(async () => ({ rows: [value.task], rowCount: 1 }))

    await expect(verifyCompletedScoutDependencies({ query } as unknown as Pick<pg.PoolClient, "query">, scope, value.snapshot, value.analyst)).resolves.toBeNull()
    expect(verification.verifyCompletedTaskGraphNodeEvidence).not.toHaveBeenCalled()
  })

  it.each([
    { name: "default Scout", allowedActions: TASK_GRAPH_TEMPLATES.scout.allowedActions },
    { name: "selected-job Scout", allowedActions: ["jobs.get"] },
  ])("keeps the exact legacy $name envelope accepted when undeclared", async ({ allowedActions }) => {
    const value = graph({ sourceTask: { allowedActions } })
    const query = vi.fn(async () => ({ rows: [value.task], rowCount: 1 }))
    const projection: TaskGraphVerificationEvidenceProjection = { schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, role: "scout", candidates: [{ jobId: "job-1", evidenceIds: ["job-evidence"] }], evidenceIds: ["job-evidence"] }
    const report: TaskGraphVerificationReport = { verifierVersion: "agent-harness.v2.task-graph-verifier.v1", status: "passed", reasonCode: "criteria_met", criteria: [{ criterionId: "candidates", status: "passed", reasonCode: "criteria_met" }], evidenceDigest: "a".repeat(64), resultDigest: "b".repeat(64) }
    const evaluation: TaskGraphVerificationEvaluation = { status: "passed", reasonCode: "criteria_met", criteria: [{ criterionId: "candidates", status: "passed", reasonCode: "criteria_met" }] }
    vi.mocked(verification.verifyCompletedTaskGraphNodeEvidence).mockResolvedValue({ verified: true, report, evaluation, projection, structuredResult: value.task.result })

    await expect(verifyCompletedScoutDependencies({ query } as unknown as Pick<pg.PoolClient, "query">, scope, value.snapshot, value.analyst)).resolves.toMatchObject({ projections: expect.any(Map) })
  })

  it("binds only the fresh full-source proof to current node, task attempt and six-field report digests", async () => {
    const value = graph()
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM "sub_agent_tasks" AS task JOIN "agent_sessions"')) return { rows: [value.task], rowCount: 1 }
      throw new Error("unexpected_completed_dependency_query")
    })
    const projection: TaskGraphVerificationEvidenceProjection = { schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, role: "scout", candidates: [{ jobId: "job-1", evidenceIds: ["job-evidence"] }], evidenceIds: ["job-evidence"] }
    const report: TaskGraphVerificationReport = { verifierVersion: "agent-harness.v2.task-graph-verifier.v1", status: "passed", reasonCode: "criteria_met", criteria: [{ criterionId: "candidates", status: "passed", reasonCode: "criteria_met" }], evidenceDigest: "a".repeat(64), resultDigest: "b".repeat(64) }
    const evaluation: TaskGraphVerificationEvaluation = { status: "passed", reasonCode: "criteria_met", criteria: [{ criterionId: "candidates", status: "passed", reasonCode: "criteria_met" }] }
    const verified = { verified: true, report, evaluation, projection, structuredResult: value.task.result }
    vi.mocked(verification.verifyCompletedTaskGraphNodeEvidence).mockResolvedValue(verified)
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    expect(() => parseTaskGraphSnapshot(value.snapshot)).not.toThrow()
    const proof = await verifyCompletedScoutDependencies(client, scope, value.snapshot, value.analyst)
    expect(taskGraphVerificationDependencyNodeKeys(value.analyst.verification!)).toEqual(["scout"])
    expect(validateTaskGraphVerificationDependencySelectors(value.snapshot.nodes)).toBe(true)
    expect(parseStoredTaskGraphVerificationReport(value.task.result && (value.task.result as Record<string, unknown>).taskGraphVerificationReport, ["candidates"], [])).toBeDefined()
    expect(query).toHaveBeenCalledOnce()
    expect(verification.verifyCompletedTaskGraphNodeEvidence).toHaveBeenCalledOnce()
    expect(proof?.projections.get("scout")).toEqual(projection)
    expect(proof?.bindings).toEqual([expect.objectContaining({ nodeKey: "scout", taskId: "scout-task", attemptCount: 2, nodeDigest: expect.stringMatching(/^[a-f0-9]{64}$/), reportDigest: expect.stringMatching(/^[a-f0-9]{64}$/) })])
    expect(verification.verifyCompletedTaskGraphNodeEvidence).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ scope: { ...scope, taskId: "scout-task", attemptCount: 2 } }))
    expect(query).toHaveBeenCalledTimes(1)
    expect(proof).not.toHaveProperty("scoutLocationCandidatesByNodeKey")

    const expectedLocationBinding = proof!.bindings[0]!
    const candidates = [{ jobId: "job-1", evidenceIds: ["job-evidence"], observedLocation: "dublin", locationEvidenceStatus: "verified" }] as const
    vi.mocked(verification.verifyCompletedTaskGraphNodeEvidence).mockResolvedValueOnce({ ...verified, scoutLocationCandidates: candidates })
    const optIn = await verifyCompletedScoutDependencies(client, scope, value.snapshot, value.analyst, { expectedLocationBinding })
    expect(verification.verifyCompletedTaskGraphNodeEvidence).toHaveBeenLastCalledWith(client, expect.objectContaining({
      scope: { ...scope, taskId: "scout-task", attemptCount: 2 }, includeScoutLocationCandidates: true,
    }))
    expect(optIn).toEqual({ ...proof, scoutLocationCandidatesByNodeKey: new Map([["scout", candidates]]) })
    expect(JSON.stringify(optIn?.bindings)).toBe(JSON.stringify(proof?.bindings))
    expect(JSON.stringify(optIn?.projections.get("scout"))).toBe(JSON.stringify(proof?.projections.get("scout")))
  })

  it("withholds the requested location view for changed durable reports, bindings or candidate identities", async () => {
    const value = graph()
    const client = { query: vi.fn(async () => ({ rows: [value.task], rowCount: 1 })) } as unknown as Pick<pg.PoolClient, "query">
    const projection: TaskGraphVerificationEvidenceProjection = { schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, role: "scout",
      candidates: [{ jobId: "job-1", evidenceIds: ["job-evidence"] }], evidenceIds: ["job-evidence"] }
    const criteria = [{ criterionId: "candidates", status: "passed", reasonCode: "criteria_met" }] as const
    const evaluation = { status: "passed", reasonCode: "criteria_met", criteria } as const
    const report: TaskGraphVerificationReport = { ...evaluation, verifierVersion: "agent-harness.v2.task-graph-verifier.v1",
      evidenceDigest: "a".repeat(64), resultDigest: "b".repeat(64) }
    const candidate = { jobId: "job-1", evidenceIds: ["job-evidence"], observedLocation: "dublin", locationEvidenceStatus: "verified" } as const
    const verified = { verified: true, report, evaluation, projection, scoutLocationCandidates: [candidate] }
    vi.mocked(verification.verifyCompletedTaskGraphNodeEvidence).mockResolvedValue(verified)
    const baseline = await verifyCompletedScoutDependencies(client, scope, value.snapshot, value.analyst)
    const binding = baseline!.bindings[0]!
    const read = (expectedLocationBinding = binding) => verifyCompletedScoutDependencies(client, scope, value.snapshot, value.analyst, { expectedLocationBinding })

    for (const mismatch of [{ nodeKey: "other-scout" }, { taskId: "other-task" }, { attemptCount: 1 },
      { nodeDigest: "c".repeat(64) }, { resultDigest: "c".repeat(64) }, { evidenceDigest: "c".repeat(64) }, { reportDigest: "c".repeat(64) }]) {
      await expect(read({ ...binding, ...mismatch })).resolves.toBeNull()
    }

    for (const mismatch of [{ report: { ...report, evidenceDigest: "c".repeat(64) } },
      { scoutLocationCandidates: undefined }, { scoutLocationCandidates: [] },
      { scoutLocationCandidates: [{ ...candidate, jobId: "other-job" }] },
      { scoutLocationCandidates: [{ ...candidate, evidenceIds: ["other-evidence"] }] },
      { scoutLocationCandidates: [candidate, candidate] }]) {
      vi.mocked(verification.verifyCompletedTaskGraphNodeEvidence).mockResolvedValueOnce({ ...verified, ...mismatch })
      await expect(read()).resolves.toBeNull()
    }
    await expect(read()).resolves.toMatchObject({ scoutLocationCandidatesByNodeKey: new Map([["scout", [candidate]]]) })
  })

  it.each([
    ["indirect source", { analyst: { dependsOn: [] } }],
    ["non-Scout source", { source: { templateId: "analyst" } }],
    ["legacy source", { source: { verificationDisposition: "legacy_unverified" } }],
  ])("rejects %s without consulting persisted receipts", async (_name, overrides) => {
    const value = graph(overrides)
    const query = vi.fn(async () => { throw new Error("unexpected_query") })
    await expect(verifyCompletedScoutDependencies({ query } as unknown as Pick<pg.PoolClient, "query">, scope, value.snapshot, value.analyst)).resolves.toBeNull()
    expect(query).not.toHaveBeenCalled()
  })

  it.each([
    ["failed source", { sourceTask: { status: "failed" } }],
    ["foreign turn", { sourceTask: { turnId: "turn-foreign" } }],
    ["foreign role", { sourceTask: { role: "analyst" } }],
    ["unsupported task type", { sourceTask: { taskType: "research" } }],
    ["tampered tools", { sourceTask: { allowedActions: ["jobs.search", "application.submit"] } }],
    ["oversized action list", { sourceTask: { allowedActions: Array.from({ length: 33 }, () => "jobs.search") } }],
    ["sparse action list", { sourceTask: { allowedActions: new Array<string>(1) } }],
    ["wrong output marker", { sourceTask: { expectedOutputSchema: { schemaVersion: "other", role: "scout" } } }],
  ])("rejects %s source metadata", async (_name, overrides) => {
    const value = graph(overrides)
    const query = vi.fn(async () => ({ rows: [value.task], rowCount: 1 }))
    await expect(verifyCompletedScoutDependencies({ query } as unknown as Pick<pg.PoolClient, "query">, scope, value.snapshot, value.analyst)).resolves.toBeNull()
    expect(verification.verifyCompletedTaskGraphNodeEvidence).not.toHaveBeenCalled()
  })

  it("rejects a stored passed report that differs from the fresh canonical report", async () => {
    const value = graph()
    const query = vi.fn(async () => ({ rows: [value.task], rowCount: 1 }))
    const projection: TaskGraphVerificationEvidenceProjection = { schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, role: "scout", candidates: [{ jobId: "job-1", evidenceIds: ["job-evidence"] }], evidenceIds: ["job-evidence"] }
    const report: TaskGraphVerificationReport = { verifierVersion: "agent-harness.v2.task-graph-verifier.v1", status: "passed", reasonCode: "criteria_met", criteria: [{ criterionId: "candidates", status: "passed", reasonCode: "criteria_met" }], evidenceDigest: "c".repeat(64), resultDigest: "b".repeat(64) }
    const evaluation: TaskGraphVerificationEvaluation = { status: "passed", reasonCode: "criteria_met", criteria: [{ criterionId: "candidates", status: "passed", reasonCode: "criteria_met" }] }
    vi.mocked(verification.verifyCompletedTaskGraphNodeEvidence).mockResolvedValue({ verified: true, report, evaluation, projection, structuredResult: value.task.result })

    await expect(verifyCompletedScoutDependencies({ query } as unknown as Pick<pg.PoolClient, "query">, scope, value.snapshot, value.analyst)).resolves.toBeNull()
    expect(verification.verifyCompletedTaskGraphNodeEvidence).toHaveBeenCalledOnce()
  })
  it("rebuilds every selected Scout proof, including an empty receipt, in sorted binding order", async () => {
    const base = graph()
    const sourceA = { ...base.snapshot.nodes[0]!, key: "scout-a", taskId: "scout-a-task" }
    const sourceB = { ...base.snapshot.nodes[0]!, key: "scout-b", taskId: "scout-b-task" }
    const perSourceVerification = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst", criteria: [
      { id: "each-source", check: { kind: "findings_cover_each_scout_candidates_gte", dependencyNodeKeys: ["scout-b", "scout-a"], minimumPercent: 50 } },
    ] }
    const analystNode = { ...base.analyst, dependsOn: ["scout-b", "scout-a"], verification: perSourceVerification }
    const snapshot = parseTaskGraphSnapshot({ schemaVersion: "agent-harness.v2.task-graph", nodes: [sourceA, sourceB, analystNode] })
    const analyst = snapshot.nodes[2]!
    const emptyDigest = "c".repeat(64)
    const fullProjection: TaskGraphVerificationEvidenceProjection = {
      schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, role: "scout",
      candidates: [{ jobId: "job-1", evidenceIds: ["job-evidence"] }], evidenceIds: ["job-evidence"],
    }
    const emptyProjection: TaskGraphVerificationEvidenceProjection = {
      schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, role: "scout", candidates: [],
      evidenceIds: [`read:source:jobs.discover:${emptyDigest}`], emptyDiscoveryReceipt: { digest: emptyDigest },
    }
    const report: TaskGraphVerificationReport = { verifierVersion: "agent-harness.v2.task-graph-verifier.v1", status: "passed", reasonCode: "criteria_met",
      criteria: [{ criterionId: "candidates", status: "passed", reasonCode: "criteria_met" }], evidenceDigest: "a".repeat(64), resultDigest: "b".repeat(64) }
    const evaluation: TaskGraphVerificationEvaluation = { status: "passed", reasonCode: "criteria_met",
      criteria: [{ criterionId: "candidates", status: "passed", reasonCode: "criteria_met" }] }
    let proofCall = 0
    vi.mocked(verification.verifyCompletedTaskGraphNodeEvidence).mockImplementation(async () => ({
      verified: true, report, evaluation, structuredResult: base.task.result,
      projection: proofCall++ === 0 ? fullProjection : emptyProjection,
    }))
    const rows = new Map([["scout-a-task", { ...base.task, id: "scout-a-task" }], ["scout-b-task", { ...base.task, id: "scout-b-task" }]])
    const query = vi.fn(async (_sql: string, params: readonly unknown[]) => ({ rows: [rows.get(String(params[0]))], rowCount: 1 }))

    const proof = await verifyCompletedScoutDependencies({ query } as unknown as Pick<pg.PoolClient, "query">, scope, snapshot, analyst)

    expect(proof?.projections).toEqual(new Map([["scout-a", fullProjection], ["scout-b", emptyProjection]]))
    expect(proof?.bindings.map(binding => ({ nodeKey: binding.nodeKey, taskId: binding.taskId, attemptCount: binding.attemptCount })))
      .toEqual([{ nodeKey: "scout-a", taskId: "scout-a-task", attemptCount: 2 }, { nodeKey: "scout-b", taskId: "scout-b-task", attemptCount: 2 }])
    expect(query).toHaveBeenCalledTimes(2)
    expect(verification.verifyCompletedTaskGraphNodeEvidence).toHaveBeenCalledTimes(2)
    expect(verification.verifyCompletedTaskGraphNodeEvidence).toHaveBeenNthCalledWith(1, expect.anything(), expect.objectContaining({ scope: expect.objectContaining({ taskId: "scout-a-task", attemptCount: 2 }) }))
    expect(verification.verifyCompletedTaskGraphNodeEvidence).toHaveBeenNthCalledWith(2, expect.anything(), expect.objectContaining({ scope: expect.objectContaining({ taskId: "scout-b-task", attemptCount: 2 }) }))
  })

  it("rejects a stale second Scout attempt and a union key that is not a direct dependency", async () => {
    const base = graph()
    const sourceA = { ...base.snapshot.nodes[0]!, key: "scout-a", taskId: "scout-a-task" }
    const sourceB = { ...base.snapshot.nodes[0]!, key: "scout-b", taskId: "scout-b-task" }
    const unionVerification = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst", criteria: [
      { id: "membership", check: { kind: "findings_from_scout_union", dependencyNodeKeys: ["scout-a", "scout-b"] } },
    ] }
    const validAnalyst = { ...base.analyst, dependsOn: ["scout-a", "scout-b"], verification: unionVerification }
    const snapshot = parseTaskGraphSnapshot({ schemaVersion: "agent-harness.v2.task-graph", nodes: [sourceA, sourceB, validAnalyst] })
    const query = vi.fn(async (_sql: string, params: readonly unknown[]) => ({
      rows: [{ ...base.task, id: String(params[0]), attemptCount: String(params[0]) === "scout-b-task" ? 0 : 2 }], rowCount: 1,
    }))
    const matchingCriteria = [{ criterionId: "candidates", status: "passed" as const, reasonCode: "criteria_met" as const }]
    vi.mocked(verification.verifyCompletedTaskGraphNodeEvidence).mockResolvedValue({ verified: true, report: { verifierVersion: "agent-harness.v2.task-graph-verifier.v1", status: "passed", reasonCode: "criteria_met", criteria: matchingCriteria, evidenceDigest: "a".repeat(64), resultDigest: "b".repeat(64) }, evaluation: { status: "passed", reasonCode: "criteria_met", criteria: matchingCriteria }, projection: { schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, role: "scout", candidates: [{ jobId: "job-1", evidenceIds: ["read:job:job-1"] }], evidenceIds: ["job-evidence"] } })

    await expect(verifyCompletedScoutDependencies({ query } as unknown as Pick<pg.PoolClient, "query">, scope, snapshot, snapshot.nodes[2]!)).resolves.toBeNull()
    expect(query).toHaveBeenCalledTimes(2)
    const misbound = { schemaVersion: "agent-harness.v2.task-graph", nodes: [sourceA, sourceB,
      { ...validAnalyst, dependsOn: ["scout-a"] }] }
    expect(() => parseTaskGraphSnapshot(misbound)).toThrow("task_graph_snapshot_verification_dependency_invalid")
    const unusedQuery = vi.fn()
    expect(unusedQuery).not.toHaveBeenCalled()
  })
})
