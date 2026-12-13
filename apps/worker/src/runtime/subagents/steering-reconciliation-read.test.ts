import { afterEach, describe, expect, it, vi } from "vitest"
import { redactSensitiveText } from "@jobcopilot/shared"
import { executionKey } from "../turns/turn-execution-types.js"
import type pg from "pg"
import { buildCognitiveActionAgenda } from "../turns/cognitive-action-agenda.js"
import { buildCognitiveAgendaReceipt } from "../turns/cognitive-agenda-receipt.js"
import type { StepContext } from "../context/step-context-builder.js"
import { acquireRootTaskHistoryChronologyLock } from "../context/root-task-history-chronology-witness.js"
import type { CanonicalApprovedApplicationSubmitResumeProof } from "../canonical-approved-application-submit-resume-proof.js"
import { createApprovedFillResumeTerminalStepDescriptor } from "../turns/approved-fill-resume-terminal-step.js"
import type { TaskGraphExecutionScope } from "./task-graph-command-port.js"
import {
  parseSteeringReconciliationReceipt,
  steeringReconciliationIdempotencyKey,
  STEERING_RECONCILIATION_SCHEMA_VERSION,
  STEERING_RECONCILIATION_SUPERSESSION_SCHEMA_VERSION,
  STEERING_RECONCILIATION_BRANCH_REPAIR_SCHEMA_VERSION,
  STEERING_RECONCILIATION_FAILED_BRANCH_REPAIR_SCHEMA_VERSION,
  STEERING_RECONCILIATION_OPERATIONAL_FAILURE_SCHEMA_VERSION,
  type SteeringReconciliationReceipt,
} from "./steering-reconciliation-contract.js"
import type { SteeringReconciliationHistoryEntry } from "./steering-reconciliation-history.js"
import { TASK_GRAPH_BRANCH_REPAIR_RELATION_SCHEMA_VERSION, parseTaskGraphBranchRepairRelation,
  taskGraphBranchRepairFingerprint, type TaskGraphBranchRepairCall } from "./task-graph-pg-branch-repair-relation.js"
import { taskGraphLifecycleKey, taskGraphProposalKey } from "./task-graph-snapshot.js"
import { taskGraphSupersessionProposalKey } from "./task-graph-pg-supersession.js"
import { TASK_GRAPH_FAILED_BRANCH_REPAIR_RELATION_SCHEMA_VERSION, parseTaskGraphFailedBranchRepairRelation,
  taskGraphFailedBranchRepairFingerprint } from "./task-graph-pg-failed-branch-relation.js"
import { TASK_GRAPH_OPERATIONAL_FAILED_BRANCH_RELATION_SCHEMA_VERSION, parseTaskGraphOperationalFailedBranchRelation,
  taskGraphOperationalFailedBranchFingerprint } from "./task-graph-pg-operational-failed-branch-relation.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { assertSessionTerminalAdmission, rebindApprovedFillRootForTerminalAdmission, revokeSessionTerminalAdmissionsForClient, SessionPauseRequestedError } from "../session-gate.js"
import { assertTerminalPlanningRootHasNoUnresolvedSteering } from "./pg-store-create.js"
import { assertNoUnresolvedSteering, readSteeringReconciliationState, readSteeringReconciliationStateForTerminal } from "./steering-reconciliation-read.js"

const historyOverride = vi.hoisted(() => ({ entries: null as readonly unknown[] | null }))
const { readClaim, readProof } = vi.hoisted(() => ({ readClaim: vi.fn(), readProof: vi.fn() }))
vi.mock("../turns/approved-fill-terminal-claim.js", () => ({ getApprovedFillTerminalClaim: readClaim }))
vi.mock("../canonical-approved-application-submit-resume-proof.js", async importOriginal => ({
  ...await importOriginal<typeof import("../canonical-approved-application-submit-resume-proof.js")>(),
  readCanonicalApprovedApplicationSubmitResumeProof: readProof,
}))
vi.mock("./steering-reconciliation-history.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./steering-reconciliation-history.js")>()
  return {
    ...actual,
    readSteeringReconciliationHistory: (...args: Parameters<typeof actual.readSteeringReconciliationHistory>) => {
      const entries = historyOverride.entries
      if (entries === null) return actual.readSteeringReconciliationHistory(...args)
      return (async function* () {
        for (const entry of entries) yield entry as SteeringReconciliationHistoryEntry
      })()
    },
  }
})

const scope: TaskGraphExecutionScope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
  stepId: "decision-step", turnLeaseOwner: "turn-owner", turnLeaseVersion: 1, parentLeaseOwner: "root-owner", parentAttemptCount: 1 }
const date = new Date("2026-10-01T00:00:00.000Z")
const agendaContext: StepContext = { schemaVersion: "agent-harness.v2", sessionId: scope.sessionId, turnId: scope.turnId, stepId: scope.stepId,
  inputThroughSequence: 20n, consumedInputIds: [], canonicalJson: "{}", blocks: [] }
function agendaPayload(stepId = scope.stepId, planRevision = 1) {
  const receipt = buildCognitiveAgendaReceipt({ sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId, stepId,
    agenda: { ...buildCognitiveActionAgenda({ ...agendaContext, stepId }), planRevision } })
  if (!receipt) throw new Error("agenda fixture should be valid")
  return receipt
}
function input(id: string, delivery: string, status: string, sequence: string, consumedByStepId: string | null) {
  return { id, clientMessageId: `${id}-message`, delivery, status, acceptedSequence: sequence, consumedByStepId,
    content: [{ type: "text", text: "steer" }], consumedAt: consumedByStepId ? date : null, cancelledAt: null }
}
function accepted(row: ReturnType<typeof input>, patch: Record<string, unknown> = {}) {
  return { ...row, acceptedType: "input.accepted", acceptedActor: "user", acceptedTaskId: null, acceptedCorrelationId: scope.turnId,
    acceptedItemId: `${row.id}-item`, acceptedItemType: "user_message", acceptedItemTaskId: null, acceptedItemStatus: "completed",
    acceptedEventCausationId: null, acceptedItemStepId: null,
    acceptedItemContent: { parts: row.content, clientMessageId: row.clientMessageId, source: "user", disposition: "steered" },
    acceptedEventSequence: row.acceptedSequence,
    acceptedPayload: { inputId: row.id, clientMessageId: redactSensitiveText(row.clientMessageId), delivery: row.delivery, source: "user", disposition: "steered" }, ...patch }
}
function fixture(options: { steerStatus?: string; steerConsumer?: string | null; source?: string; actor?: string; checkpointIds?: string[];
  cursor?: string; rootHint?: string | null; badItem?: boolean; badCorrelation?: boolean; laterDecision?: boolean; freshSteer?: boolean;
  goalOnlyWithoutOriginal?: boolean; originalInputId?: string; originalClientMessageId?: string; originalPayloadInputId?: unknown;
  workAdmissionDenied?: boolean; terminalFillEvidence?: boolean } = {}) {
  const currentScope = options.laterDecision ? { ...scope, stepId: "later-step" } : scope
  const originalClientMessageId = options.originalClientMessageId ?? "root-client-message"
  const root = input(options.originalInputId ?? "original-input", "steer", "consumed", "1", "origin-step")
  root.clientMessageId = originalClientMessageId
  const steer = input("steer-1", "steer", options.steerStatus ?? "consumed", "10", options.steerConsumer === undefined ? "origin-step" : options.steerConsumer)
  const event = accepted(steer, { acceptedActor: options.actor ?? "user", acceptedCorrelationId: options.badCorrelation ? "other-turn" : scope.turnId,
    acceptedItemContent: options.badItem ? { parts: [], clientMessageId: "other-message", source: "user", disposition: "steered" }
      : { parts: [{ type: "text", text: "steer" }], clientMessageId: steer.clientMessageId, source: options.source ?? "user", disposition: "steered" },
    acceptedPayload: { inputId: steer.id, clientMessageId: redactSensitiveText(steer.clientMessageId), delivery: "steer", source: options.source ?? "user", disposition: "steered" } })
  const originalEvent = accepted(root, options.originalPayloadInputId === undefined ? {} : { acceptedPayload: {
    inputId: options.originalPayloadInputId, clientMessageId: redactSensitiveText(root.clientMessageId), delivery: root.delivery, source: "user", disposition: "steered",
  } })
  const freshSteer = input("steer-2", "steer", "consumed", "15", "origin-step")
  const freshEvent = accepted(freshSteer)
  const sourceStep = { id: "origin-step", taskId: scope.rootTaskId, ordinal: 0, attempt: 1, status: "completed",
    inputThroughSequence: options.cursor ?? (options.freshSteer ? "15" : "10"), consumedInputIds: options.checkpointIds ?? ["original-input", "steer-1", ...(options.freshSteer ? ["steer-2"] : [])] }
  const decisionStep = { id: currentScope.stepId, taskId: scope.rootTaskId, ordinal: options.laterDecision ? 3 : 2, attempt: 1, status: "streaming",
    inputThroughSequence: "20", consumedInputIds: options.laterDecision ? [] : ["new-step-only"] }
  const historicStep = { id: "decision-step", taskId: scope.rootTaskId, ordinal: 1, attempt: 1, status: "completed", inputThroughSequence: "10" }
  const historicScope = { ...scope, stepId: historicStep.id }
  const historicCallId = "historic-reconcile-call"
  const historicKey = steeringReconciliationIdempotencyKey(historicScope, historicCallId)
  const historicStartKey = `${executionKey({ kind: "turn", userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId,
    rootTaskId: scope.rootTaskId, ownerId: scope.turnLeaseOwner, leaseVersion: scope.turnLeaseVersion, leaseExpiresAt: new Date(0) })}:event:tool-started:${historicCallId}`
  const historicReceipt = { schemaVersion: STEERING_RECONCILIATION_SCHEMA_VERSION, sessionId: scope.sessionId, turnId: scope.turnId,
    rootTaskId: scope.rootTaskId, stepId: historicStep.id, decision: "keep", observedRevision: 1, resultingRevision: 1,
    steerInputIds: ["steer-1"], inputCheckpoint: { throughSequence: "10" } }
  const historicEvent = { id: "historic-receipt", itemId: null, taskId: scope.rootTaskId, type: "agent.plan.reconciliation", actor: "orchestrator",
    correlationId: scope.turnId, causationId: historicStep.id, sequence: "30", idempotencyKey: historicKey, payload: historicReceipt, hasOutbox: false }
  const historicCall = { eventId: "historic-tool-event", eventSequence: "20", type: "tool_call.started", actor: "orchestrator", eventTaskId: scope.rootTaskId, eventItemId: "historic-call-item",
    correlationId: historicCallId, idempotencyKey: historicStartKey, payload: { toolCallId: historicCallId, toolName: "agent.reconcile", taskId: scope.rootTaskId },
    callItemId: "historic-call-item", stepId: historicStep.id, itemTaskId: scope.rootTaskId, itemType: "tool_call",
    itemContent: { toolCallId: historicCallId, toolName: "agent.reconcile", toolVersion: "1", input: { decision: "keep", expectedRevision: 1 } } }
  const historicContext: StepContext = { ...agendaContext, stepId: historicStep.id, inputThroughSequence: 10n, consumedInputIds: ["steer-1"] }
  const historicAgenda = buildCognitiveAgendaReceipt({ sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId,
    stepId: historicStep.id, agenda: { ...buildCognitiveActionAgenda(historicContext), planRevision: 1 } })
  const calls: Array<{ sql: string; values?: unknown[] }> = []
  const client = { query: vi.fn(async (sql: string, values?: unknown[]) => {
    calls.push({ sql, values })
    if (sql.includes('JOIN "application_tasks" AS fill_task')) return { rows: options.terminalFillEvidence ? [{ id: scope.sessionId }] : [], rowCount: options.terminalFillEvidence ? 1 : 0 }
    if (sql.startsWith('SELECT session."id"') && sql.includes("pause_request")) return { rows: options.workAdmissionDenied ? [] : [{ id: scope.sessionId }], rowCount: options.workAdmissionDenied ? 0 : 1 }
    if (sql.includes("FOR UPDATE") && sql.includes('FROM "agent_sessions"')) return { rows: [{ id: scope.sessionId }], rowCount: 1 }
    if (sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE")) return { rows: [{ id: scope.turnId }], rowCount: 1 }
    if (sql.includes('FROM "sub_agent_tasks" AS task')) return { rows: [{ id: scope.rootTaskId }], rowCount: 1 }
    if (sql.includes("WITH wall_clock")) return { rows: [{ turnLeaseValid: true, parentLeaseValid: true }], rowCount: 1 }
    if (sql.includes('SELECT turn."input"')) return { rows: [{ input: options.goalOnlyWithoutOriginal ? { goal: "Find jobs" } : { goal: "Find jobs", clientMessageId: originalClientMessageId } }], rowCount: 1 }
    if (sql.includes('FROM "agent_inputs"') && sql.includes('"clientMessageId" = $4')) {
      const inputs = options.goalOnlyWithoutOriginal ? [] : [root]
      return { rows: inputs, rowCount: inputs.length }
    }
    if (sql.includes('FROM "agent_inputs"') && sql.includes('ORDER BY "acceptedSequence", "id"')) {
      const inputs = options.goalOnlyWithoutOriginal ? [steer] : [root, steer]
      const page = [...inputs, ...(options.freshSteer ? [freshSteer] : [])]
        .filter(row => values?.[3] == null || BigInt(row.acceptedSequence) > BigInt(String(values[3]))
          || BigInt(row.acceptedSequence) === BigInt(String(values[3])) && row.id > String(values?.[4]))
      return { rows: page.slice(0, 64), rowCount: Math.min(page.length, 64) }
    }
    if (sql.includes('FROM "agent_inputs" AS input')) {
      const events = options.goalOnlyWithoutOriginal ? [event] : [originalEvent, event]
      const acceptedIds = values?.[3] as string[]
      const rows = [...events, ...(options.freshSteer ? [freshEvent] : [])].filter(row => acceptedIds.includes(row.id))
      return { rows, rowCount: rows.length }
    }
    if (sql.includes('FROM "agent_steps"') && sql.includes('ANY($4::text[])')) {
      if (!sql.includes('"consumedInputIds"') && (values?.[3] as string[] | undefined)?.includes(historicStep.id)) return { rows: [historicStep], rowCount: 1 }
      return { rows: [sourceStep], rowCount: 1 }
    }
    if (sql.includes('FROM "agent_steps"') && values?.[0] === currentScope.stepId) return { rows: [decisionStep], rowCount: 1 }
    if (sql.includes("tool_call.started")) return values?.[4] == null ? { rows: [historicCall], rowCount: 1 } : { rows: [], rowCount: 0 }
    if (sql.includes("cognitive.agenda")) {
      if (sql.includes("ANY($4::text[])")) return { rows: [{ actor: "orchestrator", itemId: null, taskId: scope.rootTaskId, correlationId: historicStep.id, payload: historicAgenda }], rowCount: 1 }
      return { rows: [{ actor: "subagent", itemId: null, taskId: scope.rootTaskId, correlationId: currentScope.stepId, payload: agendaPayload(currentScope.stepId) }], rowCount: 1 }
    }
    if (sql.includes('event."type" = $3') && values?.[2] === "agent.plan.reconciliation") {
      const rows = options.laterDecision && values?.[3] == null ? [historicEvent] : []
      return { rows, rowCount: rows.length }
    }
    if (sql.includes('FROM "agent_items"')) return { rows: [{ revision: 1 }], rowCount: 1 }
    return { rows: [], rowCount: 0 }
  }) } as unknown as Pick<pg.PoolClient, "query">
  return { client, calls, rootHint: options.rootHint }
}

function branchReceipt(stepId: string, cursor: string, observedRevision: number, suffix: string, sequence: number): SteeringReconciliationReceipt {
  const replaceBranch = {
    root: { nodeKey: "old-scout", taskId: "old-scout-task" },
    sources: [
      { nodeKey: "old-scout", taskId: "old-scout-task", replacementKey: "new-scout" },
      { nodeKey: "old-analyst", taskId: "old-analyst-task", replacementKey: "new-analyst" },
    ],
  }
  const callId = `branch-call-${suffix}`
  const call: TaskGraphBranchRepairCall = { expectedRevision: observedRevision, replaceBranch,
    nodes: [{ key: "new-scout" }, { key: "new-analyst" }] }
  const relation = parseTaskGraphBranchRepairRelation({
    schemaVersion: TASK_GRAPH_BRANCH_REPAIR_RELATION_SCHEMA_VERSION,
    operationKey: steeringReconciliationIdempotencyKey({ ...scope, stepId }, callId), graphRootTaskId: scope.rootTaskId,
    observedRevision, resultingRevision: observedRevision + 3,
    root: replaceBranch.root,
    sources: replaceBranch.sources.map((source, index) => ({ source: { nodeKey: source.nodeKey, taskId: source.taskId },
      replacementKey: source.replacementKey, cancellationEvent: { id: `cancel-${suffix}-${index}`, sequence: String(sequence + index) } })),
    planEvent: { id: `plan-${suffix}`, sequence: String(sequence + 2), idempotencyKey: taskGraphProposalKey(scope.rootTaskId, observedRevision + replaceBranch.sources.length) },
    replacementFingerprint: taskGraphBranchRepairFingerprint(call),
    agentPlanCall: { callId, stepId, expectedRevision: observedRevision, replaceBranch },
  })
  if (!relation) throw new Error("v3 branch receipt relation fixture must be valid")
  const parsed = parseSteeringReconciliationReceipt({
    schemaVersion: STEERING_RECONCILIATION_BRANCH_REPAIR_SCHEMA_VERSION, sessionId: scope.sessionId, turnId: scope.turnId,
    rootTaskId: scope.rootTaskId, stepId, decision: "revise", observedRevision, resultingRevision: observedRevision + 3,
    steerInputIds: [], inputCheckpoint: { throughSequence: cursor }, branchRepair: relation,
  }, { ...scope, stepId })
  if (!parsed) throw new Error("v3 branch receipt fixture must satisfy the stored contract")
  return parsed
}

function failedBranchReceipt(stepId: string, cursor: string, observedRevision: number, suffix: string, sequence: number): SteeringReconciliationReceipt {
  const branchRoot = { nodeKey: "failed-scout", taskId: "failed-scout-task" }
  const replaceBranch = { root: branchRoot, sources: [
    { ...branchRoot, replacementKey: "fresh-scout" },
    { nodeKey: "cancelled-analyst", taskId: "cancelled-analyst-task", replacementKey: "fresh-analyst" },
  ] }
  const callId = `failed-branch-${suffix}`, call = { expectedRevision: observedRevision, replaceBranch,
    nodes: [{ key: "fresh-scout" }, { key: "fresh-analyst" }] }
  const relation = parseTaskGraphFailedBranchRepairRelation({
    schemaVersion: TASK_GRAPH_FAILED_BRANCH_REPAIR_RELATION_SCHEMA_VERSION,
    operationKey: steeringReconciliationIdempotencyKey({ ...scope, stepId }, callId), graphRootTaskId: scope.rootTaskId,
    observedRevision, resultingRevision: observedRevision + 2, branchRoot,
    sources: replaceBranch.sources.map(source => ({ source: { nodeKey: source.nodeKey, taskId: source.taskId }, replacementKey: source.replacementKey })),
    failedSource: { source: branchRoot, attemptCount: 1, resultDigest: "a".repeat(64), reportDigest: "b".repeat(64),
      event: { id: `failed-${suffix}`, sequence: String(sequence), idempotencyKey: taskGraphLifecycleKey(scope.rootTaskId, branchRoot.nodeKey, 1, "task.failed") } },
    cancellations: [{ source: { nodeKey: "cancelled-analyst", taskId: "cancelled-analyst-task" },
      event: { id: `cancelled-${suffix}`, sequence: String(sequence + 2),
        idempotencyKey: taskGraphLifecycleKey(scope.rootTaskId, "cancelled-analyst", 0, "task.cancelled") } }],
    verifiedExternalDependencies: [],
    planEvent: { id: `failed-plan-${suffix}`, sequence: String(sequence + 3), idempotencyKey: taskGraphProposalKey(scope.rootTaskId, observedRevision + 1) },
    requestFingerprint: taskGraphFailedBranchRepairFingerprint(call),
    agentPlanCall: { callId, stepId, expectedRevision: observedRevision, replaceBranch },
  })
  if (!relation) throw new Error("v4 failed-branch relation fixture must be valid")
  const parsed = parseSteeringReconciliationReceipt({
    schemaVersion: STEERING_RECONCILIATION_FAILED_BRANCH_REPAIR_SCHEMA_VERSION, sessionId: scope.sessionId, turnId: scope.turnId,
    rootTaskId: scope.rootTaskId, stepId, decision: "revise", observedRevision, resultingRevision: observedRevision + 2,
    steerInputIds: [], inputCheckpoint: { throughSequence: cursor }, failedBranch: relation,
  }, { ...scope, stepId })
  if (!parsed) throw new Error("v4 failed-branch receipt fixture must satisfy the stored contract")
  return parsed
}

function legacyReceipt(version: "v1" | "v2", stepId: string, cursor: string, steerInputIds: readonly string[], suffix: string, observedRevision = 1): SteeringReconciliationReceipt {
  const callId = `legacy-call-${suffix}`
  const base = { sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId, stepId,
    decision: version === "v1" ? "keep" as const : "revise" as const,
    observedRevision, resultingRevision: version === "v1" ? observedRevision : observedRevision + 2,
    steerInputIds, inputCheckpoint: { throughSequence: cursor } }
  if (version === "v1") {
    const parsed = parseSteeringReconciliationReceipt({ schemaVersion: STEERING_RECONCILIATION_SCHEMA_VERSION, ...base }, { ...scope, stepId })
    if (!parsed) throw new Error("v1 receipt fixture must satisfy the stored contract")
    return parsed
  }
  const supersession = {
    schemaVersion: "agent-harness.v2.task-graph-supersession.v2",
    operationKey: steeringReconciliationIdempotencyKey({ ...scope, stepId }, callId),
    observedRevision, cancellationRevision: observedRevision + 1, resultingRevision: observedRevision + 2,
    source: { nodeKey: "stale-scout", taskId: "stale-task" }, replacement: { nodeKey: "fresh-scout", taskId: "fresh-task" },
    cancellationEvent: { id: `legacy-cancel-${suffix}`, sequence: "51" },
    planEvent: { id: `legacy-plan-${suffix}`, sequence: "52", idempotencyKey: taskGraphSupersessionProposalKey(scope.rootTaskId, observedRevision) },
    replacementFingerprint: "a".repeat(64),
    agentPlanCall: { callId, stepId, expectedRevision: observedRevision, replaceUnstarted: { nodeKey: "stale-scout" } },
  }
  const parsed = parseSteeringReconciliationReceipt({ schemaVersion: STEERING_RECONCILIATION_SUPERSESSION_SCHEMA_VERSION, ...base, supersession }, { ...scope, stepId })
  if (!parsed) throw new Error("v2 receipt fixture must satisfy the stored contract")
  return parsed
}

function operationalFailureReceipt(stepId: string, cursor: string, observedRevision: number, suffix: string): SteeringReconciliationReceipt {
  const callId = `operational-call-${suffix}`
  const replaceOperationalFailure = { root: { nodeKey: "analyst-old", taskId: "analyst-task" },
    sources: [{ nodeKey: "analyst-old", taskId: "analyst-task", replacementKey: "analyst-fresh" }] }
  const nodes = [{ key: "analyst-fresh", templateId: "analyst", goal: "Review evidence", successCriteria: ["Rank findings"], dependsOn: [],
    verification: { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst" as const,
      criteria: [{ id: "findings", check: { kind: "finding_count_gte" as const, minimum: 1 } }] } }]
  const failedEvent = { id: `operational-failed-${suffix}`, sequence: "41",
    idempotencyKey: taskGraphLifecycleKey(scope.rootTaskId, "analyst-old", 2, "task.failed") }
  const relation = parseTaskGraphOperationalFailedBranchRelation({
    schemaVersion: TASK_GRAPH_OPERATIONAL_FAILED_BRANCH_RELATION_SCHEMA_VERSION,
    operationKey: steeringReconciliationIdempotencyKey({ ...scope, stepId }, callId), graphRootTaskId: scope.rootTaskId,
    observedRevision, resultingRevision: observedRevision + 1,
    failedSource: { source: replaceOperationalFailure.root, attemptCount: 2, failureReason: "child_resume_evidence_unavailable",
      resultDigest: "a".repeat(64), event: failedEvent }, observedGraphEvent: failedEvent,
    sources: [{ source: replaceOperationalFailure.root, replacementKey: "analyst-fresh" }], priorCancellations: [], cancellations: [],
    verifiedExternalDependencies: [], planEvent: { id: `operational-plan-${suffix}`, sequence: "43",
      idempotencyKey: taskGraphProposalKey(scope.rootTaskId, observedRevision) },
    requestFingerprint: taskGraphOperationalFailedBranchFingerprint({ rootTaskId: scope.rootTaskId, expectedRevision: observedRevision,
      replaceOperationalFailure, nodes }),
    agentPlanCall: { callId, stepId, expectedRevision: observedRevision, replaceOperationalFailure },
  })
  if (!relation) throw new Error("operational failure relation fixture must be valid")
  const receipt = parseSteeringReconciliationReceipt({
    schemaVersion: STEERING_RECONCILIATION_OPERATIONAL_FAILURE_SCHEMA_VERSION, sessionId: scope.sessionId, turnId: scope.turnId,
    rootTaskId: scope.rootTaskId, stepId, decision: "revise", observedRevision, resultingRevision: observedRevision + 1,
    steerInputIds: [], inputCheckpoint: { throughSequence: cursor }, operationalFailure: relation,
  }, { ...scope, stepId })
  if (!receipt) throw new Error("operational failure receipt fixture must be valid")
  return receipt
}

function historyEntry(receipt: SteeringReconciliationReceipt, stepOrdinal: number): SteeringReconciliationHistoryEntry {
  return { receipt, stepOrdinal, stepAttempt: 1 }
}

function cursorFixture(options: Readonly<{
  entries: readonly SteeringReconciliationHistoryEntry[]
  currentStepId: string
  currentOrdinal: number
  currentCursor: string
  currentRevision?: number
  inputs?: ReturnType<typeof input>[]
  consumers?: readonly Record<string, unknown>[]
  acceptedPatch?: Record<string, unknown>
}>) {
  const allInputs = options.inputs ?? []
  const acceptedRows = allInputs.map(row => accepted(row, options.acceptedPatch))
  const currentStep = { id: options.currentStepId, taskId: scope.rootTaskId, ordinal: options.currentOrdinal, attempt: 1,
    status: "streaming", inputThroughSequence: options.currentCursor, consumedInputIds: [] as string[] }
  const currentAgenda = agendaPayload(options.currentStepId)
  const calls: Array<{ sql: string; values?: unknown[]; rows: number }> = []
  const client = { query: vi.fn(async (sql: string, values?: unknown[]) => {
    let rows: Array<Record<string, unknown>> = []
    if (sql.startsWith('SELECT session."id"') && sql.includes("pause_request")) rows = [{ id: scope.sessionId }]
    else if (sql.includes('FOR UPDATE') && sql.includes('FROM "agent_sessions"')) rows = [{ id: scope.sessionId }]
    else if (sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE")) rows = [{ id: scope.turnId }]
    else if (sql.includes('FROM "sub_agent_tasks" AS task')) rows = [{ id: scope.rootTaskId }]
    else if (sql.includes("WITH wall_clock")) rows = [{ turnLeaseValid: true, parentLeaseValid: true }]
    else if (sql.includes('SELECT turn."input"')) rows = [{ input: { goal: "Find jobs" } }]
    else if (sql.includes('FROM "agent_inputs"') && sql.includes('ORDER BY "acceptedSequence", "id"')) {
      const after = values?.[3] == null ? null : BigInt(String(values[3])), afterId = String(values?.[4] ?? "")
      rows = allInputs.filter(row => after === null || BigInt(row.acceptedSequence) > after
        || BigInt(row.acceptedSequence) === after && row.id > afterId).slice(0, 64)
    } else if (sql.includes('FROM "agent_inputs" AS input')) {
      const ids = values?.[3] as string[]
      rows = acceptedRows.filter(row => ids.includes(String(row.id)))
    } else if (sql.includes('FROM "agent_steps"') && sql.includes("ANY($4::text[])")) {
      const ids = values?.[3] as string[]
      rows = (options.consumers ?? []).filter(row => ids.includes(String(row.id)))
    } else if (sql.includes('FROM "agent_steps"') && values?.[0] === options.currentStepId) rows = [currentStep]
    else if (sql.includes("cognitive.agenda")) rows = [{ actor: "orchestrator", itemId: null, taskId: scope.rootTaskId,
      correlationId: options.currentStepId, payload: currentAgenda }]
    else if (sql.includes('FROM "agent_items"')) rows = [{ revision: options.currentRevision ?? 10 }]
    calls.push({ sql, values, rows: rows.length })
    return { rows, rowCount: rows.length }
  }) } as unknown as Pick<pg.PoolClient, "query">
  return { client, calls }
}
function longReadFixture(count: number, malformedIndex = -1, reverseDetails = false) {
  const root = input("original-input", "steer", "accepted", "1", null)
  root.clientMessageId = "root-client-message"
  const steers = Array.from({ length: count }, (_, index) => {
    const suffix = String(index).padStart(4, "0"), sequence = String(index * 4 + 2)
    return input(`steer-${suffix}`, "steer", "consumed", sequence, `consumer-step-${suffix}`)
  })
  const acceptedRows = [accepted(root), ...steers.map(row => accepted(row))]
  const consumers = steers.map((row, index) => ({ id: row.consumedByStepId!, taskId: scope.rootTaskId, ordinal: index, attempt: 1,
    status: "completed", inputThroughSequence: row.acceptedSequence, consumedInputIds: [row.id] }))
  const decisionSteps = steers.map((row, index) => ({ id: `decision-step-${String(index).padStart(4, "0")}`, taskId: scope.rootTaskId,
    ordinal: index + 1, attempt: 1, status: "completed", inputThroughSequence: row.acceptedSequence }))
  const receiptEvents: Array<Record<string, unknown>> = [], toolEvents: Array<Record<string, unknown>> = [], historicAgendas: Array<Record<string, unknown>> = []
  const executionIdentity = { kind: "turn" as const, userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId,
    taskId: scope.rootTaskId, rootTaskId: scope.rootTaskId, ownerId: scope.turnLeaseOwner, leaseVersion: scope.turnLeaseVersion, leaseExpiresAt: new Date(0) }
  for (let index = 0; index < count; index++) {
    const suffix = String(index).padStart(4, "0"), stepId = decisionSteps[index]!.id, callId = `history-call-${suffix}`, steer = steers[index]!
    const receipt = { schemaVersion: STEERING_RECONCILIATION_SCHEMA_VERSION, sessionId: scope.sessionId, turnId: scope.turnId,
      rootTaskId: scope.rootTaskId, stepId, decision: "keep", observedRevision: 1, resultingRevision: 1,
      steerInputIds: [steer.id], inputCheckpoint: { throughSequence: steer.acceptedSequence } }
    const receiptKey = steeringReconciliationIdempotencyKey({ ...scope, stepId }, callId)
    receiptEvents.push({ id: `receipt-event-${suffix}`, itemId: null, taskId: scope.rootTaskId, type: "agent.plan.reconciliation",
      actor: index === malformedIndex ? "user" : "orchestrator", correlationId: scope.turnId, causationId: stepId,
      sequence: String(index * 4 + 5), idempotencyKey: receiptKey, payload: receipt, hasOutbox: false })
    toolEvents.push({ eventId: `tool-event-${suffix}`, eventSequence: String(index * 4 + 4), type: "tool_call.started", actor: "orchestrator", eventTaskId: scope.rootTaskId,
      eventItemId: `call-item-${suffix}`, correlationId: callId, idempotencyKey: `${executionKey(executionIdentity)}:event:tool-started:${callId}`,
      payload: { toolCallId: callId, toolName: "agent.reconcile", taskId: scope.rootTaskId }, callItemId: `call-item-${suffix}`, stepId,
      itemTaskId: scope.rootTaskId, itemType: "tool_call", itemContent: { toolCallId: callId, toolName: "agent.reconcile", toolVersion: "1", input: { decision: "keep", expectedRevision: 1 } } })
    const context: StepContext = { ...agendaContext, stepId, inputThroughSequence: BigInt(steer.acceptedSequence), consumedInputIds: [steer.id] }
    const payload = buildCognitiveAgendaReceipt({ sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId,
      stepId, agenda: { ...buildCognitiveActionAgenda(context), planRevision: 1 } })
    if (!payload) throw new Error("agenda fixture should be valid")
    historicAgendas.push({ actor: "orchestrator", itemId: null, taskId: scope.rootTaskId, correlationId: stepId, payload })
  }
  const currentStep = { id: scope.stepId, taskId: scope.rootTaskId, ordinal: count + 1, attempt: 1, status: "streaming",
    inputThroughSequence: String(count * 4 + 10), consumedInputIds: [] }
  const currentAgenda = agendaPayload(scope.stepId)
  const calls: Array<{ sql: string; values?: unknown[]; rows: number }> = [], detailPageIds: string[][] = []
  const client = { query: vi.fn(async (sql: string, values?: unknown[]) => {
    let rows: Array<Record<string, unknown>> = []
    if (sql.startsWith('SELECT session."id"') && sql.includes("pause_request")) rows = [{ id: scope.sessionId }]
    else if (sql.includes('FOR UPDATE') && sql.includes('FROM "agent_sessions"')) rows = [{ id: scope.sessionId }]
    else if (sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE")) rows = [{ id: scope.turnId }]
    else if (sql.includes('FROM "sub_agent_tasks" AS task')) rows = [{ id: scope.rootTaskId }]
    else if (sql.includes("WITH wall_clock")) rows = [{ turnLeaseValid: true, parentLeaseValid: true }]
    else if (sql.includes('SELECT turn."input"')) rows = [{ input: { goal: "Find jobs", clientMessageId: "root-client-message" } }]
    else if (sql.includes('FROM "agent_inputs"') && sql.includes('"clientMessageId" = $4')) rows = [root]
    else if (sql.includes('FROM "agent_inputs"') && sql.includes('ORDER BY "acceptedSequence", "id"')) {
      const after = values?.[3] == null ? null : BigInt(String(values[3])), afterId = String(values?.[4] ?? "")
      rows = [root, ...steers].filter(row => after === null || BigInt(row.acceptedSequence) > after
        || BigInt(row.acceptedSequence) === after && row.id > afterId).slice(0, 64)
    } else if (sql.includes('FROM "agent_inputs" AS input')) {
      const acceptedIds = values?.[3] as string[]
      rows = acceptedRows.filter(row => acceptedIds.includes(String(row.id)))
      if (reverseDetails) rows.reverse()
      detailPageIds.push(rows.map(row => String(row.id)))
    } else if (sql.includes('FROM "agent_steps"') && sql.includes("ANY($4::text[])")) {
      const stepIds = values?.[3] as string[]
      rows = sql.includes('"consumedInputIds"') ? consumers.filter(row => stepIds.includes(row.id)) : decisionSteps.filter(row => stepIds.includes(row.id))
    } else if (sql.includes('FROM "agent_steps"') && values?.[0] === scope.stepId) rows = [currentStep]
    else if (sql.includes("tool_call.started")) {
      const stepIds = values?.[3] as string[], afterId = String(values?.[4] ?? "")
      rows = toolEvents.filter(row => stepIds.includes(String(row.stepId)) && String(row.eventId) > afterId).slice(0, 64)
    } else if (sql.includes("cognitive.agenda") && sql.includes("ANY($4::text[])")) {
      const stepIds = values?.[3] as string[]
      rows = historicAgendas.filter(row => stepIds.includes(String(row.correlationId)))
    } else if (sql.includes("cognitive.agenda")) rows = [{ actor: "subagent", itemId: null, taskId: scope.rootTaskId, correlationId: scope.stepId, payload: currentAgenda }]
    else if (sql.includes('event."type" = $3') && values?.[2] === "agent.plan.reconciliation") {
      const after = values[3] == null ? null : BigInt(String(values[3])), afterId = String(values?.[4] ?? "")
      rows = receiptEvents.filter(row => after === null || BigInt(String(row.sequence)) > after
        || BigInt(String(row.sequence)) === after && String(row.id) > afterId).slice(0, 64)
    } else if (sql.includes('FROM "agent_items"')) rows = [{ revision: 1 }]
    calls.push({ sql, values, rows: rows.length })
    return { rows, rowCount: rows.length }
  }) } as unknown as Pick<pg.PoolClient, "query">
  return { client, calls, detailPageIds }
}

function capacityReadFixture(pendingCount: number, consumedCount = 0) {
  const consumed = Array.from({ length: consumedCount }, (_, index) => {
    const suffix = String(index).padStart(4, "0"), sequence = String(index + 2)
    return input(`steer-${suffix}`, "steer", "consumed", sequence, "origin-step")
  })
  const checkpoint = consumed.at(-1)?.acceptedSequence ?? "0"
  const afterCheckpoint = consumedCount ? BigInt(checkpoint) + 4n : 2n
  const pending = Array.from({ length: pendingCount }, (_, index) => {
    const suffix = String(consumedCount + index).padStart(4, "0")
    const sequence = String(afterCheckpoint + BigInt(index))
    return input(`steer-${suffix}`, "steer", index % 2 === 0 ? "accepted" : "queued", sequence, null)
  })
  const allInputs = [...consumed, ...pending]
  const acceptedRows = allInputs.map(row => accepted(row))
  const consumer = { id: "origin-step", taskId: scope.rootTaskId, ordinal: 0, attempt: 1, status: "completed",
    inputThroughSequence: checkpoint, consumedInputIds: consumed.map(row => row.id) }
  const historyStep = { id: scope.stepId, taskId: scope.rootTaskId, ordinal: 1, attempt: 1, status: "completed", inputThroughSequence: checkpoint }
  const currentScope = consumedCount ? { ...scope, stepId: "later-step" } : scope
  const decisionCursor = allInputs.at(-1)?.acceptedSequence ?? checkpoint
  const currentStep = { id: currentScope.stepId, taskId: scope.rootTaskId, ordinal: consumedCount ? 2 : 1, attempt: 1, status: "streaming",
    inputThroughSequence: decisionCursor, consumedInputIds: [] }
  const context: StepContext = { ...agendaContext, stepId: currentScope.stepId, inputThroughSequence: BigInt(decisionCursor), consumedInputIds: [] }
  const currentAgenda = buildCognitiveAgendaReceipt({ sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId,
    stepId: currentScope.stepId, agenda: { ...buildCognitiveActionAgenda(context), planRevision: 1 } })
  if (!currentAgenda) throw new Error("capacity agenda fixture should be valid")

  const executionIdentity = { kind: "turn" as const, userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId,
    taskId: scope.rootTaskId, rootTaskId: scope.rootTaskId, ownerId: scope.turnLeaseOwner, leaseVersion: scope.turnLeaseVersion, leaseExpiresAt: new Date(0) }
  const callId = "capacity-reconcile-call"
  const receipt = { schemaVersion: STEERING_RECONCILIATION_SCHEMA_VERSION, sessionId: scope.sessionId, turnId: scope.turnId,
    rootTaskId: scope.rootTaskId, stepId: scope.stepId, decision: "keep", observedRevision: 1, resultingRevision: 1,
    steerInputIds: consumed.map(row => row.id).sort(), inputCheckpoint: { throughSequence: checkpoint } }
  const historyContext: StepContext = { ...agendaContext, stepId: scope.stepId, inputThroughSequence: BigInt(checkpoint), consumedInputIds: consumed.map(row => row.id) }
  const historyAgendaPayload = consumedCount ? buildCognitiveAgendaReceipt({ sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId,
    stepId: scope.stepId, agenda: { ...buildCognitiveActionAgenda(historyContext), planRevision: 1 } }) : null
  if (consumedCount && !historyAgendaPayload) throw new Error("history agenda fixture should be valid")
  const receiptEvent = consumedCount ? { id: "capacity-receipt-event", itemId: null, taskId: scope.rootTaskId, type: "agent.plan.reconciliation",
    actor: "orchestrator", correlationId: scope.turnId, causationId: scope.stepId, sequence: String(BigInt(checkpoint) + 3n),
    idempotencyKey: steeringReconciliationIdempotencyKey(scope, callId), payload: receipt, hasOutbox: false } : null
  const toolEvent = consumedCount ? { eventId: "capacity-tool-event", eventSequence: String(BigInt(checkpoint) + 2n), type: "tool_call.started", actor: "orchestrator", eventTaskId: scope.rootTaskId,
    eventItemId: "capacity-call-item", correlationId: callId, idempotencyKey: `${executionKey(executionIdentity)}:event:tool-started:${callId}`,
    payload: { toolCallId: callId, toolName: "agent.reconcile", taskId: scope.rootTaskId }, callItemId: "capacity-call-item", stepId: scope.stepId,
    itemTaskId: scope.rootTaskId, itemType: "tool_call", itemContent: { toolCallId: callId, toolName: "agent.reconcile", toolVersion: "1",
      input: { decision: "keep", expectedRevision: 1 } } } : null
  const historicalAgenda = consumedCount ? { actor: "orchestrator", itemId: null, taskId: scope.rootTaskId, correlationId: scope.stepId,
    sequence: String(BigInt(checkpoint) + 1n), payload: historyAgendaPayload } : null
  const calls: Array<{ sql: string; values?: unknown[]; rows: number }> = []
  const client = { query: vi.fn(async (sql: string, values?: unknown[]) => {
    let rows: Array<Record<string, unknown>> = []
    if (sql.startsWith('SELECT session."id"') && sql.includes("pause_request")) rows = [{ id: scope.sessionId }]
    else if (sql.includes('FOR UPDATE') && sql.includes('FROM "agent_sessions"')) rows = [{ id: scope.sessionId }]
    else if (sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE")) rows = [{ id: scope.turnId }]
    else if (sql.includes('FROM "sub_agent_tasks" AS task')) rows = [{ id: scope.rootTaskId }]
    else if (sql.includes("WITH wall_clock")) rows = [{ turnLeaseValid: true, parentLeaseValid: true }]
    else if (sql.includes('SELECT turn."input"')) rows = [{ input: { goal: "Find jobs" } }]
    else if (sql.includes('FROM "agent_inputs"') && sql.includes('"clientMessageId" = $4')) rows = []
    else if (sql.includes('FROM "agent_inputs"') && sql.includes('ORDER BY "acceptedSequence", "id"')) {
      const after = values?.[3] == null ? null : BigInt(String(values[3])), afterId = String(values?.[4] ?? "")
      rows = allInputs.filter(row => after === null || BigInt(row.acceptedSequence) > after
        || BigInt(row.acceptedSequence) === after && row.id > afterId).slice(0, 64)
    } else if (sql.includes('FROM "agent_inputs" AS input')) {
      const inputIds = values?.[3] as string[]
      rows = acceptedRows.filter(row => inputIds.includes(String(row.id)))
    } else if (sql.includes('FROM "agent_steps"') && sql.includes("ANY($4::text[])")) {
      const stepIds = values?.[3] as string[]
      if (sql.includes('"consumedInputIds"')) rows = consumedCount && stepIds.includes(consumer.id) ? [consumer] : []
      else rows = consumedCount && stepIds.includes(historyStep.id) ? [historyStep] : []
    } else if (sql.includes('FROM "agent_steps"') && values?.[0] === currentScope.stepId) rows = [currentStep]
    else if (sql.includes("tool_call.started")) rows = toolEvent && values?.[3] && (values[3] as string[]).includes(scope.stepId)
      && (values[4] == null || toolEvent.eventId > String(values[4])) ? [toolEvent] : []
    else if (sql.includes("cognitive.agenda") && sql.includes("ANY($4::text[])")) rows = historicalAgenda ? [historicalAgenda] : []
    else if (sql.includes("cognitive.agenda")) rows = [{ actor: "subagent", itemId: null, taskId: scope.rootTaskId, correlationId: currentScope.stepId,
      sequence: String(BigInt(decisionCursor) + 1n), payload: currentAgenda }]
    else if (sql.includes('event."type" = $3') && values?.[2] === "agent.plan.reconciliation") {
      const after = values?.[3] == null ? null : BigInt(String(values[3])), afterId = String(values?.[4] ?? "")
      rows = receiptEvent && (after === null || BigInt(String(receiptEvent.sequence)) > after
        || BigInt(String(receiptEvent.sequence)) === after && String(receiptEvent.id) > afterId) ? [receiptEvent] : []
    }
    else if (sql.includes('FROM "agent_items"')) rows = [{ revision: 1 }]
    calls.push({ sql, values, rows: rows.length })
    return { rows, rowCount: rows.length }
  }) } as unknown as Pick<pg.PoolClient, "query">
  return { client, calls, scope: currentScope }
}

async function approvedTerminalSteeringFixture() {
  const f = fixture({ workAdmissionDenied: true, steerStatus: "accepted", steerConsumer: null })
  const readScope = { ...scope, parentLeaseOwner: scope.turnLeaseOwner, stepId: undefined, rootInputId: null }
  const transaction = { xid8: "900" as string | null, userId: scope.userId }
  const leases = { turnLeaseValid: true, parentLeaseValid: true }
  const lease = { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, ownerId: scope.turnLeaseOwner,
    leaseVersion: scope.turnLeaseVersion, leaseStartedAt: date, leaseExpiresAt: new Date(date.getTime() + 10_000) }
  const owner = { kind: "turn" as const, ...lease, rootTaskId: scope.rootTaskId, taskId: scope.rootTaskId }
  const proof: CanonicalApprovedApplicationSubmitResumeProof = {
    userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId,
    turnOwnerId: lease.ownerId, turnLeaseVersion: lease.leaseVersion, turnRevision: 7, applicationTaskId: "app-1", jobId: "job-1",
    fillerTaskId: "filler-1", fillerAttemptCount: 1, graphRevision: 1, graphFingerprint: "a".repeat(64),
    approvalId: "approval-1", waitItemId: "wait-1", approvalRevision: 3, resourceHash: "b".repeat(64),
    materialHash: "c".repeat(64), answersHash: "d".repeat(64), approvalScopeHash: "e".repeat(64),
    state: "form_filled", workerTaskId: null, outboxId: null,
  }
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    if (sql.includes("pg_advisory_xact_lock")) return { rows: [] }
    if (sql.startsWith("SELECT pg_current_xact_id")) return { rows: [{ ...transaction }] }
    if (sql.includes('SELECT root."id", wall_clock."at"')) return { rows: [{ id: scope.rootTaskId, checkedAt: date,
      status: "waiting_for_user", leaseOwner: null, leaseExpiresAt: null }] }
    if (sql.includes('RETURNING root."id"')) return { rows: [{ id: owner.rootTaskId, leaseOwner: owner.ownerId, attemptCount: 1 }], rowCount: 1 }
    if (sql.includes('AS "parentLeaseValid"')) return { rows: [{ ...leases }] }
    return f.client.query(sql, values)
  })
  const client = { query } as unknown as pg.PoolClient
  const chronologyLock = await acquireRootTaskHistoryChronologyLock(client, scope.userId)
  readClaim.mockReturnValueOnce(proof)
  const descriptor = createApprovedFillResumeTerminalStepDescriptor({ lease, proof, rootTaskId: scope.rootTaskId,
    ordinal: 2, inputThroughSequence: 10n, modelProfileSnapshot: {}, stepCount: 2, toolCallCount: 0 })
  readProof.mockResolvedValueOnce(proof)
  const admission = await rebindApprovedFillRootForTerminalAdmission(client, owner, descriptor, chronologyLock)
  query.mockClear()
  return { client, query, transaction, leases, readScope, admission }
}

afterEach(() => {
  historyOverride.entries = null
  readClaim.mockReset()
  readProof.mockReset()
})

describe("durable steering reconciliation reader", () => {
  it("keeps ordinary admission strict and permits only the same exact terminal receipt to skip work admission", async () => {
    const f = fixture({ workAdmissionDenied: true, terminalFillEvidence: true })
    const readScope = { ...scope, rootInputId: null }
    await expect(readSteeringReconciliationState(f.client, readScope)).rejects.toBeInstanceOf(SessionPauseRequestedError)
    const admission = await assertSessionTerminalAdmission(f.client, { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId,
      rootTaskId: scope.rootTaskId, source: "user", executionMode: "canonical_task_graph" })
    const beforeTerminalRead = f.calls.length

    const state = await readSteeringReconciliationStateForTerminal(f.client, readScope, admission)

    expect(state.unresolvedInputs).toEqual([{ id: "steer-1", acceptedSequence: 10n, status: "consumed", consumedByStepId: "origin-step", consumingOrdinal: 0 }])
    expect(f.calls.slice(beforeTerminalRead).some(call => call.sql.startsWith('SELECT session."id"') && call.sql.includes("pause_request"))).toBe(false)
    expect(f.calls.some(call => call.sql.includes('FROM "agent_sessions"') && call.sql.includes("FOR UPDATE"))).toBe(true)
    expect(f.calls.some(call => call.sql.includes('FROM "agent_turns"') && call.sql.includes("FOR UPDATE"))).toBe(true)
    const parentLock = f.calls.find(call => call.sql.includes('FROM "sub_agent_tasks" AS task'))
    expect(parentLock?.sql).toContain('SELECT task."id" FROM "sub_agent_tasks" AS task')
    expect(parentLock?.sql).not.toContain('SELECT task.*,')
    expect(f.calls.some(call => call.sql.includes("WITH wall_clock"))).toBe(true)
  })

  it("rejects terminal receipts reused with another client or owner scope", async () => {
    const f = fixture({ workAdmissionDenied: true, terminalFillEvidence: true })
    const admission = await assertSessionTerminalAdmission(f.client, { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId,
      rootTaskId: scope.rootTaskId, source: "user", executionMode: "canonical_task_graph" })
    const other = fixture({ workAdmissionDenied: true, terminalFillEvidence: true })

    await expect(readSteeringReconciliationStateForTerminal(other.client, scope, admission)).rejects.toThrow("session_terminal_admission_mismatch")
    await expect(readSteeringReconciliationStateForTerminal(f.client, { ...scope, userId: "foreign-user" }, admission))
      .rejects.toThrow("session_terminal_admission_mismatch")
  })

  it("checks locked exact leases and unresolved steering in a private approved terminal read", async () => {
    const f = await approvedTerminalSteeringFixture()
    const state = await readSteeringReconciliationStateForTerminal(f.client, f.readScope, f.admission)
    expect(state.unresolvedInputs).toEqual([{ id: "steer-1", acceptedSequence: 10n, status: "accepted", consumedByStepId: null, consumingOrdinal: null }])
    expect(f.query.mock.calls[0]?.[0]).toContain("pg_current_xact_id_if_assigned()")
    expect(f.query.mock.calls.some(([sql]) => sql.includes("session.pause_requested"))).toBe(false)
    const rootLock = f.query.mock.calls.find(([sql]) => sql.includes("FOR UPDATE OF task"))
    expect(rootLock?.[1]).toEqual([scope.rootTaskId, scope.sessionId, scope.turnId, scope.rootTaskId, scope.userId, scope.turnLeaseOwner, 1])
    await expect(assertTerminalPlanningRootHasNoUnresolvedSteering(f.client, ["agent.plan"], f.readScope, f.admission))
      .rejects.toThrow("steering_reconciliation_pending")
    f.leases.parentLeaseValid = false
    await expect(readSteeringReconciliationStateForTerminal(f.client, f.readScope, f.admission)).rejects.toThrow("task_graph_parent_fenced")
  })

  it("rejects the approved terminal token across client, tenant, lease and transaction changes", async () => {
    const f = await approvedTerminalSteeringFixture()
    const other = fixture({ workAdmissionDenied: true })
    await expect(readSteeringReconciliationStateForTerminal(other.client, f.readScope, f.admission)).rejects.toThrow("session_terminal_admission_mismatch")
    for (const changed of [{ userId: "foreign-user" }, { sessionId: "foreign-session" }, { turnId: "foreign-turn" },
      { rootTaskId: "foreign-root", parentTaskId: "foreign-root" }, { turnLeaseOwner: "old-owner" }, { turnLeaseVersion: 2 },
      { parentLeaseOwner: "foreign-root-owner" }, { parentAttemptCount: 2 }]) {
      await expect(readSteeringReconciliationStateForTerminal(f.client, { ...f.readScope, ...changed }, f.admission))
        .rejects.toThrow("session_terminal_admission_mismatch")
    }
    expect(f.query).not.toHaveBeenCalled()
    f.transaction.userId = "foreign-user"
    await expect(readSteeringReconciliationStateForTerminal(f.client, f.readScope, f.admission)).rejects.toThrow("session_terminal_admission_mismatch")
    f.transaction.userId = scope.userId
    for (const xid8 of ["901", null]) {
      f.transaction.xid8 = xid8
      await expect(readSteeringReconciliationStateForTerminal(f.client, f.readScope, f.admission)).rejects.toThrow("session_terminal_admission_mismatch")
    }
    expect(f.query.mock.calls.every(([sql]) => sql.includes("pg_current_xact_id_if_assigned()"))).toBe(true)
    f.transaction.xid8 = "900"
    revokeSessionTerminalAdmissionsForClient(f.client)
    f.query.mockClear()
    await expect(readSteeringReconciliationStateForTerminal(f.client, f.readScope, f.admission)).rejects.toThrow("session_terminal_admission_mismatch")
    expect(f.query).not.toHaveBeenCalled()
  })

  it("excludes the Turn-bound original regardless of delivery and validates historical consumption", async () => {
    const f = fixture({ rootHint: null })
    const state = await readSteeringReconciliationState(f.client, { ...scope, rootInputId: f.rootHint })
    expect(state.originalInputId).toBe("original-input")
    expect(state.unresolvedInputs).toEqual([{ id: "steer-1", acceptedSequence: 10n, status: "consumed", consumedByStepId: "origin-step", consumingOrdinal: 0 }])
    expect(state.decisionInputThroughSequence).toBe(20n)
    expect(state.agendaPlanRevision).toBe(1)
    expect(state).not.toHaveProperty("latestUserRevision")
    expect(state).not.toHaveProperty("lastReconciledInputThroughSequence")
    expect(f.calls.some(call => call.sql.includes('INSERT INTO "agent_outbox"'))).toBe(false)
  })

  it("validates a historical redacted UUID input ID only through its exact root input sequence and item", async () => {
    const id = "00004912-9422-5000-8000-000000000001"
    const f = fixture({ originalInputId: id, originalClientMessageId: "4912-9422-1234", originalPayloadInputId: redactSensitiveText(id) })
    const state = await readSteeringReconciliationState(f.client, { ...scope, rootInputId: null })
    expect(state.originalInputId).toBe(id)
    expect(state.unresolvedInputs).toEqual([{ id: "steer-1", acceptedSequence: 10n, status: "consumed", consumedByStepId: "origin-step", consumingOrdinal: 0 }])
  })

  it("fails closed when the root input event ID does not match its exact accepted input", async () => {
    const f = fixture({ originalInputId: "00004912-9422-5000-8000-000000000001", originalPayloadInputId: "different-id" })
    await expect(readSteeringReconciliationState(f.client, { ...scope, rootInputId: null })).rejects.toThrow("steering_reconciliation_acceptance_invalid")
  })

  it("keeps the first steer pending when a goal-only Turn has no original input and the caller hint points at that steer", async () => {
    const pending = fixture({ goalOnlyWithoutOriginal: true, rootHint: "steer-1", steerStatus: "accepted", steerConsumer: null })
    const unboundScope = { ...scope, rootInputId: pending.rootHint }
    const state = await readSteeringReconciliationState(pending.client, unboundScope)
    expect(state.originalInputId).toBeNull()
    expect(state.unresolvedInputs).toEqual([{ id: "steer-1", acceptedSequence: 10n, status: "accepted", consumedByStepId: null, consumingOrdinal: null }])
    await expect(assertNoUnresolvedSteering(pending.client, unboundScope)).rejects.toThrow("steering_reconciliation_pending")
  })

  it("does not treat queued follow-ups or correctly attributed non-user steering as obligations", async () => {
    const f = fixture({ source: "automation", actor: "system" })
    const state = await readSteeringReconciliationState(f.client, scope)
    expect(state.unresolvedInputs).toEqual([])
  })

  it("fails closed for actor/source mismatch and forged original identity hints", async () => {
    const mismatch = fixture({ source: "user", actor: "system" })
    await expect(readSteeringReconciliationState(mismatch.client, scope)).rejects.toThrow("steering_reconciliation_acceptance_invalid")
    const wrongItem = fixture({ badItem: true })
    await expect(readSteeringReconciliationState(wrongItem.client, scope)).rejects.toThrow("steering_reconciliation_acceptance_invalid")
    const wrongCorrelation = fixture({ badCorrelation: true })
    await expect(readSteeringReconciliationState(wrongCorrelation.client, scope)).rejects.toThrow("steering_reconciliation_acceptance_invalid")
    const wrongHint = fixture({ rootHint: "steer-1" })
    await expect(readSteeringReconciliationState(wrongHint.client, { ...scope, rootInputId: wrongHint.rootHint })).rejects.toThrow("steering_reconciliation_original_input_mismatch")
  })

  it("requires the actual consuming Root Step checkpoint and rejects unconsumed steers at the gate", async () => {
    const missing = fixture({ checkpointIds: ["original-input"] })
    await expect(readSteeringReconciliationState(missing.client, scope)).rejects.toThrow("steering_reconciliation_consumption_invalid")
    const pending = fixture({ steerStatus: "accepted", steerConsumer: null })
    const state = await readSteeringReconciliationState(pending.client, scope)
    expect(state.unresolvedInputs[0]?.status).toBe("accepted")
    await expect(assertNoUnresolvedSteering(pending.client, scope)).rejects.toThrow("steering_reconciliation_pending")
  })

  it("replays an earlier keep after restart while a newly accepted steer remains pending on an empty later-Step checkpoint", async () => {
    const f = fixture({ laterDecision: true, freshSteer: true })
    const laterScope = { ...scope, stepId: "later-step" }
    const state = await readSteeringReconciliationState(f.client, laterScope)
    expect(state.unresolvedInputs).toEqual([{ id: "steer-2", acceptedSequence: 15n, status: "consumed", consumedByStepId: "origin-step", consumingOrdinal: 0 }])
    expect(state).not.toHaveProperty("latestUserRevision")
    expect(state.lastReconciledInputThroughSequence).toBe(10n)
    await expect(assertNoUnresolvedSteering(f.client, laterScope)).rejects.toThrow("steering_reconciliation_pending")
  })

  it("streams more than 256 valid accepted steers and receipts while retaining only current unresolved inputs", async () => {
    const f = longReadFixture(270)
    const state = await readSteeringReconciliationState(f.client, scope)
    const inputPages = f.calls.filter(call => call.sql.includes('FROM "agent_inputs"') && call.sql.includes('ORDER BY "acceptedSequence", "id"'))
    const receiptPages = f.calls.filter(call => call.sql.includes('event."type" = $3') && call.values?.[2] === "agent.plan.reconciliation")
    expect(state.unresolvedInputs).toEqual([])
    expect(state).not.toHaveProperty("resolvedInputIds")
    expect(inputPages.length).toBeGreaterThan(4)
    expect(inputPages.every(call => call.sql.includes("LIMIT 64") && call.sql.includes('"acceptedSequence" > $4::bigint'))).toBe(true)
    expect(receiptPages.length).toBeGreaterThan(4)
    expect(receiptPages.every(call => call.sql.includes("LIMIT 64") && call.sql.includes('event."sequence" > $4::bigint'))).toBe(true)
    expect(Math.max(...f.calls.map(call => call.rows))).toBeLessThanOrEqual(64)
  })

  it("keeps accepted-sequence order when a page detail query returns rows in reverse order", async () => {
    const f = longReadFixture(3, -1, true)
    const state = await readSteeringReconciliationState(f.client, scope)
    expect(f.detailPageIds[0]).toEqual(["steer-0002", "steer-0001", "steer-0000", "original-input"])
    expect(state.unresolvedInputs).toEqual([])
  })

  it("returns exactly 128 accepted or queued steers when none has a consumer", async () => {
    const f = capacityReadFixture(128)
    const state = await readSteeringReconciliationState(f.client, scope)
    expect(state.unresolvedInputs).toHaveLength(128)
    expect(state.unresolvedInputs.every(row => row.consumedByStepId === null && ["accepted", "queued"].includes(row.status))).toBe(true)
  })

  it("accepts raw or exactly redacted UUID input IDs with the same safe caller-ID projection", async () => {
    const stored = input("00004912-9422-5000-8000-000000000001", "steer", "accepted", "2", null)
    stored.clientMessageId = "4912-9422-1234"
    for (const inputId of [stored.id, redactSensitiveText(stored.id)]) {
      const f = cursorFixture({ entries: [], currentStepId: scope.stepId, currentOrdinal: 1, currentCursor: "2", inputs: [stored],
        acceptedPatch: { acceptedPayload: { inputId, clientMessageId: redactSensitiveText(stored.clientMessageId),
          delivery: "steer", source: "user", disposition: "steered" } } })
      const state = await readSteeringReconciliationState(f.client, scope)
      expect(state.unresolvedInputs.map(row => row.id)).toEqual([stored.id])
    }
  })

  it("matches distinct raw caller IDs with one safe projection by their own sequence and item", async () => {
    const first = input("steer-a", "steer", "accepted", "2", null)
    first.clientMessageId = "request-415-555-0100"
    const second = input("steer-b", "steer", "accepted", "3", null)
    second.clientMessageId = "request-415 555 0100"
    expect(first.clientMessageId).not.toBe(second.clientMessageId)
    expect(redactSensitiveText(first.clientMessageId)).toBe(redactSensitiveText(second.clientMessageId))

    const f = cursorFixture({ entries: [], currentStepId: scope.stepId, currentOrdinal: 1, currentCursor: "3", inputs: [first, second] })
    const state = await readSteeringReconciliationState(f.client, scope)
    expect(state.unresolvedInputs.map(row => [row.id, row.acceptedSequence])).toEqual([["steer-a", 2n], ["steer-b", 3n]])
  })

  it.each([
    ["a wrong safe caller-ID projection", { acceptedPayload: { inputId: "steer-a", clientMessageId: "different", delivery: "steer", source: "user", disposition: "steered" } }],
    ["a redacted non-UUID input ID", { acceptedPayload: { inputId: "[REDACTED_PHONE]", clientMessageId: "steer-a-message", delivery: "steer", source: "user", disposition: "steered" } }],
    ["non-null event causation", { acceptedEventCausationId: "other-event" }],
    ["a Step-bound accepted item", { acceptedItemStepId: "step-a" }],
    ["changed immutable item parts", { acceptedItemContent: { parts: [{ type: "text", text: "changed" }], clientMessageId: "steer-a-message", source: "user", disposition: "steered" } }],
  ])("fails closed on %s", async (_label, acceptedPatch) => {
    const stored = input("steer-a", "steer", "accepted", "2", null)
    const f = cursorFixture({ entries: [], currentStepId: scope.stepId, currentOrdinal: 1, currentCursor: "2", inputs: [stored], acceptedPatch })
    await expect(readSteeringReconciliationState(f.client, scope)).rejects.toThrow("steering_reconciliation_acceptance_invalid")
  })

  it("fails closed when stored inputs share an accepted sequence", async () => {
    const first = input("steer-a", "steer", "accepted", "2", null)
    const second = input("steer-b", "steer", "accepted", "2", null)
    const f = cursorFixture({ entries: [], currentStepId: scope.stepId, currentOrdinal: 1, currentCursor: "2", inputs: [first, second] })
    await expect(readSteeringReconciliationState(f.client, scope)).rejects.toThrow("steering_reconciliation_input_sequence_ambiguous")
  })

  it("fails closed on the 129th unresolved accepted or queued steer", async () => {
    const f = capacityReadFixture(129)
    await expect(readSteeringReconciliationState(f.client, scope)).rejects.toThrow("steering_reconciliation_unresolved_overflow")
  })

  it("reclaims capacity after one provenance-valid receipt covers 128 consumed steers", async () => {
    const f = capacityReadFixture(128, 128)
    const state = await readSteeringReconciliationState(f.client, f.scope)
    expect(state.unresolvedInputs).toHaveLength(128)
    expect(state.unresolvedInputs.map(row => row.id)).toEqual(Array.from({ length: 128 }, (_, index) => `steer-${String(index + 128).padStart(4, "0")}`))
    expect(state.unresolvedInputs.every(row => ["accepted", "queued"].includes(row.status) && row.consumedByStepId === null)).toBe(true)
  })

  it("fails closed when a malformed receipt appears after earlier history pages", async () => {
    const f = longReadFixture(270, 269)
    await expect(readSteeringReconciliationState(f.client, scope)).rejects.toThrow("steering_reconciliation_receipt_invalid")
    expect(f.calls.filter(call => call.sql.includes('event."type" = $3')).length).toBeGreaterThan(4)
  })

  it("tracks the latest validated user revise across later keep and empty operational repair receipts", async () => {
    const steers = [input("steer-one", "steer", "consumed", "10", "consumer-one"),
      input("steer-two", "steer", "consumed", "20", "consumer-two"), input("steer-three", "steer", "consumed", "30", "consumer-three")]
    const entries = [
      historyEntry(legacyReceipt("v2", "user-revise-one", "10", [steers[0]!.id], "user-revise-one"), 1),
      historyEntry(legacyReceipt("v2", "user-revise-two", "20", [steers[1]!.id], "user-revise-two", 3), 3),
      historyEntry(legacyReceipt("v1", "later-keep", "30", [steers[2]!.id], "later-keep", 5), 5),
      historyEntry(operationalFailureReceipt("empty-operational-repair", "30", 5, "empty-repair"), 6),
    ]
    historyOverride.entries = entries
    const consumers = steers.map((steer, index) => ({ id: steer.consumedByStepId, taskId: scope.rootTaskId,
      ordinal: index * 2, attempt: 1, status: "completed", inputThroughSequence: steer.acceptedSequence, consumedInputIds: [steer.id] }))
    const f = cursorFixture({ entries, currentStepId: "current-step", currentOrdinal: 7, currentCursor: "30", currentRevision: 6, inputs: steers, consumers })
    const state = await readSteeringReconciliationState(f.client, { ...scope, stepId: "current-step" })
    expect(state.latestUserRevision).toEqual({ resultingRevision: 5, stepId: "user-revise-two", inputThroughSequence: 20n,
      decisionStepOrdinal: 3, decisionStepAttempt: 1,
      acceptedSteerInputs: [{ id: "steer-two", acceptedSequence: 20n }],
      soleSteerSequence: 20n, previousUserRevisionInputThroughSequence: 10n })
    expect(state.lastReconciledInputThroughSequence).toBe(30n)
    expect(state.unresolvedInputs).toEqual([])
  })

  it("omits the sole-steer cursor when a validated revise covers multiple owned steers", async () => {
    const steers = [input("steer-a", "steer", "consumed", "10", "consumer-a"), input("steer-b", "steer", "consumed", "11", "consumer-b")]
    const entries = [historyEntry(legacyReceipt("v2", "multi-revise", "11", steers.map(row => row.id), "multi"), 1)]
    historyOverride.entries = entries
    const consumers = steers.map((steer, index) => ({ id: steer.consumedByStepId, taskId: scope.rootTaskId, ordinal: index,
      attempt: 1, status: "completed", inputThroughSequence: steer.acceptedSequence, consumedInputIds: [steer.id] }))
    const f = cursorFixture({ entries, currentStepId: "later-step", currentOrdinal: 2, currentCursor: "11", inputs: steers, consumers })
    const state = await readSteeringReconciliationState(f.client, { ...scope, stepId: "later-step" })
    expect(state.latestUserRevision).toEqual({ resultingRevision: 3, stepId: "multi-revise", inputThroughSequence: 11n,
      decisionStepOrdinal: 1, decisionStepAttempt: 1,
      acceptedSteerInputs: [{ id: "steer-a", acceptedSequence: 10n }, { id: "steer-b", acceptedSequence: 11n }] })
    expect(state.lastReconciledInputThroughSequence).toBe(11n)
  })

  it("allows a consumed steer receipt followed by an empty branch receipt at the same stored Step cursor", async () => {
    const steer = input("steer-1", "steer", "consumed", "10", "consumer-step")
    const entries = [
      historyEntry(legacyReceipt("v1", "decision-one", "10", [steer.id], "consumed"), 1),
      historyEntry(branchReceipt("decision-two", "10", 1, "empty-after-consumption", 61), 2),
    ]
    historyOverride.entries = entries
    const f = cursorFixture({ entries, currentStepId: "decision-three", currentOrdinal: 3, currentCursor: "10", currentRevision: 4,
      inputs: [steer], consumers: [{ id: "consumer-step", taskId: scope.rootTaskId, ordinal: 0, attempt: 1,
        status: "completed", inputThroughSequence: "10", consumedInputIds: [steer.id] }] })
    const state = await readSteeringReconciliationState(f.client, { ...scope, stepId: "decision-three" })
    expect(state.unresolvedInputs).toEqual([])
    expect(state.decisionInputThroughSequence).toBe(10n)
  })

  it("allows an empty v3 receipt at the same cursor as its own current Step", async () => {
    const entries = [historyEntry(branchReceipt("same-step", "10", 1, "same-step", 70), 1)]
    historyOverride.entries = entries
    const f = cursorFixture({ entries, currentStepId: "same-step", currentOrdinal: 1, currentCursor: "10", currentRevision: 4 })
    const state = await readSteeringReconciliationState(f.client, { ...scope, stepId: "same-step" })
    expect(state.decisionStepId).toBe("same-step")
    expect(state.unresolvedInputs).toEqual([])
  })

  it("retains repeated empty v3 receipts at one cursor across later Steps", async () => {
    const entries = [
      historyEntry(branchReceipt("first-empty-step", "10", 1, "first-empty", 80), 1),
      historyEntry(branchReceipt("later-empty-step", "10", 4, "later-empty", 83), 2),
    ]
    historyOverride.entries = entries
    const f = cursorFixture({ entries, currentStepId: "current-step", currentOrdinal: 3, currentCursor: "10", currentRevision: 7 })
    const state = await readSteeringReconciliationState(f.client, { ...scope, stepId: "current-step" })
    expect(state.unresolvedInputs).toEqual([])
    expect(state.decisionStepId).toBe("current-step")
  })

  it("accepts an empty validated v4 receipt at its own persisted decision-Step cursor", async () => {
    const entries = [historyEntry(failedBranchReceipt("same-v4-step", "10", 1, "same-step", 110), 1)]
    historyOverride.entries = entries
    const f = cursorFixture({ entries, currentStepId: "same-v4-step", currentOrdinal: 1, currentCursor: "10", currentRevision: 3 })
    const state = await readSteeringReconciliationState(f.client, { ...scope, stepId: "same-v4-step" })
    expect(state.decisionStepId).toBe("same-v4-step")
    expect(state.unresolvedInputs).toEqual([])
  })

  it("retains repeated empty v4 branch receipts at one cursor across later Steps", async () => {
    const entries = [
      historyEntry(failedBranchReceipt("first-failed-step", "10", 1, "first-empty", 120), 1),
      historyEntry(failedBranchReceipt("later-failed-step", "10", 2, "later-empty", 123), 2),
    ]
    historyOverride.entries = entries
    const f = cursorFixture({ entries, currentStepId: "current-step", currentOrdinal: 3, currentCursor: "10", currentRevision: 4 })
    const state = await readSteeringReconciliationState(f.client, { ...scope, stepId: "current-step" })
    expect(state.unresolvedInputs).toEqual([])
    expect(state.decisionStepId).toBe("current-step")
  })

  it("rejects a decreasing v4 checkpoint and never infers an omitted consumed steer", async () => {
    const decreasing = [
      historyEntry(failedBranchReceipt("first-failed-step", "10", 1, "decrease-first", 130), 1),
      historyEntry(failedBranchReceipt("second-failed-step", "9", 2, "decrease-second", 133), 2),
    ]
    historyOverride.entries = decreasing
    const lower = cursorFixture({ entries: decreasing, currentStepId: "current-step", currentOrdinal: 3, currentCursor: "10", currentRevision: 4 })
    await expect(readSteeringReconciliationState(lower.client, { ...scope, stepId: "current-step" }))
      .rejects.toThrow("steering_reconciliation_receipt_history_invalid")

    const steer = input("steer-1", "steer", "consumed", "10", "consumer-step")
    const omitted = [historyEntry(failedBranchReceipt("empty-failed-step", "10", 1, "omitted-steer", 140), 1)]
    historyOverride.entries = omitted
    const f = cursorFixture({ entries: omitted, currentStepId: "current-step", currentOrdinal: 2, currentCursor: "10", currentRevision: 3,
      inputs: [steer], consumers: [{ id: "consumer-step", taskId: scope.rootTaskId, ordinal: 0, attempt: 1,
        status: "completed", inputThroughSequence: "10", consumedInputIds: [steer.id] }] })
    await expect(readSteeringReconciliationState(f.client, { ...scope, stepId: "current-step" }))
      .rejects.toThrow("steering_reconciliation_receipt_incomplete")
  })

  it.each(["v1", "v2"] as const)("rejects repeated equal-cursor legacy %s receipts", async version => {
    const steer = input("steer-1", "steer", "consumed", "10", "consumer-step")
    const entries = [
      historyEntry(legacyReceipt("v1", "decision-one", "10", [steer.id], "first-legacy"), 1),
      historyEntry(legacyReceipt(version, "decision-two", "10", [steer.id], `second-${version}`), 2),
    ]
    historyOverride.entries = entries
    const f = cursorFixture({ entries, currentStepId: "decision-three", currentOrdinal: 3, currentCursor: "10", currentRevision: 10,
      inputs: [steer], consumers: [{ id: "consumer-step", taskId: scope.rootTaskId, ordinal: 0, attempt: 1,
        status: "completed", inputThroughSequence: "10", consumedInputIds: [steer.id] }] })
    await expect(readSteeringReconciliationState(f.client, { ...scope, stepId: "decision-three" }))
      .rejects.toThrow("steering_reconciliation_receipt_history_invalid")
  })

  it("rejects a decreasing checkpoint even when both receipts are empty v3 branch decisions", async () => {
    const entries = [
      historyEntry(branchReceipt("first-step", "10", 1, "decrease-first", 90), 1),
      historyEntry(branchReceipt("second-step", "9", 4, "decrease-second", 93), 2),
    ]
    historyOverride.entries = entries
    const f = cursorFixture({ entries, currentStepId: "current-step", currentOrdinal: 3, currentCursor: "10", currentRevision: 7 })
    await expect(readSteeringReconciliationState(f.client, { ...scope, stepId: "current-step" }))
      .rejects.toThrow("steering_reconciliation_receipt_history_invalid")
  })

  it("does not infer a consumed steer omitted from an empty v3 receipt", async () => {
    const steer = input("steer-1", "steer", "consumed", "10", "consumer-step")
    const entries = [historyEntry(branchReceipt("empty-step", "10", 1, "omitted-steer", 100), 1)]
    historyOverride.entries = entries
    const f = cursorFixture({ entries, currentStepId: "current-step", currentOrdinal: 2, currentCursor: "10", currentRevision: 4,
      inputs: [steer], consumers: [{ id: "consumer-step", taskId: scope.rootTaskId, ordinal: 0, attempt: 1,
        status: "completed", inputThroughSequence: "10", consumedInputIds: [steer.id] }] })
    await expect(readSteeringReconciliationState(f.client, { ...scope, stepId: "current-step" }))
      .rejects.toThrow("steering_reconciliation_receipt_incomplete")
    expect(f.calls.some(call => call.sql.includes('INSERT INTO "agent_outbox"'))).toBe(false)
  })
})
