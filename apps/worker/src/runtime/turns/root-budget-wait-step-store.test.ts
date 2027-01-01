import { beforeEach, describe, expect, it, vi } from "vitest"
import type { RootBudgetWaitTaskRow } from "../subagents/root-budget-wait-consumer-tree.js"
import { rootChildPendingBudgetWaitHandoff } from "../subagents/root-budget-wait-protocol.js"
import { RootBudgetWaitOrdinalRefreshRequiredError } from "./root-budget-wait-ordinal-refresh.js"

const mocks = vi.hoisted(() => ({
  assertWork: vi.fn(async () => undefined),
  expireChild: vi.fn(),
  readTree: vi.fn(),
  handoffStep: vi.fn(), handoffEvents: vi.fn(),
  validateAnchor: vi.fn(async () => true),
  enforceBudget: vi.fn(async () => 2),
  enforceReservedBudget: vi.fn(async () => 1),
  readReservations: vi.fn(),
  appendEvents: vi.fn(async (...args: unknown[]) => { args[2] && (args[2] as { operations?: string[] }).operations?.push("step.started"); return [{ id: "started-event" }] }),
  assertCause: vi.fn(), readStartedCause: vi.fn(), candidateReplay: vi.fn(),
}))

vi.mock("../session-gate.js", () => ({ assertSessionWorkAdmission: mocks.assertWork }))
vi.mock("../subagents/pg-store-task-graph-deadline-terminal.js", () => ({ expireTaskGraphChild: mocks.expireChild }))
vi.mock("../subagents/root-budget-wait-consumer-tree.js", () => ({ readAndLockRootBudgetWaitTree: mocks.readTree }))
vi.mock("../subagents/root-budget-wait-db.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../subagents/root-budget-wait-db.js")>()), validateRootBudgetWaitAnchor: mocks.validateAnchor,
}))
vi.mock("./turn-engine-root-budget.js", () => ({ enforceRootStepAndUsageBudgets: mocks.enforceBudget,
  enforceRootReservedStepAndUsageBudgets: mocks.enforceReservedBudget }))
vi.mock("./turn-engine-root-step-reservations.js", () => ({
  rootChildSharedStepBudgetEnabled: () => true, readRootStepReservations: mocks.readReservations,
}))
vi.mock("./turn-engine-event-batch.js", () => ({ appendTurnEngineEventBatch: mocks.appendEvents }))
vi.mock("../subagents/root-budget-wait-consumer.js", () => ({
    withRootBudgetWaitConsumerTransaction: async ({ pool, work }: { pool: { connect: () => Promise<{ query: (sql: string) => Promise<unknown>; release: () => void }> };
      work: (context: { transaction: object; client: never }) => Promise<unknown> }) => {
      const client = await pool.connect()
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED")
      try { const result = await work({ transaction: {}, client: client as never }); await client.query("COMMIT"); return result }
      catch (error) { await client.query("ROLLBACK"); throw error }
      finally { client.release() }
    },
    bindRootBudgetWaitConsumerLease: async ({ transaction }: { transaction: object }) => ({ transaction,
      lease: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", ownerId: "worker-1", leaseVersion: 3,
        leaseStartedAt: new Date("2026-12-07T09:55:00Z"), leaseExpiresAt: owner.leaseExpiresAt },
      turn: { id: owner.turnId, status: "in_progress" }, now }),
  }))
vi.mock("./root-budget-wait-event-fence.js", () => ({ assertRootBudgetWaitCause: mocks.assertCause,
  readRootBudgetWaitStepStartedCause: mocks.readStartedCause }))
vi.mock("./root-budget-wait-candidate-replay.js", () => ({ replayRequiredRootBudgetWakeCandidate: mocks.candidateReplay }))

import { startRootStepOrWait } from "./root-budget-wait-step-store.js"

const now = new Date("2026-12-07T10:00:00.000Z")
const owner = {
  kind: "turn" as const, userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1", rootTaskId: "root-1",
  ownerId: "worker-1", leaseVersion: 3, leaseExpiresAt: new Date("2026-12-07T10:05:00.000Z"),
}
const anchor = { kind: "task_graph" as const, receiptEventId: "receipt-1", stepId: "anchor-step", stepOrdinal: 1, revision: 1 }

type QueryCall = { sql: string; values: readonly unknown[] }
type OrdinalEvidence = Readonly<{ priorRootRows?: readonly Record<string, unknown>[]; childGapRows?: readonly Record<string, unknown>[] }>
function fixture(tree: readonly RootBudgetWaitTaskRow[], existingWait?: Record<string, unknown>, maxOrdinal = 4,
  ordinalEvidence: OrdinalEvidence = {}) {
  const calls: QueryCall[] = [], operations: string[] = []
  const client = {
    operations,
    async query<T>(sql: string, values: readonly unknown[] = []) {
      calls.push({ sql, values })
      const rows = sql.includes("FROM \"agent_sessions\" WHERE") ? [{ id: owner.sessionId, status: "active" }]
        : sql.includes("FROM \"agent_turns\" WHERE") ? [{ id: owner.turnId, leaseStartedAt: new Date("2026-12-07T09:55:00Z"), leaseExpiresAt: owner.leaseExpiresAt }]
        : sql.includes("FROM \"sub_agent_tasks\" WHERE") ? [{ id: owner.rootTaskId }]
        : sql.includes("SELECT clock_timestamp()") ? [{ now }]
        : sql.includes('FROM "agent_root_budget_waits" AS wait') ? existingWait ? [existingWait] : []
        : sql.includes('AS "sessionUserId"') ? ordinalEvidence.priorRootRows ?? []
        : sql.includes('AS "stepCount"') ? ordinalEvidence.childGapRows ?? []
        : sql.includes('WITH latest AS') && sql.includes('FROM "agent_steps"') ? mocks.handoffStep().map((row: Record<string, unknown>) =>
          ({ sessionId: owner.sessionId, turnId: owner.turnId, ordinal: 3, ...row }))
        : sql.includes('FROM "agent_events" WHERE') ? mocks.handoffEvents().map((row: Record<string, unknown>, index: number) =>
          ({ id: `event-${index}`, sessionId: owner.sessionId, turnId: owner.turnId, ...row }))
        : sql.includes('FROM "agent_steps" WHERE "id" = $1') ? []
        : sql.includes('SELECT COALESCE(MAX("ordinal")') ? [{ ordinal: maxOrdinal }]
        : sql.includes('SELECT "id", "absoluteDeadlineAt"') ? tree.map(row => ({ id: row.id, absoluteDeadlineAt: (row as Record<string, unknown>).absoluteDeadlineAt ?? null }))
        : sql.includes('INSERT INTO "agent_steps"') ? [{ id: values[0], ordinal: values[4] }]
        : []
      if (sql === "BEGIN ISOLATION LEVEL READ COMMITTED") operations.push("begin")
      if (sql.includes('INSERT INTO "agent_steps"')) operations.push(sql.includes("'waiting_for_dependency'") ? "step:waiting_for_dependency" : "step:streaming")
      if (sql.includes('INSERT INTO "agent_root_budget_waits"')) operations.push("wait")
      if (sql === "COMMIT") operations.push("commit")
      if (sql === "ROLLBACK") operations.push("rollback")
      return { rows: rows as T[], rowCount: sql.includes('INSERT INTO "agent_root_budget_waits"') ? 1 : rows.length }
    },
    release: vi.fn(),
  }
  return { calls, operations, client, pool: { connect: vi.fn(async () => client) } }
}

function task(id: string, directTaskId = id, depth = 1, deadline: Date | null = null): RootBudgetWaitTaskRow {
  return { id, parentTaskId: depth === 1 ? owner.rootTaskId : directTaskId, sessionId: owner.sessionId, turnId: owner.turnId,
    rootTaskId: owner.rootTaskId, status: "running", role: "worker", directTaskId, depth, cycle: false,
    absoluteDeadlineAt: deadline } as unknown as RootBudgetWaitTaskRow
}

function input(ordinal = 4) {
  return { owner, stepId: `turn:${owner.turnId}:step:${ordinal}`, ordinal, attempt: 1 as const, inputThroughSequence: 0n,
    consumedInputIds: [] as string[], modelProfileSnapshot: { provider: "fixture", model: "fixture-model" }, now, causationId: "cause-1" }
}

describe("root budget wait Step creation", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.assertWork.mockResolvedValue(undefined)
    mocks.validateAnchor.mockResolvedValue(true)
    mocks.enforceBudget.mockResolvedValue(2)
    mocks.enforceReservedBudget.mockResolvedValue(1)
    mocks.readTree.mockImplementation(async () => [])
    mocks.handoffStep.mockReturnValue([])
    mocks.handoffEvents.mockReturnValue([])
    mocks.assertCause.mockResolvedValue(undefined)
    mocks.readStartedCause.mockResolvedValue({ eventId: "persisted-started-event", causationId: "persisted-cause" })
    mocks.candidateReplay.mockResolvedValue(null)
    mocks.readReservations.mockResolvedValue({ rootRemaining: 2, rootContinuations: 2, stepLimit: 32, continuationAnchor: anchor })
    mocks.appendEvents.mockImplementation(async (...args: unknown[]) => {
      ;(args[2] as { operations: string[] }).operations.push("step.started")
      return [{ id: "started-event" }]
    })
  })

  it("atomically stores a waiting Step, immutable Wait manifest, and canonical start event without model events", async () => {
    const expires = new Date("2026-12-07T10:30:00.000Z")
    const db = fixture([task("child-1"), task("nested-1", "child-1", 2, expires)])
    mocks.readTree.mockResolvedValue([task("child-1"), task("nested-1", "child-1", 2, expires)])

    await expect(startRootStepOrWait(db.pool as never, input())).resolves.toMatchObject({
      kind: "waiting", step: { id: input().stepId, ordinal: 4 }, waitId: expect.stringMatching(/^root-budget-wait:[0-9a-f]{64}$/),
      stepStartedCausationId: "cause-1", stepStartedEventId: "started-event",
    })
    const wait = db.calls.find(call => call.sql.includes('INSERT INTO "agent_root_budget_waits"'))
    expect(wait?.values[14]).toEqual(expires)
    expect(wait?.sql).toContain("'waiting', NULL, $15, $16, $16, NULL, NULL, NULL")
    expect(db.operations).toEqual(["begin", `step:waiting_for_dependency`, "wait", "step.started", "commit"])
    expect(mocks.appendEvents).toHaveBeenCalledWith(expect.anything(), [{ owner, id: `turn:${owner.turnId}:event:step-started:${input().stepId}`,
      itemId: null, type: "step.started", correlationId: input().stepId, causationId: "cause-1",
      idempotencyKey: `turn:${owner.turnId}:event:step-started:${input().stepId}`,
      payload: { stepId: input().stepId, ordinal: 4, taskId: owner.rootTaskId } }], db.client)
    expect(mocks.assertCause).toHaveBeenCalledWith(db.client, owner, "cause-1")
    expect(mocks.enforceReservedBudget).toHaveBeenCalledWith(db.client, owner, { kind: "wait" })
    expect(mocks.enforceBudget).not.toHaveBeenCalled()
    const eventTypes = db.operations.filter(operation => /model|tool|item/.test(operation))
    expect(eventTypes).toEqual([])
    expect(db.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("lets the root take an ordinary streaming Step while unreserved slack remains", async () => {
    const db = fixture([task("child-1")])
    mocks.readTree.mockResolvedValue([task("child-1")])
    mocks.readReservations.mockResolvedValue({ rootRemaining: 3, rootContinuations: 2, stepLimit: 32, continuationAnchor: anchor })

    await expect(startRootStepOrWait(db.pool as never, input())).resolves.toMatchObject({ kind: "started", step: { id: input().stepId, ordinal: 4 } })
    expect(db.calls.find(call => call.sql.includes('INSERT INTO "agent_steps"'))?.sql).toContain("'streaming'")
    expect(db.calls.some(call => call.sql.includes('INSERT INTO "agent_root_budget_waits"'))).toBe(false)
    expect(mocks.appendEvents).not.toHaveBeenCalled()
    expect(mocks.enforceBudget).toHaveBeenCalledOnce()
    expect(mocks.enforceReservedBudget).not.toHaveBeenCalled()
  })

  it("routes a terminal Wait to wake-candidate creation instead of returning it as unresolved", async () => {
    const row = { id: "wait-1", status: "ready", protocolVersion: 1, stepId: "wait-step", targetTaskIds: ["child-1"],
      anchorKind: "task_graph", anchorReceiptEventId: "receipt-1", anchorStepId: "anchor-step", anchorStepOrdinal: 1,
      anchorRevision: 1, waitStepId: "wait-step", waitStepTaskId: owner.rootTaskId, waitStepAttempt: 1,
      waitStepOrdinal: 3, waitStepStatus: "waiting_for_dependency" }
    const db = fixture([], row)

    await expect(startRootStepOrWait(db.pool as never, input())).resolves.toEqual({ kind: "wake_candidate_required", waitId: "wait-1" })
    expect(mocks.readStartedCause).toHaveBeenCalledWith(expect.anything(), owner, { stepId: "wait-step", ordinal: 3 })
    expect(mocks.appendEvents).toHaveBeenCalledWith(expect.anything(), [expect.objectContaining({ causationId: "persisted-cause" })], expect.anything())
    expect(db.calls.some(call => call.sql.includes('INSERT INTO "agent_steps"'))).toBe(false)
    expect(mocks.appendEvents).toHaveBeenCalledOnce()
  })

  it("replays a bound wake candidate when the prior lease ended before model.started", async () => {
    const waitId = "wait-1", candidateId = `root-budget-wait-candidate:${waitId}`
    const db = fixture([])
    const reservations = { rootRemaining: 2, rootContinuations: 0, stepLimit: 32, continuationAnchor: anchor,
      rootContinuationPhase: "wake_candidate", rootContinuationWaitId: waitId, rootContinuationStepId: candidateId }
    mocks.readReservations.mockResolvedValue(reservations)
    mocks.candidateReplay.mockResolvedValue({ kind: "candidate_replay_required", waitId })

    await expect(startRootStepOrWait(db.pool as never, input())).resolves.toEqual({ kind: "candidate_replay_required", waitId })
    expect(mocks.candidateReplay).toHaveBeenCalledWith(expect.anything(), owner, expect.objectContaining({ transaction: expect.anything() }), reservations)
    expect(db.calls.some(call => call.sql.includes('INSERT INTO "agent_steps"'))).toBe(false)
  })

  it("fails closed after model.started without an exact completed result", async () => {
    const waitId = "wait-1", candidateId = `root-budget-wait-candidate:${waitId}`
    const db = fixture([])
    mocks.readReservations.mockResolvedValue({ rootRemaining: 2, rootContinuations: 0, stepLimit: 32, continuationAnchor: anchor,
      rootContinuationPhase: "wake_candidate", rootContinuationWaitId: waitId, rootContinuationStepId: candidateId })
    mocks.candidateReplay.mockRejectedValue(new Error("root_budget_wait_candidate_unknown_result"))

    await expect(startRootStepOrWait(db.pool as never, input())).rejects.toThrow("root_budget_wait_candidate_unknown_result")
    expect(db.calls.some(call => call.sql.includes('INSERT INTO "agent_steps"'))).toBe(false)
  })

  it("allows a following Root step only after the bound candidate has exact terminal completion evidence", async () => {
    const waitId = "wait-1", candidateId = `root-budget-wait-candidate:${waitId}`
    const db = fixture([], undefined, 5)
    mocks.readReservations.mockResolvedValue({ rootRemaining: 3, rootContinuations: 0, stepLimit: 32, continuationAnchor: anchor,
      rootContinuationPhase: "wake_candidate", rootContinuationWaitId: waitId, rootContinuationStepId: candidateId })
    mocks.candidateReplay.mockResolvedValue(null)

    await expect(startRootStepOrWait(db.pool as never, input(5))).resolves.toMatchObject({
      kind: "started", step: { id: input(5).stepId, ordinal: 5 },
    })
    expect(mocks.candidateReplay).toHaveBeenCalledOnce()
    expect(db.calls.find(call => call.sql.includes('INSERT INTO "agent_steps"'))?.values[0]).toBe(input(5).stepId)
  })

  it("fails closed when no waitable subtree exists but all Root budget is reserved", async () => {
    const db = fixture([])

    await expect(startRootStepOrWait(db.pool as never, input())).rejects.toThrow("root_budget_wait_all_terminal_evidence_unavailable")
    expect(db.calls.some(call => call.sql.includes('INSERT INTO "agent_steps"'))).toBe(false)
    expect(db.calls.some(call => call.sql.includes('INSERT INTO "agent_root_budget_waits"'))).toBe(false)
    expect(mocks.appendEvents).not.toHaveBeenCalled()
    expect(mocks.enforceBudget).not.toHaveBeenCalled()
  })

  it("requests a no-write typed refresh only when a real same-Root Child gap took the unpersisted Root ordinal", async () => {
    const priorRoot = { id: "turn:turn-1:step:3", sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId,
      ordinal: 3, attempt: 1, status: "completed", errorCode: null, sessionUserId: owner.userId, turnUserId: owner.userId,
      turnRootTaskId: owner.rootTaskId, rootRowId: owner.rootTaskId, rootRowRootTaskId: owner.rootTaskId,
      rootParentTaskId: null, rootRole: "orchestrator", rootTaskType: "root" }
    const db = fixture([], undefined, 5, { priorRootRows: [priorRoot],
      childGapRows: [{ stepCount: "1", ordinalCount: "1", onlyChildSteps: true }] })

    await expect(startRootStepOrWait(db.pool as never, input())).rejects.toBeInstanceOf(RootBudgetWaitOrdinalRefreshRequiredError)
    expect(db.operations).toEqual(["begin", "rollback"])
    expect(db.calls.some(call => call.sql.includes('INSERT INTO "agent_steps"'))).toBe(false)
    expect(db.calls.some(call => call.sql.includes('INSERT INTO "agent_root_budget_waits"'))).toBe(false)
    expect(mocks.appendEvents).not.toHaveBeenCalled()
    expect(db.calls.find(call => call.sql.includes('AS "stepCount"'))?.values).toEqual([
      owner.sessionId, owner.turnId, 3, 5, owner.rootTaskId,
    ])
    expect(mocks.readReservations).toHaveBeenCalledOnce()
    expect(mocks.readReservations).toHaveBeenCalledWith(db.client, owner)
  })

  it.each([
    { name: "missing predecessor", priorRootRows: [], childGapRows: [] },
    { name: "foreign owner", priorRootRows: [{ id: "turn:turn-1:step:3", sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId,
      ordinal: 3, attempt: 1, status: "completed", errorCode: null, sessionUserId: "foreign-user", turnUserId: owner.userId,
      turnRootTaskId: owner.rootTaskId, rootRowId: owner.rootTaskId, rootRowRootTaskId: owner.rootTaskId,
      rootParentTaskId: null, rootRole: "orchestrator", rootTaskType: "root" }], childGapRows: [] },
    { name: "Root step in gap", priorRootRows: [{ id: "prior", sessionId: owner.sessionId, turnId: owner.turnId,
      taskId: owner.rootTaskId, ordinal: 3, attempt: 1, status: "completed", errorCode: null, sessionUserId: owner.userId,
      turnUserId: owner.userId, turnRootTaskId: owner.rootTaskId, rootRowId: owner.rootTaskId,
      rootRowRootTaskId: owner.rootTaskId, rootParentTaskId: null, rootRole: "orchestrator", rootTaskType: "root" }],
      childGapRows: [{ stepCount: "1", ordinalCount: "1", onlyChildSteps: false }] },
    { name: "missing ordinal", priorRootRows: [{ id: "prior", sessionId: owner.sessionId, turnId: owner.turnId,
      taskId: owner.rootTaskId, ordinal: 3, attempt: 1, status: "completed", errorCode: null, sessionUserId: owner.userId,
      turnUserId: owner.userId, turnRootTaskId: owner.rootTaskId, rootRowId: owner.rootTaskId,
      rootRowRootTaskId: owner.rootTaskId, rootParentTaskId: null, rootRole: "orchestrator", rootTaskType: "root" }],
      childGapRows: [{ stepCount: "0", ordinalCount: "0", onlyChildSteps: false }] },
  ])("retains the original ordinal conflict for $name evidence", async ({ priorRootRows, childGapRows }) => {
    const db = fixture([], undefined, 5, { priorRootRows, childGapRows })
    await expect(startRootStepOrWait(db.pool as never, input())).rejects.toThrow("root_budget_wait_step_ordinal_conflict")
    expect(db.operations).toEqual(["begin", "rollback"])
    expect(db.calls.some(call => call.sql.includes('INSERT INTO "agent_steps"'))).toBe(false)
    expect(db.calls.some(call => call.sql.includes('INSERT INTO "agent_root_budget_waits"'))).toBe(false)
    expect(mocks.appendEvents).not.toHaveBeenCalled()
  })

  it("uses the refreshed authoritative ordinal for the next Root Step without replaying the rejected proposal", async () => {
    const db = fixture([task("child-1")], undefined, 5)
    mocks.readTree.mockResolvedValue([task("child-1")])
    mocks.readReservations.mockResolvedValue({ rootRemaining: 3, rootContinuations: 2, stepLimit: 32, continuationAnchor: anchor })

    await expect(startRootStepOrWait(db.pool as never, input(5))).resolves.toMatchObject({
      kind: "started", step: { id: input(5).stepId, ordinal: 5 },
    })
    expect(db.calls.filter(call => call.sql.includes('INSERT INTO "agent_steps"'))).toHaveLength(1)
    expect(db.calls.find(call => call.sql.includes('INSERT INTO "agent_steps"'))?.values.slice(0, 5)).toEqual([
      input(5).stepId, owner.sessionId, owner.turnId, owner.rootTaskId, 5,
    ])
    expect(db.operations).toEqual(["begin", "step:streaming", "commit"])
    expect(mocks.appendEvents).not.toHaveBeenCalled()
  })

  it("retries at the refreshed cursor and creates one Wait from the same Root3 child-pending receipt", async () => {
    const rootStepId = "turn:turn-1:step:3"
    const priorRoot = { id: rootStepId, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId,
      ordinal: 3, attempt: 1, status: "completed", errorCode: null, sessionUserId: owner.userId, turnUserId: owner.userId,
      turnRootTaskId: owner.rootTaskId, rootRowId: owner.rootTaskId, rootRowRootTaskId: owner.rootTaskId,
      rootParentTaskId: null, rootRole: "orchestrator", rootTaskType: "root" }
    const db = fixture([task("child-1")], undefined, 5, { priorRootRows: [priorRoot],
      childGapRows: [{ stepCount: "1", ordinalCount: "1", onlyChildSteps: true }] })
    const childPendingEvents = [
      { id: "rejected", type: "final.rejected", taskId: owner.rootTaskId, correlationId: rootStepId, itemId: null,
        idempotencyKey: `turn:${owner.turnId}:event:final-rejected:${rootStepId}`, sequence: "40", payload: { code: "business_precondition_failed",
          blocker: "child_tasks_pending", taskId: owner.rootTaskId, rootBudgetWaitHandoff: rootChildPendingBudgetWaitHandoff(rootStepId) } },
      { id: "completed", type: "step.completed", taskId: owner.rootTaskId, correlationId: rootStepId, itemId: null,
        idempotencyKey: `turn:${owner.turnId}:event:step-completed:${rootStepId}`, sequence: "41", payload: { stepId: rootStepId, status: "completed", taskId: owner.rootTaskId } },
    ]
    mocks.readTree.mockResolvedValue([task("child-1")])
    mocks.handoffStep.mockReturnValue([{ id: rootStepId, ordinal: 3, taskId: owner.rootTaskId, attempt: 1, status: "completed" }])
    mocks.handoffEvents.mockReturnValue(childPendingEvents)
    mocks.readReservations.mockResolvedValue({ rootRemaining: 2, rootContinuations: 2, stepLimit: 7, continuationAnchor: anchor })

    await expect(startRootStepOrWait(db.pool as never, input(4)))
      .rejects.toBeInstanceOf(RootBudgetWaitOrdinalRefreshRequiredError)
    expect(db.operations).toEqual(["begin", "rollback"])
    expect(db.calls.some(call => call.sql.includes('INSERT INTO "agent_steps"'))).toBe(false)
    expect(db.calls.some(call => call.sql.includes('INSERT INTO "agent_root_budget_waits"'))).toBe(false)
    expect(mocks.appendEvents).not.toHaveBeenCalled()

    await expect(startRootStepOrWait(db.pool as never, input(5))).resolves.toMatchObject({
      kind: "waiting", step: { id: input(5).stepId, ordinal: 5 }, waitId: expect.stringMatching(/^root-budget-wait:/),
    })
    expect(db.operations).toEqual(["begin", "rollback", "begin", "step:waiting_for_dependency", "wait", "step.started", "commit"])
    expect(db.calls.filter(call => call.sql.includes('INSERT INTO "agent_steps"'))).toHaveLength(1)
    const waitInsert = db.calls.find(call => call.sql.includes('INSERT INTO "agent_root_budget_waits"'))
    expect(db.calls.filter(call => call.sql.includes('INSERT INTO "agent_root_budget_waits"'))).toHaveLength(1)
    expect(waitInsert?.values.slice(8, 13)).toEqual([
      anchor.kind, anchor.receiptEventId, anchor.stepId, anchor.stepOrdinal, anchor.revision,
    ])
    expect(db.calls.find(call => call.sql.includes('INSERT INTO "agent_steps"'))?.values.slice(0, 5)).toEqual([
      input(5).stepId, owner.sessionId, owner.turnId, owner.rootTaskId, 5,
    ])
    expect(db.calls.some(call => call.sql.includes('AS "stepCount"') && call.values[2] === 3 && call.values[3] === 5)).toBe(true)
    expect(db.calls.some(call => call.sql.includes('WITH latest AS') && call.values[3] === 5)).toBe(true)
    expect(mocks.appendEvents).toHaveBeenCalledOnce()
    expect(mocks.appendEvents.mock.calls[0]?.[1]).toEqual([expect.objectContaining({
      id: `turn:${owner.turnId}:event:step-started:${input(5).stepId}`, payload: { stepId: input(5).stepId, ordinal: 5, taskId: owner.rootTaskId },
    })])
  })

  it("creates a Wait only from the exact completed child-pending handoff at full budget", async () => {
    const stepId = "turn:turn-1:step:3"
    const db = fixture([task("child-1")])
    mocks.readTree.mockResolvedValue([task("child-1")])
    mocks.handoffStep.mockReturnValue([{ id: stepId, taskId: owner.rootTaskId, attempt: 1, status: "completed" }])
    mocks.handoffEvents.mockReturnValue([
      { id: "rejected", type: "final.rejected", taskId: owner.rootTaskId, correlationId: stepId, itemId: null,
        idempotencyKey: `turn:${owner.turnId}:event:final-rejected:${stepId}`, sequence: "40", payload: { code: "business_precondition_failed",
          blocker: "child_tasks_pending", taskId: owner.rootTaskId, rootBudgetWaitHandoff: rootChildPendingBudgetWaitHandoff(stepId) } },
      { id: "completed", type: "step.completed", taskId: owner.rootTaskId, correlationId: stepId, itemId: null,
        idempotencyKey: `turn:${owner.turnId}:event:step-completed:${stepId}`, sequence: "41", payload: { stepId, status: "completed", taskId: owner.rootTaskId } },
    ])

    await expect(startRootStepOrWait(db.pool as never, input())).resolves.toMatchObject({ kind: "waiting", step: { ordinal: 4 } })
    expect(db.calls.some(call => call.sql.includes('INSERT INTO "agent_root_budget_waits"'))).toBe(true)
    expect(db.calls.some(call => call.sql.includes('INSERT INTO "agent_steps"') && call.sql.includes("'streaming'"))).toBe(false)
    expect(mocks.enforceReservedBudget).toHaveBeenCalledWith(expect.anything(), owner, { kind: "wait" })
  })

  it("fails closed after restart when the rejection exists but its completed-Step receipt is missing", async () => {
    const stepId = "turn:turn-1:step:3"
    const db = fixture([task("child-1")])
    mocks.readTree.mockResolvedValue([task("child-1")])
    mocks.handoffStep.mockReturnValue([{ id: stepId, taskId: owner.rootTaskId, attempt: 1, status: "completed" }])
    mocks.handoffEvents.mockReturnValue([{
      id: "rejected", type: "final.rejected", taskId: owner.rootTaskId, correlationId: stepId, itemId: null,
      idempotencyKey: `turn:${owner.turnId}:event:final-rejected:${stepId}`, sequence: "40", payload: { code: "business_precondition_failed",
        blocker: "child_tasks_pending", taskId: owner.rootTaskId, rootBudgetWaitHandoff: rootChildPendingBudgetWaitHandoff(stepId) },
    }])

    await expect(startRootStepOrWait(db.pool as never, input())).rejects.toThrow("root_budget_wait_handoff_lifecycle_invalid")
    expect(db.calls.some(call => call.sql.includes('INSERT INTO "agent_steps"'))).toBe(false)
    expect(db.calls.some(call => call.sql.includes('INSERT INTO "agent_root_budget_waits"'))).toBe(false)
    expect(mocks.enforceBudget).not.toHaveBeenCalled()
    expect(mocks.enforceReservedBudget).not.toHaveBeenCalled()
    expect(mocks.appendEvents).not.toHaveBeenCalled()
  })

  it("keeps child-pending feedback on the original failure when capacity remains or event proof is invalid", async () => {
    const stepId = "turn:turn-1:step:3"
    const db = fixture([task("child-1")])
    mocks.readTree.mockResolvedValue([task("child-1")])
    mocks.handoffStep.mockReturnValue([{ id: stepId, taskId: owner.rootTaskId, attempt: 1, status: "completed" }])
    mocks.handoffEvents.mockReturnValue([
      { id: "rejected", type: "final.rejected", taskId: owner.rootTaskId, correlationId: stepId, itemId: null,
        idempotencyKey: `turn:${owner.turnId}:event:final-rejected:${stepId}`, sequence: "40", payload: { code: "business_precondition_failed",
          blocker: "child_tasks_pending", taskId: owner.rootTaskId, rootBudgetWaitHandoff: rootChildPendingBudgetWaitHandoff(stepId) } },
      { id: "completed", type: "step.completed", taskId: owner.rootTaskId, correlationId: stepId, itemId: null,
        idempotencyKey: `turn:${owner.turnId}:event:step-completed:${stepId}`, sequence: "41", payload: { stepId, status: "completed", taskId: owner.rootTaskId } },
    ])
    mocks.readReservations.mockResolvedValue({ rootRemaining: 3, rootContinuations: 2, stepLimit: 32, continuationAnchor: anchor })

    await expect(startRootStepOrWait(db.pool as never, input())).rejects.toThrow("root_budget_wait_child_pending")
    expect(db.calls.some(call => call.sql.includes('INSERT INTO "agent_steps"'))).toBe(false)
    expect(db.calls.some(call => call.sql.includes('INSERT INTO "agent_root_budget_waits"'))).toBe(false)

    mocks.handoffEvents.mockReturnValue([
      { id: "rejected", type: "final.rejected", taskId: owner.rootTaskId, correlationId: stepId, itemId: null,
        idempotencyKey: `turn:${owner.turnId}:event:final-rejected:${stepId}`, sequence: "41", payload: { code: "business_precondition_failed",
          blocker: "child_tasks_pending", taskId: owner.rootTaskId, rootBudgetWaitHandoff: rootChildPendingBudgetWaitHandoff(stepId) } },
      { id: "completed", type: "step.completed", taskId: owner.rootTaskId, correlationId: stepId, itemId: null,
        idempotencyKey: `turn:${owner.turnId}:event:step-completed:${stepId}`, sequence: "40", payload: { stepId, status: "completed", taskId: owner.rootTaskId } },
    ])
    await expect(startRootStepOrWait(db.pool as never, input())).rejects.toThrow("root_budget_wait_handoff_lifecycle_invalid")
  })

  it("requests one terminal probe when children finish between the terminal probe and Wait transaction", async () => {
    const stepId = "turn:turn-1:step:3"
    const db = fixture([])
    mocks.handoffStep.mockReturnValue([{ id: stepId, taskId: owner.rootTaskId, attempt: 1, status: "completed" }])
    mocks.handoffEvents.mockReturnValue([
      { id: "rejected", type: "final.rejected", taskId: owner.rootTaskId, correlationId: stepId, itemId: null,
        idempotencyKey: `turn:${owner.turnId}:event:final-rejected:${stepId}`, sequence: "40", payload: { code: "business_precondition_failed",
          blocker: "child_tasks_pending", taskId: owner.rootTaskId, rootBudgetWaitHandoff: rootChildPendingBudgetWaitHandoff(stepId) } },
      { id: "completed", type: "step.completed", taskId: owner.rootTaskId, correlationId: stepId, itemId: null,
        idempotencyKey: `turn:${owner.turnId}:event:step-completed:${stepId}`, sequence: "41", payload: { stepId, status: "completed", taskId: owner.rootTaskId } },
    ])
    mocks.readReservations.mockResolvedValue({ rootRemaining: 2, rootContinuations: 2, stepLimit: 32, continuationAnchor: anchor })

    await expect(startRootStepOrWait(db.pool as never, input())).resolves.toEqual({ kind: "terminal_recheck_required" })
    expect(db.calls.some(call => call.sql.includes('INSERT INTO "agent_steps"'))).toBe(false)
    expect(db.calls.some(call => call.sql.includes('INSERT INTO "agent_root_budget_waits"'))).toBe(false)
    expect(mocks.appendEvents).not.toHaveBeenCalled()
  })
  it("rejects the 65th live direct subtree before writing any Step, Wait, or event", async () => {
    const tree = Array.from({ length: 65 }, (_, index) => task(`child-${String(index).padStart(2, "0")}`))
    const db = fixture(tree)
    mocks.readTree.mockResolvedValue(tree)

    await expect(startRootStepOrWait(db.pool as never, input())).rejects.toThrow("root_budget_wait_target_limit")
    expect(db.calls.some(call => call.sql.includes('INSERT INTO "agent_steps"'))).toBe(false)
    expect(db.calls.some(call => call.sql.includes('INSERT INTO "agent_root_budget_waits"'))).toBe(false)
    expect(mocks.appendEvents).not.toHaveBeenCalled()
    expect(db.calls.at(-1)?.sql).toBe("ROLLBACK")
  })
})
