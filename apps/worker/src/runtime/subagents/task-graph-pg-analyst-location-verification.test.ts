import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { evaluateTaskGraphVerification, TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, TASK_GRAPH_VERIFICATION_SCHEMA_VERSION,
  type TaskGraphVerificationCandidateProjectionV2, type TaskGraphVerificationEvidenceProjection } from "../planning/task-graph-verification.js"
import { evaluateTaskGraphPgAnalystLocation, refineTaskGraphAnalystLocationFinish, verifyCompletedTaskGraphAnalystLocation,
  type TaskGraphAnalystLocationAuthority } from "./task-graph-pg-analyst-location-verification.js"
import type { TaskGraphCompletedDependencyProof } from "./task-graph-pg-completed-dependency-verification.js"
import * as pgVerification from "./task-graph-pg-verification.js"
import type { TaskGraphPgVerificationResult } from "./task-graph-pg-verification.js"
import { parseTaskGraphSnapshot, type StoredTaskGraphNode } from "./task-graph-snapshot.js"
import { parseStoredTaskGraphVerificationReport, TASK_GRAPH_VERIFIER_VERSION,
  type TaskGraphVerificationDependencyBinding } from "./task-graph-verification-report.js"

const node = {
  key: "analyst", taskId: "analyst-task", templateId: "analyst", goal: "Compare the roles",
  successCriteria: ["Return one evidence-bound finding"], dependsOn: ["scout"], depth: 2, verificationDisposition: "typed",
  verification: { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst", criteria: [
    { id: "findings", check: { kind: "finding_count_gte", minimum: 1 } },
    { id: "membership", check: { kind: "findings_from_scout_dependency", dependencyNodeKey: "scout" } },
  ] },
} as const satisfies StoredTaskGraphNode
const scoutBinding: TaskGraphVerificationDependencyBinding = {
  nodeKey: "scout", taskId: "scout-task", attemptCount: 1, nodeDigest: "a".repeat(64),
  resultDigest: "b".repeat(64), evidenceDigest: "c".repeat(64), reportDigest: "d".repeat(64),
}
const authority = { status: "bound", selectedLocation: "dublin", scoutBinding } as const satisfies TaskGraphAnalystLocationAuthority
const scoutProjection: TaskGraphVerificationEvidenceProjection = {
  schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, role: "scout",
  candidates: [{ jobId: "dublin-job", evidenceIds: ["read:job:dublin-job"] }, { jobId: "berlin-job", evidenceIds: ["read:job:berlin-job"] }],
  evidenceIds: ["read:job:dublin-job", "read:job:berlin-job"],
}
const locations = [
  { ...scoutProjection.candidates[0]!, observedLocation: "dublin", locationEvidenceStatus: "verified" },
  { ...scoutProjection.candidates[1]!, observedLocation: "berlin", locationEvidenceStatus: "verified" },
] as const satisfies readonly TaskGraphVerificationCandidateProjectionV2[]
const dependencies: TaskGraphCompletedDependencyProof = { bindings: [scoutBinding], projections: new Map([["scout", scoutProjection]]),
  scoutLocationCandidatesByNodeKey: new Map([["scout", locations]]), jobDescriptionWitnesses: new Map() }

function ordinary(jobId: string | null): TaskGraphPgVerificationResult {
  const findings = jobId === null ? [] : [{ jobId, score: 8, evidenceIds: [`read:job:${jobId}`] }]
  const projection = { schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, role: "analyst" as const,
    findings, evidenceIds: findings.flatMap(finding => finding.evidenceIds) }
  const evaluation = evaluateTaskGraphVerification(node.verification, projection, dependencies.projections)
  return { verified: evaluation.status === "passed", evaluation, projection, structuredResult: { findings },
    report: { ...evaluation, verifierVersion: TASK_GRAPH_VERIFIER_VERSION, evidenceDigest: "e".repeat(64), resultDigest: "f".repeat(64) } }
}

describe("authoritative Analyst location verification", () => {
  it("preserves the original report on a selected-city pass and its ordinary shape without authority", () => {
    const selected = ordinary("dublin-job"), other = ordinary("berlin-job")
    expect(selected.verified).toBe(true)
    expect(other.verified).toBe(true)
    expect(refineTaskGraphAnalystLocationFinish(selected, { node, authority, dependencies })).toBe(selected)
    expect(refineTaskGraphAnalystLocationFinish(other, { node, authority: { status: "not_required" }, dependencies })).toBe(other)
  })

  it("refuses a membership-valid other city using the existing criterion and report digests", () => {
    const other = ordinary("berlin-job")
    expect(other.evaluation).toMatchObject({ status: "passed", criteria: [{ criterionId: "findings", status: "passed" },
      { criterionId: "membership", status: "passed" }] })
    const checked = refineTaskGraphAnalystLocationFinish(other, { node, authority, dependencies })
    const evaluation = evaluateTaskGraphPgAnalystLocation({ node, authority, dependencies, baseline: other.evaluation, analystProjection: other.projection })
    expect(checked.verified).toBe(false)
    expect(checked.evaluation).toEqual(evaluation)
    expect(checked.report).toEqual({ ...other.report, ...evaluation, status: "failed", reasonCode: "criterion_not_met",
      criteria: [other.report.criteria[0], { criterionId: "membership", status: "failed", reasonCode: "criterion_not_met" }] })
    expect(parseStoredTaskGraphVerificationReport(checked.report, ["findings", "membership"], ["scout"])).toEqual(checked.report)
  })

  it.each([
    ["missing required binding", { status: "invalid_required" }, dependencies, "canonical_evidence_invalid"],
    ["stale Scout attempt", authority, { ...dependencies, bindings: [{ ...scoutBinding, attemptCount: 2 }] }, "canonical_evidence_invalid"],
    ["changed Scout digest", authority, { ...dependencies, bindings: [{ ...scoutBinding, reportDigest: "f".repeat(64) }] }, "canonical_evidence_invalid"],
    ["missing Scout proof", authority, null, "canonical_evidence_missing"],
    ["missing location view", authority, { ...dependencies, scoutLocationCandidatesByNodeKey: undefined }, "canonical_evidence_missing"],
    ["conflicting location", authority, { ...dependencies, scoutLocationCandidatesByNodeKey: new Map([["scout",
      [{ ...locations[0], observedLocation: null, locationEvidenceStatus: "conflicting" as const }]]]) }, "canonical_evidence_ambiguous"],
  ] as const)("leaves %s unverified and keeps private data outside the report", (_name, authorityValue, proof, reasonCode) => {
    const result = refineTaskGraphAnalystLocationFinish(ordinary("dublin-job"), { node, authority: authorityValue, dependencies: proof })
    expect(result.verified).toBe(false)
    expect(result.structuredResult).toBeUndefined()
    expect(result.report).toEqual({ verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "unverified", reasonCode,
      criteria: ["findings", "membership"].map(criterionId => ({ criterionId, status: "unverified", reasonCode })),
      evidenceDigest: null, resultDigest: null })
    expect(parseStoredTaskGraphVerificationReport(result.report, ["findings", "membership"], ["scout"])).toEqual(result.report)
  })

  it("retains pre-existing ordinary failures, including empty findings", () => {
    const empty = ordinary(null)
    expect(empty.verified).toBe(false)
    expect(refineTaskGraphAnalystLocationFinish(empty, { node, authority, dependencies })).toBe(empty)
  })

  it("revalidates the completed Analyst's entire report with the current candidate view", async () => {
    const scout = { key: "scout", taskId: scoutBinding.taskId, templateId: "scout", goal: "Read both roles", successCriteria: ["Return both"],
      dependsOn: [], depth: 1, verificationDisposition: "typed", verification: { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION,
        role: "scout", criteria: [{ id: "candidates", check: { kind: "candidate_count_gte", minimum: 2 } }] } }
    const snapshot = parseTaskGraphSnapshot({ schemaVersion: "agent-harness.v2.task-graph", nodes: [scout, node] })
    const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1",
      parentTaskId: "root-1", taskId: node.taskId, attemptCount: 2 }
    const rebuild = vi.spyOn(pgVerification, "verifyCompletedTaskGraphNodeEvidence")
    const client = { query: vi.fn() } as unknown as Pick<pg.PoolClient, "query">
    try {
      const selected = ordinary("dublin-job"), other = ordinary("berlin-job")
      const completed = { node, snapshot, scope, authority, dependencies, structuredResult: selected.structuredResult,
        report: { ...selected.report, dependencyBindings: [scoutBinding] } }
      rebuild.mockResolvedValue(selected)
      await expect(verifyCompletedTaskGraphAnalystLocation(client, completed)).resolves.toBe(true)
      expect(rebuild).toHaveBeenLastCalledWith(client, expect.objectContaining({ scope, node,
        structuredResult: selected.structuredResult, dependencies: dependencies.projections, dependencyBindings: [scoutBinding] }))
      await expect(verifyCompletedTaskGraphAnalystLocation(client, { ...completed,
        report: { ...completed.report, evidenceDigest: "1".repeat(64) } })).resolves.toBe(false)
      rebuild.mockResolvedValue(other)
      await expect(verifyCompletedTaskGraphAnalystLocation(client, { ...completed, structuredResult: other.structuredResult,
        report: { ...other.report, dependencyBindings: [scoutBinding] } })).resolves.toBe(false)
    } finally { rebuild.mockRestore() }
  })
})
