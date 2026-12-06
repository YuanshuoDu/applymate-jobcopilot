import { describe, expect, it, vi } from "vitest"
import { createHash } from "node:crypto"
import type { PoolClient } from "pg"
import type { ApprovedFillSettledTerminalProof } from "./approved-fill-settled-terminal-proof.js"
import type { ActiveReviewedFillReclaimRecord } from "./active-reviewed-fill-reclaim-receipt.js"
import { readActiveReviewedFillInterruptedStepProof } from "./active-reviewed-fill-interrupted-step-proof.js"
import { ACTIVE_REVIEWED_FILL_STEP_ORIGIN_SCHEMA, ACTIVE_REVIEWED_FILL_STEP_ORIGIN_TOPIC } from "./active-reviewed-fill-step-origin.js"
import type { TurnLease } from "./lease.js"

const lease: TurnLease = { turnId: "turn-1", sessionId: "session-1", userId: "user-1", ownerId: "owner-1", leaseVersion: 4,
  leaseStartedAt: new Date("2030-01-01T00:00:00.000Z"), leaseExpiresAt: new Date("2030-01-01T00:01:00.000Z") }
const stepId = "step-1"
const receipt = { userId: lease.userId, sessionId: lease.sessionId, fillTurnId: lease.turnId, rootTaskId: "root-1", applicationTaskId: "app-1",
  jobId: "job-1", workerTaskId: "worker-task-1", approvalId: "approval-1", constraintHash: "a".repeat(64), consumedAt: "2030-01-01T00:00:10.000Z",
  reservationId: "reservation-1", artifactHash: "b".repeat(64), executionId: "execution-1", startEventId: "start-1", rootAttemptCount: 1,
  rootLeaseOwnerId: lease.ownerId, rootLeaseExpiresAt: lease.leaseExpiresAt.toISOString(), turnOwnerId: lease.ownerId,
  turnLeaseVersion: lease.leaseVersion, turnLeaseStartedAt: lease.leaseStartedAt.toISOString(), generationLeaseExpiresAt: lease.leaseExpiresAt.toISOString(),
  turnRevision: 7, effectiveLeaseExpiresAt: lease.leaseExpiresAt.toISOString(), effectiveRootLeaseExpiresAt: lease.leaseExpiresAt.toISOString(), queuedRevision: 8,
} as const
const reclaim = { outboxId: "reclaim-1", idempotencyKey: "reclaim-key", receipt } as unknown as ActiveReviewedFillReclaimRecord
const settled = { schemaVersion: "agent-harness.v2.approved-fill-settled-terminal-proof.v1" as const, ...receipt,
  turnOwnerId: lease.ownerId, turnLeaseVersion: lease.leaseVersion, turnLeaseStartedAt: lease.leaseStartedAt.toISOString(),
  turnLeaseExpiresAt: lease.leaseExpiresAt.toISOString(), fillerTaskId: "filler-1", fillerAttemptCount: 1, sourceTurnId: "source-1",
  sourceGraphRevision: 1, sourceRootTaskId: "source-root-1", writerTaskId: "writer-1", reviewerTaskId: "reviewer-1", reviewerToolCallId: "review-1",
  reviewHash: "review", reviewedArtifactId: "artifact-1", reviewedArtifactVersion: 1, reviewedContentHash: "content", sourceDigest: "source",
  approvalRevision: 1, approvalScopeHash: receipt.constraintHash, approvalConsumedAt: receipt.consumedAt, materialHash: "material", answersHash: "answers",
  outboxId: "submit-outbox-1", submissionAttemptId: receipt.reservationId, outboxPublishedAt: "2030-01-01T00:00:20.000Z", queuedEventId: "queued-1",
  startedEventId: receipt.startEventId,
  settledEventId: "settled-1", terminalEventId: "terminal-1", terminalState: "completed" as const, attemptsMade: 1, attempts: 1, submittedResponsePresent: true as const,
} as unknown as ApprovedFillSettledTerminalProof

const stepOriginKey = `active-reviewed-fill-step-origin:v1:${createHash("sha256").update(`${lease.turnId}\0${stepId}`).digest("hex")}`
const stepOriginId = `agent-reviewed-fill-step-origin-${createHash("sha256").update(stepOriginKey).digest("hex")}`
const origin = { schemaVersion: ACTIVE_REVIEWED_FILL_STEP_ORIGIN_SCHEMA, userId: lease.userId, sessionId: lease.sessionId,
  turnId: lease.turnId, rootTaskId: receipt.rootTaskId, turnOwnerId: lease.ownerId, turnLeaseVersion: lease.leaseVersion,
  turnLeaseStartedAt: lease.leaseStartedAt.toISOString(), turnLeaseExpiresAt: lease.leaseExpiresAt.toISOString(), turnRevision: receipt.turnRevision,
  rootAttemptCount: receipt.rootAttemptCount, rootLeaseOwnerId: lease.ownerId, rootLeaseExpiresAt: lease.leaseExpiresAt.toISOString(),
  stepId, stepOrdinal: 1, stepAttempt: 1, inputThroughSequence: "4", recordedAt: "2030-01-01T00:00:05.000Z" }
const originOutbox = { id: stepOriginId, topic: ACTIVE_REVIEWED_FILL_STEP_ORIGIN_TOPIC, aggregateId: lease.sessionId,
  idempotencyKey: stepOriginKey, payload: origin, publishedAt: null, attemptCount: 0, lastError: null }
const turnStarted = { id: "turn-started", sessionId: lease.sessionId, turnId: lease.turnId, taskId: receipt.rootTaskId, itemId: null,
  sequence: "10", type: "turn.started", actor: "orchestrator", correlationId: lease.turnId, causationId: null,
  idempotencyKey: `turn:${lease.turnId}:event:turn-started`, payload: { taskId: receipt.rootTaskId, rootTaskId: receipt.rootTaskId } }
const stepStarted = { id: "step-started", sessionId: lease.sessionId, turnId: lease.turnId, taskId: receipt.rootTaskId, itemId: null,
  sequence: "11", type: "step.started", actor: "orchestrator", correlationId: stepId, causationId: turnStarted.id,
  idempotencyKey: `turn:${lease.turnId}:event:step-started:${stepId}`, payload: { stepId, ordinal: 1, taskId: receipt.rootTaskId } }
const modelStarted = { id: "model-started", sessionId: lease.sessionId, turnId: lease.turnId, taskId: receipt.rootTaskId, itemId: null,
  sequence: "12", type: "model.started", actor: "orchestrator", correlationId: stepId, causationId: stepStarted.id,
  idempotencyKey: `turn:${lease.turnId}:event:model-started:${stepId}`, payload: { taskId: receipt.rootTaskId, provider: "fixture", model: "test" } }

type TimelineFailure = "step_start" | "event_window" | "turn_start" | "agenda" | "model_start"
function timelineClient(failure: TimelineFailure) {
  const scope = { sessionId: lease.sessionId, userId: lease.userId, sessionStatus: "running", turnId: lease.turnId,
    rootTaskId: receipt.rootTaskId, source: "user", executionMode: "canonical_task_graph", turnStatus: "in_progress",
    leaseOwnerId: lease.ownerId, leaseVersion: lease.leaseVersion, leaseStartedAt: lease.leaseStartedAt, leaseExpiresAt: lease.leaseExpiresAt,
    revision: receipt.queuedRevision + 1, completedAt: null, error: null, finalResponse: null, rootStatus: "running",
    attemptCount: receipt.rootAttemptCount, rootLeaseOwner: lease.ownerId, rootLeaseExpiresAt: lease.leaseExpiresAt,
    absoluteDeadlineAt: null, interruptRequestedAt: null, failureReason: null, rootCompletedAt: null, closedAt: null, nextAttemptAt: null,
    turnInputTokens: 0, turnOutputTokens: 0, turnEstimatedCostUsd: "0", checkedAt: new Date("2030-01-01T00:00:06.000Z") }
  const step = { id: stepId, sessionId: lease.sessionId, turnId: lease.turnId, taskId: receipt.rootTaskId, ordinal: 1, attempt: 1,
    status: "streaming", inputThroughSequence: "4", consumedInputIds: [], inputTokens: 0, outputTokens: 0, estimatedCostUsd: "0",
    finishReason: null, errorCode: null, startedAt: new Date("2030-01-01T00:00:01.000Z"), completedAt: null }
  const badAgenda = { ...modelStarted, id: "agenda", sequence: "12", type: "unexpected", causationId: stepStarted.id }
  const timeline = failure === "event_window" ? [stepStarted]
    : failure === "agenda" ? [stepStarted, badAgenda, { ...modelStarted, sequence: "13", causationId: badAgenda.id }]
      : [stepStarted, failure === "model_start" ? { ...modelStarted, payload: { taskId: receipt.rootTaskId } } : modelStarted]
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    if (sql.includes('FROM "agent_sessions" session')) return { rows: [scope], rowCount: 1 }
    if (sql.includes('FROM "agent_steps"')) return { rows: [step], rowCount: 1 }
    if (sql.startsWith('SELECT "id","topic","aggregateId","idempotencyKey","payload"')) return { rows: [originOutbox], rowCount: 1 }
    if (sql.includes('FROM "agent_inputs"')) return { rows: [], rowCount: 0 }
    if (sql.includes('COUNT(*) FILTER')) return { rows: [{ toolCallCount: 0, openCount: 0 }], rowCount: 1 }
    if (sql.includes('FROM "agent_items"') || sql.includes('FROM "agent_wait_conditions"')) return { rows: [], rowCount: 0 }
    if (sql.includes('FROM "agent_events"') && sql.includes('"idempotencyKey"=$3')) {
      const key = values?.[2]
      if (key === stepStarted.idempotencyKey) return { rows: failure === "step_start" ? [] : [stepStarted], rowCount: failure === "step_start" ? 0 : 1 }
      return { rows: failure === "turn_start" ? [] : [turnStarted], rowCount: failure === "turn_start" ? 0 : 1 }
    }
    if (sql.includes('FROM "agent_events"') && sql.includes('"sequence">=$3::bigint')) return { rows: timeline, rowCount: timeline.length }
    throw new Error("unexpected proof query")
  })
  return { client: { query } as unknown as PoolClient, query }
}

describe("active reviewed Fill interrupted Step proof", () => {
  it("fails closed before reading the database when the settled approval identity drifts", async () => {
    const client = { query: vi.fn() } as unknown as PoolClient
    const stages: string[] = []
    await expect(readActiveReviewedFillInterruptedStepProof(client, { lease, reclaim, settled: { ...settled, approvalId: "foreign" } },
      stage => stages.push(stage))).resolves.toBeNull()
    expect(stages).toEqual(["identity"])
    expect(client.query).not.toHaveBeenCalled()
  })

  it("fails closed when the exact leased Turn/Root is no longer live", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 })
    const client = { query } as unknown as PoolClient
    const stages: string[] = []
    await expect(readActiveReviewedFillInterruptedStepProof(client, { lease, reclaim, settled }, stage => stages.push(stage))).resolves.toBeNull()
    expect(stages).toEqual(["owner_scope"])
    expect(query).toHaveBeenCalledOnce()
  })

  it("keeps proof diagnostics fixed and non-authoritative", async () => {
    const client = { query: vi.fn() } as unknown as PoolClient
    const observe = vi.fn(() => { throw new Error("must not escape") })
    await expect(readActiveReviewedFillInterruptedStepProof(client, { lease, reclaim, settled: { ...settled, approvalId: "foreign" } }, observe))
      .resolves.toBeNull()
    expect(observe).toHaveBeenCalledExactlyOnceWith("identity")
    expect(client.query).not.toHaveBeenCalled()
  })

  it.each([
    ["step_start", "model_step_started"], ["event_window", "model_event_window"], ["turn_start", "model_turn_started"],
    ["agenda", "model_agenda"], ["model_start", "model_started"],
  ] as const)("reports a fixed substage when the %s evidence is invalid", async (failure, expected) => {
    const fake = timelineClient(failure), stages: string[] = []
    await expect(readActiveReviewedFillInterruptedStepProof(fake.client, { lease, reclaim, settled }, stage => stages.push(stage))).resolves.toBeNull()
    expect(stages).toEqual([expected])
    expect(fake.query).toHaveBeenCalled()
  })
})
