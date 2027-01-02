import { beforeEach, describe, expect, it, vi } from "vitest"
import type pg from "pg"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import type { RootBudgetWaitConsumerLease } from "../subagents/root-budget-wait-consumer.js"

const mocks = vi.hoisted(() => ({ consume: vi.fn(), resume: vi.fn(), started: vi.fn(), progress: vi.fn() }))
vi.mock("../subagents/root-budget-wait-consumer.js", () => ({ consumeRootBudgetWaitOutcomes: mocks.consume }))
vi.mock("./root-budget-wait-event-fence.js", () => ({ readRootBudgetWaitResumeEventId: mocks.resume,
  readRootBudgetWaitStepStartedCause: mocks.started, readRootBudgetWakeCandidateProgress: mocks.progress }))

import { rootBudgetWaitCandidateStepId } from "../subagents/root-budget-wait-protocol.js"
import { replayRequiredRootBudgetWakeCandidate } from "./root-budget-wait-candidate-replay.js"

const owner: TurnExecutionOwnerFence = { kind: "turn", userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1",
  rootTaskId: "root-1", ownerId: "worker-1", leaseVersion: 4, leaseExpiresAt: new Date("2026-12-07T10:05:00Z") }
const waitId = "wait-1", candidateId = rootBudgetWaitCandidateStepId(waitId)!
const turn = { id: owner.turnId, userId: owner.userId, sessionId: owner.sessionId, rootTaskId: owner.rootTaskId,
  status: "in_progress", leaseOwnerId: owner.ownerId, leaseVersion: owner.leaseVersion,
  leaseStartedAt: new Date("2026-12-07T10:00:00Z"), leaseExpiresAt: owner.leaseExpiresAt }
const lease: RootBudgetWaitConsumerLease = { transaction: {} as never,
  lease: { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, ownerId: owner.ownerId,
    leaseVersion: owner.leaseVersion, leaseStartedAt: turn.leaseStartedAt, leaseExpiresAt: turn.leaseExpiresAt }, turn,
  now: new Date("2026-12-07T10:03:00Z") }
const reservations = { rootContinuationPhase: "wake_candidate", rootContinuationWaitId: waitId, rootContinuationStepId: candidateId } as const
const outcome = { kind: "bound_replay", waitId, stepId: candidateId, outcomeDigest: "a".repeat(64), contextDigest: "b".repeat(64), projection: {} }
const started = { eventId: "candidate-start-event", causationId: "resume-event" }

function client(): pg.PoolClient {
  return { async query<T>(sql: string) {
    if (!sql.includes('FROM "agent_steps"')) throw new Error("unexpected candidate SQL")
    return { rows: [{ id: candidateId, taskId: owner.rootTaskId, ordinal: 4, attempt: 1 }] as T[], rowCount: 1 }
  } } as unknown as pg.PoolClient
}

describe("Root budget consumed candidate replay classification", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.consume.mockResolvedValue([outcome])
    mocks.resume.mockResolvedValue("resume-event")
    mocks.started.mockResolvedValue(started)
    mocks.progress.mockResolvedValue("not_started")
  })

  it("does not consume or inspect a history with no active wake candidate", async () => {
    await expect(replayRequiredRootBudgetWakeCandidate(client(), owner, lease, { ...reservations, rootContinuationPhase: "none" }))
      .resolves.toBeNull()
    expect(mocks.consume).not.toHaveBeenCalled()
  })

  it("replays the exact bound candidate only when model.started is absent", async () => {
    await expect(replayRequiredRootBudgetWakeCandidate(client(), owner, lease, reservations))
      .resolves.toEqual({ kind: "candidate_replay_required", waitId })
    expect(mocks.consume).toHaveBeenCalledWith(expect.objectContaining({ stepId: candidateId, transaction: lease.transaction }))
    expect(mocks.progress).toHaveBeenCalledWith(expect.anything(), owner, { waitId, stepStarted: started })
  })

  it("allows the following Step only after the consumer proves exact completed receipts", async () => {
    mocks.progress.mockResolvedValue("completed")
    await expect(replayRequiredRootBudgetWakeCandidate(client(), owner, lease, reservations)).resolves.toBeNull()
    expect(mocks.resume).toHaveBeenCalledWith(expect.anything(), owner, waitId)
  })

  it("fails closed when model.started has no durable completed result", async () => {
    mocks.progress.mockRejectedValue(new Error("root_budget_wait_candidate_unknown_result"))
    await expect(replayRequiredRootBudgetWakeCandidate(client(), owner, lease, reservations))
      .rejects.toThrow("root_budget_wait_candidate_unknown_result")
  })

  it("rejects malformed, missing or mismatched immutable bindings before replay", async () => {
    mocks.consume.mockResolvedValue([{ ...outcome, contextDigest: undefined }])
    await expect(replayRequiredRootBudgetWakeCandidate(client(), owner, lease, reservations))
      .rejects.toThrow("root_budget_wait_candidate_binding_invalid")
    mocks.consume.mockResolvedValue([{ ...outcome, waitId: "foreign-wait" }])
    await expect(replayRequiredRootBudgetWakeCandidate(client(), owner, lease, reservations))
      .rejects.toThrow("root_budget_wait_candidate_binding_invalid")
  })
})
