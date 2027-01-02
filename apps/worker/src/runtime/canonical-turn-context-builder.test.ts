import type pg from "pg"
import { createHash } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, SELECTED_JOB_BATCH_PREPARATION_INTENT, type TenantScope } from "@jobcopilot/agent-protocol"
import type { ModelAdapter } from "@jobcopilot/agent-model"
import type { InputClaimStore, InputClaimTransaction } from "./context/input-claim-store.js"
import { StepContextBuilder, type ContextOwnerFence, type StepContextRequest } from "./context/step-context-builder.js"
import type { StoredAgentInput } from "./context/input-claim-store.js"
import { buildModelRequest } from "./turns/turn-engine-messages.js"
import { buildCognitiveActionAgenda } from "./turns/cognitive-action-agenda.js"
import { progressCheckpointFromStepContext } from "./progress.js"
import {
  TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION, TASK_GRAPH_RESULT_PROJECTION_SCHEMA,
  type TaskGraphCurrentState, type TaskGraphReadScope,
} from "./subagents/task-graph-command-port.js"
import { currentTaskGraph, type GraphTaskRow, type LoadedGraph } from "./subagents/task-graph-pg-state.js"
import { resolveTaskGraphRepairDependencies } from "./subagents/task-graph-dependency-context.js"
import { parseTaskGraphSnapshot, TASK_GRAPH_SNAPSHOT_VERSION, taskGraphState } from "./subagents/task-graph-snapshot.js"
import { TASK_GRAPH_VERIFIER_VERSION, taskGraphResultDigest } from "./subagents/task-graph-pg-verification.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "./planning/task-graph-verification.js"
import { ROLE_RESULT_SCHEMA, validateRoleResult } from "./subagents/role-results.js"
import { DISCOVERY_ATTEMPT_HEALTH_SCHEMA_VERSION } from "./subagents/child-discovery-attempt.js"
import { captureDiscoveryQueryCriteria, createDiscoveryQueryFootprint } from "./subagents/child-discovery-query-footprint.js"
import { discoveryPersonaContextBlocks } from "./context/discovery-persona-context-blocks.js"
import { objectivePlanningPersonaContextBlocks } from "./context/objective-planning-persona-memory.js"
import { projectSelectedJobMemory, type SelectedJobMemoryNode } from "./context/selected-job-memory.js"
import type { ValidatedSelectedJobHistoryOutcome } from "./context/selected-job-history.js"
import type { ValidatedRootTaskHistoryOutcome } from "./context/root-task-history.js"
import { projectLoadedRootTaskHistoryGraph } from "./context/root-task-history-lesson-projection.js"
import { ROOT_TASK_SPONSORSHIP_TARGET_COUNTRY_OBSERVATION_ID, ROOT_TASK_VERIFICATION_REQUIREMENTS_OBSERVATION_ID } from "./context/root-task-goal-criteria-context.js"
import { TASK_GRAPH_OBJECTIVE_PROGRESS_OBSERVATION_ID } from "./context/task-graph-objective-progress.js"
import { createCanonicalTurnContextBuilder } from "./canonical-turn-context-builder.js"
import { OBJECTIVE_TAILOR_WAVE_CATALOG_OBSERVATION_ID } from "./canonical-turn-objective-tailor-wave-context.js"
import { mergeTaskGraphCurrentObservation, OBJECTIVE_TAILOR_CANDIDATE_CATALOG_OBSERVATION_ID } from "./canonical-turn-task-graph-context.js"
import { OBJECTIVE_TAILOR_CANDIDATE_CATALOG_SCHEMA } from "./subagents/objective-tailor-candidate.js"
import { TurnStateRefreshRetryError } from "./turns/turn-execution-question.js"
import { classifyTurnFailure } from "./turns/dlq.js"
import { OBJECTIVE_TAILOR_WAVE_CATALOG_SCHEMA } from "./subagents/objective-tailor-candidate-v2.js"
import type { DirectSelectedJobHistoryReader, SelectedJobHistoryReader } from "./canonical-turn-selected-job-history.js"
import type { DirectRootTaskHistoryReader } from "./canonical-turn-root-task-history.js"
import * as rootTaskHistoryDirectStore from "./context/root-task-history-direct-store.js"
import type { DirectRootTaskHistoryLoadInput } from "./context/root-task-history-direct-store.js"
import type { StepContext } from "./context/step-context-builder.js"
import type { TurnLease } from "./turns/lease.js"
import type { RootTaskHistorySessionAuthorization, RootTaskHistorySessionAuthorizationInput } from "./context/root-task-history-session-memory.js"
import { rootTaskHistoryObjectiveDigest, type RootTaskHistoryFence } from "./context/root-task-history-fence.js"
import type { RootTaskHistorySteerEvidence } from "./context/root-task-history-steer-evidence.js"
import { EXPLICIT_OBJECTIVE_HISTORY_ORIGIN, EXPLICIT_OBJECTIVE_TURN_FILTER_VALUES } from "./context/root-task-history-origin.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./context/objective-history-projection.js"
import {
  ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE, ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_SCHEMA_VERSION,
} from "./context/root-task-history-chronology-witness.js"
import { taskGraphItemId } from "./subagents/task-graph-receipt-keys.js"
import { ROOT_TASK_HISTORY_CERTIFIED_READER_VERSION } from "./context/root-task-history-certified-candidates.js"
import { ROOT_TASK_HISTORY_SEARCH_FOOTPRINT_OBSERVATION_ID, type RootTaskHistorySearchFootprintContext } from "./context/root-task-history-search-footprint-context.js"
import { rootBudgetWaitContextInputFromOutcome } from "./subagents/root-budget-wait-model-request.js"

type RootHistoryAuthorizedWork = (client: pg.PoolClient, authorization: RootTaskHistorySessionAuthorization,
  historyReadAllowed: boolean, searchFootprintReadAllowed?: boolean) => Promise<unknown>

const discoveryPersona = vi.hoisted(() => ({ load: vi.fn() }))
const objectivePersona = vi.hoisted(() => ({ load: vi.fn() }))
const retrySteering = vi.hoisted(() => ({ read: vi.fn() }))
const certifiedReplayHarness = vi.hoisted(() => ({ revalidate: vi.fn() }))
const rootHistoryHarness = vi.hoisted(() => ({
  createTransaction: vi.fn(), authorize: vi.fn(), readSteer: vi.fn(), readFence: vi.fn(), readLocationAnswer: vi.fn(),
  snapshot: vi.fn(), searchSnapshot: vi.fn(),
  inputTransaction: undefined as unknown, consentEnabled: true, searchFootprintReadAllowed: false, steerEvidence: { kind: "unsafe" } as unknown,
  fence: undefined as unknown, snapshotResult: undefined as unknown, searchSnapshotResult: undefined as unknown,
  loadSnapshot: false, loadSearchSnapshot: false, loadedOutcomes: [] as unknown[], loadedSearchFootprints: undefined as unknown,
}))
vi.mock("./context/discovery-persona-facts-pg.js", () => ({ loadOrCreateDiscoveryPersonaSnapshot: discoveryPersona.load }))
vi.mock("./context/objective-planning-persona-memory-pg.js", () => ({ loadOrCreateObjectivePlanningPersonaSnapshot: objectivePersona.load }))
vi.mock("./context/input-claim-store.js", async () => ({
  ...(await vi.importActual<typeof import("./context/input-claim-store.js")>("./context/input-claim-store.js")),
  createPgInputClaimTransaction: rootHistoryHarness.createTransaction,
}))
vi.mock("./context/root-task-history-session-memory.js", async () => ({
  ...(await vi.importActual<typeof import("./context/root-task-history-session-memory.js")>("./context/root-task-history-session-memory.js")),
  withRootTaskHistorySessionAuthorization: rootHistoryHarness.authorize,
}))
vi.mock("./context/retry-source-steering.js", () => ({
  RETRY_SOURCE_STEERING_OBSERVATION_ID: "retry-source-steering",
  readRetrySourceSteeringObservation: retrySteering.read,
}))
vi.mock("./context/root-task-history-steer-evidence.js", () => ({ readRootTaskHistorySteerEvidence: rootHistoryHarness.readSteer }))
vi.mock("./context/root-task-history-location-answer-evidence.js", () => ({
  readRootTaskHistoryLocationAnswerEvidence: rootHistoryHarness.readLocationAnswer,
}))
vi.mock("./context/root-task-history-certified-replay.js", () => ({
  revalidateRootTaskHistoryCertifiedReplay: certifiedReplayHarness.revalidate,
}))
vi.mock("./context/root-task-history-fence.js", async () => ({
  ...(await vi.importActual<typeof import("./context/root-task-history-fence.js")>("./context/root-task-history-fence.js")),
  readRootTaskHistoryFence: rootHistoryHarness.readFence,
}))
vi.mock("./context/root-task-history-objective-snapshot.js", () => ({
  withRootTaskHistoryObjectiveSnapshot: rootHistoryHarness.snapshot,
  withRootTaskHistorySearchFootprintSnapshot: rootHistoryHarness.searchSnapshot,
}))

beforeEach(() => {
  vi.clearAllMocks()
  objectivePersona.load.mockResolvedValue({ kind: "accepted", projection: { schemaVersion: "applymate.objective-planning-persona-projection.v1",
    purpose: "objective_planning", facts: [{ factId: "objective-fact-1", key: "target_location", label: "Target location",
      category: "preferences", source: "manual", value: "PRIVATE_OBJECTIVE_STEP_CONTEXT_SENTINEL",
      normalizedValue: "private_objective_step_context_sentinel", updatedAt: "2026-10-24T12:00:00.000Z" }] } })
  retrySteering.read.mockResolvedValue(undefined)
  rootHistoryHarness.consentEnabled = true
  rootHistoryHarness.searchFootprintReadAllowed = false
  rootHistoryHarness.steerEvidence = { kind: "unsafe" }
  rootHistoryHarness.fence = undefined
  rootHistoryHarness.snapshotResult = undefined
  rootHistoryHarness.searchSnapshotResult = undefined
  rootHistoryHarness.loadSnapshot = false
  rootHistoryHarness.loadSearchSnapshot = false
  rootHistoryHarness.loadedOutcomes = []
  rootHistoryHarness.loadedSearchFootprints = undefined
  rootHistoryHarness.inputTransaction = transaction([])
  rootHistoryHarness.createTransaction.mockImplementation(() => rootHistoryHarness.inputTransaction)
  rootHistoryHarness.authorize.mockImplementation(async (...args: unknown[]) => {
    const [client, input, work] = args as [pg.PoolClient, RootTaskHistorySessionAuthorizationInput, RootHistoryAuthorizedWork]
    await client.query("SELECT pg_advisory_xact_lock(history)", [input.lease.userId])
    await client.query("SELECT set_config(history)", ["app.user_id", input.lease.userId])
    const authorization = { eventId: "history-auth-event", sessionId: input.lease.sessionId, userId: input.scope.userId,
      consentVersion: 4, consentEnabled: rootHistoryHarness.consentEnabled, gateEnabledAtCapture: input.environmentGateEnabled }
    const historyReadAllowed = input.environmentGateEnabled && authorization.consentEnabled
    const searchFootprintReadAllowed = rootHistoryHarness.searchFootprintReadAllowed
    return { authorization, historyReadAllowed, searchFootprintReadAllowed,
      workResult: await work(client, authorization, historyReadAllowed, searchFootprintReadAllowed) }
  })
  rootHistoryHarness.readSteer.mockImplementation(async () => rootHistoryHarness.steerEvidence as RootTaskHistorySteerEvidence)
  rootHistoryHarness.readFence.mockImplementation(async () => rootHistoryHarness.fence as RootTaskHistoryFence | undefined)
  rootHistoryHarness.readLocationAnswer.mockResolvedValue("no_location_answer")
  rootHistoryHarness.snapshot.mockImplementation(async (...args: unknown[]) => {
    const [input] = args as [{ client: pg.PoolClient; loadOutcomes(client: pg.PoolClient): Promise<readonly ValidatedRootTaskHistoryOutcome[]> }]
    if (rootHistoryHarness.loadSnapshot) rootHistoryHarness.loadedOutcomes = [...await input.loadOutcomes(input.client)]
    return rootHistoryHarness.snapshotResult
  })
  rootHistoryHarness.searchSnapshot.mockImplementation(async (...args: unknown[]) => {
    const [input] = args as [{ client: pg.PoolClient; loadSearchFootprints(client: pg.PoolClient): Promise<RootTaskHistorySearchFootprintContext> }]
    if (rootHistoryHarness.loadSearchSnapshot) rootHistoryHarness.loadedSearchFootprints = await input.loadSearchFootprints(input.client)
    return rootHistoryHarness.searchSnapshotResult
  })
})

const scope: TenantScope = { userId: "user-a" }
const now = new Date("2026-10-07T12:00:00.000Z")

function transaction(calls: unknown[]): InputClaimTransaction {
  return {
    getCheckpoint: async () => ({ inputThroughSequence: 0n, consumedInputIds: [] }),
    claimInputs: async () => ({ inputs: [], newlyClaimedInputIds: [] }),
    loadUnresolvedSteeringInputs: async input => { calls.push(input); return [] },
    persistCheckpoint: async () => undefined,
  }
}

function store(calls: unknown[]): InputClaimStore {
  return { scope, withTransaction: work => work(transaction(calls)) }
}

function checkedOutPool(respond?: (sql: string, values: readonly unknown[]) => {
  command?: string; rows: readonly unknown[]; rowCount?: number
} | undefined) {
  const calls: { sql: string; values?: readonly unknown[] }[] = []
  const client = { query: vi.fn(async (sql: string, values?: readonly unknown[]) => {
    calls.push({ sql, values }); return respond?.(sql, values ?? []) ?? { rows: [], rowCount: 1 }
  }), release: vi.fn() } as unknown as pg.PoolClient
  return { pool: { connect: vi.fn(async () => client) } as unknown as Pick<pg.Pool, "connect">, client, calls }
}

const lease: TurnLease = {
  userId: "user-a", sessionId: "session-a", turnId: "turn-a", ownerId: "worker-a", leaseVersion: 3,
  leaseStartedAt: now, leaseExpiresAt: new Date(now.getTime() + 60_000),
}

function retainedLocationHistorySource(turnInput: { goal: string }) {
  const identity = { sessionId: "old-multi-city-session", turnId: "old-multi-city-turn", taskId: "old-multi-city-root" }
  const { sessionId, turnId, taskId } = identity
  const userId = scope.userId, status = "failed", terminalSequence = 10n, terminalWitnessXid8 = "10"
  const rootScope = [sessionId, userId, turnId, taskId]
  const turnScope = [turnId, sessionId, userId, taskId]
  const scopeInput = { input: turnInput, goal: turnInput.goal, successCriteria: [] }
  const objectiveDigest = rootTaskHistoryObjectiveDigest(turnInput, scopeInput)!
  const terminalEventId = `turn:${turnId}:event:turn-failed:no_progress`
  const terminal = { ...identity, id: terminalEventId, sequence: terminalSequence.toString(), type: "turn.failed",
    actor: "orchestrator", itemId: null, correlationId: turnId, causationId: null, idempotencyKey: terminalEventId,
    payload: { turnId, taskId, finalItemId: null, errorCode: "no_progress" } }
  const key = `root-task-history-chronology-witness:root_terminal:${terminalEventId}:v1`
  const terminalWitnessEventId = `agent-root-task-history-chronology-${createHash("sha256").update(key).digest("hex")}`
  const witness = { ...identity, id: terminalWitnessEventId, sequence: (terminalSequence + 1n).toString(),
    type: ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE, actor: "orchestrator", itemId: null, correlationId: taskId,
    causationId: terminalEventId, idempotencyKey: key, payload: { schemaVersion: ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_SCHEMA_VERSION,
      boundary: "root_terminal", boundaryEventId: terminalEventId, xid8: terminalWitnessXid8 } }
  const locator = { terminalEventId, terminalWitnessEventId, terminalWitnessXid8 }
  const lifecycle = { ...identity, turnStatus: status, rootStatus: status,
    startTurnId: turnId, startTaskId: taskId, startItemId: null, startSequence: "1", startType: "turn.started",
    startActor: "orchestrator", startCorrelationId: turnId, startIdempotencyKey: `turn:${turnId}:event:turn-started`,
    startPayload: { taskId, rootTaskId: taskId }, startCount: "1", startEventCount: "1",
    terminalTurnId: turnId, terminalTaskId: taskId, terminalItemId: terminal.itemId, terminalSequence: terminal.sequence,
    terminalActor: terminal.actor, terminalType: terminal.type, terminalCorrelationId: terminal.correlationId,
    terminalIdempotencyKey: terminal.idempotencyKey, terminalPayload: terminal.payload, terminalAt: now,
    terminalCount: "1", terminalEventCount: "1" }
  const projection = { ...scopeInput, ...lifecycle, ...locator, userId, rootTaskId: taskId, turnSource: "user", taskStatus: status,
    turnExecutionMode: "canonical_task_graph", sourceSessionUserId: userId, sourceSessionStatus: "completed", taskRootTaskId: taskId,
    taskTurnId: turnId, parentTaskId: null, taskRole: "orchestrator", taskType: "root", terminalWitnessCount: "1",
    candidatePresent: true, boundTerminalEventId: terminalEventId, boundWitnessEventId: terminalWitnessEventId,
    boundXid8: terminalWitnessXid8, boundWitnessCount: "1" }

  const lookup = [turnId, taskId, userId, lease.sessionId, terminalWitnessEventId, terminalWitnessXid8]
  return {
    objectiveDigest, terminalSequence, terminalXid8: terminalWitnessXid8, terminalWitnessEventId, sourceTurnId: turnId, sourceRootTaskId: taskId, lookup,
    query(sql: string, values: readonly unknown[]) {
      const match = (expected: readonly unknown[], row: Record<string, unknown>) => {
        expect(values).toEqual(expected)
        return { rows: [row], rowCount: 1, command: "SELECT" }
      }
      if (sql.includes('AS "retainedSourceSessionId"')) return match(lookup,
        { retainedSourceSessionId: sessionId, retainedTerminalEventId: terminalEventId })
      if (sql.startsWith('SELECT "id", "userId", "status"')) return match([sessionId, userId], { id: sessionId, userId, status: "completed" })
      if (sql.startsWith('SELECT turn."input", turn."source", turn."status"')) return match(rootScope, {
        ...scopeInput, source: "user", status, executionMode: "canonical_task_graph", objectiveDigest,
        objectiveIndexSemanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, serverEncoding: "UTF8",
      })
      if (sql.startsWith('SELECT turn."terminalEventId", turn."terminalWitnessEventId"')) {
        return match([...turnScope, status, taskGraphItemId(taskId)], locator)
      }
      if (sql.startsWith('SELECT event."id" AS "terminalEventId", witness."id" AS "witnessEventId"')) {
        return match([...rootScope, null, OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, objectiveDigest, ...EXPLICIT_OBJECTIVE_TURN_FILTER_VALUES],
          { terminalEventId, witnessEventId: terminalWitnessEventId, xid8: terminalWitnessXid8 })
      }
      if (sql.startsWith('SELECT turn."status" AS "turnStatus", root."status" AS "rootStatus"')) {
        return match([...turnScope, terminalEventId], lifecycle)
      }
      if (sql.includes('FROM "agent_events"') && values[0] === terminalEventId) return match([terminalEventId, sessionId, turnId, taskId], terminal)
      if (sql.includes('FROM "agent_events"') && values[0] === key) return match([key, terminalWitnessEventId], witness)
      if (sql.includes('FROM "agent_outbox"')) {
        const event = [terminal, witness].find(({ id }) => values[0] === `agent-event:${id}`)
        if (event) {
          const { id, ...payload } = event
          return match([`agent-event:${id}`, `agent-outbox-${id}`], { id: `agent-outbox-${id}`, topic: "agent.events",
            aggregateId: sessionId, idempotencyKey: `agent-event:${id}`, payload: { eventId: id, ...payload } })
        }
      }
      if (sql.includes('AS "boundTerminalEventId"')) {
        return match([sessionId, userId, lease.turnId, turnId, taskId, terminalEventId, terminalWitnessEventId, terminalWitnessXid8], projection)
      }
      if (sql.startsWith("WITH owned_terminal AS")) {
        expect(values.slice(0, 8)).toEqual([...rootScope, terminalEventId, terminalWitnessEventId, terminalWitnessXid8, terminal.sequence])
        return { rows: [{ sessionId, userId, turnId, rootTaskId: taskId, expected: null, stepId: null, toolCallId: null, locationSteers: [] }],
          rowCount: 1, command: "SELECT" }
      }
      return undefined
    },
  }
}

const HISTORY_ROOT_ID = "PRIVATE_HISTORY_ROOT_ID"
const HISTORY_DIGEST = "a".repeat(64)
const unavailableBudget = {
  kind: "turn_budget_current", status: "unavailable", advisoryOnly: true, pointInTime: true,
  notPermission: true, notReservation: true, notCompletionEvidence: true,
} as const

function historyContract(role: "scout" | "analyst", criteria: readonly unknown[]) {
  return { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role, criteria }
}

function historyReport(status: "failed" | "passed" | "unverified", criterionIds: readonly string[], salt: string) {
  const passed = status !== "failed"
  return {
    verifierVersion: TASK_GRAPH_VERIFIER_VERSION,
    status,
    reasonCode: status === "passed" ? "criteria_met" : status === "unverified" ? "repair_target_unresolved" : "criterion_not_met",
    criteria: criterionIds.map(criterionId => ({ criterionId, status: passed ? "passed" : "failed", reasonCode: passed ? "criteria_met" : "criterion_not_met" })),
    evidenceDigest: status === "unverified" ? null : HISTORY_DIGEST,
    resultDigest: salt.repeat(64),
  }
}

function unresolvedRepairGraph(jobId: string, graphRootTaskId: string) {
  const structuredResult = {
    schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed",
    candidates: [{ jobId, source: "greenhouse", url: null, evidenceIds: ["selected-job-evidence"] }],
    evidence: [{ id: "selected-job-evidence", kind: "job", ref: jobId, source: "greenhouse" }], summary: "Candidate found",
  }
  const target = { key: "repair-target", taskId: "repair-target-task", templateId: "scout", goal: "Find candidates",
    successCriteria: ["Find two candidates"], dependsOn: [], status: "failed", readiness: "terminal",
    verificationCriterionIds: ["candidate-count"], verificationReport: {
      verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "unverified", reasonCode: "canonical_evidence_missing",
      criteria: [{ criterionId: "candidate-count", status: "unverified", reasonCode: "canonical_evidence_missing" }],
      evidenceDigest: null, resultDigest: null,
    }, resultProjection: { schemaVersion: TASK_GRAPH_RESULT_PROJECTION_SCHEMA, trust: "untrusted", availability: "unavailable" },
  }
  const repair = { key: "repair-attempt", taskId: "repair-attempt-task", templateId: "scout", goal: "Find candidates",
    successCriteria: ["Find two candidates"], dependsOn: [], status: "failed", readiness: "terminal",
    repairOf: { graphRootTaskId, nodeKey: target.key, taskId: target.taskId, criterionIds: ["candidate-count"] },
    verificationCriterionIds: ["candidate-count"], verificationReport: {
      verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "unverified", reasonCode: "repair_target_unresolved",
      criteria: [{ criterionId: "candidate-count", status: "passed", reasonCode: "criteria_met" }],
      evidenceDigest: null, resultDigest: taskGraphResultDigest(structuredResult),
    }, resultProjection: { schemaVersion: TASK_GRAPH_RESULT_PROJECTION_SCHEMA, trust: "untrusted", availability: "unavailable" },
  }
  return { revision: 4, nodes: [target, repair] }
}

function unresolvedRepairMemory(jobId: string, sourceTurnId: string, sourceRootTaskId: string, throughSequence: string) {
  const record = projectSelectedJobMemory({ jobId, sourceTurnId, sourceRootTaskId, throughSequence,
    graph: unresolvedRepairGraph(jobId, sourceRootTaskId) })
  if (!record) throw new Error("canonical unresolved-repair memory fixture was invalid")
  return record
}

function historicalRoleResult(role: "scout" | "analyst", count: number, status: "completed" | "partial", marker: string) {
  const shared = { schemaVersion: ROLE_RESULT_SCHEMA, status, summary: `PRIVATE_${marker}_SUMMARY` }
  if (role === "scout") {
    const candidates = Array.from({ length: count }, (_, index) => {
      const jobId = `PRIVATE_${marker}_JOB_${index + 1}`, evidenceId = `PRIVATE_${marker}_EVIDENCE_${index + 1}`
      return { jobId, evidenceId, source: "greenhouse", url: `https://private.example/${marker}/${index + 1}` }
    })
    return { ...shared, role: "scout" as const, evidence: candidates.map(row => ({ id: row.evidenceId, kind: "job", ref: row.jobId, source: `PRIVATE_${marker}_EVIDENCE_SOURCE` })),
      candidates: candidates.map(row => ({ jobId: row.jobId, source: row.source, url: row.url, evidenceIds: [row.evidenceId] })) }
  }
  const findings = Array.from({ length: count }, (_, index) => {
    const jobId = `PRIVATE_${marker}_JOB_${index + 1}`, evidenceId = `PRIVATE_${marker}_EVIDENCE_${index + 1}`
    return { jobId, evidenceId, score: 9.75 }
  })
  return { ...shared, role: "analyst" as const, evidence: findings.map(row => ({ id: row.evidenceId, kind: "job", ref: row.jobId, source: `PRIVATE_${marker}_EVIDENCE_SOURCE` })),
    findings: findings.map(row => ({ jobId: row.jobId, score: row.score, evidenceIds: [row.evidenceId] })) }
}

function loadedHistoryGraphFixture(): LoadedGraph {
  const scoutFailures = [
    { id: "private-scout-count", check: { kind: "candidate_count_gte", minimum: 8 } },
    { id: "private-scout-evidence", check: { kind: "evidence_count_gte", minimum: 8 } },
  ]
  const analystFailures = [
    { id: "private-analyst-count-a", check: { kind: "finding_count_gte", minimum: 8 } },
    { id: "private-analyst-count-b", check: { kind: "finding_count_gte", minimum: 9 } },
  ]
  const scoutRepairCriteria = [{ id: "private-scout-repair-check", check: { kind: "candidate_count_gte", minimum: 2 } }]
  const scoutOutputCriteria = [{ id: "private-scout-output-check", check: { kind: "candidate_count_gte", minimum: 1 } }]
  const analystOutputCriteria = [{ id: "private-analyst-output-check", check: { kind: "finding_count_gte", minimum: 1 } }]
  const scoutEnvelope = {
    role: "scout" as const, taskType: "job_discovery",
    expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" as const },
    allowedActions: ["jobs.discover"] as const,
  }
  const queryCapture = captureDiscoveryQueryCriteria({
    targetRoles: ["Backend Engineer"], targetLocations: ["Dublin"], source: "lever", pageSize: 20,
    cursor: "PRIVATE_QUERY_CURSOR_SENTINEL",
  })
  if (queryCapture.availability !== "captured") throw new Error("discovery query fixture invalid")
  const queryFootprint = createDiscoveryQueryFootprint([{
    criteria: queryCapture.criteria,
    outcome: "completed", requestCount: 2, observedCandidateCount: 3, providerFailures: 0, materializationFailures: 0, hasMore: true,
  }])
  const attemptHealth = {
    schemaVersion: DISCOVERY_ATTEMPT_HEALTH_SCHEMA_VERSION,
    attemptedCalls: 1, completedCalls: 1, failedCalls: 0, unresolvedCalls: 0,
    candidateCount: 3, providerFailures: 0, materializationFailures: 0, hasMore: true,
  }
  const nodes = [
    { key: "PRIVATE_HISTORY_SCOUT_FAILURE", templateId: "scout", goal: "PRIVATE_HISTORY_SCOUT_GOAL", successCriteria: ["PRIVATE_HISTORY_SCOUT_CRITERION"], dependsOn: [], depth: 1, taskId: "PRIVATE_HISTORY_SCOUT_TASK", verificationDisposition: "typed", verification: historyContract("scout", scoutFailures), registeredScoutEnvelope: scoutEnvelope },
    { key: "PRIVATE_HISTORY_ANALYST_FAILURE", templateId: "analyst", goal: "PRIVATE_HISTORY_ANALYST_GOAL", successCriteria: ["PRIVATE_HISTORY_ANALYST_CRITERION"], dependsOn: [], depth: 1, taskId: "PRIVATE_HISTORY_ANALYST_TASK", verificationDisposition: "typed", verification: historyContract("analyst", analystFailures) },
    { key: "PRIVATE_HISTORY_ANALYST_REPAIR", templateId: "analyst", goal: "PRIVATE_HISTORY_REPAIR_GOAL", successCriteria: ["PRIVATE_HISTORY_REPAIR_CRITERION"], dependsOn: [], depth: 2, taskId: "PRIVATE_HISTORY_REPAIR_TASK", verificationDisposition: "typed", verification: historyContract("analyst", analystFailures), repairOf: { graphRootTaskId: HISTORY_ROOT_ID, nodeKey: "PRIVATE_HISTORY_ANALYST_FAILURE", taskId: "PRIVATE_HISTORY_ANALYST_TASK", criterionIds: analystFailures.map(item => item.id) } },
    { key: "PRIVATE_HISTORY_SCOUT_PARTIAL", templateId: "scout", goal: "PRIVATE_HISTORY_SCOUT_OUTPUT_GOAL", successCriteria: ["PRIVATE_HISTORY_SCOUT_OUTPUT_CRITERION"], dependsOn: [], depth: 1, taskId: "PRIVATE_HISTORY_SCOUT_OUTPUT_TASK", verificationDisposition: "typed", verification: historyContract("scout", scoutOutputCriteria) },
    { key: "PRIVATE_HISTORY_ANALYST_PARTIAL", templateId: "analyst", goal: "PRIVATE_HISTORY_ANALYST_OUTPUT_GOAL", successCriteria: ["PRIVATE_HISTORY_ANALYST_OUTPUT_CRITERION"], dependsOn: [], depth: 1, taskId: "PRIVATE_HISTORY_ANALYST_OUTPUT_TASK", verificationDisposition: "typed", verification: historyContract("analyst", analystOutputCriteria) },
    { key: "PRIVATE_HISTORY_UNRESOLVED_TARGET", templateId: "scout", goal: "PRIVATE_HISTORY_UNRESOLVED_GOAL", successCriteria: ["PRIVATE_HISTORY_UNRESOLVED_CRITERION"], dependsOn: [], depth: 1, taskId: "PRIVATE_HISTORY_UNRESOLVED_TASK", verificationDisposition: "typed", verification: historyContract("scout", scoutRepairCriteria) },
    { key: "PRIVATE_HISTORY_UNRESOLVED_REPAIR", templateId: "scout", goal: "PRIVATE_HISTORY_UNRESOLVED_REPAIR_GOAL", successCriteria: ["PRIVATE_HISTORY_UNRESOLVED_REPAIR_CRITERION"], dependsOn: [], depth: 2, taskId: "PRIVATE_HISTORY_UNRESOLVED_REPAIR_TASK", verificationDisposition: "typed", verification: historyContract("scout", scoutRepairCriteria), repairOf: { graphRootTaskId: HISTORY_ROOT_ID, nodeKey: "PRIVATE_HISTORY_UNRESOLVED_TARGET", taskId: "PRIVATE_HISTORY_UNRESOLVED_TASK", criterionIds: ["private-scout-repair-check"] } },
    { key: "PRIVATE_HISTORY_SCOUT_ZERO", templateId: "scout", goal: "PRIVATE_HISTORY_ZERO_GOAL", successCriteria: ["PRIVATE_HISTORY_ZERO_CRITERION"], dependsOn: [], depth: 1, taskId: "PRIVATE_HISTORY_ZERO_TASK", verificationDisposition: "legacy_unverified" },
  ]
  const snapshot = parseTaskGraphSnapshot({ schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes })
  const tasks = new Map<string, GraphTaskRow>()
  const add = (index: number, status: GraphTaskRow["status"], report?: ReturnType<typeof historyReport>, structuredResult?: unknown, receipt?: unknown) => {
    const node = snapshot.nodes[index]!
    const failureReason = status === "failed"
      ? report?.reasonCode === "repair_target_unresolved" ? "task_graph_repair_target_unresolved"
        : report?.status === "failed" ? "task_graph_verification_failed" : "task_graph_verification_unverified"
      : null
    const result: Record<string, unknown> = structuredResult === undefined ? {} : {
      finalItemId: `PRIVATE_HISTORY_FINAL_ITEM_${index + 1}`, finalText: `PRIVATE_HISTORY_FINAL_TEXT_${index + 1}`,
      status: "completed", stepCount: 4, structuredResult, toolCallCount: 2,
    }
    if (report !== undefined) result.taskGraphVerificationReport = report
    if (receipt !== undefined) result.taskGraphRepairReceipt = receipt
    if (index === 0) result.discoveryAttempt = { attemptCount: 1, health: attemptHealth, queryFootprint }
    tasks.set(node.taskId, {
      id: node.taskId, status, role: node.templateId,
      ...(index === 0 ? { taskType: scoutEnvelope.taskType, expectedOutputSchema: scoutEnvelope.expectedOutputSchema,
        allowedActions: scoutEnvelope.allowedActions } : {}),
      attemptCount: 1, failureReason, result,
    })
  }
  const scoutFailureReport = historyReport("failed", scoutFailures.map(item => item.id), "b")
  const analystFailureReport = historyReport("failed", analystFailures.map(item => item.id), "c")
  const analystRepairReport = historyReport("passed", analystFailures.map(item => item.id), "d")
  const scoutPartial = historicalRoleResult("scout", 5, "partial", "SCOUT")
  const analystPartial = historicalRoleResult("analyst", 6, "partial", "ANALYST")
  const scoutPassReport = { ...historyReport("passed", scoutOutputCriteria.map(item => item.id), "e"),
    resultDigest: taskGraphResultDigest(validateRoleResult(scoutPartial, "scout")) }
  const analystPassReport = { ...historyReport("passed", analystOutputCriteria.map(item => item.id), "f"),
    resultDigest: taskGraphResultDigest(validateRoleResult(analystPartial, "analyst")) }
  const repairNode = snapshot.nodes[2]!
  const repairReceipt = {
    schemaVersion: TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION, graphRootTaskId: HISTORY_ROOT_ID,
    targetNodeKey: snapshot.nodes[1]!.key, targetTaskId: snapshot.nodes[1]!.taskId,
    criterionIds: analystFailures.map(item => item.id), repairNodeKey: repairNode.key, repairTaskId: repairNode.taskId,
    verifierVersion: TASK_GRAPH_VERIFIER_VERSION, evidenceDigest: analystRepairReport.evidenceDigest,
  }
  add(0, "failed", scoutFailureReport)
  add(1, "failed", analystFailureReport)
  add(2, "completed", analystRepairReport, undefined, repairReceipt)
  add(3, "completed", scoutPassReport, scoutPartial)
  add(4, "completed", analystPassReport, analystPartial)
  add(5, "failed", historyReport("failed", scoutRepairCriteria.map(item => item.id), "1"))
  add(6, "failed", historyReport("unverified", scoutRepairCriteria.map(item => item.id), "2"))
  add(7, "completed", undefined, historicalRoleResult("scout", 0, "completed", "ZERO"))
  const statuses = new Map([...tasks].map(([id, task]) => [id, { status: task.status, failureReason: task.failureReason }] as const))
  const baseState = taskGraphState(snapshot, 7, statuses, [])
  const coverage = resolveTaskGraphRepairDependencies(snapshot, tasks, HISTORY_ROOT_ID)
  return {
    rootTaskId: HISTORY_ROOT_ID, snapshot, tasks,
    state: { ...baseState, repairSatisfiedNodeKeys: coverage.satisfied, repairPendingNodeKeys: coverage.pending },
    item: { id: "PRIVATE_HISTORY_GRAPH_ITEM", revision: 7, content: snapshot, createdAt: now }, discoveryTurnEligibility: "ordinary",
  }
}

describe("canonical Turn context builder", () => {
  it("loads and projects the current tailoring catalog only for an exact Objective TaskGraph root", async () => {
    const catalog = { schemaVersion: OBJECTIVE_TAILOR_CANDIDATE_CATALOG_SCHEMA, graphRevision: 7,
      candidates: [{ candidateRef: `otc1_${"b".repeat(64)}`, title: "Engineer", company: "Example", score: 8 }] }
    const reader = vi.fn(async (_scope: TaskGraphReadScope) => catalog as typeof catalog | undefined)
    const waveCatalog = { schemaVersion: OBJECTIVE_TAILOR_WAVE_CATALOG_SCHEMA, graphRevision: 7,
      candidates: [{ candidateRef: `otc2_${"c".repeat(64)}`, title: "Wave Engineer", company: "Example", score: 9 }] }
    const waveReader = vi.fn(async (_scope: TaskGraphReadScope) => waveCatalog)
    let captured: StepContextRequest["snapshot"] | undefined
    const baseBuilder = { build: vi.fn(async request => {
      captured = request.snapshot
      return { schemaVersion: "agent-harness.v2" as const, sessionId: request.sessionId, turnId: request.turnId,
        stepId: request.stepId, inputThroughSequence: 0n, consumedInputIds: [], blocks: [], canonicalJson: "{}" }
    }) }
    const turnInput = { goal: "Find roles", intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }
    const build = async (objectiveTaskGraphMode: boolean, selectedJobMode: boolean, inputValue: unknown = turnInput,
      objectiveTailorToolVersion?: "1" | "2") => {
      const inputStore = store([])
      const builder = createCanonicalTurnContextBuilder({
        pool: { connect: async () => { throw new Error("injected catalog reader avoids database access") } } as unknown as Pick<pg.Pool, "connect">,
        store: inputStore, baseBuilder, scope, lease, rootTaskId: "root-a", rootAttemptCount: 2,
        turnInput: inputValue, rootTaskObjective: { goal: "Find roles", successCriteria: [] }, planningEnabled: true,
        selectedJobMode, objectiveTaskGraphMode, objectiveTailorToolVersion, readObjectiveTailorCatalog: reader,
        readObjectiveTailorWaveCatalog: waveReader,
        rootTaskHistoryDirectReader: { load: async () => [] }, currentRootBudgetReader: async () => unavailableBudget,
      })
      return builder.build({ scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "tailor-step",
        snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [], taskGraphRevision: 7 } })
    }

    await build(true, false, turnInput, "1")
    const observation = captured?.toolObservations.find(item => item.id === OBJECTIVE_TAILOR_CANDIDATE_CATALOG_OBSERVATION_ID)
    expect(observation?.content).toEqual({ kind: "objective_tailor_candidate_catalog", catalog })
    expect(reader).toHaveBeenCalledOnce()
    expect(reader.mock.calls[0]?.[0]).toEqual({ userId: scope.userId, sessionId: lease.sessionId, turnId: lease.turnId,
      rootTaskId: "root-a", parentTaskId: "root-a", turnLeaseOwner: lease.ownerId, turnLeaseVersion: lease.leaseVersion,
      parentLeaseOwner: lease.ownerId, parentAttemptCount: 2 })

    reader.mockResolvedValueOnce(undefined)
    await build(true, false, turnInput, "1")
    expect(captured?.toolObservations.some(item => item.id === OBJECTIVE_TAILOR_CANDIDATE_CATALOG_OBSERVATION_ID)).toBe(false)

    reader.mockRejectedValueOnce(new Error("PRIVATE_CATALOG_READ_FAILURE"))
    const beforeUnavailableRead = baseBuilder.build.mock.calls.length
    const retryError = await build(true, false, turnInput, "1").then(() => undefined, error => error)
    expect(retryError).toBeInstanceOf(TurnStateRefreshRetryError)
    expect(String(retryError)).not.toContain("PRIVATE_CATALOG_READ_FAILURE")
    expect(classifyTurnFailure(retryError, 0)).toEqual({ disposition: "retry", reasonCode: "execution_failed" })
    expect(classifyTurnFailure(retryError, 4)).toEqual({ disposition: "dead_letter", reasonCode: "max_retries_exhausted" })
    expect(baseBuilder.build).toHaveBeenCalledTimes(beforeUnavailableRead)

    reader.mockClear()
    await build(false, false)
    await build(true, false)
    await build(true, true, turnInput, "1")
    await build(true, false, { goal: "Batch", intent: SELECTED_JOB_BATCH_PREPARATION_INTENT }, "1")
    expect(reader).not.toHaveBeenCalled()
    expect(waveReader).not.toHaveBeenCalled()
    expect(captured?.toolObservations.some(item => item.id === OBJECTIVE_TAILOR_CANDIDATE_CATALOG_OBSERVATION_ID)).toBe(false)

    await build(true, false, turnInput, "2")
    const waveObservation = captured?.toolObservations.find(item => item.id === OBJECTIVE_TAILOR_WAVE_CATALOG_OBSERVATION_ID)
    expect(waveObservation?.content).toEqual({ kind: "objective_tailor_wave_candidate_catalog", catalog: waveCatalog })
    expect(waveReader).toHaveBeenCalledOnce()
    expect(reader).not.toHaveBeenCalled()
  })

  it("derives the private Root goal revision from the persisted Turn and matching Root objective", () => {
    const turnInput = { input: { goal: "Find EU roles", successCriteria: ["Return verified candidates"], verificationRequirements: {
      schemaVersion: "agent-harness.v2.objective-requirements.v1",
      requirements: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 3 } }],
    } } }
    const rootTaskObjective = { goal: "Find EU roles", successCriteria: ["Return verified candidates"] }
    const builder = createCanonicalTurnContextBuilder({
      pool: { connect: async () => { throw new Error("digest source does not need a database connection") } } as unknown as Pick<pg.Pool, "connect">,
      store: store([]), scope, lease, rootTaskId: "root-a", rootAttemptCount: 1, turnInput, rootTaskObjective,
      planningEnabled: true, selectedJobMode: false,
    })
    expect(builder.objectiveProgressGoalRevision?.()).toBe(rootTaskHistoryObjectiveDigest(turnInput, rootTaskObjective))
    expect(builder.objectiveProgressGoalRevision?.()).toMatch(/^[a-f0-9]{64}$/)
    expect(createCanonicalTurnContextBuilder({
      pool: { connect: async () => { throw new Error("digest source does not need a database connection") } } as unknown as Pick<pg.Pool, "connect">,
      store: store([]), scope, lease, rootTaskId: "root-a", rootAttemptCount: 1,
      turnInput: { input: { goal: "Replaced goal" } }, rootTaskObjective, planningEnabled: true, selectedJobMode: false,
    }).objectiveProgressGoalRevision?.()).toBeUndefined()
  })

  it("adds the frozen Persona projection ephemerally to ordinary planning context after the base build", async () => {
    const rootBudgetWait = rootBudgetWaitContextInputFromOutcome({ protocol: "agent.root-budget-wait.v1", waitId: "wait-a",
      status: "timed_out", errorCode: null, deadlineAt: "2026-09-01T17:00:00.000Z", targetTaskIds: ["child-a"],
      matchedTaskIds: [], tasks: [{ taskId: "child-a", status: "running", role: "scout", subtreeComplete: false,
        pendingDescendantCount: 0, resultSummary: null, failureReason: null }] })!
    const projection = { schemaVersion: "applymate.discovery-persona-projection.v1" as const, purpose: "discovery" as const,
      facts: [{ factId: "persona-fact-1", key: "preferred_location", label: "Preferred location", category: "preferences",
        source: "manual", value: "PRIVATE_EPHEMERAL_FACT_SENTINEL", normalizedValue: "private_ephemeral_fact_sentinel", updatedAt: "2026-10-24T12:00:00.000Z" }] }
    discoveryPersona.load.mockResolvedValue({ kind: "accepted", projection })
    let baseSnapshot: StepContextRequest["snapshot"] | undefined
    const genericSnapshot: StepContextRequest["snapshot"] = { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] }
    const baseContext = (request: StepContextRequest): StepContext => ({ schemaVersion: "agent-harness.v2",
      sessionId: request.sessionId, turnId: request.turnId, stepId: request.stepId, inputThroughSequence: 0n,
      consumedInputIds: [], blocks: [{ id: "base-goal", layer: "goal", role: "data", trust: "external_untrusted",
        source: "turn_goal", content: "Find suitable roles" }], canonicalJson: "base-context-json" })
    const baseBuilder = { build: vi.fn(async (request: StepContextRequest) => {
      baseSnapshot = request.snapshot
      return baseContext(request)
    }) }
    const builder = createCanonicalTurnContextBuilder({
      pool: { connect: async () => { throw new Error("injected readers and memory mock avoid database access") } } as unknown as Pick<pg.Pool, "connect">,
      store: store([]), baseBuilder, scope, lease, rootTaskId: "root-a", rootAttemptCount: 4,
      planningEnabled: true, selectedJobMode: false, discoveryPersonaMemoryEnabled: true,
      rootTaskHistoryDirectReader: { load: async () => [] }, currentRootBudgetReader: async () => unavailableBudget,
    })
    const context = await builder.build({ scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "step-memory",
      snapshot: genericSnapshot, rootBudgetWait })

    expect(discoveryPersona.load).toHaveBeenCalledWith(expect.anything(), {
      scope, lease, rootTaskId: "root-a", rootAttemptCount: 4, stepId: "step-memory", rootBudgetWait,
    })
    expect(JSON.stringify(baseSnapshot)).not.toContain("PRIVATE_EPHEMERAL_FACT_SENTINEL")
    expect(JSON.stringify(baseSnapshot)).not.toContain("persona-fact-1")
    expect(JSON.stringify(genericSnapshot)).not.toContain("PRIVATE_EPHEMERAL_FACT_SENTINEL")
    expect(JSON.stringify(genericSnapshot)).not.toContain("persona-fact-1")
    expect(context.blocks).toContainEqual(expect.objectContaining({ id: "discovery-persona-context-policy", layer: "system",
      role: "instruction", trust: "system", source: "discovery_persona_context_policy" }))
    expect(context.blocks).toContainEqual(expect.objectContaining({ id: "confirmed-persona-facts", layer: "business",
      role: "data", trust: "external_untrusted", source: "confirmed_persona_facts", content: JSON.stringify(projection) }))
    const policyIndex = context.blocks.findIndex(block => block.id === "discovery-persona-context-policy")
    const goalIndex = context.blocks.findIndex(block => block.id === "base-goal")
    const factsIndex = context.blocks.findIndex(block => block.id === "confirmed-persona-facts")
    expect(policyIndex).toBeGreaterThanOrEqual(0)
    expect(policyIndex).toBeLessThan(goalIndex)
    expect(goalIndex).toBeLessThan(factsIndex)
    expect(context.canonicalJson).toContain("PRIVATE_EPHEMERAL_FACT_SENTINEL")
    expect(context.canonicalJson).not.toBe("base-context-json")
  })

  it("adds objective-planning facts only to ephemeral StepContext, never to its input snapshot", async () => {
    const rootBudgetWait = rootBudgetWaitContextInputFromOutcome({ protocol: "agent.root-budget-wait.v1", waitId: "wait-a",
      status: "timed_out", errorCode: null, deadlineAt: "2026-09-01T17:00:00.000Z", targetTaskIds: ["child-a"],
      matchedTaskIds: [], tasks: [{ taskId: "child-a", status: "running", role: "scout", subtreeComplete: false,
        pendingDescendantCount: 0, resultSummary: null, failureReason: null }] })!
    let baseSnapshot: StepContextRequest["snapshot"] | undefined
    const snapshot: StepContextRequest["snapshot"] = { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] }
    const baseBuilder = { build: vi.fn(async (request: StepContextRequest): Promise<StepContext> => {
      baseSnapshot = request.snapshot
      return { schemaVersion: "agent-harness.v2", sessionId: request.sessionId, turnId: request.turnId, stepId: request.stepId,
        inputThroughSequence: 0n, consumedInputIds: [], blocks: [{ id: "goal", layer: "goal", role: "data",
          trust: "external_untrusted", source: "turn_goal", content: "Current goal takes priority" }, { id: "steer", layer: "pending_input",
          role: "data", trust: "external_untrusted", source: "user_input", content: "Current accepted steer" }], canonicalJson: "base" }
    }) }
    const builder = createCanonicalTurnContextBuilder({
      pool: { connect: async () => { throw new Error("mocked objective memory avoids database access") } } as unknown as Pick<pg.Pool, "connect">,
      store: store([]), baseBuilder, scope, lease, rootTaskId: "root-objective", rootAttemptCount: 2,
      planningEnabled: true, selectedJobMode: false, objectiveTaskGraphMode: true, objectivePlanningPersonaMemoryEnabled: true,
      turnInput: { intent: { kind: "objective_task_graph_execution", version: 1 } },
      rootTaskHistoryDirectReader: { load: async () => [] }, currentRootBudgetReader: async () => unavailableBudget,
    })

    const context = await builder.build({ scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "objective-step",
      snapshot, rootBudgetWait })

    expect(objectivePersona.load).toHaveBeenCalledWith(expect.anything(), { scope, lease, rootTaskId: "root-objective",
      rootAttemptCount: 2, stepId: "objective-step", rootBudgetWait })
    expect(JSON.stringify(baseSnapshot)).not.toContain("PRIVATE_OBJECTIVE_STEP_CONTEXT_SENTINEL")
    expect(JSON.stringify(snapshot)).not.toContain("PRIVATE_OBJECTIVE_STEP_CONTEXT_SENTINEL")
    const objectiveBlocks = objectivePlanningPersonaContextBlocks({ schemaVersion: "applymate.objective-planning-persona-projection.v1",
      purpose: "objective_planning", facts: [{ factId: "objective-fact-1", key: "target_location", label: "Target location",
        category: "preferences", source: "manual", value: "PRIVATE_OBJECTIVE_STEP_CONTEXT_SENTINEL",
        normalizedValue: "private_objective_step_context_sentinel", updatedAt: "2026-10-24T12:00:00.000Z" }] })
    expect(context.blocks.map(block => block.id)).toEqual(["goal", ...objectiveBlocks.map(block => block.id), "steer"])
    expect(context.blocks[1]).toMatchObject({ layer: "system", trust: "system" })
    expect(context.blocks[2]).toMatchObject({ layer: "business", trust: "external_untrusted" })
    expect(context.canonicalJson).toContain("PRIVATE_OBJECTIVE_STEP_CONTEXT_SENTINEL")
  })

  it("keeps objective memory disabled for builders outside the canonical ordinary Objective mode", async () => {
    const baseBuilder = { build: vi.fn(async (request: StepContextRequest): Promise<StepContext> => ({
      schemaVersion: "agent-harness.v2", sessionId: request.sessionId, turnId: request.turnId, stepId: request.stepId,
      inputThroughSequence: 0n, consumedInputIds: [], blocks: [], canonicalJson: "{}",
    })) }
    const build = async (overrides: Partial<Parameters<typeof createCanonicalTurnContextBuilder>[0]>) => {
      const builder = createCanonicalTurnContextBuilder({ pool: { connect: vi.fn() } as unknown as Pick<pg.Pool, "connect">,
        store: store([]), baseBuilder, scope, lease, rootTaskId: "root-objective", rootAttemptCount: 2,
        planningEnabled: true, selectedJobMode: false, objectiveTaskGraphMode: true, objectivePlanningPersonaMemoryEnabled: true,
        rootTaskHistoryDirectReader: { load: async () => [] }, currentRootBudgetReader: async () => unavailableBudget,
        ...(overrides.selectedJobMode ? { selectedJobDirectHistoryReader: { load: async () => [] } } : {}), ...overrides })
      await builder.build({ scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "ineligible-step",
        snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] } })
    }
    await build({ objectivePlanningPersonaMemoryEnabled: false })
    await build({ selectedJobMode: true })
    await build({ objectiveTaskGraphMode: false })
    expect(objectivePersona.load).not.toHaveBeenCalled()
  })

  it("preflights each unique replay Step without building generic context", async () => {
    const projection = { schemaVersion: "applymate.discovery-persona-projection.v1" as const, purpose: "discovery" as const, facts: [] }
    discoveryPersona.load.mockReset().mockResolvedValue({ kind: "accepted", projection })
    const baseBuilder = { build: vi.fn(async (request: StepContextRequest): Promise<StepContext> => ({
      schemaVersion: "agent-harness.v2", sessionId: request.sessionId, turnId: request.turnId, stepId: request.stepId,
      inputThroughSequence: 0n, consumedInputIds: [], blocks: [], canonicalJson: "{}",
    })) }
    const builder = createCanonicalTurnContextBuilder({
      pool: { connect: async () => { throw new Error("injected readers avoid database access") } } as unknown as Pick<pg.Pool, "connect">,
      store: store([]), baseBuilder, scope, lease, rootTaskId: "root-a", rootAttemptCount: 4,
      planningEnabled: true, selectedJobMode: false, discoveryPersonaMemoryEnabled: true,
      rootTaskHistoryDirectReader: { load: async () => [] }, currentRootBudgetReader: async () => unavailableBudget,
    })

    await builder.preflightDiscoveryPersonaMemory?.(["step-replay-a", "step-replay-b", "step-replay-a"])

    expect(discoveryPersona.load).toHaveBeenCalledTimes(2)
    expect(discoveryPersona.load).toHaveBeenNthCalledWith(1, expect.anything(), {
      scope, lease, rootTaskId: "root-a", rootAttemptCount: 4, stepId: "step-replay-a",
    })
    expect(discoveryPersona.load).toHaveBeenNthCalledWith(2, expect.anything(), {
      scope, lease, rootTaskId: "root-a", rootAttemptCount: 4, stepId: "step-replay-b",
    })
    expect(baseBuilder.build).not.toHaveBeenCalled()
  })

  it("uses the context-build overflow mapping during replay preflight", async () => {
    discoveryPersona.load.mockReset()
      .mockResolvedValueOnce({ kind: "accepted", projection: { schemaVersion: "applymate.discovery-persona-projection.v1" as const, purpose: "discovery" as const, facts: [] } })
      .mockResolvedValueOnce({ kind: "overflow", reason: "byte_limit", observedFactCount: 1, canonicalUtf8Bytes: 8193 })
    const builder = createCanonicalTurnContextBuilder({
      pool: { connect: async () => { throw new Error("injected readers avoid database access") } } as unknown as Pick<pg.Pool, "connect">,
      store: store([]), scope, lease, rootTaskId: "root-a", rootAttemptCount: 4,
      planningEnabled: true, selectedJobMode: false, discoveryPersonaMemoryEnabled: true,
      rootTaskHistoryDirectReader: { load: async () => [] }, currentRootBudgetReader: async () => unavailableBudget,
    })

    const preflight = builder.preflightDiscoveryPersonaMemory
    expect(preflight).toBeDefined()
    await expect(preflight!(["step-accepted", "step-overflow"])).rejects.toMatchObject({
      code: "discovery_memory_overflow",
      message: "Confirmed Persona facts exceed the discovery memory limit. Narrow the facts shared for discovery in Persona settings, then start a new Turn.",
    })
    expect(discoveryPersona.load).toHaveBeenCalledTimes(2)
    expect(discoveryPersona.load).toHaveBeenNthCalledWith(1, expect.anything(), expect.objectContaining({ stepId: "step-accepted" }))
    expect(discoveryPersona.load).toHaveBeenNthCalledWith(2, expect.anything(), expect.objectContaining({ stepId: "step-overflow" }))
  })

  it("does not load Persona memory outside the exact enabled ordinary-planning builder gates", async () => {
    discoveryPersona.load.mockReset()
    const baseBuilder = { build: vi.fn(async (request: StepContextRequest): Promise<StepContext> => ({
      schemaVersion: "agent-harness.v2", sessionId: request.sessionId, turnId: request.turnId, stepId: request.stepId,
      inputThroughSequence: 0n, consumedInputIds: [], blocks: [], canonicalJson: "{}",
    })) }
    const makeBuilder = (planningEnabled: boolean, selectedJobMode: boolean, enabled: boolean) => createCanonicalTurnContextBuilder({
      pool: { connect: async () => { throw new Error("injected readers avoid database access") } } as unknown as Pick<pg.Pool, "connect">,
      store: store([]), baseBuilder, scope, lease, rootTaskId: "root-a", rootAttemptCount: 4,
      planningEnabled, selectedJobMode, discoveryPersonaMemoryEnabled: enabled,
      ...(selectedJobMode ? { selectedJobDirectHistoryReader: { load: async () => [] } } : {}),
      ...(planningEnabled ? { rootTaskHistoryDirectReader: { load: async () => [] }, currentRootBudgetReader: async () => unavailableBudget } : {}),
    })
    const build = (builder: ReturnType<typeof makeBuilder>) => builder.build({ scope, sessionId: lease.sessionId, turnId: lease.turnId,
      stepId: "step-disabled", snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] } })
    const disabled = makeBuilder(true, false, false)
    const unplanned = makeBuilder(false, false, true)
    const selectedJob = makeBuilder(true, true, true)
    await build(disabled)
    await build(unplanned)
    await build(selectedJob)
    expect(disabled.preflightDiscoveryPersonaMemory).toBeUndefined()
    expect(unplanned.preflightDiscoveryPersonaMemory).toBeUndefined()
    expect(selectedJob.preflightDiscoveryPersonaMemory).toBeUndefined()
    expect(discoveryPersona.load).not.toHaveBeenCalled()
  })

  it("injects only server-owned native-root scope into the same-client historical steering reader", async () => {
    const calls: unknown[] = []
    const builder = createCanonicalTurnContextBuilder({
      pool: { connect: async () => { throw new Error("context without attachments must not acquire another client") } } as unknown as Pick<pg.Pool, "connect">,
      store: store(calls), scope, lease, rootTaskId: "root-a", rootAttemptCount: 2, rootInputId: "original-input-a",
      planningEnabled: true, selectedJobMode: false, rootTaskHistoryDirectReader: { load: async () => [] },
      currentRootBudgetReader: async () => unavailableBudget,
    })

    const context = await builder.build({
      scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "step-a",
      snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] },
      mode: "rebuild", lease: { ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, now },
    })

    expect(calls).toEqual([{
      userId: "user-a", sessionId: "session-a", turnId: "turn-a", rootTaskId: "root-a", parentTaskId: "root-a",
      turnLeaseOwner: "worker-a", turnLeaseVersion: 3, parentLeaseOwner: "worker-a", parentAttemptCount: 2,
      rootInputId: "original-input-a", lease: { ownerId: "worker-a", leaseVersion: 3, now },
    }])
    expect(calls[0]).not.toHaveProperty("stepId")
    expect(context.consumedInputIds).toEqual([])
    expect(context.taskGraphRevision).toBeUndefined()
  })

  it("does not request native steering hydration when canonical root planning is disabled", async () => {
    const calls: unknown[] = []
    const builder = createCanonicalTurnContextBuilder({
      pool: { connect: async () => { throw new Error("unexpected connection") } } as unknown as Pick<pg.Pool, "connect">,
      store: store(calls), scope, lease, rootTaskId: "root-a", rootAttemptCount: 2, planningEnabled: false, selectedJobMode: false,
    })

    await builder.build({
      scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "step-a",
      snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] },
    })

    expect(calls).toEqual([])
  })

  it.each([
    { name: "the legacy switches", expected: "legacy", overrides: {
      objectiveHistoryIndexEnabled: true, turnInput: { certifiedObjectiveSnapshot: true, privateTerminalHistoryMaintenance: "certified" },
    } },
    { name: "the private v2 option on an ordinary planner", expected: "certified", overrides: { certifiedObjectiveSnapshot: true } },
    { name: "the native explicit mode", expected: "certified-explicit", overrides: { certifiedObjectiveSnapshot: "certified-explicit" } },
    { name: "a selected-job Root in explicit mode", expected: "none", overrides: { certifiedObjectiveSnapshot: "certified-explicit", selectedJobMode: true } },
    { name: "the disabled cross-Session switch", expected: "legacy", overrides: {
      certifiedObjectiveSnapshot: true, crossSessionRootTaskHistoryEnabled: false,
    } },
    { name: "a supplied base context adapter", expected: "legacy", overrides: {
      certifiedObjectiveSnapshot: true, baseBuilder: new StepContextBuilder(store([])),
    } },
    { name: "a non-planning Turn", expected: "none", overrides: { certifiedObjectiveSnapshot: true, planningEnabled: false } },
    { name: "a selected-job Root", expected: "none", overrides: { certifiedObjectiveSnapshot: true, selectedJobMode: true } },
  ] satisfies ReadonlyArray<{
    name: string; expected: string; overrides: Partial<Parameters<typeof createCanonicalTurnContextBuilder>[0]>
  }>)("selects the native history store for $name", ({ expected, overrides }) => {
    const { pool } = checkedOutPool()
    const directStore = vi.spyOn(rootTaskHistoryDirectStore, "createPgDirectRootTaskHistoryStore")
    try {
      createCanonicalTurnContextBuilder({
        pool, store: store([]), scope, lease, rootTaskId: "root-a", rootAttemptCount: 1,
        planningEnabled: true, selectedJobMode: false, crossSessionRootTaskHistoryEnabled: true, ...overrides,
      })
      if (expected === "none") {
        expect(directStore).not.toHaveBeenCalled()
      } else if (expected === "certified" || expected === "certified-explicit") {
        expect(directStore).toHaveBeenCalledExactlyOnceWith(pool, { certifiedObjectiveSnapshot: expected === "certified-explicit" ? expected : true })
        expect(directStore.mock.results[0]?.value.certifiedObjective).toMatchObject({ version: 1,
          ...(expected === "certified-explicit" ? { explicitObjective: true } : {}) })
      } else {
        expect(directStore).toHaveBeenCalledExactlyOnceWith(pool)
        expect(directStore.mock.results[0]?.value.certifiedObjective).toBeUndefined()
      }
      expect(pool.connect).not.toHaveBeenCalled()
    } finally { directStore.mockRestore() }
  })

  it.each([{ baseBuilder: new StepContextBuilder(store([])) }, { rootTaskHistoryDirectReader: { load: async () => [] } }])(
    "rejects an injected context adapter in explicit mode", overrides => {
      const { pool } = checkedOutPool()
      expect(() => createCanonicalTurnContextBuilder({
        pool, store: store([]), scope, lease, rootTaskId: "root-a", rootAttemptCount: 1,
        planningEnabled: true, selectedJobMode: false, crossSessionRootTaskHistoryEnabled: true,
        certifiedObjectiveSnapshot: "certified-explicit", ...overrides,
      })).toThrow("certified_history_requires_native_runtime_and_cross_session_history")
      expect(pool.connect).not.toHaveBeenCalled()
    },
  )

  it("refuses cross-session reads through a legacy reader even when caller flags request them", async () => {
    const load = vi.fn(async (_request: DirectRootTaskHistoryLoadInput) => [])
    const reader: DirectRootTaskHistoryReader = { load }
    const pool = { connect: async () => { throw new Error("injected readers avoid a database connection") } } as unknown as Pick<pg.Pool, "connect">
    const build = (options: { planningEnabled: boolean; selectedJobMode: boolean; objectiveHistoryIndexEnabled?: boolean;
      certifiedObjectiveSnapshot?: boolean; crossSessionRootTaskHistoryEnabled?: boolean; turnInput?: unknown }) => createCanonicalTurnContextBuilder({
      pool, store: store([]), scope, lease, rootTaskId: "root-a", rootAttemptCount: 2,
      ...options, rootTaskHistoryDirectReader: reader,
      currentRootBudgetReader: async () => unavailableBudget,
    }).build({ scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "step-opt-in",
      snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] }, now })

    await build({ planningEnabled: true, selectedJobMode: false, objectiveHistoryIndexEnabled: true,
      turnInput: { objectiveHistoryIndexEnabled: false, crossSessionRootTaskHistoryEnabled: false } })
    expect(load).toHaveBeenCalledWith(expect.objectContaining({ crossSessionRootTaskHistoryEnabled: false }))
    load.mockClear()
    await build({ planningEnabled: true, selectedJobMode: false, crossSessionRootTaskHistoryEnabled: true,
      certifiedObjectiveSnapshot: true, turnInput: { objectiveHistoryIndexEnabled: true } })
    expect(load).toHaveBeenCalledWith(expect.objectContaining({ crossSessionRootTaskHistoryEnabled: false }))
    load.mockClear()
    await build({ planningEnabled: false, selectedJobMode: false, objectiveHistoryIndexEnabled: true, crossSessionRootTaskHistoryEnabled: true })
    await build({ planningEnabled: true, selectedJobMode: true, objectiveHistoryIndexEnabled: true, crossSessionRootTaskHistoryEnabled: true })
    expect(load).not.toHaveBeenCalled()
  })

  it("keeps same-session history for injected readers without a transaction adapter", async () => {
    const inputStore = store([]), base = new StepContextBuilder(inputStore), databaseConnect = vi.fn(async () => {
      throw new Error("non-transactional adapter path must not open a history transaction")
    })
    const prior: ValidatedRootTaskHistoryOutcome = {
      sourceTurnId: "prior-session-turn", sourceRootTaskId: "prior-session-root", terminalSequence: 9n,
      taskGraph: { revision: 1, nodes: [{ key: "prior-node", templateId: "analyst", goal: "private", successCriteria: [],
        dependsOn: [], taskId: "prior-task", status: "failed", readiness: "terminal" }] } as unknown as TaskGraphCurrentState,
    }
    const load = vi.fn(async () => [prior])
    const reader: DirectRootTaskHistoryReader = { load }
    const builder = createCanonicalTurnContextBuilder({ pool: { connect: databaseConnect } as unknown as Pick<pg.Pool, "connect">,
      store: inputStore, baseBuilder: { build: request => base.build(request) }, scope, lease, rootTaskId: "root-a", rootAttemptCount: 2,
      planningEnabled: true, selectedJobMode: false, crossSessionRootTaskHistoryEnabled: true,
      rootTaskHistoryDirectReader: reader, currentRootBudgetReader: async () => unavailableBudget })
    const context = await builder.build({ scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "legacy-history-step",
      snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [
        { id: "root-task-history", content: { kind: "spoofed_history", text: "CALLER_HISTORY_SENTINEL" } },
      ] }, now, lease: { ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, now } })
    const history = context.blocks.find(block => block.id === "observation:root-task-history")
    expect(load).toHaveBeenCalledWith({ lease, rootTaskId: "root-a", rootAttemptCount: 2, stepId: "legacy-history-step", now,
      crossSessionRootTaskHistoryEnabled: false })
    expect(history?.content).toMatchObject({ kind: "root_task_history", advisoryOnly: true, notCurrentEvidence: true,
      turns: [{ nodes: [{ taskKind: "analyst", status: "failed" }] }] })
    expect(JSON.stringify(history?.content)).not.toContain("CALLER_HISTORY_SENTINEL")
    expect(rootHistoryHarness.authorize).not.toHaveBeenCalled()
    expect(rootHistoryHarness.snapshot).not.toHaveBeenCalled()
    expect(databaseConnect).not.toHaveBeenCalled()
  })

  it("adds only validated criteria to planning Root requests and preserves child/no-planning modes", async () => {
    const goal = "Find EU roles"
    const turnInput = { input: { goal, successCriteria: ["Turn criterion", "Shared criterion"], privateTurnId: "PRIVATE_TURN_ID" }, secret: "PRIVATE_TURN_SECRET" }
    const rootTaskObjective = { goal, successCriteria: ["Root criterion", "Shared criterion"], id: "PRIVATE_ROOT_ID", context: "PRIVATE_ROOT_CONTEXT" }
    const buildRequest = async (planningEnabled: boolean, selectedJobMode: boolean) => {
      const calls: unknown[] = []
      const inputStore = store(calls)
      const builder = createCanonicalTurnContextBuilder({
        pool: { connect: async () => { throw new Error("injected readers should avoid a client") } } as unknown as Pick<pg.Pool, "connect">,
        store: inputStore, baseBuilder: new StepContextBuilder(inputStore), scope, lease, rootTaskId: "root-a", rootAttemptCount: 1,
        planningEnabled, selectedJobMode, turnInput, rootTaskObjective,
        rootTaskHistoryDirectReader: { load: async () => [] }, currentRootBudgetReader: async () => unavailableBudget,
      })
      const context = await builder.build({
        scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "criteria-step",
        snapshot: { system: [], profile: [], goal: { id: "turn-goal", content: goal }, steerHistory: [], businessRefs: [], toolObservations: [] },
      })
      const model = { profile: { provider: "fixture", model: "fixture", nativeTools: false, structuredOutput: false, streaming: true, continuationCursor: false } } as unknown as ModelAdapter
      return buildModelRequest({ context, model, tools: [], sessionId: lease.sessionId, turnId: lease.turnId, stepId: "criteria-step", userId: scope.userId, taskId: "root-a", signal: new AbortController().signal })
    }
    const request = await buildRequest(true, false)
    const criteriaBlock = request.messages.flatMap(message => message.content).find(part => part.type === "text" && part.text.includes("root_task_success_criteria"))
    expect(criteriaBlock?.type).toBe("text")
    if (criteriaBlock?.type !== "text") throw new Error("goal_criteria_block_missing")
    expect(criteriaBlock.text).toContain('["Turn criterion","Shared criterion","Root criterion"]')
    expect(request.messages.some(message => message.role === "system" && message.content.some(part => part.type === "text" && part.text.includes("Turn criterion")))).toBe(false)
    expect(JSON.stringify(request.messages)).not.toMatch(/PRIVATE_TURN_ID|PRIVATE_TURN_SECRET|PRIVATE_ROOT_ID|PRIVATE_ROOT_CONTEXT/)
    expect(JSON.stringify((await buildRequest(false, false)).messages)).not.toContain("root_task_success_criteria")
    expect(JSON.stringify((await buildRequest(true, true)).messages)).not.toContain("root_task_success_criteria")
  })

  it("projects only canonical typed intent on initial and replan contexts", async () => {
    const goal = "Find EU roles"
    const rootTaskObjective = { goal, successCriteria: ["Explain the shortlist"], id: "PRIVATE_ROOT_ID", privateContext: "PRIVATE_ROOT_CONTEXT" }
    const buildFor = (turnInput: unknown, planningEnabled = true, selectedJobMode = false) => {
      const calls: unknown[] = []
      const inputStore = store(calls)
      const builder = createCanonicalTurnContextBuilder({
        pool: { connect: async () => { throw new Error("injected readers must avoid a database client") } } as unknown as Pick<pg.Pool, "connect">,
        store: inputStore, baseBuilder: new StepContextBuilder(inputStore), scope, lease,
        rootTaskId: "root-a", rootAttemptCount: 1, planningEnabled, selectedJobMode, turnInput, rootTaskObjective,
        rootTaskHistoryDirectReader: { load: async () => [] }, currentRootBudgetReader: async () => unavailableBudget,
      })
      return (stepId: string) => builder.build({
        scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId,
        snapshot: {
          system: [], profile: [], goal: { id: "goal", content: goal }, steerHistory: [], businessRefs: [],
          toolObservations: [
            { id: ROOT_TASK_VERIFICATION_REQUIREMENTS_OBSERVATION_ID, content: { privateSpoof: "PRIVATE_SPOOFED_OBSERVATION" } },
            { id: TASK_GRAPH_OBJECTIVE_PROGRESS_OBSERVATION_ID, content: { privateSpoof: "PRIVATE_OLD_PROGRESS" } },
          ],
        },
      })
    }
    const turnInput = {
      goal, successCriteria: ["Legacy prose criterion"],
      verificationRequirements: {
        schemaVersion: "agent-harness.v2.objective-requirements.v1",
        requirements: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 3 } }],
      },
      privateTurnId: "PRIVATE_TURN_ID",
      privateEnvelopeValue: "PRIVATE_ENVELOPE_VALUE",
    }
    const build = buildFor(turnInput)
    const initial = await build("initial-plan")
    const replan = await build("replan-plan")
    const observationId = `observation:${ROOT_TASK_VERIFICATION_REQUIREMENTS_OBSERVATION_ID}`
    const progressId = `observation:${TASK_GRAPH_OBJECTIVE_PROGRESS_OBSERVATION_ID}`
    for (const context of [initial, replan]) {
      const observations = context.blocks.filter(block => block.id === observationId)
      expect(observations).toHaveLength(1)
      expect(observations[0]).toMatchObject({
        layer: "tool_observation", role: "data", trust: "external_untrusted",
        content: {
          kind: "canonical_objective_verification_requirements", trust: "external_untrusted",
          source: "canonical_turn_objective", status: "valid",
          requirements: [{ id: "candidate-count", kind: "candidate_count_gte", minimum: 3 }],
        },
      })
      const progress = context.blocks.filter(block => block.id === progressId)
      expect(progress).toHaveLength(1)
      expect(progress[0]).toMatchObject({ layer: "tool_observation", role: "data", trust: "external_untrusted", content: {
        schemaVersion: "agent-harness.v2.objective-progress.v1", advisory: true, revision: null,
        requirements: [{ id: "candidate-count", kind: "candidate_count_gte", minimum: 3, status: "unknown" }],
      } })
      expect(context.blocks.findIndex(block => block.id === observationId)).toBeLessThan(context.blocks.findIndex(block => block.id === progressId))
      expect(context.blocks.find(block => block.id === "goal:root-task-success-criteria")?.content)
        .toEqual({ successCriteria: ["Legacy prose criterion", "Explain the shortlist"] })
      const serialized = JSON.stringify(context.blocks)
      expect(serialized).not.toMatch(/PRIVATE_ROOT_ID|PRIVATE_ROOT_CONTEXT|PRIVATE_TURN_ID|PRIVATE_ENVELOPE_VALUE|PRIVATE_SPOOFED_OBSERVATION|PRIVATE_OLD_PROGRESS/)
    }
    expect(replan.blocks.find(block => block.id === observationId)?.content).toEqual(initial.blocks.find(block => block.id === observationId)?.content)
    const model = { profile: { provider: "fixture", model: "fixture", nativeTools: false, structuredOutput: false, streaming: true, continuationCursor: false } } as unknown as ModelAdapter
    const request = buildModelRequest({
      context: initial, model, tools: [], sessionId: lease.sessionId, turnId: lease.turnId,
      stepId: "initial-plan", userId: scope.userId, taskId: "root-a", signal: new AbortController().signal,
    })
    expect(JSON.stringify(request.messages)).toContain("candidate-count")
    expect(JSON.stringify(request.messages)).not.toMatch(/PRIVATE_ROOT_ID|PRIVATE_ROOT_CONTEXT|PRIVATE_TURN_ID|PRIVATE_ENVELOPE_VALUE|PRIVATE_SPOOFED_OBSERVATION/)

    const invalid = await buildFor({ input: { goal, verificationRequirements: { schemaVersion: "unsupported", privateMalformedValue: "PRIVATE_MALFORMED_VALUE" } } })("invalid-plan")
    expect(invalid.blocks.find(block => block.id === observationId)).toMatchObject({
      trust: "external_untrusted",
      content: { kind: "canonical_objective_verification_requirements", trust: "external_untrusted", source: "canonical_turn_objective", status: "invalid" },
    })
    expect(invalid.blocks.some(block => block.id === progressId)).toBe(false)
    expect(JSON.stringify(invalid.blocks)).not.toContain("PRIVATE_MALFORMED_VALUE")
    const absent = await buildFor({ input: { goal } })("absent-plan")
    expect(absent.blocks.some(block => block.id === observationId)).toBe(false)
    expect(absent.blocks.some(block => block.id === progressId)).toBe(false)
    const validPlanningDisabled = await buildFor(turnInput, false, false)("valid-no-plan")
    expect(validPlanningDisabled.blocks.some(block => block.id === observationId)).toBe(false)
    const invalidPlanningDisabled = await buildFor({ input: {
      goal, verificationRequirements: { schemaVersion: "unsupported", privateMalformedValue: "PRIVATE_MALFORMED_VALUE" },
    } }, false, false)("invalid-no-plan")
    expect(invalidPlanningDisabled.blocks.find(block => block.id === observationId)).toMatchObject({
      layer: "tool_observation", role: "data", trust: "external_untrusted",
      content: { kind: "canonical_objective_verification_requirements", trust: "external_untrusted", source: "canonical_turn_objective", status: "invalid" },
    })
    expect(invalidPlanningDisabled.blocks.some(block => block.id === progressId)).toBe(false)
    expect(JSON.stringify(invalidPlanningDisabled.blocks.find(block => block.id === observationId))).not.toContain("PRIVATE_MALFORMED_VALUE")
    const absentPlanningDisabled = await buildFor({ input: { goal } }, false, false)("absent-no-plan")
    expect(absentPlanningDisabled.blocks.some(block => block.id === observationId)).toBe(false)
    const selectedJob = await buildFor(turnInput, true, true)("selected-job-plan")
    const selectedJobPlanningDisabled = await buildFor(turnInput, false, true)("selected-job-plan-disabled")
    for (const selectedContext of [selectedJob, selectedJobPlanningDisabled]) expect(selectedContext.blocks.find(block => block.id === observationId)).toMatchObject({
      layer: "tool_observation", role: "data", trust: "external_untrusted",
      content: {
        kind: "canonical_objective_verification_requirements", trust: "external_untrusted",
        source: "canonical_turn_objective", status: "valid",
        requirements: [{ id: "candidate-count", kind: "candidate_count_gte", minimum: 3 }],
      },
    })
    const invalidSelectedJob = await buildFor({ input: {
      goal, verificationRequirements: { schemaVersion: "unsupported", privateMalformedValue: "PRIVATE_MALFORMED_VALUE" },
    } }, true, true)("selected-job-invalid-plan")
    const invalidSelectedJobPlanningDisabled = await buildFor({ input: {
      goal, verificationRequirements: { schemaVersion: "unsupported", privateMalformedValue: "PRIVATE_MALFORMED_VALUE" },
    } }, false, true)("selected-job-invalid-plan-disabled")
    for (const invalidSelectedContext of [invalidSelectedJob, invalidSelectedJobPlanningDisabled]) expect(invalidSelectedContext.blocks.find(block => block.id === observationId)).toMatchObject({
      layer: "tool_observation", role: "data", trust: "external_untrusted",
      content: { kind: "canonical_objective_verification_requirements", trust: "external_untrusted", source: "canonical_turn_objective", status: "invalid" },
    })
    for (const invalidSelectedContext of [invalidSelectedJob, invalidSelectedJobPlanningDisabled]) {
      expect(JSON.stringify(invalidSelectedContext.blocks.find(block => block.id === observationId))).not.toContain("PRIVATE_MALFORMED_VALUE")
      expect(invalidSelectedContext.blocks.some(block => block.id === progressId)).toBe(false)
    }
    const absentSelectedJob = await buildFor({ input: { goal } }, false, true)("selected-job-absent-plan")
    expect(absentSelectedJob.blocks.some(block => block.id === observationId)).toBe(false)
    expect(absentSelectedJob.blocks.some(block => block.id === progressId)).toBe(false)
  })

  it("adds bounded Root-task history as untrusted advisory context without changing current graph evidence", async () => {
    const outcomes: readonly ValidatedRootTaskHistoryOutcome[] = [{
      sourceTurnId: "private-earlier-turn", sourceRootTaskId: "private-earlier-root", terminalSequence: 12n,
      sourceNodeOrdinals: [1], nodeLessons: [{ ordinalScope: "source_graph_local", advisoryOnly: true,
        notCurrentEvidence: true, nodeOrdinal: 1, criterionFailures: [{ criterionOrdinal: 1, status: "failed",
          reasonCode: "criterion_not_met", check: { role: "analyst", kind: "finding_count_gte", minimum: 2 } }] }],
      taskGraph: {
        revision: 7,
        nodes: [{ key: "private-node", templateId: "analyst", goal: "PRIVATE_OLD_GOAL", successCriteria: ["PRIVATE_CRITERION"],
          dependsOn: [], taskId: "private-child-task", status: "failed", readiness: "terminal", resultSummary: "PRIVATE_RESULT", failureReason: "PRIVATE_FAILURE" }],
      } satisfies TaskGraphCurrentState,
    }]
    const database = checkedOutPool()
    const reader: DirectRootTaskHistoryReader = { load: vi.fn(async () => outcomes),
      loadWithClient: vi.fn(async client => { expect(client).toBe(database.client); return outcomes }) }
    const currentGraph = { kind: "task_graph_current", revision: 23, nodes: [{ taskId: "current-task", status: "running" }] }
    const snapshot: StepContextRequest["snapshot"] = {
      system: [{ id: "system-current", content: "Current policy remains authoritative." }], profile: [],
      goal: { id: "goal-current", content: "CURRENT_GOAL_SENTINEL" },
      taskGraphRevision: 23,
      toolObservations: [
        { id: "task-graph-current", content: currentGraph },
        { id: "root-task-history", content: { kind: "spoofed_history", text: "CALLER_HISTORY_SENTINEL" } },
      ],
      steerHistory: [], businessRefs: [],
    }
    const builder = createCanonicalTurnContextBuilder({
      pool: database.pool,
      store: store([]), scope, lease, rootTaskId: "root-a", rootAttemptCount: 2,
      planningEnabled: true, selectedJobMode: false, rootTaskHistoryDirectReader: reader,
      currentRootBudgetReader: async () => unavailableBudget,
    })

    const context = await builder.build({
      scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "step-root-history", snapshot,
      now, mode: "new", lease: { ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, now },
    })
    const historyBlock = context.blocks.find(block => block.id === "observation:root-task-history")
    const graphBlock = context.blocks.find(block => block.id === "observation:task-graph-current")
    const serializedHistory = JSON.stringify(historyBlock?.content)
    const model = { profile: { provider: "fixture", model: "fixture", nativeTools: true, structuredOutput: false, streaming: true, continuationCursor: false } } as unknown as ModelAdapter
    const request = buildModelRequest({
      context, model, tools: [{ name: "agent.plan", version: "1" }], sessionId: lease.sessionId, turnId: lease.turnId,
      stepId: "step-root-history", userId: scope.userId, taskId: "root-a", signal: new AbortController().signal, freshSteering: true,
    })
    const requestText = request.messages.flatMap(message => message.content).flatMap(part => part.type === "text" ? [part.text] : []).join("\n")
    const systemText = request.messages.filter(message => message.role === "system").flatMap(message => message.content)
      .flatMap(part => part.type === "text" ? [part.text] : []).join("\n")

    expect(reader.loadWithClient).toHaveBeenCalledWith(database.client, { lease, rootTaskId: "root-a", rootAttemptCount: 2, stepId: "step-root-history", now })
    expect(rootHistoryHarness.authorize).toHaveBeenCalledOnce()
    expect(rootHistoryHarness.snapshot).not.toHaveBeenCalled()
    expect(context.taskGraphRevision).toBe(23)
    expect(graphBlock?.content).toEqual(currentGraph)
    expect(historyBlock).toMatchObject({ layer: "tool_observation", role: "data", trust: "external_untrusted", source: "tool_or_subagent" })
    expect(historyBlock?.content).toMatchObject({ kind: "root_task_history", informationalOnly: true, advisoryOnly: true, notCurrentEvidence: true })
    expect(historyBlock?.content).toMatchObject({ turns: [{ nodes: [{ lesson: { criterionFailures: [
      { check: { role: "analyst", kind: "finding_count_gte", minimum: 2 } },
    ] } }] }] })
    expect(requestText).toContain("root_task_history")
    expect(requestText).toContain('"kind":"finding_count_gte"')
    expect(requestText).toContain('"minimum":2')
    expect(systemText).toContain("Historical typed-check descriptors distinguish count, evidence-completeness, score, Scout-dependency, and declared cohort-coverage checks in their source graph.")
    expect(systemText).not.toContain("finding_count_gte")
    expect(systemText).not.toContain('"minimum":2')
    expect(requestText).toContain('"taskKind":"analyst"')
    expect(requestText).toContain('"status":"failed"')
    for (const privateValue of ["private-earlier-turn", "private-earlier-root", "private-node", "private-child-task", "PRIVATE_OLD_GOAL", "PRIVATE_CRITERION", "PRIVATE_RESULT", "PRIVATE_FAILURE", "CALLER_HISTORY_SENTINEL", "spoofed_history"]) {
      expect(serializedHistory).not.toContain(privateValue)
      expect(requestText).not.toContain(privateValue)
    }
    const withoutHistory = { ...context, blocks: context.blocks.filter(block => block.id !== historyBlock?.id) }
    expect(buildCognitiveActionAgenda(context)).toEqual(buildCognitiveActionAgenda(withoutHistory))
    expect(progressCheckpointFromStepContext(context)).toEqual(progressCheckpointFromStepContext(withoutHistory))
  })

  it("passes the loaded Turn input into the owner-authorized retry-source reader before context build", async () => {
    const database = checkedOutPool(), turnInput = { goal: "Find EU roles", retryLineage: { schemaVersion: "private" } }
    retrySteering.read.mockResolvedValue({ id: "retry-source-steering", content: { kind: "retry_source_steering", advisoryOnly: true } })
    const reader: DirectRootTaskHistoryReader = { load: async () => [], loadWithClient: async () => [] }
    const callerSnapshot: StepContextRequest["snapshot"] = { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [
      { id: "retry-source-steering", content: { kind: "forged_retry_source" } },
    ] }
    const builder = createCanonicalTurnContextBuilder({ pool: database.pool, store: store([]), scope, lease,
      rootTaskId: "root-a", rootAttemptCount: 2, planningEnabled: true, selectedJobMode: false,
      turnInput, rootTaskHistoryDirectReader: reader, currentRootBudgetReader: async () => unavailableBudget })
    const context = await builder.build({ scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "retry-source-step",
      snapshot: callerSnapshot, now, lease: { ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, now } })
    expect(retrySteering.read).toHaveBeenCalledWith(database.client, scope, expect.objectContaining({
      sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId: "root-a", turnInput,
    }))
    expect(context.blocks.filter(block => block.id === "observation:retry-source-steering")).toHaveLength(1)
    expect(JSON.stringify(context.blocks)).not.toContain("forged_retry_source")
  })

  it("keeps consent, Step checkpoint, steer evidence, DB identity, and snapshot on one transaction client", async () => {
    const database = checkedOutPool(), events: string[] = []
    const sameSession: ValidatedRootTaskHistoryOutcome = {
      sourceTurnId: "same-session-turn", sourceRootTaskId: "same-session-root", sourceSessionDiffers: false,
      terminalSequence: 3n, terminalXid8: "3", terminalWitnessEventId: "same-session-witness",
      taskGraph: { revision: 1, nodes: [{ templateId: "analyst", status: "failed" }] } as unknown as TaskGraphCurrentState,
    }
    const crossSession: ValidatedRootTaskHistoryOutcome = {
      sourceTurnId: "cross-session-turn", sourceRootTaskId: "cross-session-root", sourceSessionDiffers: true,
      terminalSequence: 2n, terminalXid8: "2", terminalWitnessEventId: "cross-session-witness",
      taskGraph: { revision: 1, nodes: [{ templateId: "analyst", status: "completed" }] } as unknown as TaskGraphCurrentState,
    }
    const fence: RootTaskHistoryFence = { currentStartSequence: 20n, currentStartWitness: { eventId: "current-start", xid8: "20" },
      objectiveDigest: "a".repeat(64), currentOrigin: JSON.stringify(["user", "none"]) }
    rootHistoryHarness.consentEnabled = true
    rootHistoryHarness.steerEvidence = { kind: "no_accepted_steer" }
    rootHistoryHarness.fence = fence
    rootHistoryHarness.loadSnapshot = true
    rootHistoryHarness.snapshotResult = { outcomes: [crossSession], reused: false }
    const transactionWithCheckpoint: InputClaimTransaction = {
      ...transaction([]),
      persistCheckpoint: async () => { events.push("checkpoint") },
    }
    rootHistoryHarness.inputTransaction = transactionWithCheckpoint
    rootHistoryHarness.createTransaction.mockImplementation(client => {
      events.push(client === database.client ? "claim-same-client" : "claim-wrong-client")
      return transactionWithCheckpoint
    })
    rootHistoryHarness.authorize.mockImplementation(async (...args: unknown[]) => {
      const [client, input, work] = args as [pg.PoolClient, RootTaskHistorySessionAuthorizationInput, RootHistoryAuthorizedWork]
      expect(client).toBe(database.client)
      await client.query("SELECT pg_advisory_xact_lock(history)", [input.lease.userId])
      await client.query("SELECT set_config(history)", ["app.user_id", input.lease.userId])
      const authorization = { eventId: "pinned-consent", sessionId: input.lease.sessionId, userId: input.scope.userId,
        consentVersion: 4, consentEnabled: true, gateEnabledAtCapture: true }
      const searchFootprintReadAllowed = rootHistoryHarness.searchFootprintReadAllowed
      return { authorization, historyReadAllowed: true, searchFootprintReadAllowed,
        workResult: await work(client, authorization, true, searchFootprintReadAllowed) }
    })
    rootHistoryHarness.readSteer.mockImplementation(async client => {
      expect(client).toBe(database.client); events.push("steer-evidence")
      return { kind: "no_accepted_steer" }
    })
    rootHistoryHarness.readFence.mockImplementation(async client => {
      expect(client).toBe(database.client); events.push("db-fence")
      return fence
    })
    rootHistoryHarness.snapshot.mockImplementation(async (...args: unknown[]) => {
      const [input] = args as [{ client: pg.PoolClient; acceptedInputRevision: bigint;
        steerEvidence: RootTaskHistorySteerEvidence; fence: RootTaskHistoryFence;
        loadOutcomes(client: pg.PoolClient): Promise<readonly ValidatedRootTaskHistoryOutcome[]> }]
      expect(input.client).toBe(database.client)
      expect(input.acceptedInputRevision).toBe(7n)
      expect(input.steerEvidence).toEqual({ kind: "no_accepted_steer" })
      expect(input.fence).toBe(fence)
      events.push("snapshot")
      rootHistoryHarness.loadedOutcomes = [...await input.loadOutcomes(input.client)]
      return rootHistoryHarness.snapshotResult
    })
    const reader: DirectRootTaskHistoryReader = {
      load: vi.fn(async () => []),
      loadWithClient: vi.fn(async (client, request) => {
        expect(client).toBe(database.client)
        if (request.crossSessionRootTaskHistoryEnabled) return [sameSession, crossSession]
        return [sameSession]
      }),
    }
    const baseBuilder = {
      build: vi.fn(async (request: StepContextRequest) => buildContext(request, 7n)),
      buildInTransaction: vi.fn(async (claim: InputClaimTransaction, request: StepContextRequest) => {
        await claim.persistCheckpoint({ sessionId: request.sessionId, turnId: request.turnId, stepId: request.stepId,
          checkpoint: { inputThroughSequence: 7n, consumedInputIds: [] }, lease: request.lease })
        return buildContext(request, 7n)
      }),
    }
    function buildContext(request: StepContextRequest, inputThroughSequence: bigint): StepContext {
      return { schemaVersion: "agent-harness.v2", sessionId: request.sessionId, turnId: request.turnId, stepId: request.stepId,
        inputThroughSequence, consumedInputIds: [], canonicalJson: "{}", blocks: request.snapshot.toolObservations.map(observation => ({
          id: `observation:${observation.id}`, layer: "tool_observation", role: "data", trust: "external_untrusted",
          source: "tool_or_subagent", content: observation.content as StepContext["blocks"][number]["content"],
        })) }
    }
    const builder = createCanonicalTurnContextBuilder({ pool: database.pool, store: store([]), baseBuilder, scope, lease,
      rootTaskId: "current-root", rootAttemptCount: 1, planningEnabled: true, selectedJobMode: false,
      crossSessionRootTaskHistoryEnabled: true, rootTaskHistoryDirectReader: reader,
      currentRootBudgetReader: async () => unavailableBudget })
    const context = await builder.build({ scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "same-transaction-step",
      snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] }, now,
      lease: { ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, now } })
    const history = context.blocks.find(block => block.id === "observation:root-task-history")?.content as {
      historical: boolean; turns: Array<{ nodes: Array<{ status: string }> }>
    }

    expect(events).toEqual(["claim-same-client", "checkpoint", "steer-evidence", "db-fence", "snapshot"])
    expect(rootHistoryHarness.loadedOutcomes).toEqual([crossSession])
    expect(rootHistoryHarness.snapshot).toHaveBeenCalledOnce()
    expect(history.historical).toBe(true)
    expect(history.turns.map(turn => turn.nodes[0]?.status)).toEqual(["failed", "completed"])
    expect(database.calls.at(-1)?.sql).toBe("COMMIT")
    expect(database.client.release).toHaveBeenCalledOnce()
    expect(baseBuilder.buildInTransaction).toHaveBeenCalledOnce()
  })

  it.each([
    { stored: false, evidence: "location_answer_resumed" },
    { stored: true, evidence: "location_answer_resumed" },
    { stored: true, evidence: "unavailable" },
  ])("excludes cross-session history on the first resumed request (stored=$stored, evidence=$evidence)", async ({ stored, evidence }) => {
    const { withRootTaskHistoryObjectiveSnapshot } = await vi.importActual<typeof import("./context/root-task-history-objective-snapshot.js")>(
      "./context/root-task-history-objective-snapshot.js",
    )
    rootHistoryHarness.snapshot.mockImplementation(withRootTaskHistoryObjectiveSnapshot)
    const turnInput = { goal: "Discover and analyze jobs in Berlin and Dublin", intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
      verificationRequirements: { schemaVersion: "agent-harness.v2.objective-requirements.v2",
        requirements: [{ id: "where", check: { kind: "candidate_location_in", locations: ["Berlin", "Dublin"] } }] } }
    const source = retainedLocationHistorySource(turnInput)
    const snapshotEvents = new Map<unknown, Record<string, unknown>>(), outboxRows = new Map<unknown, Record<string, unknown>>()
    const database = checkedOutPool((sql, values) => {
      if (sql.startsWith("BEGIN")) return { command: "BEGIN", rows: [] }
      if (sql === "COMMIT") return { command: "COMMIT", rows: [] }
      const sourceRead = source.query(sql, values)
      if (sourceRead) return sourceRead
      if (sql.includes("pg_current_xact_id")) return { rows: [{ xid8: "25" }] }
      if (sql.includes('FROM "User"')) return { rows: [{ id: scope.userId }], rowCount: 1 }
      if (sql.includes('AS "rootId"')) return { rows: [{ id: lease.turnId, rootId: "location-root" }] }
      const [id, sessionId, turnId, taskId, sequence, type, idempotencyKey, payload] = values
      if (sql.includes('SET "eventSequence"')) return { rows: [{ eventSequence: "21" }] }
      if (sql.includes('INSERT INTO "agent_events"')) {
        snapshotEvents.set(idempotencyKey, { id, sessionId, turnId, taskId, sequence, type, actor: "orchestrator", itemId: null,
          correlationId: taskId, causationId: null, idempotencyKey, payload: JSON.parse(String(payload)) })
        return { rows: [] }
      }
      if (sql.includes('INSERT INTO "agent_outbox"')) {
        const [id, topic, aggregateId, key, payload] = values
        outboxRows.set(key, { id, topic, aggregateId, idempotencyKey: key, payload: JSON.parse(String(payload)) })
        return { rows: [] }
      }
      if (sql.includes('FROM "agent_events"')) return { rows: snapshotEvents.has(id) ? [snapshotEvents.get(id)!] : [] }
      if (sql.includes('FROM "agent_outbox"')) return { rows: outboxRows.has(id) ? [outboxRows.get(id)!] : [] }
      return undefined
    })
    const lessonBase = { ordinalScope: "source_graph_local", advisoryOnly: true, notCurrentEvidence: true, nodeOrdinal: 1 } as const
    const crossSession: ValidatedRootTaskHistoryOutcome = {
      sourceTurnId: source.sourceTurnId, sourceRootTaskId: source.sourceRootTaskId, sourceSessionDiffers: true,
      terminalSequence: source.terminalSequence, terminalXid8: source.terminalXid8, terminalWitnessEventId: source.terminalWitnessEventId,
      sourceNodeOrdinals: [1],
      taskGraph: { revision: 3, nodes: [{ templateId: "analyst", status: "completed" }] } as unknown as TaskGraphCurrentState,
      nodeLessons: [{ ...lessonBase, criterionFailures: [], passedCriteria: [
        { criterionOrdinal: 1, status: "passed", check: { role: "analyst", kind: "finding_count_gte", minimum: 3 } },
      ] }],
    }
    const sameSession: ValidatedRootTaskHistoryOutcome = {
      ...crossSession, sourceTurnId: "same-session-turn", sourceRootTaskId: "same-session-root", sourceSessionDiffers: false,
      terminalSequence: 11n, terminalXid8: "11", terminalWitnessEventId: "local-witness",
      taskGraph: { revision: 2, nodes: [{ templateId: "analyst", status: "failed" }] } as unknown as TaskGraphCurrentState,
      nodeLessons: [{ ...lessonBase, criterionFailures: [{ criterionOrdinal: 1, status: "failed", reasonCode: "criterion_not_met",
        check: { role: "analyst", kind: "finding_count_gte", minimum: 2 } }] }],
    }
    const footprint = { roles: ["Backend Engineer"], locations: ["Dublin"], atsSources: ["lever"] }
    rootHistoryHarness.searchFootprintReadAllowed = true
    rootHistoryHarness.searchSnapshotResult = { searchFootprints: footprint, reused: false }
    rootHistoryHarness.loadSearchSnapshot = true
    rootHistoryHarness.steerEvidence = { kind: "no_accepted_steer" }
    rootHistoryHarness.inputTransaction = { ...transaction([]), getCheckpoint: async () => ({ inputThroughSequence: 8n, consumedInputIds: [] }) }
    rootHistoryHarness.fence = { currentStartSequence: 20n, currentStartWitness: { eventId: "current-start", xid8: "20" },
      objectiveDigest: source.objectiveDigest, currentOrigin: EXPLICIT_OBJECTIVE_HISTORY_ORIGIN,
      searchFootprintOrigin: EXPLICIT_OBJECTIVE_HISTORY_ORIGIN, searchFootprintStartWitness: { eventId: "current-start", xid8: "20" } }
    const loadCrossSession = vi.fn(async () => [crossSession])
    const reader: DirectRootTaskHistoryReader = { load: vi.fn(async () => []), loadWithClient: vi.fn(async () => [sameSession]),
      certifiedObjective: { version: ROOT_TASK_HISTORY_CERTIFIED_READER_VERSION, explicitObjective: true, prepare: async () => ({
        outcomes: [sameSession], ordered: async () => [sameSession], load: loadCrossSession,
      }) }, loadSearchFootprintsWithClient: vi.fn(async () => footprint) }
    const currentJobIds = ["current-dublin-job", "current-berlin-job"]
    const model = { profile: { provider: "fixture", model: "fixture", nativeTools: true, structuredOutput: false,
      streaming: true, continuationCursor: false } } as unknown as ModelAdapter
    async function modelContext(stepId: string, answer?: string) {
      // Creating a fresh builder keeps the previous snapshot solely in the durable event/outbox fixture.
      const builder = createCanonicalTurnContextBuilder({ pool: database.pool, store: store([]), baseBuilder: new StepContextBuilder(store([])),
        scope, lease, rootTaskId: "location-root", rootAttemptCount: 1, selectedJobMode: false, planningEnabled: true,
        crossSessionRootTaskHistoryEnabled: true, rootTaskHistoryDirectReader: reader, turnInput,
        currentRootBudgetReader: async () => unavailableBudget })
      const snapshot = mergeTaskGraphCurrentObservation({
        system: [], profile: [], businessRefs: [], toolObservations: [],
        steerHistory: answer ? [
          { id: "saved-question", content: { role: "assistant", type: "question", question: "Which verified location should the Analyst use?" } },
          { id: "saved-answer", content: { role: "user", type: "answer", text: answer } },
        ] : [],
      }, { revision: 3, nodes: [{ key: "scout", taskId: "current-scout", templateId: "scout", goal: "Discover current candidates",
        successCriteria: ["Verify current candidates"], dependsOn: [], status: "completed", readiness: "terminal", resultSummary: null,
        resultProjection: { schemaVersion: TASK_GRAPH_RESULT_PROJECTION_SCHEMA, trust: "untrusted", availability: "available",
          role: "scout", status: "completed", candidateCount: 2, evidenceCount: 2,
          candidates: currentJobIds.map(jobId => ({ jobId, source: "lever" as const, evidenceKinds: ["job" as const] })) }, failureReason: null }] })
      const context = await builder.build({ scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId, snapshot, now,
        lease: { ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, now } })
      const request = buildModelRequest({ context, model, tools: [{ name: "agent.plan", version: "1" }], sessionId: lease.sessionId,
        turnId: lease.turnId, stepId, userId: scope.userId, taskId: "location-root", signal: new AbortController().signal })
      return { context, text: request.messages.flatMap(message => message.content).flatMap(part => part.type === "text" ? part.text : []).join("\n") }
    }
    if (stored) {
      let expectedWitnessEventId = source.terminalWitnessEventId
      certifiedReplayHarness.revalidate.mockImplementation(async (_client, _request, _fence, _chronology, outcomes) => {
        const outcome = outcomes.length === 1 ? outcomes[0] : undefined
        const lesson = outcome?.nodeLessons?.[0], passed = lesson?.passedCriteria?.[0], check = passed?.check
        const exactSource = outcome?.sourceTurnId === source.sourceTurnId && outcome.sourceRootTaskId === source.sourceRootTaskId
          && outcome.sourceSessionDiffers === true && outcome.terminalSequence === source.terminalSequence
          && outcome.terminalXid8 === source.terminalXid8 && outcome.terminalWitnessEventId === expectedWitnessEventId
          && JSON.stringify(outcome.sourceNodeOrdinals) === JSON.stringify([1])
          && outcome.taskGraph.revision === 3 && outcome.taskGraph.nodes.length === 1
          && outcome.taskGraph.nodes[0]?.templateId === "analyst" && outcome.taskGraph.nodes[0]?.status === "completed"
          && lesson?.nodeOrdinal === 1 && lesson.ordinalScope === "source_graph_local"
          && lesson.advisoryOnly === true && lesson.notCurrentEvidence === true && lesson.criterionFailures.length === 0
          && lesson.passedCriteria?.length === 1 && passed?.criterionOrdinal === 1 && passed.status === "passed"
          && check?.kind === "finding_count_gte" && check.role === "analyst" && check.minimum === 3
        return exactSource ? outcomes : []
      })
      const first = await modelContext("before-answer")
      expect(first.text).toContain('"kind":"finding_count_gte","minimum":3')
      const ordinary = await modelContext("after-ordinary-answer", "Plain answer mentioning Dublin")
      expect(ordinary.text).toContain('"kind":"finding_count_gte","minimum":3')
      expect(certifiedReplayHarness.revalidate).toHaveBeenCalledExactlyOnceWith(database.client,
        expect.objectContaining({ explicitObjectiveHistoryEnabled: true }),
        expect.objectContaining({ currentOrigin: EXPLICIT_OBJECTIVE_HISTORY_ORIGIN }), expect.anything(),
        expect.arrayContaining([expect.objectContaining({ sourceTurnId: source.sourceTurnId,
          sourceRootTaskId: source.sourceRootTaskId, sourceSessionDiffers: true, terminalSequence: source.terminalSequence,
          terminalXid8: source.terminalXid8, terminalWitnessEventId: source.terminalWitnessEventId,
          sourceNodeOrdinals: [1] })]))
      expect(ordinary.context.inputThroughSequence).toBe(first.context.inputThroughSequence)
      expectedWitnessEventId = "different-witness"
      const mismatched = await modelContext("mismatched-source-replay")
      expect(mismatched.text).not.toContain('"kind":"finding_count_gte","minimum":3')
      expect(mismatched.text).toContain('"kind":"finding_count_gte","minimum":2')
      expect(certifiedReplayHarness.revalidate).toHaveBeenCalledTimes(2)
      expect(loadCrossSession).toHaveBeenCalledOnce()
      expect(snapshotEvents.size).toBe(1)
      expect(outboxRows.size).toBe(1)
    }
    const storedBefore = JSON.stringify([...snapshotEvents]), outboxBefore = JSON.stringify([...outboxRows])
    rootHistoryHarness.snapshot.mockClear()
    rootHistoryHarness.readLocationAnswer.mockClear().mockResolvedValue(evidence)
    loadCrossSession.mockClear()
    database.calls.length = 0

    const resumed = await modelContext("resumed-step", "Use the selected option: Dublin")
    expect(resumed.context.inputThroughSequence).toBe(8n)
    expect(resumed.text).not.toContain('"minimum":3')
    expect(resumed.text).toContain('"minimum":2')
    expect(resumed.text).toContain("Which verified location should the Analyst use?")
    expect(resumed.text).toContain("Use the selected option: Dublin")
    for (const id of currentJobIds) expect(resumed.text).toContain(id)
    expect(resumed.text).toContain("root_task_history_search_footprint")
    expect(resumed.text).toContain("Backend Engineer")
    expect(rootHistoryHarness.readLocationAnswer).toHaveBeenCalledExactlyOnceWith(database.client, {
      lease, rootTaskId: "location-root", rootAttemptCount: 1, stepId: "resumed-step", now,
    })
    expect(rootHistoryHarness.readLocationAnswer.mock.invocationCallOrder[0]).toBeGreaterThan(rootHistoryHarness.readFence.mock.invocationCallOrder.at(-1)!)
    expect(rootHistoryHarness.snapshot).not.toHaveBeenCalled()
    expect(loadCrossSession).not.toHaveBeenCalled()
    expect(database.calls.some(({ sql }) => /FROM "agent_events"|FROM "agent_outbox"|INSERT INTO/u.test(sql))).toBe(false)
    expect(JSON.stringify([...snapshotEvents])).toBe(storedBefore)
    expect(JSON.stringify([...outboxRows])).toBe(outboxBefore)
    expect(database.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("injects only the separate searchFootprints channel when its authorization is on and Task History is off", async () => {
    const database = checkedOutPool(), footprint = { roles: ["Backend Engineer"], locations: ["Dublin"], atsSources: ["lever"] }
    const fence: RootTaskHistoryFence = { currentStartSequence: 20n, currentStartWitness: { eventId: "current-start", xid8: "20" },
      objectiveDigest: "a".repeat(64), currentOrigin: JSON.stringify(["user", "none"]),
      searchFootprintStartWitness: { eventId: "footprint-start", xid8: "20" },
      searchFootprintOrigin: JSON.stringify(["user", "objective_task_graph_execution", 1]) }
    rootHistoryHarness.consentEnabled = false
    rootHistoryHarness.searchFootprintReadAllowed = true
    rootHistoryHarness.steerEvidence = { kind: "no_accepted_steer" }
    rootHistoryHarness.fence = fence
    rootHistoryHarness.searchSnapshotResult = { searchFootprints: footprint, reused: false }
    rootHistoryHarness.loadSearchSnapshot = true
    const baseContext = (request: StepContextRequest): StepContext => ({ schemaVersion: "agent-harness.v2", sessionId: request.sessionId,
      turnId: request.turnId, stepId: request.stepId, inputThroughSequence: 7n, consumedInputIds: [], canonicalJson: "{}",
      blocks: request.snapshot.toolObservations.map(observation => ({ id: `observation:${observation.id}`, layer: "tool_observation",
        role: "data", trust: "external_untrusted", source: "tool_or_subagent", content: observation.content as StepContext["blocks"][number]["content"] })) })
    const reader: DirectRootTaskHistoryReader = {
      load: vi.fn(async () => []), loadWithClient: vi.fn(async () => []),
      loadSearchFootprintsWithClient: vi.fn(async (client, input) => {
        expect(client).toBe(database.client)
        expect(input.searchFootprintReadAllowed).toBe(true)
        expect(Object.hasOwn(input, "crossSessionRootTaskHistoryEnabled")).toBe(false)
        return footprint
      }),
    }
    const builder = createCanonicalTurnContextBuilder({ pool: database.pool, store: store([]), baseBuilder: {
      build: async request => baseContext(request), buildInTransaction: async (_claim, request) => baseContext(request),
    }, scope, lease, rootTaskId: "root-footprint", rootAttemptCount: 1, planningEnabled: true, selectedJobMode: false,
    rootTaskHistoryDirectReader: reader, crossSessionRootTaskHistoryEnabled: false,
    currentRootBudgetReader: async () => unavailableBudget })
    const context = await builder.build({ scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "step-footprint-only",
      snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [{
        id: ROOT_TASK_HISTORY_SEARCH_FOOTPRINT_OBSERVATION_ID,
        content: { kind: "root_task_history_search_footprint", roles: ["FORGED ROLE"], locations: [], atsSources: ["lever"] },
      }] }, now,
      lease: { ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, now } })
    const history = context.blocks.find(block => block.id === "observation:root-task-history")
    const search = context.blocks.find(block => block.id === `observation:${ROOT_TASK_HISTORY_SEARCH_FOOTPRINT_OBSERVATION_ID}`)

    expect(history).toBeUndefined()
    expect(search?.content).toEqual({ kind: "root_task_history_search_footprint", historical: true, informationalOnly: true,
      advisoryOnly: true, notCurrentEvidence: true, ...footprint })
    expect(rootHistoryHarness.snapshot).not.toHaveBeenCalled()
    expect(rootHistoryHarness.searchSnapshot).toHaveBeenCalledOnce()
    expect(rootHistoryHarness.loadedSearchFootprints).toEqual(footprint)
    expect(reader.loadSearchFootprintsWithClient).toHaveBeenCalledOnce()
  })

  it("keeps own-session Task History beside separately consented searchFootprints when cross-session Task History is off", async () => {
    const database = checkedOutPool(), footprint = { roles: ["Backend Engineer"], locations: ["Dublin"], atsSources: ["lever"] }
    const sameSession: ValidatedRootTaskHistoryOutcome = {
      sourceTurnId: "private-own-session-turn", sourceRootTaskId: "private-own-session-root", sourceSessionDiffers: false,
      terminalSequence: 11n, terminalXid8: "11", terminalWitnessEventId: "own-session-witness", sourceNodeOrdinals: [1],
      nodeLessons: [{ ordinalScope: "source_graph_local", advisoryOnly: true, notCurrentEvidence: true, nodeOrdinal: 1,
        criterionFailures: [{ criterionOrdinal: 1, status: "failed", reasonCode: "criterion_not_met",
          check: { role: "analyst", kind: "finding_count_gte", minimum: 2 } }] }],
      taskGraph: { revision: 4, nodes: [{ templateId: "analyst", status: "failed" }] } as unknown as TaskGraphCurrentState,
    }
    const crossSession: ValidatedRootTaskHistoryOutcome = {
      sourceTurnId: "private-cross-session-turn", sourceRootTaskId: "private-cross-session-root", sourceSessionDiffers: true,
      terminalSequence: 10n, terminalXid8: "10", terminalWitnessEventId: "cross-session-witness", sourceNodeOrdinals: [1],
      nodeLessons: [{ ordinalScope: "source_graph_local", advisoryOnly: true, notCurrentEvidence: true, nodeOrdinal: 1,
        criterionFailures: [{ criterionOrdinal: 1, status: "failed", reasonCode: "criterion_not_met",
          check: { role: "analyst", kind: "finding_count_gte", minimum: 99 } }] }],
      taskGraph: { revision: 3, nodes: [{ templateId: "analyst", status: "completed" }] } as unknown as TaskGraphCurrentState,
    }
    const fence: RootTaskHistoryFence = { currentStartSequence: 20n, currentStartWitness: { eventId: "current-start", xid8: "20" },
      objectiveDigest: "a".repeat(64), currentOrigin: JSON.stringify(["user", "none"]),
      searchFootprintStartWitness: { eventId: "footprint-start", xid8: "20" },
      searchFootprintOrigin: JSON.stringify(["user", "objective_task_graph_execution", 1]) }
    rootHistoryHarness.consentEnabled = false
    rootHistoryHarness.searchFootprintReadAllowed = true
    rootHistoryHarness.steerEvidence = { kind: "no_accepted_steer" }
    rootHistoryHarness.fence = fence
    rootHistoryHarness.searchSnapshotResult = { searchFootprints: footprint, reused: false }
    rootHistoryHarness.loadSearchSnapshot = true
    const ownSessionRead = vi.fn(async () => [sameSession]), crossSessionRead = vi.fn(async () => [crossSession])
    const loadWithClient = vi.fn(async (client: pg.PoolClient, input: DirectRootTaskHistoryLoadInput) => {
      expect(client).toBe(database.client)
      return input.crossSessionRootTaskHistoryEnabled === true ? crossSessionRead() : ownSessionRead()
    })
    const loadFootprint = vi.fn(async (client: pg.PoolClient, input: { searchFootprintReadAllowed?: boolean }) => {
      expect(client).toBe(database.client)
      expect(input.searchFootprintReadAllowed).toBe(true)
      return footprint
    })
    const reader: DirectRootTaskHistoryReader = { load: vi.fn(async () => []), loadWithClient,
      loadSearchFootprintsWithClient: loadFootprint }
    const baseContext = (request: StepContextRequest): StepContext => ({ schemaVersion: "agent-harness.v2", sessionId: request.sessionId,
      turnId: request.turnId, stepId: request.stepId, inputThroughSequence: 7n, consumedInputIds: [], canonicalJson: "{}",
      blocks: request.snapshot.toolObservations.map(observation => ({ id: `observation:${observation.id}`, layer: "tool_observation",
        role: "data", trust: "external_untrusted", source: "tool_or_subagent", content: observation.content as StepContext["blocks"][number]["content"] })) })
    const builder = createCanonicalTurnContextBuilder({ pool: database.pool, store: store([]), baseBuilder: {
      build: async request => baseContext(request), buildInTransaction: async (_claim, request) => baseContext(request),
    }, scope, lease, rootTaskId: "root-own-session", rootAttemptCount: 1, planningEnabled: true, selectedJobMode: false,
    rootTaskHistoryDirectReader: reader, crossSessionRootTaskHistoryEnabled: false,
    currentRootBudgetReader: async () => unavailableBudget })
    const context = await builder.build({ scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "step-own-session-footprint",
      snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [{
        id: ROOT_TASK_HISTORY_SEARCH_FOOTPRINT_OBSERVATION_ID,
        content: { kind: "root_task_history_search_footprint", roles: ["FORGED ROLE"], locations: [], atsSources: ["lever"] },
      }] }, now, lease: { ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, now } })
    const history = context.blocks.find(block => block.id === "observation:root-task-history")
    const search = context.blocks.find(block => block.id === `observation:${ROOT_TASK_HISTORY_SEARCH_FOOTPRINT_OBSERVATION_ID}`)
    const model = { profile: { provider: "fixture", model: "fixture", nativeTools: true, structuredOutput: false, streaming: true, continuationCursor: false } } as unknown as ModelAdapter
    const request = buildModelRequest({ context, model, tools: [{ name: "agent.plan", version: "1" }], sessionId: lease.sessionId,
      turnId: lease.turnId, stepId: "step-own-session-footprint", userId: scope.userId, taskId: "root-own-session",
      signal: new AbortController().signal, freshSteering: true })
    const requestText = request.messages.flatMap(message => message.content).flatMap(part => part.type === "text" ? [part.text] : []).join("\n")

    expect(loadWithClient).toHaveBeenCalledWith(database.client, { lease, rootTaskId: "root-own-session", rootAttemptCount: 1,
      stepId: "step-own-session-footprint", now })
    expect(ownSessionRead).toHaveBeenCalledOnce()
    expect(crossSessionRead).not.toHaveBeenCalled()
    expect(rootHistoryHarness.snapshot).not.toHaveBeenCalled()
    expect(history?.content).toMatchObject({ kind: "root_task_history", informationalOnly: true, advisoryOnly: true, notCurrentEvidence: true })
    expect(JSON.stringify(history?.content)).toContain('"minimum":2')
    expect(JSON.stringify(history?.content)).toContain('"status":"failed"')
    expect(requestText).toContain('"minimum":2')
    expect(requestText).toContain('"status":"failed"')
    expect(requestText).toContain("Backend Engineer")
    expect(requestText).toContain("Dublin")
    expect(requestText).toContain("lever")
    expect(requestText).not.toContain("FORGED ROLE")
    expect(requestText).not.toContain("private-cross-session-turn")
    expect(requestText).not.toContain('"minimum":99')
    expect(search?.content).toEqual({ kind: "root_task_history_search_footprint", historical: true, informationalOnly: true,
      advisoryOnly: true, notCurrentEvidence: true, ...footprint })
    const footprintSnapshotInput = rootHistoryHarness.searchSnapshot.mock.calls[0]?.[0] as Record<string, unknown>
    expect(rootHistoryHarness.searchSnapshot).toHaveBeenCalledOnce()
    expect(Object.hasOwn(footprintSnapshotInput, "loadOutcomes")).toBe(false)
    expect(loadFootprint).toHaveBeenCalledOnce()
    expect(rootHistoryHarness.loadedSearchFootprints).toEqual(footprint)
    expect(JSON.stringify(search?.content)).not.toMatch(/private-own-session|private-cross-session|outcomes|minimum/)
  })

  it("strips stale footprint input and fails closed for an accepted steer", async () => {
    const database = checkedOutPool(), footprintRead = vi.fn(async () => ({ roles: ["unexpected"], locations: [], atsSources: ["lever"] }))
    rootHistoryHarness.consentEnabled = false
    rootHistoryHarness.searchFootprintReadAllowed = true
    rootHistoryHarness.steerEvidence = { kind: "accepted_steer" }
    rootHistoryHarness.fence = { currentStartSequence: 20n, currentStartWitness: { eventId: "current-start", xid8: "20" },
      objectiveDigest: "a".repeat(64), currentOrigin: JSON.stringify(["user", "none"]) }
    rootHistoryHarness.searchSnapshotResult = { searchFootprints: { roles: ["unexpected"], locations: [], atsSources: ["lever"] }, reused: false }
    const buildInTransaction = vi.fn(async (_claim: InputClaimTransaction, request: StepContextRequest): Promise<StepContext> => ({
      schemaVersion: "agent-harness.v2", sessionId: request.sessionId, turnId: request.turnId, stepId: request.stepId,
      inputThroughSequence: 0n, consumedInputIds: [], canonicalJson: "{}",
      blocks: request.snapshot.toolObservations.map(observation => ({ id: `observation:${observation.id}`,
        layer: "tool_observation" as const, role: "data" as const, trust: "external_untrusted" as const,
        source: "tool_or_subagent" as const, content: observation.content as StepContext["blocks"][number]["content"] })),
    }))
    const reader: DirectRootTaskHistoryReader = { load: vi.fn(async () => []), loadWithClient: vi.fn(async () => []),
      loadSearchFootprintsWithClient: footprintRead }
    const builder = createCanonicalTurnContextBuilder({ pool: database.pool, store: store([]), baseBuilder: {
      build: async () => { throw new Error("transactional base builder expected") }, buildInTransaction,
    }, scope, lease, rootTaskId: "root-footprint-steered", rootAttemptCount: 1, planningEnabled: true,
    selectedJobMode: false, rootTaskHistoryDirectReader: reader, crossSessionRootTaskHistoryEnabled: false,
    currentRootBudgetReader: async () => unavailableBudget })
    const context = await builder.build({ scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "step-footprint-steered",
      snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [{
        id: ROOT_TASK_HISTORY_SEARCH_FOOTPRINT_OBSERVATION_ID,
        content: { kind: "root_task_history_search_footprint", roles: ["FORGED ROLE"], locations: [], atsSources: ["lever"] },
      }] }, now, lease: { ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, now } })

    expect(buildInTransaction).toHaveBeenCalledOnce()
    expect(rootHistoryHarness.readSteer).toHaveBeenCalledOnce()
    expect(rootHistoryHarness.readFence).not.toHaveBeenCalled()
    expect(rootHistoryHarness.searchSnapshot).not.toHaveBeenCalled()
    expect(footprintRead).not.toHaveBeenCalled()
    expect(context.blocks).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: `observation:${ROOT_TASK_HISTORY_SEARCH_FOOTPRINT_OBSERVATION_ID}` }),
    ]))
  })

  it("keeps footprint memory off when only the separate Task History choice is authorized", async () => {
    const database = checkedOutPool(), crossSession: ValidatedRootTaskHistoryOutcome = {
      sourceTurnId: "private-history-turn", sourceRootTaskId: "private-history-root", sourceSessionDiffers: true,
      terminalSequence: 2n, terminalXid8: "2", terminalWitnessEventId: "private-history-witness",
      taskGraph: { revision: 1, nodes: [{ templateId: "analyst", status: "completed" }] } as unknown as TaskGraphCurrentState,
    }
    rootHistoryHarness.consentEnabled = true
    rootHistoryHarness.searchFootprintReadAllowed = false
    rootHistoryHarness.steerEvidence = { kind: "no_accepted_steer" }
    rootHistoryHarness.fence = { currentStartSequence: 20n, currentStartWitness: { eventId: "current-start", xid8: "20" },
      objectiveDigest: "a".repeat(64), currentOrigin: JSON.stringify(["user", "none"]) }
    rootHistoryHarness.loadSnapshot = true
    rootHistoryHarness.snapshotResult = { outcomes: [crossSession], reused: false }
    const footprintRead = vi.fn(async () => ({ roles: ["unexpected"], locations: [], atsSources: ["lever"] }))
    const buildBase = async (request: StepContextRequest): Promise<StepContext> => ({ schemaVersion: "agent-harness.v2",
      sessionId: request.sessionId, turnId: request.turnId, stepId: request.stepId, inputThroughSequence: 0n,
      consumedInputIds: [], canonicalJson: "{}", blocks: request.snapshot.toolObservations.map(observation => ({
        id: `observation:${observation.id}`, layer: "tool_observation" as const, role: "data" as const,
        trust: "external_untrusted" as const, source: "tool_or_subagent" as const,
        content: observation.content as StepContext["blocks"][number]["content"],
      })) })
    const baseBuilder = { build: buildBase,
      buildInTransaction: async (_claim: InputClaimTransaction, request: StepContextRequest) => buildBase(request) }
    const reader: DirectRootTaskHistoryReader = { load: vi.fn(async () => []),
      loadWithClient: vi.fn(async (_client, request) => request.crossSessionRootTaskHistoryEnabled ? [crossSession] : []),
      loadSearchFootprintsWithClient: footprintRead }
    const builder = createCanonicalTurnContextBuilder({ pool: database.pool, store: store([]), baseBuilder, scope, lease,
      rootTaskId: "root-consent-separate", rootAttemptCount: 1, planningEnabled: true, selectedJobMode: false,
      rootTaskHistoryDirectReader: reader, crossSessionRootTaskHistoryEnabled: true,
      currentRootBudgetReader: async () => unavailableBudget })
    const context = await builder.build({ scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "step-consent-separate",
      snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [{
        id: ROOT_TASK_HISTORY_SEARCH_FOOTPRINT_OBSERVATION_ID,
        content: { kind: "root_task_history_search_footprint", roles: ["FORGED ROLE"], locations: [], atsSources: ["lever"] },
      }] }, now, lease: { ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, now } })

    expect(context.blocks.some(block => block.id === "observation:root-task-history")).toBe(true)
    expect(context.blocks.some(block => block.id === `observation:${ROOT_TASK_HISTORY_SEARCH_FOOTPRINT_OBSERVATION_ID}`)).toBe(false)
    expect(rootHistoryHarness.snapshot).toHaveBeenCalledOnce()
    expect(rootHistoryHarness.searchSnapshot).not.toHaveBeenCalled()
    expect(footprintRead).not.toHaveBeenCalled()
    expect(JSON.stringify(context.blocks)).not.toContain("private-history-turn")
  })

  it("keeps both independently authorized memory channels separate when both choices are on", async () => {
    const database = checkedOutPool(), footprint = { roles: ["Backend Engineer"], locations: ["Dublin"], atsSources: ["lever"] }
    const crossSession: ValidatedRootTaskHistoryOutcome = { sourceTurnId: "private-source-turn", sourceRootTaskId: "private-source-root",
      sourceSessionDiffers: true, terminalSequence: 2n, terminalXid8: "2", terminalWitnessEventId: "private-witness",
      taskGraph: { revision: 1, nodes: [{ templateId: "analyst", status: "completed" }] } as unknown as TaskGraphCurrentState }
    const fence: RootTaskHistoryFence = { currentStartSequence: 20n, currentStartWitness: { eventId: "current-start", xid8: "20" },
      objectiveDigest: "a".repeat(64), currentOrigin: JSON.stringify(["user", "none"]),
      searchFootprintStartWitness: { eventId: "footprint-start", xid8: "20" },
      searchFootprintOrigin: JSON.stringify(["user", "objective_task_graph_execution", 1]) }
    rootHistoryHarness.consentEnabled = true
    rootHistoryHarness.searchFootprintReadAllowed = true
    rootHistoryHarness.steerEvidence = { kind: "no_accepted_steer" }
    rootHistoryHarness.fence = fence
    rootHistoryHarness.loadSnapshot = true
    rootHistoryHarness.snapshotResult = { outcomes: [crossSession], reused: false }
    rootHistoryHarness.loadSearchSnapshot = true
    rootHistoryHarness.searchSnapshotResult = { searchFootprints: footprint, reused: false }
    const baseContext = (request: StepContextRequest): StepContext => ({ schemaVersion: "agent-harness.v2", sessionId: request.sessionId,
      turnId: request.turnId, stepId: request.stepId, inputThroughSequence: 7n, consumedInputIds: [], canonicalJson: "{}",
      blocks: request.snapshot.toolObservations.map(observation => ({ id: `observation:${observation.id}`, layer: "tool_observation",
        role: "data", trust: "external_untrusted", source: "tool_or_subagent", content: observation.content as StepContext["blocks"][number]["content"] })) })
    const reader: DirectRootTaskHistoryReader = {
      load: vi.fn(async () => []),
      loadWithClient: vi.fn(async (_client, request) => request.crossSessionRootTaskHistoryEnabled ? [crossSession] : []),
      loadSearchFootprintsWithClient: vi.fn(async () => footprint),
    }
    const builder = createCanonicalTurnContextBuilder({ pool: database.pool, store: store([]), baseBuilder: {
      build: async request => baseContext(request), buildInTransaction: async (_claim, request) => baseContext(request),
    }, scope, lease, rootTaskId: "root-both-memories", rootAttemptCount: 1, planningEnabled: true, selectedJobMode: false,
    rootTaskHistoryDirectReader: reader, crossSessionRootTaskHistoryEnabled: true,
    currentRootBudgetReader: async () => unavailableBudget })
    const context = await builder.build({ scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "step-both-memories",
      snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] }, now,
      lease: { ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, now } })
    const history = context.blocks.find(block => block.id === "observation:root-task-history")
    const search = context.blocks.find(block => block.id === `observation:${ROOT_TASK_HISTORY_SEARCH_FOOTPRINT_OBSERVATION_ID}`)

    expect(history?.content).toMatchObject({ kind: "root_task_history", historical: true })
    expect(search?.content).toEqual({ kind: "root_task_history_search_footprint", historical: true, informationalOnly: true,
      advisoryOnly: true, notCurrentEvidence: true, ...footprint })
    expect(rootHistoryHarness.loadedOutcomes).toEqual([crossSession])
    expect(rootHistoryHarness.loadedSearchFootprints).toEqual(footprint)
    expect(rootHistoryHarness.snapshot).toHaveBeenCalledOnce()
    expect(rootHistoryHarness.searchSnapshot).toHaveBeenCalledOnce()
    const searchSnapshotInput = rootHistoryHarness.searchSnapshot.mock.calls[0]?.[0] as Record<string, unknown>
    expect(Object.hasOwn(searchSnapshotInput, "loadOutcomes")).toBe(false)
    expect(JSON.stringify(search?.content)).not.toMatch(/private-source-turn|private-source-root|private-witness|outcomes/)
  })

  it("preserves the existing Task History gate-off behavior when footprint authorization is also off", async () => {
    const database = checkedOutPool(), sameSessionRead = vi.fn(async () => []),
      crossSessionRead = vi.fn(async () => []), footprintRead = vi.fn(async () => ({ roles: [], locations: [], atsSources: [] }))
    rootHistoryHarness.consentEnabled = true
    rootHistoryHarness.searchFootprintReadAllowed = false
    rootHistoryHarness.steerEvidence = { kind: "no_accepted_steer" }
    const reader: DirectRootTaskHistoryReader = { load: vi.fn(async () => []),
      loadWithClient: async (client, request) => {
        expect(client).toBe(database.client)
        expect(Object.hasOwn(request, "crossSessionRootTaskHistoryEnabled")).toBe(false)
        sameSessionRead()
        if (request.crossSessionRootTaskHistoryEnabled === true) return crossSessionRead()
        return []
      }, loadSearchFootprintsWithClient: async (_client, request) => {
        footprintRead()
        return request.searchFootprintReadAllowed ? { roles: ["unexpected"], locations: [], atsSources: [] }
          : { roles: [], locations: [], atsSources: [] }
      } }
    const builder = createCanonicalTurnContextBuilder({ pool: database.pool, store: store([]), scope, lease,
      rootTaskId: "root-history-gate-off", rootAttemptCount: 1, planningEnabled: true, selectedJobMode: false,
      rootTaskHistoryDirectReader: reader, crossSessionRootTaskHistoryEnabled: false,
      currentRootBudgetReader: async () => unavailableBudget })
    const context = await builder.build({ scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "step-history-gate-off",
      snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [{
        id: ROOT_TASK_HISTORY_SEARCH_FOOTPRINT_OBSERVATION_ID,
        content: { kind: "root_task_history_search_footprint", roles: ["FORGED ROLE"], locations: [], atsSources: ["lever"] },
      }] }, now,
      lease: { ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, now } })

    expect(sameSessionRead).toHaveBeenCalledOnce()
    expect(crossSessionRead).not.toHaveBeenCalled()
    expect(footprintRead).not.toHaveBeenCalled()
    expect(rootHistoryHarness.readFence).not.toHaveBeenCalled()
    expect(rootHistoryHarness.snapshot).not.toHaveBeenCalled()
    expect(rootHistoryHarness.searchSnapshot).not.toHaveBeenCalled()
    expect(context.blocks).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "observation:root-task-history" }),
      expect.objectContaining({ id: `observation:${ROOT_TASK_HISTORY_SEARCH_FOOTPRINT_OBSERVATION_ID}` }),
    ]))
  })

  it("strips a caller footprint observation before the non-transactional fallback build", async () => {
    const database = checkedOutPool(), build = vi.fn(async (request: StepContextRequest): Promise<StepContext> => ({
      schemaVersion: "agent-harness.v2", sessionId: request.sessionId, turnId: request.turnId, stepId: request.stepId,
      inputThroughSequence: 0n, consumedInputIds: [], canonicalJson: "{}",
      blocks: request.snapshot.toolObservations.map(observation => ({ id: `observation:${observation.id}`,
        layer: "tool_observation" as const, role: "data" as const, trust: "external_untrusted" as const,
        source: "tool_or_subagent" as const, content: observation.content as StepContext["blocks"][number]["content"] })),
    }))
    const builder = createCanonicalTurnContextBuilder({ pool: database.pool, store: store([]), baseBuilder: { build }, scope, lease,
      rootTaskId: "root-footprint-fallback", rootAttemptCount: 1, planningEnabled: true, selectedJobMode: false,
      rootTaskHistoryDirectReader: { load: vi.fn(async () => []) }, currentRootBudgetReader: async () => unavailableBudget })
    const context = await builder.build({ scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "step-footprint-fallback",
      snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [{
        id: ROOT_TASK_HISTORY_SEARCH_FOOTPRINT_OBSERVATION_ID,
        content: { kind: "root_task_history_search_footprint", roles: ["FORGED ROLE"], locations: [], atsSources: ["lever"] },
      }] }, now, lease: { ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, now } })

    expect(build).toHaveBeenCalledOnce()
    expect(build.mock.calls[0]?.[0].snapshot.toolObservations.some(observation =>
      observation.id === ROOT_TASK_HISTORY_SEARCH_FOOTPRINT_OBSERVATION_ID)).toBe(false)
    expect(context.blocks).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: `observation:${ROOT_TASK_HISTORY_SEARCH_FOOTPRINT_OBSERVATION_ID}` }),
    ]))
  })

  it("composes loaded Root-history lessons and result counts into the actual request without changing current Turn evidence", async () => {
    const loaded = loadedHistoryGraphFixture()
    const source = projectLoadedRootTaskHistoryGraph(loaded)
    if (!source) throw new Error("typed source history fixture did not produce a loaded graph projection")
    expect(source.sourceNodeOrdinals).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(source.nodeLessons?.[0]).toMatchObject({ nodeOrdinal: 1, criterionFailures: [
      { criterionOrdinal: 1, status: "failed", reasonCode: "criterion_not_met",
        check: { role: "scout", kind: "candidate_count_gte", minimum: 8 } },
      { criterionOrdinal: 2, status: "failed", reasonCode: "criterion_not_met",
        check: { role: "scout", kind: "evidence_count_gte", minimum: 8 } },
    ] })
    expect(source.nodeLessons?.[1]).toMatchObject({ nodeOrdinal: 2, criterionFailures: [
      { criterionOrdinal: 1, status: "failed", reasonCode: "criterion_not_met" },
      { criterionOrdinal: 2, status: "failed", reasonCode: "criterion_not_met" },
    ] })
    expect(source.nodeLessons?.[2]?.successfulRepairs).toEqual([{ targetNodeOrdinal: 2, targetCriterionOrdinals: [1, 2], status: "passed" }])
    expect(source.reportedOutputs?.[3]).toEqual({ role: "scout", candidateCount: 5, resultStatus: "partial" })
    expect(source.reportedOutputs?.[4]).toEqual({ role: "analyst", findingCount: 6, resultStatus: "partial" })
    expect(source.reportedOutputs?.[7]).toEqual({ role: "scout", candidateCount: 0, resultStatus: "completed" })
    expect(source.taskGraph.discoveryTurnEligibility).toBe("ordinary")
    expect(source.taskGraph.nodes[0]?.discoveryQueryFootprint).toMatchObject({
      availability: "available", calls: [{ criteria: { targetRoles: ["Backend Engineer"], targetLocations: ["Dublin"],
        source: "lever", pageSize: 20, hasCursor: true }, outcome: "completed", requestCount: 2, observedCandidateCount: 3 }],
    })
    const crossSessionProjection = projectLoadedRootTaskHistoryGraph(loaded, true)
    expect(crossSessionProjection?.taskGraph).not.toHaveProperty("discoveryTurnEligibility")
    expect(crossSessionProjection?.taskGraph.nodes[0]).not.toHaveProperty("discoveryQueryFootprint")

    const outcome: ValidatedRootTaskHistoryOutcome = {
      sourceTurnId: "PRIVATE_HISTORY_SOURCE_TURN", sourceRootTaskId: HISTORY_ROOT_ID, terminalSequence: 19n,
      taskGraph: source.taskGraph, sourceNodeOrdinals: source.sourceNodeOrdinals,
      ...(source.nodeLessons ? { nodeLessons: source.nodeLessons } : {}),
      ...(source.reportedOutputs ? { reportedOutputs: source.reportedOutputs } : {}),
    }
    let historyOutcomes: readonly ValidatedRootTaskHistoryOutcome[] = [outcome]
    const historyDatabase = checkedOutPool(), historyLoads: DirectRootTaskHistoryLoadInput[] = []
    const historyReader: DirectRootTaskHistoryReader = {
      load: vi.fn(async () => historyOutcomes),
      loadWithClient: vi.fn(async (client, loadInput) => {
        expect(client).toBe(historyDatabase.client); historyLoads.push(loadInput)
        return loadInput.crossSessionRootTaskHistoryEnabled === true
          ? historyOutcomes : historyOutcomes.filter(item => item.sourceSessionDiffers !== true)
      }),
    }
    const originalText = "FULL_ORIGINAL_ROOT_REFERENCE: Find senior data roles in Amsterdam while preserving the complete initial task."
    const steerText = "CURRENT_ACCEPTED_STEER_SENTINEL: prioritize roles with platform ownership."
    const rootInput: StoredAgentInput = {
      id: "original-root-input", sessionId: lease.sessionId, targetTurnId: lease.turnId, userId: scope.userId,
      clientMessageId: "original-root-message", delivery: "follow_up", status: "consumed",
      content: [{ type: "text", text: originalText }], acceptedSequence: 4n,
      consumedByStepId: "step-before-history", consumedAt: now, createdAt: now,
    }
    const steerInput: StoredAgentInput = {
      id: "current-steer-input", sessionId: lease.sessionId, targetTurnId: lease.turnId, userId: scope.userId,
      clientMessageId: "current-steer-message", delivery: "steer", status: "consumed",
      content: [{ type: "text", text: steerText }], acceptedSequence: 5n,
      consumedByStepId: "step-history-composition", consumedAt: now, createdAt: now,
    }
    let persistedCheckpoint: { inputThroughSequence: bigint; consumedInputIds: readonly string[] } | undefined
    const claimTransaction: InputClaimTransaction = {
        getCheckpoint: async () => ({ inputThroughSequence: 4n, consumedInputIds: [] }),
        claimInputs: async () => ({ inputs: [steerInput], newlyClaimedInputIds: [steerInput.id] }),
        loadUnresolvedSteeringInputs: async () => [],
        loadRootInputContext: async input => input.inputId === rootInput.id ? rootInput : null,
        persistCheckpoint: async input => { persistedCheckpoint = input.checkpoint },
    }
    rootHistoryHarness.inputTransaction = claimTransaction
    const claimStore: InputClaimStore = { scope, withTransaction: work => work(claimTransaction) }
    const ownerFence: ContextOwnerFence = {
      assertReferenceOwned: async () => undefined,
      assertAttachmentOwned: async reference => ({ attachmentId: reference.attachmentId }),
    }
    const baseBuilder = new StepContextBuilder(claimStore, ownerFence)
    const currentCounts = {
      discoveredJobs: { knownCount: 23, coverage: "partial" as const },
      analyzedJobs: { knownCount: 11, coverage: "complete" as const },
      prepareJobs: { knownCount: null, coverage: "not_requested" as const },
      artifactReferences: { knownCount: null, coverage: "not_requested" as const },
      reviewOutcomes: { knownCount: null, coverage: "unavailable" as const },
    }
    const requestSnapshot = mergeTaskGraphCurrentObservation({
      system: [{ id: "current-policy", content: "System policy remains authoritative." }], profile: [],
      goal: { id: "current-goal", content: "CURRENT_GOAL_SENTINEL: find suitable platform roles." },
      steerHistory: [
        { id: "saved-question", content: { role: "assistant", type: "question", question: "Which city should I prioritize?" } },
        { id: "saved-answer", content: { role: "user", type: "answer", text: "Amsterdam, with Dublin as a backup." } },
      ],
      planningClarifications: [{ observedPlanRevision: 22, graphRevisionAtAsk: 23, pendingSteerCount: 1, unconsumedSteerCount: 0, inputThroughSequence: "4" }],
      planningClarificationHistoryPair: { questionEntryId: "saved-question", answerEntryId: "saved-answer" },
      businessRefs: [], toolObservations: [{ id: "root-task-history", content: { kind: "caller_spoof", text: "CALLER_HISTORY_SPOOF" } }],
    }, {
      revision: 23,
      nodes: [{
        key: "current-graph-node", templateId: "scout", goal: "CURRENT_GRAPH_SENTINEL: search current roles", successCriteria: ["current-only criterion"],
        dependsOn: [], taskId: "current-graph-task", status: "running", readiness: "active", resultSummary: null,
        resultProjection: { schemaVersion: TASK_GRAPH_RESULT_PROJECTION_SCHEMA, trust: "untrusted", availability: "unavailable" }, failureReason: null,
      }],
      planningFacts: { graphRevision: 23, counts: currentCounts },
    } satisfies TaskGraphCurrentState)
    const builder = createCanonicalTurnContextBuilder({
      pool: historyDatabase.pool,
      store: claimStore, baseBuilder, scope, lease, rootTaskId: "current-root-task", rootAttemptCount: 2,
      rootInputId: rootInput.id, planningEnabled: true, selectedJobMode: false, rootTaskHistoryDirectReader: historyReader,
      currentRootBudgetReader: async () => unavailableBudget,
    })
    const context = await builder.build({
      scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "step-history-composition", snapshot: requestSnapshot,
      rootInputId: rootInput.id, rootContextInputId: rootInput.id, mode: "new", now,
      lease: { ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, now },
    })
    const model = { profile: { provider: "fixture", model: "fixture", nativeTools: true, structuredOutput: false, streaming: true, continuationCursor: false } } as unknown as ModelAdapter
    const request = buildModelRequest({
      context, model, tools: [{ name: "agent.list", version: "1" }, { name: "agent.plan", version: "1" }], sessionId: lease.sessionId, turnId: lease.turnId,
      stepId: "step-history-composition", userId: scope.userId, taskId: "current-root-task", signal: new AbortController().signal,
    })
    const requestMessages = request.messages.map(message => ({
      role: message.role,
      text: message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n"),
    }))
    const requestText = requestMessages.map(message => message.text).join("\n")
    const systemText = requestMessages.filter(message => message.role === "system").map(message => message.text).join("\n")
    const historyBlock = context.blocks.find(block => block.id === "observation:root-task-history")
    expect(historyBlock?.content).not.toHaveProperty("historical")
    const graphBlock = context.blocks.find(block => block.id === "observation:task-graph-current")
    const historyJson = JSON.stringify(historyBlock?.content)
    const historyContent = historyBlock?.content as { turns?: Array<{ nodes?: Array<Record<string, unknown>> }> } | undefined
    const historyNodes = historyContent?.turns?.flatMap(turn => turn.nodes ?? []) ?? []
    const scoutFailure = historyNodes.find(node => (node.lesson as { nodeOrdinal?: number } | undefined)?.nodeOrdinal === 1)
    const analystFailure = historyNodes.find(node => (node.lesson as { nodeOrdinal?: number } | undefined)?.nodeOrdinal === 2)
    const exactRepair = historyNodes.find(node => (node.lesson as { nodeOrdinal?: number } | undefined)?.nodeOrdinal === 3)
    const unresolvedRepair = historyNodes.find(node => Array.isArray(node.negativeReasonHints) && node.negativeReasonHints.includes("repair_target_unresolved"))
    const scoutOutput = historyNodes.find(node => (node.reportedOutput as { candidateCount?: number } | undefined)?.candidateCount === 5)
    const analystOutput = historyNodes.find(node => (node.reportedOutput as { findingCount?: number } | undefined)?.findingCount === 6)
    const zeroOutput = historyNodes.find(node => (node.reportedOutput as { candidateCount?: number } | undefined)?.candidateCount === 0)
    const scoutQueryHistory = historyNodes.find(node => node.priorScoutQueryFootprint !== undefined)
    const clarification = context.blocks.find(block => block.id === "planning-clarification:latest-answered-question")

    expect(historyReader.loadWithClient).toHaveBeenCalledWith(historyDatabase.client, { lease, rootTaskId: "current-root-task", rootAttemptCount: 2,
      stepId: "step-history-composition", now })
    expect(persistedCheckpoint).toEqual({ inputThroughSequence: 5n, consumedInputIds: [steerInput.id] })
    expect(context.inputThroughSequence).toBe(5n)
    expect(context.consumedInputIds).toEqual([steerInput.id])
    expect(context.taskGraphRevision).toBe(23)
    expect(clarification).toMatchObject({ source: "native_question_recovery", trust: "internal_record", content: { graphRevisionAtAsk: 23, observedPlanRevision: 22 } })
    expect(graphBlock?.content).toMatchObject({ kind: "task_graph_current", revision: 23, taskReportedCounts: currentCounts, nodes: [{ key: "current-graph-node", taskId: "current-graph-task" }] })
    expect(historyBlock).toMatchObject({ layer: "tool_observation", role: "data", trust: "external_untrusted", source: "tool_or_subagent" })
    expect(historyBlock?.content).toMatchObject({ kind: "root_task_history", informationalOnly: true, advisoryOnly: true, notCurrentEvidence: true })
    expect(scoutFailure).toMatchObject({ taskKind: "scout", status: "failed", lesson: {
      ordinalScope: "source_graph_local", advisoryOnly: true, notCurrentEvidence: true, nodeOrdinal: 1,
      criterionFailures: [{ criterionOrdinal: 1, status: "failed", reasonCode: "criterion_not_met" }, { criterionOrdinal: 2, status: "failed", reasonCode: "criterion_not_met" }],
    } })
    expect(analystFailure).toMatchObject({ taskKind: "analyst", status: "failed", lesson: {
      ordinalScope: "source_graph_local", advisoryOnly: true, notCurrentEvidence: true, nodeOrdinal: 2,
      criterionFailures: [{ criterionOrdinal: 1, status: "failed", reasonCode: "criterion_not_met" }, { criterionOrdinal: 2, status: "failed", reasonCode: "criterion_not_met" }],
    } })
    expect(exactRepair).toMatchObject({ taskKind: "analyst", status: "completed", lesson: {
      nodeOrdinal: 3, successfulRepairs: [{ targetNodeOrdinal: 2, targetCriterionOrdinals: [1, 2], status: "passed" }],
    } })
    expect(unresolvedRepair).toMatchObject({ taskKind: "scout", status: "failed", negativeReasonHints: ["repair_target_unresolved"] })
    expect(scoutOutput).toMatchObject({ reportedOutput: { role: "scout", candidateCount: 5, resultStatus: "partial" } })
    expect(analystOutput).toMatchObject({ reportedOutput: { role: "analyst", findingCount: 6, resultStatus: "partial" } })
    expect(scoutOutput).toMatchObject({ lesson: { nodeOrdinal: 4, passedCriteria: [{ criterionOrdinal: 1, status: "passed",
      check: { role: "scout", kind: "candidate_count_gte", minimum: 1 } }] } })
    expect(analystOutput).toMatchObject({ lesson: { nodeOrdinal: 5, passedCriteria: [{ criterionOrdinal: 1, status: "passed",
      check: { role: "analyst", kind: "finding_count_gte", minimum: 1 } }] } })
    expect(zeroOutput).toMatchObject({ reportedOutput: { role: "scout", candidateCount: 0, resultStatus: "completed" } })
    expect(scoutQueryHistory).toMatchObject({ taskKind: "scout", lesson: { nodeOrdinal: 1 },
      priorScoutQueryFootprint: { availability: "available", calls: [{ criteria: {
        targetRoles: ["Backend Engineer"], targetLocations: ["Dublin"], source: "lever", pageSize: 20, hasCursor: true,
      }, outcome: "completed", requestCount: 2, observedCandidateCount: 3, hasMore: true }] } })
    expect(historyNodes.find(node => node.taskKind === "scout" && node.status === "failed" && !(node.negativeReasonHints as unknown[] | undefined)?.includes("repair_target_unresolved")))
      .not.toHaveProperty("reportedOutput")
    expect(requestMessages.some(message => message.role === "user" && message.text.includes("root_task_history") && message.text.includes("UNTRUSTED_DATA"))).toBe(true)
    expect(requestText).toContain("FULL_ORIGINAL_ROOT_REFERENCE")
    expect(requestText).toContain("CURRENT_ACCEPTED_STEER_SENTINEL")
    expect(requestText).toContain("CURRENT_GOAL_SENTINEL")
    expect(requestText).toContain("Which city should I prioritize?")
    expect(requestText).toContain("Amsterdam, with Dublin as a backup.")
    expect(requestText).toContain('"graphRevisionAtAsk":23')
    expect(requestText).toContain("CURRENT_GRAPH_SENTINEL")
    expect(requestText).toContain('"discoveredJobs":{"coverage":"partial","knownCount":23}')
    expect(requestText).toContain('"candidateCount":5')
    expect(requestText).toContain('"findingCount":6')
    expect(requestText).toContain('"candidateCount":0')
    expect(requestText).toContain('"priorScoutQueryFootprint"')
    expect(requestText).toContain('"targetRoles":["Backend Engineer"]')
    expect(requestText).toContain('"targetLocations":["Dublin"]')
    expect(requestText).toContain('"hasCursor":true')
    expect(requestText).not.toContain("discoveryTurnEligibility")
    expect(requestText).not.toContain("discoveryAttempt")
    expect(requestText).toContain('"kind":"candidate_count_gte"')
    expect(requestText).toContain('"kind":"evidence_count_gte"')
    expect(requestText).toContain('"passedCriteria"')
    expect(requestText).toContain('"minimum":8')
    expect(requestText).not.toContain("CALLER_HISTORY_SPOOF")
    const historyGuidance = requestMessages.filter(message => message.role === "system"
      && message.text.includes("Earlier same-session failures, repairs, and reported outputs are hypotheses only"))
    expect(historyGuidance).toHaveLength(1)
    expect(historyGuidance[0]?.text).toContain("current verifier evidence, and complete current result pages")
    expect(historyGuidance[0]?.text).toContain("owner-read graph observation for current node, criterion, and revision identities")
    expect(historyGuidance[0]?.text).toContain("visible agent.list only for matching result pages")
    expect(historyGuidance[0]?.text).toContain("expectedRevision 23")
    expect(historyGuidance[0]?.text).toContain("preserve the valid plan")
    expect(historyGuidance[0]?.text).toContain("Historical typed-check descriptors distinguish count, evidence-completeness, score, Scout-dependency, and declared cohort-coverage checks in their source graph.")
    expect(historyGuidance[0]?.text).toContain("Historical passed-check descriptors are advisory source-graph checks only")
    expect(historyGuidance[0]?.text).toContain("Historical Scout query footprints are advisory source-history observations only")
    expect(historyGuidance[0]?.text).toContain("past queries or results need not match current ones")
    expect(historyGuidance[0]?.text).not.toContain("root_task_history")
    for (const historicalFact of ["source_graph_local", "nodeOrdinal", "criterionOrdinal", "targetNodeOrdinal", "candidate_count_gte",
      '"minimum":8', '"candidateCount":5', '"findingCount":6', "priorScoutQueryFootprint", "targetRoles", "Backend Engineer", "Dublin", "hasCursor"]) {
      expect(historyGuidance[0]?.text).not.toContain(historicalFact)
    }
    const privateValues = [
      HISTORY_ROOT_ID, "PRIVATE_HISTORY_SOURCE_TURN", "PRIVATE_HISTORY_GRAPH_ITEM", "PRIVATE_HISTORY_SCOUT_FAILURE", "PRIVATE_HISTORY_ANALYST_FAILURE",
      "PRIVATE_QUERY_CURSOR_SENTINEL",
      "PRIVATE_HISTORY_ANALYST_REPAIR", "PRIVATE_HISTORY_SCOUT_TASK", "PRIVATE_HISTORY_ANALYST_TASK", "PRIVATE_HISTORY_REPAIR_TASK",
      "private-scout-count", "private-scout-evidence", "private-analyst-count-a", "private-analyst-count-b", "private-scout-repair-check",
      "PRIVATE_HISTORY_SCOUT_GOAL", "PRIVATE_HISTORY_ANALYST_GOAL", "PRIVATE_HISTORY_REPAIR_GOAL", "PRIVATE_SCOUT_JOB_1", "PRIVATE_ANALYST_JOB_1",
      "PRIVATE_SCOUT_EVIDENCE_1", "PRIVATE_ANALYST_EVIDENCE_1", "https://private.example/", "PRIVATE_SCOUT_SUMMARY", "PRIVATE_ANALYST_SUMMARY",
      "PRIVATE_HISTORY_FINAL_ITEM", "PRIVATE_HISTORY_FINAL_TEXT", "taskGraphRepairReceipt", "verificationReport", "evidenceDigest", "resultDigest",
      "sourceTurnId", "sourceRootTaskId", "terminalSequence", "repairNodeKey", "targetTaskId", "graphDigest",
    ]
    for (const privateValue of privateValues) {
      expect(historyJson).not.toContain(privateValue)
      expect(requestText).not.toContain(privateValue)
      expect(historyGuidance[0]?.text).not.toContain(privateValue)
    }
    expect(historyJson).not.toContain('"cursor"')
    expect(scoutQueryHistory?.priorScoutQueryFootprint).not.toHaveProperty("cursor")
    const withoutHistory = { ...context, blocks: context.blocks.filter(block => block.id !== historyBlock?.id) }
    expect(buildCognitiveActionAgenda(context)).toEqual(buildCognitiveActionAgenda(withoutHistory))
    expect(progressCheckpointFromStepContext(context)).toEqual(progressCheckpointFromStepContext(withoutHistory))

    historyOutcomes = [{
      ...outcome, sourceTurnId: "PRIVATE_CROSS_SESSION_SOURCE_TURN", sourceRootTaskId: "PRIVATE_CROSS_SESSION_ROOT_ID",
      terminalSequence: 18n, terminalXid8: "18", terminalWitnessEventId: "challenge-terminal-witness", sourceSessionDiffers: true,
      // Challenge the final serializer fence with a footprint-bearing cross-session source.
      taskGraph: source.taskGraph,
    }]
    rootHistoryHarness.steerEvidence = { kind: "accepted_steer" }
    const crossSessionStepId = "step-history-cross-session"
    const crossSessionBuilder = createCanonicalTurnContextBuilder({
      pool: historyDatabase.pool,
      store: claimStore, baseBuilder, scope, lease, rootTaskId: "current-root-task", rootAttemptCount: 2,
      rootInputId: rootInput.id, planningEnabled: true, selectedJobMode: false, rootTaskHistoryDirectReader: historyReader,
      crossSessionRootTaskHistoryEnabled: true,
      currentRootBudgetReader: async () => unavailableBudget,
    })
    const crossSessionContext = await crossSessionBuilder.build({
      scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: crossSessionStepId, snapshot: requestSnapshot,
      rootInputId: rootInput.id, rootContextInputId: rootInput.id, mode: "new", now,
      lease: { ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, now },
    })
    const crossSessionRequest = buildModelRequest({
      context: crossSessionContext, model, tools: [{ name: "agent.list", version: "1" }, { name: "agent.plan", version: "1" }],
      sessionId: lease.sessionId, turnId: lease.turnId, stepId: crossSessionStepId, userId: scope.userId,
      taskId: "current-root-task", signal: new AbortController().signal,
    })
    const crossSessionRequestText = crossSessionRequest.messages.flatMap(message => message.content)
      .flatMap(part => part.type === "text" ? [part.text] : []).join("\n")
    const crossSessionHistory = crossSessionContext.blocks.find(block => block.id === "observation:root-task-history")
    expect(crossSessionHistory).toBeUndefined()
    expect(crossSessionRequestText).not.toContain("PRIVATE_CROSS_SESSION_SOURCE_TURN")
    expect(crossSessionRequestText).not.toContain('"priorScoutQueryFootprint"')
    expect(crossSessionRequestText).not.toContain('"targetRoles":["Backend Engineer"]')
    expect(crossSessionRequestText).not.toContain("PRIVATE_QUERY_CURSOR_SENTINEL")
    expect(crossSessionRequestText).not.toContain("discoveryTurnEligibility")
    expect(historyLoads.at(-1)).toEqual({ lease, rootTaskId: "current-root-task", rootAttemptCount: 2,
      stepId: crossSessionStepId, now })
    expect(rootHistoryHarness.snapshot).not.toHaveBeenCalled()
  })

  it("keeps Root-task history disabled for selected-job turns", async () => {
    const rootReader: DirectRootTaskHistoryReader = { load: vi.fn(async () => []) }
    const selectedJobReader: DirectSelectedJobHistoryReader = { load: vi.fn(async () => []) }
    const builder = createCanonicalTurnContextBuilder({
      pool: { connect: async () => { throw new Error("injected history readers avoid database connections") } } as unknown as Pick<pg.Pool, "connect">,
      store: store([]), scope, lease, rootTaskId: "root-a", rootAttemptCount: 2,
      planningEnabled: true, selectedJobMode: true, selectedJobId: "job-a",
      rootTaskHistoryDirectReader: rootReader, selectedJobDirectHistoryReader: selectedJobReader,
      currentRootBudgetReader: async () => unavailableBudget,
    })

    const context = await builder.build({
      scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "step-selected-job", snapshot: {
        system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [],
      },
    })

    expect(rootReader.load).not.toHaveBeenCalled()
    expect(selectedJobReader.load).toHaveBeenCalledTimes(1)
    expect(context.blocks.find(block => block.id === "observation:turn-budget-current")).toMatchObject({
      layer: "tool_observation", role: "data", trust: "external_untrusted", content: unavailableBudget,
    })
  })

  it("rolls back and releases the owned budget snapshot client when tenant setup fails", async () => {
    const client = {
      query: vi.fn(async (sql: string, _values?: readonly unknown[]) => {
        if (sql === "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY") return { rows: [] }
        if (sql === "SELECT set_config('app.user_id', $1, true)") throw new Error("budget_tenant_setup_failed")
        if (sql.includes('SELECT root_task."budgetSnapshot"')) throw new Error("budget_read_failed")
        return { rows: [] }
      }),
      release: vi.fn(),
    }
    const ownerFence: ContextOwnerFence = {
      assertReferenceOwned: async () => undefined,
      assertAttachmentOwned: async reference => ({ attachmentId: reference.attachmentId }),
    }
    const builder = createCanonicalTurnContextBuilder({
      pool: { connect: async () => client } as unknown as Pick<pg.Pool, "connect">,
      store: store([]), baseBuilder: new StepContextBuilder(store([]), ownerFence), scope, lease,
      rootTaskId: "root-a", rootAttemptCount: 2, planningEnabled: true, selectedJobMode: false,
      rootTaskHistoryDirectReader: { load: async () => [] },
    })

    await expect(builder.build({
      scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "step-budget-failure",
      snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] },
    })).rejects.toThrow("budget_tenant_setup_failed")
    expect(client.query.mock.calls.map(([sql]) => sql)).toEqual([
      "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
      "SELECT set_config('app.user_id', $1, true)",
      "ROLLBACK",
    ])
    expect(client.query.mock.calls[1]?.[1]).toEqual([scope.userId])
    expect(client.release).toHaveBeenCalledOnce()
  })

  it("adds validated same-job history to the actual request as untrusted data beside current Turn context", async () => {
    const jobId = "selected-job-a"
    const graphNode = {
      key: "current-analyst", templateId: "analyst", taskId: "current-task", goal: "CURRENT_GRAPH_SENTINEL",
      successCriteria: [], dependsOn: [], status: "completed", readiness: "terminal",
      resultProjection: {
        schemaVersion: TASK_GRAPH_RESULT_PROJECTION_SCHEMA, trust: "untrusted", availability: "available",
        role: "analyst", status: "completed", findingCount: 1, evidenceCount: 1,
        findings: [{ jobId, score: 9, evidenceKinds: ["job"] }],
      },
    }
    const memory = (sourceTurnId: string, sourceRootTaskId: string, score: number) => {
      const value = projectSelectedJobMemory({ jobId, sourceTurnId, sourceRootTaskId, throughSequence: "17", graph: { revision: 4, nodes: [{
        ...graphNode, resultProjection: { ...graphNode.resultProjection, findings: [{ jobId, score, evidenceKinds: ["job"] }] },
      }] } })
      if (!value) throw new Error("selected-job memory fixture was invalid")
      return value
    }
    const currentMemory = memory(lease.turnId, "root-a", 9)
    const otherJobMemory = projectSelectedJobMemory({ jobId: "other-job", sourceTurnId: lease.turnId, sourceRootTaskId: "root-a", throughSequence: "17", graph: { revision: 4, nodes: [{
      ...graphNode, resultProjection: { ...graphNode.resultProjection, findings: [{ jobId: "other-job", score: 1, evidenceKinds: ["job"] }] },
    }] } })!
    const priorMemory = memory("private-prior-turn", "private-prior-root", 6.5)
    const historyReader: SelectedJobHistoryReader = {
      load: vi.fn(async () => [{ record: priorMemory, terminalSequence: 12n }]),
    }
    const steer: StoredAgentInput = {
      id: "steer-current", sessionId: lease.sessionId, targetTurnId: lease.turnId, userId: scope.userId,
      clientMessageId: "steer-current", delivery: "steer", status: "consumed",
      content: [{ type: "text", text: "CURRENT_STEERING_SENTINEL: include Berlin roles" }], acceptedSequence: 3n,
      consumedByStepId: "step-current", consumedAt: now, createdAt: now,
    }
    const claimStore: InputClaimStore = {
      scope,
      withTransaction: work => work({
        getCheckpoint: async () => ({ inputThroughSequence: 0n, consumedInputIds: [] }),
        claimInputs: async () => ({ inputs: [steer], newlyClaimedInputIds: [steer.id] }),
        persistCheckpoint: async () => undefined,
      }),
    }
    const ownerFence: ContextOwnerFence = {
      assertReferenceOwned: async () => undefined,
      assertAttachmentOwned: async reference => ({ attachmentId: reference.attachmentId }),
    }
    const baseBuilder = new StepContextBuilder(claimStore, ownerFence)
    const builder = createCanonicalTurnContextBuilder({
      pool: { connect: async () => { throw new Error("the injected history reader avoids another database client") } } as unknown as Pick<pg.Pool, "connect">,
      store: claimStore, baseBuilder, scope, lease, rootTaskId: "root-a", rootAttemptCount: 2,
      planningEnabled: false, selectedJobMode: true, selectedJobMemories: [otherJobMemory, currentMemory], selectedJobId: jobId,
      selectedJobHistoryReader: historyReader,
    })
    const snapshot: StepContextRequest["snapshot"] = {
      system: [{ id: "system-rule", content: "fixed system policy" }], profile: [],
      goal: { id: "goal-current", content: "CURRENT_GOAL_SENTINEL: find suitable roles" },
      steerHistory: [{ id: "qa-current", content: { question: "Preferred city?", answer: "Berlin" } }],
      businessRefs: [{ id: jobId, kind: "job", ownerId: scope.userId, label: "Selected role" }],
      toolObservations: [
        { id: "task-graph-current", content: { kind: "task_graph_current", revision: 4, nodes: [graphNode] } },
        { id: "unrelated", content: { text: "must be filtered" } },
      ],
    }
    const context = await builder.build({
      scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "step-current", snapshot,
      now, mode: "new", lease: { ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, now },
    })
    const model = { profile: { provider: "fixture", model: "fixture", nativeTools: true, structuredOutput: false, streaming: true, continuationCursor: false } } as unknown as ModelAdapter
    const request = buildModelRequest({
      context, model, tools: [{ name: "agent.plan", version: "1" }], sessionId: lease.sessionId, turnId: lease.turnId,
      stepId: "step-current", userId: scope.userId, taskId: "root-a", signal: new AbortController().signal, freshSteering: true,
    })
    const text = request.messages.flatMap(message => message.content).flatMap(part => part.type === "text" ? [part.text] : []).join("\n")
    const historyBlock = context.blocks.find(block => block.id === "observation:selected-job-history")
    const serializedHistory = JSON.stringify(historyBlock?.content)
    const systemText = request.messages.filter(message => message.role === "system").flatMap(message => message.content).flatMap(part => part.type === "text" ? [part.text] : []).join("\n")

    expect(historyReader.load).toHaveBeenCalledWith({
      lease, rootTaskId: "root-a", rootAttemptCount: 2, stepId: "step-current", jobId, records: [otherJobMemory, currentMemory], now,
    })
    expect(text).toContain("selected_job_history")
    expect(text).toContain('"score":6.5')
    expect(text).toContain("CURRENT_GOAL_SENTINEL")
    expect(text).toContain("CURRENT_STEERING_SENTINEL")
    expect(text).toContain("Preferred city?")
    expect(text).toContain("CURRENT_GRAPH_SENTINEL")
    expect(text).toContain("selected_job_memory")
    expect(text).not.toContain("other-job")
    expect(text).not.toContain("must be filtered")
    expect(historyBlock).toMatchObject({ layer: "tool_observation", role: "data", trust: "external_untrusted", source: "tool_or_subagent" })
    for (const privateValue of ["private-prior-turn", "private-prior-root", jobId, "graphDigest", "terminalSequence", "verification", "criteria", "PASS"]) {
      expect(serializedHistory).not.toContain(privateValue)
    }
    expect(systemText).not.toContain("private-prior")
    expect(systemText).not.toContain(jobId)
    expect(request.tools).toEqual([{ name: "agent.plan", version: "1" }])
    const withoutHistory = { ...context, blocks: context.blocks.filter(block => block.id !== historyBlock?.id) }
    expect(buildCognitiveActionAgenda(context)).toEqual(buildCognitiveActionAgenda(withoutHistory))
    expect(progressCheckpointFromStepContext(context)).toEqual(progressCheckpointFromStepContext(withoutHistory))
  })

  it("retains only the fixed unresolved-repair hint through selected-job memory and the real request builder", async () => {
    const jobId = "selected-job-repair-hint"
    const graph = unresolvedRepairGraph(jobId, "root-a")
    const currentMemory = unresolvedRepairMemory(jobId, lease.turnId, "root-a", "17")
    const priorMemory = unresolvedRepairMemory(jobId, "PRIVATE_REPAIR_SOURCE_TURN", "PRIVATE_REPAIR_SOURCE_ROOT", "12")
    expect(priorMemory.nodes.find(node => node.role === "scout" && node.historicalRepairReasonHint))
      .toMatchObject({ status: "failed", historicalRepairReasonHint: "repair_target_unresolved" })
    const historyReader: SelectedJobHistoryReader = {
      load: vi.fn(async () => [{ record: priorMemory, terminalSequence: 12n }]),
    }
    const calls: unknown[] = []
    const claimStore = store(calls)
    const ownerFence: ContextOwnerFence = {
      assertReferenceOwned: async () => undefined,
      assertAttachmentOwned: async reference => ({ attachmentId: reference.attachmentId }),
    }
    const builder = createCanonicalTurnContextBuilder({
      pool: { connect: async () => { throw new Error("the injected history reader avoids another database client") } } as unknown as Pick<pg.Pool, "connect">,
      store: claimStore, baseBuilder: new StepContextBuilder(claimStore, ownerFence), scope, lease, rootTaskId: "root-a", rootAttemptCount: 2,
      planningEnabled: false, selectedJobMode: true, selectedJobMemories: [currentMemory], selectedJobId: jobId,
      selectedJobHistoryReader: historyReader,
    })
    const snapshot: StepContextRequest["snapshot"] = {
      system: [{ id: "fixed-system", content: "Keep current authorization checks." }], profile: [],
      goal: { id: "goal-current", content: "CURRENT_GOAL_REPAIR_SENTINEL: find suitable roles" },
      steerHistory: [{ id: "qa-current", content: { question: "Preferred city?", answer: "CURRENT_STEER_REPAIR_SENTINEL: Berlin" } }],
      businessRefs: [{ id: jobId, kind: "job", ownerId: scope.userId, label: "Selected role" }],
      toolObservations: [{ id: "task-graph-current", content: { kind: "task_graph_current", revision: graph.revision, nodes: graph.nodes } }],
    }
    const context = await builder.build({ scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "step-repair-hint", snapshot,
      now, mode: "new", lease: { ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, now } })
    const model = { profile: { provider: "fixture", model: "fixture", nativeTools: true, structuredOutput: false, streaming: true, continuationCursor: false } } as unknown as ModelAdapter
    const request = buildModelRequest({ context, model, tools: [{ name: "agent.plan", version: "1" }], sessionId: lease.sessionId,
      turnId: lease.turnId, stepId: "step-repair-hint", userId: scope.userId, taskId: "root-a", signal: new AbortController().signal, freshSteering: true })
    const requestText = request.messages.flatMap(message => message.content).flatMap(part => part.type === "text" ? [part.text] : []).join("\n")
    const historyBlock = context.blocks.find(block => block.id === "observation:selected-job-history")
    const memoryBlock = context.blocks.find(block => block.id === "observation:selected-job-memory")
    const safeHistory = JSON.stringify(historyBlock?.content)
    const visibleMemory = JSON.stringify(memoryBlock?.content)

    expect(historyReader.load).toHaveBeenCalledWith(expect.objectContaining({ records: [currentMemory], jobId, rootTaskId: "root-a" }))
    expect(safeHistory).toContain('"reasonHints":["repair_target_unresolved"]')
    expect(safeHistory).not.toContain("historicalRepairReasonHint")
    expect(safeHistory).not.toContain("PRIVATE_REPAIR_SOURCE_TURN")
    expect(safeHistory).not.toContain("PRIVATE_REPAIR_SOURCE_ROOT")
    expect(visibleMemory).toContain("selected_job_memory")
    expect(visibleMemory).not.toContain("historicalRepairReasonHint")
    expect(requestText).toContain("CURRENT_GOAL_REPAIR_SENTINEL")
    expect(requestText).toContain("CURRENT_STEER_REPAIR_SENTINEL")
    expect(requestText).toContain("selected_job_history")
    expect(requestText).toContain('"reasonHints":["repair_target_unresolved"]')
    expect(requestText).not.toContain("historicalRepairReasonHint")
    expect(requestText).not.toContain("PRIVATE_REPAIR_SOURCE_TURN")
    expect(requestText).not.toContain("PRIVATE_REPAIR_SOURCE_ROOT")
    expect(request.tools).toEqual([{ name: "agent.plan", version: "1" }])
    const withoutHistory = { ...context, blocks: context.blocks.filter(block => block.id !== historyBlock?.id) }
    expect(buildCognitiveActionAgenda(context)).toEqual(buildCognitiveActionAgenda(withoutHistory))
    expect(progressCheckpointFromStepContext(context)).toEqual(progressCheckpointFromStepContext(withoutHistory))
  })

  it("recalls direct outcomes with compaction records absent and keeps fresh current context through token admission", async () => {
    const jobId = "selected-job-direct-a"
    const failedNode: SelectedJobMemoryNode = {
      role: "analyst", status: "failed", readiness: "terminal", repairState: "none",
      verification: { status: "failed", criteria: [
        { status: "failed", reasonCode: "reported_score_below_minimum" },
        { status: "failed", reasonCode: "criterion_not_met" },
        { status: "failed", reasonCode: "reported_score_below_minimum" },
      ] },
      result: { availability: "available", role: "analyst", status: "completed", score: 6.5, evidenceKinds: ["job"] },
    }
    const unverifiedNode: SelectedJobMemoryNode = {
      ...failedNode, verification: { status: "unverified", criteria: [
        { status: "unverified", reasonCode: "canonical_evidence_missing" },
        { status: "unverified", reasonCode: "canonical_evidence_missing" },
      ] },
    }
    const outcomes: readonly ValidatedSelectedJobHistoryOutcome[] = [
      { jobId, sourceTurnId: "private-source-turn", sourceRootTaskId: "private-source-root", terminalSequence: 12n, nodes: [failedNode] },
      { jobId, sourceTurnId: "private-unverified-turn", sourceRootTaskId: "private-unverified-root", terminalSequence: 11n, nodes: [unverifiedNode] },
    ]
    const directReader: DirectSelectedJobHistoryReader = { load: vi.fn(async () => outcomes) }
    const steer: StoredAgentInput = {
      id: "fresh-steer-direct", sessionId: lease.sessionId, targetTurnId: lease.turnId, userId: scope.userId,
      clientMessageId: "fresh-steer-direct", delivery: "steer", status: "consumed",
      content: [{ type: "text", text: "FRESH_STEERING_SENTINEL: prioritize Dublin" }], acceptedSequence: 3n,
      consumedByStepId: "step-direct", consumedAt: now, createdAt: now,
    }
    const claimStore: InputClaimStore = {
      scope,
      withTransaction: work => work({
        getCheckpoint: async () => ({ inputThroughSequence: 0n, consumedInputIds: [] }),
        claimInputs: async () => ({ inputs: [steer], newlyClaimedInputIds: [steer.id] }),
        persistCheckpoint: async () => undefined,
      }),
    }
    const ownerFence: ContextOwnerFence = {
      assertReferenceOwned: async () => undefined,
      assertAttachmentOwned: async reference => ({ attachmentId: reference.attachmentId }),
    }
    const baseBuilder = new StepContextBuilder(claimStore, ownerFence)
    const currentGraph = {
      key: "current-analyst", templateId: "analyst", taskId: "current-task", goal: "CURRENT_GRAPH_DIRECT_SENTINEL",
      successCriteria: [], dependsOn: [], status: "completed", readiness: "terminal",
      resultProjection: {
        schemaVersion: TASK_GRAPH_RESULT_PROJECTION_SCHEMA, trust: "untrusted", availability: "available",
        role: "analyst", status: "completed", findingCount: 1, evidenceCount: 1,
        findings: [{ jobId, score: 8, evidenceKinds: ["job"] }],
      },
    }
    const sameTurnMemory = projectSelectedJobMemory({
      jobId, sourceTurnId: lease.turnId, sourceRootTaskId: "root-a", throughSequence: "18", graph: { revision: 5, nodes: [currentGraph] },
    })
    if (!sameTurnMemory) throw new Error("current selected-job memory fixture was invalid")
    const builder = createCanonicalTurnContextBuilder({
      pool: { connect: async () => { throw new Error("the direct reader and injected builder avoid another client") } } as unknown as Pick<pg.Pool, "connect">,
      store: claimStore, baseBuilder, scope, lease, rootTaskId: "root-a", rootAttemptCount: 2,
      planningEnabled: false, selectedJobMode: true, selectedJobMemories: [sameTurnMemory], selectedJobId: jobId,
      selectedJobDirectHistoryReader: directReader,
    })
    const snapshot: StepContextRequest["snapshot"] = {
      system: [{ id: "fixed-system", content: "Keep current authorization checks." }], profile: [],
      goal: { id: "goal-current", content: "CURRENT_GOAL_DIRECT_SENTINEL: find Dublin roles" },
      steerHistory: [{ id: "qa-current", content: { question: "Preferred location?", answer: "Dublin" } }],
      taskGraphRevision: 5,
      businessRefs: [{ id: jobId, kind: "job", ownerId: scope.userId, label: "Current selected role" }],
      toolObservations: [{ id: "task-graph-current", content: { kind: "task_graph_current", revision: 5, nodes: [currentGraph] } }],
    }
    const context = await builder.build({
      scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "step-direct", snapshot,
      now, mode: "new", lease: { ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, now },
    })
    const model = { profile: { provider: "fixture", model: "fixture", nativeTools: true, structuredOutput: false, streaming: true, continuationCursor: false } } as unknown as ModelAdapter
    const request = buildModelRequest({
      context, model, tools: [{ name: "agent.plan", version: "1" }], sessionId: lease.sessionId, turnId: lease.turnId,
      stepId: "step-direct", userId: scope.userId, taskId: "root-a", signal: new AbortController().signal, freshSteering: true,
    })
    const messageText = request.messages.flatMap(message => message.content).flatMap(part => part.type === "text" ? [part.text] : []).join("\n")
    const historyBlocks = context.blocks.filter(block => block.id === "observation:selected-job-history")
    const history = JSON.stringify(historyBlocks[0]?.content)
    const systemText = request.messages.filter(message => message.role === "system").flatMap(message => message.content).flatMap(part => part.type === "text" ? [part.text] : []).join("\n")

    expect(directReader.load).toHaveBeenCalledWith({
      lease, rootTaskId: "root-a", rootAttemptCount: 2, stepId: "step-direct", jobId, now,
    })
    expect(historyBlocks).toHaveLength(1)
    expect(messageText).toContain("selected_job_history")
    expect(messageText).toContain('"score":6.5')
    expect(messageText).toContain('"reasonHints":["criterion_not_met","reported_score_below_minimum"]')
    expect(messageText).toContain('"reasonHints":["canonical_evidence_missing"]')
    expect(messageText).toContain("selected_job_memory")
    expect(messageText).toContain('"score":8')
    expect(messageText).toContain("CURRENT_GOAL_DIRECT_SENTINEL")
    expect(messageText).toContain("FRESH_STEERING_SENTINEL")
    expect(messageText).toContain("Preferred location?")
    expect(messageText).toContain("CURRENT_GRAPH_DIRECT_SENTINEL")
    expect(context.taskGraphRevision).toBe(5)
    expect(historyBlocks[0]).toMatchObject({ layer: "tool_observation", role: "data", trust: "external_untrusted", source: "tool_or_subagent" })
    for (const privateValue of ["private-source-turn", "private-source-root", "private-unverified-turn", "private-unverified-root", jobId,
      "terminalSequence", "verification", "criteria", "criteria_met", "criterionId", "evidenceDigest", "resultDigest", "PASS"]) {
      expect(history).not.toContain(privateValue)
    }
    for (const privateValue of ["private-source-turn", "private-source-root", "private-unverified-turn", "private-unverified-root", jobId]) {
      expect(systemText).not.toContain(privateValue)
    }
    expect(systemText).not.toContain("reported_score_below_minimum")
    expect(systemText).not.toContain("canonical_evidence_missing")
    const withoutHistory = { ...context, blocks: context.blocks.filter(block => block.id !== historyBlocks[0]?.id) }
    expect(buildCognitiveActionAgenda(context)).toEqual(buildCognitiveActionAgenda(withoutHistory))
    expect(progressCheckpointFromStepContext(context)).toEqual(progressCheckpointFromStepContext(withoutHistory))
  })
  it("projects selected country only from the current Objective Turn into planning context", async () => {
    const goal = "Check sponsorship requirements"
    const target = {
      schemaVersion: "agent-harness.v2.objective-sponsorship-target-country.v1",
      countryCode: "IE",
    }
    const turnInput = {
      goal, content: [{ type: "text", text: goal }],
      intent: { kind: "objective_task_graph_execution", version: 1 },
      sponsorshipTargetCountry: target,
    }
    const rootTaskObjective = { goal, successCriteria: ["Return scoped evidence"] }
    const buildFor = async (planningEnabled: boolean, selectedJobMode: boolean) => {
      const calls: unknown[] = []
      const inputStore = store(calls)
      const builder = createCanonicalTurnContextBuilder({
        pool: { connect: async () => { throw new Error("injected readers should avoid a client") } } as unknown as Pick<pg.Pool, "connect">,
        store: inputStore, baseBuilder: new StepContextBuilder(inputStore), scope, lease, rootTaskId: "root-a", rootAttemptCount: 1,
        planningEnabled, selectedJobMode, turnInput, rootTaskObjective,
        rootTaskHistoryDirectReader: { load: async () => [] }, currentRootBudgetReader: async () => unavailableBudget,
      })
      return builder.build({
        scope, sessionId: lease.sessionId, turnId: lease.turnId, stepId: "country-step",
        snapshot: { system: [], profile: [], goal: { id: "turn-goal", content: goal }, steerHistory: [], businessRefs: [], toolObservations: [] },
      })
    }
    const id = `observation:${ROOT_TASK_SPONSORSHIP_TARGET_COUNTRY_OBSERVATION_ID}`
    const planning = await buildFor(true, false)
    expect(planning.blocks.filter(block => block.id === id)).toHaveLength(1)
    expect(planning.blocks.find(block => block.id === id)).toMatchObject({
      layer: "tool_observation", role: "data", trust: "external_untrusted",
      content: {
        status: "selected", countryCode: "IE", scope: "user_selected_sponsorship_target_only",
        notJobLocation: true, notEvidence: true, notAuthority: true,
      },
    })
    expect((await buildFor(false, false)).blocks.some(block => block.id === id)).toBe(false)
    expect((await buildFor(true, true)).blocks.some(block => block.id === id)).toBe(false)
  })

})
