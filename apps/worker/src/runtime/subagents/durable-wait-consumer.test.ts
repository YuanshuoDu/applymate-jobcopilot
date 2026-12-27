import { beforeEach, describe, expect, it, vi } from "vitest"

import { consumeDurableWaitOutcomes } from "./durable-wait-consumer.js"
import type { TurnLease } from "../turns/lease.js"
import { TASK_GRAPH_SNAPSHOT_VERSION } from "./task-graph-snapshot.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION } from "./task-graph-command-port.js"
import { TASK_GRAPH_EMPTY_ANALYST_VERIFIER_VERSION } from "./task-graph-verification-report.js"

const { loadGraph, readFailureReport, readSponsorship } = vi.hoisted(() => ({ loadGraph: vi.fn(), readFailureReport: vi.fn(), readSponsorship: vi.fn() }))
vi.mock("./task-graph-pg-state.js", () => ({ loadTaskGraph: loadGraph }))
vi.mock("./durable-wait-historical-failure-proof.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./durable-wait-historical-failure-proof.js")>(),
  readConsumedTaskGraphFailureReport: readFailureReport,
}))
vi.mock("./sponsorship-observation-binder.js", () => ({ readSponsorshipWaitObservationsWithClient: readSponsorship }))

const lease: TurnLease = {
  turnId: "turn-1", sessionId: "session-1", ownerId: "worker-1", userId: "user-1", leaseVersion: 2,
  leaseStartedAt: new Date("2026-09-09T10:00:00.000Z"), leaseExpiresAt: new Date("2026-09-09T11:00:00.000Z"),
}
const turn = { id: "turn-1", sessionId: "session-1", userId: "user-1", status: "in_progress", leaseOwnerId: "worker-1", leaseVersion: 2, leaseExpiresAt: lease.leaseExpiresAt, rootTaskId: "root-1" }
const now = new Date("2026-09-09T10:30:00.000Z")
const SESSION_FENCE = 'session."status" NOT IN (\'aborted\', \'archived\')'
type OutcomeOutput = { waitId: string; status: string; targetTaskIds: string[]; matchedTaskIds: string[]; tasks: Array<{ taskId: string; status: string; role?: string | null; result?: unknown; failureReason?: string | null; verificationReport?: unknown; repairReceipt?: unknown }> }
function outputOf(content: unknown): OutcomeOutput {
  if (!content || typeof content !== "object" || Array.isArray(content) || !("output" in content)) throw new Error("missing output")
  const output = content.output
  if (!output || typeof output !== "object" || Array.isArray(output)) throw new Error("invalid output")
  return output as OutcomeOutput
}

function fixture(input: { waitStatus?: string; mode?: "any" | "all"; matchedTaskIds?: string[]; archivedTargetTaskIds?: unknown; archivedMatchedTaskIds?: unknown; waitTargetTaskIds?: unknown; waitMatchedTaskIds?: unknown; consumed?: boolean; corruptConsumed?: boolean; missingConsumedOutcome?: boolean; storedReport?: unknown; storedReceipt?: unknown; snapshot?: unknown; archivedTargetStatuses?: string[]; archivedTargetRole?: string; archivedTargetResults?: unknown[]; targetStatus?: string; targetStatuses?: string[]; targetResults?: unknown[]; targetFailureReasons?: Array<string | null>; targetRole?: string; targetTaskTypes?: string[]; targetAttemptCounts?: number[]; targetRootTaskId?: string; foreign?: boolean; failUpdate?: boolean; large?: boolean; targetCount?: number; malformed?: boolean; sessionStatus?: string; sessionSource?: string; closeBeforeUpdate?: boolean } = {}) {
  const targetIds = Array.from({ length: input.targetCount ?? 1 }, (_, index) => `child-${index + 1}`)
  const mode = input.mode ?? "all"
  const matchedTaskIds = input.matchedTaskIds ?? targetIds
  const outcome = { waitId: input.corruptConsumed ? "wait-other" : "wait-1", status: "ready", targetTaskIds: input.archivedTargetTaskIds ?? targetIds, matchedTaskIds: input.archivedMatchedTaskIds ?? matchedTaskIds, tasks: targetIds.map((taskId, index) => ({ taskId, status: input.archivedTargetStatuses?.[index] ?? input.targetStatuses?.[index] ?? "completed", ...(input.archivedTargetRole !== undefined ? { role: input.archivedTargetRole } : {}), result: input.archivedTargetResults?.[index] ?? null, failureReason: null, ...(input.storedReport ? { verificationReport: input.storedReport } : {}), ...(input.storedReceipt ? { repairReceipt: input.storedReceipt } : {}) })) }
  const result: Record<string, unknown> = input.consumed ? { request: { mode }, ...(input.missingConsumedOutcome ? {} : { outcome }) } : { request: { mode } }
  const wait: Record<string, unknown> = { id: "wait-1", userId: "user-1", sessionId: "session-1", turnId: "turn-1", parentTaskId: "root-1", stepId: "step-1", targetTaskIds: input.waitTargetTaskIds ?? targetIds, mode, status: input.waitStatus ?? "ready", matchedTaskIds: input.waitMatchedTaskIds ?? matchedTaskIds, result, suspendedAt: now, consumedAt: input.consumed ? now : null }
  const state: { wait: Record<string, unknown>; consumedAt: Date | null; result: Record<string, unknown>; updates: number; sessionStatus: string; sessionSource: string; targetStatuses: string[] | null } = { wait, consumedAt: input.consumed ? now : null, result, updates: 0, sessionStatus: input.sessionStatus ?? "running", sessionSource: input.sessionSource ?? "automation", targetStatuses: input.targetStatuses ? [...input.targetStatuses] : null }
  const calls: string[] = []
  const client = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      calls.push(sql)
      if (sql.includes('FROM "agent_wait_conditions"')) {
        if (state.sessionStatus === "aborted" || state.sessionStatus === "archived") {
          if (!sql.includes(SESSION_FENCE)) throw new Error("missing session-state fence")
          return { rows: [], rowCount: 0 }
        }
        return { rows: [state.wait], rowCount: 1 }
      }
      if (sql.includes('FROM "sub_agent_tasks"') && sql.includes("ANY($1::text[])")) return { rows: input.foreign ? [] : targetIds.map((id, index) => {
        const status = state.targetStatuses?.[index] ?? input.targetStatus ?? "completed"
        const defaultResult = input.malformed ? (() => { const value: Record<string, unknown> = { bigint: BigInt(1) }; value.circular = value; return value })() : { safe: input.large ? "x".repeat(10_000) : true, secret: "hide-me" }
        return { id, parentTaskId: "root-1", rootTaskId: input.targetRootTaskId ?? "root-1", turnId: "turn-1", sessionId: "session-1", userId: "user-1", role: input.targetRole ?? "scout", taskType: input.targetTaskTypes?.[index] ?? "scout", attemptCount: input.targetAttemptCounts?.[index] ?? 1, status, context: {}, result: input.targetResults?.[index] ?? defaultResult, failureReason: input.targetFailureReasons?.[index] ?? (status === "failed" ? "provider failed" : null) }
      }), rowCount: input.foreign ? 0 : targetIds.length }
      if (sql.includes('FROM "agent_items"')) return { rows: [{ content: input.snapshot ?? legacyWaitSnapshot(targetIds) }], rowCount: 1 }
      if (sql.includes('FROM "sub_agent_tasks"')) return { rows: [{ id: "root-1", rootTaskId: "root-1", turnId: "turn-1", sessionId: "session-1", userId: "user-1" }], rowCount: 1 }
      if (sql.includes('FROM "agent_steps"')) return { rows: [{ id: "step-1", taskId: "root-1", attempt: 1, status: "waiting_for_tool" }], rowCount: 1 }
      if (sql.includes('UPDATE "agent_wait_conditions"')) {
        if (input.failUpdate) throw new Error("update failed")
        if (input.closeBeforeUpdate) { state.sessionStatus = "aborted"; return { rows: [], rowCount: 0 } }
        state.consumedAt = now; state.result = { ...state.result, outcome: JSON.parse(String(values[0])) as unknown }; state.wait = { ...state.wait, consumedAt: now, result: state.result }; state.updates += 1
        return { rows: [{ id: "wait-1" }], rowCount: 1 }
      }
      return { rows: [], rowCount: 1 }
    },
  }
  return { client, state, calls }
}

const scoutVerification = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout", criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }] } as const
const waitVerificationReport = { verifierVersion: "agent-harness.v2.task-graph-verifier.v1", status: "failed", reasonCode: "criterion_not_met", criteria: [{ criterionId: "candidate-count", status: "failed", reasonCode: "criterion_not_met" }], evidenceDigest: "c".repeat(64), resultDigest: "e".repeat(64) } as const
const resumeFailureReport = { verifierVersion: "agent-harness.v2.task-graph-verifier.v1", status: "unverified", reasonCode: "result_invalid", criteria: [{ criterionId: "candidate-count", status: "unverified", reasonCode: "result_invalid" }], evidenceDigest: null, resultDigest: null } as const
function waitSnapshot(targetIds: readonly string[], verification: unknown = scoutVerification) {
  return { schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: targetIds.map((taskId, index) => ({
    key: index === 0 ? "child" : `child-${index + 1}`, taskId, templateId: "scout", goal: "Search",
    successCriteria: ["Find relevant jobs"], dependsOn: [], depth: 1, verification, verificationDisposition: "typed",
  })) }
}
function legacyWaitSnapshot(targetIds: readonly string[]) {
  return { schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: targetIds.map((taskId, index) => ({
    key: index === 0 ? "child" : `child-${index + 1}`, taskId, templateId: "scout", goal: "Search",
    successCriteria: ["Find relevant jobs"], dependsOn: [], depth: 1,
  })) }
}

const dependencyVerification = {
  schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst",
  criteria: [{ id: "source-match", check: { kind: "findings_from_scout_dependency", dependencyNodeKey: "scout" } }],
} as const
const dependencyReport = {
  verifierVersion: "agent-harness.v2.task-graph-verifier.v1", status: "passed", reasonCode: "criteria_met",
  criteria: [{ criterionId: "source-match", status: "passed", reasonCode: "criteria_met" }], evidenceDigest: "a".repeat(64), resultDigest: "b".repeat(64),
} as const
const boundDependencyReport = { ...dependencyReport, dependencyBindings: [{ nodeKey: "scout", taskId: "scout-task", attemptCount: 1,
  nodeDigest: "c".repeat(64), resultDigest: "d".repeat(64), evidenceDigest: "e".repeat(64), reportDigest: "f".repeat(64) }] }
const emptyAnalystVerification = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst", criteria: [
  { id: "source-coverage", check: { kind: "findings_cover_each_scout_candidates_gte", dependencyNodeKeys: ["scout-a", "scout-b"], minimumPercent: 100 } },
] } as const
const emptyAnalystPrivateReport = {
  verifierVersion: TASK_GRAPH_EMPTY_ANALYST_VERIFIER_VERSION, status: "failed", reasonCode: "criterion_not_met",
  criteria: [{ criterionId: "source-coverage", status: "failed", reasonCode: "criterion_not_met" }],
  evidenceDigest: "a".repeat(64), resultDigest: "b".repeat(64), dependencyBindings: [
    { nodeKey: "scout-a", taskId: "source-task-a", attemptCount: 1, nodeDigest: "c".repeat(64), resultDigest: "d".repeat(64), evidenceDigest: "e".repeat(64), reportDigest: "f".repeat(64) },
    { nodeKey: "scout-b", taskId: "source-task-b", attemptCount: 1, nodeDigest: "1".repeat(64), resultDigest: "2".repeat(64), evidenceDigest: "3".repeat(64), reportDigest: "4".repeat(64) },
  ],
} as const
const emptyAnalystPublicReport = {
  verifierVersion: TASK_GRAPH_EMPTY_ANALYST_VERIFIER_VERSION, status: "failed", reasonCode: "criterion_not_met",
  criteria: [{ criterionId: "source-coverage", status: "failed", reasonCode: "criterion_not_met" }],
  evidenceDigest: "a".repeat(64), resultDigest: "b".repeat(64),
} as const
function dependencySnapshot() {
  return { schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [
    { key: "scout", taskId: "scout-task", templateId: "scout", goal: "Search", successCriteria: ["Find"], dependsOn: [], depth: 1,
      verification: scoutVerification, verificationDisposition: "typed" },
    { key: "analyst", taskId: "child-1", templateId: "analyst", goal: "Assess", successCriteria: ["Score"], dependsOn: ["scout"], depth: 2,
      verification: dependencyVerification, verificationDisposition: "typed" },
  ] }
}
function dependencyLoadedGraph<T>(snapshot: T, result: unknown, status = "completed") {
  return { rootTaskId: "root-1", item: { id: "task-graph:root-1", revision: 2, content: snapshot, createdAt: now }, snapshot, state: null,
    tasks: new Map([["child-1", { id: "child-1", status, role: "analyst", failureReason: null, result }]]) }
}
function emptyAnalystDependencySnapshot() {
  return { schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [
    ...["scout-a", "scout-b"].map(key => ({ key, taskId: `source-task-${key.slice(-1)}`, templateId: "scout", goal: "Search", successCriteria: ["Find"], dependsOn: [], depth: 1, verification: scoutVerification, verificationDisposition: "typed" as const })),
    { key: "analyst", taskId: "child-1", templateId: "analyst", goal: "Assess", successCriteria: ["Coverage"], dependsOn: ["scout-a", "scout-b"], depth: 2, verification: emptyAnalystVerification, verificationDisposition: "typed" as const },
  ] }
}
function consumedEmptyAnalystFixture(archivedReport: unknown, currentReport: unknown) {
  const snapshot = emptyAnalystDependencySnapshot()
  const result = { structuredResult: { schemaVersion: "agent-harness.v2.role-result.v1", role: "analyst", status: "completed", findings: [], evidence: [], summary: "Empty" }, taskGraphVerificationReport: currentReport }
  loadGraph.mockResolvedValue(dependencyLoadedGraph(snapshot, result, "failed"))
  return fixture({ consumed: true, snapshot, targetStatus: "failed", targetRole: "analyst", targetFailureReasons: [null],
    archivedTargetStatuses: ["failed"], archivedTargetRole: "analyst", storedReport: archivedReport, targetResults: [result] })
}

describe("durable wait outcome consumer", () => {
  beforeEach(() => { loadGraph.mockReset(); readFailureReport.mockReset(); readSponsorship.mockReset() })
  it("projects a ready all result and consumes it once", async () => {
    const fake = fixture()
    const projections = await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })
    expect(projections[0]).toMatchObject({ id: "wait-result:wait-1", content: { toolCallId: "wait:wait-1", toolName: "agent.wait", input: { taskIds: ["child-1"], mode: "all" }, status: "completed", output: { status: "ready", matchedTaskIds: ["child-1"] } } })
    expect(fake.state.consumedAt).toBe(now)
    expect(fake.state.result).toMatchObject({ request: { mode: "all" }, outcome: { waitId: "wait-1" } })
    expect(fake.state.updates).toBe(1)
    expect(fake.calls.some(sql => sql.includes(SESSION_FENCE))).toBe(true)
    expect(fake.calls.find(sql => sql.includes('UPDATE "agent_wait_conditions"'))).toContain(SESSION_FENCE)
  })

  it("only includes terminal child details in a ready any receipt", async () => {
    const fake = fixture({ mode: "any", targetCount: 2, matchedTaskIds: ["child-1"], targetStatuses: ["completed", "queued"], targetResults: [{ current: "completed-result" }, { stale: "prior-attempt-result" }], targetFailureReasons: [null, "prior-attempt-error"] })
    const projections = await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })
    const output = outputOf(projections[0]!.content)
    expect(output.matchedTaskIds).toEqual(["child-1"])
    expect(output.tasks).toMatchObject([
      { taskId: "child-1", status: "completed", result: { current: "completed-result" } },
      { taskId: "child-2", status: "queued", result: null, failureReason: null },
    ])
    expect(fake.state.wait.matchedTaskIds).toEqual(["child-1"])
    expect(JSON.stringify(output)).not.toContain("prior-attempt-result")
    expect(JSON.stringify(output)).not.toContain("prior-attempt-error")
  })

  it("projects the server-owned target role", async () => {
    const fake = fixture({ targetRole: "analyst" })
    const projections = await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })
    expect(projections[0]?.content).toMatchObject({ output: { tasks: [{ taskId: "child-1", role: "analyst" }] } })
  })

  it("persists only caller-read sponsorship status for a completed matched Scout and replays its canonical Job ID", async () => {
    const jobId = "11111111-1111-4111-8111-111111111111"
    const frame = { jobId, sourceRef: "saved_job_listing", observation: { schemaVersion: "agent-harness.v2.job-sponsorship-observation-public.v1", status: "not_checked", reason: "not_performed" }, guidance: "Use owner-scoped jobs.get for this Job. Sponsorship interpretation remains unverified without an independent same-role, same-country review bound to the exact source." }
    const scout = { structuredResult: { schemaVersion: "agent-harness.v2.role-result.v1", role: "scout", status: "completed", candidates: [{ jobId, source: "greenhouse", url: "https://jobs.example/1" }] } }
    readSponsorship.mockResolvedValue([frame])
    const fresh = fixture({ targetRole: "scout", targetTaskTypes: ["job_discovery"], targetResults: [scout] })
    const generated = outputOf((await consumeDurableWaitOutcomes({ client: fresh.client as never, lease, turn, now }))[0]!.content)
    expect(generated.tasks[0]?.result).toMatchObject({ sponsorshipObservations: [{ jobId, observation: { status: "not_checked" } }] })
    expect(fresh.state.result).toMatchObject({ outcome: { tasks: [{ result: { sponsorshipObservations: [{ jobId }] } }] } })
    expect(readSponsorship).toHaveBeenCalledTimes(1)

    const replay = fixture({ consumed: true, targetRole: "scout", targetTaskTypes: ["job_discovery"], archivedTargetRole: "scout", targetResults: [scout], archivedTargetResults: [{ ...scout, sponsorshipObservations: [frame] }] })
    const restored = outputOf((await consumeDurableWaitOutcomes({ client: replay.client as never, lease, turn, now }))[0]!.content)
    expect(restored.tasks[0]?.result).toMatchObject({ sponsorshipObservations: [{ jobId, observation: { status: "not_checked" } }] })
    expect(replay.state.updates).toBe(0)
    expect(readSponsorship).toHaveBeenCalledTimes(1)
  })

  it("strips forged task result status and preserves the wait when the optional reader throws", async () => {
    const forged = { sponsorshipObservations: [{ jobId: "11111111-1111-4111-8111-111111111111", claim: "eligible" }] }
    const fake = fixture({ targetRole: "scout", targetTaskTypes: ["job_discovery"], targetResults: [forged] })
    readSponsorship.mockRejectedValue(new Error("private SQL details"))
    const output = outputOf((await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now }))[0]!.content)
    expect(output.status).toBe("ready")
    expect(JSON.stringify(output)).not.toContain("sponsorshipObservations")
    expect(JSON.stringify(output)).not.toContain("private SQL details")
  })

  it("projects only a strict bounded report whose criteria match the immutable snapshot", async () => {
    const snapshot = waitSnapshot(["child-1"])
    const valid = fixture({ snapshot, targetStatus: "failed", targetResults: [{ taskGraphVerificationReport: waitVerificationReport, raw: "must-not-surface" }] })
    const outcome = outputOf((await consumeDurableWaitOutcomes({ client: valid.client as never, lease, turn, now }))[0]!.content)
    expect(outcome.tasks[0]).toMatchObject({ verificationReport: waitVerificationReport })
    expect(Object.keys(outcome.tasks[0]!.verificationReport as object).sort()).toEqual(["criteria", "evidenceDigest", "reasonCode", "resultDigest", "status", "verifierVersion"])
    expect(JSON.stringify(outcome)).not.toContain("must-not-surface")

    const malformed = fixture({ snapshot, targetStatus: "failed", targetResults: [{ taskGraphVerificationReport: { ...waitVerificationReport, criteria: [{ ...waitVerificationReport.criteria[0], criterionId: "foreign" }], raw: "must-not-surface" } }] })
    await expect(consumeDurableWaitOutcomes({ client: malformed.client as never, lease, turn, now })).rejects.toThrow("wait_consume_verification_report_invalid")
    expect(malformed.state.updates).toBe(0)
  })

  it("revalidates a consumed report against the snapshot before replay", async () => {
    const snapshot = waitSnapshot(["child-1"])
    const fake = fixture({ consumed: true, snapshot, targetStatuses: ["failed"], storedReport: waitVerificationReport })
    const outcome = outputOf((await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now }))[0]!.content)
    expect(outcome.tasks[0]).toMatchObject({ verificationReport: waitVerificationReport })
    expect(fake.state.updates).toBe(0)
    const corrupt = fixture({ consumed: true, snapshot, targetStatuses: ["failed"], storedReport: { ...waitVerificationReport, criteria: [] } })
    await expect(consumeDurableWaitOutcomes({ client: corrupt.client as never, lease, turn, now })).rejects.toThrow("wait_consume_outcome_invalid")
  })

  it.each([
    ["output_budget_exhausted", "task_graph_verification_unverified", null],
    ["task_graph_verification_unverified", "output_budget_exhausted", null],
    ["output_budget_exhausted", "output_budget_exhausted", "output_budget_exhausted"],
    ["archived failure", "current failure", "archived failure"],
  ] as const)("replays archived cause %s against current cause %s without dropping the wait", async (archived, authoritative, expected) => {
    const fake = fixture({
      consumed: true, snapshot: waitSnapshot(["child-1"]), targetStatuses: ["failed"], targetRole: "scout",
      targetTaskTypes: ["job_discovery"], archivedTargetRole: "scout", targetFailureReasons: [authoritative],
      storedReport: resumeFailureReport, targetResults: [{ taskGraphVerificationReport: resumeFailureReport }],
    })
    const archive = fake.state.result.outcome as OutcomeOutput
    archive.tasks[0]!.failureReason = archived
    const projections = await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })
    expect(outputOf(projections[0]!.content)).toMatchObject({
      waitId: "wait-1", status: "ready", targetTaskIds: ["child-1"], matchedTaskIds: ["child-1"],
      tasks: [{ taskId: "child-1", status: "failed", role: "scout", result: null,
        failureReason: expected, verificationReport: resumeFailureReport }],
    })
    expect(archive.tasks[0]!.failureReason).toBe(archived)
    expect(fake.state.updates).toBe(0)
    expect(readFailureReport).not.toHaveBeenCalled()
  })

  it("replays a consumed failed report from server proof when the current graph removed its typed node", async () => {
    readFailureReport.mockResolvedValue({ criterionIds: ["candidate-count"], report: resumeFailureReport })
    const snapshot = { schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [] }
    const fake = fixture({ consumed: true, snapshot, targetStatus: "failed", targetRole: "scout", targetTaskTypes: ["job_discovery"],
      targetFailureReasons: ["child_resume_unavailable"], archivedTargetStatuses: ["failed"], storedReport: resumeFailureReport,
      targetResults: [{ taskGraphVerificationReport: resumeFailureReport }] })
    const projections = await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })
    expect(outputOf(projections[0]!.content).tasks[0]).toMatchObject({ status: "failed", verificationReport: resumeFailureReport })
    expect(readFailureReport).toHaveBeenCalledWith(fake.client, expect.objectContaining({
      scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1" },
      task: expect.objectContaining({ id: "child-1", status: "failed", attemptCount: 1, role: "scout", taskType: "job_discovery", failureReason: "child_resume_unavailable" }),
      archivedReport: resumeFailureReport,
    }))
    expect(fake.state.updates).toBe(0)
  })

  it("keeps the failed-report history fallback unavailable to fresh waits or invalid proofs", async () => {
    const snapshot = { schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [] }
    readFailureReport.mockResolvedValue({ criterionIds: ["candidate-count"], report: resumeFailureReport })
    const fresh = fixture({ snapshot, targetStatus: "failed", targetRole: "scout", targetTaskTypes: ["job_discovery"], targetFailureReasons: ["child_resume_unavailable"],
      storedReport: resumeFailureReport, targetResults: [{ taskGraphVerificationReport: resumeFailureReport }] })
    await expect(consumeDurableWaitOutcomes({ client: fresh.client as never, lease, turn, now })).rejects.toThrow("wait_consume_verification_report_invalid")
    expect(readFailureReport).not.toHaveBeenCalled()

    readFailureReport.mockResolvedValue(null)
    const invalid = fixture({ consumed: true, snapshot, targetStatus: "failed", targetRole: "scout", targetTaskTypes: ["job_discovery"], targetFailureReasons: ["child_resume_unavailable"],
      archivedTargetStatuses: ["failed"], storedReport: resumeFailureReport, targetResults: [{ taskGraphVerificationReport: resumeFailureReport }] })
    await expect(consumeDurableWaitOutcomes({ client: invalid.client as never, lease, turn, now })).rejects.toThrow("wait_consume_outcome_invalid")
    expect(readFailureReport).toHaveBeenCalledTimes(1)
    expect(invalid.state.updates).toBe(0)

    readFailureReport.mockClear()
    const otherValidReport = { ...resumeFailureReport, reasonCode: "result_ambiguous", criteria: [{ criterionId: "candidate-count", status: "unverified", reasonCode: "result_ambiguous" }] } as const
    readFailureReport.mockResolvedValue({ criterionIds: ["candidate-count"], report: otherValidReport })
    const mismatched = fixture({ consumed: true, snapshot, targetStatus: "failed", targetRole: "scout", targetTaskTypes: ["job_discovery"], targetFailureReasons: ["child_resume_unavailable"],
      archivedTargetStatuses: ["failed"], storedReport: resumeFailureReport, targetResults: [{ taskGraphVerificationReport: resumeFailureReport }] })
    await expect(consumeDurableWaitOutcomes({ client: mismatched.client as never, lease, turn, now })).rejects.toThrow("wait_consume_outcome_invalid")
    expect(mismatched.state.updates).toBe(0)

    readFailureReport.mockClear()
    readFailureReport.mockResolvedValue({ criterionIds: ["candidate-count"], report: resumeFailureReport })
    const nonFailed = fixture({ consumed: true, snapshot, targetStatus: "completed", targetRole: "scout", targetTaskTypes: ["job_discovery"],
      archivedTargetStatuses: ["failed"], storedReport: resumeFailureReport, targetResults: [{ taskGraphVerificationReport: resumeFailureReport }] })
    await expect(consumeDurableWaitOutcomes({ client: nonFailed.client as never, lease, turn, now })).rejects.toThrow("wait_consume_outcome_invalid")
    expect(readFailureReport).not.toHaveBeenCalled()
  })

  it("revalidates live cross-node wait output and exposes only the public report", async () => {
    const snapshot = dependencySnapshot(), result = { structuredResult: { schemaVersion: "agent-harness.v2.role-result.v1", role: "analyst", status: "completed", findings: [], evidence: [], summary: "ok" }, taskGraphVerificationReport: boundDependencyReport }
    loadGraph.mockResolvedValue(dependencyLoadedGraph(snapshot, result))
    const fake = fixture({ snapshot, targetStatus: "completed", targetRole: "analyst", targetResults: [result] })
    const output = outputOf((await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now }))[0]!.content)
    expect(loadGraph).toHaveBeenCalledTimes(1)
    expect(loadGraph.mock.calls[0]?.[2]).toBe(false)
    expect(output.tasks[0]?.verificationReport).toEqual(dependencyReport)
    expect(JSON.stringify(output)).not.toContain("dependencyBindings")
  })

  it.each([false, true])("omits a superseded repair's current evidence with previously consumed=%s", async consumed => {
    const graph = dependencySnapshot(), original = { ...graph.nodes[1]!, taskId: "original-task" }
    const repairOf = { graphRootTaskId: "root-1", nodeKey: original.key, taskId: original.taskId, criterionIds: ["source-match"] }
    const repair = { ...original, key: "coverage-repair", taskId: "child-1", repairOf }
    const snapshot = { ...graph, nodes: [graph.nodes[0]!, original, repair] }
    const receipt = { schemaVersion: TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION, graphRootTaskId: "root-1", targetNodeKey: original.key,
      targetTaskId: original.taskId, criterionIds: ["source-match"], repairNodeKey: repair.key, repairTaskId: repair.taskId,
      verifierVersion: dependencyReport.verifierVersion, evidenceDigest: dependencyReport.evidenceDigest }
    const result = { taskGraphVerificationReport: boundDependencyReport, taskGraphRepairReceipt: receipt, details: "old finding" }
    const ready = dependencyLoadedGraph(snapshot, result)
    const fake = fixture({ snapshot, targetCount: 2, targetRole: "analyst", targetResults: [result, { summary: "other result" }] })
    if (consumed) {
      loadGraph.mockResolvedValueOnce(ready)
      const observed = await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })
      expect(outputOf(observed[0]!.content).tasks[0]).toMatchObject({ repairReceipt: receipt, verificationReport: dependencyReport })
    }

    loadGraph.mockResolvedValue({ ...ready, state: { unavailableResultNodeKeys: new Set([original.key, repair.key]) } })
    const priorBytes = JSON.stringify(fake.state.result)
    const current = await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })
    const output = outputOf(current[0]!.content)
    expect(output.matchedTaskIds).toEqual(["child-1", "child-2"])
    expect(output.tasks[0]).toEqual({ taskId: "child-1", role: "analyst", status: "completed", result: null, failureReason: null })
    expect(output.tasks[1]).toMatchObject({ taskId: "child-2", status: "completed", result: { summary: "other result" } })
    expect(fake.state.updates).toBe(1)
    expect(JSON.stringify(fake.state.result)).toContain(receipt.evidenceDigest)
    if (consumed) expect(JSON.stringify(fake.state.result)).toBe(priorBytes)
  })

  it("replays the exact safe empty Analyst v2 report from its current private proof", async () => {
    const snapshot = emptyAnalystDependencySnapshot(), result = {
      structuredResult: { schemaVersion: "agent-harness.v2.role-result.v1", role: "analyst", status: "completed", findings: [], evidence: [], summary: "Empty" },
      taskGraphVerificationReport: emptyAnalystPrivateReport,
    }
    loadGraph.mockResolvedValue(dependencyLoadedGraph(snapshot, result, "failed"))
    const fake = fixture({ snapshot, targetStatus: "failed", targetRole: "analyst", targetFailureReasons: [null], targetResults: [result] })
    const first = outputOf((await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now }))[0]!.content)
    expect(first.tasks[0]?.verificationReport).toEqual(emptyAnalystPublicReport)
    expect(JSON.stringify(fake.state.result)).not.toContain("dependencyBindings")
    expect(JSON.stringify(fake.state.result)).not.toContain("source-task-a")
    expect(JSON.stringify(fake.state.result)).not.toContain("source-task-b")
    const replayed = outputOf((await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now }))[0]!.content)
    expect(replayed.tasks[0]?.verificationReport).toEqual(emptyAnalystPublicReport)
    expect(Object.keys(replayed.tasks[0]!.verificationReport as object).sort()).toEqual([
      "criteria", "evidenceDigest", "reasonCode", "resultDigest", "status", "verifierVersion",
    ])
    expect(JSON.stringify(replayed)).not.toContain("dependencyBindings")
    expect(JSON.stringify(replayed)).not.toContain("source-task-a")
    expect(JSON.stringify(replayed)).not.toContain("source-task-b")
    expect(fake.state.updates).toBe(1)
    expect(loadGraph).toHaveBeenCalledTimes(2)
  })

  it("rejects altered public v2 reports and stale or mismatched current private proofs on replay", async () => {
    const cases: Array<{ archived: unknown; current: unknown }> = [
      { archived: { ...emptyAnalystPublicReport, evidenceDigest: "9".repeat(64) }, current: emptyAnalystPrivateReport },
      { archived: { ...emptyAnalystPublicReport, unexpected: true }, current: emptyAnalystPrivateReport },
      { archived: { ...emptyAnalystPublicReport, dependencyBindings: emptyAnalystPrivateReport.dependencyBindings }, current: emptyAnalystPrivateReport },
      { archived: emptyAnalystPublicReport, current: { ...emptyAnalystPrivateReport, evidenceDigest: "9".repeat(64) } },
      { archived: emptyAnalystPublicReport, current: { ...emptyAnalystPrivateReport, dependencyBindings: [
        { ...emptyAnalystPrivateReport.dependencyBindings[0]!, nodeKey: "scout-c" },
        { ...emptyAnalystPrivateReport.dependencyBindings[1]!, nodeKey: "scout-d" },
      ] } },
      { archived: emptyAnalystPublicReport, current: { ...emptyAnalystPrivateReport, dependencyBindings: [] } },
    ]
    for (const value of cases) {
      const fake = consumedEmptyAnalystFixture(value.archived, value.current)
      await expect(consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })).rejects.toThrow("wait_consume_outcome_invalid")
      expect(fake.state.updates).toBe(0)
    }
  })

  it("rejects a stale archived cross-node report even when the current source binding revalidates", async () => {
    const snapshot = dependencySnapshot(), currentReport = { ...boundDependencyReport, evidenceDigest: "9".repeat(64) }
    const result = { taskGraphVerificationReport: currentReport }
    loadGraph.mockResolvedValue(dependencyLoadedGraph(snapshot, result))
    const fake = fixture({ consumed: true, snapshot, targetStatus: "completed", targetRole: "analyst", targetResults: [result], storedReport: dependencyReport })
    await expect(consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })).rejects.toThrow("wait_consume_outcome_invalid")
    expect(loadGraph).toHaveBeenCalledTimes(1)
    expect(fake.state.updates).toBe(0)
  })

  it.each([false, true])("blocks %s cross-node wait output when fresh source binding validation fails", async consumed => {
    loadGraph.mockResolvedValue({ rootTaskId: "root-1", item: null, snapshot: null, state: null, tasks: new Map() })
    const snapshot = dependencySnapshot(), fake = fixture({ consumed, snapshot, targetStatus: "completed", targetRole: "analyst",
      targetResults: [{ taskGraphVerificationReport: boundDependencyReport }], storedReport: dependencyReport })
    await expect(consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })).rejects.toThrow("wait_consume_verification_report_invalid")
    expect(fake.state.updates).toBe(0)
  })

  it("rejects a terminal typed task with a missing server report and keeps legacy snapshots compatible", async () => {
    const typed = fixture({ snapshot: waitSnapshot(["child-1"]), targetStatus: "completed" })
    await expect(consumeDurableWaitOutcomes({ client: typed.client as never, lease, turn, now })).rejects.toThrow("wait_consume_verification_report_invalid")
    expect(typed.state.updates).toBe(0)
    const legacy = fixture({ targetStatus: "completed" })
    await expect(consumeDurableWaitOutcomes({ client: legacy.client as never, lease, turn, now })).resolves.toHaveLength(1)
    expect(legacy.state.updates).toBe(1)
  })

  it("projects a passing repair receipt separately from the target's failed report", async () => {
    const nodes = waitSnapshot(["child-1", "child-2"]).nodes
    const repairOf = { graphRootTaskId: "root-1", nodeKey: "child", taskId: "child-1", criterionIds: ["candidate-count"] }
    const snapshot = { schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [nodes[0], { ...nodes[1]!, repairOf }] }
    const passed = { ...waitVerificationReport, status: "passed", reasonCode: "criteria_met", criteria: [{ criterionId: "candidate-count", status: "passed", reasonCode: "criteria_met" }], evidenceDigest: "d".repeat(64) }
    const receipt = {
      schemaVersion: TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION, graphRootTaskId: "root-1", targetNodeKey: "child", targetTaskId: "child-1", criterionIds: ["candidate-count"],
      repairNodeKey: "child-2", repairTaskId: "child-2", verifierVersion: "agent-harness.v2.task-graph-verifier.v1", evidenceDigest: passed.evidenceDigest,
    }
    const fake = fixture({ snapshot, targetCount: 2, targetStatuses: ["failed", "completed"], targetResults: [
      { taskGraphVerificationReport: waitVerificationReport }, { taskGraphVerificationReport: passed, taskGraphRepairReceipt: receipt },
    ] })
    const outcome = outputOf((await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now }))[0]!.content)
    expect(outcome.tasks[0]).toMatchObject({ verificationReport: waitVerificationReport })
    expect(outcome.tasks[0]).not.toHaveProperty("repairReceipt")
    expect(outcome.tasks[1]).toMatchObject({ verificationReport: passed, repairReceipt: receipt })
  })

  it("persists and replays the maximum eight-child by eight-criterion report set without raw outputs", async () => {
    const targetIds = Array.from({ length: 8 }, (_, index) => `child-${index + 1}`)
    const criterionIds = Array.from({ length: 8 }, (_, index) => `criterion-${index}-${"x".repeat(52)}`)
    const verification = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout", criteria: criterionIds.map(id => ({ id, check: { kind: "candidate_count_gte", minimum: 1 } })) }
    const report = {
      verifierVersion: "agent-harness.v2.task-graph-verifier.v1", status: "unverified", reasonCode: "canonical_evidence_missing",
      criteria: criterionIds.map(criterionId => ({ criterionId, status: "unverified", reasonCode: "canonical_evidence_missing" })), evidenceDigest: null, resultDigest: null,
    }
    const targetResults = targetIds.map(() => ({ taskGraphVerificationReport: report, rawOutput: "private evidence payload" }))
    const fake = fixture({ targetCount: 8, snapshot: waitSnapshot(targetIds, verification), targetStatuses: Array(8).fill("failed"), targetResults })
    const first = outputOf((await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now }))[0]!.content)
    expect(first.tasks).toHaveLength(8)
    expect(first.tasks.every(task => (task.verificationReport as { criteria: unknown[] } | undefined)?.criteria.length === 8)).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(first), "utf8")).toBeLessThanOrEqual(16 * 1024)
    expect(JSON.stringify(first)).not.toContain("private evidence payload")
    const replayed = outputOf((await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now }))[0]!.content)
    expect(replayed).toEqual(first)
    expect(JSON.stringify(replayed)).not.toContain("private evidence payload")
    expect(fake.state.updates).toBe(1)
  })

  it("keeps timeout and failed child status explicit in the outcome", async () => {
    const fake = fixture({ waitStatus: "timed_out", targetStatus: "failed" })
    const projections = await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })
    expect(projections[0]?.content).toMatchObject({ output: { status: "timed_out", tasks: [{ status: "failed", failureReason: "provider failed" }] } })
    expect(JSON.stringify(projections)).not.toContain("hide-me")
  })

  it("persists and replays an interrupted wait without rewriting live child statuses", async () => {
    const fake = fixture({ waitStatus: "interrupted", matchedTaskIds: [], targetCount: 2, targetStatuses: ["running", "queued"] })
    const first = (await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now }))[0]
    const firstOutput = outputOf(first!.content)
    expect(firstOutput).toMatchObject({ status: "interrupted", matchedTaskIds: [], tasks: [
      { taskId: "child-1", status: "running", result: null, failureReason: null },
      { taskId: "child-2", status: "queued", result: null, failureReason: null },
    ] })
    fake.state.targetStatuses = ["completed", "failed"]
    const replay = (await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now }))[0]
    expect(outputOf(replay!.content)).toEqual(firstOutput)
    expect(fake.state.targetStatuses).toEqual(["completed", "failed"])
    expect(fake.state.wait.status).toBe("interrupted")
    expect(fake.state.updates).toBe(1)
  })

  it("replays an interrupted all wait with a partial terminal match after another child finishes", async () => {
    const fake = fixture({ waitStatus: "interrupted", mode: "all", matchedTaskIds: ["child-1"], targetCount: 2, targetStatuses: ["completed", "running"] })
    const first = (await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now }))[0]
    const firstOutput = outputOf(first!.content)
    expect(firstOutput).toMatchObject({ status: "interrupted", matchedTaskIds: ["child-1"], tasks: [
      { taskId: "child-1", status: "completed" },
      { taskId: "child-2", status: "running", result: null },
    ] })
    fake.state.targetStatuses = ["completed", "failed"]
    const replay = (await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now }))[0]
    expect(outputOf(replay!.content)).toEqual(firstOutput)
    expect(fake.state.targetStatuses).toEqual(["completed", "failed"])
    expect(fake.state.updates).toBe(1)
  })

  it("bounds a large child result in the durable projection", async () => {
    const fake = fixture({ large: true })
    const projections = await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })
    expect(projections[0]?.content).toMatchObject({ output: { tasks: [{ result: { truncated: true } }] } })
  })

  it("keeps an eight-child projection within the UTF-8 replay limit", async () => {
    const targetIds = Array.from({ length: 8 }, (_, index) => `child-${index + 1}`)
    const fake = fixture({ large: true, targetCount: 8 })
    const projections = await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })
    const output = outputOf(projections[0]!.content)
    expect(Buffer.byteLength(JSON.stringify(output), "utf8")).toBeLessThanOrEqual(16 * 1024)
    expect(output).toMatchObject({ waitId: "wait-1", status: "ready", targetTaskIds: targetIds, matchedTaskIds: targetIds })
    expect(output.tasks).toHaveLength(8)
    expect(output.tasks.map(task => [task.taskId, task.status])).toEqual(targetIds.map(taskId => [taskId, "completed"]))
  })

  it("summarizes malformed child results without throwing", async () => {
    const fake = fixture({ malformed: true })
    const projections = await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })
    expect(projections).toHaveLength(1)
    const output = outputOf(projections[0]!.content)
    expect(Buffer.byteLength(JSON.stringify(output), "utf8")).toBeLessThanOrEqual(8192)
    expect(output).toMatchObject({ tasks: [{ taskId: "child-1", status: "completed", result: { truncated: true } }] })
  })

  it("rebuilds a legacy persisted outcome as a canonical projection without writing a second receipt", async () => {
    const fake = fixture({ consumed: true })
    const projections = await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })
    expect(projections).toHaveLength(1)
    expect(projections[0]?.content).toMatchObject({ toolCallId: "wait:wait-1", toolName: "agent.wait", output: { waitId: "wait-1", status: "ready" } })
    expect(outputOf(projections[0]!.content).tasks[0]?.role).toBeNull()
    expect(fake.state.updates).toBe(0)
  })

  it.each([{ corruptConsumed: true }, { missingConsumedOutcome: true }])("fails closed when a consumed wait has no valid persisted outcome", async input => {
    const fake = fixture({ consumed: true, ...input })
    await expect(consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })).rejects.toThrow("wait_consume_outcome_invalid")
    expect(fake.state.updates).toBe(0)
    expect(fake.state.consumedAt).toBe(now)
  })

  it("rejects a consumed archive whose matched tasks conflict with the durable wait row", async () => {
    const fake = fixture({ consumed: true, mode: "any", targetCount: 2, matchedTaskIds: ["child-1"], archivedMatchedTaskIds: ["child-2"] })
    await expect(consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })).rejects.toThrow("wait_consume_outcome_invalid")
  })

  it("rejects a consumed archive when a matched task status conflicts with its authoritative row", async () => {
    const fake = fixture({ consumed: true, targetStatus: "failed", archivedTargetStatuses: ["completed"] })
    await expect(consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })).rejects.toThrow("wait_consume_outcome_invalid")
    expect(fake.state.updates).toBe(0)
  })

  it.each(["passed", "skipped"])("rejects a matched archive with non-canonical terminal status %s even when its row agrees", async status => {
    const fake = fixture({ consumed: true, targetStatus: status, archivedTargetStatuses: [status] })
    await expect(consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })).rejects.toThrow("wait_consume_outcome_invalid")
  })

  it("rejects a consumed archive when a target role conflicts with its authoritative row", async () => {
    const fake = fixture({ consumed: true, targetRole: "scout", archivedTargetRole: "analyst" })
    await expect(consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })).rejects.toThrow("wait_consume_outcome_invalid")
    expect(fake.state.updates).toBe(0)
  })

  it("replays the archived non-matched any target after its live row advances", async () => {
    const fake = fixture({ consumed: true, mode: "any", targetCount: 2, matchedTaskIds: ["child-1"], archivedTargetStatuses: ["completed", "queued"], targetStatuses: ["completed", "completed"] })
    const outcome = outputOf((await consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now }))[0]!.content)
    expect(outcome.tasks).toMatchObject([
      { taskId: "child-1", status: "completed" },
      { taskId: "child-2", status: "queued", result: null, failureReason: null },
    ])
    expect(fake.state.updates).toBe(0)
  })

  it("rejects an unknown status in a consumed non-matched any snapshot", async () => {
    const fake = fixture({ consumed: true, mode: "any", targetCount: 2, matchedTaskIds: ["child-1"], archivedTargetStatuses: ["completed", "unknown"], targetStatuses: ["completed", "completed"] })
    await expect(consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })).rejects.toThrow("wait_consume_outcome_invalid")
    expect(fake.state.updates).toBe(0)
  })

  it("rejects a consumed ready-all archive with only a subset of targets matched", async () => {
    const fake = fixture({ consumed: true, mode: "all", targetCount: 2, matchedTaskIds: ["child-1"] })
    await expect(consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })).rejects.toThrow("wait_consume_outcome_invalid")
  })

  it("fails closed for a fresh ready-all wait with incomplete canonical matches", async () => {
    const fake = fixture({ mode: "all", targetCount: 2, matchedTaskIds: ["child-1"] })
    await expect(consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })).rejects.toThrow("wait_consume_outcome_invalid")
    expect(fake.state.updates).toBe(0)
  })

  it.each([
    { archivedMatchedTaskIds: ["child-1", "child-1"] },
    { archivedMatchedTaskIds: ["foreign-task"] },
  ])("rejects a consumed archive with duplicated or foreign matched ids", async ({ archivedMatchedTaskIds }) => {
    const fake = fixture({ consumed: true, targetCount: 2, matchedTaskIds: ["child-1"], archivedMatchedTaskIds })
    await expect(consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })).rejects.toThrow("wait_consume_outcome_invalid")
  })

  it.each([
    { waitTargetTaskIds: ["child-1", 7] },
    { waitTargetTaskIds: ["child-1", ""] },
    { waitTargetTaskIds: "child-1" },
    { waitTargetTaskIds: JSON.stringify(["child-1"]) },
    { waitMatchedTaskIds: ["child-1", "child-1"] },
    { waitMatchedTaskIds: JSON.stringify(["child-1"]) },
    { archivedTargetTaskIds: ["child-1", "child-1"] },
    { archivedTargetTaskIds: JSON.stringify(["child-1"]) },
    { archivedMatchedTaskIds: ["child-1", null] },
    { archivedMatchedTaskIds: JSON.stringify(["child-1"]) },
  ])("fails closed for malformed consumed target or matched ID arrays", async input => {
    const fake = fixture({ consumed: true, ...input })
    await expect(consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })).rejects.toThrow("wait_consume_outcome_invalid")
    expect(fake.state.updates).toBe(0)
  })

  it("fails closed for stale ownership and foreign lineage", async () => {
    const stale = { ...turn, leaseOwnerId: "other-worker" }
    const fake = fixture()
    await expect(consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn: stale, now })).rejects.toThrow("wait_consume_turn_fenced")
    const foreign = fixture({ foreign: true })
    await expect(consumeDurableWaitOutcomes({ client: foreign.client as never, lease, turn, now })).resolves.toEqual([])
    expect(foreign.state.updates).toBe(0)
    const consumedForeign = fixture({ consumed: true, foreign: true })
    await expect(consumeDurableWaitOutcomes({ client: consumedForeign.client as never, lease, turn, now })).rejects.toThrow("wait_consume_outcome_invalid")
    expect(consumedForeign.calls.some(sql => sql.includes("ANY($1::text[])"))).toBe(true)
    const wrongRoot = fixture({ consumed: true, targetRootTaskId: "other-root" })
    await expect(consumeDurableWaitOutcomes({ client: wrongRoot.client as never, lease, turn, now })).rejects.toThrow("wait_consume_outcome_invalid")
  })

  it("leaves consumedAt unchanged when the receipt write fails", async () => {
    const fake = fixture({ failUpdate: true })
    await expect(consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })).rejects.toThrow("update failed")
    expect(fake.state.consumedAt).toBeNull()
    expect(fake.state.updates).toBe(0)
  })

  it.each(["aborted", "archived"])("does not consume a %s session outcome", async sessionStatus => {
    const fake = fixture({ sessionStatus })
    await expect(consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })).resolves.toEqual([])
    expect(fake.state.updates).toBe(0)
    expect(fake.state.consumedAt).toBeNull()
    expect(fake.calls.some(sql => sql.includes('UPDATE "agent_wait_conditions"'))).toBe(false)
  })

  it.each(["running", "paused", "waiting_for_user"])("keeps %s session outcome consumption compatible", async sessionStatus => {
    const fake = fixture({ sessionStatus })
    await expect(consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })).resolves.toHaveLength(1)
    expect(fake.state.updates).toBe(1)
  })

  it.each(["user", "system"])("keeps ordinary %s session outcome consumption compatible", async sessionSource => {
    const fake = fixture({ sessionSource })
    await expect(consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })).resolves.toHaveLength(1)
    expect(fake.state.updates).toBe(1)
  })

  it("does not consume when the session closes at the conditional outcome write", async () => {
    const fake = fixture({ closeBeforeUpdate: true })
    await expect(consumeDurableWaitOutcomes({ client: fake.client as never, lease, turn, now })).resolves.toEqual([])
    expect(fake.state.updates).toBe(0)
    expect(fake.state.consumedAt).toBeNull()
  })
})
