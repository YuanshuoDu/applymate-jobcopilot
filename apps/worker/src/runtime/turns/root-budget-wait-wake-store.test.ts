import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  lockOwner: vi.fn(), lockWait: vi.fn(), validateAnchor: vi.fn(), assertLatest: vi.fn(),
  withTransaction: vi.fn(), bindLease: vi.fn(), consume: vi.fn(), enforceWake: vi.fn(), readReservations: vi.fn(),
}))

vi.mock("../subagents/root-budget-wait-db.js", () => ({
  lockRootBudgetWaitScope: mocks.lockWait, validateRootBudgetWaitAnchor: mocks.validateAnchor, assertLatestRootBudgetWait: mocks.assertLatest,
}))
vi.mock("../subagents/root-budget-wait-consumer.js", () => ({
  withRootBudgetWaitConsumerTransaction: mocks.withTransaction, bindRootBudgetWaitConsumerLease: mocks.bindLease, consumeRootBudgetWaitOutcomes: mocks.consume,
}))
vi.mock("./turn-engine-root-budget.js", () => ({ enforceRootReservedStepAndUsageBudgets: mocks.enforceWake }))
vi.mock("./turn-engine-root-step-reservations.js", () => ({ readRootStepReservations: mocks.readReservations }))
vi.mock("./root-budget-wait-step-store.js", () => ({ lockRootBudgetWaitTurnScope: mocks.lockOwner }))
vi.mock("./root-budget-wait-event-fence.js", () => ({ readRootBudgetWaitResumeEventId: vi.fn(async () => "resume-event"),
  readRootBudgetWaitStepStartedCause: vi.fn(async () => null) }))

import { rootBudgetWaitCandidateStepId } from "../subagents/root-budget-wait-protocol.js"
import { sameRootBudgetWaitJsonSnapshot, startRootBudgetWakeCandidate } from "./root-budget-wait-wake-store.js"

const owner = {
  kind: "turn" as const, userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1", rootTaskId: "root-1",
  ownerId: "worker-1", leaseVersion: 3, leaseExpiresAt: new Date("2026-12-07T10:05:00.000Z"),
}
const wait = { id: "wait-1", userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId,
  stepId: "wait-step", protocolVersion: 1, status: "ready", suspendedAt: new Date("2026-12-07T10:01:00Z"),
  resolvedAt: new Date("2026-12-07T10:02:00Z"), consumedAt: null }
const turn = { id: owner.turnId, userId: owner.userId, sessionId: owner.sessionId, rootTaskId: owner.rootTaskId, status: "in_progress",
  leaseOwnerId: owner.ownerId, leaseVersion: owner.leaseVersion, leaseStartedAt: new Date("2026-12-07T10:00:00Z"), leaseExpiresAt: owner.leaseExpiresAt }
const profile = { provider: "fixture", model: "fixture-model" }
const projection = { id: `root-budget-wait:${wait.id}`, kind: "root_budget_wait_outcome", outcome: {} }

function fixture() {
  const calls: { sql: string; values: readonly unknown[] }[] = [], operations: string[] = []
  let saved: Record<string, unknown> | undefined
  const client = { operations, async query<T>(sql: string, values: readonly unknown[] = []) {
    calls.push({ sql, values })
    if (sql.includes('FROM "agent_steps"') && values[0] === wait.stepId) return { rows: [{ id: wait.stepId, taskId: owner.rootTaskId,
      ordinal: 3, attempt: 1, status: "waiting_for_dependency" }] as T[], rowCount: 1 }
    if (sql.includes('FROM "agent_steps"') && values[0] === rootBudgetWaitCandidateStepId(wait.id)) return { rows: saved ? [saved as T] : [], rowCount: saved ? 1 : 0 }
    if (sql.includes('SELECT COALESCE(MAX("ordinal")')) return { rows: [{ ordinal: 4 }] as T[], rowCount: 1 }
    if (sql.includes('INSERT INTO "agent_steps"')) {
      operations.push("candidate-insert")
      saved = { id: values[0], taskId: values[3], ordinal: values[4], attempt: 1, status: "queued",
        inputThroughSequence: values[5], consumedInputIds: [], modelProfileSnapshot: profile }
      return { rows: [saved as T], rowCount: 1 }
    }
    throw new Error(`unexpected SQL: ${sql}`)
  } }
  return { calls, operations, client, getSaved: () => saved, setSaved: (row: Record<string, unknown>) => { saved = row } }
}

describe("root budget wake candidate store", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.lockOwner.mockResolvedValue({ turn, now: new Date("2026-12-07T10:03:00Z") })
    mocks.lockWait.mockResolvedValue({ wait, turn, session: {}, root: {} })
    mocks.validateAnchor.mockResolvedValue(true)
    mocks.assertLatest.mockResolvedValue(undefined)
    mocks.enforceWake.mockResolvedValue(0)
    mocks.readReservations.mockResolvedValue({ rootRemaining: 7 })
    mocks.bindLease.mockImplementation(async ({ transaction }: { transaction: unknown }) => ({ transaction, lease: { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, ownerId: owner.ownerId, leaseVersion: owner.leaseVersion, leaseStartedAt: turn.leaseStartedAt, leaseExpiresAt: turn.leaseExpiresAt }, turn, now: new Date("2026-12-07T10:03:00Z") }))
    mocks.consume.mockImplementation(async ({ stepId }: { stepId: string }) => [{ kind: "unbound_candidate", waitId: wait.id, stepId,
      outcomeDigest: "a".repeat(64), projection }])
  })

  it("creates the deterministic queued candidate once and spends the exact wake reservation", async () => {
    const db = fixture()
    mocks.withTransaction.mockImplementation(async ({ work }: { work: (context: unknown) => Promise<unknown> }) =>
      work({ transaction: {}, client: db.client }))

    const result = await startRootBudgetWakeCandidate({ connect: vi.fn() } as never, { owner, waitId: wait.id,
      inputThroughSequence: 6n, modelProfileSnapshot: profile })

    expect(result).toMatchObject({ kind: "candidate", binding: "unbound", waitId: wait.id, outcomeDigest: "a".repeat(64), remainingTurnSteps: 7, resumeEventId: "resume-event", stepStartedCausationId: "resume-event",
      step: { id: rootBudgetWaitCandidateStepId(wait.id), ordinal: 4 } })
    expect(db.calls.find(call => call.sql.includes('INSERT INTO "agent_steps"'))?.values).toEqual([
      rootBudgetWaitCandidateStepId(wait.id), owner.sessionId, owner.turnId, owner.rootTaskId, 4, "6", JSON.stringify(profile),
    ])
    expect(mocks.enforceWake).toHaveBeenCalledWith(db.client, owner, { kind: "wake", waitId: wait.id })
    expect(mocks.readReservations).toHaveBeenCalledWith(db.client, owner)
    expect(mocks.consume).toHaveBeenCalledWith(expect.objectContaining({ stepId: rootBudgetWaitCandidateStepId(wait.id),
      turn, now: new Date("2026-12-07T10:03:00Z") }))
    expect(db.operations).toEqual(["candidate-insert"])
  })

  it("reuses the same physical candidate after its context checkpoint changes", async () => {
    const db = fixture(), id = rootBudgetWaitCandidateStepId(wait.id)!
    db.setSaved({ id, taskId: owner.rootTaskId, ordinal: 4, attempt: 1, status: "queued", inputThroughSequence: "9",
      consumedInputIds: ["input-1"], modelProfileSnapshot: profile })
    mocks.withTransaction.mockImplementation(async ({ work }: { work: (context: unknown) => Promise<unknown> }) =>
      work({ transaction: {}, client: db.client }))

    const result = await startRootBudgetWakeCandidate({ connect: vi.fn() } as never, { owner, waitId: wait.id,
      inputThroughSequence: 6n, modelProfileSnapshot: profile })

    expect(result.step).toEqual({ id, ordinal: 4 })
    expect(db.calls.some(call => call.sql.includes('INSERT INTO "agent_steps"'))).toBe(false)
    expect(mocks.enforceWake).not.toHaveBeenCalled()
  })

  it("rejects a stale owner before candidate writes or outcome reads", async () => {
    const db = fixture()
    mocks.withTransaction.mockImplementation(async ({ work }: { work: (context: unknown) => Promise<unknown> }) =>
      work({ transaction: {}, client: db.client }))
    mocks.lockOwner.mockRejectedValue(new Error("root_budget_wait_turn_fenced"))

    await expect(startRootBudgetWakeCandidate({ connect: vi.fn() } as never, { owner, waitId: wait.id,
      inputThroughSequence: 6n, modelProfileSnapshot: profile })).rejects.toThrow("root_budget_wait_turn_fenced")
    expect(db.calls.some(call => call.sql.includes('INSERT INTO "agent_steps"'))).toBe(false)
    expect(mocks.consume).not.toHaveBeenCalled()
  })
})

describe("Root budget Wait snapshot equality", () => {
  it("ignores PostgreSQL JSONB object-key order recursively", () => {
    const snapshot = {
      costClass: "low",
      model: "fixture-model",
      nested: { alpha: "first", z: "last" },
      provider: "fixture",
      tools: ["jobs.search", "result"],
    }
    const jsonbOrder = {
      model: "fixture-model",
      nested: { z: "last", alpha: "first" },
      provider: "fixture",
      costClass: "low",
      tools: ["jobs.search", "result"],
    }

    expect(sameRootBudgetWaitJsonSnapshot(snapshot, jsonbOrder)).toBe(true)
  })

  it("keeps value, type, and array order exact", () => {
    expect(sameRootBudgetWaitJsonSnapshot({ value: 1 }, { value: 2 })).toBe(false)
    expect(sameRootBudgetWaitJsonSnapshot({ value: 1 }, { value: "1" })).toBe(false)
    expect(sameRootBudgetWaitJsonSnapshot({ values: [1, 2] }, { values: [2, 1] })).toBe(false)
  })
})
