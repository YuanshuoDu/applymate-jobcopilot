import { describe, expect, it, vi } from "vitest"
import type { PoolClient } from "pg"
import { Value } from "@sinclair/typebox/value"

import { loadCanonicalTurnState } from "./canonical-turn-state.js"
import * as durableWaitConsumer from "./subagents/durable-wait-consumer.js"
import { projectDurableWaitOutcome } from "./subagents/durable-wait-dependency-revalidation.js"
import { taskGraphDenialCheckpointReader } from "./canonical-turn-runtime-turn-setup.js"
import { mergeTaskGraphCurrentObservation } from "./canonical-turn-task-graph-context.js"
import { executionOwnerFence } from "./execution-owner.js"
import { appendTaskGraphProposal, TASK_GRAPH_LIMITS } from "./planning/task-graph.js"
import { evaluateTaskGraphObjectiveCoverage } from "./planning/task-graph-objective-coverage.js"
import { resolveRootTaskVerificationRequirements } from "./context/root-task-objective.js"
import { hasOverlappingTaskGraphRepair } from "./subagents/task-graph-repair-conflicts.js"
import { taskGraphCreateCapacityAllowed } from "./subagents/task-graph-pg-create-capacity.js"
import { validateTaskGraphRepairTargets } from "./subagents/task-graph-pg-create-repair-validation.js"
import { createTaskGraphPlanningTool, type TaskGraphProposalInput } from "./tools/planning-executors.js"
import { withObjectiveLastSlotRepairContext } from "./turns/task-graph-last-slot-repair-guidance.js"
import {
  evaluateTaskGraphVerification, TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, TASK_GRAPH_VERIFICATION_SCHEMA_VERSION,
  type TaskGraphVerificationContract,
} from "./planning/task-graph-verification.js"
import { TASK_GRAPH_RESULT_PROJECTION_SCHEMA, type TaskGraphCurrentNode, type TaskGraphCurrentState, type TaskGraphScheduleReceipt } from "./subagents/task-graph-command-port.js"
import { ROLE_RESULT_SCHEMA } from "./subagents/role-results.js"
import { currentTaskGraph, loadTaskGraph, type GraphTaskRow } from "./subagents/task-graph-pg-state.js"
import { TASK_GRAPH_FINAL_SUMMARY_BINDING } from "./subagents/task-graph-final-summary-binding.js"
import { TASK_GRAPH_VERIFIER_VERSION, taskGraphResultDigest } from "./subagents/task-graph-pg-verification.js"
import { TASK_GRAPH_ITEM_TYPE, TASK_GRAPH_SNAPSHOT_VERSION, taskGraphItemId, taskGraphProposalKey, type StoredTaskGraphNode } from "./subagents/task-graph-snapshot.js"
import { tagTaskGraphRepairRecovery } from "./turns/completion-recovery-context.js"
import { createTaskGraphDenialProgressTracker } from "./turns/task-graph-denial-progress.js"
import { assertCompletionAllowed, checkTaskGraphTerminalVerification } from "./turns/turn-execution-completion-gate.js"
import type { TurnEngineStep } from "./turns/turn-engine-types.js"
import { prepareTurnExecutionModelRequest } from "./turns/turn-execution-model-step.js"
import { READ_TASK_GRAPH_DENIAL_CHECKPOINT, TASK_GRAPH_DENIAL_CHECKPOINT, type TurnEngineCompletionGate } from "./turns/turn-execution-types.js"
import { AGENT_STREAM_SCHEMA_VERSION, OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, REVIEWED_APPLICATION_REVIEW_INTENT, SELECTED_JOB_BATCH_PREPARATION_INTENT } from "@jobcopilot/agent-protocol"
import * as agendaProof from "./turns/turn-committed-agenda-resume.js"
import * as retiredAgenda from "./turns/turn-retired-agenda-resume.js"
import { sha256Hex } from "./context/context-compaction-canonical.js"
import { snapshotChecksum } from "./context/context-snapshot-canonical.js"
import { CONTEXT_SNAPSHOT_SCHEMA_VERSION, ContextSnapshotError, type ContextSnapshotContent } from "./context/context-snapshot-types.js"
import { projectSelectedJobMemory } from "./context/selected-job-memory.js"
import { contextToModelMessages } from "./turns/turn-engine-messages.js"
import { STEERING_MARKER_EVENT_TYPE, steeringMarkerIdempotencyKey, type SteeringMarkerPayload } from "./context/steering-marker.js"
import { buildCognitiveActionAgenda } from "./turns/cognitive-action-agenda.js"
import { buildCognitiveAgendaReceipt, COGNITIVE_AGENDA_EVENT_TYPE, cognitiveAgendaReceiptIdempotencyKey } from "./turns/cognitive-agenda-receipt.js"
import { TASK_GRAPH_DENIAL_CHECKPOINT_EVENT_TYPE } from "./turns/task-graph-denial-resume.js"
import { buildTaskGraphDenialCheckpoint, TASK_GRAPH_DENIAL_CHECKPOINT_SCHEMA, type TaskGraphDenialCheckpoint } from "./turns/task-graph-terminal-assessment.js"
import type { ModelAdapter } from "@jobcopilot/agent-model"
import type { InputContentPart } from "@jobcopilot/agent-protocol/input"
import { StepContextBuilder, type ContextHistoryEntry } from "./context/step-context-builder.js"
import type { InputClaimStore, InputClaimTransaction } from "./context/input-claim-store.js"
import { buildModelRequest } from "./turns/turn-engine-messages.js"
import { NATIVE_VERIFICATION_CONTROL_SCHEMA, NATIVE_VERIFICATION_MODEL_REPORT_SCHEMA, NATIVE_VERIFICATION_PACKET_SCHEMA, digestNativeVerificationValue, type NativeVerificationControl, type NativeVerificationPacket } from "./subagents/native-verification-contract.js"
import { createNativeVerificationContext } from "./subagents/native-verification-packet.js"
import { attachNativeVerificationReport, parseNativeVerificationModelReport } from "./subagents/native-verification-report.js"
import { questionId, questionItemId } from "./turns/turn-question-store-guards.js"
import { TURN_QUESTION_INTENT_SCHEMA } from "./turns/turn-question-contract.js"
import { TURN_QUESTION_PLANNING_EVENT_TYPE, TURN_QUESTION_PLANNING_SCHEMA_VERSION, turnQuestionPlanningEventKey } from "./turns/turn-question-planning-contract.js"
import { ROOT_CHILD_STEP_BUDGET_ENABLED_ENV } from "./turns/turn-engine-root-step-reservations.js"
import { takeRepairRepetitionPrior } from "./turns/task-graph-repair-repetition-resume.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION as REPAIR_VERIFICATION_SCHEMA } from "./planning/task-graph-verification.js"

const lease = {
  turnId: "turn-1", sessionId: "session-1", ownerId: "worker-1", userId: "user-1", leaseVersion: 1,
  leaseStartedAt: new Date("2026-09-09T00:00:00.000Z"), leaseExpiresAt: new Date("2026-09-10T00:01:00.000Z"),
}

function persistedSnapshotRow(id: string, value: unknown, version = 1, cursor?: string) {
  const content = value as ContextSnapshotContent
  const throughSequence = cursor ?? content.throughSequence
  const base = { sessionId: content.sessionId, throughSequence: BigInt(throughSequence), version, content }
  return {
    id,
    sessionId: base.sessionId,
    throughSequence,
    version,
    schemaVersion: CONTEXT_SNAPSHOT_SCHEMA_VERSION,
    content,
    summary: "Test snapshot summary",
    checksum: snapshotChecksum(base),
    inputTokens: content.tokenAccounting.totalInputTokens,
    outputTokens: content.tokenAccounting.totalOutputTokens,
    estimatedCostUsd: content.tokenAccounting.totalCostUsd.toFixed(8),
    tokenAccounting: content.tokenAccounting,
    createdAt: new Date("2026-10-27T00:00:00.000Z"),
  }
}

const markerPayload = (kind: "observed" | "applied" = "observed"): SteeringMarkerPayload => ({
  schemaVersion: "agent-harness.steering-marker.v1", kind, status: kind, sessionId: "session-1", turnId: "turn-1", taskId: "root-1",
  stepId: "step-1", inputId: "input-1", idempotencyKey: steeringMarkerIdempotencyKey("session-1", "turn-1", "input-1"), obligationId: "obligation-1",
  goalRevision: 1, planRevision: 1, acceptedSequence: "4",
})
const markerEvent = (kind: "observed" | "applied" = "observed", sequence = "4"): Record<string, unknown> => ({
  id: `marker-${kind}`, type: STEERING_MARKER_EVENT_TYPE, actor: "system", userId: "user-1", sessionId: "session-1", turnId: "turn-1",
  taskId: "root-1", sequence, payload: markerPayload(kind),
})
function agendaEvent(sequence = "20", patch: Record<string, unknown> = {}, fence?: { inputThroughSequence: bigint; consumedInputIds: readonly string[] }): Record<string, unknown> {
  const value = buildCognitiveAgendaReceipt({ sessionId: "session-1", turnId: "turn-1", taskId: "root-1", stepId: "step-1", ...(fence ?? {}), agenda: buildCognitiveActionAgenda({ schemaVersion: "agent-harness.v2", sessionId: "session-1", turnId: "turn-1", stepId: "step-1", inputThroughSequence: 1n, consumedInputIds: [], canonicalJson: "{}", blocks: [] }) })
  if (!value) throw new Error("agenda fixture should be valid")
  return { id: `agenda-${sequence}`, type: COGNITIVE_AGENDA_EVENT_TYPE, actor: "system", userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: null, sequence, payload: { ...value, ...patch } }
}

function pool(rows: { turn?: Record<string, unknown>; liveTurnRows?: Record<string, unknown>[]; liveTurnChecks?: readonly Record<string, unknown>[][]; steps?: Record<string, unknown>[]; items?: Record<string, unknown>[]; questionItems?: Record<string, unknown>[]; inputs?: Record<string, unknown>[]; events?: Record<string, unknown>[]; questionEvents?: Record<string, unknown>[]; planningEvents?: Record<string, unknown>[]; snapshots?: Record<string, unknown>[]; nativeRoots?: Record<string, unknown>[]; candidateRootRows?: Record<string, unknown>[]; historyTurns?: Record<string, unknown>[]; nativeControls?: Record<string, unknown>[]; steerGuard?: unknown; reviewedApproval?: Record<string, unknown>; priorTurns?: Record<string, unknown>[]; priorQuestions?: Record<string, unknown>[]; priorCalls?: Record<string, unknown>[]; priorSteps?: Record<string, unknown>[]; priorQuestionEvents?: Record<string, unknown>[]; proofHint?: boolean; commitTag?: string; commitError?: boolean }) {
  let liveTurnCheckIndex = 0
  const client = { query: vi.fn(async (sql: string, values?: readonly unknown[]) => {
    if (sql === "COMMIT") { if (rows.commitError) throw new Error("commit_ack_lost"); return { rows: [], rowCount: 0, command: rows.commitTag ?? "COMMIT" } }
    if (sql.includes('SELECT "id" FROM "agent_events"') && sql.includes("agenda_superseded_by_steer")) {
      const found = (rows.events ?? []).filter(event => event.type === "step.completed" && event.idempotencyKey === values?.[3])
      return { rows: found, rowCount: found.length }
    }
    if (sql.includes('turn."source" = \'user\'') && sql.includes('event."type" = \'cognitive.agenda\'')) return { rows: rows.proofHint ? [{ id: "turn-1" }] : [], rowCount: rows.proofHint ? 1 : 0 }
    if (sql.includes('SELECT EXISTS') && sql.includes('FROM "agent_inputs"')) return { rows: [{ hasSteer: Object.hasOwn(rows, "steerGuard") ? rows.steerGuard : false }], rowCount: 1 }
    if (sql.includes('FROM "sub_agent_tasks" AS candidate_root')) return { rows: rows.candidateRootRows ?? [], rowCount: rows.candidateRootRows?.length ?? 0 }
    if (sql.includes('AS "leaseLive"') && sql.includes('FROM "agent_turns"')) {
      const liveRows = rows.liveTurnChecks?.[liveTurnCheckIndex++] ?? rows.liveTurnRows ?? [{ id: "turn-1", leaseLive: true }]
      return { rows: liveRows, rowCount: liveRows.length }
    }
    if (sql.includes('FROM "sub_agent_tasks" AS root')) return { rows: rows.nativeRoots ?? [], rowCount: rows.nativeRoots?.length ?? 0 }
    if (sql.includes('FROM "agent_turns" AS turn') && sql.includes('JOIN "sub_agent_tasks" AS root')) return { rows: rows.historyTurns ?? [], rowCount: rows.historyTurns?.length ?? 0 }
    if (sql.includes('FROM "sub_agent_tasks" AS task')) return { rows: rows.nativeControls ?? [], rowCount: rows.nativeControls?.length ?? 0 }
    if (sql.includes('SELECT active_turn."createdAt"')) return { rows: [{ createdAt: new Date("2026-10-07T00:00:00.000Z") }], rowCount: 1 }
    if (sql.includes('SELECT prior."id"')) return { rows: rows.priorTurns ?? [], rowCount: rows.priorTurns?.length ?? 0 }
    if (sql.includes('SELECT "id" FROM "agent_turns"') && sql.includes('"rootTaskId"')) {
      const owned = rows.turn && rows.turn.rootTaskId === values?.[3]
      return { rows: owned ? [{ id: "turn-1" }] : [], rowCount: owned ? 1 : 0 }
    }
    if (sql.includes('FROM "agent_items" AS question')) return { rows: rows.priorQuestions ?? [], rowCount: rows.priorQuestions?.length ?? 0 }
    if (sql.includes('FROM "agent_items" AS call')) return { rows: rows.priorCalls ?? [], rowCount: rows.priorCalls?.length ?? 0 }
    if (sql.startsWith('SELECT "id", "status", "content",') && sql.includes('FROM "agent_items"') && sql.includes('"type" = \'tool_call\'')) {
      const exactAttempt = rows.steps?.some(step => step.id === values?.[2] && Number(step.attempt) === 1)
      const result = exactAttempt ? (rows.items ?? []).filter(item => item.type === "tool_call" && item.stepId === values?.[2]
        && item.taskId === values?.[3] && (item.content as Record<string, unknown> | undefined)?.toolCallId === values?.[4])
        : []
      return { rows: result, rowCount: result.length }
    }
    if (sql.includes('FROM "agent_steps" AS step') && sql.includes('WHERE step."id" = $1')) {
      const result = (rows.steps ?? []).filter(step => step.id === values?.[0])
      return { rows: result, rowCount: result.length }
    }
    if (sql.includes('FROM "agent_steps" AS step')) return { rows: rows.priorSteps ?? [], rowCount: rows.priorSteps?.length ?? 0 }
    if (sql.includes('FROM "agent_items" AS item') && values?.[1] === "prior-turn") return { rows: rows.priorQuestions ?? [], rowCount: rows.priorQuestions?.length ?? 0 }
    if (sql.includes('FROM "agent_items" AS item') && sql.includes('WHERE item."id" = $1')) {
      const result = (rows.questionItems ?? []).filter(item => item.id === values?.[0])
      return { rows: result, rowCount: result.length }
    }
    if (sql.includes('"input"') && sql.includes('FROM "agent_turns"')) return { rows: rows.turn ? [{ id: "turn-1", sessionId: "session-1", userId: "user-1", status: "in_progress", leaseOwnerId: lease.ownerId, leaseVersion: lease.leaseVersion, leaseExpiresAt: lease.leaseExpiresAt, createdAt: new Date("2026-10-06T10:00:00.000Z"), ...rows.turn }] : [], rowCount: rows.turn ? 1 : 0 }
    if (sql.includes('MAX("ordinal")')) return { rows: [{ maxOrdinal: Math.max(...(rows.steps ?? []).map(step => Number(step.ordinal ?? -1)), -1) }], rowCount: 1 }
    if (sql.includes('FROM "agent_steps"')) return { rows: (rows.steps ?? []).filter(step => step.taskId === undefined || step.taskId === null || step.taskId === values?.[2]), rowCount: rows.steps?.length ?? 0 }
    if (sql.includes('FROM "agent_events"') && sql.includes('"idempotencyKey" = ANY')) return { rows: rows.planningEvents ?? [], rowCount: rows.planningEvents?.length ?? 0 }
    if (sql.includes('FROM "agent_events"') && sql.includes('event."itemId" = ANY')) {
      const result = values?.[1] === "prior-turn" ? rows.priorQuestionEvents ?? [] : rows.questionEvents ?? []
      return { rows: result, rowCount: result.length }
    }
    if (sql.includes('FROM "agent_events"')) {
      const readsToolStarts = sql.includes("'tool_call.started'")
      const redactsReceiptPayload = sql.includes("'tool_call.started') THEN NULL")
      const projected = (rows.events ?? []).filter(event => (event.type !== "tool_call.started" || readsToolStarts)
        && (event.taskId === undefined || event.taskId === null || event.taskId === values?.[2]))
        .map(event => redactsReceiptPayload && ["item.started", "item.delta", "item.completed", "tool_call.started"].includes(String(event.type))
          ? { ...event, payload: null } : event)
      return { rows: projected, rowCount: projected.length }
    }
    if (sql.includes('FROM "agent_items"')) {
      if (sql.includes('item."type" = \'question\'')) return { rows: rows.questionItems ?? [], rowCount: rows.questionItems?.length ?? 0 }
      if (sql.includes('"type" = \'tool_call\'') || sql.includes('"type" = \'tool_result\'')) {
        const type = sql.includes('"type" = \'tool_call\'') ? "tool_call" : "tool_result"
        const result = (rows.items ?? []).filter(item => item.type === type && item.stepId === values?.[2]
          && item.taskId === values?.[3] && (item.content as Record<string, unknown> | undefined)?.toolCallId === values?.[4])
        return { rows: result, rowCount: result.length }
      }
      const filtered = sql.includes('item_task') ? (rows.items ?? []).filter(item => item.taskId === undefined || item.taskId === null || item.taskId === "root-1") : (rows.items ?? []).filter(item => item.taskId === undefined || item.taskId === null || item.taskId === values?.[2])
      return { rows: filtered, rowCount: filtered.length }
    }
    if (sql.includes('FROM "agent_context_snapshots"')) {
      const snapshots = rows.snapshots ?? []
      const selected = sql.includes('WHERE snapshot."id" = $1')
        ? snapshots.filter(snapshot => snapshot.id === values?.[0])
        : [...snapshots].sort((left, right) => {
          const leftSequence = BigInt(String(left.throughSequence))
          const rightSequence = BigInt(String(right.throughSequence))
          return leftSequence > rightSequence ? -1 : leftSequence < rightSequence ? 1 : Number(right.version ?? 0) - Number(left.version ?? 0)
        }).slice(0, 1)
      return { rows: selected, rowCount: selected.length }
    }
    if (sql.includes('FROM "agent_inputs" AS accepted')) {
      const [turnId, sessionId, userId, clientMessageId, content, stepId, approvalId, jobId] = values ?? []
      const approval = rows.reviewedApproval
      const priorDecision = approval?.id === approvalId && approval?.userId === userId && approval?.sessionId === sessionId
        && approval?.turnId === turnId && approval?.jobId === jobId && approval?.type === "review_application"
        && (approval?.status === "approved" || approval?.status === "rejected") && approval?.consumedAt === null
      const accepted = (rows.inputs ?? []).filter(input => input.targetTurnId === turnId && input.sessionId === sessionId
        && input.userId === userId && input.clientMessageId === clientMessageId && JSON.stringify(input.content) === content
        && input.delivery === "follow_up" && input.cancelledAt === null
        && (((input.status === "accepted" || input.status === "queued") && input.consumedByStepId === null && input.consumedAt === null)
          || (priorDecision && input.status === "consumed" && input.consumedByStepId === stepId && input.consumedAt != null)))
      return { rows: accepted.map(({ id }) => ({ id })), rowCount: accepted.length }
    }
    if (sql.includes('FROM "agent_inputs"')) {
      if (sql.includes('AS "historyRole"')) {
        const history = (rows.inputs ?? []).filter(input => {
          const isPriorTarget = typeof input.targetTurnId === "string" && input.targetTurnId !== values?.[2]
          const pendingFollowUp = input.delivery === "follow_up" && (input.status === "accepted" || input.status === "queued")
            && input.consumedByStepId == null && input.consumedAt == null && input.cancelledAt == null
          return isPriorTarget && !pendingFollowUp
        }).map(input => ({ ...input, historyRole: "user", historySequence: input.acceptedSequence }))
        return { rows: history, rowCount: history.length }
      }
      return { rows: rows.inputs ?? [], rowCount: rows.inputs?.length ?? 0 }
    }
    return { rows: [], rowCount: 0 }
  }), release: vi.fn() }
  return { connect: vi.fn(async () => client), client } as unknown as Pick<import("pg").Pool, "connect"> & { client: typeof client }
}

describe("loadCanonicalTurnState reviewed application request", () => {
  const intent = { ...REVIEWED_APPLICATION_REVIEW_INTENT, sourceTurnId: "source-turn", jobId: "review-job" }
  const input = {
    goal: "Review the selected materials", clientMessageId: "review-command", intent,
    content: [{ type: "text", text: "Review these materials" }],
  }
  const turn = { source: "user", executionMode: "canonical_task_graph", input, rootTaskId: "root-1",
    modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} }
  const accepted = { id: "review-input", targetTurnId: lease.turnId, sessionId: lease.sessionId, userId: lease.userId,
    clientMessageId: input.clientMessageId, content: input.content, delivery: "follow_up", status: "accepted",
    consumedByStepId: null, consumedAt: null, cancelledAt: null }
  const now = lease.leaseStartedAt

  it("restores the closed typed review and the exact still-accepted command under the existing lease lock", async () => {
    const db = pool({ turn, inputs: [
      { ...accepted, id: "another-command", clientMessageId: "wrong-command" },
      accepted,
    ] })
    const state = await loadCanonicalTurnState(db, lease, now, { consumeWaitOutcomes: true })
    expect(state).toMatchObject({
      scope: { userId: lease.userId }, source: "user", executionMode: "canonical_task_graph", intent,
      rootTaskId: "root-1", rootInputId: accepted.id, snapshot: { toolObservations: [] },
    })
    expect(db.connect).toHaveBeenCalledOnce()
    const reads = db.client.query.mock.calls
    const turnLock = reads.findIndex(([sql]) => sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE"))
    const inputRead = reads.findIndex(([sql]) => sql.includes('FROM "agent_inputs" AS accepted'))
    expect(turnLock).toBeGreaterThan(0)
    expect(inputRead).toBeGreaterThan(turnLock)
    expect(reads[inputRead]?.[0]).toContain('accepted."content"=$5::jsonb')
    expect(reads[inputRead]?.[1]).toEqual([lease.turnId, lease.sessionId, lease.userId, input.clientMessageId, JSON.stringify(input.content),
      "reviewed-application-review:terminal:turn-1", "reviewed-application-review:turn-1", intent.jobId])
    expect(reads.some(([sql]) => sql.includes('SELECT "id", "taskId", "ordinal"') || sql.includes('FROM "agent_items"'))).toBe(false)
    expect(reads.at(-1)?.[0]).toBe("COMMIT")
  })

  it.each([
    { targetTurnId: "other-turn" }, { sessionId: "other-session" }, { userId: "other-owner" }, { clientMessageId: "other-command" },
    { content: [{ type: "text", text: "Different command" }] }, { delivery: "steer" }, { cancelledAt: now },
    { status: "cancelled" }, { consumedByStepId: "prior-step", consumedAt: now },
  ])("has no admission for wrong or no longer accepted input", async row => {
    const db = pool({ turn, inputs: [{ ...accepted, ...row }] })
    await expect(loadCanonicalTurnState(db, lease, now)).resolves.not.toHaveProperty("rootInputId")
  })

  it("allows only the stable terminal checkpoint to resume an already claimed command with its decided receipt", async () => {
    const consumed = { ...accepted, status: "consumed", consumedByStepId: "reviewed-application-review:terminal:turn-1", consumedAt: now }
    const reviewedApproval = { id: "reviewed-application-review:turn-1", userId: lease.userId, sessionId: lease.sessionId,
      turnId: lease.turnId, jobId: intent.jobId, type: "review_application", status: "approved", consumedAt: null }
    await expect(loadCanonicalTurnState(pool({ turn, inputs: [consumed], reviewedApproval }), lease, now))
      .resolves.toMatchObject({ rootInputId: accepted.id })
    for (const [savedInput, receipt] of [
      [consumed, undefined], [consumed, { ...reviewedApproval, jobId: "other-job" }],
      [{ ...consumed, consumedByStepId: "another-step" }, reviewedApproval],
    ] as const) {
      await expect(loadCanonicalTurnState(pool({ turn, inputs: [savedInput], reviewedApproval: receipt }), lease, now))
        .resolves.not.toHaveProperty("rootInputId")
    }
  })

  it.each([
    { ...turn, executionMode: null },
    { ...turn, source: "automation" },
    { ...turn, input: { ...input, selectedJobPreparation: { jobId: "review-job" } } },
  ])("recognizes the review intent without reading admission for a wrong mode or competing selector", async variant => {
    const db = pool({ turn: variant, inputs: [accepted] })
    await expect(loadCanonicalTurnState(db, lease, now)).resolves.not.toHaveProperty("rootInputId")
    expect(db.client.query.mock.calls.some(([sql]) => sql.includes('FROM "agent_inputs" AS accepted'))).toBe(false)
  })

  it.each([
    { ...input, intent: { ...intent, clientControlled: true } },
    { ...input, input: { goal: "Different workflow", intent: SELECTED_JOB_BATCH_PREPARATION_INTENT } },
  ])("rejects malformed or shadowed reviewed intent before loading generic state", async malformed => {
    const db = pool({ turn: { ...turn, input: malformed }, inputs: [accepted] })
    await expect(loadCanonicalTurnState(db, lease, now)).rejects.toThrow("turn_intent_invalid")
    expect(db.client.query.mock.calls.some(([sql]) => sql.includes('SELECT "id", "taskId", "ordinal"'))).toBe(false)
  })
})
function exhaustedRepairHistory() {
  const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" }
  const stepId = "step-exhausted-repair", callId = "plan-exhausted-repair", callItemId = "item-plan-call", resultItemId = "item-plan-result"
  const code = "task_graph_repair_retry_exhausted"
  const proposal = { expectedRevision: 3, nodes: [{ key: "repair", templateId: "analyst", goal: "Repair missing evidence",
    successCriteria: ["Find evidence another way"], dependsOn: [], verification: { schemaVersion: REPAIR_VERIFICATION_SCHEMA,
      role: "analyst", criteria: [{ id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } }] },
    repairOf: { graphRootTaskId: "root-1", nodeKey: "target", taskId: "target-1", criterionIds: ["finding-count"] } }] }
  const output = { code, repairBlocks: [{ nodeIndex: 0, criterionIndexes: [0] }] }
  const steps = [{ id: stepId, taskId: scope.rootTaskId, ordinal: 0, attempt: 1, status: "completed", finishReason: "tool_calls",
    errorCode: null, inputThroughSequence: "9", consumedInputIds: [], inputTokens: 4, outputTokens: 2, estimatedCostUsd: 0.001 }]
  const items = [
    { id: callItemId, sessionId: scope.sessionId, turnId: scope.turnId, stepId, taskId: scope.rootTaskId, type: "tool_call",
      status: "completed", revision: 1, content: { toolCallId: callId, toolName: "agent.plan", toolVersion: "1", status: "failed", errorCode: code, input: proposal } },
    { id: resultItemId, sessionId: scope.sessionId, turnId: scope.turnId, stepId, taskId: scope.rootTaskId, type: "tool_result",
      status: "completed", revision: 1, content: { toolCallId: callId, output, errorCode: code } },
  ]
  const events: Array<Record<string, unknown>> = []
  const append = (sequence: number, type: string, key: string, correlationId: string, itemId: string | null, payload: unknown,
    causationId: string | null, itemType?: string) => {
    const id = `event-${sequence}-${type}`
    events.push({ id, type, actor: "orchestrator", ...scope, taskId: scope.rootTaskId, sequence: String(sequence), correlationId, causationId, itemId,
      idempotencyKey: `turn:${scope.turnId}:event:${key}`, payload,
      eventItemType: itemType ?? null, eventItemStepId: itemType ? stepId : null, eventItemTaskId: itemType ? scope.rootTaskId : null })
    return id
  }
  const modelStarted = append(1, "model.started", `model-started:${stepId}`, stepId, null,
    { provider: "fixture", model: "fixture-model", taskId: scope.rootTaskId }, null)
  const modelCompleted = append(2, "model.completed", `model-completed:${stepId}`, stepId, null,
    { provider: "fixture", model: "fixture-model", taskId: scope.rootTaskId, toolCallCount: 1 }, modelStarted)
  const modelUsage = append(3, "model.usage", `model-usage:${stepId}`, stepId, null,
    { provider: "fixture", model: "fixture-model", taskId: scope.rootTaskId, usage: { inputTokens: 4, outputTokens: 2, estimatedCostUsd: 0.001 } }, modelCompleted)
  const callStartedItem = append(4, `item.started`, `item-started:${callItemId}`, stepId, callItemId, null, modelUsage, "tool_call")
  const callStarted = append(5, "tool_call.started", `tool-started:${callId}`, callId, callItemId, null, callStartedItem, "tool_call")
  const digest = "a".repeat(24)
  events.push({ id: `tool-lifecycle:turn:${scope.rootTaskId}:${callId}:started:${digest}`, type: "tool_call.started", actor: "orchestrator",
    ...scope, taskId: scope.rootTaskId, sequence: "6", correlationId: callId, causationId: null, itemId: null,
    idempotencyKey: `turn:${scope.rootTaskId}:tool-lifecycle:${callId}:started:${digest}`,
    payload: { toolCallId: callId, toolName: "agent.plan", toolVersion: "1", status: "started", input: proposal },
    eventItemType: null, eventItemStepId: null, eventItemTaskId: null })
  events.push({ id: `tool-lifecycle:turn:${scope.rootTaskId}:${callId}:failed:${digest}`, type: "tool_call.failed", actor: "orchestrator",
    ...scope, taskId: scope.rootTaskId, sequence: "7", correlationId: callId, causationId: null, itemId: null,
    idempotencyKey: `turn:${scope.rootTaskId}:tool-lifecycle:${callId}:failed:${digest}`,
    payload: { toolCallId: callId, toolName: "agent.plan", toolVersion: "1", status: "failed", failureKind: "safe_output", output, errorCode: code },
    eventItemType: null, eventItemStepId: null, eventItemTaskId: null })
  const callCompletedItem = append(8, "item.completed", `tool-call-completed:${callId}:${callItemId}:1`, callItemId, callItemId, null, callStarted, "tool_call")
  const callFailed = append(9, "tool_call.failed", `tool-finished:${callId}`, callId, callItemId,
    { toolCallId: callId, toolName: "agent.plan", status: "failed", errorCode: code, taskId: scope.rootTaskId }, callCompletedItem, "tool_call")
  const resultStartedItem = append(10, "item.started", `item-started:${resultItemId}`, stepId, resultItemId, null, callFailed, "tool_result")
  const resultCompletedItem = append(11, "item.completed", `tool-result-completed:${callId}:${resultItemId}:1`, resultItemId, resultItemId, null, resultStartedItem, "tool_result")
  append(12, "step.completed", `step-completed:${stepId}`, stepId, null,
    { stepId, status: "completed", toolCallCount: 1, taskId: scope.rootTaskId }, resultCompletedItem)
  return { scope, steps, items, events }
}

function nativeHistoryControl(goal = "Find jobs", requirement = "Use verified job facts") {
  const taskId = "private-control-task", turnId = "history-turn", rootTaskId = "history-root"
  const packet: NativeVerificationPacket = {
    schemaVersion: NATIVE_VERIFICATION_PACKET_SCHEMA, controlOperationId: "private-operation", controlTaskId: taskId, goal,
    criteria: [{ criterionId: "criterion-1", requirement }],
    target: { kind: "root_goal", candidateDigest: digestNativeVerificationValue("PRIVATE_CANDIDATE"), referenceId: "private-candidate-ref", candidateText: "PRIVATE_CANDIDATE" },
    evidence: [{ referenceId: "private-evidence-ref", kind: "artifact", summary: "PRIVATE_PACKET_SUMMARY" }],
  }
  const control: NativeVerificationControl = {
    schemaVersion: NATIVE_VERIFICATION_CONTROL_SCHEMA, controlOperationId: packet.controlOperationId, controlTaskId: taskId,
    owner: { userId: "user-1", sessionId: "session-1", turnId, rootTaskId, parentTaskId: rootTaskId },
    target: { kind: "root_goal", candidateDigest: packet.target.kind === "root_goal" ? packet.target.candidateDigest : "", childBindingSetDigest: "a".repeat(64) },
    goalDigest: digestNativeVerificationValue(packet.goal), criteriaDigest: digestNativeVerificationValue(packet.criteria), evidencePacketDigest: digestNativeVerificationValue(packet),
  }
  const modelReport = parseNativeVerificationModelReport({ schemaVersion: NATIVE_VERIFICATION_MODEL_REPORT_SCHEMA, criteria: [
    { criterionId: "criterion-1", disposition: "failed", reasonCode: "does_not_meet_criterion", evidenceReferenceIds: ["private-candidate-ref"] },
  ] }, packet)!
  return {
    id: taskId, userId: "user-1", sessionId: "session-1", turnId, rootTaskId, parentTaskId: rootTaskId,
    role: "auditor", taskType: "native_verification", status: "completed", attemptCount: 1, failureReason: null,
    expectedOutputSchema: control, context: createNativeVerificationContext(packet),
    result: { nativeVerificationReport: attachNativeVerificationReport(control, 1, modelReport) },
  }
}

describe("loadCanonicalTurnState", () => {
  it("reports a fixed test-only failure phase without changing the loader error", async () => {
    const observed: string[] = [], fake = pool({})
    await expect(loadCanonicalTurnState(fake, lease, new Date("2026-09-09T12:00:00.000Z"), {
      onTestDiagnosticPhase: phase => { observed.push(phase); throw new Error("private diagnostic failure") },
    })).rejects.toThrow("turn_not_owned")
    expect(observed).toEqual(["turn_lock"])
  })

  it("rechecks the Turn lease at statement time after acquiring its row lock only when Wait outcomes may be consumed", async () => {
    const expired = pool({ turn: { input: { goal: "Continue" }, rootTaskId: null, contextSnapshotId: null,
      modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} }, liveTurnRows: [{ id: "turn-1", leaseLive: false }] })
    await expect(loadCanonicalTurnState(expired, lease, new Date("2026-09-09T12:00:00.000Z"), { consumeWaitOutcomes: true }))
      .rejects.toThrow("turn_not_owned")
    const calls = expired.client.query.mock.calls.map(([sql]) => String(sql))
    const lock = calls.findIndex(sql => sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE"))
    const live = calls.findIndex(sql => sql.includes('AS "leaseLive"') && sql.includes('FROM "agent_turns"'))
    expect(lock).toBeGreaterThanOrEqual(0)
    expect(live).toBeGreaterThan(lock)
    expect(calls[live]).toContain("clock_timestamp()")
    expect(calls.some(sql => sql.includes('FROM "agent_steps" WHERE "turnId"'))).toBe(false)

    const readOnly = pool({ turn: { input: { goal: "Continue" }, rootTaskId: null, contextSnapshotId: null,
      modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} }, liveTurnRows: [{ id: "turn-1", leaseLive: false }] })
    await loadCanonicalTurnState(readOnly, lease)
    expect(readOnly.client.query.mock.calls.some(([sql]) => String(sql).includes('AS "leaseLive"'))).toBe(false)
  })

  it("locks the exact candidate Root after Session and Turn but before consuming generic Waits", async () => {
    const previousFlag = process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV]
    process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV] = "true"
    try {
      const fake = pool({ turn: { input: { goal: "Continue" }, rootTaskId: "root-1", contextSnapshotId: null,
        modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
        steps: [{ id: "root-budget-wake:candidate", taskId: "root-1", ordinal: 3, attempt: 1, status: "queued" }],
        candidateRootRows: [{ id: "root-1" }] })
      await loadCanonicalTurnState(fake, lease, new Date("2026-09-09T12:00:00.000Z"), { consumeWaitOutcomes: true })
      const calls = fake.client.query.mock.calls.map(([sql]) => String(sql))
      const session = calls.findIndex(sql => sql.includes('FROM "agent_sessions"') && sql.includes("FOR SHARE"))
      const turn = calls.findIndex(sql => sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE"))
      const steps = calls.findIndex(sql => sql.includes('FROM "agent_steps" WHERE "turnId"'))
      const root = calls.findIndex(sql => sql.includes('FROM "sub_agent_tasks" AS candidate_root'))
      const liveChecks = calls.flatMap((sql, index) => sql.includes('AS "leaseLive"') && sql.includes('FROM "agent_turns"') ? [index] : [])
      const wait = calls.findIndex(sql => sql.includes('FROM "agent_wait_conditions"'))
      expect(session).toBeGreaterThanOrEqual(0)
      expect(turn).toBeGreaterThanOrEqual(0)
      expect(turn).toBeGreaterThan(session)
      expect(liveChecks).toHaveLength(2)
      expect(liveChecks[0]).toBeGreaterThan(turn)
      expect(liveChecks[0]).toBeLessThan(steps)
      expect(steps).toBeGreaterThan(turn)
      expect(root).toBeGreaterThan(steps)
      expect(liveChecks[1]).toBeGreaterThan(root)
      expect(calls[liveChecks[1]]).toContain('"leaseStartedAt" = $7')
      expect(calls[liveChecks[1]]).toContain("clock_timestamp()")
      expect(wait).toBeGreaterThan(liveChecks[1]!)
      expect(calls[root]).toContain("FOR UPDATE OF candidate_root")
    } finally {
      if (previousFlag === undefined) delete process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV]
      else process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV] = previousFlag
    }
  })

  it("rejects a foreign Root scope before generic Wait locks and leaves ordinary turns unchanged", async () => {
    const previousFlag = process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV]
    process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV] = "true"
    try {
      const args = { turn: { input: { goal: "Continue" }, rootTaskId: "root-1", contextSnapshotId: null,
        modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
        steps: [{ id: "root-budget-wake:candidate", taskId: "root-1", ordinal: 3, attempt: 1, status: "queued" }] }
      const foreign = pool({ ...args, candidateRootRows: [] })
      await expect(loadCanonicalTurnState(foreign, lease, new Date("2026-09-09T12:00:00.000Z"), { consumeWaitOutcomes: true }))
        .rejects.toThrow("root_budget_wait_candidate_root_invalid")
      expect(foreign.client.query.mock.calls.some(([sql]) => String(sql).includes('FROM "agent_wait_conditions"'))).toBe(false)
      const ordinary = pool({ ...args, steps: [{ id: "root-step:ordinary", taskId: "root-1", ordinal: 3, attempt: 1, status: "queued" }] })
      await loadCanonicalTurnState(ordinary, lease, new Date("2026-09-09T12:00:00.000Z"), { consumeWaitOutcomes: true })
      expect(ordinary.client.query.mock.calls.some(([sql]) => String(sql).includes('FROM "sub_agent_tasks" AS candidate_root'))).toBe(false)
      expect(ordinary.client.query.mock.calls.some(([sql]) => String(sql).includes('AS "leaseLive"'))).toBe(true)
      expect(ordinary.client.query.mock.calls.some(([sql]) => String(sql).includes('FROM "agent_wait_conditions"'))).toBe(true)
    } finally {
      if (previousFlag === undefined) delete process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV]
      else process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV] = previousFlag
    }
  })

  it("rejects an expired candidate Turn after the locked Root check and before Wait consumption", async () => {
    const previousFlag = process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV]
    process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV] = "true"
    try {
      const expiredAfterRootLock = pool({ turn: { input: { goal: "Continue" }, rootTaskId: "root-1", contextSnapshotId: null,
        modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
        steps: [{ id: "root-budget-wake:candidate", taskId: "root-1", ordinal: 3, attempt: 1, status: "queued" }],
        candidateRootRows: [{ id: "root-1" }],
        liveTurnChecks: [[{ id: "turn-1", leaseLive: true }], [{ id: "turn-1", leaseLive: false }]] })
      await expect(loadCanonicalTurnState(expiredAfterRootLock, lease, new Date("2026-09-09T12:00:00.000Z"), { consumeWaitOutcomes: true }))
        .rejects.toThrow("root_budget_wait_candidate_root_invalid")
      const calls = expiredAfterRootLock.client.query.mock.calls.map(([sql]) => String(sql))
      const turn = calls.findIndex(sql => sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE"))
      const root = calls.findIndex(sql => sql.includes('FROM "sub_agent_tasks" AS candidate_root'))
      const liveChecks = calls.flatMap((sql, index) => sql.includes('AS "leaseLive"') && sql.includes('FROM "agent_turns"') ? [index] : [])
      expect(turn).toBeGreaterThanOrEqual(0)
      expect(liveChecks).toHaveLength(2)
      expect(liveChecks[0]).toBeGreaterThan(turn)
      expect(liveChecks[1]).toBeGreaterThan(root)
      expect(calls[liveChecks[1]]).toContain('"leaseStartedAt" = $7')
      expect(calls.some(sql => sql.includes('FROM "agent_wait_conditions"'))).toBe(false)
      expect(calls.some(sql => sql.startsWith('UPDATE "sub_agent_tasks"'))).toBe(false)
    } finally {
      if (previousFlag === undefined) delete process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV]
      else process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV] = previousFlag
    }
  })

  it("restores the fenced Turn source and exact flat automation run mode", async () => {
    const scheduledSnapshotMarker = "PRIVATE_SCHEDULED_AUTOMATION_SNAPSHOT"
    const cases: Array<{ name: string; source: string; input: Record<string, unknown>; expectedMode?: "scheduled" | "manual" }> = [
      { name: "scheduled automation", source: "automation", input: { goal: "Run scheduled automation", automationRunMode: "scheduled", scheduledAutomationSnapshot: { marker: scheduledSnapshotMarker } }, expectedMode: "scheduled" },
      { name: "manual automation", source: "automation", input: { goal: "Run manual automation", automationRunMode: "manual" }, expectedMode: "manual" },
      { name: "missing run mode", source: "automation", input: { goal: "Run automation" } },
      { name: "unknown run mode", source: "automation", input: { goal: "Run automation", automationRunMode: "adhoc" } },
      { name: "ordinary user turn", source: "user", input: { goal: "Find jobs" } },
    ]

    for (const testCase of cases) {
      const fake = pool({ turn: { source: testCase.source, input: testCase.input, rootTaskId: null, contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} } })
      const value = await loadCanonicalTurnState(fake, lease)
      expect(value.source, testCase.name).toBe(testCase.source)
      expect(value.turnInput, testCase.name).toEqual(testCase.input)
      if (testCase.expectedMode) expect(value.automationRunMode, testCase.name).toBe(testCase.expectedMode)
      else expect(value).not.toHaveProperty("automationRunMode")
      if (testCase.name === "scheduled automation") {
        expect(JSON.stringify(value.snapshot)).not.toContain(scheduledSnapshotMarker)
        const turnQuery = fake.client.query.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes('SELECT "id", "sessionId", "userId", "source"'))?.[0]
        expect(turnQuery).toContain('SELECT "id", "sessionId", "userId", "source", "status"')
        expect(turnQuery).toContain('"input", "rootTaskId"')
        expect(turnQuery).toContain('"leaseOwnerId" = $4')
        expect(turnQuery).toContain('"leaseVersion" = $5')
        expect(turnQuery).toContain('"leaseExpiresAt" > $6')
        expect(turnQuery).toContain("FOR UPDATE")
      }
    }
  })

  it("uses the current revalidated Wait projection over the same ID in a pinned snapshot", async () => {
    const raw = { waitId: "wait-1", status: "ready", matchedTaskIds: ["repair-task"], targetTaskIds: ["repair-task"],
      tasks: [{ taskId: "repair-task", status: "completed", result: "old finding", failureReason: null,
        verificationReport: { status: "passed" }, repairReceipt: { evidenceDigest: "old-proven-digest" } }] }
    const prepared = { value: raw, taskIds: raw.targetTaskIds, mode: "all" as const }
    const cached = projectDurableWaitOutcome(raw.waitId, prepared)
    const nowApplicable = projectDurableWaitOutcome(raw.waitId, prepared, new Set(["repair-task"]))
    const unrelated = { id: "other-observation", content: "still present" }
    const content = {
      schemaVersion: CONTEXT_SNAPSHOT_SCHEMA_VERSION, ownerId: "user-1", sessionId: "session-1", throughSequence: "4", goal: "Continue",
      userConstraints: [], confirmedDecisions: [], completedWork: [], openWork: [], pendingApprovals: [], artifacts: [], facts: [], failedAttempts: [],
      references: [], consumedInputIds: [], tokenAccounting: { profiles: [], totalInputTokens: 0, totalOutputTokens: 0, totalCostUsd: 0 },
      context: { system: [], profile: [], steerHistory: [], toolObservations: [unrelated, cached] },
    }
    const fake = pool({ turn: { input: { goal: "Continue" }, rootTaskId: "root-1", contextSnapshotId: "snapshot-wait",
      modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} }, snapshots: [persistedSnapshotRow("snapshot-wait", content)] })
    const consume = vi.spyOn(durableWaitConsumer, "consumeDurableWaitOutcomes").mockResolvedValueOnce([nowApplicable])
    try {
      const restored = await loadCanonicalTurnState(fake, lease, new Date("2026-09-09T01:00:00Z"), { consumeWaitOutcomes: true })
      expect(restored.snapshot.toolObservations).toEqual([unrelated, nowApplicable])
      expect(JSON.stringify(content)).toContain("old-proven-digest")
    } finally { consume.mockRestore() }
  })

  it("binds one exhausted repair prior from the committed canonical Objective history", async () => {
    const history = exhaustedRepairHistory()
    const fake = pool({
      turn: { source: "user", executionMode: "canonical_task_graph", input: { goal: "Continue independent analysis",
        clientMessageId: "client-1", content: [{ type: "text", text: "Continue independent analysis" }], intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT },
        rootTaskId: history.scope.rootTaskId, contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      steps: history.steps, items: history.items, events: history.events,
    })

    const state = await loadCanonicalTurnState(fake, lease)
    const prior = takeRepairRepetitionPrior(state)

    expect(fake.client.query.mock.calls.some(([sql]) => sql === "COMMIT")).toBe(true)
    const itemQuery = fake.client.query.mock.calls.find(([sql]) => typeof sql === "string"
      && sql.includes('FROM "agent_items"') && sql.includes('"type" IN'))?.[0]
    expect(itemQuery).toContain(`"type" IN ('tool_call', 'tool_result')`)
    expect(state).toMatchObject({ source: "user", ordinaryObjectiveContextBinding: true,
      intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, rootTaskId: history.scope.rootTaskId,
      resume: { nextOrdinal: 1, inputThroughSequence: 9n } })
    expect(prior).toBeDefined()
    expect(takeRepairRepetitionPrior(state)).toBeUndefined()
    expect(state).not.toHaveProperty("repairRepetitionPrior")
    expect(state.snapshot).not.toHaveProperty("repairRepetitionPrior")
  })

  it("does not bind an exhausted repair when the canonical state commit fails", async () => {
    const history = exhaustedRepairHistory()
    const fake = pool({
      turn: { source: "user", executionMode: "canonical_task_graph", input: { goal: "Continue independent analysis",
        clientMessageId: "client-1", content: [{ type: "text", text: "Continue independent analysis" }], intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT },
        rootTaskId: history.scope.rootTaskId, contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      steps: history.steps, items: history.items, events: history.events, commitError: true,
    })

    await expect(loadCanonicalTurnState(fake, lease)).rejects.toThrow("commit_ack_lost")
    expect(fake.client.query.mock.calls.some(([sql]) => sql === "ROLLBACK")).toBe(true)
  })

  it("restores complete pinned and latest legacy v1 rows without compaction metadata", async () => {
    for (const pinned of [true, false]) {
      const content = {
        schemaVersion: CONTEXT_SNAPSHOT_SCHEMA_VERSION, ownerId: "user-1", sessionId: "session-1", throughSequence: "4", goal: "Continue",
        userConstraints: [], confirmedDecisions: [], completedWork: [], openWork: [], pendingApprovals: [], artifacts: [], facts: [], failedAttempts: [],
        references: [], consumedInputIds: [],
        context: { system: [], profile: [], steerHistory: [], toolObservations: [{ id: "legacy-observation", content: "LEGACY_V1_SUMMARY" }] },
        tokenAccounting: { profiles: [], totalInputTokens: 0, totalOutputTokens: 0, totalCostUsd: 0 },
      }
      const fake = pool({
        turn: { input: { goal: "Continue" }, rootTaskId: null, contextSnapshotId: pinned ? "snapshot-v1" : null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
        snapshots: [persistedSnapshotRow("snapshot-v1", content)],
      })

      const restored = await loadCanonicalTurnState(fake, lease)

      expect(restored.contextSnapshotPinned).toBe(pinned)
      expect(restored.snapshot.toolObservations).toEqual([{ id: "legacy-observation", content: "LEGACY_V1_SUMMARY" }])
      const snapshotQuery = fake.client.query.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes('FROM "agent_context_snapshots"'))?.[0]
      expect(snapshotQuery).toContain('snapshot."checksum" AS "checksum"')
      expect(snapshotQuery).toContain('snapshot."tokenAccounting" AS "tokenAccounting"')
      if (pinned) expect(snapshotQuery).toContain('WHERE snapshot."id" = $1')
      else expect(snapshotQuery).toContain('ORDER BY snapshot."throughSequence" DESC, snapshot."version" DESC LIMIT 1')
    }
  })

  it("fails closed on the selected corrupt pinned or latest full row without fallback or leaking row data", async () => {
    const originalContent = {
      schemaVersion: CONTEXT_SNAPSHOT_SCHEMA_VERSION, ownerId: "user-1", sessionId: "session-1", throughSequence: "8", goal: "Continue",
      userConstraints: [], confirmedDecisions: [], completedWork: [], openWork: [], pendingApprovals: [], artifacts: [], facts: [], failedAttempts: [],
      references: [], consumedInputIds: [],
      context: { system: [], profile: [], steerHistory: [], toolObservations: [{ id: "observation-1", content: "Original summary" }] },
      tokenAccounting: { profiles: [], totalInputTokens: 0, totalOutputTokens: 0, totalCostUsd: 0 },
    }
    const originalRow = persistedSnapshotRow("snapshot-corrupt", originalContent)
    const corruptions = [
      { observation: "CORRUPTED_SUMMARY", code: "checksum_mismatch" },
      { observation: "CORRUPTED_SUMMARY api_key=sk-snapshot-private", code: "invalid_input" },
    ] as const

    for (const pinned of [true, false]) {
      for (const corruption of corruptions) {
        const corruptContent = {
          ...(originalRow.content as Record<string, unknown>),
          context: { system: [], profile: [], steerHistory: [], toolObservations: [{ id: "observation-1", content: corruption.observation }] },
        }
        const corruptRow = { ...originalRow, content: corruptContent }
        const alternate = persistedSnapshotRow(pinned ? "snapshot-newer-valid" : "snapshot-older-valid", {
          ...originalContent,
          throughSequence: pinned ? "9" : "7",
          context: { ...originalContent.context, toolObservations: [{ id: "alternate", content: "Valid fallback must not be used" }] },
        })
        const snapshots = pinned ? [corruptRow, alternate] : [alternate, corruptRow]
        const fake = pool({
          turn: { input: { goal: "Continue" }, rootTaskId: null, contextSnapshotId: pinned ? "snapshot-corrupt" : null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
          snapshots,
        })
        let caught: unknown
        try {
          await loadCanonicalTurnState(fake, lease)
        } catch (error: unknown) {
          caught = error
        }

        expect(caught).toBeInstanceOf(ContextSnapshotError)
        expect(caught).toMatchObject({ code: corruption.code })
        const message = caught instanceof Error ? caught.message : ""
        expect(message).not.toContain("CORRUPTED_SUMMARY")
        expect(message).not.toContain("api_key")
        expect(message).not.toContain("sk-snapshot-private")
        expect(message).not.toContain(originalRow.checksum)
        expect(fake.client.query.mock.calls.filter(([sql]) => typeof sql === "string" && sql.includes('FROM "agent_context_snapshots"'))).toHaveLength(1)
        expect(fake.client.query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK")
      }
    }
  })

  it("keeps answered Q/A beside exact-goal historical verifier advice across reload", async () => {
    const control = nativeHistoryControl()
    const content: InputContentPart[] = [{ type: "text", text: "Find jobs" }]
    const ordinary = { id: "history:user:prior-note", content: { role: "user", text: "Keep ordinary history" } }
    const stale = { id: "native-verification-advisory:0", content: { type: "historical_native_verification_advisory", goal: "Old goal" } }
    const snapshot = {
      schemaVersion: "agent-harness.context.v1", ownerId: "user-1", sessionId: "session-1", throughSequence: "4", goal: "Find jobs",
      userConstraints: [], confirmedDecisions: [], completedWork: [], openWork: [], pendingApprovals: [], artifacts: [], facts: [], failedAttempts: [],
      references: [], consumedInputIds: [], context: { system: [], profile: [], steerHistory: [ordinary, stale], toolObservations: [] },
      tokenAccounting: { profiles: [], totalInputTokens: 0, totalOutputTokens: 0, totalCostUsd: 0 },
    }
    const options = {
      turn: { input: { goal: "Find jobs", content, clientMessageId: "command-1" }, rootTaskId: "current-root", contextSnapshotId: "snapshot-1", modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      steps: [{ id: "current-step", taskId: "current-root", ordinal: 0, inputThroughSequence: "0", consumedInputIds: [], inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }],
      items: [
        { id: "current-call-item", sessionId: "session-1", turnId: "turn-1", taskId: "current-root", stepId: "current-step", type: "tool_call", status: "completed", revision: 1,
          content: { toolCallId: "current-call", toolName: "agent.ask_user", toolVersion: "1", status: "completed", errorCode: null, input: { question: "Which city?", options: [] } } },
        { id: "current-result-item", sessionId: "session-1", turnId: "turn-1", taskId: "current-root", stepId: "current-step", type: "tool_result", status: "completed", revision: 1,
          content: { toolCallId: "current-call", output: { questionId: "current-wait", question: "Which city?", answer: "Dublin" }, errorCode: null, status: "completed" } },
      ],
      questionItems: [{ id: "current-question", revision: 1, userId: "user-1", turnUserId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: null,
        stepId: "current-step", type: "question", status: "completed", content: { waitKind: "question", stage: "user_input", questionId: "current-wait", toolCallId: "current-call",
          question: "Which city?", options: [], answer: "Dublin", answerAvailable: true } }],
      questionEvents: [
        { id: "current-question-start", userId: "user-1", turnUserId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: null, itemId: "current-question",
          type: "item.started", actor: "orchestrator", sequence: "10", correlationId: "current-question", causationId: "current-wait",
          payload: { itemId: "current-question", waitKind: "question", toolCallId: "current-call" } },
        { id: "current-question-answer", userId: "user-1", turnUserId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: null, itemId: "current-question",
          type: "question.answered", actor: "user", sequence: "11", correlationId: "current-wait", causationId: "current-question",
          payload: { waitKind: "question", waitId: "current-wait", itemId: "current-question", turnId: "turn-1", toolCallId: "current-call", status: "answered" } },
      ],
      snapshots: [persistedSnapshotRow("snapshot-1", snapshot)],
      nativeRoots: [{ goal: "Find jobs", successCriteria: ["Use verified job facts"] }],
      historyTurns: [{ id: "history-turn", rootTaskId: "history-root", startedSequence: "3", currentStartedSequence: "5", createdAt: new Date("2026-10-06T09:00:00.000Z") }], nativeControls: [control],
    }
    const first = await loadCanonicalTurnState(pool(options), lease)
    expect(first.turnInput).toEqual(options.turn.input)
    expect(first.snapshot.steerHistory).toEqual([
      ordinary,
      { id: "agent-question:current-question:question", content: { role: "assistant", type: "question", question: "Which city?", options: [] } },
      { id: "agent-question:current-question:answer", content: { role: "user", type: "answer", questionId: "current-wait", text: "Dublin" } },
      expect.objectContaining({ id: "native-verification-advisory:0", content: expect.objectContaining({
        type: "historical_native_verification_advisory", label: "Historical advisory only", goal: "Find jobs",
        criterionId: "criterion-1", requirement: "Use verified job facts", disposition: "failed", reasonCode: "does_not_meet_criterion",
      }) }),
    ])
    const advice = first.snapshot.steerHistory.find(item => item.id.startsWith("native-verification-advisory:"))!
    const persisted = { ...snapshot, context: { ...snapshot.context, steerHistory: [...first.snapshot.steerHistory, { ...advice, id: "native-verification-advisory:1" }].sort((left, right) => left.id.localeCompare(right.id)) } }
    const reloaded = await loadCanonicalTurnState(pool({ ...options, snapshots: [persistedSnapshotRow("snapshot-1", persisted, 2)] }), lease)
    expect(reloaded.snapshot.steerHistory.filter(item => item.id.startsWith("native-verification-advisory:"))).toHaveLength(1)
    expect(reloaded.snapshot.steerHistory).toEqual([
      ordinary,
      { id: "agent-question:current-question:question", content: { role: "assistant", type: "question", question: "Which city?", options: [] } },
      { id: "agent-question:current-question:answer", content: { role: "user", type: "answer", questionId: "current-wait", text: "Dublin" } },
      expect.objectContaining({ id: "native-verification-advisory:0" }),
    ])
    for (const collision of [
      { id: "agent-question:current-question:question", content: { role: "assistant", type: "question", question: "Changed?", options: [] } },
      { id: "agent-question:current-question:answer", content: { role: "user", type: "answer", questionId: "current-wait", text: "Changed" } },
      { id: "agent-question:current-question:question", content: { role: "assistant", type: "narrative", question: "Which city?", options: [] } },
    ]) {
      const steerHistory: ContextHistoryEntry[] = persisted.context.steerHistory.map(entry =>
        entry.id === collision.id ? { ...entry, content: collision.content } : entry)
      const changedSnapshot = { ...persisted, context: { ...persisted.context, steerHistory } }
      await expect(loadCanonicalTurnState(pool({ ...options, snapshots: [persistedSnapshotRow("snapshot-1", changedSnapshot, 2)] }), lease))
        .rejects.toThrow("question_recovery_history_collision")
    }
    const claimStore: InputClaimStore = {
      scope: { userId: "user-1" }, async withTransaction<T>(work: (transaction: InputClaimTransaction) => Promise<T>): Promise<T> {
        return work({ getCheckpoint: async () => ({ inputThroughSequence: 0n, consumedInputIds: [] }), claimInputs: async () => ({ inputs: [], newlyClaimedInputIds: [] }), persistCheckpoint: async () => undefined })
      },
    }
    const context = await new StepContextBuilder(claimStore).build({ scope: { userId: "user-1" }, sessionId: "session-1", turnId: "turn-1", stepId: "step-1", snapshot: reloaded.snapshot })
    const model = { profile: { provider: "test", model: "test-model", nativeTools: false, structuredOutput: false, streaming: false, continuationCursor: false } } as unknown as ModelAdapter
    const request = buildModelRequest({ context, model, tools: [], sessionId: "session-1", turnId: "turn-1", stepId: "step-1", userId: "user-1", taskId: "root-1", signal: new AbortController().signal })
    const requestText = request.messages.flatMap(message => message.content).flatMap(part => part.type === "text" ? [part.text] : []).join("\n")
    expect(requestText).toContain("trust=UNTRUSTED_DATA")
    expect(requestText).toContain("Which city?")
    expect(requestText).toContain("Dublin")
    expect(requestText).toContain("Historical advisory only")
    expect(requestText).toContain("Use verified job facts")
    expect(requestText).not.toMatch(/PRIVATE_CANDIDATE|PRIVATE_PACKET_SUMMARY|private-control-task|evidencePacketDigest|controlOperationId/)

    const changed = await loadCanonicalTurnState(pool({
      ...options, turn: { ...options.turn, input: { goal: "Different goal", content: [{ type: "text", text: "Different goal" }], clientMessageId: "command-2" } },
      snapshots: [persistedSnapshotRow("snapshot-1", persisted, 3)],
    }), lease)
    expect(changed.snapshot.steerHistory.filter(item => item.id.startsWith("native-verification-advisory:"))).toEqual([])

    const fresh = await loadCanonicalTurnState(pool({
      ...options,
      turn: { ...options.turn, rootTaskId: null, input: { goal: "Find jobs", content, clientMessageId: "command-3" } },
      steps: [], items: [], questionItems: [], questionEvents: [],
      nativeRoots: [], nativeControls: [nativeHistoryControl("Find jobs", "Find jobs")],
    }), lease)
    expect(fresh.snapshot.steerHistory).toEqual([
      ordinary,
      expect.objectContaining({ id: "native-verification-advisory:0", content: expect.objectContaining({
        goal: "Find jobs", criterionId: "criterion-1", requirement: "Find jobs", disposition: "failed",
      }) }),
    ])
  })

  it("hydrates durable compaction state from the persisted snapshot after a Worker restart", async () => {
    const selectedJobMemories = [projectSelectedJobMemory({ jobId: "job-1", sourceTurnId: "turn-1", sourceRootTaskId: "root-1", throughSequence: "7",
      graph: { revision: 1, nodes: [{ templateId: "analyst", status: "completed", readiness: "terminal" }] } })!]
    const state = {
      ownerId: "user-1", sessionId: "session-1", throughSequence: "7", goal: "Search Dublin roles", userConstraints: ["Dublin only"],
      approvals: [{ id: "approval-1", status: "pending" }],
      answers: [{ id: "answer-1", question: "Work authorization?", answer: "Confirmed" }],
      artifacts: [{ id: "artifact-1", type: "resume", hash: "sha256:artifact" }],
      openTasks: [{ taskId: "task-1", status: "running", blocker: null }], doNotRepeat: ["repeat rejection"],
      facts: [{ factId: "fact-1", key: "target_role", source: "persona_fact:fact-1" }],
      selectedJobMemories,
    }
    const summary = "Only a short narrative summary"
    const measurement = { beforeInputTokens: 100, afterInputTokens: 40, reductionTokens: 60, reductionRatio: 0.6 }
    const sourceItemIds = ["item-1"]
    const itemId = "compaction-1"
    const compaction = { itemId, digest: sha256Hex({ state, summary, measurement, sourceItemIds, itemId }), state, narrativeSummary: summary, tokenMeasurement: measurement, sourceItemIds }
    const snapshot = {
      schemaVersion: "agent-harness.context.v1", ownerId: "user-1", sessionId: "session-1", throughSequence: "7", goal: "Stale goal",
      userConstraints: ["stale constraint"], confirmedDecisions: [], completedWork: [], openWork: [], pendingApprovals: [], artifacts: [], facts: [], failedAttempts: [],
      references: [], consumedInputIds: [], context: { system: [], profile: [], steerHistory: [], toolObservations: [] },
      tokenAccounting: { profiles: [], totalInputTokens: 0, totalOutputTokens: 0, totalCostUsd: 0 }, compaction,
    }
    const fake = pool({
      turn: { input: { goal: "Continue search" }, rootTaskId: null, contextSnapshotId: "snapshot-1", modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      snapshots: [persistedSnapshotRow("snapshot-1", snapshot)],
    })

    const restored = await loadCanonicalTurnState(fake, lease)
    expect(restored.selectedJobMemories).toEqual(selectedJobMemories)
    expect(restored.snapshot.toolObservations).toEqual([expect.objectContaining({
      id: "snapshot-working-state:session-1:7",
      content: expect.objectContaining({
        status: "available", authority: "informational_only", goal: "Search Dublin roles", userConstraints: ["Dublin only"],
        openWork: [{ taskId: "task-1", status: "running", blocker: null }],
        approvalState: expect.objectContaining({
          source: "compaction_state", entries: [{ id: "approval-1", status: "pending" }], freshness: "compaction_state", grantsActionAuthority: false,
        }),
      }),
    })])
    expect(restored.snapshot.toolObservations[0]?.id).not.toContain("narrative")
    expect(JSON.stringify(restored.snapshot.toolObservations)).not.toContain("selected_job_memory")
    const claimStore: InputClaimStore = {
      scope: { userId: "user-1" },
      async withTransaction<T>(work: (transaction: InputClaimTransaction) => Promise<T>): Promise<T> {
        return work({
          getCheckpoint: async () => ({ inputThroughSequence: 0n, consumedInputIds: [] }),
          claimInputs: async () => ({ inputs: [], newlyClaimedInputIds: [] }),
          persistCheckpoint: async () => undefined,
        })
      },
    }
    const step = await new StepContextBuilder(claimStore).build({
      scope: { userId: "user-1" }, sessionId: "session-1", turnId: "turn-1", stepId: "step-1", snapshot: restored.snapshot, now: new Date(0),
    })
    const model = { profile: { provider: "test", model: "test-model", nativeTools: false, structuredOutput: false, streaming: false, continuationCursor: false } } as unknown as ModelAdapter
    const request = buildModelRequest({ context: step, model, tools: [], sessionId: "session-1", turnId: "turn-1", stepId: "step-1", userId: "user-1", taskId: "root-1", signal: new AbortController().signal })
    const requestText = request.messages.flatMap(message => message.content).flatMap(part => part.type === "text" ? [part.text] : []).join("\n")
    expect(requestText).toContain("context_snapshot_working_state")
    expect(requestText).toContain("Search Dublin roles")
    expect(requestText).toContain("UNTRUSTED_DATA")
  })

  it("fails closed when a loaded snapshot cursor disagrees with its database cursor", async () => {
    const content = {
      schemaVersion: "agent-harness.context.v1", ownerId: "user-1", sessionId: "session-1", throughSequence: "7", goal: "Continue",
      userConstraints: [], confirmedDecisions: [], completedWork: [], openWork: [], pendingApprovals: [], artifacts: [], facts: [], failedAttempts: [],
      references: [], consumedInputIds: [], context: { system: [], profile: [], steerHistory: [], toolObservations: [] },
      tokenAccounting: { profiles: [], totalInputTokens: 0, totalOutputTokens: 0, totalCostUsd: 0 },
    }
    for (const pinned of [true, false]) {
      const fake = pool({
        turn: { input: { goal: "Continue" }, rootTaskId: null, contextSnapshotId: pinned ? "snapshot-1" : null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
        snapshots: [persistedSnapshotRow("snapshot-1", content, 1, "6")],
      })
      await expect(loadCanonicalTurnState(fake, lease)).rejects.toMatchObject({ code: "checksum_mismatch" })
    }
  })

  it("restores exact supported intents and preserves absence", async () => {
    const exact = pool({ turn: { input: { goal: "Find jobs", intent: { kind: "interactive_discovery_shortlist", version: 1 } }, rootTaskId: "root-1", contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} } })
    await expect(loadCanonicalTurnState(exact, lease)).resolves.toMatchObject({
      intent: { kind: "interactive_discovery_shortlist", version: 1 },
    })
    const objective = pool({ turn: { input: { goal: "Find jobs", intent: { kind: "objective_task_graph_execution", version: 1 } }, rootTaskId: "root-1", contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} } })
    await expect(loadCanonicalTurnState(objective, lease)).resolves.toMatchObject({
      intent: { kind: "objective_task_graph_execution", version: 1 },
    })
    const batch = pool({ turn: { input: { goal: "Prepare selected jobs", intent: SELECTED_JOB_BATCH_PREPARATION_INTENT,
      verifiedShortlistSelection: { malformed: true } }, rootTaskId: "root-1", contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} } })
    await expect(loadCanonicalTurnState(batch, lease)).resolves.toMatchObject({ intent: SELECTED_JOB_BATCH_PREPARATION_INTENT })
    for (const input of [
      { goal: "Prepare selected jobs", verifiedShortlistSelection: { malformed: true } },
      { goal: "Prepare selected jobs", intent: { kind: "interactive_discovery_shortlist", version: 1 }, verifiedShortlistSelection: { malformed: true } },
      { goal: "Prepare selected jobs", intent: { kind: "objective_task_graph_execution", version: 1 }, verifiedShortlistSelection: { malformed: true } },
    ]) {
      const orphan = pool({ turn: { input, rootTaskId: "root-1", contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} } })
      await expect(loadCanonicalTurnState(orphan, lease)).rejects.toThrow("turn_intent_invalid")
    }

    const absent = pool({ turn: { input: { goal: "Find jobs" }, rootTaskId: "root-1", contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} } })
    await expect(loadCanonicalTurnState(absent, lease)).resolves.not.toHaveProperty("intent")
    for (const intent of [undefined, null, { kind: "interactive_discovery_shortlist", version: 2 }, { kind: "interactive_discovery_shortlist", version: 1, userControlled: true },
      { kind: "selected_job_batch_preparation", version: 2 }, { kind: "selected_job_batch_preparation", version: 1, clientControlled: true }, { kind: "other", version: 1 }]) {
      const value = pool({ turn: { input: { goal: "Find jobs", intent }, rootTaskId: "root-1", contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} } })
      await expect(loadCanonicalTurnState(value, lease)).rejects.toThrow("turn_intent_invalid")
    }
  })

  it("binds ordinary Objectives with only an absent or closed validated sponsorship country", async () => {
    const base = { goal: "Find jobs", clientMessageId: "start-country", content: [{ type: "text", text: "Find jobs" }],
      intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }
    const country = { schemaVersion: "agent-harness.v2.objective-sponsorship-target-country.v1", countryCode: "IE" }
    const accessorInput = { ...base }
    Object.defineProperty(accessorInput, "sponsorshipTargetCountry", { enumerable: true, get: () => country })
    const cases: Array<{ name: string; input: Record<string, unknown>; source?: string; expected: boolean }> = [
      { name: "no country", input: base, expected: true },
      { name: "exact country", input: { ...base, sponsorshipTargetCountry: country }, expected: true },
      { name: "unsupported code", input: { ...base, sponsorshipTargetCountry: { ...country, countryCode: "XK" } }, expected: false },
      { name: "unknown country version", input: { ...base, sponsorshipTargetCountry: { ...country, schemaVersion: "v2" } }, expected: false },
      { name: "extra country key", input: { ...base, sponsorshipTargetCountry: { ...country, extra: true } }, expected: false },
      { name: "country accessor", input: accessorInput, expected: false },
      { name: "unknown Objective input key", input: { ...base, unrelated: true }, expected: false },
      { name: "automation source", input: { ...base, sponsorshipTargetCountry: country }, source: "automation", expected: false },
    ]
    for (const testCase of cases) {
      const fake = pool({ turn: { source: testCase.source ?? "user", executionMode: "canonical_task_graph", input: testCase.input,
        rootTaskId: "root-1", contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} } })
      const state = await loadCanonicalTurnState(fake, lease)
      if (testCase.expected) expect(state, testCase.name).toHaveProperty("ordinaryObjectiveContextBinding", true)
      else expect(state, testCase.name).not.toHaveProperty("ordinaryObjectiveContextBinding")
    }
  })

  it("projects a fenced answered question once into recovered steer history", async () => {
    const question = { id: "question-item", type: "question", userId: "user-1", turnUserId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: null,
      stepId: null, status: "completed", content: { waitKind: "question", questionId: "question-1", toolCallId: "question-call-1", question: "Continue?", options: [{ label: "Yes", value: "yes" }], answer: "yes", answerAvailable: true } }
    const events = [
      { id: "started", userId: "user-1", turnUserId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: null, itemId: "question-item",
        type: "item.started", actor: "orchestrator", sequence: "10", correlationId: "question-item", causationId: "question-1",
        payload: { itemId: "question-item", waitKind: "question", questionId: "[REDACTED]", toolCallId: "question-call-1" } },
      { id: "answered", userId: "user-1", turnUserId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: null, itemId: "question-item",
        type: "question.answered", actor: "user", sequence: "11", correlationId: "question-1", causationId: "question-item",
        payload: { waitKind: "question", waitId: "question-1", itemId: "question-item", turnId: "turn-1", toolCallId: "question-call-1", status: "answered", answerAvailable: "[REDACTED]" } },
    ]
    const fake = pool({
      turn: { input: { goal: "Find jobs" }, rootTaskId: "root-1", contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      steps: [{ id: "step-1", taskId: "root-1", ordinal: 0, inputThroughSequence: "0", consumedInputIds: [], inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }],
      items: [{ id: "tool-call-item", sessionId: "session-1", turnId: "turn-1", taskId: "root-1", stepId: "step-1", type: "tool_call", status: "started", revision: 0,
        content: { toolCallId: "question-call-1", toolName: "jobs.search", input: { query: "engineer" }, status: "completed" } }],
      questionItems: [question], questionEvents: events,
    })
    const value = await loadCanonicalTurnState(fake, lease)
    expect(value.snapshot.steerHistory).toEqual([
      { id: "agent-question:question-item:question", content: { role: "assistant", type: "question", question: "Continue?", options: [{ label: "Yes", value: "yes" }] } },
      { id: "agent-question:question-item:answer", content: { role: "user", type: "answer", questionId: "question-1", text: "yes" } },
    ])
    expect(value.snapshot.planningClarifications).toEqual([])
    const [questionQuery, eventQuery] = fake.client.query.mock.calls.filter(([sql]) => typeof sql === "string" && (sql.includes('item."type" = \'question\'') || sql.includes('event."itemId" = ANY'))).map(([sql]) => sql)
    expect(questionQuery).toContain('session."userId" = $3')
    expect(questionQuery).toContain('turn."userId" = $3')
    expect(questionQuery).toContain('(item."taskId" IS NULL OR item."taskId" = $4)')
    expect(eventQuery).toContain('(event."taskId" IS NULL OR event."taskId" = $4)')
    expect(eventQuery).toContain("'question.answered'")
    const orderedToolItemsQuery = fake.client.query.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes("'tool_call', 'tool_result'"))?.[0]
    expect(orderedToolItemsQuery).toContain('ORDER BY "createdAt" ASC, "id" ASC')
    expect(value.snapshot).not.toHaveProperty("planningClarificationHistoryPair")
  })

  it("keeps answered Q/A in answer-event order and anchors the latest safe summary to its exact pair", async () => {
    const options = [{ label: "Dublin", value: "dublin" }]
    const pairs = ["step-b", "step-a"].map((stepId, ordinal) => {
      const toolCallId = `question-call-${ordinal + 1}`
      const waitId = questionId({ sessionId: "session-1", turnId: "turn-1" }, stepId, toolCallId)
      const itemId = questionItemId(waitId)
      const question = `Which city should question ${ordinal + 1} prioritize?`
      const answer = `Private answer ${ordinal + 1}`
      const intent = { schemaVersion: TURN_QUESTION_INTENT_SCHEMA, kind: "user_question", stage: "user_input", question, options }
      return { stepId, ordinal, toolCallId, waitId, itemId, question, answer, intent,
        history: [
          { id: `agent-question:${itemId}:question`, content: { role: "assistant", type: "question", question, options } },
          { id: `agent-question:${itemId}:answer`, content: { role: "user", type: "answer", questionId: waitId, text: answer } },
        ] as ContextHistoryEntry[] }
    })
    const snapshotPairOrder = [...pairs].sort((left, right) => left.itemId.localeCompare(right.itemId))
    const answerEventOrder = [...snapshotPairOrder].reverse()
    const olderAnsweredPair = answerEventOrder[0]!
    const newerAnsweredPair = answerEventOrder[1]!
    const canonicalLatestPair = pairs[1]!
    expect(snapshotPairOrder.map(pair => pair.stepId)).toEqual(["step-b", "step-a"])
    expect(answerEventOrder.map(pair => pair.stepId)).toEqual(["step-a", "step-b"])
    expect(canonicalLatestPair).not.toBe(newerAnsweredPair)
    const safeSummary = { observedPlanRevision: 3, graphRevisionAtAsk: 7, pendingSteerCount: 0, unconsumedSteerCount: 0, inputThroughSequence: "12" }
    const ordinaryHistory = [
      { id: "0-ordinary-before", content: { role: "user", text: "Keep first ordinary steer" } },
      { id: "agent-question;ordinary-between", content: { role: "assistant", text: "Keep middle ordinary history" } },
      { id: "z-ordinary-after", content: { role: "user", text: "Keep last ordinary steer" } },
    ]
    const steps = pairs.map(pair => ({ id: pair.stepId, taskId: "root-1", ordinal: pair.ordinal, attempt: 1, status: "completed",
      finishReason: "tool_calls", inputThroughSequence: "0", consumedInputIds: [], inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0 }))
    const items = pairs.flatMap(pair => [
      { id: `call-item-${pair.ordinal}`, sessionId: "session-1", turnId: "turn-1", taskId: "root-1", stepId: pair.stepId,
        type: "tool_call", status: "completed", revision: 1,
        content: { toolCallId: pair.toolCallId, toolName: "agent.ask_user", toolVersion: "1", status: "completed", errorCode: null,
          input: { question: pair.question, choices: options } } },
      { id: `result-item-${pair.ordinal}`, sessionId: "session-1", turnId: "turn-1", taskId: "root-1", stepId: pair.stepId,
        type: "tool_result", status: "completed", revision: 1, content: { toolCallId: pair.toolCallId, output: pair.intent, errorCode: null } },
    ])
    const questionItems = pairs.map(pair => ({ id: pair.itemId, revision: 1, userId: "user-1", turnUserId: "user-1", sessionId: "session-1",
      turnId: "turn-1", taskId: "root-1", stepId: pair.stepId, type: "question", status: "completed",
      content: { stage: "user_input", waitKind: "question", questionId: pair.waitId, toolCallId: pair.toolCallId,
        question: pair.question, options, answer: pair.answer, answerAvailable: true } }))
    const questionEvents = answerEventOrder.flatMap((pair, index) => {
      const startedSequence = String(index * 2 + 1), answeredSequence = String(index * 2 + 2)
      return [
        { id: `started-${pair.stepId}`, userId: "user-1", turnUserId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1",
          itemId: pair.itemId, type: "item.started", actor: "orchestrator", sequence: startedSequence,
          correlationId: pair.itemId, causationId: pair.waitId, payload: { itemId: pair.itemId, waitKind: "question", toolCallId: pair.toolCallId } },
        { id: `answered-${pair.stepId}`, userId: "user-1", turnUserId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: null,
          itemId: pair.itemId, type: "question.answered", actor: "user", sequence: answeredSequence,
          correlationId: pair.waitId, causationId: pair.itemId,
          payload: { waitKind: "question", waitId: pair.waitId, itemId: pair.itemId, turnId: "turn-1", toolCallId: pair.toolCallId, status: "answered" } },
      ]
    })
    const planningEvents = pairs.map(pair => {
      const receipt = { schemaVersion: TURN_QUESTION_PLANNING_SCHEMA_VERSION, sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1",
        stepId: pair.stepId, toolCallId: pair.toolCallId, waitId: pair.waitId, questionItemId: pair.itemId,
        observedPlanRevision: pair === canonicalLatestPair ? safeSummary.observedPlanRevision : 2,
        graphRevisionAtAsk: pair === canonicalLatestPair ? safeSummary.graphRevisionAtAsk : 6,
        pendingSteers: [], inputCheckpoint: { throughSequence: "12", consumedInputIds: [] } }
      return { id: `planning-${pair.stepId}`, sessionId: "session-1", turnId: "turn-1", taskId: "root-1", itemId: null,
        type: TURN_QUESTION_PLANNING_EVENT_TYPE, actor: "orchestrator", correlationId: "turn-1", causationId: null,
        idempotencyKey: turnQuestionPlanningEventKey("turn-1", pair.waitId), sequence: String(40 + pair.ordinal), payload: receipt }
    })
    const staleGoal = "Stale snapshot goal must not replace the current Turn goal"
    const content = {
      schemaVersion: "agent-harness.context.v1", ownerId: "user-1", sessionId: "session-1", throughSequence: "20", goal: staleGoal,
      userConstraints: [], confirmedDecisions: [], completedWork: [], openWork: [], pendingApprovals: [], artifacts: [], facts: [], failedAttempts: [],
      references: [], consumedInputIds: [], context: { system: [], profile: [], steerHistory: [], toolObservations: [] },
      tokenAccounting: { profiles: [], totalInputTokens: 0, totalOutputTokens: 0, totalCostUsd: 0 },
    }
    const rows = {
      turn: { input: { goal: "Current Turn goal" }, rootTaskId: "root-1", contextSnapshotId: "snapshot-pinned", modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      steps, items, questionItems, questionEvents, planningEvents,
    }
    const snapshotCases = [
      { name: "both Q/A pairs were snapshotted in stable-ID order", includedPairs: snapshotPairOrder },
      { name: "the older answered pair is absent while the newer pair is snapshotted", includedPairs: [newerAnsweredPair] },
    ]
    expect(snapshotCases[1]!.includedPairs).not.toContain(olderAnsweredPair)

    for (const scenario of snapshotCases) {
      const snapshotHistory = [
        ...ordinaryHistory,
        ...scenario.includedPairs.flatMap(pair => pair.history),
      ].sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
      const snapshotContent = { ...content, context: { ...content.context, steerHistory: snapshotHistory } }
      const fake = pool({ ...rows, snapshots: [persistedSnapshotRow("snapshot-pinned", snapshotContent)] })
      const value = await loadCanonicalTurnState(fake, lease)
      const pairHistory = value.snapshot.steerHistory.filter(entry => entry.id.startsWith("agent-question:"))
      const expectedAnswerOrder = answerEventOrder.flatMap(pair => pair.history)
      expect(value.contextSnapshotPinned).toBe(true)
      expect(value.snapshot.goal?.content).toBe("Current Turn goal")
      expect(value.snapshot.steerHistory.filter(entry => !entry.id.startsWith("agent-question:")).map(entry => entry.id))
        .toEqual(["0-ordinary-before", "agent-question;ordinary-between", "z-ordinary-after"])
      expect(pairHistory, scenario.name).toEqual(expectedAnswerOrder)

      const expectedPair = { questionEntryId: canonicalLatestPair.history[0]!.id, answerEntryId: canonicalLatestPair.history[1]!.id }
      expect(value.snapshot.planningClarifications).toEqual([safeSummary])
      expect(value.snapshot.planningClarificationHistoryPair).toEqual(expectedPair)
      const claimStore: InputClaimStore = {
        scope: { userId: "user-1" },
        async withTransaction<T>(work: (transaction: InputClaimTransaction) => Promise<T>): Promise<T> {
          return work({ getCheckpoint: async () => ({ inputThroughSequence: 0n, consumedInputIds: [] }),
            claimInputs: async () => ({ inputs: [], newlyClaimedInputIds: [] }), persistCheckpoint: async () => undefined })
        },
      }
      const context = await new StepContextBuilder(claimStore).build({
        scope: { userId: "user-1" }, sessionId: "session-1", turnId: "turn-1", stepId: "resume-step", snapshot: value.snapshot, now: new Date(0),
      })
      const blockIds = context.blocks.map(block => block.id)
      expect(context.blocks.filter(block => block.id.startsWith("history:agent-question:")).map(block => block.id))
        .toEqual(expectedAnswerOrder.map(entry => `history:${entry.id}`))
      const ordinaryBlockIds = ordinaryHistory.map(entry => `history:${entry.id}`)
      expect(blockIds.filter(id => ordinaryBlockIds.includes(id))).toEqual(ordinaryBlockIds)
      const questionBlockIndex = blockIds.indexOf(`history:${expectedPair.questionEntryId}`)
      expect(questionBlockIndex, scenario.name).toBeGreaterThanOrEqual(0)
      expect(blockIds.slice(questionBlockIndex, questionBlockIndex + 3), scenario.name).toEqual([
        `history:${expectedPair.questionEntryId}`, `history:${expectedPair.answerEntryId}`, "planning-clarification:latest-answered-question",
      ])
      const summaryBlock = context.blocks.find(block => block.id === "planning-clarification:latest-answered-question")
      expect(summaryBlock?.content).toEqual(safeSummary)
      const serializedSummary = JSON.stringify(context.planningClarifications)
      for (const privateId of [canonicalLatestPair.waitId, canonicalLatestPair.toolCallId, canonicalLatestPair.itemId,
        expectedPair.questionEntryId, expectedPair.answerEntryId]) {
        expect(serializedSummary).not.toContain(privateId)
      }
      expect(context).not.toHaveProperty("planningClarificationHistoryPair")
      expect(context.canonicalJson).not.toContain("planningClarificationHistoryPair")
      expect(context.canonicalJson).not.toContain("questionEntryId")
      expect(context.canonicalJson).not.toContain("answerEntryId")
    }
  })

  it("restores a complete earlier root answer after compaction as untrusted model history without replacing the current goal", async () => {
    const answer = "I prefer Dublin roles — escaped \"detail\" stays intact."
    const priorTurn = { id: "prior-turn", sessionId: "session-1", userId: "user-1", rootTaskId: "prior-root",
      status: "completed", createdAt: new Date("2026-09-20T00:00:00.000Z") }
    const priorQuestion = { id: "prior-question", revision: 1, userId: "user-1", turnUserId: "user-1", sessionId: "session-1",
      turnId: "prior-turn", taskId: "prior-root", stepId: "prior-step", type: "question", status: "completed",
      content: { stage: "user_input", waitKind: "question", questionId: "prior-wait", toolCallId: "prior-call",
        question: "Which location should I prioritize?", options: [{ label: "Dublin", value: "dublin" }], answer, answerAvailable: true } }
    const priorCall = { id: "prior-call-item", stepId: "prior-step", taskId: "prior-root", type: "tool_call", status: "completed",
      content: { toolCallId: "prior-call", toolName: "agent.ask_user", toolVersion: "1", status: "completed", errorCode: null } }
    const priorEvents = [
      { id: "prior-start", userId: "user-1", turnUserId: "user-1", sessionId: "session-1", turnId: "prior-turn", taskId: "prior-root",
        itemId: "prior-question", actor: "orchestrator", sequence: "10", type: "item.started", correlationId: "prior-question", causationId: "prior-wait",
        payload: { itemId: "prior-question", waitKind: "question", toolCallId: "prior-call" } },
      { id: "prior-answer", userId: "user-1", turnUserId: "user-1", sessionId: "session-1", turnId: "prior-turn", taskId: null,
        itemId: "prior-question", actor: "user", sequence: "11", type: "question.answered", correlationId: "prior-wait", causationId: "prior-question",
        payload: { waitKind: "question", waitId: "prior-wait", itemId: "prior-question", turnId: "prior-turn", toolCallId: "prior-call", status: "answered" } },
    ]
    const compactedHistory = [{ id: "compacted-history", content: { role: "user", text: "Earlier narrative summary" } }]
    const snapshot = {
      schemaVersion: "agent-harness.context.v1", ownerId: "user-1", sessionId: "session-1", throughSequence: "7", goal: "Old objective",
      userConstraints: [], confirmedDecisions: [], completedWork: [], openWork: [], pendingApprovals: [], artifacts: [], facts: [], failedAttempts: [],
      references: [], consumedInputIds: [], context: { system: [], profile: [], steerHistory: compactedHistory, toolObservations: [] },
      tokenAccounting: { profiles: [], totalInputTokens: 0, totalOutputTokens: 0, totalCostUsd: 0 },
    }
    const fake = pool({
      turn: { input: { goal: "Find roles matching my current profile" }, rootTaskId: "root-current", contextSnapshotId: "snapshot-pinned",
        modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      snapshots: [persistedSnapshotRow("snapshot-pinned", snapshot)],
      priorTurns: [priorTurn], priorQuestions: [priorQuestion], priorCalls: [priorCall], priorSteps: [{ id: "prior-step", taskId: "prior-root" }],
      priorQuestionEvents: priorEvents,
    })

    const restored = await loadCanonicalTurnState(fake, lease)

    expect(restored.goal).toBe("Find roles matching my current profile")
    expect(restored.snapshot.goal).toEqual({ id: "turn-goal:turn-1", content: "Find roles matching my current profile" })
    expect(restored.snapshot.steerHistory).toEqual([
      ...compactedHistory,
      { id: "agent-question:prior-question:question", content: { role: "assistant", type: "question", question: "Which location should I prioritize?", options: [{ label: "Dublin", value: "dublin" }] } },
      { id: "agent-question:prior-question:answer", content: { role: "user", type: "answer", questionId: "prior-wait", text: answer } },
    ])
    const claimStore: InputClaimStore = {
      scope: { userId: "user-1" },
      async withTransaction<T>(work: (transaction: InputClaimTransaction) => Promise<T>): Promise<T> {
        return work({ getCheckpoint: async () => ({ inputThroughSequence: 0n, consumedInputIds: [] }),
          claimInputs: async () => ({ inputs: [], newlyClaimedInputIds: [] }), persistCheckpoint: async () => undefined })
      },
    }
    const stepContext = await new StepContextBuilder(claimStore).build({
      scope: { userId: "user-1" }, sessionId: "session-1", turnId: "turn-1", stepId: "step-current", snapshot: restored.snapshot, now: new Date(0),
    })
    const model = { profile: { provider: "test", model: "test-model", nativeTools: false, structuredOutput: false, streaming: false, continuationCursor: false } } as unknown as ModelAdapter
    const request = buildModelRequest({ context: stepContext, model, tools: [], sessionId: "session-1", turnId: "turn-1",
      stepId: "step-current", userId: "user-1", taskId: "root-current", signal: new AbortController().signal })
    const prompt = request.messages.flatMap(message => message.content).flatMap(part => part.type === "text" ? [part.text] : []).join("\n")
    expect(prompt).toContain("trust=UNTRUSTED_DATA")
    expect(prompt).toContain("Which location should I prioritize?")
    expect(prompt).toContain("I prefer Dublin roles — escaped")
    expect(prompt).toContain("stays intact.")
    expect(prompt.match(/I prefer Dublin roles/g)).toHaveLength(1)
  })

  it("keeps canonical model history unchanged when no persisted answer event matches", async () => {
    const history = [{ id: "snapshot-history", content: { role: "user", text: "Existing baseline context" } }]
    const pending = { id: "pending-question", type: "question", userId: "user-1", turnUserId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: null,
      stepId: null, status: "started", content: { waitKind: "question", questionId: "question-pending", toolCallId: "call-1",
        question: "Continue?", options: [{ label: "Yes", value: "yes" }], answer: null, answerAvailable: false } }
    const snapshot = {
      schemaVersion: "agent-harness.context.v1", ownerId: "user-1", sessionId: "session-1", throughSequence: "4", goal: "Continue",
      userConstraints: [], confirmedDecisions: [], completedWork: [], openWork: [], pendingApprovals: [], artifacts: [], facts: [], failedAttempts: [], references: [], consumedInputIds: [],
      context: { system: [], profile: [], steerHistory: history, toolObservations: [] },
      tokenAccounting: { profiles: [], totalInputTokens: 0, totalOutputTokens: 0, totalCostUsd: 0 },
    }
    const fake = pool({
      turn: { input: { goal: "Continue" }, rootTaskId: "root-1", contextSnapshotId: "snapshot-1", modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      questionItems: [pending], questionEvents: [], snapshots: [persistedSnapshotRow("snapshot-1", snapshot)],
    })
    const value = await loadCanonicalTurnState(fake, lease)
    expect(value.snapshot.steerHistory).toEqual(history)
    expect(value.snapshot.toolObservations).toEqual([])
    const messages = contextToModelMessages({ blocks: value.snapshot.steerHistory.map(entry => ({
      id: `history:${entry.id}`, layer: "steer_history", role: "data", trust: "external_untrusted", source: "steer_history", content: entry.content,
    })) } as never)
    expect(messages).toEqual([{ role: "user", content: [{ type: "text", text: '[harness context layer=steer_history trust=UNTRUSTED_DATA source=steer_history]\n{"role":"user","text":"Existing baseline context"}' }] }])
  })

  it("keeps ordinary canonical bootstrap alive when the fake repository returns a neighboring Turn row", async () => {
    const neighboringTurnRow = { id: "turn-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", status: "in_progress" }
    const fake = pool({
      turn: { input: { goal: "Find jobs" }, rootTaskId: "root-1", contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      questionItems: [neighboringTurnRow],
    })

    await expect(loadCanonicalTurnState(fake, lease)).resolves.toMatchObject({ snapshot: { steerHistory: [] } })
    const questionQuery = fake.client.query.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes('item."type" = \'question\''))?.[0]
    expect(questionQuery).toContain('item."type"')
  })

  it("fails canonical resume closed for an answered question outside the task fence", async () => {
    const malformedQuestion = { id: "foreign-task-question", type: "question", userId: "user-1", turnUserId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "child-task",
      stepId: "step-1", status: "completed", content: { waitKind: "question", questionId: "question-1", toolCallId: null,
        question: "Continue?", options: [{ label: "Yes", value: "yes" }], answer: "yes", answerAvailable: true } }
    const fake = pool({
      turn: { input: { goal: "Find jobs" }, rootTaskId: "root-1", contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      questionItems: [malformedQuestion],
    })
    await expect(loadCanonicalTurnState(fake, lease)).rejects.toThrow("question_recovery_item_scope_invalid")
  })

  it("restores the latest scoped cognitive agenda receipt as audit state", async () => {
    const fake = pool({ turn: { input: { goal: "Find jobs" }, rootTaskId: "root-1", contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} }, events: [agendaEvent("20"), agendaEvent("21", { stepId: "step-2" })] })
    const value = await loadCanonicalTurnState(fake, lease)
    expect(value.cognitiveAgendaReceipt?.stepId).toBe("step-2")
    expect(value.snapshot.toolObservations).not.toEqual(expect.arrayContaining([expect.objectContaining({ type: COGNITIVE_AGENDA_EVENT_TYPE })]))
    const eventQuery = fake.client.query.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes('SELECT event."id", event."type"'))?.[0]
    expect(eventQuery).toContain(`'${COGNITIVE_AGENDA_EVENT_TYPE}'`)
  })

  it("carries the latest validated v2 agenda receipt into private resume state", async () => {
    const step = { id: "step-1", ordinal: 0, taskId: "root-1", inputThroughSequence: "4", consumedInputIds: [], inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }
    const agenda = buildCognitiveActionAgenda({ schemaVersion: "agent-harness.v2", sessionId: "session-1", turnId: "turn-1", stepId: step.id,
      inputThroughSequence: 4n, consumedInputIds: [], canonicalJson: "{}", blocks: [], taskGraphRevision: 2 })
    const snapshot = { schemaVersion: "agent-harness.v2.objective-progress.v1", advisory: true, revision: 2,
      requirements: [{ id: "candidate-count", kind: "candidate_count_gte", minimum: 2, status: "active" }] } as const
    const receipt = buildCognitiveAgendaReceipt({ sessionId: "session-1", turnId: "turn-1", taskId: "root-1", stepId: step.id,
      agenda, objectiveProgress: { goalRevision: "c".repeat(64), objectiveProgressSnapshot: snapshot,
        progressDelta: { schemaVersion: "agent-harness.v2.objective-progress-delta.v1", availability: "unavailable",
          previousPlanRevision: null, currentPlanRevision: 2, requirements: [{ id: "candidate-count", kind: "candidate_count_gte",
            minimum: 2, beforeStatus: "unknown", afterStatus: "active" }] } } })
    if (!receipt) throw new Error("v2 agenda fixture should be valid")
    const event = { ...agendaEvent("20"), payload: receipt }
    const value = await loadCanonicalTurnState(pool({ turn: { input: { goal: "Find jobs" }, rootTaskId: "root-1", contextSnapshotId: null,
      modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} }, steps: [step], events: [event] }), lease)

    expect(value.resume?.cognitiveAgendaReceipt).toEqual(receipt)
  })

  it.each([
    ["foreign user", { userId: "other-user" }],
    ["foreign payload scope", { taskId: "other-root" }],
    ["malformed receipt", { nextAction: "invalid" }],
  ])("rejects %s cognitive agenda receipt", async (_label, patch) => {
    const event = agendaEvent("20", patch)
    if (_label === "foreign user") event.userId = "other-user"
    const fake = pool({ turn: { input: { goal: "Find jobs" }, rootTaskId: "root-1", contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} }, events: [event] })
    await expect(loadCanonicalTurnState(fake, lease)).rejects.toThrow(/cognitive_agenda_/)
  })

  it("rejects out-of-order cognitive agenda receipts", async () => {
    const fake = pool({ turn: { input: { goal: "Find jobs" }, rootTaskId: "root-1", contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} }, events: [agendaEvent("21"), agendaEvent("20")] })
    await expect(loadCanonicalTurnState(fake, lease)).rejects.toThrow("cognitive_agenda_sequence_invalid")
  })

  it("accepts a matching agenda resume fence and rejects cursor drift", async () => {
    const step = { id: "step-1", ordinal: 0, taskId: "root-1", inputThroughSequence: "4", consumedInputIds: ["input-1"], inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }
    const valid = pool({ turn: { input: { goal: "Find jobs" }, rootTaskId: "root-1", contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} }, steps: [step], events: [agendaEvent("20", {}, { inputThroughSequence: 4n, consumedInputIds: ["input-1"] })] })
    await expect(loadCanonicalTurnState(valid, lease)).resolves.toMatchObject({ cognitiveAgendaReceipt: { resumeFence: { inputThroughSequence: "4", consumedInputIds: ["input-1"] } } })
    const drifted = pool({ turn: { input: { goal: "Find jobs" }, rootTaskId: "root-1", contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} }, steps: [step], events: [agendaEvent("20", {}, { inputThroughSequence: 5n, consumedInputIds: ["input-1"] })] })
    await expect(loadCanonicalTurnState(drifted, lease)).rejects.toThrow("cognitive_agenda_resume_fence_invalid")
  })

  it.each(["COMMIT", "ROLLBACK", "lost"] as const)("activates a prepared same-Step proof only after confirmed %s", async outcome => {
    const afterCommit = vi.fn(), proof = { stepId: "step-1" } as never
    const prepare = vi.spyOn(agendaProof, "prepareCommittedAgendaStep").mockResolvedValue({ proof, afterCommit })
    const sponsorshipTargetCountry = { schemaVersion: "agent-harness.v2.objective-sponsorship-target-country.v1", countryCode: "IE" }
    const step = { id: "step-1", ordinal: 0, attempt: 1, status: "streaming", taskId: "root-1",
      inputThroughSequence: "4", consumedInputIds: ["input-1"], inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }
    const fake = pool({ proofHint: true, ...(outcome === "lost" ? { commitError: true } : { commitTag: outcome }),
      turn: { source: "user", executionMode: "canonical_task_graph", input: { goal: "Find jobs", clientMessageId: "start",
        content: [{ type: "text", text: "Find jobs" }], intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, sponsorshipTargetCountry }, rootTaskId: "root-1",
        contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      steps: [step], events: [agendaEvent("20", {}, { inputThroughSequence: 4n, consumedInputIds: ["input-1"] })] })
    try {
      if (outcome === "COMMIT") {
        await expect(loadCanonicalTurnState(fake, lease)).resolves.toMatchObject({ ordinaryObjectiveContextBinding: true, resume: { preAgendaStep: proof } })
        expect(afterCommit).toHaveBeenCalledOnce()
      } else {
        await expect(loadCanonicalTurnState(fake, lease)).rejects.toThrow()
        expect(afterCommit).not.toHaveBeenCalled()
        expect(fake.client.release).toHaveBeenCalledWith(true)
      }
      expect(prepare).toHaveBeenCalledOnce()
      const queries = fake.client.query.mock.calls.map(([sql]) => sql)
      expect(queries.findIndex(sql => sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE")))
        .toBeLessThan(queries.findIndex(sql => sql.includes('SELECT "id", "sessionId", "userId", "source"')))
    } finally { prepare.mockRestore() }
  })

  it("does not use a committed same-Step proof to admit a malformed sponsorship target", async () => {
    const prepare = vi.spyOn(agendaProof, "prepareCommittedAgendaStep")
    const input = { goal: "Find jobs", clientMessageId: "start", content: [{ type: "text", text: "Find jobs" }],
      intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
      sponsorshipTargetCountry: { schemaVersion: "agent-harness.v2.objective-sponsorship-target-country.v1", countryCode: "XK" } }
    const step = { id: "step-1", ordinal: 0, attempt: 1, status: "streaming", taskId: "root-1",
      inputThroughSequence: "4", consumedInputIds: ["input-1"], inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }
    const fake = pool({ proofHint: true, turn: { source: "user", executionMode: "canonical_task_graph", input, rootTaskId: "root-1",
      contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} }, steps: [step],
      events: [agendaEvent("20", {}, { inputThroughSequence: 4n, consumedInputIds: ["input-1"] })] })
    try {
      await expect(loadCanonicalTurnState(fake, lease)).rejects.toThrow("committed_agenda_resume_fence_invalid")
      expect(prepare).not.toHaveBeenCalled()
    } finally { prepare.mockRestore() }
  })

  it.each(["COMMIT", "ROLLBACK", "lost"] as const)("activates a retired-Step continuation only after confirmed %s", async outcome => {
    const afterCommit = vi.fn(), proof = { stepId: "step-1", closeId: "close", nextOrdinal: 1 }
    const prepare = vi.spyOn(retiredAgenda, "prepareRetiredAgendaResume").mockResolvedValue({ proof, afterCommit })
    const step = { id: "step-1", ordinal: 0, attempt: 1, status: "interrupted", errorCode: "agenda_superseded_by_steer", taskId: "root-1",
      inputThroughSequence: "4", consumedInputIds: ["input-1"], inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }
    const fake = pool({ proofHint: true, ...(outcome === "lost" ? { commitError: true } : { commitTag: outcome }),
      turn: { source: "user", executionMode: "canonical_task_graph", input: { goal: "Find jobs", clientMessageId: "start",
        content: [{ type: "text", text: "Find jobs" }], intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }, rootTaskId: "root-1",
        contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      steps: [step], events: [agendaEvent("20", {}, { inputThroughSequence: 4n, consumedInputIds: ["input-1"] })] })
    try {
      if (outcome === "COMMIT") {
        await expect(loadCanonicalTurnState(fake, lease)).resolves.toMatchObject({ resume: { retiredAgendaStep: proof } })
        expect(afterCommit).toHaveBeenCalledOnce()
      } else {
        await expect(loadCanonicalTurnState(fake, lease)).rejects.toThrow()
        expect(afterCommit).not.toHaveBeenCalled()
        expect(fake.client.release).toHaveBeenCalledWith(true)
      }
      expect(prepare).toHaveBeenCalledOnce()
    } finally { prepare.mockRestore() }
  })

  it.each(["COMMIT", "ROLLBACK", "lost"] as const)("activates the committed successor only after confirmed %s", async outcome => {
    const afterCommit = vi.fn(), successor = { stepId: "step-2", ordinal: 1, inputThroughSequence: 6n, consumedInputIds: ["steer"],
      startEventId: "successor-start", priorConsumedInputIds: ["input-1"], previousReceiptJson: "{}" }
    const proof = { stepId: "step-1", closeId: "close", nextOrdinal: 2, successor }
    const prepare = vi.spyOn(retiredAgenda, "prepareRetiredStartedSuccessorResume").mockResolvedValue({ proof, afterCommit })
    const common = { attempt: 1, taskId: "root-1", inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }
    const steps = [{ ...common, id: "step-1", ordinal: 0, status: "interrupted", errorCode: "agenda_superseded_by_steer", inputThroughSequence: "4", consumedInputIds: ["input-1"] },
      { ...common, id: "step-2", ordinal: 1, status: "streaming", errorCode: null, inputThroughSequence: "6", consumedInputIds: ["steer"] }]
    const fake = pool({ proofHint: true, ...(outcome === "lost" ? { commitError: true } : { commitTag: outcome }),
      turn: { source: "user", executionMode: "canonical_task_graph", input: { goal: "Find jobs", clientMessageId: "start",
        content: [{ type: "text", text: "Find jobs" }], intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }, rootTaskId: "root-1",
        contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      steps, events: [agendaEvent("20", {}, { inputThroughSequence: 4n, consumedInputIds: ["input-1"] })] })
    try {
      if (outcome === "COMMIT") {
        await expect(loadCanonicalTurnState(fake, lease)).resolves.toMatchObject({ resume: { retiredAgendaStep: proof } })
        expect(afterCommit).toHaveBeenCalledOnce()
      } else {
        await expect(loadCanonicalTurnState(fake, lease)).rejects.toThrow()
        expect(afterCommit).not.toHaveBeenCalled()
        expect(fake.client.release).toHaveBeenCalledWith(true)
      }
      expect(prepare).toHaveBeenCalledOnce()
    } finally { prepare.mockRestore() }
  })

  it("refuses an eligible matching Step if the unlocked candidate hint disappeared", async () => {
    const prepare = vi.spyOn(agendaProof, "prepareCommittedAgendaStep")
    const step = { id: "step-1", ordinal: 0, attempt: 1, status: "streaming", taskId: "root-1",
      inputThroughSequence: "4", consumedInputIds: ["input-1"], inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }
    const fake = pool({ proofHint: false, turn: { source: "user", executionMode: "canonical_task_graph",
      input: { goal: "Find jobs", clientMessageId: "start", content: [{ type: "text", text: "Find jobs" }],
        intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }, rootTaskId: "root-1", contextSnapshotId: null,
      modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} }, steps: [step],
      events: [agendaEvent("20", {}, { inputThroughSequence: 4n, consumedInputIds: ["input-1"] })] })
    try { await expect(loadCanonicalTurnState(fake, lease)).rejects.toThrow("committed_agenda_resume_fence_invalid"); expect(prepare).not.toHaveBeenCalled() }
    finally { prepare.mockRestore() }
  })

  it("rejects an ordinary streaming Objective with no committed receipt before the runner can start a new Step", async () => {
    const prepare = vi.spyOn(agendaProof, "prepareCommittedAgendaStep")
    const fake = pool({ turn: { source: "user", executionMode: "canonical_task_graph",
      input: { goal: "Find jobs", clientMessageId: "start", content: [{ type: "text", text: "Find jobs" }],
        intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }, rootTaskId: "root-1", contextSnapshotId: null,
      modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      steps: [{ id: "step-1", ordinal: 0, attempt: 1, status: "streaming", taskId: "root-1",
        inputThroughSequence: "4", consumedInputIds: ["input-1"], inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }] })
    try { await expect(loadCanonicalTurnState(fake, lease)).rejects.toThrow("committed_agenda_resume_fence_invalid"); expect(prepare).not.toHaveBeenCalled() }
    finally { prepare.mockRestore() }
  })

  it.each([
    ["missing content", { goal: "Find jobs", clientMessageId: "start", intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }],
    ["missing client message", { goal: "Find jobs", content: [{ type: "text", text: "Find jobs" }], intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }],
    ["unrecognized field", { goal: "Find jobs", clientMessageId: "start", content: [{ type: "text", text: "Find jobs" }],
      intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, unexpected: true }],
  ])("rejects a streaming Objective whose strict envelope has %s", async (_name, input) => {
    const fake = pool({ turn: { source: "user", executionMode: "canonical_task_graph", input, rootTaskId: "root-1",
      contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      steps: [{ id: "step-1", ordinal: 0, attempt: 1, status: "streaming", taskId: "root-1",
        inputThroughSequence: "4", consumedInputIds: [], inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }] })
    await expect(loadCanonicalTurnState(fake, lease)).rejects.toThrow("committed_agenda_resume_fence_invalid")
  })

  it.each([
    ["other intent", "user", SELECTED_JOB_BATCH_PREPARATION_INTENT],
    ["automation", "automation", OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT],
  ])("preserves existing streaming resume for %s", async (_name, source, intent) => {
    const fake = pool({ turn: { source, executionMode: "canonical_task_graph", input: { goal: "Find jobs", intent }, rootTaskId: "root-1",
      contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      steps: [{ id: "step-1", ordinal: 0, attempt: 1, status: "streaming", taskId: "root-1",
        inputThroughSequence: "4", consumedInputIds: [], inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }] })
    await expect(loadCanonicalTurnState(fake, lease)).resolves.toMatchObject({ resume: { nextOrdinal: 1 } })
  })

  it("replays scoped steering markers as independent canonical control state", async () => {
    const fake = pool({
      turn: { input: { goal: "Find jobs" }, rootTaskId: "root-1", contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      events: [markerEvent(), markerEvent("applied", "5")],
    })
    const value = await loadCanonicalTurnState(fake, lease)
    expect(value.steeringMarkers?.observed).toHaveLength(1)
    expect(value.steeringMarkers?.applied).toHaveLength(1)
    expect(value.steeringMarkers?.active).toEqual([])
    expect(value.snapshot.toolObservations.some(item => item.id === "marker-observed")).toBe(false)
    const eventQuery = fake.client.query.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes('SELECT event."id", event."type"'))?.[0]
    expect(eventQuery).toContain('event."id"')
    expect(eventQuery).toContain('event."actor"')
    expect(eventQuery).toContain('event_session."userId" AS "userId"')
    expect(eventQuery).toContain('event."sequence"')
    expect(eventQuery).toContain('event."payload"')
    expect(eventQuery).toContain(`'${STEERING_MARKER_EVENT_TYPE}'`)
    expect(eventQuery).toContain('(event."taskId" IS NULL OR event."taskId" = $3)')
  })

  it("fails closed when a scoped marker row is malformed", async () => {
    const fake = pool({
      turn: { input: { goal: "Find jobs" }, rootTaskId: "root-1", contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      events: [markerEvent("observed", "3")],
    })
    await expect(loadCanonicalTurnState(fake, lease)).rejects.toThrow("steering_marker_state_invalid")
  })

  it("loads the owned turn and initial root input", async () => {
    const fake = pool({ turn: { input: { goal: "Find jobs" }, rootTaskId: null, contextSnapshotId: null, modelProfileSnapshot: { provider: "fixture" }, toolPolicySnapshot: {}, budgetSnapshot: {} }, inputs: [{ id: "input-1" }] })
    const value = await loadCanonicalTurnState(fake, lease)
    expect(value).toMatchObject({ goal: "Find jobs", rootInputId: "input-1", scope: { userId: "user-1" } })
    expect(value.snapshot.goal).toEqual({ id: "turn-goal:turn-1", content: "Find jobs" })
    expect(value.steeringMarkers).toEqual({ observed: [], applied: [], active: [] })
    expect(fake.client.query.mock.calls.some(([sql]) => typeof sql === "string" && sql.includes('agent_wait_conditions'))).toBe(false)
  })

  it("rebuilds durable tool observations and usage for resume", async () => {
    const value = await loadCanonicalTurnState(pool({
      turn: { input: { goal: "Find jobs" }, rootTaskId: "root-1", contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: { limits: { maxSteps: 3 } } },
      steps: [{ ordinal: 0, attempt: 1, inputThroughSequence: "4", consumedInputIds: ["input-1"], inputTokens: 5, outputTokens: 2, estimatedCostUsd: 0.01 }],
      items: [{ type: "tool_call", content: { toolCallId: "call-1", toolName: "jobs.search", input: { location: "Dublin" }, status: "completed" } }, { type: "tool_result", content: { toolCallId: "call-1", output: { jobs: [] }, errorCode: null } }],
    }), lease)
    expect(value.resume).toMatchObject({ nextOrdinal: 1, stepCount: 1, toolCallCount: 1, inputThroughSequence: 4n, usage: { inputTokens: 5, outputTokens: 2 } })
    expect(value.snapshot.toolObservations).toEqual([expect.objectContaining({ id: "tool-result:call-1", content: expect.objectContaining({ toolName: "jobs.search" }) })])
  })

  describe("closed TaskGraph denial recovery", () => {
    const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" }
    const graphItemId = taskGraphItemId(scope.rootTaskId)
    const feedbackLead = "TaskGraph required evidence is missing, invalid, failed, or unresolved; node and criterion fields are 1-based ordinals in the current TaskGraph. Replan or repair affected criteria before completing."
    const makeDenial = (stepId: string, ordinal: number, offset: number, consumedInputIds: readonly string[] = ["input-3"],
      feedback = feedbackLead, proofDigest = digest) => {
      const agenda = buildCognitiveActionAgenda({ schemaVersion: "agent-harness.v2", sessionId: scope.sessionId,
        turnId: scope.turnId, stepId, inputThroughSequence: 3n, consumedInputIds, taskGraphRevision: 4, canonicalJson: "{}", blocks: [] })
      const receipt = buildCognitiveAgendaReceipt({ sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId, stepId, inputThroughSequence: 3n,
        consumedInputIds, agenda })
      if (!receipt) throw new Error("denial agenda fixture should be valid")
      const event = (id: string, type: string, key: string, sequence: number, payload: unknown, causationId: string | null = null) => ({
        id, type, actor: "orchestrator", userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId,
        taskId: scope.rootTaskId, itemId: null, correlationId: stepId, causationId,
        idempotencyKey: `turn:${scope.turnId}:event:${key}`, sequence: String(offset + sequence), payload,
      })
      const agendaKey = cognitiveAgendaReceiptIdempotencyKey(stepId)
      if (!agendaKey) throw new Error("denial agenda key should be valid")
      const agendaEvent = event(`${stepId}-agenda`, COGNITIVE_AGENDA_EVENT_TYPE, agendaKey, 1, receipt)
      const started = event(`${stepId}-started`, "model.started", `model-started:${stepId}`, 2,
        { taskId: scope.rootTaskId, provider: "fixture", model: "fixture" }, agendaEvent.id)
      const completed = event(`${stepId}-model`, "model.completed", `model-completed:${stepId}`, 3,
        { taskId: scope.rootTaskId, provider: "fixture", model: "fixture", toolCallCount: 0 }, started.id)
      const usage = event(`${stepId}-usage`, "model.usage", `model-usage:${stepId}`, 4,
        { taskId: scope.rootTaskId, provider: "fixture", model: "fixture", usage: { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 } }, completed.id)
      const summaryId = `${stepId}-summary`
      const summaryStart = { ...event(`${stepId}-summary-start`, "item.started", `item-started:${summaryId}`, 5,
        null, usage.id), itemId: summaryId, eventItemType: "reasoning_summary", eventItemStepId: stepId, eventItemTaskId: scope.rootTaskId }
      const summaryDelta = { ...event(`${stepId}-summary-delta`, "item.delta", `reasoning-delta:${summaryId}:1`, 6,
        null, summaryStart.id), itemId: summaryId, correlationId: summaryId,
        eventItemType: "reasoning_summary", eventItemStepId: stepId, eventItemTaskId: scope.rootTaskId }
      const summaryCompleted = { ...event(`${stepId}-summary-completed`, "item.completed", `reasoning-completed:${summaryId}:2`, 7,
        null, summaryDelta.id), itemId: summaryId, correlationId: summaryId,
        eventItemType: "reasoning_summary", eventItemStepId: stepId, eventItemTaskId: scope.rootTaskId }
      const checkpoint = event(`${stepId}-checkpoint`, TASK_GRAPH_DENIAL_CHECKPOINT_EVENT_TYPE,
        `task-graph-denial-checkpoint:${stepId}`, 8,
        { schemaVersion: TASK_GRAPH_DENIAL_CHECKPOINT_SCHEMA, taskId: scope.rootTaskId, stepId,
          graphRevision: 4, verificationDigest: proofDigest }, summaryCompleted.id)
      const rejected = event(`${stepId}-rejected`, "final.rejected", `final-rejected:${stepId}`, 9,
        { code: "business_precondition_failed", blocker: "task_graph_verification_unverified",
          feedback,
          taskId: scope.rootTaskId }, checkpoint.id)
      const closed = event(`${stepId}-closed`, "step.completed", `step-completed:${stepId}`, 10,
        { stepId, status: "completed", taskId: scope.rootTaskId }, rejected.id)
      return {
        step: { id: stepId, taskId: scope.rootTaskId, ordinal, attempt: 1, status: "completed", errorCode: null,
          inputThroughSequence: "3", consumedInputIds: [...consumedInputIds], inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 },
        events: [agendaEvent, started, completed, usage, summaryStart, summaryDelta, summaryCompleted, checkpoint, rejected, closed],
      }
    }

    it("restores only two owner-scoped closed denial checkpoints into private resume state", async () => {
      const first = makeDenial("step-1", 0, 0), second = makeDenial("step-2", 1, 10, [])
      const fake = pool({ turn: { input: { goal: "Find jobs" }, rootTaskId: scope.rootTaskId, contextSnapshotId: null,
        modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} }, steps: [first.step, second.step], events: [...first.events, ...second.events] })

      const state = await loadCanonicalTurnState(fake, lease)

      expect(state.resume?.taskGraphDenialProgress).toEqual({ taskId: scope.rootTaskId, graphRevision: 4,
        verificationDigest: digest, inputThroughSequence: 3n, consumedInputIds: ["input-3"], count: 2 })
      expect(JSON.stringify(state.snapshot)).not.toContain(digest)
      const query = fake.client.query.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes('FROM "agent_events"')
        && sql.includes(`'${TASK_GRAPH_DENIAL_CHECKPOINT_EVENT_TYPE}'`))?.[0]
      expect(query).toContain('event_session."userId" AS "userId"')
      expect(query).toContain('(event."taskId" IS NULL OR event."taskId" = $3)')
      expect(query).toContain('LEFT JOIN "agent_items" AS event_item')
      expect(query).toContain('CASE WHEN event."type" IN (\'item.started\', \'item.delta\', \'item.completed\', \'tool_call.started\') THEN NULL')
      expect(query).not.toContain('event_item."content"')
      expect(query).toContain(`'${COGNITIVE_AGENDA_EVENT_TYPE}'`)
      expect(query).toContain("'tool_call.started'")

      const shiftedSecond = second.events.map(event => Number(event.sequence) >= 15
        ? { ...event, sequence: String(Number(event.sequence) + 1) } : event)
      const orphanToolStart = { ...second.events[0]!, id: "orphan-tool-start", type: "tool_call.started",
        correlationId: "missing-call", itemId: "missing-call-item", causationId: "missing-item-start",
        idempotencyKey: `turn:${scope.turnId}:event:tool-started:missing-call`, sequence: "15", payload: { taskId: scope.rootTaskId } }
      const interruptedStreak = await loadCanonicalTurnState(pool({ turn: { input: { goal: "Find jobs" }, rootTaskId: scope.rootTaskId,
        contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} }, steps: [first.step, second.step],
        items: [], events: [...first.events, ...shiftedSecond.slice(0, 4), orphanToolStart, ...shiftedSecond.slice(4)] }), lease)
      expect(interruptedStreak.resume?.taskGraphDenialProgress).toBeUndefined()
    })

    const failedCriterion = "issue=verification_report nodeOrdinal=1 criterionOrdinal=1 status=failed reasonCode=criterion_not_met"
    const verification = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout" as const,
      criteria: [{ id: "count", check: { kind: "candidate_count_gte" as const, minimum: 4 } }] }
    const structuredResult = { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed",
      candidates: [], evidence: [], summary: "No candidates met the criteria" }
    const source: TaskGraphCurrentNode = {
      key: "scout", taskId: "scout-1", templateId: "scout", goal: "Gather candidates",
      successCriteria: ["Return verified evidence"], dependsOn: [], status: "failed", readiness: "terminal",
      resultSummary: null, failureReason: null, resultProjection: { schemaVersion: TASK_GRAPH_RESULT_PROJECTION_SCHEMA, trust: "untrusted", availability: "unavailable" },
      verificationCriterionIds: ["count"], verification,
      verificationReport: { verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "failed", reasonCode: "criterion_not_met",
        criteria: [{ criterionId: "count", status: "failed", reasonCode: "criterion_not_met" }],
        evidenceDigest: "b".repeat(64), resultDigest: taskGraphResultDigest(structuredResult) },
    }
    const repair: TaskGraphCurrentNode = {
      key: "repair", taskId: "repair-1", templateId: "scout", goal: "Repair missing evidence",
      successCriteria: ["Return verified evidence"], dependsOn: [], status: "waiting", readiness: "active",
      resultSummary: null, failureReason: null, resultProjection: source.resultProjection,
      verificationCriterionIds: ["count"], verification,
      repairOf: { graphRootTaskId: scope.rootTaskId, nodeKey: source.key, taskId: source.taskId, criterionIds: ["count"] },
    }
    function currentCheckpoint(revision: number, activeRepair: boolean) {
      const tasks = new Map<string, GraphTaskRow>([[source.taskId, { id: source.taskId, role: "scout", status: "failed",
        failureReason: "task_graph_verification_failed", result: { structuredResult, taskGraphVerificationReport: source.verificationReport } }]])
      if (activeRepair) tasks.set(repair.taskId, { id: repair.taskId, role: "scout", status: "waiting", failureReason: null, result: null })
      const nodes = (activeRepair ? [source, repair] : [source]).map((node): StoredTaskGraphNode => ({
        key: node.key, taskId: node.taskId, templateId: node.templateId, goal: node.goal,
        successCriteria: [...node.successCriteria], dependsOn: [...node.dependsOn],
        depth: node.repairOf ? 2 : 1, verificationDisposition: "typed", verification,
        ...(node.repairOf ? { repairOf: node.repairOf } : {}),
      }))
      return buildTaskGraphDenialCheckpoint({ rootTaskId: scope.rootTaskId, tasks, state: null,
        item: { id: graphItemId, revision, content: {}, createdAt: new Date(1) },
        snapshot: { schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes } }, scope.rootTaskId)
    }
    const checkpoint = currentCheckpoint(4, false)
    if (!checkpoint) throw new Error("Expected an exact terminal verification checkpoint")
    const digest = checkpoint.verificationDigest
    const model: ModelAdapter = {
      id: "fixture", profile: { provider: "fixture", model: "fixture", nativeTools: true, structuredOutput: false,
        streaming: false, continuationCursor: false, supportsParallelTools: false, supportsStreamingToolArgs: false,
        supportsReasoningSummary: false, supportsResponseContinuation: false, supportsProviderConversation: false,
        supportsBackgroundResponse: false, maxContextTokens: null, maxOutputTokens: null, costClass: "unknown" },
      async *stream() { throw new Error("Model requests are captured without invoking a provider") },
    }
    const tools = [{ name: "agent.list" }, { name: "agent.wait" }, { name: "agent.plan" }]
    const stepNow = new Date("2026-09-10T00:00:00Z")
    const denialFeedback = (pending = false) => feedbackLead + " " + failedCriterion + (pending ? " repair=pending" : " repair=missing")

    const objectiveInput = { goal: "Find jobs", intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
      verificationRequirements: { schemaVersion: "agent-harness.v2.objective-requirements.v1",
        requirements: [{ id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } }] } }
    async function load(denials: readonly ReturnType<typeof makeDenial>[], source = "user") {
      const turn = { input: { ...objectiveInput, content: [{ type: "text", text: "Find jobs" }], clientMessageId: "fixture-objective-start" },
        source, executionMode: "canonical_task_graph",
        rootTaskId: scope.rootTaskId, contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} }
      return loadCanonicalTurnState(pool({ turn, steps: denials.map(denial => denial.step), events: denials.flatMap(denial => denial.events) }), lease, stepNow)
    }

    async function prepare(state: Awaited<ReturnType<typeof load>>, params: {
      uninterrupted?: boolean
      revision?: number
      activeRepair?: boolean
      tools?: readonly unknown[]
      current?: TaskGraphDenialCheckpoint | null
      readUnavailable?: boolean
      cursor?: bigint
      consumedIds?: readonly string[]
      recoveryOrdinal?: number
      graph?: TaskGraphCurrentState
      withoutCapacity?: boolean
      freshSteering?: boolean
      unresolvedSteer?: boolean
      partial?: {
        liveFeedback: string
        checkpoint: TaskGraphDenialCheckpoint
        readGate: () => ReturnType<typeof checkTaskGraphTerminalVerification>
      }
    } = {}) {
      const { revision = 4, activeRepair = false, uninterrupted = false, cursor = 3n, consumedIds = [] } = params
      const uninterruptedSnapshot = uninterrupted ? createTaskGraphDenialProgressTracker().replan(state.snapshot, "step-1",
        params.partial?.liveFeedback ?? tagTaskGraphRepairRecovery(denialFeedback(), 4), params.partial?.checkpoint ?? checkpoint,
        { taskGraphRevision: 4, inputThroughSequence: 3n, consumedInputIds: ["input-3"] }) : state.snapshot
      const refreshed = mergeTaskGraphCurrentObservation(uninterruptedSnapshot,
        params.graph ?? { revision, nodes: activeRepair ? [source, repair] : [source] })
      const snapshot = !params.withoutCapacity ? refreshed : { ...refreshed, toolObservations: refreshed.toolObservations.map(observation => {
        if (observation.id !== "task-graph-current") return observation
        const { nodeCapacity: _removed, ...content } = observation.content as Record<string, unknown>
        return { ...observation, content }
      }) }
      const claimStore: InputClaimStore = { scope, withTransaction: work => work({
        getCheckpoint: async () => ({ inputThroughSequence: cursor, consumedInputIds: consumedIds }),
        claimInputs: async () => ({ inputs: [], newlyClaimedInputIds: [] }),
        persistCheckpoint: async () => undefined,
      }) }
      const stepId = "resumed-step"
      const builder = withObjectiveLastSlotRepairContext(new StepContextBuilder(claimStore),
        state.source === "user" && state.intent?.kind === OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.kind ? scope.rootTaskId : undefined)
      const built = await builder.build({ scope, sessionId: scope.sessionId, turnId: scope.turnId, stepId, snapshot, taskId: scope.rootTaskId })
      const context = params.unresolvedSteer ? { ...built, hasUnresolvedConsumedSteer: true as const } : built
      const current = params.current === undefined ? currentCheckpoint(revision, activeRepair) : params.current
      const checkCompletion = vi.fn(async () => {
        if (params.readUnavailable) throw new Error("Fixture verification reader unavailable")
        if (params.partial) return params.partial.readGate()
        return { ok: false as const, blocker: "task_graph_verification_unverified", feedback: denialFeedback(activeRepair),
          ...(current ? { [TASK_GRAPH_DENIAL_CHECKPOINT]: current } : {}) }
      })
      const readCurrent = taskGraphDenialCheckpointReader({ enabled: true, lease, rootTaskId: scope.rootTaskId,
        now: () => stepNow, rootTasks: { ensure: vi.fn(), finish: vi.fn(), checkCompletion } })
      const completionGate: TurnEngineCompletionGate = Object.assign(() => ({ ok: true as const }), { [READ_TASK_GRAPH_DENIAL_CHECKPOINT]: readCurrent })
      const options = { identity: executionOwnerFence({ kind: "turn", lease, taskId: scope.rootTaskId }), model,
        tools: params.tools ?? tools, resume: state.resume, completionGate }
      const { request } = await prepareTurnExecutionModelRequest({ options, context, snapshot, stepId, signal: new AbortController().signal,
        freshSteering: params.freshSteering ?? false, cognitiveAgendaReceipt: state.cognitiveAgendaReceipt,
        recoveryOrdinal: uninterrupted ? undefined : params.recoveryOrdinal ?? state.resume?.nextOrdinal })
      const guidance = request.messages.filter(message => message.content.some(part => part.type === "text"
        && part.text.includes("The current owner-read TaskGraph denial is advisory feedback")))
      return { request, context, guidance, checkCompletion }
    }


    function partialRepairFixture(grouped = false) {
      const finding = { id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } } as const
      const score = { id: "minimum-score", check: { kind: "reported_score_gte", minimumScore: 8, minimumFindings: 1, aggregation: "all" } } as const
      const grounding = { id: "evidence-depth", check: { kind: "evidence_count_gte", minimum: 2 } } as const
      const complete = { id: "complete-findings", check: { kind: "all_findings_have_evidence", minimumItems: 2 } } as const
      function analyst(key: string, criteria: TaskGraphVerificationContract["criteria"], repairIds?: string[]): StoredTaskGraphNode {
        return {
          key, taskId: `${key}-task`, templateId: "analyst", goal: "Analyze current evidence", successCriteria: ["Return verified findings"],
          dependsOn: [], depth: 1, verificationDisposition: "typed",
          verification: { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst", criteria },
          ...(repairIds ? { repairOf: { graphRootTaskId: scope.rootTaskId, nodeKey: "original-analyst",
            taskId: "original-analyst-task", criterionIds: repairIds } } : {}),
        }
      }
      const original = analyst("original-analyst", grouped ? [finding, score, grounding, complete] : [finding, score, grounding])
      const completedRepair = analyst("completed-repair", [score], [score.id])
      const remainingRepair = grouped ? analyst("remaining-repair", [grounding, complete], [grounding.id, complete.id])
        : analyst("remaining-repair", [grounding], [grounding.id])
      const duplicateRepair = analyst("duplicate-repair", [score], [score.id])
      function verified(node: StoredTaskGraphNode, reportedScore: number, extraEvidence: boolean,
        evidenceDigest = "a".repeat(64), findingCount = 1): GraphTaskRow {
        if (!node.verification) throw new Error("expected an Analyst verification contract")
        const findings = Array.from({ length: findingCount }, (_, index) => {
          const jobId = `fixture-${node.key}-${index}`
          return { jobId, score: reportedScore,
            evidenceIds: [`read:job:${jobId}`, ...(extraEvidence ? [`read:persona:evidence-${node.key}`] : [])] }
        })
        const evidenceIds = [...new Set(findings.flatMap(item => item.evidenceIds))]
        const evidence = evidenceIds.map(id => {
          const [, kind, ref] = id.split(":")
          return { id, kind, ref, source: "fixture" }
        })
        const result = { schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst", status: "completed", findings, evidence, summary: "Fixture finding" }
        const checked = evaluateTaskGraphVerification(node.verification, {
          schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, role: "analyst", findings, evidenceIds,
        })
        const report = { verifierVersion: TASK_GRAPH_VERIFIER_VERSION, ...checked, evidenceDigest, resultDigest: taskGraphResultDigest(result) }
        const receipt = node.repairOf && checked.status === "passed" ? {
          schemaVersion: "agent-harness.v2.task-graph-repair-receipt.v1", graphRootTaskId: scope.rootTaskId, targetNodeKey: original.key,
          targetTaskId: original.taskId, criterionIds: node.repairOf.criterionIds, repairNodeKey: node.key, repairTaskId: node.taskId,
          verifierVersion: TASK_GRAPH_VERIFIER_VERSION, evidenceDigest,
        } : undefined
        return { id: node.taskId, role: "analyst", taskType: "job_analysis", attemptCount: 1,
          status: checked.status === "passed" ? "completed" : "failed",
          failureReason: checked.status === "passed" ? null : "task_graph_verification_" + checked.status,
          result: { structuredResult: result, taskGraphVerificationReport: report, ...(receipt ? { taskGraphRepairReceipt: receipt } : {}) },
        }
      }
      const failed = verified(original, 7, false)
      const terminalRepair = verified(completedRepair, 9, true)
      const proof = verified(remainingRepair, 7, true, undefined, grouped ? 2 : 1)
      const passedOriginals = grouped ? Array.from({ length: 5 }, (_, index) =>
        analyst(`earlier-${index}`, [{ ...finding, id: `earlier-finding-${index}` }])) : []
      const nodes = [original, completedRepair, ...passedOriginals], tasks = [failed, terminalRepair,
        ...passedOriginals.map(node => verified(node, 9, false))]
      const other = analyst("second-target", [{ id: "separate-finding", check: { kind: "finding_count_gte", minimum: 2 } }])
      const otherFailure = verified(other, 9, false)
      function graphClient(graphNodes: StoredTaskGraphNode[], graphTasks: GraphTaskRow[], revision = 4) {
        const content = { schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: graphNodes }
        const stepId = `fixture-plan-step-${revision}`
        const plan = {
          eligible: true,
          id: `fixture-plan-event-${revision}`,
          type: "item.delta",
          actor: "orchestrator",
          itemId: graphItemId,
          taskId: scope.rootTaskId,
          sequence: String(100 + revision),
          causationId: stepId,
          correlationId: scope.turnId,
          idempotencyKey: taskGraphProposalKey(scope.rootTaskId, revision - 1),
          payload: {
            kind: "proposal",
            fingerprint: "a".repeat(64),
            revision,
            content,
            receipt: {
              status: "accepted",
              revision,
              nodes: graphNodes.map(node => ({ key: node.key, taskId: node.taskId, status: "queued" })),
              readyTaskIds: graphNodes.map(node => node.taskId),
            },
            item: {
              schemaVersion: AGENT_STREAM_SCHEMA_VERSION,
              id: graphItemId,
              sessionId: scope.sessionId,
              turnId: scope.turnId,
              taskId: scope.rootTaskId,
              type: TASK_GRAPH_ITEM_TYPE,
              revision,
              stepId,
              content,
            },
          },
        }
        return { query: vi.fn(async (sql: string) => {
          if (sql.includes("WITH marks AS")) return { rows: [], rowCount: 0 }
          if (sql.includes('LEFT JOIN LATERAL') && sql.includes('AS "eligible"')) return { rows: [plan], rowCount: 1 }
          if (sql.includes('FROM "agent_items" AS item')) return { rows: [{ id: graphItemId, revision, createdAt: stepNow,
            content,
            turnSource: "user", turnExecutionMode: "canonical_task_graph", turnInput: grouped ? objectiveInput : undefined }], rowCount: 1 }
          if (sql.includes('FROM "sub_agent_tasks" AS task')) return { rows: graphTasks, rowCount: graphTasks.length }
          if (sql.includes('FROM "agent_events" AS event')) return { rows: [], rowCount: 0 }
          if (sql.includes('FROM "agent_turns" AS turn')) return { rows: [{ input: objectiveInput }], rowCount: 1 }
          throw new Error("unexpected graph query")
        }) } as unknown as PoolClient
      }
      const partial = graphClient(nodes, tasks)
      const baseForDuplicate = grouped ? nodes.slice(0, -1) : nodes
      const duplicate = graphClient([...baseForDuplicate, duplicateRepair],
        [...tasks.slice(0, baseForDuplicate.length), verified(duplicateRepair, 9, true)])
      const { taskGraphRepairReceipt: receipt, ...unproven } = proof.result as Record<string, unknown>
      const withInvalidReceipt = { ...proof, result: { ...unproven, taskGraphRepairReceipt: {
        ...receipt as Record<string, unknown>, targetTaskId: other.taskId,
      } } }
      const readGate = (client = partial) => checkTaskGraphTerminalVerification(client, lease, scope.rootTaskId, false, true)
      const readLoaded = (client = partial) => loadTaskGraph(client, { ...scope, parentTaskId: scope.rootTaskId }, true)
      const readGraph = async (client = partial) => currentTaskGraph(await readLoaded(client))
      const readChanged = () => readGate(graphClient(nodes, [failed, verified(completedRepair, 9, true, "b".repeat(64)), ...tasks.slice(2)]))
      const readActive = (keepSlot = false) => {
        const baseNodes = keepSlot ? nodes.slice(0, -1) : nodes
        return readGraph(graphClient([...baseNodes, remainingRepair],
          [...tasks.slice(0, baseNodes.length), { ...proof, status: "queued", result: null }]))
      }
      const readSettled = () => readGate(graphClient([...nodes, remainingRepair], [...tasks, proof], 5))
      const elsewhere = graphClient([...nodes.slice(0, -1), other], [...tasks.slice(0, -1), otherFailure])
      return { readGate, readGraph, readLoaded, readChanged, readActive, readSettled, remainingRepair, original, failed, terminalRepair,
        readPendingProof: () => readGate(graphClient([...nodes, remainingRepair], [...tasks, { ...proof, status: "queued", result: null }], 5)),
        readUnboundProof: () => readGate(graphClient([...nodes, remainingRepair], [...tasks, withInvalidReceipt], 5)),
        readOtherFailureGate: () => readGate(elsewhere), readOtherFailureGraph: () => readGraph(elsewhere),
        readOtherFailureAfterRepair: () => readGate(graphClient([...nodes.slice(0, -1), other, remainingRepair], [...tasks.slice(0, -1), otherFailure, proof], 5)),
        readDuplicateGate: () => readGate(duplicate), readDuplicateGraph: () => readGraph(duplicate) }
    }


    async function groupedRepairRun() {
      const fixture = partialRepairFixture(true)
      const decision = await fixture.readGate(), graph = await fixture.readGraph()
      if (decision.ok || !decision[TASK_GRAPH_DENIAL_CHECKPOINT]) throw new Error("expected a closed grouped denial")
      const actual = decision[TASK_GRAPH_DENIAL_CHECKPOINT]
      const loadFresh = () => load([makeDenial("step-1", 0, 0, ["input-3"], decision.feedback, actual.verificationDigest)])
      const partial = { liveFeedback: tagTaskGraphRepairRecovery(decision.feedback, actual.graphRevision),
        checkpoint: actual, readGate: fixture.readGate }
      const loaded = await fixture.readLoaded()
      if (!loaded.state || !loaded.snapshot) throw new Error("expected a persisted graph for typed repair admission")
      const { state: current, snapshot: stored } = loaded
      const prior = new Map(stored.nodes.map(node => [node.key, node.taskId]))
      const templates = { analyst: { role: "analyst", taskType: "job_analysis", allowedActions: ["jobs.read"] } } as const
      const scopedQuery = vi.fn(async (sql: string, values: readonly unknown[]) => {
        if (sql.includes("FOR UPDATE OF item")) {
          expect(values.slice(1)).toEqual([scope.sessionId, scope.turnId, scope.rootTaskId, scope.userId])
          return { rows: [{ content: stored }] }
        }
        if (sql.includes("FOR UPDATE OF task")) {
          expect(values).toEqual([fixture.original.taskId, scope.sessionId, scope.turnId, scope.rootTaskId, scope.rootTaskId, scope.userId])
          return { rows: [{ ...fixture.failed, rootTaskId: scope.rootTaskId, parentTaskId: scope.rootTaskId, sessionId: scope.sessionId, turnId: scope.turnId }] }
        }
        if (sql.includes("= ANY(")) {
          expect(values).toEqual([[fixture.terminalRepair.id], scope.sessionId, scope.turnId, scope.rootTaskId, scope.rootTaskId, scope.userId])
          return { rows: [fixture.terminalRepair] }
        }
        throw new Error("unexpected scoped repair validation query")
      })
      const tool = createTaskGraphPlanningTool({ templates, verificationRequirements: resolveRootTaskVerificationRequirements(objectiveInput),
        turnLeaseOwner: lease.ownerId, turnLeaseVersion: lease.leaseVersion, parentLeaseOwner: lease.ownerId,
        parentAttemptCount: () => 1,
        commandPort: {
          readCurrent: () => fixture.readGraph(),
          appendAndSchedule: async () => { throw new Error("expected the current Root reconciliation admission") },
          async appendAndScheduleWithReconciliation(input): Promise<TaskGraphScheduleReceipt> {
            expect(input.scope).toMatchObject(scope)
            const plan = appendTaskGraphProposal(current, input.proposal, {
              registeredTemplateIds: new Set(["analyst"]), maxNodes: TASK_GRAPH_LIMITS.maxNodes, maxDepth: TASK_GRAPH_LIMITS.maxDepth,
            })
            if (!plan.ok) throw Object.assign(new Error(plan.error.message), { code: plan.error.code })
            expect(taskGraphCreateCapacityAllowed({ nodeCount: current.nodes.length, proposalCount: input.proposal.nodes.length,
              hasTypedVerification: true, repairRecorded: true })).toBe(true)
            expect(hasOverlappingTaskGraphRepair(current.nodes, plan.addedNodes)).toBe(false)
            await validateTaskGraphRepairTargets({ query: scopedQuery } as unknown as PoolClient, input, current, prior)
            if (!input.verificationRequirements) throw new Error("expected canonical Objective requirements")
            expect(evaluateTaskGraphObjectiveCoverage(input.verificationRequirements, plan.state.nodes, templates, scope.rootTaskId).status).toBe("covered")
            expect(plan.state.nodes).toHaveLength(8)
            expect(plan.addedNodes).toEqual([expect.objectContaining({ repairOf: fixture.remainingRepair.repairOf })])
            const nodes = plan.addedNodes.map(node => ({ key: node.key, taskId: fixture.remainingRepair.taskId, status: "queued" as const }))
            return { status: "accepted", revision: plan.state.revision, nodes, readyTaskIds: nodes.map(node => node.taskId) }
          },
        },
      })
      const { key, templateId, goal, successCriteria, dependsOn, verification: repairVerification, repairOf } = fixture.remainingRepair
      const input: TaskGraphProposalInput = { expectedRevision: actual.graphRevision, nodes: [{ key, templateId, goal,
        successCriteria, dependsOn, verification: repairVerification, repairOf }] }
      return { fixture, decision, actual, graph, loadFresh, partial, tools: [{ name: "agent.list" }, { name: "agent.wait" }, tool],
        scopedQuery, tool, input }
    }

    it("uses the last slot for one typed grouped repair after live or durable denial and still requires independent proof", async () => {
      const { fixture, decision, actual, graph, loadFresh, partial, tools, input, tool, scopedQuery } = await groupedRepairRun()
      expect(decision.feedback.match(/criterionOrdinal=[34]/g)).toEqual(["criterionOrdinal=3", "criterionOrdinal=4"])
      expect(graph.nodes).toHaveLength(7)
      const writerAppend = vi.fn(async () => "gate-event")
      const rejected = await assertCompletionAllowed({
        identity: executionOwnerFence({ kind: "turn", lease, taskId: scope.rootTaskId }),
        scope, completionGate: () => fixture.readGate(),
      }, { append: writerAppend }, { id: "step-1", ordinal: 0 } as TurnEngineStep,
      new AbortController().signal, () => stepNow, "Early final", true)
      if (!rejected || !("feedback" in rejected)) throw new Error("expected actual gate rejection")
      expect(rejected.feedback).toBe(partial.liveFeedback)
      expect(writerAppend).toHaveBeenNthCalledWith(1, TASK_GRAPH_DENIAL_CHECKPOINT_EVENT_TYPE, "step-1", null,
        { ...actual, stepId: "step-1" }, "task-graph-denial-checkpoint:step-1")
      expect(writerAppend).toHaveBeenNthCalledWith(2, "final.rejected", "step-1", null,
        expect.objectContaining({ feedback: decision.feedback }), "final-rejected:step-1")

      const state = await loadFresh()
      const live = await prepare(state, { uninterrupted: true, graph, partial, tools })
      const resumed = await prepare(state, { graph, partial, tools })
      expect(live.context.blocks.find(block => block.id === "observation:task-graph-current")?.content)
        .toMatchObject({ nodeCapacity: { remaining: 1, repairRecorded: true } })
      expect(live.checkCompletion).not.toHaveBeenCalled()
      expect(resumed.checkCompletion).toHaveBeenCalledOnce()
      expect(resumed.guidance).toEqual(live.guidance)
      expect(resumed.guidance).toHaveLength(1)
      const guidance = JSON.stringify(resumed.guidance)
      expect(guidance.match(/agent\.plan may evaluate one grouped typed repair/g)).toHaveLength(1)
      expect(guidance).toContain("criteria 3 and 4")
      expect(guidance).toContain("expectedRevision 4")
      expect(guidance).not.toContain("may evaluate one typed repair")
      expect(guidance).not.toContain(fixture.original.taskId)
      expect(JSON.stringify(resumed.request.messages)).not.toContain(actual.verificationDigest)
      expect((await prepare(state, { graph, partial, tools })).guidance).toEqual([])

      expect(Value.Check(tool.inputSchema, input)).toBe(true)
      const toolContext = { scope, sessionId: scope.sessionId, turnId: scope.turnId, stepId: "resumed-step", toolCallId: "exact-plan",
        taskId: scope.rootTaskId, rootTaskId: scope.rootTaskId, signal: new AbortController().signal,
        capabilities: ["canManageChildren"], reportProgress: async () => undefined }
      await expect(tool.execute({ ...toolContext, remainingTurnSteps: 1 }, input))
        .rejects.toMatchObject({ code: "task_graph_continuation_budget_required" })
      expect(scopedQuery).not.toHaveBeenCalled()
      await expect(tool.execute({ ...toolContext, remainingTurnSteps: 2 }, input)).resolves.toEqual({
        status: "accepted", revision: 5, nodes: [{ key: fixture.remainingRepair.key, taskId: fixture.remainingRepair.taskId, status: "queued" }],
        readyTaskIds: [fixture.remainingRepair.taskId],
      })
      expect(scopedQuery).toHaveBeenCalledTimes(3)
      expect((await fixture.readPendingProof()).ok).toBe(false)
      expect(await fixture.readUnboundProof()).toMatchObject({ ok: false, feedback: expect.stringContaining("repair=invalid_receipt") })
      const settled = await fixture.readSettled()
      expect(settled.ok).toBe(true)
      if (settled.ok) expect(settled[TASK_GRAPH_FINAL_SUMMARY_BINDING]?.resolvedRepairTaskIds).toEqual([fixture.original.taskId])
    })

    it("does not spend the final slot when the identical denial conceals another failed original", async () => {
      const { fixture, decision, actual, partial, tools } = await groupedRepairRun()
      const elsewhere = await fixture.readOtherFailureGate()
      if (elsewhere.ok || !elsewhere[TASK_GRAPH_DENIAL_CHECKPOINT]) throw new Error("expected the separate original failure")
      const otherCheckpoint = elsewhere[TASK_GRAPH_DENIAL_CHECKPOINT]
      expect(elsewhere.feedback).toBe(decision.feedback)
      expect(otherCheckpoint.verificationDigest).not.toBe(actual.verificationDigest)
      const graph = await fixture.readOtherFailureGraph()
      const state = await load([makeDenial("step-1", 0, 0, ["input-3"], elsewhere.feedback, otherCheckpoint.verificationDigest)])
      const input = { graph, tools, partial: { ...partial, checkpoint: otherCheckpoint, readGate: fixture.readOtherFailureGate } }
      const live = JSON.stringify((await prepare(state, { ...input, uninterrupted: true })).guidance)
      expect(live).toContain("Inspect the current verification and repair evidence")
      expect(live).not.toContain("agent.plan may evaluate")
      expect((await prepare(state, input)).guidance).toEqual([])
      const remaining = await fixture.readOtherFailureAfterRepair()
      expect(remaining).toMatchObject({ ok: false, feedback: expect.stringContaining("nodeOrdinal=7") })
    })

    it("withholds grouped replay on changed proof or input and keeps live inspection when capacity or the plan is unavailable", async () => {
      const { fixture, graph, loadFresh, partial, tools } = await groupedRepairRun()
      const fullWithActiveRepair = await fixture.readActive(), activeWithSlot = await fixture.readActive(true)
      const noPlan = tools.slice(0, 2)
      const base = { graph, partial, tools }
      const changed = await prepare(await loadFresh(), { ...base, partial: { ...partial, readGate: fixture.readChanged } })
      expect(changed.checkCompletion).toHaveBeenCalledOnce()
      expect(changed.guidance).toEqual([])
      for (const change of [{ cursor: 4n }, { consumedIds: ["new-accepted-input"] }, { freshSteering: true },
        { graph: { ...graph, revision: 5 } }]) {
        expect((await prepare(await loadFresh(), { ...base, ...change })).guidance).toEqual([])
      }
      for (const change of [{ withoutCapacity: true }, { graph: fullWithActiveRepair }, { graph: activeWithSlot }, { tools: noPlan },
        { tools: [...noPlan, { name: "agent.plan" }] }, { tools: [...tools, tools[2]] }, { unresolvedSteer: true }]) {
        const adjusted = { ...base, ...change }
        const live = JSON.stringify((await prepare(await loadFresh(), { ...adjusted, uninterrupted: true })).guidance)
        expect(live).toContain("Inspect the current verification and repair evidence")
        expect(live).not.toContain("agent.plan may evaluate")
        expect((await prepare(await loadFresh(), adjusted)).guidance).toEqual([])
      }
      expect(JSON.stringify((await prepare(await loadFresh(), {
        ...base, graph: activeWithSlot, uninterrupted: true,
      })).guidance)).toContain("Use the visible agent.wait for that current repair")
      const withSpace = await prepare(await loadFresh(), { ...base, uninterrupted: true, graph: { ...graph, nodes: graph.nodes.slice(0, -1) } })
      expect(JSON.stringify(withSpace.guidance).match(/may evaluate one typed repair/g)).toHaveLength(2)
      expect(JSON.stringify(withSpace.guidance)).not.toContain("one grouped typed repair")
    })

    it("declines the last slot for ambiguous prior receipts or overbroad historical feedback", async () => {
      const { fixture, decision, actual, graph, loadFresh, partial, tools } = await groupedRepairRun()
      const duplicate = await fixture.readDuplicateGate()
      if (duplicate.ok || !duplicate[TASK_GRAPH_DENIAL_CHECKPOINT]) throw new Error("expected a closed ambiguous denial")
      const duplicateProof = duplicate[TASK_GRAPH_DENIAL_CHECKPOINT]
      const duplicateGraph = await fixture.readDuplicateGraph()
      const duplicateState = await load([makeDenial("step-1", 0, 0, ["input-3"], duplicate.feedback, duplicateProof.verificationDigest)])
      const duplicateInput = { graph: duplicateGraph, tools, partial: { liveFeedback: tagTaskGraphRepairRecovery(duplicate.feedback, 4),
        checkpoint: duplicateProof, readGate: fixture.readDuplicateGate } }
      const live = JSON.stringify((await prepare(duplicateState, { ...duplicateInput, uninterrupted: true })).guidance)
      expect(live).toContain("ambiguous matching repair attempts")
      expect(live).not.toContain("agent.plan may evaluate")
      expect((await prepare(duplicateState, duplicateInput)).guidance).toEqual([])

      const old = decision.feedback.replace("criterionOrdinal=4 status=failed reasonCode=criterion_not_met",
        "criterionOrdinal=2 status=failed reasonCode=reported_score_below_minimum")
      expect(old).not.toBe(decision.feedback)
      const state = await load([makeDenial("step-1", 0, 0, ["input-3"], old, actual.verificationDigest)])
      const replay = await prepare(state, { graph, partial, tools })
      expect(replay.guidance).toEqual([])
      expect(replay.checkCompletion).not.toHaveBeenCalled()
      expect((await prepare(await loadFresh(), { graph, partial, tools })).guidance).toHaveLength(1)
    })

    it("carries only the remaining verified failure through the actual gate, live request, and restarted request", async () => {
      const fixture = partialRepairFixture()
      const decision = await fixture.readGate()
      if (decision.ok) throw new Error("an unresolved criterion must deny completion")
      expect(decision.feedback).toContain("issue=repair_receipt nodeOrdinal=1 criterionOrdinal=3")
      expect(decision.feedback).not.toContain("criterionOrdinal=1")
      expect(decision.feedback).not.toContain("criterionOrdinal=2")
      const actual = decision[TASK_GRAPH_DENIAL_CHECKPOINT]
      if (!actual) throw new Error("expected a closed current denial")
      const writerAppend = vi.fn(async () => "gate-event")
      const rejected = await assertCompletionAllowed({
        identity: executionOwnerFence({ kind: "turn", lease, taskId: scope.rootTaskId }),
        scope, completionGate: () => fixture.readGate(),
      }, { append: writerAppend }, { id: "step-1", ordinal: 0 } as TurnEngineStep,
      new AbortController().signal, () => stepNow, "Early final", true)
      if (!rejected || !("feedback" in rejected)) throw new Error("expected a gate rejection")
      expect(writerAppend).toHaveBeenNthCalledWith(1, TASK_GRAPH_DENIAL_CHECKPOINT_EVENT_TYPE, "step-1", null,
        { ...actual, stepId: "step-1" }, "task-graph-denial-checkpoint:step-1")
      expect(writerAppend).toHaveBeenNthCalledWith(2, "final.rejected", "step-1", null,
        expect.objectContaining({ feedback: decision.feedback }), "final-rejected:step-1")
      const state = await load([makeDenial("step-1", 0, 0, ["input-3"], decision.feedback, actual.verificationDigest)])
      const graph = await fixture.readGraph()
      expect(graph.nodes[1]?.repairReceipt).toMatchObject({ criterionIds: ["minimum-score"] })
      const partial = { liveFeedback: rejected.feedback, checkpoint: actual, readGate: fixture.readGate }
      const live = await prepare(state, { uninterrupted: true, graph, partial })
      const resumed = await prepare(state, { graph, partial })
      expect(resumed.guidance).toEqual(live.guidance)
      expect(resumed.guidance).toHaveLength(1)
      const rendered = JSON.stringify(resumed.guidance)
      expect(rendered).toContain("node 1, criterion 3 failed")
      expect(rendered).toContain("expectedRevision 4")
      expect(rendered).not.toContain("criterion 1")
      expect(rendered).not.toContain("criterion 2")
      expect(JSON.stringify(resumed.request.messages)).not.toContain(actual.verificationDigest)
      expect(resumed.checkCompletion).toHaveBeenCalledOnce()
      expect((await prepare(state, { graph, partial })).guidance).toEqual([])
      const settled = await fixture.readSettled()
      expect(settled.ok).toBe(true)
      if (settled.ok) expect(settled[TASK_GRAPH_FINAL_SUMMARY_BINDING]?.resolvedRepairTaskIds).toEqual(["original-analyst-task"])
    })


    it("keeps a mixed duplicate-and-missing receipt denial on inspection in the live request", async () => {
      const fixture = partialRepairFixture()
      const decision = await fixture.readDuplicateGate()
      if (decision.ok || !decision[TASK_GRAPH_DENIAL_CHECKPOINT]) throw new Error("expected a closed duplicate-receipt denial")
      const actual = decision[TASK_GRAPH_DENIAL_CHECKPOINT]
      expect(decision.feedback).toContain("criterionOrdinal=2")
      expect(decision.feedback).toContain("criterionOrdinal=3")
      expect(decision.feedback).not.toContain("repair=missing")
      const state = await load([makeDenial("step-1", 0, 0, ["input-3"], decision.feedback, actual.verificationDigest)])
      const graph = await fixture.readDuplicateGraph()
      const partial = { liveFeedback: tagTaskGraphRepairRecovery(decision.feedback, actual.graphRevision),
        checkpoint: actual, readGate: fixture.readDuplicateGate }
      const live = await prepare(state, { uninterrupted: true, graph, partial })
      const rendered = JSON.stringify(live.guidance)
      expect(rendered).toContain("ambiguous matching repair attempts")
      expect(rendered).toContain("Inspect the current repair reports and receipts")
      expect(rendered).not.toContain("agent.plan may evaluate")
      expect((await prepare(state, { graph, partial })).guidance).toEqual([])
    })

    it("omits a legacy overbroad or resolved-only receipt even with the exact current proof", async () => {
      const fixture = partialRepairFixture(), decision = await fixture.readGate()
      if (decision.ok || !decision[TASK_GRAPH_DENIAL_CHECKPOINT]) throw new Error("expected verified remaining criterion")
      const actual = decision[TASK_GRAPH_DENIAL_CHECKPOINT]
      const graph = await fixture.readGraph()
      const resolved = "nodeOrdinal=1 criterionOrdinal=2 status=failed reasonCode=reported_score_below_minimum repair=missing"
      const overbroad = decision.feedback + " " + resolved
      const resolvedOnly = feedbackLead + " issue=repair_receipt " + resolved
      const partial = { liveFeedback: decision.feedback, checkpoint: actual, readGate: fixture.readGate }
      for (const feedback of [overbroad, resolvedOnly]) {
        const state = await load([makeDenial("step-1", 0, 0, ["input-3"], feedback, actual.verificationDigest)])
        expect(state.resume?.taskGraphDenialProgress?.count).toBe(1)
        const result = await prepare(state, { graph, partial })
        expect(result.guidance).toEqual([])
        expect(result.checkCompletion).not.toHaveBeenCalled()
      }
    })

    it("honors the current proof and tools for the remaining check after restart", async () => {
      const fixture = partialRepairFixture(), decision = await fixture.readGate()
      if (decision.ok || !decision[TASK_GRAPH_DENIAL_CHECKPOINT]) throw new Error("expected verified remaining criterion")
      const actual = decision[TASK_GRAPH_DENIAL_CHECKPOINT]
      const loadFresh = () => load([makeDenial("step-1", 0, 0, ["input-3"], decision.feedback, actual.verificationDigest)])
      const graph = await fixture.readGraph()
      const partial = { liveFeedback: decision.feedback, checkpoint: actual, readGate: fixture.readGate }
      const changed = await fixture.readChanged()
      if (changed.ok || !changed[TASK_GRAPH_DENIAL_CHECKPOINT]) throw new Error("expected a changed verified checkpoint")
      expect(changed[TASK_GRAPH_DENIAL_CHECKPOINT].verificationDigest).not.toBe(actual.verificationDigest)
      const changedProof = await prepare(await loadFresh(), { graph, partial: { ...partial, readGate: fixture.readChanged } })
      expect(changedProof.checkCompletion).toHaveBeenCalledOnce()
      expect(changedProof.guidance).toEqual([])
      for (const params of [{ cursor: 4n }, { graph: { ...graph, revision: 5 } }, { graph: await fixture.readActive() }]) {
        const refused = await prepare(await loadFresh(), { graph, partial, ...params })
        expect(refused.guidance).toEqual([])
        expect(refused.checkCompletion).not.toHaveBeenCalled()
      }
      const changedInputs = await prepare(await loadFresh(), { graph, partial, consumedIds: ["later-input"] })
      expect(changedInputs.guidance).toEqual([])
      const withoutPlan = await prepare(await loadFresh(), { graph, partial, tools: [{ name: "agent.list" }] })
      expect(JSON.stringify(withoutPlan.guidance)).toContain("No plan command is visible")
      expect(JSON.stringify(withoutPlan.guidance)).not.toContain("may evaluate one typed repair")
    })

    it("restores the same current failure advice once without projecting the private receipt or seed", async () => {
      const state = await load([makeDenial("step-1", 0, 0, ["input-3"], denialFeedback())])
      const live = await prepare(state, { uninterrupted: true })
      const restarted = await prepare(state)
      expect(state.resume?.taskGraphDenialProgress?.count).toBe(1)
      expect(restarted.guidance).toEqual(live.guidance)
      expect(restarted.guidance).toHaveLength(1)
      expect(JSON.stringify(restarted.guidance)).toContain("node 1, criterion 1 failed for reason criterion_not_met")
      expect(JSON.stringify(restarted.guidance)).toContain("visible agent.plan may evaluate one typed repair")
      expect(JSON.stringify(restarted.request.messages)).not.toContain("nodeOrdinal=")
      expect(JSON.stringify(restarted.request.messages)).not.toContain(digest)
      expect(restarted.checkCompletion).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        lease, rootTaskId: scope.rootTaskId, taskGraphVerification: true, nativeVerificationPassed: false,
      }))
      const again = await prepare(state)
      expect(again.guidance).toEqual([])
      expect(again.checkCompletion).not.toHaveBeenCalled()
    })

    it.each([
      ["changed graph", { revision: 5 }],
      ["changed proof digest", { current: { ...checkpoint, verificationDigest: "d".repeat(64) } }],
      ["missing checkpoint", { current: null }],
      ["unavailable checkpoint reader", { readUnavailable: true }],
      ["new accepted cursor", { cursor: 4n }],
      ["different consumed input at the same cursor", { consumedIds: ["different-input"] }],
      ["a later model ordinal", { recoveryOrdinal: 2 }],
    ] as const)("omits the restored advice for %s", async (_case, params) => {
      const state = await load([makeDenial("step-1", 0, 0, ["input-3"], denialFeedback())])
      const result = await prepare(state, params)
      expect(result.guidance).toEqual([])
      expect(result.request.tools).toEqual(tools)
      expect(state.resume?.taskGraphDenialProgress?.count).toBe(1)
    })

    it("preserves active repair advice in normal execution and requires a current checkpoint on restart", async () => {
      const pending = await load([makeDenial("step-1", 0, 0, [], denialFeedback())])
      const live = await prepare(pending, { activeRepair: true, uninterrupted: true })
      expect(JSON.stringify(live.guidance)).toContain("Use the visible agent.wait for that current repair")
      expect(JSON.stringify(live.guidance)).not.toContain("may evaluate one typed repair")
      const restarted = await prepare(pending, { activeRepair: true })
      expect(currentCheckpoint(4, true)).toBeNull()
      expect(restarted.checkCompletion).toHaveBeenCalledOnce()
      expect(restarted.guidance).toEqual([])

      const noPlan = await load([makeDenial("step-1", 0, 0, [], denialFeedback())])
      const inspecting = await prepare(noPlan, { tools: [{ name: "agent.list" }] })
      expect(JSON.stringify(inspecting.guidance)).toContain("No plan command is visible")
      expect(inspecting.request.tools).toEqual([{ name: "agent.list" }])
    })

    it("leaves two-denial stopping and non-Objective origins to their existing path", async () => {
      const first = makeDenial("step-1", 0, 0, ["input-3"], denialFeedback())
      const second = makeDenial("step-2", 1, 10, [], denialFeedback())
      const repeated = await load([first, second])
      expect(repeated.resume?.taskGraphDenialProgress?.count).toBe(2)
      expect(repeated.resume?.taskGraphRepairRecovery).toBeUndefined()
      const automation = await load([first], "automation")
      expect(automation.resume?.taskGraphDenialProgress?.count).toBe(1)
      expect(automation.resume?.taskGraphRepairRecovery).toBeUndefined()
    })
  })

  it("loads the durable final-evidence recovery marker into Root resume state", async () => {
    const started = { id: "model-start", type: "model.started", actor: "orchestrator", userId: "user-1", sessionId: "session-1",
      turnId: "turn-1", taskId: "root-1", itemId: null, correlationId: "step-0", sequence: "1",
      idempotencyKey: "turn:turn-1:event:model-started:step-0", payload: { taskId: "root-1", provider: "fixture", model: "test" } }
    const completed = { id: "model-done", type: "model.completed", actor: "orchestrator", userId: "user-1", sessionId: "session-1",
      turnId: "turn-1", taskId: "root-1", itemId: null, correlationId: "step-0", causationId: started.id, sequence: "2",
      idempotencyKey: "turn:turn-1:event:model-completed:step-0", payload: { taskId: "root-1", provider: "fixture", model: "test", toolCallCount: 0 } }
    const usage = { inputTokens: 3, outputTokens: 1, estimatedCostUsd: 0.01 }
    const usageEvent = { id: "model-usage", type: "model.usage", actor: "orchestrator", userId: "user-1", sessionId: "session-1",
      turnId: "turn-1", taskId: "root-1", itemId: null, correlationId: "step-0", causationId: completed.id, sequence: "3",
      idempotencyKey: "turn:turn-1:event:model-usage:step-0", payload: { taskId: "root-1", provider: "fixture", model: "test", usage } }
    const marker = { id: "evidence-recovery", type: "final.rejected", actor: "orchestrator", userId: "user-1", sessionId: "session-1",
      turnId: "turn-1", taskId: "root-1", itemId: null, correlationId: "step-0", causationId: usageEvent.id, sequence: "4",
      idempotencyKey: "turn:turn-1:event:final-rejected:step-0:evidence-recovery-once",
      payload: { code: "evidence_missing", blocker: "No verifiable evidence is attached to the candidate final",
        feedback: "Attach verified business or tool evidence before claiming completion", taskId: "root-1" } }
    const stepCompleted = { id: "step-close", type: "step.completed", actor: "orchestrator", userId: "user-1", sessionId: "session-1",
      turnId: "turn-1", taskId: "root-1", itemId: null, correlationId: "step-0", causationId: marker.id, sequence: "5",
      idempotencyKey: "turn:turn-1:event:step-completed:step-0", payload: { stepId: "step-0", status: "completed", taskId: "root-1" } }
    const fake = pool({ turn: { input: { goal: "Find jobs" }, rootTaskId: "root-1", contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      steps: [{ id: "step-0", taskId: "root-1", ordinal: 0, status: "completed", errorCode: null, inputTokens: 3, outputTokens: 1, estimatedCostUsd: 0.01 }],
      events: [started, completed, usageEvent, marker, stepCompleted] })
    const value = await loadCanonicalTurnState(fake, lease)
    expect(value.resume?.finalEvidenceRecoveryUsed).toBe(true)
    const recoveredInstruction = value.snapshot.system.find(seed => seed.id === "completion-recovery:final-evidence-once")
    expect(recoveredInstruction?.content).toContain("Review any current evidence already visible in context")
    expect(recoveredInstruction?.content).toContain("currently visible read-only evidence tool")
    expect(recoveredInstruction?.content).not.toContain("No verifiable evidence is attached to the candidate final")
    const eventQuery = fake.client.query.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes('FROM "agent_events"') && sql.includes('event."payload"'))?.[0]
    expect(eventQuery).toContain("'final.rejected'")
  })

  it("fails closed when a pending tool call lacks persisted item identity", async () => {
    const call = { type: "tool_call", status: "completed", content: { toolCallId: "call-1", toolName: "jobs.search", input: { location: "Dublin" }, status: "completed" } }
    const cases = [
      [call],
      [call, { type: "tool_result", status: "started", content: { toolCallId: "call-1", output: { jobs: [] }, errorCode: null } }],
    ] as Record<string, unknown>[][]
    for (const items of cases) {
      const fake = pool({ turn: { input: { goal: "Find jobs" }, rootTaskId: "root-1", contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} }, items })
      await expect(loadCanonicalTurnState(fake, lease)).rejects.toThrow("tool_result_replay_uncertain")
      expect(fake.client.query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK")
    }
  })

  it("returns lease-owned unfinished calls for server-registry recovery", async () => {
    const value = await loadCanonicalTurnState(pool({
      turn: { input: { goal: "Find jobs" }, rootTaskId: "root-1", contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      items: [{ id: "call-item", stepId: "step-0", type: "tool_call", status: "started", revision: 0, content: { toolCallId: "call-1", toolName: "jobs.search", input: { location: "Dublin" } } }],
      events: [{ type: "tool_call.started", payload: { toolCallId: "call-1", toolName: "jobs.search", status: "started" } }],
    }), lease)

    expect(value.pendingToolCalls).toEqual([{
      call: { id: "call-1", name: "jobs.search", arguments: { location: "Dublin" } }, toolVersion: "1", stepId: "step-0", callItem: { id: "call-item", revision: 0 },
    }])
    expect(value.snapshot.toolObservations).toEqual([])
  })

  it("keeps the tenant setting inside a fenced transaction and restores a private lifecycle receipt", async () => {
    const fake = pool({
      turn: { input: { goal: "Find jobs" }, rootTaskId: "root-1", contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      items: [{ type: "tool_call", content: { toolCallId: "call-1", toolName: "jobs.search", input: {}, status: "completed" } }, { type: "tool_result", content: { toolCallId: "call-1", outputAvailable: true, errorCode: null } }],
      events: [{ type: "tool_call.completed", payload: { toolCallId: "call-1", output: { jobs: [{ id: "job-1" }] }, errorCode: null } }],
    })
    const value = await loadCanonicalTurnState(fake, lease)
    expect(value.snapshot.toolObservations[0]?.content).toMatchObject({ output: { jobs: [{ id: "job-1" }] } })
    expect(fake.client.query.mock.calls[0]?.[0]).toBe("BEGIN")
    expect(fake.client.query.mock.calls[1]?.[0]).toContain("set_config")
    const turnQuery = fake.client.query.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes('SELECT "id", "sessionId", "userId", "source"'))?.[0]
    expect(turnQuery).toContain('"leaseExpiresAt" > $6')
    expect(fake.client.query.mock.calls.at(-1)?.[0]).toBe("COMMIT")
  })

  it("uses the latest session snapshot and appends ordered role-tagged history after its cursor", async () => {
    const fake = pool({
      turn: { input: { goal: "Continue" }, rootTaskId: null, contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      inputs: [
        { id: "current-input", targetTurnId: "turn-1", content: [{ type: "text", text: "Continue" }], acceptedSequence: "7", delivery: "follow_up", status: "consumed", consumedByStepId: "step-current", consumedAt: new Date("2026-09-09T00:00:00.000Z"), cancelledAt: null },
        { id: "compacted-input", targetTurnId: "old-turn", content: [{ type: "text", text: "Already summarized" }], acceptedSequence: "3", delivery: "steer", status: "consumed", consumedByStepId: "step-old", consumedAt: new Date("2026-09-09T00:00:00.000Z"), cancelledAt: null },
        { id: "new-input", targetTurnId: "old-turn", content: [{ type: "text", text: "Use Dublin" }], acceptedSequence: "5", delivery: "steer", status: "consumed", consumedByStepId: "step-new", consumedAt: new Date("2026-09-09T00:00:00.000Z"), cancelledAt: null },
      ],
      items: [
        { id: "old-agent", turnId: "old-turn", type: "agent_message", status: "completed", content: { content: "Earlier reply" }, historyRole: "assistant", historySequence: "2" },
        { id: "new-agent", turnId: "old-turn", type: "agent_message", status: "completed", content: { text: "Current reply" }, historyRole: "assistant", historySequence: "6" },
      ],
      snapshots: [persistedSnapshotRow("snapshot-latest", {
        schemaVersion: "agent-harness.context.v1", ownerId: "user-1", sessionId: "session-1", throughSequence: "4", goal: "Continue",
        userConstraints: [], confirmedDecisions: [], completedWork: [], openWork: [], pendingApprovals: [], artifacts: [], facts: [], failedAttempts: [], references: [], consumedInputIds: [],
        context: { system: [], profile: [], steerHistory: [{ id: "snapshot-history", content: "Compacted history" }], toolObservations: [] },
        tokenAccounting: { profiles: [], totalInputTokens: 0, totalOutputTokens: 0, totalCostUsd: 0 },
      }, 2)],
    })
    const value = await loadCanonicalTurnState(fake, lease)
    expect(value.contextSnapshotPinned).toBe(false)
    expect(value.snapshot.steerHistory).toEqual([
      { id: "snapshot-history", content: "Compacted history" },
      { id: "history:user:new-input", content: { role: "user", text: "Use Dublin" } },
      { id: "history:assistant:new-agent", content: { role: "assistant", text: "Current reply" } },
    ])
  })

  it("excludes pending follow-ups and annotates only valid prior input lifecycle states", async () => {
    const fake = pool({
      turn: { input: { goal: "Continue with the first follow-up" }, rootTaskId: null, contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      inputs: [
        { id: "successor-root", targetTurnId: "turn-1", content: [{ type: "text", text: "Current successor goal" }], acceptedSequence: "1", delivery: "follow_up", status: "accepted", consumedByStepId: null, consumedAt: null, cancelledAt: null },
        { id: "pending-accepted", targetTurnId: "old-turn", content: [{ type: "text", text: "Later accepted request" }], acceptedSequence: "2", delivery: "follow_up", status: "accepted", consumedByStepId: null, consumedAt: null, cancelledAt: null },
        { id: "pending-queued", targetTurnId: "old-turn", content: [{ type: "text", text: "Later queued request" }], acceptedSequence: "3", delivery: "follow_up", status: "queued", consumedByStepId: null, consumedAt: null, cancelledAt: null },
        { id: "consumed-follow-up", targetTurnId: "old-turn", content: [{ type: "text", text: "Earlier consumed request" }], acceptedSequence: "4", delivery: "follow_up", status: "consumed", consumedByStepId: "step-consumed", consumedAt: new Date("2026-09-09T00:00:00.000Z"), cancelledAt: null },
        { id: "cancelled-follow-up", targetTurnId: "old-turn", content: [{ type: "text", text: "Cancelled request" }], acceptedSequence: "5", delivery: "follow_up", status: "cancelled", consumedByStepId: null, consumedAt: null, cancelledAt: new Date("2026-09-09T00:00:00.000Z") },
        { id: "rejected-follow-up", targetTurnId: "old-turn", content: [{ type: "text", text: "Rejected request" }], acceptedSequence: "6", delivery: "follow_up", status: "rejected", consumedByStepId: null, consumedAt: null, cancelledAt: null },
        { id: "pending-steer", targetTurnId: "old-turn", content: [{ type: "text", text: "Existing steering input" }], acceptedSequence: "7", delivery: "steer", status: "accepted", consumedByStepId: null, consumedAt: null, cancelledAt: null },
        { id: "malformed-consumed", targetTurnId: "old-turn", content: [{ type: "text", text: "Consumed without consumer" }], acceptedSequence: "8", delivery: "steer", status: "consumed", consumedByStepId: null, consumedAt: new Date("2026-09-09T00:00:00.000Z"), cancelledAt: null },
        { id: "malformed-pending-follow-up", targetTurnId: "old-turn", content: [{ type: "text", text: "Pending with lifecycle marker" }], acceptedSequence: "9", delivery: "follow_up", status: "accepted", consumedByStepId: null, consumedAt: new Date("2026-09-09T00:00:00.000Z"), cancelledAt: null },
        { id: "malformed-accepted-steer", targetTurnId: "old-turn", content: [{ type: "text", text: "Accepted with cancellation" }], acceptedSequence: "10", delivery: "steer", status: "accepted", consumedByStepId: null, consumedAt: null, cancelledAt: new Date("2026-09-09T00:00:00.000Z") },
        { id: "invalid-old-input", targetTurnId: "old-turn", content: [{ type: "text", text: "Must not be an unlabeled instruction" }], acceptedSequence: "8" },
      ],
    })

    const value = await loadCanonicalTurnState(fake, lease)

    expect(value.rootInputId).toBe("successor-root")
    expect(value.snapshot.goal).toEqual({ id: "turn-goal:turn-1", content: "Continue with the first follow-up" })
    expect(value.snapshot.steerHistory).toEqual([
      { id: "history:user:consumed-follow-up", content: { role: "user", text: "Earlier consumed request" } },
      { id: "history:user:cancelled-follow-up", content: { role: "user", text: "Cancelled request", priorInputDisposition: "cancelled" } },
      { id: "history:user:rejected-follow-up", content: { role: "user", text: "Rejected request", priorInputDisposition: "rejected" } },
      { id: "history:user:pending-steer", content: { role: "user", text: "Existing steering input", priorInputDisposition: "not_consumed" } },
    ])
    const priorInputQuery = fake.client.query.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes('AS "historyRole"'))?.[0]
    expect(priorInputQuery).toContain('SELECT "id", "targetTurnId", "content", "acceptedSequence", "delivery", "status", "consumedByStepId", "consumedAt", "cancelledAt",')
    expect(priorInputQuery).toContain('WHERE "sessionId" = $1 AND "userId" = $2 AND "targetTurnId" IS NOT NULL AND "targetTurnId" <> $3')
    expect(priorInputQuery).toContain(`AND NOT ("delivery" = 'follow_up' AND "status" IN ('accepted', 'queued')`)
    expect(priorInputQuery).toContain('AND "consumedByStepId" IS NULL AND "consumedAt" IS NULL AND "cancelledAt" IS NULL)')
    expect(priorInputQuery).toContain('ORDER BY "acceptedSequence" ASC')
  })

  it("keeps an explicitly pinned snapshot and reports its pin without changing cursor-tail restore", async () => {
    const pinnedContent = {
      schemaVersion: "agent-harness.context.v1", ownerId: "user-1", sessionId: "session-1", throughSequence: "4", goal: "Continue",
      userConstraints: [], confirmedDecisions: [], completedWork: [], openWork: [], pendingApprovals: [], artifacts: [], facts: [], failedAttempts: [], references: [], consumedInputIds: [],
      context: { system: [], profile: [], steerHistory: [{ id: "pinned-history", content: "Pinned summary" }], toolObservations: [] },
      tokenAccounting: { profiles: [], totalInputTokens: 0, totalOutputTokens: 0, totalCostUsd: 0 },
    }
    const latestContent = { ...pinnedContent, throughSequence: "8", context: { ...pinnedContent.context, steerHistory: [{ id: "latest-history", content: "Newer summary" }] } }
    const fake = pool({
      turn: { input: { goal: "Continue" }, rootTaskId: null, contextSnapshotId: "snapshot-pinned", modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      inputs: [
        { id: "before-cursor", targetTurnId: "old-turn", content: [{ type: "text", text: "Summarized already" }], acceptedSequence: "3", delivery: "steer", status: "consumed", consumedByStepId: "step-before", consumedAt: new Date("2026-09-09T00:00:00.000Z"), cancelledAt: null },
        { id: "after-cursor", targetTurnId: "old-turn", content: [{ type: "text", text: "Keep this" }], acceptedSequence: "5", delivery: "steer", status: "consumed", consumedByStepId: "step-after", consumedAt: new Date("2026-09-09T00:00:00.000Z"), cancelledAt: null },
      ],
      snapshots: [
        persistedSnapshotRow("snapshot-pinned", pinnedContent),
        persistedSnapshotRow("snapshot-latest", latestContent, 2),
      ],
    })

    const value = await loadCanonicalTurnState(fake, lease)
    expect(value.contextSnapshotPinned).toBe(true)
    expect(value.snapshot.steerHistory).toEqual([
      { id: "pinned-history", content: "Pinned summary" },
      { id: "history:user:after-cursor", content: { role: "user", text: "Keep this" } },
    ])
    const snapshotQuery = fake.client.query.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes('FROM "agent_context_snapshots"'))
    expect(snapshotQuery?.[0]).toContain('WHERE snapshot."id" = $1')
    expect(snapshotQuery?.[1]).toEqual(["snapshot-pinned", "session-1", "user-1"])
  })

  it("restores root rows while excluding child-private records and keeps legacy null rows", async () => {
    const fake = pool({
      turn: { input: { goal: "Continue" }, rootTaskId: "root-1", contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} },
      steps: [
        { taskId: "root-1", ordinal: 2, attempt: 1, inputThroughSequence: "4", consumedInputIds: [], inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0.01 },
        { taskId: "child-1", ordinal: 3, attempt: 1, inputThroughSequence: "9", consumedInputIds: [], inputTokens: 50, outputTokens: 50, estimatedCostUsd: 5 },
        { taskId: null, ordinal: 4, attempt: 1, inputThroughSequence: "5", consumedInputIds: [], inputTokens: 2, outputTokens: 2, estimatedCostUsd: 0.02 },
      ],
      items: [
        { id: "root-message", turnId: "old-turn", taskId: "root-1", type: "agent_message", status: "completed", content: { text: "root history" }, historyRole: "assistant", historySequence: "5" },
        { id: "child-message", turnId: "old-turn", taskId: "child-1", type: "agent_message", status: "completed", content: { text: "private child" }, historySequence: "6" },
      ],
    })
    const value = await loadCanonicalTurnState(fake, lease)
    expect(value.resume).toMatchObject({ nextOrdinal: 5, stepCount: 2, usage: { inputTokens: 3, outputTokens: 3 } })
    expect(value.snapshot.steerHistory).toEqual([{ id: "history:assistant:root-message", content: { role: "assistant", text: "root history" } }])
    expect(JSON.stringify(value.snapshot)).not.toContain("private child")
    const stepQuery = fake.client.query.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes('SELECT "id", "taskId", "ordinal"'))
    expect(stepQuery?.[0]).toContain('"taskId" IS NULL OR "taskId" = $3')
  })

  it("projects a consumed wait outcome into the next root context", async () => {
    const wait: { id: string; userId: string; sessionId: string; turnId: string; parentTaskId: string; stepId: string; targetTaskIds: string[]; mode: string; status: string; matchedTaskIds: string[]; result: Record<string, unknown>; suspendedAt: Date; consumedAt: Date | null } = { id: "wait-1", userId: "user-1", sessionId: "session-1", turnId: "turn-1", parentTaskId: "root-1", stepId: "step-1", targetTaskIds: ["child-1"], mode: "all", status: "ready", matchedTaskIds: ["child-1"], result: { request: { mode: "all" } }, suspendedAt: new Date("2026-09-09T00:00:00.000Z"), consumedAt: null }
    const client = { query: vi.fn(async (sql: string, values?: readonly unknown[]) => {
      if (sql.includes('SELECT active_turn."createdAt"')) return { rows: [{ createdAt: new Date("2026-10-07T00:00:00.000Z") }], rowCount: 1 }
      if (sql.includes('SELECT prior."id"')) return { rows: [], rowCount: 0 }
      if (sql.includes('AS "leaseLive"') && sql.includes('FROM "agent_turns"')) return { rows: [{ id: "turn-1", leaseLive: true }], rowCount: 1 }
      if (sql.includes('"input"') && sql.includes('FROM "agent_turns"')) return { rows: [{ id: "turn-1", sessionId: "session-1", userId: "user-1", status: "in_progress", leaseOwnerId: lease.ownerId, leaseVersion: lease.leaseVersion, leaseExpiresAt: lease.leaseExpiresAt, input: { goal: "Continue" }, rootTaskId: "root-1", contextSnapshotId: null, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} }], rowCount: 1 }
      if (sql.includes('FROM "agent_wait_conditions"')) return { rows: [wait], rowCount: 1 }
      if (sql.includes('FROM "sub_agent_tasks"') && sql.includes("ANY($1::text[])")) return { rows: [{ id: "child-1", rootTaskId: "root-1", turnId: "turn-1", sessionId: "session-1", userId: "user-1", role: "worker", status: "completed", result: { summary: "done" }, failureReason: null }], rowCount: 1 }
      if (sql.includes('FROM "sub_agent_tasks"')) return { rows: [{ id: "root-1", rootTaskId: "root-1", turnId: "turn-1", sessionId: "session-1", userId: "user-1" }], rowCount: 1 }
      if (sql.includes('FROM "agent_steps"') && sql.includes('SELECT "ordinal"')) return { rows: [], rowCount: 0 }
      if (sql.includes('FROM "agent_steps"')) return { rows: [{ id: "step-1", taskId: "root-1", attempt: 1, status: "waiting_for_tool" }], rowCount: 1 }
      if (sql.includes('UPDATE "agent_wait_conditions"')) { wait.consumedAt = new Date(String(values?.[1])); wait.result = { ...wait.result, outcome: { waitId: "wait-1" } }; return { rows: [{ id: "wait-1" }], rowCount: 1 } }
      if (sql.includes('MAX("ordinal")')) return { rows: [{ maxOrdinal: -1 }], rowCount: 1 }
      if (sql.includes('FROM "agent_items"') || sql.includes('FROM "agent_events"') || sql.includes('FROM "agent_inputs"') || sql.includes('FROM "agent_context_snapshots"')) return { rows: [], rowCount: 0 }
      return { rows: [], rowCount: 1 }
    }), release: vi.fn() }
    const value = await loadCanonicalTurnState({ connect: vi.fn(async () => client) } as never, lease, new Date("2026-09-09T12:00:00.000Z"), { consumeWaitOutcomes: true })
    expect(value.snapshot.toolObservations).toEqual([expect.objectContaining({ id: "wait-result:wait-1", content: expect.objectContaining({ toolCallId: "wait:wait-1", input: { taskIds: ["child-1"], mode: "all" } }) })])
    expect(wait.consumedAt).not.toBeNull()
  })
})
