import { beforeEach, describe, expect, it, vi } from "vitest"
import type { TurnLease } from "../turns/lease.js"
import type { RootBudgetWaitRow } from "./root-budget-wait-db.js"
import type { RootBudgetWaitOutcome } from "./root-budget-wait-protocol.js"

const state = vi.hoisted(() => ({ scope: undefined as unknown, workAdmitted: true }))
vi.mock("./root-budget-wait-db.js", () => ({
  assertLatestRootBudgetWait: vi.fn(async () => undefined),
  failRootBudgetWait: () => { throw new Error("Root budget wait is unavailable") },
  hasExactRootBudgetWaitBinding: vi.fn(async () => false),
  lockRootBudgetWaitScope: vi.fn(async () => state.scope),
  outcomeFromRootBudgetWaitRow: vi.fn((wait: RootBudgetWaitRow) => wait.result as RootBudgetWaitOutcome),
  rootBudgetWaitObject: vi.fn((value: unknown) => typeof value === "string" ? JSON.parse(value) as unknown : value),
  rootBudgetWaitDate: vi.fn((value: unknown) => value == null ? null : value instanceof Date ? value : new Date(String(value))),
  rootBudgetWaitText: vi.fn((value: unknown) => typeof value === "string" && value.length > 0 && value.trim() === value && value.length <= 256),
  rootBudgetWaitWorkAdmitted: vi.fn(async () => state.workAdmitted),
  validateRootBudgetWaitAnchor: vi.fn(async () => true),
  writeRootBudgetWaitEvent: vi.fn(async () => undefined),
  withRootBudgetWaitTransaction: async (pool: unknown, _userId: string, work: (client: never) => Promise<unknown>) =>
    work((pool as { client: never }).client),
}))
vi.mock("../turns/recovery-scanner.js", () => ({ persistTurnDispatchInTransaction: vi.fn(async () => undefined) }))

import { completeRootBudgetWaitStep, createRootBudgetWaitHandoff, planRootBudgetWaitDispatchGeneration, planRootBudgetWaitHandoff } from "./root-budget-wait-handoff.js"
import { persistTurnDispatchInTransaction } from "../turns/recovery-scanner.js"
import { writeRootBudgetWaitEvent } from "./root-budget-wait-db.js"

const now = new Date("2026-12-07T09:00:00.000Z")
const lease: TurnLease = { turnId: "turn-1", sessionId: "session-1", userId: "user-1", ownerId: "owner-1", leaseVersion: 4,
  leaseStartedAt: new Date(now.getTime() - 10_000), leaseExpiresAt: new Date(now.getTime() + 50_000) }
const outcome: RootBudgetWaitOutcome = { protocol: "agent.root-budget-wait.v1", waitId: "wait-1", status: "ready", errorCode: null,
  deadlineAt: new Date(now.getTime() + 60_000).toISOString(), targetTaskIds: ["child-1"], matchedTaskIds: ["child-1"],
  tasks: [{ taskId: "child-1", status: "completed", role: "writer", subtreeComplete: true, pendingDescendantCount: 0, resultSummary: null, failureReason: null }] }
function fixture(options: { status?: "waiting" | "ready"; suspended?: boolean; turnStatus?: string; workAdmitted?: boolean; interrupted?: boolean;
  existingGeneration?: boolean; existingParkEvent?: boolean; badResumeEvent?: boolean } = {}) {
  const wait = { id: "wait-1", userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId: "root-1", stepId: "wait-step",
    status: options.status ?? "ready", protocolVersion: 1, idempotencyKey: "root-budget-wait:wait-1", anchorReceiptEventId: "anchor-event",
    targetTaskIds: ["child-1"], matchedTaskIds: ["child-1"], result: options.status === "waiting" ? null : outcome,
    errorCode: null, resolvedAt: options.status === "waiting" ? null : now, suspendedAt: options.suspended ? now : null,
    deadlineAt: outcome.deadlineAt, createdAt: now } as unknown as RootBudgetWaitRow
  const turn = { id: lease.turnId, userId: lease.userId, sessionId: lease.sessionId, rootTaskId: "root-1", status: options.turnStatus ?? "in_progress",
    leaseOwnerId: lease.ownerId, leaseVersion: lease.leaseVersion, leaseStartedAt: lease.leaseStartedAt, leaseExpiresAt: lease.leaseExpiresAt }
  const root = { id: "root-1", sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId: "root-1", parentTaskId: null,
    role: "orchestrator", taskType: "root", attemptCount: 1, status: "waiting", leaseOwner: null, leaseExpiresAt: null,
    interruptRequestedAt: options.interrupted ? now : null, closedAt: null }
  const startKey = `turn:${lease.turnId}:event:step-started:${wait.stepId}`, completedKey = `turn:${lease.turnId}:event:step-completed:${wait.stepId}`
  const started = { id: startKey, turnId: lease.turnId, itemId: null, taskId: root.id, type: "step.started", actor: "orchestrator",
    correlationId: wait.stepId, causationId: "anchor-event", idempotencyKey: startKey, payload: { stepId: wait.stepId, ordinal: 2, taskId: root.id } }
  const completion = { id: "completion-event", turnId: lease.turnId, itemId: null, taskId: root.id, type: "step.completed", actor: "orchestrator",
    correlationId: wait.stepId, causationId: startKey, idempotencyKey: completedKey,
    payload: { stepId: wait.stepId, status: "waiting_for_dependency", toolCallCount: 0, taskId: root.id } }
  const client = { query: vi.fn(async (sql: string, values?: readonly unknown[]) => {
    if (sql.includes('FROM "agent_steps"')) return { rows: [{ id: wait.stepId, taskId: root.id, attempt: 1, ordinal: 2,
      status: "waiting_for_dependency", errorCode: null, completedAt: null }], rowCount: 1 }
    if (sql.includes('FROM "agent_events"') && values?.[1] === startKey) return { rows: [started], rowCount: 1 }
    if (sql.includes('FROM "agent_events"') && values?.[1] === completedKey) return { rows: options.existingParkEvent ? [completion] : [], rowCount: options.existingParkEvent ? 1 : 0 }
    if (options.existingGeneration && sql.includes('FROM "agent_events"') && values?.[1] === `root-budget-wait:${wait.id}:resumed`) return { rows: [{ id: "resume-event", turnId: lease.turnId, itemId: null,
      taskId: null, type: "turn.resumed", actor: "system", correlationId: lease.turnId, causationId: options.badResumeEvent ? "foreign-wait" : wait.id,
      idempotencyKey: `root-budget-wait:${wait.id}:resumed`, payload: { waitId: wait.id, turnId: lease.turnId, status: "ready", errorCode: null,
        matchedTaskIds: ["child-1"] } }], rowCount: 1 }
    if (options.existingGeneration && sql.includes('FROM "agent_outbox"') && sql.includes('"topic"')) return { rows: [{ topic: "agent.turn.dispatch",
      aggregateId: lease.sessionId, idempotencyKey: `turn-dispatch:${lease.turnId}`, payload: { turnId: lease.turnId, sessionId: lease.sessionId,
        ownerId: `root-budget-wait:${wait.id}` }, attemptCount: 2 }], rowCount: 1 }
    if (options.existingGeneration && sql.includes('FROM "agent_outbox"')) return { rows: [{ payload: { ownerId: `root-budget-wait:${wait.id}` } }], rowCount: 1 }
    return { rows: [], rowCount: sql.includes("UPDATE") ? 1 : 0 }
  }) }
  state.scope = { session: { id: lease.sessionId, userId: lease.userId, status: options.workAdmitted === false ? "paused" : "running" }, turn, root, wait }
  state.workAdmitted = options.workAdmitted !== false
  return { wait, turn, root, client, run: () => createRootBudgetWaitHandoff({ client } as never)({ lease, waitId: wait.id, now }) }
}

beforeEach(() => { vi.clearAllMocks() })

describe("root budget wait handoff", () => {
  it("routes a ready-before-handoff wait through suspension and one wake", async () => {
    const value = fixture()
    await expect(value.run()).resolves.toMatchObject({ status: "queued", waitId: "wait-1" })
    const calls = vi.mocked(writeRootBudgetWaitEvent).mock.calls.map(([, event]) => event)
    expect(calls[0]).toMatchObject({ type: "step.started", actor: "orchestrator", correlationId: "wait-step", causationId: "anchor-event",
      idempotencyKey: `turn:${lease.turnId}:event:step-started:wait-step`, topic: "agent.events",
      payload: { stepId: "wait-step", ordinal: 2, taskId: "root-1" } })
    expect(calls).toContainEqual(expect.objectContaining({ type: "step.completed", actor: "orchestrator", correlationId: "wait-step",
      causationId: `turn:${lease.turnId}:event:step-started:wait-step`, idempotencyKey: `turn:${lease.turnId}:event:step-completed:wait-step`,
      topic: "agent.events", payload: { stepId: "wait-step", status: "waiting_for_dependency", toolCallCount: 0, taskId: "root-1" } }))
    expect(calls.map(event => event.type)).toEqual(["step.started", "step.completed", "turn.resumed"])
    expect(calls[2]).toMatchObject({ type: "turn.resumed", actor: "system", taskId: null, itemId: null, correlationId: lease.turnId,
      causationId: "wait-1", idempotencyKey: "root-budget-wait:wait-1:resumed", topic: "agent.session.event",
      payload: { waitId: "wait-1", turnId: lease.turnId, status: "ready", errorCode: null, matchedTaskIds: ["child-1"] } })
    expect(value.client.query.mock.calls.some(([sql]) => sql.includes("SET \"status\" = 'waiting_for_dependency'"))).toBe(true)
    expect(value.client.query.mock.calls.some(([sql]) => sql.includes("SET \"status\" = 'queued'"))).toBe(true)
    const release = value.client.query.mock.calls.find(([sql]) => sql.includes('"leaseVersion" = $6') && sql.includes("'in_progress'"))
    expect(release?.[0]).toContain('"leaseOwnerId" = $5')
    expect(release?.[0]).toContain('"leaseStartedAt" = $7 AND "leaseExpiresAt" = $8')
    expect(release?.[1]).toEqual([now, lease.turnId, lease.sessionId, lease.userId, lease.ownerId, lease.leaseVersion,
      lease.leaseStartedAt, lease.leaseExpiresAt])
    expect(persistTurnDispatchInTransaction).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ ownerId: "root-budget-wait:wait-1" }), true, true)
  })

  it("parks a ready wait when Pause wins and creates no dispatch", async () => {
    const value = fixture({ workAdmitted: false })
    await expect(value.run()).resolves.toMatchObject({ status: "pause_fenced" })
    expect(value.client.query.mock.calls.some(([sql]) => sql.includes("SET \"status\" = 'queued'"))).toBe(false)
    expect(vi.mocked(writeRootBudgetWaitEvent).mock.calls.map(([, event]) => event).some(event => event.type === "step.completed"
      && event.payload.status === "waiting_for_dependency")).toBe(true)
    expect(persistTurnDispatchInTransaction).not.toHaveBeenCalled()
  })

  it("suspends a still-waiting dependency without dispatch", async () => {
    const value = fixture({ status: "waiting" })
    await expect(value.run()).resolves.toMatchObject({ status: "suspended" })
    expect(vi.mocked(writeRootBudgetWaitEvent).mock.calls.map(([, event]) => event).some(event => event.type === "step.completed"
      && event.payload.status === "waiting_for_dependency")).toBe(true)
    expect(persistTurnDispatchInTransaction).not.toHaveBeenCalled()
  })

  it("repairs an exact parked Step event on committed suspension replay", async () => {
    const value = fixture({ status: "waiting", suspended: true, turnStatus: "waiting_for_dependency", existingParkEvent: true })
    state.scope = { ...(state.scope as object), turn: { ...value.turn, status: "waiting_for_dependency", leaseOwnerId: null,
      leaseExpiresAt: null, leaseStartedAt: null } }
    await expect(value.run()).resolves.toMatchObject({ status: "suspended" })
    expect(vi.mocked(writeRootBudgetWaitEvent).mock.calls.map(([, event]) => event).filter(event => event.type === "step.completed")).toHaveLength(1)
    expect(persistTurnDispatchInTransaction).not.toHaveBeenCalled()
  })

  it("keeps the first park completion when Stop arrives later", async () => {
    const value = fixture({ existingParkEvent: true })
    await completeRootBudgetWaitStep(value.client as never, value.wait, "interrupted", now)
    const completed = vi.mocked(writeRootBudgetWaitEvent).mock.calls.map(([, event]) => event).filter(event => event.type === "step.completed")
    expect(completed).toHaveLength(1)
    expect(completed[0]?.payload).toEqual({ stepId: "wait-step", status: "waiting_for_dependency", toolCallCount: 0, taskId: "root-1" })
    expect(value.client.query.mock.calls.some(([sql]) => sql.includes("SET \"status\" = 'interrupted'"))).toBe(true)
  })

  it("records Stop as the only Step completion when it wins before park", async () => {
    const value = fixture()
    await completeRootBudgetWaitStep(value.client as never, value.wait, "interrupted", now)
    const completed = vi.mocked(writeRootBudgetWaitEvent).mock.calls.map(([, event]) => event).find(event => event.type === "step.completed")
    expect(completed).toMatchObject({ causationId: `turn:${lease.turnId}:event:step-started:wait-step`,
      payload: { stepId: "wait-step", status: "interrupted", errorCode: "root_budget_wait_interrupted", toolCallCount: 0, taskId: "root-1" } })
  })

  it("replays a committed queued generation without resetting it", async () => {
    const value = fixture({ suspended: true, turnStatus: "queued", existingGeneration: true })
    state.scope = { ...(state.scope as object), turn: { ...value.turn, status: "queued", leaseOwnerId: null, leaseExpiresAt: null, leaseStartedAt: null } }
    await expect(value.run()).resolves.toMatchObject({ status: "already_queued" })
    expect(persistTurnDispatchInTransaction).not.toHaveBeenCalled()
    const resumed = vi.mocked(writeRootBudgetWaitEvent).mock.calls.map(([, event]) => event).filter(event => event.type === "turn.resumed")
    expect(resumed).toHaveLength(1)
    expect(resumed[0]).toMatchObject({ idempotencyKey: "root-budget-wait:wait-1:resumed", causationId: "wait-1", actor: "system",
      correlationId: lease.turnId, topic: "agent.session.event" })
  })

  it("rejects a resume event caused by a different Wait", async () => {
    const value = fixture({ suspended: true, turnStatus: "queued", existingGeneration: true, badResumeEvent: true })
    state.scope = { ...(state.scope as object), turn: { ...value.turn, status: "queued", leaseOwnerId: null, leaseExpiresAt: null, leaseStartedAt: null } }
    await expect(value.run()).rejects.toThrow("Root budget wait is unavailable")
    expect(persistTurnDispatchInTransaction).not.toHaveBeenCalled()
  })

  it("closes the Wait Step but never queues when Stop wins first", async () => {
    const value = fixture({ interrupted: true })
    await expect(value.run()).resolves.toMatchObject({ status: "stopped" })
    expect(value.client.query.mock.calls.some(([sql]) => sql.includes('UPDATE "agent_turns" SET "status" = \'queued\''))).toBe(false)
    expect(value.client.query.mock.calls.some(([sql]) => sql.includes('UPDATE "agent_root_budget_waits"'))).toBe(false)
    const completed = vi.mocked(writeRootBudgetWaitEvent).mock.calls.map(([, event]) => event).find(event => event.type === "step.completed")
    expect(completed).toMatchObject({ causationId: `turn:${lease.turnId}:event:step-started:wait-step`,
      payload: { stepId: "wait-step", status: "interrupted", errorCode: "root_budget_wait_interrupted", toolCallCount: 0, taskId: "root-1" } })
    expect(persistTurnDispatchInTransaction).not.toHaveBeenCalled()
  })

  it("does not write a second contradictory Step completion when Stop follows park", async () => {
    const value = fixture({ interrupted: true, existingParkEvent: true })
    await expect(value.run()).resolves.toMatchObject({ status: "stopped" })
    const completed = vi.mocked(writeRootBudgetWaitEvent).mock.calls.map(([, event]) => event).filter(event => event.type === "step.completed")
    expect(completed).toHaveLength(1)
    expect(completed[0]?.payload.status).toBe("waiting_for_dependency")
    expect(value.client.query.mock.calls.some(([sql]) => sql.includes('UPDATE "agent_steps" SET "status" = \'interrupted\''))).toBe(true)
    expect(persistTurnDispatchInTransaction).not.toHaveBeenCalled()
  })
})

describe("handoff decision", () => {
  const base = { sessionStatus: "running", turnStatus: "in_progress", rootStatus: "waiting", waitStatus: "ready",
    suspended: false, turnLeaseCleared: false, activeLease: true, rootLeaseCleared: true, rootInterrupted: false, rootClosed: false, workAdmitted: true }

  it("distinguishes pause-first, stop-first, and ready-before-handoff", () => {
    expect(planRootBudgetWaitHandoff(base)).toBe("wake")
    expect(planRootBudgetWaitHandoff({ ...base, workAdmitted: false, sessionStatus: "pausing" })).toBe("pause_fenced")
    expect(planRootBudgetWaitHandoff({ ...base, rootInterrupted: true, workAdmitted: false })).toBe("stopped")
  })

  it.each([
    ["queued", true, true, true, "already_queued"],
    ["in_progress", true, true, false, "already_queued"],
    ["waiting_for_dependency", true, false, true, "new_generation"],
    ["waiting_for_dependency", true, true, true, "reuse_generation"],
    ["waiting_for_dependency", true, false, false, "pause_fenced"],
    ["in_progress", true, false, true, "invalid"],
  ] as const)("uses one generation for %s", (turnStatus, leaseCleared, existingGeneration, workAdmitted, expected) => {
    expect(planRootBudgetWaitDispatchGeneration({ turnStatus, leaseCleared, existingGeneration, workAdmitted })).toBe(expected)
  })
})
