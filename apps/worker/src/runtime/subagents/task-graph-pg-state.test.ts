import { describe, expect, it, vi } from "vitest"
import type pg from "pg"

import { currentTaskGraph, loadTaskGraph, lockTaskGraphScope } from "./task-graph-pg-state.js"
import type { GraphIdentityScope, GraphScope, GraphTaskRow } from "./task-graph-pg-state.js"
import { canonicalTaskGraphJson, parseTaskGraphSnapshot, taskGraphItemId, taskGraphSnapshot, taskGraphState, TASK_GRAPH_SNAPSHOT_VERSION } from "./task-graph-snapshot.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION, TASK_GRAPH_RESULT_PROJECTION_SCHEMA } from "./task-graph-command-port.js"
import { ROLE_RESULT_SCHEMA } from "./role-results.js"
import { TASK_GRAPH_NATIVE_METADATA_VERSION, TASK_GRAPH_NATIVE_TEMPLATE_ID } from "./task-graph-native-state.js"
import { DISCOVERY_ATTEMPT_HEALTH_SCHEMA_VERSION } from "./child-discovery-attempt.js"
import { SCHEDULED_GATE_NODE_CRITERIA, SCHEDULED_GATE_NODE_GOAL, SCHEDULED_GATE_OUTPUT_SCHEMA,
  SCHEDULED_GATE_ROLE, SCHEDULED_GATE_TASK_TYPE, scheduledGateCandidateSetDigest } from "./scheduled-gate-contract.js"
import { SCHEDULED_AUDIT_NODE_CRITERIA, SCHEDULED_AUDIT_NODE_GOAL, SCHEDULED_AUDIT_OUTPUT_SCHEMA,
  SCHEDULED_AUDIT_ROLE, SCHEDULED_AUDIT_TASK_TYPE, SCHEDULED_AUDIT_TEMPLATE_ID } from "./scheduled-audit-contract.js"
import { SCHEDULED_PREPARE_PROOF_FACTS_SCHEMA } from "./scheduled-prepare-task-graph-verification.js"
import { NESTED_SCOUT_PROFILE_MARKER } from "./nested-scout-profile.js"

type QueryResult = { rows: Array<Record<string, unknown>>; rowCount: number }
type QueryCall = { sql: string; values: readonly unknown[] }
type ClientOptions = {
  itemContent?: unknown
  turnSource?: string
  turnExecutionMode?: string | null
  taskRows?: Array<Record<string, unknown>>
  events?: Array<Record<string, unknown>>
  sourceStepRows?: Array<Record<string, unknown>>
  failFence?: "session" | "turn" | "parent" | "step"
  sessionLockWait?: () => Promise<void>
  expireDuringSessionLockWait?: "turn" | "parent"
  rootLeaseOwner?: string | null
  rootLeaseExpired?: boolean
  rootInterrupted?: boolean
}

const empty: QueryResult = { rows: [], rowCount: 0 }
const identity: GraphIdentityScope = {
  userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
}
const scope: GraphScope = {
  ...identity, stepId: "step-1", turnLeaseOwner: "turn-owner", turnLeaseVersion: 3,
  parentLeaseOwner: "parent-owner", parentAttemptCount: 2,
}

function validSnapshot(nodeCount = 1) {
  return {
    schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION,
    nodes: Array.from({ length: nodeCount }, (_, index) => ({
      key: index === 0 ? "child" : `child-${index + 1}`,
      templateId: "analyst", goal: "Inspect the source", successCriteria: ["Evidence captured"],
      dependsOn: [], depth: 1, taskId: `child-${index + 1}`,
    })),
  }
}

function validTaskRow(overrides: Record<string, unknown> = {}) {
  return { id: "child-1", status: "queued", role: "analyst", attemptCount: 1, failureReason: null, result: null, ...overrides }
}

const discoveryAttemptHealth = {
  schemaVersion: DISCOVERY_ATTEMPT_HEALTH_SCHEMA_VERSION,
  attemptedCalls: 1, completedCalls: 1, failedCalls: 0, unresolvedCalls: 0,
  candidateCount: 0, providerFailures: 0, materializationFailures: 0, hasMore: false,
}

function typedScoutDiscoverySnapshot() {
  const snapshot = typedSnapshotForRole("scout")
  return { ...snapshot, nodes: snapshot.nodes.map(node => ({ ...node, registeredScoutEnvelope: {
    role: "scout", taskType: "job_discovery", expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" },
    allowedActions: ["jobs.discover"],
  } })) }
}

function failedScoutResult(discoveryAttempt: unknown) {
  return { discoveryAttempt, taskGraphVerificationReport: structuredFailureReportFor("scout") }
}

const analystVerification = {
  schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst",
  criteria: [{ id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } }],
} as const
const scoutVerification = {
  schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout",
  criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }],
} as const
const findingReport = {
  verifierVersion: "agent-harness.v2.task-graph-verifier.v1", status: "failed", reasonCode: "criterion_not_met",
  criteria: [{ criterionId: "finding-count", status: "failed", reasonCode: "criterion_not_met" }], evidenceDigest: "a".repeat(64), resultDigest: "e".repeat(64),
} as const
const passedFindingReport = {
  verifierVersion: "agent-harness.v2.task-graph-verifier.v1", status: "passed", reasonCode: "criteria_met",
  criteria: [{ criterionId: "finding-count", status: "passed", reasonCode: "criteria_met" }], evidenceDigest: "b".repeat(64), resultDigest: "f".repeat(64),
} as const

function typedSnapshot() {
  const snapshot = validSnapshot()
  return {
    ...snapshot,
    nodes: snapshot.nodes.map(node => ({ ...node, verification: analystVerification, verificationDisposition: "typed" as const })),
  }
}

function typedSnapshotForRole(role: "scout" | "analyst") {
  const snapshot = validSnapshot()
  const verification = role === "scout" ? scoutVerification : analystVerification
  return {
    ...snapshot,
    nodes: snapshot.nodes.map(node => ({ ...node, templateId: role, verification, verificationDisposition: "typed" as const })),
  }
}

const structuredFailureReport = {
  verifierVersion: "agent-harness.v2.task-graph-verifier.v1", status: "unverified", reasonCode: "result_invalid",
  criteria: [{ criterionId: "finding-count", status: "unverified", reasonCode: "result_invalid" }], evidenceDigest: null, resultDigest: null,
} as const
function structuredFailureReportFor(role: "scout" | "analyst") {
  return role === "analyst" ? structuredFailureReport : { ...structuredFailureReport,
    criteria: [{ ...structuredFailureReport.criteria[0], criterionId: "candidate-count" }] }
}

function structuredFailureRow(role: "scout" | "analyst", category: unknown, overrides: Record<string, unknown> = {}) {
  return validTaskRow({
    status: "failed", role, taskType: role === "scout" ? "job_discovery" : "job_analysis",
    expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role }, failureReason: "task_graph_verification_unverified",
    result: { status: "failed", structuredOutputFailureCategory: category, taskGraphVerificationReport: structuredFailureReportFor(role), privateResult: "raw private payload" },
    ...overrides,
  })
}

function completedEnvelope(structuredResult: unknown, finalText = "persisted child text") {
  return { status: "completed", stepCount: 2, toolCallCount: 1, finalItemId: "internal-item-id", finalText, structuredResult }
}

function scoutResult(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: "agent-harness.v2.subagent.result", role: "scout", status: "completed",
    candidates: [{ jobId: "job-42", source: "greenhouse", url: "https://example.test/apply?email=person@example.com", evidenceIds: ["private-evidence-id"] }],
    evidence: [{ id: "private-evidence-id", kind: "job", ref: "job-42", source: "Ada Lovelace" }],
    summary: "Ada Lovelace found https://private.example/apply",
    ...overrides,
  }
}

function fakeClient(options: ClientOptions = {}) {
  const calls: QueryCall[] = []
  const itemId = taskGraphItemId(identity.parentTaskId)
  let wallClockAfterSessionLockWait = false
  const client = {
    query: vi.fn(async (sql: string, values: readonly unknown[] = []): Promise<QueryResult> => {
      calls.push({ sql, values })
      if (sql.startsWith('SELECT "id" FROM "agent_sessions"')) {
        await options.sessionLockWait?.()
        wallClockAfterSessionLockWait = true
        return options.failFence === "session" ? empty : { rows: [{ id: identity.sessionId }], rowCount: 1 }
      }
      if (sql.startsWith('SELECT "id" FROM "agent_turns"')) {
        return options.failFence === "turn" ? empty : { rows: [{ id: identity.turnId }], rowCount: 1 }
      }
      if (sql.startsWith('SELECT session."id" FROM "agent_sessions"')) return { rows: [{ id: identity.sessionId }], rowCount: 1 }
      if (sql.startsWith('SELECT task.*, session."userId" AS "userId"')) {
        const owner = options.rootLeaseOwner === undefined ? scope.parentLeaseOwner : options.rootLeaseOwner
        const expected = values[5]
        const expiredPrior = values[7] === true && owner !== null && owner !== expected && options.rootLeaseExpired === true
        return options.failFence === "parent" || options.rootInterrupted === true
          || (owner !== expected && !expiredPrior)
          ? empty : { rows: [{ id: identity.parentTaskId }], rowCount: 1 }
      }
      if (sql.startsWith('SELECT "id" FROM "agent_steps"')) {
        return options.failFence === "step" ? empty : { rows: [{ id: scope.stepId }], rowCount: 1 }
      }
      if (sql.startsWith("WITH wall_clock AS MATERIALIZED")) {
        const owner = options.rootLeaseOwner === undefined ? scope.parentLeaseOwner : options.rootLeaseOwner
        const expected = values[7]
        const expired = options.rootLeaseExpired === true
          || (wallClockAfterSessionLockWait && options.expireDuringSessionLockWait === "parent")
        const ownerHasValidLease = owner === expected && !expired
        const expiredPriorLeaseIsAllowed = values[9] === true && owner !== null && expired
        return {
          rows: [{
            turnLeaseValid: !(wallClockAfterSessionLockWait && options.expireDuringSessionLockWait === "turn"),
            parentLeaseValid: ownerHasValidLease || expiredPriorLeaseIsAllowed,
          }],
          rowCount: 1,
        }
      }
      if (sql.startsWith('SELECT item."id"')) {
        return { rows: [{ id: itemId, revision: 4, content: options.itemContent ?? validSnapshot(), createdAt: new Date("2026-09-20T12:00:00.000Z"),
          turnSource: options.turnSource, turnExecutionMode: options.turnExecutionMode }], rowCount: 1 }
      }
      if (sql.startsWith('SELECT task."id", task."status"')) {
        return { rows: options.taskRows ?? [validTaskRow()], rowCount: (options.taskRows ?? [validTaskRow()]).length }
      }
      if (sql.includes('AS "eligible", plan.*')) return { rows: [{ eligible: false, id: null }], rowCount: 1 }
      if (sql.startsWith('SELECT event."type", event."itemId", event."taskId", event."idempotencyKey", event."payload"')) {
        const rows = options.events ?? []
        return { rows, rowCount: rows.length }
      }
      if (sql.startsWith("WITH current_candidates AS MATERIALIZED")) {
        const rows = options.sourceStepRows ?? []
        return { rows, rowCount: rows.length }
      }
      return empty
    }),
  }
  return { client: client as unknown as Pick<pg.PoolClient, "query">, calls }
}

describe("TaskGraph PostgreSQL state loading", () => {
  it("derives discovery eligibility from the owner-scoped Turn without selecting private input", async () => {
    const ordinary = fakeClient({ turnSource: "user", turnExecutionMode: "canonical_task_graph" })
    expect((await loadTaskGraph(ordinary.client, identity, false)).discoveryTurnEligibility).toBe("ordinary")
    const itemQuery = ordinary.calls.find(call => call.sql.startsWith('SELECT item."id"'))?.sql ?? ""
    expect(itemQuery).toContain('to_jsonb(turn)->>\'source\' AS "turnSource"')
    expect(itemQuery).toContain('to_jsonb(turn)->>\'executionMode\' AS "turnExecutionMode"')
    expect(itemQuery).not.toContain('turn."input"')

    const scheduled = fakeClient({ turnSource: "automation", turnExecutionMode: "canonical_task_graph" })
    expect((await loadTaskGraph(scheduled.client, identity, false)).discoveryTurnEligibility).toBe("scheduled")
    const unknown = fakeClient({ turnSource: "user", turnExecutionMode: null })
    expect((await loadTaskGraph(unknown.client, identity, false)).discoveryTurnEligibility).toBe("unknown")
  })

  it("keeps provenance opt-in and returns only the private current checkpoint on a planning read", async () => {
    const currentStep = { id: "root-step", userId: identity.userId, turnUserId: identity.userId,
      sessionId: identity.sessionId, turnId: identity.turnId, rootTaskId: identity.rootTaskId, taskId: identity.rootTaskId,
      status: "streaming", attempt: 1, inputThroughSequence: "4", consumedInputIds: [], sessionEventSequence: "4", checkpointInputsValid: true,
      hasPendingAcceptedInputs: false, isDiscoveredCurrent: true, isExplicitCurrent: false, activeCount: 1 }
    const ordinary = fakeClient()
    const plain = await loadTaskGraph(ordinary.client, identity, false)
    expect(ordinary.calls.some(call => call.sql.startsWith("WITH current_candidates AS MATERIALIZED"))).toBe(false)
    expect(plain).not.toHaveProperty("currentInputCheckpoint")
    expect(currentTaskGraph(plain)).not.toHaveProperty("sourceIntent")

    const planning = fakeClient({ sourceStepRows: [currentStep] })
    const loaded = await loadTaskGraph(planning.client, identity, false, { includeSourceProvenance: true, discoverCurrentStep: true })
    expect(planning.calls.filter(call => call.sql.startsWith("WITH current_candidates AS MATERIALIZED"))).toHaveLength(1)
    expect(loaded.currentInputCheckpoint).toEqual({ inputThroughSequence: 4n })
    expect(loaded.sourceInputCheckpointByNodeKey?.get("child")).toBeNull()
    expect(loaded.sourceInputRelationByNodeKey?.get("child")).toBe("unknown")
    expect(currentTaskGraph(loaded)).not.toHaveProperty("currentInputCheckpoint")
  })

  it("loads persisted actions and only derived context flags with the existing task-row query", async () => {
    const allowedActions = ["jobs.search", "jobs.get", "persona.retrieve", "resume.get_base"]
    const fake = fakeClient({ taskRows: [validTaskRow({ allowedActions, contextIsObject: true, contextIsEmpty: false,
      contextIsCanonicalNestedScoutProfile: true, hasPrivateSelectionContext: false })] })

    const loaded = await loadTaskGraph(fake.client, identity)
    expect(loaded.tasks.get("child-1")).toMatchObject({ allowedActions, contextIsObject: true, contextIsEmpty: false,
      contextIsCanonicalNestedScoutProfile: true, hasPrivateSelectionContext: false })
    expect(loaded.tasks.get("child-1")).not.toHaveProperty("context")
    const taskQueries = fake.calls.filter(call => call.sql.startsWith('SELECT task."id", task."status"'))
    expect(taskQueries).toHaveLength(1)
    expect(taskQueries[0]?.sql).toContain('task."allowedActions"')
    expect(taskQueries[0]?.sql).toContain('AS "contextIsObject"')
    expect(taskQueries[0]?.sql).toContain('AS "contextIsEmpty"')
    expect(taskQueries[0]?.sql).toContain('AS "contextIsCanonicalNestedScoutProfile"')
    expect(taskQueries[0]?.sql).toContain("jsonb_build_object('nestedScoutProfile', $7::text)")
    expect(taskQueries[0]?.values[6]).toBe(NESTED_SCOUT_PROFILE_MARKER)
    expect(taskQueries[0]?.sql).toContain('AS "hasPrivateSelectionContext"')
    expect(taskQueries[0]?.sql).toContain('task."context" ?| ARRAY[')
    expect(taskQueries[0]?.sql).toContain("selectedJobPreparation")
    expect(taskQueries[0]?.sql).toContain("coverLetterBase")
    expect(taskQueries[0]?.sql).toContain("writerReviewFeedback")
    expect(taskQueries[0]?.sql).not.toMatch(/task\."context",/)
  })

  it("selects persisted child deadlines and one statement timestamp without requiring deadline fields in old fixtures", async () => {
    const deadline = "2026-11-23T12:30:00.000Z", observedAt = "2026-11-23T12:00:00.000Z"
    const current = fakeClient({ taskRows: [validTaskRow({ absoluteDeadlineAtUtc: deadline, deadlineObservedAtUtc: observedAt })] })
    const loaded = await loadTaskGraph(current.client, identity, false, { includeActiveChildDeadlines: true })
    expect(loaded.tasks.get("child-1")).toMatchObject({ absoluteDeadlineAt: deadline, deadlineObservedAt: observedAt })
    const select = current.calls.find(call => call.sql.startsWith('SELECT task."id", task."status"'))?.sql ?? ""
    expect(select).toContain("to_jsonb(task)->>'absoluteDeadlineAt'")
    expect(select).toContain("((to_jsonb(task)->>'absoluteDeadlineAt')::timestamptz) AT TIME ZONE 'UTC'")
    expect(select).not.toContain('task."absoluteDeadlineAt"')
    expect(select.match(/statement_timestamp\(\)/g)).toHaveLength(1)
    expect(select).toContain("statement_timestamp() AT TIME ZONE 'UTC'")
    expect(select).toContain("AS \"absoluteDeadlineAtUtc\"")
    expect(select).toContain("AS \"deadlineObservedAtUtc\"")

    const older = fakeClient({ taskRows: [validTaskRow()] })
    const olderLoaded = await loadTaskGraph(older.client, identity, false, { includeActiveChildDeadlines: true })
    expect(olderLoaded.tasks.get("child-1")).not.toHaveProperty("absoluteDeadlineAt")
    expect(olderLoaded.tasks.get("child-1")).not.toHaveProperty("deadlineObservedAt")
  })

  it("does not read child deadline columns or a volatile clock for ordinary graph reads", async () => {
    const fake = fakeClient({ taskRows: [validTaskRow({ absoluteDeadlineAtUtc: "2026-11-23T12:30:00.000Z",
      deadlineObservedAtUtc: "2026-11-23T12:00:00.000Z" })] })
    const loaded = await loadTaskGraph(fake.client, identity)
    const task = loaded.tasks.get("child-1")
    const select = fake.calls.find(call => call.sql.startsWith('SELECT task."id", task."status"'))?.sql ?? ""

    expect(task).not.toHaveProperty("absoluteDeadlineAt")
    expect(task).not.toHaveProperty("deadlineObservedAt")
    expect(select).not.toContain("absoluteDeadlineAt")
    expect(select).not.toContain("statement_timestamp()")
  })

  it("allows a null generic report only for a strict fixed scheduled Gate envelope", () => {
    const prepareResult = { schemaVersion: ROLE_RESULT_SCHEMA, role: "prepare", status: "completed", taskId: "prepare-1", attemptCount: 1,
      snapshotDigest: `sha256:${"a".repeat(64)}`, checkpointDigest: "b".repeat(64), jobs: [{ jobId: "job-1", status: "prepared" }], materials: [] }
    const gateResult = (status: "waiting_for_user" | "completed", approvedJobIds: string[] = []) => ({ finalItemId: null, finalText: "", status,
      stepCount: 0, toolCallCount: 0, taskGraphVerificationReport: null,
      structuredResult: status === "waiting_for_user" ? { status: "question_required", kind: "weak_cover_letter", jobIds: ["job-1"],
        candidateSetDigest: scheduledGateCandidateSetDigest("weak_cover_letter", ["job-1"]), allowedChoiceIds: ["continue", "review", "skip"] }
        : { status: "completed", nextStage: "execute", approvedJobIds, pendingJobIds: approvedJobIds.length ? [] : ["job-1"],
          skippedJobIds: [], counts: { approved: approvedJobIds.length, pending: approvedJobIds.length ? 0 : 1, skipped: 0 } } })
    const fixture = (gateStatus: "waiting_for_user" | "completed", overrides: Record<string, unknown> = {}) => {
      const snapshot = parseTaskGraphSnapshot({ schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [
        { key: "prepare", templateId: "prepare", goal: "Prepare exact materials", successCriteria: ["Prepared"], dependsOn: [], depth: 3,
          taskId: "prepare-1", verificationDisposition: "specialized" },
        { key: "gate", templateId: "gate", goal: SCHEDULED_GATE_NODE_GOAL, successCriteria: SCHEDULED_GATE_NODE_CRITERIA,
          dependsOn: ["prepare"], depth: 4, taskId: "gate-1", verificationDisposition: "specialized" },
      ] })
      const prepareTask: GraphTaskRow = { ...validTaskRow({ id: "prepare-1", role: "prepare", taskType: "scheduled_application_prepare",
        expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "prepare", taskType: "scheduled_application_prepare" },
        result: { structuredResult: prepareResult, taskGraphScheduledPrepareProofFacts: { schemaVersion: SCHEDULED_PREPARE_PROOF_FACTS_SCHEMA, result: prepareResult } } }), status: "completed" }
      const gateTask: GraphTaskRow = { ...validTaskRow({ id: "gate-1", role: SCHEDULED_GATE_ROLE, taskType: SCHEDULED_GATE_TASK_TYPE,
        expectedOutputSchema: SCHEDULED_GATE_OUTPUT_SCHEMA, allowedActions: [], contextIsEmpty: true, result: gateResult(gateStatus), ...overrides }), status: gateStatus }
      const tasks = new Map<string, GraphTaskRow>([["prepare-1", prepareTask], ["gate-1", gateTask]])
      const state = taskGraphState(snapshot, 5, new Map([["prepare-1", { status: "completed" as const, failureReason: null }],
        ["gate-1", { status: gateStatus, failureReason: null }]]), [])
      return { rootTaskId: identity.rootTaskId, snapshot, state, tasks, item: { id: "task_graph:root-1", revision: 5, content: snapshot, createdAt: new Date() } }
    }
    const waiting = currentTaskGraph(fixture("waiting_for_user"))
    expect(waiting.nodes[1]).toMatchObject({ key: "gate", status: "waiting_for_user", resultProjection: { availability: "unavailable" } })
    expect(waiting.nodes[1]).not.toHaveProperty("verificationReport")
    const completed = currentTaskGraph(fixture("completed"))
    expect(completed.nodes[1]).toMatchObject({ key: "gate", status: "completed", resultProjection: { availability: "unavailable" } })
    const badCases = [
      { taskType: "other" }, { role: "reviewer" }, { expectedOutputSchema: { ...SCHEDULED_GATE_OUTPUT_SCHEMA, taskType: "other" } },
      { allowedActions: ["agent.plan"] }, { contextIsEmpty: false },
      { result: { ...gateResult("waiting_for_user"), taskGraphVerificationReport: { forged: true } } },
    ]
    for (const overrides of badCases) expect(() => currentTaskGraph(fixture("waiting_for_user", overrides))).toThrow("task_graph_verification_report_invalid")
    expect(() => currentTaskGraph(fixture("completed", { result: gateResult("completed", ["job-1"]) })))
      .toThrow("task_graph_verification_report_invalid")
  })

  it("allows only an exact completed scheduled Audit report envelope with the null generic-report sentinel", () => {
    const report = { processed: 2, applied: 0, queued: 1, pending: 1, skipped: 0, failed: 0, durationMs: 15 }
    const envelope = (overrides: Record<string, unknown> = {}) => ({ finalItemId: null, finalText: "", status: "completed",
      stepCount: 0, toolCallCount: 0, taskGraphVerificationReport: null, structuredResult: report, ...overrides })
    type AuditFixtureInput = Readonly<{ node?: Record<string, unknown>; task?: Partial<GraphTaskRow>; result?: unknown }>
    const fixture = (input: AuditFixtureInput) => {
      const snapshot = parseTaskGraphSnapshot({ schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [
        { key: "scheduled-scout", templateId: "scout", goal: "Discover jobs", successCriteria: ["Record candidates"], dependsOn: [], depth: 1, taskId: "scout-1" },
        { key: "scheduled-analyst", templateId: "analyst", goal: "Analyze jobs", successCriteria: ["Record evidence"], dependsOn: ["scheduled-scout"], depth: 2, taskId: "analyst-1" },
        { key: "prepare", templateId: "prepare", goal: "Prepare exact materials", successCriteria: ["Prepared"], dependsOn: ["scheduled-analyst"], depth: 3,
          taskId: "prepare-1", verificationDisposition: "specialized" },
        { key: "gate", templateId: "gate", goal: SCHEDULED_GATE_NODE_GOAL, successCriteria: SCHEDULED_GATE_NODE_CRITERIA,
          dependsOn: ["prepare"], depth: 4, taskId: "gate-1", verificationDisposition: "specialized" },
        { key: SCHEDULED_AUDIT_TEMPLATE_ID, templateId: SCHEDULED_AUDIT_TEMPLATE_ID, goal: SCHEDULED_AUDIT_NODE_GOAL,
          successCriteria: SCHEDULED_AUDIT_NODE_CRITERIA, dependsOn: ["gate"], depth: 5, taskId: "audit-1",
          verificationDisposition: "specialized", ...input.node },
      ] })
      const prepareResult = { schemaVersion: ROLE_RESULT_SCHEMA, role: "prepare", status: "completed", taskId: "prepare-1", attemptCount: 1,
        snapshotDigest: `sha256:${"a".repeat(64)}`, checkpointDigest: "b".repeat(64), jobs: [{ jobId: "job-1", status: "prepared" }], materials: [] }
      const tasks = new Map<string, GraphTaskRow>([
        ["scout-1", { ...validTaskRow({ id: "scout-1", role: "scout", taskType: "job_discovery" }), status: "completed" }],
        ["analyst-1", { ...validTaskRow({ id: "analyst-1", role: "analyst", taskType: "job_analysis" }), status: "completed" }],
        ["prepare-1", { ...validTaskRow({ id: "prepare-1", role: "prepare", taskType: "scheduled_application_prepare",
          expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "prepare", taskType: "scheduled_application_prepare" },
          result: { structuredResult: prepareResult, taskGraphScheduledPrepareProofFacts: {
            schemaVersion: SCHEDULED_PREPARE_PROOF_FACTS_SCHEMA, result: prepareResult } } }), status: "completed" }],
        ["gate-1", { ...validTaskRow({ id: "gate-1", role: SCHEDULED_GATE_ROLE, taskType: SCHEDULED_GATE_TASK_TYPE,
          expectedOutputSchema: SCHEDULED_GATE_OUTPUT_SCHEMA, allowedActions: [], contextIsEmpty: true,
          result: { finalItemId: null, finalText: "", status: "completed", stepCount: 0, toolCallCount: 0,
            taskGraphVerificationReport: null, structuredResult: { status: "completed", nextStage: "execute", approvedJobIds: [],
              pendingJobIds: ["job-1"], skippedJobIds: [], counts: { approved: 0, pending: 1, skipped: 0 } } } }), status: "completed" }],
        ["audit-1", { ...validTaskRow({ id: "audit-1", role: SCHEDULED_AUDIT_ROLE, taskType: SCHEDULED_AUDIT_TASK_TYPE,
          expectedOutputSchema: SCHEDULED_AUDIT_OUTPUT_SCHEMA, allowedActions: [], contextIsEmpty: true,
          result: input.result === undefined ? envelope() : input.result }), ...input.task,
          status: input.task?.status ?? "completed" }],
      ])
      const state = taskGraphState(snapshot, 8, new Map([...tasks].map(([id, task]) => [id, { status: task.status, failureReason: task.failureReason }])), [])
      return { rootTaskId: identity.rootTaskId, snapshot, state, tasks, item: { id: taskGraphItemId(identity.rootTaskId), revision: 8, content: snapshot, createdAt: new Date() } }
    }

    const current = currentTaskGraph(fixture({}))
    expect(current.nodes[4]).toMatchObject({ key: SCHEDULED_AUDIT_TEMPLATE_ID, status: "completed",
      resultProjection: { availability: "unavailable" } })
    expect(current.nodes[4]).not.toHaveProperty("verificationReport")

    const invalid: Array<AuditFixtureInput & { label: string }> = [
      { label: "missing generic-report sentinel", result: { finalItemId: null, finalText: "", status: "completed", stepCount: 0,
        toolCallCount: 0, structuredResult: report } },
      { label: "non-null forged generic report", result: envelope({ taskGraphVerificationReport: { status: "passed" } }) },
      { label: "extra result field", result: { ...envelope(), extra: true } },
      { label: "extra report field", result: envelope({ structuredResult: { ...report, extra: 0 } }) },
      { label: "malformed fixed report", result: envelope({ structuredResult: { ...report, failed: -1 } }) },
      { label: "role mismatch", task: { role: "reviewer" } },
      { label: "task type mismatch", task: { taskType: "other" } },
      { label: "output schema mismatch", task: { expectedOutputSchema: { ...SCHEDULED_AUDIT_OUTPUT_SCHEMA, taskType: "other" } } },
      { label: "extra allowed action", task: { allowedActions: ["agent.plan"] } },
      { label: "nonempty private context", task: { contextIsEmpty: false } },
      { label: "template mismatch", node: { templateId: "cover_letter_writer" } },
      { label: "goal mismatch", node: { goal: "different" } },
      { label: "criteria mismatch", node: { successCriteria: ["different"] } },
      { label: "dependency mismatch", node: { dependsOn: ["prepare"] } },
      { label: "depth mismatch", node: { depth: 4 } },
      { label: "legacy disposition", node: { verificationDisposition: "legacy_unverified" } },
      { label: "status mismatch", task: { status: "failed", failureReason: "invalid_structured_result" } },
    ]
    for (const input of invalid) expect(() => currentTaskGraph(fixture(input))).toThrow("task_graph_verification_report_invalid")
  })

  it("restores a typed contract from persisted canonical content across a Worker restart", async () => {
    const persisted = canonicalTaskGraphJson(typedSnapshot())
    const firstWorker = await loadTaskGraph(fakeClient({ itemContent: persisted }).client, identity)

    expect(firstWorker.snapshot?.nodes[0]).toMatchObject({ verificationDisposition: "typed", verification: analystVerification })
    expect(firstWorker.state?.nodes[0]?.verification).toEqual(analystVerification)
    const rewritten = taskGraphSnapshot(firstWorker.state!, new Map([["child", "child-1"]]))
    const restartedWorker = await loadTaskGraph(fakeClient({ itemContent: canonicalTaskGraphJson(rewritten) }).client, identity)
    expect(restartedWorker.snapshot?.nodes[0]).toMatchObject({ verificationDisposition: "typed", verification: analystVerification })
    expect(restartedWorker.state?.nodes[0]?.verification).toEqual(analystVerification)
  })

  it("projects only the exact server-authored verification report for snapshot criteria", async () => {
    const report = { ...findingReport, privateOutput: "person@example.com" }
    const fake = fakeClient({ itemContent: typedSnapshot(), taskRows: [validTaskRow({
      status: "failed", role: "analyst", result: { taskGraphVerificationReport: findingReport, raw: "private raw output" },
    })] })
    const node = currentTaskGraph(await loadTaskGraph(fake.client, identity)).nodes[0]!
    expect(node).toMatchObject({ verification: analystVerification, verificationCriterionIds: ["finding-count"], verificationReport: findingReport })
    expect(fake.calls.filter(call => call.sql.startsWith('SELECT item."id"')).length).toBe(1)
    expect(JSON.stringify(node)).not.toContain("private raw output")
    const malformed = fakeClient({ itemContent: typedSnapshot(), taskRows: [validTaskRow({
      status: "failed", role: "analyst", result: { taskGraphVerificationReport: report },
    })] })
    await expect(loadTaskGraph(malformed.client, identity).then(currentTaskGraph)).rejects.toThrow("task_graph_verification_report_invalid")
    const wrongCriterion = fakeClient({ itemContent: typedSnapshot(), taskRows: [validTaskRow({
      status: "failed", role: "analyst", result: { taskGraphVerificationReport: { ...findingReport, criteria: [{ ...findingReport.criteria[0], criterionId: "other" }] } },
    })] })
    await expect(loadTaskGraph(wrongCriterion.client, identity).then(currentTaskGraph)).rejects.toThrow("task_graph_verification_report_invalid")
    const missing = fakeClient({ itemContent: typedSnapshot(), taskRows: [validTaskRow({ status: "completed", role: "analyst" })] })
    await expect(loadTaskGraph(missing.client, identity).then(currentTaskGraph)).rejects.toThrow("task_graph_verification_report_invalid")
    const nullSentinel = fakeClient({ itemContent: typedSnapshot(), taskRows: [validTaskRow({ status: "completed", role: "analyst",
      result: { taskGraphVerificationReport: null } })] })
    await expect(loadTaskGraph(nullSentinel.client, identity).then(currentTaskGraph)).rejects.toThrow("task_graph_verification_report_invalid")
    const incoherent = fakeClient({ itemContent: typedSnapshot(), taskRows: [validTaskRow({
      status: "completed", role: "analyst", result: { taskGraphVerificationReport: { ...findingReport, status: "passed", reasonCode: "criteria_met" } },
    })] })
    await expect(loadTaskGraph(incoherent.client, identity).then(currentTaskGraph)).rejects.toThrow("task_graph_verification_report_invalid")
  })

  it.each(["missing_final_output", "result_too_large", "result_shape_invalid", "evidence_binding_invalid"] as const)(
    "projects only the closed structured-output category %s for current failed typed children",
    async category => {
      for (const role of ["scout", "analyst"] as const) {
        const fake = fakeClient({ itemContent: typedSnapshotForRole(role), taskRows: [structuredFailureRow(role, category)] })
        const node = currentTaskGraph(await loadTaskGraph(fake.client, identity)).nodes[0]!
        expect(node.structuredOutputFailureCategory).toBe(category)
        expect(JSON.stringify(node)).not.toContain("raw private payload")
        expect(JSON.stringify(node)).not.toContain("structuredFailureReport")
      }
    },
  )

  it("omits structured-output categories for forged, mismatched, legacy, native, and repair nodes", async () => {
    const category = "result_shape_invalid"
    const typed = typedSnapshot()
    const ordinaryCases: Array<[string, Record<string, unknown>]> = [
      ["unknown category", structuredFailureRow("analyst", "provider_error")],
      ["top-level category only", validTaskRow({ status: "failed", role: "analyst", failureReason: "task_graph_verification_unverified",
        structuredOutputFailureCategory: category, result: { status: "failed", taskGraphVerificationReport: structuredFailureReport } })],
      ["task role mismatch", structuredFailureRow("analyst", category, { role: "scout" })],
      ["expected schema mismatch", structuredFailureRow("analyst", category, { expectedOutputSchema: { schemaVersion: "other", role: "analyst" } })],
      ["result status mismatch", structuredFailureRow("analyst", category, { result: {
        status: "completed", structuredOutputFailureCategory: category, taskGraphVerificationReport: structuredFailureReport,
      } })],
      ["different valid report category", structuredFailureRow("analyst", category, { result: {
        status: "failed", structuredOutputFailureCategory: category,
        taskGraphVerificationReport: { ...structuredFailureReport, reasonCode: "contract_invalid",
          criteria: [{ ...structuredFailureReport.criteria[0], reasonCode: "contract_invalid" }] },
      } })],
      ["verified failure reason", structuredFailureRow("analyst", category, {
        failureReason: "task_graph_verification_failed",
        result: { status: "failed", structuredOutputFailureCategory: category, taskGraphVerificationReport: findingReport },
      })],
    ]
    for (const [label, taskRow] of ordinaryCases) {
      const fake = fakeClient({ itemContent: typed, taskRows: [taskRow] })
      const node = currentTaskGraph(await loadTaskGraph(fake.client, identity)).nodes[0]!
      expect(node, label).not.toHaveProperty("structuredOutputFailureCategory")
    }

    const legacy = fakeClient({ itemContent: validSnapshot(), taskRows: [structuredFailureRow("analyst", category, {
      failureReason: "invalid_structured_result", result: { status: "failed", structuredOutputFailureCategory: category },
    })] })
    expect(currentTaskGraph(await loadTaskGraph(legacy.client, identity)).nodes[0]).not.toHaveProperty("structuredOutputFailureCategory")

    const nativeContent = { schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [{
      key: "child", templateId: TASK_GRAPH_NATIVE_TEMPLATE_ID, goal: "Inspect the source", successCriteria: [], dependsOn: [], depth: 1,
      taskId: "child-1", verificationDisposition: "legacy_unverified",
      nativeDelegation: { schemaVersion: TASK_GRAPH_NATIVE_METADATA_VERSION, operationKind: "spawn", operationId: "native-1",
        requestFingerprint: "a".repeat(64), callerTaskId: "root-1", role: "auditor", taskType: "audit",
        contextDigest: "b".repeat(64), contextBytes: 1 },
    }] }
    const native = fakeClient({ itemContent: nativeContent, taskRows: [validTaskRow({
      status: "failed", role: "auditor", taskType: "audit", failureReason: "invalid_structured_result",
      result: { status: "failed", structuredOutputFailureCategory: category },
    })] })
    expect(currentTaskGraph(await loadTaskGraph(native.client, identity)).nodes[0]).not.toHaveProperty("structuredOutputFailureCategory")

    const source = typed.nodes[0]!
    const repairNode = { ...source, key: "repair", taskId: "child-2", repairOf: {
      graphRootTaskId: "root-1", nodeKey: source.key, taskId: source.taskId, criterionIds: ["finding-count"],
    } }
    const repair = fakeClient({ itemContent: { ...typed, nodes: [source, repairNode] }, taskRows: [
      validTaskRow({ id: "child-1", status: "failed", role: "analyst", result: { taskGraphVerificationReport: findingReport } }),
      structuredFailureRow("analyst", category, { id: "child-2" }),
    ] })
    expect(currentTaskGraph(await loadTaskGraph(repair.client, identity)).nodes[1]).not.toHaveProperty("structuredOutputFailureCategory")
  })

  it("projects repair receipts separately and preserves the original failed target report", async () => {
    const snapshot = typedSnapshot()
    const source = snapshot.nodes[0]!
    const repair = {
      ...source, key: "repair", taskId: "child-2", repairOf: {
        graphRootTaskId: "root-1", nodeKey: source.key, taskId: source.taskId, criterionIds: ["finding-count"],
      },
    }
    const itemContent = { ...snapshot, nodes: [source, repair] }
    const passed = { ...findingReport, status: "passed", reasonCode: "criteria_met", criteria: [{ criterionId: "finding-count", status: "passed", reasonCode: "criteria_met" }], evidenceDigest: "b".repeat(64) }
    const receipt = {
      schemaVersion: TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION, graphRootTaskId: "root-1", targetNodeKey: "child", targetTaskId: "child-1", criterionIds: ["finding-count"],
      repairNodeKey: "repair", repairTaskId: "child-2", verifierVersion: "agent-harness.v2.task-graph-verifier.v1", evidenceDigest: passed.evidenceDigest,
    }
    const fake = fakeClient({ itemContent, taskRows: [
      validTaskRow({ status: "failed", role: "analyst", result: { taskGraphVerificationReport: findingReport } }),
      validTaskRow({ id: "child-2", status: "completed", role: "analyst", result: { taskGraphVerificationReport: passed, taskGraphRepairReceipt: receipt } }),
    ] })
    const nodes = currentTaskGraph(await loadTaskGraph(fake.client, identity)).nodes
    expect(nodes[0]).toMatchObject({ verificationReport: findingReport })
    expect(nodes[0]).not.toHaveProperty("repairReceipt")
    expect(nodes[1]).toMatchObject({ verificationReport: passed, repairReceipt: receipt, repairOf: repair.repairOf })
    const missingReceipt = fakeClient({ itemContent, taskRows: [
      validTaskRow({ status: "failed", role: "analyst", result: { taskGraphVerificationReport: findingReport } }),
      validTaskRow({ id: "child-2", status: "completed", role: "analyst", result: { taskGraphVerificationReport: passed } }),
    ] })
    await expect(loadTaskGraph(missingReceipt.client, identity).then(currentTaskGraph)).rejects.toThrow("task_graph_verification_report_invalid")
  })

  it("retains legacy_unverified on pre-verifier snapshots through load, rewrite, and restart", async () => {
    const oldSnapshot = validSnapshot()
    const firstWorker = await loadTaskGraph(fakeClient({ itemContent: oldSnapshot }).client, identity)

    expect(firstWorker.snapshot?.nodes[0]).toMatchObject({ verificationDisposition: "legacy_unverified" })
    expect(firstWorker.snapshot?.nodes[0]).not.toHaveProperty("verification")
    expect(firstWorker.state?.nodes[0]?.verification).toBeUndefined()
    const rewritten = taskGraphSnapshot(firstWorker.state!, new Map([["child", "child-1"]]))
    const restartedWorker = await loadTaskGraph(fakeClient({ itemContent: canonicalTaskGraphJson(rewritten) }).client, identity)
    expect(restartedWorker.snapshot?.nodes[0]).toMatchObject({ verificationDisposition: "legacy_unverified" })
    expect(restartedWorker.snapshot?.nodes[0]).not.toHaveProperty("verification")
  })

  it("keeps legacy and specialized terminal nodes compatible without generic reports", async () => {
    const legacy = fakeClient({ itemContent: validSnapshot(), taskRows: [validTaskRow({ status: "completed" })] })
    expect(currentTaskGraph(await loadTaskGraph(legacy.client, identity)).nodes[0]).not.toHaveProperty("verification")
    expect(currentTaskGraph(await loadTaskGraph(legacy.client, identity)).nodes[0]).not.toHaveProperty("verificationReport")
    const specialized = {
      schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION,
      nodes: [{ key: "child", taskId: "child-1", templateId: "cover_letter_writer", goal: "Write", successCriteria: ["Save"], dependsOn: [], depth: 1, verificationDisposition: "specialized" }],
    }
    const writer = fakeClient({ itemContent: specialized, taskRows: [validTaskRow({ status: "completed", role: "writer" })] })
    expect(currentTaskGraph(await loadTaskGraph(writer.client, identity)).nodes[0]).not.toHaveProperty("verificationReport")
  })

  it("binds tenant, session, turn, root, parent, and lease identities on scoped reads", async () => {
    const fake = fakeClient()

    await lockTaskGraphScope(fake.client, scope)
    const loaded = await loadTaskGraph(fake.client, identity)

    expect(loaded.state?.revision).toBe(4)
    const session = fake.calls.find(call => call.sql.startsWith('SELECT "id" FROM "agent_sessions"'))
    expect(session?.sql).toContain('"id" = $1 AND "userId" = $2')
    expect(session?.values).toEqual(["session-1", "user-1"])
    const turn = fake.calls.find(call => call.sql.startsWith('SELECT "id" FROM "agent_turns"'))
    expect(turn?.sql).toContain('"rootTaskId" = $4')
    expect(turn?.sql).toContain('"leaseOwnerId" = $5 AND "leaseVersion" = $6')
    expect(turn?.sql).not.toContain('"leaseExpiresAt"')
    expect(turn?.values).toEqual(["turn-1", "session-1", "user-1", "root-1", "turn-owner", 3])
    const parent = fake.calls.find(call => call.sql.startsWith('SELECT task.*, session."userId" AS "userId"'))
    expect(parent?.sql).toContain('task."rootTaskId" = $4 AND session."userId" = $5')
    expect(parent?.sql).toContain('task."leaseOwner" = $6 OR ($8::boolean AND task."leaseOwner" IS NOT NULL')
    expect(parent?.sql).toContain('task."leaseExpiresAt" <= clock_timestamp()')
    expect(parent?.sql).toContain('task."interruptRequestedAt" IS NULL')
    expect(parent?.values).toEqual(["root-1", "session-1", "turn-1", "root-1", "user-1", "parent-owner", 2, false])
    const step = fake.calls.find(call => call.sql.startsWith('SELECT "id" FROM "agent_steps"'))
    expect(step?.values).toEqual(["step-1", "turn-1", "session-1", "root-1"])
    const leases = fake.calls.find(call => call.sql.startsWith("WITH wall_clock AS MATERIALIZED"))
    expect(leases?.sql).toContain("clock_timestamp()")
    expect(leases?.sql).not.toContain("CURRENT_TIMESTAMP")
    expect(leases?.sql).toContain('turn."leaseOwnerId" = $5 AND turn."leaseVersion" = $6')
    expect(leases?.sql).toContain('task."leaseOwner" = $8 OR $10::boolean')
    expect(leases?.values).toEqual(["turn-1", "session-1", "user-1", "root-1", "turn-owner", 3, "root-1", "parent-owner", 2, false])
    expect(fake.calls.indexOf(leases!)).toBeGreaterThan(fake.calls.indexOf(step!))

    const item = fake.calls.find(call => call.sql.startsWith('SELECT item."id"'))
    expect(item?.sql).toContain('item."sessionId" = $2 AND item."turnId" = $3 AND item."taskId" = $4')
    expect(item?.sql).toContain('turn."userId" = $5 AND session."userId" = $5')
    expect(item?.values).toEqual([taskGraphItemId("root-1"), "session-1", "turn-1", "root-1", "user-1"])
    const tasks = fake.calls.find(call => call.sql.startsWith('SELECT task."id", task."status"'))
    expect(tasks?.sql).toContain('task."rootTaskId" = $4 AND task."parentTaskId" = $5 AND session."userId" = $6')
    expect(tasks?.sql).toContain('task."attemptCount"')
    expect(tasks?.values).toEqual([["child-1"], "session-1", "turn-1", "root-1", "root-1", "user-1", NESTED_SCOUT_PROFILE_MARKER])
    const events = fake.calls.find(call => call.sql.startsWith('SELECT event."type", event."itemId", event."taskId", event."idempotencyKey", event."payload"'))
    expect(events?.sql).toContain('SELECT event."type", event."itemId", event."taskId", event."idempotencyKey", event."payload"')
    expect(events?.sql).toContain('event."sessionId" = $1 AND event."turnId" = $2 AND event."itemId" = $3')
    expect(events?.sql).toContain('session."userId" = $4 AND turn."userId" = $4')
    expect(events?.values).toEqual(["session-1", "turn-1", taskGraphItemId("root-1"), "user-1"])
  })

  it("redacts sensitive failure and result text and truncates each to 500 UTF-8 bytes", async () => {
    const secret = "authorization: Bearer abcdefghijklmnop user@example.com\n" + "detail ".repeat(120)
    const fake = fakeClient({ taskRows: [validTaskRow({ status: "failed", failureReason: secret, result: { summary: secret } })] })
    const graph = await loadTaskGraph(fake.client, identity)
    const node = currentTaskGraph(graph).nodes[0]!

    expect(node.failureReason).not.toContain("abcdefghijklmnop")
    expect(node.failureReason).not.toContain("user@example.com")
    expect(node.failureReason).not.toContain("\n")
    expect(Buffer.byteLength(node.failureReason ?? "", "utf8")).toBeLessThanOrEqual(500)
    expect(node.resultSummary).not.toContain("abcdefghijklmnop")
    expect(node.resultSummary).not.toContain("user@example.com")
    expect(node.resultSummary).not.toContain("\n")
    expect(Buffer.byteLength(node.resultSummary ?? "", "utf8")).toBeLessThanOrEqual(500)
  })

  it("recovers a bounded validated projection from a persisted nested result larger than the wait cap", async () => {
    const result = completedEnvelope(scoutResult(), "final text beyond wait cap ".repeat(140))
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeGreaterThan(2 * 1024)
    const fake = fakeClient({ taskRows: [validTaskRow({ status: "completed", role: "scout", result })] })
    const graph = await loadTaskGraph(fake.client, identity)
    const node = currentTaskGraph(graph).nodes[0]!

    expect(node.resultProjection).toEqual({
      schemaVersion: TASK_GRAPH_RESULT_PROJECTION_SCHEMA,
      trust: "untrusted", availability: "available", role: "scout", status: "completed",
      candidateCount: 1, evidenceCount: 1,
      candidates: [{ jobId: "job-42", source: "greenhouse", evidenceKinds: ["job"] }],
    })
    const encodedProjection = JSON.stringify(node.resultProjection)
    expect(Buffer.byteLength(encodedProjection, "utf8")).toBeLessThanOrEqual(2 * 1024)
    expect(encodedProjection).not.toContain("Ada Lovelace")
    expect(encodedProjection).not.toContain("private.example")
    expect(encodedProjection).not.toContain("private-evidence-id")
    expect(encodedProjection).not.toContain("internal-item-id")
    expect(encodedProjection).not.toContain("final text beyond wait cap")
  })

  it("projects only a matching server discovery sidecar for a failed generic Scout", async () => {
    const secret = "private provider name and raw result"
    const fake = fakeClient({ itemContent: typedScoutDiscoverySnapshot(), taskRows: [validTaskRow({
      status: "failed", role: "scout", taskType: "job_discovery",
      expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" },
      result: { ...failedScoutResult({ attemptCount: 1, health: discoveryAttemptHealth }), finalText: secret, structuredResult: { private: secret } },
    })] })
    const node = currentTaskGraph(await loadTaskGraph(fake.client, identity)).nodes[0]!

    expect(node.discoveryAttemptHealth).toEqual(discoveryAttemptHealth)
    expect(node.resultProjection).toEqual({
      schemaVersion: TASK_GRAPH_RESULT_PROJECTION_SCHEMA, trust: "untrusted", availability: "unavailable",
    })
    expect(JSON.stringify(node)).not.toContain(secret)
    expect(node).not.toHaveProperty("attemptCount")
  })

  it("omits discovery health when the current-attempt fence or generic Scout markers do not match", async () => {
    const sidecar = { attemptCount: 2, health: discoveryAttemptHealth }
    const cases = [
      { itemContent: typedScoutDiscoverySnapshot(), taskRows: [validTaskRow({ status: "failed", role: "scout", taskType: "job_discovery", expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" }, result: failedScoutResult(sidecar) })] },
      { itemContent: validSnapshot(), taskRows: [validTaskRow({ status: "failed", role: "scout", taskType: "job_discovery", expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" }, result: { discoveryAttempt: { attemptCount: 1, health: discoveryAttemptHealth } } })] },
      { itemContent: typedScoutDiscoverySnapshot(), taskRows: [validTaskRow({ status: "failed", role: "scout", taskType: "selected_job_discovery", expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" }, result: failedScoutResult({ attemptCount: 1, health: discoveryAttemptHealth }) })] },
    ]

    for (const input of cases) {
      const node = currentTaskGraph(await loadTaskGraph(fakeClient(input).client, identity)).nodes[0]!
      expect(node).not.toHaveProperty("discoveryAttemptHealth")
    }
  })

  it("maps unknown Scout source labels to other and omits model-authored URL and name text", async () => {
    const structured = scoutResult({
      candidates: [{
        jobId: "job-42", source: "Jane Doe", url: "https://private.example/apply", evidenceIds: ["private-evidence-id"],
      }],
      evidence: [{ id: "private-evidence-id", kind: "job", ref: "job-42", source: "Jane Doe" }],
      summary: "Jane Doe recommends https://private.example/apply",
    })
    const fake = fakeClient({ taskRows: [validTaskRow({ status: "completed", role: "scout", result: completedEnvelope(structured) })] })
    const graph = await loadTaskGraph(fake.client, identity)
    const projection = currentTaskGraph(graph).nodes[0]?.resultProjection

    expect(projection).toMatchObject({
      availability: "available",
      candidates: [{ jobId: "job-42", source: "other", evidenceKinds: ["job"] }],
    })
    expect(JSON.stringify(projection)).not.toContain("Jane Doe")
    expect(JSON.stringify(projection)).not.toContain("private.example")
    expect(JSON.stringify(projection)).not.toContain("private-evidence-id")
  })

  it("projects valid typed verification wrappers while leaving unrelated envelope keys invalid", async () => {
    const snapshot = {
      ...validSnapshot(),
      nodes: validSnapshot().nodes.map(node => ({
        ...node, templateId: "scout", verificationDisposition: "typed" as const, verification: scoutVerification,
      })),
    }
    const verifiedResult = {
      ...completedEnvelope(scoutResult()),
      taskGraphVerificationReport: {
        verifierVersion: "agent-harness.v2.task-graph-verifier.v1", status: "passed", reasonCode: "criteria_met",
        criteria: [{ criterionId: "candidate-count", status: "passed", reasonCode: "criteria_met" }],
        evidenceDigest: "c".repeat(64), resultDigest: "d".repeat(64),
      },
    }
    const valid = fakeClient({ itemContent: snapshot, taskRows: [validTaskRow({ status: "completed", role: "scout", result: verifiedResult })] })
    expect(currentTaskGraph(await loadTaskGraph(valid.client, identity)).nodes[0]?.resultProjection).toMatchObject({
      availability: "available", role: "scout", candidateCount: 1,
      candidates: [{ jobId: "job-42", evidenceKinds: ["job"] }],
    })

    const extra = fakeClient({
      itemContent: snapshot,
      taskRows: [validTaskRow({ status: "completed", role: "scout", result: { ...verifiedResult, unexpected: true } })],
    })
    expect(currentTaskGraph(await loadTaskGraph(extra.client, identity)).nodes[0]?.resultProjection).toEqual({
      schemaVersion: TASK_GRAPH_RESULT_PROJECTION_SCHEMA, trust: "untrusted", availability: "unavailable",
    })
  })

  it("projects a valid repair wrapper after checking its report and receipt", async () => {
    const snapshot = typedSnapshot()
    const target = snapshot.nodes[0]!
    const repair = {
      ...target, key: "repair", taskId: "child-2", repairOf: {
        graphRootTaskId: "root-1", nodeKey: target.key, taskId: target.taskId, criterionIds: ["finding-count"],
      },
    }
    const receipt = {
      schemaVersion: TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION, graphRootTaskId: "root-1",
      targetNodeKey: target.key, targetTaskId: target.taskId, criterionIds: ["finding-count"],
      repairNodeKey: "repair", repairTaskId: "child-2", verifierVersion: "agent-harness.v2.task-graph-verifier.v1",
      evidenceDigest: passedFindingReport.evidenceDigest,
    }
    const structuredResult = {
      schemaVersion: "agent-harness.v2.subagent.result", role: "analyst", status: "completed",
      findings: [{ jobId: "job-42", score: 8, evidenceIds: ["private-evidence-id"] }],
      evidence: [{ id: "private-evidence-id", kind: "job", ref: "job-42", source: "greenhouse" }], summary: "Scored the fixture role",
    }
    const fake = fakeClient({ itemContent: { ...snapshot, nodes: [target, repair] }, taskRows: [
      validTaskRow({ status: "failed", role: "analyst", result: { taskGraphVerificationReport: findingReport } }),
      validTaskRow({ id: "child-2", status: "completed", role: "analyst", result: {
        ...completedEnvelope(structuredResult), taskGraphVerificationReport: passedFindingReport, taskGraphRepairReceipt: receipt,
      } }),
    ] })
    const nodes = currentTaskGraph(await loadTaskGraph(fake.client, identity)).nodes
    expect(nodes[1]?.resultProjection).toMatchObject({
      availability: "available", role: "analyst", findingCount: 1,
      findings: [{ jobId: "job-42", score: 8, evidenceKinds: ["job"] }],
    })
    expect(nodes[1]?.repairReceipt).toEqual(receipt)
  })

  it("uses an unavailable marker for an invalid role schema or an oversized persisted envelope", async () => {
    const invalid = fakeClient({
      taskRows: [validTaskRow({ status: "completed", role: "scout", result: completedEnvelope({ ...scoutResult(), unexpected: true }) })],
    })
    const invalidGraph = await loadTaskGraph(invalid.client, identity)
    expect(currentTaskGraph(invalidGraph).nodes[0]?.resultProjection).toEqual({
      schemaVersion: TASK_GRAPH_RESULT_PROJECTION_SCHEMA, trust: "untrusted", availability: "unavailable",
    })
    const malformedEnvelope = fakeClient({
      taskRows: [validTaskRow({ status: "completed", role: "scout", result: { ...completedEnvelope(scoutResult()), ownerId: "internal" } })],
    })
    const malformedGraph = await loadTaskGraph(malformedEnvelope.client, identity)
    expect(currentTaskGraph(malformedGraph).nodes[0]?.resultProjection).toEqual({
      schemaVersion: TASK_GRAPH_RESULT_PROJECTION_SCHEMA, trust: "untrusted", availability: "unavailable",
    })

    const oversized = fakeClient({
      taskRows: [validTaskRow({ status: "completed", role: "scout", result: completedEnvelope(scoutResult(), "x".repeat(17 * 1024)) })],
    })
    const oversizedGraph = await loadTaskGraph(oversized.client, identity)
    expect(currentTaskGraph(oversizedGraph).nodes[0]?.resultProjection).toEqual({
      schemaVersion: TASK_GRAPH_RESULT_PROJECTION_SCHEMA, trust: "untrusted", availability: "unavailable",
    })
  })

  it("keeps all eight node projections inside aggregate byte and item limits", async () => {
    const snapshot = validSnapshot(8)
    const taskRows = snapshot.nodes.map((node, index) => validTaskRow({
      id: node.taskId, status: "completed", role: "analyst",
      result: completedEnvelope({
        schemaVersion: "agent-harness.v2.subagent.result", role: "analyst", status: "completed",
        findings: [{
          jobId: `job-${index}-1`, score: 8, evidenceIds: [`evidence-${index}-1`],
        }, {
          jobId: `job-${index}-2`, score: 7, evidenceIds: [`evidence-${index}-2`],
        }, {
          jobId: `job-${index}-3`, score: 6, evidenceIds: [`evidence-${index}-3`],
        }],
        evidence: [1, 2, 3].map(item => ({
          id: `evidence-${index}-${item}`, kind: "job", ref: `job-${index}-${item}`, source: "https://private.example/person",
        })),
        summary: "private summary is omitted",
      }),
    }))
    const fake = fakeClient({ itemContent: snapshot, taskRows })
    const graph = await loadTaskGraph(fake.client, identity)
    const projections = currentTaskGraph(graph).nodes.map(node => node.resultProjection!)

    expect(projections).toHaveLength(8)
    expect(projections.every(projection => projection.availability === "available")).toBe(true)
    expect(projections[0]).toMatchObject({
      role: "analyst", findingCount: 3,
      findings: expect.arrayContaining([{ jobId: "job-0-1", score: 8, evidenceKinds: ["job"] }]),
    })
    expect(projections.reduce((total, projection) =>
      total + (projection.availability === "available" && projection.role === "analyst" ? projection.findings.length : 0), 0)).toBeLessThanOrEqual(24)
    expect(Buffer.byteLength(JSON.stringify(projections), "utf8")).toBeLessThanOrEqual(16 * 1024)
    expect(JSON.stringify(projections)).not.toContain("private.example")
  })

  it("fails closed when the persisted snapshot or a scoped child row is invalid", async () => {
    const malformed = fakeClient({ itemContent: { schemaVersion: "unknown", nodes: [] } })
    await expect(loadTaskGraph(malformed.client, identity)).rejects.toThrow("task_graph_snapshot_invalid")
    expect(malformed.calls.some(call => call.sql.startsWith('SELECT task."id", task."status"'))).toBe(false)

    const missingTask = fakeClient({ taskRows: [] })
    await expect(loadTaskGraph(missingTask.client, identity)).rejects.toThrow("task_graph_task_scope_invalid")

    const wrongTask = fakeClient({ taskRows: [validTaskRow({ id: "other-child" })] })
    await expect(loadTaskGraph(wrongTask.client, identity)).rejects.toThrow("task_graph_task_missing")
  })

  it("fails closed when a persisted lifecycle envelope contains a malformed event", async () => {
    const fake = fakeClient({ events: [{ type: "item.delta", payload: { kind: "lifecycle", event: { type: "task.completed", nodeKey: 7 } } }] })
    await expect(loadTaskGraph(fake.client, identity)).rejects.toThrow("task_graph_lifecycle_event_invalid")
  })

  it("fails closed when a selected TaskGraph delta has no known envelope kind", async () => {
    const fake = fakeClient({ events: [{ type: "item.delta", payload: { revision: 2 } }] })
    await expect(loadTaskGraph(fake.client, identity)).rejects.toThrow("task_graph_event_envelope_invalid")
  })

  it("stops when session, turn, parent, or step ownership cannot be proven", async () => {
    for (const [fence, error] of [
      ["session", "task_graph_session_fenced"],
      ["turn", "task_graph_turn_fenced"],
      ["parent", "task_graph_parent_fenced"],
      ["step", "task_graph_step_fenced"],
    ] as const) {
      const fake = fakeClient({ failFence: fence })
      await expect(lockTaskGraphScope(fake.client, scope)).rejects.toThrow(error)
      expect(fake.calls.some(call => call.sql.startsWith('SELECT item."id"'))).toBe(false)
    }
  })

  it("rejects a Turn or parent lease that expires while waiting for the session lock", async () => {
    for (const [expiredLease, error] of [
      ["turn", "task_graph_turn_fenced"],
      ["parent", "task_graph_parent_fenced"],
    ] as const) {
      let releaseSessionLock!: () => void
      let notifySessionLockWait!: () => void
      const sessionLockBlocked = new Promise<void>(resolve => { releaseSessionLock = resolve })
      const sessionLockWaitStarted = new Promise<void>(resolve => { notifySessionLockWait = resolve })
      const fake = fakeClient({
        expireDuringSessionLockWait: expiredLease,
        sessionLockWait: async () => {
          notifySessionLockWait()
          await sessionLockBlocked
        },
      })

      const locking = lockTaskGraphScope(fake.client, scope)
      await sessionLockWaitStarted
      releaseSessionLock()
      await expect(locking).rejects.toThrow(error)

      const leases = fake.calls.find(call => call.sql.startsWith("WITH wall_clock AS MATERIALIZED"))
      expect(leases?.sql).toContain("clock_timestamp()")
      expect(leases?.sql).not.toContain("CURRENT_TIMESTAMP")
      expect(fake.calls.indexOf(leases!)).toBeGreaterThan(fake.calls.findIndex(call => call.sql.startsWith('SELECT "id" FROM "agent_sessions"')))
    }
  })

  it("rejects a parent/root identity mismatch before querying", async () => {
    const fake = fakeClient()
    await expect(lockTaskGraphScope(fake.client, { ...scope, parentTaskId: "child-1" })).rejects.toThrow("task_graph_scope_invalid")
    expect(fake.calls).toHaveLength(0)
  })

  it("allows only an expired prior Root lease while proving a committed pre-model Objective Step", async () => {
    const resumeScope = { ...scope, parentLeaseOwner: scope.turnLeaseOwner, parentAttemptCount: 1 }
    const expired = fakeClient({ rootLeaseOwner: "previous-worker", rootLeaseExpired: true })
    await expect(lockTaskGraphScope(expired.client, resumeScope, true, { allowExpiredPriorRootLease: true })).resolves.toMatchObject({ id: "root-1" })
    const parent = expired.calls.find(call => call.sql.startsWith('SELECT task.*, session."userId" AS "userId"'))
    expect(parent?.values).toEqual(["root-1", "session-1", "turn-1", "root-1", "user-1", "turn-owner", 1, true])
    const lease = expired.calls.find(call => call.sql.startsWith("WITH wall_clock AS MATERIALIZED"))
    expect(lease?.sql).toContain('task."leaseOwner" IS NOT NULL AND task."leaseExpiresAt" <= wall_clock."at"')
    expect(lease?.values.at(-1)).toBe(true)
    expect(expired.calls.some(call => call.sql.startsWith('SELECT session."id" FROM "agent_sessions"'))).toBe(true)

    const strict = fakeClient({ rootLeaseOwner: "previous-worker", rootLeaseExpired: true })
    await expect(lockTaskGraphScope(strict.client, resumeScope, true)).rejects.toThrow("task_graph_parent_fenced")
    const sameOwnerExpired = fakeClient({ rootLeaseOwner: "turn-owner", rootLeaseExpired: true })
    await expect(lockTaskGraphScope(sameOwnerExpired.client, resumeScope, true, { allowExpiredPriorRootLease: true }))
      .resolves.toMatchObject({ id: "root-1" })
    const sameOwnerStrict = fakeClient({ rootLeaseOwner: "turn-owner", rootLeaseExpired: true })
    await expect(lockTaskGraphScope(sameOwnerStrict.client, resumeScope, true)).rejects.toThrow("task_graph_parent_fenced")
    const active = fakeClient({ rootLeaseOwner: "previous-worker", rootLeaseExpired: false })
    await expect(lockTaskGraphScope(active.client, resumeScope, true, { allowExpiredPriorRootLease: true }))
      .rejects.toThrow("task_graph_parent_fenced")
    expect(active.calls.some(call => call.sql.startsWith("WITH wall_clock AS MATERIALIZED"))).toBe(false)
    const interrupted = fakeClient({ rootLeaseOwner: "previous-worker", rootLeaseExpired: true, rootInterrupted: true })
    await expect(lockTaskGraphScope(interrupted.client, resumeScope, true, { allowExpiredPriorRootLease: true }))
      .rejects.toThrow("task_graph_parent_fenced")
    for (const invalid of [
      { ...resumeScope, parentAttemptCount: 2 }, { ...resumeScope, parentLeaseOwner: "another-owner" },
    ]) {
      const rejected = fakeClient({ rootLeaseOwner: "previous-worker", rootLeaseExpired: true })
      await expect(lockTaskGraphScope(rejected.client, invalid, true, { allowExpiredPriorRootLease: true }))
        .rejects.toThrow("task_graph_scope_invalid")
      expect(rejected.calls).toHaveLength(0)
    }
    const nonWork = fakeClient({ rootLeaseOwner: "previous-worker", rootLeaseExpired: true })
    await expect(lockTaskGraphScope(nonWork.client, resumeScope, false, { allowExpiredPriorRootLease: true }))
      .rejects.toThrow("task_graph_scope_invalid")
    expect(nonWork.calls).toHaveLength(0)
  })
})
